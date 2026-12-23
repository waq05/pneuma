/**
 * OpenAI chat-completions 流式客户端（协议事实已对齐 dsh llm-deepseek 的
 * chat-completions 实现）：SSE 手写解析；`delta.reasoning_content` → 思考流、
 * `delta.content` → 正文、`delta.tool_calls` 按 index 聚合、
 * `stream_options.include_usage` 末块 usage；assistant 重放时回传
 * `reasoning_content`。
 *
 * 重试策略（T33 修订，2026-11-07 放宽）：连接/HTTP 失败在**尚未收到任何流数据**前指数退避重试 5 次
 * （500 → 1000 → 2000 → 4000 → 8000 毫秒，封顶 10 秒，±10% 抖动；次数可用
 * `DSC_LLM_RETRY_ATTEMPTS` 或 `config.yaml` 的 `llm.retryAttempts` 覆盖），
 * 可重试的：fetch 抛出的连接失败（`LlmError.retryable`）、429 / 408 / 5xx 的 HTTP 响应、
 * 以及「流已开始但一个字节都没到」的中断（同样归一成 retryable）。已经收到内容的流中断
 * 打包成 {@link StreamInterruptedError} 交上层落库，不在这一层自动重试（重发是另一条新流，
 * 界面上会出现重复正文）。用户取消（signal 已 abort）不重试。
 *
 * @module dsc/core/llm
 */
import { readLlmTuning } from './config.js'
import { formatRequestDebug, requestDebugContext } from './http-debug.js'
import type { HttpDebugContext } from './http-debug.js'
import { sessionAttributionHeaders } from './request-attribution.js'
import type { UserFileAttachment } from './attachments.js'

export interface ToolCall {
  id: string
  name: string
  arguments: string
}

export interface ToolSchema {
  name: string
  description: string
  parameters: Record<string, unknown>
}

/** 多模态消息片段（content 数组形态；工具结果带图时使用）。 */
export type ChatContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } }

/** OpenAI 协议消息（session 直接存这个形状，零转换）。 */
export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | null | ChatContentPart[]
  reasoning_content?: string
  tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[]
  tool_call_id?: string
  /**
   * 这条消息落进会话日志（jsonl）的时刻，毫秒 epoch。
   *
   * 为什么不直接在消息里发出去：协议里没有这一项。多带一个未知字段，
   * 挑剔的网关会直接判 400，所以 {@link serializeMessages} 发请求前会把它剥掉；
   * 它只在内存与 jsonl 里活着，给界面算「几点发的」「这一轮用了多久」。
   *
   * 老会话日志（2026-09 之前）没有这个字段，读回来是 undefined：界面据此降级，
   * 不显示时间，不猜一个。
   */
  ts?: number
  /**
   * 这条用户消息带的视频 / 通用文件（图片走 content 里的 image 块）。
   *
   * 与 `ts` 同一条纪律：只在内存与 jsonl 里活着，协议里没有这一项，
   * {@link serializeMessages} 发请求前会剥掉；模型看到的是拼进正文的路径句柄
   * （见 `core/attachments.ts` 的 `fileHandleText`）。
   */
  files?: UserFileAttachment[]
  /**
   * 这条 user 消息是谁发起的：人打的字（缺省）还是机器投递的唤醒（`'notice'`：
   * 后台作业完成、定时补投、目标续跑、记忆复盘……）。
   *
   * 与 `ts` / `files` 同一条纪律：只在内存与 jsonl 里活着，协议里没有这一项，
   * {@link serializeMessages} 发请求前会剥掉。它存在的唯一理由是**重放也要认得出机器消息**——
   * 界面据此把这类消息画成一行内部触发行，而不是一个可编辑的用户气泡（见 adapter/transcript）。
   */
  origin?: 'user' | 'notice'
  /**
   * 内部标记：这是程序整理的状态上下文，不是用户发言。
   * - `world-state`：多段状态批次（带 `contextStates` 比较快照）；
   * - `turn-aborted`：上一轮被用户中断后的持久说明，提醒模型别盲重跑、先核查状态。
   * 与 ts 同一条纪律：只在内存/jsonl 里活着，{@link serializeMessages} 发请求前剥掉。
   */
  contextKind?: 'world-state' | 'turn-aborted'
  /**
   * 这条状态上下文消息里各段的比较快照（world-state 基线派生用；同样不上 wire）。
   * 键 = 段 id，值 = 该段上次送达时的版本/哈希/快照。
   */
  contextStates?: import('./world-state.js').WorldStateMessageState
  /** 这一批 world-state 更新的展示摘要（只给界面卡；同样不上 wire）。 */
  contextView?: import('./world-state.js').WorldStateEntryView
}

/** 这条消息是不是程序附上的上下文说明（world-state 状态或中断提醒，不是用户发言）。 */
export function isContextMessage(message: ChatMessage): boolean {
  return message.contextKind === 'world-state' || message.contextKind === 'turn-aborted'
}

/**
 * 一次模型请求的路由：端点连接信息 + 协议字段。
 * 这是请求体的来源形状，放协议层（core/llm）定义，循环与服务层共用同一份，
 * 免得两处各抄一份字段名、加字段时漂移。
 */
export interface LlmRoute {
  /** 协议适配器 id（端点 config.yaml 的 `api` 字段，缺省 openai-completions）。 */
  api: string
  baseUrl: string
  apiKey: string
  model: string
  maxTokens?: number
  temperature?: number
  /** 思考开关注入；undefined = 不发 thinking 字段（端点默认行为）。 */
  thinking?: 'enabled' | 'disabled'
  /** `reasoning_effort` 的线上值；undefined = 不发。与 thinking 二选一，看模型怎么声明。 */
  reasoningEffort?: string
  /**
   * 端点是否声明支持**显式前缀缓存**（Anthropic 风格的内容块 `cache_control`）。
   * 缺省 undefined = 不支持 = 请求体一个字节都不变（DeepSeek 系靠网关自动缓存，
   * 显式标记对它是多余的、还可能被挑剔的网关判 400）。只有 config.yaml 那个端点
   * 写了 `cacheControl: true` 才会是 true（见 core/config.ts）。
   */
  cacheControl?: boolean
  /**
   * 该模型声明的上下文窗口（token；查不到按 128000）。工具结果预算等按它收紧，
   * 必须跟着**本次实际路由**而不是当前查看会话的模型（队友工牌模型可能不同）。
   */
  contextWindow?: number
}

