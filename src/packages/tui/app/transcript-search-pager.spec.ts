/**
 * 搜索分页 / 节流测试：增量分页结果与全量一致、setQuery 重置、当前匹配循环跳转、
 * 可注入时钟的节流合并、大批量调用合并与大文本按页有界扫描、空查询与空转录。
 *
 * @module dsc/packages/tui/app/transcript-search-pager.spec
 */
import { describe, expect, test } from 'vitest'
import type { TranscriptEntry } from '@pneuma/runtime/contract.js'
import { createSearchPager } from './transcript-search-pager.js'

const textEntry = (id: number, text: string): TranscriptEntry => ({ kind: 'text', id, text })

function makeEntries(count: number): TranscriptEntry[] {
  const out: TranscriptEntry[] = []
  for (let index = 0; index < count; index += 1) {
    out.push(
      textEntry(
        index + 1,
        index % 3 === 0
          ? `needle line ${String(index)}\nsecond needle ${String(index)}`
          : `filler ${String(index)}`,
      ),
    )
  }
  return out
}

describe('① 分页增量结果与全量一致', () => {
  test('按 pageSize 逐页扫描条目，累计匹配与 matchesFor 全量一致，匹配字段完整', () => {
    const entries = makeEntries(250)
    const pager = createSearchPager({
      entries,
      width: 80,
      query: 'needle',
      pageSize: 40,
      theme: 'forest',
    })
    expect(pager.theme).toBe('forest')
    expect(pager.query).toBe('needle')
    expect(pager.scannedEntries).toBe(0)
    expect(pager.matchCount).toBe(0)
    expect(pager.done).toBe(false)
    expect(pager.currentIndex).toBe(-1)
    expect(pager.currentMatch).toBeNull()

    const full = pager.matchesFor('needle')
    expect(full.length).toBeGreaterThan(0)
    expect(full[0]).toMatchObject({ entryId: 1, line: 0, col: 0, length: 6 })
    expect(full[1]).toMatchObject({ entryId: 1, line: 1, col: 7, length: 6 })

    const pages: number[] = []
    let result = pager.loadNextPage()
    while (!result.done) {
      pages.push(result.page)
      result = pager.loadNextPage()
    }
    pages.push(result.page)
    // 250 条 / 每页 40 = 7 页。
    expect(pages).toEqual([1, 2, 3, 4, 5, 6, 7])
    expect(result.scannedEntries).toBe(250)
    expect(result.totalMatches).toBe(full.length)
    expect(pager.scannedEntries).toBe(250)
    expect(pager.done).toBe(true)
    expect(pager.matchCount).toBe(full.length)
    expect(pager.getMatches()).toEqual(full)
    // matchesFor() 省略参数返回当前已扫出的匹配拷贝。
    expect(pager.matchesFor()).toEqual(full)
    expect(pager.currentIndex).toBe(0)
    expect(pager.currentMatch).toEqual(full[0])

    // 扫完后再 loadNextPage 是无操作。
    const extra = pager.loadNextPage()
    expect(extra).toMatchObject({ page: 7, matchesAdded: 0, totalMatches: full.length, done: true })
  })

  test('每页只扫 pageSize 个条目，matchesAdded 只计本页新增', () => {
    const entries = makeEntries(10)
    const pager = createSearchPager({ entries, width: 80, query: 'needle', pageSize: 3 })
    const page1 = pager.loadNextPage()
    expect(page1).toEqual({
      page: 1,
      scannedEntries: 3,
      totalEntries: 10,
      matchesAdded: 2,
      totalMatches: 2,
      done: false,
    })
    expect(pager.getMatches().map((match) => match.entryId)).toEqual([1, 1])
    const page2 = pager.loadNextPage()
    expect(page2.scannedEntries).toBe(6)
    expect(page2.matchesAdded).toBe(2)
    expect(page2.done).toBe(false)
  })

  test('大小写与匹配字段：默认不敏感，caseSensitive 可开启', () => {
    const entries = [textEntry(5, 'Alpha beta\nALPHA alpha')]
    const insensitive = createSearchPager({ entries, width: 80, query: 'alpha' })
    const all = insensitive.matchesFor('alpha')
    expect(all).toHaveLength(3)
    expect(all.every((match) => match.entryId === 5 && match.length === 5)).toBe(true)
    expect(all.map((match) => [match.line, match.col])).toEqual([
      [0, 0],
      [1, 0],
      [1, 6],
    ])

    const sensitive = createSearchPager({
      entries,
      width: 80,
      query: 'alpha',
      caseSensitive: true,
    })
    expect(sensitive.matchesFor('alpha')).toHaveLength(1)
    expect(sensitive.matchesFor('alpha')[0]).toMatchObject({ line: 1, col: 6, length: 5 })
  })
})

