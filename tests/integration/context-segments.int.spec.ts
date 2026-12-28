/**
 * 沙箱档位与当前模式落在 **world-state 状态段**里（写进会话历史的 user 状态批次），
 * 不进系统提示词（迁自 `scripts/context-segments-test.mjs` 的第 [5] 节）。
 *
 * 为什么这条重要：沙箱档位与当前模式以前在系统提示词里，切一次权限 / 模式，前缀缓存整段
 * 失效（实测一次切换：命中 4K、未命中 59K）。挪出系统提示之后前缀复用，信息一个字不少。
 * 所以这里同时钉两件事：**系统提示词逐字节不变**，而**状态段里确实换成了新模式**。
 *
 * ## 原探针的另一半不在这里
 *
 * 第 [1] 节（`estimateRequestSegments` 的 schema 段与 tools 段分开算）已由
 * `src/core/token-estimate.spec.ts` 覆盖；第 [2]-[4] 节（超长工具结果修剪）是纯函数，
 * 迁到 `src/packages/prompt/tool-result-prune.spec.ts`。
 *
 * @module dsc/tests/integration/context-segments.int.spec
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import type { ChatMessage } from '@pneuma/runtime/core/llm.js'
import { bootKernel, fakeLLM, type BootedKernel, type FakeLLM } from '../harness.js'

/** 内核里本文件用到的服务面：只声明用到的。 */
interface SessionView {
  meta: { id: string; cwd: string }
  messages: ChatMessage[]
  appendUser(text: string): void
}

interface Services {
  prompt: {
    systemPrompt(cwd: string, scope?: { sessionId?: string; cwd?: string }): string
    rewrite(messages: ChatMessage[], session: SessionView): ChatMessage[]
  }
  mode: { setMode(next: string): void }
  session: { current(): SessionView }
  get?(name: string): unknown
}

let kernel: BootedKernel
let fake: FakeLLM
let services: Services
/** 工作目录：系统提示词会读它（AGENTS.md 之类），必须是个真目录。 */
let cwd: string
/** 同一个 scope 两次调用用同一份，免得把「scope 不同」误读成「提示词变了」。 */
let scope: { sessionId: string; cwd: string }

beforeAll(async () => {
  fake = await fakeLLM({ turns: ['收到'] })
  // 这只内核要**开**沙箱插件：`【沙箱】档位` 那一段是它注册的投影（`packages/sandbox/index.ts`），
  // 而 harness 默认把它关掉（D16：Windows 上它启动时会 spawn PowerShell 体检）。这条用例测的
  // 正是那一段落在哪，所以按 D16 给出的口子预置清单——`prepareIsolatedHome` 只在文件不存在时写。
  const dscHome = process.env.DSC_HOME ?? join(process.env.HOME ?? process.cwd(), '.dsc')
  mkdirSync(dscHome, { recursive: true })
  writeFileSync(
    join(dscHome, 'plugins.json'),
    `${JSON.stringify({ version: 1, entries: [{ file: 'memory', config: { enabled: false } }, { file: 'sandbox' }] }, null, 2)}\n`,
    'utf8',
  )
  kernel = await bootKernel({ providerBaseUrl: fake.baseUrl })
  services = kernel.ctx as unknown as Services
  cwd = join(process.env.HOME ?? process.cwd(), 'ws-segments')
  mkdirSync(cwd, { recursive: true })
  scope = { sessionId: services.session.current().meta.id, cwd }
})

afterAll(async () => {
  await kernel?.dispose()
  await fake?.close()
})

/** 把一份请求里的所有正文拼起来（只看文本，图片段没有可估的内容）。 */
function textsOf(messages: ChatMessage[]): string {
  return messages.map((message) => (typeof message.content === 'string' ? message.content : '')).join('\n')
}

/** world-state 服务（状态段由它按会话同步进历史）。 */
function worldState(): { sync(session: SessionView): void } {
  const get = services.get
  const ws = typeof get === 'function' ? (get.call(services, 'worldState') as { sync?: (session: SessionView) => void } | undefined) : undefined
  if (typeof ws?.sync !== 'function') throw new Error('world-state 服务不在装配里')
  return ws as { sync(session: SessionView): void }
}

describe('① 系统提示词里没有沙箱与模式段', () => {
  test('没有【沙箱】段，也没有「当前模式：」', () => {
    const system = services.prompt.systemPrompt(cwd, scope)
    expect(system).not.toContain('【沙箱】')
    expect(system).not.toContain('当前模式：')
  })
})

describe('② 这两样都落在 world-state 状态段里（写进会话历史、随请求发给模型）', () => {
  test('首轮 sync 后的状态段带着沙箱档位与当前模式，模型可见', () => {
    const session = services.session.current()
    session.appendUser('你好')
    worldState().sync(session)
    const rewritten = services.prompt.rewrite(session.messages, session)
    const content = textsOf(rewritten)
    expect(content).toContain('## 沙箱')
    expect(content).toContain('【沙箱】档位')
    expect(content).toContain('当前模式：')
    expect(rewritten.length).toBeGreaterThan(0)
    expect(rewritten[rewritten.length - 1]!.role).toBe('user')
  })
})

describe('③ 切模式：系统提示词逐字节不变，状态段换成新模式', () => {
  test('前缀缓存的前提成立：切模式前后 systemPrompt 完全一致', () => {
    const before = services.prompt.systemPrompt(cwd, scope)
    services.mode.setMode('plan')
    const after = services.prompt.systemPrompt(cwd, scope)
    expect(after).toBe(before)
  })

  test('信息一个字不少：下一次 sync 的状态段里换成了计划模式', () => {
    const session = services.session.current()
    worldState().sync(session)
    const content = textsOf(services.prompt.rewrite(session.messages, session))
    expect(content).toContain('当前模式：计划')
  })
})
