/**
 * 契约分域：session
 *
 * 从 `src/contract.ts` 拆出来的一个域（纯搬移，逐字未改）。调用方照旧 import
 * `../contract.js`——那份文件现在只做转出，导出面一个没少。
 *
 * @module dsc/contract/session
 */
// @@imports@@
import type { ThemeMode } from './theme.js'

/** /resume 会话选择器与侧栏的一行。 */
export interface SessionSummary {
  /** jsonl 的绝对路径（UI 侧的会话标识就是它）。 */
  id: string
  cwd: string
  createdAt: number
  /** 最后一次写入日志的时间（文件 mtime），「按最近使用」排序的键。 */
  updatedAt: number
  /**
   * 最近一轮的开始时刻：最后一条用户消息的 `ts`（2026-12-02）。
   *
   * 侧栏组内的默认顺序按它排，不按 `updatedAt`：`updatedAt` 在一轮里每个工具调用都会
   * 前进，跑着的长会话会一直把自己顶到最前；用户认的「最近」是「这一轮什么时候开的」。
   * 老日志没有 `ts`（可选字段）时缺省，消费方按 `updatedAt` 兜底。
   */
  lastTurnAt?: number
  /** 会话标题：用户改名 → 自动生成（T16）→ 首条用户消息截断；都没有时 undefined。 */
  title?: string
  /** 置顶时间；undefined = 未置顶。 */
  pinnedAt?: number
  /** 归档时间；undefined = 还在活动区。归档不等于删除，恢复后回到列表。 */
  archivedAt?: number
  /**
   * 这一行是**当前**那条还没发过消息的会话：路径已经定下，但文件还没落盘。
   *
   * 界面据此把它当“只读回执”画：改名 / 置顶 / 归档 / 分叉都按路径找文件，
   * 文件还不存在，点了只会弹失败——这类动作对它一律不给。
   *
   * 它只会从有变无，不会从无变有（与 dsh 的 `blank` 同一条规矩）：第一条消息被接受
   * 的那一刻就翻掉（见 `packages/session/index.ts` 的 `dsc/turn-start` 监听）。
   * 这一行由会话目录补（`packages/session/catalog.ts`），不是扫盘的副产品——所以
   * 「写入流刚打开、磁盘上还读不到」的那一小段里它照样在列表里。
   */
  unsaved?: boolean
  /**
   * 工作树归属（只在工作树会话上有值）。
   *
   * 侧栏据此把这一行归回源项目：不读它，工作树会话会因为 cwd 不同而变成一个独立的
   * 工作区分组，用户会看到两个同名项目。`root` 用来在行上标出「哪棵树」。
   */
  worktree?: { repo: string; root: string; ref: string | null; sha: string }
}

/** 归档列表的一行（设置 → 归档）。 */
export interface ArchivedSessionView {
  /** 归档区里那个 jsonl 的绝对路径（恢复与永久删除都以它为准）。 */
  path: string
  cwd: string
  title?: string
  createdAt: number
  updatedAt: number
  /** 归档时间；老数据没记过就退化成文件时间。 */
  archivedAt: number
}

/**
 * 恢复归档会话的结果：成功时附带恢复后的活动区路径。
 *
 * 为什么必须把新路径带回来：归档是一次 rename，恢复也是一次 rename；调用方（/resume
 * 的归档页、工作树浮层）恢复后要立刻打开那条会话，拿旧归档路径去 `openSession` 会被
 * 「归档区里不能直接打开」的校验拦下（`packages/session/index.ts` 的 open）。
 */
export type SessionRestoreResult =
  | { ok: true; notice?: string; restoredPaths: string[] }
  | { ok: false; error: string }

/** 归档页的一页数据：条目 + 回收站情况。 */
export interface ArchivedPage {
  items: ArchivedSessionView[]
  /** 回收站目录：永久删除的会话先进这里，保留 30 天。 */
  trashDir: string
  /** 回收站里现有的文件数（超过 30 天的在下一次读归档页时清掉）。 */
  trashCount: number
}

/** 会话排序方式：手动（工作区按拖动顺序）、按最近写入时间，或按创建时间。 */
export type SessionSortKey = 'manual' | 'recent' | 'created'

/** 列表分组方式：按工作区分组、按工作区目录树嵌套，或平铺成单列表。 */
export type SessionGroupKey = 'workspace' | 'tree' | 'flat'

/** 已归档会话在侧栏里的显隐：隐藏（默认）、并入列表一起看，或只看归档。 */
export type ArchivedFilter = 'hide' | 'show' | 'only'

