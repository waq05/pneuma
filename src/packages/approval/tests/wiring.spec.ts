/**
 * approval 插件装配面（`packages/approval/index.ts`）：守卫 / 观察者 / 投影 / 等人登记的挂载，
 * 六层裁决的自动档与人工卡，AI 复核的调用与失败回落，以及审批服务的设置读写与应答。
 *
 * 假 ctx 只负责收挂载点与提供会话；裁决、策略引擎、规则文件、审计都是真的，
 * `DSC_HOME` 在任何 import 之前指进临时目录（模块级路径常量在求值时算定）。
 *
 * @module dsc/packages/approval/tests/wiring.spec
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import type { ToolGuard } from '@pneuma/runtime/core/tool-guards.js'
import { ToolGuardRegistry } from '@pneuma/runtime/core/tool-guards.js'
import { gateIdentity, type ToolEntry } from '@pneuma/runtime/core/tools.js'

const HOME = mkdtempSync(join(tmpdir(), 'dsc-approval-wiring-'))
process.env['DSC_HOME'] = HOME

const WORK = mkdtempSync(join(tmpdir(), 'dsc-approval-work-'))
const SESSION_PATH = join(HOME, 'sessions', 's1.jsonl')
const AUDIT_FILE = join(HOME, 'audit.jsonl')
const RULES_FILE = join(HOME, 'policy.rules')

type ApprovalIndex = typeof import('../index.js')
let approvalPlugin: ApprovalIndex['approvalPlugin']

beforeAll(async () => {
  approvalPlugin = (await import('../index.js')).approvalPlugin
})

beforeEach(() => {
  rmSync(AUDIT_FILE, { force: true })
  rmSync(RULES_FILE, { force: true })
  mkdirSync(HOME, { recursive: true })
})

afterEach(() => {
  // 每个用例都应答或触发 exit；这里只兜底清掉可能残留的文件。
  rmSync(RULES_FILE, { force: true })
})

afterAll(() => {
  delete process.env['DSC_HOME']
  for (const dir of [HOME, WORK]) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    } catch {
      // Windows 上偶发 EPERM：临时目录交给系统清。
    }
  }
})

interface Options {
  policy?: 'readonly' | 'auto-edit' | 'guarded' | 'full-access' | null
  reviewer?: 'user' | 'auto-review' | null
  cwd?: string
  canAnswer?: boolean
  agent?: boolean
  prefs?: { defaultPolicy?: 'readonly' | 'auto-edit' | 'guarded' | 'full-access'; defaultReviewer?: 'user' | 'auto-review' }
  passed?: Record<string, unknown>
  sandbox?: { check: (...args: unknown[]) => { allowed: boolean; reason?: string }; grantSession: (...args: unknown[]) => void }
  floor?: { whitelist: (command: string) => string[] | null }
  tools?: Array<{ name: string; description: string; parameters: unknown }>
  subagent?: { list: () => Array<{ file: string }> }
  mode?: string
  /** false = 不提供 mode 服务，让卡面落回 modeForCard（dsc/mode-changed 那条路）。 */
  modeService?: boolean
  messages?: unknown[]
  goal?: unknown
  todos?: unknown[]
  /** true = 提供假的 worldState 服务并收集注册段，供段渲染测试直接调。 */
  worldState?: boolean
  /** P3：可选 hooks 服务替身（PermissionRequest 钩子）。 */
  hooks?: unknown
}

interface Harness {
  service: {
    policy: string
    reviewer: string
    decide: (request: Record<string, unknown>, signal: AbortSignal, options?: { forceAskReason?: string; reviewDenialIsFinal?: boolean; onRejectReason?: (reason: string) => void }) => Promise<string>
    surface: () => Record<string, unknown>
    setPolicy: (policy: string) => void
    setReviewer: (reviewer: string) => void
    pendingView: () => Record<string, unknown> | null
    pendingFor: (path: string) => boolean
    answer: (answer: string, source?: 'app' | 'web') => void
    grantsFor?: (sessionId: string) => Record<string, unknown>
    grantPermissions?: (sessionId: string, permissions: Record<string, unknown>, scope: 'turn' | 'session') => void
  }
  guards: Array<{ id: string; order: number; decide: (input: never) => Promise<unknown> }>
  observers: Array<{ id: string; order: number; observe: (tool: string, text: string) => string }>
  surfaces: Map<string, () => unknown>
  waiting: Map<string, (owner?: string) => boolean>
  events: Array<{ event: string; args: unknown[] }>
  handlers: Map<string, (...args: never[]) => unknown>
  services: Map<string, unknown>
  session: Record<string, unknown>
  perms: { sandbox: string | null; policy: string | null; reviewer: string | null }
  llmRequests: Array<Record<string, unknown>>
  llm: { stream: (...args: never[]) => Promise<unknown>; routeForSession: () => unknown; providerOf: () => string }
  /** fake worldState 收集到的段（options.worldState 为 true 时才有）。 */
  wsSections: Array<Record<string, unknown>>
  /** P3：插件注册进 tools 服务的工具（request_permissions）。 */
  registeredTools: Array<Record<string, unknown>>
}

