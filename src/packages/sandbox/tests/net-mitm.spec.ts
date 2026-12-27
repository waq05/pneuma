/**
 * P6：MITM CA 生成与受管网络代理（HTTP 拦截、HTTPS CONNECT MITM、审批流、请求钩子、
 * 凭据代理/遮罩、调用归因、日志实时策略）。
 *
 * @module dsc/packages/sandbox/tests/net-mitm
 */
import { X509Certificate } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request as httpRequest, createServer as createHttpServer, type Server } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connect as tlsConnect } from 'node:tls'
import { afterEach, describe, expect, test } from 'vitest'
import type { NetworkRequestFacts } from '../../../core/security/network-policy.js'
import {
  createMitmCertificateAuthority,
  loadOrCreateMitmCertificateAuthority,
  parseCertificate,
  type MitmCertificateAuthority,
} from '../mitm-ca.js'
import { createMitmProxy, type MitmProxy } from '../net-mitm.js'

const dirs: string[] = []
const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    try {
      await fn()
    } catch {
      // 清理失败不掩盖断言
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function listen(server: Server | ReturnType<typeof createHttpsServer>): Promise<number> {
  return new Promise((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      resolvePromise(typeof address === 'object' && address !== null ? address.port : 0)
    })
  })
}

function closeServer(server: Server | ReturnType<typeof createHttpsServer>): Promise<void> {
  return new Promise((resolvePromise) => server.close(() => resolvePromise()))
}

function requestViaProxy(
  proxy: MitmProxy,
  url: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port: proxy.port,
        method: 'GET',
        path: url,
        headers,
        agent: false,
      },
      (res) => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', (chunk: string) => {
          body += chunk
        })
        res.on('end', () => resolvePromise({ status: res.statusCode ?? 0, body }))
      },
    )
    req.on('error', rejectPromise)
    req.end()
  })
}

describe('MITM 证书', () => {
  test('CA 自签带 CA 约束，叶证书由 CA 签名并覆盖 SAN', () => {
    const ca = createMitmCertificateAuthority()
    const caCert = parseCertificate(ca.certPem)
    expect(caCert.ca).toBe(true)
    const leaf = ca.leafFor('localhost')
    const leafCert = parseCertificate(leaf.certPem)
    expect(leafCert.ca).toBe(false)
    expect(leafCert.verify(caCert.publicKey)).toBe(true)
    expect(leafCert.checkHost('localhost')).toBeTruthy()
    // 同一个主机会缓存复用
    expect(ca.leafFor('localhost').certPem).toBe(leaf.certPem)
    // IP SAN（IPv4 与 IPv6）
    const ipLeaf = ca.leafFor('127.0.0.1')
    expect(parseCertificate(ipLeaf.certPem).checkIP('127.0.0.1')).toBeTruthy()
    const ipv6Leaf = ca.leafFor('::1')
    const ipv6Cert = parseCertificate(ipv6Leaf.certPem)
    expect(ipv6Cert.subjectAltName).toContain('IP Address:0:0:0:0:0:0:0:1')
    expect(ipv6Cert.checkIP('::1')).toBeTruthy()
  })

  test('TLS 握手可用：客户端信任 CA 后能校验证书', async () => {
    const ca = createMitmCertificateAuthority()
    const leaf = ca.leafFor('localhost')
    const server = createHttpsServer({ key: leaf.keyPem, cert: leaf.certPem }, (_req, res) => {
      res.end('hello-tls')
    })
    const port = await listen(server)
    cleanups.push(() => closeServer(server))
    const result = await new Promise<{ authorized: boolean; data: string }>((resolvePromise, rejectPromise) => {
      const socket = tlsConnect({ host: '127.0.0.1', port, servername: 'localhost', ca: ca.certPem }, () => {
        socket.write('GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n')
      })
      let data = ''
      socket.setEncoding('utf8')
      socket.on('data', (chunk: string) => {
        data += chunk
      })
      socket.on('error', rejectPromise)
      socket.on('end', () => resolvePromise({ authorized: socket.authorized, data }))
    })
    expect(result.authorized).toBe(true)
    expect(result.data).toContain('hello-tls')
  })

  test('落盘 CA：首次创建、再次复用、坏文件重建、私钥权限收紧', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsc-mitm-ca-'))
    dirs.push(dir)
    const first = loadOrCreateMitmCertificateAuthority({ dir })
    expect(first.created).toBe(true)
    expect(first.trustEnv.NODE_EXTRA_CA_CERTS).toBe(first.certPath)
    const second = loadOrCreateMitmCertificateAuthority({ dir })
    expect(second.created).toBe(false)
    expect(second.certPem).toBe(first.certPem)
    // 生成的叶证书能通过 CA 验证
    const leaf = parseCertificate(second.leafFor('api.example.com').certPem)
    expect(leaf.verify(new X509Certificate(second.certPem).publicKey)).toBe(true)
    expect(readFileSync(first.keyPath, 'utf8')).toContain('PRIVATE KEY')
    // 写坏证书文件 → 重建
    writeFileSync(first.certPath, 'not a cert', 'utf8')
    const third = loadOrCreateMitmCertificateAuthority({ dir })
    expect(third.created).toBe(true)
    expect(third.certPem).not.toBe(first.certPem)
  })
})

