/**
 * append-only 终端 scrollback 输出器（非全屏 / 不依赖 Ink / 不碰备用屏）。
 *
 * 做什么：把 `TranscriptEntry` 渲染成带 ANSI SGR（真彩样式）与 OSC 8 超链接的终端行，
 * 只对**新出现的正 id 定稿条目**追加写出；live 负 id（流式尾）不落盘（`tail()` 只返回
 * 行不写）。同一条目内容事后变化时不重复输出历史，另行放进 `CommitResult.updates`
 * 交给调用方决定怎么提示。
 *
 * 渲染口径与界面组件同源：
 * - 正文 / 思考 / 系统命令输出走 `markdown-layout.layoutMarkdown`（内部复用 `syntax.highlightCode`、
 *   tone、theme 与 `line-model` 的折行，CJK 宽与链接 OSC 8 都在那一层算好）；
 * - 其它条目用 `line-model.wrapSpans` 按显示宽度折行，样式直接映射到 SGR；
 * - 无 color 时纯文本（不输出 SGR、不拼 OSC 8，链接退化为文本 + `(url)` 补注）；
 * - 所有外来文本先过 `sanitizeTerminalText`，剥掉 ANSI 转义、C0/C1 控制符与 BiDi
 *   控制符，避免模型输出 / 工具结果往终端注入控制序列。
 *
 * 写出的每个 chunk 都以 `\n` 结束；`flush()` 保留为调用方的显式落盘点（当前实现每次
 * 写出即落到注入的 `write`，内部无缓冲）。
 *
 * @module dsc-tui/app/scrollback-writer
 */
import type { ToolCallView, TranscriptEntry } from '@pneuma/runtime/contract.js'
import { sanitizeTerminalText } from './capabilities.js'
import { displayWidth } from './display-width.js'
import { clipToWidth, wrapSpans, type StyledSpan } from './line-model.js'
import { layoutMarkdown, type MarkdownLine } from './markdown-layout.js'
import { osc8Close, osc8Open } from './links.js'
import { PALETTE, STATUS_COLOR } from './theme.js'
import { worldStateLineOf } from './world-state-line.js'
import { displayTextOf } from './error-humanize.js'

/** 单条渲染选项。 */
export interface RenderEntryOptions {
  /** 是否输出 ANSI SGR / OSC 8（默认 true；false = 纯文本）。 */
  color?: boolean
  /** 是否输出 OSC 8 超链接（默认随 color；color=false 时强制关）。 */
  links?: boolean
  /** 代码块语法高亮主题名（透传给 `layoutMarkdown`）。 */
  theme?: string
  /** 思考块是否展开全文（默认 true；false 只留最后 3 行瀑布）。 */
  expandThinking?: boolean
  /** 当前时刻（ms；给子代理算耗时用，省略取 Date.now）。 */
  time?: number
}

/** scrollback 输出器配置。 */
export interface ScrollbackWriterOptions extends RenderEntryOptions {
  /** 写出回调（每个 chunk 以 `\n` 结束）。 */
  write: (chunk: string) => void
  /** 终端列宽（折行用；非有限数按 80，最小 8）。 */
  width: number
}

/** 一条已输出条目内容发生变化时，另行返回的新渲染行（不重复写历史）。 */
export interface ScrollbackUpdate {
  id: number
  /** 新内容渲染出的行（不含末尾 `\n`）。 */
  lines: string[]
}

/** 一次 `commit` 的结果。 */
export interface CommitResult {
  /** 本次新追加写出的行数（不含 `updates`）。 */
  lines: number
  /** 已输出过、但内容又变了的条目（调用方决定怎么呈现，writer 不重写历史）。 */
  updates: ScrollbackUpdate[]
}

/** scrollback 输出器句柄。 */
export interface ScrollbackWriter {
  readonly width: number
  readonly color: boolean
  /** 追加新出现的正 id 条目；返回写出的行数与变更条目的新行。 */
  commit(entries: readonly TranscriptEntry[]): CommitResult
  /** 取 live 负 id 条目的渲染行（不落盘、不记入已输出集合）。 */
  tail(entries: readonly TranscriptEntry[], maxLines?: number): string[]
  /** 写一条系统通知（`ⓘ ` 前缀，折行、净化）；返回写出的行数。 */
  writeNotice(text: string): number
  /** 显式落盘点（当前实现写出即时落到 write，无内部缓冲）。 */
  flush(): void
  /** 标记已输出集合（会话切换重放时用）。 */
  reset(): void
  /** 停止输出（之后 commit/writeNotice 都是空操作）。 */
  dispose(): void
  /** 某个条目 id 是否已经输出过。 */
  hasPublished(id: number): boolean
  /** 已输出条目 id（按首次出现顺序）。 */
  publishedIds(): number[]
}

