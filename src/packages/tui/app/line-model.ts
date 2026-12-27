/**
 * 语义行模型（P0-1）：带样式的逻辑行 → 按显示宽度的物理行。
 *
 * 纯 TS 模块，不引 React/ink：行数估算（`scroll-model.ts`）与真实渲染（`MarkdownView` /
 * `ChatView`）必须共用同一份折行口径，否则滚动会漂。样式只随片段搬运，宽度一律走
 * `display-width.ts` 的 `displayWidth`（CJK=2）；组合字符与 emoji 用 `Intl.Segmenter`
 * 按字素切，绝不把字素劈开。
 *
 * 约定（均已由 `line-model.spec.ts` 钉住）：
 * - 空输入（`[]`，或所有 span 的 `text` 拼起来是空串）返回 **0 行**。
 * - `\n` / `\r\n` 逐行切；`a\n` 是两行（第二行是空行）。
 * - 空物理行用 **`[]`** 表示（不是 `[{ text: '' }]`）。
 * - 折行边界上的空白（空格 / tab）被丢弃，不进入任何一行；其余字符全部保留。
 * - 单个字素比 `width` 还宽（如 `width=1` 时的 CJK / emoji）独占一行并允许超出宽度。
 * - URL（`http(s)://`、`ftp://`、`file://`、`mailto:`、`www.`）尽量整段不拆，只有
 *   单词本身超过整行宽度时才按字素硬拆。
 *
 * @module dsc-tui/app/line-model
 */
import { displayWidth } from './display-width.js'

/** 一段带样式的文本。字段保持宽松：除下面列出的常用项外允许附加元数据。 */
export interface StyledSpan {
  text: string
  bold?: boolean
  italic?: boolean
  underline?: boolean
  dim?: boolean
  strike?: boolean
  inverse?: boolean
  color?: string
  background?: string
  link?: string
  code?: boolean
  [extra: string]: unknown
}

/** 一条物理行（含它在源文本里的 UTF-16 偏移区间）。 */
export interface SemanticLine {
  spans: StyledSpan[]
  /** 本行首个字符在源文本里的 UTF-16 偏移。 */
  sourceStart: number
  /** 本行末尾之后的 UTF-16 偏移（不含换行符；空行与 sourceStart 相等）。 */
  sourceEnd: number
}

/** `SemanticLine` 的别名（语义行折出来的物理行）。 */
export type WrappedLine = SemanticLine

/** 源文本里的一行（逻辑行）：保留局部 piece 区间，方便按折行区间切片。 */
interface LinePiece {
  text: string
  start: number
  end: number
  style: StyledSpan
}

interface LogicalLine {
  text: string
  pieces: LinePiece[]
  sourceStart: number
  sourceEnd: number
}

/** 字素单元（局部 UTF-16 区间 + 显示宽度）。 */
interface Grapheme {
  text: string
  start: number
  end: number
  width: number
}

interface WrapUnit {
  kind: 'space' | 'word' | 'breakable'
  start: number
  end: number
  width: number
  text: string
}

interface WrapRange {
  start: number
  end: number
}

/** 把 span 的样式字段复制出来（不带 text），输出时再拼回 text。 */
function copyStyle(span: StyledSpan): StyledSpan {
  const { text: _text, ...rest } = span
  return rest as StyledSpan
}

/** 规整折行宽度：非正 / 非有限数一律按 1 处理，避免死循环。 */
function normalizeWidth(width: number): number {
  if (!Number.isFinite(width)) return 1
  return Math.max(1, Math.floor(width))
}

/**
 * 把输入 spans 在一处拼接后按 `\n` / `\r\n` 切成逻辑行，并记录每行在源文本里的绝对
 * UTF-16 偏移。空串返回空数组（0 行）；`a\n` 返回两行。
 */
