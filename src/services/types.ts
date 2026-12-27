/**
 * 服务契约：内置插件 provide 的全部服务接口 + cordis Context/Events 声明合并。
 *
 * 「万物皆插件」的类型边界：插件只 import 本文件、core/ 实现库与 contract.ts，
 * 服务之间通过 ctx.<name> 访问、通过 dsc/* 事件解耦（禁止直接 import 其他插件）。
 *
 * 事件约定：
 *   - `dsc/changed`      —— 任何影响快照的状态变化后发出（transcript 据此失效缓存）；
 *   - `dsc/notice`       —— 请求写一条 system 条目（transcript 监听）；
 *   - `dsc/session-open` —— 会话已切换（transcript 清空条目、agent 换会话）；
 *   - `dsc/exit`         —— 请求收尾（session close、approval 放行挂起、UI unmount），
 *                          监听器同步执行，随后宿主自行决定是否退进程。
 *
 * @module dsc/services
 */
import type { ApprovalDecision, ApprovalHandler, ApprovalRequest } from '../contract/approval.js'
import type {
  AdditionalPermissionProfile,
  PermissionGrantScope,
  ReviewDecision,
} from '../contract/security.js'
import type { AuditRecord } from '../core/audit.js'
import type { HookJudgement, HooksDoc, HookTrust } from '@pneuma/session-core/hooks.js'
import type { HostBrowserLink } from '../core/host-browser-link.js'
import type { DreamBrief, DreamRecord, DreamVerdictTally, MemoryCell, MemoryConfig, MemoryOperation, MemoryTarget, MemoryWriteResult, WriteOptions } from '../contract/memory.js'
import type { ProviderConfig } from '../core/config.js'
import type { Session, InboxOrigin, SessionNotice, SessionSeeds, SessionTranscriptMark } from '../core/session.js'
import type { UserFileAttachment } from '../core/attachments.js'
import type { ChatMessage, LlmAdapter, LlmRoute, StreamHandlers, StreamRequest, StreamResult } from '../core/llm.js'
import type { WorldStateSection } from '../core/world-state.js'
import type { FileChangeSummary, ToolEntry } from '../core/tools.js'
import type { ReviewScope } from '../core/git-info.js'
import type {
  CreateWorktreeSessionInput,
  ForkWorktreeSessionInput,
  ManagedWorktreeView,
  RemoveWorktreeInput,
  WorktreeUsageView,
} from '../contract/worktree.js'
import type { VoiceAudioInput, VoiceStartInput, VoiceStreamEvent, VoiceTranscribeInput, VoiceTranscribeView } from '../contract/voice.js'
import type {
  LocalAsrPrepareInput,
  LocalAsrStatusView,
  LocalAsrTranscribeRequest,
  LocalAsrTranscript,
} from '../contract/local-asr.js'
import type {
  LiveConfirmInput,
  LiveContextInput,
  LivePlannerHoldInput,
  LivePreferenceInput,
  LiveRealtimeAudioInput,
  LiveRealtimeEvent,
  LiveRealtimeImageInput,
  LiveRealtimeStartInput,
  LiveRealtimeTextInput,
  LiveStartInput,
  LiveStatusView,
  LiveStepInput,
  LiveStepResult,
  LiveSurface,
  RealtimeModelProvider,
} from '../contract/live.js'
import type { CoreEvent } from '../core/events.js'
import type { SkillDefinition, SkillSummary } from '../core/skills.js'
import type { DscPrefs } from '../core/prefs.js'
import type { ToolGuard, ToolGuardChain, ToolObserver } from '../core/tool-guards.js'
import type { PromptContribution } from '@pneuma/session-core/prompt.js'
import type { ContextGateDecision, ContextUsage } from '../core/context-meter.js'
import type {
  ApprovalAnswer,
  ApprovalPolicy,
  ApprovalRequestView,
  ApprovalReviewer,
  ArchivedPage,
  ArchivedSessionView,
  AskQuestionItem,
  AskUserView,
  AskUserViewInput,
  BackgroundOutputView,
  CollaborationMode,
  ConnectionTestView,
  DscRuntime,
  EffortLevel,
  GitSurface,
  GoalResult,
  GoalSnapshot,
  GoalView,
  MarketBrowseResult,
  MarketSkillView,
  ModelChoiceView,
  ModelConfigView,
  Modality,
  ModeSurface,
  PlanDecision,
  PlanView,
  PermissionPresetSurface,
  PolicySurface,
  PresetDraft,
  PresetFileView,
  PresetSurface,
  ProviderDraft,
  ContextInjectionView,
  PromptSectionView,
  RuntimeSnapshot,
  RuntimeSurfaces,
  TeammateView,
  TeamBoardView,
  TodoView,
  TodoWriteResult,
  TranscriptEntry,
  SessionForkResult,
  SessionRestoreResult,
  SessionSummary,
  SettingsField,
  SettingsGroupView,
  SettingsMutation,
  SettingsMutationOk,
  SettingsSectionView,
  SettingsValue,
  SettingsValues,
  SkillInfoView,
  SkillLoadResult,
  SuperagentService,
  ToolPresentationView,
} from '../contract.js'

/** 服务方法允许同步或异步返回（插件提供方常要联网）。 */
export type MaybePromise<T> = T | Promise<T>

/** 会话切换事件负载。 */
export interface SessionOpenPayload {
  /** 新会话实例。 */
  session: Session
  /** undefined = 新建；否则为恢复的 jsonl 路径。 */
  filePath: string | undefined
}

/** 回合事件的会话归属（0.6.48）：turn-start / turn-end 的第二参数。 */
export interface TurnSignal {
  /** 发起回合的会话（meta.id）。 */
  sessionId: string
  /** 同一会话的 jsonl 路径（快照 sessionStates 的键口径）。 */
  sessionPath: string
}

/**
 * 主循环一次请求的用量旁路（`dsc/usage`）：compact 插件据此记服务端用量锚点，
 * 媒体/用量插件也可以监听。带会话归属与记锚点需要的两个现场读数。
 */
export interface UsageSignal extends TurnSignal {
  inputTokens: number
  outputTokens: number
  cacheHitTokens?: number
  cacheMissTokens?: number
  model?: string
  /** 这次请求回来、assistant 落库之后，会话日志的消息条数。 */
  messageCount: number
  /** 发出去的消息正文估算（不含 system / tools；用于反推固定开销）。 */
  sentEstimatedTokens: number
  at: number
}

/** 上下文占用读数（compact 服务的 `contextUsage()` 返回值）。 */
export interface ContextUsageView extends ContextUsage {
  /** 当前模型上下文窗口（token）。 */
  windowTokens: number
  /** tokens ÷ windowTokens（窗口未知时为 0）。 */
  ratio: number
}

/** 上下文门控判定（compact 服务的 `contextGate()` 返回值）。 */
export interface ContextGateView extends ContextGateDecision {
  usedTokens: number
  windowTokens: number
  /** 压力模式下的批量推进阈值（字符）。 */
  pressureAdvanceChars: number
  /** 最近一次模型活动时刻（毫秒；没有记录时省略）。 */
  lastActivityAt?: number
}

/** 跨会话运行状态的变化（0.6.48，dsc/agent-status 的负载）。 */
export interface AgentStatusPayload {
  sessionId: string
  /** 会话 jsonl 路径（侧栏行的 id）。 */
  path: string
  state: 'working' | 'awaiting-approval' | 'idle'
  /**
   * `state === 'idle'` 时这一轮是怎么结束的（0.9.x）：转录层据此把后台会话的
   * 「已完成未读」翻成 error。缺省按 completed 处理——审批 / 提问 / 计划这几个
   * 插件也会发 idle，它们没有「这一轮」可报，不该被写成失败。
   */
  reason?: 'completed' | 'aborted' | 'error'
}

// ── llm ──────────────────────────────────────────────────────────────────────

/** 每次请求的模型路由（定义在 core/llm，这里转出口供插件引用；文件头已同时引入本地绑定）。 */
export type { LlmRoute } from '../core/llm.js'

/** 模型端点路由服务（provider/model 热切换的唯一状态持有者）。 */
export interface LlmService {
  /** 当前端点名。 */
  get provider(): string
  /** 当前模型名。 */
  get model(): string
  /** 当前思考强度档位；'default' = 不声明 thinking 字段（跟随端点默认）。 */
  get effort(): EffortLevel
  /** 当前模型上下文窗口（未知模型按 128k）。 */
  get contextWindow(): number
  /** 当前模型声明的输入模态（没勾照片时，图像在发请求前换成一句说明）。 */
  get inputModalities(): Modality[]
  /** 组装当前路由；端点缺失时抛错（调用方负责转 system 条目）。 */
  route(): LlmRoute
  /**
   * 按**指定会话**组装路由（2026-10-28 起模型与档位按会话存）。
   * 后台 agent / 压缩 / 起标题 / 审批判官用它，不会拿「用户正在看的会话」的模型。
   *
   * @param options.withOutputCap - 是否叠加 SDK 设的会话输出上限（缺省 true）。
   *   压缩摘要这类**辅助请求**传 `false`：上限原本只该 caps 对话模型的输出，
   *   摘要被压到几个 token 会把历史压坏（`src/packages/compact/index.ts`）。
   */
  routeForSession(session: Session, options?: { withOutputCap?: boolean }): LlmRoute
  /** 某个会话现在生效的端点名（会话归因/用量记账用）。 */
  providerOf(session: Session): string
  /** 某个会话现在生效的模型名（用量记账用；避免把后台请求记到当前会话的模型上）。 */
  modelOf(session: Session): string
  /** 某个会话现在生效的思考强度档位。 */
  effortOf?(session: Session): EffortLevel
  /** 某个会话现在生效的上下文窗口（压缩阈值按它算）。 */
  contextWindowOf(session: Session): number
  /**
   * 按指定端点/模型/思考强度组路由，不改动当前选择。
   * 子智能体用它跑角色自己指定的模型；端点或模型不存在时抛错。
   *
   * @param session - 给了就把这条会话的 SDK 输出上限叠上（同样与模型声明取 min）：
   *   SDK 创建的子代理按规范继承父会话的上限。省略 = 不叠（老调用点语义不变）。
   */
  routeTo(provider: string, model: string, effort: EffortLevel, session?: Session): LlmRoute
  /**
   * 注册一个模型协议适配器；端点在 config.yaml 里用 `api: <id>` 选择它。
   * 重复 id 抛错（装配错误不许静默顶替）；返回卸载函数，插件卸载时一并撤销。
   */
  registerAdapter(adapter: LlmAdapter): () => void
  /**
   * 经适配器发一次流式请求。`api` 没有对应的已注册适配器时抛错
   * （消息可直接展示：多半是端点的 api 字段写错或提供它的插件没开）。
   */
  stream(api: string, request: StreamRequest, handlers: StreamHandlers): Promise<StreamResult>
  /** 校验并切换端点/模型；失败抛错（消息可直接展示）。 */
  setModel(provider: string, model: string): void
  /**
   * 解析「[端点/]模型」引用：端点名做**最长前缀匹配**——模型 id 自己可能带斜杠
   * （如 command 端点的 `deepseek/deepseek-v4.1-flash`），按首个斜杠切会把模型名切碎。
   * 没带已知端点前缀时整串当当前端点的模型名（/model 直接打模型名的用法）。
   */
  parseModelRef(ref: string): { provider: string; model: string }
  /**
   * 设置思考强度档位（off=关闭思考，low/high/max=开启思考）。
   * 当前模型没声明这一档时抛错（消息可直接展示），越界的旧档位会随模型切换退回「默认」。
   *
   * @param quiet - 不往对话里写「思考强度设为…」那一行。输入区底栏的滑杆传 true：
   *   每调一次档就写一行 system 记录，既占正文、又要多推一帧快照（调档发顿的来源之一）；
   *   档位本来就在 chip 上显示，读得见。/effort 命令仍走默认值，它要那行回执。
   */
  setEffort(effort: EffortLevel, quiet?: boolean): void
  /**
   * 设置**按会话**的请求输出上限（0.9.1，DSH SDK 的 `initialize.maxTokens` 落点）。
   *
   * 只影响这条会话经 `route()` / `routeForSession()` / 带 session 的 `routeTo()` 组出来的
   * 请求：请求里的 `maxTokens` 取「上限」与「模型自己声明的 maxTokens」中更小的那个；
   * 模型没声明上限时直接用上限。辅助请求（压缩摘要）可以用
   * `routeForSession(session, { withOutputCap: false })` 显式绕开。
   * 值写进会话状态（独立条目，不碰 `setModel` 那份 `model` 记录），所以恢复会话后仍然生效。
   *
   * @param maxTokens - 正整数上限；`null` = 清掉上限，回落到模型配置。
   * @param session - 要设哪条会话；省略 = 当前会话。
   */
  setOutputCap(maxTokens: number | null, session?: Session): void
  /** 可切换模型列表（/model 补全与校验数据源）。 */
  listModels(): ModelChoiceView[]
}

// ── session ──────────────────────────────────────────────────────────────────

