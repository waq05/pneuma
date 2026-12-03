/**
 * 核对台账与候选计算（M3）：`~/.dsc/memory/.verify.json`。
 *
 * 两件事放在同一模块：
 *   1. **台账**（读写 `.verify.json`）：每次做梦轮收工把这一轮被接受的判定写进去，
 *      条目指纹 → 最近一次判定；核对过的条目在冷却期（默认 7 天）内不再进候选。
 *   2. **候选计算**（纯函数 `verifyCandidates`）：只吃现成的三格条目、使用台账、出处台账
 *      与核对台账，不碰盘。做梦轮开工时由记忆包调一次，最多给 5 条「该核对」的条目。
 *
 * 为什么台账与候选同一个文件：候选的排除条件（冷却期）就在台账里，两者同一条生命周期；
 * 拆两个文件就要保证两处一致，坏一处就出现「核对过又进候选」或「永远不再核对」。
 *
 * 文件形状（与详细设计 §5.3 一致，比设计稿多一个 `history` 段：台账只留每个 key 的
 * 最近一次判定，`history` 留最近 200 条判定流水，供 `/memory show` 数「判错次数」）：
 *
 * ```json
 * { "version": 1,
 *   "entries": { "<key>": { "at": 0, "verdict": "confirmed", "sessionId": "…", "target": "workspace" } },
 *   "history": [ { "at": 0, "sessionId": "…", "target": "workspace", "verdict": "corrected",
 *     "text": "新正文或原正文", "quote": "引文（corrected 有）" } ] }
 * ```
 *
 * 三条硬约束与出处台账同一套：
 *   - 写盘「同目录临时文件 + rename」原子写；写失败返回 `false`、不抛；
 *   - 读坏了当空表（文件不存在 / 半截 JSON / 字段坏）；
 *   - 历史上限 200 条、条目上限 500 条，按 `at` 留最新。
 *
 * 跨进程（M5 审计 E2）：写路径整段读改写放在 `.verify.json` 的文件锁里（见
 * `memory-lock.ts`）；锁粒度是单文件，拿不到锁返回 `false`，不覆盖别人的判定。
 *
 * @module dsc/plugins/memory/memory-verify
 */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { DreamCandidateView, MemoryCell, MemoryTarget, VerifyVerdict } from '@pneuma/runtime/contract.js'
import { entryText, entryType, entryUsageKey, memoryRoot } from './memory.js'
import type { MemoryUsage } from './memory.js'
import { DEMOTE_MIN_CHARS, parsePointer } from './memory-demote.js'
import { withFileLock } from './memory-lock.js'
import type { OriginLedger } from './memory-origin.js'

/** 核对过的条目多久内不再进候选：7 天。太短会反复核对同一条，太长会漏掉新变化。 */
export const VERIFY_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000

/** 写入不到 24 小时的条目标成「新写入待核对」。 */
export const VERIFY_FRESH_MS = 24 * 60 * 60 * 1000

/** 一轮最多给几条候选：再多模型核对不完，还会把上下文与工具预算吃掉。 */
export const VERIFY_CANDIDATES_MAX = 5

/** 注入满几轮一次没被引用算「死重」（与评估报表的 deadWeight 同一阈值）。 */
export const VERIFY_DEAD_WEIGHT_MIN_TURNS = 3

/** 判定流水最多留多少条。 */
export const VERIFY_HISTORY_KEEP = 200

/** 条目判定记录最多留多少条。 */
export const VERIFY_ENTRY_KEEP = 500

const DAY_MS = 24 * 60 * 60 * 1000

/** 台账里一个条目指纹的最近一次判定。 */
export interface VerifyEntryRecord {
  /** 判定时刻（毫秒）。 */
  at: number
  /** 三种结论之一。 */
  verdict: VerifyVerdict
  /** 哪条做梦会话判的。 */
  sessionId: string
  /** 条目在哪一格。 */
  target: MemoryTarget
}

/** 判定流水里的一条（比 `entries` 多正文与引文，供人回看「当时改成了什么」）。 */
export interface VerifyHistoryRecord extends VerifyEntryRecord {
  /** 判定涉及的正文：`corrected` 是新正文，其余是候选原文。 */
  text: string
  /** `corrected` 用的原文引文（必须出现在新正文里）。 */
  quote?: string
}

