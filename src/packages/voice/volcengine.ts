/**
 * 火山引擎实时语音识别的 WebSocket 会话（宿主侧）。
 *
 * 职责只有一件：把页面送来的 100ms PCM 块按火山协议转发出去，把服务端回的
 * 全量文本快照解出来。协议细节与帧编解码在 `volcengine-protocol.ts`（纯函数，可单测）；
 * 这里管连接生命周期、开始前的音频排队、超时与错误分类。
 *
 * 三个容易踩的点：
 *   1. **`started` 之前的音频先排队**：点击按钮就开始采集，而 WS 握手要几百毫秒；
 *      这段开头的话不能丢（ZCode 的 `voiceInputService.ts` 同一条纪律）。
 *   2. **尾包要等前面的块发完**：`finish()` 先 flush 队列，再发 `last` 尾包；否则服务端
 *      可能先收到尾包、把后面到的音频当成新会话而丢掉。
 *   3. **`finish()` 之后仍可能有 `partial`**：服务端要吐最终结果；只有 `last` 帧或错误
 *      才收尾，界面在此之前一直保持「识别中」。
 *
 * @module @pneuma/voice/volcengine
 */
import { randomUUID } from 'node:crypto'
import { WebSocket } from 'ws'
import { VOICE_VOLCENGINE_URL, type VoiceErrorCode } from '@pneuma/runtime/core/voice.js'
import { voiceFailure } from './engine.js'
import {
  decodeVolcFrame,
  encodeVolcAudioFrame,
  encodeVolcStartFrame,
  VOLC_MESSAGE,
  volcResultText,
} from './volcengine-protocol.js'

/** 连接实时识别服务要的凭据：新版控制台给 `apiKey`，旧版给 `appId` + `accessToken`。 */
export interface VolcengineAuth {
  appId?: string
  accessToken?: string
  apiKey?: string
  resourceId: string
}

/** 测试可注入的最小 socket 形状（缺省用 `ws` 的 WebSocket）。 */
export interface VolcSocketLike {
  on(event: 'open', listener: () => void): unknown
  on(event: 'message', listener: (data: unknown) => void): unknown
  on(event: 'error', listener: (error: Error) => void): unknown
  on(event: 'close', listener: (code: number, reason: Buffer | string) => void): unknown
  send(data: Buffer | string): void
  close(): void
}

export interface VolcengineSessionOptions {
  auth: VolcengineAuth
  /** 这次识别的票据（uuid）：写进 `X-Api-Request-Id`，日志与事件也按它对齐。 */
  requestId: string
  /** 端点覆盖（测试替身 / 私有化部署）；缺省火山官方双向流端点。 */
  url?: string
  /** 握手超时（毫秒）。 */
  connectTimeoutMs?: number
  /** 发了尾包后等最终结果的超时（毫秒）。 */
  finishTimeoutMs?: number
  /** 握手成功并发出开始帧（界面没必要等它，只用于日志与测试）。 */
  onStarted?: () => void
  /** 中间结果：当前完整文本快照（整段替换，不是增量）。 */
  onPartial: (text: string) => void
  /** 最终文本（可能为空串）。 */
  onFinal: (text: string) => void
  /** 失败（分类码 + 给用户看的一句话）。每种失败只回调一次。 */
  onError: (code: VoiceErrorCode, message: string) => void
  /** 测试注入：建一个 WS 连接。 */
  createSocket?: (url: string, headers: Record<string, string>) => VolcSocketLike
}

/** 按火山错误码归类：参数/空音频/格式错误和「稍后再试」分开。 */
export function mapVolcErrorCode(code: number): VoiceErrorCode {
  if (code === 45_000_002) return 'audio_too_short'
  if (code === 45_000_151) return 'invalid_audio'
  if (code === 45_000_001) return 'failed'
  if (code === 55_000_031) return 'unavailable'
  return 'failed'
}

/** HTTP 状态码（握手失败时 ws 的 error.message 里常带）→ 分类。 */
function classifySocketError(message: string): VoiceErrorCode {
  if (/\b401\b|\b403\b|unauthorized|forbidden/i.test(message)) return 'unauthorized'
  if (/\b429\b|rate.?limit/i.test(message)) return 'rate_limited'
  if (/\b5\d\d\b|unavailable/i.test(message)) return 'unavailable'
  return 'network'
}

function toBuffer(data: unknown): Buffer {
  if (Buffer.isBuffer(data)) return data
  if (Array.isArray(data)) return Buffer.concat(data.filter((item): item is Buffer => Buffer.isBuffer(item)))
  if (data instanceof ArrayBuffer) return Buffer.from(data)
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  return Buffer.from(String(data))
}

/** 一次实时识别会话。用 `start()` 发起，之后 `sendAudio()` / `finish()` / `abort()`。 */
export class VolcengineRealtimeSession {
  private readonly options: VolcengineSessionOptions
  private socket: VolcSocketLike | null = null
  /** WS 已开、开始帧已发（之后进来的音频才直接发）。 */
  private opened = false
  private finishRequested = false
  private lastSent = false
  private settled = false
  private readonly queue: Buffer[] = []
  private lastText = ''
  private connectTimer: ReturnType<typeof setTimeout> | null = null
  private finishTimer: ReturnType<typeof setTimeout> | null = null

  constructor(options: VolcengineSessionOptions) {
    this.options = options
  }

