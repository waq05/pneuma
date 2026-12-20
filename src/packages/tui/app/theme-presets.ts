/**
 * TUI 主题预设（纯数据，不碰 React / ink）。
 *
 * 五套内置主题：Gentle Mist（默认暗色，对齐既有 theme.ts 雾蓝调）、Daylight（亮色）、
 * High Contrast（高对比）、Forest（森林）、Sunset（暖阳）。每套都提供完整的：
 * - `palette`：界面语义色（正文、强调、状态四色、按钮/pill、描边、表面等）；
 * - `syntax`：代码块语法高亮色；
 * - `diff`：增删行前景/背景/符号/上下文；
 * - `status`：权限/回合状态色（pending/done/failed/waiting/idle）。
 *
 * 颜色一律 6 位 hex；`themeByName` 对未知名字回退默认主题，绝不抛。
 *
 * @module dsc-tui/app/theme-presets
 */

/** 主题模式（给选择器分组/终端亮暗判断用）。 */
export type ThemeMode = 'dark' | 'light' | 'high-contrast'

/** 界面语义色板。 */
export interface ThemePalette {
  readonly text: string
  readonly accent: string
  readonly brand: string
  readonly ice: string
  readonly pale: string
  readonly success: string
  readonly error: string
  readonly warning: string
  readonly permission: string
  readonly userPrompt: string
  readonly merged: string
  readonly border: string
  readonly inactive: string
  readonly subtle: string
  readonly surface: string
  readonly surfaceText: string
  readonly pillBg: string
  readonly pillText: string
}

/** 代码块语法高亮色映射。 */
export interface ThemeSyntax {
  readonly keyword: string
  readonly string: string
  readonly number: string
  readonly comment: string
  readonly function: string
  readonly type: string
  readonly punctuation: string
  readonly variable: string
  readonly operator: string
  readonly builtin: string
  readonly constant: string
  readonly property: string
  readonly tag: string
  readonly attribute: string
  readonly regexp: string
  readonly escaped: string
  readonly invalid: string
}

/** diff 渲染色。 */
export interface ThemeDiff {
  readonly add: string
  readonly del: string
  readonly addBg: string
  readonly delBg: string
  readonly addSign: string
  readonly delSign: string
  readonly context: string
  readonly header: string
  readonly meta: string
  readonly gutter: string
}

/** 状态色（含 idle，便于统一取色）。 */
export interface ThemeStatus {
  readonly pending: string
  readonly done: string
  readonly failed: string
  readonly waiting: string
  readonly idle: string
}

/** 一套完整主题。 */
export interface ThemeTokens {
  readonly id: string
  readonly label: string
  readonly description: string
  readonly mode: ThemeMode
  readonly palette: ThemePalette
  readonly syntax: ThemeSyntax
  readonly diff: ThemeDiff
  readonly status: ThemeStatus
}

/** 默认主题 id。 */
export const DEFAULT_THEME_NAME = 'gentle-mist'

