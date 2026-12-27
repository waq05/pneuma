/**
 * 审批编排纯逻辑（P3）：把一次工具调用投影成 canonical {@link ApprovalAction}、
 * 决定它属于哪个审批类别，并提供按会话/turn 键控的审批缓存。
 *
 * 这一层不认识插件、不碰磁盘：approval 插件用它做 granular 路由与审计，
 * sandbox / tools 用它统一新旧 `sandbox_permissions` 取值，测试可直接 import。
 *
 * @module dsc/core/security/orchestrator
 */
import type { ApprovalRequest } from '../../contract/approval.js'
import type {
  AdditionalPermissionProfile,
  ApprovalAction,
  ApprovalCategory,
  FileSystemSandboxEntry,
  PermissionGrantScope,
  SandboxPermissions,
} from '../../contract/security.js'
import { tokenizeExample } from './rules.js'

/** 旧工具参数值 → canonical `SandboxPermissions`（兼容两套写法）。 */
export function canonicalSandboxPermissions(value: unknown): SandboxPermissions | null {
  if (value === 'use-default' || value === 'with-additional-permissions' || value === 'require-escalated') {
    return value
  }
  if (value === 'workspace-write') return 'with-additional-permissions'
  if (value === 'danger-full-access') return 'require-escalated'
  return null
}

/** canonical `SandboxPermissions` → 旧工具参数值（给仍只认旧取值的界面/日志投影）。 */
export function legacySandboxPermissions(value: SandboxPermissions): 'workspace-write' | 'danger-full-access' | null {
  if (value === 'use-default') return null
  return value === 'with-additional-permissions' ? 'workspace-write' : 'danger-full-access'
}

/** 一次调用里由工具参数派生的三类事实（与守卫链 `callFacts` 同口径）。 */
export interface ApprovalActionFacts {
  target?: string
  targets?: string[]
  command?: string
}

/** 工具名 → 动作种类提示。 */
function isMcpToolName(name: string): boolean {
  return name.startsWith('mcp__') || name.startsWith('MCP elicitation')
}

/**
 * 把一次审批请求投影成 canonical 动作。
 *
 * 认不出来返回 null（调用方仍可按旧摘要/参数自行判定，不是错误）。
 * 顺序按「最具体的载荷」优先：request_permissions → MCP → 写 stdin → 命令 → 文件改动。
 */
export function canonicalApprovalActionOf(
  request: ApprovalRequest,
  facts: ApprovalActionFacts = {},
): ApprovalAction | null {
  const toolName = request.gateToolName ?? request.toolName
  const args = request.args ?? {}
  const cwd = request.cwd ?? ''

  if (toolName === 'request_permissions') {
    const parsed = parseRequestPermissionsArgs(args, request.sessionId ?? '')
    if (parsed !== null) return parsed
  }

  if (toolName === 'network_access' || toolName === 'network-access') {
    const host = typeof args['host'] === 'string' ? args['host'].trim() : ''
    if (host !== '') {
      const port = typeof args['port'] === 'number' && Number.isFinite(args['port']) ? args['port'] : undefined
      return { kind: 'network-access', host, ...(port === undefined ? {} : { port }) }
    }
  }

  if (isMcpToolName(toolName)) {
    if (toolName.startsWith('MCP elicitation')) {
      const server = toolName.replace(/^MCP elicitation\s*·\s*/u, '').trim() || 'mcp'
      return {
        kind: 'mcp-tool-call',
        server,
        tool: 'elicitation',
        arguments: args,
      }
    }
    const parts = toolName.split('__')
    const server = parts[1] ?? 'mcp'
    const tool = parts.slice(2).join('__') || toolName
    return { kind: 'mcp-tool-call', server, tool, arguments: args }
  }

  if (toolName === 'terminal' && args['action'] === 'send') {
    return {
      kind: 'write-stdin',
      sessionId: request.sessionId ?? '',
      input: typeof args['data'] === 'string' ? args['data'] : '',
    }
  }

  const targets = facts.targets ?? (facts.target === undefined ? [] : [facts.target])
  if (facts.command !== undefined && facts.command.trim() !== '') {
    const tokens = tokenizeExample(facts.command)
    return {
      kind: 'exec-command',
      command: tokens.length === 0 ? [facts.command] : tokens,
      cwd,
      ...(canonicalSandboxPermissions(args['sandbox_permissions']) === null
        ? {}
        : { sandboxPermissions: canonicalSandboxPermissions(args['sandbox_permissions'])! }),
    }
  }

  if (targets.length > 0) {
    return {
      kind: 'apply-patch',
      files: targets,
      ...(typeof args['patch'] === 'string' ? { patch: args['patch'] } : {}),
    }
  }

  return null
}

