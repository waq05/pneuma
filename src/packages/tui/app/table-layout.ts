/**
 * Markdown 表格列宽算法、渲染与复制（纯模块，不碰 React / ink）。
 *
 * 三块能力：
 * 1. `parseTableBlock`：解析管道表格（首尾竖线可省、`\|` 转义、对齐分隔行 `:--` / `--:` /
 *    `:--:`），并把各行列数补齐成矩形（列数取表头 / 分隔行 / 所有数据的最大值，不丢列）；
 * 2. `allocateColumnWidths`：按 `displayWidth`（CJK=2）算自然列宽，每列不小于最小宽，超出
 *    可用宽度时对最宽列做迭代收缩（每次从最宽的一批列里各扣 1）；连最小宽都放不下时
 *    返回 `[]` 表示需要降级；
 * 3. `renderTableSpans`：能放下就画框线表（对齐、单元格按显示宽度折行、主题着色）；
 *    放不下就转置成 key-value 行（`表头: 值`），每行都不超过目标宽度。
 *
 * 复制用 `tableToTsv` / `tableCopyText`：把表格（或行矩阵）补成矩形，用 `\t` 分列、`\n`
 * 分行；单元格里的换行 / 制表符替换成空格，避免破坏剪贴板的行列结构。
 *
 * @module dsc-tui/app/table-layout
 */
import { displayWidth, splitDisplayGraphemes } from './display-width.js'
import { plainTextOfLine, wrapSpans, type StyledSpan } from './line-model.js'
import { themeByName, type ThemeTokens } from './theme-presets.js'

export type TableAlign = 'left' | 'center' | 'right'

export interface ParsedTable {
  header: string[]
  rows: string[][]
  /** 每列对齐方式（长度与列数一致，缺省 left）。 */
  aligns: TableAlign[]
}

export interface TableRenderLine {
  spans: StyledSpan[]
  /** 本行纯文本（不含 SGR；等于 spans 文本拼接）。 */
  text: string
}

/** 表格边框 / 表头 / 正文色（可只传其中几项）。 */
export interface TableThemeColors {
  border?: string
  header?: string
  text?: string
}

/** 主题输入：主题名、完整 ThemeTokens，或直接给颜色对象。 */
export type TableThemeInput = string | ThemeTokens | TableThemeColors

export const MIN_COLUMN_WIDTH = 3
export const DEFAULT_MIN_COLUMN_WIDTH = MIN_COLUMN_WIDTH

export interface AllocateColumnWidthsOptions {
  /** 每列最小内容宽；缺省 3。 */
  minColumnWidth?: number
  /** 每列最大内容宽；缺省不限制。 */
  maxColumnWidth?: number
}

export interface TableCopyOptions {
  /** 复制解析后的表格时是否带表头行；缺省 true（行矩阵忽略此项）。 */
  includeHeader?: boolean
  /** 末尾是否补一个换行；缺省 false。 */
  trailingNewline?: boolean
}

// ── 解析 ────────────────────────────────────────────────────────────────────

/** 位置上的字符是否被奇数个反斜杠转义（`\|` 是字面量，`\\|` 是分隔符）。 */
function isEscapedAt(text: string, index: number): boolean {
  let backslashes = 0
  for (let at = index - 1; at >= 0 && text[at] === '\\'; at -= 1) backslashes += 1
  return backslashes % 2 === 1
}

/** 这一行里有没有未转义的 `|`。 */
function hasUnescapedPipe(line: string): boolean {
  for (let index = 0; index < line.length; index += 1) {
    if (line[index] === '|' && !isEscapedAt(line, index)) return true
  }
  return false
}

/**
 * 切一行表格单元格：首尾未转义的竖线可省，`\|` 还原成字面 `|`，其它反斜杠原样保留。
 * 每个单元格 trim。空行返回 `[]`。
 */
export function splitTableRow(line: string): string[] {
  let text = line.trim()
  if (text === '') return []
  if (text.startsWith('|')) text = text.slice(1)
  if (text.endsWith('|') && !isEscapedAt(text, text.length - 1)) {
    text = text.slice(0, -1)
  }
  const cells: string[] = []
  let current = ''
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!
    if (char === '\\' && text[index + 1] === '|') {
      current += '|'
      index += 1
      continue
    }
    if (char === '|' && !isEscapedAt(text, index)) {
      cells.push(current.trim())
      current = ''
      continue
    }
    current += char
  }
  cells.push(current.trim())
  return cells
}

