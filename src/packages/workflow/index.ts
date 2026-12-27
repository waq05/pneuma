/**
 * workflow 插件：多步工作流（`/workflow` 命令 + `workflow` 工具 + 逐步自动执行引擎）。
 *
 * 一次工作流 = 模型给出的 1–12 步计划（每步一个标题与一段 prompt）。用户用
 * `/workflow <目标>` 发起后，模型调用 `workflow(action=start, steps=[...])` 提交计划；
 * 本轮正常结束后，宿主把第 1 步的 prompt 作为机器投递（origin=notice）补进同一会话，
 * 每步正常结束再自动进入下一步，直到最后一步完成。步骤之间沿用同一会话与上下文，
 * 所有工具调用照常过审批与守卫。
 *
 * 与 ZCode 动态工作流的关系：入口语义一致（`/workflow` 是用户发起工作流的门，
 * 加号菜单只列「工作流」并插入 `/workflow `），但这里不执行用户/模型写的 TypeScript
 * 脚本——Numa 没有脚本沙箱化的子代理运行时，先用「同会话逐步 prompt + 工具」把多步
 * 工作流补齐（可观察、可打断、可恢复）。
 *
 * 持久化：工作流状态存在会话状态条目 `'workflow'` 里（append-only 状态记录），恢复会话
 * 时还在；宿主重启后正在跑的那一步不会自己续，用 `/workflow resume` 重新投递当前步。
 *
 * @module dsc/plugins/workflow
 */
import type { Plugin } from '@deepseek-ai/cordis'
import type { Session } from '@pneuma/runtime/core/session.js'
import type { ToolEntry } from '@pneuma/runtime/core/tools.js'
import type { WorkflowPhase, WorkflowState, WorkflowStep } from './state.js'

export type { WorkflowPhase, WorkflowState, WorkflowStep } from './state.js'

declare module '@pneuma/runtime/core/session.js' {
  interface SessionStateMap {
    /** 当前会话最近一次工作流（完成 / 停止后仍留着给状态查看，新的 start 覆盖它）。 */
    workflow: WorkflowState | null
  }
}

/** 一条工作流最多几步（防止模型把一次任务拆成几十步失控）。 */
export const MAX_WORKFLOW_STEPS = 12
/** 单步 prompt 上限（字符）。 */
const MAX_STEP_PROMPT_CHARS = 8_000
/** 全部步骤 prompt 合计上限（字符）。 */
const MAX_TOTAL_PROMPT_CHARS = 32_000
/** 工作流标题上限（字符）。 */
const MAX_TITLE_CHARS = 60
/** 目标说明上限（字符）。 */
const MAX_GOAL_CHARS = 2_000
/** 单步标题上限（字符）。 */
const MAX_STEP_TITLE_CHARS = 60

const PROMPT_GUIDE =
  '你有 workflow 工具：用户明确要「工作流 / workflow」或多步自动推进一件事时，调用 ' +
  'workflow(action=start, title, goal, steps) 提交 1–12 步计划（每步给 title 与可直接执行的 prompt）。' +
  '宿主会在本轮正常结束后按顺序自动把每一步 prompt 作为新的输入投给你：一次只完成当前这一步，' +
  '正常结束本轮，宿主会接着发下一步；不要自己在一条回复里模拟多步，也不要假装已经启动了工作流。' +
  '查看 / 中止 / 恢复用 workflow(action=status|stop|resume)；resume 在回合内调用只会标记「本回合结束后恢复当前步」，不会当场插队。' +
  '每一步必须能独立验收，后一步可以依赖前一步留下的上下文与结果。'

/** 状态展示的中文短名。 */
const PHASE_LABEL: Record<WorkflowPhase, string> = {
  running: '进行中',
  paused: '已暂停',
  completed: '已完成',
  failed: '失败',
  cancelled: '已停止',
}

/**
 * 校验并归一模型给的计划。任何一项不合法都抛错（错误会作为工具失败原文回给模型）。
 */
