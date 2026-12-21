/**
 * F-50 / F-51 回归：displayWidth 按字素簇算宽（ZWJ 家庭 / 肤色 / 组合标记 / VS16 / 旗帜 /
 * Tab 制表位）、Composer 折行与光标列、增量布局缓存、10 万字符单行性能探针、撤销栈字节上限。
 *
 * @module dsc/packages/tui/app/display-width.spec
 */
import { describe, expect, test } from 'vitest'
import { displayWidth, setAmbiguousWidthMode } from './display-width.js'
import { clampComposerDragRow, layoutComposerLines, pointToIndex } from './composer-selection.js'
import {
  createTextAreaHistory,
  createTextAreaState,
  MAX_TEXT_AREA_HISTORY_BYTES,
  graphemeRanges,
  nextGraphemeIndex,
  recordEdit,
  stateToCaretRowCol,
  undo,
  visualLines,
} from './textarea-model.js'

describe('F-50 displayWidth：字素簇 / emoji / 组合字符 / 制表符', () => {
  test('ZWJ 家庭 / 肤色 / 组合音标 / VS16 / 旗帜 / keycap 整体宽度', () => {
    expect(displayWidth('👨‍👩‍👧‍👦')).toBe(2)
    expect(displayWidth('👍🏽')).toBe(2)
    expect(displayWidth('か\u3099')).toBe(2)
    expect(displayWidth('e\u0301')).toBe(1)
    expect(displayWidth('\u0301')).toBe(0)
    expect(displayWidth('❤️')).toBe(2)
    expect(displayWidth('🇨🇳')).toBe(2)
    expect(displayWidth('1️⃣')).toBe(2)
    expect(displayWidth('a👨‍👩‍👧‍👦b')).toBe(1 + 2 + 1)
  })

  test('制表符按起始列推进到 8 列制表位', () => {
    expect(displayWidth('\t')).toBe(8)
    expect(displayWidth('\t', 3)).toBe(5)
    expect(displayWidth('a\tb')).toBe(1 + 7 + 1)
    expect(displayWidth('a\t', 0)).toBe(8)
    expect(displayWidth('abcd\t', 0)).toBe(8)
    expect(displayWidth('你\t')).toBe(2 + 6)
  })

  test('ambiguous 模式下框线仍 1 列、制表符仍按列推进', () => {
    setAmbiguousWidthMode(true)
    try {
      expect(displayWidth('─│')).toBe(2)
      expect(displayWidth('…')).toBe(2)
      expect(displayWidth('─\t')).toBe(8)
    } finally {
      setAmbiguousWidthMode(false)
    }
  })
})

describe('F-50 折行 / 鼠标坐标 / 光标列按字素与 Tab 口径', () => {
  test('layoutComposerLines：ZWJ / 肤色 / 组合字符不拆开且宽度正确', () => {
    expect(layoutComposerLines('a👨‍👩‍👧‍👦b', 3)).toEqual([
      { start: 0, end: 12, text: 'a👨‍👩‍👧‍👦', width: 3, logicalLine: 0, firstInLogical: true },
      { start: 12, end: 13, text: 'b', width: 1, logicalLine: 0, firstInLogical: false },
    ])
    expect(layoutComposerLines('e\u0301x', 1)).toEqual([
      { start: 0, end: 2, text: 'e\u0301', width: 1, logicalLine: 0, firstInLogical: true },
      { start: 2, end: 3, text: 'x', width: 1, logicalLine: 0, firstInLogical: false },
    ])
    expect(layoutComposerLines('か\u3099x', 2)).toEqual([
      { start: 0, end: 2, text: 'か\u3099', width: 2, logicalLine: 0, firstInLogical: true },
      { start: 2, end: 3, text: 'x', width: 1, logicalLine: 0, firstInLogical: false },
    ])
  })

  test('layoutComposerLines：Tab 按折行内当前列推进', () => {
    expect(layoutComposerLines('a\tb', 9)).toEqual([
      { start: 0, end: 3, text: 'a\tb', width: 9, logicalLine: 0, firstInLogical: true },
    ])
    expect(layoutComposerLines('a\tb', 8)).toEqual([
      { start: 0, end: 2, text: 'a\t', width: 8, logicalLine: 0, firstInLogical: true },
      { start: 2, end: 3, text: 'b', width: 1, logicalLine: 0, firstInLogical: false },
    ])
  })

  test('pointToIndex：Tab 占用列中间归到字素起点、超过归行尾；可复用预计算布局', () => {
    const text = 'a\tb'
    expect(pointToIndex(text, 0, 0, 9)).toBe(0)
    expect(pointToIndex(text, 1, 0, 9)).toBe(1)
    expect(pointToIndex(text, 7, 0, 9)).toBe(1)
    expect(pointToIndex(text, 8, 0, 9)).toBe(2)
    expect(pointToIndex(text, 9, 0, 9)).toBe(3)
    const lines = layoutComposerLines(text, 9)
    expect(pointToIndex(text, 8, 0, 9, lines)).toBe(2)
    expect(pointToIndex(text, 1, 0, 9, lines)).toBe(1)
  })

  test('textarea-model.visualLines / stateToCaretRowCol 同样按字素与 Tab 口径', () => {
    expect(visualLines('a\tb', 9)).toEqual([{ start: 0, end: 3, text: 'a\tb' }])
    expect(visualLines('a\tb', 8)).toEqual([
      { start: 0, end: 2, text: 'a\t' },
      { start: 2, end: 3, text: 'b' },
    ])
    expect(visualLines('👨‍👩‍👧‍👦x', 2)).toEqual([
      { start: 0, end: 11, text: '👨‍👩‍👧‍👦' },
      { start: 11, end: 12, text: 'x' },
    ])
    expect(stateToCaretRowCol(createTextAreaState('e\u0301x', 2))).toMatchObject({
      row: 0,
      col: 1,
      displayCol: 1,
    })
    expect(stateToCaretRowCol(createTextAreaState('か\u3099x', 2))).toMatchObject({
      row: 0,
      col: 1,
      displayCol: 2,
    })
    expect(stateToCaretRowCol(createTextAreaState('a\tb', 3))).toMatchObject({
      row: 0,
      col: 3,
      displayCol: 9,
    })
  })
})