/** 会话服务：当前会话持有者 + 列表缓存（快照的 sessions 字段来源）。 */
export interface SessionService {
  current(): Session
  /**
   * 新建（undefined）或恢复指定 jsonl；成功后发出 dsc/session-open。
   *
   * @param filePath - 要恢复的会话 jsonl；省略 = 新建（此时才看 `cwd`）。
   * @param cwd - 新会话的工作目录（绝对路径，必须存在且是目录）。省略时按
   *              「当前会话的目录 → 宿主启动目录」兜底。目录是**会话自己的数据**
   *              （写进 jsonl 的 meta 行），不是进程状态——所以在这里指定目录
   *              不需要重启宿主。给了 `filePath` 时这一项无意义（会话的目录
   *              是它出生时写下的），忽略。
   * @throws 目录不可用（不是绝对路径 / 不存在 / 不是目录）时抛错，界面据此提示。
   * @param seeds - 出厂身份（id / origin / 工作树归属）。只有新建时有意义：恢复会话时
   *                身份已经写在 jsonl 里，传了也忽略。工作树模式用它把「这条会话在哪棵树里」
   *                一起写进 meta 首行——删掉工作树之后，只有这一格还认得出源项目。
   */
  open(filePath?: string, cwd?: string, seeds?: SessionSeeds): Promise<void>
  /** refresh() 填充的会话列表缓存。 */
  readonly sessions: SessionSummary[]
  readonly loading: boolean
  /** 启动时是否成功恢复了历史会话（宿主据此重放历史到 transcript）。 */
  readonly resumedStartup: boolean
  /** 异步刷新会话列表缓存。 */
  refresh(): Promise<void>
  /** 启动期一次性提示（如恢复失败回退），由宿主在就绪后转 system 条目。 */
  readonly startupNote: string | null
  /** 归档一批会话（移进归档区）；当前打开的会话拒绝归档；常驻 agent 先收摊再挪文件。 */
  archive(paths: string[]): Promise<SettingsMutation>
  /** 归档页数据（设置 → 归档的数据源）。 */
  archived(): ArchivedPage
  /** 从归档区恢复一批会话；成功时带回恢复后的活动区路径（按入参顺序）。 */
  restore(paths: string[]): SessionRestoreResult
  /**
   * 永久删除一批会话（移进回收站，30 天后清）。
   *
   * 是异步的：切走不久、还在「空闲保留」名册里的会话握着写入流，要先等它收摊才能挪文件。
   */
  purge(paths: string[]): Promise<SettingsMutation>
  /** 改会话显示名（写 meta.json，不动 jsonl）。 */
  rename(path: string, title: string): SettingsMutation
  /** 置顶或取消置顶一个会话。 */
  setPinned(path: string, pinned: boolean): SettingsMutation
  /** 一个会话里的用户消息清单（数组下标即分叉位置）。 */
  userMessages(path: string): string[]
  /**
   * 只读重放一个会话文件（普通会话 / 归档会话；队友文件由 subagent 的 team.peek 负责）。
   * 不拿写租约、不改文件，供会话选择器预览与后台会话查看使用。
   */
  peek(filePath: string): Promise<import('../contract.js').TranscriptEntry[]>
  /** 分叉会话：复制到第 index 条用户消息之前，成功时给新会话路径。可带 cwd / worktree 覆盖落点。 */
  fork(
    path: string,
    index: number,
    options?: { cwd?: string; worktree?: { repo: string; root: string; ref: string | null; sha: string } },
  ): SessionForkResult
  /**
   * 作废第 keep 条用户消息及其之后的内容（「编辑并重发」用）：日志追加一条 `rewind`
   * 记录并让转录层按截断后的历史重建，之后由调用方把改过的文字重新提交。
   *
   * 与 {@link fork} 的区别：分叉**保住**原会话、另开一条；这条是**在原地**截断重来。
   * 因此它只对「当前正在看的那条会话」有效——别的会话没有常驻的 agent 承接截断后的历史。
   *
   * @param text - 改过的那句话（可选）：作废的是第一条消息时，侧栏标题要跟着换成它，
   *   否则会一直显示那句已经被作废的原文。
   */
  rewind(path: string, keep: number, text?: string): SettingsMutation
}

// ── approval ─────────────────────────────────────────────────────────────────

/** 审批服务：权限模式状态机（沙箱强制层）+ 工具执行的挂起 Promise ↔ UI 审批卡。 */
export interface ApprovalService extends ApprovalHandler {
  /** 当前权限模式（决定自动放行集）。 */
  readonly policy: ApprovalPolicy
  /** 当前审阅者（决定「要问的事」先给谁看）。 */
  readonly reviewer: ApprovalReviewer
  /**
   * 指定会话当前生效的审阅者（队友/后台会话的守卫按它判断，不读当前视图）。
   * 传会话对象时直接读；传 id/路径时按名册或日志解析，解析不到返回 undefined（绝不回落当前会话）。
   */
  reviewerFor?(session: Session | string, sessionPath?: string): ApprovalReviewer | undefined
  /** 权限投影（当前档 + 可切清单 + 当前审阅者 + 可切清单），界面画按钮的数据源。 */
  surface(): PolicySurface
  /** 切换权限模式（写 system 条目告知模型与用户）。 */
  setPolicy(policy: ApprovalPolicy): void
  /** 切换审阅者（同上；`auto-review` = 先给模型判官，判不出来仍会问人）。 */
  setReviewer(reviewer: ApprovalReviewer): void
  /** 当前查看会话挂起的审批视图（0.6.50 起只给本会话的卡，后台会话的卡不跨界）；null = 无。 */
  pendingView(): ApprovalRequestView | null
  /** 这个会话现在有没有挂着审批卡（agent 切走时重发侧栏状态点用）。 */
  pendingFor(filePath: string): boolean
  /**
   * 应答当前挂起审批（无挂起时静默忽略）。
   * @param source - 这个答案从哪儿来：省略 = 宿主界面（桌面端 / 终端），
   *                 `'web'` = 手机浏览器（远程控制）。它只进审计记录。
   */
  answer(answer: ApprovalAnswer, source?: 'app' | 'web'): void
  /** P3：某会话当前生效的增量权限（session + 当前 turn）。 */
  grantsFor?(sessionId: string): AdditionalPermissionProfile
  /** P3：记一次增量权限授权（人工审批通过后调用）。 */
  grantPermissions?(sessionId: string, permissions: AdditionalPermissionProfile, scope: PermissionGrantScope): void
  /** P3：`request_permissions` 工具入口——走完整审批（含 granular / 钩子 / 人工卡）后记授权。 */
  requestPermissions?(input: {
    sessionId: string
    sessionPath?: string
    cwd?: string
    permissions: AdditionalPermissionProfile
    scope: PermissionGrantScope
    reason?: string
    signal: AbortSignal
  }): Promise<ReviewDecision>
}

// ── hooks（安全钩子）───────────────────────────────────────────────────────────

export interface PermissionRequestHookResult {
  /** allow = 钩子明确放行；deny = 拒绝；ask = 要求人工确认；none = 没钩子/无意见。 */
  action: 'allow' | 'deny' | 'ask' | 'none'
  message?: string
  /** 给出结论的钩子来源（审计用）。 */
  source?: string
}

/**
 * 安全钩子服务：规则与脚本的清单、脚本批准状态、命中历史。
 * 拦与问的动作发生在守卫链里（这个服务不负责裁决），它负责让界面与 `/hooks` 看得见现状。
 */
export interface HookService {
  /** 当前配置（含读配置时发现的毛病）。 */
  doc(): HooksDoc
  /** 一条脚本的批准状态与「现在到底能不能跑」；找不到这条脚本返回 null。 */
  trustOf(id: string): HookTrust | null
  /** 只看规则会命中什么（不跑脚本），给 `/hooks` 与自检用。 */
  previewRules(input: {
    toolName: string
    command?: string
    target?: string
    targets?: string[]
    args?: Record<string, unknown>
  }): HookJudgement[]
  /** 最近若干条钩子命中记录（新的在前，从 `~/.dsc/audit.jsonl` 里挑）。 */
  recent(limit?: number): AuditRecord[]
  /** P3：审批请求生命周期的外部钩子（codex 的 PermissionRequest 事件）。 */
  runPermissionRequest?(input: {
    toolName: string
    toolInput?: Record<string, unknown>
    cwd?: string
    sessionId?: string
    sessionPath?: string
    /** 发起请求会话的审批策略（载荷里的 permission_mode，不能拿当前查看会话的）。 */
    permissionMode?: string
    signal?: AbortSignal
  }): Promise<PermissionRequestHookResult>
}

// ── memory（长期记忆）──────────────────────────────────────────────────────────

/**
 * 长期记忆服务：三格清单的现状、写入入口、注入系统提示的那一栏。
 * 存储本体在 `~/.dsc/memory/`，这个服务负责让界面与 `/memory` 看得见现状。
 */
export interface MemoryService {
  /** 三格现状（含额度用量与「被外面改过」的提示）。不传 cwd 就用当前会话的工作目录。 */
  cells(cwd?: string): MemoryCell[]
  /** 当前生效的可调值。 */
  config(): MemoryConfig
  /** 写一批操作（设置页的按钮也走这条路，安检与额度一道不少）。 */
  write(operations: readonly MemoryOperation[], cwd?: string, options?: WriteOptions): MemoryWriteResult
  /** 现在注入系统提示的那一栏（可能为空串）。 */
  snapshot(): string
  /** 重算一份快照：新会话与压缩会自动做，这里留一个人工入口。 */
  refresh(): string
  /**
   * 保守整理：把「从没被引用过、且已经陈旧」的条目移进同目录的 `.archive.md`（只移不删）。
   * 不传 target 就整理全部启用的格子。返回给用户看的一句话（没有可整理的也要说清）。
   */
  prune(target?: MemoryTarget): string
  /**
   * 做梦轮开工：把当前三格的条目快照交出去（{@link DreamBrief}），供做梦器喂给模型。
   *
   * 为什么由记忆服务给料、而不是让做梦器自己读文件：额度、启用开关、条目类型前缀这些
   * 口径只在这里有一份；做梦器只负责驱动模型，永远不直接碰磁盘上的记忆文件。
   * 同时把这一轮标记成「做梦进行中」：写入方据此做静默重算、不挂过期提醒。
   */
  beginDream(input: { sessionId: string; cwd: string }): DreamBrief
  /**
   * 做梦轮收工：清掉「做梦进行中」标记，并返回这一轮被接受的核对判定计数。
   *
   * 不管成功、跳过、被打断还是出错都要调。`isDreaming` 按会话 id 精确匹配，用户会话
   * 不会被误当成做梦写入，所以标记驻留不会直接改用户的写入行为；真实后果是状态一直停在
   * 「上一轮还没收工」（M2 的候选键集跟着驻留），下一次 `beginDream` 之前也没人确认上一轮
   * 真结束了。记成「不进这个状态」比事后猜更省事。
   *
   * 返回的计数由做梦器写进账本（`DreamRecord.verdicts`）：这一轮确认 / 纠正 / 删除各几条。
   * 没有做梦在跑时返回全 0。
   */
  endDream(): DreamVerdictTally
  /**
   * 做梦历史（`/dream list` 与界面读）。
   *
   * 为什么放在记忆服务而不是做梦器：账本 `~/.dsc/memory/.dreams.json` 属于记忆目录，
   * 做梦器只是写账的人；读账留一个入口就够了。最近的在前。
   */
  dreams(): DreamRecord[]
}

// ── mode（协作模式）────────────────────────────────────────────────────────────


/**
 * 协作模式服务：模式状态 + 注册进守卫链的那一道闸门。
 * 模式只管「这一轮允许把手伸多远」，权限模式管「问出来之后怎么裁」，两者互不越界。
 */
export interface ModeService {
  /** 当前查看会话的模式（执行 / 计划 / 探索 / 免打扰）。 */
  readonly mode: CollaborationMode
  /** 指定会话的模式；不传或找不到就按当前查看的会话（后台 agent 的守卫用）。 */
  modeFor(sessionId?: string): CollaborationMode
  /** 协作模式投影（当前档 + 可切清单），界面画档位按钮的数据源。 */
  surface(): ModeSurface
  /** 切换模式：写会话记录（恢复会话时能还原）并广播快照失效。 */
  setMode(mode: CollaborationMode): void
}

// ── presets（模式）────────────────────────────────────────────────────────────

/**
 * 模式服务（presets 插件）：一个模式就是 `~/.dsc/presets/<名字>.md` 一个文件，
 * 管「模型是谁、手上有什么、被叮嘱了什么」。
 *
 * 与协作模式是两根独立旋钮：协作模式决定这一轮允许把手伸多远（工具闸门），
 * 模式决定模型看见什么（提示词 + 工具目录 + 骨架取舍）。模式只做减法，
 * 任何模式都放宽不了安全——审批硬地板与守卫链不看模式。
 */
export interface PresetService {
  /** 当前会话用的模式名。 */
  readonly name: string
  /** 新会话默认用的模式名（读偏好，认不出就回落标准档）。 */
  readonly defaultName: string
  /** 模式投影（当前 + 默认 + 全部可选），界面画卡片与旋钮的数据源。 */
  surface(): PresetSurface
  /** 切换当前会话的模式：写会话记录（恢复会话时能还原）并广播快照失效。
   * 返回给用户看的一句话；名字不存在就抛错。 */
  use(name: string): string
  /** 读一个模式的原文（「查看配置」只读用）；不存在就抛错。 */
  read(name: string): string
  /** 新建或覆盖一个模式，返回给用户看的一句话。 */
  save(draft: PresetDraft): string
  /** 删掉一个自定义模式（内置四个删不掉），返回给用户看的一句话。 */
  remove(name: string): string
  /** 设为新会话默认模式，返回给用户看的一句话。 */
  setDefault(name: string): string
}

/**
 * 打包权限预设（把沙箱档位、权限模式、审阅者捆成一颗按钮）。
 *
 * 只做组合：写口只调 `sandbox.setMode` 与 `approval.setPolicy/setReviewer`，
 * 自己不认识任何执行策略——所以「预设放宽不了安全」是结构上成立的。
 */
export interface PermissionPresetService {
  /** 现在生效的预设名；三项拼不出预设时是 `custom`（推导状态，选不了）。 */
  readonly name: string
  /** 新会话默认的预设名。 */
  readonly defaultName: string
  /** 预设投影（当前 + 默认 + 全部可选），界面画那颗旋钮的数据源。 */
  surface(): PermissionPresetSurface
  /** 切到某个预设：只写实际不同的旋钮，返回给用户看的一句话；名字不存在就抛错。 */
  use(name: string): string
  /** 设为新会话默认预设（空串 = 清掉），返回给用户看的一句话。 */
  setDefault(name: string): string
}

// ── tasks（任务清单 / 计划 / 目标 / 提问）────────────────────────────────────────

/**
 * 任务面服务（todo_write 那一块）：模型自己维护、界面实时显示的清单。
 * 计划、目标、提问各自是另一个功能点，各自的插件提供各自的服务。
 */
export interface TodoService {
  /** 任务清单投影（输入框上方那条清单条的数据源）。 */
  todoView(): TodoView
  /** 写入任务清单（整表替换或按 id 合并），同时落会话记录。 */
  writeTodos(todos: readonly unknown[], merge: boolean): TodoWriteResult
  /** 清空任务清单（用户手动清）。 */
  clearTodos(): void
  /** 任务清单的提示词投影（压缩后重新注入用；空清单返回空串）。 */
  todoPrompt(): string
}

/** 计划交付服务（exit_plan_mode 那一块）：写计划文件 + 弹评审卡等用户批。 */
export interface PlanService {
  /** 挂着等批的计划；null = 无。 */
  pendingPlan(): PlanView | null
  /** 交一份计划等用户批（挂起直到批准/拒绝/中断）。 */
  proposePlan(plan: { file: string; title: string; text: string }, signal: AbortSignal): Promise<PlanDecision>
  /** 回答挂起的计划评审卡；拒绝时可附反馈原话（经 exit_plan_mode 的结果捎给模型）。 */
  answerPlan(decision: PlanDecision, feedback?: string): void
}

/** 模型提问服务（ask_user 那一块）：一次提问最多几个问题、每项几个选项由插件配置决定。 */
export interface AskService {
  /** 挂着等答的提问；null = 无。多题提问整批挂在这里，视图自己带 `questions` 数组。 */
  pendingQuestion(): AskUserView | null
  /** 模型向用户提一个问题（挂起直到有答案或中断）。 */
  ask(question: AskUserViewInput, signal: AbortSignal, sessionPath?: string): Promise<string>
  /**
   * 模型一次问一批（挂起直到全部答完/跳过，或中断）；返回的答案按题序与入参一一对应。
   *
   * 界面在这一批上逐题作答、统一提交，每次 `answerQuestion` 收下当前这一题的答案，
   * 收齐整批才让这个 Promise 落地——所以模型看到的是「一次调用拿回全部答案」。
   * @param sessionPath - 提问会话的 jsonl 路径（0.6.49）：卡跟自己的会话走，缺省按当前会话。
   */
  askMany(questions: readonly AskQuestionItem[], signal: AbortSignal, sessionPath?: string): Promise<string[]>
  /** 回答挂起的提问：第 1 次调用解决第 1 题，第 2 次解决第 2 题…… */
  answerQuestion(answer: string): void
}

