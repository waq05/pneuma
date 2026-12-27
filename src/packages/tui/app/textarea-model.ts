/**
 * 输入框纯文本模型（Composer 升级用，不碰 React / ink）。
 *
 * 下标口径：对外一律是 **UTF-16 code unit 下标**（`string.length` 的坐标系），与 React
 * 受控字符串直接对齐；移动与删除按**字素边界**走（优先 `Intl.Segmenter`，没有就退回
 * code point），因此 emoji、组合字符不会被劈成半个代理对。换行折行用 `displayWidth`
 * 算终端列宽（CJK/全角/emoji 记 2 列），与渲染同源。
 *
 * 历史栈与文本状态分开：`TextAreaState` 只装 `{ value, caret }`，撤销/重做由
 * `TextAreaHistory` + `recordEdit` / `undo` / `redo` 维护。连续输入（`type`）与连续
 * 删除（`delete`，同方向且相邻）合并为一步；粘贴、提交、其它编辑、光标移动 /
 * 选区 / 模式切换后另起一步；栈同时受 200 步与总字节上限约束。
 *
 * @module dsc-tui/app/textarea-model
 */
import { displayWidth } from './display-width.js'

/** 输入框文本状态：值 + UTF-16 caret 下标（0..value.length）。 */
export interface TextAreaState {
  readonly value: string
  /** UTF-16 下标（0..value.length），指向字素边界或任意字符串位置（操作时会吸附到边界）。 */
  readonly caret: number
}

/** 可视行：原文本里的 UTF-16 起止 offset（end 不含换行符）与该行文本。 */
export interface VisualLine {
  readonly start: number
  readonly end: number
  readonly text: string
}

/** caret 在可视行里的位置。 */
export interface CaretRowCol {
  /** 可视行号（0 基；按 width 折行，未给 width 时按逻辑行）。 */
  readonly row: number
  /** 行内字素序号（0 基）。 */
  readonly col: number
  /** 行内显示列宽（终端列，0 基；按 displayWidth 累加）。 */
  readonly displayCol: number
  /** 当前可视行在原文本里的 UTF-16 起止 offset（end 不含换行符）。 */
  readonly lineStart: number
  readonly lineEnd: number
  readonly lineText: string
}

/** 删除一段文本的结果；`killed` 可直接交给 `yank`。 */
export interface KillResult {
  readonly state: TextAreaState
  readonly killed: string
}

/** 撤销/重做结果。 */
export interface HistoryApplyResult {
  readonly state: TextAreaState
  readonly history: TextAreaHistory
}

export type EditKind = 'type' | 'paste' | 'delete' | 'submit' | 'other'

/** 撤销/重做快照栈（不可变风格；每次变更返回新对象）。 */
export interface TextAreaHistory {
  /** 撤销栈：每项是一次可撤销操作**之前**的状态（最旧在前，栈顶为最后一步）。 */
  readonly undo: readonly TextAreaState[]
  /** 重做栈：每项是被撤销操作**之后**的状态（最近在被撤销的那一步在后）。 */
  readonly redo: readonly TextAreaState[]
  /** 上一次记录的操作类型；用于合并连续输入/删除。 */
  readonly lastKind: EditKind | null
  /** 上一次记录的合并组（type / deleteBackward / deleteForward / kill…）；null = 不合并。 */
  readonly lastGroup?: string | null
  /** 上一次记录编辑结束后的状态；相邻性靠它判断（光标移动后 before 对不上即断开）。 */
  readonly lastAfter?: TextAreaState | null
}

/** 历史栈上限。 */
export const MAX_TEXT_AREA_HISTORY = 200
/** 历史栈快照总字节上限（按 UTF-16 字符串长度 × 2 估算；超了丢最旧，至少留最近一步）。 */
export const MAX_TEXT_AREA_HISTORY_BYTES = 2 * 1024 * 1024

export interface GraphemeRange {
  readonly index: number
  readonly segment: string
  readonly end: number
}

interface SegmenterLike {
  segment(input: string): Iterable<{ index: number; segment: string }>
}

type SegmenterCtor = new (
  locales?: string | string[],
  options?: { granularity: 'grapheme' },
) => SegmenterLike

let cachedSegmenter: SegmenterLike | null | undefined
let lastGraphemeValue: string | null = null
let lastGraphemeRanges: readonly GraphemeRange[] = []

