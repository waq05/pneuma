/**
 * 输入区 `+`「添加」菜单的交互与纯逻辑测试。
 *
 * 两段：
 *   - 纯逻辑：会话提及的 canonical 文本、光标处插入（替换选区）、文件/会话/技能筛选排序、
 *     分组条件（严格空草稿才有目标/工作流、有模式才有计划、有工具才有绘图、空分组隐藏）；
 *   - 真渲染：点击 `+` 打开菜单、列表内容、点击条目插入文本并关闭、方向键 + 回车选中、
 *     Esc / 遮罩关闭、计划模式调用 `setMode`、附件行点开隐藏文件选择器。
 *
 * @module dsc-ui-composer/ui/add-menu.spec
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import type { ComponentType } from 'react'
import { RuntimeProvider, type HostChannel } from '@dsc/ui-runtime'
import type { HostSnapshot, SessionSummary, UiPluginApi } from '@dsc/ui'
import plugin from './ui.js'
import {
  ADD_FILE_LIMIT,
  applyAddRow,
  buildAddSections,
  insertIntoDraft,
  pickAddFiles,
  pickAddSessions,
  pickAddSkills,
  sessionMentionOf,
  sessionUuidOf,
  type AddMenuInput,
} from './add-menu.js'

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

const SESSION_PATH = 'C:/repo/current.jsonl'
let harnessSeq = 0
const OTHER_ID = '0f8fad5b-d9cb-469f-a165-70867728950e'

function summary(over: Partial<SessionSummary> & { id: string }): SessionSummary {
  return {
    cwd: 'C:/repo',
    createdAt: 1,
    updatedAt: 1,
    ...over,
  }
}

const baseInput = (over: Partial<AddMenuInput> = {}): AddMenuInput => ({
  text: '',
  commands: [
    { name: 'goal', args: '<目标>', description: '目标', duringTask: 'allow' },
    { name: 'workflow', args: '[目标]', description: '工作流', duringTask: 'deny' },
  ],
  skills: [{ name: 'alpha', description: 'Alpha 技能', enabled: true, userInvocable: true }],
  skillsLoading: false,
  skillsError: null,
  tools: [{ name: 'generate_image' }],
  files: ['README.md', 'src/a.ts'],
  filesLoading: false,
  filesError: null,
  sessions: [
    summary({ id: SESSION_PATH, title: '当前会话', lastTurnAt: 100 }),
    summary({ id: `C:/repo/${OTHER_ID}.jsonl`, title: '旧会话', lastTurnAt: 50 }),
    summary({ id: 'C:/repo/archived.jsonl', title: '归档会话', archivedAt: 60 }),
  ],
  sessionsLoading: false,
  currentSessionPath: SESSION_PATH,
  mode: 'build',
  ...over,
})

interface HarnessOptions {
  commands?: Array<{ name: string; args?: string; description?: string; duringTask?: string }>
  skills?: Array<Record<string, unknown>>
  tools?: Array<{ name: string }>
  files?: string[]
  sessions?: SessionSummary[]
  mode?: string
  toggleModeToPlan?: boolean
  /** true = `listUiCommands` 挂起，由测试调 `resolveCommands`（钉住异步分组到达后的高亮）。 */
  deferCommands?: boolean
}

interface Harness {
  channel: HostChannel
  calls: Array<{ method: string; args: unknown[] }>
  resolveCommands: ((list: unknown[]) => void) | null
}

