/**
 * live-computer 审查修复的行为测试（Vitest 源码直跑，不经 lib）。
 *
 * 覆盖 F-17 / F-18 / F-42 / F-71 / F-72 / F-73 / F-74 / F-75 / F-76 / F-77 的
 * D-08 / D-09 / D-11 / D-12 / D-13 / D-14 / D-15 后端项。
 *
 * koffi 输入层用假绑定替换：宿主测试不向真实桌面发 SendInput，只记录 releaseHeld/execute。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, test, vi } from 'vitest'
import { WebSocketServer } from 'ws'

const koffiState = vi.hoisted(() => ({
  releaseHeld: 0,
  executed: [] as string[],
  actionDelay: 0,
}))

vi.mock('../koffi-input.js', () => ({
  tryLoadWinInput: () => ({
    ok: true,
    api: {
      releaseHeld: () => {
        koffiState.releaseHeld += 1
      },
      foreground: () => ({ process: 'Code.exe', title: 'demo - Visual Studio Code' }),
      beginPhysicalMonitor: () => {},
      endPhysicalMonitor: () => {},
      probePhysicalInput: () => false,
      inspect: () => ({
        foreground: { process: 'Code.exe', title: 'demo - Visual Studio Code' },
        screen: { x: 0, y: 0, width: 1920, height: 1080 },
        virtualScreen: { x: 0, y: 0, width: 1920, height: 1080 },
      }),
      execute: async (action: { type: string }) => {
        koffiState.executed.push(action.type)
      },
    },
  }),
}))

const HOME = mkdtempSync(join(tmpdir(), 'dsc-live-review-'))
const OLD_ENV = {
  DSC_HOME: process.env.DSC_HOME,
  DASHSCOPE_API_KEY: process.env.DASHSCOPE_API_KEY,
  LIVE_TEST_KEY: process.env.LIVE_TEST_KEY,
}
process.env.DSC_HOME = join(HOME, '.dsc')
process.env.LIVE_TEST_KEY = 'test-key-not-a-secret'
delete process.env.DASHSCOPE_API_KEY

const { AttachmentStore, setAttachmentStoreForTest } = await import('@pneuma/runtime/core/attachments.js')
const { CONFIG_KEY, resolveLiveConfig, resolvePlannerEndpoint } = await import('../config.js')
const { classifyAction, describeAction, MAX_SESSION_ACTIONS } = await import('../safety.js')
const { matchWakePhrase, normalizeWakeText, wakePhraseCandidates, isPermanentWakeError } = await import('../wake.js')
const { createLiveSection } = await import('../settings.js')
const { QwenRealtimeSession, MAX_IMAGE_BASE64, sanitizeImageBase64 } = await import('../qwen-realtime.js')
const { liveComputerPlugin } = await import('../index.js')

const store = new AttachmentStore({ root: join(HOME, 'attachments', 'v1') })
setAttachmentStoreForTest(store)

const screen = { x: 0, y: 0, width: 1920, height: 1080 }
const SCREEN = screen

function saveFrame(): string {
  const bytes = Buffer.alloc(32)
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
  const saved = store.save('live-frame.png', bytes)
  return `/api/attachments/${saved.sha}`
}

function writeConfigYaml(): void {
  mkdirSync(join(HOME, '.dsc'), { recursive: true })
  writeFileSync(
    join(HOME, '.dsc', 'config.yaml'),
    [
      'default:',
      '  provider: mock',
      '  model: deepseek-flash',
      'providers:',
      '  mock:',
      '    displayName: Mock',
      '    baseURL: http://127.0.0.1:1',
      '    apiKeyEnv: LIVE_TEST_KEY',
      '    models:',
      '      - id: deepseek-flash',
      '        modalities: [text, image]',
      '  deepseek:',
      '    displayName: DeepSeek',
      '    baseURL: http://127.0.0.1:1',
      '    apiKeyEnv: LIVE_TEST_KEY',
      '    models:',
      '      - id: deepseek-flash',
      '        modalities: [text, image]',
      '',
    ].join('\n'),
    'utf8',
  )
}
writeConfigYaml()

interface TestCtx {
  events: Array<{ name: string; payload: any }>
  notes: Array<{ id: string; text: string }>
  sections: any[]
  handlers: Map<string, Array<(payload?: unknown) => void>>
  provided: Record<string, any>
  ctx: any
  emitHandler: (name: string, payload?: unknown) => void
}

function fakeCtx(locals: Record<string, unknown> = {}): TestCtx {
  const events: TestCtx['events'] = []
  const notes: TestCtx['notes'] = []
  const sections: any[] = []
  const handlers = new Map<string, Array<(payload?: unknown) => void>>()
  const provided: Record<string, any> = {}
  const cleanups: Array<() => void> = []
  const ctx: any = {
    settings: {
      about: () => ({ version: '0', apiVersion: 0, home: HOME, skillsDir: '', pluginsDir: '' }),
      registerSection: (section: any) => {
        sections.push(section)
        return () => {}
      },
    },
    surfaces: { register: (_id: string, _read: unknown) => () => {} },
    session: {
      current: () => ({
        appendNote: (id: string, text: string) => notes.push({ id, text }),
      }),
    },
    on: (name: string, handler: (payload?: unknown) => void) => {
      if (!handlers.has(name)) handlers.set(name, [])
      handlers.get(name)!.push(handler)
      return () => {}
    },
    emit: (name: string, payload?: unknown) => {
      events.push({ name, payload })
      for (const handler of handlers.get(name) ?? []) handler(payload)
    },
    provide: (name: string, value: unknown) => {
      provided[name] = value
    },
    effect: (fn: () => unknown) => {
      const off = fn()
      if (typeof off === 'function') cleanups.push(off as () => void)
    },
    get: (name: string) => locals[name],
    logger: { info() {}, warn() {} },
  }
  const emitHandler = (name: string, payload?: unknown): void => {
    for (const handler of [...(handlers.get(name) ?? [])]) handler(payload)
  }
  return { events, notes, sections, handlers, provided, ctx, emitHandler }
}

function applyLive(locals: Record<string, unknown> = {}, config: Record<string, unknown> = {}) {
  const fake = fakeCtx(locals)
  liveComputerPlugin.apply(fake.ctx, {
    provider: 'mock',
    model: 'deepseek-flash',
    actionDelayMs: 0,
    ...config,
  })
  return { ...fake, live: fake.provided.liveComputer as any }
}

function auditLines(): string[] {
  const file = join(HOME, 'audit', 'live-computer.jsonl')
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').trim().split('\n').filter(Boolean)
}

function liveEvents(events: TestCtx['events'], type: string): any[] {
  return events.filter((item) => item.name === 'dsc/live-event' && item.payload?.type === type).map((item) => item.payload)
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<boolean> {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return predicate()
}

/** 本地假视觉端点响应体：给 tool_calls 里带指定 plan。 */
function plannerResponse(plan: Record<string, unknown>): Response {
  return new Response(
    JSON.stringify({
      choices: [
        {
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'call_1',
                type: 'function',
                function: { name: 'live_computer', arguments: JSON.stringify(plan) },
              },
            ],
          },
        },
      ],
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  )
}

