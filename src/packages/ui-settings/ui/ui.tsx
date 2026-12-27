/**
 * 内置插件：设置面板（分区与字段都由宿主声明，壳照着画）。
 *
 * 形态照旧桌面端的设置弹窗（`.settings-mask` → `.settings` → `.settings-nav` + `.settings-main`，
 * 那一整套样式在 `legacy/views.css` 里现成），所以这一版**几乎不用新写样式**。入口是顶栏一颗
 * 齿轮钮；面板自己用 `position: fixed` 的遮罩浮在应用上（插件从哪个槽渲染都不影响 fixed 定位，
 * 所以不必给壳加一个"浮层槽"）。
 *
 * ## 分区从哪来（这一版的核心）
 *
 * 导航与字段渲染表**都来自宿主 `getSettingsSections()`**（只取 `builtin`），壳不硬编分区清单：
 * 宿主加一个内置分区、或某个插件声明 `inSettings`，导航里自动多一项。渲染分三类：
 *
 * - **声明式**（`fields` 非空）：走 {@link GenericFields}，text / number / select / switch /
 *   fact / rows / checks / info / button 九种控件 + `group` 组头，逐条对位旧桌面端的同名组件；
 *   `fact` 是只读一行（值来自 values，没有就占位），`rows` 是记录表（每行按 columns
 *   出输入框/下拉、可增删行，值是一组 `Record<string,string>`），`checks` 是分组多选
 *   （带边框滚动列表，值是选中项的 `value` 数组）；
 * - **结构化**（`custom: true`）：模型 / 模式 / 技能 / 归档 / 用量这五个由桌面端手画。这一版
 *   搬了**模式（预设）**与**模型**（模型只做只读端点 + 选默认模型，增删端点与写 key 被
 *   有意排除），其余给一条**诚实的说明**（说清去哪做、为什么壳里没有），不假装有界面；
 * - **虚拟页**：外观、交互与通知由壳自己画（只有界面偏好，宿主没有对应分区），各自成页；
 * - **分组与搜索**：导航按「基础设置 / Agent 能力 / 数据与统计 / 关于」分组，左栏搜索
 *   支持中英文、全拼与拼音首字母，定位到设置行后聚焦并高亮约 2 秒。
 *
 * ## 不列的分区（{@link HIDDEN_SECTIONS}）
 *
 * 宿主照旧发着**技能**分区，壳这里不列：技能中心已经是侧栏的独立整页（`plugins/skills`，
 * 与旧桌面端的 `SkillsView` 同构），设置里再摆一份开关是同一个功能的第二个入口（用户要求去掉）。
 * **运行日志**同理不列：日志级别与目录是排障参数，普通用户不该在设置里看见；它在插件中心那张
 * 卡的配置区与终端 `/settings` 里仍可改（用户要求隐藏）。
 * 宿主那两份分区留着有据——TUI 的设置浮层与冻结的旧桌面版还在消费同一张分区表。
 *
 * ## 并进别的页的分区（{@link EmbeddedSection} 与分区的 `parent`）
 *
 * 分区声明了 `parent` 就**不单独占导航**：父页末尾按 order 把它整块画出来，自带标题与
 * 说明，与父页原本的内容用一条发丝线隔开（「终端环境」「媒体显示」「额外工作区根」并进
 * 「通用」就是这么来的）。
 * 判定只认宿主给的声明和父分区是否存在，壳里不出现「终端环境」「tools-default」这类
 * 具体名字；读、写、按钮动作仍按子分区自己的 id 走，所以与它单独成页逐项等价。
 *
 * ## 壳自己加的一项：插件
 *
 * 旧桌面端把插件启停放在**独立的插件中心**（不在设置模态里）。壳里还没有插件中心，这一版
 * 把它并进设置导航（`plugins` 是个壳造的合成分区，宿主没有这个分区）——见 development-log 的诚实边界。
 *
 * 写入口的两条硬边界（与旧界面口径一致，不假装有按钮）：**装技能 / 装插件**要系统文件选择器 +
 * 往 `~/.dsc/` 写文件，属于供应链写入口（`installMarketSkill` / `setMarketSources` 与
 * `saveProvider` / `setProviderKey` 都在界面通道的排除清单里），壳里只说明去哪做。
 *
 * @module dsc-ui-shell/plugins/settings
 */
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import {
  IconActivity,
  IconArchive,
  IconChart,
  IconClose,
  IconGear,
  IconGitGraph,
  IconInfo,
  IconLayers,
  IconMic,
  IconPackage,
  IconPhone,
  IconSearch,
  IconSpark,
  IconTerminal,
  createT,
  setShellPage,
} from '@dsc/ui'
import {
  ACTIONS_SERVICE,
  createSignal,
  defineUiPlugin,
  getHostNative,
  useHostChannel,
  useService,
  type ActionsHandle,
  type PairShareData,
  type SettingsField,
  type SettingsMutation,
  type SettingsSectionView,
  type SettingsValue,
  type SettingsValues,
} from '@dsc/ui'
import { PresetsGroup } from './presets'
import { ModelsGroup } from './models'
import { UsageGroup } from './usage'
import { ArchiveGroup } from './archive'
import { LocalAsrPanel } from './local-asr'
import { WorktreesGroup } from './worktrees'
import { PairModal, type PairRegenerateResult } from './pair-modal'
import { VoiceDeviceRow } from './voice-device'
import { AppearancePage, InteractionPage } from './appearance'
import { SearchDialog } from './search-dialog'
import { SearchRow, SearchTargetContext, type SearchTarget } from './search-target'
import {
  fieldSearchDescription,
  fieldSearchLabel,
  searchRowId,
  type SettingsSearchEntry,
  type SettingsSearchResult,
} from './search'
// 基元从平台种子（`@dsc/ui-primitives`）取：与壳内部同一份实现，不再内联（E6）。
import {
  Presence,
  Select,
  Skeleton,
  SkeletonText,
  UpdateDialog,
  errText as text,
  humanErrorText,
  useDialogFocus,
} from '@dsc/ui-primitives'
// 本包自己的中英对照：`locale/ui.zh.json` 是语义真源（中文原文），`ui.en.json` 是译本。
import zh from '../locale/ui.zh.json'
import en from '../locale/ui.en.json'

/** 本包的取词器：语言由启动图的 `host.language` 决定（见 `@dsc/ui` 的 `createT`）。 */
const t = createT({ zh, en })

/** 中英字典按普通对象读（虚拟页面的搜索索引同时收中英文名称）。 */
const zhText = zh as Record<string, string>
const enText = en as Record<string, string>

/** 导航分组 id。 */
type NavGroupId = 'basics' | 'agent' | 'data' | 'about'

/** 导航分组（顺序即渲染顺序）。标题直接在这里取词，本地化闸才能看见每个键。 */
const NAV_GROUPS: readonly { id: NavGroupId; title: string }[] = [
  { id: 'basics', title: t('settings.ui.group.basics') },
  { id: 'agent', title: t('settings.ui.group.agent') },
  { id: 'data', title: t('settings.ui.group.data') },
  { id: 'about', title: t('settings.ui.group.about') },
]

/** 分组顺序（排序用）。 */
const NAV_GROUP_ORDER: readonly NavGroupId[] = NAV_GROUPS.map((group) => group.id)

/** 前端虚拟页面 id：不在宿主分区表里，由设置页自己画。 */
const VIRTUAL_PAGE_IDS: ReadonlySet<string> = new Set(['appearance', 'interaction'])

/** 宿主分区的默认归组；不认识的插件分区落进「基础设置」避免从导航消失。 */
const SECTION_GROUP: Readonly<Record<string, NavGroupId>> = {
  general: 'basics',
  tui: 'basics',
  remote: 'basics',
  models: 'agent',
  presets: 'agent',
  voice: 'agent',
  'local-asr': 'agent',
  'live-computer': 'agent',
  'media-gen': 'agent',
  ocr: 'agent',
  usage: 'data',
  archive: 'data',
  worktrees: 'data',
  about: 'about',
}

/** 已知页面的展示顺序（同一分组内小者在前；其它插件分区按宿主 order 排在后面）。 */
const NAV_RANK: Readonly<Record<string, number>> = {
  general: 0,
  appearance: 1,
  tui: 2,
  remote: 3,
  models: 10,
  presets: 11,
  voice: 12,
  'local-asr': 13,
  'live-computer': 14,
  interaction: 15,
  usage: 20,
  archive: 21,
  worktrees: 22,
  about: 30,
}

/** 面板导航里的一项（宿主分区 + 壳自己的虚拟页，统一成同一个形状）。 */
interface NavItem {
  id: string
  title: string
  subtitle?: string
  group: NavGroupId
}

/** 虚拟页面的搜索行声明（rowId 与页面里 SearchRow 的 id 一一对应）。 */
interface VirtualSearchRowDef {
  rowId: string
  labelKey: string
  helpKey: string
}

