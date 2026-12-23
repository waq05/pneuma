/**
 * @module dsc/core/security/grants.spec
 */
import { resolve } from 'node:path'
import { describe, expect, test } from 'vitest'
import {
  PermissionGrantStore,
  additionalEnablesNetwork,
  readOnlyPathsFromAdditional,
  writableRootsFromAdditional,
} from './grants.js'

describe('PermissionGrantStore', () => {
  test('session 与 turn 合并，turn 结束清掉 turn 级', () => {
    const store = new PermissionGrantStore()
    store.add('s1', { fileSystem: { entries: [{ path: { kind: 'path', path: 'out' }, access: 'write' }] } }, 'session')
    store.add('s1', { network: { enabled: true } }, 'turn')
    const merged = store.mergedFor('s1')
    expect(merged.network).toEqual({ enabled: true })
    expect(writableRootsFromAdditional(merged, resolve('/w'))).toEqual([resolve('/w', 'out')])
    store.clearTurn('s1')
    expect(store.mergedFor('s1').network).toBeUndefined()
    expect(writableRootsFromAdditional(store.mergedFor('s1'), resolve('/w'))).toEqual([resolve('/w', 'out')])
    store.clearSession('s1')
    expect(store.countFor('s1')).toBe(0)
  })

  test('同路径合并取更严（deny 压 write），网络会开', () => {
    const store = new PermissionGrantStore()
    store.add('s1', { fileSystem: { entries: [{ path: { kind: 'path', path: '/a' }, access: 'write' }] } }, 'session')
    store.add('s1', { fileSystem: { entries: [{ path: { kind: 'path', path: '/a' }, access: 'deny' }] } }, 'session')
    const merged = store.mergedFor('s1')
    expect(merged.fileSystem?.entries[0]?.access).toBe('deny')
    expect(readOnlyPathsFromAdditional(merged, resolve('/w'))).toEqual([resolve('/w', '/a')])
    expect(writableRootsFromAdditional(merged, '/w')).toEqual([])
    expect(additionalEnablesNetwork({ network: { enabled: true } })).toBe(true)
  })

  test('beginTurn 让旧 turn 授权作废，不影响 session 级', () => {
    const store = new PermissionGrantStore()
    store.add('s1', { network: { enabled: true } }, 'turn')
    store.add('s1', { network: { enabled: true } }, 'session')
    store.beginTurn('s1', 'turn-2')
    expect(store.mergedFor('s1').network).toEqual({ enabled: true })
    store.clearSession('s1')
    expect(store.mergedFor('s1')).toEqual({})
  })

  test('subpath 精确收窄、special 工作区根可落地、逃逸 subpath 被拒绝', () => {
    const withSub = {
      fileSystem: {
        entries: [
          { path: { kind: 'path' as const, path: '/w', subpath: 'out' }, access: 'write' as const },
          { path: { kind: 'special' as const, value: ':workspace_roots', subpath: 'gen' }, access: 'write' as const },
          { path: { kind: 'path' as const, path: '/w', subpath: '../escape' }, access: 'write' as const },
        ],
      },
    }
    expect(writableRootsFromAdditional(withSub, resolve('/w'))).toEqual([
      resolve('/w', 'out'),
      resolve('/w', 'gen'),
    ])
    const denySpecial = {
      fileSystem: { entries: [{ path: { kind: 'special' as const, value: ':workspace_roots', subpath: '.git' }, access: 'deny' as const }] },
    }
    expect(readOnlyPathsFromAdditional(denySpecial, resolve('/w'))).toEqual([resolve('/w', '.git')])
  })
})