afterEach(() => {
  vi.restoreAllMocks()
})

afterAll(() => {
  setAttachmentStoreForTest(null)
  if (OLD_ENV.DSC_HOME === undefined) delete process.env.DSC_HOME
  else process.env.DSC_HOME = OLD_ENV.DSC_HOME
  if (OLD_ENV.DASHSCOPE_API_KEY === undefined) delete process.env.DASHSCOPE_API_KEY
  else process.env.DASHSCOPE_API_KEY = OLD_ENV.DASHSCOPE_API_KEY
  if (OLD_ENV.LIVE_TEST_KEY === undefined) delete process.env.LIVE_TEST_KEY
  else process.env.LIVE_TEST_KEY = OLD_ENV.LIVE_TEST_KEY
  rmSync(HOME, { recursive: true, force: true })
})

describe('F-17 / F-71：默认确认策略与脱敏', () => {
  test('type / key / hotkey 默认逐批确认，点击放行；sensitive:false 不能绕过', () => {
    expect(classifyAction({ type: 'type', text: '普通文本' }, { confirmSensitive: true }).verdict).toBe('confirm')
    expect(classifyAction({ type: 'key', key: 'enter' }, { confirmSensitive: true }).verdict).toBe('confirm')
    expect(classifyAction({ type: 'hotkey', key: 'ctrl+c' }, { confirmSensitive: true }).verdict).toBe('confirm')
    expect(
      classifyAction({ type: 'type', text: '普通文本', sensitive: false }, { confirmSensitive: true }).verdict,
    ).toBe('confirm')
    expect(classifyAction({ type: 'click', x: 1, y: 2 }, { confirmSensitive: true }).verdict).toBe('allow')
    expect(classifyAction({ type: 'stop' }, { confirmSensitive: true }).verdict).toBe('allow')
    // 硬拦仍在
    expect(classifyAction({ type: 'key', key: 'win+d' }, { confirmSensitive: true }).verdict).toBe('block')
    expect(classifyAction({ type: 'key', key: 'sk-abcdefghijklmnop123456' }, { confirmSensitive: true }).verdict).toBe('block')
    expect(classifyAction({ type: 'type', text: 'rm -rf /' }, { confirmSensitive: true }).verdict).toBe('block')
  })

  test('describeAction 对 type 文本与 key 键名 redact；审计与会话 note 落盘也不含原文', async () => {
    const secret = 'sk-abcdefghijklmnop123456'
    expect(describeAction({ type: 'type', text: secret })).not.toContain(secret)
    expect(describeAction({ type: 'key', key: secret })).not.toContain(secret)
    expect(describeAction({ type: 'type', text: secret })).toContain('redacted')

    const { live, notes, events } = applyLive()
    live.registerProvider({
      id: 'fake',
      label: 'Fake',
      available: () => true,
      plan: async () => ({
        say: '试一下',
        annotations: [],
        actions: [
          { type: 'type', text: secret },
          { type: 'key', key: secret },
        ],
      }),
    })
    await live.start()
    const result = await live.step({ instruction: '测试', frameRef: saveFrame(), screen: SCREEN, observe: false })
    expect(result.executed).toHaveLength(0)
    expect(result.pendingConfirm).toBeNull()
    expect(result.blocked).not.toContain(secret)
    const auditText = auditLines().join('\n')
    expect(auditText).not.toContain(secret)
    expect(auditText).toContain('«redacted:secret»')
    expect(JSON.stringify(notes)).not.toContain(secret)
    expect(JSON.stringify(events)).not.toContain(secret)
    await live.stop()
  })

  test('输入类动作在 step 里挂起确认，点击类照常执行', async () => {
    const { live } = applyLive()
    live.registerProvider({
      id: 'fake',
      label: 'Fake',
      available: () => true,
      plan: async () => ({
        say: '输入',
        annotations: [],
        actions: [{ type: 'type', text: '你好' }],
      }),
    })
    await live.start()
    const pending = await live.step({ instruction: '输入', frameRef: saveFrame(), screen: SCREEN, observe: false })
    expect(pending.executed).toHaveLength(0)
    expect(pending.pendingConfirm?.actions[0]?.type).toBe('type')
    expect(live.status().pendingConfirm).toBe(true)
    await live.confirm({ token: pending.pendingConfirm.token, approve: false })
    await live.stop()

    const second = applyLive()
    second.live.registerProvider({
      id: 'fake',
      label: 'Fake',
      available: () => true,
      plan: async () => ({ say: '点一下', annotations: [], actions: [{ type: 'click', x: 100, y: 100 }] }),
    })
    await second.live.start()
    const click = await second.live.step({ instruction: '点', frameRef: saveFrame(), screen: SCREEN, observe: false })
    expect(click.pendingConfirm).toBeNull()
    expect(click.executed.map((a: any) => a.type)).toEqual(['click'])
    await second.live.stop()
  })
})