/** 两页虚拟页面：导航项 + 搜索索引里的固定行。 */
const VIRTUAL_PAGES: readonly (NavItem & {
  titleKey: string
  subtitleKey: string
  rows: readonly VirtualSearchRowDef[]
})[] = [
  {
    id: 'appearance',
    group: 'basics',
    title: t('settings.section.appearance.title'),
    subtitle: t('settings.section.appearance.subtitle'),
    titleKey: 'settings.section.appearance.title',
    subtitleKey: 'settings.section.appearance.subtitle',
    rows: [
      { rowId: 'appearance:theme', labelKey: 'settings.ui.theme', helpKey: 'settings.ui.themeHelp' },
      {
        rowId: 'appearance:textFontFamily',
        labelKey: 'settings.ui.fontFamily.text.label',
        helpKey: 'settings.ui.fontFamily.text.help',
      },
      {
        rowId: 'appearance:codeFontFamily',
        labelKey: 'settings.ui.fontFamily.code.label',
        helpKey: 'settings.ui.fontFamily.code.help',
      },
      { rowId: 'appearance:fontSize', labelKey: 'settings.ui.fontSize', helpKey: 'settings.ui.fontSizeHelp' },
      { rowId: 'appearance:density', labelKey: 'settings.ui.density', helpKey: 'settings.ui.densityHelp' },
      {
        rowId: 'appearance:motionAnimations',
        labelKey: 'settings.ui.motion.animations',
        helpKey: 'settings.ui.motion.animationsHelp',
      },
      {
        rowId: 'appearance:motionStarfield',
        labelKey: 'settings.ui.motion.starfield',
        helpKey: 'settings.ui.motion.starfieldHelp',
      },
    ],
  },
  {
    id: 'interaction',
    group: 'agent',
    title: t('settings.section.interaction.title'),
    subtitle: t('settings.section.interaction.subtitle'),
    titleKey: 'settings.section.interaction.title',
    subtitleKey: 'settings.section.interaction.subtitle',
    rows: [
      { rowId: 'interaction:processFold', labelKey: 'settings.ui.fold.label', helpKey: 'settings.ui.fold.help' },
      {
        rowId: 'interaction:collapseTiming',
        labelKey: 'settings.ui.collapseTiming.label',
        helpKey: 'settings.ui.collapseTiming.help',
      },
      {
        rowId: 'interaction:foldedReplies',
        labelKey: 'settings.ui.foldedReplies.label',
        helpKey: 'settings.ui.foldedReplies.help',
      },
      { rowId: 'interaction:tools', labelKey: 'settings.ui.tools.label', helpKey: 'settings.ui.tools.help' },
      {
        rowId: 'interaction:notifySound',
        labelKey: 'settings.ui.notifySound.label',
        helpKey: 'settings.ui.notifySound.help',
      },
      {
        rowId: 'interaction:notifyVariant',
        labelKey: 'settings.ui.notifyVariant.label',
        helpKey: 'settings.ui.notifyVariant.help',
      },
      {
        rowId: 'interaction:notifyBackground',
        labelKey: 'settings.ui.notifyBackground.label',
        helpKey: 'settings.ui.notifyBackground.help',
      },
    ],
  },
]

/** 虚拟页面的导航项（标题与副标题走本地化）。 */
const VIRTUAL_NAV_ITEMS: readonly NavItem[] = VIRTUAL_PAGES.map(({ id, title, subtitle, group }) => ({
  id,
  title,
  subtitle,
  group,
}))

/**
 * 壳不列的分区（宿主发着、这里按 id 滤掉）。
 *
 * - `skills`：技能中心已经是侧栏的独立整页（`plugins/skills`），设置里再来一份开关是
 *   同一个功能的第二个入口。
 * - `log`：日志级别、目录与三个上限属于排障参数，普通用户不该在设置里看见。分区照旧注册着，
 *   插件中心「运行日志」那张卡的配置区与终端 `/settings` 都还能改。
 *
 * 只滤这一处（导航与选中项查找都过它），**不动宿主的分区表**：TUI 的设置浮层与冻结的
 * 旧桌面版消费的是同一张表，宿主少一个分区等于悄悄改了另外两个界面。
 */
const HIDDEN_SECTIONS: ReadonlySet<string> = new Set(['skills', 'log'])

/**
 * 被并进父页的分区（父页 id → 子分区，按宿主给的 order 先后）。
 *
 * 只认两件事：分区声明了 `parent`、且那个父分区确实在清单里。父分区不存在（被停用或删掉）
 * 就退回独立分区——不能因为一条悬空的 parent 把内容藏进一个不存在的页。成环（A→B→A）
 * 同样退回独立分区：宁可多一格导航，也不让内容消失。
 */
function embeddedByPage(all: SettingsSectionView[]): Map<string, SettingsSectionView[]> {
  const byId = new Map(all.map((section) => [section.id, section]))
  const pages = new Map<string, SettingsSectionView[]>()
  for (const section of all) {
    if (section.parent === undefined) continue
    const page = pageOf(byId, section.id)
    if (page === section.id) continue
    const list = pages.get(page)
    if (list === undefined) pages.set(page, [section])
    else list.push(section)
  }
  return pages
}

/** 沿 parent 链走到最上面那一页；链断了或成环就停住（停在谁身上就由谁显示）。 */
function pageOf(byId: ReadonlyMap<string, SettingsSectionView>, id: string): string {
  let current = byId.get(id)
  const seen = new Set<string>()
  while (current !== undefined && current.parent !== undefined && !seen.has(current.id)) {
    seen.add(current.id)
    const parent = byId.get(current.parent)
    if (parent === undefined) break
    current = parent
  }
  return current?.id ?? id
}

/**
 * 导航图标：照旧桌面端 `SettingsModal.sectionIcon` 的映射，没列的落回齿轮。
 *
 * 只按分区 id 认，不按标题——标题可改，改标题不该换图标。
 */
function sectionIcon(id: string): ReactNode {
  const size = 15
  if (id === 'appearance') return <IconSpark size={size} />
  if (id === 'tui') return <IconTerminal size={size} />
  if (id === 'models') return <IconPackage size={size} />
  if (id === 'presets') return <IconLayers size={size} />
  if (id === 'voice' || id === 'local-asr') return <IconMic size={size} />
  if (id === 'interaction') return <IconActivity size={size} />
  if (id === 'archive') return <IconArchive size={size} />
  if (id === 'usage') return <IconChart size={size} />
  if (id === 'worktrees') return <IconGitGraph size={size} />
  if (id === 'remote') return <IconPhone size={size} />
  if (id === 'about') return <IconInfo size={size} />
  return <IconGear size={size} />
}

/** 面板的开合（模块级：入口钮与面板是两个槽条目，得共享同一份状态）。 */
const settingsOpen = createSignal(false)
function setSettingsOpen(next: boolean): void {
  settingsOpen.set(next)
}

/**
 * `rows` 字段的值表：宿主给的是 `Record<string,string>[]`，但旧宿主 / 插件实现可能给别的
 * 形状（字符串、null、数组里混进非对象）。这里统一收成安全的记录数组，界面永远不崩。
 */
function rowValuesOf(value: SettingsValue | undefined): Record<string, string>[] {
  if (!Array.isArray(value)) return []
  return value.filter((entry): entry is Record<string, string> => typeof entry === 'object' && entry !== null && !Array.isArray(entry))
}

/**
 * `checks` 字段的选中值表：契约说好是 `string[]`，但旧宿主 / 手改过的值可能是别的形状
 * （没给、给了字符串、混进非字符串）。这里统一收成安全的字符串数组——界面永远不崩，
 * 也不把「没认出来的值」当成选中项画出来（它在界面上不可见，留着会让人以为选不上）。
 */
function checkValuesOf(value: SettingsValue | undefined): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((entry): entry is string => typeof entry === 'string')
}

/** `checks` 字段的声明形状（分组清单那一段），渲染时要往末尾追加一组「清单外的已选值」。 */
type ChecksFieldSpec = Extract<SettingsField, { type: 'checks' }>

/**
 * `fact` 行的展示文本：只读值只认标量；宿主塞了对象/数组就给空串（别画成 `[object Object]`）。
 */
function scalarTextOf(value: SettingsValue | undefined): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return ''
}

/** 改表里某一格：返回新数组（不改原数组，React 状态才认得出变化）。 */
function withCellValue(rows: Record<string, string>[], rowIndex: number, column: string, value: string): Record<string, string>[] {
  return rows.map((record, index) => (index === rowIndex ? { ...record, [column]: value } : record))
}

/** 校验列的 `pattern`（字符串）：正则写坏了按通过处理（宿主那边还会再校验一次）。 */
function matchesPattern(pattern: string, value: string): boolean {
  try {
    return new RegExp(pattern).test(value)
  } catch {
    return true
  }
}

