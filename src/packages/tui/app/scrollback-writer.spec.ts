/**
 * scrollback-writer 测试：条目渲染（CJK 折行 / OSC8 / SGR / 纯文本 / 净化）、
 * commit 只追加正 id 定稿条目、live 负 id 不落盘、内容变更另返 updates、
 * notice 换行与无备用屏/鼠标序列。
 *
 * @module dsc-tui/app/scrollback-writer.spec
 */
import { describe, expect, test } from 'vitest'
import type { ToolCallView, TranscriptEntry } from '@pneuma/runtime/contract.js'
import { displayWidth } from './display-width.js'
import { createScrollbackWriter, renderEntryLines } from './scrollback-writer.js'

const SGR_RE = /\x1b\[[0-9;?<]*[A-Za-z]/g
const OSC8_RE = /\x1b\]8;[^;\x07\x1b]*;[^\x07\x1b]*(?:\x07|\x1b\\)/g
const FORBIDDEN_RE =
  /\x1b\[\?1049[hl]|\x1b\[2J|\x1b\[\?1000[hl]|\x1b\[\?1002[hl]|\x1b\[\?1003[hl]|\x1b\[\?1006[hl]|\x1b\[\?2004[hl]|\x1b\[\?25l/

function plain(text: string): string {
  return text.replace(OSC8_RE, '').replace(SGR_RE, '')
}

function countOccurrences(haystack: string, needle: string): number {
  if (needle === '') return 0
  return haystack.split(needle).length - 1
}

function makeCollector(): { chunks: string[]; output: () => string; write: (chunk: string) => void } {
  const chunks: string[] = []
  return {
    chunks,
    output: () => chunks.join(''),
    write: (chunk: string) => {
      chunks.push(chunk)
    },
  }
}

const baseTool = (overrides: Partial<ToolCallView> = {}): ToolCallView => ({
  callId: 'call-1',
  name: 'bash',
  argsText: JSON.stringify({ command: 'ls -la' }),
  status: 'running',
  ...overrides,
})

describe('renderEntryLines 条目渲染', () => {
  test('user 超宽 CJK 按显示宽度折行，续行缩进对齐前缀', () => {
    const entry: TranscriptEntry = { kind: 'user', id: 1, text: '你好世界'.repeat(12) }
    const lines = renderEntryLines(entry, 20, { color: false })
    expect(lines.length).toBeGreaterThan(1)
    expect(lines[0]).toBe(`❯ ${lines[0]!.slice(2)}`)
    for (const line of lines) expect(displayWidth(plain(line))).toBeLessThanOrEqual(20)
    expect(lines.map((line) => plain(line)).join('').replace(/\s+/g, '')).toContain('你好世界')
    expect(lines.map((line) => line).join('')).not.toContain('\x1b')
  })

  test('text：markdown 链接输出完整成对 OSC8，代码块带 SGR；无 color 时纯文本', () => {
    const entry: TranscriptEntry = {
      kind: 'text',
      id: 2,
      text: '[docs](https://example.com/a) 与 **粗体**\n\n```ts\nconst value = 1\n```\n',
    }
    const colored = renderEntryLines(entry, 80, { color: true, theme: 'github-dark' }).join('\n')
    const open = '\x1b]8;;https://example.com/a\x07'
    const close = '\x1b]8;;\x07'
    expect(colored).toContain(open)
    expect(colored).toContain(close)
    expect(countOccurrences(colored, open)).toBe(countOccurrences(colored, close))
    expect(colored).toContain('\x1b[0;')
    expect(plain(colored)).toContain('docs')
    expect(plain(colored)).toContain('const value = 1')

    const plainLines = renderEntryLines(entry, 80, { color: false })
    const plainText = plainLines.join('\n')
    expect(plainText).not.toContain('\x1b')
    expect(plainText).toContain('docs')
    expect(plainText).toContain('https://example.com/a')
  })

  test('外来控制符与 ANSI 被剥离，不往终端注入', () => {
    const entry: TranscriptEntry = {
      kind: 'text',
      id: 3,
      text: 'safe\x1b[31mred\x07\x00\u202etail',
    }
    const plainText = renderEntryLines(entry, 60, { color: false }).join('\n')
    expect(plainText).toContain('safered')
    expect(plainText).not.toContain('\x1b')
    expect(plainText).not.toContain('\x07')
    expect(plainText).not.toContain('\x00')
    expect(plainText).not.toContain('\u202e')

    const colored = renderEntryLines(entry, 60, { color: true }).join('\n')
    expect(colored).not.toContain('\x1b[31m')
    expect(colored).not.toContain('\x07')
    expect(colored).not.toContain('\x00')
  })

  test('thinking：dim 标签 + 耗时，正文 dim；无 color 为纯文本', () => {
    const entry: TranscriptEntry = {
      kind: 'thinking',
      id: 4,
      text: 'pondering',
      durationMs: 2500,
    }
    const colored = renderEntryLines(entry, 60, { color: true }).join('\n')
    expect(plain(colored)).toContain('思考')
    expect(plain(colored)).toContain('2s')
    expect(plain(colored)).toContain('pondering')
    expect(colored).toMatch(/\x1b\[0;2;/)

    const plainText = renderEntryLines(entry, 60, { color: false }).join('\n')
    expect(plainText).not.toContain('\x1b')
    expect(plainText).toContain('pondering')
  })

  test('tool：卡片摘要包含名称 / 状态 / 参数 / 结果 / 改动', () => {
    const running: TranscriptEntry = { kind: 'tool', id: 5, call: baseTool() }
    const runningText = plain(renderEntryLines(running, 80, { color: false }).join('\n'))
    expect(runningText).toContain('调用 bash 工具')
    expect(runningText).toContain('执行中')
    expect(runningText).toContain('ls -la')

    const done: TranscriptEntry = {
      kind: 'tool',
      id: 6,
      call: baseTool({
        status: 'done',
        resultText: 'all good\nsecond line',
        durationMs: 1200,
        change: {
          path: 'src/demo.ts',
          added: 2,
          removed: 1,
          hunks: [],
          status: 'modified',
        },
      }),
    }
    const doneText = plain(renderEntryLines(done, 80, { color: false }).join('\n'))
    expect(doneText).toContain('完成')
    expect(doneText).toContain('1.2s')
    expect(doneText).toContain('all good')
    expect(doneText).toContain('src/demo.ts')
    expect(doneText).toContain('+2')
    expect(doneText).toContain('−1')
  })

  test('其余条目类型（plan/system/turn-end/重试/changes/turnDiff/subagent）都有输出', () => {
    const entries: Array<{ entry: TranscriptEntry; expectText: string }> = [
      {
        entry: { kind: 'plan', id: 10, plan: { file: 'plans/a.md', title: '实现计划', text: '', decision: 'pending' } },
        expectText: '实现计划',
      },
      { entry: { kind: 'system', id: 11, text: '系统提示内容', level: 'error' }, expectText: '系统提示内容' },
      { entry: { kind: 'turn-end', id: 12, reason: 'error' }, expectText: '过程失败' },
      { entry: { kind: 'turn-max-tokens', id: 13 }, expectText: '长度上限' },
      {
        entry: { kind: 'model-retry', id: 14, attempt: 2, maxRetries: 5, delayMs: 1500, text: 'HTTP 503' },
        expectText: '第 2/5 次重试',
      },
      {
        entry: {
          kind: 'changes',
          id: 15,
          file: { path: 'src/a.ts', added: 3, removed: 1, hunks: [], status: 'modified' },
        },
        expectText: 'src/a.ts',
      },
      {
        entry: {
          kind: 'turnDiff',
          id: 16,
          files: [
            { path: 'a.ts', added: 2, removed: 0, hunks: [], status: 'modified' },
            { path: 'b.ts', added: 1, removed: 1, hunks: [], status: 'modified' },
          ],
        },
        expectText: '本轮改动 2 个文件',
      },
      {
        entry: {
          kind: 'subagent',
          id: 17,
          sub: {
            name: 'worker',
            role: 'dev',
            task: '检查测试',
            state: 'working',
            rounds: 2,
            toolCalls: 3,
            lastTool: { name: 'bash', args: 'pnpm test', status: 'running' },
            outputLines: ['line one'],
          },
        },
        expectText: '检查测试',
      },
      {
        entry: {
          kind: 'world-state',
          id: 18,
          state: {
            sections: [
              { id: 'instructions', action: 'full', chars: 2000 },
              { id: 'model', action: 'replace', chars: 49 },
            ],
            chars: 2200,
          },
        },
        expectText: '会话状态 instructions、model',
      },
    ]
    for (const { entry, expectText } of entries) {
      const text = renderEntryLines(entry, 80, { color: false }).join('\n')
      expect(plain(text)).toContain(expectText)
    }
    const retryText = plain(
      renderEntryLines(
        { kind: 'model-retry', id: 18, attempt: 2, maxRetries: 5, delayMs: 1500, text: 'HTTP 503' },
        80,
        { color: false },
      ).join('\n'),
    )
    expect(retryText).toContain('HTTP 503')
  })
})

describe('createScrollbackWriter 追加输出', () => {
  test('无备用屏 / 鼠标 / 括弧粘贴序列；每个 chunk 以换行结束', () => {
    const collector = makeCollector()
    const writer = createScrollbackWriter({ write: collector.write, width: 60, color: false })
    const entries: TranscriptEntry[] = [
      { kind: 'user', id: 1, text: '你好' },
      { kind: 'text', id: 2, text: '回答' },
    ]
    const result = writer.commit(entries)
    expect(result.lines).toBeGreaterThan(0)
    expect(result.updates).toEqual([])
    expect(writer.writeNotice('一条通知')).toBeGreaterThan(0)
    writer.flush()
    const output = collector.output()
    expect(output.endsWith('\n')).toBe(true)
    expect(output).not.toMatch(FORBIDDEN_RE)
    expect(output).not.toContain('\x1b[?1049h')
    expect(output).not.toContain('\x1b[?1049l')
    for (const chunk of collector.chunks) expect(chunk.endsWith('\n')).toBe(true)
  })

  test('每条正 id 只输出一次；live 负 id 不落盘，tail 可返回', () => {
    const collector = makeCollector()
    const writer = createScrollbackWriter({ write: collector.write, width: 60, color: false })
    const first: TranscriptEntry[] = [
      { kind: 'text', id: 1, text: '第一条' },
      { kind: 'user', id: 2, text: '第二条' },
    ]
    const r1 = writer.commit(first)
    expect(r1.lines).toBeGreaterThan(0)
    expect(writer.hasPublished(1)).toBe(true)
    expect(writer.publishedIds()).toEqual([1, 2])

    const before = collector.output()
    const r2 = writer.commit(first)
    expect(r2).toEqual({ lines: 0, updates: [] })
    expect(collector.output()).toBe(before)

    const withLive: TranscriptEntry[] = [
      ...first,
      { kind: 'text', id: 3, text: '第三条' },
      { kind: 'text', id: -1, text: '流式尾巴' },
    ]
    const r3 = writer.commit(withLive)
    expect(r3.lines).toBeGreaterThan(0)
    expect(r3.updates).toEqual([])
    const output = collector.output()
    expect(countOccurrences(output, '第一条')).toBe(1)
    expect(countOccurrences(output, '第二条')).toBe(1)
    expect(countOccurrences(output, '第三条')).toBe(1)
    expect(output).not.toContain('流式尾巴')
    expect(writer.hasPublished(-1)).toBe(false)

    const tail = writer.tail(withLive)
    expect(plain(tail.join('\n'))).toContain('流式尾巴')
    expect(collector.output()).toBe(output)

    const r4 = writer.commit([{ kind: 'text', id: 4, text: '第四条' }])
    expect(r4.lines).toBeGreaterThan(0)
    expect(collector.output()).not.toContain('流式尾巴')
  })

  test('已输出条目内容变更：不重复写历史，另行更新行只返回一次', () => {
    const collector = makeCollector()
    const writer = createScrollbackWriter({ write: collector.write, width: 70, color: false })
    const running: TranscriptEntry = { kind: 'tool', id: 9, call: baseTool() }
    writer.commit([running])
    const afterFirst = collector.output()
    expect(plain(afterFirst)).toContain('执行中')

    const done: TranscriptEntry = {
      kind: 'tool',
      id: 9,
      call: baseTool({ status: 'done', resultText: 'all good' }),
    }
    const changed = writer.commit([done])
    expect(changed.lines).toBe(0)
    expect(changed.updates).toHaveLength(1)
    expect(changed.updates[0]!.id).toBe(9)
    expect(plain(changed.updates[0]!.lines.join('\n'))).toContain('完成')
    expect(plain(changed.updates[0]!.lines.join('\n'))).toContain('all good')
    // 历史输出没有追加，也没有重复旧行
    expect(collector.output()).toBe(afterFirst)

    const again = writer.commit([done])
    expect(again).toEqual({ lines: 0, updates: [] })
    expect(collector.output()).toBe(afterFirst)
  })

  test('writeNotice 净化控制符且以换行结束；dispose 后不再输出', () => {
    const collector = makeCollector()
    const writer = createScrollbackWriter({ write: collector.write, width: 40, color: false })
    const lines = writer.writeNotice('hello\x1b[31m red\x07\x00\nsecond')
    expect(lines).toBeGreaterThan(0)
    const output = collector.output()
    expect(output.endsWith('\n')).toBe(true)
    expect(output).not.toContain('\x1b')
    expect(output).not.toContain('\x07')
    expect(output).not.toContain('\x00')
    expect(plain(output)).toContain('hello')
    expect(plain(output)).toContain('second')

    const beforeDispose = collector.output()
    writer.dispose()
    expect(writer.commit([{ kind: 'text', id: 1, text: 'after dispose' }])).toEqual({ lines: 0, updates: [] })
    expect(writer.writeNotice('after dispose')).toBe(0)
    expect(collector.output()).toBe(beforeDispose)
  })

  test('reset 清空已输出集合后可重新输出同一 id', () => {
    const collector = makeCollector()
    const writer = createScrollbackWriter({ write: collector.write, width: 60, color: false })
    const entry: TranscriptEntry = { kind: 'text', id: 1, text: '重放内容' }
    writer.commit([entry])
    writer.reset()
    expect(writer.hasPublished(1)).toBe(false)
    writer.commit([entry])
    expect(countOccurrences(collector.output(), '重放内容')).toBe(2)
  })
})