function harnessOf(options: HarnessOptions = {}): Harness {
  const calls: Array<{ method: string; args: unknown[] }> = []
  harnessSeq += 1
  const sessionPath = `C:/repo/current-${String(harnessSeq)}.jsonl`
  const sessions = options.sessions ?? [
    summary({ id: sessionPath, title: '当前会话', lastTurnAt: 100 }),
    summary({ id: `C:/repo/${OTHER_ID}.jsonl`, title: '旧会话', lastTurnAt: 50 }),
    summary({ id: 'C:/repo/archived.jsonl', title: '归档会话', archivedAt: 60 }),
  ]
  const snapshot = {
    sessions,
    sessionsLoading: false,
    queued: [],
    notices: [],
    status: {
      cwd: 'C:/repo',
      sessionPath,
      turnState: 'idle',
      inboxCount: 0,
      model: '',
      provider: '',
      effort: 'default',
    },
    surfaces: {
      permissionPresets: { options: [], current: 'custom' },
      git: { repo: false, branch: '', detached: false, dirtyFileCount: 0 },
      ...(options.mode === undefined
        ? {}
        : { mode: { current: options.mode, options: [] } }),
    },
  } as unknown as HostSnapshot
  const harness: Harness = { channel: undefined as unknown as HostChannel, calls, resolveCommands: null }
  const channel: HostChannel = {
    getSnapshot: () => snapshot,
    getHello: () => null,
    getStatus: () => 'open',
    getHostError: () => null,
    getPluginsFrame: () => null,
    onPlugins: () => () => undefined,
    onAsk: () => () => undefined,
    subscribe: () => () => undefined,
    invoke: (<T,>(method: string, args: unknown[] = []): Promise<T> => {
      calls.push({ method, args })
      if (method === 'listUiCommands') {
        if (options.deferCommands === true) {
          return new Promise<T>((resolve) => {
            harness.resolveCommands = (list) => {
              resolve(list as unknown as T)
            }
          })
        }
        return Promise.resolve(
          (options.commands ?? [
            { name: 'goal', args: '<目标>', description: '目标', duringTask: 'allow' },
            { name: 'workflow', args: '[目标]', description: '工作流', duringTask: 'deny' },
          ]) as unknown as T,
        )
      }
      if (method === 'listSkills') {
        return Promise.resolve(
          (options.skills ?? [
            { name: 'alpha', description: 'Alpha 技能', enabled: true, userInvocable: true },
            { name: 'disabled', description: '停用', enabled: false, userInvocable: true },
            { name: 'broken', description: '有问题', enabled: true, userInvocable: true, problem: '坏' },
          ]) as unknown as T,
        )
      }
      if (method === 'listTools') {
        return Promise.resolve((options.tools ?? [{ name: 'generate_image' }]) as unknown as T)
      }
      if (method === 'dock') {
        const op = args[0]
        if (op === 'fs-roots') return Promise.resolve({ cwd: 'C:/repo', roots: [{ path: 'C:/repo', main: true }] } as unknown as T)
        if (op === 'fs-list') {
          const files = options.files ?? ['README.md', 'src/a.ts']
          const entries = files.map((file) => ({ name: file, dir: false }))
          return Promise.resolve({ entries } as unknown as T)
        }
      }
      if (method === 'setMode' && options.toggleModeToPlan === false) {
        return Promise.reject(new Error('拒绝切模式'))
      }
      return Promise.resolve({ ok: true } as T)
    }) as HostChannel['invoke'],
    reconnect: () => undefined,
    close: () => undefined,
  }
  harness.channel = channel
  return harness
}

const mount = (harness: Harness): ReturnType<typeof render> =>
  render(
    <RuntimeProvider channel={harness.channel}>
      <ComposerBox />
    </RuntimeProvider>,
  )

const textareaOf = (container: HTMLElement): HTMLTextAreaElement =>
  container.querySelector('textarea') as HTMLTextAreaElement
const plusButtonOf = (container: HTMLElement): HTMLButtonElement =>
  container.querySelector('.bar-left .icon-btn') as HTMLButtonElement
const menuOf = (container: HTMLElement): HTMLElement | null =>
  container.querySelector('.add-pop')
const rowByLabel = (container: HTMLElement, label: string): HTMLButtonElement | undefined =>
  [...container.querySelectorAll('.add-item')].find(
    (node) => node.querySelector('.add-label')?.textContent === label,
  ) as HTMLButtonElement | undefined
const rowLabels = (container: HTMLElement): string[] =>
  [...container.querySelectorAll('.add-item .add-label')].map((node) => node.textContent ?? '')

