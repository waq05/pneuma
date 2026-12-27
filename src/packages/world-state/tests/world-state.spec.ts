/**
 * world-state 包级测试：插件形态、首轮全量、无变化不追加、模型切换替换、指令变化替换/撤销、
 * 以及 context 记录重放后基线继续有效。
 *
 * 环境隔离：DSC_HOME 指进临时目录；真实 Session（jsonl 落盘）跑同步。
 *
 * @module @pneuma/world-state/tests
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { ChatMessage } from '@pneuma/runtime/core/llm.js'

const home = mkdtempSync(join(tmpdir(), 'dsc-world-state-'))
const workspace = mkdtempSync(join(tmpdir(), 'dsc-world-state-cwd-'))

type SessionClass = typeof import('@pneuma/runtime/core/session.js').Session
let Session: SessionClass
let mod: typeof import('../index.js')
const openSessions: Array<{ close(): void; filePath: string }> = []

beforeAll(async () => {
  process.env['DSC_HOME'] = home
  ;({ Session } = await import('@pneuma/runtime/core/session.js'))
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
  delete process.env['DSC_HOME']
  try {
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  } catch {
    // Windows 偶发 EPERM：临时目录交给系统清
  }
})

interface FakeCtx {
  provided: Record<string, unknown>
  notices: string[]
  get(name: string): unknown
  provide(name: string, service: unknown): void
  emit(event: string, ...args: unknown[]): void
}

function fakeCtx(): FakeCtx {
  const provided: Record<string, unknown> = {}
  const notices: string[] = []
  return {
    provided,
    notices,
    get(name: string) {
      return provided[name]
    },
    provide(name: string, service: unknown) {
      provided[name] = service
    },
    emit(event: string, ...args: unknown[]) {
      if (event === 'dsc/notice') notices.push(String(args[0] ?? ''))
    },
  }
}

interface WorldStateLike {
  sync(
    session: unknown,
    options?: { route?: { provider: string; model: string }; stateSession?: unknown },
  ): void
  isActive(sessionId: string): boolean
  disableFor(sessionId: string): () => void
  register(section: {
    id: string
    order: number
    version?: number
    read(scope: unknown): unknown
    renderFull(scope: unknown): string | null
    renderChange(next: unknown, prev: unknown, scope: unknown): string | null
  }): () => void
  registerFilter(
    id: string,
    fn: (ids: readonly string[], scope?: { sessionId: string; cwd: string }) => readonly string[],
  ): () => void
}

function serviceOf(ctx: FakeCtx): WorldStateLike {
  return ctx.provided['worldState'] as WorldStateLike
}

test('包形态与 README 两段齐', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    name: string
    type: string
    exports: Record<string, unknown>
    pneuma: { bundle?: { patch?: string } }
  }
  expect(pkg.name).toBe('@pneuma/world-state')
  expect(pkg.type).toBe('module')
  expect(pkg.exports['.']).toBeTruthy()
  expect(pkg.pneuma.bundle?.patch).toBe('./cordis.patch.yml')
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8')
  expect(readme).toContain('## Model Experience')
  expect(readme).toContain('## Known Limitations')
  expect(mod.worldStatePlugin.name).toBe('world-state')
  expect(mod.worldStatePlugin.provide).toBe('worldState')
  expect(typeof mod.worldStatePlugin.apply).toBe('function')
})

test('首轮全量、无变化不追加、模型/指令变化发替换、撤销有文案', async () => {
  const ctx = fakeCtx()
  mod.worldStatePlugin.apply(ctx as never, undefined)
  const service = serviceOf(ctx)
  const file = join(workspace, 'session.jsonl')
  const session = Session.create(workspace, file)
  openSessions.push(session)
  session.appendUser('你好')
  writeFileSync(join(workspace, 'AGENTS.md'), '# 项目说明\n先跑 pnpm test\n', 'utf8')

  service.sync(session, { route: { provider: 'deepseek', model: 'model-a' } })
  const first = session.messages.find((message: ChatMessage) => message.contextKind === 'world-state')
  expect(first).toBeTruthy()
  expect(session.messages.filter((message: ChatMessage) => message.contextKind === 'world-state')).toHaveLength(1)
  const text = String(first?.content)
  expect(text).toContain('## 项目与用户指令')
  expect(text).not.toContain('## 当前可用技能')
  expect(text).toContain('当前模型：model-a（provider deepseek）')
  expect(text).toContain('## 环境事实')
  expect(text).toContain('不是用户发言')

  // 无变化：不追加
  const count = session.messages.length
  service.sync(session, { route: { provider: 'deepseek', model: 'model-a' } })
  expect(session.messages.length).toBe(count)

  // 换模型：只追一条模型的替换说明
  service.sync(session, { route: { provider: 'deepseek', model: 'model-b' } })
  expect(session.messages.length).toBe(count + 1)
  const modelChange = String(session.messages[session.messages.length - 1]?.content)
  expect(modelChange).toContain('## 模型（替换）')
  expect(modelChange).toContain('model-b')
  expect(modelChange).not.toContain('## 项目与用户指令')

  // 改 AGENTS.md：整份指令替换
  writeFileSync(join(workspace, 'AGENTS.md'), '# 项目说明\n改过的约定\n', 'utf8')
  service.sync(session, { route: { provider: 'deepseek', model: 'model-b' } })
  const instructionsChange = String(session.messages[session.messages.length - 1]?.content)
  expect(instructionsChange).toContain('## 项目与用户指令（替换）')
  expect(instructionsChange).toContain('改过的约定')

  // 删除 AGENTS.md：撤销说明
  rmSync(join(workspace, 'AGENTS.md'))
  service.sync(session, { route: { provider: 'deepseek', model: 'model-b' } })
  const removed = String(session.messages[session.messages.length - 1]?.content)
  expect(removed).toContain('之前的项目/用户指令不再适用')

  // 重放：从磁盘读回消息，基线仍然有效（不重复追加）
  // 写入流是异步落盘的：等文件出现再 load
  const deadline = Date.now() + 4_000
  while (Date.now() < deadline && !existsSync(file)) {
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
  expect(existsSync(file)).toBe(true)
  const beforeReload = session.messages.length
  const restored = Session.load(file, true, { lease: false })
  openSessions.push(restored)
  expect(restored.messages.length).toBe(beforeReload)
  service.sync(restored, { route: { provider: 'deepseek', model: 'model-b' } })
  expect(restored.messages.length).toBe(beforeReload)
})

/** 新建一个独立工作目录，避免各用例共享 AGENTS.md 状态。 */
function freshWorkspace(name: string): string {
  return mkdtempSync(join(workspace, `ws-${name}-`))
}

