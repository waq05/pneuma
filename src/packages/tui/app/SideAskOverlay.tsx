/**
 * 旁问浮层（H6 `/side <问题>`）：只读一次性问答，不建会话、不落盘、不带工具。
 * 调 `runtime.sideAsk(question, quote, requestId, provider, model)`；加载中 Esc 可取消
 * （`runtime.sideAskCancel`），完成后 Esc 关闭。纯展示 + 回调，请求生命周期由 App 管理。
 *
 * @module dsc-tui/app/SideAskOverlay
 */
import { Box, Text } from 'ink'
import type { JSX } from 'react'
import { PickerFrame } from './PickerFrame.js'
import { ACCENT, BORDER, TEXT, STATUS_COLOR } from './theme.js'

export interface SideAskState {
  question: string
  quote: string
  phase: 'loading' | 'done' | 'error'
  requestId: string
  result?: { text: string; model: string; ms: number; stopped: boolean }
  error?: string
}

/** 旁问结果卡片行（纯函数便于测试）。 */
export function sideAskLines(state: SideAskState, width = 80): string[] {
  const max = Math.max(20, width)
  const truncate = (text: string): string => (text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text)
  const out: string[] = [`问：${truncate(state.question)}`]
  if (state.quote !== '') out.push(`引：${truncate(state.quote.replace(/\s+/g, ' '))}`)
  if (state.phase === 'loading') out.push('旁问中…（Esc 取消）')
  else if (state.phase === 'error') out.push(`失败：${truncate(state.error ?? '未知错误')}`)
  else if (state.result !== undefined) {
    for (const line of state.result.text.split('\n')) out.push(truncate(line))
    out.push(
      `${state.result.stopped ? '已停止' : '完成'} · ${state.result.model} · ${String(Math.max(0, Math.round(state.result.ms)))}ms`,
    )
  }
  return out
}

export function SideAskOverlay({ state, width = 80 }: { state: SideAskState; width?: number }): JSX.Element {
  const lines = sideAskLines(state, Math.max(20, width - 4))
  return (
    <PickerFrame>
      <Box>
        <Text {...TEXT.label} color={ACCENT}>
          ◐ 旁问（只读，不落盘）
        </Text>
        <Text {...TEXT.secondary}> · Esc {state.phase === 'loading' ? '取消' : '关闭'}</Text>
      </Box>
      {lines.map((line, index) => (
        <Text
          key={index}
          {...TEXT.body}
          {...(index === 0 ? { color: BORDER.active } : {})}
          {...(state.phase === 'error' && index === lines.length - 1 ? { color: STATUS_COLOR.failed } : {})}
          wrap="truncate-end"
        >
          {line}
        </Text>
      ))}
    </PickerFrame>
  )
}
