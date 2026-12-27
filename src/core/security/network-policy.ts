/**
 * 网络访问策略纯逻辑（P6）：把域名白/黑名单、codex `.rules` 的 `network_rule`、
 * 请求级 header/path 规则与凭据代理/遮罩合到一起，给网络代理与审批层共用。
 *
 * 判定顺序：总开关 → 受管黑/白名单 → `.rules` network_rule → HTTP 规则 →
 * 配置白名单 / 预授权 → 未命中时按 `askOnMiss` 转审批或拒绝。
 *
 * @module dsc/core/security/network-policy
 */
import type { ManagedSecurityRequirements } from '../../contract/security.js'
import { domainPatternMatches, managedDomainRefusal } from './managed.js'
import { strictestDecision, type ExecPolicyDecision, type NetworkRuleDef, type NetworkRuleProtocol } from './rules.js'

export type NetworkPolicyAction = 'allow' | 'deny' | 'ask'

/** 一条请求级 HTTP 规则（P6：header / path 钩子，可由 `.rules`/配置/受管模板扩展）。 */
export interface HttpNetworkRuleDef {
  id: string
  /** 域名模式；缺省匹配所有主机。 */
  host?: string
  /** 允许/匹配的 HTTP 方法（大小写不敏感）；缺省全部。 */
  methods?: readonly string[]
  /** 路径前缀（`/api/`）；缺省全部。 */
  pathPrefix?: string
  /** 要求某个请求头存在且匹配正则。 */
  header?: { name: string; pattern?: string }
  action: NetworkPolicyAction
  reason?: string
}

export interface NetworkRequestFacts {
  host: string
  port: number
  protocol: NetworkRuleProtocol
  method: string
  /** 请求路径（含 query，可被脱敏后用于日志/规则）。 */
  path: string
  /** 已解析的请求头（键小写）。 */
  headers: Readonly<Record<string, string | string[] | undefined>>
  /** 调用归因（proxy-authorization / x-dsc-call-id）。 */
  callId?: string
}

export interface NetworkPolicyConfig {
  /** 网络总开关（关 = 全拒）。 */
  online: boolean
  /** 配置里的出网白名单（空 = 不允许任何域名，除非有显式规则/预授权）。 */
  allowlist: readonly string[]
  /** 受管域名白/黑名单。 */
  managed?: ManagedSecurityRequirements
  /** 受管配置解析问题；非空一律 fail-closed 拒绝网络。 */
  managedProblems?: readonly string[]
  /** `.rules` 目录解析问题；非空一律 fail-closed 拒绝网络。 */
  rulesProblems?: readonly string[]
  /** `.rules` 里的 network_rule（只按 host+protocol 精确匹配）。 */
  networkRules?: readonly NetworkRuleDef[]
  /** 请求级 header/path 规则。 */
  httpRules?: readonly HttpNetworkRuleDef[]
  /** 未命中时是否转人工审批（false → 直接拒）。 */
  askOnMiss?: boolean
  /** CONNECT 阶段已经批准/放行过的主机（请求级不再按主机白名单重复拦）。 */
  hostPreapproved?: boolean
}

export interface NetworkPolicyDecision {
  action: NetworkPolicyAction
  reason: string
  /** 命中的规则 id / 来源（日志与审计用）。 */
  rule?: string
  /** 是否命中受管约束（禁止审批放宽）。 */
  managed?: boolean
}

function headerValue(
  headers: Readonly<Record<string, string | string[] | undefined>>,
  name: string,
): string | undefined {
  const wanted = name.toLowerCase()
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== wanted) continue
    if (Array.isArray(value)) return value.join(', ')
    return value
  }
  return undefined
}

