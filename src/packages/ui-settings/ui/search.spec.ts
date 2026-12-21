/**
 * 设置搜索匹配口径的纯逻辑测试：预生成拼音表 / 首字母 / 英文 / 说明匹配、防抖与结果上限。
 *
 * @module dsc-ui-settings/ui/search.spec
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, test } from 'vitest'
import {
  MAX_SEARCH_RESULTS,
  SEARCH_DEBOUNCE_MS,
  matchesSettingsDescription,
  matchesSettingsNavigation,
  normalizeSearchText,
  searchSettingsEntries,
  settingsNavigationSearchKeys,
  type SettingsSearchEntry,
} from './search.js'
import SEARCH_PINYIN_KEYS from './search-pinyin-keys.json'

describe('设置搜索：预生成拼音表、防抖与结果上限', () => {
  test('拼音 key 来自预生成表：同步可用，表外标签只保留原文', () => {
    const keys = settingsNavigationSearchKeys(['外观'])
    expect(keys).toEqual(['外观', 'waiguan', 'wg'])
    expect(matchesSettingsNavigation('waiguan', keys)).toBe(true)
    // 表外标签不崩、退化为只按原文匹配。
    expect(settingsNavigationSearchKeys(['龘龘'])).toEqual(['龘龘'])
  })

  test('预生成表覆盖所有语言包里的设置标签/标题（改标签后重跑生成脚本）', () => {
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..')
    const packagesDir = join(repoRoot, 'src', 'packages')
    const labels = new Set<string>()
    const flatten = (value: unknown, prefix: string, out: Array<[string, string]>): Array<[string, string]> => {
      if (typeof value === 'string') {
        out.push([prefix, value])
        return out
      }
      if (value !== null && typeof value === 'object') {
        for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
          flatten(inner, prefix === '' ? key : `${prefix}.${key}`, out)
        }
      }
      return out
    }
    for (const dir of readdirSync(packagesDir)) {
      const localeDir = join(packagesDir, dir, 'locale')
      if (!existsSync(localeDir)) continue
      for (const file of readdirSync(localeDir)) {
        if (!/zh\.json$/.test(file)) continue
        const doc = JSON.parse(readFileSync(join(localeDir, file), 'utf8'))
        for (const [key, value] of flatten(doc, '', [])) {
          if (/(^|\.)(label|title)$/.test(key) && /\p{Script=Han}/u.test(value)) labels.add(value)
        }
      }
    }
    const uiSource = readFileSync(join(packagesDir, 'ui-settings', 'ui', 'ui.tsx'), 'utf8')
    const zhLocale = JSON.parse(readFileSync(join(packagesDir, 'ui-settings', 'locale', 'ui.zh.json'), 'utf8'))
    for (const match of uiSource.matchAll(/(?:labelKey|titleKey):\s*'([^']+)'/g)) {
      const value = zhLocale[match[1]]
      if (typeof value === 'string' && /\p{Script=Han}/u.test(value)) labels.add(value)
    }
    const missing = [...labels].filter((label) => !Object.hasOwn(SEARCH_PINYIN_KEYS, label))
    expect(missing, '缺少拼音预生成条目：运行 node ui-shell/scripts/gen-settings-search-pinyin.mjs').toEqual([])
    expect(labels.size).toBeGreaterThan(0)
  })

  test('防抖时长与结果上限是导出的确定值', () => {
    expect(SEARCH_DEBOUNCE_MS).toBeGreaterThanOrEqual(80)
    expect(SEARCH_DEBOUNCE_MS).toBeLessThanOrEqual(120)
    expect(MAX_SEARCH_RESULTS).toBeGreaterThan(0)
  })

  test('超过上限时截断，保留排序后的前 MAX_SEARCH_RESULTS 条', () => {
    const many: SettingsSearchEntry[] = Array.from({ length: MAX_SEARCH_RESULTS + 20 }, (_, index) => ({
      key: `item-${String(index)}`,
      pageId: 'general',
      rowId: `row-${String(index)}`,
      label: `设置项 ${String(index)}`,
      sectionLabel: '通用',
      kind: 'setting',
    }))
    const capped = searchSettingsEntries(many, '设置项')
    expect(capped).toHaveLength(MAX_SEARCH_RESULTS)
    expect(capped.map((entry) => entry.key)).toEqual(many.slice(0, MAX_SEARCH_RESULTS).map((entry) => entry.key))
    expect(searchSettingsEntries(many, '设置项', 3).map((entry) => entry.key)).toEqual(['item-0', 'item-1', 'item-2'])
    expect(searchSettingsEntries(many, '设置项', 0)).toEqual([])
  })
})

describe('设置搜索：归一化与匹配', () => {
  test('归一化：NFKC、小写、去空白', () => {
    expect(normalizeSearchText('  ＴＨＥＭＥ  ')).toBe('theme')
    expect(normalizeSearchText('外 观')).toBe('外观')
  })

  test('中文名称支持原文、全拼与首字母；英文名称忽略大小写', () => {
    const keys = settingsNavigationSearchKeys(['外观', 'Appearance'])
    expect(matchesSettingsNavigation('', keys)).toBe(true)
    expect(matchesSettingsNavigation('外观', keys)).toBe(true)
    expect(matchesSettingsNavigation('waiguan', keys)).toBe(true)
    expect(matchesSettingsNavigation('wg', keys)).toBe(true)
    expect(matchesSettingsNavigation('WAI', keys)).toBe(true)
    expect(matchesSettingsNavigation('appear', keys)).toBe(true)
    expect(matchesSettingsNavigation('APPEARANCE', keys)).toBe(true)
  })

  test('有序字符子序列：更长的中文标签也能用首字母命中', () => {
    const keys = settingsNavigationSearchKeys(['权限预设'])
    expect(matchesSettingsNavigation('quanxianyushe', keys)).toBe(true)
    expect(matchesSettingsNavigation('qxys', keys)).toBe(true)
    expect(matchesSettingsNavigation('ysqy', keys)).toBe(false)
  })

  test('说明匹配只做连续子串，不做子序列', () => {
    expect(matchesSettingsDescription('暖米白', ['「Claude」是暖米白配色（象牙白与陶土色）'])).toBe(true)
    expect(matchesSettingsDescription('暖白', ['「Claude」是暖米白配色（象牙白与陶土色）'])).toBe(false)
    expect(matchesSettingsDescription('', ['任何说明'])).toBe(false)
  })
})

describe('设置搜索：排序与字段生成', () => {
  const entries: SettingsSearchEntry[] = [
    { key: 'general', pageId: 'general', label: '通用', sectionLabel: '基础设置', kind: 'page' },
    {
      key: 'general::appearanceTheme',
      pageId: 'general',
      rowId: 'general:theme',
      label: '主题',
      description: '选择界面主题，暖米白配色',
      sectionLabel: '通用',
      kind: 'setting',
    },
    {
      key: 'appearance::theme',
      pageId: 'appearance',
      rowId: 'appearance:theme',
      label: '主题',
      description: '「Claude」是暖米白配色',
      sectionLabel: '外观',
      kind: 'setting',
      altLabels: ['Theme'],
      altDescriptions: ['Claude is the warm ivory palette'],
    },
    { key: 'appearance', pageId: 'appearance', label: '外观', sectionLabel: '基础设置', kind: 'page', altLabels: ['Appearance'] },
  ]

  test('名称命中排在说明命中之前，同级保持传入顺序', () => {
    const results = searchSettingsEntries(entries, 'zhuti')
    expect(results.map((entry) => entry.key)).toEqual(['general::appearanceTheme', 'appearance::theme'])
    expect(results.every((entry) => entry.matchedIn === 'name')).toBe(true)

    const byDescription = searchSettingsEntries(entries, '暖米白')
    expect(byDescription.map((entry) => entry.key)).toEqual(['general::appearanceTheme', 'appearance::theme'])
    expect(byDescription.every((entry) => entry.matchedIn === 'description')).toBe(true)

    const byEnglish = searchSettingsEntries(entries, 'theme')
    expect(byEnglish.map((entry) => entry.key)).toEqual(['appearance::theme'])
    expect(byEnglish[0]?.matchedIn).toBe('name')

    const pageEnglish = searchSettingsEntries(entries, 'appearance')
    expect(pageEnglish.map((entry) => entry.key)).toEqual(['appearance'])
  })

  test('名称与说明同时命中时按名称命中归类', () => {
    const results = searchSettingsEntries(entries, '主题')
    expect(results[0]?.key).toBe('general::appearanceTheme')
    expect(results[0]?.matchedIn).toBe('name')
    expect(results[1]?.key).toBe('appearance::theme')
    expect(results[1]?.matchedIn).toBe('name')
  })

  test('空查询返回全部条目（保持原顺序）', () => {
    expect(searchSettingsEntries(entries, '   ').map((entry) => entry.key)).toEqual(entries.map((entry) => entry.key))
  })

  test('无匹配返回空列表', () => {
    expect(searchSettingsEntries(entries, 'zzzz-no-such-setting')).toEqual([])
  })
})
