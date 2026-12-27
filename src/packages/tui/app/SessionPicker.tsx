/**
 * 会话选择器（/resume）：整屏视口版，两级导航（0.6.63 对齐 dsh 的会话总管）。
 *
 * 根盒在恒定帧里撑满状态栏之上的全部空间（App 根盒固定高度，溢出从底部裁掉），
 * 列表按选中项居中取窗（App 侧算切片），屏幕行与列表行一一对应——鼠标点击/滚轮的
 * 行号映射由此成立（事件拦截在 App 键盘路由顶层）。两级结构：工作区层（按 cwd 分桶
 * 的「名称 · 条数 · 最近」行）→ 会话层（原有会话行，标题带工作区面包屑）；Esc 从
 * 会话层先回工作区层（App 侧路由），单工作区时 App 直接派生为会话层、Esc 即关。
 * Tab 切「活动 / 归档」两页；会话层动作键全部走 Ctrl 组合（普通字符留给筛选输入）：
 * Ctrl+R 改名、Ctrl+P 置顶、Ctrl+A 归档、Ctrl+U 恢复、Ctrl+X 删除（再按一次确认，
 * 进回收站）、Ctrl+F 按最后一条用户消息分叉。键盘与鼠标路由都在 App 顶层，纯展示。
 *
 * 0.9.x 增量（全部可选，缺省与旧版逐行一致）：
 * - 传入 `previewLoader` 且终端够宽（>= `SESSION_PREVIEW_MIN_COLUMNS`）时，右侧展开
 *   所选会话的转录预览；分页加载（`page` 从 0 起）、按会话缓存，页脚「加载更多」可点
 *   （`registerClick`）、`previewScroll` 滚到底自动拉下一页；
 * - `sort` / `pageSize` 让独立调用方可以传全量列表由组件排序/取窗；
 * - 纯 helper `sessionPreviewLayout` / `filterSessions` / `sortSessions` /
 *   `slicePreviewLines` 导出给 App 与测试复用。
 *
 * @module dsc-tui/app/SessionPicker
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Box, Text, useStdout } from 'ink'
import type { DOMElement } from 'ink'
import type { JSX } from 'react'
import type { SessionRunState, SessionSortKey, SessionSummary } from '@pneuma/runtime/contract.js'
import { measuredSpan, useClickRegion, type RegisterClick } from './click.js'
import { PickerFrame } from './PickerFrame.js'
import { ACCENT, BORDER, MARK, PAD, SEP, STATUS_COLOR, TEXT } from './theme.js'

const shortDate = (createdAt: number): string => {
  const date = new Date(createdAt)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** 会话路径的短标识（文件名去后缀取前 8 位；列表行与预览标题共用）。 */
const shortId = (sessionPath: string): string =>
  (sessionPath.split(/[\\/]/).pop() ?? sessionPath).replace(/\.jsonl$/, '').slice(0, 8)

/** 后台状态点的形状与颜色（与 StatusBar 同一套语义）。 */
const STATE_DOT: Record<SessionRunState, { mark: string; color: string | undefined }> = {
  working: { mark: '◐', color: STATUS_COLOR.pending },
  'awaiting-approval': { mark: '⚠', color: STATUS_COLOR.waiting },
  'just-finished': { mark: '✓', color: STATUS_COLOR.done },
  // 后台那一轮失败收尾：叉号 + 失败色，和「已完成」的勾形状不同。
  error: { mark: '✗', color: STATUS_COLOR.failed },
}

/** 终端宽度门槛：达到才展开右侧转录预览（列）。 */
export const SESSION_PREVIEW_MIN_COLUMNS = 110
/** 双栏时列表栏最小宽度（列）。 */
export const SESSION_PREVIEW_MIN_LIST_WIDTH = 40
/** 双栏时预览栏最小宽度（列）。 */
export const SESSION_PREVIEW_MIN_WIDTH = 32
/** 双栏之间分隔区宽度（竖线 1 + 左右 margin 各 1）。 */
export const SESSION_PREVIEW_SEPARATOR_WIDTH = 3
/**
 * 选择器固定框架行数（与 App 的 PICKER_CHROME 同口径：上下边框 2 + 标题 1 +
 * 筛选 1 + 提示 1）。导出给预览视口行数计算与测试用。
 */
export const SESSION_PICKER_CHROME_ROWS = 5

