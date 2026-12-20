/**
 * theme.ts 主题切换：同 id 重导入/配色变化后 shiki 语法主题注册与默认主题刷新。
 *
 * @module dsc-tui/app/theme.spec
 */
import { afterEach, describe, expect, test } from 'vitest'
import {
  clearCustomThemes,
  setCustomThemes,
  themeByName,
  type ThemeTokens,
} from './theme-presets.js'
import { highlightCode, syntaxThemeColors } from './syntax.js'
import { activeTheme, applyTheme } from './theme.js'

function customTheme(surface: string, keyword: string, id = 'dusk'): ThemeTokens {
  const base = themeByName('gentle-mist')
  return {
    ...base,
    id,
    label: 'Dusk',
    palette: { ...base.palette, surface, accent: keyword },
    syntax: { ...base.syntax, keyword },
  }
}

describe('applyTheme 语法主题注册', () => {
  afterEach(() => {
    clearCustomThemes()
    applyTheme('gentle-mist')
  })

  test('同 id 两次 applyTheme 不同 palette 后默认语法主题与注册名更新', () => {
    const first = customTheme('#101010', '#AA0000')
    setCustomThemes([first])
    applyTheme('dusk')
    expect(activeTheme()).toBe('dusk')
    const colorsA = syntaxThemeColors()
    expect(colorsA.name).toBe('tui-dusk')
    expect(colorsA.background).toBe('#101010')
    expect(colorsA.foreground).toBe(first.palette.text)

    const second = customTheme('#F5F5F5', '#00AA00')
    setCustomThemes([second])
    applyTheme('dusk')
    const colorsB = syntaxThemeColors()
    expect(colorsB.name).not.toBe(colorsA.name)
    expect(colorsB.name.startsWith('tui-dusk')).toBe(true)
    expect(colorsB.background).toBe('#F5F5F5')
    expect(colorsB.foreground).toBe(second.palette.text)
    const keyword = highlightCode('const x = 1', 'ts')?.[0]?.find((span) => span.text === 'const')
    expect(keyword?.color).toBe('#00AA00')

    // 切回第一套配色：复用原槽位名，默认语法主题回到第一套底色。
    setCustomThemes([first])
    applyTheme('dusk')
    const colorsA2 = syntaxThemeColors()
    expect(colorsA2.name).toBe(colorsA.name)
    expect(colorsA2.background).toBe('#101010')
  })

  test('同 id 签名不变时复用同一个注册名', () => {
    const theme = customTheme('#202020', '#123456', 'steady')
    setCustomThemes([theme])
    applyTheme('steady')
    const name1 = syntaxThemeColors().name
    applyTheme('steady')
    const name2 = syntaxThemeColors().name
    expect(name1).toBe(name2)
    expect(name1).toBe('tui-steady')
  })
})
