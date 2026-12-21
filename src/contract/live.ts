/**
 * 实时看屏操作（live-computer）的对外契约：界面负责连续采集与叠加层绘制，宿主负责
 * 模型规划、安全检查与 koffi 原生输入。
 *
 * ## 坐标口径（唯一真源，界面/宿主/模型三方都按它走）
 *
 * 模型看到的是当前帧的 JPEG，它返回的坐标一律是**相对该帧的归一化 0–1000**：
 * `{ x: 0..1000, y: 0..1000 }`（左上角 0,0，右下角 1000,1000）。为什么不用像素：
 * 帧可能被缩到 1280 长边，而真实屏幕是 1920/2560/4K + DPI 缩放；归一化让模型输出
 * 与分辨率解耦，宿主用 `LiveStepInput.screen`（采集画面在物理屏幕上的矩形）换算成
 * `SendInput` 的绝对坐标，界面用显示器的 DIP 矩形换算成叠加层的 canvas 坐标。
 *
 * ## 分工
 *
 * - **界面**：`getDisplayMedia` 连续采集 + WebCodecs 编码；每轮取最新一帧压成 JPEG 上传
 *   附件仓库，只把 `/api/attachments/<sha>` 引用发进来；把返回的标注画到透明叠加层。
 * - **宿主**：读附件字节交给模型（视觉 + 工具调用）；校验会话/白名单/禁用动作；
 *   低风险动作直接用 koffi 执行；敏感动作挂起等界面确认；每步写审计（不落原始画面）。
 *
 * @module dsc/contract/live
 */

/** 采集画面在物理屏幕上的矩形（像素）。界面从显示信息换算后随每步请求带上。 */
export interface LiveScreenRect {
  x: number
  y: number
  width: number
  height: number
}

/** 归一化坐标点（0–1000）。 */
export interface LivePoint {
  x: number
  y: number
}

/** 模型可请求的桌面动作。坐标一律归一化 0–1000。 */
export type LiveActionType =
  | 'click'
  | 'double_click'
  | 'right_click'
  | 'middle_click'
  | 'move'
  | 'drag'
  | 'scroll'
  | 'type'
  | 'key'
  | 'hotkey'
  | 'wait'
  | 'release'
  | 'inspect'
  | 'stop'
  | 'hangup'

/** 一个桌面动作。 */
export interface LiveAction {
  type: LiveActionType
  /** 目标点（click/right_click/double_click/middle_click/move/drag 起点/scroll 位置）。 */
  x?: number
  y?: number
  /** drag 终点。 */
  toX?: number
  toY?: number
  /** 鼠标键（click 缺省 left）。 */
  button?: 'left' | 'right' | 'middle'
  /** scroll 滚轮档数（正 = 向上；缺省 3）；wait 的毫秒数放在 waitMs。 */
  amount?: number
  /** scroll 轴向（缺省 vertical）。 */
  axis?: 'vertical' | 'horizontal'
  /** drag 拖动时长（毫秒，可选；缺省按内置节奏）。 */
  durationMs?: number
  /** type 要输入的文本（走 Unicode SendInput，中文可用）。 */
  text?: string
  /** key / hotkey：键名或组合键（例如 enter / ctrl+c / alt+tab；不支持 Win 键）。 */
  key?: string
  /** wait：等待毫秒。 */
  waitMs?: number
  /** 模型显式标了敏感（必须用户确认）；宿主也会自己判敏感动作。 */
  sensitive?: boolean
}

/** 标注类型（叠加层原语）。坐标一律归一化 0–1000。 */
export type LiveAnnotationType = 'box' | 'rect' | 'line' | 'circle' | 'arrow' | 'text' | 'label' | 'ink'

/** 一条叠加层标注。 */
export interface LiveAnnotation {
  type: LiveAnnotationType
  x?: number
  y?: number
  width?: number
  height?: number
  /** line / arrow 终点；ink 缺省用 points。 */
  toX?: number
  toY?: number
  /** ink 折线点列。 */
  points?: LivePoint[]
  /** text / label 的文案。 */
  text?: string
  /** 颜色（#rrggbb）；缺省由叠加层按类型配色。 */
  color?: string
}