interface RenderContext {
  width: number
  color: boolean
  links: boolean
  theme: string | undefined
  expandThinking: boolean
  time: number
}

interface PublishedState {
  entry: TranscriptEntry
  hash: number
  length: number
}

const RESET = '\x1b[0m'

/** 折行宽度归一：非有限数按 80，最小 8（与 `markdown-layout` 同口径）。 */
function normalizeWidth(width: number): number {
  if (!Number.isFinite(width)) return 80
  return Math.max(8, Math.floor(width))
}

/** 净化外来文本：剥 ANSI / C0 / C1 / BiDi，制表符按两空格展开（与显示宽度口径一致）。 */
function sanitizeText(text: string | undefined | null): string {
  if (typeof text !== 'string' || text === '') return ''
  return sanitizeTerminalText(text).replace(/\t/g, '  ')
}

/** 单行摘要用：净化后折叠空白。 */
function oneLine(text: string | undefined | null): string {
  return sanitizeText(text).replace(/\s+/g, ' ').trim()
}

function formatDuration(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return ''
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  return `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s`
}

function thinkingSeconds(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 1000) return ''
  const value = Math.floor(ms / 1000)
  return value < 60 ? `${value}s` : `${Math.floor(value / 60)}m${value % 60}s`
}

function delayLabel(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return ''
  if (ms < 1000) return `${Math.round(ms)}ms`
  return `${(ms / 1000).toFixed(1).replace(/\.0$/, '')}s`
}

function hashString(text: string): number {
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return hash >>> 0
}

function parseHexColor(value: string): [number, number, number] | null {
  const raw = value.trim()
  const long = /^#([0-9a-f]{6})$/i.exec(raw)
  if (long !== null) {
    const numeric = Number.parseInt(long[1]!, 16)
    return [(numeric >> 16) & 0xff, (numeric >> 8) & 0xff, numeric & 0xff]
  }
  const short = /^#([0-9a-f]{3})$/i.exec(raw)
  if (short !== null) {
    const part = short[1]!
    const r = Number.parseInt(`${part[0]}${part[0]}`, 16)
    const g = Number.parseInt(`${part[1]}${part[1]}`, 16)
    const b = Number.parseInt(`${part[2]}${part[2]}`, 16)
    return [r, g, b]
  }
  return null
}

function colorCode(value: string, background: boolean): string | null {
  const rgb = parseHexColor(value)
  if (rgb === null) return null
  return `${background ? 48 : 38};2;${rgb[0]};${rgb[1]};${rgb[2]}`
}

/** StyledSpan 的样式字段 → SGR 起始序列（空串表示无样式）。 */
function sgrFor(span: StyledSpan): string {
  const codes: string[] = []
  if (span.bold === true) codes.push('1')
  if (span.dim === true) codes.push('2')
  if (span.italic === true) codes.push('3')
  if (span.underline === true) codes.push('4')
  if (span.inverse === true) codes.push('7')
  if (span.strike === true) codes.push('9')
  if (typeof span.color === 'string') {
    const code = colorCode(span.color, false)
    if (code !== null) codes.push(code)
  }
  if (typeof span.background === 'string') {
    const code = colorCode(span.background, true)
    if (code !== null) codes.push(code)
  }
  return codes.length === 0 ? '' : `\x1b[0;${codes.join(';')}m`
}

/** 把一个带样式 span 渲染成终端文本（含 SGR 与完整成对的 OSC 8）。 */
function renderSpan(span: StyledSpan, ctx: RenderContext): string {
  const text = sanitizeText(span.text)
  if (text === '') return ''
  if (!ctx.color) return text
  const opener =
    ctx.links && typeof span.link === 'string' && span.link !== '' ? osc8Open(span.link) : ''
  const style = sgrFor(span)
  const body = style === '' ? text : `${style}${text}${RESET}`
  if (opener === '') return body
  return `${opener}${body}${osc8Close()}`
}

function renderSpansRow(spans: readonly StyledSpan[], ctx: RenderContext): string {
  let out = ''
  for (const span of spans) out += renderSpan(span, ctx)
  return out
}

type SpanStyle = Omit<StyledSpan, 'text'>

