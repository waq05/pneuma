/**
 * 富历史条目模型（Composer 历史搜索 / 会话内历史用，纯函数，不碰 React / ink）。
 *
 * 与 `history-store` 的 `string[]` 双向兼容：
 * - `createRichHistory(initial)` 接受 `string[]` 或富条目，字符串条目 `ts = 0`；
 * - `historyTexts(entries)` 回出纯文本数组，可直接喂给旧持久层或 `history-search`；
 * - 顺序沿用 history-store 口径：**新的在前**。
 *
 * 去重作用域：同一 `sessionKey`（无 sessionKey 属于全局作用域）内同文本只保留最新
 * 一条并置顶；不同会话的同文本各自保留。容量默认 200（与 history-store 一致）。
 * 附件元数据（图片 / 文件）只随条目搬运，不参与文本搜索，也不会被展开成字符串。
 *
 * `historySearchRows` 直接复用 `history-search.searchMatches` 的匹配口径（不区分大小写
 * 的子串匹配、按原文 UTF-16 返回全部高亮区间），结果按最近优先、同文本去重。
 *
 * @module dsc-tui/app/rich-history
 */
import { searchMatches, type HighlightRange } from './history-search.js'

/** 富历史容量上限（与 history-store 的 200 条对齐）。 */
export const RICH_HISTORY_LIMIT = 200

/** 随消息提交的图片 / 文件元数据（保留调用方给的附加字段，不丢信息）。 */
export interface RichHistoryAttachment {
  /** 附件类别（图片 / 文件 / 视频等；调用方自定义字符串也允许）。 */
  readonly kind?: string
  readonly id?: number
  readonly name?: string
  readonly path?: string
  readonly mime?: string
  readonly bytes?: number
  readonly url?: string
  readonly width?: number
  readonly height?: number
  readonly [extra: string]: unknown
}

/** 一条富历史记录：文本 + 时间 + 可选附件 / 会话 / 来源元数据。 */
export interface RichHistoryEntry {
  /** 提交时的文本（原样保留；搜索、去重、历史回填都只认它）。 */
  readonly text: string
  /** 记录时间（毫秒时间戳；由旧 `string[]` 初始化来的历史为 0）。 */
  readonly ts: number
  /** 随消息提交的图片 / 文件元数据（可选）。 */
  readonly attachments?: readonly RichHistoryAttachment[]
  /** 所属会话键；缺省表示全局历史（旧持久层条目）。 */
  readonly sessionKey?: string
  /** 来源标签（调用方自定义，例如 composer / recalled / external-editor）。 */
  readonly source?: string
}

/** 写入 / 初始化富历史的输入：字符串按纯文本处理，对象可省略 ts。 */
export interface RichHistoryDraft {
  readonly text: string
  readonly ts?: number
  readonly attachments?: readonly RichHistoryAttachment[]
  readonly sessionKey?: string
  readonly source?: string
}

export type RichHistorySeed = string | RichHistoryDraft

/** 更新条目时可改的字段（全部可选）。 */
export type RichHistoryPatch = Partial<RichHistoryDraft>

export interface RichHistoryOptions {
  /** 容量上限，默认 200；<= 0 表示不保留条目。 */
  readonly limit?: number
  /** 新条目缺 ts 时的时间源（默认 Date.now；测试可注入固定时钟）。 */
  readonly now?: () => number
  /** 新条目缺 sessionKey 时的默认会话键。 */
  readonly sessionKey?: string
  /** 新条目缺 source 时的默认来源标签。 */
  readonly source?: string
}

/** 历史搜索的一行：命中条目 + 原始下标 + 高亮区间。 */
export interface RichHistorySearchRow {
  /** 命中条目在输入 entries 里的原始下标（去重后保留的是最近一条）。 */
  readonly index: number
  /** 命中的富条目（附件 / 会话 / 来源元数据原样保留）。 */
  readonly entry: RichHistoryEntry
  /** 条目文本（同 entry.text）。 */
  readonly text: string
  /** 全部命中区间（UTF-16 半开区间，原文坐标；空查询为空数组）。 */
  readonly ranges: readonly HighlightRange[]
}

function normalizeLimit(limit: number | undefined): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit)) return RICH_HISTORY_LIMIT
  return Math.max(0, Math.floor(limit))
}

