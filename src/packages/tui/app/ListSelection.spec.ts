/**
 * ListSelection 测试：列布局、过滤/分组/窗口、侧预览渲染与行点击命中。
 *
 * 渲染层用 ink 假 stdout（PassThrough）拿帧后剥 ANSI；点击用 `useClickRegion`
 * 登记的命中区直接调用 `hit`，几何来自 ink 挂载后的 yoga 节点（与真 App 同一路径）。
 *
 * @module dsc/packages/tui/app/ListSelection.spec
 */
import { PassThrough } from 'node:stream'
import { createElement, type ReactElement } from 'react'
import { render, Text } from 'ink'
import { describe, expect, test } from 'vitest'
import {
  absoluteTop,
  measuredHeight,
  measuredSpan,
  type ClickEntry,
  type RegisterClick,
} from './click.js'
import {
  ListSelection,
  buildListSelectionModel,
  listSelectionClickAction,
  listSelectionLayout,
  listSelectionSelectedRow,
  listSelectionWindow,
  type ListSelectionItem,
} from './ListSelection.js'

const ITEMS: ListSelectionItem[] = [
  { id: 'a', label: 'Alpha', description: '第一项' },
  { id: 'b', label: 'Beta', description: '第二项' },
  { id: 'c', label: 'Gamma', description: '第三项' },
  { id: 'd', label: 'Delta', description: '第四项' },
  { id: 'e', label: 'Epsilon', description: '第五项' },
  { id: 'f', label: 'Zeta', description: '第六项' },
]

/** 等输出长度连续稳定（ink 帧异步写出，固定 sleep 在慢机器上会读半帧）。 */
async function settleOutput(read: () => string): Promise<void> {
  const started = Date.now()
  let previous = -1
  let stable = 0
  while (Date.now() - started < 3_000) {
    await new Promise((resolveTick) => setTimeout(resolveTick, 25))
    const length = read().length
    if (length > 0 && length === previous) {
      stable += 1
      if (stable >= 2) return
      continue
    }
    stable = 0
    previous = length
  }
}

interface Harness {
  frame: () => string
  rerender: (element: ReactElement) => Promise<void>
  unmount: () => void
}

async function mountList(
  element: ReactElement,
  options: { columns?: number; rows?: number } = {},
): Promise<Harness> {
  const stdout = new PassThrough() as PassThrough & { columns: number; rows: number; isTTY: boolean }
  stdout.columns = options.columns ?? 120
  stdout.rows = options.rows ?? 30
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
    unmount: () => instance.unmount(),
  }
}

function requiredNumber(value: number | null | undefined, what: string): number {
  if (typeof value !== 'number') throw new Error(`${what} 量不出来（拿到 ${String(value)}）`)
  return value
}

function clickRegion(
  regions: ClickEntry[],
  rowOffset: number,
  colOffset = 1,
): boolean {
  const region = regions[0]
  if (region === undefined) throw new Error('没有登记点击区')
  const top = requiredNumber(absoluteTop(region.node.current), '点击区 top')
  const height = requiredNumber(measuredHeight(region.node.current), '点击区 height')
  const span = measuredSpan(region.node.current)
  if (span === null) throw new Error('点击区 span 量不出来')
  return region.hit(
    requiredNumber(span.left, '点击区 left') + colOffset,
    top + rowOffset,
    top,
    height,
  )
}

