/**
 * ui-live 采集与音频竞态测试：
 * - F-20：MicCapture / ScreenCapture 在挂起启动途中 stop 时，后续返回的轨道必须被 stop 且不得进入 active。
 * - F-22：loopback 门控纯函数、MicCapture gain 门控与 PcmPlayer 播放中标记/时间窗。
 * - F-23-2：默认不建 VideoEncoder（无消费者时）。
 * - F-23-5：多屏采集 + 系统音频回退重试时，按请求序号对齐显示器槽位。
 *
 * 全部用假 DOM / WebAudio / MediaStream，不碰真实设备与 ~/.dsc。
 *
 * @module @pneuma/ui-live/ui/audio-capture.spec
 */
import { afterEach, describe, expect, test, vi } from 'vitest'
import { MicCapture, PcmPlayer, shouldMuteLoopback } from './audio.js'
import { ScreenCapture } from './capture.js'

class FakeTrack {
  readonly kind: string
  enabled = true
  stopped = false
  private listeners = new Map<string, Set<() => void>>()

  constructor(kind: string) {
    this.kind = kind
  }

  stop(): void {
    this.stopped = true
    this.emit('ended')
  }

  addEventListener(type: string, listener: () => void): void {
    let set = this.listeners.get(type)
    if (set === undefined) {
      set = new Set()
      this.listeners.set(type, set)
    }
    set.add(listener)
  }

  removeEventListener(type: string, listener: () => void): void {
    this.listeners.get(type)?.delete(listener)
  }

  emit(type: string): void {
    for (const listener of this.listeners.get(type) ?? []) listener()
  }
}

class FakeStream {
  private readonly tracks: FakeTrack[]
  constructor(tracks: FakeTrack[]) {
    this.tracks = tracks
  }
  getTracks(): FakeTrack[] {
    return [...this.tracks]
  }
  getAudioTracks(): FakeTrack[] {
    return this.tracks.filter((track) => track.kind === 'audio')
  }
  getVideoTracks(): FakeTrack[] {
    return this.tracks.filter((track) => track.kind === 'video')
  }
}

class FakeGain {
  gain = { value: 1 }
  connect(_target: unknown): void {}
  disconnect(): void {}
}

class FakeSource {
  connect(_target: unknown): void {}
  disconnect(): void {}
}

class FakeProcessor {
  onaudioprocess: ((event: unknown) => void) | null = null
  connect(_target: unknown): void {}
  disconnect(): void {}
}

class FakeAudioContext {
  static instances: FakeAudioContext[] = []
  readonly sampleRate: number
  readonly destination = {}
  currentTime = 0
  state = 'running'
  gains: FakeGain[] = []
  sources: Array<{ onended: (() => void) | null; stop: () => void }> = []

  constructor(options?: { sampleRate?: number }) {
    this.sampleRate = options?.sampleRate ?? 48000
    FakeAudioContext.instances.push(this)
  }
  resume(): Promise<void> {
    return Promise.resolve()
  }
  close(): Promise<void> {
    this.state = 'closed'
    return Promise.resolve()
  }
  createMediaStreamSource(_stream: unknown): FakeSource {
    return new FakeSource()
  }
  createScriptProcessor(_size: number, _input: number, _output: number): FakeProcessor {
    return new FakeProcessor()
  }
  createGain(): FakeGain {
    const gain = new FakeGain()
    this.gains.push(gain)
    return gain
  }
  createBuffer(_channels: number, count: number, rate: number): { duration: number; getChannelData: () => Float32Array } {
    const data = new Float32Array(count)
    return { duration: count / rate, getChannelData: () => data }
  }
  createBufferSource(): { buffer: unknown; connect: (t: unknown) => void; start: () => void; stop: () => void; onended: (() => void) | null } {
    const source = {
      buffer: null as unknown,
      connect(_target: unknown): void {},
      start(): void {},
      stop(): void {},
      onended: null as (() => void) | null,
    }
    this.sources.push(source)
    return source
  }
}

function fakeVideo(): Record<string, unknown> {
  return {
    videoWidth: 1280,
    videoHeight: 720,
    readyState: 2,
    muted: false,
    playsInline: false,
    autoplay: false,
    srcObject: null as unknown,
    play: () => Promise.resolve(),
    pause(): void {},
    addEventListener(): void {},
    removeEventListener(): void {},
  }
}

function fakeCanvas(): Record<string, unknown> {
  return {
    width: 0,
    height: 0,
    getContext: () => ({
      fillStyle: '',
      fillRect(): void {},
      drawImage(): void {},
    }),
    toBlob(callback: (blob: Blob | null) => void): void {
      callback(new Blob([], { type: 'image/jpeg' }))
    },
  }
}

