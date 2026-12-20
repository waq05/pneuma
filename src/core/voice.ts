/**
 * 语音输入的纯逻辑：错误分类、采集判定、WAV 封装、文案键。
 *
 * 这一份既要在宿主里跑（`packages/voice` 归档错误），也要在浏览器里跑（`ui-composer` 判采集），
 * 所以**不 import 任何东西**——不用 `node:path`，也不碰 `Buffer`。零依赖才能两边共用，
 * 探针也才能直接读它验行为（同 `core/dock-ops.ts` 的分家理由）。
 *
 * 三条判断为什么值得单独钉住：
 *   1. 「静音 / 太短 / 音量过低」直接决定用户看到的提示，判错的代价是让人去修不是问题的地方；
 *   2. WAV 头是端点唯一能读懂的东西，错一个字节端点就报「不支持的格式」，而本地听着完全正常；
 *   3. 错误码到文案的映射如果散在界面里，加一个端点就要改三处。
 *
 * 为什么这一份留在 core 而不是界面里：宿主侧的失败分类（`packages/voice/engine.ts`）要用同一套
 * 码，两边各写一份枚举迟早对不上。
 *
 * @module dsc/core/voice
 */

/**
 * 语音输入的失败原因。
 *
 * 界面只按这里给文案，不解析端点的原始报错——换个端点、换套措辞都不影响界面。
 */
export type VoiceErrorCode =
  /** 没配 `voice:` 段，或者配了但缺 model */
  | 'unconfigured'
  /** 连不上端点：DNS、断网、超时、代理 */
  | 'network'
  /** 端点拒绝了密钥（401 / 403） */
  | 'unauthorized'
  /** 余额或额度用完（402） */
  | 'quota_exceeded'
  /** 这个端点没有语音识别接口（404）——多半是通道选错了 */
  | 'endpoint_missing'
  /** 服务不认这段录音（400 / 413：格式不对、太大、太长） */
  | 'invalid_audio'
  /** 服务太久没有回应（408 / 504） */
  | 'timeout'
  /** 429 */
  | 'rate_limited'
  /** 5xx */
  | 'unavailable'
  /** 端点返回空文本 */
  | 'no_speech'
  /** 录到的采样值全是 0：多半是系统权限没给，或选错了输入设备 */
  | 'silent'
  /** 峰值低于静音线：麦克风静音、离得太远 */
  | 'quiet'
  /** 录音时间太短 */
  | 'audio_too_short'
  /** 音频超过单次上限（正常路径到点会自动停止，这一条是宿主侧的兜底） */
  | 'audio_too_long'
  /** 浏览器/系统没给麦克风权限 */
  | 'permission_denied'
  /** 没检测到麦克风 */
  | 'device_missing'
  /** 麦克风打不开或被占用 */
  | 'device_busy'
  /** 其他 */
  | 'failed'

/** 采集参数：16kHz 单声道 PCM16，每 100ms 一块。 */
export const VOICE_SAMPLE_RATE = 16000
export const VOICE_CHUNK_SAMPLES = 1600

/** WAV 头的固定长度（RIFF 12 + fmt 24 + data 8）。 */
export const VOICE_WAV_HEADER_BYTES = 44

/** 低于这个时长就判「太短」：正常一个词也要 300ms 以上。 */
export const VOICE_MIN_DURATION_MS = 300

/**
 * 静音线：-50 dBFS。
 *
 * 换算：`10 ** (-50 / 20) ≈ 0.00316`（满量程 1）。取这个值是因为它明显低于正常说话
 * （通常 -20 到 -30 dBFS），又高于设备底噪（通常 -60 dBFS 以下）：判成静音的都是真没说，
 * 判成正常的都能识别。写成魔数（比如 0.01）会把轻声说话一起判成静音。
 */
export const VOICE_SILENCE_PEAK = 0.00316

/** 单次录音的默认上限（秒）。到点自动停止并走正常结束路径，不报错。 */
export const VOICE_MAX_SECONDS_DEFAULT = 120

/**
 * DeepSeek 官方语音识别的路径，挂在 `https://api.deepseek.com` 下。
 *
 * 为什么写死在 core：这条路径不是「用户可以随便填的端点」——它和 OpenAI 兼容那套的
 * `/audio/transcriptions` 是两条不同的协议（字段名、响应形状、计费方式都不同）。
 */
