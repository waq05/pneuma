/**
 * 阿里云百炼 Qwen-Omni-Realtime 的 WebSocket 会话适配器（宿主侧）。
 *
 * ## 为什么放宿主
 *
 * API key 只在宿主进程（`DASHSCOPE_API_KEY`），不进渲染层；WebSocket 由宿主持有，
 * 音频块/图片帧经界面方法送进来，服务端事件归一成统一的 {@link LiveRealtimeEvent}
 * 经 `dsc/live-event` → SSE `event: live` 推回界面。胶囊、叠加层、koffi 安全执行不需要
 * 认识 Qwen 的协议细节。
 *
 * ## 协议要点（按百炼 Qwen-Omni-Realtime 文档）
 *
 * - 连接：`wss://{WorkspaceId}.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime?model=...`
 *   （WorkspaceId 为空时退到 `wss://dashscope.aliyuncs.com/api-ws/v1/realtime?model=...`），
 *   头 `Authorization: Bearer <DASHSCOPE_API_KEY>`。
 * - 客户端事件：`session.update`、`input_audio_buffer.append`（PCM16 16k 单声道 base64）、
 *   `input_image_buffer.append`（JPEG base64，建议 1fps、≤190KB 原图）、
 *   `input_audio_buffer.commit`/`clear`、`response.create`/`cancel`、
 *   `conversation.item.create`（文字输入 / `function_call_output`）。
 * - 服务端事件：`session.created/updated`、`input_audio_buffer.speech_started/stopped`、
 *   `conversation.item.input_audio_transcription.*`、`response.audio_transcript.*`、
 *   `response.audio.delta/done`、`response.text.*`、`response.output_item.*`、
 *   `response.function_call_arguments.*`、`response.done`、`error`。
 * - 工具：`session.tools` 里声明 `live_computer`（复用回退规划器的工具 schema），
 *   模型发起 function call → 宿主安全/确认/koffi 执行 → `function_call_output` 回填 →
 *   `response.create` 继续。
 *
 * 测试可注入 `socketFactory`（假 socket），不连真实网络。
 *
 * @module @pneuma/live-computer/qwen-realtime
 */
import { WebSocket } from 'ws'
import type { LiveAnnotation, LivePoint, LiveRealtimeEvent, LiveScreenRect } from '@pneuma/runtime/contract.js'
import type { LiveComputerConfig } from './config.js'
import { liveToolDefinition } from './planner.js'
import { ANNOTATION_TYPES } from './safety.js'

/** 测试/运行时都认的最小 socket 形状（`ws` 的 WebSocket 满足）。 */
export interface QwenSocketLike {
  readyState: number
  /** 待发送缓冲字节数；超过背压阈值时丢弃新帧（可选，假 socket 可省略）。 */
  readonly bufferedAmount?: number
  send(data: string): void
  close(code?: number, reason?: string): void
  on(event: 'open' | 'message' | 'close' | 'error', listener: (...args: unknown[]) => void): unknown
  removeAllListeners?(): unknown
}

export type QwenSocketFactory = (
  url: string,
  options: { headers: Record<string, string> },
) => QwenSocketLike

/** 一次工具调用（模型发起，宿主负责执行/确认并回填结果）。 */
export interface QwenToolCall {
  callId: string
  name: string
  arguments: string
  /** 会话当前记得的主屏物理矩形（最近一次 `liveRealtimeImage`）。 */
  screen: LiveScreenRect | null
}

export interface QwenRealtimeOptions {
  config: LiveComputerConfig
  apiKey: string
  instructions: string
  onEvent: (event: LiveRealtimeEvent) => void
  onToolCall: (call: QwenToolCall) => void | Promise<void>
  socketFactory?: QwenSocketFactory
  /** 连接超时（毫秒，默认 15s；测试可调小）。 */
  connectTimeoutMs?: number
  /**
   * 会话用途：`computer` = 实时看屏全双工会话；`wake` = 唤醒词监听（纯文本、手动 commit
   * 音频片段、只收转写事件，不声明工具也不自动触发模型回复）。
   */
  mode?: 'computer' | 'wake'
}