describe('F-18：动作总数上限与新鲜度', () => {
  test('达到会话动作上限后只拦非控制动作，自动进入 Planner Hold，stop 仍执行', async () => {
    const { live } = applyLive()
    let mode: 'many' | 'stop' = 'many'
    live.registerProvider({
      id: 'fake',
      label: 'Fake',
      available: () => true,
      plan: async () => ({
        say: '批量',
        annotations: [],
        actions:
          mode === 'many'
            ? Array.from({ length: 20 }, () => ({ type: 'click', x: 10, y: 10 }))
            : [{ type: 'click', x: 10, y: 10 }, { type: 'stop' }],
      }),
    })
    await live.start()
    const batches = MAX_SESSION_ACTIONS / 20
    for (let index = 0; index < batches; index += 1) {
      const result = await live.step({ instruction: `批 ${index}`, frameRef: saveFrame(), screen: SCREEN, observe: false })
      expect(result.executed.length).toBe(20)
    }
    expect(live.status().actionsExecuted).toBe(MAX_SESSION_ACTIONS)
    expect(live.status().active).toBe(true)

    mode = 'stop'
    const over = await live.step({ instruction: '超限', frameRef: saveFrame(), screen: SCREEN, observe: false })
    expect(over.blocked).toContain('上限')
    expect(over.executed.map((a: any) => a.type)).toEqual(['stop'])
    expect(live.status().active).toBe(false)
  })
})

