/**
 * 审批轴纯逻辑测试（P1）：旧三旋钮 ↔ canonical 投影、granular 类别开关、
 * 单次权限声明与裁决/应答兼容映射。
 *
 * @module dsc/core/security/approval.spec
 */
import { describe, expect, test } from 'vitest'
import {
  approvalAllowsCategory,
  approvalAnswerFromReviewDecision,
  canonicalApprovalFromLegacy,
  DEFAULT_GRANULAR_APPROVAL,
  DENY_ALL_GRANULAR_APPROVAL,
  legacyApprovalFromCanonical,
  normalizeGranularConfig,
  requestsSandboxOverride,
  requiresEscalatedPermissions,
  reviewDecisionFromApprovalAnswer,
  usesAdditionalPermissions,
} from './approval.js'

describe('旧三旋钮 → canonical 审批轴', () => {
  test('readonly → untrusted，auto-edit → on-request，full-access → never', () => {
    expect(canonicalApprovalFromLegacy({ sandbox: 'workspace-write', policy: 'readonly', reviewer: 'user' }))
      .toEqual({ approval: 'untrusted', reviewer: 'user' })
    expect(canonicalApprovalFromLegacy({ sandbox: 'workspace-write', policy: 'auto-edit', reviewer: 'user' }))
      .toEqual({ approval: 'on-request', reviewer: 'user' })
    expect(canonicalApprovalFromLegacy({ sandbox: 'danger-full-access', policy: 'full-access', reviewer: 'user' }))
      .toEqual({ approval: 'never', reviewer: 'user' })
  })

  test('full-access + auto-review 落到 on-request + auto-review（判官仍先于自动放行）', () => {
    expect(canonicalApprovalFromLegacy({ sandbox: 'danger-full-access', policy: 'full-access', reviewer: 'auto-review' }))
      .toEqual({ approval: 'on-request', reviewer: 'auto-review' })
  })

  test('反向兼容视图：旧 preset 组合能读回；未转 granular 时 on-request+auto-review 读作 AI 复核预设', () => {
    expect(legacyApprovalFromCanonical('never', 'user')).toEqual({ policy: 'full-access', reviewer: 'user' })
    expect(legacyApprovalFromCanonical('untrusted', 'user')).toEqual({ policy: 'readonly', reviewer: 'user' })
    expect(legacyApprovalFromCanonical('on-request', 'user')).toEqual({ policy: 'auto-edit', reviewer: 'user' })
    expect(legacyApprovalFromCanonical('on-request', 'auto-review')).toEqual({ policy: 'full-access', reviewer: 'auto-review' })
    expect(legacyApprovalFromCanonical('granular', 'user', DEFAULT_GRANULAR_APPROVAL))
      .toEqual({ policy: 'auto-edit', reviewer: 'user' })
    expect(legacyApprovalFromCanonical('granular', 'user', DENY_ALL_GRANULAR_APPROVAL))
      .toEqual({ policy: 'readonly', reviewer: 'user' })
  })
})

describe('granular 类别开关', () => {
  test('normalizeGranularConfig fail-closed：缺省字段按不允许处理', () => {
    expect(normalizeGranularConfig(undefined)).toEqual(DENY_ALL_GRANULAR_APPROVAL)
    expect(normalizeGranularConfig({ sandboxApproval: true })).toEqual({
      sandboxApproval: true,
      rules: false,
      skillApproval: false,
      requestPermissions: false,
      mcpElicitations: false,
    })
  })

  test('never 一律不允许；untrusted/on-request 放行全部类别；granular 按字段', () => {
    for (const category of ['sandbox-approval', 'rules', 'skill-approval', 'request-permissions', 'mcp-elicitations'] as const) {
      expect(approvalAllowsCategory('never', category, DEFAULT_GRANULAR_APPROVAL)).toBe(false)
      expect(approvalAllowsCategory('on-request', category, DENY_ALL_GRANULAR_APPROVAL)).toBe(true)
      expect(approvalAllowsCategory('untrusted', category, DENY_ALL_GRANULAR_APPROVAL)).toBe(true)
      expect(approvalAllowsCategory('granular', category, DENY_ALL_GRANULAR_APPROVAL)).toBe(false)
      expect(approvalAllowsCategory('granular', category, DEFAULT_GRANULAR_APPROVAL)).toBe(true)
    }
    expect(approvalAllowsCategory('granular', 'rules', { rules: true })).toBe(true)
    expect(approvalAllowsCategory('granular', 'sandbox-approval', { rules: true })).toBe(false)
  })
})

describe('单次权限声明与裁决映射', () => {
  test('SandboxPermissions 三态判定与 codex 同义', () => {
    expect(requestsSandboxOverride('use-default')).toBe(false)
    expect(requestsSandboxOverride('with-additional-permissions')).toBe(true)
    expect(requestsSandboxOverride('require-escalated')).toBe(true)
    expect(usesAdditionalPermissions('with-additional-permissions')).toBe(true)
    expect(usesAdditionalPermissions('require-escalated')).toBe(false)
    expect(requiresEscalatedPermissions('require-escalated')).toBe(true)
    expect(requiresEscalatedPermissions('use-default')).toBe(false)
  })

  test('旧四档应答 ↔ canonical ReviewDecision 往返', () => {
    expect(reviewDecisionFromApprovalAnswer('allow-once')).toEqual({ type: 'approved' })
    expect(reviewDecisionFromApprovalAnswer('allow-session')).toEqual({ type: 'approved-for-session' })
    expect(reviewDecisionFromApprovalAnswer('allow-always')).toEqual({
      type: 'approved-execpolicy-amendment',
      amendment: { command: [] },
    })
    expect(reviewDecisionFromApprovalAnswer('reject')).toMatchObject({ type: 'denied' })
    expect(approvalAnswerFromReviewDecision({ type: 'approved' })).toBe('allow-once')
    expect(approvalAnswerFromReviewDecision({ type: 'approved-for-session' })).toBe('allow-session')
    expect(approvalAnswerFromReviewDecision({ type: 'approved-execpolicy-amendment', amendment: { command: ['git'] } }))
      .toBe('allow-always')
    expect(approvalAnswerFromReviewDecision({ type: 'denied' })).toBe('reject')
    expect(approvalAnswerFromReviewDecision({ type: 'timed-out' })).toBe('reject')
    expect(approvalAnswerFromReviewDecision({ type: 'abort' })).toBe('reject')
    expect(approvalAnswerFromReviewDecision({ type: 'network-policy-amendment', amendment: { host: 'a.com', action: 'allow' } }))
      .toBe('allow-always')
    expect(approvalAnswerFromReviewDecision({ type: 'network-policy-amendment', amendment: { host: 'a.com', action: 'deny' } }))
      .toBe('reject')
  })
})
