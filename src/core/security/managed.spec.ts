/**
 * @module dsc/core/security/managed.spec
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import {
  checkManagedCompliance,
  clearManagedSecurityCache,
  domainPatternMatches,
  loadManagedSecurity,
  managedDomainRefusal,
  parseManagedSecurity,
} from './managed.js'

const dirs: string[] = []
afterEach(() => {
  clearManagedSecurityCache()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('parseManagedSecurity / loadManagedSecurity', () => {
  test('裸 requirements 与 wrapper 两种形状都认', () => {
    const direct = parseManagedSecurity({ requireNetworkRestricted: true, allowedPermissionProfiles: [':read-only'] })
    expect(direct.requirements.requireNetworkRestricted).toBe(true)
    expect(direct.problems).toEqual([])
    const wrapped = parseManagedSecurity({
      version: 1,
      config: { approvalPolicy: 'on-request', guardian: { templates: { destructive: 'T' } } },
      requirements: { deniedApprovalPolicies: ['never'] },
    })
    expect(wrapped.config.approvalPolicy).toBe('on-request')
    expect(wrapped.config.guardian?.templates?.['destructive']).toBe('T')
    expect(wrapped.requirements.deniedApprovalPolicies).toEqual(['never'])
  })

  test('坏字段进 problems（存在但无效 = fail-closed）', () => {
    const state = parseManagedSecurity({ requirements: { requireManagedSandbox: 'yes', allowedDomains: 'x' } })
    expect(state.problems.length).toBeGreaterThanOrEqual(2)
  })

  test('文件不存在不算错误；坏 JSON 带 problems 且按文件失效缓存', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsc-managed-'))
    dirs.push(dir)
    expect(loadManagedSecurity({ dscHome: dir }).present).toBe(false)
    const file = join(dir, 'managed-security.json')
    writeFileSync(file, JSON.stringify({ requirements: { requireNetworkRestricted: true } }), 'utf8')
    const first = loadManagedSecurity({ dscHome: dir })
    expect(first.present).toBe(true)
    expect(first.problems).toEqual([])
    writeFileSync(file, '{bad json', 'utf8')
    clearManagedSecurityCache()
    const broken = loadManagedSecurity({ dscHome: dir })
    expect(broken.present).toBe(true)
    expect(broken.problems[0]).toContain('不是合法 JSON')
  })
})

describe('checkManagedCompliance', () => {
  const active = parseManagedSecurity({
    requirements: {
      allowedPermissionProfiles: [':read-only', ':workspace'],
      requireManagedSandbox: true,
      requireNetworkRestricted: true,
      deniedApprovalPolicies: ['never'],
      allowedApprovalReviewers: ['user'],
    },
  })

  test('合规组合无违规；危险组合逐条报出', () => {
    expect(
      checkManagedCompliance(active, {
        sandboxMode: 'workspace-write',
        networkAccess: false,
        policy: 'auto-edit',
        reviewer: 'user',
      }),
    ).toEqual([])
    const violations = checkManagedCompliance(active, {
      sandboxMode: 'danger-full-access',
      networkAccess: true,
      policy: 'full-access',
      reviewer: 'auto-review',
    })
    expect(violations.join('\n')).toContain('不在受管允许列表')
    expect(violations.join('\n')).toContain('托管沙箱')
    expect(violations.join('\n')).toContain('网络受限')
    expect(violations.join('\n')).toContain('审阅者')
    // 注意兼容映射：full-access + auto-review 的 canonical 是 on-request + auto-review；
    // full-access + user 才是 never。
    expect(
      checkManagedCompliance(active, { policy: 'full-access', reviewer: 'user' }).join('\n'),
    ).toContain('never')
  })

  test('部分检查（只查审批）不会误报档案/网络', () => {
    expect(checkManagedCompliance(active, { policy: 'auto-edit', reviewer: 'user' })).toEqual([])
  })

  test('损坏配置 = fail-closed 违规', () => {
    const broken = parseManagedSecurity({ requirements: { requireNetworkRestricted: 'x' } })
    expect(checkManagedCompliance(broken, { sandboxMode: 'read-only' }).length).toBeGreaterThan(0)
  })
})

describe('域名匹配与受管域名拒绝', () => {
  test('通配只匹配子域，黑名单优先，白名单非空即必须命中', () => {
    expect(domainPatternMatches('*.example.com', 'api.example.com')).toBe(true)
    expect(domainPatternMatches('*.example.com', 'example.com')).toBe(false)
    expect(domainPatternMatches('example.com', 'api.example.com')).toBe(false)
    expect(managedDomainRefusal('evil.com', { allowedDomains: ['*.example.com'] })).toContain('不在受管白名单')
    expect(managedDomainRefusal('x.example.com', { allowedDomains: ['*.example.com'], deniedDomains: ['x.example.com'] })).toContain('黑名单')
    expect(managedDomainRefusal('api.example.com', { allowedDomains: ['*.example.com'] })).toBeNull()
    // 显式空白名单按全拒处理（fail-closed），通配只匹配一层子域。
    expect(managedDomainRefusal('api.example.com', { allowedDomains: [] })).toContain('为空')
    expect(managedDomainRefusal('a.b.example.com', { allowedDomains: ['*.example.com'] })).toContain('不在受管白名单')
  })
})