function span(text: string, style: SpanStyle = {}): StyledSpan {
  return { ...style, text }
}

function textWidthOf(spans: readonly StyledSpan[]): number {
  let width = 0
  for (const item of spans) width += displayWidth(item.text)
  return width
}

/** 按宽度折行一组 spans；空内容返回 `[]`。 */
function renderWrappedSpans(spans: StyledSpan[], width: number, ctx: RenderContext): string[] {
  const rows = wrapSpans(spans, Math.max(1, width))
  if (rows.length === 0) return []
  return rows.map((row) => renderSpansRow(row, ctx))
}

/** 首行带前缀、续行按前缀宽度缩进的折行渲染。 */
function renderPrefixedSpans(
  prefix: StyledSpan[],
  body: StyledSpan[],
  width: number,
  ctx: RenderContext,
): string[] {
  const prefixText = renderSpansRow(prefix, ctx)
  const prefixWidth = textWidthOf(prefix)
  const bodyWidth = Math.max(1, width - prefixWidth)
  const wrapped = wrapSpans(body, bodyWidth)
  if (wrapped.length === 0) return [prefixText]
  const indent = ' '.repeat(prefixWidth)
  return wrapped.map((row, index) => {
    if (index === 0) return `${prefixText}${renderSpansRow(row, ctx)}`
    if (row.length === 0) return ''
    return `${indent}${renderSpansRow(row, ctx)}`
  })
}

function markdownLineText(line: MarkdownLine, ctx: RenderContext): string {
  return renderSpansRow(line.spans, ctx)
}

/** markdown 正文带前缀：首行前缀，续行缩进对齐。 */
function renderMarkdownWithPrefix(
  prefix: StyledSpan[],
  source: string,
  width: number,
  tone: 'body' | 'secondary',
  ctx: RenderContext,
): string[] {
  const prefixText = renderSpansRow(prefix, ctx)
  const prefixWidth = textWidthOf(prefix)
  const bodyWidth = Math.max(8, width - prefixWidth)
  const rows = layoutMarkdown(source, {
    width: bodyWidth,
    tone,
    links: ctx.links,
    ...(ctx.theme === undefined ? {} : { theme: ctx.theme }),
  })
  if (rows.length === 0) return [prefixText]
  const indent = ' '.repeat(prefixWidth)
  return rows.map((line, index) => {
    const rendered = markdownLineText(line, ctx)
    return index === 0 ? `${prefixText}${rendered}` : `${indent}${rendered}`
  })
}

/** 单行摘要：前缀 + 按显示宽度截断的正文，整行不超过 width。 */
function summaryLine(
  prefix: string,
  text: string,
  width: number,
  prefixStyle: SpanStyle,
  bodyStyle: SpanStyle,
  ctx: RenderContext,
): string {
  const collapsed = oneLine(text)
  if (collapsed === '') return ''
  const prefixWidth = displayWidth(prefix)
  const available = Math.max(1, width - prefixWidth)
  const body = clipToWidth(collapsed, available, { ellipsis: true })
  if (body === '') return ''
  return `${renderSpan(span(prefix, prefixStyle), ctx)}${renderSpan(span(body, bodyStyle), ctx)}`
}

function oneLineOf(text: string | undefined): string {
  if (typeof text !== 'string' || text === '') return ''
  const lines = sanitizeText(text)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '')
  return lines[0] ?? ''
}

function toolStatusMeta(status: ToolCallView['status']): { glyph: string; label: string; color: string } {
  switch (status) {
    case 'preparing':
      return { glyph: '◌', label: '准备中', color: PALETTE.accent }
    case 'running':
      return { glyph: '◐', label: '执行中', color: PALETTE.accent }
    case 'done':
      return { glyph: '✓', label: '完成', color: STATUS_COLOR.done ?? PALETTE.success }
    case 'failed':
      return { glyph: '✗', label: '失败', color: STATUS_COLOR.failed ?? PALETTE.error }
    case 'aborted':
      return { glyph: '■', label: '已中断', color: STATUS_COLOR.waiting ?? PALETTE.warning }
    case 'rejected':
      return { glyph: '⊘', label: '已拒绝', color: STATUS_COLOR.failed ?? PALETTE.error }
    default:
      return { glyph: '·', label: '未知', color: PALETTE.inactive }
  }
}