/**
 * 全局字号缩放倍数（1 = 正文 14px 基准）。桌面端把它直接写成 `--dsc-font-scale`。
 *
 * 2026-11 起这只是**派生值**：真源是 {@link UiPrefsView.textSizePx}（用户直接调 px），
 * 倍率 = px ÷ 14（见 `contract/fonts.ts` 的 `fontScaleFromTextSizePx`）。保留这个字段
 * 是给还没升级的消费方（旧界面、第三方插件、手机远程）读的，新代码一律读 textSizePx。
 *
 * 0.6 之前的存档里这里是 `'sm' | 'md' | 'lg'` 三档字符串，读档时迁移成
 * 0.92 / 1 / 1.12（见 core/prefs.ts 的 readPrefs）。
 */
export type UiFontSize = number

/** 密度档位：行高与纵向内距的整体缩放（紧凑 / 标准 / 宽松）。 */
export type UiDensity = 'compact' | 'standard' | 'roomy'

/**
 * 过程折叠程度：对话流里「思考 / 工具调用」这些过程条目的展示档位。
 *
 * 四档与 dsh 的展示档位一一对应（packages/client/ui-chat/src/client/presentation-policy.ts:24-53），
 * 每档开哪几项能力见 desktop/src/renderer/appearance.ts 的 PROCESS_FOLD_POLICIES：
 *
 * - `compact`：整轮折叠 + 阶段分组 + 不显示思考行摘要 + 组头不带实时详情；
 * - `standard`：整轮折叠 + 阶段分组 + 摘要 + 组头带实时详情（默认）；
 * - `detailed`：整轮折叠，但**只有历史轮**才分组——正在跑的那一轮直接摊开；
 * - `verbose`：整轮不折、阶段也不分组，过程条目逐条摊开。
 *
 * 为什么 `detailed` 和 `verbose` 都要有：dsh 里 `detailed` 是桌面端的实际默认档
 * （ui-chat/src/client/apply.ts 里非 dsh 桌面端走 detailed），它的意思是「想看细节，但不想
 * 每次都把历史摊开」——整轮照折，只有运行中的那一轮摊着。`verbose` 才是「什么都不折」。
 * dsc 0.6.3 的三档里 `detailed` 曾经等于现在的 `verbose`，本次按 dsh 的语义改回
 * 「折叠 + 只折历史轮」，原来那种「全摊开」的行为改由 `verbose` 承担。
 */
export type UiProcessFold = 'compact' | 'standard' | 'detailed' | 'verbose'

/**
 * 折叠时机：一轮跑完之后，过程那一块什么时候从「摊开」变成「收起」。
 *
 * 与 {@link UiProcessFold} 正交：档位管的是「折不折、怎么分阶段」，这一项只管
 * 「什么时候折」。默认 'completion'（跑完当场收起），与既有观感一致。
 *
 * - `completion`：一轮跑完立刻收起；
 * - `next-input`：跑完先在屏幕上摊着，等用户下一次发言、它不再是最后一轮了才收起。
 */
export type UiCollapseTiming = 'completion' | 'next-input'

/**
 * 收起后还显示哪些助手回复（默认 'final'：一轮收起后只剩最终回答，见 core/prefs.ts 的说明）。
 *
 * - `all`：每一段助手回复都留在屏幕上；
 * - `final`：只留这一轮的最终回答，过程中的阶段性回复一起收进折叠区。
 */
export type UiFoldedReplies = 'all' | 'final'

/**
 * TUI 底部状态栏各段的显隐（存在 `~/.dsc/settings.json` 的 `ui.statusBar`）。
 * 全部必填：读档由 {@link normalizeStatusBarPrefs} 补齐，消费方不需要判缺。
 * 出厂口径对齐 dsh 底栏设置的默认——只留「身份 + 在看什么」，effort/模式/
 * Token 累计/会话 ID 这类设定完就不再看的默认收掉，要的在 设置 → 终端界面 →
 * 状态栏 子页里打开。
 */
export interface StatusBarPrefsView {
  /** 模型名。 */
  model: boolean
  /** 思考强度（effort 档位）。 */
  effort: boolean
  /** 缓存命中率。 */
  cache: boolean
  /** Token 累计（input/output）。 */
  tokens: boolean
  /** 本会话费用估算（仅 DeepSeek 官方端点有数据）。 */
  cost: boolean
  /** 会话模式（执行/计划/探索/免打扰）。 */
  mode: boolean
  /** 权限模式。 */
  policy: boolean
  /** 上下文用量百分比。 */
  ctx: boolean
  /** 工作目录。 */
  cwd: boolean
  /** 当前会话短 id。 */
  session: boolean
}

/**
 * 界面动效偏好（`~/.dsc/settings.json` 的 `ui.motion`）。
 *
 * - `animations` 是总开关：桌面端与 TUI 的过渡、扫光、点火、品牌序列都受它管；
 *   系统 `prefers-reduced-motion: reduce` 仍会强制降级（比这个开关更硬）。
 * - `starfield` 只控空输入区的星光场；它与总开关是「且」关系，单独关掉不会影响
 *   其他动效，关掉总开关则星光一起停。
 */
