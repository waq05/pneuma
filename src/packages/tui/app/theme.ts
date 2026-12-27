/**
 * TUI 排版常量表：真彩色板、文字三档、纵向间距、缩进、横向留白、状态色与行首标记。
 *
 * 色板对齐 dsh-TUI 的「Gentle Mist Blue」暗色系（0.6.58 起从 16 色 ANSI 名升级为
 * 真彩 hex；NO_COLOR / 老 256 色终端由 ink 的 dimColor 自动降级兜底）。语义分组：
 * 正文暖白、强调雾蓝、状态四色（进行中/完成/失败/等待）、权限蓝（行内代码/小标题/
 * 列表符号共用）、用户消息金、pill 蓝底深字、静止描边。
 *
 * 桌面端的同一套尺度在 `desktop/src/renderer/styles/tokens.css`（文字看
 * `--dsc-text-*`，间距看 `--dsc-sp-*`）。组件里不再写死 `margin*`、`padding*`、
 * `marginLeft` 或成串的空格缩进，改密度只改这个文件。
 *
 * @module dsc-tui/app/theme
 */
import { themeByName, type ThemeTokens } from './theme-presets.js'
import { registerSyntaxTheme, setDefaultSyntaxTheme } from './syntax.js'
import { applyColorLevel, type ColorLevel } from './terminal-enhancements.js'

/** 真彩色板（hex），单一真源——组件里不许再写颜色字面量。 */
export const PALETTE = {
  /** 正文暖白（终端默认前景通常偏灰白，这里统一钉住）。 */
  text: '#E8E6E0',
  /** 品牌雾蓝：提示符、光标、活动块描边、链接、进行中状态。 */
  accent: '#7DA1DE',
  /** 品牌深蓝（渐变上端，欢迎块大字用）。 */
  brand: '#4D6BFE',
  /** 冰蓝（渐变中段）。 */
  ice: '#93BEFF',
  /** 浅冰蓝（渐变下端）。 */
  pale: '#D7E4FF',
  /** 完成（雾绿）。 */
  success: '#82B89D',
  /** 失败与已拒绝（软玫瑰）。 */
  error: '#DA8A93',
  /** 等用户回应 / 警示（软琥珀）。 */
  warning: '#D8B270',
  /** 权限蓝：行内代码、markdown 小标题、列表符号。 */
  permission: '#ABC2EC',
  /** 用户消息金（对齐 dsh userPromptLabel）。 */
  userPrompt: '#FFDF80',
  /** 子代理紫。 */
  merged: '#B3A0D4',
  /** pill 蓝底（回到底部条）与其上的深字。 */
  pillBg: '#5E88CC',
  pillText: '#22262E',
  /** 静止描边（输入框、提示条的灰框）。 */
  border: '#55606F',
  /** 可交互但未激活（对齐 dsh 的 `inactive`）：刻度栏箭头这一档。 */
  inactive: '#8D95A6',
  /** 再暗一档（对齐 dsh 的 `subtle`）：未选中的刻度，只做位置提示。 */
  subtle: '#5E6673',
  /** 阴影面（工具卡表面）——也是刻度列悬浮读数条的底色（对齐 dsh 的 chip）。 */
  surface: '#242B3A',
  /** 悬浮读数条上的字。 */
  surfaceText: '#C8CDD8',
} as const satisfies Record<string, string>

/**
 * 两色线性插值（hex → rgb → lerp → hex）。
 *
 * 用途只有一个：流式 spinner 的**呼吸色**（对齐 dsh：品牌蓝 ↔ 冰蓝按正弦来回，约 0.5 秒
 * 一个来回）。终端里没有字号/透明度，颜色是唯一还能动的维度。
 *
 * 两端必须是 6 位 hex；拿不到就原样返回 `a`——降级终端（16 色名）宁可不动也不出错。
 */
export function mixHex(a: string, b: string, t: number): string {
  const parse = (hex: string): [number, number, number] | null => {
    const match = /^#([0-9a-f]{6})$/i.exec(hex)
    if (match === null) return null
    const value = Number.parseInt(match[1]!, 16)
    return [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff]
  }
  const from = parse(a)
  const to = parse(b)
  if (from === null || to === null) return a
  const ratio = Math.max(0, Math.min(1, t))
  const channel = (index: 0 | 1 | 2): string =>
    Math.round(from[index] + (to[index] - from[index]) * ratio)
      .toString(16)
      .padStart(2, '0')
  return `#${channel(0)}${channel(1)}${channel(2)}`
}

