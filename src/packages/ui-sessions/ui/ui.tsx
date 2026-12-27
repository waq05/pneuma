/**
 * 内置插件：左侧栏的会话列表（对照旧桌面界面 `Sidebar.tsx` 的会话区）。
 *
 * 为什么整块自己画、而不是只画「若干行」：旧界面里这一栏的滚动容器（`.sidebar-scroll`）
 * 与「新会话」按钮都在会话列表这个组件里，壳只提供 `.sidebar` 这个外壳。壳把槽条目
 * 渲染成 `display:contents`，所以这里的根节点会成为 `.sidebar` 的直接子节点，
 * 与旧界面的层级一致——外层 flex 列布局因此不用改一行 CSS 就能对上。
 *
 * 数据来自宿主快照（`sessions` + `sessionStates` + `status.sessionPath`——**含归档会话**，
 * 归档显隐走「视图选项 → 筛选会话」三档，与旧界面同一形态），动作经界面通道调宿主方法。
 * 分组/树/搜索的纯数据整形在 `grouping.ts`（桌面端 sidebar-groups.ts 的移植）。
 *
 * 交互对齐旧界面的部分：搜索框、视图选项菜单（分组/排序/筛选三组单选，写回
 * `setUiPrefs`）、工作区分组行（展开态持久化 `sessionExpansion`）、每组默认 5 条
 * 「展开剩余」、会话行右键菜单（置顶/重命名/分叉/复制 ID/停止/归档/恢复）、
 * 双击标题改名、行级快捷键（Ctrl+Alt+R / Ctrl+Alt+F / Ctrl+Shift+A）、
 * **手动排序拖拽**（工作区行拖动排序写 `workspaceOrder`；manual 档会话行在
 * 同一置顶块内互拖写 `sessionOrder`；指示线与「放到最后」落点同款）、
 * 底部今日用量行（目录行 2026-10-15 下岗：选别的目录开会话由组头 ➕「添加工作区」承担）。
 *
 * @module dsc-ui-shell/plugins/sessions
 */
