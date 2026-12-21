/**
 * 通用开合裁剪 hook（`use-disclosure-clip.ts`）：
 * - 目标变化后产生中间行高（不是瞬时切换）；
 * - 收起期间 `expanded` 保持 true（内容不提前卸载），收完才切回目标态；
 * - `enabled=false` 时瞬时切换。
 *
 * @module dsc/packages/tui/app/disclosure-clip.spec
 */
import { PassThrough } from 'node:stream'
import { createElement, useRef, useState } from 'react'
import { Box, Text, render } from 'ink'
import type { DOMElement } from 'ink'
import { describe, expect, test } from 'vitest'
import { DISCLOSURE_DURATION_MS } from './disclosure-motion.js'
import { useDisclosureClip } from './use-disclosure-clip.js'

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

interface Recorded {
  height: number | undefined
  expanded: boolean
  animating: boolean
  at: number
}

async function mountClip(enabled: boolean) {
  const stdout = new PassThrough() as PassThrough & { columns: number; rows: number; isTTY: boolean }
  stdout.columns = 40
  stdout.rows = 30
  stdout.isTTY = false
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
  const records: Recorded[] = []
  let toggle = () => {}

  function Host(): ReturnType<typeof createElement> {
    const [open, setOpen] = useState(false)
    const bodyRef = useRef<DOMElement | null>(null)
    const clip = useDisclosureClip(open, (expanded) => (expanded ? 10 : 2), enabled, bodyRef)
    records.push({
      height: clip.height,
      expanded: clip.expanded,
      animating: clip.animating,
      at: Date.now(),
    })
    toggle = () => setOpen((value) => !value)
    const count = clip.expanded ? 10 : 2
    return createElement(
      Box,
      { flexDirection: 'column', width: 20 },
      createElement(
        Box,
        {
          flexDirection: 'column',
          flexShrink: 0,
          ...(clip.height === undefined ? {} : { height: clip.height, overflowY: 'hidden' as const }),
        },
        createElement(
          Box,
          { ref: bodyRef, flexDirection: 'column', flexShrink: 0 },
          ...Array.from({ length: count }, (_, index) => createElement(Text, { key: index }, `line ${index}`)),
        ),
      ),
    )
  }

  const instance = render(createElement(Host), {
    stdin: stdin as unknown as NodeJS.ReadStream,
    stdout: stdout as unknown as NodeJS.WriteStream,
    exitOnCtrlC: false,
    patchConsole: false,
  })
  await sleep(100)
  return {
    toggle: () => toggle(),
    records,
    unmount: () => instance.unmount(),
  }
}

describe('useDisclosureClip', () => {
  test('展开有中间行高；收起期间保持 expanded=true，收完才切回 false', async () => {
    const mounted = await mountClip(true)
    try {
      const initialCount = mounted.records.length
      mounted.toggle()
      await sleep(DISCLOSURE_DURATION_MS + 100)
      const expandRecords = mounted.records.slice(initialCount)
      expect(
        expandRecords.some((item) => item.height !== undefined && item.height > 2 && item.height < 10),
      ).toBe(true)
      expect(expandRecords.some((item) => item.animating)).toBe(true)
      expect(expandRecords[expandRecords.length - 1]?.expanded).toBe(true)
      expect(expandRecords[expandRecords.length - 1]?.height).toBeUndefined()

      const collapseStart = mounted.records.length
      mounted.toggle()
      await sleep(DISCLOSURE_DURATION_MS + 100)
      const collapseRecords = mounted.records.slice(collapseStart)
      const animatingRecords = collapseRecords.filter((item) => item.animating)
      expect(animatingRecords.length).toBeGreaterThan(0)
      // 动画中的每一帧都保留展开内容
      expect(animatingRecords.every((item) => item.expanded)).toBe(true)
      expect(
        collapseRecords.some((item) => item.height !== undefined && item.height > 2 && item.height < 10),
      ).toBe(true)
      const last = collapseRecords[collapseRecords.length - 1]
      expect(last?.expanded).toBe(false)
      expect(last?.height).toBeUndefined()
    } finally {
      mounted.unmount()
    }
  })

  test('enabled=false 瞬时切换，不产生补间高度', async () => {
    const mounted = await mountClip(false)
    try {
      const initialCount = mounted.records.length
      mounted.toggle()
      await sleep(60)
      const after = mounted.records.slice(initialCount)
      expect(after.every((item) => item.height === undefined && !item.animating)).toBe(true)
      expect(after[after.length - 1]?.expanded).toBe(true)
    } finally {
      mounted.unmount()
    }
  })
})
