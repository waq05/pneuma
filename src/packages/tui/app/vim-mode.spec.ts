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