/** 生成 Qwen WebSocket 地址（设置可覆盖模板）。 */
export function qwenRealtimeUrl(config: LiveComputerConfig, model: string): string {
  const encoded = encodeURIComponent(model)
  const template = config.qwenWsTemplate.trim()
  if (template !== '') {
    return template
      .replaceAll('{workspaceId}', encodeURIComponent(config.qwenWorkspaceId.trim()))
      .replaceAll('{model}', encoded)
  }
  const workspace = config.qwenWorkspaceId.trim()
  if (workspace !== '') {
    return `wss://${encodeURIComponent(workspace)}.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime?model=${encoded}`
  }
  return `wss://dashscope.aliyuncs.com/api-ws/v1/realtime?model=${encoded}`
}

/** 把工具定义压成 Qwen/OpenAI realtime 的 function 工具形状。 */
function qwenTool(): Record<string, unknown> {
  const definition = liveToolDefinition()
  const fn = (definition.function ?? {}) as Record<string, unknown>
  return {
    type: 'function',
    name: typeof fn.name === 'string' ? fn.name : 'live_computer',
    description: typeof fn.description === 'string' ? fn.description : '实时看屏的一步输出',
    parameters: fn.parameters ?? { type: 'object', properties: {} },
  }
}

/** 组装 `session.update` 的会话配置。 */
export function qwenSessionUpdate(
  config: LiveComputerConfig,
  instructions: string,
  model: string,
  mode: 'computer' | 'wake' = 'computer',
): Record<string, unknown> {
  const voice = config.realtimeVoice.trim() || 'Tina'
  const audio = {
    input: {
      format: {
        type: 'pcm',
        sample_rate: 16000,
        sample_format: 's16le',
        channels: 1,
        packing: 'interleaved',
        channel_layout: 'mono',
      },
    },
    output: {
      voice,
      format: { type: 'pcm', sample_rate: 24000 },
    },
  }
  if (mode === 'wake') {
    // 唤醒监听：不自动出话（turn_detection=null），界面按本地 VAD 分段 append + commit；
    // 服务端只做输入音频转写，宿主据此匹配唤醒词。
    return {
      type: 'session.update',
      session: {
        modalities: ['text'],
        instructions,
        voice,
        audio,
        turn_detection: null,
        input_audio_transcription: { model: 'qwen3-asr-flash-realtime' },
        ...(model === '' ? {} : {}),
      },
    }
  }
  return {
    type: 'session.update',
    session: {
      modalities: ['text', 'audio'],
      instructions,
      voice,
      audio,
      turn_detection: {
        type: 'server_vad',
        threshold: 0.5,
        prefix_padding_ms: 300,
        silence_duration_ms: 800,
      },
      input_audio_transcription: { model: 'qwen3-asr-flash-realtime' },
      tools: [qwenTool()],
      tool_choice: 'auto',
      ...(model === '' ? {} : {}),
    },
  }
}

/** 图像 base64 上限（190KB JPEG 编码后约 253.4KB，低于 250KiB；/api/invoke 的 liveRealtimeImage 规格为 400KB JSON）。 */
export const MAX_IMAGE_BASE64 = 250 * 1024

/** socket 待发送缓冲超过此值时丢弃新的上行帧（音频每 100ms 一块，避免无界堆积）。 */
export const MAX_SOCKET_BUFFERED_BYTES = 256 * 1024

