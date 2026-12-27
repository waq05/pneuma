/**
 * 书签与会话阅读位置（纯模型，不碰 React / ink）。
 *
 * 两件事：
 * 1. **书签**：按会话 key 存 `Bookmark{ id, entryId, entryAnchor, line, label, createdAt }`，
 *    支持新增 / 删除 / 同位置开关（toggle）/ 列出。`entryAnchor` 是调用方给的稳定锚点
 *    （live → settled 换号、重放重发 id 时仍认得出同一条），`line` 是条目内 0 基视觉行号。
 * 2. **阅读位置**：每会话存一份 `ReadingPosition`（锚点 `{ entryId, line }` + `scrollOffset` +
 *    `ratio` + `savedAt`）。`heldReading` 的语义是：用户上滑回看时把当前阅读位置「按住」，
 *    此后 live 跟尾更新（`updateLivePosition`）不许覆盖它；用户回到底部（`returnToBottom`）
 *    或切换会话（`resetOnConversationChange`）才清理这个按住状态。按住期间用户自己滚动
 *    调 `savePosition` / `holdPosition` 仍会更新（人的选择优先于直播）。
 *
 * 持久化走 `ReadingStoreSnapshot`（`version: 1`，纯 JSON 结构）：`persist` 在每次变更后
 * 收到一份深拷贝快照，`load` 可以返回快照对象或序列化后的 JSON 字符串；加载过程容错，
 * 坏数据跳过而不是把启动拦下来。另导出 `serializeReadingStore` / `deserializeReadingStore`
 * 供调用方直接做文件读写。
 *
 * @module dsc-tui/app/reading-position
 */

export interface Bookmark {
  id: string
  /** 条目数字 id（重放/换号后可能失效，作为辅助坐标）。 */
  entryId: number
  /** 条目的稳定锚点（字符串，跨 live→settled 不变）。 */
  entryAnchor: string
  /** 条目内 0 基视觉行号。 */
  line: number
  /** 书签标签（展示用，允许空串）。 */
  label: string
  /** 创建时刻（epoch ms）。 */
  createdAt: number
}

export interface BookmarkInput {
  /** 省略时自动分配唯一 id。 */
  id?: string
  entryId: number
  /** 省略时退化成 `String(entryId)`。 */
  entryAnchor?: string
  line: number
  /** 省略时是空串。 */
  label?: string
  /** 省略时取当前时钟。 */
  createdAt?: number
}

export interface ReadingAnchor {
  entryId: number
  /** 条目内 0 基视觉行号。 */
  line: number
}

export interface ReadingPosition {
  anchor: ReadingAnchor
  /** 视口内滚动偏移（行）；未给为 0。 */
  scrollOffset: number
  /** 全文滚动比例（0..1）；未给为 0，超界夹住。 */
  ratio: number
  /** 保存时刻（epoch ms）。 */
  savedAt: number
}

export interface ReadingPositionInput {
  anchor: { entryId: number; line: number }
  scrollOffset?: number
  ratio?: number
  savedAt?: number
}

/** 被「按住」的阅读位置：目前只记当前活动的那个会话。 */
export interface HeldReading {
  sessionKey: string
  position: ReadingPosition
}

export interface ReadingStoreSnapshot {
  version: 1
  bookmarks: Record<string, Bookmark[]>
  positions: Record<string, ReadingPosition>
  heldReading: HeldReading | null
  activeConversationKey?: string
}

export interface ReadingStoreOptions {
  /** 每次状态变化后收到一份可 JSON 序列化的快照深拷贝。 */
  persist?: (snapshot: ReadingStoreSnapshot) => void
  /** 初始化时读入存档；返回快照对象或 JSON 字符串。 */
  load?: () => ReadingStoreSnapshot | string | null | undefined
  /** 初始活动会话 key。 */
  activeConversationKey?: string
  /** 时钟（缺省 Date.now），测试可注入。 */
  now?: () => number
}

