/**
 * SideAskOverlay：折行后按 viewportLines + scroll 切片展示（F-16 第 7 条）。
 *
 * @module dsc-tui/app/side-ask-overlay.spec
 */
import { PassThrough } from 'node:stream'
import { createElement } from 'react'
import { describe, expect, test } from 'vitest'
import { render } from 'ink'
import { SideAskOverlay, sideAskLines } from './SideAskOverlay.js'

const ANSI = /\x1b\[[0-9;?<]*[A-Za-z]/g

async function frameOf(props: Parameters<typeof SideAskOverlay>[0]): Promise<string> {
  const stdout = new PassThrough() as PassThrough & { columns: number; rows: number; isTTY: boolean }
  stdout.columns = 80
  stdout.rows = 20
  stdout.isTTY = false
  let output = ''
  stdout.on('data', (chunk: Buffer) => {
    output += String(chunk)
  })
  const instance = render(createElement(SideAskOverlay, props), {
    stdout: stdout as unknown as NodeJS.WriteStream,
    exitOnCtrlC: false,
    patchConsole: false,
  })
  await new Promise((resolve) => setTimeout(resolve, 120))
  instance.unmount()
  return output.replace(ANSI, '')
}

describe('SideAskOverlay 滚动', () => {
  const state = {
    question: '问题',
    quote: '',
    phase: 'done' as const,
    requestId: 'r1',
    result: {
      text: Array.from({ length: 20 }, (_, index) => `row-${String(index)}`).join('\n'),
      model: 'm',
      ms: 5,
      stopped: false,
    },
  }

  test('按 viewportLines 切片并显示行区间；scroll 改变可见段', async () => {
    expect(sideAskLines(state, 40).length).toBeGreaterThan(20)
    const top = await frameOf({ state, width: 76, scroll: 0, viewportLines: 4 })
    expect(top).toContain('row-0')
    expect(top).not.toContain('row-10')
    expect(top).toContain('第 1–4/')

    const scrolled = await frameOf({ state, width: 76, scroll: 5, viewportLines: 4 })
    // 第 0 行是「问：问题」，row-0 在第 1 行；scroll=5 从 row-4 开始。
    expect(scrolled).toContain('row-4')
    expect(scrolled).not.toContain('row-0')
    expect(scrolled).toContain('第 6–9/')
  })
})
