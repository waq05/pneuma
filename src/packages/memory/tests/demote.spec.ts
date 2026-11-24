/**
 * M4 指针降级的包级单测（brief §9 的清单 + 复审 R1 的近失指针 + M5 的 wiki 指针三条，34 条）。
 *
 * 钉六类：
 *   1. `parsePointer` / `pointerText`：合法指针、首尾空白、wiki、缺摘要、缺分隔符、
 *      超长摘要、整行超 160 字、非法 slug 都覆盖；
 *   2. `writeNotesBody`：新建内容准确、同内容幂等、异内容拒绝、非法 slug 拒绝、写盘失败
 *      返回 ok:false（用「notes/ 这个路径上放了一个同名文件」稳定造失败，不用跳过）；
 *   3. `applyMemoryOperations` 的降级闸门：未到线、0 关闭、wiki、已是指针、正文 <200、
 *      摘要不在正文、同批重复 slug 全部整批拒，且**磁盘与 notes 一个字节都不动**；
 *   4. 近失指针（单破折号、大写 `Notes/`）拒收不丢原文，正文里正常的「详见 docs/xxx」不被误拒；
 *   5. 降级成功：格子变指针行、notes 是旧正文、回执有「已降级」、类型前缀不乱；
 *   6. M3 类型继承 bug 回归：嵌套条目按整条正文全等选中另一条时，类型取的是被选中那条；
 *      外加 `verifyCandidates` 的 `demote` 档（组 0、最长优先、0 = 关、冷却期同样适用）。
 *
 * 临时主目录隔离：所有文件都落 `mkdtempSync` 出来的 HOME，不碰真实 `~/.dsc`。
 *
 * @module @pneuma/memory/tests/demote
 */
import type { MemoryCell, MemoryTarget } from '@pneuma/runtime/contract.js'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { tempHome } from '../../../../tests/harness.js'

const home = tempHome('dsc-memory-demote-spec-')
/** 本文件用的 dsc 主目录：静态 import 已经执行完，动态 import 前必须先把环境指过去。 */
const previousDscHome = process.env.DSC_HOME
process.env.DSC_HOME = join(home.home, '.dsc')

type MemoryModule = typeof import('../memory.js')
type DemoteModule = typeof import('../memory-demote.js')
type VerifyModule = typeof import('../memory-verify.js')
type WikiModule = typeof import('../memory-wiki.js')

let memory: MemoryModule
let demote: DemoteModule
let verify: VerifyModule
let wiki: WikiModule

beforeAll(async () => {
  memory = await import('../memory.js')
  demote = await import('../memory-demote.js')
  verify = await import('../memory-verify.js')
  wiki = await import('../memory-wiki.js')
})

afterAll(() => {
  if (previousDscHome === undefined) delete process.env.DSC_HOME
  else process.env.DSC_HOME = previousDscHome
  home.restore()
})

const NOW = 1_700_000_000_000
const HOUR_MS = 60 * 60 * 1000

/** 每个用例一个独立工作目录：`lastKnown` 按文件路径记账，复用目录会被「外部改动」挡住写。 */
let cwdSeq = 0
function freshCwd(): string {
  cwdSeq += 1
  const dir = join(home.home, `cwd-${String(cwdSeq)}`)
  mkdirSync(dir, { recursive: true })
  return dir
}

/** 造一条 ≥200 字的长正文（降级有意义的最短长度以上）。 */
function longBody(seed: string): string {
  return `${seed}：${'细节'.repeat(120)}`
}

/** 把条目写进某一格的文件（走 memory.ts 自己的 joinEntries，格式与生产一致）。 */
function seedCell(target: MemoryTarget, cwd: string, entries: string[]): void {
  const file = memory.memoryFileOf(target, cwd)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, memory.joinEntries(entries), 'utf8')
}

/** 读某一格现在的条目（走生产的一份切分口径）。 */
function entriesOf(target: MemoryTarget, cwd: string): string[] {
  return memory.splitEntries(readFileSync(memory.memoryFileOf(target, cwd), 'utf8'))
}