describe('F-72：回退规划器使用会话上下文', () => {
  test('setContext 后 deepSeekPlan 的系统提示词包含上下文', async () => {
    const captured: any[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      captured.push(JSON.parse(String(init?.body ?? '{}')))
      return plannerResponse({ say: '看到画面', annotations: [], actions: [] })
    })
    const { live } = applyLive({}, { realtimeProvider: 'fallback' })
    await live.start()
    await live.setContext({ text: '我在写周报，专注 Chrome' })
    const result = await live.step({ instruction: '看看', frameRef: saveFrame(), screen: SCREEN, observe: true })
    expect(result.ok).toBe(true)
    expect(captured).toHaveLength(1)
    const system = captured[0].messages[0].content as string
    expect(system).toContain('## 会话上下文')
    expect(system).toContain('我在写周报，专注 Chrome')
    await live.stop()
  })
})

describe('F-73 / D-14：回退模式 Planner Hold 与确认收尾', () => {
  test('Hold 下控制动作放行、非控制动作被拦；显式确认过滤后 allowed 为空不挂空 pending', async () => {
    let plan: Record<string, unknown> = {}
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => plannerResponse(plan))
    const { live } = applyLive({}, { realtimeProvider: 'fallback' })
    await live.start()
    await live.setPlannerHold({ hold: true })

    plan = { say: '释放', annotations: [], actions: [{ type: 'release' }] }
    const released = await live.step({ instruction: '释放', frameRef: saveFrame(), screen: SCREEN, observe: false })
    expect(released.executed.map((a: any) => a.type)).toEqual(['release'])
    expect(released.blocked ?? '').not.toContain('Planner Hold')

    plan = { say: '点', annotations: [], actions: [{ type: 'click', x: 10, y: 10 }] }
    const blockedClick = await live.step({ instruction: '点', frameRef: saveFrame(), screen: SCREEN, observe: false })
    expect(blockedClick.executed).toHaveLength(0)
    expect(blockedClick.blocked).toContain('Planner Hold')

    plan = {
      say: '确认点击',
      confirm: { title: '点一下', detail: '' },
      annotations: [],
      actions: [{ type: 'click', x: 10, y: 10 }],
    }
    const emptyConfirm = await live.step({ instruction: '确认', frameRef: saveFrame(), screen: SCREEN, observe: false })
    expect(emptyConfirm.pendingConfirm).toBeNull()
    expect(live.status().pendingConfirm).toBe(false)
    expect(emptyConfirm.blocked).toContain('Planner Hold')

    await live.setPlannerHold({ hold: false })
    await live.stop()
  })

  test('回退模式确认执行 stop 后结束会话并广播 closed', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      plannerResponse({
        say: '结束会话',
        confirm: { title: '结束会话', detail: '' },
        annotations: [],
        actions: [{ type: 'stop' }],
      }),
    )
    const { live, events } = applyLive({}, { realtimeProvider: 'fallback' })
    await live.start()
    const pending = await live.step({ instruction: '结束', frameRef: saveFrame(), screen: SCREEN, observe: false })
    expect(pending.pendingConfirm?.actions[0]?.type).toBe('stop')
    const confirmed = await live.confirm({ token: pending.pendingConfirm.token, approve: true })
    expect(confirmed.executed.map((a: any) => a.type)).toContain('stop')
    expect(live.status().active).toBe(false)
    expect(liveEvents(events, 'closed').length).toBeGreaterThan(0)
  })
})

describe('F-74：停止会话取消进行中的回退规划', () => {
  test('规划挂起时 stop → 取消请求，结果不写审计 / note / pending', async () => {
    let started = false
    let aborted = false
    vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
      started = true
      const signal = init?.signal as AbortSignal | undefined
      return new Promise<Response>((_resolve, reject) => {
        const fail = (): void => {
          aborted = true
          reject(new Error('aborted'))
        }
        if (signal?.aborted === true) fail()
        else signal?.addEventListener('abort', fail, { once: true })
      })
    })
    const { live, events, notes } = applyLive({}, { realtimeProvider: 'fallback' })
    await live.start()
    const auditBefore = auditLines().length
    const notesBefore = notes.length
    const stepPromise = live.step({ instruction: '慢慢想', frameRef: saveFrame(), screen: SCREEN, observe: false })
    expect(await waitFor(() => started)).toBe(true)
    await live.stop()
    const result = await stepPromise
    expect(aborted).toBe(true)
    expect(result.ok).toBe(false)
    expect(result.message).toContain('取消')
    expect(result.pendingConfirm).toBeNull()
    expect(live.status().active).toBe(false)
    expect(live.status().pendingConfirm).toBe(false)
    expect(auditLines().length).toBe(auditBefore + 1) // 只多出 stop 的 session-stop
    expect(auditLines().at(-1)).toContain('user-stop')
    expect(notes.length).toBe(notesBefore + 1) // 只多出停止 note
    expect(liveEvents(events, 'pending-confirm')).toHaveLength(0)
  })
})

