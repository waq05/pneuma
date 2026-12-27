/**
 * vim-mode 测试：模式切换（normal / insert / replace / visual / visual-line）、
 * 计数移动、dd / yy / p、cw / cc / ciw、visual 删除、命名寄存器、r / R、u / Ctrl+R、Esc。
 *
 * @module dsc/packages/tui/app/vim-mode.spec
 */
import { describe, expect, test } from 'vitest'
import type { TextAreaState } from './textarea-model.js'
import {
  createVimState,
  MAX_VIM_COUNT,
  vimReduce,
  type VimAction,
  type VimReduceOptions,
  type VimReduceResult,
  type VimState,
} from './vim-mode.js'

interface FeedResult {
  readonly state: VimState
  readonly model: TextAreaState
  readonly action: VimAction | null
  readonly last: VimReduceResult
}

function feed(
  keys: readonly string[],
  model: TextAreaState,
  state: VimState = createVimState(),
  opts: VimReduceOptions = {},
): FeedResult {
  let currentState = state
  let currentModel = model
  let action: VimAction | null = null
  let last: VimReduceResult = { state: currentState, model: currentModel, action: null }
  for (const key of keys) {
    last = vimReduce(currentState, key, currentModel, opts)
    currentState = last.state
    currentModel = last.model
    action = last.action
  }
  return { state: currentState, model: currentModel, action, last }
}

describe('createVimState', () => {
  test('默认 normal，字段齐全；可指定初始模式', () => {
    expect(createVimState()).toEqual({
      mode: 'normal',
      count: '',
      operator: null,
      operatorCount: '',
      awaitingRegister: false,
      pendingRegister: null,
      pendingG: false,
      pendingReplace: false,
      pendingTextObject: null,
      pendingFind: null,
      lastFind: null,
      registers: {},
      visualAnchor: null,
      preferredColumn: null,
    })
    expect(createVimState('insert').mode).toBe('insert')
    expect(createVimState('replace').mode).toBe('replace')
    expect(createVimState('visual').mode).toBe('visual')
    expect(createVimState('visual-line').mode).toBe('visual-line')
  })
})

describe('insert / normal 切换与插入点', () => {
  test('i 进 insert、打字、Esc 退出并把光标落在最后插入的字素上', () => {
    let model: TextAreaState = { value: '', caret: 0 }
    let state = createVimState()
    const enter = vimReduce(state, 'i', model)
    expect(enter.state.mode).toBe('insert')
    expect(enter.hint).toBe('-- INSERT --')
    state = enter.state
    model = enter.model
    for (const char of ['a', 'b']) {
      const typed = vimReduce(state, char, model)
      expect(typed.action).toEqual({ type: 'edit', kind: 'insert' })
      state = typed.state
      model = typed.model
    }
    expect(model).toEqual({ value: 'ab', caret: 2 })
    const exit = vimReduce(state, 'Escape', model)
    expect(exit.state.mode).toBe('normal')
    expect(exit.model).toEqual({ value: 'ab', caret: 1 })
    expect(exit.action).toBeNull()
  })

  test('i / a / I / A 的插入点与 o / O 开新行', () => {
    // i：当前字符前；先 l 把光标从 a 移到 c 前面再 i
    const fed = feed(['l', 'i'], { value: 'ac', caret: 0 })
    expect(fed.model.caret).toBe(1)
    expect(fed.state.mode).toBe('insert')

    // a：光标字符后
    let res = vimReduce(createVimState(), 'a', { value: 'abc', caret: 0 })
    expect(res.model.caret).toBe(1)
    res = vimReduce(createVimState(), 'a', { value: 'abc', caret: 1 })
    expect(res.model.caret).toBe(2)

    // I：行首第一个非空白
    res = vimReduce(createVimState(), 'I', { value: '  hi', caret: 4 })
    expect(res.state.mode).toBe('insert')
    expect(res.model.caret).toBe(2)

    // A：行尾（换行符前）
    res = vimReduce(createVimState(), 'A', { value: 'ab\ncd', caret: 0 })
    expect(res.model).toEqual({ value: 'ab\ncd', caret: 2 })

    // o：当前行下方开新行
    res = vimReduce(createVimState(), 'o', { value: 'ab\ncd', caret: 0 })
    expect(res.state.mode).toBe('insert')
    expect(res.action).toEqual({ type: 'edit', kind: 'insert' })
    expect(res.model).toEqual({ value: 'ab\n\ncd', caret: 3 })

    // O：当前行上方开新行
    res = vimReduce(createVimState(), 'O', { value: 'ab\ncd', caret: 4 })
    expect(res.state.mode).toBe('insert')
    expect(res.model).toEqual({ value: 'ab\n\ncd', caret: 3 })
  })

  test('insert 模式换行 / 退格 / 删除 / 粘贴多字符', () => {
    const state = createVimState('insert')
    let res = vimReduce(state, 'Enter', { value: 'ab', caret: 1 })
    expect(res.model).toEqual({ value: 'a\nb', caret: 2 })
    res = vimReduce(res.state, 'Backspace', res.model)
    expect(res.model).toEqual({ value: 'ab', caret: 1 })
    res = vimReduce(res.state, 'Delete', res.model)
    expect(res.model).toEqual({ value: 'a', caret: 1 })
    res = vimReduce(res.state, 'XYZ', res.model)
    expect(res.model).toEqual({ value: 'aXYZ', caret: 4 })
    expect(res.action).toEqual({ type: 'edit', kind: 'insert' })
    expect(res.state.mode).toBe('insert')
  })
})

