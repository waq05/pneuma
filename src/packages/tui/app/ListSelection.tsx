/**
 * 通用可复用列表选择器（Ink 6，纯受控 + 鼠标命中）。
 *
 * 为什么抽：模型 / 模式 / 技能 / 会话等浮层各自手写列表行、窗口切片与点击映射，
 * 样式和键位语义容易漂移。这里把「条目 → 过滤 → 分组行 → 窗口切片 → 双栏布局」
 * 收成一套纯函数 + 一个只读组件；选中态、筛选词、窗口起点全部由上层控制（与
 * list-selection.ts 的模型口径一致，不碰 useInput——键盘路由仍归 App 顶层）。
 *
 * 行高恒为 1（`LIST_SELECTION_ROW_HEIGHT`）：列表容器上挂一个 `useClickRegion`，
 * 点击发生时按「行号 − 容器绝对顶行」直接映射到当前窗口的显示行，因此分页/分组
 * 标题不会让行号与屏幕错位。分区标题是独立一行（`kind: 'section'`），不抢焦点。
 *
 * 侧边预览：`sidePreview` 可给 `{ title?, lines?, content?, footer? }` 或任意
 * ReactNode；宽度够（`listSelectionLayout`）时自动变左右双栏，列宽和分隔线宽度
 * 由同一份布局函数给出，调用方做行号映射时不用再自己算。
 *
 * @module dsc-tui/app/ListSelection
 */
import { isValidElement, useMemo, useRef } from 'react'
import { Box, Text } from 'ink'
import type { DOMElement } from 'ink'
import type { JSX, ReactNode } from 'react'
import { measuredSpan, useClickRegion, type RegisterClick } from './click.js'
import { createListState, setFilter, type ListFilterField } from './list-selection.js'
import { settingsWindowStart } from './settings-model.js'
import { PickerFrame } from './PickerFrame.js'
import { ACCENT, BORDER, MARK, PAD, SEP, STATUS_COLOR, TEXT } from './theme.js'

/** 每行固定高度（行）：窗口数学与点击行号映射都按 1 行算。 */
export const LIST_SELECTION_ROW_HEIGHT = 1
/** 外框描边 2 + 左右 padding 2（PickerFrame 的固定开销）。 */
export const LIST_SELECTION_FRAME_CHROME = 4
/** 双栏布局的最小内宽：再窄就只看列表（侧预览折到下方会挤掉列表）。 */
export const LIST_SELECTION_SPLIT_MIN_INNER_WIDTH = 64
/** 侧预览最小宽度（列）。 */
export const LIST_SELECTION_MIN_PREVIEW_WIDTH = 24
/** 列表栏最小宽度（列）。 */
export const LIST_SELECTION_MIN_LIST_WIDTH = 28
/** 双栏之间分隔区宽度（竖线 1 + 左右 margin 各 1）。 */
export const LIST_SELECTION_SEPARATOR_WIDTH = 3

/** 行尾徽标：字符串或带颜色的短标签。 */
export interface ListSelectionBadge {
  readonly text: string
  readonly color?: string
}
export type ListSelectionBadgeInput = string | ListSelectionBadge

/** 列表条目：上层给出稳定 id 与展示文字，其余字段可选。 */
export interface ListSelectionItem {
  readonly id: string
  readonly label: string
  readonly description?: string
  /** 分组标题；相邻同组条目之间只画一次标题行。 */
  readonly section?: string
  readonly disabled?: boolean
  /** 该项已勾选/已选定（多选显示 [✓]，单选显示「✓ 已选」）。 */
  readonly selected?: boolean
  readonly badges?: readonly ListSelectionBadgeInput[]
}

/** 侧预览的结构化输入（也可以直接给 ReactNode）。 */
export interface ListSelectionSidePreview {
  readonly title?: string
  readonly lines?: readonly string[]
  readonly content?: ReactNode
  readonly footer?: ReactNode
}