/** canonical 动作 → 审批类别（granular 开关按它路由）。 */
export function approvalCategoryOfAction(action: ApprovalAction | null): ApprovalCategory {
  if (action === null) return 'sandbox-approval'
  switch (action.kind) {
    case 'request-permissions':
      return 'request-permissions'
    case 'mcp-tool-call':
      return action.tool === 'elicitation' ? 'mcp-elicitations' : 'rules'
    case 'network-access':
    case 'write-stdin':
    case 'exec-command':
    case 'apply-patch':
      return 'sandbox-approval'
  }
}

/** 一次审批缓存条目：只缓存「明确允许 / 明确拒绝」的裁决；待人工与超时不缓存。 */
export interface ApprovalCacheEntry {
  decision: 'allow' | 'deny'
  reason?: string
  expiresAt: number
  scope: 'turn' | 'session'
}

/** 审批结果缓存键：动作种类 + 会话 + 规范化载荷。 */
export function approvalCacheKey(sessionId: string, action: ApprovalAction | null, fallback: string): string {
  if (action === null) return `${sessionId}|raw|${fallback}`
  return `${sessionId}|${action.kind}|${canonicalValue(action)}`
}

function canonicalValue(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalValue).join(',')}]`
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalValue(record[key])}`)
      .join(',')}}`
  }
  return JSON.stringify(value) ?? String(value)
}

/**
 * 审批缓存（纯内存、按会话隔离、带过期与会话/turn 清理）。
 *
 * 用途：网络策略增量、`request_permissions` 同一 turn 内重复请求、AI 复核，
 * 避免对同一个动作反复打扰或反复付费。**不缓存**任何「待人工」「超时」结果。
 */
export class ApprovalCache {
  private readonly entries = new Map<string, ApprovalCacheEntry>()
  private readonly ttlMs: number
  private readonly now: () => number

  constructor(options: { ttlMs?: number; now?: () => number } = {}) {
    this.ttlMs = Math.max(1, options.ttlMs ?? 5 * 60_000)
    this.now = options.now ?? Date.now
  }

  set(
    key: string,
    decision: 'allow' | 'deny',
    options: { scope?: 'turn' | 'session'; ttlMs?: number; reason?: string } = {},
  ): void {
    const ttl = Math.max(1, options.ttlMs ?? this.ttlMs)
    this.entries.set(key, {
      decision,
      expiresAt: this.now() + ttl,
      scope: options.scope ?? 'turn',
      ...(options.reason === undefined ? {} : { reason: options.reason }),
    })
  }

  get(key: string): ApprovalCacheEntry | null {
    const entry = this.entries.get(key)
    if (entry === undefined) return null
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(key)
      return null
    }
    return entry
  }

  /** 消费/撤销单个键（守卫批准到工具 run 的一次性复用）。 */
  delete(key: string): boolean {
    return this.entries.delete(key)
  }

  /** 清掉某个会话的缓存（会话结束/切换时用）。 */
  clearSession(sessionId: string): number {
    return this.clearWhere((key) => key.startsWith(`${sessionId}|`), false)
  }

  /** 清掉某个会话的 turn 级缓存（turn 结束时用；session 级保留）。 */
  clearTurn(sessionId: string): number {
    return this.clearWhere((key) => key.startsWith(`${sessionId}|`), true)
  }

  private clearWhere(match: (key: string) => boolean, turnOnly: boolean): number {
    let removed = 0
    for (const [key, entry] of [...this.entries.entries()]) {
      if (!match(key)) continue
      if (turnOnly && entry.scope !== 'turn') continue
      this.entries.delete(key)
      removed += 1
    }
    return removed
  }

  clear(): void {
    this.entries.clear()
  }

  get size(): number {
    // 顺手清过期的，诊断读数不把死条目算进来。
    const now = this.now()
    for (const [key, entry] of [...this.entries.entries()]) {
      if (entry.expiresAt <= now) this.entries.delete(key)
    }
    return this.entries.size
  }
}

/** `request_permissions` 参数的最小校验结果。 */
export type ParsedRequestPermissions =
  | { ok: true; value: { permissions: AdditionalPermissionProfile; scope: PermissionGrantScope; reason?: string } }
  | { ok: false; reason: string }

const ACCESS_MODES = new Set(['read', 'write', 'deny'])

function parsePathEntry(raw: unknown): FileSystemSandboxEntry | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  const access = record['access']
  if (typeof access !== 'string' || !ACCESS_MODES.has(access)) return null
  const path = record['path']
  if (path === null || typeof path !== 'object' || Array.isArray(path)) return null
  const pathRecord = path as Record<string, unknown>
  if (pathRecord['kind'] === 'path' && typeof pathRecord['path'] === 'string' && pathRecord['path'].trim() !== '') {
    return {
      path: {
        kind: 'path',
        path: pathRecord['path'],
        ...(typeof pathRecord['subpath'] === 'string' && pathRecord['subpath'] !== ''
          ? { subpath: pathRecord['subpath'] }
          : {}),
      },
      access: access as FileSystemSandboxEntry['access'],
    }
  }
  if (pathRecord['kind'] === 'special' && typeof pathRecord['value'] === 'string' && pathRecord['value'] !== '') {
    return {
      path: {
        kind: 'special',
        value: pathRecord['value'],
        ...(typeof pathRecord['subpath'] === 'string' && pathRecord['subpath'] !== ''
          ? { subpath: pathRecord['subpath'] }
          : {}),
      },
      access: access as FileSystemSandboxEntry['access'],
    }
  }
  return null
}

/** 校验一份 `AdditionalPermissionProfile`（工具参数 `permissions` 载荷）。 */
export function parseAdditionalPermissions(raw: unknown): { ok: true; value: AdditionalPermissionProfile } | { ok: false; reason: string } {
  if (raw === null || raw === undefined) return { ok: true, value: {} }
  if (typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, reason: 'permissions 必须是对象' }
  const record = raw as Record<string, unknown>
  const out: AdditionalPermissionProfile = {}
  if (record['network'] !== undefined) {
    const network = record['network']
    if (network === null || typeof network !== 'object' || Array.isArray(network)) {
      return { ok: false, reason: 'permissions.network 必须是对象' }
    }
    const enabled = (network as Record<string, unknown>)['enabled']
    if (enabled !== undefined && typeof enabled !== 'boolean') {
      return { ok: false, reason: 'permissions.network.enabled 必须是布尔值' }
    }
    out.network = enabled === undefined ? {} : { enabled }
  }
  if (record['fileSystem'] !== undefined) {
    const fileSystem = record['fileSystem']
    if (fileSystem === null || typeof fileSystem !== 'object' || Array.isArray(fileSystem)) {
      return { ok: false, reason: 'permissions.fileSystem 必须是对象' }
    }
    const rawEntries = (fileSystem as Record<string, unknown>)['entries']
    if (rawEntries !== undefined && !Array.isArray(rawEntries)) {
      return { ok: false, reason: 'permissions.fileSystem.entries 必须是数组' }
    }
    const entries: FileSystemSandboxEntry[] = []
    for (const item of rawEntries ?? []) {
      const entry = parsePathEntry(item)
      if (entry === null) return { ok: false, reason: 'permissions.fileSystem.entries 含非法条目（需要 path + access）' }
      entries.push(entry)
    }
    out.fileSystem = { entries }
  }
  return { ok: true, value: out }
}

/** 校验 `request_permissions` 工具参数（scope 只认 turn/session，reason 可选）。 */
export function parseRequestPermissionsArgs(
  args: Record<string, unknown>,
  sessionId: string,
): { kind: 'request-permissions'; permissions: AdditionalPermissionProfile; scope: PermissionGrantScope; reason?: string } | null {
  const scope = args['scope']
  if (scope !== 'turn' && scope !== 'session') return null
  const parsed = parseAdditionalPermissions(args['permissions'])
  if (!parsed.ok) return null
  const reason = typeof args['reason'] === 'string' && args['reason'].trim() !== '' ? args['reason'].trim() : undefined
  return {
    kind: 'request-permissions',
    permissions: parsed.value,
    scope,
    ...(reason === undefined ? {} : { reason }),
  }
}

/** 解析 `request_permissions` 工具调用的完整入参；失败返回带原因的结果。 */
export function validateRequestPermissionsArgs(args: Record<string, unknown>): ParsedRequestPermissions {
  if (!isPermissionGrantScopeValue(args['scope'])) {
    return { ok: false, reason: 'scope 只能是 turn 或 session' }
  }
  const parsed = parseAdditionalPermissions(args['permissions'])
  if (!parsed.ok) return parsed
  if (
    parsed.value.network === undefined &&
    (parsed.value.fileSystem === undefined || parsed.value.fileSystem.entries.length === 0)
  ) {
    return { ok: false, reason: 'permissions 至少要声明一项文件系统或网络权限' }
  }
  for (const entry of parsed.value.fileSystem?.entries ?? []) {
    if (entry.path.kind === 'special') {
      if (entry.path.value !== ':workspace_roots' && entry.path.value !== ':project-roots') {
        return {
          ok: false,
          reason: `不支持的 special 路径「${entry.path.value}」；目前只接受 :workspace_roots / :project-roots`,
        }
      }
    }
    if (entry.path.subpath !== undefined && entry.path.subpath !== '') {
      const sub = entry.path.subpath.replace(/\\/g, '/')
      if (sub.startsWith('/') || /^[a-z]:\//i.test(sub) || sub.split('/').includes('..')) {
        return { ok: false, reason: `permissions.fileSystem 条目的 subpath 必须是根内相对路径（不能绝对路径或含 ..）：${entry.path.subpath}` }
      }
    }
  }
  const reason =
    typeof args['reason'] === 'string' && args['reason'].trim() !== '' ? args['reason'].trim() : undefined
  return {
    ok: true,
    value: {
      permissions: parsed.value,
      scope: args['scope'],
      ...(reason === undefined ? {} : { reason }),
    },
  }
}

function isPermissionGrantScopeValue(value: unknown): value is PermissionGrantScope {
  return value === 'turn' || value === 'session'
}
