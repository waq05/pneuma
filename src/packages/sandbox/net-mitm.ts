/**
 * 受管网络代理（P6）：HTTP + HTTPS（CONNECT 内 MITM）代理。
 *
 * 能力：
 *   - 域名策略：在线开关、配置白名单、受管域名白/黑名单、`.rules` 的 `network_rule`、
 *     请求级 header/path 规则（都走 `core/security/network-policy.ts` 的纯判定）；
 *   - 审批流：策略判 ask 时调用 `ask(facts, reason)`；同意后放行（由调用方决定是否持久化规则）；
 *   - 请求钩子：`onRequest` 可改写/删除请求头或阻断/要求审批；
 *   - 凭据代理与遮罩：`broker` 对匹配主机摘除受保护头并注入凭据，日志用遮罩后的头；
 *   - 调用归因：从 `Proxy-Authorization` / `x-dsc-call-id` 解析 callId 进日志与 hooks；
 *   - 每次请求现读配置回调（规则热更新即时生效，无需重起代理）。
 *
 * 加密：CONNECT 用 `options.ca.leafFor(targetHost)` 的叶证书终止客户端 TLS，
 * 再用系统信任（或 `upstreamCa`）校验上游 TLS；不放松上游校验。
 *
 * @module dsc/packages/sandbox/net-mitm
 */
import {
  createServer as createHttpServer,
  request as httpRequest,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type Server,
  type ServerResponse,
} from 'node:http'
import { request as httpsRequest } from 'node:https'
import { isIP } from 'node:net'
import { posix } from 'node:path'
import { TLSSocket, createSecureContext } from 'node:tls'
import type { Duplex } from 'node:stream'
import type { ManagedSecurityRequirements } from '@pneuma/runtime/contract.js'
import type { NetworkRuleDef } from '@pneuma/runtime/core/security/rules.js'
import {
  applyCredentialBroker,
  evaluateNetworkAccess,
  maskSensitiveHeaders,
  parseCallAttribution,
  type CredentialBrokerConfig,
  type HttpNetworkRuleDef,
  type NetworkRequestFacts,
} from '@pneuma/runtime/core/security/network-policy.js'
import type { MitmCertificateAuthority } from './mitm-ca.js'

export interface MitmProxyLogEntry {
  at: number
  host: string
  port: number
  protocol: 'http' | 'https'
  method: string
  path: string
  callId?: string
  action: 'allow' | 'deny'
  why: string
  rule?: string
  status?: number
  /** 已遮罩的请求头（凭据/令牌替换为 [redacted]）。 */
  headers?: Record<string, string>
  hooked?: boolean
  brokerInjected?: boolean
}

export interface MitmRequestHookDecision {
  action: 'allow' | 'deny' | 'ask'
  reason?: string
  /** 要设置/覆盖的请求头；值为 null/undefined 表示删除。 */
  headers?: Record<string, string | null | undefined>
  /** 要删除的请求头名。 */
  removeHeaders?: string[]
}

export interface MitmProxyOptions {
  ca: MitmCertificateAuthority
  online: () => boolean
  allowlist: () => readonly string[]
  managed?: () => ManagedSecurityRequirements | undefined
  /** 受管配置解析问题（非空 fail-closed 拒绝全部网络请求）。 */
  managedProblems?: () => readonly string[]
  networkRules?: () => readonly NetworkRuleDef[]
  /** `.rules` 解析问题（非空 fail-closed 拒绝全部网络请求）。 */
  rulesProblems?: () => readonly string[]
  httpRules?: () => readonly HttpNetworkRuleDef[]
  /** 审批流：策略 ask 时调用；返回 allow 才放行。 */
  ask?: (facts: NetworkRequestFacts, reason: string) => Promise<'allow' | 'deny'>
  /** 每次最终放行/拒绝后的回调（审计、持久化 network_rule 用）。 */
  onDecision?: (facts: NetworkRequestFacts, decision: 'allow' | 'deny', source: 'policy' | 'approval' | 'hook', reason: string) => void
  /** 请求钩子（可改头 / 阻断 / 要求审批）。 */
  onRequest?: (facts: NetworkRequestFacts) => MitmRequestHookDecision | Promise<MitmRequestHookDecision>
  /** 凭据代理配置（现取，支持热更新）。 */
  broker?: CredentialBrokerConfig | (() => CredentialBrokerConfig)
  callIdOf?: (token: string) => string | undefined
  port?: number
  keep?: number
  /** 上游 TLS 额外信任 CA（测试/私有上游用；默认用系统信任）。 */
  upstreamCa?: string
  /** 上游 TLS 校验（默认 true；仅测试可关，绝不默认放松）。 */
  rejectUnauthorizedUpstream?: boolean
}