import { useEffect, useMemo, useRef, useState, type CSSProperties, type DragEvent, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react'
import {
  IconActivity,
  IconArchive,
  IconBolt,
  IconArchiveOff,
  IconBranch,
  IconCalendar,
  IconCheck,
  IconChevronDown,
  IconClock,
  IconClose,
  IconCoins,
  IconCopy,
  IconEdit,
  IconFolder,
  IconFolderColor,
  IconFolderOpen,
  IconFolderOpenColor,
  IconCode,
  IconTerminal,
  IconGear,
  IconFlatList,
  IconLayers,
  IconMore,
  IconNewChat,
  IconPin,
  IconPuzzle,
  IconPlus,
  IconQueue,
  IconRefresh,
  IconSearch,
  IconSort,
  IconStop,
  IconSwap,
  IconTrash,
  IconTriangleRightFill,
  IconTree,
} from '@dsc/ui'
import {
  ACTIONS_SERVICE,
  SIDEBAR_USER_ACTION_SLOT,
  confirmAction,
  createT,
  defineUiPlugin,
  getHostNative,
  openTrace,
  setShellPage,
  toastErr,
  toastOk,
  toastOkAction,
  useHostChannel,
  useHostSelector,
  useService,
  useShellPage,
  type ActionsHandle,
  type HostSnapshot,
  type ManagedWorktreeView,
  type SessionRunState,
  type SessionSummary,
  type SlotComponentProps,
  useTodayUsage,
} from '@dsc/ui'
import { formatCostCny, formatTokens, humanErrorLine, readCwd, readSessions } from '@dsc/ui-primitives'
import { buildWorkGroups, displayName, lastSegment, moveToEnd, moveWithin, orderedSessions, turnKey, type ArchivedFilter, type GroupKey, type SortKey } from './grouping'
// 本包自己的中英对照：`locale/ui.zh.json` 是语义真源（中文原文），`ui.en.json` 是译本。
// 构建时 JSON 直接内联进 `client.js`，运行期不需要宿主下发文件。
import zh from '../locale/ui.zh.json'
import en from '../locale/ui.en.json'

/** 本包的取词器：语言由启动图的 `host.language` 决定（见 `@dsc/ui` 的 `createT`）。 */
const t = createT({ zh, en })

/** 空的会话列表常量：没拿到快照时共用一份，省得每帧新建数组。 */
/** 每组默认露几条（旧界面同款），「展开剩余」按这个数加量。 */
const PREVIEW_COUNT = 5

/**
 * 工作树重操作的客户端超时（F-29）：后端 `git worktree add` 预算 10 分钟、remove 5 分钟，
 * 默认 30 秒会先判失败而后端仍在执行（界面再点一次会重复建树 / 删树）。
 */
const WORKTREE_FORK_TIMEOUT_MS = 15 * 60_000
const WORKTREE_LIST_TIMEOUT_MS = 120_000
const WORKTREE_REMOVE_TIMEOUT_MS = 6 * 60_000

export default defineUiPlugin({
  name: t('plugin.name'),
  apply(ui) {
    // 顶栏的工作区打开组（旧界面同款：主钮开资源管理器，下拉里还有终端 / VS Code / 复制路径）。
    ui.slots.register('shell.header', { id: 'sessions.workspace-open', order: 10 }, WorkspaceOpenGroup)
    // order 1：这一栏的主体，别的贡献排在它下面。
    // 底部用户条右侧的动作槽开成子槽：实时看屏 / Super Agent 这些常驻快捷入口由各自插件登记。
    ui.slots.register(
      'shell.sidebar',
      {
        id: 'sessions.list',
        order: 1,
        children: { [SIDEBAR_USER_ACTION_SLOT]: 'list' },
      },
      SessionList,
    )
  },
})

/**
 * 相对时间，文案照旧版 `sidebar-groups.ts:50-57`：刚刚 / N分钟 / N小时 / N天。
 *
 * 与旧版一致地**不做月以上换算**：旧界面这里就没有「N 个月前」，多出来的分支会
 * 让同一份列表在两个界面里显示不同文案。
 */
function relativeTime(at: number): string {
  const delta = Date.now() - at
  if (!Number.isFinite(delta) || delta < 0) return ''
  const minutes = Math.floor(delta / 60_000)
  if (minutes < 1) return t('time.justNow')
  if (minutes < 60) return t('time.minutes', { n: minutes })
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return t('time.hours', { n: hours })
  return t('time.days', { n: Math.floor(hours / 24) })
}

/** 运行状态 → `.session-dot` 上的 class（旧版也是 class，不是 data 属性）。 */
const DOT_CLASS: Readonly<Record<SessionRunState, string>> = {
  working: 'working',
  'awaiting-approval': 'awaiting-approval',
  'just-finished': 'just-finished',
  error: 'error',
}

/** 运行状态 → 悬浮说明（旧界面同一套说法）。 */
const DOT_LABEL: Readonly<Record<SessionRunState, string>> = {
  working: t('dot.working'),
  'awaiting-approval': t('dot.awaiting'),
  'just-finished': t('dot.finished'),
  error: t('dot.error'),
}

/**
 * 会话行「在跑」的转圈（照 dsh 的 StateDot：14px、轨道 25% 透明、弧 1.5s 伸缩）。
 *
 * 为什么不用会呼吸的圆点：四个状态若都是圆点，就只剩颜色一个通道——暗背景和色弱
 * 下「在跑 / 等审批 / 完成」长得一样，这正是报障说的「区分度不高」。转圈是形状差异，
 * 不靠颜色也认得出「这个会话还在动」。参数与任务行的 `.sp-lamp` 同源（dsh 的
 * spinner：r 9.5 / 描边 2 / 弧长 12→24）。
 */
function SessionSpoke(): ReactNode {
  return (
    <svg className="session-spoke" viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
      <circle className="session-spoke-track" cx="12" cy="12" r="9.5" />
      <circle className="session-spoke-arc" cx="12" cy="12" r="9.5" />
    </svg>
  )
}

/** 侧栏本地的界面偏好副本（读写都走宿主 `getUiPrefs` / `setUiPrefs`）。 */
interface SidebarPrefs {
  group: GroupKey
  sort: SortKey
  archived: ArchivedFilter
  aliases: Record<string, string>
  /** 各工作区分组的展开状态（cwd → 展开？），与旧界面同键持久化。 */
  expansion: Record<string, boolean>
  /** 手动拖出来的工作区顺序（workspaceOrder）与组内会话顺序（sessionOrder）。 */
  order: string[]
  sessionOrder: Record<string, string[]>
}

const DEFAULT_PREFS: SidebarPrefs = {
  group: 'workspace',
  sort: 'manual',
  archived: 'hide',
  aliases: {},
  expansion: {},
  order: [],
  sessionOrder: {},
}

/**
 * 主区某个整页现在还有没有人报名（= 启动图里还有没有那条界面插件）。
 *
 * 为什么用启动图帧而不是另记一套开关：停用 ui-plugins 之后，侧栏那颗「插件」钮点进去
 * 只剩一片空白主区——那是死钮。判据与插件中心那份开关是**同一份事实**（宿主推来的
 * 启动图帧），不必再存一份会过期的布尔值。
 */
function usePageEntryAvailable(entryId: string): boolean {
  const channel = useHostChannel()
  /**
   * 存的是**启动图帧**，不是「这一页在不在」那个布尔。
   *
   * 为什么不能存布尔：布尔是拿**当时的** entryId 算出来的。切页那一帧 entryId 刚从
   * `''` 换成 `'skills'`，而 state 里还是上一个 entryId 的答案（`''` 谁都匹配不上，
   * 恒为 false），下面的守卫就会把它当成「这页的插件被停用了」当场踢回对话页——
   * 结果是点技能/插件永远不换页（2026-11-17 修 BUG-0002）。存帧之后，
   * 「在不在」每次渲染现算，同一帧里 entryId 和答案不会错位。
   */
  const [frame, setFrame] = useState(() => channel.getPluginsFrame())
  useEffect(() => {
    setFrame(channel.getPluginsFrame())
    return channel.onPlugins((next) => {
      setFrame(next)
    })
    // 只认通道：frame 由它推。
  }, [channel])
  // 还没收到第一帧：先当作「在」，免得首帧之前那颗钮闪一下消失。
  if (frame === null) return true
  return frame.graph.entries.some((entry) => entry.id === entryId)
}

function SessionList({
  renderSlot,
}: Partial<SlotComponentProps<Record<never, never>, typeof SIDEBAR_USER_ACTION_SLOT>> = {}): ReactNode {
  const channel = useHostChannel()
  const sessions = useHostSelector(readSessions)
  const states = useHostSelector(readStates)
  const currentPath = useHostSelector(readCurrentPath)
  /**
   * 点了、但宿主的快照还没换过来的那条会话（乐观高亮，2026-11-03）。
   *
   * 为什么要这一层：切会话的耗时里，宿主读盘重放 + 推一帧快照加起来是 30–150ms
   * （大会话最贵）。这段里侧栏如果只认快照里的 `status.sessionPath`，用户点完会看到
   * 「什么都没动」——明明点了，行没亮，过一会儿才整块换掉。这里把那一下的反应提前到
   * 点击当帧：行立刻亮，正文随后落地（内容仍是快照的，不抢在宿主前面猜）。
   *
   * 什么时候清：快照里的当前会话真的变成这一条时；宿主那边失败（读不出来 / 会话被删）
   * 则由下面那个超时兜底清掉，不让一行永远亮着骗人。
   */
  const [pendingOpen, setPendingOpen] = useState<string | null>(null)
  /** 侧栏这一帧该把哪一行画成「当前」：以乐观值为先，它一落地就回落到宿主真值。 */
  const shownPath = pendingOpen ?? currentPath
  const loading = useHostSelector(readLoading)
  const cwd = useHostSelector(readCwd)
  /** 主区是不是顶在插件页上（侧栏「插件」入口的点亮态与再点回退）。 */
  const page = useShellPage()
  /** 「插件」整页还有人报名没有：停用 ui-plugins 之后这颗钮不能再留着（点进去是空白主区）。 */
  const pluginPage = usePageEntryAvailable('plugins')
  /**
   * 当前整页还有人报名没有——对**任意**整页生效，不只 plugins。
   *
   * 为什么不能只给 plugins 写特判：每个界面包（skills、superagent……）都可能被单独停用，
   * 停用之后主区留在一片空白上，只有点一条会话才回得来。判据是同一份启动图帧，
   * 这里只是把「哪一页」从常量换成当前页。
   */
  const pageEntry = usePageEntryAvailable(page ?? '')
  useEffect(() => {
    // 正停在这一页上时它的界面包被停用：退回对话页，别把用户留在空白主区里。
    if (page !== null && !pageEntry) setShellPage(null)
  }, [pageEntry, page])
  const [fault, setFault] = useState<string | null>(null)
  /** 正在挑"从哪条消息分叉"（null = 没在挑）。 */
  const [forking, setForking] = useState<{ id: string; messages: string[] } | null>(null)
  /** 这次分叉是否落到一条新工作树里（勾上时连带把源目录未提交的改动带过去）。 */
  const [forkWorktree, setForkWorktree] = useState(false)
  /**
   * 工作树管理弹窗：`rows === null` 表示还在读，`busy` 是正在删的那条路径。
   *
   * 为什么要一个独立弹窗而不是塞进右键菜单：删一棵树要看得到「它有没有未提交改动、
   * 里面有几条会话」才敢点，菜单里一行字给不了这些。读的是宿主现算的清单
   * （`listWorktrees`），不是快照——树会在 numa 之外被人改动，读一次算一次更靠得住。
   */
  const [worktrees, setWorktrees] = useState<{ repo: string; rows: ManagedWorktreeView[] | null; busy: string | null } | null>(null)
  /**
   * 工作树清单请求序号（F-32）：旧请求的迟到回包 / 报错一律丢弃，不能覆盖或关掉新弹窗。
   * 关闭弹窗也递增，避免关掉后回来的失败再弹一条 Toast。
   */
  const worktreeRequestSeq = useRef(0)
  const closeWorktrees = (): void => {
    worktreeRequestSeq.current += 1
    setWorktrees(null)
  }
  /** 界面偏好（分组/排序/筛选/别名/展开态）：mount 时读宿主，选项改动写回。 */
  const [prefs, setPrefs] = useState<SidebarPrefs>(DEFAULT_PREFS)
  /** 搜索框：开关 + 关键词。 */
  const [searching, setSearching] = useState(false)
  const [query, setQuery] = useState('')
  /** 视图选项菜单的视口定位（null = 收起）。 */
  const [viewMenu, setViewMenu] = useState<{ top: number; right: number } | null>(null)
  /** 行级菜单（会话右键 / 工作区 ···）：fixed 定位贴指针或按钮。 */
  const [menu, setMenu] = useState<{ kind: 'session' | 'group'; id: string; x: number; y: number } | null>(null)
  /** 每组露几条（cwd → 条数预算）；搜索时全量放开。 */
  const [limits, setLimits] = useState<Record<string, number>>({})
  /** 「切过去还没发消息」的工作区（原生桥才给得出；浏览器里没有就空着）。 */
  const [recentCwds, setRecentCwds] = useState<string[]>([])
  /** 正在改显示名的工作区（null = 没在改）。 */
  const [groupRenaming, setGroupRenaming] = useState<{ cwd: string; value: string } | null>(null)
  /** 正在改名的会话 id（右键菜单 / Ctrl+Alt+R 请求行内改名时置上）。 */
  const [renaming, setRenaming] = useState<string | null>(null)
  /** 工作区行拖拽（旧界面 dragCwd / dropAt 同款）：源 cwd 与落点（哪一组、上半还是下半）。 */
  const [dragCwd, setDragCwd] = useState<string | null>(null)
  const [dropAt, setDropAt] = useState<{ cwd: string; after: boolean } | null>(null)
  /** 会话行拖拽（manual 档、同一组、同一置顶块内互拖）。 */
  const [sessDrag, setSessDrag] = useState<{
    cwd: string
    id: string
    pinned: boolean
    over: { id: string; half: 'before' | 'after' } | null
  } | null>(null)
  /** 刚拖完的那一下会带一次 click：短暂压住组行的展开/收起（旧界面 justDragged 同款）。 */
  const justDragged = useRef(false)

  useEffect(() => {
    void channel.invoke('refreshSessions').catch((reason: unknown) => {
      setFault(reason instanceof Error ? reason.message : String(reason))
    })
    void channel
      .invoke<Record<string, unknown>>('getUiPrefs', [])
      .then((value) => {
        setPrefs({
          group: readEnum(value['sessionGroup'], ['workspace', 'tree', 'flat'] as const, 'workspace'),
          // 缺省档对齐宿主与旧界面：`manual`（宿主 prefs 的出厂值就是它）。
          sort: readEnum(value['sessionSort'], ['manual', 'recent', 'created'] as const, 'manual'),
          archived: readEnum(value['archivedFilter'], ['hide', 'show', 'only'] as const, 'hide'),
          aliases: readStringRecord(value['workspaceAliases']),
          expansion: readRecord(value['sessionExpansion']),
          order: readStringList(value['workspaceOrder']),
          sessionOrder: readStringListRecord(value['sessionOrder']),
        })
      })
      .catch(() => undefined)
    // 最近工作区：只有桌面原生桥认识它；浏览器里没有，列表里就不出现空工作区。
    const native = getHostNative()
    if (native.available) {
      void native
        .invoke<string[]>('recentCwds')
        .then((list) => {
          setRecentCwds(Array.isArray(list) ? list : [])
        })
        .catch(() => undefined)
    }
  }, [channel])

  /**
   * 跑一个会话库操作（旧界面 `Sidebar.tsx` 的 run 同款）：SettingsMutation 形状的回执
   * 按 ok / notice / error 报 Toast，成功后再刷新一次列表；非 mutation 形状的调用
   * （openSession / refreshSessions / interrupt 这些回 void）原样过，各自的调用点管回执。
   *
   * 为什么必须认回执：宿主的方法失败时返回 `{ok:false, error}` 而不是抛——只看「没抛」
   * 就把失败当成功，界面会静静地什么都不发生（重命名没改、归档没动，用户只会以为卡了）。
   */
  const run = async (method: string, args: unknown[], then?: () => void): Promise<void> => {
    setFault(null)
    try {
      const result = await channel.invoke<unknown>(method, args)
      if (result !== null && typeof result === 'object' && typeof (result as { ok?: unknown }).ok === 'boolean') {
        const reply = result as { ok: boolean; error?: unknown; notice?: unknown }
        if (!reply.ok) {
          toastErr(t('toast.opFailed', { message: typeof reply.error === 'string' ? reply.error : t('toast.noReason') }))
          return
        }
        toastOk(typeof reply.notice === 'string' && reply.notice !== '' ? reply.notice : t('toast.done'))
        await channel.invoke('refreshSessions', [])
        then?.()
      }
    } catch (reason) {
      setFault(reason instanceof Error ? reason.message : String(reason))
    }
  }

  /** 改一条界面偏好：先落本地（界面立刻变），写回宿主；失败把本地改回去。 */
  const patchPrefs = (patch: Partial<SidebarPrefs>): void => {
    setPrefs((current) => ({ ...current, ...patch }))
    void (async () => {
      try {
        const body: Record<string, unknown> = {}
        if (patch.group !== undefined) body['sessionGroup'] = patch.group
        if (patch.sort !== undefined) body['sessionSort'] = patch.sort
        if (patch.archived !== undefined) body['archivedFilter'] = patch.archived
        if (patch.aliases !== undefined) body['workspaceAliases'] = patch.aliases
        if (patch.expansion !== undefined) body['sessionExpansion'] = patch.expansion
        if (patch.order !== undefined) body['workspaceOrder'] = patch.order
        if (patch.sessionOrder !== undefined) body['sessionOrder'] = patch.sessionOrder
        await channel.invoke('setUiPrefs', [body])
      } catch (reason) {
        setPrefs((current) => ({ ...current, ...patchOfUndo(patch) }))
        toastErr(t('toast.prefsFailed', { message: reason instanceof Error ? reason.message : String(reason) }))
      }
    })()
  }

  /**
   * 打开一条会话；不给 id = 新建（宿主协议里 `openSession(undefined)` 就是这个意思）。
   *
   * 重扫列表**只在确实可能变了的时候**做（2026-12-02 报障「切会话有延迟」，多会话时更明显）：
   * 新建会话要等它落盘才会出现在列表里，所以那一次必须扫；切到一条**已经在缓存里**的会话，
   * 列表内容一个字节都不会变（「当前是哪条」来自快照的 status，不是这份列表），可一次
   * `refreshSessions` 却要把整个会话库走一遍——实测 128 条会话热 46ms / 冷 229ms，正在写
   * 的那几条还要整份读盘。这段开销正好落在「点下去」到「正文换过来」之间，是纯粹白花。
   *
   * 开任何会话同时也回对话页（旧界面 `openSession` 里 `setView('chat')` 同款）：
   * 在技能/插件整页上点会话不该把页留在原地。
   */
  const open = (id?: string): void => {
    setShellPage(null)
    // 点了就亮：高亮不等宿主那一帧（见上面 `pendingOpen` 的说明）。
    // 新建会话（id 缺省）时反过来——先撤掉上一轮还没落地的乐观高亮，否则侧栏会继续把
    // 刚才点的那条旧会话画成当前，真正新开的那一行反倒不亮（2026-11-03 审查抓到）。
    setPendingOpen(id ?? null)
    // 点「新会话」要给得出看得见的一行：它落在当前会话的工作区里，而那个组被用户收起过的话
    // 新会话那一行正好被挡住——等于又变成「点了没反应」。与组行那颗 ＋ 同一条口径：
    // 只在这一拍把该展开的组撑开，用户之后自己收起来照样尊重。
    if (id === undefined && cwd !== null && cwd !== '' && prefs.expansion[cwd] === false) {
      patchPrefs({ expansion: { ...prefs.expansion, [cwd]: true } })
    }
    const known = id !== undefined && sessions.some((session) => session.id === id)
    void (async () => {
      await run('openSession', id === undefined ? [] : [id])
      if (!known) await run('refreshSessions', [])
    })()
  }

  /**
   * 右键菜单的「查看轨迹」：先切正文区到轨迹页，再打开那条会话。
   *
   * 为什么视图先切：`openSession` 是异步的，而轨迹页读的是快照——视图切过去不会画错
   * （快照一刷新就换成新会话的轨迹），先切省一次「等会话开完才动」的迟滞。会话本来就是
   * 当前这条时，这一下等于「就地切到轨迹」。
   */
  const showTrace = (id: string): void => {
    openTrace()
    open(id)
  }

  /**
   * 在指定工作区里新建会话（工作区行那颗「新建会话」钮，旧界面 newSessionIn 同款）。
   *
   * 目录是**会话自己的数据**（宿主把它写进 jsonl 的 meta 行），所以这就是一次普通的
   * 「在那个目录开一条新会话」：不切宿主的工作目录、不重启宿主、不重载页面。
   * （旧做法走 `switchCwd` → 宿主重启 → 整页 loadURL：整个界面会闪一下。那条路留给
   * 「切换工作区」本身，新建会话不再用它。）
   */
  const newSessionIn = (target: string): void => {
    // 目标组收着的话先展开：新会话在列表里是一个空行，不展开等于没有可见回执
    // （与参考实现同款：点完那颗钮，那一组自己展到脸上）。
    if (prefs.expansion[target] === false) {
      patchPrefs({ expansion: { ...prefs.expansion, [target]: true } })
    }
    const targetKey = pathKey(target)
    // 之前没出现在侧栏里的目录才算「新增工作区」：给已有工作区新建会话不该动组序。
    // 判据覆盖三种来源：会话（含归档）、空工作区占位清单、已保存的手动工作区顺序。
    const newWorkspace =
      !recentCwds.some((dir) => pathKey(dir) === targetKey) &&
      !prefs.order.some((dir) => pathKey(dir) === targetKey) &&
      !sessions.some((session) => pathKey(session.worktree?.repo ?? session.cwd) === targetKey)
    setShellPage(null)
    void (async () => {
      setFault(null)
      try {
        await channel.invoke('newSessionIn', [target])
        // 新加的工作区立刻排最上面：manual 档只认 workspaceOrder 的组在前，表外组一律
        // 排在表内之后——不把它前插进 order，空工作区会先落到底部，等建了会话才跳上去。
        // 放在宿主确认目录可用之后做，失败时不留下一条指向不存在目录的顺序。
        if (newWorkspace) {
          patchPrefs({ order: [target, ...prefs.order.filter((dir) => pathKey(dir) !== targetKey)] })
        }
        // 侧栏这份「最近工作区」要自己补一行（0.7.1 用户报障「能选目录，选完没显示」）：
        // 它只在挂载时读一次（见本组件上半部的 recentCwds），而空工作区（还没发过消息、
        // 磁盘上没有 jsonl）**只能**经由这份清单进列表（grouping 的 map.set(dir, [])）。
        // 少了这一步，点表头那颗 ＋ 选完目录，会话开出来了、侧栏却纹丝不动，
        // 要等重启或发出第一条消息才出现——看着就像「新建工作区失败」。
        setRecentCwds((list) => (list.includes(target) ? list : [target, ...list]))
        // 记一笔「最近工作区」：侧栏的空工作区占位与下次冷启动的落点都读它
        // （宿主管会话、桌面主进程管这份记忆，所以由界面显式报一声）。
        void getHostNative().invoke('rememberCwd', [target]).catch(() => undefined)
        await run('refreshSessions', [])
      } catch (reason) {
        toastErr(t('toast.newSessionFailed', { message: reason instanceof Error ? reason.message : String(reason) }))
      }
    })()
  }

  /** 改名（宿主写会话标题；名字为空 = 撤销改名，交回宿主自己的推断）。 */
  const rename = (id: string, name: string): void => {
    void run('renameSession', [id, name])
  }

  /**
   * 删除工作区（组菜单，旧界面 onDeleteWorkspace 同款）：先把目录从最近列表撤下
   * （空组立即消失，不用等归档回包），再归档该组全部会话。归档失败时组会随会话行
   * 重新出现（分组按会话 cwd 兜底），不会丢数据。
   */
  const deleteWorkspace = (target: string, sessionsOfGroup: readonly SessionSummary[]): void => {
    void (async () => {
      // 还没落盘的临时行不算数：它的路径上没有文件，交给归档只会让整批失败。
      const real = sessionsOfGroup.filter((session) => session.unsaved !== true)
      const count = real.length
      const detail =
        count > 0
          ? t('workspace.deleteDetail', { count })
          : t('workspace.deleteEmpty')
      const current = target === (cwd ?? '') ? t('workspace.deleteCurrent') : ''
      const ok = await confirmAction({
        title: t('workspace.deleteTitle', { name: displayName(target, prefs.aliases) }),
        detail: detail + current,
        confirmLabel: t('common.delete'),
      })
      if (!ok) return
      setRecentCwds((list) => list.filter((item) => item !== target))
      const native = getHostNative()
      if (native.available) {
        void native.invoke('removeRecentCwd', [target]).catch(() => undefined)
      }
      if (count === 0) {
        toastOk(t('toast.workspaceRemoved'))
        return
      }
      try {
        // 宿主回 `ok:false` 就是「这批一个都没归档」：只看「没抛异常」就弹成功，
        // 界面会报一个假喜——2026-12-02 报障的原样：组里含着正在看的会话时，宿主整批
        // 拒绝（当时的口径），界面照样弹「工作区已删除」，实际一条都没动。
        const reply = await channel.invoke<unknown>('archiveSessions', [real.map((session) => session.id)])
        if (reply !== null && typeof reply === 'object' && (reply as { ok?: unknown }).ok === false) {
          const reason = (reply as { error?: unknown }).error
          await run('refreshSessions', [])
          toastErr(t('toast.opFailed', { message: typeof reason === 'string' ? reason : t('toast.noReason') }))
          return
        }
        await run('refreshSessions', [])
        toastOk(t('toast.workspaceDeleted', { count }))
      } catch {
        toastErr(t('toast.archiveFailed'))
      }
    })()
  }

  /**
   * 读一次某个仓库下的受管工作树。
   *
   * 写回时核对请求序号与仓库名（F-32）：读是异步的，用户完全可能在回包之前关掉弹窗、
   * 又打开另一个（或同一个）仓库的；旧回包不能覆盖新列表，旧请求失败也不能把新弹窗关掉。
   */
  const loadWorktrees = (repo: string): Promise<void> => {
    const seq = ++worktreeRequestSeq.current
    return (async () => {
      try {
        const rows = await channel.invoke<ManagedWorktreeView[]>('listWorktrees', [{ repo }], {
          timeoutMs: WORKTREE_LIST_TIMEOUT_MS,
        })
        if (seq !== worktreeRequestSeq.current) return
        setWorktrees((current) => (current === null || current.repo !== repo ? current : { ...current, rows }))
      } catch (reason) {
        if (seq !== worktreeRequestSeq.current) return
        setWorktrees((current) => (current === null || current.repo !== repo ? current : null))
        toastErr(t('worktree.listFailed', { message: humanErrorLine(reason) }))
      }
    })()
  }

  const openWorktrees = (repo: string): void => {
    setWorktrees({ repo, rows: null, busy: null })
    void loadWorktrees(repo)
  }

  /**
   * 删一棵工作树。
   *
   * 脏树要 `force` 才放行，所以这里先问一次——但这个问题只是让用户知道自己在删什么，
   * 不是许可：宿主那边会独立再判一遍（有会话在跑就一律拒），界面说了不算。
   * 读不到改动（dirty=null）走强制确认（后端要 force 才放行，不留下死路）；归档会话
   * 不算占用，源仓库已删但还有未归档会话时按钮禁用（F-33/F-37）。
   */
  const removeWorktreeRow = (repo: string, row: ManagedWorktreeView): void => {
    void (async () => {
      const prune = row.missing && !row.sourceMissing
      const activeSessions = row.activeSessionCount ?? row.sessions.length
      if (row.sourceMissing && activeSessions > 0) return
      const detail = [
        prune
          ? t('worktree.removePruneDetail')
          : row.sourceMissing
            ? t('worktree.removeSourceDetail')
            : row.dirty === true
              ? t('worktree.removeDirtyDetail')
              : row.dirty === null
                ? t('worktree.removeDirtyUnknownDetail')
                : t('worktree.removeDetail', { path: row.path }),
        !prune && row.sessions.length > 0
          ? t('worktree.removeSessionsDetail', { count: row.sessions.length })
          : '',
        prune ? '' : t('worktree.removeTerminalsDetail'),
      ]
        .filter((line) => line !== '')
        .join('\n')
      const ok = await confirmAction({
        title: prune ? t('worktree.removePruneTitle', { name: row.name }) : t('worktree.removeTitle', { name: row.name }),
        detail,
        confirmLabel: prune ? t('worktree.removePrune') : t('common.delete'),
      })
      if (!ok) return
      setWorktrees((current) => (current === null || current.repo !== repo ? current : { ...current, busy: row.path }))
      try {
        const force = row.dirty === true || (row.dirty === null && !row.sourceMissing)
        await channel.invoke(
          'removeWorktree',
          [{ path: row.path, repo: row.repo, ...(force ? { force: true } : {}) }],
          { timeoutMs: WORKTREE_REMOVE_TIMEOUT_MS },
        )
        toastOk(t('worktree.removeDone'))
        // busy 覆盖到清单重读完，避免重读期间连点删除并发重读 / 乱序（F-32）。
        await loadWorktrees(repo)
      } catch (reason) {
        toastErr(t('worktree.removeFailed', { message: humanErrorLine(reason) }))
      } finally {
        setWorktrees((current) => (current === null || current.repo !== repo ? current : { ...current, busy: null }))
      }
    })()
  }

  /**
   * 弹窗开着时按 Esc 收起（点遮罩是另一条路）。
   *
   * 捕获阶段并 stopPropagation：设置页、菜单这些浮层也在听 keydown，一次 Esc 只该关
   * 最上面这一层，而不是连着往下关。
   */
  useEffect(() => {
    if (worktrees === null) return undefined
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      closeWorktrees()
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => document.removeEventListener('keydown', onKeyDown, true)
  }, [worktrees])

  /** 窄栏（壳画的 rail）上的「新会话」经事件请这里开：监听器常驻，读最新的 open。 */
  const newRef = useRef<(dir?: string) => void>(() => undefined)
  newRef.current = (dir) => {
    if (dir === undefined || dir === '') open()
    else newSessionIn(dir)
  }
  /** 窄栏（壳画的 rail）上的「新会话」与侧栏底部的「浏览其他目录」都经这条事件请这里开：
   *  监听器常驻，读最新的处理器。事件可以带 `detail.cwd`（在那个目录里开）。 */
  useEffect(() => {
    const onNew = (event: Event): void => {
      const dir = (event as CustomEvent<{ cwd?: unknown }>).detail?.cwd
      newRef.current(typeof dir === 'string' && dir !== '' ? dir : undefined)
    }
    window.addEventListener('shell.session.new', onNew)
    return () => window.removeEventListener('shell.session.new', onNew)
  }, [])

  // 命令面板的「新会话」由本插件登记（动作表见 @dsc/ui 的 UiAction）：这个能力归会话，
  // 面板只管展示。run 调上面那个 ref 里的处理器（与窄栏按钮同一个入口），ref 每次渲染
  // 都指向最新闭包，所以这条动作不必随渲染重新登记。
  const actions = useService<ActionsHandle>(ACTIONS_SERVICE)
  useEffect(() => {
    if (actions === undefined) return undefined
    return actions.register('sessions', [
      {
        id: 'session.new',
        label: t('session.new'),
        hint: t('action.newSessionHint'),
        group: t('action.group'),
        keywords: [t('action.keyword'), 'new', 'chat'],
        run: () => {
          newRef.current()
        },
      },
    ])
  }, [actions])

  /**
   * 分叉：先问宿主「这条会话里有哪些用户消息」，弹一个小选择列表，选哪条就从那里分叉。
   *
   * 为什么不直接分叉在最后一条：分叉的意思是"从某一句话重来"，选哪句是用户的事
   * （旧界面同样先列用户消息再点）。位置不足两条直接报错不开框（旧界面同一句文案）。
   */
  const startFork = (id: string): void => {
    void (async () => {
      setFault(null)
      try {
        const messages = await channel.invoke<string[]>('listUserMessages', [id])
        if (messages.length < 2) {
          toastErr(t('fork.tooFew'))
          return
        }
        setForkWorktree(false)
        setForking({ id, messages })
      } catch (reason) {
        setFault(reason instanceof Error ? reason.message : String(reason))
      }
    })()
  }

  /** 真的分叉：宿主复制到第 index 条用户消息之前，返回新会话路径；分完打开它（旧界面同款回执）。 */
  const doFork = (id: string, index: number): void => {
    const intoWorktree = forkWorktree
    setForking(null)
    setForkWorktree(false)
    void (async () => {
      setFault(null)
      try {
        const result = await channel.invoke<{ ok: boolean; path?: string; error?: string }>(
          'forkSession',
          intoWorktree ? [id, index, { worktree: { carryChanges: true } }] : [id, index],
          intoWorktree ? { timeoutMs: WORKTREE_FORK_TIMEOUT_MS } : undefined,
        )
        if (result.ok !== true) {
          setFault(result.error ?? t('fork.failed'))
          return
        }
        await run('openSession', result.path === undefined ? [] : [result.path])
        await run('refreshSessions', [])
        toastOk(t('fork.done', { n: index + 1 }))
      } catch (reason) {
        setFault(reason instanceof Error ? reason.message : String(reason))
      }
    })()
  }

  /**
   * 归档一条：**点了就归档**，不弹确认框，改在顶部给一条可撤销的提示。
   *
   * 为什么去掉确认框（2026-11-09 报障，对照 dsh 的归档）：归档本身是可逆的（消息一个字
   * 不删，归档区里能点回来），拿一个模态框去问「你确定吗」，换来的只是一次多余的点击；
   * 而真正需要的是「点错了怎么退」。所以照 dsh 的做法：立刻归档 → 顶部提示里挂
   * 「撤销」与「筛选已归档会话」两个入口，8 秒内都能退。
   *
   * 为什么直接调 channel.invoke 而不用 run()：run() 只报一句「已完成」，这里的回执要
   * 带动作按钮，且撤销要拿会话路径回灌 restoreSessions，得自己拼。
   */
  const archive = (id: string, title: string): void => {
    void (async () => {
      setFault(null)
      try {
        const reply = await channel.invoke<unknown>('archiveSessions', [[id]])
        if (reply !== null && typeof reply === 'object' && (reply as { ok?: unknown }).ok === false) {
          const reason = (reply as { error?: unknown }).error
          toastErr(t('toast.opFailed', { message: typeof reason === 'string' ? reason : t('toast.noReason') }))
          return
        }
        await channel.invoke('refreshSessions', [])
        toastOkAction(t('toast.archived', { title }), [
          {
            label: t('toast.undoArchive'),
            run: () => {
              void (async () => {
                try {
                  // 撤销要拿**归档区里的路径**去恢复：归档是一次 rename，原路径上已经没有文件了
                  // （宿主 restoreSession 会直接报「归档会话不存在」）。按文件名（uuid.jsonl）在
                  // 归档列表里认回那一条，再拿它的 `path` 调 restoreSessions（`id` 是 uuid，不是路径）。
                  const page = await channel.invoke<{ items?: Array<{ path?: unknown }> }>('listArchivedSessions', [])
                  const uuid = lastSegment(id)
                  const target = (page.items ?? []).find((item) => {
                    const path = typeof item.path === 'string' ? item.path : ''
                    return path !== '' && lastSegment(path) === uuid
                  })
                  if (target === undefined || typeof target.path !== 'string') {
                    toastErr(t('toast.undoArchiveMissing'))
                    return
                  }
                  const reply = await channel.invoke<unknown>('restoreSessions', [[target.path]])
                  if (reply !== null && typeof reply === 'object' && (reply as { ok?: unknown }).ok === false) {
                    const reason = (reply as { error?: unknown }).error
                    toastErr(t('toast.opFailed', { message: typeof reason === 'string' ? reason : t('toast.noReason') }))
                    return
                  }
                  await channel.invoke('refreshSessions', [])
                  toastOk(t('toast.restored', { title }))
                } catch (reason) {
                  toastErr(t('toast.opFailed', { message: reason instanceof Error ? reason.message : String(reason) }))
                }
              })()
            },
          },
          {
            // 「筛选已归档会话」：把侧栏切到「全部对话（显示已归档）」，刚归档的那条就地可见。
            label: t('toast.showArchived'),
            run: () => {
              patchPrefs({ archived: 'show' })
            },
          },
        ])
      } catch (reason) {
        toastErr(t('toast.opFailed', { message: reason instanceof Error ? reason.message : String(reason) }))
      }
    })()
  }

  /** 从归档区恢复一条（回执与刷新走 run——旧界面对归档/恢复一视同仁）。 */
  const restore = (path: string): void => {
    void run('restoreSessions', [[path]])
  }

  /**
   * 复制会话 ID：写进剪贴板的是会话 uuid，不是标题、也不是 jsonl 的完整路径。
   *
   * 注意 `SessionSummary.id` 存的是 jsonl 的绝对路径（宿主契约），uuid 只是它的文件名，
   * 所以这里先剥一层（旧界面同款）。
   */
  const copyId = (id: string): void => {
    const uuid = lastSegment(id).replace(/\.jsonl$/, '')
    void navigator.clipboard
      .writeText(uuid)
      .then(() => toastOk(t('toast.idCopied')))
      .catch((reason: unknown) => toastErr(t('toast.copyFailed', { message: reason instanceof Error ? reason.message : String(reason) })))
  }

  /** 改工作区显示名（别名写回 uiPrefs；空串 = 撤销别名，恢复真实目录名）。 */
  const renameGroup = (cwd: string, name: string): void => {
    const aliases = { ...prefs.aliases }
    if (name.trim() === '') delete aliases[cwd]
    else aliases[cwd] = name.trim()
    patchPrefs({ aliases })
    setGroupRenaming(null)
  }

  /** 点工作区行：只切换它自己（别的组不跟着动），展开态持久化。 */
  const toggleGroup = (key: string): void => {
    patchPrefs({ expansion: { ...prefs.expansion, [key]: !isExpandedGroup(key) } })
    // 收组重置这一组的「展开剩余」进度（旧界面同款：下次展开从头数 5 条）。
    setLimits((current) => {
      if (current[key] === undefined) return current
      const next = { ...current }
      delete next[key]
      return next
    })
  }

  const trimmed = query.trim().toLowerCase()
  const groups = useMemo(
    () =>
      buildWorkGroups({
        sessions: [...sessions],
        recentCwds,
        cwd: cwd ?? '',
        sort: prefs.sort,
        group: prefs.group,
        archived: prefs.archived,
        trimmed,
        aliases: prefs.aliases,
        order: prefs.order,
        sessionOrder: prefs.sessionOrder,
      }),
    [sessions, recentCwds, cwd, prefs.sort, prefs.group, prefs.archived, trimmed, prefs.aliases, prefs.order, prefs.sessionOrder],
  )
  /** 单列表档：不分工作区，会话混成一条流（不设条数上限）。 */
  const flatSessions = useMemo(() => groups.flatMap((group) => group.sessions), [groups])
  /** 树里带子分组的行（折叠它要连带收起后代，且默认展开；旧界面 parents 同款）。 */
  const parents = useMemo(() => new Set(groups.filter((item) => item.hasChildren).map((item) => item.cwd)), [groups])

  /**
   * 组行的活动指示跟选中会话走（旧界面 activeCwd 同口径）：跨工作区点开历史会话时，
   * 所属工作区的图标也跟着亮；没有选中会话（或它被筛出列表）时回落宿主 cwd。
   */
  const activeCwd = useMemo(() => {
    if (shownPath !== null) {
      const owner = sessions.find((session) => session.id === shownPath)
      if (owner !== undefined) return owner.cwd
    }
    return cwd
  }, [sessions, shownPath, cwd])

  // 乐观高亮的收尾：快照对上了就交还宿主真值；对不上（失败）4 秒后自己撤掉。
  useEffect(() => {
    if (pendingOpen === null) return
    if (currentPath === pendingOpen) {
      setPendingOpen(null)
      return
    }
    const timer = setTimeout(() => {
      setPendingOpen(null)
    }, 4000)
    return () => {
      clearTimeout(timer)
    }
  }, [pendingOpen, currentPath])

  /**
   * 当前工作区（树模式连同祖先链）自动展开并落盘——旧界面 `setGroupExpanded(currentGroup, true)`
   * 的同款：点开哪个工作区的会话，那个组就保持展开，切走再回来也不会塌。
   *
   * 「没有记录才补展开」的守卫（旧界面 Object.hasOwn 同款）：用户显式收起过的组必须尊重，
   * 否则会话列表一刷新 effect 重跑就把收起弹回去了。展开键直接用 cwd（与旧界面同一份
   * 落盘格式——老界面里存下的展开了的组，切回壳里照样认得）。
   */
  useEffect(() => {
    if (cwd === null || cwd === '') return
    const chain = [cwd]
    if (prefs.group === 'tree') {
      for (const item of groups) {
        if (item.cwd === cwd) chain.push(...item.ancestors)
      }
    }
    const patch: Record<string, boolean> = {}
    for (const key of chain) {
      if (prefs.expansion[key] === undefined) patch[key] = true
    }
    if (Object.keys(patch).length === 0) return
    patchPrefs({ expansion: { ...prefs.expansion, ...patch } })
    // patchPrefs 每次渲染都是新函数，这条 effect 只认 cwd / group / groups 这几个真值。
  }, [cwd, prefs.group, groups])

  /** 一组的展开真值（旧界面 isExpanded 同口径）：显式记录 → 默认档（树模式父节点展开、
   *  其余只有当前工作区展开）；搜索时照旧全部展开。 */
  const isExpandedGroup = (cwdOf: string): boolean => {
    if (trimmed !== '') return true
    return prefs.expansion[cwdOf] ?? isDefaultExpanded(cwdOf, cwd, prefs.group, parents)
  }

  /** 祖先里只要有一个被折叠，这一组就不出现在列表里（树折叠是连带收后代）。 */
  const hiddenByAncestor = (item: (typeof groups)[number]): boolean =>
    item.ancestors.slice(0, -1).some((ancestor) => !isExpandedGroup(ancestor))

  // ── 手动排序拖拽（旧界面 Sidebar.tsx 的同款语义）────────────────────────────

  /** 把源工作区挪到落点之前/之后，其余保持当前视觉顺序（顺序没变就不写盘）。 */
  const reorder = (source: string, target: string, after: boolean): void => {
    const current = groups.map((item) => item.cwd)
    const next = moveWithin(current, source, target, after)
    if (next.join('\n') === current.join('\n')) return
    patchPrefs({ order: next })
  }

  /** 拖到列表末尾的落点（「放到最后」）。 */
  const dropAtEnd = (source: string): void => {
    const current = groups.map((item) => item.cwd)
    const next = moveToEnd(current, source)
    if (next.join('\n') === current.join('\n')) return
    patchPrefs({ order: next })
  }

  /** 一次工作区拖拽收尾：清掉指示线，并短暂压制紧随其后的 click（点一下组行会展开/收起）。 */
  const endDrag = (): void => {
    setDragCwd(null)
    setDropAt(null)
    justDragged.current = true
    setTimeout(() => {
      justDragged.current = false
    }, 150)
  }

  /** 点工作区行 = 只切换它自己的展开/收起；刚拖完那一拍不触发。 */
  const clickGroup = (key: string): void => {
    if (justDragged.current) return
    toggleGroup(key)
  }

  /** 会话行拖拽的行内落点（指针在行的上/下半段，旧界面同款）。 */
  const sessRowHalf = (event: { clientY: number; currentTarget: HTMLElement }): 'before' | 'after' => {
    const rect = event.currentTarget.getBoundingClientRect()
    return event.clientY < rect.top + rect.height / 2 ? 'before' : 'after'
  }

  /**
   * 会话行拖拽收尾：把来源会话插到落点之前/之后，保存这一组的完整会话顺序。
   * 置顶块约束由拖拽侧保证（只允许同块目标），这里再按块校验一遍插入位，跨块的落点直接丢弃。
   */
  const commitSessDrag = (): void => {
    const current = sessDrag
    setSessDrag(null)
    if (current === null || current.over === null) return
    const { cwd: groupCwd, id: sourceId, pinned, over } = current
    if (over.id === sourceId) return
    const group = groups.find((item) => item.cwd === groupCwd)
    if (group === undefined) return
    const ordered = orderedSessions(groupCwd, group.sessions, prefs.sort, prefs.sessionOrder)
    const full = ordered.map((session) => session.id)
    const section = ordered.filter((session) => (session.pinnedAt !== undefined) === pinned)
    const sourceIndex = section.findIndex((session) => session.id === sourceId)
    if (sourceIndex === -1) return
    const withoutSource = section.filter((session) => session.id !== sourceId)
    const insertAt = withoutSource.findIndex((session) => session.id === over.id) + (over.half === 'after' ? 1 : 0)
    if (insertAt === sourceIndex) return
    const next = full.filter((id) => id !== sourceId)
    const targetIndex = next.indexOf(over.id)
    if (targetIndex === -1) return
    next.splice(targetIndex + (over.half === 'after' ? 1 : 0), 0, sourceId)
    patchPrefs({ sessionOrder: { ...prefs.sessionOrder, [groupCwd]: next } })
  }

  /**
   * 一行会话的拖拽参数（manual 档才有）：归档行不拖；只有同组、同置顶块的行接落点
   * （别的行不给 onDragOver，指针划过去不认——旧界面 dragCompatible 同款）。
   */
  const dragFor = (groupCwd: string, session: SessionSummary): {
    enabled: boolean
    mark: 'before' | 'after' | null
    onStart: (event: DragEvent<HTMLDivElement>) => void
    onOver?: (event: DragEvent<HTMLDivElement>) => void
    onDrop?: (event: DragEvent<HTMLDivElement>) => void
    onEnd: () => void
  } => {
    const compatible =
      sessDrag !== null && sessDrag.cwd === groupCwd && sessDrag.pinned === (session.pinnedAt !== undefined)
    return {
      // 临时行（还没落盘）不参与拖拽：拖完要写 sessionOrder，而它在列表里的位置只由
      // 「谁是当前会话」决定，拖了也不会被记住。
      enabled: prefs.sort === 'manual' && session.archivedAt === undefined && session.unsaved !== true,
      mark: sessDrag !== null && sessDrag.over !== null && sessDrag.over.id === session.id ? sessDrag.over.half : null,
      onStart: (event: DragEvent<HTMLDivElement>) => {
        event.dataTransfer.effectAllowed = 'move'
        event.dataTransfer.setData('text/plain', session.id)
        // 拖拽影子换成一张小卡：浏览器默认拿整行当影子，拖到列表下半截会盖住落点线。
        // 节点必须真在文档里才能被 setDragImage 截图，截完立刻摘掉。
        const ghost = document.createElement('div')
        ghost.className = 'dsc-drag-ghost'
        ghost.textContent = session.title ?? t('session.new')
        document.body.appendChild(ghost)
        event.dataTransfer.setDragImage(ghost, 12, 16)
        window.setTimeout(() => {
          ghost.remove()
        }, 0)
        setSessDrag({ cwd: groupCwd, id: session.id, pinned: session.pinnedAt !== undefined, over: null })
      },
      onOver: compatible
        ? (event: DragEvent<HTMLDivElement>) => {
            event.preventDefault()
            event.dataTransfer.dropEffect = 'move'
            const half = sessRowHalf(event)
            setSessDrag((current) =>
              current === null || (current.over?.id === session.id && current.over.half === half)
                ? current
                : { ...current, over: { id: session.id, half } },
            )
          }
        : undefined,
      onDrop: compatible
        ? (event: DragEvent<HTMLDivElement>) => {
            event.preventDefault()
            commitSessDrag()
          }
        : undefined,
      onEnd: commitSessDrag,
    }
  }

  return (
    <>
      <button type="button" className="btn-new" data-action="new-session" onClick={() => open()}>
        <IconPlus size={15} />
        {t('session.new')}
      </button>

      {/* 技能/插件一级入口（旧界面侧栏同位）：两个都是**主区独立整页**（旧界面同款），
          再点一次回对话页。 */}
      <nav className="sidebar-nav">
        <button
          type="button"
          className={`nav-item${page === 'skills' ? ' on' : ''}`}
          aria-pressed={page === 'skills'}
          onClick={() => {
            setShellPage(page === 'skills' ? null : 'skills')
          }}
        >
          <IconBolt size={15} /> {t('nav.skills')}
        </button>
        {/* 插件整页的那个插件被停用之后，这颗钮不再画：页没了，钮留着就是一颗
            点进去只有空白主区的死钮（2026-11-06）。判据是宿主推来的启动图帧，
            与插件中心里那份开关同一份事实。 */}
        {pluginPage ? (
          <button
            type="button"
            className={`nav-item${page === 'plugins' ? ' on' : ''}`}
            aria-pressed={page === 'plugins'}
            onClick={() => {
              setShellPage(page === 'plugins' ? null : 'plugins')
            }}
          >
            <IconPuzzle size={15} /> {t('nav.plugins')}
          </button>
        ) : null}
        {/* 旁问不在这儿（2026-10-26 第二轮）：它开的是右侧栏的页签，入口放在右侧栏
            自己的「开始」页上（ui-ask 报名时交上来的入口卡）。摆在这一列里，
            它跟「技能 / 插件」两个整页入口长得一样，点了却只在右边开一张页签。 */}
      </nav>

      <div className="sidebar-scroll">
        <div className="section-head">
          <span className="side-title">{prefs.group === 'flat' ? t('head.sessions') : t('head.workspaces')}</span>
          <span className="head-actions">
            <button
              type="button"
              className={`icon-btn${searching ? ' on' : ''}`}
              data-tip={t('search.tip')}
              aria-label={t('search.tip')}
              onClick={() => {
                setSearching((current) => !current)
                setQuery('')
              }}
            >
              <IconSearch size={15} />
            </button>
            <button
              type="button"
              className={`icon-btn${viewMenu !== null ? ' on' : ''}`}
              data-tip={t('view.tip')}
              aria-label={t('view.label')}
              onClick={(event) => {
                if (viewMenu !== null) {
                  setViewMenu(null)
                  return
                }
                // 用视口坐标定位：菜单挂在滚动区里的头部上，就地绝对定位会被裁掉。
                const rect = event.currentTarget.getBoundingClientRect()
                const rail = event.currentTarget.closest('.sidebar')
                const edge = rail === null ? rect.right : rail.getBoundingClientRect().right - 6
                setViewMenu({ top: rect.bottom + 6, right: window.innerWidth - edge })
              }}
            >
              <IconSort size={15} />
            </button>
            <AddWorkspaceButton onCreated={newSessionIn} />
          </span>
        </div>

        {searching ? (
          <div className="side-search">
            <IconSearch size={14} />
            <input
              autoFocus
              placeholder={t('search.placeholder')}
              value={query}
              onChange={(event) => {
                setQuery(event.target.value)
              }}
              onKeyDown={(event: KeyboardEvent<HTMLInputElement>) => {
                if (event.key === 'Escape') {
                  setSearching(false)
                  setQuery('')
                }
              }}
            />
            <button
              type="button"
              className="icon-btn"
              data-tip={t('search.clear')}
              aria-label={t('search.clear')}
              onClick={() => setSearching(false)}
            >
              <IconClose size={14} />
            </button>
          </div>
        ) : null}

        {fault === null ? null : <div className="sidebar-empty">{t('list.fault', { message: fault })}</div>}

        {sessions.length === 0 && recentCwds.length === 0 ? (
          <div className="sidebar-empty">
            <IconQueue size={24} />
            <div>{loading ? t('list.loading') : t('list.empty')}</div>
            {loading ? null : <div>{t('list.emptyHint')}</div>}
          </div>
        ) : groups.length === 0 ? (
          <div className="sidebar-empty">
            <IconQueue size={24} />
            <div>
              {trimmed !== ''
                ? t('list.noMatch', { query: query.trim() })
                : prefs.archived === 'only'
                  ? t('list.noArchived')
                  : t('list.allArchived')}
            </div>
          </div>
        ) : prefs.group === 'flat' ? (
          flatSessions.map((session) => (
            <SessionRow
              key={session.id}
              session={session}
              state={states[session.id]}
              current={shownPath !== null && session.id === shownPath}
              sort={prefs.sort}
              renameRequest={renaming === session.id}
              onOpen={open}
              onPin={(pinned) => run('setSessionPinned', [session.id, pinned])}
              onArchive={() => archive(session.id, session.title ?? t('session.new'))}
              onRename={(name) => rename(session.id, name)}
              onRenameDone={() => setRenaming(null)}
              onFork={() => startFork(session.id)}
              onRestore={() => restore(session.id)}
              onMenu={(x, y) => setMenu({ kind: 'session', id: session.id, x, y })}
            />
          ))
        ) : (
          <>
            {groups.filter((group) => !hiddenByAncestor(group)).map((group) => {
            const key = group.cwd
            const expanded = isExpandedGroup(key)
            const limit = trimmed !== '' ? Number.MAX_SAFE_INTEGER : (limits[key] ?? PREVIEW_COUNT)
            const visible = expanded ? group.sessions.slice(0, limit) : []
            const rest = group.sessions.length - visible.length
            // 拖拽排序只属于「按工作区」这一档：树顺序由目录层级决定，单列表没有工作区行
            const sortable = prefs.group === 'workspace' && groupRenaming === null
            // 指示线画在整个工作区块的上沿或下沿，也就是两组之间
            const drop =
              dropAt !== null && dropAt.cwd === group.cwd && dragCwd !== group.cwd
                ? dropAt.after
                  ? ' drop-below'
                  : ' drop-above'
                : ''
            return (
              <div key={group.cwd} className={`group depth-${Math.min(group.depth, 4)}${drop}`}>
                <div
                  className={`group-row${group.cwd === activeCwd ? ' active' : ''}${dragCwd === group.cwd ? ' dragging' : ''}`}
                  role="button"
                  tabIndex={0}
                  aria-expanded={expanded}
                  data-tip={t('group.tip', { path: group.cwd, count: group.sessions.length }) + (sortable ? t('group.tipSort') : '')}
                  draggable={sortable}
                  onClick={() => clickGroup(key)}
                  onKeyDown={(event: KeyboardEvent<HTMLDivElement>) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault()
                      toggleGroup(key)
                      return
                    }
                    // 行级快捷键（旧界面 rowKeys 同款）：Ctrl+Alt+R 改这个工作区的显示名。
                    if (event.ctrlKey && event.altKey && event.key.toLowerCase() === 'r') {
                      event.preventDefault()
                      setGroupRenaming({ cwd: group.cwd, value: displayName(group.cwd, prefs.aliases) })
                    }
                  }}
                  onDragStart={(event: DragEvent<HTMLDivElement>) => {
                    event.dataTransfer.effectAllowed = 'move'
                    event.dataTransfer.setData('text/plain', group.cwd)
                    setDragCwd(group.cwd)
                  }}
                  onDragOver={(event: DragEvent<HTMLDivElement>) => {
                    if (dragCwd === null || dragCwd === group.cwd) return
                    event.preventDefault()
                    event.dataTransfer.dropEffect = 'move'
                    // 鼠标停在这一行的上半段就插到它前面，下半段就插到它后面
                    const rect = event.currentTarget.getBoundingClientRect()
                    const after = event.clientY > rect.top + rect.height / 2
                    if (dropAt === null || dropAt.cwd !== group.cwd || dropAt.after !== after) {
                      setDropAt({ cwd: group.cwd, after })
                    }
                  }}
                  onDrop={(event: DragEvent<HTMLDivElement>) => {
                    event.preventDefault()
                    const source = event.dataTransfer.getData('text/plain') || dragCwd
                    const after = dropAt !== null && dropAt.cwd === group.cwd ? dropAt.after : false
                    if (source !== null && source !== '') reorder(source, group.cwd, after)
                    endDrag()
                  }}
                  onDragEnd={endDrag}
                >
                  <span className="folder-icon">
                    {group.cwd === activeCwd ? (
                      expanded ? <IconFolderOpenColor size={15} /> : <IconFolderColor size={15} />
                    ) : expanded ? (
                      <IconFolderOpen size={15} />
                    ) : (
                      <IconFolder size={15} />
                    )}
                  </span>
                  <span className="folder-chevron">
                    <IconTriangleRightFill size={14} className={expanded ? 'arrow-open' : undefined} />
                  </span>
                  {groupRenaming?.cwd === group.cwd ? (
                    <input
                      className="row-rename"
                      autoFocus
                      value={groupRenaming.value}
                      onClick={(event) => event.stopPropagation()}
                      onChange={(event) => setGroupRenaming({ cwd: group.cwd, value: event.target.value })}
                      onBlur={() => renameGroup(group.cwd, groupRenaming.value)}
                      onKeyDown={(event: KeyboardEvent<HTMLInputElement>) => {
                        event.stopPropagation()
                        if (event.key === 'Enter') renameGroup(group.cwd, groupRenaming.value)
                        if (event.key === 'Escape') setGroupRenaming(null)
                      }}
                    />
                  ) : (
                    <span className="dir">{displayName(group.cwd, prefs.aliases)}</span>
                  )}
                  <span
                    className="row-actions"
                    onClick={(event) => {
                      event.stopPropagation()
                    }}
                  >
                    {prefs.archived === 'only' && group.sessions.length > 0 ? (
                      <button
                        type="button"
                        className="icon-btn"
                        data-tip={t('group.restoreAllTip')}
                        aria-label={t('group.restoreAll')}
                        onClick={() => {
                          void run('restoreSessions', [group.sessions.map((session) => session.id)])
                        }}
                      >
                        <IconRefresh size={14} />
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className={`icon-btn${menu?.kind === 'group' && menu.id === key ? ' on' : ''}`}
                      data-tip={t('group.moreTip')}
                      aria-label={t('group.more')}
                      onClick={(event) => {
                        // fixed 贴按钮：默认在按钮下方 6px；底部空间放不下（菜单最高约
                        // 5 项 ≈ 180px，留余量判 240）就翻到按钮上方 6px 向上伸展
                        //（row-menu 的 bottom 定位由样式表档兜着，这里简化成夹取 top）。
                        const rect = event.currentTarget.getBoundingClientRect()
                        const y = window.innerHeight - rect.bottom >= 240 ? rect.bottom + 6 : rect.top - 200
                        setMenu({ kind: 'group', id: key, x: Math.max(8, rect.right - 200), y: Math.max(8, y) })
                      }}
                    >
                      <IconMore size={15} />
                    </button>
                    {/* 行尾第二颗（旧界面同款）：在这个工作区里新建会话——
                        当前工作区直接开新会话，别的区先切目录（宿主重启）再开。 */}
                    <button
                      type="button"
                      className="icon-btn"
                      data-tip={t('group.newIn', { name: displayName(group.cwd, prefs.aliases) })}
                      aria-label={t('group.newInLabel')}
                      onClick={() => {
                        newSessionIn(group.cwd)
                      }}
                    >
                      <IconNewChat size={15} />
                    </button>
                  </span>
                </div>
                {expanded
                  ? visible.map((session) => (
                      <SessionRow
                        key={session.id}
                        session={session}
                        state={states[session.id]}
                        current={shownPath !== null && session.id === shownPath}
                        sort={prefs.sort}
                        renameRequest={renaming === session.id}
                        drag={dragFor(group.cwd, session)}
                        onOpen={open}
                        onPin={(pinned) => run('setSessionPinned', [session.id, pinned])}
                        onArchive={() => archive(session.id, session.title ?? t('session.new'))}
                        onRename={(name) => rename(session.id, name)}
                        onRenameDone={() => setRenaming(null)}
                        onFork={() => startFork(session.id)}
                        onRestore={() => restore(session.id)}
                        onMenu={(x, y) => setMenu({ kind: 'session', id: session.id, x, y })}
                      />
                    ))
                  : null}
                {expanded && trimmed === '' && group.sessions.length > PREVIEW_COUNT ? (
                  <button
                    type="button"
                    className="session-overflow"
                    aria-expanded={rest === 0}
                    onClick={() => {
                      setLimits((current) => ({
                        ...current,
                        [key]:
                          rest === 0
                            ? PREVIEW_COUNT
                            : rest <= PREVIEW_COUNT
                              ? Number.MAX_SAFE_INTEGER
                              : (current[key] ?? PREVIEW_COUNT) + PREVIEW_COUNT,
                      }))
                    }}
                  >
                    {rest === 0 ? t('group.collapse') : t('group.expandMore', { count: rest })}
                  </button>
                ) : null}
              </div>
            )
          })}
            {/* 拖动时才对出现：整列表末尾的落点，保证「放到最后一个」永远有地方放 */}
            {dragCwd !== null && prefs.group === 'workspace' && groups.length > 1 ? (
              <div
                className="drop-tail"
                onDragOver={(event: DragEvent<HTMLDivElement>) => {
                  event.preventDefault()
                  event.dataTransfer.dropEffect = 'move'
                  setDropAt(null)
                }}
                onDrop={(event: DragEvent<HTMLDivElement>) => {
                  event.preventDefault()
                  const source = event.dataTransfer.getData('text/plain') || dragCwd
                  if (source !== null && source !== '') dropAtEnd(source)
                  endDrag()
                }}
              >
                {t('group.dropEnd')}
              </div>
            ) : null}
          </>
        )}
      </div>

      {/* 视图选项菜单：按视口坐标定位，所以放在滚动区外面。三组单选（分组/排序/筛选），
          选中项打勾——与旧界面同一份文案。 */}
      {viewMenu === null ? null : (
        <>
          <div className="menu-backdrop" onClick={() => setViewMenu(null)} />
          <div
            className="row-menu view-menu"
            role="menu"
            style={{ position: 'fixed', top: `${String(viewMenu.top)}px`, right: `${String(viewMenu.right)}px` }}
          >
            <div className="menu-label">{t('menu.groupBy')}</div>
            {(
              [
                ['workspace', t('groupBy.workspace'), <IconFolder key="i" size={15} />],
                ['tree', t('groupBy.tree'), <IconTree key="i" size={15} />],
                ['flat', t('groupBy.flat'), <IconFlatList key="i" size={15} />],
              ] as const
            ).map(([id, text, icon]) => (
              <MenuRadio key={id} active={prefs.group === id} text={text} icon={icon} onPick={() => patchPrefs({ group: id })} />
            ))}
            <div className="menu-sep" />
            <div className="menu-label">{t('menu.sortBy')}</div>
            {(
              [
                ['manual', t('sortBy.manual'), <IconSwap key="i" size={15} />],
                ['recent', t('sortBy.recent'), <IconClock key="i" size={15} />],
                ['created', t('sortBy.created'), <IconCalendar key="i" size={15} />],
              ] as const
            ).map(([id, text, icon]) => (
              <MenuRadio key={id} active={prefs.sort === id} text={text} icon={icon} onPick={() => patchPrefs({ sort: id })} />
            ))}
            <div className="menu-sep" />
            <div className="menu-label">{t('menu.filter')}</div>
            {(
              [
                ['hide', t('filter.hide'), <IconArchiveOff key="i" size={15} />],
                ['show', t('filter.show'), <IconQueue key="i" size={15} />],
                ['only', t('filter.only'), <IconArchive key="i" size={15} />],
              ] as const
            ).map(([id, text, icon]) => (
              <MenuRadio
                key={id}
                active={prefs.archived === id}
                text={text}
                icon={icon}
                onPick={() => patchPrefs({ archived: id })}
              />
            ))}
          </div>
        </>
      )}

      {/* 行级菜单（会话右键 / 工作区 ···）：fixed 贴指针或按钮。内容按 kind 分两份。 */}
      {menu === null
        ? null
        : menu.kind === 'session'
          ? (() => {
              const session = sessions.find((item) => item.id === menu.id)
              if (session === undefined) return null
              const archived = session.archivedAt !== undefined
              const stoppable = states[session.id] === 'working' || states[session.id] === 'awaiting-approval'
              return (
                <>
                  <div className="menu-backdrop" onClick={() => setMenu(null)} />
                  <div
                    className="row-menu"
                    style={{
                      position: 'fixed',
                      left: Math.min(menu.x, window.innerWidth - 220),
                      top: Math.min(menu.y, window.innerHeight - 240),
                    }}
                    onClick={(event) => event.stopPropagation()}
                  >
                    {/* 菜单项与旧界面同一套：归档行也给置顶 / 重命名 / 分叉 / 复制 ID，
                        只是最后一组换成「恢复会话」而不是「归档会话」。 */}
                    <MenuItem
                      icon={<IconPin size={15} />}
                      text={session.pinnedAt !== undefined ? t('menu.unpin') : t('menu.pin')}
                      onClick={() => {
                        setMenu(null)
                        void run('setSessionPinned', [session.id, session.pinnedAt === undefined])
                      }}
                    />
                    <MenuItem
                      icon={<IconEdit size={15} />}
                      text={t('menu.rename')}
                      hint="Ctrl+Alt+R"
                      onClick={() => {
                        setMenu(null)
                        setRenaming(session.id)
                      }}
                    />
                    <MenuItem
                      icon={<IconSwap size={15} />}
                      text={t('menu.fork')}
                      hint="Ctrl+Alt+F"
                      onClick={() => {
                        setMenu(null)
                        startFork(session.id)
                      }}
                    />
                    <MenuItem
                      icon={<IconCopy size={15} />}
                      text={t('menu.copyId')}
                      onClick={() => {
                        setMenu(null)
                        copyId(session.id)
                      }}
                    />
                    {/* 查看轨迹：打开这条会话并把正文区切到轨迹页（顶栏页签的同一个去处）。 */}
                    <MenuItem
                      icon={<IconActivity size={15} />}
                      text={t('menu.trace')}
                      hint={t('menu.traceHint')}
                      onClick={() => {
                        setMenu(null)
                        showTrace(session.id)
                      }}
                    />
                    {!archived && stoppable ? (
                      <MenuItem
                        icon={<IconStop size={15} />}
                        text={t('menu.stop')}
                        onClick={() => {
                          setMenu(null)
                          void run('interrupt', [session.id])
                        }}
                      />
                    ) : null}
                    <div className="menu-sep" />
                    {archived ? (
                      <MenuItem
                        icon={<IconRefresh size={15} />}
                        text={t('menu.restore')}
                        onClick={() => {
                          setMenu(null)
                          restore(session.id)
                        }}
                      />
                    ) : (
                      <MenuItem
                        icon={<IconArchive size={15} />}
                        text={t('menu.archive')}
                        hint="Ctrl+Shift+A"
                        danger
                        onClick={() => {
                          setMenu(null)
                          archive(session.id, session.title ?? t('session.new'))
                        }}
                      />
                    )}
                  </div>
                </>
              )
            })()
          : (() => {
              const cwdOf = menu.id
              const group = groups.find((item) => item.cwd === cwdOf)
              if (group === undefined) return null
              return (
                <>
                  <div className="menu-backdrop" onClick={() => setMenu(null)} />
                  <div
                    className="row-menu"
                    style={{ position: 'fixed', left: menu.x, top: menu.y }}
                    onClick={(event) => event.stopPropagation()}
                  >
                    <MenuItem
                      icon={<IconFolderOpen size={15} />}
                      text={t('menu.openExplorer')}
                      onClick={() => {
                        setMenu(null)
                        const native = getHostNative()
                        if (!native.available) {
                          toastErr(t('toast.explorerNeedsDesktop'))
                          return
                        }
                        void native.invoke('openPath', [cwdOf]).catch((reason: unknown) => {
                          toastErr(t('toast.openFailed', { message: humanErrorLine(reason) }))
                        })
                      }}
                    />
                    {/* 工作树管理：跟「打开资源管理器」放一起，都属于「这个目录还能怎么用」。
                        不判断是不是 git 仓库——不是的话弹窗里会讲清楚，少一条分支少一处漏判。 */}
                    <MenuItem
                      icon={<IconLayers size={15} />}
                      text={t('menu.worktrees')}
                      onClick={() => {
                        setMenu(null)
                        openWorktrees(cwdOf)
                      }}
                    />
                    <MenuItem
                      icon={<IconEdit size={15} />}
                      text={t('menu.renameGroup')}
                      onClick={() => {
                        setMenu(null)
                        setGroupRenaming({ cwd: cwdOf, value: displayName(cwdOf, prefs.aliases) })
                      }}
                    />
                    {prefs.aliases[cwdOf] !== undefined ? (
                      <MenuItem
                        icon={<IconClose size={15} />}
                        text={t('menu.resetAlias')}
                        onClick={() => {
                          setMenu(null)
                          renameGroup(cwdOf, '')
                        }}
                      />
                    ) : null}
                    {prefs.archived === 'only' ? (
                      group.sessions.length > 0 ? (
                        <>
                          <div className="menu-sep" />
                          <MenuItem
                            icon={<IconRefresh size={15} />}
                            text={t('menu.restoreCount', { count: group.sessions.length })}
                            onClick={() => {
                              setMenu(null)
                              void run('restoreSessions', [group.sessions.map((session) => session.id)])
                            }}
                          />
                        </>
                      ) : null
                    ) : (
                      <>
                        <div className="menu-sep" />
                        {/* 删除工作区（原「归档这 N 个会话」）：空组也显示，否则只切过来
                            还没发消息的工作区删不掉（旧界面 0.6.45 报障后统一成这一个入口）。 */}
                        <MenuItem
                          icon={<IconTrash size={15} />}
                          text={t('menu.deleteWorkspace')}
                          danger
                          onClick={() => {
                            setMenu(null)
                            deleteWorkspace(cwdOf, group.sessions)
                          }}
                        />
                      </>
                    )}
                  </div>
                </>
              )
            })()}

      {/* 分叉位置选择器（旧界面 fork-picker 同款：居中浮层 + 背景遮罩）。 */}
      {forking === null ? null : (
        <>
          <div
            className="menu-backdrop"
            onClick={() => {
              setForking(null)
            }}
          />
          <div className="fork-picker">
            <div className="fork-head">{t('fork.pick')}</div>
            <div className="fork-list">
              {forking.messages.map((text, index) => (
                <button key={`${String(index)}-${text}`} type="button" className="fork-item" onClick={() => doFork(forking.id, index)}>
                  <span className="no">{index + 1}</span>
                  <span className="txt">{oneLine(text)}</span>
                </button>
              ))}
            </div>
            <p className="fork-note">{t('fork.note')}</p>
            <label className="fork-worktree-toggle">
              <input
                type="checkbox"
                checked={forkWorktree}
                onChange={(event) => {
                  setForkWorktree(event.target.checked)
                }}
              />
              <span>{t('fork.worktree')}</span>
            </label>
            {forkWorktree ? <p className="fork-note">{t('fork.worktreeNote')}</p> : null}
          </div>
        </>
      )}

      {/* 工作树管理（分组右键 →「工作树…」）：列出这个仓库下 numa 建的树，可跳会话、可删。 */}
      {worktrees === null ? null : (
        <>
          <div className="menu-backdrop" onClick={closeWorktrees} />
          <div className="worktree-picker" role="dialog" aria-label={t('worktree.title')}>
            <div className="fork-head">{t('worktree.title')}</div>
            <div className="worktree-repo" title={worktrees.repo}>
              {lastSegment(worktrees.repo) || worktrees.repo}
            </div>
            {worktrees.rows === null ? (
              <p className="fork-note">{t('worktree.loading')}</p>
            ) : worktrees.rows.length === 0 ? (
              <p className="fork-note">{t('worktree.empty')}</p>
            ) : (
              <div className="worktree-list">
                {worktrees.rows.map((row) => {
                  const activeSessions = row.activeSessionCount ?? row.sessions.length
                  const deleteBlocked = row.sourceMissing && activeSessions > 0
                  return (
                  <div className="worktree-row" key={row.path}>
                    <div className="worktree-main">
                      {/* 主标题给分支名。同一个仓库下的多棵树，目录名永远都等于仓库名（弹窗顶上
                          已经写了一遍），拿它当标题一眼分不开；分支名才是每棵树真正不同的那一格，
                          游离 HEAD 时退成「游离 HEAD」，靠下面的短提交号再看细分。 */}
                      <span className="worktree-name">{row.branch ?? t('worktree.detached')}</span>
                      <span className="worktree-meta" title={row.path}>
                        {row.name} · {row.head}
                        {row.dirty === true ? ` · ${t('worktree.dirty')}` : ''}
                        {row.dirty === null && !row.missing && !row.sourceMissing
                          ? ` · ${t('worktree.dirtyUnknown')}`
                          : ''}
                        {row.sessions.length > 0 ? ` · ${t('worktree.sessionCount', { count: row.sessions.length })}` : ''}
                        {row.missing ? ` · ${t('worktree.missing')}` : ''}
                      </span>
                    </div>
                    {row.sessions.length === 0 ? null : (
                      <button
                        type="button"
                        className="worktree-act"
                        onClick={() => {
                          const target = row.sessions[0]
                          closeWorktrees()
                          if (target !== undefined) open(target)
                        }}
                      >
                        {t('worktree.openSession')}
                      </button>
                    )}
                    <button
                      type="button"
                      className="worktree-act danger"
                      aria-label={t('worktree.remove')}
                      title={deleteBlocked ? t('worktree.deleteBlockedSessions') : undefined}
                      disabled={worktrees.busy !== null || deleteBlocked}
                      onClick={() => {
                        removeWorktreeRow(worktrees.repo, row)
                      }}
                    >
                      <IconTrash size={14} />
                    </button>
                  </div>
                  )
                })}
              </div>
            )}
            <p className="fork-note">{t('worktree.note')}</p>
          </div>
        </>
      )}

      <SidebarUserBar renderSlot={renderSlot} />
    </>
  )
}

/** 视图菜单里的一组单选项（label + 打勾）。 */
function MenuRadio({
  active,
  text,
  icon,
  onPick,
}: {
  active: boolean
  text: string
  icon: React.ReactNode
  onPick: () => void
}): React.ReactNode {
  return (
    <button type="button" className={`menu-item${active ? ' on' : ''}`} role="menuitemradio" aria-checked={active} onClick={onPick}>
      {icon}
      <span className="menu-text">{text}</span>
      <span className="menu-check">{active ? <IconCheck size={14} /> : null}</span>
    </button>
  )
}

/** 行级菜单里的一项（图标 + 文案 + 可选快捷键提示；danger 走红字档）。 */
function MenuItem({
  icon,
  text,
  hint,
  danger,
  onClick,
}: {
  icon: React.ReactNode
  text: string
  hint?: string
  danger?: boolean
  onClick: () => void
}): React.ReactNode {
  return (
    <button type="button" className={`menu-item${danger === true ? ' danger' : ''}`} onClick={onClick}>
      {icon} {text}
      {hint === undefined ? null : <span className="menu-key">{hint}</span>}
    </button>
  )
}

/** 用量菜单项的悬浮说明：壳不渲染 data-tip（悬浮可达的那份走原生 title），两处用同一句防漂。 */
const FOOTER_USAGE_TIP = t('user.usageTip')

/** 用户头部的默认头像（Pneuma 没有登录账号，本地用户用这枚圆形剪影）。 */
function UserAvatarGlyph(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
      <circle cx="12" cy="8.1" r="3.7" fill="currentColor" />
      <path d="M4.2 20c.7-4.1 3.8-6.3 7.8-6.3s7.1 2.2 7.8 6.3Z" fill="currentColor" />
    </svg>
  )
}

