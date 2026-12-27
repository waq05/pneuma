/**
 * BiDi 与宽度：RTL 探测、控制符剥离、终端安全净化、ambiguous 宽度、cellWidth 与折行。
 *
 * @module dsc-tui/app/text-direction.spec
 */
import { describe, expect, test } from 'vitest'
import {
  BIDI_FSI,
  BIDI_PDI,
  bidiSafeTerminalText,
  cellWidth,
  containsBidiControls,
  detectAmbiguousWide,
  hasRtlChars,
  isolateRtl,
  stripBidiControls,
  wrapBidiText,
} from './text-direction.js'

describe('hasRtlChars / containsBidiControls / stripBidiControls', () => {
  test('识别希伯来/阿拉伯字母与方向标记', () => {
    expect(hasRtlChars('שלום')).toBe(true)
    expect(hasRtlChars('مرحبا')).toBe(true)
    expect(hasRtlChars('hello שלום')).toBe(true)
    expect(hasRtlChars('\u200f')).toBe(true)
    expect(hasRtlChars('\u061c')).toBe(true)
    expect(hasRtlChars('hello')).toBe(false)
    expect(hasRtlChars('你好世界')).toBe(false)
    expect(hasRtlChars('12345')).toBe(false)
    expect(hasRtlChars('😀')).toBe(false)
    expect(hasRtlChars('')).toBe(false)
  })

  test('识别并剥离全部 BiDi 控制符', () => {
    const all =
      '\u200e\u200f\u061c\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069\u206a\u206b\u206c\u206d\u206e\u206f'
    for (const mark of all) {
      expect(containsBidiControls(`a${mark}b`)).toBe(true)
    }
    expect(containsBidiControls(all)).toBe(true)
    expect(containsBidiControls('שלום hello')).toBe(false)
    expect(containsBidiControls('')).toBe(false)
    expect(stripBidiControls(`a${all}b`)).toBe('ab')
    expect(stripBidiControls(all)).toBe('')
    expect(stripBidiControls('abc')).toBe('abc')
    expect(stripBidiControls('')).toBe('')
  })
})

describe('isolateRtl', () => {
  test('用 FSI/PDI 包裹非空文本', () => {
    expect(BIDI_FSI).toBe('\u2068')
    expect(BIDI_PDI).toBe('\u2069')
    expect(isolateRtl('שלום')).toBe('\u2068שלום\u2069')
    expect(isolateRtl('hello')).toBe('\u2068hello\u2069')
    expect(isolateRtl('')).toBe('')
  })
})

describe('bidiSafeTerminalText', () => {
  test('剥 ANSI/OSC、C0/C1/DEL 与 BiDi 控制符，保留换行与制表', () => {
    const dirty =
      'a\x1b[31mb\x1b]0;title\x07c\u0000\u0007\u000b\u007f\u0085\u202ed\u2066e\u061cf\u206ag\th\ni\r\nj'
    expect(bidiSafeTerminalText(dirty)).toBe('abcdefg\th\ni\nj')
    expect(bidiSafeTerminalText('a\n\nb\n')).toBe('a\n\nb\n')
    expect(bidiSafeTerminalText('')).toBe('')
  })

  test('OSC 安全：链接/标题注入被剥离，输出不含 ESC/BEL/C1/BiDi 控制符', () => {
    const injected =
      'see \x1b]8;;https://evil.example\x07click\x1b]8;;\x07 \u202ehttp://x'
    const safe = bidiSafeTerminalText(injected)
    expect(safe).toBe('see click http://x')
    expect(safe).not.toContain('\x1b')
    expect(safe).not.toContain('\x07')
    expect(safe).not.toContain('\u202e')
    expect(safe).not.toContain('\u009b')
    expect(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(safe)).toBe(false)
    expect(containsBidiControls(safe)).toBe(false)

    const title = bidiSafeTerminalText('\u2066evil\x1b]0;pwn\x07\nline2\u202e')
    expect(title).toBe('evil\nline2')
    expect(containsBidiControls(title)).toBe(false)
  })

  test('isolate 选项对含 RTL 的行包 FSI/PDI，保留换行', () => {
    expect(bidiSafeTerminalText('שלום', { isolate: true })).toBe('\u2068שלום\u2069')
    expect(bidiSafeTerminalText('שלום\nhello\nעולם', { isolate: true })).toBe(
      '\u2068שלום\u2069\nhello\n\u2068עולם\u2069',
    )
    expect(bidiSafeTerminalText('hello', { isolate: true })).toBe('hello')
    expect(bidiSafeTerminalText('\u202eשלום\u2066', { isolate: true })).toBe(
      '\u2068שלום\u2069',
    )
    expect(bidiSafeTerminalText('', { isolate: true })).toBe('')
  })
})