describe('F-76：宿主退出（dsc/exit）同步收尾', () => {
  test('即使没有会话也先抬键；有会话时写 stop 审计与 note', async () => {
    const empty = applyLive()
    koffiState.releaseHeld = 0
    empty.emitHandler('dsc/exit')
    expect(koffiState.releaseHeld).toBeGreaterThanOrEqual(1)

    const { live, emitHandler, notes } = applyLive()
    await live.start()
    koffiState.releaseHeld = 0
    emitHandler('dsc/exit')
    expect(koffiState.releaseHeld).toBeGreaterThanOrEqual(1)
    expect(live.status().active).toBe(false)
    expect(auditLines().some((line) => line.includes('"detail":"host-exit"'))).toBe(true)
    expect(notes.some((item) => item.text.includes('宿主退出'))).toBe(true)
  })
})

describe('F-42 / D-09：设置校验与 provider 回退', () => {
  test('旧端点名不存在时自动回退自动选择，不锁死在报错态', () => {
    const config = resolveLiveConfig({ provider: '已删除的端点' })
    const resolution = resolvePlannerEndpoint(config)
    expect(resolution.ok).toBe(true)
    if (resolution.ok) expect(resolution.endpoint.provider).toBe('deepseek')
  })

  test('设置分区保留的高级键可编辑可清空；唤醒词最小长度校验', () => {
    const patches: Array<Record<string, unknown>> = []
    const section = createLiveSection({
      getConfig: () => resolveLiveConfig({}),
      status: () => ({
        planner: 'fallback',
        provider: 'deepseek',
        model: 'deepseek-flash',
        configured: true,
        koffi: { available: true },
      }),
      stop: async () => {},
      saveConfig: (patch) => patches.push(patch),
    })
    const fields = section.fields() as Array<{ key?: string; advanced?: boolean }>
    const keys = fields.map((field) => field.key)
    for (const key of [
      'provider',
      'qwenWorkspaceId',
      'qwenWsTemplate',
      'realtimeVoice',
      'realtimeInstructions',
      'context',
      'micDevice',
      'frameFreshnessMs',
    ]) {
      const field = fields.find((item) => item.key === key)
      expect(field, `缺少高级字段 ${key}`).toBeTruthy()
      expect(field?.advanced).toBe(true)
      expect(keys).toContain(key)
      expect(key in (section.values() as Record<string, unknown>)).toBe(true)
    }
    const save = section.save as (key: string, value: unknown) => string | void
    for (const key of [
      'provider',
      'qwenWorkspaceId',
      'qwenWsTemplate',
      'realtimeVoice',
      'realtimeInstructions',
      'context',
      'micDevice',
    ]) {
      expect(save(key, ''), `${key} 应可清空`).toBeUndefined()
      expect(patches.at(-1)).toEqual({ [key]: '' })
    }
    expect(save('frameFreshnessMs', '')).toBeUndefined()
    expect(patches.at(-1)).toEqual({ frameFreshnessMs: null })
    expect(save('wakeWordPhrase', 'ok')).toContain('至少需要 3')
    expect(save('wakeWordPhrase', '好')).toContain('至少需要 3')
    expect(save('wakeWordPhrase', '小屏小屏')).toBeUndefined()
    expect(resolveLiveConfig({ wakeWordPhrase: 'ok' }).wakeWordPhrase).toBe('hey skydive')
  })

  test('配置保存后闭包缓存失效，状态立即读到新值', async () => {
    const { live, sections } = applyLive({}, { micDevice: '旧设备' })
    expect(live.status().preferences?.micDevice).toBe('旧设备')
    const section = sections[0] as { save: (key: string, value: unknown) => string | void }
    expect(section.save('micDevice', '新设备')).toBeUndefined()
    expect(live.status().preferences?.micDevice).toBe('新设备')
  })

  test('默认别名按词边界 / 句首匹配，避免 They skydive 误命中', () => {
    expect(matchWakePhrase('They skydive every weekend', 'hey skydive')).toBe(false)
    expect(matchWakePhrase('theyskydive', 'hey skydive')).toBe(false)
    expect(matchWakePhrase('Hey Skydive, open Chrome', 'hey skydive')).toBe(true)
    expect(matchWakePhrase('请说 hey skydive 打开', 'hey skydive')).toBe(true)
    expect(matchWakePhrase('小屏小屏', '小屏小屏')).toBe(true)
    expect(wakePhraseCandidates('ok')).toEqual([])
    expect(normalizeWakeText(' Hey,  Sky-Dive!! ')).toBe('heyskydive')
    expect(isPermanentWakeError('401 Unauthorized')).toBe(true)
    expect(isPermanentWakeError('连接实时模型超时（15 秒）')).toBe(false)
  })
})