export interface ReadingStore {
  addBookmark(sessionKey: string, input: BookmarkInput): Bookmark
  removeBookmark(sessionKey: string, id: string): boolean
  /** 同位置开关：已有匹配书签则删掉并返回 null，否则新增并返回书签。 */
  toggleBookmark(sessionKey: string, input: BookmarkInput): Bookmark | null
  listBookmarks(sessionKey: string): Bookmark[]
  clearBookmarks(sessionKey: string): number
  hasBookmark(
    sessionKey: string,
    input: Pick<BookmarkInput, 'id' | 'entryId' | 'entryAnchor' | 'line'>,
  ): boolean
  /** 短别名：add / remove / toggle / list 都按会话 key 操作书签。 */
  add(sessionKey: string, input: BookmarkInput): Bookmark
  remove(sessionKey: string, id: string): boolean
  toggle(sessionKey: string, input: BookmarkInput): Bookmark | null
  list(sessionKey: string): Bookmark[]

  /** 显式保存阅读位置（用户滚动 / 离开会话）；按住期间也会同步更新 heldReading。 */
  savePosition(sessionKey: string, input: ReadingPositionInput): ReadingPosition
  /**
   * 直播跟尾更新：用户正在回看（该会话有 heldReading）时**不覆盖**，原样返回当前保存
   * 位置；否则写入并返回新位置。
   */
  updateLivePosition(sessionKey: string, input: ReadingPositionInput): ReadingPosition
  /** 进入回看：保存位置并按住，之后 live 更新不覆盖。 */
  holdPosition(sessionKey: string, input: ReadingPositionInput): ReadingPosition
  /** 读该会话已保存的位置（不含 heldReading 兜底）。 */
  getPosition(sessionKey: string): ReadingPosition | null
  /** 清掉该会话已保存的阅读位置（及同会话 heldReading）：用户已回尾，下次打开应跟尾。 */
  clearPosition(sessionKey: string): boolean
  /** 恢复会话时用：优先返回按住中的位置，否则返回已保存的位置。 */
  restorePosition(sessionKey: string): ReadingPosition | null
  getHeldReading(sessionKey?: string): ReadingPosition | null
  isReadingHeld(sessionKey?: string): boolean
  /** 回到底部：清理该会话的 heldReading（可顺带保存贴底位置）；返回是否清了按住状态。 */
  returnToBottom(sessionKey?: string, position?: ReadingPositionInput): boolean
  /** 只清 heldReading（不保存新位置）。 */
  clearHeldReading(sessionKey?: string): boolean
  /**
   * 换会话时重置临时阅读态：清掉 heldReading 并切换活动会话 key，各会话的存档与书签保留。
   * 同一个会话重复调用（nextSessionKey 与当前活动会话相同）不打乱按住状态，返回 false。
   */
  resetOnConversationChange(nextSessionKey?: string): boolean
  getActiveConversationKey(): string | null
  snapshot(): ReadingStoreSnapshot
}

const EMPTY_SNAPSHOT = (): ReadingStoreSnapshot => ({
  version: 1,
  bookmarks: {},
  positions: {},
  heldReading: null,
})

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function cloneBookmark(bookmark: Bookmark): Bookmark {
  return { ...bookmark }
}

function clonePosition(position: ReadingPosition): ReadingPosition {
  return {
    anchor: { entryId: position.anchor.entryId, line: position.anchor.line },
    scrollOffset: position.scrollOffset,
    ratio: position.ratio,
    savedAt: position.savedAt,
  }
}