/** 预览双栏布局结果：`columns` 为终端总列数。 */
export interface SessionPreviewLayout {
  readonly columns: number
  /** 框内可用内容宽度（扣掉 App 页边距、外框描边与 padding）。 */
  readonly innerWidth: number
  readonly split: boolean
  readonly listWidth: number
  readonly separatorWidth: number
  readonly previewWidth: number
}

/**
 * 计算会话选择器的预览列布局：不到阈值返回单栏（split=false，previewWidth=0）；
 * 够宽时 `listWidth + separatorWidth + previewWidth === innerWidth`。
 */
export function sessionPreviewLayout(width: number): SessionPreviewLayout {
  const columns = Number.isFinite(width) ? Math.max(20, Math.floor(width)) : 100
  const innerWidth = Math.max(16, columns - PAD.page * 2 - 2 - PAD.inline * 2)
  const single: SessionPreviewLayout = {
    columns,
    innerWidth,
    split: false,
    listWidth: innerWidth,
    separatorWidth: 0,
    previewWidth: 0,
  }
  if (columns < SESSION_PREVIEW_MIN_COLUMNS) return single
  const separatorWidth = SESSION_PREVIEW_SEPARATOR_WIDTH
  const available = innerWidth - separatorWidth
  const maxPreview = available - SESSION_PREVIEW_MIN_LIST_WIDTH
  if (maxPreview < SESSION_PREVIEW_MIN_WIDTH) return single
  const previewWidth = Math.min(
    Math.max(SESSION_PREVIEW_MIN_WIDTH, Math.floor(innerWidth * 0.42)),
    maxPreview,
  )
  return {
    columns,
    innerWidth,
    split: true,
    listWidth: available - previewWidth,
    separatorWidth,
    previewWidth,
  }
}

/**
 * 预览正文可见行数（按终端总行数推）：帧尾留 1 + 状态栏 1 + PickerFrame 固定 5 +
 * 预览标题/页脚各 1。纯函数，测试与 App 可用同一口径。
 */
export function sessionPreviewBodyRows(rows: number): number {
  const total = Number.isFinite(rows) ? Math.max(8, Math.floor(rows)) : 24
  return Math.max(1, total - 9)
}

/** 会话筛选（与 App pickerList 同口径：标题 / cwd / id 大小写不敏感子串）。 */
export function filterSessions(
  sessions: readonly SessionSummary[],
  query: string,
): SessionSummary[] {
  const needle = query.trim().toLowerCase()
  if (needle === '') return [...sessions]
  return sessions.filter(
    (session) =>
      (session.title ?? '').toLowerCase().includes(needle) ||
      session.cwd.toLowerCase().includes(needle) ||
      session.id.toLowerCase().includes(needle),
  )
}

/** 会话排序配置：契约里的排序键，或调用方自定义比较器。 */
export type SessionSortConfig = SessionSortKey | ((a: SessionSummary, b: SessionSummary) => number)

/**
 * 按配置排序会话（不原地改入参）：'recent' = 置顶优先 + 最近一轮/更新时间降序；
 * 'created' = 置顶优先 + 创建时间降序；'manual' = 保持给定顺序。
 */
export function sortSessions(
  sessions: readonly SessionSummary[],
  sort?: SessionSortConfig,
): SessionSummary[] {
  const copy = [...sessions]
  if (sort === undefined) return copy
  if (typeof sort === 'function') return copy.sort(sort)
  if (sort === 'manual') return copy
  const pinnedFirst = (a: SessionSummary, b: SessionSummary): number =>
    (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0)
  if (sort === 'created') {
    return copy.sort((a, b) => pinnedFirst(a, b) || b.createdAt - a.createdAt)
  }
  return copy.sort(
    (a, b) =>
      pinnedFirst(a, b) ||
      (b.lastTurnAt ?? b.updatedAt) - (a.lastTurnAt ?? a.updatedAt),
  )
}

/** 预览分页加载器：返回某页行与是否还有下一页；`page` 从 0 起。 */
export interface SessionPreviewPage {
  readonly lines: readonly string[]
  readonly hasMore: boolean
}
export type SessionPreviewLoader = (
  session: SessionSummary,
  page: number,
) => Promise<SessionPreviewPage>