test('disableFor 按会话 opt-out：跳过 sync，恢复后从全量开始', () => {
  const ctx = fakeCtx()
  mod.worldStatePlugin.apply(ctx as never, undefined)
  const service = serviceOf(ctx)
  const dir = freshWorkspace('optout')
  const session = Session.create(dir, join(dir, 'session.jsonl'))
  openSessions.push(session)
  session.appendUser('你好')
  const route = { provider: 'deepseek', model: 'model-a' }

  expect(service.isActive(session.meta.id)).toBe(true)
  const restore = service.disableFor(session.meta.id)
  expect(service.isActive(session.meta.id)).toBe(false)
  service.sync(session, { route })
  expect(session.messages.some((message: ChatMessage) => message.contextKind === 'world-state')).toBe(false)

  restore()
  expect(service.isActive(session.meta.id)).toBe(true)
  service.sync(session, { route })
  const first = session.messages.find((message: ChatMessage) => message.contextKind === 'world-state')
  expect(first).toBeTruthy()
  expect(String(first?.content)).toContain('## 模型\n当前模型：model-a')
})

test('filter 摘掉已送达段时发撤销并清空快照，重新允许后全量重发', () => {
  const ctx = fakeCtx()
  mod.worldStatePlugin.apply(ctx as never, undefined)
  const service = serviceOf(ctx)
  const dir = freshWorkspace('filter')
  const session = Session.create(dir, join(dir, 'session.jsonl'))
  openSessions.push(session)
  session.appendUser('你好')
  const route = { provider: 'deepseek', model: 'model-a' }

  service.sync(session, { route })
  expect(String(session.messages.at(-1)?.content)).toContain('## 模型\n当前模型：model-a')

  const offFilter = service.registerFilter('test-drop-model', (ids) => ids.filter((id) => id !== 'model'))
  service.sync(session, { route })
  const revoked = session.messages.at(-1)!
  expect(String(revoked.content)).toContain('## 模型（撤销）')
  expect(Object.keys(revoked.contextStates ?? {})).toEqual(['model'])
  expect(revoked.contextStates?.model?.snapshot).toBeNull()
  expect(revoked.contextStates?.model?.hash).toBe('')

  // 没有新变化时不再重复追撤销
  const afterRevoke = session.messages.length
  service.sync(session, { route })
  expect(session.messages.length).toBe(afterRevoke)

  // 重新允许：基线快照已是 null，按全量重发
  offFilter()
  service.sync(session, { route })
  const reFull = session.messages.at(-1)!
  expect(String(reFull.content)).toContain('## 模型\n当前模型：model-a')
  expect(reFull.contextStates?.model?.snapshot).toEqual({ provider: 'deepseek', model: 'model-a' })
})