/** 造一格现状（候选计算用，不碰盘）。 */
function cellView(target: MemoryTarget, entries: string[], used: number, limit: number): MemoryCell {
  return { target, filePath: join(home.home, `${target}.md`), entries, used, limit, missing: false, problem: '' }
}

/** 空核对台账。 */
function emptyVerify(): { entries: Record<string, never>; history: never[] } {
  return { entries: {}, history: [] }
}

// ── 1. 指针行解析与渲染 ──────────────────────────────────────────────────────

test('parsePointer：合法 notes 指针（首尾空白先 trim）', () => {
  const parsed = demote.parsePointer('  详见 notes/pnpm-构建口径.md —— 本仓库构建必须先跑 build 再跑 check \n')
  expect(parsed).toEqual({ kind: 'notes', slug: 'pnpm-构建口径', summary: '本仓库构建必须先跑 build 再跑 check' })
})

test('parsePointer：wiki 指针也认（kind = wiki，留给调用方拒）', () => {
  expect(demote.parsePointer('详见 wiki/release-口径.md —— 发布口径见这里')).toEqual({
    kind: 'wiki',
    slug: 'release-口径',
    summary: '发布口径见这里',
  })
})

test('parsePointer：缺摘要、缺 ——、多行、普通正文都不算指针', () => {
  expect(demote.parsePointer('详见 notes/a.md ——')).toBeNull()
  expect(demote.parsePointer('详见 notes/a.md 这里是摘要')).toBeNull()
  expect(demote.parsePointer('详见 notes/a.md')).toBeNull()
  expect(demote.parsePointer('详见 notes/a.md —— 第一行\n第二行')).toBeNull()
  expect(demote.parsePointer('这是一条普通事实正文')).toBeNull()
  expect(demote.parsePointer('')).toBeNull()
})

test('parsePointer：超长摘要与整行超 160 字都不算指针', () => {
  const tooLongSummary = '摘'.repeat(demote.DEMOTE_MAX_SUMMARY + 1)
  expect(demote.parsePointer(demote.pointerText('a', tooLongSummary))).toBeNull()
  // 摘要合规但整行超过 160 字：slug 拉长到 30 个字符
  const longSlug = 'a'.repeat(30)
  const line = demote.pointerText(longSlug, '摘'.repeat(demote.DEMOTE_MAX_SUMMARY))
  expect(line.length).toBeGreaterThan(demote.POINTER_MAX_CHARS)
  expect(demote.parsePointer(line)).toBeNull()
})

test('parsePointer：非法 slug（../、a/b、空格、前导点、空、超 64 字）都不算指针', () => {
  for (const slug of ['../escape', 'a/b', 'a b', '.hidden', '-lead', '', 'a'.repeat(65)]) {
    expect(demote.parsePointer(`详见 notes/${slug}.md —— 摘要`), `slug=${JSON.stringify(slug)} 不该被认成指针`).toBeNull()
  }
  expect(demote.isNotesSlug('pnpm-构建口径_2')).toBe(true)
})

test('pointerText 与 parsePointer 往返一致', () => {
  const summary = '本仓库构建必须先跑 build 再跑 check'
  const line = demote.pointerText('build-order', summary)
  expect(line).toBe('详见 notes/build-order.md —— 本仓库构建必须先跑 build 再跑 check')
  expect(demote.parsePointer(line)).toEqual({ kind: 'notes', slug: 'build-order', summary })
})

// ── 2. notes 文件写入 ────────────────────────────────────────────────────────

test('writeNotesBody：新建文件，内容就是旧正文', () => {
  const body = longBody('新建笔记')
  const result = demote.writeNotesBody('w-new', body)
  expect(result.ok).toBe(true)
  expect(result.path).toBe(demote.notesFileOf('w-new'))
  expect(readFileSync(demote.notesFileOf('w-new'), 'utf8')).toBe(`${body}\n`)
})

