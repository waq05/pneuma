/**
 * `core/tools/fs-tools.ts` 的测试（W14 + 2026-11-23 图片格式适配批）：read 的图片三档分流、
 * 二进制拒读与字符硬顶。
 *
 * 图片三档是这一批的主要验收面：
 *   - 能喂视觉（png/jpeg/gif/webp）：文案与 `images` **逐字不变**；
 *   - BMP：转码后 `images` 是 PNG data URL，但回执仍写 `image/bmp`（读图卡靠这句固定文案认领）；
 *   - SVG/ICO/AVIF：没有 `images`，字节落进附件仓库，回执说明「视觉接口不认、画面在会话区」。
 * 三档都额外带一份 `card: 'media'` 的 presentation——那是给没有 dock 的手机端取像素用的。
 *
 * 涉及附件仓库的用例全部换到临时目录（`setAttachmentStoreForTest`），真实 `~/.dsc` 一个
 * 字节都不碰。
 *
 * 未覆盖面（明细里有、这里不造假）：write / edit 的 CAS 分支需要在 `stat` 与写回之间由
 * 第三方改 mtime，不改源码没法稳定制造，见报告的不可测项。
 *
 * @module dsc/core/tools/w14-fs-tools.spec
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, test } from 'vitest'
import { createTempDir } from '../../../tests/support/tmp-dir.js'
import type { ToolContext, ToolOutput } from '../tools.js'
import { AttachmentStore, setAttachmentStoreForTest } from '../attachments.js'
import { createReadTool } from './fs-tools.js'

const DIR = createTempDir('dsc-w14-fs-')
mkdirSync(DIR, { recursive: true })
// 附件仓库换到临时目录：read 读图现在会把字节落进仓库（媒体卡要靠同源 url），
// 默认仓库会写真实 ~/.dsc。
setAttachmentStoreForTest(new AttachmentStore({ root: join(DIR, 'attachments') }))
afterAll(() => {
  setAttachmentStoreForTest(null)
})

const read = createReadTool()

/** 真实可解码的 1×1 PNG（与 `tests/integration/attachments.int.spec.ts` 同一份字节）。 */
const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

/** 造一张 1×1、24bpp、BI_RGB 的合法 BMP（像素 BGR = 0x30/0x20/0x10）。 */
function tinyBmp(): Buffer {
  const rowSize = 4
  const offset = 54
  const out = Buffer.alloc(offset + rowSize)
  out.write('BM', 0, 'ascii')
  out.writeUInt32LE(out.length, 2)
  out.writeUInt32LE(offset, 10)
  out.writeUInt32LE(40, 14)
  out.writeInt32LE(1, 18)
  out.writeInt32LE(1, 22)
  out.writeUInt16LE(1, 26)
  out.writeUInt16LE(24, 28)
  out.writeUInt32LE(0, 30)
  out.writeUInt32LE(rowSize, 34)
  out[54] = 0x30
  out[55] = 0x20
  out[56] = 0x10
  return out
}

/** 一段能被文本嗅探认出来的 SVG（根元素在小窗口内）。 */
const SVG_BYTES = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>', 'utf8')

/** 一张 AVIF 的头部（`ftyp` 偏移 4、品牌 `avif` 偏移 8）。 */
const AVIF_BYTES = Buffer.concat([Buffer.from([0x00, 0x00, 0x00, 0x1c]), Buffer.from('ftypavif', 'ascii'), Buffer.alloc(8)])

/** 工具上下文：只填 read 真的会用的两个字段（其余按类型补个空）。 */
function ctx(cwd: string = DIR): ToolContext {
  return {
    cwd,
    signal: new AbortController().signal,
    sessionId: 'w14-fs-tools',
    sessionPath: join(cwd, 'session.jsonl'),
  } as unknown as ToolContext
}

/** 结果是不是图片附件形状。 */
function asOutput(value: string | ToolOutput): ToolOutput {
  if (typeof value === 'string') throw new Error(`期望图片附件输出，实际是文本：${value.slice(0, 80)}`)
  return value
}

/** 从输出里取媒体卡的那一件（并校验卡片外壳形状）。 */
function mediaItems(output: ToolOutput): Record<string, unknown>[] {
  const presentation = output.presentation as
    | { call?: Record<string, unknown>; result?: Record<string, unknown> }
    | undefined
  expect(presentation?.call).toEqual({ card: 'media', kind: 'image' })
  const result = presentation?.result as Record<string, unknown>
  expect(result['card']).toBe('media')
  expect(result['kind']).toBe('image')
  const items = result['items'] as Record<string, unknown>[]
  expect(items).toHaveLength(1)
  return items
}

