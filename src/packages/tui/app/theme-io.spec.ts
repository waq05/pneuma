/**
 * theme-io 测试：自定义主题 JSON 解析/拒绝/导出往返、清单合并、自动明暗探测与预览行。
 *
 * @module dsc-tui/app/theme-io.spec
 */
import { describe, expect, test } from 'vitest'
import { DEFAULT_THEME_NAME, TUI_THEMES, isBuiltinThemeId, themeByName } from './theme-presets.js'
import {
  MAX_THEME_JSON_BYTES,
  detectBackgroundScheme,
  listThemeDefinitions,
  normalizeThemeColor,
  normalizeThemeId,
  parseThemeJson,
  resolveAutoTheme,
  serializeTheme,
  themeToPreviewRows,
} from './theme-io.js'

const HEX6 = /^#[0-9A-F]{6}$/

describe('normalizeThemeColor / normalizeThemeId', () => {
  test('颜色只收 #rgb / #rrggbb 并归一成大写 6 位', () => {
    expect(normalizeThemeColor('#abc')).toBe('#AABBCC')
    expect(normalizeThemeColor(' #1f2A3b ')).toBe('#1F2A3B')
    expect(normalizeThemeColor('#fff')).toBe('#FFFFFF')
    for (const bad of ['red', 'abc', '#12', '#12345', '#ggg', 'rgb(1,2,3)', 123, null, undefined]) {
      expect(normalizeThemeColor(bad)).toBeNull()
    }
  })

  test('id 规范化去掉路径/控制符并限制长度', () => {
    expect(normalizeThemeId('  Ocean  Blue  ')).toBe('ocean-blue')
    expect(normalizeThemeId('我的_主题')).toBeNull() // 中文等非 ASCII 全剔除 → 非法
    expect(normalizeThemeId('../etc/passwd')).toBe('etc-passwd')
    expect(normalizeThemeId('a\u0000b\u001b[31mc')).toBe('a-b-31mc')
    expect(normalizeThemeId('---')).toBeNull()
    expect(normalizeThemeId(42)).toBeNull()
    const long = normalizeThemeId('a'.repeat(80))
    expect(long).toBe('a'.repeat(32))
  })
})

