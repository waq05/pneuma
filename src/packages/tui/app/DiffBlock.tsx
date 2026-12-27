/**
 * 差异块：unified hunk 的终端渲染（审批卡「将做的改动」与批次二的轮尾文件更改卡共用）。
 * 新增行绿、删除行红、上下文暗淡；默认折叠（只留前若干行），expanded 展开全部。
 *
 * 0.9.x 升级：行号 gutter / +/- 记号 / TAB 展开 4 空格；按文件扩展名或注入的 language
 * 用 syntax.ts 的 highlightCode 给新增/删除行正文着色（gutter 与 +/- 保留在外、不被高亮
 * 吞掉）；hunk 头 @@ 用主题强调色；主题色彩全部走 theme 的 DIFF_COLOR / PALETTE；
 * 长行按 width 折行并保留 gutter 对齐与 span 样式；跨 hunk 共享折叠额度并保住
 * truncated / 「还有 N 行」提示。所有行由纯函数 `diffLines` 产出，组件只负责画。
 *
 * @module dsc-tui/app/DiffBlock
 */
import { useMemo, useRef } from 'react'
import { Box, Text, useStdout } from 'ink'
import type { DOMElement } from 'ink'
import type { JSX } from 'react'
import type { ApprovalDiffView, DiffLineView } from '@pneuma/runtime/contract.js'
import { DIFF_COLOR, GAP, INDENT, PALETTE, PAD, TEXT } from './theme.js'
import { highlightCode, normalizeLang } from './syntax.js'
import { wrapSpans, type StyledSpan } from './line-model.js'
import { useDisclosureClip } from './use-disclosure-clip.js'

/** 折叠时最多显示的差异行数（hunk 头不计）。 */
const FOLD_LINES = 14

/** 行号 gutter 宽 5（4 位右对齐 + 1 空格），记号 `+ `/`− `/`  ` 宽 2。 */
const GUTTER_WIDTH = 5
const SIGN_WIDTH = 2
const PREFIX_WIDTH = GUTTER_WIDTH + SIGN_WIDTH

/** TAB 展开成 4 空格（终端宽度固定，差异行不能靠终端自己停在不同 tab stop）。 */
const expandTabs = (text: string): string => text.replace(/\t/g, '    ')

/** 按路径扩展名推断高亮语言（认不出来返回 null，走纯文本）。 */
export function diffLanguage(path: string): string | null {
  const match = /\.([A-Za-z0-9]+)$/.exec(path.trim())
  if (match === null) return null
  return normalizeLang(match[1] ?? '')
}

/** 渲染行类别：hunk 头 / 三种差异行 / 折叠或截断提示。 */
export type DiffRenderKind = 'hunk' | 'add' | 'remove' | 'context' | 'notice'

/** 一行渲染结果（纯数据，不含 React）。 */
export interface DiffRenderLine {
  kind: DiffRenderKind
  /** 纯文本：gutter + sign + 正文（hunk/notice 即自身文案；不含 SGR）。 */
  text: string
  /** 旧/新行号（按契约：add 的 oldLine、remove 的 newLine 为 null）。 */
  oldLine: number | null
  newLine: number | null
  /** 渲染用带样式片段（含 gutter / sign / 高亮正文）。 */
  spans: StyledSpan[]
  /** 本物理行的正文片段（不含 gutter/sign；hunk/notice 为空数组）。 */
  body: StyledSpan[]
  /** true = 长行折出的续行。 */
  continuation?: boolean
}

/** `diffLines` 选项：expanded 必填，其余可选。 */
export interface DiffLinesOptions {
  expanded: boolean
  /** 每行可用显示列数（含 gutter/sign）；省略不折行。 */
  width?: number
  /** 显式高亮语言；省略按 diff.path 推断；传 null 关闭高亮。 */
  language?: string | null
  /** 折叠行数上限（默认 14，测试可覆盖）。 */
  foldLines?: number
}

interface PendingDiffLine {
  line: DiffLineView
  oldLine: number | null
  newLine: number | null
  bodyText: string
}

interface VisibleHunk {
  hunk: ApprovalDiffView['hunks'][number]
  lines: PendingDiffLine[]
}

/** gutter / sign 的样式片段：diff 增删色走主题 DIFF_COLOR，gutter 走 PALETTE.subtle。 */
function prefixSpans(
  kind: 'add' | 'remove' | 'context',
  number: number | null,
  continuation: boolean,
): StyledSpan[] {
  const gutterText = continuation
    ? ' '.repeat(GUTTER_WIDTH)
    : `${String(number ?? '').padStart(4, ' ')} `
  const signText = continuation ? '  ' : kind === 'add' ? '+ ' : kind === 'remove' ? '− ' : '  '
  const gutter: StyledSpan = { text: gutterText, color: PALETTE.subtle, dim: true }
  const sign: StyledSpan =
    continuation
      ? { text: signText, dim: true }
      : kind === 'add'
        ? { text: signText, color: DIFF_COLOR.add }
        : kind === 'remove'
          ? { text: signText, color: DIFF_COLOR.del }
          : { text: signText, dim: true }
  return [gutter, sign]
}