export interface MotionPrefsView {
  animations: boolean
  starfield: boolean
}

/** 动效偏好出厂默认：都开（系统要求少动时由消费方降级）。 */
export const DEFAULT_MOTION_PREFS: MotionPrefsView = {
  animations: true,
  starfield: true,
}

/** 把老存档 / 老宿主 / 手改坏档里的 `ui.motion` 归一成全键视图。 */
export function normalizeMotionPrefs(value: unknown): MotionPrefsView {
  const source = typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}
  return {
    animations: source.animations !== false,
    starfield: source.starfield !== false,
  }
}

/** 侧栏界面偏好，存在 `~/.dsc/settings.json`，桌面端与以后别的界面共用。 */
export interface UiPrefsView {
  sessionSort: SessionSortKey
  /** 侧栏会话列表的分组方式。 */
  sessionGroup: SessionGroupKey
  /** 已归档会话在侧栏里的显隐。 */
  archivedFilter: ArchivedFilter
  /** 手动拖出来的工作区顺序（cwd 绝对路径）；没拖过是空数组。 */
  workspaceOrder: string[]
  /** 工作区显示名别名：cwd → 想要的名字。 */
  workspaceAliases: Record<string, string>
  /** 主题模式。 */
  themeMode: ThemeMode
  /**
   * 会话正文的像素大小（10–22，默认 14）。**这是字号的唯一真源**：设置页滑杆直接写它，
   * 界面按 `px ÷ 14` 算出 `--dsc-font-scale`，其余字号（标题、卡片、工具行）等比跟随。
   *
   * 为什么不继续存倍率：用户说的是「16px」，倍率只是实现细节。存 px 后
   * 「设置里显示的数」与「实际画出来的数」是同一个数，不会因为基准从 13 改成 14
   * 而出现「100% 却不是 14px」这种对不上的情况。
   */
  textSizePx: number
  /**
   * 字号缩放倍数（`textSizePx ÷ 14`），**派生值**，不单独写盘。
   *
   * 保留它是为了让还没升级的消费方继续读得到（手机远程、第三方插件、旧壳）。
   * 新代码请读 {@link textSizePx}；两者不一致时以 textSizePx 为准（读档会重算这个值）。
   */
  fontSize: UiFontSize
  /**
   * 正文字体（界面与会话正文）。空串 = 用内置栈。
   *
   * 值已经过 `normalizeFontList` 归一：逗号分隔、含空格的族带双引号、≤ 8 族、≤ 200 字符。
   * 界面把它写成 `--dsc-font-text`，内置栈垫在它后面当兜底——用户填的字体缺某个字时
   * 中文仍落到系统字体，不会掉宋体。
   */
  textFontFamily: string
  /**
   * 代码字体（代码块、行内代码、工具输出）。空串 = 用内置栈。
   *
   * 归一规则同 {@link textFontFamily}；界面写成 `--dsc-font-code`。
   */
  codeFontFamily: string
  /** 按钮缩放倍数（设置页滑杆可调范围 0.9–1.5），桌面端把它写成 `--dsc-btn-scale`。 */
  buttonScale: number
  /** 密度档位。 */
  density: UiDensity
  /** 动效总开关与特色特效开关；缺键由 {@link normalizeMotionPrefs} 回落默认。 */
  motion: MotionPrefsView
  /** 过程折叠程度（紧凑 / 标准 / 详细 / 逐条摊开），默认 standard。 */
  processFold: UiProcessFold
  /**
   * 折叠时机（默认 'completion'）：一轮跑完当场收起，还是等下次发言、它不再是
   * 最后一轮了才收起（'next-input'）。与 {@link processFold} 正交，只管时机。
   */
  collapseTiming: UiCollapseTiming
  /**
   * 收起后仍显示哪些助手回复（默认 'all' = 全部回复都留着；'final' = 只留最终回答）。
   * 默认 'all' 与参考实现一致：折叠后屏幕上会保留阶段性回复，这是有意的观感变化。
   */
  foldedReplies: UiFoldedReplies
  /**
   * 思考块默认展开吗（默认 false）。**桌面会话流不再消费这一项**：思考行固定收起起步
   * （对齐 ZCode 的 Reasoning `defaultOpen=false`），历史会话重开也不会把思考块全部摊开；
   * 用户手点过的展开态由进程内折叠存档负责。
   *
   * 字段保留给 TUI 设置分区（Ctrl+T 的初始值）与旧配置兼容，别删——删了旧 settings.json
   * 的深合并与 TUI 分区都会对不上。
   */
  reasoningDefaultOpen: boolean
  /** 工具卡默认展开吗（默认 false = 只显示一行「工具名 + 状态」；桌面会话流读取这一项）。 */
  toolDefaultOpen: boolean
  /**
   * 侧栏各工作区分组的展开状态（cwd → 展开？），对齐 dsh 的 groupExpansion：
   * 点工作区行只切换它自己，别的组不跟着动；关掉再开也记得住。
   * 键缺失 = 用默认（活动组与树模式父组展开，其余收起）。
   */
  sessionExpansion: Record<string, boolean>
  /**
   * 「手动排序」档下各工作区里会话行的顺序（cwd → 会话 jsonl 路径序列），
   * 对齐 dsh 的 sessionOrderByAccount：会话行拖完落在这里，置顶块照旧排最前。
   * 键缺失或表里没有的会话按最近使用排在后面。
   */
  sessionOrder: Record<string, string[]>
  /**
   * 一轮结束时播一声提醒音吗（默认开）：跑完、跑挂、停下来等你（审批 / 计划评审 / 提问）
   * 这三种收尾都算。桌面端行为偏好：声音由桌面渲染层用 Web Audio 现场合成，
   * 远程界面（手机浏览器）不消费这几项。
   */
  turnCompleteSound: boolean
  /**
   * 提醒音的音色编号（1–14，取自 `COMPLETION_SOUND_VARIANTS` 的 `id`）：
   * 设置页选中即试听，试听不受上面那个开关管；读档越界时夹回。
   */
  turnCompleteSoundVariant: number
  /**
   * 窗口不在前台（最小化 / 缩托盘 / 失焦）时，一轮结束弹一条系统通知吗（默认开）。
   * 通知由桌面主进程创建，点击唤回主窗口；前台时不弹——那时提示音已经足够。
   */
  turnCompleteNotify: boolean
  /** TUI 底部状态栏各段的显隐；读档缺键由 {@link normalizeStatusBarPrefs} 回落默认。 */
  statusBar: StatusBarPrefsView
  /**
   * 窗口几何：侧栏宽 / 正文列宽 / 右侧栏宽 / 并排审查宽 + 侧栏收起。
   *
   * 为什么不能只放 localStorage：宿主每次启动、每次切工作目录都会换一个端口
   * （见 `ui-server` 的 `port ?? 0`），而 localStorage 按**源**隔离——换了端口就是一份
   * 空存储，用户拖出来的宽度每次重开都回默认（外观镜像踩过同一个坑，见 ui-shell 的
   * `appearance.ts`）。所以这一份跟其它界面偏好一起落进 `~/.dsc/settings.json`。
   *
   * 仍是**本机**的窗口几何，不是跨机器偏好；值由壳的世界限夹，读档这里只挡脏值。
   */
  panelWidths: PanelWidthsView
  /**
   * 输入区草稿的宿主镜像（可选）：桌面壳每次启动换端口，localStorage 按源隔离，
   * 跨宿主重启要恢复草稿只能把可恢复的那一份也落在 settings.json。旧宿主不返回该键，
   * 消费方按空表处理。
   */
  composerDrafts?: Record<string, ComposerDraftView>
}

