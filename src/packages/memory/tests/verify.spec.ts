/**
 * M3 核对候选 + 出处台账 + 核对台账的包级单测（brief §14 的 8 组）。
 *
 * 钉五类：
 *   1. `verifyCandidates` 的纯函数口径：三类候选、优先级与组内排序、7 天冷却期、max 截断、
 *      没有台账的老条目算陈旧；
 *   2. `.verify.json` 的写读往返：entries + history、corrected 的 newKey、两处上限裁剪、
 *      坏文件读成空表、写盘失败返回 false；
 *   3. `.origin.json` 的写读往返：记出处、删出处、坏文件、上限裁剪；
 *   4. `appendArchive`：追加进 `.archive.md` 且原条目仍可读；
 *   5. 临时主目录隔离：所有文件都落 `mkdtempSync` 出来的 HOME，不碰真实 `~/.dsc`。
 *
 * 为什么单独一个 spec 而不是并进 write-policy：那边测的是「主回合写策略 + 做梦边界」，
 * 这里测的是「候选怎么算、台账怎么写」——纯函数与文件 I/O，不需要起插件。
 *
 * @module @pneuma/memory/tests/verify
 */
import type { DreamCandidateView, MemoryCell, MemoryTarget } from '@pneuma/runtime/contract.js'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { tempHome } from '../../../../tests/harness.js'

const home = tempHome('dsc-memory-verify-spec-')
/** 本文件用的 dsc 主目录：静态 import 已经执行完，动态 import 前必须先把环境指过去。 */
const previousDscHome = process.env.DSC_HOME
process.env.DSC_HOME = join(home.home, '.dsc')

type MemoryModule = typeof import('../memory.js')
type OriginModule = typeof import('../memory-origin.js')
type VerifyModule = typeof import('../memory-verify.js')

let memory: MemoryModule
let origin: OriginModule
let verify: VerifyModule

beforeAll(async () => {
  memory = await import('../memory.js')
  origin = await import('../memory-origin.js')
  verify = await import('../memory-verify.js')
})

afterAll(() => {
  if (previousDscHome === undefined) delete process.env.DSC_HOME
  else process.env.DSC_HOME = previousDscHome
  home.restore()
})

const NOW = 1_700_000_000_000
const DAY_MS = 24 * 60 * 60 * 1000
const HOUR_MS = 60 * 60 * 1000

/** 造一格现状（只填候选计算用得到的字段）。 */
function cell(target: MemoryTarget, entries: string[]): MemoryCell {
  return { target, filePath: join(home.home, `${target}.md`), entries, used: 0, limit: 2200, missing: false, problem: '' }
}

/** 一条真实形状的使用账：没被引用过时 `count=0` 且 `last=0`（`bumpInjected` 只写这三个字段）。 */
function usageRow(injected: number): { count: number; last: number; injected: number; lastInjected: number } {
  return { count: 0, last: 0, injected, lastInjected: 0 }
}

/** 一条出处记录。 */
function originRow(text: string, at: number, target: MemoryTarget = 'workspace'): { target: MemoryTarget; text: string; source: 'agent'; sessionId: string; file: string; at: number } {
  return { target, text, source: 'agent', sessionId: 'session-1', file: '/tmp/session-1.jsonl', at }
}

/** 空核对台账。 */
function emptyVerify(): { entries: Record<string, never>; history: never[] } {
  return { entries: {}, history: [] }
}

/** 候选里按正文找一条（找不到返回 undefined，断言自己会报出来）。 */
function byText(rows: readonly DreamCandidateView[], text: string): DreamCandidateView | undefined {
  return rows.find((row) => row.text === text)
}

/** 清掉两份台账，每个用例从干净的盘开始。 */
function resetLedgers(): void {
  rmSync(verify.verifyFile(), { recursive: true, force: true })
  rmSync(origin.originFile(), { recursive: true, force: true })
}

// ── 1. 候选计算 ──────────────────────────────────────────────────────────────

