/**
 * 活动组聚合与回合详情折叠（纯模型，不碰 React / ink）。
 *
 * 对应 Codex 的 `history_cell/activity_group.rs` 与 `transcript_view/turn_details.rs`：
 * - `flattenWithGroups`：把相邻的 `tool` / `thinking` / `subagent` 条目扫成一个
 *   `ActivityGroup`，其它条目原样按顺序保留（非工具条目不会被并进组里，也不会被挪位）；
 * - `splitTurns`：按人类用户消息切回合（`steering` / `internal` 用户条目并进当前轮）；
 *   前导系统条目单独成 `leading` 轮，不凭空污染第一轮；
 * - `shouldCollapseTurn`：综合 `processFold`（compact / standard / detailed / verbose）、
 *   `collapseTiming`（completion / next-input）、`turnState`、已展开覆盖与 `collapsedAt`
 *   判断这一轮要不要收起；直播中的轮永远不折；
 * - `collapseTurnSummary`：组出一行的摘要（工具数、耗时、状态）；
 * - `foldTurnView`：按 `foldedReplies`（all / final）给出收起后真正可见 / 隐藏的条目——
 *   最终回答永远保留，过程正文（`text.process`）随过程一起收起。
 *
 * @module dsc-tui/app/activity-group
 */
import type {
  TranscriptEntry,
  TurnEndReason,
  UiCollapseTiming,
  UiFoldedReplies,
  UiProcessFold,
} from '@pneuma/runtime/contract.js'

export type ActivityEntry = Extract<TranscriptEntry, { kind: 'tool' | 'thinking' | 'subagent' }>

export type ActivityStatus = 'running' | 'done' | 'failed' | 'aborted'

export interface ActivityGroup {
  /** 稳定组 id（由组首条目 id 派生，重复时补后缀）。 */
  id: string
  kind: 'activity'
  /** 组内活动条目（按原顺序，只含 tool / thinking / subagent）。 */
  entries: TranscriptEntry[]
  /** 聚合状态：有在跑的 → running；否则有失败 → failed；有中断/拒绝 → aborted；否则 done。 */
  status: ActivityStatus
  /** 最早可用的开始时刻；所有条目都没时间戳时为 null。 */
  startedAt: number | null
  /** 最晚可用的结束时刻；组还在 running 或没时间戳时为 null。 */
  endedAt: number | null
}

export type TranscriptItem = TranscriptEntry | ActivityGroup

export interface GroupActivitiesOptions {
  /** 至少多少条连续活动才立组；缺省 1（单条活动也成组，由渲染层决定怎么画）。 */
  minGroupSize?: number
}

export function isActivityEntry(entry: TranscriptEntry): entry is ActivityEntry {
  return entry.kind === 'tool' || entry.kind === 'thinking' || entry.kind === 'subagent'
}

export function isActivityGroup(item: TranscriptItem): item is ActivityGroup {
  return item.kind === 'activity'
}

