/**
 * 统一列表选择器纯模型（泛型，不碰 React / ink）。
 *
 * 覆盖 picker / 设置页 / 模型列表等共用行为：
 * - 过滤：`filterItems` 大小写不敏感子串；支持字段白名单或函数取值；未给字段时搜对象
 *   所有字符串/数字字段（浅层递归，防环靠深度上限）。
 * - 选择：`selectedIndex` 是过滤后列表里的下标；`selected` 存**原始 items 下标**的多选集合，
 *   因此换过滤词不会丢已勾选项。
 * - 分页/焦点跟随：状态记 `windowStart` 与 `pageSize`，`visibleWindow(state, total)` 返回
 *   当前可见窗口（焦点永远在窗口内；越界时最小滚动把焦点拉回来）；`moveSelection` /
 *   `selectItem` / `pageMove` 会同步更新 `windowStart`。
 * - `total` 参数可由调用方显式传入（例如外部过滤/懒加载后的可选项总数）；省略时用
 *   `state.total`（过滤后默认 = `filtered.length`）。
 *
 * @module dsc-tui/app/list-selection
 */

/** 过滤字段：对象的键，或取字符串的函数。 */
export type ListFilterField<T> = keyof T | ((item: T) => unknown)

export interface ListStateOptions<T> {
  readonly items: readonly T[]
  /** 可选项总数；省略时取过滤后条目数。 */
  readonly total?: number
  /** 每页/窗口可见行数；默认 10，至少 1。 */
  readonly pageSize?: number
  /** 初始过滤词；默认空串（全匹配）。 */
  readonly filter?: string
  /** 过滤字段；不传则搜条目所有字段。 */
  readonly fields?: readonly ListFilterField<T>[]
}

export interface ListState<T> {
  /** 完整条目（过滤前）。 */
  readonly items: readonly T[]
  /** 过滤后的条目（保持原顺序）。 */
  readonly filtered: readonly T[]
  /** 过滤后条目在 `items` 里的原下标。 */
  readonly filteredIndices: readonly number[]
  readonly filter: string
  readonly pageSize: number
  /** 最近一次已知的可选项总数（过滤后默认 = filtered.length，或显式传入值）。 */
  readonly total: number
  /** 焦点在 `filtered` 里的下标；-1 = 没有可选项。 */
  readonly selectedIndex: number
  /** 可见窗口在 `filtered`/`total` 坐标系里的起始下标（焦点始终在窗口内）。 */
  readonly windowStart: number
  /** 多选集合：原始 `items` 下标。 */
  readonly selected: ReadonlySet<number>
  readonly fields?: readonly ListFilterField<T>[]
}

/** `visibleWindow` 的结果。 */
export interface VisibleWindow<T> {
  /** 窗口起点（0 基，含）。 */
  readonly start: number
  /** 窗口终点（exclusive）。 */
  readonly end: number
  /** 窗口内槽位数（end - start）。 */
  readonly count: number
  /** 生效的可选项总数。 */
  readonly total: number
  /** 夹好/跟随焦点后的窗口起点（调用方可回写 state.windowStart）。 */
  readonly windowStart: number
  /** 生效焦点下标（total > 0 时至少为 0）。 */
  readonly selectedIndex: number
  /** 窗口内实际条目（`state.filtered` 切片；total 大于 filtered.length 时到 filtered 末尾）。 */
  readonly items: readonly T[]
}

function normalizePageSize(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 10
  return Math.max(1, Math.floor(value))
}

function normalizeExplicitTotal(value: number | undefined): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  return Math.max(0, Math.floor(value))
}

function collectSearchableValues(value: unknown, depth: number, out: string[]): void {
  if (value === null || value === undefined || depth > 3) return
  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    typeof value === 'bigint'
  ) {
    out.push(String(value))
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) collectSearchableValues(item, depth + 1, out)
    return
  }
  if (typeof value === 'object') {
    for (const nested of Object.values(value as Record<string, unknown>)) {
      collectSearchableValues(nested, depth + 1, out)
    }
  }
}

function searchableText<T>(item: T, fields?: readonly ListFilterField<T>[]): string {
  const chunks: string[] = []
  if (fields !== undefined && fields.length > 0) {
    for (const field of fields) {
      const value =
        typeof field === 'function'
          ? field(item)
          : (item as Record<PropertyKey, unknown>)[field as PropertyKey]
      collectSearchableValues(value, 0, chunks)
    }
  } else {
    collectSearchableValues(item, 0, chunks)
  }
  return chunks.join(' ').toLowerCase()
}

function splitByQuery<T>(
  items: readonly T[],
  query: string,
  fields?: readonly ListFilterField<T>[],
): { filtered: T[]; filteredIndices: number[] } {
  const needle = query.trim().toLowerCase()
  const filtered: T[] = []
  const filteredIndices: number[] = []
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index] as T
    if (needle === '' || searchableText(item, fields).includes(needle)) {
      filtered.push(item)
      filteredIndices.push(index)
    }
  }
  return { filtered, filteredIndices }
}