/** 侧栏底部用户条右侧的动作槽（实时看屏 / Super Agent 等由各自插件登记）。 */
type UserActionsProps = Partial<SlotComponentProps<Record<never, never>, typeof SIDEBAR_USER_ACTION_SLOT>>

/**
 * 侧栏底部的用户条（ZCode 式）：
 * - 左侧头像 + 名字，点击向上展开用户菜单（使用统计 / 设置）；
 * - 右侧是插件登记的小图标按钮（`shell.sidebar.user-actions` 子槽）；
 * - 今日用量读数收进「使用统计」菜单项右侧，仍走共享的 `useTodayUsage`（每 60 秒兜底刷新）。
 */
function SidebarUserBar({ renderSlot }: UserActionsProps): ReactNode {
  const usage = useHostSelector(readUsageTokens)
  // 今日总量与金额走共享 hook（状态栏也在读同一份）：取数口径与刷新时机只写一遍。
  const today = useTodayUsage(usage)
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!open) return undefined
    const onDown = (event: globalThis.MouseEvent): void => {
      const root = rootRef.current
      if (root !== null && event.target instanceof Node && root.contains(event.target)) return
      setOpen(false)
    }
    const onKey = (event: globalThis.KeyboardEvent): void => {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  const openUsage = (): void => {
    setOpen(false)
    window.dispatchEvent(new CustomEvent('shell.settings.open', { detail: { section: 'usage' } }))
  }

  const openSettings = (): void => {
    setOpen(false)
    window.dispatchEvent(new CustomEvent('shell.settings.open'))
  }

  return (
    <div className="sidebar-footer sidebar-user" ref={rootRef}>
      {open ? (
        <div className="sidebar-user-menu" role="menu" aria-label={t('user.menu')}>
          <div className="sidebar-user-card">
            <span className="sidebar-user-avatar" aria-hidden="true">
              <UserAvatarGlyph />
            </span>
            <span className="sidebar-user-meta">
              <span className="sidebar-user-name">{t('user.name')}</span>
              <span className="sidebar-user-sub">{t('user.sub')}</span>
            </span>
          </div>
          <div className="sidebar-user-sep" role="separator" />
          <button
            type="button"
            role="menuitem"
            className="sidebar-user-menu-item"
            data-tip={FOOTER_USAGE_TIP} title={FOOTER_USAGE_TIP}
            onClick={openUsage}
          >
            <IconCoins size={15} />
            <span>{t('user.usage')}</span>
            <span className="sidebar-user-menu-hint">
              {formatTokens(today.tokens)} tok
              {today.cost === null ? null : ` · ${formatCostCny(today.cost)}`}
            </span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="sidebar-user-menu-item"
            data-tip={t('user.settingsTip')}
            title={t('user.settingsTip')}
            onClick={openSettings}
          >
            <IconGear size={15} />
            <span>{t('user.settings')}</span>
          </button>
        </div>
      ) : null}
      <div className="sidebar-user-bar">
        <button
          type="button"
          className={`sidebar-user-trigger${open ? ' on' : ''}`}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-label={t('user.triggerAria')}
          title={t('user.menuTip')}
          onClick={() => {
            setOpen((current) => !current)
          }}
        >
          <span className="sidebar-user-avatar" aria-hidden="true">
            <UserAvatarGlyph />
          </span>
          <span className="sidebar-user-name">{t('user.name')}</span>
        </button>
        <div className="sidebar-user-actions">
          {typeof renderSlot === 'function' ? renderSlot(SIDEBAR_USER_ACTION_SLOT) : null}
        </div>
      </div>
    </div>
  )
}

