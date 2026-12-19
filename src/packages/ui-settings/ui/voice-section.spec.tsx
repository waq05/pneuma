/**
 * 设置面板认得「语音输入」的麦克风那一行。
 *
 * 这里只钉一条接线：分区 id 是 `voice`、字段 key 是 `device` 时，面板把这一行交给
 * `VoiceDeviceRow`（壳自己枚举设备），**而不是**画成宿主给的那个只有一个选项的普通下拉。
 * 组件本身的行为在 `voice-device.spec.tsx`。
 *
 * @module dsc-ui-settings/ui/voice-section.spec
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import type { ReactNode } from 'react'
import { RuntimeProvider, type HostChannel } from '@dsc/ui-runtime'
import type { SettingsField, SettingsSectionView, UiPluginApi } from '@dsc/ui'
import { createT } from '@dsc/ui'
import plugin from './ui.js'
import zh from '../locale/ui.zh.json'
import en from '../locale/ui.en.json'

const t = createT({ zh, en })

/** SettingsPanel 不直接导出：照生产壳装载插件那条路，收下 `shell.header` 的登记。 */
function panelComponent(): () => ReactNode {
  const registered: Array<{ slot: string; component: unknown }> = []
  const fakeUi = {
    slots: {
      register: (slot: string, _options: unknown, component: unknown): void => {
        registered.push({ slot, component })
      },
      declare: (): void => undefined,
      registerFactory: (): void => undefined,
    },
    provide: (): void => undefined,
    consume: (): undefined => undefined,
  } as unknown as UiPluginApi
  plugin.apply(fakeUi)
  const found = registered.find((item) => item.slot === 'shell.header')
  if (found === undefined) throw new Error('settings 插件没有把面板登记进 shell.header')
  return found.component as () => ReactNode
}

const SettingsPanel = panelComponent()

/** 语音分区的字段声明（照宿主 `voice/settings.ts` 给的那四行，选项只给「系统默认」）。 */
const VOICE_FIELDS: SettingsField[] = [
  { type: 'select', key: 'device', label: '麦克风', options: [{ value: '', label: '系统默认' }] },
  { type: 'text', key: 'model', label: '转写模型' },
  { type: 'select', key: 'language', label: '识别语言', options: [{ value: 'auto', label: '跟随界面语言' }] },
  { type: 'number', key: 'maxSeconds', label: '单次录音上限（秒）', min: 5, max: 600 },
]

function sectionOf(
  id: string,
  title: string,
  fields: SettingsField[],
  patch: Partial<SettingsSectionView> = {},
): SettingsSectionView {
  return { id, title, order: 15, builtin: true, custom: false, fields, ...patch }
}

function makeChannel(sections: SettingsSectionView[], values: Record<string, unknown>): HostChannel {
  return {
    getSnapshot: () => null,
    getHello: () => null,
    getStatus: () => 'open',
    getHostError: () => null,
    getPluginsFrame: () => null,
    onPlugins: () => () => undefined,
    onAsk: () => () => undefined,
    subscribe: () => () => undefined,
    invoke: (<T,>(method: string): Promise<T> => {
      if (method === 'getSettingsSections') return Promise.resolve(sections as unknown as T)
      if (method === 'getSectionValues') return Promise.resolve(values as unknown as T)
      if (method === 'localAsrStatus') {
        return Promise.resolve({
          pluginRunning: true,
          phase: 'unprepared',
          ready: false,
          preparing: false,
          modelDir: 'C:\\Users\\demo\\.dsc\\models\\sensevoice-onnx',
          vadPath: 'C:\\Users\\demo\\.dsc\\models\\silero\\silero_vad.onnx',
          languages: ['auto', 'zh', 'en'],
          downloadSources: ['https://hf-mirror.com', 'https://huggingface.co'],
        } as unknown as T)
      }
      if (method === 'getUiPrefs') return Promise.resolve({ themeMode: 'claude', fontSize: 1, density: 'standard' } as unknown as T)
      return Promise.resolve({ ok: true } as T)
    }) as HostChannel['invoke'],
    reconnect: () => undefined,
    close: () => undefined,
  }
}