/** 把服务端事件名映射成统一事件（未识别的返回 null）。 */
export function normalizeQwenEvent(
  raw: Record<string, unknown>,
  at = Date.now(),
): LiveRealtimeEvent | null {
  const type = typeof raw['type'] === 'string' ? raw['type'] : ''
  const textOf = (value: unknown): string => (typeof value === 'string' ? value : '')
  switch (type) {
    case 'input_audio_buffer.speech_started':
      return { type: 'speech-started', at }
    case 'input_audio_buffer.speech_stopped':
      return { type: 'speech-stopped', at }
    case 'conversation.item.input_audio_transcription.delta': {
      const delta = textOf(raw['delta']) || textOf(raw['text']) || textOf(raw['stash'])
      return delta === '' ? null : { type: 'user-transcript', delta, at }
    }
    case 'conversation.item.input_audio_transcription.completed': {
      const final = textOf(raw['transcript']) || textOf(raw['text'])
      return { type: 'user-transcript', text: final, final: true, at }
    }
    case 'response.audio_transcript.delta':
    case 'response.text.delta': {
      const delta = textOf(raw['delta']) || textOf(raw['text'])
      return delta === '' ? null : { type: 'assistant-delta', delta, at }
    }
    case 'response.audio_transcript.done':
    case 'response.text.done': {
      const final = textOf(raw['transcript']) || textOf(raw['text'])
      return { type: 'assistant-done', text: final, final: true, at }
    }
    case 'response.audio.delta': {
      const audio = textOf(raw['delta'])
      return audio === '' ? null : { type: 'audio-delta', audio, sampleRate: 24000, at }
    }
    case 'response.audio.done':
      return { type: 'audio-done', at }
    case 'error': {
      const error = raw['error']
      const message =
        typeof error === 'string'
          ? error
          : error !== null && typeof error === 'object'
            ? textOf((error as Record<string, unknown>)['message']) ||
              JSON.stringify(error).slice(0, 500)
            : '实时会话返回错误'
      return { type: 'error', error: message, message, at }
    }
    case 'response.done': {
      const response = raw['response']
      const usage =
        response !== null && typeof response === 'object'
          ? (response as Record<string, unknown>)['usage']
          : undefined
      return { type: 'usage', usage, at }
    }
    default:
      return null
  }
}

/** 把图片 base64 数据规范化（去掉 data URL 前缀、拒绝超限）。 */
export function sanitizeImageBase64(raw: string): string {
  const trimmed = raw.trim()
  const comma = trimmed.startsWith('data:') ? trimmed.indexOf(',') : -1
  const body = comma >= 0 ? trimmed.slice(comma + 1) : trimmed
  if (body === '' || !/^[A-Za-z0-9+/=]+$/.test(body)) throw new Error('图片数据不是合法的 base64')
  if (body.length > MAX_IMAGE_BASE64) throw new Error('图片超过 250KB base64 上限：请压缩到 720P 以下再发')
  return body
}

/** 校验音频 base64（100ms 16k PCM16 ≈ 4.3KB base64；上限 64KB）。 */
export function sanitizeAudioBase64(raw: string): string {
  const body = raw.trim()
  if (body === '' || body.length > 64 * 1024 || !/^[A-Za-z0-9+/=]+$/.test(body)) {
    throw new Error('音频块不是合法的 base64 或超过 64KB 上限')
  }
  return body
}

function clampUnitNumber(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  return Math.min(1000, Math.max(0, Math.round(value)))
}

