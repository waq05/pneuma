/**
 * 设置搜索匹配口径的纯逻辑测试：Pinyin / 首字母 / 英文 / 说明匹配与排序。
 *
 * @module dsc-ui-settings/ui/search.spec
 */
import { describe, expect, test } from 'vitest'
import {
  matchesSettingsDescription,
  matchesSettingsNavigation,
  normalizeSearchText,
  searchSettingsEntries,
  settingsNavigationSearchKeys,
  type SettingsSearchEntry,
} from './search.js'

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
