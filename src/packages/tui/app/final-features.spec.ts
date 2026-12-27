/**
 * 本轮 TUI 对齐新功能的组合验收：键位覆盖真正驱动输入、Vim 模式、/status /usage /side
 * /worktree /theme import 浮层与命令。假终端 + 假 runtime（不触真实系统/进程）。
 *
 * @module dsc-tui/app/final-features.spec
 */
process.env.FORCE_COLOR = '3'

import { PassThrough } from 'node:stream'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createElement } from 'react'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import type { RuntimeSnapshot, TranscriptEntry, UsageStatsView } from '@pneuma/runtime/contract.js'
import { tempHome } from '../../../../tests/harness.js'
import { activeTheme, applyTheme } from './theme.js'
import { clearCustomThemes } from './theme-presets.js'

const home = tempHome('dsc-final-')
const originalDscHome = process.env.DSC_HOME
process.env.DSC_HOME = join(home.home, '.dsc')

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

async function settle(read: () => string, floorMs = 220): Promise<void> {
  const startedAt = Date.now()
  let previous = -1
  let stable = 0
  while (Date.now() < startedAt + 3_000) {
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
      provider: 'test-provider',
      effort: 'medium',
      usage: null,
      contextWindow: 1_000_000,
      contextUsed: 1000,
      contextSegments: { system: 0, prompt: 0, assistant: 0, thinking: 0, tools: 0 },
      progress: { turns: 1, steps: 1 },
      sessionId: '/w/s.jsonl',
      sessionPath: '/w/s.jsonl',
      cwd: '/w',
    },
    surfaces: {
      pendingApproval: null,
      pendingQuestion: null,
      pendingPlan: null,
      goal: null,
      todos: { total: 0, done: 0, active: null },
      mode: { options: [{ id: 'build', label: '执行' }], current: 'build' },
      policy: { options: [{ id: 'default', label: '标准' }], current: 'default', reviewer: 'user', reviewerOptions: [] },
      preset: { current: '', defaultName: '', options: [], droppable: [] },
      permissionPresets: { current: '', defaultName: '', options: [] },
      git: { repo: false, branch: '', detached: false, dirtyFileCount: 0 },
      backgroundWorks: [],
      planDirectory: [],
      superagent: { tickets: [] },
    },
    ...extra,
  } as unknown as RuntimeSnapshot
}

interface AppHandle {
  press: (keys: string) => Promise<void>
  frame: () => string
  raw: () => string
  snapshot: () => RuntimeSnapshot
  setSnapshot: (patch: Partial<RuntimeSnapshot>) => void
  sideCalls: Array<{ question: string; id: string }>
  answeredQuestions: string[]
  unmount: () => void
}

