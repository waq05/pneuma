/**
 * 设置 → 语音输入 → 本地语音识别面板：状态渲染、下载 / 取消按钮、进度显示。
 *
 * @module dsc-ui-settings/ui/local-asr.spec
 */
import { afterEach, describe, expect, test } from 'vitest'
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
})