/** 核对台账。 */
export interface VerifyLedger {
  entries: Record<string, VerifyEntryRecord>
  history: VerifyHistoryRecord[]
}

/** 台账文件路径（与三格记忆同一个目录）。 */
export function verifyFile(): string {
  return join(memoryRoot(), '.verify.json')
}

/** 一个值是不是三种判定之一。 */
function isVerdict(value: unknown): value is VerifyVerdict {
  return value === 'confirmed' || value === 'corrected' || value === 'dropped'
}

/** 读进来的一行够不够当一条判定记录。 */
function isVerifyEntryRecord(value: unknown): value is VerifyEntryRecord {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const row = value as Record<string, unknown>
  return (
    typeof row.at === 'number' &&
    Number.isFinite(row.at) &&
    isVerdict(row.verdict) &&
    typeof row.sessionId === 'string' &&
    (row.target === 'global' || row.target === 'user' || row.target === 'workspace')
  )
}

/** 判定流水比条目记录多两样字段，逐字段校验。 */
function isVerifyHistoryRecord(value: unknown): value is VerifyHistoryRecord {
  if (!isVerifyEntryRecord(value)) return false
  const row = value as unknown as Record<string, unknown>
  return typeof row.text === 'string' && (row.quote === undefined || typeof row.quote === 'string')
}

/** 空台账。 */
function emptyLedger(): VerifyLedger {
  return { entries: {}, history: [] }
}

/** 原文（未裁剪）：文件不存在 / 坏掉 / 形状不对都返回空表。 */
function readRaw(): VerifyLedger {
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(verifyFile(), 'utf8')) as unknown
  } catch {
    return emptyLedger()
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return emptyLedger()
  const row = raw as Record<string, unknown>
  const ledger = emptyLedger()
  const entries = row['entries']
  if (entries !== null && typeof entries === 'object' && !Array.isArray(entries)) {
    for (const [key, value] of Object.entries(entries as Record<string, unknown>)) {
      if (key !== '' && isVerifyEntryRecord(value)) ledger.entries[key] = value
    }
  }
  if (Array.isArray(row['history'])) {
    ledger.history = row['history'].filter(isVerifyHistoryRecord)
  }
  return ledger
}

/** 原子写回整份台账：先写同目录临时文件再 rename；写失败返回 false（不抛）。 */
function writeAll(ledger: VerifyLedger): boolean {
  const target = verifyFile()
  let tmp: string | null = null
  try {
    mkdirSync(dirname(target), { recursive: true })
    tmp = `${target}.tmp-${String(process.pid)}-${String(Date.now())}`
    writeFileSync(tmp, `${JSON.stringify({ version: 1, entries: ledger.entries, history: ledger.history }, null, 2)}\n`, 'utf8')
    renameSync(tmp, target)
    tmp = null
    return true
  } catch {
    return false
  } finally {
    if (tmp !== null) {
      try {
        rmSync(tmp, { force: true })
      } catch {
        // 删不掉就留着：只是一份临时垃圾，不影响台账读取
      }
    }
  }
}

/** 读核对台账（坏了当空表，绝不因此挡住记忆本身）。 */
export function readVerify(): VerifyLedger {
  return readRaw()
}

/** 条目记录按 `at` 留最新的 {@link VERIFY_ENTRY_KEEP} 条。 */
function trimEntries(entries: Record<string, VerifyEntryRecord>): Record<string, VerifyEntryRecord> {
  const keys = Object.keys(entries)
  if (keys.length <= VERIFY_ENTRY_KEEP) return entries
  const kept = keys
    .sort((a, b) => (entries[b] as VerifyEntryRecord).at - (entries[a] as VerifyEntryRecord).at || a.localeCompare(b))
    .slice(0, VERIFY_ENTRY_KEEP)
  const out: Record<string, VerifyEntryRecord> = {}
  for (const key of kept) out[key] = entries[key] as VerifyEntryRecord
  return out
}

