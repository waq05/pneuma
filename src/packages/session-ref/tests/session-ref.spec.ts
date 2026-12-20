/**
 * session-ref 包级测试：包形态、纯函数、session_read 工具、请求投影与装配注册。
 *
 * 环境隔离：`DSC_HOME` 在动态 import 之前指进临时目录——路径策略在模块求值时算定；
 * 真实会话文件也铺在临时 DSC_HOME 里。
 *
 * @module @pneuma/session-ref/tests
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ToolEntry } from '@pneuma/runtime/core/tools.js'
import { afterAll, beforeAll, expect, test } from 'vitest'

const home = mkdtempSync(join(tmpdir(), 'dsc-session-ref-'))
const workspace = mkdtempSync(join(tmpdir(), 'dsc-session-ref-cwd-'))

type Mod = typeof import('../index.js')
let mod: Mod
let SessionClass: typeof import('@pneuma/runtime/core/session.js').Session
const openSessions: Array<{ close(): void }> = []

beforeAll(async () => {
  process.env.DSC_HOME = home
  SessionClass = (await import('@pneuma/runtime/core/session.js')).Session
  mod = await import('../index.js')
})

afterAll(() => {
  for (const session of openSessions) {
    try {
      session.close()
    } catch {
      // 已关闭
    }
  }
  delete process.env.DSC_HOME
  try {
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  } catch {
    // Windows 上偶发 EPERM：临时目录交给系统清
  }
})

/** 等文件真的落盘并且可被列表扫到。 */
async function waitForFile(path: string): Promise<void> {
  const deadline = Date.now() + 4_000
  while (Date.now() < deadline) {
    try {
      if (existsSync(path) && readFileSync(path, 'utf8').includes('第一句目标')) return
    } catch {
      // 还没写完
    }
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
  throw new Error(`会话文件没写出来：${path}`)
}

test('包形态与 README 两段齐', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    name: string
    type: string
    exports: Record<string, unknown>
    pneuma: { bundle?: { patch?: string }; toggleable?: boolean }
  }
  expect(pkg.name).toBe('@pneuma/session-ref')
  expect(pkg.type).toBe('module')
  expect(pkg.exports['.']).toBeTruthy()
  expect(pkg.pneuma.bundle?.patch).toBe('./cordis.patch.yml')
  expect(pkg.pneuma.toggleable).toBe(true)
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8')
  expect(readme).toContain('## Model Experience')
  expect(readme).toContain('## Known Limitations')
  const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  expect(patch).toContain('id: session-ref')
  expect(patch).toContain("name: '@pneuma/session-ref'")
  expect(mod.sessionRefPlugin.name).toBe('session-ref')
  expect(typeof mod.sessionRefPlugin.apply).toBe('function')
})

test('readRecentMessages 从最新往前收，尊重条数与字符预算', () => {
  const messages = [
    { role: 'user', content: '第一条' },
    { role: 'assistant', content: '第二条'.repeat(20) },
    { role: 'user', content: '第三条' },
    { role: 'assistant', content: '第四条' },
  ] as unknown as import('@pneuma/runtime/core/llm.js').ChatMessage[]
  const limited = mod.readRecentMessages(messages, 2, 10_000)
  expect(limited.kept).toBe(2)
  expect(limited.total).toBe(4)
  expect(limited.truncated).toBe(true)
  expect(limited.text).toContain('第三条')
  expect(limited.text).toContain('第四条')
  expect(limited.text).not.toContain('第一条')
  const budgeted = mod.readRecentMessages(messages, 10, 20)
  expect(budgeted.kept).toBeLessThan(4)
  expect(budgeted.text).toContain('第四条')
})

