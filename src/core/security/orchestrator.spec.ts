/**
 * @module dsc/core/security/orchestrator.spec
 */
import { describe, expect, test } from 'vitest'
import {
  ApprovalCache,
  approvalCacheKey,
  approvalCategoryOfAction,
  canonicalApprovalActionOf,
  canonicalSandboxPermissions,
  legacySandboxPermissions,
  parseAdditionalPermissions,
  validateRequestPermissionsArgs,
} from './orchestrator.js'

describe('canonicalSandboxPermissions', () => {
  test('新旧取值互认', () => {
    expect(canonicalSandboxPermissions('workspace-write')).toBe('with-additional-permissions')
    expect(canonicalSandboxPermissions('danger-full-access')).toBe('require-escalated')
    expect(canonicalSandboxPermissions('use-default')).toBe('use-default')
    expect(canonicalSandboxPermissions('with-additional-permissions')).toBe('with-additional-permissions')
    expect(canonicalSandboxPermissions('nope')).toBeNull()
    expect(legacySandboxPermissions('with-additional-permissions')).toBe('workspace-write')
    expect(legacySandboxPermissions('require-escalated')).toBe('danger-full-access')
    expect(legacySandboxPermissions('use-default')).toBeNull()
  })
})

describe('canonicalApprovalActionOf / 类别路由', () => {
  test('命令、写文件、MCP 与写 stdin 各自投影到 canonical 动作', () => {
    const cmd = canonicalApprovalActionOf(
      { toolName: 'bash', argsSummary: '', args: { command: 'git push --force' }, cwd: '/w' },
      { command: 'git push --force' },
    )
    expect(cmd).toMatchObject({ kind: 'exec-command', cwd: '/w' })
    if (cmd?.kind === 'exec-command') expect(cmd.command).toEqual(['git', 'push', '--force'])
    expect(approvalCategoryOfAction(cmd)).toBe('sandbox-approval')

    const write = canonicalApprovalActionOf(
      { toolName: 'write', argsSummary: '', args: { content: 'x' }, cwd: '/w' },
      { target: '/w/a.txt' },
    )
    expect(write).toEqual({ kind: 'apply-patch', files: ['/w/a.txt'] })

    const mcp = canonicalApprovalActionOf({ toolName: 'mcp__github__create_issue', argsSummary: '', args: { title: 'x' } })
    expect(mcp).toMatchObject({ kind: 'mcp-tool-call', server: 'github', tool: 'create_issue' })
    expect(approvalCategoryOfAction(mcp)).toBe('rules')

    const elicit = canonicalApprovalActionOf({ toolName: 'MCP elicitation · demo', argsSummary: '', args: {} })
    expect(approvalCategoryOfAction(elicit)).toBe('mcp-elicitations')

    const stdin = canonicalApprovalActionOf({ toolName: 'terminal', argsSummary: '', args: { action: 'send', data: 'ls\n' } })
    expect(stdin).toEqual({ kind: 'write-stdin', sessionId: '', input: 'ls\n' })
  })

  test('request_permissions 载荷合法时投影成 request-permissions', () => {
    const action = canonicalApprovalActionOf({
      toolName: 'request_permissions',
      argsSummary: '',
      args: {
        scope: 'session',
        reason: '需要网络',
        permissions: { network: { enabled: true }, fileSystem: { entries: [{ path: { kind: 'path', path: '/tmp/x' }, access: 'write' }] } },
      },
      sessionId: 's1',
    })
    expect(action).toMatchObject({ kind: 'request-permissions', scope: 'session', reason: '需要网络' })
    expect(approvalCategoryOfAction(action)).toBe('request-permissions')
  })
})

describe('parseAdditionalPermissions / validateRequestPermissionsArgs', () => {
  test('拒绝坏形状，接受完整载荷', () => {
    expect(parseAdditionalPermissions('x').ok).toBe(false)
    expect(parseAdditionalPermissions({ network: 'yes' }).ok).toBe(false)
    expect(parseAdditionalPermissions({ fileSystem: { entries: [{ path: { kind: 'path', path: '/a' }, access: 'admin' }] } }).ok).toBe(false)
    expect(parseAdditionalPermissions({ network: { enabled: true } })).toEqual({ ok: true, value: { network: { enabled: true } } })
    expect(validateRequestPermissionsArgs({ scope: 'turn', permissions: { network: { enabled: true } } }).ok).toBe(true)
    expect(validateRequestPermissionsArgs({ scope: 'forever', permissions: { network: { enabled: true } } }).ok).toBe(false)
    expect(validateRequestPermissionsArgs({ scope: 'turn', permissions: {} }).ok).toBe(false)
    expect(
      validateRequestPermissionsArgs({
        scope: 'turn',
        permissions: { fileSystem: { entries: [{ path: { kind: 'special', value: ':root' }, access: 'write' }] } },
      }).ok,
    ).toBe(false)
    expect(
      validateRequestPermissionsArgs({
        scope: 'turn',
        permissions: { fileSystem: { entries: [{ path: { kind: 'path', path: '/w', subpath: '../x' }, access: 'write' }] } },
      }).ok,
    ).toBe(false)
    const ok = validateRequestPermissionsArgs({
      scope: 'turn',
      reason: ' 需要写 ',
      permissions: { fileSystem: { entries: [{ path: { kind: 'special', value: ':workspace_roots', subpath: 'gen' }, access: 'write' }] } },
    })
    expect(ok.ok).toBe(true)
    if (ok.ok) expect(ok.value.reason).toBe('需要写')
  })
})

describe('ApprovalCache', () => {
  test('按会话/turn 清理、过期作废', () => {
    let now = 1000
    const cache = new ApprovalCache({ ttlMs: 100, now: () => now })
    cache.set('s1|a', 'allow', { scope: 'turn' })
    cache.set('s1|b', 'deny', { scope: 'session' })
    cache.set('s2|c', 'allow', { scope: 'turn' })
    expect(cache.get('s1|a')?.decision).toBe('allow')
    expect(cache.clearTurn('s1')).toBe(1)
    expect(cache.get('s1|a')).toBeNull()
    expect(cache.get('s1|b')?.decision).toBe('deny')
    now = 1200
    expect(cache.get('s1|b')).toBeNull()
    expect(cache.get('s2|c')).toBeNull()
    cache.set('s2|d', 'allow', { scope: 'session' })
    expect(cache.clearSession('s2')).toBe(1)
    expect(cache.size).toBe(0)
  })

  test('缓存键规范化与动作关联', () => {
    const a = approvalCacheKey('s1', { kind: 'exec-command', command: ['ls'], cwd: '/w' }, 'x')
    const b = approvalCacheKey('s1', { kind: 'exec-command', command: ['ls'], cwd: '/w' }, 'y')
    expect(a).toBe(b)
    expect(a).toContain('s1|exec-command|')
  })
})