/** 一次开会话的入参（可选覆盖设置里的默认值）。 */
export interface LiveStartInput {
  /** 应用白名单（逗号分隔的进程名或标题片段）；省略 = 用设置值，空串 = 不限。 */
  allowlist?: string
  /** 禁用动作（逗号分隔）；省略 = 用设置值。 */
  disabledActions?: string
  /** 会话时长上限（分钟）；省略 = 用设置里的 maxSessionMinutes。 */
  durationMinutes?: number
}

/** 会话状态视图（`liveStart` / `liveStop` / `liveStatus` 的返回值，也进 `surfaces.liveComputer`）。 */
export interface LiveStatusView {
  active: boolean
  /** 宿主插件是否真的挂着（false = 插件关着；适配层返回的占位状态）。 */
  pluginRunning: boolean
  sessionId: string | null
  startedAt: number | null
  expiresAt: number | null
  /** 当前规划用的端点名与模型名（回退适配器）。 */
  provider: string
  model: string
  /** 规划器来源：`realtime` = 已注册的真实时模型；`fallback` = 视觉 + 工具调用回退；`none` = 没有可用规划器。 */
  planner: 'realtime' | 'fallback' | 'none'
  /** 规划器此刻是否可用（端点/密钥/模型配置齐不齐）。 */
  configured: boolean
  /** 不可用时的一句话原因。 */
  problem?: string
  allowlist: string[]
  disabledActions: string[]
  actionsExecuted: number
  /** 有挂起等确认的敏感动作时为真。 */
  pendingConfirm: boolean
  /** koffi 原生输入底座是否可用（不可用时只读规划能跑，动手会失败）。 */
  koffi: { available: boolean; problem?: string }
  auditEnabled: boolean
  /** 可选择的实时 Provider 与模型清单（设置页/胶囊展示用）。 */
  providers?: LiveRealtimeProviderInfo[]
  /** 实时链路状态（未启动实时时缺省）。 */
  realtime?: LiveRealtimeRuntimeView
  /** 唤醒词监听状态（未开启时也返回 enabled=false / state=idle）。 */
  wake?: LiveWakeRuntimeView
  /** 界面需要遵循的运行偏好（来自 live-computer 配置）。 */
  preferences?: LiveRuntimePreferences
  /** Planner Hold 是否开启（开启时模型的新动作暂停执行）。 */
  plannerHold?: boolean
}

/** 唤醒词识别引擎：auto = 本地模型就绪时用本地，否则用 Qwen 实时转写；local = 仅本地；qwen = 仅 Qwen。 */
export type LiveWakeAsrEngine = 'auto' | 'local' | 'qwen'

/** 唤醒词监听运行状态。 */
export interface LiveWakeRuntimeView {
  enabled: boolean
  /** 唤醒监听已就绪并等待语音（本地引擎就绪即算；Qwen 引擎要等连接 ready）。 */
  listening: boolean
  phrase: string
  state: 'idle' | 'connecting' | 'ready' | 'closed' | 'error'
  /** 这次唤醒监听实际用的识别引擎（监听中就绪 / 错误时给出）。 */
  engine?: 'local' | 'qwen'
  problem?: string
  /** 错误是否属于永久性配置 / 权限问题（true 时界面应停止自动重试，等设置变更或手动触发）。 */
  permanent?: boolean
}

/** 界面需要知道的运行偏好（音频设备、回读、超时、采集帧率、会话上下文、唤醒词）。 */
export interface LiveRuntimePreferences {
  micEnabled: boolean
  micDevice: string
  systemAudio: boolean
  readback: boolean
  idleTimeoutSeconds: number
  captureFps: number
  captureDisplay: 'primary' | 'all'
  context: string
  wakeWordEnabled: boolean
  wakeWordPhrase: string
  wakeWordAsr: LiveWakeAsrEngine
}

/** 更新会话上下文（写入设置并在实时会话里告知模型）。 */
export interface LiveContextInput {
  text: string
}

