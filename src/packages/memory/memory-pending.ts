/**
 * 待沉淀队列：`~/.dsc/memory/workspaces/<workspaceKey>/.pending.json`。
 *
 * 为什么要有这个文件：M2 起主回合不再什么事实都直写（详见 `index.ts` 工具入口的
 * 策略闸），没直写的 `add` / `replace` 原文排进这里，等后台做梦时一条条落盘。
 * 换句话说，队列是「模型这一回合想记、但按降频规则不该当场记」的暂存区。
 *
 * 为什么按工作区各一份：`workspace` 这一格的落点就是按 cwd 分的，队列跟着它走，
 * `global` / `user` 的条目也进当前工作区的队列（入队时带着 target，做梦时按 target 落）。
 *
 * 文件形状（与详细设计 §5.1 一致）：
 *
 * ```json
 * { "version": 1, "items": [ { "id": "p…", "at": 0, "target": "workspace",
 *   "type": "fact", "content": "…", "sessionId": "…", "reason": "write-policy" } ] }
 * ```
 *
 * 三条硬约束（模式与 `dreams.ts` 同一套「读坏了当空」的口径）：
 *   - 总条数 ≤ {@link PENDING_MAX_ITEMS}，超了淘汰最老的（`at` 最小）；
 *   - 超过 {@link PENDING_MAX_AGE_MS}（30 天）的条目在读时剔除；
 *   - 同一 `content` 去重，保留最新那条。
 *
 * 跨进程（M5 审计 E2）：写路径整段（读出全部 → 合并 → 整份写回）在 `.pending.json`
 * 的文件锁里跑（见 `memory-lock.ts`）；锁粒度是单文件，拿不到锁返回 `ok:false`，
 * 调用方必须按「没记下」回话，绝不静默覆盖别的进程刚排进来的条目。
 *
 * 为什么读时剔除而不是写时清：读的人是做梦器与工具入口，它们只关心「现在还值得落盘的」；
 * 写路径（入队）本来就会把整份列表重写一遍，过期与重复顺手就落掉了。
 *
 * 读一律「读不到当空队列」：文件不存在、半截 JSON、字段被外面改坏都不抛——队列是暂存区，
 * 它坏掉最多丢几条待沉淀的事实，不该让主回合的记忆工具跟着失败。
 *
 * @module dsc/plugins/memory/memory-pending
 */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { MemoryTarget, MemoryType, PendingItem } from '@pneuma/runtime/contract.js'
import { MEMORY_TARGETS, MEMORY_TYPES, memoryRoot, workspaceKey } from './memory.js'
import { withFileLock } from './memory-lock.js'

/** 队列上限：再多只是让做梦那一轮读不完，还会把最老的事实挤掉。 */
export const PENDING_MAX_ITEMS = 200

/** 条目保留时长：30 天还没做梦消化掉的，多半已经过时了。 */
export const PENDING_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000

/** 队列文件路径（与 `MEMORY.md` 同一个工作区目录）。 */
export function pendingFile(cwd: string): string {
  return join(memoryRoot(), 'workspaces', workspaceKey(cwd), '.pending.json')
}

/** 读进来的这一行够不够当一条队列项：缺 id / 时间 / 正文 / 合法格子的，一律丢掉。 */
function isPendingItem(value: unknown): value is PendingItem {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const row = value as Record<string, unknown>
  return (
    typeof row.id === 'string' &&
    row.id !== '' &&
    typeof row.at === 'number' &&
    Number.isFinite(row.at) &&
    typeof row.content === 'string' &&
    row.content.trim() !== '' &&
    MEMORY_TARGETS.includes(row.target as MemoryTarget) &&
    MEMORY_TYPES.includes(row.type as MemoryType) &&
    row.reason === 'write-policy' &&
    (row.sessionId === undefined || typeof row.sessionId === 'string')
  )
}

/** 原文（未整理）：文件不存在 / 坏掉 / 形状不对都返回空数组。 */
function readRaw(cwd: string): PendingItem[] {
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(pendingFile(cwd), 'utf8')) as unknown
  } catch {
    return []
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return []
  const items = (raw as Record<string, unknown>)['items']
  if (!Array.isArray(items)) return []
  return items.filter(isPendingItem)
}

/** 一条正文的去重键：去首尾空白，内部连续空白折成一个空格（与做梦边界的比对口径一致）。 */
function contentKey(content: string): string {
  return content.trim().replace(/\s+/gu, ' ')
}

/**
 * 整理一份列表：剔除过期 → 按时间新的在前 → 同正文去重（留最新）→ 截到上限。
 *
 * @param now - 判定过期的基准时刻（测试可以传假时钟）。
 */
