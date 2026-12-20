/**
 * 转录区键盘选区与 Vim 复制模式（纯函数，配合 `transcript-selection.ts`）。
 *
 * - Shift+方向键 / Home / End：扩展活动端（不交换 anchor/active），交给 `moveSelection`；
 * - Vim 复制模式：h/j/k/l 移动、w/b/e 按词、0/^/$ 行首行尾、gg/G 文档头尾、v 切
 *   字符/整行模式、y 复制退出、Esc 退出。坐标与选区模型同源（entryId + line + UTF-16 col）。
 *
 * App 只负责把视口的 `SelectableLine[]` 与当前选区交给这里，再从返回动作执行复制/退出。
 *
 * @module dsc-tui/app/transcript-vim
 */
import {
  moveSelection,
  selectionEmpty,
  selectionForDrag,
  type SelectableLine,
  type SelectionDirection,
  type SelectionMode,
  type SelectionPoint,
  type TranscriptSelection,
} from './transcript-selection.js'

export interface CopyModeState {
  active: boolean
  mode: 'char' | 'line'
  /** 当前选区；进入已有选区时保留原 anchor。 */
  selection: TranscriptSelection | null
  /** 数字前缀（Vim count），0 = 没有。 */
  count: number
  /** 最近一次提示（给页脚/notice 用）。 */
  message: string
}

/** 进入复制模式：有选区沿用，没有则把光标放在第一处可见行末尾。 */
export function startCopyMode(
  lines: readonly SelectableLine[],
  current: TranscriptSelection | null = null,
  point?: SelectionPoint,
): CopyModeState {
  if (current !== null && !selectionEmpty(current)) {
    return {
      active: true,
      mode: current.mode === 'line' ? 'line' : 'char',
      selection: current,
      count: 0,
      message: '复制模式：h/j/k/l 移动 · v 整行 · y 复制 · Esc 退出',
    }
  }
  const first = lines[0]
  const fallback: SelectionPoint =
    point ?? (first === undefined ? { entryId: -1, line: 0, col: 0 } : { entryId: first.entryId, line: first.line, col: first.text.length })
  const selection = selectionForDrag(fallback, fallback, 'char')
  return {
    active: true,
    mode: 'char',
    selection,
    count: 0,
    message: '复制模式：h/j/k/l 移动 · v 整行 · y 复制 · Esc 退出',
  }
}

/** Shift+方向键 / Home / End 映射成扩展方向；不匹配返回 null。 */
export function shiftSelectionDirection(
  input: string,
  key: {
    shift?: boolean
    leftArrow?: boolean
    rightArrow?: boolean
    upArrow?: boolean
    downArrow?: boolean
    home?: boolean
    end?: boolean
    ctrl?: boolean
  },
): SelectionDirection | null {
  if (key.shift !== true) return null
  if (key.leftArrow === true) return 'left'
  if (key.rightArrow === true) return 'right'
  if (key.upArrow === true) return 'up'
  if (key.downArrow === true) return 'down'
  if (key.home === true) return key.ctrl === true ? 'docStart' : 'lineStart'
  if (key.end === true) return key.ctrl === true ? 'docEnd' : 'lineEnd'
  return null
}

function isWordChar(char: string): boolean {
  return /[\p{L}\p{N}\p{M}_]/u.test(char)
}

function isSpaceChar(char: string): boolean {
  return /^\s$/u.test(char)
}

function codePointCols(text: string): Array<{ start: number; end: number; char: string }> {
  const out: Array<{ start: number; end: number; char: string }> = []
  let offset = 0
  for (const char of text) {
    out.push({ start: offset, end: offset + char.length, char })
    offset += char.length
  }
  return out
}

