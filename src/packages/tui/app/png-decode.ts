/**
 * 最小 PNG 解码（只读，够 Sixel 协议预览用）：8 位 RGB/RGBA、非隔行、filter 0–4。
 *
 * 为什么不引原生图像依赖：TUI 包里 Sixel 编码器要 RGBA 原始像素；常见剪贴板/附件图
 * 都是 PNG（clipboard-image 产出 PNG、data URL 多为 PNG）。这里用 node:zlib 的
 * inflateSync 解 IDAT 并做五行 filter 还原，不支持的特性（JPEG/调色板/16 位/隔行）
 * 返回 null，由调用方回退半块字符画。
 *
 * @module dsc-tui/app/png-decode
 */
import { inflateSync } from 'node:zlib'

export interface DecodedPng {
  readonly width: number
  readonly height: number
  /** RGBA（每像素 4 字节，未预乘）。 */
  readonly rgba: Uint8Array
}

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const
/** 与 image-protocol 的 Sixel 像素上限一致（400 万）。 */
export const MAX_PNG_PIXELS = 4_000_000
/** 单张 PNG 原始字节上限（与协议载荷上限一致）。 */
export const MAX_PNG_BYTES = 16 * 1024 * 1024

function readU32(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] ?? 0) << 24) |
    ((bytes[offset + 1] ?? 0) << 16) |
    ((bytes[offset + 2] ?? 0) << 8) |
    (bytes[offset + 3] ?? 0)
  ) >>> 0
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  if (pb <= pc) return b
  return c
}

/**
 * 解码 PNG 到 RGBA；非 PNG / 不支持的颜色类型 / 畸形数据返回 null（不抛异常）。
 */
export function decodePngToRgba(input: Uint8Array): DecodedPng | null {
  try {
    if (!(input instanceof Uint8Array) || input.byteLength < 33 || input.byteLength > MAX_PNG_BYTES) {
      return null
    }
    for (let i = 0; i < SIGNATURE.length; i += 1) {
      if (input[i] !== SIGNATURE[i]) return null
    }
    let offset = 8
    let width = 0
    let height = 0
    let bitDepth = 0
    let colorType = 0
    let interlace = 0
    const idat: Uint8Array[] = []
    let sawIhdr = false
    while (offset + 12 <= input.byteLength) {
      const length = readU32(input, offset)
      const type = String.fromCharCode(
        input[offset + 4] ?? 0,
        input[offset + 5] ?? 0,
        input[offset + 6] ?? 0,
        input[offset + 7] ?? 0,
      )
      const dataStart = offset + 8
      const dataEnd = dataStart + length
      if (dataEnd + 4 > input.byteLength) return null
      if (type === 'IHDR') {
        if (length < 13) return null
        width = readU32(input, dataStart)
        height = readU32(input, dataStart + 4)
        bitDepth = input[dataStart + 8] ?? 0
        colorType = input[dataStart + 9] ?? 0
        interlace = input[dataStart + 12] ?? 0
        sawIhdr = true
      } else if (type === 'IDAT') {
        idat.push(input.subarray(dataStart, dataEnd))
      } else if (type === 'IEND') {
        break
      }
      offset = dataEnd + 4
    }
    if (!sawIhdr || idat.length === 0 || width <= 0 || height <= 0) return null
    if (bitDepth !== 8 || interlace !== 0) return null
    const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : colorType === 0 ? 1 : 0
    if (channels === 0) return null
    if (width * height > MAX_PNG_PIXELS) return null
    const total = idat.reduce((sum, part) => sum + part.byteLength, 0)
    if (total > MAX_PNG_BYTES) return null
    const compressed = new Uint8Array(total)
    let cursor = 0
    for (const part of idat) {
      compressed.set(part, cursor)
      cursor += part.byteLength
    }
    const stride = width * channels
    const expected = height * (stride + 1)
    const raw = inflateSync(compressed, { maxOutputLength: expected })
    if (raw.byteLength < expected) return null
    const pixels = new Uint8Array(height * stride)
    const bpp = channels
    for (let y = 0; y < height; y += 1) {
      const filter = raw[y * (stride + 1)] ?? 0
      const rowIn = y * (stride + 1) + 1
      const rowOut = y * stride
      for (let x = 0; x < stride; x += 1) {
        const value = raw[rowIn + x] ?? 0
        const left = x >= bpp ? (pixels[rowOut + x - bpp] ?? 0) : 0
        const up = y > 0 ? (pixels[rowOut - stride + x] ?? 0) : 0
        const upLeft = y > 0 && x >= bpp ? (pixels[rowOut - stride + x - bpp] ?? 0) : 0
        let restored = value
        if (filter === 1) restored = (value + left) & 0xff
        else if (filter === 2) restored = (value + up) & 0xff
        else if (filter === 3) restored = (value + ((left + up) >> 1)) & 0xff
        else if (filter === 4) restored = (value + paeth(left, up, upLeft)) & 0xff
        else if (filter !== 0) return null
        pixels[rowOut + x] = restored
      }
    }
    const rgba = new Uint8Array(width * height * 4)
    for (let index = 0; index < width * height; index += 1) {
      const source = index * channels
      const target = index * 4
      if (channels === 1) {
        const gray = pixels[source] ?? 0
        rgba[target] = gray
        rgba[target + 1] = gray
        rgba[target + 2] = gray
        rgba[target + 3] = 255
      } else if (channels === 2) {
        const gray = pixels[source] ?? 0
        rgba[target] = gray
        rgba[target + 1] = gray
        rgba[target + 2] = gray
        rgba[target + 3] = pixels[source + 1] ?? 255
      } else if (channels === 3) {
        rgba[target] = pixels[source] ?? 0
        rgba[target + 1] = pixels[source + 1] ?? 0
        rgba[target + 2] = pixels[source + 2] ?? 0
        rgba[target + 3] = 255
      } else {
        rgba[target] = pixels[source] ?? 0
        rgba[target + 1] = pixels[source + 1] ?? 0
        rgba[target + 2] = pixels[source + 2] ?? 0
        rgba[target + 3] = pixels[source + 3] ?? 255
      }
    }
    return { width, height, rgba }
  } catch {
    return null
  }
}
