/**
 * 可见行表（`entry-visual-lines.ts`）与行高估算 / 真实渲染的一致性电池。
 *
 * 钉三件事：
 * 1. markdown 链接口径：`estimateLines`、`entryVisualLines` 与 `MarkdownView` 都走
 *    `layoutMarkdown` 的默认 `links: true`（只画链接文字，不补 `(url)`），含链接段落/长 URL
 *    换行时三处行数必须一致；
 * 2. 题面/工具卡的条目高度：题面行前的空行、压缩分隔线、图片行、steering 前缀宽度，
 *    以及工具卡半截参数预览行，都要和真实渲染（ChatView / ToolCard）同口径；
 * 3. 其余容易被可见行表漏算/多算的边界（空思考块、收工子代理）。
 *
 * 渲染走真 ink + 假 stdout，和 `chat-style.spec.ts` 同一套帧取法；纯函数断言放在渲染断言之前，
 * 失败时能直接看出是估算、可见行表还是渲染哪一侧错了。
 *
 * @module dsc/packages/tui/app/entry-visual-lines.spec
 */
import { PassThrough } from 'node:stream'
import { createElement } from 'react'
import { describe, expect, test } from 'vitest'
import type { TranscriptEntry } from '@pneuma/runtime/contract.js'
import { entryVisualLines } from './entry-visual-lines.js'
import { layoutMarkdown } from './markdown-layout.js'
import { estimateLines } from './scroll-model.js'

// 牵 ink 的模块在纯模块之后动态加载，和仓库里其它 TUI 渲染 spec 保持同一种装载顺序。
const { render, Box } = await import('ink')
const { Entry } = await import('./ChatView.js')

