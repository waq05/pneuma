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
  stopShortcut: string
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
 * 把宿主返回的标注（归一化 0–1000，相对主屏捕获帧）换算成叠加层窗口局部 DIP 像素。
 *
 * 叠加层窗口覆盖整个虚拟桌面，窗口左上角 = `virtualBounds` 左上角；因此：
 * `local = 主屏 DIP 原点 + 归一化比例 × 主屏 DIP 尺寸 - 虚拟桌面原点`。
 */
export function toOverlayOps(annotations: readonly LiveAnnotation[], info: LiveDisplayInfo): LiveOverlayOp[] {
  const primary = info.primary
  const originX = primary.bounds.x - info.virtualBounds.x
  const originY = primary.bounds.y - info.virtualBounds.y
  const mapX = (value: number | undefined): number => originX + (unit(value) / 1000) * primary.bounds.width
  const mapY = (value: number | undefined): number => originY + (unit(value) / 1000) * primary.bounds.height
  const scaleX = (value: number | undefined): number => (unit(value) / 1000) * primary.bounds.width
  const scaleY = (value: number | undefined): number => (unit(value) / 1000) * primary.bounds.height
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

/** 把字节数说成人能读的一小段（KB / MB）。 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
  if (bytes < 1024) return `${String(Math.round(bytes))} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`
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
    default:
      return `${action.type} (${String(point.x)}, ${String(point.y)})`
  }
}
