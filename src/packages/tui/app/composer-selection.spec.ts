/**
 * composer-selection 测试：多行/折行布局、多行鼠标坐标、CJK 宽列与代理对、拖选反向、
 * 双击选词 / 三击选行、setSelection / expandSelection、滚轮窗口。
 *
 * @module dsc/packages/tui/app/composer-selection.spec
 */
import { describe, expect, test } from 'vitest'
import {
  composerWindowStart,
  expandSelection,
  layoutComposerLines,
  pointToIndex,
  selectionForDoubleClick,
  selectionForDrag,
  selectionForTripleClick,
  selectionRange,
  selectionText,
  setSelection,
} from './composer-selection.js'

describe('layoutComposerLines', () => {
  test('空串与多行：start/end 为 UTF-16 偏移，end 不含换行符', () => {
    expect(layoutComposerLines('', 10)).toEqual([
      { start: 0, end: 0, text: '', width: 0, logicalLine: 0, firstInLogical: true },
    ])
    expect(layoutComposerLines('ab\ncd', 10)).toEqual([
      { start: 0, end: 2, text: 'ab', width: 2, logicalLine: 0, firstInLogical: true },
      { start: 3, end: 5, text: 'cd', width: 2, logicalLine: 1, firstInLogical: true },
    ])
    expect(layoutComposerLines('a\n', 10)).toEqual([
      { start: 0, end: 1, text: 'a', width: 1, logicalLine: 0, firstInLogical: true },
      { start: 2, end: 2, text: '', width: 0, logicalLine: 1, firstInLogical: true },
    ])
  })

  test('按显示宽度硬折行：CJK 宽列、emoji 不拆代理对、续行标记 firstInLogical=false', () => {
    expect(layoutComposerLines('abcdef', 3)).toEqual([
      { start: 0, end: 3, text: 'abc', width: 3, logicalLine: 0, firstInLogical: true },
      { start: 3, end: 6, text: 'def', width: 3, logicalLine: 0, firstInLogical: false },
    ])
    expect(layoutComposerLines('你好世界', 4)).toEqual([
      { start: 0, end: 2, text: '你好', width: 4, logicalLine: 0, firstInLogical: true },
      { start: 2, end: 4, text: '世界', width: 4, logicalLine: 0, firstInLogical: false },
    ])
    expect(layoutComposerLines('a😀b', 3)).toEqual([
      { start: 0, end: 3, text: 'a😀', width: 3, logicalLine: 0, firstInLogical: true },
      { start: 3, end: 4, text: 'b', width: 1, logicalLine: 0, firstInLogical: false },
    ])
    // 单字素比 width 还宽也独占一行，不劈开
    expect(layoutComposerLines('😀', 1)).toEqual([
      { start: 0, end: 2, text: '😀', width: 2, logicalLine: 0, firstInLogical: true },
    ])
  })

  test('多逻辑行各自折行，逻辑行号递增', () => {
    expect(layoutComposerLines('abc\ndefgh', 3)).toEqual([
      { start: 0, end: 3, text: 'abc', width: 3, logicalLine: 0, firstInLogical: true },
      { start: 4, end: 7, text: 'def', width: 3, logicalLine: 1, firstInLogical: true },
      { start: 7, end: 9, text: 'gh', width: 2, logicalLine: 1, firstInLogical: false },
    ])
  })
})

