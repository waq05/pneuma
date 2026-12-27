/**
 * subagent 插件装配面（`packages/subagent/index.ts`）：工具 / 提示段 / 服务 / 设置分区 /
 * 守卫链的挂载，以及派活、后台汇报、失败、一次性回收、传话、叫停、任务板、/review 通道。
 *
 * 这里跑的是**真 `apply`**：真的写 `~/.dsc/agents`、真的建会话文件、真的跑 MiniAgent；
 * 唯一被替换的是模型端点（`ctx.llm.stream` 直接返回一段文本）与宿主表面（假 ctx）。
 * `DSC_HOME` 在任何 import 之前指向临时目录——路径常量在模块求值时算定。
 *
 * @module dsc/packages/subagent/tests/wiring.spec
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest'

const HOME = mkdtempSync(join(tmpdir(), 'dsc-subagent-wiring-'))
process.env['DSC_HOME'] = HOME

/** 临时工作区：队友按父会话的 cwd 干活，这里只需要不是一个 git 仓库。 */
const WORKSPACE = mkdtempSync(join(tmpdir(), 'dsc-subagent-cwd-'))

type Plugin = typeof import('../index.js')['subagentPlugin']
type SessionT = import('../../../core/session.js').Session
type SessionModule = typeof import('../../../core/session.js')

interface CapturedTool {
  name: string
  description: string
  risk: string
  parameters: Record<string, unknown>
  run: (args: Record<string, unknown>, runCtx: Record<string, unknown>) => Promise<string> | string
}

interface CapturedPrompt {
  id: string
  render: () => string
  options?: Record<string, unknown>
}

/** 注册进来的投影（看板快照这类易变段走这条路，不走系统提示）。 */
interface CapturedProjection {
  id: string
  apply: (
    messages: ChatMessageLike[],
    session?: unknown,
    report?: (view: Record<string, unknown>) => void,
  ) => ChatMessageLike[]
  options?: { order?: number }
}

interface CapturedSection {
  id: string
  order?: number
  groups?: Array<{ id: string }>
  fields: () => Array<{ key?: string; type?: string; label?: string; action?: string; group?: string }>
  values: () => Record<string, unknown>
  save: (key: string, value: unknown) => string | void
  action: (name: string) => string
}

interface ChatMessageLike {
  role: string
  content: string
}

interface FakeSession {
  meta: { id: string; cwd: string }
  filePath: string
  messages: ChatMessageLike[]
  appendUser: (text: string) => void
  state: (id: string) => unknown
  setState: (id: string, value: unknown) => void
}

interface Harness {
  ctx: Record<string, unknown>
  tools: CapturedTool[]
  prompts: CapturedPrompt[]
  projections: CapturedProjection[]
  sections: CapturedSection[]
  services: Map<string, unknown>
  guards: Array<{ id: string; order: number; decide: (input: Record<string, unknown>) => Promise<unknown> }>
  resolverFns: Array<(sessionId: string) => unknown>
  systems: Array<{ text: string; sessionId?: string }>
  emitted: Array<Record<string, unknown>>
  /** 宿主事件（`ctx.emit`）：用来钉「写任务板/名册后推 dsc/changed、只读动作不推」。 */
  events: Array<{ name: string; args: unknown[] }>
  followups: Array<{ text: string; sessionId?: string; origin?: string }>
  decisions: Array<Record<string, unknown>>
  /** 队友实际请求过的模型路由（路由参数，用于钉「旧配置 defaultModel 仍作兜底」）。 */
  routeCalls: Array<{ provider: string; model: string; effort: string }>
  touches: number
  session: SessionT
  setSession: (session: SessionT) => void
  section: CapturedSection
  cleanup: () => void
  streamHandler: (api: string, request: StreamRequestLike, handlers: StreamHandlersLike) => Promise<StreamResultLike>
  release: () => void
}

interface StreamRequestLike {
  signal?: AbortSignal
}

interface StreamHandlersLike {
  onDelta?: (kind: 'text' | 'reasoning', text: string) => void
}

interface StreamResultLike {
  text: string
  reasoning: string
  toolCalls: Array<{ id: string; name: string; arguments: string }>
  usage: { inputTokens: number; outputTokens: number } | null
  finishReason: string | null
}

const ROUTE = { api: 'fake', baseUrl: 'http://fake', apiKey: 'k', model: 'fake/model' }

const okStream = (text: string): StreamResultLike => ({
  text,
  reasoning: '',
  toolCalls: [],
  usage: { inputTokens: 3, outputTokens: 4 },
  finishReason: 'stop',
})

let plugin: Plugin
let SessionClass: SessionModule['Session']
const cleanups: Array<() => void> = []
const dirs: string[] = [HOME, WORKSPACE]

beforeAll(async () => {
  SessionClass = (await import('../../../core/session.js')).Session
  plugin = (await import('../index.js')).subagentPlugin
})

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    try {
      cleanup()
    } catch {
      // 已经收过了
    }
  }
})

afterAll(() => {
  delete process.env['DSC_HOME']
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 2, retryDelay: 20 })
    } catch {
      // Windows 上文件可能还被写流占着：临时目录留给系统清。
    }
  }
})

beforeEach(() => {
  // 每条用例从一份干净配置出发：设置分区的保存会写磁盘，残留会串到下一用例。
  mkdirSync(join(HOME, 'plugins'), { recursive: true })
  writeJson(join(HOME, 'plugins.json'), { version: 1, entries: [] })
})

