/**
 * S2 大数据量用量日志回读：铺一份 50MB 的 `~/.dsc/usage/usage.jsonl`，量切会话 / 恢复
 * 会话时真实发生的两次读取——`readSessionUsage()` 与 `readSessionCostBuckets()`。
 *
 * ## 口径
 *
 * - 计时起点 = 调读取函数前一刻；终点 = 返回。两次读取分别计时，`value` = 两次之和
 *   （`startup.ts:80,89` 与 `transcript/index.ts:235,242` 都是连续调这两个）。
 * - 日志里目标会话占极小比例，其余都是别的会话——这是真实使用里长年累积后的形状：
 *   `usage.jsonl` 是跨会话流水，而读单条会话用量却要面对整份文件。
 * - 数据集大小可由 `DSC_BENCH_USAGE_MB` 覆盖（缺省 50）；临时 HOME 测完删掉。
 *
 * 当前实现走分块扫描 + 会话 id 字节预筛；基准同时钉住确定性数据集的精确计数
 * （请求数 / 工具数 / 模型数），防止「漏算所以更快」被当成优化。
 *
 * @module tests/bench/s2-usage-scan
 */
import { closeSync, mkdirSync, openSync, rmSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { createTempHome, emitResult, fail, libUrl } from './helpers.mjs'

const ID = 's2-usage-scan'
const LABEL = 'S2 50MB 用量日志回读'
const TARGET_SESSION = 'sess-bench-target'
const LINES_PER_CHUNK = 500
const DEFAULT_SIZE_MB = 50

/** 复用缓冲写大文件：`writeSync` 一次写一块，避免 50MB 字符串常驻内存。 */
function writeChunks(filePath, sizeMb) {
  const targetBytes = sizeMb * 1024 * 1024
  const fd = openSync(filePath, 'w')
  const baseTime = 1_760_000_000_000
  let written = 0
  let lines = 0
  let targetLines = 0
  let targetRequests = 0
  let targetTools = 0
  let targetInput = 0
  let targetOutput = 0
  let targetCacheHit = 0
  let targetCacheMiss = 0
  const targetModels = new Set()
  try {
    while (written < targetBytes) {
      const rows = []
      for (let offset = 0; offset < LINES_PER_CHUNK; offset += 1) {
        const isTarget = lines % 200 === 0
        const sid = isTarget ? TARGET_SESSION : `sess-other-${lines % 500}`
        const row =
          lines % 7 === 0
            ? {
                t: baseTime + lines * 10,
                sid,
                k: 'tool',
                n: 'bash',
                ms: 12 + (lines % 50),
              }
            : {
                t: baseTime + lines * 10,
                provider: 'test',
                model: lines % 3 === 0 ? 'm2' : 'm',
                i: 100 + (lines % 90),
                o: 20 + (lines % 30),
                ch: 80,
                cm: 20,
                sid,
                lm: 120,
                ft: 30,
                d: 90,
              }
        if (isTarget) {
          targetLines += 1
          if (row.k === 'tool') targetTools += 1
          else {
            targetRequests += 1
            targetModels.add(row.model)
            targetInput += row.i
            targetOutput += row.o
            targetCacheHit += row.ch
            targetCacheMiss += row.cm
          }
        }
        rows.push(JSON.stringify(row))
        lines += 1
      }
      const chunk = `${rows.join('\n')}\n`
      writeSync(fd, chunk)
      written += Buffer.byteLength(chunk, 'utf8')
    }
  } finally {
    closeSync(fd)
  }
  return {
    bytes: written,
    lines,
    targetLines,
    targetRequests,
    targetTools,
    targetInput,
    targetOutput,
    targetCacheHit,
    targetCacheMiss,
    targetModels: [...targetModels].sort(),
  }
}

createTempHome('dsc-bench-s2-')
const home = process.env.HOME ?? process.env.USERPROFILE
let cleanup = true
try {
  const sizeMb = Number(process.env.DSC_BENCH_USAGE_MB ?? DEFAULT_SIZE_MB)
  if (!Number.isFinite(sizeMb) || sizeMb <= 0) throw new Error(`DSC_BENCH_USAGE_MB 不是正数：${String(sizeMb)}`)
  const usageDir = join(home, '.dsc', 'usage')
  mkdirSync(usageDir, { recursive: true })
  const dataset = writeChunks(join(usageDir, 'usage.jsonl'), sizeMb)

  const { readSessionUsage, readSessionCostBuckets } = await import(libUrl('core/usage-log.js'))

  const usageStartedAt = performance.now()
  const usage = readSessionUsage(TARGET_SESSION)
  const usageMs = performance.now() - usageStartedAt
  if (usage === null) throw new Error('readSessionUsage 没读回目标会话的用量')
  if (usage.requests !== dataset.targetRequests) {
    throw new Error(`readSessionUsage 请求数 ${String(usage.requests)} ≠ 数据集期望 ${String(dataset.targetRequests)}`)
  }
  if (usage.toolCalls !== dataset.targetTools) {
    throw new Error(`readSessionUsage 工具数 ${String(usage.toolCalls)} ≠ 数据集期望 ${String(dataset.targetTools)}`)
  }
  if (
    usage.inputTokens !== dataset.targetInput ||
    usage.outputTokens !== dataset.targetOutput ||
    usage.cacheHitTokens !== dataset.targetCacheHit ||
    usage.cacheMissTokens !== dataset.targetCacheMiss
  ) {
    throw new Error(
      `readSessionUsage token 合计不符：输入 ${String(usage.inputTokens)}/${String(dataset.targetInput)}，输出 ${String(usage.outputTokens)}/${String(dataset.targetOutput)}，命中 ${String(usage.cacheHitTokens)}/${String(dataset.targetCacheHit)}，未命中 ${String(usage.cacheMissTokens)}/${String(dataset.targetCacheMiss)}`,
    )
  }

  const costStartedAt = performance.now()
  const buckets = readSessionCostBuckets(TARGET_SESSION)
  const costMs = performance.now() - costStartedAt
  if (buckets === null) throw new Error('readSessionCostBuckets 没读回目标会话的费用桶')
  const bucketModels = [...buckets.keys()].sort()
  if (bucketModels.join(',') !== dataset.targetModels.join(',')) {
    throw new Error(`费用桶模型 ${bucketModels.join(',')} ≠ 数据集期望 ${dataset.targetModels.join(',')}`)
  }
  let bucketHit = 0
  let bucketMiss = 0
  let bucketOutput = 0
  for (const bucket of buckets.values()) {
    bucketHit += bucket.peak.hit + bucket.idle.hit
    bucketMiss += bucket.peak.miss + bucket.idle.miss
    bucketOutput += bucket.peak.output + bucket.idle.output
  }
  if (
    bucketHit !== dataset.targetCacheHit ||
    bucketMiss !== dataset.targetCacheMiss ||
    bucketOutput !== dataset.targetOutput
  ) {
    throw new Error(
      `费用桶 token 合计不符：命中 ${String(bucketHit)}/${String(dataset.targetCacheHit)}，未命中 ${String(bucketMiss)}/${String(dataset.targetCacheMiss)}，输出 ${String(bucketOutput)}/${String(dataset.targetOutput)}`,
    )
  }

  const combinedMs = usageMs + costMs
  const rounded = (value) => Math.round(value * 1000) / 1000
  emitResult({
    id: ID,
    label: LABEL,
    metric: 'ms',
    value: rounded(combinedMs),
    detail: {
      sizeMb,
      bytes: dataset.bytes,
      lines: dataset.lines,
      targetLines: dataset.targetLines,
      sessionUsageMs: rounded(usageMs),
      sessionCostMs: rounded(costMs),
      combinedMs: rounded(combinedMs),
      requests: usage.requests,
      models: buckets.size,
    },
  })
} catch (error) {
  cleanup = false
  fail(`${LABEL}：${error instanceof Error ? error.message : String(error)}`)
} finally {
  if (cleanup) {
    try {
      rmSync(home, { recursive: true, force: true })
    } catch {
      // 清理失败不影响测量结果
    }
  }
}
