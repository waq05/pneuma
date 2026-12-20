/**
 * paste burst 检测纯状态机（不碰 React / ink，时间由调用方注入）。
 *
 * 解决的问题：Windows 等终端没有 bracketed paste 时，粘贴内容会变成一串极快的普通字符键；
 * 如果每一键都走正常输入，粘贴内容可能被拆成很多撤销步骤，末尾的换行还可能在粘贴尚未
 * 结束时被当成 Enter 提交。
 *
 * ## 状态机口径
 *
 * - 收到的字符先缓存在 `buffer`，不立即插入（首字符也被「retro capture」进 buffer）。
 * - 第一键返回 `defer`；第二键与上一键间隔 `<= windowMs` 时判定为 burst（`active = true`），
 *   后续快速字符继续追加并返回 `defer`。
 * - 调用方按 `pasteBurstFlushAt(burst)` 挂定时器，到点调 `flushPasteBurst(burst, now)`：
 *   单个 pending 字符 → `insert`（普通输入）；burst → `flush`（整块粘贴文本）。
 * - burst 结算后进入 `enterSuppressionMs` 的 Enter 抑制窗口：窗口内的 Enter 返回
 *   `suppressEnter`，调用方不得提交。
 * - 多字符 `input`（bracketed paste 或终端整块送入）直接按 paste 处理，立即 `flush`。
 * - 快速输入中的 Enter：若 burst 已激活且间隔 `<= windowMs`，把 `\n` 追加进 buffer 并返回
 *   `suppressEnter`（是粘贴内容里的换行，后续随 flush 一起插入）。
 *
 * ## 返回值协议（调用方按此实现）
 *
 * - `defer`：本键已记入返回的 `burst`，**不要**插入任何文本；记得重挂 flush 定时器。
 * - `insert`：若带 `text`，立即按普通键入插入 `text`；不带 `text` 表示当前键原样交回
 *   （方向键、普通 Enter 等）。
 * - `flush`：若带 `text`，立即按一次粘贴整块插入 `text`。
 * - `suppressEnter`：这次 Enter 不提交；若带 `text`，先把 `text` 插入（例如窗口内待冲出的
 *   文本），但不提交。不带 `text` 时直接吞掉这次 Enter。
 *
 * 对 `isReturn` 的调用：返回 `suppressEnter` 就吞掉；返回其它 action 时，先插入可选的
 * `text`，再按正常 Enter 处理（提交/换行）。这样「慢输入后回车」和「burst 早已超时后才
 * 回车」不会丢字符也不会丢提交。
 *
 * @module dsc-tui/app/paste-burst
 */

/** 可调窗口：连续字符间隔、粘贴后 Enter 抑制、无键超时 flush（单位毫秒）。 */
export interface PasteBurstConfig {
  /** 相邻字符间隔不超过它视为同一 burst（默认 24ms，建议 8–30ms）。 */
  readonly windowMs?: number
  /** burst 结算后 Enter 抑制时长（默认 80ms）。 */
  readonly enterSuppressionMs?: number
  /** 最后一个缓冲键之后多久无新键就应 flush（默认 40ms）。 */
  readonly flushTimeoutMs?: number
}

/** 解析后的配置（字段全部必填）。 */
export type ResolvedPasteBurstConfig = Required<PasteBurstConfig>

export const DEFAULT_PASTE_BURST_CONFIG: ResolvedPasteBurstConfig = {
  windowMs: 24,
  enterSuppressionMs: 80,
  flushTimeoutMs: 40,
}

export type PasteBurstAction = 'insert' | 'defer' | 'suppressEnter' | 'flush'

/** 状态机不可变状态；每次 observe / flush 都返回新对象。 */
export interface PasteBurstState {
  readonly config: ResolvedPasteBurstConfig
  /** 已缓冲但未提交的文本（首字符也在里面）。 */
  readonly buffer: string
  /** 是否已判定为 burst（至少两个快速字符，或整块 paste 前的状态）。 */
  readonly active: boolean
  /** 最后一个缓冲字符键的时间；null 表示当前无缓冲。 */
  readonly lastCharAt: number | null
  /** 最近一次 burst/paste 结算的时间。 */
  readonly lastPasteAt: number | null
  /** Enter 抑制截止时间（`now < suppressEnterUntil` 时 Enter 被抑制）。 */
  readonly suppressEnterUntil: number | null
}

