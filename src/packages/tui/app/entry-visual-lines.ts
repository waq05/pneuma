/**
 * 条目的**可选行视图**（搜索 / 选区 / 复制共用）。
 *
 * 为什么单独一层：`ChatView` 是按 Ink/yoga 组件渲染的，鼠标行号映射与「这一行是什么文字」
 * 不能反过来问 React；而搜索/拖选需要一份按内容宽度折好行的纯文本。这里按每类条目
 * 复刻**可见文字布局**（text 直接复用 `layoutMarkdown`，行数与渲染严格同源；其它条目
 * 按各自组件口径拼行），供 `transcript-selection` 与 `transcript-search` 消费。
 *
 * 纯函数、不引 React/ink。行号是条目内 0 基视觉行号；`text` 该行完整文字（含前缀/缩进）。
 *
 * @module dsc-tui/app/entry-visual-lines
 */
import type { ToolCallView, TranscriptEntry } from '@pneuma/runtime/contract.js'
import { displayTextOf } from './error-humanize.js'
import { layoutMarkdown } from './markdown-layout.js'
import { wrapSpans, type StyledSpan } from './line-model.js'
import { displayWidth } from './display-width.js'
import { selectionSpansForLine } from './transcript-selection.js'
import { worldStateLineOf } from './world-state-line.js'

export interface VisualLine {
  entryId: number
  /** 条目内 0 基视觉行号。 */
  line: number
  /** 这一行的纯文字（含引导符/缩进）。 */
  text: string
}

export interface EntryVisualOptions {
  /** 内容列宽（与视口布局宽度同源）。 */
  width: number
  /** 思考块是否展开（缺省折叠：标签 + 3 行瀑布）。 */
  expandedThinking?: boolean
  /** 工具卡是否展开。 */
  expandedTool?: boolean
  /** 是否把 `▸/▾` 可见箭头算进行尾（App 可点状态）。 */
  showAffordance?: boolean
}

const TOOL_STATUS: Record<ToolCallView['status'], string> = {
  preparing: '准备中',
  running: '执行中',
  done: '完成',
  failed: '失败',
  aborted: '已中断',
  rejected: '已拒绝',
}

const STATUS_GLYPH: Record<ToolCallView['status'], string> = {
  preparing: '◌',
  running: '◐',
  done: '✓',
  failed: '✗',
  aborted: '■',
  rejected: '⊘',
}

const fmtDuration = (ms: number | undefined): string => {
  if (ms === undefined) return ''
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  return `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s`
}

const wrapPlain = (text: string, width: number): string[] => {
  if (text === '') return ['']
  const rows = wrapSpans([{ text }], Math.max(1, width))
  if (rows.length === 0) return ['']
  return rows.map((row) => row.map((span) => span.text).join(''))
}

/** 带固定首行前缀的折行（首行 `prefix + text`，续行同宽空格缩进）。 */
function wrapPrefixed(prefix: string, text: string, width: number): string[] {
  const prefixWidth = displayWidth(prefix)
  if (text === '') return [prefix]
  const bodyWidth = Math.max(1, width - prefixWidth)
  const rows = wrapPlain(text, bodyWidth)
  const indent = ' '.repeat(prefixWidth)
  return rows.map((row, index) => `${index === 0 ? prefix : indent}${row}`)
}

/** 与 ChatView 的 `clipLine` 同口径的尾部截断（瀑布行）。 */
const clipLine = (text: string, maxWidth: number): string => {
  if (maxWidth <= 1) return ''
  let width = 0
  let index = 0
  while (index < text.length) {
    const char = String.fromCodePoint(text.codePointAt(index) ?? 0)
    if (width + displayWidth(char) > maxWidth - 1) return `${text.slice(0, index)}…`
    width += displayWidth(char)
    index += char.length
  }
  return text
}

const clipLineStart = (text: string, maxWidth: number): string => {
  if (maxWidth <= 1) return ''
  const chars = [...text]
  let width = 0
  let index = chars.length
  while (index > 0) {
    const charWidth = displayWidth(chars[index - 1] ?? '')
    if (width + charWidth > maxWidth - 1) break
    width += charWidth
    index -= 1
  }
  return index === 0 ? text : `…${chars.slice(index).join('')}`
}

