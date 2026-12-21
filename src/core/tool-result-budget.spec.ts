import { describe, expect, test } from 'vitest'
import {
  RESULT_BUDGET,
  toolResultBudgetChars,
  toolResultKind,
  windowAwareResultChars,
} from './tool-result-budget.js'

describe('tool-result-budget', () => {
  test('窗口未知回落配置值；大窗口保持配置上限；小窗口收紧到下限', () => {
    expect(windowAwareResultChars(16_000, undefined)).toBe(16_000)
    expect(windowAwareResultChars(16_000, 0)).toBe(16_000)
    // 512K：窗口 × 1.2% ≈ 6144 token × 3 ≈ 18432 > 16000，保持配置上限
    expect(windowAwareResultChars(16_000, 512_000)).toBe(16_000)
    // 200K：约 7200 字符
    expect(windowAwareResultChars(16_000, 200_000)).toBe(7_200)
    // 128K：1536 → 夹到下限 2000 token → 6000 字符
    expect(windowAwareResultChars(16_000, 128_000)).toBe(6_000)
    expect(windowAwareResultChars(8_000, 128_000)).toBe(6_000)
    // 极小窗口也只夹到 token 下限，不会变成 0
    expect(windowAwareResultChars(16_000, 16_000)).toBe(
      RESULT_BUDGET.minTokens * RESULT_BUDGET.charsPerToken,
    )
  })

  test('配置值小于窗口预算时永远不超过配置值', () => {
    expect(windowAwareResultChars(4_000, 1_000_000)).toBe(4_000)
    expect(windowAwareResultChars(12_345, 200_000)).toBe(Math.min(12_345, 7_200))
  })

  test('按工具名分类并套对应预算', () => {
    expect(toolResultKind('read')).toBe('read')
    expect(toolResultKind('bash')).toBe('exec')
    expect(toolResultKind('terminal')).toBe('exec')
    expect(toolResultKind('grep')).toBe('search')
    expect(toolResultKind('mcp__demo__tool')).toBe('other')
    const caps = { read: 16_000, exec: 8_000, search: 4_000 }
    expect(toolResultBudgetChars('read', 128_000, caps)).toBe(6_000)
    expect(toolResultBudgetChars('bash', 512_000, caps)).toBe(8_000)
    expect(toolResultBudgetChars('grep', 128_000, caps)).toBe(4_000)
    expect(toolResultBudgetChars('mcp__x', 128_000, caps)).toBeUndefined()
  })
})