export const VOICE_DEEPSEEK_PATH = '/v1/tools/asr'

/**
 * DeepSeek 官方接口的硬限制：单次 120 秒、8 MiB。
 *
 * 两个数字来自服务端文档口径（DSH 的 `speech-to-text-deepseek` 也照这两个卡），超了直接
 * 400 / 413。界面在录音到点自动停止，这里只是回应「为什么是 120 秒」。
 */
export const VOICE_DEEPSEEK_MAX_SECONDS = 120
export const VOICE_DEEPSEEK_MAX_BYTES = 8 * 1024 * 1024

/**
 * 火山引擎大模型流式语音识别的双向流端点与缺省资源 id。
 *
 * 照着火山的 WebSocket 二进制协议（`wss://openspeech.bytedance.com/api/v3/sauc/bigmodel`：
 * 4 字节帧头 + 可选序号 + 4 字节长度 + payload，gzip 压缩的 JSON `full client request`，
 * 之后是 `audio only` 的裸 PCM 帧）。资源 id 选按时长计费的 `duration` 档；
 * 用户买了并发包时可在 `voice.resourceId` 里改成 `volc.bigasr.sauc.concurrent`。
 */
export const VOICE_VOLCENGINE_URL = 'wss://openspeech.bytedance.com/api/v3/sauc/bigmodel'
export const VOICE_VOLCENGINE_RESOURCE_ID = 'volc.bigasr.sauc.duration'

/** 采集侧统计。`allZero` 与 `peak` 分开报，因为「没收到声音」和「声音太小」的修法不同。 */
export interface VoiceCaptureStats {
  /** 本次录音的峰值电平，满量程 1。 */
  peak: number
  durationMs: number
  /** 交给宿主的 PCM 字节数（不含 WAV 头）。 */
  bytes: number
  /** 采集到的采样值是不是全是 0。 */
  allZero: boolean
}

/** 判定用的阈值，测试与设置页可以覆盖。 */
export interface VoiceCaptureLimits {
  minDurationMs?: number
  silencePeak?: number
  maxDurationMs?: number
}

/**
 * 录完之后的预检：能不能拿去识别。
 *
 * 判定顺序是有讲究的：
 *   1. **先看时长**。点了就松手（200ms）无论有没有声音，说「说话时间太短」都比
 *      「没收到麦克风声音」有用——后者会把人引去查设备，而设备是好的。
 *   2. 再看是不是数字静音：这一档才是真·设备/权限问题。
 *   3. 最后看峰值：有声音但太轻。
 *
 * @returns 不能识别时的原因；可以识别返回 null（不上传这三种情况，省一次请求）
 */
export function classifyCapture(
  stats: VoiceCaptureStats,
  limits: VoiceCaptureLimits = {},
): VoiceErrorCode | null {
  const minDuration = limits.minDurationMs ?? VOICE_MIN_DURATION_MS
  const silence = limits.silencePeak ?? VOICE_SILENCE_PEAK
  const maxDuration = limits.maxDurationMs ?? VOICE_MAX_SECONDS_DEFAULT * 1000
  if (stats.bytes <= 0 || stats.durationMs < minDuration) return 'audio_too_short'
  if (stats.allZero) return 'silent'
  if (stats.peak < silence) return 'quiet'
  if (stats.durationMs > maxDuration) return 'audio_too_long'
  return null
}

export type VoiceLanguage = 'zh' | 'en'

/**
 * 识别通道：`deepseek` 走 DeepSeek 官方接口，`openai` 走任意 OpenAI 兼容端点。
 *
 * 为什么放在 core：配置归一（宿主、设置页）与请求发起（`packages/voice`）两边都要写这个名字，
 * 各写一份字符串迟早对不上。
 */
export type VoiceChannel = 'deepseek' | 'openai' | 'volcengine' | 'local'

/**
 * 波形竖条的音量档位（0..1）：照 ZCode 的 dBFS 映射，-50 dBFS 以下为 0，-10 dBFS 以上为 1。
 *
 * 为什么不用线性幅度 `peak * k`：麦克风收到的轻声说话峰值常在 0.005~0.02，线性下几乎
 * 看不出高度变化（一排点像死的）；dB 尺度把这段低音量拉开，-26 dBFS（0.05）就有 0.6 档。
 * 下界与 `VOICE_SILENCE_PEAK` 同一条线（-50 dBFS），保证「判成静音」的正好是最低一档。
 */