/** 把流式里解析出的局部对象收成安全标注（与 safety.parseAnnotation 同口径，允许 ink 只有 1 个点）。 */
function sanitizePartialAnnotation(rec: Record<string, unknown>): LiveAnnotation | null {
  const rawType = typeof rec['type'] === 'string' ? rec['type'].trim() : ''
  if (!(ANNOTATION_TYPES as readonly string[]).includes(rawType)) return null
  const type = rawType as LiveAnnotation['type']
  const annotation: LiveAnnotation = { type }
  for (const key of ['x', 'y', 'width', 'height', 'toX', 'toY'] as const) {
    const value = clampUnitNumber(rec[key])
    if (value !== undefined) annotation[key] = value
  }
  if (typeof rec['text'] === 'string' && rec['text'] !== '') annotation.text = rec['text'].slice(0, 500)
  if (typeof rec['color'] === 'string' && /^#[0-9a-fA-F]{6}$/.test(rec['color'])) annotation.color = rec['color']
  if (type === 'ink') {
    const rawPoints = Array.isArray(rec['points']) ? rec['points'] : []
    const points: LivePoint[] = []
    for (const item of rawPoints.slice(0, 200)) {
      if (item === null || typeof item !== 'object') continue
      const point = item as Record<string, unknown>
      const x = clampUnitNumber(point['x'])
      const y = clampUnitNumber(point['y'])
      if (x !== undefined && y !== undefined) points.push({ x, y })
    }
    if (points.length === 0) return null
    annotation.points = points
    return annotation
  }
  if (type === 'box' || type === 'rect') {
    if (annotation.width === undefined || annotation.height === undefined || annotation.width <= 0 || annotation.height <= 0) {
      return null
    }
  }
  if (type === 'line' || type === 'arrow') {
    if (annotation.x === undefined || annotation.y === undefined || annotation.toX === undefined || annotation.toY === undefined) {
      return null
    }
  }
  if (type === 'text' || type === 'label') {
    if (annotation.text === undefined) return null
  }
  return annotation
}

/** 解析流式工具参数里的单个对象；完整对象走 JSON.parse，未闭合对象做容错提取。 */
function parsePartialObject(piece: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(piece)
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    // 未闭合的流式片段：走下面的容错提取
  }
  const typeMatch = /"type"\s*:\s*"([a-zA-Z_]+)"/.exec(piece)
  if (typeMatch === null || typeMatch[1] === undefined) return null
  const rec: Record<string, unknown> = { type: typeMatch[1].toLowerCase() }
  for (const key of ['x', 'y', 'width', 'height', 'toX', 'toY'] as const) {
    const match = new RegExp(`"${key}"\\s*:\\s*(-?\\d+(?:\\.\\d+)?)`).exec(piece)
    if (match !== null && match[1] !== undefined) rec[key] = Number(match[1])
  }
  const textMatch = /"text"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(piece)
  if (textMatch !== null && textMatch[1] !== undefined) {
    try {
      rec['text'] = JSON.parse(`"${textMatch[1]}"`) as string
    } catch {
      rec['text'] = textMatch[1]
    }
  }
  const colorMatch = /"color"\s*:\s*"(#[0-9a-fA-F]{6})"/.exec(piece)
  if (colorMatch !== null && colorMatch[1] !== undefined) rec['color'] = colorMatch[1]
  if (rec['type'] === 'ink') {
    const points: LivePoint[] = []
    const pair = /"x"\s*:\s*(-?\d+(?:\.\d+)?)\s*,\s*"y"\s*:\s*(-?\d+(?:\.\d+)?)/g
    let match: RegExpExecArray | null = pair.exec(piece)
    while (match !== null && points.length < 200) {
      const x = clampUnitNumber(Number(match[1]))
      const y = clampUnitNumber(Number(match[2]))
      if (x !== undefined && y !== undefined) points.push({ x, y })
      match = pair.exec(piece)
    }
    if (points.length > 0) rec['points'] = points
  }
  return rec
}

/**
 * 从流式累积的 live_computer 参数里提取“当前已能看见”的标注（供流式墨迹/标注预览）。
 * 只做预览用：不完整/非法项直接跳过，最终结果仍以完整参数解析为准。
 */
export function extractPartialAnnotations(raw: string): LiveAnnotation[] {
  if (typeof raw !== 'string' || raw === '') return []
  const keyIndex = raw.indexOf('"annotations"')
  if (keyIndex < 0) return []
  const start = raw.indexOf('[', keyIndex)
  if (start < 0) return []
  const pieces: string[] = []
  let depth = 0
  let inString = false
  let escape = false
  let objectStart = -1
  for (let index = start + 1; index < raw.length; index += 1) {
    const ch = raw[index]
    if (inString) {
      if (escape) escape = false
      else if (ch === '\\') escape = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      continue
    }
    if (ch === '{') {
      if (depth === 0) objectStart = index
      depth += 1
      continue
    }
    if (ch === '}') {
      depth -= 1
      if (depth === 0 && objectStart >= 0) {
        pieces.push(raw.slice(objectStart, index + 1))
        objectStart = -1
        if (pieces.length >= 40) break
      } else if (depth < 0) {
        break
      }
      continue
    }
    if (ch === ']' && depth === 0) break
  }
  if (objectStart >= 0 && pieces.length < 40) pieces.push(raw.slice(objectStart))
  const annotations: LiveAnnotation[] = []
  for (const piece of pieces) {
    const rec = parsePartialObject(piece)
    if (rec === null) continue
    const annotation = sanitizePartialAnnotation(rec)
    if (annotation !== null) annotations.push(annotation)
  }
  return annotations
}