function buildLogicalLines(spans: readonly StyledSpan[]): LogicalLine[] {
  let total = 0
  for (const span of spans) {
    if (typeof span.text === 'string') total += span.text.length
  }
  if (total === 0) return []

  const lines: LogicalLine[] = []
  let pieces: LinePiece[] = []
  let lineText = ''
  let lineSourceStart = 0
  let sourceCursor = 0

  const appendPiece = (text: string, style: StyledSpan): void => {
    if (text === '') return
    const start = lineText.length
    lineText += text
    pieces.push({ text, start, end: lineText.length, style })
    sourceCursor += text.length
  }

  const flushLine = (): void => {
    lines.push({
      text: lineText,
      pieces,
      sourceStart: lineSourceStart,
      sourceEnd: lineSourceStart + lineText.length,
    })
    pieces = []
    lineText = ''
  }

  for (const span of spans) {
    const raw = typeof span.text === 'string' ? span.text : ''
    if (raw === '') continue
    const style = copyStyle(span)
    let cursor = 0
    while (cursor < raw.length) {
      const nl = raw.indexOf('\n', cursor)
      let chunk = nl === -1 ? raw.slice(cursor) : raw.slice(cursor, nl)
      if (nl !== -1 && chunk.endsWith('\r')) {
        chunk = chunk.slice(0, -1)
        appendPiece(chunk, style)
        // 吃掉 CRLF 的 \r：不渲染、不占显示宽度，但源偏移照算。
        sourceCursor += 1
      } else {
        appendPiece(chunk, style)
      }
      if (nl === -1) break
      sourceCursor += 1 // 吃掉 \n
      flushLine()
      lineSourceStart = sourceCursor
      cursor = nl + 1
    }
  }
  // 即使最后一行是空的（例如 "a\n"），也要作为一行收尾。
  flushLine()
  return lines
}

let graphemeSegmenter: Intl.Segmenter | null | undefined

/** 懒建 grapheme Segmenter；运行环境不支持时返回 null，退回逐码点切。 */
function getGraphemeSegmenter(): Intl.Segmenter | null {
  if (graphemeSegmenter !== undefined) return graphemeSegmenter
  try {
    graphemeSegmenter =
      typeof Intl.Segmenter === 'function'
        ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
        : null
  } catch {
    graphemeSegmenter = null
  }
  return graphemeSegmenter
}

const MARK_RE = /^\p{M}$/u
const EXTENDED_PICTOGRAPHIC_RE = /\p{Extended_Pictographic}/u
const REGIONAL_INDICATOR_RE = /[\u{1F1E6}-\u{1F1FF}]/u

/**
 * 一个字素的显示宽度：单码点仍走全仓唯一的 `displayWidth`；组合音标 / emoji 序列
 * （ZWJ 家庭、肤色修饰、旗帜、keycap）按终端口径整体算，不把修饰码点重复计数。
 */
export function graphemeWidth(grapheme: string): number {
  if (grapheme === '') return 0
  const chars = Array.from(grapheme)
  if (chars.length <= 1) return displayWidth(grapheme)
  // 两国旗区域指示符合成一面旗：占 2 列。
  if (chars.length === 2 && chars.every((char) => REGIONAL_INDICATOR_RE.test(char))) return 2
  // emoji 序列 / keycap 序列整体按 2 列。
  if (EXTENDED_PICTOGRAPHIC_RE.test(grapheme) || grapheme.includes('\u20e3')) return 2
  let width = 0
  for (const char of chars) {
    const code = char.codePointAt(0) ?? 0
    if (
      MARK_RE.test(char) ||
      code === 0x200b ||
      code === 0x200d ||
      code === 0xfeff ||
      (code >= 0xfe00 && code <= 0xfe0f) ||
      (code >= 0xe0100 && code <= 0xe01ef)
    ) {
      continue
    }
    width += displayWidth(char)
  }
  return width
}

/** 按字素切一段文本，给出局部 UTF-16 区间与宽度。 */
function splitGraphemes(text: string): Grapheme[] {
  const out: Grapheme[] = []
  if (text === '') return out
  const segmenter = getGraphemeSegmenter()
  if (segmenter !== null) {
    for (const part of segmenter.segment(text)) {
      const start = part.index
      const value = part.segment
      out.push({ text: value, start, end: start + value.length, width: graphemeWidth(value) })
    }
    return out
  }
  let index = 0
  for (const value of text) {
    out.push({ text: value, start: index, end: index + value.length, width: graphemeWidth(value) })
    index += value.length
  }
  return out
}

const URL_RE = /(?:https?:\/\/|ftp:\/\/|file:\/\/|mailto:|www\.)[^\s<>"'`]+/gi
const URL_TRAILING_RE = /[.,;:!?)\]}>，。；：！？）】》」』、]/

