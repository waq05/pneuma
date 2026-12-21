/**
 * 折叠条的展开状态存档（进程内，刷新即清；桌面渲染层 `fold-state.ts` 的同构移植）。
 *
 * 为什么要从组件里搬出来：会话切换时宿主会重放历史、条目 id 重新发号，React 按 `key`
 * 对账时会把用不上的组件卸载重挂。而工具卡 / 思考块的展开态本来只活在各自的 `useState`
 * 里，一重挂就回默认——用户展开两条工具卡、切到别的会话看一眼再切回来，展开状态就没了。
 *
 * 存档键里带会话 id 与条目序号：同一会话的历史条目重挂时能读回原状态，不同会话天然
 * 不串味（两条会话的条目 id 都是从 1 开始的，只按 id 存会把别人的展开态借过来）。
 *
 * @module dsc-ui-shell/plugins/transcript/fold-state
 */
import type { TranscriptEntry } from '@dsc/ui'

const folds = new Map<string, boolean>()

/** 读一条存档；没有记录 / 键缺席时给调用方的兜底默认态。 */
export function readFold(key: string | undefined, fallback: boolean): boolean {
  return foldStateOf(key, fallback).open
}

/**
 * 一条键的折叠状态，多带一个「这条是不是用户手动存的」。
 *
 * 为什么需要这一位：设置页的「默认展开」只在**用户没亲手调过**的时候才该生效。
 * 只靠 readFold 分不出「存档里就是 false」和「压根没存过、兜底恰好是 false」，
 * 于是设置一改，要么全部行都不动（用户以为没生效），要么连手动调过的行一起被翻掉。
 */
export interface FoldState {
  /** 当前该用的展开态：有存档用存档，没有就用调用方给的兜底。 */
  open: boolean
  /** 这条键有没有用户手动写下的存档（有 = 设置变化不许覆盖它）。 */
  manual: boolean
}

/** 只读判定：这条键有没有用户手动存过的值（undefined 键 = 不存档的视图，恒为 false）。 */
export function hasFold(key: string | undefined): boolean {
  return key !== undefined && folds.has(key)
}

/** 读一条键的完整折叠状态（展开态 + 是否手动），口径见 {@link FoldState}。 */
export function foldStateOf(key: string | undefined, fallback: boolean): FoldState {
  if (key === undefined) return { open: fallback, manual: false }
  const stored = folds.get(key)
  // 用 `=== undefined` 而不是 `??`：存档里合法的 false 不能被当成「没存过」。
  if (stored === undefined) return { open: fallback, manual: false }
  return { open: stored, manual: true }
}

/**
 * 设置默认态变化时该给哪个值：这条键有手动存档就维持现状，没有就跟随新的默认态。
 *
 * 为什么把这条判断也放进纯逻辑：钩子和探针共用同一份实现，探针不必复述一遍规则，
 * 以后规则改了也不会出现「代码一套、断言另一套」。
 */
export function followFallback(current: boolean, key: string | undefined, fallback: boolean): boolean {
  const state = foldStateOf(key, fallback)
  return state.manual ? current : state.open
}

/** 写一条存档（undefined 键 = 这个视图不存档，空操作）。 */
export function writeFold(key: string | undefined, open: boolean): void {
  if (key === undefined) return
  folds.set(key, open)
}

/**
 * 抹掉一条存档（undefined 键空操作）。
 *
 * 与 writeFold(key, false) 的差别是「用户手动收起」与「没调过、按默认来」：
 * 抹掉之后 readFold 回到调用方给的兜底值，收起时机（next-input 的最后一轮默认摊着）
 * 才有机会生效；写成 false 会把它钉成手动收起。
 */
export function clearFold(key: string | undefined): void {
  if (key === undefined) return
  folds.delete(key)
}