/** 把输入规整成合法位置（数字字段兜底 0，比例夹到 0..1，时间缺省用 now）。 */
function normalizePosition(input: ReadingPositionInput, now: number): ReadingPosition {
  const rawEntryId = finiteNumber(input?.anchor?.entryId)
  const rawLine = finiteNumber(input?.anchor?.line)
  const rawOffset = finiteNumber(input?.scrollOffset)
  const rawRatio = finiteNumber(input?.ratio)
  const rawSavedAt = finiteNumber(input?.savedAt)
  return {
    anchor: {
      entryId: rawEntryId === null ? 0 : Math.trunc(rawEntryId),
      line: rawLine === null ? 0 : Math.max(0, Math.trunc(rawLine)),
    },
    scrollOffset: rawOffset === null ? 0 : rawOffset,
    ratio: rawRatio === null ? 0 : Math.max(0, Math.min(1, rawRatio)),
    savedAt: rawSavedAt === null ? now : rawSavedAt,
  }
}

/** 解析存档里的位置：字段缺失 / 类型不对返回 null（跳过这条，不拦启动）。 */
function parsePositionRecord(value: unknown): ReadingPosition | null {
  if (!isRecord(value)) return null
  const anchor = value['anchor']
  if (!isRecord(anchor)) return null
  const entryId = finiteNumber(anchor['entryId'])
  const line = finiteNumber(anchor['line'])
  if (entryId === null || line === null) return null
  const savedAt = finiteNumber(value['savedAt'])
  if (savedAt === null) return null
  const scrollOffset = finiteNumber(value['scrollOffset'])
  const ratio = finiteNumber(value['ratio'])
  return {
    anchor: { entryId: Math.trunc(entryId), line: Math.max(0, Math.trunc(line)) },
    scrollOffset: scrollOffset === null ? 0 : scrollOffset,
    ratio: ratio === null ? 0 : Math.max(0, Math.min(1, ratio)),
    savedAt,
  }
}

function parseBookmarkRecord(value: unknown): Bookmark | null {
  if (!isRecord(value)) return null
  const id = value['id']
  const entryAnchor = value['entryAnchor']
  if (typeof id !== 'string' || id === '') return null
  if (typeof entryAnchor !== 'string') return null
  const entryId = finiteNumber(value['entryId'])
  const line = finiteNumber(value['line'])
  const createdAt = finiteNumber(value['createdAt'])
  if (entryId === null || line === null || createdAt === null) return null
  const label = value['label']
  return {
    id,
    entryId: Math.trunc(entryId),
    entryAnchor,
    line: Math.max(0, Math.trunc(line)),
    label: typeof label === 'string' ? label : '',
    createdAt,
  }
}

function parseHeldReading(value: unknown): HeldReading | null {
  if (!isRecord(value)) return null
  const sessionKey = value['sessionKey']
  if (typeof sessionKey !== 'string') return null
  const position = parsePositionRecord(value['position'])
  if (position === null) return null
  return { sessionKey, position }
}

/** 把任意（可能是 JSON 字符串 / 旧对象 / 坏值）输入解析成规范快照；坏数据丢弃。 */
export function deserializeReadingStore(
  input: string | ReadingStoreSnapshot | null | undefined,
): ReadingStoreSnapshot {
  let raw: unknown = input
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw) as unknown
    } catch {
      return EMPTY_SNAPSHOT()
    }
  }
  if (!isRecord(raw)) return EMPTY_SNAPSHOT()
  const snapshot = EMPTY_SNAPSHOT()

  const bookmarks = raw['bookmarks']
  if (isRecord(bookmarks)) {
    for (const [sessionKey, list] of Object.entries(bookmarks)) {
      if (!Array.isArray(list)) continue
      const parsed: Bookmark[] = []
      for (const item of list) {
        const bookmark = parseBookmarkRecord(item)
        if (bookmark !== null) parsed.push(bookmark)
      }
      if (parsed.length > 0) snapshot.bookmarks[sessionKey] = parsed
    }
  }

  const positions = raw['positions']
  if (isRecord(positions)) {
    for (const [sessionKey, value] of Object.entries(positions)) {
      const position = parsePositionRecord(value)
      if (position !== null) snapshot.positions[sessionKey] = position
    }
  }

  const held = parseHeldReading(raw['heldReading'])
  if (held !== null) snapshot.heldReading = held
  const active = raw['activeConversationKey']
  if (typeof active === 'string') snapshot.activeConversationKey = active
  return snapshot
}

