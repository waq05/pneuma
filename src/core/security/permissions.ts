/**
 * 权限轴纯逻辑：内置档案、旧三旋钮投影、交集/增量权限、信任档默认值。
 *
 * 这一层不碰磁盘、不认识插件、不 import cordis；只做 canonical DTO 之间的纯变换，
 * 供 sandbox / approval / permission-presets 插件共用，也方便探针直接测。
 *
 * 口径对齐 codex：
 *   - `read-only` = 受限条目只有 `:root` 读（写一律不允许），网络默认受限；
 *   - `workspace-write` = `:root` 读 + `:project-roots` / `:tmpdir` / 额外根写 +
 *     项目元数据保护（`.git` / `.agents` / `.codex` / `.aws` 只读）+ 用户标出的只读子路径；
 *   - `danger-full-access` = `disabled`（不套外层沙箱）；
 *   - 增量权限只能加宽受限条目里的 `read -> write`，不能把 `deny` 洗白，也不能在黑名单外开网？
 *     网络 `enabled` 可以在托管档案里打开（是否允许由审批轴决定）。
 *
 * @module dsc/core/security/permissions
 */
import { isAbsolute, resolve } from 'node:path'
import {
  BUILT_IN_PERMISSION_PROFILE_DANGER_FULL_ACCESS,
  BUILT_IN_PERMISSION_PROFILE_READ_ONLY,
  BUILT_IN_PERMISSION_PROFILE_WORKSPACE,
  type AdditionalPermissionProfile,
  type FileSystemAccessMode,
  type FileSystemPath,
  type FileSystemPermissions,
  type FileSystemSandboxEntry,
  type FileSystemSpecialPathToken,
  type ManagedFileSystemPermissions,
  type NetworkSandboxPolicy,
  type PermissionProfile,
  type PermissionProfileConfig,
  type SecurityConfig,
  type TrustLevel,
} from '../../contract/security.js'
import type { SandboxMode } from '../../contract/mode.js'

/** 默认受保护的项目元数据子路径（对齐 codex workspace_write_template）。 */
export const DEFAULT_PROTECTED_PROJECT_SUBPATHS: readonly string[] = [
  '.git',
  '.agents',
  '.codex',
  '.aws',
]

/** 只读权限档：只读整个文件系统，网络受限。 */
export function readOnlyPermissionProfile(network: NetworkSandboxPolicy = 'restricted'): PermissionProfile {
  return {
    type: 'managed',
    fileSystem: {
      type: 'restricted',
      entries: [{ path: { kind: 'special', value: ':root' }, access: 'read' }],
    },
    network,
  }
}

/** 不设外层沙箱（等同旧 danger-full-access）。 */
export function dangerFullAccessPermissionProfile(): PermissionProfile {
  return { type: 'disabled' }
}

/** 工作区可写权限档的构造入参。 */
export interface WorkspaceWriteProfileOptions {
  /** 会话工作目录（相对只读子路径按它解析；输入应是规范化绝对路径）。 */
  cwd: string
  /** 附加可写根（绝对路径）。 */
  extraWritableRoots?: readonly string[]
  /** 工作区内的只读子路径（相对 cwd 或绝对路径）。 */
  readOnlySubpaths?: readonly string[]
  /** 私有临时目录（绝对路径）；缺省只声明 `:tmpdir`。 */
  privateTmpDir?: string
  /** 是否允许网络（旧配置 `networkAccess`）。 */
  networkAccess?: boolean
  /** 覆盖默认受保护元数据子路径（传空数组可关掉）。 */
  protectedSubpaths?: readonly string[]
}

/** 解析相对路径：绝对路径原样，相对路径按 cwd 解析。 */
function resolveRootPath(raw: string, cwd: string): string {
  return isAbsolute(raw) ? raw : resolve(cwd, raw)
}

/**
 * 工作区可写权限档。
 *
 * 条目顺序固定：读根 → 工作区写 → 临时目录写 → 额外根写 → 只读子路径 → 元数据只读；
 * 确定性顺序让快照/测试/诊断都能逐项比对。
 */