/** 预览可见窗口（供测试与将来的滚动路由共用）。 */
export interface PreviewLineWindow {
  readonly lines: readonly string[]
  readonly start: number
  readonly end: number
  /** 夹到合法范围后的滚动偏移。 */
  readonly scroll: number
  readonly hiddenAbove: number
  readonly hiddenBelow: number
}

/** 按滚动偏移与视口行数切出预览可见行（偏移越界夹住）。 */
export function slicePreviewLines(
  lines: readonly string[],
  scroll: number,
  viewport: number,
): PreviewLineWindow {
  const height = Math.max(1, Number.isFinite(viewport) ? Math.floor(viewport) : 1)
  const maxScroll = Math.max(0, lines.length - height)
  const raw = Number.isFinite(scroll) ? Math.trunc(scroll) : 0
  const start = Math.max(0, Math.min(raw, maxScroll))
  const end = Math.min(lines.length, start + height)
  return {
    lines: lines.slice(start, end),
    start,
    end,
    scroll: start,
    hiddenAbove: start,
    hiddenBelow: lines.length - end,
  }
}

/** 工作区层的一行（App 侧按 cwd 分桶后投喂）。 */
export interface WorkspaceListRow {
  cwd: string
  /** 显示名：路径最后一段（App 侧的 workspaceLabel 算好）。 */
  name: string
  /** 该工作区下的会话数（含置顶）。 */
  count: number
  /** 最近一次会话活动时间（updatedAt 最大值）。 */
  latest: number
  /** 是当前会话所在的工作区（行尾标「当前」，也是 App 排序置顶的依据）。 */
  current: boolean
}

/** 键盘与鼠标路由（↑↓/Enter/Esc/Ctrl 组合、筛选输入、点击、滚轮）在 App 顶层统一处理，本组件纯展示。 */
export interface SessionPickerProps {
  /** 当前层：'workspaces' = 工作区选择，'sessions' = 会话列表（缺省，兼容旧调用）。 */
  level?: 'workspaces' | 'sessions'
  /** 工作区层的可见切片（level = 'workspaces' 时渲染）。 */
  workspaces?: WorkspaceListRow[]
  /** 会话层标题的工作区面包屑名（null = 不带，如单工作区直落）。 */
  workspaceTitle?: string | null
  /** 视口内可见的切片（窗口由 App 按选中项居中计算）。 */
  sessions: SessionSummary[]
  /** 全量条数：标题展示总数，窗口指示与选中钳制都靠它。 */
  total: number
  /** 切片第一行在全量列表里的下标。 */
  start: number
  /** 选中项在全量列表里的下标（App 维护）。 */
  index: number
  /** 当前页：active = 活动区，archived = 归档区（Tab 切换）。 */
  page: 'active' | 'archived'
  /** 筛选词（输入即筛选）。 */
  query: string
  /** 改名模式下的输入缓冲（非空时输入行走改名态）。 */
  buffer: string | null
  /** Ctrl+X 已按过一次（等待确认删除）。 */
  armed: boolean
  loading: boolean
  /** 跨会话运行状态（状态点数据源）。 */
  sessionStates: Record<string, SessionRunState>
  /** 可选：右侧转录预览加载器；不传时渲染与旧版逐行一致。 */
  previewLoader?: SessionPreviewLoader
  /** 可选：会话排序配置；缺省保持传入顺序。 */
  sort?: SessionSortConfig
  /**
   * 可选：列表每页可见条数。仅当调用方传全量列表（`start === 0` 且
   * `sessions.length === total` 且 `total > pageSize`）时由本组件自行居中取窗；
   * 其余情况仍按调用方给的 `start` / `sessions` 渲染（App 当前路径不受影响）。
   */
  pageSize?: number
  /** 可选：预览滚动偏移（行，0 基）；滚动到底（偏移 + 视口 >= 已加载行数）自动拉下一页。 */
  previewScroll?: number
  /** 可选：终端列数（缺省取 useStdout().stdout?.columns）。 */
  columns?: number
  /** 可选：终端行数（缺省取 useStdout().stdout?.rows）。 */
  rows?: number
  /** 可选：可点击区域注册（预览「加载更多」行点击）。 */
  registerClick?: RegisterClick
  /** 可选：打开失败等就地提示（占底部提示行，不改变固定框架行数）。 */
  notice?: string | null
}