function finiteNumber(value: number | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** 单条活动的状态。思考行没有显式状态：负 id（直播尾）算 running，否则 done。 */
function entryStatus(entry: ActivityEntry): ActivityStatus {
  switch (entry.kind) {
    case 'tool':
      switch (entry.call.status) {
        case 'preparing':
        case 'running':
          return 'running'
        case 'failed':
          return 'failed'
        case 'aborted':
        case 'rejected':
          return 'aborted'
        default:
          return 'done'
      }
    case 'thinking':
      return entry.id < 0 ? 'running' : 'done'
    case 'subagent':
      switch (entry.sub.state) {
        case 'working':
          return 'running'
        case 'failed':
          return 'failed'
        case 'stopped':
          return 'aborted'
        default:
          return 'done'
      }
  }
}

/** 一条条目的起止时刻（没有就 null）。工具/思考优先用各自的起始 + 耗时字段。 */
function entryTimeRange(entry: TranscriptEntry): { start: number | null; end: number | null } {
  const ts = finiteNumber(entry.ts)
  if (entry.kind === 'tool') {
    const startedAt = finiteNumber(entry.call.startedAt)
    const duration = finiteNumber(entry.call.durationMs)
    const start = startedAt ?? ts
    let end = ts
    if (start !== null && duration !== null) {
      const computed = start + duration
      end = end === null ? computed : Math.max(end, computed)
    }
    return { start, end }
  }
  if (entry.kind === 'thinking') {
    const duration = finiteNumber(entry.durationMs)
    const end = ts
    const start = end !== null && duration !== null ? end - duration : end
    return { start, end }
  }
  if (entry.kind === 'subagent') {
    const start = finiteNumber(entry.sub.startedAt) ?? ts
    const end = finiteNumber(entry.sub.finishedAt) ?? ts
    return { start, end }
  }
  return { start: ts, end: ts }
}

/** 一组条目的时间范围：最早开始、最晚结束。 */
function rangeOfEntries(entries: readonly TranscriptEntry[]): {
  start: number | null
  end: number | null
} {
  let start: number | null = null
  let end: number | null = null
  for (const entry of entries) {
    const range = entryTimeRange(entry)
    if (range.start !== null && (start === null || range.start < start)) start = range.start
    if (range.end !== null && (end === null || range.end > end)) end = range.end
  }
  return { start, end }
}

/** 把一组相邻活动聚合成一个 ActivityGroup。 */
function buildActivityGroup(members: ActivityEntry[], usedIds: Set<string>): ActivityGroup {
  const first = members[0]!
  const base = `activity-${String(first.id)}`
  let id = base
  let suffix = 2
  while (usedIds.has(id)) {
    id = `${base}-${suffix}`
    suffix += 1
  }
  usedIds.add(id)

  let status: ActivityStatus = 'done'
  let hasFailed = false
  let hasAborted = false
  let hasRunning = false
  for (const entry of members) {
    const next = entryStatus(entry)
    if (next === 'running') hasRunning = true
    else if (next === 'failed') hasFailed = true
    else if (next === 'aborted') hasAborted = true
  }
  if (hasRunning) status = 'running'
  else if (hasFailed) status = 'failed'
  else if (hasAborted) status = 'aborted'

  const { start, end } = rangeOfEntries(members)
  return {
    id,
    kind: 'activity',
    entries: [...members],
    status,
    startedAt: start,
    endedAt: status === 'running' ? null : end,
  }
}

/**
 * 扫描条目表，把相邻的 tool / thinking / subagent 聚合为 ActivityGroup。
 *
 * 返回的是可直接渲染的平铺列表：非活动条目原样保留在原来的位置，活动组占据其成员
 * 原本所在的连续区间——顺序与非工具条目都不会被破坏。连续活动条数少于
 * `minGroupSize`（缺省 1）时逐条原样输出。
 */
export function flattenWithGroups(
  entries: readonly TranscriptEntry[],
  options: GroupActivitiesOptions = {},
): TranscriptItem[] {
  const requested = finiteNumber(options.minGroupSize)
  const minGroupSize = requested === null ? 1 : Math.max(1, Math.floor(requested))
  const out: TranscriptItem[] = []
  const usedIds = new Set<string>()
  let index = 0
  while (index < entries.length) {
    const entry = entries[index]!
    if (!isActivityEntry(entry)) {
      out.push(entry)
      index += 1
      continue
    }
    const members: ActivityEntry[] = []
    while (index < entries.length) {
      const candidate = entries[index]!
      if (!isActivityEntry(candidate)) break
      members.push(candidate)
      index += 1
    }
    if (members.length < minGroupSize) out.push(...members)
    else out.push(buildActivityGroup(members, usedIds))
  }
  return out
}

/** `flattenWithGroups` 的同义导出名（按「分组」语义读更顺的调用方用）。 */
export const groupActivities = flattenWithGroups

/** 把「条目 / 活动组」平铺列表还原成原始条目序列（`flattenWithGroups` 的逆操作）。 */
export function flattenActivityGroups(items: readonly TranscriptItem[]): TranscriptEntry[] {
  const out: TranscriptEntry[] = []
  for (const item of items) {
    if (isActivityGroup(item)) out.push(...item.entries)
    else out.push(item)
  }
  return out
}

// ── 回合切分 ────────────────────────────────────────────────────────────────

export interface Turn {
  /** 轮次序号（0 基，含 leading 轮时也在内）。 */
  index: number
  startIndex: number
  endIndex: number
  entries: TranscriptEntry[]
  /** 开启这一轮的人类用户消息（leading 轮没有）。 */
  user?: Extract<TranscriptEntry, { kind: 'user' }>
  /** 第一条人类用户消息之前的系统 / 通知条目。 */
  leading: boolean
  /** 含直播条目（负 id），整轮还没定稿。 */
  live: boolean
  /** 轮尾标记给的结束原因（只留最后一条 turn-end）。 */
  endReason?: TurnEndReason
  /** 是不是最后/最新一轮（由 splitTurns 标；手工构造可自行赋值）。 */
  latest: boolean
  /** 最终回答：最后一条非过程 `text` 条目（`process !== true`）。 */
  finalReply?: Extract<TranscriptEntry, { kind: 'text' }>
  /** 用户手动展开覆盖（缺省不存在）。 */
  expanded?: boolean
}

function isHumanUser(entry: TranscriptEntry): entry is Extract<TranscriptEntry, { kind: 'user' }> {
  return entry.kind === 'user' && entry.steering !== true && entry.internal !== true
}

function finalReplyOf(entries: readonly TranscriptEntry[]): Extract<TranscriptEntry, { kind: 'text' }> | undefined {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!
    if (entry.kind === 'text' && entry.process !== true) return entry
  }
  return undefined
}