/** 列布局结果：`width` 为终端/容器总列数。 */
export interface ListSelectionLayout {
  readonly width: number
  /** 外框内的可用内容宽度。 */
  readonly innerWidth: number
  readonly split: boolean
  readonly listWidth: number
  readonly previewWidth: number
  readonly separatorWidth: number
}

/**
 * 计算列布局：总宽扣掉外框与 padding 后，够宽且有预览时分左右两栏；
 * `listWidth + separatorWidth + previewWidth === innerWidth`（不 split 时预览宽 0）。
 */
export function listSelectionLayout(
  width: number,
  options?: { readonly preview?: boolean },
): ListSelectionLayout {
  const normalized = Number.isFinite(width) ? Math.max(20, Math.floor(width)) : 80
  const innerWidth = Math.max(12, normalized - LIST_SELECTION_FRAME_CHROME)
  const canSplit =
    options?.preview === true &&
    innerWidth >= LIST_SELECTION_SPLIT_MIN_INNER_WIDTH
  if (!canSplit) {
    return { width: normalized, innerWidth, split: false, listWidth: innerWidth, previewWidth: 0, separatorWidth: 0 }
  }
  const maxPreview = innerWidth - LIST_SELECTION_MIN_LIST_WIDTH - LIST_SELECTION_SEPARATOR_WIDTH
  const desired = Math.max(LIST_SELECTION_MIN_PREVIEW_WIDTH, Math.floor(innerWidth * 0.42))
  const previewWidth = Math.min(desired, maxPreview)
  if (previewWidth < LIST_SELECTION_MIN_PREVIEW_WIDTH) {
    return { width: normalized, innerWidth, split: false, listWidth: innerWidth, previewWidth: 0, separatorWidth: 0 }
  }
  return {
    width: normalized,
    innerWidth,
    split: true,
    listWidth: innerWidth - LIST_SELECTION_SEPARATOR_WIDTH - previewWidth,
    previewWidth,
    separatorWidth: LIST_SELECTION_SEPARATOR_WIDTH,
  }
}

/** 默认搜索文本：id / label / description / section / badges 拼起来。 */
export function listSelectionSearchText(item: ListSelectionItem): string {
  const badges = (item.badges ?? []).map((badge) => (typeof badge === 'string' ? badge : badge.text))
  return [item.id, item.label, item.description ?? '', item.section ?? '', ...badges].join(' ')
}

/** 过滤 + 生成显示行（分组标题 + 条目）的纯模型。 */
export type ListSelectionRow<T extends ListSelectionItem = ListSelectionItem> =
  | { readonly kind: 'section'; readonly key: string; readonly label: string }
  | {
      readonly kind: 'item'
      readonly key: string
      readonly item: T
      /** 过滤后下标（selectedIndex 的口径）。 */
      readonly index: number
      /** 原始 items 下标（与 list-selection 的多选集合口径一致）。 */
      readonly originalIndex: number
    }

export interface ListSelectionModel<T extends ListSelectionItem = ListSelectionItem> {
  readonly filtered: readonly T[]
  readonly filteredIndices: readonly number[]
  readonly rows: readonly ListSelectionRow<T>[]
  /** 过滤后下标 → rows 下标。 */
  readonly itemRowIndices: readonly number[]
}

/**
 * 过滤条目并展开成显示行。过滤复用 list-selection.ts 的 `createListState`
 * （大小写不敏感子串、原始下标保留）；分组标题只出现在条目行之前。
 */
