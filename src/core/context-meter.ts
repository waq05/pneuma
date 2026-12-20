/**
 * 上下文占用计量与统一门控（ContextMeter / ContextGate）。
 *
 * 为什么要有这一层（2026-12 会话 0cc9766b 分析）：
 * - 自动压缩与微压缩此前只看本地字符估算（`estimateTokens`），既不包含系统提示词与
 *   工具 schema，也没有用端点回报的 `prompt_tokens` 校正，长会话里系统性偏低；
 * - 旧工具结果微压缩在上下文只占 14%–15% 时就推进清理点，每推进一次前缀缓存整段失效，
 *   而「攒够再改」的收益远小于一次全价重读。
 *
 * 这里把两件事收成一处：
 * 1. {@link ContextMeter}：按会话记最近一次请求的 **服务端用量锚点**
 *    （`inputTokens + outputTokens`，加上锚点之后新增消息的估算），拿不到锚点才退回
 *    本地估算（并补上最近一次请求推算出的 system + tools 固定开销）。
 * 2. {@link evaluateContextGate}：统一的「前缀允许改写」闸门——只有上下文达到压力线
 *    或空闲超过阈值（缓存本来已冷）时才允许投影层推进清理点，其余时候冻结前缀。
 *
 * 纯逻辑、零 IO；插件层负责把配置与会话喂进来（见 packages/compact 与 prompt 投影）。
 *
 * @module dsc/core/context-meter
 */
import { estimateMessagesTokens, type SegmentMessage } from './token-estimate.js'

/** 会话最近一次请求的服务端用量锚点（不落盘，进程内记忆）。 */
export interface ContextUsageAnchor {
  /** 端点回报的输入 tokens（含 system / tools / 投影后的全部消息）。 */
  inputTokens: number
  /** 这一步输出 tokens（下一条请求会作为 assistant 历史重新进入上下文）。 */
  outputTokens: number
  /** 记锚点时会话日志里的消息条数（含刚落库的 assistant，用于算后续增量）。 */
  messageCount: number
  /** 由锚点推算出的固定开销（system + tools + 投影注入，扣掉日志正文估算）。 */
  overheadTokens: number
  /** 记锚点的时刻（毫秒）。 */
  at: number
}

/** 一次上下文占用读数。 */
export interface ContextUsage {
  /** 估算的当前上下文 tokens（向上取整）。 */
  tokens: number
  /** `provider` = 服务端用量锚点 + 新增消息；`estimate` = 纯本地估算。 */
  source: 'provider' | 'estimate'
  /** 服务端锚点的时刻（source = provider 时才有）。 */
  anchorAt?: number
  /** 服务端锚点当时的输入 tokens（source = provider 时才有）。 */
  anchorInputTokens?: number
}

/** 上下文门控的可调值（`config.yaml` 的 `context:` 段，缺省即推荐值）。 */
export interface ContextTuning {
  /** 总开关；false = 退回旧行为（各层按自己的批量阈值随时推进）。 */
  enabled: boolean
  /** 上下文占用达到窗口的这个比例就进入压力模式，允许改写前缀。 */
  pressureRatio: number
  /** 空闲超过这么多分钟（缓存已冷）允许一次性做确定性清理；0 = 关闭空闲通道。 */
  idleMinutes: number
  /** 压力模式下新增可省字符达到这个数才推进一次清理点（减少断点次数）。 */
  pressureAdvanceChars: number
}

/** 缺省门控口径：50% 压力线、空闲 60 分钟、压力下攒够 32K 字符再推进。 */
export const DEFAULT_CONTEXT_TUNING: ContextTuning = {
  enabled: true,
  pressureRatio: 0.5,
  idleMinutes: 60,
  pressureAdvanceChars: 32_768,
}

/** 各字段的合法区间（解析配置时夹取）。 */
export const CONTEXT_TUNING_RANGES = {
  pressureRatio: { min: 0.05, max: 0.95 },
  idleMinutes: { min: 0, max: 24 * 60 },
  pressureAdvanceChars: { min: 0, max: 1_000_000 },
} as const

/** 门控原因：压力 / 空闲 / 缓存仍热（禁止改写）/ 总开关关闭（旧行为）。 */
export type ContextGateReason = 'pressure' | 'idle' | 'fresh' | 'disabled'

/** 一次门控判定结果。 */
export interface ContextGateDecision {
  pressure: boolean
  idle: boolean
  /** 是否允许投影层推进清理点（改写缓存前缀）。 */
  allowPrefixEdits: boolean
  reason: ContextGateReason
}

/**
 * 判定这次请求是否允许改写缓存前缀。
 *
 * 压力与空闲只要中一个就放行；两个都不满足就冻结（保持前缀逐字节稳定，缓存继续命中）。
 * 总开关关闭时按旧行为放行（各层退回自己的阈值）。
 */