export interface StreamRequest {
  baseUrl: string
  apiKey: string
  model: string
  messages: ChatMessage[]
  tools?: ToolSchema[]
  maxTokens?: number
  temperature?: number
  /** 请求用途标记（如 auto-review）；只作归因/观测元数据，不进模型消息。 */
  purpose?: string
  /** 覆盖全局重试次数；auto-review 传 1（单次尝试，不重试）。 */
  retryAttempts?: number
  /** 思考开关（DeepSeek/GLM 系 `thinking` 参数）；undefined = 不注入，走端点默认。 */
  thinking?: 'enabled' | 'disabled'
  /** OpenAI 系 `reasoning_effort` 的线上值；undefined = 不注入。与 thinking 二选一，由模型声明决定。 */
  reasoningEffort?: string
  /**
   * 端点声明支持显式前缀缓存时为 true：{@link serializeMessages} 之后由
   * {@link applyExplicitCache} 在稳定前缀与对话末尾各打一个 `cache_control` 断点。
   * 缺省/ false = 走与以前逐字节相同的路径（DeepSeek 零漂移靠这一条保证）。
   */
  cacheControl?: boolean
  /**
   * 这次请求属于哪条会话（宿主填会话 meta.id）。
   *
   * 只给**点名要会话归因的端点**用（当前：opencode Go 的 `x-opencode-session`，
   * 网关按会话做路由与 prompt 缓存），别家端点一个字节都看不到——发不发由
   * core/request-attribution 按 baseUrl 判，不看这个字段有没有值。
   */
  sessionId?: string
  signal?: AbortSignal
}

/** 取消息的纯文本（content 为数组时拼接 text 片段，图像不计入）。 */
export function contentText(content: string | null | undefined | ChatContentPart[]): string {
  // undefined 也要兜：类型上写着非可缺，但**从盘上读回来的老日志**可能整条没有 content
  // （2026-10 自检里撞到过一次：一条 tool 记录没带正文，重放整段抛异常，用户打开那条
  // 会话看到的是一片空白——历史看起来像丢了）。这里退成空串，界面照常显示其余条目。
  if (content === null || content === undefined) return ''
  if (typeof content === 'string') return content
  // 认不出形状（数字、对象、被写坏的那一行）也退成空串：这一层的职责是「取文本」，
  // 取不到就交白卷，绝不该把「打开一条会话」这种动作炸掉。
  if (!Array.isArray(content)) return ''
  return content.map((part) => (part.type === 'text' ? part.text : '')).join('')
}

/** 取消息里的图像清单（data URL；给界面渲染缩略图用）。 */
export function contentImages(content: string | null | undefined | ChatContentPart[]): string[] {
  if (typeof content === 'string' || content === null || content === undefined) return []
  return content.flatMap((part) => (part.type === 'image_url' ? [part.image_url.url] : []))
}

/**
 * 把散落在历史里的 system 消息全部并进开头那条系统提示。
 *
 * 为什么要合并：不少 OpenAI 兼容网关（litellm 系的 hy3-a 就是）只认「第一条可以是
 * system」，历史中间再冒一条 system 就直接 HTTP 400 `System message must be at the
 * beginning`。外部插件（例如装进 ~/.dsc/plugins 的长期记忆插件）习惯用
 * `transformMessages` 往末尾补一条 system，内容本身是有用的，所以不能丢——
 * 并进头部既保住内容，也让任何插件都没法再把请求结构弄坏。
 *
 * @param messages - 组装好的请求消息；原数组不动。
 * @returns 至多一条 system、且它排在最前的消息数组。
 */
export function foldSystemMessages(messages: ChatMessage[]): ChatMessage[] {
  let head: ChatMessage | undefined
  const rest: ChatMessage[] = []
  for (const message of messages) {
    if (message.role !== 'system') {
      rest.push(message)
      continue
    }
    const text = contentText(message.content)
    if (head === undefined) {
      head = text === '' ? { ...message, content: '' } : message
      continue
    }
    if (text === '') continue
    head = { ...head, content: `${contentText(head.content)}\n\n${text}` }
  }
  return head === undefined ? messages : [head, ...rest]
}

/**
 * 把消息里的图像全部换成一句说明（当前模型没声明照片输入时用）。
 * 整条删掉会让工具结果读起来缺一块，所以把原因留在正文里，模型知道自己是"没看到图"。
 * @param messages - 组装好的请求消息；原数组不动。
 * @param note - 替换进去的说明文字。
 */
export function dropImageParts(messages: ChatMessage[], note: string): ChatMessage[] {
  return messages.map((message) => {
    if (typeof message.content !== 'object' || message.content === null) return message
    if (!message.content.some((part) => part.type === 'image_url')) return message
    const text = contentText(message.content)
    return { ...message, content: [{ type: 'text' as const, text: text === '' ? note : `${text}\n${note}` }] }
  })
}

/**
 * 剔除历史里配不上对的工具调用与工具结果（协议守门：assistant 的每个 `tool_call`
 * 必须有跟随的 tool 消息回应，反之亦然，否则 OpenAI 系网关直接 HTTP 400）。
 *
 * 孤儿从哪来：进程在「assistant 的 tool_calls 已落盘、工具结果还没写」之间被杀
 * （崩溃、强退），会话日志里就永久留下孤儿调用；`Session.load` 原样重建，之后这个
 * 会话**每一次请求都被 400 拒掉，用户没有自救手段**（运行中的打断不需要这里管——
 * loop.ts 会给没跑完的调用补合成结果）。清洗只动传入的这份请求副本，落盘历史保持
 * 原样，损坏的会话恢复后即可直接继续用。
 *
 * 配对按全文 id 集合判断，不要求 tool 消息紧邻：正常历史里 call id 唯一，全文判断
 * 不会误删；而「调用与回应隔着别的消息」的畸形顺序本身就只在损坏日志里出现。
 *
 * 同一 callId 只放行第一条结果：一条 tool_call 在协议上只能被应答一次，第二条在
 * 网关眼里就是「没有前置 tool_calls 可应答的 tool 消息」（DeepSeek 的 400 原文）。
 * 重复从哪来：中断修复先落盘「结果未知」合成件，紧接着被打断的那一轮又把真实结果
 * 写了进来（两件事在 session.open 重开同一会话时先后必然发生，见 plugins/session）。
 * 保留首条而不是末条是刻意的保守取舍：首条是合成件时模型会先去核查副作用，不会
 * 被后到的「用户取消」之类措辞误导成「什么都没发生」。
 *
 * @param messages - 组装好的请求消息；原数组不动。
 * @returns 配对完整（或已剔除孤儿）的消息数组。
 */
