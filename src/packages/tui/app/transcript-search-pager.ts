/**
 * 转录搜索分页与节流（纯模型，不碰 React / ink）。
 *
 * 复用 `entry-visual-lines` 的可见行布局与 `transcript-search` 的匹配口径（只读 import），
 * 因此分页增量扫出来的匹配与全量扫描逐条一致（同样的 `entryId / line / col / length`）。
 *
 * - `loadNextPage()` 每次只扫描 `pageSize` 个条目（缺省 100），大转录 / 大文本不会一口气
 *   卡住整帧；扫完的匹配累积在仓库里，`getMatches()` 取拷贝；
 * - `matchesFor(query)` 给查询参数时做**全量**扫描（不改变分页状态，方便核对 / 外部查询）；
 *   省略参数返回当前已扫出的匹配；
 * - `setQuery(query)` 重置分页、匹配与当前匹配；
 * - `scheduleSearch(throttleMs)` 用可注入 `clock` 做基于时钟的节流：首次或距上次执行已过
 *   窗口立即执行（从第 0 页重扫当前查询），窗口内的调用合并为一次（`coalesced` 计数），
 *   等窗口过去后的下一次 `scheduleSearch` 或显式 `flushScheduledSearch()` 用**最新查询**
 *   执行；
 * - 当前匹配 `currentIndex / currentMatch` 支持 `nextMatch / prevMatch / setCurrentIndex`，
 *   循环跳转复用 `stepMatch`。
 *
 * 空查询 / 空白查询是空操作：不扫描、匹配为空、`done` 为 true。
 *
 * @module dsc-tui/app/transcript-search-pager
 */
import type { TranscriptEntry } from '@pneuma/runtime/contract.js'
import {
  entryVisualLines,
  type EntryVisualOptions,
  type VisualLine,
} from './entry-visual-lines.js'
import { searchVisualLines, stepMatch, type SearchMatch } from './transcript-search.js'

export interface SearchPagerOptions {
  entries: readonly TranscriptEntry[]
  /** 内容列宽（与视口布局宽度同源）。 */
  width: number
  /** 初始查询；缺省空串。 */
  query?: string
  /** 每页扫描多少个条目；缺省 100。小于 1 / 非有限数回落 100。 */
  pageSize?: number
  /** 主题（预留给匹配高亮渲染；搜索与分页不依赖颜色）。 */
  theme?: string
  /** 是否大小写敏感；缺省 false。 */
  caseSensitive?: boolean
  /** 可注入时钟（毫秒），用于节流判定；缺省 Date.now。 */
  clock?: () => number
  /** 传给 `entryVisualLines` 的附加布局选项（宽度由 `width` 提供）。 */
  visualOptions?: Omit<EntryVisualOptions, 'width'>
  /** 每块思考展开覆盖（与视口同源；搜索命中行与渲染一致）。 */
  thinkingOverrides?: ReadonlyMap<number, boolean>
  toolOverrides?: ReadonlyMap<number, boolean>
  toolDefaultOpen?: boolean
  expandThinking?: boolean
  /** 分页 / 重置 / 当前匹配变化后的可选回调。 */
  onUpdate?: (state: SearchPagerState) => void
}

export interface SearchPagerState {
  query: string
  scannedEntries: number
  totalEntries: number
  done: boolean
  matchCount: number
  currentIndex: number
  currentMatch: SearchMatch | null
}

export interface SearchPageResult {
  /** 已加载页数（1 基；空查询 / 已扫完不增加）。 */
  page: number
  scannedEntries: number
  totalEntries: number
  /** 本页新增匹配数。 */
  matchesAdded: number
  /** 当前查询已扫出的匹配总数。 */
  totalMatches: number
  done: boolean
}

export interface SearchPagerStats {
  /** 实际执行过多少次搜索（`runSearch` / 节流调度真正跑的轮次）。 */
  searchRuns: number
  /** 被节流窗口合并掉的 `scheduleSearch` 调用次数。 */
  coalesced: number
}