/** 序列化阅读存档（稳定 JSON，供文件 / localStorage 落盘）。 */
export function serializeReadingStore(snapshot: ReadingStoreSnapshot): string {
  return JSON.stringify(snapshot)
}

/**
 * 创建书签与阅读位置仓库。
 *
 * 初始化时调用一次 `load()`（失败 / 坏数据退回空存档，不抛错）；之后每次写操作调用
 * `persist(snapshot())`，快照是深拷贝，回调方随便改不会污染内部状态。
 */
export function createReadingStore(options: ReadingStoreOptions = {}): ReadingStore {
  const clock = options.now ?? (() => Date.now())
  const bookmarks = new Map<string, Bookmark[]>()
  const positions = new Map<string, ReadingPosition>()
  let heldReading: HeldReading | null = null
  let activeConversationKey: string | null = options.activeConversationKey ?? null
  let bookmarkCounter = 1

  const load = (): void => {
    if (options.load === undefined) return
    let raw: ReadingStoreSnapshot | string | null | undefined
    try {
      raw = options.load()
    } catch {
      return
    }
    const snapshot = deserializeReadingStore(raw)
    for (const [sessionKey, list] of Object.entries(snapshot.bookmarks)) {
      bookmarks.set(sessionKey, list.map(cloneBookmark))
    }
    for (const [sessionKey, position] of Object.entries(snapshot.positions)) {
      positions.set(sessionKey, clonePosition(position))
    }
    heldReading = snapshot.heldReading === null ? null : {
      sessionKey: snapshot.heldReading.sessionKey,
      position: clonePosition(snapshot.heldReading.position),
    }
    if (snapshot.activeConversationKey !== undefined) {
      activeConversationKey = snapshot.activeConversationKey
    }
  }
  load()

  const snapshot = (): ReadingStoreSnapshot => {
    const bookmarkCopy: Record<string, Bookmark[]> = {}
    for (const [sessionKey, list] of bookmarks) {
      if (list.length === 0) continue
      bookmarkCopy[sessionKey] = list.map(cloneBookmark)
    }
    const positionCopy: Record<string, ReadingPosition> = {}
    for (const [sessionKey, position] of positions) {
      positionCopy[sessionKey] = clonePosition(position)
    }
    return {
      version: 1,
      bookmarks: bookmarkCopy,
      positions: positionCopy,
      heldReading: heldReading === null ? null : {
        sessionKey: heldReading.sessionKey,
        position: clonePosition(heldReading.position),
      },
      ...(activeConversationKey === null ? {} : { activeConversationKey }),
    }
  }

  const persist = (): void => {
    options.persist?.(snapshot())
  }

  const listOf = (sessionKey: string): Bookmark[] => {
    const existing = bookmarks.get(sessionKey)
    if (existing !== undefined) return existing
    const created: Bookmark[] = []
    bookmarks.set(sessionKey, created)
    return created
  }

  const allBookmarkIds = (): Set<string> => {
    const ids = new Set<string>()
    for (const list of bookmarks.values()) {
      for (const bookmark of list) ids.add(bookmark.id)
    }
    return ids
  }

  const allocateId = (): string => {
    const ids = allBookmarkIds()
    let candidate = `bm-${String(bookmarkCounter)}`
    while (ids.has(candidate)) {
      bookmarkCounter += 1
      candidate = `bm-${String(bookmarkCounter)}`
    }
    bookmarkCounter += 1
    return candidate
  }

  const normalizedAnchor = (input: Pick<BookmarkInput, 'entryId' | 'entryAnchor'>): string =>
    typeof input.entryAnchor === 'string' && input.entryAnchor !== ''
      ? input.entryAnchor
      : String(Math.trunc(finiteNumber(input.entryId) ?? 0))

  const normalizedLine = (line: number): number => {
    const value = finiteNumber(line)
    return value === null ? 0 : Math.max(0, Math.trunc(value))
  }

  const normalizedEntryId = (entryId: number): number => {
    const value = finiteNumber(entryId)
    return value === null ? 0 : Math.trunc(value)
  }

  const matchesBookmark = (
    bookmark: Bookmark,
    input: Pick<BookmarkInput, 'id' | 'entryId' | 'entryAnchor' | 'line'>,
  ): boolean => {
    if (typeof input.id === 'string' && input.id !== '' && bookmark.id === input.id) return true
    return (
      bookmark.entryId === normalizedEntryId(input.entryId) &&
      bookmark.entryAnchor === normalizedAnchor(input) &&
      bookmark.line === normalizedLine(input.line)
    )
  }

  const addBookmarkInternal = (sessionKey: string, input: BookmarkInput): Bookmark => {
    const existingIds = allBookmarkIds()
    const providedId = typeof input.id === 'string' && input.id !== '' ? input.id : undefined
    const id = providedId !== undefined && !existingIds.has(providedId)
      ? providedId
      : allocateId()
    const createdAtValue = finiteNumber(input.createdAt)
    const bookmark: Bookmark = {
      id,
      entryId: normalizedEntryId(input.entryId),
      entryAnchor: normalizedAnchor(input),
      line: normalizedLine(input.line),
      label: typeof input.label === 'string' ? input.label : '',
      createdAt: createdAtValue === null ? clock() : createdAtValue,
    }
    listOf(sessionKey).push(bookmark)
    return bookmark
  }

  const addBookmark = (sessionKey: string, input: BookmarkInput): Bookmark => {
    const bookmark = addBookmarkInternal(sessionKey, input)
    persist()
    return cloneBookmark(bookmark)
  }

  const removeBookmark = (sessionKey: string, id: string): boolean => {
    const list = bookmarks.get(sessionKey)
    if (list === undefined) return false
    const index = list.findIndex((bookmark) => bookmark.id === id)
    if (index === -1) return false
    list.splice(index, 1)
    if (list.length === 0) bookmarks.delete(sessionKey)
    persist()
    return true
  }

  const listBookmarks = (sessionKey: string): Bookmark[] => {
    const list = bookmarks.get(sessionKey)
    return list === undefined ? [] : list.map(cloneBookmark)
  }

  const toggleBookmark = (sessionKey: string, input: BookmarkInput): Bookmark | null => {
    const list = bookmarks.get(sessionKey)
    if (list !== undefined) {
      const index = list.findIndex((bookmark) => matchesBookmark(bookmark, input))
      if (index !== -1) {
        list.splice(index, 1)
        if (list.length === 0) bookmarks.delete(sessionKey)
        persist()
        return null
      }
    }
    const bookmark = addBookmarkInternal(sessionKey, input)
    persist()
    return cloneBookmark(bookmark)
  }

  const clearBookmarks = (sessionKey: string): number => {
    const list = bookmarks.get(sessionKey)
    if (list === undefined || list.length === 0) return 0
    const count = list.length
    bookmarks.delete(sessionKey)
    persist()
    return count
  }

  const hasBookmark = (
    sessionKey: string,
    input: Pick<BookmarkInput, 'id' | 'entryId' | 'entryAnchor' | 'line'>,
  ): boolean => {
    const list = bookmarks.get(sessionKey)
    return list !== undefined && list.some((bookmark) => matchesBookmark(bookmark, input))
  }

  const savePositionRaw = (sessionKey: string, input: ReadingPositionInput): ReadingPosition => {
    const position = normalizePosition(input, clock())
    positions.set(sessionKey, position)
    if (heldReading !== null && heldReading.sessionKey === sessionKey) {
      heldReading = { sessionKey, position: clonePosition(position) }
    }
    return position
  }

  const savePosition = (sessionKey: string, input: ReadingPositionInput): ReadingPosition => {
    const position = savePositionRaw(sessionKey, input)
    persist()
    return clonePosition(position)
  }

  const getPosition = (sessionKey: string): ReadingPosition | null => {
    const position = positions.get(sessionKey)
    return position === undefined ? null : clonePosition(position)
  }

  const clearPosition = (sessionKey: string): boolean => {
    const hadPosition = positions.delete(sessionKey)
    const hadHeld = heldReading !== null && heldReading.sessionKey === sessionKey
    if (hadHeld) heldReading = null
    if (hadPosition || hadHeld) persist()
    return hadPosition || hadHeld
  }

  const updateLivePosition = (sessionKey: string, input: ReadingPositionInput): ReadingPosition => {
    // 用户正在回看：live 更新只许看，不许覆盖。
    if (heldReading !== null && heldReading.sessionKey === sessionKey) {
      const current = positions.get(sessionKey) ?? heldReading.position
      return clonePosition(current)
    }
    return savePosition(sessionKey, input)
  }

  const holdPosition = (sessionKey: string, input: ReadingPositionInput): ReadingPosition => {
    const position = normalizePosition(input, clock())
    positions.set(sessionKey, position)
    heldReading = { sessionKey, position: clonePosition(position) }
    persist()
    return clonePosition(position)
  }

  const getHeldReading = (sessionKey?: string): ReadingPosition | null => {
    if (heldReading === null) return null
    if (sessionKey !== undefined && heldReading.sessionKey !== sessionKey) return null
    return clonePosition(heldReading.position)
  }

  const isReadingHeld = (sessionKey?: string): boolean => {
    if (heldReading === null) return false
    return sessionKey === undefined || heldReading.sessionKey === sessionKey
  }

  const clearHeldReading = (sessionKey?: string): boolean => {
    if (heldReading === null) return false
    if (sessionKey !== undefined && heldReading.sessionKey !== sessionKey) return false
    heldReading = null
    persist()
    return true
  }

  const returnToBottom = (sessionKey?: string, position?: ReadingPositionInput): boolean => {
    const heldBefore = heldReading
    const heldMatches =
      heldBefore !== null && (sessionKey === undefined || heldBefore.sessionKey === sessionKey)
    const targetKey = sessionKey ?? heldBefore?.sessionKey
    let changed = false
    if (position !== undefined && targetKey !== undefined) {
      // 先清掉再写，避免把「回底」误当成按住位置同步；贴底位置仍保存下来。
      if (heldMatches) heldReading = null
      savePositionRaw(targetKey, position)
      changed = true
    }
    if (heldMatches) {
      heldReading = null
      changed = true
    }
    if (changed) persist()
    return heldMatches
  }

  const restorePosition = (sessionKey: string): ReadingPosition | null => {
    if (heldReading !== null && heldReading.sessionKey === sessionKey) {
      return clonePosition(heldReading.position)
    }
    return getPosition(sessionKey)
  }

  const resetOnConversationChange = (nextSessionKey?: string): boolean => {
    const sameConversation =
      nextSessionKey !== undefined && activeConversationKey === nextSessionKey
    if (sameConversation) return false
    const hadHeld = heldReading !== null
    const activeChanged = nextSessionKey !== undefined
    heldReading = null
    if (nextSessionKey !== undefined) activeConversationKey = nextSessionKey
    if (hadHeld || activeChanged) persist()
    return hadHeld || activeChanged
  }

  return {
    addBookmark,
    removeBookmark,
    toggleBookmark,
    listBookmarks,
    clearBookmarks,
    hasBookmark,
    add: addBookmark,
    remove: removeBookmark,
    toggle: toggleBookmark,
    list: listBookmarks,
    savePosition,
    updateLivePosition,
    holdPosition,
    getPosition,
    clearPosition,
    restorePosition,
    getHeldReading,
    isReadingHeld,
    returnToBottom,
    clearHeldReading,
    resetOnConversationChange,
    getActiveConversationKey: () => activeConversationKey,
    snapshot,
  }
}