/** 可能与其他码点合成同一个字素簇的字符（组合标记 / ZWJ / VS / keycap / 旗帜 / 肤色 / 标签）。 */
const SPECIAL_GRAPHEME_RE =
  /[\p{M}\u200c\u200d\ufe00-\ufe0f\u20e3\u3099\u309a\r\u{1f1e6}-\u{1f1ff}\u{1f3fb}-\u{1f3ff}\u{e0020}-\u{e007f}]/u
/** 局部邻域检查窗口：命中特殊字符就退回完整字素表（Segmenter），否则按码点边界 O(1) 走。 */
const LOCAL_SPECIAL_WINDOW = 6

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

function hasLocalSpecial(value: string, pos: number): boolean {
  const start = Math.max(0, pos - LOCAL_SPECIAL_WINDOW)
  const end = Math.min(value.length, pos + LOCAL_SPECIAL_WINDOW)
  return SPECIAL_GRAPHEME_RE.test(value.slice(start, end))
}

/** 取（缓存的）字素分段器；运行时没有 `Intl.Segmenter` 就返回 null，退回 code point。 */
function getSegmenter(): SegmenterLike | null {
  if (cachedSegmenter !== undefined) return cachedSegmenter
  const scope = Intl as unknown as { Segmenter?: SegmenterCtor }
  cachedSegmenter =
    typeof scope.Segmenter === 'function'
      ? new scope.Segmenter(undefined, { granularity: 'grapheme' })
      : null
  return cachedSegmenter
}

/**
 * 字素切分（单值缓存）。没有组合/emoji 特殊字符时按码点快速建表，避免整串 `Intl.Segmenter`；
 * 有特殊字符才走 Segmenter。返回的 `index/end` 都是 UTF-16 偏移。
 */
export function graphemeRanges(value: string): readonly GraphemeRange[] {
  if (value === lastGraphemeValue) return lastGraphemeRanges
  const ranges: GraphemeRange[] = []
  if (!SPECIAL_GRAPHEME_RE.test(value)) {
    let index = 0
    for (const char of value) {
      ranges.push({ index, segment: char, end: index + char.length })
      index += char.length
    }
  } else {
    const segmenter = getSegmenter()
    if (segmenter !== null) {
      for (const part of segmenter.segment(value)) {
        if (part.segment.length === 0) continue
        ranges.push({ index: part.index, segment: part.segment, end: part.index + part.segment.length })
      }
    } else {
      let index = 0
      for (const char of value) {
        ranges.push({ index, segment: char, end: index + char.length })
        index += char.length
      }
    }
  }
  lastGraphemeValue = value
  lastGraphemeRanges = ranges
  return ranges
}

/** 包含或紧随 `offset` 的字素在 `ranges` 里的下标（二分；无则 `ranges.length`）。 */
export function nextGraphemeIndex(ranges: readonly GraphemeRange[], offset: number): number {
  let low = 0
  let high = ranges.length - 1
  let answer = ranges.length
  while (low <= high) {
    const mid = (low + high) >> 1
    const range = ranges[mid]!
    if (range.end > offset) {
      answer = mid
      high = mid - 1
    } else {
      low = mid + 1
    }
  }
  return answer
}

/** 创建文本状态；不给 caret 时停在末尾（空串为 0）。 */
export function createTextAreaState(value = '', caret?: number): TextAreaState {
  const text = typeof value === 'string' ? value : String(value ?? '')
  return { value: text, caret: caret === undefined ? text.length : clampCaret(text, caret) }
}

/** 把 caret 夹到 [0, value.length]（UTF-16 下标；NaN 当 0）。 */
export function clampCaret(value: string, caret: number): number {
  if (Number.isNaN(caret)) return 0
  const rounded = Math.trunc(caret)
  if (rounded <= 0) return 0
  if (rounded >= value.length) return value.length
  return rounded
}

function simpleSnapBoundary(value: string, pos: number, bias: 'back' | 'forward'): number {
  if (bias === 'forward') {
    if (pos >= value.length) return value.length
    // 落在代理对中间（指向低代理）→ 吸到其后边界。
    if (isLowSurrogate(value.charCodeAt(pos)) && isHighSurrogate(value.charCodeAt(pos - 1))) {
      return pos + 1
    }
    return pos
  }
  if (pos >= value.length) return value.length
  // 落在代理对中间（指向低代理）→ 吸到其前边界（高代理起点）。
  if (isLowSurrogate(value.charCodeAt(pos)) && isHighSurrogate(value.charCodeAt(pos - 1))) {
    return pos - 1
  }
  return pos
}