function endReasonOf(entries: readonly TranscriptEntry[]): TurnEndReason | undefined {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!
    if (entry.kind === 'turn-end') return entry.reason
  }
  return undefined
}

/**
 * 按人类用户消息切回合。
 *
 * - 人类 `user`（非 `steering`、非 `internal`）开新轮；
 * - `steering` / `internal` 用户条目并进当前轮（没有当前轮时进 leading 轮）；
 * - 第一条人类用户消息之前的条目收成 `leading: true` 的一轮（绝不并入用户的轮里）；
 * - 每轮记录 `live`（含负 id 直播条目）、`endReason`、`finalReply`、`latest`。
 */
export function splitTurns(entries: readonly TranscriptEntry[]): Turn[] {
  const turns: Turn[] = []
  let current: Turn | null = null
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!
    if (isHumanUser(entry)) {
      const turn: Turn = {
        index: turns.length,
        startIndex: index,
        endIndex: index,
        entries: [entry],
        user: entry,
        leading: false,
        live: false,
        latest: false,
      }
      turns.push(turn)
      current = turn
      continue
    }
    if (current === null) {
      const leadingTurn: Turn = {
        index: turns.length,
        startIndex: index,
        endIndex: index,
        entries: [entry],
        leading: true,
        live: false,
        latest: false,
      }
      turns.push(leadingTurn)
      current = leadingTurn
      continue
    }
    current.entries.push(entry)
    current.endIndex = index
  }

  for (let index = 0; index < turns.length; index += 1) {
    const turn = turns[index]!
    turn.latest = index === turns.length - 1
    turn.live = turn.entries.some((entry) => entry.id < 0)
    const endReason = endReasonOf(turn.entries)
    if (endReason !== undefined) turn.endReason = endReason
    const finalReply = finalReplyOf(turn.entries)
    if (finalReply !== undefined) turn.finalReply = finalReply
  }
  return turns
}

// ── 回合折叠策略 ────────────────────────────────────────────────────────────

