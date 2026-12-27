/**
 * 可视化文档路由的集成测试：起一个真 http 服务，用真 `fetch` 走一遍。
 *
 * 为什么不用 mock 的 req/res：这里要验的恰好是「响应头写没写对」——CSP、content-type、
 * nosniff 都是传输层的事，mock 掉就等于把要测的东西替身掉了。
 */
import { createServer, type Server } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { createVizRoute, VIZ_PATH } from './viz-route.js'
import { createVizStore, VIZ_MAX_BYTES } from './viz-store.js'

const running: Server[] = []

afterEach(async () => {
  await Promise.all(
    running.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve())
        }),
    ),
  )
})

/** 起一台只挂 viz 路由的最小服务，返回基地址。 */
async function start(): Promise<string> {
  const route = createVizRoute(createVizStore())
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (!route.matches(url.pathname)) {
      res.writeHead(404)
      res.end()
      return
    }
    if (url.pathname === VIZ_PATH) {
      void route.handlePost(req, res)
      return
    }
    route.handleGet(res, url.pathname.slice(VIZ_PATH.length + 1), req.method ?? 'GET')
  })
  running.push(server)
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  return `http://127.0.0.1:${String(port)}`
}

/** 存一份，返回取它的地址。 */
async function store(base: string, html: string): Promise<string> {
  const response = await fetch(`${base}${VIZ_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ html }),
  })
  expect(response.status).toBe(200)
  const payload = (await response.json()) as { ok: boolean; url: string }
  expect(payload.ok).toBe(true)
  return payload.url
}

describe('POST /api/viz', () => {
  it('存一份并给出地址与过期时间', async () => {
    const base = await start()
    const response = await fetch(`${base}${VIZ_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ html: '<p>x</p>' }),
    })
    expect(response.status).toBe(200)
    const payload = (await response.json()) as { ok: boolean; url: string; expiresInMs: number }
    expect(payload.ok).toBe(true)
    expect(payload.url.startsWith(`${VIZ_PATH}/`)).toBe(true)
    expect(payload.expiresInMs).toBeGreaterThan(0)
  })

  it('不是 JSON 回 400', async () => {
    const base = await start()
    const response = await fetch(`${base}${VIZ_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: 'not json',
    })
    expect(response.status).toBe(400)
  })

  it('body 里没有 html 字符串回 400', async () => {
    const base = await start()
    const response = await fetch(`${base}${VIZ_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ html: 5 }),
    })
    expect(response.status).toBe(400)
  })

  it('超过单份上限回 413', async () => {
    const base = await start()
    const response = await fetch(`${base}${VIZ_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ html: 'x'.repeat(VIZ_MAX_BYTES + 1024) }),
    })
    expect(response.status).toBe(413)
  })
})

describe('GET /api/viz/<token>', () => {
  it('取回原样内容，并带上子文档自己的 CSP', async () => {
    const base = await start()
    const url = await store(base, '<p>hello</p>')
    const response = await fetch(`${base}${url}`)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/html')
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('referrer-policy')).toBe('no-referrer')
    const csp = response.headers.get('content-security-policy') ?? ''
    // 放行内联脚本，但没给 'self'（外链脚本加载不了），其余通道全关。
    expect(csp).toContain("script-src 'unsafe-inline'")
    expect(csp).not.toContain("script-src 'none'")
    expect(csp).toContain("connect-src 'none'")
    expect(csp).toContain("frame-src 'none'")
    expect(await response.text()).toBe('<p>hello</p>')
  })

  it('未知编号回 404', async () => {
    const base = await start()
    const response = await fetch(`${base}${VIZ_PATH}/nope`)
    expect(response.status).toBe(404)
  })

  it('HEAD 只回头不给体', async () => {
    const base = await start()
    const url = await store(base, '<p>head</p>')
    const response = await fetch(`${base}${url}`, { method: 'HEAD' })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-security-policy')).toContain('script-src')
    expect(await response.text()).toBe('')
  })
})
