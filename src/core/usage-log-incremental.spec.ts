/**
 * 用量日志的增量读取（`core/usage-log.ts` 的 `readSessionUsage` / `readSessionCostBuckets`）：
 * 两个入口共用一遍分块扫描，文件只追加时只扫新尾部，截断/改写时从头重扫；无换行尾行计入
 * 本次结果但不重复计数；跨 1MiB 块与多字节字符不漏行。
 *
 * @module dsc/core/usage-log-incremental.spec
 */
import { appendFileSync, mkdirSync, rmSync, truncateSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { createTempDir } from '../../tests/support/tmp-dir.js'

const home = createTempDir('dsc-usage-incremental-')
const previous = {
  DSC_HOME: process.env['DSC_HOME'],
  HOME: process.env['HOME'],
  USERPROFILE: process.env['USERPROFILE'],
}
process.env['DSC_HOME'] = home
process.env['HOME'] = home
process.env['USERPROFILE'] = home

const usageDir = join(home, 'usage')
const usageFile = join(usageDir, 'usage.jsonl')

type UsageModule = typeof import('./usage-log.js')
let usage: UsageModule

beforeAll(async () => {
  mkdirSync(usageDir, { recursive: true })
  usage = await import('./usage-log.js')
})

afterAll(() => {
  for (const key of ['DSC_HOME', 'HOME', 'USERPROFILE'] as const) {
    const value = previous[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  rmSync(home, { recursive: true, force: true })
})

function row(value: unknown): string {
  return `${JSON.stringify(value)}\n`
}

function resetFile(lines: readonly string[]): void {
  writeFileSync(usageFile, lines.join(''), 'utf8')
}

function bucketTotal(buckets: NonNullable<ReturnType<UsageModule['readSessionCostBuckets']>>, model: string): { hit: number; miss: number; output: number } {
  const bucket = buckets.get(model)
  if (bucket === undefined) throw new Error(`缺少模型桶：${model}`)
  return {
    hit: bucket.peak.hit + bucket.idle.hit,
    miss: bucket.peak.miss + bucket.idle.miss,
    output: bucket.peak.output + bucket.idle.output,
  }
}

describe('用量日志增量读取', () => {
  test('追加后只扫新尾部；两个入口共用扫描；返回值是拷贝', () => {
    resetFile([
      row({ t: 100, sid: 'sess-1', model: 'm1', i: 10, o: 2, ch: 4, cm: 6 }),
      row({ t: 101, sid: 'other', model: 'm1', i: 999, o: 99 }),
      row({ t: 102, sid: 'sess-1', k: 'tool', n: 'bash', ms: 50 }),
    ])

    const first = usage.readSessionUsage('sess-1')
    expect(first?.requests).toBe(1)
    expect(first?.inputTokens).toBe(10)
    expect(first?.toolMs).toBe(50)

    const firstBuckets = usage.readSessionCostBuckets('sess-1')
    expect(firstBuckets).not.toBeNull()
    expect(bucketTotal(firstBuckets!, 'm1')).toEqual({ hit: 4, miss: 6, output: 2 })
    // 返回值是拷贝：调用方改它不应该污染缓存/下一次读取。
    firstBuckets!.get('m1')!.peak.miss = 9999
    expect(bucketTotal(usage.readSessionCostBuckets('sess-1')!, 'm1')).toEqual({ hit: 4, miss: 6, output: 2 })

    appendFileSync(
      usageFile,
      row({ t: 103, sid: 'sess-1', model: 'm2', i: 7, o: 3 }) +
        row({ t: 104, sid: 'sess-1', k: 'tool', n: 'read', ms: 25 }),
      'utf8',
    )
    const second = usage.readSessionUsage('sess-1')
    expect(second?.requests).toBe(2)
    expect(second?.inputTokens).toBe(17)
    expect(second?.toolCalls).toBe(2)
    expect(second?.toolMs).toBe(75)
    const secondBuckets = usage.readSessionCostBuckets('sess-1')
    expect([...secondBuckets!.keys()].sort()).toEqual(['m1', 'm2'])
    expect(bucketTotal(secondBuckets!, 'm2')).toEqual({ hit: 0, miss: 7, output: 3 })
  })

  test('无换行尾行计入本次结果且不重复计数；补换行后只算一次', () => {
    resetFile([JSON.stringify({ t: 200, sid: 'sess-tail', model: 'm1', i: 5, o: 1 })])
    expect(usage.readSessionUsage('sess-tail')?.requests).toBe(1)
    expect(usage.readSessionUsage('sess-tail')?.inputTokens).toBe(5)
    expect(bucketTotal(usage.readSessionCostBuckets('sess-tail')!, 'm1')).toEqual({ hit: 0, miss: 5, output: 1 })

    appendFileSync(usageFile, `\n${row({ t: 201, sid: 'sess-tail', model: 'm1', i: 8, o: 2 })}`, 'utf8')
    const after = usage.readSessionUsage('sess-tail')
    expect(after?.requests).toBe(2)
    expect(after?.inputTokens).toBe(13)
    expect(bucketTotal(usage.readSessionCostBuckets('sess-tail')!, 'm1')).toEqual({ hit: 0, miss: 13, output: 3 })
  })

  test('文件截断或同长度改写后从头重扫，不沿用旧缓存', () => {
    resetFile([
      row({ t: 300, sid: 'sess-re', model: 'm1', i: 11, o: 2 }),
      row({ t: 301, sid: 'sess-re', model: 'm1', i: 22, o: 3 }),
    ])
    expect(usage.readSessionUsage('sess-re')?.inputTokens).toBe(33)

    // 同长度改写：i 从 11 改 44，字节数与尾指纹都变，缓存必须作废重扫。
    resetFile([
      row({ t: 300, sid: 'sess-re', model: 'm1', i: 44, o: 2 }),
      row({ t: 301, sid: 'sess-re', model: 'm1', i: 22, o: 3 }),
    ])
    const futureRewrite = new Date(Date.now() + 2000)
    utimesSync(usageFile, futureRewrite, futureRewrite)
    expect(usage.readSessionUsage('sess-re')?.inputTokens).toBe(66)
    expect(bucketTotal(usage.readSessionCostBuckets('sess-re')!, 'm1')).toEqual({ hit: 0, miss: 66, output: 5 })

    // 截断成更短的一份：size < offset，必须重头扫。
    resetFile([row({ t: 400, sid: 'sess-re', model: 'm9', i: 3, o: 1 })])
    const truncated = usage.readSessionUsage('sess-re')
    expect(truncated?.requests).toBe(1)
    expect(truncated?.inputTokens).toBe(3)
    expect([...usage.readSessionCostBuckets('sess-re')!.keys()]).toEqual(['m9'])
  })

  test('同长度改写落在 64 字节尾指纹之外也会被 mtime/ctime 检出', () => {
    const head = { t: 350, sid: 'sess-far', model: 'm1', i: 11, o: 1, pad: 'x'.repeat(200) }
    const tail = { t: 351, sid: 'sess-far', model: 'm1', i: 22, o: 2 }
    resetFile([row(head), row(tail)])
    expect(usage.readSessionUsage('sess-far')?.inputTokens).toBe(33)
    // 改写第一行的 i（11→44）：改动字节离文件尾超过 64 字节，但长度不变。
    resetFile([row({ ...head, i: 44 }), row(tail)])
    // 强制推进 mtime，避免文件系统时间精度把两次写入压在同一刻度。
    const future = new Date(Date.now() + 2000)
    utimesSync(usageFile, future, future)
    expect(usage.readSessionUsage('sess-far')?.inputTokens).toBe(66)
  })

  test('无换行尾行被截回 offset 时不会返回幻影用量', () => {
    resetFile([row({ t: 360, sid: 'sess-phantom', model: 'm1', i: 10, o: 1 })])
    const completeBytes = Buffer.byteLength(row({ t: 360, sid: 'sess-phantom', model: 'm1', i: 10, o: 1 }), 'utf8')
    appendFileSync(usageFile, JSON.stringify({ t: 361, sid: 'sess-phantom', model: 'm1', i: 99, o: 9 }), 'utf8')
    expect(usage.readSessionUsage('sess-phantom')?.inputTokens).toBe(109)
    // 截掉无换行尾行：文件回到最后一个完整换行处，尾行的 99 不能留在缓存结果里。
    truncateSync(usageFile, completeBytes)
    const after = usage.readSessionUsage('sess-phantom')
    expect(after?.requests).toBe(1)
    expect(after?.inputTokens).toBe(10)
  })

  test('已消费前缀中部同长度改写后再追加，增量扫描不会沿用旧统计', () => {
    const lines = Array.from({ length: 400 }, (_, index) =>
      `${row({ t: 380 + index, sid: 'sess-mid', model: 'm1', i: 11, o: 2, pad: 'x'.repeat(20) })}`,
    )
    const prefix = lines.join('')
    const offset = Buffer.byteLength(prefix, 'utf8')
    // 与 usage-log 的采样点保持一致：头/尾 + 1/8 … 7/8，每点 64 字节。
    const fractions = [0, 0.125, 0.25, 0.375, 0.5, 0.625, 0.75, 0.875]
    const length = Math.min(64, offset)
    const windows = new Set<number>()
    for (const fraction of fractions) {
      windows.add(Math.max(0, Math.min(offset - length, Math.floor(offset * fraction))))
    }
    windows.add(Math.max(0, offset - length))
    const starts = [...windows].filter((start) => start > 0 && start < offset - length)
    let found = -1
    let position = 0
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] ?? ''
      const at = position + line.indexOf('"i":11')
      for (const start of starts) {
        if (at >= start && at + 6 <= start + length) {
          found = index
          break
        }
      }
      if (found >= 0) break
      position += Buffer.byteLength(line, 'utf8')
    }
    expect(found).toBeGreaterThan(0)
    writeFileSync(usageFile, prefix, 'utf8')
    expect(usage.readSessionUsage('sess-mid')?.inputTokens).toBe(400 * 11)

    // 改写前缀中部一行（长度不变），再追加一行让文件变长：首尾 64 字节指纹都不变，
    // 只有多点采样能发现前缀被改过，从而整份重扫。
    lines[found] = lines[found]!.replace('"i":11', '"i":99')
    writeFileSync(
      usageFile,
      `${lines.join('')}${row({ t: 781, sid: 'sess-mid', model: 'm1', i: 5, o: 1 })}`,
      'utf8',
    )
    const after = usage.readSessionUsage('sess-mid')
    expect(after?.requests).toBe(401)
    expect(after?.inputTokens).toBe(399 * 11 + 99 + 5)
  })

  test('会话 id 含引号/反斜杠时预筛仍能命中', () => {
    const sid = 'sess-"quoted"\\path'
    resetFile([row({ t: 370, sid, model: 'm1', i: 5, o: 2 })])
    expect(usage.readSessionUsage(sid)?.inputTokens).toBe(5)
    expect(bucketTotal(usage.readSessionCostBuckets(sid)!, 'm1').miss).toBe(5)
  })

  test('跨 1MiB 块边界与多字节字符不漏行、不重复', () => {
    const prefix = JSON.stringify({ t: 500, sid: 'sess-big', model: 'm1', i: 1, o: 1 })
    const padding = JSON.stringify({ t: 501, sid: 'other', pad: '中文填充'.repeat(40) })
    const chunks: string[] = []
    let bytes = 0
    const targetBytes = (1 << 20) + 37
    while (bytes < targetBytes) {
      const line = `${padding}\n`
      chunks.push(line)
      bytes += Buffer.byteLength(line, 'utf8')
    }
    chunks.push(`${prefix}\n`)
    chunks.push(`${row({ t: 502, sid: 'sess-big', model: 'm1', i: 9, o: 4 })}`)
    writeFileSync(usageFile, chunks.join(''), 'utf8')

    const view = usage.readSessionUsage('sess-big')
    expect(view?.requests).toBe(2)
    expect(view?.inputTokens).toBe(10)
    expect(view?.outputTokens).toBe(5)
    expect(bucketTotal(usage.readSessionCostBuckets('sess-big')!, 'm1')).toEqual({ hit: 0, miss: 10, output: 5 })
  })
})
