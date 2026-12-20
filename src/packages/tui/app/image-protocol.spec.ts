/**
 * 终端图像协议：探测、Kitty 分块、iTerm2 OSC 1337、Sixel 结构、渲染器回退与安全上限。
 *
 * @module dsc-tui/app/image-protocol.spec
 */
import { describe, expect, test } from 'vitest'
import {
  KITTY_CHUNK_SIZE,
  MAX_IMAGE_DIMENSION,
  MAX_PROTOCOL_BYTES,
  MAX_SIXEL_PIXELS,
  detectImageProtocol,
  encodeITerm2,
  encodeKitty,
  encodeSixel,
  resolveImageRenderer,
  type ImageRenderer,
} from './image-protocol.js'

function sequencePart(part: string): { control: string; payload: string } {
  const inner = part.replace(/^\x1b_G/, '').replace(/\x1b\\$/, '')
  const semicolon = inner.indexOf(';')
  return { control: inner.slice(0, semicolon), payload: inner.slice(semicolon + 1) }
}

function expectHalfblock(renderer: ImageRenderer): void {
  expect(renderer.protocol).toBe('halfblock')
  expect(renderer.fallback).toBe(true)
  expect(renderer.encode(new Uint8Array([1, 2, 3]))).toBeNull()
}

describe('detectImageProtocol', () => {
  test('环境变量探测：kitty / sixel / iterm2 / halfblock', () => {
    expect(detectImageProtocol({ TERM: 'xterm-kitty' })).toBe('kitty')
    expect(detectImageProtocol({ TERM: 'xterm-256color', KITTY_WINDOW_ID: '1' })).toBe('kitty')
    expect(detectImageProtocol({ TERM: 'xterm-256color', TERM_PROGRAM: 'WezTerm' })).toBe('kitty')
    expect(detectImageProtocol({ TERM: 'foot' })).toBe('sixel')
    expect(
      detectImageProtocol({ TERM: 'xterm-256color', TERM_PROGRAM: 'iTerm.app' }),
    ).toBe('iterm2')
    expect(
      detectImageProtocol({ TERM: 'xterm-256color', TERM_PROGRAM: 'Apple_Terminal' }),
    ).toBe('halfblock')
    expect(detectImageProtocol({ TERM: 'dumb' })).toBe('halfblock')
    expect(detectImageProtocol({ TERM: 'xterm-256color' })).toBe('halfblock')
    expect(detectImageProtocol({})).toBe('halfblock')
  })

  test('caps 覆盖能力标志：优先级 kitty > sixel > iterm2，关闭后退回 halfblock', () => {
    expect(detectImageProtocol({}, { supportsKittyGraphics: true })).toBe('kitty')
    expect(detectImageProtocol({}, { supportsSixel: true })).toBe('sixel')
    expect(detectImageProtocol({}, { supportsITerm2Images: true })).toBe('iterm2')
    expect(
      detectImageProtocol(
        {},
        {
          supportsKittyGraphics: true,
          supportsSixel: true,
          supportsITerm2Images: true,
        },
      ),
    ).toBe('kitty')
    expect(
      detectImageProtocol({}, { supportsSixel: true, supportsITerm2Images: true }),
    ).toBe('sixel')
    expect(detectImageProtocol({}, { supportsITerm2Images: true })).toBe('iterm2')

    expect(
      detectImageProtocol(
        { TERM: 'xterm-kitty' },
        { supportsKittyGraphics: false, supportsSixel: false, supportsITerm2Images: false },
      ),
    ).toBe('halfblock')
    expect(
      detectImageProtocol({ TERM: 'xterm-kitty' }, { isTTY: false, supportsKittyGraphics: true }),
    ).toBe('halfblock')
    expect(
      detectImageProtocol(
        { TERM: 'xterm-kitty' },
        { supportsKittyGraphics: false, supportsSixel: true },
      ),
    ).toBe('sixel')
  })
})