export function workspaceWritePermissionProfile(options: WorkspaceWriteProfileOptions): PermissionProfile {
  const entries: FileSystemSandboxEntry[] = [
    { path: { kind: 'special', value: ':root' }, access: 'read' },
    { path: { kind: 'special', value: ':project-roots' }, access: 'write' },
    { path: { kind: 'special', value: ':tmpdir' }, access: 'write' },
  ]
  if (options.privateTmpDir !== undefined && options.privateTmpDir.trim() !== '') {
    entries.push({ path: { kind: 'path', path: options.privateTmpDir }, access: 'write' })
  }
  for (const extra of options.extraWritableRoots ?? []) {
    const trimmed = extra.trim()
    if (trimmed === '') continue
    entries.push({ path: { kind: 'path', path: resolveRootPath(trimmed, options.cwd) }, access: 'write' })
  }
  for (const sub of options.readOnlySubpaths ?? []) {
    const trimmed = sub.trim()
    if (trimmed === '') continue
    entries.push({ path: { kind: 'path', path: resolveRootPath(trimmed, options.cwd) }, access: 'read' })
  }
  for (const sub of options.protectedSubpaths ?? DEFAULT_PROTECTED_PROJECT_SUBPATHS) {
    entries.push({
      path: { kind: 'special', value: ':project-roots', subpath: sub },
      access: 'read',
    })
  }
  return {
    type: 'managed',
    fileSystem: { type: 'restricted', entries },
    network: options.networkAccess === true ? 'enabled' : 'restricted',
  }
}

/** 旧 `SandboxMode` 投影到 canonical 权限档所需的上下文。 */
export interface LegacySandboxProjectionInput extends WorkspaceWriteProfileOptions {
  sandbox: SandboxMode
}

/** 旧沙箱档位 → canonical 权限档（兼容入口；新代码直接用 `PermissionProfile`）。 */
export function permissionProfileFromLegacySandbox(input: LegacySandboxProjectionInput): PermissionProfile {
  if (input.sandbox === 'danger-full-access') return dangerFullAccessPermissionProfile()
  if (input.sandbox === 'read-only') {
    return readOnlyPermissionProfile(input.networkAccess === true ? 'enabled' : 'restricted')
  }
  return workspaceWritePermissionProfile(input)
}

/** 权限档 → 旧沙箱档位兼容视图；外部托管档案没有等价旧档（返回 null）。 */
export function legacySandboxFromPermissionProfile(profile: PermissionProfile): SandboxMode | null {
  if (profile.type === 'disabled') return 'danger-full-access'
  if (profile.type === 'external') return null
  if (profile.fileSystem.type === 'unrestricted') return 'danger-full-access'
  const hasWrite = profile.fileSystem.entries.some((entry) => entry.access === 'write')
  return hasWrite ? 'workspace-write' : 'read-only'
}

/** 访问模式的严格程度：`deny` 最严，`read` 次之，`write` 最宽。 */
function accessRank(access: FileSystemAccessMode): number {
  if (access === 'deny') return 0
  if (access === 'read') return 1
  return 2
}

/** 取更严的访问模式（交集用）。 */
export function stricterAccess(left: FileSystemAccessMode, right: FileSystemAccessMode): FileSystemAccessMode {
  return accessRank(left) <= accessRank(right) ? left : right
}

/** 给路径生成稳定 key（用于同路径条目对账）。 */
export function fileSystemPathKey(path: FileSystemPath): string {
  if (path.kind === 'path') {
    const normalized = path.path.replace(/\\/g, '/').replace(/\/+$/, '')
    return `path:${normalized}${path.subpath === undefined ? '' : `#${path.subpath}`}`
  }
  return `special:${path.value}${path.subpath === undefined ? '' : `#${path.subpath}`}`
}

/**
 * 工作区元数据保护：同一路径的显式写规则若没被用户单独覆盖，只读保护应生效。
 * （P1 先把判定函数立住，接入 policy 在后续阶段做。）
 */
export function isProtectedMetadataPath(
  rawPath: string,
  cwd: string,
  protectedSubpaths: readonly string[] = DEFAULT_PROTECTED_PROJECT_SUBPATHS,
): boolean {
  const normalized = resolveRootPath(rawPath, cwd).replace(/\\/g, '/').replace(/\/+$/, '')
  const root = cwd.replace(/\\/g, '/').replace(/\/+$/, '')
  if (!normalized.toLowerCase().startsWith(`${root.toLowerCase()}/`)) return false
  const rel = normalized.slice(root.length + 1)
  return protectedSubpaths.some((sub) => {
    const clean = sub.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    return rel === clean || rel.startsWith(`${clean}/`)
  })
}

