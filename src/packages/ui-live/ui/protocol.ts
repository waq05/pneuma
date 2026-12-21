/**
 * 界面半的本地契约形状与纯换算（不依赖 DOM / React，方便直接测）。
 *
 * 宿主契约在 `@pneuma/runtime/contract/live.ts`（宿主包 import）；界面壳的 tsconfig
 * 不映射 `@pneuma/runtime`，所以这里按形状抄一份最小集合——两边漂了由宿主方法调用
 * 处的手工类型检查兜底（字段缺失时 UI 显示空/报错，不会静默错位）。
 *
 * @module pneuma/ui-live/ui/protocol
 */

/** 屏幕 / 窗口矩形（DIP 或物理像素，看使用处）。 */
export interface LiveRect {
  x: number
  y: number
  width: number
  height: number
}

/** 桌面主进程 `liveDisplayInfo` 回的一台显示器。 */
export interface LiveDisplayView {
  id: number
  bounds: LiveRect
  /** 物理屏幕像素矩形（给 koffi SendInput 的坐标换算用）。 */
  physicalBounds: LiveRect
  scaleFactor: number
  primary: boolean
}

/** `liveDisplayInfo` 的完整返回。 */
export interface LiveDisplayInfo {
  primary: LiveDisplayView
  displays: LiveDisplayView[]
  virtualBounds: LiveRect
  overlay: { shown: boolean; excludedFromCapture: boolean; excludeError?: string }
  /** 急停快捷键（注册失败时为空串，不再谎报可用）。 */
  stopShortcut: string
  stopShortcutRegistered?: boolean
  stopShortcutError?: string
}

/** `liveOverlay` 的返回（show/hide/draw 等）。 */
export interface LiveOverlayWindowState {
  shown: boolean
  bounds: LiveRect
  excludedFromCapture: boolean
  excludeError?: string
  stopShortcut: string
  stopShortcutRegistered?: boolean
  stopShortcutError?: string
}

/** 归一化坐标点（0–1000）。 */
export interface LivePoint {
  x: number
  y: number
}

/** 模型计划里的动作（坐标归一化 0–1000）。 */
export interface LiveAction {
  type: string
  x?: number
  y?: number
  toX?: number
  toY?: number
  button?: 'left' | 'right' | 'middle'
  amount?: number
  axis?: 'vertical' | 'horizontal'
  durationMs?: number
  text?: string
  key?: string
  waitMs?: number
  sensitive?: boolean
}

/** 模型计划里的标注（坐标归一化 0–1000）。 */
export interface LiveAnnotation {
  type: string
  x?: number
  y?: number
  width?: number
  height?: number
  toX?: number
  toY?: number
  points?: LivePoint[]
  text?: string
  color?: string
}

/** 挂起等确认的敏感动作。 */
export interface LivePendingConfirm {
  token: string
  reason: string
  actions: LiveAction[]
  expiresAt: number
}

/** 宿主 `liveStep` / `liveConfirm` 的返回。 */
export interface LiveStepResult {
  ok: boolean
  message: string
  annotations: LiveAnnotation[]
  actions: LiveAction[]
  executed: LiveAction[]
  blocked?: string
  pendingConfirm: LivePendingConfirm | null
  provider: string
  model: string
  planner: 'realtime' | 'fallback' | 'none'
  ms: number
}

/** 实时 Provider 的模型能力（与宿主契约同形）。 */
export interface LiveRealtimeModelInfo {
  id: string
  label: string
  input: string[]
  output: string[]
  toolCalling: boolean
  serverVad: boolean
  transport: string
  note?: string
}

export interface LiveRealtimeProviderInfo {
  id: string
  label: string
  credential: string
  models: LiveRealtimeModelInfo[]
  defaultModel: string
  configured: boolean
  problem?: string
  help: string
}

/** 实时链路运行状态。 */
export interface LiveRealtimeRuntimeView {
  active: boolean
  provider: string
  model: string
  state: 'idle' | 'connecting' | 'ready' | 'closed' | 'error'
  problem?: string
  /** 上行背压丢弃的音频块计数。 */
  droppedAudio?: number
}

/** 唤醒词监听运行状态（与宿主契约同形）。 */
export interface LiveWakeRuntimeView {
  enabled: boolean
  listening: boolean
  phrase: string
  state: 'idle' | 'connecting' | 'ready' | 'closed' | 'error'
  /** 这次唤醒监听实际用的识别引擎（本地离线 / Qwen 实时）。 */
  engine?: 'local' | 'qwen'
  problem?: string
  /** 配置 / 权限类永久错误：界面应停止自动重试。 */
  permanent?: boolean
}

/** 界面需要遵循的运行偏好（与宿主契约同形）。 */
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
  wakeWordAsr: 'auto' | 'local' | 'qwen'
}