async function mountApp(
  entries: TranscriptEntry[],
  extraSnapshot: Partial<RuntimeSnapshot> = {},
  clipboardCopier?: (text: string) => Promise<{ ok: boolean }>,
  runtimePatch: Record<string, unknown> = {},
): Promise<AppHandle> {
  const { App } = await import('./App.js')
  let current = snapshotOf(entries, extraSnapshot)
  const listeners = new Set<() => void>()
  const sideCalls: Array<{ question: string; id: string }> = []
  const answeredQuestions: string[] = []
  const usage: UsageStatsView = {
    sinceTs: 1,
    totalInputTokens: 12000,
    totalOutputTokens: 3000,
    totalCacheHitTokens: 8000,
    totalCacheMissTokens: 1500,
    totalTurns: 12,
    activeDays: 4,
    currentStreakDays: 2,
    longestStreakDays: 3,
    peakDay: { date: '2026-12-20', inputTokens: 5000, outputTokens: 1000, turns: 4, byModel: {} },
    days: [{ date: '2026-12-20', inputTokens: 5000, outputTokens: 1000, turns: 4, byModel: {}, costCny: 0.5 }],
    models: [
      { key: 'test-provider/test-model', inputTokens: 12000, outputTokens: 3000, turns: 12, cacheHitTokens: 8000, cacheMissTokens: 1500 },
    ],
    totalCostCny: 1.25,
  }
  const runtime: Record<string, unknown> = {
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    getSnapshot: () => current,
    listModels: () => [],
    listPresets: () => ({ options: [], current: '', defaultName: '', droppable: [] }),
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
    forkSession: () => Promise.resolve({ ok: true, path: '/w/fork.jsonl' }),
    listUserMessages: () => Promise.resolve([]),
    usePreset: () => Promise.resolve({ ok: true }),
    setModel() {},
    interrupt() {},
    exit() {},
    answerApproval() {},
    answerQuestion: (answer: string) => {
      answeredQuestions.push(answer)
    },
    answerPlan() {},
    usageStats: () => Promise.resolve(usage),
    sideAsk: (question: string, _quote: string, requestId: string) => {
      sideCalls.push({ question, id: requestId })
      return Promise.resolve({ text: '旁问回答内容', model: 'test-model', ms: 12, stopped: false })
    },
    sideAskCancel: () => Promise.resolve(true),
    listWorktrees: () =>
      Promise.resolve([
        {
          path: '/w/.numa/wt-1',
          bucket: 'a1b2',
          name: 'demo-feature',
          repo: '/w',
          head: 'abc1234',
          commitSubject: '',
          branch: 'feat/demo',
          dirty: false,
          missing: false,
          sourceMissing: false,
          createdAt: null,
          sessions: [],
        },
      ]),
    removeWorktree: () => Promise.resolve(),
    ...runtimePatch,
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
  stdout.columns = 110
  stdout.rows = 36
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
      ...(clipboardCopier === undefined ? {} : { clipboardCopier }),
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
    },
    frame,
    raw: () => output,
    snapshot: () => current,
    setSnapshot: (patch: Partial<RuntimeSnapshot>) => {
      current = { ...current, ...patch }
      for (const listener of listeners) listener()
    },
    sideCalls,
    answeredQuestions,
    unmount: () => instance.unmount(),
  }
}

const BASE_ENTRIES: TranscriptEntry[] = [
  { kind: 'user', id: 1, text: '你好' },
  { kind: 'text', id: 2, text: '你好，这是最终回复。' },
]

describe('键位覆盖真实驱动输入层', () => {
  test('/keymap set 覆盖 global.transcript 后新键生效、旧键失效', async () => {
    const app = await mountApp(BASE_ENTRIES)
    try {
      await app.press('/keymap set global.transcript Alt+O')
      await app.press('\r')
      expect(app.frame()).toContain('已把 global.transcript 绑定为 Alt+O')
      await app.press('\x1bo')
      expect(app.frame()).toContain('回看全文')
      await app.press('\x1b')
      expect(app.frame(), 'Esc 后应关闭回看').not.toContain('回看全文（共')
      await app.press('\x0f') // Ctrl+O 已解绑，不再打开回看
      expect(app.frame(), 'Ctrl+O 已解绑不应再开').not.toContain('回看全文（共')
      // 清掉偏好，避免影响本文件后续用例
      await app.press('/keymap reset all')
      await app.press('\r')
      expect(app.frame()).toContain('键位覆盖已清空')
    } finally {
      app.unmount()
    }
  })
})

describe('Composer Vim 模式', () => {
  test('/vim on：insert 输入、Esc normal、dd 清行、i 回 insert', async () => {
    const app = await mountApp(BASE_ENTRIES)
    try {
      await app.press('/vim on')
      await app.press('\r')
      expect(app.frame()).toContain('Vim 模式已开启')
      await app.press('abc')
      expect(app.frame()).toContain('abc')
      await app.press('\x1b')
      expect(app.frame()).toContain('NORMAL')
      // 两下单独的 d 才是 dd 命令；一次送入的 'dd' 视作粘贴整段插入（F-16 第 4 条）。
      await app.press('d')
      await app.press('d')
      expect(app.frame()).not.toContain('abc')
      await app.press('i')
      await app.press('xy')
      expect(app.frame()).toContain('xy')
      await app.press('\x15')
      await app.press('/vim off')
      await app.press('\r')
      expect(app.frame()).toContain('Vim 模式已关闭')
    } finally {
      app.unmount()
    }
  })
})

