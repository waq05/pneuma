/**
 * 终端 markdown 子集解析器（0.6.58；0.7.x 扩展对齐 Codex）：
 * 把模型回答里常见的 markdown 结构解析成可直接渲染的块列表。
 *
 * 支持：标题 1–6、粗体/斜体/删除线、行内代码、链接/图片（alt 占位）、裸 URL 自动识别、
 * 无序/有序/任务列表与嵌套层级、围栏代码块、引用（多行）、表格、分割线。
 * **不做完整 CommonMark**——解析失败或没见过的语法按普通文本渲染，永远不比裸文本差。
 *
 * 纯函数、无 React 依赖；渲染在 `MarkdownView.tsx` / `markdown-layout.ts`。显示宽度一律按
 * CJK=2（`display-width.ts` 那份，与点击命中区、换行计算同源），表格列宽才会和终端对得上。
 *
 * @module dsc-tui/app/markdown
 */

import { displayWidth } from './display-width.js'

/** 行内片段：一段同样式的文字。 */
export interface MarkdownSpan {
  text: string
  bold?: boolean
  italic?: boolean
  /** 行内代码（渲染成权限蓝）。 */
  code?: boolean
  /** 删除线（GFM `~~text~~`）。 */
  strike?: boolean
  /** 下划线（扩展/占位）。 */
  underline?: boolean
  /** 链接目标。 */
  link?: string
  /** 图片地址（`![alt](src)`；文本是 alt，空 alt 给「图片」占位）。 */
  image?: string
}

export type MarkdownBlock =
  | { kind: 'heading'; level: 1 | 2 | 3 | 4 | 5 | 6; spans: MarkdownSpan[] }
  | { kind: 'paragraph'; rows: MarkdownSpan[][] }
  | {
      kind: 'list'
      ordered: boolean
      items: MarkdownSpan[][]
      /** 与 items 对齐：true 已勾选 / false 未勾选 / undefined 普通项。 */
      tasks?: Array<boolean | undefined>
      /** 与 items 对齐：嵌套层级（0 基）。 */
      levels?: number[]
    }
  | { kind: 'code'; lang: string | null; lines: string[] }
  | { kind: 'quote'; spans: MarkdownSpan[]; rows?: MarkdownSpan[][] }
  | { kind: 'table'; header: MarkdownSpan[][]; rows: MarkdownSpan[][][] }
  | { kind: 'hr' }

const URL_IN_TEXT = /(?:https?:\/\/|ftp:\/\/|file:\/\/|mailto:|www\.)[^\s<>"'`]+/gi
const URL_TRAILING = /[.,;:!?)\]}>，。；：！？）】》」』、]+$/

/** 把一段纯文本里的裸 URL 切成 link span；已有 link/code 的 base 不再二次识别。 */
function autoLink(text: string, base: Partial<MarkdownSpan>): MarkdownSpan[] {
  if (base.link !== undefined || base.code === true || base.image !== undefined) {
    return text === '' ? [] : [{ text, ...base }]
  }
  const spans: MarkdownSpan[] = []
  let last = 0
  for (const match of text.matchAll(URL_IN_TEXT)) {
    const start = match.index ?? 0
    const raw = match[0]
    const trimmed = raw.replace(URL_TRAILING, '')
    if (trimmed === '') continue
    if (start > last) spans.push({ text: text.slice(last, start), ...base })
    const url = /^www\./i.test(trimmed) ? `https://${trimmed}` : trimmed
    spans.push({ text: trimmed, ...base, link: url })
    last = start + trimmed.length
    // 被裁掉的句末标点回到后续纯文本里，不吞字
    if (trimmed.length < raw.length) {
      // 下一轮会从 last 继续扫描；这里不需要额外处理
    }
  }
  if (last === 0) return text === '' ? [] : [{ text, ...base }]
  if (last < text.length) spans.push({ text: text.slice(last), ...base })
  return spans
}

