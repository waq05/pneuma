/**
 * 布局缓存与虚拟化（纯模块，不碰 React / ink）。
 *
 * 分三块：
 * 1. `createLayoutCache`：通用 LRU 布局缓存，`getOrCompute(key, compute)` 带命中 / 淘汰统计；
 * 2. `entryLayoutKey`：按条目身份 + 内容版本 + 宽度 + 主题修订号 + 布局开关拼稳定键，
 *    条目内容一变（流式更新 / 工具状态变化）键就变，不会读到旧布局；
 * 3. `computeVirtualWindow`：按行高表把视口换算成渲染窗口 `[first, last)` 与可见上下界；
 *    `createVirtualWindowModel` 在它之上维护增量前缀和（`setHeight` 只改受影响的后缀）
 *    并缓存按滚动位置算出的窗口，高度 / 视口变化时让窗口缓存失效。
 *
 * @module dsc-tui/app/layout-cache
 */
import type { TranscriptEntry } from '@pneuma/runtime/contract.js'

// ── LRU 布局缓存 ────────────────────────────────────────────────────────────

export interface LayoutCacheOptions {
  /** 最多缓存多少条布局；默认 256。传 0 表示只计算不落缓存。 */
  maxEntries?: number
}

export interface LayoutCacheStats {
  /** `getOrCompute` / `get` 命中次数。 */
  hits: number
  /** `getOrCompute` / `get` 未命中次数。 */
  misses: number
  /** LRU 淘汰掉的条目数。 */
  evictions: number
  /** 当前缓存条目数。 */
  size: number
  /** 创建时给定的上限。 */
  maxEntries: number
}

export interface LayoutCache<V> {
  readonly maxEntries: number
  readonly size: number
  /** 命中则移到最近使用并返回值；未命中则计算并写入缓存。 */
  getOrCompute(key: string, compute: () => V): V
  /** 带统计的读取（命中会刷新 LRU 位置）。 */
  get(key: string): V | undefined
  /** 不带统计、不刷新 LRU 位置的读取。 */
  peek(key: string): V | undefined
  has(key: string): boolean
  /** 直接写入（已存在的键会刷新为新值并移到最近使用）。 */
  set(key: string, value: V): void
  delete(key: string): boolean
  clear(): void
  /**
   * 失效缓存：给 predicate 就删掉满足条件的键，不给就清空全部；返回删掉的条数。
   * 不清空命中 / 淘汰统计（统计是自创建以来的累计值）。
   */
  invalidate(predicate?: (key: string, value: V) => boolean): number
  /** 当前键列表（按 LRU → MRU 顺序，便于调试 / 自检）。 */
  keys(): string[]
  stats(): LayoutCacheStats
}

/** 规整缓存上限：缺省 256，负数 / 非有限数按 0（不缓存）处理。 */
function normalizeMaxEntries(value: number | undefined): number {
  if (value === undefined) return 256
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.floor(value))
}

/**
 * 创建 LRU 布局缓存。
 *
 * 淘汰顺序由 `Map` 的插入顺序维护：命中 / 重新写入会把键移到队尾，队首是最久未用的。
 * 计算函数抛错时不写入缓存（错误照常向上抛，miss 照算一次）。
 */
export function createLayoutCache<V>(options: LayoutCacheOptions = {}): LayoutCache<V> {
  const maxEntries = normalizeMaxEntries(options.maxEntries)
  const entries = new Map<string, V>()
  let hits = 0
  let misses = 0
  let evictions = 0

  const touch = (key: string, value: V): void => {
    entries.delete(key)
    entries.set(key, value)
  }

  const evictIfNeeded = (): void => {
    while (entries.size >= maxEntries) {
      const oldest = entries.keys().next()
      if (oldest.done === true) break
      entries.delete(oldest.value)
      evictions += 1
    }
  }

  const write = (key: string, value: V): void => {
    if (maxEntries <= 0) return
    if (entries.has(key)) {
      touch(key, value)
      return
    }
    evictIfNeeded()
    entries.set(key, value)
  }

  return {
    get maxEntries(): number {
      return maxEntries
    },
    get size(): number {
      return entries.size
    },
    getOrCompute(key: string, compute: () => V): V {
      if (entries.has(key)) {
        const value = entries.get(key) as V
        touch(key, value)
        hits += 1
        return value
      }
      misses += 1
      const value = compute()
      write(key, value)
      return value
    },
    get(key: string): V | undefined {
      if (!entries.has(key)) {
        misses += 1
        return undefined
      }
      const value = entries.get(key) as V
      touch(key, value)
      hits += 1
      return value
    },
    peek(key: string): V | undefined {
      return entries.get(key)
    },
    has(key: string): boolean {
      return entries.has(key)
    },
    set(key: string, value: V): void {
      write(key, value)
    },
    delete(key: string): boolean {
      return entries.delete(key)
    },
    clear(): void {
      entries.clear()
    },
    invalidate(predicate?: (key: string, value: V) => boolean): number {
      if (predicate === undefined) {
        const removed = entries.size
        entries.clear()
        return removed
      }
      let removed = 0
      for (const [key, value] of [...entries.entries()]) {
        if (!predicate(key, value)) continue
        entries.delete(key)
        removed += 1
      }
      return removed
    },
    keys(): string[] {
      return [...entries.keys()]
    },
    stats(): LayoutCacheStats {
      return { hits, misses, evictions, size: entries.size, maxEntries }
    },
  }
}

