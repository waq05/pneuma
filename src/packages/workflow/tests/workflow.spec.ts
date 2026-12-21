/**
 * workflow 包级测试：计划校验、工作流状态机（开始 → 逐步投递 → 完成 / 打断暂停 / 出错）、
 * `/workflow` 命令与 `workflow` 工具、装配行与文档。
 *
 * 用假 ctx 跑真 `apply`：会话只实现 state / appendState / meta / filePath，agent 只记录
 * followup 与 isRunning——引擎的推进全由 `dsc/turn-end` 驱动，所以测试直接触发事件。
 *
 * @module @pneuma/workflow/tests
 */
import { readFileSync } from 'node:fs'
import type { ToolEntry } from '@pneuma/runtime/core/tools.js'
import { describe, expect, test } from 'vitest'
import { workflowPlugin, normalizeWorkflowPlan, describeWorkflow, stepMessageOf, workflowKickoff } from '../index.js'
import type { WorkflowState } from '../state.js'

interface FakeSession {
  meta: { id: string; cwd: string; createdAt: number }
  filePath: string
  states: Map<string, unknown>
  appended: Array<{ id: string; payload: unknown }>
  state(id: string): unknown
  appendState(id: string, payload: unknown): void
}

function newSession(id: string, filePath?: string): FakeSession {
  const states = new Map<string, unknown>()
  const appended: Array<{ id: string; payload: unknown }> = []
  const path = filePath ?? `C:/repo/sessions/${id}.jsonl`
  return {
    meta: { id, cwd: 'C:/repo', createdAt: 1 },
    filePath: path,
    states,
    appended,
    state: (key) => states.get(key),
    appendState(key, payload) {
      // 与真 Session 一致：appendState 只追加一条状态记录，state() 读最后一条。
      states.set(key, payload)
      appended.push({ id: key, payload })
    },
  }
}

interface Harness {
  session: FakeSession
  tools: ToolEntry[]
  commands: Array<{ spec: { name: string; shell?: boolean; duringTask?: string; label?: string }; run: (payload: Record<string, unknown>) => void }>
  projections: Array<{ id: string; order?: number }>
  systems: string[]
  followups: Array<{ text: string; sessionId?: string; origin?: string }>
  notices: string[]
  submits: string[]
  handlers: Map<string, (...args: never[]) => void>
  running: Set<string>
  services: Map<string, unknown>
  sessionFor(filePath: string): FakeSession | undefined
  sessionById(id: string): FakeSession | undefined
  turnEnd(reason: 'completed' | 'aborted' | 'error'): void
  sessionOpen(target?: FakeSession): void
  dispose(): void
}

