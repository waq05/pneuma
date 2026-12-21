/**
 * 流式 Markdown 控制器测试：完整行提交、代码围栏 / 表格 holdback、提交 tick 节流、
 * 超长 chunk 分块与空文本。每个用例都校验 `committedText + tailText === fullText` 不变式。
 *
 * @module dsc/packages/tui/app/streaming-controller.spec
 */
import { describe, expect, test } from 'vitest'
import {
  chunkText,
  createStreamingController,
  type StreamingPushResult,
} from './streaming-controller.js'

function expectInvariant(result: StreamingPushResult, fullText: string): void {
  expect(result.committedText + result.tailText).toBe(fullText)
}

describe('① 完整行与最后一行半截', () => {
  test('空文本返回空结果且不提交', () => {
    const controller = createStreamingController()
    const result = controller.push('', 100)
    expect(result).toEqual({
      committedText: '',
      tailText: '',
      holdback: 'none',
      committedAt: null,
    })
    expect(controller.committedText).toBe('')
    expect(controller.previewText).toBe('')
  })

  test('首个 push 立即提交完整行，半截行按 partial-line 压住', () => {
    const controller = createStreamingController({ commitIntervalMs: 50 })
    const result = controller.push('hello\nwor', 1000)
    expect(result.committedText).toBe('hello\n')
    expect(result.tailText).toBe('wor')
    expect(result.holdback).toBe('partial-line')
    expect(result.committedAt).toBe(1000)
    expectInvariant(result, 'hello\nwor')
  })

  test('没有换行的单行一直留在 tail', () => {
    const controller = createStreamingController()
    const result = controller.push('还没有换行', 10)
    expect(result.committedText).toBe('')
    expect(result.tailText).toBe('还没有换行')
    expect(result.holdback).toBe('partial-line')
    expect(result.committedAt).toBeNull()
  })
})

describe('② 代码围栏 holdback', () => {
  test('未闭合 ``` 围栏：只提交围栏之前，围栏整段压住', () => {
    const controller = createStreamingController({ commitIntervalMs: 50 })
    const text = 'intro\n```js\nconst a = 1\n'
    const result = controller.push(text, 0)
    expect(result.committedText).toBe('intro\n')
    expect(result.tailText).toBe('```js\nconst a = 1\n')
    expect(result.holdback).toBe('fence')
    expectInvariant(result, text)
  })

  test('围栏闭合后释放整段', () => {
    const controller = createStreamingController({ commitIntervalMs: 50 })
    controller.push('intro\n```js\nconst a = 1\n', 0)
    const closed = 'intro\n```js\nconst a = 1\n```\n'
    const result = controller.push(closed, 100)
    expect(result.committedText).toBe(closed)
    expect(result.tailText).toBe('')
    expect(result.holdback).toBe('none')
    expect(result.committedAt).toBe(100)
  })

  test('~~~ 围栏同样生效，且不同字符不能互相闭合', () => {
    const controller = createStreamingController({ commitIntervalMs: 50 })
    const open = 'text\n~~~md\n# hi\n'
    const first = controller.push(open, 0)
    expect(first.committedText).toBe('text\n')
    expect(first.holdback).toBe('fence')

    const wrongClose = 'text\n~~~md\n# hi\n```\n'
    const second = controller.push(wrongClose, 100)
    expect(second.committedText).toBe('text\n')
    expect(second.holdback).toBe('fence')

    const rightClose = 'text\n~~~md\n# hi\n~~~\n'
    const third = controller.push(rightClose, 200)
    expect(third.committedText).toBe(rightClose)
    expect(third.holdback).toBe('none')
  })

  test('闭合行还没换行时仍按 fence 压住', () => {
    const controller = createStreamingController({ commitIntervalMs: 50 })
    const result = controller.push('```\nbody\n```', 0)
    expect(result.committedText).toBe('')
    expect(result.holdback).toBe('fence')
    expect(result.tailText).toBe('```\nbody\n```')
  })
})

describe('③ 表格 holdback', () => {
  test('疑似表头等分隔行：先压住，分隔行到达后整表提交', () => {
    const controller = createStreamingController({ commitIntervalMs: 50 })
    const header = '| 名称 | 值 |\n'
    const first = controller.push(header, 0)
    expect(first.committedText).toBe('')
    expect(first.tailText).toBe(header)
    expect(first.holdback).toBe('table')
    expect(first.committedAt).toBeNull()

    const withSeparator = `${header}| :-- | --: |\n`
    const second = controller.push(withSeparator, 100)
    expect(second.committedText).toBe(withSeparator)
    expect(second.tailText).toBe('')
    expect(second.holdback).toBe('none')
  })

  test('普通含管道文本下一行不是分隔行时释放；转义管道不算表格', () => {
    const controller = createStreamingController({ commitIntervalMs: 50 })
    const first = controller.push('a | b\n', 0)
    expect(first.holdback).toBe('table')
    const second = controller.push('a | b\n普通段落\n', 100)
    expect(second.committedText).toBe('a | b\n普通段落\n')
    expect(second.holdback).toBe('none')

    const escaped = 'a \\| b\n'
    const third = createStreamingController().push(escaped, 0)
    expect(third.committedText).toBe(escaped)
    expect(third.holdback).toBe('none')
  })

  test('已成立的表格行末半截按 partial-line 压住，换行后提交', () => {
    const controller = createStreamingController({ commitIntervalMs: 50 })
    const base = '| a | b |\n| --- | --- |\n'
    controller.push(base, 0)
    const partialRow = `${base}| 1 | 2`
    const mid = controller.push(partialRow, 100)
    expect(mid.committedText).toBe(base)
    expect(mid.tailText).toBe('| 1 | 2')
    expect(mid.holdback).toBe('partial-line')
    const done = controller.push(`${partialRow}\n`, 200)
    expect(done.committedText).toBe(`${partialRow}\n`)
    expect(done.tailText).toBe('')
    expect(done.holdback).toBe('none')
  })
})