/**
 * 记一批判定：`history` 尾部追加（按 `at` 留最新 200 条）；`entries` 按 key 覆盖/新增。
 *
 * key 怎么来：`corrected` 带 `newKey`（改后的新正文指纹，冷却期对改后的新正文也生效），
 * 其余按 `entryUsageKey(target, text)` 现算——`entryUsageKey` 会剥掉类型前缀，所以
 * 传候选原文或去前缀正文都得到同一个 key。
 *
 * 跨进程（M5 审计 E2）：`.verify.json` 同样是「读全量 → 合并 → 写回」，整段放在台账
 * 文件锁里。拿不到锁返回 `false`（下一轮少了冷却依据，但不会覆盖别人的判定）。
 *
 * @param records - 这一轮被接受的判定（`text` / `quote` 由调用方按判定语义填好）。
 * @param now - 记录里缺 `at` 时的兜底时刻（测试可传假钟）。
 */
export function recordVerdicts(records: readonly (VerifyHistoryRecord & { newKey?: string })[], now: number = Date.now()): boolean {
  if (records.length === 0) return true
  const locked = withFileLock(verifyFile(), () => {
    const ledger = readRaw()
    const added: VerifyHistoryRecord[] = []
    for (const record of records) {
      const at = Number.isFinite(record.at) ? record.at : now
      added.push({
        at,
        verdict: record.verdict,
        sessionId: record.sessionId,
        target: record.target,
        text: record.text,
        ...(record.quote === undefined ? {} : { quote: record.quote }),
      })
      const key = record.newKey ?? entryUsageKey(record.target, record.text)
      if (key !== '') ledger.entries[key] = { at, verdict: record.verdict, sessionId: record.sessionId, target: record.target }
    }
    const history = [...ledger.history, ...added].sort((a, b) => a.at - b.at).slice(-VERIFY_HISTORY_KEEP)
    return writeAll({ entries: trimEntries(ledger.entries), history })
  })
  return locked.ok ? locked.value : false
}

/** 一条候选的内部排序键：先分组，再组内口径，最后按指纹定序。 */
interface CandidateRanking {
  candidate: DreamCandidateView
  /** 分组：`demote` 0 < `stale` 1 < `dead-weight` 2 < `fresh` 3。 */
  group: number
  /** 组内排序值（越小越靠前，已按各组的升降序折成正向）。 */
  order: number
}

/**
 * 算这一轮的核对候选（纯函数，不碰盘）。
 *
 * 分类（每个条目只归一类，判定顺序即优先级；2026-11 复审 R1 修正 + M4 加降级档）：
 *   - `demote`（M4，最优先）：这一格 `used / limit × 100 >= demoteAtPercent`（且降级没关）、
 *     正文不少于 {@link DEMOTE_MIN_CHARS} 字、这条本身还不是指针。额度紧张时先降最长的。
 *   - `dead-weight`：注入满 {@link VERIFY_DEAD_WEIGHT_MIN_TURNS} 轮、一次没被引用过
 *     （`count === 0`）。必须排在 stale 前：真实 `.usage.json` 里只要被注入过一条，
 *     就是 `{count:0,last:0,injected:N}`——`last=0` 不代表「刚写过」。
 *   - `stale`：从没被引用过（`count = 0`），且 `lastRef` 距今超过 `pruneAfterDays` 天。
 *     `lastRef = count > 0 ? (usage.last ?? 0) : (origin.at ?? 0)`：没被引用过时
 *     用「写入时刻」当最后引用时刻；连出处都没有就按 0（直接算陈旧）。
 *   - `fresh`：有出处台账，且写入不到 {@link VERIFY_FRESH_MS}（24 小时）——这条不看 count，
 *     「新写进来待核对」与有没有被引用过无关。
 *
 * 排除：台账里冷却期（默认 {@link VERIFY_COOLDOWN_MS}，7 天）内核对过的条目。
 * 排序：组间 `demote` → `stale` → `dead-weight` → `fresh`（输出顺序：降级最优先，
 * 其余维持 M3 口径）：`demote` 按正文字符数降序 → `stale` 按 `lastRef` 升序 →
 * `dead-weight` 按注入轮数降序 → `fresh` 按写入时刻降序，同值按 key 升序；
 * 取前 `max`（默认 {@link VERIFY_CANDIDATES_MAX}）条。
 *
 * 降级同样吃冷却期：同一格额度一直紧，不拦的话模型会每轮对着同一条反复试。
 */
