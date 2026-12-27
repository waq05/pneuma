/**
 * 用户偏好：`~/.dsc/settings.json`，存界面层的默认值、市场源清单，以及侧栏的
 * 排序方式与工作区排列。
 *
 * 模型端点不放这里（那是 config.yaml 的事，见 core/config-store.ts）；
 * 本文件的字段都是「下次启动时希望是什么」，运行期改动走各自服务。
 *
 * @module dsc/core/prefs
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  DEFAULT_MOTION_PREFS,
  DEFAULT_STATUS_BAR_PREFS,
  DEFAULT_THEME_MODE,
  FONT_SIZE_PX_DEFAULT,
  fontScaleFromTextSizePx,
  isThemeMode,
  normalizeFontList,
  normalizeMotionPrefs,
  normalizeStatusBarPrefs,
  normalizeTextSizePx,
  textSizePxFromLegacy,
} from '../contract.js'
import type { ApprovalPolicy, ApprovalReviewer, ArchivedFilter, ComposerDraftView, EffortLevel, MarketSource, PanelWidthsView, SessionGroupKey, SessionSortKey, UiCollapseTiming, UiDensity, UiFoldedReplies, UiPrefsView, UiProcessFold } from '../contract.js'
import { isHttpUrl } from './remote/notify.js'
import { dscPath } from './path-policy.js'

export const DSC_SETTINGS_JSON = dscPath('settings.json')

/**
 * 预置市场源：Anthropic 官方技能库 + dsh 仓库自带的 .agents/skills
 * + ClawHub 下载榜 + skills.sh（搜索型）。
 *
 * 后两个是 2026-11 加的：ClawHub 有官方榜单（源地址填 API 路径）；
 * skills.sh 只有搜索接口，面板里要输入关键词才查。
 */
export const DEFAULT_MARKET_SOURCES: readonly MarketSource[] = [
  { name: 'anthropics', url: 'https://github.com/anthropics/skills/tree/main/skills' },
  {
    name: 'dsh',
    url: 'https://github.com/deepseek-ai/deepseek-harness/tree/master/.agents/skills',
  },
  { name: 'ClawHub', url: 'https://clawhub.ai/api/v1/skills?sort=downloads&limit=100' },
  { name: 'skills.sh', url: 'https://skills.sh/api/search' },
]

/**
 * 加 ClawHub / skills.sh 之前的默认清单。
 *
 * 老用户 settings.json 里存的就是这**一模一样的两条**：读到它才升级成新默认，
 * 这样「没动过源清单的人」能自动看到新源，而「删掉或增补过源的人」不会被改回去。
 */
const LEGACY_DEFAULT_MARKET_SOURCES: readonly MarketSource[] = [
  { name: 'anthropics', url: 'https://github.com/anthropics/skills/tree/main/skills' },
  {
    name: 'dsh',
    url: 'https://github.com/deepseek-ai/deepseek-harness/tree/master/.agents/skills',
  },
]

/** 一份源清单是不是「加新源之前的那份出厂默认」。 */
function isLegacyDefaultSources(sources: readonly MarketSource[]): boolean {
  return (
    sources.length === LEGACY_DEFAULT_MARKET_SOURCES.length &&
    sources.every((source, index) => {
      const legacy = LEGACY_DEFAULT_MARKET_SOURCES[index]
      return legacy !== undefined && source.name === legacy.name && source.url === legacy.url
    })
  )
}

/** 界面层偏好。null = 未设置（保持内核默认，不覆盖）。 */
export interface DscPrefs {
  defaultPolicy: ApprovalPolicy | null
  /**
   * 新会话默认的审阅者（只允许 `user`；`auto-review` 只能按会话启用）。null = 用内核默认（本人点卡）。
   * 与 defaultPolicy 是两根独立的轴，可以只设其中一根。
   */
  defaultReviewer: ApprovalReviewer | null
  /**
   * 新会话默认的**打包权限预设**（沙箱 + 权限模式 + 审阅者三合一）。
   * 空串 = 不按预设走，用上面两根各自的默认。写了不存在的名字时启动回落。
   */
  defaultPermissionPreset: string
  defaultEffort: EffortLevel | null
  /**
   * 新会话默认用哪个模式（`~/.dsc/presets/<名字>.md`）。
   * 空串 = 出厂标准档；写了不存在的名字时启动也回落标准档（模式文件可能被删了）。
   */
  defaultPreset: string
  marketSources: MarketSource[]
  /** 点窗口右上角 X 时缩到系统托盘而不是退出（桌面端主进程读这个值）。 */
  closeToTray: boolean
  /** 检查更新的时机（桌面端主进程读这个值：它才够得着网络与安装程序）。 */
  updateCheck: UpdateCheckMode
  /**
   * 活动配置文件：空串 = 默认的 `~/.dsc/config.yaml`，否则用这条绝对路径
   * （设置 → 通用「配置文件」那一行的「更换」写它，见 core/config-store 的 activeConfigFile）。
   *
   * 为什么记在这里：它是「下次启动时希望用哪一份配置」，与 settings.json 里其它字段同一性质；
   * 而且桌面端与终端界面共用这一份，两边看到的端点是同一份配置。
   */
  configFile: string
  /** 侧栏界面偏好（会话排序、工作区顺序与显示名别名）。 */
  ui: UiPrefsView
  /** 远程控制偏好（手机浏览器接入；见 plugins/remote.ts）。 */
  remote: RemotePrefs
}

