/**
 * 转录搜索条（Ctrl+F）：单行显示查询词、第 n/m 个匹配、可选预览行。
 * 输入/跳转/关闭由 App 顶层键盘路由处理，本组件纯展示。
 *
 * @module dsc-tui/app/SearchBar
 */
import { Box, Text } from 'ink'
import type { JSX } from 'react'
import { ACCENT, PALETTE, STATUS_COLOR, TEXT } from './theme.js'
import { displayWidth } from './display-width.js'

const clip = (text: string, width: number): string => {
  if (width <= 1) return ''
  let out = ''
  let used = 0
  for (const char of text.replace(/\s+/g, ' ')) {
    const next = displayWidth(char)
    if (used + next > width - 1) return `${out}…`
    out += char
    used += next
  }
  return out
}

export function SearchBar({
  query,
  index,
  total,
  preview,
  columns,
}: {
  query: string
  /** 当前匹配下标（0 基；total=0 时忽略）。 */
  index: number
  total: number
  /** 当前匹配所在行预览（没有匹配可省略）。 */
  preview?: string
  columns: number
}): JSX.Element {
  const width = Math.max(20, columns - 6)
  const count = total <= 0 ? '0/0' : `${String(Math.min(index + 1, total))}/${String(total)}`
  const queryText = clip(query === '' ? '（输入关键词）' : query, Math.max(8, Math.floor(width / 3)))
  const previewText = preview === undefined ? '' : clip(preview, Math.max(8, width - 34 - displayWidth(queryText)))
  return (
    <Box flexShrink={0}>
      <Text color={ACCENT}>搜索：</Text>
      <Text {...(query === '' ? TEXT.secondary : TEXT.body)}>{queryText}</Text>
      <Text color={PALETTE.accent}>▏</Text>
      <Text {...TEXT.label} color={total > 0 ? STATUS_COLOR.waiting : STATUS_COLOR.failed}>
        {' · '}
        {count}
      </Text>
      {previewText === '' ? null : <Text {...TEXT.secondary}>{` · ${previewText}`}</Text>}
      <Text {...TEXT.secondary}>
        {'  · Enter/↓ 下一个 · Shift+Enter/↑ 上一个 · Esc 关闭'}
      </Text>
    </Box>
  )
}
