/**
 * 工作树管理弹窗（ui 层，真渲染）：入口、清单渲染、空态、跳会话、删除确认与宿主回包。
 *
 * 挂载方式沿用 `sessions-more.spec.tsx`：照生产壳装载插件那条路收 `shell.sidebar`，
 * RuntimeProvider 给假宿主通道，`listWorktrees` / `removeWorktree` 的回包按用例配。
 *
 * @module dsc-ui-sessions/ui/worktree-panel.spec
 */
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import type { ComponentType } from 'react'
import { RuntimeProvider, type HostChannel } from '@dsc/ui-runtime'
import type { HostSnapshot, SessionSummary, UiPluginApi } from '@dsc/ui'
import zh from '../locale/ui.zh.json'
import plugin from './ui.js'

interface Registration {
  slot: string
  options: Record<string, unknown>
  component: unknown
}

const registered: Registration[] = []
const fakeUi = {
  slots: {
    register: (slot: string, options: unknown, component: unknown): void => {
      registered.push({ slot, options: options as Record<string, unknown>, component })
    },
    declare: (): void => undefined,
    registerFactory: (): void => undefined,
  },
  provide: (): void => undefined,
  consume: (): undefined => undefined,
} as unknown as UiPluginApi
plugin.apply(fakeUi)

const SessionList = (registered.find((item) => item.slot === 'shell.sidebar')?.component ?? null) as ComponentType

const session = (over: Partial<SessionSummary> & { id: string }): SessionSummary => ({
  cwd: 'D:/demo',
  createdAt: 1,
  updatedAt: 1,
  ...over,
})

const SESSIONS: SessionSummary[] = [
  session({ id: 'D:/demo/a.jsonl', updatedAt: 30, title: '甲会话' }),
  session({ id: 'D:/demo/b.jsonl', updatedAt: 20, title: '乙会话' }),
]

/** 宿主 `listWorktrees` 的一种回包：一棵干净、一棵脏且没会话。 */
const TWO_TREES = [
  {
    path: 'D:/home/worktrees/ab12/demo',
    bucket: 'ab12',
    name: 'demo',
    repo: 'D:/demo',
    head: '7393aa5',
    commitSubject: '',
    branch: 'feat/x',
    dirty: false,
    missing: false,
    sourceMissing: false,
    createdAt: null,
    sessions: ['D:/demo/a.jsonl'],
  },
  {
    path: 'D:/home/worktrees/cd34/demo',
    bucket: 'cd34',
    name: 'demo',
    repo: 'D:/demo',
    head: '1111111',
    commitSubject: '',
    branch: null,
    dirty: true,
    missing: false,
    sourceMissing: false,
    createdAt: null,
    sessions: [] as string[],
  },
]

interface Invoke {
  method: string
  args: unknown[]
  options?: unknown
}

interface HarnessOptions {
  sessions?: SessionSummary[]
  replies?: Record<string, unknown>
}

interface Harness {
  channel: HostChannel
  calls: Invoke[]
}

function harnessOf(options: HarnessOptions = {}): Harness {
  const calls: Invoke[] = []
  const snapshot = {
    sessions: options.sessions ?? SESSIONS,
    status: { cwd: 'D:/demo', sessionPath: 'D:/demo/a.jsonl', turnState: 'idle' },
  } as unknown as HostSnapshot
  const replies: Record<string, unknown> = {
    refreshSessions: {},
    getUiPrefs: {
      sessionGroup: 'workspace',
      sessionSort: 'manual',
      archivedFilter: 'hide',
      sessionExpansion: {},
    },
    openSession: {},
    listWorktrees: TWO_TREES,
    removeWorktree: {},
    ...(options.replies ?? {}),
  }
  const channel: HostChannel = {
    getSnapshot: () => snapshot,
    getHello: () => null,
    getStatus: () => 'open',
    getHostError: () => null,
    getPluginsFrame: () => null,
    onPlugins: () => () => undefined,
    onAsk: () => () => undefined,
    subscribe: () => () => undefined,
    invoke: (<T,>(method: string, args: unknown[] = [], invokeOptions?: unknown): Promise<T> => {
      calls.push({ method, args, ...(invokeOptions === undefined ? {} : { options: invokeOptions }) })
      const reply = replies[method]
      // 配 `Error` 就是「这一次调用失败」：宿主抛错走的是 reject，不是 resolve 一个错误对象。
      if (reply instanceof Error) return Promise.reject(reply) as Promise<T>
      return Promise.resolve(reply ?? { ok: true }) as Promise<T>
    }) as HostChannel['invoke'],
    reconnect: () => undefined,
    close: () => undefined,
  }
  return { channel, calls }
}

