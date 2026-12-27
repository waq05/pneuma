/**
 * 转录选区模型：坐标夹界/排序、跨行跨条目提取、双击/三击、Shift 移动、反显区间。
 *
 * @module dsc-tui/app/transcript-selection.spec
 */
import { describe, expect, test } from 'vitest'
import type { SelectableLine, TranscriptSelection } from './transcript-selection.js'
import {
  extractSelection,
  moveSelection,
  normalizeSelection,
  selectionEmpty,
  selectionForDoubleClick,
  selectionForDrag,
  selectionForTripleClick,
  selectionSpansForLine,
} from './transcript-selection.js'

const lines: SelectableLine[] = [
  { entryId: 1, line: 0, text: 'hello world', sourceStart: 0 },
  { entryId: 1, line: 1, text: '', sourceStart: 12 },
  { entryId: 1, line: 2, text: 'second line', sourceStart: 12 },
  { entryId: 2, line: 0, text: '你好，世界! 👋', sourceStart: 0 },
]

const point = (entryId: number, line: number, col: number) => ({ entryId, line, col })

describe('selectionEmpty / selectionForDrag', () => {
  test('空选区判定：null/undefined/同坐标为空，任一分量不同即非空', () => {
    expect(selectionEmpty(null)).toBe(true)
    expect(selectionEmpty(undefined)).toBe(true)
    expect(
      selectionEmpty({ anchor: point(1, 0, 2), active: point(1, 0, 2), mode: 'char' }),
    ).toBe(true)
    expect(
      selectionEmpty({ anchor: point(1, 0, 2), active: point(1, 0, 3), mode: 'char' }),
    ).toBe(false)
    expect(
      selectionEmpty({ anchor: point(1, 0, 2), active: point(1, 1, 2), mode: 'char' }),
    ).toBe(false)
    expect(
      selectionEmpty({ anchor: point(1, 0, 2), active: point(2, 0, 2), mode: 'char' }),
    ).toBe(false)
  })

  test('selectionForDrag 复制端点并保留模式，默认 char', () => {
    const anchor = point(1, 0, 3)
    const active = point(2, 0, 5)
    const char = selectionForDrag(anchor, active)
    expect(char).toEqual({ anchor, active, mode: 'char' })
    expect(char.anchor).not.toBe(anchor)
    expect(char.active).not.toBe(active)
    expect(selectionForDrag(anchor, active, 'word').mode).toBe('word')
    expect(selectionForDrag(anchor, active, 'line').mode).toBe('line')
  })
})

describe('normalizeSelection', () => {
  test('跨条目按 lines 输入顺序排序，anchor <= active', () => {
    const reversed: TranscriptSelection = {
      anchor: point(2, 0, 3),
      active: point(1, 0, 2),
      mode: 'char',
    }
    expect(normalizeSelection(lines, reversed)).toEqual({
      anchor: point(1, 0, 2),
      active: point(2, 0, 3),
      mode: 'char',
    })
  })

  test('同行列号反向时交换端点并保留模式', () => {
    const selection: TranscriptSelection = {
      anchor: point(1, 0, 8),
      active: point(1, 0, 2),
      mode: 'word',
    }
    expect(normalizeSelection(lines, selection)).toEqual({
      anchor: point(1, 0, 2),
      active: point(1, 0, 8),
      mode: 'word',
    })
  })

  test('列号夹到 [0, text.length]，非法行/条目夹到最近存在行', () => {
    const clamped = normalizeSelection(lines, {
      anchor: point(1, 0, -5),
      active: point(1, 0, 999),
      mode: 'char',
    })
    expect(clamped.anchor).toEqual(point(1, 0, 0))
    expect(clamped.active).toEqual(point(1, 0, 11))

    const missingLine = normalizeSelection(lines, {
      anchor: point(1, 9, 2),
      active: point(1, 9, 999),
      mode: 'char',
    })
    expect(missingLine.anchor).toEqual(point(1, 2, 2)) // 同条目最近行 line 2
    expect(missingLine.active).toEqual(point(1, 2, 11))

    const missingEntry = normalizeSelection(lines, {
      anchor: point(0, 0, 1),
      active: point(99, 0, 1),
      mode: 'char',
    })
    expect(missingEntry.anchor).toEqual(point(1, 0, 1)) // 最近条目 1
    expect(missingEntry.active).toEqual(point(2, 0, 1)) // 最近条目 2
  })

  test('lines 为空时不抛错，返回克隆并保留 mode', () => {
    const selection: TranscriptSelection = {
      anchor: point(1, 0, -2),
      active: point(1, 0, 5),
      mode: 'line',
    }
    expect(normalizeSelection([], selection)).toEqual({
      anchor: point(1, 0, 0),
      active: point(1, 0, 5),
      mode: 'line',
    })
  })
})

