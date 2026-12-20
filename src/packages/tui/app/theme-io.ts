/**
 * 主题导入/导出、自动明暗与预览（纯模块，不碰 React / ink）。
 *
 * - `parseThemeJson`：从 JSON 文本导入自定义主题。缺字段回落到基准预设（`base`/`extends`，
 *   没写时按 id 找内置主题，再退回默认主题）；缺 id 时生成不与内置冲突的 `custom-<slug>`
 *   / `custom-<hash>`；颜色只接受 `#rrggbb` / `#rgb`（归一成大写 6 位）；id 规范化成安全
 *   slug（防路径分隔符与控制字符）；限制 JSON 大小与字段长度。
 * - `serializeTheme`：按固定键序导出主题 JSON，可被 `parseThemeJson` 无损读回。
 * - `listThemeDefinitions`：内置 5 套 + 自定义主题清单（内置优先，自定义去重）。
 * - `detectBackgroundScheme` / `resolveAutoTheme`：从 `prefers-color-scheme` 与终端环境
 *   变量识别明暗，自动映射到默认预设（暗 → `gentle-mist`，亮 → `daylight`）。
 * - `themeToPreviewRows`：主题选择器用的色块预览分组。
 *
 * @module dsc-tui/app/theme-io
 */
import {
  DEFAULT_THEME_NAME,
  TUI_THEMES,
  isBuiltinThemeId,
  themeByName,
  type ThemeMode,
  type ThemeTokens,
} from './theme-presets.js'

/** 主题 JSON 文本 UTF-8 上限（字节）。 */
export const MAX_THEME_JSON_BYTES = 32 * 1024
/** 规范化主题 id 的最大长度。 */
export const MAX_THEME_ID_LENGTH = 32
/** 主题显示名最大长度。 */
export const MAX_THEME_LABEL_LENGTH = 64
/** 主题说明最大长度。 */
export const MAX_THEME_DESCRIPTION_LENGTH = 200

/** 允许的主题模式。 */
export const THEME_MODES: readonly ThemeMode[] = ['dark', 'light', 'high-contrast']

/** 明暗识别结果。 */
export type ColorScheme = 'dark' | 'light'

/** 环境变量快照（测试可注入任意对象）。 */
export type ThemeEnv = Readonly<Record<string, string | undefined>>

/** 远端/外层终端传来的背景提示。 */
export interface RemoteSchemeHint {
  /** 明暗值（dark / light / 别名）。 */
  readonly scheme?: string | null
  /** 背景色（#rgb / #rrggbb 或 dark / light / 颜色名）。 */
  readonly background?: string | null
  /** 远端环境变量。 */
  readonly env?: ThemeEnv
}

/** `remotes` 数组元素：字符串（明暗或背景 hex）、对象提示或空值。 */
export type RemoteBackgroundHint = string | RemoteSchemeHint | null | undefined

/** 自动明暗解析入参。 */
export interface AutoThemePreferences {
  /** 系统/宿主给出的 prefers-color-scheme 值（dark / light）。 */
  readonly prefersColorScheme?: string | null
  /** 环境变量；省略时读 process.env。 */
  readonly env?: ThemeEnv
  /** 外层终端/远端提示。 */
  readonly remotes?: readonly RemoteBackgroundHint[]
  /** 暗色映射目标（默认 `gentle-mist`）。 */
  readonly darkTheme?: string
  /** 亮色映射目标（默认 `daylight`）。 */
  readonly lightTheme?: string
}

/** 主题清单条目：完整 tokens + 来源。 */
export interface ThemeDefinition extends ThemeTokens {
  readonly source: 'builtin' | 'custom'
  readonly builtin: boolean
}

/** 预览色块行。 */
export interface ThemePreviewRow {
  readonly id: string
  readonly label: string
  readonly colors: readonly string[]
}

