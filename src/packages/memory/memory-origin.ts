/**
 * 出处台账：`~/.dsc/memory/.origin.json`，全局一份。
 *
 * 记的是「这条记忆是谁、在哪条会话、什么时刻写进来的」：核对候选（`memory-verify.ts`）
 * 靠它判断一条是不是「新写进来、还没人核对过」，评估与排查也靠它回答「这条是谁记的」。
 *
 * 为什么键里带 `target`：三格条目共用一份台账，键复用 `entryUsageKey`（`格子 + 正文`
 * 的 sha1 前 16 位，与 `.usage.json` 同一把尺子），不同格子的同正文条目不会撞。
 *
 * 文件形状（与详细设计 §5.2 一致）：
 *
 * ```json
 * { "version": 1,
 *   "entries": { "<entryUsageKey>": { "target": "workspace", "text": "……",
 *     "source": "agent", "sessionId": "…", "file": "…", "at": 1730000000000 } } }
 * ```
 *
 * 三条硬约束：
 *   - 写盘走「同目录临时文件 + rename」的原子写法（照 `memory-pending.ts` 的 `writeAll`）；
 *   - 写失败只返回 `false`，绝不抛、绝不回滚已经成功的记忆写入——台账是审计面，
 *     不能反过来卡住记忆本身；
 *   - 读一律「读不到当空表」：文件不存在、半截 JSON、字段坏，都不抛。
 *
 * 跨进程（M5 审计 E2）：写路径整段读改写放在 `.origin.json` 的文件锁里（见
 * `memory-lock.ts`）；锁粒度是单文件，拿不到锁返回 `false`，不覆盖别人的台账。
 *
 * @module dsc/plugins/memory/memory-origin
 */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { MemoryTarget, WriteOrigin } from '@pneuma/runtime/contract.js'
import { MEMORY_TARGETS, memoryRoot } from './memory.js'
import { withFileLock } from './memory-lock.js'

/** 一条出处记录（落盘形状；`text` 是去类型前缀后的正文，便于人看）。 */
export interface OriginRecord {
  target: MemoryTarget
  text: string
  source: 'dream' | 'agent' | 'user'
  sessionId: string
  file: string
  at: number
}

/** 出处台账：条目指纹 → 出处。 */
export type OriginLedger = Record<string, OriginRecord>

/** 台账最多留多少条：超了按 `at` 留最新的一批，防止无限长。 */
export const ORIGIN_MAX_RECORDS = 500

/** 台账文件路径（与三格记忆同一个目录）。 */
export function originFile(): string {
  return join(memoryRoot(), '.origin.json')
}

/**
 * 读进来的一行够不够当一条出处：关键字段缺一个就丢掉（照 pending 的 `isPendingItem`）。
 *
 * `file` 是**容错**的（M3 复审 R3）：老调用方 / 探针可能没传 `sessionPath`，写出来的
 * 记录缺 `file`；这种记录仍然是有用的出处（至少知道谁、什么时候写的），读成空串而不是
 * 整条丢弃——丢掉会让这些条目在下一次读时全变成「无台账」。
 */
function isOriginRecord(value: unknown): boolean {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const row = value as Record<string, unknown>
  return (
    MEMORY_TARGETS.includes(row.target as MemoryTarget) &&
    typeof row.text === 'string' &&
    (row.source === 'dream' || row.source === 'agent' || row.source === 'user') &&
    typeof row.sessionId === 'string' &&
    (row.file === undefined || typeof row.file === 'string') &&
    typeof row.at === 'number' &&
    Number.isFinite(row.at)
  )
}

/** 原文（未裁剪）：文件不存在 / 坏掉 / 形状不对都返回空表。 */
function readRaw(): OriginLedger {
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(originFile(), 'utf8')) as unknown
  } catch {
    return {}
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const entries = (raw as Record<string, unknown>)['entries']
  if (entries === null || typeof entries !== 'object' || Array.isArray(entries)) return {}
  const out: OriginLedger = {}
  for (const [key, value] of Object.entries(entries as Record<string, unknown>)) {
    if (key === '' || !isOriginRecord(value)) continue
    const row = value as Record<string, unknown>
    out[key] = {
      target: row.target as MemoryTarget,
      text: row.text as string,
      source: row.source as OriginRecord['source'],
      sessionId: row.sessionId as string,
      file: typeof row.file === 'string' ? row.file : '',
      at: row.at as number,
    }
  }
  return out
}