/** 宿主 `liveStatus` / `liveStart` / `liveStop` 的返回。 */
export interface LiveStatusView {
  active: boolean
  pluginRunning: boolean
  sessionId: string | null
  startedAt: number | null
  expiresAt: number | null
  provider: string
  model: string
  planner: 'realtime' | 'fallback' | 'none'
  configured: boolean
  problem?: string
  allowlist: string[]
  disabledActions: string[]
  actionsExecuted: number
  pendingConfirm: boolean
  koffi: { available: boolean; problem?: string }
  auditEnabled: boolean
  providers?: LiveRealtimeProviderInfo[]
  realtime?: LiveRealtimeRuntimeView
  wake?: LiveWakeRuntimeView
  preferences?: LiveRuntimePreferences
  plannerHold?: boolean
}

/** 统一内部实时事件（宿主经 SSE `event: live` 推来）。 */
export interface LiveRealtimeEvent {
  type: string
  text?: string
  delta?: string
  final?: boolean
  audio?: string
  sampleRate?: number
  annotations?: LiveAnnotation[]
  pendingConfirm?: LivePendingConfirm
  message?: string
  error?: string
  usage?: unknown
  level?: number
  hold?: boolean
  active?: boolean
  source?: 'user' | 'assistant'
  /** 唤醒监听错误是否属于永久性配置 / 权限问题（wake-state 事件）。 */
  permanent?: boolean
  at?: number
}

/** 胶囊状态（界面推给桌面主进程）。 */
export interface LiveCapsuleState {
  phase: 'idle' | 'starting' | 'active' | 'stopping' | 'error'
  mode: 'realtime' | 'fallback' | 'none'
  provider: string
  model: string
  statusText: string
  tone: 'gray' | 'green' | 'blue' | 'yellow' | 'red'
  reply: string
  log: { role: string; roleLabel: string; text: string; at: number }[]
  inputPlaceholder: string
  inputDisabled: boolean
  inputBusy: boolean
  micMuted: boolean
  micAvailable: boolean
  micLevel: number
  speaking: boolean
  overlayOn: boolean
  pendingConfirm: LivePendingConfirm | null
  pendingActions?: string[]
  error: string
  locale: 'zh' | 'en'
  expanded: boolean
  authNote: string
  context?: string
  readback?: boolean
  systemAudio?: boolean
  plannerHold?: boolean
  inputValue?: string
  /** 前端上行队列丢弃的音频块计数（>0 时带上）。 */
  audioDropped?: number
}

/** 透明叠加层要画的指令（坐标是叠加层窗口局部 DIP 像素）。 */
export interface LiveOverlayOp {
  type: string
  x?: number
  y?: number
  width?: number
  height?: number
  toX?: number
  toY?: number
  points?: LivePoint[]
  text?: string
  color?: string
  lineWidth?: number
}

/** 把归一化值夹进 [0, 1000]。 */
function unit(value: number | undefined, fallback = 0): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(1000, Math.max(0, value))
}

/** 颜色只认 `#rrggbb`，别的一律丢掉（叠加层也会再校验一次）。 */
function colorOf(value: string | undefined): string | undefined {
  return typeof value === 'string' && /^#[0-9a-fA-F]{6}$/.test(value) ? value : undefined
}

/**
 * 把宿主返回的标注（归一化 0–1000，相对当前捕获画面）换算成叠加层窗口局部 DIP 像素。
 *
 * 叠加层窗口覆盖整个虚拟桌面，窗口左上角 = `virtualBounds` 左上角：
 * - 主屏模式：`local = 主屏 DIP 原点 + 归一化比例 × 主屏 DIP 尺寸 - 虚拟桌面原点`；
 * - 全部显示器合成模式：归一化比例直接映射到整个虚拟桌面（`virtualBounds`）。
 */
