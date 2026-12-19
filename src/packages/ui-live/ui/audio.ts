/**
 * 实时模式的音频采集与播放（渲染层 WebAudio）。
 *
 * - **采集**：`getUserMedia` 拿麦克风，AudioContext 以 16 kHz 采样，ScriptProcessor（兼容面宽，
 *   不依赖 AudioWorklet 模块加载）每 ~100ms 把 PCM 转成 Int16LE 单声道 base64 交给宿主
 *   `liveRealtimeAudio`；同时算 RMS 电平推给胶囊电平条。支持静音（保留轨道）。
 * - **播放**：Qwen 返回的 `response.audio.delta` 是 24 kHz PCM16 单声道 base64，用
 *   AudioBufferSourceNode 按时间顺序排队播放；用户开始说话（speech-started）或收到
 *   `audio_clear` 时 `clear()` 立即停掉旧回复。
 *
 * 麦克风采集不到/被系统拒绝时由 controller 降级成纯文字会话并在胶囊说明。
 *
 * @module pneuma/ui-live/ui/audio
 */
import { t } from './i18n'

/** 目标采集采样率（Qwen 3.8 实时输入要求 PCM 16 kHz s16le 单声道）。 */
const TARGET_RATE = 16000
/** 每块送出的采样数：100ms。 */
const CHUNK_SAMPLES = 1600

/** 把 Uint8Array 转 base64（分块避免栈溢出）。 */
export function base64FromBytes(bytes: Uint8Array): string {
  let binary = ''
  const step = 0x8000
  for (let index = 0; index < bytes.length; index += step) {
    const slice = bytes.subarray(index, Math.min(bytes.length, index + step))
    let part = ''
    for (let i = 0; i < slice.length; i += 1) part += String.fromCharCode(slice[i] ?? 0)
    binary += part
  }
  return btoa(binary)
}

/** 把 base64 转 Uint8Array。 */
export function bytesFromBase64(base64: string): Uint8Array {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}

/** Blob → base64（不含 data URL 前缀）。 */
export function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => {
      reject(new Error(t('error.blobRead')))
    }
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : ''
      const comma = result.indexOf(',')
      resolve(comma >= 0 ? result.slice(comma + 1) : result)
    }
    reader.readAsDataURL(blob)
  })
}

/** 把任意采样率的 Float32 块线性重采样到 16 kHz。 */
function resampleToTarget(input: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (fromRate === toRate || input.length === 0) return input
  const ratio = fromRate / toRate
  const outLength = Math.max(1, Math.round(input.length / ratio))
  const out = new Float32Array(outLength)
  for (let index = 0; index < outLength; index += 1) {
    const pos = index * ratio
    const left = Math.floor(pos)
    const right = Math.min(input.length - 1, left + 1)
    const frac = pos - left
    out[index] = (input[left] ?? 0) * (1 - frac) + (input[right] ?? 0) * frac
  }
  return out
}

/** Float32 [-1,1] → Int16LE bytes。 */
function floatToInt16Bytes(samples: Float32Array): Uint8Array {
  const buffer = new ArrayBuffer(samples.length * 2)
  const view = new DataView(buffer)
  for (let index = 0; index < samples.length; index += 1) {
    const value = Math.max(-1, Math.min(1, samples[index] ?? 0))
    view.setInt16(index * 2, value < 0 ? Math.round(value * 0x8000) : Math.round(value * 0x7fff), true)
  }
  return new Uint8Array(buffer)
}

/** 按设备名片段选择麦克风设备 id（找不到时返回 null = 系统默认）。 */
async function pickAudioDeviceId(label: string): Promise<string | null> {
  const needle = label.trim().toLowerCase()
  if (needle === '') return null
  try {
    const devices = await navigator.mediaDevices.enumerateDevices()
    const match = devices.find(
      (device) => device.kind === 'audioinput' && device.label.toLowerCase().includes(needle) && device.deviceId !== '',
    )
    return match?.deviceId ?? null
  } catch {
    return null
  }
}

