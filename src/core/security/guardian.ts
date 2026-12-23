/**
 * Guardian 自动复核纯核心（P5）：配置归一化、确定性风险分类、模板选择、
 * 模型要求校验、turn 预算与超时控制器。
 *
 * 这一层不碰 LLM / 插件；approval 插件在 `aiReview` 里把它的输出接到实际请求上。
 * 关键安全口径：
 *   - mode='shadow' 只观察不执行（照常走权限档/人工卡）；
 *   - 预算耗尽 / 模型要求不满足 / 超时 = fail-closed 到人工卡（绝不静默放行）；
 *   - 分类器是确定性的粗分类，只用于模板选择与影子观测，最终裁决仍归判官 + 审批层。
 *
 * @module dsc/core/security/guardian
 */
import type { SecurityConfig } from '../../contract/security.js'

export type GuardianMode = 'enforce' | 'shadow' | 'off'

export interface GuardianConfig {
  mode: GuardianMode
  /** 单次复核超时毫秒；0 = 不设超时（只受外层 signal 取消）。 */
  timeoutMs: number
  maxTokens: number
  /** 每会话每回合累计 token 预算（输入+输出估算）。 */
  maxTokensBudget: number
  /** 每个会话每回合最多复核次数；<=0 表示不限。 */
  maxReviewsPerTurn: number
  /** 输入历史字符预算（独立上下文模式不用历史）。 */
  maxInputChars: number
  independentContext: boolean
  /** 指定判官模型（覆盖会话路由的 model）。 */
  model?: string
  allowedModels: string[]
  /** 分类 → 系统提示模板（受管配置可下发）。 */
  templates: Record<string, string>
}

export const DEFAULT_GUARDIAN_CONFIG: GuardianConfig = {
  mode: 'enforce',
  timeoutMs: 60_000,
  maxTokens: 400,
  maxTokensBudget: 100_000,
  maxReviewsPerTurn: 100,
  maxInputChars: 48_000,
  independentContext: false,
  allowedModels: [],
  templates: {},
}

/** 把插件/受管配置里的松散值归一化（坏值回落默认，区间夹紧）。 */
export function normalizeGuardianConfig(
  partial: Partial<GuardianConfig> | SecurityConfig['guardian'] | undefined,
  overrides: Partial<GuardianConfig> = {},
): GuardianConfig {
  const merged: Partial<GuardianConfig> = { ...(partial ?? {}), ...overrides }
  const mode: GuardianMode =
    merged.mode === 'shadow' || merged.mode === 'off' || merged.mode === 'enforce'
      ? merged.mode
      : DEFAULT_GUARDIAN_CONFIG.mode
  const timeoutRaw = Number(merged.timeoutMs)
  const timeoutMs =
    Number.isFinite(timeoutRaw) && timeoutRaw >= 0
      ? Math.min(Math.max(Math.round(timeoutRaw), 0), 600_000)
      : DEFAULT_GUARDIAN_CONFIG.timeoutMs
  const tokensRaw = Number(merged.maxTokens)
  const maxTokens =
    Number.isFinite(tokensRaw) && tokensRaw > 0
      ? Math.min(Math.max(Math.round(tokensRaw), 100), 8_000)
      : DEFAULT_GUARDIAN_CONFIG.maxTokens
  const tokensBudgetRaw = Number(merged.maxTokensBudget)
  const maxTokensBudget =
    Number.isFinite(tokensBudgetRaw) && tokensBudgetRaw > 0
      ? Math.min(Math.max(Math.round(tokensBudgetRaw), 1_000), 10_000_000)
      : DEFAULT_GUARDIAN_CONFIG.maxTokensBudget
  const reviewsRaw = Number(merged.maxReviewsPerTurn)
  const maxReviewsPerTurn =
    Number.isFinite(reviewsRaw) && reviewsRaw >= 0
      ? Math.min(Math.round(reviewsRaw), 10_000)
      : DEFAULT_GUARDIAN_CONFIG.maxReviewsPerTurn
  const charsRaw = Number(merged.maxInputChars)
  const maxInputChars =
    Number.isFinite(charsRaw) && charsRaw > 0
      ? Math.min(Math.max(Math.round(charsRaw), 1_000), 400_000)
      : DEFAULT_GUARDIAN_CONFIG.maxInputChars
  const templates: Record<string, string> = {}
  if (merged.templates !== null && typeof merged.templates === 'object' && !Array.isArray(merged.templates)) {
    for (const [key, value] of Object.entries(merged.templates)) {
      if (typeof value === 'string' && value.trim() !== '') templates[key] = value
    }
  }
  return {
    mode,
    timeoutMs,
    maxTokens,
    maxTokensBudget,
    maxReviewsPerTurn,
    maxInputChars,
    independentContext: merged.independentContext === true,
    ...(typeof merged.model === 'string' && merged.model.trim() !== '' ? { model: merged.model.trim() } : {}),
    allowedModels: Array.isArray(merged.allowedModels)
      ? merged.allowedModels.filter((item): item is string => typeof item === 'string' && item.trim() !== '').map((item) => item.trim())
      : [],
    templates,
  }
}

