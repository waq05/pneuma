/**
 * rich-history 测试：string[] 兼容、富附件保留、作用域去重、容量、会话过滤、
 * updateEntry 不可变更新与 Ctrl+R 搜索高亮。
 *
 * @module dsc/packages/tui/app/rich-history.spec
 */
import { describe, expect, test } from 'vitest'
import {
  RICH_HISTORY_LIMIT,
  createRichHistory,
  entriesForSession,
  historySearchRows,
  historyTexts,
  recordRichEntry,
  updateEntry,
} from './rich-history.js'

describe('createRichHistory', () => {
  test('兼容 history-store 的 string[]：顺序保留（新的在前），ts 为 0', () => {
    expect(createRichHistory(['first', 'second'])).toEqual([
      { text: 'first', ts: 0 },
      { text: 'second', ts: 0 },
    ])
    expect(createRichHistory()).toEqual([])
  })

  test('富条目保留附件 / 会话 / 来源元数据', () => {
    const image = {
      kind: 'image',
      name: 'shot.png',
      path: '/tmp/shot.png',
      bytes: 1024,
      width: 320,
      height: 200,
    }
    const file = { kind: 'file', name: 'notes.md', path: '/tmp/notes.md' }
    const entries = createRichHistory([
      {
        text: '看看这两张图',
        ts: 42,
        attachments: [image, file],
        sessionKey: 's1',
        source: 'composer',
      },
      'plain',
    ])
    expect(entries).toEqual([
      {
        text: '看看这两张图',
        ts: 42,
        attachments: [image, file],
        sessionKey: 's1',
        source: 'composer',
      },
      { text: 'plain', ts: 0 },
    ])
    expect(entries[0]?.attachments).toEqual([image, file])
  })

  test('跳过空 / 纯空白文本，同作用域重复保留首次出现', () => {
    const entries = createRichHistory(['a', '', '   ', 'b', 'a', { text: 'a', ts: 9 }])
    expect(entries.map((entry) => entry.text)).toEqual(['a', 'b'])
    expect(entries[0]?.ts).toBe(0)
  })

  test('容量上限截断最旧的', () => {
    const entries = createRichHistory(['1', '2', '3', '4'], { limit: 2 })
    expect(entries.map((entry) => entry.text)).toEqual(['1', '2'])
    expect(createRichHistory(['1'], { limit: 0 })).toEqual([])
  })
})