/** 把受限条目表按路径 key 合并：同路径取更严，`deny` 永远保留。 */
function mergeRestrictedEntries(
  entries: readonly FileSystemSandboxEntry[],
  incoming: readonly FileSystemSandboxEntry[],
): FileSystemSandboxEntry[] {
  const map = new Map<string, FileSystemSandboxEntry>()
  for (const entry of entries) map.set(fileSystemPathKey(entry.path), { ...entry })
  for (const entry of incoming) {
    const key = fileSystemPathKey(entry.path)
    const existing = map.get(key)
    if (existing === undefined) {
      map.set(key, { ...entry })
      continue
    }
    // 交集/叠加下同路径取更严：显式 deny 不被后来的 write 洗白
    const access = stricterAccess(existing.access, entry.access)
    map.set(key, { ...existing, access })
  }
  return [...map.values()]
}

/**
 * 两个权限档求交集（受管配置/只读模式叠加用）。
 *
 * 规则：
 *   - `disabled` 是恒等元（不设沙箱 ∩ 有沙箱 = 有沙箱）；
 *   - 任一 `external` 返回 external（外部隔离由调用方负责，不擅自降级）；
 *   - 两端 `managed`：文件系统同为 unrestricted 才 unrestricted；否则受限条目按路径
 *     取更严，未在另一侧出现的非 deny 条目丢弃（另一侧没授予的不能凭空出现）；
 *   - 网络：任一侧 restricted 即 restricted。
 */
export function intersectPermissionProfiles(left: PermissionProfile, right: PermissionProfile): PermissionProfile {
  if (left.type === 'disabled') return right
  if (right.type === 'disabled') return left
  const network: NetworkSandboxPolicy =
    (left.type === 'managed' ? left.network : left.type === 'external' ? left.network : 'restricted') === 'enabled' &&
    (right.type === 'managed' ? right.network : right.type === 'external' ? right.network : 'restricted') === 'enabled'
      ? 'enabled'
      : 'restricted'
  if (left.type === 'external' || right.type === 'external') return { type: 'external', network }
  const leftFs = left.fileSystem
  const rightFs = right.fileSystem
  if (leftFs.type === 'unrestricted' && rightFs.type === 'unrestricted') {
    return { type: 'managed', fileSystem: { type: 'unrestricted' }, network }
  }
  if (leftFs.type === 'unrestricted') {
    return { type: 'managed', fileSystem: cloneFileSystem(rightFs), network }
  }
  if (rightFs.type === 'unrestricted') {
    return { type: 'managed', fileSystem: cloneFileSystem(leftFs), network }
  }
  const leftMap = new Map(leftFs.entries.map((entry) => [fileSystemPathKey(entry.path), entry]))
  const rightMap = new Map(rightFs.entries.map((entry) => [fileSystemPathKey(entry.path), entry]))
  const merged: FileSystemSandboxEntry[] = []
  for (const [key, leftEntry] of leftMap) {
    const rightEntry = rightMap.get(key)
    if (rightEntry === undefined) {
      if (leftEntry.access === 'deny') merged.push({ ...leftEntry })
      continue
    }
    merged.push({ ...leftEntry, access: stricterAccess(leftEntry.access, rightEntry.access) })
  }
  for (const [key, rightEntry] of rightMap) {
    if (!leftMap.has(key) && rightEntry.access === 'deny') merged.push({ ...rightEntry })
  }
  return {
    type: 'managed',
    fileSystem: { type: 'restricted', entries: merged },
    network,
  }
}

/** codex 同义：与只读权限求交（文件系统全部降为 read，deny 保留，网络强制 restricted）。 */
export function intersectPermissionProfileWithReadOnly(profile: PermissionProfile): PermissionProfile | null {
  if (profile.type === 'external') return null
  if (profile.type === 'disabled') return readOnlyPermissionProfile()
  if (profile.fileSystem.type === 'unrestricted') return readOnlyPermissionProfile()
  return {
    type: 'managed',
    fileSystem: {
      type: 'restricted',
      entries: profile.fileSystem.entries.map((entry) => ({
        ...entry,
        access: entry.access === 'deny' ? 'deny' : 'read',
      })),
      ...(profile.fileSystem.globScanMaxDepth === undefined ? {} : { globScanMaxDepth: profile.fileSystem.globScanMaxDepth }),
    },
    network: 'restricted',
  }
}