function createHarness(currentSession?: FakeSession): Harness {
  const session = currentSession ?? newSession('sess-1')
  const otherSessions = new Map<string, FakeSession>()
  otherSessions.set(session.meta.id, session)
  const tools: ToolEntry[] = []
  const commands: Harness['commands'] = []
  const projections: Harness['projections'] = []
  const systems: string[] = []
  const followups: Harness['followups'] = []
  const notices: string[] = []
  const submits: string[] = []
  const handlers = new Map<string, (...args: never[]) => void>()
  const running = new Set<string>()
  const services = new Map<string, unknown>()
  const disposers: Array<() => void> = []

  const agent = {
    followup(text: string, _images?: string[], sessionId?: string, origin?: string) {
      followups.push({
        text,
        ...(sessionId === undefined ? {} : { sessionId }),
        ...(origin === undefined ? {} : { origin }),
      })
    },
    isRunning(filePath: string) {
      return running.has(filePath)
    },
    sessionFor(filePath: string) {
      for (const item of otherSessions.values()) if (item.filePath === filePath) return item
      return undefined
    },
    sessionById(id: string) {
      return otherSessions.get(id)
    },
  }

  const ctx = {
    session: { current: () => session },
    agent,
    get(name: string) {
      return name === 'agent' ? agent : undefined
    },
    tools: {
      register(entry: ToolEntry) {
        tools.push(entry)
        const off = () => undefined
        disposers.push(off)
        return off
      },
    },
    commands: {
      register(
        spec: Harness['commands'][number]['spec'],
        run: Harness['commands'][number]['run'],
      ) {
        commands.push({ spec, run })
        return () => undefined
      },
    },
    prompt: {
      register(id: string, _text: unknown, options?: { order?: number }) {
        projections.push({ id, ...(options?.order === undefined ? {} : { order: options.order }) })
        return () => undefined
      },
    },
    transcript: {
      system(text: string) {
        systems.push(text)
      },
    },
    provide(name: string, service: unknown) {
      services.set(name, service)
    },
    effect(execute: () => unknown) {
      const off = execute()
      const dispose = typeof off === 'function' ? (off as () => void) : () => undefined
      disposers.push(dispose)
      return dispose
    },
    on(event: string, handler: (...args: never[]) => void) {
      handlers.set(event, handler)
      return () => {
        if (handlers.get(event) === handler) handlers.delete(event)
      }
    },
    emit() {},
  }

  workflowPlugin.apply?.(ctx as never, undefined)
  const runtime = {
    submit(text: string) {
      submits.push(text)
    },
    getSnapshot() {
      return { status: { turnState: 'idle' } }
    },
  }

  const harness: Harness = {
    session,
    tools,
    commands,
    projections,
    systems,
    followups,
    notices,
    submits,
    handlers,
    running,
    services,
    sessionFor: (filePath) => agent.sessionFor(filePath),
    sessionById: (id) => agent.sessionById(id),
    turnEnd(reason) {
      const handler = handlers.get('dsc/turn-end') as
        | ((reason: 'completed' | 'aborted' | 'error', signal: { sessionId: string; sessionPath: string }) => void)
        | undefined
      handler?.(reason, { sessionId: session.meta.id, sessionPath: session.filePath })
    },
    sessionOpen(target) {
      const handler = handlers.get('dsc/session-open') as
        | ((payload: { session: FakeSession; filePath: string }) => void)
        | undefined
      const opened = target ?? session
      handler?.({ session: opened, filePath: opened.filePath })
    },
    dispose() {
      for (const off of disposers.splice(0)) {
        try {
          off()
        } catch {
          // 已清理
        }
      }
    },
  }
  return harness
}

const workflowToolOf = (harness: Harness): ToolEntry => {
  const tool = harness.tools.find((entry) => entry.name === 'workflow')
  if (tool === undefined) throw new Error('workflow 工具没注册')
  return tool
}

const workflowStateOf = (harness: Harness): WorkflowState => {
  const state = harness.session.state('workflow') as WorkflowState
  return state
}

const runCtxOf = (session: FakeSession) => ({
  cwd: session.meta.cwd,
  signal: new AbortController().signal,
  sessionId: session.meta.id,
  sessionPath: session.filePath,
})

const runningState = (overrides: Partial<WorkflowState> = {}): WorkflowState => ({
  title: '恢复中的工作流',
  goal: '把活做完',
  steps: [
    { title: '第一步', prompt: '做第一步' },
    { title: '第二步', prompt: '做第二步' },
    { title: '第三步', prompt: '做第三步' },
  ],
  index: 1,
  phase: 'running',
  startedAt: 1,
  updatedAt: 1,
  ...overrides,
})

const commandOf = (harness: Harness, name: string) => {
  const found = harness.commands.find((entry) => entry.spec.name === name)
  if (found === undefined) throw new Error(`命令 ${name} 没注册`)
  return found
}