/** 把位置吸附到字素边界：`back` 取其前/所在的边界，`forward` 取其后/所在的边界。 */
function snapBoundary(value: string, index: number, bias: 'back' | 'forward'): number {
  const pos = clampCaret(value, index)
  if (!hasLocalSpecial(value, pos)) return simpleSnapBoundary(value, pos, bias)
  const ranges = graphemeRanges(value)
  if (ranges.length === 0) return 0
  let low = 0
  let high = ranges.length - 1
  let found = ranges.length
  while (low <= high) {
    const mid = (low + high) >> 1
    if (ranges[mid]!.end >= pos) {
      found = mid
      high = mid - 1
    } else {
      low = mid + 1
    }
  }
  if (found >= ranges.length) return value.length
  const candidate = ranges[found]!
  if (bias === 'forward') {
    return pos <= candidate.index ? candidate.index : candidate.end
  }
  if (pos <= candidate.index) {
    return found === 0 ? 0 : ranges[found - 1]!.end
  }
  if (pos >= candidate.end) return candidate.end
  return candidate.index
}

function simplePrevGrapheme(value: string, pos: number): number {
  if (pos <= 0) return 0
  const prevCode = value.charCodeAt(pos - 1)
  if (isLowSurrogate(prevCode) && pos >= 2 && isHighSurrogate(value.charCodeAt(pos - 2))) {
    return pos - 2
  }
  // 光标在代理对中间（指向低代理）：回到高代理（该字素起点）。
  if (pos < value.length && isLowSurrogate(value.charCodeAt(pos)) && isHighSurrogate(prevCode)) {
    return pos - 1
  }
  return pos - 1
}

function simpleNextGrapheme(value: string, pos: number): number {
  if (pos >= value.length) return value.length
  const code = value.charCodeAt(pos)
  if (isLowSurrogate(code) && pos > 0 && isHighSurrogate(value.charCodeAt(pos - 1))) {
    return pos + 1
  }
  if (isHighSurrogate(code) && pos + 1 < value.length && isLowSurrogate(value.charCodeAt(pos + 1))) {
    return pos + 2
  }
  return pos + 1
}

/** 前一个字素的起点（UTF-16 下标）；已在开头返回 0。 */
export function prevGrapheme(value: string, index: number): number {
  const pos = clampCaret(value, index)
  if (pos <= 0) return 0
  if (!hasLocalSpecial(value, pos)) return simplePrevGrapheme(value, pos)
  const ranges = graphemeRanges(value)
  if (ranges.length === 0) return 0
  let low = 0
  let high = ranges.length - 1
  let target = 0
  while (low <= high) {
    const mid = (low + high) >> 1
    if (ranges[mid]!.index < pos) {
      target = ranges[mid]!.index
      low = mid + 1
    } else {
      high = mid - 1
    }
  }
  return target
}

/** 后一个字素的终点（UTF-16 下标）；已在末尾返回 value.length。 */
export function nextGrapheme(value: string, index: number): number {
  const pos = clampCaret(value, index)
  if (pos >= value.length) return value.length
  if (!hasLocalSpecial(value, pos)) return simpleNextGrapheme(value, pos)
  const ranges = graphemeRanges(value)
  if (ranges.length === 0) return value.length
  const at = nextGraphemeIndex(ranges, pos)
  return at < ranges.length ? ranges[at]!.end : value.length
}

/** 在 caret 处插入文本；返回的新 caret 落在插入文本之后。 */
export function insertText(state: TextAreaState, text: string): TextAreaState {
  const value = state.value
  if (text.length === 0) return { value, caret: clampCaret(value, state.caret) }
  const caret = snapBoundary(value, state.caret, 'forward')
  const nextValue = value.slice(0, caret) + text + value.slice(caret)
  return { value: nextValue, caret: caret + text.length }
}

/** 删除 caret 前面的一个字素（按字素边界，不拆代理对/组合序列）。 */
export function deleteBackward(state: TextAreaState): TextAreaState {
  const value = state.value
  const end = snapBoundary(value, state.caret, 'forward')
  const start = prevGrapheme(value, end)
  if (start >= end) return { value, caret: clampCaret(value, state.caret) }
  return { value: value.slice(0, start) + value.slice(end), caret: start }
}