/**
 * 过滤条目：大小写不敏感子串匹配（query 先 trim；空查询返回全部浅拷贝）。
 *
 * `fields` 可给键名或取值函数；省略时搜条目自身（字符串/数字）或对象的全部可枚举字段。
 */
export function filterItems<T>(
  items: readonly T[],
  query: string,
  fields?: readonly ListFilterField<T>[],
): T[] {
  return splitByQuery(items, query, fields).filtered
}

/** 创建列表状态：应用初始过滤，焦点落在第一条（无匹配为 -1），窗口从 0 开始。 */
export function createListState<T>(options: ListStateOptions<T>): ListState<T> {
  const items = [...options.items]
  const pageSize = normalizePageSize(options.pageSize)
  const filter = options.filter ?? ''
  const fields = options.fields
  const { filtered, filteredIndices } = splitByQuery(items, filter, fields)
  const explicitTotal = normalizeExplicitTotal(options.total)
  const total = explicitTotal !== undefined ? explicitTotal : filtered.length
  return {
    items,
    filtered,
    filteredIndices,
    filter,
    pageSize,
    total,
    selectedIndex: total > 0 && filtered.length > 0 ? 0 : -1,
    windowStart: 0,
    selected: new Set<number>(),
    fields,
  }
}

function resolveTotal<T>(state: ListState<T>, total: number | undefined): number {
  const explicit = normalizeExplicitTotal(total)
  if (explicit !== undefined) return explicit
  return Math.max(0, state.total)
}

/** 让窗口跟着焦点走：焦点在窗口外时最小滚动到刚好可见。 */
function followFocus<T>(state: ListState<T>, total: number): ListState<T> {
  const pageSize = state.pageSize
  if (total <= 0) {
    return { ...state, total: 0, selectedIndex: -1, windowStart: 0 }
  }
  const selectedIndex =
    state.selectedIndex < 0 ? 0 : Math.max(0, Math.min(state.selectedIndex, total - 1))
  const maxStart = Math.max(0, total - pageSize)
  let windowStart = Math.max(0, Math.min(state.windowStart, maxStart))
  if (selectedIndex < windowStart) {
    windowStart = Math.min(selectedIndex, maxStart)
  } else if (selectedIndex >= windowStart + pageSize) {
    windowStart = Math.min(selectedIndex - pageSize + 1, maxStart)
  }
  return { ...state, total, selectedIndex, windowStart }
}

/** 当前可见窗口（焦点跟随窗口；不改入参状态）。 */
export function visibleWindow<T>(state: ListState<T>, total?: number): VisibleWindow<T> {
  const effectiveTotal = resolveTotal(state, total)
  if (effectiveTotal <= 0) {
    return {
      start: 0,
      end: 0,
      count: 0,
      total: 0,
      windowStart: 0,
      selectedIndex: -1,
      items: [],
    }
  }
  const pageSize = state.pageSize
  const selectedIndex =
    state.selectedIndex < 0 ? 0 : Math.max(0, Math.min(state.selectedIndex, effectiveTotal - 1))
  const maxStart = Math.max(0, effectiveTotal - pageSize)
  let start = Math.max(0, Math.min(state.windowStart, maxStart))
  if (selectedIndex < start) start = selectedIndex
  else if (selectedIndex >= start + pageSize) start = Math.min(selectedIndex - pageSize + 1, maxStart)
  const end = Math.min(effectiveTotal, start + pageSize)
  const items = state.filtered.slice(start, Math.min(end, state.filtered.length))
  return {
    start,
    end,
    count: end - start,
    total: effectiveTotal,
    windowStart: start,
    selectedIndex,
    items,
  }
}

/**
 * 移动焦点 `delta` 步（可为任意整数）。
 *
 * `loop = true` 时首尾回绕；否则夹在 `[0, total - 1]`。窗口自动跟随焦点。
 */
export function moveSelection<T>(
  state: ListState<T>,
  delta: number,
  total?: number,
  loop = false,
): ListState<T> {
  const effectiveTotal = resolveTotal(state, total)
  if (effectiveTotal <= 0) {
    return { ...state, total: 0, selectedIndex: -1, windowStart: 0 }
  }
  const step = Number.isFinite(delta) ? Math.trunc(delta) : 0
  let next: number
  if (state.selectedIndex < 0 || state.selectedIndex >= effectiveTotal) {
    next = step > 0 ? 0 : step < 0 && loop ? effectiveTotal - 1 : 0
  } else {
    next = state.selectedIndex + step
    if (loop) next = ((next % effectiveTotal) + effectiveTotal) % effectiveTotal
    else next = Math.max(0, Math.min(next, effectiveTotal - 1))
  }
  return followFocus({ ...state, selectedIndex: next, total: effectiveTotal }, effectiveTotal)
}