export function voiceWaveLevel(peak: number): number {
  if (!(peak > 0)) return 0
  return Math.min(1, Math.max(0, (20 * Math.log10(peak) + 50) / 40))
}

/**
 * 界面语言 → 识别语言。
 *
 * 只取中文与英文两档：这两档覆盖现有界面的全部语言，而端点对语言码的接受度差别很大
 * （有的只要 `zh`，有的只认 `zh-CN`），统一发两字母码最稳。
 */
export function resolveVoiceLanguage(uiLanguage: string): VoiceLanguage {
  return uiLanguage.trim().toLowerCase().startsWith('zh') ? 'zh' : 'en'
}

/**
 * `getUserMedia` 抛出的 DOMException.name → 分类。
 *
 * 名字是浏览器规范的一部分（不是文案），所以可以稳定映射；不认识的一律 `failed`。
 *
 * 注意 `AbortError` 的来历：它只应从 **getUserMedia** 冒上来（设备拔掉、被系统中断），
 * 这里归 `device_busy`。录音 worklet 加载失败抛的也是 AbortError，但那一条现在被页面包成
 * `VoiceCaptureError`（见 ui-composer 的 voice.ts），**不会走到这里**——上一版正是因为它
 * 走到这里，才把「模块没加载起来」显示成「麦克风被占用」。
 */
export function classifyGetUserMediaError(name: string): VoiceErrorCode {
  switch (name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return 'permission_denied'
    case 'NotFoundError':
    case 'OverconstrainedError':
      return 'device_missing'
    case 'NotReadableError':
    case 'AbortError':
      return 'device_busy'
    default:
      return 'failed'
  }
}

/**
 * HTTP 状态 → 分类。
 *
 * `status` 缺省表示请求根本没到端点（DNS、断网、超时、代理），那是 `network` 而不是 `failed`：
 * 前者让人去查网络，后者让人去查配置，两者的修法完全不同。
 */
export function classifyHttpStatus(status: number | undefined): VoiceErrorCode {
  if (status === undefined) return 'network'
  if (status === 401 || status === 403) return 'unauthorized'
  if (status === 402) return 'quota_exceeded'
  // 404 单独一类：重试没有意义，能做的只有换通道或改端点。上一版把它混进 `failed`，
  // 前端于是显示了「请重试」——用户照做一万次也还是 404。
  if (status === 404) return 'endpoint_missing'
  if (status === 400 || status === 413) return 'invalid_audio'
  if (status === 408 || status === 504) return 'timeout'
  if (status === 429 || status === 503) return 'rate_limited'
  if (status >= 500) return 'unavailable'
  return 'failed'
}

/**
 * 端点返回的文本能不能用。
 *
 * 只有空白字符也判 `no_speech`：端点偶尔对一段纯噪声回一个空格或换行，直接插进输入框
 * 就是一个看不见的空行。
 */
export function normalizeTranscript(text: string): { text: string; empty: boolean } {
  const trimmed = text.trim()
  return { text: trimmed, empty: trimmed === '' }
}

/**
 * 给 PCM 数据前面拼一个 44 字节的 WAV 头（16kHz 单声道 16 位）。
 *
 * 为什么自己拼而不是用 `MediaRecorder`：它给的是 WebM/Opus 容器，不少兼容网关不认；
 * 而 WAV 是所有转写端点都接受的最小公约数。头是常量，只有两处长度要按数据算：
 * RIFF 的块长度 = 36 + 数据长度，data 的块长度 = 数据长度。
 *
 * @param dataBytes - PCM 数据的字节数（16 位采样，所以是采样数的两倍）
 * @returns 44 字节的头；调用方把它和 PCM 拼起来就是完整文件
 */
