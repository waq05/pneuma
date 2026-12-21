/**
 * 工具卡展开行数：`estimateLines` / `entryVisualLines` / 真 `Entry` 渲染三处对齐。
 *
 * 钉住以前漏掉的展开口径：参数（去尾空行、200 行上限 + 提示）、结果、改动、
 * 展示卡片、子调用（20 条上限 + 隐藏提示）与预览行互斥条件。
 *
 * @module dsc/packages/tui/app/tool-expanded-estimate.spec
 */
import { PassThrough } from 'node:stream'
import { createElement } from 'react'
import { describe, expect, test } from 'vitest'
import type { TranscriptEntry } from '@pneuma/runtime/contract.js'
import { Box } from 'ink'
import { entryVisualLines } from './entry-visual-lines.js'
import { estimateLines } from './scroll-model.js'

const { render } = await import('ink')
const { Entry } = await import('./ChatView.js')

async function renderEntry(entry: TranscriptEntry, width: number, expanded: boolean): Promise<string[]> {
  const stdout = new PassThrough() as PassThrough & { columns: number; rows: number; isTTY: boolean }
  stdout.columns = width + 8
  stdout.rows = 120
  stdout.isTTY = false
  let text = ''
  stdout.on('data', (chunk: Buffer) => {
    text += String(chunk)
  })
  const instance = render(
    createElement(
      Box,
      { width },
      createElement(Entry, {
        entry,
        streaming: false,
        expandThinking: false,
        toolOverrides: new Map(expanded ? [[entry.id, true]] : []),
        contentWidth: width,
      }),
    ),
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      exitOnCtrlC: false,
      patchConsole: false,
    },
  )
  await new Promise((resolveTick) => setTimeout(resolveTick, 150))
  instance.unmount()
  const at = text.lastIndexOf('\x1b[2K')
  const tail = (at < 0 ? text : text.slice(at)).replace(/\n$/, '')
  const lines = tail
    .split('\n')
    .map((line) => line.replace(/^\x1b\[2K/, '').replace(/\x1b\[[0-9;?<]*[A-Za-z]/g, ''))
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

const EXPANDED_TOOL: TranscriptEntry = {
  kind: 'tool',
  id: 40,
  call: {
    callId: 'c1',
    name: 'edit',
    argsText: '{"path":"a.ts",\n"text":"hi"}',
    resultText: '改好了\n第二行\n',
    status: 'done',
    change: { path: 'a.ts', added: 2, removed: 1, status: 'modified', hunks: [] },
    presentation: { result: { card: 'diff' } },
    subCalls: [
      {
        callId: 's1',
        name: 'read',
        argsText: '{"path":"a.ts"}',
        resultText: 'x',
        status: 'done',
        durationMs: 12,
      },
      {
        callId: 's2',
        name: 'grep',
        argsText: '{"q":"hi"}',
        status: 'running',
      },
    ],
  },
}

describe('工具卡展开：估算 / 可视线 / 实际渲染同口径', () => {
  test('参数 + 结果 + 改动 + 展示卡片 + 子调用（结果尾空行不计数）', async () => {
    const width = 72
    const expandedMap = new Map([[EXPANDED_TOOL.id, true]])
    const rendered = await renderEntry(EXPANDED_TOOL, width, true)
    const estimated = estimateLines(EXPANDED_TOOL, width, { toolOverrides: expandedMap })
    const visual = entryVisualLines(EXPANDED_TOOL, { width, expandedTool: true })
    // 1 标题 + 2 参数 + 2 结果（尾空行被 linesOf 去掉）+ 1 改动 + 1 卡片 + 2 子调用 = 9
    expect(rendered).toHaveLength(9)
    expect(estimated).toBe(rendered.length)
    expect(visual).toHaveLength(rendered.length)
    expect(visual.map((line) => line.text).join('\n')).toContain('◇ 卡片：diff')
  })

  test('半截预览在展开态保留且参数原文不再重复画，结果照常展开', async () => {
    const width = 60
    const previewEntry: TranscriptEntry = {
      kind: 'tool',
      id: 41,
      call: {
        callId: 'c2',
        name: 'write',
        argsText: '',
        argsPreview: '{"path":"b.ts",',
        resultText: '第一行\n第二行',
        status: 'running',
      },
    }
    const rendered = await renderEntry(previewEntry, width, true)
    // 1 标题 + 1 预览 + 2 结果 = 4
    expect(rendered).toHaveLength(4)
    expect(estimateLines(previewEntry, width, { toolOverrides: new Map([[41, true]]) })).toBe(4)
    expect(entryVisualLines(previewEntry, { width, expandedTool: true })).toHaveLength(4)
  })

  test('折叠态行数仍按 1 行（预览 2 行），与展开变体互不污染', () => {
    expect(estimateLines(EXPANDED_TOOL, 72)).toBe(1)
    expect(estimateLines(EXPANDED_TOOL, 72, { toolOverrides: new Map([[40, true]]) })).toBe(9)
    expect(
      estimateLines(EXPANDED_TOOL, 72, { expandedOverride: false }),
    ).toBe(1)
  })
})
