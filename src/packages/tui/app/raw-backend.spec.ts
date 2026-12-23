/**
 * raw-backend 测试：假 runtime + PassThrough stdin/stdout 驱动 inline 后端。
 * 覆盖启动 scrollback / 负 id 不落盘 / 追加去重 / 无备用屏与鼠标序列、输入编辑与历史草稿、
 * `/copy` 命令派发、Ctrl+C 打断与双击退出、Esc、审批/提问/计划应答、dispose 清理监听。
 * 不启真实进程、不依赖 Ink。
 *
 * @module dsc-tui/app/raw-backend.spec
 */
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, test } from 'vitest'
import type {
  ApprovalAnswer,
  ApprovalRequestView,
  AskUserView,
  DscRuntime,
  PlanDecision,
  PlanView,
  RuntimeSnapshot,
  TranscriptEntry,
} from '@pneuma/runtime/contract.js'
import type { CommandContext } from '@pneuma/runtime/services/types.js'
import { RawBackend, shouldUseRawBackend, startRawBackend } from './raw-backend.js'
import type { RawDraftStore, RawHistoryStore } from './raw-backend.js'

const FORBIDDEN_RE =
  /\x1b\[\?1049[hl]|\x1b\[2J|\x1b\[H|\x1b\[\?1000[hl]|\x1b\[\?1002[hl]|\x1b\[\?1003[hl]|\x1b\[\?1006[hl]|\x1b\[\?2004[hl]|\x1b\[\?25l/

const cleanups: Array<() => void> = []

afterEach(() => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop()
    try {
      cleanup?.()
    } catch {
      // 清理失败不掩盖用例结果
    }
  }
})

type FakeStdin = PassThrough & {
  isTTY: boolean
  rawModeCalls: boolean[]
  setRawMode: (mode: boolean) => void
  ref: () => void
  unref: () => void
}

type FakeStdout = PassThrough & {
  columns: number
  rows: number
  isTTY: boolean
}

function makeStdin(): FakeStdin {
  const stream = new PassThrough() as unknown as FakeStdin
  stream.isTTY = true
  stream.rawModeCalls = []
  stream.setRawMode = (mode: boolean) => {
    stream.rawModeCalls.push(mode)
  }
  stream.ref = () => {}
  stream.unref = () => {}
  return stream
}

function makeStdout(): FakeStdout {
  const stream = new PassThrough() as unknown as FakeStdout
  stream.columns = 80
  stream.rows = 24
  stream.isTTY = true
  return stream
}

interface SnapshotPatch {
  entries?: TranscriptEntry[]
  status?: Partial<RuntimeSnapshot['status']>
  surfaces?: Partial<RuntimeSnapshot['surfaces']>
}

function makeSnapshot(patch: SnapshotPatch = {}): RuntimeSnapshot {
  const status: RuntimeSnapshot['status'] = {
    sessionId: 'sess-1',
    model: 'test-model',
    effort: 'default',
    turnState: 'idle',
    usage: null,
    contextWindow: 0,
    contextUsed: 0,
    contextSegments: { system: 0, prompt: 0, assistant: 0, thinking: 0, tools: 0 },
    progress: { turns: 0, steps: 0 },
    ...(patch.status ?? {}),
  }
  const surfaces = {
    pendingApproval: null,
    pendingQuestion: null,
    pendingPlan: null,
    ...(patch.surfaces ?? {}),
  } as RuntimeSnapshot['surfaces']
  const snapshot = {
    entries: patch.entries ?? [],
    status,
    surfaces,
    sessions: [],
    sessionsLoading: false,
    sessionStates: {},
    subagents: [],
    queued: [],
    notices: [],
  }
  return snapshot as RuntimeSnapshot
}

function patchSnapshot(previous: RuntimeSnapshot, patch: SnapshotPatch): RuntimeSnapshot {
  return makeSnapshot({
    entries: patch.entries ?? previous.entries,
    status: { ...previous.status, ...(patch.status ?? {}) },
    surfaces: { ...previous.surfaces, ...(patch.surfaces ?? {}) },
  })
}

class FakeRuntime {
  snapshot: RuntimeSnapshot
  readonly listeners = new Set<() => void>()
  readonly submitted: string[] = []
  readonly approvals: ApprovalAnswer[] = []
  readonly questions: string[] = []
  readonly plans: Array<{ decision: PlanDecision; feedback?: string }> = []
  interrupts = 0
  exits = 0

  constructor(snapshot: RuntimeSnapshot = makeSnapshot()) {
    this.snapshot = snapshot
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  getSnapshot(): RuntimeSnapshot {
    return this.snapshot
  }

  submit(text: string): void {
    this.submitted.push(text)
  }

  interrupt(): void {
    this.interrupts += 1
  }

  answerApproval(answer: ApprovalAnswer): void {
    this.approvals.push(answer)
  }

  answerQuestion(answer: string): void {
    this.questions.push(answer)
  }

  answerPlan(decision: PlanDecision, feedback?: string): void {
    this.plans.push({ decision, ...(feedback === undefined ? {} : { feedback }) })
  }

  exit(): void {
    this.exits += 1
  }

  notify(patch?: SnapshotPatch): void {
    if (patch !== undefined) this.snapshot = patchSnapshot(this.snapshot, patch)
    for (const listener of [...this.listeners]) listener()
  }

  emit(): void {
    for (const listener of [...this.listeners]) listener()
  }
}

function makeHistory(): RawHistoryStore & { entries: () => string[] } {
  let entries: string[] = []
  return {
    entries: () => [...entries],
    load: () => [...entries],
    record: (_existing: string[], entry: string): string[] => {
      const flat = entry.replace(/[\r\n]+/g, ' ').trim()
      if (flat !== '') entries = [flat, ...entries.filter((line) => line !== flat)]
      return [...entries]
    },
  }
}

type TestHistory = ReturnType<typeof makeHistory>

function makeDrafts(): RawDraftStore & { map: Map<string, string>; values: () => Record<string, string> } {
  const map = new Map<string, string>()
  return {
    map,
    values: () => Object.fromEntries(map.entries()),
    read: (key: string | undefined): string => (key === undefined ? '' : (map.get(key) ?? '')),
    save: (key: string | undefined, text: string): void => {
      if (key === undefined || key === '') return
      if (text === '') map.delete(key)
      else map.set(key, text)
    },
    clear: (key: string | undefined): void => {
      if (key !== undefined) map.delete(key)
    },
  }
}

type TestDrafts = ReturnType<typeof makeDrafts>

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

interface SetupOptions {
  runtime?: FakeRuntime
  snapshot?: RuntimeSnapshot
  env?: Record<string, string | undefined>
  color?: boolean
  width?: number
  dispatchCommand?: (input: string, runtime: DscRuntime, ui: CommandContext) => boolean
  now?: () => number
  history?: TestHistory
  drafts?: TestDrafts
  escapeDelayMs?: number
  maxPasteLength?: number
  draftSaveDelayMs?: number
}

function setup(options: SetupOptions = {}) {
  const runtime = options.runtime ?? new FakeRuntime(options.snapshot)
  const stdin = makeStdin()
  const stdout = makeStdout()
  stdout.setEncoding('utf8')
  let output = ''
  const onStdout = (chunk: string | Buffer): void => {
    output += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
  }
  stdout.on('data', onStdout)
  const history = options.history ?? makeHistory()
  const drafts = options.drafts ?? makeDrafts()
  const backend = startRawBackend({
    runtime: runtime as unknown as DscRuntime,
    stdin,
    stdout,
    ...(options.dispatchCommand === undefined ? {} : { dispatchCommand: options.dispatchCommand }),
    env: options.env ?? {},
    color: options.color ?? false,
    ...(options.width === undefined ? {} : { width: options.width }),
    historyStore: history,
    draftStore: drafts,
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.escapeDelayMs === undefined ? {} : { escapeDelayMs: options.escapeDelayMs }),
    ...(options.maxPasteLength === undefined ? {} : { maxPasteLength: options.maxPasteLength }),
    // 既有草稿断言在 await tick() 后立即读内存 map：测试默认关闭防抖，单独用例验证节流。
    draftSaveDelayMs: options.draftSaveDelayMs ?? 0,
  })
  cleanups.push(() => {
    if (!backend.isDisposed()) backend.dispose()
    stdout.removeListener('data', onStdout)
    stdin.end()
    stdout.end()
  })
  return {
    runtime,
    stdin,
    stdout,
    backend,
    history,
    drafts,
    output: () => output,
  }
}

async function send(stdin: FakeStdin, data: string): Promise<void> {
  stdin.write(data)
  await tick()
}

function countOccurrences(haystack: string, needle: string): number {
  if (needle === '') return 0
  return haystack.split(needle).length - 1
}

describe('shouldUseRawBackend 能力检测', () => {
  test('只有在 TTY 且 DSC_TUI_RAW / DSC_TUI_INLINE 打开时走 raw 后端', () => {
    expect(shouldUseRawBackend({}, true)).toBe(false)
    expect(shouldUseRawBackend({ DSC_TUI_RAW: '1' }, false)).toBe(false)
    expect(shouldUseRawBackend({ DSC_TUI_RAW: '1' }, true)).toBe(true)
    expect(shouldUseRawBackend({ DSC_TUI_INLINE: '1' }, true)).toBe(true)
    expect(shouldUseRawBackend({ DSC_TUI_INLINE: 'true' }, true)).toBe(true)
    expect(shouldUseRawBackend({ DSC_TUI_RAW: '0', DSC_TUI_INLINE: '1' }, true)).toBe(true)
    expect(shouldUseRawBackend({ DSC_TUI_RAW: '0', DSC_TUI_INLINE: '0' }, true)).toBe(false)
  })
})

describe('启动与 scrollback 追加', () => {
  test('启动打印已有定稿条目、live 负 id 不落盘；新条目只追加一次且无备用屏/鼠标序列', async () => {
    const snapshot = makeSnapshot({
      entries: [
        { kind: 'text', id: 1, text: '启动时已有的一条' },
        { kind: 'text', id: -1, text: '还没定稿的 live 尾部' },
      ],
    })
    const { backend, runtime, stdin, stdout, output } = setup({ snapshot })
    expect(output()).toContain('启动时已有的一条')
    expect(output()).not.toContain('还没定稿的 live 尾部')
    expect(output()).toContain('❯ ')
    expect(output()).not.toMatch(FORBIDDEN_RE)
    expect(stdin.rawModeCalls).toEqual([true])
    expect(runtime.listeners.size).toBe(1)

    runtime.notify({
      entries: [...runtime.snapshot.entries, { kind: 'text', id: 2, text: '后来的一条' }],
    })
    expect(output()).toContain('后来的一条')
    const countAfterFirst = countOccurrences(output(), '后来的一条')
    expect(countAfterFirst).toBe(1)

    // 同一快照重复通知不重复输出
    runtime.emit()
    runtime.emit()
    expect(countOccurrences(output(), '后来的一条')).toBe(1)

    // 更新 live 负 id 与状态：只改底部状态行，不写 live 正文
    runtime.notify({
      entries: [
        ...runtime.snapshot.entries.slice(0, -1),
        { kind: 'text', id: -1, text: '更新的 live 文本' },
      ],
      status: { turnState: 'working' },
    })
    expect(output()).not.toContain('更新的 live 文本')
    expect(output()).toContain('执行中…')
    expect(countOccurrences(output(), '启动时已有的一条')).toBe(1)
    expect(countOccurrences(output(), '后来的一条')).toBe(1)
    expect(output()).not.toMatch(FORBIDDEN_RE)

    backend.dispose()
    expect(backend.isDisposed()).toBe(true)
    expect(runtime.listeners.size).toBe(0)
    expect(stdin.listenerCount('data')).toBe(0)
    expect(stdout.listenerCount('resize')).toBe(0)
    expect(stdin.rawModeCalls).toEqual([true, false])
  })

  test('dispose 幂等，清理 runtime / stdin / stdout resize 监听并恢复 raw mode', () => {
    const { backend, runtime, stdin, stdout } = setup()
    expect(stdin.listenerCount('data')).toBe(1)
    expect(stdout.listenerCount('resize')).toBe(1)
    expect(runtime.listeners.size).toBe(1)
    backend.dispose()
    backend.dispose()
    expect(stdin.listenerCount('data')).toBe(0)
    expect(stdout.listenerCount('resize')).toBe(0)
    expect(runtime.listeners.size).toBe(0)
    expect(stdin.rawModeCalls).toEqual([true, false])
    expect(backend.submit('after dispose')).toBe(false)
    expect(backend.handleKey({ input: 'c', ctrl: true })).toBe(false)
  })
})

describe('输入行：编辑 / 历史 / 草稿 / 多行', () => {
  test('输入、退格、提交、历史召回、Ctrl+W/U/K、撤销重做、Ctrl+J 与 Shift+Enter 换行', async () => {
    const { backend, runtime, stdin, history, drafts, output } = setup()
    await send(stdin, 'hello')
    expect(backend.getValue()).toBe('hello')
    expect(output()).toContain('❯ hello')
    expect(output()).toContain('\r\x1b[2K')
    expect(drafts.map.get('sess-1')).toBe('hello')

    await send(stdin, '\x7f')
    expect(backend.getValue()).toBe('hell')
    expect(drafts.map.get('sess-1')).toBe('hell')

    await send(stdin, '\r')
    expect(runtime.submitted).toEqual(['hell'])
    expect(backend.getValue()).toBe('')
    expect(drafts.map.has('sess-1')).toBe(false)
    expect(history.entries()).toEqual(['hell'])

    // ↑ 召回历史、↓ 回到空输入
    await send(stdin, '\x1b[A')
    expect(backend.getValue()).toBe('hell')
    await send(stdin, '\x1b[B')
    expect(backend.getValue()).toBe('')

    // Ctrl+W 删词、Ctrl+U 删到行首，连续删除合并成一步撤销；Ctrl+Shift+Z 重做
    await send(stdin, 'abc def')
    await send(stdin, '\x17')
    expect(backend.getValue()).toBe('abc ')
    await send(stdin, '\x15')
    expect(backend.getValue()).toBe('')
    await send(stdin, '\x1a')
    expect(backend.getValue()).toBe('abc def')
    await send(stdin, '\x1b[122;6u')
    expect(backend.getValue()).toBe('')

    // Ctrl+K 删到行尾（Home 垂直先归位）
    await send(stdin, 'kill me')
    await send(stdin, '\x1b[H')
    await send(stdin, '\x0b')
    expect(backend.getValue()).toBe('')

    // Ctrl+J 换行 + Shift+Enter（CSI u 13;2u）换行
    await send(stdin, 'line1')
    await send(stdin, '\n')
    await send(stdin, 'line2')
    await send(stdin, '\x1b[13;2u')
    await send(stdin, 'line3')
    expect(backend.getValue()).toBe('line1\nline2\nline3')
    expect(output()).toContain('line1')
    expect(output()).toContain('line2')
    await send(stdin, '\r')
    expect(runtime.submitted).toEqual(['hell', 'line1\nline2\nline3'])
    expect(backend.getValue()).toBe('')
  })

  test('启动时恢复会话草稿，提交清掉草稿', async () => {
    const drafts = makeDrafts()
    drafts.map.set('sess-1', '上次没发完的话')
    const { backend, runtime, stdin } = setup({ drafts, snapshot: makeSnapshot({ status: { sessionId: 'sess-1' } }) })
    expect(backend.getValue()).toBe('上次没发完的话')
    await send(stdin, '\r')
    expect(runtime.submitted).toEqual(['上次没发完的话'])
    expect(drafts.map.has('sess-1')).toBe(false)
    expect(backend.getValue()).toBe('')
  })

  test('草稿写盘防抖：连续输入只落最后一次，dispose 时强制 flush', async () => {
    const { backend, stdin, drafts } = setup({ draftSaveDelayMs: 80 })
    await send(stdin, 'a')
    await send(stdin, 'b')
    await send(stdin, 'c')
    expect(backend.getValue()).toBe('abc')
    expect(drafts.map.has('sess-1')).toBe(false)
    await wait(140)
    expect(drafts.map.get('sess-1')).toBe('abc')

    await send(stdin, 'd')
    expect(drafts.map.get('sess-1')).toBe('abc')
    backend.dispose()
    expect(drafts.map.get('sess-1')).toBe('abcd')
  })
})

describe('命令派发与 Ctrl+C / Esc', () => {
  test('/copy 交给 dispatchCommand，不走 runtime.submit，notice 写回终端', async () => {
    const calls: Array<{ input: string; ui: CommandContext }> = []
    const dispatchCommand = (input: string, _runtime: DscRuntime, ui: CommandContext): boolean => {
      calls.push({ input, ui })
      ui.notice(`命令回执：${input}`)
      return true
    }
    const { runtime, stdin, output } = setup({ dispatchCommand })
    await send(stdin, '/copy')
    await send(stdin, '\r')
    expect(calls.map((call) => call.input)).toEqual(['/copy'])
    expect(runtime.submitted).toEqual([])
    expect(output()).toContain('命令回执：/copy')
  })

  test('Ctrl+C 运行中打断、双击退出；空闲先提示再双击退出', async () => {
    let now = 1000
    const workingRuntime = new FakeRuntime(makeSnapshot({ status: { turnState: 'working' } }))
    const working = setup({ runtime: workingRuntime, now: () => now, escapeDelayMs: 5 })
    await send(working.stdin, '\x03')
    expect(workingRuntime.interrupts).toBe(1)
    expect(workingRuntime.exits).toBe(0)
    now += 500
    await send(working.stdin, '\x03')
    expect(workingRuntime.exits).toBe(1)

    let idleNow = 5000
    const idleRuntime = new FakeRuntime(makeSnapshot({ status: { turnState: 'idle' } }))
    const idle = setup({ runtime: idleRuntime, now: () => idleNow })
    await send(idle.stdin, '\x03')
    expect(idleRuntime.interrupts).toBe(0)
    expect(idleRuntime.exits).toBe(0)
    expect(idle.output()).toContain('再按一次 Ctrl+C 退出')
    idleNow += 2500
    await send(idle.stdin, '\x03')
    expect(idleRuntime.exits).toBe(0)
    idleNow += 100
    await send(idle.stdin, '\x03')
    expect(idleRuntime.exits).toBe(1)
  })

  test('Esc 运行中打断；空闲时清空当前输入', async () => {
    const workingRuntime = new FakeRuntime(makeSnapshot({ status: { turnState: 'working' } }))
    const working = setup({ runtime: workingRuntime, escapeDelayMs: 5 })
    await send(working.stdin, '\x1b')
    await wait(30)
    expect(workingRuntime.interrupts).toBe(1)

    const idleRuntime = new FakeRuntime(makeSnapshot({ status: { turnState: 'idle' } }))
    const idle = setup({ runtime: idleRuntime })
    await send(idle.stdin, 'draft text')
    expect(idle.backend.getValue()).toBe('draft text')
    idle.backend.handleKey({ input: '', escape: true })
    expect(idle.backend.getValue()).toBe('')
    expect(idleRuntime.interrupts).toBe(0)
  })
})

describe('bracketed paste', () => {
  test('多行粘贴只进草稿不触发提交，再按一次 Enter 提交整段多行文本', async () => {
    const { backend, runtime, stdin, drafts, output } = setup()
    await send(stdin, '\x1b[200~line1\r\nline2\rline3\x1b[201~')
    expect(backend.getValue()).toBe('line1\nline2\nline3')
    expect(runtime.submitted).toEqual([])
    expect(drafts.map.get('sess-1')).toBe('line1\nline2\nline3')
    expect(output()).toContain('line2')
    await send(stdin, '\r')
    expect(runtime.submitted).toEqual(['line1\nline2\nline3'])
    expect(backend.getValue()).toBe('')
  })

  test('跨 chunk 的 200~/201~ 能识别，粘贴内的 Ctrl+C 不触发中断/退出', async () => {
    const { backend, runtime, stdin } = setup()
    await send(stdin, '\x1b[20')
    await send(stdin, '0~alpha')
    await send(stdin, '\x03beta\r\ngamma\x1b[20')
    expect(runtime.interrupts).toBe(0)
    expect(runtime.exits).toBe(0)
    await send(stdin, '1~')
    expect(backend.getValue()).toBe('alphabeta\ngamma')
    expect(runtime.interrupts).toBe(0)
    expect(runtime.exits).toBe(0)
    expect(runtime.submitted).toEqual([])
    await send(stdin, '\r')
    expect(runtime.submitted).toEqual(['alphabeta\ngamma'])
  })

  test('粘贴结束符与后续按键同 chunk：后续 Enter 正常提交', async () => {
    const { backend, runtime, stdin } = setup()
    await send(stdin, '\x1b[200~pasted\x1b[201~\r')
    expect(runtime.submitted).toEqual(['pasted'])
    expect(backend.getValue()).toBe('')
  })

  test('超长粘贴按上限截断', async () => {
    const { backend, stdin } = setup({ maxPasteLength: 10 })
    await send(stdin, `\x1b[200~${'x'.repeat(50)}\x1b[201~`)
    expect(backend.getValue()).toBe('x'.repeat(10))
  })
})

describe('跨 chunk 转义序列与生命周期清理', () => {
  test('ESC / [ / A 拆包仍按方向键解析，不拆成 Esc+[A', async () => {
    const history = makeHistory()
    history.record([], '旧输入')
    const { backend, stdin } = setup({ history, escapeDelayMs: 500 })
    await send(stdin, 'draft')
    await send(stdin, '\x1b')
    await send(stdin, '[')
    await send(stdin, 'A')
    expect(backend.getValue()).toBe('旧输入')
    expect(stdin.rawModeCalls).toEqual([true])
  })

  test('单独的裸 Esc 不会被吞掉：超时后仍触发打断', async () => {
    const workingRuntime = new FakeRuntime(makeSnapshot({ status: { turnState: 'working' } }))
    const { stdin, backend } = setup({ runtime: workingRuntime, escapeDelayMs: 20 })
    await send(stdin, '\x1b')
    expect(workingRuntime.interrupts).toBe(0)
    await wait(60)
    expect(workingRuntime.interrupts).toBe(1)
    backend.dispose()
  })

  test('stdin end/close 触发安全收尾：恢复 raw mode 并移除所有监听', async () => {
    const { backend, runtime, stdin, stdout } = setup()
    expect(stdin.listenerCount('data')).toBe(1)
    expect(stdin.listenerCount('end')).toBe(1)
    expect(stdin.listenerCount('close')).toBe(1)
    stdin.end()
    await tick()
    expect(backend.isDisposed()).toBe(true)
    expect(stdin.rawModeCalls).toEqual([true, false])
    expect(stdin.listenerCount('data')).toBe(0)
    expect(stdin.listenerCount('end')).toBe(0)
    expect(stdin.listenerCount('close')).toBe(0)
    expect(stdout.listenerCount('resize')).toBe(0)
    expect(runtime.listeners.size).toBe(0)
    // 幂等：再次 dispose 不重复恢复 raw mode
    backend.dispose()
    expect(stdin.rawModeCalls).toEqual([true, false])
  })
})

describe('审批 / 提问 / 计划基础交互', () => {
  test('审批提示 [y/1] 允许一次 等，y/a/p/n 与 1/2/3/4、Esc 调 answerApproval', async () => {
    const approval: ApprovalRequestView = {
      id: 'approval-1',
      toolName: 'bash',
      argsSummary: 'rm -rf build',
      meaning: '删除构建目录',
      reason: '危险操作需要确认',
      risk: 'high',
      suggestedRule: null,
      hardline: false,
      scopes: ['once', 'session', 'always'],
      policy: 'full-access',
      reviewer: 'user',
      mode: 'build',
    }
    const runtime = new FakeRuntime(makeSnapshot({ surfaces: { pendingApproval: approval } }))
    const { stdin, backend, output } = setup({ runtime })
    expect(output()).toContain('需要审批：bash')
    expect(output()).toContain('[y/1] 允许一次')
    expect(output()).toContain('[a/2] 本会话允许')
    expect(output()).toContain('[p/3] 永久允许')
    expect(output()).toContain('[n/4] 拒绝')

    await send(stdin, 'y')
    expect(runtime.approvals).toEqual(['allow-once'])
    await send(stdin, 'a')
    expect(runtime.approvals).toEqual(['allow-once', 'allow-session'])
    await send(stdin, 'p')
    expect(runtime.approvals).toEqual(['allow-once', 'allow-session', 'allow-always'])
    await send(stdin, 'n')
    expect(runtime.approvals).toEqual(['allow-once', 'allow-session', 'allow-always', 'reject'])
    backend.handleKey({ input: '', escape: true })
    expect(runtime.approvals[4]).toBe('reject')
    // 数字键是输入法开着时的备选：1/2/3/4 对应四档（与按钮上的 [y/1] 提示一致）。
    await send(stdin, '1')
    await send(stdin, '2')
    await send(stdin, '3')
    await send(stdin, '4')
    expect(runtime.approvals.slice(5)).toEqual(['allow-once', 'allow-session', 'allow-always', 'reject'])
  })

  test('提问按序号或自由文本作答、Esc 跳过；多题推进题号', async () => {
    const question: AskUserView = {
      id: 'q-1',
      question: '要运行测试吗？',
      options: [{ label: '是' }, { label: '否' }],
      multiSelect: false,
      allowFreeText: true,
    }
    const runtime = new FakeRuntime(makeSnapshot({ surfaces: { pendingQuestion: question } }))
    const { stdin, output } = setup({ runtime, escapeDelayMs: 5 })
    expect(output()).toContain('要运行测试吗？')
    expect(output()).toContain('1. 是')
    expect(output()).toContain('2. 否')

    await send(stdin, '2')
    expect(runtime.questions).toEqual(['否'])
    await send(stdin, 'custom answer')
    expect(output()).toContain('custom answer')
    await send(stdin, '\r')
    expect(runtime.questions).toEqual(['否', 'custom answer'])
    await send(stdin, '\x1b')
    await wait(30)
    expect(runtime.questions).toEqual(['否', 'custom answer', '（用户跳过了这一题）'])

    const multi: AskUserView = {
      id: 'q-2',
      question: '第一题',
      options: [{ label: 'A' }, { label: 'B' }],
      multiSelect: true,
      allowFreeText: false,
      questions: [
        { question: '第一题', options: [{ label: 'A' }, { label: 'B' }], multiSelect: true, allowFreeText: false },
        { question: '第二题', options: [{ label: 'X' }, { label: 'Y' }], multiSelect: false, allowFreeText: false },
      ],
    }
    runtime.notify({ surfaces: { pendingQuestion: multi, pendingApproval: null, pendingPlan: null } })
    expect(output()).toContain('第 1/2 题')
    await send(stdin, '1,2')
    await send(stdin, '\r')
    expect(runtime.questions[3]).toBe('A、B')
    expect(output()).toContain('第 2/2 题')
    await send(stdin, '2')
    expect(runtime.questions[4]).toBe('Y')
  })

  test('计划提示 y/n，y 批准、n 与 Esc 拒绝', async () => {
    const plan: PlanView = { file: 'plans/refactor.md', title: '重构方案', text: '# 计划', decision: 'pending' }
    const runtime = new FakeRuntime(makeSnapshot({ surfaces: { pendingPlan: plan } }))
    const { stdin, backend, output } = setup({ runtime })
    expect(output()).toContain('计划评审：重构方案')
    expect(output()).toContain('[y] 批准开工')
    expect(output()).toContain('[n] 拒绝')
    await send(stdin, 'y')
    expect(runtime.plans).toEqual([{ decision: 'approved' }])
    await send(stdin, 'n')
    expect(runtime.plans).toEqual([{ decision: 'approved' }, { decision: 'rejected' }])
    backend.handleKey({ input: '', escape: true })
    expect(runtime.plans).toEqual([{ decision: 'approved' }, { decision: 'rejected' }, { decision: 'rejected' }])
  })
})

describe('流式期间只重写底部', () => {
  test('状态变化只改写底部状态/输入区，无整屏与备用屏，历史条目不重复', () => {
    const runtime = new FakeRuntime(
      makeSnapshot({
        entries: [{ kind: 'text', id: 1, text: '历史回答' }],
        status: { turnState: 'idle' },
      }),
    )
    const { output } = setup({ runtime })
    expect(output()).toContain('历史回答')
    expect(output()).toContain('❯ ')
    expect(countOccurrences(output(), '历史回答')).toBe(1)

    runtime.notify({ status: { turnState: 'thinking' } })
    expect(output()).toContain('思考中…')
    expect(countOccurrences(output(), '历史回答')).toBe(1)
    expect(output()).not.toMatch(FORBIDDEN_RE)

    runtime.notify({
      entries: [
        ...runtime.snapshot.entries,
        { kind: 'text', id: -1, text: '流式里的字' },
      ],
      status: { turnState: 'working' },
    })
    expect(output()).toContain('执行中…')
    expect(output()).not.toContain('流式里的字')
    expect(countOccurrences(output(), '历史回答')).toBe(1)
    expect(countOccurrences(output(), '思考中…')).toBe(1)
    expect(output()).not.toMatch(FORBIDDEN_RE)
    expect(output()).toContain('\r\x1b[2K')
  })

  test('彩色模式下仍不输出备用屏序列', () => {
    const { output } = setup({ color: true, snapshot: makeSnapshot({ entries: [{ kind: 'text', id: 1, text: '彩色正文' }] }) })
    expect(output()).toContain('\x1b[0;')
    expect(output()).not.toMatch(FORBIDDEN_RE)
  })
})

describe('RawBackend 类与 startRawBackend 等价', () => {
  test('new RawBackend 直接启动并返回句柄方法', async () => {
    const runtime = new FakeRuntime()
    const stdin = makeStdin()
    const stdout = makeStdout()
    const backend = new RawBackend({
      runtime: runtime as unknown as DscRuntime,
      stdin,
      stdout,
      env: {},
      color: false,
      historyStore: makeHistory(),
      draftStore: makeDrafts(),
    })
    cleanups.push(() => {
      if (!backend.isDisposed()) backend.dispose()
      stdin.end()
      stdout.end()
    })
    backend.handleKey('typed')
    expect(backend.getValue()).toBe('typed')
    backend.submit('direct submit')
    expect(runtime.submitted).toEqual(['direct submit'])
    expect(backend.getValue()).toBe('')
    await tick()
    backend.dispose()
  })
})
