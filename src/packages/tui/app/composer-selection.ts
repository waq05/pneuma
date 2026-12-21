/**
 * Composer 多行文本的纯选择 / 鼠标 / 滚轮模型（不碰 React / ink）。
 *
 * 坐标与下标口径（渲染与鼠标命中必须共用这一份）：
 * - `value` 是完整字符串（含 `\n`）；所有索引 / 区间一律 **UTF-16 code unit 偏移**，
 *   与 JS `string.slice` / `string.length` 一致；
 * - `layoutComposerLines(value, width)` 按终端显示列宽硬折行（与
 *   `textarea-model.visualLines` 同口径：CJK / 全角 / emoji 记 2 列，按字素切，绝不拆
 *   代理对），每行 `[start, end)` 不含换行符；空串返回一行空行，结尾换行产生空尾行；
 * - `pointToIndex(value, x, y, width)`：`x` 是显示列（0 基，相对文本左缘），`y` 是显示
 *   行号（0 基，相对第一显示行）。落在字素占用列内（含宽字符中间）归该字素起点，
 *   超出行宽归行尾；`y` 越界夹到首 / 尾行；索引永远落在字素边界上（不落代理对中间）。
 *
 * 选区模型：`anchor` 是按下鼠标时的固定端，`active` 是拖动 / 扩选的活动端，两者都是
 * UTF-16 偏移；`selectionRange` 归一成 `[start, end)`，`selectionText` 按模式抽文本：
 * - `char`：半开区间原文；
 * - `word`：双击返回的半开词区间；
 * - `line`：三击 / 行模式扩展到首尾整条**逻辑行**，跨行用 `\n` 连接、不含末尾换行。
 * 反向拖选（active < anchor）保持方向，只在取范围 / 文本时排序。
 *
 * `composerWindowStart` 与设置页 `settingsWindowStart` 同语义：给定光标显示行、总行数
 * 与视口行数，返回最小滚动起点让光标可见（滚轮浏览后把光标拉回视口内用）。
 *
 * @module dsc-tui/app/composer-selection
 */
import { displayWidth } from './display-width.js'

/** 一条显示行：在 value 里的 UTF-16 区间 + 文本 + 显示列宽。 */
export interface ComposerDisplayLine {
  /** 该显示行在 value 中的起始 UTF-16 偏移。 */
  readonly start: number
  /** 该显示行结束后的 UTF-16 偏移（不含换行符；空行与 start 相等）。 */
  readonly end: number
  /** 该显示行文本（可能为空串）。 */
  readonly text: string
  /** 该行文本的显示列宽（CJK / emoji 记 2 列）。 */
  readonly width: number
  /** 逻辑行号（按 `\n` 切，0 基）。 */
  readonly logicalLine: number
  /** 是否逻辑行的首显示行（false = 软折行续行）。 */
  readonly firstInLogical: boolean
}

/** 选区模式：字符 / 词 / 整行。 */
export type ComposerSelectionMode = 'char' | 'word' | 'line'

/** 选区：anchor 固定端、active 活动端（UTF-16 偏移），mode 决定扩展语义。 */
export interface ComposerSelection {
  readonly anchor: number
  readonly active: number
  readonly mode: ComposerSelectionMode
}

/** 归一后的半开区间 `[start, end)`（UTF-16 偏移）。 */
export interface ComposerRange {
  readonly start: number
  readonly end: number
}

interface GraphemeUnit {
  readonly start: number
  readonly end: number
  readonly text: string
  readonly width: number
}

let cachedSegmenter: Intl.Segmenter | null | undefined

function getSegmenter(): Intl.Segmenter | null {
  if (cachedSegmenter !== undefined) return cachedSegmenter
  try {
    cachedSegmenter =
      typeof Intl.Segmenter === 'function'
        ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
        : null
  } catch {
    cachedSegmenter = null
  }
  return cachedSegmenter
}

function splitGraphemes(text: string): GraphemeUnit[] {
  const units: GraphemeUnit[] = []
  if (text === '') return units
  const segmenter = getSegmenter()
  if (segmenter !== null) {
    for (const part of segmenter.segment(text)) {
      if (part.segment.length === 0) continue
      units.push({
        start: part.index,
        end: part.index + part.segment.length,
        text: part.segment,
        // 制表符宽度依赖起始列，由折行 / 坐标映射按 lineWidth 现算；其余用显式宽度。
        width: part.segment === '\t' ? 0 : displayWidth(part.segment),
      })
    }
    return units
  }
  let index = 0
  for (const char of text) {
    units.push({
      start: index,
      end: index + char.length,
      text: char,
      width: char === '\t' ? 0 : displayWidth(char),
    })
    index += char.length
  }
  return units
}