describe('read：图片三档分流', () => {
  test('视觉格式（PNG）：文案与 images 逐字不变，额外多一份媒体卡 presentation', async () => {
    mkdirSync(DIR, { recursive: true })
    const file = join(DIR, 'tiny.png')
    writeFileSync(file, PNG_BYTES)
    const out = asOutput(await read.run({ path: file }, ctx()))
    // 这句固定文案是读图卡（`read-image-model.ts`）的认领依据，改一个字节那张卡就出不来。
    expect(out.text).toBe(`已加载图片 ${file}（image/png，${String(PNG_BYTES.length)} 字节），图在附件里。`)
    expect(out.images).toEqual([`data:image/png;base64,${PNG_BYTES.toString('base64')}`])

    const item = mediaItems(out)[0] as Record<string, unknown>
    expect(item['mime']).toBe('image/png')
    expect(item['bytes']).toBe(PNG_BYTES.length)
    expect(item['name']).toBe('tiny.png')
    expect(item['url']).toMatch(/^\/api\/attachments\/[0-9a-f]{64}\?name=/)
  })

  test('BMP：images 是转码后的 PNG data URL，回执文案的 mime 仍是 image/bmp', async () => {
    const file = join(DIR, 'tiny.bmp')
    const bmp = tinyBmp()
    writeFileSync(file, bmp)
    const out = asOutput(await read.run({ path: file }, ctx()))
    expect(out.text).toBe(`已加载图片 ${file}（image/bmp，${String(bmp.length)} 字节），图在附件里。`)
    expect(out.images?.[0]?.startsWith('data:image/png;base64,')).toBe(true)

    // 落进仓库的是转码后的 PNG：媒体卡按同源 url 直接画，mime 也报 PNG。
    const item = mediaItems(out)[0] as Record<string, unknown>
    expect(item['mime']).toBe('image/png')
    expect(item['name']).toBe('tiny.bmp')
  })

  test('SVG：不返回 images，字节落附件仓库，回执说清「视觉接口不认」', async () => {
    const file = join(DIR, 'pic.svg')
    writeFileSync(file, SVG_BYTES)
    const out = asOutput(await read.run({ path: file }, ctx()))
    expect(out.images).toBeUndefined()
    expect(out.text).toBe(
      `已加载图片 ${file}（image/svg+xml，${String(SVG_BYTES.length)} 字节）。这个格式视觉接口不认，画面已在会话区显示，你看不到像素。`,
    )
    const item = mediaItems(out)[0] as Record<string, unknown>
    expect(item['mime']).toBe('image/svg+xml')
    expect(item['url']).toMatch(/^\/api\/attachments\/[0-9a-f]{64}\?name=/)
  })

  test('AVIF：同 SVG 一档（没有 images，有媒体卡）', async () => {
    const file = join(DIR, 'photo.avif')
    writeFileSync(file, AVIF_BYTES)
    const out = asOutput(await read.run({ path: file }, ctx()))
    expect(out.images).toBeUndefined()
    expect(out.text).toContain('（image/avif，')
    expect(out.text).toContain('这个格式视觉接口不认')
    expect(mediaItems(out)[0]?.['mime']).toBe('image/avif')
  })

  test('ICO：同 SVG 一档（按扩展名认 image/x-icon）', async () => {
    const file = join(DIR, 'favicon.ico')
    writeFileSync(file, Buffer.from([0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x10, 0x10, 0x00, 0x00]))
    const out = asOutput(await read.run({ path: file }, ctx()))
    expect(out.images).toBeUndefined()
    expect(out.text).toContain('（image/x-icon，')
    expect(mediaItems(out)[0]?.['mime']).toBe('image/x-icon')
  })

  test('超过 6MB 的图拒读，理由里点名上限', async () => {
    const file = join(DIR, 'huge.png')
    writeFileSync(file, Buffer.alloc(6 * 1024 * 1024 + 1))
    await expect(read.run({ path: file }, ctx())).rejects.toThrow(/超过 6MB 上限/)
  })
})

describe('read：二进制与字符硬顶', () => {
  test('带 NUL 字节的文件拒读，指向 bash + 格式工具', async () => {
    const file = join(DIR, 'blob.bin')
    writeFileSync(file, Buffer.from([0x61, 0x00, 0x62]))
    await expect(read.run({ path: file }, ctx())).rejects.toThrow(/二进制文件/)
  })

  test('超长输出在字符顶处截断，并教模型用 offset 续读', async () => {
    const file = join(DIR, 'long.txt')
    const line = 'x'.repeat(200)
    writeFileSync(file, Array.from({ length: 120 }, (_unused, index) => `${String(index)}-${line}`).join('\n'), 'utf8')
    const out = await read.run({ path: file }, ctx())
    expect(typeof out).toBe('string')
    expect(String(out)).toContain('字符上限')
    expect(String(out)).toContain('用 offset 续读')
  })
})
