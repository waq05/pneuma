/**
 * TUI 语法高亮（P0-4）：shiki 同步接口 + JS regex 引擎，纯 TS、不引 React/ink。
 *
 * 为什么用同步接口：TUI 是逐帧同步渲染的（ink 的 render 不 await），异步 highlighter 会把
 * 代码块首帧拖成纯文本再闪一下。代价是所有语法的 registration 必须静态打包，所以这里
 * 只收常用语言（TS/JS 系、JSON、bash、Python、Rust、Go、CSS、HTML、YAML、SQL、diff、
 * Markdown），主题只带 `github-dark`（默认）与 `github-light`，避免把 shiki 全量语法拖进
 * 包体。highlighter 本身仍是**首次调用才初始化**，模块 import 时不建引擎。
 *
 * 约定（均已由 `syntax.spec.ts` 钉住）：
 * - 空代码 / 未知语言 / 空语言 / 超限 → 返回 `null`（调用方回落纯文本，不抛异常）。
 * - 超限阈值：代码长度 > 512 KiB、行数 > 10000、任一行 > 4096 字符。
 * - 输出与源文本逐行对齐（含末尾空行）；空行是 `[]`。
 * - `lang` 先过白名单/别名归一（`ts`→`typescript`、`sh/bash/shell`→`bash` 等）。
 * - `theme` 支持内置名（`github-dark`/`github-light`，另有 `dark`/`light` 别名）与
 *   `registerSyntaxTheme` 注册的自定义名；未知主题名回落默认 `github-dark`。
 *
 * @module dsc-tui/app/syntax
 */
import { createHighlighterCoreSync } from 'shiki/core'
import type { HighlighterCore, ThemeRegistrationAny, ThemedToken } from 'shiki/core'
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript'
import markdown from '@shikijs/langs/markdown'
import bash from '@shikijs/langs/bash'
import css from '@shikijs/langs/css'
import diff from '@shikijs/langs/diff'
import go from '@shikijs/langs/go'
import html from '@shikijs/langs/html'
import javascript from '@shikijs/langs/javascript'
import json from '@shikijs/langs/json'
import jsx from '@shikijs/langs/jsx'
import python from '@shikijs/langs/python'
import rust from '@shikijs/langs/rust'
import sql from '@shikijs/langs/sql'
import tsx from '@shikijs/langs/tsx'
import typescript from '@shikijs/langs/typescript'
import yaml from '@shikijs/langs/yaml'
import githubDark from '@shikijs/themes/github-dark'
import githubLight from '@shikijs/themes/github-light'
import type { StyledSpan } from './line-model.js'

/** 默认主题（TUI 暗色系）。 */
export const DEFAULT_SYNTAX_THEME = 'github-dark'

/** 安全 / 性能阈值：超过任何一条就整块跳过高亮。 */
export const MAX_HIGHLIGHT_CHARS = 512 * 1024
export const MAX_HIGHLIGHT_LINES = 10_000
export const MAX_HIGHLIGHT_LINE_CHARS = 4096

/** 只打包这些语言的 registration；键是 normalizeLang 归一后的 id。 */
const LANG_MODULES = [
  typescript,
  tsx,
  javascript,
  jsx,
  json,
  bash,
  python,
  rust,
  go,
  css,
  html,
  yaml,
  sql,
  diff,
  markdown,
] as const

/**
 * 常见围栏短名 → 本模块打包的 shiki 语法 id。不在这张表里的一律按「未知语言」返回 null；
 * `text` / `plaintext` 故意不收，调用方本来就会走纯文本渲染。
 */
const LANG_ALIASES: Record<string, string> = {
  typescript: 'typescript',
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  tsx: 'tsx',
  javascript: 'javascript',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'jsx',
  json: 'json',
  jsonc: 'json',
  json5: 'json',
  bash: 'bash',
  sh: 'bash',
  shell: 'bash',
  zsh: 'bash',
  shellscript: 'bash',
  python: 'python',
  py: 'python',
  python3: 'python',
  py3: 'python',
  rust: 'rust',
  rs: 'rust',
  go: 'go',
  golang: 'go',
  css: 'css',
  html: 'html',
  htm: 'html',
  yaml: 'yaml',
  yml: 'yaml',
  sql: 'sql',
  diff: 'diff',
  patch: 'diff',
  markdown: 'markdown',
  md: 'markdown',
}

