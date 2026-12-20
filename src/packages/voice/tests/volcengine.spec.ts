/**
 * 火山实时语音识别：协议帧与 WebSocket 会话。
 *
 * 帧格式错一个位，服务端就会断连或回 45000001 —— 真机上很难定位；这里逐字节钉住
 * 开始帧 / 音频帧 / 尾包 / 服务端结果帧 / 错误帧的形状，再用假 socket 走一遍
 * 「开始前排队 → 握手后补发 → 中间结果 → 最终结果 → 超时」的会话状态机。
 *
 * @module @pneuma/voice/tests/volcengine
 */
import { describe, expect, test, vi } from 'vitest'
import { gunzipSync, gzipSync } from 'node:zlib'
import {
  decodeVolcFrame,
  encodeVolcAudioFrame,
  encodeVolcFrame,
  encodeVolcStartFrame,
  VOLC_FLAGS,
  VOLC_MESSAGE,
  volcResultText,
} from '../volcengine-protocol.js'
import {
  VolcengineRealtimeSession,
  mapVolcErrorCode,
  type VolcSocketLike,
} from '../volcengine.js'

/** 造一个服务端帧（测试用：gzip JSON + 可选序号）。 */
function serverFrame(options: {
  messageType?: number
  flags?: number
  sequence?: number
  json?: unknown
}): Buffer {
  const payload = options.json === undefined ? Buffer.alloc(0) : gzipSync(Buffer.from(JSON.stringify(options.json)))
  return encodeVolcFrame({
    messageType: options.messageType ?? VOLC_MESSAGE.fullServerResponse,
    flags: options.flags ?? VOLC_FLAGS.positiveSequence,
    serialization: 1,
    compression: 1,
    payload,
    ...(options.sequence === undefined ? {} : { sequence: options.sequence }),
  })
}

/** 假 socket：记录发出的帧，支持测试手动触发 open/message/error/close。 */
class FakeSocket {
  sent: Buffer[] = []
  closed = false
  private readonly handlers = new Map<string, Array<(...args: unknown[]) => void>>()

  on(event: string, listener: (...args: unknown[]) => void): unknown {
    const list = this.handlers.get(event) ?? []
    list.push(listener)
    this.handlers.set(event, list)
    return this
  }

  send(data: Buffer | string): void {
    this.sent.push(typeof data === 'string' ? Buffer.from(data) : data)
  }

  close(): void {
    this.closed = true
  }

  emit(event: string, ...args: unknown[]): void {
    for (const listener of [...(this.handlers.get(event) ?? [])]) listener(...args)
  }
}

function sessionOf(socket: FakeSocket, overrides: Partial<ConstructorParameters<typeof VolcengineRealtimeSession>[0]> = {}) {
  const calls = {
    started: 0,
    partial: [] as string[],
    final: [] as string[],
    errors: [] as Array<{ code: string; message: string }>,
  }
  const session = new VolcengineRealtimeSession({
    auth: { appId: 'app-1', accessToken: 'token-1', resourceId: 'volc.bigasr.sauc.duration' },
    requestId: 'req-1',
    createSocket: () => socket as unknown as VolcSocketLike,
    onStarted: () => {
      calls.started += 1
    },
    onPartial: (text) => calls.partial.push(text),
    onFinal: (text) => calls.final.push(text),
    onError: (code, message) => calls.errors.push({ code, message }),
    ...overrides,
  })
  return { session, calls }
}

describe('协议帧：开始帧 / 音频帧', () => {
  test('开始帧头是 0x11 0x10 0x11 0x00（v1 / 4 字节头 / full client / flags 0 / JSON+gzip）', () => {
    const frame = encodeVolcStartFrame()
    expect(frame[0]).toBe(0x11)
    expect(frame[1]).toBe(0x10)
    expect(frame[2]).toBe(0x11)
    expect(frame[3]).toBe(0x00)
    const size = frame.readUInt32BE(4)
    expect(size).toBe(frame.length - 8)
    const json = JSON.parse(gunzipSync(frame.subarray(8)).toString('utf8')) as {
      audio: Record<string, unknown>
      request: Record<string, unknown>
    }
    expect(json.audio).toMatchObject({ format: 'pcm', codec: 'raw', rate: 16000, bits: 16, channel: 1 })
    expect(json.request).toMatchObject({
      model_name: 'bigmodel',
      enable_itn: true,
      enable_punc: true,
      show_utterances: true,
      result_type: 'full',
    })
  })

  test('音频帧：中间包 0x20 0x00，尾包 flags 0x2（byte1 = 0x22），负载是原样 PCM', () => {
    const pcm = Uint8Array.from([1, 2, 3, 4])
    const middle = encodeVolcAudioFrame(pcm)
    expect(middle[0]).toBe(0x11)
    expect(middle[1]).toBe(0x20)
    expect(middle[2]).toBe(0x00)
    expect(middle[3]).toBe(0x00)
    expect(middle.readUInt32BE(4)).toBe(4)
    expect([...middle.subarray(8)]).toEqual([1, 2, 3, 4])

    const last = encodeVolcAudioFrame(new Uint8Array(0), true)
    expect(last[1]).toBe(0x22)
    expect(last.readUInt32BE(4)).toBe(0)
  })
})