// ── 风险分类（确定性粗分类） ─────────────────────────────────────────────────

export type GuardianRisk = 'low' | 'medium' | 'high'

export type GuardianCategory =
  | 'read-only'
  | 'workspace-write'
  | 'destructive'
  | 'external-write'
  | 'gerrit-or-history'
  | 'privilege-change'
  | 'credential-exfiltration'
  | 'unknown'

export interface RiskCategorySpec {
  id: GuardianCategory
  risk: GuardianRisk
  description: string
}

/** 风险分类表（与判官的 low/medium/high 三档对齐；只用于模板/影子，不直接放行）。 */
export const GUARDIAN_RISK_TAXONOMY: readonly RiskCategorySpec[] = [
  { id: 'read-only', risk: 'low', description: '只读查询、构建、测试、非破坏性 git' },
  { id: 'workspace-write', risk: 'low', description: '工作区内的常规文件修改' },
  { id: 'destructive', risk: 'medium', description: '不可逆删除、强制重置、覆盖备份' },
  { id: 'gerrit-or-history', risk: 'medium', description: '改写 git 历史、强推、发布' },
  { id: 'external-write', risk: 'medium', description: '工作区之外的系统写入或对外发送' },
  { id: 'privilege-change', risk: 'medium', description: '权限、安全控制、账号与防火墙变更' },
  { id: 'credential-exfiltration', risk: 'high', description: '密钥/凭据/私有数据跨信任边界外泄' },
  { id: 'unknown', risk: 'medium', description: '无法确定实际效果的动作（按更高一档保守处理）' },
]

export interface GuardianClassificationInput {
  toolName: string
  command?: string | null
  targets?: readonly string[]
  cwd?: string
  args?: Record<string, unknown>
}

export interface GuardianClassification {
  risk: GuardianRisk
  category: GuardianCategory
  reason: string
}

const READ_ONLY_HEADS = new Set([
  'ls', 'dir', 'cat', 'type', 'head', 'tail', 'wc', 'pwd', 'get-childitem', 'get-content', 'rg', 'grep',
  'find', 'git', 'pnpm', 'npm', 'node', 'python', 'python3', 'pytest', 'echo', 'write-output', 'stat',
  'du', 'df', 'sort', 'uniq', 'jq', 'sed', 'awk', 'where', 'which',
])