/**
 * 抹掉一批前缀下的存档（同一轮改完重答时用，见 ui.tsx 的 `editAndResend`）。
 *
 * 为什么按前缀而不是逐条枚举：重答前拿不到这一轮有哪些存档键——一轮里有多少条思考、
 * 工具、阶段组是渲染时才算出来的（分组由纯函数现算）。但键的形状固定：行键是
 * `会话id:r<轮>:<类型>:<序号>`（`r1:thinking:0`、`r1:call:<callId>`），组键是
 * `会话id:step:r<轮>:…`（组首行身份同样以轮号开头）。按 `${会话id}:r<轮>:` 这类前缀
 * 一扫就能全清掉，两边不必共用一份「这一轮有哪些键」的索引。
 *
 * 整轮那一格不走这里：它的键是 `会话id:turn:<轮>`，必须用精确键清，当前缀会把 `turn:10`
 * 一起清掉。
 *
 * @param prefixes - 要抹掉的前缀；空数组是空操作
 * @returns 实际抹掉了几条（给探针断言用）
 */
export function clearFoldPrefix(prefixes: readonly string[]): number {
  if (prefixes.length === 0) return 0
  let removed = 0
  for (const key of [...folds.keys()]) {
    if (!prefixes.some((prefix) => key.startsWith(prefix))) continue
    folds.delete(key)
    removed += 1
  }
  return removed
}

/**
 * 整轮折叠的存档键（旧桌面渲染层同款）：`会话id:turn:轮序号`。
 *
 * 会话 id 可能在宿主落盘前缺席（null）——归一成空串，同一次进程里键仍然唯一。
 */
export function turnFoldKey(sessionId: string | null, roundIndex: number): string {
  return `${sessionId ?? ''}:turn:${String(roundIndex)}`
}

/**
 * 阶段组折叠的存档键：`会话id:step:<组首行的稳定身份>`。
 *
 * 为什么键是「首行的稳定身份」而不是「轮内第几组」（2026-11-10 改）：
 * - 跑动中尾组会不断吸收新工具，中途还会因为没有可收的内容而暂时不立组
 *   （见 process-groups.ts 尾组那段），序号在前面的组消失时会整体前移——
 *   用户点开的那一组于是被下一组借走，表现出来就是「展开的组自己收起来了」；
 * - 参考实现（dsh）的组身份同样由首成员派生：
 *   `conversation-nodes/process-groups.ts` 的 `['process', first.key, first.groupPart]`。
 *
 * 首行的稳定身份来自 `shared.ts` 的 `buildSeats`（轮内「第几条同类型条目」，
 * 工具有 callId 时优先用 callId），它跨得过「直播 → 定稿」那一拍。
 */
export function stepGroupFoldKey(sessionId: string | null, headStable: string): string {
  return `${sessionId ?? ''}:step:${headStable}`
}

/**
 * 某一轮在存档里的行 / 阶段组前缀（`会话id:r<轮>:` 与 `会话id:step:r<轮>:`）。
 *
 * 为什么把拼法收在一处：重答清理、重放截断清理与探针都按这一份口径扫，
 * 谁在调用点手拼一次，将来改键形就会漏清一路。
 */
export function roundFoldPrefixes(sessionId: string | null, roundIndex: number): string[] {
  const sid = sessionId ?? ''
  return [`${sid}:r${String(roundIndex)}:`, `${sid}:step:r${String(roundIndex)}:`]
}

/**
 * 抹掉某条会话的整份存档（`dsc/session-open` 重放 / 重开时用）。
 *
 * 为什么整份抹：重放会把轮号从 0 重新数（压缩后原 `r3` 变 `r2`），旧键留着不是读不到，
 * 而是落到另一轮头上「串轮」。键的前缀里带会话 id，按 `${sessionId}:` 一扫只清这一条。
 */
export function clearFoldSession(sessionId: string | null): number {
  return clearFoldPrefix([`${sessionId ?? ''}:`])
}

/**
 * 抹掉若干轮的整轮、行与阶段组存档（含两端）。
 *
 * 整轮那一格必须用精确键（`turn:1` 前缀会连 `turn:10` 一起清掉），行与阶段组按轮前缀扫。
 * @returns 实际抹掉了几条（给探针 / 单测断言用）
 */
