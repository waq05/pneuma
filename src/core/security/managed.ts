/**
 * 受管安全要求（P4）：企业/受管配置下发的不可放宽约束。
 *
 * 文件位置：`$DSC_HOME/managed-security.json`（或环境变量 `DSC_MANAGED_SECURITY_FILE` 指定），
 * 形态：`{ version?: 1, config?: SecurityConfig, requirements?: ManagedSecurityRequirements }`。
 * 文件没有写坏时按 requirements 做合规检查；**文件存在但解析失败 = fail-closed**
 * （调用方拿 `problems` 当违规理由，拒绝非只读操作/放宽设置）。
 *
 * @module dsc/core/security/managed
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { ApprovalPolicy, ApprovalReviewer, SandboxMode } from '../../contract/mode.js'
import type {
  AskForApproval,
  ManagedSecurityRequirements,
  NetworkSandboxPolicy,
  PermissionProfile,
  SecurityConfig,
} from '../../contract/security.js'
import { canonicalApprovalFromLegacy } from './approval.js'
import {
  BUILT_IN_PERMISSION_PROFILE_DANGER_FULL_ACCESS,
  BUILT_IN_PERMISSION_PROFILE_READ_ONLY,
  BUILT_IN_PERMISSION_PROFILE_WORKSPACE,
} from '../../contract/security.js'

/** 受管配置文件名。 */
export const MANAGED_SECURITY_FILENAME = 'managed-security.json'

export interface ManagedSecurityState {
  /** 文件是否存在于配置路径（不存在是正常状态，不算错误）。 */
  present: boolean
  file: string
  config: SecurityConfig
  requirements: ManagedSecurityRequirements
  /** 解析/校验发现的问题；非空且 present = fail-closed。 */
  problems: string[]
}

interface CacheEntry {
  mtimeMs: number
  size: number
  state: ManagedSecurityState
}

let cached: { file: string; entry: CacheEntry } | null = null

/** 自检用：清掉受管配置缓存（文件改完立刻重读）。 */
export function clearManagedSecurityCache(): void {
  cached = null
}

/** 找受管配置文件：环境变量优先。 */
export function managedSecurityFile(options: { dscHome: string; env?: NodeJS.ProcessEnv }): string {
  const env = options.env ?? process.env
  const override = env['DSC_MANAGED_SECURITY_FILE']?.trim()
  if (override !== undefined && override !== '') return override
  return join(options.dscHome, MANAGED_SECURITY_FILENAME)
}

function emptyState(file: string, present: boolean, problems: string[] = []): ManagedSecurityState {
  return { present, file, config: {}, requirements: {}, problems }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** 只保留认识且类型正确的字段；未知字段记一条 problem（不让拼错的约束静默失效）。 */
function parseRequirements(raw: unknown, problems: string[]): ManagedSecurityRequirements {
  if (raw === undefined) return {}
  if (!isRecord(raw)) {
    problems.push('requirements 必须是对象')
    return {}
  }
  const known = new Set([
    'allowedPermissionProfiles',
    'requireManagedSandbox',
    'requireNetworkRestricted',
    'deniedApprovalPolicies',
    'allowedDomains',
    'deniedDomains',
    'allowedApprovalReviewers',
  ])
  for (const key of Object.keys(raw)) {
    if (!known.has(key)) problems.push(`requirements 有未知字段「${key}」，已忽略`)
  }
  const out: ManagedSecurityRequirements = {}
  const stringList = (key: string): string[] | undefined => {
    const value = raw[key]
    if (value === undefined) return undefined
    if (!Array.isArray(value)) {
      problems.push(`requirements.${key} 必须是字符串数组`)
      return undefined
    }
    const items: string[] = []
    for (const item of value) {
      if (typeof item !== 'string') {
        problems.push(`requirements.${key} 必须是字符串数组`)
        return undefined
      }
      const trimmed = item.trim()
      if (trimmed === '') {
        problems.push(`requirements.${key} 不能包含空字符串`)
        continue
      }
      items.push(trimmed)
    }
    return items
  }
  const allowedProfiles = stringList('allowedPermissionProfiles')
  if (allowedProfiles !== undefined) out.allowedPermissionProfiles = allowedProfiles
  const allowedDomains = stringList('allowedDomains')
  if (allowedDomains !== undefined) out.allowedDomains = allowedDomains
  const deniedDomains = stringList('deniedDomains')
  if (deniedDomains !== undefined) out.deniedDomains = deniedDomains
  const allowedReviewers = stringList('allowedApprovalReviewers')
  if (allowedReviewers !== undefined) {
    const valid = allowedReviewers.filter((item): item is ApprovalReviewer => item === 'user' || item === 'auto-review')
    if (valid.length !== allowedReviewers.length) problems.push('requirements.allowedApprovalReviewers 只能包含 user / auto-review')
    out.allowedApprovalReviewers = valid
  }
  if (raw['requireManagedSandbox'] !== undefined) {
    if (typeof raw['requireManagedSandbox'] === 'boolean') out.requireManagedSandbox = raw['requireManagedSandbox']
    else problems.push('requirements.requireManagedSandbox 必须是布尔值')
  }
  if (raw['requireNetworkRestricted'] !== undefined) {
    if (typeof raw['requireNetworkRestricted'] === 'boolean') out.requireNetworkRestricted = raw['requireNetworkRestricted']
    else problems.push('requirements.requireNetworkRestricted 必须是布尔值')
  }
  if (raw['deniedApprovalPolicies'] !== undefined) {
    const value = raw['deniedApprovalPolicies']
    const validValues = new Set(['untrusted', 'on-request', 'granular', 'never'])
    if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || !validValues.has(item))) {
      problems.push('requirements.deniedApprovalPolicies 只能包含 untrusted / on-request / granular / never')
    } else {
      out.deniedApprovalPolicies = [...value] as AskForApproval[]
    }
  }
  return out
}