/**
 * 检查更新的时机。
 *
 * 为什么是「时机」而不是「开关」：检查要联网，用户对「什么时候花这个流量」比
 * 「要不要这个功能」更敏感。三档覆盖了常见诉求，不设「每 N 小时」那种需要用户算的档。
 */
export type UpdateCheckMode = 'launch' | 'daily' | 'off'

/** 三档的可选值（读档归一与设置页选项共用同一张表）。 */
export const UPDATE_CHECK_MODES: readonly UpdateCheckMode[] = ['launch', 'daily', 'off']

/** 远程控制的开关（设置 → 远程控制）。 */
export interface RemotePrefs {
  /** true = 本机起 HTTP+WS 服务；false = 一个字节都不监听。 */
  enabled: boolean
  /** 监听端口；1024 以下要管理员权限，所以下限从 1024 起。 */
  port: number
  /** true = 绑 0.0.0.0（同一个 Wi-Fi 的手机能连）；false = 只绑 127.0.0.1。 */
  lan: boolean
  /**
   * 浏览器推送（Web Push）总开关，默认关。
   * 关着时：WS hello 里的 pushPublicKey 报 null、订阅端点回 403、一条推送都不发，
   * 也不会为了它生成 VAPID 密钥。
   */
  push: boolean
  /**
   * 通知 Webhook 地址，默认空串 = 关。
   * 只认 http(s)；带 `{title}` / `{body}` / `{url}` 占位符时走 GET（Bark 风格），
   * 不带时 POST JSON（ntfy 风格）。读档时非 http(s) 的一律回落空串。
   */
  notifyWebhook: string
}

/** 远程控制端口范围与缺省值（17321 是随手挑的高位口，不与常见服务撞）。 */
export const REMOTE_PORT_MIN = 1024
export const REMOTE_PORT_MAX = 65535
export const REMOTE_PORT_DEFAULT = 17321

const POLICIES: readonly ApprovalPolicy[] = ['readonly', 'auto-edit', 'guarded', 'full-access']
/** 全局默认审阅者只能是 user；AI 复核（auto-review）只能按会话启用。 */
const REVIEWERS: readonly ApprovalReviewer[] = ['user']
/**
 * 旧档名 `ai-review` 的迁移：旧版把它当全局默认档；新模型禁止把 AI 复核设为全局默认，
 * 因此降级为「自主模式 + 本人审阅」（危险命令仍会弹卡），不再把完整会话发给判官。
 */
const LEGACY_AI_REVIEW = 'ai-review'
const EFFORTS: readonly EffortLevel[] = ['default', 'off', 'low', 'high', 'max']
const SESSION_SORTS: readonly SessionSortKey[] = ['manual', 'recent', 'created']
const SESSION_GROUPS: readonly SessionGroupKey[] = ['workspace', 'tree', 'flat']
const ARCHIVED_FILTERS: readonly ArchivedFilter[] = ['hide', 'show', 'only']
const DENSITIES: readonly UiDensity[] = ['compact', 'standard', 'roomy']
/**
 * 过程折叠程度四档（桌面端「通用 → 过程折叠程度」）。
 * 与桌面端 appearance.ts 的 normalizeProcessFold 同一张表，改这里要两边一起改。
 * satisfies 锁住拼写与类型：档位名写错当场编译报错，不会静默漏进白名单。
 */
const PROCESS_FOLDS = ['compact', 'standard', 'detailed', 'verbose'] as const satisfies readonly UiProcessFold[]
/** 读不出过程折叠程度时的默认档：标准档（整轮折叠 + 阶段分组 + 摘要 + 组头带实时详情）。 */
const PROCESS_FOLD_DEFAULT: UiProcessFold = 'standard'