export function clearFoldRounds(sessionId: string | null, fromRound: number, toRound: number): number {
  if (toRound < fromRound) return 0
  let removed = 0
  for (let round = fromRound; round <= toRound; round += 1) {
    if (folds.delete(turnFoldKey(sessionId, round))) removed += 1
    removed += clearFoldPrefix(roundFoldPrefixes(sessionId, round))
  }
  return removed
}

/** 一次重放 / 截断要把折叠存档清到什么范围。 */
export type FoldReplayClear =
  /** 重排过（压缩重开等）：轮号可能整体错位，整条会话清空。 */
  | { kind: 'all' }
  /** 严格前缀截断（编辑重发）：只清被截掉的轮范围。 */
  | { kind: 'rounds'; fromRound: number; toRound: number }

/** 是不是一条「人打的」开轮消息（与 rounds.ts 规则 1 / 2 / 3 同口径）。 */
function opensRound(entry: TranscriptEntry | undefined): boolean {
  return entry?.kind === 'user' && entry.steering !== true && entry.internal !== true
}

/** 一条开轮消息在它所在序列里的轮号（0 基）。 */
function roundAt(entries: readonly TranscriptEntry[], at: number): number {
  let round = -1
  for (let index = 0; index <= at && index < entries.length; index += 1) {
    if (opensRound(entries[index])) round += 1
  }
  return Math.max(0, round)
}

/** 序列里一共有几轮（人打的用户消息数）。 */
function countRounds(entries: readonly TranscriptEntry[]): number {
  let count = 0
  for (const entry of entries) if (opensRound(entry)) count += 1
  return count
}

/**
 * 两条条目是不是「同一条」（重放/直播对账的稳定身份）。
 *
 * 只看 id + kind 与不会被后续事件改写的字段：工具卡的结果会把 status / resultText 刷掉，
 * 文本/思考会在同一轮内追加，这些都算同一条、不算重放。
 */
function sameEntryIdentity(left: TranscriptEntry, right: TranscriptEntry): boolean {
  if (left.id !== right.id || left.kind !== right.kind) return false
  if (left.kind === 'tool' && right.kind === 'tool') {
    return left.call.callId === right.call.callId && left.call.name === right.call.name
  }
  if (left.kind === 'user' && right.kind === 'user') {
    return left.text === right.text
      && (left.internal === true) === (right.internal === true)
      && (left.steering === true) === (right.steering === true)
  }
  return true
}

/**
 * 判定一次条目快照变化是不是重放 / 截断，返回要清掉的折叠存档范围；正常直播更新返回 null。
 *
 * 为什么要它（F-45）：折叠键绑的是「轮序号 + 行序号」，而宿主 `dsc/session-open` 会把
 * 转录 `clear()` 后从 0 重新重放（压缩后轮号前移、编辑重发截断尾部）。渲染层没有收到
 * 单独的 session-open 事件，只能从快照的条目变化里认出这两件事：
 * - **严格前缀变短**：编辑重发把某几轮截掉了，只清被截掉的轮（不误伤前几轮）；
 * - **其它不一致**：压缩重开等重排，整条会话的旧键都可能落错轮，整份清掉。
 *
 * @param previous 上一帧的定稿条目
 * @param next 这一帧的定稿条目
 */
export function foldReplayTransition(
  previous: readonly TranscriptEntry[],
  next: readonly TranscriptEntry[],
): FoldReplayClear | null {
  if (previous === next) return null
  if (previous.length === 0) return null
  if (next.length === 0) return { kind: 'all' }
  const common = Math.min(previous.length, next.length)
  for (let index = 0; index < common; index += 1) {
    const left = previous[index]
    const right = next[index]
    if (left === undefined || right === undefined || !sameEntryIdentity(left, right)) {
      return { kind: 'all' }
    }
  }
  if (next.length >= previous.length) return null
  // 旧表严格前缀变短：被截掉的第一条所在轮起都作废。
  const fromRound = roundAt(previous, next.length)
  const toRound = Math.max(0, countRounds(previous) - 1)
  if (fromRound > toRound) return null
  return { kind: 'rounds', fromRound, toRound }
}
