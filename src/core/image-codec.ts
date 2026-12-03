/**
 * 纯 JS 的位图转码：24/32bpp 的 BMP → PNG。
 *
 * ## 为什么需要它
 *
 * 视觉端点只吃 PNG / JPEG / WebP / GIF，BMP 喂进去整条请求会被拒（`isVisionImageMime`
 * 那条注释记了同一笔账）。而用户磁盘上的老截图、Windows 老软件导出的图常常就是 BMP。
 * 不装原生依赖（sharp 那套要编译产物，本仓的安装面刻意保持纯 JS）也能解：BMP 是**无压缩**
 * 的通道位图，逐像素抄一遍再交给 `node:zlib` 压成 PNG 就够，一行解码逻辑都没有。
 *
 * ## 只支持什么
 *
 * - `BITMAPINFOHEADER`（DIB 头 40 字节，Windows 95 之后最常见的写法）；
 * - `BI_RGB`（compression = 0）无压缩；
 * - 24bpp（BGR）与 32bpp（BGRA）。
 *
 * 1/4/8/16bpp（要调色板或位掩码）、RLE 压缩、`BITMAPCOREHEADER`（12 字节 OS/2 头）、
 * 以及将来不认识的头部长度，一律抛「暂不支持这种 BMP」——宁可让调用方看到明确的错，
 * 也不猜着解出一张颜色错位的图。
 *
 * ## 32bpp 的 alpha 怎么处理（有意为之的取舍）
 *
 * 按 BGRA 里的 A 字节当**真 alpha**；但若整张图所有 A 字节都是 0，则当作「这一位没在用」
 * 输出不透明 RGB。理由：`BI_RGB` 的 32bpp 里有大量程序（老版画图、部分扫描仪驱动）把
 * 第 4 字节留 0，若照字面当全透明，用户会看到一张「什么都看不见」的图；反过来，alpha
 * 真有用的图不会整张全 0，所以这条判据不会误伤。
 *
 * ## 上限
 *
 * 输入字节数超过 {@link MAX_IMAGE_BYTES} 直接抛：这条上限与附件仓库的图片落盘上限是
 * 同一条线，转码不该成为绕过它的小门。
 *
 * @module dsc/core/image-codec
 */
import { deflateSync } from 'node:zlib'

/**
 * 单张图片上限（与 dsh `maxImageBytes` 的默认值一致，与附件仓库共用同一条线）。
 *
 * 定义在这里而不是 `attachments.ts`：转码器需要它、附件仓库也需要它，放在依赖更浅的
 * 这一层才不会两个模块互相 import 成环（`attachments.ts` 再转出这个名字）。
 */
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024

/** BMP 文件头 14 字节 + BITMAPINFOHEADER 40 字节。 */
const BMP_MIN_HEADER = 14 + 40

/** `BI_RGB`：无压缩。 */
const BI_RGB = 0

/** PNG 的 8 位真彩色与 8 位带 alpha 真彩色（不调色板、不交织）。 */
const PNG_COLOR_RGB = 2
const PNG_COLOR_RGBA = 6

/** PNG 固定签名。 */
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/** CRC32 查表（PNG 每个 chunk 的校验都用它；首次用时建一次）。 */
let crcTable: Uint32Array | null = null

/** 建 CRC32 查表（多项式 0xedb88320，PNG 规范附录里的那一份）。 */
function crcTableOf(): Uint32Array {
  if (crcTable !== null) return crcTable
  const table = new Uint32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) === 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    }
    table[index] = value >>> 0
  }
  crcTable = table
  return table
}

/** 一段字节的 CRC32（PNG chunk 校验）。 */
function crc32(bytes: Buffer): number {
  const table = crcTableOf()
  let crc = 0xffffffff
  for (let index = 0; index < bytes.length; index += 1) {
    crc = table[(crc ^ (bytes[index] ?? 0)) & 0xff]! ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

/** 按 PNG 规范拼一个 chunk：长度（4B、大端）+ 类型 + 数据 + CRC（类型+数据）。 */
function chunkOf(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length, 0)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body), 0)
  return Buffer.concat([length, body, crc])
}

/**
 * 把已经排好序的 8-bit 像素编码成 PNG（filter 全 0、单个 IDAT）。
 *
 * @param width 宽
 * @param height 高
 * @param scanlines 已按「行首 filter 字节 + 像素」拼好的原始扫描线
 * @param colorType 2 = RGB / 6 = RGBA
 * @returns PNG 字节
 */
function encodePng(width: number, height: number, scanlines: Buffer, colorType: number): Buffer {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = colorType
  ihdr[10] = 0 // compression：只有 deflate
  ihdr[11] = 0 // filter：只有自适应那套
  ihdr[12] = 0 // interlace：不交织
  return Buffer.concat([
    PNG_SIGNATURE,
    chunkOf('IHDR', ihdr),
    chunkOf('IDAT', deflateSync(scanlines)),
    chunkOf('IEND', Buffer.alloc(0)),
  ])
}

