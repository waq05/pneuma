/**
 * `/api/invoke` 请求体上限分流（F-70）与 SSE `live` / `voice` 瞬时事件背压（F-23）。
 *
 * - `liveRealtimeImage` 一帧 190KB JPEG 的 base64（约 253KB）+ 元数据要过 `/api/invoke`，
 *   规格是 400KB JSON；其它方法仍必须被 64KB 上限拦住。
 * - `live` / `voice` 事件不补帧，但慢客户端连续等不到 drain 时要和帧一样断开连接。
 *
 * @module dsc/core/w14-live-invoke.spec
 */
import { EventEmitter } from 'node:events'
import { createServer, request, type Server } from 'node:http'
import { afterEach, describe, expect, test } from 'vitest'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createUiEvents, type UiEventsHandle } from './ui-events.js'
import type { FrameInput } from './remote/frames.js'
import { validateUiArgs } from './ui-methods.js'

/** 真 HTTP 请求（与 ui-events 测试同一套小工具）。 */
function http(port: number, method: string, path: string, body?: string): Promise<{ status: number; body: string }> {
  return new Promise((resolveDone, rejectDone) => {
    const req = request(
      { host: '127.0.0.1', port, method, path, headers: { 'content-type': 'application/json' }, agent: false },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => resolveDone({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }))
      },
    )
    req.on('error', rejectDone)
    req.end(body)
  })
}

/** 一份静态快照。 */
function snapshot(): FrameInput & Record<string, unknown> {
  return { sessionId: 'sess-live-invoke', entries: [], liveEntries: [] } as unknown as FrameInput & Record<string, unknown>
}

async function startEvents(
  options: Parameters<typeof createUiEvents>[0],
): Promise<{ server: Server; events: UiEventsHandle; port: number }> {
  const events = createUiEvents(options)
  const server = createServer((req, res) => {
    if (req.url === '/api/invoke') void events.handleInvoke(req, res)
    else {
      res.writeHead(404)
      res.end()
    }
  })
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  const address = server.address()
  const port = address !== null && typeof address === 'object' ? address.port : 0
  return { server, events, port }
}

describe('/api/invoke：liveRealtimeImage 允许超过 64KB，其它方法仍限 64KB', () => {
  let server: Server | null = null
  let events: UiEventsHandle | null = null

  afterEach(async () => {
    events?.stop()
    events = null
    if (server !== null) await new Promise<void>((resolveClose) => server?.close(() => resolveClose()))
    server = null
  })

  test('190KB 假 JPEG 编码后的 ~253KB JSON 经真实 /api/invoke 不被 64KB 拦；普通方法超 64KB 仍被拒', async () => {
    const calls: Array<{ method: string; args: unknown[] }> = []
    const started = await startEvents({
      snapshot,
      invoke: async (method, args) => {
        calls.push({ method, args })
        return { receivedBytes: JSON.stringify(args).length }
      },
      methods: ['ping', 'liveRealtimeImage'],
      hello: () => ({}),
      subscribe: () => () => {},
      heartbeatMs: 60_000,
      log: () => {},
    })
    server = started.server
    events = started.events

    const fakeJpegBase64 = 'A'.repeat(4 * Math.ceil(190_000 / 3))
    expect(fakeJpegBase64.length).toBe(253_336)
    const imagePayload = JSON.stringify({
      method: 'liveRealtimeImage',
      args: [
        {
          image: fakeJpegBase64,
          screen: { x: 0, y: 0, width: 1920, height: 1080 },
          frame: { epoch: 1, revision: 2, capturedAt: Date.now() },
        },
      ],
    })
    expect(Buffer.byteLength(imagePayload)).toBeGreaterThan(64 * 1024)
    expect(Buffer.byteLength(imagePayload)).toBeLessThan(400 * 1024)

    const imageResponse = await http(started.port, 'POST', '/api/invoke', imagePayload)
    expect(imageResponse.status).toBe(200)
    expect(imageResponse.body).toContain('"ok":true')
    expect(calls.at(-1)?.method).toBe('liveRealtimeImage')
    expect((calls.at(-1)?.args[0] as { image: string }).image.length).toBe(253_336)

    // 与方法规格同一道闸：253KB 的 JSON 实参在 400KB 上限以内
    const validation = validateUiArgs('liveRealtimeImage', [
      {
        image: fakeJpegBase64,
        screen: { x: 0, y: 0, width: 1920, height: 1080 },
        frame: { epoch: 1, revision: 2, capturedAt: Date.now() },
      },
    ])
    expect(validation.ok).toBe(true)

    // 普通方法（含 70KB JSON）仍受 64KB 限制
    const bigPing = JSON.stringify({ method: 'ping', args: [{ text: 'x'.repeat(70 * 1024) }] })
    const pingResponse = await http(started.port, 'POST', '/api/invoke', bigPing)
    expect(pingResponse.status).toBe(400)
    expect(pingResponse.body).toContain('请求体超过 64KB')
    expect(calls.filter((call) => call.method === 'ping')).toHaveLength(0)

    // 超过 liveRealtimeImage 自己的 400KB 上限也拒绝
    const tooBig = JSON.stringify({ method: 'liveRealtimeImage', args: [{ image: 'A'.repeat(410 * 1024) }] })
    const tooBigResponse = await http(started.port, 'POST', '/api/invoke', tooBig)
    expect(tooBigResponse.status).toBe(400)
    expect(tooBigResponse.body).toContain('请求体超过 400KB')
    expect(calls.filter((call) => call.method === 'liveRealtimeImage')).toHaveLength(1)
  })
})