export function buildListSelectionModel<T extends ListSelectionItem>(
  items: readonly T[],
  query = '',
  fields?: readonly ListFilterField<T>[],
): ListSelectionModel<T> {
  const effectiveFields =
    fields !== undefined && fields.length > 0
      ? fields
      : ([listSelectionSearchText] as readonly ListFilterField<T>[])
  const base = createListState({ items, fields: effectiveFields })
  const state = query === '' ? base : setFilter(base, query)
  const rows: ListSelectionRow<T>[] = []
  const itemRowIndices: number[] = []
  let lastSection: string | undefined
  for (let index = 0; index < state.filtered.length; index += 1) {
    const item = state.filtered[index] as T
    const section = item.section
    if (section !== undefined && section !== '') {
      if (section !== lastSection) {
        rows.push({ kind: 'section', key: `section:${index}:${section}`, label: section })
        lastSection = section
      }
    } else {
      lastSection = undefined
    }
    itemRowIndices.push(rows.length)
    rows.push({
      kind: 'item',
      key: `item:${item.id}:${index}`,
      item,
      index,
      originalIndex: state.filteredIndices[index] ?? -1,
    })
  }
  return {
    filtered: state.filtered,
    filteredIndices: state.filteredIndices,
    rows,
    itemRowIndices,
  }
}

/** 窗口切片结果与分页指示数据。 */
export interface ListSelectionWindow<T extends ListSelectionItem = ListSelectionItem> {
  readonly start: number
  readonly end: number
  readonly count: number
  readonly total: number
  /** 当前页（1 基；无条目时 0）。 */
  readonly page: number
  readonly pages: number
  readonly hasBefore: boolean
  readonly hasAfter: boolean
  readonly rows: readonly ListSelectionRow<T>[]
  /** 夹到合法范围后的过滤后选中下标；无条目/空过滤为 -1。 */
  readonly selectedIndex: number
  /** 选中条目在 rows 里的下标；无选中为 -1。 */
  readonly selectedRow: number
}

/** 把过滤后选中下标夹到合法范围并换算成 rows 下标；-1 表示没有选中。 */
export function listSelectionSelectedRow<T extends ListSelectionItem>(
  model: ListSelectionModel<T>,
  selectedIndex: number,
): number {
  if (model.filtered.length === 0) return -1
  const raw = Number.isFinite(selectedIndex) ? Math.trunc(selectedIndex) : 0
  const index = Math.max(0, Math.min(raw, model.filtered.length - 1))
  return model.itemRowIndices[index] ?? -1
}

/**
 * 按选中项与 pageSize 计算可见窗口：缺省用 `settingsWindowStart` 让焦点留在窗口内；
 * 显式给 `windowStart` 时夹到合法范围，但选中行被滚出窗口仍会拉回来（受控窗口也能
 * 保证选中项可见）。
 */
export function listSelectionWindow<T extends ListSelectionItem>(
  model: ListSelectionModel<T>,
  options: {
    readonly selectedIndex?: number
    readonly pageSize?: number
    readonly windowStart?: number
  } = {},
): ListSelectionWindow<T> {
  const total = model.rows.length
  const pageSize = Math.max(
    1,
    Number.isFinite(options.pageSize) ? Math.floor(options.pageSize as number) : 10,
  )
  const rawIndex = options.selectedIndex ?? 0
  const selectedIndex =
    model.filtered.length === 0
      ? -1
      : Math.max(0, Math.min(Number.isFinite(rawIndex) ? Math.trunc(rawIndex) : 0, model.filtered.length - 1))
  const selectedRow = selectedIndex < 0 ? -1 : model.itemRowIndices[selectedIndex] ?? -1
  const maxStart = Math.max(0, total - pageSize)
  let start = 0
  if (options.windowStart !== undefined && Number.isFinite(options.windowStart)) {
    start = Math.max(0, Math.min(Math.trunc(options.windowStart), maxStart))
    if (selectedRow >= 0 && (selectedRow < start || selectedRow >= start + pageSize)) {
      start = settingsWindowStart(selectedRow, pageSize, total)
    }
  } else if (selectedRow >= 0) {
    start = settingsWindowStart(selectedRow, pageSize, total)
  }
  const end = Math.min(total, start + pageSize)
  const pages = total === 0 ? 0 : Math.ceil(total / pageSize)
  // 页号按焦点所在行算（窗口按焦点居中滚动，按 start 算会出现“窗口在第 2 页但页码 1”）。
  const page =
    pages === 0 || selectedRow < 0
      ? 0
      : Math.min(pages, Math.floor(selectedRow / pageSize) + 1)
  return {
    start,
    end,
    count: end - start,
    total,
    page,
    pages,
    hasBefore: start > 0,
    hasAfter: end < total,
    rows: model.rows.slice(start, end),
    selectedIndex,
    selectedRow,
  }
}