describe('normal 移动与计数', () => {
  test('h / l 计数且不越行；w / b / e 与 W / B / E', () => {
    expect(feed(['3', 'l'], { value: 'abcdef', caret: 0 }).model.caret).toBe(3)
    expect(feed(['2', 'h'], { value: 'abcdef', caret: 3 }).model.caret).toBe(1)
    expect(feed(['9', 'l'], { value: 'abc', caret: 0 }).model.caret).toBe(2)
    expect(feed(['9', 'h'], { value: 'abc', caret: 0 }).model.caret).toBe(0)

    expect(feed(['w'], { value: 'one two three', caret: 0 }).model.caret).toBe(4)
    expect(feed(['2', 'w'], { value: 'one two three', caret: 0 }).model.caret).toBe(8)
    expect(feed(['b'], { value: 'one two three', caret: 8 }).model.caret).toBe(4)
    expect(feed(['e'], { value: 'hello world', caret: 0 }).model.caret).toBe(4)
    expect(feed(['2', 'e'], { value: 'hello world', caret: 0 }).model.caret).toBe(10)

    // w 小词把标点单独成段，W / E / B 按非空白大词移动
    expect(feed(['w'], { value: 'foo.bar baz', caret: 0 }).model.caret).toBe(3)
    expect(feed(['W'], { value: 'foo.bar baz', caret: 0 }).model.caret).toBe(8)
    expect(feed(['E'], { value: 'foo.bar baz', caret: 0 }).model.caret).toBe(6)
    expect(feed(['B'], { value: 'foo.bar baz', caret: 8 }).model.caret).toBe(0)
  })

  test('0 / ^ / $ / gg / G 与计数', () => {
    expect(feed(['0'], { value: '  hello world', caret: 5 }).model.caret).toBe(0)
    expect(feed(['^'], { value: '  hello world', caret: 5 }).model.caret).toBe(2)
    expect(feed(['$'], { value: '  hello world', caret: 2 }).model.caret).toBe(12)

    const multi = 'aa\nbb\ncc'
    expect(feed(['G'], { value: multi, caret: 0 }).model.caret).toBe(6)
    expect(feed(['2', 'G'], { value: multi, caret: 0 }).model.caret).toBe(3)
    expect(feed(['g', 'g'], { value: multi, caret: 6 }).model.caret).toBe(0)
    expect(feed(['2', 'g', 'g'], { value: multi, caret: 6 }).model.caret).toBe(3)
  })

  test('j / k 保持显示列，连续经过短行后仍回到原列', () => {
    const value = 'abcd\nxy\nabcd'
    expect(feed(['2', 'j'], { value, caret: 2 }).model.caret).toBe(10)
    expect(feed(['j'], { value, caret: 2 }).model.caret).toBe(6) // 短行只有 2 列，落到最后一个字素
    expect(feed(['2', 'h'], { value, caret: 3 }).model.caret).toBe(1)

    // 从第 3 行第 2 列连续 k k j j：经过短行 'xy' 时记住列 2，回来仍落在第 3 行第 2 列
    let state = createVimState()
    let model: TextAreaState = { value, caret: 10 }
    for (const key of ['k', 'k', 'j', 'j']) {
      const res = vimReduce(state, key, model)
      state = res.state
      model = res.model
    }
    expect(model.caret).toBe(10)
  })

  test('CJK 与 emoji：h / l / x 按字素走，不劈代理对', () => {
    expect(feed(['l'], { value: 'a😀b', caret: 0 }).model.caret).toBe(1)
    expect(feed(['l', 'l'], { value: 'a😀b', caret: 0 }).model.caret).toBe(3)
    expect(feed(['h'], { value: 'a😀b', caret: 3 }).model.caret).toBe(1)
    const deleted = feed(['l', 'x'], { value: 'a😀b', caret: 0 })
    expect(deleted.model).toEqual({ value: 'ab', caret: 1 })
    expect(deleted.state.registers['"']).toEqual({ text: '😀', linewise: false })
  })
})

