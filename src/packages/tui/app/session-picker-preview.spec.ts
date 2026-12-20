/**
 * SessionPicker 预览/分页/缓存测试（注入 loader，只渲染纯展示组件，不真读盘）。
 *
 * 覆盖：
 * - 纯 helper：sessionPreviewLayout / sessionPreviewBodyRows / filterSessions /
 *   sortSessions / slicePreviewLines；
 * - 未见 previewLoader 时宽终端也保持旧版（不出现预览）；
 * - 宽终端（>= SESSION_PREVIEW_MIN_COLUMNS）右侧预览渲染、第 0 页请求；
 * - 点击「加载更多」翻页；previewScroll 滚到底自动翻页；按会话缓存命中；
 * - 窄终端不请求预览；pageSize/sort 独立取窗；loader 失败提示。
 *
 * @module dsc/packages/tui/app/session-picker-preview.spec
 */
import { PassThrough } from 'node:stream'
import { createElement, type ReactElement } from 'react'
import { render } from 'ink'
import { describe, expect, test } from 'vitest'
import type { SessionSummary } from '@pneuma/runtime/contract.js'
import {
  absoluteTop,
  measuredHeight,
  measuredSpan,
  type ClickEntry,
  type RegisterClick,
} from './click.js'
import {
  SESSION_PREVIEW_MIN_COLUMNS,
  SessionPicker,
  filterSessions,
  sessionPreviewBodyRows,
  sessionPreviewLayout,
  slicePreviewLines,
  sortSessions,
  type SessionPickerProps,
  type SessionPreviewLoader,
  type SessionPreviewPage,
} from './SessionPicker.js'

const sleep = (ms: number): Promise<void> => new Promise((resolveTick) => setTimeout(resolveTick, ms))

async function settleOutput(read: () => string): Promise<void> {
  const started = Date.now()
  let previous = -1
  let stable = 0
  while (Date.now() - started < 3_000) {
    await sleep(30)
    const length = read().length
    if (length > 0 && length === previous) {
      stable += 1
      if (stable >= 2 && Date.now() - started >= 80) return
      continue
    }
    stable = 0
    previous = length
  }
}

interface PickerHarness {
  frame: () => string
  rerender: (element: ReactElement) => Promise<void>
  wait: () => Promise<void>
  resetOutput: () => void
  unmount: () => void
}

async function mountPicker(
  element: ReactElement,
  options: { columns: number; rows: number },
): Promise<PickerHarness> {
  const stdout = new PassThrough() as PassThrough & { columns: number; rows: number; isTTY: boolean }
  stdout.columns = options.columns
  stdout.rows = options.rows
  stdout.isTTY = false
  let output = ''
  stdout.on('data', (chunk: Buffer) => {
    output += String(chunk)
  })
  const instance = render(element, {
    stdout: stdout as unknown as NodeJS.WriteStream,
    exitOnCtrlC: false,
    patchConsole: false,
  })
  await settleOutput(() => output)
  const frame = (): string => {
    const at = output.lastIndexOf('\x1b[2K')
    const tail = at >= 0 ? output.slice(at) : output
    return tail.replace(/\x1b\[[0-9;?<]*[A-Za-z]/g, '')
  }
  return {
    frame,
    rerender: async (next: ReactElement) => {
      output = ''
      instance.rerender(next)
      await settleOutput(() => output)
    },
    wait: async () => {
      await settleOutput(() => output)
    },
    resetOutput: () => {
      output = ''
    },
    unmount: () => instance.unmount(),
  }
}

function makeSessions(count: number): SessionSummary[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `/tmp/sessions/sess-${index}.jsonl`,
    cwd: '/w',
    createdAt: 1_700_000_000_000 + index * 60_000,
    updatedAt: 1_800_000_000_000 - index * 1_000,
    title: `标题${index}`,
  }))
}

function baseProps(sessions: SessionSummary[], overrides: Partial<SessionPickerProps> = {}): SessionPickerProps {
  return {
    sessions,
    total: sessions.length,
    start: 0,
    index: 0,
    page: 'active',
    query: '',
    buffer: null,
    armed: false,
    loading: false,
    sessionStates: {},
    ...overrides,
  }
}

function clickRegion(regions: ClickEntry[], index = regions.length - 1): boolean {
  const region = regions[index]
  if (region === undefined) throw new Error('没有登记点击区')
  const top = absoluteTop(region.node.current)
  const height = measuredHeight(region.node.current)
  const span = measuredSpan(region.node.current)
  if (top === null || height === null || span === null) {
    throw new Error(`点击区几何量不出来（top=${String(top)}, height=${String(height)}, span=${String(span)}）`)
  }
  return region.hit(span.left + 1, top, top, height)
}

