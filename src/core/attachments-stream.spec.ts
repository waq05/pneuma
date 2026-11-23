/**
 * 附件仓库「从磁盘文件流式入库」（`AttachmentStore.saveFile`）与魔数收紧后的负向判据。
 *
 * 覆盖：
 *   - `saveFile` 与 `save()` 同字节得到同一个 sha；内容能读回、name 已洗白；
 *   - 内容寻址去重：同字节两次入库是同一个对象，不重复写盘；
 *   - 空文件、超 200MiB（stat 早退）、超 20MiB 图片（嗅探后按类别）、目录：各自被拒且文案指定；
 *   - 8MiB 文件走通，且 `readFileSync` 一次都没被调用（流式承诺的行为断言）；
 *   - 收紧后的负向判据：以 `BM` 开头的文本、全零开头的二进制、内联 `<svg>` 的 HTML 都不再被骗。
 *
 * 全部落在临时目录；超限文件用 `truncateSync` 造稀疏文件，不真写 200MiB。
 *
 * @module dsc/core/attachments-stream.spec
 */
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { AttachmentStore, MAX_IMAGE_BYTES, MAX_MEDIA_BYTES, sniffMedia } from './attachments.js'

/**
 * 记录 `readFileSync` 的调用路径：`saveFile` 的核心承诺是「大文件不整读」，用调用记录钉住。
 *
 * 只记录、不改行为（转发给真实现），所以同文件里其它用例照常工作。用 `vi.hoisted` 是因为
 * `vi.mock` 的工厂会在 import 求值前执行，普通 `const` 那时还在 TDZ 里。
 */
const readFileSyncCalls = vi.hoisted(() => [] as string[])
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  const tracked = ((path: unknown, ...rest: unknown[]) => {
    readFileSyncCalls.push(String(path))
    return (actual.readFileSync as (p: unknown, ...r: unknown[]) => unknown)(path, ...rest)
  }) as typeof actual.readFileSync
  return { ...actual, readFileSync: tracked }
})

let dir = ''
let store: AttachmentStore

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dsc-attach-stream-'))
  store = new AttachmentStore({ root: dir })
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

/** PNG 的头（嗅探只看这段魔数），后面补内容就得到一张「图片」。 */
const PNG_HEAD = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
/** MP4 的头（`ftyp` 偏移 4、品牌 `isom` 偏移 8），后面补内容就得到一段「视频」。 */
const MP4_HEAD = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom', 'ascii'), Buffer.alloc(8)])

/** 写一个文件并返回绝对路径。 */
function fixture(name: string, bytes: Buffer): string {
  const path = join(dir, name)
  writeFileSync(path, bytes)
  return path
}

/** 先写文件头再截断成稀疏文件：造「超过上限」的判据又不真占磁盘 / 内存。 */
function sparseFixture(name: string, head: Buffer, size: number): string {
  const path = fixture(name, head)
  truncateSync(path, size)
  return path
}

