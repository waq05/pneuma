/**
 * theme-presets 测试：每套 token 完整、hex 合法、关键对比度达标、名字规范化与回退。
 *
 * @module dsc/packages/tui/app/theme-presets.spec
 */
import { describe, expect, test } from 'vitest'
import {
  DEFAULT_THEME_NAME,
  TUI_THEMES,
  isBuiltinThemeId,
  listThemes,
  normalizeThemeName,
  themeByName,
  type ThemeTokens,
} from './theme-presets.js'

const PALETTE_KEYS = [
  'text',
  'accent',
  'brand',
  'ice',
  'pale',
  'success',
  'error',
  'warning',
  'permission',
  'userPrompt',
  'merged',
  'border',
  'inactive',
  'subtle',
  'surface',
  'surfaceText',
  'pillBg',
  'pillText',
] as const

const SYNTAX_KEYS = [
  'keyword',
  'string',
  'number',
  'comment',
  'function',
  'type',
  'punctuation',
  'variable',
  'operator',
  'builtin',
  'constant',
  'property',
  'tag',
  'attribute',
  'regexp',
  'escaped',
  'invalid',
] as const

const DIFF_KEYS = [
  'add',
  'del',
  'addBg',
  'delBg',
  'addSign',
  'delSign',
  'context',
  'header',
  'meta',
  'gutter',
] as const

const STATUS_KEYS = ['pending', 'done', 'failed', 'waiting', 'idle'] as const

const HEX = /^#[0-9a-f]{6}$/i

function luminance(hex: string): number {
  const value = Number.parseInt(hex.slice(1), 16)
  const channels = [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff].map((channel) => {
    const ratio = channel / 255
    return ratio <= 0.03928 ? ratio / 12.92 : ((ratio + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!
}

function contrast(foreground: string, background: string): number {
  const a = luminance(foreground)
  const b = luminance(background)
  const lighter = Math.max(a, b)
  const darker = Math.min(a, b)
  return (lighter + 0.05) / (darker + 0.05)
}

function allColors(theme: ThemeTokens): string[] {
  return [
    ...Object.values(theme.palette),
    ...Object.values(theme.syntax),
    ...Object.values(theme.diff),
    ...Object.values(theme.status),
  ]
}

describe('TUI_THEMES token 完整性', () => {
  test('至少 5 套且包含默认、亮色、高对比、森林、暖阳', () => {
    expect(TUI_THEMES.length).toBeGreaterThanOrEqual(5)
    const ids = TUI_THEMES.map((theme) => theme.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids).toEqual(
      expect.arrayContaining(['gentle-mist', 'daylight', 'high-contrast', 'forest', 'sunset']),
    )
    expect(ids[0]).toBe(DEFAULT_THEME_NAME)
    expect(listThemes()).toBe(TUI_THEMES)
  })

  test('每套主题四组 token 齐全且颜色都是 6 位 hex', () => {
    for (const theme of TUI_THEMES) {
      expect(theme.id).not.toBe('')
      expect(theme.label).not.toBe('')
      expect(theme.description).not.toBe('')
      expect(Object.keys(theme.palette).sort()).toEqual([...PALETTE_KEYS].sort())
      expect(Object.keys(theme.syntax).sort()).toEqual([...SYNTAX_KEYS].sort())
      expect(Object.keys(theme.diff).sort()).toEqual([...DIFF_KEYS].sort())
      expect(Object.keys(theme.status).sort()).toEqual([...STATUS_KEYS].sort())
      for (const color of allColors(theme)) {
        expect(color, `${theme.id} 的颜色 ${color}`).toMatch(HEX)
      }
    }
  })

  test('关键前景/背景对比度可读', () => {
    for (const theme of TUI_THEMES) {
      const { palette, syntax, status } = theme
      expect(contrast(palette.text, palette.surface), `${theme.id} text/surface`).toBeGreaterThanOrEqual(7)
      expect(
        contrast(palette.surfaceText, palette.surface),
        `${theme.id} surfaceText/surface`,
      ).toBeGreaterThanOrEqual(4.5)
      expect(contrast(palette.pillText, palette.pillBg), `${theme.id} pillText/pillBg`).toBeGreaterThanOrEqual(
        4.5,
      )
      expect(contrast(palette.accent, palette.surface), `${theme.id} accent/surface`).toBeGreaterThanOrEqual(4.5)
      for (const [name, color] of [...Object.entries(syntax), ...Object.entries(status)]) {
        expect(contrast(color, palette.surface), `${theme.id} ${name}/surface`).toBeGreaterThanOrEqual(3)
      }
    }
  })
})

describe('normalizeThemeName / themeByName', () => {
  test('规范化大小写、空白/下划线/别名与中文名', () => {
    expect(normalizeThemeName('  Gentle Mist  ')).toBe('gentle-mist')
    expect(normalizeThemeName('Gentle_Mist')).toBe('gentle-mist')
    expect(normalizeThemeName('DEFAULT')).toBe('gentle-mist')
    expect(normalizeThemeName('Daylight')).toBe('daylight')
    expect(normalizeThemeName('亮色')).toBe('daylight')
    expect(normalizeThemeName('HIGH  CONTRAST')).toBe('high-contrast')
    expect(normalizeThemeName('高对比')).toBe('high-contrast')
    expect(normalizeThemeName('森林')).toBe('forest')
    expect(normalizeThemeName('Warm Sun')).toBe('sunset')
    expect(normalizeThemeName('暖阳')).toBe('sunset')
    expect(normalizeThemeName('No Such Theme')).toBe('no-such-theme')
    expect(normalizeThemeName('')).toBe('')
    expect(normalizeThemeName(undefined)).toBe('')
    expect(normalizeThemeName(null)).toBe('')
  })

  test('themeByName 接受 id/显示名/别名', () => {
    expect(themeByName('gentle-mist').id).toBe('gentle-mist')
    expect(themeByName('Gentle Mist').id).toBe('gentle-mist')
    expect(themeByName('daylight').mode).toBe('light')
    expect(themeByName('high-contrast').mode).toBe('high-contrast')
    expect(themeByName('forest').id).toBe('forest')
    expect(themeByName('暖阳').id).toBe('sunset')
  })

  test('未知/空名字回退默认主题', () => {
    const fallback = themeByName(DEFAULT_THEME_NAME)
    expect(themeByName('does-not-exist')).toBe(fallback)
    expect(themeByName('')).toBe(fallback)
    expect(themeByName(undefined)).toBe(fallback)
    expect(themeByName(null)).toBe(fallback)
    expect(fallback.id).toBe('gentle-mist')
  })

  test('isBuiltinThemeId 识别内置 id、显示名与别名，拒绝自定义/空值', () => {
    for (const id of ['gentle-mist', 'daylight', 'high-contrast', 'forest', 'sunset', 'Forest', 'default', '暖阳']) {
      expect(isBuiltinThemeId(id), id).toBe(true)
    }
    for (const id of ['custom-ocean', 'my-theme', 'does-not-exist', '', '   ']) {
      expect(isBuiltinThemeId(id), id).toBe(false)
    }
  })
})
