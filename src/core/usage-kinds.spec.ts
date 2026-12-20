/**
 * 用量日志的辅助调用来源（k）与探针 epoch 字段。
 *
 * 钉住：辅助行（title/compact/subagent/dream/ocr/side-ask）读回时保留 k；
 * 会话用量卡与费用回填只折主对话请求；设置页总账仍计入全部真实消耗；
 * bp.epoch 校验通过才透传。
 *
 * @module dsc/core/usage-kinds.spec
 */
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, test } from 'vitest'

const home = mkdtempSync(join(tmpdir(), 'dsc-usage-kinds-'))
const previous = process.env.DSC_HOME
process.env.DSC_HOME = home

type UsageLog = typeof import('./usage-log.js')
let log: UsageLog

beforeAll(async () => {
  mkdirSync(join(home, 'usage'), { recursive: true })
  log = await import('./usage-log.js')
  log.appendUsageRecord({ provider: 'deepseek', model: 'm-main', i: 100, o: 10, ch: 80, cm: 20, sid: 'sess-a' })
  log.appendUsageRecord({ provider: 'deepseek', model: 'm-title', i: 30, o: 3, sid: 'sess-a', k: 'title' })
  log.appendUsageRecord({ provider: 'deepseek', model: 'm-judge', i: 40, o: 4, sid: 'sess-a', k: 'judge' })
  log.appendUsageRecord({ provider: 'deepseek', model: 'm-compact', i: 50, o: 5, sid: 'sess-a', k: 'compact' })
  log.appendUsageRecord({ provider: 'deepseek', model: 'm-main', i: 70, o: 7, sid: 'sess-a', bp: { at: 2, role: 'assistant', epoch: 3 } })
  log.appendToolRecord({ sid: 'sess-a', n: 'bash', ms: 120 })
  appendFileSync(
    log.usageLogFile(),
    `${JSON.stringify({ t: 1, provider: 'p', model: 'm', i: 1, o: 1, sid: 'sess-a', k: 'bogus' })}\n`,
    'utf8',
  )
})

afterAll(() => {
  if (previous === undefined) delete process.env.DSC_HOME
  else process.env.DSC_HOME = previous
  rmSync(home, { recursive: true, force: true })
})

test('readUsageRecords 保留合法 k 与 bp.epoch；未知 k 当没有', () => {
  const rows = log.readUsageRecords()
  expect(rows.find((row) => row.k === 'title')?.model).toBe('m-title')
  expect(rows.find((row) => row.k === 'judge')?.model).toBe('m-judge')
  expect(rows.find((row) => row.k === 'compact')?.model).toBe('m-compact')
  const mainWithBp = rows.find((row) => row.bp !== undefined)
  expect(mainWithBp?.bp).toEqual({ at: 2, role: 'assistant', epoch: 3 })
  const bogus = rows.find((row) => row.model === 'm' && row.i === 1)
  expect(bogus?.k).toBeUndefined()
})

test('readSessionUsage（会话用量卡）只折主对话请求，辅助行与工具行另计', () => {
  // readSessionUsage 读真实文件：包含主对话 2 条、title/judge/compact 各 1 条、工具行 1 条、坏 k 1 条。
  const folded = log.readSessionUsage('sess-a')
  expect(folded).not.toBeNull()
  expect(folded?.requests).toBe(2)
  expect(folded?.inputTokens).toBe(170)
  expect(folded?.outputTokens).toBe(17)
  expect(folded?.cacheHitTokens).toBe(80)
  expect(folded?.cacheMissTokens).toBe(20)
  expect(folded?.toolCalls).toBe(1)
  expect(folded?.toolMs).toBe(120)
})

test('readSessionCostBuckets 跳过所有辅助来源行', () => {
  const buckets = log.readSessionCostBuckets('sess-a')
  expect(buckets).not.toBeNull()
  expect([...buckets!.keys()]).toEqual(['m-main'])
})

test('aggregateUsage（设置页总账）仍计入辅助调用的真实消耗', () => {
  const stats = log.aggregateUsage(log.readUsageRecords())
  // 主对话 100+70、title 30、judge 40、compact 50，外加未知 k 的 1。
  expect(stats.totalInputTokens).toBe(291)
  expect(stats.models.map((model) => model.key)).toContain('deepseek/m-title')
  expect(stats.models.map((model) => model.key)).toContain('deepseek/m-judge')
})
