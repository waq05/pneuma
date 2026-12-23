/**
 * 审批轴纯逻辑：旧三旋钮 ↔ canonical（AskForApproval + reviewer + granular）双向投影，
 * 以及审批类别开关、单次权限声明、裁决/应答的兼容转换。
 *
 * 兼容口径（P1 明确写死，后续接线只认这一份）：
 *   - 旧 `readonly`       → `untrusted`（未受信项目口径：命令默认要批，显式规则可放）
 *   - 旧 `auto-edit`      → `on-request`（默认审批策略）
 *   - 旧 `guarded`        → `on-request`（自主模式：危险命令由审批层确定性匹配后单次确认）
 *   - 旧 `full-access`    → `never`（配 `user` 审阅者时）
 *   - 旧 `full-access` + `auto-review` → `on-request` + `auto-review`：
 *     旧实现里「完全访问 + AI 复核」是**每一次调用**都先给判官看；canonical 侧保留
 *     `on-request + auto-review`，判官仍先于自动放行拿到请求。单向投影会与
 *     `auto-edit + auto-review` 折叠到同一个 canonical 值，反向兼容视图按旧预设
 *     `full-access + auto-review` 读回（这是气泡命名，不影响 canonical 判定）。
 *
 * @module dsc/core/security/approval
 */
import type { ApprovalAnswer } from '../../contract/approval.js'
import type { ApprovalPolicy, ApprovalReviewer, SandboxMode } from '../../contract/mode.js'
import type {
  ApprovalCategory,
  AskForApproval,
  ExecApprovalRequirement,
  GranularApprovalConfig,
  LegacySecurityKnobs,
  PermissionGrantScope,
  ReviewDecision,
  SandboxPermissions,
} from '../../contract/security.js'

/** 默认 granular 配置（字段语义照 codex：true = 允许该类审批请求）。 */
export const DEFAULT_GRANULAR_APPROVAL: GranularApprovalConfig = {
  sandboxApproval: true,
  rules: true,
  skillApproval: true,
  requestPermissions: true,
  mcpElicitations: true,
}

/** 全部关闭的 granular（fail-closed：没有明确允许的类别一律自动拒）。 */
export const DENY_ALL_GRANULAR_APPROVAL: GranularApprovalConfig = {
  sandboxApproval: false,
  rules: false,
  skillApproval: false,
  requestPermissions: false,
  mcpElicitations: false,
}

/** 补齐 granular 缺省字段（缺省按 codex 的 `#[serde(default)]` 口径：前两项旧字段必填、后三项缺省 false？）
 *  这里统一按「没写 = 不允许」fail-closed，避免漏配字段放大权限。 */
export function normalizeGranularConfig(partial: Partial<GranularApprovalConfig> | undefined): GranularApprovalConfig {
  return {
    sandboxApproval: partial?.sandboxApproval === true,
    rules: partial?.rules === true,
    skillApproval: partial?.skillApproval === true,
    requestPermissions: partial?.requestPermissions === true,
    mcpElicitations: partial?.mcpElicitations === true,
  }
}

/** 旧三旋钮 → canonical 审批轴。 */
export function canonicalApprovalFromLegacy(legacy: LegacySecurityKnobs): {
  approval: AskForApproval
  reviewer: ApprovalReviewer
  granular?: GranularApprovalConfig
} {
  if (legacy.policy === 'full-access') {
    if (legacy.reviewer === 'auto-review') {
      return { approval: 'on-request', reviewer: 'auto-review' }
    }
    return { approval: 'never', reviewer: 'user' }
  }
  return {
    approval: legacy.policy === 'readonly' ? 'untrusted' : 'on-request',
    reviewer: legacy.reviewer,
  }
}