/**
 * 字符串版退格：删掉末尾一个字素。App 里临时输入框（搜索/提问/筛选/设置草稿等）
 * 统一用它，避免 `slice(0, -1)` 切坏 emoji / 组合字素。
 */
export function backspaceGrapheme(text: string): string {
  if (typeof text !== 'string' || text === '') return ''
  return deleteBackward({ value: text, caret: text.length }).value
}

/** 删除 caret 后面的一个字素（按字素边界）。 */
export function deleteForward(state: TextAreaState): TextAreaState {
  const value = state.value
  const start = snapBoundary(value, state.caret, 'back')
  const end = nextGrapheme(value, start)
  if (start >= end) return { value, caret: start }
  return { value: value.slice(0, start) + value.slice(end), caret: start }
}

/** 光标左移一个字素。 */
export function moveLeft(state: TextAreaState): TextAreaState {
  return { value: state.value, caret: prevGrapheme(state.value, state.caret) }
}

/** 光标右移一个字素。 */
export function moveRight(state: TextAreaState): TextAreaState {
  return { value: state.value, caret: nextGrapheme(state.value, state.caret) }
}

/** 空白 / 词 / 标点分类（按字素文本判断；CJK 字母按词字符，连续中文算一个词）。 */
function isWhitespace(segment: string): boolean {
  return /^\s+$/u.test(segment)
}

function isWordSegment(segment: string): boolean {
  return /^[\p{L}\p{N}\p{M}_]+$/u.test(segment)
}

/** 字素下标 → 缓冲区边界 offset（ranges 长度即末尾）。 */
function boundaryOffset(ranges: readonly GraphemeRange[], index: number, length: number): number {
  return index < ranges.length ? ranges[index]!.index : length
}

/** 边界 offset → 字素下标（offset 必须是字素边界；否则返回末尾）。二分查找。 */
function boundaryIndex(ranges: readonly GraphemeRange[], offset: number, length: number): number {
  if (offset >= length) return ranges.length
  let low = 0
  let high = ranges.length - 1
  while (low <= high) {
    const mid = (low + high) >> 1
    const range = ranges[mid]!
    if (range.index === offset) return mid
    if (range.index < offset) low = mid + 1
    else high = mid - 1
  }
  return ranges.length
}

/** 光标左移一个词（跳过空白后跳过词，或跳过一段标点）。 */
export function moveWordLeft(state: TextAreaState): TextAreaState {
  const value = state.value
  const ranges = graphemeRanges(value)
  if (ranges.length === 0) return { value, caret: 0 }
  const base = snapBoundary(value, state.caret, 'forward')
  let index = boundaryIndex(ranges, base, value.length)
  while (index > 0 && isWhitespace(ranges[index - 1]!.segment)) index -= 1
  if (index > 0 && isWordSegment(ranges[index - 1]!.segment)) {
    while (index > 0 && isWordSegment(ranges[index - 1]!.segment)) index -= 1
  } else if (index > 0) {
    while (
      index > 0 &&
      !isWhitespace(ranges[index - 1]!.segment) &&
      !isWordSegment(ranges[index - 1]!.segment)
    ) {
      index -= 1
    }
  }
  return { value, caret: boundaryOffset(ranges, index, value.length) }
}

/** 光标右移一个词（跳过空白后跳过词，或跳过一段标点）。 */
export function moveWordRight(state: TextAreaState): TextAreaState {
  const value = state.value
  const ranges = graphemeRanges(value)
  if (ranges.length === 0) return { value, caret: 0 }
  const base = snapBoundary(value, state.caret, 'back')
  let index = boundaryIndex(ranges, base, value.length)
  while (index < ranges.length && isWhitespace(ranges[index]!.segment)) index += 1
  if (index < ranges.length && isWordSegment(ranges[index]!.segment)) {
    while (index < ranges.length && isWordSegment(ranges[index]!.segment)) index += 1
  } else if (index < ranges.length) {
    while (
      index < ranges.length &&
      !isWhitespace(ranges[index]!.segment) &&
      !isWordSegment(ranges[index]!.segment)
    ) {
      index += 1
    }
  }
  return { value, caret: boundaryOffset(ranges, index, value.length) }
}