/** 逐 profile 校验权限档案形状；坏档案记 problems 并丢弃，运行期 resolve 返回 null 走 fail-closed。 */
export function parseProfilesValue(
  raw: unknown,
  problems: string[],
): SecurityConfig['profiles'] | undefined {
  if (raw === undefined) return undefined
  if (!isRecord(raw)) {
    problems.push('profiles 必须是对象')
    return undefined
  }
  const out: Record<string, NonNullable<SecurityConfig['profiles']>[string]> = {}
  for (const [id, def] of Object.entries(raw)) {
    if (!isRecord(def)) {
      problems.push(`profiles.${id} 必须是对象`)
      continue
    }
    let bad = false
    const entry: NonNullable<SecurityConfig['profiles']>[string] = {}
    if (def['extends'] !== undefined) {
      if (typeof def['extends'] === 'string' && def['extends'].trim() !== '') entry.extends = def['extends']
      else {
        problems.push(`profiles.${id}.extends 必须是非空字符串`)
        bad = true
      }
    }
    if (def['enforcement'] !== undefined) {
      if (def['enforcement'] === 'managed' || def['enforcement'] === 'disabled' || def['enforcement'] === 'external') {
        entry.enforcement = def['enforcement']
      } else {
        problems.push(`profiles.${id}.enforcement 只能是 managed / disabled / external`)
        bad = true
      }
    }
    if (def['network'] !== undefined) {
      const network = def['network']
      if (!isRecord(network) || (network['enabled'] !== undefined && typeof network['enabled'] !== 'boolean')) {
        problems.push(`profiles.${id}.network 必须是 { enabled?: boolean }`)
        bad = true
      } else {
        entry.network = network['enabled'] === undefined ? {} : { enabled: network['enabled'] }
      }
    }
    if (def['fileSystem'] !== undefined) {
      const fileSystem = def['fileSystem']
      if (!isRecord(fileSystem) || !Array.isArray(fileSystem['entries'])) {
        problems.push(`profiles.${id}.fileSystem 必须是 { entries: [...] }`)
        bad = true
      } else {
        const entries: unknown[] = []
        for (const item of fileSystem['entries']) {
          if (!isRecord(item) || (item['access'] !== 'read' && item['access'] !== 'write' && item['access'] !== 'deny')) {
            problems.push(`profiles.${id}.fileSystem.entries 含非法访问模式`)
            bad = true
            break
          }
          const path = item['path']
          if (!isRecord(path)) {
            problems.push(`profiles.${id}.fileSystem.entries 缺少 path 对象`)
            bad = true
            break
          }
          if (path['kind'] === 'path' && typeof path['path'] === 'string' && path['path'].trim() !== '') {
            // ok
          } else if (path['kind'] === 'special' && typeof path['value'] === 'string' && path['value'] !== '') {
            // ok
          } else {
            problems.push(`profiles.${id}.fileSystem.entries.path 形状不合法`)
            bad = true
            break
          }
          if (path['subpath'] !== undefined && typeof path['subpath'] !== 'string') {
            problems.push(`profiles.${id}.fileSystem.entries.path.subpath 必须是字符串`)
            bad = true
            break
          }
          // entries 形状已逐项校验，原样保留（类型断言在类型层收敛）
          entries.push(item)
        }
        if (!bad) {
          entry.fileSystem = { entries: entries as never }
        }
      }
    }
    if (!bad) out[id] = entry
  }
  return out
}

