/**
 * 连续屏幕采集与 WebCodecs 编码（跑在渲染层）。
 *
 * ## 为什么用 `<video>` + `requestVideoFrameCallback`
 *
 * Electron 44 / Chromium 140 同时提供了 `getDisplayMedia`、`MediaStreamTrackProcessor` 与
 * `VideoEncoder`。`MediaStreamTrackProcessor` 还在逐步暴露，而 `<video>` 的
 * `requestVideoFrameCallback` 在桌面 Chromium 上稳定可得：每来一帧回调一次，既能计数算
 * fps、又能把这一帧喂给 `VideoEncoder` 编成 H.264 / VP8 chunk（连续视频流），
 * 需要交给模型时再把同一帧画进离屏 canvas 压成 JPEG。
 *
 * 采集不中断：模型每轮只取「最新一帧」，编码器与帧回调在后台一直跑；编码不可用时
 * 只标记 `encoderError`，连续采样照常工作（视觉回退规划不依赖编码 chunk）。
 *
 * 原始帧不落盘：`grabJpeg` 返回内存里的 Blob，由 controller 上传附件仓库、宿主读完即删。
 *
 * @module pneuma/ui-live/ui/capture
 */
import { t } from './i18n'
import type { LiveRect } from './protocol'

/** 采集启动参数（帧率、系统音频、多屏合成布局、可选的编码统计）。 */
export interface CaptureStartOptions {
  fps?: number
  systemAudio?: boolean
  /** 多屏合成布局：displays 按主屏优先 + id 升序；virtualBounds 是虚拟桌面 DIP 并集。 */
  layout?: { displays: { bounds: LiveRect }[]; virtualBounds: LiveRect } | null
  /**
   * 是否启动 WebCodecs VideoEncoder 统计（默认关）。当前界面没有编码帧的消费者，
   * 开着会让每帧编码并更新统计；需要诊断/后续视频链路时再打开。
   */
  encodeVideo?: boolean
}

/** 采集统计快照（controller 拿它更新状态）。 */
export interface CaptureSnapshot {
  active: boolean
  width: number
  height: number
  fps: number
  codec: string
  encodedFrames: number
  encodedBytes: number
  keyFrames: number
  encoderError: string
}

/** `grabJpeg` 的返回值。 */
export interface GrabbedFrame {
  blob: Blob
  sourceWidth: number
  sourceHeight: number
  width: number
  height: number
  /** 这一帧的元数据（宿主用来做新鲜度 / ingress 校验）。 */
  frame: { epoch: number; revision: number; capturedAt: number }
}

/** 采集回调：统计节流更新；系统结束共享时通知 controller 收会话。 */
export interface CaptureHooks {
  onStats?: (snapshot: CaptureSnapshot) => void
  onEnded?: () => void
  onFrame?: (video: HTMLVideoElement, now: number) => void
}