/** 可直接展开进 `<Text>` 的文字样式，用法：`<Text {...TEXT.body}>…</Text>`。 */
export interface TextStyle {
  readonly color?: string
  readonly dimColor?: boolean
  readonly bold?: boolean
  readonly italic?: boolean
}

/** 文字三档，对应渲染层 `--dsc-text-primary` / `-secondary` / `-scaffold`。 */
export const TEXT = {
  /** 正文与用户输入：暖白前景，不加粗，永远是画面里最亮的一档。 */
  body: { color: PALETTE.text, bold: false },
  /** 次要信息（时间戳、耗时、token 统计、路径、说明文字）：暗淡色，禁止用亮色。 */
  secondary: { dimColor: true, bold: false },
  /** 状态与结果标签（完成、失败、已拒绝、思考中）：暗淡色，再按需叠 `STATUS_COLOR`。 */
  label: { dimColor: true, bold: false },
} as const satisfies Record<'body' | 'secondary' | 'label', TextStyle>

/**
 * 状态色，语义对齐渲染层的 `--dsc-green` / `--dsc-red` / `--dsc-cyan` / `--dsc-yellow`。
 * 中性态不给颜色，只靠暗淡色表示，避免状态色贬值。
 */
export const STATUS_COLOR = {
  /** 空闲：无状态色。 */
  idle: undefined,
  /** 进行中：思考中、执行中、运行中的工具调用。 */
  pending: PALETTE.accent,
  /** 完成。 */
  done: PALETTE.success,
  /** 失败与已拒绝。 */
  failed: PALETTE.error,
  /** 等用户回应：等待审批、一次性提示。 */
  waiting: PALETTE.warning,
} as const satisfies Record<string, string | undefined>

/** 纵向间距，单位是终端行（终端只能整行走，渲染层的 4px 网格在这里落不成半格）。 */
export const GAP = {
  /** 0 档：块内部贴排（markdown 块与块之间的空行由 MarkdownView 自己声明）。 */
  none: 0,
  /** 1 档：条目之间、弹出块与会话流之间的分隔。 */
  tight: 1,
  /** 2 档：整段留白，给需要明显分组的块留着。 */
  block: 2,
} as const

/** 缩进，单位是半角列。 */
export const INDENT = {
  /** 工具行本身贴左排：行首图标已经占了位置。 */
  tool: 0,
  /** 参数摘要、结果摘要这类展开块统一缩两格。 */
  detail: 2,
} as const

/** 横向留白，单位是半角列。 */
export const PAD = {
  /** 描边框之内的左右内边距。 */
  inline: 1,
  /** 同一行里两个字段之间的间隔（状态栏字段、候选项的标签与说明）。 */
  field: 2,
  /** 整帧左右页边距（对齐 dsh PageMargin normal 的 2 列）。 */
  page: 2,
} as const

/** 行首标记位，两项等宽两格：未选中项用空格补位，标签才不会左右跳。 */
export const MARK = {
  /** 列表选中项。 */
  selected: '❯ ',
  /** 未选中项的等宽补位。 */
  idle: '  ',
} as const

/** 行内分隔符，统一用间隔号与固定空格，免得一处写 `·` 一处写成串空格。 */
export const SEP = {
  /** 一行里并列几段信息时的分隔（工具行的名称 / 参数 / 状态）。 */
  dot: ' · ',
  /** 只靠留白分隔的两段信息，宽度与 `PAD.field` 一致。 */
  gap: '  ',
} as const

/**
 * 差异渲染色：unified diff 的新增/删除行（审批卡「将做的改动」、轮尾文件更改卡共用）。
 * 语义与完成/失败同源（绿/红），单独命名是免得语义漂移——diff 行不是状态。
 */
export const DIFF_COLOR = {
  /** 新增行。 */
  add: PALETTE.success,
  /** 删除行。 */
  del: PALETTE.error,
} as const

/**
 * context 条按内容类型的分段色（0.6.60 批三）：沿用 dsh StatusMetrics 的蓝色系
 * 谱系（system → tools 由深到亮，语义就是「越新越亮」），但整体提亮一档——
 * dsh 的深海军蓝系按它自家的浅灰空闲段设计，压在 Pneuma 的深色空闲段上会沉底看不见。
 * 顺序与 core/estimateRequestSegments 的五段一一对应。
 */