export interface SearchPager {
  readonly query: string
  readonly done: boolean
  readonly scannedEntries: number
  readonly totalEntries: number
  readonly matchCount: number
  readonly currentIndex: number
  readonly currentMatch: SearchMatch | null
  readonly theme: string | undefined
  /** 是否有被节流合并、等待执行的搜索。 */
  readonly pendingSearch: boolean
  /** 当前查询已扫出的匹配（拷贝）。 */
  getMatches(): SearchMatch[]
  /**
   * 给定查询时做一次完整扫描（不改变分页 / 当前查询状态）；省略查询参数返回当前
   * 已扫出的匹配拷贝。
   */
  matchesFor(query?: string): SearchMatch[]
  /** 增量扫描下一页；返回本页统计。 */
  loadNextPage(): SearchPageResult
  /** 切换查询并重置分页 / 匹配 / 当前匹配 / 待办调度。 */
  setQuery(query: string): void
  /**
   * 增量更新条目表（流式快照）：只重扫「引用变化」的已扫描尾段，不重置整轮分页扫描。
   * 返回是否可能改变了匹配 / 完成状态（调用方据此刷新与继续翻页）。
   */
  updateEntries(entries: readonly TranscriptEntry[]): boolean
  /** 按当前查询从第 0 页重新扫描一页（不改变查询字符串）。 */
  runSearch(): SearchPageResult
  /**
   * 节流调度：首次或距上次执行 >= throttleMs 立即执行并返回 true；窗口内合并返回 false
   * （等窗口过去后的下一次调用或 flushScheduledSearch 执行）。
   */
  scheduleSearch(throttleMs: number): boolean
  /** 强制执行被合并的待办搜索（用最新查询）；没有待办返回 false。 */
  flushScheduledSearch(): boolean
  setCurrentIndex(index: number): void
  nextMatch(): SearchMatch | null
  prevMatch(): SearchMatch | null
  state(): SearchPagerState
  stats(): SearchPagerStats
}

function normalizeQuery(query: string | undefined): string {
  return typeof query === 'string' ? query.trim() : ''
}

function normalizePageSize(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value < 1) return 100
  return Math.floor(value)
}

function cloneMatch(match: SearchMatch): SearchMatch {
  return { ...match }
}

/**
 * 创建转录搜索分页器。
 *
 * 初始化不自动扫描：传入非空 `query` 后由 `loadNextPage()` 逐页扫，或调 `scheduleSearch`
 * 从第 0 页启动。
 */