/** 工具参数摘要：优先准备中的半截原文，其次从 JSON 里挑最像“动作”的字段。 */
function summarizeToolArgs(call: ToolCallView): string {
  if (call.status === 'preparing' && call.argsPreview !== undefined && call.argsPreview !== '') {
    return call.argsPreview
  }
  const raw = call.argsText ?? ''
  if (raw.trim() === '') return ''
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>
      const preferred = [
        'command',
        'cmd',
        'path',
        'file_path',
        'filePath',
        'pattern',
        'query',
        'url',
        'target',
        'name',
        'description',
        'prompt',
      ]
      for (const key of preferred) {
        const value = record[key]
        if (typeof value === 'string' && value.trim() !== '') return value
        if (Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === 'string')) {
          return value.join(' ')
        }
      }
      const entries = Object.entries(record).filter(([, value]) => value !== undefined)
      if (entries.length > 0) {
        return entries
          .slice(0, 3)
          .map(([key, value]) => `${key}=${typeof value === 'string' ? value : JSON.stringify(value)}`)
          .join(' ')
      }
    }
  } catch {
    // 参数不是合法 JSON（半截 / 纯文本）：原样压成一行给摘要。
  }
  return raw
}

function renderUser(entry: Extract<TranscriptEntry, { kind: 'user' }>, ctx: RenderContext): string[] {
  const out: string[] = []
  if (entry.compaction !== undefined) {
    const banner = `⎯ 已压缩历史 · 第 ${entry.compaction.count} 次 ⎯`
    out.push(...renderWrappedSpans([span(banner, { dim: true, color: PALETTE.inactive })], ctx.width, ctx))
  }
  if (entry.internal === true) {
    out.push(
      ...renderWrappedSpans(
        [span('⌸ 子任务状态更新', { dim: true, color: PALETTE.inactive })],
        ctx.width,
        ctx,
      ),
    )
    return out
  }
  const prefix = [span(entry.steering === true ? '❯ ↩ ' : '❯ ', { color: PALETTE.userPrompt, bold: true })]
  const source = sanitizeText(entry.text)
  const body: StyledSpan[] = source === '' ? [] : [span(source, { color: PALETTE.text })]
  out.push(...renderPrefixedSpans(prefix, body, ctx.width, ctx))
  const images = entry.images?.length ?? 0
  if (images > 0) {
    out.push(
      ...renderWrappedSpans(
        [span(`  🖼 ${images} 张图片`, { dim: true, color: PALETTE.inactive })],
        ctx.width,
        ctx,
      ),
    )
  }
  const files = entry.files?.length ?? 0
  if (files > 0) {
    out.push(
      ...renderWrappedSpans(
        [span(`  📎 ${files} 个文件`, { dim: true, color: PALETTE.inactive })],
        ctx.width,
        ctx,
      ),
    )
  }
  return out
}

function renderText(entry: Extract<TranscriptEntry, { kind: 'text' }>, ctx: RenderContext): string[] {
  const source = sanitizeText(entry.text)
  if (source === '') return []
  const rows = layoutMarkdown(source, {
    width: ctx.width,
    tone: entry.process === true ? 'secondary' : 'body',
    links: ctx.links,
    ...(ctx.theme === undefined ? {} : { theme: ctx.theme }),
  })
  return rows.map((line) => markdownLineText(line, ctx))
}

function renderThinking(
  entry: Extract<TranscriptEntry, { kind: 'thinking' }>,
  ctx: RenderContext,
): string[] {
  const seconds = thinkingSeconds(entry.durationMs)
  const label = `⚓ 思考${seconds === '' ? '' : ` · ${seconds}`}`
  const out = renderWrappedSpans(
    [span(label, { dim: true, italic: true, color: PALETTE.inactive })],
    ctx.width,
    ctx,
  )
  const source = sanitizeText(entry.text)
  if (source === '') return out
  const rows = layoutMarkdown(source, {
    width: Math.max(8, ctx.width - 4),
    tone: 'secondary',
    links: ctx.links,
    ...(ctx.theme === undefined ? {} : { theme: ctx.theme }),
  })
  const visible = ctx.expandThinking ? rows : rows.slice(-3)
  const prefix = renderSpan(span('  │ ', { dim: true, color: PALETTE.subtle }), ctx)
  for (const row of visible) out.push(`${prefix}${markdownLineText(row, ctx)}`)
  return out
}