describe('dd / yy / p / P', () => {
  test('dd 删除整行（首行 / 末行 / 计数 / 全文）并存默认寄存器', () => {
    const first = feed(['d', 'd'], { value: 'one\ntwo\nthree', caret: 0 })
    expect(first.state.mode).toBe('normal')
    expect(first.state.registers['"']).toEqual({ text: 'one', linewise: true })
    expect(first.model).toEqual({ value: 'two\nthree', caret: 0 })
    expect(first.action).toEqual({ type: 'edit', kind: 'delete' })
    expect(first.last.hint).toContain('寄存器')

    const last = feed(['d', 'd'], { value: 'one\ntwo', caret: 4 })
    expect(last.model).toEqual({ value: 'one', caret: 0 })

    const counted = feed(['2', 'd', 'd'], { value: 'a\nb\nc', caret: 0 })
    expect(counted.state.registers['"']).toEqual({ text: 'a\nb', linewise: true })
    expect(counted.model).toEqual({ value: 'c', caret: 0 })

    const all = feed(['d', 'd'], { value: 'only', caret: 0 })
    expect(all.model).toEqual({ value: '', caret: 0 })
    expect(all.state.registers['"']).toEqual({ text: 'only', linewise: true })
  })

  test('yy 留在原处并存 linewise；p 贴在当前行下、P 贴在上、计数复制多行', () => {
    const yanked = feed(['y', 'y'], { value: 'one\ntwo', caret: 1 })
    expect(yanked.model).toEqual({ value: 'one\ntwo', caret: 1 })
    expect(yanked.state.registers['"']).toEqual({ text: 'one', linewise: true })
    expect(yanked.action).toEqual({
      type: 'yank',
      register: '"',
      text: 'one',
      linewise: true,
    })

    const pasted = vimReduce(yanked.state, 'p', yanked.model)
    expect(pasted.state.mode).toBe('normal')
    expect(pasted.model).toEqual({ value: 'one\none\ntwo', caret: 4 })
    expect(pasted.action).toEqual({ type: 'edit', kind: 'paste' })

    const before = feed(['y', 'y', 'P'], { value: 'one\ntwo', caret: 4 })
    expect(before.model).toEqual({ value: 'one\ntwo\ntwo', caret: 4 })

    const multiYank = feed(['2', 'y', 'y'], { value: 'a\nb\nc', caret: 0 })
    expect(multiYank.state.registers['"']).toEqual({ text: 'a\nb', linewise: true })
    const multiPaste = vimReduce(multiYank.state, 'p', multiYank.model)
    expect(multiPaste.model.value).toBe('a\na\nb\nb\nc')
  })

  test('charwise 粘贴：yw / yl 后 p 贴光标字符后、P 贴光标前', () => {
    const yw = feed(['y', 'w'], { value: 'one two', caret: 0 })
    expect(yw.state.registers['"']).toEqual({ text: 'one ', linewise: false })
    expect(yw.model).toEqual({ value: 'one two', caret: 0 })
    expect(yw.action).toEqual({
      type: 'yank',
      register: '"',
      text: 'one ',
      linewise: false,
    })

    const yl = feed(['y', 'l'], { value: 'abc', caret: 1 })
    expect(yl.state.registers['"']).toEqual({ text: 'b', linewise: false })
    const put = vimReduce(yl.state, 'p', yl.model)
    expect(put.model).toEqual({ value: 'abbc', caret: 2 })
    const putBefore = vimReduce(yl.state, 'P', yl.model)
    expect(putBefore.model).toEqual({ value: 'abbc', caret: 1 })
  })
})

describe('dw / de / d$ / D / cw / cc / ciw', () => {
  test('dw / de / d$ / D 删除并把删掉的文本存入寄存器', () => {
    const dw = feed(['d', 'w'], { value: 'one two', caret: 0 })
    expect(dw.model).toEqual({ value: 'two', caret: 0 })
    expect(dw.state.registers['"']).toEqual({ text: 'one ', linewise: false })
    expect(dw.action).toEqual({ type: 'edit', kind: 'delete' })

    const de = feed(['d', 'e'], { value: 'hello world', caret: 1 })
    expect(de.model).toEqual({ value: 'h world', caret: 1 })
    expect(de.state.registers['"']).toEqual({ text: 'ello', linewise: false })

    const dToEnd = feed(['d', '$'], { value: 'hello world', caret: 5 })
    expect(dToEnd.model).toEqual({ value: 'hello', caret: 4 })
    expect(dToEnd.state.registers['"']).toEqual({ text: ' world', linewise: false })

    const bigD = feed(['D'], { value: 'hello world', caret: 5 })
    expect(bigD.model).toEqual({ value: 'hello', caret: 4 })
  })

  test('cw 从词中改到词尾（不含尾随空格）并进 insert，接着打字', () => {
    const cw = feed(['c', 'w'], { value: 'hello world', caret: 1 })
    expect(cw.state.mode).toBe('insert')
    expect(cw.model).toEqual({ value: 'h world', caret: 1 })
    expect(cw.state.registers['"']).toEqual({ text: 'ello', linewise: false })
    expect(cw.action).toEqual({ type: 'edit', kind: 'delete' })

    let res = vimReduce(cw.state, 'i', cw.model)
    expect(res.model).toEqual({ value: 'hi world', caret: 2 })
    res = vimReduce(res.state, 'Escape', res.model)
    expect(res.state.mode).toBe('normal')
    expect(res.model).toEqual({ value: 'hi world', caret: 1 })

    // 从词首 cw：只删当前词，保留后面的空格
    const atStart = feed(['c', 'w'], { value: 'hello world', caret: 0 })
    expect(atStart.model).toEqual({ value: ' world', caret: 0 })
  })

  test('cc 清空当前行（保留换行）进 insert，寄存器存整行', () => {
    const cc = feed(['c', 'c'], { value: 'one\ntwo\nthree', caret: 4 })
    expect(cc.state.mode).toBe('insert')
    expect(cc.model).toEqual({ value: 'one\n\nthree', caret: 4 })
    expect(cc.state.registers['"']).toEqual({ text: 'two', linewise: true })
    expect(cc.action).toEqual({ type: 'edit', kind: 'delete' })

    const typed = vimReduce(cc.state, 'X', cc.model)
    expect(typed.model).toEqual({ value: 'one\nX\nthree', caret: 5 })
  })

  test('ciw 改整个词（词中 / 词尾 / CJK）并进 insert', () => {
    const ciw = feed(['c', 'i', 'w'], { value: 'hello world', caret: 1 })
    expect(ciw.state.mode).toBe('insert')
    expect(ciw.model).toEqual({ value: ' world', caret: 0 })
    expect(ciw.state.registers['"']).toEqual({ text: 'hello', linewise: false })
    const replaced = vimReduce(ciw.state, 'XYZ', ciw.model)
    expect(replaced.model).toEqual({ value: 'XYZ world', caret: 3 })

    const tail = feed(['c', 'i', 'w'], { value: 'hello world', caret: 4 })
    expect(tail.model).toEqual({ value: ' world', caret: 0 })
    expect(tail.state.registers['"']).toEqual({ text: 'hello', linewise: false })

    const cjk = feed(['c', 'i', 'w'], { value: '你好 世界', caret: 1 })
    expect(cjk.state.mode).toBe('insert')
    expect(cjk.model).toEqual({ value: ' 世界', caret: 0 })
    expect(cjk.state.registers['"']).toEqual({ text: '你好', linewise: false })
  })
})