export interface MicCaptureHooks {
  /** 100ms 一块的 PCM16LE 16 kHz 单声道 base64。 */
  onChunk(base64: string): void
  /** 0..1 电平（约 10Hz 节流）。 */
  onLevel(level: number): void
  /** 采集中断（设备被拔/系统收回）。 */
  onEnded(): void
}

/** 麦克风采集器（模块级复用；停止后释放轨道）。 */
export class MicCapture {
  private stream: MediaStream | null = null
  private context: AudioContext | null = null
  private source: MediaStreamAudioSourceNode | null = null
  private processor: ScriptProcessorNode | null = null
  private sink: GainNode | null = null
  private systemSource: MediaStreamAudioSourceNode | null = null
  private track: MediaStreamTrack | null = null
  private active = false
  private muted = false
  private samples: number[] = []
  private lastLevelAt = 0
  private systemAudio = false

  constructor(private readonly hooks: MicCaptureHooks) {}

  /** 是否正在把系统音频（loopback）与麦克风混音。 */
  get systemAudioActive(): boolean {
    return this.systemAudio
  }

  /** 按设备名片段选择麦克风（label 不区分大小写包含匹配；找不到用默认设备）。 */
  private async pickDeviceId(label: string): Promise<string | null> {
    return pickAudioDeviceId(label)
  }

  get running(): boolean {
    return this.active
  }

  get isMuted(): boolean {
    return this.muted
  }

  get available(): boolean {
    return this.track !== null && this.active
  }