/**
 * 按终端列宽折行（按字素切分，绝不在字素中间断开）。
 *
 * 返回每一可视行的 UTF-16 `[start, end)` 与文本：`end` 不含换行符；空串返回一行
 * `{ start: 0, end: 0, text: '' }`；结尾换行会产生一个空尾行。`width` 非有限数时按
 * 逻辑行（不折行）。单字素本身宽于 width 时独占一行，不拆字素。
 */
export function visualLines(text: string, width: number): VisualLine[] {
  const limit = Number.isFinite(width) ? Math.max(1, Math.floor(width)) : Number.POSITIVE_INFINITY
  const lines: VisualLine[] = []
  let logicalStart = 0
  for (;;) {
    const newlineAt = text.indexOf('\n', logicalStart)
    const logicalEnd = newlineAt === -1 ? text.length : newlineAt
    if (logicalStart >= logicalEnd) {
      lines.push({ start: logicalStart, end: logicalEnd, text: '' })
    } else {
      const raw = text.slice(logicalStart, logicalEnd)
      const ranges = graphemeRanges(raw)
      let lineStart = logicalStart
      let lineWidth = 0
      let hasContent = false
      for (const range of ranges) {
        const absStart = logicalStart + range.index
        // 制表符按起始列推进到下一个 8 列制表位；其余字素直接用缓存宽度。
        const graphemeWidth =
          range.segment === '\t' ? displayWidth(range.segment, lineWidth) : displayWidth(range.segment)
        if (hasContent && lineWidth + graphemeWidth > limit) {
          lines.push({ start: lineStart, end: absStart, text: text.slice(lineStart, absStart) })
          lineStart = absStart
          lineWidth = 0
          hasContent = false
        }
        lineWidth += graphemeWidth
        hasContent = true
      }
      lines.push({ start: lineStart, end: logicalEnd, text: text.slice(lineStart, logicalEnd) })
    }
    if (newlineAt === -1) break
    logicalStart = newlineAt + 1
  }
  return lines
}

/**
 * 当前行（逻辑行或可视行）的起止 offset。
 *
 * `width` 省略 = 逻辑行（按 `\n` 切）；给了 width = 按该列宽折行后的可视行。
 */
function lineBounds(state: TextAreaState, width?: number): { start: number; end: number } {
  const value = state.value
  const caret = clampCaret(value, state.caret)
  if (width !== undefined) {
    const lines = visualLines(value, width)
    let chosen = lines[lines.length - 1]!
    for (const line of lines) {
      if (line.start <= caret) chosen = line
      else break
    }
    return { start: chosen.start, end: chosen.end }
  }
  const lineStart = caret === 0 ? 0 : value.lastIndexOf('\n', caret - 1) + 1
  const newlineAt = value.indexOf('\n', caret)
  return { start: lineStart, end: newlineAt === -1 ? value.length : newlineAt }
}

/** 光标移到当前行首（省略 width 按逻辑行；给 width 按折行后的可视行）。 */
export function moveLineStart(state: TextAreaState, width?: number): TextAreaState {
  const { start } = lineBounds(state, width)
  return { value: state.value, caret: start }
}

/** 光标移到当前行尾（省略 width 按逻辑行；给 width 按折行后的可视行）。 */
export function moveLineEnd(state: TextAreaState, width?: number): TextAreaState {
  const { end } = lineBounds(state, width)
  return { value: state.value, caret: end }
}

/** 光标移到全文开头。 */
export function moveDocStart(state: TextAreaState): TextAreaState {
  return { value: state.value, caret: 0 }
}

/** 光标移到全文末尾。 */
export function moveDocEnd(state: TextAreaState): TextAreaState {
  return { value: state.value, caret: state.value.length }
}

/** 删除从当前行首到 caret 的文本（省略 width 按逻辑行；给 width 按可视行）。 */
export function killToStart(state: TextAreaState, width?: number): KillResult {
  const value = state.value
  const caret = snapBoundary(value, state.caret, 'forward')
  const { start } = lineBounds({ value, caret }, width)
  if (start >= caret) return { state: { value, caret }, killed: '' }
  const killed = value.slice(start, caret)
  return {
    state: { value: value.slice(0, start) + value.slice(caret), caret: start },
    killed,
  }
}