test('三类候选：stale / dead-weight / fresh 各至少一条', () => {
  resetLedgers()
  const staleText = '久未使用的老事实'
  const deadText = '[feedback] 注入很多轮但一次没被引用的做法'
  const freshText = '刚写进来还没核对的事实'
  const rows = verify.verifyCandidates({
    cells: [cell('workspace', [staleText, deadText, freshText])],
    usage: {
      [memory.entryUsageKey('workspace', deadText)]: usageRow(4),
    },
    origins: { [memory.entryUsageKey('workspace', freshText)]: originRow(freshText, NOW - HOUR_MS) },
    verified: emptyVerify(),
    pruneAfterDays: 60,
    demoteAtPercent: 0,
    now: NOW,
  })
  expect(rows).toHaveLength(3)
  expect(byText(rows, staleText)?.reason).toBe('stale')
  // 带 [feedback] 前缀的条目，输出正文要去前缀（`entryText` 口径）。
  expect(byText(rows, '注入很多轮但一次没被引用的做法')?.reason).toBe('dead-weight')
  expect(byText(rows, freshText)?.reason).toBe('fresh')
  // 有出处的候选要带 origin（sessionId / at）；没有台账的候选没有这个字段。
  const fresh = rows.find((row) => row.text === freshText)
  expect(fresh?.origin).toMatchObject({ sessionId: 'session-1', at: NOW - HOUR_MS })
  expect(byText(rows, staleText)?.origin).toBeUndefined()
})

test('优先级与排序：stale 全部在 dead-weight 前、dead-weight 在 fresh 前；组内各按口径', () => {
  resetLedgers()
  const texts = ['无台账最老', '陈旧一百天', '[feedback] 注五轮', '[feedback] 注三轮', '新一小时', '新两小时']
  const rows = verify.verifyCandidates({
    cells: [cell('global', texts)],
    usage: {
      [memory.entryUsageKey('global', '[feedback] 注五轮')]: usageRow(5),
      [memory.entryUsageKey('global', '[feedback] 注三轮')]: usageRow(3),
    },
    origins: {
      // 陈旧条的「最后动过」用出处时刻表达（真实 usage 里 count=0 时 last 恒 0）。
      [memory.entryUsageKey('global', '陈旧一百天')]: originRow('陈旧一百天', NOW - 100 * DAY_MS, 'global'),
      [memory.entryUsageKey('global', '新一小时')]: originRow('新一小时', NOW - HOUR_MS, 'global'),
      [memory.entryUsageKey('global', '新两小时')]: originRow('新两小时', NOW - 2 * HOUR_MS, 'global'),
    },
    verified: emptyVerify(),
    pruneAfterDays: 60,
    demoteAtPercent: 0,
    now: NOW,
    // 排序用例比默认 5 条多一条，显式放行到 6，别让截断掩盖排序断言。
    max: 6,
  })
  expect(rows.map((row) => row.text)).toEqual(['无台账最老', '陈旧一百天', '注五轮', '注三轮', '新一小时', '新两小时'])
  expect(rows.map((row) => row.reason)).toEqual(['stale', 'stale', 'dead-weight', 'dead-weight', 'fresh', 'fresh'])
})

test('R1 真实 .usage.json 形状：注入过、last=0 的条目不会误判 stale；lastRef 回退到 origin.at', () => {
  resetLedgers()
  const deadText = '注入三轮零引用的做法'
  const freshText = '一小时前写进来的新事实'
  const staleByOrigin = '写入 61 天的旧事实'
  const noLedger = '没有任何台账的老条目'
  const rows = verify.verifyCandidates({
    cells: [cell('workspace', [deadText, freshText, staleByOrigin, noLedger])],
    usage: {
      // 真实形状：bumpInjected 只写 {count:0,last:0,injected:N}，last=0 不代表「刚写过」。
      [memory.entryUsageKey('workspace', deadText)]: usageRow(3),
      [memory.entryUsageKey('workspace', freshText)]: usageRow(1),
      [memory.entryUsageKey('workspace', staleByOrigin)]: usageRow(1),
    },
    origins: {
      [memory.entryUsageKey('workspace', freshText)]: originRow(freshText, NOW - HOUR_MS),
      [memory.entryUsageKey('workspace', staleByOrigin)]: originRow(staleByOrigin, NOW - 61 * DAY_MS),
    },
    verified: emptyVerify(),
    pruneAfterDays: 60,
    demoteAtPercent: 0,
    now: NOW,
  })
  expect(byText(rows, deadText)?.reason, '注入满 3 轮零引用 → dead-weight，优先级高于 stale/fresh').toBe('dead-weight')
  expect(byText(rows, freshText)?.reason, 'count=0 时 lastRef 用 origin.at（1 小时前）→ fresh').toBe('fresh')
  expect(byText(rows, staleByOrigin)?.reason, 'origin 在 61 天前 → stale').toBe('stale')
  expect(byText(rows, noLedger)?.reason, '两者都没有 → lastRef=0 → stale').toBe('stale')
})

