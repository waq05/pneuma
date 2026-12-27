/**
 * 设置 → 工作树页（ui 层，真渲染）：全局列表、按仓库分组、逐棵测量、筛选、打开会话、
 * 删除确认与失效记录清理（对齐 ZCode Settings › Worktrees 的条目）。
 *
 * 假宿主通道只答工作树页会问的几个方法；`measureWorktree` 按路径返回占用，并记录调用
 * 顺序用于断言「逐个算」（同一时刻只算一棵、算完一棵再算下一棵）。
 *
 * @module dsc-ui-settings/ui/worktrees.spec
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { RuntimeProvider, type HostChannel } from '@dsc/ui-runtime'
import type {
  HostSnapshot,
  ManagedWorktreeView,
  SessionSummary,
  WorktreeCreationView,
  WorktreeUsageView,
} from '@dsc/ui'
import { WorktreesGroup } from './worktrees.js'
import zh from '../locale/ui.zh.json'

const SESSIONS: SessionSummary[] = [
  {
    id: 'D:/demo/a.jsonl',
    cwd: 'D:/home/worktrees/ab12/demo',
    createdAt: 1,
    updatedAt: 1,
    title: '修登录跳转',
  },
  {
    id: 'D:/demo/a-fork.jsonl',
    cwd: 'D:/home/worktrees/ab12/demo',
    createdAt: 2,
    updatedAt: 2,
    title: '分叉会话',
  },
  {
    id: 'D:/demo/a-old.jsonl',
    cwd: 'D:/home/worktrees/ab12/demo',
    createdAt: 3,
    updatedAt: 3,
    title: '旧会话',
    archivedAt: 5,
  },
]

const TREES: ManagedWorktreeView[] = [
  {
    path: 'D:/home/worktrees/ab12/demo',
    bucket: 'ab12',
    name: 'demo',
    repo: 'D:/demo',
    head: '7393aa5',
    commitSubject: 'Fix login redirect',
    branch: 'feat/x',
    dirty: false,
    missing: false,
    sourceMissing: false,
    createdAt: Date.now() - 3 * 3600_000,
    sessions: ['D:/demo/a.jsonl'],
  },
  {
    path: 'D:/home/worktrees/cd34/demo',
    bucket: 'cd34',
    name: 'demo',
    repo: 'D:/demo',
    head: '1111111',
    commitSubject: 'Initial commit',
    branch: null,
    dirty: true,
    missing: false,
    sourceMissing: false,
    createdAt: Date.now() - 26 * 3600_000,
    sessions: [],
  },
  {
    path: 'D:/home/worktrees/ef56/other',
    bucket: 'ef56',
    name: 'other',
    repo: 'D:/other',
    head: '',
    commitSubject: '',
    branch: null,
    dirty: false,
    missing: true,
    sourceMissing: false,
    createdAt: null,
    sessions: [],
  },
]

interface Recorded {
  method: string
  args: unknown[]
  options?: unknown
}

interface HarnessOptions {
  trees?: ManagedWorktreeView[]
  listError?: Error
  removeError?: Error
  measure?: (path: string) => Promise<WorktreeUsageView | null>
  firstListError?: boolean
  creations?: WorktreeCreationView[]
  /** true = openSession 正常 resolve 但快照不切会话（F-35：不能假称打开成功）。 */
  openSessionStays?: boolean
}