describe('计划校验与文案', () => {
  test('空步骤 / 超 12 步 / 缺 prompt / 过长都明确抛错', () => {
    expect(() => normalizeWorkflowPlan({ steps: [] })).toThrow('steps 不能为空')
    expect(() =>
      normalizeWorkflowPlan({ steps: Array.from({ length: 13 }, (_, index) => ({ prompt: `第${String(index)}步` })) }),
    ).toThrow('最多 12 步')
    expect(() => normalizeWorkflowPlan({ steps: [{ title: '只有标题' }] })).toThrow('缺 prompt')
    expect(() => normalizeWorkflowPlan({ steps: [{ prompt: 'x'.repeat(8_001) }] })).toThrow('超过')
    const long = Array.from({ length: 5 }, () => ({ prompt: 'x'.repeat(7_000) }))
    expect(() => normalizeWorkflowPlan({ steps: long })).toThrow('合计超过')
  })

  test('标题与步骤标题有兜底，空白裁剪', () => {
    const plan = normalizeWorkflowPlan({
      goal: '  完成迁移  ',
      steps: [{ title: '  ', prompt: '  先读代码  ' }, { title: '写测试', prompt: '补单测' }],
    })
    expect(plan.title).toBe('完成迁移')
    expect(plan.goal).toBe('完成迁移')
    expect(plan.steps[0]?.title).toBe('第 1 步：先读代码')
    expect(plan.steps[0]?.prompt).toBe('先读代码')
    expect(plan.steps[1]?.title).toBe('写测试')
  })

  test('kickoff 与每步提示都点明工作流工具 / 机器投递', () => {
    expect(workflowKickoff('修掉登录 bug')).toContain('workflow')
    expect(workflowKickoff('修掉登录 bug')).toContain('action=start')
    const state: WorkflowState = {
      title: '登录修复',
      goal: '修好登录',
      steps: [{ title: '定位', prompt: '看日志' }],
      index: 0,
      phase: 'running',
      startedAt: 1,
      updatedAt: 1,
    }
    const message = stepMessageOf(state, 0)
    expect(message).toContain('第 1/1 步：定位')
    expect(message).toContain('不是用户当下新说的')
    expect(message).toContain('看日志')
    expect(describeWorkflow(state)).toContain('进行中')
    expect(describeWorkflow(null)).toContain('没有工作流')
  })
})

