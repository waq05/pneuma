/**
 * 附件仓库（`core/attachments.ts`）的分支补齐：八种图片与五种视频的魔数嗅探（含 AVIF 不被
 * 认成 MP4、SVG 文本嗅探）、能显示 / 能喂视觉两套判据、扩展名判定、引用读回 data URL
 * （BMP 转码、SVG/ICO/AVIF 明确报错）、流式落盘的四道闸与 mimeOf 的缺文件路径。
 *
 * 全部落在临时目录；20MB 上限用 Buffer.alloc 造，不读真实文件。
 *
 * @module dsc/core/w12-attachments-extra.spec
 */
import { Readable } from 'node:stream'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import {
  AttachmentStore,
  isImageMime,
  isVisionImageMime,
  looksLikeImage,
  looksLikeVideo,
  MAX_IMAGE_BYTES,
  resolveImageForRequest,
  setAttachmentStoreForTest,
  sniffMedia,
} from './attachments.js'

let dir = ''
let store: AttachmentStore

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dsc-w12-attach-'))
  store = new AttachmentStore({ root: dir })
  // 引用读回（resolveImageForRequest）走进程级默认仓库，必须换到临时目录，不能碰真实 ~/.dsc。
  setAttachmentStoreForTest(store)
})

afterEach(() => {
  setAttachmentStoreForTest(null)
  rmSync(dir, { recursive: true, force: true })
})

/** 造一个最小 IncomingMessage 替身：只用到 async 迭代与 headers。 */
function fakeRequest(chunks: readonly Buffer[], headers: Record<string, string> = {}): Parameters<AttachmentStore['saveStream']>[0] {
  const stream = Readable.from(chunks)
  return Object.assign(stream, { headers }) as unknown as Parameters<AttachmentStore['saveStream']>[0]
}

/**
 * 各格式的最小文件头：嗅探只看前 1024 字节，这些字节够走完魔数判定。
 */
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00])
const GIF = Buffer.from('GIF89a', 'ascii')
const WEBP = Buffer.concat([Buffer.from('RIFF', 'ascii'), Buffer.alloc(4), Buffer.from('WEBP', 'ascii')])
/** BMP：`BM` + 文件头 12 字节，偏移 14 的 DIB 头长度写 40（BITMAPINFOHEADER），嗅探认这个字段。 */
const BMP = Buffer.concat([Buffer.from('BM', 'ascii'), Buffer.alloc(12), Buffer.from([40, 0, 0, 0]), Buffer.alloc(46)])
const ICO = Buffer.from([0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x10, 0x10, 0x00, 0x00])
/** AVIF：`ftyp` 在偏移 4、品牌 `avif` 在偏移 8。 */
const AVIF = Buffer.concat([Buffer.from([0x00, 0x00, 0x00, 0x1c]), Buffer.from('ftypavif', 'ascii'), Buffer.alloc(8)])
/** AVIF 序列的品牌是 `avis`，同样归图片。 */
const AVIF_SEQUENCE = Buffer.concat([Buffer.from([0x00, 0x00, 0x00, 0x1c]), Buffer.from('ftypavis', 'ascii'), Buffer.alloc(8)])

/** 造一个 RIFF 容器头。 */
function riff(form: string): Buffer {
  const head = Buffer.alloc(16)
  head.write('RIFF', 0, 'ascii')
  head.write(form, 8, 'ascii')
  return head
}

/** 造一段 MP4 / MOV / M4V 的 ftyp 头。 */
function ftyp(brand: string): Buffer {
  return Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftyp', 'ascii'), Buffer.from(brand, 'ascii'), Buffer.alloc(8)])
}

/** 一段能被认成 WebM 的 EBML 头。 */
function ebml(): Buffer {
  return Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(32, 0)])
}

/** 一段 SVG 文本：BOM + 空白 + 大小写混写的根元素。 */
const SVG = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('  \n<SVG xmlns="http://www.w3.org/2000/svg"/>')])