/** 翻页：焦点移动一整页 `pageSize`，窗口同步翻一页并保证焦点可见。 */
export function pageMove<T>(
  state: ListState<T>,
  direction: number,
  total?: number,
  loop = false,
): ListState<T> {
  const effectiveTotal = resolveTotal(state, total)
  if (effectiveTotal <= 0) {
    return { ...state, total: 0, selectedIndex: -1, windowStart: 0 }
  }
  const sign = direction > 0 ? 1 : direction < 0 ? -1 : 0
  if (sign === 0) return followFocus({ ...state, total: effectiveTotal }, effectiveTotal)
  const pageSize = state.pageSize
  const current =
    state.selectedIndex < 0
      ? 0
      : Math.max(0, Math.min(state.selectedIndex, effectiveTotal - 1))
  let selected = current + sign * pageSize
  if (loop) selected = ((selected % effectiveTotal) + effectiveTotal) % effectiveTotal
  else selected = Math.max(0, Math.min(selected, effectiveTotal - 1))
  const maxStart = Math.max(0, effectiveTotal - pageSize)
  const windowStart = Math.max(0, Math.min(state.windowStart + sign * pageSize, maxStart))
  return followFocus(
    { ...state, selectedIndex: selected, windowStart, total: effectiveTotal },
    effectiveTotal,
  )
}

/** 直接选中第 `index` 个（过滤后下标，夹到合法范围），窗口跟随。 */
export function selectItem<T>(state: ListState<T>, index: number, total?: number): ListState<T> {
  const effectiveTotal = resolveTotal(state, total)
  if (effectiveTotal <= 0) {
    return { ...state, total: 0, selectedIndex: -1, windowStart: 0 }
  }
  const normalized = Number.isFinite(index) ? Math.trunc(index) : 0
  const selectedIndex = Math.max(0, Math.min(normalized, effectiveTotal - 1))
  return followFocus({ ...state, selectedIndex, total: effectiveTotal }, effectiveTotal)
}

/** 列表导航键（真实 picker 的 ↑↓ / PgUp·PgDn / Home·End 共用）。 */
export type ListMoveKey = 'up' | 'down' | 'pageUp' | 'pageDown' | 'home' | 'end'

/**
 * 键盘导航后的焦点下标：复用 `moveSelection` / `pageMove` / `selectItem` 的边界口径。
 * `total <= 0` 返回 0（调用方列表为空时做空操作/提示）。
 */
export function listMoveIndex(
  current: number,
  total: number,
  key: ListMoveKey,
  pageSize = 10,
): number {
  const count = Number.isFinite(total) ? Math.max(0, Math.floor(total)) : 0
  if (count <= 0) return 0
  const items = Array.from({ length: count }, (_, index) => index)
  let state = createListState({ items, pageSize })
  state = selectItem(state, current, count)
  switch (key) {
    case 'home':
      state = selectItem(state, 0, count)
      break
    case 'end':
      state = selectItem(state, count - 1, count)
      break
    case 'pageUp':
      state = pageMove(state, -1, count)
      break
    case 'pageDown':
      state = pageMove(state, 1, count)
      break
    case 'up':
      state = moveSelection(state, -1, count)
      break
    case 'down':
    default:
      state = moveSelection(state, 1, count)
      break
  }
  return Math.max(0, state.selectedIndex)
}

/**
 * 切换多选：`index` 是过滤后下标（默认当前焦点）。集合里存的是**原始 items 下标**，
 * 过滤词变化后已选项不会丢。
 */
export function toggleItem<T>(state: ListState<T>, index?: number): ListState<T> {
  const target = index === undefined ? state.selectedIndex : Number.isFinite(index) ? Math.trunc(index) : -1
  const original = state.filteredIndices[target]
  if (original === undefined) return state
  const selected = new Set(state.selected)
  if (selected.has(original)) selected.delete(original)
  else selected.add(original)
  return { ...state, selected }
}

/** 更新过滤词：重算过滤结果，焦点回到第一条（无匹配 -1），窗口回顶；多选保留。 */
export function setFilter<T>(state: ListState<T>, query: string, total?: number): ListState<T> {
  const { filtered, filteredIndices } = splitByQuery(state.items, query, state.fields)
  const explicitTotal = normalizeExplicitTotal(total)
  const nextTotal = explicitTotal !== undefined ? explicitTotal : filtered.length
  return {
    ...state,
    filter: query,
    filtered,
    filteredIndices,
    total: nextTotal,
    selectedIndex: nextTotal > 0 && filtered.length > 0 ? 0 : -1,
    windowStart: 0,
  }
}