/** 删除从 caret 到当前行尾的文本（省略 width 按逻辑行；给 width 按可视行）。 */
export function killToEnd(state: TextAreaState, width?: number): KillResult {
  const value = state.value
  const caret = snapBoundary(value, state.caret, 'back')
  const { end } = lineBounds({ value, caret }, width)
  if (end <= caret) return { state: { value, caret }, killed: '' }
  const killed = value.slice(caret, end)
  return {
    state: { value: value.slice(0, caret) + value.slice(end), caret },
    killed,
  }
}

/** 删除 caret 前的一个词（Ctrl+W；空白一并吃掉），返回被删文本供 yank。 */
export function killWordBack(state: TextAreaState): KillResult {
  const value = state.value
  const base = snapBoundary(value, state.caret, 'forward')
  const target = moveWordLeft({ value, caret: base }).caret
  if (target >= base) return { state: { value, caret: base }, killed: '' }
  const killed = value.slice(target, base)
  return {
    state: { value: value.slice(0, target) + value.slice(base), caret: target },
    killed,
  }
}

/** 在 caret 处贴回 kill buffer（Ctrl+Y）。 */
export function yank(state: TextAreaState, killed: string): TextAreaState {
  if (killed.length === 0) return { value: state.value, caret: clampCaret(state.value, state.caret) }
  return insertText(state, killed)
}

/**
 * 外部灌入新值（如斜杠命令回填、历史召回、清空）。
 *
 * 默认把 caret 放到末尾；`caret: 'start' | 'end' | number` 显式指定；`preserveCaret: true`
 * 保留原 caret（夹到新值范围内）。显式 `caret` 优先于 `preserveCaret`。
 */
export function setValue(
  state: TextAreaState,
  value: string,
  options: { preserveCaret?: boolean; caret?: number | 'start' | 'end' } = {},
): TextAreaState {
  const text = typeof value === 'string' ? value : String(value ?? '')
  let caret: number
  if (options.caret === 'start') caret = 0
  else if (options.caret === 'end') caret = text.length
  else if (typeof options.caret === 'number') caret = clampCaret(text, options.caret)
  else if (options.preserveCaret === true) caret = clampCaret(text, state.caret)
  else caret = text.length
  return { value: text, caret }
}

// ── 撤销 / 重做 ──────────────────────────────────────────────────────────────

/** 新建空历史栈。 */
export function createTextAreaHistory(): TextAreaHistory {
  return { undo: [], redo: [], lastKind: null, lastGroup: null, lastAfter: null }
}

function isMergeableKind(kind: EditKind): boolean {
  return kind === 'type' || kind === 'delete'
}

/** 编辑合并组：`type` 同组；`delete` 按方向 / kill 分组；其余类型不合并。 */
function mergeGroupOf(
  kind: EditKind,
  before: TextAreaState,
  after: TextAreaState,
  options: RecordEditOptions,
): string | null {
  if (options.breakGroup === true) return null
  if (options.group !== undefined) return options.group
  if (!isMergeableKind(kind)) return null
  if (kind === 'type') return 'type'
  if (after.caret < before.caret) return 'deleteBackward'
  if (after.caret === before.caret) return 'deleteForward'
  return 'deleteOther'
}

function trimHistoryStack(states: readonly TextAreaState[]): readonly TextAreaState[] {
  const byCount =
    states.length > MAX_TEXT_AREA_HISTORY
      ? states.slice(states.length - MAX_TEXT_AREA_HISTORY)
      : states
  if (byCount.length === 0) return byCount
  let bytes = 0
  let keepFrom = byCount.length
  for (let index = byCount.length - 1; index >= 0; index -= 1) {
    const cost = byCount[index]!.value.length * 2
    if (keepFrom < byCount.length && bytes + cost > MAX_TEXT_AREA_HISTORY_BYTES) break
    bytes += cost
    keepFrom = index
  }
  return keepFrom === 0 ? byCount : byCount.slice(keepFrom)
}

/** 打断撤销合并组（光标移动 / 模式切换 / 历史召回 / 选区操作后调用）。 */
export function breakEditGroup(history: TextAreaHistory): TextAreaHistory {
  if (
    history.lastKind === null &&
    (history.lastGroup ?? null) === null &&
    (history.lastAfter ?? null) === null
  ) {
    return history
  }
  return { ...history, lastKind: null, lastGroup: null, lastAfter: null }
}

