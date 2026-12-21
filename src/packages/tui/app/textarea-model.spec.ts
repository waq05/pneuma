/**
 * textarea-model 行为测试：字素（emoji/组合）、CJK、词移动、kill/yank、历史栈、
 * 可视折行与 caret 行列。
 *
 * @module dsc/packages/tui/app/textarea-model.spec
 */
import { describe, expect, test } from 'vitest'
import {
  backspaceGrapheme,
  breakEditGroup,
  canRedo,
  canUndo,
  clampCaret,
  createTextAreaHistory,
  createTextAreaState,
  deleteBackward,
  deleteForward,
  insertText,
  killToEnd,
  killToStart,
  killWordBack,
  moveDocEnd,
  moveDocStart,
  moveLeft,
  moveLineEnd,
  moveLineStart,
  moveRight,
  moveWordLeft,
  moveWordRight,
  nextGrapheme,
  prevGrapheme,
  recordEdit,
  redo,
  setValue,
  stateToCaretRowCol,
  undo,
  visualLines,
  yank,
} from './textarea-model.js'

describe('createTextAreaState / clampCaret / 空串', () => {
  test('默认空串与默认 caret 在末尾', () => {
    expect(createTextAreaState()).toEqual({ value: '', caret: 0 })
    expect(createTextAreaState('abc')).toEqual({ value: 'abc', caret: 3 })
    expect(createTextAreaState('abc', 1)).toEqual({ value: 'abc', caret: 1 })
  })

  test('clampCaret 夹到合法 UTF-16 下标', () => {
    expect(clampCaret('abc', -5)).toBe(0)
    expect(clampCaret('abc', 0)).toBe(0)
    expect(clampCaret('abc', 1.9)).toBe(1)
    expect(clampCaret('abc', 99)).toBe(3)
    expect(clampCaret('abc', Number.NaN)).toBe(0)
    expect(clampCaret('abc', Number.POSITIVE_INFINITY)).toBe(3)
    expect(clampCaret('', 3)).toBe(0)
  })

  test('空串上的移动与删除都是安全空操作', () => {
    const empty = createTextAreaState('')
    expect(prevGrapheme('', 0)).toBe(0)
    expect(nextGrapheme('', 0)).toBe(0)
    expect(moveLeft(empty)).toEqual(empty)
    expect(moveRight(empty)).toEqual(empty)
    expect(moveWordLeft(empty)).toEqual(empty)
    expect(moveWordRight(empty)).toEqual(empty)
    expect(moveLineStart(empty)).toEqual(empty)
    expect(moveLineEnd(empty)).toEqual(empty)
    expect(moveDocStart(empty)).toEqual(empty)
    expect(moveDocEnd(empty)).toEqual(empty)
    expect(deleteBackward(empty)).toEqual(empty)
    expect(deleteForward(empty)).toEqual(empty)
    expect(killToStart(empty)).toEqual({ state: empty, killed: '' })
    expect(killToEnd(empty)).toEqual({ state: empty, killed: '' })
    expect(killWordBack(empty)).toEqual({ state: empty, killed: '' })
    expect(insertText(empty, '')).toEqual(empty)
    expect(yank(empty, '')).toEqual(empty)
  })
})

