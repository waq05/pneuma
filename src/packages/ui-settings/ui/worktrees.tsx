/**
 * 设置 → 工作树：全机受管工作树的统一管理页（对齐 ZCode `Settings › Worktrees`）。
 *
 * 数据面：
 *   - `listWorktrees({})` 拉全部受管工作树（按源仓库分组由本组件完成）；
 *   - `measureWorktree({ path })` **逐棵**计算占用与最近修改时间——大仓库的依赖目录
 *     一次遍历很慢，不能拖住列表第一屏；页面卸载后不再发起新的计算；
 *   - `removeWorktree({ path, force?, repo? })` 删除 / 清失效登记，规则全在宿主
 *     （会话在跑、终端开着、有改动未确认、源仓库没了还有会话都会拒），界面只做确认与回执。
 *   - 正在创建的记录来自快照面 `surfaces.worktree`，与输入区的进度卡同源。
 *
 * 与 ZCode 的差别只有两处，都是 numa 没有对应物：
 *   - 没有「设备选择」（numa 单宿主进程，不连远端机器）；
 *   - 没有编辑器偏好，打开目录走桌面原生桥的 `openPath`（浏览器里没有这一项）。
 *
 * @module dsc-ui-shell/plugins/settings/worktrees
 */
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  IconBranch,
  IconChevronDown,
  IconCopy,
  IconFolderOpen,
  IconMore,
  IconRefresh,
  IconTrash,
  createT,
  getHostNative,
  setShellPage,
  useHostChannel,
  useHostSelector,
  type HostSnapshot,
  type ManagedWorktreeView,
  type SessionSummary,
  type WorktreeCreationView,
  type WorktreeUsageView,
} from '@dsc/ui'
import {
  Select,
  confirmAction,
  errText as text,
  formatBytes,
  humanErrorText,
  readSessionPath,
  readSessions,
} from '@dsc/ui-primitives'
import zh from '../locale/ui.zh.json'
import en from '../locale/ui.en.json'

const t = createT({ zh, en })

/** 空记录表：快照缺席时共用一份，引用稳定。 */
const NO_CREATIONS: readonly WorktreeCreationView[] = []

/**
 * 工作树 RPC 的客户端超时（F-29）。
 *
 * 后端预算：`git worktree remove` 5 分钟、列表 / 测量在大仓库上也要几十秒——默认 30 秒
 * 会先报「宿主调用超时」，而后端还在继续执行（再点一次会并发再跑）。以 host-channel
 * `invoke(..., { timeoutMs })` 的方式覆盖默认超时。
 */
const WORKTREE_LIST_TIMEOUT_MS = 120_000
const WORKTREE_MEASURE_TIMEOUT_MS = 120_000
const WORKTREE_REMOVE_TIMEOUT_MS = 6 * 60_000

/** 同时测量的棵数上限：后端遍历已并发 / 限流，前端不再一棵排完才下一棵，也不无限并发。 */
const MEASURE_CONCURRENCY = 2

/** 打开会话后等快照确实切过去的上限（F-35：没切成不关设置页）。 */
const OPEN_SESSION_ACK_TIMEOUT_MS = 1_000

/**
 * 等宿主快照的当前会话切到目标路径（不假称打开成功）。
 *
 * 宿主 `openSession` 遇到归档路径 / 坏文件时只发 notice 并正常 resolve，不能靠「没抛错」
 * 判断成功。这里订阅快照，看到 `status.sessionPath` 变成目标才算成功；超时按没打开处理。
 */
function waitForSessionOpen(
  channel: ReturnType<typeof useHostChannel>,
  sessionId: string,
  timeoutMs: number,
): Promise<boolean> {
  if (readSessionPath(channel.getSnapshot()) === sessionId) return Promise.resolve(true)
  return new Promise<boolean>((resolve) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    let off: () => void = () => undefined
    const finish = (opened: boolean): void => {
      if (settled) return
      settled = true
      if (timer !== null) clearTimeout(timer)
      off()
      resolve(opened)
    }
    timer = setTimeout(() => {
      finish(false)
    }, timeoutMs)
    off = channel.subscribe(() => {
      if (readSessionPath(channel.getSnapshot()) === sessionId) finish(true)
    })
    // 订阅前可能已经到了新帧：再对一次快照。
    if (readSessionPath(channel.getSnapshot()) === sessionId) finish(true)
  })
}