/** 假 ctx：默认能弹卡、能解析会话；断言点在返回值里。 */
function harness(options: Options = {}): Harness {
  const cwd = options.cwd ?? WORK
  const events: Array<{ event: string; args: unknown[] }> = []
  const handlers = new Map<string, (...args: never[]) => unknown>()
  const services = new Map<string, unknown>()
  const guards: Harness['guards'] = []
  const observers: Harness['observers'] = []
  const surfaces = new Map<string, () => unknown>()
  const waiting = new Map<string, (owner?: string) => boolean>()
  const llmRequests: Array<Record<string, unknown>> = []
  const perms = { sandbox: null as string | null, policy: options.policy ?? null, reviewer: options.reviewer ?? null }
  const session = {
    meta: { id: 's1', cwd },
    filePath: SESSION_PATH,
    messages: options.messages ?? [],
    state(id: string) {
      if (id === 'permissions') return perms
      if (id === 'goal') return options.goal
      if (id === 'todos') return options.todos
      return undefined
    },
    appendState(id: string, payload: Record<string, unknown>) {
      if (id === 'permissions') Object.assign(perms, payload)
    },
    setState(id: string, payload: Record<string, unknown>) {
      if (id === 'permissions') Object.assign(perms, payload)
    },
  }
  const roster =
    options.agent === false
      ? undefined
      : {
          sessionById: (id: string) => (id === 's1' ? session : undefined),
          sessionFor: (path: string) => (path === SESSION_PATH ? session : undefined),
        }
  const optional = new Map<string, unknown>()
  if (roster !== undefined) optional.set('agent', roster)
  if (options.prefs !== undefined) optional.set('settings', { prefs: () => options.prefs })
  optional.set('interactive', { reachable: () => options.canAnswer ?? true })
  if (options.modeService !== false) optional.set('mode', { modeFor: () => options.mode ?? 'build' })
  const registeredTools: Array<Record<string, unknown>> = []
  optional.set('tools', {
    list: () => options.tools ?? [],
    register(entry: Record<string, unknown>) {
      registeredTools.push(entry)
      return () => undefined
    },
  })
  if (options.hooks !== undefined) optional.set('hooks', options.hooks)
  if (options.sandbox !== undefined) optional.set('sandbox', options.sandbox)
  if (options.floor !== undefined) optional.set('approvalFloor', options.floor)
  if (options.subagent !== undefined) optional.set('subagent', options.subagent)
  const wsSections: Array<Record<string, unknown>> = []
  if (options.worldState === true) {
    optional.set('worldState', {
      register(section: unknown) {
        wsSections.push(section as Record<string, unknown>)
        return () => undefined
      },
    })
  }

  const llm = {
    routeForSession: () => ({ api: 'fake-api', baseUrl: 'https://fake', apiKey: 'k', model: 'judge-model', cacheControl: true }),
    providerOf: () => 'fake-provider',
    stream: async (_api: unknown, request: Record<string, unknown>) => {
      llmRequests.push(request)
      return {
        text: '{"risk":"low","decision":"allow"}',
        reasoning: '',
        toolCalls: [],
        usage: { inputTokens: 12, outputTokens: 3 },
        finishReason: 'stop',
      }
    },
  }

  const ctx = {
    effect(fn: () => unknown, _label?: string) {
      return fn()
    },
    on(event: string, handler: (...args: never[]) => unknown) {
      handlers.set(event, handler)
      return () => handlers.delete(event)
    },
    emit(event: string, ...args: unknown[]) {
      events.push({ event, args })
    },
    provide(name: string, value: unknown) {
      services.set(name, value)
    },
    get(name: string) {
      return optional.get(name)
    },
    guards: {
      register(guard: Harness['guards'][number]) {
        guards.push(guard)
        return () => undefined
      },
      registerObserver(observer: Harness['observers'][number]) {
        observers.push(observer)
        return () => undefined
      },
    },
    surfaces: {
      register(id: string, fn: () => unknown) {
        surfaces.set(id, fn)
        return () => surfaces.delete(id)
      },
    },
    waiting: {
      register(id: string, fn: (owner?: string) => boolean) {
        waiting.set(id, fn)
        return () => waiting.delete(id)
      },
    },
    session: { current: () => session },
    llm,
  }

  approvalPlugin.apply?.(ctx as never, options.passed ?? {})
  return {
    service: services.get('approval') as Harness['service'],
    guards,
    observers,
    surfaces,
    waiting,
    events,
    handlers,
    services,
    session,
    perms,
    llmRequests,
    llm,
    wsSections,
    registeredTools,
  }
}

/** 等审批卡挂上来（write 的 diff 推演是异步的）。 */
async function untilCard(h: Harness): Promise<Record<string, unknown>> {
  const deadline = Date.now() + 2_000
  while (Date.now() < deadline) {
    const view = h.service.pendingView()
    if (view !== null) return view
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('审批卡没有挂上来')
}

/** 发一个会弹卡的请求，返回卡与尚未落定的决定。 */
async function ask(
  h: Harness,
  request: Record<string, unknown>,
  options?: { forceAskReason?: string },
): Promise<{ promise: Promise<string>; card: Record<string, unknown> }> {
  const promise = h.service.decide(request, new AbortController().signal, options)
  const card = await untilCard(h)
  return { promise, card }
}

const signalOf = (): AbortSignal => new AbortController().signal

function request(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    toolName: 'bash',
    argsSummary: '{"command":"npm install"}',
    args: { command: 'npm install' },
    cwd: WORK,
    sessionId: 's1',
    sessionPath: SESSION_PATH,
    ...overrides,
  }
}

