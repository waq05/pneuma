/**
 * 主题注册表契约测试：合法主题、归一化、system 解析与明暗类别。
 *
 * @module dsc/contract/theme.spec
 */
import { describe, expect, test } from 'vitest'
import {
  DEFAULT_THEME_MODE,
  SYSTEM_DARK_THEME,
  SYSTEM_LIGHT_THEME,
  THEME_DEFINITIONS,
  THEME_IDS,
  THEME_MODES,
  isThemeId,
  isThemeMode,
  normalizeThemeMode,
  resolveThemeId,
  resolveThemeKind,
  themeDefinitionOf,
} from './theme.js'

describe('主题注册表', () => {
  test('当前只有 dark / light / claude 三套具体主题，加 system 共四档模式', () => {
    expect(THEME_IDS).toEqual(['dark', 'light', 'claude'])
    expect(THEME_MODES).toEqual(['dark', 'light', 'claude', 'system'])
    expect(THEME_DEFINITIONS.map((theme) => theme.id)).toEqual(['dark', 'light', 'claude'])
  })

  test('每套主题都有明暗类别与首帧颜色（底色 / 强调色 / 图标色 / 墨色）', () => {
    for (const theme of THEME_DEFINITIONS) {
      expect(theme.kind).toBe(theme.id === 'dark' ? 'dark' : 'light')
      expect(theme.boot.page).toMatch(/^#[0-9a-f]{6}$/i)
      expect(theme.boot.accent).toMatch(/^#[0-9a-f]{6}$/i)
      expect(theme.boot.symbol).toMatch(/^#[0-9a-f]{6}$/i)
      expect(theme.boot.ink).toMatch(/^(0,0,0|255,255,255)$/)
    }
    expect(themeDefinitionOf('claude')).toMatchObject({
      kind: 'light',
      boot: { page: '#faf9f5', accent: '#d97757' },
    })
  })

  test('ThemeMode 白名单与归一化：认不出的值回落默认 claude', () => {
    expect(DEFAULT_THEME_MODE).toBe('claude')
    for (const mode of THEME_MODES) {
      expect(isThemeMode(mode)).toBe(true)
      expect(normalizeThemeMode(mode)).toBe(mode)
    }
    expect(isThemeId('system')).toBe(false)
    expect(isThemeMode('system')).toBe(true)
    expect(isThemeMode('blue')).toBe(false)
    expect(normalizeThemeMode('blue')).toBe('claude')
    expect(normalizeThemeMode(undefined)).toBe('claude')
    expect(normalizeThemeMode(null)).toBe('claude')
  })

  test('system 只在 light / dark 之间按系统偏好翻；Claude 是固定浅色主题', () => {
    expect(resolveThemeId('system', true)).toBe(SYSTEM_LIGHT_THEME)
    expect(resolveThemeId('system', false)).toBe(SYSTEM_DARK_THEME)
    expect(resolveThemeId('system', true)).toBe('light')
    expect(resolveThemeId('system', false)).toBe('dark')
    expect(resolveThemeId('claude', false)).toBe('claude')
    expect(resolveThemeKind('claude', false)).toBe('light')
    expect(resolveThemeKind('dark', true)).toBe('dark')
    expect(resolveThemeKind('system', true)).toBe('light')
    expect(resolveThemeKind('system', false)).toBe('dark')
  })
})