/**
 * 待跳转的分区（`shell.settings.open` 事件带来的 `detail.section`）。
 *
 * 为什么放模块级：面板住在顶栏 `shell.header` 槽里，整页模式（Super Agent / 实时看屏 /
 * 插件中心…）下顶栏不渲染、面板组件整个卸载；用户从底部用户菜单点「使用统计」时只能
 * 先由永远在线的插件监听把页面切回对话、把 open 置真，等面板挂载后再消费这一格。
 */
let pendingSection: string | null = null

export default defineUiPlugin({
  name: t('settings.app.title'),
  apply(ui) {
    // 入口在侧栏底部用户条展开的菜单（使用统计 / 设置），不在顶栏。
    // 监听挂在这里而不是组件里：整页模式下组件没挂载，事件不能丢。
    const onOpenRequest = (event: Event): void => {
      const section = (event as CustomEvent<{ section?: string }>).detail?.section
      if (typeof section === 'string' && section !== '' && !HIDDEN_SECTIONS.has(section)) {
        pendingSection = section
      }
      setSettingsOpen(true)
      // 整页模式顶栏不渲染（面板住在 shell.header 槽里）：先回对话页让面板挂载。
      setShellPage(null)
    }
    window.addEventListener('shell.settings.open', onOpenRequest)
    const offPanel = ui.slots.register('shell.header', { id: 'settings.panel', order: 31 }, SettingsPanel)
    return () => {
      window.removeEventListener('shell.settings.open', onOpenRequest)
      if (typeof offPanel === 'function') offPanel()
    }
  },
})

/**
 * 挂到壳的根级浮层挂点（`index.html` 的 `#dsc-overlay-root`）。
 *
 * 设置面板登记在 `shell.header` 槽里，DOM 是 `.topbar` 的子孙；浮动顶栏建了自己的
 * 层叠上下文，遮罩的 `--dsc-z-backdrop` 会被锁在顶栏里，反而被 z-index 30 的输入区压住。
 * 单元测试直接渲染面板时没有这个挂点，退回原地渲染。
 */
function withOverlay(node: ReactNode): ReactNode {
  const host = typeof document === 'undefined' ? null : document.getElementById('dsc-overlay-root')
  return host === null ? node : createPortal(node, host)
}

