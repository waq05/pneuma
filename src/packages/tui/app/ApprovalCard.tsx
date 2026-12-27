/**
 * 审批卡：工具授权弹卡。四档应答——y（或 1）允许一次 / a（或 2）本会话允许 /
 * p（或 3）永久允许 / n（或 4、Esc）拒绝；数字键是输入法开着时的备选。按键只渲染
 * request.scopes 允许的档位，命中硬地板（hardline）只留拒绝。
 * 页脚按钮可鼠标点击（列区间按显示宽度与渲染同源计算，命中即等价按键）。
 *
 * 卡上补全宿主随请求带来的富信息：meaning（这次要干什么）、reason（为何要问）、
 * risk 风险档、当前权限/协作模式、后台会话来源，write/edit 的「将做的改动」内嵌 diff
 * （超长折叠，v 展开/收起）。命令/参数原文不再单行 200 字截断：按语言高亮、按宽度
 * 折行，超长时用 scrollOffset 滚动窗口 + 上下提示完整查看。键盘与鼠标路由在 App 顶层
 * 统一处理，本组件纯展示。
 *
 * @module dsc-tui/app/ApprovalCard
 */
import { useMemo, useRef } from 'react'
import { Box, Text, useStdout } from 'ink'
import type { DOMElement } from 'ink'
import type { JSX } from 'react'
import type { ApprovalRequestView } from '@pneuma/runtime/contract.js'
import { BORDER, GAP, PAD, STATUS_COLOR, TEXT } from './theme.js'
import { DiffBlock } from './DiffBlock.js'
import { absoluteLeft, useClickRegion, type RegisterClick } from './click.js'
import { displayWidth } from './display-width.js'
import { highlightCode, normalizeLang } from './syntax.js'
import { wrapSpans, type StyledSpan } from './line-model.js'

/** 风险档标签：critical / high 用失败红，medium 用等待黄，low 走暗淡。 */
const RISK_LABEL: Record<ApprovalRequestView['risk'], { text: string; color: string | undefined }> = {
  low: { text: '低风险', color: undefined },
  medium: { text: '中风险', color: STATUS_COLOR.waiting },
  high: { text: '高风险', color: STATUS_COLOR.failed },
  critical: { text: '极高风险', color: STATUS_COLOR.failed },
}

/**
 * 工具真名 → 中文名：TUI 不依赖界面壳的 `KNOWN_TOOLS`，只补电脑操作这两个最容易被认成英文名的工具。
 */
const TOOL_LABELS: Readonly<Record<string, string>> = {
  computer: '操作电脑',
  computer_look: '查看屏幕',
}

/**
 * 「为何要问」里没有信息量的几句（与桌面两张卡同口径）：通用兜底不占版面，
 * 有话说的是复核否决、沙箱边界、安全钩子这类具体原因。新版仍在底部用次要色保留
 * 原文，保证「完整展示」不丢字段。
 */
const GENERIC_REASONS = new Set(['需要授权', '工作区内的改动需要确认'])

/** 会话 jsonl 路径的短标识（文件名去后缀取前 8 位）。 */
const shortId = (sessionPath: string): string =>
  (sessionPath.split(/[\\/]/).pop() ?? sessionPath).replace(/\.jsonl$/, '').slice(0, 8)

/** 页脚按钮的动作 id（App 派发成与按键等价的调用）。 */
export type ApprovalAction = 'allow-once' | 'allow-session' | 'allow-always' | 'reject' | 'toggle-diff'

/** 页脚按钮的渲染与点击列区间共用同一份数据，谁也不会跟谁漂。 */
const BUTTON_TEXT: Record<
  ApprovalAction,
  { hint: string; label: string; color: string | undefined; dim: boolean }
> = {
  'allow-once': { hint: '[y/1]', label: '允许一次', color: STATUS_COLOR.done, dim: false },
  'allow-session': { hint: '[a/2]', label: '本会话允许', color: STATUS_COLOR.done, dim: false },
  'allow-always': { hint: '[p/3]', label: '永久允许', color: BORDER.active, dim: false },
  reject: { hint: '[n/4]', label: '拒绝', color: STATUS_COLOR.failed, dim: true },
  'toggle-diff': { hint: '[v]', label: '展开/收起差异', color: undefined, dim: true },
}

/**
 * 按 request 的 hardline / scopes / diff 算出页脚按钮（纯函数，供测试与渲染共用）。
 * 语义与快捷键一一对应：y/1=allow-once、a/2=allow-session、p/3=allow-always、
 * n/4=reject、v=toggle-diff；硬地板只留拒绝。
 */
