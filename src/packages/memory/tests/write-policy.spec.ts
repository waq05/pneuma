/**
 * M2 主回合写记忆降频 + 待沉淀队列的包级测试。
 *
 * 两组东西分开测：
 *   1. **策略闸**（真 `apply()` 出来 memory 工具，`DSC_HOME` 指向临时目录）：
 *      fact 入队、feedback / remove / explicit 直写、混合批次两堆分别处理、入队不触发
 *      三次失败熔断、`feedbackOnly: false` 时行为不变；
 *   2. **队列文件**（直接 import `memory-pending.ts`）：上限 200 淘汰最老、同正文去重、
 *      30 天过期、新的在前。
 *
 * 队列与记忆文件都落 `mkdtempSync` 的临时 `DSC_HOME`；每个用例一个独立 workspace，
 * 断言只认本用例写进去的独有文本。
 *
 * @module @pneuma/memory/tests/write-policy
 */
import type { Context } from '@deepseek-ai/cordis'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import type { PendingItem } from '@pneuma/runtime/contract.js'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest'

const HOME = mkdtempSync(join(tmpdir(), 'dsc-memory-policy-'))
process.env.DSC_HOME = HOME

type Plugin = typeof import('../index.js')['memoryPlugin']
type PendingModule = typeof import('../memory-pending.js')

interface CapturedTool {
  name: string
  run: (args: Record<string, unknown>, scope: Record<string, unknown>) => Promise<string>
}

interface CapturedSection {
  id: string
  fields: () => Array<{ key?: string }>
  values: () => Record<string, unknown>
  save: (key: string, value: unknown) => string | void
}

/** 做梦服务里本文件用到的两个口（真实现由 `provide` 交进来）。 */
interface DreamServiceLike {
  cells: () => Array<{ target: string; entries: string[] }>
  write: (ops: Array<Record<string, unknown>>) => { ok: boolean }
  beginDream: (input: { sessionId: string; cwd: string }) => {
    cells: unknown[]
    pending?: Array<{ id: string; target: string; type: string; content: string }>
  }
  endDream: () => void
}

interface Harness {
  tools: CapturedTool[]
  sections: CapturedSection[]
  service: DreamServiceLike
  session: { meta: { id: string; cwd: string }; messages: Array<{ role: string; content: string }> }
  cleanup: () => void
}

let plugin: Plugin
let pending: PendingModule
const cleanups: Array<() => void> = []
const dirs: string[] = [HOME]

beforeAll(async () => {
  plugin = (await import('../index.js')).memoryPlugin
  pending = await import('../memory-pending.js')
})

beforeEach(() => {
  // 默认配置：feedbackOnly 开着（不写 config 等于用 DEFAULT_MEMORY_CONFIG）。
  writeConfig({})
})

afterAll(() => {
  for (const cleanup of cleanups.splice(0)) {
    try {
      cleanup()
    } catch {
      // 已经收过了
    }
  }
  delete process.env.DSC_HOME
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 2, retryDelay: 20 })
    } catch {
      // Windows 句柄：临时目录留给系统清
    }
  }
})

function writeConfig(config: Record<string, unknown>): void {
  mkdirSync(HOME, { recursive: true })
  writeFileSync(
    join(HOME, 'plugins.json'),
    `${JSON.stringify({ version: 1, entries: [{ file: 'memory', disabled: false, config }] }, null, 2)}\n`,
    'utf8',
  )
}

function newWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsc-memory-policy-cwd-'))
  dirs.push(dir)
  return dir
}