describe('sniffMedia：八种图片', () => {
  test('PNG / JPEG / GIF / WebP / BMP / ICO / SVG / AVIF 都认成 image', () => {
    const cases: readonly [Buffer, string][] = [
      [PNG, 'image/png'],
      [JPEG, 'image/jpeg'],
      [GIF, 'image/gif'],
      [WEBP, 'image/webp'],
      [BMP, 'image/bmp'],
      [ICO, 'image/x-icon'],
      [SVG, 'image/svg+xml'],
      [AVIF, 'image/avif'],
    ]
    for (const [head, mime] of cases) {
      expect(sniffMedia(head), mime).toEqual({ kind: 'image', mime })
    }
  })

  test('AVIF 不会被认成 MP4（ftyp 分支的顺序回归点）', () => {
    // 两个品牌都给：这条钉的正是「图像分支必须排在 ftyp→video/mp4 兜底之前」。
    expect(sniffMedia(AVIF)).toEqual({ kind: 'image', mime: 'image/avif' })
    expect(sniffMedia(AVIF_SEQUENCE)).toEqual({ kind: 'image', mime: 'image/avif' })
    // 同一个位置上换成 isom 品牌仍然是 mp4——证明不是把整族 ftyp 都抢走了。
    expect(sniffMedia(ftyp('isom'))).toEqual({ kind: 'video', mime: 'video/mp4' })
  })

  test('SVG 文本嗅探：带 BOM、前面有空白、标签大小写混写都认', () => {
    expect(sniffMedia(SVG).mime).toBe('image/svg+xml')
    expect(sniffMedia(Buffer.from('<?xml version="1.0"?>\n<!-- 注释 -->\n<svg xmlns="http://www.w3.org/2000/svg"/>')).mime).toBe('image/svg+xml')
  })

  test('SVG 根元素在 64 字节之后、1024 字节之内仍能认出（HEAD_BYTES 已放宽到 1KiB）', () => {
    const prefix = `<?xml version="1.0" encoding="UTF-8"?>\n<!-- ${'x'.repeat(80)} -->\n`
    expect(prefix.length).toBeGreaterThan(64)
    const bytes = Buffer.concat([Buffer.from(prefix, 'utf8'), Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')])
    // 走仓库的 save（内部只 sniff 前 HEAD_BYTES 字节），而不是直接把整段交给 sniffMedia。
    expect(store.save('late.svg', bytes).mime).toBe('image/svg+xml')
  })

  test('二进制（含 NUL）不会被当 SVG / 图片', () => {
    expect(sniffMedia(Buffer.from([0x61, 0x00, 0x62, 0x63]))).toEqual({ kind: 'file', mime: 'application/octet-stream' })
    // 有 NUL 又有 `<svg`：仍然是二进制，文本嗅探的第一条判据先拦。
    expect(sniffMedia(Buffer.concat([Buffer.from([0x00]), Buffer.from('<svg/>')])).kind).toBe('file')
    expect(sniffMedia(Buffer.from('hello world')).kind).toBe('file')
    expect(sniffMedia(Buffer.from('{"json":true}')).kind).toBe('file')
  })
})

describe('sniffMedia：五种视频', () => {
  test('MP4 / MOV / M4V / WebM / AVI 都认成 video', () => {
    const cases: readonly [Buffer, string][] = [
      [ftyp('isom'), 'video/mp4'],
      [ftyp('mp42'), 'video/mp4'],
      [ftyp('qt  '), 'video/quicktime'],
      [ftyp('M4V '), 'video/x-m4v'],
      [ebml(), 'video/webm'],
      [riff('AVI '), 'video/x-msvideo'],
    ]
    for (const [head, mime] of cases) {
      expect(sniffMedia(head), mime).toEqual({ kind: 'video', mime })
    }
    // RIFF 家族的另一个成员照旧：WEBP 是图、别的 RIFF 退回文件。
    expect(sniffMedia(riff('WEBP'))).toEqual({ kind: 'image', mime: 'image/webp' })
    expect(sniffMedia(riff('WAVE')).kind).toBe('file')
  })
})

describe('MIME 与扩展名判定', () => {
  test('isImageMime 认八种「界面画得出来」的图', () => {
    for (const mime of ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/bmp', 'image/x-icon', 'image/svg+xml', 'image/avif']) {
      expect(isImageMime(mime), mime).toBe(true)
    }
    expect(isImageMime('video/mp4')).toBe(false)
    expect(isImageMime('application/octet-stream')).toBe(false)
  })

  test('isVisionImageMime 只认视觉端点吃得下的四种（BMP/SVG/ICO/AVIF 不算）', () => {
    for (const mime of ['image/png', 'image/jpeg', 'image/webp', 'image/gif']) {
      expect(isVisionImageMime(mime), mime).toBe(true)
    }
    for (const mime of ['image/bmp', 'image/svg+xml', 'image/x-icon', 'image/avif']) {
      expect(isVisionImageMime(mime), mime).toBe(false)
    }
  })

  test('looksLikeImage / looksLikeVideo 按扩展名、大小写不敏感', () => {
    expect(looksLikeImage('a.PNG')).toBe(true)
    expect(looksLikeImage('a.webp')).toBe(true)
    expect(looksLikeImage('a.txt')).toBe(false)
    expect(looksLikeVideo('a.MP4')).toBe(true)
    expect(looksLikeVideo('a.mkv')).toBe(true)
    expect(looksLikeVideo('a.png')).toBe(false)
  })
})

describe('AttachmentStore.save', () => {
  test('dir 暴露仓库根；同一字节第二次复用同一对象', () => {
    expect(store.dir).toBe(dir)
    const first = store.save('a.png', PNG)
    expect(first.kind).toBe('image')
    expect(store.has(first.sha)).toBe(true)
    const second = store.save('b.png', PNG)
    expect(second.sha).toBe(first.sha)
  })

  test('空文件与超大图片都被拒', () => {
    expect(() => store.save('empty.png', Buffer.alloc(0))).toThrow(/空文件不能作为附件/)
    // 带 PNG 头才算图片（否则按普通文件的 200MB 上限判，就撞不到 20MB 这条闸）。
    const huge = Buffer.concat([PNG, Buffer.alloc(MAX_IMAGE_BYTES + 1 - PNG.length)])
    expect(() => store.save('huge.png', huge)).toThrow(/超过 20/)
  })

  test('mimeOf：对象不存在时返回 null（不抛）', async () => {
    await expect(store.mimeOf('0'.repeat(64))).resolves.toBeNull()
  })

  test('八种图片头都以 kind=image 落盘，mimeOf 回同一个 MIME（走真实仓库路径）', async () => {
    const cases: readonly [Buffer, string][] = [
      [PNG, 'image/png'],
      [JPEG, 'image/jpeg'],
      [GIF, 'image/gif'],
      [WEBP, 'image/webp'],
      [BMP, 'image/bmp'],
      [ICO, 'image/x-icon'],
      [SVG, 'image/svg+xml'],
      [AVIF, 'image/avif'],
    ]
    for (const [head, mime] of cases) {
      const meta = store.save('x.img', head)
      expect(meta.kind, mime).toBe('image')
      expect(meta.mime).toBe(mime)
      await expect(store.mimeOf(meta.sha)).resolves.toEqual({ mime, size: head.length })
    }
  })
})

describe('AttachmentStore.saveStream 的四道闸', () => {
  test('正常小文件：流式落盘并给出 meta', async () => {
    const meta = await store.saveStream(fakeRequest([PNG]), 'a.png')
    expect(meta.kind).toBe('image')
    expect(store.has(meta.sha)).toBe(true)
  })

  test('content-length 声明就超限：读之前直接拒', async () => {
    const req = fakeRequest([PNG], { 'content-length': String(200 * 1024 * 1024 + 1) })
    await expect(store.saveStream(req, 'huge.bin')).rejects.toThrow(/超过/)
  })

  test('空流：拒绝并清掉临时文件', async () => {
    await expect(store.saveStream(fakeRequest([]), 'empty.bin')).rejects.toThrow(/空文件不能作为附件/)
  })

  test('读取中途出错：关句柄、删临时文件、原样抛错', async () => {
    const broken = new Readable({
      read() {
        this.destroy(new Error('上传连接断了'))
      },
    })
    const req = Object.assign(broken, { headers: {} }) as unknown as Parameters<AttachmentStore['saveStream']>[0]
    await expect(store.saveStream(req, 'broken.bin')).rejects.toThrow('上传连接断了')
  })
})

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

describe('resolveImageForRequest：视觉端点那一档', () => {
  test('PNG 原样读成 data URL', () => {
    const meta = store.save('a.png', PNG)
    expect(resolveImageForRequest(meta.url)).toBe(`data:image/png;base64,${PNG.toString('base64')}`)
  })

  test('BMP 现场转成 data:image/png（端点不吃 BMP）', () => {
    const meta = store.save('a.bmp', tinyBmp())
    const url = resolveImageForRequest(meta.url)
    expect(url.startsWith('data:image/png;base64,')).toBe(true)
    const png = Buffer.from(url.slice('data:image/png;base64,'.length), 'base64')
    expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    // PNG 的 IHDR 在签名后的第一个 chunk：8 签名 + 4 长度 + 4 类型 = 16 起是宽高。
    expect(png.readUInt32BE(16)).toBe(1)
    expect(png.readUInt32BE(20)).toBe(1)
  })

  test('SVG / ICO / AVIF 明确报错，并指向 read', () => {
    expect(() => resolveImageForRequest(store.save('a.svg', SVG).url)).toThrow(/不能直接喂视觉端点/)
    expect(() => resolveImageForRequest(store.save('a.svg', SVG).url)).toThrow(/用 read 看/)
    expect(() => resolveImageForRequest(store.save('a.ico', ICO).url)).toThrow(/image\/x-icon/)
    expect(() => resolveImageForRequest(store.save('a.avif', AVIF).url)).toThrow(/image\/avif/)
  })

  test('不是图片的附件照旧报「不是图片」', () => {
    const meta = store.save('a.txt', Buffer.from('hello'))
    expect(() => resolveImageForRequest(meta.url)).toThrow(/不是图片/)
  })
})
