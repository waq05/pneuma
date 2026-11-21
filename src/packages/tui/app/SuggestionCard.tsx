/**
 * `/` 命令、`/model ` 参数、`@` 文件提及三类补全共用的候选卡片（2026-11 对齐
 * dsh-TUI 的 SuggestionCard，用户截图口径）：
 *
 *   ╭─ 命令 · 共 25 项 ────────────────────────────────╮
 *   │ ❯ /new             新建一个空会话                │
 *   │   /resume          恢复历史会话（先选工作区…）   │
 *   │ ↑2 · ↓18                                         │
 *   ╰───────────────────────────────────────────────────╯
 *
 * 三条排版契约：
 * - **选项与提示分两栏**：左栏只放要敲的那个 token（命令名 / 模型值 / 文件路径），
 *   右栏放中文说明；名字列按最长一项对齐（上限为内容宽的 40%，对齐 dsh 的
 *   CommandSuggestions），说明按剩余宽度尾部截断——所有行对齐成两列，不再像旧版
 *   那样「中文名 英文名 说明」用两个空格挤成锯齿。
 * - **卡片宽度 = 输入框宽度**，底边直接坐在输入框顶边上（读作挂在框上的下拉）。
 * - **底边只放窗口计数**（`↑2 · ↓4`，列表被裁剪时才画）；键位提示不混进来。
 *
 * 宽度记账全部按 `displayWidth`（CJK 双宽），截断逐码位走，不会把宽字符劈半。
 * 居中/截断都按显示列算，右竖线才会在所有终端里对齐。
 *
 * @module dsc-tui/app/SuggestionCard
 */
import { Box, Text } from 'ink'
import type { JSX } from 'react'
import { displayWidth } from './display-width.js'
import { ACCENT, BORDER } from './theme.js'

/** 卡片里的一行候选（结构化，样式由本组件统一决定）。 */
export interface SuggestionRow {
  /** React key：候选的插入文本（唯一）。 */
  key: string
  /** 左栏 token：命令名（`/new`）、模型值、文件路径。 */
  name: string
  /** 右栏中文说明。 */
  description: string
  /** 选中行：`❯` + 名字加粗强调色，说明同色；未选中整行暗淡。 */
  selected: boolean
}

/** 按显示宽度截断并补一个 `…`（预算 ≤ 0 时返回空串，码位安全）。 */
function clip(text: string, max: number): string {
  if (max <= 0) return ''
  if (displayWidth(text) <= max) return text
  let width = 0
  let out = ''
  for (const char of text) {
    const next = width + displayWidth(char)
    if (next > max - 1) break
    width = next
    out += char
  }
  return `${out}…`
}

/** 一行候选的文本片段（同一样式连续成一段，减少嵌套 Text 的层数）。 */
interface Segment {
  text: string
  color?: string
  bold?: boolean
  dim?: boolean
}

/** 一行 Text 里按片段着色（ink 的嵌套 Text 只继承样式，不会自己换行）。 */
function SegmentedLine({
  segments,
  wrap = 'truncate',
}: {
  segments: readonly Segment[]
  wrap?: 'truncate' | 'truncate-end'
}): JSX.Element {
  return (
    <Text wrap={wrap}>
      {segments.map((segment, index) => (
        <Text
          key={index}
          {...(segment.color === undefined ? {} : { color: segment.color })}
          {...(segment.bold === true ? { bold: true } : {})}
          {...(segment.dim === true ? { dimColor: true } : {})}
        >
          {segment.text}
        </Text>
      ))}
    </Text>
  )
}

/**
 * 候选卡片。
 *
 * @param title - 写在顶边里的标题（`命令 · 共 25 项`）。
 * @param rows - 当前窗口内的候选行（已切好片，本组件不再做窗口计算）。
 * @param footer - 底边里的窗口计数（`↑2 · ↓4`）；省略 = 不画底边内容行。
 * @param columns - 卡片总宽（= 输入框宽度，含两侧边框）。
 */
export function SuggestionCard({
  title,
  rows,
  footer,
  columns,
}: {
  title: string
  rows: readonly SuggestionRow[]
  footer?: string
  columns: number
}): JSX.Element {
  const width = Math.max(8, Math.floor(columns))
  /** 两侧边框之间（含左右各 1 格内边距）。 */
  const inner = width - 2
  /** 行内可用文字宽度：`│ ` + 内容 + ` │`。 */
  const usable = Math.max(1, inner - 2)
  const maxName = rows.reduce((longest, row) => Math.max(longest, displayWidth(row.name)), 0)
  // 名字列：最长名 + 5 格空隙，上限内容宽的 40%（dsh 的 CommandSuggestions 同款口径）。
  const nameWidth = Math.min(maxName + 5, Math.max(1, Math.floor(usable * 0.4)), Math.max(1, usable - 3))
  /** 名字列之后留给「说明」的宽度。 */
  const rowBudget = Math.max(0, usable - 2 - nameWidth)

  const lead = `─ ${title} `
  const top =
    displayWidth(lead) + 1 <= inner
      ? `╭${lead}${'─'.repeat(inner - displayWidth(lead))}╮`
      : `╭${'─'.repeat(inner)}╮`
  const bottom = `╰${'─'.repeat(inner)}╯`
  const footerText = footer === undefined ? '' : clip(footer, usable)

  return (
    <Box flexDirection="column" flexShrink={0}>
      <Text color={BORDER.frame} wrap="truncate-end">
        {top}
      </Text>
      {rows.map((row) => {
        const name = displayWidth(row.name) > nameWidth ? clip(row.name, nameWidth) : row.name
        const padAfter = Math.max(1, nameWidth - displayWidth(name))
        const description =
          rowBudget === 0 ? '' : displayWidth(row.description) > rowBudget ? clip(row.description, rowBudget) : row.description
        const used = 2 + displayWidth(name) + padAfter + displayWidth(description)
        const segments: Segment[] = [
          { text: `${row.selected ? '❯ ' : '  '}${name}${' '.repeat(padAfter)}`, color: row.selected ? ACCENT : undefined, bold: row.selected, dim: !row.selected },
          { text: description, color: row.selected ? ACCENT : undefined, dim: !row.selected },
          { text: ' '.repeat(Math.max(0, usable - used)) },
        ]
        return (
          <SegmentedLine
            key={row.key}
            segments={[
              { text: '│', color: BORDER.frame },
              { text: ' ' },
              ...segments,
              { text: ' ' },
              { text: '│', color: BORDER.frame },
            ]}
          />
        )
      })}
      {footer === undefined ? null : (
        <SegmentedLine
          segments={[
            { text: '│', color: BORDER.frame },
            { text: ' ' },
            { text: footerText, dim: true },
            { text: ' '.repeat(Math.max(0, usable - displayWidth(footerText))) },
            { text: ' ' },
            { text: '│', color: BORDER.frame },
          ]}
        />
      )}
      <Text color={BORDER.frame} wrap="truncate-end">
        {bottom}
      </Text>
    </Box>
  )
}
