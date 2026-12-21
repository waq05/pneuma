/**
 * session 装配面（`packages/session/index.ts`）：启动恢复、会话列表缓存、会话库操作
 * （归档 / 恢复 / 删除 / 改名 / 置顶 / 分叉 / 回退）与两个事件。
 *
 * 假 ctx 只提供 get('agent') / emit / on / provide，`apply` 是真的；会话文件、meta
 * sidecar、归档区与回收站全部真读写临时 `DSC_HOME`。agent 用一个最小替身记录
 * `stop` / `isRunning` / `sessionFor`——本文件钉的是插件怎么用它，不是常驻 agent 本身。
 *
 * @module dsc/packages/session/tests/wiring.spec
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest'
import type { Session as SessionInstance } from '@pneuma/runtime/core/session.js'
import type { SessionService } from '@pneuma/runtime/services/types.js'
import type { SessionPluginOptions } from '../index.js'

const HOME = mkdtempSync(join(tmpdir(), 'dsc-session-wiring-'))
process.env['DSC_HOME'] = HOME
const WORK = mkdtempSync(join(tmpdir(), 'dsc-session-work-'))
const WORK2 = mkdtempSync(join(tmpdir(), 'dsc-session-work2-'))

type SessionModule = typeof import('@pneuma/runtime/core/session.js')
type MetaModule = typeof import('@pneuma/runtime/core/session-meta.js')
type SessionPackage = typeof import('../index.js')
let core: SessionModule
let meta: MetaModule
let sessionPlugin: SessionPackage['sessionPlugin']
let SessionClass: typeof import('@pneuma/runtime/core/session.js').Session

/** 常驻 agent 的最小替身。 */
interface AgentDouble {
  stopped: string[]
  running: Set<string>
  residents: Map<string, SessionInstance>
  stop(path: string): Promise<void>
  isRunning(path: string): boolean
  sessionFor(path: string): SessionInstance | undefined
}

interface Harness {
  service: SessionService
  events: Array<{ name: string; payload: unknown }>
  handlers: Map<string, (payload?: unknown) => void>
  agent: AgentDouble
}

const harnesses: Harness[] = []

/** 假 ctx 真 apply。 */
function boot(options: Partial<SessionPluginOptions> = {}, withAgent = true): Harness {
  const events: Array<{ name: string; payload: unknown }> = []
  const handlers = new Map<string, (payload?: unknown) => void>()
  const services = new Map<string, unknown>()
  const agent: AgentDouble = {
    stopped: [],
    running: new Set(),
    residents: new Map(),
    async stop(path) {
      this.stopped.push(path)
    },
    isRunning(path) {
      return this.running.has(path)
    },
    sessionFor(path) {
      return this.residents.get(path)
    },
  }
  const ctx = {
    get(name: string) {
      return name === 'agent' && withAgent ? agent : undefined
    },
    emit(name: string, payload?: unknown) {
      events.push({ name, payload })
    },
    on(name: string, handler: (payload?: unknown) => void) {
      handlers.set(name, handler)
      return () => undefined
    },
    provide(name: string, value: unknown) {
      services.set(name, value)
    },
  }
  sessionPlugin.apply(ctx as never, { cwd: WORK, ...options } as SessionPluginOptions)
  const harness = { service: services.get('session') as SessionService, events, handlers, agent }
  harnesses.push(harness)
  return harness
}