test('writeNotesBody：同内容幂等成功，不重复写', () => {
  const body = longBody('幂等笔记')
  const first = demote.writeNotesBody('w-idem', body)
  const second = demote.writeNotesBody('w-idem', `${body}\n\n`)
  expect(first.ok).toBe(true)
  expect(second.ok).toBe(true)
  expect(readFileSync(demote.notesFileOf('w-idem'), 'utf8')).toBe(`${body}\n`)
})

test('writeNotesBody：同一个 slug 已有别的内容就拒绝，绝不覆盖', () => {
  demote.writeNotesBody('w-busy', '有人手改过的旧正文')
  const result = demote.writeNotesBody('w-busy', '这次想写的新正文')
  expect(result.ok).toBe(false)
  expect(result.error).toContain('绝不覆盖')
  expect(readFileSync(demote.notesFileOf('w-busy'), 'utf8')).toBe('有人手改过的旧正文\n')
})

test('writeNotesBody：非法 slug 直接拒（不生成文件）', () => {
  for (const slug of ['../escape', 'a/b', 'a b', '.hidden']) {
    const result = demote.writeNotesBody(slug, '正文')
    expect(result.ok, `slug=${JSON.stringify(slug)} 应被拒`).toBe(false)
  }
})

test('writeNotesBody：写盘失败返回 ok:false 与可读原因（notes/ 路径被同名文件占住）', () => {
  const notes = demote.notesDir()
  mkdirSync(dirname(notes), { recursive: true })
  // 前面几条用例已经建出 notes/ 目录：先挪走，再用「同名文件占住 notes/ 这个路径」稳定造失败。
  rmSync(notes, { recursive: true, force: true })
  writeFileSync(notes, '占位文件：让 notes/ 目录建不出来', 'utf8')
  try {
    const result = demote.writeNotesBody('w-fail', '正文')
    expect(result.ok).toBe(false)
    expect(result.error).toBeTruthy()
  } finally {
    rmSync(notes, { force: true })
  }
})

// ── 3. applyMemoryOperations：降级闸门 ───────────────────────────────────────

test('低于降级线：整批拒，格子与 notes 都不动', () => {
  const cwd = freshCwd()
  const body = longBody('没到线')
  seedCell('workspace', cwd, [body])
  const before = readFileSync(memory.memoryFileOf('workspace', cwd), 'utf8')
  const result = memory.applyMemoryOperations(
    [{ target: 'workspace', action: 'replace', oldText: body, content: demote.pointerText('below-line', body.slice(0, 10)) }],
    cwd,
    { limits: { workspace: 2200 } },
  )
  expect(result.ok).toBe(false)
  expect(result.error).toContain('还没到降级线')
  expect(readFileSync(memory.memoryFileOf('workspace', cwd), 'utf8')).toBe(before)
  expect(existsSync(demote.notesFileOf('below-line'))).toBe(false)
})

test('到达降级线且摘要取自正文：格子变指针行、notes 是旧正文、回执有「已降级」', () => {
  const cwd = freshCwd()
  const body = '构'.repeat(280)
  seedCell('workspace', cwd, [body])
  const summary = body.slice(0, 20)
  const line = demote.pointerText('at-line', summary)
  const result = memory.applyMemoryOperations(
    [{ target: 'workspace', action: 'replace', oldText: body, content: line }],
    cwd,
    { limits: { workspace: 300 } },
  )
  expect(result.ok).toBe(true)
  expect(entriesOf('workspace', cwd)).toEqual([line])
  expect(readFileSync(demote.notesFileOf('at-line'), 'utf8')).toBe(`${body}\n`)
  expect(result.notes.join('')).toContain('已降级成指针')
  expect(result.notes.join('')).toContain('notes/at-line.md')
})