describe('F-75：Qwen 音频背压计数', () => {
  test('socket 缓冲超阈值时丢弃并计数、暴露 droppedAudio 与 log 事件', () => {
    const listeners = new Map<string, Array<(...args: any[]) => void>>()
    const sent: any[] = []
    const socket = {
      readyState: 0,
      bufferedAmount: 0,
      send(data: string) {
        sent.push(JSON.parse(data))
      },
      close() {
        socket.readyState = 3
        for (const fn of listeners.get('close') ?? []) fn(1000, 'closed')
      },
      on(event: string, fn: (...args: any[]) => void) {
        if (!listeners.has(event)) listeners.set(event, [])
        listeners.get(event)!.push(fn)
        return socket
      },
      emit(event: string, ...args: any[]) {
        if (event === 'open') socket.readyState = 1
        for (const fn of listeners.get(event) ?? []) fn(...args)
      },
      message(payload: unknown) {
        socket.emit('message', Buffer.from(JSON.stringify(payload)))
      },
    }
    const events: any[] = []
    const session = new QwenRealtimeSession({
      config: resolveLiveConfig({}),
      apiKey: 'sk-test',
      instructions: 'x',
      onEvent: (event) => events.push(event),
      onToolCall: () => {},
      socketFactory: () => socket,
    })
    session.connect()
    socket.emit('open')
    socket.message({ type: 'session.updated' })
    sent.length = 0
    socket.bufferedAmount = 300 * 1024
    session.sendAudio('QUJD')
    expect(sent).toHaveLength(0)
    expect(session.audioDropped).toBe(1)
    expect(session.droppedAudio).toBe(1)
    expect(events.some((event) => event.type === 'log' && event.message.includes('丢弃'))).toBe(true)
    socket.bufferedAmount = 0
    session.sendAudio('QUJD')
    expect(sent).toHaveLength(1)
  })
})

describe('D-11：Qwen 连接边角', () => {
  test('同步构造失败走 finish 补 closed 并抛错；关闭后迟到 error 被忽略', () => {
    const events: any[] = []
    const failed = new QwenRealtimeSession({
      config: resolveLiveConfig({}),
      apiKey: 'sk-test',
      instructions: 'x',
      onEvent: (event) => events.push(event),
      onToolCall: () => {},
      socketFactory: () => {
        throw new Error('Invalid URL')
      },
    })
    expect(() => failed.connect()).toThrow(/Invalid URL/)
    expect(failed.state).toBe('closed')
    expect(events[0]?.type).toBe('error')
    expect(events.at(-1)?.type).toBe('closed')

    const listeners = new Map<string, Array<(...args: any[]) => void>>()
    const socket = {
      readyState: 0,
      send() {},
      close() {
        socket.readyState = 3
        for (const fn of listeners.get('close') ?? []) fn(1000, 'closed')
      },
      on(event: string, fn: (...args: any[]) => void) {
        if (!listeners.has(event)) listeners.set(event, [])
        listeners.get(event)!.push(fn)
        return socket
      },
      emit(event: string, ...args: any[]) {
        for (const fn of listeners.get(event) ?? []) fn(...args)
      },
    }
    const late: any[] = []
    const session = new QwenRealtimeSession({
      config: resolveLiveConfig({}),
      apiKey: 'sk-test',
      instructions: 'x',
      onEvent: (event) => late.push(event),
      onToolCall: () => {},
      socketFactory: () => socket,
    })
    session.connect()
    session.close('用户停止')
    const before = late.length
    socket.emit('error', new Error('late'))
    expect(late.length).toBe(before)
  })
})