export type TurnState = 'idle' | 'thinking' | 'working' | 'awaiting-approval'

export interface TurnCollapseOptions {
  /** 过程折叠档位；缺省 `standard`。`verbose` 永不折叠。 */
  processFold?: UiProcessFold
  /** 折叠时机；缺省 `completion`。`next-input` 下最新一轮完成也先摊着。 */
  collapseTiming?: UiCollapseTiming
  /** 收起后保留哪些助手回复；缺省 `final`。只影响可见性规划（foldTurnView）。 */
  foldedReplies?: UiFoldedReplies
  /** 当前会话回合状态；非 idle 时最新一轮视为直播中，不折。 */
  turnState?: TurnState
  /**
   * 这一轮已折叠的时刻（epoch ms）。有限数字表示它已经被收起（尊重已有折叠，如
   * next-input 下用户手动收起）；null / undefined 表示没有这层记录。
   */
  collapsedAt?: number | null
  /** 用户已手动展开：最高优先级覆盖，强制不折。 */
  expanded?: boolean
  /** `expanded` 的别名。 */
  isExpanded?: boolean
  /** 覆盖「这一轮是不是最新一轮」；缺省读 `turn.latest`。 */
  isLatest?: boolean
}

/** 当前档位允不允许整轮折叠；`verbose` 是唯一不折的档位。 */
export function turnFoldable(processFold: UiProcessFold | undefined): boolean {
  return (processFold ?? 'standard') !== 'verbose'
}

/**
 * 这一轮要不要收起（返回 true 表示收起过程、只留摘要与按策略保留的回复）。
 *
 * 判定顺序（先命中先返回）：
 * 1. 用户已展开覆盖（`expanded` / `isExpanded` / `turn.expanded`）→ false；
 * 2. `processFold === 'verbose'` → false（永不折）；
 * 3. leading 轮 / 直播中的轮（`turn.live`，或最新一轮且 `turnState` 非 idle）→ false；
 * 4. 已有 `collapsedAt` 数字 → true（尊重已折叠状态，如 next-input 下的手动收起）；
 * 5. `collapseTiming === 'next-input'` 且是最新一轮 → false（等下一轮输入再收）；
 * 6. 其余（compact / standard / detailed 的已完成历史或完成态）→ true。
 */
export function shouldCollapseTurn(
  turn: Turn,
  options: TurnCollapseOptions = {},
): boolean {
  const processFold = options.processFold ?? 'standard'
  const collapseTiming = options.collapseTiming ?? 'completion'
  const turnState = options.turnState ?? 'idle'

  const expandedOverride =
    options.expanded === true || options.isExpanded === true || turn.expanded === true
  if (expandedOverride) return false
  if (!turnFoldable(processFold)) return false
  if (turn.leading) return false

  const latestKnown =
    options.isLatest ?? (typeof turn.latest === 'boolean' ? turn.latest : undefined)
  if (turn.live === true) return false
  // 直播中的最新一轮：turnState 还没回 idle 就不折（即使条目里暂时没有负 id）。
  if (turnState !== 'idle' && latestKnown !== false) return false

  if (typeof options.collapsedAt === 'number' && Number.isFinite(options.collapsedAt)) {
    return true
  }

  const isLatest = latestKnown ?? true
  if (collapseTiming === 'next-input' && isLatest) return false
  return true
}

export interface TurnSummary {
  /** 这一轮直接调用的工具条目数（不含子代理内部次数）。 */
  toolCount: number
  /** 最早开始到最晚结束的耗时（毫秒）；缺时间戳 / 乱序时为 null。 */
  durationMs: number | null
  status: ActivityStatus
}

export interface TurnSummaryOptions {
  /** 当前回合状态；有值且最新一轮还在跑时摘要状态是 running。 */
  turnState?: TurnState
}