test('冷却期：7 天内核对过的不进候选，8 天前的进', () => {
  resetLedgers()
  const recent = '三天前核对过'
  const old = '八天前核对过'
  const rows = verify.verifyCandidates({
    cells: [cell('workspace', [recent, old])],
    usage: {},
    origins: {},
    verified: {
      entries: {
        [memory.entryUsageKey('workspace', recent)]: { at: NOW - 3 * DAY_MS, verdict: 'confirmed', sessionId: 'old-dream', target: 'workspace' },
        [memory.entryUsageKey('workspace', old)]: { at: NOW - 8 * DAY_MS, verdict: 'confirmed', sessionId: 'older-dream', target: 'workspace' },
      },
      history: [],
    },
    pruneAfterDays: 60,
    demoteAtPercent: 0,
    now: NOW,
  })
  expect(rows.map((row) => row.text)).toEqual([old])
  // 自定义冷却期：调到 2 天，3 天前核对过的那条也要回到候选里。
  const shorter = verify.verifyCandidates({
    cells: [cell('workspace', [recent, old])],
    usage: {},
    origins: {},
    verified: {
      entries: {
        [memory.entryUsageKey('workspace', recent)]: { at: NOW - 3 * DAY_MS, verdict: 'confirmed', sessionId: 'old-dream', target: 'workspace' },
        [memory.entryUsageKey('workspace', old)]: { at: NOW - 8 * DAY_MS, verdict: 'confirmed', sessionId: 'older-dream', target: 'workspace' },
      },
      history: [],
    },
    pruneAfterDays: 60,
    demoteAtPercent: 0,
    now: NOW,
    cooldownMs: 2 * DAY_MS,
  })
  expect(shorter, '冷却期调到 2 天后两条都该回来').toHaveLength(2)
})

test('max 截断：默认 5 条，自定义小值也生效', () => {
  resetLedgers()
  const texts = Array.from({ length: 7 }, (_, index) => `陈旧条目-${String(index)}`)
  const input = {
    cells: [cell('workspace', texts)],
    usage: {},
    origins: {},
    verified: emptyVerify(),
    pruneAfterDays: 60,
    demoteAtPercent: 0,
    now: NOW,
  }
  expect(verify.verifyCandidates(input)).toHaveLength(verify.VERIFY_CANDIDATES_MAX)
  expect(verify.VERIFY_CANDIDATES_MAX).toBe(5)
  expect(verify.verifyCandidates({ ...input, max: 2 })).toHaveLength(2)
  expect(verify.verifyCandidates({ ...input, max: 0 })).toHaveLength(0)
})

test('没有 usage/origin 的老条目算 stale（last = 0）', () => {
  resetLedgers()
  const text = '一条没有任何台账的老条目'
  const rows = verify.verifyCandidates({
    cells: [cell('user', [text])],
    usage: {},
    origins: {},
    verified: emptyVerify(),
    pruneAfterDays: 60,
    demoteAtPercent: 0,
    now: NOW,
  })
  expect(rows).toHaveLength(1)
  expect(rows[0]?.reason).toBe('stale')
  expect(rows[0]?.text).toBe(text)
  // pruneAfterDays = 0（「只要没被引用就陈旧」）时同样进候选。
  expect(
    verify.verifyCandidates({
      cells: [cell('user', [text])],
      usage: {},
      origins: {},
      verified: emptyVerify(),
      pruneAfterDays: 0,
      demoteAtPercent: 0,
      now: NOW,
    }),
  ).toHaveLength(1)
})

// ── 2. 核对台账 IO ───────────────────────────────────────────────────────────

