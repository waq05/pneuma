/**
 * 模型选择浮层（/model 无参数打开）：整屏可点版。列表渲染走统一 `ListSelection`
 * （固定行高、选中行、筛选、点击契约与其它 picker 同源）；键盘与鼠标路由在 App
 * 顶层，本组件纯展示。
 *
 * @module dsc-tui/app/ModelPicker
 */
import { Text } from 'ink'
import type { JSX } from 'react'
import type { ModelChoiceView } from '@pneuma/runtime/contract.js'
import { ListSelection, type ListSelectionItem } from './ListSelection.js'
import type { RegisterClick } from './click.js'
import { ACCENT, SEP, TEXT } from './theme.js'

type ModelPickerItem = ListSelectionItem & { readonly sourceIndex: number }

export function ModelPicker({
  models,
  index,
  query,
  onHighlight,
  onSelect,
  registerClick,
  width,
}: {
  models: ModelChoiceView[]
  index: number
  query: string
  /** 点击未选中项（索引为传入 models 的下标，筛选后仍映射回原下标）。 */
  onHighlight?: (index: number) => void
  /** 点击已选中项（索引为传入 models 的下标）。 */
  onSelect?: (index: number) => void
  registerClick?: RegisterClick
  /** 整个浮层宽度；省略沿用 ListSelection 默认。 */
  width?: number
}): JSX.Element {
  const safeIndex = Math.min(index, Math.max(0, models.length - 1))
  const items: ModelPickerItem[] = models.map((choice, sourceIndex) => ({
    id: choice.value,
    label: choice.value,
    description: choice.description,
    sourceIndex,
  }))
  return (
    <ListSelection
      items={items}
      selectedIndex={safeIndex}
      query={query}
      width={width}
      filterable
      fields={['id', 'label', 'description']}
      filterPlaceholder="（直接输入按端点/模型/说明过滤）"
      showPagination={false}
      emptyText="（没有匹配的模型）"
      onHighlight={onHighlight === undefined ? undefined : (_index, item) => onHighlight(item.sourceIndex)}
      onSelect={onSelect === undefined ? undefined : (_index, item) => onSelect(item.sourceIndex)}
      registerClick={registerClick}
      header={
        <Text {...TEXT.label} color={ACCENT} wrap="truncate-end">
          模型选择（{models.length} 个）
          <Text {...TEXT.secondary}>{SEP.gap}点击选中、再点应用 · Enter 切换（下一次请求生效）</Text>
        </Text>
      }
      footer={
        <Text {...TEXT.secondary} wrap="truncate-end">
          ↑↓ 选择 · Enter 切换 · Esc 关闭
        </Text>
      }
    />
  )
}