/** 严格校验 guardian 配置块（受管/用户 security.json 共用）；非法字段记 problems 并丢弃。 */
export function parseGuardianConfigValue(
  raw: unknown,
  problems: string[],
): NonNullable<SecurityConfig['guardian']> | undefined {
  if (raw === undefined) return undefined
  if (!isRecord(raw)) {
    problems.push('config.guardian 必须是对象')
    return undefined
  }
  const out: NonNullable<SecurityConfig['guardian']> = {}
  if (raw['mode'] !== undefined) {
    if (raw['mode'] === 'enforce' || raw['mode'] === 'shadow' || raw['mode'] === 'off') out.mode = raw['mode']
    else problems.push('guardian.mode 只能是 enforce / shadow / off')
  }
  for (const key of ['timeoutMs', 'maxTokens', 'maxTokensBudget', 'maxReviewsPerTurn', 'maxInputChars'] as const) {
    const value = raw[key]
    if (value === undefined) continue
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      problems.push(`guardian.${key} 必须是非负数字`)
      continue
    }
    out[key] = value
  }
  if (raw['independentContext'] !== undefined) {
    if (typeof raw['independentContext'] === 'boolean') out.independentContext = raw['independentContext']
    else problems.push('guardian.independentContext 必须是布尔值')
  }
  if (raw['model'] !== undefined) {
    if (typeof raw['model'] === 'string' && raw['model'].trim() !== '') out.model = raw['model'].trim()
    else problems.push('guardian.model 必须是非空字符串')
  }
  if (raw['allowedModels'] !== undefined) {
    const value = raw['allowedModels']
    if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || item.trim() === '')) {
      problems.push('guardian.allowedModels 必须是非空字符串数组')
    } else {
      out.allowedModels = value.map((item) => item.trim())
    }
  }
  if (raw['templates'] !== undefined) {
    if (!isRecord(raw['templates'])) {
      problems.push('guardian.templates 必须是对象')
    } else {
      const templates: Record<string, string> = {}
      for (const [key, value] of Object.entries(raw['templates'])) {
        if (typeof value === 'string' && value.trim() !== '') templates[key] = value
        else problems.push(`guardian.templates.${key} 必须是非空字符串`)
      }
      out.templates = templates
    }
  }
  return out
}

function parseSecurityConfig(raw: unknown, problems: string[]): SecurityConfig {
  if (raw === undefined) return {}
  if (!isRecord(raw)) {
    problems.push('config 必须是对象')
    return {}
  }
  const config: SecurityConfig = {}
  if (raw['trustLevel'] !== undefined) {
    if (raw['trustLevel'] === 'trusted' || raw['trustLevel'] === 'untrusted') config.trustLevel = raw['trustLevel']
    else problems.push('config.trustLevel 只能是 trusted / untrusted')
  }
  if (raw['defaultPermissions'] !== undefined) {
    if (typeof raw['defaultPermissions'] === 'string') config.defaultPermissions = raw['defaultPermissions']
    else problems.push('config.defaultPermissions 必须是字符串')
  }
  if (raw['profiles'] !== undefined) {
    const profiles = parseProfilesValue(raw['profiles'], problems)
    if (profiles !== undefined) config.profiles = profiles
  }
  if (raw['approvalPolicy'] !== undefined) {
    const value = raw['approvalPolicy']
    if (value === 'untrusted' || value === 'on-request' || value === 'granular' || value === 'never') {
      config.approvalPolicy = value
    } else problems.push('config.approvalPolicy 只能是 untrusted / on-request / granular / never')
  }
  if (raw['approvalReviewer'] !== undefined) {
    if (raw['approvalReviewer'] === 'user' || raw['approvalReviewer'] === 'auto-review') {
      config.approvalReviewer = raw['approvalReviewer']
    } else problems.push('config.approvalReviewer 只能是 user / auto-review')
  }
  if (raw['granular'] !== undefined) {
    if (isRecord(raw['granular'])) config.granular = raw['granular'] as SecurityConfig['granular']
    else problems.push('config.granular 必须是对象')
  }
  if (raw['guardian'] !== undefined) {
    const guardian = parseGuardianConfigValue(raw['guardian'], problems)
    if (guardian !== undefined) config.guardian = guardian
  }
  return config
}