/** 切换 Planner Hold（开启时暂停执行模型的新动作）。 */
export interface LivePlannerHoldInput {
  hold: boolean
}

/** 切换运行偏好（系统音频 / 本地朗读），同时写回设置。 */
export interface LivePreferenceInput {
  key: 'systemAudio' | 'readback'
  value: boolean
}

/** 一次规划的入参：用户指令 + 当前帧引用 + 画面在物理屏幕上的矩形。 */
export interface LiveStepInput {
  instruction: string
  /** 当前帧在附件仓库里的引用（`/api/attachments/<sha>`）。 */
  frameRef: string
  /** 只观察、不执行动作（「看一眼」按钮）。 */
  observe?: boolean
  screen: LiveScreenRect
}

/** 挂起等用户确认的敏感动作。 */
export interface LivePendingConfirm {
  token: string
  reason: string
  actions: LiveAction[]
  /** 过期时刻（ms）；过期后确认返回失败。 */
  expiresAt: number
}

/** 一次规划 + 执行的结果。 */
export interface LiveStepResult {
  ok: boolean
  /** 模型对用户说的一句话。 */
  message: string
  /** 叠加层要画的标注（坐标仍是归一化 0–1000，界面负责换算成叠加层 DIP）。 */
  annotations: LiveAnnotation[]
  /** 模型计划里的全部动作。 */
  actions: LiveAction[]
  /** 这次真正执行了的动作。 */
  executed: LiveAction[]
  /** 被安全策略拦下时的说明。 */
  blocked?: string
  /** 有待确认的敏感动作时非空；界面据此弹确认卡。 */
  pendingConfirm: LivePendingConfirm | null
  provider: string
  model: string
  planner: 'realtime' | 'fallback' | 'none'
  ms: number
}

/** 确认 / 拒绝挂起的敏感动作。 */
export interface LiveConfirmInput {
  token: string
  approve: boolean
  /** 拒绝时可选的一句话说明（回给模型下一次参考）。 */
  reason?: string
}

/** 实时看屏这一片界面投影（`surfaces.liveComputer`）。 */
export interface LiveSurface {
  active: boolean
  planner: 'realtime' | 'fallback' | 'none'
  configured: boolean
  problem?: string
  provider: string
  model: string
  actionsExecuted: number
  pendingConfirm: boolean
}

/** 一次模型规划请求（`RealtimeModelProvider.plan` 的入参）。 */
export interface LivePlanRequest {
  /** 用户这轮说的话（observe=true 时是系统观察指令）。 */
  instruction: string
  observe: boolean
  /** 当前帧的 data URL（`data:image/jpeg;base64,...`）。 */
  frameDataUrl: string
  /** 当前会话可见的约束（提示词里要告诉模型）。 */
  allowlist: string[]
  disabledActions: string[]
  /** 会话上下文（用户提供，贯穿本次会话；回退规划器会拼进系统提示词）。 */
  context?: string
  /** 上一轮模型说的话 / 被拦原因，给连续性用；没有就是空串。 */
  previousMessage: string
  signal: AbortSignal
}

/** 模型规划结果（与动作/标注同形）。 */
export interface LiveModelPlan {
  say: string
  annotations: LiveAnnotation[]
  actions: LiveAction[]
  label?: string
  clearAnnotations?: boolean
  confirm?: { title: string; detail: string }
  /** 模型给出的画面帧标识（epoch:revision / 帧号 / 时间戳）；用于新鲜度校验。 */
  ingress?: string | number
  /** `annotations.clear` 绑定的帧标识；过期时忽略清层。 */
  clearIngress?: string | number
  /** 请求开启/退出 Planner Hold。 */
  hold?: boolean
  /** 给用户的短提示（顶部横幅 + 日志）。 */
  directive?: string
}

/**
 * 实时模型适配器接口（`registerProvider` 注册）。
 *
 * 首版不接任何全双工实时音视频 API：注册表为空。回退规划器（DeepSeek Flash 视觉 +
 * 工具调用）不走这个注册表，由插件内置；将来接入真正的实时模型时实现这个接口注册进来，
 * 界面/叠加层/执行器一行不用改。
 */