/** 从某点按词移动（w = 下一个词首，b = 上一个词首，e = 当前/下一个词尾）。 */
export function movePointByWord(
  lines: readonly SelectableLine[],
  point: SelectionPoint,
  direction: 'w' | 'b' | 'e',
): SelectionPoint {
  if (lines.length === 0) return point
  let index = lines.findIndex((line) => line.entryId === point.entryId && line.line === point.line)
  if (index < 0) index = 0
  const line = lines[index]
  if (line === undefined) return point
  const units = codePointCols(line.text)
  const unitAt = (col: number): number => {
    const at = units.findIndex((unit) => col >= unit.start && col < unit.end)
    return at < 0 ? units.length : at
  }
  if (direction === 'w') {
    let at = unitAt(point.col)
    // 跳过当前词剩余部分，再跳过空白；行尾则去下一行第一个非空
    while (at < units.length && !isSpaceChar(units[at]!.char)) at += 1
    while (at < units.length && isSpaceChar(units[at]!.char)) at += 1
    if (at < units.length) return { entryId: line.entryId, line: line.line, col: units[at]!.start }
    for (let next = index + 1; next < lines.length; next += 1) {
      const target = lines[next]!
      const targetUnits = codePointCols(target.text)
      const firstNonSpace = targetUnits.find((unit) => !isSpaceChar(unit.char))
      if (firstNonSpace !== undefined) {
        return { entryId: target.entryId, line: target.line, col: firstNonSpace.start }
      }
    }
    const last = lines[lines.length - 1]!
    return { entryId: last.entryId, line: last.line, col: last.text.length }
  }
  if (direction === 'e') {
    let at = unitAt(point.col)
    if (at < units.length) at += 1
    while (at < units.length && isSpaceChar(units[at]!.char)) at += 1
    // 停在词尾（下一个空白前）
    while (at < units.length && !isSpaceChar(units[at]!.char) && !isWordChar(units[at]!.char)) at += 1
    let last = Math.max(0, at - 1)
    if (at < units.length) {
      while (last + 1 < units.length && isWordChar(units[last]!.char) && isWordChar(units[last + 1]!.char)) {
        last += 1
      }
      return { entryId: line.entryId, line: line.line, col: units[last]!.end }
    }
    // 行尾：退到最后一个非空白
    let back = units.length - 1
    while (back >= 0 && isSpaceChar(units[back]!.char)) back -= 1
    if (back >= 0) return { entryId: line.entryId, line: line.line, col: units[back]!.end }
    return { entryId: line.entryId, line: line.line, col: line.text.length }
  }
  // b：向前找词首
  let at = unitAt(point.col)
  if (at > units.length) at = units.length
  if (at > 0) at -= 1
  while (at >= 0 && isSpaceChar(units[at]!.char)) at -= 1
  if (at >= 0) {
    while (at > 0 && isWordChar(units[at - 1]!.char) && isWordChar(units[at]!.char)) at -= 1
    return { entryId: line.entryId, line: line.line, col: units[at]!.start }
  }
  for (let previous = index - 1; previous >= 0; previous -= 1) {
    const target = lines[previous]!
    const targetUnits = codePointCols(target.text)
    let back = targetUnits.length - 1
    while (back >= 0 && isSpaceChar(targetUnits[back]!.char)) back -= 1
    if (back >= 0) {
      while (back > 0 && isWordChar(targetUnits[back - 1]!.char) && isWordChar(targetUnits[back]!.char)) back -= 1
      return { entryId: target.entryId, line: target.line, col: targetUnits[back]!.start }
    }
  }
  const first = lines[0]!
  return { entryId: first.entryId, line: first.line, col: 0 }
}

function clampPoint(lines: readonly SelectableLine[], point: SelectionPoint): SelectionPoint {
  const index = lines.findIndex((line) => line.entryId === point.entryId && line.line === point.line)
  if (index < 0) return point
  const line = lines[index]!
  const col = Math.max(0, Math.min(line.text.length, point.col))
  return { entryId: line.entryId, line: line.line, col }
}

export interface CopyModeKey {
  input: string
  leftArrow?: boolean
  rightArrow?: boolean
  upArrow?: boolean
  downArrow?: boolean
  home?: boolean
  end?: boolean
  escape?: boolean
  ctrl?: boolean
}

export interface CopyModeOutcome {
  state: CopyModeState
  /** 'copy' = 调用方复制 `state.selection` 并退出；'exit' = 退出；'none' = 继续。 */
  action: 'copy' | 'exit' | 'none'
}