/** 请求级 HTTP 规则是否命中。 */
export function httpRuleMatches(rule: HttpNetworkRuleDef, facts: NetworkRequestFacts): boolean {
  if (rule.host !== undefined && !domainPatternMatches(rule.host, facts.host)) return false
  if (rule.methods !== undefined && rule.methods.length > 0) {
    const method = facts.method.toUpperCase()
    if (!rule.methods.some((item) => item.toUpperCase() === method)) return false
  }
  if (rule.pathPrefix !== undefined && rule.pathPrefix !== '') {
    if (!facts.path.startsWith(rule.pathPrefix)) return false
  }
  if (rule.header !== undefined) {
    const value = headerValue(facts.headers, rule.header.name)
    if (value === undefined) return false
    if (rule.header.pattern !== undefined && rule.header.pattern !== '') {
      try {
        if (!new RegExp(rule.header.pattern).test(value)) return false
      } catch {
        // 非法正则按不命中处理（坏规则不该放宽）
        return false
      }
    }
  }
  return true
}

const NETWORK_DECISION_RANK: Record<NetworkPolicyAction, number> = { allow: 0, ask: 1, deny: 2 }

function stricter(left: NetworkPolicyAction, right: NetworkPolicyAction): NetworkPolicyAction {
  return NETWORK_DECISION_RANK[right] > NETWORK_DECISION_RANK[left] ? right : left
}

function decisionFromRule(decision: ExecPolicyDecision): NetworkPolicyAction {
  if (decision === 'forbidden') return 'deny'
  if (decision === 'allow') return 'allow'
  return 'ask'
}

/** 主机是否命中配置白名单（沿用 sandbox policy 的同款语义：精确或 `*.` 子域）。 */
export function allowlistMatchesHost(host: string, list: readonly string[]): boolean {
  const name = host.trim().toLowerCase().replace(/\.+$/, '')
  if (name === '') return false
  for (const entry of list) {
    const clean = entry.trim().toLowerCase().replace(/\.+$/, '')
    if (clean === name) return true
    if (clean.startsWith('*.') && domainPatternMatches(clean, name)) return true
  }
  return false
}