describe('工作流引擎：开始 → 逐步投递 → 完成', () => {
  test('工具 start 只登记计划，本轮结束才投第 1 步；每步正常结束推进一步，最后完成', async () => {
    const harness = createHarness()
    harness.running.add(harness.session.filePath)
    const tool = workflowToolOf(harness)
    const started = await tool.run(
      {
        action: 'start',
        title: '三步修 bug',
        goal: '把登录修好',
        steps: [
          { title: '定位', prompt: '先看报错日志' },
          { title: '修复', prompt: '改掉问题并补测试' },
          { title: '验证', prompt: '跑测试并汇报' },
        ],
      },
      runCtxOf(harness.session) as never,
    )
    expect(started).toContain('已启动工作流「三步修 bug」')
    expect(harness.followups).toHaveLength(0)
    let state = workflowStateOf(harness)
    expect(state.phase).toBe('running')
    expect(state.index).toBe(-1)

    // 规划这一轮结束 → 投第 1 步。
    harness.running.delete(harness.session.filePath)
    harness.turnEnd('completed')
    expect(harness.followups).toHaveLength(1)
    expect(harness.followups[0]).toMatchObject({
      sessionId: harness.session.meta.id,
      origin: 'notice',
    })
    expect(harness.followups[0]?.text).toContain('先看报错日志')
    expect(harness.followups[0]?.text).toContain('第 1/3 步')
    state = workflowStateOf(harness)
    expect(state.index).toBe(0)
    expect(state.phase).toBe('running')

    // 第 1 步完成 → 投第 2 步。
    harness.turnEnd('completed')
    expect(harness.followups).toHaveLength(2)
    expect(harness.followups[1]?.text).toContain('改掉问题并补测试')
    expect(harness.followups[1]?.text).toContain('第 2/3 步')
    expect(workflowStateOf(harness).index).toBe(1)

    // 第 2 步完成 → 投第 3 步。
    harness.turnEnd('completed')
    expect(harness.followups).toHaveLength(3)
    expect(harness.followups[2]?.text).toContain('跑测试并汇报')
    expect(workflowStateOf(harness).index).toBe(2)

    // 最后一步完成 → 标记完成，不再投递。
    harness.turnEnd('completed')
    expect(harness.followups).toHaveLength(3)
    state = workflowStateOf(harness)
    expect(state.phase).toBe('completed')
    expect(state.index).toBe(2)
    expect(harness.systems.some((text) => text.includes('已完成（3 步）'))).toBe(true)
    // 完成后再收到 turn-end 不动。
    harness.turnEnd('completed')
    expect(harness.followups).toHaveLength(3)
    harness.dispose()
  })

  test('被打断转 paused、resume 重投当前步；出错转 failed；正在跑时 resume 拒绝', async () => {
    const harness = createHarness()
    const tool = workflowToolOf(harness)
    await tool.run(
      {
        action: 'start',
        title: '两步活',
        steps: [
          { title: '第一步', prompt: '做第一步' },
          { title: '第二步', prompt: '做第二步' },
        ],
      },
      runCtxOf(harness.session) as never,
    )
    harness.turnEnd('completed')
    expect(harness.followups).toHaveLength(1)
    expect(workflowStateOf(harness).index).toBe(0)

    // 第 1 步回合被打断：暂停，不投下一步。
    harness.turnEnd('aborted')
    expect(workflowStateOf(harness).phase).toBe('paused')
    expect(harness.followups).toHaveLength(1)
    expect(harness.systems.some((text) => text.includes('已暂停'))).toBe(true)

    // 回合还在跑时 /workflow resume 不插队。
    harness.running.add(harness.session.filePath)
    const command = commandOf(harness, 'workflow')
    command.run({ args: ['resume'], ui: { notice: (text: string) => harness.notices.push(text) }, runtime: { submit: (text: string) => harness.submits.push(text) } })
    expect(harness.followups).toHaveLength(1)
    expect(harness.notices.at(-1)).toContain('当前回合还在跑')
    harness.running.delete(harness.session.filePath)

    // 空闲后 resume 重投当前步（同一步，不跳）。
    command.run({ args: ['resume'], ui: { notice: (text: string) => harness.notices.push(text) }, runtime: { submit: (text: string) => harness.submits.push(text) } })
    expect(harness.followups).toHaveLength(2)
    expect(harness.followups[1]?.text).toContain('做第一步')
    expect(workflowStateOf(harness).phase).toBe('running')

    // 出错：标 failed；随后可 resume 同一回合步骤前先 pause/fail 状态允许。
    harness.turnEnd('error')
    expect(workflowStateOf(harness).phase).toBe('failed')
    expect(harness.systems.some((text) => text.includes('失败'))).toBe(true)
    command.run({ args: ['resume'], ui: { notice: (text: string) => harness.notices.push(text) }, runtime: { submit: (text: string) => harness.submits.push(text) } })
    expect(harness.followups).toHaveLength(3)
    expect(harness.followups[2]?.text).toContain('做第一步')
    // 这一步跑完进入第 2 步（index 1）再完成。
    harness.turnEnd('completed')
    expect(harness.followups).toHaveLength(4)
    expect(harness.followups[3]?.text).toContain('做第二步')
    harness.turnEnd('completed')
    expect(workflowStateOf(harness).phase).toBe('completed')
    harness.dispose()
  })

  test('stop 命令把运行中 / 暂停中的工作流转 cancelled；之后 turn-end 不推进', async () => {
    const harness = createHarness()
    const tool = workflowToolOf(harness)
    await tool.run(
      { action: 'start', title: '停止测试', steps: [{ prompt: '一件事' }] },
      runCtxOf(harness.session) as never,
    )
    harness.turnEnd('completed')
    expect(workflowStateOf(harness).index).toBe(0)
    commandOf(harness, 'workflow').run({
      args: ['stop'],
      ui: { notice: (text: string) => harness.notices.push(text) },
      runtime: { submit: () => undefined },
    })
    expect(workflowStateOf(harness).phase).toBe('cancelled')
    expect(harness.notices.at(-1)).toContain('已停止工作流')
    const before = harness.followups.length
    harness.turnEnd('completed')
    expect(harness.followups).toHaveLength(before)
    harness.dispose()
  })
})

