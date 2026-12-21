/**
 * 展开/收起动画与滚动稳定性（真 Ink + 假 TTY）：
 *
 * 1. 滚动到中段点开工具卡：补间每一帧的视口顶内容锚点不变（旧版首帧会跳一行再回来）；
 * 2. 展开/收起期间行高逐行变化（有中间帧），不是瞬时跳变；
 * 3. 收起动画未结束时内容保持展开（renderEntry 收到的 expandedOverride = true），
 *    收完才切回折叠态；
 * 4. animations=false 或非 TTY：瞬时切换（无中间帧、无需覆盖）；
 * 5. 中途反向（展开一半又点收起）从当前高度接着收，不回到旧端点。
 *
 * @module dsc/packages/tui/app/transcript-disclosure.spec
 */
import { PassThrough } from 'node:stream'
import { createElement, useMemo, useState } from 'react'
import { render } from 'ink'
import { describe, expect, test } from 'vitest'
import type { TranscriptEntry } from '@pneuma/runtime/contract.js'
import { Entry } from './ChatView.js'
import { DISCLOSURE_DURATION_MS } from './disclosure-motion.js'
import { TranscriptViewport, type TranscriptViewportApi } from './TranscriptViewport.js'

const TOOL_ID = 21
const RESULT_ROWS = 8
const TOOL: TranscriptEntry = {
  kind: 'tool',
  id: TOOL_ID,
  call: {
    callId: 'disclosure-call',
    name: 'demo',
    argsText: '{"a":1}',
    resultText: Array.from({ length: RESULT_ROWS }, (_, index) => `结果${index}`).join('\n'),
    status: 'done',
  },
}
/** 展开高度 = 标题 1 + 参数 1 + 结果 8 = 10。 */
const EXPANDED_ROWS = 2 + RESULT_ROWS
const COLLAPSED_ROWS = 1
const ENTRIES: TranscriptEntry[] = Array.from({ length: 40 }, (_, index) => {
  const id = index + 1
  if (id === TOOL_ID) return TOOL
  return { kind: 'text', id, text: `占位行 ${String(id).padStart(2, '0')}` }
})

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

interface Mounted {
  toggle: () => void
  layout: () => NonNullable<ReturnType<TranscriptViewportApi['layout']>>
  hasApi: () => boolean
  seenOverrides: Array<boolean | undefined>
  unmount: () => void
}

async function mountViewport(options: { animations: boolean; isTTY: boolean }): Promise<Mounted> {
  const stdout = new PassThrough() as PassThrough & { columns: number; rows: number; isTTY: boolean }
  stdout.columns = 100
  stdout.rows = 30
  stdout.isTTY = options.isTTY
  const stdin = new PassThrough() as PassThrough & {
    isTTY: boolean
    setRawMode: (mode: boolean) => void
    ref: () => void
    unref: () => void
  }
  stdin.isTTY = true
  stdin.setRawMode = () => {}
  stdin.ref = () => {}
  stdin.unref = () => {}
  const seenOverrides: Array<boolean | undefined> = []
  let toggle = () => {}
  let api: TranscriptViewportApi | null = null

  function Host(): ReturnType<typeof createElement> {
    const [open, setOpen] = useState(false)
    const overrides = useMemo<ReadonlyMap<number, boolean>>(
      () => new Map(open ? [[TOOL_ID, true]] : []),
      [open],
    )
    toggle = () => setOpen((value) => !value)
    return createElement(TranscriptViewport, {
      entries: ENTRIES,
      maxWidth: 50,
      columns: 100,
      viewportLines: 8,
      showRail: false,
      animations: options.animations,
      toolOverrides: overrides,
      toolDefaultOpen: false,
      renderEntry: (
        entry: TranscriptEntry,
        width: number,
        _selection: unknown,
        expandedOverride?: boolean,
      ) => {
        if (entry.id === TOOL_ID) seenOverrides.push(expandedOverride)
        return createElement(Entry, {
          entry,
          streaming: false,
          expandThinking: false,
          expandedOverride,
          toolOverrides: overrides,
          contentWidth: width,
          animations: false,
        })
      },
      ref: (value: TranscriptViewportApi | null) => {
        api = value
      },
    })
  }

  const instance = render(createElement(Host), {
    stdin: stdin as unknown as NodeJS.ReadStream,
    stdout: stdout as unknown as NodeJS.WriteStream,
    exitOnCtrlC: false,
    patchConsole: false,
  })
  await sleep(120)
  // 滚到中段：视口顶停在靠前的占位行上，工具卡在可见区里（锚点与工具条目不是同一条）。
  api!.scrollLines(15)
  await sleep(80)
  return {
    toggle,
    layout: () => api!.layout()!,
    hasApi: () => api !== null,
    seenOverrides,
    unmount: () => instance.unmount(),
  }
}

/** 视口顶锚点（条目 id + 条目内行偏移）：补间期间屏幕最上面那一行应该始终是它。 */
function topIdentity(entries: TranscriptEntry[], layout: NonNullable<ReturnType<TranscriptViewportApi['layout']>>) {
  const row = layout.top ?? 0
  let walk = 0
  for (let index = 0; index < entries.length; index += 1) {
    const height = layout.rows[index] ?? 0
    if (row < walk + height) return { id: entries[index]!.id, offset: row - walk }
    walk += height
  }
  return null
}

