/**
 * 设置 → 语音输入 → 本地语音识别面板：状态渲染、下载 / 取消按钮、进度显示。
 *
 * @module dsc-ui-settings/ui/local-asr.spec
 */
import { afterEach, describe, expect, test, vi } from 'vitest'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { RuntimeProvider, type HostChannel } from '@dsc/ui-runtime'
import { createT, type LocalAsrStatusView } from '@dsc/ui'
import { LocalAsrPanel } from './local-asr'
import zh from '../locale/ui.zh.json'
import en from '../locale/ui.en.json'

const t = createT({ zh, en })

function makeStatus(patch: Partial<LocalAsrStatusView> = {}): LocalAsrStatusView {
  return {
    pluginRunning: true,
    phase: 'unprepared',
    ready: false,
    preparing: false,
    modelDir: '/tmp/models/sensevoice-onnx',
    vadPath: '/tmp/models/silero/silero_vad.onnx',
    languages: ['auto', 'zh', 'en'],
    downloadSources: ['https://hf-mirror.com', 'https://huggingface.co'],
    ...patch,
  }
}

function makeChannel(initial: LocalAsrStatusView): {
  channel: HostChannel
  calls: string[]
  saves: Array<[string, string, unknown]>
  setStatus(next: LocalAsrStatusView): void
} {
  let current = initial
  const calls: string[] = []
  const saves: Array<[string, string, unknown]> = []
  const channel: HostChannel = {
    getSnapshot: () => null,
    getHello: () => null,
    getStatus: () => 'open',
    getHostError: () => null,
    getPluginsFrame: () => null,
    onPlugins: () => () => undefined,
    onAsk: () => () => undefined,
    onLive: () => () => undefined,
    onVoice: () => () => undefined,
    subscribe: () => () => undefined,
    invoke: (<T,>(method: string, args?: unknown[]): Promise<T> => {
      calls.push(method)
      if (method === 'localAsrStatus') return Promise.resolve(current as unknown as T)
      if (method === 'localAsrPrepare') {
        current = makeStatus({
          phase: 'downloading',
          preparing: true,
          step: 'model',
          resource: 'model.int8.onnx',
          completedBytes: 120_000_000,
          totalBytes: 239_233_841,
          percent: 50,
        })
        return Promise.resolve(current as unknown as T)
      }
      if (method === 'localAsrCancel') {
        current = makeStatus({ phase: 'cancelled' })
        return Promise.resolve(current as unknown as T)
      }
      if (method === 'setSettingValue') {
        const sectionId = String(args?.[0] ?? '')
        const key = String(args?.[1] ?? '')
        const value = args?.[2]
        saves.push([sectionId, key, value])
        const textValue = typeof value === 'string' && value.trim() !== '' ? value.trim() : ''
        if (key === 'modelDirectory') {
          current = { ...current, modelDir: textValue === '' ? '/tmp/models/sensevoice-onnx' : textValue }
        } else if (key === 'vadModelPath') {
          current = { ...current, vadPath: textValue === '' ? '/tmp/models/silero/silero_vad.onnx' : textValue }
        }
        return Promise.resolve({ ok: true } as T)
      }
      return Promise.resolve({ ok: true } as T)
    }) as HostChannel['invoke'],
    reconnect: () => undefined,
    close: () => undefined,
  }
  return {
    channel,
    calls,
    saves,
    setStatus: (next) => {
      current = next
    },
  }
}

async function flush(): Promise<void> {
  await act(async () => {
    for (let round = 0; round < 6; round += 1) await Promise.resolve()
  })
}

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  Reflect.deleteProperty(document, 'hidden')
  delete (globalThis as { dscNative?: unknown }).dscNative
})

