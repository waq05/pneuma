/**
 * 设置 → 本地语音识别面板：状态渲染、下载 / 取消按钮、进度显示。
 *
 * @module dsc-ui-settings/ui/local-asr.spec
 */
import { afterEach, describe, expect, test } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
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
  setStatus(next: LocalAsrStatusView): void
} {
  let current = initial
  const calls: string[] = []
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
    invoke: (<T,>(method: string, _args?: unknown[]): Promise<T> => {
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
      return Promise.resolve({ ok: true } as T)
    }) as HostChannel['invoke'],
    reconnect: () => undefined,
    close: () => undefined,
  }
  return {
    channel,
    calls,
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
    expect(container.textContent).toContain('/tmp/models/sensevoice-onnx')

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
})