export function verifyCandidates(input: {
  /** 当前三格现状。 */
  cells: readonly MemoryCell[]
  /** `.usage.json`。 */
  usage: MemoryUsage
  /** `.origin.json`。 */
  origins: OriginLedger
  /** `.verify.json`。 */
  verified: VerifyLedger
  /** 与 prune 同一口径：多久没被引用算陈旧（天）。 */
  pruneAfterDays: number
  /** 降级线（百分比）：一格用到这么多才给 `demote` 候选；0 = 关掉降级。 */
  demoteAtPercent: number
  /** 现在时刻（毫秒）。 */
  now: number
  /** 冷却期（毫秒），缺省 7 天。 */
  cooldownMs?: number
  /** 最多给几条，缺省 5。 */
  max?: number
}): DreamCandidateView[] {
  const cooldownMs = Math.max(0, input.cooldownMs ?? VERIFY_COOLDOWN_MS)
  const max = Math.max(0, Math.floor(input.max ?? VERIFY_CANDIDATES_MAX))
  if (max === 0) return []
  const staleBefore = Math.max(0, input.pruneAfterDays) * DAY_MS
  const demoteAtPercent = Number.isFinite(input.demoteAtPercent) ? Math.max(0, input.demoteAtPercent) : 0

  const ranking: CandidateRanking[] = []
  for (const cell of input.cells) {
    const fullEnough = demoteAtPercent > 0 && cell.limit > 0 && (cell.used / cell.limit) * 100 >= demoteAtPercent
    for (const entry of cell.entries) {
      const key = entryUsageKey(cell.target, entry)
      const usage = input.usage[key]
      const origin = input.origins[key]
      const count = usage?.count ?? 0
      const injected = usage?.injected ?? 0
      // 没被引用过时 `usage.last` 恒为 0（`bumpInjected` 的形状），「最后动过」只能用写入时刻。
      const lastRef = count > 0 ? (usage?.last ?? 0) : (origin?.at ?? 0)
      const body = entryText(entry)

      let reason: DreamCandidateView['reason'] | null = null
      let group = 0
      let order = 0
      if (fullEnough && body.length >= DEMOTE_MIN_CHARS && parsePointer(body) === null) {
        // M4：额度紧时先降最长的（正文越长，降级省下的额度越多）。
        reason = 'demote'
        group = 0
        order = -body.length
      } else if (injected >= VERIFY_DEAD_WEIGHT_MIN_TURNS && count === 0) {
        // R1：dead-weight 必须先判。否则 count=0 ⇒ last=0 ⇒ 现在减 0 恒大于任何陈旧阈值，
        // 所有没被引用过的条目都会先命中 stale，死重永远出不来。
        reason = 'dead-weight'
        group = 2
        order = -injected
      } else if (count === 0 && input.now - lastRef >= staleBefore) {
        reason = 'stale'
        group = 1
        order = lastRef
      } else if (origin !== undefined && input.now - origin.at < VERIFY_FRESH_MS) {
        reason = 'fresh'
        group = 3
        order = -origin.at
      }
      if (reason === null) continue

      // 冷却期内核对过的，这一轮不再给：反复核对同一条既烧模型也可能把稳定的条目改坏。
      // 降级也一样——同一格额度一直紧，模型会每轮对着同一条反复试。
      const verified = input.verified.entries[key]
      if (verified !== undefined && input.now - verified.at < cooldownMs) continue

      ranking.push({
        group,
        order,
        candidate: {
          key,
          target: cell.target,
          type: entryType(entry),
          text: body,
          reason,
          ...(origin === undefined ? {} : { origin: { file: origin.file, sessionId: origin.sessionId, at: origin.at } }),
        },
      })
    }
  }

  ranking.sort((a, b) => a.group - b.group || a.order - b.order || a.candidate.key.localeCompare(b.candidate.key))
  return ranking.slice(0, max).map((row) => row.candidate)
}