export class QwenRealtimeSession {
  private socket: QwenSocketLike | null = null
  private opened = false
  private closed = false
  private updatedSent = false
  private ready = false
  private audioSeen = false
  private responseActive = false
  private assistantSpeaking = false
  private lastScreen: LiveScreenRect | null = null
  private readonly callArgs = new Map<string, { callId: string; name: string; args: string }>()
  private readonly handledCalls = new Set<string>()
  private readonly model: string
  private connectTimer: ReturnType<typeof setTimeout> | null = null
  private previewJson = ''
  private previewAt = 0
  private droppedAudioChunks = 0
  private lastDropNoticeAt = 0

  constructor(private readonly options: QwenRealtimeOptions) {
    this.model = options.config.realtimeModel.trim() || 'qwen3.8-omni-flash-realtime'
  }

  get state(): 'idle' | 'connecting' | 'ready' | 'closed' | 'error' {
    if (this.closed) return 'closed'
    if (this.ready) return 'ready'
    return this.opened ? 'connecting' : 'connecting'
  }

  get screen(): LiveScreenRect | null {
    return this.lastScreen
  }

  /** 因上行背压丢弃的音频块数（宿主状态与诊断用）。 */
  get audioDropped(): number {
    return this.droppedAudioChunks
  }

  /** 别名：便于外部按 `droppedAudio` 读取同一计数。 */
  get droppedAudio(): number {
    return this.droppedAudioChunks
  }

  /** 建立 WebSocket 连接；收到 session.created 后发 session.update。同步构造失败时抛错并补 closed 事件。 */
  connect(): void {
    if (this.socket !== null) return
    const url = qwenRealtimeUrl(this.options.config, this.model)
    const factory: QwenSocketFactory =
      this.options.socketFactory ??
      ((target, init) => new WebSocket(target, { headers: init.headers }) as unknown as QwenSocketLike)
    let socket: QwenSocketLike
    try {
      socket = factory(url, { headers: { Authorization: `Bearer ${this.options.apiKey}` } })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.emit({ type: 'error', error: message, message, at: Date.now() })
      this.finish(message)
      throw new Error(message)
    }
    this.socket = socket
    // 连接/会话配置超时：服务端迟迟不回 session.updated 时不能无限停在「正在连接模型」
    const timeoutMs = this.options.connectTimeoutMs ?? 15_000
    this.connectTimer = setTimeout(() => {
      this.connectTimer = null
      if (this.closed || this.ready) return
      const seconds = Math.max(1, Math.round(timeoutMs / 1000))
      const message = `连接实时模型超时（${String(seconds)} 秒）：请检查网络、模型名与百炼服务状态`
      this.emit({ type: 'error', error: message, message, at: Date.now() })
      this.close('连接超时')
    }, timeoutMs)
    ;(this.connectTimer as { unref?: () => void }).unref?.()
    socket.on('open', () => {
      if (this.closed) return
      this.opened = true
      // 有些服务端不会先发 session.created；兜底建连后直接发一次 session.update
      this.flushUpdate()
    })
    socket.on('message', (data: unknown) => {
      this.onRawMessage(data)
    })
    socket.on('error', (error: unknown) => {
      if (this.closed) return
      const message = error instanceof Error ? error.message : String(error)
      this.emit({ type: 'error', error: message, message, at: Date.now() })
    })
    socket.on('close', (code: unknown, reason: unknown) => {
      if (this.closed) return
      this.finish(`连接关闭${typeof code === 'number' ? `（${String(code)}）` : ''}${reason ? `：${String(reason)}` : ''}`)
    })
  }

