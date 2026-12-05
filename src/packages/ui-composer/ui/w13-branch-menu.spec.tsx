/**
 * 输入框分支菜单的失败面与零散交互补测（ui 层，真渲染）。
 *
 * 既有 `branch-menu.spec.tsx` 走的是「读到了、切成功了」的主路径。这一份只补它没碰的边角：
 *
 *  - 清单请求失败：`onFault` 收到「读取分支列表失败」文案，清单回到 null（菜单显示「正在读取」），
 *    且这条回执不被 `alive` 早退吞掉；
 *  - 新建分支失败：`onFault` 收到通道报的原文（组件不再包一层）；
 *  - 点遮罩关菜单（`onOpenChange(false)`）；搜索框输入筛行；弹框里按 Esc 只关弹框。
 *
 * @module dsc-ui-composer/ui/w13-branch-menu.spec
 */
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { GitSurface } from '@dsc/ui'
import type { HostChannel } from '@dsc/ui-runtime'
import { BranchMenu } from './branch-menu.js'

afterEach(cleanup)

/** jsdom 没有 `scrollIntoView`：清单到手后组件要滚当前分支，桩掉接住。 */
beforeEach(() => {
  ;(Element.prototype as unknown as { scrollIntoView: (arg?: unknown) => void }).scrollIntoView = vi.fn()
})

const rows = [
  { name: 'main', current: true },
  { name: 'feat/ui', current: false },
  { name: 'fix-bug', current: false },
]

const repo: GitSurface = { repo: true, branch: 'main', detached: false, dirtyFileCount: 0 }

interface Call {
  method: string
  args: unknown[]
}

/** 假通道：按 op 给应答；`Error` 按拒绝处理（契约与既有 spec 一致）。 */
function fakeChannel(replies: Record<string, unknown>): { channel: HostChannel; calls: Call[] } {
  const calls: Call[] = []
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
      const op = typeof args[0] === 'string' ? args[0] : ''
      const reply = replies[op]
      if (reply === undefined) return Promise.resolve(null) as Promise<T>
      return (reply instanceof Error ? Promise.reject(reply) : Promise.resolve(reply)) as Promise<T>
    },
    reconnect: () => undefined,
    close: () => undefined,
  }
  return { channel, calls }
}

interface Harness {
  page: ReturnType<typeof render>
  onOpenChange: ReturnType<typeof vi.fn<(next: boolean) => void>>
  onFault: ReturnType<typeof vi.fn<(text: string | null) => void>>
}

function mount(channel: HostChannel, open = true, git: GitSurface = repo): Harness {
  const onOpenChange = vi.fn<(next: boolean) => void>()
  const onFault = vi.fn<(text: string | null) => void>()
  const page = render(<BranchMenu open={open} onOpenChange={onOpenChange} git={git} channel={channel} onFault={onFault} />)
  return { page, onOpenChange, onFault }
}

test('清单请求失败：fault 收到「读取失败」文案，菜单回到「正在读取」而不是空白', async () => {
  const { channel } = fakeChannel({ 'git-branches': new Error('通道断了') })
  const { page, onFault } = mount(channel)
  await waitFor(() => expect(onFault.mock.calls.filter((call) => call[0] !== null)).toHaveLength(1))
  const fault = onFault.mock.calls.filter((call) => call[0] !== null)[0]?.[0] as string
  expect(fault).toContain('读分支清单失败')
  expect(fault).toContain('通道断了')
  // 清单为 null：菜单里仍是加载提示，没有画出行。
  expect(page.container.querySelector('.git-branch-list .pop-item')?.textContent).toBe('正在读取分支…')
})