describe('encodeKitty', () => {
  test('单块载荷格式与 id 可选', () => {
    const data = new Uint8Array([1, 2, 3])
    expect(encodeKitty(data, { columns: 2, rows: 1 })).toBe(
      '\x1b_Ga=T,f=100,t=d,c=2,r=1,m=0;AQID\x1b\\',
    )
    expect(encodeKitty(data, { columns: 4, rows: 3, id: 7 })).toBe(
      '\x1b_Ga=T,f=100,t=d,c=4,r=3,i=7,m=0;AQID\x1b\\',
    )
  })

  test('base64 按 4096 字符分块，首块带完整控制串、后续块只带 m', () => {
    const data = new Uint8Array(5000)
    for (let index = 0; index < data.length; index += 1) data[index] = index % 251
    const base64 = Buffer.from(data).toString('base64')
    const encoded = encodeKitty(data, { columns: 80, rows: 24, id: 123 })
    const parts = encoded.split('\x1b\\').filter((part) => part !== '')
    expect(parts).toHaveLength(2)
    expect(encoded.endsWith('\x1b\\')).toBe(true)
    expect(parts.every((part) => part.startsWith('\x1b_G'))).toBe(true)

    const first = sequencePart(parts[0]!)
    const second = sequencePart(parts[1]!)
    expect(first.control).toBe('a=T,f=100,t=d,c=80,r=24,i=123,m=1')
    expect(second.control).toBe('m=0')
    expect(first.payload).toHaveLength(KITTY_CHUNK_SIZE)
    expect(first.payload.length).toBeLessThanOrEqual(KITTY_CHUNK_SIZE)
    expect(second.payload).toHaveLength(base64.length - KITTY_CHUNK_SIZE)
    expect(first.payload).toMatch(/^[A-Za-z0-9+/=]+$/)
    expect(second.payload).toMatch(/^[A-Za-z0-9+/=]+$/)
    expect(Buffer.from(first.payload + second.payload, 'base64').equals(Buffer.from(data))).toBe(
      true,
    )
  })

  test('恰好 4096 个 base64 字符不拆块，多 1 字符就分两块', () => {
    const one = encodeKitty(new Uint8Array(3072), { columns: 1, rows: 1 })
    expect(one.split('\x1b\\').filter((part) => part !== '')).toHaveLength(1)
    const two = encodeKitty(new Uint8Array(3073), { columns: 1, rows: 1 })
    const parts = two.split('\x1b\\').filter((part) => part !== '')
    expect(parts).toHaveLength(2)
    expect(sequencePart(parts[1]!).control).toBe('m=0')
  })

  test('参数与安全上限校验', () => {
    const data = new Uint8Array([1])
    expect(() => encodeKitty(data, { columns: 0, rows: 1 })).toThrow(RangeError)
    expect(() => encodeKitty(data, { columns: 1, rows: -1 })).toThrow(RangeError)
    expect(() => encodeKitty(data, { columns: 1.5, rows: 1 })).toThrow(RangeError)
    expect(() => encodeKitty(data, { columns: MAX_IMAGE_DIMENSION + 1, rows: 1 })).toThrow(
      RangeError,
    )
    expect(() => encodeKitty(data, { columns: 1, rows: 1, id: 0 })).toThrow(RangeError)
    expect(() => encodeKitty(data, { columns: 1, rows: 1, id: 1.5 })).toThrow(RangeError)
    expect(() => encodeKitty(new Uint8Array(0), { columns: 1, rows: 1 })).toThrow(RangeError)
    expect(() => encodeKitty('nope' as unknown as Uint8Array, { columns: 1, rows: 1 })).toThrow(
      TypeError,
    )
    expect(() =>
      encodeKitty(new Uint8Array(MAX_PROTOCOL_BYTES + 1), { columns: 1, rows: 1 }),
    ).toThrow(RangeError)
  })
})

describe('encodeITerm2', () => {
  test('OSC 1337 File 头、base64 文件名与载荷', () => {
    const data = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
    const name = '截图 1.png'
    const sequence = encodeITerm2(data, { name, width: 40, height: 20 })
    expect(sequence.startsWith('\x1b]1337;File=')).toBe(true)
    expect(sequence.endsWith('\x07')).toBe(true)
    const body = sequence.slice('\x1b]1337;File='.length, -1)
    const colon = body.indexOf(':')
    expect(colon).toBeGreaterThan(0)
    const header = body.slice(0, colon)
    const payload = body.slice(colon + 1)
    expect(header).toBe(
      `name=${Buffer.from(name, 'utf8').toString('base64')};inline=1;size=4;width=40;height=20`,
    )
    expect(payload).toBe(Buffer.from(data).toString('base64'))
    expect(Buffer.from(payload, 'base64').equals(Buffer.from(data))).toBe(true)
  })

  test('默认文件名与宽高，宽高白名单校验/夹紧', () => {
    const data = new Uint8Array([7])
    const defaults = encodeITerm2(data)
    expect(defaults).toContain(
      `name=${Buffer.from('image.png', 'utf8').toString('base64')};inline=1;size=1;width=auto;height=auto:`,
    )

    const malicious = encodeITerm2(data, {
      name: 'a\x1b]0;x\x07.png',
      width: '40;inline=0',
      height: '<evil>',
    })
    const header = malicious.slice('\x1b]1337;File='.length, malicious.indexOf(':', 13))
    expect(header).not.toContain('\x1b')
    expect(header).not.toContain('\x07')
    expect(header).toContain('width=auto;height=auto')
    const nameMatch = /name=([A-Za-z0-9+/=]+);/.exec(header)
    expect(Buffer.from(nameMatch![1]!, 'base64').toString('utf8')).toBe('a\x1b]0;x\x07.png')

    const clamped = encodeITerm2(data, { width: '99999px', height: '150%' })
    expect(clamped).toContain(`width=${MAX_IMAGE_DIMENSION}px;height=100%:`)
    const numeric = encodeITerm2(data, { width: 12.4, height: 0 })
    expect(numeric).toContain('width=12;height=auto:')
    const percent = encodeITerm2(data, { width: '50%', height: 'auto' })
    expect(percent).toContain('width=50%;height=auto:')
  })

  test('空数据/非法类型/超上限抛错', () => {
    expect(() => encodeITerm2(new Uint8Array(0))).toThrow(RangeError)
    expect(() => encodeITerm2('bad' as unknown as Uint8Array)).toThrow(TypeError)
    expect(() => encodeITerm2(new Uint8Array(MAX_PROTOCOL_BYTES + 1))).toThrow(RangeError)
  })
})