describe('extractSelection', () => {
  test('单行取半开区间，反向端点自动排序', () => {
    expect(
      extractSelection(lines, {
        anchor: point(1, 0, 0),
        active: point(1, 0, 5),
        mode: 'char',
      }),
    ).toBe('hello')
    expect(
      extractSelection(lines, {
        anchor: point(1, 0, 8),
        active: point(1, 0, 2),
        mode: 'char',
      }),
    ).toBe('llo wo')
  })

  test('同条目跨行保留空行，行间用 \\n', () => {
    expect(
      extractSelection(lines, {
        anchor: point(1, 0, 6),
        active: point(1, 2, 6),
        mode: 'char',
      }),
    ).toBe('world\n\nsecond')
  })

  test('跨条目提取', () => {
    const crossEntry = extractSelection(lines, {
      anchor: point(1, 2, 7),
      active: point(2, 0, 2),
      mode: 'char',
    })
    expect(crossEntry).toBe('line\n你好')
  })

  test('选区结束在下一行行首 col=0 时包含换行；单行空选区返回空串', () => {
    const two: SelectableLine[] = [
      { entryId: 1, line: 0, text: 'abc' },
      { entryId: 1, line: 1, text: 'def' },
    ]
    expect(
      extractSelection(two, { anchor: point(1, 0, 3), active: point(1, 1, 0), mode: 'char' }),
    ).toBe('\n')
    expect(
      extractSelection(two, { anchor: point(1, 0, 1), active: point(1, 0, 1), mode: 'char' }),
    ).toBe('')
  })

  test('line 模式包含首尾整行（含空行）并可跨条目', () => {
    expect(
      extractSelection(lines, {
        anchor: point(1, 0, 0),
        active: point(1, 2, 0),
        mode: 'line',
      }),
    ).toBe('hello world\n\nsecond line')
    expect(
      extractSelection(lines, {
        anchor: point(1, 2, 0),
        active: point(2, 0, 0),
        mode: 'line',
      }),
    ).toBe('second line\n你好，世界! 👋')
  })

  test('列号越界按行长度夹界；空 lines / 空选区返回空串', () => {
    expect(
      extractSelection(lines, {
        anchor: point(1, 0, -3),
        active: point(1, 0, 99),
        mode: 'char',
      }),
    ).toBe('hello world')
    expect(
      extractSelection([], { anchor: point(1, 0, 0), active: point(1, 0, 1), mode: 'char' }),
    ).toBe('')
    expect(
      extractSelection(lines, { anchor: point(1, 0, 2), active: point(1, 0, 2), mode: 'line' }),
    ).toBe('')
  })
})