/** 假 ctx：apply 用到的面都实现；`agent.sessionById` 指向本会话，供 explicit 判定。 */
function mount(): Harness {
  const workspace = newWorkspace()
  const tools: CapturedTool[] = []
  const sections: CapturedSection[] = []
  const harness = {} as Harness
  const session = { meta: { id: `policy-${String(Math.random()).slice(2)}`, cwd: workspace }, messages: [] as Array<{ role: string; content: string }> }
  harness.session = session
  harness.tools = tools
  harness.sections = sections
  harness.service = {
    cells: () => [],
    write: () => ({ ok: true }),
    beginDream: () => ({ cells: [] }),
    endDream: () => {},
  }
  const ctx = {
    tools: {
      register: (entry: CapturedTool) => {
        tools.push(entry)
        return () => {}
      },
    },
    commands: { register: () => () => {} },
    prompt: { register: () => () => {}, registerProjection: () => () => {} },
    transcript: { system: () => {} },
    approval: { decide: async () => 'allow-once' },
    session: { current: () => session },
    settings: {
      registerSection: (spec: CapturedSection) => {
        sections.push(spec)
        return () => {}
      },
    },
    provide: (_name: string, service: Harness['service']) => {
      harness.service = service
    },
    on: () => () => {},
    effect: (execute: () => unknown) => {
      const off = execute()
      return typeof off === 'function' ? off : () => {}
    },
    emit: () => {},
    agent: {
      followup: () => {},
      sessionById: (id: string) => (id === session.meta.id ? session : undefined),
    },
  }
  const returned = plugin.apply(ctx as unknown as Context, undefined) as (() => void) | undefined
  harness.cleanup = returned ?? (() => {})
  cleanups.push(harness.cleanup)
  return harness
}

function toolOf(harness: Harness): CapturedTool {
  const tool = harness.tools.find((entry) => entry.name === 'memory')
  expect(tool, 'apply 应当注册 memory 工具').toBeDefined()
  return tool as CapturedTool
}

function run(harness: Harness, args: Record<string, unknown>): Promise<string> {
  return toolOf(harness).run(args, {
    cwd: harness.session.meta.cwd,
    sessionId: harness.session.meta.id,
    sessionPath: '',
    signal: new AbortController().signal,
  })
}

/** 以指定会话 id 调工具：做梦轮的判定按 sessionId 精确匹配。 */
function runAs(harness: Harness, sessionId: string, args: Record<string, unknown>): Promise<string> {
  return toolOf(harness).run(args, {
    cwd: harness.session.meta.cwd,
    sessionId,
    sessionPath: '',
    signal: new AbortController().signal,
  })
}

function item(content: string, at: number, target: PendingItem['target'] = 'workspace'): PendingItem {
  return { id: `p-${String(at)}-${String(Math.random()).slice(2, 6)}`, at, target, type: 'fact', content, reason: 'write-policy' }
}

// ── 1. 策略闸 ────────────────────────────────────────────────────────────────

test('fact 入队不落盘：回话点明队列条数与「不用再试」，MEMORY.md 没被创建', async () => {
  const harness = mount()
  const content = `构建先跑 build 再 check-core-${String(Date.now())}`
  const reply = await run(harness, { target: 'workspace', action: 'add', content })
  expect(reply).toContain('已记入待沉淀队列')
  expect(reply).toContain('队列现在 1 条')
  expect(reply).toContain('这一轮不用再试')
  expect(pending.readPendingAll(harness.session.meta.cwd).map((row) => row.content)).toContain(content)
  expect(existsSync(pending.pendingFile(harness.session.meta.cwd))).toBe(true)
  // 记忆条目一条都不该落盘（三格 cell 视图本来就有，看的是条目）。
  expect(harness.service.cells().find((row) => row.target === 'workspace')?.entries).toHaveLength(0)
})

test('feedback 直写：不进队列，条目真的落进 MEMORY.md', async () => {
  const harness = mount()
  const content = `用户要求中文回话-${String(Date.now())}`
  const reply = await run(harness, { target: 'workspace', action: 'add', content, type: 'feedback' })
  expect(reply).toContain('已记下')
  expect(pending.pendingSize(harness.session.meta.cwd)).toBe(0)
  const cell = harness.service.cells().find((row) => row.target === 'workspace')
  expect(cell?.entries.some((entry) => entry.includes(content))).toBe(true)
})

test('remove 直写：删除是纠错的一部分，永远放行', async () => {
  const harness = mount()
  const seeded = `待删条目-${String(Date.now())}`
  // 先种两条：只剩一条时 applyMemoryOperations 会按「不能一批清空」拦住删除，
  // 那是既有口径，与本用例要验的策略放行无关。
  harness.service.write([
    { target: 'workspace', action: 'add', content: seeded },
    { target: 'workspace', action: 'add', content: `留着的一条-${String(Date.now())}` },
  ])
  const reply = await run(harness, { target: 'workspace', action: 'remove', old_text: seeded })
  expect(reply).toContain('已删掉')
  expect(pending.pendingSize(harness.session.meta.cwd)).toBe(0)
})

