/**
 * 转录选区纯模型。
 *
 * 坐标约定（明确写死，避免渲染/复制两套口径）：
 * - `line` 是条目内 0 基行号，`entryId` 是条目标识；
 * - `col` 是 **UTF-16 code unit 偏移**（与 JS `string.slice` / `text.length` 一致，取值
 *   0..`text.length`），表示字符边界：选区区间为半开区间 `[start, end)`；
 * - 移动光标（Shift+方向键）与双击选词以 Unicode code point 为步长，不会把代理对拆开；
 * - 跨条目的顺序以传给 `normalizeSelection` / `extractSelection` 的 `lines` 数组输入
 *   顺序为准；`selectionSpansForLine` 不接收 `lines`，按 `(entryId, line)` 升序判定行区间
 *   （转录行通常满足该顺序）。
 *
 * 选区语义：
 * - `char` / `word`：从 anchor/active 之间的半开区间取文本，跨行用 `\n` 连接；
 * - `line`：包含首尾两整行，跨行用 `\n` 连接；
 * - `selectionEmpty` 以 anchor 与 active 是否为同一坐标判定；空选区不复制、不反显。
 *
 * @module dsc-tui/app/transcript-selection
 */

export interface SelectableLine {
  entryId: number
  line: number
  text: string
  /** 该逻辑行在条目源文本中的起始偏移（可选，供上层映射回源文本）。 */
  sourceStart?: number
}

export interface SelectionPoint {
  entryId: number
  line: number
  /** 0 基 UTF-16 code unit 偏移，范围 0..line.text.length。 */
  col: number
}

export type SelectionMode = 'char' | 'word' | 'line'

export interface TranscriptSelection {
  anchor: SelectionPoint
  active: SelectionPoint
  mode: SelectionMode
}

/** 一行内被选中的区间（UTF-16 偏移，半开）。 */
export interface SelectionSpan {
  start: number
  end: number
}

export type SelectionDirection =
  | 'left'
  | 'right'
  | 'up'
  | 'down'
  | 'lineStart'
  | 'lineEnd'
  | 'docStart'
  | 'docEnd'

const SPACE_CHAR = /^\s$/u
const WORD_CHAR = /^[\p{L}\p{N}\p{M}_]$/u

type CharClass = 'space' | 'word' | 'punct'

function charClass(char: string): CharClass {
  if (SPACE_CHAR.test(char)) return 'space'
  if (WORD_CHAR.test(char)) return 'word'
  return 'punct'
}

function sameLineKey(
  left: { entryId: number; line: number },
  right: { entryId: number; line: number },
): boolean {
  return left.entryId === right.entryId && left.line === right.line
}

function samePoint(left: SelectionPoint, right: SelectionPoint): boolean {
  return sameLineKey(left, right) && left.col === right.col
}

function clampCol(col: number, length: number): number {
  if (!Number.isFinite(col)) return 0
  const value = Math.trunc(col)
  if (value < 0) return 0
  if (value > length) return length
  return value
}

function clonePoint(point: SelectionPoint): SelectionPoint {
  return { entryId: point.entryId, line: point.line, col: point.col }
}

function makePoint(line: SelectableLine, col: number): SelectionPoint {
  return { entryId: line.entryId, line: line.line, col }
}

/** 找目标坐标对应的行索引：精确匹配 → 同条目最近行 → 最近条目首行。 */
function resolveLineIndex(lines: readonly SelectableLine[], point: SelectionPoint): number {
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (line !== undefined && sameLineKey(line, point)) return index
  }
  let bestIndex = -1
  let bestDistance = Number.POSITIVE_INFINITY
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (line === undefined || line.entryId !== point.entryId) continue
    const distance = Math.abs(line.line - point.line)
    if (distance < bestDistance) {
      bestDistance = distance
      bestIndex = index
    }
  }
  if (bestIndex >= 0) return bestIndex
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (line === undefined) continue
    const distance = Math.abs(line.entryId - point.entryId)
    if (distance < bestDistance) {
      bestDistance = distance
      bestIndex = index
    }
  }
  return bestIndex >= 0 ? bestIndex : 0
}