function normalizeWrapWidth(width: number): number {
  if (width === Number.POSITIVE_INFINITY) return Number.POSITIVE_INFINITY
  if (typeof width !== 'number' || !Number.isFinite(width)) return 1
  return Math.max(1, Math.floor(width))
}

/**
 * 把 `[segStart, segEnd)` 这一段（一条逻辑行的全部或从某个可视行起点起的剩余部分）按
 * 显示宽度折成可视行；`firstInLogical=false` 表示从软折行续行开始（前面重排时已经
 * 复用了上一条可视行）。空的重续行（编辑在续行起点插入换行）不产出行。
 */
function wrapSegment(
  text: string,
  segStart: number,
  segEnd: number,
  limit: number,
  logicalLine: number,
  firstInLogical: boolean,
): ComposerDisplayLine[] {
  if (segStart >= segEnd) {
    if (!firstInLogical) return []
    return [
      {
        start: segStart,
        end: segEnd,
        text: '',
        width: 0,
        logicalLine,
        firstInLogical: true,
      },
    ]
  }
  const raw = text.slice(segStart, segEnd)
  const graphemes = splitGraphemes(raw)
  const lines: ComposerDisplayLine[] = []
  let lineStart = segStart
  let lineWidth = 0
  let hasContent = false
  let first = firstInLogical
  for (const grapheme of graphemes) {
    const absStart = segStart + grapheme.start
    const graphemeWidth =
      grapheme.text === '\t' ? displayWidth(grapheme.text, lineWidth) : grapheme.width
    if (hasContent && lineWidth + graphemeWidth > limit) {
      lines.push({
        start: lineStart,
        end: absStart,
        text: text.slice(lineStart, absStart),
        width: lineWidth,
        logicalLine,
        firstInLogical: first,
      })
      first = false
      lineStart = absStart
      lineWidth = 0
      hasContent = false
    }
    lineWidth += graphemeWidth
    hasContent = true
  }
  lines.push({
    start: lineStart,
    end: segEnd,
    text: text.slice(lineStart, segEnd),
    width: lineWidth,
    logicalLine,
    firstInLogical: first,
  })
  return lines
}

function layoutFull(text: string, limit: number): ComposerDisplayLine[] {
  const lines: ComposerDisplayLine[] = []
  let logicalLine = 0
  let logicalStart = 0
  for (;;) {
    const newline = text.indexOf('\n', logicalStart)
    const logicalEnd = newline === -1 ? text.length : newline
    lines.push(...wrapSegment(text, logicalStart, logicalEnd, limit, logicalLine, true))
    if (newline === -1) break
    logicalStart = newline + 1
    logicalLine += 1
  }
  return lines
}

interface ComposerLayoutCache {
  readonly value: string
  readonly width: number
  readonly lines: ComposerDisplayLine[]
}

let lastLayout: ComposerLayoutCache | null = null

/** 复用上一版布局里编辑点之前已经算好的可视行（长草稿尾部输入不再整串重排）。 */
function incrementalLayout(
  previous: ComposerLayoutCache,
  text: string,
  limit: number,
): ComposerDisplayLine[] | null {
  const oldValue = previous.value
  const oldLines = previous.lines
  if (oldLines.length === 0) return null
  const maxPrefix = Math.min(oldValue.length, text.length)
  let prefix = 0
  while (prefix < maxPrefix && oldValue.charCodeAt(prefix) === text.charCodeAt(prefix)) {
    prefix += 1
  }
  // 找到包含（或紧接）公共前缀末尾的那条旧可视行：它之前的所有行都可原样复用。
  let reuseCount = 0
  while (reuseCount < oldLines.length && oldLines[reuseCount]!.start <= prefix) {
    reuseCount += 1
  }
  const seedIndex = Math.max(0, reuseCount - 1)
  const seed = oldLines[seedIndex]
  if (seed === undefined) return null
  // 若 prefix 落在最后一条之后（比如旧值末尾追加），最后一个 line.start<=prefix 即最后一行。
  const reused = oldLines.slice(0, seedIndex)
  const lines: ComposerDisplayLine[] = [...reused]
  let cursor = seed.start
  let logicalLine = seed.logicalLine
  if (seed.firstInLogical) {
    for (;;) {
      const newline = text.indexOf('\n', cursor)
      const logicalEnd = newline === -1 ? text.length : newline
      lines.push(...wrapSegment(text, cursor, logicalEnd, limit, logicalLine, true))
      if (newline === -1) break
      cursor = newline + 1
      logicalLine += 1
    }
  } else {
    const newline = text.indexOf('\n', cursor)
    const logicalEnd = newline === -1 ? text.length : newline
    lines.push(...wrapSegment(text, cursor, logicalEnd, limit, logicalLine, false))
    if (newline !== -1) {
      cursor = newline + 1
      logicalLine += 1
      for (;;) {
        const nextNewline = text.indexOf('\n', cursor)
        const end = nextNewline === -1 ? text.length : nextNewline
        lines.push(...wrapSegment(text, cursor, end, limit, logicalLine, true))
        if (nextNewline === -1) break
        cursor = nextNewline + 1
        logicalLine += 1
      }
    }
  }
  return lines
}