/** 点击一行时的语义（与现有 picker「先选中、再点执行」一致）。 */
export type ListSelectionClickAction = 'highlight' | 'select' | 'toggle' | 'ignore'

export function listSelectionClickAction(
  index: number,
  selectedIndex: number,
  item: Pick<ListSelectionItem, 'disabled'> | undefined,
  multiSelect = false,
): ListSelectionClickAction {
  if (item === undefined || item.disabled === true) return 'ignore'
  if (!Number.isFinite(index) || index < 0) return 'ignore'
  if (index !== selectedIndex) return 'highlight'
  return multiSelect ? 'toggle' : 'select'
}

/** 判断侧预览输入是结构化对象还是直接给的 ReactNode。 */
export function isListSelectionSidePreview(value: unknown): value is ListSelectionSidePreview {
  if (typeof value !== 'object' || value === null || Array.isArray(value) || isValidElement(value)) return false
  const record = value as Record<string, unknown>
  return 'title' in record || 'lines' in record || 'content' in record || 'footer' in record
}

/** 组件 props。 */
export interface ListSelectionProps<T extends ListSelectionItem = ListSelectionItem> {
  readonly items: readonly T[]
  /** 是否显示筛选行；缺省 false。 */
  readonly filterable?: boolean
  /** 受控筛选词（与 list-selection.ts 同口径）。 */
  readonly query?: string
  /** 终端/容器总宽（列）；缺省 100。 */
  readonly width?: number
  /** 终端/容器总高（行）；缺省由 pageSize 自适应（不固定外框高度）。 */
  readonly height?: number
  /** 高亮项在过滤后列表里的下标（受控）。 */
  readonly selectedIndex?: number
  /** 窗口起始行（受控可选；同 `window`，windowStart 优先）。 */
  readonly windowStart?: number
  /** `windowStart` 的别名。 */
  readonly window?: number
  /** 每页/窗口可见行数（缺省按 height 推，再缺省 10）。 */
  readonly pageSize?: number
  /** 右侧预览：结构化 title/lines 或任意 ReactNode。 */
  readonly sidePreview?: ListSelectionSidePreview | ReactNode
  /** 多选：行前画 [✓]/[ ]，再点已选中行触发 onToggle。 */
  readonly multiSelect?: boolean
  onHighlight?: (index: number, item: T) => void
  onSelect?: (index: number, item: T) => void
  onToggle?: (index: number, item: T) => void
  readonly emptyText?: string
  readonly filterPlaceholder?: string
  readonly footer?: ReactNode
  readonly hint?: ReactNode
  /** 列表上方的标题/描述行（自定义 ReactNode；不参与筛选与点击）。 */
  readonly header?: ReactNode
  /** 是否显示内置分页行（默认 true；旧 picker 迁移时关掉以保持逐行几何）。 */
  readonly showPagination?: boolean
  /** 自定义过滤字段（缺省搜 id/label/description/section/badges）。 */
  readonly fields?: readonly ListFilterField<T>[]
  readonly registerClick?: RegisterClick
}