describe('字素移动与删除（emoji / 组合字符）', () => {
  test('emoji 占两个 UTF-16 单元但按一个字素移动', () => {
    const text = 'a😀b'
    expect(text.length).toBe(4)
    expect(nextGrapheme(text, 0)).toBe(1)
    expect(nextGrapheme(text, 1)).toBe(3)
    expect(nextGrapheme(text, 3)).toBe(4)
    expect(prevGrapheme(text, 4)).toBe(3)
    expect(prevGrapheme(text, 3)).toBe(1)
    expect(prevGrapheme(text, 1)).toBe(0)

    let state = createTextAreaState(text, 1)
    state = moveRight(state)
    expect(state.caret).toBe(3)
    state = moveRight(state)
    expect(state.caret).toBe(4)
    state = moveLeft(state)
    expect(state.caret).toBe(3)
    state = moveLeft(state)
    expect(state.caret).toBe(1)
  })

  test('组合字符 e + U+0301 作为一个字素移动/删除，不留下半个组合序列', () => {
    const text = 'e\u0301x'
    expect(text.length).toBe(3)
    expect(nextGrapheme(text, 0)).toBe(2)
    expect(prevGrapheme(text, 2)).toBe(0)
    expect(moveRight(createTextAreaState(text, 0)).caret).toBe(2)
    expect(moveLeft(createTextAreaState(text, 2)).caret).toBe(0)

    // caret 落在组合序列中间（1）时退格删整个字素
    expect(deleteBackward({ value: 'e\u0301', caret: 1 })).toEqual({ value: '', caret: 0 })
    expect(deleteBackward(createTextAreaState(text, 3))).toEqual({ value: 'e\u0301', caret: 2 })
    expect(deleteBackward(createTextAreaState(text, 2))).toEqual({ value: 'x', caret: 0 })
  })

  test('insertText 在 caret 处插入并移动 caret；代理对不被拆开', () => {
    const state = insertText(createTextAreaState('ac', 1), 'b')
    expect(state).toEqual({ value: 'abc', caret: 2 })
    const emoji = insertText(createTextAreaState('ab', 1), '😀')
    expect(emoji).toEqual({ value: 'a😀b', caret: 3 })
    // caret 落在 emoji 代理对中间时吸附到字素边界后再插
    expect(insertText(createTextAreaState('😀', 1), 'x')).toEqual({ value: '😀x', caret: 3 })
  })

  test('deleteForward 按字素删右边', () => {
    expect(deleteForward(createTextAreaState('😀x', 0))).toEqual({ value: 'x', caret: 0 })
    expect(deleteForward(createTextAreaState('ab', 1))).toEqual({ value: 'a', caret: 1 })
    expect(deleteForward(createTextAreaState('ab', 2))).toEqual({ value: 'ab', caret: 2 })
  })
})

describe('词移动', () => {
  test('ASCII 词与空白', () => {
    const text = 'hello world'
    expect(moveWordLeft(createTextAreaState(text, 11)).caret).toBe(6)
    expect(moveWordLeft(createTextAreaState(text, 6)).caret).toBe(0)
    expect(moveWordRight(createTextAreaState(text, 0)).caret).toBe(5)
    expect(moveWordRight(createTextAreaState(text, 5)).caret).toBe(11)
    expect(moveWordLeft(createTextAreaState(text, 0)).caret).toBe(0)
    expect(moveWordRight(createTextAreaState(text, 11)).caret).toBe(11)
  })

  test('标点单独成段', () => {
    const text = 'foo, bar'
    expect(moveWordLeft(createTextAreaState(text, 8)).caret).toBe(5)
    expect(moveWordLeft(createTextAreaState(text, 5)).caret).toBe(3)
    expect(moveWordLeft(createTextAreaState(text, 3)).caret).toBe(0)
    expect(moveWordRight(createTextAreaState(text, 0)).caret).toBe(3)
  })

  test('CJK 连续字符按词字符处理', () => {
    const text = '你好 世界'
    expect(moveWordLeft(createTextAreaState(text, text.length)).caret).toBe(3)
    expect(moveWordLeft(createTextAreaState(text, 3)).caret).toBe(0)
    expect(moveWordRight(createTextAreaState(text, 0)).caret).toBe(2)
  })
})