test('摘要不在旧正文里：拒，notes 不创建', () => {
  const cwd = freshCwd()
  const body = '构'.repeat(280)
  seedCell('workspace', cwd, [body])
  const result = memory.applyMemoryOperations(
    [{ target: 'workspace', action: 'replace', oldText: body, content: demote.pointerText('bad-summary', '这句话原文里根本没有') }],
    cwd,
    { limits: { workspace: 300 } },
  )
  expect(result.ok).toBe(false)
  expect(result.error).toContain('原样取自')
  expect(entriesOf('workspace', cwd)).toEqual([body])
  expect(existsSync(demote.notesFileOf('bad-summary'))).toBe(false)
})

test('wiki 指针：页面不存在就拒，回执给「先建页」或改用 notes/', () => {
  const cwd = freshCwd()
  const body = longBody('wiki 缺页')
  seedCell('workspace', cwd, [body])
  const before = readFileSync(memory.memoryFileOf('workspace', cwd), 'utf8')
  const result = memory.applyMemoryOperations(
    [{ target: 'workspace', action: 'replace', oldText: body, content: '详见 wiki/not-built.md —— 摘要句子' }],
    cwd,
    { limits: { workspace: 300 } },
  )
  expect(result.ok).toBe(false)
  expect(result.error).toContain('还不存在')
  expect(result.error).toContain('notes/')
  expect(readFileSync(memory.memoryFileOf('workspace', cwd), 'utf8')).toBe(before)
  expect(existsSync(wiki.wikiFileOf(cwd, 'not-built'))).toBe(false)
})

test('wiki 指针：页面已建好时允许降级（指针落地、页面不变、旧正文进 notes/）', () => {
  const cwd = freshCwd()
  // 280/300 ≈ 93%，过了默认 90% 的降级线。
  const body = '构'.repeat(280)
  seedCell('workspace', cwd, [body])
  const summary = body.slice(0, 20)
  const built = wiki.writeWikiPage(
    cwd,
    { slug: 'built-page', title: '已建页', summary: '一句话摘要', sources: ['a.ts', 'b.ts'], body: '结论正文' },
    { maxPages: 200, totalBytes: 524_288, maxPageBytes: 8192 },
    NOW,
  )
  expect(built.ok, `建页应当成功：${built.error ?? ''}`).toBe(true)
  const pageBefore = readFileSync(wiki.wikiFileOf(cwd, 'built-page'), 'utf8')
  const line = `详见 wiki/built-page.md —— ${summary}`
  const result = memory.applyMemoryOperations(
    [{ target: 'workspace', action: 'replace', oldText: body, content: line }],
    cwd,
    { limits: { workspace: 300 } },
  )
  expect(result.ok, `页面存在时应当允许降级：${result.error ?? ''}`).toBe(true)
  expect(entriesOf('workspace', cwd)).toEqual([line])
  expect(demote.parsePointer(line)).toEqual({ kind: 'wiki', slug: 'built-page', summary })
  // 旧正文仍备份进 notes/（D7：不复用 wiki 页正文，安全优先）；wiki 页一个字节都不动。
  expect(readFileSync(demote.notesFileOf('built-page'), 'utf8')).toBe(`${body}\n`)
  expect(readFileSync(wiki.wikiFileOf(cwd, 'built-page'), 'utf8')).toBe(pageBefore)
  expect(result.notes.join('')).toContain('已降级成指针')
})