export function normalizeWorkflowPlan(input: {
  title?: unknown
  goal?: unknown
  steps?: unknown
}): { title: string; goal: string; steps: WorkflowStep[] } {
  const rawSteps = input.steps
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
    throw new Error('steps 不能为空：给 1–12 个 { title, prompt } 步骤')
  }
  if (rawSteps.length > MAX_WORKFLOW_STEPS) {
    throw new Error(`steps 最多 ${String(MAX_WORKFLOW_STEPS)} 步（收到 ${String(rawSteps.length)} 步），请合并步骤`)
  }
  let total = 0
  const steps: WorkflowStep[] = rawSteps.map((raw, index) => {
    if (raw === null || typeof raw !== 'object') {
      throw new Error(`第 ${String(index + 1)} 步不是对象：要 { title, prompt }`)
    }
    const record = raw as { title?: unknown; prompt?: unknown }
    const prompt = typeof record.prompt === 'string' ? record.prompt.trim() : ''
    if (prompt === '') throw new Error(`第 ${String(index + 1)} 步缺 prompt（这一步要模型做什么）`)
    if (prompt.length > MAX_STEP_PROMPT_CHARS) {
      throw new Error(`第 ${String(index + 1)} 步 prompt 超过 ${String(MAX_STEP_PROMPT_CHARS)} 字，请精简`)
    }
    total += prompt.length
    if (total > MAX_TOTAL_PROMPT_CHARS) {
      throw new Error(`所有步骤 prompt 合计超过 ${String(MAX_TOTAL_PROMPT_CHARS)} 字，请压缩计划`)
    }
    const rawTitle = typeof record.title === 'string' ? record.title.trim() : ''
    const firstLine = prompt.split('\n')[0]?.trim() ?? ''
    const title = (rawTitle === '' ? `第 ${String(index + 1)} 步：${firstLine}` : rawTitle).slice(0, MAX_STEP_TITLE_CHARS)
    return { title: title === '' ? `第 ${String(index + 1)} 步` : title, prompt }
  })
  const titleRaw = typeof input.title === 'string' ? input.title.trim() : ''
  const goalRaw = typeof input.goal === 'string' ? input.goal.trim() : ''
  return {
    title: (titleRaw === '' ? (goalRaw === '' ? '工作流' : goalRaw) : titleRaw).slice(0, MAX_TITLE_CHARS),
    goal: goalRaw.slice(0, MAX_GOAL_CHARS),
    steps,
  }
}

/** `/workflow <目标>` 投给模型的那句话：要求它先拆计划，再让宿主逐步执行。 */
export function workflowKickoff(goal: string): string {
  return (
    `请用工作流完成下面的任务：${goal.trim()}\n\n` +
    '先调用 workflow 工具（action=start）提交步骤计划：每一步写清 title 与可直接执行的 prompt，' +
    `1–${String(MAX_WORKFLOW_STEPS)} 步，按先后顺序，后一步可以依赖前一步的结果。` +
    '提交后本轮正常结束，宿主会自动从第 1 步起逐步执行；不要自己在后续纯文本里模拟全部步骤。'
  )
}

/** 第 index 步投给模型的提示词（机器投递原文，不是用户当下新打的字）。 */
export function stepMessageOf(state: WorkflowState, index: number): string {
  const step = state.steps[index]
  if (step === undefined) throw new Error(`工作流没有第 ${String(index + 1)} 步`)
  return (
    `（工作流「${state.title}」第 ${String(index + 1)}/${String(state.steps.length)} 步：${step.title}）\n` +
    '这是宿主按已提交的工作流计划自动投递的步骤，不是用户当下新说的。' +
    '请专注完成本步后正常结束本轮；宿主会自动进入下一步，不要自行开始其它步骤。\n' +
    `工作流目标：${state.goal === '' ? state.title : state.goal}\n\n` +
    `本步要求：\n${step.prompt}`
  )
}

/** 工作流一行摘要（/workflow 与 status 动作共用）。 */
export function describeWorkflow(state: WorkflowState | null): string {
  if (state === null) {
    return '当前没有工作流。用法：/workflow <目标>（模型拆解步骤后由宿主逐步执行）；/workflow status|stop|resume 控制。'
  }
  const total = state.steps.length
  const done = state.phase === 'completed' ? total : Math.max(0, state.index)
  const current =
    state.index >= 0 && state.index < total && (state.phase === 'running' || state.phase === 'paused' || state.phase === 'failed')
      ? `｜当前第 ${String(state.index + 1)} 步「${state.steps[state.index]?.title ?? ''}」`
      : ''
  const error = state.error === undefined || state.error === '' ? '' : `｜原因：${state.error}`
  return (
    `工作流「${state.title}」｜${PHASE_LABEL[state.phase]}｜进度 ${String(done)}/${String(total)} 步${current}${error}\n` +
    state.steps.map((step, index) => `  ${String(index + 1)}. ${step.title}`).join('\n')
  )
}