/** 处理复制模式里的一次按键；非复制模式原样返回。 */
export function reduceCopyMode(
  state: CopyModeState,
  key: CopyModeKey,
  lines: readonly SelectableLine[],
): CopyModeOutcome {
  if (!state.active) return { state, action: 'none' }
  const input = key.input
  if (key.escape === true || (key.ctrl === true && input === '[')) {
    return { state: { ...state, active: false, message: '' }, action: 'exit' }
  }
  const move = (direction: SelectionDirection): CopyModeOutcome => {
    const current =
      state.selection === null
        ? selectionForDrag(
            lines[0] === undefined ? { entryId: -1, line: 0, col: 0 } : { entryId: lines[0].entryId, line: lines[0].line, col: 0 },
            lines[0] === undefined ? { entryId: -1, line: 0, col: 0 } : { entryId: lines[0].entryId, line: lines[0].line, col: 0 },
            state.mode,
          )
        : state.selection
    let selection = moveSelection({ ...current, mode: state.mode }, lines, direction)
    if (state.count > 1) {
      for (let step = 1; step < state.count; step += 1) {
        selection = moveSelection(selection, lines, direction)
      }
    }
    return { state: { ...state, selection, count: 0 }, action: 'none' }
  }
  if (/^[1-9]$/.test(input)) {
    return { state: { ...state, count: state.count * 10 + Number(input) }, action: 'none' }
  }
  if (input === '0' && state.count === 0) return move('lineStart')
  if (input === 'h' || key.leftArrow === true) return move('left')
  if (input === 'l' || key.rightArrow === true) return move('right')
  if (input === 'j' || key.downArrow === true) return move('down')
  if (input === 'k' || key.upArrow === true) return move('up')
  if (input === '$' || key.end === true) return move('lineEnd')
  if (input === '^') {
    const current = state.selection?.active
    const line = lines.find((item) => current !== undefined && item.entryId === current.entryId && item.line === current.line)
    const target = line === undefined ? 0 : line.text.search(/\S/u)
    if (line === undefined) return { state, action: 'none' }
    const col = target < 0 ? 0 : target
    const base = state.selection
    const nextSelection =
      base === null
        ? selectionForDrag({ entryId: line.entryId, line: line.line, col }, { entryId: line.entryId, line: line.line, col }, state.mode)
        : { ...base, mode: state.mode, active: { entryId: line.entryId, line: line.line, col } }
    return { state: { ...state, selection: nextSelection, count: 0 }, action: 'none' }
  }
  if (input === 'G') {
    const last = lines[lines.length - 1]
    if (last === undefined) return { state, action: 'none' }
    const base = state.selection
    const nextSelection =
      base === null
        ? selectionForDrag({ entryId: last.entryId, line: last.line, col: 0 }, { entryId: last.entryId, line: last.line, col: 0 }, state.mode)
        : { ...base, mode: state.mode, active: { entryId: last.entryId, line: last.line, col: 0 } }
    return { state: { ...state, selection: nextSelection, count: 0 }, action: 'none' }
  }
  if (input === 'w' || input === 'b' || input === 'e') {
    const base =
      state.selection ??
      selectionForDrag(
        lines[0] === undefined ? { entryId: -1, line: 0, col: 0 } : { entryId: lines[0].entryId, line: lines[0].line, col: 0 },
        lines[0] === undefined ? { entryId: -1, line: 0, col: 0 } : { entryId: lines[0].entryId, line: lines[0].line, col: 0 },
        state.mode,
      )
    let active = base.active
    const steps = state.count === 0 ? 1 : state.count
    for (let step = 0; step < steps; step += 1) active = movePointByWord(lines, active, input)
    active = clampPoint(lines, active)
    return { state: { ...state, selection: { ...base, mode: state.mode, active }, count: 0 }, action: 'none' }
  }
  if (input === 'v') {
    const nextMode: SelectionMode = state.mode === 'line' ? 'char' : 'line'
    return {
      state: {
        ...state,
        mode: nextMode,
        selection: state.selection === null ? null : { ...state.selection, mode: nextMode },
        count: 0,
        message: nextMode === 'line' ? '复制模式：整行' : '复制模式：字符',
      },
      action: 'none',
    }
  }
  if (input === 'y') {
    return { state: { ...state, active: false, count: 0, message: '' }, action: 'copy' }
  }
  return { state: { ...state, count: 0 }, action: 'none' }
}