/** 行内解析：代码、图片、链接、粗体、删除线、斜体、裸 URL；递归展开嵌套样式。 */
export function parseInline(text: string, base: Partial<MarkdownSpan> = {}): MarkdownSpan[] {
  const spans: MarkdownSpan[] = []
  const pattern =
    /(?<codeFence>`+)(?<code>[^`]+?)\k<codeFence>|!\[(?<imgAlt>[^\]\n]*?)\]\((?<imgSrc>[^)\s]+?)\)|\[(?<linkText>[^\]\n]+?)\]\((?<linkUrl>[^)\s]+?)\)|\*\*(?<boldA>[\s\S]+?)\*\*|__(?<boldB>[\s\S]+?)__|~~(?<strike>[^~\n]+?)~~|\*(?<italicA>[^*\n]+?)\*|(?<![A-Za-z0-9])_(?<italicB>[^_\n]+?)_(?![A-Za-z0-9])/g
  let last = 0
  for (const match of text.matchAll(pattern)) {
    const start = match.index ?? 0
    if (start > last) spans.push(...autoLink(text.slice(last, start), base))
    const groups = match.groups ?? {}
    if (groups.code !== undefined) {
      // 行内代码里的反引号结构与 URL 都不再解析；样式叠加父级（粗体里的代码）。
      spans.push(...parseInline(groups.code, { ...base, code: true }).map((span) => ({ ...span, code: true })))
    } else if (groups.imgSrc !== undefined) {
      const alt = groups.imgAlt ?? ''
      spans.push({
        text: alt === '' ? '图片' : alt,
        ...base,
        image: groups.imgSrc,
        ...(base.image === undefined ? {} : {}),
      })
    } else if (groups.linkUrl !== undefined) {
      spans.push(...parseInline(groups.linkText ?? '', { ...base, link: groups.linkUrl }))
    } else if (groups.boldA !== undefined) {
      spans.push(...parseInline(groups.boldA, { ...base, bold: true }))
    } else if (groups.boldB !== undefined) {
      spans.push(...parseInline(groups.boldB, { ...base, bold: true }))
    } else if (groups.strike !== undefined) {
      spans.push(...parseInline(groups.strike, { ...base, strike: true }))
    } else if (groups.italicA !== undefined) {
      spans.push(...parseInline(groups.italicA, { ...base, italic: true }))
    } else if (groups.italicB !== undefined) {
      spans.push(...parseInline(groups.italicB, { ...base, italic: true }))
    }
    last = start + match[0].length
  }
  if (last < text.length) spans.push(...autoLink(text.slice(last), base))
  return spans.filter((span) => span.text !== '' || span.image !== undefined)
}

const FENCE_OPEN = /^\s*```(\S*)\s*$/
const FENCE_CLOSE = /^\s*```\s*$/
const HEADING = /^(#{1,6})\s+(.+?)\s*#*\s*$/
const HR = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/
const LIST_LINE = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/
const TASK_PREFIX = /^\[([ xX])\]\s+(.*)$/
const QUOTE = /^\s*>\s?(.*)$/
const LIST_CONT = /^\s{2,}(\S.*)$/

const isTableSeparator = (line: string): boolean =>
  /^\s*\|?[\s:|-]*-[\s:|-]*\|?\s*$/.test(line) && line.includes('-') && line.includes('|')

/** 按 | 切一行表格行（首尾竖线可省），单元格过行内解析。 */
const splitTableRow = (line: string): MarkdownSpan[][] => {
  let trimmed = line.trim()
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1)
  if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1)
  return trimmed.split('|').map((cell) => parseInline(cell.trim()))
}

/** 这行是不是某个块结构的开头（段落收集的终止条件）。 */
const isBlockStart = (line: string, next: string | undefined): boolean =>
  FENCE_OPEN.test(line) ||
  HEADING.test(line) ||
  HR.test(line) ||
  LIST_LINE.test(line) ||
  QUOTE.test(line) ||
  (line.includes('|') && next !== undefined && isTableSeparator(next))

/** 列表缩进层级：两空格一级（tab 视作 4 空格），夹到 0–8 防止恶意缩进撑爆版面。 */
const listLevel = (indent: string): number => {
  const expanded = indent.replace(/\t/g, '    ').length
  return Math.max(0, Math.min(8, Math.floor(expanded / 2)))
}

