/**
 * dsh-sdk-bridge 的方法分发：一张「方法名 → 处理函数」的表，加上 JSON-RPC 错误口径。
 *
 * 这一层不认识 stdin / stdout，只拿得到 `replyResult` / `replyError` 两个动作，
 * 所以能单独读、单独改；传输细节在 `protocol.ts`，插件装配在 `index.ts`。
 *
 * 本批实现（设计 §4.1 / §4.2）：
 *   - `initialize`：记录参数、回 serverInfo；
 *   - `shutdown`：回 `{}`，然后请求传输层冲干净 stdout 退出；
 *   - `session/query`：先认四条命令（只落 `/compact`），其余按普通输入投递；
 *   - `session/prompt`：纯投递，不识别命令；
 *   - `session/resume`：按映射表恢复会话；
 *   - `session/wait`：**延迟回复**，等「turn-end 之后紧接一次 idle」（设计 §5.2）；
 *   - `session/working-directory/get`：只读当前会话的 cwd；
 *   - `session/working-directory/set`：直接回错误（目录是会话自己的数据，不能事后改）；
 *   - 其余方法一律 `-32601`。
 *
 * 观察链路（服务端通知，没有 id、不需要回复）：
 *   - `session.status`：`dsc/agent-status` 映射成 running / idle；
 *   - `session.query.completed`：`dsc/turn-end` 的 reason 加本轮最后的助手文本；
 *   - `session.event`：`ctx.transcript.subscribe` 的快照差分（设计 §5.1，字段是近似）。
 *
 * 反向请求（本层发帧、等客户端回，设计 §4.3 / §5.3）：
 *   - `approval/request`：`dsc/agent-status` 报 `awaiting-approval` 且卡在当前会话时发，
 *     结论回填 `ctx.approval.answer`；只有 `initialize.approvalRequests === true` 才接管；
 *   - `user-question/ask`：`dsc/changed` 时看 `ctx.ask.pendingQuestion()`，有卡就发，
 *     答案按题序逐题回填 `ctx.ask.answerQuestion`；只有 `capabilities.userQuestions === true` 才接管。
 *
 * @module @pneuma/dsh-sdk-bridge/handlers
 */
import { newMessageId, type SessionMap } from './session-map.js'

/**
 * `initialize` 回给客户端的 serverInfo。
 *
 * `name` 必须与 DSH SDK 里的常量逐字一致（设计 §4.1，`types.ts:6`）：改一个字母 SDK
 * 就不认这个 harness，且症状是「连上了但什么都没发生」，很难查。`version` 同样是
 * DSH 那边的约定值，不是本包 package.json 的版本。
 */
const SERVER_INFO = { name: 'deepseek-harness-sdk-runtime', version: '0.0.1' } as const

/** JSON-RPC 标准错误码：请求结构不对（本批「换了第二条会话」用它）。 */
const INVALID_REQUEST = -32600

/** JSON-RPC 标准错误码：方法不存在。 */
const METHOD_NOT_FOUND = -32601

/** JSON-RPC 标准错误码：参数不合法。 */
const INVALID_PARAMS = -32602

/** JSON-RPC 标准错误码：处理过程中出现未预期异常。 */
const INTERNAL_ERROR = -32603

/**
 * `initialize` 的参数形状：本批只记录不校验，所以七项全是可选的 `unknown`。
 *
 * 校验（cwd 是否存在、provider / model 是否可解析）与 `ctx.llm.setModel` 留到下一批；
 * 这里放宽成 `unknown` 是故意的——收窄成字符串就等于偷偷开始校验了。
 */
interface InitializeParams {
  cwd?: unknown
  provider?: unknown
  model?: unknown
  reasoningEffort?: unknown
  maxTokens?: unknown
  approvalRequests?: unknown
  capabilities?: unknown
}

/** agent 服务在本模块用到的那一面（结构类型，不 import 整个 services/types）。 */
interface AgentPort {
  followup(text: string, images?: string[], sessionId?: string): void
}

/** 会话服务在本模块用到的那一面。 */
interface SessionPort {
  open(filePath?: string, cwd?: string): Promise<void>
  current(): {
    readonly filePath: string
    readonly meta: { readonly id: string; readonly cwd: string }
  }
}

/** 压缩服务在本模块用到的那一面。 */
interface CompactPort {
  run(): Promise<void>
}

/**
 * 一张审批卡在本模块用到的那一面（`contract/approval.ts:50-86` 的投影）。
 *
 * 只读三样：`id` 用来去重（同一张卡只问一次）、`toolName` 与 `reason` 是 DSH 协议
 * 要求的两个展示字段。`argsSummary`、`risk` 这些不往客户端带——DSH 的 payload
 * 没有它们的位置，多塞字段只会让客户端不知道该信哪个。
 */
interface ApprovalViewLike {
  readonly id: string
  readonly toolName: string
  readonly reason: string
}

/**
 * 审批服务在本模块用到的那一面（`services/types.ts:256-264`）。
 *
 * `answer` 只声明本模块真的会传的两档：`allow-once` / `reject`。DSH 的应答值域
 * （`ApprovalAnswer` 只有 allowed-once / rejected / cancelled）里没有「本会话允许」
 * 与「永久允许」，所以这里不暴露那两个口子，也就不存在「客户端偷偷放行到永久」。
 */
interface ApprovalPort {
  pendingView(): ApprovalViewLike | null
  answer(answer: 'allow-once' | 'reject'): void
}

/** 一道题在本模块用到的那一面（`contract/task.ts:203-214`）。 */
interface AskQuestionLike {
  readonly question: string
  readonly header?: string
  readonly options: readonly { readonly label: string }[]
  readonly multiSelect: boolean
  readonly allowFreeText: boolean
}

/** 一张提问卡在本模块用到的那一面（`contract/task.ts:226-236`）。 */
interface AskViewLike extends AskQuestionLike {
  readonly id: string
  /** 这一批的全部题目；老会话回放里没有，退回单题字段。 */
  readonly questions?: readonly AskQuestionLike[]
}

/** 提问服务在本模块用到的那一面（`services/types.ts:405-417`）。 */
interface AskPort {
  pendingQuestion(): AskViewLike | null
  answerQuestion(answer: string): void
}

