/**
 * 主题注册表：主题 id、明暗类别与首帧使用的颜色，全仓唯一一份口径。
 *
 * 为什么要放在契约层：主题值要走五条路——宿主读档（`core/prefs.ts`）、原生桥校验
 * （`core/native-bridge.ts`）、界面归一化（`ui-runtime/ui/appearance.ts`）、桌面主进程
 * 的窗口底色/原生控件配色（`desktop/electron/main/index.ts`）与设置页的选项列表
 * （`ui-settings/ui/ui.tsx`）。以前这五处各写一份 `['dark','light','claude','system']`，
 * 加一套主题要满仓补白名单，漏一处就出现「设置里能选、切过去不生效」或「首帧闪错色」。
 *
 * 这里只放**纯数据与纯函数**（无 import、无状态、不碰 DOM / 文件系统）：浏览器壳、
 * 宿主、桌面主进程和原样执行的 `ui-shell/public/theme.js` 都能消费同一套描述。
 *
 * 新增一套主题的最小步骤：
 *   1. 在本文件的 `THEME_DEFINITIONS` 加一项（id / kind / 展示名 labelKey / 首帧颜色）；
 *   2. 在 `ui-shell/public/theme.js` 的 `themes` 加同一项（kind / 首帧颜色；首帧脚本
 *      同步执行且不能 import，这份颜色表只能手写，漂移由 `scripts/ui-color-fallback-test.mjs` 拦）；
 *   3. 在 `tokens.css` 加 `:root[data-theme='<id>']` 的完整 token 块；
 *   4. 重跑 `node ui-shell/scripts/build-color-fallback.mjs` 生成老内核兜底色。
 *
 * `ui-shell/public/theme.js` 在样式之前同步执行，不能 import 模块；它的颜色表由
 * `scripts/ui-color-fallback-test.mjs` 与这里逐项比对，漂移会直接红。
 *
 * @module dsc/contract/theme
 */

/** 具体主题 id（真正落到 `data-theme` 上的值）。 */
export const THEME_DEFINITIONS = [
  {
    id: 'dark',
    kind: 'dark',
    /** 设置页主题下拉的展示名（i18n key；新增主题在界面字典里补同名条目即可）。 */
    labelKey: 'settings.ui.theme.dark',
    /** `ink` 是启动占位上的文字色（RGB 三段，不带 alpha）：深色底用白字，浅色底用黑字。 */
    boot: { page: '#151517', accent: '#5686fe', symbol: '#b7babf', ink: '255,255,255' },
  },
  {
    id: 'light',
    kind: 'light',
    labelKey: 'settings.ui.theme.light',
    boot: { page: '#f8f9fe', accent: '#0053fd', symbol: '#515154', ink: '0,0,0' },
  },
  {
    id: 'claude',
    kind: 'light',
    labelKey: 'settings.ui.theme.claude',
    boot: { page: '#faf9f5', accent: '#d97757', symbol: '#504d48', ink: '0,0,0' },
  },
] as const

/** 具体主题 id（不含 `system`）。 */
export type ThemeId = (typeof THEME_DEFINITIONS)[number]['id']

/** 主题的明暗类别：用于原生弹层、代码高亮等只关心深浅的地方。 */
export type ThemeKind = 'light' | 'dark'

/** 主题模式：选一套具体主题，或跟着系统的浅色偏好走。 */
export type ThemeMode = ThemeId | 'system'

/** 首帧 / 原生窗口画布需要的颜色。 */
export interface ThemeBootPaint {
  /** 页面底色（窗口首帧背景）。 */
  page: string
  /** 强调色（启动占位进度条）。 */
  accent: string
  /** 原生窗口控件区的图标色。 */
  symbol: string
  /** 启动占位文字色（`r,g,b`）。 */
  ink: string
}

/** 一套主题的完整描述。 */
export interface ThemeDefinition {
  id: ThemeId
  kind: ThemeKind
  /** 设置页下拉等界面处的展示名 i18n key（与 `settings.ui.theme.*` 复用同一套文案）。 */
  labelKey: string
  boot: ThemeBootPaint
}

/** 所有具体主题的 id，顺序与注册表一致。 */
export const THEME_IDS: readonly ThemeId[] = THEME_DEFINITIONS.map((theme) => theme.id)

/** 所有可保存的主题模式（具体主题 + `system`）。 */
export const THEME_MODES: readonly ThemeMode[] = [...THEME_IDS, 'system']

/** 出厂默认主题：Claude 暖米白（与 `core/prefs.ts` 一致）。 */
export const DEFAULT_THEME_MODE: ThemeMode = 'claude'

/** `system` 在系统为浅色 / 深色时落到的具体主题。 */
export const SYSTEM_LIGHT_THEME: ThemeId = 'light'
export const SYSTEM_DARK_THEME: ThemeId = 'dark'

const BY_ID: ReadonlyMap<string, ThemeDefinition> = new Map(
  THEME_DEFINITIONS.map((theme) => [theme.id, theme] as const),
)

/** 是不是一套具体主题（不含 `system`）。 */
export function isThemeId(value: unknown): value is ThemeId {
  return typeof value === 'string' && BY_ID.has(value)
}

/** 是不是合法的主题模式（具体主题或 `system`）。 */
export function isThemeMode(value: unknown): value is ThemeMode {
  return value === 'system' || isThemeId(value)
}

/**
 * 把任意运行期值归一成合法主题模式；认不出的回落出厂默认（Claude）。
 *
 * 设置页、宿主读档与 localStorage 镜像共用这一条，免得三处兜底各漂各的。
 */
export function normalizeThemeMode(value: unknown): ThemeMode {
  return isThemeMode(value) ? value : DEFAULT_THEME_MODE
}

/** 取一套具体主题的描述；传进来的不是合法主题 id 时抛错（类型保证不该发生）。 */
export function themeDefinitionOf(id: ThemeId): ThemeDefinition {
  const found = BY_ID.get(id)
  if (found === undefined) throw new Error(`未知主题：${String(id)}`)
  return found
}

/** 取一套具体主题的明暗类别。 */
export function themeKindOf(id: ThemeId): ThemeKind {
  return themeDefinitionOf(id).kind
}

/**
 * 把一个主题模式解析成真正落到 `data-theme` 上的具体主题。
 *
 * `system` 只在 `light / dark` 两套内置主题之间翻，不参与 `claude`——后者是固定的暖米白主题。
 *
 * @param mode 用户选的主题模式
 * @param prefersLight 系统当前是否处于浅色偏好
 */
export function resolveThemeId(mode: ThemeMode, prefersLight: boolean): ThemeId {
  if (mode !== 'system') return mode
  return prefersLight ? SYSTEM_LIGHT_THEME : SYSTEM_DARK_THEME
}

/**
 * 解析后主题的明暗类别（供 `data-theme-kind` 使用）。
 *
 * 为什么单独给一个属性：代码高亮 / 原生弹层这类地方只关心「浅底还是深底」，
 * 不该逐个枚举具体主题名；以后加新主题只写它的 `kind`，这些地方自动跟随。
 */
export function resolveThemeKind(mode: ThemeMode, prefersLight: boolean): ThemeKind {
  return themeKindOf(resolveThemeId(mode, prefersLight))
}