/** 输入区草稿的宿主镜像形状（只含可恢复部分：正文 / 历史 / 已完成附件）。 */
export interface ComposerDraftView {
  value: string
  history: string[]
  attachments: Array<Record<string, unknown>>
}

/** 面板几何（px；缺键 = 这一项没拖过，用样式表默认）。 */
export interface PanelWidthsView {
  /** 侧栏宽（200–420）。 */
  sidebar?: number
  /** 正文列宽（≥480）。 */
  thread?: number
  /** 右侧栏宽（300–820）。 */
  dock?: number
  /** 并排审查面板宽。 */
  diff?: number
  /** 侧栏收起（Ctrl+B）。 */
  collapsed?: boolean
}

/** 状态栏段显隐的出厂默认（口径见 {@link StatusBarPrefsView}）。 */
export const DEFAULT_STATUS_BAR_PREFS: StatusBarPrefsView = {
  model: true,
  effort: false,
  cache: true,
  tokens: false,
  cost: true,
  mode: false,
  policy: true,
  ctx: true,
  cwd: true,
  session: false,
}

/**
 * 把老存档 / 老宿主 / 手改坏档里的 `ui.statusBar` 归一成全键视图：对象缺失或
 * 单键缺失都回落出厂默认（与 prefs.ts 的读档白名单同一口径，坏档不拦启动）。
 * 桌面渲染层与 TUI 共用这一份——prefs.ts 带着 node 内置模块，渲染层 import 不得。
 */
export function normalizeStatusBarPrefs(value: unknown): StatusBarPrefsView {
  const source = typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}
  const merged = { ...DEFAULT_STATUS_BAR_PREFS }
  for (const key of Object.keys(DEFAULT_STATUS_BAR_PREFS) as (keyof StatusBarPrefsView)[]) {
    if (typeof source[key] === 'boolean') merged[key] = source[key] as boolean
  }
  return merged
}

