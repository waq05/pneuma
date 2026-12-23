/**
 * 权限轴纯逻辑测试（P1）：内置档案、旧档投影、交集、增量权限、信任默认值。
 *
 * @module dsc/core/security/permissions.spec
 */
import { resolve } from 'node:path'
import { describe, expect, test } from 'vitest'
import {
  applyAdditionalPermissions,
  defaultPermissionProfileForTrust,
  dangerFullAccessPermissionProfile,
  fileSystemPathKey,
  intersectPermissionProfileWithReadOnly,
  intersectPermissionProfiles,
  isProtectedMetadataPath,
  legacySandboxFromPermissionProfile,
  permissionProfileFromLegacySandbox,
  readOnlyPermissionProfile,
  resolveNamedPermissionProfile,
  workspaceWritePermissionProfile,
} from './permissions.js'
import type { FileSystemSandboxEntry, PermissionProfile } from '../../contract/security.js'

const CWD = process.platform === 'win32' ? 'C:\\work\\repo' : '/work/repo'

describe('内置权限档', () => {
  test('只读档只有 :root 读、网络受限', () => {
    expect(readOnlyPermissionProfile()).toEqual({
      type: 'managed',
      fileSystem: {
        type: 'restricted',
        entries: [{ path: { kind: 'special', value: ':root' }, access: 'read' }],
      },
      network: 'restricted',
    })
  })

  test('工作区档：:root 读 + 工作区/临时目录写 + 额外根写 + 只读子路径 + 默认元数据保护', () => {
    const profile = workspaceWritePermissionProfile({
      cwd: CWD,
      extraWritableRoots: ['/extra/write'],
      readOnlySubpaths: ['generated'],
      privateTmpDir: '/private/tmp',
      networkAccess: true,
    })
    expect(profile.type).toBe('managed')
    if (profile.type !== 'managed') return
    expect(profile.network).toBe('enabled')
    expect(profile.fileSystem.type).toBe('restricted')
    if (profile.fileSystem.type !== 'restricted') return
    const entries = profile.fileSystem.entries
    expect(entries[0]).toEqual({ path: { kind: 'special', value: ':root' }, access: 'read' })
    expect(entries[1]).toEqual({ path: { kind: 'special', value: ':project-roots' }, access: 'write' })
    expect(entries[2]).toEqual({ path: { kind: 'special', value: ':tmpdir' }, access: 'write' })
    expect(entries).toContainEqual({ path: { kind: 'path', path: '/private/tmp' }, access: 'write' })
    expect(entries).toContainEqual({ path: { kind: 'path', path: '/extra/write' }, access: 'write' })
    expect(entries).toContainEqual({ path: { kind: 'path', path: resolve(CWD, 'generated') }, access: 'read' })
    for (const sub of ['.git', '.agents', '.codex', '.aws']) {
      expect(entries).toContainEqual({
        path: { kind: 'special', value: ':project-roots', subpath: sub },
        access: 'read',
      })
    }
  })

  test('旧沙箱档位 ↔ canonical 投影：三档可往返，external 无旧等价值', () => {
    const options = { cwd: CWD, networkAccess: false }
    for (const sandbox of ['read-only', 'workspace-write', 'danger-full-access'] as const) {
      const profile = permissionProfileFromLegacySandbox({ ...options, sandbox })
      expect(legacySandboxFromPermissionProfile(profile)).toBe(sandbox)
    }
    expect(legacySandboxFromPermissionProfile({ type: 'external', network: 'restricted' })).toBeNull()
  })
})