const openAdd = async (container: HTMLElement): Promise<HTMLElement> => {
  fireEvent.click(plusButtonOf(container))
  await waitFor(() => expect(menuOf(container)).not.toBeNull())
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
  })
  await waitFor(() => expect(rowLabels(container)).toContain('附件'))
  return menuOf(container) as HTMLElement
}

beforeEach(() => {
  Object.defineProperty(Element.prototype, 'scrollIntoView', {
    configurable: true,
    writable: true,
    value: vi.fn(),
  })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('+ 菜单纯逻辑', () => {
  test('分组条件：严格空草稿才有目标/工作流；无命令/工具/模式时对应行隐藏', () => {
    const empty = buildAddSections(baseInput())
    expect(empty.map((section) => section.id)).toEqual(['add', 'skills', 'files', 'sessions'])
    expect(empty[0]?.rows.map((row) => row.kind)).toEqual(['attach', 'goal', 'workflow', 'plan', 'draw'])
    expect(empty[1]?.rows[0]).toMatchObject({ kind: 'skill', label: 'alpha', value: '/alpha ' })
    expect(empty[2]?.rows.map((row) => row.value)).toEqual(['@README.md ', '@src/a.ts '])
    expect(empty[3]?.rows.map((row) => row.label)).toEqual(['旧会话'])
    expect(empty[3]?.rows[0]?.value).toBe(`[#旧会话](#${OTHER_ID})`)

    const nonEmpty = buildAddSections(baseInput({ text: '已有草稿' }))
    expect(nonEmpty[0]?.rows.map((row) => row.kind)).toEqual(['attach', 'plan', 'draw'])

    const noCaps = buildAddSections(
      baseInput({ commands: null, tools: [], mode: '', skills: [], files: [], sessions: [] }),
    )
    expect(noCaps.map((section) => section.id)).toEqual(['add'])
    expect(noCaps[0]?.rows.map((row) => row.kind)).toEqual(['attach'])
  })

  test('没有 workflow 命令就不出工作流行；只有 generate_video 时绘图行换视频起始句', () => {
    const noWorkflow = buildAddSections(
      baseInput({ commands: [{ name: 'goal', args: '', description: '', duringTask: 'allow' }] }),
    )
    expect(noWorkflow[0]?.rows.map((row) => row.kind)).toEqual(['attach', 'goal', 'plan', 'draw'])

    const video = buildAddSections(baseInput({ tools: [{ name: 'generate_video' }] }))
    const draw = video[0]?.rows.find((row) => row.kind === 'draw')
    expect(draw?.label).toBe('生成视频')
    expect(draw?.value).toContain('generate_video')
  })

  test('当前模式是 plan 时计划模式行变成退出计划模式，值为 build', () => {
    const sections = buildAddSections(baseInput({ mode: 'plan' }))
    const plan = sections[0]?.rows.find((row) => row.kind === 'plan')
    expect(plan?.label).toBe('退出计划模式')
    expect(plan?.value).toBe('build')
  })

  test('技能过滤启停/可调用/有问题；文件按字典序截前 10；会话排除当前与归档并按最近排序', () => {
    const skills = pickAddSkills([
      { name: 'b', description: '', enabled: true, userInvocable: true },
      { name: 'a', description: '', enabled: true, userInvocable: true },
      { name: 'off', description: '', enabled: false, userInvocable: true },
      { name: 'modelOnly', description: '', enabled: true, userInvocable: false },
      { name: 'bad', description: '', enabled: true, userInvocable: true, problem: '坏' },
    ])
    expect(skills.map((item) => item.name)).toEqual(['a', 'b'])

    const files = Array.from({ length: 15 }, (_, index) => `f${String(index).padStart(2, '0')}.ts`)
    const pickedFiles = pickAddFiles([...files].reverse())
    expect(pickedFiles).toHaveLength(ADD_FILE_LIMIT)
    expect(pickedFiles[0]).toBe('f00.ts')

    const sessions = pickAddSessions(
      [
        summary({ id: SESSION_PATH, title: '当前', lastTurnAt: 999 }),
        summary({ id: 'C:/repo/a.jsonl', title: '新', lastTurnAt: 10, updatedAt: 10 }),
        summary({ id: 'C:/repo/b.jsonl', title: '旧', lastTurnAt: 5, updatedAt: 100 }),
        summary({ id: 'C:/repo/c.jsonl', title: '归档', updatedAt: 500, archivedAt: 1 }),
        summary({ id: 'C:/repo/d.jsonl', title: '无标题' }),
      ],
      SESSION_PATH,
    )
    expect(sessions.map((item) => item.title)).toEqual(['新', '旧', '无标题'])
  })

  test('会话提及文本：转义方括号与反斜杠、uuid 从路径取；光标插入替换选区', () => {
    expect(sessionUuidOf('C:\\repo\\sessions\\foo\\0f8fad5b-d9cb-469f-a165-70867728950e.jsonl')).toBe(
      '0f8fad5b-d9cb-469f-a165-70867728950e',
    )
    expect(sessionMentionOf({ id: `C:/repo/${OTHER_ID}.jsonl`, title: 'a[1]\\b' })).toBe(
      `[#a\\[1\\]\\\\b](#${OTHER_ID})`,
    )
    expect(insertIntoDraft('hello world', 6, 11, '@README.md ')).toEqual({
      value: 'hello @README.md ',
      caret: 17,
    })
    expect(insertIntoDraft('abc', -5, 999, '/x ')).toEqual({ value: '/x ', caret: 3 })
    expect(insertIntoDraft('abc', 1, 1, '/goal ')).toEqual({ value: 'a/goal bc', caret: 7 })
  })

  test('applyAddRow：草稿非空选技能插到行首，其余行仍按打开时的选区插入（F-10）', () => {
    expect(applyAddRow({ kind: 'skill', value: '/alpha ' }, '看看 ', { start: 3, end: 3 })).toEqual({
      value: '/alpha 看看 ',
      caret: 7,
    })
    expect(applyAddRow({ kind: 'skill', value: '/alpha ' }, '', { start: 0, end: 0 })).toEqual({
      value: '/alpha ',
      caret: 7,
    })
    expect(applyAddRow({ kind: 'file', value: '@a.ts ' }, '看看 ', { start: 3, end: 3 })).toEqual({
      value: '看看 @a.ts ',
      caret: 9,
    })
    expect(applyAddRow({ kind: 'session', value: '[#旧](#u)' }, 'ABC', { start: 1, end: 2 })).toEqual({
      value: 'A[#旧](#u)C',
      caret: 9,
    })
  })
})

describe('+ 菜单真渲染', () => {
  test('点 + 打开菜单，列出添加 / 技能 / 文件 / 会话分组；点击工作流插入 /workflow 并关闭', async () => {
    const harness = harnessOf({ mode: 'build' })
    const { container } = mount(harness)
    const menu = await openAdd(container)
    expect(menu.getAttribute('role')).toBe('menu')
    expect([...menu.querySelectorAll('.add-section')].map((node) => node.textContent)).toEqual([
      '添加',
      '技能',
      '文件',
      '会话',
    ])
    expect(rowLabels(container)).toEqual(
      expect.arrayContaining(['附件', '目标', '工作流', '计划模式', '绘图', 'alpha', 'README.md', 'src/a.ts', '旧会话']),
    )
    // 当前会话与归档会话不出现；停用与有问题的技能不出现。
    expect(rowLabels(container)).not.toContain('当前会话')
    expect(rowLabels(container)).not.toContain('归档会话')
    expect(rowLabels(container)).not.toContain('disabled')
    expect(rowLabels(container)).not.toContain('broken')

    fireEvent.mouseDown(rowByLabel(container, '工作流') as HTMLElement)
    expect(menuOf(container)).toBeNull()
    expect(textareaOf(container).value).toBe('/workflow ')
  })

  test('草稿非空：目标与工作流不出现；技能插到行首，文件和会话按光标插入并保留草稿', async () => {
    const harness = harnessOf({ mode: 'build' })
    const { container } = mount(harness)
    const textarea = textareaOf(container)
    fireEvent.change(textarea, { target: { value: '看看 ', selectionStart: 3, selectionEnd: 3 } })
    const menu = await openAdd(container)
    const labels = rowLabels(container)
    expect(labels).not.toContain('目标')
    expect(labels).not.toContain('工作流')
    expect(labels).toContain('alpha')
    void menu

    fireEvent.mouseDown(rowByLabel(container, 'alpha') as HTMLElement)
    expect(textarea.value).toBe('/alpha 看看 ')
    expect(menuOf(container)).toBeNull()
  })

  test('点击文件与会话分别插入 @路径 与会话提及', async () => {
    const harness = harnessOf({ mode: undefined })
    const { container } = mount(harness)
    await openAdd(container)
    // mode 缺席时没有计划模式行。
    expect(rowLabels(container)).not.toContain('计划模式')
    fireEvent.mouseDown(rowByLabel(container, 'src/a.ts') as HTMLElement)
    expect(textareaOf(container).value).toBe('@src/a.ts ')

    await openAdd(container)
    fireEvent.mouseDown(rowByLabel(container, '旧会话') as HTMLElement)
    expect(textareaOf(container).value).toContain(`[#旧会话](#${OTHER_ID})`)
  })

  test('方向键移动高亮、Enter 选中；Esc 与遮罩点击关闭', async () => {
    const harness = harnessOf({ mode: 'build' })
    const { container } = mount(harness)
    await openAdd(container)
    const textarea = textareaOf(container)
    const activeLabel = (): string =>
      (container.querySelector('.add-item.on .add-label')?.textContent ?? '') as string
    expect(activeLabel()).toBe('附件')
    fireEvent.keyDown(textarea, { key: 'ArrowDown' })
    expect(activeLabel()).toBe('目标')
    fireEvent.keyDown(textarea, { key: 'Enter' })
    expect(textarea.value).toBe('/goal ')
    expect(menuOf(container)).toBeNull()

    await openAdd(container)
    fireEvent.keyDown(textarea, { key: 'Escape' })
    expect(menuOf(container)).toBeNull()

    await openAdd(container)
    fireEvent.click(container.querySelector('.add-pop')?.previousElementSibling as HTMLElement)
    expect(menuOf(container)).toBeNull()
  })

  test('计划模式行调用 setMode(plan)；plan 状态下改为调用 setMode(build)', async () => {
    const build = harnessOf({ mode: 'build' })
    const first = mount(build)
    await openAdd(first.container)
    fireEvent.mouseDown(rowByLabel(first.container, '计划模式') as HTMLElement)
    expect(build.calls).toContainEqual({ method: 'setMode', args: ['plan'] })
    cleanup()

    const plan = harnessOf({ mode: 'plan' })
    const second = mount(plan)
    await openAdd(second.container)
    fireEvent.mouseDown(rowByLabel(second.container, '退出计划模式') as HTMLElement)
    expect(plan.calls).toContainEqual({ method: 'setMode', args: ['build'] })
  })

  test('附件行点开隐藏文件选择器；setMode 失败把原因写到报错行', async () => {
    const harness = harnessOf({ mode: 'build' })
    const { container } = mount(harness)
    const input = container.querySelector('input[type="file"]') as HTMLInputElement
    expect(input).not.toBeNull()
    const clickSpy = vi.spyOn(input, 'click').mockImplementation(() => undefined)
    await openAdd(container)
    fireEvent.mouseDown(rowByLabel(container, '附件') as HTMLElement)
    expect(clickSpy).toHaveBeenCalledTimes(1)
    expect(menuOf(container)).toBeNull()
    cleanup()

    const failing = harnessOf({ mode: 'build', toggleModeToPlan: false })
    const mounted = mount(failing)
    await openAdd(mounted.container)
    fireEvent.mouseDown(rowByLabel(mounted.container, '计划模式') as HTMLElement)
    await act(async () => {
      await Promise.resolve()
    })
    await waitFor(() =>
      expect(mounted.container.querySelector('.shell-composer-fault')?.textContent ?? '').toContain('切换模式失败'),
    )
  })

  test('技能加载中 / 出错显示对应行；没有工具时不显示绘图', async () => {
    const noTools = harnessOf({ tools: [], mode: 'build' })
    const first = mount(noTools)
    await openAdd(first.container)
    expect(rowLabels(first.container)).not.toContain('绘图')
    cleanup()

    const failing = harnessOf({ tools: [], mode: 'build' })
    // listSkills 拒绝：用可控通道覆写。
    const baseInvoke = failing.channel.invoke
    failing.channel.invoke = (<T,>(method: string, args?: unknown[]) => {
      if (method === 'listSkills') return Promise.reject(new Error('技能目录坏了'))
      return baseInvoke<T>(method, args)
    }) as HostChannel['invoke']
    const second = mount(failing)
    await openAdd(second.container)
    await waitFor(() =>
      expect(second.container.querySelector('.add-item[data-error]')?.textContent ?? '').toContain('技能目录坏了'),
    )
  })

  test('F-10：键盘移动高亮时把高亮行滚进可视区', async () => {
    const harness = harnessOf({ mode: 'build' })
    const { container } = mount(harness)
    await openAdd(container)
    const scrollSpy = Element.prototype.scrollIntoView as unknown as ReturnType<typeof vi.fn>
    scrollSpy.mockClear()
    fireEvent.keyDown(textareaOf(container), { key: 'ArrowDown' })
    await waitFor(() => expect(scrollSpy).toHaveBeenCalledWith({ block: 'nearest' }))
  })

  test('F-10：异步命令分组到达后高亮仍停在原来那一行（按 key 不按旧下标）', async () => {
    const harness = harnessOf({ mode: 'build', deferCommands: true })
    const { container } = mount(harness)
    await openAdd(container)
    const textarea = textareaOf(container)
    // 挂起时行集是：附件、计划模式、绘图……；↓ 把高亮移到「计划模式」。
    fireEvent.keyDown(textarea, { key: 'ArrowDown' })
    const active = (): string => container.querySelector('.add-item.on .add-label')?.textContent ?? ''
    expect(active()).toBe('计划模式')

    // 命令目录到达：前面插入「目标 / 工作流」两行，旧下标 1 会漂到「目标」上。
    act(() => {
      harness.resolveCommands?.([
        { name: 'goal', args: '<目标>', description: '目标', duringTask: 'allow' },
        { name: 'workflow', args: '[目标]', description: '工作流', duringTask: 'deny' },
      ])
    })
    await waitFor(() => expect(rowLabels(container)).toContain('目标'))
    expect(active()).toBe('计划模式')
    fireEvent.keyDown(textarea, { key: 'Enter' })
    await waitFor(() => expect(harness.calls).toContainEqual({ method: 'setMode', args: ['plan'] }))
  })

  test('F-10：遮罩 / Esc / + 钮 / 选中行关闭后焦点都回到输入框', async () => {
    const harness = harnessOf({ mode: 'build' })
    const { container } = mount(harness)
    const textarea = textareaOf(container)
    await openAdd(container)
    // 焦点先被别处（例如 + 钮）拿走，再点遮罩关闭。
    plusButtonOf(container).focus()
    fireEvent.click(container.querySelector('.add-pop')?.previousElementSibling as HTMLElement)
    expect(menuOf(container)).toBeNull()
    expect(document.activeElement).toBe(textarea)

    await openAdd(container)
    plusButtonOf(container).focus()
    fireEvent.click(plusButtonOf(container))
    expect(menuOf(container)).toBeNull()
    expect(document.activeElement).toBe(textarea)

    await openAdd(container)
    plusButtonOf(container).focus()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(menuOf(container)).toBeNull()
    expect(document.activeElement).toBe(textarea)

    await openAdd(container)
    fireEvent.keyDown(textarea, { key: 'Escape' })
    expect(menuOf(container)).toBeNull()
    expect(document.activeElement).toBe(textarea)

    await openAdd(container)
    fireEvent.mouseDown(rowByLabel(container, '工作流') as HTMLElement)
    await waitFor(() => expect(textarea.value).toBe('/workflow '))
    expect(document.activeElement).toBe(textarea)
  })
})