/**
 * 折叠时机两档（桌面端「通用 → 对话折叠 → 折叠时机」）。
 * 认不出的值回落 {@link COLLAPSE_TIMING_DEFAULT}。参考实现的同名取值表见
 * packages/client/ui-chat/src/chat-settings.ts:15-21。
 */
const COLLAPSE_TIMINGS = ['completion', 'next-input'] as const satisfies readonly UiCollapseTiming[]
/** 读不出折叠时机时的默认档：跑完当场收起（与既有观感一致）。 */
const COLLAPSE_TIMING_DEFAULT: UiCollapseTiming = 'completion'

/**
 * 收起后显示的回复两档（桌面端「通用 → 对话折叠 → 收起后显示的回复」）。
 * 参考实现同名取值表见 packages/client/ui-chat/src/chat-settings.ts:27-33。
 */
const FOLDED_REPLIES = ['all', 'final'] as const satisfies readonly UiFoldedReplies[]
/**
 * 读不出时的默认档：只留最终回答（2026-11-07 改）。
 *
 * 参考实现的出厂值是 all，但用户实际那台 dsh 收起一轮后只剩一行「已完成，用时 X」——
 * 阶段回复跟着过程一起收起来了。Numa 这边「全部回复」会把十几段中途的话全摊在屏幕上，
 * 收起等于没收，所以默认按用户实际看到的形态走 final；想要旧观感在设置里切回「全部回复」。
 */
const FOLDED_REPLIES_DEFAULT: UiFoldedReplies = 'final'

/** 按钮倍率的可调范围，与桌面端滑杆一致（desktop/src/renderer/appearance.ts）。 */
const BUTTON_SCALE_MIN = 0.9
const BUTTON_SCALE_MAX = 1.5
/** 读不出按钮倍率时的基准倍率：图标按钮静息 26px 原样。 */
const BUTTON_SCALE_DEFAULT = 1

/** 工作区别名的长度上限（侧栏一行放不下太长名字）。 */
const ALIAS_LIMIT = 40

/** 完成提示音的音色数量，与桌面端 renderer/turn-notify.ts 的夹取一致（改这里要两边一起改）。 */
const SOUND_VARIANT_COUNT = 14

/**
 * 把存档里的完成提示音音色编号读成 1–{@link SOUND_VARIANT_COUNT} 的整数。
 *
 * 手改坏的值（0、负数、小数、字符串、NaN）一律回落 1 号音色，绝不让存档把启动拦下来。
 * 夹取而不是拒绝：设置下拉只有 14 项，夹回范围的值至少还能正常出声。
 *
 * @param value settings.json 里 `ui.turnCompleteSoundVariant` 的原始值
 * @returns 可直接交给渲染层音色表的编号
 */
function readSoundVariant(value: unknown): number {
  const id = typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : 1
  return Math.min(SOUND_VARIANT_COUNT, Math.max(1, id))
}

/**
 * 把存档里的按钮倍率读成倍率。
 *
 * 数字直接夹到 0.9–1.5；手改坏的值（`"大"`、NaN、null）一律回落 1，绝不让存档
 * 把启动拦下来。范围与桌面端滑杆一致（desktop/src/renderer/appearance.ts），
 * 改这里要两边一起改。
 *
 * @param value settings.json 里 `ui.buttonScale` 的原始值
 * @returns 可直接写进 `--dsc-btn-scale` 的倍率
 */
function readButtonScale(value: unknown): number {
  const scale = typeof value === 'number' && Number.isFinite(value) ? value : BUTTON_SCALE_DEFAULT
  return Math.min(BUTTON_SCALE_MAX, Math.max(BUTTON_SCALE_MIN, scale))
}

/**
 * 把存档里的过程折叠程度读成四档之一。
 *
 * 认不出的值（手改坏的 `"简单"`、null、数字）一律回落标准档，绝不让存档把启动拦下来；
 * 老 settings.json 里没有这一项，走的也是这条回落。
 *
 * @param value settings.json 里 `ui.processFold` 的原始值
 * @returns 可直接交给渲染层的档位
 */
function readProcessFold(value: unknown): UiProcessFold {
  return typeof value === 'string' && PROCESS_FOLDS.includes(value as UiProcessFold)
    ? (value as UiProcessFold)
    : PROCESS_FOLD_DEFAULT
}

/**
 * 把存档里的折叠时机读成两档之一。
 *
 * 认不出的值（手改坏的 `"later"`、null、数字、布尔）一律回落 `completion`，
 * 绝不让存档把启动拦下来；老 settings.json 里没有这一项，走的也是这条回落。
 *
 * @param value settings.json 里 `ui.collapseTiming` 的原始值
 * @returns 可直接交给渲染层的时机
 */