describe('交集与只读收敛', () => {
  test('与只读求交：写全部降为读，deny 保留，网络强制受限；external 返回 null', () => {
    const base: PermissionProfile = {
      type: 'managed',
      fileSystem: {
        type: 'restricted',
        entries: [
          { path: { kind: 'special', value: ':root' }, access: 'read' },
          { path: { kind: 'path', path: '/w' }, access: 'write' },
          { path: { kind: 'path', path: '/secret' }, access: 'deny' },
        ],
      },
      network: 'enabled',
    }
    const result = intersectPermissionProfileWithReadOnly(base)
    expect(result).toEqual({
      type: 'managed',
      fileSystem: {
        type: 'restricted',
        entries: [
          { path: { kind: 'special', value: ':root' }, access: 'read' },
          { path: { kind: 'path', path: '/w' }, access: 'read' },
          { path: { kind: 'path', path: '/secret' }, access: 'deny' },
        ],
      },
      network: 'restricted',
    })
    expect(intersectPermissionProfileWithReadOnly({ type: 'disabled' })).toEqual(readOnlyPermissionProfile())
    expect(intersectPermissionProfileWithReadOnly({ type: 'external', network: 'enabled' })).toBeNull()
    expect(intersectPermissionProfileWithReadOnly({ type: 'managed', fileSystem: { type: 'unrestricted' }, network: 'enabled' }))
      .toEqual(readOnlyPermissionProfile())
  })

  test('两档案求交：disabled 恒等、external 保持、同路径取更严、单侧非 deny 丢弃', () => {
    const disabled: PermissionProfile = { type: 'disabled' }
    const ro = readOnlyPermissionProfile()
    expect(intersectPermissionProfiles(disabled, ro)).toEqual(ro)
    expect(intersectPermissionProfiles(ro, disabled)).toEqual(ro)
    const external: PermissionProfile = { type: 'external', network: 'enabled' }
    expect(intersectPermissionProfiles(external, ro)).toEqual({ type: 'external', network: 'restricted' })

    const left: PermissionProfile = {
      type: 'managed',
      fileSystem: {
        type: 'restricted',
        entries: [
          { path: { kind: 'path', path: '/a' }, access: 'write' },
          { path: { kind: 'path', path: '/b' }, access: 'read' },
          { path: { kind: 'path', path: '/only-left' }, access: 'write' },
          { path: { kind: 'path', path: '/secret' }, access: 'deny' },
        ],
      },
      network: 'enabled',
    }
    const right: PermissionProfile = {
      type: 'managed',
      fileSystem: {
        type: 'restricted',
        entries: [
          { path: { kind: 'path', path: '/a' }, access: 'read' },
          { path: { kind: 'path', path: '/b' }, access: 'write' },
          { path: { kind: 'path', path: '/only-right' }, access: 'write' },
        ],
      },
      network: 'restricted',
    }
    const merged = intersectPermissionProfiles(left, right)
    expect(merged.type).toBe('managed')
    if (merged.type !== 'managed' || merged.fileSystem.type !== 'restricted') return
    expect(merged.network).toBe('restricted')
    expect(merged.fileSystem.entries).toEqual([
      { path: { kind: 'path', path: '/a' }, access: 'read' },
      { path: { kind: 'path', path: '/b' }, access: 'read' },
      { path: { kind: 'path', path: '/secret' }, access: 'deny' },
    ])
  })

  test('unrestricted ∩ 受限 = 受限侧；两端 unrestricted = unrestricted', () => {
    const unrestricted: PermissionProfile = { type: 'managed', fileSystem: { type: 'unrestricted' }, network: 'enabled' }
    const ro = readOnlyPermissionProfile()
    expect(intersectPermissionProfiles(unrestricted, ro)).toEqual({
      type: 'managed',
      fileSystem: { type: 'restricted', entries: [{ path: { kind: 'special', value: ':root' }, access: 'read' }] },
      network: 'restricted',
    })
    expect(intersectPermissionProfiles(unrestricted, unrestricted)).toEqual(unrestricted)
  })
})

describe('增量权限叠加', () => {
  const base: PermissionProfile = {
    type: 'managed',
    fileSystem: {
      type: 'restricted',
      entries: [
        { path: { kind: 'path', path: '/a' }, access: 'read' },
        { path: { kind: 'path', path: '/denied' }, access: 'deny' },
      ],
    },
    network: 'restricted',
  }

  test('read 可加宽成 write，deny 不可洗白，新路径可追加，network.enabled 可打开', () => {
    const result = applyAdditionalPermissions(base, {
      network: { enabled: true },
      fileSystem: {
        entries: [
          { path: { kind: 'path', path: '/a' }, access: 'write' },
          { path: { kind: 'path', path: '/denied' }, access: 'write' },
          { path: { kind: 'path', path: '/new' }, access: 'write' },
        ],
      },
    })
    expect(result.type).toBe('managed')
    if (result.type !== 'managed' || result.fileSystem.type !== 'restricted') return
    expect(result.network).toBe('enabled')
    expect(result.fileSystem.entries).toContainEqual({ path: { kind: 'path', path: '/a' }, access: 'write' })
    expect(result.fileSystem.entries).toContainEqual({ path: { kind: 'path', path: '/denied' }, access: 'deny' })
    expect(result.fileSystem.entries).toContainEqual({ path: { kind: 'path', path: '/new' }, access: 'write' })
  })

  test('额外权限不会收紧原 write（read 增量不降级），external/disabled 原样返回', () => {
    const result = applyAdditionalPermissions(base, {
      fileSystem: { entries: [{ path: { kind: 'path', path: '/a' }, access: 'read' }] },
    })
    if (result.type !== 'managed' || result.fileSystem.type !== 'restricted') throw new Error('unexpected')
    expect(result.fileSystem.entries).toContainEqual({ path: { kind: 'path', path: '/a' }, access: 'read' })
    expect(result.network).toBe('restricted')

    const external: PermissionProfile = { type: 'external', network: 'restricted' }
    expect(applyAdditionalPermissions(external, { network: { enabled: true } })).toEqual(external)
    const disabled: PermissionProfile = { type: 'disabled' }
    expect(applyAdditionalPermissions(disabled, { network: { enabled: true } })).toEqual(disabled)
  })
})