export function sanitizeToolOrphans(messages: ChatMessage[]): ChatMessage[] {
  return sanitizeToolOrphansWithReport(messages).messages
}

/** {@link sanitizeToolOrphansWithReport} 这次实际剔了什么（全 0 = 原样通过）。 */
export interface ToolOrphanReport {
  /** 删掉的 tool 结果条数（孤儿与重复都算）。 */
  droppedResults: number
  /** 从 assistant 消息上剔掉的未应答 tool_calls 个数。 */
  droppedCalls: number
  /** 剔空 tool_calls 又没正文、整条删掉的 assistant 消息数。 */
  droppedMessages: number
  /** 后移到结果闭合之后的插队消息条数（user 等落在 tool_calls 与其结果中间）。 */
  reordered: number
}

/**
 * {@link sanitizeToolOrphans} 的带账版本：清洗逻辑完全一样，另报「动了哪里」。
 * 为什么要有账：清洗一直是静默的，2026-10-03 那次 400 事故就是它补不上且没人知道。
 * llm 插件把这份报告接成 `dsc/notice`，「日志有病、请求侧兜底」就不再是暗箱。
 */
export function sanitizeToolOrphansWithReport(messages: ChatMessage[]): { messages: ChatMessage[]; report: ToolOrphanReport } {
  const called = new Set<string>()
  const answered = new Set<string>()
  for (const message of messages) {
    if (message.role === 'assistant') {
      for (const call of message.tool_calls ?? []) called.add(call.id)
    } else if (message.role === 'tool' && message.tool_call_id !== undefined) {
      answered.add(message.tool_call_id)
    }
  }
  const replied = new Set<string>()
  const report: ToolOrphanReport = { droppedResults: 0, droppedCalls: 0, droppedMessages: 0, reordered: 0 }
  const cleaned = messages.flatMap((message): ChatMessage[] => {
    if (message.role === 'tool') {
      if (message.tool_call_id === undefined) return [message]
      if (!called.has(message.tool_call_id) || replied.has(message.tool_call_id)) {
        report.droppedResults += 1
        return []
      }
      replied.add(message.tool_call_id)
      return [message]
    }
    if (message.role !== 'assistant' || message.tool_calls === undefined) return [message]
    const kept = message.tool_calls.filter((call) => answered.has(call.id))
    if (kept.length === message.tool_calls.length) return [message]
    report.droppedCalls += message.tool_calls.length - kept.length
    if (kept.length > 0) return [{ ...message, tool_calls: kept }]
    // 调用全被剔掉、正文又是空的：这条 assistant 已经不表达任何内容，整条删
    if (contentText(message.content) === '') {
      report.droppedMessages += 1
      return []
    }
    return [{ ...message, tool_calls: undefined }]
  })
  // 邻接修复：网关不光要求「有来有回」，还要求结果**紧跟** tool_calls。异步输入
  // （作业完成通知、轮中途插话）在 0.6.46 及更早的日志里可能落在两者中间——重放后
  // 每轮请求都带着这个夹层，网关 400 且重试无效（会话卡死）。这里把夹在中间的
  // 消息整块后移到结果闭合之后（组间相对顺序不动），dsh 靠 inbox 从源头不产生
  // 这种历史，它的 serialize 校验对应的就是这道兜底位。
  const aligned: ChatMessage[] = []
  let cursor = 0
  while (cursor < cleaned.length) {
    const message = cleaned[cursor]!
    if (message.role === 'assistant' && (message.tool_calls?.length ?? 0) > 0) {
      const pending = new Set(message.tool_calls!.map((call) => call.id))
      aligned.push(message)
      cursor += 1
      const deferred: ChatMessage[] = []
      while (cursor < cleaned.length && pending.size > 0) {
        const next = cleaned[cursor]!
        if (next.role === 'tool' && next.tool_call_id !== undefined && pending.delete(next.tool_call_id)) {
          aligned.push(next)
        } else {
          deferred.push(next)
        }
        cursor += 1
      }
      if (deferred.length > 0) {
        report.reordered += deferred.length
        aligned.push(...deferred)
      }
      continue
    }
    aligned.push(message)
    cursor += 1
  }
  return { messages: aligned, report }
}

/**
 * 一次重试的两笔账。
 *
 * 为什么要往上送：界面上那行「已重试模型请求（3/5） · 2s」的三个数全在这里——
 * 分子是第几次、分母是允许几次、秒数是这次等了多久。llm 层自己知道，往上抬眼一看也有。
 */
export interface RetryInfo {
  /** 这条请求最多重试几次（不含首试）。 */
  maxRetries: number
  /** 这次重试前实际等了多少毫秒（退避与 Retry-After 取过的那个值）。 */
  delayMs: number
}