/** 数量格式化用共享份（`@dsc/ui-primitives/tokens` 的 `formatTokens`，顶部已 import）：
 *  K/M 两级、小数末尾的 0 去掉——状态栏 / 轮尾 / 轨迹页同一口径。 */

/** 从枚举字段读一个已知取值；线上来的值对不上就回落默认（旧值/新值混跑时的兜底）。 */
function readEnum<T extends string>(value: unknown, values: readonly T[], fallback: T): T {
  return typeof value === 'string' && (values as readonly string[]).includes(value) ? (value as T) : fallback
}

/** 从字符串表字段读一个记录（值必须是字符串）；线上不是对象就给空表。 */
function readStringRecord(value: unknown): Record<string, string> {
  if (typeof value !== 'object' || value === null) return {}
  const out: Record<string, string> = {}
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === 'string') out[key] = item
  }
  return out
}

/** 从布尔表字段读一个记录（sessionExpansion 是 cwd → 展开？）；线上不是对象就给空表。 */
function readRecord(value: unknown): Record<string, boolean> {
  if (typeof value !== 'object' || value === null) return {}
  const out: Record<string, boolean> = {}
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === 'boolean') out[key] = item
  }
  return out
}

/** 工作区路径比较键：斜杠方向、大小写与结尾分隔符都不算不同目录。 */
function pathKey(dir: string): string {
  return dir.replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase()
}

