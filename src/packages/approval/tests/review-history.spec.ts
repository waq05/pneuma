/**
 * 判官历史裁剪（`trimReviewHistory`）：批量回裁、前缀稳定（无新授权来源且未跨批）、
 * 授权来源保留与两道预算（条数/字数只约束未钉住的窗口）。
 *
 * 背景：判官每步都发一次请求，历史必须是上一步的超集才吃得到前缀缓存；旧实现
 * 超 60 条后每次从尾部留 60 条，窗口每步整体前移一条、第一条保留历史每步都变，
 * 实测会话 0a9702f0 的判官请求只命中 512–768 token。这里用纯函数钉住：
 * 裁一次之后前缀要稳定到下一次跨批；未钉住窗口不越条数/字数上水位；最近 3 条
 * 授权来源不丢；单条超上水位时不裁空；裁剪结果幂等。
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
  test('条数：未钉住历史 60 条内原样返回；超过后按 20 条一批裁，批内头部稳定、跨批才前移', () => {
    const entries: ReviewEntry[] = []
    for (let i = 0; i < 81; i += 1) entries.push(call(i))

    // 60 条以内不裁，保持原顺序。
    const sixty = trimReviewHistory(entries.slice(0, 60))
    expect(sixty).toHaveLength(60)
    expect(sixty[0]).toBe(entries[0])

    // 第 61 条触发第一次裁剪：让出 20 条，剩 41 条（窗口在 (60-20, 60] 内）。
    const first = trimReviewHistory(entries.slice(0, 61))
    expect(first).toHaveLength(41)
    expect(first[0]).toBe(entries[20])
    expect(first.at(-1)).toBe(entries[60])

    // 62..80 条都在同一批里：头不动，只在尾部追加（前缀缓存可命中）。
    const head = first[0]
    for (let n = 62; n <= 80; n += 1) {
      const trimmed = trimReviewHistory(entries.slice(0, n))
      expect(trimmed[0]).toBe(head)
      expect(trimmed.at(-1)).toBe(entries[n - 1])
    }

    // 第 81 条跨批：头前移到第 40 条（仍是 41 条）。
    const crossed = trimReviewHistory(entries.slice(0, 81))
    expect(crossed).toHaveLength(41)
    expect(crossed[0]).toBe(entries[40])
    expect(crossed.at(-1)).toBe(entries[80])
  })

  test('授权来源：最近 3 条 user-instruction / direct-parent-instruction 钉住且不占条数预算', () => {
    const entries: ReviewEntry[] = [
      instruction('最早的任务'),
      instruction('父代理任务', 'direct-parent-instruction'),
      instruction('第二条授权'),
      instruction('第三条授权'),
    ]
    for (let i = 0; i < 61; i += 1) entries.push(call(i))

    // 未钉住窗口 = 1 条未授权指令（索引 0）+ 61 条调用 = 62 条 → 让出 20 条，留 42 条。
    const trimmed = trimReviewHistory(entries)
    expect(trimmed).not.toContain(entries[0])
    // 最近 3 条授权（索引 1/2/3）按原顺序钉在保留历史最前，随后接未钉住窗口第 20 条（call19）。
    expect(trimmed.slice(0, 4)).toEqual([entries[1], entries[2], entries[3], entries[23]])
    expect(trimmed).toHaveLength(45) // 3 条钉住 + 42 条未钉住
    expect(
      trimmed.filter((entry) => entry.role !== 'user-instruction' && entry.role !== 'direct-parent-instruction'),
    ).toHaveLength(42)
  })

  test('尾部新增授权来源：最近 3 条重算，被挤出的旧钉住条目会离开前缀（现有安全语义）', () => {
    const entries: ReviewEntry[] = [
      instruction('最早的 A'),
      instruction('较早的 B'),
      instruction('后来的 C'),
      instruction('最新的 D'),
    ]
    for (let i = 0; i < 75; i += 1) entries.push(call(i))

    const before = trimReviewHistory(entries)
    expect(before).not.toContain(entries[0])
    expect(before.slice(0, 4)).toEqual([entries[1], entries[2], entries[3], entries[23]])

    const extra = instruction('新来的 E')
    entries.push(extra)
    const after = trimReviewHistory(entries)
    // 钉住集合从 B/C/D 变成 C/D/E：A/B 离开前缀，未钉住窗口头从 call19 前移到 call18。
    expect(after).not.toContain(entries[0])
    expect(after).not.toContain(entries[1])
    expect(after.slice(0, 2)).toEqual([entries[2], entries[3]])
    expect(after[2]).toBe(entries[22])
    expect(after.at(-1)).toBe(extra)
  })

  test('字数：超 48K 按 12K 一批回裁，批内头稳定且未钉住窗口不越上水位', () => {
    const entries: ReviewEntry[] = []
    for (let i = 0; i < 20; i += 1) entries.push(call(i, 2500)) // 20 条 × 2500 = 50,000 → 让出 12K

    const first = trimReviewHistory(entries)
    expect(first).toHaveLength(15)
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

    // 再追加到总字数 64K：跨过下一个 12K 批（让出 24K 以上，裁到索引 10），保留量仍不越上水位。
    for (let i = 0; i < 5; i += 1) entries.push(call(200 + i, 1000))
    const after = trimReviewHistory(entries)
    expect(after[0]).toBe(entries[10])
    expect(after[0]).not.toBe(head)
    expect(charsOf(after)).toBeLessThanOrEqual(48_000)
  })

  test('字数裁剪保留授权来源，且钉住项不占 48K 字数预算', () => {
    const entries: ReviewEntry[] = [instruction('把 build 清掉')]
    for (let i = 0; i < 20; i += 1) entries.push(call(i, 3000)) // 未钉住 60,000 → 让出 12K

    const trimmed = trimReviewHistory(entries)
    expect(trimmed[0]).toBe(entries[0])
    expect(trimmed).toHaveLength(17) // 1 条钉住 + 16 条未钉住（4×3000 被裁掉）
    expect(charsOf(trimmed.slice(1))).toBe(48_000)
  })

  test('条数与字数同时触发：取更严格的裁剪点，两侧预算都不越线', () => {
    const big = Array.from({ length: 81 }, (_, i) => call(i, 2000))
    const byChars = trimReviewHistory(big)
    // 81 条 ×2000=162K：字数要求让出 120K（60 条），比条数要求的 40 条更严 → 保留 21 条。
    expect(byChars).toHaveLength(21)
    expect(byChars[0]).toBe(big[60])
    expect(charsOf(byChars)).toBeLessThanOrEqual(48_000)

    const small = Array.from({ length: 100 }, (_, i) => call(i, 100))
    const byCount = trimReviewHistory(small)
    // 100 条只触发条数：让出 40 条，留 60 条。
    expect(byCount).toHaveLength(60)
    expect(byCount[0]).toBe(small[40])
    expect(charsOf(byCount)).toBeLessThanOrEqual(48_000)
  })

  test('单条超上水位不裁空：单条原样保留，尾部超大条目保留最后一条', () => {
    const single = call(0, 50_000)
    expect(trimReviewHistory([single])).toEqual([single])

    const small = call(0, 100)
    const huge = call(1, 50_000)
    expect(trimReviewHistory([small, huge])).toEqual([huge])
  })

  test('幂等：裁剪结果再裁一次不变', () => {
    const entries: ReviewEntry[] = [instruction('A'), instruction('B'), instruction('C'), instruction('D')]
    for (let i = 0; i < 76; i += 1) entries.push(call(i, 2500))

    const once = trimReviewHistory(entries)
    const twice = trimReviewHistory(once)
    expect(twice).toEqual(once)
    expect(twice).toHaveLength(once.length)
    twice.forEach((entry, index) => expect(entry).toBe(once[index]))
  })
})