export function toOverlayOps(
  annotations: readonly LiveAnnotation[],
  info: LiveDisplayInfo,
  options: { capture?: 'primary' | 'all' } = {},
): LiveOverlayOp[] {
  const source = options.capture === 'all' ? info.virtualBounds : info.primary.bounds
  const originX = source.x - info.virtualBounds.x
  const originY = source.y - info.virtualBounds.y
  const mapX = (value: number | undefined): number => originX + (unit(value) / 1000) * source.width
  const mapY = (value: number | undefined): number => originY + (unit(value) / 1000) * source.height
  const scaleX = (value: number | undefined): number => (unit(value) / 1000) * source.width
  const scaleY = (value: number | undefined): number => (unit(value) / 1000) * source.height
  const ops: LiveOverlayOp[] = []
  for (const annotation of annotations) {
    if (annotation === null || typeof annotation !== 'object') continue
    const color = colorOf(annotation.color)
    const text = typeof annotation.text === 'string' && annotation.text !== '' ? annotation.text.slice(0, 500) : undefined
    const base = { ...(color === undefined ? {} : { color }), lineWidth: 3 }
    switch (annotation.type) {
      case 'box':
      case 'rect': {
        const width = scaleX(annotation.width)
        const height = scaleY(annotation.height)
        if (width <= 0 || height <= 0) break
        ops.push({
          type: 'box',
          x: mapX(annotation.x),
          y: mapY(annotation.y),
          width,
          height,
          ...base,
          ...(text === undefined ? {} : { text }),
        })
        break
      }
      case 'circle': {
        const diameterX = scaleX(annotation.width ?? annotation.height ?? 80)
        const diameterY = scaleY(annotation.height ?? annotation.width ?? 80)
        ops.push({
          type: 'circle',
          x: mapX(annotation.x),
          y: mapY(annotation.y),
          width: Math.max(12, diameterX),
          height: Math.max(12, diameterY),
          ...base,
          ...(text === undefined ? {} : { text }),
        })
        break
      }
      case 'line':
      case 'arrow': {
        ops.push({
          type: annotation.type,
          x: mapX(annotation.x),
          y: mapY(annotation.y),
          toX: mapX(annotation.toX),
          toY: mapY(annotation.toY),
          ...base,
        })
        break
      }
      case 'text':
      case 'label': {
        if (text === undefined) break
        ops.push({
          type: annotation.type,
          x: mapX(annotation.x ?? 20),
          y: mapY(annotation.y ?? 20),
          text,
          ...base,
        })
        break
      }
      case 'ink': {
        const points = Array.isArray(annotation.points) ? annotation.points : []
        if (points.length < 2) break
        ops.push({
          type: 'ink',
          points: points.slice(0, 200).map((point) => ({ x: mapX(point.x), y: mapY(point.y) })),
          ...base,
        })
        break
      }
      default:
        break
    }
  }
  return ops
}

/**
 * 采集画面在物理屏幕上的矩形（发给宿主做 SendInput 坐标换算）：
 * 主屏模式 = 主屏 physicalBounds；全部显示器模式 = 所有屏 physicalBounds 的并集。
 */
export function captureScreenRect(
  info: LiveDisplayInfo,
  captureDisplay: 'primary' | 'all' = 'primary',
): LiveRect {
  if (captureDisplay !== 'all' || info.displays.length <= 1) return info.primary.physicalBounds
  let left = Number.POSITIVE_INFINITY
  let top = Number.POSITIVE_INFINITY
  let right = Number.NEGATIVE_INFINITY
  let bottom = Number.NEGATIVE_INFINITY
  for (const display of info.displays) {
    left = Math.min(left, display.physicalBounds.x)
    top = Math.min(top, display.physicalBounds.y)
    right = Math.max(right, display.physicalBounds.x + display.physicalBounds.width)
    bottom = Math.max(bottom, display.physicalBounds.y + display.physicalBounds.height)
  }
  if (!Number.isFinite(left) || !Number.isFinite(top)) return info.primary.physicalBounds
  return {
    x: Math.round(left),
    y: Math.round(top),
    width: Math.max(1, Math.round(right - left)),
    height: Math.max(1, Math.round(bottom - top)),
  }
}

/** 把显示器按「主屏优先，其余按 id 升序」排序（与桌面主进程的采集轮转顺序一致）。 */
export function orderedDisplays(info: LiveDisplayInfo): LiveDisplayView[] {
  return [...info.displays].sort((a, b) => {
    if (a.primary !== b.primary) return a.primary ? -1 : 1
    return a.id - b.id
  })
}

/** 把字节数说成人能读的一小段（KB / MB）。 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
  if (bytes < 1024) return `${String(Math.round(bytes))} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`
}

/** UTF-8 字节数（不依赖 Node Buffer，浏览器/测试都能用）。 */
export function utf8ByteLength(text: string): number {
  let bytes = 0
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code < 0x80) {
      bytes += 1
    } else if (code < 0x800) {
      bytes += 2
    } else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const next = text.charCodeAt(index + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4
        index += 1
      } else {
        bytes += 3
      }
    } else {
      bytes += 3
    }
  }
  return bytes
}

/** 按 UTF-8 预算裁一段文本，不切坏代理对。 */
export function truncateUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  if (utf8ByteLength(text) <= maxBytes) return text
  const ellipsis = '…'
  const ellipsisBytes = utf8ByteLength(ellipsis)
  const budget = maxBytes > ellipsisBytes ? maxBytes - ellipsisBytes : maxBytes
  let used = 0
  let end = 0
  for (const char of text) {
    const size = utf8ByteLength(char)
    if (used + size > budget) break
    used += size
    end += char.length
  }
  const head = text.slice(0, end)
  return head === '' ? '' : `${head}${ellipsis}`
}