export interface StreamHandlers {
  /** 增量回调（思考/正文二选一到达）。 */
  onDelta(kind: 'text' | 'reasoning', text: string): void
  /**
   * 模型开始吐某个工具调用的**名字**，以及此后参数每长一段的回声（参数还没到齐）。
   *
   * 对照 dsh 的 `preparing` 节点：那边是「具名实时 delta 可以创建该节点」，它计一次调用、
   * 不解析参数、只渲染不可展开的一行。为什么值得单独报一声——从「模型决定要调什么」到
   * 「参数攒齐、工具真的开跑」之间有一段真空，那段时间界面上原本一点线索都没有，
   * 长参数（比如一整段补丁）能空上好几秒。
   *
   * 名字可能是分片拼出来的，所以**名字只在「从没有名字变成有名字」那一拍报**；
   * 之后参数每来一段再报一次，`argsText` 是这条调用**累积到现在**的参数原文
   * （多半是半截 JSON，界面自己按前缀读，见 `process-activity.ts` 的同位读法）。
   * 为什么不干脆等参数到齐再说：dsh 的组头在准备阶段就能显示「准备运行命令 · pnpm bu」，
   * 那段真空里界面有内容可读；照 numa 之前的做法只能显示一个工具名。
   *
   * @param name 工具名（可能是分片拼出来的，取完整那一次）
   * @param argsText 累积的参数原文（超过 {@link PREPARE_ARGS_MAX} 时截断）
   * @param index 这条调用在本次消息里的序号（OpenAI 的 `tool_calls[].index`）
   */
  // 后两个参数是可选的：它们只是补充信息，按单参回调的老调用方（探针 / 第三方适配器）
  // 不该因为这条增强就编译不过；`applyToolCallDelta` 自己永远按三参回调。
  onToolPrepare?(name: string, argsText?: string, index?: number): void
  /**
   * 拿到响应头之后报一次服务端追踪号（成功与失败都报）。
   *
   * 为什么成功时也要：用户说「刚才那次回答不对」时，日志里有 `request-id` 才能去服务端
   * 查那一次到底回了什么。失败路径另有 {@link LlmError.requestId}，这一条补的是成功那半。
   * 端点一个号都不给时**不会**调用（不报空）。
   */
  onRequestDebug?(debug: HttpDebugContext): void
  /**
   * 这次请求失败、正要重试。
   *
   * 对照 dsh 的 `model-retry` 节点：它让用户看得见「模型刚重试了一次」。不报的话，
   * 一次 429 之后用户只会觉得界面卡了几秒，然后答案莫名其妙冒出来。
   *
   * @param retry 这是第几次重试（1 起；界面上那行「（3/5）」的分子就是它）
   * @param reason 触发重试的原因（错误原文，界面上只作说明）
   * @param info 这次重试的账：允许几次、等多久
   */
  onRetry?(retry: number, reason: string, info: RetryInfo): void
  /**
   * 发请求前发现历史里有协议残留（重复/孤儿的工具消息），已自动清洗：这里报一声剔了什么。
   * 有它，「日志有病、请求侧兜底」才不是静默修补（2026-10-03 那次 400 事故就是没人知道）。
   */
  onSanitize?(report: ToolOrphanReport): void
}

export interface StreamResult {
  text: string
  reasoning: string
  toolCalls: ToolCall[]
  /**
   * 输入/输出 tokens；端点还上报了前缀缓存明细时带上 cacheHit/cacheMiss
   * （DeepSeek 的 prompt_cache_hit_tokens、OpenAI 的 prompt_tokens_details.cached_tokens；
   * 老端点没有这项就是 undefined，不做假数据）。
   */
  usage: {
    inputTokens: number
    outputTokens: number
    cacheHitTokens?: number
    cacheMissTokens?: number
  } | null
  finishReason: string | null
}

/**
 * 模型协议适配器（对应 dsh `ctx.llm.registerAdapter` 的个人版）：一种线上协议
 * 一份实现。内置的 openai-completions 由 llm 插件预注册；外部插件可以注册别的
 * 协议（例如某家原生 API），端点在 config.yaml 里用 `api: <id>` 选择。
 * 重复 id 注册会被拒绝——两个插件争一个协议名是装配错误，响亮失败好过静默顶替。
 */
export interface LlmAdapter {
  /** 协议 id；端点配置里的 `api` 字段按它选适配器。 */
  readonly id: string
  /** 发起一次流式对话（与 {@link streamChat} 同一契约）。 */
  stream(request: StreamRequest, handlers: StreamHandlers): Promise<StreamResult>
}

/** 内置协议 id：OpenAI chat-completions（DeepSeek/GLM 系 thinking 扩展同属此协议）。 */
export const OPENAI_COMPLETIONS_API = 'openai-completions'

/** 已按协议派发的一次流式请求调用（LlmService.stream 的形状；循环/压缩/审批共用）。 */
export type LlmStream = (
  api: string,
  request: StreamRequest,
  handlers: StreamHandlers,
) => Promise<StreamResult>

export class LlmError extends Error {
  /** HTTP 状态码；fetch 自己抛的异常（连不上、DNS 失败、连接被切断）没有这个值。 */
  readonly status?: number
  /**
   * 是否值得重试。true 只有一种情况：请求还没连上就失败（`streamOnce` 里 fetch 的 catch），
   * 此时一个字节都没收到，重发是安全的。HTTP 429 / 5xx 由 `status` 判定，不看这个标记。
   */
  readonly retryable: boolean
  /** 服务端 Retry-After 头解析出来的毫秒数（要求等多久再试）；没有就是 undefined。 */
  readonly retryAfterMs?: number
  /**
   * 服务端给的请求追踪号（`x-request-id` 一类）。用户报「接口一直 500」时，
   * 这个号能让服务端在日志里定位到那一次请求；端点不给就是 undefined。
   */
  readonly requestId?: string
  constructor(message: string, status?: number, retryable = false, retryAfterMs?: number, requestId?: string) {
    super(message)
    this.name = 'LlmError'
    this.status = status
    this.retryable = retryable
    this.retryAfterMs = retryAfterMs
    this.requestId = requestId
  }
}

/**
 * T33：流已经开始之后被打断（网络断、网关挂起、连接被切），且已经收到了内容。
 * `partial` 是到断点为止攒下的半截结果——调用方（loop）负责把它落库成一条截断的
 * assistant 记录，用户看到的半截回复与上下文才不会两张皮。本错误不重试（重发是
 * 另一条新流），「保留已收内容再续一条」还是「就此报错」由循环层取舍。
 */
export class StreamInterruptedError extends LlmError {
  readonly partial: StreamResult
  constructor(message: string, partial: StreamResult) {
    super(message, undefined, false)
    this.name = 'StreamInterruptedError'
    this.partial = partial
  }
}

/**
 * 一条请求最多发起几次（首试 + 重试）。
 *
 * 6 = 首试 + 5 次重试。这个数不是拍脑袋：限流类失败（429 / 5xx）通常几秒就恢复，而上游
 * 的容量窗口以十几秒为单位——服务端给的话术就是「retry shortly (after 30 s)」。只给 2 次
 * 重试（加起来等 1.5 秒）时，一次车队式限流就整轮报错；给到 5 次、退避跨到 8 秒那一档，
 * 能扛的窗口就从 1.5 秒变成 15.5 秒，限流才不会变成用户看得见的失败。
 */