/**
 * 一轮结束时 `dsc/turn-end` 带回的原因（`types.ts:1837`），与 `TurnEndReason`
 * （`contract/transcript.ts:288`）同一个值域。DSH 那边叫 finishReason，这里不另造词。
 */
type FinishReason = 'completed' | 'aborted' | 'error'

/**
 * 回合事件的会话归属（`TurnSignal` 的结构面，`types.ts:101-106`）。
 *
 * 判「是不是本进程那一条会话」看 `sessionPath`：它和会话映射表里存的 jsonl 路径
 * 同一个口径。`sessionId` 是 numa 的 `meta.id`，不是客户端给的那个不透明字符串，
 * 两者不能混用。
 */
interface TurnSignalLike {
  readonly sessionId: string
  readonly sessionPath: string
}

/** 跨会话运行状态的变化（`AgentStatusPayload` 的结构面，`types.ts:109-114`）。 */
interface AgentStatusLike {
  readonly sessionId: string
  readonly path: string
  readonly state: 'working' | 'awaiting-approval' | 'idle'
}

/**
 * 转录条目在本模块用到的那一面。
 *
 * 为什么不声明整个 `TranscriptEntry`：这里只读 `id`（差分）、`kind`（事件类型）、
 * `ts`、`text` 与 `images` 的**数量**。条目里还有图片 base64、工具调用全量结果这类
 * 大字段，把它们收进类型就会诱使后来的人整条塞进事件载荷，stdout 当场被撑爆。
 */
interface TranscriptEntryLike {
  readonly kind: string
  readonly id: number
  readonly ts?: number
  readonly text?: string
  readonly images?: readonly string[]
}

/** 转录服务在本模块用到的那一面（`services/types.ts:780-781`）。 */
interface TranscriptPort {
  /** 快照变化时回调；返回退订函数。 */
  subscribe(listener: () => void): () => void
  /** 当前快照（这里只读 `entries`）。 */
  getSnapshot(): { readonly entries: readonly TranscriptEntryLike[] }
}

/**
 * 宿主事件订阅口。
 *
 * 不直接收 `ctx.on`：cordis 的 `on` 是按事件名索引的泛型，塞进结构类型要层层断言；
 * `index.ts` 按两个具体事件名各包一层，类型在这里就收窄成实际用到的两根线。
 */
export interface EventPort {
  /** 一轮结束（agent 插件发出）。 */
  onTurnEnd(listener: (reason: FinishReason, signal: TurnSignalLike) => void): () => void
  /** 某个会话的运行状态变了（agent / 审批 / 提问插件发出）。 */
  onAgentStatus(listener: (payload: AgentStatusLike) => void): () => void
  /** 任何影响快照的变化（`types.ts:1778`）：提问卡出现 / 撤掉都靠它发现。 */
  onChanged(listener: () => void): () => void
}

/** `session.event` 里正文的截断长度：够客户端做进度展示，又不把一帧撑到几十 KB。 */
const EVENT_TEXT_LIMIT = 2000

/**
 * `session/wait` 的兜底上限（毫秒）。
 *
 * DSH 协议没有 cancel 方法（设计 §5.5），客户端放弃等待时 bridge 收不到任何信号，
 * 所以必须有上限：宁可回一条错误，也不把请求 id 永久挂在进程里。
 */
const WAIT_TIMEOUT_MS = 30 * 60 * 1000

/** 还挂着的一条 `session/wait`。 */
interface PendingWait {
  /** 客户端给的请求 id：完成时原样带回。 */
  readonly id: unknown
  /** 等的是哪条会话（客户端给的 DSH sessionId）。 */
  readonly sessionId: string
  /** 兜底定时器。先塞 null 再赋值：闭包里要拿得到 waiter 本身。 */
  timer: NodeJS.Timeout | null
}

/**
 * 建 handlers 需要的全部依赖。
 */
export interface HandlerDeps {
  /** 投递用户输入（`ctx.agent`）。 */
  readonly agent: AgentPort
  /** 新建 / 恢复会话（`ctx.session`）。 */
  readonly session: SessionPort
  /** 手动压缩（`ctx.compact`）。 */
  readonly compact: CompactPort
  /** 当前会话的转录快照（`ctx.transcript`）。 */
  readonly transcript: TranscriptPort
  /** 审批卡（`ctx.approval`）：读挂起的卡、回填结论。 */
  readonly approval: ApprovalPort
  /** 模型提问卡（`ctx.ask`）：读挂起的卡、逐题回填答案。 */
  readonly ask: AskPort
  /** 宿主事件订阅（`ctx.on` 的三根线）。 */
  readonly events: EventPort
  /** 会话映射表。 */
  readonly sessions: SessionMap
  /** 回成功响应。 */
  replyResult(id: unknown, result: unknown): void
  /** 回错误响应。 */
  replyError(id: unknown, code: number, message: string): void
  /**
   * 发一条服务端通知（JSON-RPC 通知帧：只有 method 与 params，没有 id）。
   *
   * 为什么不把 `transport.send` 整个传进来：这一层不该有「发什么帧形状」的选择权，
   * `index.ts` 把 `transport.send` 包成这个窄接口，帧头（`jsonrpc`）只在一处决定。
   */
  notify(method: string, params: unknown): void
  /**
   * 向客户端发一条**反向请求**并等它回应（审批 / 提问）。
   *
   * 与 `notify` 分开：通知是「说完就走」，反向请求要一个 Promise 等同一 id 的响应。
   * 帧形状（`jsonrpc`、id 号段、超时、退出时统一 reject）都由 `protocol.ts` 决定，
   * 这一层只说「问哪个 method、带什么 params」。
   */
  request(method: string, params: unknown): Promise<unknown>
  /** 冲干净 stdout 后退出（`shutdown` 用）。 */
  shutdown(): void
}