describe('visual / visual-line', () => {
  test('v 正向与反向拖选、d 删除、y yank、c 修改', () => {
    const forward = feed(['v', 'l', 'l', 'd'], { value: 'abcdef', caret: 1 })
    expect(forward.state.mode).toBe('normal')
    expect(forward.state.visualAnchor).toBeNull()
    expect(forward.model).toEqual({ value: 'aef', caret: 1 })
    expect(forward.state.registers['"']).toEqual({ text: 'bcd', linewise: false })
    expect(forward.action).toEqual({ type: 'edit', kind: 'delete' })

    const reverse = feed(['v', 'h', 'h', 'd'], { value: 'abcdef', caret: 3 })
    expect(reverse.model).toEqual({ value: 'aef', caret: 1 })
    expect(reverse.state.registers['"']).toEqual({ text: 'bcd', linewise: false })

    const yanked = feed(['v', 'l', 'y'], { value: 'abcdef', caret: 1 })
    expect(yanked.state.mode).toBe('normal')
    expect(yanked.model).toEqual({ value: 'abcdef', caret: 1 })
    expect(yanked.state.registers['"']).toEqual({ text: 'bc', linewise: false })
    expect(yanked.action).toEqual({
      type: 'yank',
      register: '"',
      text: 'bc',
      linewise: false,
    })

    const changed = feed(['v', 'l', 'c'], { value: 'abcdef', caret: 1 })
    expect(changed.state.mode).toBe('insert')
    expect(changed.model).toEqual({ value: 'adef', caret: 1 })
    expect(changed.state.registers['"']).toEqual({ text: 'bc', linewise: false })
  })

  test('V 整行选区：j 扩选、d 删除整行；再按 V / Esc 退出', () => {
    const deleted = feed(['V', 'j', 'd'], { value: 'one\ntwo\nthree', caret: 1 })
    expect(deleted.state.mode).toBe('normal')
    expect(deleted.model).toEqual({ value: 'three', caret: 0 })
    expect(deleted.state.registers['"']).toEqual({ text: 'one\ntwo', linewise: true })

    const yanked = feed(['V', 'y'], { value: 'one\ntwo', caret: 1 })
    expect(yanked.state.mode).toBe('normal')
    expect(yanked.model).toEqual({ value: 'one\ntwo', caret: 0 })
    expect(yanked.state.registers['"']).toEqual({ text: 'one', linewise: true })

    const enter = feed(['v'], { value: 'abc', caret: 1 })
    expect(enter.state.mode).toBe('visual')
    expect(enter.last.hint).toBe('-- VISUAL --')
    const toLine = vimReduce(enter.state, 'V', enter.model)
    expect(toLine.state.mode).toBe('visual-line')
    const exit = vimReduce(toLine.state, 'V', toLine.model)
    expect(exit.state.mode).toBe('normal')
    expect(exit.state.visualAnchor).toBeNull()

    const escaped = vimReduce(enter.state, 'Escape', enter.model)
    expect(escaped.state.mode).toBe('normal')
    expect(escaped.state.visualAnchor).toBeNull()
    expect(escaped.model.caret).toBe(1)
  })
})

