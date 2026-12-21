/**
 * 实时看屏的界面控制器：把「连续采集 / 实时音频 / 胶囊状态 / 叠加层绘制 / 宿主调用 /
 * 活动日志」收成一个模块级单例。没有独立工作台页——界面只有侧栏开关与桌面胶囊。
 *
 * ## 两种引擎（provider 可自由更换）
 *
 * - `realtime`：宿主侧 Qwen-Omni-Realtime WebSocket 适配器；界面持续采集屏幕（1fps JPEG）
 *   与麦克风（PCM16 16k），把模型回复的 24k PCM 播出来；工具调用由宿主统一执行。
 *   服务端事件经 SSE `event: live` 到达 `onLiveEvent`。
 * - `fallback`：现有 DeepSeek Flash 视觉规划器（回合制）；输入/看一眼触发一次 `liveStep`。
 *
 * 两种模式共用：胶囊、叠加层、确认、安全、日志与停止收尾。
 *
 * ## 数据流
 *
 * 开始：`liveStatus` 预检 → `liveDisplayInfo` → `liveOverlay show` → `liveCapsule show` →
 * `liveStart` → `capture.start()` →（实时）`mic.start()` + `liveRealtimeStart` + 1fps 图片。
 * 停止：清定时器 → 停音频/播放 → 停采集 → 收叠加层/胶囊 → `liveRealtimeStop` + `liveStop`。
 *
 * @module pneuma/ui-live/ui/controller
 */
import { getHostNative, uiLanguage } from '@dsc/ui'
import { MicCapture, PcmPlayer, WakeWordListener, blobToBase64, shouldMuteLoopback } from './audio'
import { ScreenCapture, type CaptureSnapshot, type CaptureStartOptions } from './capture'
import { t } from './i18n'
import {
  captureScreenRect,
  describeLiveAction,
  fitCapsuleState,
  orderedDisplays,
  toOverlayOps,
  utf8ByteLength,
  type LiveAnnotation,
  type LiveCapsuleState,
  type LiveDisplayInfo,
  type LiveOverlayWindowState,
  type LivePendingConfirm,
  type LiveRealtimeEvent,
  type LiveRect,
  type LiveRuntimePreferences,
  type LiveStatusView,
  type LiveStepResult,
} from './protocol'

/** 调宿主方法的形状（`channel.invoke` 与 `ui.runtime.invoke` 都能对上）。 */
export type LiveInvoke = <T = unknown>(
  method: string,
  args?: unknown[],
  options?: { timeoutMs?: number },
) => Promise<T>

  /** 壳的宿主通道（只取用到的两项；避免界面控制器依赖 @dsc/ui-runtime 类型）。 */
export interface LiveHostChannelLike {
  invoke: LiveInvoke
  onLive?: (listener: (event: LiveRealtimeEvent) => void) => () => void
  /** 握手回来放行的方法名（远程壳没有 live* 时据此跳过刷新/隐藏入口）。 */
  allowedMethods?: () => readonly string[] | null
}

/** 活动日志的一种角色。 */
export type LiveLogRole = 'user' | 'assistant' | 'system' | 'action' | 'blocked'

/** 一条活动日志。 */
export interface LiveLogEntry {
  id: number
  role: LiveLogRole
  text: string
  at: number
}

/** 界面渲染用的整份状态（每次变化换新对象，供 useSyncExternalStore 用）。 */
export interface LiveUiState {
  phase: 'idle' | 'starting' | 'active' | 'stopping' | 'error'
  busy: boolean
  error: string
  host: LiveStatusView | null
  pluginMissing: boolean
  capture: CaptureSnapshot
  log: LiveLogEntry[]
  pending: LivePendingConfirm | null
  pendingActions: string[]
  display: LiveDisplayInfo | null
  mode: 'realtime' | 'fallback' | 'none'
  provider: string
  model: string
  reply: string
  capsuleExpanded: boolean
  micMuted: boolean
  micAvailable: boolean
  micLevel: number
  speaking: boolean
  overlayOn: boolean
  prefs: LiveRuntimePreferences | null
  context: string
  readback: boolean
  systemAudio: boolean
  plannerHold: boolean
  inputValue: string
  listening: boolean
  acting: boolean
  wakeListening: boolean
  wakeWordEnabled: boolean
  wakeWordPhrase: string
  wakeProblem: string
  /** 唤醒词命中后的可取消确认倒计时（2.5 秒）进行中。 */
  wakePending: boolean
  /** 前端上行队列丢弃的音频块计数。 */
  audioDropped: number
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

/** 唤醒词命中后的可取消确认窗口（毫秒）。 */
export const WAKE_CONFIRM_MS = 2500
/** 两次唤醒触发之间的冷却（毫秒）。 */
export const WAKE_COOLDOWN_MS = 8000
/** 唤醒监听失败重试的指数退避序列（毫秒，±20% 抖动）。 */
export const WAKE_RETRY_BASE_MS = [15_000, 30_000, 60_000, 120_000, 300_000] as const
export const WAKE_RETRY_JITTER = 0.2

/** 第 attempt 次（从 0 起）唤醒重试的等待毫秒数：指数退避到 300s 封顶，带 ±20% 抖动。 */
export function wakeRetryDelayMs(attempt: number, random: () => number = Math.random): number {
  const index = Math.min(WAKE_RETRY_BASE_MS.length - 1, Math.max(0, Math.floor(attempt)))
  const base = WAKE_RETRY_BASE_MS[index] ?? 300_000
  const sample = Math.min(1, Math.max(0, random()))
  const factor = 1 + (sample * 2 - 1) * WAKE_RETRY_JITTER
  return Math.max(1, Math.round(base * factor))
}

/** 前端实时音频上行队列上限（~1 秒 / 10 块；超过丢最旧，保留最新语音）。 */
export const MAX_AUDIO_QUEUE_CHUNKS = 10

/** 实时图片发送尺寸/质量阶梯（逐级降档，直到满足宿主 base64 250KB 上限）。 */
export const REALTIME_IMAGE_ATTEMPTS = [
  { maxEdge: 960, quality: 0.72 },
  { maxEdge: 720, quality: 0.62 },
  { maxEdge: 560, quality: 0.55 },
  { maxEdge: 480, quality: 0.45 },
] as const

/** 宿主 qwen-realtime 的 `MAX_IMAGE_BASE64`（250KiB；`/api/invoke` 另放宽到 400KiB JSON）。 */
export const HOST_REALTIME_IMAGE_MAX_BASE64 = 250 * 1024
/** JSON 包装与元数据余量（screen/frame/方法字段约 200 字节，留 1KiB 余量）。 */
export const REALTIME_IMAGE_JSON_MARGIN = 1024

/**
 * 一帧 `liveRealtimeImage` 的 JSON 字节数（与宿主 `/api/invoke` 收到的 `args` 同形）。
 *
 * 190_000 字节 JPEG → base64 253_336 字符；加上 screen/frame 元数据后约 253_507 字节，
 * 小于 254_976（250KiB - 1KiB 余量），也远小于 `/api/invoke` 的 400KiB 请求上限。
 */
export function realtimeImagePayloadBytes(
  image: string,
  screen: LiveRect,
  frame: { epoch: number; revision: number; capturedAt: number },
): number {
  return utf8ByteLength(JSON.stringify([{ image, screen, frame }]))
}

/** 这帧编码后的 JSON 是否在宿主的 250KiB base64 上限内（带 1KiB 余量）。 */
export function realtimeImageFitsHostLimit(
  image: string,
  screen: LiveRect,
  frame: { epoch: number; revision: number; capturedAt: number },
): boolean {
  return realtimeImagePayloadBytes(image, screen, frame) <= HOST_REALTIME_IMAGE_MAX_BASE64 - REALTIME_IMAGE_JSON_MARGIN
}

/** 给异步启动步骤加超时（屏幕/麦克风权限被卡住时不能永远停在「正在开始」）。 */
function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(message))
    }, ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error instanceof Error ? error : new Error(String(error)))
      },
    )
  })
}

/** 上传一帧 JPEG 到现有附件口，返回 `/api/attachments/<sha>` 引用（回退模式用）。 */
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
    throw new Error(t('error.upload', { status: response.status, detail }))
  }
  const attachment = record?.['attachment']
  const url =
    attachment !== null && typeof attachment === 'object'
      ? (attachment as Record<string, unknown>)['url']
      : undefined
  if (record?.['ok'] !== true || typeof url !== 'string' || url === '') {
    throw new Error(typeof record?.['error'] === 'string' ? record['error'] : t('error.uploadShort'))
  }
  return url
}

