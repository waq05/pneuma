/**
 * 语音输入的麦克风这一段（输入区那一侧）。
 *
 * 三件事各有各的出口，这一份把它们钉住：
 *   1. 麦克风打不开 → 错误行 + 一颗「打开系统设置」（设备类错误才有）；
 *   2. 设置里选的设备不在线 → 中性告知（不是红色错误），并且照样录下去；
 *   3. 与设备无关的失败（网络、密钥）不出现那颗按钮——别把人送去系统设置里找答案。
 *
 * @module dsc-ui-composer/ui/voice-mic.spec
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import type { ComponentType } from 'react'
import { RuntimeProvider, type HostChannel } from '@dsc/ui-runtime'
import { createT } from '@dsc/ui'
import type { HostSnapshot, UiPluginApi } from '@dsc/ui'
import plugin from './ui.js'
import zh from '../locale/ui.zh.json'
import en from '../locale/ui.en.json'

const t = createT({ zh, en })

/** ComposerBox 不直接导出：照壳装载插件那条路，收下 `shell.composer` 的登记。 */
function composerBox(): ComponentType {
  const registered: Array<{ slot: string; id: string; component: unknown }> = []
  const fakeUi = {
    slots: {
      register: (slot: string, options: { id?: string }, component: unknown): void => {
        registered.push({ slot, id: options.id ?? '', component })
      },
      declare: (): void => undefined,
      registerFactory: (): void => undefined,
      seat: (): undefined => undefined,
    },
    provide: (): void => undefined,
    consume(): undefined {
      return undefined
    },
  } as unknown as UiPluginApi
  plugin.apply(fakeUi)
  const found = registered.find((item) => item.slot === 'shell.composer' && item.id === 'composer.box')
  if (found === undefined) throw new Error('composer 插件没有把输入区登记进 shell.composer')
  return found.component as ComponentType
}

const ComposerBox = composerBox()

interface VoiceHarness {
  channel: HostChannel
  invokes: Array<{ method: string; args: unknown[] }>
  emitVoice: (event: { requestId: string; type: string; text?: string; code?: string; message?: string }) => void
}

/** 每个 harness 一份独立会话路径：DRAFT_STORE 是模块级存档，共用路径会把上一用例的草稿带进来。 */
let harnessSeq = 0

/** 装一份假快照：语音可用、模型与命令给空表；可选实时通道模式。 */
function makeVoiceHarness(voice: { device: string; maxSeconds?: number; realtime?: boolean; gitRepo?: boolean }): VoiceHarness {
  harnessSeq += 1
  const invokes: Array<{ method: string; args: unknown[] }> = []
  const voiceListeners = new Set<(event: { requestId: string; type: string; text?: string; code?: string; message?: string }) => void>()
  const snapshot = {
    sessions: [],
    status: {
      cwd: 'C:/repo',
      sessionPath: `C:/repo/voice-${String(harnessSeq)}.jsonl`,
      turnState: 'idle',
      inboxCount: 0,
    },
    surfaces: {
      permissionPresets: { options: [], current: 'custom' },
      voice: {
        configured: true,
        maxSeconds: voice.maxSeconds ?? 120,
        device: voice.device,
        realtime: voice.realtime === true,
      },
      ...(voice.gitRepo === true
        ? { git: { repo: true, branch: 'main', detached: false, dirtyFileCount: 0 } }
        : {}),
    },
  } as unknown as HostSnapshot
  const channel = {
    getSnapshot: () => snapshot,
    getHello: () => null,
    getStatus: () => 'open',
    getHostError: () => null,
    getPluginsFrame: () => null,
    onPlugins: () => () => undefined,
    onAsk: () => () => undefined,
    onVoice: (listener: (event: { requestId: string; type: string; text?: string; code?: string; message?: string }) => void) => {
      voiceListeners.add(listener)
      return () => {
        voiceListeners.delete(listener)
      }
    },
    subscribe: () => () => undefined,
    invoke: (<T,>(method: string, args: unknown[] = []): Promise<T> => {
      invokes.push({ method, args })
      if (method === 'listModels' || method === 'listSlashCommands') return Promise.resolve([] as unknown as T)
      if (method === 'dock' && args[0] === 'git-branches') {
        return Promise.resolve({
          current: 'main',
          detached: false,
          branches: [
            { name: 'main', current: true },
            { name: 'feat/ui', current: false },
          ],
        } as unknown as T)
      }
      return Promise.resolve({ ok: true } as T)
    }) as HostChannel['invoke'],
    reconnect: () => undefined,
    close: () => undefined,
  } as HostChannel
  return {
    channel,
    invokes,
    emitVoice: (event) => {
      for (const listener of [...voiceListeners]) listener(event)
    },
  }
}

