/**
 * 分支菜单的工作树起点模式（ui 层，真渲染）：
 *
 * 勾上「独立工作树」之后，分支钮变成「从哪个起点检出」：选一个分支只回调 `onChange(ref)`
 * 并收起菜单，**不调** `dock git-checkout`（当前分支不动、不需要审批）；再选「当前 HEAD」
 * 回到 null。普通模式（不带 `worktree`）仍走原来的切分支路径，已有 `branch-menu.spec` 钉着。
 *
 * @module dsc-ui-composer/ui/branch-menu-worktree.spec
 */
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { GitSurface } from '@dsc/ui'
import type { HostChannel } from '@dsc/ui-runtime'
import { BranchMenu } from './branch-menu.js'
import zh from '../locale/ui.zh.json'

afterEach(cleanup)

beforeEach(() => {
  ;(Element.prototype as unknown as { scrollIntoView: (arg?: unknown) => void }).scrollIntoView = vi.fn()
})

interface Recorded {
  method: string
  args: unknown[]
}

function fakeChannel(): { channel: HostChannel; calls: Recorded[] } {
  const calls: Recorded[] = []
  const branches = {
    current: 'main',
    detached: false,
    branches: [
      { name: 'main', current: true },
      { name: 'feat/ui', current: false },
    ],
    remotes: ['origin/main'],
  }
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
      if (method === 'dock' && args[0] === 'git-branches') return Promise.resolve(branches as T)
      return Promise.resolve(null as T)
    },
    reconnect: () => undefined,
    close: () => undefined,
  }
  return { channel, calls }
}

const git: GitSurface = { repo: true, branch: 'main', detached: false, dirtyFileCount: 0 }

function renderMenu(over: { ref?: string | null; onRefChange?: (ref: string | null) => void } = {}) {
  const onOpenChange = vi.fn<(open: boolean) => void>()
  const onRefChange = over.onRefChange ?? vi.fn<(ref: string | null) => void>()
  const { channel, calls } = fakeChannel()
  const page = render(
    <BranchMenu
      open
      onOpenChange={onOpenChange}
      git={git}
      channel={channel}
      onFault={vi.fn()}
      worktree={{ ref: over.ref ?? null, onChange: onRefChange }}
    />,
  )
  return { page, onOpenChange, onRefChange, calls }
}

test('工作树模式：标题与分组说明不走「切换分支」，选分支只改起点、不调 git-checkout', async () => {
  const { page, onOpenChange, onRefChange, calls } = renderMenu()
  await waitFor(() => expect(page.container.querySelectorAll('.git-row').length).toBeGreaterThanOrEqual(3))
  expect(page.container.textContent).toContain(zh['worktree.ref.group'])
  expect(page.container.textContent).toContain(zh['worktree.ref.currentHead'].replace('{branch}', 'main'))
  // 当前 HEAD 行默认选中。
  const headRow = [...page.container.querySelectorAll('.git-row')].find((row) =>
    row.textContent?.includes(zh['worktree.ref.currentHead'].replace('{branch}', 'main')),
  ) as HTMLElement
  expect(headRow.getAttribute('aria-checked')).toBe('true')

  const featRow = [...page.container.querySelectorAll('.git-row')].find((row) =>
    row.textContent?.includes('feat/ui'),
  ) as HTMLElement
  fireEvent.click(featRow)
  expect(onRefChange).toHaveBeenCalledWith('feat/ui')
  expect(onOpenChange).toHaveBeenCalledWith(false)
  const checkoutCalls = calls.filter(
    (call) => call.method === 'dock' && Array.isArray(call.args) && call.args[0] === 'git-checkout',
  )
  expect(checkoutCalls).toEqual([])
  expect(document.querySelector('.git-foot')).toBeNull()
})

test('工作树模式：远端跟踪分支也能作为起点', async () => {
  const { page, onRefChange } = renderMenu()
  await waitFor(() => expect(page.container.querySelectorAll('.git-row').length).toBeGreaterThanOrEqual(4))
  expect(page.container.textContent).toContain(zh['worktree.ref.remoteGroup'])
  const remoteRow = [...page.container.querySelectorAll('.git-row')].find((row) =>
    row.textContent?.includes('origin/main'),
  ) as HTMLElement
  expect(remoteRow).toBeDefined()
  fireEvent.click(remoteRow)
  expect(onRefChange).toHaveBeenCalledWith('origin/main')
})

test('工作树模式：传入 ref 时按钮显示所选起点，点「当前 HEAD」还原为 null', async () => {
  const onRefChange = vi.fn<(ref: string | null) => void>()
  const { page } = renderMenu({ ref: 'feat/ui', onRefChange })
  const trigger = page.container.querySelector('.git-btn') as HTMLElement
  expect(trigger.textContent).toContain('feat/ui')
  await waitFor(() => expect(page.container.querySelectorAll('.git-row').length).toBeGreaterThanOrEqual(3))
  const headRow = [...page.container.querySelectorAll('.git-row')].find((row) =>
    row.textContent?.includes('当前 HEAD'),
  ) as HTMLElement
  expect(headRow.getAttribute('aria-checked')).toBe('false')
  fireEvent.click(headRow)
  expect(onRefChange).toHaveBeenCalledWith(null)
})