/** 把一条逻辑差异行按宽度折成 1..N 条物理行，续行保 gutter 对齐与样式。 */
function contentRows(
  kind: 'add' | 'remove' | 'context',
  number: number | null,
  bodyText: string,
  bodySpans: StyledSpan[],
  width: number | undefined,
  oldLine: number | null,
  newLine: number | null,
): DiffRenderLine[] {
  const usable =
    typeof width === 'number' && Number.isFinite(width) && width > 0
      ? Math.max(1, Math.floor(width) - PREFIX_WIDTH)
      : undefined
  let chunks: StyledSpan[][]
  if (bodyText === '') chunks = [[]]
  else if (usable === undefined) chunks = [bodySpans]
  else {
    const wrapped = wrapSpans(bodySpans, usable)
    chunks = wrapped.length === 0 ? [[]] : wrapped
  }
  return chunks.map((chunk, index) => {
    const continuation = index > 0
    const spans = [...prefixSpans(kind, number, continuation), ...chunk]
    return {
      kind,
      text: spans.map((span) => span.text).join(''),
      oldLine,
      newLine,
      spans,
      body: chunk,
      ...(continuation ? { continuation: true } : {}),
    }
  })
}

/**
 * 纯函数：把一份 diff 铺成终端行（hunk 头 + 差异行 + 折叠/截断提示）。
 *
 * - 折叠额度跨 hunk 共享：默认只画前 14 条差异行，剩余记在末尾提示里；
 * - add/remove 正文按语言高亮，gutter/+− 保留在外；context 暗淡；
 * - 行号缺省时按 hunk 的 oldStart/newStart 递增推算；
 * - width 给定时长行折行，续行保留 7 列缩进；
 * - 行号/预览文本/提示文案与旧 DiffBlock 输出完全兼容。
 */
export function diffLines(
  diff: ApprovalDiffView,
  options: DiffLinesOptions = { expanded: false },
): DiffRenderLine[] {
  const foldLimit = Math.max(0, Math.floor(options.foldLines ?? FOLD_LINES))
  const expanded = options.expanded === true
  const resolvedLanguage =
    options.language !== undefined ? options.language : diffLanguage(diff.path)
  const canHighlight = resolvedLanguage !== null && resolvedLanguage !== ''
  let totalLines = 0
  for (const hunk of diff.hunks) totalLines += hunk.lines.length

  const visibleHunks: VisibleHunk[] = []
  let remaining = expanded ? Number.POSITIVE_INFINITY : foldLimit
  for (const hunk of diff.hunks) {
    if (remaining <= 0) break
    const group: VisibleHunk = { hunk, lines: [] }
    let oldCursor = hunk.oldStart
    let newCursor = hunk.newStart
    for (const line of hunk.lines) {
      if (remaining <= 0) break
      const oldLine = line.oldLine ?? (line.kind === 'add' ? null : oldCursor)
      const newLine = line.newLine ?? (line.kind === 'remove' ? null : newCursor)
      if (line.kind !== 'add') oldCursor = (oldLine ?? oldCursor) + 1
      if (line.kind !== 'remove') newCursor = (newLine ?? newCursor) + 1
      group.lines.push({
        line,
        oldLine,
        newLine,
        bodyText: expandTabs(line.text ?? ''),
      })
      remaining -= 1
    }
    visibleHunks.push(group)
  }

  const out: DiffRenderLine[] = []
  for (const group of visibleHunks) {
    const { hunk } = group
    const headerText = `@@ -${hunk.oldStart},${hunk.oldCount} +${hunk.newStart},${hunk.newCount} @@`
    out.push({
      kind: 'hunk',
      text: headerText,
      oldLine: null,
      newLine: null,
      spans: [{ text: headerText, color: PALETTE.accent }],
      body: [],
    })

    const bodies = group.lines.map((item) => item.bodyText)
    const highlighted =
      canHighlight && bodies.length > 0
        ? highlightCode(bodies.join('\n'), resolvedLanguage)
        : null
    const lineTokens =
      highlighted !== null && highlighted.length === bodies.length ? highlighted : null

    group.lines.forEach((item, lineIndex) => {
      const { line, oldLine, newLine, bodyText } = item
      const kind = line.kind
      let bodySpans: StyledSpan[]
      if (kind === 'add' || kind === 'remove') {
        const fallbackColor = kind === 'add' ? DIFF_COLOR.add : DIFF_COLOR.del
        const tokens = lineTokens?.[lineIndex]
        if (
          tokens !== undefined &&
          tokens.length > 0 &&
          tokens.map((token) => token.text).join('') === bodyText
        ) {
          bodySpans = tokens.map((token) => {
            const span: StyledSpan = { ...token }
            if (span.color === undefined) span.color = fallbackColor
            return span
          })
        } else {
          bodySpans = [{ text: bodyText, color: fallbackColor }]
        }
      } else {
        bodySpans = [{ text: bodyText, dim: true }]
      }
      const number = kind === 'add' ? newLine : oldLine
      out.push(
        ...contentRows(
          kind,
          number,
          bodyText,
          bodySpans,
          options.width,
          oldLine,
          newLine,
        ),
      )
    })
  }

  const shown = expanded ? totalLines : Math.min(totalLines, foldLimit)
  const hidden = totalLines - shown
  if (hidden > 0 || diff.truncated === true) {
    const notice = `… 还有 ${hidden} 行${diff.truncated === true ? '（超预算已截断）' : ''}，v 展开/收起`
    out.push({
      kind: 'notice',
      text: notice,
      oldLine: null,
      newLine: null,
      spans: [{ text: notice, dim: true }],
      body: [],
    })
  }
  return out
}