describe('信任档默认值与具名档案解析', () => {
  const options = { cwd: CWD, extraWritableRoots: [] }

  test('受信 → 工作区；不受信 → 只读；Windows 沙箱禁用时受信也回只读', () => {
    expect(legacySandboxFromPermissionProfile(defaultPermissionProfileForTrust('trusted', { ...options, platform: 'linux' })))
      .toBe('workspace-write')
    expect(legacySandboxFromPermissionProfile(defaultPermissionProfileForTrust('untrusted', { ...options, platform: 'linux' })))
      .toBe('read-only')
    expect(legacySandboxFromPermissionProfile(
      defaultPermissionProfileForTrust('trusted', { ...options, platform: 'win32', windowsSandboxEnabled: false }),
    )).toBe('read-only')
    expect(legacySandboxFromPermissionProfile(
      defaultPermissionProfileForTrust('trusted', { ...options, platform: 'win32', windowsSandboxEnabled: true }),
    )).toBe('workspace-write')
  })

  test('具名档案支持 extends、覆盖网络与追加条目；循环返回 null；未知 id 返回 null', () => {
    const resolved = resolveNamedPermissionProfile({
      profiles: {
        base: { extends: ':workspace', network: { enabled: false } },
        child: {
          extends: 'base',
          fileSystem: { entries: [{ path: { kind: 'path', path: '/data' }, access: 'write' }] },
          network: { enabled: true },
        },
      },
    }, 'child', options)
    expect(resolved).not.toBeNull()
    if (resolved === null || resolved.type !== 'managed' || resolved.fileSystem.type !== 'restricted') return
    expect(resolved.network).toBe('enabled')
    expect(resolved.fileSystem.entries).toContainEqual({ path: { kind: 'path', path: '/data' }, access: 'write' })
    expect(resolved.fileSystem.entries).toContainEqual({ path: { kind: 'special', value: ':project-roots' }, access: 'write' })

    expect(resolveNamedPermissionProfile({ profiles: { a: { extends: 'b' }, b: { extends: 'a' } } }, 'a', options)).toBeNull()
    expect(resolveNamedPermissionProfile({}, 'missing', options)).toBeNull()
    expect(resolveNamedPermissionProfile({}, ':danger-full-access', options)).toEqual(dangerFullAccessPermissionProfile())
  })

  test('元数据保护判定：工作区内 .git/.agents/.codex/.aws 命中，普通文件不命中', () => {
    const join = process.platform === 'win32' ? '\\' : '/'
    expect(isProtectedMetadataPath(`${CWD}${join}.git${join}config`, CWD)).toBe(true)
    expect(isProtectedMetadataPath(`${CWD}${join}.agents${join}x`, CWD)).toBe(true)
    expect(isProtectedMetadataPath(`${CWD}${join}src${join}a.ts`, CWD)).toBe(false)
    expect(isProtectedMetadataPath('/other/.git/config', CWD)).toBe(false)
  })

  test('路径 key：反斜杠归一化 + subpath 参与 key', () => {
    const a: FileSystemSandboxEntry = { path: { kind: 'path', path: 'C:\\Work\\Repo\\' }, access: 'write' }
    const b: FileSystemSandboxEntry = { path: { kind: 'path', path: 'C:/Work/Repo' }, access: 'read' }
    expect(fileSystemPathKey(a.path)).toBe(fileSystemPathKey(b.path))
    expect(fileSystemPathKey({ kind: 'special', value: ':project-roots', subpath: '.git' }))
      .not.toBe(fileSystemPathKey({ kind: 'special', value: ':project-roots' }))
  })
})