function normalizeOptionalString(value: string | undefined): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

function normalizeTimestamp(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function copyAttachments(
  attachments: readonly RichHistoryAttachment[] | undefined,
): readonly RichHistoryAttachment[] | undefined {
  if (!Array.isArray(attachments)) return undefined
  return [...attachments]
}

/** 把输入 seed 规整成条目；文本为空 / 纯空白返回 null（调用方忽略该输入）。 */
function toEntry(
  seed: RichHistorySeed,
  options: RichHistoryOptions,
  tsFallback: number,
): RichHistoryEntry | null {
  if (typeof seed !== 'string' && (typeof seed !== 'object' || seed === null)) return null
  const draft: RichHistoryDraft = typeof seed === 'string' ? { text: seed } : seed
  const text = typeof draft.text === 'string' ? draft.text : ''
  if (text.trim() === '') return null
  const ts = normalizeTimestamp(draft.ts, tsFallback)
  const attachments = copyAttachments(draft.attachments)
  const sessionKey = normalizeOptionalString(draft.sessionKey) ?? normalizeOptionalString(options.sessionKey)
  const source = normalizeOptionalString(draft.source) ?? normalizeOptionalString(options.source)
  return {
    text,
    ts,
    ...(attachments === undefined ? {} : { attachments }),
    ...(sessionKey === undefined ? {} : { sessionKey }),
    ...(source === undefined ? {} : { source }),
  }
}

/** 去重范围键：同一会话（或全局）内同文本视为重复；不同会话各自独立。 */
function scopeKey(entry: Pick<RichHistoryEntry, 'text' | 'sessionKey'>): string {
  return JSON.stringify([entry.sessionKey ?? '', entry.text])
}

/**
 * 初始化富历史：接受 `string[]`（兼容 history-store）或富条目数组，顺序原样保留
 * （新的在前）。空 / 纯空白文本跳过，同作用域重复文本保留首次出现，超出 `limit` 截断。
 */
export function createRichHistory(
  initial: readonly RichHistorySeed[] = [],
  options: RichHistoryOptions = {},
): RichHistoryEntry[] {
  const limit = normalizeLimit(options.limit)
  const entries: RichHistoryEntry[] = []
  if (limit === 0 || !Array.isArray(initial)) return entries
  const seen = new Set<string>()
  for (const seed of initial) {
    const entry = toEntry(seed, options, 0)
    if (entry === null) continue
    const key = scopeKey(entry)
    if (seen.has(key)) continue
    seen.add(key)
    entries.push(entry)
    if (entries.length >= limit) break
  }
  return entries
}

/**
 * 记录一条新历史：置顶（新的在前），同作用域同文本先移除旧条目再插入（去重），
 * 超出容量丢最旧的。纯空白文本不改历史。
 *
 * `entry` 可为纯字符串或富条目；字符串与缺 ts 的富条目用 `now()`（默认 Date.now）。
 * 附件元数据原样保留（数组做一次浅拷贝，防调用方后续 push 影响历史）。
 */
export function recordRichEntry(
  existing: readonly RichHistoryEntry[],
  entry: RichHistorySeed,
  options: RichHistoryOptions = {},
): RichHistoryEntry[] {
  const limit = normalizeLimit(options.limit)
  if (!Array.isArray(existing)) return []
  const now = options.now ?? Date.now
  const next = toEntry(entry, options, now())
  if (next === null) return [...existing]
  if (limit === 0) return []
  const nextScope = scopeKey(next)
  const kept = existing.filter((item) => scopeKey(item) !== nextScope)
  return [next, ...kept].slice(0, limit)
}

/**
 * 转回 `history-store` 的纯文本数组（新的在前）；也接受已经混合了字符串的数组。
 */
export function historyTexts(entries: readonly (RichHistoryEntry | string)[]): string[] {
  return entries.map((entry) => (typeof entry === 'string' ? entry : entry.text))
}

/**
 * 按会话过滤条目（保持原有顺序，返回浅拷贝）。
 *
 * - 给非空 `sessionKey`：只返回该会话的条目（严格等于 `entry.sessionKey`）；
 * - 省略 / 空串：返回全部条目的全局视图。
 */
export function entriesForSession(
  entries: readonly RichHistoryEntry[],
  sessionKey?: string,
): RichHistoryEntry[] {
  if (sessionKey === undefined || sessionKey === '') return [...entries]
  return entries.filter((entry) => entry.sessionKey === sessionKey)
}

function findEntryIndex(
  entries: readonly RichHistoryEntry[],
  matcher: number | string | ((entry: RichHistoryEntry, index: number) => boolean),
): number {
  if (typeof matcher === 'number') {
    if (!Number.isFinite(matcher)) return -1
    const index = Math.trunc(matcher)
    return index >= 0 && index < entries.length ? index : -1
  }
  if (typeof matcher === 'string') {
    return entries.findIndex((entry) => entry.text === matcher)
  }
  return entries.findIndex((entry, index) => matcher(entry, index))
}

function applyPatch(entry: RichHistoryEntry, patch: RichHistoryPatch): RichHistoryEntry {
  const text = typeof patch.text === 'string' ? patch.text : entry.text
  const ts = normalizeTimestamp(patch.ts, entry.ts)
  const hasAttachments = Object.prototype.hasOwnProperty.call(patch, 'attachments')
  const attachments = hasAttachments ? copyAttachments(patch.attachments) : entry.attachments
  const hasSessionKey = Object.prototype.hasOwnProperty.call(patch, 'sessionKey')
  const sessionKey = hasSessionKey
    ? normalizeOptionalString(patch.sessionKey)
    : entry.sessionKey
  const hasSource = Object.prototype.hasOwnProperty.call(patch, 'source')
  const source = hasSource ? normalizeOptionalString(patch.source) : entry.source
  return {
    text,
    ts,
    ...(attachments === undefined ? {} : { attachments }),
    ...(sessionKey === undefined ? {} : { sessionKey }),
    ...(source === undefined ? {} : { source }),
  }
}

/**
 * 更新一条历史条目（不重排、不去重，保持原下标）。
 *
 * `matcher` 可为原始下标（0 基）、条目文本（命中第一条）或判定函数；找不到返回原数组的
 * 浅拷贝。`patch` 里显式给 `attachments: undefined` / `sessionKey: undefined` 会移除该字段。
 */
export function updateEntry(
  entries: readonly RichHistoryEntry[],
  matcher: number | string | ((entry: RichHistoryEntry, index: number) => boolean),
  patch: RichHistoryPatch,
): RichHistoryEntry[] {
  if (!Array.isArray(entries)) return []
  const index = findEntryIndex(entries, matcher)
  if (index < 0) return [...entries]
  const current = entries[index]
  if (current === undefined) return [...entries]
  const next = entries.slice()
  next[index] = applyPatch(current, patch)
  return next
}

/**
 * 给 Ctrl+R 历史搜索用的匹配行：在 `entries` 上做不区分大小写的子串匹配，按最近优先
 * 输出（输入顺序，新的在前），重复文本只保留首次（最近）出现；每条带原始下标、富条目
 * 与原文 UTF-16 高亮区间。
 *
 * `sessionKey` 省略 / 空串时搜全部条目（全局视图）；给了则只搜该会话条目（下标仍指向
 * 输入 `entries` 的原位置）。匹配与高亮算法直接复用 `history-search.searchMatches`。
 */
export function historySearchRows(
  entries: readonly RichHistoryEntry[],
  query: string,
  sessionKey?: string,
): RichHistorySearchRow[] {
  if (!Array.isArray(entries)) return []
  const scoped: Array<{ entry: RichHistoryEntry; index: number }> = []
  entries.forEach((entry, index) => {
    if (sessionKey === undefined || sessionKey === '' || entry.sessionKey === sessionKey) {
      scoped.push({ entry, index })
    }
  })
  const matches = searchMatches(
    scoped.map((item) => item.entry.text),
    query,
  )
  return matches.map((match) => {
    const origin = scoped[match.index]
    if (origin === undefined) {
      return {
        index: match.index,
        entry: { text: match.text, ts: 0 },
        text: match.text,
        ranges: match.ranges,
      }
    }
    return {
      index: origin.index,
      entry: origin.entry,
      text: match.text,
      ranges: match.ranges,
    }
  })
}