describe('行/文档移动与可视行', () => {
  test('逻辑行首尾与文档首尾', () => {
    const text = 'ab\ncd'
    expect(moveLineStart(createTextAreaState(text, 4))).toEqual({ value: text, caret: 3 })
    expect(moveLineEnd(createTextAreaState(text, 4))).toEqual({ value: text, caret: 5 })
    expect(moveLineStart(createTextAreaState(text, 1))).toEqual({ value: text, caret: 0 })
    expect(moveLineEnd(createTextAreaState(text, 1))).toEqual({ value: text, caret: 2 })
    expect(moveLineStart(createTextAreaState(text, 2))).toEqual({ value: text, caret: 0 })
    expect(moveDocStart(createTextAreaState(text, 4))).toEqual({ value: text, caret: 0 })
    expect(moveDocEnd(createTextAreaState(text, 0))).toEqual({ value: text, caret: 5 })
  })

  test('给 width 时行首尾按可视折行计算', () => {
    const state = createTextAreaState('abcdef', 4)
    expect(moveLineStart(state, 3)).toEqual({ value: 'abcdef', caret: 3 })
    expect(moveLineEnd(state, 3)).toEqual({ value: 'abcdef', caret: 6 })
    expect(moveLineStart(createTextAreaState('abcdef', 5), 3).caret).toBe(3)
  })

  test('visualLines 按 grapheme 折行并保留 UTF-16 offset', () => {
    expect(visualLines('', 10)).toEqual([{ start: 0, end: 0, text: '' }])
    expect(visualLines('abcdef', 3)).toEqual([
      { start: 0, end: 3, text: 'abc' },
      { start: 3, end: 6, text: 'def' },
    ])
    expect(visualLines('abcd', 10)).toEqual([{ start: 0, end: 4, text: 'abcd' }])
    expect(visualLines('ab\ncd', 10)).toEqual([
      { start: 0, end: 2, text: 'ab' },
      { start: 3, end: 5, text: 'cd' },
    ])
    expect(visualLines('a\n', 10)).toEqual([
      { start: 0, end: 1, text: 'a' },
      { start: 2, end: 2, text: '' },
    ])
  })

  test('CJK 与 emoji 按显示宽度折行（emoji 不拆代理对）', () => {
    expect(visualLines('你好世界', 4)).toEqual([
      { start: 0, end: 2, text: '你好' },
      { start: 2, end: 4, text: '世界' },
    ])
    expect(visualLines('a😀b', 3)).toEqual([
      { start: 0, end: 3, text: 'a😀' },
      { start: 3, end: 4, text: 'b' },
    ])
    // 单字素宽于 width 也不拆开，独占一行
    expect(visualLines('😀', 1)).toEqual([{ start: 0, end: 2, text: '😀' }])
  })

  test('stateToCaretRowCol 逻辑行与可视行', () => {
    const text = 'ab\ncd'
    const logical = stateToCaretRowCol(createTextAreaState(text, 3))
    expect(logical).toMatchObject({
      row: 1,
      col: 0,
      displayCol: 0,
      lineStart: 3,
      lineEnd: 5,
      lineText: 'cd',
    })
    const beforeNewline = stateToCaretRowCol(createTextAreaState(text, 2))
    expect(beforeNewline).toMatchObject({ row: 0, col: 2, lineStart: 0, lineEnd: 2, lineText: 'ab' })

    const wrapped = stateToCaretRowCol(createTextAreaState('abcdef', 4), 3)
    expect(wrapped).toMatchObject({
      row: 1,
      col: 1,
      displayCol: 1,
      lineStart: 3,
      lineEnd: 6,
      lineText: 'def',
    })
    // 软折行边界上的 caret 归下一行首列
    expect(stateToCaretRowCol(createTextAreaState('abcdef', 3), 3)).toMatchObject({ row: 1, col: 0 })

    const cjk = stateToCaretRowCol(createTextAreaState('你好世界', 3), 4)
    expect(cjk).toMatchObject({
      row: 1,
      col: 1,
      displayCol: 2,
      lineStart: 2,
      lineEnd: 4,
      lineText: '世界',
    })
  })
})

describe('kill / yank', () => {
  test('killToStart / killToEnd 按逻辑行', () => {
    const text = 'hello world'
    const startResult = killToStart(createTextAreaState(text, 5))
    expect(startResult).toEqual({ state: { value: ' world', caret: 0 }, killed: 'hello' })
    const endResult = killToEnd(createTextAreaState(text, 5))
    expect(endResult).toEqual({ state: { value: 'hello', caret: 5 }, killed: ' world' })

    const multi = 'ab\ncd'
    expect(killToStart(createTextAreaState(multi, 4))).toEqual({
      state: { value: 'ab\nd', caret: 3 },
      killed: 'c',
    })
    expect(killToEnd(createTextAreaState(multi, 1))).toEqual({
      state: { value: 'a\ncd', caret: 1 },
      killed: 'b',
    })
  })

  test('killToStart / killToEnd 支持可视行', () => {
    const state = createTextAreaState('abcdef', 4)
    expect(killToStart(state, 3)).toEqual({
      state: { value: 'abcef', caret: 3 },
      killed: 'd',
    })
    expect(killToEnd(createTextAreaState('abcdef', 1), 3)).toEqual({
      state: { value: 'adef', caret: 1 },
      killed: 'bc',
    })
  })

  test('killWordBack 与 yank 往返', () => {
    const result = killWordBack(createTextAreaState('hello world', 11))
    expect(result).toEqual({
      state: { value: 'hello ', caret: 6 },
      killed: 'world',
    })
    expect(yank(result.state, result.killed)).toEqual({ value: 'hello world', caret: 11 })

    const atStart = killWordBack(createTextAreaState('hello', 0))
    expect(atStart).toEqual({ state: { value: 'hello', caret: 0 }, killed: '' })
  })
})