/** `parseThemeJson` 返回值。 */
export type ThemeParseResult =
  | { readonly ok: true; readonly theme: ThemeTokens }
  | { readonly ok: false; readonly error: string }

const HEX_COLOR_PATTERN = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i

/** 读取对象（非 null、非数组）。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 规范化颜色：只接受 `#rrggbb` / `#rgb`，输出大写 6 位；非法返回 null。
 */
export function normalizeThemeColor(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  const match = HEX_COLOR_PATTERN.exec(trimmed)
  if (match === null) return null
  const digits = match[1]!.toUpperCase()
  if (digits.length === 3) {
    return `#${digits[0]!}${digits[0]!}${digits[1]!}${digits[1]!}${digits[2]!}${digits[2]!}`
  }
  return `#${digits}`
}

/**
 * 规范化主题 id：小写、空白/下划线折成连字符，只保留 `[a-z0-9-]`，去掉首尾连字符并
 * 截断到 `MAX_THEME_ID_LENGTH`。路径分隔符、点号与控制字符一并剔除；空结果返回 null。
 */
export function normalizeThemeId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  let slug = raw
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
  if (slug.length > MAX_THEME_ID_LENGTH) slug = slug.slice(0, MAX_THEME_ID_LENGTH).replace(/-+$/g, '')
  return slug === '' ? null : slug
}

/** FNV-1a 32 位哈希（8 位十六进制）：给缺 id 的自定义主题生成稳定的短后缀。 */
function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

/**
 * 为缺 id 的导入主题生成非内置 id：优先 `custom-<slug(label)>`；label 无法 slug（如纯中文）
 * 或撞内置时退回 `custom-<内容哈希>`。结果长度不超过 `MAX_THEME_ID_LENGTH`。
 */
function generatedCustomThemeId(label: string, fingerprint: string): string {
  const slug = normalizeThemeId(label)
  if (slug !== null) {
    const maxSuffix = MAX_THEME_ID_LENGTH - 'custom-'.length
    const candidate = `custom-${slug.slice(0, maxSuffix).replace(/-+$/g, '')}`
    if (candidate !== 'custom-' && !isBuiltinThemeId(candidate)) return candidate
  }
  return `custom-${fnv1aHex(fingerprint)}`
}

function mergeColorGroup<T extends object>(
  base: T,
  raw: unknown,
  path: string,
): { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string } {
  const baseRecord = base as unknown as Record<string, string>
  if (raw === undefined) return { ok: true, value: { ...base } }
  if (!isRecord(raw)) return { ok: false, error: `${path} 必须是对象` }
  const out: Record<string, string> = {}
  for (const key of Object.keys(baseRecord)) {
    const provided = raw[key]
    if (provided === undefined) {
      out[key] = baseRecord[key]!
      continue
    }
    const color = normalizeThemeColor(provided)
    if (color === null) {
      return {
        ok: false,
        error: `${path}.${key} 颜色非法：${JSON.stringify(provided)}（要求 #rrggbb 或 #rgb）`,
      }
    }
    out[key] = color
  }
  return { ok: true, value: out as unknown as T }
}

function readText(
  source: Record<string, unknown>,
  key: string,
  fallback: string,
  maxLength: number,
  allowEmpty: boolean,
): { readonly ok: true; readonly value: string } | { readonly ok: false; readonly error: string } {
  const raw = source[key]
  if (raw === undefined) return { ok: true, value: fallback }
  if (typeof raw !== 'string') return { ok: false, error: `${key} 必须是字符串` }
  const value = raw.trim()
  if (!allowEmpty && value === '') return { ok: false, error: `${key} 不能为空` }
  if (value.length > maxLength) {
    return { ok: false, error: `${key} 过长（上限 ${String(maxLength)} 字符）` }
  }
  return { ok: true, value }
}

