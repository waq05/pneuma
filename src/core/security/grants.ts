/**
 * 增量权限授权仓库（P3）：`request_permissions` / `with_additional_permissions` 的
 * turn / session 两级授权。
 *
 * 只做合并与查询，不碰磁盘、不认识会话日志：授权由 approval 插件在人工点头后写入，
 * sandbox 插件在每次判定前读取。同一路径的条目按「更严优先」合并（deny > write > read），
 * 网络只要有一条 enabled 就打开。
 *
 * @module dsc/core/security/grants
 */
import { resolve, sep } from 'node:path'
import type {
  AdditionalPermissionProfile,
  FileSystemAccessMode,
  FileSystemSandboxEntry,
} from '../../contract/security.js'
import { fileSystemPathKey } from './permissions.js'

interface StoredGrant {
  permissions: AdditionalPermissionProfile
  scope: 'turn' | 'session'
}

function accessRank(access: FileSystemAccessMode): number {
  if (access === 'deny') return 0
  if (access === 'read') return 1
  return 2
}

function stricter(left: FileSystemAccessMode, right: FileSystemAccessMode): FileSystemAccessMode {
  return accessRank(left) <= accessRank(right) ? left : right
}

function mergeGrants(grants: readonly StoredGrant[]): AdditionalPermissionProfile {
  const entries = new Map<string, FileSystemSandboxEntry>()
  let networkEnabled = false
  let networkDeclared = false
  for (const grant of grants) {
    if (grant.permissions.network !== undefined) {
      networkDeclared = true
      if (grant.permissions.network.enabled === true) networkEnabled = true
    }
    for (const entry of grant.permissions.fileSystem?.entries ?? []) {
      const key = fileSystemPathKey(entry.path)
      const existing = entries.get(key)
      if (existing === undefined) {
        entries.set(key, { ...entry, path: { ...entry.path } })
        continue
      }
      entries.set(key, { ...existing, access: stricter(existing.access, entry.access) })
    }
  }
  return {
    ...(networkDeclared ? { network: { enabled: networkEnabled } } : {}),
    ...(entries.size > 0 ? { fileSystem: { entries: [...entries.values()] } } : {}),
  }
}

/**
 * turn/session 授权仓库。键是会话 id（`ApprovalRequest.sessionId` 口径）；
 * 另带一个 `turnId` 可选键：调用方在 turn 开始时换一个 id，旧 turn 的授权自然失效。
 */
export class PermissionGrantStore {
  private readonly sessionGrants = new Map<string, StoredGrant[]>()
  private readonly turnGrants = new Map<string, StoredGrant[]>()
  private readonly turnIds = new Map<string, string>()

  /** 记一次授权；scope=turn 时记在当前 turn 槽里，scope=session 记在会话槽里。 */
  add(sessionId: string, permissions: AdditionalPermissionProfile, scope: 'turn' | 'session'): void {
    const grant: StoredGrant = { permissions, scope }
    if (scope === 'session') {
      const list = this.sessionGrants.get(sessionId) ?? []
      list.push(grant)
      this.sessionGrants.set(sessionId, list)
      return
    }
    const key = `${sessionId}#${this.turnIds.get(sessionId) ?? 'current'}`
    const list = this.turnGrants.get(key) ?? []
    list.push(grant)
    this.turnGrants.set(key, list)
  }

  /** 当前生效的合并增量权限（session + 当前 turn）。 */
  mergedFor(sessionId: string): AdditionalPermissionProfile {
    const key = `${sessionId}#${this.turnIds.get(sessionId) ?? 'current'}`
    return mergeGrants([...(this.sessionGrants.get(sessionId) ?? []), ...(this.turnGrants.get(key) ?? [])])
  }

  /** turn 结束：清掉该会话当前 turn 的授权。 */
  clearTurn(sessionId: string): void {
    const key = `${sessionId}#${this.turnIds.get(sessionId) ?? 'current'}`
    this.turnGrants.delete(key)
  }

  /** 新 turn 开始：换 turn 槽，旧 turn 的授权作废。 */
  beginTurn(sessionId: string, turnId: string): void {
    this.turnIds.set(sessionId, turnId)
  }

  /** 会话结束/归档：清掉该会话全部授权。 */
  clearSession(sessionId: string): void {
    this.sessionGrants.delete(sessionId)
    const prefix = `${sessionId}#`
    for (const key of [...this.turnGrants.keys()]) {
      if (key.startsWith(prefix)) this.turnGrants.delete(key)
    }
    this.turnIds.delete(sessionId)
  }

  /** 进程退出/插件卸载：清掉全部会话授权。 */
  clearAll(): void {
    this.sessionGrants.clear()
    this.turnGrants.clear()
    this.turnIds.clear()
  }

  /** 诊断用：当前会话有多少条生效授权。 */
  countFor(sessionId: string): number {
    const key = `${sessionId}#${this.turnIds.get(sessionId) ?? 'current'}`
    return (this.sessionGrants.get(sessionId)?.length ?? 0) + (this.turnGrants.get(key)?.length ?? 0)
  }
}

function entryAbsPath(
  path: FileSystemSandboxEntry['path'],
  cwd: string,
): string | null {
  let base: string
  if (path.kind === 'path') {
    const raw = path.path
    if (raw.trim() === '') return null
    base = resolve(cwd, raw)
  } else if (path.value === ':workspace_roots' || path.value === ':project-roots') {
    base = resolve(cwd)
  } else {
    return null
  }
  if (path.subpath === undefined || path.subpath.trim() === '') return base
  const sub = path.subpath.replace(/\\/g, '/')
  if (sub.startsWith('/') || /^[a-z]:\//i.test(sub) || sub.split('/').includes('..')) return null
  const joined = resolve(base, path.subpath)
  const prefix = base.endsWith(sep) ? base : `${base}${sep}`
  return joined === base || joined.startsWith(prefix) ? joined : null
}

/** 从合并后的增量权限里取出附加可写根（只认 `access: 'write'` 的具体路径/工作区根条目）。 */
export function writableRootsFromAdditional(
  permissions: AdditionalPermissionProfile,
  cwd: string,
): string[] {
  const roots: string[] = []
  for (const entry of permissions.fileSystem?.entries ?? []) {
    if (entry.access !== 'write') continue
    const abs = entryAbsPath(entry.path, cwd)
    if (abs !== null) roots.push(abs)
  }
  return [...new Set(roots)]
}

/** 从合并后的增量权限里取出只读/禁止路径（仅 `deny`；`read` 不反向收紧已有写权限）。 */
export function readOnlyPathsFromAdditional(
  permissions: AdditionalPermissionProfile,
  cwd: string,
): string[] {
  const roots: string[] = []
  for (const entry of permissions.fileSystem?.entries ?? []) {
    if (entry.access !== 'deny') continue
    const abs = entryAbsPath(entry.path, cwd)
    if (abs !== null) roots.push(abs)
  }
  return [...new Set(roots)]
}

/** 合并后的增量权限是否要求打开网络。 */
export function additionalEnablesNetwork(permissions: AdditionalPermissionProfile): boolean {
  return permissions.network?.enabled === true
}
