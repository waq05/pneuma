/**
 * 工具渐进披露的内置 profile 预设与 schema 体积诊断（纯函数）。
 *
 * @module @pneuma/tool-search/tests/profiles
 */
import { expect, test } from 'vitest'
import {
  DEFAULT_TOOL_SEARCH_CONFIG,
  resolveToolSearchConfig,
  toolSchemaDiagnostics,
  TOOL_SEARCH_PROFILES,
} from '../tool-search.js'

test('缺省 profile=custom 保持旧行为（tier 2、空规则、空保留清单）', () => {
  const config = resolveToolSearchConfig({})
  expect(config.profile).toBe('custom')
  expect(config.tier).toBe(DEFAULT_TOOL_SEARCH_CONFIG.tier)
  expect(config.deferRules).toEqual([])
  expect(config.keepTools).toEqual([])
})

test('profile 预设展开成 tier / 规则 / 保留清单，显式字段可覆盖', () => {
  const balanced = resolveToolSearchConfig({ profile: 'balanced' })
  expect(balanced.tier).toBe(TOOL_SEARCH_PROFILES.balanced.tier)
  expect(balanced.deferRules).toEqual(TOOL_SEARCH_PROFILES.balanced.deferRules)
  expect(balanced.keepTools).toEqual(TOOL_SEARCH_PROFILES.balanced.keepTools)

  const overridden = resolveToolSearchConfig({ profile: 'balanced', tier: 3, keepTools: ['bash'] })
  expect(overridden.tier).toBe(3)
  expect(overridden.keepTools).toEqual(['bash'])
  // 未显式覆盖的 deferRules 仍来自预设
  expect(overridden.deferRules).toEqual(TOOL_SEARCH_PROFILES.balanced.deferRules)

  expect(() => resolveToolSearchConfig({ profile: 'bogus' })).toThrow(/profile 只能是/)
})

test('toolSchemaDiagnostics 按上线形态统计体积、降序并给占比', () => {
  const tools = [
    { name: 'small', description: 'x', parameters: {} },
    { name: 'big', description: 'y'.repeat(500), parameters: { type: 'object' } },
    { name: 'mid', description: 'z'.repeat(100), parameters: {} },
  ]
  const stats = toolSchemaDiagnostics(tools, 2)
  expect(stats.count).toBe(3)
  expect(stats.totalChars).toBeGreaterThan(600)
  expect(stats.entries.map((entry) => entry.name)).toEqual(['big', 'mid'])
  expect(stats.entries[0]!.chars).toBeGreaterThan(stats.entries[1]!.chars)
  const shareSum = stats.entries.reduce((sum, entry) => sum + entry.share, 0)
  expect(shareSum).toBeGreaterThan(0)
  expect(shareSum).toBeLessThanOrEqual(1)
  expect(toolSchemaDiagnostics([])).toEqual({ totalChars: 0, count: 0, entries: [] })
})