/** 找出 URL 区间；句末标点不算 URL 的一部分。 */
function findUrlRanges(text: string): WrapRange[] {
  const ranges: WrapRange[] = []
  for (const match of text.matchAll(URL_RE)) {
    const start = match.index ?? 0
    let end = start + match[0].length
    while (end > start && URL_TRAILING_RE.test(text[end - 1] ?? '')) end -= 1
    if (end > start) ranges.push({ start, end })
  }
  return ranges
}

const WHITESPACE_RE = /^\s+$/u

/** 把逻辑行切成折行单元：空白、整段 URL、可单独断开的宽字素（CJK/emoji）、ASCII 词。 */
function buildUnits(text: string): WrapUnit[] {
  const graphemes = splitGraphemes(text)
  const urls = findUrlRanges(text)
  const units: WrapUnit[] = []
  let urlIndex = 0

  const urlIndexAt = (offset: number): number => {
    while (urlIndex < urls.length && urls[urlIndex]!.end <= offset) urlIndex += 1
    const range = urls[urlIndex]
    if (range !== undefined && offset >= range.start && offset < range.end) return urlIndex
    return -1
  }

  let index = 0
  while (index < graphemes.length) {
    const current = graphemes[index]!
    const urlAt = urlIndexAt(current.start)

    if (urlAt >= 0) {
      const range = urls[urlAt]!
      const start = current.start
      let end = current.end
      let width = 0
      while (index < graphemes.length && graphemes[index]!.start < range.end) {
        const part = graphemes[index]!
        width += part.width
        end = part.end
        index += 1
      }
      units.push({ kind: 'word', start, end, width, text: text.slice(start, end) })
      continue
    }

    if (WHITESPACE_RE.test(current.text)) {
      const start = current.start
      let end = current.end
      let width = 0
      while (
        index < graphemes.length &&
        WHITESPACE_RE.test(graphemes[index]!.text) &&
        urlIndexAt(graphemes[index]!.start) < 0
      ) {
        const part = graphemes[index]!
        width += part.width
        end = part.end
        index += 1
      }
      units.push({ kind: 'space', start, end, width, text: text.slice(start, end) })
      continue
    }

    if (current.width >= 2) {
      units.push({
        kind: 'breakable',
        start: current.start,
        end: current.end,
        width: current.width,
        text: current.text,
      })
      index += 1
      continue
    }

    // 其余窄字符拼成一个 ASCII 词；碰到空白 / 宽字素 / URL 开头就停。
    const start = current.start
    let end = current.end
    let width = 0
    while (index < graphemes.length) {
      const part = graphemes[index]!
      if (WHITESPACE_RE.test(part.text)) break
      if (part.start !== start && (urlIndexAt(part.start) >= 0 || part.width >= 2)) break
      if (part.start === start && urlIndexAt(part.start) >= 0) break
      width += part.width
      end = part.end
      index += 1
    }
    // 理论上至少吃掉 current（前面三个分支已排除 space / url / wide）。
    if (width === 0) {
      width = current.width
      end = current.end
      index += 1
    }
    units.push({ kind: 'word', start, end, width, text: text.slice(start, end) })
  }
  return units
}

interface WrapState {
  lines: WrapRange[]
  currentStart: number
  currentEnd: number
  currentWidth: number
  /** 当前行是否已有非空白内容（只有行首缩进空白时为 false）。 */
  currentHasText: boolean
}

function appendToLine(
  state: WrapState,
  start: number,
  end: number,
  width: number,
  hasText: boolean,
): void {
  if (state.currentStart < 0) {
    state.currentStart = start
    state.currentEnd = end
    state.currentWidth = width
    state.currentHasText = hasText
    return
  }
  state.currentEnd = end
  state.currentWidth += width
  if (hasText) state.currentHasText = true
}

function closeLine(state: WrapState): void {
  if (state.currentStart < 0) return
  state.lines.push({ start: state.currentStart, end: state.currentEnd })
  state.currentStart = -1
  state.currentEnd = -1
  state.currentWidth = 0
  state.currentHasText = false
}

/** 把一个超宽单元按字素拆开，尽量填满当前行（通常只有行首缩进场景会续着当前行）。 */
function packUnit(
  state: WrapState,
  unit: WrapUnit,
  maxWidth: number,
  hasText: boolean,
): void {
  for (const part of splitGraphemes(unit.text)) {
    const start = unit.start + part.start
    const end = unit.start + part.end
    if (state.currentStart >= 0 && state.currentWidth + part.width <= maxWidth) {
      appendToLine(state, start, end, part.width, hasText)
      continue
    }
    if (state.currentStart >= 0) closeLine(state)
    // 单个字素比整行还宽也独占一行，绝不劈开。
    appendToLine(state, start, end, part.width, hasText)
  }
}

