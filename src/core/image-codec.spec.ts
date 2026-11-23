/**
 * `core/image-codec.ts` 的自检：BMP → PNG 的像素级正确性、不支持的 BMP 变体、超大输入。
 *
 * 这里不依赖任何图像库：断言方式就是**按 PNG 规范把输出拆开**（签名 / IHDR / IDAT / IEND），
 * 再用 `node:zlib` 把 IDAT 解回扫描线，逐字节与预期像素比。这样验的是真编码结果，
 * 不是「函数没抛错」。
 *
 * @module dsc/core/image-codec.spec
 */
import { inflateSync } from 'node:zlib'
import { describe, expect, test } from 'vitest'
import { MAX_IMAGE_BYTES, bmpToPng } from './image-codec.js'

/** 一个像素（RGB，8 位）。 */
type Rgb = readonly [number, number, number]

/** 一张 24bpp BMP 的一行（自顶向下，即显示顺序）。 */
type BmpRow = readonly Rgb[]

/**
 * 造一张 BITMAPINFOHEADER + BI_RGB 的 BMP。
 *
 * @param width 宽
 * @param height 高
 * @param rows 自顶向下的像素行（BMP 文件本身是自底向上，这里按显示顺序给，方便读）
 * @param bitCount 24 或 32
 * @param alpha 32bpp 时每个像素的 alpha（默认全 0x80）
 */
function bmpOf(
  width: number,
  height: number,
  rows: readonly BmpRow[],
  bitCount: 24 | 32 = 24,
  alpha = 0x80,
): Buffer {
  const bytesPerPixel = bitCount / 8
  const rowSize = Math.ceil((bitCount * width) / 32) * 4
  const pixels = rowSize * height
  const offset = 14 + 40
  const out = Buffer.alloc(offset + pixels)
  out.write('BM', 0, 'ascii')
  out.writeUInt32LE(out.length, 2)
  out.writeUInt32LE(offset, 10)
  out.writeUInt32LE(40, 14) // BITMAPINFOHEADER
  out.writeInt32LE(width, 18)
  out.writeInt32LE(height, 22) // 正高度 = 自底向上
  out.writeUInt16LE(1, 26) // planes
  out.writeUInt16LE(bitCount, 28)
  out.writeUInt32LE(0, 30) // BI_RGB
  out.writeUInt32LE(pixels, 34)
  for (let fileRow = 0; fileRow < height; fileRow += 1) {
    // 文件第 0 行是图片最下面那行。
    const displayRow = rows[height - 1 - fileRow] ?? []
    const base = offset + fileRow * rowSize
    for (let x = 0; x < width; x += 1) {
      const [r, g, b] = displayRow[x] ?? [0, 0, 0]
      const pixel = base + x * bytesPerPixel
      out[pixel] = b
      out[pixel + 1] = g
      out[pixel + 2] = r
      if (bytesPerPixel === 4) out[pixel + 3] = alpha
    }
  }
  return out
}