export const CONTEXT_SEGMENTS = [
  { key: 'system', color: '#2B3D78' },
  { key: 'prompt', color: '#344A92' },
  { key: 'assistant', color: '#4D6BFE' },
  { key: 'thinking', color: '#5A7CFF' },
  { key: 'tools', color: '#93BEFF' },
] as const

/** 强调色：输入行提示符、光标、活动块的描边，对应渲染层的 `--dsc-accent`。 */
export let ACCENT: string = PALETTE.accent

/**
 * 右侧轮数刻度栏的配色（对齐 dsh-TUI）：当前视口所在的那一轮用**与正文同色**的亮线，
 * 其余刻度退到 `subtle`，可点的箭头是 `inactive`、没有目标的暗一档。
 *
 * 为什么不给活动刻度上强调蓝：刻度是导航辅助，蓝色是「进行中/焦点」的语义色，
 * 一条蓝线挂在正文右侧最抢眼的位置，读起来像状态而不是位置。
 */
export const RAIL_COLOR = {
  active: PALETTE.text,
  idle: PALETTE.subtle,
  arrow: PALETTE.inactive,
  arrowOff: PALETTE.subtle,
} as const

/** 描边色：默认灰描边，活动块用强调色，告警用琥珀。 */
export const BORDER = {
  frame: PALETTE.border,
  active: ACCENT,
  alert: PALETTE.warning,
} as const


// ── 主题切换（P1 G1/E5） ──────────────────────────────────────────────────────
//
// 既有组件都是按导入的 `PALETTE` / `TEXT` / `STATUS_COLOR` 等对象的**属性**在渲染时读色，
// 所以切换主题只需原地更新这些对象的字段（对象身份不变，导入方不用改）；`ACCENT` 是
// 字符串，用 ES 模块 live binding 重新赋值。`applyTheme` 同时把语法高亮的默认主题换成
// 由当前主题 token 生成的 shiki 主题，代码块/界面一起变。

let activeThemeName = 'gentle-mist'
/**
 * 每个主题 id 当前注册的语法主题名与内容签名。
 *
 * 名字只有两个槽位（`tui-<id>` / `tui-<id>-alt`）：同 id 换配色时切到另一个槽位，
 * 避开 shiki `setTheme` 的 `_lastTheme` 缓存导致同名重载不生效，同时注册表大小按
 * 主题 id 数 × 2 有界；签名不变则跳过重注册。
 */
interface RegisteredSyntaxTheme {
  signature: string
  name: string
  slot: 0 | 1
}
const registeredThemes = new Map<string, RegisteredSyntaxTheme>()
let activeColorLevel: ColorLevel = 'truecolor'

/** 设置当前配色量化级别（256/16 时主题色就近量化；truecolor/none 保持原 hex）。 */
export function setThemeColorLevel(level: ColorLevel): void {
  activeColorLevel = level
}

export function themeColorLevel(): ColorLevel {
  return activeColorLevel
}

function quantizeHex(hex: string): string {
  if (activeColorLevel !== '256' && activeColorLevel !== '16') return hex
  return applyColorLevel(hex, activeColorLevel) ?? hex
}

function quantizeTheme(theme: ThemeTokens): ThemeTokens {
  if (activeColorLevel !== '256' && activeColorLevel !== '16') return theme
  const mapGroup = <T extends object>(group: T): T => {
    const out: Record<string, string> = {}
    for (const [key, value] of Object.entries(group)) out[key] = quantizeHex(String(value))
    return out as T
  }
  return {
    ...theme,
    palette: mapGroup(theme.palette),
    syntax: mapGroup(theme.syntax),
    diff: mapGroup(theme.diff),
    status: mapGroup(theme.status),
  }
}

