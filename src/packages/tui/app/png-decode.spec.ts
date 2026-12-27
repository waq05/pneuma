/**
 * PNG 解码器测试（手工构造最小 PNG：2x2 RGB/RGBA + filter None/Sub）。
 *
 * @module dsc-tui/app/png-decode.spec
 */
import { deflateSync } from 'node:zlib'
import { describe, expect, test } from 'vitest'
import { decodePngToRgba } from './png-decode.js'

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff
  for (const byte of bytes) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1))
    }
  }
  return (crc ^ 0xffffffff) >>> 0
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.byteLength)
  const view = new DataView(out.buffer)
  view.setUint32(0, data.byteLength)
  for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i)
  out.set(data, 8)
  const crc = crc32(out.subarray(4, 8 + data.byteLength))
  view.setUint32(8 + data.byteLength, crc)
  return out
}

function makePng(width: number, height: number, colorType: number, rows: Uint8Array[]): Uint8Array {
  const ihdr = new Uint8Array(13)
  const view = new DataView(ihdr.buffer)
  view.setUint32(0, width)
  view.setUint32(4, height)
  ihdr[8] = 8
  ihdr[9] = colorType
  const raw = new Uint8Array(rows.reduce((sum, row) => sum + row.byteLength, 0))
  let at = 0
  for (const row of rows) {
    raw.set(row, at)
    at += row.byteLength
  }
  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', new Uint8Array()),
  ]
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0)
  const out = new Uint8Array(total)
  let cursor = 0
  for (const part of parts) {
    out.set(part, cursor)
    cursor += part.byteLength
  }
  return out
}

describe('decodePngToRgba', () => {
  test('RGBA 2x2 filter None 原样还原', () => {
    const rows = [
      new Uint8Array([0, 255, 0, 0, 255, 0, 255, 0, 255]),
      new Uint8Array([0, 0, 0, 255, 255, 10, 20, 30, 128]),
    ]
    const decoded = decodePngToRgba(makePng(2, 2, 6, rows))
    expect(decoded).not.toBeNull()
    expect(decoded?.width).toBe(2)
    expect(decoded?.height).toBe(2)
    expect(Array.from(decoded!.rgba.slice(0, 8))).toEqual([255, 0, 0, 255, 0, 255, 0, 255])
    expect(Array.from(decoded!.rgba.slice(8, 16))).toEqual([0, 0, 255, 255, 10, 20, 30, 128])
  })

  test('RGB 1x2 + filter Sub(1) 还原', () => {
    // 第一行 filter 0: (10,20,30)(40,50,60)；第二行 filter 1: 首像素原值 (5,6,7)，次像素差值 (1,1,1)
    const rawRows = [
      new Uint8Array([0, 10, 20, 30, 40, 50, 60]),
      new Uint8Array([1, 5, 6, 7, 1, 1, 1]),
    ]
    const decoded = decodePngToRgba(makePng(2, 2, 2, rawRows))
    expect(decoded).not.toBeNull()
    expect(Array.from(decoded!.rgba.slice(0, 12))).toEqual([10, 20, 30, 255, 40, 50, 60, 255, 5, 6, 7, 255])
    expect(Array.from(decoded!.rgba.slice(12, 16))).toEqual([6, 7, 8, 255])
  })

  test('非 PNG / 截断 / 不支持类型返回 null', () => {
    expect(decodePngToRgba(new Uint8Array([1, 2, 3]))).toBeNull()
    expect(decodePngToRgba(makePng(1, 1, 6, [new Uint8Array([0, 1, 2, 3, 4])]).slice(0, 20))).toBeNull()
    expect(decodePngToRgba(makePng(1, 1, 3, [new Uint8Array([0, 1])]))).toBeNull()
  })

  test('IDAT 解压输出超过 expected（解压炸弹）返回 null', () => {
    // 1x1 RGBA 的期望原始数据是 5 字节（每行 1 字节 filter + 4 字节像素）；这里塞 10 字节，解压会超过上限。
    const oversized = makePng(1, 1, 6, [new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])])
    expect(decodePngToRgba(oversized)).toBeNull()
    // 恰好等于 expected 的 1x1 RGBA 仍能正常解码，确认上限不是一刀切拒绝。
    const exact = decodePngToRgba(makePng(1, 1, 6, [new Uint8Array([0, 10, 20, 30, 40])]))
    expect(exact).not.toBeNull()
    expect(Array.from(exact!.rgba)).toEqual([10, 20, 30, 40])
  })
})