/** 评估一次网络请求。纯函数，不碰网络/磁盘。 */
export function evaluateNetworkAccess(
  facts: NetworkRequestFacts,
  config: NetworkPolicyConfig,
): NetworkPolicyDecision {
  const host = facts.host.trim().toLowerCase().replace(/\.+$/, '')
  if (!config.online) return { action: 'deny', reason: '网络开关是关的（沙箱档位）', rule: 'network-off' }
  if ((config.managedProblems?.length ?? 0) > 0) {
    return {
      action: 'deny',
      reason: `受管安全配置无效（fail-closed）：${config.managedProblems!.join('；')}`,
      rule: 'managed-invalid',
      managed: true,
    }
  }
  if ((config.rulesProblems?.length ?? 0) > 0) {
    return {
      action: 'deny',
      reason: `网络规则配置无效（fail-closed）：${config.rulesProblems!.join('；')}`,
      rule: 'rules-invalid',
    }
  }

  if (config.managed !== undefined) {
    const refused = managedDomainRefusal(host, config.managed)
    if (refused !== null) return { action: 'deny', reason: refused, rule: 'managed-domain', managed: true }
  }

  // 1) `.rules` network_rule：host+protocol 精确匹配，最严决定胜出。
  let ruleAction: NetworkPolicyAction | null = null
  let ruleReason = ''
  let ruleId: string | undefined
  const netRules = (config.networkRules ?? []).filter(
    (rule) => rule.protocol === facts.protocol && rule.host.toLowerCase() === host,
  )
  if (netRules.length > 0) {
    let decision: ExecPolicyDecision = netRules[0]!.decision
    for (const rule of netRules.slice(1)) decision = strictestDecision(decision, rule.decision)
    ruleAction = decisionFromRule(decision)
    const first = netRules.find((rule) => rule.decision === decision) ?? netRules[0]!
    ruleReason = first.justification ?? `network_rule(${host}, ${facts.protocol}) → ${decision}`
    ruleId = `network_rule:${host}:${facts.protocol}`
    // CONNECT 阶段已经问过并批准的主机，内层解密请求不再重复问同一条 network_rule prompt。
    if (config.hostPreapproved === true && ruleAction === 'ask') ruleAction = null
  }

  // 2) 请求级 HTTP 规则（含 header/path）
  let httpAction: NetworkPolicyAction | null = null
  let httpReason = ''
  let httpId: string | undefined
  for (const rule of config.httpRules ?? []) {
    if (!httpRuleMatches(rule, facts)) continue
    if (httpAction === null || stricter(httpAction, rule.action) === rule.action) {
      httpAction = rule.action
      httpReason = rule.reason ?? `http rule ${rule.id} → ${rule.action}`
      httpId = rule.id
    }
  }

  const strictest = (actions: NetworkPolicyAction[]): NetworkPolicyAction =>
    actions.reduce<NetworkPolicyAction>((acc, item) => stricter(acc, item), 'allow')

  // 3) 白名单 / 预授权
  const list = config.allowlist
  const inAllowlist = allowlistMatchesHost(host, list)
  const hostAllowedByConfig = inAllowlist
  const hostAllowedByPreapproval = config.hostPreapproved === true

  // 规则明确拒绝/要求审批时先返回最严。
  const explicitRules = [ruleAction, httpAction].filter((item): item is NetworkPolicyAction => item !== null)
  if (explicitRules.length > 0) {
    const action = strictest(explicitRules)
    if (action === 'deny') {
      const denyRule = ruleAction === 'deny' ? ruleId : httpId
      return { action: 'deny', reason: ruleAction === 'deny' ? ruleReason : httpReason, ...(denyRule === undefined ? {} : { rule: denyRule }) }
    }
    if (action === 'ask') {
      return {
        action: 'ask',
        reason: ruleAction === 'ask' ? ruleReason : httpReason,
        ...(ruleId !== undefined && ruleAction === 'ask' ? { rule: ruleId } : {}),
        ...(httpId !== undefined && httpAction === 'ask' ? { rule: httpId } : {}),
      }
    }
    // 显式规则 allow（例如用户审批永久允许写入的 network_rule）生效，不再被配置白名单挡住；
    // 受管黑白名单已在最前面强制检查。
    return {
      action: 'allow',
      reason: ruleAction === 'allow' ? ruleReason : httpReason,
      ...(ruleId === undefined ? {} : { rule: ruleId }),
    }
  }

  if (hostAllowedByConfig || hostAllowedByPreapproval) return { action: 'allow', reason: '在白名单里' }

  const missReason =
    list.length === 0
      ? '出网白名单是空的（没有配置允许的域名）'
      : `域名 ${host} 不在出网白名单里（清单 ${String(list.length)} 项）`
  if (config.askOnMiss === true) return { action: 'ask', reason: missReason, rule: 'allowlist-miss' }
  return { action: 'deny', reason: missReason, rule: 'allowlist-miss' }
}

export const DEFAULT_SENSITIVE_HEADERS: readonly string[] = [
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'api-key',
  'x-auth-token',
  'x-access-token',
]

/** 日志用：把敏感请求头打码（保留键名，值替换为 `[redacted]`）。 */
export function maskSensitiveHeaders(
  headers: Readonly<Record<string, string | string[] | undefined>>,
  extraSensitive: readonly string[] = [],
): Record<string, string> {
  const masked: Record<string, string> = {}
  const sensitiveSet = new Set([...DEFAULT_SENSITIVE_HEADERS, ...extraSensitive].map((item) => item.toLowerCase()))
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue
    const lowered = key.toLowerCase()
    if (
      sensitiveSet.has(lowered) ||
      /(?:^|[-_])(?:auth|authorization|token|key|secret|cookie|credential|session)(?:$|[-_])/i.test(lowered)
    ) {
      masked[lowered] = '[redacted]'
      continue
    }
    // 常见凭据/密钥形状的值也遮一下（不依赖头名）
    const text = Array.isArray(value) ? value.join(', ') : String(value)
    masked[lowered] = /(?:bearer\s+\S+|basic\s+[A-Za-z0-9+/=]{8,}|sk-[A-Za-z0-9_-]{8,})/i.test(text)
      ? '[redacted]'
      : text
  }
  return masked
}

/** 一条凭据代理规则：匹配的主机注入指定请求头，可选先摘掉调用方自带的敏感头。 */
export interface CredentialBrokerEntry {
  host: string
  headers: Record<string, string>
  removeHeaders?: readonly string[]
}

