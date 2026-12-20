/**
 * 布局缓存与虚拟化测试：LRU 淘汰 / 命中统计、条目布局键随内容 / 宽度 / 主题修订号变化、
 * 虚拟窗口边界与夹界、增量 setHeight 与缓存失效。
 *
 * @module dsc/packages/tui/app/layout-cache.spec
 */
import { describe, expect, test } from 'vitest'
import type { TranscriptEntry } from '@pneuma/runtime/contract.js'
import {
  computeVirtualWindow,
  createLayoutCache,
  createVirtualWindowModel,
  entryLayoutKey,
  entryVersion,
} from './layout-cache.js'

const textEntry = (text: string, id = 1): TranscriptEntry => ({ kind: 'text', id, text })

describe('① LRU 布局缓存', () => {
  test('命中返回缓存值且不再计算；未命中计算并写入', () => {
    const cache = createLayoutCache<number>({ maxEntries: 3 })
    let calls = 0
    const compute = (): number => {
      calls += 1
      return 42
    }
    expect(cache.getOrCompute('a', compute)).toBe(42)
    expect(cache.getOrCompute('a', compute)).toBe(42)
    expect(calls).toBe(1)
    expect(cache.stats()).toEqual({ hits: 1, misses: 1, evictions: 0, size: 1, maxEntries: 3 })
  })

  test('LRU 淘汰最久未用条目，读取会刷新位置', () => {
    const cache = createLayoutCache<string>({ maxEntries: 2 })
    cache.getOrCompute('a', () => 'A')
    cache.getOrCompute('b', () => 'B')
    // 命中 a：a 变成最近使用，b 成为最久未用。
    expect(cache.getOrCompute('a', () => 'A2')).toBe('A')
    cache.getOrCompute('c', () => 'C')

    expect(cache.has('a')).toBe(true)
    expect(cache.has('b')).toBe(false)
    expect(cache.has('c')).toBe(true)
    expect(cache.size).toBe(2)
    expect(cache.keys()).toEqual(['a', 'c'])
    expect(cache.stats()).toEqual({ hits: 1, misses: 3, evictions: 1, size: 2, maxEntries: 2 })
  })

  test('get 带统计，peek 不带统计也不改顺序', () => {
    const cache = createLayoutCache<number>({ maxEntries: 2 })
    cache.set('a', 1)
    cache.set('b', 2)
    expect(cache.peek('a')).toBe(1)
    expect(cache.keys()).toEqual(['a', 'b'])
    expect(cache.get('a')).toBe(1)
    expect(cache.keys()).toEqual(['b', 'a'])
    expect(cache.get('missing')).toBeUndefined()
    expect(cache.stats()).toMatchObject({ hits: 1, misses: 1 })
  })

  test('compute 抛错不写缓存，错误原样抛出', () => {
    const cache = createLayoutCache<number>({ maxEntries: 2 })
    expect(() =>
      cache.getOrCompute('boom', () => {
        throw new Error('layout failed')
      }),
    ).toThrow('layout failed')
    expect(cache.has('boom')).toBe(false)
    expect(cache.size).toBe(0)
    expect(cache.stats()).toMatchObject({ hits: 0, misses: 1, evictions: 0 })
  })

  test('invalidate 支持按谓词与全清；统计保持累计', () => {
    const cache = createLayoutCache<number>({ maxEntries: 5 })
    cache.set('theme:1:a', 10)
    cache.set('theme:1:b', 20)
    cache.set('theme:2:c', 30)
    expect(cache.invalidate((key) => key.startsWith('theme:1:'))).toBe(2)
    expect(cache.keys()).toEqual(['theme:2:c'])
    expect(cache.invalidate()).toBe(1)
    expect(cache.size).toBe(0)
    expect(cache.stats()).toMatchObject({ maxEntries: 5, size: 0 })
  })

  test('maxEntries=0 时不落缓存，每次都重新计算', () => {
    const cache = createLayoutCache<number>({ maxEntries: 0 })
    let calls = 0
    const compute = (): number => {
      calls += 1
      return calls
    }
    expect(cache.getOrCompute('x', compute)).toBe(1)
    expect(cache.getOrCompute('x', compute)).toBe(2)
    expect(cache.size).toBe(0)
    expect(cache.stats()).toMatchObject({ hits: 0, misses: 2 })
  })
})

