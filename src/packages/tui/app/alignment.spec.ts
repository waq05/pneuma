/**
 * TUI 对齐功能的组合验收（P0/P1）：选区复制、Ctrl+F 搜索、主题/键位命令、
 * Markdown 链接点击与反显、/settings 过滤纯函数。
 *
 * 只走公开入口（真 App + 假终端、真组件 + 假 stdout），不触碰系统剪贴板/浏览器。
 * 归 tui project。
 *
 * @module dsc/packages/tui/app/alignment.spec
 */
process.env.FORCE_COLOR = '3'

import { PassThrough } from 'node:stream'
import { join } from 'node:path'
import { createElement } from 'react'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import type { RuntimeSnapshot, TranscriptEntry } from '@pneuma/runtime/contract.js'
import { tempHome } from '../../../../tests/harness.js'
import { filterSettingsRows } from './settings-model.js'
import type { ClickEntry } from './click.js'
import { applyTheme, activeTheme, PALETTE } from './theme.js'

const home = tempHome('dsc-align-')
const originalDscHome = process.env.DSC_HOME
process.env.DSC_HOME = join(home.home, '.dsc')

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

async function settle(read: () => string, floorMs = 150): Promise<void> {
  const startedAt = Date.now()
  let previous = -1
  let stable = 0
  while (Date.now() < startedAt + 2_000) {
    await sleep(25)
    const length = read().length
    if (length === previous) stable += 1
    else {
      stable = 0
      previous = length
    }
    if (Date.now() - startedAt >= floorMs && stable >= 2) return
  }
}

function snapshotOf(entries: TranscriptEntry[], extra: Partial<RuntimeSnapshot> = {}): RuntimeSnapshot {
  return {
    entries,
    sessions: [],
    sessionsLoading: false,
    sessionStates: {},
    subagents: [],
    queued: [],
    notices: [],
    status: {
      turnState: 'idle',
      model: 'test-model',
      effort: 'medium',
      usage: null,
      contextWindow: 1_000_000,
      contextUsed: 0,
      contextSegments: { system: 0, prompt: 0, assistant: 0, thinking: 0, tools: 0 },
      progress: { turns: 0, steps: 0 },
      sessionId: '/w/s.jsonl',
      cwd: '/w',
    },
    surfaces: {
      pendingApproval: null,
      pendingQuestion: null,
      pendingPlan: null,
      goal: null,
      todos: { total: 0, done: 0, active: null },
      mode: { options: [{ id: 'build', label: '执行' }], current: 'build' },
      policy: { options: [{ id: 'default', label: '标准' }], current: 'default' },
    },
    ...extra,
  } as unknown as RuntimeSnapshot
}

interface AppHandle {
  press: (keys: string) => Promise<string>
  frame: () => string
  raw: () => string
  snapshot: () => RuntimeSnapshot
  calls: { removed: number[]; steer: number[]; edited: Array<[number, string]> }
  unmount: () => void
}