describe('parseThemeJson', () => {
  test('缺字段用基准预设兜底，颜色可 3 位并自动补全', () => {
    const result = parseThemeJson(
      JSON.stringify({ id: 'Ocean Blue!', palette: { accent: '#abc', text: '#101010' } }),
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const base = themeByName(DEFAULT_THEME_NAME)
    expect(result.theme.id).toBe('ocean-blue')
    expect(result.theme.mode).toBe(base.mode)
    expect(result.theme.label).toBe(base.label)
    expect(result.theme.palette.accent).toBe('#AABBCC')
    expect(result.theme.palette.text).toBe('#101010')
    expect(result.theme.palette.surface).toBe(base.palette.surface)
    expect(result.theme.syntax).toEqual(base.syntax)
  })

  test('base/extends 选预设，mode 可覆盖', () => {
    const input = JSON.stringify({ base: 'Forest', label: '林间夜', mode: 'high-contrast', status: { done: '#0f0' } })
    const result = parseThemeJson(input)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.theme.id).not.toBe('forest')
    expect(isBuiltinThemeId(result.theme.id)).toBe(false)
    expect(result.theme.id).toMatch(/^custom-[0-9a-f]{8}$/)
    expect(parseThemeJson(input)).toEqual(result)
    expect(result.theme.label).toBe('林间夜')
    expect(result.theme.mode).toBe('high-contrast')
    expect(result.theme.palette.accent).toBe(themeByName('forest').palette.accent)
    expect(result.theme.status.done).toBe('#00FF00')
    expect(result.theme.status.failed).toBe(themeByName('forest').status.failed)
  })

  test('缺 id 的自定义主题生成非内置 id，不会静默落到内置 id', () => {
    const english = parseThemeJson(JSON.stringify({ base: 'gentle-mist', label: 'Ocean Blue', palette: { accent: '#123456' } }))
    expect(english.ok).toBe(true)
    if (!english.ok) return
    expect(english.theme.id).toBe('custom-ocean-blue')
    expect(isBuiltinThemeId(english.theme.id)).toBe(false)
    const englishAgain = parseThemeJson(serializeTheme(english.theme))
    expect(englishAgain).toEqual(english)

    const chinese = parseThemeJson(JSON.stringify({ base: 'forest', palette: { accent: '#654321' } }))
    expect(chinese.ok).toBe(true)
    if (!chinese.ok) return
    expect(chinese.theme.id).toBe('custom-forest')
    expect(isBuiltinThemeId(chinese.theme.id)).toBe(false)
    expect(chinese.theme.id).not.toBe('forest')
  })

  test('空对象用默认预设兜底并生成自定义 id', () => {
    const result = parseThemeJson('{}')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.theme.id).toBe('custom-gentle-mist')
    expect(isBuiltinThemeId(result.theme.id)).toBe(false)
    expect(result.theme.id).not.toBe(DEFAULT_THEME_NAME)
    expect(result.theme.palette).toEqual(themeByName(DEFAULT_THEME_NAME).palette)
  })

  test('拒绝非法 JSON / 非对象 / 超长 / 非法字段与颜色', () => {
    expect(parseThemeJson('').ok).toBe(false)
    expect(parseThemeJson('{not json').ok).toBe(false)
    expect(parseThemeJson('[]').ok).toBe(false)
    expect(parseThemeJson('"x"').ok).toBe(false)
    const huge = `{"label":"${'a'.repeat(MAX_THEME_JSON_BYTES)}"}`
    const hugeResult = parseThemeJson(huge)
    expect(hugeResult.ok).toBe(false)
    if (!hugeResult.ok) expect(hugeResult.error).toContain('过大')

    const badCases: Record<string, unknown>[] = [
      { id: 123 },
      { id: '///' },
      { id: 'x', base: 5 },
      { id: 'x', mode: 'neon' },
      { id: 'x', palette: 'nope' },
      { id: 'x', palette: { accent: 'red' } },
      { id: 'x', palette: { accent: '#12345' } },
      { id: 'x', syntax: { keyword: 12 } },
      { id: 'x', label: 99 },
      { id: 'x', label: 'a'.repeat(100) },
      { id: 'x', description: 'a'.repeat(300) },
      { id: 'x', diff: null },
    ]
    for (const payload of badCases) {
      const parsed = parseThemeJson(JSON.stringify(payload))
      expect(parsed.ok, JSON.stringify(payload)).toBe(false)
      if (!parsed.ok) expect(parsed.error.length).toBeGreaterThan(0)
    }
  })
})

describe('serializeTheme 往返与 listThemeDefinitions', () => {
  test('内置五套 serialize → parse 幂等', () => {
    for (const theme of TUI_THEMES) {
      const text = serializeTheme(theme)
      const parsed = parseThemeJson(text)
      expect(parsed.ok, theme.id).toBe(true)
      if (!parsed.ok) continue
      expect(parsed.theme).toEqual(theme)
      expect(serializeTheme(parsed.theme)).toBe(text)
    }
  })

  test('自定义主题（含 3 位颜色归一后）往返一致', () => {
    const imported = parseThemeJson(JSON.stringify({ id: 'my-theme', palette: { accent: '#0af' } }))
    expect(imported.ok).toBe(true)
    if (!imported.ok) return
    const again = parseThemeJson(serializeTheme(imported.theme))
    expect(again.ok).toBe(true)
    if (!again.ok) return
    expect(again.theme).toEqual(imported.theme)
  })

  test('listThemeDefinitions：内置优先，自定义去重并跳过冲突/非法 id', () => {
    const custom = [
      { ...themeByName('sunset'), id: 'forest' }, // 与内置冲突
      { ...themeByName('sunset'), id: 'my-sunset' },
      { ...themeByName('forest'), id: 'my-sunset' }, // 重复 id
      { ...themeByName('forest'), id: '///' }, // 非法
    ]
    const list = listThemeDefinitions(custom)
    expect(list.slice(0, TUI_THEMES.length).map((entry) => entry.id)).toEqual(
      TUI_THEMES.map((theme) => theme.id),
    )
    expect(list.slice(0, TUI_THEMES.length).every((entry) => entry.source === 'builtin' && entry.builtin)).toBe(true)
    const customs = list.filter((entry) => entry.source === 'custom')
    expect(customs.map((entry) => entry.id)).toEqual(['my-sunset'])
    expect(customs[0]?.palette.accent).toBe(themeByName('sunset').palette.accent)
    expect(list.length).toBe(TUI_THEMES.length + 1)
    expect(listThemeDefinitions().length).toBe(TUI_THEMES.length)
  })
})

