/**
 * 转写引擎：一次请求，把一段 WAV 换成一句文本。
 *
 * ## 两条通道，一份请求骨架
 *
 * - `deepseek`（缺省）：DeepSeek 官方的 `POST /v1/tools/asr`，multipart 单字段 `file`，
 *   回 `{ text, duration_ms }`。这是 DSH 云端模式用的同一条路，凭据就是 `config.yaml`
 *   里 `deepseek` 端点的那个 key，用户不再需要第二套配置。
 * - `openai`：任意 OpenAI 兼容端点的 `POST <baseUrl>/audio/transcriptions`——whisper-1、
 *   gpt-4o-transcribe 与国内多数兼容网关都认这一条。
 *
 * 两条路只在「请求怎么拼、响应怎么读」上不同，超时、取消、错误分类共用一套：少写一份
 * 就少一处漂移。
 *
 * ## 为什么 DeepSeek 那条不用 FormData
 *
 * 上传被提前取消时，undici 的 FormData 写入流程会产生未处理的 rejection（DSH 踩过，
 * 见其 `speech-to-text-deepseek/src/audio.ts` 的注释）。手拼 multipart 只有三段字节，
 * 换掉一个只在取消路径上炸的东西，值。
 *
 * @module @pneuma/voice/engine
 */
import { randomUUID } from 'node:crypto'
import {
  classifyHttpStatus,
  normalizeTranscript,
  VOICE_DEEPSEEK_PATH,
  type VoiceChannel,
  type VoiceErrorCode,
} from '@pneuma/runtime/core/voice.js'

/** 带分类的失败：`code` 进日志，`message` 直接给用户看（宿主侧的错误一律中文原文）。 */
export class VoiceEngineError extends Error {
  readonly code: VoiceErrorCode

  constructor(code: VoiceErrorCode, message: string) {
    super(message)
    this.name = 'VoiceEngineError'
    this.code = code
  }
}

/** 每个分类给用户看的那句话（`core/voice.ts` 的 `VOICE_MESSAGE_KEY` 是界面侧的键，这里是宿主侧原文）。 */
const MESSAGE: Readonly<Record<VoiceErrorCode, string>> = {
  unconfigured: '还没配好语音识别：请在设置里选一个通道',
  network: '连不上语音识别服务，请检查网络或代理',
  unauthorized: '语音识别端点拒绝了这个密钥',
  quota_exceeded: '语音识别额度用完了，请充值或换一个通道',
  endpoint_missing: '这个端点没有语音识别接口，请换一个通道',
  invalid_audio: '这段录音服务不认（可能太长或格式不对），请重新录',
  timeout: '语音识别太久没有回应，请稍后重试',
  rate_limited: '语音识别繁忙，请稍后再试',
  unavailable: '语音识别服务暂时不可用，请稍后再试',
  no_speech: '没有识别到内容，请靠近麦克风再说一次',
  silent: '没有收到麦克风声音，请检查权限或输入设备',
  quiet: '没有检测到声音，请检查麦克风是否静音或离得太远',
  audio_too_short: '说话时间太短，请重试',
  audio_too_long: '录音太长，请分段再说',
  permission_denied: '没有麦克风权限',
  device_missing: '没有检测到麦克风',
  device_busy: '麦克风被占用，无法打开',
  failed: '语音识别失败，请重试',
}

/** 按分类造一个给用户看的错误。 */
export function voiceFailure(code: VoiceErrorCode, detail?: string): VoiceEngineError {
  const base = MESSAGE[code]
  return new VoiceEngineError(code, detail === undefined || detail === '' ? base : `${base}（${detail}）`)
}

/** 一次转写的入参。 */
export interface TranscribeRequest {
  /** 走哪条通道（缺省 `deepseek`）。 */
  channel: VoiceChannel
  /**
   * 端点根，不带结尾斜杠。
   *
   * `deepseek` 是 DeepSeek 的 origin（`https://api.deepseek.com`）；`openai` 是
   * `config.yaml` 里那个 provider 的 `baseURL`（通常带 `/v1`）。
   */
  baseUrl: string
  apiKey: string
  /** `openai` 通道必填；`deepseek` 通道忽略（服务自己决定模型）。 */
  model?: string
  /** 识别语言提示。`deepseek` 通道不发（服务自动判断）。 */
  language?: 'zh' | 'en'
  /** 完整 WAV 字节（含 44 字节头，16kHz 单声道 16 位）。 */
  audio: Buffer
  /** 超时（毫秒）：批量转写要等整段处理完，比实时那套宽松。 */
  timeoutMs?: number
  signal?: AbortSignal
}

/** 两条通道各自的缺省超时：DeepSeek 的服务端在 30 秒内一定有结论。 */
const DEFAULT_TIMEOUT_MS: Readonly<Record<VoiceChannel, number>> = {
  deepseek: 30_000,
  openai: 60_000,
  // 实时通道与本地通道不走这里（`transcribeAudio` 只被云端批量通道调用）；占位让类型表完整。
  volcengine: 30_000,
  local: 120_000,
}

