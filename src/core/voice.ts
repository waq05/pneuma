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
  if (status === 429) return 'rate_limited'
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

/**
 * 每个错误码对应的界面文案键。
 *
 * 键名集中在一处，界面只做 `t(VOICE_MESSAGE_KEY[code])`：加一个错误码时编译器会逼着
 * 这里补一行，而不是等到用户看见一句空白。
 */
export const VOICE_MESSAGE_KEY: Readonly<Record<VoiceErrorCode, string>> = {
  unconfigured: 'voice.error.unconfigured',
  network: 'voice.error.network',
  unauthorized: 'voice.error.unauthorized',
  rate_limited: 'voice.error.rateLimited',
  unavailable: 'voice.error.unavailable',
  no_speech: 'voice.error.noSpeech',
  silent: 'voice.error.silent',
  quiet: 'voice.error.quiet',
  audio_too_short: 'voice.error.tooShort',
  audio_too_long: 'voice.error.tooLong',
  permission_denied: 'voice.error.permissionDenied',
  device_missing: 'voice.error.deviceMissing',
  device_busy: 'voice.error.deviceBusy',
  failed: 'voice.error.failed',
}

/** 哪些错误该带一个「去设置」的动作（配错端点 / 密钥）。 */
export function voiceErrorNeedsSettings(code: VoiceErrorCode): boolean {
  return code === 'unconfigured' || code === 'unauthorized'
}