  async start(options: { deviceLabel?: string; systemStream?: MediaStream | null } = {}): Promise<void> {
    if (this.active) return
    if (typeof navigator === 'undefined' || navigator.mediaDevices?.getUserMedia === undefined) {
      throw new Error(t('capture.error.micUnsupported'))
    }
    const baseConstraints: MediaTrackConstraints = {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    }
    const deviceId = await this.pickDeviceId(options.deviceLabel ?? '')
    let stream: MediaStream
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: deviceId === null ? baseConstraints : { ...baseConstraints, deviceId: { exact: deviceId } },
        video: false,
      })
    } catch (error) {
      // 选中的设备被拔/被占用时退回系统默认；没有点名设备则如实报错
      if (deviceId === null) throw error
      stream = await navigator.mediaDevices.getUserMedia({ audio: baseConstraints, video: false })
    }
    const track = stream.getAudioTracks()[0] ?? null
    if (track === null) {
      for (const item of stream.getTracks()) item.stop()
      throw new Error(t('capture.error.micMissing'))
    }
    let context: AudioContext
    try {
      context = new AudioContext({ sampleRate: TARGET_RATE })
    } catch {
      context = new AudioContext()
    }
    this.stream = stream
    this.track = track
    this.context = context
    this.muted = false
    track.addEventListener('ended', () => {
      if (!this.active) return
      this.active = false
      this.hooks.onEnded()
    })
    try {
      await context.resume()
    } catch {
      // 用户手势已触发时通常可恢复；失败时后续 chunk 仍可能在
    }
    const source = context.createMediaStreamSource(stream)
    const processor = context.createScriptProcessor(2048, 1, 1)
    const sink = context.createGain()
    sink.gain.value = 0
    processor.onaudioprocess = (event: AudioProcessingEvent): void => {
      if (!this.active) return
      const input = event.inputBuffer.getChannelData(0)
      this.handleSamples(input, context.sampleRate)
    }
    source.connect(processor)
    // 系统音频 loopback（来自屏幕采集的 audio track）与麦克风在 processor 输入处相加混音
    let systemSource: MediaStreamAudioSourceNode | null = null
    const systemTracks = options.systemStream?.getAudioTracks() ?? []
    if (systemTracks.length > 0) {
      try {
        systemSource = context.createMediaStreamSource(options.systemStream as MediaStream)
        systemSource.connect(processor)
        this.systemAudio = true
      } catch {
        systemSource = null
        this.systemAudio = false
      }
    } else {
      this.systemAudio = false
    }
    processor.connect(sink)
    sink.connect(context.destination)
    this.source = source
    this.systemSource = systemSource
    this.processor = processor
    this.sink = sink
    this.active = true
    this.samples = []
  }

  private handleSamples(input: Float32Array, sourceRate: number): void {
    const now = performance.now()
    if (now - this.lastLevelAt >= 90) {
      this.lastLevelAt = now
      let sum = 0
      for (let index = 0; index < input.length; index += 1) {
        const sample = input[index] ?? 0
        sum += sample * sample
      }
      const rms = Math.sqrt(sum / Math.max(1, input.length))
      this.hooks.onLevel(Math.min(1, rms * 6))
    }
    const resampled = resampleToTarget(input, sourceRate, TARGET_RATE)
    for (let index = 0; index < resampled.length; index += 1) {
      const value = Math.max(-1, Math.min(1, resampled[index] ?? 0))
      this.samples.push(value < 0 ? Math.round(value * 0x8000) : Math.round(value * 0x7fff))
    }
    while (this.samples.length >= CHUNK_SAMPLES) {
      const chunk = this.samples.splice(0, CHUNK_SAMPLES)
      const buffer = new ArrayBuffer(chunk.length * 2)
      const view = new DataView(buffer)
      for (let index = 0; index < chunk.length; index += 1) {
        // 上面已量化到 Int16 范围，这里按 Int16 写回
        const v = Math.max(-32768, Math.min(32767, chunk[index] ?? 0))
        view.setInt16(index * 2, v, true)
      }
      try {
        this.hooks.onChunk(base64FromBytes(new Uint8Array(buffer)))
      } catch {
        // 单块失败不中断采集
      }
    }
  }

  setMuted(muted: boolean): void {
    this.muted = muted
    if (this.track !== null) {
      this.track.enabled = !muted
    }
  }

  async stop(): Promise<void> {
    this.active = false
    this.samples = []
    try {
      if (this.processor !== null) {
        this.processor.onaudioprocess = null
        this.processor.disconnect()
      }
      this.source?.disconnect()
      this.systemSource?.disconnect()
      this.sink?.disconnect()
    } catch {
      // 已断开
    }
    this.processor = null
    this.source = null
    this.systemSource = null
    this.sink = null
    this.systemAudio = false
    if (this.stream !== null) {
      for (const track of this.stream.getTracks()) track.stop()
      this.stream = null
    }
    this.track = null
    if (this.context !== null) {
      try {
        await this.context.close()
      } catch {
        // 忽略
      }
      this.context = null
    }
    this.muted = false
  }
}

/** 唤醒词本地 VAD 的钩子：只把确认是人声的片段按 100ms 块吐出，结尾提交一次。 */
export interface WakeVadHooks {
  /** 100ms 一块的 PCM16LE 16 kHz 单声道 base64。 */
  onChunk(base64: string): void
  /** 一段人声结束：让服务端完成这一段转写。 */
  onCommit(): void
}

export interface WakeVadOptions {
  /** 起始阈值下限（RMS，默认 0.012）。 */
  minThreshold?: number
  /** 噪声底倍数（默认 2.5）。 */
  noiseMultiplier?: number
  /** 至少多少个有声音块才算有效片段（100ms/块，默认 3 = 300ms）。 */
  minVoicedChunks?: number
  /** 连续多少个静音块后收尾提交（默认 6 = 600ms）。 */
  silenceChunks?: number
  /** 单个片段最长块数（默认 120 = 12 秒，超过强制提交）。 */
  maxChunks?: number
  /** 人声开始前保留的预录块数（默认 4 = 400ms）。 */
  preRollChunks?: number
}