/**
 * 发一次转写请求。
 *
 * @throws VoiceEngineError（分类见 `core/voice.ts`）
 */
export async function transcribeAudio(request: TranscribeRequest): Promise<{ text: string }> {
  if (request.channel === 'local') {
    throw voiceFailure('unconfigured', '本地通道在 voice 插件里直接调用 local-asr 服务，不走这里')
  }
  return request.channel === 'deepseek' ? transcribeDeepSeek(request) : transcribeOpenAi(request)
}

/** 请求失败时统一读一小段响应体：服务给的那句话比状态码有用，但不能整段塞进界面。 */
async function readErrorDetail(response: Response): Promise<string> {
  const body = await response.text().catch(() => '')
  return `${String(response.status)}${body === '' ? '' : ` ${body.slice(0, 120)}`}`
}

/**
 * 发一次 HTTP 请求，把「用户取消」与「太久没回来」分开报。
 *
 * Node 的 fetch 没有 timeout 选项，所以要自己收：同一个 controller 同时管两件事，
 * 外部 signal 一到就把内部 controller 也 abort 掉，然后统一从 catch 里分辨是哪一种。
 */
async function send(request: TranscribeRequest, url: string, init: Omit<RequestInit, 'signal'>): Promise<Response> {
  const controller = new AbortController()
  const timeoutMs = request.timeoutMs ?? DEFAULT_TIMEOUT_MS[request.channel]
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const forwardAbort = (): void => controller.abort()
  request.signal?.addEventListener('abort', forwardAbort, { once: true })
  try {
    return await fetch(url, { ...init, signal: controller.signal })
  } catch (error) {
    if (request.signal?.aborted === true) throw voiceFailure('failed', '已取消')
    if (controller.signal.aborted) {
      throw voiceFailure('timeout', `超过 ${String(Math.round(timeoutMs / 1000))} 秒没有回应`)
    }
    throw voiceFailure('network', error instanceof Error ? error.message : String(error))
  } finally {
    clearTimeout(timer)
    request.signal?.removeEventListener('abort', forwardAbort)
  }
}

/**
 * 读响应体里的 `text` 字段，归一成一句话。
 *
 * 两条通道的响应形状不同（`deepseek` 多一个 `duration_ms`），但「拿 text」这一步相同：
 * 少了它就报「端点没有返回 JSON」，不是去猜服务商。
 */
async function readTranscript(response: Response): Promise<{ text: string }> {
  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    throw voiceFailure('failed', '端点没有返回 JSON')
  }
  const raw = typeof (payload as { text?: unknown } | null)?.text === 'string'
    ? ((payload as { text: string }).text)
    : ''
  const normalized = normalizeTranscript(raw)
  // 空白文本要明确报「没识别到内容」：直接插进输入框就是一个看不见的空行。
  if (normalized.empty) throw voiceFailure('no_speech')
  return { text: normalized.text }
}

/**
 * DeepSeek 官方通道：`POST <origin>/v1/tools/asr`，multipart 单字段 `file`。
 *
 * 不重试、不发语言、不选模型——三条都是服务的约定：没有幂等键（重发就是重复计费）、
 * 语言由服务自动判断、模型是固定的。
 */
async function transcribeDeepSeek(request: TranscribeRequest): Promise<{ text: string }> {
  const endpoint = `${request.baseUrl.replace(/\/+$/, '')}${VOICE_DEEPSEEK_PATH}`
  const boundary = `pneuma-voice-${randomUUID()}`
  const body = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="speech.wav"\r\nContent-Type: audio/wav\r\n\r\n`,
    ),
    request.audio,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ])
  const response = await send(request, endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${request.apiKey}`,
      'content-type': `multipart/form-data; boundary=${boundary}`,
    },
    body,
  })
  if (!response.ok) throw voiceFailure(classifyHttpStatus(response.status), await readErrorDetail(response))
  return readTranscript(response)
}

/**
 * OpenAI 兼容通道：`POST <baseUrl>/audio/transcriptions`，FormData 带 file / model / language。
 *
 * Blob 用 `audio/wav` 声明类型：有些网关按 part 的 content-type 挑解码器，缺了会被拒。
 * `response_format=json`：`verbose_json` 各家字段不一致，我们只要那句话。
 */
async function transcribeOpenAi(request: TranscribeRequest): Promise<{ text: string }> {
  const endpoint = `${request.baseUrl.replace(/\/+$/, '')}/audio/transcriptions`
  const form = new FormData()
  form.set('file', new Blob([new Uint8Array(request.audio)], { type: 'audio/wav' }), 'speech.wav')
  form.set('model', request.model ?? '')
  if (request.language !== undefined) form.set('language', request.language)
  form.set('response_format', 'json')
  const response = await send(request, endpoint, {
    method: 'POST',
    headers: { Authorization: `Bearer ${request.apiKey}` },
    body: form,
  })
  if (!response.ok) throw voiceFailure(classifyHttpStatus(response.status), await readErrorDetail(response))
  return readTranscript(response)
}