/** 单个带样式片段 → Ink Text（与 MarkdownView / ApprovalCard 同口径）。 */
function StyledSpanText({ span }: { span: StyledSpan }): JSX.Element {
  return (
    <Text
      {...(span.color === undefined ? {} : { color: span.color })}
      {...(span.background === undefined ? {} : { backgroundColor: span.background })}
      {...(span.bold === true ? { bold: true } : {})}
      {...(span.italic === true ? { italic: true } : {})}
      {...(span.underline === true ? { underline: true } : {})}
      {...(span.dim === true ? { dimColor: true } : {})}
      {...(span.strike === true ? { strikethrough: true } : {})}
    >
      {span.text}
    </Text>
  )
}

export function DiffBlock({
  diff,
  expanded,
  width,
  language,
  animations = true,
}: {
  diff: ApprovalDiffView
  expanded: boolean
  /** 每行可用显示列数（含 gutter/sign）；省略按终端列数扣掉页边距/卡片内缩进。 */
  width?: number
  /** 显式高亮语言；省略按 diff.path 扩展名推断。 */
  language?: string | null
  /** 界面动效总开关（展开/收起行高补间；非 TTY 自动瞬时切换）。 */
  animations?: boolean
}): JSX.Element {
  const { stdout } = useStdout()
  const resolvedWidth =
    width ?? Math.max(20, (stdout?.columns ?? 120) - PAD.page * 2 - 4 - INDENT.detail)
  const bodyRef = useRef<DOMElement | null>(null)
  const motionOn = animations !== false && stdout?.isTTY === true
  const clip = useDisclosureClip(
    expanded,
    (state) =>
      diffLines(diff, {
        expanded: state,
        width: resolvedWidth,
        ...(language === undefined ? {} : { language }),
      }).length,
    motionOn,
    bodyRef,
  )
  const lines = useMemo(
    () =>
      diffLines(diff, {
        expanded: clip.expanded,
        width: resolvedWidth,
        ...(language === undefined ? {} : { language }),
      }),
    [diff, clip.expanded, resolvedWidth, language],
  )
  return (
    <Box flexDirection="column" marginTop={GAP.none} gap={GAP.none}>
      <Text {...TEXT.secondary}>
        将做的改动：{diff.path}（{diff.status === 'added' ? '新建' : diff.status === 'deleted' ? '删除' : '修改'}，+{diff.added} −{diff.removed}
        {diff.fellBack === true ? '，按参数推算' : ''}
        {diff.mismatch === 'missing' ? '，⚠ old 在盘上匹配不到，照参数执行会失败' : ''}
        {diff.mismatch === 'ambiguous' ? '，⚠ old 匹配多处，照参数执行会失败' : ''}）
      </Text>
      <Box
        flexDirection="column"
        marginLeft={INDENT.detail}
        flexShrink={0}
        {...(clip.height === undefined
          ? {}
          : { height: clip.height, overflowY: 'hidden' as const })}
      >
        <Box ref={bodyRef} flexDirection="column" gap={GAP.none} flexShrink={0}>
          {lines.map((line, index) => (
            <Text key={index}>
              {line.spans.map((span, spanIndex) => (
                <StyledSpanText key={spanIndex} span={span} />
              ))}
            </Text>
          ))}
        </Box>
      </Box>
    </Box>
  )
}