// ── 条目布局键 ──────────────────────────────────────────────────────────────

export interface EntryLayoutKeyOptions {
  /** 主题修订号（换主题 / 重载主题时自增）；缺省 0。 */
  themeRevision?: string | number
  /** 明暗基调（body / secondary）；缺省 `body`。 */
  tone?: string
  /** 思考块是否展开；缺省 false。 */
  expandedThinking?: boolean
  /** 工具卡是否展开；缺省 false。 */
  expandedTool?: boolean
  /** 是否渲染 OSC 8 链接；缺省 true。 */
  links?: boolean
  /** 是否把可点箭头算进行尾；缺省 false。 */
  showAffordance?: boolean
  /** 直接指定条目内容版本（省略则对条目内容现算哈希）。 */
  version?: string | number
  /** 其它会影响布局的开关（原样拼进键）。 */
  extra?: string
}

/** FNV-1a 32 位哈希（纯 JS，不引 node:crypto，浏览器侧也能跑）。 */
function hashString(text: string): string {
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(36)
}

/**
 * 条目内容版本：对整条 `TranscriptEntry` 序列化后取长度 + FNV-1a 哈希。
 *
 * 流式文本增长、工具状态 / 参数 / 结果更新、子代理轮数变化都会改变版本，布局缓存据此
 * 自然失效；不需要调用方手工维护版本号。序列化失败时退回 `'0'`。
 */
export function entryVersion(entry: TranscriptEntry): string {
  try {
    const serialized = JSON.stringify(entry)
    if (serialized === undefined) return '0'
    return `${serialized.length.toString(36)}-${hashString(serialized)}`
  } catch {
    return '0'
  }
}

/**
 * 拼一条布局缓存键：条目身份 + 内容版本 + 宽度 + 主题修订号 + 布局开关。
 *
 * 同一份输入得到同一个键；宽度、主题修订号、展开态或条目内容任一变化，键都不同
 * （缓存里旧布局自然不会被误用）。`opts.version` 可覆盖自动算出的内容版本。
 */
export function entryLayoutKey(
  entry: TranscriptEntry,
  width: number,
  opts: EntryLayoutKeyOptions = {},
): string {
  const normalizedWidth = Number.isFinite(width) ? Math.floor(width) : 0
  const version = opts.version !== undefined ? String(opts.version) : entryVersion(entry)
  const themeRevision = opts.themeRevision !== undefined ? String(opts.themeRevision) : '0'
  const parts = [
    `entry:${String(entry.id)}`,
    `kind:${entry.kind}`,
    `v:${version}`,
    `w:${String(normalizedWidth)}`,
    `tr:${themeRevision}`,
    `tone:${opts.tone ?? 'body'}`,
    `think:${opts.expandedThinking === true ? '1' : '0'}`,
    `tool:${opts.expandedTool === true ? '1' : '0'}`,
    `links:${opts.links === false ? '0' : '1'}`,
    `aff:${opts.showAffordance === true ? '1' : '0'}`,
    `x:${opts.extra ?? ''}`,
  ]
  return parts.join('|')
}

// ── 虚拟化窗口 ──────────────────────────────────────────────────────────────