/** 超上限时按 `at` 留最新的那批（`at` 相同按 key 稳定排序，免得每次裁剪顺序乱跳）。 */
function trim(ledger: OriginLedger): OriginLedger {
  const keys = Object.keys(ledger)
  if (keys.length <= ORIGIN_MAX_RECORDS) return ledger
  const kept = keys
    .sort((a, b) => (ledger[b] as OriginRecord).at - (ledger[a] as OriginRecord).at || a.localeCompare(b))
    .slice(0, ORIGIN_MAX_RECORDS)
  const out: OriginLedger = {}
  for (const key of kept) out[key] = ledger[key] as OriginRecord
  return out
}

/** 原子写回整份台账：先写同目录临时文件再 rename；写失败返回 false（不抛）。 */
function writeAll(ledger: OriginLedger): boolean {
  const target = originFile()
  let tmp: string | null = null
  try {
    mkdirSync(dirname(target), { recursive: true })
    // 为什么走临时文件 + rename：写到一半被强杀会留半截 JSON，读侧按空表处理，
    // 等于整份出处台账凭空消失；同目录 rename 是原子的，要么旧的要么新的。
    tmp = `${target}.tmp-${String(process.pid)}-${String(Date.now())}`
    writeFileSync(tmp, `${JSON.stringify({ version: 1, entries: ledger }, null, 2)}\n`, 'utf8')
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

/** 读出处台账（坏了当空表，绝不因此挡住记忆本身）。 */
export function readOrigins(): OriginLedger {
  return trim(readRaw())
}

/**
 * 记一批出处：每条给一个中心记录（`at` 取 `origin.at`，没有就取现在）。
 *
 * 同一 key 再记一次就是覆盖（最后写的那次为准）。写失败返回 `false`，调用方不许
 * 因此回滚或谎报记忆写入失败。
 *
 * 跨进程（M5 审计 E2）：整段「读出全部 → 合并 → 写回」放在 `.origin.json` 的文件锁里。
 * 拿不到锁就返回 `false`（如实失败，不覆盖别人的台账）——出处是审计面，丢一条不该
 * 反过来卡住记忆写入。
 *
 * @param entries - 要记的条目（key 与 target/text 已经按落盘形状算好）。
 * @param origin - 谁写的、哪条会话、什么时刻。
 */
export function recordOrigins(entries: readonly { key: string; target: MemoryTarget; text: string }[], origin: WriteOrigin): boolean {
  if (entries.length === 0) return true
  const at = Number.isFinite(origin.at) ? origin.at : Date.now()
  const locked = withFileLock(originFile(), () => {
    const ledger = readRaw()
    for (const entry of entries) {
      if (entry.key === '') continue
      ledger[entry.key] = {
        target: entry.target,
        text: entry.text,
        source: origin.source,
        sessionId: origin.sessionId,
        file: origin.file,
        at,
      }
    }
    return writeAll(trim(ledger))
  })
  return locked.ok ? locked.value : false
}

/**
 * 删掉这些 key 的出处（条目已经不在盘上了，台账跟着删，防无限长）。没有要删的返回 true。
 *
 * 跨进程锁口径同 {@link recordOrigins}：拿不到锁返回 `false`，不静默写。
 */
export function dropOrigins(keys: readonly string[]): boolean {
  if (keys.length === 0) return true
  const locked = withFileLock(originFile(), () => {
    const ledger = readRaw()
    let changed = false
    for (const key of keys) {
      if (ledger[key] === undefined) continue
      delete ledger[key]
      changed = true
    }
    if (!changed) return true
    return writeAll(ledger)
  })
  return locked.ok ? locked.value : false
}