export function ListSelection<T extends ListSelectionItem = ListSelectionItem>({
  items,
  filterable = false,
  query = '',
  width,
  height,
  selectedIndex = 0,
  windowStart,
  window: windowAlias,
  pageSize,
  sidePreview,
  multiSelect = false,
  onHighlight,
  onSelect,
  onToggle,
  emptyText,
  filterPlaceholder,
  footer,
  hint,
  header,
  showPagination = true,
  fields,
  registerClick,
}: ListSelectionProps<T>): JSX.Element {
  const layoutWidth = width ?? 100
  const layout = listSelectionLayout(layoutWidth, { preview: sidePreview !== undefined && sidePreview !== null })
  const model = useMemo(() => buildListSelectionModel(items, query, fields), [items, query, fields])
  const chromeRows =
    (header === undefined || header === null ? 0 : 1) +
    (filterable ? 1 : 0) +
    (showPagination ? 1 : 0) +
    (footer === undefined || footer === null ? 0 : 1) +
    (hint === undefined || hint === null ? 0 : 1)
  const resolvedPageSize =
    pageSize !== undefined && Number.isFinite(pageSize)
      ? Math.max(1, Math.floor(pageSize))
      : height !== undefined && Number.isFinite(height)
        ? Math.max(1, Math.floor(height) - 2 - chromeRows)
        : 10
  const visible = useMemo(
    () =>
      listSelectionWindow(model, {
        selectedIndex,
        pageSize: resolvedPageSize,
        ...(windowStart !== undefined
          ? { windowStart }
          : windowAlias !== undefined
            ? { windowStart: windowAlias }
            : {}),
      }),
    [model, selectedIndex, resolvedPageSize, windowStart, windowAlias],
  )
  const listRef = useRef<DOMElement | null>(null)
  const hasClickHandler = onHighlight !== undefined || onSelect !== undefined || onToggle !== undefined
  useClickRegion(
    listRef,
    registerClick,
    !hasClickHandler
      ? undefined
      : (col, row, top, height_) => {
          if (row < top || row >= top + height_) return false
          const offset = Math.floor((row - top) / LIST_SELECTION_ROW_HEIGHT)
          if (offset < 0 || offset >= visible.rows.length) return false
          const entry = visible.rows[offset]
          if (entry === undefined || entry.kind !== 'item') return false
          const action = listSelectionClickAction(entry.index, visible.selectedIndex, entry.item, multiSelect)
          if (action === 'ignore') return false
          if (action === 'highlight' && onHighlight === undefined) return false
          if (action === 'select' && onSelect === undefined) return false
          if (action === 'toggle' && onToggle === undefined) return false
          const span = measuredSpan(listRef.current)
          if (span === null || col < span.left || col >= span.left + span.width) return false
          if (action === 'highlight') onHighlight?.(entry.index, entry.item)
          else if (action === 'toggle') onToggle?.(entry.index, entry.item)
          else onSelect?.(entry.index, entry.item)
          return true
        },
  )

  const renderRow = (row: ListSelectionRow<T>): JSX.Element => {
    if (row.kind === 'section') {
      return (
        <Text key={row.key} {...TEXT.secondary} wrap="truncate-end">
          ─ {row.label}
        </Text>
      )
    }
    const item = row.item
    const highlighted = row.index === visible.selectedIndex
    const disabled = item.disabled === true
    const checked = multiSelect && item.selected === true
    return (
      <Text key={row.key} wrap="truncate-end">
        <Text {...TEXT.label} color={highlighted ? ACCENT : undefined}>
          {highlighted ? MARK.selected : MARK.idle}
        </Text>
        {multiSelect ? (
          <Text {...TEXT.label} color={checked ? STATUS_COLOR.done : undefined}>
            {checked ? '[✓] ' : '[ ] '}
          </Text>
        ) : null}
        <Text
          {...(disabled ? TEXT.secondary : TEXT.body)}
          color={highlighted && !disabled ? ACCENT : undefined}
        >
          {item.label}
        </Text>
        {!multiSelect && item.selected === true ? (
          <Text {...TEXT.label} color={STATUS_COLOR.done}>
            {SEP.gap}✓ 已选
          </Text>
        ) : null}
        {item.description !== undefined && item.description !== '' ? (
          <Text {...TEXT.secondary}>
            {SEP.gap}
            {item.description}
          </Text>
        ) : null}
        {(item.badges ?? []).map((badge, badgeIndex) => {
          const normalized = typeof badge === 'string' ? { text: badge } : badge
          return (
            <Text key={badgeIndex} {...TEXT.label} color={normalized.color}>
              {SEP.gap}
              {normalized.text}
            </Text>
          )
        })}
        {disabled ? (
          <Text {...TEXT.secondary}>
            {SEP.gap}（不可用）
          </Text>
        ) : null}
      </Text>
    )
  }

  const renderPreview = (): ReactNode => {
    if (sidePreview === undefined || sidePreview === null || sidePreview === false) return null
    if (typeof sidePreview === 'string' || typeof sidePreview === 'number') {
      return (
        <Text {...TEXT.body} wrap="truncate-end">
          {String(sidePreview)}
        </Text>
      )
    }
    if (!isListSelectionSidePreview(sidePreview)) return sidePreview as ReactNode
    return (
      <>
        {sidePreview.title !== undefined ? (
          <Text {...TEXT.label} color={ACCENT} wrap="truncate-end">
            {sidePreview.title}
          </Text>
        ) : null}
        {sidePreview.lines !== undefined ? (
          sidePreview.lines.length === 0 ? (
            <Text {...TEXT.secondary}>（暂无内容）</Text>
          ) : (
            sidePreview.lines.map((line, index) => (
              <Text key={index} {...TEXT.secondary} wrap="truncate-end">
                {line === '' ? ' ' : line}
              </Text>
            ))
          )
        ) : null}
        {sidePreview.content}
        {sidePreview.footer}
      </>
    )
  }

  const filterLine = filterable ? (
    <Text wrap="truncate-end">
      <Text {...TEXT.label} color={ACCENT}>
        筛选{' '}
      </Text>
      <Text {...(query === '' ? TEXT.secondary : TEXT.body)}>
        {query === '' ? (filterPlaceholder ?? '（直接输入过滤）') : query}
        <Text {...TEXT.secondary}>▏</Text>
      </Text>
    </Text>
  ) : null

  const listBody =
    model.filtered.length === 0 ? (
      <Text {...TEXT.secondary} wrap="truncate-end">
        {emptyText ?? '（没有匹配项）'}
      </Text>
    ) : (
      visible.rows.map(renderRow)
    )

  const paginationLine = (
    <Text {...TEXT.secondary} wrap="truncate-end">
      {visible.total === 0
        ? '显示 0/0 行'
        : `显示 ${visible.start + 1}–${visible.end}/${visible.total} 行${
            visible.pages > 1 ? ` · 第 ${visible.page}/${visible.pages} 页` : ''
          }`}
    </Text>
  )

  const renderNode = (value: ReactNode): ReactNode =>
    typeof value === 'string' || typeof value === 'number' ? (
      <Text {...TEXT.secondary} wrap="truncate-end">
        {String(value)}
      </Text>
    ) : (
      value
    )

  return (
    <Box
      width={layoutWidth}
      {...(height === undefined ? {} : { height })}
      flexDirection="column"
    >
      <PickerFrame>
        {header === undefined || header === null ? null : renderNode(header)}
        {filterLine}
        <Box flexDirection="row" width={layout.innerWidth} flexShrink={0}>
          <Box ref={listRef} flexDirection="column" width={layout.listWidth} flexShrink={0}>
            {listBody}
          </Box>
          {layout.split ? (
            <>
              <Box
                flexShrink={0}
                marginX={PAD.inline}
                borderStyle="single"
                borderColor={BORDER.frame}
                borderTop={false}
                borderBottom={false}
                borderRight={false}
              />
              <Box flexDirection="column" width={layout.previewWidth} flexShrink={0}>
                {renderPreview()}
              </Box>
            </>
          ) : null}
        </Box>
        {showPagination ? paginationLine : null}
        {footer === undefined || footer === null ? null : renderNode(footer)}
        {hint === undefined || hint === null ? null : renderNode(hint)}
      </PickerFrame>
    </Box>
  )
}