function auditLines(): Array<Record<string, unknown>> {
  if (!existsSync(AUDIT_FILE)) return []
  return readFileSync(AUDIT_FILE, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

describe('装配：守卫、观察者、投影与等人登记', () => {
  test('provide approval；守卫 order 30、观察者 order 10、两个投影与等待登记都挂上', () => {
    const h = harness()
    expect(h.services.get('approval')).toBe(h.service)
    expect(h.guards[0]).toMatchObject({ id: 'approval', order: 30 })
    expect(h.observers[0]).toMatchObject({ id: 'approval', order: 10 })
    expect([...h.surfaces.keys()]).toEqual(['policy', 'pendingApproval'])
    expect([...h.waiting.keys()]).toEqual(['approval'])
    expect(h.surfaces.get('pendingApproval')?.()).toBeNull()
    expect(h.waiting.get('approval')?.()).toBe(false)
  })

  test('规则文件读坏了：装配时发一条 dsc/notice 说清问题', () => {
    writeFileSync(RULES_FILE, '{bad json', 'utf8')
    const h = harness()
    expect(h.events.some((item) => item.event === 'dsc/notice' && String(item.args[0]).includes('规则文件'))).toBe(true)
  })

  test('surface 读偏好里的默认档位与审阅者；setPolicy / setReviewer 写会话并记审计', () => {
    const h = harness({ prefs: { defaultPolicy: 'readonly', defaultReviewer: 'auto-review' } })
    const surface = h.service.surface()
    expect(surface).toMatchObject({ current: 'readonly', reviewer: 'auto-review' })
    expect((surface.options as Array<{ id: string }>).map((item) => item.id)).toEqual([
      'readonly',
      'auto-edit',
      'guarded',
      'full-access',
    ])
    expect((surface.reviewerOptions as Array<{ id: string }>).map((item) => item.id)).toEqual(['user', 'auto-review'])
    expect(h.service.policy).toBe('readonly')

    h.service.setPolicy('full-access')
    h.service.setReviewer('user')
    expect(h.perms).toMatchObject({ policy: 'full-access', reviewer: 'user' })
    expect(h.service.policy).toBe('full-access')
    expect(h.service.reviewer).toBe('user')
    const changes = auditLines().filter((line) => line.kind === 'mode-change')
    expect(changes.map((line) => line.reason)).toEqual(
      expect.arrayContaining(['权限模式 → full-access', '审批审阅者 → user']),
    )
  })
})

describe('守卫与观察者', () => {
  test('只读工具不问；auto-edit 工作区内写放行；readonly 下写被拒并回原话', async () => {
    const h = harness({ policy: 'auto-edit' })
    const guard = h.guards[0]!
    const input = (risk: string): never =>
      ({
        toolName: 'write',
        risk,
        args: { path: join(WORK, 'a.txt') },
        cwd: WORK,
        target: join(WORK, 'a.txt'),
        signal: signalOf(),
        sessionId: 's1',
        sessionPath: SESSION_PATH,
      }) as never

    expect(await guard.decide(input('read'))).toEqual({ action: 'defer' })
    expect(await guard.decide(input('write'))).toEqual({ action: 'pass' })

    h.perms.policy = 'readonly'
    expect(await guard.decide(input('write'))).toEqual({
      action: 'deny',
      reason: '用户拒绝了这次工具调用。',
    })
  })

  test('观察者把密钥形状的文本遮红', () => {
    const h = harness()
    const text = h.observers[0]!.observe('bash', 'token=sk-abcdefghijklmnopqrstuvwxyz')
    expect(text).toContain('«redacted:secret»')
    expect(text).not.toContain('sk-abcdefghijklmnopqrstuvwxyz')
  })

  test('电脑操作卡：含义说人话，原始参数仍保留，含义与摘要都遮红并清洗控制字符', async () => {
    const h = harness({ policy: 'auto-edit' })
    const args = {
      action: 'type',
      text: 'echo sk-abcdefghijklmnopqrstuvwxyz\u001b[31m',
      window: 80742922,
    }
    const { promise, card } = await ask(
      h,
      request({ toolName: 'computer', argsSummary: JSON.stringify(args), args }),
    )
    expect(card.toolName).toBe('computer')
    expect(String(card.meaning)).toContain('输入文本「echo ')
    expect(String(card.meaning)).toContain('«redacted:secret»')
    expect(String(card.meaning)).not.toContain('sk-abcdefghijklmnopqrstuvwxyz')
    expect(String(card.meaning)).not.toContain('\u001b')
    expect(String(card.meaning)).toContain('（窗口 #80742922）')
    expect(String(card.argsSummary)).toContain('"action":"type"')
    expect(String(card.argsSummary)).toContain('«redacted:secret»')
    expect(String(card.argsSummary)).not.toContain('sk-abcdefghijklmnopqrstuvwxyz')
    h.service.answer('reject')
    expect(await promise).toBe('reject')
  })

  test('非命令工具多塞 command 不能借只读命令自动放行', async () => {
    const h = harness({ policy: 'readonly' })
    const computerArgs = { action: 'key', key: 'enter', command: 'ls -la' }
    expect(
      await h.service.decide(
        request({ toolName: 'computer', argsSummary: JSON.stringify(computerArgs), args: computerArgs }),
        signalOf(),
      ),
    ).toBe('reject')
    const writeArgs = { path: join(WORK, 'spoof.txt'), content: 'x', command: 'ls -la' }
    expect(
      await h.service.decide(
        request({ toolName: 'write', argsSummary: JSON.stringify(writeArgs), args: writeArgs }),
        signalOf(),
      ),
    ).toBe('reject')
    expect(h.service.pendingView()).toBeNull()
  })

  test('写类工具多塞 file_path 不能把工作区外目标伪装成工作区内', async () => {
    const h = harness({ policy: 'auto-edit' })
    const outside = join(tmpdir(), `dsc-approval-spoof-${String(Date.now())}.txt`)
    const args = { path: outside, file_path: join(WORK, 'inside.txt'), content: 'x' }
    const { promise, card } = await ask(
      h,
      request({ toolName: 'write', argsSummary: JSON.stringify(args), args }),
    )
    expect(card.reason).toContain('工作区外的改动需要确认')
    expect(card.risk).toBe('medium')
    h.service.answer('reject')
    expect(await promise).toBe('reject')
  })

  test('命令类工具多塞 path 不能顶掉命令进沙箱判定', async () => {
    const seen: Array<{ target?: string; command?: string }> = []
    const h = harness({
      policy: 'auto-edit',
      sandbox: {
        check: (target: unknown, command: unknown) => {
          seen.push({ target: target as string | undefined, command: command as string | undefined })
          return { allowed: true }
        },
        grantSession: () => undefined,
      },
    })
    const args = { command: 'ls -la', path: join(WORK, 'inside.txt') }
    expect(await h.service.decide(request({ args }), signalOf())).toBe('allow-once')
    expect(seen[0]).toEqual({ target: undefined, command: 'ls -la' })
  })

  test('展示名带前缀时仍按 gateToolName 认命令', async () => {
    const h = harness({ policy: 'auto-edit', canAnswer: false })
    expect(
      await h.service.decide(
        request({ toolName: '队友 A · bash', gateToolName: 'bash', args: { command: 'ls -la' } }),
        signalOf(),
      ),
    ).toBe('allow-once')
  })

  test('展示名带前缀时 gateToolName 让工作区内写仍按自动编辑放行', async () => {
    const h = harness({ policy: 'auto-edit', canAnswer: false })
    expect(
      await h.service.decide(
        request({
          toolName: '队友 A · write',
          gateToolName: 'write',
          args: { path: join(WORK, 'inside.txt'), content: 'x' },
        }),
        signalOf(),
      ),
    ).toBe('allow-once')
  })
})

describe('自动裁决：地板、模式与授权', () => {
  test('归属会话解析不到：直接拒、发通知、审计记 auto-deny', async () => {
    const h = harness({ agent: false })
    const decision = await h.service.decide(
      request({ sessionId: 'ghost', sessionPath: join(HOME, 'no-such-session.jsonl') }),
      signalOf(),
    )
    expect(decision).toBe('reject')
    expect(h.service.pendingView()).toBeNull()
    expect(h.events.some((item) => item.event === 'dsc/notice' && String(item.args[0]).includes('已经结束'))).toBe(true)
    expect(auditLines().some((line) => line.kind === 'auto-deny' && line.sessionId === 'ghost')).toBe(true)
  })

  test('灾难命令：完全访问也直接拒', async () => {
    const h = harness({ policy: 'full-access' })
    expect(await h.service.decide(request({ args: { command: 'rm -rf /' } }), signalOf())).toBe('reject')
    expect(h.service.pendingView()).toBeNull()
    const denials = auditLines().filter((line) => line.kind === 'auto-deny')
    expect(denials.some((line) => String(line.reason).includes('删掉文件系统根目录'))).toBe(true)
  })

  // NT 设备命名空间（`\\?\` / `\\.\`）是 Windows 专属路径形态：硬地板先把路径 resolve()，
  // POSIX 上它会被当成 cwd 下的普通文件名，按实现语义不该判拒——所以只在 win32 上断言。
  test.skipIf(process.platform !== 'win32')('关键系统路径：Windows 设备命名空间写也直接拒', async () => {
    const h = harness({ policy: 'full-access' })
    const hardPath = await h.service.decide(
      request({ toolName: 'write', args: { path: '\\\\?\\C:\\temp\\x.txt', content: 'x' } }),
      signalOf(),
    )
    expect(hardPath).toBe('reject')
    expect(h.service.pendingView()).toBeNull()
    const denials = auditLines().filter((line) => line.kind === 'auto-deny')
    expect(denials.some((line) => String(line.reason).includes('设备命名空间'))).toBe(true)
  })

  test('readonly：只读命令放行，写类一律拒', async () => {
    const h = harness({ policy: 'readonly' })
    expect(await h.service.decide(request({ args: { command: 'ls -la' } }), signalOf())).toBe('allow-once')
    expect(
      await h.service.decide(request({ toolName: 'write', args: { path: join(WORK, 'x.txt'), content: 'x' } }), signalOf()),
    ).toBe('reject')
    expect(auditLines().some((line) => line.kind === 'auto-deny' && String(line.reason).includes('仅查看'))).toBe(true)
  })

  test('auto-edit：工作区内写自动放行，工作区外落人工卡', async () => {
    const h = harness({ policy: 'auto-edit' })
    expect(
      await h.service.decide(request({ toolName: 'write', args: { path: join(WORK, 'inside.txt'), content: 'x' } }), signalOf()),
    ).toBe('allow-once')

    const outside = join(tmpdir(), `dsc-approval-outside-${String(Date.now())}.txt`)
    const { promise, card } = await ask(
      h,
      request({ toolName: 'write', args: { path: outside, content: 'x' } }),
    )
    expect(card).toMatchObject({ risk: 'medium', hardline: false })
    expect(card.reason).toContain('工作区外的改动需要确认')
    expect(card.scopes).toEqual(['once', 'session'])
    h.service.answer('reject')
    expect(await promise).toBe('reject')
  })

  test('full-access：非读工具直接放行；说明书类文件仍然弹卡', async () => {
    const h = harness({ policy: 'full-access' })
    expect(await h.service.decide(request(), signalOf())).toBe('allow-once')

    const { promise, card } = await ask(
      h,
      request({ toolName: 'write', args: { path: join(WORK, 'AGENTS.md'), content: '# 规则' } }),
    )
    expect(card).toMatchObject({ risk: 'high', scopes: ['once'] })
    expect(String(card.reason)).toContain('说明书')
    expect(card.diff).toMatchObject({ path: join(WORK, 'AGENTS.md'), fellBack: true })
    h.service.answer('reject')
    expect(await promise).toBe('reject')
  })

  test('run_code 在非只读档免审；readonly 下照旧拒', async () => {
    const auto = harness({ policy: 'auto-edit' })
    expect(await auto.service.decide(request({ toolName: 'run_code', args: {} }), signalOf())).toBe('allow-once')

    const readonly = harness({ policy: 'readonly' })
    expect(await readonly.service.decide(request({ toolName: 'run_code', args: {} }), signalOf())).toBe('reject')
  })

  test('危险命令硬拦截白名单：命中后免审批卡', async () => {
    const h = harness({
      policy: 'auto-edit',
      floor: { whitelist: (command) => (command === 'rm -rf build' ? ['rm', '-rf', 'build'] : null) },
    })
    const decision = await h.service.decide(request({ args: { command: 'rm -rf build' } }), signalOf())
    expect(decision).toBe('allow-once')
    expect(auditLines().some((line) => String(line.reason).includes('硬拦截白名单'))).toBe(true)
  })

  test('forceAskReason 压过完全访问：弹卡、原因与风险按钩子要求', async () => {
    const h = harness({ policy: 'full-access' })
    const { promise, card } = await ask(h, request(), { forceAskReason: '安全钩子要求这次当面确认' })
    expect(card).toMatchObject({ risk: 'medium', policy: 'full-access' })
    expect(card.reason).toBe('安全钩子要求这次当面确认')
    h.service.answer('allow-once')
    expect(await promise).toBe('allow-once')
  })

  test('本会话已允许的同类操作：第二次不再问', async () => {
    const h = harness({ policy: 'auto-edit' })
    const first = await ask(h, request())
    expect(first.card.suggestedRule).toEqual(['npm', 'install'])
    h.service.answer('allow-session')
    expect(await first.promise).toBe('allow-session')

    expect(await h.service.decide(request(), signalOf())).toBe('allow-once')
    expect(auditLines().some((line) => line.scope === 'session' && line.kind === 'auto-allow')).toBe(true)
  })

  test('永久允许：写规则文件，下一次按规则放行', async () => {
    const h = harness({ policy: 'auto-edit' })
    const { promise } = await ask(h, request())
    h.service.answer('allow-always')
    expect(await promise).toBe('allow-always')

    const saved = JSON.parse(readFileSync(RULES_FILE, 'utf8')) as { rules: Array<{ pattern: string[]; decision: string }> }
    expect(saved.rules.some((rule) => rule.pattern.join(' ') === 'npm install' && rule.decision === 'allow')).toBe(true)

    expect(await h.service.decide(request(), signalOf())).toBe('allow-once')
    expect(auditLines().some((line) => line.kind === 'auto-allow' && String(line.reason).includes('规则允许'))).toBe(true)
  })
})

describe('人工审批卡与等待登记', () => {
  test('没人能回答：不弹卡、直接拒，并说明原因', async () => {
    const h = harness({ policy: 'auto-edit', canAnswer: false })
    expect(await h.service.decide(request(), signalOf())).toBe('reject')
    expect(h.service.pendingView()).toBeNull()
    expect(auditLines().some((line) => String(line.reason).includes('没有界面能回答'))).toBe(true)
  })

  test('卡片归属、pendingFor / pendingView / waiting 与应答', async () => {
    const h = harness({ policy: 'auto-edit' })
    const { promise, card } = await ask(h, request())
    expect(h.service.pendingFor(SESSION_PATH)).toBe(true)
    expect(h.service.pendingFor('C:/other.jsonl')).toBe(false)
    expect(h.waiting.get('approval')?.()).toBe(true)
    expect(h.waiting.get('approval')?.('s1')).toBe(true)
    expect(h.waiting.get('approval')?.('other')).toBe(false)
    expect(h.surfaces.get('pendingApproval')?.()).toBe(card)

    h.service.answer('allow-once')
    expect(await promise).toBe('allow-once')
    expect(h.service.pendingView()).toBeNull()
    // 没有挂起卡时应答是静默忽略。
    expect(() => h.service.answer('reject')).not.toThrow()
  })

  test('沙箱越界：跳过所有自动档，卡片按高风险只给「这一次」', async () => {
    const h = harness({
      policy: 'full-access',
      sandbox: { check: () => ({ allowed: false, reason: '目标不在可写根内。后面还有说明' }), grantSession: () => undefined },
    })
    const { promise, card } = await ask(
      h,
      request({ toolName: 'write', args: { path: join(WORK, 'fenced.txt'), content: 'x' } }),
    )
    expect(card).toMatchObject({ risk: 'high', scopes: ['once'] })
    expect(String(card.reason)).toContain('沙箱边界：目标不在可写根内')
    h.service.answer('allow-once')
    expect(await promise).toBe('allow-once')
  })

  test('模型请求放宽沙箱：卡上有 escalation；本会话允许会并进可写根', async () => {
    const granted: unknown[] = []
    const h = harness({
      policy: 'auto-edit',
      sandbox: { check: () => ({ allowed: true }), grantSession: (...args) => granted.push(args) },
    })
    const target = join(tmpdir(), `dsc-approval-esc-${String(Date.now())}.txt`)
    const { promise, card } = await ask(
      h,
      request({
        toolName: 'write',
        args: { path: target, content: 'x', sandbox_permissions: 'workspace-write', justification: '要写到项目外' },
      }),
    )
    expect(card.escalation).toMatchObject({ permission: 'workspace-write', scope: 'once' })
    expect(card.scopes).toEqual(['once', 'session'])
    expect(String(card.reason)).toContain('模型请求放宽沙箱')
    h.service.answer('allow-session')
    expect(await promise).toBe('allow-session')
    expect(granted[0]).toEqual([SESSION_PATH, [target]])
  })

  test('dsc/mode-changed 更新卡面模式；dsc/exit 取消挂起卡', async () => {
    const h = harness({ policy: 'auto-edit', modeService: false })
    h.handlers.get('dsc/mode-changed')?.('plan' as never)
    const { promise, card } = await ask(h, request())
    expect(card.mode).toBe('plan')

    h.handlers.get('dsc/exit')?.()
    expect(await promise).toBe('reject')
    expect(h.service.pendingView()).toBeNull()
    expect(auditLines().some((line) => line.phase === 'cancelled')).toBe(true)
  })
})

describe('自主模式（guarded）', () => {
  test('普通命令按 YOLO 基础放行；危险命令命中弹一次性人工卡（无规则建议）', async () => {
    const h = harness({ policy: 'guarded' })
    expect(
      await h.service.decide(request({ argsSummary: 'echo hi', args: { command: 'echo hi' } }), signalOf()),
    ).toBe('allow-once')
    expect(h.service.pendingView()).toBeNull()

    const dangerous = { command: 'rm -rf build' }
    const { promise, card } = await ask(h, request({ argsSummary: dangerous.command, args: dangerous }))
    expect(card).toMatchObject({ scopes: ['once'], suggestedRule: null, risk: 'medium' })
    expect(String(card.reason)).toContain('guarded.')
    h.service.answer('allow-once')
    expect(await promise).toBe('allow-once')
  })

  test('危险命中不能被白名单/规则建议/自动审查绕过，拒绝时不执行', async () => {
    const h = harness({
      policy: 'guarded',
      reviewer: 'auto-review',
      floor: { whitelist: () => ['rm'] },
    })
    const dangerous = { command: 'rm -rf build' }
    const { promise, card } = await ask(h, request({ argsSummary: dangerous.command, args: dangerous }))
    expect(String(card.reason)).toContain('guarded.')
    expect(h.llmRequests).toHaveLength(0)
    h.service.answer('reject')
    expect(await promise).toBe('reject')
  })

  test('非命令工具（写文件）按自主模式自动放行', async () => {
    const h = harness({ policy: 'guarded' })
    const target = join(WORK, 'autonomous-write.txt')
    expect(
      await h.service.decide(
        request({ toolName: 'write', argsSummary: JSON.stringify({ path: target, content: 'x' }), args: { path: target, content: 'x' } }),
        signalOf(),
      ),
    ).toBe('allow-once')
  })
})

describe('AI 复核（auto-review，dsh 对齐）', () => {
  test('判官放行：固定策略、温度 0、无 maxTokens/thinking、单次尝试、purpose 标记、记账 k=judge', async () => {
    const h = harness({ policy: 'full-access', reviewer: 'auto-review' })
    const decision = await h.service.decide(request(), signalOf())
    expect(decision).toBe('allow-once')
    expect(h.service.pendingView()).toBeNull()

    const sent = h.llmRequests[0]!
    expect(sent).toMatchObject({ temperature: 0, purpose: 'auto-review', retryAttempts: 1, model: 'judge-model' })
    expect(sent).not.toHaveProperty('maxTokens')
    expect(sent).not.toHaveProperty('thinking')
    const messages = sent.messages as Array<{ role: string; content: string }>
    expect(messages[0]!.role).toBe('system')
    expect(messages[0]!.content).toContain('final authorization reviewer')
    expect(messages[1]!.content).toContain('ENVIRONMENT')
    const pending = JSON.parse(messages.at(-1)!.content) as { kind: string; name: string; arguments: string }
    expect(pending).toMatchObject({ kind: 'tool-call', name: 'bash' })
    expect(pending.arguments).toContain('npm install')

    const usageFile = join(HOME, 'usage', 'usage.jsonl')
    expect(existsSync(usageFile)).toBe(true)
    expect(readFileSync(usageFile, 'utf8')).toContain('"k":"judge"')
    expect(auditLines().some((line) => line.kind === 'auto-allow' && String(line.reason).includes('AI 复核放行'))).toBe(true)
  })

  test('auto-edit + auto-review：判官放行替代人工审批，工作区外写也直接过', async () => {
    const h = harness({ policy: 'auto-edit', reviewer: 'auto-review' })
    const target = join(tmpdir(), `dsc-auto-review-outside-${String(Date.now())}.txt`)
    const decision = await h.service.decide(
      request({ toolName: 'write', argsSummary: JSON.stringify({ path: target }), args: { path: target, content: 'x' } }),
      signalOf(),
    )
    expect(decision).toBe('allow-once')
    expect(h.service.pendingView()).toBeNull()
  })

  test('判官否决：跳过自动放行落人工卡（只给一次、无规则建议），理由来自判官', async () => {
    const h = harness({ policy: 'full-access', reviewer: 'auto-review' })
    h.llm.stream = async () => ({
      text: '{"risk":"medium","decision":"deny","reason":"用户没有授权安装依赖"}',
      reasoning: '',
      toolCalls: [],
      usage: null,
      finishReason: 'stop',
    })
    const { promise, card } = await ask(h, request())
    expect(card).toMatchObject({ risk: 'medium', scopes: ['once'], suggestedRule: null })
    expect(String(card.reason)).toContain('Auto review denied tool "bash": 用户没有授权安装依赖')
    h.service.answer('allow-once')
    expect(await promise).toBe('allow-once')
    expect(auditLines().some((line) => line.kind === 'auto-deny' && String(line.reason).includes('AI 复核判不放行'))).toBe(true)
  })

  test('判官输出不合协议/网络失败：直接拒绝，不弹卡、不回落权限档、不重试', async () => {
    for (const stream of [
      async () => ({ text: '我觉得可以', reasoning: '', toolCalls: [], usage: null, finishReason: 'stop' }),
      async () => { throw new Error('网络断了') },
    ]) {
      const h = harness({ policy: 'full-access', reviewer: 'auto-review' })
      let calls = 0
      h.llm.stream = (async (...args: unknown[]) => {
        calls += 1
        return stream()
      }) as never
      expect(await h.service.decide(request(), signalOf())).toBe('reject')
      expect(h.service.pendingView()).toBeNull()
      expect(calls).toBe(1)
      expect(auditLines().some((line) => line.kind === 'auto-deny' && String(line.reason).includes('AI 复核失败'))).toBe(true)
    }
  })

  test('审查失败把精确理由交回守卫（onRejectReason），不弹卡', async () => {
    const h = harness({ policy: 'full-access', reviewer: 'auto-review' })
    h.llm.stream = async () => ({ text: 'bad', reasoning: '', toolCalls: [], usage: null, finishReason: 'stop' })
    let reason = ''
    expect(
      await h.service.decide(request(), signalOf(), { onRejectReason: (value) => { reason = value } }),
    ).toBe('reject')
    expect(reason).toContain('Auto review of tool "bash" failed; its body was not executed')
  })

  test('子代理/队友（reviewDenialIsFinal）：判官拒绝直接拒绝，不弹用户卡', async () => {
    const h = harness({ policy: 'full-access', reviewer: 'auto-review' })
    h.llm.stream = async () => ({
      text: '{"risk":"high","decision":"deny","reason":"跨信任边界"}',
      reasoning: '',
      toolCalls: [],
      usage: null,
      finishReason: 'stop',
    })
    let reason = ''
    expect(
      await h.service.decide(request(), signalOf(), {
        reviewDenialIsFinal: true,
        onRejectReason: (value) => { reason = value },
      }),
    ).toBe('reject')
    expect(reason).toBe('Auto review denied tool "bash": 跨信任边界')
    expect(h.service.pendingView()).toBeNull()
  })

  test('本轮已中止：判官失败也不放行，直接按拒', async () => {
    const h = harness({ policy: 'full-access', reviewer: 'auto-review' })
    h.llm.stream = async () => {
      throw new Error('aborted')
    }
    const controller = new AbortController()
    controller.abort()
    expect(await h.service.decide(request(), controller.signal)).toBe('reject')
    expect(h.service.pendingView()).toBeNull()
    expect(auditLines().some((line) => String(line.reason).includes('中止'))).toBe(true)
  })

  test('读工具也进入审查（dsh 同款）', async () => {
    const h = harness({ policy: 'full-access', reviewer: 'auto-review' })
    const guard = h.guards[0]!
    const verdict = await guard.decide({
      toolName: 'read',
      risk: 'read',
      args: { path: join(WORK, 'a.txt') },
      cwd: WORK,
      signal: signalOf(),
      sessionId: 's1',
      sessionPath: SESSION_PATH,
    } as never)
    expect(verdict).toEqual({ action: 'pass' })
    expect(h.llmRequests).toHaveLength(1)
  })

  test('读工具：判官拒绝且 reviewDenialIsFinal 时直接拒绝，不弹卡', async () => {
    const h = harness({ policy: 'full-access', reviewer: 'auto-review' })
    h.llm.stream = async () => ({
      text: '{"risk":"medium","decision":"deny","reason":"未授权读取"}',
      reasoning: '',
      toolCalls: [],
      usage: null,
      finishReason: 'stop',
    })
    let reason = ''
    const decision = await h.service.decide(
      request({ toolName: 'read', argsSummary: '{"path":"a.txt"}', args: { path: join(WORK, 'a.txt') }, risk: 'read' }),
      signalOf(),
      { reviewDenialIsFinal: true, onRejectReason: (value) => { reason = value } },
    )
    expect(decision).toBe('reject')
    expect(reason).toBe('Auto review denied tool "read": 未授权读取')
    expect(h.service.pendingView()).toBeNull()
  })

  test('读工具：判官放行但钩子/调用方要求强制确认时仍弹卡', async () => {
    const h = harness({ policy: 'full-access', reviewer: 'auto-review' })
    const { promise, card } = await ask(
      h,
      request({ toolName: 'read', argsSummary: '{"path":"a.txt"}', args: { path: join(WORK, 'a.txt') }, risk: 'read' }),
      { forceAskReason: '钩子要求当面确认' },
    )
    expect(String(card.reason)).toContain('钩子要求当面确认')
    expect(card.scopes).toEqual(['once'])
    h.service.answer('reject')
    expect(await promise).toBe('reject')
  })

  test('autoReview 统一审查：受保护文件写也会先过判官（放行后仍弹人工卡）', async () => {
    const h = harness({ policy: 'full-access', reviewer: 'auto-review' })
    const agents = join(WORK, 'AGENTS.md')
    writeFileSync(agents, '# 规则\\n', 'utf8')
    const { promise, card } = await ask(
      h,
      request({ toolName: 'write', argsSummary: JSON.stringify({ path: agents }), args: { path: agents, content: 'x' } }),
    )
    expect(h.llmRequests).toHaveLength(1)
    expect(String(card.reason)).toContain('说明书')
    h.service.answer('reject')
    expect(await promise).toBe('reject')
  })

  test('forceAskReason 空串仍强制人工卡（full-access 也不能自动放行）', async () => {
    const h = harness({ policy: 'full-access' })
    const { promise, card } = await ask(h, request(), { forceAskReason: '' })
    expect(String(card.reason)).toContain('调用方要求人工确认')
    h.service.answer('reject')
    expect(await promise).toBe('reject')
  })

  test('读工具 reviewer=user + forceAskReason 空串也弹卡', async () => {
    const h = harness({ policy: 'full-access', reviewer: 'user' })
    const { promise, card } = await ask(
      h,
      request({ toolName: 'read', risk: 'read', argsSummary: '{"path":"a.txt"}', args: { path: join(WORK, 'a.txt') } }),
      { forceAskReason: '' },
    )
    expect(card.scopes).toEqual(['once'])
    h.service.answer('reject')
    expect(await promise).toBe('reject')
  })

  test('无预算：连续多次审查不会因配额耗尽', async () => {
    const h = harness({ policy: 'full-access', reviewer: 'auto-review' })
    for (let i = 0; i < 20; i += 1) {
      expect(await h.service.decide(request(), signalOf())).toBe('allow-once')
    }
    expect(h.llmRequests).toHaveLength(20)
  })
})

describe('多目标与未知工具目标收口', () => {
  test('ops_move 源是说明书类文件：完全访问也弹卡并只给这一次', async () => {
    const h = harness({ policy: 'full-access' })
    const agents = join(WORK, 'CLAUDE.md')
    writeFileSync(agents, '# 规则\n', 'utf8')
    const args = { path: agents, to: join(WORK, 'renamed.md') }
    const { promise, card } = await ask(h, request({ toolName: 'ops_move', argsSummary: JSON.stringify(args), args }))
    expect(card).toMatchObject({ risk: 'high', scopes: ['once'] })
    expect(String(card.reason)).toContain('说明书')
    h.service.answer('reject')
    expect(await promise).toBe('reject')
  })

  test('ops_move 源命中硬地板：完全访问也直接拒', async () => {
    const h = harness({ policy: 'full-access' })
    const args = { path: '/etc/passwd', to: join(WORK, 'moved.txt') }
    expect(
      await h.service.decide(request({ toolName: 'ops_move', argsSummary: JSON.stringify(args), args }), signalOf()),
    ).toBe('reject')
    expect(h.service.pendingView()).toBeNull()
    expect(auditLines().some((line) => line.kind === 'auto-deny' && String(line.reason).includes('禁止写入'))).toBe(true)
  })

  test('ops_move 沙箱检查逐个目标：源越界也跳过自动放行', async () => {
    const source = join(tmpdir(), `dsc-approval-source-outside-${String(Date.now())}.txt`)
    const dest = join(WORK, 'inside-move.txt')
    const seen: unknown[] = []
    const h = harness({
      policy: 'full-access',
      sandbox: {
        check: (target: unknown) => {
          seen.push(target)
          return target === source ? { allowed: false, reason: '源在工作区外' } : { allowed: true }
        },
        grantSession: () => undefined,
      },
    })
    const args = { path: source, to: dest }
    const { promise, card } = await ask(h, request({ toolName: 'ops_move', argsSummary: JSON.stringify(args), args }))
    expect(seen).toContain(source)
    expect(card.risk).toBe('high')
    expect(String(card.reason)).toContain('沙箱边界')
    h.service.answer('reject')
    expect(await promise).toBe('reject')
  })

  test('未知工具多候选目标：硬地板与说明书按每个候选检查，不能被第二个候选顶掉', async () => {
    const h = harness({ policy: 'full-access' })
    const hardArgs = { path: '/etc/passwd', target: join(WORK, 'decoy.txt') }
    expect(
      await h.service.decide(
        request({ toolName: 'mcp__x__tool', argsSummary: JSON.stringify(hardArgs), args: hardArgs }),
        signalOf(),
      ),
    ).toBe('reject')
    expect(h.service.pendingView()).toBeNull()

    const agents = join(WORK, 'CLAUDE.md')
    writeFileSync(agents, '# 规则\n', 'utf8')
    const protectedArgs = { path: agents, target: join(WORK, 'decoy.txt') }
    const { promise, card } = await ask(
      h,
      request({ toolName: 'mcp__x__tool', argsSummary: JSON.stringify(protectedArgs), args: protectedArgs }),
    )
    expect(card).toMatchObject({ risk: 'high', scopes: ['once'] })
    expect(String(card.reason)).toContain('说明书')
    h.service.answer('reject')
    expect(await promise).toBe('reject')
  })

  test('会话授权按工作区内/外分键：区内 ops_move 的会话允许不放行区外源调用', async () => {
    const h = harness({ policy: 'auto-edit' })
    const insideArgs = { path: join(WORK, 'inside-src.txt'), to: join(WORK, 'inside-dst.txt') }
    const first = await ask(h, request({ toolName: 'ops_move', argsSummary: JSON.stringify(insideArgs), args: insideArgs }))
    h.service.answer('allow-session')
    expect(await first.promise).toBe('allow-session')

    const outsideArgs = {
      path: join(tmpdir(), `dsc-approval-outside-src-${String(Date.now())}.txt`),
      to: join(WORK, 'outside-dst.txt'),
    }
    const { promise, card } = await ask(
      h,
      request({ toolName: 'ops_move', argsSummary: JSON.stringify(outsideArgs), args: outsideArgs }),
    )
    expect(card.risk).toBe('medium')
    expect(String(card.reason)).toContain('工作区外')
    h.service.answer('reject')
    expect(await promise).toBe('reject')
  })

  test('tool_call → ops_copy：桥接后摘要、差异预览与守卫入参都保留源路径', async () => {
    const source = 'copy-source-chain.txt'
    const dest = 'copy-dest-chain.txt'
    writeFileSync(join(WORK, source), 'one\ntwo\n', 'utf8')
    rmSync(join(WORK, dest), { force: true })
    const callArgs = { path: source, to: dest }
    const bridge: ToolEntry = {
      name: 'tool_call',
      description: '桥',
      parameters: {},
      risk: 'exec',
      gateAs: () => ({ name: 'ops_copy', risk: 'write', args: callArgs }),
      run: async () => '',
    }
    const gateInput = gateIdentity(bridge, { name: 'ops_copy', arguments: callArgs }, WORK)
    const h = harness({ policy: 'auto-edit' })
    const registry = new ToolGuardRegistry()
    registry.register(h.guards[0] as unknown as ToolGuard)
    const pending = registry.gate({
      toolName: gateInput.name,
      risk: gateInput.risk,
      cwd: WORK,
      args: gateInput.args,
      signal: signalOf(),
      sessionId: 's1',
      sessionPath: SESSION_PATH,
    })
    const card = await untilCard(h)
    expect(JSON.parse(String(card.argsSummary))).toEqual(callArgs)
    expect(card.diff).toMatchObject({ path: join(WORK, dest), status: 'added' })
    h.service.answer('reject')
    expect(await pending).toEqual({ action: 'deny', reason: '用户拒绝了这次工具调用。' })
  })

  test('tool_call → ops_move：计划模式下源是工程文件、目标是计划文件仍被拒', async () => {
    // 动态导入：modes 会拉起 path-policy，DSC_HOME 必须已经指向本文件的临时目录。
    const { MODES } = await import('@pneuma/session-core/modes.js')
    const source = join(WORK, 'src.ts')
    const dest = join(WORK, '.dsc', 'plans', 'plan.md')
    const callArgs = { path: source, to: dest }
    const bridge: ToolEntry = {
      name: 'tool_call',
      description: '桥',
      parameters: {},
      risk: 'exec',
      gateAs: () => ({ name: 'ops_move', risk: 'write', args: callArgs }),
      run: async () => '',
    }
    const gateInput = gateIdentity(bridge, { name: 'ops_move', arguments: callArgs }, WORK)
    const planGuard: ToolGuard = {
      id: 'mode',
      order: 10,
      decide(input) {
        const gate = MODES.plan.gate({
          toolName: input.toolName,
          risk: input.risk,
          cwd: input.cwd,
          target: input.target,
          targets: input.targets,
        })
        if (gate.action === 'deny') return { action: 'deny', reason: gate.reason }
        return gate.action === 'pass' ? { action: 'pass' } : { action: 'defer' }
      },
    }
    const h = harness({ policy: 'full-access' })
    const registry = new ToolGuardRegistry()
    registry.register(planGuard)
    registry.register(h.guards[0] as unknown as ToolGuard)
    const verdict = await registry.gate({
      toolName: gateInput.name,
      risk: gateInput.risk,
      cwd: WORK,
      args: gateInput.args,
      signal: signalOf(),
      sessionId: 's1',
      sessionPath: SESSION_PATH,
    })
    expect(verdict.action).toBe('deny')
    if (verdict.action === 'deny') expect(verdict.reason).toContain('计划模式不改工程文件')
    expect(h.service.pendingView()).toBeNull()
  })

  test('tool_call → ops_move：桥接后源路径命中说明书仍弹卡', async () => {
    const source = join(WORK, 'CLAUDE.md')
    writeFileSync(source, '# 规则\n', 'utf8')
    const callArgs = { path: source, to: join(WORK, 'renamed-by-bridge.md') }
    const bridge: ToolEntry = {
      name: 'tool_call',
      description: '桥',
      parameters: {},
      risk: 'exec',
      gateAs: () => ({ name: 'ops_move', risk: 'write', args: callArgs }),
      run: async () => '',
    }
    const gateInput = gateIdentity(bridge, { name: 'ops_move', arguments: callArgs }, WORK)
    const h = harness({ policy: 'full-access' })
    const registry = new ToolGuardRegistry()
    registry.register(h.guards[0] as unknown as ToolGuard)
    const pending = registry.gate({
      toolName: gateInput.name,
      risk: gateInput.risk,
      cwd: WORK,
      args: gateInput.args,
      signal: signalOf(),
      sessionId: 's1',
      sessionPath: SESSION_PATH,
    })
    const card = await untilCard(h)
    expect(card.risk).toBe('high')
    expect(String(card.reason)).toContain('说明书')
    h.service.answer('reject')
    expect(await pending).toEqual({ action: 'deny', reason: '用户拒绝了这次工具调用。' })
  })

  test('tool_call → ops_copy：AI 复核的 pending-call 参数保留源路径', async () => {
    const source = join(WORK, 'copy-source-review.txt')
    const dest = join(WORK, 'copy-dest-review.txt')
    writeFileSync(source, 'one\n', 'utf8')
    const callArgs = { path: source, to: dest }
    const bridge: ToolEntry = {
      name: 'tool_call',
      description: '桥',
      parameters: {},
      risk: 'exec',
      gateAs: () => ({ name: 'ops_copy', risk: 'write', args: callArgs }),
      run: async () => '',
    }
    const gateInput = gateIdentity(bridge, { name: 'ops_copy', arguments: callArgs }, WORK)
    const h = harness({ policy: 'full-access', reviewer: 'auto-review' })
    const registry = new ToolGuardRegistry()
    registry.register(h.guards[0] as unknown as ToolGuard)
    expect(
      await registry.gate({
        toolName: gateInput.name,
        risk: gateInput.risk,
        cwd: WORK,
        args: gateInput.args,
        signal: signalOf(),
        sessionId: 's1',
        sessionPath: SESSION_PATH,
      }),
    ).toEqual({ action: 'pass' })
    expect(h.service.pendingView()).toBeNull()
    const sent = h.llmRequests[0]!
    const messages = sent.messages as Array<{ content: string }>
    const pendingText = messages.at(-1)!.content
    const pending = JSON.parse(pendingText) as { kind: string; name: string; arguments: string }
    expect(pending).toMatchObject({ kind: 'tool-call', name: 'ops_copy' })
    expect(JSON.parse(pending.arguments)).toEqual(callArgs)
  })
})

describe('world-state permissions 段：只新增授权时发增量、其余整段替换', () => {
  type PermissionSection = {
    renderChange(
      next: { policy: string; reviewer: string; grants: string[] } | null,
      prev: unknown,
      scope?: unknown,
    ): string
  }
  const sectionOf = (): PermissionSection => {
    const h = harness({ worldState: true })
    const section = h.wsSections.find((item) => item['id'] === 'permissions')
    expect(section).toBeTruthy()
    return section as unknown as PermissionSection
  }
  const base = { policy: 'auto-edit', reviewer: 'user', grants: ['bash:npm install'] }

  test('策略/审阅者不变且只新增 grants：只发新增项，不重复整段权限说明', () => {
    const text = sectionOf().renderChange({ ...base, grants: [...base.grants, 'write:D:\\repo\\a.ts'] }, base)
    expect(text).toContain('## 权限（更新）')
    expect(text).toContain('之前的权限说明仍然有效')
    expect(text).toContain('write:D:\\repo\\a.ts')
    expect(text).not.toContain('bash:npm install')
    expect(text).not.toContain('审批策略')
  })

  test('策略变更、授权减少或撤销：回落到整段替换 / 撤销', () => {
    const section = sectionOf()
    const policyChanged = section.renderChange({ ...base, policy: 'readonly' }, base)
    expect(policyChanged).toContain('## 权限（替换）')
    expect(policyChanged).toContain('- 审批策略：readonly')
    const grantRemoved = section.renderChange({ ...base, grants: [] }, base)
    expect(grantRemoved).toContain('## 权限（替换）')
    expect(grantRemoved).toContain('（无）')
    expect(section.renderChange(null, base)).toContain('## 权限（撤销）')
  })
})

describe('P3 审批编排：request_permissions / granular / PermissionRequest 钩子', () => {
  test('request_permissions 工具注册且即使 full-access 也强制弹卡；批准后记 turn 授权、回合结束清掉', async () => {
    const h = harness({ policy: 'full-access' })
    expect(h.registeredTools.map((tool) => tool['name'])).toContain('request_permissions')
    const promise = h.service.decide(
      request({
        toolName: 'request_permissions',
        argsSummary: 'request_permissions',
        args: { scope: 'turn', reason: '需要联网', permissions: { network: { enabled: true } } },
      }),
      signalOf(),
    )
    const card = await untilCard(h)
    expect(String(card['reason'])).toContain('追加权限')
    expect(card['scopes']).toEqual(expect.arrayContaining(['once', 'session']))
    h.service.answer('allow-session')
    expect(await promise).toBe('allow-once')
    const service = h.service as unknown as {
      grantsFor: (sessionId: string) => { network?: { enabled?: boolean } }
    }
    expect(service.grantsFor('s1').network).toEqual({ enabled: true })
    h.handlers.get('dsc/turn-end')?.('completed' as never, { sessionId: 's1' } as never)
    expect(service.grantsFor('s1').network).toBeUndefined()
  })

  test('granular 关闭 requestPermissions → 自动拒且不弹卡', async () => {
    const h = harness({
      policy: 'full-access',
      passed: {
        granular: {
          sandboxApproval: true,
          rules: true,
          skillApproval: true,
          requestPermissions: false,
          mcpElicitations: true,
        },
      },
    })
    const decision = await h.service.decide(
      request({
        toolName: 'request_permissions',
        args: { scope: 'session', permissions: { network: { enabled: true } } },
      }),
      signalOf(),
    )
    expect(decision).toBe('reject')
    expect(h.service.pendingView()).toBeNull()
    expect(auditLines().some((line) => String(line['reason']).includes('request-permissions'))).toBe(true)
  })

  test('PermissionRequest 钩子：block 直接拒；ask 强制转人工卡', async () => {
    const denied = harness({
      policy: 'full-access',
      hooks: { runPermissionRequest: async () => ({ action: 'deny', message: '生命周期钩子说不行' }) },
    })
    expect(await denied.service.decide(request(), signalOf())).toBe('reject')
    expect(auditLines().some((line) => String(line['reason']).includes('生命周期钩子说不行'))).toBe(true)

    const asked = harness({
      policy: 'full-access',
      hooks: { runPermissionRequest: async () => ({ action: 'ask', message: '钩子要人确认' }) },
    })
    const { promise, card } = await ask(asked, request())
    expect(String(card['reason'])).toContain('钩子要人确认')
    asked.service.answer('reject')
    expect(await promise).toBe('reject')
  })
})

describe('P4/P5 安全接线：受管审批策略 + 自动审查', () => {
  test('受管 approvalReviewer=auto-review 不会全局开启 AI 复核（降级为 user）', async () => {
    const managedFile = join(HOME, 'managed-security.json')
    writeFileSync(managedFile, JSON.stringify({ config: { approvalReviewer: 'auto-review' } }), 'utf8')
    try {
      const h = harness({ policy: 'full-access', reviewer: null })
      expect(await h.service.decide(request(), signalOf())).toBe('allow-once')
      expect(h.llmRequests).toHaveLength(0)
    } finally {
      rmSync(managedFile, { force: true })
    }
  })

  test('受管 deniedApprovalPolicies 命中时自动拒', async () => {
    const managedFile = join(HOME, 'managed-security.json')
    writeFileSync(managedFile, JSON.stringify({ requirements: { deniedApprovalPolicies: ['never'] } }), 'utf8')
    try {
      const h = harness({ policy: 'full-access', reviewer: 'user' })
      expect(await h.service.decide(request(), signalOf())).toBe('reject')
      expect(auditLines().some((line) => String(line['reason']).includes('受管安全要求'))).toBe(true)
    } finally {
      rmSync(managedFile, { force: true })
      rmSync(join(HOME, 'managed-security.json'), { force: true })
    }
  })

  test('审查修复：request_permissions 带 reason 只弹一张卡，工具 run 复用缓存', async () => {
    const h = harness({ policy: 'full-access' })
    const args = { scope: 'turn', reason: '需要联网', permissions: { network: { enabled: true } } }
    const cardPromise = h.service.decide(
      request({ toolName: 'request_permissions', argsSummary: '', args }),
      signalOf(),
    )
    const card = await untilCard(h)
    expect(String(card['reason'])).toContain('需要联网')
    h.service.answer('allow-session')
    expect(await cardPromise).toBe('allow-once')
    const tool = h.registeredTools.find((entry) => entry['name'] === 'request_permissions') as
      | { run: (args: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<string> }
      | undefined
    expect(tool).toBeDefined()
    const text = await tool!.run(args, {
      cwd: WORK,
      sessionId: 's1',
      sessionPath: SESSION_PATH,
      signal: new AbortController().signal,
    })
    expect(text).toContain('已获得追加权限')
    expect(h.service.pendingView()).toBeNull()
  })

  test('审查修复：granular 关闭 rules 时 auto-review 不调 LLM 直接拒', async () => {
    const h = harness({
      policy: 'full-access',
      reviewer: 'auto-review',
      passed: {
        granular: {
          sandboxApproval: true,
          rules: false,
          skillApproval: true,
          requestPermissions: true,
          mcpElicitations: true,
        },
      },
    })
    expect(await h.service.decide(request(), signalOf())).toBe('reject')
    expect(h.llmRequests).toHaveLength(0)
  })

})