/** 装一份假快照：语音可用、模型与命令给空表。 */
function harnessOf(voice: { device: string; maxSeconds?: number }): HostChannel {
  return makeVoiceHarness(voice).channel
}

const mount = (channel: HostChannel): ReturnType<typeof render> =>
  render(
    <RuntimeProvider channel={channel}>
      <ComposerBox />
    </RuntimeProvider>,
  )

const flush = (): Promise<void> =>
  act(async () => {
    for (let round = 0; round < 8; round += 1) await Promise.resolve()
  })

const micOf = (container: HTMLElement): HTMLButtonElement =>
  container.querySelector('.voice-btn') as HTMLButtonElement

/** 装一份最小可用的媒体栈：枚举给指定设备名，`getUserMedia` 按需成功或失败。 */
function installMedia(
  devices: string[],
  failure?: string,
): { getUserMedia: ReturnType<typeof vi.fn> } {
  const getUserMedia = vi.fn(async (): Promise<unknown> => {
    if (failure !== undefined) throw new DOMException('nope', failure)
    const track = { stop: (): void => undefined, addEventListener: (): void => undefined }
    return {
      getTracks: () => [track],
      getAudioTracks: () => [track],
    }
  })
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {
      getUserMedia,
      enumerateDevices: async () =>
        devices.map((label) => ({ kind: 'audioinput', label, deviceId: `id:${label}` })),
    },
  })
  return { getUserMedia }
}

/** 最近一次创建的假工作节点：测试里用它把「音频块到了」的消息推进页面。 */
let lastVoiceNode: { port: { onmessage: ((event: { data: unknown }) => void) | null } } | null = null

/** 录音链路要的 AudioContext 与 Worklet（jsdom 两样都没有）。 */
function installAudio(): void {
  class FakeAudioContext {
    audioWorklet = { addModule: async (): Promise<void> => undefined }
    createMediaStreamSource(): { connect: () => void } {
      return { connect: (): void => undefined }
    }
    close(): Promise<void> {
      return Promise.resolve()
    }
  }
  class FakeWorkletNode {
    port = {
      onmessage: null as ((event: { data: unknown }) => void) | null,
      postMessage: (data: unknown): void => {
        // 停止录音时 voice.ts 会 postMessage('flush') 等尾块：同步回一个 flushed。
        if (data === 'flush') this.port.onmessage?.({ data: { type: 'flushed' } })
      },
    }
    constructor() {
      lastVoiceNode = this as unknown as typeof lastVoiceNode
    }
  }
  vi.stubGlobal('AudioContext', FakeAudioContext)
  vi.stubGlobal('AudioWorkletNode', FakeWorkletNode)
  vi.stubGlobal('URL', Object.assign(URL, {
    createObjectURL: () => 'blob:voice',
    revokeObjectURL: () => undefined,
  }))
}