test('explicit：用户这轮消息里说「记住」，fact 也直写', async () => {
  const harness = mount()
  harness.session.messages = [
    { role: 'user', content: '记住：本仓库用 pnpm 构建' },
    { role: 'assistant', content: '好的' },
  ]
  const content = `本仓库用 pnpm-${String(Date.now())}`
  const reply = await run(harness, { target: 'workspace', action: 'add', content })
  expect(reply).toContain('已记下')
  expect(pending.pendingSize(harness.session.meta.cwd)).toBe(0)
  const cell = harness.service.cells().find((row) => row.target === 'workspace')
  expect(cell?.entries.some((entry) => entry.includes(content))).toBe(true)
})

test('混合批次：直写堆落盘、入队堆进队列，回话两段分开说清', async () => {
  const harness = mount()
  const tag = String(Date.now())
  const feedback = `纠正过的一条-${tag}`
  const fact = `排队的一条-${tag}`
  const reply = await run(harness, {
    operations: [
      { target: 'workspace', action: 'add', content: feedback, type: 'feedback' },
      { target: 'workspace', action: 'add', content: fact },
    ],
  })
  expect(reply).toContain(feedback)
  expect(reply).toContain('待沉淀队列')
  expect(pending.readPendingAll(harness.session.meta.cwd).map((row) => row.content)).toEqual([fact])
  const cell = harness.service.cells().find((row) => row.target === 'workspace')
  expect(cell?.entries.some((entry) => entry.includes(feedback))).toBe(true)
  expect(cell?.entries.some((entry) => entry.includes(fact))).toBe(false)
})

test('入队不触发失败熔断：连排三次之后 feedback 仍能直写', async () => {
  const harness = mount()
  for (let index = 1; index <= 3; index += 1) {
    const reply = await run(harness, { target: 'workspace', action: 'add', content: `排队事实${String(index)}-${String(Date.now())}` })
    expect(reply, '入队是正常路径，不该出现失败话术').not.toContain('写不进')
  }
  const feedback = `熔断后仍可写-${String(Date.now())}`
  const reply = await run(harness, { target: 'workspace', action: 'add', content: feedback, type: 'feedback' })
  expect(reply).toContain('已记下')
  expect(reply).not.toContain('连着几次写不进')
})

test('feedbackOnly: false 时行为不变：fact 直接落盘、队列为空', async () => {
  writeConfig({ feedbackOnly: false })
  const harness = mount()
  const content = `直写不变的一条-${String(Date.now())}`
  const reply = await run(harness, { target: 'workspace', action: 'add', content })
  expect(reply).toContain('已记下')
  expect(pending.pendingSize(harness.session.meta.cwd)).toBe(0)
})

test('设置分区：feedbackOnly 开关在 values 里、保存落进 plugins.json', () => {
  const harness = mount()
  const section = harness.sections[0]
  expect(section?.fields().map((field) => field.key)).toContain('feedbackOnly')
  expect(section?.values()).toMatchObject({ feedbackOnly: true })
  expect(section?.save('feedbackOnly', false)).toBeUndefined()
  expect(section?.values()).toMatchObject({ feedbackOnly: false })
  const saved = JSON.parse(readFileSync(join(HOME, 'plugins.json'), 'utf8')) as {
    entries: Array<{ file: string; config: Record<string, unknown> }>
  }
  expect(saved.entries.find((entry) => entry.file === 'memory')?.config).toMatchObject({ feedbackOnly: false })
})

// ── 2. 队列文件 ──────────────────────────────────────────────────────────────

test('队列上限 200：超了淘汰最老的（at 最小的先丢）', () => {
  const workspace = newWorkspace()
  const base = Date.now() - 60_000
  for (let index = 0; index < 200; index += 1) pending.appendPending(workspace, [item(`老事实-${String(index)}`, base + index)])
  expect(pending.pendingSize(workspace)).toBe(200)
  const newest = item('最新一条', base + 10_000)
  expect(pending.appendPending(workspace, [newest])).toBe(200)
  const all = pending.readPendingAll(workspace)
  expect(all[0]?.content).toBe('最新一条')
  expect(all.some((row) => row.content === '老事实-0'), '最老的一条应当被淘汰').toBe(false)
})