/** 内置主题表（默认主题排第一）。 */
export const TUI_THEMES: readonly ThemeTokens[] = [
  {
    id: 'gentle-mist',
    label: 'Gentle Mist',
    description: '默认暗色：雾蓝强调 + 暖白正文',
    mode: 'dark',
    palette: {
      text: '#E8E6E0',
      accent: '#7DA1DE',
      brand: '#4D6BFE',
      ice: '#93BEFF',
      pale: '#D7E4FF',
      success: '#82B89D',
      error: '#DA8A93',
      warning: '#D8B270',
      permission: '#ABC2EC',
      userPrompt: '#FFDF80',
      merged: '#B3A0D4',
      border: '#55606F',
      inactive: '#8D95A6',
      subtle: '#5E6673',
      surface: '#242B3A',
      surfaceText: '#C8CDD8',
      pillBg: '#5E88CC',
      pillText: '#1A1D24',
    },
    syntax: {
      keyword: '#C792EA',
      string: '#C3E88D',
      number: '#F78C6C',
      comment: '#7E8DA3',
      function: '#82AAFF',
      type: '#FFCB6B',
      punctuation: '#A6ACCD',
      variable: '#E8E6E0',
      operator: '#89DDFF',
      builtin: '#F07178',
      constant: '#FF9CAC',
      property: '#B2CCD6',
      tag: '#F07178',
      attribute: '#FFCB6B',
      regexp: '#C3E88D',
      escaped: '#89DDFF',
      invalid: '#DA8A93',
    },
    diff: {
      add: '#82B89D',
      del: '#DA8A93',
      addBg: '#1F3A2E',
      delBg: '#44242A',
      addSign: '#9BD1B4',
      delSign: '#F0A3AB',
      context: '#8D95A6',
      header: '#7DA1DE',
      meta: '#8D95A6',
      gutter: '#5E6673',
    },
    status: {
      pending: '#7DA1DE',
      done: '#82B89D',
      failed: '#DA8A93',
      waiting: '#D8B270',
      idle: '#8D95A6',
    },
  },
  {
    id: 'daylight',
    label: 'Daylight',
    description: '亮色：浅底深字，适合白底终端',
    mode: 'light',
    palette: {
      text: '#1F2430',
      accent: '#2F5FB3',
      brand: '#2B4FD8',
      ice: '#3F6FC4',
      pale: '#8FA9D8',
      success: '#1F7A4D',
      error: '#B3261E',
      warning: '#8A5A00',
      permission: '#255C9C',
      userPrompt: '#8A5A00',
      merged: '#6B4FA0',
      border: '#B8BFCC',
      inactive: '#5A6475',
      subtle: '#7C8798',
      surface: '#F3F5F9',
      surfaceText: '#1F2430',
      pillBg: '#2F5FB3',
      pillText: '#FFFFFF',
    },
    syntax: {
      keyword: '#7B3FA0',
      string: '#1F7A4D',
      number: '#B35C00',
      comment: '#667085',
      function: '#255C9C',
      type: '#8A5A00',
      punctuation: '#4B5563',
      variable: '#1F2430',
      operator: '#0F6B7A',
      builtin: '#B3261E',
      constant: '#A33F6B',
      property: '#3A5A8C',
      tag: '#B3261E',
      attribute: '#8A5A00',
      regexp: '#1F7A4D',
      escaped: '#0F6B7A',
      invalid: '#B3261E',
    },
    diff: {
      add: '#1F7A4D',
      del: '#B3261E',
      addBg: '#DCF2E3',
      delBg: '#FBE3E1',
      addSign: '#17653D',
      delSign: '#8F1D17',
      context: '#5A6475',
      header: '#2F5FB3',
      meta: '#5A6475',
      gutter: '#7C8798',
    },
    status: {
      pending: '#2F5FB3',
      done: '#1F7A4D',
      failed: '#B3261E',
      waiting: '#8A5A00',
      idle: '#5A6475',
    },
  },
  {
    id: 'high-contrast',
    label: 'High Contrast',
    description: '高对比：纯黑底 + 高亮前景',
    mode: 'high-contrast',
    palette: {
      text: '#FFFFFF',
      accent: '#00E5FF',
      brand: '#00B8FF',
      ice: '#80F0FF',
      pale: '#CCF7FF',
      success: '#5CFF8D',
      error: '#FF6B6B',
      warning: '#FFD400',
      permission: '#7FD7FF',
      userPrompt: '#FFEE00',
      merged: '#E0B3FF',
      border: '#A0A0A0',
      inactive: '#C0C0C0',
      subtle: '#909090',
      surface: '#000000',
      surfaceText: '#FFFFFF',
      pillBg: '#0050B8',
      pillText: '#FFFFFF',
    },
    syntax: {
      keyword: '#FF7AFF',
      string: '#7CFF7C',
      number: '#FFB86C',
      comment: '#B8B8B8',
      function: '#66D9FF',
      type: '#FFE066',
      punctuation: '#FFFFFF',
      variable: '#FFFFFF',
      operator: '#00FFFF',
      builtin: '#FF8A8A',
      constant: '#FF9EFF',
      property: '#A6E3FF',
      tag: '#FF8A8A',
      attribute: '#FFE066',
      regexp: '#7CFF7C',
      escaped: '#00FFFF',
      invalid: '#FF4D4D',
    },
    diff: {
      add: '#5CFF8D',
      del: '#FF6B6B',
      addBg: '#003D1F',
      delBg: '#4D0000',
      addSign: '#7CFF9E',
      delSign: '#FF8A8A',
      context: '#D0D0D0',
      header: '#00E5FF',
      meta: '#D0D0D0',
      gutter: '#B0B0B0',
    },
    status: {
      pending: '#00E5FF',
      done: '#5CFF8D',
      failed: '#FF6B6B',
      waiting: '#FFD400',
      idle: '#C0C0C0',
    },
  },
  {
    id: 'forest',
    label: 'Forest',
    description: '森林：深绿底 + 柔和草绿',
    mode: 'dark',
    palette: {
      text: '#E3EFE4',
      accent: '#7CCB9B',
      brand: '#3E9B6B',
      ice: '#9FD9B8',
      pale: '#D4F0DE',
      success: '#8FD9A8',
      error: '#E58C8C',
      warning: '#E4C07A',
      permission: '#A8D9BC',
      userPrompt: '#F2D58A',
      merged: '#B9A6D9',
      border: '#3E5A4A',
      inactive: '#8CA896',
      subtle: '#5E7A68',
      surface: '#14201A',
      surfaceText: '#C7DCCB',
      pillBg: '#4EAA7C',
      pillText: '#08130D',
    },
    syntax: {
      keyword: '#D7A6FF',
      string: '#A8E6A1',
      number: '#F0B378',
      comment: '#7F9A88',
      function: '#7CCBFF',
      type: '#F2D58A',
      punctuation: '#B8CCBE',
      variable: '#E3EFE4',
      operator: '#8FE0D0',
      builtin: '#F0A3A3',
      constant: '#F0B378',
      property: '#A8D9BC',
      tag: '#F0A3A3',
      attribute: '#F2D58A',
      regexp: '#A8E6A1',
      escaped: '#8FE0D0',
      invalid: '#E58C8C',
    },
    diff: {
      add: '#8FD9A8',
      del: '#E58C8C',
      addBg: '#1D3A2A',
      delBg: '#3D2424',
      addSign: '#A6E8BB',
      delSign: '#F0A3A3',
      context: '#8CA896',
      header: '#7CCB9B',
      meta: '#8CA896',
      gutter: '#5E7A68',
    },
    status: {
      pending: '#7CCB9B',
      done: '#8FD9A8',
      failed: '#E58C8C',
      waiting: '#E4C07A',
      idle: '#8CA896',
    },
  },
  {
    id: 'sunset',
    label: 'Sunset',
    description: '暖阳：暖棕底 + 琥珀强调',
    mode: 'dark',
    palette: {
      text: '#F3E9DD',
      accent: '#F0A868',
      brand: '#E8874A',
      ice: '#F5C28A',
      pale: '#FCE3C4',
      success: '#9CCB8A',
      error: '#E88A8A',
      warning: '#F2C14E',
      permission: '#E8B38A',
      userPrompt: '#FFD98A',
      merged: '#D0A8D8',
      border: '#5A4034',
      inactive: '#B09A8A',
      subtle: '#7A6558',
      surface: '#241A16',
      surfaceText: '#E0CFC0',
      pillBg: '#D97742',
      pillText: '#1C110C',
    },
    syntax: {
      keyword: '#F0A6C8',
      string: '#B8D98A',
      number: '#F5B06A',
      comment: '#9A8578',
      function: '#8FD0E8',
      type: '#F2C14E',
      punctuation: '#D4C2B4',
      variable: '#F3E9DD',
      operator: '#E8A868',
      builtin: '#E88A8A',
      constant: '#F5B06A',
      property: '#E8C49A',
      tag: '#E88A8A',
      attribute: '#F2C14E',
      regexp: '#B8D98A',
      escaped: '#E8A868',
      invalid: '#E88A8A',
    },
    diff: {
      add: '#9CCB8A',
      del: '#E88A8A',
      addBg: '#24331E',
      delBg: '#3D2020',
      addSign: '#B5DDA4',
      delSign: '#F0A3A3',
      context: '#B09A8A',
      header: '#F0A868',
      meta: '#B09A8A',
      gutter: '#7A6558',
    },
    status: {
      pending: '#F0A868',
      done: '#9CCB8A',
      failed: '#E88A8A',
      waiting: '#F2C14E',
      idle: '#B09A8A',
    },
  },
]