describe('LocalAsrPanel', () => {
  test('未下载模型：显示未准备状态与下载按钮；点击后开始下载并出现进度与取消按钮', async () => {
    const harness = makeChannel(makeStatus())
    const { container } = render(
      <RuntimeProvider channel={harness.channel}>
        <LocalAsrPanel />
      </RuntimeProvider>,
    )
    await flush()
    expect(container.textContent).toContain(t('localAsr.download'))
    expect(container.textContent).toContain(t('localAsr.state.unprepared'))
    const modelInput = container.querySelector(
      `input[aria-label="${t('localAsr.modelDir.label')}"]`,
    ) as HTMLInputElement
    expect(modelInput.value).toBe('/tmp/models/sensevoice-onnx')
    expect(container.textContent).not.toContain('本地模型是什么')
    expect(container.textContent).not.toContain('下载源')
    // 下载 / 刷新两个按钮在同一个横向容器里并排（不是一上一下）
    const actions = container.querySelector('.local-asr-actions') as HTMLElement
    expect(actions.style.flexDirection).toBe('row')
    expect([
      ...actions.querySelectorAll('button'),
    ].map((button) => button.textContent)).toEqual([t('localAsr.download'), t('localAsr.refresh')])

    const download = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === t('localAsr.download'),
    )
    expect(download).toBeDefined()
    await act(async () => {
      download!.click()
      for (let round = 0; round < 6; round += 1) await Promise.resolve()
    })
    expect(harness.calls).toContain('localAsrPrepare')
    expect(container.textContent).toContain(t('localAsr.cancel'))
    expect(container.textContent).toContain(t('localAsr.progress.label', { percent: '50' }))
    expect(container.querySelector('progress')?.getAttribute('value')).toBe('50')

    const cancel = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === t('localAsr.cancel'),
    )
    expect(cancel).toBeDefined()
    await act(async () => {
      cancel!.click()
      for (let round = 0; round < 6; round += 1) await Promise.resolve()
    })
    expect(harness.calls).toContain('localAsrCancel')
    expect(container.textContent).toContain(t('localAsr.state.cancelled'))
  })

  test('已就绪：显示 ready 文案，不再显示下载按钮（只留刷新状态）', async () => {
    const harness = makeChannel(makeStatus({ phase: 'standby', ready: true }))
    const { container } = render(
      <RuntimeProvider channel={harness.channel}>
        <LocalAsrPanel />
      </RuntimeProvider>,
    )
    await flush()
    expect(container.textContent).toContain(t('localAsr.state.ready'))
    expect(container.textContent).toContain(t('localAsr.refresh'))
    expect(container.textContent).not.toContain(t('localAsr.download'))
  })

  test('插件未开：显示缺失提示并禁用按钮', async () => {
    const harness = makeChannel(
      makeStatus({ pluginRunning: false, problem: '本地语音识别插件（local-asr）没开：去插件中心把它打开' }),
    )
    const { container } = render(
      <RuntimeProvider channel={harness.channel}>
        <LocalAsrPanel />
      </RuntimeProvider>,
    )
    await flush()
    expect(container.textContent).toContain(t('localAsr.pluginMissing', {
      problem: '本地语音识别插件（local-asr）没开：去插件中心把它打开',
    }))
    const download = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === t('localAsr.download'),
    ) as HTMLButtonElement | undefined
    expect(download?.disabled).toBe(true)
  })

  test('轮询到下载进度后更新文案', async () => {
    const harness = makeChannel(
      makeStatus({
        phase: 'downloading',
        preparing: true,
        resource: 'model.int8.onnx',
        completedBytes: 512 * 1024 * 1024,
        totalBytes: 1024 * 1024 * 1024,
        percent: 50,
      }),
    )
    const { container } = render(
      <RuntimeProvider channel={harness.channel}>
        <LocalAsrPanel />
      </RuntimeProvider>,
    )
    await flush()
    expect(container.textContent).toContain(t('localAsr.state.downloading', { resource: 'model.int8.onnx' }))
    expect(container.textContent).toContain('512.0 MB')
    expect(container.textContent).toContain('1024.0 MB')
  })

  test('模型缓存目录与 VAD 文件可编辑：失焦保存，清空恢复默认路径', async () => {
    const harness = makeChannel(makeStatus())
    const { container } = render(
      <RuntimeProvider channel={harness.channel}>
        <LocalAsrPanel />
      </RuntimeProvider>,
    )
    await flush()
    const modelInput = container.querySelector(
      `input[aria-label="${t('localAsr.modelDir.label')}"]`,
    ) as HTMLInputElement
    const vadInput = container.querySelector(
      `input[aria-label="${t('localAsr.vadPath.label')}"]`,
    ) as HTMLInputElement

    fireEvent.change(modelInput, { target: { value: 'D:\\models\\sensevoice' } })
    fireEvent.blur(modelInput)
    await flush()
    expect(harness.saves).toContainEqual(['local-asr', 'modelDirectory', 'D:\\models\\sensevoice'])
    expect(modelInput.value).toBe('D:\\models\\sensevoice')
    expect(container.textContent).toContain(t('localAsr.pathSaved'))

    fireEvent.change(vadInput, { target: { value: 'E:\\models\\silero_vad.onnx' } })
    fireEvent.blur(vadInput)
    await flush()
    expect(harness.saves).toContainEqual(['local-asr', 'vadModelPath', 'E:\\models\\silero_vad.onnx'])
    expect(vadInput.value).toBe('E:\\models\\silero_vad.onnx')

    fireEvent.change(modelInput, { target: { value: '' } })
    fireEvent.blur(modelInput)
    await flush()
    expect(harness.saves).toContainEqual(['local-asr', 'modelDirectory', ''])
    expect(modelInput.value).toBe('/tmp/models/sensevoice-onnx')
  })

  test('路径选择按钮打开资源管理器：选中的目录 / 文件直接保存', async () => {
    const calls: Array<{ op: string; args: unknown[] }> = []
    ;(globalThis as { dscNative?: unknown }).dscNative = {
      version: 1,
      call: (op: string, args: unknown[] = []) => {
        calls.push({ op, args })
        if (op === 'pickDirectory') return Promise.resolve('D:\\models\\sensevoice')
        if (op === 'pickFile') return Promise.resolve('E:\\models\\silero_vad.onnx')
        return Promise.resolve('')
      },
      on: () => () => undefined,
    }
    const harness = makeChannel(makeStatus())
    const { container } = render(
      <RuntimeProvider channel={harness.channel}>
        <LocalAsrPanel />
      </RuntimeProvider>,
    )
    await flush()
    const dirButton = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === t('settings.ui.chooseDirectory'),
    )
    const fileButton = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === t('settings.ui.chooseFile'),
    )
    expect(dirButton).toBeDefined()
    expect(fileButton).toBeDefined()
    await act(async () => {
      dirButton!.click()
      for (let round = 0; round < 6; round += 1) await Promise.resolve()
    })
    expect(calls[0]).toEqual({ op: 'pickDirectory', args: [] })
    expect(harness.saves).toContainEqual(['local-asr', 'modelDirectory', 'D:\\models\\sensevoice'])
    await act(async () => {
      fileButton!.click()
      for (let round = 0; round < 6; round += 1) await Promise.resolve()
    })
    expect(calls[1]).toEqual({ op: 'pickFile', args: [] })
    expect(harness.saves).toContainEqual(['local-asr', 'vadModelPath', 'E:\\models\\silero_vad.onnx'])
  })

  test('onChanged：仅就绪 / 失败信息变化时通知父页重取分区，同内容重复刷新不通知', async () => {
    const harness = makeChannel(makeStatus())
    const changed = vi.fn()
    const { container } = render(
      <RuntimeProvider channel={harness.channel}>
        <LocalAsrPanel onChanged={changed} />
      </RuntimeProvider>,
    )
    await flush()
    // 初始 unprepared 且无失败原因：父页的信息行本来就是同一份状态，不必额外重取。
    expect(changed).not.toHaveBeenCalled()

    const refresh = (): HTMLButtonElement =>
      [...container.querySelectorAll('button')].find(
        (button) => button.textContent === t('localAsr.refresh'),
      ) as HTMLButtonElement

    harness.setStatus(makeStatus({ phase: 'ready', ready: true }))
    await act(async () => {
      refresh().click()
      for (let round = 0; round < 6; round += 1) await Promise.resolve()
    })
    expect(changed).toHaveBeenCalledTimes(1)

    // 同一个状态再刷一次：内容等价（新对象但字段一致）→ 不重复通知。
    await act(async () => {
      refresh().click()
      for (let round = 0; round < 6; round += 1) await Promise.resolve()
    })
    expect(changed).toHaveBeenCalledTimes(1)

    // 失败原因变化：信息行也要跟着变。
    harness.setStatus(makeStatus({ phase: 'failed', problem: '校验失败：哈希不匹配' }))
    await act(async () => {
      refresh().click()
      for (let round = 0; round < 6; round += 1) await Promise.resolve()
    })
    expect(changed).toHaveBeenCalledTimes(2)
  })

  test('轮询退避：稳定态 3 秒一次；过渡态 500ms；不可见时暂停，恢复可见立刻取一次', async () => {
    vi.useFakeTimers()
    let statusCalls = 0
    const stable = makeStatus()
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
        if (method === 'localAsrStatus') {
          statusCalls += 1
          return Promise.resolve({ ...stable } as unknown as T)
        }
        return Promise.resolve({ ok: true } as unknown as T)
      }) as HostChannel['invoke'],
      reconnect: () => undefined,
      close: () => undefined,
    }
    render(
      <RuntimeProvider channel={channel}>
        <LocalAsrPanel />
      </RuntimeProvider>,
    )
    await flush()
    expect(statusCalls).toBe(1)

    // 稳定态：还没满 3 秒不拉，满 3 秒拉一次（旧实现 500ms 一拍）。
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2999)
    })
    expect(statusCalls).toBe(1)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
      for (let round = 0; round < 6; round += 1) await Promise.resolve()
    })
    expect(statusCalls).toBe(2)

    // 页面不可见：暂停轮询，不会在后台每拍重算。
    Object.defineProperty(document, 'hidden', { configurable: true, value: true })
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
      await vi.advanceTimersByTimeAsync(10_000)
    })
    expect(statusCalls).toBe(2)

    // 恢复可见：立刻取一次。
    Object.defineProperty(document, 'hidden', { configurable: true, value: false })
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
      for (let round = 0; round < 6; round += 1) await Promise.resolve()
    })
    expect(statusCalls).toBe(3)
  })

  test('过渡态高频轮询：preparing 每 500ms 取一次进度', async () => {
    vi.useFakeTimers()
    let statusCalls = 0
    const downloading = makeStatus({
      phase: 'downloading',
      preparing: true,
      resource: 'model.int8.onnx',
      completedBytes: 10,
      totalBytes: 100,
      percent: 10,
    })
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
        if (method === 'localAsrStatus') {
          statusCalls += 1
          return Promise.resolve({ ...downloading } as unknown as T)
        }
        return Promise.resolve({ ok: true } as unknown as T)
      }) as HostChannel['invoke'],
      reconnect: () => undefined,
      close: () => undefined,
    }
    render(
      <RuntimeProvider channel={channel}>
        <LocalAsrPanel />
      </RuntimeProvider>,
    )
    await flush()
    expect(statusCalls).toBe(1)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(499)
    })
    expect(statusCalls).toBe(1)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
      for (let round = 0; round < 6; round += 1) await Promise.resolve()
    })
    expect(statusCalls).toBe(2)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500)
      for (let round = 0; round < 6; round += 1) await Promise.resolve()
    })
    expect(statusCalls).toBe(3)
  })
})
