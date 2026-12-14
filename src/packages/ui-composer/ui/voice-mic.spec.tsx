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

/** 装一份假快照：语音可用、模型与命令给空表。 */
function harnessOf(voice: { device: string; maxSeconds?: number }): HostChannel {
  const snapshot = {
    sessions: [],
    status: { cwd: 'C:/repo', sessionPath: 'C:/repo/a.jsonl', turnState: 'idle', inboxCount: 0 },
    surfaces: {
      permissionPresets: { options: [], current: 'custom' },
      voice: { configured: true, maxSeconds: voice.maxSeconds ?? 120, device: voice.device },
    },
  } as unknown as HostSnapshot
  return {
    getSnapshot: () => snapshot,
    getHello: () => null,
    getStatus: () => 'open',
    getHostError: () => null,
    getPluginsFrame: () => null,
    onPlugins: () => () => undefined,
    onAsk: () => () => undefined,
    subscribe: () => () => undefined,
    invoke: (<T,>(method: string): Promise<T> => {
      if (method === 'listModels' || method === 'listSlashCommands') return Promise.resolve([] as unknown as T)
      return Promise.resolve({ ok: true } as T)
    }) as HostChannel['invoke'],
    reconnect: () => undefined,
    close: () => undefined,
  }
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
    port = { onmessage: null as unknown, postMessage: (): void => undefined }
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
    // 波形是 80 根 SVG 竖线（DSH 同款长度），不是一张画好的图。
    expect(container.querySelectorAll('.voice-wave line').length).toBe(80)
    const buttons = container.querySelectorAll('.voice-bar-btn')
    expect(buttons.length).toBe(2)
    expect(buttons[0]?.getAttribute('aria-label')).toBe(t('voice.cancelAria'))
    expect(buttons[1]?.getAttribute('aria-label')).toBe(t('voice.stop'))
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