describe('宿主重启对账与工具 resume', () => {
  test('启动恢复的 running 状态对账成 paused（原因写明宿主重启），普通回合结束不再推进', () => {
    const restored = newSession('sess-restart')
    restored.appendState('workflow', runningState({ index: 1 }))
    const harness = createHarness(restored)
    expect(workflowStateOf(harness).phase).toBe('paused')
    expect(workflowStateOf(harness).error).toBe('宿主重启，当前步未完成')
    expect(harness.systems.some((text) => text.includes('宿主重启，当前步未完成'))).toBe(true)

    harness.turnEnd('completed')
    expect(harness.followups).toHaveLength(0)
    expect(workflowStateOf(harness).phase).toBe('paused')
    expect(workflowStateOf(harness).index).toBe(1)
    harness.dispose()
  })

  test('会话打开时 running 且无 agent 在跑 → paused；确实在跑的工作流不动', async () => {
    const stale = createHarness()
    stale.session.appendState('workflow', runningState({ index: 0 }))
    stale.sessionOpen()
    expect(workflowStateOf(stale).phase).toBe('paused')
    expect(workflowStateOf(stale).error).toBe('宿主重启，当前步未完成')
    stale.turnEnd('completed')
    expect(stale.followups).toHaveLength(0)
    stale.dispose()

    const live = createHarness()
    const tool = workflowToolOf(live)
    await tool.run(
      { action: 'start', title: '运行中', steps: [{ prompt: '一' }, { prompt: '二' }] },
      runCtxOf(live.session) as never,
    )
    live.turnEnd('completed')
    expect(workflowStateOf(live).index).toBe(0)
    live.running.add(live.session.filePath)
    live.sessionOpen()
    expect(workflowStateOf(live).phase).toBe('running')
    expect(workflowStateOf(live).index).toBe(0)
    live.dispose()
  })

  test('turn-end 校验投递来源：不是本进程 dispatch 发起的完成回合只暂停、不跳步', () => {
    const harness = createHarness()
    // apply 之后才出现的 running 状态（apply 时无法对账）：turn-end 这一道兜住。
    harness.session.appendState('workflow', runningState({ index: 1 }))
    harness.turnEnd('completed')
    expect(harness.followups).toHaveLength(0)
    expect(workflowStateOf(harness).phase).toBe('paused')
    expect(workflowStateOf(harness).error).toBe('宿主重启，当前步未完成')
    expect(workflowStateOf(harness).index).toBe(1)
    harness.dispose()
  })

  test('工具 resume：回合内调用不报错，本回合结束再投递当前步（不跳步）', async () => {
    const harness = createHarness()
    const tool = workflowToolOf(harness)
    await tool.run(
      { action: 'start', title: '恢复测试', steps: [{ title: '一', prompt: '做第一步' }, { title: '二', prompt: '做第二步' }] },
      runCtxOf(harness.session) as never,
    )
    harness.turnEnd('completed')
    expect(harness.followups).toHaveLength(1)
    expect(workflowStateOf(harness).index).toBe(0)
    harness.turnEnd('aborted')
    expect(workflowStateOf(harness).phase).toBe('paused')

    // 工具只能在回合内被调用：isRunning 为真时也不该失败或当场插队。
    harness.running.add(harness.session.filePath)
    const result = await tool.run({ action: 'resume' }, runCtxOf(harness.session) as never)
    expect(result).toContain('已安排在本回合结束后恢复')
    expect(result).toContain('第 1 步')
    expect(harness.followups).toHaveLength(1)
    expect(workflowStateOf(harness).phase).toBe('paused')
    harness.running.delete(harness.session.filePath)

    // 本回合正常结束 → 投递当前步（第 1 步），不往后跳。
    harness.turnEnd('completed')
    expect(harness.followups).toHaveLength(2)
    expect(harness.followups[1]?.text).toContain('做第一步')
    expect(workflowStateOf(harness).phase).toBe('running')
    expect(workflowStateOf(harness).index).toBe(0)
    harness.dispose()
  })

  test('工具 resume：当前回合正是执行中的步骤时只回「无需恢复」，不重复投递', async () => {
    const harness = createHarness()
    const tool = workflowToolOf(harness)
    await tool.run(
      { action: 'start', title: '活跃测试', steps: [{ title: '一', prompt: '做一' }, { title: '二', prompt: '做二' }] },
      runCtxOf(harness.session) as never,
    )
    harness.turnEnd('completed')
    expect(workflowStateOf(harness).index).toBe(0)
    const result = await tool.run({ action: 'resume' }, runCtxOf(harness.session) as never)
    expect(result).toContain('无需恢复')
    expect(harness.followups).toHaveLength(1)
    expect(workflowStateOf(harness).index).toBe(0)

    harness.turnEnd('completed')
    expect(harness.followups).toHaveLength(2)
    expect(harness.followups[1]?.text).toContain('做二')
    expect(workflowStateOf(harness).index).toBe(1)
    harness.dispose()
  })

  test('工具 resume：重启遗留的 running 状态也能标记待恢复，按当前步投递', async () => {
    const harness = createHarness()
    harness.session.appendState('workflow', runningState({ index: 1 }))
    harness.running.add(harness.session.filePath)
    const tool = workflowToolOf(harness)
    const result = await tool.run({ action: 'resume' }, runCtxOf(harness.session) as never)
    expect(result).toContain('已安排在本回合结束后恢复')
    expect(result).toContain('第 2 步')
    expect(harness.followups).toHaveLength(0)
    harness.running.delete(harness.session.filePath)

    harness.turnEnd('completed')
    expect(harness.followups).toHaveLength(1)
    expect(harness.followups[0]?.text).toContain('第 2/3 步')
    expect(harness.followups[0]?.text).toContain('做第二步')
    expect(workflowStateOf(harness).phase).toBe('running')
    expect(workflowStateOf(harness).index).toBe(1)
    harness.dispose()
  })
})

