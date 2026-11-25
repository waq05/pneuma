/**
 * dsh-sdk-bridge 的方法分发：一张「方法名 → 处理函数」的表，加上 JSON-RPC 错误口径。
 *
 * 这一层不认识 stdin / stdout，只拿得到 `replyResult` / `replyError` 两个动作，
 * 所以能单独读、单独改；传输细节在 `protocol.ts`，插件装配在 `index.ts`。
 *
 * 方法口径（设计 §4.1 / §4.2）：
 *   - `initialize`：校验并落实 provider / model / reasoningEffort / cwd，回 serverInfo；
 *     握手成功之前 `session/prompt` 与 `session/query` 一律回 `-32002`；
 *   - `shutdown`：回 `{}`，然后请求传输层冲干净 stdout 退出；
 *   - `session/query`：先认四条命令（/compact、/permission、/plan、/goal），
 *     其余按普通输入投递；
 *   - `session/prompt`：纯投递，不识别命令；两条投递路径都先发**入队回执**；
 *   - `session/resume`：按映射表恢复会话；
 *   - `session/wait`：**轮询式延迟回复**——`ctx.agent.isRunning` 说会话闲下来了才回 `{}`；
 *   - `session/working-directory/get`：只读当前会话的 cwd；
 *   - `session/working-directory/set`：同一目录幂等回 `{cwd}`，换目录回 `-32603`
 *     （目录是会话自己的数据，创建后不可改）；
 *   - 其余方法一律 `-32601`。
 *
 * 观察链路（服务端通知，没有 id、不需要回复）：
 *   - `session.status`：`dsc/agent-status` 映射成 running / idle；
 *   - `session.event`：`ctx.transcript.subscribe` 的快照差分。**助手正文发规范形状**
 *     `assistant/message`（`finalResponse` 靠它），其余条目仍是近似 `transcript` 载荷；
 *   - `session.query.completed`：**只属于命令查询**（规范如此）。命令入队了模型活动就
 *     等这一轮 turn-end 再发，纯状态型命令在应答后立刻发；
 *   - `subagent.started` / `subagent.finished`：numa 队友的生命周期（`dsc/subagent-started`
 *     / `dsc/subagent-ended`）。`parentSessionId` 由 numa 的 `meta.id` 翻成客户端 sessionId
 *     （客户端的会话树认这个）；`finished` 的 `lastAssistantMessage` 由纯文本转成
 *     `[{ type:'text', text }]`，没产出就省略这个键。
 *
 * 反向请求（本层发帧、等客户端回，设计 §4.3 / §5.3）：
 *   - `approval/request`：`dsc/agent-status` 报 `awaiting-approval` 且卡在当前会话时发，
 *     结论回填 `ctx.approval.answer`；只有 `initialize.approvalRequests === true` 才接管；
 *   - `user-question/ask`：`dsc/changed` 时看 `ctx.ask.pendingQuestion()`，有卡就发，
 *     答案按题序逐题回填 `ctx.ask.answerQuestion`；只有 `capabilities.userQuestions === true` 才接管；
 *   - `user-question.cancelled`：卡在 numa 侧消失（用户在宿主界面答了、回合被中断）而
 *     客户端还没回时发一次，告诉客户端别再等。
 *
 * @module @pneuma/dsh-sdk-bridge/handlers
 */
import { statSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'

import { newMessageId, type SessionMap } from './session-map.js'
import type { SessionStorePort } from './session-store.js'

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
 * 还没完成 `initialize` 的请求用这个码（JSON-RPC 的「服务端错误」区间）。
 *
 * 规范原文：「clients must await the handshake before sending prompts」。官方的
 * `dsh-sdk-jsonrpc-server` 同一条闸是抛普通 Error、由传输层映射成 `-32603`；
 * 这里选 `-32002` 是因为 -32603 已经用来表示「真出了内部故障」，握手时序错误
 * 值得一个能区分开的码。README 的已知偏差一节记了这一项。
 */
const NOT_INITIALIZED = -32002

/**
 * `initialize` 的参数形状：线上按 `unknown` 收，逐项在 `applyInitializeParams` 里校验。
 *
 * 放宽成 `unknown` 是故意的：把类型收窄成 `string` 只是「编译期假设」，运行时该报的
 * `-32602` 一条都不会少，反而会诱使后来的人以为校验已经做过了。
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
  /**
   * 这个会话的常驻 agent 正在跑回合吗（`AgentService.isRunning`，路径口径与
   * `interrupt` / `stop` 一致）。`session/wait` 的唯一正确性依据：投递合并、
   * 一次投递多轮都不影响它。
   */
  isRunning(filePath: string): boolean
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
  readonly options: readonly { readonly label: string; readonly description?: string }[]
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
 * 思考强度档位（`contract/mode.ts:14` 的 `EffortLevel`）。
 *
 * `default` 不是模型能力，是「不发思考字段」；其余四档要模型自己声明才有。
 */
type EffortLevelLike = 'default' | 'off' | 'low' | 'high' | 'max'

/** 全部档位，用来把 DSH 的 `reasoningEffort` 字符串对上 numa 的档位与报错里的可选值。 */
const EFFORT_LEVELS: readonly EffortLevelLike[] = ['default', 'off', 'low', 'high', 'max']

/** 一个可选模型（`contract/plugin.ts:182-197` 的投影，只读校验要用的三项）。 */
interface ModelChoiceLike {
  readonly provider: string
  readonly model: string
  readonly thinkingLevels: readonly string[]
}

/**
 * 模型服务在本模块用到的那一面（`services/types.ts:122-180`）。
 *
 * 只声明 initialize 要落实的四件事：当前路由（只读）、可选清单（校验）、
 * 切模型、切思考档位。
 */
interface LlmPort {
  readonly provider: string
  readonly model: string
  listModels(): readonly ModelChoiceLike[]
  setModel(provider: string, model: string): void
  setEffort(effort: EffortLevelLike, quiet?: boolean): void
  /**
   * 按会话的请求输出上限（`LlmService.setOutputCap`）。`null` = 撤掉上限。
   * initialize 给了 `maxTokens` 才调；没给就不碰（不把已有的上限误清掉）。
   */
  setOutputCap(maxTokens: number | null): void
}

/** 一个可切档位（`contract/runtime.ts:93-97` 的 `TierOption`）。 */
interface TierOptionLike {
  readonly id: string
  readonly label: string
  readonly hint: string
}

/** 协作模式服务在本模块用到的那一面（`services/types.ts:315-324`）。 */
interface ModePort {
  surface(): { readonly current: string; readonly options: readonly TierOptionLike[] }
  setMode(mode: 'build' | 'plan' | 'explore' | 'quiet'): void
}

/** 一枚权限预设（`contract/runtime.ts:125-139` 的投影，只读名字与显示名）。 */
interface PermissionPresetLike {
  readonly name: string
  readonly label: string
}

/** 权限预设服务在本模块用到的那一面（`services/types.ts:362-373`）。 */
interface PermissionPresetPort {
  surface(): { readonly options: readonly PermissionPresetLike[] }
  use(name: string): string
}

/** 会话目标投影（`contract/task.ts:166-175`）。 */
interface GoalViewLike {
  readonly objective: string
  readonly phase: string
  readonly rounds: number
  readonly maxRounds: number
}

/** 目标动作结果（`contract/task.ts:195`：成功带快照，失败带原因）。 */
interface GoalResultLike {
  readonly ok: boolean
  readonly error?: string
  readonly snapshot?: { readonly objective: string; readonly maxRounds: number }
}

/**
 * 目标存储在契约层露出的那一面（`services/types.ts:427-454`）。
 *
 * 本模块只用 `snapshot`（`/goal` 无参时要报「现在有没有目标」）与两个写口：
 * `create`（`/goal <文本>`）与 `editByUser`（`/goal edit <文本>`）。
 */
interface GoalStoreLike {
  readonly snapshot: { readonly objective: string } | null
  create(objective: string, maxRounds?: number): GoalResultLike
  editByUser(patch: { objective?: string; maxRounds?: number }): GoalResultLike
}

/** 会话目标服务在本模块用到的那一面（`GoalService`）。 */
interface GoalPort {
  goalView(): GoalViewLike | null
  readonly goals: GoalStoreLike
  goalAction(action: 'pause' | 'resume' | 'clear' | 'extend'): { readonly ok: boolean; readonly error?: string }
  /**
   * 把当前目标快照写进会话日志（`services/types.ts` 的 `GoalService.persist`）。
   * `/goal` 每条会改状态的分支执行成功后都调一次：不写日志，恢复会话后目标就没了。
   */
  persist(): void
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
 * 一次子代理 run 结束（`services/types.ts` 的 `dsc/subagent-ended`，0.9.1）。
 *
 * `lastAssistantMessage` 在宿主事件里是**纯文本**（numa 的 `teammate.lastText`）；
 * 协议要的是 `ContentBlock[]`，转换只在 {@link createHandlers} 里做一次。
 */
interface SubagentEndedLike {
  readonly provider: string
  readonly agentId: string
  readonly parentSessionId: string
  readonly childSessionId: string
  readonly status: 'ok' | 'error'
  readonly stopReason: 'completed' | 'aborted' | 'error'
  readonly lastAssistantMessage?: string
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
  /**
   * 一条给用户看的一句话（`dsc/notice`）。
   *
   * 命令的结果文本从这里来：`/permission` 的 `use()` 会返回一句，而 `/plan` 与
   * `/goal pause` 这类改的是状态，话由插件自己 `emit('dsc/notice')` 发出，没有返回值。
   */
  onNotice(listener: (text: string, kind?: string, sessionPath?: string) => void): () => void
  /**
   * 新派了一条子代理会话（`dsc/subagent-started`，0.9.1）：原样转成 `subagent.started` 通知。
   * 复活路径不发这个事件，所以桥这边也不需要再去重。
   */
  onSubagentStarted(listener: (payload: { parentSessionId: string; childSessionId: string }) => void): () => void
  /** 一次子代理 run 结束（`dsc/subagent-ended`，0.9.1）：转成 `subagent.finished` 通知。 */
  onSubagentEnded(listener: (payload: SubagentEndedLike) => void): () => void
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
  /** 下一次轮询的定时器。先塞 null 再赋值：闭包里要拿得到 waiter 本身。 */
  timer: NodeJS.Timeout | null
  /** 绝对截止时间（毫秒时间戳）：轮询时和它比，超了回错误。 */
  readonly deadline: number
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
  /** 宿主事件订阅（`ctx.on` 的四根线）。 */
  readonly events: EventPort
  /** 模型路由（`ctx.llm`）：initialize 的 provider / model / reasoningEffort 落到这里。 */
  readonly llm: LlmPort
  /** 协作模式（`ctx.mode`）：`/plan` 切计划 / 执行两档。 */
  readonly mode: ModePort
  /** 权限预设（`ctx.permissionPresets`）：`/permission <preset>`。 */
  readonly permissionPresets: PermissionPresetPort
  /** 会话目标（`ctx.goal`）：`/goal [...]`。 */
  readonly goal: GoalPort
  /** 会话映射表。 */
  readonly sessions: SessionMap
  /**
   * 绑定的落盘存储（`session-store.ts`）。省略 = 不落盘，只在本进程内存里记。
   *
   * 单元测试的假 deps 不提供它：测试拿假路径建绑定，若真写盘会把 `/fake/...`
   * 灌进开发者真实的 `~/.dsc`。真实装配（`index.ts`）一定注入。
   */
  readonly sessionStore?: SessionStorePort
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
/**
 * 把一条转录条目包成 `session.event` 的载荷。
 *
 * 两种形状，只有助手正文走规范形状：
 *   - `kind === 'text'`（定稿的助手正文）→ `assistant/message`。官方客户端的
 *     `finalResponse()` 只认这一种（`dsh-sdk-client/lib/index.js:707-713`），字段
 *     `data.message.content` 必须是「每项带字符串 type」的数组，否则
 *     `validatedSessionEvent()` 直接抛 `SdkProtocolError`（`:687-695`）。所以正文
 *     **不截断**：截断的正文等于给客户端一个假回复。
 *   - 其余条目（工具卡、system 行等）→ 本包的近似载荷（`transcript` + `entryKind` /
 *     `entryId` / 截断正文），理由见 `emitNewEntries`。
 *
 * @param entry - 快照里的一条条目。
 * @returns 规范事件或近似事件。
 */
function eventPayloadOf(entry: TranscriptEntryLike): Record<string, unknown> {
  if (entry.kind === 'text') {
    return {
      type: 'assistant/message',
      data: {
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: typeof entry.text === 'string' ? entry.text : '' }],
        },
      },
    }
  }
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
 * 拆好的输入：文本块、图片、以及「既不是文本也不是图片」的块。
 *
 * 为什么要分开记这三样，而不是像以前那样合成一个 `text`：
 *   - 规范要求命令**独占唯一的文本块**（`dsh-sdk-jsonrpc-server/README.md:44`），
 *     合成之后 `/plan off` + 第二个文本块就被拼成「带正文的 /plan」，用户那一行
 *     会被当成命令参数吞掉；
 *   - 纯图片输入是合法的（同一行：`image-only input is allowed`），合成文本判空会
 *     把它误拒；
 *   - 命令的附件只认**编码图片**（`SdkEncodedImageBlock`），durable image reference
 *     和别的块类型都要在执行前拒绝。
 */
interface ParsedInput {
  /** 第一个文本块的原文；没有文本块就是空串。命令识别只看它。 */
  readonly firstText: string
  /** 全部文本块按 `\n` 拼起来的正文；普通提示词投递用它。 */
  readonly text: string
  /** 文本块个数（普通提示词允许多块，命令要求恰好 1）。 */
  readonly textBlockCount: number
  /** 全部可用图片的 data URL（按出现顺序）。 */
  readonly images: string[]
  /** 其中属于「编码图片」的那些（`data` / `source.type==='base64'`）。 */
  readonly encodedImages: string[]
  /** 既不是文本也不是图片的块个数（命令接受不了它们）。 */
  readonly otherBlockCount: number
}

/**
 * 把内容块拆成文本、图片与「其它」。
 *
 * 只认 `type === 'text'`（取 `text`）与 `type === 'image'` 两类；其余块（文件引用、
 * 工具结果……）记进 `otherBlockCount`——普通提示词照旧忽略它们，命令则据此拒绝
 * （`followup()` 只接文本和图片，`types.ts:873`）。
 *
 * 图片块的形状兼容三种写法（DSH SDK 没把类型装进本仓库，只能按协议常见形状收）：
 *   1. `{ type:'image', dataUrl }` / `{ type:'image', url }`：已经是完整 URL；
 *   2. `{ type:'image', source:{ type:'base64', mediaType, data } }`：拼成 data URL；
 *   3. `{ type:'image', mediaType, data }`：同上，扁平写法。
 *
 * @param blocks - `params.contentBlocks`（未知类型）。
 * @returns 拆好的输入。
 */
function parseInput(blocks: unknown): ParsedInput {
  if (!Array.isArray(blocks)) {
    return { firstText: '', text: '', textBlockCount: 0, images: [], encodedImages: [], otherBlockCount: 0 }
  }
  const texts: string[] = []
  const images: string[] = []
  const encodedImages: string[] = []
  let otherBlockCount = 0
  for (const raw of blocks) {
    if (raw === null || typeof raw !== 'object') {
      otherBlockCount += 1
      continue
    }
    const block = raw as Record<string, unknown>
    if (block.type === 'text') {
      if (typeof block.text === 'string') texts.push(block.text)
      else otherBlockCount += 1
      continue
    }
    if (block.type === 'image') {
      const url = imageUrlOf(block)
      if (url === undefined) {
        otherBlockCount += 1
        continue
      }
      images.push(url)
      if (isEncodedImage(block)) encodedImages.push(url)
      continue
    }
    otherBlockCount += 1
  }
  return {
    firstText: texts[0] ?? '',
    text: texts.join('\n'),
    textBlockCount: texts.length,
    images,
    encodedImages,
    otherBlockCount,
  }
}

/**
 * 这个图片块是不是**编码图片**（`SdkEncodedImageBlock`：内联 base64，不是引用）。
 *
 * 命令只接受编码图片伴随（`dsh-sdk-jsonrpc-server/README.md:44`：durable image
 * reference 要拒绝）。三种扁平写法里只有带原始 `data` 的算编码。
 *
 * @param block - 已确认为对象的图片块。
 * @returns 是编码图片返回 true。
 */
function isEncodedImage(block: Record<string, unknown>): boolean {
  if (typeof block.data === 'string' && block.data !== '') return true
  const source = block.source
  return source !== null && typeof source === 'object' && (source as Record<string, unknown>).type === 'base64'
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

/** 一条认出来的命令：名字加它后面那截参数（已 trim；没有就是空串）。 */
interface CommandLine {
  readonly name: CommandName
  readonly arg: string
}

/**
 * 四条命令的识别规则（规范原文见 `dsh-sdk-jsonrpc-server/README.md:40-42`）。
 *
 * 三条**只认裸命令**的规矩，都是为了不把本该给模型的输入拦下来：
 *   - 裸 `/permission`（以及 `/权限`）不是命令，按普通提示词投递（这条最容易写错）；
 *   - `/compact extra` 不是命令（`/compact` 不接受参数）；
 *   - 任何别的斜杠开头内容一律当普通文本。
 *
 * 中文别名 `/压缩` `/权限` `/计划` `/目标` 与英文名等价（README:42：别名「after
 * renaming」跟随官方定义）；执行时一律用英文的注册名。
 *
 * **本函数只看一个文本块的原文**：调用方负责先确认「命令独占唯一文本块」。
 *
 * @param text - 第一个文本块的原文。
 * @returns 命令名与参数；不是命令返回 null。
 */
function parseCommandLine(text: string): CommandLine | null {
  const match = /^\/(compact|permission|plan|goal|压缩|权限|计划|目标)(?:\s+([\s\S]*))?$/.exec(text.trim())
  if (match === null) return null
  const aliases: Record<string, CommandName> = {
    compact: 'compact',
    permission: 'permission',
    plan: 'plan',
    goal: 'goal',
    压缩: 'compact',
    权限: 'permission',
    计划: 'plan',
    目标: 'goal',
  }
  const name = aliases[match[1] ?? '']
  if (name === undefined) return null
  const arg = (match[2] ?? '').trim()
  // `/compact extra`：带参数就不是那条命令，交回普通提示词。
  if (name === 'compact' && arg !== '') return null
  // 裸 `/permission` 与 `/权限`：规范明确它们不是命令。
  if (name === 'permission' && arg === '') return null
  return { name, arg }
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
  /** `initialize` 的原始参数（只用于排障那一行 stderr）。 */
  let sessionParams: InitializeParams | null = null

  /**
   * 握手是否成功完成。
   *
   * 规范原文：「clients must await the handshake before sending prompts」。官方服务端
   * 在 `session/prompt` / `session/query` 两处都有这道闸（`dsh-sdk-jsonrpc-server/lib/index.js:499,520`）。
   */
  let initialized = false

  /**
   * initialize 指定、要落到「客户端那条会话」上的模型路由。
   *
   * 为什么不能只在 initialize 里调一次 `setModel` 就完事：numa 的模型与思考档位
   * **按会话存**（`packages/llm/index.ts:244,263` 写的是 `session.state('model')`），而
   * initialize 早于 `ctx.session.open()`；新建会话会换一条 Session，之前写下的
   * 选择就跟不过去了，客户端指定的模型会被 numa 的默认值盖掉。所以这里记住意图，
   * 建好会话后再落一次。
   */
  let routeWant: { provider: string | null; model: string | null; effort: EffortLevelLike | null } | null = null

  /**
   * initialize 给的请求输出上限；`null` = 客户端没给（此时**不动**会话已有的上限）。
   *
   * 与 `routeWant` 同一个理由要记住：输出上限也是**按会话存**的
   * （`packages/llm/index.ts` 的 `llm-output-cap` 状态条目），initialize 早于新建会话，
   * 落一次会被新会话的默认值盖掉。`applyRoute` 在建会话 / 恢复会话后一并补落。
   */
  let outputCapWant: number | null = null

  /**
   * initialize 给的 cwd，只用于**新建**会话。
   *
   * numa 的工作目录写在会话 jsonl 的 meta 里（`services/types.ts:191-195`），
   * `session.open(undefined, cwd)` 是唯一能在出生时指定它的口子——所以 initialize 的
   * cwd 必须在这里用掉，否则客户端在目标目录里看到的是 numa 的启动目录。
   */
  let sessionCwd: string | null = null

  /**
   * `initialize` 声明的两项能力开关。
   *
   * 两个方向都遵守同一条规矩：客户端没声明「我能收这类请求」，bridge 就不抢宿主
   * 界面（TUI / 桌面）的应答链——否则一张卡会被两边同时答，答案还会互相盖掉。
   */
  let approvalRequestsEnabled = false
  let userQuestionsEnabled = false

  /**
   * 校验一个目录参数：绝对路径、存在、是目录，三样缺一就回 -32602。
   *
   * @param path - 待校验的路径（已确认为非空字符串）。
   * @param label - 报错里点名这是哪个参数。
   */
  const assertDirectory = (path: string, label: string): void => {
    if (!isAbsolute(path)) throw new BridgeError(INVALID_PARAMS, `${label} 必须是绝对路径：${path}`)
    let isDirectory = false
    try {
      isDirectory = statSync(path).isDirectory()
    } catch {
      throw new BridgeError(INVALID_PARAMS, `${label} 指向的目录不存在：${path}`)
    }
    if (!isDirectory) throw new BridgeError(INVALID_PARAMS, `${label} 指向的不是目录：${path}`)
  }

  /**
   * 读 `initialize.cwd`：**必填**，且必须是可用的绝对目录。
   *
   * 规范 `types.ts:18-20` 里 `cwd` 没有问号：它是每个 SDK 创建会话的头部信息，
   * 不给就没法建会话（`session.open(undefined, cwd)` 要它）。
   *
   * @param value - 原始值。
   * @returns 校验过的绝对路径。
   */
  const readCwd = (value: unknown): string => {
    if (value === undefined || value === null) {
      throw new BridgeError(INVALID_PARAMS, 'params.cwd 必须给出：它是每个 SDK 会话的工作目录')
    }
    if (typeof value !== 'string' || value.trim() === '') {
      throw new BridgeError(INVALID_PARAMS, 'params.cwd 必须是非空字符串')
    }
    const cwd = value.trim()
    assertDirectory(cwd, 'params.cwd')
    return cwd
  }

  /**
   * 读 `initialize.maxTokens`：可选，给了就必须是正整数。
   *
   * 规范 `types.ts:29-30`：「optional positive safe integer」。合法值由 {@link applyRoute}
   * 落到会话上，成为这条会话每条请求的输出上限（与模型声明的上限取更小的那个）。
   * 类型不能糊弄——静默吞掉一个负数，等于让客户端以为上限生效了。
   *
   * @param value - 原始值。
   * @returns 合法时原样返回；没给返回 null。
   */
  const readMaxTokens = (value: unknown): number | null => {
    if (value === undefined) return null
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
      throw new BridgeError(INVALID_PARAMS, `params.maxTokens 必须是正整数：实际 ${JSON.stringify(value)}`)
    }
    return value
  }

  /**
   * 读 `initialize.reasoningEffort`：DSH 的字符串 → numa 的 `EffortLevel`。
   *
   * 规范只说它是「适配器自有的非空标识符」，所以「认不认识」由 numa 的档位表决定。
   * 认不出就报错并列出可选值——静默忽略会让客户端以为档位生效了。
   *
   * @param value - 原始值。
   * @returns 对上的档位；没给返回 null。
   */
  const readEffort = (value: unknown): EffortLevelLike | null => {
    if (value === undefined) return null
    if (typeof value !== 'string' || value.trim() === '') {
      throw new BridgeError(INVALID_PARAMS, 'params.reasoningEffort 必须是非空字符串')
    }
    const wanted = value.trim()
    const level = EFFORT_LEVELS.find((item) => item === wanted)
    if (level === undefined) {
      throw new BridgeError(
        INVALID_PARAMS,
        `initialize 的 reasoningEffort「${wanted}」numa 没有这一档；可用：${EFFORT_LEVELS.join('、')}`,
      )
    }
    return level
  }

  /**
   * 把记下的路由意图落到**当前会话**上：先切模型，再切思考档位，最后落输出上限。
   *
   * 顺序不能反：档位是按「当前模型声明了哪几档」判可用性的（`core/model-caps.ts:174`），
   * 先切档位会拿旧模型的清单去判。上限放最后：前面任一步失败时不该留下「上限生效了、
   * 模型没切过去」的半截状态。
   *
   * @param code - 落不下去时回哪个 JSON-RPC 错误码（initialize 里是参数错，建会话后是内部错）。
   * @param label - 报错前缀。
   */
  const applyRoute = (code: number, label: string): void => {
    if (routeWant === null) return
    try {
      if (routeWant.provider !== null && routeWant.model !== null) {
        deps.llm.setModel(routeWant.provider, routeWant.model)
      }
      if (routeWant.effort !== null) deps.llm.setEffort(routeWant.effort, true)
      // 客户端给了才动：没给 = 保持会话原有的上限（恢复会话时可能是上一次 initialize 设的）。
      if (outputCapWant !== null) deps.llm.setOutputCap(outputCapWant)
    } catch (error) {
      throw new BridgeError(code, `${label}：${messageOf(error)}`)
    }
  }

  /**
   * 校验并落实 `initialize` 的参数，然后打开握手开关。
   *
   * 规范把 initialize 当「运行时就绪边界」（`dsh-sdk-jsonrpc-server/README.md:76`）：
   * provider / model / reasoningEffort 必须在这里落到真运行的那条路由上。只记不落实
   * 的后果很隐蔽——numa 的默认模型如果恰好同名，测试会一路绿灯，而模型其实没被指定。
   *
   * `maxTokens` 是**每条请求的输出上限**：合法值记下来，由 `applyRoute` 落到会话
   * （initialize 落一次、新建 / 恢复会话后再落一次），请求组装时由 `ctx.llm.route()`
   * 与模型自己声明的上限取最小值。
   */
  const applyInitializeParams = (params: unknown): void => {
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
    sessionCwd = readCwd(source.cwd)
    const effort = readEffort(source.reasoningEffort)
    // 没给就是 null（不碰会话已有的上限）。先校验、后记下：中途任何一步失败都不该
    // 留下「上限要改」这个半截意图，否则下一次不带 maxTokens 的 initialize 会误用它。
    const capWant = readMaxTokens(source.maxTokens)

    // approvalRequests 只有明确的 true 才接管；但**类型**必须是对的，写 "yes"
    // 这种糊弄值要当场报错，不能静默当 false（那样调用方以为开了审批桥）。
    if (source.approvalRequests !== undefined && typeof source.approvalRequests !== 'boolean') {
      throw new BridgeError(INVALID_PARAMS, 'params.approvalRequests 必须是布尔值')
    }
    approvalRequestsEnabled = source.approvalRequests === true

    const capabilities = source.capabilities
    if (capabilities !== undefined) {
      if (capabilities === null || typeof capabilities !== 'object' || Array.isArray(capabilities)) {
        throw new BridgeError(INVALID_PARAMS, 'params.capabilities 必须是对象')
      }
      const userQuestions = (capabilities as Record<string, unknown>).userQuestions
      if (userQuestions !== undefined && typeof userQuestions !== 'boolean') {
        throw new BridgeError(INVALID_PARAMS, 'params.capabilities.userQuestions 必须是布尔值')
      }
    }
    userQuestionsEnabled =
      capabilities !== null && typeof capabilities === 'object' && !Array.isArray(capabilities)
        ? (capabilities as Record<string, unknown>).userQuestions === true
        : false

    const rawProvider = source.provider
    const rawModel = source.model
    // 规范里 provider / model 都是必填（`types.ts:23-26`）。
    if (rawProvider === undefined || rawModel === undefined) {
      const missing = [rawProvider === undefined ? 'provider' : '', rawModel === undefined ? 'model' : '']
        .filter((item) => item !== '')
        .join(' 与 ')
      throw new BridgeError(INVALID_PARAMS, `params.${missing} 必须给出：initialize 要解析出确切路由`)
    }
    let provider: string | null = null
    let model: string | null = null
    if (typeof rawProvider !== 'string' || rawProvider.trim() === '') {
      throw new BridgeError(INVALID_PARAMS, 'params.provider 必须是非空字符串')
    }
    if (typeof rawModel !== 'string' || rawModel.trim() === '') {
      throw new BridgeError(INVALID_PARAMS, 'params.model 必须是非空字符串')
    }
    provider = rawProvider.trim()
    model = rawModel.trim()
    // 先自己查一遍再调 setModel：这样报错能同时列出可用端点 / 模型，且
    // setModel 写的是「当前会话」，校验不该只在它抛错之后才发生。
    const choices = deps.llm.listModels()
    const providers = [...new Set(choices.map((item) => item.provider))]
    if (!providers.includes(provider)) {
      throw new BridgeError(
        INVALID_PARAMS,
        `initialize 指定的端点「${provider}」不存在；可用：${providers.join('、') || '（无）'}`,
      )
    }
    const models = choices.filter((item) => item.provider === provider).map((item) => item.model)
    if (!models.includes(model)) {
      throw new BridgeError(
        INVALID_PARAMS,
        `端点「${provider}」没有模型「${model}」；可用：${models.join('、') || '（无）'}`,
      )
    }
    routeWant = { provider, model, effort }
    outputCapWant = capWant
    applyRoute(INVALID_PARAMS, 'initialize 指定的路由落不了地')
    initialized = true
    // 排障用的一行，只走 stderr：stdout 混进日志，SDK 那边整帧解析就失败了。
    process.stderr.write(`[dsh-sdk-bridge] initialize ${JSON.stringify(sessionParams)}\n`)
  }

  /**
   * initialize 指定的路由**是否已经落到客户端那条会话上**。
   *
   * 为什么要这个开关：`ctx.llm.setModel` / `setEffort` 每次都往会话日志追加一条
   * `state` 记录（`packages/llm/index.ts:244,263`）。不设开关的话，每一条
   * `session/prompt` 都会再写一条相同的记录，长会话的日志会白白翻倍。
   */
  let routeApplied = false

  /**
   * 正在新建会话的 `sessionId`。
   *
   * 为什么要有：JSON-RPC 允许并发分派，客户端可能把 `session/query` 与
   * `session/wait` 连着灌进来；那一刻映射还没建好，`session/wait` 不能把一次
   * 合法调用判死（丢给调用方一个立刻的错误），也不能把未知会话放进来空等。
   * 只有「正在建」的 id 才允许进入等待循环。
   */
  const creatingSessions = new Set<string>()

  /**
   * 确保 `sessionId` 已绑定到本进程唯一的会话。
   *
   * 一进程一会话的约束（设计 §7.1）：审批卡只对当前查看的会话可见，所以 bridge
   * 不能悄悄切会话——那样审批卡会对不上号。于是：
   *   - 第一次见到某个 id：`ctx.session.open(undefined, cwd)` 新建会话，记下 `current().filePath`；
   *   - 同一个 id 再来：直接用映射表；
   *   - 不同 id：回 -32600，不新建第二条。
   *
   * 新建之后必须把 initialize 指定的路由再落一次（模型选择按会话存，见 `routeWant`）。
   *
   * @param sessionId - 客户端给的会话 id。
   * @throws BridgeError(-32600) 已绑定另一条会话。
   */
  const ensureSession = async (sessionId: string): Promise<void> => {
    if (deps.sessions.filePathFor(sessionId) !== undefined) {
      // 已经绑过：只在「从没落过路由」时补一次（比如同一进程里先 resume 再 query）。
      if (!routeApplied) {
        applyRoute(INTERNAL_ERROR, 'initialize 指定的路由落不了地')
        routeApplied = true
      }
      return
    }
    const sole = deps.sessions.soleSessionId()
    if (sole !== undefined) {
      throw new BridgeError(
        INVALID_REQUEST,
        `本进程只支持一条会话：已绑定 ${sole}，不能再开 ${sessionId}（审批卡只对当前会话可见，见设计 §7.1）`,
      )
    }
    creatingSessions.add(sessionId)
    try {
      await deps.session.open(undefined, sessionCwd ?? undefined)
      deps.sessions.bind(sessionId, deps.session.current().filePath)
      // 落盘一份：resume 可能发生在另一个进程（SDK 客户端重启），只认内存映射就恢复不了。
      deps.sessionStore?.remember(sessionId, deps.session.current().filePath)
      applyRoute(INTERNAL_ERROR, 'initialize 指定的路由在新建会话上落不了地')
      routeApplied = true
    } finally {
      creatingSessions.delete(sessionId)
    }
  }

  /**
   * 最近一次看到的会话运行状态（`dsc/agent-status` 的 state）。
   *
   * 只作 `session/wait` 的**辅助信号**：真正的判据是 `ctx.agent.isRunning(会话路径)`
   * （由跑回合的那一方维护）。这里留一份是因为状态事件可能比 `isRunning` 早一拍，
   * `working` / `awaiting-approval` 时不该把「还在跑」误判成空闲。
   */
  let lastStatus: AgentStatusLike['state'] | null = null

  /**
   * 投递一条输入。
   *
   * 为什么第三个参数传 `current().meta.id` 而不是客户端的 `sessionId`：
   * `agent.followup` 的 `sessionId` 参数要的是 numa 的 `meta.id`（`types.ts:866-867`），
   * 客户端给的是不透明字符串（比如 `"s1"`），直接传过去会查不到常驻 agent、消息落到
   * 休眠投递分支并被丢弃。一进程一会话，`current()` 就是刚 ensure 过的那条。
   *
   * 入队成功后立刻发**入队回执**（规范事件 `agent/inbox/spliced`）：官方客户端
   * `run()` 会一直跳过其他通知，直到收到 `inserted` 里 id 等于这次 messageId 的那条
   * （`dsh-sdk-client/lib/index.js:657-660`、`isInboxReceipt` 在 `:697-701`）。没有它，
   * `run()` 永不返回。
   *
   * @returns 造好并记下的 messageId。
   */
  const deliver = (sessionId: string, text: string, images: string[]): string => {
    const messageId = newMessageId()
    const target = deps.session.current().meta.id
    deps.agent.followup(text, images.length > 0 ? images : undefined, target)
    deps.notify('session.event', {
      sessionId,
      event: {
        type: 'agent/inbox/spliced',
        data: {
          inserted: [
            {
              id: messageId,
              // 官方口径是一条 durable user message：正文与来源。`role` 是自造字段，去掉。
              content: text === '' ? [] : [{ type: 'text', text }],
              source: { kind: 'user' },
            },
          ],
        },
      },
    })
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

  /** 还挂着的 `session/wait`：一条一个 id、一串轮询定时器、一个绝对截止时间。 */
  const pendingWaits: PendingWait[] = []

  /** 在跑时多久看一次（毫秒）：够快让客户端收工，又不会空转 CPU。 */
  const WAIT_POLL_MS = 150

  /**
   * 看到「不在跑」之后先静置多久再复看一次（毫秒）。
   *
   * 只用来盖住「投递刚返回、循环还没起来」那一瞬；**正确性由 `isRunning` 承担**，
   * 这里不承担判断。所以它短到用户无感，又不至于把一拍空档当成收工。
   */
  const WAIT_SETTLE_MS = 200

  /**
   * 这条会话现在还在跑吗。
   *
   * 以 `ctx.agent.isRunning(会话路径)` 为准（由真正跑回合的那一方维护，投递合并、
   * 一次投递多轮、多轮合一都不影响它）；再 OR 上最近一次状态事件里的 working /
   * awaiting-approval，挡住「状态先到、isRunning 还没翻」的那一拍。
   *
   * @param sessionId - 客户端给的 DSH 会话 id。
   * @returns 会话映射还在、并且确实在跑时 true。
   */
  const isSessionRunning = (sessionId: string): boolean => {
    const path = deps.sessions.filePathFor(sessionId)
    if (path === undefined) return false
    if (lastStatus === 'working' || lastStatus === 'awaiting-approval') return true
    return deps.agent.isRunning(path) === true
  }

  /** 收掉一条等待：从表里摘掉、清定时器，然后按成功 / 超时回帧。 */
  const settleWait = (waiter: PendingWait, error?: string): void => {
    const at = pendingWaits.indexOf(waiter)
    if (at >= 0) pendingWaits.splice(at, 1)
    if (waiter.timer !== null) {
      clearTimeout(waiter.timer)
      waiter.timer = null
    }
    if (error === undefined) deps.replyResult(waiter.id, {})
    else deps.replyError(waiter.id, INTERNAL_ERROR, error)
  }

  /**
   * 轮询一条等待：在跑就隔一拍再看；不在跑就静置一下、复看仍不在跑才收工。
   *
   * 为什么轮询而不是继续听事件：`session/wait` 要回答「现在空闲了吗」，而「空闲」
   * 由 `isRunning` 说了算——它变闲未必伴随一条新的 `idle` 事件（保留着收件箱时
   * 根本没有 idle 那一拍）。轮询把「本来就闲」和「跑完变闲」收成同一条判定。
   */
  /** 安排下一次轮询；`confirming` = 这一拍是「不在跑」之后的静置复看。 */
  const scheduleWait = (waiter: PendingWait, delay: number, confirming: boolean): void => {
    waiter.timer = setTimeout(() => {
      waiter.timer = null
      pollWait(waiter, confirming)
    }, delay)
    // 不 unref 的话，一个挂着的 wait 会把进程的退出拖满超时时间。
    waiter.timer.unref()
  }

  /**
   * 轮询一条等待：在跑就隔一拍再看；不在跑就静置一下、复看仍不在跑才收工。
   *
   * 为什么轮询而不是继续听事件：`session/wait` 要回答「现在空闲了吗」，而「空闲」
   * 由 `isRunning` 说了算——它变闲未必伴随一条新的 `idle` 事件（投递被合并进已有
   * 一轮、或这一轮结束时收件箱里还排着下一轮，根本没有 idle 那一拍）。轮询把
   * 「本来就闲」和「跑完变闲」收成同一条判定。
   *
   * @param confirming - 上一拍看到「不在跑」；这一拍若仍不在跑就收工。
   */
  const pollWait = (waiter: PendingWait, confirming = false): void => {
    if (disposed || !pendingWaits.includes(waiter)) return
    if (Date.now() >= waiter.deadline) {
      settleWait(waiter, `session/wait 超时：${String(WAIT_TIMEOUT_MS / 60_000)} 分钟内会话一直没闲下来`)
      return
    }
    // 会话还在 ctx.session.open() 里建：没有映射、也谈不上闲，隔一拍再看。
    if (deps.sessions.filePathFor(waiter.sessionId) === undefined && creatingSessions.has(waiter.sessionId)) {
      scheduleWait(waiter, WAIT_POLL_MS, false)
      return
    }
    if (isSessionRunning(waiter.sessionId)) {
      scheduleWait(waiter, WAIT_POLL_MS, false)
      return
    }
    if (confirming) {
      settleWait(waiter)
      return
    }
    scheduleWait(waiter, WAIT_SETTLE_MS, true)
  }

  /**
   * 还在等这一轮结束的那条命令（`session/query` 的 command 分支）。
   *
   * 规范里 `session.query.completed` 只属于命令查询，且要等到这个命令引起的模型活动
   * 结束才发（`dsh-sdk-jsonrpc-server/README.md:50,52,109-110`）。所以：
   *   - 命令投了模型输入（`/plan <文本>`、`/goal <文本>`）→ 记在这里，turn-end 时发；
   *   - 纯状态命令（`/permission`、`/plan off`、`/goal pause`…）→ 应答后立刻发。
   * 同一时刻只可能有一条命令在跑（一进程一会话、客户端串行等待）。
   */
  let pendingCommandId: string | null = null

  /**
   * 发一条 `session.query.completed`（只给命令查询用）。
   *
   * @param finalResponse - 这个命令引出的助手正文；纯状态命令没有正文，交空串
   *   （规范：none is emitted 时是空串，不能拿上一轮的正文顶替）。
   */
  const notifyQueryCompleted = (
    sessionId: string,
    commandId: string,
    finishReason: string,
    finalResponse: string,
  ): void => {
    deps.notify('session.query.completed', {
      sessionId,
      commandId,
      finalResponse,
      finishReason,
    })
  }

  /**
   * `dsc/turn-end`：是命令引起的这一轮就补 `session.query.completed`。
   *
   * `session/wait` 不再靠这个事件收口：投递可能被合并、一轮可能变多轮，事件与投递
   * 不是一一对应。等待改由 `ctx.agent.isRunning` 轮询判定（见 `pollWait`）。
   *
   * **普通提示词不发 `session.query.completed`**：规范只把它定义给命令查询
   * （`dsh-sdk-protocol/src/types.ts:198-204`）。官方客户端 `run()` 也不靠它收尾——
   * 它等的是 `session.status: idle`（`dsh-sdk-client/lib/index.js:655-663`），
   * 整个客户端里没有一处读 `session.query.completed`，所以这条改窄不会让 `run()` 挂住。
   */
  const handleTurnEnd = (reason: FinishReason, signal: TurnSignalLike): void => {
    const sessionId = boundSessionId(signal.sessionPath)
    if (sessionId === undefined) return
    // 助手正文要赶在这一轮的各种收尾通知之前到客户端：先把差分冲出去。
    emitNewEntries()
    if (pendingCommandId !== null) {
      const commandId = pendingCommandId
      pendingCommandId = null
      notifyQueryCompleted(sessionId, commandId, reason, lastAssistantText())
    }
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
    // 记下这份状态：`session/wait` 要判「本来就空闲」。只记本会话，别的会话不影响判定。
    lastStatus = payload.state
    // 助手正文先于 idle 到客户端：`run()` 收到 idle 就收工（client:662），这时还没到的
    // `assistant/message` 会被漏掉，`finalResponse` 就成了空串。所以 idle 之前冲一次差分。
    if (payload.state === 'idle') emitNewEntries()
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
    // 不在这里收 wait：等待由 `pollWait` 轮询 `isRunning` 收口（idle 可能根本不来，
    // 比如投递被合并进已有的一轮、或这一轮结束时收件箱里还排着下一轮）。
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
   * 每题必须带一个**稳定 id**：协议要求 host 回 `{answers:[{id,...}]}` 且每个 id 恰好
   * 一次（协议 README:74），官方实现按 id 对答。用 `${卡 id}:${题序}` 合成，卡存活
   * 期间同一题重发也是同一个 id。选项同时保留 `label` 与 `description`（截图/说明会
   * 丢信息，模型看不到用户看到的是什么）。
   *
   * @param view - 挂起的提问卡。
   * @returns 客户端题数组（每项带 id）。
   */
  const questionsOf = (view: AskViewLike): Array<Record<string, unknown>> => {
    const items = view.questions !== undefined && view.questions.length > 0 ? view.questions : [view]
    return items.map((item, index) => {
      const question: Record<string, unknown> = {
        id: `${view.id}:${String(index)}`,
        question: item.question,
        options: item.options.map((option) => {
          const shaped: Record<string, unknown> = { label: option.label }
          if (option.description !== undefined) shaped.description = option.description
          return shaped
        }),
        multiSelect: item.multiSelect,
        allowFreeText: item.allowFreeText,
      }
      if (item.header !== undefined) question.header = item.header
      return question
    })
  }

  /**
   * 正在为哪些提问卡轮询「卡还在不在」。
   *
   * `user-question/ask` 发出去之后，numa 侧那张卡可能被**宿主界面**答掉、也可能随
   * 回合中断消失；客户端还在等，而 bridge 收不到任何回调。所以只能轮询
   * `ctx.ask.pendingQuestion()` 的卡 id，发现不在了就发 `user-question.cancelled`
   * 并停等。退订 / 卸载时要把这些定时器全摘掉。
   */
  const questionPolls = new Set<NodeJS.Timeout>()

  /** 已经为哪些卡发过 `user-question.cancelled`（同一张卡不重复发）。 */
  const cancelledQuestionIds = new Set<string>()

  /** 卸载之后不许再往 stdout 写通知（提问轮询可能刚好在这时发现卡没了）。 */
  let disposed = false

  /** 轮询间隔：够快让客户端别等太久，又不至于每帧都读一遍快照。 */
  const QUESTION_CANCEL_POLL_MS = 250

  /**
   * 有一张提问卡等着：发 `user-question/ask`，答案按题序逐题回填。
   *
   * `ctx.ask.answerQuestion` 一次收一题（`services/types.ts:416`：第 1 次调解决第 1 题），
   * 所以这里按题目顺序把 `answers` 拼成字符串逐个交回去。客户端少答的题交空串，
   * 让整张卡落地——不交的话模型要等满提问插件的超时才拿到结果。
   *
   * 等待期间同时轮询卡是否还在：卡在 numa 侧消失（用户在宿主界面答了 / 回合中断）
   * 而客户端还没回时，发 `user-question.cancelled` 按取消收尾。**应答先到就绝不发**
   * ——两者靠 `settled` 单闸互斥，不可能同时发生。
   */
  const requestUserQuestion = async (sessionId: string, view: AskViewLike): Promise<void> => {
    const questions = questionsOf(view)
    /** 这次等待已经结束（应答先到，或已按取消收尾）：两个方向都靠它单闸互斥。 */
    let settled = false
    let poll: NodeJS.Timeout | null = null
    const stopPoll = (): void => {
      if (poll === null) return
      clearInterval(poll)
      questionPolls.delete(poll)
      poll = null
    }

    const askPromise = deps.request('user-question/ask', { requestId: view.id, sessionId, questions })
    /** 卡在 numa 侧消失时 resolve；应答先到就永远不会 resolve（`settled` 已置位）。 */
    const cardGone = new Promise<'cancelled'>((resolveCancel) => {
      poll = setInterval(() => {
        if (settled) {
          stopPoll()
          return
        }
        const pending = deps.ask.pendingQuestion()
        // 卡还在（同一个 id）就继续等：多题卡答到一半时 id 不变。
        if (pending !== null && pending.id === view.id) return
        settled = true
        stopPoll()
        // 同一张卡只发一次；卸载之后也不发（stdout 已经交回去了）。
        if (!cancelledQuestionIds.has(view.id)) {
          cancelledQuestionIds.add(view.id)
          if (!disposed) {
            deps.notify('user-question.cancelled', { requestId: view.id, sessionId })
            process.stderr.write(
              `[dsh-sdk-bridge] 提问卡 ${view.id} 在 numa 侧已消失，发 user-question.cancelled 并停止等待\n`,
            )
          }
        }
        resolveCancel('cancelled')
      }, QUESTION_CANCEL_POLL_MS)
      // 一个没人答的卡不该把进程钉住。
      poll.unref()
      questionPolls.add(poll)
    })

    try {
      const outcome = await Promise.race([
        askPromise.then((raw) => ({ kind: 'answer' as const, raw })),
        cardGone,
      ])
      if (outcome === 'cancelled') return
      settled = true
      stopPoll()
      const raw = outcome.raw
      const reply = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
      if (reply.cancelled === true) {
        // 取消不叫「没答案」：不回填任何一题，让提问插件按自己的中断 / 超时路径收尾。
        process.stderr.write('[dsh-sdk-bridge] 提问被客户端取消（cancelled），不回填答案\n')
        return
      }
      const answers = Array.isArray(reply.answers) ? reply.answers : []
      // 按 id 对答（协议要求每个 id 恰好一次）；客户端没带 id、或 id 全不认识时，
      // 退回按下标——老客户端只会这一种写法，不能因此让整张卡落地不了。
      const byId = new Map<string, string>()
      for (const item of answers) {
        if (item === null || typeof item !== 'object') continue
        const record = item as Record<string, unknown>
        if (typeof record.id !== 'string' || record.id === '') continue
        byId.set(record.id, answerTextOf(item))
      }
      for (let at = 0; at < questions.length; at += 1) {
        const questionId = String(questions[at]?.id ?? '')
        const byPosition = answerTextOf(answers[at])
        deps.ask.answerQuestion(byId.get(questionId) ?? byPosition)
      }
    } catch (error) {
      process.stderr.write(`[dsh-sdk-bridge] user-question/ask 失败：${messageOf(error)}\n`)
    } finally {
      stopPoll()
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

  // 七根订阅线：转录快照、turn-end、运行状态、快照变化（提问卡）、notice（命令文本），
  // 以及子代理的两条生命周期（started / finished）。dispose() 时必须逐条退订。
  const offTranscript = deps.transcript.subscribe(emitNewEntries)
  const offTurnEnd = deps.events.onTurnEnd(handleTurnEnd)
  const offAgentStatus = deps.events.onAgentStatus(handleAgentStatus)
  const offChanged = deps.events.onChanged(handleChanged)
  const offNotice = deps.events.onNotice((text, _kind, sessionPath) => {
    // 只收本会话的话：别的会话的 notice 不该进这条命令的结果文本。
    if (sessionPath !== undefined && sessionPath !== deps.session.current().filePath) return
    noticeBuffer.push(text)
  })

  /**
   * numa 的会话 id（`meta.id`）→ 客户端那份不透明 `sessionId`。
   *
   * 为什么必须翻：官方客户端的 `subscribeSessionTree(sessionId)` 用**父会话 id** 判断
   * 「这条子会话是不是我要的那棵树上的」（`dsh-sdk-client/lib/index.js` 的
   * `recordSessionRelationship` / `isDescendantOf`）。`parentSessionId` 若直接给 numa 的
   * uuid，客户端自己的 sessionId 永远对不上——通知收得到，会话树却挂不上。
   *
   * 为什么不看 `ctx.session.current()`：宿主可能已经切到别的会话，那一刻的「当前会话」
   * 不一定是事件里那条。映射表存的是 `sessionId → filePath`，用 numa 的文件名（就是
   * `meta.id`）反查最稳。一进程一会话，查不到（嵌套队友的父会话）就原样透传。
   */
  const clientSessionIdOf = (numaSessionId: string): string =>
    deps.sessions.clientIdOf(numaSessionId) ?? numaSessionId

  /**
   * `subagent.started`：原样转发。载荷只有两个 id，协议要的就是这两个。
   *
   * `parentSessionId` 走 {@link clientSessionIdOf} 换成客户端 id；`childSessionId` 保持
   * numa 的 `meta.id` 原样——那是客户端新认识的子会话，没有别名可用，也不该编一个。
   * 不过滤会话：一进程一会话，子代理只会挂在这条会话下；载荷自带 parentSessionId，
   * 客户端自己认树。复活路径不发这个事件（宿主侧保证），这里也不做去重。
   */
  const offSubagentStarted = deps.events.onSubagentStarted((payload) => {
    if (disposed) return
    deps.notify('subagent.started', {
      parentSessionId: clientSessionIdOf(payload.parentSessionId),
      childSessionId: payload.childSessionId,
    })
  })

  /**
   * `subagent.finished`：宿主事件是**纯文本**最后一段正文，协议要 ContentBlock 数组，
   * 转换只在这里做一次。没产出正文时**省略**这个键（协议：没产出就不带，不是空数组）。
   *
   * `status` 直接用宿主 payload 的那一份：映射只留在 subagent 插件一处。桥若按
   * `stopReason === 'completed'` 重算，将来官方 `maxTokensAsSuccess` 那种「把撞上限
   * 也算成功」的口径变化会被桥覆盖成错的。
   * `parentSessionId` 同样换成客户端 id，`agentId` / `childSessionId` 保持 numa id。
   */
  const offSubagentEnded = deps.events.onSubagentEnded((payload) => {
    if (disposed) return
    deps.notify('subagent.finished', {
      provider: payload.provider,
      agentId: payload.agentId,
      parentSessionId: clientSessionIdOf(payload.parentSessionId),
      childSessionId: payload.childSessionId,
      status: payload.status,
      stopReason: payload.stopReason,
      ...(payload.lastAssistantMessage === undefined || payload.lastAssistantMessage === ''
        ? {}
        : { lastAssistantMessage: [{ type: 'text', text: payload.lastAssistantMessage }] }),
    })
  })

  /**
   * `session/wait`：等「root 保持空闲」再回 `{}`。
   *
   * 判据只有一条：`ctx.agent.isRunning(会话路径)`。它是跑回合的那一方维护的真信号，
   * 所以「本来就闲」与「跑完变闲」走同一条判定，投递被合并、一次投递多轮都不影响。
   * 每 150ms 看一次；看到「不在跑」后先静置 200ms 再复看，挡住「刚投递、循环还没起来」
   * 那一瞬（只做防抖，正确性不靠它）。
   *
   * 为什么不在这里 await：分发器不等处理方法（`handle` 同步返回），挂一个 Promise
   * 也只是把状态藏起来；显式记 `PendingWait` 更好排查——完成、超时、卸载三条路径
   * 都能把同一串轮询定时器摘干净。
   */
  const handleWait: MethodHandler = (params, id) => {
    if (!initialized) {
      throw new BridgeError(NOT_INITIALIZED, '还没 initialize：客户端必须先完成握手再调 session/wait')
    }
    const sessionId = requireSessionId(params)
    const sole = deps.sessions.soleSessionId()
    if (sole === undefined) {
      // 两个都接受：正在建会话（客户端并发灌 query+wait），或根本不存在。
      // 后者必须立刻报错——放它进等待循环意味着调用方白等 30 分钟才拿到一条超时。
      if (!creatingSessions.has(sessionId)) {
        throw new BridgeError(
          INVALID_PARAMS,
          `没有 sessionId=${sessionId} 的会话：session/wait 不会创建会话，请先 session/query 或 session/resume`,
        )
      }
    } else if (sole !== sessionId) {
      throw new BridgeError(
        INVALID_REQUEST,
        `本进程只支持一条会话：已绑定 ${sole}，不能等 ${sessionId}（见设计 §7.1）`,
      )
    }
    // 已闲 / 在跑 / 正在建，全走同一条轮询：第一次检查后静置 200ms 复看，
    // 两次都不在跑就回 {}；正在建的会话由 pollWait 继续等它建完。
    const waiter: PendingWait = { id, sessionId, timer: null, deadline: Date.now() + WAIT_TIMEOUT_MS }
    pendingWaits.push(waiter)
    pollWait(waiter)
  }

  /** 命令执行期间收下的 `dsc/notice`；执行前清空，执行后拼成结果文本。 */
  let noticeBuffer: string[] = []

  /**
   * 命令期间收到的 notice 拼成一句；一条都没有就用兜底文案。
   *
   * @param fallback - 服务什么也没说时给用户看的那句。
   */
  const noticeText = (fallback: string): string => {
    const captured = noticeBuffer.filter((item) => item !== '')
    return captured.length > 0 ? captured.join('；') : fallback
  }

  /**
   * 执行一条命令。
   *
   * 为什么不走 `ctx.commands.run(...)`：那个口子要一个 `DscRuntime` 实例
   * （`contract/snapshot.ts` 的 UI 侧对象），SDK 形态下没有它。这里直接调各服务，
   * 与 TUI 的 `/permission` `/plan` `/goal` 命中同一批实现，口径一致。
   *
   * @param name - 命令名。
   * @param arg - 命令后面那截参数（已 trim）。
   * @param sessionId - 客户端给的会话 id。
   * @param images - 这条 query 带的**编码图片**（`/plan <文本>` 会连同正文一起投出去）。
   * @param commandId - 这条命令的 id；投递类命令要在**投递之前**记进 `pendingCommandId`，
   *   否则这一轮 turn-end 可能在那两步之间到达，`session.query.completed` 就永远不发。
   * @param markDeferred - 把 commandId 记成「等 turn-end」的动作，由调用方提供。
   * @returns 结果文本与「是否已经把输入投出去、要等这一轮结束才算完成」。
   */
  const runCommand = async (
    name: CommandName,
    arg: string,
    sessionId: string,
    images: string[],
    commandId: string,
    markDeferred: (pending: string) => void,
  ): Promise<{ text: string; deferred: boolean }> => {
    noticeBuffer = []
    switch (name) {
      case 'compact': {
        await deps.compact.run()
        return { text: noticeText('已压缩当前会话的历史'), deferred: false }
      }
      case 'permission': {
        const options = deps.permissionPresets.surface().options
        const preset = options.find((item) => item.name === arg)
        // 未知预设是「native command error」：报错并列出可用值，绝不落到普通提示词。
        if (preset === undefined) {
          throw new BridgeError(
            INVALID_PARAMS,
            `没有名为「${arg}」的权限预设；可用：${options.map((item) => item.name).join('、') || '（无）'}`,
          )
        }
        let notice = ''
        try {
          notice = deps.permissionPresets.use(preset.name)
        } catch (error) {
          throw new BridgeError(INVALID_PARAMS, messageOf(error))
        }
        return { text: noticeText(notice === '' ? `权限预设切到「${preset.label}」` : notice), deferred: false }
      }
      case 'plan': {
        const options = deps.mode.surface().options
        const optionOf = (id: string): TierOptionLike | undefined => options.find((item) => item.id === id)
        if (arg === 'off') {
          deps.mode.setMode('build')
          const option = optionOf('build')
          return {
            text: noticeText(`已回到执行模式${option === undefined ? '' : `「${option.label}」`}`),
            deferred: false,
          }
        }
        deps.mode.setMode('plan')
        const option = optionOf('plan')
        const head = `已进入计划模式${option === undefined ? '' : `「${option.label}」`}`
        if (arg === '') return { text: noticeText(head), deferred: false }
        // 带正文：**先切模式再投递**（切模式要赶在这条消息被模型看到之前生效）。
        markDeferred(commandId)
        deliver(sessionId, arg, images)
        return { text: noticeText(head), deferred: true }
      }
      case 'goal': {
        if (arg === '') {
          const view = deps.goal.goalView()
          return {
            text:
              view === null
                ? '当前没有目标。用法：/goal <一句话说清要交付什么>'
                : `当前目标：${view.objective}（${String(view.rounds)}/${String(view.maxRounds)} 轮，${view.phase}）`,
            deferred: false,
          }
        }
        const head = arg.split(/\s+/)[0] ?? ''
        if (head === 'pause' || head === 'resume' || head === 'clear') {
          const result = deps.goal.goalAction(head)
          if (!result.ok) throw new BridgeError(INTERNAL_ERROR, result.error ?? '目标操作失败')
          // 不在这里再调 persist()：goalAction 内部已经写了一次会话日志（goal 插件），
          // 再写一次会让一次 /goal clear 落两条相同的 payload:null。
          const label = head === 'pause' ? '已暂停' : head === 'resume' ? '已继续' : '已清空'
          return { text: noticeText(`目标：${label}`), deferred: false }
        }
        if (/^edit(?:\s|$)/.test(arg)) {
          const objective = arg.slice('edit'.length).trim()
          if (objective === '') throw new BridgeError(INVALID_PARAMS, '/goal edit 后面要跟新的目标文本')
          const result = deps.goal.goals.editByUser({ objective })
          if (!result.ok) throw new BridgeError(INTERNAL_ERROR, result.error ?? '目标修改失败')
          deps.goal.persist()
          return { text: `目标已改为：${result.snapshot?.objective ?? objective}`, deferred: false }
        }
        const result = deps.goal.goals.create(arg)
        if (!result.ok) throw new BridgeError(INTERNAL_ERROR, result.error ?? '目标建立失败')
        deps.goal.persist()
        // numa 的 `/goal <目标>` 原生命令只建目标、不投首轮（`packages/goal/index.ts:293-299`），
        // 自动续跑只在 `dsc/turn-end` 触发。SDK 侧光建目标等于「没有任何模型活动」，
        // 所以这里把目标原文当普通提示词投一轮，让模型真的开始干。
        markDeferred(commandId)
        deliver(sessionId, arg, images)
        return {
          text: `目标已建立：${result.snapshot?.objective ?? arg}（上限 ${String(result.snapshot?.maxRounds ?? 0)} 轮）`,
          deferred: true,
        }
      }
    }
  }

  /** `session/query`：先认命令，普通输入再投递。 */
  const handleQuery: MethodHandler = async (params, id) => {
    if (!initialized) {
      throw new BridgeError(NOT_INITIALIZED, '还没 initialize：客户端必须先完成握手再调 session/query')
    }
    const sessionId = requireSessionId(params)
    await ensureSession(sessionId)
    const input = parseInput(readParams(params).contentBlocks)

    // 命令识别只看**第一个**文本块（规范：`A recognized command requires one complete
    // text block with only encoded images beside it`，`dsh-sdk-jsonrpc-server/README.md:44`）。
    // 拿拼接后的整段去匹配，`/plan off` + 第二个文本块就会被当成「带正文的 /plan」，
    // 那行字被命令吞掉——所以先按第一块认，再校验附件形状。
    const command = input.firstText === '' ? null : parseCommandLine(input.firstText)
    if (command !== null) {
      if (input.textBlockCount > 1) {
        throw new BridgeError(
          INVALID_PARAMS,
          `命令必须独占唯一的文本块：这条输入有 ${String(input.textBlockCount)} 个文本块，命令后面的文字请另发一条 session/query`,
        )
      }
      if (input.otherBlockCount > 0) {
        throw new BridgeError(INVALID_PARAMS, '命令只接受编码图片作附件：输入里有别的内容块类型')
      }
      if (input.encodedImages.length !== input.images.length) {
        throw new BridgeError(INVALID_PARAMS, '命令只接受编码图片作附件：输入里有非编码（引用式）的图片')
      }
      const commandId = newMessageId()
      let outcome: { text: string; deferred: boolean }
      try {
        outcome = await runCommand(
          command.name,
          command.arg,
          sessionId,
          input.encodedImages,
          commandId,
          (pending) => {
            // 投递之前就记下：turn-end 可能紧接着发生。
            pendingCommandId = pending
          },
        )
      } catch (error) {
        // 命令失败（未知预设 / 目标已存在 / 投递抛错）：不能把「等 turn-end」留在那儿，
        // 否则下一条命令或下一轮的收尾会替它发一条假的 completed。
        pendingCommandId = null
        throw error
      }
      // 简化的 CommandExecution：真实的 `@deepseek-ai/dsh-commands` 不在本仓库依赖里，
      // 这里只填协议对账必需的字段（commandId / name / result.text）。客户端按这个
      // 最小形状也能识别这是一条命令执行结果。
      deps.replyResult(id, {
        kind: 'command',
        execution: { commandId, name: command.name, result: { text: outcome.text } },
      })
      // 投递类命令的 `pendingCommandId` 已经在投递前记好，这里绝不能再赋值：
      // 那一轮 turn-end 可能已经消费掉它了。
      if (!outcome.deferred) notifyQueryCompleted(sessionId, commandId, 'completed', '')
      return
    }

    // 规范：空数组、以及「只有空白文本」的输入拒绝；**纯图片输入合法**。
    if (input.text.trim() === '' && input.images.length === 0) {
      throw new BridgeError(INVALID_PARAMS, 'params.contentBlocks 里既没有正文也没有图片，无处投递')
    }
    const messageId = deliver(sessionId, input.text, input.images)
    deps.replyResult(id, { kind: 'prompt', messageId })
  }

  /** `session/prompt`：纯投递，**不**识别斜杠命令（DSH 本身也不路由）。 */
  const handlePrompt: MethodHandler = async (params, id) => {
    if (!initialized) {
      throw new BridgeError(NOT_INITIALIZED, '还没 initialize：客户端必须先完成握手再调 session/prompt')
    }
    const sessionId = requireSessionId(params)
    await ensureSession(sessionId)
    const input = parseInput(readParams(params).contentBlocks)
    // 同 query：空数组与「只有空白文本」拒绝，纯图片放行。
    if (input.text.trim() === '' && input.images.length === 0) {
      throw new BridgeError(INVALID_PARAMS, 'params.contentBlocks 里既没有正文也没有图片，无处投递')
    }
    const messageId = deliver(sessionId, input.text, input.images)
    deps.replyResult(id, { messageId })
  }

  /**
   * `session/resume`：按映射恢复会话；本进程没绑过就查落盘映射（跨进程恢复）。
   *
   * 规范：resume 恢复的是**已持久化**的会话（`dsh-sdk-protocol/src/types.ts:118-122`、
   * 协议 README:69），不是「本进程碰过的会话」。所以查的顺序是：内存映射 → 落盘映射。
   * 落盘那条的路径必须真的还在；文件没了回 `-32602` 并说清，不猜一个路径去 open。
   */
  const handleResume: MethodHandler = async (params, id) => {
    if (!initialized) {
      throw new BridgeError(NOT_INITIALIZED, '还没 initialize：客户端必须先完成握手再调 session/resume')
    }
    const sessionId = requireSessionId(params)
    let filePath = deps.sessions.filePathFor(sessionId)
    if (filePath === undefined) {
      const sole = deps.sessions.soleSessionId()
      if (sole !== undefined) {
        throw new BridgeError(
          INVALID_REQUEST,
          `本进程只支持一条会话：已绑定 ${sole}，不能恢复 ${sessionId}（见设计 §7.1）`,
        )
      }
      const persisted = deps.sessionStore?.lookup(sessionId)
      if (persisted !== undefined && 'missing' in persisted) {
        throw new BridgeError(
          INVALID_PARAMS,
          `sessionId=${sessionId} 的映射记着日志文件 ${persisted.missing}，但这条会话的日志文件已经不在了：请重新建一条会话，或恢复它的备份`,
        )
      }
      if (persisted === undefined) {
        throw new BridgeError(
          INVALID_PARAMS,
          `没有 sessionId=${sessionId} 的会话映射：本进程尚未建立过会话，请先 session/query`,
        )
      }
      filePath = persisted.filePath
      // 内存里补上：之后的 wait / query 都按「已绑定这条会话」走。
      deps.sessions.bind(sessionId, filePath)
    }
    await deps.session.open(filePath)
    // 规范：resume 用 initialize 时选定的模型路由（同时保留会话自己的 origin 与目录）。
    applyRoute(INTERNAL_ERROR, 'initialize 指定的路由在恢复会话上落不了地')
    routeApplied = true
    deps.replyResult(id, {})
  }

  /**
   * `session/working-directory/get`：读会话的 cwd；**未知 id 会建会话**。
   *
   * 规范（协议 README:56）：`Both return { cwd } and create an unknown Session without
   * starting a model turn`。所以这里和 `set` 同一口径，先 `ensureSession` 再读——
   * 否则「还没建过会话」时会读到进程启动时那条，回给客户端一个不属于它的目录。
   */
  const handleWorkingDirectoryGet: MethodHandler = async (params, id) => {
    const sessionId = requireSessionId(params)
    await ensureSession(sessionId)
    deps.replyResult(id, { cwd: deps.session.current().meta.cwd })
  }

  /**
   * `session/working-directory/set`：同一目录幂等成功，换目录回 -32603。
   *
   * numa 的工作目录写在会话 jsonl 的 meta 行里（`services/types.ts:191-195`），恢复一条
   * 会话时用的是它出生时写下的目录——改 meta 等于伪造会话历史，还会让已有的相对路径
   * 工具结果对不上。所以「改目录」这件事 numa 结构上做不到，只能新开会话；这里如实
   * 报错，不假装改成功。
   *
   * 参数口径按规范（`dsh-sdk-protocol/src/types.ts:142-146,216-217`）：两个方法都回
   * `{ cwd }`，路径必须是可用的绝对目录；**未知 sessionId 也会建会话**（协议 README:56），
   * 所以和 `get` 一样先 `ensureSession`。
   */
  const handleWorkingDirectorySet: MethodHandler = async (params, id) => {
    const sessionId = requireSessionId(params)
    await ensureSession(sessionId)
    const raw = readParams(params).path
    if (typeof raw !== 'string' || raw.trim() === '') {
      throw new BridgeError(INVALID_PARAMS, 'params.path 必须是非空字符串')
    }
    const path = raw.trim()
    assertDirectory(path, 'params.path')
    const current = deps.session.current().meta.cwd
    // 同一条目录：幂等成功。这一步必须放在「拒绝」之前——客户端恢复会话后常会
    // 照原目录再 set 一次，那不是错误。
    if (resolve(path) === resolve(current)) {
      deps.replyResult(id, { cwd: current })
      return
    }
    throw new BridgeError(
      INTERNAL_ERROR,
      `numa 的工作目录是会话自己的数据（写在会话 jsonl 的 meta 里，恢复时按它走），创建后不可改：` +
        `当前「${current}」，请求「${path}」；请在目标目录新开一条会话`,
    )
  }

  /** `initialize`：校验并落实参数、打开握手开关、回 serverInfo。 */
  const handleInitialize: MethodHandler = (params, id) => {
    applyInitializeParams(params)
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
     * 退订七根事件线、撤掉所有还挂着的等待定时器。
     *
     * 挂着的 wait 不逐条回错误：调到这里通常整条连接正要关（插件卸载 / 进程退出），
     * 回出去的帧没人收；客户端会看到 EOF，本来就要按「失败」处理。还挂着的反向请求
     * 由 `transport.dispose()` 统一 reject（`protocol.ts`），不在这里逐条处理。
     */
    dispose(): void {
      // 先立起这个闸：提问轮的定时器可能刚好在这之后发现卡没了，那时不能往已经
      // 交回去的 stdout 写 `user-question.cancelled`。
      disposed = true
      offTranscript()
      offTurnEnd()
      offAgentStatus()
      offChanged()
      offNotice()
      offSubagentStarted()
      offSubagentEnded()
      for (const waiter of pendingWaits.splice(0)) {
        if (waiter.timer !== null) clearTimeout(waiter.timer)
      }
      for (const poll of questionPolls) clearInterval(poll)
      questionPolls.clear()
      noticeBuffer = []
      lastStatus = null
      pendingCommandId = null
      approvalCardId = null
      questionCardId = null
    },
  }
}