describe('pointToIndex', () => {
  test('多行坐标：行内列 / 行尾 / 跨行 / y 越界夹到首尾行', () => {
    const text = 'ab\ncd'
    expect(pointToIndex(text, 0, 0, 10)).toBe(0)
    expect(pointToIndex(text, 1, 0, 10)).toBe(1)
    expect(pointToIndex(text, 99, 0, 10)).toBe(2)
    expect(pointToIndex(text, 0, 1, 10)).toBe(3)
    expect(pointToIndex(text, 1, 1, 10)).toBe(4)
    expect(pointToIndex(text, 99, 1, 10)).toBe(5)
    expect(pointToIndex(text, 0, -3, 10)).toBe(0)
    expect(pointToIndex(text, 0, 99, 10)).toBe(3)
    expect(pointToIndex('', 5, 5, 10)).toBe(0)
  })

  test('折行后的坐标按显示行映射', () => {
    const text = 'abcdef'
    expect(pointToIndex(text, 0, 0, 3)).toBe(0)
    expect(pointToIndex(text, 2, 0, 3)).toBe(2)
    expect(pointToIndex(text, 0, 1, 3)).toBe(3)
    expect(pointToIndex(text, 2, 1, 3)).toBe(5)
    expect(pointToIndex(text, 10, 1, 3)).toBe(6)
    // 越界 y 夹到最后一条显示行
    expect(pointToIndex(text, 0, 99, 3)).toBe(3)
  })

  test('CJK 宽列与代理对：落在宽字符/emoji 中间归字素起点，绝不落代理对中间', () => {
    const cjk = 'a你b'
    expect(pointToIndex(cjk, 0, 0, 10)).toBe(0)
    expect(pointToIndex(cjk, 1, 0, 10)).toBe(1)
    expect(pointToIndex(cjk, 2, 0, 10)).toBe(1)
    expect(pointToIndex(cjk, 3, 0, 10)).toBe(2)
    expect(pointToIndex(cjk, 4, 0, 10)).toBe(3)

    const emoji = 'a😀b'
    expect(pointToIndex(emoji, 0, 0, 10)).toBe(0)
    expect(pointToIndex(emoji, 1, 0, 10)).toBe(1)
    expect(pointToIndex(emoji, 2, 0, 10)).toBe(1)
    expect(pointToIndex(emoji, 3, 0, 10)).toBe(3)
    expect(pointToIndex(emoji, 4, 0, 10)).toBe(4)
    // 返回索引都是字素边界：不在代理对中间（低代理 UTF-16 下标 2 不会出现）
    expect(pointToIndex(emoji, 2, 0, 10)).not.toBe(2)
  })
})

describe('拖选与选区工具', () => {
  test('拖选反向保留 anchor/active 方向；selectionRange 归一；selectionText 抽原文', () => {
    const selection = selectionForDrag(7, 2)
    expect(selection).toEqual({ anchor: 7, active: 2, mode: 'char' })
    expect(selectionRange(selection)).toEqual({ start: 2, end: 7 })
    expect(selectionRange('hello world', selection)).toEqual({ start: 2, end: 7 })
    expect(selectionText('hello world', selection)).toBe('llo w')

    expect(selectionForDrag(1, 4, 'word')).toEqual({ anchor: 1, active: 4, mode: 'word' })
    expect(selectionText('hello world', selectionForDrag(4, 4))).toBe('')
    expect(selectionText('hello world', null)).toBe('')
    expect(selectionRange('abc', selectionForDrag(1, 99))).toEqual({ start: 1, end: 3 })
    expect(selectionRange(null)).toEqual({ start: 0, end: 0 })
  })

  test('setSelection / expandSelection：缺省继承模式，反向扩展 anchor 不动', () => {
    expect(setSelection(null, 3)).toEqual({ anchor: 3, active: 3, mode: 'char' })
    expect(setSelection(null, 5, 2, 'word')).toEqual({ anchor: 5, active: 2, mode: 'word' })
    const word = selectionForDrag(1, 4, 'word')
    expect(setSelection(word, 2, 6)).toEqual({ anchor: 2, active: 6, mode: 'word' })

    expect(expandSelection(null, 4)).toEqual({ anchor: 4, active: 4, mode: 'char' })
    const dragged = expandSelection(setSelection(null, 2, 2, 'char'), 5)
    expect(dragged).toEqual({ anchor: 2, active: 5, mode: 'char' })
    expect(expandSelection(dragged, 0)).toEqual({ anchor: 2, active: 0, mode: 'char' })
    expect(selectionText('abcdef', expandSelection(dragged, 0))).toBe('ab')
  })
})