const MAX_ATTEMPTS = 6
/** 退避起点：第一次重试等 500 毫秒（每失败一次翻倍）。 */
const RETRY_INITIAL_DELAY_MS = 500
/** 退避上限：再慢也不超过 10 秒——等太久用户会以为卡死。 */
const RETRY_MAX_DELAY_MS = 10_000
/** 抖动幅度 ±10%：几个会话同时被限流时，别让它们整齐地在同一毫秒再撞一次。 */
const RETRY_JITTER_RATIO = 0.1

/**
 * 第 retry 次重试（1 起）等多久：500 → 1000 → 2000 → 4000 → 8000，封顶 10 秒，带 ±10% 抖动。
 *
 * 为什么要有抖动：退了不一定代表上游缓过来，同一时刻只按倍数退，多个会话会永远踩着
 * 同一个节拍去撞同一台机器。
 *
 * @param random - 抖动取样（0~1）；自检用它把时序钉死
 */
/**
 * 最多重试几次可覆盖：`DSC_LLM_RETRY_ATTEMPTS`（总尝试次数，1 = 不重试）。
 *
 * 为什么留这个旋钮：默认 5 次重试配 500ms~8s 退避，遇到端点彻底连不上时要等二十多秒
 * 才浮出错误。自检要跑得快，内网慢端点或专线用户也不需要这么多次——两头都靠它调。
 * 一律夹在 1 ~ 20 之间：写成 0 或负数不会把重试关掉，写成 1000 也不会把会话卡死。
 */
export function readRetryAttempts(): number {
  const raw = Number(process.env.DSC_LLM_RETRY_ATTEMPTS ?? '')
  if (Number.isFinite(raw) && raw > 0) return Math.min(Math.max(Math.round(raw), 1), 20)
  // 环境变量没写就看用户自己的 config.yaml（llm.retryAttempts），再没有才是内置默认。
  return readLlmTuning().retryAttempts ?? MAX_ATTEMPTS
}

export function retryDelayMs(retry: number, random: () => number = Math.random): number {
  const exponential = Math.min(RETRY_INITIAL_DELAY_MS * 2 ** (retry - 1), RETRY_MAX_DELAY_MS)
  const jitter = 1 - RETRY_JITTER_RATIO + 2 * RETRY_JITTER_RATIO * random()
  return Math.round(Math.min(exponential * jitter, RETRY_MAX_DELAY_MS))
}

/** 一条流式工具调用增量：除了 `index`，其余字段网关都可能不给，甚至给成 `null`。 */
export interface ToolCallDelta {
  index: number
  id?: string | null
  function?: { name?: string | null; arguments?: string | null } | null
}

/**
 * 「准备中」回调里参数原文的上限（UTF-16 单元）。
 *
 * 为什么要截：回调每来一段参数就报一次，而每次报的是**累积到现在**的整段原文——
 * 一段 20KB 的补丁（write 的 content）边流边报，总量会按平方涨。界面上要的只是
 * 「这一阶段在干什么」的那一句（`command` / `file_path` 都在参数最前面），4KB 足够
 * 覆盖；dsh 那边也是先读 512 单元的前缀、不够再翻倍（process-activity.ts:65-86）。
 */
const PREPARE_ARGS_MAX = 4096

/**
 * 把参数原文截到 {@link PREPARE_ARGS_MAX}，且不把代理对劈成半个字符。
 *
 * 半个代理对送到界面上会渲染成 `�`，而组头那一行是用户唯一看得见的直播线索。
 */
function clipPrepareArgs(text: string): string {
  if (text.length <= PREPARE_ARGS_MAX) return text
  let cut = PREPARE_ARGS_MAX
  const last = text.charCodeAt(cut - 1)
  // 0xD800-0xDBFF 是高代理项：它后面那个低位必须一起留下，否则这一位不是字符
  if (last >= 0xd800 && last <= 0xdbff) cut -= 1
  return text.slice(0, cut)
}

/**
 * 每条调用上一次报出去的「准备中」内容（名字 + 截断后的参数原文）。
 *
 * 用 WeakMap 而不是往 `ToolCall` 上加字段：`ToolCall` 会被 `StreamResult.toolCalls`
 * 带进会话记录（`appendAssistant`），多一个内部字段就是往用户的 jsonl 里多写东西。
 */
const PREPARE_REPORTED = new WeakMap<ToolCall, { name: string; argsText: string }>()

/**
 * 把一条流式工具调用增量并进「按 index 累积」的调用表。
 *
 * 为什么逐字段判 `typeof === 'string'` 而不是判「有没有值」（2026-10-30 白屏事故）：
 * 网关在后续分片里把 `id` / `function.name` 回成 `null` 时，`x !== undefined && x !== ''`
 * 两道门都放行，`null` 就覆盖掉了前面已经收到的好名字。于是一条本该叫 `run_code` 的调用
 * 落成 `name: null`，日志里写着「未知工具：null」，界面再对 `call.name` 调 `.toLowerCase()`
 * 就整块渲染崩掉（对话页白屏）。`null` 不是「给了个空值」，是「这次这片没带名字」，
 * 所以只接受字符串，其余一律当没给。
 *
 * @param calls - 这次请求的调用表（键是流里的 index，同一个 index 会分多片到齐）
 * @param call - 这一片的增量
 * @param onPrepare - 「准备中」回调：拿到名字那一拍报一次，之后参数每长一段再报一次
 *   （名字与累积参数一起给，界面据此把半截命令显示到组头上）。**一片增量最多报一次**：
 *   名字与参数在同一片里到达时合并成一次，不先报旧文本再报新文本。
 */