describe('selectionForDoubleClick', () => {
  test('英文单词边界与行尾点击选中最后一个词', () => {
    expect(selectionForDoubleClick(lines, point(1, 0, 2))).toEqual({
      anchor: point(1, 0, 0),
      active: point(1, 0, 5),
      mode: 'word',
    })
    expect(selectionForDoubleClick(lines, point(1, 0, 7))).toEqual({
      anchor: point(1, 0, 6),
      active: point(1, 0, 11),
      mode: 'word',
    })
    expect(selectionForDoubleClick(lines, point(1, 0, 11))).toEqual({
      anchor: point(1, 0, 6),
      active: point(1, 0, 11),
      mode: 'word',
    })
  })

  test('标点边界：字母数字/下划线成词，连字符与逗号各自切分', () => {
    const punctLines: SelectableLine[] = [{ entryId: 3, line: 0, text: 'foo-bar, baz_2' }]
    const word = (col: number) => {
      const selection = selectionForDoubleClick(punctLines, point(3, 0, col))
      if (selection === null) return null
      return punctLines[0]!.text.slice(selection.anchor.col, selection.active.col)
    }
    expect(word(1)).toBe('foo')
    expect(word(3)).toBe('-')
    expect(word(4)).toBe('bar')
    expect(word(7)).toBe(',')
    expect(word(9)).toBe('baz_2')
  })

  test('CJK 与中文标点边界；emoji 代理对整体选中', () => {
    const cjk: SelectableLine[] = [{ entryId: 4, line: 0, text: '你好，世界! 👋' }]
    const sliceOf = (col: number): string | null => {
      const selection = selectionForDoubleClick(cjk, point(4, 0, col))
      if (selection === null) return null
      return cjk[0]!.text.slice(selection.anchor.col, selection.active.col)
    }
    expect(sliceOf(0)).toBe('你好')
    expect(sliceOf(1)).toBe('你好')
    expect(sliceOf(2)).toBe('，')
    expect(sliceOf(3)).toBe('世界')
    expect(sliceOf(5)).toBe('!')
    expect(sliceOf(6)).toBe(' ')
    expect(sliceOf(7)).toBe('👋')
    expect(sliceOf(8)).toBe('👋') // 点击代理对中间列仍选完整字符
    const emoji = selectionForDoubleClick(cjk, point(4, 0, 8))!
    expect(emoji.anchor.col).toBe(7)
    expect(emoji.active.col).toBe(9)
  })

  test('空白与标点连续段、空行、缺失行', () => {
    const spacing: SelectableLine[] = [{ entryId: 5, line: 0, text: 'a   --- b' }]
    const sliceOf = (col: number): string | null => {
      const selection = selectionForDoubleClick(spacing, point(5, 0, col))
      if (selection === null) return null
      return spacing[0]!.text.slice(selection.anchor.col, selection.active.col)
    }
    expect(sliceOf(1)).toBe('   ')
    expect(sliceOf(4)).toBe('---')
    expect(sliceOf(8)).toBe('b')

    expect(selectionForDoubleClick(lines, point(1, 1, 0))).toEqual({
      anchor: point(1, 1, 0),
      active: point(1, 1, 0),
      mode: 'word',
    })
    expect(selectionForDoubleClick(lines, point(9, 9, 0))).toBeNull()
    expect(selectionForDoubleClick([], point(1, 0, 0))).toBeNull()
  })
})

describe('selectionForTripleClick', () => {
  test('整行选择与空行/缺失行', () => {
    expect(selectionForTripleClick(lines, point(1, 2, 4))).toEqual({
      anchor: point(1, 2, 0),
      active: point(1, 2, 11),
      mode: 'line',
    })
    expect(selectionForTripleClick(lines, point(2, 0, 0))).toEqual({
      anchor: point(2, 0, 0),
      active: point(2, 0, 9),
      mode: 'line',
    })
    expect(selectionForTripleClick(lines, point(1, 1, 0))).toEqual({
      anchor: point(1, 1, 0),
      active: point(1, 1, 0),
      mode: 'line',
    })
    expect(selectionForTripleClick(lines, point(9, 0, 0))).toBeNull()
  })
})