/**
 * 目标存储（goal 包内部那台状态机）在契约层露出的形状。
 *
 * 为什么写成结构声明而不 import 那个类：实现类住在 `@pneuma/goal` 包里，
 * 契约层反过来 import 包就把依赖方向倒过来了（services → packages）。这里只声明
 * 调用方会碰的成员，形状与 `packages/goal/goal.ts` 的 `GoalStore` 同构。
 */
export interface GoalStorePort {
  /** 当前目标快照；null = 没有目标。 */
  readonly snapshot: GoalSnapshot | null
  /** 驱动器该不该继续塞续跑消息（phase=active 且已上膛）。 */
  readonly shouldContinue: boolean
  /** 进程本地开关：重启或切会话后为 false。 */
  readonly armed: boolean
  /** 上膛 / 卸膛。 */
  setArmed(value: boolean): void
  /** 从会话日志恢复目标本体（恢复后一律卸膛）。 */
  restore(snapshot: Partial<GoalSnapshot> | null): void
  /** 建新目标（同会话已有未完成目标时拒）。 */
  create(objective: string, maxRounds?: number): GoalResult
  /** 标完成（模型可调用，前提是真的做完了）。 */
  complete(): GoalResult
  /** 报告阻塞（必须写清卡在哪）。 */
  block(reason: string): GoalResult
  /** 用户暂停。 */
  pauseByUser(): GoalResult
  /** 用户恢复 / 上膛。 */
  resumeByUser(): GoalResult
  /** 用户改目标文本或轮次上限。 */
  editByUser(patch: { objective?: string; maxRounds?: number }): GoalResult
  /** 用户清掉目标。 */
  clearByUser(): GoalResult
  /** 跑完一轮后记账；到上限自动转 blocked。 */
  countRound(): GoalSnapshot | null
}

/** 会话目标服务（goal 那一块）：跨轮自动续跑与它的刹车。 */
export interface GoalService {
  /** 会话目标投影；null = 没设目标。 */
  goalView(): GoalView | null
  /** 目标存储（goal 工具与自动续跑驱动器共用）。 */
  readonly goals: GoalStorePort
  /** 用户侧目标动作（暂停 / 继续 / 清空 / 放宽轮次上限）。 */
  goalAction(action: 'pause' | 'resume' | 'clear' | 'extend'): SettingsMutation
  /**
   * 自动续跑驱动器向目标要一轮：目标 active 且已上膛时把轮次 +1 并返回要补发给模型的话。
   * 只要还有卡片在等用户做决定，或轮次跑到上限，就返回 null（不隔着一张卡硬推）。
   */
  takeGoalRound(): string | null
  /**
   * 把当前目标快照写进**会话日志**（`state('goal')` 条目），恢复会话靠它。
   *
   * 为什么要单独暴露：target 的写口（`goals.create` / `editByUser` / `goalAction`）
   * 只改内存状态；不改日志的话，进程重启或恢复会话后目标就没了。
   * **空目标也要写**：清空后追加一条 `goal = null` 盖掉上一份真目标，否则恢复时又把
   * 清掉的目标读回来（`src/packages/goal/index.ts` 的 `persist` 注释记了这次报障）。
   *
   * @param session - 要写哪条会话；省略 = 当前会话。
   */
  persist(session?: Session): void
}

// ── guards / surfaces / waiting（三个内核扩展点）────────────────────────────────

/**
 * 工具守卫链服务（内核 API v4）：一次工具调用动手之前该问谁。
 * 模式注册 order 10 的那一位，审批注册 order 30 的那一位；循环只问结果。
 */
export interface GuardService extends ToolGuardChain {
  /** 注册一位守卫；返回退订函数。同 id 后注册者顶掉先注册者。 */
  register(guard: ToolGuard): () => void
  /** 注册一位工具结果加工者（遮红是内置唯一一位）；返回退订函数。 */
  registerObserver(observer: ToolObserver): () => void
  /** 当前链上的守卫（按询问顺序，自检与诊断用）。 */
  readonly chain: ToolGuard[]
}

/**
 * 快照片段注册表服务（内核 API v4）：界面快照里每一块状态投影由功能点自己登记。
 * 装配快照的那一层因此不认识任何具体功能。
 */
export interface SurfaceService {
  /**
   * 登记一片投影。
   * @param id - 界面读取时用的键（同时是 RuntimeSurfaces 的那个键）。
   * @param read - 每次装配快照时调用，所以功能点改内容不用通知谁。
   * @returns 退订函数。
   */
  register<K extends keyof RuntimeSurfaces>(id: K, read: () => RuntimeSurfaces[K]): () => void
  /** 装配当前全部投影（界面快照的 surfaces 字段就是它的返回值）。 */
  build(): RuntimeSurfaces
  /** 已登记的片段键（按登记顺序，自检与诊断用）。 */
  readonly ids: string[]
}

/**
 * 「正在等人」登记表（内核 API v4）：审批卡、计划卡、提问卡各登记一位。
 * 谁想自动往下推（例如目标续跑），先问这里有没有人挂着，不必认识每张卡。
 */
export interface WaitingService {
  /**
   * 登记一位正在等用户做决定的卡片；返回退订函数。
   *
   * 判定可以收一个会话归属（会话 id）：不传 = 问「全进程有没有卡」，给了就只算那条
   * 会话的卡。老式登记方（不区分会话的第三方插件）照旧写 `() => boolean`，它对任何
   * 会话都算「在等」——按会话查询不会把它漏掉（已知取舍，见 anyFor）。
   */
  register(id: string, pending: (owner?: string) => boolean): () => void
  /** 当前有哪些卡片在等人（按登记顺序）。 */
  readonly ids: string[]
  /** 是否有任何卡片在等人（全进程口径：界面、诊断用）。 */
  readonly any: boolean
  /**
   * 指定会话（`meta.id`）有没有卡片在等人——目标续跑、定时投递这类按会话的消费者用它。
   *
   * `any` 是粗口径，拿它判「这条会话能不能往下走」会把后台会话的卡也算进来（P0-6）。
   * 老式 `() => boolean` 登记对任何会话都返回真，所以外部插件按老契约登记一次仍会挡住
   * 所有会话——这是「不区分会话」的兼容取舍，不是漏判。
   */
  anyFor(owner: string): boolean
}

// ── tools ────────────────────────────────────────────────────────────────────

/**
 * 内核扩展点的「谁在问」。
 *
 * 0.6.48 起宿主里同时常驻多个会话的 agent（切走的那一轮在后台继续跑），而工具目录
 * 与系统提示都是**按会话**算的（模式是会话的属性，见 plugins/presets.ts）。扩展点
 * 因此多带这一格：不传就按「当前查看的会话」算——单会话调用方（界面、诊断、/命令）
 * 因此不必改一行。
 */
export interface AgentScope {
  /** 发起方会话 id（缺省 = 当前查看的那个会话）。 */
  sessionId?: string
  /** 发起方工作目录（提示词读哪份 AGENTS.md；缺省 = 那个会话自己的目录）。 */
  cwd?: string
}

/** 工具注册表服务：外部插件注入新工具的唯一入口。 */
export interface ToolService {
  /** 注册一个工具；返回退订函数。 */
  register(entry: ToolEntry): () => void
  /** 全量目录（队友按工牌从它里面挑；界面、工具检索、守卫链也读它）。 */
  list(): ToolEntry[]
  /**
   * 注册一个「主会话目录投影」（内核 API v5）：入参是当前目录，返回要递给模型的那份。
   *
   * 只做减法——返回的必须是入参的子集，别用它凭空造工具：模型能调用的名字必须真的
   * 在注册表里，否则守卫链按名字找不到它，审计也就无从谈起。
   * @param fn - 第二个参数是`谁在问`（会话）；按会话算的投影（模式白名单）靠它取对归属。
   * @param id - 投影名（宿主日志与诊断用）。
   * @returns 退订函数。
   */
  project(
    id: string,
    fn: (tools: readonly ToolEntry[], scope?: AgentScope) => readonly ToolEntry[],
  ): () => void
  /**
   * 主会话要发给模型的那份目录（过一遍全部投影，按注册顺序）。
   * 只有 agent 循环读它；队友、界面、工具检索一律走 {@link list}。
   * @param scope - 谁在问（省略 = 当前查看的会话）。每个常驻 agent 传自己的会话 id，
   *   否则后台跑的那一轮会拿到「你此刻点开的会话」的模式白名单。
   */
  visible(scope?: AgentScope): ToolEntry[]
}

// ── jobs ─────────────────────────────────────────────────────────────────────

/** 作业的一行（{@link JobsService} 的视图，不带输出缓冲）。 */
export interface JobView {
  id: string
  /** 发起会话 id；不知道归属的调用方（脚本、老探针）没有这一项。 */
  owner?: string
  status: 'running' | 'completed' | 'failed' | 'killed'
  command: string
  startedAt: number
  finishedAt?: number
  exitCode: number | null
}

/**
 * 后台作业表（tools-default 插件提供；插件没开时不存在，读它要用 `ctx.get('jobs')`）。
 *
 * 为什么要有这个口：作业表原本只在 tools-default 内部用，作业的 `owner` 已经写的是
 * 发起会话 id（`bash.ts` 的 `launch` 收 `ctx.sessionId`），但外面查不到「这个会话还有
 * 几个作业在跑」。superagent 的执行器要在 worker 回合结束后等这些作业收尾（对齐上游
 * `executor/background.ts` 的 `untilQuiet`），只能靠这个口。
 *
 * 只有查询与终止：作业的启动仍在 bash 工具上（`run_in_background`），这个服务不提供
 * 第二套启动路径——「命令 → shell」的进程边界留在 `bash.ts` 收口。
 */
export interface JobsService {
  /** 某个会话（owner）起的作业；不给 owner = 全部。 */
  list(owner?: string): JobView[]
  /** 某个会话还在跑的作业（`status === 'running'`）。 */
  running(owner: string): JobView[]
  /**
   * 等一个作业结束（完成 / 失败 / 被终止）。
   * @returns true = 已经不在跑；false = 超时或信号先中止。
   */
  wait(id: string, timeoutMs: number, signal?: AbortSignal): Promise<boolean>
  /**
   * 终止一个作业（整树收尾，已收输出保留，还能用 `job_output` 读）。
   * @returns true = 真的收了一个在跑的；false = 它已经不在跑，或没有这个作业。
   */
  kill(id: string): boolean
}

// ── commands ─────────────────────────────────────────────────────────────────

/** 斜杠命令元数据。 */
export interface CommandSpec {
  name: string
  /** 参数占位提示（空 = 无参数）。 */
  args: string
  description: string
  /**
   * 中文短名（2–4 字），三端的 `/` 菜单第一列用它，英文 `name` 排在它后面当副标。
   *
   * 为什么名字与说明之外还要一份短名：`description` 是给 `/help` 的一句话，最长的那条
   * 二十多字，塞进菜单行左边会把英文名挤没（dsh 的菜单也是这么分两列的：标题短、说明在右）。
   * 缺省不填 = 这一行只显示英文名——外部插件注册的命令没人替它起中文名，失败关闭。
   */
  label?: string
  /**
   * T44：回合跑着的时候还能不能用（codex slash_command 的 available_during_task 矩阵）。
   * 缺省 'allow'（外部命令不知道自己安不安全，按可用处理）；内置表逐条声明。
   * 派发时统一查这一位——桌面 / TUI / 远端从同一个闸过，不再各防各的。
   */
  duringTask?: 'allow' | 'deny'
  /**
   * 这条命令要收一段自由输入（不是从候选里挑的参数）。
   *
   * 有它就表示：输入框回车时**不执行**，只把 `/<名字> ` 补进输入并显示 `hint`，
   * 让用户在后面写要求；再按回车才带着写好的要求执行。缺省 = 回车直接执行。
   */
  input?: { hint: string }
  /**
   * 壳（桌面 / 手机那份插件化界面）的 `/` 菜单里列不列、能不能执行。
   *
   * 缺省 false 是**失败关闭**：外部插件注册的命令默认不进界面菜单，内置表里逐条标过才
   * 放行（清单与理由在 `packages/commands-core/commands-completion.ts`）。界面通道（`core/ui-methods.ts`）
   * 要的正是这一位：`runUiCommand` 只派发标了它的命令。
   */
  shell?: boolean
}

/** 补全面板的一项（命令候选与模型候选共用）。 */
export interface CompletionItem {
  /** Tab 补全时填入输入框的完整文本。 */
  insert: string
  label: string
  description: string
  /**
   * 中文短名（命令候选才有；模型候选没有）。桌面壳与手机端拿它当第一列，
   * `label` 退到第二列；终端面板 2026-11-21 起对齐 dsh 改成两栏（左栏 token、
   * 右栏中文说明），不再读这一位。
   */
  title?: string
}

/** 命令执行期 UI 回调。 */
export interface CommandContext {
  openPicker(): void
  /** 打开模型选择面板（/model 无参数时；桌面端可映射到自己的模型面板，无可忽略）。 */
  openModels(): void
  /**
   * 打开子代理总览（/agents）。可选：桌面端可以映射到自己的面板，暂未接的端
   * 忽略该回调（命令本身仍注册，/help 里可见）。
   */
  openAgents?(): void
  /**
   * 打开设置页（/settings [搜索词]）。可选：桌面端映射到自己的设置窗口，暂未接的端
   * 忽略该回调（命令本身仍注册，/help 里可见）。搜索词由 TUI 设置页用来过滤字段。
   */
  openSettings?(query?: string): void
  /**
   * 打开模式选择浮层（/preset 无参数时）。可选：暂未接的端忽略——裸命令保持
   * 「notice 当前模式 + 可选清单」的旧行为（桌面端有自己的设置 → 模式页）。
   */
  openPresets?(): void
  /**
   * 打开技能选择浮层（/skills 无参数时）。可选：暂未接的端忽略——裸命令保持
   * notice 清单的旧行为（桌面端有自己的技能中心页）。
   */
  openSkills?(): void
  /**
   * 切换思考块的展开显示（/thinking；缺省参数 = 翻转，传值为显式设置）。
   * 可选：会话内没有思考块可折的端忽略（此时命令报「当前界面不支持」）。
   */
  toggleThinking?(visible?: boolean): void
  /**
   * 这条回调来自壳（`runUiCommand` 那条受限通道），不是终端。
   *
   * 为什么命令要看得到它：注册表两边共用，而壳只放行 `shell: true` 那批。
   * `/help` 得按通道给清单，否则壳里会把 16 条跑不了的命令也列出来（2026-10-27 查账）。
   */
  shell?: boolean
  notice(text: string): void
}