async function mountApp(options: {
  entries: TranscriptEntry[]
  columns?: number
  rows?: number
  extraSnapshot?: Partial<RuntimeSnapshot>
  clipboardCopier?: (text: string) => Promise<{ ok: boolean; method?: string; error?: string }>
}): Promise<AppHandle> {
  const { App } = await import('./App.js')
  let current = snapshotOf(options.entries, options.extraSnapshot)
  const listeners = new Set<() => void>()
  const calls = { removed: [] as number[], steer: [] as number[], edited: [] as Array<[number, string]> }
  const runtime: Record<string, unknown> = {
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    getSnapshot: () => current,
    listModels: () => [],
    listPresets: () => ({ options: [], current: '', defaultName: '' }),
    listSkills: () => [],
    listTeammates: () => [],
    getSettingsSections: () => [],
    getUiPrefs: () => ({ statusBar: undefined }),
    dock: () => Promise.resolve({ entries: [] }),
    submit() {},
    openSession() {},
    refreshSessions: () => Promise.resolve(),
    peekTranscript: () => Promise.resolve([]),
    archiveSessions: () => Promise.resolve({ ok: true }),
    restoreSessions: () => Promise.resolve({ ok: true }),
    purgeSessions: () => Promise.resolve({ ok: true }),
    renameSession: () => Promise.resolve({ ok: true }),
    setSessionPinned: () => Promise.resolve({ ok: true }),
    forkSession: () => Promise.resolve({ ok: true }),
    usePreset: () => Promise.resolve({ ok: true }),
    setModel() {},
    interrupt() {},
    exit() {},
    answerApproval() {},
    answerQuestion() {},
    answerPlan() {},
    removeQueued: (index: number) => {
      calls.removed.push(index)
      return true
    },
    steerQueued: (index: number) => {
      calls.steer.push(index)
      return true
    },
    editQueued: (index: number, text: string) => {
      calls.edited.push([index, text])
      return true
    },
  }
  const stdin = new PassThrough() as PassThrough & {
    isTTY: boolean
    setRawMode: (mode: boolean) => void
    ref: () => void
    unref: () => void
  }
  stdin.isTTY = true
  stdin.setRawMode = () => {}
  stdin.ref = () => {}
  stdin.unref = () => {}
  const stdout = new PassThrough() as PassThrough & { columns: number; rows: number; isTTY: boolean }
  stdout.columns = options.columns ?? 110
  stdout.rows = options.rows ?? 40
  stdout.isTTY = false
  let output = ''
  stdout.on('data', (chunk: Buffer) => {
    output += String(chunk)
  })
  const ink = await import('ink')
  const instance = ink.render(
    createElement(App as React.ComponentType<Record<string, unknown>>, {
      runtime,
      dispatchCommand: () => false,
      ...(options.clipboardCopier === undefined ? {} : { clipboardCopier: options.clipboardCopier }),
    }),
    {
      stdin: stdin as unknown as NodeJS.ReadStream,
      stdout: stdout as unknown as NodeJS.WriteStream,
      exitOnCtrlC: false,
      patchConsole: false,
    },
  )
  await settle(() => output)
  let lastFrame = ''
  const frame = (): string => {
    const idx = output.lastIndexOf('\x1b[2K')
    const tail = (idx < 0 ? output : output.slice(idx)).replace(/\x1b\[[0-9;?<]*[A-Za-z]/g, '')
    if (tail.replace(/\s/g, '') !== '') lastFrame = tail
    return lastFrame
  }
  return {
    press: async (keys: string) => {
      output = ''
      stdin.write(keys)
      await settle(() => output)
      return frame()
    },
    frame,
    raw: () => output,
    snapshot: () => current,
    calls,
    unmount: () => instance.unmount(),
  }
}

const TEXT_60: TranscriptEntry = {
  kind: 'text',
  id: 1,
  text: Array.from({ length: 60 }, (_, i) => `可选中的长文本行-${String(i).padStart(2, '0')} 内容内容`).join('\n'),
}

describe('① 选区与复制（P0-2）', () => {
  test('SGR 拖选 → Ctrl+C 复制选中文本（不触发退出/打断）', async () => {
    const copied: string[] = []
    const app = await mountApp({
      entries: [TEXT_60],
      clipboardCopier: async (text) => {
        copied.push(text)
        return { ok: true, method: 'native' }
      },
    })
    try {
      await app.press('\x1b[<0;8;8M')
      await app.press('\x1b[<32;20;8M')
      await app.press('\x1b[<0;20;8m')
      await app.press('\x03')
      expect(copied.length).toBe(1)
      expect(copied[0]?.length ?? 0).toBeGreaterThan(0)
      expect(app.frame()).toContain('已复制选中文本')
    } finally {
      app.unmount()
    }
  })

  test('选区 Esc 清除，不触发撤回/退出提示', async () => {
    const app = await mountApp({ entries: [TEXT_60] })
    try {
      await app.press('\x1b[<0;8;8M')
      await app.press('\x1b[<32;20;8M')
      await app.press('\x1b[<0;20;8m')
      await app.press('\x1b')
      expect(app.frame()).not.toContain('再按一次 Esc')
    } finally {
      app.unmount()
    }
  })
})

describe('② Ctrl+F 转录搜索（P1 C4）', () => {
  test('搜索计数、Enter 跳下一个、Esc 关闭', async () => {
    const app = await mountApp({ entries: [{ kind: 'text', id: 1, text: 'alpha beta alpha' }] })
    try {
      await app.press('\x06')
      await app.press('alpha')
      expect(app.frame()).toContain('1/2')
      await app.press('\r')
      expect(app.frame()).toContain('2/2')
      await app.press('\x1b')
      expect(app.frame()).not.toContain('搜索：')
    } finally {
      app.unmount()
    }
  })
})

describe('③ 主题 / 键位命令（P1 E5/G1/G2/E8）', () => {
  test('/theme <name> 切换并写盘；/theme 列表可 Esc 还原', async () => {
    const app = await mountApp({ entries: [{ kind: 'system', id: 1, text: '就绪' }] })
    try {
      await app.press('/theme daylight')
      await app.press('\r')
      expect(app.frame()).toContain('主题已切换：Daylight')
      expect(activeTheme()).toBe('daylight')
      await app.press('/theme')
      await app.press('\r')
      expect(app.frame()).toContain('主题 · 共 5 套')
      await app.press('\x1b')
      expect(activeTheme()).toBe('daylight')
    } finally {
      app.unmount()
      applyTheme('gentle-mist')
    }
  })

  test('/keymap 打开键位表、Esc 关闭', async () => {
    const app = await mountApp({ entries: [{ kind: 'system', id: 1, text: '就绪' }] })
    try {
      await app.press('/keymap')
      await app.press('\r')
      expect(app.frame()).toContain('键位表（/keymap）')
      await app.press('\x1b')
      expect(app.frame()).not.toContain('键位表（/keymap）')
    } finally {
      app.unmount()
    }
  })
})

describe('④ 排队条（P1 D12）', () => {
  test('显示排队消息；Alt+X 撤回', async () => {
    const app = await mountApp({
      entries: [
        { kind: 'user', id: 1, text: '帮我干活' },
        { kind: 'system', id: 2, text: '就绪' },
      ],
      extraSnapshot: { queued: [{ index: 0, text: '排队中的一句话' }] },
    })
    try {
      expect(app.frame()).toContain('排队中的一句话')
      await app.press('\x1bx')
      expect(app.calls.removed).toEqual([0])
    } finally {
      app.unmount()
    }
  })
})

describe('⑤ Markdown 链接点击与高亮', () => {
  test('点击链接命中并回调 URL；高亮输出反显', async () => {
    process.env.FORCE_COLOR = '3'
    const { render } = await import('ink')
    const { MarkdownView } = await import('./MarkdownView.js')
    const { absoluteTop, measuredHeight } = await import('./click.js')
    const stdout = new PassThrough() as PassThrough & { columns: number; rows: number; isTTY: boolean }
    stdout.columns = 60
    stdout.rows = 20
    stdout.isTTY = false
    let output = ''
    stdout.on('data', (chunk: Buffer) => {
      output += String(chunk)
    })
    const regions: ClickEntry[] = []
    const opened: string[] = []
    const instance = render(
      createElement(MarkdownView, {
        source: '看[链接](https://example.com/x)',
        width: 40,
        highlights: [{ line: 0, col: 2, length: 2 }],
        registerClick: (entry: ClickEntry) => {
          regions.push(entry)
          return () => {}
        },
        onOpenLink: (url: string) => opened.push(url),
      }),
      { stdout: stdout as unknown as NodeJS.WriteStream, exitOnCtrlC: false, patchConsole: false },
    )
    await sleep(180)
    try {
      const region = regions[0]
      expect(region).toBeDefined()
      const top = absoluteTop(region?.node.current)
      const height = measuredHeight(region?.node.current)
      expect(top).not.toBeNull()
      expect(height).not.toBeNull()
      expect(region?.hit(3, top ?? 0, top ?? 0, height ?? 1)).toBe(true)
      expect(opened).toEqual(['https://example.com/x'])
      expect(output).toContain('\x1b[7m')
    } finally {
      instance.unmount()
    }
  })
})

describe('⑥ /settings 过滤纯函数（P1 E4）', () => {
  test('按字段标签/键/帮助过滤，返回搜索结果卡', () => {
    const sections = [
      {
        id: 'tui',
        title: '终端界面',
        subtitle: 'TUI',
        order: 35,
        builtin: true,
        custom: false,
        fields: [
          { type: 'switch' as const, key: 'reasoningDefaultOpen', label: '思考块默认展开', help: '新会话默认展开' },
          { type: 'switch' as const, key: 'toolDefaultOpen', label: '工具卡默认展开', help: '点开工具卡' },
        ],
      },
    ]
    const rows = [
      { kind: 'field' as const, sectionId: 'tui', fieldIndex: 0 },
      { kind: 'field' as const, sectionId: 'tui', fieldIndex: 1 },
    ]
    const filtered = filterSettingsRows(rows, sections as never, '工具卡')
    expect(filtered.some((row) => row.kind === 'field' && row.fieldIndex === 1)).toBe(true)
    expect(filtered.some((row) => row.kind === 'field' && row.fieldIndex === 0)).toBe(false)
    expect(filtered[0]?.kind).toBe('card-top')
  })
})

afterAll(() => {
  applyTheme('gentle-mist')
  expect(PALETTE.text).toBeTruthy()
  if (originalDscHome === undefined) delete process.env.DSC_HOME
  else process.env.DSC_HOME = originalDscHome
  home.restore()
})