/** 昵称/显示名/中文名 → 规范 id。 */
const THEME_ALIASES: Readonly<Record<string, string>> = {
  default: 'gentle-mist',
  dark: 'gentle-mist',
  默认: 'gentle-mist',
  暗色: 'gentle-mist',
  雾蓝: 'gentle-mist',
  light: 'daylight',
  亮色: 'daylight',
  日间: 'daylight',
  contrast: 'high-contrast',
  高对比: 'high-contrast',
  高对比度: 'high-contrast',
  森林: 'forest',
  林间: 'forest',
  warm: 'sunset',
  'warm-sun': 'sunset',
  warm_sun: 'sunset',
  暖阳: 'sunset',
  暖色: 'sunset',
}

/**
 * 规范化主题名：trim、转小写、空白/下划线折叠成连字符，再查别名表。
 *
 * 未知名字返回规范化后的 slug（不强行当默认主题，方便调用方区分）；空串返回 ''。
 */
export function normalizeThemeName(name: string | null | undefined): string {
  if (typeof name !== 'string') return ''
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
  if (slug === '') return ''
  return THEME_ALIASES[slug] ?? slug
}

/** 判断名字/id 是否指向内置主题（走 `normalizeThemeName`，别名与显示名同样算内置）。 */
export function isBuiltinThemeId(id: string): boolean {
  if (typeof id !== 'string') return false
  const normalized = normalizeThemeName(id)
  if (normalized === '') return false
  return TUI_THEMES.some((theme) => theme.id === normalized)
}