function readCollapseTiming(value: unknown): UiCollapseTiming {
  return typeof value === 'string' && COLLAPSE_TIMINGS.includes(value as UiCollapseTiming)
    ? (value as UiCollapseTiming)
    : COLLAPSE_TIMING_DEFAULT
}

/**
 * 把存档里的「收起后显示的回复」读成两档之一。
 *
 * 认不出的值一律回落 `all`（参考实现的默认值），绝不抬杠拦启动；
 * 老 settings.json 里没有这一项，走的也是这条回落。
 *
 * @param value settings.json 里 `ui.foldedReplies` 的原始值
 * @returns 可直接交给渲染层的档位
 */
function readFoldedReplies(value: unknown): UiFoldedReplies {
  return typeof value === 'string' && FOLDED_REPLIES.includes(value as UiFoldedReplies)
    ? (value as UiFoldedReplies)
    : FOLDED_REPLIES_DEFAULT
}

/**
 * 把存档里的监听端口读成合法端口。
 *
 * 数字直接夹到 1024–65535；手改坏的值（字符串、NaN、null、小数）一律回落缺省端口，
 * 绝不让存档把启动拦下来。这里用夹取而不是拒绝：改小 80 想「跑在 80 口」这种输入，
 * 夹成 1024 至少服务起得来，界面上还能看见真实生效的值。
 *
 * @param value settings.json 里 `remote.port` 的原始值
 * @returns 可直接 listen 的端口号
 */
function readRemotePort(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return REMOTE_PORT_DEFAULT
  return Math.min(REMOTE_PORT_MAX, Math.max(REMOTE_PORT_MIN, Math.round(value)))
}

/**
 * 把存档里的通知 Webhook 读成合法地址。
 *
 * 只认 http(s)；手改坏的值（`javascript:`、`ftp://`、域名缺协议、数字、null）一律回落空串
 * （空串 = 关）。这里用回落而不是夹取：一个发不出去的地址留着只会每次推送都失败一次。
 *
 * @param value settings.json 里 `remote.notifyWebhook` 的原始值
 * @returns 可直接发请求的地址，或空串
 */
function readNotifyWebhook(value: unknown): string {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  return isHttpUrl(trimmed) ? trimmed : ''
}

/** 模式名形状，与 packages/config-core/presets.ts 的 PRESET_NAME 同一张表（改这里要两边一起改）。 */
const PRESET_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/

/**
 * 面板宽度认到多大：真上限是当时的窗口宽，由壳现场夹；这里只挡「明显不是宽度」的数
 * （负数、0、手改的 99999）。下限 100px 同理——窄于这个数任何面板都画不出东西。
 */
const PANEL_PX_MIN = 100
const PANEL_PX_MAX = 4000

/**
 * 读档里的面板几何。坏值**丢掉**而不是夹取：夹出来的 100px 侧栏用户没选过，
 * 留着反而挡住样式表默认值（缺键 = 用默认）。
 *
 * @param value settings.json 里 `ui.panelWidths` 的原始值
 * @returns 只含合法键的几何（可能为空对象）
 */
function readPanelWidths(value: unknown): PanelWidthsView {
  if (typeof value !== 'object' || value === null) return {}
  const source = value as Record<string, unknown>
  const widths: PanelWidthsView = {}
  for (const key of ['sidebar', 'thread', 'dock', 'diff'] as const) {
    const px = source[key]
    if (typeof px !== 'number' || !Number.isFinite(px)) continue
    const rounded = Math.round(px)
    if (rounded < PANEL_PX_MIN || rounded > PANEL_PX_MAX) continue
    widths[key] = rounded
  }
  if (typeof source.collapsed === 'boolean') widths.collapsed = source.collapsed
  return widths
}

/**
 * 清洗输入区草稿的宿主镜像：只收可恢复的字符串 / 数组形状，坏值丢掉；
 * 总量按字符预算封顶，避免手改坏档把 settings.json 读爆。
 *
 * 导出给 `runtime.setUiPrefs` 用：写入前按同一口径清洗，脏形状不落盘。
 */