function renderTool(entry: Extract<TranscriptEntry, { kind: 'tool' }>, ctx: RenderContext): string[] {
  const call = entry.call
  const meta = toolStatusMeta(call.status)
  const duration = formatDuration(call.durationMs)
  const name = call.name === '' ? '未知' : oneLine(call.name)
  const header: StyledSpan[] = [
    span('⚙  ', { color: PALETTE.accent }),
    span(`调用 ${name} 工具`, { color: PALETTE.text, bold: true }),
    span(` · ${meta.glyph} ${meta.label}`, { color: meta.color }),
  ]
  if (duration !== '') header.push(span(` · ${duration}`, { dim: true, color: PALETTE.inactive }))
  const out = renderWrappedSpans(header, ctx.width, ctx)

  const args = summarizeToolArgs(call)
  if (args !== '') {
    const line = summaryLine(
      '  ▸ ',
      args,
      ctx.width,
      { dim: true, color: PALETTE.subtle },
      { color: PALETTE.surfaceText },
      ctx,
    )
    if (line !== '') out.push(line)
  }
  const result = oneLineOf(call.resultText)
  if (result !== '') {
    const line = summaryLine(
      '  ↳ ',
      result,
      ctx.width,
      { dim: true, color: PALETTE.subtle },
      { color: PALETTE.inactive },
      ctx,
    )
    if (line !== '') out.push(line)
  }
  const subCalls = call.subCalls ?? []
  if (subCalls.length > 0) {
    const line = summaryLine(
      '  ↳ ',
      `${subCalls.length} 次子调用`,
      ctx.width,
      { dim: true, color: PALETTE.subtle },
      { dim: true, color: PALETTE.inactive },
      ctx,
    )
    if (line !== '') out.push(line)
  }
  if (call.change !== undefined) {
    const line = summaryLine(
      '  ✎ ',
      `${call.change.path} +${call.change.added} −${call.change.removed}`,
      ctx.width,
      { color: PALETTE.accent },
      { dim: true, color: PALETTE.inactive },
      ctx,
    )
    if (line !== '') out.push(line)
  }
  return out
}

function renderPlan(entry: Extract<TranscriptEntry, { kind: 'plan' }>, ctx: RenderContext): string[] {
  const decision = entry.plan.decision
  const stateLabel = decision === 'approved' ? '已批准' : decision === 'rejected' ? '未批准' : '待评审'
  const stateColor =
    decision === 'approved'
      ? STATUS_COLOR.done ?? PALETTE.success
      : decision === 'rejected'
        ? STATUS_COLOR.failed ?? PALETTE.error
        : STATUS_COLOR.waiting ?? PALETTE.warning
  const title = oneLine(entry.plan.title)
  const out = renderWrappedSpans(
    [
      span('📋 ', { color: PALETTE.accent }),
      span('计划 ', { color: PALETTE.text, bold: true }),
      span(title === '' ? '（无标题）' : title, { color: PALETTE.text }),
      span(` · ${stateLabel}`, { color: stateColor }),
    ],
    ctx.width,
    ctx,
  )
  const file = sanitizeText(entry.plan.file)
  if (file !== '') {
    out.push(...renderWrappedSpans([span(`  ${file}`, { dim: true, color: PALETTE.inactive })], ctx.width, ctx))
  }
  return out
}

function renderSystem(
  entry: Extract<TranscriptEntry, { kind: 'system' }>,
  ctx: RenderContext,
): string[] {
  const out: string[] = []
  if (entry.compaction !== undefined) {
    const banner = `⎯ 已压缩历史 · 第 ${entry.compaction.count} 次 ⎯`
    out.push(...renderWrappedSpans([span(banner, { dim: true, color: PALETTE.inactive })], ctx.width, ctx))
  }
  const prefixColor =
    entry.level === 'error'
      ? PALETTE.error
      : entry.command === true
        ? PALETTE.accent
        : PALETTE.inactive
  const prefix = [span('ⓘ ', { color: prefixColor, bold: entry.level === 'error' })]
  const source = sanitizeText(displayTextOf(entry))
  if (source === '') {
    out.push(...renderPrefixedSpans(prefix, [], ctx.width, ctx))
    return out
  }
  const tone = entry.command === true || entry.level === 'error' ? 'body' : 'secondary'
  out.push(...renderMarkdownWithPrefix(prefix, source, ctx.width, tone, ctx))
  return out
}

function renderTurnEnd(entry: Extract<TranscriptEntry, { kind: 'turn-end' }>, ctx: RenderContext): string[] {
  if (entry.reason === 'error') {
    return renderWrappedSpans(
      [span('✗ 过程失败', { color: STATUS_COLOR.failed ?? PALETTE.error, bold: true })],
      ctx.width,
      ctx,
    )
  }
  if (entry.reason === 'aborted') {
    return renderWrappedSpans(
      [span('⏹ 已停止', { color: STATUS_COLOR.waiting ?? PALETTE.warning })],
      ctx.width,
      ctx,
    )
  }
  return renderWrappedSpans(
    [span('✓ 本轮完成', { color: STATUS_COLOR.done ?? PALETTE.success })],
    ctx.width,
    ctx,
  )
}