/** 命令处理器入参。 */
export interface CommandInvocation {
  args: string[]
  runtime: DscRuntime
  ui: CommandContext
}

export type CommandHandler = (invocation: CommandInvocation) => void

/** 命令注册表服务：内置与外部命令的单一真源。 */
export interface CommandService {
  /** 注册一条命令；返回退订函数。同名注册覆盖旧项。 */
  register(spec: CommandSpec, handler: CommandHandler): () => void
  /** 全部已注册命令（/help 与补全数据源）。 */
  specs(): CommandSpec[]
  /**
   * 执行一条 `/...` 输入；参数错误经 notice 反馈。
   * @returns 输入是否为命令（false = 普通消息）。
   */
  run(input: string, runtime: DscRuntime, ui: CommandContext): boolean
}

// ── transcript ───────────────────────────────────────────────────────────────

/**
 * 会话流服务：core 事件折叠器 + RuntimeSnapshot 快照源（UI 状态中心）。
 *
 * 转录只有一份：「当前查看的那个会话」那一份。工具卡、system 行都是**某个会话的现场**，
 * 不是全局广播，所以三个写入口（emit / system / plan）都收最后一个可选参数
 * `owner`（会话 id）——带了归属又不是当前会话的，直接丢掉，连快照失效都不做。
 *
 * 为什么必须由调用方交代归属、而不是这里猜：写卡片的代码（PTC 脚本、压缩、文件预览）
 * 自己知道在为哪个会话干活，转录层只知道「此刻用户在看谁」。不传 = 全局提示
 * （启动横幅、插件加载失败这类本来就不属于任何会话的行），照写。
 */
export interface TranscriptService {
  /** 折叠一条 core 事件（可见变化时自动失效快照）。 */
  emit(event: CoreEvent, owner?: string): void
  /**
   * 追加一条 system 条目。
   * @param level - `'error'` 表示要人处理的问题：界面弹一次提示，不铺在首屏；缺省只进日志。
   * @param command - 这条是输入框 `/` 命令的输出：空会话欢迎态也要画在首屏。
   * @param owner - 归属会话 id；带了又不是当前会话的，丢掉。
   */
  system(text: string, level?: 'info' | 'error', command?: boolean, owner?: string): void
  /** 追加一条计划卡条目（提交评审与批完各更新一次）。 */
  plan(view: PlanView, owner?: string): void
  /**
   * 恢复会话时把历史消息重放为条目（启动恢复/session-open 场景）。
   * @param toolErrors 会话日志记的工具异常标记（`Session.toolErrors`），
   *                   决定了重放出来的工具卡是「已拒绝」「失败」还是「完成」。
   * @param fileChanges 成功 write / edit 的实际改动（`Session.fileChanges`），
   *                    决定轮尾「文件已更改」卡要不要出现。
   */
  replayHistory(
    messages: readonly ChatMessage[],
    toolErrors?: ReadonlyMap<string, string>,
    fileChanges?: ReadonlyMap<string, readonly FileChangeSummary[]>,
    /** dsh 插件的卡片数据（Session.presentations），重放时缝回工具卡。 */
    presentations?: ReadonlyMap<string, ToolPresentationView>,
    /** 回合提示（Session.notices）：模型重试、失败原因，按 ts 插回消息之间。 */
    notices?: readonly SessionNotice[],
    /**
     * 转录落位记录（`Session.marks()`）：系统提示卡与上下文注入卡。
     *
     * 这两类内容不在消息流里（系统提示是请求头、注入是投影塞进去的），只能靠日志里
     * 记下的 `after`（写这条时日志里有几条消息）插回原位；没有锚点的老记录落到轮首。
     */
    marks?: readonly SessionTranscriptMark[],
  ): boolean
  subscribe(listener: () => void): () => void
  getSnapshot(): RuntimeSnapshot
  /** 手动失效快照缓存并通知订阅者。 */
  touch(): void
}

// ── compact ──────────────────────────────────────────────────────────────────

/** 上下文压缩服务。 */
export interface CompactService {
  /**
   * 每轮请求前的自动压缩检查（超阈值时折叠历史）。
   * T41：signal 是调用方那一轮的取消信号——用户打断时压到一半的模型调用跟着停。
   * 0.6.48：target 是发起请求的 agent 自己的会话（常驻多 agent 下不能再看「当前
   * 查看的会话」）；缺省按当前会话算。
   */
  check(signal?: AbortSignal, target?: Session): Promise<void>
  /** 手动压缩（/compact），结果经 dsc/notice 反馈。回合运行中会被守卫挡下（防落库交错）。 */
  run(): Promise<void>
  /**
   * 请求报「上下文装不下」时的强制压缩：忽略触发线与「历史太短」检查直接折叠一次。
   * @returns true = 确实压缩了（调用方可以重试请求）；false = 没压出空间（原样报错）。
   *   T41：signal 是调用方那一轮的取消信号。target 同 check()。
   */
  forceCompact(signal?: AbortSignal, target?: Session): Promise<boolean>
  /**
   * 当前压缩口径（/status 展示用）：自动压缩触发线百分比与摘要后保留条数。
   * 值现读插件配置，设置页保存后立刻是新值——与 check() 的判定同源。
   */
  describe(): { autoCompactPercent: number; keepRecent: number }
  /**
   * 登记一段「摘要之外必须原样带过去」的文本。
   * 任务清单、会话目标这类内容经摘要模型一转就会被改写走样，所以由功能点自己登记原文；
   * 压缩插件因此不认识任何具体功能。
   * @param contribute - 每次压缩时调用，返回要附在摘要后面的文本（空串 = 这次没有）。
   * @returns 退订函数。
   */
  registerCarry(contribute: () => string): () => void
  /**
   * 当前会话的上下文占用估算：优先用最近一次请求的服务端用量锚点（+ 之后新增消息），
   * 拿不到锚点才退回本地估算 + 最近一次请求反推的固定开销。
   */
  contextUsage(target?: Session): ContextUsageView
  /**
   * 上下文门控判定：压力（占用 ≥ 窗口 × pressureRatio）或空闲（距离上次模型活动
   * ≥ idleMinutes）才允许投影层推进清理点（改写缓存前缀）。
   */
  contextGate(target?: Session): ContextGateView
  /** 丢掉某条会话的用量锚点（压缩改写历史后调用；固定开销保留）。 */
  invalidateContext(sessionId: string): void
}

/**
 * 旧工具结果微压缩的投影估算（microcompact 插件提供）。
 *
 * 为什么要这个服务：微压缩是**请求体投影**，不改会话日志——模型真正收到的那份请求
 * 可能早就把旧工具结果换成了占位符。压缩插件在「请求爆窗了要不要压摘要」这一刻
 * 必须看投影后的体积，否则会为了一个本来装得下的请求去牺牲历史。
 */
export interface MicrocompactService {
  /**
   * 按当前配置把旧工具结果换成占位符之后，整段消息的估算 token 数。
   * 门槛没达到（清得太少不划算）或总开关关掉时，返回原文的估算值。
   * @param messages - 要估算的消息（与请求体同一份）。
   */
  projectedTokens(messages: readonly ChatMessage[]): number
}

// ── agent ────────────────────────────────────────────────────────────────────

/**
 * 一条会话的「外部驱动」（2026-11-18）。
 *
 * 有些会话不是常驻注册表造的那条 MiniAgent 在跑：队友的会话由 subagent 插件自己建循环，
 * 它按角色工牌裁过工具与提示词，不能拿标准的 `makeAgent` 顶替（那会丢掉角色约束）。
 * 但用户又该能像开主会话一样打开它、往里说话——所以这里只交出三个动作：投递、中止、在跑没在跑。
 * 其余（正文重放、输入框、快照）都走主会话那套，因为会话本体就是一个普通 `Session`。
 */
export interface ForeignAgentDriver {
  /** 投一条用户输入（跑动中进收件箱、闲置时唤起一轮）。 */
  followup(text: string, images?: string[], origin?: InboxOrigin, files?: UserFileAttachment[]): void
  /** 打断正在跑的回合。 */
  interrupt(): void
  /** 有没有一轮在跑（切回这条会话时转录层要补「回合中」状态）。 */
  isRunning(): boolean
  /** 排队输入的三个动作（输入框下方的队列条）；驱动方不给就按「改不动」处理。 */
  editQueued?(index: number, text: string): boolean
  removeQueued?(index: number): boolean
  steerQueued?(index?: number): boolean
}

/**
 * Agent 服务：ReAct 循环的对外操作面（0.6.48 起按会话常驻多 agent）。
 */
export interface AgentService {
  /**
   * 提交一条消息（排队执行）。
   * @param images - 随消息发送的图片（data URL 清单）。
   * @param sessionId - 目标会话（meta.id）。缺省投给当前查看的会话；指定时投给那个
   *   会话的常驻 agent（跑动中进收件箱、闲置的唤醒一轮后台回合），没有常驻 agent
   *   就写进会话文件等用户回去再说（不打断也不抢跑）。
   * @param origin - 这条是用户来源还是机器来源（缺省 `'user'`）。只影响回合跑动中入箱
   *   时界面把它画在输入框上方（机器通知）还是下方（用户排队）——见 `InboxOrigin`。
   * @param files - 视频 / 通用文件的落盘元数据（模型侧只看到路径句柄）。
   */
  followup(text: string, images?: string[], sessionId?: string, origin?: InboxOrigin, files?: UserFileAttachment[]): void
  /**
   * 取消在跑的回合。缺省停当前查看的会话；指定 jsonl 路径时停那个**后台**会话
   * （路径语义与 sessionFor/isRunning/stop 一致，侧栏的行标识就是路径）——
   * 挂着的审批卡随信号兜底成 reject，回合以 aborted 收尾。
   */
  interrupt(filePath?: string): void
  /**
   * 改一条排队中的输入（当前查看会话的收件箱，界面上的队列条）。0.6.67 起
   * 「入箱」不再当对话条目画，队列条是它的唯一界面，所以这三个动作与
   * {@link followup} 是一套：提交 → 排队 → 编辑 / 删除 / 插话。
   * @returns 是否真的改了；那条已经出账（越界）时返回 false。
   */
  editQueued(index: number, text: string): boolean
  /** 撤掉一条排队中的输入。 */
  removeQueued(index: number): boolean
  /**
   * 插话：把第 index 条提到队首并打断当前回合（收尾出账后它先发）。
   * @param index - 省略则保持原顺序把整队送进去。
   */
  steerQueued(index?: number): boolean
  /** 那个会话有没有常驻 agent（生产者决定「投递」还是「写文件等用户回来」）。 */
  hasAgent(sessionId: string): boolean
  /**
   * 那条会话现在有没有能接住用户输入的一方（2026-11-19）：常驻 agent，或
   * {@link attach} 登记过驱动的外部循环（队友）。都没有 = 输入框该显示成只读说明。
   *
   * 为什么单独给这一条：`hasAgent` 只认常驻表，拿它判「能不能说话」会把在册的队友
   * （由 subagent 插件自己的循环驱动）误判成不能说话。
   */
  acceptsInput(sessionId: string): boolean
  /** 按 jsonl 路径找常驻会话实例（session.open 复用常驻会话、避免重复拿写租约）。 */
  sessionFor(filePath: string): Session | undefined
  /** 按会话 id 找会话实例（常驻的，或 {@link attach} 登记过的；后台 agent 的权限/提示词按它取自己的会话）。 */
  sessionById(sessionId: string): Session | undefined
  /**
   * 登记一条**不经常驻注册表**的会话，只让它按 id 查得到。
   *
   * 为什么要这个口：superagent 的 worker 会话是执行器自己 `Session.create` 造的
   * （`packages/superagent/adapters/executor.ts`），不是本插件开的常驻 agent。
   * 于是 `sessionById(workerId)` 查不到，而两条路都靠它认归属：
   *   - `subagent` 工具按 `runCtx.sessionId` 找父会话，查不到就回落
   *     `ctx.session.current()`——那会派到用户**正在看**的会话名下；
   *   - 后台作业的完成通知按 `owner` 投递，而 owner 就是 worker 会话 id。
   *
   * 只登记会话、不登记 MiniAgent：`hasAgent` / `followup` 仍按常驻注册表算，
   * 所以这个口不会让「不在册」的会话被误当成常驻 agent 去唤醒。
   * 生命周期由调用方管：会话关掉时自己 {@link detach}。
   *
   * @param driver - 驱动这条会话的那个循环（2026-11-18）。给了它，这条会话就变成
   *   「可被用户打开、可往里说话」的一等会话：`session.open(它的路径)` 复用它而不是
   *   重建，切到它时不再另造常驻 agent，`followup` / `interrupt` 交给 driver。
   *   队友的会话就走这条（driver = 队友自己的 MiniAgent）。
   */
  attach(session: Session, driver?: ForeignAgentDriver): void
  /** 摘掉 {@link attach} 的登记；执行器关会话时调。没有登记就是空操作。 */
  detach(sessionId: string): void
  /** 那个会话的常驻 agent 正在跑回合吗（切回运行中会话时转录层补「回合中」状态）。 */
  isRunning(filePath: string): boolean
  /**
   * 停下并收摊那个会话的常驻 agent（归档/删除工作区的前置动作，对齐 dsh 的
   * stopActivity）：排队输入按归档语义丢弃，在跑的回合取消，等完全收摊
   * （注册表移出、写租约释放）才 resolve。没有常驻 agent 就是空操作。
   */
  stop(filePath: string): Promise<void>
}

// ── prompt ───────────────────────────────────────────────────────────────────

/**
 * 投影的「注入录音机」：投影往请求里追加了内容，就报一条摘要（{@link ContextInjectionView}）。
 *
 * 为什么由投影自己报、而不是内核去 diff 消息数组：只有注入方知道「这是什么、从哪来的」。
 * diff 出来的东西只能说「多了一段文本」，说不出它是环境快照还是待办提醒。
 */
export type ContextInjectionReporter = (view: ContextInjectionView) => void

/**
 * 请求组装扩展点（内核 API v3）：插件往系统提示里加一段话，或者改写要发给
 * 模型的那份消息。两者的注册都返回 disposer，插件卸载即撤销。
 */