/** 从快照里取正在创建的工作树记录（与输入区 progress card 同一片）。 */
function readCreations(snapshot: HostSnapshot | null): readonly WorktreeCreationView[] {
  const surfaces = snapshot?.['surfaces']
  if (typeof surfaces !== 'object' || surfaces === null) return NO_CREATIONS
  const value = (surfaces as Record<string, unknown>)['worktree']
  if (typeof value !== 'object' || value === null) return NO_CREATIONS
  const list = (value as { creations?: unknown }).creations
  return Array.isArray(list) ? (list as WorktreeCreationView[]) : NO_CREATIONS
}

/** 创建记录的相等判断：快照每帧换引用，内容没变就不重渲染。 */
function sameCreations(left: readonly WorktreeCreationView[], right: readonly WorktreeCreationView[]): boolean {
  if (left === right) return true
  if (left.length !== right.length) return false
  return left.every((item, index) => {
    const other = right[index]
    return (
      other !== undefined &&
      item.id === other.id &&
      item.phase === other.phase &&
      item.worktreePath === other.worktreePath &&
      item.output === other.output
    )
  })
}

/** 路径的最后一段（仓库名 / 目录名）。 */
function lastSegment(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path
}

/** 相对时间（复用归档页的四档文案与口径）。 */
function ago(ts: number): string {
  const minutes = Math.floor((Date.now() - ts) / 60000)
  if (minutes < 1) return t('settings.archive.time.justNow')
  if (minutes < 60) return t('settings.archive.time.minutesAgo', { count: minutes })
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return t('settings.archive.time.hoursAgo', { count: hours })
  const days = Math.floor(hours / 24)
  if (days < 30) return t('settings.archive.time.daysAgo', { count: days })
  return new Date(ts).toLocaleDateString()
}

/** 最后一行非空输出（创建记录里滚出来的 git 输出）。 */
function lastOutputLine(output: string): string {
  const lines = output.trimEnd().split(/\r?\n/)
  return lines.at(-1)?.trim() ?? ''
}

/**
 * 合计占用：有任一棵还没算完（或目录缺失 / 正在创建）时返回 null（界面显示「N 个」而不是半个数）。
 * 测量失败（值为 null）的条目按 0 计，不阻塞合计。
 */
function sumUsage(
  rows: readonly ManagedWorktreeView[],
  usage: ReadonlyMap<string, WorktreeUsageView | null>,
  skip: ReadonlySet<string>,
): number | null {
  let total = 0
  for (const row of rows) {
    if (row.missing || skip.has(row.path)) continue
    if (!usage.has(row.path)) return null
    total += usage.get(row.path)?.bytes ?? 0
  }
  return total
}

/** 一条工作树里可打开的会话（标题与归档标记都取自会话快照）。 */
interface SessionItem {
  id: string
  title: string
  archived: boolean
}

/** 一个行内弹出菜单：点外 / Esc 收起（与侧栏菜单同一套事件口径）。 */
function useMenuDismiss(
  open: boolean,
  wrapRef: { current: HTMLElement | null },
  close: () => void,
): void {
  useEffect(() => {
    if (!open) return undefined
    const onPointerDown = (event: PointerEvent): void => {
      if (event.target instanceof Node && wrapRef.current?.contains(event.target) === true) return
      close()
    }
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key === 'Escape') close()
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown, true)
    }
  }, [open, wrapRef, close])
}

/**
 * 「打开会话」：只有一条会话时直接点开；多条时弹菜单选（标题 + 「已归档」标记），
 * 与 ZCode 的 TaskActions 同形。
 */