describe('新命令浮层', () => {
  test('/usage 富卡片展示统计，Esc 关闭', async () => {
    const app = await mountApp(BASE_ENTRIES)
    try {
      await app.press('/usage')
      await app.press('\r')
      expect(app.frame()).toContain('用量统计')
      expect(app.frame()).toContain('前缀缓存命中 84.2%')
      await app.press('\x1b')
      expect(app.frame()).not.toContain('用量统计')
    } finally {
      app.unmount()
    }
  })

  test('/status 富卡片展示会话/模型/上下文与全局用量', async () => {
    const app = await mountApp(BASE_ENTRIES)
    try {
      await app.press('/status')
      await app.press('\r')
      const frame = app.frame()
      expect(frame).toContain('test-model')
      expect(frame).toContain('上下文')
      expect(frame).toContain('全局')
      expect(frame).toContain('12 轮请求')
      await app.press('\x1b')
      expect(app.frame()).not.toContain('上下文占用')
    } finally {
      app.unmount()
    }
  })

  test('/side 发起旁问并展示回答，Esc 关闭', async () => {
    const app = await mountApp(BASE_ENTRIES)
    try {
      await app.press('/side 为什么？')
      await app.press('\r')
      expect(app.sideCalls.map((call) => call.question)).toEqual(['为什么？'])
      expect(app.frame()).toContain('旁问回答内容')
      await app.press('\x1b')
      expect(app.frame()).not.toContain('旁问回答内容')
    } finally {
      app.unmount()
    }
  })

  test('/worktree 列出受管工作树', async () => {
    const app = await mountApp(BASE_ENTRIES)
    try {
      await app.press('/worktree')
      await app.press('\r')
      expect(app.frame()).toContain('工作树 · /w')
      expect(app.frame()).toContain('demo-feature')
      expect(app.frame()).toContain('feat/demo')
      await app.press('\x1b')
      expect(app.frame()).not.toContain('工作树 · /w')
    } finally {
      app.unmount()
    }
  })

  test('/theme import 导入自定义主题并切换', async () => {
    const file = join(home.home, 'custom-theme.json')
    writeFileSync(
      file,
      JSON.stringify({ id: 'custom-test', label: 'Custom Test', extends: 'gentle-mist', palette: { accent: '#112233' } }),
      'utf8',
    )
    const app = await mountApp(BASE_ENTRIES)
    try {
      await app.press(`/theme import ${file}`)
      await app.press('\r')
      expect(app.frame()).toContain('已导入并切换主题：Custom Test')
      expect(activeTheme()).toBe('custom-test')
    } finally {
      app.unmount()
      clearCustomThemes()
      applyTheme('gentle-mist')
    }
  })

  test('/fold 切换历史轮折叠/展开', async () => {
    const entries: TranscriptEntry[] = [
      { kind: 'user', id: 1, text: '第一问' },
      { kind: 'thinking', id: 2, text: '旧思考' },
      { kind: 'text', id: 3, text: '第一答' },
      { kind: 'user', id: 4, text: '第二问' },
      { kind: 'text', id: 5, text: '第二答' },
    ]
    const app = await mountApp(entries)
    try {
      await app.press('/fold off')
      await app.press('\r')
      expect(app.frame()).toContain('过程折叠：已展开')
      await app.press('/fold on')
      await app.press('\r')
      expect(app.frame()).toContain('过程折叠：历史轮折叠')
      expect(app.frame()).toContain('已折叠 1 条过程')
      expect(app.frame()).not.toContain('旧思考')
    } finally {
      app.unmount()
    }
  })
})

describe('键盘选区（Shift+方向键）', () => {
  test('Shift+Left 扩展转录选区，Ctrl+C 复制', async () => {
    const copied: string[] = []
    const app = await mountApp([{ kind: 'text', id: 1, text: 'abc' }], {}, async (text) => {
      copied.push(text)
      return { ok: true }
    })
    try {
      await app.press('\x1b[1;2D')
      await app.press('\x03')
      expect(copied).toEqual(['c'])
    } finally {
      app.unmount()
    }
  })
})

