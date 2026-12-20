/**
 * 正文 token 粗估（全仓库唯一一份）。
 *
 * 为什么单独一个模块：这段口径此前在宿主 packages/session-core/compact.ts 和渲染层 token-estimate.ts
 * 各抄了一份——界面上写的「约 N token」必须和宿主自动压缩用的阈值同源，不然会出现
 * 界面说 3 万、宿主按 5 万判断压缩这种对不上的情况。现在宿主与渲染层都从这里取
 * （渲染层经 `@dsc/runtime/core/token-estimate.js`，纯函数、零依赖，进得了渲染层）。
 *
 * 口径（2026-09-29 从 chars/3 改为 CJK 分开算）：中文一个字约 0.6~0.7 token，
 * chars/3 会把中文低估约一半——自动压缩要等真实用量冲到窗口 100% 以上才触发，直接爆窗。
 * 这里中文按 0.65、其余按 0.33（≈3 字符/token）估，整体宁可高估（早压一次很便宜）
 * 也不低估（报错结束回合）。
 *
 * 凡是用了这里数字的地方都要带「约」或「~」：它是估算，不是服务端真值。
 *
 * @module dsc/core/token-estimate
 */

// 中日韩字符区间（与原正则逐段一致）；用码点数值判断替代逐字符跑正则，
// 长历史（几十万字符）每轮要估很多遍，热路径上省掉正则引擎开销。
function isCjkCodePoint(codePoint: number): boolean {
  return (
    (codePoint >= 0x1100 && codePoint <= 0x11ff) ||
    (codePoint >= 0x2e80 && codePoint <= 0x9fff) ||
    (codePoint >= 0xa000 && codePoint <= 0xa4cf) ||
    (codePoint >= 0xac00 && codePoint <= 0xd7ff) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0xfe30 && codePoint <= 0xfe4f) ||
    (codePoint >= 0xff00 && codePoint <= 0xffef)
  )
}

/** 估一段正文的 token 数（不取整；取整是调用方按展示口径自己的事）。 */
export function estimateTextTokens(text: string): number {
  let cjk = 0
  let other = 0
  // for..of 按 Unicode 码点遍历（emoji 等代理对算一个字符，与旧实现同口径）。
  for (const char of text) {
    const codePoint = char.codePointAt(0)!
    if (isCjkCodePoint(codePoint)) cjk += 1
    else other += 1
  }
  return cjk * 0.65 + other * 0.33
}

/** 结构够用的消息形状（与 core/llm 的 ChatMessage 同构；不 import，保住零依赖）。 */
export interface SegmentMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | null | Array<{ type: string; text?: string }>
  reasoning_content?: string
  tool_calls?: { function: { name: string; arguments: string } }[]
}

/** 请求按内容类型的 token 估算分段（context 进度条占用段的组成）。 */
export interface RequestSegments {
  system: number
  prompt: number
  assistant: number
  thinking: number
  /**
   * 工具**结果**（tool 消息的正文）。
   *
   * 名字容易误解（2026-10-30 追查）：它不是工具定义，是模型读完工具输出之后留在历史里的
   * 那一段。以前界面把这一段标成「工具定义」，用户看到 41.8K 以为工具描述太肥，实际是
   * 62 条 run_code 的返回原文。工具定义见下面的 {@link RequestSegments.schema}。
   */
  tools: number
  /** 工具**定义**（每次请求随 requests 一起发出去的 schema 文本；也算输入 token）。 */
  schema: number
}

/** 全零分段（新会话 / 尚无请求记录）。 */
export function emptySegments(): RequestSegments {
  return { system: 0, prompt: 0, assistant: 0, thinking: 0, tools: 0, schema: 0 }
}

/**
 * 单条消息的 token 粗估（不取整）：正文按 CJK/其余分开算，图像每张按 1000 token 估，
 * 工具调用参数（工具名 + 参数原文）计入。
 *
 * 抽出来供 `session-core/compact.ts` 与 `context-meter.ts` 共用，保证「压缩阈值」与
 * 「上下文占用读数」走同一份口径。
 */
export function estimateMessageTokens(message: SegmentMessage): number {
  let tokens = 0
  const content = message.content
  if (typeof content === 'string') {
    tokens += estimateTextTokens(content)
  } else if (content !== null && content !== undefined) {
    for (const part of content) {
      // 图像每张按 1000 token 估（与原 chars/3 时代的 4000 字符/张同口径）。
      if (part.type === 'text') tokens += estimateTextTokens(part.text ?? '')
      else tokens += 1_000
    }
  }
  for (const call of message.tool_calls ?? []) {
    tokens += estimateTextTokens(call.function.name + call.function.arguments)
  }
  return tokens
}

/** 一组消息的估算之和（不取整；调用方按需要 Math.ceil）。 */
export function estimateMessagesTokens(messages: readonly SegmentMessage[]): number {
  let tokens = 0
  for (const message of messages) tokens += estimateMessageTokens(message)
  return tokens
}

/**
 * 对**组装完的整份请求**按内容类型现算分段（每次请求重算，天然带「历史被压缩 /
 * 消息滚出窗口」的重置语义，不用做增量抵账）。口径对齐 dsh projection：system 一段、
 * user 归 prompt、assistant 正文与工具调用参数归 assistant、思考归 thinking、
 * 工具结果归 tools。取整向上（宁可高估）。
 *
 * 为什么是估算不是真值：没有 tokenizer，角色标记与工具 JSON 信封也不在五段里——
 * 这些零头体现在权威读数（真实 prompt_tokens）与分段之和的差上，界面只拿分段画颜色，
 * 读数永远用服务端数字。
 */
export function estimateRequestSegments(
  messages: readonly SegmentMessage[],
  /**
   * 这次请求携带的工具定义（已序列化的 schema 文本）。空串 = 不发工具（压缩摘要调用那种）。
   *
   * 为什么单独一项（2026-10-30）：工具定义同样占输入 token、同样被每次都发一遍，但以前
   * 完全没进分段——界面把「工具结果」标成「工具定义」，真·定义反而一分钱都不显示。
   */
  toolSchema = '',
): RequestSegments {
  const textOf = (content: SegmentMessage['content']): string => {
    if (content === null) return ''
    if (typeof content === 'string') return content
    return content.map((part) => (part.type === 'text' ? (part.text ?? '') : '')).join('')
  }
  const segments = emptySegments()
  for (const message of messages) {
    switch (message.role) {
      case 'system':
        segments.system += estimateTextTokens(textOf(message.content))
        break
      case 'user':
        segments.prompt += estimateTextTokens(textOf(message.content))
        break
      case 'assistant':
        segments.assistant += estimateTextTokens(textOf(message.content))
        segments.thinking += estimateTextTokens(message.reasoning_content ?? '')
        for (const call of message.tool_calls ?? []) {
          segments.assistant += estimateTextTokens(`${call.function.name}${call.function.arguments}`)
        }
        break
      case 'tool':
        segments.tools += estimateTextTokens(textOf(message.content))
        break
    }
  }
  return {
    system: Math.ceil(segments.system),
    prompt: Math.ceil(segments.prompt),
    assistant: Math.ceil(segments.assistant),
    thinking: Math.ceil(segments.thinking),
    tools: Math.ceil(segments.tools),
    schema: Math.ceil(estimateTextTokens(toolSchema)),
  }
}