describe('② entryLayoutKey / entryVersion', () => {
  test('同样输入得到同一个键；宽度 / 主题修订号 / 展开态改变会换键', () => {
    const entry = textEntry('hello')
    const base = entryLayoutKey(entry, 80, { themeRevision: 1 })
    expect(entryLayoutKey(entry, 80, { themeRevision: 1 })).toBe(base)
    expect(entryLayoutKey(entry, 81, { themeRevision: 1 })).not.toBe(base)
    expect(entryLayoutKey(entry, 80, { themeRevision: 2 })).not.toBe(base)
    expect(entryLayoutKey(entry, 80, { themeRevision: 1, expandedThinking: true })).not.toBe(base)
    expect(entryLayoutKey(entry, 80, { themeRevision: 1, tone: 'secondary' })).not.toBe(base)
    expect(entryLayoutKey(entry, 80, { themeRevision: 1, links: false })).not.toBe(base)
    expect(entryLayoutKey(entry, 80, { themeRevision: 5, version: 'v1' })).not.toBe(
      entryLayoutKey(entry, 80, { themeRevision: 5, version: 'v2' }),
    )
  })

  test('条目内容（流式文本 / 工具状态）变化时版本与键都变', () => {
    const first = textEntry('hel')
    const second = textEntry('hello')
    expect(entryVersion(first)).not.toBe(entryVersion(second))
    expect(entryLayoutKey(first, 80)).not.toBe(entryLayoutKey(second, 80))

    const toolRunning: TranscriptEntry = {
      kind: 'tool',
      id: 9,
      call: { callId: 'c1', name: 'bash', argsText: '{}', status: 'running' },
    }
    const toolDone: TranscriptEntry = {
      kind: 'tool',
      id: 9,
      call: { callId: 'c1', name: 'bash', argsText: '{}', resultText: 'ok', status: 'done' },
    }
    expect(entryLayoutKey(toolRunning, 80)).not.toBe(entryLayoutKey(toolDone, 80))

    // 显式 version 可跳过内容哈希：内容变了但版本相同 → 键相同（由调用方自己负责失效）。
    expect(entryLayoutKey(first, 80, { version: 'fixed' })).toBe(
      entryLayoutKey(second, 80, { version: 'fixed' }),
    )
  })

  test('id 变化换键；键包含宽度与主题修订号的明文便于排查', () => {
    expect(entryLayoutKey(textEntry('x', 1), 80)).not.toBe(entryLayoutKey(textEntry('x', 2), 80))
    const key = entryLayoutKey(textEntry('x', 7), 100, { themeRevision: 3 })
    expect(key).toContain('entry:7')
    expect(key).toContain('w:100')
    expect(key).toContain('tr:3')
  })
})