describe('受管网络代理（HTTP）', () => {
  test('放行 + 请求钩子改头 + 凭据代理注入/遮罩日志 + 调用归因', async () => {
    const upstream = createHttpServer((req, res) => {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ url: req.url, method: req.method, headers: req.headers }))
    })
    const upstreamPort = await listen(upstream)
    cleanups.push(() => closeServer(upstream))

    const decisions: Array<{ action: string; source: string }> = []
    const proxy = await createMitmProxy({
      ca: createMitmCertificateAuthority(),
      online: () => true,
      allowlist: () => ['127.0.0.1'],
      onRequest: (facts) => ({
        action: 'allow',
        headers: { 'x-hooked': facts.callId ?? 'none' },
      }),
      broker: {
        entries: [{ host: '127.0.0.1', headers: { Authorization: 'Bearer broker-token' } }],
      },
      onDecision: (_facts, decision, source) => decisions.push({ action: decision, source }),
    })
    cleanups.push(() => proxy.close())

    const callAuth = Buffer.from('call:turn-1').toString('base64')
    const response = await requestViaProxy(proxy, `http://127.0.0.1:${String(upstreamPort)}/hello?x=1`, {
      'Proxy-Authorization': `Basic ${callAuth}`,
      Authorization: 'Bearer caller-token',
    })
    expect(response.status).toBe(200)
    const seen = JSON.parse(response.body) as { url: string; method: string; headers: Record<string, string> }
    expect(seen.url).toBe('/hello?x=1')
    expect(seen.headers['authorization']).toBe('Bearer broker-token')
    expect(seen.headers['x-hooked']).toBe('turn-1')
    expect(seen.headers['proxy-authorization']).toBeUndefined()

    const logs = proxy.log()
    const allowed = logs.find((entry) => entry.action === 'allow' && entry.method === 'GET')
    expect(allowed).toBeDefined()
    expect(allowed?.callId).toBe('turn-1')
    expect(allowed?.brokerInjected).toBe(true)
    expect(allowed?.headers?.['authorization']).toBe('[redacted]')
    expect(allowed?.hooked).toBe(true)
    expect(decisions).toEqual(expect.arrayContaining([{ action: 'allow', source: 'policy' }]))
  })

  test('审查修复：路径归一化绕过受阻、Host 被强制重写、broker 自定义头也打码', async () => {
    const upstream = createHttpServer((req, res) => {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ url: req.url, host: req.headers.host, key: req.headers['x-goog-api-key'] }))
    })
    const upstreamPort = await listen(upstream)
    cleanups.push(() => closeServer(upstream))
    const proxy = await createMitmProxy({
      ca: createMitmCertificateAuthority(),
      online: () => true,
      allowlist: () => ['127.0.0.1'],
      broker: {
        entries: [{ host: '127.0.0.1', headers: { 'x-goog-api-key': 'opaque-broker-secret' } }],
      },
      httpRules: () => [{ id: 'deny-secret', pathPrefix: '/secret', action: 'deny' }],
    })
    cleanups.push(() => proxy.close())
    const blocked = await requestViaProxy(proxy, `http://127.0.0.1:${String(upstreamPort)}/a/../%73ecret/x`, {
      Host: 'evil.test',
    })
    expect(blocked.status).toBe(403)
    const allowed = await requestViaProxy(proxy, `http://127.0.0.1:${String(upstreamPort)}/ok`, {
      Host: 'evil.test',
    })
    expect(allowed.status).toBe(200)
    const seen = JSON.parse(allowed.body) as { url: string; host: string; key: string }
    expect(seen.url).toBe('/ok')
    expect(seen.host).toBe(`127.0.0.1:${String(upstreamPort)}`)
    expect(seen.key).toBe('opaque-broker-secret')
    const allowLog = proxy.log().filter((entry) => entry.action === 'allow').at(-1)
    expect(allowLog?.headers?.['x-goog-api-key']).toBe('[redacted]')
    const deniedLog = proxy.log().find((entry) => entry.action === 'deny')
    expect(deniedLog?.why).toContain('deny-secret')
  })

  test('未命中白名单：无审批通道直接 403；有审批通道问一次，同意后放行', async () => {
    const upstream = createHttpServer((_req, res) => res.end('ok'))
    const upstreamPort = await listen(upstream)
    cleanups.push(() => closeServer(upstream))
    const url = `http://127.0.0.1:${String(upstreamPort)}/x`

    const deniedProxy = await createMitmProxy({
      ca: createMitmCertificateAuthority(),
      online: () => true,
      allowlist: () => ['only.test'],
    })
    cleanups.push(() => deniedProxy.close())
    const denied = await requestViaProxy(deniedProxy, url)
    expect(denied.status).toBe(403)
    expect(denied.body).toContain('不在出网白名单')

    const asked: NetworkRequestFacts[] = []
    const decisions: string[] = []
    const askProxy = await createMitmProxy({
      ca: createMitmCertificateAuthority(),
      online: () => true,
      allowlist: () => [],
      ask: async (facts, reason) => {
        asked.push(facts)
        expect(reason).toContain('白名单')
        return 'allow'
      },
      onDecision: (_facts, decision, source) => decisions.push(`${decision}:${source}`),
    })
    cleanups.push(() => askProxy.close())
    const approved = await requestViaProxy(askProxy, url)
    expect(approved.status).toBe(200)
    expect(approved.body).toBe('ok')
    expect(asked).toHaveLength(1)
    expect(asked[0]?.host).toBe('127.0.0.1')
    expect(decisions).toContain('allow:approval')
  })

  test('在线关闭 / 请求钩子拒绝 / 网络规则 forbidden 都阻断', async () => {
    const upstream = createHttpServer((_req, res) => res.end('nope'))
    const upstreamPort = await listen(upstream)
    cleanups.push(() => closeServer(upstream))
    const url = `http://127.0.0.1:${String(upstreamPort)}/x`

    const offline = await createMitmProxy({
      ca: createMitmCertificateAuthority(),
      online: () => false,
      allowlist: () => ['127.0.0.1'],
    })
    cleanups.push(() => offline.close())
    expect((await requestViaProxy(offline, url)).status).toBe(403)

    const hookDeny = await createMitmProxy({
      ca: createMitmCertificateAuthority(),
      online: () => true,
      allowlist: () => ['127.0.0.1'],
      onRequest: () => ({ action: 'deny', reason: '头不合格' }),
    })
    cleanups.push(() => hookDeny.close())
    const deniedByHook = await requestViaProxy(hookDeny, url)
    expect(deniedByHook.status).toBe(403)
    expect(deniedByHook.body).toContain('头不合格')

    const ruleDeny = await createMitmProxy({
      ca: createMitmCertificateAuthority(),
      online: () => true,
      allowlist: () => ['127.0.0.1'],
      networkRules: () => [
        { kind: 'network-rule', host: '127.0.0.1', protocol: 'http', decision: 'forbidden', line: 1, justification: '测试禁止' },
      ],
    })
    cleanups.push(() => ruleDeny.close())
    const blocked = await requestViaProxy(ruleDeny, url)
    expect(blocked.status).toBe(403)
    expect(blocked.body).toContain('测试禁止')
  })
})

