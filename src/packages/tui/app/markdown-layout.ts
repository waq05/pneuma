/**
 * Markdown → 物理行布局（P0-1/P0-4 的地基）。
 *
 * 为什么不把折行交给 ink：`scroll-model.estimateLines` 与真实渲染必须共用同一份行数口径
 * （否则滚动会漂）；同时链接的 OSC 8 必须在折行之后合成、不能参与显示宽度，语法高亮也
 * 要按 token 落到物理行上。这里把 `parseMarkdown` 的块表一次性铺成 `MarkdownLine[]`：
 * 每行是带样式的 spans（已折好行），渲染层只负责把 spans 画成 `<Text>`。
 *
 * 纯函数、不引 React/ink。段落/列表/引用/表格/代码的折行都走 `line-model.wrapSpans`，
 * 行数即 `layoutMarkdown(source, width).length`——估算与渲染同源。
 *
 * @module dsc-tui/app/markdown-layout
 */
import { highlightCode } from './syntax.js'
import { renderMermaidAscii, type MermaidAsciiFailure } from './mermaid-ascii.js'
import { parseMarkdown, type MarkdownBlock, type MarkdownSpan } from './markdown.js'
import { displayWidth } from './display-width.js'
import { wrapSpans, type StyledSpan } from './line-model.js'
import { PALETTE } from './theme.js'
import { renderTableSpans, type ParsedTable } from './table-layout.js'

/** 布局输出的一行（已折行，spans 不再需要自适应宽度）。 */
export interface MarkdownLine {
  spans: StyledSpan[]
  /** 纯文本（表格列宽/宽度判断/测试断言用；不含 OSC8 与 SGR）。 */
  text: string
}

export interface MarkdownLayoutOptions {
  width: number
  /** secondary = 整块压暗（展开的思考块等）。 */
  tone?: 'body' | 'secondary'
  /** 是否渲染 OSC 8 链接（终端不支持时关掉，链接退化为文本 + `(url)` 补注）。 */
  links?: boolean
  /** 语法高亮主题名（默认 github-dark；未知回落默认）。 */
  theme?: string
}

const MERMAID_FALLBACK: Record<MermaidAsciiFailure, string> = {
  'too-wide': '（终端宽度放不下这张图，退回源码；网页版可看图）',
  limit: '（图超出终端绘制上限，退回源码；网页版可看图）',
  unsupported: '（终端不支持这种图，退回源码；网页版可看图）',
}

const BASE: StyledSpan = { text: '', color: PALETTE.text }
const SECONDARY: StyledSpan = { text: '', dim: true }

function toneBase(tone: MarkdownLayoutOptions['tone']): StyledSpan {
  return tone === 'secondary' ? SECONDARY : BASE
}

function withTone(span: StyledSpan, tone: MarkdownLayoutOptions['tone']): StyledSpan {
  if (tone !== 'secondary') return span
  return { ...span, dim: true }
}

function toStyled(span: MarkdownSpan, tone: MarkdownLayoutOptions['tone'], links: boolean): StyledSpan[] {
  const base = toneBase(tone)
  if (span.image !== undefined) {
    const styled: StyledSpan = {
      ...base,
      text: `🖼 ${span.text === '' ? '图片' : span.text}`,
      ...(links && safeLink(span.image) !== null ? { link: span.image } : {}),
    }
    return [styled]
  }
  if (span.code === true) {
    return [
      withTone(
        {
          ...base,
          text: span.text,
          color: PALETTE.permission,
          bold: span.bold === true || undefined,
          italic: span.italic === true || undefined,
          code: true,
        },
        tone,
      ),
    ]
  }
  if (span.link !== undefined) {
    const url = safeLink(span.link)
    if (url === null) {
      const plain = withTone({ ...base, text: span.text, bold: span.bold === true || undefined, italic: span.italic === true || undefined, underline: span.underline === true || undefined, strike: span.strike === true || undefined }, tone)
      return [plain]
    }
    const out: StyledSpan[] = [
      withTone(
        {
          ...base,
          text: span.text,
          color: PALETTE.accent,
          underline: true,
          bold: span.bold === true || undefined,
          italic: span.italic === true || undefined,
          strike: span.strike === true || undefined,
          link: url,
        },
        tone,
      ),
    ]
    // OSC 8 不可用 / 链接文本与 URL 不同：补注 url 保住信息（终端原生超链接时藏掉）。
    if (!links && span.text !== url) {
      out.push(withTone({ ...base, text: ` (${url})`, dim: true }, tone))
    }
    return out
  }
  return [
    withTone(
      {
        ...base,
        text: span.text,
        bold: span.bold === true || undefined,
        italic: span.italic === true || undefined,
        underline: span.underline === true || undefined,
        strike: span.strike === true || undefined,
      },
      tone,
    ),
  ]
}

function spansToStyled(
  spans: readonly MarkdownSpan[],
  tone: MarkdownLayoutOptions['tone'],
  links: boolean,
): StyledSpan[] {
  return spans.flatMap((span) => toStyled(span, tone, links))
}