async function openPanel(channel: HostChannel): Promise<ReturnType<typeof render>> {
  const rendered = render(
    <RuntimeProvider channel={channel}>
      <SettingsPanel />
    </RuntimeProvider>,
  )
  await act(async () => {
    window.dispatchEvent(new CustomEvent('shell.settings.open'))
    for (let round = 0; round < 4; round += 1) await Promise.resolve()
  })
  return rendered
}

/** 假麦克风：两台已授权的设备。 */
function installMedia(): void {
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {
      enumerateDevices: async () => [
        { kind: 'audioinput', label: 'Built-in Mic', deviceId: 'id:1' },
        { kind: 'audioinput', label: 'USB Mic', deviceId: 'id:2' },
      ],
      getUserMedia: async () => ({ getTracks: () => [{ stop: (): void => undefined }] }),
      addEventListener: (): void => undefined,
      removeEventListener: (): void => undefined,
    },
  })
}

beforeEach(() => {
  ;(Element.prototype as unknown as { scrollIntoView: () => void }).scrollIntoView = () => undefined
})

afterEach(() => {
  cleanup()
  Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
  vi.unstubAllGlobals()
})

describe('设置面板里的语音输入分区', () => {
  test('麦克风那一行走设备行（枚举出真设备 + 试一下），不是宿主那个单选项下拉', async () => {
    installMedia()
    const { container } = await openPanel(
      makeChannel([sectionOf('voice', '语音输入', VOICE_FIELDS)], {
        device: '',
        model: 'whisper-1',
        language: 'auto',
        maxSeconds: 120,
      }),
    )
    // 「试一下」只有 VoiceDeviceRow 会画。
    expect(container.textContent).toContain(t('voice.test'))
    // 宿主的选项之外，页面枚举出来的设备名也在（浮层是 portal，读 body）。
    const trigger = container.querySelector('.setting-select') as HTMLElement
    expect(trigger.textContent).toContain(t('voice.device.auto'))
    await act(async () => {
      trigger.click()
      for (let round = 0; round < 4; round += 1) await Promise.resolve()
    })
    expect(document.body.textContent).toContain('USB Mic')
  })

  test('别的分区里叫 device 的字段仍走普通下拉，不被这条特例吃掉', async () => {
    installMedia()
    const { container } = await openPanel(
      makeChannel(
        [sectionOf('other', '别的', [{ type: 'select', key: 'device', label: '某个设备', options: [{ value: 'a', label: 'A' }] }])],
        { device: 'a' },
      ),
    )
    expect(container.textContent).not.toContain(t('voice.test'))
  })

  test('本地语音识别并进语音输入页：不单占导航，模型面板出现在语音页末尾', async () => {
    installMedia()
    const { container } = await openPanel(
      makeChannel(
        [
          sectionOf('voice', '语音输入', VOICE_FIELDS),
          sectionOf('local-asr', '本地语音识别', [], { order: 16, custom: true, parent: 'voice' }),
        ],
        { device: '', model: 'whisper-1', language: 'auto', maxSeconds: 120 },
      ),
    )
    await act(async () => {
      for (let round = 0; round < 6; round += 1) await Promise.resolve()
    })
    const names = [...container.querySelectorAll('.settings-nav-item .label')].map((node) => node.textContent ?? '')
    expect(names).toContain('语音输入')
    expect(names).not.toContain('本地语音识别')
    const embedded = container.querySelector('.settings-embedded[data-section="local-asr"]')
    expect(embedded).not.toBeNull()
    expect(embedded?.querySelector('.settings-group-title')?.textContent).toBe('本地语音识别')
    expect(embedded?.textContent).toContain(t('localAsr.state.unprepared'))
    expect(embedded?.textContent).toContain(t('localAsr.download'))
  })
})