/** 把一条目渲染成裸行（剥掉 CSI，保留文字内容；只数行数用）。 */
async function renderEntry(entry: TranscriptEntry, width: number, expandThinking = false): Promise<string[]> {
  const stdout = new PassThrough() as PassThrough & { columns: number; rows: number; isTTY: boolean }
  stdout.columns = width + 6
  stdout.rows = 80
  stdout.isTTY = false
  let text = ''
  stdout.on('data', (chunk: Buffer) => {
    text += String(chunk)
  })
  const instance = render(
    createElement(Box, { width }, createElement(Entry, { entry, streaming: false, expandThinking, contentWidth: width })),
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

const LINK_CASES: Array<{ source: string; width: number }> = [
  {
    // 链接文字很短、目标 URL 很长：links:false 会补一长串 (url) 把行数撑开。
    source: `看[数据来源](https://example.com/${'a'.repeat(72)})即知`,
    width: 32,
  },
  {
    // 一段多个链接 + 中文自然折行。
    source:
      '先读[说明文档](https://example.com/docs/reference/very-long-path-1234567890)，再对照[实现源码](https://github.com/example/project/blob/main/src/deep/module.ts)确认。',
    width: 24,
  },
]

describe('① markdown 链接口径：估算 / 可见行表 / MarkdownView 同宽同源', () => {
  test('含链接段落与长 URL 换行：三处行数等于默认 links:true 的布局', async () => {
    for (const { source, width } of LINK_CASES) {
      const entry: TranscriptEntry = { kind: 'text', id: 1, text: source }
      const expected = layoutMarkdown(source, { width }).length
      const linksOff = layoutMarkdown(source, { width, links: false }).length
      // 先证明样例真的能区分口径，避免断言退化成「两边都错但相等」。
      expect(linksOff, `样例应在 links:false 下多折行：${source}`).toBeGreaterThan(expected)

      expect(estimateLines(entry, width)).toBe(expected)
      const visual = entryVisualLines(entry, { width })
      expect(visual).toHaveLength(expected)
      expect(visual.map((line) => line.text).join('\n')).not.toContain('https://')
      expect(await renderEntry(entry, width)).toHaveLength(expected)
    }
  })

  test('展开的思考块按同宽（contentWidth − 2）走默认 links:true 口径', async () => {
    const width = 24
    const source = `参考[文档](https://example.com/${'b'.repeat(64)})再继续写`
    const entry: TranscriptEntry = { kind: 'thinking', id: 2, text: source }
    const bodyLines = layoutMarkdown(source, { width: width - 2, tone: 'secondary' }).length
    const linksOff = layoutMarkdown(source, { width: width - 2, tone: 'secondary', links: false }).length
    expect(linksOff).toBeGreaterThan(bodyLines)

    expect(estimateLines(entry, width, { expandThinking: true })).toBe(1 + bodyLines)
    expect(entryVisualLines(entry, { width, expandedThinking: true })).toHaveLength(1 + bodyLines)
    expect(await renderEntry(entry, width, true)).toHaveLength(1 + bodyLines)
  })
})

describe('② 题面与工具卡：行高口径和真实渲染一致', () => {
  test('题面行前的空行进可见行表，估算 / 可见行表 / 渲染都算这一行', async () => {
    const entry: TranscriptEntry = { kind: 'user', id: 10, text: '你好' }
    const visual = entryVisualLines(entry, { width: 40 })
    expect(visual.map((line) => line.text)).toEqual(['', '❯ 你好'])
    expect(visual).toHaveLength(estimateLines(entry, 40))
    const rendered = await renderEntry(entry, 40)
    expect(rendered).toHaveLength(2)
    expect(rendered[0]).toBe('')
  })

  test('压缩分隔线 / 图片行都计入估算，顺序与 ChatView 一致', async () => {
    const entry: TranscriptEntry = {
      kind: 'user',
      id: 11,
      text: '摘要',
      compaction: { count: 2 },
      images: ['a.png', 'b.png'],
    }
    const visual = entryVisualLines(entry, { width: 40 })
    expect(visual.map((line) => line.text)).toEqual([
      '',
      '⎯ 已压缩历史 · 第 2 次 ⎯',
      '❯ 摘要',
      '  🖼 2 张图片',
    ])
    expect(visual).toHaveLength(4)
    expect(estimateLines(entry, 40)).toBe(4)
    expect(await renderEntry(entry, 40)).toHaveLength(4)
  })

  test('空题面仍画一行前缀；steering 前缀更宽，折行按 4 列算', async () => {
    const empty: TranscriptEntry = { kind: 'user', id: 12, text: '' }
    expect(entryVisualLines(empty, { width: 40 }).map((line) => line.text)).toEqual(['', '❯ '])
    expect(estimateLines(empty, 40)).toBe(2)
    expect(await renderEntry(empty, 40)).toHaveLength(2)

    const steering: TranscriptEntry = { kind: 'user', id: 13, text: 'a'.repeat(18), steering: true }
    expect(estimateLines(steering, 20)).toBe(3)
    expect(entryVisualLines(steering, { width: 20 })).toHaveLength(3)
    expect(await renderEntry(steering, 20)).toHaveLength(3)
  })

  test('工具卡：半截参数预览行按 ToolCard 的 hasPreview 口径（不限状态）', async () => {
    const cases: Array<{ entry: TranscriptEntry; lines: number }> = [
      {
        entry: {
          kind: 'tool',
          id: 20,
          call: { callId: 'c1', name: 'x', argsText: '', argsPreview: '{"a":', status: 'preparing' },
        },
        lines: 2,
      },
      {
        entry: {
          kind: 'tool',
          id: 21,
          call: { callId: 'c2', name: 'x', argsText: '', argsPreview: '{"a":', status: 'running' },
        },
        lines: 2,
      },
      {
        entry: {
          kind: 'tool',
          id: 22,
          call: { callId: 'c3', name: 'x', argsText: '', argsPreview: '{"a":', status: 'done' },
        },
        lines: 2,
      },
      {
        entry: {
          kind: 'tool',
          id: 23,
          call: { callId: 'c4', name: 'x', argsText: '{}', argsPreview: '{"a":', status: 'done' },
        },
        lines: 1,
      },
    ]
    for (const { entry, lines } of cases) {
      expect(estimateLines(entry, 60), `id ${entry.id}`).toBe(lines)
      expect(entryVisualLines(entry, { width: 60 }), `id ${entry.id}`).toHaveLength(lines)
      expect(await renderEntry(entry, 60), `id ${entry.id}`).toHaveLength(lines)
    }
  })
})

describe('③ 其余可见行表的确定性对齐', () => {
  test('空思考块折叠/展开都只剩标签一行', async () => {
    const entry: TranscriptEntry = { kind: 'thinking', id: 30, text: '' }
    expect(estimateLines(entry, 80)).toBe(1)
    expect(entryVisualLines(entry, { width: 80 })).toHaveLength(1)
    expect(await renderEntry(entry, 80)).toHaveLength(1)
    expect(estimateLines(entry, 80, { expandThinking: true })).toBe(1)
    expect(entryVisualLines(entry, { width: 80, expandedThinking: true })).toHaveLength(1)
    expect(await renderEntry(entry, 80, true)).toHaveLength(1)
  })

  test('收工子代理不画瀑布，失败只多一行错误', async () => {
    const idle: TranscriptEntry = {
      kind: 'subagent',
      id: 31,
      sub: { name: 'a', role: 'r', task: 't', state: 'idle', rounds: 1, toolCalls: 2, outputLines: ['一', '二', '三'] },
    }
    expect(estimateLines(idle, 60)).toBe(1)
    expect(entryVisualLines(idle, { width: 60 })).toHaveLength(1)
    expect(await renderEntry(idle, 60)).toHaveLength(1)

    const failed: TranscriptEntry = {
      kind: 'subagent',
      id: 32,
      sub: { name: 'a', role: 'r', task: 't', state: 'failed', rounds: 1, toolCalls: 2, outputLines: ['一'], error: '炸了' },
    }
    expect(estimateLines(failed, 60)).toBe(2)
    expect(entryVisualLines(failed, { width: 60 })).toHaveLength(2)
    expect(await renderEntry(failed, 60)).toHaveLength(2)
  })

  test('world-state 卡在 alternate 视图渲染一行摘要，与行估算/可见行表同口径', async () => {
    const entry: TranscriptEntry = {
      kind: 'world-state',
      id: 33,
      state: {
        sections: [
          { id: 'instructions', action: 'full', chars: 100 },
          { id: 'model', action: 'replace', chars: 20 },
        ],
        chars: 1500,
      },
    }
    expect(estimateLines(entry, 80)).toBe(1)
    const visual = entryVisualLines(entry, { width: 80 })
    expect(visual).toHaveLength(1)
    expect(visual[0]?.text).toBe('◈ 会话状态 instructions、model · 1500 字')
    expect(await renderEntry(entry, 80)).toHaveLength(1)
    const narrow = entryVisualLines(entry, { width: 20 })
    expect(narrow.length).toBeGreaterThan(1)
    expect(estimateLines(entry, 20)).toBe(narrow.length)
    expect(await renderEntry(entry, 20)).toHaveLength(narrow.length)
  })
})