export function approvalFooterButtons(
  request: Pick<ApprovalRequestView, 'hardline' | 'scopes' | 'diff'>,
): ApprovalAction[] {
  if (request.hardline) return ['reject']
  const scopes = request.scopes ?? []
  return [
    'allow-once',
    ...(scopes.includes('session') ? (['allow-session'] as const) : []),
    ...(scopes.includes('always') ? (['allow-always'] as const) : []),
    'reject',
    ...(request.diff !== undefined ? (['toggle-diff'] as const) : []),
  ]
}

/** 去除 ANSI 控制序列（CSI / OSC / 其余 ESC 序列），宽度计算与渲染都基于净化后的文本。 */
export function stripAnsi(text: string): string {
  return text
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')
    .replace(/(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\u001b[@-_]/g, '')
}

/** 命令/参数原文净化：去 ANSI、统一换行、TAB 展开 4 空格、去掉其余控制字符。 */
function sanitizeApprovalText(text: string): string {
  return stripAnsi(text)
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, '    ')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
}

/** 工具名是否像命令执行类（这类工具的参数摘要就是命令原文，按 bash 高亮）。 */
function isShellTool(toolName: string): boolean {
  return /(?:^|[_\-.])(?:bash|sh|shell|zsh|powershell|pwsh|cmd|exec|command|run|terminal)(?:$|[_\-.])/i.test(
    toolName,
  )
}

/** 一段文本看起来像结构化 JSON（解析失败时退回字段特征，截断片段也能认出来）。 */
function looksLikeJson(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return false
  try {
    JSON.parse(trimmed)
    return true
  } catch {
    return /"[^"\n]+"\s*:/.test(trimmed)
  }
}

