/**
 * @module dsc/core/security/config.spec
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { clearManagedSecurityCache } from './managed.js'
import { loadRulesDirectory, rulesDirectory } from './rules-store.js'
import {
  canonicalSecurityView,
  loadSecurityConfig,
  mergeSecurityConfig,
  migratePolicyRulesFile,
  parseSecurityConfig,
  saveSecurityConfig,
  securityConfigFile,
} from './config.js'

const dirs: string[] = []
afterEach(() => {
  clearManagedSecurityCache()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsc-sec-config-'))
  dirs.push(dir)
  return dir
}

describe('security.json 读写与合并', () => {
  test('全局 approvalReviewer=auto-review 被降级为 user（AI 复核只能按会话启用）', () => {
    const parsed = parseSecurityConfig({ approvalReviewer: 'auto-review' })
    expect(parsed.problems).toEqual([])
    expect(parsed.config.approvalReviewer).toBe('user')
  })

  test('parseSecurityConfig 校验字段、坏值进 problems', () => {
    expect(parseSecurityConfig({ trustLevel: 'untrusted', approvalPolicy: 'on-request' }).config).toEqual({
      trustLevel: 'untrusted',
      approvalPolicy: 'on-request',
    })
    expect(parseSecurityConfig({ trustLevel: 'weird', approvalPolicy: 'x' }).problems).toHaveLength(2)
    expect(parseSecurityConfig('x').problems[0]).toContain('对象')
  })

  test('save/load + 受管字段覆盖（工作区 + 已存在损坏文件报问题）', () => {
    const home = tempHome()
    const file = saveSecurityConfig(home, {
      trustLevel: 'trusted',
      approvalPolicy: 'on-request',
      defaultPermissions: ':workspace',
    })
    expect(file).toBe(securityConfigFile(home))
    expect(JSON.parse(readFileSync(file, 'utf8')).approvalPolicy).toBe('on-request')
    writeFileSync(
      join(home, 'managed-security.json'),
      JSON.stringify({
        config: { approvalPolicy: 'granular' },
        requirements: { requireNetworkRestricted: true },
      }),
      'utf8',
    )
    const loaded = loadSecurityConfig({ dscHome: home })
    expect(loaded.exists).toBe(true)
    expect(loaded.problems).toEqual([])
    expect(loaded.effective.approvalPolicy).toBe('granular')
    expect(loaded.managed.present).toBe(true)
    const merged = mergeSecurityConfig({ profiles: { a: {} } }, { profiles: { b: {} } })
    expect(Object.keys(merged.profiles ?? {}).sort()).toEqual(['a', 'b'])
  })

  test('坏 JSON 文件读取带 problem，不抛', () => {
    const home = tempHome()
    writeFileSync(securityConfigFile(home), '{oops', 'utf8')
    const loaded = loadSecurityConfig({ dscHome: home })
    expect(loaded.exists).toBe(true)
    expect(loaded.problems[0]).toContain('不是合法 JSON')
  })

  test('profiles 形状坏在解析期报 problems，不把坏对象交给运行期崩', () => {
    const parsed = parseSecurityConfig({
      profiles: {
        badEntries: { fileSystem: { entries: 'x' } },
        badEntry: { fileSystem: { entries: [{ path: { kind: 'path', path: '/w' }, access: 'write' }, { path: { kind: 'path', path: '/x' }, access: 'admin' }] } },
        good: { enforcement: 'managed', fileSystem: { entries: [{ path: { kind: 'path', path: '/w' }, access: 'write' }] } },
      },
    })
    expect(parsed.problems.length).toBeGreaterThanOrEqual(2)
    expect(Object.keys(parsed.config.profiles ?? {})).toEqual(['good'])
  })
})

describe('canonicalSecurityView', () => {
  test('旧旋钮 + 配置投影：默认工作区、自定义档案、untrusted 只读、受管违规', () => {
    const workspace = { cwd: '/work' }
    const base = canonicalSecurityView({
      legacy: { sandbox: 'workspace-write', policy: 'auto-edit', reviewer: 'user' },
      workspace,
    })
    expect(base).toMatchObject({ profileId: ':workspace', approval: 'on-request', reviewer: 'user', violations: [] })

    const custom = canonicalSecurityView({
      legacy: { sandbox: 'workspace-write', policy: 'auto-edit', reviewer: 'auto-review' },
      config: {
        defaultPermissions: 'team',
        profiles: {
          team: {
            enforcement: 'managed',
            network: { enabled: true },
            fileSystem: { entries: [{ path: { kind: 'path', path: '/shared' }, access: 'write' }] },
          },
        },
      },
      workspace,
    })
    expect(custom.profileId).toBe('team')
    expect(custom.profile.type).toBe('managed')
    if (custom.profile.type === 'managed') expect(custom.profile.network).toBe('enabled')
    expect(custom.reviewer).toBe('auto-review')

    const untrusted = canonicalSecurityView({
      legacy: { sandbox: 'workspace-write', policy: 'full-access', reviewer: 'user' },
      config: { trustLevel: 'untrusted' },
      workspace,
    })
    expect(untrusted.profileId).toBe(':read-only')
    expect(untrusted.profile.type === 'managed' && untrusted.profile.fileSystem.type === 'restricted').toBe(true)
    if (untrusted.profile.type === 'managed' && untrusted.profile.fileSystem.type === 'restricted') {
      expect(untrusted.profile.fileSystem.entries.every((entry) => entry.access !== 'write')).toBe(true)
    }

    const violations = canonicalSecurityView({
      legacy: { sandbox: 'danger-full-access', policy: 'full-access', reviewer: 'user' },
      workspace,
      managed: {
        present: true,
        file: 'managed.json',
        config: {},
        requirements: { requireManagedSandbox: true, deniedApprovalPolicies: ['never'] },
        problems: [],
      },
    })
    expect(violations.violations.join('\n')).toContain('托管沙箱')
    expect(violations.violations.join('\n')).toContain('never')
  })
})

describe('migratePolicyRulesFile', () => {
  test('旧 JSON → .rules，目标追加、可被解析器加载', () => {
    const home = tempHome()
    writeFileSync(
      join(home, 'policy.rules'),
      JSON.stringify({
        rules: [
          { pattern: ['git', 'status'], decision: 'allow' },
          { pattern: ['rm'], decision: 'deny', justification: '禁止删除' },
          { pattern: ['npm', ['install', 'i']], decision: 'ask' },
        ],
      }),
      'utf8',
    )
    const report = migratePolicyRulesFile({ dscHome: home })
    expect(report).toMatchObject({ migrated: true, rules: 3, problems: [] })
    const doc = loadRulesDirectory(rulesDirectory(home))
    expect(doc.problems).toEqual([])
    expect(doc.rules.map((rule) => rule.decision)).toEqual(['allow', 'forbidden', 'prompt'])
    expect(readFileSync(report.target, 'utf8')).toContain('prefix_rule(')
    // 再次迁移：追加不覆盖
    const second = migratePolicyRulesFile({ dscHome: home })
    expect(second.target).toBe(report.target)
    expect(readFileSync(report.target, 'utf8').match(/prefix_rule\(/g)?.length).toBe(6)
  })

  test('没有旧文件或无可迁移规则不写目标', () => {
    const home = tempHome()
    expect(migratePolicyRulesFile({ dscHome: home }).migrated).toBe(false)
    writeFileSync(join(home, 'policy.rules'), '{bad', 'utf8')
    const broken = migratePolicyRulesFile({ dscHome: home })
    expect(broken.migrated).toBe(false)
    expect(broken.problems[0]).toContain('不是合法 JSON')
  })

  test('旧规则末尾 * 通配迁移时去掉，中间 * 报错跳过', () => {
    const home = tempHome()
    writeFileSync(
      join(home, 'policy.rules'),
      JSON.stringify({
        rules: [
          { pattern: ['git', 'push', '*'], decision: 'deny' },
          { pattern: ['rm', '*', 'x'], decision: 'deny' },
        ],
      }),
      'utf8',
    )
    const report = migratePolicyRulesFile({ dscHome: home })
    expect(report.rules).toBe(1)
    expect(report.problems.join('\n')).toContain('只能在末尾用 *')
    expect(report.text).toContain('["git", "push"]')
    expect(report.text).not.toContain('"*"')
  })
})