describe('④ 提交 tick 节流', () => {
  test('未到间隔只更新 preview / tail，不推进 committedText；到点再提交', () => {
    const controller = createStreamingController({ commitIntervalMs: 50 })
    const first = controller.push('a\n', 0)
    expect(first.committedText).toBe('a\n')
    expect(first.committedAt).toBe(0)

    const second = controller.push('a\nb\n', 10)
    expect(second.committedText).toBe('a\n')
    expect(second.tailText).toBe('b\n')
    expect(second.holdback).toBe('none')
    expect(second.committedAt).toBe(0)
    expect(controller.previewText).toBe('a\nb\n')
    expectInvariant(second, 'a\nb\n')

    const third = controller.push('a\nb\nc\n', 60)
    expect(third.committedText).toBe('a\nb\nc\n')
    expect(third.tailText).toBe('')
    expect(third.committedAt).toBe(60)
  })

  test('commitIntervalMs=0 时每次 push 都能提交', () => {
    const controller = createStreamingController({ commitIntervalMs: 0 })
    expect(controller.push('a\n', 0).committedText).toBe('a\n')
    expect(controller.push('a\nb\n', 0).committedText).toBe('a\nb\n')
  })

  test('reset 清空状态；输入不再以已提交前缀开头时自动重置', () => {
    const controller = createStreamingController({ commitIntervalMs: 50 })
    controller.push('old\n', 0)
    controller.reset()
    expect(controller.committedText).toBe('')
    expect(controller.committedAt).toBeNull()
    const replaced = controller.push('new\n', 10)
    expect(replaced.committedText).toBe('new\n')
    expect(replaced.committedAt).toBe(10)

    // 输入被替换成完全不同的内容：旧前缀失效，自动重新开始。
    const swapped = controller.push('another\n', 20)
    expect(swapped.committedText).toBe('another\n')
    expect(swapped.committedAt).toBe(20)
  })
})

describe('⑤ chunkText 与单帧分块提交', () => {
  test('chunkText 按上限切块、优先换行、空串返回空数组', () => {
    expect(chunkText('abcdef', 2)).toEqual(['ab', 'cd', 'ef'])
    expect(chunkText('', 4)).toEqual([])
    expect(chunkText('abc\ndef', 5)).toEqual(['abc\n', 'def'])
    // 非正 / 非法上限夹成 1，不会死循环。
    expect(chunkText('abc', 0)).toEqual(['a', 'b', 'c'])
    expect(chunkText('abc', Number.NaN)).toEqual(['a', 'b', 'c'])
  })

  test('chunkText 不劈开代理对（emoji）与 CRLF', () => {
    const chunks = chunkText('a😀b', 2)
    expect(chunks).toEqual(['a', '😀', 'b'])
    expect(chunks.join('')).toBe('a😀b')

    const crlf = chunkText('ab\r\ncd', 3)
    expect(crlf.join('')).toBe('ab\r\ncd')
    expect(crlf.some((chunk) => chunk.endsWith('\r'))).toBe(false)
  })

  test('maxCharsPerFrame 限制每次提交量，重复 push 分帧排空', () => {
    const controller = createStreamingController({ commitIntervalMs: 10, maxCharsPerFrame: 4 })
    const full = 'abcdefgh\n'
    const first = controller.push(full, 0)
    expect(first.committedText).toBe('abcd')
    expect(first.tailText).toBe('efgh\n')
    expect(first.committedAt).toBe(0)
    expectInvariant(first, full)

    // 未到 tick：即使重复 push 也不推进。
    const throttled = controller.push(full, 5)
    expect(throttled.committedText).toBe('abcd')
    expect(throttled.committedAt).toBe(0)

    const second = controller.push(full, 10)
    expect(second.committedText).toBe('abcdefgh')
    expect(second.tailText).toBe('\n')
    expect(second.committedAt).toBe(10)

    const third = controller.push(full, 20)
    expect(third.committedText).toBe(full)
    expect(third.tailText).toBe('')
    expect(third.committedAt).toBe(20)
  })
})

describe('⑥ pendingCommit（节流/分块补刷信号）', () => {
  test('被 maxCharsPerFrame / 节流挡住时为 true，排空与结构 holdback 时为 false', () => {
    const controller = createStreamingController({ commitIntervalMs: 10, maxCharsPerFrame: 4 })
    const full = 'abcdefgh\n'
    expect(controller.push(full, 0).committedText).toBe('abcd')
    expect(controller.pendingCommit).toBe(true)
    controller.push(full, 5)
    expect(controller.pendingCommit).toBe(true)
    expect(controller.push(full, 10).committedText).toBe('abcdefgh')
    expect(controller.pendingCommit).toBe(true)
    expect(controller.push(full, 20).committedText).toBe(full)
    expect(controller.pendingCommit).toBe(false)

    const fence = createStreamingController({ commitIntervalMs: 50 })
    const open = 'intro\n```js\nconst a = 1\n'
    expect(fence.push(open, 0).holdback).toBe('fence')
    expect(fence.pendingCommit).toBe(false)
    fence.push('intro\n```js\nconst a = 1\n```\n', 100)
    expect(fence.pendingCommit).toBe(false)

    const partial = createStreamingController({ commitIntervalMs: 50 })
    partial.push('no newline yet', 0)
    expect(partial.pendingCommit).toBe(false)
  })
})