/**
 * 纯本地能量 VAD：按 100ms 分块计算 RMS，带自适应噪声底与预录。
 * 只有累计至少 minVoicedChunks 个有声块才开始上传（避免环境噪声/短促杂音触发云端）；
 * 一段结束后 onCommit 通知宿主提交转写。不依赖 DOM，测试可直接喂 Float32 样本。
 */
export class WakeVad {
  private readonly minThreshold: number
  private readonly noiseMultiplier: number
  private readonly minVoicedChunks: number
  private readonly silenceChunksLimit: number
  private readonly maxChunks: number
  private readonly preRollChunks: number
  private samples: number[] = []
  private preRoll: Float32Array[] = []
  private pending: Float32Array[] = []
  private tail: Float32Array[] = []
  private speaking = false
  private flushed = false
  private voicedChunks = 0
  private silenceChunks = 0
  private totalChunks = 0
  private noiseFloor = 0.006

  constructor(
    private readonly hooks: WakeVadHooks,
    options: WakeVadOptions = {},
  ) {
    this.minThreshold = options.minThreshold ?? 0.012
    this.noiseMultiplier = options.noiseMultiplier ?? 2.5
    this.minVoicedChunks = Math.max(1, Math.round(options.minVoicedChunks ?? 3))
    this.silenceChunksLimit = Math.max(1, Math.round(options.silenceChunks ?? 6))
    this.maxChunks = Math.max(this.minVoicedChunks, Math.round(options.maxChunks ?? 120))
    this.preRollChunks = Math.max(0, Math.round(options.preRollChunks ?? 4))
  }

  /** 当前是否处于一段人声里（诊断/测试用）。 */
  get active(): boolean {
    return this.speaking
  }

  /** 喂入任意采样率的单声道 Float32 样本（内部重采样到 16k 并按 100ms 切块）。 */
  pushSamples(input: Float32Array, sourceRate: number): void {
    if (input.length === 0) return
    const resampled = resampleToTarget(input, sourceRate, TARGET_RATE)
    for (let index = 0; index < resampled.length; index += 1) this.samples.push(resampled[index] ?? 0)
    while (this.samples.length >= CHUNK_SAMPLES) {
      const chunk = this.samples.splice(0, CHUNK_SAMPLES)
      this.processChunk(Float32Array.from(chunk))
    }
  }

  /** 清空所有缓冲（停止监听/切换设备时）。 */
  reset(): void {
    this.samples = []
    this.preRoll = []
    this.pending = []
    this.tail = []
    this.speaking = false
    this.flushed = false
    this.voicedChunks = 0
    this.silenceChunks = 0
    this.totalChunks = 0
    this.noiseFloor = 0.006
  }

  private emitChunk(chunk: Float32Array): void {
    try {
      this.hooks.onChunk(base64FromBytes(floatToInt16Bytes(chunk)))
    } catch {
      // 单块转换失败不中断监听
    }
  }

  private flushPending(): void {
    if (this.flushed) return
    this.flushed = true
    for (const item of this.pending) this.emitChunk(item)
    this.pending = []
  }

  private finishSegment(): void {
    if (!this.flushed && this.voicedChunks >= this.minVoicedChunks) this.flushPending()
    if (this.flushed) {
      try {
        this.hooks.onCommit()
      } catch {
        // 提交失败不影响下一段
      }
    }
    const recent = this.tail.slice(-this.preRollChunks)
    this.preRoll = this.preRollChunks > 0 ? recent : []
    this.pending = []
    this.tail = []
    this.speaking = false
    this.flushed = false
    this.voicedChunks = 0
    this.silenceChunks = 0
    this.totalChunks = 0
  }

