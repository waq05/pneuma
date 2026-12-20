/**
 * 快捷键指南 / 键位表（`?` 或 `/keymap`）：从 `keybinding-model` 的注册表按上下文分组
 * 展示动作、当前键位、标题与说明；冲突/非法覆盖在顶部告警。整屏滚动窗口在 App（这里
 * 只收切片）；纯展示。
 *
 * @module dsc-tui/app/KeymapOverlay
 */
import { Box, Text } from 'ink'
import type { JSX } from 'react'
import type { Keymap } from './keybinding-model.js'
import type { KeyContext } from './keybinding-model.js'
import { PickerFrame } from './PickerFrame.js'
import { ACCENT, MARK, STATUS_COLOR, TEXT } from './theme.js'

export interface KeymapRow {
  actionId: string
  title: string
  keys: string
  description: string
  context: KeyContext
  group: string
}

/** 键位表 → 可渲染行（按上下文/组排序；App 与这里共用，窗口切片由 App 切）。 */
export function keymapRows(keymap: Keymap): KeymapRow[] {
  const rows: KeymapRow[] = []
  for (const entry of keymap.entries) {
    rows.push({
      actionId: entry.action.id,
      title: entry.action.title,
      keys: entry.labels.length === 0 ? '（未绑定）' : entry.labels.join(' / '),
      description: entry.action.description ?? '',
      context: entry.action.context,
      group: entry.action.group ?? entry.action.context,
    })
  }
  rows.sort((left, right) => {
    if (left.context !== right.context) return left.context.localeCompare(right.context)
    if (left.group !== right.group) return left.group.localeCompare(right.group)
    return left.title.localeCompare(right.title)
  })
  return rows
}

export function KeymapOverlay({
  rows,
  warnings,
  start,
  index,
  title,
}: {
  rows: readonly KeymapRow[]
  warnings?: readonly { message: string }[]
  start: number
  index: number
  title?: string
}): JSX.Element {
  const safe = Math.max(0, Math.min(index, rows.length - 1))
  return (
    <PickerFrame>
      <Text {...TEXT.label} color={ACCENT} wrap="truncate-end">
        {title ?? '快捷键指南'} · {rows.length} 个动作
        {start > 0 ? ` · 第 ${start + 1} 项起` : ''}
      </Text>
      {warnings !== undefined && warnings.length > 0 ? (
        <Text {...TEXT.label} color={STATUS_COLOR.waiting} wrap="truncate-end">
          ⚠ {warnings[0]?.message}
          {warnings.length > 1 ? `（另有 ${warnings.length - 1} 条）` : ''}
        </Text>
      ) : null}
      {rows.length === 0 ? <Text {...TEXT.secondary}>（没有注册的键位动作）</Text> : null}
      {rows.slice(start).map((row, offset) => {
        const position = start + offset
        const selected = position === safe
        return (
          <Box key={row.actionId} flexShrink={0}>
            <Text color={selected ? ACCENT : undefined}>{selected ? MARK.selected : MARK.idle}</Text>
            <Text {...(selected ? { bold: true } : TEXT.secondary)}>
              {row.title}
            </Text>
            <Text color={ACCENT}> · {row.keys}</Text>
            <Text {...TEXT.secondary}>
              {' '}
              [{row.context}]
            </Text>
            {row.description === '' ? null : <Text {...TEXT.secondary}> — {row.description}</Text>}
          </Box>
        )
      })}
      <Text {...TEXT.secondary} wrap="truncate-end">
        ↑↓ 滚动列表 · Esc 关闭；键位可在 ~/.dsc/tui-prefs.json 的 keybindingOverrides 覆盖
      </Text>
    </PickerFrame>
  )
}