describe('/workflow 命令、工具状态与装配', () => {
  test('/workflow <目标> 交给模型 kickoff；空参数 / status 给说明', () => {
    const harness = createHarness()
    const command = commandOf(harness, 'workflow')
    expect(command.spec.shell).toBe(true)
    expect(command.spec.duringTask).toBe('deny')
    expect(command.spec.label).toBe('工作流')
    const ui = { notice: (text: string) => harness.notices.push(text) }
    const runtime = { submit: (text: string) => harness.submits.push(text) }
    command.run({ args: ['修掉', '登录', 'bug'], ui, runtime })
    expect(harness.submits).toHaveLength(1)
    expect(harness.submits[0]).toContain('请用工作流完成下面的任务：修掉 登录 bug')
    expect(harness.submits[0]).toContain('workflow')
    command.run({ args: [], ui, runtime })
    expect(harness.notices.at(-1)).toContain('当前没有工作流')
    harness.dispose()
  })

  test('工具 status / stop / resume / 未知 action 与参数错误', async () => {
    const harness = createHarness()
    const tool = workflowToolOf(harness)
    const runCtx = runCtxOf(harness.session) as never
    expect(tool.parameters.required).toEqual(['action'])
    expect(await tool.run({ action: 'status' }, runCtx)).toContain('当前没有工作流')
    expect(await tool.run({ action: 'stop' }, runCtx)).toBe('当前没有工作流')
    await expect(tool.run({ action: 'resume' }, runCtx)).rejects.toThrow('当前没有工作流')
    await expect(tool.run({ action: 'bogus' }, runCtx)).rejects.toThrow('action 只支持')
    await expect(tool.run({ action: 'start', steps: [] }, runCtx)).rejects.toThrow('steps 不能为空')
    await tool.run(
      { action: 'start', title: '状态工具', steps: [{ title: '一步', prompt: '做' }] },
      runCtx,
    )
    expect(await tool.run({ action: 'status' }, runCtx)).toContain('状态工具')
    expect(await tool.run({ action: 'stop' }, runCtx)).toContain('已停止工作流')
    const service = harness.services.get('workflow') as { current(): unknown }
    expect(service.current()).toMatchObject({ title: '状态工具', phase: 'cancelled' })
    harness.dispose()
  })

  test('装配：命令 / 工具 / 系统提示段 / workflow 服务都在；README 两段齐', () => {
    const harness = createHarness()
    expect(harness.tools.map((entry) => entry.name)).toEqual(['workflow'])
    expect(harness.commands.map((entry) => entry.spec.name)).toEqual(['workflow'])
    expect(harness.projections).toEqual([{ id: 'workflow', order: 45 }])
    expect(harness.services.has('workflow')).toBe(true)
    const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8')
    expect(readme).toContain('## Model Experience')
    expect(readme).toContain('## Known Limitations')
    const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
    expect(patch).toContain('id: workflow')
    expect(patch).toContain("name: '@pneuma/workflow'")
    expect(workflowPlugin.name).toBe('workflow')
    harness.dispose()
  })
})