describe('moveSelection', () => {
  test('左右按 code point 移动，跨过代理对并跨行', () => {
    const unicodeLines: SelectableLine[] = [
      { entryId: 1, line: 0, text: 'a👋b' },
      { entryId: 1, line: 1, text: 'xy' },
    ]
    let selection: TranscriptSelection = {
      anchor: point(1, 0, 0),
      active: point(1, 0, 0),
      mode: 'char',
    }
    selection = moveSelection(selection, unicodeLines, 'right')
    expect(selection.active).toEqual(point(1, 0, 1))
    selection = moveSelection(selection, unicodeLines, 'right')
    expect(selection.active).toEqual(point(1, 0, 3)) // 跳过整个 emoji 代理对
    selection = moveSelection(selection, unicodeLines, 'right')
    expect(selection.active).toEqual(point(1, 0, 4))
    selection = moveSelection(selection, unicodeLines, 'right')
    expect(selection.active).toEqual(point(1, 1, 0)) // 行尾右移跨到下一行行首
    selection = moveSelection(selection, unicodeLines, 'right')
    expect(selection.active).toEqual(point(1, 1, 1))
    selection = moveSelection(selection, unicodeLines, 'left')
    expect(selection.active).toEqual(point(1, 1, 0))
    selection = moveSelection(selection, unicodeLines, 'left')
    expect(selection.active).toEqual(point(1, 0, 4)) // 行首左移跨到上一行行尾
    selection = moveSelection(selection, unicodeLines, 'left')
    expect(selection.active).toEqual(point(1, 0, 3))
    selection = moveSelection(selection, unicodeLines, 'left')
    expect(selection.active).toEqual(point(1, 0, 1))
    selection = moveSelection(selection, unicodeLines, 'left')
    expect(selection.active).toEqual(point(1, 0, 0))
    selection = moveSelection(selection, unicodeLines, 'left')
    expect(selection.active).toEqual(point(1, 0, 0)) // 文档开头夹住
  })

  test('上下移动夹界列并对齐代理对边界；首尾行夹住', () => {
    const verticalLines: SelectableLine[] = [
      { entryId: 1, line: 0, text: 'abcdef' },
      { entryId: 1, line: 1, text: '👋x' },
    ]
    const fromCol2: TranscriptSelection = {
      anchor: point(1, 0, 0),
      active: point(1, 0, 2),
      mode: 'char',
    }
    let moved = moveSelection(fromCol2, verticalLines, 'down')
    expect(moved.active).toEqual(point(1, 1, 2))
    moved = moveSelection(moved, verticalLines, 'down')
    expect(moved.active).toEqual(point(1, 1, 2)) // 最后一行下移不动
    moved = moveSelection(moved, verticalLines, 'up')
    expect(moved.active).toEqual(point(1, 0, 2))
    moved = moveSelection(moved, verticalLines, 'up')
    expect(moved.active).toEqual(point(1, 0, 2)) // 第一行上移不动

    const insideSurrogate: TranscriptSelection = {
      anchor: point(1, 0, 0),
      active: point(1, 0, 1),
      mode: 'char',
    }
    expect(moveSelection(insideSurrogate, verticalLines, 'down').active).toEqual(point(1, 1, 0))
  })

  test('lineStart / lineEnd / docStart / docEnd', () => {
    let selection: TranscriptSelection = {
      anchor: point(1, 0, 3),
      active: point(1, 2, 4),
      mode: 'char',
    }
    selection = moveSelection(selection, lines, 'lineStart')
    expect(selection.active).toEqual(point(1, 2, 0))
    selection = moveSelection(selection, lines, 'lineEnd')
    expect(selection.active).toEqual(point(1, 2, 11))
    selection = moveSelection(selection, lines, 'docStart')
    expect(selection.active).toEqual(point(1, 0, 0))
    selection = moveSelection(selection, lines, 'docEnd')
    expect(selection.active).toEqual(point(2, 0, 9))
    expect(selection.anchor).toEqual(point(1, 0, 3))
  })

  test('活动端越过 anchor 后不交换，anchor 保持不动', () => {
    const selection: TranscriptSelection = {
      anchor: point(1, 0, 2),
      active: point(1, 0, 1),
      mode: 'char',
    }
    const moved = moveSelection(selection, lines, 'left')
    expect(moved.anchor).toEqual(point(1, 0, 2))
    expect(moved.active).toEqual(point(1, 0, 0))
    expect(
      extractSelection(lines, moved),
    ).toBe('he')
  })

  test('lines 为空 / 活动行缺失时夹界且不抛错', () => {
    const selection: TranscriptSelection = {
      anchor: point(1, 0, 1),
      active: point(1, 0, 2),
      mode: 'char',
    }
    expect(moveSelection(selection, [], 'right')).toEqual(selection)
    const missing: TranscriptSelection = {
      anchor: point(1, 0, 1),
      active: point(1, 99, 3),
      mode: 'char',
    }
    const moved = moveSelection(missing, lines, 'left')
    expect(moved.active).toEqual(point(1, 2, 2)) // 夹到最近行 line 2 后左移一格
    expect(moved.anchor).toEqual(point(1, 0, 1))
  })
})