test('大小写不一致的 wiki 指针：按精确 slug 判不存在（测试 P3）', () => {
  // 只在大小写不敏感的文件系统（Windows/macOS）上有意义；Linux 上先探一下，跳过。
  const probe = join(home.home, 'case-probe')
  mkdirSync(probe, { recursive: true })
  writeFileSync(join(probe, 'Probe.tmp'), 'x')
  const insensitive = existsSync(join(probe, 'probe.tmp'))
  if (!insensitive) return

  const cwd = freshCwd()
  const body = '构'.repeat(280)
  seedCell('workspace', cwd, [body])
  const summary = body.slice(0, 20)
  const built = wiki.writeWikiPage(
    cwd,
    { slug: 'CasePage', title: '大写页', summary: '一句话摘要', sources: ['a.ts', 'b.ts'], body: '结论正文' },
    { maxPages: 200, totalBytes: 524_288, maxPageBytes: 8192 },
    NOW,
  )
  expect(built.ok, `建页应当成功：${built.error ?? ''}`).toBe(true)
  const before = readFileSync(memory.memoryFileOf('workspace', cwd), 'utf8')
  const result = memory.applyMemoryOperations(
    [{ target: 'workspace', action: 'replace', oldText: body, content: `详见 wiki/casepage.md —— ${summary}` }],
    cwd,
    { limits: { workspace: 300 } },
  )
  // 页内 slug 是 `CasePage`，`wiki/casepage.md` 读不出来：不能放行成死指针。
  expect(result.ok).toBe(false)
  expect(result.error).toContain('还不存在')
  expect(readFileSync(memory.memoryFileOf('workspace', cwd), 'utf8')).toBe(before)
  expect(existsSync(demote.notesFileOf('casepage'))).toBe(false)
})

test('旧条目已经是指针：拒，避免指针指向指针', () => {
  const cwd = freshCwd()
  const existing = '详见 notes/already.md —— 摘要句子'
  seedCell('workspace', cwd, [existing])
  const result = memory.applyMemoryOperations(
    [{ target: 'workspace', action: 'replace', oldText: existing, content: demote.pointerText('again', '摘要句子') }],
    cwd,
    { limits: { workspace: 30 } },
  )
  expect(result.ok).toBe(false)
  expect(result.error).toContain('已经是指针')
})

test('demoteAtPercent = 0：降级关着，指针形式的 replace 一律拒', () => {
  const cwd = freshCwd()
  const body = longBody('关掉降级')
  seedCell('workspace', cwd, [body])
  const result = memory.applyMemoryOperations(
    [{ target: 'workspace', action: 'replace', oldText: body, content: demote.pointerText('off', body.slice(0, 10)) }],
    cwd,
    { limits: { workspace: 300 }, demoteAtPercent: 0 },
  )
  expect(result.ok).toBe(false)
  expect(result.error).toContain('关着')
  expect(entriesOf('workspace', cwd)).toEqual([body])
})

test('正文不足 200 字：拒，降级省不下额度', () => {
  const cwd = freshCwd()
  const body = '短'.repeat(100)
  seedCell('workspace', cwd, [body])
  const result = memory.applyMemoryOperations(
    [{ target: 'workspace', action: 'replace', oldText: body, content: demote.pointerText('short-body', body.slice(0, 10)) }],
    cwd,
    { limits: { workspace: 105 } },
  )
  expect(result.ok).toBe(false)
  expect(result.error).toContain('只有 100 字')
})

test('同批两处指向同一个 notes 文件：整批拒，一条都不降级', () => {
  const cwd = freshCwd()
  const first = longBody('第一条长正文')
  const second = longBody('第二条长正文')
  seedCell('workspace', cwd, [first, second])
  const before = readFileSync(memory.memoryFileOf('workspace', cwd), 'utf8')
  const result = memory.applyMemoryOperations(
    [
      { target: 'workspace', action: 'replace', oldText: first, content: demote.pointerText('dup-notes', first.slice(0, 12)) },
      { target: 'workspace', action: 'replace', oldText: second, content: demote.pointerText('dup-notes', second.slice(0, 12)) },
    ],
    cwd,
    { limits: { workspace: 520 } },
  )
  expect(result.ok).toBe(false)
  expect(result.error).toContain('两处都指向 notes/dup-notes.md')
  expect(readFileSync(memory.memoryFileOf('workspace', cwd), 'utf8')).toBe(before)
  expect(existsSync(demote.notesFileOf('dup-notes'))).toBe(false)
})