export interface PromptService {
  /**
   * 注册一段附加系统提示。
   * @param id - 归属键（例如插件名），同名后注册者顶掉先注册的。
   * @param text - 每次组装请求时调用，所以插件改内容不用重启。
   * @param options.order - 段落位置：小的排前面。内置刻度是身份 0、做事方式 10、
   *   工具规范 20、模式条款 30、插件贡献 60（缺省）、指令文件 200、技能目录 210、模型信息 890。
   *   易变的内容请往大数值放，前面的稳定段才能一直命中服务端提示缓存。
   * @param options.block - 归并目标：传 `'agents-md'` 时不单独成段，而是并进
   *   `# agentsMd` 块（与 AGENTS.md / CLAUDE.md 同一个块）。长期记忆索引走这条路；
   *   缺省 = 按 order 单独成段。
   */
  register(
    id: string,
    text: (scope?: AgentScope) => string,
    options?: { order?: number; block?: 'agents-md' },
  ): () => void
  /**
   * 注册一个「骨架取舍」（内核 API v5）：拼系统提示时按登记顺序应用，拿到全部候选段的
   * id，返回要留下的那些。模式（presets 插件）用它把「做事方式」这类叮嘱段整段摘掉，
   * 极简档因此只剩一段固定提示词。
   *
   * 一个都不注册时，提示词的段清单与顺序与没有这个扩展点时逐字节一致（默认档的承诺）。
   * 它只影响提示词文本：审批硬地板、命令策略这些代码里的守卫不受它影响。
   *
   * @param id - 过滤器名（诊断与文档用）。
   * @returns 退订函数。
   */
  registerSkeletonFilter(
    id: string,
    fn: (ids: readonly string[], scope?: AgentScope) => readonly string[],
  ): () => void
  /**
   * 注册一个「模型可见投影」：对发给模型的消息做一次**纯函数**改写——同一输入永远
   * 同一输出、不读不改注册表之外的任何状态。
   *
   * 这是 dsh「Model-visible ⟺ logged」不变量的个人版达成方式：会话日志只存原文，
   * 模型看见什么 = 日志原文按注册序应用全部投影的结果，投影是命名且可复算的定义，
   * 任何人拿日志都能重建请求。往请求里**加**日志上没有的内容（LSP 诊断、钩子话术）
   * 的投影，必须同时用 `session.appendNote` 把加的东西落进日志。
   *
   * 第三个参数是「注入录音机」（2026-11 加）：投影往请求里追加了内容，就调它报一条
   * {@link ContextInjectionView}，转录层据此记一张「上下文注入」卡（只记摘要，不记正文）。
   * 只在真发出的那次请求里回调——投影自己不必知道是第几轮、也不必碰会话日志。
   *
   * @param id - 投影名（诊断与文档用）。`fold-system`、`drop-images` 是内核保留名。
   * @param options.order - 应用次序，小的先做。内置刻度：插件投影 60（缺省）、
   *   fold-system 500（多条 system 并进头部一条）、env-facts 600（环境事实快照附在请求末尾）、
   *   image-diet 550（历史里太久/太多的图换成占位）、env-facts 600、drop-images 900（模型没勾照片时兜底）。
   */
  registerProjection(
    id: string,
    fn: (messages: ChatMessage[], session?: Session, report?: ContextInjectionReporter) => ChatMessage[],
    options?: { order?: number },
  ): () => void
  /**
   * 注册一段「环境事实」：拼进每次请求末尾那条 user 快照（与日期 / 平台 / 工作目录同一格）。
   *
   * 为什么要这个口（2026-10-30 报障）：沙箱档位与当前模式以前是系统提示词里的两段。
   * 这两样东西**会变**——用户切一次权限、换一次模式，系统提示词就从变化点开始整段不同，
   * 服务端前缀缓存当场全失效。实测一个 60K 上下文的会话切一次权限，下一次请求只有
   * 4K 命中、59K 未命中。挪到请求**末尾**之后，前缀原样复用，变化只落在尾巴这一点。
   * dsh 的做法更彻底（系统提示词追加到历史里，不改第 0 条），这里先取等价且改动最小的一条。
   *
   * @param id - 片段名（诊断与覆盖用；同 id 后注册的赢）
   * @param fn - 现算这段文本；返回空串表示这一轮没有内容要附
   */
  registerEnvFacts(id: string, fn: (session?: Session) => string): () => void
  /** 已注册段（带顺序），拼提示词时与内核自己的段合并；外部插件一般不必直接调。 */
  sections(scope?: AgentScope): PromptContribution[]
  /**
   * 拼出这一轮要用的完整系统提示词（内置骨架 + 各注册段 + 指令文件 + 技能目录）。
   * 环境事实不在这份提示词里（2026-10-03 起）：内核的 env-facts 投影把它作为
   * 请求末尾的 user 快照附上——它每天都会变，放提示词里会把服务端前缀缓存整段打掉。
   * @param cwd - 会话工作目录（决定读哪份 AGENTS.md）。
   * @param scope - 谁在问（省略 = 当前查看的会话）：模式那段话、段的取舍都按它算，
   *   后台会话的 agent 因此拿到的是自己那一档，不会拿到你此刻点开的会话的模式。
   */
  systemPrompt(cwd: string, scope?: AgentScope): string
  /**
   * 拼这一轮的系统提示，**同时**给出分段清单（卡片「系统提示」用的摘要）。
   *
   * 为什么与 {@link systemPrompt} 分两个方法而不是改它的返回类型：正文调用方（压缩插件
   * 拼摘要时的系统提示）只要字符串，改动它等于让每个调用方都去拆包；清单只有转录层要。
   * 两个方法走同一段拼装逻辑，列表与正文必然同源。
   */
  systemPromptParts(cwd: string, scope?: AgentScope): { text: string; sections: PromptSectionView[] }
  /**
   * 按注册序应用全部投影（含内置 fold-system / drop-images），得到真正发给模型的那份消息。
   * 这条链是纯函数管道：日志原文 + 这份定义 = 模型看见的内容。
   * @param messages - 已经拼好系统提示的那份。
   */
  /**
   * 应用投影链。第二参数是发起请求的会话（0.6.48 常驻多 agent）：env-facts 这类
   * 按会话取 cwd 的内置投影靠它取对归属；缺省按当前会话算。
   *
   * 第三参数是注入录音机：传了就会把「这次请求真注入了什么」逐条报出来（转录层据此
   * 记卡片）。同一份输入跑两次（校验重建）会各报一遍，调用方按需取第一次的。
   */
  rewrite(messages: ChatMessage[], session?: Session, report?: ContextInjectionReporter): ChatMessage[]
}

// ── world-state ──────────────────────────────────────────────────────────────

/**
 * World-state 服务：把低/中频变化的模型可见状态做成「首轮全量、之后只发变化」的分段，
 * 以 `context` 记录追加进会话历史（不另存基线状态；基线从可见 context 记录派生）。
 */
export interface WorldStateService {
  /** 注册一段 history 通道的状态段；同名后注册的顶掉先注册的。返回退订函数。 */
  register(section: WorldStateSection): () => void
  /**
   * 注册一段骨架过滤器（与 prompt 的 skeleton filter 同语义）：拿到全部段 id，返回要留下的。
   * 极简预设等用它把状态段一起摘掉。
   */
  registerFilter(
    id: string,
    fn: (ids: readonly string[], scope?: { sessionId: string; cwd: string }) => readonly string[],
  ): () => void
  /**
   * 这条会话是否启用 world-state（缺省 true）。superagent 这类自带完整提示词契约的
   * 会话显式 opt-out；`prompt` / `memory` / `env-facts` / `sync` 都按它判定。
   */
  isActive(sessionId: string): boolean
  /**
   * 为一条会话关掉 world-state（其他会话不受影响）；返回恢复函数。
   * 幂等：同一会话重复调用只保留一次 opt-out。
   */
  disableFor(sessionId: string): () => void
  /**
   * 请求组装前同步一次：读各段快照、与可见基线比较，把需要发的状态追加成一条 context 消息。
   * 幂等（重试再调不会重复追加）；单段出错跳过并上报 notice，不拖垮请求。
   * 会话 opt-out 时直接跳过（不追加任何状态）。
   * `stateSession`：状态读取归属会话（队友传派它的 owner 会话；记录仍写在 `session` 里）。
   */
  sync(
    session: Session,
    options?: { route?: { provider: string; model: string }; stateSession?: Session },
  ): void
}

// ── team ─────────────────────────────────────────────────────────────────────

/**
 * 智能体团队服务：由 subagent 插件提供，插件关着时这个服务不存在（可选属性）。
 * 侧栏的「队友」列表、只读查看与管理动作都走它，UI 因此不必知道队友文件放在哪。
 */
export interface TeamService {
  /** 队友清单，含已经收工的（来自 `~/.dsc/team/roster.json`）。 */
  list(): TeammateView[]
  /**
   * 本进程里还活着的队友会话（按会话 id 或 jsonl 路径找）；找不到返回 null。
   * 自动审查取队友的完整历史时优先用它，避免读盘拿到尚未 flush 的旧日志。
   */
  liveSession?(sessionId?: string, filePath?: string): Session | null
  /**
   * 队友会话的归属会话（权限/模式/沙箱都记在归属会话上）；不是队友会话返回 null。
   * 供直接调用 approval.decide 的工具（如 skill_write）把会话身份归到父会话。
   */
  ownerOfSession?(sessionId?: string, filePath?: string): Session | null
  /**
   * 一个会话的共享任务板（只读）。
   *
   * 为什么按会话要参数：状态面板画的是「用户正在看的那条会话」的板，而队友认领时
   * 必须落到派它的那条会话（后台跑着时用户可能已经切走）——两边都不能看「当前会话」。
   */
  board(sessionId: string): TeamBoardView
  /** 只读重放一个队友的运行记录，返回可渲染的对话条目。 */
  peek(file: string): Promise<TranscriptEntry[]>
  /**
   * 用户在名册里点开一位队友：正文区打开它那条真会话（2026-11-19）。
   *
   * 为什么不是「打开文件」这么简单：收工的队友在本进程里已经没有循环，直接开会话只能看，
   * 输入框里的字没处投递。可续接的（`mode !== 'one-shot'`）先按名册里冻结的工牌复活一份
   * 循环，打开后就能直接接着说话；一次性的、或复活不了（角色定义没了、文件被别的窗口
   * 占着）的按只读记录打开，并在对话流里说一句为什么。
   */
  open(name: string): Promise<void>
  /**
   * 收掉一个队友（打断当前这一轮并从在场名单里摘掉）。
   * 与 `subagent` 工具的 `stop` 是同一条路：来自用户界面，署名是用户。
   * @returns 给用户看的一句话；名字不存在时这句话就是明确的错误说明（不抛错）。
   */
  stop(name: string): Promise<string>
  /**
   * 给队友投一句话（写进它的信箱并叫醒）。与 `subagent` 工具的 `message` 同一条路。
   * @returns 给用户看的一句话；名字不存在或话是空的，这句话就是明确的错误说明（不抛错）。
   */
  message(name: string, text: string): Promise<string>
  /**
   * 把一个收工的队友从名册移除，运行记录文件一并删除（它只在名册里可达），
   * 名字随之释放、之后派出的队友可以复用。还在干活的队友不接受移除——先停止。
   * @returns 给用户看的一句话；名字不存在或还在干活，这句话就是明确的错误说明（不抛错）。
   */
  remove(name: string): Promise<string>
  /**
   * 收掉某个会话派出的**全部**队友。
   *
   * 为什么要有：superagent 的 worker 停了之后，它派出去的队友不该继续跑——那些
   * 队友的父会话已经没人认领了。上游同一步是 `stopSubagents`
   * （`executor/background.ts:141-153`），由执行器在工单结束时调。
   * @returns 收掉的队友名；一个都没收就是空数组。单个收不掉不影响其它的。
   */
  stopBySession(sessionId: string): Promise<string[]>
}

/**
 * 只读代码审查通道（T45）：由 subagent 插件提供，/review 命令的升级路径。
 * 派出去的队友工牌被强制压到只读交集（工具 = read/glob/grep，审批 = forbid），
 * 与角色文件怎么改无关——审查通道天然安全，不靠配置自觉。
 *
 * 一次审查的范围与完整 diff 由 `core/git-info.ts` 的 `collectReviewScope` 备好落盘，
 * 这里只负责派队友、记状态、叫停。
 */
export interface ReviewService {
  /**
   * 派一个只读审查队友（后台），审查完成后 findings 以
   * `<review-findings>` 包裹写进发起会话（渲染层解析成卡片；不打断当前会话的模型轮）。
   * @returns ok=false 时 reason 是给用户看的一句话（额度满/角色不可用等），调用方回落。
   */
  spawn(request: ReviewSpawnRequest): ReviewSpawnResult
  /** 最近一次审查的状态与结论；没有记录返回 null。 */
  status(): ReviewStatusView | null
  /** 取消当前会话正在跑的审查；没有在跑返回 false。 */
  cancel(): boolean
}

/** /review 交给审查通道的输入：落盘好的范围 + 关注点。 */
export interface ReviewSpawnRequest {
  /** 取数结果（完整 diff 已落盘，队友自己按 offset/limit 读）。 */
  scope: ReviewScope
  /** 用户写在 /review 后面的关注点；空 = 不限。 */
  focus: string
}

/** 派审查队友的结果：ok=false 时 reason 说明原因并回落主会话轮。 */
export type ReviewSpawnResult = { ok: true; name: string } | { ok: false; reason: string }

/** 一次审查的状态视图（`/review-status` 的数据源；记录文件里的字段与它同形）。 */
export interface ReviewStatusView {
  /** running = 还在跑；finished = 已收工（含被取消）。 */
  state: 'running' | 'finished'
  /** 开始时间（毫秒时间戳）。 */
  startedAt: number
  /** 范围的一句话描述（`ReviewScope.label`）。 */
  target: string
  /** 收工后的 findings 正文；还在跑时没有。 */
  findings?: string
}

// ── skills ───────────────────────────────────────────────────────────────────

/**
 * 技能提供方：本地目录之外，外部插件也能挂一个技能来源（例如公司内部库）。
 * 返回的条目里 `local: false`，技能中心只展示不提供启停与导入。
 */
export interface SkillProvider {
  /** 提供方名字（进 SkillSummary.source，也用于日志）。 */
  readonly name: string
  /** 重名裁决用的小者赢；内置目录占用 100/200/300/400，插件请用 500+。 */
  readonly rank: number
  /** 列出可用技能（cwd = 当前会话工作目录，供项目级源使用）。 */
  list(cwd: string): MaybePromise<SkillSummary[]>
  /** 按名字取正文；不存在返回 undefined。 */
  get(name: string): MaybePromise<SkillDefinition | undefined>
}

/** 技能市场提供方（外部插件可挂自己的源；内置实现见 packages/config-core/market.ts）。 */
export interface SkillMarketProvider {
  readonly name: string
  /** 浏览可安装条目（抛错 = 源不可用，错误原因会显示在技能中心）。 */
  browse(refresh?: boolean): MaybePromise<MarketSkillView[]>
  /** 安装到 ~/.dsc/skills/，返回一句给用户看的落点说明。 */
  install(name: string): MaybePromise<string>
}