const EMPTY_STATS: CaptureSnapshot = {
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

export class ScreenCapture {
  private stream: MediaStream | null = null
  private streams: MediaStream[] = []
  private video: HTMLVideoElement | null = null
  private videos: HTMLVideoElement[] = []
  private systemAudioStream: MediaStream | null = null
  private composite: {
    canvas: HTMLCanvasElement
    ctx: CanvasRenderingContext2D
    width: number
    height: number
    scale: number
    virtual: LiveRect
    displays: { bounds: LiveRect }[]
  } | null = null
  private encoder: VideoEncoder | null = null
  private stopped = true
  private frameCallbackId: number | null = null
  private fallbackTimer: number | null = null
  private frameCounter = 0
  private windowFrames = 0
  private windowStartedAt = 0
  private lastEmit = 0
  private encoderWidth = 0
  private encoderHeight = 0
  private snapshot: CaptureSnapshot = { ...EMPTY_STATS }
  private epoch = 0
  private revision = 0
  private capturedAt = 0
  /** 启动代际号：stop() / 新的 start() 自增，挂起中的旧启动返回后自行回收。 */
  private generation = 0
  private lastEncodeAt = 0

  constructor(private readonly hooks: CaptureHooks = {}) {}

  /** 当前统计（副本，防外部改内部状态）。 */
  get stats(): CaptureSnapshot {
    return { ...this.snapshot }
  }

  /** 屏幕采集里带回的系统音频（loopback）流；没有则为 null。 */
  get audioStream(): MediaStream | null {
    return this.systemAudioStream
  }

  /** 是否采到了系统音频轨。 */
  get hasSystemAudio(): boolean {
    return this.systemAudioStream !== null && this.systemAudioStream.getAudioTracks().length > 0
  }

  /** 是否正在多屏合成模式。 */
  get composited(): boolean {
    return this.composite !== null
  }

  /**
   * 开始连续采集：默认只采主显示器（桌面主进程的 display media handler 自动选主屏）；
   * 传 `layout` 且多于一台显示器时按布局依次取每一台并合成为一张虚拟桌面画面。
   */
  async start(options: CaptureStartOptions = {}): Promise<void> {
    if (!this.stopped) return
    if (typeof navigator === 'undefined' || navigator.mediaDevices?.getDisplayMedia === undefined) {
      throw new Error(t('capture.error.unsupported'))
    }
    const token = (this.generation += 1)
    const stale = (): boolean => token !== this.generation
    const cancelled = (): Error => new Error(t('capture.error.cancelled'))
    const fps = Math.min(30, Math.max(5, Math.round(options.fps ?? 15)))
    const layout = options.layout !== undefined && options.layout !== null && options.layout.displays.length > 1 ? options.layout : null
    // 多屏按主屏优先 + id 升序逐个取流；主进程每次 getDisplayMedia 按请求序号轮转一台屏
    // （liveDisplayInfo 时归零）。请求失败/系统音频回退同样会消耗一个序号，因此按
    // `ordinal % 显示器数` 把每个拿到的流放进对应显示器槽位，避免重试后整体错位。
    const slotCount = layout === null ? 1 : layout.displays.length
    const streams: (MediaStream | null)[] = new Array<MediaStream | null>(slotCount).fill(null)
    const videos: (HTMLVideoElement | null)[] = new Array<HTMLVideoElement | null>(slotCount).fill(null)
    const videoConstraints: MediaTrackConstraints = { frameRate: { ideal: fps, max: Math.min(30, fps + 5) } }
    let ordinal = 0
    let audioTried = false
    let filled = 0
    const maxAttempts = slotCount + 2
    try {
      while (filled < slotCount && ordinal < maxAttempts) {
        if (stale()) throw cancelled()
        const slot = ordinal % slotCount
        const wantsAudio = options.systemAudio === true && !audioTried && ordinal === 0
        ordinal += 1
        let stream: MediaStream
        try {
          stream = await navigator.mediaDevices.getDisplayMedia({
            video: videoConstraints,
            audio: wantsAudio,
          })
        } catch (error) {
          if (stale()) throw cancelled()
          // 系统音频 loopback 不可用时退回纯画面采集，不让整个会话失败
          if (!wantsAudio) throw error
          audioTried = true
          continue
        }
        if (stale()) {
          for (const track of stream.getTracks()) track.stop()
          throw cancelled()
        }
        if (wantsAudio) audioTried = true
        if (streams[slot] !== null) {
          // 轮转绕回已填槽位（理论上只在多余重试后出现）：回收并继续
          for (const track of stream.getTracks()) track.stop()
          continue
        }
        streams[slot] = stream
        const video = document.createElement('video')
        video.muted = true
        video.playsInline = true
        video.autoplay = true
        video.srcObject = stream
        videos[slot] = video
        try {
          await video.play()
        } catch {
          // autoplay 在静音下通常不会被拒；真的失败时后续取帧会报错
        }
        if (stale()) {
          for (const track of stream.getTracks()) track.stop()
          video.pause()
          video.srcObject = null
          throw cancelled()
        }
        await waitForVideoSize(video, 2000)
        if (stale()) {
          for (const track of stream.getTracks()) track.stop()
          video.pause()
          video.srcObject = null
          throw cancelled()
        }
        filled += 1
      }
      if (filled < slotCount) throw new Error(t('capture.error.noFrame'))
    } catch (error) {
      for (const stream of streams) {
        if (stream === null) continue
        for (const track of stream.getTracks()) track.stop()
      }
      for (const video of videos) {
        if (video === null) continue
        video.pause()
        video.srcObject = null
      }
      throw error
    }
    if (stale()) {
      for (const stream of streams) {
        for (const track of stream?.getTracks() ?? []) track.stop()
      }
      throw cancelled()
    }
    const resolvedStreams = streams as MediaStream[]
    const resolvedVideos = videos as HTMLVideoElement[]
    const primaryVideo = resolvedVideos[0]
    if (primaryVideo === undefined || resolvedStreams[0] === undefined) {
      for (const stream of resolvedStreams) for (const track of stream.getTracks()) track.stop()
      throw new Error(t('capture.error.noFrame'))
    }
    this.streams = resolvedStreams
    this.videos = resolvedVideos
    this.stream = resolvedStreams[0]
    this.video = primaryVideo
    this.stopped = false
    this.epoch += 1
    this.revision = 0
    this.capturedAt = Date.now()
    const audioTracks = resolvedStreams.flatMap((stream) => stream.getAudioTracks())
    this.systemAudioStream = audioTracks.length > 0 ? new MediaStream(audioTracks) : null

    resolvedStreams.forEach((stream) => {
      const track = stream.getVideoTracks()[0]
      track?.addEventListener('ended', () => {
        if (this.stopped || this.generation !== token) return
        void this.stop().then(() => {
          this.hooks.onEnded?.()
        })
      })
    })

    let width = primaryVideo.videoWidth || 1280
    let height = primaryVideo.videoHeight || 720
    this.composite = null
    if (layout !== null) {
      const virtual = layout.virtualBounds
      const maxEdge = 2560
      const scale = Math.min(1, maxEdge / Math.max(1, virtual.width), maxEdge / Math.max(1, virtual.height))
      const cw = Math.max(1, Math.round(virtual.width * scale))
      const ch = Math.max(1, Math.round(virtual.height * scale))
      const canvas = document.createElement('canvas')
      canvas.width = cw
      canvas.height = ch
      const ctx = canvas.getContext('2d')
      if (ctx === null) {
        await this.stop()
        throw new Error(t('capture.error.canvas'))
      }
      this.composite = { canvas, ctx, width: cw, height: ch, scale, virtual, displays: layout.displays }
      width = cw
      height = ch
    }
    this.snapshot = {
      ...EMPTY_STATS,
      active: true,
      width,
      height,
      ...(this.composite !== null ? { codec: 'canvas-composite' } : {}),
    }
    this.frameCounter = 0
    this.windowFrames = 0
    this.windowStartedAt = performance.now()
    this.lastEncodeAt = 0
    if (this.composite === null && options.encodeVideo === true) await this.setupEncoder(width, height, token)
    if (stale()) {
      for (const stream of resolvedStreams) for (const track of stream.getTracks()) track.stop()
      throw cancelled()
    }
    this.emit(true)

    if (typeof primaryVideo.requestVideoFrameCallback === 'function') {
      const step = (now: number): void => {
        if (this.stopped || this.generation !== token) return
        this.onFrame(primaryVideo, now)
        this.frameCallbackId = primaryVideo.requestVideoFrameCallback(step)
      }
      this.frameCallbackId = primaryVideo.requestVideoFrameCallback(step)
    } else {
      this.fallbackTimer = window.setInterval(() => {
        if (this.stopped || this.generation !== token) return
        this.onFrame(primaryVideo, performance.now())
      }, 66)
    }
  }

  /** 停止采集并关闭编码器（可重复调用）。 */
  async stop(): Promise<void> {
    this.generation += 1
    const hadAnything =
      !this.stopped || this.streams.length > 0 || this.video !== null || this.videos.length > 0
    this.stopped = true
    if (this.video !== null) {
      if (this.frameCallbackId !== null && typeof this.video.cancelVideoFrameCallback === 'function') {
        try {
          this.video.cancelVideoFrameCallback(this.frameCallbackId)
        } catch {
          // 已取消 / 视频已卸载
        }
      }
      this.frameCallbackId = null
    }
    if (this.fallbackTimer !== null) {
      window.clearInterval(this.fallbackTimer)
      this.fallbackTimer = null
    }
    if (this.encoder !== null) {
      try {
        if (this.encoder.state !== 'closed') this.encoder.close()
      } catch {
        // 关闭失败不影响停止
      }
      this.encoder = null
    }
    for (const stream of this.streams) {
      for (const track of stream.getTracks()) track.stop()
    }
    this.streams = []
    this.stream = null
    this.systemAudioStream = null
    for (const video of this.videos) {
      video.pause()
      video.srcObject = null
    }
    this.videos = []
    if (this.video !== null) {
      this.video.pause()
      this.video.srcObject = null
      this.video = null
    }
    this.composite = null
    if (hadAnything) {
      this.snapshot = { ...this.snapshot, active: false, fps: 0 }
      this.emit(true)
    }
  }

  /** 把多屏视频按虚拟桌面布局画进合成画布。 */
  private drawComposite(): void {
    const composite = this.composite
    if (composite === null) return
    const { canvas, ctx, scale, virtual, displays } = composite
    ctx.fillStyle = '#000000'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    for (let index = 0; index < this.videos.length; index += 1) {
      const video = this.videos[index]
      const display = displays[index]
      if (video === undefined || display === undefined || video.readyState < 2) continue
      const x = (display.bounds.x - virtual.x) * scale
      const y = (display.bounds.y - virtual.y) * scale
      const w = display.bounds.width * scale
      const h = display.bounds.height * scale
      try {
        ctx.drawImage(video, x, y, w, h)
      } catch {
        // 某一台还没解出第一帧时跳过
      }
    }
  }

  /**
   * 抓最新一帧压成 JPEG（最长边 maxEdge，默认 1280）。
   * 采集未开始或还没拿到画面时抛错（可读文案）。
   */
  async grabJpeg(maxEdge = 1280, quality = 0.82): Promise<GrabbedFrame> {
    const video = this.video
    if (video === null || this.stopped || video.videoWidth === 0 || video.videoHeight === 0) {
      throw new Error(t('capture.error.noFrame'))
    }
    let sourceWidth = video.videoWidth
    let sourceHeight = video.videoHeight
    const source: CanvasImageSource = video
    if (this.composite !== null) {
      this.drawComposite()
      sourceWidth = this.composite.canvas.width
      sourceHeight = this.composite.canvas.height
    }
    const scale = Math.min(1, maxEdge / Math.max(sourceWidth, sourceHeight))
    const width = Math.max(1, Math.round(sourceWidth * scale))
    const height = Math.max(1, Math.round(sourceHeight * scale))
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const context = canvas.getContext('2d')
    if (context === null) throw new Error(t('capture.error.canvas'))
    context.drawImage(this.composite !== null ? this.composite.canvas : source, 0, 0, width, height)
    const blob = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob((result) => resolve(result), 'image/jpeg', quality)
    })
    if (blob === null) throw new Error(t('capture.error.jpeg'))
    if (this.stopped) throw new Error(t('capture.error.noFrame'))
    const capturedAt = Date.now()
    this.revision += 1
    this.capturedAt = capturedAt
    return {
      blob,
      sourceWidth,
      sourceHeight,
      width,
      height,
      frame: { epoch: Math.max(1, this.epoch), revision: this.revision, capturedAt },
    }
  }

  /** 选一个能用的编码配置（优先 H.264 基线/主档，退 VP8）；都不可用记原因。 */
  private async setupEncoder(width: number, height: number, token: number): Promise<void> {
    if (typeof VideoEncoder === 'undefined') {
      if (token === this.generation) this.snapshot.encoderError = t('capture.error.noEncoder')
      return
    }
    const configWidth = Math.max(2, Math.round(width / 2) * 2)
    const configHeight = Math.max(2, Math.round(height / 2) * 2)
    const candidates = ['avc1.42001f', 'avc1.4d0028', 'vp8']
    for (const codec of candidates) {
      if (token !== this.generation) return
      try {
        const config: VideoEncoderConfig = {
          codec,
          width: configWidth,
          height: configHeight,
          bitrate: 4_000_000,
          framerate: 15,
          latencyMode: 'realtime',
        }
        const support = await VideoEncoder.isConfigSupported(config)
        if (token !== this.generation) return
        if (support.supported !== true) continue
        const encoder = new VideoEncoder({
          output: (chunk) => {
            if (token !== this.generation || this.encoder !== encoder) return
            this.snapshot.encodedFrames += 1
            this.snapshot.encodedBytes += chunk.byteLength
            if (chunk.type === 'key') this.snapshot.keyFrames += 1
            // 不在这里 emit：当前没有编码帧的消费者，200ms 一次的统计更新只会让胶囊整表重建。
          },
          error: (error) => {
            if (token !== this.generation) return
            this.snapshot.encoderError = error instanceof Error ? error.message : String(error)
            this.emit(true)
          },
        })
        if (token !== this.generation) {
          try {
            encoder.close()
          } catch {
            // 已关闭
          }
          return
        }
        encoder.configure(config)
        this.encoder = encoder
        this.encoderWidth = configWidth
        this.encoderHeight = configHeight
        this.snapshot.codec = codec
        return
      } catch {
        // 换下一个候选
      }
    }
    if (token === this.generation) this.snapshot.encoderError = t('capture.error.noCodec')
  }

  /** 每来一帧：计数、算 fps、喂编码器（如果配置与帧尺寸匹配）。 */
  private onFrame(video: HTMLVideoElement, now: number): void {
    const width = video.videoWidth
    const height = video.videoHeight
    if (
      this.composite === null &&
      width > 0 &&
      height > 0 &&
      (this.snapshot.width !== width || this.snapshot.height !== height)
    ) {
      this.snapshot.width = width
      this.snapshot.height = height
      this.epoch += 1
    }
    this.hooks.onFrame?.(video, now)
    this.windowFrames += 1
    const elapsed = now - this.windowStartedAt
    if (elapsed >= 500) {
      this.snapshot.fps = Math.round((this.windowFrames * 1000 * 10) / elapsed) / 10
      this.windowFrames = 0
      this.windowStartedAt = now
    }
    this.emit(false)
    if (
      this.composite === null &&
      this.encoder !== null &&
      this.encoder.state === 'configured' &&
      width > 0 &&
      height > 0 &&
      video.readyState >= 2 &&
      width === this.encoderWidth &&
      height === this.encoderHeight &&
      now - this.lastEncodeAt >= 1000
    ) {
      this.lastEncodeAt = now
      try {
        const frame = new VideoFrame(video, { timestamp: Math.round(now * 1000) })
        try {
          this.encoder.encode(frame, { keyFrame: this.frameCounter % 30 === 0 })
        } finally {
          frame.close()
        }
        this.frameCounter += 1
      } catch (error) {
        if (this.snapshot.encoderError === '') {
          this.snapshot.encoderError = error instanceof Error ? error.message : String(error)
          this.emit(true)
        }
      }
    }
  }

  /** 节流推统计（force = 立即推）。 */
  private emit(force: boolean): void {
    const now = performance.now()
    if (!force && now - this.lastEmit < 200) return
    this.lastEmit = now
    this.hooks.onStats?.({ ...this.snapshot })
  }
}

/** 等视频拿到真实尺寸（最多等 timeout 毫秒；超时就按兜底尺寸继续）。 */
function waitForVideoSize(video: HTMLVideoElement, timeout: number): Promise<void> {
  if (video.videoWidth > 0) return Promise.resolve()
  return new Promise<void>((resolve) => {
    let settled = false
    const finish = (): void => {
      if (settled) return
      settled = true
      video.removeEventListener('loadedmetadata', finish)
      video.removeEventListener('resize', finish)
      resolve()
    }
    video.addEventListener('loadedmetadata', finish)
    video.addEventListener('resize', finish)
    setTimeout(finish, timeout)
  })
}