export interface PasteBurstEvent {
  /** 本键输入文本；空串表示方向键/功能键等非字符键。 */
  readonly input?: string
  /** 当前时间（毫秒，调用方注入，测试用假时间）。 */
  readonly now: number
  /** 是否是 Enter 键（ink 的 `key.return`）。 */
  readonly isReturn?: boolean
}

export interface PasteBurstResult {
  readonly burst: PasteBurstState
  readonly action: PasteBurstAction
  /** 需要插入的文本；仅在 `insert` / `flush` / 带文本的 `suppressEnter` 上有值。 */
  readonly text?: string
}

interface SegmenterLike {
  segment(input: string): Iterable<{ segment: string }>
}

type SegmenterCtor = new (
  locales?: string | string[],
  options?: { granularity: 'grapheme' },
) => SegmenterLike

let cachedSegmenter: SegmenterLike | null | undefined

function graphemeCount(text: string): number {
  if (text.length === 0) return 0
  if (cachedSegmenter === undefined) {
    const scope = Intl as unknown as { Segmenter?: SegmenterCtor }
    cachedSegmenter =
      typeof scope.Segmenter === 'function'
        ? new scope.Segmenter(undefined, { granularity: 'grapheme' })
        : null
  }
  if (cachedSegmenter === null) return [...text].length
  let count = 0
  for (const part of cachedSegmenter.segment(text)) {
    if (part.segment.length > 0) count += 1
  }
  return count
}

function normalizeMs(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(0, Math.floor(value))
}

function resolveConfig(config: PasteBurstConfig | undefined): ResolvedPasteBurstConfig {
  const defaults = DEFAULT_PASTE_BURST_CONFIG
  return {
    windowMs: normalizeMs(config?.windowMs, defaults.windowMs),
    enterSuppressionMs: normalizeMs(config?.enterSuppressionMs, defaults.enterSuppressionMs),
    flushTimeoutMs: normalizeMs(config?.flushTimeoutMs, defaults.flushTimeoutMs),
  }
}

function idle(config: ResolvedPasteBurstConfig): PasteBurstState {
  return {
    config,
    buffer: '',
    active: false,
    lastCharAt: null,
    lastPasteAt: null,
    suppressEnterUntil: null,
  }
}

/** 新建空的状态机。 */
export function createPasteBurst(config?: PasteBurstConfig): PasteBurstState {
  return idle(resolveConfig(config))
}

function clearBufferKeepCooldown(burst: PasteBurstState): PasteBurstState {
  return { ...burst, buffer: '', active: false, lastCharAt: null }
}

/** burst/paste 结算：清空缓冲并开启新的 Enter 抑制窗口。 */
function markPasteEnd(burst: PasteBurstState, now: number): PasteBurstState {
  return {
    ...burst,
    buffer: '',
    active: false,
    lastCharAt: null,
    lastPasteAt: now,
    suppressEnterUntil: now + burst.config.enterSuppressionMs,
  }
}

function normalizedNow(now: number): number {
  return Number.isFinite(now) ? now : 0
}

function normalizeInput(event: PasteBurstEvent): string {
  return typeof event.input === 'string' ? event.input : ''
}

/** 处理 Enter：抑制粘贴内/粘贴后的 Enter，或把缓冲交出后允许正常提交。 */
function observeReturn(burst: PasteBurstState, now: number): PasteBurstResult {
  const config = burst.config
  if (burst.lastCharAt !== null) {
    const gap = Math.max(0, now - burst.lastCharAt)
    // 已在 burst 中且 Enter 来得够快：是粘贴内容里的换行，收进 buffer 并抑制提交
    if (burst.active && gap <= config.windowMs) {
      return {
        burst: { ...burst, buffer: burst.buffer + '\n', active: true, lastCharAt: now },
        action: 'suppressEnter',
      }
    }
    // burst 刚结束（还没被定时器 flush）就来的 Enter：先冲出文本，但不提交
    if (burst.active && gap <= config.enterSuppressionMs) {
      const text = burst.buffer
      return { burst: markPasteEnd(burst, now), action: 'suppressEnter', text }
    }
  }
  // 已在粘贴后的抑制窗口内：吞掉 Enter（缓冲内容若还在，交回插入但不提交）
  if (burst.suppressEnterUntil !== null && now < burst.suppressEnterUntil) {
    if (burst.buffer.length > 0) {
      const text = burst.buffer
      const cleared = burst.active ? markPasteEnd(burst, now) : clearBufferKeepCooldown(burst)
      return { burst: cleared, action: 'suppressEnter', text }
    }
    return { burst, action: 'suppressEnter' }
  }
  // 正常 Enter：若有待冲出的缓冲，随结果吐出；调用方插完 text 后照常处理 Enter
  if (burst.buffer.length > 0) {
    const text = burst.buffer
    if (burst.active) return { burst: markPasteEnd(burst, now), action: 'flush', text }
    return { burst: clearBufferKeepCooldown(burst), action: 'insert', text }
  }
  return { burst, action: 'insert' }
}