/** 拆 PNG：签名之后的 chunk 列表（不解 CRC，只验结构）。 */
function pngChunks(png: Buffer): { type: string; data: Buffer }[] {
  expect(png.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  const chunks: { type: string; data: Buffer }[] = []
  let at = 8
  while (at + 12 <= png.length) {
    const length = png.readUInt32BE(at)
    const type = png.subarray(at + 4, at + 8).toString('ascii')
    chunks.push({ type, data: png.subarray(at + 8, at + 8 + length) })
    at += 12 + length
  }
  return chunks
}

/** 取 IHDR 的几个字段。 */
function ihdrOf(png: Buffer): { width: number; height: number; bitDepth: number; colorType: number } {
  const ihdr = pngChunks(png).find((chunk) => chunk.type === 'IHDR')
  expect(ihdr).toBeDefined()
  const data = ihdr?.data ?? Buffer.alloc(13)
  return {
    width: data.readUInt32BE(0),
    height: data.readUInt32BE(4),
    bitDepth: data[8] ?? 0,
    colorType: data[9] ?? 0,
  }
}

/** 把 IDAT 解回原始扫描线（每行：filter 字节 + 像素）。 */
function scanlinesOf(png: Buffer): Buffer {
  const chunks = pngChunks(png)
  expect(chunks.map((chunk) => chunk.type)).toEqual(['IHDR', 'IDAT', 'IEND'])
  const idat = chunks.find((chunk) => chunk.type === 'IDAT')
  expect(idat).toBeDefined()
  return inflateSync(idat?.data ?? Buffer.alloc(0))
}

describe('bmpToPng：24bpp', () => {
  test('2×2 红绿 / 蓝白：签名、IHDR、行序翻转与像素逐字节一致', () => {
    // 显示顺序：上排 红、绿；下排 蓝、白。
    const png = bmpToPng(
      bmpOf(2, 2, [
        [[255, 0, 0], [0, 255, 0]],
        [[0, 0, 255], [255, 255, 255]],
      ]),
    )
    expect(ihdrOf(png)).toEqual({ width: 2, height: 2, bitDepth: 8, colorType: 2 })
    // filter 0 + 上排两像素（自左向右），再 filter 0 + 下排两像素。
    expect([...scanlinesOf(png)]).toEqual([
      0, 255, 0, 0, 0, 255, 0,
      0, 0, 0, 255, 255, 255, 255,
    ])
  })

  test('PNG 的每个 chunk 都带 4 字节 CRC（总长度对得上）', () => {
    const png = bmpToPng(bmpOf(1, 1, [[[1, 2, 3]]]))
    // 8 签名 + 3 个 chunk；IHDR 数据固定 13 字节、IEND 0 字节。
    // 每个 chunk = 4 长度 + 4 类型 + N 数据 + 4 CRC。
    const chunks = pngChunks(png)
    const expected = 8 + chunks.reduce((sum, chunk) => sum + 12 + chunk.data.length, 0)
    expect(png.length).toBe(expected)
  })
})

describe('bmpToPng：32bpp 的 alpha', () => {
  test('alpha 非 0 → 输出 RGBA，alpha 原样带出', () => {
    const png = bmpToPng(bmpOf(1, 1, [[[10, 20, 30]]], 32, 128))
    expect(ihdrOf(png).colorType).toBe(6)
    expect([...scanlinesOf(png)]).toEqual([0, 10, 20, 30, 128])
  })

  test('整张 alpha 全 0（BI_RGB 常见写法）→ 当不透明 RGB，不画成一张全透明图', () => {
    const png = bmpToPng(bmpOf(1, 1, [[[10, 20, 30]]], 32, 0))
    expect(ihdrOf(png).colorType).toBe(2)
    expect([...scanlinesOf(png)]).toEqual([0, 10, 20, 30])
  })
})

describe('bmpToPng：不支持的形状', () => {
  /** 在合法 BMP 上改一个字段，模拟另一种变体。 */
  function patched(patch: (bmp: Buffer) => void): Buffer {
    const bmp = bmpOf(1, 1, [[[1, 2, 3]]])
    patch(bmp)
    return bmp
  }

  test('8bpp 调色板图', () => {
    expect(() => bmpToPng(patched((bmp) => bmp.writeUInt16LE(8, 28)))).toThrow(/暂不支持这种 BMP.*8 位色深/)
  })

  test('16bpp 位掩码图', () => {
    expect(() => bmpToPng(patched((bmp) => bmp.writeUInt16LE(16, 28)))).toThrow(/暂不支持这种 BMP/)
  })

  test('RLE 压缩', () => {
    expect(() => bmpToPng(patched((bmp) => bmp.writeUInt32LE(1, 30)))).toThrow(/压缩方式 1/)
  })

  test('BITMAPCOREHEADER（12 字节头）', () => {
    expect(() => bmpToPng(patched((bmp) => bmp.writeUInt32LE(12, 14)))).toThrow(/BITMAPINFOHEADER/)
  })

  test('不是 BMP / 文件被截断', () => {
    expect(() => bmpToPng(Buffer.from('not a bmp at all, just text'))).toThrow(/暂不支持这种 BMP/)
    expect(() => bmpToPng(patched((bmp) => bmp.writeUInt32LE(bmp.length, 10)))).toThrow(/像素数据不完整/)
  })

  test('输入超过 MAX_IMAGE_BYTES 直接拒（不先分配扫描线）', () => {
    const huge = Buffer.alloc(MAX_IMAGE_BYTES + 1)
    huge.write('BM', 0, 'ascii')
    expect(() => bmpToPng(huge)).toThrow(/超过 .* 字节上限/)
  })
})