/** 从字符串数组字段读一份列表（workspaceOrder）；线上不是数组就给空表。 */
function readStringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item !== '') : []
}

/** 从「cwd → 字符串数组」字段读一份记录（sessionOrder）；形状不对的条目直接丢。 */
function readStringListRecord(value: unknown): Record<string, string[]> {
  if (typeof value !== 'object' || value === null) return {}
  const out: Record<string, string[]> = {}
  for (const [key, item] of Object.entries(value)) {
    if (Array.isArray(item)) out[key] = readStringList(item)
  }
  return out
}

/**
 * 分组展开的默认态（与旧界面同一口径）：树模式只有**父节点**默认展开（子节点收起，
 * 与目录树一致），其余档只有当前工作区的组展开。显式写过的键（sessionExpansion 里有的）
 * 优先于这个默认。
 */
function isDefaultExpanded(cwdOf: string, cwd: string | null, group: GroupKey, parents: ReadonlySet<string>): boolean {
  if (group === 'tree') return parents.has(cwdOf)
  return cwd !== null && cwdOf === cwd
}

/** patchPrefs 的撤销面：把刚打的补丁逐字段退回去。 */
function patchOfUndo(patch: Partial<SidebarPrefs>): Partial<SidebarPrefs> {
  const undo: Partial<SidebarPrefs> = {}
  if (patch.group !== undefined) undo.group = DEFAULT_PREFS.group
  if (patch.sort !== undefined) undo.sort = DEFAULT_PREFS.sort
  if (patch.archived !== undefined) undo.archived = DEFAULT_PREFS.archived
  if (patch.aliases !== undefined) undo.aliases = DEFAULT_PREFS.aliases
  if (patch.expansion !== undefined) undo.expansion = DEFAULT_PREFS.expansion
  if (patch.order !== undefined) undo.order = DEFAULT_PREFS.order
  if (patch.sessionOrder !== undefined) undo.sessionOrder = DEFAULT_PREFS.sessionOrder
  return undo
}