describe('双击选词 / 三击选行', () => {
  test('双击选词：字母数字下划线、CJK 连续、标点单独、空白连续、emoji 整字素', () => {
    expect(selectionForDoubleClick('hello world', 2)).toEqual({
      anchor: 0,
      active: 5,
      mode: 'word',
    })
    expect(selectionForDoubleClick('hello world', 8)).toEqual({
      anchor: 6,
      active: 11,
      mode: 'word',
    })
    expect(selectionForDoubleClick('foo,bar', 0)).toEqual({ anchor: 0, active: 3, mode: 'word' })
    expect(selectionForDoubleClick('foo,bar', 3)).toEqual({ anchor: 3, active: 4, mode: 'word' })
    expect(selectionForDoubleClick('foo,bar', 4)).toEqual({ anchor: 4, active: 7, mode: 'word' })
    expect(selectionForDoubleClick('one  two', 4)).toEqual({ anchor: 3, active: 5, mode: 'word' })
    expect(selectionForDoubleClick('你好 世界', 1)).toEqual({ anchor: 0, active: 2, mode: 'word' })
    expect(selectionForDoubleClick('a😀b', 1)).toEqual({ anchor: 1, active: 3, mode: 'word' })
    expect(selectionText('a😀b', selectionForDoubleClick('a😀b', 1))).toBe('😀')
    expect(selectionText('hello world', selectionForDoubleClick('hello world', 8))).toBe('world')
  })

  test('双击不跨行；行尾/空行/空串返回折叠选区', () => {
    expect(selectionForDoubleClick('ab\ncd', 2)).toEqual({ anchor: 2, active: 2, mode: 'word' })
    expect(selectionForDoubleClick('a\n\nb', 2)).toEqual({ anchor: 2, active: 2, mode: 'word' })
    expect(selectionForDoubleClick('', 0)).toEqual({ anchor: 0, active: 0, mode: 'word' })
    expect(selectionForDoubleClick('ab\ncd', 4)).toEqual({ anchor: 3, active: 5, mode: 'word' })
  })

  test('三击选行：整条逻辑行（UTF-16 区间）、空行折叠、跨行 line 模式用 \\n 连接', () => {
    const text = 'ab\ncd\nef'
    expect(selectionForTripleClick(text, 1)).toEqual({ anchor: 0, active: 2, mode: 'line' })
    expect(selectionForTripleClick(text, 4)).toEqual({ anchor: 3, active: 5, mode: 'line' })
    expect(selectionText(text, selectionForTripleClick(text, 4))).toBe('cd')
    expect(selectionForTripleClick(text, 8)).toEqual({ anchor: 6, active: 8, mode: 'line' })
    expect(selectionRange(text, selectionForTripleClick(text, 4))).toEqual({ start: 3, end: 5 })

    expect(selectionForTripleClick('a\n\nb', 2)).toEqual({ anchor: 2, active: 2, mode: 'line' })
    expect(selectionText('a\n\nb', selectionForTripleClick('a\n\nb', 2))).toBe('')

    const multi = expandSelection(selectionForTripleClick(text, 4), 7)
    expect(multi).toEqual({ anchor: 3, active: 7, mode: 'line' })
    expect(selectionRange(text, multi)).toEqual({ start: 3, end: 8 })
    expect(selectionText(text, multi)).toBe('cd\nef')
  })
})

describe('composerWindowStart', () => {
  test('视口不足时窗口起点跟随光标、底部封顶、越界夹界', () => {
    expect(composerWindowStart(0, 10, 4)).toBe(0)
    expect(composerWindowStart(2, 10, 4)).toBe(0)
    expect(composerWindowStart(5, 10, 4)).toBe(2)
    expect(composerWindowStart(9, 10, 4)).toBe(6)
    expect(composerWindowStart(99, 10, 4)).toBe(6)
    expect(composerWindowStart(-5, 10, 4)).toBe(0)
    expect(composerWindowStart(3, 4, 4)).toBe(0)
    expect(composerWindowStart(1, 3, 10)).toBe(0)
    expect(composerWindowStart(1, 10, 0)).toBe(0)
    expect(composerWindowStart(Number.NaN, 10, 4)).toBe(0)
    expect(composerWindowStart(4, 0, 4)).toBe(0)
  })

  test('任意光标行都落在合法窗口内', () => {
    for (let line = 0; line < 12; line += 1) {
      const start = composerWindowStart(line, 12, 5)
      expect(start).toBeGreaterThanOrEqual(0)
      expect(start + 4).toBeLessThanOrEqual(11)
      expect(line >= start && line <= start + 4).toBe(true)
    }
  })
})