export function evaluateContextGate(
  input: { usedTokens: number; windowTokens: number; lastActivityAt?: number; now?: number },
  tuning: ContextTuning = DEFAULT_CONTEXT_TUNING,
): ContextGateDecision {
  if (!tuning.enabled) {
    return { pressure: false, idle: false, allowPrefixEdits: true, reason: 'disabled' }
  }
  const now = input.now ?? Date.now()
  const pressure =
    input.windowTokens > 0 && input.usedTokens >= input.windowTokens * tuning.pressureRatio
  const idle =
    tuning.idleMinutes > 0 &&
    input.lastActivityAt !== undefined &&
    input.lastActivityAt > 0 &&
    now - input.lastActivityAt >= tuning.idleMinutes * 60_000
  return {
    pressure,
    idle,
    allowPrefixEdits: pressure || idle,
    reason: pressure ? 'pressure' : idle ? 'idle' : 'fresh',
  }
}

/** 记一条用量锚点需要的原始读数。 */
export interface ContextUsageSample {
  sessionId: string
  inputTokens: number
  outputTokens: number
  /** 记锚点时会话日志消息条数（含刚落库的 assistant）。 */
  messageCount: number
  /** 这次请求发出去的消息正文估算（不含 system / tools），用于反推固定开销。 */
  sentEstimatedTokens: number
  at?: number
}

/** 进程内最多记多少条会话（与缓存探针同一量级，超出按最久没动淘汰）。 */
const MAX_SESSIONS = 64

/**
 * 按会话记用量锚点、固定开销与最近活动时刻。
 *
 * 生命周期与探测口径：
 * - 每次主循环请求回来由 compact 插件喂 {@link record}；
 * - 历史被压缩（摘要改写）时调用 {@link invalidate} 丢掉旧锚点（锚点已不代表新历史），
 *   固定开销保留（system / tools 基本没变）；
 * - 估算时优先用「锚点 + 锚点之后新增消息」，没有锚点才退回本地估算 + 最近开销。
 */
export class ContextMeter {
  private readonly anchors = new Map<string, ContextUsageAnchor>()
  private readonly activities = new Map<string, number>()
  private readonly overheads = new Map<string, number>()

  record(sample: ContextUsageSample): void {
    const at = sample.at ?? Date.now()
    const overheadTokens = Math.max(0, Math.round(sample.inputTokens - sample.sentEstimatedTokens))
    const anchor: ContextUsageAnchor = {
      inputTokens: sample.inputTokens,
      outputTokens: sample.outputTokens,
      messageCount: sample.messageCount,
      overheadTokens,
      at,
    }
    this.put(this.anchors, sample.sessionId, anchor)
    this.put(this.overheads, sample.sessionId, overheadTokens)
    this.put(this.activities, sample.sessionId, at)
  }

  /** 丢掉用量锚点（压缩后调用）；固定开销与最近活动时刻保留。 */
  invalidate(sessionId: string): void {
    this.anchors.delete(sessionId)
  }

  /** 记一次会话活动（回合结束、压缩完成等）；空闲门控以它为准。 */
  touch(sessionId: string, at: number = Date.now()): void {
    this.put(this.activities, sessionId, at)
  }

  lastActivity(sessionId: string): number | undefined {
    return this.activities.get(sessionId)
  }

  anchorOf(sessionId: string): ContextUsageAnchor | undefined {
    return this.anchors.get(sessionId)
  }

  overheadOf(sessionId: string): number {
    return this.overheads.get(sessionId) ?? 0
  }

  /**
   * 估算当前上下文 tokens。
   *
   * 锚点有效（消息没变短）时：`input + output + 锚点之后新增消息的估算`。
   * 否则退回：`全部消息估算 + 最近一次请求反推的固定开销`。
   *
   * @param messages 当前会话日志消息（已投影前的原文；不含 system）。
   */
  estimate(sessionId: string, messages: readonly SegmentMessage[]): ContextUsage {
    const anchor = this.anchors.get(sessionId)
    if (anchor !== undefined && messages.length >= anchor.messageCount) {
      const delta = estimateMessagesTokens(messages.slice(anchor.messageCount))
      return {
        tokens: Math.ceil(anchor.inputTokens + anchor.outputTokens + delta),
        source: 'provider',
        anchorAt: anchor.at,
        anchorInputTokens: anchor.inputTokens,
      }
    }
    return {
      tokens: Math.ceil(estimateMessagesTokens(messages) + this.overheadOf(sessionId)),
      source: 'estimate',
    }
  }

  private put<T>(map: Map<string, T>, key: string, value: T): void {
    if (map.has(key)) map.delete(key)
    else if (map.size >= MAX_SESSIONS) {
      const oldest = map.keys().next().value
      if (oldest !== undefined) map.delete(oldest)
    }
    map.set(key, value)
  }
}