test('同批两处指向同一个 wiki 页：回执按 wiki/ 目录说清楚（S9）', () => {
  const cwd = freshCwd()
  const first = longBody('第一条长正文')
  const second = longBody('第二条长正文')
  seedCell('workspace', cwd, [first, second])
  const built = wiki.writeWikiPage(
    cwd,
    { slug: 'dup-wiki', title: '重复页', summary: '摘要', sources: ['a.ts', 'b.ts'], body: '正文' },
    { maxPages: 200, totalBytes: 524_288, maxPageBytes: 8192 },
    NOW,
  )
  expect(built.ok, `建页应当成功：${built.error ?? ''}`).toBe(true)
  const before = readFileSync(memory.memoryFileOf('workspace', cwd), 'utf8')
  const result = memory.applyMemoryOperations(
    [
      { target: 'workspace', action: 'replace', oldText: first, content: `详见 wiki/dup-wiki.md —— ${first.slice(0, 12)}` },
      { target: 'workspace', action: 'replace', oldText: second, content: `详见 wiki/dup-wiki.md —— ${second.slice(0, 12)}` },
    ],
    cwd,
    { limits: { workspace: 520 } },
  )
  expect(result.ok).toBe(false)
  expect(result.error).toContain('两处都指向 wiki/dup-wiki.md')
  expect(readFileSync(memory.memoryFileOf('workspace', cwd), 'utf8')).toBe(before)
})

test('近失指针（单破折号）：拒收，磁盘与 notes 都不动，原文不丢', () => {
  const cwd = freshCwd()
  const body = longBody('近失单破折号')
  seedCell('workspace', cwd, [body])
  const before = readFileSync(memory.memoryFileOf('workspace', cwd), 'utf8')
  // 单个 U+2014：看着像指针，但不是 `——`，parsePointer 返回 null。
  const nearMiss = `详见 notes/near-dash.md — ${body.slice(0, 10)}`
  expect(demote.parsePointer(nearMiss)).toBeNull()
  const result = memory.applyMemoryOperations(
    [{ target: 'workspace', action: 'replace', oldText: body, content: nearMiss }],
    cwd,
  )
  expect(result.ok).toBe(false)
  expect(result.error).toContain('格式没对上')
  expect(readFileSync(memory.memoryFileOf('workspace', cwd), 'utf8')).toBe(before)
  expect(existsSync(demote.notesFileOf('near-dash'))).toBe(false)
})

test('近失指针（大写 Notes/）：拒收，磁盘与 notes 都不动', () => {
  const cwd = freshCwd()
  const body = longBody('近失大写目录')
  seedCell('workspace', cwd, [body])
  const before = readFileSync(memory.memoryFileOf('workspace', cwd), 'utf8')
  const nearMiss = `详见 Notes/near-upper.md —— ${body.slice(0, 10)}`
  expect(demote.parsePointer(nearMiss)).toBeNull()
  const result = memory.applyMemoryOperations(
    [{ target: 'workspace', action: 'replace', oldText: body, content: nearMiss }],
    cwd,
  )
  expect(result.ok).toBe(false)
  expect(result.error).toContain('格式没对上')
  expect(readFileSync(memory.memoryFileOf('workspace', cwd), 'utf8')).toBe(before)
  expect(existsSync(demote.notesFileOf('near-upper'))).toBe(false)
})

test('正向：正文里出现「详见 docs/xxx」不算近失，照常改写', () => {
  // 以「详见」开头但指向 docs/（不是 notes/ 或 wiki/）：普通正文，不该被近失守卫误拒。
  const cwdA = freshCwd()
  seedCell('workspace', cwdA, ['旧发布口径'])
  const resultA = memory.applyMemoryOperations(
    [{ target: 'workspace', action: 'replace', oldText: '旧发布口径', content: '详见 docs/release.md 的发布口径说明' }],
    cwdA,
  )
  expect(resultA.ok).toBe(true)
  expect(entriesOf('workspace', cwdA)).toEqual(['详见 docs/release.md 的发布口径说明'])
  // 句中出现的「详见 docs/xxx」更不该被误拒。
  const cwdB = freshCwd()
  seedCell('workspace', cwdB, ['旧发布口径'])
  const resultB = memory.applyMemoryOperations(
    [{ target: 'workspace', action: 'replace', oldText: '旧发布口径', content: '发布口径详见 docs/release.md 第 3 节' }],
    cwdB,
  )
  expect(resultB.ok).toBe(true)
  expect(entriesOf('workspace', cwdB)).toEqual(['发布口径详见 docs/release.md 第 3 节'])
})