describe('② setQuery 重置与当前匹配跳转', () => {
  test('setQuery 清空分页 / 匹配 / 当前选中；换查询重新开始', () => {
    const entries = [
      textEntry(1, 'alpha one'),
      textEntry(2, 'alpha two'),
      textEntry(3, 'beta three'),
    ]
    const pager = createSearchPager({ entries, width: 80, query: 'alpha', pageSize: 100 })
    pager.loadNextPage()
    expect(pager.matchCount).toBe(2)
    pager.setCurrentIndex(1)
    expect(pager.currentIndex).toBe(1)

    pager.setQuery('beta')
    expect(pager.query).toBe('beta')
    expect(pager.scannedEntries).toBe(0)
    expect(pager.matchCount).toBe(0)
    expect(pager.currentIndex).toBe(-1)
    expect(pager.currentMatch).toBeNull()
    expect(pager.done).toBe(false)

    pager.loadNextPage()
    expect(pager.getMatches().map((match) => match.entryId)).toEqual([3])
    expect(pager.currentIndex).toBe(0)
    expect(pager.currentMatch?.entryId).toBe(3)
  })

  test('nextMatch / prevMatch 循环跳转，setCurrentIndex 夹界；无匹配返回 null', () => {
    const entries = [textEntry(1, 'a x'), textEntry(2, 'b x'), textEntry(3, 'c x')]
    const pager = createSearchPager({ entries, width: 80, query: 'x', pageSize: 100 })
    pager.loadNextPage()
    expect(pager.matchCount).toBe(3)
    expect(pager.currentMatch?.entryId).toBe(1)

    expect(pager.nextMatch()?.entryId).toBe(2)
    expect(pager.nextMatch()?.entryId).toBe(3)
    expect(pager.nextMatch()?.entryId).toBe(1) // 循环回第一条
    expect(pager.prevMatch()?.entryId).toBe(3) // 反向循环回最后一条
    expect(pager.prevMatch()?.entryId).toBe(2)

    pager.setCurrentIndex(99)
    expect(pager.currentIndex).toBe(2)
    expect(pager.currentMatch?.entryId).toBe(3)
    pager.setCurrentIndex(-5)
    expect(pager.currentIndex).toBe(0)

    pager.setQuery('不存在')
    pager.loadNextPage()
    expect(pager.matchCount).toBe(0)
    expect(pager.currentIndex).toBe(-1)
    expect(pager.currentMatch).toBeNull()
    expect(pager.nextMatch()).toBeNull()
    expect(pager.prevMatch()).toBeNull()
    pager.setCurrentIndex(3)
    expect(pager.currentIndex).toBe(-1)
  })

  test('空查询 / 空白查询 / 空转录：空操作、不扫描、done 为 true', () => {
    const entries = [textEntry(1, 'alpha')]
    const pager = createSearchPager({ entries, width: 80, query: '', pageSize: 1 })
    expect(pager.query).toBe('')
    expect(pager.done).toBe(true)
    expect(pager.scannedEntries).toBe(0)
    expect(pager.matchCount).toBe(0)
    expect(pager.loadNextPage()).toEqual({
      page: 0,
      scannedEntries: 0,
      totalEntries: 1,
      matchesAdded: 0,
      totalMatches: 0,
      done: true,
    })
    expect(pager.matchesFor('')).toEqual([])
    expect(pager.matchesFor('   ')).toEqual([])
    expect(pager.matchesFor()).toEqual([])

    pager.setQuery('alpha')
    expect(pager.done).toBe(false)
    pager.setQuery('   ')
    expect(pager.query).toBe('')
    expect(pager.done).toBe(true)
    expect(pager.matchCount).toBe(0)

    const empty = createSearchPager({ entries: [], width: 80, query: 'alpha' })
    expect(empty.done).toBe(true)
    expect(empty.loadNextPage().done).toBe(true)
    expect(empty.matchesFor('alpha')).toEqual([])
  })
})