function shikiThemeOf(theme: ThemeTokens): Record<string, unknown> {
  return {
    name: `tui-${theme.id}`,
    type: theme.mode === 'light' ? 'light' : 'dark',
    colors: {
      'editor.background': theme.palette.surface,
      'editor.foreground': theme.palette.text,
    },
    tokenColors: [
      { settings: { foreground: theme.syntax.variable } },
      { scope: ['comment', 'punctuation.definition.comment'], settings: { foreground: theme.syntax.comment, fontStyle: 'italic' } },
      { scope: ['keyword', 'keyword.control', 'storage', 'storage.type', 'storage.modifier'], settings: { foreground: theme.syntax.keyword } },
      { scope: ['string', 'string.quoted', 'string.template', 'punctuation.definition.string'], settings: { foreground: theme.syntax.string } },
      { scope: ['constant.numeric', 'constant.language', 'constant.character'], settings: { foreground: theme.syntax.number } },
      { scope: ['constant', 'variable.other.constant', 'support.constant'], settings: { foreground: theme.syntax.constant } },
      { scope: ['entity.name.function', 'support.function', 'meta.function-call'], settings: { foreground: theme.syntax.function } },
      { scope: ['entity.name.type', 'entity.name.class', 'support.type', 'support.class'], settings: { foreground: theme.syntax.type } },
      { scope: ['keyword.operator', 'punctuation.separator', 'punctuation.terminator'], settings: { foreground: theme.syntax.operator } },
      { scope: ['variable', 'variable.other', 'meta.definition.variable'], settings: { foreground: theme.syntax.variable } },
      { scope: ['entity.name.tag'], settings: { foreground: theme.syntax.tag } },
      { scope: ['entity.other.attribute-name'], settings: { foreground: theme.syntax.attribute } },
      { scope: ['string.regexp'], settings: { foreground: theme.syntax.regexp } },
      { scope: ['constant.character.escape'], settings: { foreground: theme.syntax.escaped } },
      { scope: ['invalid', 'invalid.illegal'], settings: { foreground: theme.syntax.invalid } },
      { scope: ['punctuation', 'meta.brace'], settings: { foreground: theme.syntax.punctuation } },
      { scope: ['support.type.property-name', 'variable.other.property', 'meta.object-literal.key'], settings: { foreground: theme.syntax.property } },
    ],
  }
}

function syntaxThemeSignature(theme: ThemeTokens): string {
  return JSON.stringify(shikiThemeOf(theme))
}

function syntaxThemeSlotName(themeId: string, slot: 0 | 1): string {
  return slot === 0 ? `tui-${themeId}` : `tui-${themeId}-alt`
}

/** 当前主题 id。 */
export function activeTheme(): string {
  return activeThemeName
}

/**
 * 切换 TUI 主题（未知名字回落默认主题）。原地更新所有颜色对象并注册/启用语法主题；
 * 返回解析后的主题对象。
 */
export function applyTheme(name: string | null | undefined): ThemeTokens {
  const rawTheme = themeByName(name)
  const theme = quantizeTheme(rawTheme)
  activeThemeName = theme.id
  const palette = PALETTE as unknown as Record<string, string>
  for (const [key, value] of Object.entries(theme.palette)) palette[key] = value
  const text = TEXT as unknown as Record<string, { color?: string; dimColor?: boolean; bold?: boolean }>
  text.body = { color: theme.palette.text, bold: false }
  text.secondary = { dimColor: true, bold: false }
  text.label = { dimColor: true, bold: false }
  const status = STATUS_COLOR as unknown as Record<string, string | undefined>
  status.idle = undefined
  status.pending = theme.status.pending
  status.done = theme.status.done
  status.failed = theme.status.failed
  status.waiting = theme.status.waiting
  const diff = DIFF_COLOR as unknown as Record<string, string>
  diff.add = theme.diff.add
  diff.del = theme.diff.del
  const rail = RAIL_COLOR as unknown as Record<string, string>
  rail.active = theme.palette.text
  rail.idle = theme.palette.subtle
  rail.arrow = theme.palette.inactive
  rail.arrowOff = theme.palette.subtle
  const border = BORDER as unknown as Record<string, string>
  border.frame = theme.palette.border
  border.active = theme.palette.accent
  border.alert = theme.palette.warning
  ACCENT = theme.palette.accent
  const signature = syntaxThemeSignature(theme)
  let registered = registeredThemes.get(theme.id)
  if (registered === undefined || registered.signature !== signature) {
    const slot: 0 | 1 = registered === undefined ? 0 : registered.slot === 0 ? 1 : 0
    const name = syntaxThemeSlotName(theme.id, slot)
    if (registerSyntaxTheme(name, shikiThemeOf(theme) as never)) {
      registered = { signature, name, slot }
      registeredThemes.set(theme.id, registered)
    }
  }
  setDefaultSyntaxTheme(registered?.name)
  return theme
}