  private emit(event: LiveRealtimeEvent): void {
    try {
      this.options.onEvent(event)
    } catch {
      // 事件消费者抛错不影响会话
    }
  }

  private socketBackpressured(socket: QwenSocketLike): boolean {
    const buffered = socket.bufferedAmount
    return typeof buffered === 'number' && Number.isFinite(buffered) && buffered > MAX_SOCKET_BUFFERED_BYTES
  }

  private recordDroppedAudio(socket: QwenSocketLike): void {
    this.droppedAudioChunks += 1
    const now = Date.now()
    if (now - this.lastDropNoticeAt < 5000) return
    this.lastDropNoticeAt = now
    const bufferedKb = Math.round(((socket.bufferedAmount ?? 0) / 1024) * 10) / 10
    this.emit({
      type: 'log',
      message: `实时音频上行拥塞：已丢弃 ${String(this.droppedAudioChunks)} 块音频（socket 缓冲 ${String(bufferedKb)}KB）`,
      at: now,
    })
  }

  private sendRaw(payload: Record<string, unknown>): boolean {
    const socket = this.socket
    if (socket === null || socket.readyState !== 1) return false
    if (this.socketBackpressured(socket)) return false
    try {
      socket.send(JSON.stringify(payload))
      return true
    } catch {
      return false
    }
  }

  private flushUpdate(): void {
    if (this.updatedSent) return
    this.updatedSent = true
    this.sendRaw(
      qwenSessionUpdate(
        this.options.config,
        this.options.instructions,
        this.model,
        this.options.mode ?? 'computer',
      ),
    )
  }

  private onRawMessage(data: unknown): void {
    if (this.closed) return
    let text = ''
    if (typeof data === 'string') text = data
    else if (data instanceof Buffer) text = data.toString('utf8')
    else if (data instanceof ArrayBuffer) text = Buffer.from(data).toString('utf8')
    else if (ArrayBuffer.isView(data)) text = Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8')
    if (text === '') return
    let raw: Record<string, unknown>
    try {
      const parsed: unknown = JSON.parse(text)
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return
      raw = parsed as Record<string, unknown>
    } catch {
      return
    }
    const type = typeof raw['type'] === 'string' ? raw['type'] : ''
    if (type === 'session.created') {
      this.flushUpdate()
      return
    }
    if (type === 'session.updated') {
      if (!this.ready) {
        this.ready = true
        this.clearConnectTimer()
        this.emit({ type: 'ready', message: `已连接 ${this.model}`, at: Date.now() })
      }
      return
    }
    if (type === 'response.created') {
      this.responseActive = true
      return
    }
    if (type === 'input_audio_buffer.speech_started') {
      // 用户开始说话：打断当前回复，清掉本地播放（界面侧也监听 speech-started）
      if (this.responseActive) this.sendRaw({ type: 'response.cancel' })
      const now = Date.now()
      this.setAssistantSpeaking(false, now)
      this.emit({ type: 'speech-started', at: now })
      this.emit({ type: 'voice-activity', active: true, source: 'user', at: now })
      return
    }
    if (type === 'input_audio_buffer.speech_stopped') {
      const now = Date.now()
      this.emit({ type: 'speech-stopped', at: now })
      this.emit({ type: 'voice-activity', active: false, source: 'user', at: now })
      return
    }
    if (type === 'response.output_item.added' || type === 'response.output_item.done') {
      this.onOutputItem(raw, type === 'response.output_item.done')
      return
    }
    if (type === 'response.function_call_arguments.delta' || type === 'response.function_call_arguments.done') {
      this.onFunctionArgs(raw, type.endsWith('.done'))
      return
    }
    if (type === 'response.audio.delta') {
      this.setAssistantSpeaking(true)
    } else if (type === 'response.audio.done') {
      this.setAssistantSpeaking(false)
    }
    if (type === 'response.done') {
      this.responseActive = false
      this.setAssistantSpeaking(false)
    }
    const normalized = normalizeQwenEvent(raw)
    if (normalized !== null) this.emit(normalized)
  }