function clampPointToLines(
  lines: readonly SelectableLine[],
  point: SelectionPoint,
): { index: number; point: SelectionPoint } {
  const index = resolveLineIndex(lines, point)
  const line = lines[index]
  if (line === undefined) return { index: -1, point: clonePoint(point) }
  return {
    index,
    point: makePoint(line, clampCol(point.col, line.text.length)),
  }
}

function compareLineKeys(
  left: { entryId: number; line: number },
  right: { entryId: number; line: number },
): number {
  if (left.entryId !== right.entryId) return left.entryId - right.entryId
  return left.line - right.line
}

function comparePoints(left: SelectionPoint, right: SelectionPoint): number {
  const lineOrder = compareLineKeys(left, right)
  if (lineOrder !== 0) return lineOrder
  return left.col - right.col
}

function codePointUnits(text: string): Array<{ start: number; end: number; char: string }> {
  const units: Array<{ start: number; end: number; char: string }> = []
  let offset = 0
  for (const char of text) {
    const end = offset + char.length
    units.push({ start: offset, end, char })
    offset = end
  }
  return units
}

function previousCodePointCol(text: string, col: number): number {
  const current = clampCol(col, text.length)
  if (current === 0) return 0
  const low = text.charCodeAt(current - 1)
  if (current >= 2 && low >= 0xdc00 && low <= 0xdfff) {
    const high = text.charCodeAt(current - 2)
    if (high >= 0xd800 && high <= 0xdbff) return current - 2
  }
  return current - 1
}

function nextCodePointCol(text: string, col: number): number {
  const current = clampCol(col, text.length)
  if (current >= text.length) return text.length
  const high = text.charCodeAt(current)
  if (current + 1 < text.length && high >= 0xd800 && high <= 0xdbff) {
    const low = text.charCodeAt(current + 1)
    if (low >= 0xdc00 && low <= 0xdfff) return current + 2
  }
  return current + 1
}

function clampToCodePointBoundary(text: string, col: number): number {
  const current = clampCol(col, text.length)
  if (current > 0 && current < text.length) {
    const previous = text.charCodeAt(current - 1)
    const next = text.charCodeAt(current)
    if (previous >= 0xd800 && previous <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
      return current - 1
    }
  }
  return current
}

/** 选区是否为空（anchor 与 active 坐标完全一致，或未定义）。 */
export function selectionEmpty(selection: TranscriptSelection | null | undefined): boolean {
  if (selection === null || selection === undefined) return true
  return samePoint(selection.anchor, selection.active)
}

/**
 * 规范化选区：把两端夹到 `lines` 中存在的行/合法列，并按输入行顺序保证 `anchor <= active`。
 *
 * 不修改入参，返回新对象；`mode` 保留。
 */
export function normalizeSelection(
  lines: readonly SelectableLine[],
  selection: TranscriptSelection,
): TranscriptSelection {
  if (lines.length === 0) {
    return {
      anchor: {
        ...selection.anchor,
        col: clampCol(selection.anchor.col, Number.MAX_SAFE_INTEGER),
      },
      active: {
        ...selection.active,
        col: clampCol(selection.active.col, Number.MAX_SAFE_INTEGER),
      },
      mode: selection.mode,
    }
  }
  const anchorResolved = clampPointToLines(lines, selection.anchor)
  const activeResolved = clampPointToLines(lines, selection.active)
  let anchor = anchorResolved.point
  let active = activeResolved.point
  if (
    anchorResolved.index > activeResolved.index ||
    (anchorResolved.index === activeResolved.index && anchor.col > active.col)
  ) {
    const swapped = anchor
    anchor = active
    active = swapped
  }
  return { anchor, active, mode: selection.mode }
}

/**
 * 提取选区文本。
 *
 * 跨行用 `\n` 连接；空行保留为空串；`line` 模式包含首尾整行。
 */