/** 一行会话。DOM 与 class 照旧版 `Sidebar.tsx:579-825`，行根是 div 扮按钮（不是 button）。 */
function SessionRow({
  session,
  state,
  current,
  sort,
  renameRequest,
  drag,
  onOpen,
  onPin,
  onArchive,
  onRename,
  onRenameDone,
  onFork,
  onRestore,
  onMenu,
}: {
  session: SessionSummary
  state: SessionRunState | undefined
  current: boolean
  /** 排序档：`created` 时行尾时间显示创建时刻而不是最近更新（旧界面同口径）。 */
  sort: SortKey
  /** 外面（右键菜单 / 行级快捷键）请求进入改名：true 那一拍自动亮出输入框。 */
  renameRequest: boolean
  /** 手动排序档的行拖拽（enabled + 落点标记 + 事件；单列表档不给这组参数）。 */
  drag?: {
    enabled: boolean
    mark: 'before' | 'after' | null
    onStart: (event: DragEvent<HTMLDivElement>) => void
    onOver?: (event: DragEvent<HTMLDivElement>) => void
    onDrop?: (event: DragEvent<HTMLDivElement>) => void
    onEnd: () => void
  }
  onOpen: (id?: string) => void
  onPin: (pinned: boolean) => void
  onArchive: () => void
  onRename: (name: string) => void
  onRenameDone: () => void
  onFork: () => void
  /** 归档行尾那颗「恢复」。 */
  onRestore: () => void
  /** 右键（或长按）：把指针位置交给上层画行级菜单。 */
  onMenu: (x: number, y: number) => void
}) {
  /** 改名中的草稿（null = 没在改名）。回车提交、Esc 撤销、失焦也算提交。 */
  const [draft, setDraft] = useState<string | null>(null)
  const pinned = session.pinnedAt !== undefined
  const archived = session.archivedAt !== undefined
  /**
   * 宿主补的**临时行**：这是当前那条还没发过消息的会话，路径定下了、文件还没落盘。
   *
   * 它是一份「新建成功」的回执，不是一条可以去改的会话：改名 / 置顶 / 归档 / 分叉
   * 全都按路径找文件，文件还不存在，点了只会弹失败。所以这些动作一律不给——
   * 发第一条消息之后它就会换成扫盘出来的真行，那时什么都恢复了。
   */
  const unsaved = session.unsaved === true
  const title = session.title ?? t('session.new')
  const dot = state === undefined ? undefined : DOT_CLASS[state]
  const dotLabel = state === undefined ? '' : DOT_LABEL[state]
  /**
   * 标题被截掉多少像素（0 = 放得下，不滚）。
   *
   * 为什么在「指针进来 / 轮到焦点」这一刻量：侧栏宽度、字号、标题本身都会变（拖宽、
   * 缩放、改名），常驻测量要给每一行挂 ResizeObserver；悬停量一次只花一次 reflow，
   * 量的还是那一刻的真实宽度。本壳没有 tooltip 层（`data-tip` 只是属性，气泡早已下线），
   * 截断的标题没有第二条路能读全，所以这件事只能在这里做。
   */
  const titleRef = useRef<HTMLSpanElement | null>(null)
  const [titleShift, setTitleShift] = useState(0)
  const measureTitle = (): void => {
    const box = titleRef.current
    if (box === null) return
    const text = box.firstElementChild
    if (!(text instanceof HTMLElement)) return
    // 内层盒子静息是 max-width: 100% + 自己裁：scrollWidth 仍是整段文字的宽度，
    // 减去外层给的那一格，就是「还差多少才看得完」。
    setTitleShift(Math.max(0, Math.ceil(text.scrollWidth - box.clientWidth)))
  }
  /** 滚动一遍的总时长：按距离给（长标题滚久一点），两头都夹住，别慢到像坏了。 */
  const titleDur = Math.min(6000, 1400 + titleShift * 22)
  /** 打开一条会话；归档行先拦下（旧界面同款回执：先恢复再打开）。 */
  const openRow = (): void => {
    if (archived) {
      toastErr(t('row.archivedOpen'))
      return
    }
    onOpen(session.id)
  }

  // 外面请求改名（右键菜单 / Ctrl+Alt+R）：这一拍亮出输入框，请求随即清掉。
  useEffect(() => {
    if (renameRequest) {
      setDraft(session.title ?? '')
      onRenameDone()
    }
  }, [renameRequest, session.title, onRenameDone])

  /** 行级快捷键（焦点在行上）：回车打开；重命名 / 分叉 / 归档，与右键菜单同一批动作。 */
  const rowKeys = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Enter') {
      event.preventDefault()
      openRow()
      return
    }
    if (unsaved) return
    if (!event.ctrlKey && !event.metaKey) return
    const lower = event.key.toLowerCase()
    if (event.ctrlKey && event.altKey && lower === 'r') {
      event.preventDefault()
      if (!archived) {
        setDraft(session.title ?? '')
      }
      return
    }
    if (event.ctrlKey && event.altKey && lower === 'f') {
      event.preventDefault()
      onFork()
      return
    }
    if (event.ctrlKey && event.shiftKey && lower === 'a') {
      event.preventDefault()
      if (!archived) onArchive()
    }
  }

  /** 行内按钮的点击不该顺带开会话（旧版也是这么拦的）。 */
  const stop = (event: MouseEvent): void => {
    event.stopPropagation()
  }

  return (
    <div
      className={`sess-item${current ? ' active' : ''}${archived ? ' archived' : ''}${
        drag?.mark === 'before' ? ' drop-above' : ''
      }${drag?.mark === 'after' ? ' drop-below' : ''}`}
      role="button"
      tabIndex={0}
      data-tip={
        unsaved
          ? t('row.tipUnsaved', { title })
          : archived
            ? t('row.tipArchived', { title })
            : t('row.tip', { title })
      }
      // 改名中不拖行（旧界面 editing === null 的守卫）：输入框里选字别把整行拎起来。
      draggable={drag?.enabled === true && draft === null}
      onDragStart={drag?.enabled === true && draft === null ? drag.onStart : undefined}
      onDragOver={drag?.enabled === true && draft === null ? drag.onOver : undefined}
      onDrop={drag?.enabled === true && draft === null ? drag.onDrop : undefined}
      onDragEnd={drag?.enabled === true && draft === null ? drag.onEnd : undefined}
      onClick={openRow}
      // 指针进来、或轮到这一行（键盘 Tab）时量一次标题能滚多远。
      onPointerEnter={measureTitle}
      onFocus={measureTitle}
      onKeyDown={(event: KeyboardEvent<HTMLDivElement>) => {
        rowKeys(event)
      }}
      onContextMenu={(event) => {
        event.preventDefault()
        // 临时行不给行级菜单：里面的动作都要按路径读写文件，这会儿文件还不存在。
        if (unsaved) return
        onMenu(event.clientX, event.clientY)
      }}
    >
      {dot === undefined ? (
        unsaved ? (
          // 临时行不给图钉：置顶要写 jsonl，文件还没有。占位撑住行首宽度，视觉不塌。
          <span className="row-slot" />
        ) : (
          // 没有运行状态时才给图钉：旧界面里这一格是「状态点 / 图钉」二选一，
          // 两样同时画会把行首撑宽。
          <span className="row-slot">
            <button
              type="button"
              className={`lead-pin${pinned ? ' pinned' : ''}`}
              data-tip={pinned ? t('menu.unpin') : t('menu.pin')}
              aria-label={pinned ? t('menu.unpin') : t('menu.pin')}
              onClick={(event) => {
                stop(event)
                onPin(!pinned)
              }}
            >
              <IconPin size={14} filled={pinned} />
            </button>
          </span>
        )
      ) : (
        <span className={`row-slot session-dot ${dot}`} data-tip={dotLabel} aria-label={dotLabel}>
          {dot === 'working' ? <SessionSpoke /> : <span className="dot" />}
        </span>
      )}

      {draft === null ? (
        <span
          className="title"
          ref={titleRef}
          // 量到溢出才让 CSS 动手（`data-overflow` 是动画的开关，见 styles.css 那一段）。
          data-overflow={titleShift > 0 ? '1' : undefined}
          style={
            titleShift > 0
              ? ({ '--title-shift': `${String(-titleShift)}px`, '--title-dur': `${String(titleDur)}ms` } as CSSProperties)
              : undefined
          }
          onDoubleClick={(event) => {
            // 双击标题改名（旧界面行为）；归档行不给改（宿主只认活动区路径），
            // 还没落盘的临时行也不给改（改名要写 jsonl，文件还没有）。
            event.stopPropagation()
            if (!archived && !unsaved) setDraft(session.title ?? '')
          }}
        >
          {/* 会动的是这一层：外层负责裁，内层负责位移，静息时它自己出省略号。 */}
          <span className="title-text">{title}</span>
        </span>
      ) : (
        <input
          className="row-rename"
          autoFocus
          value={draft}
          aria-label={t('row.renameLabel')}
          onClick={stop}
          onChange={(event) => {
            setDraft(event.target.value)
          }}
          onKeyDown={(event: KeyboardEvent<HTMLInputElement>) => {
            // 行本身也认回车（打开会话），这里必须先拦住再决定提交还是撤销。
            event.stopPropagation()
            if (event.key === 'Enter') {
              onRename(draft.trim())
              setDraft(null)
            } else if (event.key === 'Escape') {
              setDraft(null)
            }
          }}
          onBlur={() => {
            if (draft !== null) {
              onRename(draft.trim())
              setDraft(null)
            }
          }}
        />
      )}
      {/* 行尾时间在「创建时间」档读创建时刻，其余档读最近一轮的开始时刻（归档行读归档
          时刻）——与排序同一把尺子（见 grouping.ts 的 turnKey），否则会出现「排在第 3 条
          却显示比第 1 条更近」。等审批时换成「待审批」：状态点之外的第二通道，色弱也认得出
          （dsh 的 trailingLabel 同款做法）。 */}
      <span className="when">
        {dot === 'awaiting-approval'
          ? t('row.awaiting')
          : relativeTime(sort === 'created' ? session.createdAt : (session.archivedAt ?? turnKey(session)))}
      </span>

      {/* 行尾 hover 钮对齐旧界面：只剩归档/恢复一件事——重命名/分叉/复制都在右键菜单里。
          临时行（还没落盘）不给：归档要挪文件，这会儿文件还不存在。 */}
      <span className="row-actions" onClick={stop}>
        {unsaved ? null : archived ? (
          <button
            type="button"
            className="icon-btn"
            data-tip={t('row.restoreTip')}
            aria-label={t('menu.restore')}
            onClick={() => onRestore()}
          >
            <IconRefresh size={14} />
          </button>
        ) : (
          <button
            type="button"
            className="icon-btn"
            data-tip={t('menu.archive')}
            aria-label={t('menu.archive')}
            onClick={onArchive}
          >
            <IconArchive size={14} />
          </button>
        )}
      </span>
    </div>
  )
}