describe('① 纯函数：布局、模型、窗口、点击语义', () => {
  test('listSelectionLayout：窄屏单栏，宽屏双栏且列宽相加等于内宽', () => {
    const narrow = listSelectionLayout(60, { preview: true })
    expect(narrow.split).toBe(false)
    expect(narrow.previewWidth).toBe(0)
    expect(narrow.listWidth).toBe(narrow.innerWidth)
    expect(narrow.innerWidth).toBe(60 - 4)

    const wide = listSelectionLayout(120, { preview: true })
    expect(wide.split).toBe(true)
    expect(wide.separatorWidth).toBe(3)
    expect(wide.previewWidth).toBeGreaterThanOrEqual(24)
    expect(wide.listWidth).toBeGreaterThanOrEqual(28)
    expect(wide.listWidth + wide.separatorWidth + wide.previewWidth).toBe(wide.innerWidth)

    expect(listSelectionLayout(120).split).toBe(false)
  })

  test('buildListSelectionModel：过滤保留原始下标，分组标题与条目行交替', () => {
    const items: ListSelectionItem[] = [
      { id: 'a', label: 'Alpha', section: 'A组', description: '第一个' },
      { id: 'b', label: 'Beta', section: 'B组' },
      { id: 'c', label: 'Alpine', section: 'A组' },
    ]
    const model = buildListSelectionModel(items, 'al')
    expect(model.filtered.map((item) => item.id)).toEqual(['a', 'c'])
    expect(model.filteredIndices).toEqual([0, 2])
    expect(model.rows.map((row) => (row.kind === 'section' ? `#${row.label}` : row.item.id))).toEqual([
      '#A组',
      'a',
      'c',
    ])
    expect(model.itemRowIndices).toEqual([1, 2])
    expect(listSelectionSelectedRow(model, 1)).toBe(2)

    const all = buildListSelectionModel(items, '')
    expect(all.rows.map((row) => (row.kind === 'section' ? `#${row.label}` : row.item.id))).toEqual([
      '#A组',
      'a',
      '#B组',
      'b',
      '#A组',
      'c',
    ])
  })

  test('listSelectionWindow：窗口跟随选中项、分页指示与显式 windowStart 夹取', () => {
    const model = buildListSelectionModel(
      Array.from({ length: 12 }, (_, index) => ({ id: `i${index}`, label: `Item ${index}` })),
      '',
    )
    const win = listSelectionWindow(model, { selectedIndex: 4, pageSize: 3 })
    expect(win.start).toBe(2)
    expect(win.end).toBe(5)
    expect(win.total).toBe(12)
    expect(win.page).toBe(2)
    expect(win.pages).toBe(4)
    expect(win.hasBefore).toBe(true)
    expect(win.hasAfter).toBe(true)
    expect(win.rows.map((row) => (row.kind === 'item' ? row.index : -1))).toEqual([2, 3, 4])

    const explicit = listSelectionWindow(model, { selectedIndex: 0, pageSize: 3, windowStart: 6 })
    // 选中项被滚出窗口时拉回可见
    expect(explicit.start).toBe(0)
    const kept = listSelectionWindow(model, { selectedIndex: 6, pageSize: 3, windowStart: 5 })
    expect(kept.start).toBe(5)
    expect(kept.rows.map((row) => (row.kind === 'item' ? row.index : -1))).toEqual([5, 6, 7])
  })

  test('listSelectionClickAction：未选中→highlight，已选中单选→select / 多选→toggle，禁用忽略', () => {
    expect(listSelectionClickAction(2, 0, { disabled: false }, false)).toBe('highlight')
    expect(listSelectionClickAction(2, 2, { disabled: false }, false)).toBe('select')
    expect(listSelectionClickAction(2, 2, { disabled: false }, true)).toBe('toggle')
    expect(listSelectionClickAction(2, 0, { disabled: true }, false)).toBe('ignore')
    expect(listSelectionClickAction(2, 0, undefined, false)).toBe('ignore')
  })
})

