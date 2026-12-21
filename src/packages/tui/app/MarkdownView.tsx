/**
 * markdown 渲染组件（0.6.58；0.7.x 改为语义行模型输出）：把 `markdown.ts` 解析出的块经
 * `markdown-layout` 铺成物理行，再只负责把带样式的 spans 画进 ink。
 *
 * 为什么不再在组件里拼块：行数估算（`scroll-model.estimateLines`）必须与真实渲染共用
 * 一份折行口径（P0-1），链接的 OSC 8 也必须在折行之后合成（不能参与宽度计算）。布局层
 * 是纯函数，`layoutMarkdown(source, width).length` 既是渲染行数也是估算行数。
 *
 * 兼容旧口径：标题/列表/引用/表格/围栏代码块的可见文本不变；围栏仍画一行 ```` ```lang ````；
 * 表格框线与 CJK 列对齐沿用旧算法；`mermaid` 围栏继续走 `mermaid-ascii.ts`。
 *
 * @module dsc-tui/app/MarkdownView
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { createStreamingController } from './streaming-controller.js'
import { Box, Text, useStdout } from 'ink'
import type { JSX } from 'react'
import type { DOMElement } from 'ink'
import { layoutMarkdown, type MarkdownLine } from './markdown-layout.js'
import type { StyledSpan } from './line-model.js'
import { PAD } from './theme.js'
import { absoluteLeft, useClickRegion, type RegisterClick } from './click.js'
import { findLinkAt } from './links.js'
import { useTick } from './ticker.js'

/** 流式光标颜色与明灭周期（530ms 一档：终端经典光标节奏）。 */
const CURSOR_COLOR = '#7DA1DE'
const CURSOR_BLINK_MS = 530

/**
 * 流式光标：共享节拍器驱动的呼吸明灭；首帧（tick=0）与无动效/非 TTY 恒亮，
 * 保证静态快照逐字节不变、静默时零计时器。
 */
function CursorGlyph({ animations }: { animations: boolean }): JSX.Element {
  const { stdout } = useStdout()
  const active = animations && stdout?.isTTY === true
  const frame = useTick(CURSOR_BLINK_MS, active)
  const lit = !active || frame % 2 === 0
  return (
    <Text color={CURSOR_COLOR} dimColor={!lit}>
      ▌
    </Text>
  )
}

/**
 * 链接的 OSC 8 合成：先过控制字符/危险 scheme 过滤（`markdown-layout.safeLink` 已在
 * 解析时过滤），再在渲染时包住文本，宽度仍按纯文本算。
 */
const OSC8_CLOSE = '\x1b]8;;\x07'

function linkText(text: string, url: string | undefined): string {
  if (url === undefined || url === '') return text
  return `\x1b]8;;${url}\x07${text}${OSC8_CLOSE}`
}

function SpanView({ span }: { span: StyledSpan }): JSX.Element {
  const content = span.link === undefined ? span.text : linkText(span.text, span.link)
  return (
    <Text
      {...(span.color === undefined ? {} : { color: span.color })}
      {...(span.background === undefined ? {} : { backgroundColor: span.background })}
      {...(span.bold === true ? { bold: true } : {})}
      {...(span.italic === true ? { italic: true } : {})}
      {...(span.underline === true ? { underline: true } : {})}
      {...(span.dim === true ? { dimColor: true } : {})}
      {...(span.strike === true ? { strikethrough: true } : {})}
      {...(span.inverse === true ? { inverse: true } : {})}
    >
      {content}
    </Text>
  )
}

/** 把字符区间 [start,end) 的高亮叠加到一行 spans 上（反显；不改变宽度）。 */
function highlightSpans(
  spans: StyledSpan[],
  ranges: readonly { col: number; length: number }[],
): StyledSpan[] {
  if (ranges.length === 0) return spans
  const out: StyledSpan[] = []
  let offset = 0
  for (const span of spans) {
    const start = offset
    const end = offset + span.text.length
    offset = end
    let cursor = start
    while (cursor < end) {
      const next = ranges
        .map((range) => ({ from: Math.max(start, range.col), to: Math.min(end, range.col + range.length) }))
        .filter((range) => range.to > range.from && range.from >= cursor)
        .sort((a, b) => a.from - b.from)[0]
      if (next === undefined) {
        out.push({ ...span, text: span.text.slice(cursor - start) })
        break
      }
      if (next.from > cursor) out.push({ ...span, text: span.text.slice(cursor - start, next.from - start) })
      out.push({ ...span, text: span.text.slice(next.from - start, next.to - start), inverse: true })
      cursor = next.to
    }
  }
  return out.filter((span) => span.text !== '')
}

/** 画一行（布局层已折好；空行用空格保住 1 行高度）。 */
function LineView({
  line,
  cursor,
  ranges = [],
  animations,
}: {
  line: MarkdownLine
  cursor?: boolean
  ranges?: readonly { col: number; length: number }[]
  animations: boolean
}): JSX.Element {
  if (line.spans.length === 0) {
    return cursor === true ? (
      <Text>
        {' '}
        <CursorGlyph animations={animations} />
      </Text>
    ) : (
      <Text> </Text>
    )
  }
  const spans = highlightSpans(line.spans, ranges)
  return (
    <Text>
      {spans.map((span, index) => (
        <SpanView key={index} span={span} />
      ))}
      {cursor === true ? (
        <Text>
          {' '}
          <CursorGlyph animations={animations} />
        </Text>
      ) : null}
    </Text>
  )
}