/** 分发器。 */
export interface BridgeHandlers {
  /**
   * 处理一条请求。
   *
   * @returns 方法是否被识别。未识别时**已经**回过 -32601，调用方不必再回。
   */
  handle(method: string, params: unknown, id: unknown): boolean
  /**
   * 退订全部宿主事件、撤掉还挂着的等待定时器。
   *
   * 插件卸载时由 `index.ts` 的清理函数调用。不撤的话，热停用之后 bridge 会继续
   * 往已经交回去的 stdio 写通知；定时器不撤，一个挂着的 wait 还能在 30 分钟后
   * 往一个已经不属于它的 stdout 写错误帧。
   */
  dispose(): void
}

/** 带 JSON-RPC 错误码的异常：处理方法 throw 它，分发器负责翻成错误帧。 */
class BridgeError extends Error {
  constructor(
    /** 要回给客户端的 JSON-RPC 错误码。 */
    readonly code: number,
    message: string,
  ) {
    super(message)
    this.name = 'BridgeError'
  }
}

/** 方法处理函数：同步返回或异步返回都行，分发器统一兜异常。 */
type MethodHandler = (params: unknown, id: unknown) => void | Promise<void>

/**
 * 取参数对象；不是对象就按空对象处理（由各处理函数按需报参数错误）。
 *
 * @param params - JSON-RPC 的 `params`。
 */
function readParams(params: unknown): Record<string, unknown> {
  if (params === null || typeof params !== 'object' || Array.isArray(params)) return {}
  return params as Record<string, unknown>
}

/**
 * 取必填的 `sessionId`。
 *
 * @param params - JSON-RPC 的 `params`。
 * @throws BridgeError(-32602) 缺失或不是非空字符串。
 */
function requireSessionId(params: unknown): string {
  const sessionId = readParams(params).sessionId
  if (typeof sessionId !== 'string' || sessionId === '') {
    throw new BridgeError(INVALID_PARAMS, 'params.sessionId 必须是非空字符串')
  }
  return sessionId
}

/**
 * 截断事件正文。
 *
 * 为什么必须截：条目正文可以是整篇助手回复，`session.event` 是逐条发的，客户端
 * 拿它做进度展示而不是正文传输（正文由 `session.query.completed` 的 finalResponse
 * 与它自己的历史补全）。不截的话一轮长回复能把 stdout 顶到几百 KB。
 *
 * @param text - 条目原文。
 * @returns 最多 `EVENT_TEXT_LIMIT` 个字符，超了补一个省略号。
 */
function truncateEventText(text: string): string {
  return text.length <= EVENT_TEXT_LIMIT ? text : `${text.slice(0, EVENT_TEXT_LIMIT)}…`
}

/**
 * 把一条转录条目包成 `session.event` 的载荷（近似映射，理由见 `createHandlers` 里的
 * `emitNewEntries`）。
 *
 * @param entry - 快照里的一条条目。
 * @returns 只带差分与展示需要的最小字段：类型、id、时间、截断正文、图片**数量**。
 */
function eventPayloadOf(entry: TranscriptEntryLike): Record<string, unknown> {
  const event: Record<string, unknown> = {
    type: 'transcript',
    entryKind: entry.kind,
    entryId: entry.id,
  }
  if (entry.ts !== undefined) event.ts = entry.ts
  if (typeof entry.text === 'string') event.text = truncateEventText(entry.text)
  // 图片只报数量：图片是 data URL 或附件引用，原样带出去会把 stdout 撑爆。
  if (entry.images !== undefined) event.imageCount = entry.images.length
  return event
}

/**
 * 一组条目里最大的结算 id（只看正整数）。
 *
 * 负数是流式临时条目（`adapter/transcript.ts:239` 的 liveEntries）：它们每帧都可能
 * 重新编号、内容还在变，拿来差分只会把同一段话发很多遍。结算后的条目才是正整数，
 * 差分只认它。
 *
 * @param entries - 快照条目。
 * @returns 最大正整数 id；一条都没有返回 0。
 */
function highestEntryId(entries: readonly TranscriptEntryLike[]): number {
  let highest = 0
  for (const entry of entries) if (entry.id > highest) highest = entry.id
  return highest
}

/**
 * 把内容块拆成「文本 + 图片 data URL」。
 *
 * 只认 `type === 'text'`（取 `text`）与 `type === 'image'` 两类；其余块（工具结果、
 * 文件引用……）本批直接跳过——`followup()` 只接文本和图片（`types.ts:873`）。
 *
 * 图片块的形状兼容三种写法（DSH SDK 没把类型装进本仓库，只能按协议常见形状收）：
 *   1. `{ type:'image', dataUrl }` / `{ type:'image', url }`：已经是完整 URL；
 *   2. `{ type:'image', source:{ type:'base64', mediaType, data } }`：拼成 data URL；
 *   3. `{ type:'image', mediaType, data }`：同上，扁平写法。
 *
 * @param blocks - `params.contentBlocks`（未知类型）。
 * @returns 拼接后的文本与图片 data URL 清单。
 */
function collectInput(blocks: unknown): { text: string; images: string[] } {
  if (!Array.isArray(blocks)) return { text: '', images: [] }
  const texts: string[] = []
  const images: string[] = []
  for (const raw of blocks) {
    if (raw === null || typeof raw !== 'object') continue
    const block = raw as Record<string, unknown>
    if (block.type === 'text' && typeof block.text === 'string') {
      texts.push(block.text)
      continue
    }
    if (block.type === 'image') {
      const url = imageUrlOf(block)
      if (url !== undefined) images.push(url)
    }
  }
  return { text: texts.join('\n'), images }
}

/**
 * 从一个图片块里取 data URL。
 *
 * @param block - 已确认为对象的图片块。
 * @returns 可用作 `followup` 图片参数的 URL；认不出形状返回 undefined。
 */
function imageUrlOf(block: Record<string, unknown>): string | undefined {
  if (typeof block.dataUrl === 'string' && block.dataUrl !== '') return block.dataUrl
  if (typeof block.url === 'string' && block.url !== '') return block.url
  if (typeof block.data === 'string' && block.data !== '') {
    const mediaType = typeof block.mediaType === 'string' ? block.mediaType : 'image/png'
    return `data:${mediaType};base64,${block.data}`
  }
  const source = block.source
  if (source === null || typeof source !== 'object') return undefined
  const inner = source as Record<string, unknown>
  if (inner.type === 'base64' && typeof inner.data === 'string' && inner.data !== '') {
    const mediaType = typeof inner.mediaType === 'string' ? inner.mediaType : 'image/png'
    return `data:${mediaType};base64,${inner.data}`
  }
  if (inner.type === 'url' && typeof inner.url === 'string' && inner.url !== '') return inner.url
  return undefined
}