function toolRows(layout: NonNullable<ReturnType<TranscriptViewportApi['layout']>>): number {
  return layout.rows[TOOL_ID - 1] ?? 0
}

describe('展开/收起补间（TTY + animations=true）', () => {
  test('滚动中段展开：每帧顶部锚点不跳、行高有中间帧、收尾到展开高度', async () => {
    const mounted = await mountViewport({ animations: true, isTTY: true })
    try {
      const before = topIdentity(ENTRIES, mounted.layout())
      expect(before).not.toBeNull()
      expect(toolRows(mounted.layout())).toBe(COLLAPSED_ROWS)

      mounted.toggle()
      const samples: number[] = []
      const tops: Array<ReturnType<typeof topIdentity>> = []
      const startedAt = Date.now()
      while (Date.now() - startedAt < DISCLOSURE_DURATION_MS + 100) {
        await sleep(12)
        const layout = mounted.layout()
        samples.push(toolRows(layout))
        tops.push(topIdentity(ENTRIES, layout))
      }
      expect(samples.some((rows) => rows > COLLAPSED_ROWS && rows < EXPANDED_ROWS)).toBe(true)
      expect(samples.every((rows) => rows >= COLLAPSED_ROWS && rows <= EXPANDED_ROWS)).toBe(true)
      expect(toolRows(mounted.layout())).toBe(EXPANDED_ROWS)
      // 补间每一帧最上面那一行都还是同一条目同一偏移（旧版首帧会跳到下一轮）
      expect(tops.every((top) => top?.id === before?.id && top?.offset === before?.offset)).toBe(true)
    } finally {
      mounted.unmount()
    }
  })

  test('收起：动画期间仍保留展开内容（expandedOverride=true），收完才切回折叠', async () => {
    const mounted = await mountViewport({ animations: true, isTTY: true })
    try {
      mounted.toggle()
      await sleep(DISCLOSURE_DURATION_MS + 80)
      expect(toolRows(mounted.layout())).toBe(EXPANDED_ROWS)
      const overridesBefore = mounted.seenOverrides.length
      const before = topIdentity(ENTRIES, mounted.layout())

      mounted.toggle()
      const samples: number[] = []
      const tops: Array<ReturnType<typeof topIdentity>> = []
      const startedAt = Date.now()
      while (Date.now() - startedAt < DISCLOSURE_DURATION_MS + 100) {
        await sleep(12)
        const layout = mounted.layout()
        samples.push(toolRows(layout))
        tops.push(topIdentity(ENTRIES, layout))
      }
      expect(samples.some((rows) => rows > COLLAPSED_ROWS && rows < EXPANDED_ROWS)).toBe(true)
      expect(toolRows(mounted.layout())).toBe(COLLAPSED_ROWS)
      expect(tops.every((top) => top?.id === before?.id && top?.offset === before?.offset)).toBe(true)

      const collapseOverrides = mounted.seenOverrides.slice(overridesBefore)
      // 动画中间帧仍按展开内容渲染；最终收尾帧切回 undefined（由 Entry 自己算折叠态）。
      expect(collapseOverrides.includes(true)).toBe(true)
      expect(collapseOverrides[collapseOverrides.length - 1]).toBeUndefined()
    } finally {
      mounted.unmount()
    }
  })

  test('中途反向：展开一半点收起，从当前高度接着收，不跳回折叠端点', async () => {
    const mounted = await mountViewport({ animations: true, isTTY: true })
    try {
      mounted.toggle()
      await sleep(70)
      const mid = toolRows(mounted.layout())
      expect(mid).toBeGreaterThan(COLLAPSED_ROWS)
      expect(mid).toBeLessThan(EXPANDED_ROWS)
      mounted.toggle()
      await sleep(20)
      const afterReverse = toolRows(mounted.layout())
      // 反向后的第一帧高度应接近中点而不是瞬间掉回 1 行
      expect(afterReverse).toBeGreaterThanOrEqual(COLLAPSED_ROWS)
      expect(afterReverse).toBeLessThanOrEqual(mid)
      expect(afterReverse).toBeGreaterThan(COLLAPSED_ROWS)
      await sleep(DISCLOSURE_DURATION_MS + 80)
      expect(toolRows(mounted.layout())).toBe(COLLAPSED_ROWS)
    } finally {
      mounted.unmount()
    }
  })
})

describe('无动画降级（animations=false 或非 TTY）', () => {
  test.each([
    { label: 'animations=false', animations: false, isTTY: true },
    { label: '非 TTY', animations: true, isTTY: false },
  ])('$label：瞬时展开到目标高度，不产生补间覆盖', async ({ animations, isTTY }) => {
    const mounted = await mountViewport({ animations, isTTY })
    try {
      const before = topIdentity(ENTRIES, mounted.layout())
      mounted.toggle()
      await sleep(60)
      const layout = mounted.layout()
      expect(toolRows(layout)).toBe(EXPANDED_ROWS)
      expect(topIdentity(ENTRIES, layout)).toEqual(before)
      expect(mounted.seenOverrides.includes(true)).toBe(false)
    } finally {
      mounted.unmount()
    }
  })
})
