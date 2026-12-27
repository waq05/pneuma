/**
 * 输入区的工作树起点：勾上 worktree → 分支钮变成起点选择 → 发送时把 ref 交给宿主。
 *
 * 假通道把 `git-branches` 回成 main + feat/ui；点完起点后断言没有 `git-checkout`
 * （不切当前分支），发送 `createWorktreeSession` 的实参里带着 `ref: 'feat/ui'`。
 *
 * @module dsc-ui-composer/ui/worktree-ref.spec
 */
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import type { ComponentType } from 'react'
import { RuntimeProvider, type HostChannel } from '@dsc/ui-runtime'
import type { HostSnapshot, UiPluginApi } from '@dsc/ui'
import plugin from './ui.js'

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

interface Recorded {
  method: string
  args: unknown[]
  options?: unknown
}

function harnessOf(): { channel: HostChannel; calls: Recorded[] } {
  const calls: Recorded[] = []
  const snapshot = {
    sessions: [],
    status: { cwd: 'C:/repo', sessionPath: 'C:/repo/a.jsonl', turnState: 'idle', inboxCount: 0 },
    surfaces: {
      permissionPresets: { options: [], current: 'custom' },
      git: { repo: true, branch: 'main', detached: false, dirtyFileCount: 1 },
      worktree: { creations: [] },
    },
  } as unknown as HostSnapshot
  const channel: HostChannel = {
    getSnapshot: () => snapshot,
    getHello: () => null,
    getStatus: () => 'open',
    getHostError: () => null,
    getPluginsFrame: () => null,
    onPlugins: () => () => undefined,
    onAsk: () => () => undefined,
    subscribe: () => () => undefined,
    invoke: <T,>(method: string, args: unknown[] = [], options?: unknown): Promise<T> => {
      calls.push({ method, args, ...(options === undefined ? {} : { options }) })
      if (method === 'dock' && args[0] === 'git-branches') {
        return Promise.resolve({
          current: 'main',
          detached: false,
          branches: [
            { name: 'main', current: true },
            { name: 'feat/ui', current: false },
          ],
        } as T)
      }
      if (method === 'listModels' || method === 'listSlashCommands') return Promise.resolve([] as unknown as T)
      return Promise.resolve({ ok: true } as T)
    },
    reconnect: () => undefined,
    close: () => undefined,
  }
  return { channel, calls }
}

const flush = (): Promise<void> =>
  act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })

beforeEach(() => {
  localStorage.clear()
})

afterEach(() => {
  cleanup()
})

describe('工作树起点选择', () => {
  test('勾上 worktree 后分支钮变成起点选择：选 feat/ui 不切分支，发送带 ref', async () => {
    const harness = harnessOf()
    const { container } = render(
      <RuntimeProvider channel={harness.channel}>
        <ComposerBox />
      </RuntimeProvider>,
    )
    await flush()
    const toggle = container.querySelector('.worktree-check') as HTMLElement
    expect(toggle).not.toBeNull()
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-pressed')).toBe('true')

    // 打开起点选择（分支钮已切到工作树模式）。
    const branchBtn = container.querySelector('.git-btn') as HTMLElement
    fireEvent.click(branchBtn)
    await flush()
    const rows = [...document.querySelectorAll('.git-row')] as HTMLElement[]
    const feat = rows.find((row) => row.textContent?.includes('feat/ui')) as HTMLElement
    expect(feat).toBeDefined()
    fireEvent.click(feat)
    await flush()

    // 没有触发切分支（写类 op 需审批，工作树起点只是记录）。
    const dockCalls = harness.calls.filter((call) => call.method === 'dock')
    expect(dockCalls.some((call) => call.args[0] === 'git-checkout')).toBe(false)
    expect(container.querySelector('.git-branch-name')?.textContent).toContain('feat/ui')

    fireEvent.change(container.querySelector('textarea') as HTMLTextAreaElement, { target: { value: '开工' } })
    fireEvent.click(container.querySelector('.send-btn:not(.stop)') as HTMLElement)
    await waitFor(() =>
      expect(harness.calls.filter((call) => call.method === 'createWorktreeSession')).toHaveLength(1),
    )
    expect(harness.calls.find((call) => call.method === 'createWorktreeSession')?.args[0]).toEqual({
      repo: 'C:/repo',
      ref: 'feat/ui',
      text: '开工',
    })
    // F-29：建树 RPC 的客户端超时要盖住后端 10 分钟预算。
    const timeoutMs = (
      harness.calls.find((call) => call.method === 'createWorktreeSession')?.options as
        | { timeoutMs?: number }
        | undefined
    )?.timeoutMs
    expect(timeoutMs).toBeGreaterThanOrEqual(10 * 60_000)
  })
})