test('session_read：按 uuid 读出临时会话、带围栏与元信息；坏 uuid / 不存在都明确报错', async () => {
  const session = SessionClass.create(workspace)
  openSessions.push(session)
  session.appendUser('第一句目标：排查登录')
  session.appendAssistant('第一句回答：先看日志', '', [])
  await waitForFile(session.filePath)
  const id = session.meta.id
  const result = mod.readSessionById(id)
  expect(result.ok).toBe(true)
  if (result.ok) {
    expect(result.text).toContain(`会话 ${id}`)
    expect(result.text).toContain('外部来源')
    expect(result.text).toContain('第一句目标：排查登录')
    expect(result.text).toContain('第一句回答：先看日志')
    expect(result.text).toContain('<external_content source="session_read">')
  }
  const bad = mod.readSessionById('not-a-uuid')
  expect(bad.ok).toBe(false)
  if (!bad.ok) expect(bad.error).toContain('uuid')
  const missing = mod.readSessionById('11111111-2222-3333-4444-555555555555')
  expect(missing.ok).toBe(false)
  if (!missing.ok) expect(missing.error).toContain('没有找到会话')
})

test('session_read 工具：read 风险、必填 sessionId、参数校验', async () => {
  expect(mod.sessionReadTool.name).toBe('session_read')
  expect(mod.sessionReadTool.risk).toBe('read')
  expect(mod.sessionReadTool.parameters.required).toEqual(['sessionId'])
  await expect(mod.sessionReadTool.run({ sessionId: 'bad' }, {} as never)).rejects.toThrow('uuid')
})

test('引用投影：最后一条用户消息有 #uuid 才追提醒；没有引用原样返回同一个数组', () => {
  const id = '0f8fad5b-d9cb-469f-a165-70867728950e'
  const messages = [{ role: 'system', content: 'sys' }] as unknown as import('@pneuma/runtime/core/llm.js').ChatMessage[]
  const sessionWithRef = {
    messages: [
      { role: 'user', content: '旧的 #aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' },
      { role: 'assistant', content: '好' },
      { role: 'user', content: `继续看 [#旧会话](#${id})` },
    ],
  } as unknown as import('@pneuma/runtime/core/session.js').Session
  const out = mod.sessionReferenceProjection(messages, sessionWithRef)
  expect(out).toHaveLength(2)
  expect(out[0]).toBe(messages[0])
  expect(out[1]?.role).toBe('user')
  expect(String(out[1]?.content)).toContain(id)
  expect(String(out[1]?.content)).toContain('session_read')
  expect(String(out[1]?.content)).not.toContain('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa')

  const plainSession = {
    messages: [{ role: 'user', content: '没有引用的普通消息' }],
  } as unknown as import('@pneuma/runtime/core/session.js').Session
  const same = mod.sessionReferenceProjection(messages, plainSession)
  expect(same).toBe(messages)
})

test('apply 注册 session_read 工具与 order 840 的 session-references 投影', () => {
  const tools: ToolEntry[] = []
  let projection: { id: string; order?: number; fn: (messages: unknown[], session?: unknown) => unknown[] } | undefined
  const fakeCtx = {
    tools: {
      register(entry: ToolEntry) {
        tools.push(entry)
        return () => undefined
      },
    },
    prompt: {
      registerProjection(id: string, fn: (messages: unknown[], session?: unknown) => unknown[], options?: { order?: number }) {
        projection = { id, order: options?.order, fn }
        return () => undefined
      },
    },
    effect(fn: () => unknown) {
      fn()
      return () => undefined
    },
  }
  mod.sessionRefPlugin.apply?.(fakeCtx as never, undefined)
  expect(tools.map((tool) => tool.name)).toEqual(['session_read'])
  expect(projection?.id).toBe('session-references')
  expect(projection?.order).toBe(840)
  const id = '0f8fad5b-d9cb-469f-a165-70867728950e'
  const result = projection?.fn(
    [{ role: 'system', content: 'sys' }],
    { messages: [{ role: 'user', content: `[#旧](#${id})` }] },
  )
  expect(result).toHaveLength(2)
  expect(String((result?.[1] as { content?: unknown })?.content)).toContain(id)
})