const mount = (harness: Harness): ReturnType<typeof render> =>
  render(
    <RuntimeProvider channel={harness.channel}>
      <SessionList />
    </RuntimeProvider>,
  )

const flush = (): Promise<void> =>
  act(async () => {
    for (let index = 0; index < 8; index += 1) await Promise.resolve()
  })

const groups = (container: HTMLElement): HTMLElement[] => [...container.querySelectorAll('.group-row')] as HTMLElement[]
const groupWhere = (container: HTMLElement, text: string): HTMLElement => {
  const found = groups(container).find((row) => row.textContent?.includes(text))
  if (found === undefined) throw new Error(`没有工作区行：${text}`)
  return found
}
const textOf = (element: Element | null): string => element?.textContent ?? ''
const callsOf = (harness: Harness, method: string): Invoke[] => harness.calls.filter((call) => call.method === method)
const toastText = (): string => textOf(document.querySelector('.dsc-toasts'))
const menuItem = (label: string): HTMLElement | undefined =>
  [...document.querySelectorAll('.row-menu .menu-item')].find((button) => button.textContent?.includes(label)) as
    | HTMLElement
    | undefined
const confirmProceed = (): HTMLElement => {
  const buttons = [...(document.querySelector('.dsc-confirm')?.querySelectorAll('button') ?? [])] as HTMLElement[]
  const proceed = buttons.at(-1)
  if (proceed === undefined) throw new Error('确认框没有按钮')
  return proceed
}
const panel = (): HTMLElement | null => document.querySelector('.worktree-picker')
const treeRows = (): HTMLElement[] => [...(panel()?.querySelectorAll('.worktree-row') ?? [])] as HTMLElement[]

/** 打开弹窗：分组 ⋯ → 工作树…。 */
async function openPanel(container: HTMLElement): Promise<void> {
  fireEvent.click(groupWhere(container, 'demo').querySelector('.row-actions button') as HTMLElement)
  const entry = menuItem(zh['menu.worktrees'])
  if (entry === undefined) throw new Error('分组菜单里没有工作树入口')
  fireEvent.click(entry)
  await flush()
}

beforeEach(() => {
  // 弹窗挂在 body 上，靠 backdrop 关闭；每个用例从干净 DOM 起。
  document.body.innerHTML = ''
})

afterEach(() => {
  cleanup()
})