export interface MitmProxy {
  readonly port: number
  readonly url: string
  readonly caCertPem: string
  log(): readonly MitmProxyLogEntry[]
  close(): void
}

const LOOPBACK_HOST = '127.0.0.1'

function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')
}

function hostHeaderValue(host: string, port: number, protocol: 'http' | 'https'): string {
  const bracketed = host.includes(':') ? `[${host}]` : host
  const defaultPort = protocol === 'https' ? 443 : 80
  return port === defaultPort ? bracketed : `${bracketed}:${String(port)}`
}

/** 把请求路径归一化（解百分号编码 + 去掉点段）后再给策略/钩子与上游使用。 */
function normalizeRequestPath(raw: string): string | null {
  let url: URL
  try {
    url = new URL(raw, 'http://dsc.invalid')
  } catch {
    return null
  }
  let decoded = url.pathname
  try {
    decoded = decodeURIComponent(decoded)
  } catch {
    // 非法百分号编码保持原样
  }
  const normalized = posix.normalize(decoded === '' ? '/' : decoded)
  const pathname = normalized.startsWith('/') ? normalized : `/${normalized}`
  return `${pathname}${url.search}`
}

function parseAuthority(authority: string): { host: string; port: number } | null {
  const trimmed = authority.trim()
  const ipv6Match = /^\[([^\]]+)\]:(\d{1,5})$/.exec(trimmed)
  const index = ipv6Match === null ? trimmed.lastIndexOf(':') : -1
  const host = ipv6Match !== null ? normalizeHost(ipv6Match[1]!) : normalizeHost(index > 0 ? trimmed.slice(0, index) : '')
  const portText = ipv6Match !== null ? ipv6Match[2]! : index > 0 ? trimmed.slice(index + 1).trim() : ''
  if (host === '' || !/^\d{1,5}$/.test(portText)) return null
  const port = Number(portText)
  if (port < 1 || port > 65535) return null
  return { host, port }
}

function parseProxyTarget(
  rawUrl: string | undefined,
  hostHeader: string | undefined,
): { host: string; port: number; protocol: 'http' | 'https'; path: string } | null {
  if (rawUrl !== undefined && /^https?:\/\//i.test(rawUrl)) {
    try {
      const url = new URL(rawUrl)
      const protocol = url.protocol === 'https:' ? 'https' : 'http'
      const port = url.port !== '' ? Number(url.port) : protocol === 'https' ? 443 : 80
      const host = normalizeHost(url.hostname)
      if (host === '') return null
      const path = normalizeRequestPath(rawUrl)
      if (path === null) return null
      return { host, port, protocol, path }
    } catch {
      return null
    }
  }
  // 相对形式（TLS 内或透明代理）：按 Host 头判
  if (hostHeader === undefined || hostHeader.trim() === '') return null
  const parsed = parseAuthority(hostHeader)
  let host: string
  let port: number
  if (parsed !== null) {
    host = parsed.host
    port = parsed.port
  } else {
    host = normalizeHost(hostHeader)
    port = 80
  }
  if (host === '') return null
  const path = normalizeRequestPath(rawUrl ?? '/')
  if (path === null) return null
  return { host, port, protocol: 'http', path }
}

function headerText(headers: IncomingMessage['headers'], name: string): string | undefined {
  const value = headers[name]
  if (Array.isArray(value)) return value.join(', ')
  return value
}

function writeDenied(res: ServerResponse, message: string): void {
  if (!res.headersSent) {
    res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
  }
  res.end(`dsc 沙箱代理：${message}`)
}