  private processChunk(chunk: Float32Array): void {
    let sum = 0
    for (let index = 0; index < chunk.length; index += 1) {
      const value = chunk[index] ?? 0
      sum += value * value
    }
    const rms = Math.sqrt(sum / Math.max(1, chunk.length))
    const threshold = Math.max(this.minThreshold, this.noiseFloor * this.noiseMultiplier)
    if (!this.speaking) {
      if (rms >= threshold) {
        this.speaking = true
        this.flushed = false
        this.voicedChunks = 1
        this.silenceChunks = 0
        this.pending = [...this.preRoll, chunk]
        this.totalChunks = this.pending.length
        this.preRoll = []
        this.tail = []
        if (this.voicedChunks >= this.minVoicedChunks) this.flushPending()
      } else {
        this.noiseFloor = Math.min(0.05, Math.max(0.001, this.noiseFloor * 0.96 + rms * 0.04))
        if (this.preRollChunks > 0) {
          this.preRoll.push(chunk)
          if (this.preRoll.length > this.preRollChunks) {
            this.preRoll.splice(0, this.preRoll.length - this.preRollChunks)
          }
        }
      }
      return
    }
    this.totalChunks += 1
    if (rms >= threshold) {
      this.voicedChunks += 1
      this.silenceChunks = 0
    } else {
      this.silenceChunks += 1
    }
    if (this.preRollChunks > 0) {
      this.tail.push(chunk)
      if (this.tail.length > this.preRollChunks) this.tail.splice(0, this.tail.length - this.preRollChunks)
    }
    if (this.flushed) {
      this.emitChunk(chunk)
    } else {
      this.pending.push(chunk)
      if (this.voicedChunks >= this.minVoicedChunks) this.flushPending()
    }
    if (this.silenceChunks >= this.silenceChunksLimit || this.totalChunks >= this.maxChunks) {
      this.finishSegment()
    }
  }
}

export interface WakeWordListenerHooks extends WakeVadHooks {
  /** 麦克风被系统收回 / 设备被拔。 */
  onEnded(): void
}

/**
 * 唤醒词监听用的麦克风：不开系统音频、不做电平展示；只把本地 VAD 判定的人声片段交给
 * hooks（界面控制器再经 `liveWakeAudio` / `liveWakeCommit` 送到宿主）。
 */
export class WakeWordListener {
  private stream: MediaStream | null = null
  private context: AudioContext | null = null
  private source: MediaStreamAudioSourceNode | null = null
  private processor: ScriptProcessorNode | null = null
  private sink: GainNode | null = null
  private track: MediaStreamTrack | null = null
  private active = false
  private readonly vad: WakeVad
  private readonly listenerHooks: WakeWordListenerHooks

  constructor(hooks: WakeWordListenerHooks) {
    this.listenerHooks = hooks
    this.vad = new WakeVad({ onChunk: hooks.onChunk, onCommit: hooks.onCommit })
  }

  get running(): boolean {
    return this.active
  }