/**
 * 按显示宽度折行，返回显示行数组（含每行在 value 中的 UTF-16 区间、文本、列宽与逻辑行号）。
 *
 * 硬折行（与 `textarea-model.visualLines` 同口径），单字素宽于 `width` 时独占一行且不
 * 拆字素；`width = Infinity` 表示不折行；非有限 / 非正宽度按 1 列处理。按上一版布局
 * 做增量复用（公共前缀之前的可视行直接沿用），长草稿尾部编辑不重建整串。
 */
export function layoutComposerLines(value: string, width: number): ComposerDisplayLine[] {
  const text = typeof value === 'string' ? value : String(value ?? '')
  const limit = normalizeWrapWidth(width)
  if (lastLayout !== null && lastLayout.width === limit) {
    if (lastLayout.value === text) return lastLayout.lines
    const incremental = incrementalLayout(lastLayout, text, limit)
    if (incremental !== null) {
      lastLayout = { value: text, width: limit, lines: incremental }
      return incremental
    }
  }
  const lines = layoutFull(text, limit)
  lastLayout = { value: text, width: limit, lines }
  return lines
}

/**
 * 鼠标坐标 → UTF-16 索引。
 *
 * 坐标是相对文本左上角的显示坐标（x 列、y 显示行，均 0 基）；落在字素占用列内返回该字素
 * 起点（宽字符中间不会劈开代理对），超过行宽返回该行 `end`；`y` 夹到首 / 尾显示行。
 * `precomputedLines` 为调用方已算好的本次布局（Composer 传 `composerLines`），避免鼠标
 * 每次移动重排整串。
 */
export function pointToIndex(
  value: string,
  x: number,
  y: number,
  width: number,
  precomputedLines?: readonly ComposerDisplayLine[],
): number {
  const text = typeof value === 'string' ? value : String(value ?? '')
  const lines = precomputedLines ?? layoutComposerLines(text, width)
  const rowRaw = typeof y === 'number' && Number.isFinite(y) ? Math.trunc(y) : 0
  const row = Math.max(0, Math.min(rowRaw, lines.length - 1))
  const line = lines[row]
  if (line === undefined) return 0
  if (line.start === line.end) return line.start
  const xRaw = typeof x === 'number' && Number.isFinite(x) ? x : 0
  if (xRaw <= 0) return line.start
  let column = 0
  for (const unit of splitGraphemes(line.text)) {
    const unitWidth = unit.text === '\t' ? displayWidth(unit.text, column) : unit.width
    if (xRaw < column + unitWidth) return line.start + unit.start
    column += unitWidth
  }
  return line.end
}

function clampOffset(value: string, offset: number): number {
  if (typeof offset !== 'number' || !Number.isFinite(offset)) return 0
  const rounded = Math.trunc(offset)
  if (rounded <= 0) return 0
  if (rounded >= value.length) return value.length
  return rounded
}

function normalizeOffset(offset: number): number {
  if (typeof offset !== 'number' || !Number.isFinite(offset)) return 0
  return Math.max(0, Math.trunc(offset))
}