/** 链接安全过滤：控制字符 / 超长（>8KB） / 危险 scheme 一律不生成链接。 */
export function safeLink(url: string | undefined): string | null {
  if (typeof url !== 'string') return null
  const trimmed = url.trim()
  if (trimmed === '' || trimmed.length > 8192) return null
  // 任何控制字符（含换行、ESC、BEL、C0/C1）一律拒绝
  if (/[\u0000-\u001f\u007f-\u009f]/.test(trimmed)) return null
  if (/^(?:javascript|vbscript|data):/i.test(trimmed)) return null
  if (/^(?:https?:|mailto:|file:|\/|\.{0,2}\/|[A-Za-z]:[\\/]|#)/i.test(trimmed)) return trimmed
  // 其它 scheme（如 tel:、ftp: 等）不认；裸域名/相对路径按文本处理
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(trimmed)) return null
  return trimmed
}

/** 把一行 spans 按宽度折成若干物理行；保留空行高度（返回 [空 span] 不丢行）。 */
function wrapToLines(
  spans: StyledSpan[],
  width: number,
  fallbackBase: StyledSpan,
): MarkdownLine[] {
  const wrapped = wrapSpans(spans, Math.max(1, width))
  return wrapped.map((row) => {
    const padded = row.length === 0 ? [{ ...fallbackBase, text: ' ' }] : row
    return { spans: padded, text: padded.map((span) => span.text).join('') }
  })
}

function blankLine(tone: MarkdownLayoutOptions['tone']): MarkdownLine {
  return { spans: [{ ...toneBase(tone), text: ' ' }], text: ' ' }
}

function headingStyle(level: number, tone: MarkdownLayoutOptions['tone']): Partial<StyledSpan> {
  if (level === 1) return { color: PALETTE.accent, bold: true, underline: true }
  if (level === 2) return { color: PALETTE.permission, bold: true }
  return tone === 'secondary' ? { dim: true, bold: true } : { bold: true }
}

function prefixLines(
  lines: MarkdownLine[],
  prefix: string,
  prefixStyle: StyledSpan,
  continuation: string,
  fallbackBase: StyledSpan,
): MarkdownLine[] {
  return lines.map((line, index) => {
    const lead = index === 0 ? prefix : continuation
    const spans: StyledSpan[] = [
      { ...prefixStyle, text: lead },
      ...line.spans,
    ]
    return { spans, text: `${lead}${line.text}` }
  })
}

function layoutTable(
  block: Extract<MarkdownBlock, { kind: 'table' }>,
  width: number,
  tone: MarkdownLayoutOptions['tone'],
  _links: boolean,
): MarkdownLine[] {
  const plain = (cell: MarkdownSpan[] | undefined): string =>
    (cell ?? []).map((span) => span.text).join('')
  const parsed: ParsedTable = {
    header: block.header.map(plain),
    rows: block.rows.map((row) => row.map(plain)),
    aligns: block.header.map(() => 'left' as const),
  }
  // 列宽算法（CJK 宽、迭代收缩、超宽转 key-value 与单元格折行）统一由 table-layout 负责；
  // 行数仍由这里返回，估算与渲染共用同一份布局。
  const lines = renderTableSpans(parsed, width)
  return lines.map((line) => ({
    text: line.text,
    spans: line.spans.map((span) => ({ ...withTone(span, tone), text: span.text })),
  }))
}

function layoutCode(
  block: Extract<MarkdownBlock, { kind: 'code' }>,
  width: number,
  tone: MarkdownLayoutOptions['tone'],
  theme: string | undefined,
  links: boolean,
): MarkdownLine[] {
  if (block.lang === 'mermaid') {
    const ascii = renderMermaidAscii(block.lines.join('\n'), Math.max(8, width))
    if (ascii.ok) {
      return ascii.lines.map((line) => ({
        spans: [{ ...toneBase(tone), color: PALETTE.accent, text: line }],
        text: line,
      }))
    }
    const lines: MarkdownLine[] = [
      { spans: [{ ...toneBase(tone), text: MERMAID_FALLBACK[ascii.reason], dim: true }], text: MERMAID_FALLBACK[ascii.reason] },
    ]
    for (const line of block.lines) {
      const text = `  ${line}`
      lines.push(...wrapToLines(spansToStyled([{ text }], tone, links), width, toneBase(tone)))
    }
    return lines
  }
  const base = toneBase(tone)
  const lines: MarkdownLine[] = []
  if (block.lang !== null) {
    const text = '```' + block.lang
    lines.push({ spans: [{ ...base, text, dim: true }], text })
  }
  const highlighted = highlightCode(block.lines.join('\n'), block.lang, theme)
  if (highlighted === null) {
    for (const raw of block.lines) {
      // 代码行也按显示宽度折行（老渲染器靠 ink 自动 wrap；行数估算同源）
      const spans: StyledSpan[] = [
        { ...base, text: '  ' },
        ...spansToStyled([{ text: raw }], tone, links),
      ]
      if (raw === '') lines.push({ spans: [{ ...base, text: '  ' }], text: '  ' })
      else lines.push(...wrapToLines(spans, width, base))
    }
    return lines
  }
  // 高亮器按 \n 切出的行数与输入一致（空代码块 lines 可能为空数组）
  const rows = highlighted.length === block.lines.length ? highlighted : null
  for (let index = 0; index < block.lines.length; index += 1) {
    const raw = block.lines[index] ?? ''
    const tokens = rows?.[index]
    const body: StyledSpan[] =
      tokens === undefined || tokens.length === 0
        ? [{ ...base, text: raw }]
        : tokens.map((token) => withTone({ ...base, ...token }, tone))
    const spans: StyledSpan[] = [{ ...base, text: '  ' }, ...body]
    if (raw === '' && body.every((span) => span.text === '')) {
      lines.push({ spans: [{ ...base, text: '  ' }], text: '  ' })
    } else {
      lines.push(...wrapToLines(spans, width, base))
    }
  }
  return lines
}

function layoutList(
  block: Extract<MarkdownBlock, { kind: 'list' }>,
  width: number,
  tone: MarkdownLayoutOptions['tone'],
  links: boolean,
): MarkdownLine[] {
  const base = toneBase(tone)
  const out: MarkdownLine[] = []
  block.items.forEach((item, index) => {
    const level = block.levels?.[index] ?? 0
    const indent = '  '.repeat(level)
    const task = block.tasks?.[index]
    const marker = block.ordered ? `${index + 1}.` : '-'
    const markerStyle: StyledSpan = {
      ...base,
      color: PALETTE.permission,
      bold: true,
      ...(task === true ? { color: PALETTE.success } : {}),
      ...(task === false ? { color: PALETTE.warning } : {}),
    }
    const leadSpans: StyledSpan[] = [{ ...base, text: indent }]
    if (task !== undefined) {
      leadSpans.push({ ...markerStyle, text: `${marker} [${task ? 'x' : ' '}] ` })
    } else {
      leadSpans.push({ ...markerStyle, text: `${marker} ` })
    }
    const prefixText = leadSpans.map((span) => span.text).join('')
    const continuation = ' '.repeat(displayWidth(prefixText))
    const body = spansToStyled(item, tone, links)
    const first = [...leadSpans, ...body]
    const wrapped = wrapToLines(first, width, base)
    out.push(...prefixLines(wrapped, '', { ...base, text: '' }, continuation, base))
  })
  return out
}

function layoutQuote(
  block: Extract<MarkdownBlock, { kind: 'quote' }>,
  width: number,
  tone: MarkdownLayoutOptions['tone'],
  links: boolean,
): MarkdownLine[] {
  const base = toneBase(tone)
  const rows = block.rows ?? [block.spans]
  const out: MarkdownLine[] = []
  const prefix = '▎ '
  for (const row of rows) {
    const spans: StyledSpan[] = [
      { ...base, text: prefix, dim: true },
      ...spansToStyled(row, tone, links).map((span) => ({ ...span, italic: span.italic ?? true })),
    ]
    const wrapped = wrapToLines(spans, width, base)
    out.push(
      ...wrapped.map((line, index) => {
        if (index === 0) return line
        const lead = '  '
        return {
          spans: [{ ...base, text: lead, dim: true }, ...line.spans],
          text: `${lead}${line.text}`,
        }
      }),
    )
  }
  return out
}

/**
 * 把一份 markdown 铺成物理行。空源返回 0 行；块之间留 1 行空行（与旧 `MarkdownView`
 * 的 `gap={1}` 一致）。
 */
export function layoutMarkdown(source: string, options: MarkdownLayoutOptions): MarkdownLine[] {
  const width = Math.max(8, Math.floor(options.width))
  const tone = options.tone ?? 'body'
  const links = options.links !== false
  const blocks = parseMarkdown(source)
  if (blocks.length === 0) return []
  const out: MarkdownLine[] = []
  for (let blockIndex = 0; blockIndex < blocks.length; blockIndex += 1) {
    const block = blocks[blockIndex]!
    if (blockIndex > 0) out.push(blankLine(tone))
    const base = toneBase(tone)
    switch (block.kind) {
      case 'heading': {
        const style = headingStyle(block.level, tone)
        const styled = spansToStyled(block.spans, tone, links).map((span) => ({
          ...span,
          ...style,
          ...(span.code === true ? { color: PALETTE.permission } : {}),
        }))
        out.push(...wrapToLines(styled, width, base))
        break
      }
      case 'paragraph': {
        for (const row of block.rows) {
          out.push(...wrapToLines(spansToStyled(row, tone, links), width, base))
        }
        break
      }
      case 'list':
        out.push(...layoutList(block, width, tone, links))
        break
      case 'code':
        out.push(...layoutCode(block, width, tone, options.theme, links))
        break
      case 'quote':
        out.push(...layoutQuote(block, width, tone, links))
        break
      case 'table':
        out.push(...layoutTable(block, width, tone, links))
        break
      case 'hr': {
        const text = '─'.repeat(Math.max(1, width))
        out.push({ spans: [{ ...base, text, dim: true }], text })
        break
      }
    }
  }
  return out
}

/** 给 `markdown.ts` 的 `MarkdownBlock` 用的类型别名（避免调用方深引）。 */
export type { MarkdownBlock, MarkdownSpan }