export function sanitizeComposerDrafts(value: unknown): Record<string, ComposerDraftView> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const entries: Array<{ key: string; draft: ComposerDraftView; size: number }> = []
  let total = 0
  const MAX_KEYS = 50
  const MAX_KEY = 1024
  const MAX_VALUE = 200_000
  const MAX_TOTAL = 512 * 1024
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (key === '' || key.length > MAX_KEY) continue
    // 原型相关键直接拒绝：避免把 `__proto__` 之类的脏键带进偏好对象。
    if (key === '__proto__' || key === 'prototype' || key === 'constructor') continue
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue
    const record = raw as Record<string, unknown>
    const text = typeof record['value'] === 'string' ? record['value'].slice(0, MAX_VALUE) : ''
    // 先截数量再清洗，坏档里几十万条数组不会先被全量遍历/复制。
    const historyRaw = Array.isArray(record['history']) ? record['history'].slice(-50) : []
    const history = historyRaw.filter((item): item is string => typeof item === 'string').map((item) => item.slice(0, MAX_VALUE))
    const attachmentsRaw = Array.isArray(record['attachments']) ? record['attachments'].slice(0, 50) : []
    const attachments = attachmentsRaw.filter(
      (item): item is Record<string, unknown> => item !== null && typeof item === 'object' && !Array.isArray(item),
    )
    const draft: ComposerDraftView = { value: text, history, attachments }
    const size = JSON.stringify(draft).length + key.length
    // 超预算跳过这一条（而不是 break）：保留后面较新的草稿。
    if (total + size > MAX_TOTAL) continue
    total += size
    entries.push({ key, draft, size })
    while (entries.length > MAX_KEYS) {
      const dropped = entries.shift()
      if (dropped !== undefined) total -= dropped.size
    }
  }
  return Object.fromEntries(entries.map((entry) => [entry.key, entry.draft]))
}

