/**
 * 排队输入条（P1 D12/H3）：消费 runtime 已有的 `editQueued / removeQueued / steerQueued`
 * 与快照 `queued` 投影。
 *
 * 回合跑动中提交的消息先落在收件箱里排队；这里把它们画在输入框上方，每条一行：
 * `⌛ i/N · 文本` + 三个可点动作（编辑 / 撤回 / 插话）。键盘走 Alt+E / Alt+X / Alt+S
 * （避开 Composer 的普通字符与 Ctrl 键位；Alt 组合在 Composer 那边直接被忽略）。
 * 机器通知（`notices`）只读，不提供动作。
 *
 * @module dsc-tui/app/QueueStrip
 */
import { useRef } from 'react'
import { Box, Text } from 'ink'
import type { DOMElement } from 'ink'
import type { JSX } from 'react'
import type { NoticeMessageView, QueuedMessageView } from '@pneuma/runtime/contract.js'
import { measuredSpan, useClickRegion, type RegisterClick } from './click.js'
import { ACCENT, PALETTE, STATUS_COLOR, TEXT } from './theme.js'
import { displayWidth } from './display-width.js'

const clip = (text: string, max: number): string => {
  if (max <= 1) return ''
  let out = ''
  let width = 0
  for (const char of text.replace(/\s+/g, ' ')) {
    const next = displayWidth(char)
    if (width + next > max - 1) return `${out}…`
    out += char
    width += next
  }
  return out
}

function ActionButton({
  label,
  onPress,
  registerClick,
}: {
  label: string
  onPress: () => void
  registerClick?: RegisterClick
}): JSX.Element {
  const ref = useRef<DOMElement | null>(null)
  useClickRegion(ref, registerClick, (col, row, top, height) => {
    if (row < top || row >= top + height) return false
    const span = measuredSpan(ref.current)
    if (span === null || col < span.left || col >= span.left + span.width) return false
    onPress()
    return true
  })
  return (
    <Box ref={ref} flexShrink={0}>
      <Text color={ACCENT}>{`[${label}]`}</Text>
    </Box>
  )
}

export function QueueStrip({
  queued,
  notices,
  columns,
  onEdit,
  onRemove,
  onSteer,
  registerClick,
}: {
  queued: readonly QueuedMessageView[]
  notices?: readonly NoticeMessageView[]
  columns: number
  onEdit: (index: number) => void
  onRemove: (index: number) => void
  onSteer: (index: number) => void
  registerClick?: RegisterClick
}): JSX.Element | null {
  if (queued.length === 0 && (notices === undefined || notices.length === 0)) return null
  const width = Math.max(20, columns - 6)
  return (
    <Box flexDirection="column" flexShrink={0}>
      {queued.map((item, position) => {
        const actionsWidth = 22
        const text = clip(item.text, Math.max(8, width - actionsWidth - 12))
        return (
          <Box key={`${String(item.index)}-${String(position)}`} flexShrink={0}>
            <Text {...TEXT.secondary} wrap="truncate-end">
              {'⌛ '}
              {queued.length > 1 ? `${String(position + 1)}/${String(queued.length)} ` : ''}
              {text}
            </Text>
            <Box flexShrink={0} gap={1}>
              <ActionButton label="编辑" onPress={() => onEdit(item.index)} registerClick={registerClick} />
              <ActionButton label="撤回" onPress={() => onRemove(item.index)} registerClick={registerClick} />
              <ActionButton label="插话" onPress={() => onSteer(item.index)} registerClick={registerClick} />
            </Box>
          </Box>
        )
      })}
      {notices?.map((notice, position) => (
        <Box key={`n-${String(notice.index)}-${String(position)}`} flexShrink={0}>
          <Text {...TEXT.secondary} wrap="truncate-end">
            {'📨 待投递通知 · '}
            {clip(notice.text.replace(/<[^>]+>/g, ''), Math.max(8, width - 16))}
          </Text>
        </Box>
      ))}
      {queued.length > 0 ? (
        <Text color={PALETTE.inactive} wrap="truncate-end">
          {'  Alt+E 编辑 · Alt+X 撤回 · Alt+S 插话（也可点上面的按钮）'}
        </Text>
      ) : null}
      <Text color={STATUS_COLOR.idle}> </Text>
    </Box>
  )
}