describe('encodeSixel', () => {
  test('合法 Sixel 结构：开头、光栅尺寸、调色板、数据字符与结束符', () => {
    const rgba = new Uint8Array([
      255, 0, 0, 255, 255, 0, 0, 255, 255, 0, 0, 255, 255, 0, 0, 255,
      0, 255, 0, 255, 0, 255, 0, 255, 0, 255, 0, 255, 0, 255, 0, 255,
    ])
    const sequence = encodeSixel(rgba, 8, 1)
    expect(sequence.startsWith('\x1bP0;1;0q')).toBe(true)
    expect(sequence.endsWith('\x1b\\')).toBe(true)
    const body = sequence.slice('\x1bP0;1;0q'.length, -2)
    expect(body.startsWith('"1;1;8;1')).toBe(true)
    expect(body).toMatch(/^[\x20-\x7e]+$/)
    expect(body).not.toContain('\x1b')

    const palette = [...body.matchAll(/#(\d+);2;(\d+);(\d+);(\d+)/g)]
    expect(palette).toHaveLength(2)
    expect(palette.map((match) => match.slice(1).join(','))).toEqual([
      '0,100,0,0',
      '1,0,100,0',
    ])

    // 去掉光栅属性、调色板定义与选色后，剩余必须是合法六进制数据/控制字符。
    const dataPart = body
      .replace(/^"1;1;\d+;\d+/, '')
      .replace(/#\d+;2;\d{1,3};\d{1,3};\d{1,3}/g, '')
      .replace(/#\d+/g, '')
    expect(dataPart).toMatch(/^(?:!\d+[?-~]|[?-~]|\$|-)*$/)
    // 高度 1 只点亮每个六行带的第一行（bit0），掩码 1 → 字符 '@'。
    expect(dataPart).toContain('!4@')
  })

  test('6 行一带：高度 7 产生 2 带（1 个 - 分隔），光栅尺寸随入参变化', () => {
    const width = 2
    const height = 7
    const rgba = new Uint8Array(width * height * 4)
    for (let pixel = 0; pixel < width * height; pixel += 1) {
      rgba[pixel * 4] = 255
      rgba[pixel * 4 + 3] = 255
    }
    const sequence = encodeSixel(rgba, width, height)
    expect(sequence.startsWith('\x1bP0;1;0q')).toBe(true)
    expect(sequence.endsWith('\x1b\\')).toBe(true)
    const body = sequence.slice('\x1bP0;1;0q'.length, -2)
    expect(body.startsWith('"1;1;2;7')).toBe(true)
    expect(body.split('-')).toHaveLength(2)
  })

  test('6x6x6 量化：128 灰 → 60,60,60；相近颜色合并到同一调色板项', () => {
    const gray = encodeSixel(new Uint8Array([128, 128, 128, 255]), 1, 1)
    expect(gray).toContain('#0;2;60;60;60')

    const near = new Uint8Array([
      255, 0, 0, 255,
      250, 5, 0, 255,
    ])
    const nearSeq = encodeSixel(near, 2, 1)
    const palette = [...nearSeq.matchAll(/#(\d+);2;(\d+);(\d+);(\d+)/g)]
    expect(palette).toHaveLength(1)
    expect(palette[0]!.slice(1).join(',')).toBe('0,100,0,0')
  })

  test('非法尺寸、数据不足与安全上限', () => {
    const onePixel = new Uint8Array([255, 0, 0, 255])
    expect(() => encodeSixel(onePixel, 0, 1)).toThrow(RangeError)
    expect(() => encodeSixel(onePixel, 1, 0)).toThrow(RangeError)
    expect(() => encodeSixel(onePixel, 1.5, 1)).toThrow(RangeError)
    expect(() => encodeSixel(onePixel, MAX_IMAGE_DIMENSION + 1, 1)).toThrow(RangeError)
    expect(() => encodeSixel(new Uint8Array(3), 1, 1)).toThrow(RangeError)
    expect(() => encodeSixel('bad' as unknown as Uint8Array, 1, 1)).toThrow(TypeError)
    expect(() => encodeSixel(new Uint8Array(MAX_PROTOCOL_BYTES + 1), 1, 1)).toThrow(RangeError)
    expect(() => encodeSixel(new Uint8Array(0), 2001, 2001)).toThrow(RangeError)
  })
})

describe('resolveImageRenderer', () => {
  test('按协议返回编码器，halfblock 的 encode 返回 null', () => {
    const data = new Uint8Array([1, 2, 3])

    const kitty = resolveImageRenderer('kitty')
    expect(kitty.protocol).toBe('kitty')
    expect(kitty.fallback).toBe(false)
    expect(kitty.encode(data, { columns: 5, rows: 6, id: 9 })).toBe(
      encodeKitty(data, { columns: 5, rows: 6, id: 9 }),
    )
    expect(kitty.encode(data)).toBe(encodeKitty(data, { columns: 40, rows: 20 }))

    const iterm2 = resolveImageRenderer('iterm2')
    expect(iterm2.protocol).toBe('iterm2')
    expect(iterm2.fallback).toBe(false)
    expect(iterm2.encode(data, { name: 'x.png', width: 10, height: 5 })).toBe(
      encodeITerm2(data, { name: 'x.png', width: 10, height: 5 }),
    )

    const sixel = resolveImageRenderer('sixel')
    expect(sixel.protocol).toBe('sixel')
    expect(sixel.fallback).toBe(false)
    const rgba = new Uint8Array([255, 0, 0, 255])
    expect(sixel.encode(rgba, { pixelWidth: 1, pixelHeight: 1 })).toBe(encodeSixel(rgba, 1, 1))
    expect(() => sixel.encode(rgba)).toThrow(RangeError)
  })

  test('未知协议/禁用/能力关闭都回退 halfblock', () => {
    expectHalfblock(resolveImageRenderer('halfblock'))
    expectHalfblock(resolveImageRenderer('bogus'))
    expectHalfblock(resolveImageRenderer(''))
    expectHalfblock(resolveImageRenderer('kitty', { enabled: false }))
    expectHalfblock(
      resolveImageRenderer('kitty', { capabilities: { supportsKittyGraphics: false } }),
    )
    expectHalfblock(resolveImageRenderer('kitty', { supportsKittyGraphics: false }))
    expectHalfblock(resolveImageRenderer('sixel', { capabilities: { supportsSixel: false } }))
    expectHalfblock(
      resolveImageRenderer('iterm2', { capabilities: { supportsITerm2Images: false } }),
    )

    expect(resolveImageRenderer('kitty', { capabilities: { supportsKittyGraphics: true } }).protocol).toBe(
      'kitty',
    )
    expect(resolveImageRenderer('sixel', { supportsSixel: true }).protocol).toBe('sixel')
    expect(
      resolveImageRenderer('iterm2', { capabilities: { supportsITerm2Images: true } }).protocol,
    ).toBe('iterm2')
  })

  test('渲染器字节上限可收紧且不超过全局上限', () => {
    const kitty = resolveImageRenderer('kitty', { maxBytes: 4 })
    expect(() => kitty.encode(new Uint8Array(5))).toThrow(RangeError)
    expect(() => kitty.encode(new Uint8Array(0))).toThrow(RangeError)
    expect(kitty.encode(new Uint8Array(4))).toContain('\x1b_G')

    const iterm2 = resolveImageRenderer('iterm2', { maxBytes: 1 })
    expect(() => iterm2.encode(new Uint8Array(2))).toThrow(RangeError)
    const sixel = resolveImageRenderer('sixel', { maxBytes: 3 })
    expect(() => sixel.encode(new Uint8Array(4), { pixelWidth: 1, pixelHeight: 1 })).toThrow(
      RangeError,
    )

    expect(MAX_PROTOCOL_BYTES).toBe(16 * 1024 * 1024)
    expect(MAX_IMAGE_DIMENSION).toBe(4096)
    expect(MAX_SIXEL_PIXELS).toBe(4_000_000)
  })
})