describe('detectAmbiguousWide', () => {
  test('默认关闭（不再按 LANG 自动开启）；只认显式环境变量', () => {
    expect(detectAmbiguousWide({})).toBe(false)
    // 中文系统 Git Bash 常设 LANG=zh_CN.UTF-8：不能自动按 2 列测暧昧宽度。
    expect(detectAmbiguousWide({ LANG: 'ja_JP.UTF-8' })).toBe(false)
    expect(detectAmbiguousWide({ LANG: 'zh_CN.UTF-8' })).toBe(false)
    expect(detectAmbiguousWide({ LANG: 'zh_TW.UTF-8' })).toBe(false)
    expect(detectAmbiguousWide({ LANG: 'ko_KR.UTF-8' })).toBe(false)
    expect(detectAmbiguousWide({ LANG: 'en_US.UTF-8' })).toBe(false)
    expect(detectAmbiguousWide({ LC_CTYPE: 'ja_JP.UTF-8', LANG: 'en_US.UTF-8' })).toBe(false)
    expect(detectAmbiguousWide({ LC_ALL: 'zh_CN.UTF-8', LC_CTYPE: 'en_US.UTF-8' })).toBe(false)

    expect(detectAmbiguousWide({ NUMA_AMBIGUOUS_WIDTH: '1', LANG: 'en_US.UTF-8' })).toBe(true)
    expect(detectAmbiguousWide({ NUMA_AMBIGUOUS_WIDTH: '0', LANG: 'ja_JP.UTF-8' })).toBe(false)
    expect(detectAmbiguousWide({ NUMA_AMBIGUOUS_WIDTH: 'narrow' })).toBe(false)
    expect(detectAmbiguousWide({ NUMA_AMBIGUOUS_WIDTH: 'wide' })).toBe(true)
    // 兼容旧变量名（仍属显式开关）。
    expect(detectAmbiguousWide({ AMBIGUOUS_WIDTH: 'true', LANG: 'en_US.UTF-8' })).toBe(true)
    expect(detectAmbiguousWide({ NUMA_AMBIGUOUS_WIDTH: 'bogus' })).toBe(false)
    expect(
      detectAmbiguousWide({
        NUMA_AMBIGUOUS_WIDTH: 'bogus',
        AMBIGUOUS_WIDTH: '0',
        LANG: 'ja_JP.UTF-8',
      }),
    ).toBe(false)
  })
})

describe('cellWidth', () => {
  test('BiDi 控制符/组合附加符零宽，双宽与 ambiguous 开关', () => {
    expect(cellWidth('')).toBe(0)
    expect(cellWidth('a')).toBe(1)
    expect(cellWidth('中')).toBe(2)
    expect(cellWidth('😀')).toBe(2)
    expect(cellWidth('中', { ambiguousWide: true })).toBe(2)
    expect(cellWidth('\n')).toBe(0)
    // 制表符/框线是表格几何基元，宽窄模式下都固定 1 列。
    expect(cellWidth('\t')).toBe(1)
    expect(cellWidth('\t', { ambiguousWide: true })).toBe(1)
    expect(cellWidth('\u0301')).toBe(0)
    expect(cellWidth('\u202e')).toBe(0)
    expect(cellWidth('\u2068')).toBe(0)
    expect(cellWidth('\u200d')).toBe(0)
    expect(cellWidth('\u200b')).toBe(0)
    expect(cellWidth('\ufe0f')).toBe(0)

    expect(cellWidth('±')).toBe(1)
    expect(cellWidth('±', { ambiguousWide: true })).toBe(2)
    expect(cellWidth('─')).toBe(1)
    // 框线字符固定按 1 列算（即使显式开了 ambiguousWide，表格边框也不能按 2 列变宽）。
    expect(cellWidth('─', { ambiguousWide: true })).toBe(1)
    expect(cellWidth('│', { ambiguousWide: true })).toBe(1)
    expect(cellWidth('┌', { ambiguousWide: true })).toBe(1)
    expect(cellWidth('α')).toBe(1)
    expect(cellWidth('α', { ambiguousWide: true })).toBe(2)
    expect(cellWidth('А')).toBe(1)
    expect(cellWidth('А', { ambiguousWide: true })).toBe(2)
    expect(cellWidth('·', { ambiguousWide: true })).toBe(2)

    expect(cellWidth('a中')).toBe(3)
    expect(cellWidth('中文', { ambiguousWide: true })).toBe(4)
    expect(cellWidth('e\u0301')).toBe(1)
  })
})

describe('wrapBidiText', () => {
  test('按逻辑顺序折行：空白断点、RTL 保持原序、CJK 按宽字符断', () => {
    expect(wrapBidiText('hello world', 5)).toBe('hello\nworld')
    expect(wrapBidiText('hello world', 20)).toBe('hello world')
    expect(wrapBidiText('שלום עולם', 5)).toBe('שלום\nעולם')
    expect(wrapBidiText('שלום עולם', 9)).toBe('שלום עולם')
    expect(wrapBidiText('你好世界', 4)).toBe('你好\n世界')
    expect(wrapBidiText('abcあいう', 5)).toBe('abcあ\nいう')
    expect(wrapBidiText('abcdefgh', 4)).toBe('abcd\nefgh')
    expect(wrapBidiText('ab cd', 4)).toBe('ab\ncd')
    expect(wrapBidiText('a\n\nb\n', 10)).toBe('a\n\nb\n')
    expect(wrapBidiText('a\r\nb', 10)).toBe('a\nb')
    expect(wrapBidiText('\u2068שלום\u2069', 4)).toBe('\u2068שלום\u2069')
    expect(wrapBidiText('abc\u200f def', 5)).toBe('abc\u200f\ndef')
  })

  test('ambiguous 宽度开关影响断点', () => {
    expect(wrapBidiText('±±±', 4)).toBe('±±±')
    expect(wrapBidiText('±±±', 4, { ambiguousWide: true })).toBe('±±\n±')
  })

  test('isolate 选项对含 RTL 的折行结果包 FSI/PDI', () => {
    expect(wrapBidiText('שלום עולם', 5, { isolate: true })).toBe(
      '\u2068שלום\u2069\n\u2068עולם\u2069',
    )
    expect(wrapBidiText('hello\nשלום', 5, { isolate: true })).toBe(
      'hello\n\u2068שלום\u2069',
    )
    expect(wrapBidiText('hello', 5, { isolate: true })).toBe('hello')
  })

  test('非法列宽原样返回，空串返回空串', () => {
    expect(wrapBidiText('hello world', 0)).toBe('hello world')
    expect(wrapBidiText('hello world', -5)).toBe('hello world')
    expect(wrapBidiText('hello world', Number.NaN)).toBe('hello world')
    expect(wrapBidiText('', 5)).toBe('')
  })
})