/** 把单个分隔行单元格解析成对齐方式；不合法返回 null。 */
function alignOfSeparatorCell(cell: string): TableAlign | null {
  if (!/^:?-+:?$/.test(cell)) return null
  const left = cell.startsWith(':')
  const right = cell.endsWith(':')
  if (left && right) return 'center'
  if (right) return 'right'
  return 'left'
}

/** 解析分隔行：必须带未转义管道，且每格都是 `:?-+:?`。 */
function parseSeparatorAligns(line: string): TableAlign[] | null {
  if (!hasUnescapedPipe(line)) return null
  const cells = splitTableRow(line)
  if (cells.length === 0) return null
  const aligns: TableAlign[] = []
  for (const cell of cells) {
    const align = alignOfSeparatorCell(cell)
    if (align === null) return null
    aligns.push(align)
  }
  return aligns
}

/**
 * 解析一个管道表格块。
 *
 * 接受整段字符串或行数组：跳过开头空行，第一行是表头、第二行必须是对齐分隔行；后续
 * 带未转义 `|` 的非空行算数据行，遇到空行 / 无管道行结束。列数取表头、分隔行与所有
 * 数据行的最大值，缺的单元格补空串，多出来的列保留（保持矩形、不丢数据）。
 * 不是表格返回 `null`。
 */
export function parseTableBlock(input: string | readonly string[]): ParsedTable | null {
  const lines =
    typeof input === 'string'
      ? input.replace(/\r\n?/g, '\n').split('\n')
      : input.map((line) => line.replace(/\r$/, ''))
  let start = 0
  while (start < lines.length && (lines[start] ?? '').trim() === '') start += 1
  const headerLine = lines[start]
  const separatorLine = lines[start + 1]
  if (headerLine === undefined || separatorLine === undefined) return null
  const headerCells = splitTableRow(headerLine)
  if (headerCells.length === 0) return null
  const aligns = parseSeparatorAligns(separatorLine)
  if (aligns === null) return null

  const rawRows: string[][] = []
  for (let index = start + 2; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    if (line.trim() === '' || !hasUnescapedPipe(line)) break
    rawRows.push(splitTableRow(line))
  }

  let columnCount = Math.max(headerCells.length, aligns.length)
  for (const row of rawRows) columnCount = Math.max(columnCount, row.length)
  if (columnCount === 0) return null
  const padRow = (row: readonly string[]): string[] =>
    Array.from({ length: columnCount }, (_, column) => row[column] ?? '')
  const normalizedAligns = Array.from(
    { length: columnCount },
    (_, column) => aligns[column] ?? 'left',
  )
  return {
    header: padRow(headerCells),
    rows: rawRows.map(padRow),
    aligns: normalizedAligns,
  }
}

// ── 列宽分配 ────────────────────────────────────────────────────────────────

/** 表格框线 / 单元格两侧留白总开销：n 列时 = n * 3 + 1（外框 + 每列 padding + 列间竖线）。 */
export function tableFrameWidth(columnCount: number): number {
  if (!Number.isFinite(columnCount) || columnCount <= 0) return 0
  return Math.floor(columnCount) * 3 + 1
}

/** 单元格内制表符按 8 列制表位展开成空格：表格列宽与绝对列无关，渲染才不歪。 */
function expandCellTabs(text: string): string {
  if (!text.includes('\t')) return text
  let out = ''
  let column = 0
  for (const segment of splitDisplayGraphemes(text)) {
    if (segment === '\t') {
      const spaces = 8 - (column % 8)
      out += ' '.repeat(spaces)
      column += spaces
    } else {
      out += segment
      column += displayWidth(segment)
    }
  }
  return out
}

/** 一个单元格的自然宽度（多行取最宽一行）。 */
function cellNaturalWidth(cell: string): number {
  if (cell === '') return 0
  let max = 0
  for (const line of expandCellTabs(cell).replace(/\r\n?/g, '\n').split('\n')) {
    max = Math.max(max, displayWidth(line))
  }
  return max
}