export interface RecordEditOptions {
  /** 显式合并组名（type / deleteBackward / deleteForward / kill-forward…）；null = 不合并。 */
  readonly group?: string | null
  /** true = 强制不与上一笔合并（模式切换 / 选区操作等）。 */
  readonly breakGroup?: boolean
}

/**
 * 记录一次编辑：把 `before` 压入撤销栈，清空重做栈。
 *
 * 合并规则：
 * - 连续 `type` 合并为一步；连续 `delete` 仅同方向（或同 `group`）**且位置相邻**
 *   （上一笔结束状态 === 本笔起点）才合并；kill（Ctrl+U/K/W）带自己的组，不跟退格混；
 * - `paste` / `submit` / `other`、类型切换、光标移动（[`breakEditGroup`]）、历史召回、
 *   选区操作都另起一步。
 *
 * 栈上限：200 步且快照总字节 ≤ 2MB（至少保留最近一步）。`before` 与 `after` 完全相同
 * 时返回原历史。
 */
export function recordEdit(
  history: TextAreaHistory,
  before: TextAreaState,
  after: TextAreaState,
  kind: EditKind = 'other',
  options: RecordEditOptions = {},
): TextAreaHistory {
  if (before.value === after.value && before.caret === after.caret) return history
  const group = mergeGroupOf(kind, before, after, options)
  const lastAfter = history.lastAfter ?? null
  const adjacent =
    lastAfter !== null &&
    lastAfter.value === before.value &&
    lastAfter.caret === before.caret
  const merge =
    group !== null &&
    isMergeableKind(kind) &&
    history.lastKind === kind &&
    (history.lastGroup ?? null) === group &&
    adjacent &&
    history.undo.length > 0
  if (merge) {
    return {
      undo: history.undo,
      redo: [],
      lastKind: kind,
      lastGroup: group,
      lastAfter: after,
    }
  }
  const undo = trimHistoryStack([...history.undo, before])
  return { undo, redo: [], lastKind: kind, lastGroup: group, lastAfter: after }
}

/** 撤销一步；没有可撤销时原样返回当前状态。 */
export function undo(current: TextAreaState, history: TextAreaHistory): HistoryApplyResult {
  if (history.undo.length === 0) return { state: current, history }
  const previous = history.undo[history.undo.length - 1]!
  const redo = trimHistoryStack([...history.redo, current])
  return {
    state: previous,
    history: {
      undo: history.undo.slice(0, -1),
      redo,
      lastKind: null,
      lastGroup: null,
      lastAfter: null,
    },
  }
}

/** 重做一步；没有可重做时原样返回当前状态。 */
export function redo(current: TextAreaState, history: TextAreaHistory): HistoryApplyResult {
  if (history.redo.length === 0) return { state: current, history }
  const next = history.redo[history.redo.length - 1]!
  const undoStack = trimHistoryStack([...history.undo, current])
  return {
    state: next,
    history: {
      undo: undoStack,
      redo: history.redo.slice(0, -1),
      lastKind: null,
      lastGroup: null,
      lastAfter: null,
    },
  }
}

/** 是否能撤销 / 重做（给界面禁用态用的小助手）。 */
export function canUndo(history: TextAreaHistory): boolean {
  return history.undo.length > 0
}

export function canRedo(history: TextAreaHistory): boolean {
  return history.redo.length > 0
}

/**
 * caret 在文本中的可视行/列位置。
 *
 * `width` 省略时按逻辑行（`\n` 切），`col` 是行内字素序号，`displayCol` 是行内显示列宽。
 * 软折行边界上的 caret（正好等于下一行 start）归属下一行首列，与编辑器光标直觉一致。
 */
export function stateToCaretRowCol(state: TextAreaState, width?: number): CaretRowCol {
  const value = state.value
  const caret = clampCaret(value, state.caret)
  const lines = visualLines(value, width ?? Number.POSITIVE_INFINITY)
  let row = 0
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index]!.start <= caret) row = index
    else break
  }
  const line = lines[row]!
  const before = value.slice(line.start, caret)
  return {
    row,
    col: graphemeRanges(before).length,
    displayCol: displayWidth(before),
    lineStart: line.start,
    lineEnd: line.end,
    lineText: line.text,
  }
}