// ── 4. 降级后的类型与 idempotency ─────────────────────────────────────────────

test('类型继承：feedback 条目降级后仍带 [feedback] 前缀', () => {
  const cwd = freshCwd()
  const body = longBody('反馈正文')
  seedCell('workspace', cwd, [`[feedback] ${body}`])
  const line = demote.pointerText('keep-type', body.slice(0, 10))
  const result = memory.applyMemoryOperations(
    [{ target: 'workspace', action: 'replace', oldText: body, content: line }],
    cwd,
    { limits: { workspace: 260 } },
  )
  expect(result.ok).toBe(true)
  const entries = entriesOf('workspace', cwd)
  expect(entries).toEqual([`[feedback] ${line}`])
  expect(memory.entryType(entries[0] as string)).toBe('feedback')
  // notes 里存的是去前缀的正文，不带类型标记
  expect(readFileSync(demote.notesFileOf('keep-type'), 'utf8')).toBe(`${body}\n`)
})

test('M3 类型继承回归：长 fact 在前、短 feedback 的整条正文被 replace 后仍取 feedback', () => {
  const cwd = freshCwd()
  const shortFeedback = '[feedback] 构建口径短条'
  // 长条是 fact，且正文里包含短条的正文：hits 有两条，按整条正文全等只能选中短条。
  const longFact = '本仓库构建口径短条是先 build 再 check，细节见 docs'
  seedCell('workspace', cwd, [longFact, shortFeedback])
  const before = entriesOf('workspace', cwd)
  expect(before[1]).toBe(shortFeedback)
  const result = memory.applyMemoryOperations(
    [{ target: 'workspace', action: 'replace', oldText: '构建口径短条', content: '改成新的构建口径' }],
    cwd,
  )
  expect(result.ok).toBe(true)
  const after = entriesOf('workspace', cwd)
  // 旧实现取 entryType(hits[0]) = 长条 fact，会把这条反馈降级成事实（M3 遗留 bug）。
  expect(after[1]).toBe('[feedback] 改成新的构建口径')
  expect(after[0]).toBe(longFact)
})

test('M3 类型继承回归：长 fact 整条正文被 replace 后仍是 fact', () => {
  const cwd = freshCwd()
  const shortFeedback = '[feedback] 构建口径短条'
  const longFact = '本仓库构建口径短条是先 build 再 check，细节见 docs'
  seedCell('workspace', cwd, [longFact, shortFeedback])
  const result = memory.applyMemoryOperations(
    [{ target: 'workspace', action: 'replace', oldText: longFact, content: '另一条事实' }],
    cwd,
  )
  expect(result.ok).toBe(true)
  expect(entriesOf('workspace', cwd)).toEqual(['另一条事实', shortFeedback])
})

test('notes 写失败：整批不写格子，不留「指针在、正文没了」', () => {
  const cwd = freshCwd()
  const body = '构'.repeat(280)
  seedCell('workspace', cwd, [body])
  const before = readFileSync(memory.memoryFileOf('workspace', cwd), 'utf8')
  const notes = demote.notesDir()
  rmSync(notes, { recursive: true, force: true })
  writeFileSync(notes, '占位文件：让 notes/ 目录建不出来', 'utf8')
  try {
    const line = demote.pointerText('notes-fail', body.slice(0, 10))
    const result = memory.applyMemoryOperations(
      [{ target: 'workspace', action: 'replace', oldText: body, content: line }],
      cwd,
      { limits: { workspace: 300 } },
    )
    expect(result.ok).toBe(false)
    expect(result.error).toContain('没能降级成指针')
    // 先把正文落好再写指针：notes 失败时格子必须原样，不能只剩一行指向空文件的指针。
    expect(readFileSync(memory.memoryFileOf('workspace', cwd), 'utf8')).toBe(before)
  } finally {
    rmSync(notes, { force: true })
  }
})