describe('③ computeVirtualWindow 窗口边界', () => {
  test('空高度表返回全零', () => {
    expect(computeVirtualWindow({ heights: [], scrollTop: 0, viewportHeight: 10 })).toEqual({
      first: 0,
      last: 0,
      visibleTop: 0,
      visibleBottom: 0,
      totalHeight: 0,
    })
  })

  test('基本窗口是半开区间 [first, last)，可见底不含刚好贴底的下一条', () => {
    const window = computeVirtualWindow({
      heights: [3, 3, 3],
      scrollTop: 2,
      viewportHeight: 4,
      overscan: 0,
    })
    expect(window).toEqual({
      first: 0,
      last: 2,
      visibleTop: 2,
      visibleBottom: 6,
      totalHeight: 9,
    })
  })

  test('overscan 上下各扩条目数并夹到边界', () => {
    const base = computeVirtualWindow({
      heights: [10, 10, 10, 10],
      scrollTop: 20,
      viewportHeight: 10,
      overscan: 0,
    })
    expect(base.first).toBe(2)
    expect(base.last).toBe(3)
    const expanded = computeVirtualWindow({
      heights: [10, 10, 10, 10],
      scrollTop: 20,
      viewportHeight: 10,
      overscan: 1,
    })
    expect(expanded.first).toBe(1)
    expect(expanded.last).toBe(4)
    const firstPage = computeVirtualWindow({
      heights: [10, 10, 10],
      scrollTop: 0,
      viewportHeight: 10,
      overscan: 5,
    })
    expect(firstPage.first).toBe(0)
    expect(firstPage.last).toBe(3)
  })

  test('scrollTop 夹到 [0, totalHeight - viewportHeight]，负值回顶', () => {
    const bottom = computeVirtualWindow({
      heights: [3, 3, 3],
      scrollTop: 100,
      viewportHeight: 4,
    })
    expect(bottom).toEqual({
      first: 1,
      last: 3,
      visibleTop: 5,
      visibleBottom: 9,
      totalHeight: 9,
    })
    const top = computeVirtualWindow({ heights: [3, 3, 3], scrollTop: -20, viewportHeight: 4 })
    expect(top.visibleTop).toBe(0)
    expect(top.first).toBe(0)
  })

  test('内容不足一屏时贴顶显示；零高度条目不被单独选中', () => {
    const short = computeVirtualWindow({ heights: [2], scrollTop: 50, viewportHeight: 10 })
    expect(short).toEqual({
      first: 0,
      last: 1,
      visibleTop: 0,
      visibleBottom: 2,
      totalHeight: 2,
    })
    const zeros = computeVirtualWindow({ heights: [0, 5, 0], scrollTop: 0, viewportHeight: 5 })
    expect(zeros.first).toBe(1)
    expect(zeros.last).toBe(2)
    const zerosOverscan = computeVirtualWindow({
      heights: [0, 5, 0],
      scrollTop: 0,
      viewportHeight: 5,
      overscan: 1,
    })
    expect(zerosOverscan.first).toBe(0)
    expect(zerosOverscan.last).toBe(3)
  })
})

describe('④ createVirtualWindowModel 增量高度更新与缓存失效', () => {
  test('重复查询命中缓存；夹界后的滚动顶共用同一缓存项', () => {
    const model = createVirtualWindowModel({ heights: [10, 10, 10], viewportHeight: 10 })
    const first = model.window(0)
    expect(first).toMatchObject({ first: 0, last: 1, totalHeight: 30 })
    expect(model.window(0)).toEqual(first)
    expect(model.cacheHits).toBe(1)
    expect(model.cacheMisses).toBe(1)

    const clamped = model.window(999)
    expect(clamped.first).toBe(2)
    expect(clamped.visibleTop).toBe(20)
    // 999 夹到 20，与 20 是同一个缓存键。
    expect(model.window(20)).toEqual(clamped)
    expect(model.cacheHits).toBe(2)
  })

  test('setHeight 增量更新前缀和 / totalHeight，并让窗口缓存失效', () => {
    const model = createVirtualWindowModel({ heights: [10, 10, 10], viewportHeight: 10 })
    expect(model.totalHeight).toBe(30)
    expect(model.window(10)).toMatchObject({ first: 1, last: 2 })
    const missesBefore = model.cacheMisses

    expect(model.setHeight(0, 30)).toBe(true)
    expect(model.totalHeight).toBe(50)
    expect(model.heightAt(0)).toBe(30)
    // 第一条变成 30 行后，scrollTop=10 落在第一条内部。
    expect(model.window(10)).toMatchObject({
      first: 0,
      last: 1,
      visibleTop: 10,
      visibleBottom: 20,
      totalHeight: 50,
    })
    expect(model.cacheMisses).toBe(missesBefore + 1)

    // 相同高度 / 越界下标都是无操作。
    expect(model.setHeight(0, 30)).toBe(false)
    expect(model.setHeight(99, 10)).toBe(false)
    expect(model.setHeight(-1, 10)).toBe(false)
  })

  test('invalidate / setViewportHeight / setOverscan / reset 都清窗口缓存', () => {
    const model = createVirtualWindowModel({ heights: [10, 10, 10], viewportHeight: 10 })
    model.window(0)
    model.invalidate()
    model.window(0)
    expect(model.cacheMisses).toBe(2)

    model.setViewportHeight(20)
    expect(model.window(0)).toMatchObject({ first: 0, last: 2, visibleBottom: 20 })
    model.setOverscan(1)
    expect(model.window(0)).toMatchObject({ first: 0, last: 3 })

    model.reset([5, 5])
    expect(model.length).toBe(2)
    expect(model.totalHeight).toBe(10)
    expect(model.window(0)).toMatchObject({ first: 0, last: 2, totalHeight: 10 })
  })
})