/** 可控制 `write()` 返回 false 的假响应。 */
class BackpressureRes extends EventEmitter {
  writableEnded = false
  destroyed = false
  body = ''
  flowing = true

  writeHead(): this {
    return this
  }

  write(chunk: string): boolean {
    this.body += chunk
    return this.flowing
  }

  end(): this {
    this.writableEnded = true
    return this
  }
}

/** 假请求。 */
class FakeReq extends EventEmitter {
  url = '/api/events'
  headers: Record<string, string> = {}
  method = 'GET'
}

describe('SSE live / voice 瞬时事件背压', () => {
  test('连续等不到 drain 的 live / voice 广播会断开连接并记日志', () => {
    const liveListeners: Array<(event: unknown) => void> = []
    const voiceListeners: Array<(event: unknown) => void> = []
    const logs: string[] = []
    const events = createUiEvents({
      snapshot,
      invoke: async () => null,
      methods: [],
      hello: () => ({}),
      subscribe: () => () => {},
      live: {
        subscribe: (listener) => {
          liveListeners.push(listener)
          return () => {}
        },
      },
      voice: {
        subscribe: (listener) => {
          voiceListeners.push(listener)
          return () => {}
        },
      },
      heartbeatMs: 60_000,
      log: (line) => logs.push(line),
    })
    const res = new BackpressureRes()
    events.handleEvents(new FakeReq() as unknown as IncomingMessage, res as unknown as ServerResponse)
    expect(events.clients).toBe(1)
    res.flowing = false

    liveListeners[0]?.({ type: 'audio-delta', audio: 'AAAA' })
    liveListeners[0]?.({ type: 'audio-delta', audio: 'BBBB' })
    expect(events.clients).toBe(1)
    expect(logs).toHaveLength(0)
    liveListeners[0]?.({ type: 'audio-delta', audio: 'CCCC' })
    expect(events.clients).toBe(0)
    expect(res.writableEnded).toBe(true)
    expect(logs.some((line) => line.includes('event: live') && line.includes('写缓冲排空'))).toBe(true)

    // voice 同样走这套判定
    const res2 = new BackpressureRes()
    events.handleEvents(new FakeReq() as unknown as IncomingMessage, res2 as unknown as ServerResponse)
    expect(events.clients).toBe(1)
    res2.flowing = false
    voiceListeners[0]?.({ type: 'partial', text: 'a' })
    voiceListeners[0]?.({ type: 'partial', text: 'b' })
    voiceListeners[0]?.({ type: 'partial', text: 'c' })
    expect(events.clients).toBe(0)
    expect(res2.writableEnded).toBe(true)
    events.stop()
  })
})