/** 技能服务：发现、启停、正文读取与模型可见目录。 */
export interface SkillService {
  /** 全部来源合并 + 重名按 rank 裁决 + 启停过滤后的清单（技能中心数据源）。 */
  list(): SkillInfoView[]
  /** 读正文（含被停用的技能，便于技能中心预览）。 */
  read(name: string): Promise<SkillLoadResult>
  /** 启停一个本地技能（虚拟条目返回错误原因）。 */
  setEnabled(name: string, enabled: boolean): SettingsMutation
  /** 注册外部技能提供方；返回退订函数。 */
  registerProvider(provider: SkillProvider): () => void
  /** 注册外部市场源；返回退订函数。 */
  registerMarket(market: SkillMarketProvider): () => void
  /** 市场浏览（内置源 + 插件注册源）。`query` 只对搜索型源（skills.sh）有意义。 */
  browseMarket(source: string, refresh?: boolean, query?: string): Promise<MarketBrowseResult>
  /** 市场安装。 */
  installMarketSkill(source: string, name: string): Promise<SettingsMutation>
  /** 用户级技能目录（技能中心的导入目标）。 */
  readonly userDir: string
  /**
   * 模型可见目录文本（`<available_skills>` 段）。
   * 无可用技能时返回空串，调用方据此决定是否拼接。
   */
  catalogText(): string
}

// ── settings ─────────────────────────────────────────────────────────────────

/**
 * 设置分区声明：内置分区与外部插件贡献的分区走同一套注册接口。
 * 字段清单必须可 JSON 序列化——桌面端只渲染声明，插件不提供组件。
 */
export interface SettingsSectionSpec {
  /** 分区 id，同时是 UI 的导航键；建议 `<插件名>-<分区名>`。 */
  id: string
  title: string
  subtitle?: string
  /**
   * 分区内的子页分组（dsh 同款）：字段声明 `group: <组id>` 归进组里，TUI 根页
   * 只画一行「组标题 … ›」、Enter 进子页才见组内字段，桌面端渲染成组头。
   * 字段 key 与 values/save 链路不因分组改变——组只是展示层的收拢。
   */
  groups?: SettingsGroupView[]
  /** 导航顺序，小者在前；内置：通用 0、模型 10、技能 20、关于 900。 */
  order?: number
  /**
   * true = 这块界面由桌面端自己画（结构化数据，通用表单渲染器表达不了），
   * 此时 fields 返回空数组，数据走 SettingsService / SkillService 的专门方法。
   */
  custom?: boolean
  /**
   * true = 这个插件代管的分区要进桌面端的设置页（在插件注册时声明，见
   * {@link SettingsService.registerSection} 的第二参）。给的是「内核级功能」：
   * 桌面端设置页只列 `builtin: true` 的分区，而这些功能不属于内核自己注册的那几档。
   * 不声明时插件分区照旧只出现在插件中心那张卡上。
   */
  inSettings?: boolean
  /**
   * 并进哪个分区（2026-11-06）：填了父分区 id，这个分区**不再单开一页**，
   * 父页末尾按 order 把它整块画出来（标题、说明、控件都还是它自己的）。
   *
   * 为什么走注册声明而不是让父分区硬编子分区清单：子分区属于贡献它的插件，
   * 父页（「通用」）不必知道谁并了进来；父分区不存在时退回独立分区，不藏内容。
   */
  parent?: string
  /** 分区内的控件清单（值从 values() 取）。 */
  fields(): SettingsField[]
  /** 当前控件值（打开分区时调用）。 */
  values(): MaybePromise<SettingsValues>
  /**
   * 控件写入；返回字符串 = 失败原因（老契约，校验不过的短报错），
   * 返回 {@link SettingsMutationOk} = 成功（`notice` 是给用户看的回执文案），
   * 返回 void = 成功且无回执，抛错 = 失败原因。
   */
  save?(key: string, value: SettingsValue): MaybePromise<string | void | SettingsMutationOk>
  /**
   * 按钮动作；返回字符串 = 完成后的提示文案（变成长在控件下面的一行字），
   * 返回 {@link SettingsMutationOk} = 文案之外再带一份结构化数据给界面（如「连接手机」的
   * 配对码与二维码地址，界面据此弹窗而不是闪一条通知）。
   */
  action?(name: string): MaybePromise<string | void | SettingsMutationOk>
}

/** 设置服务：分区注册表 + 模型配置读写 + 偏好持久化。 */
export interface SettingsService {
  /**
   * 注册一个设置分区；返回退订函数。
   * @param options.inSettings - true = 这个插件代管的分区也进桌面端设置页
   *   （投影出来的 `builtin` 为 true）。内核级功能（例如远程控制）用它；
   *   普通插件分区不传，仍旧只出现在插件中心那张卡上。
   */
  registerSection(section: SettingsSectionSpec, options?: { inSettings?: boolean }): () => void
  /** 分区清单（按 order 排序；`builtin` = 内核内置分区，或声明了 inSettings 的插件代管分区）。 */
  sections(): SettingsSectionView[]
  values(id: string): Promise<SettingsValues>
  /** 写入一个控件；分区不存在或校验失败返回错误原因。 */
  save(id: string, key: string, value: SettingsValue): Promise<SettingsMutation>
  /** 执行分区按钮。 */
  action(id: string, name: string): Promise<SettingsMutation>
  /** 模型配置全貌（读 config.yaml，缺 key 的端点也在列表里）。 */
  modelConfig(): ModelConfigView
  saveProvider(draft: ProviderDraft): SettingsMutation
  /**
   * 拉一个端点线上可用的模型清单（T23）：GET {baseUrl}/models，OpenAI / ollama 形状都认。
   * 端点不存在、连不上或应答认不得时抛错（消息可直接展示）。
   */
  discoverModels(provider: string): Promise<string[]>
  /**
   * 测一次端点连接：拿这个端点真发一次最小对话请求（走与正常对话同一条链路）。
   * 端点不存在 / 这个端点还没有模型时抛错；请求本身失败折成 `{ ok: false, error }` 返回。
   */
  testConnection(provider: string, model?: string): Promise<ConnectionTestView>
  removeProvider(name: string): SettingsMutation
  setProviderKey(name: string, apiKey: string | null): SettingsMutation
  /** 写默认端点/模型，并对当前会话立即生效。 */
  setDefaultModel(provider: string, model: string): SettingsMutation
  /**
   * 换一份配置文件用（写 settings.json 的 configFile；空串 = 回出厂那份）。
   * 校验不过（不是绝对路径 / 读不了 / 不是能解析的 YAML / 没有 providers）就抛错，不落偏好。
   */
  setConfigFile(path: string): SettingsMutation
  /** 界面层偏好。 */
  prefs(): DscPrefs
  /** 合并写偏好并应用（权限模式/思考强度立即生效，市场源即时生效）。 */
  setPrefs(patch: Partial<DscPrefs>): DscPrefs
  /**
   * 监听偏好写盘：每次写成功的此刻同步回调，返回退订函数。
   * 用途是远程控制这类「开关一改就要实时起停服务」的功能点，不必去轮询 settings.json。
   */
  watchPrefs(listener: (prefs: DscPrefs) => void): () => void
  /** 宿主内核 API 版本（关于分区展示，外部插件兼容性判定的基准）。 */
  readonly kernelApiVersion: number
  /** dsc 版本号与配置路径（关于分区）。 */
  about(): { version: string; apiVersion: number; home: string; skillsDir: string; pluginsDir: string }
}

// ── git ──────────────────────────────────────────────────────────────────────

/**
 * git 观测服务（git 插件提供）：当前工作区的分支与改动读数。
 *
 * 读面是给快照用的那一片（`surfaces.git`）；{@link refresh} 是给写类 op 的催拍口——
 * 切了分支 / 建了分支之后，桌面 dock 的写类 handler 调它一次，界面那颗钮当场跟上，
 * 不必等下一个 12 秒。
 */
export interface GitService {
  /** 最近一次的读数（同步：快照片段在装配时读，不能等 I/O）。 */
  snapshot(): GitSurface
  /** 催一拍：立刻重取一次（写类 git op 落盘后调）。 */
  refresh(): void
}

// ── voice ────────────────────────────────────────────────────────────────────

/**
 * 语音识别（voice 插件提供）。
 *
 * 只做「一段字节 → 一句文本」：麦克风采集在页面里，宿主不碰设备权限。取消按页面生成的
 * 票据对齐，所以分屏里两个输入框同时录音也各收各的。
 */
export interface VoiceService {
  transcribe(input: VoiceTranscribeInput): Promise<VoiceTranscribeView>
  /** 开始一次实时流式识别（火山通道）；结果经 `dsc/voice-event` 推回界面。 */
  startRealtime(input: VoiceStartInput): Promise<void>
  /** 送一个实时音频块（base64 PCM16LE 16kHz 单声道）；连接未就绪时由实现排队。 */
  sendRealtime(input: VoiceAudioInput): Promise<void>
  /** 结束实时识别，等最终结果经 `dsc/voice-event` 的 `final` 回来。 */
  finishRealtime(requestId: string): Promise<void>
  /** 撤掉一次正在进行的转写 / 实时识别；票据不认识（已结束）返回 false。 */
  cancel(requestId: string): boolean
}

// ── local-asr ────────────────────────────────────────────────────────────────

/**
 * 本地离线语音识别（local-asr 插件提供）。
 *
 * 模型按需下载到 `~/.dsc/models/`，推理在独立子进程里用 sherpa-onnx CPU 完成；
 * voice 插件的 `local` 通道与 live-computer 的本地唤醒词都走这里。
 */
export interface LocalAsrService {
  /** 当前准备 / 运行状态（同步，面板轮询它看进度）。 */
  status(): LocalAsrStatusView
  /** 开始后台准备模型（下载 + 校验）；立即返回状态，进度经 status() 读。 */
  prepare(input?: LocalAsrPrepareInput): Promise<LocalAsrStatusView>
  /** 取消正在进行的准备（幂等）。 */
  cancel(): Promise<LocalAsrStatusView>
  /** 模型已校验，可以直接转写（worker 可以在空闲后被回收，下次转写自动拉起）。 */
  ready(): boolean
  /** 转写一段 16kHz 单声道 16 位 PCM WAV；空文本原样返回，由调用方决定是否报「没听清」。 */
  transcribe(input: LocalAsrTranscribeRequest, signal?: AbortSignal): Promise<LocalAsrTranscript>
  /** 收掉 worker 与队列（插件卸载时调）。 */
  dispose(): Promise<void>
}

// ── live-computer ────────────────────────────────────────────────────────────

/**
 * 实时看屏操作（live-computer 插件提供）。
 *
 * 界面负责连续采集、叠加层绘制与用户交互；宿主负责模型规划、安全判定与 koffi
 * 原生输入。`registerProvider` 是真实时模型适配器的接缝：首版注册表为空，走内置
 * 回退规划器。
 */
export interface LiveComputerService {
  start(input?: LiveStartInput): Promise<LiveStatusView>
  stop(): Promise<LiveStatusView>
  status(): LiveStatusView
  step(input: LiveStepInput): Promise<LiveStepResult>
  confirm(input: LiveConfirmInput): Promise<LiveStepResult>
  registerProvider(provider: RealtimeModelProvider): () => void
  /** 开实时链路（provider 适配器在宿主侧；事件经 `dsc/live-event` 推回界面）。 */
  realtimeStart(input?: LiveRealtimeStartInput): Promise<LiveStatusView>
  realtimeAudio(input: LiveRealtimeAudioInput): Promise<void>
  realtimeImage(input: LiveRealtimeImageInput): Promise<void>
  realtimeText(input: LiveRealtimeTextInput): Promise<void>
  setContext(input: LiveContextInput): Promise<LiveStatusView>
  setPlannerHold(input: LivePlannerHoldInput): Promise<LiveStatusView>
  setPreference(input: LivePreferenceInput): Promise<LiveStatusView>
  realtimeStop(): Promise<LiveStatusView>
  /** 开唤醒词监听（空闲时按 wakeWordAsr 用本地离线 SenseVoice 或 Qwen 实时转写识别口令；命中后广播 wake-detected）。 */
  wakeStart(): Promise<LiveStatusView>
  /** 送一块唤醒词监听音频（PCM16 16k 单声道 base64，只送 VAD 判定的人声片段）。 */
  wakeAudio(input: LiveRealtimeAudioInput): Promise<void>
  /** 提交当前人声片段，让服务端完成转写并回填转录事件。 */
  wakeCommit(): Promise<void>
  /** 停止唤醒词监听（幂等）。 */
  wakeStop(): Promise<LiveStatusView>
}

// ── worktree ─────────────────────────────────────────────────────────────────

/**
 * 受管工作树（worktree 插件提供）。
 *
 * 三个动作的语义在 `contract/worktree.ts` 里写死了（界面看着那份），这里只重复一句
 * 宿主侧的约定：**建树与开会话是一步**——分两步会闪一个空会话，而且失败时界面要自己
 * 收拾中间状态，那是插件该干的活。
 */
export interface WorktreeService {
  /** 建树 → 在树里开新会话（cwd = 树）→ 发首条消息。任一步失败都清掉残留再抛错。 */
  createSession(input: CreateWorktreeSessionInput): Promise<{ sessionPath: string }>
  /** 列出受管工作树：给 repo = 只列那个仓库；不给 = 全部受管工作树（设置页）。 */
  list(input?: { repo?: string }): Promise<ManagedWorktreeView[]>
  /** 算一棵受管工作树的占用与最近修改时间；目录缺失返回 null。 */
  measure(input: { path: string }): Promise<WorktreeUsageView | null>
  /** 删除一个受管工作树；有会话在用 / 终端开着 / 有改动时抛错。 */
  remove(input: RemoveWorktreeInput): Promise<void>
  /** 从源会话分叉到一条新工作树（可带入未提交改动）。 */
  forkSession(input: ForkWorktreeSessionInput): Promise<{ sessionPath: string }>
}

// ── desktop-dock ─────────────────────────────────────────────────────────────

/** dock 服务：桌面端面板的工作区文件系统 + git 能力（op/payload 透传协议）。 */
export interface DockService {
  /**
   * 处理一次 dock 请求（fs-list / fs-read / git-status / git-branches / git-stage /
   * git-unstage / git-commit / git-checkout / git-branch-create / git-log / git-diff）。
   */
  handle(op: string, payload: Record<string, unknown>): Promise<unknown>
  /** 初始工作目录落在某棵工作树里的终端数量（删除工作树前检查；旧实现可以没有这一格）。 */
  terminalsUnder?(root: string): number
}

/**
 * 后台作业与终端会话的收口（tools-default 插件提供）：状态面板「终端」区的停止动作
 * 与只读输出面走它。开工的两条路（bash 的 run_in_background / terminal 工具）仍在工具面，
 * 这里只有「收」与「读」。
 */
export interface BackgroundWorksService {
  /**
   * 收掉一个正在跑的后台作业（`job-N`，走 job_kill 那套整树收尾）或持久终端会话
   * （`term-N`，等价 terminal close）。
   * @param id - 作业 / 会话 id；两种前缀各自路由，陌生 id 抛错（错误原文就是给用户的说明）。
   * @returns 给用户看的一句话。
   */
  stop(id: string): string
  /**
   * 只读读一次输出快照（状态面板「终端」区点开的那一页轮询它）。
   *
   * 与 {@link stop} 同口径的归属校验：只读**当前查看会话**起的那条；id 不认识、或属于
   * 别的会话时抛错。返回形状带 `text / status / totalChars / from / droppedChars / atEnd`
   * ——`droppedChars > 0` 就是「头部丢字」，界面据此报出来（对照参考实现的 truncated/gap）。
   *
   * 读的是**尾部窗口**、且**不动模型的增量读游标**（走表上的 peek 而非 read/output），
   * 所以界面按秒轮询不会把模型下一次 `job_output` / `terminal read` 该读到的输出吃掉。
   */
  read(id: string): BackgroundOutputView
}