export function applyToolCallDelta(
  calls: Map<number, ToolCall>,
  call: ToolCallDelta,
  onPrepare?: (name: string, argsText: string, index: number) => void,
): void {
  const id = typeof call.id === 'string' ? call.id : ''
  const name = typeof call.function?.name === 'string' ? call.function.name : ''
  const args = typeof call.function?.arguments === 'string' ? call.function.arguments : ''
  /**
   * 报「准备中」，同一份名字 + 截断后文本只报一次。
   *
   * 为什么去重：参数超过 {@link PREPARE_ARGS_MAX} 之后，后面每一片截出来的前缀完全一样，
   * 再报只是让每条事件都带 4KB 重复文本、每个快照都白重建一次（20KB 的补丁会白报几千次）。
   * 文本一变才报，频率就跟正文 delta 同量级。
   */
  const report = (target: ToolCall, index: number): void => {
    if (target.name === '') return
    const argsText = clipPrepareArgs(target.arguments)
    const previous = PREPARE_REPORTED.get(target)
    if (previous !== undefined && previous.name === target.name && previous.argsText === argsText) return
    PREPARE_REPORTED.set(target, { name: target.name, argsText })
    onPrepare?.(target.name, argsText, index)
  }
  const existing = calls.get(call.index)
  if (existing === undefined) {
    const created: ToolCall = { id, name, arguments: args }
    calls.set(call.index, created)
    // 首次拿到工具名就报一声「准备中」——参数这会儿多半还没开始到
    report(created, call.index)
    return
  }
  if (id !== '') existing.id = id
  // 名字也可能被分片切开：只在「从没有名字变成有名字」那一次改，值本身照旧记最新的
  if (name !== '') existing.name = name
  if (args !== '') existing.arguments += args
  // 名字与参数都在这一片里到达时，只报这一次（带的是合并后的最新文本）
  report(existing, call.index)
}

/** 发起一次流式对话（openai-completions 适配器的实现；经 LlmService.stream 派发）。 */
export async function streamChat(request: StreamRequest, handlers: StreamHandlers): Promise<StreamResult> {
  const attempts =
    request.retryAttempts !== undefined && Number.isFinite(request.retryAttempts) && request.retryAttempts > 0
      ? Math.min(Math.max(Math.round(request.retryAttempts), 1), 20)
      : readRetryAttempts()
  let attempt = 0
  for (;;) {
    attempt += 1
    try {
      return await streamOnce(request, handlers)
    } catch (error) {
      const retryable =
        attempt < attempts &&
        request.signal?.aborted !== true &&
        error instanceof LlmError &&
        // 408 = 请求超时（服务端排队没排上），与 429/5xx 一样值得再试（T33 纳入可重试清单）
        (error.retryable || (error.status !== undefined && (error.status === 408 || error.status === 429 || error.status >= 500)))
      if (!retryable) throw error
      // Retry-After 只在合理区间内作数：服务端说「30 秒后再来」时照等，这一轮就僵在那里
      // 十几秒没有任何反馈；按本地退避重试反而通常更快撞上已经空出来的容量。
      const asked = error.retryAfterMs
      const waitMs = asked !== undefined && asked > 0 && asked <= RETRY_MAX_DELAY_MS ? asked : retryDelayMs(attempt)
      handlers.onRetry?.(attempt, error instanceof Error ? error.message : String(error), {
        maxRetries: attempts - 1,
        delayMs: waitMs,
      })
      await delay(waitMs, request.signal)
    }
  }
}

