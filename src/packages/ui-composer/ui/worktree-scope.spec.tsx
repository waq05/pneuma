/**
 * 输入区工作树开关的跨会话行为（F-28）：开关与起点只属于当前这份草稿——
 *   - 两个 git 会话间接换：开关与起点一起清掉（不带到另一条会话 / 另一个仓库）；
 *   - 切到没有 HEAD 的仓库：置灰的勾选态不会卡住（`aria-pressed=false` + disabled）；
 *   - 同一会话里仓库变成没有 HEAD：已勾上的开关被强制撤掉。
 *
 * 假通道的快照可变：测试改完字段后通知订阅者（RuntimeProvider 用 useSyncExternalStore 接）。
 *
 * @module dsc-ui-composer/ui/worktree-scope.spec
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

interface SnapshotState {
  sessionPath: string
  cwd: string
  git: Record<string, unknown>
}

interface Harness {
  channel: HostChannel
  setState(next: Partial<SnapshotState>): void
}

const READY = { repo: true, branch: 'main', detached: false, dirtyFileCount: 0 }
const NO_HEAD = { repo: true, branch: '(无提交)', detached: false, dirtyFileCount: 0, headMissing: true }

function harnessOf(initial: SnapshotState): Harness {
  let state = { ...initial }
  const listeners = new Set<() => void>()
  const snapshot = (): HostSnapshot =>
    ({
      sessions: [],
      status: {
        cwd: state.cwd,
        sessionPath: state.sessionPath,
        turnState: 'idle',
        inboxCount: 0,
        model: '',
        provider: '',
        effort: 'default',
      },
      surfaces: {
        permissionPresets: { options: [], current: 'custom' },
        git: state.git,
        worktree: { creations: [] },
      },
    }) as unknown as HostSnapshot
  const channel: HostChannel = {
    getSnapshot: () => snapshot(),
    getHello: () => null,
    getStatus: () => 'open',
    getHostError: () => null,
    getPluginsFrame: () => null,
    onPlugins: () => () => undefined,
    onAsk: () => () => undefined,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    invoke: <T,>(method: string, args: unknown[] = []): Promise<T> => {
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
      if (method === 'listModels' || method === 'listSlashCommands') return Promise.resolve([] as unknown as T)
      return Promise.resolve({ ok: true } as T)
    },
    reconnect: () => undefined,
    close: () => undefined,
  }
  return {
    channel,
    setState: (next) => {
      state = { ...state, ...next }
      for (const listener of [...listeners]) listener()
    },
  }
}

const flush = (): Promise<void> =>
  act(async () => {
    for (let round = 0; round < 6; round += 1) await Promise.resolve()
  })

const toggleOf = (container: HTMLElement): HTMLButtonElement =>
  container.querySelector('.worktree-check') as HTMLButtonElement

beforeEach(() => {
  localStorage.clear()
})

afterEach(() => {
  cleanup()
})

describe('F-28 工作树开关与起点不跨会话残留', () => {
  test('两个 git 会话间切换：勾选与所选起点一起清掉', async () => {
    const harness = harnessOf({
      sessionPath: 'C:/repo/a.jsonl',
      cwd: 'C:/repo-a',
      git: READY,
    })
    const { container } = render(
      <RuntimeProvider channel={harness.channel}>
        <ComposerBox />
      </RuntimeProvider>,
    )
    await flush()
    fireEvent.click(toggleOf(container))
    expect(toggleOf(container).getAttribute('aria-pressed')).toBe('true')

    // 在起点选择里选 feat/ui。
    fireEvent.click(container.querySelector('.git-btn') as HTMLElement)
    await flush()
    const featRow = [...document.querySelectorAll('.git-row')].find((row) =>
      row.textContent?.includes('feat/ui'),
    ) as HTMLElement
    expect(featRow).toBeDefined()
    fireEvent.click(featRow)
    await flush()
    expect(container.querySelector('.git-branch-name')?.textContent).toContain('feat/ui')

    // 切到另一条 git 会话（另一个仓库）。
    act(() => {
      harness.setState({
        sessionPath: 'C:/other/b.jsonl',
        cwd: 'C:/repo-b',
        git: { repo: true, branch: 'trunk', detached: false, dirtyFileCount: 0 },
      })
    })
    await flush()
    expect(toggleOf(container).getAttribute('aria-pressed')).toBe('false')
    expect(container.querySelector('.git-branch-name')?.textContent).toBe('trunk')
  })

  test('切到没有 HEAD 的仓库：置灰开关不保持勾选（点不掉的问题不再出现）', async () => {
    const harness = harnessOf({
      sessionPath: 'C:/repo/a.jsonl',
      cwd: 'C:/repo-a',
      git: READY,
    })
    const { container } = render(
      <RuntimeProvider channel={harness.channel}>
        <ComposerBox />
      </RuntimeProvider>,
    )
    await flush()
    fireEvent.click(toggleOf(container))
    expect(toggleOf(container).getAttribute('aria-pressed')).toBe('true')

    act(() => {
      harness.setState({
        sessionPath: 'C:/empty/b.jsonl',
        cwd: 'C:/repo-empty',
        git: NO_HEAD,
      })
    })
    await flush()
    const toggle = toggleOf(container)
    expect(toggle.disabled).toBe(true)
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
  })

  test('同一会话里仓库变成无 HEAD：已勾上的开关被强制撤掉', async () => {
    const harness = harnessOf({
      sessionPath: 'C:/repo/a.jsonl',
      cwd: 'C:/repo-a',
      git: READY,
    })
    const { container } = render(
      <RuntimeProvider channel={harness.channel}>
        <ComposerBox />
      </RuntimeProvider>,
    )
    await flush()
    fireEvent.click(toggleOf(container))
    expect(toggleOf(container).getAttribute('aria-pressed')).toBe('true')

    act(() => {
      harness.setState({ git: NO_HEAD })
    })
    await waitFor(() => expect(toggleOf(container).getAttribute('aria-pressed')).toBe('false'))
    expect(toggleOf(container).disabled).toBe(true)
  })
})
