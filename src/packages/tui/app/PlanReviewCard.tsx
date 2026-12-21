/**
 * 计划评审卡：exit_plan_mode 提交的计划等用户批。y 批准（批准后宿主自动切回执行
 * 模式开工）/ n（或 Esc）拒绝 / e 带反馈退回——App 收到 e 后把 Composer 临时切成
 * 反馈输入框，提交即把反馈原话捎给模型。计划全文超长折叠（只留前几行），v 或点击
 * 「… 共 N 行」标记行展开/收起；页脚按钮可鼠标点击（列区间与渲染同源计算）。
 * 键盘与鼠标路由在 App 顶层统一处理，本组件纯展示。
 *
 * @module dsc-tui/app/PlanReviewCard
 */
import { useRef } from 'react'
import { Box, Text, useStdout } from 'ink'
import type { DOMElement } from 'ink'
import type { JSX } from 'react'
import type { PlanView } from '@pneuma/runtime/contract.js'
import { ACCENT, BORDER, GAP, PAD, STATUS_COLOR, TEXT } from './theme.js'
import { absoluteLeft, useClickRegion, type RegisterClick } from './click.js'
import { displayWidth } from './display-width.js'
import { MarkdownView } from './MarkdownView.js'
import { layoutMarkdown } from './markdown-layout.js'
import { useDisclosureClip } from './use-disclosure-clip.js'

/** 折叠时保留的正文行数。 */
const PREVIEW_LINES = 12

/** 页脚按钮的动作 id（App 派发成与按键等价的调用）。 */
export type PlanAction = 'approve' | 'reject' | 'feedback'

const BUTTONS: { id: PlanAction; hint: string; label: string; hintColor: string | undefined; labelDim: boolean }[] = [
  { id: 'approve', hint: '[y]', label: '批准开工', hintColor: STATUS_COLOR.done, labelDim: false },
  { id: 'reject', hint: '[n]', label: '拒绝', hintColor: STATUS_COLOR.failed, labelDim: false },
  { id: 'feedback', hint: '[e]', label: '带反馈退回', hintColor: ACCENT, labelDim: true },
]

export function PlanReviewCard({
  plan,
  expanded,
  feedbacking,
  onAction,
  registerClick,
  width,
  animations = true,
}: {
  plan: PlanView
  expanded: boolean
  feedbacking: boolean
  /** 鼠标点中页脚按钮 / 折叠标记行时派发；缺省即无鼠标行为。 */
  onAction?: (action: PlanAction | 'toggle') => void
  registerClick?: RegisterClick
  /** 计划正文可用列数；省略按终端列数扣掉卡片边框与页边距。 */
  width?: number
  /** 界面动效总开关（展开/收起行高补间；非 TTY 自动瞬时切换）。 */
  animations?: boolean
}): JSX.Element {
  const rootRef = useRef<DOMElement | null>(null)
  const bodyRef = useRef<DOMElement | null>(null)
  const { stdout } = useStdout()
  const contentWidth = Math.max(20, width ?? (stdout?.columns ?? 100) - 14)
  const lines = plan.text.split('\n')
  const foldable = lines.length > PREVIEW_LINES + 1
  const motionOn = animations !== false && stdout?.isTTY === true
  const fullHeight = layoutMarkdown(plan.text, { width: contentWidth }).length
  const previewHeight = layoutMarkdown(lines.slice(0, PREVIEW_LINES).join('\n'), { width: contentWidth }).length
  const clip = useDisclosureClip(
    expanded,
    (state) => (foldable ? (state ? fullHeight : previewHeight + 1) : fullHeight),
    motionOn,
    bodyRef,
  )
  const folded = !clip.expanded && foldable
  const shown = folded ? lines.slice(0, PREVIEW_LINES) : lines

  let cursor = 0
  const spans = BUTTONS.map((button) => {
    const text = `${button.hint} ${button.label}`
    const from = cursor
    cursor += displayWidth(text) + 2
    return { id: button.id, from, to: from + displayWidth(text) }
  })

  useClickRegion(rootRef, registerClick, onAction === undefined ? undefined : (col, row, top, height) => {
    // 几何点击时现量：页脚与反馈提示都占最后一条内容行（底边框上一行）；
    // 折叠标记紧挨在它上面（feedbacking 时反馈行在底，标记行仍在倒数第二行）。
    const footerRow = feedbacking ? null : top + height - 2
    const markerRow = folded ? top + height - 3 : null
    if (markerRow !== null && row === markerRow) {
      onAction('toggle')
      return true
    }
    if (footerRow === null || row !== footerRow) return false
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
      <Text {...TEXT.label} color={BORDER.alert} wrap="truncate-end">
        ☐ 计划评审：{plan.title}
      </Text>
      <Text {...TEXT.secondary} wrap="truncate-end">计划文件：{plan.file}</Text>
      {/* 计划正文按 Markdown 渲染（标题/列表/代码块/链接与对话页同一条布局管线）；
          展开/收起走行高补间，折叠标记也一起被裁剪（收起期间保留全文，收完再切折叠）。 */}
      <Box
        flexDirection="column"
        flexShrink={0}
        {...(clip.height === undefined
          ? {}
          : { height: clip.height, overflowY: 'hidden' as const })}
      >
        <Box ref={bodyRef} flexDirection="column" gap={GAP.none} flexShrink={0}>
          <MarkdownView source={shown.join('\n')} width={contentWidth} />
          {folded ? (
            <Text {...TEXT.secondary}>… 共 {lines.length} 行，v 或点击本行展开/收起全文</Text>
          ) : null}
        </Box>
      </Box>
      {feedbacking ? (
        <Text {...TEXT.label} color={STATUS_COLOR.waiting}>
          带反馈退回：在下方输入框写反馈原话，Enter 提交，Esc 取消
        </Text>
      ) : (
        <Text>
          {BUTTONS.map((button, position) => (
            <Text key={button.id} {...(button.labelDim ? TEXT.secondary : TEXT.body)}>
              <Text {...TEXT.label} color={button.hintColor}>
                {position === 0 ? '' : '  '}
                {button.hint}
              </Text>
              <Text> {button.label}</Text>
            </Text>
          ))}
        </Text>
      )}
    </Box>
  )
}