/** 把一个逻辑行折成若干物理行的局部 UTF-16 区间。 */
function wrapLogicalRanges(text: string, widthInput: number): WrapRange[] {
  if (text === '') return [{ start: 0, end: 0 }]
  const maxWidth = normalizeWidth(widthInput)
  const units = buildUnits(text)
  const state: WrapState = {
    lines: [],
    currentStart: -1,
    currentEnd: -1,
    currentWidth: 0,
    currentHasText: false,
  }

  let pendingStart = -1
  let pendingEnd = -1
  let pendingWidth = 0
  const pushPending = (): void => {
    if (pendingWidth <= 0) return
    appendToLine(state, pendingStart, pendingEnd, pendingWidth, false)
    pendingStart = -1
    pendingEnd = -1
    pendingWidth = 0
  }
  const clearPending = (): void => {
    pendingStart = -1
    pendingEnd = -1
    pendingWidth = 0
  }

  for (const unit of units) {
    if (unit.kind === 'space') {
      if (state.currentStart < 0) {
        // 行首空白（缩进）保留。
        if (unit.width <= maxWidth) {
          appendToLine(state, unit.start, unit.end, unit.width, false)
        } else {
          packUnit(state, unit, maxWidth, false)
        }
      } else {
        // 词间空白先挂起：只有下一段内容也确实放得下才落行，避免行尾拖空格。
        if (pendingStart < 0) pendingStart = unit.start
        pendingEnd = unit.end
        pendingWidth += unit.width
      }
      continue
    }

    if (unit.width <= maxWidth) {
      if (state.currentStart < 0) {
        appendToLine(state, unit.start, unit.end, unit.width, true)
        continue
      }
      if (state.currentWidth + pendingWidth + unit.width <= maxWidth) {
        pushPending()
        appendToLine(state, unit.start, unit.end, unit.width, true)
        continue
      }
      // 放不下：若当前行只有行首缩进，则把词按字素续着填，避免产出纯空白行。
      clearPending()
      if (!state.currentHasText) {
        packUnit(state, unit, maxWidth, true)
      } else {
        closeLine(state)
        appendToLine(state, unit.start, unit.end, unit.width, true)
      }
      continue
    }

    // 单元本身比整行还宽：URL / 长词 / 宽字素（width=1）只能按字素硬拆。
    clearPending()
    if (state.currentStart >= 0 && state.currentHasText) closeLine(state)
    packUnit(state, unit, maxWidth, true)
  }

  if (pendingWidth > 0) {
    // 行尾空白：放得下就留在本行，放不下就按折行边界丢弃。
    if (state.currentStart >= 0 && state.currentWidth + pendingWidth <= maxWidth) {
      appendToLine(state, pendingStart, pendingEnd, pendingWidth, false)
    }
    clearPending()
  }
  closeLine(state)
  if (state.lines.length === 0) state.lines.push({ start: 0, end: 0 })
  return state.lines
}

/** 按局部 UTF-16 区间切出带样式的片段；空区间返回 `[]`（空行约定）。 */
function sliceLogicalLine(line: LogicalLine, rangeStart: number, rangeEnd: number): StyledSpan[] {
  if (rangeStart >= rangeEnd) return []
  const out: StyledSpan[] = []
  for (const piece of line.pieces) {
    const start = Math.max(rangeStart, piece.start)
    const end = Math.min(rangeEnd, piece.end)
    if (start >= end) continue
    const text = piece.text.slice(start - piece.start, end - piece.start)
    if (text === '') continue
    out.push({ ...piece.style, text })
  }
  return out
}

/**
 * 把带样式的逻辑行按显示宽度折成物理行，并附带每行在源文本里的 UTF-16 起止偏移。
 *
 * 行数估算（`estimateLines`）取 `.length` 即可；选区映射用 `sourceStart/sourceEnd`
 * 与 `plainTextOfLine` 对应。空输入返回 `[]`（0 行）。
 */