describe('F-18 / D-12 / D-11 / F-76：实时链路新鲜度、回滚与退出', () => {
  test('实时帧新鲜度：缺 ingress / 未来时间戳 / 过期帧都拒绝，已记录的新鲜帧放行；realtimeStart 同步失败回滚', async () => {
    const messages: any[] = []
    let serverSocket: { send: (data: string) => void } | null = null
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    await new Promise<void>((resolve) => wss.on('listening', () => resolve()))
    const port = (wss.address() as { port: number }).port
    wss.on('connection', (socket) => {
      serverSocket = socket
      socket.on('message', (data) => {
        const message = JSON.parse(String(data))
        messages.push(message)
        if (message.type === 'session.update') socket.send(JSON.stringify({ type: 'session.updated' }))
      })
    })
    process.env.DASHSCOPE_API_KEY = 'sk-test-not-secret'

    // 1) 无效地址：realtimeStart 回滚 realtimeSession 并抛错，不留 active 空会话
    const bad = applyLive({}, {
      realtimeProvider: 'qwen',
      qwenWsTemplate: 'not-a-valid-url',
      idleTimeoutSeconds: 0,
    })
    await bad.live.start()
    await expect(bad.live.realtimeStart({ provider: 'qwen' })).rejects.toThrow()
    expect(bad.live.status().realtime?.active).toBe(false)
    await bad.live.stop()

    const { live, events, emitHandler } = applyLive({}, {
      realtimeProvider: 'qwen',
      qwenWsTemplate: `ws://127.0.0.1:${port}/api-ws/v1/realtime?model={model}`,
      idleTimeoutSeconds: 0,
      frameFreshnessMs: 1000,
    })
    await live.start()
    await live.realtimeStart({ provider: 'qwen' })
    expect(await waitFor(() => liveEvents(events, 'ready').length > 0)).toBe(true)

    const sendTool = async (plan: Record<string, unknown>): Promise<any> => {
      const before = messages.filter(
        (msg) => msg.type === 'conversation.item.create' && msg.item?.type === 'function_call_output',
      ).length
      serverSocket!.send(
        JSON.stringify({
          type: 'response.output_item.done',
          item: {
            id: `item_${Date.now()}`,
            type: 'function_call',
            call_id: `call_${Date.now()}`,
            name: 'live_computer',
            arguments: JSON.stringify(plan),
          },
        }),
      )
      expect(
        await waitFor(
          () =>
            messages.filter(
              (msg) => msg.type === 'conversation.item.create' && msg.item?.type === 'function_call_output',
            ).length >
            before,
        ),
      ).toBe(true)
      const output = messages
        .filter((msg) => msg.type === 'conversation.item.create' && msg.item?.type === 'function_call_output')
        .at(-1)
      return JSON.parse(output.item.output)
    }

    const staleAt = Date.now() - 5000
    await live.realtimeImage({
      image: 'QUJD',
      screen: SCREEN,
      frame: { epoch: 1, revision: 1, capturedAt: staleAt },
    })

    // 缺 ingress 默认拒绝
    const missing = await sendTool({ say: '点', annotations: [], actions: [{ type: 'click', x: 10, y: 10 }] })
    expect(missing.blocked.join('；')).toContain('缺少 ingress')
    expect(missing.executed).toHaveLength(0)

    // D-12：未来时间戳不能绕过
    const future = await sendTool({
      say: '点',
      ingress: '9999999999999',
      annotations: [],
      actions: [{ type: 'click', x: 10, y: 10 }],
    })
    expect(future.blocked.join('；')).toMatch(/超出允许范围|没有对应的已记录帧/)
    expect(future.executed).toHaveLength(0)

    // 已记录但过期的帧时间戳仍被新鲜度拒绝
    const stale = await sendTool({
      say: '点',
      ingress: String(staleAt),
      annotations: [],
      actions: [{ type: 'click', x: 10, y: 10 }],
    })
    expect(stale.blocked.join('；')).toContain('画面帧已过期')
    expect(stale.executed).toHaveLength(0)

    // 新帧 + 已记录 token → 放行
    const freshAt = Date.now()
    await live.realtimeImage({
      image: 'QUJD',
      screen: SCREEN,
      frame: { epoch: 1, revision: 2, capturedAt: freshAt },
    })
    const fresh = await sendTool({
      say: '点',
      ingress: '1:2',
      annotations: [],
      actions: [{ type: 'click', x: 10, y: 10 }],
    })
    expect(fresh.ok).toBe(true)
    expect(fresh.executed.join(';')).toContain('click')

    // F-76：dsc/exit 关闭实时连接并写 stop 审计
    koffiState.releaseHeld = 0
    const auditBeforeExit = auditLines().length
    emitHandler('dsc/exit')
    expect(live.status().active).toBe(false)
    expect(live.status().realtime?.active).toBe(false)
    expect(koffiState.releaseHeld).toBeGreaterThanOrEqual(1)
    expect(auditLines().length).toBe(auditBeforeExit + 1)
    expect(auditLines().at(-1)).toContain('"detail":"host-exit"')
    expect(await waitFor(() => wss.clients.size === 0)).toBe(true)
    await new Promise<void>((resolve) => wss.close(() => resolve()))
  })
})

