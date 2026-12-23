import { describe, expect, test } from 'vitest'
import {
  AUTO_REVIEW_POLICY,
  environmentMessage,
  parseAutoReviewOutput,
  reviewHistoryMessage,
  topLevelMemberCount,
} from './auto-review.js'

describe('auto-review：dsh 固定策略与严格协议', () => {
  test('策略原文包含闭集形状与角色规则', () => {
    expect(AUTO_REVIEW_POLICY).toContain('final authorization reviewer')
    expect(AUTO_REVIEW_POLICY).toContain('{"risk":"low","decision":"allow"}')
    expect(AUTO_REVIEW_POLICY).toContain('user-instruction')
  })

  test('六种合法形状', () => {
    expect(parseAutoReviewOutput('{"risk":"low","decision":"allow"}')).toEqual({ risk: 'low', decision: 'allow' })
    expect(parseAutoReviewOutput('{"risk":"medium","decision":"allow"}')).toEqual({ risk: 'medium', decision: 'allow' })
    expect(parseAutoReviewOutput('{"risk":"medium","decision":"deny"}')).toEqual({ risk: 'medium', decision: 'deny' })
    expect(parseAutoReviewOutput('{"risk":"medium","decision":"deny","reason":"x"}')).toEqual({
      risk: 'medium',
      decision: 'deny',
      reason: 'x',
    })
    expect(parseAutoReviewOutput('{"risk":"high","decision":"deny"}')).toEqual({ risk: 'high', decision: 'deny' })
    expect(parseAutoReviewOutput('{"risk":"high","decision":"deny","reason":"y"}')).toEqual({
      risk: 'high',
      decision: 'deny',
      reason: 'y',
    })
  })

  test('重复成员/多余字段/prose/自相矛盾组合全部失败', () => {
    for (const bad of [
      '{"risk":"low","risk":"low","decision":"allow"}',
      '{"risk":"low","decision":"allow","reason":"x"}',
      '{"risk":"low","decision":"deny"}',
      '{"risk":"high","decision":"allow"}',
      '{"risk":"low","decision":"allow","extra":"x"}',
      '{"risk":"medium","decision":"deny","reason":1}',
      '前缀 {"risk":"low","decision":"allow"}',
      '{"risk":"medium","decision":"maybe"}',
    ]) {
      expect(() => parseAutoReviewOutput(bad), bad).toThrow()
    }
    expect(topLevelMemberCount('{"a":1,"b":2}')).toBe(2)
  })

  test('消息布局辅助', () => {
    expect(environmentMessage('/w')).toBe('ENVIRONMENT\n{\n  "cwd": "/w"\n}')
    expect(
      reviewHistoryMessage({
        kind: 'tool-call',
        role: 'fact',
        mode: 'native',
        name: 'bash',
        arguments: '{"command":"ls"}',
      }),
    ).toContain('"kind": "tool-call"')
  })
})
