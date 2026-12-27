/**
 * 模式选择浮层（/preset 无参数打开，对齐 dsh 裸命令开 picker）：列表渲染走统一
 * `ListSelection`（行高/选中行/筛选/点击契约与其它 picker 同源）；当前/默认/内置
 * 标记作为 badges 与描述，输入即筛选由 App 投影后传入，本组件纯展示。
 *
 * @module dsc-tui/app/PresetPicker
 */
import { Text } from 'ink'
import type { JSX } from 'react'
import type { PresetView } from '@pneuma/runtime/contract.js'
import { ListSelection, type ListSelectionBadge, type ListSelectionItem } from './ListSelection.js'
import type { RegisterClick } from './click.js'
import { ACCENT, SEP, STATUS_COLOR, TEXT } from './theme.js'

type PresetPickerItem = ListSelectionItem & { readonly sourceIndex: number }

export function PresetPicker({
  presets,
  current,
  defaultName,
  index,
  query,
  onHighlight,
  onSelect,
  registerClick,
  width,
}: {
  presets: PresetView[]
  /** 当前会话正在用的模式名。 */
  current: string
  /** 新会话默认用的模式名。 */
  defaultName: string
  index: number
  query: string
  /** 点击未选中项（索引为传入 presets 的下标，筛选后仍映射回原下标）。 */
  onHighlight?: (index: number) => void
  /** 点击已选中项（索引为传入 presets 的下标）。 */
  onSelect?: (index: number) => void
  registerClick?: RegisterClick
  /** 整个浮层宽度；省略沿用 ListSelection 默认。 */
  width?: number
}): JSX.Element {
  const safeIndex = Math.min(index, Math.max(0, presets.length - 1))
  const items: PresetPickerItem[] = presets.map((preset, sourceIndex) => {
    const isCurrent = preset.name === current
    const badges: ListSelectionBadge[] = []
    if (isCurrent) badges.push({ text: '✓ 当前', color: STATUS_COLOR.done })
    if (!isCurrent && preset.name === defaultName) badges.push({ text: '默认', color: STATUS_COLOR.waiting })
    if (preset.builtin) badges.push({ text: '内置' })
    if (preset.problem !== undefined) badges.push({ text: `注意：${preset.problem}`, color: STATUS_COLOR.failed })
    return {
      id: preset.name,
      label: preset.label,
      description: `${preset.name}${SEP.gap}${preset.description}`,
      badges,
      sourceIndex,
    }
  })
  return (
    <ListSelection
      items={items}
      selectedIndex={safeIndex}
      query={query}
      width={width}
      filterable
      fields={['id', 'label', 'description']}
      filterPlaceholder="（直接输入按显示名/名字/说明过滤）"
      showPagination={false}
      emptyText="（没有匹配的模式）"
      onHighlight={onHighlight === undefined ? undefined : (_index, item) => onHighlight(item.sourceIndex)}
      onSelect={onSelect === undefined ? undefined : (_index, item) => onSelect(item.sourceIndex)}
      registerClick={registerClick}
      header={
        <Text {...TEXT.label} color={ACCENT} wrap="truncate-end">
          模式选择（{presets.length} 个）
          <Text {...TEXT.secondary}>
            {SEP.gap}点击选中、再点切换 · Enter 切换（写进会话记录，恢复会话时跟着回来）
          </Text>
        </Text>
      }
      footer={
        <Text {...TEXT.secondary} wrap="truncate-end">
          ↑↓ 选择 · Enter 切换 · Esc 关闭 · 带参数切换走 /preset &lt;名字&gt;
        </Text>
      }
    />
  )
}