/** canonical 审批轴 → 旧三旋钮兼容视图（给旧界面/预设匹配用）。 */
export function legacyApprovalFromCanonical(
  approval: AskForApproval,
  reviewer: ApprovalReviewer,
  granular?: Partial<GranularApprovalConfig>,
): { policy: ApprovalPolicy; reviewer: ApprovalReviewer; sandboxModeHint?: SandboxMode } {
  if (approval === 'never') {
    return { policy: 'full-access', reviewer: 'user' }
  }
  if (approval === 'untrusted') {
    return { policy: 'readonly', reviewer }
  }
  if (approval === 'granular') {
    const normalized = normalizeGranularConfig(granular)
    const allDenied = !normalized.sandboxApproval && !normalized.rules && !normalized.skillApproval &&
      !normalized.requestPermissions && !normalized.mcpElicitations
    return allDenied
      ? { policy: 'readonly', reviewer }
      : { policy: 'auto-edit', reviewer }
  }
  // on-request：auto-review 读作旧版「AI 复核」预设；其余是工作区自动编辑
  return reviewer === 'auto-review'
    ? { policy: 'full-access', reviewer }
    : { policy: 'auto-edit', reviewer: 'user' }
}

/** 某个审批类别在给定策略下是否允许发起审批（false = 自动拒绝，不弹卡）。 */
export function approvalAllowsCategory(
  approval: AskForApproval,
  category: ApprovalCategory,
  granular?: Partial<GranularApprovalConfig>,
): boolean {
  if (approval === 'never') return false
  if (approval !== 'granular') return true
  const config = normalizeGranularConfig(granular)
  switch (category) {
    case 'sandbox-approval':
      return config.sandboxApproval
    case 'rules':
      return config.rules
    case 'skill-approval':
      return config.skillApproval
    case 'request-permissions':
      return config.requestPermissions
    case 'mcp-elicitations':
      return config.mcpElicitations
  }
}

/** 单次调用的 `SandboxPermissions`：是否请求了显式覆盖（对齐 codex）。 */
export function requestsSandboxOverride(permissions: SandboxPermissions): boolean {
  return permissions !== 'use-default'
}

/** 是否走「增量权限」路径（而非直接要求提权/无沙箱）。 */
export function usesAdditionalPermissions(permissions: SandboxPermissions): boolean {
  return permissions === 'with-additional-permissions'
}

/** 是否要求脱离沙箱执行（require_escalated）。 */
export function requiresEscalatedPermissions(permissions: SandboxPermissions): boolean {
  return permissions === 'require-escalated'
}

/** 旧应答 → canonical ReviewDecision。 */
export function reviewDecisionFromApprovalAnswer(answer: ApprovalAnswer): ReviewDecision {
  if (answer === 'allow-session') return { type: 'approved-for-session' }
  if (answer === 'allow-always') return { type: 'approved-execpolicy-amendment', amendment: { command: [] } }
  if (answer === 'allow-once') return { type: 'approved' }
  return { type: 'denied', rejection: '用户拒绝' }
}

/** canonical 裁决 → 旧应答（返回 null 表示这次不能映射成四档应答，由调用方按失败处理）。 */
export function approvalAnswerFromReviewDecision(decision: ReviewDecision): ApprovalAnswer | null {
  switch (decision.type) {
    case 'approved':
      return 'allow-once'
    case 'approved-for-session':
      return 'allow-session'
    case 'approved-execpolicy-amendment':
      return 'allow-always'
    case 'approved-mcp-policy-amendment':
      return 'allow-session'
    case 'network-policy-amendment':
      return decision.amendment.action === 'allow' ? 'allow-always' : 'reject'
    case 'denied':
    case 'timed-out':
    case 'abort':
      return 'reject'
  }
}

/** 执行前要求是否必须有人工审批（auto-review 也只能落到人工，不许自动跳过）。 */
export function requirementNeedsHumans(requirement: ExecApprovalRequirement): boolean {
  return requirement.type === 'needs-human-approval'
}

export interface RequestPermissionsInput {
  permissions: unknown
  scope: PermissionGrantScope
}

/** 校验一次 `request_permissions` 载荷的 scope（给工具层与审批层共用）。 */
export function isPermissionGrantScope(value: unknown): value is PermissionGrantScope {
  return value === 'turn' || value === 'session'
}