test('段版本变化时同 id 重新全量，而不是只发替换', () => {
  const ctx = fakeCtx()
  mod.worldStatePlugin.apply(ctx as never, undefined)
  const service = serviceOf(ctx)
  const dir = freshWorkspace('version')
  const session = Session.create(dir, join(dir, 'session.jsonl'))
  openSessions.push(session)
  session.appendUser('你好')

  const register = (version: number, marker: string): void => {
    service.register({
      id: 'custom-versioned',
      order: 300,
      version,
      read: () => ({ marker }),
      renderFull: () => `## 自定义\n${marker}`,
      renderChange: (next) =>
        next === null ? '## 自定义（撤销）\n之前的内容不再适用。' : `## 自定义（替换）\n${(next as { marker: string }).marker}`,
    })
  }
  register(1, 'v1')
  service.sync(session, {})
  expect(String(session.messages.at(-1)?.content)).toContain('## 自定义\nv1')

  register(2, 'v2')
  service.sync(session, {})
  const last = session.messages.at(-1)!
  expect(String(last.content)).toContain('## 自定义\nv2')
  expect(String(last.content)).not.toContain('（替换）')
  expect(last.contextStates?.['custom-versioned']?.version).toBe(2)
})

test('段版本升级后状态消失：仍撤销旧基线，不会静默跳过', () => {
  const ctx = fakeCtx()
  mod.worldStatePlugin.apply(ctx as never, undefined)
  const service = serviceOf(ctx)
  const dir = freshWorkspace('version-vanish')
  const session = Session.create(dir, join(dir, 'session.jsonl'))
  openSessions.push(session)
  session.appendUser('你好')

  service.register({
    id: 'custom-vanish',
    order: 320,
    version: 1,
    read: () => ({ v: 1 }),
    renderFull: () => '## 自定义\nv1',
    renderChange: (next) => (next === null ? '## 自定义（撤销）\n旧的不再适用。' : '## 自定义（替换）\nv2'),
  })
  service.sync(session, {})
  expect(String(session.messages.at(-1)?.content)).toContain('## 自定义\nv1')

  service.register({
    id: 'custom-vanish',
    order: 320,
    version: 2,
    read: () => null,
    renderFull: () => null,
    renderChange: (next) => (next === null ? '## 自定义（撤销）\n旧的不再适用。' : null),
  })
  service.sync(session, {})
  const revoked = session.messages.at(-1)!
  expect(String(revoked.content)).toContain('## 自定义（撤销）')
  expect(revoked.contextStates?.['custom-vanish']?.snapshot).toBeNull()
  expect(revoked.contextStates?.['custom-vanish']?.hash).toBe('')
  expect(revoked.contextStates?.['custom-vanish']?.version).toBe(2)

  const after = session.messages.length
  service.sync(session, {})
  expect(session.messages.length).toBe(after)
})

test('段注销后：基线剩旧快照会补一条通用撤销，之后不重复', () => {
  const ctx = fakeCtx()
  mod.worldStatePlugin.apply(ctx as never, undefined)
  const service = serviceOf(ctx)
  const dir = freshWorkspace('unregister')
  const session = Session.create(dir, join(dir, 'session.jsonl'))
  openSessions.push(session)
  session.appendUser('你好')

  const off = service.register({
    id: 'custom-gone',
    order: 322,
    read: () => ({ ok: true }),
    renderFull: () => '## 临时段\n内容',
    renderChange: () => '## 临时段（替换）',
  })
  service.sync(session, {})
  expect(String(session.messages.at(-1)?.content)).toContain('## 临时段\n内容')

  off()
  service.sync(session, {})
  const revoked = session.messages.at(-1)!
  expect(String(revoked.content)).toContain('## custom-gone（撤销）')
  expect(revoked.contextStates?.['custom-gone']?.snapshot).toBeNull()
  const after = session.messages.length
  service.sync(session, {})
  expect(session.messages.length).toBe(after)
})

test('stateSession：段读 owner 会话状态，world-state 记录仍写在队友自己的会话里', () => {
  const ctx = fakeCtx()
  mod.worldStatePlugin.apply(ctx as never, undefined)
  const service = serviceOf(ctx)
  const dir = freshWorkspace('owner')
  const owner = Session.create(dir, join(dir, 'owner.jsonl'))
  const worker = Session.create(dir, join(dir, 'worker.jsonl'))
  openSessions.push(owner, worker)
  owner.appendState('mode', 'plan')
  worker.appendUser('队友任务')

  service.register({
    id: 'custom-owner-mode',
    order: 324,
    read(scope: unknown) {
      const view = scope as { session: typeof worker; stateSession?: typeof owner }
      const target = view.stateSession ?? view.session
      return target.state('mode') === 'plan' ? { mode: 'plan' } : null
    },
    renderFull: () => '## owner-mode\nplan',
    renderChange: () => '## owner-mode（替换）\nplan',
  })
  service.sync(worker, { stateSession: owner })
  const message = worker.messages.at(-1)!
  expect(String(message.content)).toContain('## owner-mode\nplan')
  expect(owner.messages.some((item: ChatMessage) => item.contextKind === 'world-state')).toBe(false)
})