/** 解析一个列表块（含任务项与嵌套层级）；返回 [块, 新下标]。 */
function parseList(lines: string[], start: number): [MarkdownBlock, number] {
  const first = LIST_LINE.exec(lines[start] ?? '')
  const ordered = first !== null && /^\d/.test(first[2] ?? '')
  const items: MarkdownSpan[][] = []
  const tasks: Array<boolean | undefined> = []
  const levels: number[] = []
  let index = start
  while (index < lines.length) {
    const line = lines[index] ?? ''
    const match = LIST_LINE.exec(line)
    if (match !== null) {
      const level = listLevel(match[1] ?? '')
      const raw = match[3] ?? ''
      const task = TASK_PREFIX.exec(raw)
      if (task !== null) {
        items.push(parseInline(task[2] ?? ''))
        tasks.push(task[1]?.toLowerCase() === 'x')
      } else {
        items.push(parseInline(raw))
        tasks.push(undefined)
      }
      levels.push(level)
      index += 1
      continue
    }
    const cont = LIST_CONT.exec(line)
    if (cont !== null && items.length > 0) {
      items[items.length - 1]!.push({ text: ` ${cont[1] ?? ''}` })
      index += 1
      continue
    }
    break
  }
  const hasTasks = tasks.some((task) => task !== undefined)
  const hasLevels = levels.some((level) => level > 0)
  const block: MarkdownBlock = {
    kind: 'list',
    ordered,
    items,
    ...(hasTasks ? { tasks } : {}),
    ...(hasLevels ? { levels } : {}),
  }
  return [block, index]
}

export function parseMarkdown(source: string): MarkdownBlock[] {
  const lines = source.replace(/\r\n?/g, '\n').split('\n')
  const blocks: MarkdownBlock[] = []
  let index = 0
  while (index < lines.length) {
    const line = lines[index] ?? ''
    if (line.trim() === '') {
      index += 1
      continue
    }
    const fence = FENCE_OPEN.exec(line)
    if (fence !== null) {
      const body: string[] = []
      index += 1
      while (index < lines.length && !FENCE_CLOSE.test(lines[index] ?? '')) {
        body.push(lines[index] ?? '')
        index += 1
      }
      index += 1 // 吃掉闭合围栏（没闭合也照收）
      blocks.push({ kind: 'code', lang: fence[1] === '' ? null : fence[1], lines: body })
      continue
    }
    const heading = HEADING.exec(line)
    if (heading !== null) {
      const depth = Math.max(1, Math.min(6, heading[1]?.length ?? 1))
      const level = depth as 1 | 2 | 3 | 4 | 5 | 6
      blocks.push({ kind: 'heading', level, spans: parseInline(heading[2] ?? '') })
      index += 1
      continue
    }
    if (HR.test(line)) {
      blocks.push({ kind: 'hr' })
      index += 1
      continue
    }
    if (line.includes('|') && isTableSeparator(lines[index + 1] ?? '')) {
      const rows = [splitTableRow(line)]
      index += 2
      while (index < lines.length && (lines[index] ?? '').includes('|') && (lines[index] ?? '').trim() !== '') {
        rows.push(splitTableRow(lines[index] ?? ''))
        index += 1
      }
      blocks.push({ kind: 'table', header: rows.shift() ?? [], rows })
      continue
    }
    if (LIST_LINE.test(line)) {
      const [block, next] = parseList(lines, index)
      blocks.push(block)
      index = next
      continue
    }
    const quote = QUOTE.exec(line)
    if (quote !== null) {
      const rows: MarkdownSpan[][] = []
      while (index < lines.length) {
        const q = QUOTE.exec(lines[index] ?? '')
        if (q === null) break
        rows.push(parseInline(q[1] ?? ''))
        index += 1
      }
      blocks.push({
        kind: 'quote',
        spans: rows.flat().length > 0 ? rows.flat() : [],
        rows,
      })
      continue
    }
    // 段落：连续的普通行收进一个块（块内逐行渲染，模型少有硬换行，各终端自己 wrap）
    const rows: string[] = [line]
    index += 1
    while (
      index < lines.length &&
      (lines[index] ?? '').trim() !== '' &&
      !isBlockStart(lines[index] ?? '', lines[index + 1])
    ) {
      rows.push(lines[index] ?? '')
      index += 1
    }
    blocks.push({ kind: 'paragraph', rows: rows.map((row) => parseInline(row)) })
  }
  return blocks
}

/** 按显示宽度补空格到指定列数（超宽截断加省略号）。 */
export function padCell(text: string, width: number): string {
  const current = displayWidth(text)
  if (current > width) return `${trimToWidth(text, width - 1)}…`
  return `${text}${' '.repeat(width - current)}`
}

const trimToWidth = (text: string, width: number): string => {
  let out = ''
  let used = 0
  for (const char of text) {
    const w = displayWidth(char)
    if (used + w > width) break
    out += char
    used += w
  }
  return out
}