  /** 发起到火山的连接；结果走回调，本方法不抛错。 */
  start(): void {
    if (this.socket !== null || this.settled) return
    const url = this.options.url ?? VOICE_VOLCENGINE_URL
    const auth = this.options.auth
    const headers: Record<string, string> = {
      'X-Api-Resource-Id': auth.resourceId,
      'X-Api-Request-Id': this.options.requestId,
      'X-Api-Sequence': '-1',
      'X-Api-Connect-Id': randomUUID(),
    }
    if (auth.apiKey !== undefined && auth.apiKey !== '') {
      headers['X-Api-Key'] = auth.apiKey
    } else {
      headers['X-Api-App-Key'] = auth.appId ?? ''
      headers['X-Api-Access-Key'] = auth.accessToken ?? ''
    }
    const connectTimeoutMs = this.options.connectTimeoutMs ?? 10_000
    this.connectTimer = setTimeout(() => {
      this.fail('timeout', '连接超时')
    }, connectTimeoutMs)

    let socket: VolcSocketLike
    try {
      socket = this.options.createSocket !== undefined
        ? this.options.createSocket(url, headers)
        : (new WebSocket(url, { headers }) as unknown as VolcSocketLike)
    } catch (error) {
      this.fail(classifySocketError(error instanceof Error ? error.message : String(error)), error instanceof Error ? error.message : String(error))
      return
    }
    this.socket = socket
    socket.on('open', () => {
      if (this.settled) return
      if (this.connectTimer !== null) {
        clearTimeout(this.connectTimer)
        this.connectTimer = null
      }
      try {
        socket.send(encodeVolcStartFrame())
      } catch (error) {
        this.fail('network', error instanceof Error ? error.message : String(error))
        return
      }
      this.opened = true
      this.options.onStarted?.()
      this.flushQueue()
      if (this.finishRequested) this.sendLast()
    })
    socket.on('message', (data) => {
      if (this.settled) return
      this.handleFrame(toBuffer(data))
    })
    socket.on('error', (error) => {
      if (this.settled) return
      const message = error instanceof Error ? error.message : String(error)
      this.fail(classifySocketError(message), message)
    })
    socket.on('close', (code) => {
      if (this.settled) return
      // 已正常收到尾包会先 settle；走到这里说明连接在结果前断了。
      this.fail('network', `连接提前断开，代码 ${String(code)}`)
    })
  }

  /** 送一段 16kHz 单声道 PCM16LE；连接没建好就排队。 */
  sendAudio(pcm: Uint8Array): void {
    if (this.settled || this.finishRequested) return
    if (pcm.byteLength === 0) return
    const chunk = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength)
    if (!this.opened || this.socket === null) {
      this.queue.push(chunk)
      return
    }
    try {
      this.socket.send(encodeVolcAudioFrame(chunk))
    } catch (error) {
      this.fail('network', error instanceof Error ? error.message : String(error))
    }
  }

  /** 结束录音：发完排队的音频与尾包，等最终文本（经 `onFinal`）。 */
  finish(): void {
    if (this.settled || this.finishRequested) return
    this.finishRequested = true
    if (this.opened) {
      this.flushQueue()
      this.sendLast()
    }
  }

  /** 立刻取消：不再回调任何结果（页面按 Escape / 会话切换时用）。 */
  abort(): void {
    if (this.settled) return
    this.settled = true
    this.clearTimers()
    this.queue.length = 0
    this.closeSocket()
  }

  private flushQueue(): void {
    if (this.socket === null) return
    for (const chunk of this.queue.splice(0)) {
      try {
        this.socket.send(encodeVolcAudioFrame(chunk))
      } catch (error) {
        this.fail('network', error instanceof Error ? error.message : String(error))
        return
      }
    }
  }

  private sendLast(): void {
    if (this.lastSent || this.settled || this.socket === null) return
    this.lastSent = true
    try {
      this.socket.send(encodeVolcAudioFrame(new Uint8Array(0), true))
    } catch (error) {
      this.fail('network', error instanceof Error ? error.message : String(error))
      return
    }
    const finishTimeoutMs = this.options.finishTimeoutMs ?? 20_000
    this.finishTimer = setTimeout(() => {
      this.fail('timeout', '等待最终结果超时')
    }, finishTimeoutMs)
  }

  private handleFrame(data: Buffer): void {
    let frame: ReturnType<typeof decodeVolcFrame>
    try {
      frame = decodeVolcFrame(data)
    } catch (error) {
      this.fail('failed', `无法解析返回帧：${error instanceof Error ? error.message : String(error)}`)
      return
    }
    if (frame.messageType === VOLC_MESSAGE.error || frame.error !== undefined) {
      const code = frame.error?.code ?? 0
      const detail = frame.error?.message ?? ''
      this.fail(
        mapVolcErrorCode(code),
        `火山错误 ${String(code)}${detail === '' ? '' : `：${detail}`}`,
      )
      return
    }
    if (frame.messageType !== VOLC_MESSAGE.fullServerResponse) return
    const text = volcResultText(frame.json)
    if (frame.last) {
      const finalText = text ?? this.lastText
      this.settled = true
      this.clearTimers()
      this.closeSocket()
      this.options.onFinal(finalText)
      return
    }
    if (text === undefined || text === this.lastText) return
    this.lastText = text
    this.options.onPartial(text)
  }

  private fail(code: VoiceErrorCode, detail: string): void {
    if (this.settled) return
    this.settled = true
    this.clearTimers()
    this.queue.length = 0
    this.closeSocket()
    const error = voiceFailure(code, detail)
    this.options.onError(error.code, error.message)
  }

  private closeSocket(): void {
    const socket = this.socket
    this.socket = null
    if (socket === null) return
    try {
      socket.close()
    } catch {
      // 已经断开的 socket 再 close 不必报错
    }
  }

  private clearTimers(): void {
    if (this.connectTimer !== null) {
      clearTimeout(this.connectTimer)
      this.connectTimer = null
    }
    if (this.finishTimer !== null) {
      clearTimeout(this.finishTimer)
      this.finishTimer = null
    }
  }
}