/**
 * 解析主题 JSON 文本。
 *
 * 失败返回 `{ ok: false, error }`（不抛异常）；成功返回归一后的 `{ ok: true, theme }`。
 * 基准预设：`base`（或别名 `extends`）→ 原 id 对应的内置主题 → 默认预设。
 */
export function parseThemeJson(text: string): ThemeParseResult {
  if (typeof text !== 'string') return { ok: false, error: '主题 JSON 必须是字符串' }
  if (new TextEncoder().encode(text).length > MAX_THEME_JSON_BYTES) {
    return {
      ok: false,
      error: `主题 JSON 过大（上限 ${String(MAX_THEME_JSON_BYTES)} 字节）`,
    }
  }
  const trimmed = text.trim()
  if (trimmed === '') return { ok: false, error: '主题 JSON 为空' }

  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { ok: false, error: `主题 JSON 解析失败：${message}` }
  }
  if (!isRecord(parsed)) return { ok: false, error: '主题 JSON 顶层必须是对象' }
  const source = parsed

  const rawBase = source['base'] ?? source['extends']
  if (rawBase !== undefined && typeof rawBase !== 'string') {
    return { ok: false, error: 'base 必须是字符串' }
  }
  const rawId = source['id']
  if (rawId !== undefined && typeof rawId !== 'string') {
    return { ok: false, error: 'id 必须是字符串' }
  }
  let explicitId: string | null = null
  if (typeof rawId === 'string') {
    explicitId = normalizeThemeId(rawId)
    if (explicitId === null) return { ok: false, error: 'id 非法：规范化后为空' }
  }
  const idLookup = typeof rawId === 'string' ? rawId : undefined
  const baseName = typeof rawBase === 'string' && rawBase.trim() !== '' ? rawBase : idLookup
  const base = themeByName(baseName)

  const label = readText(source, 'label', base.label, MAX_THEME_LABEL_LENGTH, false)
  if (!label.ok) return label
  const description = readText(
    source,
    'description',
    base.description,
    MAX_THEME_DESCRIPTION_LENGTH,
    true,
  )
  if (!description.ok) return description

  let mode: ThemeMode = base.mode
  const rawMode = source['mode']
  if (rawMode !== undefined) {
    if (typeof rawMode !== 'string' || !(THEME_MODES as readonly string[]).includes(rawMode)) {
      return { ok: false, error: `mode 非法：${JSON.stringify(rawMode)}（可选 dark/light/high-contrast）` }
    }
    mode = rawMode as ThemeMode
  }

  const palette = mergeColorGroup(base.palette, source['palette'], 'palette')
  if (!palette.ok) return palette
  const syntax = mergeColorGroup(base.syntax, source['syntax'], 'syntax')
  if (!syntax.ok) return syntax
  const diff = mergeColorGroup(base.diff, source['diff'], 'diff')
  if (!diff.ok) return diff
  const status = mergeColorGroup(base.status, source['status'], 'status')
  if (!status.ok) return status

  const id =
    explicitId ??
    generatedCustomThemeId(
      label.value,
      JSON.stringify({
        label: label.value,
        description: description.value,
        mode,
        palette: palette.value,
        syntax: syntax.value,
        diff: diff.value,
        status: status.value,
      }),
    )

  return {
    ok: true,
    theme: {
      id,
      label: label.value,
      description: description.value,
      mode,
      palette: palette.value,
      syntax: syntax.value,
      diff: diff.value,
      status: status.value,
    },
  }
}

function orderedGroup<K extends string>(
  group: Readonly<Record<K, string>>,
  reference: Readonly<Record<K, string>>,
): Record<K, string> {
  const out = {} as Record<K, string>
  for (const key of Object.keys(reference) as K[]) {
    out[key] = group[key] ?? reference[key]
  }
  return out
}

/**
 * 序列化主题为可再导入的 JSON 文本（固定键序、2 空格缩进、末尾换行）。
 * 与 `parseThemeJson` 组成幂等往返：`parseThemeJson(serializeTheme(theme)).theme` 与原值一致。
 */
