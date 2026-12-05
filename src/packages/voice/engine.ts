/**
 * 转写引擎：一次 multipart 请求，把一段 WAV 换成一句文本。
 *
 * 走的协议是 OpenAI 兼容的 `POST <baseUrl>/audio/transcriptions`——whisper-1、
 * gpt-4o-transcribe 与国内多数兼容网关都认这一条。选它而不是实时 WebSocket 的理由写在
 * 设计稿 §4.1：numa 没有自己的 ASR 服务，实时协议要连 VAD、断句、部分结果合并一起做。
 *
 * 这一层只做「发请求 + 把各种失败归成一句人话」，不做编排（取消票据、附件解析在 index.ts）。
 *
 * @module @pneuma/voice/engine
 */
import { classifyHttpStatus, normalizeTranscript, type VoiceErrorCode } from '@pneuma/runtime/core/voice.js'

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
  unconfigured: '还没配好语音识别：请在设置里选一个端点与转写模型',
  network: '连不上语音识别服务，请检查网络或代理',
  unauthorized: '语音识别端点拒绝了这个密钥',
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
  baseUrl: string
  apiKey: string
  model: string
  language?: 'zh' | 'en'
  /** WAV 字节（16kHz 单声道 16 位）。 */
  audio: Buffer
  /** 超时（毫秒）：批量转写要等整段处理完，比实时那套宽松。 */
  timeoutMs?: number
  signal?: AbortSignal
}

/**
 * 发一次转写请求。
 *
 * @throws VoiceEngineError（分类见 `core/voice.ts`）
 */
export async function transcribeAudio(request: TranscribeRequest): Promise<{ text: string }> {
  const endpoint = `${request.baseUrl.replace(/\/+$/, '')}/audio/transcriptions`
  const form = new FormData()
  // Blob 用 `audio/wav` 声明类型：有些网关按 part 的 content-type 挑解码器，缺了会被拒。
  form.set('file', new Blob([new Uint8Array(request.audio)], { type: 'audio/wav' }), 'speech.wav')
  form.set('model', request.model)
  if (request.language !== undefined) form.set('language', request.language)
  // 只认 json：`verbose_json` 各家字段不一致，我们只要那句话。
  form.set('response_format', 'json')

  let response: Response
  // 超时自己收：Node 的 fetch 没有 timeout 选项。同一个 controller 同时管「用户取消」与
  // 「太久没回来」——外部 signal 一到就把内部 controller 也 abort 掉，然后统一从 catch 里
  // 分辨是哪一种（aborted 时看外部 signal 的状态）。
  const controller = new AbortController()
  const timeoutMs = request.timeoutMs ?? 60_000
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const forwardAbort = (): void => controller.abort()
  request.signal?.addEventListener('abort', forwardAbort, { once: true })
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers: { Authorization: `Bearer ${request.apiKey}` },
      body: form,
      signal: controller.signal,
    })
  } catch (error) {
    if (request.signal?.aborted === true) throw voiceFailure('failed', '已取消')
    if (controller.signal.aborted) throw voiceFailure('network', `超过 ${String(Math.round(timeoutMs / 1000))} 秒没有回应`)
    throw voiceFailure('network', error instanceof Error ? error.message : String(error))
  } finally {
    clearTimeout(timer)
    request.signal?.removeEventListener('abort', forwardAbort)
  }
  if (!response.ok) {
    const body = await response.text().catch(() => '')
    throw voiceFailure(classifyHttpStatus(response.status), `${String(response.status)}${body === '' ? '' : ` ${body.slice(0, 120)}`}`)
  }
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