function roleLabel(role: LiveLogRole): string {
  if (role === 'user') return t('log.user')
  if (role === 'assistant') return t('log.assistant')
  if (role === 'action') return t('log.action')
  if (role === 'blocked') return t('log.blocked')
  return t('log.system')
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
    pendingActions: [],
    display: null,
    mode: 'none',
    provider: '',
    model: '',
    reply: '',
    capsuleExpanded: false,
    micMuted: false,
    micAvailable: false,
    micLevel: 0,
    speaking: false,
    overlayOn: true,
    prefs: null,
    context: '',
    readback: false,
    systemAudio: false,
    plannerHold: false,
    inputValue: '',
    listening: false,
    acting: false,
    wakeListening: false,
    wakeWordEnabled: false,
    wakeWordPhrase: 'hey skydive',
    wakeProblem: '',
    wakePending: false,
    audioDropped: 0,
  }
  private capture: ScreenCapture
  private mic: MicCapture
  private wakeMic: WakeWordListener
  private player: PcmPlayer
  private fallbackInvoke: LiveInvoke | null = null
  private transport: LiveInvoke | null = null
  private offLive: (() => void) | null = null
  private liveChannel: LiveHostChannelLike | null = null
  private display: LiveDisplayInfo | null = null
  private lastAnnotations: LiveAnnotation[] = []
  private logSeq = 0
  private disposed = false
  private lifecycle = 0
  private imageTimer: number | null = null
  private imageInFlight = false
  private imageErrorLogged = false
  /** 前端上行音频队列：有界（最多 MAX_AUDIO_QUEUE_CHUNKS 块，含在途 1 块）。 */
  private audioQueue: string[] = []
  private audioPumping = false
  private audioGeneration = 0
  private audioErrorLogged = false
  private lastAudioDropLogAt = 0
  private capsuleErrorLogged = false
  private partialUser = ''
  private partialAssistant = ''
  private lastUserEcho = ''
  private capsuleTimer: number | null = null
  private lastMicPublish = 0
  private captureMode: 'primary' | 'all' = 'primary'
  private captureFailures = 0
  private wakeLifecycle = 0
  private wakeStarting = false
  private wakeRetryTimer: number | null = null
  private wakeAudioChain: Promise<void> = Promise.resolve()
  private wakeAudioErrorLogged = false
  /** 当前唤醒监听对应的配置键（口令 + 引擎）；用户改了设置后据此自动重启监听。 */
  private wakeConfigKey = ''
  private wakeNeedsRestart = false
  /** 唤醒重试指数退避序号、永久错误封禁（同一配置键不再自动重试）。 */
  private wakeRetryAttempt = 0
  private wakePermanent = false
  private wakePermanentKey = ''
  /** 上一次 refreshStatus 看到的唤醒配置键，变化时重置重试状态。 */
  private wakeSeenConfigKey = ''
  /** 唤醒词命中后的可取消确认（D-09）：定时器、序号、冷却时间。 */
  private wakeConfirmTimer: number | null = null
  private wakeConfirmSeq = 0
  private lastWakeDetectedAt = 0
  /** 系统音频切换重入保护。 */
  private systemAudioRestarting = false
  /** 本地 TTS 朗读态（与 PcmPlayer 播放态一起门控 loopback）。 */
  private ttsSpeaking = false
  private ttsTimer: number | null = null

  constructor() {
    this.capture = new ScreenCapture({
      onStats: (snapshot) => {
        this.onCaptureStats(snapshot)
      },
      onEnded: () => {
        this.pushLog('system', t('log.captureEnded'))
        void this.stop(true)
      },
      onFrame: () => {},
    })
    this.mic = new MicCapture({
      onChunk: (base64) => {
        this.sendAudioChunk(base64)
      },
      onLevel: (level) => {
        const now = Date.now()
        if (now - this.lastMicPublish < 80) return
        this.lastMicPublish = now
        if (Math.abs(level - this.state.micLevel) < 0.02) return
        this.update({ micLevel: level })
      },
      onEnded: () => {
        this.pushLog('system', t('log.micEnded'))
        this.update({ micAvailable: false, micMuted: false, micLevel: 0 })
      },
    })
    this.wakeMic = new WakeWordListener({
      onChunk: (base64) => {
        this.sendWakeAudio(base64)
      },
      onCommit: () => {
        this.sendWakeCommit()
      },
      onEnded: () => {
        this.update({ wakeListening: false, wakeProblem: t('log.micEnded') })
        void this.stopWake(false).catch(() => undefined)
        this.scheduleWakeRetry()
      },
    })
    this.player = new PcmPlayer({
      onPlayingChange: () => {
        this.syncLoopbackGate()
      },
    })
  }

  /** 插件 apply 时注入兜底通道（侧栏组件还没挂载时也能收急停/胶囊动作）。 */
  configure(invoke: LiveInvoke): void {
    this.fallbackInvoke = invoke
    this.disposed = false
    void this.refreshStatus()
  }

  /** 侧栏按钮组件挂载后绑定带 SSE 事件的通道（`useHostChannel`）。 */
  bindChannel(channel: LiveHostChannelLike): void {
    if (this.liveChannel === channel) return
    this.offLive?.()
    this.liveChannel = channel
    this.transport = channel.invoke
    this.offLive = channel.onLive?.((event) => {
      this.onLiveEvent(event)
    }) ?? null
    void this.refreshStatus()
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  getState = (): LiveUiState => this.state

  private update(patch: Partial<LiveUiState>): void {
    this.state = { ...this.state, ...patch }
    this.syncLoopbackGate()
    for (const listener of [...this.listeners]) {
      try {
        listener()
      } catch {
        // 一个订阅者抛错不影响其它订阅者
      }
    }
    this.scheduleCapsule()
  }

  /** 模型说话 / 本地播放 / 本地朗读期间把 loopback 轨置 0，避免自回声被采回上行。 */
  private syncLoopbackGate(): void {
    const playerPlaying = this.player.playing === true
    const browserTts =
      typeof speechSynthesis !== 'undefined' && (speechSynthesis as { speaking?: boolean }).speaking === true
    const suppressed = shouldMuteLoopback({
      speaking: this.state.speaking,
      outputPlaying: playerPlaying,
      ttsSpeaking: this.ttsSpeaking || browserTts,
    })
    const mic = this.mic as { setSystemAudioSuppressed?: (value: boolean) => void }
    if (typeof mic.setSystemAudioSuppressed === 'function') {
      try {
        mic.setSystemAudioSuppressed(suppressed)
      } catch {
        // 麦克风已停止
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

  /** 读一次宿主状态（判断插件在不在、provider/模型与配置是否就绪）。 */
  async refreshStatus(): Promise<void> {
    if (this.disposed) return
    // 浏览器 / 手机远程壳没有原生桥，远程方法面也不含 liveStatus：后台刷新静默跳过，
    // 保持 error 为空，避免加载首帧就弹「远程壳不开放 liveStatus」。
    if (!getHostNative().available) return
    const allowed = this.liveChannel?.allowedMethods?.()
    if (allowed !== undefined && allowed !== null && !allowed.includes('liveStatus')) return
    try {
      const host = await this.call<LiveStatusView>('liveStatus', [])
      if (this.disposed) return
      const mode: LiveUiState['mode'] =
        host.planner === 'realtime' ? 'realtime' : host.planner === 'fallback' ? 'fallback' : 'none'
      const prefs = host.preferences ?? null
      const patch: Partial<LiveUiState> = {
        host,
        pluginMissing: host.pluginRunning !== true,
      }
      if (prefs !== null) {
        patch.prefs = prefs
        patch.wakeWordEnabled = prefs.wakeWordEnabled
        patch.wakeWordPhrase = prefs.wakeWordPhrase
        if (!prefs.wakeWordEnabled) patch.wakeProblem = ''
        if (this.state.phase === 'idle' || this.state.phase === 'error') {
          patch.context = prefs.context
          patch.readback = prefs.readback
          patch.systemAudio = prefs.systemAudio
        }
        const nextWakeKey = `${prefs.wakeWordAsr ?? 'auto'}\n${prefs.wakeWordPhrase ?? ''}`
        if (prefs.wakeWordEnabled !== true) {
          this.resetWakeRetryState()
          this.wakeSeenConfigKey = nextWakeKey
        } else if (nextWakeKey !== this.wakeSeenConfigKey) {
          this.wakeSeenConfigKey = nextWakeKey
          this.resetWakeRetryState()
        }
      }
      if (this.state.phase === 'idle' || this.state.phase === 'error') {
        patch.mode = mode
        patch.provider = host.provider
        patch.model = host.model
      }
      if (host.plannerHold !== undefined) patch.plannerHold = host.plannerHold === true
      if (host.wake?.permanent === true) {
        this.wakePermanent = true
        if (this.wakePermanentKey === '') this.wakePermanentKey = this.wakeConfigKeyOf()
      }
      if (
        (this.state.phase === 'idle' || this.state.phase === 'error') &&
        typeof host.wake?.problem === 'string' &&
        host.wake.problem !== '' &&
        host.wake.permanent === true
      ) {
        patch.wakeProblem = host.wake.problem
      }
      this.update(patch)
      void this.syncWake()
    } catch (error) {
      if (this.disposed) return
      // 再核一次能力面：远程壳（无原生桥或握手方法面不含 liveStatus）一律保持 error 为空，
      // 不把宿主拒绝当故障弹 toast。
      if (!getHostNative().available) return
      const allowedNow = this.liveChannel?.allowedMethods?.()
      if (allowedNow !== undefined && allowedNow !== null && !allowedNow.includes('liveStatus')) return
      this.update({ error: errorMessage(error) })
    }
  }

  /** 是否应该保持唤醒词监听（设置开启、空闲、插件运行；实时模型/凭据由宿主校验并回报问题）。 */
  private wakeWanted(): boolean {
    return (
      !this.disposed &&
      this.state.prefs?.wakeWordEnabled === true &&
      (this.state.phase === 'idle' || this.state.phase === 'error') &&
      this.state.pluginMissing !== true
    )
  }

  /** 当前设置对应的唤醒配置键（口令与识别引擎变化都要重启宿主侧的唤醒会话）。 */
  private wakeConfigKeyOf(): string {
    const prefs = this.state.prefs
    return `${prefs?.wakeWordAsr ?? 'auto'}
${prefs?.wakeWordPhrase ?? ''}`
  }

  private resetWakeRetryState(): void {
    this.wakeRetryAttempt = 0
    this.wakePermanent = false
    this.wakePermanentKey = ''
  }

  private clearWakeRetry(): void {
    if (this.wakeRetryTimer !== null) {
      window.clearTimeout(this.wakeRetryTimer)
      this.wakeRetryTimer = null
    }
  }

  /**
   * 安排一次唤醒监听重试：15→30→60→120→300 秒封顶，每次 ±20% 抖动。
   * 永久性配置 / 权限错误（`wakePermanent`）不自动重试，等设置变更或手动触发。
   */
  private scheduleWakeRetry(): void {
    if (this.disposed || this.wakePermanent || this.wakeRetryTimer !== null) return
    const delay = wakeRetryDelayMs(this.wakeRetryAttempt)
    if (this.wakeRetryAttempt < WAKE_RETRY_BASE_MS.length - 1) this.wakeRetryAttempt += 1
    this.wakeRetryTimer = window.setTimeout(() => {
      this.wakeRetryTimer = null
      void this.syncWake()
    }, delay)
  }

  /** 按当前设置与阶段 reconciled 唤醒词监听（幂等：配置没变且已在运行则不动）。 */
  private async syncWake(): Promise<void> {
    if (!this.wakeWanted()) {
      this.wakeNeedsRestart = false
      if (this.wakeMic.running || this.wakeStarting || this.state.wakeListening) {
        await this.stopWake(true).catch(() => undefined)
      }
      return
    }
    const key = this.wakeConfigKeyOf()
    if (this.wakePermanent && this.wakePermanentKey === key) return
    if (this.wakePermanent) this.resetWakeRetryState()
    if (this.wakeMic.running || this.wakeStarting) {
      if (this.wakeStarting) {
        // 正在启动时配置又变了：等这次启动收尾后立刻按新配置重启
        if (this.wakeConfigKey !== key) this.wakeNeedsRestart = true
        return
      }
      if (this.wakeConfigKey === key) return
      // 用户改了唤醒词口令或识别引擎：停掉旧监听，下面按新设置重新开始
      this.wakeRetryAttempt = 0
      await this.stopWake(false)
    }
    this.clearWakeRetry()
    const token = (this.wakeLifecycle += 1)
    this.wakeStarting = true
    this.wakeConfigKey = key
    try {
      const status = await this.call<LiveStatusView>('liveWakeStart', [])
      if (token !== this.wakeLifecycle || !this.wakeWanted()) {
        await this.call('liveWakeStop', []).catch(() => undefined)
        return
      }
      const prefs = status.preferences ?? this.state.prefs
      this.update({
        host: status,
        prefs,
        wakeWordEnabled: prefs?.wakeWordEnabled ?? this.state.wakeWordEnabled,
        wakeWordPhrase: prefs?.wakeWordPhrase ?? this.state.wakeWordPhrase,
        wakeProblem: '',
      })
      await this.wakeMic.start({ deviceLabel: prefs?.micDevice ?? '' })
      if (token !== this.wakeLifecycle || !this.wakeWanted()) {
        await this.wakeMic.stop().catch(() => undefined)
        await this.call('liveWakeStop', []).catch(() => undefined)
        return
      }
      this.wakeAudioErrorLogged = false
      this.wakeConfigKey = this.wakeConfigKeyOf()
      this.resetWakeRetryState()
      this.update({ wakeListening: true, wakeProblem: '' })
    } catch (error) {
      if (token === this.wakeLifecycle) {
        this.wakeNeedsRestart = false
        const message = errorMessage(error)
        await this.wakeMic.stop().catch(() => undefined)
        await this.call('liveWakeStop', []).catch(() => undefined)
        let permanent = this.wakePermanent
        if (!permanent) {
          try {
            const latest = await this.call<LiveStatusView>('liveStatus', [])
            permanent = latest.wake?.permanent === true
          } catch {
            // 状态查询失败按瞬时错误处理（继续退避重试）
          }
        }
        if (token === this.wakeLifecycle) {
          if (this.state.wakeProblem !== message) this.pushLog('system', t('log.wakeFailed', { message }))
          this.update({ wakeListening: false, wakeProblem: message })
          if (permanent) {
            this.wakePermanent = true
            this.wakePermanentKey = key
            this.wakeRetryAttempt = 0
            this.clearWakeRetry()
            this.pushLog('system', t('log.wakePermanent', { message }))
          } else {
            this.scheduleWakeRetry()
          }
        }
      }
    } finally {
      if (token === this.wakeLifecycle) {
        this.wakeStarting = false
        if (this.wakeNeedsRestart && this.wakeWanted() && this.state.wakeListening) {
          this.wakeNeedsRestart = false
          void this.stopWake(false)
            .then(() => this.syncWake())
            .catch(() => undefined)
        } else if (!this.wakeNeedsRestart) {
          this.wakeNeedsRestart = false
        }
      }
    }
  }

  /** 停掉唤醒词监听（麦克风 + 宿主唤醒会话）；updateState=false 用于交给随后流程接管状态。 */
  private async stopWake(updateState = true): Promise<void> {
    this.wakeLifecycle += 1
    this.wakeStarting = false
    this.wakeConfigKey = ''
    this.clearWakeRetry()
    await this.wakeMic.stop().catch(() => undefined)
    this.wakeAudioChain = Promise.resolve()
    this.wakeAudioErrorLogged = false
    try {
      await this.call('liveWakeStop', [])
    } catch {
      // 插件没开 / 通道已断开
    }
    if (updateState) {
      const patch: Partial<LiveUiState> = {}
      if (this.state.wakeListening) patch.wakeListening = false
      if (!this.wakeWanted() && this.state.wakeProblem !== '') patch.wakeProblem = ''
      if (Object.keys(patch).length > 0) this.update(patch)
    }
  }

  private sendWakeAudio(base64: string): void {
    this.wakeAudioChain = this.wakeAudioChain.then(async () => {
      try {
        await this.call('liveWakeAudio', [{ audio: base64 }])
        this.wakeAudioErrorLogged = false
      } catch (error) {
        if (!this.wakeAudioErrorLogged) {
          this.wakeAudioErrorLogged = true
          this.pushLog('system', t('log.wakeFailed', { message: errorMessage(error) }))
        }
      }
    })
  }

  private sendWakeCommit(): void {
    this.wakeAudioChain = this.wakeAudioChain.then(async () => {
      try {
        await this.call('liveWakeCommit', [])
      } catch {
        // 唤醒会话已停止时忽略
      }
    })
  }

  private handleWakeState(event: LiveRealtimeEvent): void {
    if (event.active === true) {
      if (this.state.phase === 'idle' || this.state.phase === 'error') {
        if (!this.state.wakeListening || this.state.wakeProblem !== '') {
          this.update({ wakeListening: true, wakeProblem: '' })
        }
      }
      return
    }
    if (event.active !== false) return
    const problem = (event.error ?? event.message ?? '').trim()
    const permanent = event.permanent === true
    if (permanent) {
      this.wakePermanent = true
      this.wakePermanentKey = this.wakeConfigKey || this.wakeConfigKeyOf()
      this.wakeRetryAttempt = 0
      this.clearWakeRetry()
    }
    this.update({
      wakeListening: false,
      ...(problem === '' ? {} : { wakeProblem: problem }),
    })
    void this.stopWake(true).catch(() => undefined)
    if (this.state.wakeWordEnabled && !permanent && !this.state.wakePending) this.scheduleWakeRetry()
  }

  private cancelWakeConfirm(logText = ''): boolean {
    const had = this.state.wakePending || this.wakeConfirmTimer !== null
    this.wakeConfirmSeq += 1
    if (this.wakeConfirmTimer !== null) {
      window.clearTimeout(this.wakeConfirmTimer)
      this.wakeConfirmTimer = null
    }
    if (this.state.wakePending) this.update({ wakePending: false })
    if (had && logText !== '') this.pushLog('system', logText)
    if (had) void this.showBanner('', 'info', 0)
    return had
  }

  /** 取消唤醒词命中后的倒计时（侧栏入口点击 / 急停按钮）。 */
  cancelWakeStart(): void {
    const had = this.cancelWakeConfirm(t('log.wakeCancelled'))
    if (had) void this.syncWake()
  }

  /** 手动重试唤醒监听（清掉永久错误封禁并立即尝试一次）。 */
  retryWake(): void {
    if (this.disposed) return
    if (this.state.phase !== 'idle' && this.state.phase !== 'error') return
    this.resetWakeRetryState()
    this.wakeSeenConfigKey = this.wakeConfigKeyOf()
    void this.syncWake()
  }

  private async handleWakeDetected(phrase: string): Promise<void> {
    if (this.state.phase !== 'idle' && this.state.phase !== 'error') return
    if (this.state.wakePending || this.wakeConfirmTimer !== null) return
    const now = Date.now()
    if (now - this.lastWakeDetectedAt < WAKE_COOLDOWN_MS) return
    this.lastWakeDetectedAt = now
    const resolved = phrase.trim() || this.state.wakeWordPhrase
    await this.stopWake(false)
    if (this.disposed || (this.state.phase !== 'idle' && this.state.phase !== 'error')) return
    const token = (this.wakeConfirmSeq += 1)
    this.update({ wakePending: true })
    this.pushLog('system', t('log.wakePending', { phrase: resolved.slice(0, 60), seconds: String(WAKE_CONFIRM_MS / 1000) }))
    void this.showBanner(t('banner.wakeConfirm', { phrase: resolved.slice(0, 60) }), 'warn', WAKE_CONFIRM_MS)
    this.wakeConfirmTimer = window.setTimeout(() => {
      this.wakeConfirmTimer = null
      if (token !== this.wakeConfirmSeq || this.disposed) return
      if (this.state.phase !== 'idle' && this.state.phase !== 'error') return
      this.update({ wakePending: false })
      void this.start().then(() => {
        if (this.state.phase === 'active') {
          this.pushLog('system', t('log.wakeTriggered', { phrase: resolved.slice(0, 60) }))
        }
      })
    }, WAKE_CONFIRM_MS)
  }

  /** 切换模式后重新读取一次宿主状态（设置保存后壳会刷新快照，这里按需调用）。 */
  async reloadConfig(): Promise<void> {
    await this.refreshStatus()
  }

  /** 开始一场实时/回退会话。 */
  async start(): Promise<void> {
    if (this.state.phase !== 'idle' && this.state.phase !== 'error') return
    this.cancelWakeConfirm()
    const token = (this.lifecycle += 1)
    const native = getHostNative()
    if (!native.available) {
      this.update({ error: t('error.nativeMissing') })
      return
    }
    this.lastAnnotations = []
    this.captureFailures = 0
    this.imageErrorLogged = false
    this.resetAudioQueue()
    this.capsuleErrorLogged = false
    this.update({
      phase: 'starting',
      error: '',
      pending: null,
      pendingActions: [],
      busy: false,
      log: [],
      reply: '',
      micLevel: 0,
      speaking: false,
      micMuted: false,
      micAvailable: false,
      overlayOn: true,
      plannerHold: false,
      inputValue: '',
      listening: false,
      acting: false,
      wakeListening: false,
      wakePending: false,
      audioDropped: 0,
    })
    const alive = (): boolean => this.lifecycle === token && !this.disposed
    await this.stopWake(false)
    if (!alive()) return
    try {
      const status = await this.call<LiveStatusView>('liveStatus', [])
      if (!alive()) return
      if (status.pluginRunning !== true) throw new Error(t('error.pluginMissing'))
      if (!status.configured) throw new Error(t('status.unconfigured', { problem: status.problem ?? '?' }))
      const mode: LiveUiState['mode'] = status.planner === 'realtime' ? 'realtime' : status.planner === 'fallback' ? 'fallback' : 'none'
      if (mode === 'none') throw new Error(t('status.unconfigured', { problem: status.problem ?? '?' }))
      const prefs = status.preferences ?? null
      const display = await native.invoke<LiveDisplayInfo>('liveDisplayInfo', [])
      if (!alive()) return
      this.display = display
      const captureAll = prefs?.captureDisplay === 'all' && display.displays.length > 1
      this.captureMode = captureAll ? 'all' : 'primary'
      this.update({
        display,
        host: status,
        mode,
        provider: status.provider,
        model: status.model,
        prefs,
        context: prefs?.context ?? '',
        readback: prefs?.readback ?? false,
        systemAudio: prefs?.systemAudio ?? false,
        wakeWordEnabled: prefs?.wakeWordEnabled ?? this.state.wakeWordEnabled,
        wakeWordPhrase: prefs?.wakeWordPhrase ?? this.state.wakeWordPhrase,
      })
      const overlayState = await native.invoke<LiveOverlayWindowState>('liveOverlay', ['show'])
      if (!alive()) return
      await native.invoke('liveCapsule', ['show'])
      if (!alive()) return
      if (
        overlayState !== null &&
        typeof overlayState === 'object' &&
        (overlayState.stopShortcutRegistered === false || overlayState.stopShortcut === '')
      ) {
        this.pushLog(
          'system',
          t('log.stopShortcutUnavailable', { detail: overlayState.stopShortcutError ?? '' }),
        )
      }
      await this.call<LiveStatusView>('liveStart', [])
      if (!alive()) return
      const captureOptions = {
        fps: prefs?.captureFps ?? 15,
        systemAudio: mode === 'realtime' && prefs?.systemAudio === true,
        layout: captureAll
          ? {
              displays: orderedDisplays(display).map((item) => ({ bounds: item.bounds })),
              virtualBounds: display.virtualBounds,
            }
          : null,
      }
      try {
        await withTimeout(this.capture.start(captureOptions), 12_000, t('error.captureTimeout'))
      } catch (error) {
        throw new Error(t('error.capture', { message: errorMessage(error) }))
      }
      if (!alive()) return
      if (mode === 'realtime') {
        if (prefs !== null && prefs.micEnabled === false) {
          this.pushLog('system', t('log.micDisabled'))
          this.update({ micAvailable: false, micMuted: true })
        } else {
          try {
            await withTimeout(
              this.mic.start({
                deviceLabel: prefs?.micDevice ?? '',
                systemStream: captureOptions.systemAudio ? this.capture.audioStream : null,
              }),
              8_000,
              t('error.micTimeout'),
            )
            if (!alive()) return
            this.update({ micAvailable: true, micMuted: false })
            if (captureOptions.systemAudio) {
              this.pushLog('system', this.mic.systemAudioActive ? t('log.systemAudioOn') : t('log.systemAudioUnavailable'))
            }
          } catch (error) {
            // 超时/失败必须让挂起中的 start 失效，否则麦克风稍后才打开并继续上行音频
            await this.mic.stop().catch(() => undefined)
            if (!alive()) return
            this.pushLog('system', t('log.micUnavailable', { message: errorMessage(error) }))
            this.update({ micAvailable: false, micMuted: true })
          }
        }
        if (!alive()) return
        this.update({ phase: 'active', capture: this.capture.stats })
        this.syncLoopbackGate()
        this.pushLog('system', t('log.realtimeStarted', { model: status.model }))
        void this.call<LiveStatusView>('liveRealtimeStart', [
          { provider: status.provider, model: status.model },
        ]).catch((error: unknown) => {
          if (!alive()) return
          const message = errorMessage(error)
          this.pushLog('blocked', t('error.generic', { message }))
          this.update({ error: message })
          void this.stop(true)
        })
        // 图片帧按 1fps 持续送（哪怕麦克风不可用，文字会话也能看屏）
        this.startImageLoop(token)
      } else {
        this.update({ phase: 'active', capture: this.capture.stats })
        this.pushLog('system', t('log.started'))
      }
      this.scheduleCapsule()
    } catch (error) {
      if (!alive()) return
      await this.capture.stop().catch(() => undefined)
      await this.mic.stop().catch(() => undefined)
      this.clearImageLoop()
      await native.invoke('liveOverlay', ['hide']).catch(() => undefined)
      await native.invoke('liveCapsule', ['hide']).catch(() => undefined)
      await this.call<LiveStatusView>('liveRealtimeStop', []).catch(() => undefined)
      await this.call<LiveStatusView>('liveStop', []).catch(() => undefined)
      this.update({ phase: 'idle', error: errorMessage(error), capture: this.capture.stats })
      void this.syncWake()
    }
  }

  private startImageLoop(token: number): void {
    this.clearImageLoop()
    const tick = (): void => {
      if (this.lifecycle !== token || this.disposed) return
      void this.sendImageFrame()
    }
    tick()
    this.imageTimer = window.setInterval(tick, 1000)
  }

  private clearImageLoop(): void {
    if (this.imageTimer !== null) {
      window.clearInterval(this.imageTimer)
      this.imageTimer = null
    }
    this.imageInFlight = false
  }

  private async sendImageFrame(): Promise<void> {
    if (this.imageInFlight || this.state.phase !== 'active' || this.state.mode !== 'realtime') return
    const display = this.display
    if (display === null) return
    const token = this.lifecycle
    this.imageInFlight = true
    try {
      const screen = captureScreenRect(display, this.captureMode)
      let payload: {
        image: string
        screen: LiveRect
        frame: { epoch: number; revision: number; capturedAt: number }
      } | null = null
      let lastBytes = 0
      for (const attempt of REALTIME_IMAGE_ATTEMPTS) {
        if (this.lifecycle !== token || this.state.phase !== 'active' || this.state.mode !== 'realtime') return
        const frame = await this.capture.grabJpeg(attempt.maxEdge, attempt.quality)
        if (this.lifecycle !== token || this.state.phase !== 'active' || this.state.mode !== 'realtime') return
        const image = await blobToBase64(frame.blob)
        if (this.lifecycle !== token || this.state.phase !== 'active' || this.state.mode !== 'realtime') return
        lastBytes = realtimeImagePayloadBytes(image, screen, frame.frame)
        if (realtimeImageFitsHostLimit(image, screen, frame.frame)) {
          payload = { image, screen, frame: frame.frame }
          break
        }
      }
      if (payload === null) {
        // 各档都超过宿主 250KiB 上限：别把注定被拒的帧送出去，也不计入「连续失败」
        if (!this.imageErrorLogged) {
          this.imageErrorLogged = true
          this.pushLog('system', t('log.imageTooLarge', { bytes: String(lastBytes) }))
        }
        return
      }
      await this.call('liveRealtimeImage', [payload])
      if (this.lifecycle !== token) return
      this.imageErrorLogged = false
      this.captureFailures = 0
    } catch (error) {
      if (this.lifecycle !== token || this.disposed || this.state.phase !== 'active') return
      this.captureFailures += 1
      if (!this.imageErrorLogged) {
        this.imageErrorLogged = true
        this.pushLog('system', t('log.imageError', { message: errorMessage(error) }))
      }
      // 连续 3 次抓帧/发送失败：按采集故障自动收尾，避免一直空转
      if (this.captureFailures >= 3) {
        this.pushLog('blocked', t('log.captureFailed'))
        void this.stop(true)
      }
    } finally {
      if (this.lifecycle === token) this.imageInFlight = false
    }
  }

  /** 清空上行音频队列并让在途循环失效（停止/新会话时调用）。 */
  private resetAudioQueue(): void {
    this.audioQueue = []
    this.audioGeneration += 1
    this.audioPumping = false
    this.audioErrorLogged = false
    this.lastAudioDropLogAt = 0
  }

  private recordAudioDropped(): void {
    const count = this.state.audioDropped + 1
    this.update({ audioDropped: count })
    const now = Date.now()
    if (this.lastAudioDropLogAt !== 0 && now - this.lastAudioDropLogAt < 5000) return
    this.lastAudioDropLogAt = now
    this.pushLog(
      'system',
      t('log.audioDropped', { count: String(count), limit: String(MAX_AUDIO_QUEUE_CHUNKS) }),
    )
  }

  private sendAudioChunk(base64: string): void {
    if (this.disposed || this.state.phase !== 'active' || this.state.mode !== 'realtime') return
    if (this.state.micMuted || this.state.micAvailable !== true) return
    // 有界队列：最多 10 块（含在途 1 块）；满了丢最旧，保留最新语音
    const pending = this.audioQueue.length + (this.audioPumping ? 1 : 0)
    if (pending >= MAX_AUDIO_QUEUE_CHUNKS) {
      if (this.audioQueue.length > 0) this.audioQueue.shift()
      this.recordAudioDropped()
    }
    this.audioQueue.push(base64)
    this.startAudioPump()
  }

  private startAudioPump(): void {
    if (this.audioPumping || this.disposed) return
    if (this.audioQueue.length === 0) return
    if (this.state.phase !== 'active' || this.state.mode !== 'realtime') return
    const generation = this.audioGeneration
    this.audioPumping = true
    void this.drainAudioQueue(generation)
  }

  private async drainAudioQueue(generation: number): Promise<void> {
    while (this.audioQueue.length > 0) {
      if (this.disposed || generation !== this.audioGeneration) return
      if (this.state.phase !== 'active' || this.state.mode !== 'realtime') break
      const audio = this.audioQueue.shift()
      if (audio === undefined) break
      try {
        await this.call('liveRealtimeAudio', [{ audio }])
        if (generation === this.audioGeneration) this.audioErrorLogged = false
      } catch (error) {
        if (
          generation === this.audioGeneration &&
          !this.disposed &&
          this.state.phase === 'active' &&
          this.state.mode === 'realtime' &&
          !this.audioErrorLogged
        ) {
          this.audioErrorLogged = true
          this.pushLog('system', t('log.audioError', { message: errorMessage(error) }))
        }
      }
    }
    if (generation !== this.audioGeneration) return
    this.audioPumping = false
    if (
      !this.disposed &&
      this.state.phase === 'active' &&
      this.state.mode === 'realtime' &&
      this.audioQueue.length > 0
    ) {
      this.startAudioPump()
    }
  }

  /** 宿主推来的统一实时事件（SSE `event: live`）。 */
  onLiveEvent(event: LiveRealtimeEvent): void {
    if (this.disposed) return
    switch (event.type) {
      case 'ready': {
        if (this.state.phase === 'starting') this.update({ phase: 'active' })
        if (this.state.acting) this.update({ acting: false })
        const host = this.state.host
        if (host !== null) {
          this.update({
            host: {
              ...host,
              realtime: {
                active: true,
                provider: host.realtime?.provider ?? host.provider,
                model: host.realtime?.model || this.state.model,
                state: 'ready',
              },
            },
          })
        }
        this.pushLog('system', t('log.realtimeReady', { model: this.state.model || this.state.provider }))
        break
      }
      case 'info': {
        if (typeof event.message === 'string' && event.message !== '') this.pushLog('system', event.message)
        break
      }
      case 'closed': {
        const host = this.state.host
        if (host !== null && host.realtime !== undefined) {
          this.update({
            host: { ...host, realtime: { ...host.realtime, state: 'closed', active: false } },
            listening: false,
            acting: false,
          })
        } else if (this.state.listening || this.state.acting) {
          this.update({ listening: false, acting: false })
        }
        if (this.state.phase === 'stopping' || this.state.phase === 'idle') break
        const message = typeof event.message === 'string' && event.message !== '' ? event.message : t('log.closed')
        this.pushLog('system', t('log.realtimeClosed', { message }))
        void this.stop(true)
        break
      }
      case 'error': {
        // 握手期间停止后迟到的 error 不能把已停会话再设成 error / 弹 toast
        if (this.state.phase === 'stopping' || this.state.phase === 'idle') break
        const message = event.error ?? event.message ?? t('error.generic', { message: '?' })
        const host = this.state.host
        if (host !== null && host.realtime !== undefined) {
          this.update({
            host: { ...host, realtime: { ...host.realtime, state: 'error', problem: message } },
            listening: false,
            acting: false,
          })
        }
        this.pushLog('blocked', message)
        this.update({ error: message })
        break
      }
      case 'speech-started': {
        this.player.clear()
        this.stopSpeaking()
        this.update({ listening: true, acting: false, ...(this.state.speaking ? { speaking: false } : {}) })
        break
      }
      case 'speech-stopped': {
        if (this.state.listening) this.update({ listening: false })
        break
      }
      case 'user-transcript': {
        if (!event.final) {
          this.partialUser += event.delta ?? ''
          break
        }
        const finalText = (event.text ?? this.partialUser).trim()
        this.partialUser = ''
        if (this.state.listening) this.update({ listening: false })
        if (finalText === '') break
        if (finalText === this.lastUserEcho) {
          this.lastUserEcho = ''
          break
        }
        this.pushLog('user', finalText)
        break
      }
      case 'assistant-delta': {
        this.partialAssistant += event.delta ?? ''
        this.update({
          reply: this.partialAssistant.slice(0, 2000),
          ...(this.state.acting ? { acting: false } : {}),
        })
        break
      }
      case 'assistant-done': {
        const finalText = (event.text ?? this.partialAssistant).trim()
        this.partialAssistant = ''
        if (this.state.acting) this.update({ acting: false })
        if (finalText !== '') {
          this.update({ reply: finalText.slice(0, 2000) })
          this.pushLog('assistant', finalText)
          this.speak(finalText)
        }
        break
      }
      case 'tool-call': {
        if (!this.state.acting) this.update({ acting: true })
        break
      }
      case 'annotations-preview': {
        this.lastAnnotations = event.annotations ?? []
        void this.drawAnnotations(this.lastAnnotations)
        if (this.state.acting) this.update({ acting: false })
        break
      }
      case 'audio-delta': {
        if (typeof event.audio === 'string' && event.audio !== '') {
          this.player.play(event.audio, event.sampleRate ?? 24000)
          if (!this.state.speaking) this.update({ speaking: true })
        }
        break
      }
      case 'audio-done': {
        if (this.state.speaking) this.update({ speaking: false })
        break
      }
      case 'audio-clear': {
        this.player.clear()
        this.stopSpeaking()
        if (this.state.speaking) this.update({ speaking: false })
        break
      }
      case 'annotations': {
        this.lastAnnotations = event.annotations ?? []
        void this.drawAnnotations(this.lastAnnotations)
        if (this.state.acting) this.update({ acting: false })
        if (typeof event.text === 'string' && event.text.trim() !== '') {
          const text = event.text.trim()
          this.update({ reply: text.slice(0, 2000) })
          const last = this.state.log[this.state.log.length - 1]
          if (last === undefined || last.role !== 'assistant' || last.text !== text) {
            this.pushLog('assistant', text)
          }
        }
        break
      }
      case 'annotations-clear': {
        this.lastAnnotations = []
        void this.drawAnnotations([])
        this.pushLog('system', t('log.cleared'))
        break
      }
      case 'label-updated': {
        const text = (event.text ?? event.message ?? '').trim()
        if (text !== '') {
          this.pushLog('system', t('log.label', { text: text.slice(0, 200) }))
          void this.showBanner(text, 'info', 5000)
        }
        break
      }
      case 'safety': {
        const text = (event.message ?? event.text ?? '').trim()
        if (text !== '') {
          this.pushLog('system', t('log.safety', { text: text.slice(0, 200) }))
          void this.showBanner(text, 'warn', 5000)
        }
        break
      }
      case 'submit-text': {
        const text = (event.text ?? '').trim()
        if (text !== '') this.update({ inputValue: text.slice(0, 2000) })
        break
      }
      case 'mic-level': {
        if (typeof event.level === 'number' && Number.isFinite(event.level)) {
          const level = Math.min(1, Math.max(0, event.level))
          if (Math.abs(level - this.state.micLevel) >= 0.02) this.update({ micLevel: level })
        }
        break
      }
      case 'planner-setting': {
        const hold = event.hold === true
        const changed = hold !== this.state.plannerHold
        const directive = (event.text ?? '').trim()
        this.update({ plannerHold: hold })
        if (changed || directive === '') {
          this.pushLog('system', hold ? t('log.plannerHold') : t('log.plannerResume'))
        }
        if (directive !== '') {
          this.pushLog('system', t('log.directive', { text: directive }))
        }
        if (hold) void this.showBanner(t('banner.hold'), 'warn', 0)
        else if (directive !== '') void this.showBanner(t('banner.directive', { text: directive }), 'info', 5000)
        else void this.showBanner('', 'info', 0)
        break
      }
      case 'log': {
        if (typeof event.message === 'string' && event.message !== '') {
          this.pushLog('system', event.message.slice(0, 1000))
        }
        break
      }
      case 'pending-confirm': {
        if (event.pendingConfirm !== undefined && event.pendingConfirm !== null) {
          this.setPending(event.pendingConfirm)
          this.pushLog('system', t('log.pending', { reason: event.pendingConfirm.reason }))
          this.update({ capsuleExpanded: true, acting: false })
        } else {
          this.clearPending()
        }
        break
      }
      case 'voice-activity': {
        const active = event.active === true
        if (event.source === 'assistant') {
          if (active && !this.state.speaking) this.update({ speaking: true })
          else if (!active && this.state.speaking) this.update({ speaking: false })
        } else if (event.source === 'user') {
          if (active && !this.state.listening) this.update({ listening: true })
          else if (!active && this.state.listening) this.update({ listening: false })
        }
        break
      }
      case 'preferences': {
        void this.refreshStatus()
        break
      }
      case 'wake-state': {
        this.handleWakeState(event)
        break
      }
      case 'wake-detected': {
        void this.handleWakeDetected(event.text ?? '')
        break
      }
      case 'usage':
      default:
        break
    }
  }

  private setPending(pending: LivePendingConfirm): void {
    const actions = pending.actions.map((action) => describeLiveAction(action, t))
    this.update({ pending, pendingActions: actions })
    const ttlMs = Math.max(1000, Math.min(300_000, pending.expiresAt - Date.now()))
    void this.showBanner(t('banner.confirm', { reason: pending.reason }), 'warn', ttlMs)
  }

  private clearPending(): void {
    const had = this.state.pending !== null || this.state.pendingActions.length > 0
    if (had) {
      this.update({ pending: null, pendingActions: [] })
      void this.showBanner('', 'info', 0)
    }
  }

  /** 在叠加层顶部显示/清除横幅（文本为空即清除）。 */
  private async showBanner(text: string, tone: 'info' | 'warn' | 'error', ttlMs: number): Promise<void> {
    const native = getHostNative()
    if (!native.available) return
    try {
      await native.invoke('liveOverlay', ['banner', { text: text.slice(0, 500), tone, ttlMs }])
    } catch {
      // 叠加层未显示时忽略
    }
  }

  /** 停止本地 TTS 朗读（用户打断 / audio_clear / 停止）。 */
  private stopSpeaking(): void {
    if (this.ttsTimer !== null) {
      window.clearTimeout(this.ttsTimer)
      this.ttsTimer = null
    }
    const wasSpeaking = this.ttsSpeaking
    this.ttsSpeaking = false
    try {
      if (typeof speechSynthesis !== 'undefined') speechSynthesis.cancel()
    } catch {
      // 环境不支持语音合成时忽略
    }
    if (wasSpeaking) this.syncLoopbackGate()
  }

  /** 本地 TTS 回读（设置 readback 打开时朗读模型最终回复）。 */
  private speak(text: string): void {
    if (this.state.readback !== true) return
    const clean = text.trim().slice(0, 400)
    if (clean === '') return
    try {
      if (typeof speechSynthesis === 'undefined' || typeof SpeechSynthesisUtterance === 'undefined') return
      speechSynthesis.cancel()
      const utterance = new SpeechSynthesisUtterance(clean)
      let english = false
      try {
        english = uiLanguage() === 'en'
      } catch {
        english = typeof navigator !== 'undefined' && /^en/i.test(navigator.language)
      }
      utterance.lang = english ? 'en-US' : 'zh-CN'
      utterance.rate = 1.05
      const finish = (): void => {
        if (!this.ttsSpeaking) return
        this.ttsSpeaking = false
        if (this.ttsTimer !== null) {
          window.clearTimeout(this.ttsTimer)
          this.ttsTimer = null
        }
        this.syncLoopbackGate()
      }
      utterance.onend = finish
      utterance.onerror = finish
      if (this.ttsTimer !== null) window.clearTimeout(this.ttsTimer)
      // 兜底：某些平台不触发 onend，按字数估一个上限
      const estimateMs = Math.min(60_000, Math.max(1_500, clean.length * 240))
      this.ttsTimer = window.setTimeout(() => {
        this.ttsTimer = null
        finish()
      }, estimateMs)
      this.ttsSpeaking = true
      speechSynthesis.speak(utterance)
      this.syncLoopbackGate()
    } catch {
      this.ttsSpeaking = false
      this.syncLoopbackGate()
    }
  }

  /** 保存/更新会话上下文（宿主写设置并同步实时模型）。 */
  private async saveContext(text: string): Promise<void> {
    this.update({ error: '' })
    try {
      const status = await this.call<LiveStatusView>('liveSetContext', [{ text }])
      const prefs = status.preferences ?? this.state.prefs
      this.update({
        host: status,
        prefs,
        context: prefs?.context ?? text.trim().slice(0, 8000),
        readback: prefs?.readback ?? this.state.readback,
        wakeWordEnabled: prefs?.wakeWordEnabled ?? this.state.wakeWordEnabled,
        wakeWordPhrase: prefs?.wakeWordPhrase ?? this.state.wakeWordPhrase,
      })
      this.pushLog('system', t('log.contextSaved'))
    } catch (error) {
      const message = errorMessage(error)
      this.pushLog('blocked', t('error.generic', { message }))
      this.update({ error: message })
    }
  }

  /** 停止会话：停采集/音频/定时器 → 收叠加层/胶囊 → 宿主收尾。 */
  async stop(silent = false): Promise<void> {
    if (this.state.phase === 'stopping') return
    const cancelledPendingWake = this.cancelWakeConfirm(t('log.wakeCancelled'))
    this.lifecycle += 1
    this.resetAudioQueue()
    const wasActive =
      this.state.phase === 'active' ||
      this.state.phase === 'starting' ||
      this.capture.stats.active ||
      this.mic.running
    if (!wasActive && this.state.phase === 'idle') {
      const native = getHostNative()
      if (native.available) {
        await native.invoke('liveOverlay', ['hide']).catch(() => undefined)
        await native.invoke('liveCapsule', ['hide']).catch(() => undefined)
      }
      if (cancelledPendingWake) void this.syncWake()
      return
    }
    this.update({ phase: 'stopping', busy: false, pending: null, pendingActions: [], speaking: false, listening: false, acting: false })
    this.clearImageLoop()
    this.stopSpeaking()
    this.player.clear()
    this.captureFailures = 0
    await this.mic.stop().catch(() => undefined)
    await this.capture.stop().catch(() => undefined)
    const native = getHostNative()
    if (native.available) {
      await native.invoke('liveOverlay', ['hide']).catch(() => undefined)
      await native.invoke('liveCapsule', ['hide']).catch(() => undefined)
    }
    let host = this.state.host
    try {
      host = await this.call<LiveStatusView>('liveRealtimeStop', [])
    } catch {
      // 实时会话可能未开
    }
    try {
      host = await this.call<LiveStatusView>('liveStop', [])
    } catch {
      // 插件可能已停用 / 通道已断开：状态照常回到 idle
    }
    this.partialUser = ''
    this.partialAssistant = ''
    this.lastUserEcho = ''
    this.captureMode = 'primary'
    this.update({
      phase: 'idle',
      host: host ?? null,
      pending: null,
      pendingActions: [],
      busy: false,
      capture: this.capture.stats,
      micAvailable: false,
      micMuted: false,
      micLevel: 0,
      speaking: false,
      capsuleExpanded: false,
      plannerHold: false,
      inputValue: '',
      listening: false,
      acting: false,
      wakePending: false,
      audioDropped: 0,
    })
    if (!silent) this.pushLog('system', t('log.stopped'))
    void this.syncWake()
  }

  /** 胶囊输入 / 「看一眼」 / 文本指令。 */
  async send(text: string, observe = false): Promise<void> {
    if (this.state.phase !== 'active') {
      this.update({ error: t('error.notActive') })
      return
    }
    const instruction = text.trim()
    if (!observe && instruction === '') return
    const token = this.lifecycle
    const alive = (): boolean => this.lifecycle === token && !this.disposed && this.state.phase === 'active'
    if (this.state.mode === 'realtime') {
      const message = observe ? t('observe.prompt') : instruction
      this.pushLog('user', observe ? t('log.observe') : instruction)
      this.lastUserEcho = message
      this.update({ error: '' })
      try {
        await this.call('liveRealtimeText', [{ text: message }])
      } catch (error) {
        if (!alive()) return
        const msg = errorMessage(error)
        this.pushLog('blocked', t('error.generic', { message: msg }))
        this.update({ error: msg })
      }
      return
    }
    if (this.state.busy) return
    this.update({ busy: true, error: '' })
    this.pushLog('user', observe ? t('log.observe') : instruction)
    try {
      const frame = await this.capture.grabJpeg()
      if (!alive()) return
      const frameRef = await uploadFrame(frame.blob)
      if (!alive()) return
      const native = getHostNative()
      let display = this.display
      if (display === null && native.available) {
        display = await native.invoke<LiveDisplayInfo>('liveDisplayInfo', [])
        if (!alive()) return
        this.display = display
        this.update({ display })
      }
      if (!alive()) return
      if (display === null) throw new Error(t('error.noBridge'))
      const result = await this.call<LiveStepResult>(
        'liveStep',
        [{ instruction, frameRef, observe, screen: captureScreenRect(display, this.captureMode) }],
        90_000,
      )
      if (!alive()) return
      await this.applyResult(result)
    } catch (error) {
      if (!alive()) return
      const message = errorMessage(error)
      this.pushLog('system', t('error.generic', { message }))
      this.update({ error: message })
    } finally {
      if (alive()) {
        this.update({ busy: false, capture: this.capture.stats })
        void this.refreshStatus()
      }
    }
  }

  /** 确认 / 拒绝挂起的敏感动作（回退与实时共用）。 */
  async confirm(approve: boolean): Promise<void> {
    const pending = this.state.pending
    if (pending === null || this.state.busy || this.state.phase !== 'active') return
    const token = this.lifecycle
    const alive = (): boolean => this.lifecycle === token && !this.disposed && this.state.phase === 'active'
    this.update({ busy: true, error: '' })
    try {
      const result = await this.call<LiveStepResult>(
        'liveConfirm',
        [{ token: pending.token, approve }],
        90_000,
      )
      if (!alive()) return
      if (result.ok === false) {
        this.pushLog('blocked', result.message)
      } else {
        if (result.message !== '') this.pushLog(approve ? 'action' : 'system', result.message)
        for (const action of result.executed ?? []) this.pushLog('action', describeLiveAction(action, t))
        if (result.blocked !== undefined && result.blocked !== '') this.pushLog('blocked', result.blocked)
      }
      this.update({ pending: null, pendingActions: [], reply: result.message || this.state.reply })
      void this.showBanner('', 'info', 0)
      this.lastAnnotations = result.annotations ?? []
      await this.drawAnnotations(this.lastAnnotations)
    } catch (error) {
      if (!alive()) return
      const message = errorMessage(error)
      this.pushLog('system', t('error.generic', { message }))
      this.update({ pending: null, pendingActions: [], error: message })
      void this.showBanner('', 'info', 0)
    } finally {
      if (alive()) {
        this.update({ busy: false, capture: this.capture.stats })
        void this.refreshStatus()
      }
    }
  }

  private async applyResult(result: LiveStepResult): Promise<void> {
    if (result.ok === false) {
      if (result.message !== '') this.pushLog('blocked', result.message)
      this.clearPending()
      this.lastAnnotations = result.annotations ?? []
      await this.drawAnnotations(this.lastAnnotations)
      return
    }
    if (result.message !== '') {
      this.update({ reply: result.message.slice(0, 2000) })
      this.pushLog('assistant', result.message)
    }
    for (const action of result.executed ?? []) this.pushLog('action', describeLiveAction(action, t))
    if (result.blocked !== undefined && result.blocked !== '') this.pushLog('blocked', result.blocked)
    if (result.pendingConfirm !== null && result.pendingConfirm !== undefined) {
      this.setPending(result.pendingConfirm)
      this.pushLog('system', t('log.pending', { reason: result.pendingConfirm.reason }))
      this.update({ capsuleExpanded: true })
    } else {
      this.clearPending()
    }
    this.lastAnnotations = result.annotations ?? []
    await this.drawAnnotations(this.lastAnnotations)
  }

  private async drawAnnotations(annotations: LiveAnnotation[]): Promise<void> {
    const native = getHostNative()
    if (!native.available || this.display === null) return
    try {
      // 用 draw(ops) 而不是 clear：清空标注时不影响叠加层顶部横幅
      if (!this.state.overlayOn || annotations.length === 0) {
        await native.invoke('liveOverlay', ['draw', { ops: [] }])
        return
      }
      const ops = toOverlayOps(annotations, this.display, { capture: this.captureMode })
      await native.invoke('liveOverlay', ['draw', { ops }])
    } catch (error) {
      this.update({ error: errorMessage(error) })
    }
  }

  /** 切换 Planner Hold（开启后宿主暂停执行模型的新动作）。 */
  private async setPlannerHold(hold: boolean): Promise<void> {
    this.update({ error: '' })
    try {
      const status = await this.call<LiveStatusView>('liveSetPlannerHold', [{ hold }])
      const next = status.plannerHold === true
      this.update({ host: status, plannerHold: next })
      if (next) void this.showBanner(t('banner.hold'), 'warn', 0)
      else void this.showBanner('', 'info', 0)
    } catch (error) {
      const message = errorMessage(error)
      this.pushLog('blocked', t('error.generic', { message }))
      this.update({ error: message })
    }
  }

  /** 切换运行偏好并写回设置；失败如实提示。 */
  private async setPreference(key: 'systemAudio' | 'readback', value: boolean): Promise<boolean> {
    try {
      const status = await this.call<LiveStatusView>('liveSetPreference', [{ key, value }])
      const prefs = status.preferences ?? this.state.prefs
      this.update({
        host: status,
        prefs,
        ...(key === 'systemAudio' ? { systemAudio: value } : { readback: value }),
      })
      return true
    } catch (error) {
      const message = errorMessage(error)
      this.pushLog('blocked', t('error.generic', { message }))
      this.update({ error: message })
      return false
    }
  }

  private async toggleReadback(): Promise<void> {
    const target = !this.state.readback
    if (!(await this.setPreference('readback', target))) return
    if (!target) this.stopSpeaking()
    this.pushLog('system', target ? t('log.readbackOn') : t('log.readbackOff'))
  }

  private captureStartOptions(systemAudio: boolean): CaptureStartOptions {
    const prefs = this.state.prefs
    const display = this.display
    return {
      fps: prefs?.captureFps ?? 15,
      systemAudio,
      layout:
        this.captureMode === 'all' && display !== null
          ? {
              displays: orderedDisplays(display).map((item) => ({ bounds: item.bounds })),
              virtualBounds: display.virtualBounds,
            }
          : null,
    }
  }

  /** 运行中切换系统音频：重开采集与麦克风混音管线，保持会话不中断。 */
  private async toggleSystemAudio(): Promise<void> {
    if (this.systemAudioRestarting || this.disposed) return
    this.systemAudioRestarting = true
    try {
      const token = this.lifecycle
      const target = !this.state.systemAudio
      const saved = await this.setPreference('systemAudio', target)
      if (!saved) return
      if (this.lifecycle !== token || this.disposed) return
      if (this.state.phase !== 'active' || this.state.mode !== 'realtime') {
        this.pushLog('system', target ? t('log.systemAudioOn') : t('log.systemAudioOff'))
        return
      }
      const alive = (): boolean => this.lifecycle === token && !this.disposed && this.state.phase === 'active'
      const prefs = this.state.prefs
      this.pushLog('system', t('log.systemAudioRestarting'))
      this.clearImageLoop()
      try {
        await this.mic.stop().catch(() => undefined)
        await this.capture.stop().catch(() => undefined)
        if (!alive()) return
        // 多屏采集按请求序号轮转屏幕；每次重新开始采集前归零，避免上一轮序号残留导致错位
        const native = getHostNative()
        if (native.available) await native.invoke('liveDisplayInfo', []).catch(() => undefined)
        if (!alive()) return
        await withTimeout(this.capture.start(this.captureStartOptions(target)), 12_000, t('error.captureTimeout'))
        if (!alive()) return
        if (prefs?.micEnabled === false) {
          this.update({ micAvailable: false, micMuted: true })
        } else {
          try {
            await withTimeout(
              this.mic.start({
                deviceLabel: prefs?.micDevice ?? '',
                systemStream: target ? this.capture.audioStream : null,
              }),
              8_000,
              t('error.micTimeout'),
            )
            if (!alive()) return
            this.update({ micAvailable: true, micMuted: false })
            if (target) {
              this.pushLog(
                'system',
                this.mic.systemAudioActive ? t('log.systemAudioOn') : t('log.systemAudioUnavailable'),
              )
            } else {
              this.pushLog('system', t('log.systemAudioOff'))
            }
          } catch (error) {
            await this.mic.stop().catch(() => undefined)
            if (!alive()) return
            this.pushLog('system', t('log.micUnavailable', { message: errorMessage(error) }))
            this.update({ micAvailable: false, micMuted: true })
          }
        }
        if (!alive()) return
        this.captureFailures = 0
        this.update({ capture: this.capture.stats })
        this.syncLoopbackGate()
        if (this.state.phase === 'active' && this.state.mode === 'realtime') this.startImageLoop(token)
      } catch (error) {
        if (this.lifecycle !== token || this.disposed) return
        const message = errorMessage(error)
        this.pushLog('blocked', t('error.capture', { message }))
        this.update({ error: message })
        void this.stop(true)
      }
    } finally {
      this.systemAudioRestarting = false
    }
  }

  /** 胶囊窗口被用户从外部关闭（Alt+F4）：通知来自主进程；会话不能在无胶囊时静默继续。 */
  onCapsuleClosed(): void {
    if (this.disposed) return
    if (this.state.phase !== 'active' && this.state.phase !== 'starting') return
    this.pushLog('system', t('log.capsuleClosed'))
    void this.stop(true).catch(() => undefined)
  }

  /** 胶囊动作（桌面主进程转发的原生事件）。 */
  onCapsuleAction(raw: unknown): void {    if (raw === null || typeof raw !== 'object') return
    const record = raw as Record<string, unknown>
    const action = typeof record['action'] === 'string' ? record['action'] : ''
    const text = typeof record['text'] === 'string' ? record['text'] : ''
    switch (action) {
      case 'submit':
        if (this.state.phase !== 'active') void this.start()
        else void this.send(text, false)
        break
      case 'observe':
        if (this.state.phase === 'active') void this.send('', true)
        break
      case 'stop':
        void this.stop()
        break
      case 'confirm':
        void this.confirm(true)
        break
      case 'reject':
        void this.confirm(false)
        break
      case 'mic-toggle':
        if (this.mic.available) {
          const muted = !this.mic.isMuted
          this.mic.setMuted(muted)
          this.update({ micMuted: muted, micLevel: muted ? 0 : this.state.micLevel })
        }
        break
      case 'overlay-toggle': {
        const on = !this.state.overlayOn
        this.update({ overlayOn: on })
        if (on) {
          void this.drawAnnotations(this.lastAnnotations)
          if (this.state.pending !== null) this.setPending(this.state.pending)
        } else {
          const native = getHostNative()
          if (native.available) void native.invoke('liveOverlay', ['clear']).catch(() => undefined)
        }
        break
      }
      case 'expand':
        this.update({ capsuleExpanded: true })
        break
      case 'collapse':
        this.update({ capsuleExpanded: false })
        break
      case 'clear':
        this.lastAnnotations = []
        void this.drawAnnotations([])
        void this.showBanner('', 'info', 0)
        this.pushLog('system', t('log.cleared'))
        break
      case 'context':
        void this.saveContext(typeof record['text'] === 'string' ? record['text'] : '')
        break
      case 'planner-hold':
        void this.setPlannerHold(!this.state.plannerHold)
        break
      case 'system-audio-toggle':
        void this.toggleSystemAudio()
        break
      case 'readback-toggle':
        void this.toggleReadback()
        break
      case 'settings':
        try {
          window.dispatchEvent(new CustomEvent('shell.settings.open', { detail: { section: 'live-computer' } }))
        } catch {
          // 非浏览器环境忽略
        }
        break
      default:
        break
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

  private capsuleView(): LiveCapsuleState {
    const state = this.state
    const host = state.host
    const realtimeReady = host?.realtime?.state === 'ready'
    let statusText = t('status.idle')
    let tone: LiveCapsuleState['tone'] = 'gray'
    if (state.phase === 'starting') {
      statusText = t('status.starting')
      tone = 'yellow'
    } else if (state.phase === 'stopping') {
      statusText = t('status.stopping')
      tone = 'yellow'
    } else if (state.phase === 'active') {
      if (state.mode === 'realtime') {
        if (state.speaking) {
          statusText = t('status.speaking')
          tone = 'blue'
        } else if (state.acting) {
          statusText = t('status.acting')
          tone = 'blue'
        } else if (state.listening) {
          statusText = t('status.listening')
          tone = 'blue'
        } else if (!realtimeReady) {
          statusText = t('status.realtimeConnecting')
          tone = 'yellow'
        } else {
          statusText = t('status.realtimeActive')
          tone = 'green'
        }
      } else {
        statusText = state.busy ? t('status.thinking') : t('status.fallbackActive')
        tone = state.busy ? 'blue' : 'green'
      }
    } else if (state.phase === 'error') {
      statusText = t('status.error')
      tone = 'red'
    }
    if (state.pending !== null) {
      statusText = t('status.confirm')
      tone = 'yellow'
    }
    if (state.plannerHold && state.phase === 'active' && state.pending === null) {
      statusText = t('status.plannerHold')
      tone = 'yellow'
    }
    if (state.error !== '' && state.phase !== 'idle') tone = 'red'
    let locale: 'zh' | 'en' = 'zh'
    try {
      locale = uiLanguage() === 'en' ? 'en' : 'zh'
    } catch {
      locale = typeof navigator !== 'undefined' && /^en/i.test(navigator.language) ? 'en' : 'zh'
    }
    const allowNote =
      host === null || host.allowlist.length === 0 ? t('status.allowlistNone') : t('status.allowlist', { list: host.allowlist.join(', ') })
    return {
      phase: state.phase,
      mode: state.mode,
      provider: state.provider,
      model: state.model,
      statusText,
      tone,
      reply: state.reply,
      log: state.log.slice(-30).map((entry) => ({
        role: entry.role,
        roleLabel: roleLabel(entry.role),
        text: entry.text,
        at: entry.at,
      })),
      inputPlaceholder:
        state.mode === 'realtime' ? t('capsule.placeholder.realtime') : t('capsule.placeholder.fallback'),
      inputDisabled: state.phase !== 'active',
      inputBusy: state.busy,
      micMuted: state.micMuted,
      micAvailable: state.micAvailable,
      micLevel: state.micLevel,
      speaking: state.speaking,
      overlayOn: state.overlayOn,
      pendingConfirm: state.pending,
      ...(state.pendingActions.length > 0 ? { pendingActions: state.pendingActions } : {}),
      error: state.error,
      locale,
      expanded: state.capsuleExpanded,
      authNote:
        state.mode === 'realtime'
          ? t('capsule.note.realtime', { note: allowNote })
          : state.mode === 'fallback'
            ? t('capsule.note.fallback')
            : '',
      context: state.context,
      readback: state.readback,
      systemAudio: state.systemAudio,
      plannerHold: state.plannerHold,
      ...(state.inputValue !== '' ? { inputValue: state.inputValue } : {}),
      ...(state.audioDropped > 0 ? { audioDropped: state.audioDropped } : {}),
    }
  }

  private scheduleCapsule(): void {
    if (this.capsuleTimer !== null) return
    this.capsuleTimer = window.setTimeout(() => {
      this.capsuleTimer = null
      void this.pushCapsule()
    }, 100)
  }

  private async pushCapsule(): Promise<void> {
    const native = getHostNative()
    if (!native.available) return
    try {
      await native.invoke('liveCapsule', ['update', fitCapsuleState(this.capsuleView())])
      this.capsuleErrorLogged = false
    } catch (error) {
      // 胶囊未显示/已销毁或载荷被拒：至少留一条日志，不能静默冻结
      if (!this.capsuleErrorLogged) {
        this.capsuleErrorLogged = true
        this.pushLog('blocked', t('log.capsuleError', { message: errorMessage(error) }))
      }
    }
  }

  /** 插件停用 / 卸载时收掉采集、音频与窗口。 */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.lifecycle += 1
    this.wakeLifecycle += 1
    this.wakeStarting = false
    this.wakeConfirmSeq += 1
    if (this.wakeConfirmTimer !== null) {
      window.clearTimeout(this.wakeConfirmTimer)
      this.wakeConfirmTimer = null
    }
    if (this.ttsTimer !== null) {
      window.clearTimeout(this.ttsTimer)
      this.ttsTimer = null
    }
    this.ttsSpeaking = false
    this.systemAudioRestarting = false
    this.clearWakeRetry()
    this.resetWakeRetryState()
    this.wakeSeenConfigKey = ''
    this.resetAudioQueue()
    this.offLive?.()
    this.offLive = null
    this.liveChannel = null
    if (this.capsuleTimer !== null) {
      window.clearTimeout(this.capsuleTimer)
      this.capsuleTimer = null
    }
    this.clearImageLoop()
    this.stopSpeaking()
    this.player.dispose()
    this.wakeAudioChain = Promise.resolve()
    void this.wakeMic.stop().catch(() => undefined)
    void this.mic.stop().catch(() => undefined)
    void this.capture.stop().catch(() => undefined)
    const native = getHostNative()
    if (native.available) {
      void native.invoke('liveOverlay', ['hide']).catch(() => undefined)
      void native.invoke('liveCapsule', ['hide']).catch(() => undefined)
    }
    const invoke = this.transport ?? this.fallbackInvoke
    if (invoke !== null) {
      void invoke('liveWakeStop', []).catch(() => undefined)
      void invoke('liveRealtimeStop', []).catch(() => undefined)
      void invoke('liveStop', []).catch(() => undefined)
    }
    this.state = {
      ...this.state,
      phase: 'idle',
      busy: false,
      pending: null,
      pendingActions: [],
      capture: { ...EMPTY_CAPTURE },
      micAvailable: false,
      micMuted: false,
      micLevel: 0,
      speaking: false,
      wakeListening: false,
      wakePending: false,
      audioDropped: 0,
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

/** 模块级单例：侧栏收起/切页后会话继续，重新展开接着显示。 */
export const liveController = new LiveController()