describe('受管网络代理（HTTPS CONNECT MITM）', () => {
  test('CONNECT 用叶证书终止 TLS、校验上游并转发，归因头进日志', async () => {
    const upstreamCa = createMitmCertificateAuthority()
    const upstreamLeaf = upstreamCa.leafFor('localhost')
    const upstream = createHttpsServer({ key: upstreamLeaf.keyPem, cert: upstreamLeaf.certPem }, (req, res) => {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ path: req.url, host: req.headers.host, hook: req.headers['x-secure-hook'] }))
    })
    const upstreamPort = await listen(upstream)
    cleanups.push(() => closeServer(upstream))

    const proxy = await createMitmProxy({
      ca: createMitmCertificateAuthority(),
      online: () => true,
      allowlist: () => ['localhost'],
      upstreamCa: upstreamCa.certPem,
      onRequest: () => ({ action: 'allow', headers: { 'x-secure-hook': 'yes' } }),
    })
    cleanups.push(() => proxy.close())
    const auth = Buffer.from('call:https-1').toString('base64')

    const response = await new Promise<string>((resolvePromise, rejectPromise) => {
      const connectReq = httpRequest({
        host: '127.0.0.1',
        port: proxy.port,
        method: 'CONNECT',
        path: `localhost:${String(upstreamPort)}`,
        headers: { Host: `localhost:${String(upstreamPort)}`, 'Proxy-Authorization': `Basic ${auth}` },
        agent: false,
      })
      connectReq.once('error', rejectPromise)
      connectReq.once('connect', (res, socket) => {
        try {
          expect(res.statusCode).toBe(200)
          const tlsSocket = tlsConnect({ socket, servername: 'localhost', ca: proxy.caCertPem }, () => {
            tlsSocket.write(
              `GET /secure?q=1 HTTP/1.1\r\nHost: localhost:${String(upstreamPort)}\r\nConnection: close\r\n\r\n`,
            )
          })
          let data = ''
          tlsSocket.setEncoding('utf8')
          tlsSocket.on('data', (chunk: string) => {
            data += chunk
          })
          tlsSocket.once('error', rejectPromise)
          tlsSocket.once('end', () => resolvePromise(data))
          tlsSocket.once('close', () => resolvePromise(data))
        } catch (error) {
          rejectPromise(error)
        }
      })
      connectReq.end()
    })
    expect(response).toContain('200 OK')
    const body = response.slice(response.indexOf('\r\n\r\n') + 4)
    const seen = JSON.parse(body) as { path: string; host: string; hook: string }
    expect(seen.path).toBe('/secure?q=1')
    expect(seen.host).toBe(`localhost:${String(upstreamPort)}`)
    expect(seen.hook).toBe('yes')

    const logs = proxy.log()
    const httpsLog = logs.find((entry) => entry.method === 'GET' && entry.protocol === 'https')
    expect(httpsLog).toMatchObject({ host: 'localhost', path: '/secure?q=1', action: 'allow', callId: 'https-1' })
  })

  test('CONNECT 未命中白名单且无审批 → 403，不建立隧道', async () => {
    const proxy = await createMitmProxy({
      ca: createMitmCertificateAuthority(),
      online: () => true,
      allowlist: () => ['allowed.test'],
    })
    cleanups.push(() => proxy.close())
    const status = await new Promise<number>((resolvePromise, rejectPromise) => {
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port: proxy.port,
          method: 'CONNECT',
          path: 'blocked.test:443',
          headers: { Host: 'blocked.test:443' },
          agent: false,
        },
      )
      req.once('error', rejectPromise)
      req.once('connect', (res, socket) => {
        socket.destroy()
        resolvePromise(res.statusCode ?? 0)
      })
      req.end()
    })
    expect(status).toBe(403)
    const denyLog = proxy.log().find((entry) => entry.method === 'CONNECT')
    expect(denyLog?.action).toBe('deny')
    expect(denyLog?.host).toBe('blocked.test')
  })
})
