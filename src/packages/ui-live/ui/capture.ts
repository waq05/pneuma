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
  private video: HTMLVideoElement | null = null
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

  constructor(private readonly hooks: CaptureHooks = {}) {}

  /** 当前统计（副本，防外部改内部状态）。 */
  get stats(): CaptureSnapshot {
    return { ...this.snapshot }
  }

  /** 开始连续采集主显示器（桌面主进程的 display media handler 自动选主屏）。 */
  async start(): Promise<void> {
    if (!this.stopped) return
    if (typeof navigator === 'undefined' || navigator.mediaDevices?.getDisplayMedia === undefined) {
      throw new Error(t('capture.error.unsupported'))
    }
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: 15, max: 30 } },
      audio: false,
    })
    const video = document.createElement('video')
    video.muted = true
    video.playsInline = true
    video.autoplay = true
    video.srcObject = stream
    this.stream = stream
    this.video = video
    this.stopped = false

    const track = stream.getVideoTracks()[0]
    track?.addEventListener('ended', () => {
      if (this.stopped) return
      void this.stop().then(() => {
        this.hooks.onEnded?.()
      })
    })

    try {
      await video.play()
    } catch {
      // autoplay 在静音下通常不会被拒；真的失败时后续取帧会报错
    }
    await waitForVideoSize(video, 2000)

    const width = video.videoWidth || 1280
    const height = video.videoHeight || 720
    this.snapshot = {
      ...EMPTY_STATS,
      active: true,
      width: video.videoWidth,
      height: video.videoHeight,
    }
    this.frameCounter = 0
    this.windowFrames = 0
    this.windowStartedAt = performance.now()
    await this.setupEncoder(width, height)
    this.emit(true)

    if (typeof video.requestVideoFrameCallback === 'function') {
      const step = (now: number): void => {
        if (this.stopped) return
        this.onFrame(video, now)
        this.frameCallbackId = video.requestVideoFrameCallback(step)
      }
      this.frameCallbackId = video.requestVideoFrameCallback(step)
    } else {
      this.fallbackTimer = window.setInterval(() => {
        if (this.stopped) return
        this.onFrame(video, performance.now())
      }, 66)
    }
  }

  /** 停止采集并关闭编码器（可重复调用）。 */
  async stop(): Promise<void> {
    const hadAnything = !this.stopped || this.stream !== null || this.video !== null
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
    if (this.stream !== null) {
      for (const track of this.stream.getTracks()) track.stop()
      this.stream = null
    }
    if (this.video !== null) {
      this.video.pause()
      this.video.srcObject = null
      this.video = null
    }
    if (hadAnything) {
      this.snapshot = { ...this.snapshot, active: false, fps: 0 }
      this.emit(true)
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
    const sourceWidth = video.videoWidth
    const sourceHeight = video.videoHeight
    const scale = Math.min(1, maxEdge / Math.max(sourceWidth, sourceHeight))
    const width = Math.max(1, Math.round(sourceWidth * scale))
    const height = Math.max(1, Math.round(sourceHeight * scale))
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const context = canvas.getContext('2d')
    if (context === null) throw new Error(t('capture.error.canvas'))
    context.drawImage(video, 0, 0, width, height)
    const blob = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob((result) => resolve(result), 'image/jpeg', quality)
    })
    if (blob === null) throw new Error(t('capture.error.jpeg'))
    return { blob, sourceWidth, sourceHeight, width, height }
  }

  /** 选一个能用的编码配置（优先 H.264 基线/主档，退 VP8）；都不可用记原因。 */
  private async setupEncoder(width: number, height: number): Promise<void> {
    if (typeof VideoEncoder === 'undefined') {
      this.snapshot.encoderError = t('capture.error.noEncoder')
      return
    }
    const configWidth = Math.max(2, Math.round(width / 2) * 2)
    const configHeight = Math.max(2, Math.round(height / 2) * 2)
    const candidates = ['avc1.42001f', 'avc1.4d0028', 'vp8']
    for (const codec of candidates) {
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
        if (support.supported !== true) continue
        const encoder = new VideoEncoder({
          output: (chunk) => {
            this.snapshot.encodedFrames += 1
            this.snapshot.encodedBytes += chunk.byteLength
            if (chunk.type === 'key') this.snapshot.keyFrames += 1
            this.emit(false)
          },
          error: (error) => {
            this.snapshot.encoderError = error instanceof Error ? error.message : String(error)
            this.emit(true)
          },
        })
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
    this.snapshot.encoderError = t('capture.error.noCodec')
  }

  /** 每来一帧：计数、算 fps、喂编码器（如果配置与帧尺寸匹配）。 */
  private onFrame(video: HTMLVideoElement, now: number): void {
    const width = video.videoWidth
    const height = video.videoHeight
    if (width > 0 && height > 0 && (this.snapshot.width !== width || this.snapshot.height !== height)) {
      this.snapshot.width = width
      this.snapshot.height = height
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
      this.encoder !== null &&
      this.encoder.state === 'configured' &&
      width > 0 &&
      height > 0 &&
      video.readyState >= 2 &&
      width === this.encoderWidth &&
      height === this.encoderHeight
    ) {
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
