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
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import type { ReactNode } from 'react'
import { RuntimeProvider, type HostChannel } from '@dsc/ui-runtime'
import type { LocalAsrStatusView, SettingsField, SettingsSectionView, UiPluginApi } from '@dsc/ui'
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

/** 火山凭据声明（宿主 `voice/settings.ts` 给的那三行 secret 字段）。 */
const SECRET_FIELDS: SettingsField[] = [
  { type: 'secret', key: 'appId', label: '火山 App ID', help: '旧版控制台 X-Api-App-Key' },
  { type: 'secret', key: 'accessToken', label: '火山 Access Token', help: '与 App ID 成对填写' },
  { type: 'secret', key: 'apiKey', label: '火山 API Key', help: '新版控制台单个 Key' },
]

/** 有状态的假通道：记录调用、保存后更新 Configured 布尔（供密钥字段交互测试用）。 */
function makeSecretChannel(
  initial: Record<string, unknown>,
  calls: Array<{ method: string; args: unknown[] }>,
  sections: SettingsSectionView[] = [sectionOf('voice', '语音输入', SECRET_FIELDS)],
): HostChannel {
  const store: Record<string, unknown> = { ...initial }
  return {
    getSnapshot: () => null,
    getHello: () => null,
    getStatus: () => 'open',
    getHostError: () => null,
    getPluginsFrame: () => null,
    onPlugins: () => () => undefined,
    onAsk: () => () => undefined,
    subscribe: () => () => undefined,
    invoke: (<T,>(method: string, args: unknown[] = []): Promise<T> => {
      calls.push({ method, args })
      if (method === 'getSettingsSections') return Promise.resolve(sections as unknown as T)
      if (method === 'getSectionValues') return Promise.resolve({ ...store } as unknown as T)
      if (method === 'setSettingValue') {
        const key = String(args[1] ?? '')
        const value = args[2]
        if (key === 'appId' || key === 'accessToken' || key === 'apiKey') {
          store[`${key}Configured`] = typeof value === 'string' && value.trim() !== ''
        }
        return Promise.resolve({ ok: true } as unknown as T)
      }
      if (method === 'getUiPrefs') return Promise.resolve({ themeMode: 'claude', fontSize: 1, density: 'standard' } as unknown as T)
      return Promise.resolve({ ok: true } as unknown as T)
    }) as HostChannel['invoke'],
    reconnect: () => undefined,
    close: () => undefined,
  }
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

  test('密钥字段渲染成密码框：不回显旧值、显示已配置状态、留空不保存、输入后保存、可显式清除', async () => {
    const calls: Array<{ method: string; args: unknown[] }> = []
    const channel = makeSecretChannel(
      {
        channel: 'volcengine',
        appIdConfigured: true,
        accessTokenConfigured: false,
        apiKeyConfigured: false,
        // 模拟旧宿主误把原文放进 values：界面也不能把旧密钥显示出来。
        appId: 'OLD-APP-ID-LEAK',
        accessToken: 'OLD-TOKEN-LEAK',
      },
      calls,
    )
    const { container } = await openPanel(channel)
    const appInput = container.querySelector('input[aria-label="火山 App ID"]') as HTMLInputElement | null
    expect(appInput).not.toBeNull()
    expect(appInput?.type).toBe('password')
    expect(appInput?.value).toBe('')
    expect(container.textContent).not.toContain('OLD-APP-ID-LEAK')
    expect(container.textContent).not.toContain('OLD-TOKEN-LEAK')
    expect(container.textContent).toContain(t('settings.models.key.configured'))
    expect(container.textContent).toContain(t('settings.models.key.notConfigured'))

    // 留空失焦：不提交，不覆盖已有密钥。
    await act(async () => {
      fireEvent.blur(appInput!)
      for (let round = 0; round < 3; round += 1) await Promise.resolve()
    })
    expect(calls.some((call) => call.method === 'setSettingValue')).toBe(false)

    // 空白也只算没填：不提交。
    const tokenInput = container.querySelector('input[aria-label="火山 Access Token"]') as HTMLInputElement
    await act(async () => {
      fireEvent.change(tokenInput, { target: { value: '   ' } })
      fireEvent.blur(tokenInput)
      for (let round = 0; round < 3; round += 1) await Promise.resolve()
    })
    expect(calls.some((call) => call.method === 'setSettingValue')).toBe(false)

    // 输入非空并失焦：提交新值（去首尾空白），输入框立刻清空。
    await act(async () => {
      fireEvent.change(tokenInput, { target: { value: '  new-token  ' } })
      fireEvent.blur(tokenInput)
      for (let round = 0; round < 4; round += 1) await Promise.resolve()
    })
    const saves = calls.filter((call) => call.method === 'setSettingValue').map((call) => call.args)
    expect(saves).toEqual([['voice', 'accessToken', 'new-token']])
    expect(tokenInput.value).toBe('')

    // 已配置字段旁有清除按钮：显式提交空串，不靠「留空失焦」误清。
    const appRow = container.querySelector('[data-search-id="voice:appId"]') as HTMLElement | null
    const clearButton = [...(appRow?.querySelectorAll('button') ?? [])].find(
      (button) => button.textContent === t('settings.models.key.clear'),
    ) as HTMLButtonElement | undefined
    expect(clearButton).toBeTruthy()
    await act(async () => {
      fireEvent.click(clearButton!)
      for (let round = 0; round < 4; round += 1) await Promise.resolve()
    })
    const savesAfter = calls.filter((call) => call.method === 'setSettingValue').map((call) => call.args)
    expect(savesAfter).toContainEqual(['voice', 'appId', ''])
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

  test('本地识别状态变成就绪后通知父页重取分区：上方信息行从「模型未就绪」变成「模型已就绪」', async () => {
    installMedia()
    let localReady = false
    let asrStatus: LocalAsrStatusView = {
      pluginRunning: true,
      phase: 'unprepared',
      ready: false,
      preparing: false,
      modelDir: 'C:\\Users\\demo\\.dsc\\models\\sensevoice-onnx',
      vadPath: 'C:\\Users\\demo\\.dsc\\models\\silero\\silero_vad.onnx',
      languages: ['auto', 'zh', 'en'],
      downloadSources: ['https://hf-mirror.com'],
    }
    let sectionReads = 0
    const channel: HostChannel = {
      getSnapshot: () => null,
      getHello: () => null,
      getStatus: () => 'open',
      getHostError: () => null,
      getPluginsFrame: () => null,
      onPlugins: () => () => undefined,
      onAsk: () => () => undefined,
      subscribe: () => () => undefined,
      invoke: (<T,>(method: string): Promise<T> => {
        if (method === 'getSettingsSections') {
          sectionReads += 1
          return Promise.resolve([
            sectionOf(
              'voice',
              '语音输入',
              [
                { type: 'select', key: 'channel', label: '识别通道', options: [{ value: 'local', label: '本地' }] },
                {
                  type: 'info',
                  label: '本地模型',
                  text: localReady ? '模型已就绪' : '模型未就绪',
                  alert: !localReady,
                },
              ],
              { order: 15 },
            ),
            sectionOf('local-asr', '本地语音识别', [], { order: 16, custom: true, parent: 'voice' }),
          ] as unknown as T)
        }
        if (method === 'getSectionValues') {
          return Promise.resolve({ channel: 'local' } as unknown as T)
        }
        if (method === 'localAsrStatus') return Promise.resolve({ ...asrStatus } as unknown as T)
        if (method === 'getUiPrefs') {
          return Promise.resolve({ themeMode: 'claude', fontSize: 1, density: 'standard' } as unknown as T)
        }
        return Promise.resolve({ ok: true } as unknown as T)
      }) as HostChannel['invoke'],
      reconnect: () => undefined,
      close: () => undefined,
    }
    const { container } = await openPanel(channel)
    await act(async () => {
      for (let round = 0; round < 8; round += 1) await Promise.resolve()
    })
    expect(container.textContent).toContain('模型未就绪')

    // 宿主侧下载 / 校验完成：面板刷新取到 ready 状态，通知父页重取分区。
    localReady = true
    asrStatus = { ...asrStatus, phase: 'ready', ready: true, preparing: false }
    const refresh = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === t('localAsr.refresh'),
    ) as HTMLButtonElement | undefined
    expect(refresh).toBeDefined()
    const before = sectionReads
    await act(async () => {
      refresh!.click()
      for (let round = 0; round < 8; round += 1) await Promise.resolve()
    })
    expect(sectionReads).toBeGreaterThan(before)
    expect(container.textContent).toContain('模型已就绪')
    expect(container.textContent).not.toContain('模型未就绪')
  })
})