// ── 5. verifyCandidates 的 demote 档 ────────────────────────────────────────

test('demote 候选排在最前：额度到线、正文够长的条目先降级', () => {
  const long = 'L'.repeat(250)
  const rows = verify.verifyCandidates({
    cells: [cellView('workspace', ['老事实', long], 1000, 1000)],
    usage: {},
    origins: {},
    verified: emptyVerify(),
    pruneAfterDays: 60,
    demoteAtPercent: 90,
    now: NOW,
  })
  expect(rows.map((row) => row.reason)).toEqual(['demote', 'stale'])
  expect(rows[0]?.text).toBe(long)
})

test('demote 组内按正文长度降序：先降最长的', () => {
  const medium = 'M'.repeat(240)
  const longest = 'X'.repeat(320)
  const rows = verify.verifyCandidates({
    cells: [cellView('global', [medium, longest], 900, 1000)],
    usage: {},
    origins: {},
    verified: emptyVerify(),
    pruneAfterDays: 60,
    demoteAtPercent: 90,
    now: NOW,
  })
  expect(rows.every((row) => row.reason === 'demote')).toBe(true)
  expect(rows.map((row) => row.text)).toEqual([longest, medium])
})

test('demote 的三个前提：0 = 关、正文不足 200 字、已经是指针都不给', () => {
  const long = 'L'.repeat(250)
  const pointerLine = demote.pointerText('already-candidate', '摘要句子')
  const disabled = verify.verifyCandidates({
    cells: [cellView('workspace', [long], 1000, 1000)],
    usage: {},
    origins: {},
    verified: emptyVerify(),
    pruneAfterDays: 60,
    demoteAtPercent: 0,
    now: NOW,
  })
  expect(disabled.some((row) => row.reason === 'demote')).toBe(false)
  const rows = verify.verifyCandidates({
    cells: [cellView('workspace', ['短正文', pointerLine, long], 1000, 1000)],
    usage: {},
    origins: {},
    verified: emptyVerify(),
    pruneAfterDays: 60,
    demoteAtPercent: 90,
    now: NOW,
  })
  expect(rows.filter((row) => row.reason === 'demote').map((row) => row.text)).toEqual([long])
})

test('demote 同样吃冷却期：7 天内核对过的条目这一轮不再给', () => {
  const long = 'L'.repeat(250)
  const key = memory.entryUsageKey('workspace', long)
  const rows = verify.verifyCandidates({
    cells: [cellView('workspace', [long], 1000, 1000)],
    usage: {},
    origins: {},
    verified: { entries: { [key]: { at: NOW - HOUR_MS, verdict: 'confirmed', sessionId: 'dream-1', target: 'workspace' } }, history: [] },
    pruneAfterDays: 60,
    demoteAtPercent: 90,
    now: NOW,
  })
  expect(rows).toEqual([])
})

test('demote 候选的 text 去类型前缀、type 保留原类型', () => {
  const body = 'F'.repeat(250)
  const rows = verify.verifyCandidates({
    cells: [cellView('user', [`[feedback] ${body}`], 1000, 1000)],
    usage: {},
    origins: {},
    verified: emptyVerify(),
    pruneAfterDays: 60,
    demoteAtPercent: 90,
    now: NOW,
  })
  expect(rows[0]?.reason).toBe('demote')
  expect(rows[0]?.type).toBe('feedback')
  expect(rows[0]?.text).toBe(body)
})