describe('setValue', () => {
  const state = { value: 'abc', caret: 2 }

  test('默认重置值并把 caret 放到末尾', () => {
    expect(setValue(state, 'hello')).toEqual({ value: 'hello', caret: 5 })
  })

  test('preserveCaret 保留并夹住原 caret', () => {
    expect(setValue(state, 'hello', { preserveCaret: true })).toEqual({ value: 'hello', caret: 2 })
    expect(setValue(state, 'x', { preserveCaret: true })).toEqual({ value: 'x', caret: 1 })
  })

  test('显式 caret 优先', () => {
    expect(setValue(state, 'hello', { caret: 'start' })).toEqual({ value: 'hello', caret: 0 })
    expect(setValue(state, 'hello', { caret: 1 })).toEqual({ value: 'hello', caret: 1 })
    expect(setValue(state, 'hello', { preserveCaret: true, caret: 'start' })).toEqual({
      value: 'hello',
      caret: 0,
    })
  })
})

describe('undo / redo 历史栈', () => {
  test('连续输入合并为一步，粘贴另起一步', () => {
    const s0 = createTextAreaState('')
    const s1 = createTextAreaState('a')
    const s2 = createTextAreaState('ab')
    const s3 = createTextAreaState('abc')
    let history = createTextAreaHistory()
    history = recordEdit(history, s0, s1, 'type')
    expect(history.undo).toHaveLength(1)
    history = recordEdit(history, s1, s2, 'type')
    expect(history.undo).toHaveLength(1)
    history = recordEdit(history, s2, s3, 'paste')
    expect(history.undo).toHaveLength(2)
    expect(history.lastKind).toBe('paste')

    let current = s3
    const firstUndo = undo(current, history)
    expect(firstUndo.state).toEqual(s2)
    expect(firstUndo.history.undo).toHaveLength(1)
    expect(firstUndo.history.redo).toEqual([s3])
    current = firstUndo.state
    history = firstUndo.history

    const secondUndo = undo(current, history)
    expect(secondUndo.state).toEqual(s0)
    expect(canUndo(secondUndo.history)).toBe(false)
    expect(canRedo(secondUndo.history)).toBe(true)
    current = secondUndo.state
    history = secondUndo.history

    // 空撤销原样返回
    expect(undo(current, history)).toEqual({ state: current, history })

    const firstRedo = redo(current, history)
    expect(firstRedo.state).toEqual(s2)
    expect(firstRedo.history.undo).toEqual([s0])
    const secondRedo = redo(firstRedo.state, firstRedo.history)
    expect(secondRedo.state).toEqual(s3)
    expect(secondRedo.history.redo).toEqual([])
  })

  test('undo 后再编辑清空 redo；submit 不合并、连续 delete 合并', () => {
    const s0 = createTextAreaState('')
    const s1 = createTextAreaState('a')
    const s2 = createTextAreaState('ab')
    let history = createTextAreaHistory()
    history = recordEdit(history, s0, s1, 'type')
    history = recordEdit(history, s1, s2, 'type')
    const undone = undo(s2, history)
    expect(undone.state).toEqual(s0)
    const branched = recordEdit(undone.history, s0, createTextAreaState('x'), 'type')
    expect(branched.redo).toEqual([])

    const submitHistory = recordEdit(
      recordEdit(createTextAreaHistory(), s0, s1, 'submit'),
      s1,
      s2,
      'submit',
    )
    expect(submitHistory.undo).toHaveLength(2)

    const deleteHistory = recordEdit(
      recordEdit(createTextAreaHistory(), s2, s1, 'delete'),
      s1,
      s0,
      'delete',
    )
    expect(deleteHistory.undo).toHaveLength(1)
  })

  test('相同状态不记录；栈上限 200 丢最旧', () => {
    const state = createTextAreaState('same')
    const history = createTextAreaHistory()
    expect(recordEdit(history, state, state, 'type')).toBe(history)

    let current = createTextAreaState('0')
    let stack = createTextAreaHistory()
    for (let index = 0; index < 250; index += 1) {
      const next = createTextAreaState(String(index + 1), String(index + 1).length)
      stack = recordEdit(stack, current, next, 'paste')
      current = next
    }
    expect(stack.undo).toHaveLength(200)
    for (let index = 0; index < 200; index += 1) {
      const result = undo(current, stack)
      current = result.state
      stack = result.history
    }
    expect(current.value).toBe('50')
    const exhausted = undo(current, stack)
    expect(exhausted.state).toEqual(current)
  })
})