async function streamOnce(request: StreamRequest, handlers: StreamHandlers): Promise<StreamResult> {
  // 工具孤儿是协议层面的硬伤（配不上对就 400），在这里——离 wire 最近的
  // 一站——统一守门，循环轮次与压缩等所有调用方都自动受益；剔了什么报给上层。
  const sanitized = sanitizeToolOrphansWithReport(request.messages)
  if (sanitized.report.droppedResults + sanitized.report.droppedCalls + sanitized.report.droppedMessages > 0) {
    handlers.onSanitize?.(sanitized.report)
  }
  const serialized = serializeMessages(sanitized.messages)
  const body: Record<string, unknown> = {
    model: request.model,
    // 消息按调用方给的原样发：历史里混进多条 system 的合并是 prompt 层的
    // 命名投影（fold-system）该做的事，协议适配器只认一条流水线形状。
    // 显式缓存断点只在端点声明支持时才打（缺省 false）：不开的端点走原路，
    // 请求体与以前逐字节相同——DeepSeek 系靠网关自动缓存，别动它。
    messages: request.cacheControl === true ? applyExplicitCache(serialized) : serialized,
    stream: true,
    stream_options: { include_usage: true },
  }
  if (request.tools !== undefined && request.tools.length > 0) {
    body.tools = request.tools.map((tool) => ({
      type: 'function',
      function: { name: tool.name, description: tool.description, parameters: tool.parameters },
    }))
  }
  if (request.maxTokens !== undefined) body.max_tokens = request.maxTokens
  if (request.temperature !== undefined) body.temperature = request.temperature
  if (request.thinking !== undefined) body.thinking = { type: request.thinking }
  if (request.reasoningEffort !== undefined) body.reasoning_effort = request.reasoningEffort

  // 建连与响应头阶段单独设超时（2026-09-29）：端点卡死不能把整轮拖成永久等待。
  // request.signal 的取消经桥接传进 controller，流读完才拆桥。
  const controller = new AbortController()
  const onOuterAbort = (): void => controller.abort()
  if (request.signal?.aborted === true) controller.abort()
  request.signal?.addEventListener('abort', onOuterAbort, { once: true })
  // 两条时限走同一处解析：环境变量 > config.yaml 的 llm 段 > 内置默认。
  const { connectMs: connectTimeoutMs, idleMs } = resolveTimeouts()
  const connectTimer = setTimeout(
    () => controller.abort(new LlmError(`连接超时（${Math.round(connectTimeoutMs / 1000)} 秒无响应）`, undefined, true)),
    connectTimeoutMs,
  )
  let response: Response
  try {
    response = await fetch(`${request.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${request.apiKey}`,
        // 端点点名要的归因头（当前只有 opencode Go：自标识 UA + 会话头）。
        // 不命中门控就是空表，别家端点发出去的头和以前逐字节一样。
        ...sessionAttributionHeaders(request.baseUrl, request.sessionId),
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    }).catch((error: unknown) => {
      // 连接超时是 LlmError（retryable），原样上抛给 streamChat 的重试环；其余按连接失败归一。
      if (error instanceof LlmError) throw error
      throw new LlmError(
        `连接失败：${error instanceof Error ? error.message : String(error)}`,
        undefined,
        true,
      )
    })
  } finally {
    clearTimeout(connectTimer)
  }

  // 成功与失败都先报一次：成功那半没有 LlmError 可以挂号，只能走这个回调
  const debug = requestDebugContext(response.headers)
  if (debug !== undefined) handlers.onRequestDebug?.(debug)

  if (!response.ok || response.body === null) {
    const detail = await response.text().catch(() => '')
    // 报文与追踪号一起给：用户把这一句原样贴过来，服务端就能按号查到那一次请求
    throw new LlmError(
      `HTTP ${response.status}${detail === '' ? '' : `：${detail.slice(0, 300)}`}${formatRequestDebug(debug)}`,
      response.status,
      false,
      retryAfterMs(response.headers.get('retry-after')),
      debug?.requestId,
    )
  }

  const result: StreamResult = {
    text: '',
    reasoning: '',
    toolCalls: [],
    usage: null,
    finishReason: null,
  }
  const callsByIndex = new Map<number, ToolCall>()

  // 打断时保留已收到的部分内容（半截回复对"取消后接着看"有价值）；
  // 一字节未得的中途取消则照常抛错。
  try {
    for await (const data of sseData(response.body, idleMs)) {
      if (data === '[DONE]') break
      let chunk: {
        choices?: {
          delta?: {
            content?: string | null
            reasoning_content?: string | null
            tool_calls?: { index: number; id?: string; function?: { name?: string; arguments?: string } }[]
          }
          finish_reason?: string | null
        }[]
        usage?: {
          prompt_tokens?: number
          completion_tokens?: number
          /** DeepSeek 系：前缀缓存命中 / 未命中的输入 tokens。 */
          prompt_cache_hit_tokens?: number
          prompt_cache_miss_tokens?: number
          /** OpenAI 系：缓存明细。 */
          prompt_tokens_details?: { cached_tokens?: number } | null
        } | null
      }
      try {
        chunk = JSON.parse(data)
      } catch {
        continue
      }
      const choice = chunk.choices?.[0]
      const delta = choice?.delta
      if (delta?.reasoning_content) {
        result.reasoning += delta.reasoning_content
        handlers.onDelta('reasoning', delta.reasoning_content)
      }
      if (delta?.content) {
        result.text += delta.content
        handlers.onDelta('text', delta.content)
      }
      for (const call of delta?.tool_calls ?? []) {
        applyToolCallDelta(callsByIndex, call, handlers.onToolPrepare)
      }
      if (choice?.finish_reason != null) result.finishReason = choice.finish_reason
      if (chunk.usage != null) {
        const input = chunk.usage.prompt_tokens ?? 0
        // 前缀缓存明细：DeepSeek 直接给 hit/miss 两个数；OpenAI 只给 cached_tokens，miss 自己减。
        const hit = chunk.usage.prompt_cache_hit_tokens ?? chunk.usage.prompt_tokens_details?.cached_tokens
        const miss = chunk.usage.prompt_cache_miss_tokens ?? (hit === undefined ? undefined : Math.max(input - hit, 0))
        result.usage = {
          inputTokens: input,
          outputTokens: chunk.usage.completion_tokens ?? 0,
          ...(hit === undefined ? {} : { cacheHitTokens: hit }),
          ...(miss === undefined ? {} : { cacheMissTokens: miss }),
        }
      }
    }
  } catch (error: unknown) {
    const partial = result.text !== '' || result.reasoning !== '' || callsByIndex.size > 0
    if (request.signal?.aborted !== true) {
      // T33：流中断分两半——一个字节都没收到的按「连接失败」在 streamChat 重试；
      // 已经收到内容的打包成 StreamInterruptedError 交上层落库，半截回复不能凭空消失。
      const message = error instanceof Error ? error.message : String(error)
      if (partial) {
        throw new StreamInterruptedError(`流中断：${message}`, {
          ...result,
          toolCalls: [...callsByIndex.entries()].sort(([a], [b]) => a - b).map(([, call]) => call),
        })
      }
      throw error instanceof LlmError
        ? new LlmError(error.message, error.status, true, error.retryAfterMs)
        : new LlmError(`流中断：${message}`, undefined, true)
    }
    if (!partial) throw error
    result.finishReason = 'aborted'
  } finally {
    request.signal?.removeEventListener('abort', onOuterAbort)
  }

  result.toolCalls = [...callsByIndex.entries()].sort(([a], [b]) => a - b).map(([, call]) => call)
  return result
}

/** assistant 消息重放：reasoning_content 回传保持模型思路连贯（dsh 同款）。 */
export function serializeMessages(messages: ChatMessage[]): unknown[] {
  return messages.map((message) => {
    // ts 是 dsc 自己记的时间戳（见 ChatMessage.ts）：协议里没这一项，
    // 整条透传会把它发给端点，挑字段的网关会判 400。其余字段照旧原样过，
    // 不动别的插件往消息上挂的东西。
    const wire: ChatMessage = { ...message }
    delete wire.ts
    delete wire.files
    delete wire.origin
    delete wire.contextKind
    delete wire.contextStates
    delete wire.contextView
    if (wire.role !== 'assistant') return wire
    return {
      role: wire.role,
      content: wire.content,
      ...(wire.reasoning_content !== undefined && wire.reasoning_content !== ''
        ? { reasoning_content: wire.reasoning_content }
        : {}),
      ...(wire.tool_calls !== undefined ? { tool_calls: wire.tool_calls } : {}),
    }
  })
}

/** 显式缓存断点的线上形状（Anthropic 系惯例）。 */
const EPHEMERAL = { type: 'ephemeral' } as const

/**
 * 给已经序列化的消息打**显式前缀缓存**断点：Anthropic 系把缓存范围记在内容块的
 * `cache_control: {type:'ephemeral'}` 上，命中到哪个块为止由它决定（ZCode 的做法：
 * 稳定 system 一个 + 对话末尾一个，正好两处）。dsc 的系统提示词是一整条（fold-system
 * 之后的形状），所以「稳定 / 动态」两个断点合并成头部这一个。
 *
 * 为什么单独一个函数而不是塞进 {@link serializeMessages}：只有**端点声明支持**时才该
 * 打点。不开显式缓存的端点（当前唯一的 DeepSeek 系路由）走的是原路，请求体逐字节不变；
 * 这条纪律由 `Request.cacheControl`（缺省 false）与探针钉死。
 *
 * 纯函数：不改输入数组与其中的消息对象，返回新数组。
 *
 * @param messages - {@link serializeMessages} 的输出（尚未 stringify）。
 * @returns 打了断点的新数组；没有可打点的消息（空数组 / 全是角色不支持的消息）时原样返回。
 */