function harnessOf(options: HarnessOptions = {}): {
  channel: HostChannel
  calls: Recorded[]
  onClose: ReturnType<typeof vi.fn<() => void>>
} {
  const calls: Recorded[] = []
  const onClose = vi.fn<() => void>()
  const state = { failNextList: options.firstListError === true }
  const trees = options.trees ?? TREES
  const statusState: { sessionPath?: string } = {}
  const listeners = new Set<() => void>()
  const notify = (): void => {
    for (const listener of [...listeners]) listener()
  }
  const snapshot = {
    sessions: SESSIONS,
    status: statusState,
    surfaces:
      options.creations === undefined
        ? {}
        : { worktree: { creations: options.creations } },
  } as unknown as HostSnapshot
  const channel: HostChannel = {
    getSnapshot: () => snapshot,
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
    invoke: (<T,>(method: string, args: unknown[] = [], invokeOptions?: unknown): Promise<T> => {
      calls.push({ method, args, ...(invokeOptions === undefined ? {} : { options: invokeOptions }) })
      if (method === 'listWorktrees') {
        if (options.listError !== undefined) return Promise.reject(options.listError) as Promise<T>
        if (state.failNextList) {
          state.failNextList = false
          return Promise.reject(new Error('第一次读失败')) as Promise<T>
        }
        // 与真实 RPC 一样每次返回新对象：同一数组引用会让 React 状态比较误判「没变」。
        return Promise.resolve(trees.map((item) => ({ ...item })) as unknown as T)
      }
      if (method === 'measureWorktree') {
        const path = String((args[0] as { path?: unknown } | undefined)?.path ?? '')
        if (options.measure !== undefined) return options.measure(path) as Promise<T>
        const bytes = path.includes('ab12') ? 1024 : 2048
        return Promise.resolve({ bytes, modifiedAt: Date.now() - 60_000 } as T)
      }
      if (method === 'removeWorktree') {
        if (options.removeError !== undefined) return Promise.reject(options.removeError) as Promise<T>
        return Promise.resolve(undefined as T)
      }
      if (method === 'openSession') {
        if (options.openSessionStays !== true) {
          statusState.sessionPath = String(args[0] ?? '')
          notify()
        }
        return Promise.resolve(undefined as T)
      }
      return Promise.resolve({ ok: true } as T)
    }) as HostChannel['invoke'],
    reconnect: () => undefined,
    close: () => undefined,
  }
  return { channel, calls, onClose }
}

const flush = (): Promise<void> =>
  act(async () => {
    for (let index = 0; index < 16; index += 1) await Promise.resolve()
  })

const callsOf = (calls: Recorded[], method: string): Recorded[] =>
  calls.filter((call) => call.method === method)

const buttonByText = (root: ParentNode, text: string): HTMLElement | undefined =>
  [...root.querySelectorAll('button')].find((button) => button.textContent?.trim() === text) as
    | HTMLElement
    | undefined

beforeEach(() => {
  document.body.innerHTML = ''
  ;(Element.prototype as unknown as { scrollIntoView: (arg?: unknown) => void }).scrollIntoView = () => undefined
})

afterEach(() => {
  cleanup()
  document.querySelectorAll('.dsc-confirm').forEach((node) => node.remove())
  vi.restoreAllMocks()
})

async function mount(harness: ReturnType<typeof harnessOf>): Promise<ReturnType<typeof render>> {
  const page = render(
    <RuntimeProvider channel={harness.channel}>
      <WorktreesGroup onClose={harness.onClose} />
    </RuntimeProvider>,
  )
  await flush()
  return page
}

