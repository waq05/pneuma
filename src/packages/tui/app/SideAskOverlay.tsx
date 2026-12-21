/**
 * 旁问浮层（H6 `/side <问题>`）：只读一次性问答，不建会话、不落盘、不带工具。
 * 调 `runtime.sideAsk(question, quote, requestId, provider, model)`；加载中 Esc 可取消
 * （`runtime.sideAskCancel`），完成后 Esc 关闭。纯展示 + 回调，请求生命周期由 App 管理。
 *
 * 长答案不再按 UTF-16 截断：按显示宽度（grapheme + displayWidth）折行成物理行，
 * 由 App 处理 ↑↓ / PgUp / PgDn 滚动（`scroll` + `viewportLines`），底部显示行区间。
 *
 * @module dsc-tui/app/SideAskOverlay
 */
import { Box, Text } from 'ink'
import type { JSX } from 'react'
import { PickerFrame } from './PickerFrame.js'
import { plainTextOfLine, wrapSpans } from './line-model.js'
import { ACCENT, BORDER, TEXT, STATUS_COLOR } from './theme.js'

export interface SideAskState {
  question: string
  quote: string
  phase: 'loading' | 'done' | 'error'
  requestId: string
  result?: { text: string; model: string; ms: number; stopped: boolean }
  error?: string
}

/** 把一段文本按显示列宽折行（字素安全）；空行保留一行空串。 */
function wrapToWidth(text: string, width: number): string[] {
  if (text === '') return ['']
  const max = Math.max(1, Math.floor(width))
  const wrapped = wrapSpans([{ text }], max).map(plainTextOfLine)
  return wrapped.length === 0 ? [''] : wrapped
}

function pushWrapped(out: string[], text: string, width: number): void {
  for (const logical of text.split('\n')) out.push(...wrapToWidth(logical, width))
}

/** 旁问结果卡片行（纯函数便于测试）：全部按宽度折行，不截断、不劈代理对。 */
export function sideAskLines(state: SideAskState, width = 80): string[] {
  const max = Math.max(4, Math.floor(Number.isFinite(width) ? width : 80))
  const out: string[] = []
  pushWrapped(out, `问：${state.question}`, max)
  if (state.quote !== '') pushWrapped(out, `引：${state.quote.replace(/\s+/g, ' ')}`, max)
  if (state.phase === 'loading') pushWrapped(out, '旁问中…（Esc 取消）', max)
  else if (state.phase === 'error') pushWrapped(out, `失败：${state.error ?? '未知错误'}`, max)
  else if (state.result !== undefined) {
    for (const line of state.result.text.split('\n')) out.push(...wrapToWidth(line, max))
    pushWrapped(
      out,
      `${state.result.stopped ? '已停止' : '完成'} · ${state.result.model} · ${String(Math.max(0, Math.round(state.result.ms)))}ms`,
      max,
    )
  }
  return out
}

/** 旁问浮层可用的正文行数（帧行数 − 状态栏 − 外框 2 − 标题 1 − 底部滚动提示 1）。 */
export function sideAskViewportLines(frameRows: number, statusbarLines = 1): number {
  return Math.max(3, frameRows - statusbarLines - 4)
}

/** 旁问内容列宽（终端总列数 − 整帧页边距 4 − 外框/内边距 4）。 */
export function sideAskContentWidth(columns: number): number {
  return Math.max(20, Math.floor(columns) - 8)
}

export function SideAskOverlay({
  state,
  width = 80,
  scroll = 0,
  viewportLines,
}: {
  state: SideAskState
  width?: number
  scroll?: number
  viewportLines?: number
}): JSX.Element {
  const innerWidth = Math.max(4, Math.floor(width) - 8)
  const lines = sideAskLines(state, innerWidth)
  const total = lines.length
  const viewport = viewportLines !== undefined && viewportLines > 0 ? Math.max(1, Math.floor(viewportLines)) : total
  const maxScroll = Math.max(0, total - viewport)
  const start = Math.max(0, Math.min(Math.floor(scroll), maxScroll))
  const visible = lines.slice(start, start + viewport)
  const overflow = total > viewport
  const footer = overflow
    ? `第 ${String(start + 1)}–${String(start + visible.length)}/${String(total)} 行 · ↑↓ PgUp/PgDn 滚动`
    : ''
  return (
    <PickerFrame>
      <Box>
        <Text {...TEXT.label} color={ACCENT}>
          ◐ 旁问（只读，不落盘）
        </Text>
        <Text {...TEXT.secondary}> · Esc {state.phase === 'loading' ? '取消' : '关闭'}</Text>
      </Box>
      {visible.map((line, index) => {
        const absoluteIndex = start + index
        const isQuestion = absoluteIndex === 0
        const isError = state.phase === 'error' && absoluteIndex === total - 1
        return (
          <Text
            key={absoluteIndex}
            {...TEXT.body}
            {...(isQuestion ? { color: BORDER.active } : {})}
            {...(isError ? { color: STATUS_COLOR.failed } : {})}
            wrap="truncate-end"
          >
            {line === '' ? ' ' : line}
          </Text>
        )
      })}
      <Text {...TEXT.secondary} wrap="truncate-end">
        {footer === '' ? ' ' : footer}
      </Text>
    </PickerFrame>
  )
}
