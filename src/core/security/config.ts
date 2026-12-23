/**
 * 安全配置落盘与旧配置迁移（P7）：`$DSC_HOME/security.json` 的读写、与受管配置的合并、
 * canonical 安全视图（旧三旋钮 + 配置 → 权限档案 + 审批轴 + 合规违规），以及
 * 旧 `policy.rules` JSON → codex `.rules` 的迁移入口。
 *
 * 所有解析失败都进 `problems`，不静默吞掉；调用方（插件/CLI/验收探针）据此决定是否 fail-closed。
 *
 * @module dsc/core/security/config
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { LegacySecurityKnobs } from '../../contract/security.js'
import type {
  AskForApproval,
  GranularApprovalConfig,
  PermissionProfile,
  SecurityConfig,
  TrustLevel,
} from '../../contract/security.js'
import { canonicalApprovalFromLegacy } from './approval.js'
import {
  builtinProfileIdForSandbox,
  checkManagedCompliance,
  loadManagedSecurity,
  parseGuardianConfigValue,
  parseProfilesValue,
  type ManagedSecurityState,
} from './managed.js'
import {
  intersectPermissionProfileWithReadOnly,
  permissionProfileFromLegacySandbox,
  readOnlyPermissionProfile,
  resolveNamedPermissionProfile,
  type WorkspaceWriteProfileOptions,
} from './permissions.js'
import { migrateLegacyJsonRules, clearRulesDirectoryCache, DEFAULT_RULES_FILENAME, rulesDirectory } from './rules-store.js'

export const SECURITY_CONFIG_FILENAME = 'security.json'

/** 安全配置文件路径（与 config.yaml、policy.rules 同级）。 */
export function securityConfigFile(dscHome: string): string {
  return join(dscHome, SECURITY_CONFIG_FILENAME)
}