/** 等写入流把内容真正落到磁盘（`close()` 只是 end()，不等人刷完）。 */
async function waitForWritten(path: string): Promise<string> {
  const deadline = Date.now() + 3_000
  while (Date.now() < deadline) {
    try {
      if (readFileSync(path, 'utf8').trim() !== '') return path
    } catch {
      // 目录还没建好或文件还没出现：再等一轮
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return path
}

/** 等文件里出现某段文本（临时副本的 `close()` 同样是异步刷盘）。 */
async function waitForContent(path: string, needle: string): Promise<string> {
  const deadline = Date.now() + 3_000
  while (Date.now() < deadline) {
    try {
      const text = readFileSync(path, 'utf8')
      if (text.includes(needle)) return text
    } catch {
      // 还没写出来：再等一轮
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return readFileSync(path, 'utf8')
}

/** 造一条已经落盘的会话（每条用户消息后面跟一句回答）。 */
async function persisted(cwd: string, texts: string[]): Promise<string> {
  const session = SessionClass.create(cwd)
  for (const text of texts) {
    session.appendUser(text)
    session.appendAssistant(`答：${text}`, '', [])
  }
  const path = session.filePath
  session.close()
  return waitForWritten(path)
}

beforeAll(async () => {
  core = await import('@pneuma/runtime/core/session.js')
  meta = await import('@pneuma/runtime/core/session-meta.js')
  SessionClass = core.Session
  sessionPlugin = (await import('../index.js')).sessionPlugin
})

afterEach(() => {
  for (const harness of harnesses.splice(0)) {
    try {
      harness.service.current().close()
    } catch {
      // 已经关过了
    }
  }
})

afterAll(() => {
  delete process.env['DSC_HOME']
  for (const dir of [HOME, WORK, WORK2]) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

describe('启动与恢复', () => {
  test('恢复已有会话：当前/指针/服务面都对，退出时关会话', async () => {
    const path = await persisted(WORK, ['历史第一句'])
    const h = boot({ cwd: WORK, resumeSessionPath: path })
    expect(h.service.current().filePath).toBe(path)
    expect(h.service.resumedStartup).toBe(true)
    expect(h.service.startupNote).toBeNull()
    expect(h.service.sessions).toEqual([])
    expect(h.service.loading).toBe(false)
    expect(core.loadLastSessionPath()).toBe(path)

    for (const method of ['open', 'refresh', 'archive', 'archived', 'restore', 'purge', 'rename', 'setPinned', 'userMessages', 'peek', 'fork', 'rewind'] as const) {
      expect(typeof h.service[method], method).toBe('function')
    }

    const close = vi.spyOn(h.service.current(), 'close')
    h.handlers.get('dsc/exit')?.()
    expect(close).toHaveBeenCalledTimes(1)
  })

  test('恢复失败回退新会话并留 startupNote；文件不存在则安静开新会话', () => {
    const broken = join(HOME, 'broken.jsonl')
    writeFileSync(broken, 'not a jsonl line\n', 'utf8')
    const failed = boot({ cwd: WORK, resumeSessionPath: broken })
    expect(failed.service.current().meta.cwd).toBe(WORK)
    expect(failed.service.current().filePath).not.toBe(broken)
    expect(failed.service.startupNote).toContain('恢复会话失败')

    const quiet = boot({ cwd: WORK2, resumeSessionPath: join(HOME, 'missing.jsonl') })
    expect(quiet.service.current().meta.cwd).toBe(WORK2)
    expect(quiet.service.startupNote).toBeNull()
    expect(quiet.service.resumedStartup).toBe(false)
  })
})

describe('open', () => {
  test('新建用当前目录；同一条再开是 no-op；指定目录生效、坏目录当场拒绝', async () => {
    const h = boot({ cwd: WORK })
    const first = h.service.current().filePath
    await h.service.open()
    const opened = h.service.current()
    expect(opened.filePath).not.toBe(first)
    expect(opened.meta.cwd).toBe(WORK)
    expect(h.events.some((event) => event.name === 'dsc/session-open')).toBe(true)
    expect(h.events.filter((event) => event.name === 'dsc/changed').length).toBeGreaterThan(0)

    const eventsBefore = h.events.length
    await h.service.open(opened.filePath)
    expect(h.events.length).toBe(eventsBefore)

    opened.close()
    await h.service.open(undefined, WORK2)
    expect(h.service.current().meta.cwd).toBe(WORK2)

    // 坏目录是当场抛（界面拿得到原因），不是悄悄回落到别处。
    const beforeBad = h.service.current()
    await expect(h.service.open(undefined, 'relative/path')).rejects.toThrow('工作目录不可用')
    expect(h.service.current()).toBe(beforeBad)
  })

  test('打开已有文件走 Session.load；常驻 agent 有实例时直接复用；坏文件只发通知', async () => {
    const file = await persisted(WORK, ['旧会话'])
    const h = boot({ cwd: WORK })
    await h.service.open(file)
    expect(h.service.current().filePath).toBe(file)
    expect(h.service.current().messages.length).toBe(2)

    const resident = SessionClass.create(WORK)
    resident.appendUser('常驻实例')
    h.agent.residents.set(resident.filePath, resident)
    await h.service.open(resident.filePath)
    expect(h.service.current()).toBe(resident)

    const broken = join(HOME, 'cannot-load.jsonl')
    writeFileSync(broken, 'oops\n', 'utf8')
    const before = h.service.current()
    await h.service.open(broken)
    expect(h.service.current()).toBe(before)
    expect(h.events.at(-2)?.name).toBe('dsc/notice')
    expect(String(h.events.at(-2)?.payload)).toContain('会话打开失败')
  })
})

describe('列表缓存', () => {
  test('refresh 收活动区与归档区，给未落盘的当前会话补一行；loading 来回翻', async () => {
    await persisted(WORK, ['会话一'])
    const archivedPath = await persisted(WORK2, ['会话二'])
    core.archiveSession(archivedPath)

    const h = boot({ cwd: WORK })
    const changedBefore = h.events.filter((event) => event.name === 'dsc/changed').length
    await h.service.refresh()
    expect(h.service.loading).toBe(false)
    expect(h.events.filter((event) => event.name === 'dsc/changed').length).toBe(changedBefore + 2)
    const ids = h.service.sessions.map((item) => item.id)
    expect(ids).toContain(h.service.current().filePath)
    expect(h.service.sessions.find((item) => item.id === h.service.current().filePath)?.unsaved).toBe(true)
    expect(h.service.sessions.some((item) => item.archivedAt !== undefined)).toBe(true)
  })

  test('当前会话第一次落盘后，dsc/changed 自动补刷列表（只补一次）', async () => {
    const h = boot({ cwd: WORK })
    h.service.current().appendUser('第一句话')
    await waitForWritten(h.service.current().filePath)
    h.handlers.get('dsc/changed')?.()
    await vi.waitFor(() => {
      expect(h.service.sessions.some((item) => item.id === h.service.current().filePath && item.unsaved !== true)).toBe(true)
    })
  })

  test('发出第一句的那一拍：回执行就带标题与排序键（顶栏不再退回「新会话」）', async () => {
    const h = boot({ cwd: WORK })
    const current = h.service.current()
    // 这一拍文件还没落盘（写入流异步开文件），回执行只能从内存历史取标题与时间。
    current.appendUser('  第一句   就是标题  ')
    await h.service.refresh()

    const row = h.service.sessions.find((item) => item.id === current.filePath)
    expect(row, '当前会话必须在列表里').toBeDefined()
    expect(row?.title).toBe('第一句 就是标题')
    expect(row?.lastTurnAt).toBeGreaterThan(0)
    // 排序键与扫盘同一口径：有用户消息就按那一拍，别退回创建时刻。
    expect(row?.updatedAt).toBe(row?.lastTurnAt)
    expect(row?.unsaved).toBeUndefined()
  })

  test('本地行认 sidecar 里的名字：改过名的会话在窗口期不闪回第一句', async () => {
    const h = boot({ cwd: WORK })
    const current = h.service.current()
    current.appendUser('原来的第一句')
    meta.patchSessionMeta(core.uuidOf(current.filePath), { title: '我改的名字' })
    await h.service.refresh()

    const row = h.service.sessions.find((item) => item.id === current.filePath)
    expect(row?.title).toBe('我改的名字')
  })

  test('首条只有空白：不给空标题，按「没有标题」算（不画空行）', async () => {
    const h = boot({ cwd: WORK })
    const current = h.service.current()
    current.appendUser('   ')
    await waitForWritten(current.filePath)
    await h.service.refresh()

    const row = h.service.sessions.find((item) => item.id === current.filePath)
    expect(row).toBeDefined()
    expect('title' in (row ?? {})).toBe(false)
  })
})

describe('归档 / 恢复 / 删除', () => {
  test('归档：当前会话不许动；真挪进归档区；没有可归档的给回执', async () => {
    const h = boot({ cwd: WORK })
    const other = await persisted(WORK, ['待归档'])
    // 刚建的当前会话还没落盘（磁盘上没有文件）：跳过不算失败。已落盘的当前会话见下一条用例。
    expect(await h.service.archive([h.service.current().filePath])).toMatchObject({ ok: true })
    expect(await h.service.archive(['relative/missing.jsonl'])).toMatchObject({ ok: true, notice: '没有要归档的会话（可能已经都在归档区）' })

    const result = await h.service.archive([other])
    expect(result).toMatchObject({ ok: true })
    expect(existsSync(other)).toBe(false)
    const archived = h.service.archived()
    const item = archived.items.find((entry) => entry.path.endsWith('.jsonl'))
    expect(item?.path.startsWith(core.archivedRoot())).toBe(true)
    expect(item?.archivedAt).toBeGreaterThan(0)
    expect(archived.trashDir).toBe(core.trashRoot())
  })

  test('归档正在看的会话：先切走再归档，不再整批拒绝（2026-12-02 报障）', async () => {
    const live = await persisted(WORK, ['正在看'])
    const sibling = await persisted(WORK, ['同组另一条'])
    const h = boot({ cwd: WORK, resumeSessionPath: live })
    expect(h.service.current().filePath).toBe(live)

    const result = await h.service.archive([live, sibling])
    expect(result).toMatchObject({ ok: true })
    expect(existsSync(live)).toBe(false)
    expect(existsSync(sibling)).toBe(false)
    // 当前会话已经切到新的一条；列表缓存也重扫过，两条都不在活动区
    expect(h.service.current().filePath).not.toBe(live)
    expect(h.service.sessions.some((item) => item.id === live)).toBe(false)
    expect(h.service.sessions.some((item) => item.id === sibling)).toBe(false)
  })

  test('归档失败半批：报告失败条数与原因；恢复成功/失败都给结论', async () => {
    const h = boot({ cwd: WORK })
    const outside = join(HOME, 'outside.jsonl')
    writeFileSync(outside, '{}\n', 'utf8')
    const failed = await h.service.archive([outside])
    expect(failed.ok).toBe(false)
    expect(failed).toMatchObject({ error: expect.stringContaining('1 个失败') })

    const path = await persisted(WORK, ['恢复我'])
    await h.service.archive([path])
    // 归档目标路径 = 归档根 + 原工作目录名 + 原文件名。
    const archivedPath = join(core.archivedRoot(), basename(dirname(path)), basename(path))
    expect(h.service.restore([archivedPath])).toMatchObject({ ok: true, restoredPaths: [path] })
    expect(existsSync(path)).toBe(true)
    expect(h.service.restore([join(core.archivedRoot(), 'nope.jsonl')]).ok).toBe(false)
  })

  test('peek：只读重放普通会话 / 归档会话，越界路径拒绝', async () => {
    const h = boot({ cwd: WORK })
    const path = await persisted(WORK, ['peek 这一句'])
    const entries = await h.service.peek(path)
    expect(entries.some((entry) => entry.kind === 'user' && entry.text === 'peek 这一句')).toBe(true)

    await h.service.archive([path])
    const archivedPath = join(core.archivedRoot(), basename(dirname(path)), basename(path))
    const archivedEntries = await h.service.peek(archivedPath)
    expect(archivedEntries.some((entry) => entry.kind === 'user' && entry.text === 'peek 这一句')).toBe(true)
    await expect(h.service.peek(join(HOME, 'outside.jsonl'))).rejects.toThrow('不在')
  })

  test('归档区的会话不能直接打开：发一条通知，当前会话与目录都不动', async () => {
    const h = boot({ cwd: WORK })
    const path = await persisted(WORK, ['在归档区里'])
    await h.service.archive([path])
    const archivedPath = join(core.archivedRoot(), basename(dirname(path)), basename(path))

    const before = h.service.current()
    await h.service.open(archivedPath)

    // 放它进来会造出「归档行 + 活动影子行」两行：`Session.load` 会把路径重算成活动区，
    // 于是内存里这条会话的身份与磁盘上那份归档文件对不上。
    expect(h.service.current()).toBe(before)
    expect(h.events.some((event) => event.name === 'dsc/notice' && String(event.payload).includes('先恢复再打开'))).toBe(true)
  })

  test('永久删除：当前会话拒绝；普通会话进回收站并先让 agent 收摊', async () => {
    const h = boot({ cwd: WORK })
    const path = await persisted(WORK, ['要删的'])
    expect(await h.service.purge([h.service.current().filePath])).toMatchObject({ ok: false })
    const done = await h.service.purge([path])
    expect(done).toMatchObject({ ok: true })
    expect(h.agent.stopped).toContain(path)
    expect(core.countTrashFiles()).toBeGreaterThan(0)
    expect(await h.service.purge([join(WORK, 'nope.jsonl')])).toMatchObject({ ok: false })
  })
})

describe('改名 / 置顶 / 消息清单 / 分叉 / 回退', () => {
  test('改名折叠空白并截断；空名拒绝；置顶与取消置顶写 sidecar', async () => {
    const h = boot({ cwd: WORK })
    const path = await persisted(WORK, ['一条'])
    expect(h.service.rename(path, `  ${'长'.repeat(70)}  `)).toMatchObject({ ok: true })
    expect(meta.readSessionMeta()[core.uuidOf(path)]?.title).toHaveLength(60)
    expect(h.service.rename(path, '  ')).toMatchObject({ ok: false, error: '会话名字不能是空的' })
    expect(h.service.rename(path, '  新   名字  ')).toMatchObject({ ok: true, notice: '已改名为「新 名字」' })

    expect(h.service.setPinned(path, true)).toMatchObject({ ok: true, notice: '已置顶这个会话' })
    expect(meta.readSessionMeta()[core.uuidOf(path)]?.pinnedAt).toBeGreaterThan(0)
    expect(h.service.setPinned(path, false)).toMatchObject({ ok: true, notice: '已取消置顶' })
    expect(meta.readSessionMeta()[core.uuidOf(path)]?.pinnedAt).toBeUndefined()
  })

  test('userMessages 压成一行并截 50 字；读不到文件发通知给空表', async () => {
    const h = boot({ cwd: WORK })
    const path = await persisted(WORK, ['你好   世界\n下一行'])
    expect(h.service.userMessages(path)).toEqual(['你好 世界 下一行'])
    expect(h.service.userMessages(join(WORK, 'missing.jsonl'))).toEqual([])
    expect(String(h.events.at(-1)?.payload)).toContain('读取会话消息失败')
  })

  test('分叉：按用户消息下标切；越界与切在开头都给失败', async () => {
    const h = boot({ cwd: WORK })
    const path = await persisted(WORK, ['第一', '第二'])
    const first = h.service.fork(path, 1)
    expect(first.ok).toBe(true)
    if (!first.ok) throw new Error('分叉失败')
    expect(core.readUserMessages(first.path)).toEqual(['第一'])
    expect(meta.readSessionMeta()[core.uuidOf(first.path)]?.forkedFrom).toBe(core.uuidOf(path))

    const whole = h.service.fork(path, 2)
    expect(whole.ok && core.readUserMessages(whole.path).length === 2).toBe(true)
    expect(h.service.fork(path, 0)).toMatchObject({ ok: false, error: expect.stringContaining('分叉点之前') })
    expect(h.service.fork(path, 99)).toMatchObject({ ok: false, error: expect.stringContaining('没有第 100 条') })
  })

  test('回退：只认当前会话、回合在跑拒绝、越界拒绝；keep=0 顺手改自动标题', async () => {
    const h = boot({ cwd: WORK })
    const current = h.service.current()
    current.appendUser('第一句')
    current.appendAssistant('答一', '', [])
    current.appendUser('第二句')

    const other = await persisted(WORK, ['别的'])
    expect(h.service.rewind(other, 0)).toMatchObject({ ok: false, error: expect.stringContaining('只能改当前会话') })

    h.agent.running.add(current.filePath)
    expect(h.service.rewind(current.filePath, 0)).toMatchObject({ ok: false, error: expect.stringContaining('还在跑') })
    h.agent.running.delete(current.filePath)

    h.agent.residents.set(current.filePath, current)
    expect(h.service.rewind(current.filePath, 99)).toMatchObject({ ok: false, error: expect.stringContaining('已经不在会话里') })
    expect(h.service.rewind(current.filePath, 0, '改过的第一句')).toEqual({ ok: true })
    expect(meta.readSessionMeta()[core.uuidOf(current.filePath)]?.autoTitle).toBe('改过的第一句')
    expect(h.events.some((event) => event.name === 'dsc/session-open')).toBe(true)
    expect(h.events.at(-1)?.name).toBe('dsc/changed')
  })

  test('回退在没有常驻 agent 时用临时副本改盘', async () => {
    const h = boot({ cwd: WORK }, false)
    const current = h.service.current()
    current.appendUser('第一句')
    current.appendAssistant('答一', '', [])
    current.appendUser('第二句')
    await waitForWritten(current.filePath)
    expect(h.service.rewind(current.filePath, 1)).toEqual({ ok: true })
    // 内存里的常驻会话不动（没有承接者），盘上追加了一条 rewind 记录。
    expect(h.service.current().messages).toHaveLength(3)
    expect(await waitForContent(current.filePath, '"type":"rewind"')).toContain('"type":"rewind"')
  })
})

describe('扫盘失败别动目录（2026-12-07）', () => {
  test('整个扫盘抛错时列表原样不动，只发一条通知', async () => {
    const h = boot({ cwd: WORK })
    const seeded = await persisted(WORK, ['一条会一直在的会话'])
    await h.service.refresh()
    const before = h.service.sessions.map((item) => item.id)
    expect(before).toContain(seeded)

    // 把会话根换成一个同名文件：readdirSync 抛 ENOTDIR，listSessions 整份失败。
    // 当前会话还没落盘（没开写入流），所以删这个目录不会撞上 Windows 的文件锁；
    // 前面用例造的会话都已 close。
    const root = core.sessionsRoot()
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    writeFileSync(root, 'not a directory', 'utf8')
    try {
      await h.service.refresh()
      // 一次读盘出错不等于所有会话都没了：行要原样在。
      expect(h.service.sessions.map((item) => item.id)).toEqual(before)
      expect(
        h.events.some((event) => event.name === 'dsc/notice' && String(event.payload).includes('会话列表读取失败')),
      ).toBe(true)
    } finally {
      rmSync(root, { force: true })
      mkdirSync(root, { recursive: true })
    }
  })
})
