/**
 * 工具行：**默认折叠成一行「⚙  调用 xx 工具 · 状态」**，点一行才展开参数与结果
 * （用户口径：工具调用默认只报「调用了什么」，细节点开才给）。展开体缩两格、走暗淡色；
 * 不给整行套描边框，一屏能多放下几条。
 *
 * 0.7.x 对照 Codex ExecCell 的层级：
 * - 运行中/准备中：活动点走共享节拍器转盲文 spinner（收工停表）；状态色按
 *   pending / done / failed / aborted 区分，另给动词与工具名颜色，不再整行一档灰；
 * - 展开后参数/结果**不再 80/200 字硬截**：按行完整渲染（上限 200 行，超出给
 *   「还有 N 行」），另接 `ToolCallView` 的 `argsPreview`、`subCalls`、
 *   `change`、`presentation`；
 * - 箭头 `▸/▾` 仅在可点（调用方传了 onToggle）时画，保持冻结的帧断言兼容。
 *
 * 三条实现约束：
 * 1. **展开态由调用方持有**（App 的 `expandedTools`）：卡片滚出窗口切片再滚回来、或换到
 *    回看浮层，展开与否都还在同一份状态里。
 * 2. 点击判定**行、列都量**（行在卡内、列在卡宽内）：右侧那两列是刻度栏的，别抢——
 *    只判行的话，点在刻度栏上会被卡片吃掉，反之亦然（用户报过「点哪都像点滚动条」）。
 * 3. 图标与文字之间留**两格**：`⚙` 在多数终端按双宽字形渲染，一格会被字形吃掉，
 *    看起来就是图标和文本挤在一起（用户报的「挤一块」）。
 *
 * @module dsc-tui/app/ToolCard
 */
import { Box, Text } from 'ink'
import { useRef } from 'react'
import type { DOMElement } from 'ink'
import type { JSX, ReactNode } from 'react'
import type { ToolCallView } from '@pneuma/runtime/contract.js'
import { measuredSpan, useClickRegion, type RegisterClick } from './click.js'
import { DIFF_COLOR, GAP, INDENT, PALETTE, SEP, STATUS_COLOR, TEXT } from './theme.js'
import { useTick } from './ticker.js'
import { highlightCode } from './syntax.js'
import { oneLine } from '@pneuma/runtime/core/strings.js'

/** 流式/运行中的活动点帧（与 ChatView 同款盲文字符；120ms 一拍共享节拍）。 */
const BRAILLE = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']
const BRAILLE_MS = 120

/** 状态标签：中文硬编码，配色只取 `STATUS_COLOR` 里的状态色。 */
const STATUS_LABEL: Record<ToolCallView['status'], { text: string; color: string | undefined }> = {
  // 模型吐了工具名、参数还没到齐（对照 dsh 的 preparing 阶段）：与「执行中」同色，
  // 但它只是「接下来要干这件事」，参数与结果都还没有。
  preparing: { text: '◌ 准备中', color: STATUS_COLOR.pending },
  running: { text: '◐ 执行中', color: STATUS_COLOR.pending },
  done: { text: '✓ 完成', color: STATUS_COLOR.done },
  failed: { text: '✗ 失败', color: STATUS_COLOR.failed },
  // 用户按停止 / 这一轮被放弃：不是失败，也不该拿错误色（中性暗淡即可）。
  aborted: { text: '■ 已中断', color: STATUS_COLOR.idle },
  rejected: { text: '⊘ 已拒绝', color: STATUS_COLOR.failed },
}

/** 展开态最多渲染的行数（超出给省略计数，避免单条结果把整屏吃掉）。 */
const MAX_EXPANDED_LINES = 200
/** 准备中参数的预览长度（半截 JSON，只给组头一眼扫）。 */
const ARG_PREVIEW_LIMIT = 200

/** 耗时的人话格式：890ms / 1.2s / 1m23s。 */
const fmtDuration = (ms: number): string => {
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  return `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s`
}