/** 面板本体：遮罩 + 左导航 + 右分区。导航项与字段表都来自宿主。 */
function SettingsPanel(): ReactNode {
  const open = useSettingsOpen()
  const channel = useHostChannel()
  const [sections, setSections] = useState<SettingsSectionView[] | null>(null)
  const [active, setActive] = useState('')
  const [loadError, setLoadError] = useState('')
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchTarget, setSearchTarget] = useState<SearchTarget | null>(null)
  const searchSeq = useRef(0)
  const searchTriggerRef = useRef<HTMLButtonElement | null>(null)
  // 弹层焦点：打开移进来、Tab 在面板内循环、Esc 关、关掉还回来源（原来只有 Esc）。
  const dialog = useDialogFocus(open, () => {
    setSettingsOpen(false)
  })

  // 面板已挂载时经事件开门（并在打开瞬间跳到指定分区，缺省留在原地）。
  useEffect(() => {
    const onOpen = (event: Event): void => {
      setSettingsOpen(true)
      setSearchOpen(false)
      const section = (event as CustomEvent<{ section?: string }>).detail?.section
      if (typeof section === 'string' && section !== '' && !HIDDEN_SECTIONS.has(section)) {
        pendingSection = null
        setActive(section)
        setSearchTarget(null)
      }
    }
    window.addEventListener('shell.settings.open', onOpen)
    return () => window.removeEventListener('shell.settings.open', onOpen)
  }, [])

  // 面板刚从整页模式切回来挂载时消费插件监听留下的待跳转分区。
  useEffect(() => {
    if (!open || pendingSection === null) return
    const section = pendingSection
    pendingSection = null
    if (!HIDDEN_SECTIONS.has(section)) {
      setActive(section)
      setSearchOpen(false)
      setSearchTarget(null)
    }
  }, [open])

  // 面板关闭时把弹层里的临时状态一起收掉，下次打开不会停在搜索框或旧高亮上。
  useEffect(() => {
    if (open) return
    setSearchOpen(false)
    setSearchTarget(null)
  }, [open])

  /**
   * 取一次分区清单（含各分区的字段）。
   *
   * 什么时候取：打开设置面板时（读者会改插件启停，分区会变），以及**换过配置文件之后**
   * ——那一行的路径与「恢复默认」按钮都随活动配置变，不重取的话用户会看到换完还是老路径。
   */
  const loadSections = useCallback((): void => {
    setLoadError('')
    void channel
      .invoke<SettingsSectionView[]>('getSettingsSections')
      .then((all) => {
        const list = all.filter((section) => section.builtin)
        setSections(list)
        setActive((current) =>
          VIRTUAL_PAGE_IDS.has(current) || list.some((item) => item.id === current) ? current : (list[0]?.id ?? ''),
        )
      })
      .catch((error: unknown) => {
        setSections([])
        setLoadError(humanErrorText(error).text)
      })
  }, [channel])

  // 每次打开重取分区清单（读者会改插件启停，分区会变）。
  // 插件贡献的分区不进设置：它们的配置就地画在插件中心的详情页里（对照 dsh），
  // 所以这里只取 builtin——与旧桌面端同一条过滤。
  useEffect(() => {
    if (!open) return
    loadSections()
  }, [open, loadSections])

  // 分区清单常驻取一次：命令面板要列「设置 · 通用」这些跳转，用户还没开过设置也得有。
  // 只补第一次（sections === null），之后的刷新仍归上面那条「每次打开重取」。
  useEffect(() => {
    if (sections === null) loadSections()
  }, [sections, loadSections])

  const byId = useMemo(() => new Map((sections ?? []).map((section) => [section.id, section])), [sections])
  // 并进父页的分区不再单独占导航：它们的内容由父页那一段整块画出来。
  const pages = useMemo(() => embeddedByPage(sections ?? []), [sections])
  // 导航 = 宿主内置分区（减去 HIDDEN_SECTIONS 与并进父页的子分区）+ 两个虚拟页（外观 / 交互与通知）。
  // 按参考分组排：基础设置 / Agent 能力 / 数据与统计 / 关于；同组内按稳定顺序排。
  const nav = useMemo<NavItem[]>(() => {
    const hostOrder = new Map((sections ?? []).map((section) => [section.id, section.order] as const))
    const hostNav: NavItem[] = (sections ?? [])
      .filter((section) => !HIDDEN_SECTIONS.has(section.id))
      .filter((section) => pageOf(byId, section.id) === section.id)
      .map((section) => ({
        id: section.id,
        title: section.title,
        ...(section.subtitle === undefined ? {} : { subtitle: section.subtitle }),
        group: SECTION_GROUP[section.id] ?? 'basics',
      }))
    const all = [...hostNav, ...VIRTUAL_NAV_ITEMS]
    const rankOf = (id: string): number => NAV_RANK[id] ?? 100 + (hostOrder.get(id) ?? 0)
    all.sort((left, right) => {
      const groupDiff = NAV_GROUP_ORDER.indexOf(left.group) - NAV_GROUP_ORDER.indexOf(right.group)
      if (groupDiff !== 0) return groupDiff
      return rankOf(left.id) - rankOf(right.id)
    })
    return all
  }, [byId, sections])
  const navGroups = useMemo(
    () =>
      NAV_GROUPS.map((group) => ({
        id: group.id,
        title: group.title,
        items: nav.filter((item) => item.group === group.id),
      })).filter((group) => group.items.length > 0),
    [nav],
  )

  // 搜索索引：页面 + 声明式字段 + 虚拟页面的固定行；不索引动态资源与配置值。
  const searchEntries = useMemo<SettingsSearchEntry[]>(() => {
    const entries: SettingsSearchEntry[] = []
    const groupTitleOf = (group: NavGroupId): string =>
      NAV_GROUPS.find((item) => item.id === group)?.title ?? t('settings.ui.group')
    const addFieldEntries = (page: NavItem, section: SettingsSectionView, sectionLabel: string): void => {
      section.fields.forEach((field, index) => {
        const label = fieldSearchLabel(field)
        if (label === '') return
        const description = fieldSearchDescription(field)
        const rowId = searchRowId(section.id, field, index)
        entries.push({
          key: `${page.id}::${rowId}`,
          pageId: page.id,
          rowId,
          label,
          ...(description === '' ? {} : { description }),
          sectionLabel,
          kind: 'setting',
        })
      })
    }
    for (const item of nav) {
      const group = groupTitleOf(item.group)
      const virtual = VIRTUAL_PAGES.find((page) => page.id === item.id)
      if (virtual !== undefined) {
        const zhLabel = zhText[virtual.titleKey] ?? item.title
        const enLabel = enText[virtual.titleKey] ?? zhLabel
        const zhDesc = zhText[virtual.subtitleKey] ?? item.subtitle ?? ''
        const enDesc = enText[virtual.subtitleKey] ?? zhDesc
        entries.push({
          key: item.id,
          pageId: item.id,
          label: item.title,
          ...(item.subtitle === undefined ? {} : { description: item.subtitle }),
          sectionLabel: group,
          kind: 'page',
          altLabels: [zhLabel, enLabel],
          altDescriptions: [zhDesc, enDesc].filter((text) => text !== ''),
        })
        for (const row of virtual.rows) {
          const label = t(row.labelKey)
          const help = t(row.helpKey)
          entries.push({
            key: `${item.id}::${row.rowId}`,
            pageId: item.id,
            rowId: row.rowId,
            label,
            ...(help === '' ? {} : { description: help }),
            sectionLabel: item.title,
            kind: 'setting',
            altLabels: [zhText[row.labelKey] ?? label, enText[row.labelKey] ?? label],
            altDescriptions: [zhText[row.helpKey] ?? help, enText[row.helpKey] ?? help].filter((text) => text !== ''),
          })
        }
        continue
      }
      const section = byId.get(item.id)
      if (section === undefined) continue
      entries.push({
        key: item.id,
        pageId: item.id,
        label: item.title,
        ...(item.subtitle === undefined ? {} : { description: item.subtitle }),
        sectionLabel: group,
        kind: 'page',
      })
      if (section.custom) continue
      addFieldEntries(item, section, item.title)
      for (const child of pages.get(item.id) ?? []) {
        addFieldEntries(item, child, `${item.title} · ${child.title}`)
      }
    }
    return entries
  }, [byId, nav, pages])

  const closeSearch = useCallback((): void => {
    setSearchOpen(false)
    searchTriggerRef.current?.focus()
  }, [])
  const selectSearchResult = (result: SettingsSearchResult): void => {
    setSearchOpen(false)
    setActive(result.pageId)
    if (result.rowId === undefined) {
      setSearchTarget(null)
      return
    }
    searchSeq.current += 1
    setSearchTarget({ pageId: result.pageId, rowId: result.rowId, seq: searchSeq.current })
  }

  // 每个分区登记一条动作（动作表见 @dsc/ui 的 UiAction）：设置页的跳转目标由设置自己
  // 声明，命令面板不再手抄一份分区表——宿主多一个分区，面板自动多一行。
  const actions = useService<ActionsHandle>(ACTIONS_SERVICE)
  useEffect(() => {
    if (actions === undefined || sections === null) return undefined
    return actions.register(
      'settings',
      nav.map((item) => ({
        id: `settings.${item.id}`,
        label: t('settings.ui.jumpLabel', { title: item.title }),
        ...(item.subtitle === undefined ? {} : { hint: item.subtitle }),
        group: t('settings.ui.group'),
        keywords: [t('settings.app.title'), 'settings', item.id],
        run: () => {
          setActive(item.id)
          setSearchTarget(null)
          setSettingsOpen(true)
        },
      })),
    )
  }, [actions, nav, sections])

  // active 可能指到一个「并进父页」的分区（命令面板或侧栏事件带过来的历史 id）：
  // 先按清单找到它，再沿 parent 链落到真正要画的那一页。虚拟页面（外观 / 交互与通知）
  // 不在宿主分区表里，直接就是 pageId。
  const picked = VIRTUAL_PAGE_IDS.has(active)
    ? undefined
    : (sections ?? []).find((item) => item.id === active && !HIDDEN_SECTIONS.has(item.id))
  const pageId = VIRTUAL_PAGE_IDS.has(active) ? active : picked === undefined ? '' : pageOf(byId, picked.id)
  const section = pageId === '' ? undefined : byId.get(pageId)
  const head = nav.find((item) => item.id === pageId)

  return withOverlay(
    <Presence show={open}>
      {(leaving) => (
    <div
      className="settings-mask"
      data-leaving={leaving ? '1' : undefined}
      onMouseDown={(event) => {
        // 只有点在遮罩本身上才关（点面板里面不关）。
        if (event.target === event.currentTarget) setSettingsOpen(false)
      }}
    >
      <SearchTargetContext.Provider value={{ target: searchTarget }}>
      <div className="settings" role="dialog" aria-modal="true" aria-label={t('settings.ui.dialogAria')} ref={dialog.ref}>
        <nav className="settings-nav">
          <div className="settings-nav-head">{t('settings.app.title')}</div>
          <button
            ref={searchTriggerRef}
            type="button"
            className="settings-search-trigger"
            aria-label={t('settings.ui.search.trigger')}
            onClick={() => {
              setSearchOpen(true)
            }}
          >
            <IconSearch size={15} />
            <span>{t('settings.ui.search.trigger')}</span>
          </button>
          <div className="settings-nav-groups">
            {navGroups.map((group) => (
              <div
                key={group.id}
                className="settings-nav-group"
                role="group"
                aria-labelledby={`settings-nav-group-${group.id}`}
              >
                <div id={`settings-nav-group-${group.id}`} className="settings-nav-group-title">
                  {group.title}
                </div>
                {group.items.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className={`settings-nav-item${item.id === pageId ? ' on' : ''}`}
                    data-tip={item.subtitle ?? item.title}
                    onClick={() => {
                      setActive(item.id)
                      setSearchTarget(null)
                    }}
                  >
                    {sectionIcon(item.id)}
                    <span className="label">{item.title}</span>
                  </button>
                ))}
              </div>
            ))}
          </div>
          {sections !== null && sections.length === 0 ? (
            <div className="settings-nav-empty">{loadError === '' ? t('settings.ui.noSections') : t('settings.ui.sectionsFailed', { message: loadError })}</div>
          ) : null}
          <div className="settings-nav-foot">{t('settings.app.title')}</div>
        </nav>
        <div className="settings-main">
          <div className="settings-head">
            <div className="settings-head-text dsc-settings-page-in" key={pageId}>
              <h2>{head?.title ?? t('settings.app.title')}</h2>
              {head?.subtitle === undefined ? null : <p>{head.subtitle}</p>}
            </div>
            <button
              type="button"
              className="icon-btn"
              title={t('settings.ui.closeTip')}
              aria-label={t('settings.ui.close')}
              onClick={() => {
                setSettingsOpen(false)
              }}
            >
              <IconClose size={16} />
            </button>
          </div>
          {/* 模型分区要的是「两栏各自滚」（左端点列表 + 右详情，见 legacy/views.css 的
              模型分区那一段）：给正文加一个 fill 类，取消整页滚动、让子元素吃满高度。
              其余分区照旧从上往下堆、整页滚。 */}
          <div
            key={pageId}
            className={`settings-body dsc-settings-page-in${pageId === 'models' ? ' settings-body-fill' : ''}`}
          >
            {active === '' ? (
              loadError === '' ? (
                // 数据还没回来：画骨架而不是一行灰字（P0-2）。高度按真实分区估：
                // 标题 + 一句副标题 + 两组字段，读完不会"先缩后弹"。
                <div className="settings-loading" role="status" aria-label={t('settings.ui.loadingAria')}>
                  <div className="settings-loading-head">
                    <Skeleton width={168} height={17} radius={5} />
                    <Skeleton width={300} height={11} />
                  </div>
                  <SkeletonText lines={4} />
                  <SkeletonText lines={2} widths={['100%', '48%']} />
                </div>
              ) : (
                <div className="settings-empty">{t('settings.ui.sectionsFailed', { message: loadError })}</div>
              )
            ) : pageId === '' ? (
              <div className="settings-empty">{t('settings.ui.sectionsFailed', { message: loadError === '' ? t('settings.ui.unknownSection') : loadError })}</div>
            ) : pageId === 'appearance' ? (
              <AppearancePage />
            ) : pageId === 'interaction' ? (
              <InteractionPage />
            ) : section === undefined ? (
              <div className="settings-empty">{t('settings.ui.sectionsFailed', { message: loadError === '' ? t('settings.ui.unknownSection') : loadError })}</div>
            ) : section.custom ? (
              <CustomSection
                section={section}
                onChanged={loadSections}
                onClose={() => setSettingsOpen(false)}
              />
            ) : (
              // 权限那几项（permissionPreset / policy / reviewer）在宿主侧就是普通 select 字段
              // （见 `src/packages/settings/index.ts` 的 general 分区），走这套通用渲染即可，
              // 壳不为它们开特例——所以这一版设置页对新权限契约无改动。
              <GenericFields
                key={section.id}
                section={section}
                onChanged={loadSections}
                onConfigFileChanged={loadSections}
                extra={
                  <>
                    {/* 并进这一页的分区：壳只认宿主声明，不认得具体是哪个插件。
                        写回之后重取一次分区清单——检测结果这类由 fields() 现算的内容要跟着刷新。 */}
                    {(pages.get(section.id) ?? []).map((child) => (
                      <EmbeddedSection
                        key={child.id}
                        section={child}
                        onChanged={loadSections}
                        onClose={() => setSettingsOpen(false)}
                      />
                    ))}
                  </>
                }
              />
            )}
          </div>
        </div>
      </div>
      <SearchDialog
        open={searchOpen}
        entries={searchEntries}
        onSelect={selectSearchResult}
        onClose={closeSearch}
      />
      </SearchTargetContext.Provider>
    </div>
      )}
    </Presence>,
  )
}