describe('命名 / 默认寄存器', () => {
  test('"ayy 存命名寄存器不污染默认，"ap 指定粘贴；"bdw 删除存命名寄存器', () => {
    const yanked = feed(['"', 'a', 'y', 'y'], { value: 'one\ntwo', caret: 0 })
    expect(yanked.state.registers['a']).toEqual({ text: 'one', linewise: true })
    expect(yanked.state.registers['"']).toBeUndefined()
    expect(yanked.action).toEqual({
      type: 'yank',
      register: 'a',
      text: 'one',
      linewise: true,
    })

    let state = yanked.state
    let model = yanked.model
    const down = vimReduce(state, 'j', model)
    state = down.state
    model = down.model
    expect(model).toEqual({ value: 'one\ntwo', caret: 4 })
    for (const key of ['"', 'a']) {
      const select = vimReduce(state, key, model)
      state = select.state
      model = select.model
    }
    const put = vimReduce(state, 'p', model)
    expect(put.model).toEqual({ value: 'one\ntwo\none', caret: 8 })
    expect(put.action).toEqual({ type: 'edit', kind: 'paste' })

    const deleted = feed(['"', 'b', 'd', 'w'], { value: 'abc def', caret: 0 })
    expect(deleted.state.registers['b']).toEqual({ text: 'abc ', linewise: false })
    expect(deleted.state.registers['"']).toBeUndefined()
    expect(deleted.model).toEqual({ value: 'def', caret: 0 })
    expect(deleted.action).toEqual({ type: 'edit', kind: 'delete' })

    // 默认寄存器由 x 写入；p 取默认寄存器
    const x = feed(['x'], { value: 'abc', caret: 1 })
    expect(x.state.registers['"']).toEqual({ text: 'b', linewise: false })
    expect(x.model).toEqual({ value: 'ac', caret: 1 })
    const pastedDefault = vimReduce(x.state, 'p', x.model)
    expect(pastedDefault.model).toEqual({ value: 'acb', caret: 2 })
  })
})

describe('r / R 替换', () => {
  test('r 单字替换、计数替换多个字素、emoji 整字素替换', () => {
    const single = feed(['r', 'X'], { value: 'abc', caret: 1 })
    expect(single.model).toEqual({ value: 'aXc', caret: 1 })
    expect(single.state.mode).toBe('normal')
    expect(single.action).toEqual({ type: 'edit', kind: 'replace' })

    const counted = feed(['2', 'r', 'X'], { value: 'abcd', caret: 1 })
    expect(counted.model).toEqual({ value: 'aXXd', caret: 1 })

    const emoji = feed(['r', '😀'], { value: 'abc', caret: 1 })
    expect(emoji.model).toEqual({ value: 'a😀c', caret: 1 })
  })

  test('R 替换模式：逐字覆盖、行尾追加、Esc 退出并落在最后替换字素', () => {
    let state = createVimState()
    let model: TextAreaState = { value: 'abcd', caret: 1 }
    let res = vimReduce(state, 'R', model)
    expect(res.state.mode).toBe('replace')
    expect(res.hint).toBe('-- REPLACE --')
    state = res.state
    model = res.model

    res = vimReduce(state, 'X', model)
    expect(res.model).toEqual({ value: 'aXcd', caret: 2 })
    expect(res.state.mode).toBe('replace')
    expect(res.action).toEqual({ type: 'edit', kind: 'replace' })
    state = res.state
    model = res.model

    res = vimReduce(state, 'Y', model)
    expect(res.model).toEqual({ value: 'aXYd', caret: 3 })
    state = res.state
    model = res.model

    res = vimReduce(state, 'Escape', model)
    expect(res.state.mode).toBe('normal')
    expect(res.model).toEqual({ value: 'aXYd', caret: 2 })

    // 行尾追加：R 过程中越过行尾不吞换行
    let tail = vimReduce(createVimState(), 'R', { value: 'ab', caret: 1 })
    tail = vimReduce(tail.state, 'X', tail.model)
    expect(tail.model).toEqual({ value: 'aX', caret: 2 })
    tail = vimReduce(tail.state, 'Y', tail.model)
    expect(tail.model).toEqual({ value: 'aXY', caret: 3 })
  })
})

describe('u / Ctrl+R 撤销重做', () => {
  test('不注入回调：返回 action 且 model 不变（支持 Ctrl+R 与 \\x12）', () => {
    const state = feed(['x'], { value: 'abc', caret: 1 }).state
    const model: TextAreaState = { value: 'ac', caret: 1 }
    const undo = vimReduce(state, 'u', model)
    expect(undo.action).toEqual({ type: 'undo' })
    expect(undo.model).toEqual(model)
    expect(undo.state.mode).toBe('normal')

    const redo = vimReduce(state, 'Ctrl+R', model)
    expect(redo.action).toEqual({ type: 'redo' })
    expect(redo.model).toEqual(model)
    expect(vimReduce(state, '\x12', model).action).toEqual({ type: 'redo' })
  })

  test('注入 undo / redo 回调：调用并把返回的 model 交回去，action 为 null', () => {
    const state = feed(['x'], { value: 'abc', caret: 1 }).state
    const model: TextAreaState = { value: 'ac', caret: 1 }
    const calls: string[] = []
    const undone = vimReduce(state, 'u', model, {
      undo: (current) => {
        calls.push(`undo:${current.value}`)
        return { value: 'abc', caret: 1 }
      },
    })
    expect(calls).toEqual(['undo:ac'])
    expect(undone.action).toBeNull()
    expect(undone.model).toEqual({ value: 'abc', caret: 1 })
    expect(undone.state.mode).toBe('normal')

    const redone = vimReduce(undone.state, 'Ctrl+R', undone.model, {
      redo: (current) => {
        calls.push(`redo:${current.value}`)
        return { value: 'ac', caret: 1 }
      },
    })
    expect(calls).toEqual(['undo:ac', 'redo:abc'])
    expect(redone.action).toBeNull()
    expect(redone.model).toEqual({ value: 'ac', caret: 1 })

    // insert 模式的 u 是普通字符，不触发撤销
    const insertU = vimReduce(createVimState('insert'), 'u', { value: 'a', caret: 1 })
    expect(insertU.model).toEqual({ value: 'au', caret: 2 })
  })
})