/** 一个 MCP server 的连接状态（给设置页与自检看，不进模型上下文）。 */
export interface McpServerInfo {
  name: string
  transport: 'stdio' | 'http'
  /** 这个 server 暴露了几个工具。 */
  tools: number
  state: 'ready' | 'connecting' | 'failed'
  /** state 为 failed 时的原因原文。 */
  problem?: string
  /** T24：server 声明了 resources 能力时，列出来的资源条数（没声明/没连上不填）。 */
  resources?: number
  /** T24：server 声明了 prompts 能力时，列出来的模板条数（没声明/没连上不填）。 */
  prompts?: number
}

/** 一个 MCP 工具在目录里的样子（渐进披露的检索对象）。 */
export interface McpToolInfo {
  /** 完整工具名，形如 `mcp__<server>__<tool>`；模型与守卫链看到的都是它。 */
  name: string
  server: string
  tool: string
  description: string
  /** JSON Schema（OpenAI function 参数格式）。 */
  parameters: Record<string, unknown>
  risk: 'read' | 'write' | 'exec'
}

/**
 * MCP 客户端（mcp 插件提供；插件没开时不存在）。
 *
 * 命令式四个方法构成的能力面：查连接状态、列工具目录、按真名调用、把 schema 从
 * 每轮请求里撤下。最后一个是给 Tool Search 用的——由工具目录的持有者自己决定
 * 哪些工具留在台面上，免得两处各存一份「谁可见」的判断。
 */
export interface McpService {
  /** 已配置的 server 及其连接状态。 */
  servers(): McpServerInfo[]
  /** 当前可用的 MCP 工具目录（与是否已注册进 ctx.tools 无关）。 */
  tools(): McpToolInfo[]
  /** 按完整工具名调用；结果已过防注入围栏。 */
  call(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<string>
  /**
   * 把已注册进 `ctx.tools` 的动手类（write / exec）MCP 工具撤下，只留在本服务里供渐进披露；
   * 只读工具留在台面上——它们靠 `risk: 'read'` 免审批，撤下去就只剩走 `tool_call` 的审批卡。
   * 幂等。
   */
  deferSchemas(): void
  /**
   * 撤销 {@link deferSchemas}：把动手类工具重新挂回 `ctx.tools`（幂等）。
   *
   * 为什么要成对：撤下是 Tool Search 的决定，它停用或关掉开关时必须能收回；
   * 没有这个方法，MCP 的动手类工具会一直缺席，只能重启宿主才恢复。
   */
  restoreSchemas(): void
}

/** 一条跨会话检索命中。 */
export interface SessionSearchHit {
  sessionId: string
  /** 会话 jsonl 的绝对路径，可直接交给 openSession 打开。 */
  file: string
  cwd: string
  /** 命中那一行属于谁：user / assistant / tool / summary。 */
  role: string
  /** 命中行的记录时间戳（毫秒）；老日志没有就是 0。 */
  ts: number
  /** 命中处前后各截一段的正文片段。 */
  snippet: string
  /** 命中所在行号（从 1 数），供精确定位。 */
  line: number
  /**
   * true = 这条是宽松召回的结果：严格逐字相邻没有命中，按「每组命中多数两字词」找出来的。
   * 调用方要把这层意思说给用户/模型，别让人把模糊命中当成原话。
   */
  fuzzy?: true
}

/** {@link SessionSearchService.search} 的可选条件。 */
export interface SessionSearchOptions {
  /** 最多返回几条，缺省由插件配置决定。 */
  limit?: number
  /** 是否把归档区（`sessions/.archived/`）也算进来。 */
  includeArchived?: boolean
  /** 只搜这个工作目录下的会话。 */
  cwd?: string
  /**
   * 严格查询一条都没命中时，是否再按「多数两字词」找一次（缺省 true）。
   * 传 false 就只要严格结果。
   */
  fuzzy?: boolean
}

/**
 * 跨会话全文检索（session-search 插件提供；插件没开时不存在）。
 *
 * 检索走旁路索引，不改会话 jsonl 的主格式：索引坏了重建即可，会话历史不受影响。
 */
export interface SessionSearchService {
  /**
   * 按关键词检索历史会话正文；中文按 bigram 切词，所以 1-2 字词也命中。
   * 严格逐字相邻一条都没命中时，按「每组过半两字词」兜底召回一次，这些结果带 fuzzy 标记；
   * 传 fuzzy: false 只要严格结果。
   */
  search(query: string, options?: SessionSearchOptions): Promise<SessionSearchHit[]>
  /** 丢掉索引整表重建（回填用）。 */
  rebuild(): Promise<void>
  /** 索引现状：建了几个文件、多少词项、最后更新时间。 */
  stats(): { files: number; terms: number; updatedAt: number }
}

/**
 * 审批灾难地板的只读视图（approval-floor 插件提供；插件没开时不存在）。
 *
 * 地板排在守卫链最前面，它判过的东西后面的守卫看不到，所以「这条命令命中白名单」这件事
 * 必须显式交出来，由审批层去免卡放行——地板不能自己 `pass`，那会把后面的安全钩子一起跳掉。
 */
export interface ApprovalFloorService {
  /** 这条命令命中白名单前缀就返回那串词元；没命中返回 null。 */
  whitelist(command: string): readonly string[] | null
  /** 白名单当前条数（诊断与设置页用）。 */
  count(): number
}

/**
 * 沙箱档位（形制照 codex 的 `sandbox_mode`）：
 *   read-only            只读：任何写盘与越界命令都拒；
 *   workspace-write      工作区可写：工作区 + 沙箱私有临时目录可写，越界拒；
 *   danger-full-access   不设围栏（等同关掉沙箱；出厂默认档）。
 *
 * 真源在 `contract.ts`（界面与宿主共用一份词汇），这里只转出去给宿主侧引用。
 */
import type { SandboxMode } from '../contract.js'
export type { SandboxMode }

/**
 * 沙箱的强制执行等级——「说拦得住」和「真拦得住」是两件事，这个字段说的就是后者：
 *   full     执行体真被换掉了（容器后端：网络与文件系统由内核隔离）；
 *   partial  进程内策略围栏：拦得住 dsc 自己发起的工具调用，拦不住命令内部的任意写；
 *   none     沙箱插件关着，或当前档位不设围栏。
 */
export type SandboxEnforcement = 'full' | 'partial' | 'none'

/** 一次路径判定的结果。 */
export interface SandboxCheck {
  allowed: boolean
  /** 被拒时说明命中哪条规则。 */
  reason?: string
  /** 放行时，是被哪个可写根覆盖的。 */
  root?: string
}

/**
 * 一次「这次调用会不会越界」的判定（比 {@link SandboxCheck} 多两件事）。
 *
 * 为什么单列：守卫链里沙箱排在审批前面（8 < 30），沙箱一旦 deny 审批就再也拿不到
 * 发言权。但参考实现的只读档语义是「沙箱拦下，问用户要不要这一次破例」——
 * 所以越界这件事分成两种：**能问的**（defer 给审批卡，用户点一次允许就过）与
 * **问也不该给的**（形状类攻击面、用户显式标只读的子路径、网络开关）。
 */
export interface SandboxVerdict {
  /** 沙箱是否放行。 */
  allowed: boolean
  /** 被拒时，这件事能不能交审批卡问一次（true = 沙箱只 defer，审批是最后一道）。 */
  requestable: boolean
  /** 命中规则名（诊断与测试按它对号入座）。 */
  reason?: string
  /** 稳定规则名（`outside-writable-roots` / `mode-read-only` / `network-off` 等）。 */
  rule?: string
}

/**
 * 沙箱（sandbox 插件提供；插件关着时这个服务不存在，读它要用 `ctx.get('sandbox')`）。
 *
 * 对外只给「查」和「判」两类能力：别的功能（将来的 PTC、无人值守的定时任务）
 * 要问「我现在能不能写这个路径」，不必自己重算一遍白名单——白名单只有持有者该认识。
 */
export interface SandboxService {
  /** 当前档位。 */
  readonly mode: SandboxMode
  /** 按会话 id 查询档位（审批合规模拟后台会话时使用；找不到会话按只读 fail-closed）。 */
  modeForSession?(sessionId: string): SandboxMode
  /** 按会话 id 查询该会话生效的网络访问开关。 */
  networkAccessForSession?(sessionId: string): boolean
  /** 强制执行等级（见 {@link SandboxEnforcement}）。 */
  readonly enforcement: SandboxEnforcement
  /** 本次会话的可写根（绝对路径，已规范化）。 */
  readonly writableRoots: readonly string[]
  /** 网络是否放行（声明式开关；策略后端只能靠环境变量与容器后端落实）。 */
  readonly networkAccess: boolean
  /** 沙箱私有临时目录（本次会话；`TMP/TEMP/HOME` 被重定向到这里）。 */
  readonly tmpDir: string
  /**
   * 判一个路径能不能写；解析失败保守拒绝。
   * @param path - 目标路径（相对路径按 cwd 展开）。
   * @param cwd - 会话工作目录（可写根的基准）；省略时用最近一次工具调用看到的工作目录。
   *   为什么要有这个参数：可写根随会话走，同一进程里不同会话的 cwd 不同；
   *   拿挂载时的 `process.cwd()` 当基准，会把别的会话的合法写入误判成越界。
   */
  canWrite(path: string, cwd?: string, sessionPath?: string): SandboxCheck
  /**
   * 判一次工具调用会不会越界（写类给 target、命令类给 command，两个都给就都判）。
   *
   * 与 {@link canWrite} 的分工：那个只回答「这个路径能不能写」，这个回答
   * 「这次调用越界了没有、越界之后能不能问用户」。审批拿它决定要不要跳过自动放行。
   */
  check(target: string | undefined, command: string | undefined, cwd?: string, sessionPath?: string): SandboxVerdict
  /** 当前策略的一句话摘要（系统提示与诊断用）。 */
  describe(): string
  /**
   * 切**当前会话**的沙箱档位（写会话状态；plugins.json 那一份是新会话默认）。
   * 打包权限预设与设置页的档位格走同一条写口；非法档位当场抛错。
   */
  setMode(mode: SandboxMode): void
  /** 设新会话默认档位（写 `~/.dsc/plugins.json`，只影响之后新建的会话）。 */
  setDefaultMode(mode: SandboxMode): void
  /**
   * 记一条**本会话**的放宽：把几个绝对路径并进这个会话的可写根
   * （审批卡上「本会话允许」那一按调它）。键是会话 jsonl 路径——一个会话放宽了不影响别的会话。
   */
  grantSession(sessionPath: string, roots: readonly string[]): void
  /** 读一个会话已经放宽出来的可写根（诊断与 `/sandbox` 用）。 */
  sessionGrants(sessionPath: string): readonly string[]
}

/**
 * 界面可达性：tui / host-stdio 这类「有人在看」的入口登记一份，没有登记就是没人能回答审批卡。
 * 审批插件据此决定是弹卡还是立刻按拒处理，不再白等一次审批超时。
 */
export interface InteractiveService {
  /** tui = 终端界面；host = 桌面端 stdio 宿主。 */
  kind: 'tui' | 'host'
  /** 现在还有人能回答审批卡吗（宿主客户端断开后为 false）。 */
  reachable(): boolean
}

/**
 * 本机界面服务：宿主把一个回环 HTTP 服务开起来，把插件版界面伺服给浏览器（桌面窗口看的
 * 就是它伺服的那份文档，与远程设备共用同一份）。
 *
 * 默认**不起**（挂载只是登记服务）：终端里跑 `numa` 的人不该平白多出一个监听端口。
 * 谁来要：桌面主进程经宿主协议拿地址，或者 `DSC_UI_SERVER=1` / 插件配置 `enabled: true`。
 */
export interface WebServerService {
  /**
   * 要服务（幂等）：已经起来就直接给地址，没起来就现在起。
   * @returns 入口地址（带一次性令牌）、本机根地址与端口
   */
  ensure(): Promise<{ url: string; origin: string; port: number }>
  /** 已经起来的那个句柄；没起来给 null。 */
  readonly running: unknown
}

/** 一项体检的结论等级。`skip` = 这一项当前不适用（例如它依赖的插件没开）。 */
export type HealthStatus = 'ok' | 'warn' | 'fail' | 'skip'

/** 一项体检的结论。 */
export interface HealthResult {
  status: HealthStatus
  /** 一句话结论，人读版那一行右边写的就是它。 */
  summary: string
  /** 多行细节：路径、数量、实测值。人读版默认不展开，`--json` 里原样给出。 */
  detail?: string
  /** 怎么修。只在该项 warn / fail 时有意义。 */
  fix?: string
}

/**
 * 一项体检。谁想被查就登记一条——这是 doctor 的插件化落点：
 * 以后浏览器插件登记「Chromium 能不能起来」、LSP 登记「语言服务器能不能拉起」，
 * 都不用改 doctor 一行代码。
 */
export interface HealthCheck {
  /** 全局唯一；`-` 与字母数字，建议 `<域>/<项>`，例如 `sandbox/windows`。 */
  id: string
  /** 人读版那一行左边的名字。 */
  title: string
  /** 排序刻度，小的在前；内置九项占 10–90，插件从 100 起。 */
  order?: number
  run(): HealthResult | Promise<HealthResult>
}

/** 跑完一轮的结果。 */
export interface HealthReport {
  at: number
  entries: Array<HealthResult & { id: string; title: string }>
  ok: number
  warn: number
  fail: number
  skip: number
}

/** 体检登记表（doctor 插件提供；被停用时不存在，读它要用 `ctx.get('health')`）。 */
export interface HealthService {
  /** 登记一项；返回退订函数。重复 id 当场抛错（撞名比少查一项更难查）。 */
  register(check: HealthCheck): () => void
  /** 按 order 跑一遍全部检查。单项抛错只算该项 fail，不拖垮整轮。 */
  run(): Promise<HealthReport>
}

// ── cordis 声明合并 ──────────────────────────────────────────────────────────

/**
 * 结构化日志出口（log 插件提供）。
 *
 * 为什么每个能力都是方法而不是一次读出来的快照：改过设置（目录、级别）之后旧值立刻
 * 作废，调用方（`/log`、体检插件）每次读到的都该是当下那一份。
 */
export interface LogService {
  /** 当前正在写的那个文件；还没落过盘时给出将要写的那份。 */
  file(): string
  /** 日志根目录。 */
  dir(): string
  /** 当前记录级别；`off` 表示不落盘。 */
  level(): string
  /** 最近 n 条（取自 cordis 的 1000 条环形缓冲），已脱敏、已渲染成一行。 */
  tail(count?: number): string[]
  /** 立刻把队列刷进文件（崩溃前、退出前调）。 */
  flush(): void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    llm: LlmService
    session: SessionService
    approval: ApprovalService
    /** 协作模式（执行 / 计划 / 探索 / 免打扰）与它注册的那道守卫。 */
    mode: ModeService
    /** 模式（预设）：人格、工具目录与提示词的那根旋钮。 */
    presets: PresetService
    /** 打包权限预设：沙箱 + 权限模式 + 审阅者三合一那颗旋钮。 */
    permissionPresets: PermissionPresetService
    /** 任务清单（todo_write）。 */
    todo: TodoService
    /** 计划交付与评审卡（exit_plan_mode）。 */
    plan: PlanService
    /** 模型提问（ask_user）。 */
    ask: AskService
    /** 会话目标与自动续跑。 */
    goal: GoalService
    tools: ToolService
    /** 后台作业表（tools-default 插件提供；插件没开时不存在，读它要用 `ctx.get('jobs')`）。 */
    jobs?: JobsService
    transcript: TranscriptService
    commands: CommandService
    compact: CompactService
    /** 旧工具结果微压缩的投影估算（microcompact 插件提供；没开时不存在）。 */
    microcompact?: MicrocompactService
    agent: AgentService
    /** 请求组装扩展点（附加系统提示 + 请求体改写）。 */
    prompt: PromptService
    /** 会话状态分段（首轮全量、之后 diff，落 context 记录）。 */
    worldState: WorldStateService
    /** 工具守卫链（内核扩展点：谁想在工具动手前说话就注册一位）。 */
    guards: GuardService
    /** 快照片段注册表（内核扩展点：谁想在界面快照里有一块就登记一片）。 */
    surfaces: SurfaceService
    /** 「正在等人」登记表（内核扩展点：卡片挂没挂着一问就知道）。 */
    waiting: WaitingService
    /** 智能体团队（subagent 插件提供；插件没开时不存在）。 */
    team?: TeamService
    /** 只读代码审查通道（subagent 插件提供；插件没开时 /review 回落主会话轮）。 */
    review?: ReviewService
    /** 技能服务（发现/启停/市场/模型可见目录）。 */
    skills: SkillService
    /** 设置服务（分区注册表 + 模型配置 + 偏好）。 */
    settings: SettingsService
    /** 结构化日志出口（log 插件提供；被停用时不存在，读它要用 `ctx.get('log')`）。 */
    log?: LogService
    /** 体检登记表（doctor 插件提供；被停用时不存在，读它要用 `ctx.get('health')`）。 */
    health?: HealthService
    /** 安全钩子（用户在工具动手前自己加的规则与脚本）。 */
    hooks: HookService
    /** 长期记忆（跨会话留下的事实，写在 `~/.dsc/memory/`）。 */
    memory: MemoryService
    /** Super Agent 工单（superagent 插件提供；插件默认关着，读它要用 `ctx.get('superagent')`）。 */
    superagent: SuperagentService
    /** MCP 客户端（mcp 插件提供；插件没开时不存在，读它要用 `ctx.get('mcp')`）。 */
    mcp?: McpService
    /** 跨会话全文检索（session-search 插件提供；插件没开时不存在，读它要用 `ctx.get('sessionSearch')`）。 */
    sessionSearch?: SessionSearchService
    /** 审批灾难地板的只读视图（approval-floor 插件提供；插件没开时不存在，读它要用 `ctx.get('approvalFloor')`）。 */
    approvalFloor?: ApprovalFloorService
    /** 界面可达性（tui / host-stdio 入口登记；脚本环境里不存在，读它要用 `ctx.get('interactive')`）。 */
    interactive?: InteractiveService
    /**
     * 桌面壳那条浏览器控制链路（host-stdio 插件登记）。
     *
     * 管道宿主（`node lib/headless.js`）与远程壳里**服务在、但 `available()` 为假**——
     * 「宿主里没有桌面壳」与「桌面壳没响应」是两回事，取到之后必须看这一位再决定怎么说。
     * 读它要用 `ctx.get('hostBrowser')`。
     */
    hostBrowser?: HostBrowserLink
    /**
     * 本机界面服务（webserver 插件提供；挂载即存在，真正监听要调 `ensure()`）。
     * 桌面主进程拿它取窗口地址，`DSC_UI_SERVER=1` 时插件自己起来。
     */
    webServer?: WebServerService
    /** 沙箱（sandbox 插件提供；插件没开时不存在，读它要用 `ctx.get('sandbox')`）。 */
    sandbox?: SandboxService
    /** desktop-dock 服务（桌面端面板的工作区文件系统 + git）。 */
    dock: DockService
    /** git 观测（当前工作区分支与改动读数；写类 op 落盘后调它催一拍）。 */
    git: GitService
    /** 受管工作树（worktree 插件提供；插件被停用时不存在，读它要用 `ctx.get('worktree')`）。 */
    worktree?: WorktreeService
    /** 语音识别（voice 插件提供；插件被停用时不存在，读它要用 `ctx.get('voice')`）。 */
    voice?: VoiceService
    /** 本地离线语音识别（local-asr 插件提供；插件被停用时不存在，读它要用 `ctx.get('localAsr')`）。 */
    localAsr?: LocalAsrService
    /** 实时看屏操作（live-computer 插件提供；默认关着，读它要用 `ctx.get('liveComputer')`）。 */
    liveComputer?: LiveComputerService
    /**
     * 后台作业与终端会话的收口（tools-default 提供；它停用时不存在，读它要用 `ctx.get`）。
     */
    backgroundWorks?: BackgroundWorksService
    /**
     * DscRuntime 适配器（供 UI 插件消费）。
     * 注意：不能叫 `runtime`——那是 cordis 内置的 fiber.mixin 保留属性名。
     */
    ui: DscRuntime
  }