/**
 * 声明式分区：把 `section.fields` 画出来，改动即时写回宿主。
 *
 * 逐条对位旧桌面端 `SettingsModal.GenericFields`（同一套 class、同一条提交时机：
 * 下拉/开关**选了就写**，文本框**失焦或回车才写**——避免边打字边写盘）。差异只有两处，
 * 都记在 development-log：控件的成功/失败回执走分区底部的行内说明（旧界面走全局 Toast），
 * 下拉用原生 `<select>`（旧界面是自绘的 `Select` 组件）。
 */
function GenericFields({
  section,
  extra,
  onChanged,
  onConfigFileChanged,
}: {
  section: SettingsSectionView
  extra?: ReactNode
  /**
   * 保存或按钮动作成功后调一次。并进父页的分区与顶层声明式分区都用它重取分区清单：
   * 「检测结果」这类内容住在 fields() 里（每次投影现算），不重取就还是旧的那一行。
   */
  onChanged?(): void
  /** 换过配置文件之后调一次：那一行的路径与「恢复默认」按钮都随活动配置变，得重取分区清单。 */
  onConfigFileChanged?(): void
}): ReactNode {
  const channel = useHostChannel()
  const [values, setValues] = useState<SettingsValues>({})
  const [draft, setDraft] = useState<Record<string, string>>({})
  const [note, setNote] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null)
  /**
   * 挂着的「手机连接」弹窗：宿主动作带回配对数据时打开，关掉置空。
   * 连触发它的动作名一起记下来——弹窗里的「重新生成」要再调一次同一个动作。
   */
  const [pair, setPair] = useState<{ action: string; data: PairShareData } | null>(null)
  /**
   * 挂着的「更新」弹窗：桌面窗口里点「检查更新」时打开（检查、下载、安装都在主进程，
   * 弹窗只画状态）。浏览器页签没有原生桥，仍走宿主动作那条老路。
   */
  const [updateOpen, setUpdateOpen] = useState(false)

  useEffect(() => {
    setDraft({})
    setNote(null)
    let alive = true
    void channel
      .invoke<SettingsValues>('getSectionValues', [section.id])
      .then((next) => {
        if (alive) setValues(next)
      })
      .catch((error: unknown) => {
        if (alive) setNote({ tone: 'error', text: t('settings.ui.loadFailed', { message: text(error) }) })
      })
    return () => {
      alive = false
    }
  }, [channel, section.id])

  /** 值可能被宿主改写（非法值被夹取），写完回读一次。 */
  const reload = (): void => {
    void channel
      .invoke<SettingsValues>('getSectionValues', [section.id])
      .then(setValues)
      .catch(() => undefined)
  }

  const commit = (key: string, value: SettingsValue): void => {
    setNote(null)
    void channel
      .invoke<SettingsMutation>('setSettingValue', [section.id, key, value])
      .then((result) => {
        if (!result.ok) {
          setNote({ tone: 'error', text: t('settings.ui.saveFailed', { message: result.error }) })
          return
        }
        if (result.notice !== undefined) setNote({ tone: 'ok', text: result.notice })
        reload()
        onChanged?.()
      })
      .catch((error: unknown) => {
        setNote({ tone: 'error', text: t('settings.ui.saveFailed', { message: text(error) }) })
      })
  }

  /**
   * 把一条链接交给系统浏览器。壳里没有原生桥（浏览器页签 / 远程页）时如实说明去哪做，
   * 不要静默什么都不发生。
   */
  const openExternal = (url: string): void => {
    const native = getHostNative()
    if (!native.available) {
      setNote({ tone: 'error', text: t('settings.ui.openLinkNoBridge') })
      return
    }
    void native.invoke('openExternal', [url]).catch((error: unknown) => {
      setNote({ tone: 'error', text: t('settings.ui.openLinkFailed', { message: text(error) }) })
    })
  }

  const act = (action: string): void => {
    setNote(null)
    void channel
      .invoke<SettingsMutation>('runSettingAction', [section.id, action])
      .then((result) => {
        if (!result.ok) {
          setNote({ tone: 'error', text: t('settings.ui.opFailed', { message: result.error }) })
          return
        }
        // 回执除了 `notice` 还可能带一份结构化载荷，三种各走各的出口：
        //   - 配对码：它是「要一直看得见」的东西，开弹窗画码（一行说明一闪就没了，
        //     用户错过就得重新生成，而重新生成又会作废上一张）；
        //   - 新版可装：说明走行内提示，旁边就地给一颗「立即更新」（下载与安装由桌面
        //     主进程做，见 ui-layout/update-button.tsx 与 desktop/electron/main/update.ts）；
        //   - 只有发布页（挑不出安装器）：说明照走，页面交给系统浏览器。
        const data = result.data
        if (data?.kind === 'pair-code') {
          setPair({ action, data })
        } else {
          if (result.notice !== undefined) setNote({ tone: 'ok', text: result.notice })
          if (data?.kind === 'url') openExternal(data.url)
          // `kind: 'update'` 只在没有原生桥时走到这里（桌面窗口在按钮那一步就开了更新弹窗）：
          // 浏览器页签装不了，补一句「去桌面版」，不摆一颗按下去只会说「没有原生桥」的按钮。
          if (data?.kind === 'update') {
            setNote({ tone: 'ok', text: t('settings.ui.updateDesktopOnly') })
          }
        }
        reload()
        onChanged?.()
      })
      .catch((error: unknown) => {
        setNote({ tone: 'error', text: t('settings.ui.opFailed', { message: text(error) }) })
      })
  }

  /**
   * 换一份配置文件用（设置 → 通用「配置文件」那一行的「更换」/「恢复默认」）。
   *
   * 两步都是原生桥上的活：先弹系统文件对话框拿路径（用户取消就什么都不做），再让宿主
   * 把这条路径设为活动配置（宿主会校验：绝对路径 / 读得了 / 是能解析的 YAML / 有 providers，
   * 不过就拒绝并给出原因）。成功之后**重取分区清单**——那一行显示的路径与「恢复默认」
   * 按钮都随活动配置变，不重取的话用户会看到换完还是老路径。
   *
   * @param reset true = 回出厂那份（不弹对话框，直接送空串）
   */
  const switchConfigFile = async (reset: boolean): Promise<void> => {
    const native = getHostNative()
    if (!native.available) {
      setNote({ tone: 'error', text: t('settings.ui.configNoBridge') })
      return
    }
    setNote(null)
    try {
      let path = ''
      if (!reset) {
        path = await native.invoke<string>('pickConfigFile', [])
        if (path === '') return
      }
      const result = await native.invoke<SettingsMutation>('setConfigFile', [path])
      if (!result.ok) {
        setNote({ tone: 'error', text: t('settings.ui.configFailed', { message: result.error ?? t('settings.ui.unknownReason') }) })
        return
      }
      setNote({ tone: 'ok', text: result.notice ?? t('settings.ui.configSwitched') })
      onConfigFileChanged?.()
    } catch (error: unknown) {
      setNote({ tone: 'error', text: t('settings.ui.configFailed', { message: text(error) }) })
    }
  }

  /**
   * 弹窗里再点一次「重新生成」：调同一个宿主动作，把新码交给弹窗原地换上去。
   *
   * 失败只有一种：宿主这一版不返回结构化配对数据（老回执只有一句 notice，或者宿主
   * 明确说不）。这时把原因**写在弹窗里**（弹窗留在原地不关，用户还能再试），不写行内
   * 说明——那份说明长在设置面板底部，此刻正被弹窗盖着，等关掉弹窗才冒出来的旧话只会
   * 让人以为刚刚成功过。
   */
  const regeneratePair = async (action: string): Promise<PairRegenerateResult> => {
    try {
      const result = await channel.invoke<SettingsMutation>('runSettingAction', [section.id, action])
      if (!result.ok) return { ok: false, error: result.error }
      const data = result.data
      if (data?.kind !== 'pair-code') {
        return { ok: false, error: t('settings.ui.pairUnavailable') }
      }
      reload()
      return { ok: true, data }
    } catch (error: unknown) {
      return { ok: false, error: t('settings.ui.opFailed', { message: text(error) }) }
    }
  }

  const render = (field: SettingsField, index: number): ReactNode => {
    const rowId = searchRowId(section.id, field, index)
    if (field.type === 'info') {
      return (
        <SearchRow id={rowId} className="setting-row info" key={`info-${String(index)}`}>
          <div className="setting-text">
            {field.label === undefined ? null : <div className="setting-label">{field.label}</div>}
            {field.help === undefined ? null : <div className="setting-help">{field.help}</div>}
          </div>
          <div className="setting-info">
            <span className={field.mono === true ? 'mono' : ''}>{field.text}</span>
            {field.copyable === true ? (
              <span className="setting-info-actions">
                <button
                  type="button"
                  className="text-btn"
                  onClick={() => {
                    void navigator.clipboard.writeText(field.text).then(
                      () => {
                        setNote({ tone: 'ok', text: t('settings.ui.copied') })
                      },
                      () => {
                        setNote({ tone: 'error', text: t('settings.ui.copyFailed') })
                      },
                    )
                  }}
                >
                  {t('settings.ui.copy')}
                </button>
                <button
                  type="button"
                  className="text-btn"
                  data-tip={t('settings.ui.openInManager')}
                  onClick={() => {
                    const native = getHostNative()
                    if (!native.available) {
                      setNote({ tone: 'error', text: t('settings.ui.openPathNoBridge') })
                      return
                    }
                    void native
                      .invoke<string>('openPath', [field.text])
                      .then((problem) => {
                        if (problem !== '') setNote({ tone: 'error', text: t('settings.ui.openFailed', { message: problem }) })
                      })
                      .catch((error: unknown) => {
                        setNote({ tone: 'error', text: t('settings.ui.openFailed', { message: text(error) }) })
                      })
                  }}
                >
                  {t('settings.ui.open')}
                </button>
                {/*
                  宿主在信息行上声明的行内动作（现在只有「更换配置文件」与它的「恢复默认」）。
                  只画壳认得的 id：认不出的整条跳过——旧壳遇到新宿主多声明的动作时不会画出
                  一颗点不动的按钮。动作要开系统文件对话框，所以就地处理，不走宿主动作表。
                */}
                {field.actions?.map((action) => {
                  if (action.id !== 'switch-config-file' && action.id !== 'reset-config-file') return null
                  return (
                    <button
                      key={action.id}
                      type="button"
                      className="text-btn"
                      data-tip={action.tip}
                      onClick={() => {
                        void switchConfigFile(action.id === 'reset-config-file')
                      }}
                    >
                      {action.label}
                    </button>
                  )
                })}
              </span>
            ) : null}
          </div>
        </SearchRow>
      )
    }
    if (field.type === 'fact') {
      // 只读事实行（从上游来源设置卡移植）：值就在 values 里，没有就给占位。
      // 宿主用 `settings: 'deployment'` 标记这类值来自部署检查——壳不认那个标记，
      // 只认 values：产值的分工在宿主，界面不猜。
      const shown = scalarTextOf(values[field.key])
      return (
        <SearchRow id={rowId} className="setting-row info" key={field.key}>
          <div className="setting-text">
            <div className="setting-label">{field.label}</div>
            {field.help === undefined ? null : <div className="setting-help">{field.help}</div>}
          </div>
          <div className="setting-info">
            <span>{shown === '' ? t('settings.ui.fact.empty') : shown}</span>
          </div>
        </SearchRow>
      )
    }
    if (field.type === 'rows') {
      const list = rowValuesOf(values[field.key])
      /** 这组表格的草稿键前缀：按「行号 + 列 key」存，删/加行时整组清掉免得错位。 */
      const draftPrefix = `${field.key}#`
      const clearDrafts = (): void => {
        setDraft((current) => {
          const next: Record<string, string> = {}
          for (const [key, value] of Object.entries(current)) {
            if (!key.startsWith(draftPrefix)) next[key] = value
          }
          return next
        })
      }
      /**
       * 写回整张表：先落到界面（表格是「跟手」的控件，等 IPC 回来才变会一顿），
       * 再让宿主存；无论成败都回读一次宿主那份（失败时把乐观值收回来，不留假象）。
       */
      const saveRows = (next: Record<string, string>[]): void => {
        setValues((current) => ({ ...current, [field.key]: next }))
        setNote(null)
        void channel
          .invoke<SettingsMutation>('setSettingValue', [section.id, field.key, next])
          .then((result) => {
            if (!result.ok) {
              setNote({ tone: 'error', text: t('settings.ui.saveFailed', { message: result.error }) })
            } else if (result.notice !== undefined) {
              setNote({ tone: 'ok', text: result.notice })
            }
            reload()
            onChanged?.()
          })
          .catch((error: unknown) => {
            setNote({ tone: 'error', text: t('settings.ui.saveFailed', { message: text(error) }) })
            reload()
          })
      }
      return (
        <SearchRow id={rowId} className="setting-row" key={field.key} style={{ alignItems: 'flex-start' }}>
          <div className="setting-text">
            <div className="setting-label">{field.label}</div>
            {field.help === undefined ? null : <div className="setting-help">{field.help}</div>}
          </div>
          <div
            className="setting-control"
            style={{ alignItems: 'stretch', flex: '1 1 auto', gap: 8, maxWidth: '68%', minWidth: 0 }}
          >
            {list.length === 0 ? <div className="setting-help">{t('settings.ui.rows.empty')}</div> : null}
            {list.map((record, rowIndex) => (
              <div
                key={`row-${String(rowIndex)}`}
                style={{ alignItems: 'center', display: 'flex', gap: 6, minWidth: 0 }}
              >
                {field.columns.map((column) => {
                  const cellAria = t('settings.ui.rows.cellAria', { row: String(rowIndex + 1), column: column.label })
                  if (column.type === 'select') {
                    const current = record[column.key] ?? ''
                    // 宿主给了选项外的值也要看得见（与单行 select 同一条口径）。
                    const options =
                      current === '' || column.options.some((option) => option.value === current)
                        ? column.options
                        : [...column.options, { value: current, label: t('settings.ui.unknownOption', { value: current }) }]
                    return (
                      <select
                        key={column.key}
                        className="setting-input"
                        aria-label={cellAria}
                        style={{ flex: '0 0 auto', minWidth: 0, width: 'auto' }}
                        value={current}
                        onChange={(event) => {
                          clearDrafts()
                          saveRows(withCellValue(list, rowIndex, column.key, event.target.value))
                        }}
                      >
                        {current === '' ? <option value="">{t('settings.ui.rows.pick')}</option> : null}
                        {options.map((option) => (
                          <option key={option.value} value={option.value}>
                            {option.label}
                          </option>
                        ))}
                      </select>
                    )
                  }
                  const draftKey = `${draftPrefix}${String(rowIndex)}#${column.key}`
                  const stored = record[column.key] ?? ''
                  return (
                    <input
                      key={column.key}
                      className="setting-input"
                      style={{ flex: '1 1 0', minWidth: 0 }}
                      aria-label={cellAria}
                      value={draft[draftKey] ?? stored}
                      placeholder={column.placeholder}
                      onChange={(event) => {
                        const next = event.target.value
                        setDraft((current) => ({ ...current, [draftKey]: next }))
                      }}
                      onBlur={() => {
                        const typed = draft[draftKey] ?? stored
                        if (typed === stored) return
                        // 正则只在非空时提示性检查；最终校验在宿主 save()。
                        if (typed !== '' && column.pattern !== undefined && !matchesPattern(column.pattern, typed)) {
                          setDraft((current) => {
                            const next = { ...current }
                            delete next[draftKey]
                            return next
                          })
                          setNote({ tone: 'error', text: t('settings.ui.rows.invalid', { column: column.label, value: typed }) })
                          return
                        }
                        saveRows(withCellValue(list, rowIndex, column.key, typed))
                        setDraft((current) => {
                          const next = { ...current }
                          delete next[draftKey]
                          return next
                        })
                      }}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') event.currentTarget.blur()
                      }}
                    />
                  )
                })}
                <button
                  type="button"
                  className="text-btn"
                  aria-label={t('settings.ui.rows.removeTip')}
                  data-tip={t('settings.ui.rows.removeTip')}
                  onClick={() => {
                    clearDrafts()
                    saveRows(list.filter((_, index) => index !== rowIndex))
                  }}
                >
                  {t('settings.ui.rows.remove')}
                </button>
              </div>
            ))}
            <button
              type="button"
              className="text-btn"
              style={{ alignSelf: 'flex-start' }}
              onClick={() => {
                clearDrafts()
                saveRows([...list, {}])
              }}
            >
              {t('settings.ui.rows.add')}
            </button>
          </div>
        </SearchRow>
      )
    }
    if (field.type === 'checks') {
      const selected = checkValuesOf(values[field.key])
      // 已选、但不在声明清单里的值（支持列表里的模型被删了 / 提供方改了名）：单独收一组，
      // 让用户看得见、也取消得掉。藏起来的话它们会一直躺在值里，界面找不到也去不掉。
      const listed = new Set(field.groups.flatMap((group) => group.options.map((option) => option.value)))
      const stray = selected.filter((value) => !listed.has(value))
      const blocks: ChecksFieldSpec['groups'] = [
        ...field.groups,
        ...(stray.length === 0
          ? []
          : [
              {
                title: t('settings.ui.checks.strayGroup'),
                options: stray.map((value) => ({ value, label: value })),
              },
            ]),
      ]
      const total = field.groups.reduce((count, group) => count + group.options.length, 0)
      /**
       * 翻转一个值：勾上就追加（顺序稳定，宿主读到的是同一份数组），取消就过滤掉，
       * 整组数组走现有的 `commit(key, value)` 写回——与下拉/开关同一条提交链路。
       */
      const toggle = (value: string, on: boolean): void => {
        if (on === selected.includes(value)) return
        commit(field.key, on ? [...selected, value] : selected.filter((item) => item !== value))
      }
      return (
        <SearchRow
          id={rowId}
          className="setting-row"
          key={field.key}
          /* 这一行是「标题在上、清单在下」：模型名 + provider/model 路径需要整行宽度，
             挤在右栏一半宽里会被截成两截。行内样式沿用这套 setting-* 版式的主题变量。 */
          style={{ alignItems: 'stretch', flexDirection: 'column', gap: 8 }}
        >
          <div className="setting-text">
            <div className="setting-label">{field.label}</div>
            {field.help === undefined ? null : <div className="setting-help">{field.help}</div>}
            <div className="setting-help">
              {t('settings.ui.checks.count', { selected: String(selected.length), total: String(total) })}
            </div>
          </div>
          {/* 带边框的可滚动清单：组标题 + 复选行（标题 + 灰色副说明）。 */}
          <div
            role="group"
            aria-label={field.label}
            style={{
              background: 'var(--dsc-fill-quinary)',
              border: '1px solid var(--dsc-stroke-2)',
              borderRadius: 'var(--dsc-r-control)',
              maxHeight: 260,
              minWidth: 0,
              overflowY: 'auto',
              padding: '2px 0 4px',
              width: '100%',
            }}
          >
            {total === 0 && stray.length === 0 ? (
              <div className="setting-help" style={{ padding: '6px 10px' }}>
                {t('settings.ui.checks.empty')}
              </div>
            ) : null}
            {blocks.map((block, blockIndex) => (
              <div key={`${block.title}-${String(blockIndex)}`}>
                <div className="settings-group-title" style={{ padding: '8px 10px 2px' }}>
                  {block.title}
                </div>
                {block.options.length === 0 ? (
                  <div className="setting-help" style={{ padding: '2px 10px' }}>
                    {t('settings.ui.checks.emptyGroup')}
                  </div>
                ) : null}
                {block.options.map((option) => {
                  const checked = selected.includes(option.value)
                  return (
                    <label
                      key={`${block.title}-${option.value}`}
                      style={{ alignItems: 'flex-start', cursor: 'pointer', display: 'flex', gap: 8, padding: '5px 10px' }}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        aria-label={option.label}
                        style={{ flex: '0 0 auto', marginTop: 3 }}
                        onChange={(event) => {
                          toggle(option.value, event.target.checked)
                        }}
                      />
                      <span style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
                        <span style={{ color: 'var(--dsc-text-primary)', fontSize: 'var(--dsc-fs-body)', lineHeight: 1.45 }}>
                          {option.label}
                        </span>
                        {option.detail === undefined || option.detail === '' ? null : (
                          <span className="setting-help">{option.detail}</span>
                        )}
                      </span>
                    </label>
                  )
                })}
              </div>
            ))}
          </div>
        </SearchRow>
      )
    }
    if (field.type === 'button') {
      return (
        <SearchRow id={rowId} className="setting-row action" key={`btn-${field.action}`}>
          <div className="setting-text">
            {field.help === undefined ? null : <div className="setting-help">{field.help}</div>}
          </div>
          <button
            type="button"
            className={field.style === 'ghost' ? 'btn-ghost' : 'btn-primary'}
            onClick={() => {
              // 桌面窗口里「检查更新」开更新弹窗：检查 / 下载 / 安装 / 退出都由主进程做，
              // 弹窗只负责把「检查中 → 可更新 → 下载中 → 就绪 → 安装中」画出来。
              // 浏览器页签没有原生桥，仍走宿主动作那条老路（行内说明 + 打开发布页），
              // 不弹一个按下去什么都做不了的窗。
              if (field.action === 'check-update' && getHostNative().available) {
                setUpdateOpen(true)
                return
              }
              act(field.action)
            }}
          >
            {field.label}
          </button>
        </SearchRow>
      )
    }
    if (field.type === 'select') {
      /**
       * 语音输入的麦克风那一行：选项只能由页面现枚举（宿主在 Node 里看不到设备），
       * 所以这一行交给 `VoiceDeviceRow` 画下拉 + 允许按钮 + 试一下。
       */
      if (section.id === 'voice' && field.key === 'device') {
        return (
          <VoiceDeviceRow
            key={field.key}
            searchId={rowId}
            label={field.label}
            {...(field.help === undefined ? {} : { help: field.help })}
            value={String(values[field.key] ?? '')}
            onPick={(device) => {
              commit(field.key, device)
            }}
            onNote={setNote}
          />
        )
      }
      const current = String(values[field.key] ?? '')
      const listed = current === '' || field.options.some((option) => option.value === current)
      // 派生值（如权限预设的 `custom`）：宿主给了显示名，说明它是「拼出来的状态」而不是
      // 认不出的脏值——这种值选不了，所以这一行置灰只读，别画成能点开的下拉。
      const derivedLabel = field.derivedLabelKey === undefined ? '' : String(values[field.derivedLabelKey] ?? '')
      if (!listed && derivedLabel !== '') {
        return (
          <SearchRow id={rowId} className="setting-row" key={field.key}>
            <div className="setting-text">
              <div className="setting-label">{field.label}</div>
              {field.help === undefined ? null : <div className="setting-help">{field.help}</div>}
            </div>
            <div className="setting-control">
              <Select
                className="setting-select"
                ariaLabel={field.label}
                value={current}
                displayLabel={derivedLabel}
                disabled
                options={field.options}
                onPick={() => undefined}
              />
            </div>
          </SearchRow>
        )
      }
      // 宿主返回了选项外的值也要看得见，不能悄悄显示成第一项。
      const options = listed ? field.options : [...field.options, { value: current, label: t('settings.ui.unknownOption', { value: current }) }]
      return (
        <SearchRow id={rowId} className="setting-row" key={field.key}>
          <div className="setting-text">
            <div className="setting-label">{field.label}</div>
            {field.help === undefined ? null : <div className="setting-help">{field.help}</div>}
          </div>
          <div className="setting-control">
            <Select
              className="setting-select"
              ariaLabel={field.label}
              value={current}
              options={options}
              onPick={(next) => {
                // 选到当前值不提交：下拉里可能混着「派生值」那一条（选它会被宿主拒），
                // 重复选当前项本来也无事可做。
                if (next === current) return
                commit(field.key, next)
              }}
            />
          </div>
        </SearchRow>
      )
    }
    if (field.type === 'switch') {
      const on = values[field.key] === true
      return (
        <SearchRow id={rowId} className="setting-row" key={field.key}>
          <div className="setting-text">
            <div className="setting-label">{field.label}</div>
            {field.help === undefined ? null : <div className="setting-help">{field.help}</div>}
          </div>
          <div className="setting-control">
            <button
              type="button"
              className={`switch${on ? ' on' : ''}`}
              role="switch"
              aria-checked={on}
              aria-label={field.label}
              onClick={() => {
                commit(field.key, !on)
              }}
            />
          </div>
        </SearchRow>
      )
    }
    // secret：密钥字段。宿主 values() 永不回传原文，只给 `<key>Configured` 布尔；
    // 密码框不回显旧值，留空表示不修改（失焦不回写），已设置时可显式清除（提交空串）。
    if (field.type === 'secret') {
      const configured = values[`${field.key}Configured`] === true
      const secretDraft = draft[field.key] ?? ''
      const clearDraft = (): void => {
        setDraft((current) => {
          const next = { ...current }
          delete next[field.key]
          return next
        })
      }
      const commitSecret = (): void => {
        const next = secretDraft.trim()
        if (next === '') {
          clearDraft()
          return
        }
        clearDraft()
        commit(field.key, next)
      }
      return (
        <SearchRow id={rowId} className="setting-row" key={field.key}>
          <div className="setting-text">
            <div className="setting-label">{field.label}</div>
            {field.help === undefined ? null : <div className="setting-help">{field.help}</div>}
          </div>
          <div
            className="setting-control"
            style={{ alignItems: 'center', flexDirection: 'row', gap: 6 }}
          >
            <input
              className={`setting-input${field.mono === true ? ' mono' : ''}`}
              style={{ flex: '1 1 auto', minWidth: 0 }}
              type="password"
              autoComplete="off"
              aria-label={field.label}
              value={secretDraft}
              placeholder={field.placeholder}
              onChange={(event) => {
                const next = event.target.value
                setDraft((current) => ({ ...current, [field.key]: next }))
              }}
              onBlur={commitSecret}
              onKeyDown={(event) => {
                if (event.key === 'Enter') event.currentTarget.blur()
              }}
            />
            <span className="setting-help">
              {configured ? t('settings.models.key.configured') : t('settings.models.key.notConfigured')}
            </span>
            {configured ? (
              <button
                type="button"
                className="text-btn"
                onClick={() => {
                  clearDraft()
                  commit(field.key, '')
                }}
              >
                {t('settings.models.key.clear')}
              </button>
            ) : null}
          </div>
        </SearchRow>
      )
    }
    // text / number：失焦或回车才提交，避免边打字边写盘。
    const stored = values[field.key]
    const shown = draft[field.key] ?? (stored === undefined ? '' : String(stored))
    const pickMode = field.type === 'text' ? field.pick : undefined
    const pickPath = (mode: 'file' | 'directory'): void => {
      const native = getHostNative()
      if (!native.available) {
        setNote({ tone: 'error', text: t('settings.ui.pickPathNoBridge') })
        return
      }
      const picking =
        mode === 'directory' ? native.invoke<string>('pickDirectory') : native.invoke<string>('pickFile')
      void picking
        .then((picked) => {
          if (typeof picked !== 'string' || picked === '') return
          setDraft((current) => {
            const next = { ...current }
            delete next[field.key]
            return next
          })
          commit(field.key, picked)
        })
        .catch((error: unknown) => {
          setNote({ tone: 'error', text: t('settings.ui.pickPathFailed', { message: text(error) }) })
        })
    }
    return (
      <SearchRow id={rowId} className="setting-row" key={field.key}>
        <div className="setting-text">
          <div className="setting-label">{field.label}</div>
          {field.help === undefined ? null : <div className="setting-help">{field.help}</div>}
        </div>
        <div
          className="setting-control"
          style={pickMode === undefined ? undefined : { alignItems: 'center', flexDirection: 'row', gap: 6 }}
        >
          <input
            className={`setting-input${field.type === 'text' && field.mono === true ? ' mono' : ''}`}
            style={pickMode === undefined ? undefined : { flex: '1 1 auto', minWidth: 0 }}
            type={field.type === 'number' ? 'number' : 'text'}
            aria-label={field.label}
            value={shown}
            placeholder={field.type === 'text' ? field.placeholder : undefined}
            min={field.type === 'number' ? field.min : undefined}
            max={field.type === 'number' ? field.max : undefined}
            step={field.type === 'number' ? field.step : undefined}
            onChange={(event) => {
              const next = event.target.value
              setDraft((current) => ({ ...current, [field.key]: next }))
            }}
            onBlur={() => {
              const before = stored === undefined ? '' : String(stored)
              if (shown === before) return
              commit(field.key, field.type === 'number' ? Number(shown) : shown)
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') event.currentTarget.blur()
            }}
          />
          {pickMode === undefined ? null : (
            <button
              type="button"
              className="btn-ghost"
              onClick={() => {
                pickPath(pickMode)
              }}
            >
              {pickMode === 'directory' ? t('settings.ui.chooseDirectory') : t('settings.ui.chooseFile')}
            </button>
          )}
        </div>
      </SearchRow>
    )
  }

  return (
    <>
      <div className="settings-fields settings-card">
        {section.fields.length === 0 ? <div className="settings-empty">{t('settings.ui.emptySection')}</div> : null}
        {section.fields.map((field, index) => {
          const group = field.group
          return (
            <Fragment key={field.type === 'info' ? `info-${String(index)}` : field.type === 'button' ? `btn-${field.action}` : field.key}>
              {/* 组头：字段声明了 group 且与上一个不同组时插一行（桌面端不做子页导航，组头收拢就够）。 */}
              {group !== undefined && group !== section.fields[index - 1]?.group ? (
                <div className="settings-group-title">
                  {section.groups?.find((entry) => entry.id === group)?.title ?? group}
                </div>
              ) : null}
              {render(field, index)}
            </Fragment>
          )
        })}
        {note === null ? null : <div className={`settings-note${note.tone === 'error' ? ' error' : ''}`}>{note.text}</div>}
        {/* 配对码弹窗：自己 createPortal 挂到 body（面板祖先有 overflow/backdrop-filter），
            所以摆在这儿只借用状态，位置不受这层容器影响。 */}
        {pair === null ? null : (
          <PairModal
            data={pair.data}
            onRegenerate={() => regeneratePair(pair.action)}
            onEnableLan={() => regeneratePair('pair-code-lan')}
            onClose={() => {
              setPair(null)
            }}
          />
        )}
        {/* 更新弹窗：自己 createPortal 挂到 body（理由同 PairModal），这里只借用状态。
            打开即强制查一次（autoCheck），之后「立即更新 / 立即退出并安装 / 稍后安装 / 重试」
            都在弹窗里走，主进程那段见 desktop/electron/main/update.ts。 */}
        {updateOpen ? (
          <UpdateDialog
            autoCheck
            onClose={() => {
              setUpdateOpen(false)
            }}
          />
        ) : null}
      </div>
      {/* 并进父页的分区各自成卡，放在父分区卡片外面（不套成卡中卡）。 */}
      {extra}
    </>
  )
}