describe('detectBackgroundScheme / resolveAutoTheme', () => {
  test('显式环境覆盖与终端启发式识别', () => {
    expect(detectBackgroundScheme({ DSC_COLOR_SCHEME: 'light' })).toBe('light')
    expect(detectBackgroundScheme({ DSC_COLOR_SCHEME: ' DARK ' })).toBe('dark')
    expect(detectBackgroundScheme({ TERM_BACKGROUND: 'light' })).toBe('light')
    expect(detectBackgroundScheme({ TERM_BACKGROUND: '#ffffff' })).toBe('light')
    expect(detectBackgroundScheme({ TERM_BACKGROUND: '#101010' })).toBe('dark')
    expect(detectBackgroundScheme({ COLORFGBG: '15;0' })).toBe('dark')
    expect(detectBackgroundScheme({ COLORFGBG: '0;15' })).toBe('light')
    expect(detectBackgroundScheme({ COLORFGBG: '0;7' })).toBe('light')
    expect(detectBackgroundScheme({ COLORFGBG: 'bad' })).toBeNull()
    expect(detectBackgroundScheme({ ITERM_PROFILE: 'Solarized Light' })).toBe('light')
    expect(detectBackgroundScheme({ ITERM_PROFILE: 'Default Dark' })).toBe('dark')
    expect(detectBackgroundScheme({})).toBeNull()
  })

  test('优先级：DSC 显式 > remotes > 终端启发式', () => {
    expect(
      detectBackgroundScheme(
        { DSC_COLOR_SCHEME: 'light', COLORFGBG: '15;0' },
        ['dark'],
      ),
    ).toBe('light')
    expect(detectBackgroundScheme({ COLORFGBG: '15;0' }, [{ scheme: 'light' }])).toBe('light')
    expect(detectBackgroundScheme({}, ['#fff'])).toBe('light')
    expect(detectBackgroundScheme({}, ['#000'])).toBe('dark')
    expect(detectBackgroundScheme({}, [{ background: '#fafafa' }])).toBe('light')
    expect(detectBackgroundScheme({}, [{ env: { TERM_BACKGROUND: 'light' } }])).toBe('light')
    expect(detectBackgroundScheme({}, [undefined, null, 'unknown', {}])).toBeNull()
  })

  test('resolveAutoTheme：prefers-color-scheme 与 env 映射到预设', () => {
    expect(resolveAutoTheme({}).id).toBe('gentle-mist')
    expect(resolveAutoTheme({ prefersColorScheme: 'light', env: {} }).id).toBe('daylight')
    expect(resolveAutoTheme({ prefersColorScheme: 'dark', env: {} }).id).toBe('gentle-mist')
    expect(resolveAutoTheme({ prefersColorScheme: 'no-preference', env: {} }).id).toBe('gentle-mist')
    // 环境显式覆盖优先于系统偏好
    expect(
      resolveAutoTheme({ prefersColorScheme: 'dark', env: { DSC_COLOR_SCHEME: 'light' } }).id,
    ).toBe('daylight')
    expect(
      resolveAutoTheme({ prefersColorScheme: 'light', env: { COLORFGBG: '15;0' } }).id,
    ).toBe('daylight')
    expect(resolveAutoTheme({ env: { COLORFGBG: '0;15' } }).id).toBe('daylight')
    expect(resolveAutoTheme({ env: { TERM_BACKGROUND: 'dark' } }).id).toBe('gentle-mist')
    expect(resolveAutoTheme({ env: {}, remotes: ['#ffffff'] }).id).toBe('daylight')
    expect(
      resolveAutoTheme({ env: {}, prefersColorScheme: 'light', darkTheme: 'forest', lightTheme: 'sunset' }).id,
    ).toBe('sunset')
    expect(resolveAutoTheme({ env: {}, darkTheme: 'forest' }).id).toBe('forest')
  })
})

describe('themeToPreviewRows', () => {
  test('四组色块行齐全且颜色全是 6 位 hex', () => {
    const rows = themeToPreviewRows(themeByName('gentle-mist'))
    expect(rows.map((row) => row.id)).toEqual(['palette', 'status', 'diff', 'syntax'])
    expect(rows.map((row) => row.colors.length)).toEqual([18, 5, 10, 17])
    for (const row of rows) {
      expect(row.label).not.toBe('')
      for (const color of row.colors) expect(color).toMatch(HEX6)
    }
  })
})