describe('D-08：唤醒明显错误标记 permanent 且不刷审计', () => {
  test('缺少凭据时暴露 permanent，状态与错误可读；连接未就绪不写 wake-listening 审计', async () => {
    const oldConfig = resolveLiveConfig({ wakeWordEnabled: true, wakeWordAsr: 'qwen', realtimeProvider: 'qwen' })
    expect(oldConfig.wakeWordEnabled).toBe(true)
    const { live, events } = applyLive({}, { wakeWordEnabled: true, wakeWordAsr: 'qwen', realtimeProvider: 'qwen' })
    const beforeAudit = auditLines().filter((line) => line.includes('wake-listening')).length
    delete process.env.DASHSCOPE_API_KEY
    await expect(live.wakeStart()).rejects.toThrow(/凭据/)
    const status = live.status()
    expect(status.wake?.state).toBe('error')
    expect(status.wake?.permanent).toBe(true)
    expect(auditLines().filter((line) => line.includes('wake-listening')).length).toBe(beforeAudit)
    await live.wakeStop()
    expect(liveEvents(events, 'wake-detected')).toHaveLength(0)
  })

  test('Qwen 唤醒监听 401 暴露 permanent 且不写 wake-listening 审计；连接就绪才写', async () => {
    process.env.DASHSCOPE_API_KEY = 'sk-test-not-secret'
    let mode: 'error' | 'ready' = 'error'
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    await new Promise<void>((resolve) => wss.on('listening', () => resolve()))
    const port = (wss.address() as { port: number }).port
    wss.on('connection', (socket) => {
      socket.on('message', (data) => {
        let message: any = null
        try {
          message = JSON.parse(String(data))
        } catch {
          return
        }
        if (message?.type !== 'session.update') return
        if (mode === 'error') socket.send(JSON.stringify({ type: 'error', error: { message: '401 Unauthorized' } }))
        else socket.send(JSON.stringify({ type: 'session.updated' }))
      })
    })
    try {
      const { live, events } = applyLive({}, {
        wakeWordEnabled: true,
        wakeWordAsr: 'qwen',
        realtimeProvider: 'qwen',
        qwenWsTemplate: `ws://127.0.0.1:${port}/api-ws/v1/realtime?model={model}`,
      })
      const countAudit = (): number => auditLines().filter((line) => line.includes('wake-listening')).length
      const before = countAudit()
      await live.wakeStart()
      expect(
        await waitFor(() => liveEvents(events, 'wake-state').some((event) => event.error === '401 Unauthorized')),
      ).toBe(true)
      expect(live.status().wake?.permanent).toBe(true)
      expect(
        liveEvents(events, 'wake-state').some((event) => event.error === '401 Unauthorized' && event.permanent === true),
      ).toBe(true)
      expect(countAudit()).toBe(before)
      await live.wakeStop()

      mode = 'ready'
      await live.wakeStart()
      expect(
        await waitFor(() =>
          liveEvents(events, 'wake-state').some((event) => event.active === true),
        ),
      ).toBe(true)
      expect(live.status().wake?.state).toBe('ready')
      expect(countAudit()).toBe(before + 1)
      await live.wakeStop()
    } finally {
      for (const client of wss.clients) client.terminate()
      await new Promise<void>((resolve) => wss.close(() => resolve()))
    }
  })
})

describe('F-70 图片规格一致性', () => {
  test('190KB JPEG 编码后 base64 略大于 250KB 字节数但低于 250KiB 上限', () => {
    const encoded = 'A'.repeat(4 * Math.ceil(190_000 / 3))
    expect(encoded.length).toBe(253_336)
    expect(MAX_IMAGE_BASE64).toBeGreaterThan(encoded.length)
    expect(sanitizeImageBase64(encoded).length).toBe(253_336)
    expect(encoded.length + 1024).toBeLessThan(400 * 1024)
  })
})