  /** 助手音频开/停的统一语音活动事件（只在状态变化时推送）。 */
  private setAssistantSpeaking(active: boolean, at = Date.now()): void {
    if (this.assistantSpeaking === active) return
    this.assistantSpeaking = active
    this.emit({ type: 'voice-activity', active, source: 'assistant', at })
  }

  private onOutputItem(raw: Record<string, unknown>, done: boolean): void {
    const item = raw['item']
    if (item === null || typeof item !== 'object') return
    const record = item as Record<string, unknown>
    if (record['type'] !== 'function_call') return
    const itemId = typeof record['id'] === 'string' ? record['id'] : ''
    const callId =
      (typeof record['call_id'] === 'string' && record['call_id']) ||
      (typeof raw['call_id'] === 'string' ? raw['call_id'] : '') ||
      itemId
    const name = typeof record['name'] === 'string' ? record['name'] : ''
    const args = typeof record['arguments'] === 'string' ? record['arguments'] : ''
    if (itemId === '' && callId === '') return
    const key = itemId || callId
    if (args !== '') this.callArgs.set(key, { callId, name, args })
    if (done) {
      const entry = this.callArgs.get(key) ?? { callId, name, args }
      if (entry.args !== '') this.fireToolCall(entry.callId, entry.name, entry.args)
      this.callArgs.delete(key)
    }
  }

  private onFunctionArgs(raw: Record<string, unknown>, done: boolean): void {
    const itemId = typeof raw['item_id'] === 'string' ? raw['item_id'] : ''
    const callId = typeof raw['call_id'] === 'string' ? raw['call_id'] : ''
    if (itemId === '' && callId === '') return
    const key = itemId || callId
    const current = this.callArgs.get(key) ?? {
      callId: callId || itemId,
      name: typeof raw['name'] === 'string' ? raw['name'] : '',
      args: '',
    }
    const delta = raw['delta'] ?? raw['arguments']
    if (typeof delta === 'string') current.args += delta
    if (typeof raw['name'] === 'string' && raw['name'] !== '') current.name = raw['name']
    this.callArgs.set(key, current)
    if (done) {
      this.callArgs.delete(key)
      this.fireToolCall(current.callId, current.name, current.args)
    } else {
      this.maybeEmitPreview(current.args)
    }
  }

  /** 函数参数流式到达时，尽可能早地把已闭合/未闭合的标注预览推给界面。 */
  private maybeEmitPreview(args: string): void {
    const now = Date.now()
    if (now - this.previewAt < 60) return
    const annotations = extractPartialAnnotations(args)
    if (annotations.length === 0) return
    const json = JSON.stringify(annotations)
    if (json === this.previewJson) return
    this.previewAt = now
    this.previewJson = json
    this.emit({ type: 'annotations-preview', annotations, at: now })
  }