describe('backspaceGrapheme 字符串退格', () => {
  test('按字素删除：emoji 组合、肤色修饰、组合音标、CJK 都不劈开', () => {
    expect(backspaceGrapheme('')).toBe('')
    expect(backspaceGrapheme('abc')).toBe('ab')
    expect(backspaceGrapheme('你好😀')).toBe('你好')
    expect(backspaceGrapheme('👨‍👩‍👧‍👦')).toBe('')
    expect(backspaceGrapheme('👍🏽x')).toBe('👍🏽')
    expect(backspaceGrapheme('x👍🏽')).toBe('x')
    expect(backspaceGrapheme('é')).toBe('')
    expect(backspaceGrapheme('ab é')).toBe('ab ')
  })
})

describe('E-07 撤销合并：光标移动 / 方向 / kill 分组', () => {
  test('breakEditGroup 打断 type 合并；相邻性不符也不合并', () => {
    let history = createTextAreaHistory()
    const s0 = createTextAreaState('', 0)
    const s1 = createTextAreaState('a', 1)
    const s2 = createTextAreaState('ab', 2)
    history = recordEdit(history, s0, s1, 'type')
    history = recordEdit(history, s1, s2, 'type')
    expect(history.undo).toHaveLength(1)
    const broken = breakEditGroup(history)
    expect(broken.lastKind).toBeNull()
    expect(broken.lastAfter).toBeNull()
    history = recordEdit(broken, s2, createTextAreaState('abx', 3), 'type')
    expect(history.undo).toHaveLength(2)

    // 光标跳到行首再输入（before.caret 与上一笔 lastAfter.caret 不相同）另起一步。
    let jumped = recordEdit(createTextAreaHistory(), s0, s1, 'type')
    jumped = recordEdit(jumped, { value: 'a', caret: 0 }, { value: 'Xa', caret: 1 }, 'type')
    expect(jumped.undo).toHaveLength(2)
    expect(undo({ value: 'Xa', caret: 1 }, jumped).state).toEqual({ value: 'a', caret: 0 })
  })

  test('delete 仅同方向且相邻才合并；反向 / kill 另起一步', () => {
    // 连续向前删除（Delete）：光标位置不动，相邻合并。
    let forward = recordEdit(
      createTextAreaHistory(),
      createTextAreaState('abc', 1),
      createTextAreaState('ac', 1),
      'delete',
    )
    forward = recordEdit(forward, createTextAreaState('ac', 1), createTextAreaState('a', 1), 'delete')
    expect(forward.undo).toHaveLength(1)

    // 连续退格（Backspace）：caret 递减但相邻，合并。
    let backward = recordEdit(
      createTextAreaHistory(),
      createTextAreaState('abc', 3),
      createTextAreaState('ab', 2),
      'delete',
    )
    backward = recordEdit(backward, createTextAreaState('ab', 2), createTextAreaState('a', 1), 'delete')
    expect(backward.undo).toHaveLength(1)

    // 退格后 Ctrl+K（同起点但不同方向 / kill 组）不能并成一步。
    let mixed = recordEdit(
      createTextAreaHistory(),
      createTextAreaState('abc', 2),
      createTextAreaState('ac', 1),
      'delete',
    )
    mixed = recordEdit(
      mixed,
      createTextAreaState('ac', 1),
      createTextAreaState('a', 1),
      'delete',
      { group: 'killForward' },
    )
    expect(mixed.undo).toHaveLength(2)
    expect(undo({ value: 'a', caret: 1 }, mixed).state).toEqual({ value: 'ac', caret: 1 })

    // 连续同方向 kill 相邻仍可合并。
    let kill = recordEdit(
      createTextAreaHistory(),
      createTextAreaState('abcdef', 2),
      createTextAreaState('abef', 2),
      'delete',
      { group: 'killForward' },
    )
    kill = recordEdit(
      kill,
      createTextAreaState('abef', 2),
      createTextAreaState('ab', 2),
      'delete',
      { group: 'killForward' },
    )
    expect(kill.undo).toHaveLength(1)
  })
})