/** `session/query` 认的四条命令。 */
type CommandName = 'compact' | 'permission' | 'plan' | 'goal'

/**
 * 四条命令的识别规则：只认出现在**文本开头**的那一个词，后面必须跟空白或行尾。
 *
 * 为什么只认这四条：DSH 的 `session/query` 只路由这四条（设计 §4.1 / §7.4），
 * 别的斜杠开头的内容一律当普通文本投给模型，不能自作主张拦下来。
 */
const COMMANDS: readonly { name: CommandName; pattern: RegExp }[] = [
  { name: 'compact', pattern: /^\/compact(?:\s|$)/ },
  { name: 'permission', pattern: /^\/permission(?:\s|$)/ },
  { name: 'plan', pattern: /^\/plan(?:\s|$)/ },
  { name: 'goal', pattern: /^\/goal(?:\s|$)/ },
]

/**
 * 判断一段输入是不是四条命令之一。
 *
 * @param text - 用户输入的完整文本。
 * @returns 命令名；不是命令返回 null。
 */
function matchCommand(text: string): CommandName | null {
  for (const command of COMMANDS) {
    if (command.pattern.test(text)) return command.name
  }
  return null
}

/**
 * 把异常拼成一句人话（只进 stderr，不往客户端泄堆栈）。
 *
 * @param error - 任意异常 / 拒因。
 */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 一条客户端答案 → 交回 numa 的字符串。
 *
 * 口径与界面一致（`ui-prompt/ui.tsx:827-831`）：写了自由文本就用它，否则多选项用
 * 「、」连起来。两样都没有时交空串——不替用户编一句「跳过」，那是界面层的话术。
 *
 * @param answer - 客户端 `answers` 数组里的一项（形状未知，逐字段收）。
 */
function answerTextOf(answer: unknown): string {
  if (answer === null || typeof answer !== 'object') return ''
  const record = answer as Record<string, unknown>
  const custom = typeof record.custom === 'string' ? record.custom.trim() : ''
  if (custom !== '') return custom
  if (!Array.isArray(record.selected)) return ''
  return record.selected.filter((item): item is string => typeof item === 'string').join('、')
}

/**
 * 建方法分发表。
 *
 * @param deps - 服务面、事件订阅口与两个回复动作。
 * @returns `{ handle, dispose }`；handle 未识别方法时自己回 -32601。
 */