export function applyExplicitCache(messages: unknown[]): unknown[] {
  if (messages.length === 0) return messages
  // 断点位置：头部第一条 system（稳定前缀）与最后一条（对话末尾，缓存到本轮为止）。
  const marks = new Set<number>([messages.length - 1])
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index] as { role?: unknown }
    if (message?.role === 'system') {
      marks.add(index)
      break
    }
  }
  return messages.map((message, index) => {
    if (!marks.has(index)) return message
    const wire = message as { content?: unknown }
    const content = wire.content
    if (typeof content === 'string' && content !== '') {
      // 字符串正文包成一个 text 块再挂断点：OpenAI 兼容网关认的是块形状。
      return { ...(message as object), content: [{ type: 'text', text: content, cache_control: EPHEMERAL }] }
    }
    if (Array.isArray(content) && content.length > 0) {
      // 已经是块数组（多模态）：断点挂在最后一块上，前面的块原样不动。
      const blocks = [...content]
      const lastBlock = blocks[blocks.length - 1] as { type?: unknown }
      blocks[blocks.length - 1] = { ...(lastBlock as object), cache_control: EPHEMERAL }
      return { ...(message as object), content: blocks }
    }
    // 没有正文（例如只有 tool_calls 的 assistant 条）就没处挂断点：这条不打，原样过。
    return message
  })
}

/** 连接超时（建连 + 响应头）：卡死的端点不能把整轮拖死。可被环境变量或 config.yaml 放大。 */
const CONNECT_TIMEOUT_MS = 30_000
/** 流空闲超时：这么久一个字节都没到就判服务端挂起（SSE 心跳也是字节，会重置计时）。 */
const STREAM_IDLE_TIMEOUT_MS = 180_000

/**
 * 环境变量这一层的超时：`DSC_LLM_CONNECT_TIMEOUT_MS` / `DSC_LLM_STREAM_IDLE_MS`（毫秒）。
 *
 * 为什么可配（「子代理很慢」查出来的那笔账）：端点连不上时，默认要等 30 秒 × 3 次重试
 * ≈ 90 秒，失败才浮到界面上——慢的不是界面，是这个等待。网络差的把他调小（例如 8 秒），
 * 失败与重试都来得快；内网慢端点可以调大。
 *
 * 每次调用现读（不在模块加载时读死）：读一次 `process.env` 是纳秒级，换来「改完环境变量
 * 不用重启内核」。一律夹在 1 秒 ~ 10 分钟之间——写出离谱的数也不会把端点等死或瞬间全失败。
 *
 * 配置那一层（`config.yaml` 的 `llm:` 段）在 {@link resolveTimeouts} 里叠上来：这里只管
 * 「这一次的环境变量说了什么」，没写就把 fallback 原样交回。
 */
export function readTimeoutMs(name: string, fallback: number): number {
  const raw = Number(process.env[name] ?? '')
  if (!Number.isFinite(raw) || raw <= 0) return fallback
  return Math.min(Math.max(Math.round(raw), 1_000), 600_000)
}

/**
 * 这一次请求的两条时限：环境变量 > `config.yaml` 的 `llm:` 段 > 内置默认。
 *
 * 为什么合到一处：以前建连与流空闲各写一条 `readTimeoutMs(...)`，加配置层时就会漏掉其中一条
 * （漏掉的后果是「改了配置没生效」这种最难查的毛病）。两条一起解析，一起用。
 */
export function resolveTimeouts(): { connectMs: number; idleMs: number } {
  const tuning = readLlmTuning()
  return {
    connectMs: readTimeoutMs('DSC_LLM_CONNECT_TIMEOUT_MS', tuning.connectTimeoutMs ?? CONNECT_TIMEOUT_MS),
    idleMs: readTimeoutMs('DSC_LLM_STREAM_IDLE_MS', tuning.streamIdleMs ?? STREAM_IDLE_TIMEOUT_MS),
  }
}

/** Retry-After 头：秒数或 HTTP 日期；认不出返回 undefined（封顶 2 分钟，防服务端给个大数）。 */
function retryAfterMs(value: string | null): number | undefined {
  if (value === null || value.trim() === '') return undefined
  const seconds = Number(value)
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 120_000)
  const at = Date.parse(value)
  if (!Number.isNaN(at)) return Math.min(Math.max(at - Date.now(), 0), 120_000)
  return undefined
}

/** 读一块流数据；超过 idleMs 一个字节都没到就算服务端挂起（LlmError，不重试）。 */
async function readWithTimeout<T>(readPromise: Promise<T>, idleMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const idle = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new LlmError(`流空闲超过 ${Math.round(idleMs / 1000)} 秒，判定服务端挂起`, undefined, false)),
      idleMs,
    )
  })
  try {
    return await Promise.race([readPromise, idle])
  } finally {
    clearTimeout(timer)
  }
}

/** 把 SSE 字节流切成 data 行。 */
async function* sseData(body: ReadableStream<Uint8Array>, idleMs: number): AsyncGenerator<string> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    for (;;) {
      const { done, value } = await readWithTimeout(reader.read(), idleMs)
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let newline = buffer.indexOf('\n')
      while (newline >= 0) {
        const line = buffer.slice(0, newline).replace(/\r$/, '')
        buffer = buffer.slice(newline + 1)
        if (line.startsWith('data:')) yield line.slice(5).trim()
        newline = buffer.indexOf('\n')
      }
    }
  } finally {
    // 提前结束（[DONE] 或出错）也把连接收掉：不 cancel 的话 socket 要挂到 GC 才释放。
    await reader.cancel(undefined).catch(() => {})
    reader.releaseLock()
  }
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer)
        reject(signal.reason)
      },
      { once: true },
    )
  })
}
