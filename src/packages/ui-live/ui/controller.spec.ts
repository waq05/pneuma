/**
 * 控制器竞态与策略测试（假音频 / 假采集 / 假宿主通道 / 假原生桥）：
 * - F-20：麦克风启动超时后取消挂起启动，不再上行音频。
 * - F-70：190KB JPEG 的 base64 + 元数据在宿主 250KiB / /api/invoke 400KiB 内。
 * - F-74：回退规划 / 确认途中停止后，迟到结果不写日志、不弹确认卡、不画标注、不污染新会话。
 * - F-75：音频上行队列有界，慢链路下丢最旧、保留最新并计数/记日志。
 * - F-77 D-08：唤醒监听失败指数退避 + 永久错误停止自动重试。
 * - F-77 D-09：唤醒命中后 2.5s 可取消确认 + 冷却。
 * - F-77 D-10：无原生桥 / 远程壳没有 liveStatus 时刷新静默跳过。
 * - F-77 D-11：stopping / idle 阶段忽略迟到的 error 事件。
 *
 * @module @pneuma/ui-live/ui/controller.spec
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

interface AudioHooks {
  onChunk(base64: string): void
  onLevel(level: number): void
  onEnded(): void
}

interface WakeHooks {
  onChunk(base64: string): void
  onCommit(): void
  onEnded(): void
}

const mocks = vi.hoisted(() => ({
  micHooks: null as AudioHooks | null,
  micRunning: false,
  micStartCount: 0,
  micStopCount: 0,
  micStartImpl: async (): Promise<void> => {},
  micSuppressed: [] as boolean[],
  wakeHooks: null as WakeHooks | null,
  wakeRunning: false,
  wakeStartCount: 0,
  wakeStopCount: 0,
  captureStartCount: 0,
  captureStopCount: 0,
  captureStats: {
    active: false,
    width: 0,
    height: 0,
    fps: 0,
    codec: '',
    encodedFrames: 0,
    encodedBytes: 0,
    keyFrames: 0,
    encoderError: '',
  },
  captureStartImpl: async (): Promise<void> => {},
  captureStopImpl: async (): Promise<void> => {},
  grabJpegImpl: async (_maxEdge?: number, _quality?: number): Promise<unknown> => ({
    blob: new Blob([new Uint8Array([1, 2, 3])], { type: 'image/jpeg' }),
    sourceWidth: 1280,
    sourceHeight: 720,
    width: 1280,
    height: 720,
    frame: { epoch: 1, revision: 1, capturedAt: Date.now() },
  }),
  blobToBase64Impl: async (_blob: Blob): Promise<string> => 'AAAA',
  pcmPlaying: false,
  pcmHooks: null as { onPlayingChange?: (playing: boolean) => void } | null,
}))

vi.mock('./audio', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./audio')>()
  class MicCapture {
    running = false
    get available(): boolean {
      return this.running
    }
    get isMuted(): boolean {
      return false
    }
    get systemAudioActive(): boolean {
      return true
    }
    constructor(hooks: AudioHooks) {
      mocks.micHooks = hooks
    }
    async start(): Promise<void> {
      mocks.micStartCount += 1
      await mocks.micStartImpl()
      this.running = true
      mocks.micRunning = true
    }
    async stop(): Promise<void> {
      mocks.micStopCount += 1
      this.running = false
      mocks.micRunning = false
    }
    setMuted(): void {}
    setSystemAudioSuppressed(suppressed: boolean): void {
      mocks.micSuppressed.push(suppressed)
    }
  }
  class WakeWordListener {
    running = false
    constructor(hooks: WakeHooks) {
      mocks.wakeHooks = hooks
    }
    async start(): Promise<void> {
      mocks.wakeStartCount += 1
      this.running = true
      mocks.wakeRunning = true
    }
    async stop(): Promise<void> {
      mocks.wakeStopCount += 1
      this.running = false
      mocks.wakeRunning = false
    }
  }
  class PcmPlayer {
    constructor(hooks: { onPlayingChange?: (playing: boolean) => void }) {
      mocks.pcmHooks = hooks
    }
    get playing(): boolean {
      return mocks.pcmPlaying
    }
    play(): void {}
    clear(): void {}
    dispose(): void {}
  }
  return {
    ...actual,
    MicCapture,
    WakeWordListener,
    PcmPlayer,
    blobToBase64: async (blob: Blob): Promise<string> => mocks.blobToBase64Impl(blob),
  }
})

vi.mock('./capture', () => {
  class ScreenCapture {
    constructor(_hooks: unknown) {}
    get stats(): Record<string, unknown> {
      return { ...mocks.captureStats }
    }
    get audioStream(): null {
      return null
    }
    get hasSystemAudio(): boolean {
      return false
    }
    get composited(): boolean {
      return false
    }
    async start(): Promise<void> {
      mocks.captureStartCount += 1
      await mocks.captureStartImpl()
      mocks.captureStats.active = true
    }
    async stop(): Promise<void> {
      mocks.captureStopCount += 1
      await mocks.captureStopImpl()
      mocks.captureStats.active = false
    }
    async grabJpeg(maxEdge?: number, quality?: number): Promise<unknown> {
      return mocks.grabJpegImpl(maxEdge, quality)
    }
  }
  return { ScreenCapture }
})

const DISPLAY = {
  primary: {
    id: 1,
    bounds: { x: 0, y: 0, width: 1920, height: 1080 },
    physicalBounds: { x: 0, y: 0, width: 1920, height: 1080 },
    scaleFactor: 1,
    primary: true,
  },
  displays: [
    {
      id: 1,
      bounds: { x: 0, y: 0, width: 1920, height: 1080 },
      physicalBounds: { x: 0, y: 0, width: 1920, height: 1080 },
      scaleFactor: 1,
      primary: true,
    },
  ],
  virtualBounds: { x: 0, y: 0, width: 1920, height: 1080 },
  overlay: { shown: false, excludedFromCapture: true },
  stopShortcut: 'CommandOrControl+Shift+F12',
  stopShortcutRegistered: true,
}

function makeStatus(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    active: false,
    pluginRunning: true,
    sessionId: null,
    startedAt: null,
    expiresAt: null,
    provider: 'qwen',
    model: 'qwen3.8-omni-flash-realtime',
    planner: 'realtime',
    configured: true,
    allowlist: [],
    disabledActions: [],
    actionsExecuted: 0,
    pendingConfirm: false,
    koffi: { available: true },
    auditEnabled: false,
    preferences: {
      micEnabled: true,
      micDevice: '',
      systemAudio: false,
      readback: false,
      idleTimeoutSeconds: 120,
      captureFps: 15,
      captureDisplay: 'primary',
      context: '',
      wakeWordEnabled: false,
      wakeWordPhrase: 'hey skydive',
      wakeWordAsr: 'auto',
    },
    wake: { enabled: false, listening: false, phrase: 'hey skydive', state: 'idle' },
    ...overrides,
  }
}

interface HostCall {
  method: string
  args: unknown[]
}

type HostHandler = (args: unknown[]) => unknown | Promise<unknown>

function createHost(options: {
  status?: () => unknown
  handlers?: Record<string, HostHandler>
} = {}): { calls: HostCall[]; handlers: Record<string, HostHandler>; invoke: (method: string, args?: unknown[]) => Promise<unknown> } {
  const calls: HostCall[] = []
  const handlers: Record<string, HostHandler> = { ...(options.handlers ?? {}) }
  const status = options.status ?? ((): unknown => makeStatus())
  const invoke = async (method: string, args: unknown[] = []): Promise<unknown> => {
    calls.push({ method, args })
    const handler = handlers[method]
    if (handler !== undefined) return await handler(args)
    if (
      method === 'liveStatus' ||
      method === 'liveStart' ||
      method === 'liveStop' ||
      method === 'liveRealtimeStart' ||
      method === 'liveRealtimeStop' ||
      method === 'liveWakeStop' ||
      method === 'liveWakeStart' ||
      method === 'liveRealtimeAudio' ||
      method === 'liveRealtimeImage' ||
      method === 'liveConfirm' ||
      method === 'liveStep'
    ) {
      return status()
    }
    return {}
  }
  return { calls, handlers, invoke }
}

interface NativeCall {
  op: string
  args: unknown[]
}

function installNative(
  handlers: Record<string, (args: unknown[]) => unknown> = {},
): { calls: NativeCall[]; handlers: Record<string, (args: unknown[]) => unknown> } {
  const calls: NativeCall[] = []
  const call = async (op: string, args: unknown[] = []): Promise<unknown> => {
    calls.push({ op, args })
    const handler = handlers[op]
    if (handler !== undefined) return handler(args)
    if (op === 'liveDisplayInfo') return DISPLAY
    if (op === 'liveOverlay') {
      return {
        shown: args[0] === 'show',
        bounds: { x: 0, y: 0, width: 1920, height: 1080 },
        excludedFromCapture: true,
        stopShortcut: 'CommandOrControl+Shift+F12',
        stopShortcutRegistered: true,
      }
    }
    if (op === 'liveCapsule') {
      return { shown: args[0] !== 'hide', bounds: null, excludedFromCapture: true }
    }
    return {}
  }
  ;(globalThis as unknown as { dscNative?: unknown }).dscNative = {
    version: 1,
    call,
    on: () => () => undefined,
  }
  return { calls, handlers }
}

type Controller = (typeof import('./controller.js'))['liveController']

async function loadController(): Promise<Controller> {
  vi.resetModules()
  const module = await import('./controller')
  return module.liveController
}

async function flushMicro(rounds = 30): Promise<void> {
  for (let index = 0; index < rounds; index += 1) await Promise.resolve()
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolveFn: (value: T) => void = () => undefined
  const promise = new Promise<T>((resolve) => {
    resolveFn = resolve
  })
  return {
    promise,
    resolve: (value: T) => resolveFn(value),
  }
}

async function startFallback(hostOptions: Parameters<typeof createHost>[0] = {}): Promise<{
  controller: Controller
  host: ReturnType<typeof createHost>
}> {
  installNative()
  const status = hostOptions.status ?? ((): unknown => makeStatus({ planner: 'fallback', model: 'deepseek-chat' }))
  const host = createHost({ ...hostOptions, status })
  const controller = await loadController()
  controller.configure(host.invoke as never)
  await flushMicro()
  await controller.start()
  expect(controller.getState().phase).toBe('active')
  return { controller, host }
}

beforeEach(() => {
  mocks.micHooks = null
  mocks.micRunning = false
  mocks.micStartCount = 0
  mocks.micStopCount = 0
  mocks.micStartImpl = async () => {}
  mocks.micSuppressed = []
  mocks.wakeHooks = null
  mocks.wakeRunning = false
  mocks.wakeStartCount = 0
  mocks.wakeStopCount = 0
  mocks.captureStartCount = 0
  mocks.captureStopCount = 0
  mocks.captureStats = {
    active: false,
    width: 0,
    height: 0,
    fps: 0,
    codec: '',
    encodedFrames: 0,
    encodedBytes: 0,
    keyFrames: 0,
    encoderError: '',
  }
  mocks.captureStartImpl = async () => {}
  mocks.captureStopImpl = async () => {}
  mocks.grabJpegImpl = async () => ({
    blob: new Blob([new Uint8Array([1, 2, 3])], { type: 'image/jpeg' }),
    sourceWidth: 1280,
    sourceHeight: 720,
    width: 1280,
    height: 720,
    frame: { epoch: 1, revision: 1, capturedAt: Date.now() },
  })
  mocks.blobToBase64Impl = async () => 'AAAA'
  mocks.pcmPlaying = false
  mocks.pcmHooks = null
  delete (globalThis as unknown as { dscNative?: unknown }).dscNative
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  delete (globalThis as unknown as { dscNative?: unknown }).dscNative
})

describe('F-74 停止后迟到结果不得污染界面', () => {
  test('send() 等待 liveStep 时停止：结果回来不写日志/确认卡/标注', async () => {
    const { controller, host } = await startFallback()
    const step = deferred<unknown>()
    host.handlers.liveStep = () => step.promise
    vi.stubGlobal('fetch', async () => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, attachment: { url: '/api/attachments/ref' } }),
    }))
    const native = installNative()
    const sending = controller.send('做一个操作')
    await flushMicro()
    expect(host.calls.some((call) => call.method === 'liveStep')).toBe(true)
    await controller.stop(true)
    step.resolve({
      ok: true,
      message: '旧会话结果',
      annotations: [{ type: 'click', x: 100, y: 200 }],
      actions: [],
      executed: [],
      blocked: '',
      pendingConfirm: {
        token: 'old-token',
        reason: '旧确认',
        actions: [{ type: 'click', x: 100, y: 200 }],
        expiresAt: Date.now() + 10_000,
      },
      provider: 'deepseek',
      model: 'deepseek-chat',
      planner: 'fallback',
      ms: 1,
    })
    await sending
    const state = controller.getState()
    expect(state.phase).toBe('idle')
    expect(state.pending).toBeNull()
    expect(state.pendingActions).toEqual([])
    expect(state.error).toBe('')
    expect(state.log.some((entry) => entry.text.includes('旧会话结果'))).toBe(false)
    expect(state.log.some((entry) => entry.text.includes('旧确认'))).toBe(false)
    const draws = native.calls.filter((call) => call.op === 'liveOverlay' && call.args[0] === 'draw')
    expect(draws).toHaveLength(0)
    controller.dispose()
  })

  test('confirm() 等待 liveConfirm 时停止：迟到结果不写日志/标注', async () => {
    const { controller, host } = await startFallback()
    controller.onLiveEvent({
      type: 'pending-confirm',
      pendingConfirm: {
        token: 'tok-1',
        reason: '敏感动作',
        actions: [{ type: 'click', x: 10, y: 20 }],
        expiresAt: Date.now() + 10_000,
      },
      at: Date.now(),
    })
    expect(controller.getState().pending?.token).toBe('tok-1')
    const confirm = deferred<unknown>()
    host.handlers.liveConfirm = () => confirm.promise
    vi.stubGlobal('fetch', async () => ({ ok: true, status: 200, json: async () => ({}) }))
    const confirming = controller.confirm(true)
    await flushMicro()
    await controller.stop(true)
    confirm.resolve({
      ok: true,
      message: '旧确认已执行',
      annotations: [{ type: 'line', x: 0, y: 0, toX: 100, toY: 100 }],
      actions: [],
      executed: [{ type: 'click', x: 10, y: 20 }],
      blocked: '',
      pendingConfirm: null,
      provider: 'deepseek',
      model: 'deepseek-chat',
      planner: 'fallback',
      ms: 1,
    })
    await confirming
    const state = controller.getState()
    expect(state.phase).toBe('idle')
    expect(state.pending).toBeNull()
    expect(state.error).toBe('')
    expect(state.log.some((entry) => entry.text.includes('旧确认已执行'))).toBe(false)
    controller.dispose()
  })

  test('停止后立刻开新会话：旧结果不落到新会话状态', async () => {
    const { controller, host } = await startFallback()
    const step = deferred<unknown>()
    host.handlers.liveStep = () => step.promise
    vi.stubGlobal('fetch', async () => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, attachment: { url: '/api/attachments/ref' } }),
    }))
    const sending = controller.send('旧会话')
    await flushMicro()
    await controller.stop(true)
    // 新会话开始（新 lifecycle）
    host.handlers.liveStep = async () => ({ ok: true })
    await controller.start()
    expect(controller.getState().phase).toBe('active')
    step.resolve({
      ok: true,
      message: '旧结果',
      annotations: [],
      actions: [],
      executed: [],
      pendingConfirm: {
        token: 'old',
        reason: '旧确认卡',
        actions: [{ type: 'click', x: 1, y: 2 }],
        expiresAt: Date.now() + 10_000,
      },
      provider: '',
      model: '',
      planner: 'fallback',
      ms: 1,
    })
    await sending
    const state = controller.getState()
    expect(state.phase).toBe('active')
    expect(state.pending).toBeNull()
    expect(state.log.some((entry) => entry.text.includes('旧结果'))).toBe(false)
    controller.dispose()
  })
})

describe('F-75 音频上行队列有界', () => {
  test('慢链路下超过 10 块丢最旧，保留最新语音并计数/记日志', async () => {
    installNative()
    const firstAudio = deferred<unknown>()
    const audioArgs: string[] = []
    let first = true
    const host = createHost({
      status: () => makeStatus({ planner: 'realtime' }),
      handlers: {
        liveRealtimeStart: () => makeStatus({ active: true }),
        liveRealtimeAudio: (args) => {
          const audio = String((args[0] as { audio?: unknown } | undefined)?.audio ?? '')
          audioArgs.push(audio)
          if (first) {
            first = false
            return firstAudio.promise
          }
          return {}
        },
      },
    })
    const controller = await loadController()
    controller.configure(host.invoke as never)
    await flushMicro()
    await controller.start()
    expect(controller.getState().phase).toBe('active')
    expect(controller.getState().micAvailable).toBe(true)
    for (let index = 1; index <= 15; index += 1) {
      mocks.micHooks?.onChunk(`chunk-${String(index)}`)
    }
    expect(audioArgs).toEqual(['chunk-1'])
    expect(controller.getState().audioDropped).toBe(5)
    expect(controller.getState().log.some((entry) => entry.text.includes('已丢弃'))).toBe(true)
    firstAudio.resolve({})
    await flushMicro(120)
    expect(audioArgs).toHaveLength(10)
    expect(audioArgs.at(-1)).toBe('chunk-15')
    expect(audioArgs).not.toContain('chunk-2')
    expect(audioArgs).toContain('chunk-7')
    await controller.stop(true)
    controller.dispose()
  })

  test('停止清空队列：在途返回后不再继续发送、不写迟到错误', async () => {
    installNative()
    const nextAudio = deferred<unknown>()
    const audioArgs: string[] = []
    const host = createHost({
      status: () => makeStatus({ planner: 'realtime' }),
      handlers: {
        liveRealtimeStart: () => makeStatus({ active: true }),
        liveRealtimeAudio: (args) => {
          audioArgs.push(String((args[0] as { audio?: unknown } | undefined)?.audio ?? ''))
          return nextAudio.promise
        },
      },
    })
    const controller = await loadController()
    controller.configure(host.invoke as never)
    await flushMicro()
    await controller.start()
    for (let index = 1; index <= 4; index += 1) mocks.micHooks?.onChunk(`c-${String(index)}`)
    expect(audioArgs).toEqual(['c-1'])
    await controller.stop(true)
    nextAudio.resolve({})
    await flushMicro(40)
    expect(audioArgs).toEqual(['c-1'])
    expect(controller.getState().phase).toBe('idle')
    controller.dispose()
  })
})

describe('F-20 麦克风启动超时变体与系统音频切换重入', () => {
  test('toggleSystemAudio 重入保护：连续两次点击只发起一次重启流程', async () => {
    installNative()
    const preference = deferred<unknown>()
    let preferenceCalls = 0
    const host = createHost({
      status: () => makeStatus({ planner: 'realtime' }),
      handlers: {
        liveRealtimeStart: () => makeStatus({ active: true }),
        liveRealtimeAudio: () => ({}),
        liveRealtimeImage: () => ({}),
        liveSetPreference: () => {
          preferenceCalls += 1
          return preference.promise
        },
      },
    })
    const controller = await loadController()
    controller.configure(host.invoke as never)
    await flushMicro()
    await controller.start()
    expect(controller.getState().phase).toBe('active')
    controller.onCapsuleAction({ action: 'system-audio-toggle' })
    controller.onCapsuleAction({ action: 'system-audio-toggle' })
    await flushMicro()
    expect(preferenceCalls).toBe(1)
    preference.resolve(
      makeStatus({
        planner: 'realtime',
        preferences: { ...(makeStatus().preferences as Record<string, unknown>), systemAudio: true },
      }),
    )
    await flushMicro(80)
    expect(preferenceCalls).toBe(1)
    expect(mocks.captureStartCount).toBeGreaterThanOrEqual(2)
    expect(controller.getState().phase).toBe('active')
    await controller.stop(true)
    controller.dispose()
  })

  test('8 秒超时后取消挂起的 start，不再上行音频', async () => {
    vi.useFakeTimers()
    installNative()
    const micStart = deferred<void>()
    mocks.micStartImpl = () => micStart.promise
    let audioCalls = 0
    const host = createHost({
      status: () => makeStatus({ planner: 'realtime' }),
      handlers: {
        liveRealtimeStart: () => makeStatus({ active: true }),
        liveRealtimeAudio: () => {
          audioCalls += 1
          return {}
        },
      },
    })
    const controller = await loadController()
    controller.configure(host.invoke as never)
    await flushMicro()
    const starting = controller.start()
    await flushMicro(60)
    expect(mocks.micStartCount).toBe(1)
    await vi.advanceTimersByTimeAsync(8_000)
    await flushMicro(60)
    await starting
    const state = controller.getState()
    expect(state.phase).toBe('active')
    expect(state.micAvailable).toBe(false)
    expect(state.micMuted).toBe(true)
    expect(mocks.micStopCount).toBeGreaterThanOrEqual(1)
    // 迟到的 start 返回也不得让界面重新可用或继续发音频
    micStart.resolve()
    await flushMicro(20)
    mocks.micHooks?.onChunk('late')
    await flushMicro(20)
    expect(audioCalls).toBe(0)
    controller.dispose()
  })
})

describe('F-70 实时图片大小阈值', () => {
  test('190KB JPEG 的 base64 + 元数据在 250KiB 宿主上限与 400KiB invoke 上限内', async () => {
    const controllerModule = await import('./controller')
    const { realtimeImageFitsHostLimit, realtimeImagePayloadBytes } = controllerModule
    const image = 'A'.repeat(4 * Math.ceil(190_000 / 3))
    expect(image.length).toBe(253_336)
    const screen = { x: 0, y: 0, width: 1920, height: 1080 }
    const frame = { epoch: 1, revision: 2, capturedAt: 1_700_000_000_000 }
    const bytes = realtimeImagePayloadBytes(image, screen, frame)
    expect(bytes).toBeLessThan(250 * 1024)
    expect(bytes).toBeLessThan(400 * 1024)
    expect(realtimeImageFitsHostLimit(image, screen, frame)).toBe(true)
    const bigger = 'A'.repeat(4 * Math.ceil(195_000 / 3))
    expect(realtimeImagePayloadBytes(bigger, screen, frame)).toBeGreaterThan(250 * 1024)
    expect(realtimeImageFitsHostLimit(bigger, screen, frame)).toBe(false)
  })

  test('sendImageFrame 用合法大小的帧调用 liveRealtimeImage 且不触发连续失败停止', async () => {
    installNative()
    const image = 'A'.repeat(4 * Math.ceil(190_000 / 3))
    mocks.grabJpegImpl = async () => ({
      blob: new Blob([new Uint8Array(190_000)], { type: 'image/jpeg' }),
      sourceWidth: 1280,
      sourceHeight: 720,
      width: 1280,
      height: 720,
      frame: { epoch: 1, revision: 1, capturedAt: Date.now() },
    })
    mocks.blobToBase64Impl = async () => image
    const sent: Array<{ image: string; screen: unknown; frame: unknown }> = []
    const host = createHost({
      status: () => makeStatus({ planner: 'realtime' }),
      handlers: {
        liveRealtimeStart: () => makeStatus({ active: true }),
        liveRealtimeImage: (args) => {
          sent.push(args[0] as { image: string; screen: unknown; frame: unknown })
          return {}
        },
      },
    })
    const controller = await loadController()
    controller.configure(host.invoke as never)
    await flushMicro()
    await controller.start()
    await flushMicro(60)
    expect(sent.length).toBe(1)
    expect(sent[0]?.image).toBe(image)
    expect(controller.getState().phase).toBe('active')
    expect(controller.getState().log.some((entry) => entry.text.includes('连续 3 次失败'))).toBe(false)
    await controller.stop(true)
    controller.dispose()
  })
})

describe('F-22 loopback 门控与 controller 联动', () => {
  test('speaking / PcmPlayer 播放态变化驱动 MicCapture 系统音频门控', async () => {
    installNative()
    const host = createHost({
      status: () => makeStatus({ planner: 'realtime' }),
      handlers: {
        liveRealtimeStart: () => makeStatus({ active: true }),
        liveRealtimeAudio: () => ({}),
        liveRealtimeImage: () => ({}),
      },
    })
    const controller = await loadController()
    controller.configure(host.invoke as never)
    await flushMicro()
    await controller.start()
    controller.onLiveEvent({ type: 'audio-delta', audio: 'AAAA', sampleRate: 24000, at: Date.now() })
    expect(controller.getState().speaking).toBe(true)
    expect(mocks.micSuppressed.at(-1)).toBe(true)
    controller.onLiveEvent({ type: 'audio-done', at: Date.now() })
    expect(controller.getState().speaking).toBe(false)
    expect(mocks.micSuppressed.at(-1)).toBe(false)
    mocks.pcmPlaying = true
    mocks.pcmHooks?.onPlayingChange?.(true)
    expect(mocks.micSuppressed.at(-1)).toBe(true)
    mocks.pcmPlaying = false
    mocks.pcmHooks?.onPlayingChange?.(false)
    expect(mocks.micSuppressed.at(-1)).toBe(false)
    await controller.stop(true)
    controller.dispose()
  })
})

describe('F-23 胶囊状态与外部关闭', () => {
  test('liveCapsule update 被拒时至少写一条日志，不静默冻结', async () => {
    installNative({
      liveCapsule: (args) => {
        if (args[0] === 'update') throw new Error('胶囊状态载荷被拒')
        return { shown: true, bounds: null, excludedFromCapture: true }
      },
    })
    const host = createHost({ status: () => makeStatus({ planner: 'fallback' }) })
    const controller = await loadController()
    controller.configure(host.invoke as never)
    await flushMicro()
    await controller.start()
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(
      controller.getState().log.some((entry) => entry.text.includes('胶囊状态同步失败') && entry.text.includes('胶囊状态载荷被拒')),
    ).toBe(true)
    await controller.stop(true)
    controller.dispose()
  })

  test('急停快捷键注册失败时日志提示改用胶囊/侧栏停止', async () => {
    installNative({
      liveOverlay: (args) => ({
        shown: args[0] === 'show',
        bounds: { x: 0, y: 0, width: 1920, height: 1080 },
        excludedFromCapture: true,
        stopShortcut: '',
        stopShortcutRegistered: false,
        stopShortcutError: '快捷键被其它程序占用',
      }),
    })
    const host = createHost({ status: () => makeStatus({ planner: 'fallback' }) })
    const controller = await loadController()
    controller.configure(host.invoke as never)
    await flushMicro()
    await controller.start()
    expect(
      controller
        .getState()
        .log.some((entry) => entry.text.includes('急停快捷键') && entry.text.includes('快捷键被其它程序占用')),
    ).toBe(true)
    await controller.stop(true)
    controller.dispose()
  })

  test('胶囊被外部关闭（onCapsuleClosed）时停止会话并留日志', async () => {
    const { controller } = await startFallback()
    controller.onCapsuleClosed()
    await flushMicro(50)
    expect(controller.getState().phase).toBe('idle')
    expect(controller.getState().log.some((entry) => entry.text.includes('胶囊窗口已被关闭'))).toBe(true)
    controller.dispose()
  })
})

describe('F-77 D-10 远程壳静默跳过状态刷新', () => {
  test('没有原生桥时 configure 不调用 liveStatus 且 error 为空', async () => {
    delete (globalThis as unknown as { dscNative?: unknown }).dscNative
    const invoke = vi.fn(async () => {
      throw new Error('远程壳不开放这个方法：liveStatus')
    })
    const controller = await loadController()
    controller.configure(invoke as never)
    await flushMicro()
    expect(invoke).not.toHaveBeenCalled()
    expect(controller.getState().error).toBe('')
    controller.dispose()
  })

  test('有原生桥但方法面不含 liveStatus 时 bindChannel 跳过刷新、error 为空', async () => {
    installNative()
    const invoke = vi.fn(async () => {
      throw new Error('远程壳不开放这个方法：liveStatus')
    })
    const controller = await loadController()
    controller.bindChannel({ invoke: invoke as never, allowedMethods: () => ['ping', 'submit'] })
    await flushMicro()
    expect(invoke).not.toHaveBeenCalled()
    expect(controller.getState().error).toBe('')
    controller.dispose()
  })
})

describe('F-77 D-11 忽略 stopping/idle 的迟到 error 事件', () => {
  test('空闲时不因迟到 error 改 error / 写日志', async () => {
    installNative()
    const host = createHost({ status: () => makeStatus({ planner: 'fallback' }) })
    const controller = await loadController()
    controller.configure(host.invoke as never)
    await flushMicro()
    const before = controller.getState().log.length
    controller.onLiveEvent({ type: 'error', error: '握手迟到错误', message: '握手迟到错误', at: Date.now() })
    expect(controller.getState().error).toBe('')
    expect(controller.getState().log.length).toBe(before)
    controller.dispose()
  })

  test('stopping 阶段忽略迟到 error，stop 仍回到 idle', async () => {
    const { controller, host } = await startFallback()
    const stop = deferred<unknown>()
    host.handlers.liveStop = () => stop.promise
    const stopping = controller.stop(true)
    expect(controller.getState().phase).toBe('stopping')
    controller.onLiveEvent({ type: 'error', error: '握手迟到错误', message: '握手迟到错误', at: Date.now() })
    expect(controller.getState().error).toBe('')
    await flushMicro(40)
    stop.resolve(makeStatus({ planner: 'fallback' }))
    await stopping
    expect(controller.getState().phase).toBe('idle')
    controller.dispose()
  })
})

describe('F-77 D-08 唤醒重试退避与永久错误', () => {
  test('退避序列 15/30/60/120/300 秒封顶并带 ±20% 抖动', async () => {
    const module = await import('./controller')
    const { wakeRetryDelayMs, WAKE_RETRY_BASE_MS } = module
    expect(WAKE_RETRY_BASE_MS).toEqual([15_000, 30_000, 60_000, 120_000, 300_000])
    const half = (): number => 0.5
    expect(wakeRetryDelayMs(0, half)).toBe(15_000)
    expect(wakeRetryDelayMs(1, half)).toBe(30_000)
    expect(wakeRetryDelayMs(2, half)).toBe(60_000)
    expect(wakeRetryDelayMs(3, half)).toBe(120_000)
    expect(wakeRetryDelayMs(4, half)).toBe(300_000)
    expect(wakeRetryDelayMs(99, half)).toBe(300_000)
    expect(wakeRetryDelayMs(0, () => 0)).toBe(12_000)
    expect(wakeRetryDelayMs(0, () => 1)).toBe(18_000)
  })

  test('瞬时错误按退避重试，永久错误停止自动重试', async () => {
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    installNative()
    let permanent = false
    let wakeStarts = 0
    const status = (): unknown =>
      makeStatus({
        planner: 'realtime',
        preferences: {
          ...(makeStatus().preferences as Record<string, unknown>),
          wakeWordEnabled: true,
          wakeWordAsr: 'qwen',
        },
        wake: {
          enabled: true,
          listening: false,
          phrase: 'hey skydive',
          state: 'error',
          problem: '网络不可用',
          ...(permanent ? { permanent: true } : {}),
        },
      })
    const host = createHost({
      status,
      handlers: {
        liveWakeStart: () => {
          wakeStarts += 1
          if (permanent && wakeStarts > 1) throw new Error('凭据未配置')
          throw new Error('网络不可用')
        },
        liveWakeStop: () => status(),
        liveStatus: () => status(),
      },
    })
    const controller = await loadController()
    controller.configure(host.invoke as never)
    await flushMicro(40)
    expect(wakeStarts).toBe(1)
    expect(controller.getState().wakeProblem).toContain('网络不可用')
    // 第一次失败后 15 秒重试
    await vi.advanceTimersByTimeAsync(14_999)
    expect(wakeStarts).toBe(1)
    await vi.advanceTimersByTimeAsync(1)
    await flushMicro(40)
    expect(wakeStarts).toBe(2)
    // 第二次失败后 30 秒重试
    await vi.advanceTimersByTimeAsync(29_999)
    expect(wakeStarts).toBe(2)
    await vi.advanceTimersByTimeAsync(1)
    await flushMicro(40)
    expect(wakeStarts).toBe(3)

    // 现在后端把错误标成永久性：本次失败后不再自动重试
    permanent = true
    await vi.advanceTimersByTimeAsync(60_000)
    await flushMicro(60)
    const afterPermanent = wakeStarts
    await vi.advanceTimersByTimeAsync(400_000)
    await flushMicro(60)
    expect(wakeStarts).toBe(afterPermanent)
    expect(controller.getState().wakeProblem).toContain('凭据未配置')
    controller.dispose()
  })
})

describe('F-77 D-09 唤醒命中可取消确认 + 冷却', () => {
  test('命中后 2.5 秒倒计时可取消，冷却期内忽略重复触发，冷却后可正常开始', async () => {
    vi.useFakeTimers()
    installNative()
    let liveStarts = 0
    const status = (): unknown =>
      makeStatus({
        planner: 'fallback',
        model: 'deepseek-chat',
        preferences: {
          ...(makeStatus().preferences as Record<string, unknown>),
          wakeWordEnabled: true,
          wakeWordAsr: 'local',
        },
        wake: {
          enabled: true,
          listening: true,
          phrase: 'hey skydive',
          state: 'ready',
          engine: 'local',
        },
      })
    const host = createHost({
      status,
      handlers: {
        liveWakeStart: () => status(),
        liveWakeStop: () => status(),
        liveStart: () => {
          liveStarts += 1
          return status()
        },
        liveStop: () => status(),
        liveRealtimeStop: () => status(),
      },
    })
    const controller = await loadController()
    controller.configure(host.invoke as never)
    await flushMicro(40)
    expect(controller.getState().wakeListening).toBe(true)

    controller.onLiveEvent({ type: 'wake-detected', text: 'hey skydive', at: Date.now() })
    await flushMicro(30)
    expect(controller.getState().wakePending).toBe(true)
    expect(liveStarts).toBe(0)
    // 取消后倒计时不再开始会话
    controller.cancelWakeStart()
    await flushMicro(10)
    expect(controller.getState().wakePending).toBe(false)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(liveStarts).toBe(0)

    // 冷却期内再次触发被忽略（离首次命中约 3 秒 < 8 秒）
    controller.onLiveEvent({ type: 'wake-detected', text: 'hey skydive', at: Date.now() })
    await flushMicro(20)
    expect(controller.getState().wakePending).toBe(false)

    // 超过冷却期后触发：等 2.5 秒自动开始
    await vi.advanceTimersByTimeAsync(6_000)
    controller.onLiveEvent({ type: 'wake-detected', text: 'hey skydive', at: Date.now() })
    await flushMicro(30)
    expect(controller.getState().wakePending).toBe(true)
    await vi.advanceTimersByTimeAsync(2_500)
    await flushMicro(120)
    expect(liveStarts).toBe(1)
    expect(controller.getState().phase).toBe('active')
    controller.dispose()
  })
})