function cloneFileSystem(fileSystem: ManagedFileSystemPermissions): ManagedFileSystemPermissions {
  if (fileSystem.type === 'unrestricted') return { type: 'unrestricted' }
  return {
    type: 'restricted',
    entries: fileSystem.entries.map((entry) => ({ path: { ...entry.path }, access: entry.access })),
    ...(fileSystem.globScanMaxDepth === undefined ? {} : { globScanMaxDepth: fileSystem.globScanMaxDepth }),
  }
}

/** 增量权限叠加：只加宽不收紧，`deny` 条目永不被洗白，外部档案保持外部。 */
export function applyAdditionalPermissions(
  base: PermissionProfile,
  additional: AdditionalPermissionProfile,
): PermissionProfile {
  if (base.type === 'external') return base
  if (base.type === 'disabled') {
    // 已经无沙箱可放宽；保留 disabled（审批轴仍会记录这次请求）
    return base
  }
  let fileSystem = cloneFileSystem(base.fileSystem)
  const incoming = additional.fileSystem?.entries ?? []
  if (incoming.length > 0) {
    if (fileSystem.type === 'unrestricted') {
      // 已经无限制，保持
    } else {
      const map = new Map(fileSystem.entries.map((entry) => [fileSystemPathKey(entry.path), { ...entry }]))
      for (const raw of incoming) {
        const key = fileSystemPathKey(raw.path)
        const existing = map.get(key)
        if (existing === undefined) {
          map.set(key, { path: { ...raw.path }, access: raw.access, ...(raw.missingPathBehavior === undefined ? {} : { missingPathBehavior: raw.missingPathBehavior }) })
          continue
        }
        if (existing.access === 'deny') continue
        if (raw.access === 'deny') {
          existing.access = 'deny'
          continue
        }
        // 只允许把 read 加宽成 write；原始 write 不会因额外 read 降级
        if (raw.access === 'write') existing.access = 'write'
      }
      fileSystem = {
        type: 'restricted',
        entries: [...map.values()],
        ...(additional.fileSystem?.globScanMaxDepth !== undefined
          ? { globScanMaxDepth: additional.fileSystem.globScanMaxDepth }
          : fileSystem.globScanMaxDepth === undefined ? {} : { globScanMaxDepth: fileSystem.globScanMaxDepth }),
      }
    }
  }
  const network: NetworkSandboxPolicy = additional.network?.enabled === true ? 'enabled' : base.network
  return { type: 'managed', fileSystem, network }
}

/** 把增量权限里的 `network.enabled` 投影成沙箱策略（缺省按原值）。 */
export function networkPolicyFromEnabled(enabled: boolean | undefined, fallback: NetworkSandboxPolicy): NetworkSandboxPolicy {
  return enabled === true ? 'enabled' : fallback
}

