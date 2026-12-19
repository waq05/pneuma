/**
 * 本地识别的输入校验（宿主与 worker 共用，纯函数、零依赖）。
 *
 * 只接受 16kHz 单声道 16 位 PCM WAV——这正是 `core/voice.ts` 的 `buildWavHeader` 与页面
 * 录音链路产出的格式。在碰原生识别器之前先把坏输入挡下来：坏 WAV 会把 ONNX Runtime 的
 * 解码器带进异常路径，报错也更难懂。
 *
 * @module @pneuma/local-asr/input
 */
import { LOCAL_ASR_LANGUAGES, type LocalAsrLanguage } from '@pneuma/runtime/contract.js'

/** 输入不合法（可恢复：worker 保持加载，返回 400 给宿主）。 */
export class LocalAsrInputError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'LocalAsrInputError'
  }
}

/** 语言提示是否受支持。 */
export function isLocalAsrLanguage(value: string): value is LocalAsrLanguage {
  return (LOCAL_ASR_LANGUAGES as readonly string[]).includes(value)
}

/** 校验通过的 WAV 信息（推理只需要 data 区间）。 */
export interface ValidatedWave {
  /** 音频时长（秒）。 */
  durationSeconds: number
  /** data 块在字节数组里的起始偏移。 */
  dataOffset: number
  /** data 块的字节数（偶数）。 */
  dataLength: number
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  let text = ''
  for (let index = 0; index < length; index += 1) text += String.fromCharCode(bytes[offset + index] ?? 0)
  return text
}

/**
 * 校验一段 WAV，返回 data 区间。
 *
 * @throws LocalAsrInputError 不是 16kHz 单声道 16 位 PCM WAV、或超过字节上限
 */
export function validateInput(audio: Uint8Array, language: string, maxAudioBytes: number): ValidatedWave {
  if (!isLocalAsrLanguage(language)) throw new LocalAsrInputError(`不支持的语言提示：${language}`)
  if (audio.byteLength > maxAudioBytes) {
    throw new LocalAsrInputError(`录音超过本地识别的大小上限（${String(maxAudioBytes)} 字节）`)
  }
  if (audio.byteLength < 44) throw new LocalAsrInputError('音频太短，不是完整的 WAV 文件')
  if (ascii(audio, 0, 4) !== 'RIFF' || ascii(audio, 8, 4) !== 'WAVE') {
    throw new LocalAsrInputError('音频不是 WAV 格式（缺少 RIFF/WAVE 头）')
  }
  const view = new DataView(audio.buffer, audio.byteOffset, audio.byteLength)
  let format: { audioFormat: number; channels: number; sampleRate: number; bitsPerSample: number } | null = null
  let dataOffset = -1
  let dataLength = 0
  let offset = 12
  while (offset + 8 <= audio.byteLength) {
    const id = ascii(audio, offset, 4)
    const size = view.getUint32(offset + 4, true)
    const body = offset + 8
    if (body > audio.byteLength) break
    if (id === 'fmt ') {
      if (size < 16 || body + 16 > audio.byteLength) throw new LocalAsrInputError('WAV 的 fmt 块不完整')
      format = {
        audioFormat: view.getUint16(body, true),
        channels: view.getUint16(body + 2, true),
        sampleRate: view.getUint32(body + 4, true),
        bitsPerSample: view.getUint16(body + 14, true),
      }
    } else if (id === 'data') {
      const available = audio.byteLength - body
      // 有些编码器把 data 长度写成 0 或超过文件尾；按实际可用字节收，空 data 才是坏输入。
      const declared = size === 0 || size > available ? available : size
      dataOffset = body
      dataLength = declared - (declared % 2)
      if (dataLength <= 0) throw new LocalAsrInputError('WAV 里没有可识别的音频数据')
      break
    }
    const next = body + size + (size % 2)
    if (next <= offset) break
    offset = next
  }
  if (format === null) throw new LocalAsrInputError('WAV 缺少 fmt 块')
  if (dataOffset < 0 || dataLength <= 0) throw new LocalAsrInputError('WAV 缺少 data 块')
  if (format.audioFormat !== 1) throw new LocalAsrInputError('只支持未压缩 PCM WAV')
  if (format.channels !== 1) throw new LocalAsrInputError('只支持单声道 WAV')
  if (format.sampleRate !== 16000) throw new LocalAsrInputError('只支持 16kHz 采样的 WAV')
  if (format.bitsPerSample !== 16) throw new LocalAsrInputError('只支持 16 位采样的 WAV')
  return {
    durationSeconds: dataLength / 2 / 16000,
    dataOffset,
    dataLength,
  }
}