interface DecryptedMeta {
  host: string
  port: number
  protocol: 'https'
  preapproved: boolean
  callId?: string
}

export function createMitmProxy(options: MitmProxyOptions): Promise<MitmProxy> {
  const keep = options.keep ?? 100
  const logBuffer: MitmProxyLogEntry[] = []
  const sockets = new Set<Duplex>()
  const tlsMeta = new WeakMap<object, DecryptedMeta>()
  let proxyPort = 0
  let proxyUrl = ''
  let closed = false

  const record = (entry: MitmProxyLogEntry): void => {
    logBuffer.push(entry)
    if (logBuffer.length > keep) logBuffer.shift()
  }
  const notify = (
    facts: NetworkRequestFacts,
    decision: 'allow' | 'deny',
    source: 'policy' | 'approval' | 'hook',
    reason: string,
  ): void => {
    try {
      // 传给审计/持久化消费者的头一律先遮罩，避免把 Authorization/Cookie/自定义令牌落盘。
      options.onDecision?.({ ...facts, headers: maskSensitiveHeaders(facts.headers) }, decision, source, reason)
    } catch {
      // 回调失败不影响代理本身
    }
  }

  const brokerOf = (): CredentialBrokerConfig | undefined => {
    if (options.broker === undefined) return undefined
    return typeof options.broker === 'function' ? options.broker() : options.broker
  }
  const upstreamReject = options.rejectUnauthorizedUpstream !== false

  const handleRequest = async (
    req: IncomingMessage,
    res: ServerResponse,
    target: { host: string; port: number; protocol: 'http' | 'https'; path: string; preapproved: boolean; callId?: string },
  ): Promise<void> => {
    const callId = target.callId ?? parseCallAttribution(req.headers, options.callIdOf)
    const facts: NetworkRequestFacts = {
      host: target.host,
      port: target.port,
      protocol: target.protocol === 'https' ? 'https' : 'http',
      method: req.method ?? 'GET',
      path: target.path,
      headers: req.headers,
      ...(callId === undefined ? {} : { callId }),
    }
    const policyConfig = {
      online: options.online(),
      allowlist: options.allowlist(),
      managed: options.managed?.(),
      managedProblems: options.managedProblems?.(),
      networkRules: options.networkRules?.(),
      rulesProblems: options.rulesProblems?.(),
      httpRules: options.httpRules?.(),
      askOnMiss: options.ask !== undefined,
      hostPreapproved: target.preapproved,
    }
    let decision = evaluateNetworkAccess(facts, policyConfig)
    let source: 'policy' | 'approval' | 'hook' = 'policy'
    let why = decision.reason
    if (decision.action === 'ask') {
      if (options.ask === undefined) {
        writeDenied(res, `${decision.reason}（没有审批通道）`)
        record({
          at: Date.now(),
          host: facts.host,
          port: facts.port,
          protocol: facts.protocol === 'https' ? 'https' : 'http',
          method: facts.method,
          path: facts.path,
          ...(callId === undefined ? {} : { callId }),
          action: 'deny',
          why: decision.reason,
          ...(decision.rule === undefined ? {} : { rule: decision.rule }),
          headers: maskSensitiveHeaders(req.headers),
        })
        notify(facts, 'deny', 'policy', decision.reason)
        return
      }
      let approved: 'allow' | 'deny' = 'deny'
      try {
        approved = await options.ask(facts, decision.reason)
      } catch (error) {
        approved = 'deny'
        why = `${decision.reason}（审批失败：${error instanceof Error ? error.message : String(error)}）`
      }
      if (approved !== 'allow') {
        writeDenied(res, why)
        record({
          at: Date.now(),
          host: facts.host,
          port: facts.port,
          protocol: facts.protocol === 'https' ? 'https' : 'http',
          method: facts.method,
          path: facts.path,
          ...(callId === undefined ? {} : { callId }),
          action: 'deny',
          why: why || '审批拒绝',
          ...(decision.rule === undefined ? {} : { rule: decision.rule }),
          headers: maskSensitiveHeaders(req.headers),
        })
        notify(facts, 'deny', 'approval', why || '审批拒绝')
        return
      }
      source = 'approval'
      target.preapproved = true
      decision = { action: 'allow', reason: decision.reason }
    } else if (decision.action === 'deny') {
      writeDenied(res, decision.reason)
      record({
        at: Date.now(),
        host: facts.host,
        port: facts.port,
        protocol: facts.protocol === 'https' ? 'https' : 'http',
        method: facts.method,
        path: facts.path,
        ...(callId === undefined ? {} : { callId }),
        action: 'deny',
        why: decision.reason,
        ...(decision.rule === undefined ? {} : { rule: decision.rule }),
        headers: maskSensitiveHeaders(req.headers),
      })
      notify(facts, 'deny', source, decision.reason)
      return
    }

    // 请求级钩子：改头/阻断/要求审批
    const outbound: Record<string, string | string[] | undefined> = {}
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined) continue
      const lowered = key.toLowerCase()
      if (lowered === 'proxy-connection' || lowered === 'proxy-authorization') continue
      outbound[lowered] = value
    }
    let hooked = false
    if (options.onRequest !== undefined) {
      let result: MitmRequestHookDecision
      try {
        result = await options.onRequest(facts)
      } catch (error) {
        result = { action: 'deny', reason: `请求钩子抛错：${error instanceof Error ? error.message : String(error)}` }
      }
      if (result.action === 'deny') {
        writeDenied(res, result.reason ?? '请求钩子拒绝')
        record({
          at: Date.now(),
          host: facts.host,
          port: facts.port,
          protocol: facts.protocol === 'https' ? 'https' : 'http',
          method: facts.method,
          path: facts.path,
          ...(callId === undefined ? {} : { callId }),
          action: 'deny',
          why: result.reason ?? '请求钩子拒绝',
          rule: 'request-hook',
          hooked: true,
          headers: maskSensitiveHeaders(req.headers),
        })
        notify(facts, 'deny', 'hook', result.reason ?? '请求钩子拒绝')
        return
      }
      if (result.action === 'ask') {
        const askReason = result.reason ?? '请求钩子要求人工确认'
        if (options.ask === undefined) {
          writeDenied(res, askReason)
          record({
            at: Date.now(),
            host: facts.host,
            port: facts.port,
            protocol: facts.protocol === 'https' ? 'https' : 'http',
            method: facts.method,
            path: facts.path,
            ...(callId === undefined ? {} : { callId }),
            action: 'deny',
            why: `${askReason}（没有审批通道）`,
            rule: 'request-hook-ask',
            hooked: true,
            headers: maskSensitiveHeaders(req.headers),
          })
          notify(facts, 'deny', 'hook', askReason)
          return
        }
        let approved: 'allow' | 'deny' = 'deny'
        let askFailure = ''
        try {
          approved = await options.ask(facts, askReason)
        } catch (error) {
          askFailure = `审批失败：${error instanceof Error ? error.message : String(error)}`
        }
        if (approved !== 'allow') {
          const whyDeny = askFailure === '' ? askReason : `${askReason}（${askFailure}）`
          writeDenied(res, whyDeny)
          record({
            at: Date.now(),
            host: facts.host,
            port: facts.port,
            protocol: facts.protocol === 'https' ? 'https' : 'http',
            method: facts.method,
            path: facts.path,
            ...(callId === undefined ? {} : { callId }),
            action: 'deny',
            why: whyDeny,
            rule: 'request-hook-ask',
            hooked: true,
            headers: maskSensitiveHeaders(req.headers),
          })
          notify(facts, 'deny', 'approval', whyDeny)
          return
        }
        source = 'approval'
      }
      for (const key of result.removeHeaders ?? []) delete outbound[key.toLowerCase()]
      for (const [key, value] of Object.entries(result.headers ?? {})) {
        const lowered = key.toLowerCase()
        if (value === null || value === undefined) delete outbound[lowered]
        else outbound[lowered] = value
      }
      hooked = true
    }

    // 凭据代理：只对匹配主机注入，日志始终遮罩
    let brokerInjected = false
    const broker = brokerOf()
    const brokerSensitive: string[] = []
    if (broker !== undefined) {
      for (const entry of broker.entries) for (const key of Object.keys(entry.headers)) brokerSensitive.push(key)
      for (const key of broker.protectedHeaders ?? []) brokerSensitive.push(key)
      const applied = applyCredentialBroker(outbound, facts.host, broker)
      brokerInjected = applied.injected
      for (const key of Object.keys(outbound)) delete outbound[key]
      for (const [key, value] of Object.entries(applied.headers)) outbound[key] = value
    }
    // 强制重写 Host 为目标主机，防止客户端 Host/绝对 URI 做域名前置。
    outbound['host'] = hostHeaderValue(
      facts.host,
      facts.port,
      facts.protocol === 'https' ? 'https' : 'http',
    )
    const maskedHeaders = maskSensitiveHeaders(outbound, brokerSensitive)

    const requestFn = facts.protocol === 'https' ? httpsRequest : httpRequest
    const startedAt = Date.now()
    await new Promise<void>((resolveDone) => {
      let settled = false
      const finish = (): void => {
        if (settled) return
        settled = true
        resolveDone()
      }
      const upstream = requestFn(
        {
          host: facts.host,
          port: facts.port,
          path: facts.path,
          method: facts.method,
          headers: outbound,
          ...(facts.protocol === 'https'
            ? {
                rejectUnauthorized: upstreamReject,
                ...(isIP(facts.host) === 0 ? { servername: facts.host } : {}),
                ...(options.upstreamCa === undefined ? {} : { ca: options.upstreamCa }),
              }
            : {}),
        },
        (upstreamRes) => {
          const failResponse = (): void => {
            if (!res.destroyed) res.destroy()
            finish()
          }
          upstreamRes.on('error', failResponse)
          upstreamRes.on('aborted', failResponse)
          res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers)
          upstreamRes.pipe(res)
          upstreamRes.on('end', () => {
            record({
              at: startedAt,
              host: facts.host,
              port: facts.port,
              protocol: facts.protocol === 'https' ? 'https' : 'http',
              method: facts.method,
              path: facts.path,
              ...(callId === undefined ? {} : { callId }),
              action: 'allow',
              why: decision.reason,
              status: upstreamRes.statusCode,
              headers: maskedHeaders,
              ...(hooked ? { hooked: true } : {}),
              ...(brokerInjected ? { brokerInjected: true } : {}),
              ...(source === 'approval' ? { rule: 'approval' } : {}),
            })
            notify(facts, 'allow', source, decision.reason)
            finish()
          })
        },
      )
      upstream.on('error', (error: Error) => {
        if (!res.headersSent) res.writeHead(502).end(`dsc 沙箱代理：连不上 ${facts.host}:${String(facts.port)}（${error.message}）`)
        else res.destroy()
        record({
          at: startedAt,
          host: facts.host,
          port: facts.port,
          protocol: facts.protocol === 'https' ? 'https' : 'http',
          method: facts.method,
          path: facts.path,
          ...(callId === undefined ? {} : { callId }),
          action: 'deny',
          why: `上游错误：${error.message}`,
          status: 502,
          headers: maskedHeaders,
        })
        notify(facts, 'deny', source, `上游错误：${error.message}`)
        finish()
      })
      res.on('close', () => {
        if (!res.writableEnded) upstream.destroy()
        if (!settled) finish()
      })
      req.on('error', () => {
        upstream.destroy()
        finish()
      })
      req.pipe(upstream)
    })
  }

  // 解密后的 HTTP 解析器：不直接 listen，由 CONNECT 里的 TLSSocket emit('connection') 喂进来。
  const decryptedServer: Server = createHttpServer((req, res) => {
    const meta = tlsMeta.get(req.socket)
    if (meta === undefined) {
      writeDenied(res, '解密后的请求缺少 CONNECT 目标归属')
      return
    }
    const hostHeader = headerText(req.headers, 'host')
    if (hostHeader !== undefined && hostHeader.trim() !== '') {
      const hostOnly = parseAuthority(hostHeader)?.host ?? normalizeHost(hostHeader)
      if (hostOnly !== meta.host) {
        writeDenied(res, `Host 头（${hostOnly}）与 CONNECT 目标（${meta.host}）不一致`)
        return
      }
    }
    if (req.url !== undefined && /^https?:\/\//i.test(req.url)) {
      try {
        const absolute = new URL(req.url)
        if (normalizeHost(absolute.hostname) !== meta.host) {
          writeDenied(res, '绝对 URI 主机与 CONNECT 目标不一致')
          return
        }
      } catch {
        writeDenied(res, '绝对 URI 无法解析')
        return
      }
    }
    const path = normalizeRequestPath(req.url ?? '/')
    if (path === null) {
      writeDenied(res, '请求路径无法解析')
      return
    }
    // 请求级路径/头规则已在 CONNECT 做了主机级放行；这里用 hostPreapproved=true，
    // 但仍会跑 managed/networkRule/httpRule 与 ask。
    void handleRequest(req, res, {
      host: meta.host,
      port: meta.port,
      protocol: 'https',
      path,
      preapproved: true,
      ...(meta.callId === undefined ? {} : { callId: meta.callId }),
    }).catch((error: unknown) => {
      if (!res.headersSent) writeDenied(res, `代理内部错误：${error instanceof Error ? error.message : String(error)}`)
      else res.destroy()
    })
  })

  const proxyServer: Server = createHttpServer((req, res) => {
    const target = parseProxyTarget(req.url, headerText(req.headers, 'host'))
    if (target === null) {
      writeDenied(res, '认不出目标主机')
      return
    }
    void handleRequest(req, res, { ...target, preapproved: false }).catch((error: unknown) => {
      if (!res.headersSent) writeDenied(res, `代理内部错误：${error instanceof Error ? error.message : String(error)}`)
      else res.destroy()
    })
  })

  proxyServer.on('connect', (req: IncomingMessage, clientSocket: Duplex, head: Buffer) => {
    const parsed = parseAuthority(req.url ?? '')
    if (parsed === null) {
      clientSocket.write('HTTP/1.1 400 Bad Request\r\n\r\n')
      clientSocket.destroy()
      return
    }
    const callId = parseCallAttribution(req.headers, options.callIdOf)
    const facts: NetworkRequestFacts = {
      host: parsed.host,
      port: parsed.port,
      protocol: 'https',
      method: 'CONNECT',
      path: '',
      headers: req.headers,
      ...(callId === undefined ? {} : { callId }),
    }
    void (async () => {
      const decision = evaluateNetworkAccess(facts, {
        online: options.online(),
        allowlist: options.allowlist(),
        managed: options.managed?.(),
        managedProblems: options.managedProblems?.(),
        networkRules: options.networkRules?.(),
        rulesProblems: options.rulesProblems?.(),
        httpRules: options.httpRules?.(),
        askOnMiss: options.ask !== undefined,
      })
      let allowed = decision.action === 'allow'
      let why = decision.reason
      let source: 'policy' | 'approval' | 'hook' = 'policy'
      if (decision.action === 'ask') {
        if (options.ask === undefined) {
          allowed = false
        } else {
          let approved: 'allow' | 'deny' = 'deny'
          let approvalFailed = false
          try {
            approved = await options.ask(facts, decision.reason)
          } catch (error) {
            approvalFailed = true
            why = `${decision.reason}（审批失败：${error instanceof Error ? error.message : String(error)}）`
          }
          if (approved === 'allow') {
            allowed = true
            source = 'approval'
          } else {
            allowed = false
            if (!approvalFailed) why = decision.reason
          }
        }
      }
      if (!allowed) {
        const body = `dsc 沙箱代理：${parsed.host} 被阻断 —— ${why}`
        clientSocket.write(
          `HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain; charset=utf-8\r\ncontent-length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
        )
        clientSocket.end()
        record({
          at: Date.now(),
          host: parsed.host,
          port: parsed.port,
          protocol: 'https',
          method: 'CONNECT',
          path: '',
          ...(callId === undefined ? {} : { callId }),
          action: 'deny',
          why,
          ...(decision.rule === undefined ? {} : { rule: decision.rule }),
          headers: maskSensitiveHeaders(req.headers),
        })
        notify(facts, 'deny', source, why)
        return
      }
      let leaf
      try {
        leaf = options.ca.leafFor(parsed.host)
      } catch (error) {
        const body = `dsc 沙箱代理：签发叶证书失败（${error instanceof Error ? error.message : String(error)}）`
        clientSocket.write(`HTTP/1.1 502 Bad Gateway\r\ncontent-length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
        clientSocket.end()
        return
      }
      clientSocket.write('HTTP/1.1 200 Connection established\r\n\r\n')
      if (head.length > 0) clientSocket.unshift(head)
      let secureContext
      try {
        secureContext = createSecureContext({ key: leaf.keyPem, cert: leaf.certPem })
      } catch (error) {
        clientSocket.destroy()
        record({
          at: Date.now(),
          host: parsed.host,
          port: parsed.port,
          protocol: 'https',
          method: 'CONNECT',
          path: '',
          ...(callId === undefined ? {} : { callId }),
          action: 'deny',
          why: `TLS 上下文创建失败：${error instanceof Error ? error.message : String(error)}`,
          headers: maskSensitiveHeaders(req.headers),
        })
        return
      }
      const tlsSocket = new TLSSocket(clientSocket as never, {
        isServer: true,
        secureContext,
        ALPNProtocols: ['http/1.1'],
      })
      tlsMeta.set(tlsSocket, {
        host: parsed.host,
        port: parsed.port,
        protocol: 'https',
        preapproved: true,
        ...(callId === undefined ? {} : { callId }),
      })
      sockets.add(tlsSocket)
      tlsSocket.on('close', () => sockets.delete(tlsSocket))
      tlsSocket.on('error', () => {
        clientSocket.destroy()
      })
      tlsSocket.once('secure', () => {
        record({
          at: Date.now(),
          host: parsed.host,
          port: parsed.port,
          protocol: 'https',
          method: 'CONNECT',
          path: '',
          ...(callId === undefined ? {} : { callId }),
          action: 'allow',
          why: why || 'CONNECT 放行',
          headers: maskSensitiveHeaders(req.headers),
          ...(source === 'approval' ? { rule: 'approval' } : {}),
        })
        notify(facts, 'allow', source, why || 'CONNECT 放行')
      })
      // 让共享的 HTTP 解析器接管这个已解密的 socket
      decryptedServer.emit('connection', tlsSocket)
    })().catch((error: unknown) => {
      const body = `dsc 沙箱代理：CONNECT 处理失败（${error instanceof Error ? error.message : String(error)}）`
      try {
        if (!clientSocket.destroyed) {
          clientSocket.write(`HTTP/1.1 502 Bad Gateway\r\ncontent-length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
          clientSocket.end()
        }
      } catch {
        // 已断开
      }
    })
  })

  return new Promise<MitmProxy>((resolvePromise, rejectPromise) => {
    proxyServer.once('error', rejectPromise)
    proxyServer.listen(options.port ?? 0, LOOPBACK_HOST, () => {
      const address = proxyServer.address()
      proxyPort = typeof address === 'object' && address !== null ? address.port : 0
      proxyUrl = `http://${LOOPBACK_HOST}:${String(proxyPort)}`
      resolvePromise({
        port: proxyPort,
        url: proxyUrl,
        caCertPem: options.ca.certPem,
        log: () => [...logBuffer],
        close: () => {
          if (closed) return
          closed = true
          for (const socket of sockets) socket.destroy()
          sockets.clear()
          proxyServer.closeAllConnections?.()
          proxyServer.close()
          decryptedServer.closeAllConnections?.()
        },
      })
    })
  })
}

/** 给子进程注入的代理环境变量（含每个调用的归因 URL 生成器）。 */
export function mitmProxyEnv(url: string): Record<string, string> {
  return {
    HTTP_PROXY: url,
    HTTPS_PROXY: url,
    http_proxy: url,
    https_proxy: url,
    ALL_PROXY: url,
    all_proxy: url,
    NO_PROXY: '',
    no_proxy: '',
  }
}