function renderMaxTokens(
  _entry: Extract<TranscriptEntry, { kind: 'turn-max-tokens' }>,
  ctx: RenderContext,
): string[] {
  return renderWrappedSpans(
    [span('⚠ 输出达到长度上限，本轮被截断', { color: STATUS_COLOR.waiting ?? PALETTE.warning })],
    ctx.width,
    ctx,
  )
}

function renderModelRetry(
  entry: Extract<TranscriptEntry, { kind: 'model-retry' }>,
  ctx: RenderContext,
): string[] {
  const delay = delayLabel(entry.delayMs)
  const reason = oneLine(entry.text).slice(0, 200)
  const label = `↻ 第 ${entry.attempt}/${entry.maxRetries} 次重试${delay === '' ? '' : `（${delay} 后）`}`
  const spans: StyledSpan[] = [span(label, { color: STATUS_COLOR.waiting ?? PALETTE.warning, bold: true })]
  if (reason !== '') spans.push(span(`：${reason}`, { color: PALETTE.inactive }))
  return renderWrappedSpans(spans, ctx.width, ctx)
}

function renderChanges(entry: Extract<TranscriptEntry, { kind: 'changes' }>, ctx: RenderContext): string[] {
  const file = entry.file
  const spans: StyledSpan[] = [
    span('✎ ', { color: PALETTE.accent }),
    span(sanitizeText(file.path), { color: PALETTE.text }),
    span(` +${file.added}`, { color: STATUS_COLOR.done ?? PALETTE.success }),
    span(` −${file.removed}`, { color: STATUS_COLOR.failed ?? PALETTE.error }),
  ]
  return renderWrappedSpans(spans, ctx.width, ctx)
}

function renderTurnDiff(entry: Extract<TranscriptEntry, { kind: 'turnDiff' }>, ctx: RenderContext): string[] {
  const added = entry.files.reduce((sum, file) => sum + file.added, 0)
  const removed = entry.files.reduce((sum, file) => sum + file.removed, 0)
  const spans: StyledSpan[] = [
    span('✎ ', { color: PALETTE.accent }),
    span(`本轮改动 ${entry.files.length} 个文件（`, { color: PALETTE.text }),
    span(`+${added}`, { color: STATUS_COLOR.done ?? PALETTE.success }),
    span(' ', {}),
    span(`−${removed}`, { color: STATUS_COLOR.failed ?? PALETTE.error }),
    span('）', { color: PALETTE.text }),
  ]
  return renderWrappedSpans(spans, ctx.width, ctx)
}

function renderSubagent(
  entry: Extract<TranscriptEntry, { kind: 'subagent' }>,
  ctx: RenderContext,
): string[] {
  const sub = entry.sub
  const state =
    sub.state === 'working'
      ? '运行中'
      : sub.state === 'idle'
        ? '已完成'
        : sub.state === 'failed'
          ? '失败'
          : '已停止'
  const stateColor =
    sub.state === 'working'
      ? STATUS_COLOR.pending ?? PALETTE.accent
      : sub.state === 'idle'
        ? STATUS_COLOR.done ?? PALETTE.success
        : sub.state === 'failed'
          ? STATUS_COLOR.failed ?? PALETTE.error
          : STATUS_COLOR.waiting ?? PALETTE.warning
  const task = oneLine(sub.task)
  const elapsed =
    sub.startedAt === undefined ? undefined : (sub.finishedAt ?? ctx.time) - sub.startedAt
  const seconds = thinkingSeconds(elapsed)
  const spans: StyledSpan[] = [
    span('子代理：', { color: PALETTE.merged, bold: true }),
    span(task === '' ? '（未命名）' : task, { color: PALETTE.text }),
  ]
  if (sub.model !== undefined && sub.model !== '') {
    spans.push(span(` · ${sanitizeText(sub.model)}`, { dim: true, color: PALETTE.inactive }))
  }
  spans.push(
    span(
      ` · ${sub.rounds}轮 · ${sub.toolCalls}工具${seconds === '' ? '' : ` · ${seconds}`} · ${state}`,
      { color: stateColor, dim: sub.state !== 'working' },
    ),
  )
  const out = renderWrappedSpans(spans, ctx.width, ctx)
  if (sub.state === 'working' && sub.lastTool !== undefined) {
    const glyph = sub.lastTool.status === 'done' ? '✓ ' : sub.lastTool.status === 'failed' ? '✗ ' : ''
    const line = summaryLine(
      '  ',
      `${glyph}${sub.lastTool.name}${sub.lastTool.args === '' ? '' : ` (${sub.lastTool.args})`}`,
      ctx.width,
      { dim: true, color: PALETTE.subtle },
      { color: PALETTE.inactive },
      ctx,
    )
    if (line !== '') out.push(line)
  }
  for (const raw of (sub.outputLines ?? []).slice(-3)) {
    if (raw.trim() === '') continue
    const line = summaryLine(
      '  │ ',
      raw,
      ctx.width,
      { dim: true, color: PALETTE.subtle },
      { dim: true, color: PALETTE.inactive },
      ctx,
    )
    if (line !== '') out.push(line)
  }
  if (sub.state === 'failed' && sub.error !== undefined && sub.error !== '') {
    const line = summaryLine(
      '  └ ',
      sub.error,
      ctx.width,
      { color: STATUS_COLOR.failed ?? PALETTE.error },
      { color: STATUS_COLOR.failed ?? PALETTE.error },
      ctx,
    )
    if (line !== '') out.push(line)
  }
  return out
}

