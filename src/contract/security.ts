/**
 * 契约分域：security（沙箱/权限/审批的两轴安全模型，P1 骨架）。
 *
 * 对标 codex 的 canonical 安全模型：
 *   - **权限轴**：{@link PermissionProfile} 描述「能做多大的事」——托管沙箱里的文件系统
 *     读写/拒绝条目（含特殊路径与 glob）与网络策略；`disabled` = 不设外层沙箱；
 *     `external` = 隔离由外部调用方负责。内置三档 `:read-only` / `:workspace` /
 *     `:danger-full-access` 是它的具名投影。
 *   - **审批轴**：{@link AskForApproval}（`untrusted` / `on-request` / `granular` / `never`）
 *     加审阅者（`user` / `auto-review`），再加单次调用的 {@link SandboxPermissions}
 *     与 {@link AdditionalPermissionProfile}。
 *
 * 旧的三旋钮（`SandboxMode` + `ApprovalPolicy` + `ApprovalReviewer`）保留在 `mode.ts`，
 * 由 `src/core/security/{permissions,approval}.ts` 做双向兼容投影，别在插件里再手写映射。
 *
 * @module dsc/contract/security
 */
import type { ApprovalAnswer } from './approval.js'
import type { ApprovalPolicy, ApprovalReviewer, SandboxMode } from './mode.js'

// ── 信任与管理层 ────────────────────────────────────────────────────────────

/** 项目信任档：不受信项目默认落到只读权限档。 */
export type TrustLevel = 'trusted' | 'untrusted'

/** 权限轴的执行归属：自己管 / 不设围栏 / 交给外部调用方。 */
export type PermissionEnforcement = 'managed' | 'disabled' | 'external'

// ── 权限轴：文件系统 + 网络 ─────────────────────────────────────────────────

/** 一条文件系统条目的访问模式（冲突时 `deny` 压 `write`，`write` 压 `read`）。 */
export type FileSystemAccessMode = 'read' | 'write' | 'deny'

/** 特殊路径 token（保留可扩展字符串；不认识的 token 允许透传，别在加载期拒掉新配置）。 */
export type FileSystemSpecialPathToken =
  | ':root'
  | ':minimal'
  | ':project-roots'
  | ':workspace_roots'
  | ':tmpdir'
  | ':slash-tmp'
  | (string & {})

/** 一条文件系统路径：具体路径或特殊路径，可带子路径。 */
export type FileSystemPath =
  | { kind: 'path'; path: string; subpath?: string }
  | { kind: 'special'; value: FileSystemSpecialPathToken; subpath?: string }

/** 文件系统沙箱条目。 */
export interface FileSystemSandboxEntry {
  path: FileSystemPath
  access: FileSystemAccessMode
  /** 路径不存在时跳过而不是报错（对可写根的附加项有用）。 */
  missingPathBehavior?: 'skip'
}

/** 可累积的显式文件系统权限项（配置/增量权限用）。 */
export interface FileSystemPermissions {
  entries: FileSystemSandboxEntry[]
  globScanMaxDepth?: number
}

/** 托管文件系统权限：受限条目表，或无限制。 */
export type ManagedFileSystemPermissions =
  | { type: 'restricted'; entries: FileSystemSandboxEntry[]; globScanMaxDepth?: number }
  | { type: 'unrestricted' }

/** 网络沙箱策略（与 codex `NetworkSandboxPolicy` 同名同义）。 */
export type NetworkSandboxPolicy = 'restricted' | 'enabled'

/** 权限轴 canonical 投影。 */
export type PermissionProfile =
  | { type: 'managed'; fileSystem: ManagedFileSystemPermissions; network: NetworkSandboxPolicy }
  | { type: 'disabled' }
  | { type: 'external'; network: NetworkSandboxPolicy }

/** 内置权限档 id（canonical 侧的三个名字）。 */
export const BUILT_IN_PERMISSION_PROFILE_READ_ONLY = ':read-only'
export const BUILT_IN_PERMISSION_PROFILE_WORKSPACE = ':workspace'
export const BUILT_IN_PERMISSION_PROFILE_DANGER_FULL_ACCESS = ':danger-full-access'

/** 当前权限档案的具名身份（界面只读这个，不用反推条目）。 */
export interface ActivePermissionProfile {
  id: string
  extends?: string
}

/** 配置文件里的权限档案定义（`extends` 可继承父档案）。 */
export interface PermissionProfileConfig {
  extends?: string
  fileSystem?: FileSystemPermissions
  network?: { enabled?: boolean }
  enforcement?: PermissionEnforcement
}

/** 单次调用可请求的增量权限（`request_permissions` / with_additional_permissions）。 */
export interface AdditionalPermissionProfile {
  network?: NetworkPermissions
  fileSystem?: FileSystemPermissions
}

/** 网络权限片段：`enabled` 缺省 = 不声明。 */
export interface NetworkPermissions {
  enabled?: boolean
}

// ── 审批轴 ──────────────────────────────────────────────────────────────────

/** codex 同款的审批策略四态。 */
export type AskForApproval = 'untrusted' | 'on-request' | 'granular' | 'never'

/**
 * `granular` 的细粒度开关：字段为 true 表示**允许该类审批请求**，false 表示自动拒绝
 * 而不是弹给用户（语义照抄 codex `GranularApprovalConfig`）。
 */
export interface GranularApprovalConfig {
  sandboxApproval: boolean
  rules: boolean
  skillApproval: boolean
  requestPermissions: boolean
  mcpElicitations: boolean
}