/**
 * 分配各列内容宽（不含每列左右 padding 与框线；总表宽 = sum(widths) + tableFrameWidth(n)）。
 *
 * - 自然宽按所有行里的最宽单元格（显示宽度，CJK=2）算，且不小于最小宽；
 * - 总宽超出 `availableWidth` 时迭代收缩：每轮找当前最宽且高于最小宽的列，从这批列里
 *   各扣 1，直到刚好放得下（扣不满一轮时从左到右依次扣）；
 * - 连最小宽 + 框线都放不下时返回 `[]`，调用方据此转置 / key-value 降级。
 * - `aligns` 不影响列宽，保留在签名里与表格结构对齐。
 */
export function allocateColumnWidths(
  cells: readonly (readonly string[])[],
  aligns: readonly TableAlign[],
  availableWidth: number,
  options: AllocateColumnWidthsOptions = {},
): number[] {
  void aligns
  let columnCount = 0
  for (const row of cells) columnCount = Math.max(columnCount, row.length)
  if (columnCount === 0) return []

  const minRequested =
    options.minColumnWidth !== undefined && Number.isFinite(options.minColumnWidth)
      ? Math.max(1, Math.floor(options.minColumnWidth))
      : MIN_COLUMN_WIDTH
  const maxRequested =
    options.maxColumnWidth !== undefined && Number.isFinite(options.maxColumnWidth)
      ? Math.max(1, Math.floor(options.maxColumnWidth))
      : Number.POSITIVE_INFINITY
  const minWidth = Math.min(minRequested, maxRequested)
  const maxWidth = Math.max(minWidth, maxRequested)

  const natural = new Array<number>(columnCount).fill(0)
  for (const row of cells) {
    for (let column = 0; column < row.length; column += 1) {
      const width = cellNaturalWidth(row[column] ?? '')
      if (width > (natural[column] ?? 0)) natural[column] = width
    }
  }
  const widths = natural.map((width) =>
    Math.min(maxWidth, Math.max(minWidth, width)),
  )

  const available = Number.isFinite(availableWidth) ? Math.floor(availableWidth) : 0
  const budget = available - tableFrameWidth(columnCount)
  if (budget < columnCount * minWidth) return []

  let total = widths.reduce((sum, width) => sum + width, 0)
  while (total > budget) {
    let widest = minWidth
    for (const width of widths) {
      if (width > widest) widest = width
    }
    if (widest <= minWidth) break
    const candidates: number[] = []
    for (let column = 0; column < widths.length; column += 1) {
      if (widths[column] === widest && (widths[column] ?? 0) > minWidth) candidates.push(column)
    }
    if (candidates.length === 0) break
    const excess = total - budget
    if (excess >= candidates.length) {
      for (const column of candidates) {
        widths[column] = (widths[column] ?? minWidth) - 1
      }
      total -= candidates.length
    } else {
      for (let step = 0; step < excess; step += 1) {
        const column = candidates[step]!
        widths[column] = (widths[column] ?? minWidth) - 1
      }
      total -= excess
    }
  }
  return widths
}

// ── 渲染 ────────────────────────────────────────────────────────────────────

interface ResolvedTableColors {
  border?: string
  header?: string
  text?: string
}

function resolveTableColors(theme: TableThemeInput | undefined): ResolvedTableColors {
  if (theme === undefined) return {}
  if (typeof theme === 'string') {
    const tokens = themeByName(theme)
    return {
      border: tokens.palette.border,
      header: tokens.palette.accent,
      text: tokens.palette.text,
    }
  }
  if ('palette' in theme && theme.palette !== undefined) {
    const palette = theme.palette
    return {
      border: palette.border,
      header: palette.accent ?? palette.permission,
      text: palette.text,
    }
  }
  const direct = theme as TableThemeColors
  return { border: direct.border, header: direct.header, text: direct.text }
}

function wrapPlainLines(text: string, width: number): string[] {
  if (text === '') return ['']
  const rows = wrapSpans([{ text }], Math.max(1, width))
  if (rows.length === 0) return ['']
  return rows.map((row) => plainTextOfLine(row))
}

function cellLinesOf(cell: string, width: number): string[] {
  if (cell === '') return ['']
  const rows = wrapSpans([{ text: expandCellTabs(cell) }], Math.max(1, width))
  if (rows.length === 0) return ['']
  return rows.map((row) => plainTextOfLine(row))
}