describe('Esc 取消待办前缀与退出模式', () => {
  test('取消操作符 / 计数 / 寄存器等待 / g 前缀 / r 等待；Esc 后命令正常执行', () => {
    const pendingD = feed(['d'], { value: 'abc', caret: 0 })
    expect(pendingD.state.operator).toBe('d')
    const escaped = vimReduce(pendingD.state, 'Escape', pendingD.model)
    expect(escaped.state.operator).toBeNull()
    expect(escaped.state.count).toBe('')
    expect(escaped.state.pendingRegister).toBeNull()
    expect(escaped.model).toEqual({ value: 'abc', caret: 0 })
    const afterEsc = vimReduce(escaped.state, 'x', escaped.model)
    expect(afterEsc.model).toEqual({ value: 'bc', caret: 0 })

    const pendingCount = feed(['2'], { value: 'abcdef', caret: 0 })
    const countEsc = vimReduce(pendingCount.state, 'Escape', pendingCount.model)
    expect(countEsc.state.count).toBe('')
    const moved = vimReduce(countEsc.state, 'l', countEsc.model)
    expect(moved.model.caret).toBe(1)

    const awaiting = feed(['"'], { value: 'abc', caret: 0 })
    expect(awaiting.state.awaitingRegister).toBe(true)
    const regEsc = vimReduce(awaiting.state, 'Escape', awaiting.model)
    expect(regEsc.state.awaitingRegister).toBe(false)
    expect(regEsc.state.pendingRegister).toBeNull()

    const g = feed(['g'], { value: 'abc', caret: 0 })
    expect(g.state.pendingG).toBe(true)
    expect(vimReduce(g.state, 'Escape', g.model).state.pendingG).toBe(false)

    const r = feed(['r'], { value: 'abc', caret: 0 })
    expect(r.state.pendingReplace).toBe(true)
    const rEsc = vimReduce(r.state, 'Escape', r.model)
    expect(rEsc.state.pendingReplace).toBe(false)
    expect(rEsc.model).toEqual({ value: 'abc', caret: 0 })
  })
})

describe('计数上限（F-16 第 4 条）', () => {
  test('10 位计数被钳到 MAX_VIM_COUNT，9999999999p 不抛 RangeError', () => {
    const yanked = feed(['y', 'y'], { value: 'abc', caret: 0 })
    const big = feed(['9', '9', '9', '9', '9', '9', '9', '9', '9', '9'], { value: 'abc', caret: 0 }, yanked.state)
    expect(big.state.count).toBe(String(MAX_VIM_COUNT))
    let put: FeedResult | undefined
    expect(() => {
      put = feed(['p'], { value: 'abc', caret: 0 }, big.state)
    }).not.toThrow()
    expect(put?.model.value.startsWith('abc\nabc')).toBe(true)
    expect(put?.model.value.length).toBeLessThan(1_000_000)
  })

  test('计数串不会无限增长；小计数粘贴语义不变', () => {
    const yanked = feed(['y', 'y'], { value: 'x', caret: 0 })
    const multi = feed(['2', 'p'], { value: 'x', caret: 0 }, yanked.state)
    expect(multi.model.value).toBe('x\nx\nx')
    const overflow = feed(['9', '9', '9', '9', '9', '9'], { value: 'x', caret: 0 }, yanked.state)
    expect(overflow.state.count.length).toBeLessThanOrEqual(4)
    expect(overflow.state.count).toBe(String(MAX_VIM_COUNT))
  })
})