/** 运行期自定义主题表（由 `/theme import` 从 tui-prefs 恢复；内置 id 优先，不覆盖内置）。 */
const customThemes: ThemeTokens[] = []

/** 设置当前自定义主题清单（覆盖式；规范化 id、去掉与内置/彼此的重复与非法项）。 */
export function setCustomThemes(themes: readonly ThemeTokens[]): void {
  customThemes.length = 0
  const seen = new Set(TUI_THEMES.map((theme) => theme.id))
  for (const theme of themes) {
    if (typeof theme !== 'object' || theme === null) continue
    const id = normalizeThemeName(theme.id)
    if (id === '' || seen.has(id)) continue
    if (typeof theme.palette !== 'object' || typeof theme.syntax !== 'object' || typeof theme.diff !== 'object' || typeof theme.status !== 'object') continue
    seen.add(id)
    customThemes.push({ ...theme, id })
  }
}

/** 清空自定义主题（测试隔离用）。 */
export function clearCustomThemes(): void {
  customThemes.length = 0
}

/** 按名字/id/别名取主题；未知名字回退默认主题（绝不返回 undefined）。 */
export function themeByName(name: string | null | undefined): ThemeTokens {
  const id = normalizeThemeName(name)
  const found = TUI_THEMES.find((theme) => theme.id === id) ?? customThemes.find((theme) => theme.id === id)
  if (found !== undefined) return found
  return TUI_THEMES.find((theme) => theme.id === DEFAULT_THEME_NAME) ?? TUI_THEMES[0]!
}

/** 主题列表（选择器用；默认主题排第一，其后内置与运行期自定义主题）。 */
export function listThemes(): readonly ThemeTokens[] {
  return customThemes.length === 0 ? TUI_THEMES : [...TUI_THEMES, ...customThemes]
}