export function extractSelection(
  lines: readonly SelectableLine[],
  selection: TranscriptSelection,
): string {
  if (lines.length === 0 || selectionEmpty(selection)) return ''
  const normalized = normalizeSelection(lines, selection)
  const startIndex = resolveLineIndex(lines, normalized.anchor)
  const endIndex = resolveLineIndex(lines, normalized.active)
  const startLine = lines[startIndex]
  const endLine = lines[endIndex]
  if (startLine === undefined || endLine === undefined) return ''

  if (normalized.mode === 'line') {
    const parts: string[] = []
    for (let index = startIndex; index <= endIndex; index += 1) {
      parts.push(lines[index]?.text ?? '')
    }
    return parts.join('\n')
  }

  const startCol = clampCol(normalized.anchor.col, startLine.text.length)
  const endCol = clampCol(normalized.active.col, endLine.text.length)
  if (startIndex === endIndex) {
    return startLine.text.slice(startCol, endCol)
  }
  const parts: string[] = [startLine.text.slice(startCol)]
  for (let index = startIndex + 1; index < endIndex; index += 1) {
    parts.push(lines[index]?.text ?? '')
  }
  parts.push(endLine.text.slice(0, endCol))
  return parts.join('\n')
}

/**
 * 双击选词：按字符类别（空白 / 字母数字下划线及 CJK / 标点符号）扩展连续同类字符。
 *
 * CJK 文字属于 word 类、CJK 标点属于 punct 类，因此中文与标点边界会被切开；
 * 代理对（emoji 等）作为一个整体选中。找不到对应行返回 `null`。
 */
export function selectionForDoubleClick(
  lines: readonly SelectableLine[],
  point: SelectionPoint,
): TranscriptSelection | null {
  const line = lines.find((candidate) => sameLineKey(candidate, point))
  if (line === undefined) return null
  const units = codePointUnits(line.text)
  if (units.length === 0) {
    return { anchor: makePoint(line, 0), active: makePoint(line, 0), mode: 'word' }
  }
  const col = clampCol(point.col, line.text.length)
  let unitIndex = units.findIndex((unit) => col >= unit.start && col < unit.end)
  if (unitIndex < 0) unitIndex = units.length - 1
  const clicked = units[unitIndex]
  if (clicked === undefined) return null
  const kind = charClass(clicked.char)

  let first = unitIndex
  while (first > 0) {
    const previous = units[first - 1]
    if (previous === undefined || charClass(previous.char) !== kind) break
    first -= 1
  }
  let last = unitIndex
  while (last < units.length - 1) {
    const next = units[last + 1]
    if (next === undefined || charClass(next.char) !== kind) break
    last += 1
  }
  const firstUnit = units[first]
  const lastUnit = units[last]
  if (firstUnit === undefined || lastUnit === undefined) return null
  return {
    anchor: makePoint(line, firstUnit.start),
    active: makePoint(line, lastUnit.end),
    mode: 'word',
  }
}

/** 三击选中整行（`line` 模式，覆盖该行全部字符）。找不到对应行返回 `null`。 */
export function selectionForTripleClick(
  lines: readonly SelectableLine[],
  point: SelectionPoint,
): TranscriptSelection | null {
  const line = lines.find((candidate) => sameLineKey(candidate, point))
  if (line === undefined) return null
  return {
    anchor: makePoint(line, 0),
    active: makePoint(line, line.text.length),
    mode: 'line',
  }
}

/** 拖拽构造选区；不夹界/不排序，交给 `normalizeSelection` 处理。 */
export function selectionForDrag(
  anchor: SelectionPoint,
  active: SelectionPoint,
  mode: SelectionMode = 'char',
): TranscriptSelection {
  return { anchor: clonePoint(anchor), active: clonePoint(active), mode }
}

/**
 * Shift+方向键移动选区活动端（anchor 不动，active 按方向移动并夹界）。
 *
 * - 左右按 Unicode code point 移动，行首/行尾可跨到相邻行；
 * - 上下在输入行序列中移动，列号夹到目标行长度并对齐 code point 边界；
 * - 不交换 anchor/active：越过 anchor 后继续反向移动仍沿原活动端扩展。
 */