export function serializeTheme(theme: ThemeTokens): string {
  const basePreset = TUI_THEMES[0]!
  const payload = {
    id: normalizeThemeId(theme.id) ?? theme.id,
    label: theme.label,
    description: theme.description,
    mode: theme.mode,
    palette: orderedGroup(theme.palette, basePreset.palette),
    syntax: orderedGroup(theme.syntax, basePreset.syntax),
    diff: orderedGroup(theme.diff, basePreset.diff),
    status: orderedGroup(theme.status, basePreset.status),
  }
  return `${JSON.stringify(payload, null, 2)}\n`
}

/**
 * 内置主题 + 自定义主题清单（内置在前；自定义 id 规范化后去重，与内置冲突或非法 id 跳过）。
 */
export function listThemeDefinitions(
  custom: readonly ThemeTokens[] = [],
): readonly ThemeDefinition[] {
  const out: ThemeDefinition[] = []
  const seen = new Set<string>()
  for (const theme of TUI_THEMES) {
    seen.add(theme.id)
    out.push({ ...theme, source: 'builtin', builtin: true })
  }
  if (!Array.isArray(custom)) return out
  for (const entry of custom) {
    if (typeof entry !== 'object' || entry === null) continue
    const id = normalizeThemeId((entry as ThemeTokens).id)
    if (id === null || seen.has(id)) continue
    seen.add(id)
    const candidate = entry as ThemeTokens
    out.push({ ...candidate, id, source: 'custom', builtin: false })
  }
  return out
}

/** 值是否是「亮/暗/别名」文字提示。 */
function parseSchemeValue(value: unknown): ColorScheme | null {
  if (typeof value !== 'string') return null
  let lowered = value.trim().toLowerCase()
  if (lowered === '') return null
  lowered = lowered.replace(/^prefers-color-scheme\s*:\s*/, '').trim()
  if (lowered === 'dark' || lowered === 'dark-mode' || lowered === 'dark mode') return 'dark'
  if (lowered === 'light' || lowered === 'light-mode' || lowered === 'light mode') return 'light'
  if (lowered === 'black' || lowered === 'night') return 'dark'
  if (lowered === 'white' || lowered === 'day') return 'light'
  return null
}

/** 颜色 hex → 亮度判断明暗（平均通道 > 128 记为亮底）。 */
function schemeFromHex(value: unknown): ColorScheme | null {
  const color = normalizeThemeColor(value)
  if (color === null) return null
  const r = Number.parseInt(color.slice(1, 3), 16)
  const g = Number.parseInt(color.slice(3, 5), 16)
  const b = Number.parseInt(color.slice(5, 7), 16)
  return (r + g + b) / 3 > 128 ? 'light' : 'dark'
}

/** ITERM_PROFILE / 终端配置名：含 light/亮 判亮，含 dark/暗 判暗。 */
function schemeFromProfileName(value: unknown): ColorScheme | null {
  if (typeof value !== 'string') return null
  const lowered = value.trim().toLowerCase()
  if (lowered === '') return null
  if (lowered.includes('light') || lowered.includes('亮')) return 'light'
  if (lowered.includes('dark') || lowered.includes('暗')) return 'dark'
  return null
}

/** COLORFGBG（`fg;bg`）：背景色号 0–6 判暗、7–15 判亮。 */
function schemeFromColorFgBg(value: unknown): ColorScheme | null {
  if (typeof value !== 'string') return null
  const parts = value.trim().split(';')
  if (parts.length < 2) return null
  const bg = Number.parseInt(parts[parts.length - 1]!.trim(), 10)
  if (!Number.isInteger(bg)) return null
  if (bg >= 0 && bg <= 6) return 'dark'
  if (bg >= 7 && bg <= 15) return 'light'
  return null
}