/** 文本按行切（去掉末尾单个空行；全是空串也保留一行给占位）。 */
const linesOf = (text: string): string[] => {
  if (text === '') return []
  const lines = text.split('\n')
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

/**
 * 工具名 → 语法高亮语言（命令/脚本类工具的参数与结果用 bash/python 着色；其余纯文本）。
 * 只影响颜色，不改变任何文字。
 */
function commandLang(toolName: string): string | undefined {
  const name = toolName.toLowerCase()
  if (/(?:python|py)$/.test(name) || name.includes('python')) return 'python'
  if (/(?:bash|shell|exec|command|terminal|run_code|run_command|sh)$/.test(name)) return 'bash'
  if (/(?:bash|shell|exec|command|terminal|run_code|run_command)/.test(name)) return 'bash'
  return undefined
}

/** 一段可展开正文：每行缩进 + 首行前缀；命令类结果做语法着色；超出上限给「还有 N 行」。 */
function ExpandedLines({
  text,
  prefix,
  color,
  limit = MAX_EXPANDED_LINES,
  lang,
}: {
  text: string
  prefix: string
  color?: string
  limit?: number
  lang?: string
}): JSX.Element | null {
  const lines = linesOf(text)
  if (lines.length === 0) return null
  const visible = lines.slice(0, limit)
  const hidden = lines.length - visible.length
  const highlighted = lang === undefined ? null : highlightCode(text, lang)
  const rows = highlighted !== null && highlighted.length === lines.length ? highlighted : null
  return (
    <Box marginLeft={INDENT.detail} flexDirection="column" gap={GAP.none}>
      {visible.map((line, index) => {
        const tokens = rows?.[index]
        return (
          <Text key={index} {...TEXT.secondary} color={color} wrap="truncate-end">
            {index === 0 ? prefix : '  '}
            {tokens === undefined || tokens.length === 0 ? (
              line
            ) : (
              tokens.map((token, tokenIndex) => (
                <Text
                  key={tokenIndex}
                  {...(token.color === undefined ? {} : { color: token.color })}
                  {...(token.bold === true ? { bold: true } : {})}
                  {...(token.italic === true ? { italic: true } : {})}
                  {...(token.underline === true ? { underline: true } : {})}
                >
                  {token.text}
                </Text>
              ))
            )}
          </Text>
        )
      })}
      {hidden > 0 ? (
        <Text {...TEXT.secondary} wrap="truncate-end">
          {'  '}… 还有 {hidden} 行
        </Text>
      ) : null}
    </Box>
  )
}

export function ToolCard({
  call,
  expanded,
  onToggle,
  registerClick,
  extras,
  animations = true,
}: {
  call: ToolCallView
  /** 展开态（点整卡切换；状态由调用方持有）。 */
  expanded: boolean
  /** 点一下整卡的回调（省略 = 卡片不可点，只画折叠态）。 */
  onToggle?: () => void
  registerClick?: RegisterClick
  /** 插件槽位（tui.toolcard.extensions）贡献的尾部内容；缺省不占行。 */
  extras?: ReactNode
  /** 界面动效总开关：关掉后 spinner 静态第一帧、不再订阅节拍器。 */
  animations?: boolean
}): JSX.Element {
  const status = STATUS_LABEL[call.status]
  const ref = useRef<DOMElement | null>(null)
  const live = call.status === 'preparing' || call.status === 'running'
  const frame = useTick(BRAILLE_MS, live && animations)
  const glyph = live ? (animations ? (BRAILLE[frame % BRAILLE.length] ?? '◐') : '◐') : '⚙'
  useClickRegion(
    ref,
    onToggle === undefined ? undefined : registerClick,
    onToggle === undefined
      ? undefined
      : (col, row, top, height) => {
          if (row < top || row >= top + height) return false
          const span = measuredSpan(ref.current)
          if (span === null || col < span.left || col >= span.left + span.width) return false
          onToggle()
          return true
        },
  )
  const hasResult = call.resultText !== undefined && call.resultText !== ''
  const hasPreview = call.argsText === '' && call.argsPreview !== undefined && call.argsPreview !== ''
  const presentationCard = call.presentation?.result?.card ?? call.presentation?.call?.card
  const subCalls = call.subCalls ?? []
  const subVisible = subCalls.slice(0, 20)
  const subHidden = subCalls.length - subVisible.length
  return (
    <Box ref={ref} flexDirection="column" marginLeft={INDENT.tool} gap={GAP.none}>
      <Box>
        <Box flexShrink={0}>
          <Text {...TEXT.secondary}>{glyph}  </Text>
          <Text color={PALETTE.accent}>调用 </Text>
          <Text {...TEXT.body} bold>
            {call.name === '' ? '未知' : call.name}
          </Text>
          <Text {...TEXT.secondary}> 工具</Text>
        </Box>
        <Box flexShrink={0}>
          <Text {...TEXT.label} color={status.color}>
            {SEP.dot}
            {status.text}
          </Text>
          {call.durationMs !== undefined ? (
            <Text {...TEXT.label} color={status.color}>
              {' '}
              · {fmtDuration(call.durationMs)}
            </Text>
          ) : null}
          {onToggle === undefined ? null : (
            <Text color={status.color === undefined ? PALETTE.inactive : status.color}>
              {expanded ? ' ▾' : ' ▸'}
            </Text>
          )}
        </Box>
      </Box>
      {hasPreview ? (
        <Box marginLeft={INDENT.detail}>
          <Text {...TEXT.secondary} wrap="truncate-end">
            ▸ {oneLine(call.argsPreview ?? '', ARG_PREVIEW_LIMIT)}
          </Text>
        </Box>
      ) : null}
      {expanded && !hasPreview && call.argsText !== '' ? (
        <ExpandedLines text={call.argsText} prefix="▸ " {...(commandLang(call.name) === undefined ? {} : { lang: commandLang(call.name) })} />
      ) : null}
      {expanded && hasResult ? (
        <ExpandedLines text={call.resultText ?? ''} prefix="↳ " {...(commandLang(call.name) === undefined ? {} : { lang: commandLang(call.name) })} />
      ) : null}
      {expanded && call.change !== undefined ? (
        <Box marginLeft={INDENT.detail}>
          <Text {...TEXT.secondary} wrap="truncate-end">
            {`  ✎ ${call.change.path} `}
            <Text color={DIFF_COLOR.add}>+{call.change.added}</Text>{' '}
            <Text color={DIFF_COLOR.del}>−{call.change.removed}</Text>
            {call.change.status === 'added' ? ' · 新建' : ' · 修改'}
          </Text>
        </Box>
      ) : null}
      {expanded && presentationCard !== undefined ? (
        <Box marginLeft={INDENT.detail}>
          <Text {...TEXT.secondary} wrap="truncate-end">
            {'  ◇ 卡片：'}
            {String(presentationCard)}
          </Text>
        </Box>
      ) : null}
      {expanded
        ? subVisible.map((sub, index) => {
            const subStatus = STATUS_LABEL[sub.status]
            const subLive = sub.status === 'preparing' || sub.status === 'running'
            const subGlyph = subLive
              ? animations
                ? (BRAILLE[frame % BRAILLE.length] ?? '◐')
                : '◐'
              : subStatus.text.slice(0, 1)
            return (
              <Box key={sub.callId === '' ? `sub-${index}` : sub.callId} marginLeft={INDENT.detail}>
                <Text {...TEXT.secondary} wrap="truncate-end">
                  {'  ↳ '}
                  <Text color={subStatus.color}>{subGlyph}</Text>
                  {` ${sub.name} `}
                  <Text color={subStatus.color}>{subStatus.text}</Text>
                  {sub.argsPreview !== undefined && sub.argsPreview !== ''
                    ? ` · ${oneLine(sub.argsPreview, 60)}`
                    : sub.argsText !== ''
                      ? ` · ${oneLine(sub.argsText, 60)}`
                      : ''}
                  {sub.durationMs === undefined ? '' : ` · ${fmtDuration(sub.durationMs)}`}
                </Text>
              </Box>
            )
          })
        : null}
      {expanded && subHidden > 0 ? (
        <Box marginLeft={INDENT.detail}>
          <Text {...TEXT.secondary} wrap="truncate-end">
            {'  '}… 还有 {subHidden} 个子调用
          </Text>
        </Box>
      ) : null}
      {extras === undefined || extras === null ? null : extras}
    </Box>
  )
}