/** 围栏语言名归一：去空白 / 大小写 / 花括号与 `language-` 前缀，再走别名白名单。 */
export function normalizeLang(lang: string | null | undefined): string | null {
  if (typeof lang !== 'string') return null
  let value = lang.trim().toLowerCase()
  if (value === '') return null
  // 围栏 info 可能带属性（```ts title="x"）或 `{.ts}` / `language-ts` 写法。
  value = value.split(/\s+/)[0] ?? ''
  if (value.startsWith('{') && value.endsWith('}')) value = value.slice(1, -1)
  if (value.startsWith('language-')) value = value.slice('language-'.length)
  if (value.startsWith('.')) value = value.slice(1)
  if (value === '') return null
  return LANG_ALIASES[value] ?? null
}

/** 这门语言是否能被本模块高亮（未知 / 纯文本语言返回 false）。 */
export function isHighlightable(lang: string | null | undefined): boolean {
  return normalizeLang(lang) !== null
}

const BUILTIN_THEMES = new Map<string, ThemeRegistrationAny>([
  ['github-dark', githubDark as ThemeRegistrationAny],
  ['github-light', githubLight as ThemeRegistrationAny],
])

const THEME_ALIASES: Record<string, string> = {
  dark: 'github-dark',
  light: 'github-light',
  default: 'github-dark',
}

/** 后注册的自定义主题（键为归一后的名字）。 */
const customThemes = new Map<string, ThemeRegistrationAny>()

/** 主题名归一；未知主题回落默认名（不返回 null，保证渲染永远有主题可用）。 */
function resolveThemeName(theme?: string | null): string {
  if (typeof theme !== 'string') return DEFAULT_SYNTAX_THEME
  const raw = theme.trim().toLowerCase()
  if (raw === '') return DEFAULT_SYNTAX_THEME
  const candidate = THEME_ALIASES[raw] ?? raw
  if (BUILTIN_THEMES.has(candidate) || customThemes.has(candidate)) return candidate
  return DEFAULT_SYNTAX_THEME
}

let highlighter: HighlighterCore | null = null
let highlighterFailed = false
/** 当前默认主题（theme.ts 切换 TUI 主题时更新；未传 theme 的调用走它）。 */
let activeThemeName = DEFAULT_SYNTAX_THEME

/** 设置默认语法主题（未知名字回落默认；不影响已注册自定义主题表）。 */
export function setDefaultSyntaxTheme(name: string | null | undefined): void {
  activeThemeName = resolveThemeName(name)
}

/** 懒初始化单例 highlighter；初始化失败或抛异常一律返回 null（不抛给渲染层）。 */
function getHighlighter(): HighlighterCore | null {
  if (highlighter !== null) return highlighter
  if (highlighterFailed) return null
  try {
    highlighter = createHighlighterCoreSync({
      themes: [...BUILTIN_THEMES.values(), ...customThemes.values()],
      langs: [...LANG_MODULES],
      engine: createJavaScriptRegexEngine(),
      warnings: false,
    })
  } catch {
    highlighter = null
    highlighterFailed = true
  }
  return highlighter
}

/**
 * 注册一个自定义主题名（shiki `ThemeRegistration` 形状），之后 `highlightCode` 的
 * `theme` 参数即可直接传这个名字。
 *
 * 返回是否注册成功：空名、内置主题名（`github-dark` / `github-light`）与非法对象返回
 * false。highlighter 尚未初始化时只入表，首次初始化一起装载；已初始化则当场
 * `loadThemeSync`，装载失败回滚并返回 false。
 */
export function registerSyntaxTheme(name: string, theme: ThemeRegistrationAny): boolean {
  if (typeof name !== 'string') return false
  const key = name.trim().toLowerCase()
  if (key === '' || BUILTIN_THEMES.has(key)) return false
  if (typeof theme !== 'object' || theme === null) return false
  let named: ThemeRegistrationAny
  try {
    named = { ...(theme as object), name: key } as ThemeRegistrationAny
  } catch {
    return false
  }
  const previous = customThemes.get(key)
  customThemes.set(key, named)
  if (highlighter !== null) {
    try {
      highlighter.loadThemeSync(named)
    } catch {
      if (previous !== undefined) customThemes.set(key, previous)
      else customThemes.delete(key)
      return false
    }
  }
  return true
}