describe('③ scheduleSearch 节流合并（可注入 clock）', () => {
  test('窗口内合并为一次、窗口外下一次或 flush 用最新查询执行', () => {
    const entries = [textEntry(1, 'alpha'), textEntry(2, 'beta'), textEntry(3, 'gamma')]
    let now = 1000
    const pager = createSearchPager({
      entries,
      width: 80,
      query: 'alpha',
      pageSize: 10,
      clock: () => now,
    })

    // 首次立即执行。
    expect(pager.scheduleSearch(50)).toBe(true)
    expect(pager.scannedEntries).toBe(3)
    expect(pager.getMatches().map((match) => match.entryId)).toEqual([1])
    expect(pager.stats()).toEqual({ searchRuns: 1, coalesced: 0 })
    expect(pager.pendingSearch).toBe(false)

    // 窗口内连续换查询：都不立刻执行，只记待办 + 合并计数。
    now = 1010
    pager.setQuery('beta')
    expect(pager.scheduleSearch(50)).toBe(false)
    expect(pager.pendingSearch).toBe(true)
    expect(pager.scannedEntries).toBe(0)
    now = 1020
    pager.setQuery('gamma')
    expect(pager.scheduleSearch(50)).toBe(false)
    expect(pager.stats()).toEqual({ searchRuns: 1, coalesced: 2 })

    // flush 用最新查询 gamma 从头扫。
    expect(pager.flushScheduledSearch()).toBe(true)
    expect(pager.flushScheduledSearch()).toBe(false)
    expect(pager.query).toBe('gamma')
    expect(pager.scannedEntries).toBe(3)
    expect(pager.getMatches().map((match) => match.entryId)).toEqual([3])
    expect(pager.stats()).toEqual({ searchRuns: 2, coalesced: 2 })
    expect(pager.pendingSearch).toBe(false)

    // 又进窗口：合并；窗口过去后的下一次调用立即执行最新查询。
    now = 1030
    pager.setQuery('beta')
    expect(pager.scheduleSearch(50)).toBe(false)
    now = 1080 // 距上次执行（1020）60ms >= 50
    expect(pager.scheduleSearch(50)).toBe(true)
    expect(pager.getMatches().map((match) => match.entryId)).toEqual([2])
    expect(pager.stats()).toEqual({ searchRuns: 3, coalesced: 3 })
    expect(pager.pendingSearch).toBe(false)
  })

  test('throttleMs=0 每次都立即执行；throttleMs 非法按 0 处理', () => {
    const entries = [textEntry(1, 'alpha x')]
    let now = 100
    const pager = createSearchPager({ entries, width: 80, query: 'alpha', clock: () => now })
    expect(pager.scheduleSearch(0)).toBe(true)
    expect(pager.scheduleSearch(0)).toBe(true)
    expect(pager.stats()).toEqual({ searchRuns: 2, coalesced: 0 })
    expect(pager.scheduleSearch(Number.NaN)).toBe(true)
    expect(pager.stats().searchRuns).toBe(3)
  })
})