/**
 * 结构化（`custom`）分区的手画面：单独成页与并进父页时共用同一套映射。
 * 壳只按分区 id 选已实现的组；未知的 custom 分区画诚实说明。
 */
function CustomSection({
  section,
  onChanged,
  onClose,
}: {
  section: SettingsSectionView
  /** 子页里影响其它分区 `fields()` 现算内容的变化（换配置文件 / 本地识别就绪）后重取分区清单。 */
  onChanged?(): void
  onClose?(): void
}): ReactNode {
  return section.id === 'presets' ? (
    <PresetsGroup />
  ) : section.id === 'models' ? (
    <ModelsGroup onChanged={onChanged} />
  ) : section.id === 'usage' ? (
    <UsageGroup />
  ) : section.id === 'archive' ? (
    <ArchiveGroup />
  ) : section.id === 'local-asr' ? (
    <LocalAsrPanel onChanged={onChanged} />
  ) : section.id === 'worktrees' ? (
    <WorktreesGroup onClose={onClose} />
  ) : (
    <NotYetPanel section={section} />
  )
}

/**
 * 并进父页的一个分区（分区的 `parent` 指名）：小标题 + 一句说明 + 它自己的全部控件。
 *
 * 为什么要它：「终端环境」这类只有三两个控件的分区没必要单占一格左导航，但内容不能缩水。
 * 这一块与它单独成页时逐项等价——读、写、按钮动作都按**子分区自己的 id** 走
 * （getSectionValues / setSettingValue / runSettingAction），父页不必知道是哪个插件贡献的，
 * 壳里也没有「终端环境」「tools-default」这类硬编分支。
 *
 * 声明式子分区走 `GenericFields`；结构化子分区（如并进语音输入的本地语音识别）走
 * `CustomSection`，与单独成页时同一块手画面板。
 */
