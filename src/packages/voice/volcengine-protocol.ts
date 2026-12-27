/**
 * 火山引擎大模型流式语音识别的协议编解码（纯函数，单测逐字节钉住）。
 *
 * 协议（见火山「大模型流式语音识别」文档）：
 *
 * ```text
 * 4 字节帧头：
 *   byte0 = 协议版本(高 4 位) | 头长度(低 4 位，单位 4 字节；版本 1 时为 0b0001)
 *   byte1 = 消息类型(高 4 位) | flags(低 4 位)
 *           消息类型：0b0001 full client request / 0b0010 audio only /
 *                     0b1001 full server response / 0b1111 error
 *           flags：0b0000 无序号 / 0b0001 序号正 / 0b0010 尾包无序号 / 0b0011 序号（负包）
 *   byte2 = 序列化(高 4 位：0 raw / 1 JSON) | 压缩(低 4 位：0 无 / 1 gzip)
 *   byte3 = 保留 0
 * 之后：
 *   序号（flags 为 0b0001 / 0b0011 时才有，4 字节大端）
 *   payload 长度（4 字节无符号大端）
 *   payload
 * ```
 *
 * 为什么单独一个模块：帧格式错一个位服务端就断连或返回 45000001，本地看不出原因；
 * 这里把「怎么拼 / 怎么拆」做成零 I/O 的纯函数，探针和单测能逐字段核对，WS 那一层
 * 只负责收发。
 *
 * @module @pneuma/voice/volcengine-protocol
 */
import { gunzipSync, gzipSync } from 'node:zlib'

/** 消息类型（byte1 高 4 位）。 */
export const VOLC_MESSAGE = {
  /** 客户端发一次：带 JSON 配置（模型、格式、标点等）。 */
  fullClientRequest: 0b0001,
  /** 客户端反复发：一段裸 PCM 音频。 */
  audioOnly: 0b0010,
  /** 服务端回：识别结果（JSON）。 */
  fullServerResponse: 0b1001,
  /** 服务端回：错误帧（4 字节错误码 + 错误文本）。 */
  error: 0b1111,
} as const

/** flags（byte1 低 4 位）。 */
export const VOLC_FLAGS = {
  none: 0b0000,
  positiveSequence: 0b0001,
  lastNoSequence: 0b0010,
  lastSequence: 0b0011,
} as const

const PROTOCOL_VERSION = 0b0001
const HEADER_WORDS = 0b0001

/**
 * 拼一个火山二进制帧。
 *
 * @param messageType - 见 {@link VOLC_MESSAGE}
 * @param flags - 见 {@link VOLC_FLAGS}
 * @param serialization - 0 = raw（音频），1 = JSON
 * @param compression - 0 = 不压缩，1 = gzip
 * @param payload - 负载（已按 serialization / compression 处理好）
 * @param sequence - 有序号时填（4 字节有符号大端；负包传负数）
 */
export function encodeVolcFrame(options: {
  messageType: number
  flags: number
  serialization: 0 | 1
  compression: 0 | 1
  payload: Buffer
  sequence?: number
}): Buffer {
  const header = Buffer.alloc(4)
  header[0] = (PROTOCOL_VERSION << 4) | HEADER_WORDS
  header[1] = ((options.messageType & 0x0f) << 4) | (options.flags & 0x0f)
  header[2] = ((options.serialization & 0x0f) << 4) | (options.compression & 0x0f)
  header[3] = 0
  const parts: Buffer[] = [header]
  if (options.flags === VOLC_FLAGS.positiveSequence || options.flags === VOLC_FLAGS.lastSequence) {
    const sequence = Buffer.alloc(4)
    sequence.writeInt32BE(options.sequence ?? 0, 0)
    parts.push(sequence)
  }
  const size = Buffer.alloc(4)
  size.writeUInt32BE(options.payload.length, 0)
  parts.push(size, options.payload)
  return Buffer.concat(parts)
}

/**
 * 初始的 full client request：JSON 配置 + gzip。
 *
 * `audio` 字段按协议声明 16kHz / 16bit / 单声道 / pcm（裸 PCM）；`request` 里开标点、
 * ITN 与 `show_utterances`（后续用来判断断句），`result_type: 'full'` 让每次回复的
 * `result.text` 都是当前完整文本——界面要的就是整段替换。
 *
 * `language` 只在 `nostream` 模式下被协议支持，双向流这里不发（由服务端识别语种）。
 */