/** 审批请求类别（`granular` 与路由表共用）。 */
export type ApprovalCategory =
  | 'sandbox-approval'
  | 'rules'
  | 'skill-approval'
  | 'request-permissions'
  | 'mcp-elicitations'

/** 模型对单次调用的沙箱权限声明（工具参数 `sandbox_permissions` 的 canonical 名）。 */
export type SandboxPermissions =
  | 'use-default'
  | 'with-additional-permissions'
  | 'require-escalated'

/** 一次请求权限的授权生命周期。 */
export type PermissionGrantScope = 'turn' | 'session'

/** 审批动作类型（审批请求/缓存/审计共用）。 */
export type ApprovalActionKind =
  | 'exec-command'
  | 'write-stdin'
  | 'apply-patch'
  | 'mcp-tool-call'
  | 'network-access'
  | 'request-permissions'

/** 审批动作的 canonical 载荷。 */
export type ApprovalAction =
  | {
      kind: 'exec-command'
      command: string[]
      cwd: string
      sandboxPermissions?: SandboxPermissions
      additionalPermissions?: AdditionalPermissionProfile
    }
  | { kind: 'write-stdin'; sessionId: string; input: string }
  | { kind: 'apply-patch'; files: string[]; patch?: string }
  | { kind: 'mcp-tool-call'; server: string; tool: string; arguments?: unknown }
  | { kind: 'network-access'; host: string; port?: number }
  | {
      kind: 'request-permissions'
      permissions: AdditionalPermissionProfile
      scope: PermissionGrantScope
      reason?: string
    }

/** 网络持久规则动作。 */
export type NetworkPolicyRuleAction = 'allow' | 'deny'

/** 审批通过后持久化的网络规则增量。 */
export interface NetworkPolicyAmendment {
  host: string
  action: NetworkPolicyRuleAction
}

/** 审批通过后持久化的命令前缀规则增量（codex proposed_execpolicy_amendment）。 */
export interface ExecPolicyAmendment {
  command: string[]
}

/**
 * 审批裁决（canonical）。旧 `ApprovalAnswer` 四档是它的兼容投影，见
 * `core/security/approval.ts` 的 `legacyAnswerFromReviewDecision`。
 */
export type ReviewDecision =
  | { type: 'approved' }
  | { type: 'approved-for-session' }
  | { type: 'approved-execpolicy-amendment'; amendment: ExecPolicyAmendment }
  | { type: 'approved-mcp-policy-amendment' }
  | { type: 'network-policy-amendment'; amendment: NetworkPolicyAmendment }
  | { type: 'denied'; rejection?: string }
  | { type: 'timed-out' }
  | { type: 'abort' }

/** 执行前判定：跳过审批 / 需要审批 / 必须人工 / 禁止。 */
export type ExecApprovalRequirement =
  | { type: 'skip'; reason: string }
  | { type: 'needs-approval'; action: ApprovalAction; category?: ApprovalCategory; reason?: string }
  | { type: 'needs-human-approval'; action: ApprovalAction; reason: string }
  | { type: 'forbidden'; reason: string }

// ── 安全配置与管理要求 ──────────────────────────────────────────────────────

/** 管理端（企业/受管配置）下发的不可放宽安全要求（P1 只立契约，执行在后续阶段落地）。 */
export interface ManagedSecurityRequirements {
  /** 允许的权限档案 id；缺省 = 不限制。 */
  allowedPermissionProfiles?: string[]
  /** 是否强制启用托管沙箱（禁止 disabled）。 */
  requireManagedSandbox?: boolean
  /** 是否强制断网（network 必须 restricted）。 */
  requireNetworkRestricted?: boolean
  /** 禁止的审批策略；命中即拒绝加载/运行。 */
  deniedApprovalPolicies?: AskForApproval[]
  /** 网络域名白/黑名单（代理层执行）。 */
  allowedDomains?: string[]
  deniedDomains?: string[]
  /** 允许的审批审阅者；缺省不限制。 */
  allowedApprovalReviewers?: ApprovalReviewer[]
}

/** 安全配置的落盘/聚合形状（canonical 侧的单一真源）。 */
export interface SecurityConfig {
  trustLevel?: TrustLevel
  /** 默认权限档案 id，缺省按信任档推导（受信 = `:workspace`，不受信 = `:read-only`）。 */
  defaultPermissions?: string
  profiles?: Record<string, PermissionProfileConfig>
  approvalPolicy?: AskForApproval
  approvalReviewer?: ApprovalReviewer
  granular?: Partial<GranularApprovalConfig>
  /** Guardian 自动复核配置（P5；受管配置也可下发模板与模型要求）。 */
  guardian?: {
    mode?: 'enforce' | 'shadow' | 'off'
    timeoutMs?: number
    maxTokens?: number
    maxTokensBudget?: number
    maxReviewsPerTurn?: number
    maxInputChars?: number
    independentContext?: boolean
    model?: string
    allowedModels?: string[]
    templates?: Record<string, string>
  }
}

/** 旧三旋钮的兼容快照（只用于迁移/界面兼容视图，不参与新判定）。 */
export interface LegacySecurityKnobs {
  sandbox: SandboxMode
  policy: ApprovalPolicy
  reviewer: ApprovalReviewer
}

/** 旧审批应答（保留给 `ApprovalHandler` 与界面卡片，不新增字面量）。 */
export type LegacyApprovalAnswer = ApprovalAnswer