/** BMP 不支持的通用报错（带上具体原因，方便模型/用户判断换什么办法）。 */
function unsupported(reason: string): Error {
  return new Error(`暂不支持这种 BMP：${reason}。请换成 PNG / JPEG / WebP / GIF 再看。`)
}

/**
 * 把一张 BMP 转成 PNG。
 *
 * 像素顺序：BMP 的**正高度**是自底向上存的，输出必须翻成自顶向下（PNG 只有这一种）；
 * 负高度是少数工具写的自顶向下，照原序即可。
 *
 * @param bytes BMP 文件的完整字节
 * @returns 一张 8-bit RGB / RGBA 的 PNG（filter 0、单 IDAT）
 * @throws 超过 {@link MAX_IMAGE_BYTES}、或不是上面列出的那几种 BMP 时抛错
 */
export function bmpToPng(bytes: Buffer): Buffer {
  if (bytes.length > MAX_IMAGE_BYTES) {
    throw new Error(`BMP 有 ${String(bytes.length)} 字节，超过 ${String(MAX_IMAGE_BYTES)} 字节上限，不转码`)
  }
  if (bytes.length < BMP_MIN_HEADER) throw unsupported('文件短于 54 字节的文件头')
  if (bytes[0] !== 0x42 || bytes[1] !== 0x4d) throw unsupported('开头不是 BM')

  const dataOffset = bytes.readUInt32LE(10)
  const headerSize = bytes.readUInt32LE(14)
  if (headerSize !== 40) throw unsupported(`DIB 头是 ${String(headerSize)} 字节，只认 BITMAPINFOHEADER 的 40 字节`)
  const width = bytes.readInt32LE(18)
  const rawHeight = bytes.readInt32LE(22)
  const planes = bytes.readUInt16LE(26)
  const bitCount = bytes.readUInt16LE(28)
  const compression = bytes.readUInt32LE(30)
  if (planes !== 1) throw unsupported(`平面数是 ${String(planes)}`)
  if (bitCount !== 24 && bitCount !== 32) throw unsupported(`${String(bitCount)} 位色深`)
  if (compression !== BI_RGB) throw unsupported(`压缩方式 ${String(compression)}（只认 BI_RGB 无压缩）`)
  if (width <= 0) throw unsupported(`宽度是 ${String(width)}`)
  if (rawHeight === 0) throw unsupported('高度是 0')
  if (dataOffset < BMP_MIN_HEADER) throw unsupported(`像素数据偏移 ${String(dataOffset)} 落在文件头里`)

  const bottomUp = rawHeight > 0
  const height = Math.abs(rawHeight)
  const bytesPerPixel = bitCount / 8
  // 每行按 4 字节对齐：24bpp 的 2 像素行会补 2 个填充字节。
  const rowSize = Math.ceil((bitCount * width) / 32) * 4
  if (dataOffset + rowSize * height > bytes.length) throw unsupported('像素数据不完整（文件被截断）')

  // 32bpp 的 alpha 是否是「真 alpha」：整张全 0 就按没在用处理（见文件头的取舍）。
  let rgba = false
  if (bitCount === 32) {
    for (let row = 0; row < height && !rgba; row += 1) {
      const base = dataOffset + row * rowSize
      for (let x = 0; x < width; x += 1) {
        if (bytes[base + x * 4 + 3] !== 0) {
          rgba = true
          break
        }
      }
    }
  }

  const channels = rgba ? 4 : 3
  const scanlines = Buffer.alloc((width * channels + 1) * height)
  let at = 0
  for (let outRow = 0; outRow < height; outRow += 1) {
    // 自底向上的 BMP：输出第 0 行对应文件里的最后一行。
    const sourceRow = bottomUp ? height - 1 - outRow : outRow
    const base = dataOffset + sourceRow * rowSize
    scanlines[at] = 0 // filter 类型 0（None）：逐行原样，压缩率靠 deflate 自己拿
    at += 1
    for (let x = 0; x < width; x += 1) {
      const pixel = base + x * bytesPerPixel
      scanlines[at] = bytes[pixel + 2] ?? 0 // R：BMP 存的是 BGR
      scanlines[at + 1] = bytes[pixel + 1] ?? 0 // G
      scanlines[at + 2] = bytes[pixel] ?? 0 // B
      at += 3
      if (rgba) {
        scanlines[at] = bytes[pixel + 3] ?? 0
        at += 1
      }
    }
  }
  return encodePng(width, height, scanlines, rgba ? PNG_COLOR_RGBA : PNG_COLOR_RGB)
}