/** 校验从会话状态里读回来的是不是一份完整工作流（老日志 / 坏数据当没有）。 */
function asWorkflowState(value: unknown): WorkflowState | null {
  if (value === null || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  if (typeof record['title'] !== 'string') return null
  if (typeof record['index'] !== 'number' || !Number.isFinite(record['index'])) return null
  if (!Array.isArray(record['steps'])) return null
  if (typeof record['phase'] !== 'string') return null
  const steps: WorkflowStep[] = []
  for (const raw of record['steps']) {
    if (raw === null || typeof raw !== 'object') return null
    const step = raw as { title?: unknown; prompt?: unknown }
    if (typeof step.title !== 'string' || typeof step.prompt !== 'string') return null
    steps.push({ title: step.title, prompt: step.prompt })
  }
  return {
    title: record['title'],
    goal: typeof record['goal'] === 'string' ? record['goal'] : '',
    steps,
    index: record['index'],
    phase: record['phase'] as WorkflowPhase,
    startedAt: typeof record['startedAt'] === 'number' ? record['startedAt'] : 0,
    updatedAt: typeof record['updatedAt'] === 'number' ? record['updatedAt'] : 0,
    ...(typeof record['error'] === 'string' && record['error'] !== '' ? { error: record['error'] } : {}),
  }
}

export const workflowPlugin: Plugin.Object = {
  name: 'workflow',
  provide: 'workflow',
  inject: ['session', 'commands', 'tools', 'agent', 'transcript', 'prompt'],
  apply(ctx) {
    const stateOf = (session: Session): WorkflowState | null => asWorkflowState(session.state('workflow'))

    /**
     * 本进程里真正投递出去的步骤下标（按会话 id）：turn-end 推进前用它校验这一回合
     * 确由 dispatch 发起。-1 = 规划回合创建了工作流、还没投第一步。
     */
    const dispatchedStep = new Map<string, number>()
    /** 工具路径 `resume` 的「本回合结束后恢复当前步」标记（按会话 id）。 */
    const pendingResume = new Set<string>()

    const touch = (): void => {
      ctx.emit('dsc/changed')
    }

    const persist = (session: Session, state: WorkflowState): void => {
      session.appendState('workflow', state)
      touch()
    }

    /** 进度行只写进正在查看会话的转录；后台会话不污染当前视图。 */
    const notify = (session: Session, text: string): void => {
      if (ctx.session.current().meta.id === session.meta.id) ctx.transcript.system(text)
    }

    /** 把第 index 步投进目标会话（origin=notice，走 agent 的排队通道）。 */
    const dispatch = (session: Session, state: WorkflowState, index: number): void => {
      const step = state.steps[index]
      if (step === undefined) return
      const next: WorkflowState = {
        ...state,
        index,
        phase: 'running',
        updatedAt: Date.now(),
        error: undefined,
      }
      delete next.error
      persist(session, next)
      dispatchedStep.set(session.meta.id, index)
      const text = stepMessageOf(next, index)
      try {
        ctx.agent.followup(text, undefined, session.meta.id, 'notice')
        notify(session, `工作流「${state.title}」第 ${String(index + 1)}/${String(state.steps.length)} 步：${step.title}`)
      } catch (error) {
        dispatchedStep.delete(session.meta.id)
        const failed: WorkflowState = {
          ...next,
          phase: 'failed',
          updatedAt: Date.now(),
          error: `投递失败：${error instanceof Error ? error.message : String(error)}`,
        }
        persist(session, failed)
        notify(session, `工作流「${state.title}」第 ${String(index + 1)} 步没能投递：${failed.error ?? ''}`)
      }
    }

    /** 把下标夹进当前计划范围（-1 也表示从第 1 步开始）。 */
    const stepIndex = (state: WorkflowState): number =>
      Math.max(0, Math.min(state.index < 0 ? 0 : state.index, state.steps.length - 1))

    /** 新建并登记一份工作流；步骤从第一步开始由 turn-end 引擎推进。 */
    const start = (
      session: Session,
      input: { title?: unknown; goal?: unknown; steps?: unknown },
    ): WorkflowState => {
      const plan = normalizeWorkflowPlan(input)
      const now = Date.now()
      const state: WorkflowState = {
        title: plan.title,
        goal: plan.goal,
        steps: plan.steps,
        index: -1,
        phase: 'running',
        startedAt: now,
        updatedAt: now,
      }
      persist(session, state)
      pendingResume.delete(session.meta.id)
      dispatchedStep.set(session.meta.id, -1)
      return state
    }

    const stop = (session: Session, reason = '用户停止'): WorkflowState | null => {
      const state = stateOf(session)
      if (state === null) return null
      if (state.phase === 'completed' || state.phase === 'cancelled') return state
      const next: WorkflowState = { ...state, phase: 'cancelled', updatedAt: Date.now(), error: reason }
      dispatchedStep.delete(session.meta.id)
      pendingResume.delete(session.meta.id)
      persist(session, next)
      notify(session, `已停止工作流「${state.title}」`)
      return next
    }

    const fail = (session: Session, state: WorkflowState, reason: string): WorkflowState => {
      const next: WorkflowState = { ...state, phase: 'failed', updatedAt: Date.now(), error: reason }
      dispatchedStep.delete(session.meta.id)
      persist(session, next)
      notify(session, `工作流「${state.title}」失败：${reason}（/workflow resume 重试当前步，或 /workflow stop 停止）`)
      return next
    }

    const pause = (session: Session, state: WorkflowState, reason: string): WorkflowState => {
      const next: WorkflowState = { ...state, phase: 'paused', updatedAt: Date.now(), error: reason }
      dispatchedStep.delete(session.meta.id)
      persist(session, next)
      notify(session, `工作流「${state.title}」已暂停：${reason}（/workflow resume 继续当前步，或 /workflow stop 停止）`)
      return next
    }

    const complete = (session: Session, state: WorkflowState): WorkflowState => {
      const next: WorkflowState = {
        ...state,
        index: state.steps.length - 1,
        phase: 'completed',
        updatedAt: Date.now(),
      }
      delete next.error
      dispatchedStep.delete(session.meta.id)
      persist(session, next)
      notify(session, `工作流「${state.title}」已完成（${String(state.steps.length)} 步）`)
      return next
    }

    /**
     * 宿主重启后会话状态里可能还留着 `running`：打开/启动时若那条会话并没有 agent 在跑，
     * 对账成 `paused`（原因写明宿主重启），免得下一条普通消息答完被引擎当成「当前步完成」
     * 往后跳步。
     */
    const reconcile = (session: Session): void => {
      const state = stateOf(session)
      if (state === null || state.phase !== 'running') return
      if (ctx.agent.isRunning(session.filePath)) return
      pause(session, state, '宿主重启，当前步未完成')
    }

    /** 恢复：从当前步（没开始过就从第 1 步）重新投递。 */
    const resume = (session: Session): { ok: boolean; text: string } => {
      const state = stateOf(session)
      if (state === null) return { ok: false, text: '当前没有工作流' }
      if (state.phase === 'completed') return { ok: false, text: `工作流「${state.title}」已经完成` }
      if (state.phase === 'cancelled') return { ok: false, text: `工作流「${state.title}」已停止：用 /workflow 重新发起` }
      if (state.phase === 'running' && ctx.agent.isRunning(session.filePath)) {
        return { ok: false, text: `工作流「${state.title}」正在运行` }
      }
      // 非 running 阶段要重新投递一步：当前回合还在跑时不能插队（否则这一轮结束时
      // 引擎会把这条投递当成「上一步已完成」再推进一步，平白跳步）。
      if (ctx.agent.isRunning(session.filePath)) {
        return { ok: false, text: '当前回合还在跑：等它结束或打断后再恢复工作流' }
      }
      const index = stepIndex(state)
      dispatch(session, state, index)
      return { ok: true, text: `继续工作流「${state.title}」第 ${String(index + 1)} 步` }
    }

    /**
     * 工具路径的恢复：工具只能在回合内被调用（此时 isRunning 恒为真），所以不查它、
     * 也不当场 throw，只记下「本回合结束后恢复当前步」，由 turn-end 引擎真正投递。
     */
    const requestResume = (session: Session): { ok: boolean; text: string } => {
      const state = stateOf(session)
      if (state === null) return { ok: false, text: '当前没有工作流' }
      if (state.phase === 'completed') return { ok: false, text: `工作流「${state.title}」已经完成` }
      if (state.phase === 'cancelled') return { ok: false, text: `工作流「${state.title}」已停止：用 /workflow 重新发起` }
      const live = dispatchedStep.get(session.meta.id)
      const active = state.phase === 'running' && live === state.index
      if (active) {
        return { ok: true, text: `工作流「${state.title}」正在运行，本回合结束后会按计划继续，无需恢复` }
      }
      pendingResume.add(session.meta.id)
      const index = stepIndex(state)
      return {
        ok: true,
        text: `已安排在本回合结束后恢复工作流「${state.title}」第 ${String(index + 1)} 步（当前回合结束后由宿主投递）`,
      }
    }

    /** 一轮结束的推进：完成 → 下一步 / 结束；打断 → 暂停；出错 → 失败。 */
    const onTurnEnd = (reason: 'completed' | 'aborted' | 'error', signal: { sessionId: string; sessionPath?: string }): void => {
      const agent = ctx.get('agent')
      const target =
        (signal.sessionPath === undefined || signal.sessionPath === ''
          ? undefined
          : agent?.sessionFor(signal.sessionPath)) ??
        agent?.sessionById(signal.sessionId) ??
        (ctx.session.current().meta.id === signal.sessionId ? ctx.session.current() : undefined)
      if (target === undefined) return
      const state = stateOf(target)
      const wantsResume = pendingResume.delete(target.meta.id)
      if (state === null) {
        dispatchedStep.delete(target.meta.id)
        return
      }
      if (reason === 'aborted') {
        dispatchedStep.delete(target.meta.id)
        if (state.phase === 'running') pause(target, state, '回合被打断')
        return
      }
      if (reason === 'error') {
        dispatchedStep.delete(target.meta.id)
        if (state.phase === 'running') fail(target, state, '回合出错')
        return
      }
      if (wantsResume && state.phase !== 'completed' && state.phase !== 'cancelled') {
        dispatch(target, state, stepIndex(state))
        return
      }
      if (state.phase !== 'running') {
        dispatchedStep.delete(target.meta.id)
        return
      }
      const live = dispatchedStep.get(target.meta.id)
      const expected = state.index < 0 ? -1 : state.index
      if (live !== expected) {
        // 状态说 running，但这一回合不是本进程 dispatch 发起的（典型：宿主重启后
        // 状态还卡在 running）：先暂停在当前步，不让普通对话的结束把进度往后跳。
        pause(target, state, '宿主重启，当前步未完成')
        return
      }
      dispatchedStep.delete(target.meta.id)
      const nextIndex = state.index + 1
      if (nextIndex >= state.steps.length) {
        complete(target, state)
        return
      }
      dispatch(target, state, nextIndex)
    }

    ctx.on('dsc/turn-end', onTurnEnd)
    ctx.on('dsc/session-open', ({ session }) => {
      reconcile(session)
    })
    // 宿主启动恢复的当前会话不会发 session-open：启动时也对账一次。
    reconcile(ctx.session.current())

    // ── 服务面（给别的插件/探针读状态与驱动，不依赖界面）──────────────────────
    const service = {
      current(): WorkflowState | null {
        return stateOf(ctx.session.current())
      },
      start(input: { title?: unknown; goal?: unknown; steps?: unknown }): WorkflowState {
        return start(ctx.session.current(), input)
      },
      stop(): WorkflowState | null {
        return stop(ctx.session.current())
      },
      resume(): { ok: boolean; text: string } {
        return resume(ctx.session.current())
      },
    }
    ctx.provide('workflow', service)

    // ── 工具 `workflow` ─────────────────────────────────────────────────────
    const sessionOf = (runCtx: { sessionId?: string; sessionPath?: string }): Session => {
      const agent = ctx.agent
      const byPath = runCtx.sessionPath === undefined || runCtx.sessionPath === ''
        ? undefined
        : agent.sessionFor(runCtx.sessionPath)
      if (byPath !== undefined) return byPath
      const byId = runCtx.sessionId === undefined || runCtx.sessionId === ''
        ? undefined
        : agent.sessionById(runCtx.sessionId)
      return byId ?? ctx.session.current()
    }

    const workflowTool: ToolEntry = {
      name: 'workflow',
      description:
        '多步工作流：用户明确要工作流或多步自动推进时，用 action=start 提交 1–12 步计划' +
        '（steps: [{ title, prompt }]），宿主会在本轮结束后按顺序自动执行每一步并保留全部上下文。' +
        'action=status 查看当前工作流；action=stop 停止；action=resume 标记在本回合结束后恢复/重试当前步（不会打断当前回合）。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', description: 'start | status | stop | resume' },
          title: { type: 'string', description: 'start 时可选：工作流标题' },
          goal: { type: 'string', description: 'start 时可选：这次工作流要达成的目标' },
          steps: {
            type: 'array',
            description: 'start 时必填：按顺序执行的步骤（1–12 步）',
            items: {
              type: 'object',
              properties: {
                title: { type: 'string', description: '这一步的短标题' },
                prompt: { type: 'string', description: '每一步单独发给模型的完整指令' },
              },
              required: ['prompt'],
            },
          },
        },
        required: ['action'],
      },
      risk: 'read',
      async run(args, runCtx) {
        const session = sessionOf(runCtx)
        const action = String(args.action ?? '').trim().toLowerCase()
        if (action === '' || action === 'status') {
          return describeWorkflow(stateOf(session))
        }
        if (action === 'start') {
          const state = start(session, { title: args.title, goal: args.goal, steps: args.steps })
          const lines = state.steps.map((step, index) => `${String(index + 1)}. ${step.title}`).join('\n')
          return (
            `已启动工作流「${state.title}」（${String(state.steps.length)} 步）：\n${lines}\n` +
            '本轮正常结束后宿主会自动从第 1 步起逐步执行；不需要你在这一轮里把全部步骤做完。'
          )
        }
        if (action === 'stop' || action === 'cancel') {
          const stopped = stop(session)
          return stopped === null ? '当前没有工作流' : `已停止工作流「${stopped.title}」`
        }
        if (action === 'resume') {
          const result = requestResume(session)
          if (!result.ok) throw new Error(result.text)
          return result.text
        }
        throw new Error(`action 只支持 start / status / stop / resume，收到「${action}」`)
      },
    }
    ctx.effect(() => ctx.tools.register(workflowTool), 'workflow: tools.register')

    // ── `/workflow` 命令 ─────────────────────────────────────────────────────
    ctx.effect(
      () =>
        ctx.commands.register(
          {
            name: 'workflow',
            args: '[目标 | status | stop | resume]',
            label: '工作流',
            description: '多步工作流：拆解步骤后由宿主逐步自动执行（/workflow <目标> 发起）',
            shell: true,
            duringTask: 'deny',
          },
          ({ args, runtime, ui }) => {
            const head = (args[0] ?? '').trim().toLowerCase()
            const session = ctx.session.current()
            if (head === '' || head === 'status') {
              ui.notice(describeWorkflow(stateOf(session)))
              return
            }
            if (head === 'stop' || head === 'cancel') {
              const stopped = stop(session)
              ui.notice(stopped === null ? '当前没有工作流' : `已停止工作流「${stopped.title}」`)
              return
            }
            if (head === 'resume') {
              const result = resume(session)
              ui.notice(result.text)
              return
            }
            const goal = args.join(' ').trim()
            if (goal === '') {
              ui.notice('用法：/workflow <目标> 或 /workflow status|stop|resume')
              return
            }
            runtime.submit(workflowKickoff(goal))
          },
        ),
      'workflow: commands.register',
    )

    ctx.effect(
      () => ctx.prompt.register('workflow', () => PROMPT_GUIDE, { order: 45 }),
      'workflow: prompt.register',
    )
  },
}