/** 一行里的用户消息：换行压成空格、超长截断（分叉选择列表用）。 */
function oneLine(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  const chars = Array.from(flat)
  return chars.length > 60 ? `${chars.slice(0, 60).join('')}…` : flat
}

/** 会话运行状态表（会话 jsonl 路径 → 状态）。 */
function readStates(snapshot: HostSnapshot | null): Record<string, SessionRunState> {
  const value = snapshot?.['sessionStates']
  return typeof value === 'object' && value !== null ? (value as Record<string, SessionRunState>) : {}
}

/** 当前正在看的那条会话（jsonl 绝对路径）。 */
function readCurrentPath(snapshot: HostSnapshot | null): string | null {
  const status = snapshot?.['status']
  if (typeof status !== 'object' || status === null) return null
  const path = (status as Record<string, unknown>)['sessionPath']
  return typeof path === 'string' ? path : null
}

function readLoading(snapshot: HostSnapshot | null): boolean {
  return snapshot?.['sessionsLoading'] === true
}

/** 当前会话的累计 token 用量（输入 + 输出；宿主没回过用量时 null）。
 *  页脚只把它当**触发器**用：本会话每笔请求后它都会变，靠它驱动「今日总用量」重读，
 *  读数本身不再显示在页脚（页脚已是今日口径，见 SidebarFooter）。 */