function toolHeader(call: ToolCallView, affordance: boolean, expanded: boolean): string {
  const status = `${STATUS_GLYPH[call.status]} ${TOOL_STATUS[call.status]}`
  const duration = call.durationMs === undefined ? '' : ` · ${fmtDuration(call.durationMs)}`
  const arrow = affordance ? (expanded ? ' ▾' : ' ▸') : ''
  return `⚙  调用 ${call.name === '' ? '未知' : call.name} 工具 · ${status}${duration}${arrow}`
}

const EXPANDED_LINE_LIMIT = 200
const SUB_CALL_LIMIT = 20

/** 与 ToolCard 的 `linesOf` 同口径：空串 0 行；去掉末尾单个空行。 */
const linesOf = (text: string): string[] => {
  if (text === '') return []
  const lines = text.split('\n')
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

const compactOneLine = (text: string, limit: number): string => {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > limit ? `${flat.slice(0, limit)}…` : flat
}

function toolLines(entry: Extract<TranscriptEntry, { kind: 'tool' }>, options: EntryVisualOptions): string[] {
  const { call } = entry
  const lines: string[] = [toolHeader(call, options.showAffordance === true, options.expandedTool === true)]
  // 与 `ToolCard` 的 `hasPreview` 同口径：只要有半截参数预览就画预览行（不限状态）。
  const hasPreview =
    call.argsText === '' && call.argsPreview !== undefined && call.argsPreview !== ''
  if (hasPreview) {
    lines.push(`  ▸ ${compactOneLine(call.argsPreview ?? '', 200)}`)
  }
  if (options.expandedTool !== true) return lines
  // 以下顺序与 `ToolCard` 的渲染顺序一致：参数 → 结果 → 改动 → 卡片 → 子调用。
  if (!hasPreview) {
    const args = linesOf(call.argsText)
    const visible = args.slice(0, EXPANDED_LINE_LIMIT)
    visible.forEach((row, index) => lines.push(`${index === 0 ? '  ▸ ' : '    '}${row}`))
    if (args.length > visible.length) lines.push(`    … 还有 ${args.length - visible.length} 行`)
  }
  const result = linesOf(call.resultText ?? '')
  if (result.length > 0) {
    const visible = result.slice(0, EXPANDED_LINE_LIMIT)
    visible.forEach((row, index) => lines.push(`${index === 0 ? '  ↳ ' : '    '}${row}`))
    if (result.length > visible.length) lines.push(`    … 还有 ${result.length - visible.length} 行`)
  }
  if (call.change !== undefined) {
    lines.push(
      `    ✎ ${call.change.path} +${call.change.added} −${call.change.removed}${call.change.status === 'added' ? ' · 新建' : ' · 修改'}`,
    )
  }
  const presentationCard = call.presentation?.result?.card ?? call.presentation?.call?.card
  if (presentationCard !== undefined) {
    lines.push(`    ◇ 卡片：${String(presentationCard)}`)
  }
  const subCalls = call.subCalls ?? []
  for (const sub of subCalls.slice(0, SUB_CALL_LIMIT)) {
    const glyph = STATUS_GLYPH[sub.status]
    const label = TOOL_STATUS[sub.status]
    const preview = sub.argsPreview ?? sub.argsText
    const duration = sub.durationMs === undefined ? '' : ` · ${fmtDuration(sub.durationMs)}`
    lines.push(
      `    ↳ ${glyph} ${sub.name} ${label}${preview === '' ? '' : ` · ${compactOneLine(preview, 60)}`}${duration}`,
    )
  }
  if (subCalls.length > SUB_CALL_LIMIT) {
    lines.push(`    … 还有 ${subCalls.length - SUB_CALL_LIMIT} 个子调用`)
  }
  return lines
}

function thinkingLines(entry: Extract<TranscriptEntry, { kind: 'thinking' }>, options: EntryVisualOptions): string[] {
  const seconds =
    entry.durationMs === undefined ? '' : (() => {
      const value = Math.floor(entry.durationMs / 1000)
      return value < 1 ? '' : value < 60 ? `${value}s` : `${Math.floor(value / 60)}m${value % 60}s`
    })()
  const label = `⚓ 思考${seconds === '' ? '' : ` · ${seconds}`}`
  const width = Math.max(8, options.width)
  // 空正文：折叠态 `ThinkingBody` 返回 null，展开态 `MarkdownView` 也是 0 行——只剩标签。
  if (entry.text === '') return [label]
  if (options.expandedThinking === true) {
    const body = layoutMarkdown(entry.text, { width: Math.max(8, width - 2), tone: 'secondary' })
    return [label, ...body.map((line) => `  ${line.text}`)]
  }
  // 折叠态：3 行瀑布（与 ChatView 的 thinkingRows 同口径：取最后 3 行、硬截宽）。
  const source = entry.text.split('\n')
  const visible = source.slice(-3)
  const clipped = source.length > visible.length
  const roomWidth = Math.max(8, width - 4)
  const rows = Array.from({ length: 3 }, (_, index) => {
    const raw = visible[index] ?? ''
    const moreAbove = index === 0 && clipped
    const room = moreAbove ? Math.max(1, roomWidth - 1) : roomWidth
    const body = raw === '' ? '' : index === 2 ? clipLineStart(raw, room) : clipLine(raw, room)
    return `  │ ${moreAbove ? '…' : ''}${body}`
  })
  return [label, ...rows]
}

function subagentLines(entry: Extract<TranscriptEntry, { kind: 'subagent' }>, options: EntryVisualOptions): string[] {
  const sub = entry.sub
  const state = sub.state === 'working' ? '运行中' : sub.state === 'idle' ? '已完成' : sub.state === 'failed' ? '失败' : '已停止'
  const elapsed =
    sub.startedAt === undefined ? undefined : (sub.finishedAt ?? Date.now()) - sub.startedAt
  const seconds =
    elapsed === undefined
      ? ''
      : elapsed < 1000
        ? ''
        : `${Math.floor(elapsed / 1000)}s`
  const lines = [
    `子代理：${sub.task.replace(/\s+/g, ' ').slice(0, 42)}${sub.model === undefined ? '' : ` · ${sub.model}`} · ${sub.rounds}轮 · ${sub.toolCalls}工具${seconds === '' ? '' : ` · ${seconds}`} · ${state}`,
  ]
  if (sub.state === 'working') {
    if (sub.lastTool !== undefined) {
      lines.push(`  ${sub.lastTool.status === 'done' ? '✓ ' : sub.lastTool.status === 'failed' ? '✗ ' : ''}${sub.lastTool.name}${sub.lastTool.args === '' ? '' : ` (${sub.lastTool.args})`}`)
    }
    // 瀑布只在跑动中画（`SubagentCard` 收工后折成标题一行，失败才补错误行）。
    lines.push(...thinkingFallbackLines(sub.outputLines ?? [], options.width))
  }
  if (sub.state === 'failed' && sub.error !== undefined) lines.push(`  └ ${sub.error}`)
  return lines
}

function thinkingFallbackLines(activity: readonly string[], width: number): string[] {
  return Array.from({ length: 3 }, (_, index) => {
    const body = clipLine(activity[index] ?? '', Math.max(8, width - 4))
    return `  │ ${body}`
  })
}

/**
 * 一条条目的可见行文本。`text` 条目与 `MarkdownView` 严格同源（同宽同布局）；
 * 其它条目按组件口径拼行，用于选区/复制/搜索。
 */
export function entryVisualLines(entry: TranscriptEntry, options: EntryVisualOptions): VisualLine[] {
  const width = Math.max(8, options.width)
  let texts: string[] = []
  switch (entry.kind) {
    case 'user': {
      if (entry.internal === true) {
        texts = ['⌸ 子任务状态更新']
      } else {
        // 题面前那一行空（ChatView 的 USER_TOP_GAP）也是条目高度的一部分，必须进可见行表，
        // 否则选区/搜索的条目内行号比滚动行高表少一行、点击会错位。
        texts.push('')
        const prefix = `❯${entry.steering === true ? ' ↩' : ''} `
        if (entry.compaction !== undefined) texts.push(`⎯ 已压缩历史 · 第 ${entry.compaction.count} 次 ⎯`)
        texts.push(...wrapPrefixed(prefix, entry.text, width))
        if ((entry.images?.length ?? 0) > 0) texts.push(`  🖼 ${entry.images?.length} 张图片`)
      }
      break
    }
    case 'thinking':
      texts = thinkingLines(entry, options)
      break
    case 'text':
      // 与 `MarkdownView` 默认口径同源：links=true（只画链接文字、不补 `(url)`）、tone=body。
      texts = layoutMarkdown(entry.text, { width }).map((line) => line.text)
      break
    case 'tool':
      texts = toolLines(entry, options)
      break
    case 'subagent':
      texts = subagentLines(entry, options)
      break
    case 'plan': {
      const state =
        entry.plan.decision === 'approved' ? '已批准' : entry.plan.decision === 'rejected' ? '未批准' : '待评审'
      texts = [`📋 计划 ${entry.plan.title.replace(/\s+/g, ' ').slice(0, 60)} · ${state}`, `  ${entry.plan.file}`]
      break
    }
    case 'system':
      if (entry.compaction !== undefined) texts.push(`⎯ 已压缩历史 · 第 ${entry.compaction.count} 次 ⎯`)
      texts.push(...wrapPrefixed('ⓘ ', displayTextOf(entry), width))
      break
    case 'turn-end':
      texts = [entry.reason === 'error' ? '✗ 过程失败' : '⏹ 已停止']
      break
    case 'turn-max-tokens':
      texts = ['⚠ 输出达到长度上限，本轮被截断']
      break
    case 'model-retry':
      texts = [`↻ 第 ${entry.attempt} 次重试：${entry.text.replace(/\s+/g, ' ').slice(0, 120)}`]
      break
    case 'changes':
      texts = [`✎ ${entry.file.path.split(/[\\/]/).pop() ?? entry.file.path} +${entry.file.added} −${entry.file.removed}`]
      break
    case 'turnDiff': {
      const added = entry.files.reduce((sum, file) => sum + file.added, 0)
      const removed = entry.files.reduce((sum, file) => sum + file.removed, 0)
      texts = [`✎ 本轮改动 ${entry.files.length} 个文件（+${added} −${removed}）`]
      break
    }
    case 'world-state':
      texts = wrapPlain(worldStateLineOf(entry), width)
      break
    default:
      texts = []
  }
  return texts.map((text, line) => ({ entryId: entry.id, line, text }))
}

/** 全部条目的可见行（按条目顺序拼平）。 */
export function transcriptVisualLines(
  entries: readonly TranscriptEntry[],
  options: {
    width: number
    thinkingOverrides?: ReadonlyMap<number, boolean>
    toolOverrides?: ReadonlyMap<number, boolean>
    toolDefaultOpen?: boolean
    showAffordance?: boolean
  },
): VisualLine[] {
  const out: VisualLine[] = []
  for (const entry of entries) {
    const expandedThinking = entry.kind === 'thinking' ? options.thinkingOverrides?.get(entry.id) : undefined
    const expandedTool =
      entry.kind === 'tool'
        ? options.toolOverrides?.has(entry.id) === true
          ? options.toolOverrides.get(entry.id) === true
          : options.toolDefaultOpen === true
        : undefined
    out.push(
      ...entryVisualLines(entry, {
        width: options.width,
        ...(expandedThinking === undefined ? {} : { expandedThinking }),
        ...(expandedTool === undefined ? {} : { expandedTool }),
        ...(options.showAffordance === true ? { showAffordance: true } : {}),
      }),
    )
  }
  return out
}

/**
 * 选区 → 某条目在 `<MarkdownView>` 里的高亮区间（只对正文与展开的思考块有可见效果）。
 * 其他条目暂不反显（复制仍能取到文本）；返回的行号/列是 `MarkdownView` 布局坐标系。
 */
export function selectionMarkdownHighlights(
  entry: TranscriptEntry,
  options: EntryVisualOptions,
  selection: { anchor: { entryId: number; line: number; col: number }; active: { entryId: number; line: number; col: number }; mode: 'char' | 'word' | 'line' } | null | undefined,
): Array<{ line: number; col: number; length: number }> {
  if (selection === null || selection === undefined) return []
  if (entry.kind !== 'text' && entry.kind !== 'thinking') return []
  if (entry.kind === 'thinking' && options.expandedThinking !== true) return []
  const visual = entryVisualLines(entry, options)
  const out: Array<{ line: number; col: number; length: number }> = []
  // 动态 import 避免模块级循环（transcript-selection 是纯模块，这里循环引用也安全，但保持单向）
  for (const line of visual) {
    const spans = selectionSpansForLine(selection, { entryId: entry.id, line: line.line, text: line.text })
    for (const span of spans) {
      if (span.end <= span.start) continue
      if (entry.kind === 'thinking') {
        if (line.line === 0) continue
        const start = Math.max(0, span.start - 2)
        const end = Math.max(0, span.end - 2)
        if (end > start) out.push({ line: line.line - 1, col: start, length: end - start })
      } else {
        out.push({ line: line.line, col: span.start, length: span.end - span.start })
      }
    }
  }
  return out
}