/** 逻辑行（按 `\n` 切）在 value 中的 `[start, end)`，end 不含换行符。 */
function logicalLineBounds(value: string, offset: number): ComposerRange {
  const pos = clampOffset(value, offset)
  const start = pos === 0 ? 0 : value.lastIndexOf('\n', pos - 1) + 1
  const newline = value.indexOf('\n', pos)
  const end = newline === -1 ? value.length : newline
  return { start, end }
}

function classifyGrapheme(text: string): 'space' | 'word' | 'punct' {
  if (/^\s+$/u.test(text)) return 'space'
  if (/^[\p{L}\p{N}\p{M}_]+$/u.test(text)) return 'word'
  return 'punct'
}

/**
 * 拖选行号夹到输入框内容区（排除上下边框行，`height` 含上下边框），避免拖到下边框
 * 时 `pointToIndex` 映到视口外一行（E-09）。
 */
export function clampComposerDragRow(row: number, top: number, height: number): number {
  const contentTop = top + 1
  const contentBottom = Math.max(contentTop, top + height - 2)
  const raw = Number.isFinite(row) ? Math.trunc(row) : contentTop
  return Math.max(contentTop, Math.min(raw, contentBottom))
}

/**
 * 拖拽选区：返回新对象，方向原样保留（反向拖选时 active < anchor）。
 * 缺省 `mode = 'char'`；非负整数化不夹 value 长度（取范围 / 文本时再按 value 夹）。
 */
export function selectionForDrag(
  anchor: number,
  active: number,
  mode: ComposerSelectionMode = 'char',
): ComposerSelection {
  return {
    anchor: normalizeOffset(anchor),
    active: normalizeOffset(active),
    mode,
  }
}

/**
 * 双击选词：按字符类别（空白 / 字母数字下划线及 CJK / 其他标点）扩展连续同类字素，
 * 不跨行；emoji 等代理对作为一个整体选中。点击空行或行尾没有字素时返回折叠选区。
 */
export function selectionForDoubleClick(value: string, index: number): ComposerSelection {
  const text = typeof value === 'string' ? value : String(value ?? '')
  const pos = clampOffset(text, index)
  const line = logicalLineBounds(text, pos)
  if (line.start === line.end) {
    return { anchor: line.start, active: line.start, mode: 'word' }
  }
  if (pos >= line.end) {
    return { anchor: line.end, active: line.end, mode: 'word' }
  }
  const units = splitGraphemes(text.slice(line.start, line.end))
  let hit = -1
  for (let unit = 0; unit < units.length; unit += 1) {
    const current = units[unit]
    if (current === undefined) continue
    if (pos >= line.start + current.start && pos < line.start + current.end) {
      hit = unit
      break
    }
  }
  if (hit < 0) {
    const collapsed = Math.max(line.start, Math.min(pos, line.end))
    return { anchor: collapsed, active: collapsed, mode: 'word' }
  }
  const target = units[hit]
  if (target === undefined) return { anchor: pos, active: pos, mode: 'word' }
  const kind = classifyGrapheme(target.text)
  let first = hit
  while (first > 0) {
    const previous = units[first - 1]
    if (previous === undefined || classifyGrapheme(previous.text) !== kind) break
    first -= 1
  }
  let last = hit
  while (last < units.length - 1) {
    const next = units[last + 1]
    if (next === undefined || classifyGrapheme(next.text) !== kind) break
    last += 1
  }
  const firstUnit = units[first]
  const lastUnit = units[last]
  if (firstUnit === undefined || lastUnit === undefined) {
    return { anchor: pos, active: pos, mode: 'word' }
  }
  return {
    anchor: line.start + firstUnit.start,
    active: line.start + lastUnit.end,
    mode: 'word',
  }
}

/**
 * 三击选行：选中 `index` 所在的整条逻辑行（`\n` 分隔，不含换行符），返回 `line` 模式。
 * 换行符位置归属它前面的逻辑行；空行返回折叠选区（文本为空串）。
 */
export function selectionForTripleClick(value: string, index: number): ComposerSelection {
  const text = typeof value === 'string' ? value : String(value ?? '')
  const line = logicalLineBounds(text, clampOffset(text, index))
  return { anchor: line.start, active: line.end, mode: 'line' }
}

/**
 * 设置选区：用给定 anchor / active 生成新选区；`mode` 省略时继承原选区模式（无选区默认
 * `char`）。端点非负整数化。
 */