describe('selectionSpansForLine', () => {
  const line0 = lines[0]!
  const line1 = lines[1]!
  const line2 = lines[2]!
  const entry2Line0 = lines[3]!

  test('同行字符/词选区返回半开区间，反向端点与越界列正确处理', () => {
    expect(
      selectionSpansForLine(
        { anchor: point(1, 0, 2), active: point(1, 0, 5), mode: 'char' },
        line0,
      ),
    ).toEqual([{ start: 2, end: 5 }])
    expect(
      selectionSpansForLine(
        { anchor: point(1, 0, 5), active: point(1, 0, 2), mode: 'word' },
        line0,
      ),
    ).toEqual([{ start: 2, end: 5 }])
    expect(
      selectionSpansForLine(
        { anchor: point(1, 0, -4), active: point(1, 0, 99), mode: 'char' },
        line0,
      ),
    ).toEqual([{ start: 0, end: 11 }])
    expect(
      selectionSpansForLine(
        { anchor: point(1, 0, 3), active: point(1, 0, 3), mode: 'char' },
        line0,
      ),
    ).toEqual([])
  })

  test('跨行字符选区：首行取尾段、中间整行、末行取头段，空行无区间', () => {
    const selection: TranscriptSelection = {
      anchor: point(1, 0, 6),
      active: point(1, 2, 6),
      mode: 'char',
    }
    expect(selectionSpansForLine(selection, line0)).toEqual([{ start: 6, end: 11 }])
    expect(selectionSpansForLine(selection, line1)).toEqual([])
    expect(selectionSpansForLine(selection, line2)).toEqual([{ start: 0, end: 6 }])
    expect(selectionSpansForLine(selection, entry2Line0)).toEqual([])
  })

  test('选区结束在下一行 col=0：上一行有区间，下一行无', () => {
    const selection: TranscriptSelection = {
      anchor: point(1, 0, 3),
      active: point(1, 1, 0),
      mode: 'char',
    }
    expect(selectionSpansForLine(selection, line0)).toEqual([{ start: 3, end: 11 }])
    expect(selectionSpansForLine(selection, line1)).toEqual([])
  })

  test('line 模式覆盖范围内每一行的整个文本', () => {
    const selection: TranscriptSelection = {
      anchor: point(1, 0, 0),
      active: point(2, 0, 0),
      mode: 'line',
    }
    expect(selectionSpansForLine(selection, line0)).toEqual([{ start: 0, end: 11 }])
    expect(selectionSpansForLine(selection, line1)).toEqual([])
    expect(selectionSpansForLine(selection, line2)).toEqual([{ start: 0, end: 11 }])
    expect(selectionSpansForLine(selection, entry2Line0)).toEqual([{ start: 0, end: 9 }])
  })

  test('未选中行 / 空选区 / null 返回空数组', () => {
    const selection: TranscriptSelection = {
      anchor: point(2, 0, 0),
      active: point(2, 0, 4),
      mode: 'char',
    }
    expect(selectionSpansForLine(selection, line0)).toEqual([])
    expect(selectionSpansForLine(null, line0)).toEqual([])
    expect(selectionSpansForLine(undefined, line0)).toEqual([])
    expect(
      selectionSpansForLine(
        { anchor: point(1, 0, 5), active: point(1, 0, 5), mode: 'line' },
        line0,
      ),
    ).toEqual([])
  })
})