/** 胶囊状态载荷硬上限（与 `core/native-bridge.ts` 的 `liveCapsule` 规格一致）。 */
export const CAPSULE_PAYLOAD_MAX_BYTES = 64 * 1024
/** 推送预算留一点余量，避免边界抖动（JSON 转义 / 额外字段）。 */
export const CAPSULE_PAYLOAD_BUDGET_BYTES = 60 * 1024

/**
 * 按字节裁剪胶囊载荷：先压短正文/上下文/单个日志行，再丢最旧日志，最后再压确认动作描述。
 * 保留最新日志与待确认卡（token/reason/expiresAt 不动），保证 `liveCapsule update` 不被 64KB 拒。
 */
export function fitCapsuleState(
  state: LiveCapsuleState,
  maxBytes = CAPSULE_PAYLOAD_BUDGET_BYTES,
): LiveCapsuleState {
  const bytesOf = (value: unknown): number => {
    try {
      const text = JSON.stringify(value)
      return text === undefined ? 0 : utf8ByteLength(text)
    } catch {
      return Number.POSITIVE_INFINITY
    }
  }
  if (bytesOf(state) <= maxBytes) return state
  const next: LiveCapsuleState = { ...state }
  if (typeof next.reply === 'string' && next.reply !== '') next.reply = truncateUtf8(next.reply, 2048)
  if (typeof next.context === 'string' && next.context !== '') next.context = truncateUtf8(next.context, 2048)
  if (typeof next.error === 'string' && next.error !== '') next.error = truncateUtf8(next.error, 1024)
  if (typeof next.statusText === 'string' && next.statusText !== '') next.statusText = truncateUtf8(next.statusText, 512)
  if (typeof next.authNote === 'string' && next.authNote !== '') next.authNote = truncateUtf8(next.authNote, 512)
  if (next.pendingConfirm !== null && typeof next.pendingConfirm.reason === 'string') {
    next.pendingConfirm = { ...next.pendingConfirm, reason: truncateUtf8(next.pendingConfirm.reason, 512) }
  }
  next.log = (Array.isArray(next.log) ? next.log : []).slice(-30).map((entry) => ({
    ...entry,
    text: truncateUtf8(typeof entry.text === 'string' ? entry.text : '', 500),
  }))
  if (bytesOf(next) <= maxBytes) return next
  // 仍然超：从最旧的日志开始丢，保留最新一条
  while (next.log.length > 1 && bytesOf(next) > maxBytes) {
    next.log = next.log.slice(1)
  }
  if (bytesOf(next) <= maxBytes) return next
  // 最后压每行文字与确认卡动作描述
  next.log = next.log.map((entry) => ({ ...entry, text: truncateUtf8(entry.text, 160) }))
  if (bytesOf(next) <= maxBytes) return next
  if (Array.isArray(next.pendingActions)) {
    next.pendingActions = next.pendingActions.map((text) => truncateUtf8(text, 160))
  }
  if (bytesOf(next) <= maxBytes) return next
  if (next.log.length > 0) {
    next.log = next.log.map((entry) => ({ ...entry, text: truncateUtf8(entry.text, 60) }))
  }
  if (bytesOf(next) <= maxBytes) return next
  // 极长日志仍超限：清空历史日志只留最后一行
  if (next.log.length > 1) next.log = next.log.slice(-1)
  return next
}

/** 取词器的最小形状（protocol 不直接 import i18n，方便单测）。 */
export type Translate = (key: string, vars?: Record<string, string | number>) => string

/** 把一条动作说成一句中文 / 英文（确认卡与活动日志用）。 */
export function describeLiveAction(action: LiveAction, t: Translate): string {
  const point = { x: action.x ?? '?', y: action.y ?? '?' }
  switch (action.type) {
    case 'click':
      return t('action.click', point)
    case 'double_click':
      return t('action.double_click', point)
    case 'right_click':
      return t('action.right_click', point)
    case 'middle_click':
      return t('action.middle_click', point)
    case 'move':
      return t('action.move', point)
    case 'drag':
      return t('action.drag', { ...point, toX: action.toX ?? '?', toY: action.toY ?? '?' })
    case 'scroll':
      return t('action.scroll', { ...point, amount: action.amount ?? 3 })
    case 'type':
      return t('action.type', { text: (action.text ?? '').slice(0, 80) })
    case 'key':
      return t('action.key', { key: action.key ?? '' })
    case 'hotkey':
      return t('action.hotkey', { key: action.key ?? '' })
    case 'wait':
      return t('action.wait', { ms: action.waitMs ?? 0 })
    case 'release':
      return t('action.release')
    case 'inspect':
      return t('action.inspect')
    case 'stop':
      return t('action.stop')
    case 'hangup':
      return t('action.hangup')
    default:
      return `${action.type} (${String(point.x)}, ${String(point.y)})`
  }
}
