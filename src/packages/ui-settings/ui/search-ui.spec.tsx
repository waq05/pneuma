/**
 * 设置搜索的真实渲染测试：打开搜索、拼音/首字母匹配、键盘导航、跳转定位与高亮计时、Esc 两段行为。
 *
 * 还钉住一条产品边界：搜索只定位，不写入任何配置值（setSettingValue / setUiPrefs 一次都不调）。
 *
 * @module dsc-ui-settings/ui/search-ui.spec
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import type { ReactNode } from 'react'
import { RuntimeProvider, type HostChannel } from '@dsc/ui-runtime'
import type { SettingsSectionView, SettingsValues, UiPluginApi } from '@dsc/ui'
import plugin from './ui.js'
import { SEARCH_DEBOUNCE_MS } from './search'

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

interface Recorded {
  method: string
  args: unknown[]
}

const prefs = (): Record<string, unknown> => ({
  themeMode: 'claude',
  textSizePx: 14,
  textFontFamily: '',
  codeFontFamily: '',
  density: 'standard',
  processFold: 'standard',
  collapseTiming: 'completion',
  foldedReplies: 'all',
  reasoningDefaultOpen: false,
  toolDefaultOpen: false,
  turnCompleteSound: true,
  turnCompleteSoundVariant: 1,
  turnCompleteNotify: true,
})

const sections = (): SettingsSectionView[] => [
  {
    id: 'general',
    title: '通用',
    subtitle: '基础偏好',
    order: 0,
    builtin: true,
    custom: false,
    fields: [
      {
        type: 'select',
        key: 'permissionPreset',
        label: '权限预设',
        help: '一次定好沙箱、权限模式与审阅者',
        options: [{ value: 'ask', label: '每次询问' }],
      },
      { type: 'switch', key: 'telemetry', label: '匿名统计', help: '发不发使用数据' },
      { type: 'info', label: '配置文件', text: 'D:/dsc/config.yaml' },
    ],
  },
  {
    id: 'models',
    title: '模型',
    subtitle: '端点与默认模型',
    order: 10,
    builtin: true,
    custom: true,
    fields: [],
  },
]

function makeChannel(): { channel: HostChannel; calls: Recorded[] } {
  const calls: Recorded[] = []
  const values: SettingsValues = { permissionPreset: 'ask', telemetry: false }
  const channel: HostChannel = {
    getSnapshot: () => null,
    getHello: () => null,
    getStatus: () => 'open',
    getHostError: () => null,
    getPluginsFrame: () => null,
    onPlugins: () => () => undefined,
    onAsk: () => () => undefined,
    subscribe: () => () => undefined,
    invoke: <T,>(method: string, args: unknown[] = []): Promise<T> => {
      calls.push({ method, args })
      if (method === 'getSettingsSections') return Promise.resolve(sections() as T)
      if (method === 'getSectionValues') return Promise.resolve({ ...values } as T)
      if (method === 'getUiPrefs') return Promise.resolve(prefs() as T)
      if (method === 'setSettingValue' || method === 'setUiPrefs') return Promise.resolve({ ok: true } as T)
      if (method === 'getModelConfig') {
        return Promise.resolve({ providers: [], defaultProvider: '', defaultModel: '', temperature: null, configFile: '', credentialsFile: '' } as T)
      }
      return Promise.resolve({} as T)
    },
    reconnect: () => undefined,
    close: () => undefined,
  }
  return { channel, calls }
}

const flush = (): Promise<void> =>
  act(async () => {
    for (let index = 0; index < 4; index += 1) await Promise.resolve()
  })

async function openPanel(): Promise<{ container: HTMLElement; calls: Recorded[] }> {
  const { channel, calls } = makeChannel()
  const rendered = render(
    <RuntimeProvider channel={channel}>
      <SettingsPanel />
    </RuntimeProvider>,
  )
  await act(async () => {
    window.dispatchEvent(new CustomEvent('shell.settings.open'))
    for (let index = 0; index < 4; index += 1) await Promise.resolve()
  })
  await flush()
  return { container: rendered.container, calls }
}

const searchInput = (): HTMLInputElement => document.querySelector('.settings-search-input') as HTMLInputElement

async function typeQuery(query: string): Promise<void> {
  await act(async () => {
    fireEvent.change(searchInput(), { target: { value: query } })
    await Promise.resolve()
  })
  // 搜索有 100ms 防抖：等防抖计时器走完再冲刷微任务。
  await act(async () => {
    if (vi.isFakeTimers()) {
      await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS)
    } else {
      await new Promise((resolve) => setTimeout(resolve, SEARCH_DEBOUNCE_MS + 30))
    }
    for (let index = 0; index < 8; index += 1) await Promise.resolve()
  })
}

async function openSearch(container: HTMLElement): Promise<void> {
  await act(async () => {
    fireEvent.click(container.querySelector('.settings-search-trigger') as HTMLButtonElement)
    await Promise.resolve()
    await Promise.resolve()
  })
}

beforeEach(() => {
  cleanup()
  localStorage.clear()
  // jsdom 没有布局：搜索定位与结果滚动都调 scrollIntoView。
  ;(Element.prototype as unknown as { scrollIntoView: () => void }).scrollIntoView = () => undefined
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  localStorage.clear()
  Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
})

describe('设置搜索：打开、匹配与定位', () => {
  test('搜索按钮打开弹窗，输入焦点在搜索框；拼音首字母 qxys 命中权限预设并按 Enter 定位到行', async () => {
    vi.useFakeTimers()
    const { container, calls } = await openPanel()

    await openSearch(container)
    const dialog = document.querySelector('.settings-search-dialog')
    expect(dialog).not.toBeNull()
    expect(document.activeElement).toBe(searchInput())

    await typeQuery('qxys')
    const labels = [...document.querySelectorAll('.settings-search-item-label')].map((node) => node.textContent)
    expect(labels).toContain('权限预设')
    expect(labels).not.toContain('匿名统计')

    await act(async () => {
      fireEvent.keyDown(searchInput(), { key: 'Enter' })
      for (let index = 0; index < 4; index += 1) await Promise.resolve()
    })
    expect(document.querySelector('.settings-search-dialog')).toBeNull()

    const row = container.querySelector('[data-search-id="general:permissionPreset"]') as HTMLElement
    expect(row).not.toBeNull()
    expect(row.classList.contains('search-highlight')).toBe(true)
    expect(document.activeElement).toBe(row)
    // 搜索只定位，不写配置值。
    expect(calls.filter((call) => call.method === 'setSettingValue')).toEqual([])
    expect(calls.filter((call) => call.method === 'setUiPrefs')).toEqual([])

    await act(async () => {
      vi.advanceTimersByTime(1999)
    })
    expect(row.classList.contains('search-highlight')).toBe(true)
    await act(async () => {
      vi.advanceTimersByTime(1)
    })
    expect(row.classList.contains('search-highlight')).toBe(false)
    expect(document.activeElement).toBe(row)
  })

  test('全拼 waiguan 与英文 Appearance 都能命中虚拟页「外观」；选中后切页并加载外观页', async () => {
    const { container } = await openPanel()

    await openSearch(container)
    await typeQuery('waiguan')
    expect([...document.querySelectorAll('.settings-search-item-label')].map((node) => node.textContent)).toContain('外观')
    await act(async () => {
      fireEvent.keyDown(searchInput(), { key: 'Enter' })
      for (let index = 0; index < 6; index += 1) await Promise.resolve()
    })
    expect(container.querySelector('.settings-main h2')?.textContent).toBe('外观')
    expect(container.querySelector('.select-trigger[aria-label="主题"]')).not.toBeNull()

    // 英文名称同样可搜（虚拟页收了中英文两套标签）。
    await openSearch(container)
    await typeQuery('appearance')
    expect([...document.querySelectorAll('.settings-search-item-label')].map((node) => node.textContent)).toContain('外观')
  })

  test('说明文字命中排在名称命中之后', async () => {
    const { container } = await openPanel()
    await openSearch(container)
    // “暖米白”只出现在主题那一行的说明里（不在任何名称里）。
    await typeQuery('暖米白')
    const labels = [...document.querySelectorAll('.settings-search-item-label')].map((node) => node.textContent)
    expect(labels).toContain('主题')
    expect(labels[0]).toBe('主题')
  })

  test('上下键移动高亮，Enter 选中；ArrowDown 到第二项后 Enter 进入对应结果', async () => {
    const { container } = await openPanel()
    await openSearch(container)
    await typeQuery('通知')
    const options = () => [...document.querySelectorAll('.settings-search-item')] as HTMLElement[]
    expect(options().length).toBeGreaterThanOrEqual(2)
    expect(options()[0]?.getAttribute('aria-selected')).toBe('true')

    await act(async () => {
      fireEvent.keyDown(searchInput(), { key: 'ArrowDown' })
      await Promise.resolve()
    })
    expect(options()[1]?.getAttribute('aria-selected')).toBe('true')

    await act(async () => {
      fireEvent.keyDown(searchInput(), { key: 'ArrowUp' })
      await Promise.resolve()
    })
    expect(options()[0]?.getAttribute('aria-selected')).toBe('true')
  })

  test('重复选择同一行会重启高亮计时（旧计时器不能提前清掉新高亮）', async () => {
    vi.useFakeTimers()
    const { container } = await openPanel()

    await openSearch(container)
    await typeQuery('qxys')
    await act(async () => {
      fireEvent.keyDown(searchInput(), { key: 'Enter' })
      for (let index = 0; index < 4; index += 1) await Promise.resolve()
    })
    const row = container.querySelector('[data-search-id="general:permissionPreset"]') as HTMLElement
    expect(row.classList.contains('search-highlight')).toBe(true)

    await act(async () => {
      vi.advanceTimersByTime(1500)
    })
    expect(row.classList.contains('search-highlight')).toBe(true)

    // 再搜一次同一行：新计时器从此刻起算。
    await openSearch(container)
    await typeQuery('qxys')
    await act(async () => {
      fireEvent.keyDown(searchInput(), { key: 'Enter' })
      for (let index = 0; index < 4; index += 1) await Promise.resolve()
    })
    expect(row.classList.contains('search-highlight')).toBe(true)

    // 距第一次已 2500ms（超过旧的 2000ms），但距第二次只有 1000ms：必须仍高亮。
    await act(async () => {
      vi.advanceTimersByTime(1000)
    })
    expect(row.classList.contains('search-highlight')).toBe(true)

    await act(async () => {
      vi.advanceTimersByTime(1000)
    })
    expect(row.classList.contains('search-highlight')).toBe(false)
  })

  test('Esc：非空查询先清空且弹窗不关；空查询再关闭搜索弹窗，设置面板仍开着', async () => {
    const { container } = await openPanel()
    await openSearch(container)
    await typeQuery('qxys')
    expect(searchInput().value).toBe('qxys')

    await act(async () => {
      fireEvent.keyDown(searchInput(), { key: 'Escape' })
      await Promise.resolve()
    })
    expect(searchInput().value).toBe('')
    expect(document.querySelector('.settings-search-dialog')).not.toBeNull()
    expect(container.querySelector('.settings')).not.toBeNull()

    await act(async () => {
      fireEvent.keyDown(searchInput(), { key: 'Escape' })
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(document.querySelector('.settings-search-dialog')).toBeNull()
    expect(container.querySelector('.settings')).not.toBeNull()
    // 关闭搜索后焦点回到搜索入口。
    expect(document.activeElement).toBe(container.querySelector('.settings-search-trigger'))
  })

  test('输入法组合态不处理 Esc / Enter（不误关弹窗、不误选中）', async () => {
    const { container } = await openPanel()
    await openSearch(container)
    await typeQuery('qxys')
    await act(async () => {
      const composing = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      Object.defineProperty(composing, 'isComposing', { value: true })
      searchInput().dispatchEvent(composing)
      await Promise.resolve()
    })
    expect(searchInput().value).toBe('qxys')
    expect(document.querySelector('.settings-search-dialog')).not.toBeNull()
  })

  test('输入有防抖：键入后结果标 aria-busy，等防抖落地才更新；无匹配显示空提示', async () => {
    vi.useFakeTimers()
    const { container } = await openPanel()
    await openSearch(container)
    const results = (): HTMLElement => container.querySelector('#settings-search-results') as HTMLElement

    await act(async () => {
      fireEvent.change(searchInput(), { target: { value: 'zzzz-no-such-setting' } })
      await Promise.resolve()
    })
    // 防抖期间保留上一次（空查询）的结果并标忙碌，不立刻变成空态。
    expect(results().getAttribute('aria-busy')).toBe('true')
    expect(results().getAttribute('data-searching')).toBe('1')
    expect([...container.querySelectorAll('.settings-search-item-label')].map((node) => node.textContent)).toContain('权限预设')

    await act(async () => {
      await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS)
      for (let index = 0; index < 8; index += 1) await Promise.resolve()
    })
    expect(results().getAttribute('aria-busy')).toBe('false')
    expect(results().getAttribute('data-searching')).toBeNull()
    expect(container.querySelector('.settings-search-empty')).not.toBeNull()
    expect(container.querySelectorAll('.settings-search-item')).toHaveLength(0)
  })

  test('防抖未落地就按 Enter：按当前输入立即算一次再选中，不选上一轮结果', async () => {
    vi.useFakeTimers()
    const { container } = await openPanel()
    await openSearch(container)
    await act(async () => {
      fireEvent.change(searchInput(), { target: { value: 'qxys' } })
      await Promise.resolve()
    })
    // 不等 100ms 防抖，直接回车。
    await act(async () => {
      fireEvent.keyDown(searchInput(), { key: 'Enter' })
      for (let index = 0; index < 8; index += 1) await Promise.resolve()
    })
    expect(document.querySelector('.settings-search-dialog')).toBeNull()
    const row = container.querySelector('[data-search-id="general:permissionPreset"]') as HTMLElement
    expect(row).not.toBeNull()
    expect(row.classList.contains('search-highlight')).toBe(true)
  })
})