function renderSystemPrompt(
  entry: Extract<TranscriptEntry, { kind: 'system-prompt' }>,
  ctx: RenderContext,
): string[] {
  const prompt = entry.prompt
  const text = `⚙ 系统提示 ${sanitizeText(prompt.hash).slice(0, 8)} · ${prompt.sections.length} 段 · ${prompt.chars} 字`
  return renderWrappedSpans([span(text, { dim: true, color: PALETTE.inactive })], ctx.width, ctx)
}

function renderContextInjection(
  entry: Extract<TranscriptEntry, { kind: 'context-injection' }>,
  ctx: RenderContext,
): string[] {
  const count = entry.count === undefined || entry.count <= 1 ? '' : ` · 共 ${entry.count} 次`
  const parts = entry.parts.reduce((sum, part) => sum + part.chars, 0)
  const text = `⇢ 上下文注入 ${sanitizeText(entry.parts[0]?.kind ?? '')} · ${sanitizeText(entry.parts[0]?.source ?? '')}${entry.parts.length > 1 ? ` 等 ${entry.parts.length} 项` : ''} · ${parts} 字${count}`
  return renderWrappedSpans([span(text, { dim: true, color: PALETTE.inactive })], ctx.width, ctx)
}

function renderWorldState(
  entry: Extract<TranscriptEntry, { kind: 'world-state' }>,
  ctx: RenderContext,
): string[] {
  const text = sanitizeText(worldStateLineOf(entry))
  return renderWrappedSpans([span(text, { dim: true, color: PALETTE.inactive })], ctx.width, ctx)
}

function makeRenderContext(width: number, options: RenderEntryOptions): RenderContext {
  const color = options.color !== false
  return {
    width: normalizeWidth(width),
    color,
    links: color && options.links !== false,
    theme: options.theme,
    expandThinking: options.expandThinking !== false,
    time: options.time ?? Date.now(),
  }
}

function renderEntryWithContext(entry: TranscriptEntry, ctx: RenderContext): string[] {
  switch (entry.kind) {
    case 'user':
      return renderUser(entry, ctx)
    case 'text':
      return renderText(entry, ctx)
    case 'thinking':
      return renderThinking(entry, ctx)
    case 'tool':
      return renderTool(entry, ctx)
    case 'plan':
      return renderPlan(entry, ctx)
    case 'system':
      return renderSystem(entry, ctx)
    case 'turn-end':
      return renderTurnEnd(entry, ctx)
    case 'turn-max-tokens':
      return renderMaxTokens(entry, ctx)
    case 'model-retry':
      return renderModelRetry(entry, ctx)
    case 'changes':
      return renderChanges(entry, ctx)
    case 'turnDiff':
      return renderTurnDiff(entry, ctx)
    case 'subagent':
      return renderSubagent(entry, ctx)
    case 'system-prompt':
      return renderSystemPrompt(entry, ctx)
    case 'context-injection':
      return renderContextInjection(entry, ctx)
    case 'world-state':
      return renderWorldState(entry, ctx)
    default:
      return []
  }
}