const originalMediaDevices = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices')

function stubGlobals(): void {
  vi.stubGlobal('MediaStream', FakeStream)
  vi.stubGlobal('AudioContext', FakeAudioContext)
  FakeAudioContext.instances = []
  const originalCreate = document.createElement.bind(document)
  vi.spyOn(document, 'createElement').mockImplementation(((tag: string, options?: unknown) => {
    if (tag === 'video') return fakeVideo() as unknown as HTMLElement
    if (tag === 'canvas') return fakeCanvas() as unknown as HTMLElement
    return originalCreate(tag, options as never)
  }) as typeof document.createElement)
}

function setMediaDevices(devices: { getUserMedia?: unknown; getDisplayMedia?: unknown; enumerateDevices?: unknown }): void {
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: { enumerateDevices: async () => [], ...devices },
  })
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  if (originalMediaDevices !== undefined) {
    Object.defineProperty(navigator, 'mediaDevices', originalMediaDevices)
  }
})

describe('F-20 启动途中停止：挂起的采集返回后必须自停', () => {
  test('MicCapture.start 挂起在 getUserMedia，stop 后返回的轨道被 stop 且不 active', async () => {
    stubGlobals()
    const track = new FakeTrack('audio')
    const stream = new FakeStream([track])
    let resolveGum: (value: FakeStream) => void = () => undefined
    let signalCalled: () => void = () => undefined
    const called = new Promise<void>((resolve) => {
      signalCalled = resolve
    })
    setMediaDevices({
      getUserMedia: () => {
        signalCalled()
        return new Promise<FakeStream>((resolve) => {
          resolveGum = resolve
        })
      },
    })
    const mic = new MicCapture({ onChunk: () => {}, onLevel: () => {}, onEnded: () => {} })
    const starting = mic.start({})
    await called
    await mic.stop()
    resolveGum(stream)
    await expect(starting).rejects.toThrow()
    expect(track.stopped).toBe(true)
    expect(mic.running).toBe(false)
    expect(mic.available).toBe(false)
  })

  test('ScreenCapture.start 挂起在 getDisplayMedia，stop 后返回的视频轨被 stop 且 stats 不激活', async () => {
    stubGlobals()
    const track = new FakeTrack('video')
    const stream = new FakeStream([track])
    let resolveGdm: (value: FakeStream) => void = () => undefined
    let signalCalled: () => void = () => undefined
    const called = new Promise<void>((resolve) => {
      signalCalled = resolve
    })
    setMediaDevices({
      getDisplayMedia: () => {
        signalCalled()
        return new Promise<FakeStream>((resolve) => {
          resolveGdm = resolve
        })
      },
    })
    const capture = new ScreenCapture({ onStats: () => {} })
    const starting = capture.start()
    await called
    await capture.stop()
    resolveGdm(stream)
    await expect(starting).rejects.toThrow()
    expect(track.stopped).toBe(true)
    expect(capture.stats.active).toBe(false)
  })
})

describe('F-22 loopback 门控', () => {
  test('模型说话 / 本地播放 / 本地朗读任一为真时静音 loopback', () => {
    expect(shouldMuteLoopback({})).toBe(false)
    expect(shouldMuteLoopback({ speaking: true })).toBe(true)
    expect(shouldMuteLoopback({ outputPlaying: true })).toBe(true)
    expect(shouldMuteLoopback({ ttsSpeaking: true })).toBe(true)
    expect(shouldMuteLoopback({ speaking: false, outputPlaying: false, ttsSpeaking: false })).toBe(false)
  })

  test('MicCapture 只调 loopback gain；setMuted 只影响麦克风轨', async () => {
    stubGlobals()
    const micTrack = new FakeTrack('audio')
    const loopTrack = new FakeTrack('audio')
    const micStream = new FakeStream([micTrack])
    const systemStream = new FakeStream([loopTrack])
    setMediaDevices({ getUserMedia: async () => micStream })
    const mic = new MicCapture({ onChunk: () => {}, onLevel: () => {}, onEnded: () => {} })
    await mic.start({ systemStream: systemStream as unknown as MediaStream })
    const context = FakeAudioContext.instances.at(-1)
    expect(context).toBeDefined()
    // createGain 顺序：sink（静音用）→ system loopback 增益
    const loopGain = context!.gains[1]
    expect(loopGain?.gain.value).toBe(1)
    expect(mic.systemAudioActive).toBe(true)

    mic.setSystemAudioSuppressed(true)
    expect(loopGain?.gain.value).toBe(0)
    mic.setSystemAudioSuppressed(false)
    expect(loopGain?.gain.value).toBe(1)

    mic.setMuted(true)
    expect(micTrack.enabled).toBe(false)
    expect(loopGain?.gain.value).toBe(1)
    expect(loopTrack.enabled).toBe(true)
    mic.setMuted(false)
    expect(micTrack.enabled).toBe(true)
    expect(loopGain?.gain.value).toBe(1)
    await mic.stop()
  })

  test('PcmPlayer 播放中标记：play → playing，onended/clear/时间窗 → false', () => {
    vi.useFakeTimers()
    stubGlobals()
    const events: boolean[] = []
    const player = new PcmPlayer({ onPlayingChange: (playing) => events.push(playing) })
    const audio = btoa(String.fromCharCode(0, 0, 1, 2, 3, 4))
    expect(player.playing).toBe(false)
    player.play(audio, 24000)
    expect(player.playing).toBe(true)
    expect(events).toEqual([true])
    const context = FakeAudioContext.instances.at(-1)
    const source = context?.sources.at(-1)
    expect(source).toBeDefined()
    source?.onended?.()
    expect(player.playing).toBe(false)
    expect(events).toEqual([true, false])

    player.play(audio, 24000)
    expect(player.playing).toBe(true)
    player.clear()
    expect(player.playing).toBe(false)
    expect(events).toEqual([true, false, true, false])

    // 没有 onended 时，墙钟时间窗兜底把 playing 落回 false
    player.play(audio, 24000)
    expect(player.playing).toBe(true)
    vi.advanceTimersByTime(500)
    expect(player.playing).toBe(false)
    player.dispose()
  })
})