/**
 * 观察一次按键事件，返回新的状态机与动作。
 *
 * @param burst - 当前状态机（纯函数，不修改入参）。
 * @param event - `{ input?, now, isReturn? }`；`now` 由调用方注入。
 */
export function observePasteKey(burst: PasteBurstState, event: PasteBurstEvent): PasteBurstResult {
  const now = normalizedNow(event.now)
  const input = normalizeInput(event)
  const isReturn =
    event.isReturn === true ||
    (event.isReturn === undefined && input.length === 1 && (input === '\r' || input === '\n'))
  if (isReturn) return observeReturn(burst, now)

  // 非字符键（方向键/功能键）：先把缓冲冲出并交回该键
  if (input.length === 0) {
    if (burst.buffer.length === 0) return { burst, action: 'insert' }
    const text = burst.buffer
    if (burst.active) return { burst: markPasteEnd(burst, now), action: 'flush', text }
    return { burst: clearBufferKeepCooldown(burst), action: 'insert', text }
  }

  // 整块文本（bracketed paste / 终端一次送多个字素）：直接按 paste 结算，含 retro 首字符
  const bulk = input.length > 1 && (input.includes('\n') || graphemeCount(input) > 1)
  if (bulk) {
    const text = burst.buffer + input
    return { burst: markPasteEnd(burst, now), action: 'flush', text }
  }

  // 单字素字符
  if (burst.lastCharAt === null) {
    return {
      burst: { ...burst, buffer: input, active: false, lastCharAt: now },
      action: 'defer',
    }
  }

  const gap = Math.max(0, now - burst.lastCharAt)
  if (gap <= burst.config.windowMs) {
    return {
      burst: { ...burst, buffer: burst.buffer + input, active: true, lastCharAt: now },
      action: 'defer',
    }
  }

  // 超窗：先把旧缓冲结算，再把当前字符挂成新的 pending（首字符 retro capture）
  const previousText = burst.buffer
  const previousActive = burst.active
  const nextBurst: PasteBurstState = {
    ...burst,
    buffer: input,
    active: false,
    lastCharAt: now,
    ...(previousActive
      ? { lastPasteAt: now, suppressEnterUntil: now + burst.config.enterSuppressionMs }
      : {}),
  }
  return {
    burst: nextBurst,
    action: previousActive ? 'flush' : 'insert',
    text: previousText,
  }
}

/**
 * 超时/外部要求时把缓冲冲出。
 *
 * 调用时机：按 `pasteBurstFlushAt(burst)`（或 `isPasteBurstDue`）挂的定时器到点。
 * 无缓冲时返回 `{ burst, action: 'insert' }`（不带 text，是空操作）。
 */
export function flushPasteBurst(burst: PasteBurstState, now: number): PasteBurstResult {
  const time = normalizedNow(now)
  if (burst.buffer.length === 0) return { burst, action: 'insert' }
  const text = burst.buffer
  if (burst.active) return { burst: markPasteEnd(burst, time), action: 'flush', text }
  return { burst: clearBufferKeepCooldown(burst), action: 'insert', text }
}

/** 应挂 flush 定时器的时间点（无缓冲为 null）。 */
export function pasteBurstFlushAt(burst: PasteBurstState): number | null {
  if (burst.buffer.length === 0 || burst.lastCharAt === null) return null
  return burst.lastCharAt + burst.config.flushTimeoutMs
}

/** 到点没有？调用方可用它判断是否需要 flush。 */
export function isPasteBurstDue(burst: PasteBurstState, now: number): boolean {
  if (burst.buffer.length === 0 || burst.lastCharAt === null) return false
  return normalizedNow(now) >= burst.lastCharAt + burst.config.flushTimeoutMs
}