export function semanticLines(input: string | StyledSpan[], width: number): SemanticLine[] {
  const spans: readonly StyledSpan[] = typeof input === 'string' ? [{ text: input }] : input
  const logicalLines = buildLogicalLines(spans)
  const out: SemanticLine[] = []
  for (const logical of logicalLines) {
    for (const range of wrapLogicalRanges(logical.text, width)) {
      out.push({
        spans: sliceLogicalLine(logical, range.start, range.end),
        sourceStart: logical.sourceStart + range.start,
        sourceEnd: logical.sourceStart + range.end,
      })
    }
  }
  return out
}

/**
 * 按显示宽度折行，返回物理行数组；每行是保留原样式的 spans。
 *
 * 空输入返回 `[]`（0 行）；空行用 `[]` 表示；折行边界空白丢弃。样式对象是浅拷贝，
 * `link` / `code` 等额外字段原样保留。
 */
export function wrapSpans(spans: StyledSpan[], width: number): StyledSpan[][] {
  return semanticLines(spans, width).map((line) => line.spans)
}

/** 一行 spans 的纯文本。 */
export function plainTextOfLine(spans: readonly StyledSpan[]): string {
  let text = ''
  for (const span of spans) {
    if (typeof span.text === 'string') text += span.text
  }
  return text
}

/**
 * 折行结果的纯文本。
 *
 * 传物理行数组（`StyledSpan[][]`）时逐行拼接、用 `\n` 连起来；传单行 spans 时等价于
 * `plainTextOfLine`（方便调用方少写一层判断）。
 */
export function wrappedLineText(
  input: readonly (readonly StyledSpan[])[] | readonly StyledSpan[],
): string {
  if (input.length === 0) return ''
  const first = input[0]
  if (Array.isArray(first)) {
    return (input as readonly (readonly StyledSpan[])[])
      .map((line) => plainTextOfLine(line))
      .join('\n')
  }
  return plainTextOfLine(input as readonly StyledSpan[])
}

/**
 * 物理行内文本偏移（UTF-16，相对 `plainTextOfLine`）→ 源文本绝对偏移。
 * 越界值自动夹到 `[0, 该行文本长度]`。
 */
export function sourceOffset(line: SemanticLine, textOffset: number): number {
  const text = plainTextOfLine(line.spans)
  const safe = Number.isFinite(textOffset) ? Math.trunc(textOffset) : 0
  return line.sourceStart + Math.max(0, Math.min(text.length, safe))
}

/** `clipToWidth` 的省略号选项：布尔等价于 `{ ellipsis: true }`，或自定义省略标记。 */
export interface ClipToWidthOptions {
  /** 截断时是否补省略标记（默认 false）。 */
  ellipsis?: boolean
  /** 省略标记，默认 `…`。 */
  marker?: string
}

/**
 * 按显示宽度硬截单行（字素不劈开）。
 *
 * 默认直接截断；第三参传 `true` 或 `{ ellipsis: true }` 时预留标记宽度并在末尾补 `…`。
 * `width <= 0` 返回空串；整行放得下时原样返回。
 */
export function clipToWidth(
  text: string,
  width: number,
  options?: boolean | ClipToWidthOptions,
): string {
  const limit = Number.isFinite(width) ? Math.floor(width) : 0
  if (limit <= 0) return ''
  const graphemes = splitGraphemes(text)
  const totalWidth = graphemes.reduce((sum, part) => sum + part.width, 0)
  if (totalWidth <= limit) return text

  const useEllipsis = typeof options === 'boolean' ? options : (options?.ellipsis ?? false)
  const marker =
    typeof options === 'object' && options !== null && options.marker !== undefined
      ? options.marker
      : '…'

  if (!useEllipsis) {
    let used = 0
    let end = 0
    for (const part of graphemes) {
      if (used + part.width > limit) break
      used += part.width
      end = part.end
    }
    return text.slice(0, end)
  }

  const markerWidth = splitGraphemes(marker).reduce((sum, part) => sum + part.width, 0)
  if (markerWidth > limit) {
    // 连标记都放不下：退化成不带标记的截断。
    let used = 0
    let end = 0
    for (const part of graphemes) {
      if (used + part.width > limit) break
      used += part.width
      end = part.end
    }
    return text.slice(0, end)
  }
  const budget = limit - markerWidth
  let used = 0
  let end = 0
  for (const part of graphemes) {
    if (used + part.width > budget) break
    used += part.width
    end = part.end
  }
  return `${text.slice(0, end)}${marker}`
}