describe('① 纯 helper：布局、过滤、排序、预览切片', () => {
  test('sessionPreviewLayout：阈值前后与列宽相加', () => {
    expect(SESSION_PREVIEW_MIN_COLUMNS).toBe(110)
    const narrow = sessionPreviewLayout(SESSION_PREVIEW_MIN_COLUMNS - 1)
    expect(narrow.split).toBe(false)
    expect(narrow.previewWidth).toBe(0)
    expect(narrow.listWidth).toBe(narrow.innerWidth)

    const wide = sessionPreviewLayout(SESSION_PREVIEW_MIN_COLUMNS)
    expect(wide.split).toBe(true)
    expect(wide.columns).toBe(110)
    expect(wide.innerWidth).toBe(110 - 8)
    expect(wide.previewWidth).toBeGreaterThanOrEqual(32)
    expect(wide.listWidth).toBeGreaterThanOrEqual(40)
    expect(wide.listWidth + wide.separatorWidth + wide.previewWidth).toBe(wide.innerWidth)

    const wider = sessionPreviewLayout(180)
    expect(wider.split).toBe(true)
    expect(wider.previewWidth).toBeGreaterThan(wide.previewWidth)
    expect(wider.listWidth + wider.separatorWidth + wider.previewWidth).toBe(wider.innerWidth)
  })

  test('sessionPreviewBodyRows 随行数增长并保底 1 行', () => {
    expect(sessionPreviewBodyRows(30)).toBe(21)
    expect(sessionPreviewBodyRows(14)).toBe(5)
    expect(sessionPreviewBodyRows(4)).toBeGreaterThanOrEqual(1)
  })

  test('filterSessions：标题/cwd/id 大小写不敏感子串，空词返回拷贝', () => {
    const sessions: SessionSummary[] = [
      { id: '/tmp/sessions/Alpha-One.jsonl', cwd: '/proj/app', createdAt: 1, updatedAt: 2, title: '重构列表' },
      { id: '/tmp/sessions/beta.jsonl', cwd: '/proj/other', createdAt: 1, updatedAt: 2, title: '修复 Bug' },
    ]
    expect(filterSessions(sessions, '列表').map((item) => item.id)).toEqual(['/tmp/sessions/Alpha-One.jsonl'])
    expect(filterSessions(sessions, 'OTHER').map((item) => item.id)).toEqual(['/tmp/sessions/beta.jsonl'])
    expect(filterSessions(sessions, 'alpha').map((item) => item.id)).toEqual(['/tmp/sessions/Alpha-One.jsonl'])
    expect(filterSessions(sessions, '  ')).toEqual(sessions)
    expect(filterSessions(sessions, '  ')).not.toBe(sessions)
  })

  test('sortSessions：recent / created / manual / 自定义比较器', () => {
    const sessions: SessionSummary[] = [
      { id: 'a', cwd: '/w', createdAt: 100, updatedAt: 300, lastTurnAt: 150, title: 'A' },
      { id: 'b', cwd: '/w', createdAt: 200, updatedAt: 200, lastTurnAt: 400, title: 'B' },
      { id: 'c', cwd: '/w', createdAt: 300, updatedAt: 100, pinnedAt: 50, title: 'C' },
    ]
    expect(sortSessions(sessions, 'recent').map((item) => item.id)).toEqual(['c', 'b', 'a'])
    expect(sortSessions(sessions, 'created').map((item) => item.id)).toEqual(['c', 'b', 'a'])
    expect(sortSessions(sessions, 'manual').map((item) => item.id)).toEqual(['a', 'b', 'c'])
    expect(sortSessions(sessions, (left, right) => left.id.localeCompare(right.id)).map((item) => item.id)).toEqual([
      'a',
      'b',
      'c',
    ])
    expect(sortSessions(sessions, 'recent')).not.toBe(sessions)
  })

  test('slicePreviewLines：滚动夹取与上下隐藏行数', () => {
    const lines = Array.from({ length: 10 }, (_, index) => `L${index}`)
    expect(slicePreviewLines(lines, 0, 3)).toMatchObject({
      lines: ['L0', 'L1', 'L2'],
      start: 0,
      end: 3,
      hiddenAbove: 0,
      hiddenBelow: 7,
    })
    expect(slicePreviewLines(lines, 99, 3)).toMatchObject({
      lines: ['L7', 'L8', 'L9'],
      start: 7,
      end: 10,
      scroll: 7,
      hiddenAbove: 7,
      hiddenBelow: 0,
    })
    expect(slicePreviewLines([], 5, 0)).toMatchObject({ lines: [], start: 0, end: 0 })
  })
})