test('recordVerdicts 写 entries + history；corrected 的 newKey 也进 entries', () => {
  resetLedgers()
  const confirmedText = '确认成立的条目'
  const correctedText = '改后的新正文'
  const droppedText = '要删掉的条目'
  const ok = verify.recordVerdicts([
    { at: NOW - 2000, verdict: 'confirmed', sessionId: 'dream-1', target: 'workspace', text: confirmedText },
    { at: NOW - 1000, verdict: 'corrected', sessionId: 'dream-1', target: 'workspace', text: correctedText, quote: '原文', newKey: 'corrected-new-key' },
    { at: NOW, verdict: 'dropped', sessionId: 'dream-1', target: 'user', text: droppedText },
  ])
  expect(ok).toBe(true)
  const ledger = verify.readVerify()
  expect(ledger.entries[memory.entryUsageKey('workspace', confirmedText)]).toMatchObject({ verdict: 'confirmed', sessionId: 'dream-1' })
  expect(ledger.entries['corrected-new-key']).toMatchObject({ verdict: 'corrected', target: 'workspace' })
  expect(ledger.entries[memory.entryUsageKey('user', droppedText)]).toMatchObject({ verdict: 'dropped', target: 'user' })
  expect(ledger.history).toHaveLength(3)
  expect(ledger.history.map((row) => row.verdict)).toEqual(['confirmed', 'corrected', 'dropped'])
  expect(ledger.history[1]?.quote).toBe('原文')
  // 冷却期对改后的新正文也生效：corrected 的新正文 key 在 entries 里。
  expect(Object.keys(ledger.entries)).toHaveLength(3)
})

test('台账上限：history 留最新 200、entries 留最新 500', () => {
  resetLedgers()
  const records = Array.from({ length: 505 }, (_, index) => ({
    at: NOW + index,
    verdict: 'confirmed' as const,
    sessionId: 'dream-trim',
    target: 'workspace' as const,
    text: `流水条目-${String(index)}`,
  }))
  expect(verify.recordVerdicts(records)).toBe(true)
  const ledger = verify.readVerify()
  expect(ledger.history).toHaveLength(verify.VERIFY_HISTORY_KEEP)
  expect(verify.VERIFY_HISTORY_KEEP).toBe(200)
  // history 留的是最新的：最后一条在、最早一条不在。
  expect(ledger.history[ledger.history.length - 1]?.text).toBe('流水条目-504')
  expect(ledger.history.some((row) => row.text === '流水条目-0')).toBe(false)
  expect(Object.keys(ledger.entries)).toHaveLength(verify.VERIFY_ENTRY_KEEP)
  expect(verify.VERIFY_ENTRY_KEEP).toBe(500)
  expect(ledger.entries[memory.entryUsageKey('workspace', '流水条目-504')]).toBeDefined()
  expect(ledger.entries[memory.entryUsageKey('workspace', '流水条目-0')]).toBeUndefined()
})

test('台账坏文件读成空表；写盘失败返回 false 而不抛', () => {
  resetLedgers()
  mkdirSync(dirname(verify.verifyFile()), { recursive: true })
  writeFileSync(verify.verifyFile(), '{不是 JSON', 'utf8')
  expect(verify.readVerify()).toEqual({ entries: {}, history: [] })
  // 把目标路径做成目录：临时文件 rename 不过去，写盘失败必须返回 false、不抛。
  rmSync(verify.verifyFile(), { recursive: true, force: true })
  mkdirSync(verify.verifyFile(), { recursive: true })
  expect(
    verify.recordVerdicts([{ at: NOW, verdict: 'confirmed', sessionId: 'dream-1', target: 'workspace', text: '写不进去的条目' }]),
  ).toBe(false)
  rmSync(verify.verifyFile(), { recursive: true, force: true })
  expect(verify.readVerify()).toEqual({ entries: {}, history: [] })
})

// ── 3. 出处台账 ──────────────────────────────────────────────────────────────

test('recordOrigins / dropOrigins：记录、覆盖、删除、坏文件、上限', () => {
  resetLedgers()
  const keyA = memory.entryUsageKey('workspace', '出处甲')
  const keyB = memory.entryUsageKey('user', '出处乙')
  expect(
    origin.recordOrigins(
      [
        { key: keyA, target: 'workspace', text: '出处甲' },
        { key: keyB, target: 'user', text: '出处乙' },
      ],
      { sessionId: 'session-1', file: '/tmp/session-1.jsonl', at: NOW, source: 'agent' },
    ),
  ).toBe(true)
  expect(origin.readOrigins()[keyA]).toMatchObject({ target: 'workspace', text: '出处甲', source: 'agent', at: NOW })
  // 同 key 覆盖。
  origin.recordOrigins([{ key: keyA, target: 'workspace', text: '出处甲' }], { sessionId: 'dream-9', file: '', at: NOW + 1, source: 'dream' })
  expect(origin.readOrigins()[keyA]).toMatchObject({ sessionId: 'dream-9', source: 'dream', at: NOW + 1 })
  // 删除。
  expect(origin.dropOrigins([keyB])).toBe(true)
  expect(origin.readOrigins()[keyB]).toBeUndefined()
  expect(origin.readOrigins()[keyA]).toBeDefined()
  // 坏文件读成空表。
  writeFileSync(origin.originFile(), '{坏掉', 'utf8')
  expect(origin.readOrigins()).toEqual({})
  // 上限：超 500 条按 at 留最新（recordOrigins 一批只带一个 origin.at，所以逐条写不同时刻）。
  resetLedgers()
  for (let index = 0; index < 520; index += 1) {
    origin.recordOrigins([{ key: `origin-key-${String(index)}`, target: 'global', text: `出处-${String(index)}` }], {
      sessionId: '',
      file: '',
      at: NOW + index,
      source: 'user',
    })
  }
  const trimmed = origin.readOrigins()
  expect(Object.keys(trimmed)).toHaveLength(origin.ORIGIN_MAX_RECORDS)
  expect(origin.ORIGIN_MAX_RECORDS).toBe(500)
  expect(trimmed['origin-key-519']).toBeDefined()
  expect(trimmed['origin-key-0']).toBeUndefined()
})

