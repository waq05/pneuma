/**
 * 实时看屏的界面控制器：把「连续采集 / 上传当前帧 / 调宿主方法 / 画叠加层 / 记活动日志」
 * 收成一个模块级单例。
 *
 * ## 为什么控制器不放在 React 组件里
 *
 * 切到别的页面时 `shell.page` 的条目组件会卸载，但实时会话不该跟着停：采集要继续跑、
 * 叠加层要继续画、全局快捷键还要能急停。所以状态与生命周期都挂在这个模块级控制器上，
 * 页面只订阅它（`useLiveState`）。插件被停用时 `apply` 返回的清理函数会调 `dispose()`。
 *
 * ## 数据流
 *
 * - 开始：`liveStatus` 预检 → `liveDisplayInfo` → `liveOverlay show` → `liveStart` →
 *   `capture.start()`（`getDisplayMedia` + `requestVideoFrameCallback` + `VideoEncoder`）。
 * - 一轮：`capture.grabJpeg()` → 上传 `/api/attachments` → `liveStep({instruction, frameRef,
 *   observe, screen})` → 标注经 `toOverlayOps` 换算成叠加层局部坐标 → `liveOverlay draw`。
 * - 敏感确认：`liveConfirm({token, approve})`；拒绝也走它。
 * - 停止：停采集 → 收叠加层 → `liveStop` → 清待确认。
 *
 * @module pneuma/ui-live/ui/controller
 */
import { getHostNative } from '@dsc/ui'
import { ScreenCapture, type CaptureSnapshot } from './capture'
import { t } from './i18n'
import {
  describeLiveAction,
  toOverlayOps,
  type LiveDisplayInfo,
  type LivePendingConfirm,
  type LiveStatusView,
  type LiveStepResult,
} from './protocol'

/** 调宿主方法的形状（`channel.invoke` 与 `ui.runtime.invoke` 都能对上）。 */
export type LiveInvoke = <T = unknown>(
  method: string,
  args?: unknown[],
  options?: { timeoutMs?: number },
) => Promise<T>

/** 活动日志的一种角色。 */
export type LiveLogRole = 'user' | 'assistant' | 'system' | 'action' | 'blocked'

/** 一条活动日志。 */
export interface LiveLogEntry {
  id: number
  role: LiveLogRole
  text: string
  at: number
}

/** 页面渲染用的整份界面状态（每次变化换新对象，供 useSyncExternalStore 用）。 */
export interface LiveUiState {
  phase: 'idle' | 'starting' | 'active' | 'stopping'
  busy: boolean
  error: string
  host: LiveStatusView | null
  pluginMissing: boolean
  capture: CaptureSnapshot
  log: LiveLogEntry[]
  pending: LivePendingConfirm | null
  display: LiveDisplayInfo | null
}