function EmbeddedSection({
  section,
  onChanged,
  onClose,
}: {
  section: SettingsSectionView
  onChanged(): void
  onClose?(): void
}): ReactNode {
  return (
    <div className="settings-embedded" data-section={section.id}>
      <div className="settings-group-title">{section.title}</div>
      {section.subtitle === undefined ? null : <p className="settings-section-subtitle">{section.subtitle}</p>}
      {section.custom ? (
        <CustomSection section={section} onChanged={onChanged} onClose={onClose} />
      ) : (
        <GenericFields section={section} onChanged={onChanged} />
      )}
    </div>
  )
}

/** 插件启停不住设置里：主区有独立整页（`plugins` 插件复制旧界面 PluginsView）。 */

/**
 * 结构化分区（`custom`）里，壳这一版还没手画的那几个：说清**为什么没有**、**去哪做**，
 * 不画一个空壳假装有界面。
 *
 * 六个结构化分区里只有「远程控制」还占位：它需要的宿主方法（远程服务的启停与配对）
 * 一条都不在界面通道白名单里——远程是网络暴露面，这是有意收紧的结果，不是没做完。
 */
const NOT_YET: Readonly<Record<string, string>> = {
  remote: t('settings.ui.notYet.remote'),
}

/** 还没搬的结构化分区：标题 + 一条诚实的说明。 */
function NotYetPanel({ section }: { section: SettingsSectionView }): ReactNode {
  const reason = NOT_YET[section.id] ?? t('settings.ui.notYet.generic', { title: section.title })
  return (
    <div>
      <div className="settings-group-title">{section.title}</div>
      <div className="settings-note">{reason}</div>
      <div className="settings-note">
        {t('settings.ui.notYet.footer')}
      </div>
    </div>
  )
}

/** 面板开合的订阅（两个槽条目共用这一份；`useSyncExternalStore` 是外部状态的正确读法）。 */
function useSettingsOpen(): boolean {
  return useSyncExternalStore(settingsOpen.subscribe, () => settingsOpen.get(), () => false)
}