function writeJson(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

function readRoster(): Array<Record<string, unknown>> {
  try {
    const doc = JSON.parse(readFileSync(join(HOME, 'team', 'roster.json'), 'utf8')) as { teammates?: unknown }
    return Array.isArray(doc.teammates) ? (doc.teammates as Array<Record<string, unknown>>) : []
  } catch {
    return []
  }
}

/**
 * 手改名册后把 mtime 推到未来：插件按 mtime 做读缓存，同一毫秒内改写会被当成「没动」
 * 而命中旧缓存，钉不住「在队取内存、收工取名册」这条取舍。
 */
let rosterMtimeBump = 0
function bumpRosterMtime(): void {
  rosterMtimeBump += 1000
  const when = new Date(Date.now() + rosterMtimeBump)
  utimesSync(join(HOME, 'team', 'roster.json'), when, when)
}

/** 真 Session：父会话是队友归属、汇报落点与 fork 种子的来源。 */
function newSession(cwd = WORKSPACE): SessionT {
  const file = join(HOME, 'sessions', `parent-${String(Date.now())}-${String(Math.random()).slice(2)}.jsonl`)
  const session = SessionClass.create(cwd, file)
  return session
}

/** 等队友运行记录落稳：写流是异步的，收工那一刻文件可能还没刷完。 */
async function waitFile(file: string): Promise<void> {
  await until(() => {
    try {
      const raw = readFileSync(file, 'utf8')
      if (!raw.endsWith('\n')) return false
      const first = JSON.parse(raw.split('\n')[0]!) as { type?: string }
      return first.type === 'meta'
    } catch {
      return false
    }
  })
}

/** 等一个条件成立（后台队友的回合是异步跑完的）。 */
async function until(check: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('等待条件超时')
}

/**
 * 假 ctx：把插件用到的挂载点全实现，`effect` 真跑回调。
 * 模型这一层由 `harness.streamHandler` 替换（默认回一段正文）。
 */
function fakeCtx(options: { config?: Record<string, unknown>; decision?: 'allow-once' | 'reject' } = {}): Harness {
  const tools: CapturedTool[] = []
  const prompts: CapturedPrompt[] = []
  const projections: CapturedProjection[] = []
  const sections: CapturedSection[] = []
  const services = new Map<string, unknown>()
  const guards: Harness['guards'] = []
  const resolverFns: Harness['resolverFns'] = []
  const systems: Harness['systems'] = []
  const emitted: Harness['emitted'] = []
  const events: Harness['events'] = []
  const followups: Harness['followups'] = []
  /** 队友会话的外部驱动登记（attach 记、detach 摘）：断言看它。 */
  const attached = new Map<string, unknown>()
  const decisions: Harness['decisions'] = []
  const routeCalls: Harness['routeCalls'] = []
  const effects: Array<() => void> = []
  let touches = 0

  const parent = newSession()
  cleanups.push(() => {
    try {
      parent.close()
    } catch {
      // 已经关了
    }
  })

  const harness = {
    streamHandler: async (_api: string, _request: StreamRequestLike, handlers: StreamHandlersLike) => {
      handlers.onDelta?.('text', '队友结论第一行\n第二行\n')
      return okStream('队友结论第一行\n第二行')
    },
    release: (): void => undefined,
  } as unknown as Harness

  const ctx = {
    session: { current: () => harness.session },
    // cordis 的宿主事件口：写动作落点推 dsc/changed，只读动作不推，用例靠 events 钉住。
    emit(name: string, ...args: unknown[]) {
      events.push({ name, args })
    },
    tools: {
      register(entry: CapturedTool) {
        tools.push(entry)
        return () => {
          const index = tools.indexOf(entry)
          if (index >= 0) tools.splice(index, 1)
        }
      },
      list: () => tools,
    },
    prompt: {
      register(id: string, render: () => string, opts?: Record<string, unknown>) {
        const item = { id, render, ...(opts === undefined ? {} : { options: opts }) }
        prompts.push(item)
        return () => {
          const index = prompts.indexOf(item)
          if (index >= 0) prompts.splice(index, 1)
        }
      },
      registerProjection(id: string, apply: CapturedProjection['apply'], opts?: { order?: number }) {
        const item = { id, apply, ...(opts === undefined ? {} : { options: opts }) } as CapturedProjection
        projections.push(item)
        return () => {
          const index = projections.indexOf(item)
          if (index >= 0) projections.splice(index, 1)
        }
      },
    },
    settings: {
      about: () => ({ home: HOME }),
      registerSection(spec: CapturedSection) {
        sections.push(spec)
        return () => {
          const index = sections.indexOf(spec)
          if (index >= 0) sections.splice(index, 1)
        }
      },
    },
    provide(name: string, service: unknown) {
      services.set(name, service)
    },
    effect(execute: () => unknown) {
      const off = execute()
      if (typeof off === 'function') effects.push(off as () => void)
      return () => {
        if (typeof off === 'function') (off as () => void)()
      }
    },
    transcript: {
      touch: () => {
        touches += 1
      },
      emit: (event: Record<string, unknown>) => {
        emitted.push(event)
      },
      system: (text: string, _a?: unknown, _b?: unknown, sessionId?: string) => {
        systems.push({ text, ...(sessionId === undefined ? {} : { sessionId }) })
      },
    },
    llm: {
      model: 'fake/model',
      routeForSession: () => ROUTE,
      routeTo: (provider: string, model: string, effort: string) => {
        routeCalls.push({ provider, model, effort })
        return ROUTE
      },
      providerOf: () => 'fake',
      modelOf: () => 'fake/model',
      // 设置分区「授权模型」多选现读模型清单：给两条够钉分组/选项形状
      listModels: () => [
        {
          value: 'fake/model',
          provider: 'fake',
          providerDisplayName: 'Fake',
          model: 'model',
          description: 'Fake · 32k 上下文',
          contextWindow: 32000,
          thinkingLevels: [],
          modalities: ['text'],
        },
        {
          value: 'fake/other',
          provider: 'fake',
          providerDisplayName: 'Fake',
          model: 'other',
          description: 'Fake · 64k 上下文',
          contextWindow: 64000,
          thinkingLevels: [],
          modalities: ['text'],
        },
      ],
      stream: (api: string, request: StreamRequestLike, handlers: StreamHandlersLike) =>
        harness.streamHandler(api, request, handlers),
    },
    approval: {
      decide: async (request: Record<string, unknown>, _signal?: AbortSignal) => {
        decisions.push(request)
        return options.decision ?? 'allow-once'
      },
    },
    guards: {
      register(guard: Harness['guards'][number]) {
        guards.push(guard)
        return () => undefined
      },
      registerSessionResolver(_id: string, fn: (sessionId: string) => unknown) {
        resolverFns.push(fn)
        return () => undefined
      },
      gate: async () => ({ action: 'defer' }),
      observe: () => undefined,
    },
    agent: {
      sessionById: (id: string) => (harness.session.meta.id === id ? harness.session : undefined),
      hasAgent: () => false,
      // 2026-11-18/19：队友会话按「外部驱动的一等会话」登记（attach / detach / acceptsInput），
      // 假宿主不解租约、只管把登记记下来供断言看。
      attach: (session: { meta: { id: string } }, driver?: unknown) => {
        attached.set(session.meta.id, driver)
      },
      detach: (sessionId: string) => {
        attached.delete(sessionId)
      },
      acceptsInput: (sessionId: string) => attached.has(sessionId),
      followup: (text: string, _images?: unknown, sessionId?: string, origin?: string) => {
        followups.push({ text, ...(sessionId === undefined ? {} : { sessionId }), ...(origin === undefined ? {} : { origin }) })
      },
    },
  }

  // 基础工具：工牌白名单与协作工具筛选都要从这里取。
  for (const name of ['read', 'glob', 'grep']) {
    tools.push({ name, description: name, risk: 'read', parameters: {}, run: () => name })
  }

  harness.ctx = ctx
  harness.tools = tools
  harness.prompts = prompts
  harness.projections = projections
  harness.sections = sections
  harness.services = services
  harness.guards = guards
  harness.resolverFns = resolverFns
  harness.systems = systems
  harness.emitted = emitted
  harness.events = events
  harness.followups = followups
  harness.decisions = decisions
  harness.routeCalls = routeCalls
  harness.touches = 0
  harness.session = parent
  harness.setSession = (session: SessionT) => {
    harness.session = session
  }
  Object.defineProperty(harness, 'touches', {
    get: () => touches,
  })
  harness.section = undefined as unknown as CapturedSection
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const apply = plugin.apply as unknown as (context: unknown, passed?: unknown) => (() => void) | void
  const returned = apply(ctx, options.config)
  const cleanup = (): void => {
    if (typeof returned === 'function') returned()
    for (const off of effects.splice(0)) off()
  }
  harness.cleanup = cleanup
  cleanups.push(cleanup)
  harness.section = sections[0] as CapturedSection
  return harness
}

/** 取派活工具。 */
function subagentTool(harness: Harness): CapturedTool {
  const tool = harness.tools.find((entry) => entry.name === 'subagent')
  expect(tool, 'default 配置下应当注册 subagent 工具').toBeDefined()
  return tool as CapturedTool
}

/** 调派活工具：默认归属当前会话。 */
function runTool(harness: Harness, args: Record<string, unknown>): Promise<string> | string {
  return subagentTool(harness).run(args, {
    cwd: harness.session.meta.cwd,
    signal: new AbortController().signal,
    sessionId: harness.session.meta.id,
  })
}

/** 派一个后台队友并等它收工。 */
async function spawnAndSettle(
  harness: Harness,
  args: Record<string, unknown>,
): Promise<{ name: string; text: string }> {
  const text = String(await runTool(harness, { action: 'spawn', background: true, task: TASK, ...args }))
  const matched = /已派给 ([a-z0-9-]+)/.exec(text)
  const name = matched?.[1] ?? String(args.name ?? '')
  await until(() => {
    const view = (harness.services.get('team') as { list: () => Array<{ name: string; state: string }> }).list()
    const found = view.find((item) => item.name === name)
    return found !== undefined && found.state !== 'working'
  }).catch((error: unknown) => {
    const view = (harness.services.get('team') as { list: () => Array<Record<string, unknown>> }).list()
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}; spawn=${text}; events=${harness.emitted
        .map((event) => String(event['type']))
        .join(',')}; view=${JSON.stringify(view)}; roster=${JSON.stringify(readRoster())}`,
    )
  })
  return { name, text }
}

const TASK = '请统计仓库里有多少个测试文件并给出结论，附证据位置'

describe('注册面', () => {
  test('工具、提示段、服务、守卫与设置分区都挂上了', () => {
    const harness = fakeCtx()
    expect(harness.tools.map((tool) => tool.name)).toEqual(
      expect.arrayContaining(['subagent', 'team_task', 'team_message']),
    )
    expect(harness.prompts.map((prompt) => prompt.id).sort()).toEqual(['subagent', 'team'])
    expect([...harness.services.keys()].sort()).toEqual(['review', 'team'])
    expect(harness.guards.map((guard) => `${guard.id}@${String(guard.order)}`)).toEqual([
      'teammate-mode@9',
      'teammate-approval@29',
    ])
    expect(harness.resolverFns).toHaveLength(1)
    expect(harness.sections[0]).toMatchObject({ id: 'subagent', order: 40 })
    // 2026-11：设置分区扩成三组——默认最大轮次 / 队友模型（授权清单）/ 任务板
    expect(harness.sections[0]?.groups?.map((group) => group.id)).toEqual(['turns', 'models', 'board'])
    expect([...(plugin.inject as string[])]).toEqual([
      'session',
      'tools',
      'llm',
      'approval',
      'guards',
      'transcript',
      'prompt',
      'settings',
      'agent',
    ])
  })

  test('默认配置：派活与板子都开，并发 4、层数 1、审批 forbid、团队/模型选择都关', () => {
    const harness = fakeCtx()
    expect(harness.section.values()).toMatchObject({
      allowDelegation: true,
      maxTeammates: 4,
      maxDepth: 1,
      maxTurns: 0,
      approval: 'forbid',
      notify: 'auto',
      board: true,
      teamMode: false,
      allowModelSelection: false,
      allowedModels: [],
      // 九角色默认轮次（T1/T3 的出厂值）
      'roleTurns.pm': 48,
      'roleTurns.architect': 32,
      'roleTurns.developer': 128,
      'roleTurns.tester': 64,
      'roleTurns.ops': 32,
      'roleTurns.critic': 16,
      'roleTurns.reviewer': 64,
      'roleTurns.writer': 128,
      'roleTurns.explorer': 0,
    })
    // 旧配置键仍在读，但设置值里不再暴露它（界面上已换成授权模型清单）
    expect('defaultModel' in harness.section.values()).toBe(false)
    const fields = harness.section.fields()
    expect(fields.some((field) => field.key === 'defaultModel')).toBe(false)
    expect(fields.find((field) => field.key === 'allowModelSelection')?.type).toBe('switch')
    expect(fields.find((field) => field.key === 'allowedModels')?.type).toBe('checks')
  })

  test('配置夹取：数字越界收敛、坏审批回落 forbid、字符串 false 认作关', () => {
    const harness = fakeCtx({
      config: {
        maxTeammates: 99,
        maxDepth: -5,
        maxTurns: 999,
        approval: 'bogus',
        notify: 'quiet',
        // 旧配置键仍能读（不报错、不崩），但不再出现在设置值里
        defaultModel: '  deepseek/deepseek-chat  ',
        board: 'false',
        allowDelegation: 'false',
        allowModelSelection: 'true',
        allowedModels: ['fake/model', ' fake/model ', '', 3],
        teamMode: 'true',
      },
    })
    expect(harness.section.values()).toMatchObject({
      maxTeammates: 8,
      maxDepth: 0,
      maxTurns: 200,
      approval: 'forbid',
      notify: 'quiet',
      board: false,
      allowDelegation: false,
      allowModelSelection: true,
      allowedModels: ['fake/model'],
      teamMode: true,
    })
    expect('defaultModel' in harness.section.values()).toBe(false)
    expect(harness.tools.some((tool) => tool.name === 'subagent')).toBe(false)
    expect(harness.tools.some((tool) => tool.name === 'team_task')).toBe(false)
    expect(harness.prompts).toHaveLength(0)
  })

  test('旧配置 defaultModel 仍作为兜底：角色文件没写模型时队友按它路由', async () => {
    const harness = fakeCtx({ config: { defaultModel: '  legacy/model  ' } })
    expect('defaultModel' in harness.section.values(), '界面不再展示').toBe(false)
    await spawnAndSettle(harness, { role: 'explorer', name: 'legacy-model-1' })
    // explorer 角色文件没写 model：工牌应取旧配置的 legacy/model，并真的按它路由
    expect(
      harness.routeCalls.some((call) => call.provider === 'legacy' && call.model === 'model'),
      JSON.stringify(harness.routeCalls),
    ).toBe(true)
  })

  test('allowDelegation / board 各管一半：团队消息跟派活走，任务板跟 board 走', () => {
    const onlyBoard = fakeCtx({ config: { allowDelegation: false } })
    expect(onlyBoard.tools.some((tool) => tool.name === 'subagent')).toBe(false)
    expect(onlyBoard.tools.some((tool) => tool.name === 'team_message'), '没有队友就没有收件人').toBe(false)
    expect(onlyBoard.tools.some((tool) => tool.name === 'team_task')).toBe(true)
    expect(onlyBoard.prompts.map((prompt) => prompt.id)).toEqual(['team'])
    expect(onlyBoard.projections.map((projection) => projection.id)).toEqual(['team-board'])

    const onlyDelegate = fakeCtx({ config: { board: false } })
    expect(onlyDelegate.tools.some((tool) => tool.name === 'team_task')).toBe(false)
    expect(onlyDelegate.tools.some((tool) => tool.name === 'subagent')).toBe(true)
    expect(onlyDelegate.tools.some((tool) => tool.name === 'team_message'), 'team_message 不跟着 board').toBe(true)
    expect(onlyDelegate.prompts.map((prompt) => prompt.id)).toEqual(['subagent'])
    expect(onlyDelegate.projections).toHaveLength(0)
  })

  test('提示段列出可用角色；板子提示段只讲规矩，不含看板数据', () => {
    const harness = fakeCtx()
    const subagentPrompt = harness.prompts.find((prompt) => prompt.id === 'subagent')?.render() ?? ''
    expect(subagentPrompt).toContain('# 子智能体')
    expect(subagentPrompt).toContain('explorer')
    expect(subagentPrompt).toContain('team_task')
    expect(subagentPrompt).toContain('本会话同时干活上限 4 个')
    const boardPrompt = harness.prompts.find((prompt) => prompt.id === 'team')?.render() ?? ''
    expect(boardPrompt).toContain('# 共享任务板')
    expect(boardPrompt).toContain('任务板的规矩')
    // 看板数据一律不进系统提示（2026-11 的缓存 bug：这段每轮变 → 系统提示 hash 每轮变）
    expect(boardPrompt).not.toContain('板上还没有任务')
    expect(boardPrompt).not.toContain('最近活动（新的在前）')
    // 易变段走投影，只在看板变化后注入一次
    const projection = harness.projections.find((entry) => entry.id === 'team-board')
    expect(projection).toBeDefined()
    expect(projection?.options?.order).toBe(700)
    // 空板不注入：不为了「暂无任务」给每个会话多一张注入卡
    const injected = projection!.apply([{ role: 'user', content: '开始' }], harness.session)
    expect(injected).toHaveLength(1)
  })
})

describe('设置分区', () => {
  test('保存开关会立刻重挂工具与提示段', () => {
    const harness = fakeCtx()
    expect(harness.tools.some((tool) => tool.name === 'subagent')).toBe(true)

    expect(harness.section.save('allowDelegation', false)).toBeUndefined()
    expect(harness.tools.some((tool) => tool.name === 'subagent')).toBe(false)
    expect(harness.tools.some((tool) => tool.name === 'team_task')).toBe(true)
    expect(harness.prompts.map((prompt) => prompt.id)).toEqual(['team'])

    expect(harness.section.save('board', false)).toBeUndefined()
    expect(harness.tools.some((tool) => tool.name === 'team_task')).toBe(false)
    expect(harness.prompts).toHaveLength(0)
    expect(harness.projections).toHaveLength(0)

    expect(harness.section.save('allowDelegation', true)).toBeUndefined()
    expect(harness.tools.some((tool) => tool.name === 'subagent')).toBe(true)
  })

  test('保存非法值返回人话错误，且不改当前配置', () => {
    const harness = fakeCtx()
    expect(String(harness.section.save('approval', 'always'))).toContain('无效的值')
    // defaultModel 已从界面移除：写它按未知键处理，不再做「端点/模型」格式校验
    expect(String(harness.section.save('defaultModel', 'deepseek-chat'))).toContain('未知的设置项')
    // 授权模型：开关开着但一个都没勾 → 失败；清单空着、开关关着时本身可以保存
    expect(String(harness.section.save('allowModelSelection', true))).toContain('至少选择一个模型')
    expect(harness.section.save('allowedModels', [])).toBeUndefined()
    expect(String(harness.section.save('nope', 1))).toContain('未知的设置项')
    expect(harness.section.values()).toMatchObject({
      approval: 'forbid',
      allowModelSelection: false,
      allowedModels: [],
    })
  })

  test('其余设置键：按角色轮次、并发/深度/团队模式、最大轮次与通知', () => {
    const harness = fakeCtx()
    const save = harness.section.save
    const values = (): Record<string, unknown> => harness.section.values() as Record<string, unknown>

    // 按角色轮次：出厂默认打底（pm=48），只认 0..200 的整数。
    expect(values()['roleTurns.pm']).toBe(48)
    expect(String(save('roleTurns.no-such-role', '3'))).toContain('未知的设置项')
    expect(String(save('roleTurns.pm', 'abc'))).toContain('轮次必须是')
    expect(String(save('roleTurns.pm', '-1'))).toContain('轮次必须是')
    expect(save('roleTurns.pm', '12')).toBeUndefined()
    expect(values()['roleTurns.pm']).toBe(12)
    // 0 = 不限，也是合法值。
    expect(save('roleTurns.pm', '0')).toBeUndefined()
    expect(values()['roleTurns.pm']).toBe(0)

    // 并发与深度：原样写进配置。
    expect(save('maxTeammates', '3')).toBeUndefined()
    expect(values()['maxTeammates']).toBe(3)
    expect(save('maxDepth', '2')).toBeUndefined()
    expect(values()['maxDepth']).toBe(2)
    expect(save('maxTurns', '7')).toBeUndefined()
    expect(values()['maxTurns']).toBe(7)
    expect(save('notify', 'quiet')).toBeUndefined()
    expect(values()['notify']).toBe('quiet')
    // 通知只认 quiet / auto，其它值按 auto 处理。
    expect(save('notify', 'weird')).toBeUndefined()
    expect(values()['notify']).toBe('auto')

    // 团队模式 = 允许二层派活：打开时把 maxDepth 抬到至少 2；关闭不回退深度。
    expect(values()['teamMode']).toBe(false)
    expect(save('teamMode', true)).toBeUndefined()
    expect(values()['teamMode']).toBe(true)
    expect(values()['maxDepth']).toBe(2)
    expect(save('teamMode', false)).toBeUndefined()
    expect(values()['teamMode']).toBe(false)
    expect(values()['maxDepth']).toBe(2)
  })

  test('动作：新建示例角色写进角色目录；清空任务板返回条数；未知按钮抛错', async () => {
    const harness = fakeCtx()
    const said = String(harness.section.action('new-role'))
    expect(said).toContain('starter.md')
    expect(existsSync(join(HOME, 'agents', 'starter.md'))).toBe(true)

    const teamTask = harness.tools.find((tool) => tool.name === 'team_task') as CapturedTool
    await teamTask.run({ action: 'create', subject: '看一眼' }, { sessionId: harness.session.meta.id })
    expect(String(harness.section.action('clear-board'))).toContain('移除 1 条')

    expect(() => harness.section.action('no-such-button')).toThrow(/没有这个按钮/)
  })
})

describe('subagent 工具的校验分支', () => {
  test('未知 action、未知角色、太短任务、非法名字', async () => {
    const harness = fakeCtx()
    expect(String(await runTool(harness, { action: 'dance' }))).toContain('不认识的 action')
    expect(String(await runTool(harness, { action: 'spawn', role: 'no-such-role', task: TASK }))).toContain(
      '角色 no-such-role 不可用',
    )
    expect(String(await runTool(harness, { action: 'spawn', role: 'explorer', task: '太短' }))).toContain('任务描述太短')
    expect(
      String(await runTool(harness, { action: 'spawn', role: 'explorer', task: TASK, name: 'Bad_Name' })),
    ).toContain('队友名「Bad_Name」不合法')
  })

  test('list 空名单仍给出可用角色；message 空文本与不存在队友各有一句实话', async () => {
    const harness = fakeCtx()
    const list = String(await runTool(harness, { action: 'list' }))
    expect(list).toContain('本会话没有在队或收工的队友')
    expect(list).toContain('explorer')
    expect(String(await runTool(harness, { action: 'message', name: 'x', text: '   ' }))).toContain('message 要带上 text')
    expect(String(await runTool(harness, { action: 'message', name: 'ghost', text: '喂' }))).toContain(
      '没有叫 ghost 的队友',
    )
    expect(String(await runTool(harness, { action: 'interrupt', name: 'ghost' }))).toContain('没有叫 ghost 的队友')
    expect(String(await runTool(harness, { action: 'stop', name: 'ghost' }))).toContain('没有叫 ghost 的队友')
  })

  test('层数上限与 context 取值都按设置与父会话状态拒绝', async () => {
    const noNesting = fakeCtx({ config: { maxDepth: 0 } })
    expect(String(await runTool(noNesting, { action: 'spawn', role: 'explorer', task: TASK }))).toContain(
      '设置只允许到 0 层',
    )

    const harness = fakeCtx()
    expect(
      String(await runTool(harness, { action: 'spawn', role: 'explorer', task: TASK, context: 'weird' })),
    ).toContain('不认识的 context')
    // 新会话还没落过任何一条消息：fork 带不上内容。
    expect(
      String(await runTool(harness, { action: 'spawn', role: 'explorer', task: TASK, context: 'fork' })),
    ).toContain('带不上父会话的内容')
  })
})

describe('派活、汇报与回收', () => {
  test('后台派活：工牌/提示、名册落盘、汇报接进父会话', async () => {
    const harness = fakeCtx()
    const { name, text } = await spawnAndSettle(harness, { role: 'explorer', background: true })
    expect(name).toMatch(/^explorer-\d+$/)
    expect(text).toContain('工具 read、glob、grep')
    expect(text).toContain('它在后台干')

    const record = readRoster().find((entry) => entry.name === name)
    expect(record).toMatchObject({
      role: 'explorer',
      state: 'idle',
      parent: 'lead',
      depth: 1,
      mode: 'continuable',
      sessionId: harness.session.meta.id,
    })
    // 2026-11-18 起队友会话与主会话同一个落盘形状（sessions/<工作目录名>/<id>.jsonl）。
    expect(String(record?.file)).toContain('sessions')
    expect(String(record?.file)).not.toContain('.teammates')

    const view = (harness.services.get('team') as { list: () => Array<Record<string, unknown>> }).list()
    expect(view.find((item) => item.name === name)).toMatchObject({ role: 'explorer', state: 'idle', rounds: 1 })

    await until(() => harness.followups.length > 0)
    expect(harness.followups[0]?.text).toContain('<teammate-report ')
    expect(harness.followups[0]?.text).toContain('state="已完成"')
    expect(harness.followups[0]?.text).toContain('队友结论第一行')
    expect(harness.followups[0]?.sessionId).toBe(harness.session.meta.id)
    expect(harness.followups[0]?.origin).toBe('notice')
    expect(harness.systems.some((item) => item.text.includes('汇报已并入下一轮'))).toBe(true)
    expect(harness.emitted.some((event) => event['type'] === 'subagent')).toBe(true)
  })

  test('notify=quiet：汇报写进派出会话，不唤醒父 agent', async () => {
    const harness = fakeCtx({ config: { notify: 'quiet' } })
    const { name } = await spawnAndSettle(harness, { role: 'explorer', background: true, name: 'quiet-one' })
    expect(name).toBe('quiet-one')
    await until(() => harness.systems.some((item) => item.text.includes('汇报已写入会话')))
    expect(harness.followups).toHaveLength(0)
    const lastUser = [...harness.session.messages].reverse().find((message) => message.role === 'user')
    expect(String(lastUser?.content)).toContain('<teammate-report ')
  })

  test('前台派活：工具这一轮等结果并原样带回结论与运行记录路径', async () => {
    const harness = fakeCtx()
    const text = String(await runTool(harness, { action: 'spawn', role: 'explorer', task: TASK, background: false }))
    expect(text).toContain('干完了')
    expect(text).toContain('第 1 轮')
    expect(text).toContain('运行记录：')
    expect(text).toContain('队友结论第一行')
    expect(harness.followups).toHaveLength(0)
  })

  test('失败分支：流报错 → 状态 failed、错误写进汇报与工具回话', async () => {
    const harness = fakeCtx()
    harness.streamHandler = async () => {
      throw new Error('端点炸了')
    }
    const text = String(
      await runTool(harness, { action: 'spawn', role: 'explorer', task: TASK, background: false, name: 'boomer' }),
    )
    expect(text).toContain('失败')
    expect(text).toContain('端点炸了')
    const view = (harness.services.get('team') as { list: () => Array<Record<string, unknown>> }).list()
    expect(view.find((item) => item.name === 'boomer')).toMatchObject({ state: 'failed' })
  })

  test('一次性小工：收工后从在队表摘掉，不接后续消息，但名册保留', async () => {
    const harness = fakeCtx()
    const { name } = await spawnAndSettle(harness, {
      role: 'explorer',
      background: true,
      keep: false,
      name: 'oncer',
    })
    const view = (harness.services.get('team') as { list: () => Array<Record<string, unknown>> }).list()
    expect(view.find((item) => item.name === name)).toMatchObject({ mode: 'one-shot', state: 'idle' })

    const message = String(await runTool(harness, { action: 'message', name, text: '还在吗' }))
    expect(message).toContain('一次性子智能体')
    const stop = String(await runTool(harness, { action: 'interrupt', name }))
    expect(stop).toContain('已经结束了')

    const removed = String(
      await (harness.services.get('team') as { remove: (name: string) => Promise<string> }).remove(name),
    )
    // 回执按事实说话：文件还在就报「一并删除」，还没落盘（假内核没有写流）就报「不在了」——
    // 两种都是「名册已摘」的意思，断言看的是它摘没摘，不钉死措辞。
    expect(removed).toContain('从名册移除')
    expect(readRoster().some((entry) => entry.name === name)).toBe(false)
  })

  test('传话叫醒收工队友：信箱落盘，并且再干完会补一次汇报', async () => {
    const harness = fakeCtx()
    const { name } = await spawnAndSettle(harness, { role: 'explorer', background: true, name: 'messenger' })
    await until(() => harness.followups.length === 1)

    const said = String(await runTool(harness, { action: 'message', name, text: '再查一下 grep 的用法' }))
    expect(said).toContain('话已投给 messenger')
    const inbox = join(HOME, 'team', 'inbox', 'messenger.jsonl')
    expect(existsSync(inbox)).toBe(true)
    expect(readFileSync(inbox, 'utf8')).toContain('再查一下 grep 的用法')

    await until(() => harness.followups.length >= 2)
    expect(harness.followups[harness.followups.length - 1]?.text).toContain('<teammate-report ')
  })

  test('并发额度按会话算：满载直接拒绝，不排队', async () => {
    const harness = fakeCtx({ config: { maxTeammates: 1 } })
    harness.streamHandler = (_api, request) =>
      new Promise((_resolve, reject) => {
        request.signal?.addEventListener('abort', () => reject(new Error('aborted')))
        harness.release = () => {
          _resolve(okStream('慢慢干完'))
        }
      })
    const first = String(await runTool(harness, { action: 'spawn', role: 'explorer', task: TASK, background: true, name: 'busy-one' }))
    expect(first).toContain('已派给 busy-one')
    const second = String(await runTool(harness, { action: 'spawn', role: 'explorer', task: TASK, background: true, name: 'busy-two' }))
    expect(second).toContain('已到上限 1 个')
    harness.release()
    await until(() => {
      const view = (harness.services.get('team') as { list: () => Array<{ name: string; state: string }> }).list()
      return view.find((item) => item.name === 'busy-one')?.state !== 'working'
    })
  })

  test('叫停现役队友：保留在名册里，话术与界面管理通道一致', async () => {
    const harness = fakeCtx()
    await spawnAndSettle(harness, { role: 'explorer', background: true, name: 'stoppable' })
    const stopped = String(await runTool(harness, { action: 'stop', name: 'stoppable' }))
    expect(stopped).toContain('已叫停')
    expect(stopped).toContain('保留在名册里')
    const interrupted = String(await runTool(harness, { action: 'interrupt', name: 'stoppable' }))
    expect(interrupted).toContain('这一轮被打断了')
  })

  test('忙集合异常收尾：settle 抛错时 idle 状态点仍发出（P2-5）', async () => {
    const harness = fakeCtx()
    // 让 settle 的收尾步骤抛错：一次性小工在 settle 末尾会调 `ctx.agent.detach` 注销外部驱动
    // 登记（`index.ts` 的 settle），这里让它抛错，模拟「名册 / 登记 / 任务板写盘」这类收尾异常。
    // 修复前 `emitTeammateStatus(teammate, 'idle')` 排在 settle 后面，一抛就永远发不出去，
    // 忙集合留一个再也收不了尾的会话 id（memory-dream 之后永久判忙）。
    const agent = harness.ctx['agent'] as { detach: (sessionId: string) => void }
    const realDetach = agent.detach
    let threw = false
    agent.detach = () => {
      threw = true
      throw new Error('探针：收尾登记异常')
    }
    try {
      await runTool(harness, {
        action: 'spawn',
        background: true,
        task: TASK,
        role: 'explorer',
        name: 'settle-throw',
        keep: false,
      })
      await until(() => threw)
      const statuses = harness.events
        .filter((event) => event['name'] === 'dsc/agent-status')
        .map((event) => (event['args'] as unknown[])[0] as { sessionId?: string; state?: string })
      const working = statuses.find((status) => status.state === 'working')
      expect(working, 'turn/start 时必须先发过 working').toBeDefined()
      const idle = statuses.filter((status) => status.state === 'idle' && status.sessionId === working?.sessionId)
      expect(idle.length, `settle 抛错后 idle 必须还回去，实际 ${JSON.stringify(statuses)}`).toBeGreaterThan(0)
      // 这一条会话最后一次状态点必须是 idle：忙集合不能停在 working。
      expect(statuses.filter((status) => status.sessionId === working?.sessionId).at(-1)?.state).toBe('idle')
      // 名册记录仍留下（异常只影响状态点，不该把队友记录也抹掉）。
      expect(readRoster().some((entry) => entry['name'] === 'settle-throw')).toBe(true)
    } finally {
      agent.detach = realDetach
    }
  })
})

describe('任务板与团队服务', () => {
  test('team_task：create/list/get/claim/complete/delete 与版本号校验', async () => {
    const harness = fakeCtx()
    const tool = harness.tools.find((entry) => entry.name === 'team_task') as CapturedTool
    const run = (args: Record<string, unknown>): Promise<string> => tool.run(args, { sessionId: harness.session.meta.id }) as Promise<string>

    expect(String(await run({ action: 'list' }))).toContain('任务板是空的')
    const created = String(await run({ action: 'create', subject: '写测试', description: '覆盖装配面', write_scopes: ['src/'] }))
    expect(created).toContain('已建 t1')
    expect(String(await run({ action: 'get', id: 't9' }))).toContain('任务板上没有 t9')
    expect(String(await run({ action: 'get', id: 't1' }))).toContain('标题：写测试')

    expect(String(await run({ action: 'claim', id: 't1' }))).toContain('expected_revision')
    expect(String(await run({ action: 'claim', id: 't1', expected_revision: 1 }))).toContain('in_progress')
    expect(String(await run({ action: 'complete', id: 't1', expected_revision: 99 }))).toContain('任务板操作没做成')
    expect(String(await run({ action: 'complete', id: 't1', expected_revision: 2 }))).toContain('completed')
    expect(String(await run({ action: 'delete', id: 't1', expected_revision: 3 }))).toContain('任务板第 4 版')
    expect(String(await run({ action: 'list' }))).toContain('任务板是空的')
    expect(String(await run({ action: 'dance' }))).toContain('不认识的 action')
  })

  test('写动作成功后各推一次 dsc/changed；list/get/activity/inbox 只读不推', async () => {
    const harness = fakeCtx()
    const tool = harness.tools.find((entry) => entry.name === 'team_task') as CapturedTool
    const run = (args: Record<string, unknown>): Promise<string> =>
      tool.run(args, { sessionId: harness.session.meta.id }) as Promise<string>
    const changed = (): number => harness.events.filter((event) => event.name === 'dsc/changed').length

    expect(String(await run({ action: 'list' }))).toContain('任务板是空的')
    expect(String(await run({ action: 'activity' }))).toContain('活动')
    expect(changed(), '只读的 list / activity 一发都不该有').toBe(0)

    expect(String(await run({ action: 'create', subject: '完成后面板立刻刷新' }))).toContain('已建 t1')
    expect(changed(), 'create 发一次').toBe(1)

    expect(String(await run({ action: 'get', id: 't1' }))).toContain('标题：完成后面板立刻刷新')
    expect(changed(), '只读的 get 不发').toBe(1)

    expect(String(await run({ action: 'claim', id: 't1', expected_revision: 1 }))).toContain('in_progress')
    expect(changed(), 'claim 发一次').toBe(2)

    expect(String(await run({ action: 'note', id: 't1', expected_revision: 2, text: '做了一半' }))).toContain('最新进展')
    expect(changed(), 'note 发一次').toBe(3)

    expect(String(await run({ action: 'complete', id: 't1', expected_revision: 3 }))).toContain('completed')
    expect(changed(), 'complete 发一次（界面靠它立刻看到任务完成）').toBe(4)

    const messageTool = harness.tools.find((entry) => entry.name === 'team_message') as CapturedTool
    expect(String(await messageTool.run({ action: 'inbox' }, { sessionId: harness.session.meta.id }))).toContain('信箱')
    expect(changed(), 'team_message 的 inbox 读也不发').toBe(4)
  })

  test('团队服务 list() 填 tokens：在队取内存、收工取名册、老名册缺字段就不填', async () => {
    const harness = fakeCtx()
    const service = harness.services.get('team') as { list: () => Array<Record<string, unknown>> }

    // ① 在队（收工后仍可续接，内存里还留着）：取内存那份 7（假模型每轮 usage 3+4）。
    //    同时把名册同一条改成 999 + 换掉任务文案并推进 mtime：任务文案来自名册说明确实
    //    重读了名册，而 tokens 仍是 7 说明没有回读名册。
    const first = await spawnAndSettle(harness, { role: 'explorer', background: true, name: 'tok-live' })
    writeJson(join(HOME, 'team', 'roster.json'), {
      teammates: readRoster().map((entry) =>
        entry['name'] === first.name ? { ...entry, tokens: 999, task: '名册改过的任务文案' } : entry,
      ),
    })
    bumpRosterMtime()
    const liveView = service.list().find((item) => item['name'] === first.name)
    expect(liveView?.['task'], '名册确实被重读了（文案取自名册）').toBe('名册改过的任务文案')
    expect(liveView?.['tokens'], '在队取内存值 7，不回读名册的 999').toBe(7)

    // ② 一次性小工收工后已从在队表摘掉：只能取名册里那份 7。
    const once = await spawnAndSettle(harness, {
      role: 'explorer',
      background: true,
      keep: false,
      name: 'tok-roster',
    })
    expect(readRoster().find((entry) => entry['name'] === once.name)?.['tokens']).toBe(7)
    expect(service.list().find((item) => item['name'] === once.name)?.['tokens'], '收工取名册值 7').toBe(7)

    // ③ 老名册记录没有 tokens 字段（字段后加）：视图不填，界面不画 0。
    const withLegacy = readRoster()
    withLegacy.push({
      name: 'tok-legacy',
      role: 'explorer',
      state: 'idle',
      task: '旧名册留下的那一行',
      file: join(HOME, 'sessions', 'legacy.jsonl'),
      cwd: WORKSPACE,
      parent: 'lead',
      depth: 1,
      rounds: 1,
      startedAt: Date.now(),
    })
    writeJson(join(HOME, 'team', 'roster.json'), { teammates: withLegacy })
    bumpRosterMtime()
    const legacyView = service.list().find((item) => item['name'] === 'tok-legacy')
    expect(legacyView, '老名册那行仍然要出现在视图里').toBeDefined()
    expect('tokens' in (legacyView as Record<string, unknown>), '没有 tokens 就别填 0').toBe(false)
  })

  test('团队服务：list/board/peek 只读查看，peek 拒绝队友目录之外的文件', async () => {
    const harness = fakeCtx()
    const { name } = await spawnAndSettle(harness, { role: 'explorer', background: true, name: 'peeker' })
    const service = harness.services.get('team') as {
      list: () => Array<{ name: string; file: string; sessionId?: string }>
      board: (sessionId: string) => { revision: number; tasks: Array<{ id: string; ready: boolean }> }
      peek: (file: string) => Promise<unknown[]>
    }
    const view = service.list().find((item) => item.name === name)
    expect(view?.sessionId).toBe(harness.session.meta.id)

    const tool = harness.tools.find((entry) => entry.name === 'team_task') as CapturedTool
    await tool.run({ action: 'create', subject: '看板任务' }, { sessionId: harness.session.meta.id })
    const board = service.board(harness.session.meta.id)
    expect(board.tasks[0]).toMatchObject({ id: 't1', ready: true })

    await waitFile(String(view?.file))
    const entries = await service.peek(String(view?.file))
    expect(Array.isArray(entries)).toBe(true)
    await expect(service.peek(join(WORKSPACE, 'nope.jsonl'))).rejects.toThrow(/只能看队友的运行记录/)
  })

  test('subagent list 输出队友的角色/状态/绑定任务（team 段引导用的就是这条通道）', async () => {
    const harness = fakeCtx()
    const boardTool = harness.tools.find((entry) => entry.name === 'team_task') as CapturedTool
    await boardTool.run({ action: 'create', subject: '需要绑定的任务' }, { sessionId: harness.session.meta.id })
    await spawnAndSettle(harness, { role: 'explorer', name: 'bound-1', task_id: 't1' })

    const listed = String(await runTool(harness, { action: 'list' }))
    expect(listed, '名单要能认出是哪个队友').toContain('bound-1')
    expect(listed, '要有角色（模型据此判断它能改什么）').toContain('角色 explorer')
    expect(listed, '要有状态').toContain('idle')
    expect(listed, '要有绑定任务（team 段让模型用 list 查队伍与绑定）').toContain('绑定任务 t1')
  })

  test('团队服务 remove：还在干活时拒绝；收工后移除并删运行记录', async () => {
    const harness = fakeCtx()
    harness.streamHandler = (_api, request) =>
      new Promise((_resolve, reject) => {
        request.signal?.addEventListener('abort', () => reject(new Error('aborted')))
        harness.release = () => _resolve(okStream('收工'))
      })
    await runTool(harness, { action: 'spawn', role: 'explorer', task: TASK, background: true, name: 'removable' })
    const service = harness.services.get('team') as { remove: (name: string) => Promise<string> }
    expect(String(await service.remove('removable'))).toContain('还在干活')
    harness.release()
    await until(() => {
      const view = (harness.services.get('team') as { list: () => Array<{ name: string; state: string }> }).list()
      return view.find((item) => item.name === 'removable')?.state === 'idle'
    })
    expect(String(await service.remove('removable'))).toContain('从名册移除')
    expect(String(await service.remove('removable'))).toContain('名册里没有')
  })
})

describe('审查通道与守卫', () => {
  const scope = {
    target: { kind: 'worktree' as const },
    label: '未提交改动',
    diffPath: join(WORKSPACE, 'review.diff'),
    diffBytes: 12,
    stat: ' a.ts | 1 +',
    untracked: [],
  }

  test('/review 通道：派只读审查员、running→finished、findings 写回发起会话', async () => {
    const harness = fakeCtx()
    const review = harness.services.get('review') as {
      spawn: (request: unknown) => { ok: boolean; name?: string; reason?: string }
      status: () => Record<string, unknown> | null
      cancel: () => boolean
    }
    const spawned = review.spawn({ scope, focus: '看并发' })
    expect(spawned.ok).toBe(true)
    const name = String(spawned.name)
    expect(name).toMatch(/^reviewer-/)
    expect(review.status()).toMatchObject({ state: 'running', target: '未提交改动' })

    await until(() => review.status()?.state === 'finished')
    expect(review.status()).toMatchObject({ state: 'finished', findings: '队友结论第一行\n第二行' })
    const lastUser = [...harness.session.messages].reverse().find((message) => message.role === 'user')
    expect(String(lastUser?.content)).toContain('<review-findings ')
    expect(String(lastUser?.content)).toContain('state="已完成"')
    expect(harness.systems.some((item) => item.text.includes('findings 已写进会话'))).toBe(true)
  })

  test('/review 取消：叫停队友并把记录标成取消', async () => {
    const harness = fakeCtx()
    harness.streamHandler = (_api, request) =>
      new Promise((_resolve, reject) => {
        request.signal?.addEventListener('abort', () => reject(new Error('aborted')))
      })
    const review = harness.services.get('review') as {
      spawn: (request: unknown) => { ok: boolean }
      status: () => Record<string, unknown> | null
      cancel: () => boolean
    }
    expect(review.spawn({ scope, focus: '' }).ok).toBe(true)
    expect(review.cancel()).toBe(true)
    expect(review.status()).toMatchObject({ state: 'finished', findings: '审查被取消。' })
    await until(() => {
      const lastUser = [...harness.session.messages].reverse().find((message) => message.role === 'user')
      return String(lastUser?.content).includes('<review-findings ')
    })
    const lastUser = [...harness.session.messages].reverse().find((message) => message.role === 'user')
    expect(String(lastUser?.content)).toContain('审查被取消。')
  })

  test('teammate-mode：非队友会话 defer；按父会话模式拒绝越界写', async () => {
    const harness = fakeCtx()
    await spawnAndSettle(harness, { role: 'explorer', background: true, name: 'guarded' })
    const guard = harness.guards.find((item) => item.id === 'teammate-mode') as Harness['guards'][number]
    expect(await guard.decide({ toolName: 'write', risk: 'write', cwd: WORKSPACE, sessionId: 'someone-else' })).toEqual({
      action: 'defer',
    })

    harness.session.setState('mode', 'explore')
    const denied = (await guard.decide({
      toolName: 'write',
      risk: 'write',
      cwd: WORKSPACE,
      target: join(WORKSPACE, 'a.txt'),
      sessionId: 'someone-else',
      teammate: 'guarded',
    })) as { action: string; reason: string }
    expect(denied.action).toBe('deny')
    expect(denied.reason).toContain('父会话在「探索」模式')

    const read = (await guard.decide({
      toolName: 'read',
      risk: 'read',
      cwd: WORKSPACE,
      sessionId: 'someone-else',
      teammate: 'guarded',
    })) as { action: string }
    expect(read.action).toBe('pass')
  })

  test('teammate-approval：非队友 defer；后台队友在 foreground 上限下不许问', async () => {
    const plain = fakeCtx()
    const plainGuard = plain.guards.find((item) => item.id === 'teammate-approval') as Harness['guards'][number]
    expect(await plainGuard.decide({ toolName: 'bash', risk: 'exec', cwd: WORKSPACE, sessionId: 'x', args: {} })).toEqual({
      action: 'defer',
    })

    const harness = fakeCtx({ config: { approval: 'foreground' } })
    await spawnAndSettle(harness, { role: 'writer', background: true, name: 'bg-writer' })
    const guard = harness.guards.find((item) => item.id === 'teammate-approval') as Harness['guards'][number]
    const denied = (await guard.decide({
      toolName: 'bash',
      risk: 'exec',
      cwd: WORKSPACE,
      sessionId: 'x',
      args: { command: 'pnpm test' },
      teammate: 'bg-writer',
    })) as { action: string }
    expect(denied.action).toBe('deny')
  })

  test('teammate-approval：ask 上限下弹卡，卡上写清队友名字与父会话归属', async () => {
    const harness = fakeCtx({ config: { approval: 'ask' } })
    await spawnAndSettle(harness, { role: 'writer', background: true, name: 'ask-writer' })
    const guard = harness.guards.find((item) => item.id === 'teammate-approval') as Harness['guards'][number]
    const verdict = (await guard.decide({
      toolName: 'bash',
      risk: 'exec',
      cwd: WORKSPACE,
      sessionId: 'x',
      args: { command: 'pnpm test' },
      teammate: 'ask-writer',
    })) as { action: string }
    expect(verdict.action).toBe('pass')
    expect(harness.decisions[0]).toMatchObject({ sessionId: harness.session.meta.id, gateToolName: 'bash' })
    expect(String(harness.decisions[0]?.['toolName'])).toContain('队友 ask-writer')
  })

  test('会话归属解析器：只认在队队友的运行记录，出队后失效', async () => {
    const harness = fakeCtx()
    const { name } = await spawnAndSettle(harness, { role: 'explorer', background: true, name: 'resolved' })
    const view = (harness.services.get('team') as { list: () => Array<{ name: string; file: string }> }).list()
    const file = String(view.find((item) => item.name === name)?.file)
    await waitFile(file)
    const teammateSession = SessionClass.load(file, true, { lease: false })
    try {
      const resolver = harness.resolverFns[0]!
      const fact = resolver(teammateSession.meta.id) as Record<string, unknown> | undefined
      expect(fact).toMatchObject({
        sessionId: harness.session.meta.id,
        sessionPath: harness.session.filePath,
        facts: { teammate: name, teammateSessionId: teammateSession.meta.id },
      })
      expect(resolver('not-a-teammate')).toBeUndefined()
    } finally {
      teammateSession.close()
    }
  })

  test('卸载：disposer 撤掉工具并叫停、关闭在跑的队友', async () => {
    const harness = fakeCtx()
    harness.streamHandler = (_api, request) =>
      new Promise((_resolve, reject) => {
        request.signal?.addEventListener('abort', () => reject(new Error('aborted')))
      })
    await runTool(harness, { action: 'spawn', role: 'explorer', task: TASK, background: true, name: 'doomed' })
    expect(harness.tools.some((tool) => tool.name === 'subagent')).toBe(true)
    expect(() => harness.cleanup()).not.toThrow()
    expect(harness.tools.some((tool) => tool.name === 'subagent')).toBe(false)
    expect(harness.tools.some((tool) => tool.name === 'team_task')).toBe(false)
    expect(harness.prompts).toHaveLength(0)
    expect(harness.sections).toHaveLength(0)
  })
})