test('同正文去重：保留最新那条，旧的丢掉', () => {
  const workspace = newWorkspace()
  const base = Date.now() - 10_000
  const older = item('同一条事实', base)
  const newer = item('同一条事实', base + 5000)
  pending.appendPending(workspace, [older])
  expect(pending.appendPending(workspace, [newer])).toBe(1)
  expect(pending.readPendingAll(workspace)).toHaveLength(1)
  expect(pending.readPendingAll(workspace)[0]?.id).toBe(newer.id)
})

test('30 天过期：读时剔除，不抛错', () => {
  const workspace = newWorkspace()
  const longAgo = item('早就过时的事实', Date.now() - 31 * 24 * 60 * 60 * 1000)
  pending.appendPending(workspace, [longAgo])
  expect(pending.pendingSize(workspace)).toBe(0)
})

test('readPending 新的在前、limit 生效；坏文件按空队列处理', () => {
  const workspace = newWorkspace()
  const base = Date.now() - 10_000
  pending.appendPending(workspace, [item('第一条', base), item('第二条', base + 1000)])
  expect(pending.readPending(workspace).map((row) => row.content)).toEqual(['第二条', '第一条'])
  expect(pending.readPending(workspace, 1).map((row) => row.content)).toEqual(['第二条'])
  // 坏文件：写半截 JSON，读侧必须当空队列而不是抛。
  mkdirSync(join(HOME, 'memory', 'workspaces'), { recursive: true })
  writeFileSync(pending.pendingFile(workspace), '{不是 JSON', 'utf8')
  expect(pending.pendingSize(workspace)).toBe(0)
})

// ── 3. 做梦消化队列 ──────────────────────────────────────────────────────────

test('做梦轮：add 只准消化队列里的事实，落盘成功后队列条目被删', async () => {
  const harness = mount()
  const cwd = harness.session.meta.cwd
  const fact = `队列待落盘-${String(Date.now())}`
  const keep = `这一轮写不下的-${String(Date.now())}`
  pending.appendPending(cwd, [
    { id: 'p-dream-1', at: Date.now() - 1000, target: 'workspace', type: 'fact', content: fact, reason: 'write-policy' },
    { id: 'p-dream-2', at: Date.now(), target: 'workspace', type: 'fact', content: keep, reason: 'write-policy' },
  ])
  const brief = harness.service.beginDream({ sessionId: 'dream-spec-1', cwd })
  expect(brief.pending?.map((row) => row.content)).toEqual([keep, fact])
  const reply = await runAs(harness, 'dream-spec-1', { target: 'workspace', action: 'add', content: fact })
  expect(reply).toContain('已记下')
  expect(harness.service.cells().find((cell) => cell.target === 'workspace')?.entries.some((entry) => entry.includes(fact))).toBe(true)
  // 只删被消化的那条；没写下的留着。
  expect(pending.readPendingAll(cwd).map((row) => row.content)).toEqual([keep])
  harness.service.endDream()
  // endDream 不删未消化的条目：下一轮还会发下去。
  expect(pending.readPendingAll(cwd).map((row) => row.content)).toEqual([keep])
})

test('做梦轮：队列之外的事实照样拒写（M1 边界的 M2 版本）', async () => {
  const harness = mount()
  const cwd = harness.session.meta.cwd
  pending.appendPending(cwd, [
    { id: 'p-dream-3', at: Date.now(), target: 'workspace', type: 'fact', content: '队列里的事实', reason: 'write-policy' },
  ])
  harness.service.beginDream({ sessionId: 'dream-spec-2', cwd })
  const reply = await runAs(harness, 'dream-spec-2', { target: 'workspace', action: 'add', content: '队列之外的事实' })
  expect(reply).toContain('不在队列里')
  expect(pending.pendingSize(cwd)).toBe(1)
  harness.service.endDream()
})

test('beginDream 一次最多带 20 条队列事实（新的在前）', () => {
  const harness = mount()
  const cwd = harness.session.meta.cwd
  const base = Date.now() - 100_000
  for (let index = 0; index < 25; index += 1) {
    pending.appendPending(cwd, [
      { id: `p-limit-${String(index)}`, at: base + index, target: 'workspace', type: 'fact', content: `第 ${String(index)} 条`, reason: 'write-policy' },
    ])
  }
  const brief = harness.service.beginDream({ sessionId: 'dream-spec-3', cwd })
  expect(brief.pending).toHaveLength(20)
  expect(brief.pending?.[0]?.content).toBe('第 24 条')
  harness.service.endDream()
})