export function setSelection(
  selection: ComposerSelection | null | undefined,
  anchor: number,
  active: number = anchor,
  mode?: ComposerSelectionMode,
): ComposerSelection {
  return {
    anchor: normalizeOffset(anchor),
    active: normalizeOffset(active),
    mode: mode ?? selection?.mode ?? 'char',
  }
}

/**
 * 扩选（Shift+点击 / 拖到新位置）：保持原 anchor 不动，把 active 移到 `active`；
 * 没有原选区时从 `active` 起折叠选区。`mode` 省略时继承原模式（无选区默认 `char`）。
 */
export function expandSelection(
  selection: ComposerSelection | null | undefined,
  active: number,
  mode?: ComposerSelectionMode,
): ComposerSelection {
  const nextActive = normalizeOffset(active)
  if (selection === null || selection === undefined) {
    return { anchor: nextActive, active: nextActive, mode: mode ?? 'char' }
  }
  return {
    anchor: normalizeOffset(selection.anchor),
    active: nextActive,
    mode: mode ?? selection.mode,
  }
}

/**
 * 选区范围（半开 `[start, end)`，UTF-16）：按 anchor/active 前后排序。
 *
 * 重载：
 * - `selectionRange(selection)`：不夹 value 长度、不展开 line 模式；
 * - `selectionRange(value, selection)`：夹到 `[0, value.length]`，`line` 模式扩展到首尾
 *   整条逻辑行，`word` / `char` 保持两端原偏移（均为字素边界）。
 *
 * 折叠选区（anchor 与 active 相等）返回 `{ start: anchor, end: anchor }`。
 */
export function selectionRange(selection: ComposerSelection | null | undefined): ComposerRange
export function selectionRange(
  value: string,
  selection: ComposerSelection | null | undefined,
): ComposerRange
export function selectionRange(
  valueOrSelection: string | ComposerSelection | null | undefined,
  maybeSelection?: ComposerSelection | null | undefined,
): ComposerRange {
  const hasValue = typeof valueOrSelection === 'string'
  const value = hasValue ? valueOrSelection : undefined
  const selection = hasValue ? maybeSelection : valueOrSelection
  if (selection === null || selection === undefined) return { start: 0, end: 0 }
  const clampTo = (offset: number): number =>
    value === undefined ? normalizeOffset(offset) : clampOffset(value, offset)
  const anchor = clampTo(selection.anchor)
  const active = clampTo(selection.active)
  if (anchor === active) return { start: anchor, end: anchor }
  const start = Math.min(anchor, active)
  const end = Math.max(anchor, active)
  if (selection.mode === 'line' && value !== undefined) {
    const first = logicalLineBounds(value, start)
    const last = logicalLineBounds(value, end)
    return { start: first.start, end: last.end }
  }
  return { start, end }
}

/**
 * 抽取选区文本（UTF-16）：空 / 折叠选区返回 `''`；`line` 模式扩展首尾整条逻辑行，
 * 跨行用原文 `\n` 连接、不含末尾换行；`char` / `word` 取 `[start, end)` 原文。
 */
export function selectionText(
  value: string,
  selection: ComposerSelection | null | undefined,
): string {
  if (selection === null || selection === undefined) return ''
  const text = typeof value === 'string' ? value : String(value ?? '')
  const range = selectionRange(text, selection)
  if (range.end <= range.start) return ''
  return text.slice(range.start, range.end)
}

/**
 * 滚轮浏览时保持光标可见的窗口起点：给定光标显示行、总显示行数、视口行数，返回让
 * `caretLine` 落在窗口内的最小滚动起点（光标贴视口底、底部封顶 `total - viewport`）。
 *
 * 行数不足一屏、视口 <= 0 或参数非法时返回 0；`caretLine` 越界夹到合法行。
 */
export function composerWindowStart(
  caretLine: number,
  totalLines: number,
  viewportLines: number,
): number {
  const total = typeof totalLines === 'number' && Number.isFinite(totalLines)
    ? Math.max(0, Math.floor(totalLines))
    : 0
  const viewport = typeof viewportLines === 'number' && Number.isFinite(viewportLines)
    ? Math.max(0, Math.floor(viewportLines))
    : 0
  if (total <= 0 || viewport <= 0 || total <= viewport) return 0
  const caretRaw = typeof caretLine === 'number' && Number.isFinite(caretLine) ? Math.floor(caretLine) : 0
  const caret = Math.max(0, Math.min(caretRaw, total - 1))
  return Math.max(0, Math.min(caret - viewport + 1, caret, total - viewport))
}
