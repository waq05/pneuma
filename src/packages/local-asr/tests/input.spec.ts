/**
 * 本地识别输入校验：只接受 16kHz 单声道 16 位 PCM WAV，坏输入在碰原生模型前挡下。
 *
 * @module @pneuma/local-asr/tests/input.spec
 */
import { describe, expect, test } from 'vitest'
import { buildWavHeader } from '@pneuma/runtime/core/voice.js'
import { LocalAsrInputError, isLocalAsrLanguage, validateInput } from '../input.js'

function wav(pcm: Uint8Array): Uint8Array {
  const header = buildWavHeader(pcm.length)
  const out = new Uint8Array(header.length + pcm.length)
  out.set(header)
  out.set(pcm, header.length)
  return out
}

describe('validateInput', () => {
  test('标准 16k 单声道 16 位 WAV 通过并算出时长与 data 区间', () => {
    const pcm = new Uint8Array(32000) // 1 秒
    const wave = validateInput(wav(pcm), 'zh', 1024 * 1024)
    expect(wave.durationSeconds).toBeCloseTo(1, 3)
    expect(wave.dataOffset).toBe(44)
    expect(wave.dataLength).toBe(32000)
  })

  test('支持的语言提示与非法语言', () => {
    for (const language of ['auto', 'zh', 'en', 'yue', 'ja', 'ko']) {
      expect(isLocalAsrLanguage(language)).toBe(true)
      expect(() => validateInput(wav(new Uint8Array(3200)), language, 1024 * 1024)).not.toThrow()
    }
    expect(isLocalAsrLanguage('fr')).toBe(false)
    expect(() => validateInput(wav(new Uint8Array(3200)), 'fr', 1024 * 1024)).toThrow(LocalAsrInputError)
  })

  test('太短 / 非 WAV / 超过大小上限都被拒', () => {
    expect(() => validateInput(new Uint8Array(10), 'auto', 1024)).toThrow(/太短|WAV/)
    expect(() => validateInput(new Uint8Array(100), 'auto', 1024)).toThrow(/WAV/)
    expect(() => validateInput(wav(new Uint8Array(3200)), 'auto', 1000)).toThrow(/上限/)
  })

  test('双声道 / 44.1k / 8 位被拒', () => {
    const base = wav(new Uint8Array(3200))
    const badChannels = base.slice()
    new DataView(badChannels.buffer).setUint16(22, 2, true)
    expect(() => validateInput(badChannels, 'auto', 1024 * 1024)).toThrow(/单声道/)
    const badRate = base.slice()
    new DataView(badRate.buffer).setUint32(24, 44100, true)
    expect(() => validateInput(badRate, 'auto', 1024 * 1024)).toThrow(/16kHz/)
    const badBits = base.slice()
    new DataView(badBits.buffer).setUint16(34, 8, true)
    expect(() => validateInput(badBits, 'auto', 1024 * 1024)).toThrow(/16 位/)
  })

  test('允许 fmt 与 data 之间有额外块（按 chunk 扫描而不是写死 44 字节）', () => {
    const base = wav(new Uint8Array(3200))
    const extra = new Uint8Array(12)
    extra.set([0x4c, 0x49, 0x53, 0x54], 0) // 'LIST'
    new DataView(extra.buffer).setUint32(4, 4, true) // size 4
    const combined = new Uint8Array(44 + 12 + 3200)
    combined.set(base.subarray(0, 36), 0)
    combined.set(extra, 36)
    combined.set(base.subarray(36), 48)
    // 修正 RIFF 总长度
    new DataView(combined.buffer).setUint32(4, combined.length - 8, true)
    const wave = validateInput(combined, 'auto', 1024 * 1024)
    expect(wave.dataLength).toBe(3200)
    expect(wave.durationSeconds).toBeCloseTo(0.1, 3)
  })
})