/** 解析受管配置文本（纯函数，测试用）。 */
export function parseManagedSecurity(raw: unknown, file = MANAGED_SECURITY_FILENAME): ManagedSecurityState {
  if (!isRecord(raw)) return emptyState(file, true, ['受管安全配置必须是 JSON 对象'])
  const problems: string[] = []
  // 允许直接写 requirements/config 顶层，也允许省略包装直接写 requirements 字段。
  const requirementKeys = [
    'allowedPermissionProfiles',
    'requireManagedSandbox',
    'requireNetworkRestricted',
    'deniedApprovalPolicies',
    'allowedDomains',
    'deniedDomains',
    'allowedApprovalReviewers',
  ]
  const nestedConfig = raw['config']
  const nestedRequirements = raw['requirements']
  const topDirectKeys = requirementKeys.filter((key) => raw[key] !== undefined)
  let directRequirements: unknown
  if (nestedRequirements !== undefined) {
    if (topDirectKeys.length > 0) {
      problems.push(`requirements 同时写在 requirements 对象与顶层（${topDirectKeys.join('、')}），配置无效`)
    }
    directRequirements = nestedRequirements
  } else if (topDirectKeys.length > 0) {
    const filtered: Record<string, unknown> = { ...raw }
    delete filtered['version']
    delete filtered['config']
    delete filtered['requirements']
    directRequirements = filtered
  }
  const config = parseSecurityConfig(nestedConfig, problems)
  const requirements = parseRequirements(directRequirements, problems)
  if (raw['version'] !== undefined && raw['version'] !== 1) problems.push(`未知 version=${String(raw['version'])}，只认识 version=1`)
  return { present: true, file, config, requirements, problems }
}

/** 读取并缓存受管配置（按 mtime/size 失效；坏 JSON 也缓存但带 problems）。 */
export function loadManagedSecurity(options: { dscHome: string; env?: NodeJS.ProcessEnv }): ManagedSecurityState {
  const file = managedSecurityFile(options)
  if (!existsSync(file)) {
    cached = null
    return emptyState(file, false)
  }
  let mtimeMs = 0
  let size = 0
  try {
    const info = statSync(file)
    mtimeMs = info.mtimeMs
    size = info.size
  } catch (error) {
    return emptyState(file, true, [`受管安全配置无法 stat：${error instanceof Error ? error.message : String(error)}`])
  }
  if (cached !== null && cached.file === file && cached.entry.mtimeMs === mtimeMs && cached.entry.size === size) {
    return cached.entry.state
  }
  let state: ManagedSecurityState
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown
    state = parseManagedSecurity(parsed, file)
  } catch (error) {
    state = emptyState(file, true, [`受管安全配置不是合法 JSON：${error instanceof Error ? error.message : String(error)}`])
  }
  cached = { file, entry: { mtimeMs, size, state } }
  return state
}

/** 旧沙箱档 → canonical 内置权限档案 id（用于 allowedPermissionProfiles 校验）。 */
export function builtinProfileIdForSandbox(mode: SandboxMode): string {
  if (mode === 'read-only') return BUILT_IN_PERMISSION_PROFILE_READ_ONLY
  if (mode === 'danger-full-access') return BUILT_IN_PERMISSION_PROFILE_DANGER_FULL_ACCESS
  return BUILT_IN_PERMISSION_PROFILE_WORKSPACE
}

export interface ManagedComplianceInput {
  /** 当前生效的 sandbox 档（旧轴兼容）。 */
  sandboxMode?: SandboxMode
  /** 当前生效的 canonical 权限档案。 */
  profile?: PermissionProfile
  /** 具名权限档案 id（配置里选的那种）。 */
  profileId?: string
  /** 旧审批策略（与 reviewer 一起）。 */
  policy?: ApprovalPolicy
  reviewer?: ApprovalReviewer
  /** canonical 审批轴（给了就优先于旧三旋钮）。 */
  approval?: AskForApproval
  /** 网络开关（旧配置）。 */
  networkAccess?: boolean
}

function networkOf(input: ManagedComplianceInput): NetworkSandboxPolicy {
  if (input.profile?.type === 'disabled') return input.networkAccess === false ? 'restricted' : 'enabled'
  if (input.profile?.type === 'managed') return input.profile.network
  if (input.profile?.type === 'external') return input.profile.network
  if (input.networkAccess === true) return 'enabled'
  return 'restricted'
}

/**
 * 检查当前安全姿态是否违反受管要求。返回违规理由列表；空 = 合规。
 * `present && problems.length > 0` 一律返回 fail-closed 违规（配置损坏不能当没有约束）。
 */