describe('输入框鼠标选区', () => {
  test('点击拖选草稿文本 → Ctrl+C 复制选中内容 → 输入替换选区', async () => {
    const copied: string[] = []
    const app = await mountApp(BASE_ENTRIES, {}, async (text) => {
      copied.push(text)
      return { ok: true }
    })
    try {
      await app.press('hello')
      expect(app.frame()).toContain('hello')
      const lines = app.frame().split('\n')
      const rowIndex = lines.findIndex((line) => line.includes('❯ hello'))
      expect(rowIndex, app.frame().slice(-400)).toBeGreaterThanOrEqual(0)
      // App 根盒 paddingX 2 + 边框 1 + paddingX 1 + 会话钮 2 + 提示符 2 → 文本 'h' 在第 8 列（0 基）
      const firstCol = 9
      const lastCol = firstCol + 5
      const row = rowIndex + 1
      await app.press(`\x1b[<0;${String(firstCol)};${String(row)}M`)
      await app.press(`\x1b[<32;${String(lastCol)};${String(row)}M`)
      await app.press(`\x1b[<0;${String(lastCol)};${String(row)}m`)
      await app.press('\x03')
      expect(copied).toEqual(['hello'])
      expect(app.frame()).toContain('已复制选中文本（5 字符）')
      await app.press('X')
      expect(app.frame()).toContain('X')
      expect(app.frame()).not.toContain('hello')
    } finally {
      app.unmount()
    }
  })
  test('提问卡每题笔记随答案一起提交给运行时', async () => {
    const base = snapshotOf(BASE_ENTRIES)
    const questionView = {
      id: 'q-note',
      question: '选哪个方案？',
      options: [{ label: '方案甲' }, { label: '方案乙' }],
      multiSelect: false,
      allowFreeText: true,
    }
    const app = await mountApp(BASE_ENTRIES, {
      surfaces: { ...base.surfaces, pendingQuestion: questionView } as typeof base.surfaces,
    })
    try {
      await app.press('\x05') // Ctrl+E 进入笔记编辑
      await app.press('why')
      // 笔记行随输入更新（保存退出编辑没有画面变化，先在这里断言可见）。
      expect(app.frame()).toContain('why')
      await app.press('\r') // 保存笔记退出编辑
      await app.press('\r') // 提交当前高亮选项 + 笔记
      expect(app.answeredQuestions).toEqual(['方案甲（备注：why）'])
    } finally {
      app.unmount()
    }
  })

  test('Shift+点击：anchor 取当前 caret，扩选后 Ctrl+C 复制（E-09）', async () => {
    const copied: string[] = []
    const app = await mountApp(BASE_ENTRIES, {}, async (text) => {
      copied.push(text)
      return { ok: true }
    })
    try {
      await app.press('hello')
      const lines = app.frame().split('\n')
      const rowIndex = lines.findIndex((line) => line.includes('❯ hello'))
      expect(rowIndex, app.frame().slice(-400)).toBeGreaterThanOrEqual(0)
      const firstCol = 9
      const row = rowIndex + 1
      // 光标在行尾（caret=5）；Shift+点击行首把 anchor 设在 5、active 移到 0 → 选中 hello。
      await app.press(`\x1b[<4;${String(firstCol)};${String(row)}M`)
      await app.press(`\x1b[<4;${String(firstCol)};${String(row)}m`)
      await app.press('\x03')
      expect(copied).toEqual(['hello'])
    } finally {
      app.unmount()
    }
  })
})

const worktreeRow = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  path: '/w/.numa/wt-1',
  bucket: 'a1b2',
  name: 'demo-feature',
  repo: '/w',
  head: 'abc1234',
  commitSubject: '',
  branch: 'feat/demo',
  dirty: false,
  missing: false,
  sourceMissing: false,
  createdAt: null,
  sessions: [],
  ...overrides,
})

const waitMs = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