export function encodeVolcStartFrame(options: { uid?: string } = {}): Buffer {
  const body = {
    user: { uid: options.uid ?? 'pneuma' },
    audio: { format: 'pcm', codec: 'raw', rate: 16000, bits: 16, channel: 1 },
    request: {
      model_name: 'bigmodel',
      enable_itn: true,
      enable_punc: true,
      show_utterances: true,
      result_type: 'full',
    },
  }
  const payload = gzipSync(Buffer.from(JSON.stringify(body)))
  return encodeVolcFrame({
    messageType: VOLC_MESSAGE.fullClientRequest,
    flags: VOLC_FLAGS.none,
    serialization: 1,
    compression: 1,
    payload,
  })
}

/**
 * 音频帧：`audio only`、裸 PCM、不压缩。
 *
 * 中间包 flags 为 `0b0000`（无序号）；最后一包用 `0b0010`（尾包无序号）。
 */
export function encodeVolcAudioFrame(pcm: Uint8Array, last = false): Buffer {
  return encodeVolcFrame({
    messageType: VOLC_MESSAGE.audioOnly,
    flags: last ? VOLC_FLAGS.lastNoSequence : VOLC_FLAGS.none,
    serialization: 0,
    compression: 0,
    payload: Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength),
  })
}

/** 解出来的一帧服务端消息。 */
export interface VolcServerFrame {
  /** 4 位消息类型。 */
  messageType: number
  /** 4 位 flags。 */
  flags: number
  /** 有序号时的序号；无序号的帧为 undefined。 */
  sequence?: number
  /** 解压、反序列化后的 JSON（解析失败时为 undefined）。 */
  json?: unknown
  /** 原始 payload（解压后）。 */
  payload: Buffer
  /** 服务端错误帧里的错误码与文本（只对 `error` 帧有值）。 */
  error?: { code: number; message: string }
  /** 这一帧是不是收尾帧（服务端用 `0b0011` 或 `0b0010` 标尾包）。 */
  last: boolean
}

/**
 * 拆一个服务端帧。
 *
 * @throws 帧太短或头长度非法时抛错（调用方按「服务端协议错误」处理）
 */
export function decodeVolcFrame(data: Buffer): VolcServerFrame {
  if (data.length < 4) throw new Error('火山帧太短：不足 4 字节帧头')
  const headerBytes = (data[0]! & 0x0f) * 4
  if (headerBytes < 4 || data.length < headerBytes) throw new Error(`火山帧头长度非法：${String(headerBytes)}`)
  const messageType = (data[1]! >> 4) & 0x0f
  const flags = data[1]! & 0x0f
  const serialization = (data[2]! >> 4) & 0x0f
  const compression = data[2]! & 0x0f
  let offset = headerBytes
  let sequence: number | undefined
  if (flags === VOLC_FLAGS.positiveSequence || flags === VOLC_FLAGS.lastSequence) {
    if (data.length < offset + 4) throw new Error('火山帧缺少序号')
    sequence = data.readInt32BE(offset)
    offset += 4
  }
  if (data.length < offset + 4) throw new Error('火山帧缺少负载长度')
  const size = data.readUInt32BE(offset)
  offset += 4
  if (data.length < offset + size) throw new Error('火山帧负载长度超出实际字节')
  let payload = data.subarray(offset, offset + size)
  if (compression === 1 && payload.length > 0) payload = gunzipSync(payload)

  if (messageType === VOLC_MESSAGE.error) {
    let code = 0
    let message = ''
    if (payload.length >= 4) {
      code = payload.readUInt32BE(0)
      message = payload.subarray(4).toString('utf8').trim()
    } else {
      message = payload.toString('utf8').trim()
    }
    return { messageType, flags, sequence, payload, error: { code, message }, last: true }
  }
  const json =
    serialization === 1 && payload.length > 0
      ? (() => {
          try {
            return JSON.parse(payload.toString('utf8')) as unknown
          } catch {
            return undefined
          }
        })()
      : undefined
  return {
    messageType,
    flags,
    sequence,
    json,
    payload,
    last: flags === VOLC_FLAGS.lastSequence || flags === VOLC_FLAGS.lastNoSequence,
  }
}

/** 服务端 JSON 里这一帧的识别文本（`result.text`，缺了就用 utterances 拼）。 */
export function volcResultText(json: unknown): string | undefined {
  if (typeof json !== 'object' || json === null) return undefined
  const result = (json as { result?: unknown }).result
  if (typeof result !== 'object' || result === null) return undefined
  const record = result as { text?: unknown; utterances?: unknown }
  if (typeof record.text === 'string') return record.text
  if (Array.isArray(record.utterances)) {
    return record.utterances
      .map((item) => (typeof item === 'object' && item !== null ? String((item as { text?: unknown }).text ?? '') : ''))
      .join('')
  }
  return undefined
}