export function checkManagedCompliance(
  state: ManagedSecurityState,
  input: ManagedComplianceInput,
): string[] {
  if (!state.present) return []
  if (state.problems.length > 0) {
    return [`受管安全配置无效（fail-closed）：${state.problems.join('；')}`]
  }
  const requirements = state.requirements
  const violations: string[] = []

  const profileId =
    input.profileId ??
    (input.profile === undefined && input.sandboxMode !== undefined ? builtinProfileIdForSandbox(input.sandboxMode) : undefined)
  const hasProfileInput = profileId !== undefined || input.sandboxMode !== undefined || input.profile !== undefined
  if (hasProfileInput && requirements.allowedPermissionProfiles !== undefined) {
    const allowed = new Set(requirements.allowedPermissionProfiles)
    const ids = new Set<string>()
    if (profileId !== undefined) ids.add(profileId)
    if (input.sandboxMode !== undefined) ids.add(builtinProfileIdForSandbox(input.sandboxMode))
    if (profileId !== undefined && input.sandboxMode !== undefined && profileId !== builtinProfileIdForSandbox(input.sandboxMode)) {
      violations.push(`权限档案「${profileId}」与沙箱档「${input.sandboxMode}」矛盾`)
    } else if (ids.size === 0) {
      violations.push('受管策略要求指定权限档案，但当前调用没有声明档案')
    } else if (![...ids].every((id) => allowed.has(id))) {
      violations.push(`权限档案「${profileId ?? input.sandboxMode ?? '未知'}」不在受管允许列表内`)
    }
  }

  if (requirements.requireManagedSandbox === true && hasProfileInput) {
    const disabled = input.profile?.type === 'disabled' || input.sandboxMode === 'danger-full-access'
    if (disabled) violations.push('受管策略要求启用托管沙箱（禁止 disabled / danger-full-access）')
    else if (input.profile?.type === 'external') violations.push('受管策略要求托管沙箱，external 档案不被接受')
  }

  if (
    requirements.requireNetworkRestricted === true &&
    (input.networkAccess !== undefined || input.profile !== undefined)
  ) {
    if (networkOf(input) === 'enabled') violations.push('受管策略要求网络受限（networkAccess 必须关闭）')
  }

  const approval: AskForApproval | undefined =
    input.approval ??
    (input.policy === undefined
      ? undefined
      : canonicalApprovalFromLegacy({
          sandbox: input.sandboxMode ?? 'workspace-write',
          policy: input.policy,
          reviewer: input.reviewer ?? 'user',
        }).approval)
  if (approval !== undefined && requirements.deniedApprovalPolicies?.includes(approval) === true) {
    violations.push(`审批策略「${approval}」被受管策略禁止`)
  }

  if (
    input.reviewer !== undefined &&
    requirements.allowedApprovalReviewers !== undefined &&
    !requirements.allowedApprovalReviewers.includes(input.reviewer)
  ) {
    violations.push(`审阅者「${input.reviewer}」不在受管允许列表内`)
  }

  return violations
}

/** 域名模式匹配（`*.example.com` 匹配子域、精确域名不包含子域；`*` 全匹配）。 */
export function domainPatternMatches(pattern: string, host: string): boolean {
  const cleanPattern = pattern.trim().toLowerCase().replace(/\.$/, '')
  const cleanHost = host.trim().toLowerCase().replace(/\.$/, '')
  if (cleanPattern === '' || cleanHost === '') return false
  if (cleanPattern === '*') return true
  if (cleanPattern.startsWith('*.')) {
    const suffix = cleanPattern.slice(1) // .example.com
    // 与 sandbox policy.allowlistMatches 统一：通配只匹配一层子域，不放行任意深度。
    return (
      cleanHost.endsWith(suffix) &&
      cleanHost.length > suffix.length &&
      !cleanHost.slice(0, -suffix.length).includes('.')
    )
  }
  return cleanHost === cleanPattern
}

/** 受管域名白/黑名单判定：黑名单优先；显式白名单（含空数组）必须命中。返回 null = 允许，字符串 = 拒绝理由。 */
export function managedDomainRefusal(host: string, requirements: ManagedSecurityRequirements): string | null {
  for (const denied of requirements.deniedDomains ?? []) {
    if (domainPatternMatches(denied, host)) return `域名 ${host} 命中受管黑名单（${denied}）`
  }
  const allowed = requirements.allowedDomains
  if (allowed !== undefined) {
    if (allowed.length === 0) return '受管域名白名单为空，按拒绝所有域名处理'
    if (!allowed.some((pattern) => domainPatternMatches(pattern, host))) {
      return `域名 ${host} 不在受管白名单内`
    }
  }
  return null
}
