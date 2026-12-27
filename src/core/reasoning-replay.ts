/**
 * 历史 `reasoning_content` 的重放策略（思考模式会话的 token 大头）。
 *
 * 为什么要有这一层（2026-12 会话 0cc9766b 分析）：dsc 此前把每条 assistant 的
 * `reasoning_content` 全量回传，历史越长，思考文本每轮按全价/缓存价重发；目标会话里
 * 思考正文累计 40 万字符，占请求输入的显著一块。ZCode 明确不把 DeepSeek 的
 * `reasoning_content` 注入历史；DeepSeek/Anthropic 系真正需要的是**当前这一轮**
 * （同一用户消息下的工具调用循环）里的思考连贯性。
 *
 * 四档策略（`config.yaml` 的 `llm.reasoningReplay`，环境变量 `DSC_REASONING_REPLAY` 可临时覆盖）：
 * - `all`：全量回传（旧行为，回滚用）。
 * - `last-turn`（默认）：只保留最后一条用户消息之后的 assistant 思考（本轮工具循环）。
 * - `last-assistant`：只保留最近一条带思考的 assistant。
 * - `none`：全部不回传。
 *
 * 投影只改**请求体**：会话日志里的 `reasoning_content` 原样保留（界面要展示思考过程，
 * 重放也能复算）。投影在请求投影链里执行，因此缓存探针与 invariant 校验看到的是
 * 同一份「实际发出去的消息」。
 *
 * @module dsc/core/reasoning-replay
 */
import { isContextMessage, type ChatMessage } from './llm.js'

/** 思考重放策略。 */
export type ReasoningReplayPolicy = 'all' | 'last-turn' | 'last-assistant' | 'none'

/** 缺省策略：保留当前回合（同一 user 消息下的工具循环），丢弃更早回合的思考。 */
export const DEFAULT_REASONING_REPLAY: ReasoningReplayPolicy = 'last-turn'

/** 认得的全部策略（供配置校验/设置界面用）。 */
export const REASONING_REPLAY_POLICIES: readonly ReasoningReplayPolicy[] = [
  'all',
  'last-turn',
  'last-assistant',
  'none',
]

/** 把配置/环境变量里的原始值归一成策略；认不出返回 undefined（调用方回落默认）。 */
export function normalizeReasoningReplay(raw: unknown): ReasoningReplayPolicy | undefined {
  if (typeof raw !== 'string') return undefined
  const value = raw.trim().toLowerCase()
  if (value === 'all' || value === 'full' || value === 'on') return 'all'
  if (value === 'last-turn' || value === 'last_turn' || value === 'turn' || value === 'current-turn') return 'last-turn'
  if (value === 'last-assistant' || value === 'last_assistant' || value === 'last') return 'last-assistant'
  if (value === 'none' || value === 'off' || value === 'drop') return 'none'
  return undefined
}

/** 复制一条 assistant 消息并去掉 reasoning_content（保留其余字段，含日志侧 ts）。 */
function stripReasoning(message: ChatMessage): ChatMessage {
  const { reasoning_content: _dropped, ...rest } = message
  return rest
}

/**
 * 按策略裁剪历史里的 `reasoning_content`，返回新数组（不就地改输入）。
 *
 * 没有任何需要裁剪的消息时原样返回同一个数组引用（投影链与 invariant 靠引用比较判断
 * 「这一跳什么都没改」）。
 *
 * @param messages 组装好的请求消息（含 system）。
 * @param policy 重放策略，缺省 {@link DEFAULT_REASONING_REPLAY}。
 */
export function applyReasoningReplay(
  messages: readonly ChatMessage[],
  policy: ReasoningReplayPolicy = DEFAULT_REASONING_REPLAY,
): ChatMessage[] {
  if (policy === 'all') return messages as ChatMessage[]
  let keepFrom = Infinity
  let keepOnly = -1
  if (policy === 'last-turn') {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index]
      if (message?.role === 'user' && !isContextMessage(message)) {
        keepFrom = index
        break
      }
    }
    if (keepFrom === Infinity) keepFrom = -1
  } else if (policy === 'last-assistant') {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index]
      if (message?.role === 'assistant' && typeof message.reasoning_content === 'string' && message.reasoning_content !== '') {
        keepOnly = index
        break
      }
    }
  }
  let changed = false
  const out = messages.map((message, index) => {
    if (message.role !== 'assistant') return message
    if (message.reasoning_content === undefined || message.reasoning_content === '') return message
    const keep = policy === 'last-turn' ? index > keepFrom : policy === 'last-assistant' ? index === keepOnly : false
    if (keep) return message
    changed = true
    return stripReasoning(message)
  })
  return changed ? out : (messages as ChatMessage[])
}