describe('工作树管理弹窗', () => {
  test('分组菜单里有一项「工作树…」，点它按这个组的目录拉清单', async () => {
    const harness = harnessOf()
    const { container } = mount(harness)
    await flush()
    fireEvent.click(groupWhere(container, 'demo').querySelector('.row-actions button') as HTMLElement)
    expect(menuItem(zh['menu.worktrees'])).toBeTruthy()
    fireEvent.click(menuItem(zh['menu.worktrees']) as HTMLElement)
    await flush()
    const listed = callsOf(harness, 'listWorktrees')
    expect(listed).toHaveLength(1)
    expect(listed[0]?.args[0]).toEqual({ repo: 'D:/demo' })
    expect(panel()).not.toBeNull()
  })

  test('清单把「分支 · 提交 · 脏 · 会话数」摆在一行', async () => {
    const harness = harnessOf()
    const { container } = mount(harness)
    await flush()
    await openPanel(container)
    const rows = treeRows()
    expect(rows).toHaveLength(2)
    // 主标题是分支名，不是目录名：同一个仓库下的树目录名都一样，拿它当标题分不开。
    expect(textOf(rows[0]!.querySelector('.worktree-name'))).toBe('feat/x')
    expect(textOf(rows[0]!)).toContain('7393aa5')
    expect(textOf(rows[0]!)).toContain(zh['worktree.sessionCount'].replace('{count}', '1'))
    // 第二棵：没有分支名要给「游离 HEAD」，脏要说出来。
    expect(textOf(rows[1]!.querySelector('.worktree-name'))).toBe(zh['worktree.detached'])
    expect(textOf(rows[1]!)).toContain(zh['worktree.dirty'])
    // 目录名退到第二行开头（顶上已经写过仓库名，这里是「这一棵」的标识）。
    expect(textOf(rows[1]!.querySelector('.worktree-meta')).startsWith('demo')).toBe(true)
  })

  test('一棵都没有时给空态，并说清怎么建', async () => {
    const harness = harnessOf({ replies: { listWorktrees: [] } })
    const { container } = mount(harness)
    await flush()
    await openPanel(container)
    expect(treeRows()).toHaveLength(0)
    expect(textOf(panel())).toContain(zh['worktree.empty'])
  })

  test('读清单失败：弹窗收起，用 Toast 说原因', async () => {
    const harness = harnessOf({ replies: { listWorktrees: new Error('宿主没装工作树插件') } })
    const { container } = mount(harness)
    await flush()
    await openPanel(container)
    expect(panel()).toBeNull()
    expect(toastText()).toContain('宿主没装工作树插件')
  })

  test('按 Esc 收起弹窗（和点遮罩同一个结果）', async () => {
    const harness = harnessOf()
    const { container } = mount(harness)
    await flush()
    await openPanel(container)
    expect(panel()).not.toBeNull()
    fireEvent.keyDown(document, { key: 'Escape' })
    await flush()
    expect(panel()).toBeNull()
  })

  test('点「打开」切到那棵树的会话，弹窗收起', async () => {
    const harness = harnessOf()
    const { container } = mount(harness)
    await flush()
    await openPanel(container)
    const openBtn = [...(treeRows()[0]?.querySelectorAll('.worktree-act') ?? [])].find(
      (button) => textOf(button).trim() === zh['worktree.openSession'],
    ) as HTMLElement | undefined
    if (openBtn === undefined) throw new Error('第一行没有「打开」')
    fireEvent.click(openBtn)
    await flush()
    expect(panel()).toBeNull()
    const opened = callsOf(harness, 'openSession')
    expect(opened).toHaveLength(1)
    expect(opened[0]?.args[0]).toBe('D:/demo/a.jsonl')
  })

  test('删除要先确认；确认后把 force 一起交给宿主，并重读清单', async () => {
    const harness = harnessOf()
    const { container } = mount(harness)
    await flush()
    await openPanel(container)
    // 第一次不确认：什么都不该发生。
    fireEvent.click(treeRows()[1]!.querySelector('.worktree-act.danger') as HTMLElement)
    await flush()
    fireEvent.click(document.querySelector('.dsc-confirm [data-variant="secondary"]') as HTMLElement)
    await flush()
    expect(callsOf(harness, 'removeWorktree')).toHaveLength(0)

    fireEvent.click(treeRows()[1]!.querySelector('.worktree-act.danger') as HTMLElement)
    await flush()
    // 脏树要在确认框里把「改动会丢」说清楚。
    expect(textOf(document.querySelector('.dsc-confirm'))).toContain(zh['worktree.removeDirtyDetail'])
    fireEvent.click(confirmProceed())
    await flush()
    const removed = callsOf(harness, 'removeWorktree')
    expect(removed).toHaveLength(1)
    expect(removed[0]?.args[0]).toEqual({ path: 'D:/home/worktrees/cd34/demo', repo: 'D:/demo', force: true })
    expect(callsOf(harness, 'listWorktrees')).toHaveLength(2)
    expect(toastText()).toContain(zh['worktree.removeDone'])
  })

  test('宿主拒删（比如会话还在跑）：弹窗留着，把原因说给用户', async () => {
    const harness = harnessOf({ replies: { removeWorktree: new Error('还有 1 条会话正在使用这棵工作树') } })
    const { container } = mount(harness)
    await flush()
    await openPanel(container)
    fireEvent.click(treeRows()[0]!.querySelector('.worktree-act.danger') as HTMLElement)
    await flush()
    fireEvent.click(confirmProceed())
    await flush()
    expect(panel()).not.toBeNull()
    expect(toastText()).toContain('还有 1 条会话正在使用这棵工作树')
    // 失败之后要能再点：busy 必须清掉。
    expect((treeRows()[0]!.querySelector('.worktree-act.danger') as HTMLButtonElement).disabled).toBe(false)
  })

  test('F-33：删除确认带会话保留提示与终端提醒；确认无改动时不传 force', async () => {
    const harness = harnessOf()
    const { container } = mount(harness)
    await flush()
    await openPanel(container)
    fireEvent.click(treeRows()[0]!.querySelector('.worktree-act.danger') as HTMLElement)
    await flush()
    const confirmText = textOf(document.querySelector('.dsc-confirm'))
    expect(confirmText).toContain(zh['worktree.removeSessionsDetail'].replace('{count}', '1'))
    expect(confirmText).toContain(zh['worktree.removeTerminalsDetail'])
    fireEvent.click(confirmProceed())
    await flush()
    const removed = callsOf(harness, 'removeWorktree')
    expect(removed).toHaveLength(1)
    expect(removed[0]?.args[0]).toEqual({ path: 'D:/home/worktrees/ab12/demo', repo: 'D:/demo' })
  })

  test('F-33/F-37：源仓库已删时有未归档会话禁用删除；只有归档会话时可用且确认说明会话保留', async () => {
    const blocked = {
      ...TWO_TREES[0]!,
      path: 'D:/home/worktrees/aa11/demo',
      sourceMissing: true,
      sessions: ['D:/demo/a.jsonl'],
      activeSessionCount: 1,
    }
    const first = harnessOf({ replies: { listWorktrees: [blocked] } })
    const firstPage = mount(first)
    await flush()
    await openPanel(firstPage.container)
    const disabledDelete = treeRows()[0]!.querySelector('.worktree-act.danger') as HTMLButtonElement
    expect(disabledDelete.disabled).toBe(true)
    expect(disabledDelete.title).toBe(zh['worktree.deleteBlockedSessions'])
    cleanup()
    document.body.innerHTML = ''

    const onlyArchived = {
      ...TWO_TREES[0]!,
      path: 'D:/home/worktrees/aa12/demo',
      sourceMissing: true,
      sessions: ['D:/demo/a-old.jsonl'],
      activeSessionCount: 0,
    }
    const second = harnessOf({ replies: { listWorktrees: [onlyArchived] } })
    const secondPage = mount(second)
    await flush()
    await openPanel(secondPage.container)
    const enabledDelete = treeRows()[0]!.querySelector('.worktree-act.danger') as HTMLButtonElement
    expect(enabledDelete.disabled).toBe(false)
    fireEvent.click(enabledDelete)
    await flush()
    expect(textOf(document.querySelector('.dsc-confirm'))).toContain(zh['worktree.removeSourceDetail'])
    expect(textOf(document.querySelector('.dsc-confirm'))).toContain(
      zh['worktree.removeSessionsDetail'].replace('{count}', '1'),
    )
    fireEvent.click(confirmProceed())
    await flush()
    expect(callsOf(second, 'removeWorktree')[0]?.args[0]).toEqual({
      path: 'D:/home/worktrees/aa12/demo',
      repo: 'D:/demo',
    })
  })

  test('F-12：dirty=null 显示无法读取改动；确认后按强制删除传 force', async () => {
    const unknown = {
      ...TWO_TREES[0]!,
      path: 'D:/home/worktrees/ab12/unknown',
      dirty: null,
      sessions: [] as string[],
    }
    const harness = harnessOf({ replies: { listWorktrees: [unknown] } })
    const { container } = mount(harness)
    await flush()
    await openPanel(container)
    expect(textOf(treeRows()[0])).toContain(zh['worktree.dirtyUnknown'])
    fireEvent.click(treeRows()[0]!.querySelector('.worktree-act.danger') as HTMLElement)
    await flush()
    expect(textOf(document.querySelector('.dsc-confirm'))).toContain(zh['worktree.removeDirtyUnknownDetail'])
    fireEvent.click(confirmProceed())
    await flush()
    expect(callsOf(harness, 'removeWorktree')[0]?.args[0]).toEqual({
      path: 'D:/home/worktrees/ab12/unknown',
      repo: 'D:/demo',
      force: true,
    })
  })

  test('F-29：列表与删除 RPC 带足超时（list 60–120 秒、remove ≥5 分钟）', async () => {
    const harness = harnessOf()
    const { container } = mount(harness)
    await flush()
    await openPanel(container)
    const listTimeout = (callsOf(harness, 'listWorktrees')[0]?.options as { timeoutMs?: number } | undefined)?.timeoutMs
    expect(listTimeout).toBeGreaterThanOrEqual(60_000)
    expect(listTimeout).toBeLessThanOrEqual(120_000)
    fireEvent.click(treeRows()[0]!.querySelector('.worktree-act.danger') as HTMLElement)
    await flush()
    fireEvent.click(confirmProceed())
    await flush()
    const removeTimeout = (callsOf(harness, 'removeWorktree')[0]?.options as { timeoutMs?: number } | undefined)?.timeoutMs
    expect(removeTimeout).toBeGreaterThanOrEqual(5 * 60_000)
  })

  test('F-32：旧弹窗的迟到回包 / 失败不覆盖也不关掉新弹窗', async () => {
    const harness = harnessOf()
    const originalInvoke = harness.channel.invoke.bind(harness.channel)
    const pending: Array<{ resolve: (rows: unknown) => void; reject: (reason: unknown) => void }> = []
    harness.channel.invoke = (<T,>(method: string, args: unknown[] = [], options?: unknown): Promise<T> => {
      if (method === 'listWorktrees') {
        return new Promise<T>((resolve, reject) => {
          pending.push({ resolve: (rows) => resolve(rows as T), reject })
        })
      }
      return originalInvoke<T>(method, args, options as never)
    }) as HostChannel['invoke']
    const { container } = mount(harness)
    await flush()
    await openPanel(container)
    expect(pending).toHaveLength(1)
    fireEvent.keyDown(document, { key: 'Escape' })
    await flush()
    expect(panel()).toBeNull()
    await openPanel(container)
    expect(pending).toHaveLength(2)

    // 旧请求迟到成功：不能把旧列表写进新弹窗（新弹窗仍在读取态）。
    pending[0]!.resolve([{ ...TWO_TREES[0]!, branch: 'old-branch' }])
    await flush()
    expect(panel()).not.toBeNull()
    expect(textOf(panel())).toContain(zh['worktree.loading'])
    expect(textOf(panel())).not.toContain('old-branch')

    // 新请求成功：列表正常显示。
    pending[1]!.resolve([{ ...TWO_TREES[0]!, branch: 'new-branch' }])
    await flush()
    expect(treeRows()).toHaveLength(1)
    expect(textOf(panel())).toContain('new-branch')

    // 再开一轮：旧请求失败不能关掉新弹窗，也不能弹 Toast。
    fireEvent.keyDown(document, { key: 'Escape' })
    await flush()
    await openPanel(container)
    await flush()
    fireEvent.keyDown(document, { key: 'Escape' })
    await flush()
    await openPanel(container)
    expect(pending).toHaveLength(4)
    pending[3]!.resolve(TWO_TREES)
    await flush()
    expect(panel()).not.toBeNull()
    pending[2]!.reject(new Error('旧请求失败'))
    await flush()
    expect(panel()).not.toBeNull()
    expect(toastText()).not.toContain('旧请求失败')
    expect(treeRows().length).toBeGreaterThan(0)
  })

  test('F-32：删除后清单重读完成前 busy 不清（删除按钮保持禁用，不能并发重读）', async () => {
    const harness = harnessOf()
    const originalInvoke = harness.channel.invoke.bind(harness.channel)
    let listCount = 0
    const deferred: { resolve?: (rows: unknown) => void } = {}
    harness.channel.invoke = (<T,>(method: string, args: unknown[] = [], options?: unknown): Promise<T> => {
      if (method === 'listWorktrees') {
        listCount += 1
        if (listCount >= 2) {
          return new Promise<T>((resolve) => {
            deferred.resolve = (rows) => resolve(rows as T)
          })
        }
      }
      return originalInvoke<T>(method, args, options as never)
    }) as HostChannel['invoke']
    const { container } = mount(harness)
    await flush()
    await openPanel(container)
    fireEvent.click(treeRows()[0]!.querySelector('.worktree-act.danger') as HTMLElement)
    await flush()
    fireEvent.click(confirmProceed())
    await flush()
    // 第二次 listWorktrees 还没回来：busy 还在，删除按钮禁用。
    expect((treeRows()[0]!.querySelector('.worktree-act.danger') as HTMLButtonElement).disabled).toBe(true)
    await act(async () => {
      deferred.resolve?.(TWO_TREES)
      await Promise.resolve()
    })
    await flush()
    expect((treeRows()[0]!.querySelector('.worktree-act.danger') as HTMLButtonElement).disabled).toBe(false)
  })
})
