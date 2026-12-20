/**
 * ui-live 唤醒词本地 VAD 测试：只有足够长的有声片段才吐块并提交，短促噪声不上传。
 *
 * @module @pneuma/ui-live/ui/wake-vad.spec
 */
import { describe, expect, test } from 'vitest'
import { WakeVad } from './audio.js'

function chunk(amplitude: number): Float32Array {
  const samples = new Float32Array(1600)
  samples.fill(amplitude)
  return samples
}

function feed(vad: WakeVad, chunks: number, amplitude: number): void {
  for (let index = 0; index < chunks; index += 1) vad.pushSamples(chunk(amplitude), 16000)
}

describe('WakeVad', () => {
  test('纯静音不上传、不提交', () => {
    const chunks: string[] = []
    let commits = 0
    const vad = new WakeVad({ onChunk: (value) => chunks.push(value), onCommit: () => (commits += 1) })
    feed(vad, 30, 0)
    expect(chunks).toHaveLength(0)
    expect(commits).toBe(0)
    expect(vad.active).toBe(false)
  })

  test('短促杂音（不足 300ms）不上传也不提交', () => {
    const chunks: string[] = []
    let commits = 0
    const vad = new WakeVad({ onChunk: (value) => chunks.push(value), onCommit: () => (commits += 1) })
    feed(vad, 5, 0)
    feed(vad, 1, 0.2) // 100ms 响一下
    feed(vad, 10, 0)
    expect(chunks).toHaveLength(0)
    expect(commits).toBe(0)
  })

  test('足够长的人声片段：吐块一次提交，结束后下一段继续工作', () => {
    const chunks: string[] = []
    let commits = 0
    const vad = new WakeVad({ onChunk: (value) => chunks.push(value), onCommit: () => (commits += 1) })
    feed(vad, 5, 0)
    feed(vad, 5, 0.08) // 500ms 人声
    feed(vad, 7, 0) // 静音收尾
    expect(commits).toBe(1)
    expect(chunks.length).toBeGreaterThanOrEqual(5)
    for (const item of chunks) {
      expect(typeof item).toBe('string')
      expect(item.length).toBeGreaterThan(0)
    }
    // 第二段人声也能正常识别
    feed(vad, 4, 0.06)
    feed(vad, 7, 0)
    expect(commits).toBe(2)
  })

  test('超长片段达到上限会强制提交', () => {
    const chunks: string[] = []
    let commits = 0
    const vad = new WakeVad(
      { onChunk: (value) => chunks.push(value), onCommit: () => (commits += 1) },
      { maxChunks: 4, minVoicedChunks: 2, silenceChunks: 20, preRollChunks: 0 },
    )
    feed(vad, 10, 0.08)
    expect(commits).toBeGreaterThanOrEqual(2)
    expect(chunks.length).toBe(10)
  })

  test('reset 清空进行中的片段且不提交', () => {
    const chunks: string[] = []
    let commits = 0
    const vad = new WakeVad({ onChunk: (value) => chunks.push(value), onCommit: () => (commits += 1) })
    feed(vad, 2, 0.08)
    vad.reset()
    feed(vad, 10, 0)
    expect(commits).toBe(0)
    expect(vad.active).toBe(false)
    expect(chunks).toHaveLength(0)
  })
})