  interface Events {
    'dsc/changed'(): void
    /**
     * 请求写一条 system 条目（transcript 监听）。
     * @param kind - 通知的类别；`'compaction'` = 这条通知是「历史刚被压缩」的落点，
     *               transcript 会给这条条目打上压缩标记（轨迹页据此切区段），
     *               省略 = 普通通知（错误、状态说明这类）。
     */
    'dsc/notice'(text: string, kind?: 'compaction', sessionPath?: string): void
    /** 计划卡内容或评审结果有变（plan 插件发出，transcript 折叠成会话流里的计划条目）。 */
    'dsc/plan'(plan: PlanView, sessionPath?: string): void
    'dsc/session-open'(payload: SessionOpenPayload): void
    'dsc/exit'(): void
    /** 命令 handler 请求打开会话选择面板（/resume；UI 桥转发给宿主壳）。 */
    'dsc/open-picker'(): void
    /** 命令 handler 请求打开模型选择面板（/model 无参数；桌面端可自行映射或忽略）。 */
    'dsc/open-models'(): void
    /** dock 终端输出流（desktop-dock 服务 → 桌面端面板）。 */
    'dsc/dock-data'(id: string, data: string): void
    /** 技能清单或启停状态变化（agent 据此重算模型可见目录）。 */
    'dsc/skills-changed'(): void
    /**
     * 某个界面半边的启停变了（runtime 的 `setPluginEnabled` 发出）。
     *
     * 订阅者是 webserver：它换一份启动图、推一帧 `plugins`，页面据此卸载或装载那一条。
     * 为什么走事件而不是直接调用：通道是 webserver 的，runtime 是界面方法层，
     * 它不该认识 SSE；没有界面服务时（TUI）也没人订阅，发出去等于无事发生。
     */
    'dsc/ui-plugins-changed'(payload: { file: string; enabled: boolean }): void
    /**
     * 启动图的**成员集合**可能变了（装/卸组合包、确认一份第三方界面插件时发）。
     *
     * 与上一条的区别只有「为什么变」：那一条是某个开关翻了、带 file/enabled；这一条是
     * 盘上多了或少了一个插件，没有什么可带的信息。订阅者仍是 webserver——它换一份启动图
     * 推一帧，页面据此装载或卸载那一条。没有界面服务时（TUI）没人订阅，等于无事发生。
     */
    'dsc/ui-graph-dirty'(): void
    /**
     * 协作模式换了档位（mode 插件发出）。
     * 审批插件听这个把档位留在审批卡与审计记录里——它因此不必反过来依赖模式服务
     * （mode 已经依赖 approval，反向再依赖一次就是环）。
     */
    'dsc/mode-changed'(mode: CollaborationMode): void
    /**
     * 模式（预设）换了一个（presets 插件发出）。
     * 想知道「模型的工具目录刚变了」的功能点听这个，不必反过来依赖模式服务。
     */
    'dsc/preset-changed'(name: string): void
    /**
     * 一轮对话开始（agent 发出，T41）：压缩插件数着它做 /compact 的运行中守卫；
     * 别的「想知道回合开始了」的功能点也听这个，不必各自盯快照。
     * 0.6.48 起带会话归属：后台常驻 agent 的回合也发这个事件，消费方按
     * sessionId 判断是不是自己关心的那个会话。
     */
    'dsc/turn-start'(payload: TurnSignal): void
    /**
     * 一轮对话结束（agent 发出，reason 与 CoreEvent 的 turn/end 一致）。
     * 目标续跑听这个；循环因此不认识「目标」这个功能。
     * 0.6.48 起带会话归属（TurnSignal）：只想管当前查看会话的消费方自己比对。
     */
    'dsc/turn-end'(reason: 'completed' | 'aborted' | 'error', payload: TurnSignal): void
    /**
     * 主循环一次请求拿到了用量（agent 发出，带会话归属）：compact 插件据此记
     * ContextMeter 的服务端用量锚点与最近活动时刻，不经过会话日志重放。
     */
    'dsc/usage'(payload: UsageSignal): void
    /**
     * 某个会话的运行状态变了（agent/审批插件发出，0.6.48）：侧栏跨会话状态点与
     * 「已完成未读」徽标的数据源。state: working = 回合在跑；awaiting-approval =
     * 挂着等审批卡；idle = 完全闲下来（转录层据此把刚收工且没在看的会话标成 just-finished）。
     */
    'dsc/agent-status'(payload: AgentStatusPayload): void
    /**
     * 新建了一条子代理会话（subagent 插件在**派活**时发出，0.9.1）。
     *
     * 只在「新派」这一刻发：复活一位已经收工的队友（`reviveTeammate`）加载的是同一条
     * 会话，再发一次会让客户端的会话树把同一个子节点挂两遍。
     * `childSessionId` 是子会话的 `meta.id`（它同时也是子代理的 agentId）。
     */
    'dsc/subagent-started'(payload: { parentSessionId: string; childSessionId: string }): void
    /**
     * 一次子代理 run 结束（subagent 插件在 `settle` 里发出，0.9.1）。
     *
     * `provider` 固定 `'spawn'`：numa 的队友是「新建一条不继承父上下文的子会话」，
     * 对应 DSH 的 spawn 后端。`stopReason` 直接透传子代理的停止原因（`completed` /
     * `aborted` / `error`，恰好都是 `SubagentStopReasonMap` 的合法成员）。
     *
     * `lastAssistantMessage` 这里是**纯文本**（numa 的 `teammate.lastText`），不是
     * ContentBlock 数组：numa 只在子代理收工时留下最后一段正文，由桥在发线上帧时
     * 转成 `[{ type: 'text', text }]`。没产出正文时省略这个键（不是空字符串）。
     */
    'dsc/subagent-ended'(payload: {
      provider: string
      agentId: string
      parentSessionId: string
      childSessionId: string
      status: 'ok' | 'error'
      stopReason: 'completed' | 'aborted' | 'error'
      lastAssistantMessage?: string
    }): void
    /**
     * 历史刚被压缩掉（compact 插件发出）。
     * 加载时冻结的东西要重算：记忆栏就是靠这个换新的一份，不然压缩后模型还在读旧事实。
     */
    /**
     * 旁问的增量（runtime 插件发出，2026-10-25）：id 是这次旁问的票据，delta 是本次新增的正文。
     * done 为真表示这条旁问的流已经收尾（界面据此收起「正在回答」）。
     */
    'dsc/side-ask-chunk'(payload: { id: string; delta: string; done?: boolean }): void
    /**
     * 实时语音识别的中间 / 最终 / 失败事件（voice 插件发出，界面经 SSE `event: voice` 收）。
     * 按 `requestId` 对齐；`partial` 是完整文本快照、`final` 是最终文本。
     */
    'dsc/voice-event'(payload: VoiceStreamEvent): void
    /**
     * 实时看屏的统一内部事件（live-computer 插件发出，界面经 SSE `event: live` 收）：
     * 文本字幕 / 音频块 / 标注 / 确认 / 连接状态。
     */
    'dsc/live-event'(payload: LiveRealtimeEvent): void
    'dsc/compacted'(): void
    /**
     * 压缩开始 / 结束（compact 插件发出，0.7.2）：界面据此在消息流尾部画活动行。
     * 带归属会话的 jsonl 路径——后台会话（常驻 agent）压缩时不该在用户正看着的视图里冒出来。
     */
    'dsc/compacting'(running: boolean, sessionPath?: string): void
    /**
     * 压缩完成后的上下文占用**估算**（compact 插件发出，0.7.2）。
     *
     * 为什么要有：`contextUsed` 的权威读数来自模型回来的用量，而压缩本身不发对话请求，
     * 压完读数会一直停在压缩前（用户看到的百分比不动）。这里给一个按新历史算的估算值，
     * 界面先用它刷新，下一次真实请求回来再按真值校正。
     */
    'dsc/context-used'(tokens: number, sessionPath?: string): void
  }
}

/** 便利别名：contract/core 的公共类型统一从 services 透出（插件的唯一类型入口）。 */
export type { ProviderConfig }
export type { ApprovalDecision, ApprovalRequest }
export type { SkillDefinition, SkillSummary }
export type { DscPrefs }
export type {
  ApprovalAnswer,
  ApprovalPolicy,
  ApprovalRequestView,
  ApprovalReviewer,
  ArchivedPage,
  ArchivedSessionView,
  DscRuntime,
  EffortLevel,
  MarketBrowseResult,
  MarketSkillView,
  MarketSource,
  ModelChoiceView,
  ModelConfigView,
  Modality,
  PairShareData,
  PresetDraft,
  PresetFileView,
  PresetSurface,
  PresetView,
  ProviderDraft,
  ProviderModelView,
  ProviderView,
  RuntimeSnapshot,
  SessionForkResult,
  SessionRestoreResult,
  SessionSummary,
  SettingsField,
  SettingsMutation,
  SettingsMutationOk,
  SettingsOption,
  SettingsSectionView,
  SettingsValue,
  SettingsValues,
  SkillDetail,
  SkillInfoView,
  SkillLoadResult,
  StatusView,
  TokenUsageView,
  ToolCallView,
  ToolEntryView,
  ToolStatus,
  TranscriptEntry,
} from '../contract.js'