export function MarkdownView({
  source,
  cursor = false,
  streaming = false,
  tone = 'body',
  width,
  links = true,
  theme,
  highlights,
  onOpenLink,
  registerClick,
  themeRevision,
  animations = true,
}: {
  source: string
  /** 流式光标（追加在最后一行行尾）。 */
  cursor?: boolean
  /** 正在流式增长：按 commit tick 提交完整行，未闭合围栏/表格尾 holdback。 */
  streaming?: boolean
  /** secondary = 整块压暗（思考块展开正文）。 */
  tone?: 'body' | 'secondary'
  /** 布局宽度（列）；省略 = stdout 列数减页边距。 */
  width?: number
  /** 是否输出 OSC 8 超链接（终端不支持时关掉，退化为 `(url)` 补注）。 */
  links?: boolean
  /** 语法高亮主题名。 */
  theme?: string
  /** 搜索/选区高亮：按布局后行号 + 行内 UTF-16 字符区间反显。 */
  highlights?: ReadonlyArray<{ line: number; col: number; length: number }>
  /** 点中链接时回调（URL 已过安全过滤）。 */
  onOpenLink?: (url: string) => void
  registerClick?: RegisterClick
  /** 主题切换计数：变化时重新布局（颜色 token 是布局时读取的）。 */
  themeRevision?: number
  /** 界面动效总开关（流式光标呼吸；非 TTY / 关闭时恒亮）。 */
  animations?: boolean
}): JSX.Element {
  const { stdout } = useStdout()
  const maxWidth = Math.max(8, width ?? (stdout?.columns ?? 100) - PAD.page * 2 - 2)
  const streamRef = useRef<{
    full: string
    controller: ReturnType<typeof createStreamingController>
  } | null>(null)
  /** 节流 / 单帧字符上限挡住提交时的补刷节拍（只用于触发重算，不改内容）。 */
  const [flushTick, setFlushTick] = useState(0)
  const displaySource = useMemo(() => {
    if (!streaming) {
      streamRef.current = null
      return source
    }
    const now = Date.now()
    let current = streamRef.current
    if (current === null || !source.startsWith(current.full)) {
      current = {
        full: '',
        controller: createStreamingController({ commitIntervalMs: 50, maxCharsPerFrame: 4000 }),
      }
      streamRef.current = current
    }
    const result = current.controller.push(source, now)
    current.full = source
    // 半截行先按预览显示（避免字凭空消失）；未闭合围栏也显示尾部预览（Markdown 解析器
    // 已能把未闭合围栏当代码块画出来），避免几十行代码流式期间整块空白像卡死；表格头仍压住。
    const showTail = result.holdback === 'partial-line' || result.holdback === 'fence'
    return result.committedText + (showTail ? result.tailText : '')
  }, [source, streaming, flushTick])
  // 提交被节流或 maxCharsPerFrame 分块挡住时（committed 落后于 source），挂定时器补刷，
  // 否则流一停顿画面就悬在旧内容上等下一个 token。结构 holdback 不算 pendingCommit。
  useEffect(() => {
    if (!streaming) return undefined
    const current = streamRef.current
    if (current === null || !current.controller.pendingCommit) return undefined
    const timer = setTimeout(() => setFlushTick((value) => value + 1), 50)
    ;(timer as { unref?: () => void }).unref?.()
    return () => clearTimeout(timer)
  }, [streaming, source, displaySource, flushTick])
  const lines = useMemo(
    () => layoutMarkdown(displaySource, { width: maxWidth, tone, links, ...(theme === undefined ? {} : { theme }) }),
    [displaySource, maxWidth, tone, links, theme, themeRevision],
  )
  const rootRef = useRef<DOMElement | null>(null)
  useClickRegion(
    rootRef,
    registerClick,
    onOpenLink === undefined || !links
      ? undefined
      : (col, row, top) => {
          const left = absoluteLeft(rootRef.current)
          if (left === null) return false
          const line = lines[row - top]
          if (line === undefined) return false
          const hit = findLinkAt(
            line.spans.map((span) => ({
              text: span.text,
              ...(span.link === undefined ? {} : { link: { url: span.link, kind: 'link' as const } }),
            })),
            col - left,
          )
          if (hit === null) return false
          onOpenLink(hit.url)
          return true
        },
  )
  return (
    <Box ref={rootRef} flexDirection="column" gap={0}>
      {lines.map((line, index) => {
        const ranges = (highlights ?? [])
          .filter((highlight) => highlight.line === index)
          .map((highlight) => ({ col: highlight.col, length: highlight.length }))
        return (
          <LineView
            key={index}
            line={line}
            cursor={cursor && index === lines.length - 1}
            animations={animations}
            {...(ranges.length === 0 ? {} : { ranges })}
          />
        )
      })}
      {lines.length === 0 && cursor ? (
        <Text>
          {' '}
          <CursorGlyph animations={animations} />
        </Text>
      ) : null}
    </Box>
  )
}