describe('② 渲染：旧版路径、预览、翻页、缓存、窄屏', () => {
  test('未传 previewLoader 时宽终端也保持旧版：无预览、无加载更多、不请求', async () => {
    const sessions = makeSessions(3)
    const harness = await mountPicker(
      createElement(SessionPicker, baseProps(sessions) as Parameters<typeof SessionPicker>[0]),
      { columns: 160, rows: 30 },
    )
    try {
      const frame = harness.frame()
      expect(frame).toContain('恢复会话')
      expect(frame).toContain('标题0')
      expect(frame).not.toContain('预览')
      expect(frame).not.toContain('加载更多')
    } finally {
      harness.unmount()
    }
  })

  test('宽终端 + loader：渲染左侧列表与右侧预览第 0 页；窄终端不请求预览', async () => {
    const sessions = makeSessions(3)
    const calls: Array<[string, number]> = []
    const loader: SessionPreviewLoader = async (session, page) => {
      calls.push([session.id, page])
      return { lines: ['用户：你好', '助手：在的'], hasMore: true }
    }
    const element = createElement(
      SessionPicker,
      baseProps(sessions, { previewLoader: loader }) as Parameters<typeof SessionPicker>[0],
    )
    const wide = await mountPicker(element, { columns: 160, rows: 30 })
    try {
      const frame = wide.frame()
      expect(frame).toContain('恢复会话')
      expect(frame).toContain('标题0')
      expect(frame).toContain('预览 · 标题0')
      expect(frame).toContain('用户：你好')
      expect(frame).toContain('助手：在的')
      expect(frame).toContain('加载更多')
      expect(calls).toEqual([[sessions[0]!.id, 0]])
    } finally {
      wide.unmount()
    }

    calls.length = 0
    const narrow = await mountPicker(element, { columns: 100, rows: 30 })
    try {
      const frame = narrow.frame()
      expect(frame).toContain('标题0')
      expect(frame).not.toContain('预览 ·')
      expect(frame).not.toContain('加载更多')
      expect(calls).toEqual([])
    } finally {
      narrow.unmount()
    }
  })

  test('点击「加载更多」加载下一页并展示新行，末尾显示已到末尾', async () => {
    const sessions = makeSessions(2)
    const calls: Array<[string, number]> = []
    const pages: Record<number, SessionPreviewPage> = {
      0: { lines: ['第零页第一行'], hasMore: true },
      1: { lines: ['第一页第一行', '第一页第二行'], hasMore: false },
    }
    const loader: SessionPreviewLoader = async (session, page) => {
      calls.push([session.id, page])
      return pages[page] ?? { lines: [], hasMore: false }
    }
    const regions: ClickEntry[] = []
    const registerClick: RegisterClick = (entry) => {
      regions.push(entry)
      return () => {}
    }
    const harness = await mountPicker(
      createElement(
        SessionPicker,
        baseProps(sessions, { previewLoader: loader, registerClick }) as Parameters<typeof SessionPicker>[0],
      ),
      { columns: 160, rows: 30 },
    )
    try {
      expect(harness.frame()).toContain('第零页第一行')
      expect(harness.frame()).toContain('加载更多')
      expect(calls).toEqual([[sessions[0]!.id, 0]])
      expect(regions.length).toBeGreaterThanOrEqual(1)

      harness.resetOutput()
      expect(clickRegion(regions)).toBe(true)
      await harness.wait()
      const frame = harness.frame()
      expect(calls).toEqual([
        [sessions[0]!.id, 0],
        [sessions[0]!.id, 1],
      ])
      expect(frame).toContain('第零页第一行')
      expect(frame).toContain('第一页第一行')
      expect(frame).toContain('第一页第二行')
      expect(frame).toContain('已到末尾')
      expect(frame).not.toContain('加载更多')
    } finally {
      harness.unmount()
    }
  })

  test('切换选中会话按 id 缓存分页，切回来不重复请求', async () => {
    const sessions = makeSessions(3)
    const calls: Array<[string, number]> = []
    const loader: SessionPreviewLoader = async (session, page) => {
      calls.push([session.id, page])
      const title = session.title ?? session.id
      return { lines: [`${title} 的预览行`], hasMore: false }
    }
    const renderAt = (index: number): ReactElement =>
      createElement(
        SessionPicker,
        baseProps(sessions, { previewLoader: loader, index }) as Parameters<typeof SessionPicker>[0],
      )
    const harness = await mountPicker(renderAt(0), { columns: 160, rows: 30 })
    try {
      expect(calls).toEqual([[sessions[0]!.id, 0]])
      expect(harness.frame()).toContain('预览 · 标题0')
      expect(harness.frame()).toContain('标题0 的预览行')

      await harness.rerender(renderAt(1))
      expect(calls).toEqual([
        [sessions[0]!.id, 0],
        [sessions[1]!.id, 0],
      ])
      expect(harness.frame()).toContain('预览 · 标题1')
      expect(harness.frame()).toContain('标题1 的预览行')

      await harness.rerender(renderAt(0))
      expect(calls.filter(([id, page]) => id === sessions[0]!.id && page === 0)).toHaveLength(1)
      expect(harness.frame()).toContain('预览 · 标题0')
      expect(harness.frame()).toContain('标题0 的预览行')
    } finally {
      harness.unmount()
    }
  })

  test('previewScroll 滚到底自动加载下一页', async () => {
    const sessions = makeSessions(2)
    const calls: Array<[string, number]> = []
    const pageLines = (start: number, count: number): string[] =>
      Array.from({ length: count }, (_, index) => `L${start + index}`)
    const loader: SessionPreviewLoader = async (session, page) => {
      calls.push([session.id, page])
      if (page === 0) return { lines: pageLines(0, 12), hasMore: true }
      if (page === 1) return { lines: pageLines(12, 12), hasMore: false }
      return { lines: [], hasMore: false }
    }
    const renderScrolled = (previewScroll: number): ReactElement =>
      createElement(
        SessionPicker,
        baseProps(sessions, { previewLoader: loader, previewScroll }) as Parameters<typeof SessionPicker>[0],
      )
    // rows=14 → sessionPreviewBodyRows = 5；首屏只载第 0 页，不因 0 偏移自动翻页
    const harness = await mountPicker(renderScrolled(0), { columns: 160, rows: 14 })
    try {
      expect(calls).toEqual([[sessions[0]!.id, 0]])
      expect(harness.frame()).toContain('L0')
      expect(harness.frame()).toContain('加载更多')

      // 滚到第 0 页末尾（12 行，视口 5 行 → 偏移 7 即到底）→ 自动拉第 1 页
      await harness.rerender(renderScrolled(7))
      expect(calls).toEqual([
        [sessions[0]!.id, 0],
        [sessions[0]!.id, 1],
      ])
      expect(harness.frame()).toContain('（24 行）')

      await harness.rerender(renderScrolled(19))
      expect(harness.frame()).toContain('L23')
      expect(harness.frame()).toContain('已到末尾')
    } finally {
      harness.unmount()
    }
  })

  test('pageSize + sort：全量输入时组件自行排序并居中取窗', async () => {
    const sessions: SessionSummary[] = [
      { id: '/tmp/s.jsonl', cwd: '/w', createdAt: 100, updatedAt: 100, title: '标题0' },
      { id: '/tmp/t.jsonl', cwd: '/w', createdAt: 200, updatedAt: 200, title: '标题1' },
      { id: '/tmp/u.jsonl', cwd: '/w', createdAt: 300, updatedAt: 300, title: '标题2' },
      { id: '/tmp/v.jsonl', cwd: '/w', createdAt: 400, updatedAt: 400, title: '标题3' },
    ]
    const harness = await mountPicker(
      createElement(
        SessionPicker,
        baseProps(sessions, { pageSize: 2, sort: 'created', index: 0 }) as Parameters<typeof SessionPicker>[0],
      ),
      { columns: 120, rows: 20 },
    )
    try {
      const frame = harness.frame()
      // created 降序 → 标题3, 标题2, 标题1, 标题0；窗口 [0,2)
      expect(frame).toContain('标题3')
      expect(frame).toContain('标题2')
      expect(frame).not.toContain('标题0')
      expect(frame).not.toContain('标题1')
      expect(frame).toContain('显示 1–2')
      expect(frame.split('\n').find((line) => line.includes('❯'))).toContain('标题3')
    } finally {
      harness.unmount()
    }
  })

  test('loader 失败：显示失败提示且不显示加载更多', async () => {
    const sessions = makeSessions(1)
    const loader: SessionPreviewLoader = async () => {
      throw new Error('磁盘不可读')
    }
    const harness = await mountPicker(
      createElement(
        SessionPicker,
        baseProps(sessions, { previewLoader: loader }) as Parameters<typeof SessionPicker>[0],
      ),
      { columns: 160, rows: 30 },
    )
    try {
      const frame = harness.frame()
      expect(frame).toContain('预览加载失败：磁盘不可读')
      expect(frame).not.toContain('加载更多')
      expect(frame).toContain('标题0')
    } finally {
      harness.unmount()
    }
  })
})