export interface VirtualWindowOptions {
  /** 每个条目的高度（单位与 `viewportHeight` / `scrollTop` 一致，通常是显示行数）。 */
  heights: readonly number[]
  /** 当前滚动位置（内容坐标，视口顶）。 */
  scrollTop: number
  /** 视口高度（内容坐标）。 */
  viewportHeight: number
  /** 上下各多渲染的**条目数**（不是行数）；缺省 0。 */
  overscan?: number
}

export interface VirtualWindow {
  /** 首个渲染条目下标（含）。 */
  first: number
  /** 末尾渲染条目下标（**不含**），对应 `heights.slice(first, last)`。 */
  last: number
  /** 夹界后的可见区顶（内容坐标）。 */
  visibleTop: number
  /** 可见区底（不含，内容坐标）。 */
  visibleBottom: number
  /** 全部条目高度之和。 */
  totalHeight: number
}

/** 把高度表规整成非负有限数（NaN / 负数 / Infinity 一律按 0）。 */
function normalizeHeights(heights: readonly number[]): number[] {
  return heights.map((height) => (Number.isFinite(height) ? Math.max(0, height) : 0))
}

/** 从高度数组构造前缀和：`prefix[i]` = 前 i 条总高，长度 n + 1。 */
function buildPrefix(heights: readonly number[]): number[] {
  const prefix = new Array<number>(heights.length + 1)
  prefix[0] = 0
  for (let index = 0; index < heights.length; index += 1) {
    prefix[index + 1] = (prefix[index] ?? 0) + (heights[index] ?? 0)
  }
  return prefix
}

function normalizeOverscan(overscan: number | undefined): number {
  if (overscan === undefined || !Number.isFinite(overscan) || overscan <= 0) return 0
  return Math.floor(overscan)
}

/**
 * 用前缀和算虚拟窗口（`computeVirtualWindow` 与 `createVirtualWindowModel` 共用同一口径）。
 */
function windowFromPrefix(
  prefix: readonly number[],
  scrollTop: number,
  viewportHeight: number,
  overscanInput: number | undefined,
): VirtualWindow {
  const count = Math.max(0, prefix.length - 1)
  const totalHeight = prefix[count] ?? 0
  if (count === 0) {
    return { first: 0, last: 0, visibleTop: 0, visibleBottom: 0, totalHeight: 0 }
  }
  const viewport = Number.isFinite(viewportHeight) ? Math.max(0, viewportHeight) : 0
  const rawScroll = Number.isFinite(scrollTop) ? scrollTop : 0
  const maxTop = Math.max(0, totalHeight - viewport)
  const top = Math.max(0, Math.min(maxTop, rawScroll))
  if (viewport <= 0) {
    return { first: 0, last: 0, visibleTop: top, visibleBottom: top, totalHeight }
  }
  const bottom = Math.min(totalHeight, top + viewport)
  const overscan = normalizeOverscan(overscanInput)

  let visibleFirst = -1
  let visibleLast = -1
  for (let index = 0; index < count; index += 1) {
    const start = prefix[index] ?? 0
    const end = prefix[index + 1] ?? start
    if (end > top && start < bottom) {
      if (visibleFirst < 0) visibleFirst = index
      visibleLast = index + 1
    }
  }
  if (visibleFirst < 0) {
    return { first: 0, last: 0, visibleTop: top, visibleBottom: bottom, totalHeight }
  }
  return {
    first: Math.max(0, visibleFirst - overscan),
    last: Math.min(count, visibleLast + overscan),
    visibleTop: top,
    visibleBottom: bottom,
    totalHeight,
  }
}

/**
 * 算当前视口的虚拟窗口。
 *
 * `first` 含、`last` 不含（与 `Array.prototype.slice` 一致）：渲染 `heights.slice(first, last)`。
 * `scrollTop` 会夹到 `[0, max(0, totalHeight - viewportHeight)]`，`visibleTop/visibleBottom`
 * 是夹界后的可见内容坐标（`viewportHeight` 不超过内容时 `visibleBottom = visibleTop + viewportHeight`）。
 * `overscan` 是上下各多渲染的条目数。
 */
export function computeVirtualWindow(options: VirtualWindowOptions): VirtualWindow {
  const heights = normalizeHeights(options.heights)
  return windowFromPrefix(
    buildPrefix(heights),
    options.scrollTop,
    options.viewportHeight,
    options.overscan,
  )
}

export interface VirtualWindowModelOptions {
  heights: readonly number[]
  viewportHeight: number
  overscan?: number
}