describe('工作树浮层：删除口径 / 三态 / 竞态 / 归档会话（F-30 · F-12 · F-34 · F-35）', () => {
  test('F-30：有空闲会话的工作树可删，关联会话保留提示不再要求先归档', async () => {
    const removeArgs: Array<Record<string, unknown>> = []
    const row = worktreeRow({ sessions: ['/w/s.jsonl'], activeSessionCount: 1 })
    const app = await mountApp(BASE_ENTRIES, {}, undefined, {
      listWorktrees: () => Promise.resolve([row]),
      removeWorktree: (input: Record<string, unknown>) => {
        removeArgs.push(input)
        return Promise.resolve()
      },
    })
    try {
      await app.press('/worktree')
      await app.press('\r')
      expect(app.frame()).toContain('demo-feature')
      await app.press('d')
      expect(app.frame()).toContain('删除工作树')
      expect(app.frame()).not.toContain('先切走/归档')
      await app.press('y')
      expect(removeArgs).toEqual([{ path: '/w/.numa/wt-1', repo: '/w' }])
      expect(app.frame()).toContain('关联 1 条会话保留')
    } finally {
      app.unmount()
    }
  })

  test('F-12：dirty=null 显示无法读取改动，确认后带 force:true；missing 移除记录不带 force', async () => {
    const unknownRemoves: Array<Record<string, unknown>> = []
    const unknownRow = worktreeRow({ dirty: null, sessions: [], activeSessionCount: 0 })
    const app = await mountApp(BASE_ENTRIES, {}, undefined, {
      listWorktrees: () => Promise.resolve([unknownRow]),
      removeWorktree: (input: Record<string, unknown>) => {
        unknownRemoves.push(input)
        return Promise.resolve()
      },
    })
    try {
      await app.press('/worktree')
      await app.press('\r')
      expect(app.frame()).toContain('无法读取改动')
      await app.press('d')
      expect(app.frame()).toContain('读不到未提交改动')
      await app.press('y')
      expect(unknownRemoves).toEqual([
        { path: '/w/.numa/wt-1', repo: '/w', force: true },
      ])
    } finally {
      app.unmount()
    }

    const missingRemoves: Array<Record<string, unknown>> = []
    const missingRow = worktreeRow({ missing: true, dirty: false })
    const missingApp = await mountApp(BASE_ENTRIES, {}, undefined, {
      listWorktrees: () => Promise.resolve([missingRow]),
      removeWorktree: (input: Record<string, unknown>) => {
        missingRemoves.push(input)
        return Promise.resolve()
      },
    })
    try {
      await missingApp.press('/worktree')
      await missingApp.press('\r')
      await missingApp.press('d')
      expect(missingApp.frame()).toContain('失效记录')
      await missingApp.press('y')
      expect(missingRemoves).toEqual([{ path: '/w/.numa/wt-1', repo: '/w' }])
    } finally {
      missingApp.unmount()
    }
  })

  test('F-12/F-30：sourceMissing 且还有未归档会话时前端先拦（activeSessionCount 优先）', async () => {
    const removeArgs: Array<Record<string, unknown>> = []
    const row = worktreeRow({
      sourceMissing: true,
      dirty: null,
      sessions: ['/w/a.jsonl', '/w/b.jsonl'],
      activeSessionCount: 1,
    })
    const app = await mountApp(BASE_ENTRIES, {}, undefined, {
      listWorktrees: () => Promise.resolve([row]),
      removeWorktree: (input: Record<string, unknown>) => {
        removeArgs.push(input)
        return Promise.resolve()
      },
    })
    try {
      await app.press('/worktree')
      await app.press('\r')
      await app.press('d')
      expect(app.frame()).toContain('未归档会话')
      expect(app.frame()).not.toContain('按 y 确认')
      expect(removeArgs).toEqual([])
    } finally {
      app.unmount()
    }
  })

  test('F-34：重开/换仓库清空旧列表、加载中显示读取态并忽略 Enter/d/y，回包核对 repo', async () => {
    const calls: string[] = []
    const resolvers: Array<(rows: unknown[]) => void> = []
    const listWorktrees = (input: { repo: string }): Promise<unknown[]> => {
      calls.push(input.repo)
      return new Promise((resolve) => {
        resolvers.push(resolve)
      })
    }
    const rowA = worktreeRow({ name: 'repo-a-wt', path: '/w/.numa/a', repo: '/w' })
    const rowB = worktreeRow({ name: 'repo-b-wt', path: '/w/.numa/b', repo: '/w2' })
    const app = await mountApp(BASE_ENTRIES, {}, undefined, { listWorktrees })
    try {
      await app.press('/worktree')
      await app.press('\r')
      expect(app.frame()).toContain('正在读取工作树')
      // 加载中 Enter / d / y 均被忽略（不打开、不进入确认）。
      await app.press('\r')
      await app.press('d')
      await app.press('y')
      expect(app.frame()).toContain('正在读取工作树')
      expect(app.frame()).not.toContain('按 y 确认')

      // 源仓库变了：旧回包即使晚到也不能覆盖新仓库视图。
      app.setSnapshot({ status: { ...app.snapshot().status, cwd: '/w2' } })
      await waitMs(300)
      expect(calls).toEqual(['/w', '/w2'])
      resolvers[0]?.([rowA])
      await waitMs(250)
      expect(app.frame()).not.toContain('repo-a-wt')
      expect(app.frame()).toContain('正在读取工作树')
      resolvers[1]?.([rowB])
      await waitMs(300)
      expect(app.frame()).toContain('repo-b-wt')
    } finally {
      app.unmount()
    }
  })

  test('F-35：已归档会话先恢复、用恢复后的活动区路径打开，成功后才关浮层；恢复失败留浮层并提示', async () => {
    const restoreCalls: string[][] = []
    const openCalls: string[] = []
    const row = worktreeRow({ sessions: ['/w/arch.jsonl'], activeSessionCount: 0 })
    const archived = {
      id: '/w/arch.jsonl',
      cwd: '/w',
      createdAt: 1,
      updatedAt: 2,
      title: '旧会话',
      archivedAt: 100,
    }
    const baseSnapshot = snapshotOf(BASE_ENTRIES, { sessions: [archived] })
    let openTarget: string | undefined
    const app = await mountApp(BASE_ENTRIES, { sessions: [archived] }, undefined, {
      listWorktrees: () => Promise.resolve([row]),
      restoreSessions: (paths: string[]) => {
        restoreCalls.push(paths)
        return Promise.resolve({ ok: true, notice: '已恢复 1 个会话', restoredPaths: ['/w/arch-active.jsonl'] })
      },
      openSession: (path?: string) => {
        if (path !== undefined) {
          openCalls.push(path)
          openTarget = path
        }
      },
      getSnapshot: () =>
        openTarget === undefined
          ? baseSnapshot
          : {
              ...baseSnapshot,
              status: { ...baseSnapshot.status, sessionPath: openTarget, sessionId: openTarget },
            },
    })
    try {
      await app.press('/worktree')
      await app.press('\r')
      await app.press('\r')
      await waitMs(300)
      expect(restoreCalls).toEqual([['/w/arch.jsonl']])
      expect(openCalls).toEqual(['/w/arch-active.jsonl'])
      expect(app.frame()).not.toContain('工作树 · /w')
    } finally {
      app.unmount()
    }

    const failOpenCalls: string[] = []
    const failing = await mountApp(BASE_ENTRIES, { sessions: [archived] }, undefined, {
      listWorktrees: () => Promise.resolve([row]),
      restoreSessions: () => Promise.resolve({ ok: false, error: '归档会话不存在：/w/arch.jsonl' }),
      openSession: (path?: string) => {
        if (path !== undefined) failOpenCalls.push(path)
      },
    })
    try {
      await failing.press('/worktree')
      await failing.press('\r')
      await failing.press('\r')
      await waitMs(300)
      expect(failOpenCalls).toEqual([])
      expect(failing.frame()).toContain('归档会话不存在')
      expect(failing.frame()).toContain('工作树 · /w')
    } finally {
      failing.unmount()
    }
  })
})

afterAll(() => {
  clearCustomThemes()
  applyTheme('gentle-mist')
  if (originalDscHome === undefined) delete process.env.DSC_HOME
  else process.env.DSC_HOME = originalDscHome
  home.restore()
})
