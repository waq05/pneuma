/**
 * 反向历史搜索模型（Ctrl+R，纯函数，不碰 React / ink）。
 *
 * 历史口径与 `history-store` 一致：**新的在前**（`loadHistory()` 读出来就是倒序）。搜索
 * 结果保持这个顺序（最近优先），按原文精确去重（保留最近一条），匹配不区分大小写、按
 * 子串命中；返回的索引是原 `history` 数组下标，高亮区间是原文里的 UTF-16 `[start, end)`。
 *
 * 状态里带 `preview`（当前选中匹配的文本；无匹配时回退 draft）供 footer 预览；
 * `accept` 取选中项（无匹配回退 draft），`cancel` 还原打开搜索前的 draft。
 *
 * @module dsc-tui/app/history-search
 */

/** 高亮区间：原文本里的 UTF-16 `[start, end)`。 */
export interface HighlightRange {
  readonly start: number
  readonly end: number
}

/** 一条匹配：原始历史下标 + 条目文本 + 全部命中区间。 */
export interface HistorySearchMatch {
  readonly index: number
  readonly text: string
  readonly ranges: readonly HighlightRange[]
}

/** 搜索状态（不可变；所有操作返回新对象）。 */
export interface HistorySearchState {
  /** 历史（新的在前，原样保留）。 */
  readonly history: readonly string[]
  /** 打开搜索前的输入框草稿（cancel 时还原）。 */
  readonly draft: string
  /** 当前查询字符串。 */
  readonly query: string
  /** 当前匹配列表（最近优先、去重）。 */
  readonly matches: readonly HistorySearchMatch[]
  /** 当前选中匹配在 matches 里的下标；-1 = 无匹配。 */
  readonly selectedIndex: number
  /** 是否处于搜索中。 */
  readonly active: boolean
  /** 预览文本：选中匹配的文本；无匹配/no selection 时是 draft。 */
  readonly preview: string
}

/** accept / cancel 的结果：取回值 + 退出搜索后的状态。 */
export interface HistorySearchResult {
  readonly value: string
  readonly state: HistorySearchState
}

const SPECIAL_CHARS = /[.*+?^${}()|[\]\\]/g

function escapeRegExp(text: string): string {
  return text.replace(SPECIAL_CHARS, '\\$&')
}

function rangesFromRegex(text: string, pattern: RegExp): HighlightRange[] {
  const ranges: HighlightRange[] = []
  pattern.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = pattern.exec(text)) !== null) {
    const matched = match[0]
    if (matched.length === 0) {
      pattern.lastIndex += 1
      continue
    }
    ranges.push({ start: match.index, end: match.index + matched.length })
  }
  return ranges
}

function rangesFromLowercase(text: string, lowerText: string, lowerQuery: string): HighlightRange[] {
  const ranges: HighlightRange[] = []
  if (lowerQuery.length === 0) return ranges
  let from = 0
  for (;;) {
    const at = lowerText.indexOf(lowerQuery, from)
    if (at === -1) break
    ranges.push({ start: at, end: at + lowerQuery.length })
    from = at + Math.max(1, lowerQuery.length)
  }
  // 大小写转换改变长度时（极少数 Unicode 字符），区间可能对不上原文；按原文长度夹住。
  return ranges
    .filter((range) => range.start < text.length)
    .map((range) => ({ start: range.start, end: Math.min(range.end, text.length) }))
}

function highlightRanges(text: string, query: string): HighlightRange[] {
  if (query.length === 0) return []
  try {
    const pattern = new RegExp(escapeRegExp(query), 'giu')
    return rangesFromRegex(text, pattern)
  } catch {
    return rangesFromLowercase(text, text.toLowerCase(), query.toLowerCase())
  }
}

/**
 * 在历史里做不区分大小写的子串搜索。
 *
 * 输入 `history` 按「新的在前」排列（与 `history-store` 一致）；结果按此顺序返回（最近
 * 优先），重复条目只保留首次（最近）出现。空查询匹配所有条目（高亮区间为空）。每条匹配
 * 带原数组下标与全部命中区间。
 */
export function searchMatches(history: readonly string[], query: string): HistorySearchMatch[] {
  const matches: HistorySearchMatch[] = []
  const seen = new Set<string>()
  for (let index = 0; index < history.length; index += 1) {
    const text = history[index] ?? ''
    if (seen.has(text)) continue
    const ranges = highlightRanges(text, query)
    if (query.length > 0 && ranges.length === 0) continue
    seen.add(text)
    matches.push({ index, text, ranges })
  }
  return matches
}

function previewOf(state: Pick<HistorySearchState, 'matches' | 'selectedIndex' | 'draft'>): string {
  const selected = state.matches[state.selectedIndex]
  return selected !== undefined ? selected.text : state.draft
}

/** 打开搜索：初始查询为空（匹配全部历史，最近优先），选中第一条。 */
export function createHistorySearch(history: readonly string[], draft = ''): HistorySearchState {
  const copied = [...history]
  const matches = searchMatches(copied, '')
  return {
    history: copied,
    draft,
    query: '',
    matches,
    selectedIndex: matches.length > 0 ? 0 : -1,
    active: true,
    preview: matches[0]?.text ?? draft,
  }
}

/** 更新查询：重新过滤匹配，选中第一条（无匹配则 -1）。 */
export function updateQuery(state: HistorySearchState, query: string): HistorySearchState {
  const matches = searchMatches(state.history, query)
  const selectedIndex = matches.length > 0 ? 0 : -1
  const next: HistorySearchState = {
    ...state,
    query,
    matches,
    selectedIndex,
    active: true,
    preview: '',
  }
  return { ...next, preview: previewOf(next) }
}

/**
 * 循环切换匹配：`direction > 0` 向后（更旧，下标 +），`direction < 0` 向前（更新，下标 -），
 * 到头回绕。无匹配时原样返回。
 */
export function cycleMatch(state: HistorySearchState, direction: number): HistorySearchState {
  const count = state.matches.length
  if (count === 0) return state
  const step = Number.isFinite(direction) ? Math.trunc(direction) : 0
  if (step === 0) return state
  const current = state.selectedIndex >= 0 && state.selectedIndex < count ? state.selectedIndex : -1
  let nextIndex: number
  if (current === -1) nextIndex = step > 0 ? 0 : count - 1
  else nextIndex = (((current + step) % count) + count) % count
  const next: HistorySearchState = { ...state, selectedIndex: nextIndex }
  return { ...next, preview: previewOf(next) }
}

/** 接受当前匹配（无匹配回退 draft），退出搜索并返回要回填的值。 */
export function accept(state: HistorySearchState): HistorySearchResult {
  const selected = state.matches[state.selectedIndex]
  const value = selected !== undefined ? selected.text : state.draft
  return {
    value,
    state: { ...state, active: false, preview: value },
  }
}

/** 取消搜索：还原打开前的 draft，清空查询并退出搜索。 */
export function cancel(state: HistorySearchState): HistorySearchResult {
  return {
    value: state.draft,
    state: {
      ...state,
      active: false,
      query: '',
      matches: searchMatches(state.history, ''),
      selectedIndex: -1,
      preview: state.draft,
    },
  }
}