export interface RealtimeModelProvider {
  id: string
  label: string
  /** 此刻是否可用（密钥、端点、模型齐不齐）。 */
  available(): boolean
  /** 不可用时的一句话原因。 */
  problem?(): string
  /** 给一帧 + 一句指令，返回要说的话、标注与动作。 */
  plan(request: LivePlanRequest): Promise<LiveModelPlan>
}

// ── 实时 Provider 抽象（可自由更换模型/厂商） ────────────────────────────────

/** 一个实时模型的能力声明（界面按它决定显示/禁用哪些控件）。 */
export interface LiveRealtimeModelInfo {
  /** 模型 id（如 `qwen3.8-omni-flash-realtime`）。 */
  id: string
  label: string
  /** 输入模态：text / audio / image（周期截图）/ video（连续视频流）/ system_audio。 */
  input: ('text' | 'audio' | 'image' | 'video' | 'system_audio')[]
  /** 输出模态。 */
  output: ('text' | 'audio')[]
  /** 是否支持自定义 Function Calling（工具操作电脑）。 */
  toolCalling: boolean
  /** 是否支持服务端 VAD（否则要手动 commit/response.create）。 */
  serverVad: boolean
  /** 传输：websocket / webrtc / both。 */
  transport: 'websocket' | 'webrtc' | 'both'
  /** 一句限制说明（可选）。 */
  note?: string
}

/** 一个实时 Provider（厂商/协议适配器）的描述与可用状态。 */
export interface LiveRealtimeProviderInfo {
  id: string
  label: string
  /** 凭据名（`~/.dsc/credentials.yaml` 的 ref 或环境变量名）。 */
  credential: string
  /** 模型清单。 */
  models: LiveRealtimeModelInfo[]
  /** 当前默认模型。 */
  defaultModel: string
  /** 此刻是否可用（凭据齐不齐）。 */
  configured: boolean
  /** 不可用原因。 */
  problem?: string
  /** 接入说明（设置页显示）。 */
  help: string
}

/** 开启实时会话的入参（可选覆盖设置里的 provider/model/voice/instructions）。 */
export interface LiveRealtimeStartInput {
  provider?: string
  model?: string
  voice?: string
  instructions?: string
}

/** 实时链路运行状态。 */
export interface LiveRealtimeRuntimeView {
  active: boolean
  provider: string
  model: string
  /** 连接状态。 */
  state: 'idle' | 'connecting' | 'ready' | 'closed' | 'error'
  problem?: string
  /** 因上行背压丢弃的音频块计数（仅当前实时会话有值时给出）。 */
  droppedAudio?: number
}

/** 实时音频块（base64 PCM16LE 16kHz 单声道）。 */
export interface LiveRealtimeAudioInput {
  audio: string
}

/** 一帧的元数据（界面采集器维护，随图片帧发给宿主做新鲜度 / ingress 校验）。 */
export interface LiveFrameMeta {
  /** 采集流 / 分辨率 / 布局变化时 +1。 */
  epoch: number
  /** 每抓一帧 +1。 */
  revision: number
  /** 采集时刻（epoch 毫秒，与宿主 Date.now() 同源）。 */
  capturedAt: number
}

/** 实时画面帧（base64 JPEG + 主屏物理矩形）。 */
export interface LiveRealtimeImageInput {
  image: string
  screen: LiveScreenRect
  /** 可选的帧元数据；省略时宿主按接收时刻建档。 */
  frame?: LiveFrameMeta
}

/** 实时文字输入。 */
export interface LiveRealtimeTextInput {
  text: string
}

