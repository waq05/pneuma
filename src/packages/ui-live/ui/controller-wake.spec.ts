/**
 * 控制器：用户改唤醒词口令 / 识别引擎后，空闲监听自动用新配置重启。
 *
 * 音频与采集用假实现（不碰麦克风/屏幕），宿主通道用假 invoke 记录调用序列。
 *
 * @module @pneuma/ui-live/ui/controller-wake.spec
 */
import { afterEach, describe, expect, test, vi } from 'vitest'

const audioMocks = vi.hoisted(() => ({ wakeStarts: 0, wakeStops: 0 }))

vi.mock('./audio', () => {
  class WakeWordListener {
    running = false
    hooks: unknown
    constructor(hooks: unknown) {
      this.hooks = hooks
    }
    async start(): Promise<void> {
      this.running = true
      audioMocks.wakeStarts += 1
    }
    async stop(): Promise<void> {
      this.running = false
      audioMocks.wakeStops += 1
    }
  }
  class MicCapture {
    constructor(_hooks: unknown) {}
    async start(): Promise<void> {}
    async stop(): Promise<void> {}
    setMuted(): void {}
  }
  class PcmPlayer {
    push(): void {}
    clear(): void {}
    dispose(): void {}
  }
  return {
    MicCapture,
    PcmPlayer,
    WakeWordListener,
    blobToBase64: async () => '',
    shouldMuteLoopback: () => false,
  }
})

vi.mock('./capture', () => {
  class ScreenCapture {
    stats = {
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
    constructor(_hooks: unknown) {}
    async start(): Promise<void> {}
    async stop(): Promise<void> {}
  }
  return { ScreenCapture }
})

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

afterEach(() => {
  audioMocks.wakeStarts = 0
  audioMocks.wakeStops = 0
  delete (globalThis as unknown as { dscNative?: unknown }).dscNative
})

describe('LiveController 唤醒设置热更新', () => {
  test('修改唤醒词口令后自动重启监听，状态与侧栏口令同步更新', async () => {
    // 桌面壳才有原生桥（refreshStatus 在浏览器 / 远程壳静默跳过，见 D-10）
    ;(globalThis as unknown as { dscNative?: unknown }).dscNative = {
      version: 1,
      call: async () => ({}),
      on: () => () => undefined,
    }
    const { liveController } = await import('./controller')
    let phrase = 'hey skydive'
    let engine: 'auto' | 'local' | 'qwen' = 'local'
    const calls: Array<{ method: string; args: unknown[] }> = []
    const status = () => ({
      active: false,
      pluginRunning: true,
      sessionId: null,
      startedAt: null,
      expiresAt: null,
      provider: 'qwen',
      model: 'qwen3.8-omni-flash-realtime',
      planner: 'realtime' as const,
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
        captureDisplay: 'primary' as const,
        context: '',
        wakeWordEnabled: true,
        wakeWordPhrase: phrase,
        wakeWordAsr: engine,
      },
      wake: {
        enabled: true,
        listening: true,
        phrase,
        state: 'ready' as const,
        engine: engine === 'qwen' ? ('qwen' as const) : ('local' as const),
      },
    })
    const invoke = async (method: string, args: unknown[] = []): Promise<unknown> => {
      calls.push({ method, args })
      if (method === 'liveStatus' || method === 'liveWakeStart' || method === 'liveWakeStop') return status()
      return {}
    }
    liveController.configure((method, params) => invoke(method, params ?? []) as Promise<never>)
    await sleep(40)
    expect(calls.filter((item) => item.method === 'liveWakeStart')).toHaveLength(1)
    expect(liveController.getState().wakeListening).toBe(true)
    expect(liveController.getState().wakeWordPhrase).toBe('hey skydive')

    // 用户在设置里改了唤醒词：refreshStatus（preferences 事件触发）应自动停旧起新
    phrase = '小屏小屏'
    const startsBefore = calls.filter((item) => item.method === 'liveWakeStart').length
    const stopsBefore = calls.filter((item) => item.method === 'liveWakeStop').length
    await liveController.refreshStatus()
    await sleep(40)
    expect(calls.filter((item) => item.method === 'liveWakeStart').length).toBe(startsBefore + 1)
    expect(calls.filter((item) => item.method === 'liveWakeStop').length).toBeGreaterThanOrEqual(stopsBefore + 1)
    expect(liveController.getState().wakeWordPhrase).toBe('小屏小屏')
    expect(liveController.getState().wakeListening).toBe(true)

    // 切换识别引擎同样触发重启
    engine = 'qwen'
    const startsBeforeEngine = calls.filter((item) => item.method === 'liveWakeStart').length
    await liveController.refreshStatus()
    await sleep(40)
    expect(calls.filter((item) => item.method === 'liveWakeStart').length).toBe(startsBeforeEngine + 1)
    expect(liveController.getState().wakeListening).toBe(true)
    liveController.dispose()
  })
})