describe('E-05 f/F/t/T/;/, 与 J / ~ / C / s / S / 缩进', () => {
  test('f/F/t/T 同行查找、计数、; / , 重复与反向', () => {
    expect(feed(['f', 'x'], { value: 'abcxdefx', caret: 0 }).model.caret).toBe(3)
    expect(feed(['2', 'f', 'x'], { value: 'abcxdefx', caret: 0 }).model.caret).toBe(7)
    expect(feed(['t', 'x'], { value: 'abcxdef', caret: 0 }).model.caret).toBe(2)
    expect(feed(['F', 'a'], { value: 'abcabc', caret: 5 }).model.caret).toBe(3)
    expect(feed(['T', 'a'], { value: 'abcabc', caret: 5 }).model.caret).toBe(4)

    const first = feed(['f', 'x'], { value: 'axbx', caret: 0 })
    expect(first.model.caret).toBe(1)
    const repeated = vimReduce(first.state, ';', first.model)
    expect(repeated.model.caret).toBe(3)
    const reversed = vimReduce(repeated.state, ',', repeated.model)
    expect(reversed.model.caret).toBe(1)

    const missed = feed(['f', 'd'], { value: 'ab\ncd', caret: 0 })
    expect(missed.model.caret).toBe(0)
    expect(missed.last.hint).toContain('未找到')
    const pending = feed(['f'], { value: 'ab\ncd', caret: 0 })
    expect(pending.state.pendingFind).toBe('f')
    const cancelled = vimReduce(pending.state, 'Escape', pending.model)
    expect(cancelled.state.pendingFind).toBeNull()
  })

  test('操作符 + find：df / dt / dF / dT 删除区间正确', () => {
    expect(feed(['d', 'f', 'x'], { value: 'abcxdef', caret: 0 }).model).toEqual({
      value: 'def',
      caret: 0,
    })
    expect(feed(['d', 't', 'x'], { value: 'abcxdef', caret: 0 }).model).toEqual({
      value: 'xdef',
      caret: 0,
    })
    expect(feed(['d', 'F', 'b'], { value: 'abcd', caret: 3 }).model).toEqual({
      value: 'ad',
      caret: 1,
    })
    expect(feed(['d', 'T', 'b'], { value: 'abcd', caret: 3 }).model).toEqual({
      value: 'abd',
      caret: 2,
    })
    const missed = feed(['d', 'f', 'z'], { value: 'abc', caret: 0 })
    expect(missed.model).toEqual({ value: 'abc', caret: 0 })
    expect(missed.last.hint).toContain('未找到')
  })

  test('J 合并行（默认 / 计数 / 无下一行），~ 切换大小写（计数）', () => {
    expect(feed(['J'], { value: 'one\ntwo', caret: 0 }).model.value).toBe('one two')
    expect(feed(['3', 'J'], { value: 'a\nb\nc\nd', caret: 0 }).model.value).toBe('a b c\nd')
    expect(feed(['J'], { value: 'one', caret: 0 }).model.value).toBe('one')
    expect(feed(['~'], { value: 'abc', caret: 0 }).model).toEqual({ value: 'Abc', caret: 1 })
    expect(feed(['3', '~'], { value: 'abc', caret: 0 }).model).toEqual({ value: 'ABC', caret: 2 })
    expect(feed(['~'], { value: 'A', caret: 0 }).model).toEqual({ value: 'a', caret: 0 })
  })

  test('C / s / S 修改并进入 insert', () => {
    const capC = feed(['C'], { value: 'hello world', caret: 5 })
    expect(capC.state.mode).toBe('insert')
    expect(capC.model).toEqual({ value: 'hello', caret: 5 })
    expect(capC.state.registers['"']).toEqual({ text: ' world', linewise: false })

    const changeChar = feed(['s'], { value: 'abc', caret: 1 })
    expect(changeChar.state.mode).toBe('insert')
    expect(changeChar.model).toEqual({ value: 'ac', caret: 1 })
    expect(changeChar.state.registers['"']).toEqual({ text: 'b', linewise: false })

    const twoChars = feed(['2', 's'], { value: 'abcd', caret: 1 })
    expect(twoChars.model).toEqual({ value: 'ad', caret: 1 })
    expect(twoChars.state.registers['"']).toEqual({ text: 'bc', linewise: false })

    const changeLine = feed(['S'], { value: 'one\ntwo', caret: 4 })
    expect(changeLine.state.mode).toBe('insert')
    expect(changeLine.model).toEqual({ value: 'one\n', caret: 4 })
    expect(changeLine.state.registers['"']).toEqual({ text: 'two', linewise: true })
  })

  test('> / < 行缩进与反缩进（>> / << / 计数 / 操作符动作 / visual）', () => {
    const indent = feed(['>', '>'], { value: 'a\nb', caret: 0 })
    expect(indent.model).toEqual({ value: '  a\nb', caret: 0 })
    expect(indent.state.registers['"']).toBeUndefined()
    expect(feed(['2', '>', '>'], { value: 'a\nb\nc', caret: 0 }).model.value).toBe('  a\n  b\nc')
    expect(feed(['>', 'j'], { value: 'a\nb\nc', caret: 0 }).model.value).toBe('  a\n  b\nc')
    expect(feed(['<', '<'], { value: '  a\n  b', caret: 0 }).model.value).toBe('a\n  b')
    expect(feed(['V', 'j', '>'], { value: 'a\nb\nc', caret: 0 }).model.value).toBe('  a\n  b\nc')
  })
})

describe('E-05 文本对象与 visual 大小写', () => {
  test('i" / a" / i( / a( / i[ / i{ / iw / aw', () => {
    expect(feed(['d', 'i', '"'], { value: 'say "hi" now', caret: 5 }).model.value).toBe(
      'say "" now',
    )
    expect(feed(['d', 'a', '"'], { value: 'say "hi" now', caret: 5 }).model.value).toBe(
      'say  now',
    )
    const changeQuote = feed(['c', 'i', '"'], { value: 'say "hi" now', caret: 5 })
    expect(changeQuote.state.mode).toBe('insert')
    expect(changeQuote.model).toEqual({ value: 'say "" now', caret: 5 })
    expect(feed(['d', 'i', '('], { value: 'f(a,b)', caret: 4 }).model.value).toBe('f()')
    expect(feed(['d', 'a', '('], { value: 'f(a,b)', caret: 4 }).model.value).toBe('f')
    expect(feed(['d', 'i', '['], { value: 'x[y]z', caret: 2 }).model.value).toBe('x[]z')
    expect(feed(['d', 'i', '{'], { value: 'x{y}z', caret: 2 }).model.value).toBe('x{}z')
    expect(feed(['d', 'i', 'w'], { value: 'one two', caret: 1 }).model.value).toBe(' two')
    expect(feed(['d', 'a', 'w'], { value: 'one two', caret: 0 }).model.value).toBe('two')
    const missing = feed(['d', 'i', '"'], { value: 'no quotes', caret: 0 })
    expect(missing.model.value).toBe('no quotes')
    expect(missing.last.hint).toContain('未找到文本对象')
  })

  test('visual u / U / ~ 选区大小写', () => {
    const upper = feed(['v', 'l', 'l', 'U'], { value: 'abc', caret: 0 })
    expect(upper.state.mode).toBe('normal')
    expect(upper.model).toEqual({ value: 'ABC', caret: 0 })
    const lower = feed(['v', 'l', 'l', 'u'], { value: 'ABC', caret: 0 })
    expect(lower.model.value).toBe('abc')
    const toggled = feed(['v', 'l', 'l', '~'], { value: 'AbC', caret: 0 })
    expect(toggled.model.value).toBe('aBc')
  })

  test('未实现键给出 hint 而不是静默吞键', () => {
    for (const key of ['U', 'q', '@', '.', ':', 'm']) {
      const result = vimReduce(createVimState(), key, { value: 'abc', caret: 0 })
      expect(result.hint, key).toContain('未实现')
      expect(result.model).toEqual({ value: 'abc', caret: 0 })
    }
  })
})