describe('④ 大文本不卡：按页有界扫描与突发调度合并', () => {
  test('长转录首屏只扫一页，突发大量 scheduleSearch 只执行一次', () => {
    const entries: TranscriptEntry[] = []
    for (let index = 0; index < 400; index += 1) {
      const body = Array.from({ length: 30 }, (_, line) => `line ${String(index)}-${String(line)} content`).join('\n')
      entries.push(textEntry(index + 1, `${body}\nneedle ${String(index)}`))
    }
    const pager = createSearchPager({ entries, width: 100, query: 'needle', pageSize: 10 })
    const started = Date.now()
    const first = pager.loadNextPage()
    const elapsed = Date.now() - started
    expect(first.scannedEntries).toBe(10)
    expect(first.done).toBe(false)
    expect(pager.scannedEntries).toBe(10)
    expect(pager.matchCount).toBe(10)
    expect(elapsed).toBeLessThan(2000)

    // 一秒内连打 1000 次调度：只有第一次真扫，其余全部合并。
    let now = 5000
    const burstEntries = [textEntry(1, 'needle')]
    const burst = createSearchPager({
      entries: burstEntries,
      width: 80,
      query: 'needle',
      clock: () => now,
    })
    for (let call = 0; call < 1000; call += 1) {
      now += 1
      burst.scheduleSearch(1000)
    }
    expect(burst.stats()).toEqual({ searchRuns: 1, coalesced: 999 })
    expect(burst.pendingSearch).toBe(true)
    expect(burst.matchCount).toBe(1)
    expect(burst.flushScheduledSearch()).toBe(true)
    expect(burst.stats()).toEqual({ searchRuns: 2, coalesced: 999 })
  })

  test('onUpdate 回调报告最新状态；返回的匹配是拷贝', () => {
    const entries = [textEntry(1, 'needle')]
    const states: number[] = []
    const pager = createSearchPager({
      entries,
      width: 80,
      query: 'needle',
      onUpdate: (state) => states.push(state.matchCount),
    })
    pager.loadNextPage()
    expect(states).toEqual([1])

    const matches = pager.getMatches()
    matches[0]!.col = 999
    matches.push({ entryId: 9, line: 0, col: 0, length: 1, text: 'x' })
    expect(pager.getMatches()[0]?.col).toBe(0)
    expect(pager.getMatches()).toHaveLength(1)
    const current = pager.currentMatch
    expect(current).not.toBeNull()
    current!.col = 123
    expect(pager.currentMatch?.col).toBe(0)
  })
})

describe('⑤ updateEntries 增量合入（流式快照）', () => {
  test('尾部条目变化只重扫尾段、保留已扫描进度；追加条目继续翻页', () => {
    const entries = [textEntry(1, 'needle one'), textEntry(2, 'needle two'), textEntry(3, 'filler')]
    const pager = createSearchPager({ entries, width: 80, query: 'needle', pageSize: 2 })
    while (!pager.loadNextPage().done) {}
    expect(pager.scannedEntries).toBe(3)
    expect(pager.matchCount).toBe(2)

    // 流式更新最后一条（引用变化）：只重扫尾段，新增匹配出现、进度不归零。
    const updated = [entries[0]!, entries[1]!, textEntry(3, 'needle three')]
    expect(pager.updateEntries(updated)).toBe(true)
    expect(pager.scannedEntries).toBe(3)
    expect(pager.matchCount).toBe(3)
    expect(pager.getMatches().some((match) => match.entryId === 3)).toBe(true)
    expect(pager.done).toBe(true)

    // 追加新条目（已扫完）→ done 变 false，再翻页扫到新条目。
    const appended = [...updated, textEntry(4, 'needle four')]
    expect(pager.updateEntries(appended)).toBe(true)
    expect(pager.done).toBe(false)
    pager.loadNextPage()
    expect(pager.matchCount).toBe(4)
    expect(pager.done).toBe(true)

    // 完全相同的条目引用（仅数组换引用）不产生变更通知。
    expect(pager.updateEntries([...appended])).toBe(false)
  })
})