export function createHandlers(deps: HandlerDeps): BridgeHandlers {
  /** `initialize` 记下的会话参数（本批只记录，不参与任何判断）。 */
  let sessionParams: InitializeParams | null = null

  /**
   * `initialize` 声明的两项能力开关。
   *
   * 两个方向都遵守同一条规矩：客户端没声明「我能收这类请求」，bridge 就不抢宿主
   * 界面（TUI / 桌面）的应答链——否则一张卡会被两边同时答，答案还会互相盖掉。
   */
  let approvalRequestsEnabled = false
  let userQuestionsEnabled = false

  /**
   * 收下 `initialize` 的参数：本批只记录不校验。
   *
   * 参数缺失、类型不对都不报错——校验是下一批的事，这一批回一个合法的 serverInfo
   * 就够客户端把会话建起来。记录下来的值下一批直接接着用。
   */
  const recordInitialize = (params: unknown): void => {
    const source = readParams(params)
    sessionParams = {
      cwd: source.cwd,
      provider: source.provider,
      model: source.model,
      reasoningEffort: source.reasoningEffort,
      maxTokens: source.maxTokens,
      approvalRequests: source.approvalRequests,
      capabilities: source.capabilities,
    }
    // 只有明确的 true 才算能力声明；缺省、false、字符串 'true' 都不接管。
    approvalRequestsEnabled = source.approvalRequests === true
    const capabilities = source.capabilities
    userQuestionsEnabled =
      capabilities !== null && typeof capabilities === 'object' && !Array.isArray(capabilities)
        ? (capabilities as Record<string, unknown>).userQuestions === true
        : false
    // 排障用的一行，只走 stderr：stdout 混进日志，SDK 那边整帧解析就失败了。
    process.stderr.write(`[dsh-sdk-bridge] initialize ${JSON.stringify(sessionParams)}\n`)
  }

  /**
   * 确保 `sessionId` 已绑定到本进程唯一的会话。
   *
   * 一进程一会话的约束（设计 §7.1）：审批卡只对当前查看的会话可见，所以 bridge
   * 不能悄悄切会话——那样审批卡会对不上号。于是：
   *   - 第一次见到某个 id：`ctx.session.open(undefined)` 新建会话，记下 `current().filePath`；
   *   - 同一个 id 再来：直接用映射表；
   *   - 不同 id：回 -32600，不新建第二条。
   *
   * @param sessionId - 客户端给的会话 id。
   * @throws BridgeError(-32600) 已绑定另一条会话。
   */
  const ensureSession = async (sessionId: string): Promise<void> => {
    if (deps.sessions.filePathFor(sessionId) !== undefined) return
    const sole = deps.sessions.soleSessionId()
    if (sole !== undefined) {
      throw new BridgeError(
        INVALID_REQUEST,
        `本进程只支持一条会话：已绑定 ${sole}，不能再开 ${sessionId}（审批卡只对当前会话可见，见设计 §7.1）`,
      )
    }
    await deps.session.open(undefined)
    deps.sessions.bind(sessionId, deps.session.current().filePath)
  }

  /**
   * 投递一条输入。
   *
   * 为什么第三个参数传 `current().meta.id` 而不是客户端的 `sessionId`：
   * `agent.followup` 的 `sessionId` 参数要的是 numa 的 `meta.id`（`types.ts:866-867`），
   * 客户端给的是不透明字符串（比如 `"s1"`），直接传过去会查不到常驻 agent、消息落到
   * 休眠投递分支并被丢弃。一进程一会话，`current()` 就是刚 ensure 过的那条。
   *
   * @returns 造好并记下的 messageId。
   */
  const deliver = (sessionId: string, text: string, images: string[]): string => {
    const messageId = newMessageId()
    const target = deps.session.current().meta.id
    deps.agent.followup(text, images.length > 0 ? images : undefined, target)
    deps.sessions.rememberMessageId(sessionId, messageId)
    return messageId
  }

  /**
   * 一条会话的归属换算：numa 的 jsonl 路径 → 客户端给的 DSH sessionId。
   *
   * 一进程一会话，所以只有「就是表里那一条」才返回 id，其余（后台常驻 agent、
   * 队友会话）一律 undefined——它们的载荷不属于这个 bridge 的客户端。
   *
   * @param sessionPath - 事件里带的会话 jsonl 路径（`TurnSignal.sessionPath` / `AgentStatusPayload.path`）。
   */
  const boundSessionId = (sessionPath: string): string | undefined => {
    const sole = deps.sessions.soleSessionId()
    if (sole === undefined) return undefined
    return deps.sessions.filePathFor(sole) === sessionPath ? sole : undefined
  }

  /**
   * 本轮最后的助手文本。
   *
   * 从条目尾部往前收 `kind === 'text'`，碰到最近的 user 条目才停。近似之处照实写：
   *   - 一轮里调过工具时，前面那些「我先去看看」式的过程正文也会被拼进来；DSH 才
   *     分得清「阶段收尾」与「过程正文」，本批不按 `process` 字段过滤（P2 可加）。
   *   - 只收正整数 id 的结算条目：正在流式输出的临时条目（负数 id）马上会被定稿
   *     条目替换，拼进来就是同一段话出现两遍。
   *
   * @returns 拼接后的文本；一条都没有返回空串。
   */
  const lastAssistantText = (): string => {
    const entries = deps.transcript.getSnapshot().entries
    const parts: string[] = []
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const entry = entries[index]
      if (entry === undefined) continue
      if (entry.kind === 'user') break
      if (entry.kind === 'text' && entry.id > 0 && typeof entry.text === 'string') parts.push(entry.text)
    }
    return parts.reverse().join('\n\n')
  }

  /** 还挂着的 `session/wait`，一条一个 id、一个定时器。 */
  const pendingWaits: PendingWait[] = []

  /**
   * 这条会话上挂着的等待全部回 `{}`。
   *
   * 多个 wait 同时挂时各自回各自的 id：客户端可能对同一条会话同时等「本轮结束」
   * 与「整条会话空闲」，两个请求的 id 不同，必须分别应答。
   */
  const settleWaits = (sessionId: string): void => {
    for (let index = pendingWaits.length - 1; index >= 0; index -= 1) {
      const waiter = pendingWaits[index]
      if (waiter === undefined || waiter.sessionId !== sessionId) continue
      pendingWaits.splice(index, 1)
      if (waiter.timer !== null) clearTimeout(waiter.timer)
      deps.replyResult(waiter.id, {})
    }
  }

  /** 超时：摘掉一条等待并回错误（用 -32603，DSH 协议没有专门的超时码）。 */
  const expireWait = (waiter: PendingWait): void => {
    const at = pendingWaits.indexOf(waiter)
    if (at < 0) return
    pendingWaits.splice(at, 1)
    if (waiter.timer !== null) clearTimeout(waiter.timer)
    deps.replyError(
      waiter.id,
      INTERNAL_ERROR,
      `session/wait 超时：${String(WAIT_TIMEOUT_MS / 60_000)} 分钟内没等到 turn-end 之后的 idle`,
    )
  }

  /**
   * 已经收到 turn-end、正在等 idle 的那条会话（jsonl 路径）。
   *
   * 一进程一会话，所以单个变量够用；用路径而不是 DSH id，是因为事件里给的本来就是
   * 路径，少一次反向查表。
   */
  let turnEndedPath: string | null = null

  /**
   * `dsc/turn-end`：发 `session.query.completed`，并记下「这一轮结束了」。
   *
   * 只记这一件事还不够（目标续跑、插话会接着开下一轮），要等随后那条 `idle`
   * 才算完；判定集中写在 `handleAgentStatus` 里（设计 §5.2）。
   */
  const handleTurnEnd = (reason: FinishReason, signal: TurnSignalLike): void => {
    const sessionId = boundSessionId(signal.sessionPath)
    if (sessionId === undefined) return
    turnEndedPath = signal.sessionPath
    deps.notify('session.query.completed', {
      sessionId,
      // DSH 叫 commandId，numa 没有「命令执行」这个概念（真实的命令 id 只在
      // `/compact` 那条路径上由 bridge 现造）。这里拿最近一次投递的 messageId 顶替，
      // 是近似不是等价：它对得上「哪一次 query 引发了这一轮」，但不是 DSH 的 commandId。
      // 从没投递过（或只发过 /compact）时给空串。
      commandId: deps.sessions.lastMessageIdFor(sessionId) ?? '',
      finalResponse: lastAssistantText(),
      finishReason: reason,
    })
  }

  /**
   * 上一次已经把审批卡发给客户端的卡 id（没有卡时 null）。
   *
   * 为什么按 id 去重：审批插件在同一张卡的存活期里可能重复报 `awaiting-approval`
   * （重新挂起、切换视图回来），按 id 记住「这一张已经问过」，同一张卡就不会问两遍；
   * 换一张卡（新 id）照常发。
   */
  let approvalCardId: string | null = null

  /** 「没声明审批能力」这条提示只打一次，免得每张卡刷一行。 */
  let approvalSkipLogged = false

  /**
   * 客户端回的审批结论 → numa 的应答词。
   *
   * DSH 只给三档：`allowed-once` / `rejected` / `cancelled`。numa 的 `ApprovalAnswer`
   * 有 `allow-once` / `allow-session` / `allow-always` / `reject` 四档，这里只用前两档的
   * 语义——「这一次放行」与「拒」，多出来的授权档位不替用户选。
   *
   * @param raw - `approval/request` 的响应 `result`。
   * @returns 交给 `ctx.approval.answer` 的词；认不出来按拒（绝不默认放行）。
   */
  const approvalAnswerOf = (raw: unknown): 'allow-once' | 'reject' => {
    const outcome = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>).outcome : undefined
    if (outcome === 'allowed-once') return 'allow-once'
    if (outcome === 'cancelled') {
      // 取消不是拒绝：客户端主动撤了这张卡，审计里要能分清这两种，所以留一行 stderr。
      process.stderr.write('[dsh-sdk-bridge] 审批被客户端取消（cancelled），按拒绝回填\n')
      return 'reject'
    }
    if (outcome !== 'rejected') {
      process.stderr.write(`[dsh-sdk-bridge] 审批应答不认识：${JSON.stringify(outcome)}，按拒绝回填\n`)
    }
    return 'reject'
  }

  /**
   * 有审批卡等着：发 `approval/request`，拿到结论后回填 `ctx.approval.answer`。
   *
   * 为什么卡内容现取 `pendingView()`：`dsc/agent-status` 只报「在等审批」，卡上的工具名
   * 与原因只有审批服务知道；现取也保证发给客户端的那张与用户界面上那张是同一张
   * （`pendingView()` 与 `answer()` 同口径，`approval/index.ts:1460-1480`）。
   */
  const requestApproval = async (sessionId: string): Promise<void> => {
    const view = deps.approval.pendingView()
    // 同一个 awaiting-approval 也可能是 ask 插件报的（`ask/index.ts:193`），
    // 那时没有审批卡，pendingView() 为 null，什么都不发。
    if (view === null || view.id === approvalCardId) return
    approvalCardId = view.id
    try {
      const raw = await deps.request('approval/request', {
        sessionId,
        toolName: view.toolName,
        reason: view.reason,
      })
      deps.approval.answer(approvalAnswerOf(raw))
    } catch (error) {
      // 超时、客户端中途断开：卡还在等，但这一轮已经没法替它回答了。
      // 不清 approvalCardId——同一张卡不再重发，避免把一张卡问成两张。
      process.stderr.write(`[dsh-sdk-bridge] approval/request 失败：${messageOf(error)}\n`)
    }
  }

  /**
   * `dsc/agent-status`：映射成 `session.status`；判 `session/wait` 的完成条件；
   * 顺带把「在等审批」转成反向请求 `approval/request`。
   *
   * 只认本进程那一条会话（映射表里的 jsonl 路径）；别的会话的载荷直接忽略——
   * 它们的 idle 不代表这个客户端等的那一轮结束（设计 §7.1 的一进程一会话）。
   */
  const handleAgentStatus = (payload: AgentStatusLike): void => {
    const sessionId = boundSessionId(payload.path)
    if (sessionId === undefined) return
    deps.notify('session.status', {
      sessionId,
      // working 与 awaiting-approval 对客户端都是「还在跑」：卡在审批上也还没结束；
      // 只有 idle 是这一轮真的停了。
      status: payload.state === 'idle' ? 'idle' : 'running',
    })
    if (payload.state === 'awaiting-approval') {
      // 客户端声明了 approvalRequests 才接管；没声明就保持宿主界面应答，只提示一次。
      if (approvalRequestsEnabled) void requestApproval(sessionId)
      else if (!approvalSkipLogged) {
        approvalSkipLogged = true
        process.stderr.write(
          '[dsh-sdk-bridge] initialize 没声明 approvalRequests：审批卡仍由宿主界面应答，bridge 不发 approval/request\n',
        )
      }
      return
    }
    if (payload.state !== 'idle') return
    // 完成条件：这一轮已经 turn-end，紧接着同一个会话报 idle。只看 turn-end 会在
    // 「续跑 / 插话还有下一轮」时提前放行，所以两件事缺一不可。
    if (turnEndedPath !== payload.path) return
    turnEndedPath = null
    settleWaits(sessionId)
  }

  /**
   * 上一次已经把提问卡发给客户端的卡 id（没有卡时 null），理由同 `approvalCardId`。
   *
   * 为什么提问不复用「卡里还有几题没答」来去重：`answerQuestion` 是逐题收的，交了
   * 第 1 题之后卡还在、`id` 不变；按 id 记住就只问一遍。
   */
  let questionCardId: string | null = null

  /**
   * 把 `AskUserView` 归一成客户端要的题目数组。
   *
   * 有 `questions` 就用它；老会话回放里的视图只有单题字段，那就把 `view` 自己包成一条
   * （契约就是这么写的：`contract/task.ts:216-236` 说单题字段是第 1 题的投影）。
   *
   * @param view - 挂起的提问卡。
   * @returns 只带协议要的字段：题干、题头（可选）、选项标签、两档开关。
   */
  const questionsOf = (view: AskViewLike): Array<Record<string, unknown>> => {
    const items = view.questions !== undefined && view.questions.length > 0 ? view.questions : [view]
    return items.map((item) => {
      const question: Record<string, unknown> = {
        question: item.question,
        options: item.options.map((option) => ({ label: option.label })),
        multiSelect: item.multiSelect,
        allowFreeText: item.allowFreeText,
      }
      if (item.header !== undefined) question.header = item.header
      return question
    })
  }

  /**
   * 有一张提问卡等着：发 `user-question/ask`，答案按题序逐题回填。
   *
   * `ctx.ask.answerQuestion` 一次收一题（`services/types.ts:416`：第 1 次调解决第 1 题），
   * 所以这里按题目顺序把 `answers` 拼成字符串逐个交回去。客户端少答的题交空串，
   * 让整张卡落地——不交的话模型要等满提问插件的超时才拿到结果。
   */
  const requestUserQuestion = async (sessionId: string, view: AskViewLike): Promise<void> => {
    const questions = questionsOf(view)
    try {
      const raw = await deps.request('user-question/ask', { requestId: view.id, sessionId, questions })
      const reply = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
      if (reply.cancelled === true) {
        // 取消不叫「没答案」：不回填任何一题，让提问插件按自己的中断 / 超时路径收尾。
        process.stderr.write('[dsh-sdk-bridge] 提问被客户端取消（cancelled），不回填答案\n')
        return
      }
      const answers = Array.isArray(reply.answers) ? reply.answers : []
      for (let at = 0; at < questions.length; at += 1) {
        deps.ask.answerQuestion(answerTextOf(answers[at]))
      }
    } catch (error) {
      process.stderr.write(`[dsh-sdk-bridge] user-question/ask 失败：${messageOf(error)}\n`)
    }
  }

  /**
   * 快照变化（`dsc/changed`）：有提问卡且还没为这张卡发过请求，就发 `user-question/ask`。
   *
   * 为什么挂在 `dsc/changed` 而不是 `dsc/agent-status`：`dsc/changed` 是「快照变了」的
   * 总信号，ask 插件挂卡 / 收卡都会发（`ask/index.ts:127` 的 `touch`），比状态事件更全；
   * 而且这条线本来就只做「读一眼快照」的轻活，没卡就直接返回。
   */
  const handleChanged = (): void => {
    if (!userQuestionsEnabled) return
    const sessionId = deps.sessions.soleSessionId()
    // 还没有客户端会话（没人调过 session/query）：这张卡不属于任何 DSH 会话，不发。
    if (sessionId === undefined) return
    const view = deps.ask.pendingQuestion()
    if (view === null || view.id === questionCardId) return
    questionCardId = view.id
    void requestUserQuestion(sessionId, view)
  }

  /**
   * `session.event` 的差分基线：已经发出去过的最大结算条目 id。
   *
   * 挂载前先取一次当前快照当基线：挂载那一刻已经写进转录的「已挂载」通知不是
   * 客户端的事件，不能一连上就把它推过去。
   */
  let lastEntryId = highestEntryId(deps.transcript.getSnapshot().entries)

  /**
   * 快照差分：把 id 比上次更大的条目逐个包成 `session.event` 发出去（设计 §5.1）。
   *
   * **这不是 DSH 原生的 SessionEvent**：numa 只有 80ms 节流的全量快照
   * （`host-stdio/README.md:19`），拿不到 delta 流，字段是近似映射：
   *   - `entryKind` / `entryId` 直接来自快照条目（`contract/transcript.ts:145-278`）；
   *   - `text` 截断到 2000 字符，图片只报数量（绝不带 base64）；
   *   - 结算条目的 id 在开新会话时会从 1 重来（`adapter/transcript.ts:310-317` 的
   *     `clear()`），所以 id 回落时只把基线压回去；**已知近似**：`session/resume`
   *     之后重放出来的历史条目会以「新 id」出现，按 id 差分认不出「重放」与
   *     「新事件」，它们会被当成事件再发一遍（客户端应把 `entryId` 当相对序，
   *     而不是当「这条以前没发过」的证明）。
   *   - 同一帧快照里新增的多条按 id 顺序逐条发，客户端据 `entryId` 去重与排序。
   */
  const emitNewEntries = (): void => {
    // 还没有客户端会话（没人调过 session/query）：条目不属于任何人，先不发。
    const sessionId = deps.sessions.soleSessionId()
    if (sessionId === undefined) return
    const entries = deps.transcript.getSnapshot().entries
    const highest = highestEntryId(entries)
    if (highest < lastEntryId) {
      // 会话被换过（或恢复时被 clear 过）：id 从头重来，这一帧不发，只把基线压回去。
      // 随后重放出来的历史条目见上文的已知近似。
      lastEntryId = highest
      return
    }
    if (highest === lastEntryId) return
    let cursor = lastEntryId
    for (const entry of entries) {
      if (entry.id <= cursor) continue
      cursor = entry.id
      deps.notify('session.event', { sessionId, event: eventPayloadOf(entry) })
    }
    lastEntryId = cursor
  }

  // 四根订阅线：转录快照、turn-end、运行状态、快照变化（提问卡）。dispose() 时必须逐条退订。
  const offTranscript = deps.transcript.subscribe(emitNewEntries)
  const offTurnEnd = deps.events.onTurnEnd(handleTurnEnd)
  const offAgentStatus = deps.events.onAgentStatus(handleAgentStatus)
  const offChanged = deps.events.onChanged(handleChanged)

  /**
   * `session/wait`：**不立刻回**，存下 id 与定时器，等「turn-end 之后的 idle」再回。
   *
   * 为什么不在这里 await：分发器不等处理方法（`handle` 同步返回），挂一个 30 分钟的
   * Promise 也只是把状态藏在 Promise 里；显式记 `PendingWait` 更好排查——完成、超时、
   * 卸载三条路径都能把同一个定时器摘干净。
   */
  const handleWait: MethodHandler = (params, id) => {
    const sessionId = requireSessionId(params)
    // 为什么不在「映射表里还没有这条 id」时就报错：`session/query` 是异步的
    // （`ensureSession` 要等 `ctx.session.open`），客户端把 wait 紧跟着 query 灌进来时
    // 映射可能还没建好——那一刻报参数错，等于把一次合法调用判死。所以这里只挡
    // 「已绑定了另一条会话」；迟迟没建立的 id 由 30 分钟超时兜底。
    const sole = deps.sessions.soleSessionId()
    if (sole !== undefined && sole !== sessionId) {
      throw new BridgeError(
        INVALID_REQUEST,
        `本进程只支持一条会话：已绑定 ${sole}，不能等 ${sessionId}（见设计 §7.1）`,
      )
    }
    const waiter: PendingWait = { id, sessionId, timer: null }
    waiter.timer = setTimeout(() => expireWait(waiter), WAIT_TIMEOUT_MS)
    // 不 unref 的话，一个挂着的 wait 会把进程的退出拖满 30 分钟。
    waiter.timer.unref()
    pendingWaits.push(waiter)
  }

  /** `session/query`：先认命令，普通输入再投递。 */
  const handleQuery: MethodHandler = async (params, id) => {
    const sessionId = requireSessionId(params)
    await ensureSession(sessionId)
    const { text, images } = collectInput(readParams(params).contentBlocks)

    const command = matchCommand(text)
    if (command !== null) {
      if (command !== 'compact') {
        throw new BridgeError(METHOD_NOT_FOUND, `该命令 P2 再支持：/${command}（本批只实现 /compact）`)
      }
      await deps.compact.run()
      // 简化的 CommandExecution：真实的 `@deepseek-ai/dsh-commands` 不在本仓库依赖里，
      // 这里只填协议对账必需的两个字段（commandId / name）。P2 接真包时再补齐 args、
      // status 等字段，客户端按最小形状也能识别这是一条命令执行结果。
      deps.replyResult(id, {
        kind: 'command',
        execution: { commandId: newMessageId(), name: 'compact' },
      })
      return
    }

    if (text === '') {
      throw new BridgeError(INVALID_PARAMS, 'params.contentBlocks 里没有文本块，无处投递')
    }
    const messageId = deliver(sessionId, text, images)
    deps.replyResult(id, { kind: 'prompt', messageId })
  }

  /** `session/prompt`：纯投递，**不**识别斜杠命令（DSH 本身也不路由）。 */
  const handlePrompt: MethodHandler = async (params, id) => {
    const sessionId = requireSessionId(params)
    await ensureSession(sessionId)
    const { text, images } = collectInput(readParams(params).contentBlocks)
    if (text === '') {
      throw new BridgeError(INVALID_PARAMS, 'params.contentBlocks 里没有文本块，无处投递')
    }
    const messageId = deliver(sessionId, text, images)
    deps.replyResult(id, { messageId })
  }

  /** `session/resume`：按映射表恢复会话；没有映射就报错，不猜路径。 */
  const handleResume: MethodHandler = async (params, id) => {
    const sessionId = requireSessionId(params)
    const filePath = deps.sessions.filePathFor(sessionId)
    if (filePath === undefined) {
      const sole = deps.sessions.soleSessionId()
      if (sole !== undefined) {
        throw new BridgeError(
          INVALID_REQUEST,
          `本进程只支持一条会话：已绑定 ${sole}，不能恢复 ${sessionId}（见设计 §7.1）`,
        )
      }
      throw new BridgeError(
        INVALID_PARAMS,
        `没有 sessionId=${sessionId} 的会话映射：本进程尚未建立过会话，请先 session/query`,
      )
    }
    await deps.session.open(filePath)
    deps.replyResult(id, {})
  }

  /** `session/working-directory/get`：只读当前会话 meta 里的 cwd。 */
  const handleWorkingDirectoryGet: MethodHandler = (params, id) => {
    const sessionId = requireSessionId(params)
    const sole = deps.sessions.soleSessionId()
    if (sole !== undefined && sole !== sessionId) {
      throw new BridgeError(
        INVALID_REQUEST,
        `本进程只支持一条会话：已绑定 ${sole}，不能读 ${sessionId} 的工作目录（见设计 §7.1）`,
      )
    }
    deps.replyResult(id, { cwd: deps.session.current().meta.cwd })
  }

  /**
   * `session/working-directory/set`：本批直接拒绝。
   *
   * numa 的工作目录写在会话 jsonl 的 meta 行里（`types.ts:190-195`），恢复一条会话时
   * 用的是它出生时写下的目录——改 meta 等于伪造会话历史，还会让已有的相对路径工具结果
   * 对不上。要换目录只能新建会话。
   */
  const handleWorkingDirectorySet: MethodHandler = (_params, id) => {
    throw new BridgeError(
      INVALID_PARAMS,
      '工作目录写在会话 meta 里，恢复后不能修改；需要换目录请新建会话（见设计 §4.1）',
    )
  }

  /** `initialize`：只记录参数、回 serverInfo。 */
  const handleInitialize: MethodHandler = (params, id) => {
    recordInitialize(params)
    deps.replyResult(id, { serverInfo: SERVER_INFO })
  }

  /** `shutdown`：回空结果，随后等 stdout 排空再退。 */
  const handleShutdown: MethodHandler = (_params, id) => {
    deps.replyResult(id, {})
    // 响应已经排进 stdout，异步等它落地再退（下一批在此之前还要 interrupt 收尾）。
    deps.shutdown()
  }

  /** 方法表：新增能力只往这里加一行。 */
  const table: Record<string, MethodHandler> = {
    initialize: handleInitialize,
    shutdown: handleShutdown,
    'session/query': handleQuery,
    'session/prompt': handlePrompt,
    'session/resume': handleResume,
    'session/wait': handleWait,
    'session/working-directory/get': handleWorkingDirectoryGet,
    'session/working-directory/set': handleWorkingDirectorySet,
  }

  /**
   * 把一个异常翻成错误帧。BridgeError 用自带码，其它一律 -32603（不把内部堆栈
   * 泄给客户端，只把 message 带出去）。
   */
  const replyFailure = (id: unknown, error: unknown): void => {
    if (error instanceof BridgeError) {
      deps.replyError(id, error.code, error.message)
      return
    }
    const message = error instanceof Error ? error.message : String(error)
    deps.replyError(id, INTERNAL_ERROR, `bridge 内部错误：${message}`)
  }

  return {
    handle(method: string, params: unknown, id: unknown): boolean {
      const handler = table[method]
      if (handler === undefined) {
        deps.replyError(id, METHOD_NOT_FOUND, `未知方法：${method}`)
        return false
      }
      try {
        const outcome = handler(params, id)
        if (outcome !== undefined) void Promise.resolve(outcome).catch((error: unknown) => replyFailure(id, error))
      } catch (error) {
        replyFailure(id, error)
      }
      return true
    },

    /**
     * 退订四根事件线、撤掉所有还挂着的等待定时器。
     *
     * 挂着的 wait 不逐条回错误：调到这里通常整条连接正要关（插件卸载 / 进程退出），
     * 回出去的帧没人收；客户端会看到 EOF，本来就要按「失败」处理。还挂着的反向请求
     * 由 `transport.dispose()` 统一 reject（`protocol.ts`），不在这里逐条处理。
     */
    dispose(): void {
      offTranscript()
      offTurnEnd()
      offAgentStatus()
      offChanged()
      for (const waiter of pendingWaits.splice(0)) {
        if (waiter.timer !== null) clearTimeout(waiter.timer)
      }
      turnEndedPath = null
      approvalCardId = null
      questionCardId = null
    },
  }
}