function borderLine(
  left: string,
  middle: string,
  right: string,
  widths: readonly number[],
  style: Partial<StyledSpan>,
): TableRenderLine {
  const text = left + widths.map((width) => '─'.repeat(width + 2)).join(middle) + right
  return { spans: [{ ...style, text }], text }
}

function renderFramedRow(
  cells: readonly string[],
  widths: readonly number[],
  aligns: readonly TableAlign[],
  bold: boolean,
  colors: ResolvedTableColors,
): TableRenderLine[] {
  const borderStyle: Partial<StyledSpan> =
    colors.border === undefined ? {} : { color: colors.border }
  const contentStyle: Partial<StyledSpan> = bold
    ? {
        bold: true,
        ...(colors.header === undefined ? {} : { color: colors.header }),
      }
    : colors.text === undefined
      ? {}
      : { color: colors.text }

  const wrapped = widths.map((width, column) => cellLinesOf(cells[column] ?? '', width))
  const rowHeight = Math.max(1, ...wrapped.map((lines) => lines.length))
  const out: TableRenderLine[] = []
  for (let lineIndex = 0; lineIndex < rowHeight; lineIndex += 1) {
    const spans: StyledSpan[] = []
    let text = ''
    const pushSpan = (part: string, style: Partial<StyledSpan>): void => {
      if (part === '') return
      spans.push({ ...style, text: part })
      text += part
    }
    pushSpan('│', borderStyle)
    for (let column = 0; column < widths.length; column += 1) {
      const width = widths[column] ?? 0
      const content = wrapped[column]?.[lineIndex] ?? ''
      const align = aligns[column] ?? 'left'
      const pad = Math.max(0, width - displayWidth(content))
      let lead = 0
      let trail = pad
      if (align === 'right') {
        lead = pad
        trail = 0
      } else if (align === 'center') {
        lead = Math.floor(pad / 2)
        trail = pad - lead
      }
      // 每个单元格：左空格 + 对齐前导空格 + 内容 + 对齐尾随空格 + 右空格 + 竖线。
      pushSpan(' ', borderStyle)
      pushSpan(' '.repeat(lead), borderStyle)
      pushSpan(content, contentStyle)
      pushSpan(' '.repeat(trail), borderStyle)
      pushSpan(' ', borderStyle)
      pushSpan('│', borderStyle)
    }
    out.push({ spans, text })
  }
  return out
}

function renderDegradedTable(
  table: ParsedTable,
  available: number,
  colors: ResolvedTableColors,
): TableRenderLine[] {
  const columnCount = Math.max(
    table.header.length,
    table.aligns.length,
    ...table.rows.map((row) => row.length),
  )
  if (columnCount === 0) return []
  const headerStyle: Partial<StyledSpan> = {
    bold: true,
    ...(colors.header === undefined ? {} : { color: colors.header }),
  }
  const textStyle: Partial<StyledSpan> =
    colors.text === undefined ? {} : { color: colors.text }
  const labelOf = (column: number): string => {
    const header = table.header[column]
    return header !== undefined && header !== '' ? header : `列${String(column + 1)}`
  }
  const out: TableRenderLine[] = []

  if (table.rows.length === 0) {
    const labels = Array.from({ length: columnCount }, (_, column) => labelOf(column))
    for (const line of wrapPlainLines(labels.join(' · '), available)) {
      out.push({ spans: [{ ...headerStyle, text: line }], text: line })
    }
    return out
  }

  for (const row of table.rows) {
    for (let column = 0; column < columnCount; column += 1) {
      const label = labelOf(column)
      const value = row[column] ?? ''
      const prefix = `${label}: `
      const prefixWidth = displayWidth(prefix)
      if (prefixWidth >= available) {
        // 连「键: 」都放不下：整段按普通文本折行，不再硬留缩进。
        const merged = value === '' ? prefix.trimEnd() : `${prefix}${value}`
        for (const line of wrapPlainLines(merged, available)) {
          out.push({ spans: [{ ...textStyle, text: line }], text: line })
        }
        continue
      }
      const valueWidth = Math.max(1, available - prefixWidth)
      const valueLines = value === '' ? [''] : wrapPlainLines(value, valueWidth)
      valueLines.forEach((valueLine, index) => {
        const lead = index === 0 ? prefix : ' '.repeat(prefixWidth)
        const text = `${lead}${valueLine}`
        const spans: StyledSpan[] = []
        if (index === 0) spans.push({ ...headerStyle, text: prefix })
        else if (lead !== '') spans.push({ ...textStyle, text: lead })
        if (valueLine !== '') spans.push({ ...textStyle, text: valueLine })
        out.push({ spans, text })
      })
    }
  }
  return out
}