/** 终端环境变量启发式（不含 remotes）。 */
function detectTerminalEnvScheme(env: ThemeEnv): ColorScheme | null {
  const termBackground = env['TERM_BACKGROUND']
  const fromTermBackground = parseSchemeValue(termBackground) ?? schemeFromHex(termBackground)
  if (fromTermBackground !== null) return fromTermBackground

  const fromColorFgBg = schemeFromColorFgBg(env['COLORFGBG'])
  if (fromColorFgBg !== null) return fromColorFgBg

  const fromProfile =
    schemeFromProfileName(env['ITERM_PROFILE']) ?? schemeFromProfileName(env['TERM_PROFILE'])
  if (fromProfile !== null) return fromProfile
  return null
}

function detectRemoteHint(hint: RemoteBackgroundHint): ColorScheme | null {
  if (typeof hint === 'string') {
    return parseSchemeValue(hint) ?? schemeFromHex(hint)
  }
  if (!isRecord(hint)) return null
  const record = hint as RemoteSchemeHint
  const fromScheme = parseSchemeValue(record.scheme)
  if (fromScheme !== null) return fromScheme
  const fromBackground =
    parseSchemeValue(record.background) ?? schemeFromHex(record.background)
  if (fromBackground !== null) return fromBackground
  if (isRecord(record.env)) {
    const direct = parseSchemeValue(record.env['DSC_COLOR_SCHEME'])
    if (direct !== null) return direct
    return detectTerminalEnvScheme(record.env)
  }
  return null
}

/**
 * 探测终端背景明暗。
 *
 * 顺序：环境显式覆盖 `DSC_COLOR_SCHEME` → `remotes` 提示（明暗/背景色/远端 env）→
 * `TERM_BACKGROUND` → `COLORFGBG` 背景色号 → `ITERM_PROFILE` / `TERM_PROFILE` 名称。
 * 认不出返回 null（由调用方决定默认暗色）。
 */
export function detectBackgroundScheme(
  env: ThemeEnv = process.env,
  remotes: readonly RemoteBackgroundHint[] = [],
): ColorScheme | null {
  const direct = parseSchemeValue(env['DSC_COLOR_SCHEME'])
  if (direct !== null) return direct
  for (const remote of remotes) {
    const scheme = detectRemoteHint(remote)
    if (scheme !== null) return scheme
  }
  return detectTerminalEnvScheme(env)
}

/**
 * 自动明暗主题：显式 `DSC_COLOR_SCHEME` > `prefersColorScheme` > 终端环境探测 > 默认暗色。
 * 暗色映射 `gentle-mist`、亮色映射 `daylight`（可用 darkTheme/lightTheme 覆盖映射目标）。
 */
export function resolveAutoTheme(preferences: AutoThemePreferences = {}): ThemeTokens {
  const env = preferences.env ?? process.env
  const fromEnv = parseSchemeValue(env['DSC_COLOR_SCHEME'])
  const fromPreference = parseSchemeValue(preferences.prefersColorScheme)
  const detected = detectBackgroundScheme(env, preferences.remotes ?? [])
  const scheme: ColorScheme = fromEnv ?? fromPreference ?? detected ?? 'dark'
  const target =
    scheme === 'light'
      ? (preferences.lightTheme ?? 'daylight')
      : (preferences.darkTheme ?? DEFAULT_THEME_NAME)
  return themeByName(target)
}

/**
 * 主题色块预览行：按界面/状态/差异/语法四组输出 hex 列表（选择器逐行铺色块用）。
 */
export function themeToPreviewRows(theme: ThemeTokens): readonly ThemePreviewRow[] {
  return [
    { id: 'palette', label: '界面', colors: Object.values(theme.palette) },
    { id: 'status', label: '状态', colors: Object.values(theme.status) },
    { id: 'diff', label: '差异', colors: Object.values(theme.diff) },
    { id: 'syntax', label: '语法', colors: Object.values(theme.syntax) },
  ]
}