export interface CredentialBrokerConfig {
  enabled?: boolean
  entries: readonly CredentialBrokerEntry[]
  /** 调用方自带的敏感头不在任何代理规则里时也摘掉（默认 false，避免破坏自带令牌的工具）。 */
  stripUnlistedCredentials?: boolean
  protectedHeaders?: readonly string[]
}

export interface BrokerResult {
  headers: Record<string, string>
  injected: boolean
  removed: string[]
  matchedHost?: string
}

/**
 * 凭据代理/遮罩：匹配主机时摘掉受保护头并注入托管凭据；未匹配时按配置决定是否摘除。
 * 注入值不会进日志（调用方用 maskSensitiveHeaders 打日志）。
 */
export function applyCredentialBroker(
  headers: Readonly<Record<string, string | string[] | undefined>>,
  host: string,
  config: CredentialBrokerConfig,
): BrokerResult {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue
    out[key] = Array.isArray(value) ? value.join(', ') : value
  }
  if (config.enabled === false) return { headers: out, injected: false, removed: [] }
  const protectedSet = new Set((config.protectedHeaders ?? DEFAULT_SENSITIVE_HEADERS).map((item) => item.toLowerCase()))
  const entry = config.entries.find((item) => domainPatternMatches(item.host, host) || item.host.toLowerCase() === host.toLowerCase())
  if (entry === undefined) {
    if (config.stripUnlistedCredentials !== true) return { headers: out, injected: false, removed: [] }
    const removed: string[] = []
    for (const key of Object.keys(out)) {
      if (protectedSet.has(key.toLowerCase())) {
        delete out[key]
        removed.push(key.toLowerCase())
      }
    }
    return { headers: out, injected: false, removed }
  }
  const removed: string[] = []
  const removeSet = new Set([...protectedSet, ...(entry.removeHeaders ?? []).map((item) => item.toLowerCase())])
  for (const key of Object.keys(out)) {
    if (removeSet.has(key.toLowerCase())) {
      delete out[key]
      removed.push(key.toLowerCase())
    }
  }
  for (const [key, value] of Object.entries(entry.headers)) out[key.toLowerCase()] = value
  return { headers: out, injected: true, removed, matchedHost: entry.host }
}

/** 从 Proxy-Authorization / x-dsc-call-id 解析调用归因。 */
export function parseCallAttribution(
  headers: Readonly<Record<string, string | string[] | undefined>>,
  resolveCallId?: (token: string) => string | undefined,
): string | undefined {
  const resolve = (token: string): string | undefined => {
    const trimmed = token.trim()
    if (trimmed === '') return undefined
    return resolveCallId === undefined ? trimmed : resolveCallId(trimmed)
  }
  const explicit = headerValue(headers, 'x-dsc-call-id')
  if (explicit !== undefined) {
    const found = resolve(explicit)
    if (found !== undefined) return found
  }
  const auth = headerValue(headers, 'proxy-authorization')
  if (auth === undefined) return undefined
  const basic = /^basic\s+([A-Za-z0-9+/=]+)$/i.exec(auth.trim())
  if (basic !== null) {
    try {
      const decoded = Buffer.from(basic[1]!, 'base64').toString('utf8')
      const index = decoded.indexOf(':')
      const user = index >= 0 ? decoded.slice(0, index) : decoded
      const pass = index >= 0 ? decoded.slice(index + 1) : ''
      // 约定：`call:<id>` 或 `<id>:`；两段都空则无归因。
      const token = user === 'call' ? pass : user !== '' ? user : pass
      const found = resolve(token)
      if (found !== undefined) return found
    } catch {
      // 坏 base64 当无归因
    }
  }
  const bearer = /^bearer\s+(.+)$/i.exec(auth.trim())
  if (bearer !== null) {
    const found = resolve(bearer[1]!)
    if (found !== undefined) return found
  }
  return undefined
}

/** 生成把调用归因带进代理的 URL（userinfo `call:<callId>`）。 */
export function proxyUrlWithCallId(baseUrl: string, callId: string): string {
  try {
    const url = new URL(baseUrl)
    url.username = 'call'
    url.password = callId
    return url.toString()
  } catch {
    return baseUrl
  }
}