/**
 * 渲染解析后的表格。
 *
 * 宽度够就画框线表：每列按 `aligns` 左 / 中 / 右对齐，表头加粗，单元格超列宽时按显示
 * 宽度折行（行高取该行最高单元格），边框 / 表头 / 正文按 `theme` 着色（主题名会走
 * `themeByName` 回退默认主题）。宽度连最小列宽都放不下时降级为 key-value 行
 * （`表头: 值`，续行按前缀宽度缩进），保证每行显示宽度不超过 `width`。
 */
export function renderTableSpans(
  parsed: ParsedTable,
  width: number,
  theme?: TableThemeInput,
): TableRenderLine[] {
  const available = Number.isFinite(width) ? Math.max(1, Math.floor(width)) : 1
  const colors = resolveTableColors(theme)
  const cells = [parsed.header, ...parsed.rows]
  const widths = allocateColumnWidths(cells, parsed.aligns, available)
  const framedWidth =
    widths.length === 0
      ? 0
      : widths.reduce((sum, value) => sum + value, 0) + tableFrameWidth(widths.length)
  if (widths.length === 0 || framedWidth > available) {
    return renderDegradedTable(parsed, available, colors)
  }

  const aligns = parsed.aligns
  const borderStyle: Partial<StyledSpan> =
    colors.border === undefined ? {} : { color: colors.border }
  const out: TableRenderLine[] = []
  out.push(borderLine('┌', '┬', '┐', widths, borderStyle))
  out.push(...renderFramedRow(parsed.header, widths, aligns, true, colors))
  out.push(borderLine('├', '┼', '┤', widths, borderStyle))
  for (const row of parsed.rows) {
    out.push(...renderFramedRow(row, widths, aligns, false, colors))
  }
  out.push(borderLine('└', '┴', '┘', widths, borderStyle))
  return out
}

// ── 复制 ────────────────────────────────────────────────────────────────────

function sanitizeTsvCell(cell: string): string {
  return cell.replace(/\r\n?|\n/g, ' ').replace(/\t/g, ' ')
}

/**
 * 把表格转成 TSV 文本（剪贴板口径）：所有行补齐到相同列数（矩形），单元格用 `\t` 分隔、
 * 行用 `\n` 分隔；原本含换行 / 制表符的单元格替换成空格，避免行列错位。
 * 解析后的表格默认带表头（`includeHeader: false` 可去掉）；行矩阵原样当全部行。
 */
export function tableToTsv(
  table: ParsedTable | readonly (readonly string[])[],
  options: TableCopyOptions = {},
): string {
  let rows: string[][]
  if (Array.isArray(table)) {
    rows = table.map((row) => [...row])
  } else {
    const parsed = table as ParsedTable
    rows = []
    if (options.includeHeader !== false) rows.push([...parsed.header])
    for (const row of parsed.rows) rows.push([...row])
  }
  if (rows.length === 0) return ''
  let columnCount = 0
  for (const row of rows) columnCount = Math.max(columnCount, row.length)
  if (columnCount === 0) return ''
  const lines = rows.map((row) => {
    const cells: string[] = []
    for (let column = 0; column < columnCount; column += 1) {
      cells.push(sanitizeTsvCell(row[column] ?? ''))
    }
    return cells.join('\t')
  })
  const text = lines.join('\n')
  return options.trailingNewline === true ? `${text}\n` : text
}

/**
 * 复制表格文本（剪贴板入口）：字符串输入会先解析成表格，解析失败返回空串；
 * 其它行为与 `tableToTsv` 一致（矩形、`\t` 分列、`\n` 分行）。
 */
export function tableCopyText(
  table: ParsedTable | readonly (readonly string[])[] | string,
  options: TableCopyOptions = {},
): string {
  if (typeof table === 'string') {
    const parsed = parseTableBlock(table)
    if (parsed === null) return ''
    return tableToTsv(parsed, options)
  }
  return tableToTsv(table, options)
}