/** 命令原文是不是一段 shell 片段（用于没有工具名线索时的兜底识别）。 */
function looksLikeShell(text: string): boolean {
  const trimmed = text.trim()
  if (trimmed === '') return false
  return (
    /(?:^|\s)(?:sudo|env|cd|ls|cat|echo|rm|mv|cp|mkdir|touch|git|pnpm|npm|node|python\d*|curl|wget|grep|rg|find|sed|awk|docker|kubectl|chmod|chown|sh|bash|zsh|powershell|pwsh)\b/.test(
      trimmed,
    ) ||
    /&&|\|\||\$\(|\|/.test(trimmed)
  )
}

/** 推断审批原文的语言（json / bash / 按路径扩展名），认不出来返回 null 走纯文本。 */
export function approvalLanguage(
  request: Pick<ApprovalRequestView, 'toolName' | 'argsSummary'>,
): string | null {
  const raw = request.argsSummary ?? ''
  const clean = sanitizeApprovalText(raw)
  const trimmed = clean.trim()
  if (trimmed === '') return null
  if (looksLikeJson(trimmed)) return 'json'
  if (isShellTool(request.toolName ?? '')) return 'bash'
  if (!trimmed.includes('\n') && !/\s/.test(trimmed)) {
    const match = /\.([A-Za-z0-9]+)$/.exec(trimmed)
    if (match !== null) {
      const normalized = normalizeLang(match[1])
      if (normalized !== null) return normalized
    }
  }
  if (looksLikeJson(trimmed)) return 'json'
  if (looksLikeShell(trimmed)) return 'bash'
  return null
}

/** 滚动内容的一行：spans 渲染，text 是纯文本（测试/宽度判断用）。 */
export interface ApprovalContentLine {
  spans: StyledSpan[]
  text: string
}

/** 命令/参数滚动窗口默认可见行数。 */
export const APPROVAL_CONTENT_WINDOW = 8

/** 滚动内容窗口（纯数据，供组件与测试共用）。 */
export interface ApprovalContentWindow {
  lines: ApprovalContentLine[]
  total: number
  offset: number
  hiddenBefore: number
  hiddenAfter: number
}

/**
 * 把 request.argsSummary（命令/参数原文）净化、高亮并按显示宽度折行。
 * 不再单行截断 200 字；未知语言/高亮失败时回落纯文本（同样先去 ANSI、折行）。
 */
export function approvalContentLines(
  request: Pick<ApprovalRequestView, 'toolName' | 'argsSummary'>,
  width: number,
  language?: string | null,
): ApprovalContentLine[] {
  const clean = sanitizeApprovalText(request.argsSummary ?? '')
  if (clean === '') return []
  const limit = Math.max(1, Math.floor(Number.isFinite(width) ? width : 1))
  const lang = language === undefined ? approvalLanguage(request) : language
  const highlighted = lang === null ? null : highlightCode(clean, lang)
  const logical: StyledSpan[][] =
    highlighted !== null && highlighted.length === clean.split('\n').length
      ? highlighted.map((spans) => (spans.length === 0 ? [{ text: '' }] : spans))
      : clean.split('\n').map((line) => [{ text: line }])
  const out: ApprovalContentLine[] = []
  for (const spans of logical) {
    const raw = spans.map((span) => span.text).join('')
    if (raw === '') {
      out.push({ spans: [{ text: ' ' }], text: ' ' })
      continue
    }
    const wrapped = wrapSpans(spans, limit)
    if (wrapped.length === 0) {
      out.push({ spans: [{ text: ' ' }], text: ' ' })
      continue
    }
    for (const row of wrapped) {
      out.push({ spans: row, text: row.map((span) => span.text).join('') })
    }
  }
  return out
}

/** 命令/参数原文在 width 列下的完整显示高度（折行后的行数）。 */
export function approvalContentHeight(
  request: Pick<ApprovalRequestView, 'toolName' | 'argsSummary'>,
  width: number,
  language?: string | null,
): number {
  return approvalContentLines(request, width, language).length
}

/** 按 scrollOffset 截取滚动窗口（偏移越界自动夹紧）。 */
export function approvalContentWindow(
  request: Pick<ApprovalRequestView, 'toolName' | 'argsSummary'>,
  width: number,
  scrollOffset = 0,
  windowHeight = APPROVAL_CONTENT_WINDOW,
): ApprovalContentWindow {
  const all = approvalContentLines(request, width)
  const total = all.length
  const size = Math.max(1, Math.floor(Number.isFinite(windowHeight) ? windowHeight : APPROVAL_CONTENT_WINDOW))
  if (total <= size) {
    return { lines: all, total, offset: 0, hiddenBefore: 0, hiddenAfter: 0 }
  }
  const maxOffset = Math.max(0, total - size)
  const requested = Number.isFinite(scrollOffset) ? Math.floor(scrollOffset) : 0
  const offset = Math.max(0, Math.min(maxOffset, requested))
  const lines = all.slice(offset, offset + size)
  return {
    lines,
    total,
    offset,
    hiddenBefore: offset,
    hiddenAfter: total - offset - lines.length,
  }
}

/** 单个带样式片段 → Ink Text（与 MarkdownView / DiffBlock 同口径）。 */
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

export function ApprovalCard({
  request,
  expanded,
  onAction,
  registerClick,
  scrollOffset = 0,
  width,
  animations = true,
}: {
  request: ApprovalRequestView
  expanded: boolean
  /** 鼠标点中页脚按钮时派发（与按键等价）；缺省即无鼠标行为。 */
  onAction?: (action: ApprovalAction) => void
  registerClick?: RegisterClick
  /** 命令/参数原文的滚动偏移（行），越界自动夹紧；省略为 0。 */
  scrollOffset?: number
  /** 内容区可用列数；省略按终端列数扣掉页边距/边框/内边距。 */
  width?: number
  /** 界面动效总开关（差异块展开/收起补间；透传给 DiffBlock）。 */
  animations?: boolean
}): JSX.Element {
  const risk = RISK_LABEL[request.risk] ?? RISK_LABEL.low
  const riskEstimated = request.riskEstimated === true
  const riskText = riskEstimated ? '风险待确认' : risk.text
  const toolLabel = Object.hasOwn(TOOL_LABELS, request.toolName)
    ? TOOL_LABELS[request.toolName]!
    : request.toolName
  /** 含义是宿主拼的一行中文；TUI 直接写终端，再过一次净化（去 ANSI/控制字符、压成一行）。 */
  const meaningText =
    request.meaning === undefined ? null : sanitizeApprovalText(request.meaning).replace(/\s+/g, ' ').trim()
  const rootRef = useRef<DOMElement | null>(null)
  const { stdout } = useStdout()
  const contentWidth = width ?? Math.max(16, (stdout?.columns ?? 80) - PAD.page * 2 - 2 - PAD.inline * 2)
  const content = useMemo(
    () => approvalContentWindow(request, contentWidth, scrollOffset),
    [request, contentWidth, scrollOffset],
  )
  const buttons = approvalFooterButtons(request)

  let cursor = 0
  const spans = buttons.map((id) => {
    const text = `${BUTTON_TEXT[id].hint} ${BUTTON_TEXT[id].label}`
    const from = cursor
    cursor += displayWidth(text) + 2
    return { id, from, to: from + displayWidth(text) }
  })

  useClickRegion(rootRef, registerClick, onAction === undefined ? undefined : (col, row, top, height) => {
    // 页脚在底边框上第一行；内容列从「左边框 + paddingX」之后起算。几何点击时现量。
    const footerRow = top + height - 2
    if (row !== footerRow) return false
    // 页边距/边框/padding 的列原点点击时现量（对根帧 paddingX 变化免疫）
    const contentCol = col - ((absoluteLeft(rootRef.current) ?? 0) + 1 + PAD.inline)
    const hit = spans.find((span) => contentCol >= span.from && contentCol < span.to)
    if (hit === undefined) return false
    onAction(hit.id)
    return true
  })

  return (
    <Box
      ref={rootRef}
      borderStyle="double"
      borderColor={BORDER.alert}
      paddingX={PAD.inline}
      flexDirection="column"
      marginTop={GAP.tight}
      gap={GAP.none}
    >
      <Text>
        <Text {...TEXT.label} color={BORDER.alert}>
          ⚠ 工具授权：{toolLabel}
        </Text>
        {request.risk === 'low' && !riskEstimated ? null : (
          <Text {...TEXT.label} color={risk.color}>
            {' '}
            （{riskText}）
          </Text>
        )}
      </Text>
      {/* 低风险此前完全省略；补一行次要色风险档，保证 risk 字段始终可读。 */}
      {request.risk === 'low' && !riskEstimated ? <Text {...TEXT.secondary}>风险档：{risk.text}</Text> : null}
      {/* 一行中文说清这次要干什么：多数人读不懂命令行原文。 */}
      {meaningText === null || meaningText === '' ? null : <Text {...TEXT.body}>{meaningText}</Text>}
      {request.reason !== '' && !GENERIC_REASONS.has(request.reason) ? (
        <Text {...TEXT.label} color={STATUS_COLOR.waiting}>
          为何要问：{request.reason}
        </Text>
      ) : null}
      {request.reason !== '' && GENERIC_REASONS.has(request.reason) ? (
        <Text {...TEXT.secondary}>为何要问：{request.reason}</Text>
      ) : null}
      {/* 有「将做的改动」时参数行是重复的（与桌面两张卡同口径）；摘要与含义相同时也别重复画一遍
          （极少数没有命令原文的调用，两者可能是同一句话）。否则按语言高亮 + 折行/滚动完整展示。 */}
      {request.diff === undefined && request.argsSummary !== request.meaning && content.total > 0 ? (
        <Box flexDirection="column" gap={GAP.none}>
          {content.hiddenBefore > 0 ? (
            <Text {...TEXT.label} color={STATUS_COLOR.waiting}>
              ↑ 还有 {content.hiddenBefore} 行（向上滚动查看完整内容）
            </Text>
          ) : null}
          {content.lines.map((line, index) => (
            <Text key={index} {...TEXT.body}>
              {line.spans.length === 0
                ? ' '
                : line.spans.map((span, spanIndex) => <StyledSpanText key={spanIndex} span={span} />)}
            </Text>
          ))}
          {content.hiddenAfter > 0 ? (
            <Text {...TEXT.label} color={STATUS_COLOR.waiting}>
              ↓ 还有 {content.hiddenAfter} 行（向下滚动查看完整内容）
            </Text>
          ) : null}
        </Box>
      ) : null}
      <Text {...TEXT.secondary}>
        权限 {request.policy === 'readonly' ? '仅查看' : request.policy === 'auto-edit' ? '工作区自动' : request.policy === 'guarded' ? '自主模式' : '完全访问'} · 审阅{' '}
        {request.reviewer === 'user' ? '本人' : 'AI 复核'} · 模式 {request.mode}
        {request.sessionPath !== undefined ? ` · 来自后台会话 ${shortId(request.sessionPath)}` : ''}
      </Text>
      {request.escalation !== undefined ? (
        <Text {...TEXT.label} color={STATUS_COLOR.waiting}>
          模型请求放宽沙箱（{request.escalation.permission}）：{request.escalation.effect}
          {request.escalation.scope === 'session' ? '（它想本会话一直放宽）' : '（仅本次）'}
        </Text>
      ) : null}
      {request.escalation !== undefined ? (
        <Text {...TEXT.secondary}>理由：{request.escalation.justification}</Text>
      ) : null}
      {request.diff !== undefined ? (
        <DiffBlock diff={request.diff} expanded={expanded} animations={animations} />
      ) : null}
      {request.hardline ? (
        <Text>
          <Text {...TEXT.label} color={STATUS_COLOR.failed}>
            [n/4]
          </Text>
          <Text {...TEXT.secondary}> 拒绝（命中硬地板，不可放行）</Text>
        </Text>
      ) : (
        <Text>
          {buttons.map((id) => {
            const button = BUTTON_TEXT[id]
            const first = id === buttons[0]
            return (
              <Text key={id} {...(button.dim ? TEXT.secondary : TEXT.body)}>
                <Text {...TEXT.label} color={button.color}>
                  {first ? '' : '  '}
                  {button.hint}
                </Text>
                <Text> {button.label}</Text>
              </Text>
            )
          })}
        </Text>
      )}
    </Box>
  )
}
