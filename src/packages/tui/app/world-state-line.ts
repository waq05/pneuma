/**
 * world-state 折叠卡在 TUI 里的一行摘要。
 *
 * raw scrollback 后端与默认 alternate（Ink）视图共用同一口径：glyph + 段 id 列表 + 字数，
 * 与桌面端折叠卡收起行同义（`◈ 会话状态 instructions、model · 7000 字`）。
 *
 * @module dsc-tui/app/world-state-line
 */
import type { TranscriptEntry } from '@pneuma/runtime/contract.js'

type WorldStateEntry = Extract<TranscriptEntry, { kind: 'world-state' }>

/** 一条 world-state 卡片的单行摘要。 */
export function worldStateLineOf(entry: WorldStateEntry): string {
  const ids = entry.state.sections.map((section) => section.id).join('、')
  return `◈ 会话状态 ${ids === '' ? '（无段）' : ids} · ${entry.state.chars} 字`
}