describe('设置 → 工作树', () => {
  test('按源仓库分组列出所有受管工作树，逐棵计算占用并合计；分支行带提交说明', async () => {
    const harness = harnessOf()
    const { container } = await mount(harness)
    expect(callsOf(harness.calls, 'listWorktrees')[0]?.args[0]).toEqual({})

    await waitFor(() => {
      expect(container.querySelectorAll('.worktrees-group')).toHaveLength(2)
    })
    const groups = [...container.querySelectorAll('.worktrees-group')].map((node) => node.textContent ?? '')
    const demoGroup = groups.find((text) => text.includes('demo') && text.includes('修登录跳转'))
    expect(demoGroup).toBeDefined()
    expect(demoGroup).toContain('feat/x')
    expect(demoGroup).toContain('Fix login redirect')
    expect(demoGroup).toContain('有改动')
    expect(demoGroup).toContain('无会话')
    expect(groups.find((text) => text.includes('other'))).toContain('目录缺失')

    // 逐棵算：缺失目录那棵不调 measure（没有目录可算）。
    await waitFor(() => {
      expect(container.querySelector('.worktrees-summary')?.textContent).toContain('3 个')
    })
    const measuredPaths = callsOf(harness.calls, 'measureWorktree').map(
      (call) => (call.args[0] as { path?: string } | undefined)?.path,
    )
    expect(measuredPaths).toEqual(['D:/home/worktrees/ab12/demo', 'D:/home/worktrees/cd34/demo'])
    await waitFor(() => {
      expect(container.textContent).toContain('约')
    })
    expect(container.querySelector('.worktrees-summary')?.textContent).toContain('3 个')
  })

  test('筛选下拉只显示所选源仓库的条目；刷新后该仓库没了显示「这个仓库没有工作树」', async () => {
    const trees = TREES.map((item) => ({ ...item }))
    const harness = harnessOf({ trees })
    const { container } = await mount(harness)
    await waitFor(() => expect(container.querySelectorAll('.worktrees-group')).toHaveLength(2))
    fireEvent.click(container.querySelector('.worktrees-filter') as HTMLElement)
    const options = [...document.querySelectorAll('.select-opt')] as HTMLElement[]
    const other = options.find((node) => node.textContent?.trim() === 'other')
    expect(other).toBeDefined()
    fireEvent.click(other as HTMLElement)
    await flush()
    const visibleGroups = container.querySelectorAll('.worktrees-group')
    expect(visibleGroups).toHaveLength(1)
    expect(visibleGroups[0]?.textContent).toContain('other')

    // 这个仓库的工作树在刷新后消失：筛选保留，给出筛选空态。
    trees.splice(2, 1)
    fireEvent.click(buttonByText(container, zh['settings.worktrees.refresh']) as HTMLElement)
    await waitFor(() =>
      expect(container.textContent).toContain(zh['settings.worktrees.emptyFiltered']),
    )
  })

  test('一棵都没有时给空态且不显示筛选；读取失败显示原因与重试', async () => {
    const empty = harnessOf({ trees: [] })
    const page = await mount(empty)
    await waitFor(() => expect(page.container.textContent).toContain(zh['settings.worktrees.emptyTitle']))
    expect(page.container.querySelector('.worktrees-filter')).toBeNull()
    cleanup()

    const failing = harnessOf({ firstListError: true })
    const retryPage = await mount(failing)
    await waitFor(() => expect(retryPage.container.textContent).toContain(zh['settings.worktrees.loadFailed'].replace('{message}', '第一次读失败')))
    const retry = buttonByText(retryPage.container, zh['settings.worktrees.retry'])
    expect(retry).toBeDefined()
    fireEvent.click(retry as HTMLElement)
    await waitFor(() => expect(callsOf(failing.calls, 'listWorktrees')).toHaveLength(2))
    await waitFor(() => expect(retryPage.container.querySelectorAll('.worktrees-group')).toHaveLength(2))
  })

  test('删除要确认：说明包含目录与丢弃改动两段，确认后把 repo 与 force 交给宿主并重读；失败把原因留在该行', async () => {
    const harness = harnessOf()
    const { container } = await mount(harness)
    await waitFor(() => expect(container.querySelectorAll('.worktrees-row')).toHaveLength(3))
    const dirtyRow = [...container.querySelectorAll('.worktrees-row')].find((row) =>
      row.textContent?.includes('有改动'),
    ) as HTMLElement
    const deleteButton = dirtyRow.querySelector('.text-btn.danger') as HTMLElement
    fireEvent.click(deleteButton)
    await waitFor(() => expect(document.querySelector('.dsc-confirm')).not.toBeNull())
    expect(document.querySelector('.dsc-confirm__detail')?.textContent).toBe(
      `${zh['settings.worktrees.removeDetail'].replace('{path}', 'D:/home/worktrees/cd34/demo')}\n${zh['settings.worktrees.removeDirtyDetail']}\n${zh['settings.worktrees.removeTerminalsDetail']}`,
    )
    // 无会话的脏工作树不写「会话会保留」那一行。
    // 确认按钮是页脚最后一个按钮（取消在前面）。
    const buttons = [...document.querySelectorAll('.dsc-confirm__actions button')] as HTMLElement[]
    fireEvent.click(buttons.at(-1) as HTMLElement)
    await waitFor(() => expect(callsOf(harness.calls, 'removeWorktree')).toHaveLength(1))
    expect(callsOf(harness.calls, 'removeWorktree')[0]?.args[0]).toEqual({
      path: 'D:/home/worktrees/cd34/demo',
      repo: 'D:/demo',
      force: true,
    })
    await waitFor(() => expect(callsOf(harness.calls, 'listWorktrees')).toHaveLength(2))
    expect(container.textContent).toContain(zh['settings.worktrees.removeDone'])
  })

  test('宿主拒删：错误留在该行，不收起列表', async () => {
    const harness = harnessOf({ removeError: new Error('这棵工作树里还有 1 个终端开着') })
    const { container } = await mount(harness)
    await waitFor(() => expect(container.querySelectorAll('.worktrees-row')).toHaveLength(3))
    const row = container.querySelector('.worktrees-row') as HTMLElement
    fireEvent.click(row.querySelector('.text-btn.danger') as HTMLElement)
    await waitFor(() => expect(document.querySelector('.dsc-confirm')).not.toBeNull())
    const buttons = [...document.querySelectorAll('.dsc-confirm__actions button')] as HTMLElement[]
    fireEvent.click(buttons.at(-1) as HTMLElement)
    await waitFor(() => {
      expect(container.querySelector('.worktrees-row-error')?.textContent).toContain('终端开着')
    })
  })

  test('目录缺失的条目给「移除记录」：直接清失效记录，不弹确认、不传 force，失败留在该行', async () => {
    const harness = harnessOf()
    const { container } = await mount(harness)
    await waitFor(() => expect(container.querySelectorAll('.worktrees-row')).toHaveLength(3))
    const missingRow = [...container.querySelectorAll('.worktrees-row')].find((row) =>
      row.textContent?.includes('目录缺失'),
    ) as HTMLElement
    const button = buttonByText(missingRow, zh['settings.worktrees.prune'])
    expect(button).toBeDefined()
    expect(missingRow.querySelector('button[aria-label="删除"]')).toBeNull()
    fireEvent.click(button as HTMLElement)
    await waitFor(() => expect(callsOf(harness.calls, 'removeWorktree')).toHaveLength(1))
    expect(document.querySelector('.dsc-confirm')).toBeNull()
    expect(callsOf(harness.calls, 'removeWorktree')[0]?.args[0]).toEqual({
      path: 'D:/home/worktrees/ef56/other',
      repo: 'D:/other',
    })
    await waitFor(() => expect(container.textContent).toContain(zh['settings.worktrees.pruneDone']))
    await waitFor(() => expect(callsOf(harness.calls, 'listWorktrees')).toHaveLength(2))
    cleanup()

    const failing = harnessOf({ removeError: new Error('git 拒绝了') })
    const page = await mount(failing)
    await waitFor(() => expect(page.container.querySelectorAll('.worktrees-row')).toHaveLength(3))
    const failRow = [...page.container.querySelectorAll('.worktrees-row')].find((row) =>
      row.textContent?.includes('目录缺失'),
    ) as HTMLElement
    fireEvent.click(buttonByText(failRow, zh['settings.worktrees.prune']) as HTMLElement)
    await waitFor(() => {
      expect(page.container.querySelector('.worktrees-row-error')?.textContent).toContain(
        zh['settings.worktrees.pruneFailed'].replace('{message}', 'git 拒绝了'),
      )
    })
  })

  test('源仓库不存在且有会话在用：删除按钮禁用；没有会话时确认框写明无法检查改动', async () => {
    const blockedTree: ManagedWorktreeView = {
      ...TREES[2]!,
      path: 'D:/home/worktrees/aa11/orphan',
      bucket: 'aa11',
      name: 'orphan',
      repo: 'D:/gone',
      sourceMissing: true,
      sessions: ['D:/demo/a.jsonl'],
    }
    const blocked = harnessOf({ trees: [blockedTree] })
    const blockedPage = await mount(blocked)
    await waitFor(() => expect(blockedPage.container.querySelectorAll('.worktrees-row')).toHaveLength(1))
    expect(blockedPage.container.textContent).toContain(zh['settings.worktrees.statusSourceMissing'])
    const disabledDelete = blockedPage.container.querySelector(
      '.worktrees-row button[aria-label="删除"]',
    ) as HTMLButtonElement
    expect(disabledDelete.disabled).toBe(true)
    fireEvent.click(disabledDelete)
    await flush()
    expect(document.querySelector('.dsc-confirm')).toBeNull()
    cleanup()

    const allowedTree: ManagedWorktreeView = {
      ...blockedTree,
      path: 'D:/home/worktrees/aa12/orphan',
      bucket: 'aa12',
      sessions: [],
    }
    const allowed = harnessOf({ trees: [allowedTree] })
    const allowedPage = await mount(allowed)
    await waitFor(() => expect(allowedPage.container.querySelectorAll('.worktrees-row')).toHaveLength(1))
    fireEvent.click(allowedPage.container.querySelector('.worktrees-row button[aria-label="删除"]') as HTMLElement)
    await waitFor(() => expect(document.querySelector('.dsc-confirm')).not.toBeNull())
    expect(document.querySelector('.dsc-confirm__detail')?.textContent).toBe(
      `${zh['settings.worktrees.removeDetail'].replace('{path}', 'D:/home/worktrees/aa12/orphan')}\n${zh['settings.worktrees.removeSourceMissingDetail']}\n${zh['settings.worktrees.removeTerminalsDetail']}`,
    )
    const buttons = [...document.querySelectorAll('.dsc-confirm__actions button')] as HTMLElement[]
    fireEvent.click(buttons.at(-1) as HTMLElement)
    await waitFor(() => expect(callsOf(allowed.calls, 'removeWorktree')).toHaveLength(1))
    expect(callsOf(allowed.calls, 'removeWorktree')[0]?.args[0]).toEqual({
      path: 'D:/home/worktrees/aa12/orphan',
      repo: 'D:/gone',
    })
  })

  test('多条会话的工作树：标题取最早创建的那条，打开会话弹菜单并标记已归档', async () => {
    const tree: ManagedWorktreeView = {
      ...TREES[0]!,
      sessions: ['D:/demo/a-old.jsonl', 'D:/demo/a-fork.jsonl', 'D:/demo/a.jsonl'],
    }
    const harness = harnessOf({ trees: [tree] })
    const { container } = await mount(harness)
    await waitFor(() => expect(container.querySelectorAll('.worktrees-row')).toHaveLength(1))
    expect(container.querySelector('.worktrees-row-title .title')?.textContent).toBe('修登录跳转')
    const trigger = container.querySelector(
      '.worktrees-row button[aria-label="选择要打开的会话"]',
    ) as HTMLElement
    expect(trigger).not.toBeNull()
    fireEvent.click(trigger)
    const items = [...container.querySelectorAll('.worktrees-session-menu .menu-item')] as HTMLElement[]
    expect(items).toHaveLength(3)
    const archived = items.find((item) => item.textContent?.includes('旧会话'))
    expect(archived?.textContent).toContain(zh['settings.worktrees.archived'])
    // 已归档会话禁用并提示先恢复；点了不发 openSession（F-35）。
    expect((archived as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(archived as HTMLElement)
    await flush()
    expect(callsOf(harness.calls, 'openSession')).toHaveLength(0)
    const second = items.find((item) => item.textContent?.includes('分叉会话'))
    fireEvent.click(second as HTMLElement)
    await waitFor(() => expect(callsOf(harness.calls, 'openSession')).toHaveLength(1))
    expect(callsOf(harness.calls, 'openSession')[0]?.args[0]).toBe('D:/demo/a-fork.jsonl')
    await waitFor(() => expect(harness.onClose).toHaveBeenCalledTimes(1))
  })

  test('单条会话直接点「打开会话」；「更多操作」里复制路径', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    })
    const harness = harnessOf({ trees: [TREES[0]!] })
    const { container } = await mount(harness)
    await waitFor(() => expect(container.querySelectorAll('.worktrees-row')).toHaveLength(1))
    const openButton = buttonByText(container, zh['settings.worktrees.openSession'])
    expect(openButton).toBeDefined()
    fireEvent.click(openButton as HTMLElement)
    await waitFor(() => expect(callsOf(harness.calls, 'openSession')).toHaveLength(1))
    expect(callsOf(harness.calls, 'openSession')[0]?.args[0]).toBe('D:/demo/a.jsonl')
    await waitFor(() => expect(harness.onClose).toHaveBeenCalledTimes(1))

    const more = container.querySelector(
      '.worktrees-row button[aria-label="更多操作"]',
    ) as HTMLElement
    fireEvent.click(more)
    const copy = [...container.querySelectorAll('.worktrees-pop-menu .menu-item')].find((item) =>
      item.textContent?.includes(zh['settings.worktrees.copyPath']),
    ) as HTMLElement
    expect(copy).toBeDefined()
    // 浏览器里没有原生桥，不显示「打开目录」这一项。
    expect(container.textContent).not.toContain(zh['settings.worktrees.openFolder'])
    fireEvent.click(copy)
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('D:/home/worktrees/ab12/demo'))
    await waitFor(() => expect(container.textContent).toContain(zh['settings.worktrees.pathCopied']))
  })

  test('创建中的工作树：行上显示「创建中」且不显示删除、不参与测量', async () => {
    const records: WorktreeCreationView[] = [
      {
        id: 'create-1',
        repo: 'D:/demo',
        phase: 'creating',
        worktreePath: 'D:/home/worktrees/ab12/demo',
        output: 'Creating worktree...\n',
      },
    ]
    const harness = harnessOf({ trees: [TREES[0]!], creations: records })
    const { container } = await mount(harness)
    await waitFor(() => expect(container.querySelectorAll('.worktrees-row')).toHaveLength(1))
    expect(container.textContent).toContain(zh['settings.worktrees.statusCreating'])
    expect(container.querySelector('.worktrees-row button[aria-label="删除"]')).toBeNull()
    await flush()
    expect(callsOf(harness.calls, 'measureWorktree')).toEqual([])
  })

  test('F-35：只有一条已归档会话时「打开会话」禁用并提示先恢复', async () => {
    const tree: ManagedWorktreeView = { ...TREES[0]!, sessions: ['D:/demo/a-old.jsonl'] }
    const harness = harnessOf({ trees: [tree] })
    const { container } = await mount(harness)
    await waitFor(() => expect(container.querySelectorAll('.worktrees-row')).toHaveLength(1))
    const open = buttonByText(container, zh['settings.worktrees.openSession']) as HTMLButtonElement
    expect(open.disabled).toBe(true)
    expect(open.getAttribute('data-tip')).toBe(zh['settings.worktrees.archivedRestoreFirst'])
    fireEvent.click(open)
    await flush()
    expect(callsOf(harness.calls, 'openSession')).toHaveLength(0)
    expect(harness.onClose).not.toHaveBeenCalled()
  })

  test('F-35：openSession resolve 但快照没切过去时不关设置页，行内报错', async () => {
    const harness = harnessOf({ trees: [TREES[0]!], openSessionStays: true })
    const { container } = await mount(harness)
    await waitFor(() => expect(container.querySelectorAll('.worktrees-row')).toHaveLength(1))
    fireEvent.click(buttonByText(container, zh['settings.worktrees.openSession']) as HTMLElement)
    await waitFor(() =>
      expect(container.querySelector('.worktrees-row-error')?.textContent ?? '').toContain(
        zh['settings.worktrees.openSessionNotSwitched'],
      ),
    { timeout: 3000 })
    expect(harness.onClose).not.toHaveBeenCalled()
  })

  test('F-12：dirty=null 显示「无法读取改动」，删除确认说明未知改动并按强制确认传 force', async () => {
    const tree: ManagedWorktreeView = {
      ...TREES[0]!,
      path: 'D:/home/worktrees/ab12/unknown',
      name: 'unknown',
      dirty: null,
      sessions: [],
    }
    const harness = harnessOf({ trees: [tree] })
    const { container } = await mount(harness)
    await waitFor(() => expect(container.querySelectorAll('.worktrees-row')).toHaveLength(1))
    expect(container.textContent).toContain(zh['settings.worktrees.statusDirtyUnknown'])
    fireEvent.click(container.querySelector('.worktrees-row button[aria-label="删除"]') as HTMLElement)
    await waitFor(() => expect(document.querySelector('.dsc-confirm')).not.toBeNull())
    expect(document.querySelector('.dsc-confirm__detail')?.textContent).toContain(
      zh['settings.worktrees.removeDirtyUnknownDetail'],
    )
    const buttons = [...document.querySelectorAll('.dsc-confirm__actions button')] as HTMLElement[]
    fireEvent.click(buttons.at(-1) as HTMLElement)
    await waitFor(() => expect(callsOf(harness.calls, 'removeWorktree')).toHaveLength(1))
    expect(callsOf(harness.calls, 'removeWorktree')[0]?.args[0]).toEqual({
      path: 'D:/home/worktrees/ab12/unknown',
      repo: 'D:/demo',
      force: true,
    })
  })

  test('F-37：源仓库缺失但只有归档会话（activeSessionCount=0）：删除按钮可用', async () => {
    const orphan: ManagedWorktreeView = {
      ...TREES[2]!,
      path: 'D:/home/worktrees/aa13/orphan',
      bucket: 'aa13',
      repo: 'D:/gone',
      sourceMissing: true,
      sessions: ['D:/demo/a-old.jsonl'],
      activeSessionCount: 0,
    }
    const harness = harnessOf({ trees: [orphan] })
    const { container } = await mount(harness)
    await waitFor(() => expect(container.querySelectorAll('.worktrees-row')).toHaveLength(1))
    const del = container.querySelector('.worktrees-row button[aria-label="删除"]') as HTMLButtonElement
    expect(del.disabled).toBe(false)
    fireEvent.click(del)
    await waitFor(() => expect(document.querySelector('.dsc-confirm')).not.toBeNull())
    const buttons = [...document.querySelectorAll('.dsc-confirm__actions button')] as HTMLElement[]
    fireEvent.click(buttons.at(-1) as HTMLElement)
    await waitFor(() => expect(callsOf(harness.calls, 'removeWorktree')).toHaveLength(1))
    expect(callsOf(harness.calls, 'removeWorktree')[0]?.args[0]).toEqual({
      path: 'D:/home/worktrees/aa13/orphan',
      repo: 'D:/gone',
    })
  })

  test('F-29：list / measure / remove 的 invoke 都带足超时（60–120 秒 / ≥5 分钟）', async () => {
    const harness = harnessOf()
    const { container } = await mount(harness)
    await waitFor(() => expect(callsOf(harness.calls, 'measureWorktree')).toHaveLength(2))
    const listTimeout = (callsOf(harness.calls, 'listWorktrees')[0]?.options as { timeoutMs?: number } | undefined)?.timeoutMs
    expect(listTimeout).toBeGreaterThanOrEqual(60_000)
    expect(listTimeout).toBeLessThanOrEqual(120_000)
    for (const call of callsOf(harness.calls, 'measureWorktree')) {
      const timeoutMs = (call.options as { timeoutMs?: number } | undefined)?.timeoutMs
      expect(timeoutMs).toBeGreaterThanOrEqual(60_000)
      expect(timeoutMs).toBeLessThanOrEqual(120_000)
    }
    const missingRow = [...container.querySelectorAll('.worktrees-row')].find((row) =>
      row.textContent?.includes(zh['settings.worktrees.statusMissing']),
    ) as HTMLElement
    fireEvent.click(buttonByText(missingRow, zh['settings.worktrees.prune']) as HTMLElement)
    await waitFor(() => expect(callsOf(harness.calls, 'removeWorktree')).toHaveLength(1))
    const removeTimeout = (callsOf(harness.calls, 'removeWorktree')[0]?.options as { timeoutMs?: number } | undefined)?.timeoutMs
    expect(removeTimeout).toBeGreaterThanOrEqual(5 * 60_000)
  })

  test('F-36：刷新保留在跑测量，不重复堆叠同一路径的 measureWorktree', async () => {
    const deferred: { resolve?: (value: WorktreeUsageView | null) => void } = {}
    const pending = new Promise<WorktreeUsageView | null>((resolve) => {
      deferred.resolve = resolve
    })
    const harness = harnessOf({ measure: () => pending })
    const { container } = await mount(harness)
    await waitFor(() => expect(callsOf(harness.calls, 'measureWorktree')).toHaveLength(2))
    const before = callsOf(harness.calls, 'measureWorktree').length
    const refresh = buttonByText(container, zh['settings.worktrees.refresh']) as HTMLElement
    fireEvent.click(refresh)
    await flush()
    fireEvent.click(refresh)
    await flush()
    expect(callsOf(harness.calls, 'measureWorktree')).toHaveLength(before)
    await act(async () => {
      deferred.resolve?.({ bytes: 100, modifiedAt: 1 })
      await Promise.resolve()
    })
    await waitFor(() => expect(container.textContent).toContain('100 B'))
    expect(callsOf(harness.calls, 'measureWorktree')).toHaveLength(before)
  })
})