function readUsageTokens(snapshot: HostSnapshot | null): number | null {
  const status = snapshot?.['status']
  if (typeof status !== 'object' || status === null) return null
  const usage = (status as Record<string, unknown>)['usage']
  if (typeof usage !== 'object' || usage === null) return null
  const input = (usage as Record<string, unknown>)['inputTokens']
  const output = (usage as Record<string, unknown>)['outputTokens']
  if (typeof input !== 'number' || typeof output !== 'number') return null
  return input + output
}

/**
 * 「添加工作区」钮（旧界面工作区标题行的 ➕）：选目录 → **在那个目录里开一条会话**。
 *
 * 为什么不切目录（`switchCwd`）：切目录意味着重启宿主 + 整页重载（整个界面闪一下），
 * 而目录本来就只是会话的数据——选一个目录，等于「在这个目录开一条新会话」。
 * 浏览器里没有原生桥，给一句说明而不是无声无息。
 */
function AddWorkspaceButton({ onCreated }: { onCreated: (dir: string) => void }): ReactNode {
  const native = getHostNative()
  const pick = (): void => {
    if (!native.available) {
      toastErr(t('toast.addWorkspaceNeedsDesktop'))
      return
    }
    void (async () => {
      try {
        const dir = await native.invoke<string>('pickDirectory')
        if (typeof dir !== 'string' || dir === '') return
        onCreated(dir)
      } catch (reason) {
        toastErr(t('toast.openWorkspaceFailed', { message: reason instanceof Error ? reason.message : String(reason) }))
      }
    })()
  }
  return (
    <button
      type="button"
      className="icon-btn"
      data-tip={t('addWorkspace.tip')}
      aria-label={t('addWorkspace.label')}
      onClick={pick}
    >
      <IconPlus size={15} />
    </button>
  )
}

/**
 * 顶栏的「工作区打开组」（旧界面同款：文件夹主钮 + caret 下拉）：
 * 主钮直接开文件资源管理器；下拉里还有终端 / VS Code / 复制路径——全走原生桥
 * （`openWorkspace` 三个档 + clipboard），浏览器里没有桥就给一句说明。
 */
function WorkspaceOpenGroup(): ReactNode {
  const cwd = useHostSelector(readCwd)
  const native = getHostNative()
  const [menuOpen, setMenuOpen] = useState(false)
  /** 分组钮这一块：点外面判断「在不在里面」靠它。 */
  const groupRef = useRef<HTMLDivElement>(null)

  /*
   * 收起时机（2026-10-25 用户截图报障）：原来只靠一张 .menu-backdrop 接点击。
   * 那张遮罩是 fixed + z-index 40，与正文右上角的胶囊（.sp-host，也是 40）同层，
   * 而胶囊在 DOM 里更靠后——于是胶囊盖在遮罩上面，点它不收起菜单，反而把状态面板
   * 展开压在菜单上。遮罩还顺手吞掉了顶栏里其他按钮的点击（点插件钮 = 只收菜单，
   * 页面没动）。
   *
   * 改成两条事件：指针按下时，点到分组钮以外就收起（不拦事件，所以被点的那颗按钮
   * 照常干活）；Esc 也收起。用捕获阶段，别处 stopPropagation 也漏不掉。
   */
  useEffect(() => {
    if (!menuOpen) return undefined
    const onPointerDown = (event: PointerEvent): void => {
      if (event.target instanceof Node && groupRef.current?.contains(event.target) === true) return
      setMenuOpen(false)
    }
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key === 'Escape') setMenuOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown, true)
    }
  }, [menuOpen])

  const open = (kind: 'terminal' | 'explorer' | 'vscode'): void => {
    setMenuOpen(false)
    if (cwd === null) {
      toastErr(t('toast.noCwd'))
      return
    }
    if (!native.available) {
      toastErr(t('toast.needsDesktop'))
      return
    }
    void native
      // 第二个实参是**当前工作区**（= 当前会话的 cwd，与侧栏底部那一行同源）。不传的话
      // 桥那边只能拿「宿主进程的启动目录」——常驻多会话模型下两者经常不是同一个目录
      // （会话各有各的 cwd，见 desktop-dock 里那条注释），打开的就是别人家的目录。
      .invoke<{ ok: boolean; error?: string }>('openWorkspace', [kind, cwd])
      .then((result) => {
        if (result !== null && typeof result === 'object' && result.ok === false) {
          toastErr(t('toast.openFailed', { message: humanErrorLine(result.error ?? t('toast.noReason')) }))
        }
      })
      .catch((reason: unknown) => {
        toastErr(t('toast.openFailed', { message: humanErrorLine(reason) }))
      })
  }

  const copyPath = (): void => {
    setMenuOpen(false)
    if (cwd === null) return
    void navigator.clipboard.writeText(cwd).then(
      () => {
        toastOk(t('toast.pathCopied'))
      },
      () => {
        toastErr(t('toast.copyManual'))
      },
    )
  }

  return (
    <div className="ws-open" ref={groupRef}>
      <button
        type="button"
        className="ws-open-main"
        data-tip={t('ws.explorer')}
        aria-label={t('ws.explorer')}
        onClick={() => {
          open('explorer')
        }}
      >
        <IconFolderOpen size={16} />
      </button>
      <button
        type="button"
        className={`ws-open-caret${menuOpen ? ' on' : ''}`}
        data-tip={t('ws.more')}
        aria-label={t('ws.more')}
        aria-expanded={menuOpen}
        onClick={() => {
          setMenuOpen((current) => !current)
        }}
      >
        <IconChevronDown size={13} />
      </button>
      {menuOpen ? (
        <div className="row-menu ws-open-menu" role="menu">
          <button
            type="button"
            className="menu-item"
            onClick={() => {
              open('terminal')
            }}
          >
            <IconTerminal size={15} /> {t('ws.terminal')}
          </button>
          <button
            type="button"
            className="menu-item"
            onClick={() => {
              open('explorer')
            }}
          >
            <IconFolderOpen size={15} /> {t('ws.explorer')}
          </button>
          <button
            type="button"
            className="menu-item"
            onClick={() => {
              open('vscode')
            }}
          >
            <IconCode size={15} /> {t('ws.vscode')}
          </button>
          <div className="menu-sep" />
          <button type="button" className="menu-item" onClick={copyPath}>
            <IconCopy size={15} /> {t('ws.copyPath')}
          </button>
        </div>
      ) : null}
    </div>
  )
}