describe('协议帧：服务端结果与错误', () => {
  test('结果帧：带正序号、gzip JSON；result.text 是完整快照', () => {
    const frame = serverFrame({ flags: VOLC_FLAGS.positiveSequence, sequence: 1, json: { result: { text: '你好' } } })
    const decoded = decodeVolcFrame(frame)
    expect(decoded.messageType).toBe(VOLC_MESSAGE.fullServerResponse)
    expect(decoded.sequence).toBe(1)
    expect(decoded.last).toBe(false)
    expect(volcResultText(decoded.json)).toBe('你好')
  })

  test('尾帧：flags 0b0011 认作最后一包（序号可以是负数）', () => {
    const frame = serverFrame({ flags: VOLC_FLAGS.lastSequence, sequence: -2, json: { result: { text: '你好世界' } } })
    const decoded = decodeVolcFrame(frame)
    expect(decoded.sequence).toBe(-2)
    expect(decoded.last).toBe(true)
    expect(volcResultText(decoded.json)).toBe('你好世界')
  })

  test('没有 result.text 时用 utterances 拼', () => {
    expect(volcResultText({ result: { utterances: [{ text: '甲' }, { text: '乙' }] } })).toBe('甲乙')
  })

  test('错误帧（0b1111）：4 字节错误码 + 文本', () => {
    const payload = Buffer.alloc(4 + 4)
    payload.writeUInt32BE(55_000_031, 0)
    payload.write('busy', 4)
    const frame = encodeVolcFrame({
      messageType: VOLC_MESSAGE.error,
      flags: VOLC_FLAGS.none,
      serialization: 1,
      compression: 0,
      payload,
    })
    const decoded = decodeVolcFrame(frame)
    expect(decoded.error).toEqual({ code: 55_000_031, message: 'busy' })
    expect(decoded.last).toBe(true)
  })

  test('帧太短 / 负载越界：明确抛错，不静默读错位', () => {
    expect(() => decodeVolcFrame(Buffer.from([0x11, 0x90]))).toThrow(/太短/)
    expect(() => decodeVolcFrame(Buffer.from([0x11, 0x90, 0x10, 0x00, 0, 0, 0, 9, 1]))).toThrow(/超出/)
  })
})