describe('recordRichEntry', () => {
  test('新的在前、附件保留、不修改原数组', () => {
    const history = createRichHistory(['old'])
    const image = { kind: 'image', name: 'img.png', path: '/tmp/img.png' }
    const next = recordRichEntry(history, {
      text: 'new task',
      ts: 100,
      attachments: [image],
      sessionKey: 's1',
      source: 'composer',
    })
    expect(next).toEqual([
      {
        text: 'new task',
        ts: 100,
        attachments: [image],
        sessionKey: 's1',
        source: 'composer',
      },
      { text: 'old', ts: 0 },
    ])
    expect(history).toEqual([{ text: 'old', ts: 0 }])
    expect(next[0]?.attachments).toEqual([image])
  })

  test('同作用域同文本去重置顶，新附件的元数据覆盖旧条目', () => {
    let history = createRichHistory([])
    history = recordRichEntry(history, {
      text: 'same',
      ts: 1,
      sessionKey: 's1',
      attachments: [{ kind: 'image', name: 'old.png' }],
    })
    history = recordRichEntry(history, { text: 'other', ts: 2, sessionKey: 's1' })
    history = recordRichEntry(history, {
      text: 'same',
      ts: 3,
      sessionKey: 's1',
      attachments: [{ kind: 'image', name: 'new.png' }],
    })
    expect(history.map((entry) => entry.text)).toEqual(['same', 'other'])
    expect(history[0]).toMatchObject({
      text: 'same',
      ts: 3,
      sessionKey: 's1',
      attachments: [{ kind: 'image', name: 'new.png' }],
    })
  })

  test('不同会话的同文本各自保留；无会话作用域按全局去重', () => {
    let history = createRichHistory([])
    history = recordRichEntry(history, { text: 'same', ts: 1, sessionKey: 's1' })
    history = recordRichEntry(history, { text: 'same', ts: 2, sessionKey: 's2' })
    expect(history).toHaveLength(2)
    expect(history.map((entry) => entry.sessionKey)).toEqual(['s2', 's1'])

    let global = createRichHistory([])
    global = recordRichEntry(global, 'global same', { now: () => 10 })
    global = recordRichEntry(global, 'global same', { now: () => 20 })
    expect(global).toEqual([{ text: 'global same', ts: 20 }])
  })

  test('容量上限与默认 200 条', () => {
    let limited = createRichHistory([])
    for (const text of ['a', 'b', 'c', 'd']) {
      limited = recordRichEntry(limited, text, { limit: 3, now: () => 1 })
    }
    expect(limited.map((entry) => entry.text)).toEqual(['d', 'c', 'b'])
    expect(recordRichEntry(limited, 'x', { limit: 0 })).toEqual([])

    let full = createRichHistory([])
    for (let index = 0; index < RICH_HISTORY_LIMIT + 5; index += 1) {
      full = recordRichEntry(full, `entry-${String(index)}`, { now: () => index })
    }
    expect(full).toHaveLength(RICH_HISTORY_LIMIT)
    expect(full[0]?.text).toBe(`entry-${String(RICH_HISTORY_LIMIT + 4)}`)
    expect(full[full.length - 1]?.text).toBe('entry-5')
  })

  test('纯空白忽略、字符串用 now()/默认会话与来源', () => {
    const history = createRichHistory(['keep'])
    expect(recordRichEntry(history, '   ')).toEqual(history)
    const next = recordRichEntry(history, 'from string', { now: () => 77 })
    expect(next[0]).toEqual({ text: 'from string', ts: 77 })
    const scoped = recordRichEntry([], { text: 'scoped', ts: 1 }, { sessionKey: 's9', source: 'tests' })
    expect(scoped[0]).toEqual({
      text: 'scoped',
      ts: 1,
      sessionKey: 's9',
      source: 'tests',
    })
  })
})

describe('historyTexts / entriesForSession', () => {
  const entries = createRichHistory([
    { text: 'a-s1', ts: 4, sessionKey: 's1' },
    { text: 'b-s2', ts: 3, sessionKey: 's2' },
    { text: 'c-global', ts: 2 },
    { text: 'd-s1', ts: 1, sessionKey: 's1', attachments: [{ kind: 'file', name: 'd.txt' }] },
  ])

  test('historyTexts 回出纯文本数组（顺序不变）', () => {
    expect(historyTexts(entries)).toEqual(['a-s1', 'b-s2', 'c-global', 'd-s1'])
    expect(historyTexts(['plain', { text: 'rich', ts: 1 }])).toEqual(['plain', 'rich'])
  })

  test('按会话过滤 vs 全局视图（省略/空串返回全部）', () => {
    expect(entriesForSession(entries, 's1').map((entry) => entry.text)).toEqual(['a-s1', 'd-s1'])
    expect(entriesForSession(entries, 's1')[1]?.attachments).toEqual([{ kind: 'file', name: 'd.txt' }])
    expect(entriesForSession(entries, 'missing')).toEqual([])
    expect(entriesForSession(entries).map((entry) => entry.text)).toEqual([
      'a-s1',
      'b-s2',
      'c-global',
      'd-s1',
    ])
    expect(entriesForSession(entries, '').map((entry) => entry.text)).toEqual([
      'a-s1',
      'b-s2',
      'c-global',
      'd-s1',
    ])
  })
})

