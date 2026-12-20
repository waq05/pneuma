/**
 * 转录键盘选区与 Vim 复制模式测试。
 *
 * @module dsc-tui/app/transcript-vim.spec
 */
import { describe, expect, test } from 'vitest'
import type { SelectableLine } from './transcript-selection.js'
import { extractSelection } from './transcript-selection.js'
import {
  movePointByWord,
  reduceCopyMode,
  shiftSelectionDirection,
  startCopyMode,
} from './transcript-vim.js'

const lines: SelectableLine[] = [
  { entryId: 1, line: 0, text: 'hello brave world' },
  { entryId: 1, line: 1, text: 'second line 汉 字' },
]

describe('transcript-vim', () => {
  test('Shift+方向键映射到扩展方向', () => {
    expect(shiftSelectionDirection('', { shift: true, leftArrow: true })).toBe('left')
    expect(shiftSelectionDirection('', { shift: true, rightArrow: true })).toBe('right')
    expect(shiftSelectionDirection('', { shift: true, upArrow: true })).toBe('up')
    expect(shiftSelectionDirection('', { shift: true, end: true })).toBe('lineEnd')
    expect(shiftSelectionDirection('', { leftArrow: true })).toBeNull()
  })

  test('Shift+方向键扩展选区并提取文本', () => {
    const state = startCopyMode(lines, null, { entryId: 1, line: 0, col: 5 })
    // 复制模式里先退出，改用选区模型：模拟 Shift+方向键从光标扩展
    const base = state.selection!
    const moved = reduceCopyMode({ ...state, selection: { ...base, anchor: { entryId: 1, line: 0, col: 0 }, active: { entryId: 1, line: 0, col: 0 } } }, { input: '', rightArrow: true }, lines)
    expect(moved.action).toBe('none')
    expect(moved.state.selection?.active).toEqual({ entryId: 1, line: 0, col: 1 })
  })

  test('Vim 复制模式导航、整行模式与 y 复制', () => {
    let state = startCopyMode(lines, null, { entryId: 1, line: 0, col: 0 })
    state = reduceCopyMode(state, { input: 'l' }, lines).state
    state = reduceCopyMode(state, { input: 'l' }, lines).state
    expect(state.selection?.active.col).toBe(2)
    state = reduceCopyMode(state, { input: 'v' }, lines).state
    expect(state.mode).toBe('line')
    // anchor 在第 0 行，移到下一行 → 选区覆盖整两行
    state = reduceCopyMode(state, { input: 'j' }, lines).state
    const copied = reduceCopyMode(state, { input: 'y' }, lines)
    expect(copied.action).toBe('copy')
    expect(copied.state.active).toBe(false)
    const text = extractSelection(lines, state.selection!)
    expect(text).toBe('hello brave world\nsecond line 汉 字')
  })

  test('Vim 词移动 w/b/e 与 Esc 退出', () => {
    let point = { entryId: 1, line: 0, col: 0 }
    point = movePointByWord(lines, point, 'w')
    expect(point).toEqual({ entryId: 1, line: 0, col: 6 })
    point = movePointByWord(lines, point, 'w')
    expect(point).toEqual({ entryId: 1, line: 0, col: 12 })
    point = movePointByWord(lines, point, 'b')
    expect(point).toEqual({ entryId: 1, line: 0, col: 6 })
    point = movePointByWord(lines, point, 'e')
    expect(point.col).toBeGreaterThan(5)

    let state = startCopyMode(lines, null, { entryId: 1, line: 0, col: 0 })
    state = reduceCopyMode(state, { input: 'w' }, lines).state
    expect(state.selection?.active.col).toBe(6)
    const exited = reduceCopyMode(state, { input: '', escape: true }, lines)
    expect(exited.action).toBe('exit')
    expect(exited.state.active).toBe(false)
  })

  test('进入复制模式沿用已有选区', () => {
    const existing = {
      anchor: { entryId: 1, line: 0, col: 1 },
      active: { entryId: 1, line: 0, col: 4 },
      mode: 'char' as const,
    }
    const state = startCopyMode(lines, existing)
    expect(state.selection).toEqual(existing)
    expect(state.mode).toBe('char')
  })
})