test('当前分支那一行挂一句现状：有未提交改动报个数，干净时不出第二行，分离 HEAD 时说清', async () => {
  const list = { current: 'main', detached: false, branches: rows }
  // 1. 有改动：第二行报个数。
  const dirty = fakeChannel({ 'git-branches': list })
  const dirtyPage = mount(dirty.channel, true, { ...repo, dirtyFileCount: 2 }).page
  await waitFor(() => expect(dirtyPage.container.querySelector('[data-branch-current="true"]')).not.toBeNull())
  expect(dirtyPage.container.querySelector('.git-row-note')?.textContent).toBe('未提交的更改：2 个文件')
  cleanup()
  // 2. 干净：不出第二行（当前行与其它行等高）。
  const clean = fakeChannel({ 'git-branches': list })
  const cleanPage = mount(clean.channel).page
  await waitFor(() => expect(cleanPage.container.querySelector('[data-branch-current="true"]')).not.toBeNull())
  expect(cleanPage.container.querySelector('.git-row-note')).toBeNull()
  cleanup()
  // 3. HEAD 分离：清单里没有「当前」那一行可以挂，现状改挂到分组名右边。
  const detachedList = { current: '', detached: true, branches: [{ name: 'main', current: false }] }
  const detached = fakeChannel({ 'git-branches': detachedList })
  const detachedPage = mount(detached.channel, true, { ...repo, branch: '', detached: true, dirtyFileCount: 3 }).page
  await waitFor(() => expect(detachedPage.container.querySelector('.git-group-note')).not.toBeNull())
  expect(detachedPage.container.querySelector('.git-group-note')?.textContent).toBe('HEAD 已分离')
  expect(detachedPage.container.querySelector('.git-row-note')).toBeNull()
})

test('清单上方有一条「分支」分组名（照 zcode：搜索框下面先说是哪一类东西）', async () => {
  const { channel } = fakeChannel({ 'git-branches': { current: 'main', detached: false, branches: rows } })
  const { page } = mount(channel)
  await waitFor(() => expect(page.container.querySelector('.git-branch-list')).not.toBeNull())
  expect(page.container.querySelector('.git-group')?.textContent).toBe('分支')
})

test('新建分支失败：fault 收到通道原文（实例错误走 message），弹框留着等改名', async () => {
  const { channel } = fakeChannel({ 'git-branch-create': new Error('branch exists') })
  const { page, onFault } = mount(channel)
  await waitFor(() => expect(page.container.querySelector('.git-foot-btn')).not.toBeNull())
  fireEvent.click(page.container.querySelector('.git-foot-btn') as HTMLElement)
  const input = page.container.querySelector('.branch-create-input') as HTMLInputElement
  fireEvent.change(input, { target: { value: 'feat/dup' } })
  fireEvent.click(page.container.querySelector('.branch-create-dialog .btn-primary') as HTMLElement)
  await waitFor(() => expect(onFault).toHaveBeenCalledWith('branch exists'))
  // 失败不关弹框（名字还在，改一个字符就能再来一次）。
  expect(page.container.querySelector('.branch-create-input')).not.toBeNull()
})

test('点遮罩关菜单；搜索框输入按内容筛行；搜索无匹配给空态', async () => {
  const { channel } = fakeChannel({ 'git-branches': { current: 'main', detached: false, branches: rows } })
  const { page, onOpenChange } = mount(channel)
  await waitFor(() => expect(page.container.querySelector('[data-branch-current="true"]')).not.toBeNull())

  const search = page.container.querySelector('.git-search input') as HTMLInputElement
  fireEvent.change(search, { target: { value: 'ui' } })
  const visible = [...page.container.querySelectorAll('.git-branch-list .pop-item')].map((node) => node.textContent)
  expect(visible).toHaveLength(1)
  expect(visible[0]).toContain('feat/ui')

  fireEvent.change(search, { target: { value: 'zzz' } })
  expect(page.container.querySelector('.git-branch-list .pop-item')?.textContent).toBe('没有匹配的分支')

  fireEvent.click(page.container.querySelector('.pop-mask') as HTMLElement)
  expect(onOpenChange).toHaveBeenCalledWith(false)
})

test('弹框：点开时先把菜单收掉（别两张卡叠着）；卡里按 Esc 只关卡', async () => {
  const { channel } = fakeChannel({ 'git-branches': { current: 'main', detached: false, branches: rows } })
  const { page, onOpenChange } = mount(channel)
  await waitFor(() => expect(page.container.querySelector('.git-foot-btn')).not.toBeNull())
  fireEvent.click(page.container.querySelector('.git-foot-btn') as HTMLElement)
  // 开卡顺手收菜单：菜单也是半透明浮层，叠在卡下面字压字。
  expect(onOpenChange).toHaveBeenCalledWith(false)
  const input = page.container.querySelector('.branch-create-input') as HTMLInputElement
  fireEvent.keyDown(input, { key: 'Escape' })
  expect(page.container.querySelector('.branch-create-input')).toBeNull()
  // Esc 只关这一张卡，不再动菜单（开关只发生了「收起」那一次）。
  expect(onOpenChange).toHaveBeenCalledTimes(1)
})