export function createSearchPager(options: SearchPagerOptions): SearchPager {
  let entries: readonly TranscriptEntry[] = [...options.entries]
  const width = options.width
  const pageSize = normalizePageSize(options.pageSize)
  const caseSensitive = options.caseSensitive === true
  const clock = options.clock ?? (() => Date.now())
  const visualBase = options.visualOptions ?? {}
  const theme = options.theme

  let currentQuery = normalizeQuery(options.query)
  let scannedEntries = 0
  let matches: SearchMatch[] = []
  /** 每个已扫描条目的匹配组（与 entries[0..scannedEntries) 对齐；增量重扫用）。 */
  let matchesByEntry: SearchMatch[][] = []
  let done = currentQuery === '' || entries.length === 0
  let currentIndex = -1
  let page = 0
  let lastRunAt: number | null = null
  let pendingSearch = false
  let searchRuns = 0
  let coalesced = 0

  const visualWidth = Number.isFinite(width) ? Math.max(1, width) : 1

  const linesOfEntry = (entry: TranscriptEntry): VisualLine[] => {
    const expandedThinking =
      entry.kind === 'thinking'
        ? (options.thinkingOverrides?.get(entry.id) ?? options.expandThinking ?? visualBase.expandedThinking)
        : undefined
    const expandedTool =
      entry.kind === 'tool'
        ? options.toolOverrides?.has(entry.id) === true
          ? options.toolOverrides.get(entry.id) === true
          : (options.toolDefaultOpen ?? visualBase.expandedTool)
        : undefined
    return entryVisualLines(entry, {
      ...visualBase,
      width: visualWidth,
      ...(expandedThinking === undefined ? {} : { expandedThinking: expandedThinking === true }),
      ...(expandedTool === undefined ? {} : { expandedTool: expandedTool === true }),
    })
  }

  const notify = (): void => {
    options.onUpdate?.(state())
  }

  const resetScan = (): void => {
    scannedEntries = 0
    matches = []
    matchesByEntry = []
    currentIndex = -1
    page = 0
    done = currentQuery === '' || entries.length === 0
  }

  const loadNextPage = (): SearchPageResult => {
    const before = matches.length
    if (currentQuery === '' || done) {
      return {
        page,
        scannedEntries,
        totalEntries: entries.length,
        matchesAdded: 0,
        totalMatches: matches.length,
        done: true,
      }
    }
    const start = scannedEntries
    const end = Math.min(entries.length, start + pageSize)
    if (end > start) {
      for (let index = start; index < end; index += 1) {
        const entry = entries[index]!
        const found = searchVisualLines(linesOfEntry(entry), currentQuery, caseSensitive)
        matchesByEntry[index] = found
        if (found.length > 0) matches.push(...found)
      }
      scannedEntries = end
      page += 1
    }
    done = scannedEntries >= entries.length
    if (currentIndex < 0 && matches.length > 0) currentIndex = 0
    const result: SearchPageResult = {
      page,
      scannedEntries,
      totalEntries: entries.length,
      matchesAdded: matches.length - before,
      totalMatches: matches.length,
      done,
    }
    notify()
    return result
  }

  const matchesFor = (query?: string): SearchMatch[] => {
    if (query === undefined) return matches.map(cloneMatch)
    const needle = normalizeQuery(query)
    if (needle === '') return []
    const out: SearchMatch[] = []
    for (const entry of entries) {
      const found = searchVisualLines(linesOfEntry(entry), needle, caseSensitive)
      if (found.length > 0) out.push(...found)
    }
    return out
  }

  const setQuery = (query: string): void => {
    currentQuery = normalizeQuery(query)
    pendingSearch = false
    resetScan()
    notify()
  }

  const updateEntries = (nextEntries: readonly TranscriptEntry[]): boolean => {
    const previous = entries
    const maxCommon = Math.min(previous.length, nextEntries.length)
    let common = 0
    while (common < maxCommon && previous[common] === nextEntries[common]) common += 1
    if (common === previous.length && nextEntries.length === previous.length) {
      entries = [...nextEntries]
      return false
    }
    entries = [...nextEntries]
    let changed = false
    if (common < scannedEntries) {
      const rescanEnd = Math.min(scannedEntries, entries.length)
      const kept = matchesByEntry.slice(0, common)
      matchesByEntry = kept
      for (let index = common; index < rescanEnd; index += 1) {
        const entry = entries[index]
        if (entry === undefined) {
          matchesByEntry[index] = []
          continue
        }
        matchesByEntry[index] =
          currentQuery === ''
            ? []
            : searchVisualLines(linesOfEntry(entry), currentQuery, caseSensitive)
      }
      scannedEntries = rescanEnd
      matches = []
      for (const group of matchesByEntry) {
        if (group !== undefined && group.length > 0) matches.push(...group)
      }
      changed = true
    }
    const wasDone = done
    done = currentQuery === '' || scannedEntries >= entries.length
    if (matches.length === 0) currentIndex = -1
    else if (currentIndex >= matches.length) currentIndex = matches.length - 1
    else if (currentIndex < 0) currentIndex = 0
    if (changed || wasDone !== done || previous.length !== entries.length) {
      notify()
      return true
    }
    return false
  }

  const runSearch = (): SearchPageResult => {
    resetScan()
    searchRuns += 1
    if (currentQuery === '' || entries.length === 0) {
      notify()
      return {
        page: 0,
        scannedEntries: 0,
        totalEntries: entries.length,
        matchesAdded: 0,
        totalMatches: 0,
        done: true,
      }
    }
    return loadNextPage()
  }

  const nowOf = (): number => {
    const value = clock()
    return Number.isFinite(value) ? value : 0
  }

  const scheduleSearch = (throttleMs: number): boolean => {
    const interval = Number.isFinite(throttleMs) ? Math.max(0, throttleMs) : 0
    const now = nowOf()
    if (lastRunAt === null || now - lastRunAt >= interval) {
      lastRunAt = now
      pendingSearch = false
      runSearch()
      return true
    }
    // 窗口内：只记一次待办，真正执行时用最新查询（多次调用合并成一次）。
    coalesced += 1
    pendingSearch = true
    return false
  }

  const flushScheduledSearch = (): boolean => {
    if (!pendingSearch) return false
    pendingSearch = false
    lastRunAt = nowOf()
    runSearch()
    return true
  }

  const setCurrentIndex = (index: number): void => {
    if (matches.length === 0) {
      currentIndex = -1
    } else {
      const target = Number.isFinite(index) ? Math.trunc(index) : 0
      currentIndex = Math.max(0, Math.min(matches.length - 1, target))
    }
    notify()
  }

  const nextMatch = (): SearchMatch | null => {
    currentIndex = stepMatch(currentIndex, matches.length, 1, true)
    notify()
    return currentMatchOf()
  }

  const prevMatch = (): SearchMatch | null => {
    currentIndex = stepMatch(currentIndex, matches.length, -1, true)
    notify()
    return currentMatchOf()
  }

  function currentMatchOf(): SearchMatch | null {
    const match = matches[currentIndex]
    return match === undefined ? null : cloneMatch(match)
  }

  function state(): SearchPagerState {
    return {
      query: currentQuery,
      scannedEntries,
      totalEntries: entries.length,
      done,
      matchCount: matches.length,
      currentIndex,
      currentMatch: currentMatchOf(),
    }
  }

  return {
    get query(): string {
      return currentQuery
    },
    get done(): boolean {
      return done
    },
    get scannedEntries(): number {
      return scannedEntries
    },
    get totalEntries(): number {
      return entries.length
    },
    get matchCount(): number {
      return matches.length
    },
    get currentIndex(): number {
      return currentIndex
    },
    get currentMatch(): SearchMatch | null {
      return currentMatchOf()
    },
    get theme(): string | undefined {
      return theme
    },
    get pendingSearch(): boolean {
      return pendingSearch
    },
    getMatches: () => matches.map(cloneMatch),
    matchesFor,
    loadNextPage,
    setQuery,
    updateEntries,
    runSearch,
    scheduleSearch,
    flushScheduledSearch,
    setCurrentIndex,
    nextMatch,
    prevMatch,
    state,
    stats: () => ({ searchRuns, coalesced }),
  }
}