// ── 4. 归档 ──────────────────────────────────────────────────────────────────

test('appendArchive：追加进 .archive.md，原条目仍留在记忆文件里', () => {
  const workspace = join(home.home, 'archive-workspace')
  mkdirSync(workspace, { recursive: true })
  const cellFile = memory.memoryFileOf('workspace', workspace)
  mkdirSync(dirname(cellFile), { recursive: true })
  writeFileSync(cellFile, '留在盘上的条目\n', 'utf8')

  expect(memory.appendArchive('workspace', workspace, ['被删掉的老条目', '被删掉的另一条'])).toBe(true)
  expect(memory.appendArchive('workspace', workspace, ['第三批归档的条目'])).toBe(true)

  const archive = memory.archiveFileOf('workspace', workspace)
  expect(existsSync(archive)).toBe(true)
  const archived = memory.splitEntries(readFileSync(archive, 'utf8'))
  expect(archived).toEqual(['被删掉的老条目', '被删掉的另一条', '第三批归档的条目'])
  // 只移不删的同一份口径：归档不影响记忆文件本身。
  expect(memory.splitEntries(readFileSync(cellFile, 'utf8'))).toEqual(['留在盘上的条目'])
})

// ── 5. R2：嵌套正文的定位 ────────────────────────────────────────────────────

test('R2 嵌套正文：planOperations 先用整条正文全等定位，短条不会被长条挡住', () => {
  const workspace = join(home.home, 'nested-workspace')
  mkdirSync(workspace, { recursive: true })
  const cellFile = memory.memoryFileOf('workspace', workspace)
  mkdirSync(dirname(cellFile), { recursive: true })
  // 短正文是长正文的子串：只按 `includes` 数命中会有 2 条。
  writeFileSync(cellFile, '本仓库用 pnpm\n§\n本仓库用 pnpm，Node 24\n', 'utf8')
  const result = memory.applyMemoryOperations(
    [{ target: 'workspace', action: 'replace', oldText: '本仓库用 pnpm', content: '本仓库用 pnpm，Node 26' }],
    workspace,
    { guardDrift: false },
  )
  expect(result.ok).toBe(true)
  const entries = memory.splitEntries(readFileSync(cellFile, 'utf8'))
  expect(entries, '短条应按整条正文被精确改掉').toContain('本仓库用 pnpm，Node 26')
  expect(entries, '长条原样保留').toContain('本仓库用 pnpm，Node 24')
  expect(entries).not.toContain('本仓库用 pnpm')
  // 反向锚点：两条都命中、又没有整条全等时，仍然按「出现了 N 次」拒绝，不给半截改。
  writeFileSync(cellFile, '本仓库用 pnpm，Node 24\n§\n本仓库用 pnpm，Node 26\n', 'utf8')
  const ambiguous = memory.applyMemoryOperations(
    [{ target: 'workspace', action: 'replace', oldText: '本仓库用 pnpm', content: '本仓库用 npm' }],
    workspace,
    { guardDrift: false },
  )
  expect(ambiguous.ok).toBe(false)
  expect(ambiguous.error).toContain('都出现了')
  expect(memory.splitEntries(readFileSync(cellFile, 'utf8'))).toEqual(['本仓库用 pnpm，Node 24', '本仓库用 pnpm，Node 26'])
})