/**
 * 把一条 `TranscriptEntry` 渲染成终端行（不含行尾 `\n`）。
 *
 * 所有条目类型都有兜底；未知 kind 返回 `[]`。`color: false` 时输出纯文本。
 */
export function renderEntryLines(
  entry: TranscriptEntry,
  width: number,
  options: RenderEntryOptions = {},
): string[] {
  return renderEntryWithContext(entry, makeRenderContext(width, options))
}

/** 创建 append-only scrollback 输出器。 */
export function createScrollbackWriter(options: ScrollbackWriterOptions): ScrollbackWriter {
  const width = normalizeWidth(options.width)
  const color = options.color !== false
  const renderOptions: RenderEntryOptions = {
    color,
    ...(options.links === undefined ? {} : { links: options.links }),
    ...(options.theme === undefined ? {} : { theme: options.theme }),
    ...(options.expandThinking === undefined ? {} : { expandThinking: options.expandThinking }),
  }
  const noticeContext: RenderContext = {
    width,
    color,
    links: color && options.links !== false,
    theme: options.theme,
    expandThinking: options.expandThinking !== false,
    time: 0,
  }
  const published = new Map<number, PublishedState>()
  let disposed = false

  const writeChunk = (chunk: string): void => {
    if (disposed || chunk === '') return
    options.write(chunk)
  }

  const commit = (entries: readonly TranscriptEntry[]): CommitResult => {
    if (disposed) return { lines: 0, updates: [] }
    const chunks: string[] = []
    const updates: ScrollbackUpdate[] = []
    const ctx = makeRenderContextFrom(renderOptions, width)
    let lineCount = 0
    for (const entry of entries) {
      if (entry === null || typeof entry !== 'object') continue
      if (typeof entry.id !== 'number' || !Number.isInteger(entry.id) || entry.id <= 0) continue
      const existing = published.get(entry.id)
      if (existing !== undefined && existing.entry === entry) continue
      const lines = renderEntryWithContext(entry, ctx)
      const joined = lines.join('\n')
      const hash = hashString(joined)
      if (existing === undefined) {
        published.set(entry.id, { entry, hash, length: joined.length })
        if (lines.length > 0) {
          chunks.push(lines.map((line) => `${line}\n`).join(''))
          lineCount += lines.length
        }
        continue
      }
      existing.entry = entry
      if (existing.hash === hash && existing.length === joined.length) continue
      existing.hash = hash
      existing.length = joined.length
      updates.push({ id: entry.id, lines })
    }
    if (chunks.length > 0) writeChunk(chunks.join(''))
    return { lines: lineCount, updates }
  }

  const tail = (entries: readonly TranscriptEntry[], maxLines = 8): string[] => {
    if (maxLines <= 0) return []
    const lines: string[] = []
    const ctx = makeRenderContextFrom(renderOptions, width)
    for (const entry of entries) {
      if (entry === null || typeof entry !== 'object') continue
      if (typeof entry.id !== 'number' || !Number.isInteger(entry.id) || entry.id >= 0) continue
      lines.push(...renderEntryWithContext(entry, ctx))
    }
    return lines.slice(-maxLines)
  }

  const writeNotice = (text: string): number => {
    if (disposed) return 0
    const source = sanitizeText(text)
    if (source.trim() === '') return 0
    const prefix: StyledSpan[] = [span('ⓘ ', { color: PALETTE.accent, bold: true })]
    const body: StyledSpan[] = [span(source, { color: PALETTE.text })]
    const lines = renderPrefixedSpans(prefix, body, width, noticeContext)
    if (lines.length === 0) return 0
    writeChunk(lines.map((line) => `${line}\n`).join(''))
    return lines.length
  }

  return {
    width,
    color,
    commit,
    tail,
    writeNotice,
    flush: () => {
      // 每次写出即时落到注入的 write；保留显式落盘点供调用方对齐接口。
    },
    reset: () => {
      published.clear()
    },
    dispose: () => {
      disposed = true
      published.clear()
    },
    hasPublished: (id: number) => published.has(id),
    publishedIds: () => [...published.keys()],
  }
}

/** 把渲染选项 + 宽度构造成一个上下文（避免每条目重复归一宽度）。 */
function makeRenderContextFrom(options: RenderEntryOptions, width: number): RenderContext {
  const color = options.color !== false
  return {
    width,
    color,
    links: color && options.links !== false,
    theme: options.theme,
    expandThinking: options.expandThinking !== false,
    time: options.time ?? Date.now(),
  }
}