export function moveSelection(
  selection: TranscriptSelection,
  lines: readonly SelectableLine[],
  direction: SelectionDirection,
): TranscriptSelection {
  if (lines.length === 0) {
    return {
      anchor: clonePoint(selection.anchor),
      active: clonePoint(selection.active),
      mode: selection.mode,
    }
  }
  const anchorResolved = clampPointToLines(lines, selection.anchor)
  const activeResolved = clampPointToLines(lines, selection.active)
  const anchor = anchorResolved.point
  let active = activeResolved.point
  const activeIndex = activeResolved.index
  const line = lines[activeIndex]
  if (line === undefined) {
    return { anchor, active, mode: selection.mode }
  }

  switch (direction) {
    case 'left': {
      if (active.col > 0) {
        active = { ...active, col: previousCodePointCol(line.text, active.col) }
      } else if (activeIndex > 0) {
        const previousLine = lines[activeIndex - 1]
        if (previousLine !== undefined) {
          active = makePoint(previousLine, previousLine.text.length)
        }
      }
      break
    }
    case 'right': {
      if (active.col < line.text.length) {
        active = { ...active, col: nextCodePointCol(line.text, active.col) }
      } else if (activeIndex < lines.length - 1) {
        const nextLine = lines[activeIndex + 1]
        if (nextLine !== undefined) active = makePoint(nextLine, 0)
      }
      break
    }
    case 'up': {
      if (activeIndex > 0) {
        const targetLine = lines[activeIndex - 1]
        if (targetLine !== undefined) {
          active = makePoint(targetLine, clampToCodePointBoundary(targetLine.text, active.col))
        }
      }
      break
    }
    case 'down': {
      if (activeIndex < lines.length - 1) {
        const targetLine = lines[activeIndex + 1]
        if (targetLine !== undefined) {
          active = makePoint(targetLine, clampToCodePointBoundary(targetLine.text, active.col))
        }
      }
      break
    }
    case 'lineStart': {
      active = { ...active, col: 0 }
      break
    }
    case 'lineEnd': {
      active = { ...active, col: line.text.length }
      break
    }
    case 'docStart': {
      const firstLine = lines[0]
      if (firstLine !== undefined) active = makePoint(firstLine, 0)
      break
    }
    case 'docEnd': {
      const lastLine = lines[lines.length - 1]
      if (lastLine !== undefined) active = makePoint(lastLine, lastLine.text.length)
      break
    }
    default:
      break
  }
  return { anchor, active, mode: selection.mode }
}

/**
 * 求某一行上被选中的字符区间（用于渲染反显）。
 *
 * 半开区间 `[start, end)`，UTF-16 偏移；无选中返回空数组。
 */
export function selectionSpansForLine(
  selection: TranscriptSelection | null | undefined,
  line: SelectableLine,
): SelectionSpan[] {
  if (selection === null || selection === undefined) return []
  if (selectionEmpty(selection)) return []
  const forward = comparePoints(selection.anchor, selection.active) <= 0
  const start = forward ? selection.anchor : selection.active
  const end = forward ? selection.active : selection.anchor
  const length = line.text.length

  if (selection.mode === 'line') {
    if (compareLineKeys(line, start) < 0 || compareLineKeys(line, end) > 0) return []
    if (length === 0) return []
    return [{ start: 0, end: length }]
  }

  if (length === 0) return []
  const fromStartLine = compareLineKeys(line, start) === 0
  const onEndLine = compareLineKeys(line, end) === 0
  if (fromStartLine && onEndLine) {
    const startCol = clampCol(start.col, length)
    const endCol = clampCol(end.col, length)
    const from = Math.min(startCol, endCol)
    const to = Math.max(startCol, endCol)
    if (to <= from) return []
    return [{ start: from, end: to }]
  }
  if (compareLineKeys(line, start) < 0 || compareLineKeys(line, end) > 0) return []
  if (fromStartLine) {
    const from = clampCol(start.col, length)
    if (length <= from) return []
    return [{ start: from, end: length }]
  }
  if (onEndLine) {
    const to = clampCol(end.col, length)
    if (to <= 0) return []
    return [{ start: 0, end: to }]
  }
  return [{ start: 0, end: length }]
}