  async start(options: { deviceLabel?: string } = {}): Promise<void> {
    if (this.active) return
    if (typeof navigator === 'undefined' || navigator.mediaDevices?.getUserMedia === undefined) {
      throw new Error(t('capture.error.micUnsupported'))
    }
    const baseConstraints: MediaTrackConstraints = {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    }
    const deviceId = await pickAudioDeviceId(options.deviceLabel ?? '')
    let stream: MediaStream
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: deviceId === null ? baseConstraints : { ...baseConstraints, deviceId: { exact: deviceId } },
        video: false,
      })
    } catch (error) {
      if (deviceId === null) throw error
      stream = await navigator.mediaDevices.getUserMedia({ audio: baseConstraints, video: false })
    }
    const track = stream.getAudioTracks()[0] ?? null
    if (track === null) {
      for (const item of stream.getTracks()) item.stop()
      throw new Error(t('capture.error.micMissing'))
    }
    let context: AudioContext
    try {
      context = new AudioContext({ sampleRate: TARGET_RATE })
    } catch {
      context = new AudioContext()
    }
    this.stream = stream
    this.track = track
    this.context = context
    track.addEventListener('ended', () => {
      if (!this.active) return
      this.active = false
      this.listenerHooks.onEnded()
    })
    try {
      await context.resume()
    } catch {
      // 无用户手势时可能无法立刻恢复；有音频输入时再恢复
    }
    const source = context.createMediaStreamSource(stream)
    const processor = context.createScriptProcessor(2048, 1, 1)
    const sink = context.createGain()
    sink.gain.value = 0
    processor.onaudioprocess = (event: AudioProcessingEvent): void => {
      if (!this.active) return
      this.vad.pushSamples(event.inputBuffer.getChannelData(0), context.sampleRate)
    }
    source.connect(processor)
    processor.connect(sink)
    sink.connect(context.destination)
    this.source = source
    this.processor = processor
    this.sink = sink
    this.vad.reset()
    this.active = true
  }

  async stop(): Promise<void> {
    this.active = false
    this.vad.reset()
    try {
      if (this.processor !== null) {
        this.processor.onaudioprocess = null
        this.processor.disconnect()
      }
      this.source?.disconnect()
      this.sink?.disconnect()
    } catch {
      // 已断开
    }
    this.processor = null
    this.source = null
    this.sink = null
    if (this.stream !== null) {
      for (const track of this.stream.getTracks()) track.stop()
      this.stream = null
    }
    this.track = null
    if (this.context !== null) {
      try {
        await this.context.close()
      } catch {
        // 忽略
      }
      this.context = null
    }
  }
}

/** Qwen 实时回复的 PCM 播放器（24 kHz PCM16 单声道，按顺序排队）。 */
export class PcmPlayer {
  private context: AudioContext | null = null
  private rate = 24000
  private nextAt = 0
  private sources = new Set<AudioBufferSourceNode>()

  play(base64: string, sampleRate = 24000): void {
    try {
      const bytes = bytesFromBase64(base64)
      if (bytes.length < 2) return
      if (this.context === null || this.rate !== sampleRate) {
        this.clear()
        if (this.context !== null) void this.context.close().catch(() => undefined)
        try {
          this.context = new AudioContext({ sampleRate })
        } catch {
          this.context = new AudioContext()
        }
        this.rate = sampleRate
        this.nextAt = 0
      }
      const context = this.context
      if (context === null) return
      void context.resume().catch(() => undefined)
      const count = Math.floor(bytes.length / 2)
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      const buffer = context.createBuffer(1, count, sampleRate)
      const channel = buffer.getChannelData(0)
      for (let index = 0; index < count; index += 1) {
        channel[index] = view.getInt16(index * 2, true) / 32768
      }
      const source = context.createBufferSource()
      source.buffer = buffer
      source.connect(context.destination)
      const startAt = Math.max(context.currentTime + 0.02, this.nextAt)
      source.start(startAt)
      this.nextAt = startAt + buffer.duration
      this.sources.add(source)
      source.onended = () => {
        this.sources.delete(source)
      }
      if (this.sources.size > 64) {
        // 极端积压时丢掉最早的几块，避免延迟越滚越大
        const first = this.sources.values().next().value
        if (first !== undefined) {
          try {
            first.stop()
          } catch {
            // 已停止
          }
          this.sources.delete(first)
        }
      }
    } catch {
      // 单块解码/播放失败不影响后续音频
    }
  }

  /** 立刻停止当前所有排队音频（用户打断 / audio_clear）。 */
  clear(): void {
    for (const source of [...this.sources]) {
      try {
        source.stop()
      } catch {
        // 已停止
      }
    }
    this.sources.clear()
    this.nextAt = 0
  }

  dispose(): void {
    this.clear()
    if (this.context !== null) {
      void this.context.close().catch(() => undefined)
      this.context = null
    }
  }
}

/** 把 Float32 单声道转成 Int16LE bytes（测试/诊断用）。 */
export function encodePcm16(samples: Float32Array): Uint8Array {
  return floatToInt16Bytes(samples)
}