describe('AttachmentStore.saveFile：磁盘文件流式入库', () => {
  test('小文件：sha 与 save() 同字节一致，内容能读回，name 已洗白', async () => {
    const bytes = Buffer.concat([PNG_HEAD, Buffer.alloc(200, 0x33)])
    const path = fixture('a.png', bytes)
    const meta = await store.saveFile(path, 'a.png')
    expect(meta.kind).toBe('image')
    expect(meta.mime).toBe('image/png')
    expect(meta.bytes).toBe(bytes.length)
    expect(meta.name).toBe('a.png')
    expect(meta.url).toBe(`/api/attachments/${meta.sha}?name=a.png`)
    // 与「字节已经在内存里」那条路同字节：sha 必须一致（内容寻址的唯一键）。
    const viaSave = store.save('a.png', bytes)
    expect(meta.sha).toBe(viaSave.sha)
    expect(store.read(meta.sha)).toEqual(bytes)
  })

  test('同字节两次入库是同一个对象：sha 相同、对象目录只有一个文件', async () => {
    const bytes = Buffer.concat([PNG_HEAD, Buffer.alloc(64, 0x44)])
    const first = await store.saveFile(fixture('one.png', bytes), 'one.png')
    // 换个文件名、另写一份同字节文件：内容寻址应当命中同一个对象。
    const second = await store.saveFile(fixture('two.png', bytes), 'two.png')
    expect(second.sha).toBe(first.sha)
    expect(second.name).toBe('two.png')
    const objectsDir = join(dir, 'objects', first.sha.slice(0, 2))
    expect(readdirSync(objectsDir).filter((name) => name === first.sha)).toHaveLength(1)
  })

  test('0 字节文件被拒（与 saveStream 同一句文案）', async () => {
    const path = fixture('empty.png', Buffer.alloc(0))
    await expect(store.saveFile(path, 'empty.png')).rejects.toThrow('空文件不能作为附件')
  })

  test('超过 200MiB：stat 那一步就拒，不读文件内容', async () => {
    const path = sparseFixture('huge.mp4', MP4_HEAD, MAX_MEDIA_BYTES + 1)
    await expect(store.saveFile(path, 'huge.mp4')).rejects.toThrow('文件超过 200 MB 上限')
    // 没有留下半截对象 / 临时文件。
    const objectsDir = join(dir, 'objects')
    expect(existsSync(objectsDir) ? readdirSync(objectsDir) : []).toEqual([])
  })

  test('图片超过 20MiB：嗅探出 image 后按更严的一档拒', async () => {
    const path = sparseFixture('huge.png', PNG_HEAD, MAX_IMAGE_BYTES + 1)
    await expect(store.saveFile(path, 'huge.png')).rejects.toThrow('图片超过 20 MB 上限')
  })

  test('不是普通文件：目录被拒', async () => {
    const sub = join(dir, 'a-directory')
    mkdirSync(sub)
    await expect(store.saveFile(sub, 'dir')).rejects.toThrow(/不是普通文件/)
  })

  test('8MiB 文件走通：sha 与整读哈希一致，且 saveFile 没调用 readFileSync', async () => {
    const bytes = Buffer.concat([PNG_HEAD, Buffer.alloc(8 * 1024 * 1024, 0x5a)])
    const path = fixture('big.png', bytes)
    // 先证明记录器真的在记（否则下面「没调用」可能只是记录没生效）。
    readFileSyncCalls.length = 0
    readFileSync(path)
    expect(readFileSyncCalls).toContain(path)
    readFileSyncCalls.length = 0
    const meta = await store.saveFile(path, 'big.png')
    expect(meta.bytes).toBe(bytes.length)
    expect(meta.sha).toBe(createHash('sha256').update(bytes).digest('hex'))
    expect(store.stat(meta.sha)?.size).toBe(bytes.length)
    // 行为断言：整读那条路（readFileSync）一次都没碰这个 8MiB 源文件。
    expect(readFileSyncCalls).not.toContain(path)
  })
})

describe('sniffMedia：魔数收紧后的负向判据', () => {
  test('以 BM 开头的文本仍是 file（不能只看前两字节）', () => {
    const text = Buffer.from('BMW 年度报告：这是一份文本文件，不是图片。后面还有正文。', 'utf8')
    expect(sniffMedia(text)).toEqual({ kind: 'file', mime: 'application/octet-stream' })
  })

  test('真正的 BMP（偏移 14 的 DIB 头长度 40）仍认成 image/bmp', () => {
    const bmp = Buffer.concat([Buffer.from('BM', 'ascii'), Buffer.alloc(12), Buffer.from([40, 0, 0, 0]), Buffer.alloc(46)])
    expect(sniffMedia(bmp)).toEqual({ kind: 'image', mime: 'image/bmp' })
  })

  test('全零开头、图像数量为 0 的二进制不被认成 ICO', () => {
    // 前四字节恰好是 ICO 的类型字段 `00 00 01 00`，但偏移 4 的图像数量是 0。
    expect(sniffMedia(Buffer.concat([Buffer.from([0x00, 0x00, 0x01, 0x00, 0x00, 0x00]), Buffer.alloc(10)])))
      .toEqual({ kind: 'file', mime: 'application/octet-stream' })
    // 对照：数量 > 0 才是真 ICO。
    expect(sniffMedia(Buffer.from([0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x10, 0x10, 0x00, 0x00])))
      .toEqual({ kind: 'image', mime: 'image/x-icon' })
  })

  test('带内联 <svg> 的 HTML 仍是 file；XML 声明开头的真 SVG 仍认', () => {
    const html = Buffer.from('<!DOCTYPE html><html><body><svg></svg></body></html>', 'utf8')
    expect(sniffMedia(html).kind).toBe('file')
    // 注释开头但文档是 HTML：`<svg` 出现在 `<html` 之后，仍然否决。
    expect(sniffMedia(Buffer.from('<!-- page --><html><body><svg></svg></body></html>', 'utf8')).kind).toBe('file')
    // XML 声明开头的真 SVG：认。
    expect(sniffMedia(Buffer.from('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"/>', 'utf8')))
      .toEqual({ kind: 'image', mime: 'image/svg+xml' })
    // 直接以根元素开头、注释在前的 SVG 也认。
    expect(sniffMedia(Buffer.from('<!-- icon -->\n<svg xmlns="http://www.w3.org/2000/svg"/>', 'utf8')).kind).toBe('image')
  })
})