/** 解析一个配置里的具名权限档案（支持 `extends` 链、循环检测）。 */
export function resolveNamedPermissionProfile(
  config: SecurityConfig,
  profileId: string,
  options: WorkspaceWriteProfileOptions,
): PermissionProfile | null {
  if (profileId === BUILT_IN_PERMISSION_PROFILE_READ_ONLY) return readOnlyPermissionProfile()
  if (profileId === BUILT_IN_PERMISSION_PROFILE_WORKSPACE) {
    return workspaceWritePermissionProfile({ ...options, networkAccess: options.networkAccess === true })
  }
  if (profileId === BUILT_IN_PERMISSION_PROFILE_DANGER_FULL_ACCESS) return dangerFullAccessPermissionProfile()

  const chain: PermissionProfileConfig[] = []
  const seen = new Set<string>()
  let current: string | undefined = profileId
  while (current !== undefined) {
    if (seen.has(current)) return null
    seen.add(current)
    if (current === BUILT_IN_PERMISSION_PROFILE_READ_ONLY) {
      chain.unshift({ enforcement: 'managed', fileSystem: baseEntriesToPermissions(readOnlyPermissionProfile()) })
      break
    }
    if (current === BUILT_IN_PERMISSION_PROFILE_WORKSPACE) {
      const base = workspaceWritePermissionProfile(options)
      chain.unshift({
        enforcement: 'managed',
        fileSystem: base.type === 'managed' && base.fileSystem.type === 'restricted'
          ? { entries: base.fileSystem.entries }
          : { entries: [] },
        network: { enabled: base.type === 'managed' && base.network === 'enabled' },
      })
      break
    }
    if (current === BUILT_IN_PERMISSION_PROFILE_DANGER_FULL_ACCESS) {
      chain.unshift({ enforcement: 'disabled' })
      break
    }
    const def: PermissionProfileConfig | undefined = config.profiles?.[current]
    if (def === undefined) return null
    chain.unshift(def)
    current = def.extends
  }

  let profile: PermissionProfile = readOnlyPermissionProfile('restricted')
  for (const def of chain) {
    if (def.enforcement === 'disabled') {
      profile = dangerFullAccessPermissionProfile()
      continue
    }
    if (def.enforcement === 'external') {
      profile = { type: 'external', network: def.network?.enabled === true ? 'enabled' : 'restricted' }
      continue
    }
    if (def.enforcement === 'managed') {
      const base = profile.type === 'managed' ? profile : readOnlyPermissionProfile()
      const fsBase = base.type === 'managed' && base.fileSystem.type === 'restricted'
        ? base.fileSystem.entries
        : []
      const entries = def.fileSystem === undefined
        ? cloneEntries(fsBase)
        : mergeRestrictedEntries(fsBase, def.fileSystem.entries)
      const network = def.network === undefined
        ? (base.type === 'managed' ? base.network : 'restricted')
        : def.network.enabled === true ? 'enabled' : 'restricted'
      profile = { type: 'managed', fileSystem: { type: 'restricted', entries }, network }
      continue
    }
    // 无 enforcement 字段的档案按增量描述：沿用父档案形状，补条目/网络
    if (profile.type === 'managed') {
      const fs = profile.fileSystem.type === 'restricted'
        ? { type: 'restricted' as const, entries: mergeRestrictedEntries(profile.fileSystem.entries, def.fileSystem?.entries ?? []) }
        : def.fileSystem === undefined ? { type: 'unrestricted' as const } : { type: 'restricted' as const, entries: cloneEntries(def.fileSystem.entries) }
      const network = def.network === undefined ? profile.network : def.network.enabled === true ? 'enabled' : 'restricted'
      profile = { type: 'managed', fileSystem: fs, network }
    }
  }
  return profile
}

function cloneEntries(entries: readonly FileSystemSandboxEntry[]): FileSystemSandboxEntry[] {
  return entries.map((entry) => ({ path: { ...entry.path }, access: entry.access }))
}

function baseEntriesToPermissions(profile: PermissionProfile): FileSystemPermissions {
  if (profile.type === 'managed' && profile.fileSystem.type === 'restricted') {
    return { entries: cloneEntries(profile.fileSystem.entries) }
  }
  return { entries: [] }
}

/** 权限档案的「读写摘要」：界面/诊断用一句人话（不是判定依据）。 */
export function describePermissionProfile(profile: PermissionProfile): string {
  if (profile.type === 'disabled') return '不设外层沙箱（完全访问）'
  if (profile.type === 'external') return `文件系统隔离由外部调用方负责（网络：${profile.network === 'enabled' ? '开' : '关'}）`
  const fs = profile.fileSystem.type === 'unrestricted' ? '文件系统不受限' : `受限条目 ${String(profile.fileSystem.entries.length)} 条`
  return `${fs}，网络：${profile.network === 'enabled' ? '开' : '关'}`
}

/**
 * 信任档 → 默认权限档（codex 的 default profile 选择口径）。
 *
 * 受信项目：托管沙箱可用（非 Windows 或 Windows 沙箱已启用）→ 工作区可写；否则只读。
 * 不受信项目：一律只读。
 */
export function defaultPermissionProfileForTrust(
  trust: TrustLevel,
  options: WorkspaceWriteProfileOptions & { platform?: NodeJS.Platform; windowsSandboxEnabled?: boolean },
): PermissionProfile {
  if (trust === 'untrusted') return readOnlyPermissionProfile()
  if ((options.platform ?? process.platform) === 'win32' && options.windowsSandboxEnabled === false) {
    return readOnlyPermissionProfile()
  }
  return workspaceWritePermissionProfile(options)
}

export type { FileSystemSpecialPathToken }
