/**
 * compact 服务暴露的 ContextMeter 读数与门控：服务端用量锚点、空闲/压力判定与失效回落。
 *
 * @module @pneuma/compact/tests/context-meter
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ChatMessage } from '@pneuma/runtime/core/llm.js'
import type { CompactService, SettingsSectionSpec } from '@pneuma/runtime/services/types.js'
import { afterAll, expect, test } from 'vitest'

const home = mkdtempSync(join(tmpdir(), 'dsc-compact-meter-'))
const previousHome = process.env.DSC_HOME
process.env.DSC_HOME = home

const { compactPlugin } = await import('../index.js')

afterAll(() => {
  if (previousHome === undefined) delete process.env.DSC_HOME
  else process.env.DSC_HOME = previousHome
  rmSync(home, { recursive: true, force: true })
})

function mount(): {
  service: CompactService
  handlers: Map<string, Array<(...args: unknown[]) => void>>
  session: { meta: { id: string; cwd: string }; filePath: string; messages: ChatMessage[] }
} {
  const handlers = new Map<string, Array<(...args: unknown[]) => void>>()
  const session = {
    meta: { id: 'meter-session', cwd: home },
    filePath: join(home, 'session.jsonl'),
    messages: [] as ChatMessage[],
  }
  let service: CompactService | undefined
  const ctx = {
    session: { current: () => session },
    get: () => undefined,
    provide: (_name: string, value: CompactService) => {
      service = value
    },
    llm: {
      stream: async () => {
        throw new Error('本用例不调模型')
      },
      contextWindowOf: () => 128_000,
      routeForSession: () => ({ api: 'openai', baseUrl: '', apiKey: '', model: 'probe', maxTokens: 8_192 }),
      inputModalities: [] as string[],
      providerOf: () => 'probe-provider',
    },
    prompt: { systemPrompt: () => '' },
    tools: { visible: () => [] },
    commands: { register: () => () => {} },
    settings: { registerSection: (_spec: SettingsSectionSpec) => () => {} },
    on: (event: string, handler: (...args: unknown[]) => void) => {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
      return () => {}
    },
    emit: () => {},
    effect: (execute: () => unknown) => {
      const off = execute()
      return typeof off === 'function' ? off : () => {}
    },
  }
  compactPlugin.apply(ctx as never, {} as never)
  if (service === undefined) throw new Error('compact 服务没有注册')
  return { service, handlers, session }
}

test('dsc/usage 记锚点：contextUsage 用 input+output+新增消息，含固定开销', () => {
  const { service, handlers, session } = mount()
  session.messages = [
    { role: 'user', content: '第一问' },
    { role: 'assistant', content: '答' },
  ]
  for (const handler of handlers.get('dsc/usage') ?? []) {
    handler({
      sessionId: 'meter-session',
      sessionPath: session.filePath,
      inputTokens: 1_000,
      outputTokens: 200,
      messageCount: 2,
      sentEstimatedTokens: 10,
      at: Date.now(),
    })
  }
  const usage = service.contextUsage(session as never)
  expect(usage.source).toBe('provider')
  expect(usage.tokens).toBe(1_200)
  expect(usage.windowTokens).toBe(128_000)
  expect(usage.ratio).toBeCloseTo(1_200 / 128_000)

  // 新增一条工具结果：锚点 + 新增消息估算。
  session.messages.push({ role: 'tool', tool_call_id: 't', content: 'x'.repeat(300) })
  expect(service.contextUsage(session as never).tokens).toBeGreaterThan(1_200)

  // 压缩失效锚点后回落本地估算 + 上次反推的固定开销（990）。
  service.invalidateContext('meter-session')
  const local = service.contextUsage(session as never)
  expect(local.source).toBe('estimate')
  expect(local.tokens).toBeGreaterThan(990)
})

test('contextGate：低占用且刚活动 = fresh；压力线以上 = pressure；久未活动 = idle', () => {
  const { service, handlers, session } = mount()
  session.messages = [{ role: 'user', content: '问' }]
  const feed = (inputTokens: number, at: number): void => {
    for (const handler of handlers.get('dsc/usage') ?? []) {
      handler({
        sessionId: 'meter-session',
        sessionPath: session.filePath,
        inputTokens,
        outputTokens: 1,
        messageCount: 1,
        sentEstimatedTokens: 1,
        at,
      })
    }
  }
  const now = Date.now()
  feed(2_000, now)
  const fresh = service.contextGate(session as never)
  expect(fresh.reason).toBe('fresh')
  expect(fresh.allowPrefixEdits).toBe(false)
  expect(fresh.pressureAdvanceChars).toBe(32_768)

  feed(70_000, now)
  const pressure = service.contextGate(session as never)
  expect(pressure.reason).toBe('pressure')
  expect(pressure.pressure).toBe(true)
  expect(pressure.allowPrefixEdits).toBe(true)

  feed(2_000, now - 2 * 60 * 60_000)
  const idle = service.contextGate(session as never)
  expect(idle.reason).toBe('idle')
  expect(idle.idle).toBe(true)
  expect(idle.allowPrefixEdits).toBe(true)
})