describe('E-06 寄存器：visual 保留 / 追加 / 非法名 / 黑洞', () => {
  test('"av 进入 visual 保留已选寄存器；visual y 写入该寄存器', () => {
    const visual = feed(['"', 'a', 'v', 'l', 'y'], { value: 'abcd', caret: 0 })
    expect(visual.state.mode).toBe('normal')
    expect(visual.state.registers['a']).toEqual({ text: 'ab', linewise: false })
    expect(visual.action).toEqual({
      type: 'yank',
      register: 'a',
      text: 'ab',
      linewise: false,
    })
  })

  test('"ayy 后 "Ayy 追加到 a；A–Z 不新建大写键', () => {
    const first = feed(['"', 'a', 'y', 'y'], { value: 'one\ntwo', caret: 0 })
    expect(first.state.registers['a']).toEqual({ text: 'one', linewise: true })
    const appended = feed(['"', 'A', 'y', 'y'], first.model, first.state)
    expect(appended.state.registers['a']).toEqual({ text: 'one\none', linewise: true })
    expect(appended.state.registers['A']).toBeUndefined()

    const charFirst = feed(['"', 'a', 'y', 'l'], { value: 'abc', caret: 0 })
    const charAppended = feed(['"', 'A', 'y', 'l'], charFirst.model, charFirst.state)
    expect(charAppended.state.registers['a']).toEqual({ text: 'aa', linewise: false })
  })

  test('非法寄存器名只取消等待并提示；"1y 的 1 不变成计数', () => {
    const pending = feed(['"'], { value: 'abc', caret: 0 }).state
    const invalid = vimReduce(pending, '1', { value: 'abc', caret: 0 })
    expect(invalid.hint).toContain('无效寄存器')
    expect(invalid.state.awaitingRegister).toBe(false)
    expect(invalid.state.pendingRegister).toBeNull()
    expect(invalid.model).toEqual({ value: 'abc', caret: 0 })

    const sequence = feed(['"', '1', 'y'], { value: 'abc', caret: 0 })
    expect(sequence.state.count).toBe('')
    expect(sequence.state.operator).toBe('y')
    expect(sequence.model).toEqual({ value: 'abc', caret: 0 })
  })

  test('"_ 黑洞寄存器：删除不写任何寄存器，默认寄存器也不被污染', () => {
    const yanked = feed(['"', 'a', 'y', 'y'], { value: 'one', caret: 0 })
    const deleted = feed(['"', '_', 'd', 'd'], { value: 'one\ntwo', caret: 0 }, yanked.state)
    expect(deleted.model).toEqual({ value: 'two', caret: 0 })
    expect(deleted.state.registers['a']).toEqual({ text: 'one', linewise: true })
    expect(deleted.state.registers['"']).toBeUndefined()
    expect(deleted.state.registers['_']).toBeUndefined()
    const put = vimReduce(
      feed(['"', '_'], { value: 'abc', caret: 0 }, deleted.state).state,
      'p',
      { value: 'abc', caret: 0 },
    )
    expect(put.model).toEqual({ value: 'abc', caret: 0 })
  })
})

describe('F-52 tokenize 单遍 O(N) 与 1 万 / 10 万字符探针', () => {
  test('1 万字符 w / dw 正确且耗时有界', () => {
    const text = 'word '.repeat(2000)
    const started = performance.now()
    const moved = feed(['w'], { value: text, caret: 0 })
    expect(moved.model.caret).toBe(5)
    const deleted = feed(['d', 'w'], { value: text, caret: 0 })
    expect(deleted.model.value).toBe(text.slice(5))
    expect(performance.now() - started).toBeLessThan(2000)
  })

  test('10 万字符 w / dw 探针不回到 O(N²)', () => {
    const text = 'word '.repeat(20_000)
    const started = performance.now()
    const moved = feed(['w'], { value: text, caret: 0 })
    expect(moved.model.caret).toBe(5)
    const deleted = feed(['d', 'w'], { value: text, caret: 0 })
    expect(deleted.model.value).toBe(text.slice(5))
    const elapsed = performance.now() - started
    expect(elapsed).toBeLessThan(2000)
  })
})