describe('F-51 增量布局 / 预计算坐标 / 10 万字符单行性能探针', () => {
  test('尾部追加与中间替换的增量结果与全量重算一致', () => {
    const healthy = (text: string): ReturnType<typeof layoutComposerLines> => {
      // 换宽度再换回来：确保走一次全量重建，用作对照。
      layoutComposerLines(text, 11)
      return layoutComposerLines(text, 10)
    }
    const base = 'abcdefghij'.repeat(30)
    const first = layoutComposerLines(base, 10)
    expect(first).toHaveLength(30)
    const appended = layoutComposerLines(`${base}X`, 10)
    expect(appended).toEqual(healthy(`${base}X`))

    const middle = `${base.slice(0, 105)}Y${base.slice(106)}`
    const edited = layoutComposerLines(middle, 10)
    expect(edited).toEqual(healthy(middle))

    const shrunk = layoutComposerLines(middle.slice(0, 107), 10)
    expect(shrunk).toEqual(healthy(middle.slice(0, 107)))
  })

  test('10 万字符单行：首次全量 + 3 万次尾部追加（30 键）耗时有界且正确', () => {
    const width = 80
    const base = 'a'.repeat(100_000)
    const startFull = performance.now()
    const full = layoutComposerLines(base, width)
    const fullMs = performance.now() - startFull
    expect(full).toHaveLength(Math.ceil(100_000 / width))
    expect(full[full.length - 1]!.end).toBe(100_000)

    let text = base
    let current = full
    const startIncremental = performance.now()
    for (let step = 0; step < 30; step += 1) {
      text += 'b'
      current = layoutComposerLines(text, width)
    }
    const incrementalMs = performance.now() - startIncremental
    expect(current[current.length - 1]!.end).toBe(text.length)
    // 探针只防回归到 O(N) 全量重建 + Intl.Segmenter：给足 CI 余量。
    expect(fullMs).toBeLessThan(2500)
    expect(incrementalMs).toBeLessThan(2000)
  })

  test('撤销快照总字节上限（2MB）：大量大文本快照只保留最近若干步', () => {
    let state = createTextAreaState('a'.repeat(200_000), 200_000)
    let history = createTextAreaHistory()
    for (let index = 0; index < 30; index += 1) {
      const char = String.fromCharCode(97 + (index % 26))
      const next = createTextAreaState(char.repeat(200_000 - index), 200_000 - index)
      history = recordEdit(history, state, next, 'paste')
      state = next
    }
    expect(history.undo.length).toBeLessThan(200)
    const bytes = history.undo.reduce((sum, item) => sum + item.value.length * 2, 0)
    expect(bytes).toBeLessThanOrEqual(MAX_TEXT_AREA_HISTORY_BYTES)
    // 保留的是最近的快照：撤销一步回到倒数第二份文本，而不是最早的。
    const firstUndo = undo(state, history)
    expect(firstUndo.state.value.startsWith(String.fromCharCode(97 + (28 % 26)))).toBe(true)
    expect(firstUndo.state.value.startsWith('a')).toBe(false)
  })
})

describe('E-09 拖选行夹到输入框内容区', () => {
  test('clampComposerDragRow 排除上下边框行', () => {
    expect(clampComposerDragRow(0, 0, 10)).toBe(1)
    expect(clampComposerDragRow(9, 0, 10)).toBe(8)
    expect(clampComposerDragRow(5, 0, 10)).toBe(5)
    expect(clampComposerDragRow(99, 0, 10)).toBe(8)
    expect(clampComposerDragRow(-5, 0, 10)).toBe(1)
    // 高度只装得下边框的极端情况也不会把上边框当内容行。
    expect(clampComposerDragRow(3, 0, 2)).toBe(1)
  })
})

describe('F-52 字素边界索引（字素表 + 二分）', () => {
  test('nextGraphemeIndex 在组合 / emoji 字素上二分返回包含位置的簇', () => {
    const family = 'a👨‍👩‍👧‍👦b'
    const ranges = graphemeRanges(family)
    expect(ranges.map((range) => range.segment)).toEqual(['a', '👨‍👩‍👧‍👦', 'b'])
    expect(nextGraphemeIndex(ranges, 0)).toBe(0)
    expect(nextGraphemeIndex(ranges, 1)).toBe(1)
    expect(nextGraphemeIndex(ranges, 5)).toBe(1)
    expect(nextGraphemeIndex(ranges, 11)).toBe(1)
    expect(nextGraphemeIndex(ranges, 12)).toBe(2)
    expect(nextGraphemeIndex(ranges, 13)).toBe(3)
  })
})
