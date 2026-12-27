/**
 * 技能选择浮层（/skills 无参数打开，对齐 dsh 的 SkillsPicker）：只读清单 + 回填输入行。
 * 列表渲染走统一 `ListSelection`（行高/选中/筛选/点击契约同源）；数据来自
 * runtime.listSkills()，行 = /名字 + 来源/描述 + 停用/不进目录标记；键盘与鼠标路由
 * 在 App 顶层，本组件纯展示。
 *
 * @module dsc-tui/app/SkillsPicker
 */
import { Text } from 'ink'
import type { JSX } from 'react'
import type { SkillInfoView } from '@pneuma/runtime/contract.js'
import { ListSelection, type ListSelectionBadge, type ListSelectionItem } from './ListSelection.js'
import type { RegisterClick } from './click.js'
import { ACCENT, SEP, STATUS_COLOR, TEXT } from './theme.js'

type SkillsPickerItem = ListSelectionItem & { readonly sourceIndex: number }

export function SkillsPicker({
  skills,
  index,
  query,
  onHighlight,
  onSelect,
  registerClick,
  width,
}: {
  skills: SkillInfoView[]
  index: number
  query: string
  /** 点击未选中项（索引为传入 skills 的下标，筛选后仍映射回原下标）。 */
  onHighlight?: (index: number) => void
  /** 点击已选中项（索引为传入 skills 的下标）。 */
  onSelect?: (index: number) => void
  registerClick?: RegisterClick
  /** 整个浮层宽度；省略沿用 ListSelection 默认。 */
  width?: number
}): JSX.Element {
  const safeIndex = Math.min(index, Math.max(0, skills.length - 1))
  const items: SkillsPickerItem[] = skills.map((skill, sourceIndex) => {
    const badges: ListSelectionBadge[] = []
    // 两个开关语义不同：modelInvocable 管模型目录，userInvocable 管 /技能名 命令。
    if (!skill.modelInvocable) badges.push({ text: '不进目录' })
    if (!skill.userInvocable) badges.push({ text: '无斜杠命令' })
    if (!skill.enabled) badges.push({ text: '已停用', color: STATUS_COLOR.waiting })
    if (skill.problem !== undefined) badges.push({ text: `注意：${skill.problem}`, color: STATUS_COLOR.failed })
    return {
      id: skill.name,
      label: `/${skill.name}`,
      description: `${skill.source}${SEP.gap}${skill.description}`,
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
      filterPlaceholder="（直接输入按名字/描述/来源过滤）"
      showPagination={false}
      emptyText="（没有匹配的技能）"
      onHighlight={onHighlight === undefined ? undefined : (_index, item) => onHighlight(item.sourceIndex)}
      onSelect={onSelect === undefined ? undefined : (_index, item) => onSelect(item.sourceIndex)}
      registerClick={registerClick}
      header={
        <Text {...TEXT.label} color={ACCENT} wrap="truncate-end">
          技能（{skills.length} 个）
          <Text {...TEXT.secondary}>{SEP.gap}点击选中、再点回填 · Enter 把 /技能名 灌回输入行 · 启停在桌面端技能中心</Text>
        </Text>
      }
      footer={
        <Text {...TEXT.secondary} wrap="truncate-end">
          ↑↓ 选择 · Enter 回填 · Esc 关闭 · 停用的技能要先在桌面端技能中心启用才会被加载
        </Text>
      }
    />
  )
}