describe('updateEntry', () => {
  const entries = createRichHistory([
    { text: 'first', ts: 3, sessionKey: 's1' },
    { text: 'second', ts: 2, attachments: [{ kind: 'image', name: 'a.png' }] },
  ])

  test('按下标更新文本 / 时间 / 附件 / 来源，不改原数组', () => {
    const updated = updateEntry(entries, 1, {
      text: 'second-edited',
      ts: 10,
      attachments: [{ kind: 'file', name: 'b.md' }],
      source: 'rewrite',
    })
    expect(updated[1]).toEqual({
      text: 'second-edited',
      ts: 10,
      attachments: [{ kind: 'file', name: 'b.md' }],
      source: 'rewrite',
    })
    expect(updated[0]).toBe(entries[0])
    expect(entries[1]?.text).toBe('second')
  })

  test('按文本或判定函数匹配；显式 undefined 移除可选字段；未命中返回浅拷贝', () => {
    const byText = updateEntry(entries, 'first', { sessionKey: 's2' })
    expect(byText[0]).toEqual({ text: 'first', ts: 3, sessionKey: 's2' })

    const byPredicate = updateEntry(entries, (entry) => entry.text === 'second', {
      attachments: undefined,
    })
    expect(byPredicate[1]).toEqual({ text: 'second', ts: 2 })

    const missing = updateEntry(entries, 99, { text: 'nope' })
    expect(missing).toEqual(entries)
    expect(missing).not.toBe(entries)
  })
})

describe('historySearchRows', () => {
  const image = { kind: 'image', name: 'status.png', path: '/tmp/status.png' }
  const oldest = { kind: 'file', name: 'old.txt' }
  const entries = createRichHistory([
    { text: 'git status', ts: 50, sessionKey: 's1', attachments: [image] },
    { text: 'npm test', ts: 40 },
    { text: 'GIT commit', ts: 30, sessionKey: 's2' },
    { text: 'git status', ts: 20, sessionKey: 's3', attachments: [oldest] },
  ])

  test('不区分大小写子串匹配、最近优先去重、保留富条目与原始下标', () => {
    const rows = historySearchRows(entries, 'git')
    expect(rows).toHaveLength(2)
    expect(rows[0]).toEqual({
      index: 0,
      entry: entries[0],
      text: 'git status',
      ranges: [{ start: 0, end: 3 }],
    })
    expect(rows[0]?.entry.attachments).toEqual([image])
    expect(rows[1]).toEqual({
      index: 2,
      entry: entries[2],
      text: 'GIT commit',
      ranges: [{ start: 0, end: 3 }],
    })
    expect(rows[1]?.entry.sessionKey).toBe('s2')
  })

  test('空查询返回全部去重条目（无高亮）；无匹配返回空数组', () => {
    const rows = historySearchRows(entries, '')
    expect(rows.map((row) => row.text)).toEqual(['git status', 'npm test', 'GIT commit'])
    expect(rows.every((row) => row.ranges.length === 0)).toBe(true)
    expect(historySearchRows(entries, 'zzz')).toEqual([])
  })

  test('多条高亮 / CJK UTF-16 区间 / 正则元字符按字面匹配', () => {
    const history = createRichHistory([
      { text: 'foo bar foo', ts: 3 },
      { text: '你好世界', ts: 2 },
      { text: 'a+b', ts: 1 },
    ])
    expect(historySearchRows(history, 'foo')[0]?.ranges).toEqual([
      { start: 0, end: 3 },
      { start: 8, end: 11 },
    ])
    expect(historySearchRows(history, '世界')[0]).toMatchObject({
      index: 1,
      text: '你好世界',
      ranges: [{ start: 2, end: 4 }],
    })
    expect(historySearchRows(history, 'a+b')[0]).toMatchObject({
      index: 2,
      text: 'a+b',
      ranges: [{ start: 0, end: 3 }],
    })
  })

  test('给 sessionKey 只在会话内搜索，下标仍指向原 entries', () => {
    expect(historySearchRows(entries, 'git', 's2').map((row) => row.index)).toEqual([2])
    expect(historySearchRows(entries, 'git', 's1').map((row) => row.index)).toEqual([0])
    expect(historySearchRows(entries, 'git', 'missing')).toEqual([])
    expect(historySearchRows(entries, 'git', '').map((row) => row.index)).toEqual([0, 2])
  })
})