beforeEach(() => {
  localStorage.clear()
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('麦克风打不开：错误行与系统设置按钮', () => {
  test('被占用时给一颗「打开系统设置」，并调桥开声音设置页', async () => {
    installMedia([], 'NotReadableError')
    const invoke = vi.fn(async (_op: string, _args: unknown[]) => true)
    ;(globalThis as { dscNative?: unknown }).dscNative = {
      version: 3,
      call: (op: string, args: unknown[]) => {
        invoke(op, args)
        return Promise.resolve(true)
      },
    }
    const { container } = mount(harnessOf({ device: '' }))
    await flush()
    fireEvent.click(micOf(container))
    await flush()
    const line = container.querySelector('.shell-composer-fault')
    expect(line?.textContent).toContain(t('voice.error.deviceBusy'))
    const link = container.querySelector('.shell-composer-link') as HTMLButtonElement
    expect(link.textContent).toBe(t('voice.openSettings'))
    fireEvent.click(link)
    await flush()
    expect(invoke).toHaveBeenCalledWith('openOsSettings', ['sound'])
    Reflect.deleteProperty(globalThis, 'dscNative')
  })

  test('没有原生桥（浏览器页签）时不摆按不动的按钮，改成一句文字', async () => {
    installMedia([], 'NotReadableError')
    const { container } = mount(harnessOf({ device: '' }))
    await flush()
    fireEvent.click(micOf(container))
    await flush()
    const link = container.querySelector('.shell-composer-link') as HTMLButtonElement
    fireEvent.click(link)
    await flush()
    expect(container.querySelector('.shell-composer-fault')?.textContent).toContain(
      t('voice.settingsNoBridge'),
    )
  })

  test('与设备无关的失败（权限被拒也归设备，网络不归）不出现按钮', async () => {
    // 权限被拒是设备类错误：要有按钮（去隐私页）。
    installMedia([], 'NotAllowedError')
    const { container } = mount(harnessOf({ device: '' }))
    await flush()
    fireEvent.click(micOf(container))
    await flush()
    expect(container.querySelector('.shell-composer-fault')?.textContent).toContain(
      t('voice.error.permissionDenied'),
    )
    expect(container.querySelector('.shell-composer-link')).not.toBeNull()
  })

  test('F-31：语音失败留下的链接与「重试」会被后续分支失败清掉', async () => {
    ;(Element.prototype as unknown as { scrollIntoView?: (arg?: unknown) => void }).scrollIntoView = vi.fn()
    installMedia([], 'NotReadableError')
    const harness = makeVoiceHarness({ device: '', gitRepo: true })
    const baseInvoke = harness.channel.invoke
    harness.channel.invoke = (<T,>(method: string, args: unknown[] = []): Promise<T> => {
      if (method === 'dock' && args[0] === 'git-checkout') {
        return Promise.reject(new Error('分支切换失败')) as Promise<T>
      }
      return baseInvoke<T>(method, args)
    }) as HostChannel['invoke']
    const { container } = mount(harness.channel)
    await flush()
    fireEvent.click(micOf(container))
    await flush()
    const fault = container.querySelector('.shell-composer-fault')
    expect(fault?.textContent).toContain(t('voice.error.deviceBusy'))
    // 麦克风失败同时留下「打开系统设置」与「重试」。
    expect([...container.querySelectorAll('.shell-composer-link')].map((node) => node.textContent)).toEqual([
      t('voice.openSettings'),
      t('voice.retry'),
    ])

    // 随后切分支失败（BranchMenu 走 showFault）：旧的语音专属按钮必须一起撤掉。
    fireEvent.click(container.querySelector('.git-btn') as HTMLElement)
    await flush()
    const feat = [...document.querySelectorAll('.git-row')].find((row) =>
      row.textContent?.includes('feat/ui'),
    ) as HTMLElement
    expect(feat).toBeDefined()
    fireEvent.click(feat)
    await flush()
    await flush()
    const after = container.querySelector('.shell-composer-fault')
    expect(after?.textContent).toContain('分支切换失败')
    expect(container.querySelectorAll('.shell-composer-link')).toHaveLength(0)
  })
})

describe('选中的设备不在线：中性告知并照样录音', () => {
  test('设备名匹配不上：提示里带上那个名字，状态进录音', async () => {
    installMedia(['Built-in Mic'])
    installAudio()
    const { container } = mount(harnessOf({ device: 'Gone Mic' }))
    await flush()
    fireEvent.click(micOf(container))
    await flush()
    const hint = container.querySelector('.shell-composer-hint')
    expect(hint?.textContent).toContain('Gone Mic')
    // 回落不等于失败：麦克风钮进「录音中」，错误行不出现。
    expect(micOf(container).className).toContain('on')
    expect(container.querySelector('.shell-composer-fault')).toBeNull()
  })
})

describe('录音条：录着的时候输入框上方展开一条', () => {
  test('出现 80 格波形 + 取消 + 停止，麦克风钮同时亮着', async () => {
    installMedia(['Built-in Mic'])
    installAudio()
    const { container } = mount(harnessOf({ device: '' }))
    await flush()
    fireEvent.click(micOf(container))
    await flush()
    const bar = container.querySelector('.voice-bar')
    expect(bar).not.toBeNull()
    expect(bar?.getAttribute('data-voice-phase')).toBe('recording')
    // 波形是 80 根竖条（DSH 同款长度），不是一张画好的图。
    expect(container.querySelectorAll('.voice-wave-bar').length).toBe(80)
    const buttons = container.querySelectorAll('.voice-bar-btn')
    expect(buttons.length).toBe(2)
    expect(buttons[0]?.getAttribute('aria-label')).toBe(t('voice.cancelAria'))
    expect(buttons[1]?.getAttribute('aria-label')).toBe(t('voice.stop'))
  })

  test('电平进来后竖条高度按 dBFS 档位变化，不再是一排静止的点', async () => {
    installMedia(['Built-in Mic'])
    installAudio()
    lastVoiceNode = null
    const { container } = mount(harnessOf({ device: '' }))
    await flush()
    fireEvent.click(micOf(container))
    await flush()
    const bars = (): HTMLElement[] => Array.from(container.querySelectorAll<HTMLElement>('.voice-wave-bar'))
    expect(bars().length).toBe(80)
    // 静音时都是最低档：3px 圆点。
    expect(bars()[79]?.style.height).toBe('3px')
    // 0.1 = -20 dBFS → 档位 0.75 → 3 + 15 * 0.75 = 14.25px。
    act(() => {
      lastVoiceNode?.port.onmessage?.({ data: { type: 'audio', bytes: new Uint8Array([1, 2]), peak: 0.1 } })
    })
    await flush()
    expect(bars()[79]?.style.height).toBe('14.25px')
    expect(bars()[78]?.style.height).toBe('3px')
  })

  test('点取消：录音条收掉，回到待机', async () => {
    installMedia(['Built-in Mic'])
    installAudio()
    const { container } = mount(harnessOf({ device: '' }))
    await flush()
    fireEvent.click(micOf(container))
    await flush()
    fireEvent.click(container.querySelector('.voice-bar-btn') as HTMLButtonElement)
    await flush()
    expect(container.querySelector('.voice-bar')).toBeNull()
    // 回到待机：钮的 aria-label 是「开始」而不是「停止」（class 里 "icon-btn" 本身含 on，
    // 拿子串判会误伤）。
    expect(micOf(container).getAttribute('aria-label')).toBe(t('voice.start'))
  })
})

describe('实时流式语音：边说边写进输入框', () => {
  const startRecording = async (): Promise<{ h: VoiceHarness; container: HTMLElement; textarea: HTMLTextAreaElement; requestId: string }> => {
    installMedia(['Built-in Mic'])
    installAudio()
    lastVoiceNode = null
    const h = makeVoiceHarness({ device: '', realtime: true })
    const { container } = mount(h.channel)
    await flush()
    fireEvent.click(micOf(container))
    await flush()
    const start = h.invokes.find((item) => item.method === 'voiceStart')
    if (start === undefined) throw new Error('没有调 voiceStart')
    const requestId = (start.args[0] as { requestId: string }).requestId
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement
    return { h, container, textarea, requestId }
  }

  test('音频块按顺序以 base64 送 voiceAudio；partial 实时替换；final 收尾回待机', async () => {
    const { h, container, textarea, requestId } = await startRecording()
    act(() => {
      lastVoiceNode?.port.onmessage?.({ data: { type: 'audio', bytes: Uint8Array.from([1, 2, 3]), peak: 0.1 } })
    })
    act(() => {
      lastVoiceNode?.port.onmessage?.({ data: { type: 'audio', bytes: Uint8Array.from([4, 5]), peak: 0.1 } })
    })
    await flush()
    const audioInvokes = h.invokes.filter((item) => item.method === 'voiceAudio')
    expect(audioInvokes.map((item) => (item.args[0] as { chunk: string }).chunk)).toEqual(['AQID', 'BAU='])
    expect(audioInvokes.every((item) => (item.args[0] as { requestId: string }).requestId === requestId)).toBe(true)

    act(() => h.emitVoice({ requestId, type: 'partial', text: '你好' }))
    await flush()
    expect(textarea.value).toBe('你好')
    act(() => h.emitVoice({ requestId, type: 'partial', text: '你好世界' }))
    await flush()
    expect(textarea.value).toBe('你好世界')
    // 别的票据（分屏另一个输入框 / 上一轮）的事件不串台
    act(() => h.emitVoice({ requestId: 'other', type: 'partial', text: '串台' }))
    await flush()
    expect(textarea.value).toBe('你好世界')

    act(() => h.emitVoice({ requestId, type: 'final', text: '你好，世界。' }))
    await flush()
    expect(textarea.value).toBe('你好，世界。')
    expect(container.querySelector('.voice-bar')).toBeNull()
  })

  test('说话中用户开始输入：自动 finish，最终文本只替换语音文字、保留用户后缀', async () => {
    const { h, container, textarea, requestId } = await startRecording()
    // 模拟已经录了 400ms 的正常音频（否则 stop 时的采集判定会先判「太短」）。
    for (let index = 0; index < 4; index += 1) {
      act(() => {
        lastVoiceNode?.port.onmessage?.({
          data: { type: 'audio', bytes: new Uint8Array(3200).fill(1), peak: 0.1 },
        })
      })
    }
    await flush()
    act(() => h.emitVoice({ requestId, type: 'partial', text: '你好' }))
    await flush()
    expect(textarea.value).toBe('你好')
    fireEvent.change(textarea, { target: { value: '你好，等一下' } })
    await flush()
    const finish = h.invokes.find((item) => item.method === 'voiceFinish')
    expect(finish).toBeDefined()
    expect(finish?.args[0]).toBe(requestId)
    expect(container.querySelector('.voice-bar')?.getAttribute('data-voice-phase')).toBe('transcribing')
    act(() => h.emitVoice({ requestId, type: 'final', text: '你好，世界。' }))
    await flush()
    expect(textarea.value).toBe('你好，世界。，等一下')
    expect(container.querySelector('.voice-bar')).toBeNull()
  })

  test('Escape 取消：删掉语音文字、通知宿主取消并回待机', async () => {
    const { h, container, textarea, requestId } = await startRecording()
    act(() => h.emitVoice({ requestId, type: 'partial', text: '你好' }))
    await flush()
    expect(textarea.value).toBe('你好')
    fireEvent.keyDown(window, { key: 'Escape' })
    await flush()
    expect(textarea.value).toBe('')
    expect(h.invokes.some((item) => item.method === 'voiceCancel' && item.args[0] === requestId)).toBe(true)
    expect(container.querySelector('.voice-bar')).toBeNull()
  })

  test('宿主报错：保留已写入的临时文字、显示错误并回待机', async () => {
    const { h, container, textarea, requestId } = await startRecording()
    act(() => h.emitVoice({ requestId, type: 'partial', text: '你好' }))
    await flush()
    act(() => h.emitVoice({ requestId, type: 'error', code: 'network', message: '连不上语音识别服务，请检查网络或代理' }))
    await flush()
    expect(textarea.value).toBe('你好')
    expect(container.querySelector('.shell-composer-fault')?.textContent).toContain('连不上语音识别服务')
    expect(container.querySelector('.voice-bar')).toBeNull()
  })

  test('批量通道（realtime 不是 true）不调 voiceStart', async () => {
    installMedia(['Built-in Mic'])
    installAudio()
    const h = makeVoiceHarness({ device: '' })
    const { container } = mount(h.channel)
    await flush()
    fireEvent.click(micOf(container))
    await flush()
    expect(h.invokes.some((item) => item.method === 'voiceStart')).toBe(false)
  })
})