/**
 * 回合摘要：工具数、耗时、状态。
 *
 * 状态判定：最新一轮且 turnState 非 idle（或 turn.live）→ running；否则 turn-end 为
 * error → failed、aborted → aborted；否则按条目聚合（有 failed 工具 → failed，
 * 有 aborted/rejected/stopped → aborted，还有 running → running，其余 done）。
 */
export function collapseTurnSummary(
  turn: Turn,
  options: TurnSummaryOptions = {},
): TurnSummary {
  let toolCount = 0
  let hasRunning = false
  let hasFailed = false
  let hasAborted = false
  for (const entry of turn.entries) {
    if (entry.kind === 'tool') toolCount += 1
    if (isActivityEntry(entry)) {
      const status = entryStatus(entry)
      if (status === 'running') hasRunning = true
      else if (status === 'failed') hasFailed = true
      else if (status === 'aborted') hasAborted = true
    }
  }

  const turnState = options.turnState ?? 'idle'
  const latestKnown =
    typeof turn.latest === 'boolean' ? turn.latest : undefined
  const activeNow = turn.live === true || (turnState !== 'idle' && latestKnown !== false)

  let status: ActivityStatus
  const endReason = turn.endReason ?? endReasonOf(turn.entries)
  if (activeNow || hasRunning) status = 'running'
  else if (endReason === 'error' || hasFailed) status = 'failed'
  else if (endReason === 'aborted' || hasAborted) status = 'aborted'
  else status = 'done'

  const { start, end } = rangeOfEntries(turn.entries)
  const durationMs = start !== null && end !== null && end >= start ? end - start : null
  return { toolCount, durationMs, status }
}

export interface FoldedTurnView {
  /** 是否按当前策略收起。 */
  collapsed: boolean
  /** 收起后屏幕上保留的条目（未收起时是全部条目）。 */
  visibleEntries: TranscriptEntry[]
  /** 被折叠藏起来的条目（未收起时为空）。 */
  hiddenEntries: TranscriptEntry[]
  /** 一行摘要（无论折不折都给出，便于渲染折叠头 / 状态）。 */
  summary: TurnSummary
}

/**
 * 按折叠策略把一轮的可见 / 隐藏条目算出来。
 *
 * 收起时（`shouldCollapseTurn` 为 true）：
 * - 用户条目、系统/计划/轮尾等非过程条目全部保留（不破坏非工具条目）；
 * - tool / thinking / subagent 全部收进隐藏；
 * - `text.process === true` 的过程前言跟过程一起隐藏；
 * - 普通助手回复按 `foldedReplies`：`all` 全留，`final` 只留最终回答；
 * - **最终回答**（最后一条非过程 text）在任何档位下都保留。
 */
export function foldTurnView(
  turn: Turn,
  options: TurnCollapseOptions = {},
): FoldedTurnView {
  const collapsed = shouldCollapseTurn(turn, options)
  const summary = collapseTurnSummary(turn, { turnState: options.turnState })
  if (!collapsed) {
    return {
      collapsed: false,
      visibleEntries: [...turn.entries],
      hiddenEntries: [],
      summary,
    }
  }
  const foldedReplies = options.foldedReplies ?? 'final'
  const finalReply =
    turn.finalReply !== undefined && turn.entries.includes(turn.finalReply)
      ? turn.finalReply
      : finalReplyOf(turn.entries)

  const visibleEntries: TranscriptEntry[] = []
  const hiddenEntries: TranscriptEntry[] = []
  for (const entry of turn.entries) {
    let keep: boolean
    if (entry.kind === 'user') keep = true
    else if (isActivityEntry(entry)) keep = false
    else if (entry.kind === 'text') {
      if (entry.process === true) keep = false
      else if (finalReply !== undefined && entry === finalReply) keep = true
      else keep = foldedReplies === 'all'
    } else keep = true
    if (keep) visibleEntries.push(entry)
    else hiddenEntries.push(entry)
  }
  return { collapsed: true, visibleEntries, hiddenEntries, summary }
}