export interface LoadedSecurityConfig {
  file: string
  exists: boolean
  config: SecurityConfig
  /** 读文件/合并受管配置时发现的问题；非空不阻断读取，但视图会标出。 */
  problems: string[]
  managed: ManagedSecurityState
  /** 合并受管 config 之后的有效配置（受管字段优先）。 */
  effective: SecurityConfig
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** 校验/解析 security.json（纯函数）。 */
export function parseSecurityConfig(raw: unknown): { config: SecurityConfig; problems: string[] } {
  if (raw === null || raw === undefined) return { config: {}, problems: [] }
  if (!isRecord(raw)) return { config: {}, problems: ['security.json 必须是 JSON 对象'] }
  const problems: string[] = []
  const config: SecurityConfig = {}
  if (raw['trustLevel'] !== undefined) {
    if (raw['trustLevel'] === 'trusted' || raw['trustLevel'] === 'untrusted') config.trustLevel = raw['trustLevel']
    else problems.push('trustLevel 只能是 trusted / untrusted')
  }
  if (raw['defaultPermissions'] !== undefined) {
    if (typeof raw['defaultPermissions'] === 'string' && raw['defaultPermissions'].trim() !== '') {
      config.defaultPermissions = raw['defaultPermissions'].trim()
    } else problems.push('defaultPermissions 必须是非空字符串')
  }
  if (raw['profiles'] !== undefined) {
    const profiles = parseProfilesValue(raw['profiles'], problems)
    if (profiles !== undefined) config.profiles = profiles
  }
  if (raw['approvalPolicy'] !== undefined) {
    const value = raw['approvalPolicy']
    if (value === 'untrusted' || value === 'on-request' || value === 'granular' || value === 'never') {
      config.approvalPolicy = value
    } else problems.push('approvalPolicy 只能是 untrusted / on-request / granular / never')
  }
  if (raw['approvalReviewer'] !== undefined) {
    if (raw['approvalReviewer'] === 'user' || raw['approvalReviewer'] === 'auto-review') {
      config.approvalReviewer = raw['approvalReviewer']
    } else problems.push('approvalReviewer 只能是 user / auto-review')
  }
  if (raw['granular'] !== undefined) {
    if (isRecord(raw['granular'])) config.granular = raw['granular'] as Partial<GranularApprovalConfig>
    else problems.push('granular 必须是对象')
  }
  if (raw['guardian'] !== undefined) {
    const guardian = parseGuardianConfigValue(raw['guardian'], problems)
    if (guardian !== undefined) config.guardian = guardian
  }
  return { config, problems }
}

/** 合并两份 SecurityConfig：override 里出现的字段覆盖 base（对象字段浅合并）。 */
export function mergeSecurityConfig(base: SecurityConfig, override: SecurityConfig): SecurityConfig {
  return {
    ...base,
    ...override,
    ...(base.profiles !== undefined || override.profiles !== undefined
      ? { profiles: { ...(base.profiles ?? {}), ...(override.profiles ?? {}) } }
      : {}),
    ...(base.granular !== undefined || override.granular !== undefined
      ? { granular: { ...(base.granular ?? {}), ...(override.granular ?? {}) } }
      : {}),
    ...(base.guardian !== undefined || override.guardian !== undefined
      ? {
          guardian: {
            ...(base.guardian ?? {}),
            ...(override.guardian ?? {}),
            ...(base.guardian?.templates !== undefined || override.guardian?.templates !== undefined
              ? { templates: { ...(base.guardian?.templates ?? {}), ...(override.guardian?.templates ?? {}) } }
              : {}),
          },
        }
      : {}),
  }
}

/** 读取 security.json + 受管配置（受管字段优先，问题合并）。 */
export function loadSecurityConfig(options: { dscHome: string; env?: NodeJS.ProcessEnv }): LoadedSecurityConfig {
  const file = securityConfigFile(options.dscHome)
  const managed = loadManagedSecurity(options)
  let config: SecurityConfig = {}
  const problems: string[] = []
  if (existsSync(file)) {
    try {
      const parsed = parseSecurityConfig(JSON.parse(readFileSync(file, 'utf8')) as unknown)
      config = parsed.config
      problems.push(...parsed.problems)
    } catch (error) {
      problems.push(`security.json 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const effective = mergeSecurityConfig(config, managed.present && managed.problems.length === 0 ? managed.config : {})
  return { file, exists: existsSync(file), config, problems, managed, effective }
}

/** 写 security.json（只写用户层配置；受管配置由管理员单独放，不在这里写）。 */
export function saveSecurityConfig(dscHome: string, config: SecurityConfig): string {
  const file = securityConfigFile(dscHome)
  mkdirSync(dscHome, { recursive: true })
  writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`, 'utf8')
  return file
}

export interface CanonicalSecurityView {
  trustLevel: TrustLevel
  profileId: string
  profile: PermissionProfile
  approval: AskForApproval
  reviewer: 'user' | 'auto-review'
  granular?: Partial<GranularApprovalConfig>
  violations: string[]
}

/**
 * 把旧三旋钮 + 安全配置 + 受管要求投影成 canonical 视图（给预设/设置/诊断用）。
 * 信任档 `untrusted` 一律把档案压成只读；受管违规进 `violations`（不等于抛错）。
 */
export function canonicalSecurityView(input: {
  legacy: LegacySecurityKnobs
  config?: SecurityConfig
  managed?: ManagedSecurityState
  workspace?: WorkspaceWriteProfileOptions
}): CanonicalSecurityView {
  const config = input.config ?? {}
  const trustLevel: TrustLevel = config.trustLevel ?? 'trusted'
  const options: WorkspaceWriteProfileOptions = input.workspace ?? { cwd: process.cwd() }
  const legacyProfile = permissionProfileFromLegacySandbox({
    sandbox: input.legacy.sandbox,
    ...options,
  })
  const requestedId =
    config.defaultPermissions ??
    (trustLevel === 'untrusted' ? ':read-only' : builtinProfileIdForSandbox(input.legacy.sandbox))
  let profile = resolveNamedPermissionProfile(config, requestedId, options) ?? legacyProfile
  if (trustLevel === 'untrusted') {
    profile = intersectPermissionProfileWithReadOnly(profile) ?? readOnlyPermissionProfile()
  }
  const profileId = config.defaultPermissions ?? builtinProfileIdForSandbox(input.legacy.sandbox)
  const mapped = canonicalApprovalFromLegacy(input.legacy)
  const approval: AskForApproval = config.approvalPolicy ?? mapped.approval
  const reviewer = config.approvalReviewer ?? mapped.reviewer
  const granular = config.granular
  const violations =
    input.managed !== undefined
      ? checkManagedCompliance(input.managed, {
          profile,
          profileId: trustLevel === 'untrusted' ? ':read-only' : profileId,
          approval,
          reviewer,
          networkAccess: profile.type === 'managed' ? profile.network === 'enabled' : undefined,
        })
      : []
  return {
    trustLevel,
    profileId: trustLevel === 'untrusted' ? ':read-only' : requestedId,
    profile,
    approval,
    reviewer,
    ...(granular === undefined ? {} : { granular }),
    violations,
  }
}

export interface RulesMigrationReport {
  migrated: boolean
  source: string
  target: string
  rules: number
  problems: string[]
  /** 迁移后的 `.rules` 文本（无旧规则或失败时为空串）。 */
  text: string
}

/**
 * 旧 `$DSC_HOME/policy.rules`（JSON）→ `$DSC_HOME/rules/default.rules`（codex 兼容文本）。
 * 目标已存在且非空时把迁移文本追加在后面（不覆盖用户现有规则）；旧文件默认保留。
 */
export function migratePolicyRulesFile(options: {
  dscHome: string
  fileName?: string
  removeLegacy?: boolean
}): RulesMigrationReport {
  const source = join(options.dscHome, 'policy.rules')
  const dir = rulesDirectory(options.dscHome)
  const target = join(dir, options.fileName ?? DEFAULT_RULES_FILENAME)
  if (!existsSync(source)) {
    return { migrated: false, source, target, rules: 0, problems: [], text: '' }
  }
  const migrated = migrateLegacyJsonRules(readFileSync(source, 'utf8'), 'policy.rules')
  if (migrated.rules.length === 0) {
    return { migrated: false, source, target, rules: 0, problems: migrated.problems, text: '' }
  }
  mkdirSync(dir, { recursive: true })
  const existing = existsSync(target) ? readFileSync(target, 'utf8') : ''
  const prefix = existing === '' || existing.endsWith('\n') ? existing : `${existing}\n`
  const separator = prefix.trim() === '' ? '' : '\n'
  writeFileSync(target, `${prefix}${separator}${migrated.text}`, 'utf8')
  clearRulesDirectoryCache()
  if (options.removeLegacy === true) {
    writeFileSync(`${source}.bak`, JSON.stringify({ migratedAt: new Date().toISOString(), target }, null, 2), 'utf8')
    // 不直接删旧文件：留作人工核对；需要停用时由调用方/运维处理。
  }
  return {
    migrated: true,
    source,
    target,
    rules: migrated.rules.length,
    problems: migrated.problems,
    text: migrated.text,
  }
}