/** 读偏好（文件缺失或损坏按默认处理，绝不因为偏好坏掉起不来）。 */
export function readPrefs(): DscPrefs {
  const prefs: DscPrefs = {
    defaultPolicy: null,
    defaultReviewer: null,
    defaultPermissionPreset: '',
    defaultEffort: null,
    defaultPreset: '',
    marketSources: [...DEFAULT_MARKET_SOURCES],
    closeToTray: true,
    // 出厂每次启动查一次：更新源是一次只读的 GitHub API 调用，代价很小；
    // 不想让它联网的用户在设置里改「不检查」。
    updateCheck: 'launch',
    // 出厂用默认那份 ~/.dsc/config.yaml（换过才非空，见字段注释）。
    configFile: '',
    ui: {
      sessionSort: 'manual',
      sessionGroup: 'workspace',
      archivedFilter: 'hide',
      workspaceOrder: [],
      workspaceAliases: {},
      // 出厂主题是 claude（暖米白）。2026-10-30 从 dark 改过来：这是产品默认口径，
      // 不是个人偏好——已经存过 settings.json 的用户不受影响（读档优先）。
      // 合法主题集合住在 contract/theme.ts，这里不另抄白名单。
      themeMode: DEFAULT_THEME_MODE,
      // 字号真源是 px（textSizePx）；fontSize 只是给还没升级的消费方读的派生值，
      // 出厂 14px → 1.0 倍（为什么不继续存倍率见 contract/fonts.ts 的说明）。
      textSizePx: FONT_SIZE_PX_DEFAULT,
      fontSize: fontScaleFromTextSizePx(FONT_SIZE_PX_DEFAULT),
      // 两套字体出厂都是空串 = 用内置栈，不覆盖样式表里垫着的兜底字体。
      textFontFamily: '',
      codeFontFamily: '',
      buttonScale: BUTTON_SCALE_DEFAULT,
      density: 'standard',
      // 动效默认全开；系统减少动态效果时由桌面/CSS 强制降级，见 contract 的 MotionPrefsView。
      motion: { ...DEFAULT_MOTION_PREFS },
      processFold: PROCESS_FOLD_DEFAULT,
      // 折叠时机与收起后显示的回复：出厂口径对齐参考实现（completion / all）。
      // 注意 all 是**有意**的默认值：折叠后屏幕上会多出阶段性回复，不要为了「保持现状」改成 final。
      collapseTiming: COLLAPSE_TIMING_DEFAULT,
      foldedReplies: FOLDED_REPLIES_DEFAULT,
      // 两个「默认态」开关：出厂都是折叠（与 0.6.3 的实际观感一致，升级不改变现状）。
      reasoningDefaultOpen: false,
      toolDefaultOpen: false,
      // 侧栏分组展开态与会话手动顺序：出厂都是空表（全部用默认行为）。
      sessionExpansion: {},
      sessionOrder: {},
      // 任务提醒三项：提醒音默认开（合成音，音量压得很低），后台系统通知默认开。
      turnCompleteSound: true,
      turnCompleteSoundVariant: 1,
      turnCompleteNotify: true,
      // TUI 状态栏段显隐：出厂口径在 contract 的 DEFAULT_STATUS_BAR_PREFS（0.6.62）。
      statusBar: { ...DEFAULT_STATUS_BAR_PREFS },
      // 面板几何：出厂全空（没拖过 = 用样式表默认宽）。
      panelWidths: {},
    },
    remote: { enabled: false, port: REMOTE_PORT_DEFAULT, lan: false, push: false, notifyWebhook: '' },
  }
  if (!existsSync(DSC_SETTINGS_JSON)) return prefs
  try {
    const doc = JSON.parse(readFileSync(DSC_SETTINGS_JSON, 'utf8')) as Record<string, unknown>
    if (typeof doc.closeToTray === 'boolean') {
      prefs.closeToTray = doc.closeToTray
    }
    // 检查更新时机：认不出的值回落「每次启动」（缺键也一样——老 settings.json 里没有它）。
    if (typeof doc.updateCheck === 'string' && UPDATE_CHECK_MODES.includes(doc.updateCheck as UpdateCheckMode)) {
      prefs.updateCheck = doc.updateCheck as UpdateCheckMode
    }
    // 活动配置文件：只认非空字符串（空串与缺键都表示「用默认那份」）。
    if (typeof doc.configFile === 'string' && doc.configFile.trim() !== '') {
      prefs.configFile = doc.configFile
    }
    if (typeof doc.ui === 'object' && doc.ui !== null) {
      const ui = doc.ui as Record<string, unknown>
      if (typeof ui.sessionSort === 'string' && SESSION_SORTS.includes(ui.sessionSort as SessionSortKey)) {
        prefs.ui.sessionSort = ui.sessionSort as SessionSortKey
      }
      if (typeof ui.sessionGroup === 'string' && SESSION_GROUPS.includes(ui.sessionGroup as SessionGroupKey)) {
        prefs.ui.sessionGroup = ui.sessionGroup as SessionGroupKey
      }
      if (typeof ui.archivedFilter === 'string' && ARCHIVED_FILTERS.includes(ui.archivedFilter as ArchivedFilter)) {
        prefs.ui.archivedFilter = ui.archivedFilter as ArchivedFilter
      }
      if (Array.isArray(ui.workspaceOrder)) {
        prefs.ui.workspaceOrder = [...new Set(ui.workspaceOrder.filter((entry): entry is string => typeof entry === 'string' && entry !== ''))]
      }
      if (typeof ui.workspaceAliases === 'object' && ui.workspaceAliases !== null) {
        for (const [cwd, alias] of Object.entries(ui.workspaceAliases as Record<string, unknown>)) {
          if (typeof alias !== 'string') continue
          const name = alias.replace(/\s+/g, ' ').trim().slice(0, ALIAS_LIMIT)
          if (name !== '') prefs.ui.workspaceAliases[cwd] = name
        }
      }
      // 外观：主题、字号（px 真源 + 派生倍率）、两套字体、按钮倍率、密度。
      // 老 settings.json 里没有后加的这几项，读不到就保持上面的默认值。
      if (isThemeMode(ui.themeMode)) {
        prefs.ui.themeMode = ui.themeMode
      }
      // 字号：真源是 px（textSizePx），读档三条路，顺序就是优先级：
      //   1. 有新键 textSizePx → 归一（坏值回落 14，越界夹进 10–22，小数取整）；
      //   2. 只有旧键 fontSize（0.85–1.35 的倍率，或 0.6 之前的 'sm' | 'md' | 'lg'）
      //      → 换算成 px（16 ← 1.12 与 'lg'），换算不出来（'大'、null）走第 3 条；
      //   3. 两者都没有 → 出厂 14px。
      // 为什么真源换成 px：用户说的是「16px」，倍率只是实现细节。存 px 之后设置页显示的
      // 数与实际画出来的数是同一个数，基准从 13 改到 14 也不会冒出「100% 却不是 14px」。
      // 这两条注释也解释了旧档怎么迁移：读的时候一次性换算，下一次写盘起就只会有 px。
      const textSizePx =
        ui.textSizePx !== undefined
          ? normalizeTextSizePx(ui.textSizePx)
          : (textSizePxFromLegacy(ui.fontSize) ?? FONT_SIZE_PX_DEFAULT)
      prefs.ui.textSizePx = textSizePx
      // fontSize 只读不写：界面里那批 `calc(Npx * scale)` 与旧消费方仍读倍率，
      // 所以每次读档都从 px 重算，绝不信档里存的倍率——否则改了基准（13→14）之后
      // 「存的倍率」和「设置页写的 px」就对不上，而且没人会再去改那个旧值。
      prefs.ui.fontSize = fontScaleFromTextSizePx(textSizePx)
      // 两套字体：非串 / 空串 / 超长 / 带 `;{}` 的值由 normalizeFontList 归一成空串或
      // 干净列表（空串 = 用内置栈，与缺键同义），所以这里不用再判类型。
      prefs.ui.textFontFamily = normalizeFontList(ui.textFontFamily)
      prefs.ui.codeFontFamily = normalizeFontList(ui.codeFontFamily)
      // 按钮缩放只有桌面端这一个写入方，存的是数字；NaN/Infinity 由 readButtonScale 回落 1。
      if (typeof ui.buttonScale === 'number') {
        prefs.ui.buttonScale = readButtonScale(ui.buttonScale)
      }
      if (typeof ui.density === 'string' && DENSITIES.includes(ui.density as UiDensity)) {
        prefs.ui.density = ui.density as UiDensity
      }
      // 过程折叠程度也只有桌面端这一个写入方，存的是四个字符串之一；
      // 认不出的值由 readProcessFold 回落 standard（老档里没这一项也是这条路）。
      if (ui.processFold !== undefined) {
        prefs.ui.processFold = readProcessFold(ui.processFold)
      }
      // 折叠时机与收起后显示的回复：认不出的值分别由 readCollapseTiming / readFoldedReplies
      // 回落 completion / all（老档里没这两项也是这条路），绝不因为坏值拦启动。
      if (ui.collapseTiming !== undefined) {
        prefs.ui.collapseTiming = readCollapseTiming(ui.collapseTiming)
      }
      if (ui.foldedReplies !== undefined) {
        prefs.ui.foldedReplies = readFoldedReplies(ui.foldedReplies)
      }
      // 两个默认态开关：老 settings.json 里没有，读不到就保持上面的 false。
      if (typeof ui.reasoningDefaultOpen === 'boolean') {
        prefs.ui.reasoningDefaultOpen = ui.reasoningDefaultOpen
      }
      if (typeof ui.toolDefaultOpen === 'boolean') {
        prefs.ui.toolDefaultOpen = ui.toolDefaultOpen
      }
      // 分组展开态：cwd → 布尔。只认这两种值，行数封顶 500（防手改坏档撑爆 settings.json）。
      if (typeof ui.sessionExpansion === 'object' && ui.sessionExpansion !== null) {
        const expansion: Record<string, boolean> = {}
        for (const [key, value] of Object.entries(ui.sessionExpansion)) {
          if (typeof value === 'boolean') expansion[key] = value
          if (Object.keys(expansion).length >= 500) break
        }
        prefs.ui.sessionExpansion = expansion
      }
      // 会话手动顺序：cwd → 路径序列。只留非空字符串，每表封顶 500 条。
      if (typeof ui.sessionOrder === 'object' && ui.sessionOrder !== null) {
        const order: Record<string, string[]> = {}
        for (const [key, value] of Object.entries(ui.sessionOrder)) {
          if (!Array.isArray(value)) continue
          const ids = value.filter((entry): entry is string => typeof entry === 'string' && entry !== '')
          if (ids.length > 0) order[key] = ids.slice(0, 500)
          if (Object.keys(order).length >= 500) break
        }
        prefs.ui.sessionOrder = order
      }
      // 任务提醒三项：老 settings.json 里没有，读不到就保持上面的默认值（都开、1 号音色）；
      // 音色编号由 readSoundVariant 夹回 1–14，坏值回落 1。
      if (typeof ui.turnCompleteSound === 'boolean') {
        prefs.ui.turnCompleteSound = ui.turnCompleteSound
      }
      if (ui.turnCompleteSoundVariant !== undefined) {
        prefs.ui.turnCompleteSoundVariant = readSoundVariant(ui.turnCompleteSoundVariant)
      }
      if (typeof ui.turnCompleteNotify === 'boolean') {
        prefs.ui.turnCompleteNotify = ui.turnCompleteNotify
      }
      // 动效偏好：缺键/坏档回落默认（都开）；只有显式 false 才关（`source.animations !== false`）。
      prefs.ui.motion = normalizeMotionPrefs(ui.motion)
      // 状态栏段显隐（0.6.62）：逐键白名单归一，缺键/坏键回落出厂默认。
      prefs.ui.statusBar = normalizeStatusBarPrefs(ui.statusBar)
      // 面板几何：桌面壳拖出来的宽度与侧栏收起。写方是世界限内的值（见 ui-shell 的
      // panels.ts），这里再挡一次脏值——手改档、旧版本残留、别的界面写坏了都从这条路进来。
      prefs.ui.panelWidths = readPanelWidths(ui.panelWidths)
      const drafts = sanitizeComposerDrafts(ui.composerDrafts)
      if (drafts !== undefined && Object.keys(drafts).length > 0) prefs.ui.composerDrafts = drafts
    }
    // 权限档与审阅者：读两个键，兼容旧档名。旧 `ai-review` 落成
    // 「自主模式 + 本人审阅」（AI 复核不能作为全局默认）；显式写了 reviewer 时只认 user。
    const rawReviewer = typeof doc.defaultReviewer === 'string' ? doc.defaultReviewer : ''
    if (doc.defaultPolicy === LEGACY_AI_REVIEW) {
      prefs.defaultPolicy = 'guarded'
      prefs.defaultReviewer = 'user'
    } else {
      if (typeof doc.defaultPolicy === 'string' && POLICIES.includes(doc.defaultPolicy as ApprovalPolicy)) {
        prefs.defaultPolicy = doc.defaultPolicy as ApprovalPolicy
      }
      if (REVIEWERS.includes(rawReviewer as ApprovalReviewer)) prefs.defaultReviewer = rawReviewer as ApprovalReviewer
    }
    if (typeof doc.defaultPermissionPreset === 'string' && PRESET_NAME.test(doc.defaultPermissionPreset.trim())) {
      prefs.defaultPermissionPreset = doc.defaultPermissionPreset.trim()
    }
    if (typeof doc.defaultEffort === 'string' && EFFORTS.includes(doc.defaultEffort as EffortLevel)) {
      prefs.defaultEffort = doc.defaultEffort as EffortLevel
    }
    // 默认模式：认不出的值（手改坏的中文、超长、带斜杠）一律回落出厂标准档，
    // 名字合法但文件不在了也由 presets 插件在启动时回落，不让一个坏偏好把会话卡住。
    if (typeof doc.defaultPreset === 'string' && PRESET_NAME.test(doc.defaultPreset.trim())) {
      prefs.defaultPreset = doc.defaultPreset.trim()
    }
    if (Array.isArray(doc.marketSources)) {
      const sources = doc.marketSources
        .filter((entry): entry is Record<string, unknown> => entry !== null && typeof entry === 'object')
        .map((entry) => ({ name: String(entry.name ?? ''), url: String(entry.url ?? '') }))
        .filter((entry) => entry.name !== '' && entry.url !== '')
      // 源清单还是「加 ClawHub / skills.sh 之前的那份出厂默认」就升级成新默认；
      // 用户自己动过（删、改、补）就一个字节都不碰。
      prefs.marketSources = isLegacyDefaultSources(sources) ? [...DEFAULT_MARKET_SOURCES] : sources
    }
    // 远程控制：老 settings.json 里没有这一段，读不到就保持上面的默认值（关着）；
    // 认不出的键一律不认（不往 prefs 里搬），坏值由 readRemotePort 夹回范围。
    if (typeof doc.remote === 'object' && doc.remote !== null) {
      const remote = doc.remote as Record<string, unknown>
      if (typeof remote.enabled === 'boolean') prefs.remote.enabled = remote.enabled
      if (typeof remote.lan === 'boolean') prefs.remote.lan = remote.lan
      if (remote.port !== undefined) prefs.remote.port = readRemotePort(remote.port)
      // 浏览器推送默认关：只认真正的布尔
      if (typeof remote.push === 'boolean') prefs.remote.push = remote.push
      // 通知 Webhook 默认空串：非 http(s) 的坏值回落空串（关掉），不让它每次推送都失败一次
      if (remote.notifyWebhook !== undefined) prefs.remote.notifyWebhook = readNotifyWebhook(remote.notifyWebhook)
    }
    return prefs
  } catch {
    return prefs
  }
}

/**
 * 合并并写盘偏好。`ui` 与 `remote` 是仅有的两个嵌套字段，所以深合并它们：调用方只传
 * 自己要改的那几项（例如只改端口）也不会把 enabled/lan 抹掉。
 */
export function writePrefs(patch: Partial<DscPrefs>): DscPrefs {
  const current = readPrefs()
  const next: DscPrefs = {
    ...current,
    ...patch,
    ui: { ...current.ui, ...patch.ui },
    remote: { ...current.remote, ...patch.remote },
  }
  // AI 复核只能按会话启用：全局默认审阅者永远落回 user。
  if (next.defaultReviewer === 'auto-review') next.defaultReviewer = 'user'
  mkdirSync(dirname(DSC_SETTINGS_JSON), { recursive: true })
  writeFileSync(DSC_SETTINGS_JSON, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  return next
}