  private fireToolCall(callId: string, name: string, args: string): void {
    const key = callId || `${name}:${args.slice(0, 32)}`
    if (this.handledCalls.has(key)) return
    this.handledCalls.add(key)
    this.previewJson = ''
    this.previewAt = 0
    void Promise.resolve(
      this.options.onToolCall({
        callId: callId || key,
        name: name || 'live_computer',
        arguments: args,
        screen: this.lastScreen,
      }),
    ).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      this.emit({ type: 'error', error: message, message, at: Date.now() })
    })
  }

  /** 记录主屏矩形（随图片帧一起送来；无图时也可由外部设置）。 */
  setScreen(screen: LiveScreenRect): void {
    this.lastScreen = screen
  }

  /** 送一块 PCM16 16k 单声道音频（base64）。socket 缓冲超阈值时丢弃并计数。 */
  sendAudio(audioBase64: string): void {
    if (this.closed) return
    const audio = sanitizeAudioBase64(audioBase64)
    const socket = this.socket
    if (socket === null || socket.readyState !== 1) return
    if (this.socketBackpressured(socket)) {
      this.recordDroppedAudio(socket)
      return
    }
    if (!this.sendRaw({ type: 'input_audio_buffer.append', audio })) {
      if (this.socket !== null && this.socket.readyState === 1 && this.socketBackpressured(this.socket)) {
        this.recordDroppedAudio(this.socket)
      }
      return
    }
    this.audioSeen = true
  }

  /** 提交当前输入音频缓冲（唤醒模式手动 VAD 分段用，配合 `turn_detection: null`）。 */
  commitAudioBuffer(): void {
    if (this.closed) return
    this.sendRaw({ type: 'input_audio_buffer.commit' })
  }

  /**
   * 送一帧 JPEG（base64）；服务端要求发送图片前至少发过一次音频，
   * 麦克风不可用/静音时先补一块 100ms 静音 PCM，保证纯文字会话也能看屏。
   */
  sendImage(imageBase64: string, screen?: LiveScreenRect): void {
    if (this.closed) return
    if (screen !== undefined) this.lastScreen = screen
    const image = sanitizeImageBase64(imageBase64)
    if (!this.audioSeen) {
      const silent = Buffer.alloc(3200).toString('base64')
      if (!this.sendRaw({ type: 'input_audio_buffer.append', audio: silent })) return
      this.audioSeen = true
    }
    this.sendRaw({ type: 'input_image_buffer.append', image })
  }

  /** 发一条文字用户消息并请求回复。 */
  sendText(text: string): void {
    if (this.closed) return
    const clean = text.trim().slice(0, 20_000)
    if (clean === '') return
    this.sendRaw({
      type: 'conversation.item.create',
      item: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: clean }],
      },
    })
    this.requestResponse()
  }

  /** 发送一条上下文更新消息（进入会话上下文，不主动触发一次回复）。 */
  sendContext(text: string): void {
    if (this.closed) return
    const clean = text.trim().slice(0, 10_000)
    if (clean === '') return
    this.sendRaw({
      type: 'conversation.item.create',
      item: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: clean }],
      },
    })
  }

  /** 请求模型生成一次回复（工具结果回填 / 手动模式后使用）。 */
  requestResponse(): void {
    if (this.closed) return
    this.responseActive = true
    this.sendRaw({ type: 'response.create' })
  }

  /** 取消当前回复（用户打断时）。 */
  cancelResponse(): void {
    if (this.closed) return
    if (!this.responseActive) return
    this.responseActive = false
    this.setAssistantSpeaking(false)
    this.sendRaw({ type: 'response.cancel' })
  }

  /** 回填一次 function call 的结果，并请模型继续。 */
  sendToolOutput(callId: string, output: unknown): void {
    if (this.closed) return
    const text = typeof output === 'string' ? output : JSON.stringify(output ?? null)
    this.sendRaw({
      type: 'conversation.item.create',
      item: {
        type: 'function_call_output',
        call_id: callId,
        output: text.slice(0, 20_000),
      },
    })
    this.requestResponse()
  }

  /** 只回填工具结果，不主动请求下一次回复（确认挂起/拒绝等场景）。 */
  sendToolOutputOnly(callId: string, output: unknown): void {
    if (this.closed) return
    const text = typeof output === 'string' ? output : JSON.stringify(output ?? null)
    this.sendRaw({
      type: 'conversation.item.create',
      item: {
        type: 'function_call_output',
        call_id: callId,
        output: text.slice(0, 20_000),
      },
    })
  }

  /** 主动关闭连接并收尾。 */
  close(reason = '用户停止'): void {
    if (this.closed) return
    const socket = this.socket
    this.socket = null
    try {
      socket?.close(1000, reason)
    } catch {
      // 已断开
    }
    this.finish(reason)
  }

  private clearConnectTimer(): void {
    if (this.connectTimer === null) return
    clearTimeout(this.connectTimer)
    this.connectTimer = null
  }

  private finish(reason: string): void {
    if (this.closed) return
    this.clearConnectTimer()
    this.closed = true
    this.socket = null
    this.ready = false
    this.responseActive = false
    this.assistantSpeaking = false
    this.callArgs.clear()
    this.previewJson = ''
    this.previewAt = 0
    this.emit({ type: 'closed', message: reason, at: Date.now() })
  }
}