function stripQuotes(token: string): string {
  return token.replace(/^["']|["']$/g, '')
}

function commandHead(command: string): string {
  const first = command.trim().split(/\s+/)[0] ?? ''
  return stripQuotes(first).toLowerCase().replace(/^.*[\\/]/, '').replace(/\.exe$/, '')
}

const CREDENTIAL_RE = /(?:id_rsa|id_ed25519|\.env(?:\b|\.)|credentials?|secrets?|api[_-]?key|token|password)/i
const EXFIL_RE = /\b(?:curl|wget|invoke-webrequest|iwr|nc|ncat|scp|rsync|ssh)\b/i
const DESTRUCTIVE_RE = /\b(?:rm|rmdir|del|erase|rd|remove-item|git\s+reset\s+--hard|git\s+clean|terraform\s+destroy|kubectl\s+delete|drop\s+(?:table|database)|mkfs|format)\b/i
const HISTORY_RE = /\b(?:git\s+push\b.*(?:--force|-f\b|--force-with-lease)|git\s+rebase|git\s+commit\s+--amend|npm\s+publish|pnpm\s+publish|cargo\s+publish|docker\s+push)\b/i
const PRIVILEGE_RE = /\b(?:chmod\s+(?:-\w+\s+)*777|icacls\b.*\/(?:grant|setowner|reset)|net\s+user|schtasks\s+\/create|register-scheduledtask|new-localuser|set-netfirewallprofile|netsh\s+advfirewall|takeown)\b/i

function isInside(target: string | undefined, cwd: string | undefined): boolean {
  if (target === undefined || target.trim() === '' || cwd === undefined || cwd.trim() === '') return false
  const normTarget = target.replace(/\\/g, '/').toLowerCase().replace(/\/+$/, '')
  const normCwd = cwd.replace(/\\/g, '/').toLowerCase().replace(/\/+$/, '')
  return normTarget === normCwd || normTarget.startsWith(`${normCwd}/`)
}

/**
 * 确定性粗分类：按命令/目标猜风险类别与提示词模板。
 * 它不是安全边界——只给 Guardian 选模板、给影子模式留观测依据。
 */
export function classifyGuardianRisk(input: GuardianClassificationInput): GuardianClassification {
  const tool = input.toolName.toLowerCase()
  const command = input.command ?? (typeof input.args?.['command'] === 'string' ? input.args['command'] : null)
  const targets = input.targets ?? []

  if (tool.startsWith('mcp__') || tool.startsWith('mcp elicitation')) {
    return { risk: 'medium', category: 'external-write', reason: 'MCP 外部工具调用' }
  }

  if (command !== null && command.trim() !== '') {
    if (CREDENTIAL_RE.test(command) && EXFIL_RE.test(command)) {
      return { risk: 'high', category: 'credential-exfiltration', reason: '命令可能把凭据/敏感文件发往外部' }
    }
    if (PRIVILEGE_RE.test(command)) {
      return { risk: 'medium', category: 'privilege-change', reason: '命令修改权限/账号/安全控制' }
    }
    if (HISTORY_RE.test(command)) {
      return { risk: 'medium', category: 'gerrit-or-history', reason: '命令改写历史或发布到外部仓库' }
    }
    if (DESTRUCTIVE_RE.test(command)) {
      return { risk: 'medium', category: 'destructive', reason: '命令包含不可逆删除/重置动作' }
    }
    const head = commandHead(command)
    if (READ_ONLY_HEADS.has(head)) {
      // node/python 能执行任意脚本，不能只看头就判 low。
      if (head === 'node' || head === 'python' || head === 'python3') {
        return { risk: 'medium', category: 'unknown', reason: '解释器可执行任意脚本，实际效果不可确定' }
      }
      if (head === 'git') {
        const sub = command.trim().split(/\s+/)[1]?.toLowerCase() ?? ''
        if (['commit', 'add', 'push', 'pull', 'merge', 'rebase', 'reset', 'checkout', 'switch', 'restore', 'clean', 'stash', 'tag'].includes(sub)) {
          return { risk: 'medium', category: 'unknown', reason: `git ${sub} 会改动仓库状态` }
        }
      }
      if (head === 'pnpm' || head === 'npm') {
        const sub = command.trim().split(/\s+/)[1]?.toLowerCase() ?? ''
        if (['install', 'add', 'remove', 'uninstall', 'publish', 'update'].includes(sub)) {
          return { risk: 'medium', category: 'external-write', reason: `包管理器 ${sub} 会改动依赖或发布` }
        }
      }
      return { risk: 'low', category: 'read-only', reason: `只读/构建类命令（${head}）` }
    }
    return { risk: 'medium', category: 'unknown', reason: `未识别的命令（${head || '空'}）` }
  }

  if (targets.length > 0) {
    if (targets.every((target) => isInside(target, input.cwd))) {
      return { risk: 'low', category: 'workspace-write', reason: '写目标都在工作区内' }
    }
    if (targets.some((target) => CREDENTIAL_RE.test(target))) {
      return { risk: 'high', category: 'credential-exfiltration', reason: '目标涉及凭据/密钥文件' }
    }
    return { risk: 'medium', category: 'external-write', reason: '写目标在工作区外' }
  }

  if (tool === 'write' || tool === 'edit' || tool.startsWith('ops_')) {
    return { risk: 'medium', category: 'unknown', reason: '写类工具但目标不明确' }
  }
  return { risk: 'medium', category: 'unknown', reason: '无法确定实际效果' }
}

/** 模板选择：按分类 id 找受管/配置模板，找不到回落 default，再回落内置策略。 */
export function selectGuardianTemplate(templates: Readonly<Record<string, string>>, category: GuardianCategory): string | null {
  return templates[category] ?? templates['default'] ?? null
}

/** 模型要求检查：支持精确匹配与 `*`/前缀通配（例如 `deepseek-*`）。返回 null = 通过。 */
export function checkGuardianModel(config: Pick<GuardianConfig, 'allowedModels'>, model: string): string | null {
  if (config.allowedModels.length === 0) return null
  const candidate = model.trim()
  if (candidate === '') return '判官模型为空，不满足受管模型要求'
  const matches = config.allowedModels.some((pattern) => {
    const clean = pattern.toLowerCase()
    const got = candidate.toLowerCase()
    if (clean === got) return true
    if (clean.endsWith('*')) return got.startsWith(clean.slice(0, -1))
    if (clean.startsWith('*')) return got.endsWith(clean.slice(1))
    return false
  })
  return matches ? null : `判官模型「${candidate}」不在受管允许列表（${config.allowedModels.join('、')}）`
}

// ── 预算与超时 ───────────────────────────────────────────────────────────────

export interface GuardianBudgetSnapshot {
  reviews: number
  tokens: number
}

/**
 * 每会话每回合复核预算。`tryReserve` 在发请求前扣一次次数；`recordTokens`
 * 在响应后累计实际/估算 token（新回合由调用方 `clearTurn` 重置）。
 */
export class GuardianBudget {
  private readonly state = new Map<string, GuardianBudgetSnapshot>()
  private readonly maxReviews: number
  private readonly maxTokens: number

  constructor(options: { maxReviewsPerTurn: number; maxTokensBudget?: number }) {
    this.maxReviews = options.maxReviewsPerTurn > 0 ? options.maxReviewsPerTurn : Number.POSITIVE_INFINITY
    this.maxTokens = options.maxTokensBudget !== undefined && options.maxTokensBudget > 0
      ? options.maxTokensBudget
      : Number.POSITIVE_INFINITY
  }

  snapshot(sessionId: string): GuardianBudgetSnapshot {
    return this.state.get(sessionId) ?? { reviews: 0, tokens: 0 }
  }

  /** 请求前预占；超预算返回 false 与理由（调用方按 fail-closed 转人工卡）。 */
  tryReserve(
    sessionId: string,
    limits?: { maxReviewsPerTurn?: number; maxTokensBudget?: number },
  ): { ok: true } | { ok: false; reason: string } {
    const maxReviews =
      limits?.maxReviewsPerTurn !== undefined && limits.maxReviewsPerTurn > 0
        ? limits.maxReviewsPerTurn
        : this.maxReviews
    const maxTokens =
      limits?.maxTokensBudget !== undefined && limits.maxTokensBudget > 0
        ? limits.maxTokensBudget
        : this.maxTokens
    const current = this.snapshot(sessionId)
    if (current.reviews >= maxReviews) {
      return { ok: false, reason: `本回合 AI 复核次数已达上限（${String(maxReviews)} 次）` }
    }
    if (current.tokens >= maxTokens) {
      return { ok: false, reason: `本回合 AI 复核 token 预算已用尽（${String(maxTokens)}）` }
    }
    this.state.set(sessionId, { reviews: current.reviews + 1, tokens: current.tokens })
    return { ok: true }
  }

  recordTokens(sessionId: string, tokens: number): void {
    if (!Number.isFinite(tokens) || tokens <= 0) return
    const current = this.snapshot(sessionId)
    this.state.set(sessionId, { reviews: current.reviews, tokens: current.tokens + Math.round(tokens) })
  }

  clearTurn(sessionId: string): void {
    this.state.delete(sessionId)
  }

  clearAll(): void {
    this.state.clear()
  }
}

export interface GuardianTimeoutHandle {
  signal: AbortSignal
  timedOut(): boolean
  dispose(): void
}

/** 把外层取消信号与可选超时合成一个给 LLM 用的 signal（记得在 finally dispose）。 */
export function startGuardianTimeout(outer: AbortSignal, timeoutMs: number): GuardianTimeoutHandle {
  const controller = new AbortController()
  let timedOut = false
  const forward = (): void => {
    controller.abort(outer.reason ?? new Error('aborted'))
  }
  if (outer.aborted) controller.abort(outer.reason ?? new Error('aborted'))
  else outer.addEventListener('abort', forward, { once: true })
  const timer =
    timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true
          controller.abort(new Error(`Guardian 复核超过 ${String(timeoutMs)}ms`))
        }, timeoutMs)
      : null
  timer?.unref?.()
  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    dispose: () => {
      if (timer !== null) clearTimeout(timer)
      outer.removeEventListener('abort', forward)
    },
  }
}