/**
 * 维护中的虚拟窗口模型：高度表 + 前缀和 + 窗口缓存。
 *
 * 相对每次直接调 `computeVirtualWindow` 多出来的两件事：
 * - `setHeight(index, height)` **增量**改前缀和（只调整该条之后的后缀，不重建整张表），
 *   同时让窗口缓存失效；
 * - 按夹界后的滚动顶缓存窗口结果，重复查询直接命中；`setViewportHeight` / `setOverscan` /
 *   `reset` / `invalidate` 也会让缓存失效。
 */
export interface VirtualWindowModel {
  readonly length: number
  readonly totalHeight: number
  readonly cacheHits: number
  readonly cacheMisses: number
  heightAt(index: number): number
  /** 改一条高度并让窗口缓存失效；越界 / 高度没变返回 false。 */
  setHeight(index: number, height: number): boolean
  setViewportHeight(viewportHeight: number): void
  setOverscan(overscan: number): void
  /** 算并缓存某滚动位置下的窗口；返回新对象（缓存内部对象不被调用方改坏）。 */
  window(scrollTop: number): VirtualWindow
  /** 整体替换高度表（宽度 / 主题变化）并清窗口缓存。 */
  reset(heights: readonly number[]): void
  /** 仅清窗口缓存（不重置高度与统计）。 */
  invalidate(): void
}

const WINDOW_CACHE_LIMIT = 64

/** 创建可增量更新高度的虚拟窗口模型。 */
export function createVirtualWindowModel(
  options: VirtualWindowModelOptions,
): VirtualWindowModel {
  let heights = normalizeHeights(options.heights)
  let prefix = buildPrefix(heights)
  let viewportHeight = Number.isFinite(options.viewportHeight)
    ? Math.max(0, options.viewportHeight)
    : 0
  let overscan = normalizeOverscan(options.overscan)
  let cache = new Map<number, VirtualWindow>()
  let cacheHits = 0
  let cacheMisses = 0

  const clearCache = (): void => {
    cache = new Map()
  }

  const cachedWindow = (scrollTop: number): VirtualWindow => {
    const total = prefix[heights.length] ?? 0
    const maxTop = Math.max(0, total - viewportHeight)
    const rawScroll = Number.isFinite(scrollTop) ? scrollTop : 0
    const top = Math.max(0, Math.min(maxTop, rawScroll))
    const cached = cache.get(top)
    if (cached !== undefined) {
      cacheHits += 1
      return { ...cached }
    }
    cacheMisses += 1
    const result = windowFromPrefix(prefix, top, viewportHeight, overscan)
    if (cache.size >= WINDOW_CACHE_LIMIT) {
      const oldest = cache.keys().next()
      if (oldest.done !== true) cache.delete(oldest.value)
    }
    cache.set(top, result)
    return { ...result }
  }

  return {
    get length(): number {
      return heights.length
    },
    get totalHeight(): number {
      return prefix[heights.length] ?? 0
    },
    get cacheHits(): number {
      return cacheHits
    },
    get cacheMisses(): number {
      return cacheMisses
    },
    heightAt(index: number): number {
      if (!Number.isInteger(index) || index < 0 || index >= heights.length) return 0
      return heights[index] ?? 0
    },
    setHeight(index: number, height: number): boolean {
      if (!Number.isInteger(index) || index < 0 || index >= heights.length) return false
      const next = Number.isFinite(height) ? Math.max(0, height) : 0
      const previous = heights[index] ?? 0
      if (next === previous) return false
      const delta = next - previous
      heights[index] = next
      for (let at = index + 1; at < prefix.length; at += 1) {
        prefix[at] = (prefix[at] ?? 0) + delta
      }
      clearCache()
      return true
    },
    setViewportHeight(next: number): void {
      const normalized = Number.isFinite(next) ? Math.max(0, next) : 0
      if (normalized === viewportHeight) return
      viewportHeight = normalized
      clearCache()
    },
    setOverscan(next: number): void {
      const normalized = normalizeOverscan(next)
      if (normalized === overscan) return
      overscan = normalized
      clearCache()
    },
    window(scrollTop: number): VirtualWindow {
      return cachedWindow(scrollTop)
    },
    reset(nextHeights: readonly number[]): void {
      heights = normalizeHeights(nextHeights)
      prefix = buildPrefix(heights)
      clearCache()
    },
    invalidate(): void {
      clearCache()
    },
  }
}
