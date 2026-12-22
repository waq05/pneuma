/**
 * 判官历史裁剪（`trimReviewHistory`）：批量回裁、前缀稳定、授权来源保留与两道预算上限。
 *
 * 背景：判官每步都发一次请求，历史必须是上一步的超集才吃得到前缀缓存；旧实现
 * 超 60 条后每次从尾部留 60 条，窗口每步整体前移一条、第一条保留历史每步都变，
 * 实测会话 0a9702f0 的判官请求只命中 512–768 token。这里用纯函数钉住：
 * 裁一次之后前缀要稳定到下一次跨批，且条数/字数不越上水位、最近 3 条授权来源不丢。
 *
 * @module dsc/packages/approval/tests/review-history.spec
 */
import { describe, expect, test } from 'vitest'
import { trimReviewHistory, type ReviewEntry } from '../index.js'

const instruction = (text: string, role: ReviewEntry['role'] = 'user-instruction'): ReviewEntry => ({
  role,
  kind: 'user-message',
  text,
})

/** 造一条总预算字符数正好等于 `chars` 的普通工具调用条目（arguments.length + 80）。 */
const call = (index: number, chars = 100): ReviewEntry => ({
  role: 'fact',
  kind: 'tool-call',
  name: 'bash',
  arguments: `${String(index).padStart(4, '0')}${'x'.repeat(Math.max(0, chars - 84))}`,
})

const charsOf = (entries: readonly ReviewEntry[]): number =>
  entries.reduce((sum, entry) => sum + (entry.text?.length ?? 0) + (entry.arguments?.length ?? 0) + 80, 0)

describe('trimReviewHistory：判官历史批量裁剪', () => {
  test('条数：60 条内原样返回；超过后按 20 条一批裁，批内头部稳定、跨批才前移', () => {
    const entries: ReviewEntry[] = [instruction('把 build 清掉')]
    for (let i = 0; i < 80; i += 1) entries.push(call(i))

    // 60 条以内不裁，保持原顺序。
    const sixty = trimReviewHistory(entries.slice(0, 60))
    expect(sixty).toHaveLength(60)
    expect(sixty[0]).toBe(entries[0])

    // 第 61 条触发第一次裁剪：让出 20 条，剩 41 条 + 钉住的授权 = 42。
    const first = trimReviewHistory(entries.slice(0, 61))
    expect(first).toHaveLength(42)
    expect(first[0]).toBe(entries[0])
    expect(first[1]).toBe(entries[20])

    // 62..80 条都在同一批里：头不动，只在尾部追加（前缀缓存可命中）。
    const head = first[1]
    for (let n = 62; n <= 80; n += 1) {
      const trimmed = trimReviewHistory(entries.slice(0, n))
      expect(trimmed[1]).toBe(head)
      expect(trimmed.at(-1)).toBe(entries[n - 1])
    }

    // 第 81 条跨批：头前移到第 40 条（又是 41 条 + 授权）。
    const crossed = trimReviewHistory(entries.slice(0, 81))
    expect(crossed).toHaveLength(42)
    expect(crossed[0]).toBe(entries[0])
    expect(crossed[1]).toBe(entries[40])
  })

  test('授权来源：被裁掉的前缀里保留最近 3 条 user-instruction / direct-parent-instruction', () => {
    const entries: ReviewEntry[] = [
      instruction('最早的任务'),
      instruction('父代理任务', 'direct-parent-instruction'),
      instruction('第二条授权'),
      instruction('第三条授权'),
    ]
    for (let i = 0; i < 76; i += 1) entries.push(call(i)) // 共 80 条 → cut 20

    const trimmed = trimReviewHistory(entries)
    // 索引 0 不在最近 3 条里，被裁；1/2/3 按原顺序钉在保留历史最前，随后接 20..79。
    expect(trimmed).not.toContain(entries[0])
    expect(trimmed.slice(0, 4)).toEqual([entries[1], entries[2], entries[3], entries[20]])
    expect(trimmed).toHaveLength(3 + 60)
  })

  test('字数：超 48K 按 12K 一批回裁，批内头稳定且保留量不越上水位', () => {
    const entries: ReviewEntry[] = []
    for (let i = 0; i < 20; i += 1) entries.push(call(i, 2500)) // 20 条 × 2500 = 50,000 → 让出 12K

    const first = trimReviewHistory(entries)
    expect(first).toHaveLength(15)
    expect(charsOf(first)).toBeLessThanOrEqual(48_000)
    expect(charsOf(first)).toBe(37_500)
    const head = first[0]
    expect(head).toBe(entries[5])

    // 再追加 9 条 ×1000：总字数 59K，尚未跨过下一个 12K 批，头不动且仍在预算内。
    for (let i = 0; i < 9; i += 1) {
      entries.push(call(100 + i, 1000))
      const trimmed = trimReviewHistory(entries)
      expect(trimmed[0]).toBe(head)
      expect(charsOf(trimmed)).toBeLessThanOrEqual(48_000)
    }

    // 再追加到总字数 64K：跨过下一个 12K 批，头前移一次，保留量仍不越上水位。
    for (let i = 0; i < 5; i += 1) entries.push(call(200 + i, 1000))
    const after = trimReviewHistory(entries)
    expect(after[0]).not.toBe(head)
    expect(charsOf(after)).toBeLessThanOrEqual(48_000)
  })

  test('字数裁剪同样保留授权来源', () => {
    const entries: ReviewEntry[] = [instruction('把 build 清掉')]
    for (let i = 0; i < 20; i += 1) entries.push(call(i, 3000)) // 60,000+ → 让出 24K

    const trimmed = trimReviewHistory(entries)
    expect(trimmed[0]).toBe(entries[0])
    expect(charsOf(trimmed)).toBeLessThanOrEqual(48_000 + 80 + '把 build 清掉'.length)
  })
})