describe('② 渲染：选中行、筛选、分页、分组、badge 与禁用态', () => {
  test('选中行带 ❯，其余行缩进占位；说明与 badges 同行展示', async () => {
    const harness = await mountList(
      createElement(ListSelection, {
        items: [
          { id: 'a', label: 'Alpha', description: '说明甲', badges: ['推荐', { text: '内置', color: '#82B89D' }] },
          { id: 'b', label: 'Beta', description: '说明乙' },
          { id: 'c', label: 'Gamma', disabled: true },
        ],
        selectedIndex: 1,
        width: 100,
        height: 14,
        pageSize: 5,
        hint: '↑↓ 选择 · Enter 确认',
      } as Parameters<typeof ListSelection>[0]),
    )
    try {
      const frame = harness.frame()
      const selectedLine = frame.split('\n').find((line) => line.includes('❯'))
      expect(selectedLine).toContain('Beta')
      expect(selectedLine).not.toContain('Alpha')
      expect(frame).toContain('说明甲')
      expect(frame).toContain('推荐')
      expect(frame).toContain('内置')
      expect(frame).toContain('（不可用）')
      expect(frame).toContain('↑↓ 选择 · Enter 确认')
    } finally {
      harness.unmount()
    }
  })

  test('filterable + query：只留匹配项，筛选行显示输入词与光标；空结果用 emptyText', async () => {
    const harness = await mountList(
      createElement(ListSelection, {
        items: ITEMS,
        filterable: true,
        query: 'ta',
        selectedIndex: 0,
        width: 110,
        height: 14,
        pageSize: 5,
        emptyText: '（空空的）',
      } as Parameters<typeof ListSelection>[0]),
    )
    try {
      const frame = harness.frame()
      expect(frame).toContain('筛选')
      expect(frame).toContain('ta')
      // “ta” 大小写不敏感子串命中 Beta / Delta / Zeta
      expect(frame).toContain('Beta')
      expect(frame).toContain('Delta')
      expect(frame).toContain('Zeta')
      expect(frame).not.toContain('Alpha')
      expect(frame).not.toContain('Gamma')
    } finally {
      harness.unmount()
    }
    const empty = await mountList(
      createElement(ListSelection, {
        items: ITEMS,
        filterable: true,
        query: '不存在的词',
        emptyText: '（空空的）',
        width: 90,
        height: 12,
        pageSize: 4,
      } as Parameters<typeof ListSelection>[0]),
    )
    try {
      expect(empty.frame()).toContain('（空空的）')
      expect(empty.frame()).toContain('显示 0/0 行')
    } finally {
      empty.unmount()
    }
  })

  test('分页窗口与分页指示：pageSize=3 选中第 5 项（过滤后 index=4）显示第 3–5 行 · 第 2/4 页', async () => {
    const items = Array.from({ length: 12 }, (_, index) => ({ id: `i${index}`, label: `条目${index}` }))
    const harness = await mountList(
      createElement(ListSelection, {
        items,
        selectedIndex: 4,
        width: 100,
        height: 12,
        pageSize: 3,
      } as Parameters<typeof ListSelection>[0]),
    )
    try {
      const frame = harness.frame()
      expect(frame).toContain('条目4')
      expect(frame).toContain('显示 3–5/12 行 · 第 2/4 页')
      expect(frame).not.toContain('条目0')
      expect(frame.split('\n').find((line) => line.includes('❯'))).toContain('条目4')
    } finally {
      harness.unmount()
    }
  })

  test('分组标题行渲染，深色主题下仍是独立一行', async () => {
    const harness = await mountList(
      createElement(ListSelection, {
        items: [
          { id: 'a', label: 'Alpha', section: 'A组' },
          { id: 'b', label: 'Beta', section: 'A组' },
          { id: 'c', label: 'Gamma', section: 'B组' },
        ],
        selectedIndex: 2,
        width: 90,
        height: 12,
        pageSize: 6,
      } as Parameters<typeof ListSelection>[0]),
    )
    try {
      const frame = harness.frame()
      expect(frame).toContain('─ A组')
      expect(frame).toContain('─ B组')
      expect(frame.split('\n').find((line) => line.includes('❯'))).toContain('Gamma')
      expect(frame).toContain('显示 1–5/5 行')
    } finally {
      harness.unmount()
    }
  })
})