/** 超过任一条安全 / 性能阈值就跳过高亮。 */
function exceedsHighlightLimits(code: string): boolean {
  if (code.length > MAX_HIGHLIGHT_CHARS) return true
  let lines = 1
  let lineLength = 0
  for (let index = 0; index < code.length; index += 1) {
    if (code.charCodeAt(index) === 10) {
      lines += 1
      if (lines > MAX_HIGHLIGHT_LINES) return true
      lineLength = 0
    } else {
      lineLength += 1
      if (lineLength > MAX_HIGHLIGHT_LINE_CHARS) return true
    }
  }
  return false
}

// shiki 的 FontStyle 是 TextMate 的位掩码（Italic=1 / Bold=2 / Underline=4 / Strike=8）。
const FONT_ITALIC = 1
const FONT_BOLD = 2
const FONT_UNDERLINE = 4
const FONT_STRIKE = 8

/** 把一个 shiki token 映射成 StyledSpan；空 token 丢弃。 */
function tokenToSpan(token: ThemedToken): StyledSpan | null {
  const text = token.content
  if (typeof text !== 'string' || text === '') return null
  const span: StyledSpan = { text }
  const htmlStyle = token.htmlStyle
  const color =
    token.color ??
    (htmlStyle !== undefined && typeof htmlStyle['color'] === 'string' ? htmlStyle['color'] : undefined)
  if (color !== undefined) span.color = color
  const background =
    token.bgColor ??
    (htmlStyle !== undefined && typeof htmlStyle['background-color'] === 'string'
      ? htmlStyle['background-color']
      : undefined)
  if (background !== undefined) span.background = background
  const fontStyle = token.fontStyle ?? 0
  if ((fontStyle & FONT_ITALIC) !== 0) span.italic = true
  if ((fontStyle & FONT_BOLD) !== 0) span.bold = true
  if ((fontStyle & FONT_UNDERLINE) !== 0) span.underline = true
  if ((fontStyle & FONT_STRIKE) !== 0) span.strike = true
  return span
}

/**
 * 高亮一段代码，返回**逐物理行**的样式片段。
 *
 * - 每行一组 `StyledSpan`（带 `color` / `bold` / `italic` / `underline` / `strike` /
 *   `background`），行数与 `code.split('\n').length` 一致，空行是 `[]`；
 * - 空代码、未知语言、超限（>512KiB / >10000 行 / 任一行 >4096 字符）或 shiki 失败
 *   返回 `null`，调用方回落纯文本；
 * - `theme` 省略时用 `github-dark`；未知主题名回落默认主题；自定义主题先
 *   `registerSyntaxTheme`；
 * - 本函数不抛异常（任何内部错误都以 `null` 收场）。
 */
export function highlightCode(
  code: string,
  lang: string | null | undefined,
  theme?: string,
): StyledSpan[][] | null {
  if (typeof code !== 'string' || code === '') return null
  if (exceedsHighlightLimits(code)) return null
  const normalized = normalizeLang(lang)
  if (normalized === null) return null
  const instance = getHighlighter()
  if (instance === null) return null
  const themeName = resolveThemeName(theme ?? activeThemeName)
  try {
    const result = instance.codeToTokens(code, { lang: normalized, theme: themeName })
    return result.tokens.map((line) => {
      const spans: StyledSpan[] = []
      for (const token of line) {
        const span = tokenToSpan(token)
        if (span !== null) spans.push(span)
      }
      return spans
    })
  } catch {
    return null
  }
}

/** 高亮主题的背景 / 前景色（未初始化或失败时给 github-dark 的兜底值）。 */
export interface SyntaxThemeColors {
  /** 实际解析到的主题名（未知主题已回落为默认主题名）。 */
  name: string
  background: string
  foreground: string
}

const FALLBACK_BACKGROUND = '#24292e'
const FALLBACK_FOREGROUND = '#e1e4e8'

/**
 * 取主题的背景 / 前景色，供 TUI 代码块底色与正文区分。
 * 未知主题名按默认主题返回；highlighter 建不起来时返回 github-dark 的固定兜底色。
 */
export function syntaxThemeColors(theme?: string | null): SyntaxThemeColors {
  const name = resolveThemeName(theme ?? activeThemeName)
  const instance = getHighlighter()
  if (instance !== null) {
    try {
      const resolved = instance.getTheme(name)
      return {
        name,
        background: resolved.bg ?? FALLBACK_BACKGROUND,
        foreground: resolved.fg ?? FALLBACK_FOREGROUND,
      }
    } catch {
      // 主题对象本身异常：与「高亮失败」同口径，回落默认主题兜底色。
    }
  }
  return { name, background: FALLBACK_BACKGROUND, foreground: FALLBACK_FOREGROUND }
}