const EMPTY_CAPTURE: CaptureSnapshot = {
  active: false,
  width: 0,
  height: 0,
  fps: 0,
  codec: '',
  encodedFrames: 0,
  encodedBytes: 0,
  keyFrames: 0,
  encoderError: '',
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 上传一帧 JPEG 到现有附件口，返回 `/api/attachments/<sha>` 引用。 */
async function uploadFrame(blob: Blob): Promise<string> {
  const name = `live-frame-${String(Date.now())}.jpg`
  const response = await fetch(`/api/attachments?name=${encodeURIComponent(name)}`, {
    method: 'POST',
    headers: { 'content-type': 'image/jpeg' },
    body: blob,
    credentials: 'same-origin',
  })
  let payload: unknown = null
  try {
    payload = (await response.json()) as unknown
  } catch {
    payload = null
  }
  const record =
    payload !== null && typeof payload === 'object' ? (payload as Record<string, unknown>) : null
  if (!response.ok) {
    const detail = typeof record?.['error'] === 'string' ? `：${record['error']}` : ''
    throw new Error(`上传当前帧失败（HTTP ${String(response.status)}${detail}）`)
  }
  const attachment = record?.['attachment']
  const url =
    attachment !== null && typeof attachment === 'object'
      ? (attachment as Record<string, unknown>)['url']
      : undefined
  if (record?.['ok'] !== true || typeof url !== 'string' || url === '') {
    throw new Error(typeof record?.['error'] === 'string' ? record['error'] : '上传当前帧失败')
  }
  return url
}

class LiveController {
  private listeners = new Set<() => void>()
  private state: LiveUiState = {
    phase: 'idle',
    busy: false,
    error: '',
    host: null,
    pluginMissing: false,
    capture: { ...EMPTY_CAPTURE },
    log: [],
    pending: null,
    display: null,
  }
  private capture: ScreenCapture
  private fallbackInvoke: LiveInvoke | null = null
  private transport: LiveInvoke | null = null
  private display: LiveDisplayInfo | null = null
  private previewCanvas: HTMLCanvasElement | null = null
  private lastPreviewAt = 0
  private logSeq = 0
  private disposed = false

  constructor() {
    this.capture = new ScreenCapture({
      onStats: (snapshot) => {
        this.onCaptureStats(snapshot)
      },
      onEnded: () => {
        this.pushLog('system', t('log.captureEnded'))
        void this.stop(true)
      },
      onFrame: (video, now) => {
        this.drawPreview(video, now)
      },
    })
  }

  /** 插件 apply 时注入兜底通道（页面还没挂载时也能收急停）。 */
  configure(invoke: LiveInvoke): void {
    this.fallbackInvoke = invoke
    this.disposed = false
  }

  /** 页面挂载后绑定带超时的通道（useHostChannel）。 */
  bindTransport(invoke: LiveInvoke): void {
    this.transport = invoke
    void this.refreshStatus()
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  getState = (): LiveUiState => this.state

  setPreviewCanvas = (canvas: HTMLCanvasElement | null): void => {
    this.previewCanvas = canvas
  }

  private update(patch: Partial<LiveUiState>): void {
    this.state = { ...this.state, ...patch }
    for (const listener of [...this.listeners]) {
      try {
        listener()
      } catch {
        // 一个订阅者抛错不影响其它订阅者
      }
    }
  }

  private pushLog(role: LiveLogRole, text: string): void {
    const entry: LiveLogEntry = { id: (this.logSeq += 1), role, text: text.slice(0, 2000), at: Date.now() }
    this.update({ log: [...this.state.log.slice(-59), entry] })
  }

  private async call<T>(method: string, args: unknown[] = [], timeoutMs?: number): Promise<T> {
    const invoke = this.transport ?? this.fallbackInvoke
    if (invoke === null) throw new Error(t('error.noBridge'))
    return timeoutMs === undefined ? invoke<T>(method, args) : invoke<T>(method, args, { timeoutMs })
  }

  /** 读一次宿主状态（判断插件在不在、规划器配没配好）。 */
  async refreshStatus(): Promise<void> {
    try {
      const host = await this.call<LiveStatusView>('liveStatus', [])
      this.update({ host, pluginMissing: host.pluginRunning !== true })
    } catch (error) {
      this.update({ error: errorMessage(error) })
    }
  }

  /** 开始一场实时会话：预检 → 显示叠加层 → 宿主开会话 → 启动连续采集。 */
  async start(): Promise<void> {
    if (this.state.phase !== 'idle') return
    const native = getHostNative()
    if (!native.available) {
      this.update({ error: t('page.nativeMissing') })
      return
    }
    this.update({ phase: 'starting', error: '', pending: null, busy: false, log: [] })
    try {
      const status = await this.call<LiveStatusView>('liveStatus', [])
      if (status.pluginRunning !== true) throw new Error(t('page.pluginMissing'))
      if (!status.configured) {
        throw new Error(t('status.unconfigured', { problem: status.problem ?? '?' }))
      }
      const display = await native.invoke<LiveDisplayInfo>('liveDisplayInfo', [])
      this.display = display
      this.update({ display, host: status })
      await native.invoke('liveOverlay', ['show'])
      const started = await this.call<LiveStatusView>('liveStart', [])
      try {
        await this.capture.start()
      } catch (error) {
        await native.invoke('liveOverlay', ['hide']).catch(() => undefined)
        await this.call<LiveStatusView>('liveStop', []).catch(() => undefined)
        throw new Error(t('error.capture', { message: errorMessage(error) }))
      }
      this.update({ phase: 'active', host: started, capture: this.capture.stats })
      this.pushLog('system', t('log.started'))
    } catch (error) {
      await this.capture.stop().catch(() => undefined)
      await native.invoke('liveOverlay', ['hide']).catch(() => undefined)
      await this.call<LiveStatusView>('liveStop', []).catch(() => undefined)
      this.update({ phase: 'idle', error: errorMessage(error), capture: this.capture.stats })
    }
  }

  /** 停止会话：停采集 → 收叠加层 → 宿主收会话 → 清待确认。 */
  async stop(silent = false): Promise<void> {
    if (this.state.phase === 'stopping') return
    const wasActive = this.state.phase === 'active' || this.state.phase === 'starting' || this.capture.stats.active
    if (!wasActive && this.state.phase === 'idle') {
      const native = getHostNative()
      if (native.available) await native.invoke('liveOverlay', ['hide']).catch(() => undefined)
      return
    }
    this.update({ phase: 'stopping', busy: false, pending: null })
    await this.capture.stop().catch(() => undefined)
    const native = getHostNative()
    if (native.available) await native.invoke('liveOverlay', ['hide']).catch(() => undefined)
    let host = this.state.host
    try {
      host = await this.call<LiveStatusView>('liveStop', [])
    } catch {
      // 插件可能已停用 / 通道已断开：状态照常回到 idle
    }
    this.update({ phase: 'idle', host: host ?? null, pending: null, capture: this.capture.stats })
    if (!silent) this.pushLog('system', t('log.stopped'))
  }

  /** 发一句指令（或 `observe=true` 只看一眼）：取当前帧 → 上传 → liveStep。 */
  async send(text: string, observe = false): Promise<void> {
    if (this.state.phase !== 'active') {
      this.update({ error: t('error.notActive') })
      return
    }
    if (this.state.busy) return
    const instruction = text.trim()
    if (!observe && instruction === '') return
    this.update({ busy: true, error: '' })
    this.pushLog('user', observe ? t('log.observe') : instruction)
    try {
      const frame = await this.capture.grabJpeg()
      const frameRef = await uploadFrame(frame.blob)
      const native = getHostNative()
      let display = this.display
      if (display === null && native.available) {
        display = await native.invoke<LiveDisplayInfo>('liveDisplayInfo', [])
        this.display = display
        this.update({ display })
      }
      if (display === null) throw new Error(t('error.noBridge'))
      const result = await this.call<LiveStepResult>(
        'liveStep',
        [{ instruction, frameRef, observe, screen: display.primary.physicalBounds }],
        90_000,
      )
      await this.applyResult(result)
    } catch (error) {
      const message = errorMessage(error)
      this.pushLog('system', t('error.generic', { message }))
      this.update({ error: message })
    } finally {
      this.update({ busy: false, capture: this.capture.stats })
      void this.refreshStatus()
    }
  }

  /** 确认 / 拒绝挂起的敏感动作。 */
  async confirm(approve: boolean): Promise<void> {
    const pending = this.state.pending
    if (pending === null || this.state.busy) return
    this.update({ busy: true, error: '' })
    try {
      const result = await this.call<LiveStepResult>(
        'liveConfirm',
        [{ token: pending.token, approve }],
        90_000,
      )
      if (result.ok === false) {
        this.pushLog('blocked', result.message)
      } else {
        if (result.message !== '') this.pushLog(approve ? 'action' : 'system', result.message)
        for (const action of result.executed ?? []) this.pushLog('action', describeLiveAction(action, t))
        if (result.blocked !== undefined && result.blocked !== '') this.pushLog('blocked', result.blocked)
      }
      this.update({ pending: null })
      await this.drawAnnotations(result.annotations ?? [])
    } catch (error) {
      const message = errorMessage(error)
      this.pushLog('system', t('error.generic', { message }))
      this.update({ pending: null, error: message })
    } finally {
      this.update({ busy: false, capture: this.capture.stats })
      void this.refreshStatus()
    }
  }

  /** 把一轮结果落到日志 / 待确认 / 叠加层。 */
  private async applyResult(result: LiveStepResult): Promise<void> {
    if (result.ok === false) {
      if (result.message !== '') this.pushLog('blocked', result.message)
      this.update({ pending: null })
      await this.drawAnnotations(result.annotations ?? [])
      return
    }
    if (result.message !== '') this.pushLog('assistant', result.message)
    for (const action of result.executed ?? []) this.pushLog('action', describeLiveAction(action, t))
    if (result.blocked !== undefined && result.blocked !== '') this.pushLog('blocked', result.blocked)
    if (result.pendingConfirm !== null && result.pendingConfirm !== undefined) {
      this.pushLog('system', t('log.pending', { reason: result.pendingConfirm.reason }))
    }
    this.update({ pending: result.pendingConfirm ?? null })
    await this.drawAnnotations(result.annotations ?? [])
  }

  /** 把标注换算成叠加层局部坐标并绘制（空标注就清空）。 */
  private async drawAnnotations(annotations: LiveStepResult['annotations']): Promise<void> {
    const native = getHostNative()
    if (!native.available || this.display === null) return
    try {
      const ops = toOverlayOps(annotations, this.display)
      if (ops.length === 0) await native.invoke('liveOverlay', ['clear'])
      else await native.invoke('liveOverlay', ['draw', { ops }])
    } catch (error) {
      this.update({ error: errorMessage(error) })
    }
  }

  /** 采集统计变化（节流由 ScreenCapture 做，这里再去掉没变化的更新）。 */
  private onCaptureStats(snapshot: CaptureSnapshot): void {
    const prev = this.state.capture
    if (
      prev.active === snapshot.active &&
      prev.width === snapshot.width &&
      prev.height === snapshot.height &&
      prev.fps === snapshot.fps &&
      prev.codec === snapshot.codec &&
      prev.encodedFrames === snapshot.encodedFrames &&
      prev.encodedBytes === snapshot.encodedBytes &&
      prev.keyFrames === snapshot.keyFrames &&
      prev.encoderError === snapshot.encoderError
    ) {
      return
    }
    this.update({ capture: snapshot })
  }

  /** 把最新视频帧画进页面预览 canvas（约 8fps）。 */
  private drawPreview(video: HTMLVideoElement, now: number): void {
    const canvas = this.previewCanvas
    if (canvas === null) return
    if (now - this.lastPreviewAt < 120) return
    this.lastPreviewAt = now
    const context = canvas.getContext('2d')
    if (context === null) return
    const width = canvas.width
    const height = canvas.height
    if (width <= 0 || height <= 0) return
    const videoWidth = video.videoWidth || width
    const videoHeight = video.videoHeight || height
    const scale = Math.min(width / videoWidth, height / videoHeight)
    const drawWidth = videoWidth * scale
    const drawHeight = videoHeight * scale
    context.fillStyle = '#000000'
    context.fillRect(0, 0, width, height)
    context.drawImage(video, (width - drawWidth) / 2, (height - drawHeight) / 2, drawWidth, drawHeight)
  }

  /** 插件被停用 / 卸载时收掉采集与叠加层（页面组件会跟着卸载）。 */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.previewCanvas = null
    void this.capture.stop().catch(() => undefined)
    const native = getHostNative()
    if (native.available) void native.invoke('liveOverlay', ['hide']).catch(() => undefined)
    const invoke = this.transport ?? this.fallbackInvoke
    if (invoke !== null) void invoke('liveStop', []).catch(() => undefined)
    this.state = {
      ...this.state,
      phase: 'idle',
      busy: false,
      pending: null,
      capture: { ...EMPTY_CAPTURE },
    }
    for (const listener of [...this.listeners]) {
      try {
        listener()
      } catch {
        // 忽略
      }
    }
  }
}

/** 模块级单例：页面卸载后会话继续，重新进页面接着显示。 */
export const liveController = new LiveController()