function OpenSessionsControl({
  items,
  onOpen,
}: {
  items: readonly SessionItem[]
  onOpen(sessionId: string): void
}): ReactNode {
  const [open, setOpen] = useState(false)
  const wrapRef = useRef<HTMLDivElement>(null)
  const close = useCallback(() => {
    setOpen(false)
  }, [])
  useMenuDismiss(open, wrapRef, close)
  if (items.length === 0) return null
  if (items.length === 1) {
    const item = items[0]!
    return (
      <button
        type="button"
        className="text-btn"
        disabled={item.archived}
        data-tip={item.archived ? t('settings.worktrees.archivedRestoreFirst') : undefined}
        aria-label={
          item.archived
            ? `${t('settings.worktrees.openSession')} · ${t('settings.worktrees.archivedRestoreFirst')}`
            : undefined
        }
        onClick={() => {
          if (item.archived) return
          onOpen(item.id)
        }}
      >
        {t('settings.worktrees.openSession')}
      </button>
    )
  }
  return (
    <div className="worktrees-menu-wrap" ref={wrapRef}>
      <button
        type="button"
        className="text-btn"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t('settings.worktrees.openSessionMenu')}
        onClick={() => {
          setOpen((value) => !value)
        }}
      >
        {t('settings.worktrees.openSession')} <IconChevronDown size={12} />
      </button>
      {open ? (
        <div className="row-menu worktrees-pop-menu worktrees-session-menu" role="menu">
          {items.map((item, index) => (
            <button
              key={`${item.id}:${String(index)}`}
              type="button"
              className="menu-item"
              role="menuitem"
              disabled={item.archived}
              data-tip={item.archived ? t('settings.worktrees.archivedRestoreFirst') : item.id}
              aria-label={
                item.archived
                  ? `${item.title} · ${t('settings.worktrees.archivedRestoreFirst')}`
                  : undefined
              }
              onClick={() => {
                if (item.archived) return
                setOpen(false)
                onOpen(item.id)
              }}
            >
              <span className="worktrees-menu-label">{item.title}</span>
              {item.archived ? (
                <span className="worktrees-menu-tag">{t('settings.worktrees.archived')}</span>
              ) : null}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  )
}

/** 「更多操作」菜单：在文件管理器中显示（桌面且目录还在时）与复制路径。 */
function MoreActionsMenu({
  canReveal,
  onReveal,
  onCopyPath,
}: {
  canReveal: boolean
  onReveal(): void
  onCopyPath(): void
}): ReactNode {
  const [open, setOpen] = useState(false)
  const wrapRef = useRef<HTMLDivElement>(null)
  const close = useCallback(() => {
    setOpen(false)
  }, [])
  useMenuDismiss(open, wrapRef, close)
  return (
    <div className="worktrees-menu-wrap" ref={wrapRef}>
      <button
        type="button"
        className="text-btn worktrees-icon-btn"
        data-tip={t('settings.worktrees.more')}
        aria-label={t('settings.worktrees.more')}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => {
          setOpen((value) => !value)
        }}
      >
        <IconMore size={14} />
      </button>
      {open ? (
        <div className="row-menu worktrees-pop-menu" role="menu">
          {canReveal ? (
            <button
              type="button"
              className="menu-item"
              role="menuitem"
              onClick={() => {
                setOpen(false)
                onReveal()
              }}
            >
              <IconFolderOpen size={14} /> {t('settings.worktrees.openFolder')}
            </button>
          ) : null}
          <button
            type="button"
            className="menu-item"
            role="menuitem"
            onClick={() => {
              setOpen(false)
              onCopyPath()
            }}
          >
            <IconCopy size={14} /> {t('settings.worktrees.copyPath')}
          </button>
        </div>
      ) : null}
    </div>
  )
}

export function WorktreesGroup({ onClose }: { onClose?(): void }): ReactNode {
  const channel = useHostChannel()
  const sessions = useHostSelector(readSessions)
  const creations = useHostSelector(readCreations, sameCreations)
  const [entries, setEntries] = useState<ManagedWorktreeView[] | null>(null)
  const [loadError, setLoadError] = useState('')
  const [loading, setLoading] = useState(true)
  const [usage, setUsage] = useState<ReadonlyMap<string, WorktreeUsageView | null>>(() => new Map())
  const [repoFilter, setRepoFilter] = useState('__all__')
  const [busyPaths, setBusyPaths] = useState<ReadonlySet<string>>(() => new Set())
  const [rowErrors, setRowErrors] = useState<ReadonlyMap<string, string>>(() => new Map())
  const [note, setNote] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null)
  const mounted = useRef(true)
  const requestSeq = useRef(0)
  /**
   * 进行中的单棵测量（按路径去重）：刷新时保留，不重复发起后端遍历。
   *
   * 为什么不用 AbortController：前端 abort 只中断这次 fetch，后端 `measureWorktree` 不接受
   * 取消信号，目录遍历仍会跑完；abort 完再发新请求只会把后端遍历叠在一起（F-36）。这里改为
   * 同一路径复用同一个 Promise，在跑的那次结果照常写回。
   */
  const inFlight = useRef(new Map<string, Promise<void>>())
  const [measureTick, setMeasureTick] = useState(0)

  const sessionById = useMemo(() => {
    const map = new Map<string, SessionSummary>()
    for (const item of sessions) map.set(item.id, item)
    return map
  }, [sessions])

  const creatingPaths = useMemo(() => {
    const paths = new Set<string>()
    for (const record of creations) {
      if (record.worktreePath !== null) paths.add(record.worktreePath)
    }
    return paths
  }, [creations])

  const nativeAvailable = getHostNative().available

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  /**
   * 读列表。`fresh` = 重新计算占用（刷新按钮 / 首次加载）；删完一行时保留已算出的
   * 占用，只按路径留下来还在的条目。
   *
   * 刷新只清已完成的结果，**不清在跑的测量**（inFlight 按路径去重，F-36）：反复点刷新
   * 不会为同一棵再发一次后端目录遍历；在跑的那次完成后结果照常写回。
   */
  const reload = useCallback(
    (fresh: boolean): void => {
      const seq = ++requestSeq.current
      if (fresh) {
        setUsage(new Map())
      }
      setLoading(true)
      setLoadError('')
      void channel
        .invoke<ManagedWorktreeView[]>('listWorktrees', [{}], { timeoutMs: WORKTREE_LIST_TIMEOUT_MS })
        .then((rows) => {
          if (!mounted.current || seq !== requestSeq.current) return
          const list = Array.isArray(rows) ? rows : []
          setEntries(list)
          setLoading(false)
          if (!fresh) {
            setUsage((previous) => {
              const kept = new Map<string, WorktreeUsageView | null>()
              for (const row of list) {
                if (previous.has(row.path)) kept.set(row.path, previous.get(row.path) ?? null)
              }
              return kept
            })
          }
        })
        .catch((reason: unknown) => {
          if (!mounted.current || seq !== requestSeq.current) return
          setLoadError(humanErrorText(reason).text)
          setLoading(false)
        })
    },
    [channel],
  )

  useEffect(() => {
    reload(true)
  }, [reload])

  // 创建结束（创建记录清空）后重读一次：新建成的那棵树出现在列表里。
  const creatingCount = creations.length
  const previousCreating = useRef(0)
  useEffect(() => {
    if (previousCreating.current > 0 && creatingCount === 0) reload(false)
    previousCreating.current = creatingCount
  }, [creatingCount, reload])

  /**
   * 测一棵树的占用：同一路径已在跑就直接复用那一个 Promise（F-36）；完成后按路径写回。
   * 并发上限见 {@link MEASURE_CONCURRENCY}；卸载后不再写回状态。
   */
  const measureOne = useCallback(
    (path: string): Promise<void> => {
      const existing = inFlight.current.get(path)
      if (existing !== undefined) return existing
      let task: Promise<void> | null = null
      const run = async (): Promise<void> => {
        try {
          const result = await channel
            .invoke<WorktreeUsageView | null>('measureWorktree', [{ path }], {
              timeoutMs: WORKTREE_MEASURE_TIMEOUT_MS,
            })
            .catch(() => null)
          if (!mounted.current) return
          setUsage((previous) => new Map(previous).set(path, result))
        } finally {
          if (inFlight.current.get(path) === task) inFlight.current.delete(path)
          if (mounted.current) setMeasureTick((value) => value + 1)
        }
      }
      task = run()
      inFlight.current.set(path, task)
      return task
    },
    [channel],
  )

  /** 占用并发计算（有上限）：同一路径不重复；刷新不打断也不叠加在跑的测量。 */
  useEffect(() => {
    if (!mounted.current || entries === null) return
    const slots = MEASURE_CONCURRENCY - inFlight.current.size
    if (slots <= 0) return
    const next = entries
      .filter(
        (row) =>
          !row.missing &&
          !creatingPaths.has(row.path) &&
          !usage.has(row.path) &&
          !inFlight.current.has(row.path),
      )
      .slice(0, slots)
    for (const row of next) void measureOne(row.path)
  }, [entries, usage, measureTick, channel, creatingPaths, measureOne])

  const groups = useMemo(() => {
    const byRepo = new Map<string, ManagedWorktreeView[]>()
    for (const row of entries ?? []) {
      const list = byRepo.get(row.repo)
      if (list === undefined) byRepo.set(row.repo, [row])
      else list.push(row)
    }
    return [...byRepo.entries()]
      .map(([repo, rows]) => ({
        repo,
        name: lastSegment(repo),
        rows: [...rows].sort((left, right) => (right.createdAt ?? 0) - (left.createdAt ?? 0)),
      }))
      .sort((left, right) => left.name.localeCompare(right.name) || left.repo.localeCompare(right.repo))
  }, [entries])

  const filterKnown = repoFilter === '__all__' || groups.some((group) => group.repo === repoFilter)
  const visibleGroups = repoFilter === '__all__' ? groups : groups.filter((group) => group.repo === repoFilter)
  const visibleRows = useMemo(() => visibleGroups.flatMap((group) => group.rows), [visibleGroups])
  const totalBytes = sumUsage(visibleRows, usage, creatingPaths)
  const filterOptions = useMemo(() => {
    const options = [
      { value: '__all__', label: t('settings.worktrees.filterAll') },
      ...groups.map((group) => ({ value: group.repo, label: group.name })),
    ]
    // 筛选中的仓库在刷新后消失时仍保留选中项，页面显示「这个仓库没有工作树」。
    if (!filterKnown && repoFilter !== '__all__') {
      options.push({ value: repoFilter, label: lastSegment(repoFilter) })
    }
    return options
  }, [groups, filterKnown, repoFilter])

  const formatSummary = (count: number, bytes: number | null): string => {
    if (bytes === null) {
      return count === 1
        ? t('settings.worktrees.summaryCountOne')
        : t('settings.worktrees.summaryCount', { count })
    }
    return count === 1
      ? t('settings.worktrees.summaryOne', { size: formatBytes(bytes) })
      : t('settings.worktrees.summary', { count, size: formatBytes(bytes) })
  }

  const sessionItemsOf = (row: ManagedWorktreeView): SessionItem[] =>
    row.sessions.map((id) => {
      const summary = sessionById.get(id)
      const title = summary?.title
      return {
        id,
        title: title !== undefined && title !== '' ? title : t('settings.worktrees.untitledSession'),
        archived: summary?.archivedAt !== undefined,
      }
    })

  const titleOf = (row: ManagedWorktreeView): string => {
    if (row.sessions.length === 0) {
      return t('settings.worktrees.noSessionTitle', { name: row.name, bucket: row.bucket })
    }
    const existing = row.sessions
      .map((id) => sessionById.get(id))
      .filter((item): item is SessionSummary => item !== undefined)
      .sort((left, right) => left.createdAt - right.createdAt)
    const first = existing[0]
    const title = first?.title
    return title !== undefined && title !== '' ? title : t('settings.worktrees.untitledSession')
  }

  const branchLabelOf = (row: ManagedWorktreeView): string => {
    if (row.branch !== null) return row.branch
    return row.head === ''
      ? t('settings.worktrees.detachedHead')
      : t('settings.worktrees.detached', { sha: row.head.slice(0, 7) })
  }

  const setRowError = (path: string, message: string): void => {
    setRowErrors((previous) => new Map(previous).set(path, message))
  }

  const clearRowError = (path: string): void => {
    setRowErrors((previous) => {
      if (!previous.has(path)) return previous
      const next = new Map(previous)
      next.delete(path)
      return next
    })
  }

  const markBusy = (path: string, busy: boolean): void => {
    setBusyPaths((previous) => {
      const next = new Set(previous)
      if (busy) next.add(path)
      else next.delete(path)
      return next
    })
  }

  const openSession = (rowPath: string, sessionId: string): void => {
    setNote(null)
    clearRowError(rowPath)
    void (async () => {
      try {
        await channel.invoke('openSession', [sessionId])
        await channel.invoke('refreshSessions', []).catch(() => undefined)
        // 宿主对归档 / 不可用的路径只发 notice 不抛错：必须以快照真的切到这条会话为准，
        // 没打开成功就不关设置页（F-35）。
        const opened = await waitForSessionOpen(channel, sessionId, OPEN_SESSION_ACK_TIMEOUT_MS)
        if (!opened) {
          if (mounted.current) {
            setRowError(
              rowPath,
              t('settings.worktrees.openSessionFailed', {
                message: t('settings.worktrees.openSessionNotSwitched'),
              }),
            )
          }
          return
        }
        if (!mounted.current) return
        setShellPage(null)
        onClose?.()
      } catch (reason) {
        if (mounted.current) {
          setRowError(rowPath, t('settings.worktrees.openSessionFailed', { message: humanErrorText(reason).text }))
        }
      }
    })()
  }

  const openFolder = (row: ManagedWorktreeView): void => {
    setNote(null)
    clearRowError(row.path)
    const native = getHostNative()
    if (!native.available) {
      setRowError(row.path, t('settings.worktrees.openFolderNeedsDesktop'))
      return
    }
    void native
      .invoke<string>('openPath', [row.path])
      .then((problem) => {
        if (typeof problem === 'string' && problem !== '') {
          throw new Error(problem)
        }
      })
      .catch((reason: unknown) => {
        if (mounted.current) {
          setRowError(row.path, t('settings.worktrees.openFailed', { message: humanErrorText(reason).text }))
        }
      })
  }

  const copyPath = (row: ManagedWorktreeView): void => {
    setNote(null)
    clearRowError(row.path)
    const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard
    if (clipboard === undefined) {
      setRowError(row.path, t('settings.worktrees.copyFailed', { message: text(new Error('clipboard unavailable')) }))
      return
    }
    void clipboard.writeText(row.path).then(
      () => {
        if (mounted.current) setNote({ tone: 'ok', text: t('settings.worktrees.pathCopied') })
      },
      (reason: unknown) => {
        if (mounted.current) {
          setRowError(row.path, t('settings.worktrees.copyFailed', { message: humanErrorText(reason).text }))
        }
      },
    )
  }

  /** 目录缺失：直接清失效登记（与 ZCode 的「移除记录」同形，不弹确认）。 */
  const pruneRow = (row: ManagedWorktreeView): void => {
    setNote(null)
    clearRowError(row.path)
    markBusy(row.path, true)
    void channel
      .invoke('removeWorktree', [{ path: row.path, repo: row.repo }], { timeoutMs: WORKTREE_REMOVE_TIMEOUT_MS })
      .then(() => {
        if (!mounted.current) return
        setNote({ tone: 'ok', text: t('settings.worktrees.pruneDone') })
        reload(false)
      })
      .catch((reason: unknown) => {
        if (mounted.current) {
          setRowError(
            row.path,
            t('settings.worktrees.pruneFailed', { message: humanErrorText(reason).text }),
          )
        }
      })
      .finally(() => {
        if (mounted.current) markBusy(row.path, false)
      })
  }

  const removeRow = (row: ManagedWorktreeView): void => {
    const detail = [
      t('settings.worktrees.removeDetail', { path: row.path }),
      row.sourceMissing
        ? t('settings.worktrees.removeSourceMissingDetail')
        : row.dirty === null
          ? t('settings.worktrees.removeDirtyUnknownDetail')
          : row.dirty
            ? t('settings.worktrees.removeDirtyDetail')
            : '',
      row.sessions.length > 0 ? t('settings.worktrees.removeSessionsDetail') : '',
      t('settings.worktrees.removeTerminalsDetail'),
    ]
      .filter((line) => line !== '')
      .join('\n')
    setNote(null)
    void confirmAction({
      title: t('settings.worktrees.removeTitle', { name: row.name }),
      detail,
      confirmLabel: t('settings.worktrees.remove'),
      danger: true,
    }).then((confirmed) => {
      if (!confirmed || !mounted.current) return
      clearRowError(row.path)
      markBusy(row.path, true)
      // 确认框里确实写了会丢弃改动（有改动，或读不到改动的强制确认）才带 force；
      // 源仓库已不存在时后端按 sourceMissing 规则放行，不需要 force。
      const force = row.dirty === true || (row.dirty === null && !row.sourceMissing)
      void channel
        .invoke(
          'removeWorktree',
          [
            {
              path: row.path,
              repo: row.repo,
              ...(force ? { force: true } : {}),
            },
          ],
          { timeoutMs: WORKTREE_REMOVE_TIMEOUT_MS },
        )
        .then(() => {
          if (!mounted.current) return
          setNote({ tone: 'ok', text: t('settings.worktrees.removeDone') })
          reload(false)
        })
        .catch((reason: unknown) => {
          if (mounted.current) {
            setRowError(row.path, t('settings.worktrees.removeFailed', { message: humanErrorText(reason).text }))
          }
        })
        .finally(() => {
          if (mounted.current) markBusy(row.path, false)
        })
    })
  }

  const refresh = (): void => {
    setNote(null)
    reload(true)
  }

  const pendingCreations = creations.filter(
    (record) => record.worktreePath === null || !(entries ?? []).some((row) => row.path === record.worktreePath),
  )

  return (
    <div className="settings-fields worktrees-page">
      {loadError === '' ? null : (
        <div className="settings-note error">
          <span>{t('settings.worktrees.loadFailed', { message: loadError })}</span>
          <button
            type="button"
            className="text-btn"
            onClick={() => {
              reload(true)
            }}
          >
            {t('settings.worktrees.retry')}
          </button>
        </div>
      )}
      {note === null ? null : <div className={`settings-note${note.tone === 'error' ? ' error' : ''}`}>{note.text}</div>}

      {pendingCreations.length > 0 ? (
        <div className="worktrees-creating">
          <div className="worktrees-creating-head">{t('settings.worktrees.creatingSection')}</div>
          {pendingCreations.map((record) => (
            <div className="worktrees-creating-row" key={record.id}>
              <span className="name">{record.worktreePath ?? record.repo}</span>
              <span className="output">{lastOutputLine(record.output) || t('settings.worktrees.creating')}</span>
            </div>
          ))}
        </div>
      ) : null}

      {entries === null ? (
        loadError === '' ? (
          <div className="settings-empty">{t('settings.worktrees.loading')}</div>
        ) : null
      ) : (
        <>
          <div className="worktrees-toolbar">
            {groups.length > 0 ? (
              <Select
                className="setting-select worktrees-filter"
                value={repoFilter}
                options={filterOptions}
                onPick={(value) => {
                  setRepoFilter(value)
                }}
                ariaLabel={t('settings.worktrees.filterAria')}
              />
            ) : null}
            <span className="worktrees-summary" data-tip={t('settings.worktrees.sizeTip')}>
              {formatSummary(visibleRows.length, totalBytes)}
            </span>
            <button
              type="button"
              className="btn-ghost"
              data-tip={t('settings.worktrees.reloadTip')}
              disabled={loading}
              onClick={refresh}
            >
              <IconRefresh size={14} /> {t('settings.worktrees.refresh')}
            </button>
          </div>

          {entries.length === 0 ? (
            <div className="empty-card compact">
              <span className="empty-card-icon">
                <IconBranch size={18} />
              </span>
              <div className="empty-card-title">{t('settings.worktrees.emptyTitle')}</div>
              <p className="empty-card-desc">{t('settings.worktrees.emptyDesc')}</p>
            </div>
          ) : visibleGroups.length === 0 ? (
            <div className="empty-card compact">
              <span className="empty-card-icon">
                <IconBranch size={18} />
              </span>
              <div className="empty-card-title">{t('settings.worktrees.emptyFiltered')}</div>
            </div>
          ) : (
            visibleGroups.map((group) => {
              const groupBytes = sumUsage(group.rows, usage, creatingPaths)
              return (
                <section className="worktrees-group" key={group.repo} data-repo={group.repo}>
                  <div className="worktrees-group-head">
                    <IconBranch size={14} />
                    <span className="name" data-tip={group.repo}>
                      {group.name}
                    </span>
                    <span className="count">{formatSummary(group.rows.length, groupBytes)}</span>
                  </div>
                  {group.rows.map((row) => {
                    const measured = usage.get(row.path)
                    const measuredAt = measured ?? null
                    const creating = creatingPaths.has(row.path)
                    const busy = busyPaths.has(row.path)
                    const sizeText =
                      row.missing || creating
                        ? null
                        : !usage.has(row.path)
                          ? t('settings.worktrees.measuring')
                          : measuredAt === null
                            ? null
                            : formatBytes(measuredAt.bytes)
                    const rowError = rowErrors.get(row.path)
                    const activeSessions = row.activeSessionCount ?? row.sessions.length
                    const deleteBlocked = row.sourceMissing && activeSessions > 0
                    const deleteTip = deleteBlocked
                      ? t('settings.worktrees.deleteBlockedSessions')
                      : t('settings.worktrees.remove')
                    return (
                      <Fragment key={row.path}>
                        <div className="worktrees-row" data-path={row.path}>
                          <div className="worktrees-row-main">
                            <div className="worktrees-row-title">
                              <span className="title" data-tip={row.path}>
                                {titleOf(row)}
                              </span>
                              {row.sessions.length === 0 ? (
                                <span className="worktrees-tag">{t('settings.worktrees.statusNoSessions')}</span>
                              ) : null}
                              {row.dirty === true ? (
                                <span className="worktrees-tag warn">{t('settings.worktrees.statusDirty')}</span>
                              ) : null}
                              {row.dirty === null && !row.missing && !row.sourceMissing ? (
                                <span className="worktrees-tag warn">{t('settings.worktrees.statusDirtyUnknown')}</span>
                              ) : null}
                              {row.missing ? (
                                <span className="worktrees-tag">{t('settings.worktrees.statusMissing')}</span>
                              ) : null}
                              {row.sourceMissing ? (
                                <span className="worktrees-tag warn">
                                  {t('settings.worktrees.statusSourceMissing')}
                                </span>
                              ) : null}
                              {creating ? (
                                <span className="worktrees-tag">{t('settings.worktrees.statusCreating')}</span>
                              ) : null}
                              {sizeText === null ? null : (
                                <span className="worktrees-row-size" data-tip={t('settings.worktrees.sizeTip')}>
                                  {sizeText}
                                </span>
                              )}
                            </div>
                            <div className="worktrees-row-branch">
                              <IconBranch size={12} />
                              <span className="ref">{branchLabelOf(row)}</span>
                              {row.commitSubject !== '' ? (
                                <>
                                  <span className="sep" aria-hidden="true">
                                    ·
                                  </span>
                                  <span className="subject">{row.commitSubject}</span>
                                </>
                              ) : null}
                            </div>
                            {row.createdAt === null && measuredAt?.modifiedAt === null ? null : (
                              <div className="worktrees-row-meta">
                                {row.createdAt === null ? null : (
                                  <span data-tip={new Date(row.createdAt).toLocaleString()}>
                                    {t('settings.worktrees.created', { time: ago(row.createdAt) })}
                                  </span>
                                )}
                                {measuredAt?.modifiedAt !== null && measuredAt?.modifiedAt !== undefined ? (
                                  <span data-tip={new Date(measuredAt.modifiedAt).toLocaleString()}>
                                    {t('settings.worktrees.modified', { time: ago(measuredAt.modifiedAt) })}
                                  </span>
                                ) : null}
                              </div>
                            )}
                          </div>
                          <div className="worktrees-row-actions">
                            <OpenSessionsControl
                              items={sessionItemsOf(row)}
                              onOpen={(sessionId) => {
                                openSession(row.path, sessionId)
                              }}
                            />
                            {row.missing && !row.sourceMissing ? (
                              <button
                                type="button"
                                className="text-btn"
                                disabled={busy || creating}
                                onClick={() => {
                                  pruneRow(row)
                                }}
                              >
                                {busy ? t('settings.worktrees.pruning') : t('settings.worktrees.prune')}
                              </button>
                            ) : null}
                            {creating || (row.missing && !row.sourceMissing) ? null : (
                              <button
                                type="button"
                                className="text-btn danger worktrees-icon-btn"
                                data-tip={deleteTip}
                                aria-label={t('settings.worktrees.remove')}
                                disabled={busy || deleteBlocked}
                                onClick={() => {
                                  removeRow(row)
                                }}
                              >
                                <IconTrash size={13} />
                              </button>
                            )}
                            <MoreActionsMenu
                              canReveal={nativeAvailable && !row.missing}
                              onReveal={() => {
                                openFolder(row)
                              }}
                              onCopyPath={() => {
                                copyPath(row)
                              }}
                            />
                          </div>
                        </div>
                        {rowError === undefined ? null : <div className="worktrees-row-error">{rowError}</div>}
                      </Fragment>
                    )
                  })}
                </section>
              )
            })
          )}
        </>
      )}
    </div>
  )
}