/** 单个会话的预览分页缓存（组件生命周期内跨选中切换保留）。 */
interface PreviewCacheEntry {
  /** page → lines。 */
  readonly pages: Map<number, string[]>
  /** page → hasMore。 */
  readonly hasMoreByPage: Map<number, boolean>
  /** 已请求/已成功加载的页号（防重复请求）。 */
  readonly requestedPages: Set<number>
  loading: number | null
  error: string | null
  /** 下一个要请求的页号（顺序分页）。 */
  nextPage: number
}

/** 把缓存里已加载的页按页号拼成一整段预览行。 */
function collectPreviewLines(entry: PreviewCacheEntry): string[] {
  const pageNumbers = [...entry.pages.keys()].sort((a, b) => a - b)
  const lines: string[] = []
  for (const pageNumber of pageNumbers) {
    const pageLines = entry.pages.get(pageNumber)
    if (pageLines !== undefined) lines.push(...pageLines)
  }
  return lines
}

export function SessionPicker({
  level = 'sessions',
  workspaces = [],
  workspaceTitle = null,
  sessions,
  total,
  start,
  index,
  page,
  query,
  buffer,
  armed,
  loading,
  sessionStates,
  previewLoader,
  sort,
  pageSize,
  previewScroll = 0,
  columns: columnsProp,
  rows: rowsProp,
  registerClick,
  notice = null,
}: SessionPickerProps): JSX.Element {
  const { stdout } = useStdout()
  const columns = columnsProp ?? stdout?.columns ?? 100
  const rows = rowsProp ?? stdout?.rows ?? 24
  const previewLayout = sessionPreviewLayout(columns)
  const workspaceLevel = level === 'workspaces'
  const safeTotal = Math.max(0, Math.floor(Number.isFinite(total) ? total : 0))
  const safeIndex = Math.min(index, Math.max(0, safeTotal - 1))

  // 可选排序 / 独立取窗（缺省不改变调用方给定的顺序与切片）。
  const sortedSessions = useMemo(() => sortSessions(sessions, sort), [sessions, sort])
  const normalizedPageSize =
    pageSize !== undefined && Number.isFinite(pageSize) ? Math.max(1, Math.floor(pageSize)) : undefined
  const ownWindow =
    normalizedPageSize !== undefined &&
    start === 0 &&
    sortedSessions.length === safeTotal &&
    safeTotal > normalizedPageSize
  const effectiveStart = ownWindow
    ? Math.min(
        Math.max(0, safeIndex - Math.floor((normalizedPageSize - 1) / 2)),
        Math.max(0, safeTotal - normalizedPageSize),
      )
    : start
  const visibleSessions = ownWindow
    ? sortedSessions.slice(effectiveStart, effectiveStart + normalizedPageSize)
    : sortedSessions
  const visibleListCount = workspaceLevel ? workspaces.length : visibleSessions.length
  const displayStart = workspaceLevel ? start : effectiveStart
  const selectedSession = workspaceLevel ? undefined : visibleSessions[safeIndex - effectiveStart]
  const selectedSessionId = selectedSession?.id

  const showPreview = previewLoader !== undefined && !workspaceLevel && previewLayout.split
  const bodyRows = sessionPreviewBodyRows(rows)

  // ---- 预览缓存与分页加载 ----
  const cacheRef = useRef<Map<string, PreviewCacheEntry>>(new Map())
  const loaderRef = useRef<SessionPreviewLoader | undefined>(previewLoader)
  loaderRef.current = previewLoader
  const selectedSessionRef = useRef<SessionSummary | undefined>(selectedSession)
  selectedSessionRef.current = selectedSession
  const [previewRevision, setPreviewRevision] = useState(0)
  const bumpPreview = useCallback(() => setPreviewRevision((value) => value + 1), [])

  const requestNextPreviewPage = useCallback(
    (session: SessionSummary): void => {
      const loader = loaderRef.current
      if (loader === undefined) return
      let entry = cacheRef.current.get(session.id)
      if (entry === undefined) {
        entry = {
          pages: new Map<number, string[]>(),
          hasMoreByPage: new Map<number, boolean>(),
          requestedPages: new Set<number>(),
          loading: null,
          error: null,
          nextPage: 0,
        }
        cacheRef.current.set(session.id, entry)
      }
      const activeEntry = entry
      if (activeEntry.loading !== null) return
      if (activeEntry.nextPage > 0 && activeEntry.hasMoreByPage.get(activeEntry.nextPage - 1) === false) {
        return
      }
      if (activeEntry.requestedPages.has(activeEntry.nextPage)) return
      const requestPage = activeEntry.nextPage
      activeEntry.requestedPages.add(requestPage)
      activeEntry.loading = requestPage
      activeEntry.error = null
      bumpPreview()
      let pending: Promise<SessionPreviewPage>
      try {
        pending = Promise.resolve(loader(session, requestPage))
      } catch (error) {
        activeEntry.loading = null
        activeEntry.requestedPages.delete(requestPage)
        activeEntry.error = error instanceof Error ? error.message : String(error)
        bumpPreview()
        return
      }
      pending
        .then((result) => {
          const target = cacheRef.current.get(session.id) ?? activeEntry
          const lines = Array.isArray(result.lines) ? result.lines.map((line) => String(line)) : []
          target.pages.set(requestPage, lines)
          target.hasMoreByPage.set(requestPage, result.hasMore === true)
          target.nextPage = requestPage + 1
          target.loading = null
          target.error = null
          bumpPreview()
        })
        .catch((error: unknown) => {
          const target = cacheRef.current.get(session.id) ?? activeEntry
          target.loading = null
          target.requestedPages.delete(requestPage)
          target.error = error instanceof Error ? error.message : String(error)
          bumpPreview()
        })
    },
    [bumpPreview],
  )

  // 选中会话变化：首次看到这个会话就拉第一页（缓存命中则不重复请求）。
  useEffect(() => {
    if (!showPreview || previewLoader === undefined || selectedSessionId === undefined) return
    const session = selectedSessionRef.current
    if (session === undefined || session.id !== selectedSessionId) return
    const entry = cacheRef.current.get(session.id)
    if (entry === undefined) {
      requestNextPreviewPage(session)
      return
    }
    const lastPage = entry.nextPage - 1
    const hasMore = lastPage < 0 ? true : entry.hasMoreByPage.get(lastPage) !== false
    if (entry.loading === null && entry.pages.size === 0 && hasMore) requestNextPreviewPage(session)
  }, [showPreview, selectedSessionId, previewLoader, requestNextPreviewPage])

  const previewEntry = selectedSession === undefined ? undefined : cacheRef.current.get(selectedSession.id)
  const loadedLines = previewEntry === undefined ? [] : collectPreviewLines(previewEntry)
  const lastLoadedPage = previewEntry === undefined ? -1 : previewEntry.nextPage - 1
  const previewHasMore =
    selectedSession !== undefined &&
    (previewEntry === undefined ||
      (lastLoadedPage < 0 ? true : previewEntry.hasMoreByPage.get(lastLoadedPage) === true))
  const previewLoading =
    selectedSession !== undefined && (previewEntry === undefined || previewEntry.loading !== null)
  const previewError = previewEntry?.error ?? null
  const previewWindow = slicePreviewLines(loadedLines, previewScroll, bodyRows)

  // 滚动到底自动拉下一页（仅在真正滚动过且当前未加载时触发，避免首屏把所有页拉空）。
  useEffect(() => {
    if (!showPreview || previewLoader === undefined || selectedSessionId === undefined) return
    if (previewLoading || !previewHasMore || previewScroll <= 0) return
    const session = selectedSessionRef.current
    if (session === undefined || session.id !== selectedSessionId) return
    const visibleWindow = slicePreviewLines(loadedLines, previewScroll, bodyRows)
    if (visibleWindow.scroll + bodyRows >= loadedLines.length) requestNextPreviewPage(session)
  }, [
    showPreview,
    previewLoader,
    selectedSessionId,
    previewRevision,
    previewLoading,
    previewHasMore,
    previewScroll,
    bodyRows,
    loadedLines.length,
    requestNextPreviewPage,
  ])

  // 预览页脚「加载更多」的点击区（纯展示组件：几何在点击发生时才量）。
  const moreRef = useRef<DOMElement | null>(null)
  const canClickMore =
    showPreview &&
    selectedSession !== undefined &&
    previewLoader !== undefined &&
    !previewLoading &&
    previewHasMore &&
    previewError === null
  useClickRegion(
    moreRef,
    registerClick,
    canClickMore
      ? (col, row, top, height) => {
          if (row < top || row >= top + height) return false
          const span = measuredSpan(moreRef.current)
          if (span === null || col < span.left || col >= span.left + span.width) return false
          const session = selectedSessionRef.current
          if (session !== undefined) requestNextPreviewPage(session)
          return true
        }
      : undefined,
  )

  const title = workspaceLevel
    ? '恢复会话 · 选工作区'
    : workspaceTitle !== null
      ? `恢复会话 › ${workspaceTitle}`
      : '恢复会话'

  const headerLine = (
    <Text {...TEXT.label} color={ACCENT} wrap="truncate-end">
      {title}
      {loading ? '（读取中…）' : `（${total} ${workspaceLevel ? '个工作区' : '条'}）`}
      {total > visibleListCount
        ? ` · 显示 ${displayStart + 1}–${displayStart + visibleListCount}`
        : ''}
      <Text {...TEXT.secondary}>{SEP.gap}Tab 切{page === 'active' ? '归档' : '活动'}页</Text>
    </Text>
  )

  const filterLine = (
    <Text wrap="truncate-end">
      <Text {...TEXT.label} color={ACCENT}>
        筛选{' '}
      </Text>
      <Text {...(query === '' ? TEXT.secondary : TEXT.body)}>
        {query === ''
          ? workspaceLevel
            ? '（直接输入按名称/目录过滤）'
            : '（直接输入按标题/目录/id 过滤）'
          : query}
        {buffer === null ? <Text {...TEXT.secondary}>▏</Text> : null}
      </Text>
    </Text>
  )

  const renameLine =
    buffer !== null ? (
      <Text {...TEXT.label} color={STATUS_COLOR.waiting} wrap="truncate-end">
        改名：{buffer}▏（Enter 确认 · Esc 取消）
      </Text>
    ) : null

  const listRows = workspaceLevel ? (
    <>
      {workspaces.length === 0 && !loading ? (
        <Text {...TEXT.secondary}>（没有匹配的工作区）</Text>
      ) : null}
      {workspaces.map((workspace, position) => {
        const selected = start + position === safeIndex
        return (
          <Text key={workspace.cwd || '(无目录)'} color={selected ? ACCENT : undefined} wrap="truncate-end">
            {selected ? MARK.selected : MARK.idle}
            {workspace.name}
            <Text {...TEXT.secondary}>{SEP.gap}{workspace.count} 条</Text>
            <Text {...TEXT.secondary}>{SEP.gap}最近 {shortDate(workspace.latest)}</Text>
            {workspace.current ? (
              <Text {...TEXT.label} color={STATUS_COLOR.waiting}>{SEP.gap}← 当前</Text>
            ) : null}
          </Text>
        )
      })}
    </>
  ) : (
    <>
      {visibleSessions.length === 0 && !loading ? (
        <Text {...TEXT.secondary}>（没有匹配的会话）</Text>
      ) : null}
      {visibleSessions.map((session, position) => {
        // v2 的 id 是 jsonl 文件路径；展示取文件名前 8 位
        const sessionShortId = shortId(session.id)
        const selected = effectiveStart + position === safeIndex
        const state = sessionStates[session.id]
        const dot = state !== undefined ? STATE_DOT[state] : undefined
        return (
          <Box key={session.id}>
            <Text {...TEXT.label} color={selected ? ACCENT : undefined}>
              {selected ? MARK.selected : MARK.idle}
            </Text>
            {session.pinnedAt !== undefined ? (
              <Text {...TEXT.label} color={STATUS_COLOR.waiting}>
                ★{' '}
              </Text>
            ) : null}
            <Text {...TEXT.secondary}>{shortDate(session.createdAt)}</Text>
            <Text {...TEXT.body} color={selected ? ACCENT : undefined} wrap="truncate-end">
              {SEP.gap}
              {session.title ?? (session.cwd || '(无目录)')}
            </Text>
            {dot !== undefined ? (
              <Text {...TEXT.label} color={dot.color}>
                {SEP.gap}
                {dot.mark}
              </Text>
            ) : null}
            <Text {...TEXT.secondary}>
              {SEP.gap}
              {sessionShortId}
            </Text>
          </Box>
        )
      })}
    </>
  )

  const hintLine =
    buffer !== null ? null : notice !== null && notice !== '' ? (
      <Text {...TEXT.label} color={STATUS_COLOR.failed} wrap="truncate-end">
        ⚠ {notice}
      </Text>
    ) : (
      <Text {...TEXT.secondary} wrap="truncate-end">
        {workspaceLevel ? (
          <>
            ↑↓ 选择 · Enter 进入工作区 · 鼠标点击选中、再点进入 · 滚轮移动
            {' · '}Tab 切{page === 'active' ? '归档' : '活动'}页 · Esc 关闭
          </>
        ) : (
          <>
            ↑↓ 选择 · Enter 打开 · 鼠标点击选中、再点打开 · 滚轮移动
            {' · '}Ctrl+R 改名 · Ctrl+P 置顶
            {page === 'active' ? ' · Ctrl+A 归档' : ' · Ctrl+U 恢复'}
            {' · '}Ctrl+F 分叉{armed ? '' : ' · Ctrl+X 删除（再按一次确认）'}
            {armed ? <Text {...TEXT.label} color={STATUS_COLOR.failed}> · 再按一次 Ctrl+X 确认永久删除</Text> : null}
            {' · '}
            {workspaceTitle !== null ? 'Esc 返回工作区列表' : 'Esc 关闭'}
          </>
        )}
      </Text>
    )

  const listMain = (
    <>
      {headerLine}
      {filterLine}
      {renameLine}
      {listRows}
    </>
  )
  const listContent = (
    <>
      {listMain}
      {hintLine}
    </>
  )

  const previewTitle =
    selectedSession === undefined
      ? '预览'
      : `预览 · ${selectedSession.title ?? shortId(selectedSession.id)}`
  const previewNode = (
    <>
      <Text {...TEXT.label} color={ACCENT} wrap="truncate-end">
        {previewTitle}
        {loadedLines.length > 0 ? `（${loadedLines.length} 行）` : ''}
      </Text>
      {selectedSession === undefined ? (
        <Text {...TEXT.secondary} wrap="truncate-end">
          （未选中会话）
        </Text>
      ) : previewLoading && loadedLines.length === 0 ? (
        <Text {...TEXT.secondary} wrap="truncate-end">
          正在读取预览…
        </Text>
      ) : previewError !== null && loadedLines.length === 0 ? (
        <Text {...TEXT.label} color={STATUS_COLOR.failed} wrap="truncate-end">
          预览加载失败：{previewError}
        </Text>
      ) : loadedLines.length === 0 ? (
        <Text {...TEXT.secondary} wrap="truncate-end">
          （空会话）
        </Text>
      ) : (
        previewWindow.lines.map((line, lineIndex) => (
          <Text key={`${previewWindow.start + lineIndex}`} {...TEXT.secondary} wrap="truncate-end">
            {line === '' ? ' ' : line}
          </Text>
        ))
      )}
      {selectedSession !== undefined && previewError !== null && loadedLines.length > 0 ? (
        <Text {...TEXT.label} color={STATUS_COLOR.failed} wrap="truncate-end">
          预览加载失败：{previewError}
        </Text>
      ) : null}
      {previewLoading && loadedLines.length > 0 ? (
        <Text {...TEXT.secondary} wrap="truncate-end">
          正在加载下一页…
        </Text>
      ) : canClickMore ? (
        <Box ref={moreRef} flexShrink={0}>
          <Text {...TEXT.label} color={ACCENT} wrap="truncate-end">
            加载更多（点击或滚到底）
            {previewWindow.hiddenBelow > 0
              ? ` · 第 ${previewWindow.start + 1}–${previewWindow.end}/${loadedLines.length} 行`
              : ''}
          </Text>
        </Box>
      ) : selectedSession !== undefined && loadedLines.length > 0 && !previewHasMore ? (
        <Text {...TEXT.secondary} wrap="truncate-end">
          已到末尾
        </Text>
      ) : null}
    </>
  )

  return (
    <PickerFrame>
      {showPreview ? (
        <>
          <Box flexDirection="row" width={previewLayout.innerWidth} flexShrink={0}>
            <Box flexDirection="column" width={previewLayout.listWidth} flexShrink={0}>
              {listMain}
            </Box>
            <Box
              flexShrink={0}
              marginX={PAD.inline}
              borderStyle="single"
              borderColor={BORDER.frame}
              borderTop={false}
              borderBottom={false}
              borderRight={false}
            />
            <Box flexDirection="column" width={previewLayout.previewWidth} flexShrink={0}>
              {previewNode}
            </Box>
          </Box>
          {hintLine}
        </>
      ) : (
        listContent
      )}
    </PickerFrame>
  )
}