describe('③ 侧预览与多选', () => {
  test('宽度够时渲染 title/lines 侧预览，窄屏不渲染', async () => {
    const wide = await mountList(
      createElement(ListSelection, {
        items: ITEMS,
        selectedIndex: 1,
        width: 130,
        height: 14,
        pageSize: 6,
        sidePreview: { title: '侧预览标题', lines: ['预览第一行', '预览第二行'] },
      } as Parameters<typeof ListSelection>[0]),
      { columns: 130 },
    )
    try {
      const frame = wide.frame()
      expect(frame).toContain('侧预览标题')
      expect(frame).toContain('预览第一行')
      expect(frame).toContain('预览第二行')
      // 列表与预览同处一帧
      expect(frame).toContain('Beta')
    } finally {
      wide.unmount()
    }
    const narrow = await mountList(
      createElement(ListSelection, {
        items: ITEMS,
        selectedIndex: 1,
        width: 60,
        height: 14,
        pageSize: 6,
        sidePreview: { title: '侧预览标题', lines: ['预览第一行'] },
      } as Parameters<typeof ListSelection>[0]),
      { columns: 60 },
    )
    try {
      expect(narrow.frame()).not.toContain('侧预览标题')
      expect(narrow.frame()).not.toContain('预览第一行')
      expect(narrow.frame()).toContain('Beta')
    } finally {
      narrow.unmount()
    }
  })

  test('ReactNode 侧预览直接渲染', async () => {
    const harness = await mountList(
      createElement(ListSelection, {
        items: ITEMS,
        width: 120,
        height: 12,
        pageSize: 5,
        sidePreview: createElement(Text, null, '自定义预览节点'),
      } as Parameters<typeof ListSelection>[0]),
      { columns: 120 },
    )
    try {
      expect(harness.frame()).toContain('自定义预览节点')
      expect(harness.frame()).toContain('Alpha')
    } finally {
      harness.unmount()
    }
  })

  test('multiSelect：显示 [✓]/[ ] 勾选框，item.selected 控制勾选', async () => {
    const harness = await mountList(
      createElement(ListSelection, {
        items: [
          { id: 'a', label: 'Alpha', selected: true },
          { id: 'b', label: 'Beta', selected: false },
        ],
        multiSelect: true,
        selectedIndex: 0,
        width: 90,
        height: 12,
        pageSize: 4,
      } as Parameters<typeof ListSelection>[0]),
    )
    try {
      const frame = harness.frame()
      expect(frame).toContain('[✓] Alpha')
      expect(frame).toContain('[ ] Beta')
    } finally {
      harness.unmount()
    }
  })
})

describe('④ 鼠标行点击命中（useClickRegion）', () => {
  test('点击未选中行 → onHighlight；选中后再点 → onSelect', async () => {
    const highlighted: number[] = []
    const selected: number[] = []
    const regions: ClickEntry[] = []
    const registerClick: RegisterClick = (entry) => {
      regions.push(entry)
      return () => {
        const at = regions.indexOf(entry)
        if (at >= 0) regions.splice(at, 1)
      }
    }
    const renderList = (selectedIndex: number): ReactElement =>
      createElement(ListSelection, {
        items: ITEMS,
        selectedIndex,
        width: 100,
        height: 16,
        pageSize: 6,
        onHighlight: (index: number) => highlighted.push(index),
        onSelect: (index: number) => selected.push(index),
        registerClick,
      } as Parameters<typeof ListSelection>[0])
    const harness = await mountList(renderList(0))
    try {
      expect(regions).toHaveLength(1)
      // 点击第 3 行（0 基行偏移 2 → index 2）
      expect(clickRegion(regions, 2)).toBe(true)
      expect(highlighted).toEqual([2])
      expect(selected).toEqual([])
      // 受控上层把 selectedIndex 挪到 2，再点同一行 → 触发 onSelect
      await harness.rerender(renderList(2))
      expect(clickRegion(regions, 2)).toBe(true)
      expect(highlighted).toEqual([2])
      expect(selected).toEqual([2])
      // 点分组外/越界行不进回调
      expect(clickRegion(regions, 9)).toBe(false)
      expect(highlighted).toEqual([2])
    } finally {
      harness.unmount()
    }
  })

  test('multiSelect 行点击：选中行触发 onToggle；禁用行不触发', async () => {
    const toggled: number[] = []
    const highlighted: number[] = []
    const regions: ClickEntry[] = []
    const registerClick: RegisterClick = (entry) => {
      regions.push(entry)
      return () => {}
    }
    const harness = await mountList(
      createElement(ListSelection, {
        items: [
          { id: 'a', label: 'Alpha' },
          { id: 'b', label: 'Beta' },
          { id: 'c', label: 'Gamma', disabled: true },
        ],
        multiSelect: true,
        selectedIndex: 0,
        width: 90,
        height: 14,
        pageSize: 4,
        onHighlight: (index: number) => highlighted.push(index),
        onToggle: (index: number) => toggled.push(index),
        registerClick,
      } as Parameters<typeof ListSelection>[0]),
    )
    try {
      expect(regions).toHaveLength(1)
      expect(clickRegion(regions, 1)).toBe(true) // 第 2 行 → highlight
      expect(highlighted).toEqual([1])
      expect(clickRegion(regions, 0)).toBe(true) // 选中行 → toggle
      expect(toggled).toEqual([0])
      expect(clickRegion(regions, 2)).toBe(false) // 禁用行
      expect(clickRegion(regions, 0, 200)).toBe(false) // 列在列表外
    } finally {
      harness.unmount()
    }
  })
})