test('单段异常隔离：抛错段跳过、其余段照常成批，同一会话同一段只提示一次', () => {
  const ctx = fakeCtx()
  mod.worldStatePlugin.apply(ctx as never, undefined)
  const service = serviceOf(ctx)
  const dir = freshWorkspace('isolate')
  const session = Session.create(dir, join(dir, 'session.jsonl'))
  openSessions.push(session)
  session.appendUser('你好')

  service.register({
    id: 'broken-section',
    order: 305,
    read() {
      throw new Error('boom')
    },
    renderFull: () => null,
    renderChange: () => null,
  })
  service.register({
    id: 'good-section',
    order: 310,
    read: () => ({ ok: true }),
    renderFull: () => '## 好段\n正常正文',
    renderChange: () => '## 好段（替换）',
  })

  const route = { provider: 'deepseek', model: 'model-a' }
  service.sync(session, { route })
  const last = session.messages.at(-1)!
  expect(String(last.content)).toContain('## 好段\n正常正文')
  expect(String(last.content)).toContain('## 模型') // 内置段不受影响
  expect(ctx.notices.filter((text) => text.includes('broken-section'))).toHaveLength(1)

  service.sync(session, { route })
  expect(ctx.notices.filter((text) => text.includes('broken-section'))).toHaveLength(1)
})

test('多段一次同步合并成一条 context 消息', () => {
  const ctx = fakeCtx()
  mod.worldStatePlugin.apply(ctx as never, undefined)
  const service = serviceOf(ctx)
  const dir = freshWorkspace('batch')
  const session = Session.create(dir, join(dir, 'session.jsonl'))
  openSessions.push(session)
  session.appendUser('你好')

  service.register({
    id: 'alpha',
    order: 301,
    read: () => ({ value: 'a' }),
    renderFull: () => '## Alpha\nA',
    renderChange: () => '## Alpha（替换）\nA',
  })
  service.register({
    id: 'beta',
    order: 302,
    read: () => ({ value: 'b' }),
    renderFull: () => '## Beta\nB',
    renderChange: () => '## Beta（替换）\nB',
  })
  const before = session.messages.length
  service.sync(session, { route: { provider: 'deepseek', model: 'model-a' } })
  expect(session.messages.length).toBe(before + 1)
  const text = String(session.messages.at(-1)?.content)
  expect(text).toContain('## Alpha\nA')
  expect(text).toContain('## Beta\nB')
  expect(Object.keys(session.messages.at(-1)?.contextStates ?? {}).sort()).toEqual([
    'alpha',
    'beta',
    'environment',
    'model',
  ])
})

test('compact / rewind 截掉 context 记录后，基线失效并自动重发全量', async () => {
  const ctx = fakeCtx()
  mod.worldStatePlugin.apply(ctx as never, undefined)
  const service = serviceOf(ctx)
  const dir = freshWorkspace('compact')
  writeFileSync(join(dir, 'AGENTS.md'), '# 项目说明\n压缩后也还在\n', 'utf8')
  const file = join(dir, 'session.jsonl')
  const session = Session.create(dir, file)
  openSessions.push(session)
  session.appendUser('第一句')
  const route = { provider: 'deepseek', model: 'model-a' }
  service.sync(session, { route })
  expect(session.messages.filter((message: ChatMessage) => message.contextKind === 'world-state')).toHaveLength(1)

  // 压缩：历史换成「摘要 + 保留尾部」，原先的 context 记录被截掉
  session.replaceWithSummary('之前聊了第一句', [{ role: 'user', content: '之前聊了第一句', ts: Date.now() }])
  const afterCompact = session.messages.length
  service.sync(session, { route })
  const compacted = session.messages.at(-1)!
  expect(session.messages.length).toBe(afterCompact + 1)
  expect(String(compacted.content)).toContain('## 项目与用户指令')
  expect(String(compacted.content)).toContain('## 模型\n当前模型：model-a')

  // rewind：回到第 0 条人话之前再补一句，旧上下文整条作废，同样全量重发
  session.appendUser('第二句')
  expect(session.rewindToUser(0)).toBe(true)
  session.appendUser('重来一句')
  service.sync(session, { route: { provider: 'deepseek', model: 'model-b' } })
  const rewound = session.messages.at(-1)!
  expect(String(rewound.content)).toContain('## 项目与用户指令')
  expect(String(rewound.content)).toContain('## 模型\n当前模型：model-b')
})
