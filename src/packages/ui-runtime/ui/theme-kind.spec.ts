/**
 * 主题明暗类别：`applyAppearance` 同时写 `data-theme`（具体主题）与 `data-theme-kind`
 * （只关心深浅的消费者用，如代码高亮 / mermaid / 原生弹层）。
 *
 * @module dsc-ui-runtime/ui/theme-kind.spec
 */
import { afterEach, describe, expect, test } from 'vitest'
import { DEFAULT_APPEARANCE, applyAppearance } from './appearance.js'

afterEach(() => {
  const root = document.documentElement
  root.removeAttribute('data-theme')
  root.removeAttribute('data-theme-kind')
  root.removeAttribute('data-density')
  root.style.removeProperty('--dsc-font-scale')
  root.style.removeProperty('--dsc-font-text')
  root.style.removeProperty('--dsc-font-code')
})

describe('data-theme-kind（明暗类别）', () => {
  test('claude / light 写 light，dark 写 dark；具体主题 id 原样保留', () => {
    applyAppearance({ ...DEFAULT_APPEARANCE, themeMode: 'claude' })
    expect(document.documentElement.dataset.theme).toBe('claude')
    expect(document.documentElement.dataset.themeKind).toBe('light')

    applyAppearance({ ...DEFAULT_APPEARANCE, themeMode: 'light' })
    expect(document.documentElement.dataset.theme).toBe('light')
    expect(document.documentElement.dataset.themeKind).toBe('light')

    applyAppearance({ ...DEFAULT_APPEARANCE, themeMode: 'dark' })
    expect(document.documentElement.dataset.theme).toBe('dark')
    expect(document.documentElement.dataset.themeKind).toBe('dark')
  })
})