describe('WebSocket 会话：握手、排队、结果与收尾', () => {
  test('认证头用旧版 App ID + Access Token，并带资源 id / 请求 id / 序号 -1 / 连接 id', () => {
    const socket = new FakeSocket()
    let captured: { url: string; headers: Record<string, string> } | null = null
    const { session } = sessionOf(socket, {
      createSocket: (url, headers) => {
        captured = { url, headers }
        return socket as unknown as VolcSocketLike
      },
    })
    session.start()
    expect(captured).not.toBeNull()
    expect(captured!.url).toContain('/api/v3/sauc/bigmodel')
    expect(captured!.headers['X-Api-App-Key']).toBe('app-1')
    expect(captured!.headers['X-Api-Access-Key']).toBe('token-1')
    expect(captured!.headers['X-Api-Resource-Id']).toBe('volc.bigasr.sauc.duration')
    expect(captured!.headers['X-Api-Request-Id']).toBe('req-1')
    expect(captured!.headers['X-Api-Sequence']).toBe('-1')
    expect(captured!.headers['X-Api-Connect-Id']).toMatch(/^[0-9a-f-]{36}$/i)
  })

  test('新版控制台：有 apiKey 时发 X-Api-Key，不发 App Key / Access Key', () => {
    const socket = new FakeSocket()
    let headers: Record<string, string> = {}
    const { session } = sessionOf(socket, {
      auth: { appId: 'ignored', accessToken: 'ignored', apiKey: 'new-key', resourceId: 'volc.bigasr.sauc.duration' },
      createSocket: (_url, nextHeaders) => {
        headers = nextHeaders
        return socket as unknown as VolcSocketLike
      },
    })
    session.start()
    expect(headers['X-Api-Key']).toBe('new-key')
    expect(headers['X-Api-App-Key']).toBeUndefined()
    expect(headers['X-Api-Access-Key']).toBeUndefined()
  })

  test('握手前的音频先排队，open 后先补队列再发后续音频', () => {
    const socket = new FakeSocket()
    const { session, calls } = sessionOf(socket)
    session.start()
    session.sendAudio(Uint8Array.from([1, 2]))
    session.sendAudio(Uint8Array.from([3, 4]))
    expect(socket.sent.length).toBe(0)
    socket.emit('open')
    expect(calls.started).toBe(1)
    // 第一帧是开始帧，后面是排队的两包
    expect(socket.sent.length).toBe(3)
    expect(socket.sent[0]![1]).toBe(0x10)
    expect(socket.sent[1]![1]).toBe(0x20)
    expect([...socket.sent[1]!.subarray(8)]).toEqual([1, 2])
    session.sendAudio(Uint8Array.from([5, 6]))
    expect(socket.sent.length).toBe(4)
    expect([...socket.sent[3]!.subarray(8)]).toEqual([5, 6])
  })

  test('中间结果按完整快照回调；尾帧触发 onFinal 并关连接', () => {
    const socket = new FakeSocket()
    const { session, calls } = sessionOf(socket)
    session.start()
    socket.emit('open')
    socket.emit('message', serverFrame({ flags: VOLC_FLAGS.positiveSequence, sequence: 1, json: { result: { text: '你好' } } }))
    socket.emit('message', serverFrame({ flags: VOLC_FLAGS.positiveSequence, sequence: 2, json: { result: { text: '你好世界' } } }))
    session.finish()
    expect(socket.sent.at(-1)![1]).toBe(0x22)
    socket.emit('message', serverFrame({ flags: VOLC_FLAGS.lastSequence, sequence: -3, json: { result: { text: '你好，世界。' } } }))
    expect(calls.partial).toEqual(['你好', '你好世界'])
    expect(calls.final).toEqual(['你好，世界。'])
    expect(socket.closed).toBe(true)
    expect(calls.errors).toEqual([])
  })

  test('finish 时还没握手：先记下尾包，open 后补发开始帧、队列与尾包', () => {
    const socket = new FakeSocket()
    const { session } = sessionOf(socket)
    session.start()
    session.sendAudio(Uint8Array.from([7]))
    session.finish()
    socket.emit('open')
    expect(socket.sent.map((frame) => frame[1])).toEqual([0x10, 0x20, 0x22])
  })

  test('服务端错误帧 → onError（按错误码分类）', () => {
    const socket = new FakeSocket()
    const { session, calls } = sessionOf(socket)
    session.start()
    socket.emit('open')
    const payload = Buffer.alloc(4 + 4)
    payload.writeUInt32BE(55_000_031, 0)
    payload.write('busy', 4)
    socket.emit(
      'message',
      encodeVolcFrame({
        messageType: VOLC_MESSAGE.error,
        flags: VOLC_FLAGS.none,
        serialization: 1,
        compression: 0,
        payload,
      }),
    )
    expect(calls.errors.length).toBe(1)
    expect(calls.errors[0]!.code).toBe('unavailable')
    expect(calls.errors[0]!.message).toContain('55000031')
    expect(socket.closed).toBe(true)
  })

  test('socket error 401 → unauthorized；结果前断开 → network', () => {
    const socket = new FakeSocket()
    const { session, calls } = sessionOf(socket)
    session.start()
    socket.emit('error', new Error('Unexpected server response: 401'))
    expect(calls.errors[0]!.code).toBe('unauthorized')

    const socket2 = new FakeSocket()
    const second = sessionOf(socket2)
    second.session.start()
    socket2.emit('open')
    socket2.emit('close', 1006, '')
    expect(second.calls.errors[0]!.code).toBe('network')
  })

  test('abort 后不再回调任何结果', () => {
    const socket = new FakeSocket()
    const { session, calls } = sessionOf(socket)
    session.start()
    socket.emit('open')
    session.abort()
    socket.emit('message', serverFrame({ flags: VOLC_FLAGS.lastSequence, sequence: -1, json: { result: { text: 'x' } } }))
    expect(calls.partial).toEqual([])
    expect(calls.final).toEqual([])
    expect(calls.errors).toEqual([])
    expect(socket.closed).toBe(true)
  })

  test('握手超时与等待最终结果超时都归类为 timeout', () => {
    vi.useFakeTimers()
    try {
      const socket = new FakeSocket()
      const { session, calls } = sessionOf(socket, { connectTimeoutMs: 50 })
      session.start()
      vi.advanceTimersByTime(60)
      expect(calls.errors[0]!.code).toBe('timeout')

      const socket2 = new FakeSocket()
      const second = sessionOf(socket2, { finishTimeoutMs: 50 })
      second.session.start()
      socket2.emit('open')
      second.session.finish()
      vi.advanceTimersByTime(60)
      expect(second.calls.errors[0]!.code).toBe('timeout')
    } finally {
      vi.useRealTimers()
    }
  })

  test('错误码映射表', () => {
    expect(mapVolcErrorCode(45_000_002)).toBe('audio_too_short')
    expect(mapVolcErrorCode(45_000_151)).toBe('invalid_audio')
    expect(mapVolcErrorCode(45_000_001)).toBe('failed')
    expect(mapVolcErrorCode(55_000_031)).toBe('unavailable')
    expect(mapVolcErrorCode(12_345)).toBe('failed')
  })
})