export function buildWavHeader(dataBytes: number): Uint8Array {
  const header = new Uint8Array(VOICE_WAV_HEADER_BYTES)
  const view = new DataView(header.buffer)
  const writeAscii = (offset: number, text: string): void => {
    for (let index = 0; index < text.length; index += 1) {
      header[offset + index] = text.charCodeAt(index)
    }
  }
  const channels = 1
  const bitsPerSample = 16
  const byteRate = VOICE_SAMPLE_RATE * channels * (bitsPerSample / 8)
  const blockAlign = channels * (bitsPerSample / 8)
  writeAscii(0, 'RIFF')
  view.setUint32(4, 36 + dataBytes, true)
  writeAscii(8, 'WAVE')
  writeAscii(12, 'fmt ')
  view.setUint32(16, 16, true) // fmt 块长度
  view.setUint16(20, 1, true) // 1 = 未压缩 PCM
  view.setUint16(22, channels, true)
  view.setUint32(24, VOICE_SAMPLE_RATE, true)
  view.setUint32(28, byteRate, true)
  view.setUint16(32, blockAlign, true)
  view.setUint16(34, bitsPerSample, true)
  writeAscii(36, 'data')
  view.setUint32(40, dataBytes, true)
  return header
}

// ── 录音 worklet（宿主伺服、页面加载） ─────────────────────────────────────

/**
 * 录音 worklet 的地址（同源路径）。
 *
 * 为什么不再用 Blob URL：`audioWorklet.addModule()` 只接受**同源**（或 CORS 放行）的模块。
 * Chromium 对 `blob:` 与 `data:` 一律拒绝，实测都是 `AbortError: Unable to load a
 * worklet's module.`；页面 CSP 的 `script-src 'self'` 也不放行这两种来源。所以源码由
 * 宿主经这个路径原样伺服，页面只记地址——一份源码、一条同源通道。
 */
export const VOICE_WORKLET_PATH = '/worklet/pcm-capture.js'

/**
 * 录音 worklet 的源码（宿主原样发出，不打包、不转译）。
 *
 * 为什么住在 core：宿主是唯一能给出同源 URL 的一方，源码必须放在它够得着的地方；
 * 页面只拿 {@link VOICE_WORKLET_PATH}。这一份是纯字符串，不 import 任何东西，
 * 与 `buildWavHeader` 同一档零依赖（探针能直接读它验内容）。
 *
 * 逻辑与 `core/voice.ts` 的其它部分同源：16kHz、单声道、Int16、每
 * {@link VOICE_CHUNK_SAMPLES} 个采样一块（100ms）。`flush` 消息把不足一块的尾块也吐出来，
 * 否则停止录音会截掉最后一个音节。
 *
 * 探针契约：`scripts/voice-test.mjs` 断言它含 `registerProcessor("dsc-pcm-capture"` 与
 * 正确的块长；`/worklet/pcm-capture.js` 逐字节返回这段字符串。
 */
export const VOICE_WORKLET_SOURCE = `
class DscPcmCapture extends AudioWorkletProcessor {
  constructor() {
    super()
    this.buffer = new Int16Array(${String(VOICE_CHUNK_SAMPLES)})
    this.offset = 0
    this.peak = 0
    this.running = true
    this.port.onmessage = (event) => {
      if (event.data !== "flush" || !this.running) return
      this.running = false
      if (this.offset > 0) this.post(this.buffer.slice(0, this.offset))
      this.port.postMessage({ type: "flushed" })
    }
  }
  post(samples) {
    const bytes = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength).slice()
    this.port.postMessage({ type: "audio", bytes, peak: this.peak }, [bytes.buffer])
    this.peak = 0
  }
  process(inputs) {
    if (!this.running) return false
    const channels = inputs[0]
    if (!channels || channels.length === 0) return true
    const length = channels[0].length
    for (let i = 0; i < length; i++) {
      let value = 0
      for (let c = 0; c < channels.length; c++) value += channels[c][i]
      value /= channels.length
      const abs = value < 0 ? -value : value
      if (abs > this.peak) this.peak = abs
      const clamped = value > 1 ? 1 : value < -1 ? -1 : value
      this.buffer[this.offset++] = clamped < 0 ? clamped * 32768 : clamped * 32767
      if (this.offset === ${String(VOICE_CHUNK_SAMPLES)}) {
        this.post(this.buffer)
        this.buffer = new Int16Array(${String(VOICE_CHUNK_SAMPLES)})
        this.offset = 0
      }
    }
    return true
  }
}
registerProcessor("dsc-pcm-capture", DscPcmCapture)
`