/** 统一内部实时事件类型（各家 provider 都归一成这一份）。 */
export type LiveRealtimeEventType =
  | 'ready'
  | 'closed'
  | 'error'
  | 'speech-started'
  | 'speech-stopped'
  | 'user-transcript'
  | 'assistant-delta'
  | 'assistant-done'
  | 'audio-delta'
  | 'audio-done'
  | 'tool-call'
  | 'annotations'
  | 'annotations-preview'
  | 'annotations-clear'
  | 'label-updated'
  | 'safety'
  | 'audio-clear'
  | 'submit-text'
  | 'voice-activity'
  | 'mic-level'
  | 'planner-setting'
  | 'preferences'
  | 'wake-state'
  | 'wake-detected'
  | 'log'
  | 'pending-confirm'
  | 'usage'
  | 'info'

/** 统一内部实时事件（宿主经 `dsc/live-event` → SSE `event: live` 推给界面）。 */
export interface LiveRealtimeEvent {
  type: LiveRealtimeEventType
  /** 文本（转录 / 回复 / 状态说明）。 */
  text?: string
  /** 增量文本。 */
  delta?: string
  /** 一句最终文本（assistant-done / user-transcript final）。 */
  final?: boolean
  /** base64 PCM16 音频块（output sampleRate 见下）。 */
  audio?: string
  /** 输出音频采样率（默认 24000）。 */
  sampleRate?: number
  /** 本轮标注（绘制到叠加层）。 */
  annotations?: LiveAnnotation[]
  /** 待确认的敏感动作。 */
  pendingConfirm?: LivePendingConfirm
  /** 结果/错误文案。 */
  message?: string
  /** 错误信息。 */
  error?: string
  /** 用量（response.done usage 原样）。 */
  usage?: unknown
  /** 电平（mic-level 事件，0..1）。 */
  level?: number
  /** Planner Hold 状态（planner-setting 事件）。 */
  hold?: boolean
  /** 语音活动是否开始（voice-activity / wake-state 事件：true=说话或唤醒监听已就绪，false=结束）。 */
  active?: boolean
  /** 语音活动来源（voice-activity 事件：user / assistant）。 */
  source?: 'user' | 'assistant'
  /** 唤醒监听错误是否属于永久性配置 / 权限问题（wake-state 事件）。 */
  permanent?: boolean
  /** 时间戳（ms）。 */
  at: number
}

/** 胶囊窗口的状态载荷（界面 → 桌面主进程 → 胶囊页面）。 */
export interface LiveCapsuleState {
  phase: 'idle' | 'starting' | 'active' | 'stopping' | 'error'
  mode: 'realtime' | 'fallback' | 'none'
  provider: string
  model: string
  statusText: string
  tone: 'gray' | 'green' | 'blue' | 'yellow' | 'red'
  reply: string
  /** 最近的活动日志（截断）。 */
  log: { role: string; text: string; at: number }[]
  inputPlaceholder: string
  inputDisabled: boolean
  inputBusy: boolean
  micMuted: boolean
  micAvailable: boolean
  micLevel: number
  speaking: boolean
  overlayOn: boolean
  pendingConfirm: LivePendingConfirm | null
  /** 待确认动作的人话描述（胶囊直接展示）。 */
  pendingActions?: string[]
  error: string
  locale: 'zh' | 'en'
  expanded: boolean
  authNote: string
  /** 会话上下文（胶囊展开面板可编辑）。 */
  context?: string
  /** 是否开启本地 TTS 回读。 */
  readback?: boolean
  /** 系统音频是否开启（胶囊可展示）。 */
  systemAudio?: boolean
  /** Planner Hold 状态。 */
  plannerHold?: boolean
  /** 服务端 `submit_text` 填入输入框的文本。 */
  inputValue?: string
}

/** 胶囊动作（桌面主进程转发给渲染层）。 */
export type LiveCapsuleActionType =
  | 'submit'
  | 'observe'
  | 'stop'
  | 'confirm'
  | 'reject'
  | 'mic-toggle'
  | 'overlay-toggle'
  | 'planner-hold'
  | 'system-audio-toggle'
  | 'readback-toggle'
  | 'expand'
  | 'collapse'
  | 'settings'
  | 'clear'
  | 'context'

/** 胶囊动作载荷。 */
export interface LiveCapsuleAction {
  action: LiveCapsuleActionType
  text?: string
}