describe('F-23-2 默认不建 VideoEncoder', () => {
  test('ScreenCapture.start 默认 encodeVideo=false 不构造 VideoEncoder', async () => {
    stubGlobals()
    const videoTrack = new FakeTrack('video')
    const stream = new FakeStream([videoTrack])
    setMediaDevices({ getDisplayMedia: async () => stream })
    const encoderConstructed = vi.fn()
    vi.stubGlobal(
      'VideoEncoder',
      class {
        constructor() {
          encoderConstructed()
          throw new Error('不该进来')
        }
        static async isConfigSupported() {
          return { supported: true }
        }
      },
    )
    const capture = new ScreenCapture({ onStats: () => {} })
    await capture.start()
    expect(encoderConstructed).not.toHaveBeenCalled()
    expect(capture.stats.active).toBe(true)
    await capture.stop()
    expect(capture.stats.active).toBe(false)
  })
})

describe('F-23-5 多屏采集轮转对齐', () => {
  test('首请求带音频失败后的重试按请求序号 % 屏数落槽，不会整体错位', async () => {
    stubGlobals()
    const displays = [
      { bounds: { x: 0, y: 0, width: 1920, height: 1080 } },
      { bounds: { x: -1920, y: 0, width: 1920, height: 1080 } },
      { bounds: { x: 1920, y: 0, width: 1920, height: 1080 } },
    ]
    // 主进程轮转顺序：请求 0→屏0（带音频失败），1→屏1，2→屏2，3→屏0
    const makeStream = (name: string): { stream: FakeStream; track: FakeTrack } => {
      const track = new FakeTrack('video')
      return { stream: new FakeStream([track]), track }
    }
    const streams = [makeStream('call1'), makeStream('call2'), makeStream('call3')]
    const calls: Array<{ audio?: boolean }> = []
    let index = 0
    setMediaDevices({
      getDisplayMedia: async (constraints: { audio?: boolean }) => {
        calls.push({ audio: constraints.audio })
        const current = calls.length
        if (current === 1) {
          if (constraints.audio !== true) throw new Error('首请求应尝试系统音频')
          throw new Error('loopback unavailable')
        }
        const result = streams[index]
        index += 1
        return result!.stream
      },
    })
    const capture = new ScreenCapture({ onStats: () => {} })
    await capture.start({
      fps: 15,
      systemAudio: true,
      layout: { displays, virtualBounds: { x: -1920, y: 0, width: 5760, height: 1080 } },
    })
    expect(calls).toEqual([{ audio: true }, { audio: false }, { audio: false }, { audio: false }])
    const internals = capture as unknown as { streams: FakeStream[]; videos: unknown[] }
    // 槽位 0 = 第 4 次请求（ordinal 3 % 3 = 0），槽位 1/2 对应第 2/3 次请求
    expect(internals.streams[0]).toBe(streams[2]!.stream)
    expect(internals.streams[1]).toBe(streams[0]!.stream)
    expect(internals.streams[2]).toBe(streams[1]!.stream)
    expect(capture.stats.codec).toBe('canvas-composite')
    await capture.stop()
    for (const item of streams) expect(item.track.stopped).toBe(true)
  })
})
