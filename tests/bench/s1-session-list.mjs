/**
 * S1 千会话列表刷新：800 条活动会话 + 200 条归档会话，量冷刷（首次读盘）与热刷
 * （行缓存命中后的重扫）。
 *
 * ## 口径
 *
 * - 计时起点 = 调 `listSessions()` / `listArchivedSessions()` 前一刻；终点 = 返回。
 * - 冷刷：行缓存为空，每个文件都要 `stat` + 读头尾并解 meta；热刷：同一批文件
 *   再扫三次，取中位数（无论缓存是否命中，目录与 `stat` 仍要走一遍——这正是
 *   现状里随会话数线性增长的部分）。
 * - `value` = 热刷合计（活动区中位数 + 归档区中位数）毫秒；`detail` 同时给出
 *   冷刷合计与分区读数，冷热都能对比。
 *
 * 数据集是合成的、最小合法的 jsonl（meta + user + assistant），不依赖真实会话内容；
 * 临时 HOME 在测完后删掉。
 *
 * @module tests/bench/s1-session-list
 */
import { closeSync, mkdirSync, openSync, rmSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { createTempHome, emitResult, fail, libUrl } from './helpers.mjs'

const ID = 's1-session-list'
const LABEL = 'S1 千会话列表刷新'
const ACTIVE_COUNT = 800
const ARCHIVED_COUNT = 200
const WORKSPACES = 20
const WARM_RUNS = 3

/** 确定性 uuid：同一序号每次探针都一样，方便排查；格式是 8-4-4-4-12。 */
function uuidFor(index) {
  return `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`
}

/** 写一条最小合法会话：首行 meta，第二行 user（带 ts），第三行 assistant。 */
function writeSession(filePath, index, cwd, createdAt) {
  const lines = [
    JSON.stringify({ type: 'meta', id: uuidFor(index), cwd, createdAt, ts: createdAt }),
    JSON.stringify({
      type: 'user',
      text: `第 ${index} 条会话：检查实现并运行测试`,
      ts: createdAt + 1000,
    }),
    JSON.stringify({ type: 'assistant', text: '已检查并给出结果。', ts: createdAt + 2000 }),
  ]
  writeFileAll(filePath, `${lines.join('\n')}\n`)
}

/** 同步写整份文本：探针数据集小，不需要流式。 */
function writeFileAll(filePath, text) {
  const fd = openSync(filePath, 'w')
  try {
    writeSync(fd, text)
  } finally {
    closeSync(fd)
  }
}

/** 建一批会话文件；sort 序号决定跨目录/文件名的稳定分布。 */
function seed(root, count, startIndex, baseTime) {
  const dirs = []
  for (let workspace = 0; workspace < WORKSPACES; workspace += 1) {
    const dir = join(root, `workspace-${workspace}`)
    mkdirSync(dir, { recursive: true })
    dirs.push(dir)
  }
  for (let offset = 0; offset < count; offset += 1) {
    const index = startIndex + offset
    const workspace = index % WORKSPACES
    const dir = dirs[workspace]
    writeSession(
      join(dir, `${uuidFor(index)}.jsonl`),
      index,
      `C:\\work\\workspace-${workspace}`,
      baseTime + index * 1000,
    )
  }
}

/** 连续跑多次，取排序后的中位数；只用于热路径的抖动收敛。 */
function median(values) {
  const sorted = [...values].sort((left, right) => left - right)
  return sorted[sorted.length >> 1]
}

/** 量一次同步调用：返回耗时与返回数组长度。 */
function measure(fn) {
  const startedAt = performance.now()
  const items = fn()
  return { ms: performance.now() - startedAt, count: items.length, items }
}

createTempHome('dsc-bench-s1-')
const home = process.env.HOME ?? process.env.USERPROFILE
let cleanup = true
try {
  const sessionsRoot = join(home, '.dsc', 'sessions')
  const archivedRoot = join(sessionsRoot, '.archived')
  mkdirSync(sessionsRoot, { recursive: true })
  mkdirSync(archivedRoot, { recursive: true })
  const baseTime = 1_760_000_000_000
  seed(sessionsRoot, ACTIVE_COUNT, 0, baseTime)
  seed(archivedRoot, ARCHIVED_COUNT, ACTIVE_COUNT, baseTime)

  const { listSessions, listArchivedSessions } = await import(libUrl('core/session.js'))

  const activeColdRun = measure(listSessions)
  if (activeColdRun.count !== ACTIVE_COUNT) {
    throw new Error(`活动区读到 ${activeColdRun.count} 条，期望 ${ACTIVE_COUNT}`)
  }
  const activeWarmSamples = []
  for (let run = 0; run < WARM_RUNS; run += 1) {
    const measured = measure(listSessions)
    if (measured.count !== ACTIVE_COUNT) {
      throw new Error(`活动区热刷读到 ${measured.count} 条，期望 ${ACTIVE_COUNT}`)
    }
    activeWarmSamples.push(measured.ms)
  }

  const archivedColdRun = measure(listArchivedSessions)
  if (archivedColdRun.count !== ARCHIVED_COUNT) {
    throw new Error(`归档区读到 ${archivedColdRun.count} 条，期望 ${ARCHIVED_COUNT}`)
  }
  const archivedWarmSamples = []
  for (let run = 0; run < WARM_RUNS; run += 1) {
    const measured = measure(listArchivedSessions)
    if (measured.count !== ARCHIVED_COUNT) {
      throw new Error(`归档区热刷读到 ${measured.count} 条，期望 ${ARCHIVED_COUNT}`)
    }
    archivedWarmSamples.push(measured.ms)
  }

  const activeWarmMs = median(activeWarmSamples)
  const archivedWarmMs = median(archivedWarmSamples)
  const warmMs = activeWarmMs + archivedWarmMs
  const coldMs = activeColdRun.ms + archivedColdRun.ms
  const rounded = (value) => Math.round(value * 1000) / 1000

  emitResult({
    id: ID,
    label: LABEL,
    metric: 'ms',
    value: rounded(warmMs),
    detail: {
      sessions: ACTIVE_COUNT + ARCHIVED_COUNT,
      active: ACTIVE_COUNT,
      archived: ARCHIVED_COUNT,
      workspaces: WORKSPACES,
      coldMs: rounded(coldMs),
      warmMs: rounded(warmMs),
      activeColdMs: rounded(activeColdRun.ms),
      activeWarmMs: rounded(activeWarmMs),
      archivedColdMs: rounded(archivedColdRun.ms),
      archivedWarmMs: rounded(archivedWarmMs),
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