export function normalizePending(items: readonly PendingItem[], now: number = Date.now()): PendingItem[] {
  const fresh = items
    .filter((item) => item.at >= now - PENDING_MAX_AGE_MS)
    .sort((a, b) => b.at - a.at)
  const seen = new Set<string>()
  const unique: PendingItem[] = []
  for (const item of fresh) {
    const key = contentKey(item.content)
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(item)
    if (unique.length >= PENDING_MAX_ITEMS) break
  }
  return unique
}

/** 原子写回整份队列：先写同目录临时文件再 rename；写失败吞掉（队列坏掉不该挡住记忆写入）。 */
function writeAll(cwd: string, items: readonly PendingItem[]): boolean {
  const target = pendingFile(cwd)
  let tmp: string | null = null
  try {
    mkdirSync(dirname(target), { recursive: true })
    // 为什么走临时文件 + rename：写到一半被强杀会留半截 JSON，读侧按空队列处理，
    // 那等于整队待沉淀事实凭空消失；同目录 rename 是原子的，要么旧的要么新的。
    tmp = `${target}.tmp-${String(process.pid)}-${String(Date.now())}`
    writeFileSync(tmp, `${JSON.stringify({ version: 1, items }, null, 2)}\n`, 'utf8')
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
        // 删不掉就留着：只是一份临时垃圾，不影响队列读取
      }
    }
  }
}

/** 读队列全部条目（新的在前）；过期与重复的已经剔掉。 */
export function readPendingAll(cwd: string): PendingItem[] {
  return normalizePending(readRaw(cwd))
}

/** 读队列前 `limit` 条（新的在前）；不传 limit 等于 {@link readPendingAll}。 */
export function readPending(cwd: string, limit?: number): PendingItem[] {
  const all = readPendingAll(cwd)
  return limit === undefined ? all : all.slice(0, Math.max(0, limit))
}

/** 一次队列写操作的结果：`ok=false` 表示这次没写进盘（调用方必须按「没记下」回话）。 */
export interface PendingWriteResult {
  /** 写盘成功没有。读侧永远不抛，写侧失败也不会抛，只把结果交回去。 */
  ok: boolean
  /** 写完之后队列里**实际**有多少条（失败时是写之前的条数）。 */
  total: number
}

/**
 * 入队一批条目，返回写盘结果与写完后队列的总条数。
 *
 * 同正文的旧条目会被新的替换（`content` 去重）；超过上限从最老的开始丢。
 *
 * 跨进程（M5 审计 E2）：队列是「读出全部 → 合并 → 整份写回」，两个宿主同时入队会互相
 * 覆盖（回执说已排队、其实没了）。整段读改写放在队列文件锁里；拿不到锁返回 `ok:false`，
 * 调用方按「没记下」回话。
 */
export function appendPending(cwd: string, items: readonly PendingItem[]): PendingWriteResult {
  const locked = withFileLock(pendingFile(cwd), () => {
    const now = Date.now()
    const existing = normalizePending(readRaw(cwd), now)
    const merged = normalizePending([...items, ...existing], now)
    const ok = writeAll(cwd, merged)
    return { ok, total: ok ? merged.length : existing.length }
  })
  if (!locked.ok) return { ok: false, total: readPendingAll(cwd).length }
  return locked.value
}

/**
 * 删掉队列里这些 id 的条目，返回写盘结果与剩余条数。
 *
 * 做梦轮把一条事实真的写进记忆之后调它；没被消化的条目不会被删（留给下一轮）。
 * 删不掉只影响「下一轮可能重复写一次」，危害比入队失败小，口径仍与
 * {@link appendPending} 一致，调用方可以自己决定要不要当失败处理。
 * 跨进程锁口径同 {@link appendPending}。
 */
export function removePending(cwd: string, ids: readonly string[]): PendingWriteResult {
  const existingCount = readPendingAll(cwd).length
  if (ids.length === 0) return { ok: true, total: existingCount }
  const locked = withFileLock(pendingFile(cwd), () => {
    const existing = readPendingAll(cwd)
    const drop = new Set(ids)
    const remaining = existing.filter((item) => !drop.has(item.id))
    const ok = writeAll(cwd, remaining)
    return { ok, total: ok ? remaining.length : existing.length }
  })
  if (!locked.ok) return { ok: false, total: existingCount }
  return locked.value
}

/** 队列现在有多少条（过期与重复的已剔掉）。 */
export function pendingSize(cwd: string): number {
  return readPendingAll(cwd).length
}
