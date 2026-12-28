/**
 * M5 知识库存储层（`memory-wiki.ts`）的包级单测：覆盖 brief §9 的 10 组 + 审查回归，50 条。
 *
 * 钉这些事：
 *   1. `renderWikiPage` / `parseWikiPage` 往返一致（中文 slug、行内 links、块状 sources、CRLF）；
 *   2. 坏页（缺字段、front matter 不闭合、来源 <2、slug 非法）读到时返回 `null`；
 *   3. `validateWikiInput` 的每条拒收（单源、重复来源、非法/自指链接、超长、空正文、
 *      正文里的 `---`、来源超长）；
 *   4. `writeWikiPage`：新建 / 覆盖 / 外部手改被拒 / read 后恢复 / 手放文件被拒 /
 *      写盘失败，且**拒收时磁盘与索引一个字节都不动**；
 *   5. 三道刹车：单页字节、页数、总字节（超了整页不写、回吐 ≤3 个候选）、死链；
 *   6. `rebuildWikiIndex`：格式、按读次数降序、坏页跳过、原子写；
 *   7. `readWikiIndexLines`：截断（含省略行）、缺失文件、未超限；
 *   8. `archiveWikiPage`：只移不删、索引与台账摘掉、重复归档 / 不存在回执；
 *   9. 台账：坏 `.wiki.json` 容错、`bumpWikiRead` 计数与时刻、超上限淘汰最久未读；
 *  10. `wikiStatOf` 的六项读数；外加一条钉死「`workspaceKey` 与 `memory.ts` 同口径」。
 *
 * ## 隔离怎么做
 *
 * `core/path-policy.ts` 的 `DSC_HOME` 是模块顶层常量，一旦被静态 import 就按老 HOME 算死。
 * 所以文件级 `tempHome()` 先建临时主目录、把 `DSC_HOME` 指过去，再在 `beforeAll` 里**动态
 * import** 被测模块；每个用例一个独立 `cwd` 子目录（`workspaceKey` 不同 → 知识库目录不同），
 * `afterEach` 把该用例的 cwd 与 `<临时 HOME>/memory/wiki/<键>` 一起删掉。真实 `~/.dsc` 不碰。
 *
 * @module @pneuma/memory/tests/wiki
 */
import type { WikiPageInput } from '@pneuma/runtime/contract.js'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import { tempHome } from '../../../../tests/harness.js'

const home = tempHome('dsc-memory-wiki-spec-')
const previousDscHome = process.env.DSC_HOME
// 必须在任何会加载 `core/path-policy.ts` 的模块被 import 之前设置（见文件头）。
process.env.DSC_HOME = join(home.home, '.dsc')

type WikiModule = typeof import('../memory-wiki.js')
type MemoryModule = typeof import('../memory.js')

let wiki: WikiModule
let memory: MemoryModule

beforeAll(async () => {
  wiki = await import('../memory-wiki.js')
  memory = await import('../memory.js')
})

afterAll(() => {
  if (previousDscHome === undefined) delete process.env.DSC_HOME
  else process.env.DSC_HOME = previousDscHome
  home.restore()
})

/** 本次用例的工作目录与序号：每个用例一套独立的 knowledge base。 */
let cwd = ''
let cwdSeq = 0

beforeEach(() => {
  cwdSeq += 1
  cwd = join(home.home, `cwd-${String(cwdSeq)}`)
  mkdirSync(cwd, { recursive: true })
})

afterEach(() => {
  // 先删知识库目录再删 cwd：两者都在本次的临时 HOME / cwd 下，不碰真实目录。
  rmSync(wiki.wikiDirOf(cwd), { recursive: true, force: true })
  rmSync(cwd, { recursive: true, force: true })
})

/** 默认三道刹车（与配置默认值一致）。 */
const LIMITS = { maxPages: 200, totalBytes: 524_288, maxPageBytes: 8192 }

/** 写页用的假时钟：UTC 日期是 2023-11-14。 */
const NOW = 1_700_000_000_000
const DAY_MS = 24 * 60 * 60 * 1000

/** 一份合法页面输入；各用例按需覆盖单个字段。 */
function input(overrides: Partial<WikiPageInput> = {}): WikiPageInput {
  return {
    slug: 'pnpm-构建口径',
    title: '本仓库的构建与检查口径',
    summary: '构建与检查的先后顺序',
    sources: ['package.json', 'docs/development.md:40-52'],
    links: [],
    body: '## 结论\n先 pnpm run build，再跑检查。',
    ...overrides,
  }
}

function sha16(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16)
}

/** 递归读一棵目录：相对路径 → 文件原文；目录不存在返回 `{}`。 */
function snapshotOf(dir: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (current: string, prefix: string): void => {
    let entries
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      const absolute = join(current, entry.name)
      if (entry.isDirectory()) walk(absolute, relative)
      else out[relative] = readFileSync(absolute, 'utf8')
    }
  }
  walk(dir, '')
  return out
}

/** 写一页并断言成功（setup 用，失败时用例直接红在调用点）。 */
function writeOk(page: WikiPageInput, limits = LIMITS, now = NOW): void {
  const result = wiki.writeWikiPage(cwd, page, limits, now)
  expect(result.error ?? '').toBe('')
  expect(result.ok).toBe(true)
}

/** 读索引原文（不存在返回空串）。 */
function indexRaw(): string {
  try {
    return readFileSync(wiki.wikiIndexFileOf(cwd), 'utf8')
  } catch {
    return ''
  }
}

// ── 1. 渲染与解析往返 ────────────────────────────────────────────────────────

describe('renderWikiPage / parseWikiPage 往返', () => {
  test('中文 slug、行内 links、块状 sources：往返字段一致', () => {
    const page = input({ links: ['tsconfig-分项目', 'pnpm-工作区'] })
    const raw = wiki.renderWikiPage(page, '2026-11-24')
    const parsed = wiki.parseWikiPage(raw)
    expect(parsed).not.toBeNull()
    expect(parsed?.meta.slug).toBe(page.slug)
    expect(parsed?.meta.title).toBe(page.title)
    expect(parsed?.meta.summary).toBe(page.summary)
    expect(parsed?.meta.sources).toEqual(page.sources)
    expect(parsed?.meta.links).toEqual(page.links)
    expect(parsed?.meta.updated).toBe('2026-11-24')
    expect(parsed?.meta.bytes).toBe(Buffer.byteLength(raw, 'utf8'))
    expect(parsed?.body).toBe(page.body.trim())
  })

  test('CRLF 输入解析结果与 LF 相同（正文与头部都不丢）', () => {
    const raw = wiki.renderWikiPage(input(), '2026-11-24')
    const crlf = raw.replace(/\n/gu, '\r\n')
    const fromLf = wiki.parseWikiPage(raw)
    const fromCrlf = wiki.parseWikiPage(crlf)
    // 字节数按传入的原文算：CRLF 版本来就更大，这正是「整页字节」该有的含义，单独比。
    expect(fromCrlf?.meta.bytes).toBe(Buffer.byteLength(crlf, 'utf8'))
    expect({ ...fromCrlf?.meta, bytes: 0 }).toEqual({ ...fromLf?.meta, bytes: 0 })
    expect(fromCrlf?.body).toBe(fromLf?.body)
  })

  test('手写块状列表（sources 与 links 都分段写）也能解析', () => {
    const raw = [
      '---',
      'slug: 手写页',
      'title: 手写出来的一页',
      'summary: 看看解析器认不认块状列表',
      'sources:',
      '  - package.json',
      '  - docs/development.md:40',
      'links:',
      '  - pnpm-工作区',
      'updated: 2026-11-24',
      '---',
      '正文第一行。',
      '',
    ].join('\n')
    const parsed = wiki.parseWikiPage(raw)
    expect(parsed?.meta.sources).toEqual(['package.json', 'docs/development.md:40'])
    expect(parsed?.meta.links).toEqual(['pnpm-工作区'])
    expect(parsed?.body).toBe('正文第一行。')
  })

  test('空 links 渲染成 links: []，解析回空数组', () => {
    const raw = wiki.renderWikiPage(input({ links: undefined }), '2026-11-24')
    expect(raw).toContain('links: []')
    expect(wiki.parseWikiPage(raw)?.meta.links).toEqual([])
  })
})

// ── 2. 坏页 ──────────────────────────────────────────────────────────────────

describe('parseWikiPage 坏页拒收', () => {
  /** 把合法页的某一行删掉，造出坏页。 */
  function withoutLine(raw: string, needle: string): string {
    return raw
      .split('\n')
      .filter((line) => !line.startsWith(needle))
      .join('\n')
  }

  test('缺 slug → null', () => {
    const raw = withoutLine(wiki.renderWikiPage(input(), '2026-11-24'), 'slug:')
    expect(wiki.parseWikiPage(raw)).toBeNull()
  })

  test('缺 title → null', () => {
    const raw = withoutLine(wiki.renderWikiPage(input(), '2026-11-24'), 'title:')
    expect(wiki.parseWikiPage(raw)).toBeNull()
  })

  test('缺 summary → null', () => {
    const raw = withoutLine(wiki.renderWikiPage(input(), '2026-11-24'), 'summary:')
    expect(wiki.parseWikiPage(raw)).toBeNull()
  })

  test('front matter 不闭合 → null', () => {
    const raw = wiki.renderWikiPage(input(), '2026-11-24').replace(/\n---\n/u, '\n')
    expect(wiki.parseWikiPage(raw)).toBeNull()
  })

  test('sources 只有 1 个 → null（单源不建页同一条规矩）', () => {
    const raw = wiki.renderWikiPage(input({ sources: ['package.json'] }), '2026-11-24')
    expect(wiki.parseWikiPage(raw)).toBeNull()
  })

  test('slug 非法（带斜杠 / 点） → null', () => {
    for (const slug of ['a/b', '../逃逸', '带 空格']) {
      const raw = wiki.renderWikiPage(input({ slug }), '2026-11-24')
      expect(wiki.parseWikiPage(raw)).toBeNull()
    }
  })

  test('没有 front matter / 出现认不出的行 → null', () => {
    expect(wiki.parseWikiPage('就是一段普通 Markdown，没有头部。')).toBeNull()
    const raw = wiki.renderWikiPage(input(), '2026-11-24').replace('title:', 'title 错了:')
    expect(wiki.parseWikiPage(raw)).toBeNull()
  })
})

// ── 3. 结构校验（每条都验「盘上没变」）──────────────────────────────────────

describe('validateWikiInput / writeWikiPage 结构拒收', () => {
  /** 输入不合法时 writeWikiPage 必须整页不写：目录都不该被建出来。 */
  function expectRejected(page: WikiPageInput, keyword: string): void {
    const before = snapshotOf(wiki.wikiDirOf(cwd))
    const result = wiki.writeWikiPage(cwd, page, LIMITS, NOW)
    expect(result.ok).toBe(false)
    expect(result.error ?? '').toContain(keyword)
    expect(snapshotOf(wiki.wikiDirOf(cwd))).toEqual(before)
    expect(existsSync(wiki.wikiFileOf(cwd, page.slug))).toBe(false)
  }

  test('合法输入校验通过（返回空串）', () => {
    expect(wiki.validateWikiInput(input())).toBe('')
  })

  test('单源 → 拒，回执说明「单个事实写进记忆格」', () => {
    expectRejected(input({ sources: ['package.json'] }), '单个事实写进记忆格')
  })

  test('重复来源去重后只剩 1 个 → 拒', () => {
    expectRejected(input({ sources: ['package.json', 'package.json'] }), '只有一个来源')
  })

  test('links 里出现非法 slug → 拒', () => {
    expectRejected(input({ links: ['a/b'] }), '不是合法 slug')
  })

  test('links 指向自己 → 拒', () => {
    expectRejected(input({ links: ['pnpm-构建口径'] }), '不许指向自己')
  })

  test('title 超长 → 拒', () => {
    expectRejected(input({ title: 't'.repeat(wiki.WIKI_MAX_TITLE + 1) }), 'title 太长')
  })

  test('summary 超长 → 拒', () => {
    expectRejected(input({ summary: 's'.repeat(wiki.WIKI_MAX_SUMMARY + 1) }), 'summary 太长')
  })

  test('正文为空 → 拒', () => {
    expectRejected(input({ body: '   \n  ' }), '正文是空的')
  })

  test('正文出现以 --- 开头的行 → 拒', () => {
    expectRejected(input({ body: '开头没问题。\n---\n这行会撞 front matter。' }), '不许出现以 --- 开头')
  })

  test('单个来源超长 → 拒', () => {
    expectRejected(input({ sources: ['x'.repeat(wiki.WIKI_MAX_SOURCE_CHARS + 1), 'package.json'] }), '来源太长')
  })

  test('死链（links 指向不存在的页）→ 拒，目录不变', () => {
    expectRejected(input({ links: ['还不存在的页'] }), '还不存在')
  })
})

// ── 4. 写页：新建 / 覆盖 / 外部改动 / 写盘失败 ───────────────────────────────

describe('writeWikiPage', () => {
  test('新建成功：文件在、字节对、台账 hash 对、索引已生成', () => {
    const result = wiki.writeWikiPage(cwd, input(), LIMITS, NOW)
    expect(result.ok).toBe(true)
    const file = wiki.wikiFileOf(cwd, 'pnpm-构建口径')
    const raw = readFileSync(file, 'utf8')
    expect(result.page?.bytes).toBe(Buffer.byteLength(raw, 'utf8'))
    expect(result.page?.updated).toBe('2023-11-14')
    expect(result.notes).toContain('已写页')
    const ledger = wiki.readWikiLedger(cwd)
    expect(ledger.entries['pnpm-构建口径']?.hash).toBe(sha16(raw))
    expect(ledger.entries['pnpm-构建口径']?.bytes).toBe(Buffer.byteLength(raw, 'utf8'))
    expect(ledger.entries['pnpm-构建口径']?.reads).toBe(0)
    expect(wiki.readWikiIndexLines(cwd, 30)).toHaveLength(1)
  })

  test('再写同 slug：覆盖成功、updated 变、读次数保留', () => {
    writeOk(input())
    wiki.bumpWikiRead(cwd, 'pnpm-构建口径', NOW)
    const result = wiki.writeWikiPage(
      cwd,
      input({ body: '## 结论\n改成新的结论，还是先 build。' }),
      LIMITS,
      NOW + DAY_MS,
    )
    expect(result.ok).toBe(true)
    expect(result.page?.updated).toBe('2023-11-15')
    expect(result.page?.reads).toBe(1)
    const raw = readFileSync(wiki.wikiFileOf(cwd, 'pnpm-构建口径'), 'utf8')
    expect(raw).toContain('改成新的结论')
    expect(raw).toContain('updated: 2023-11-15')
    expect(wiki.readWikiLedger(cwd).entries['pnpm-构建口径']?.reads).toBe(1)
  })

  test('外部手改后写被拒：文件与索引一个字节都不动', () => {
    writeOk(input())
    const file = wiki.wikiFileOf(cwd, 'pnpm-构建口径')
    writeFileSync(file, `${readFileSync(file, 'utf8')}\n外部追加的一行。\n`, 'utf8')
    const before = snapshotOf(wiki.wikiDirOf(cwd))
    const result = wiki.writeWikiPage(cwd, input({ body: '想盖掉外部改动的正文。' }), LIMITS, NOW)
    expect(result.ok).toBe(false)
    expect(result.error ?? '').toContain('外部改过')
    expect(snapshotOf(wiki.wikiDirOf(cwd))).toEqual(before)
  })

  test('先 wiki read 一次（台账 hash 同步）后写恢复允许', () => {
    writeOk(input())
    const file = wiki.wikiFileOf(cwd, 'pnpm-构建口径')
    writeFileSync(file, `${readFileSync(file, 'utf8')}\n外部追加的一行。\n`, 'utf8')
    expect(wiki.readWikiPage(cwd, 'pnpm-构建口径')).not.toBeNull()
    wiki.bumpWikiRead(cwd, 'pnpm-构建口径', NOW)
    const result = wiki.writeWikiPage(cwd, input({ body: 'read 之后就能覆盖了。' }), LIMITS, NOW)
    expect(result.ok).toBe(true)
    const raw = readFileSync(file, 'utf8')
    expect(raw).toContain('read 之后就能覆盖了')
    expect(raw).not.toContain('外部追加的一行')
    expect(wiki.readWikiLedger(cwd).entries['pnpm-构建口径']?.hash).toBe(sha16(raw))
  })

  test('手放的文件（台账里没有记录）写被拒：先 read 一次', () => {
    const raw = wiki.renderWikiPage(input(), '2026-11-24')
    mkdirSync(wiki.wikiDirOf(cwd), { recursive: true })
    writeFileSync(wiki.wikiFileOf(cwd, 'pnpm-构建口径'), raw, 'utf8')
    const before = snapshotOf(wiki.wikiDirOf(cwd))
    const result = wiki.writeWikiPage(cwd, input({ body: '想直接盖掉手放的那页。' }), LIMITS, NOW)
    expect(result.ok).toBe(false)
    expect(result.error ?? '').toContain('台账里没有')
    expect(snapshotOf(wiki.wikiDirOf(cwd))).toEqual(before)
  })

  test('front matter 被外部改坏后 write 能重建（旧原文留 .bak 副本）', () => {
    writeOk(input())
    const file = wiki.wikiFileOf(cwd, 'pnpm-构建口径')
    const broken = readFileSync(file, 'utf8').replace(
      'summary: 构建与检查的先后顺序',
      'summary 错了: 构建与检查的先后顺序',
    )
    writeFileSync(file, broken, 'utf8')
    // 坏页 read 不回来、bump 也同步不了 hash：旧的「先 read 一次再改」是死路
    expect(wiki.readWikiPage(cwd, 'pnpm-构建口径')).toBeNull()
    wiki.bumpWikiRead(cwd, 'pnpm-构建口径', NOW)
    const result = wiki.writeWikiPage(cwd, input({ body: '## 结论\n重建之后的正文。' }), LIMITS, NOW)
    expect(result.ok).toBe(true)
    expect(result.notes).toContain('原页已损坏')
    const raw = readFileSync(file, 'utf8')
    expect(wiki.parseWikiPage(raw)).not.toBeNull()
    expect(raw).toContain('重建之后的正文')
    expect(wiki.readWikiLedger(cwd).entries['pnpm-构建口径']?.hash).toBe(sha16(raw))
    expect(wiki.readWikiIndexLines(cwd, 30)).toHaveLength(1)
    // 旧原文没有静默丢：它在同目录的 .bak 里
    const backups = readdirSync(wiki.wikiDirOf(cwd)).filter((name) => name.startsWith('pnpm-构建口径.md.bak.'))
    expect(backups).toHaveLength(1)
    expect(readFileSync(join(wiki.wikiDirOf(cwd), backups[0]), 'utf8')).toBe(broken)
  })

  test('大小写不同的同名 slug 拒绝，不覆盖已有页（审查 M3）', () => {
    // 只在大小写不敏感的文件系统（Windows/macOS）上成立：Linux 上 `Page.md` 与 `page.md`
    // 是两个文件，不存在同名不同大小写的冲突，直接跳过这条。
    const dir = wiki.wikiDirOf(cwd)
    mkdirSync(dir, { recursive: true })
    const probe = join(dir, 'CaseProbe.tmp')
    writeFileSync(probe, 'x', 'utf8')
    const insensitive = existsSync(join(dir, 'caseprobe.tmp'))
    rmSync(probe, { force: true })
    if (!insensitive) return

    writeOk(input({ slug: 'Page', title: '大写页', summary: '大写摘要' }))
    const pageRaw = readFileSync(wiki.wikiFileOf(cwd, 'Page'), 'utf8')
    const before = snapshotOf(dir)
    const result = wiki.writeWikiPage(
      cwd,
      input({ slug: 'page', title: '小写页', summary: '小写摘要', body: '## 结论\n想盖掉大写页。' }),
      LIMITS,
      NOW,
    )
    expect(result.ok).toBe(false)
    expect(result.error ?? '').toContain('大小写不同的同名页')
    expect(result.error ?? '').toContain('Page')
    // 原页一个字节没动、身份没被换掉；list 仍是大写 Page；没有留 .bak（不走坏页重建）。
    expect(wiki.readWikiPage(cwd, 'Page')?.raw).toBe(pageRaw)
    expect(wiki.listWikiPages(cwd).map((page) => page.slug)).toEqual(['Page'])
    expect(readdirSync(dir).some((name) => name.includes('.bak.'))).toBe(false)
    expect(snapshotOf(dir)).toEqual(before)
  })

  test('hasWikiPage 与 read 同口径：精确 slug 才算存在（测试 P3）', () => {
    writeOk(input({ slug: 'Exact' }))
    expect(wiki.hasWikiPage(cwd, 'Exact')).toBe(true)
    // 大小写不同不算存在：不论文件系统敏不敏感，页内 slug 精确比对都不通过。
    expect(wiki.hasWikiPage(cwd, 'exact')).toBe(false)
    expect(wiki.hasWikiPage(cwd, '没有这页')).toBe(false)
    mkdirSync(wiki.wikiDirOf(cwd), { recursive: true })
    writeFileSync(join(wiki.wikiDirOf(cwd), '坏页.md'), '不是页面', 'utf8')
    expect(wiki.hasWikiPage(cwd, '坏页'), '坏页读不出来，不算存在').toBe(false)
  })

  test('失败写盘（坏页 + 已超页数）不落 .bak（审查 S4）', () => {
    // 两页好页 → 把第一页改坏 → 用 maxPages: 1 重建它：总量刹车先拒，不该留 .bak。
    writeOk(input({ slug: 'A', title: '甲页', summary: '摘要甲' }))
    writeOk(input({ slug: 'B', title: '乙页', summary: '摘要乙' }))
    const dir = wiki.wikiDirOf(cwd)
    writeFileSync(wiki.wikiFileOf(cwd, 'A'), '坏掉的内容，没有 front matter\n', 'utf8')
    const before = snapshotOf(dir)
    const result = wiki.writeWikiPage(
      cwd,
      input({ slug: 'A', title: '甲页', summary: '摘要甲', body: '## 结论\n重建正文。' }),
      { maxPages: 1, totalBytes: 524_288, maxPageBytes: 8192 },
      NOW,
    )
    expect(result.ok).toBe(false)
    expect(result.error ?? '').toContain('先合并或归档')
    expect(readdirSync(dir).some((name) => name.includes('.bak.'))).toBe(false)
    expect(snapshotOf(dir)).toEqual(before)
  })

  test('写盘失败（知识库目录位置被同名文件占着）→ ok:false 且占位文件不变', () => {
    const dir = wiki.wikiDirOf(cwd)
    mkdirSync(dirname(dir), { recursive: true })
    writeFileSync(dir, '这个位置本来是个文件，不是目录', 'utf8')
    const result = wiki.writeWikiPage(cwd, input(), LIMITS, NOW)
    expect(result.ok).toBe(false)
    expect(result.error ?? '').toContain('失败')
    expect(readFileSync(dir, 'utf8')).toBe('这个位置本来是个文件，不是目录')
    expect(wiki.readWikiIndexLines(cwd, 30)).toEqual([])
  })
})

// ── 5. 三道刹车 ─────────────────────────────────────────────────────────────

describe('刹车', () => {
  test('单页超 maxPageBytes → 拒，目录与索引不变', () => {
    const before = snapshotOf(wiki.wikiDirOf(cwd))
    const result = wiki.writeWikiPage(
      cwd,
      input({ body: `## 结论\n${'很长的细节。'.repeat(200)}` }),
      { ...LIMITS, maxPageBytes: 1024 },
      NOW,
    )
    expect(result.ok).toBe(false)
    expect(result.error ?? '').toContain('拆成两页')
    expect(snapshotOf(wiki.wikiDirOf(cwd))).toEqual(before)
  })

  test('页数超 maxPages → 拒，回吐 ≤3 个候选，索引不变', () => {
    const tight = { ...LIMITS, maxPages: 2 }
    writeOk(input({ slug: '页一', title: '构建入口', summary: '先 build 再检查' }), tight)
    writeOk(input({ slug: '页二', title: '构建检查顺序', summary: '检查放在构建之后' }), tight)
    const before = snapshotOf(wiki.wikiDirOf(cwd))
    const third = input({ slug: '页三', title: '构建与检查的第三页', summary: '构建之后才检查' })
    const result = wiki.writeWikiPage(cwd, third, tight, NOW)
    expect(result.ok).toBe(false)
    const error = result.error ?? ''
    expect(error).toContain('先合并或归档')
    const matched = /最像的 (\d+) 页：(.+)$/u.exec(error)
    expect(matched).not.toBeNull()
    const candidates = matched === null ? [] : matched[2].split('、')
    expect(candidates.length).toBeGreaterThan(0)
    expect(candidates.length).toBeLessThanOrEqual(wiki.WIKI_CANDIDATES_ON_FULL)
    const existing = new Set(wiki.listWikiPages(cwd).map((page) => page.slug))
    for (const slug of candidates) expect(existing.has(slug)).toBe(true)
    expect(snapshotOf(wiki.wikiDirOf(cwd))).toEqual(before)
    expect(wiki.readWikiIndexLines(cwd, 30)).toHaveLength(2)
  })

  test('总字节超 totalBytes → 拒，目录与索引不变', () => {
    writeOk(input({ slug: '页一', body: '第一页正文。' }))
    const used = wiki.wikiStatOf(cwd, true).bytes
    const before = snapshotOf(wiki.wikiDirOf(cwd))
    const result = wiki.writeWikiPage(
      cwd,
      input({ slug: '页二', body: '第二页正文，放不下了。' }),
      { ...LIMITS, totalBytes: used + 10 },
      NOW,
    )
    expect(result.ok).toBe(false)
    expect(result.error ?? '').toContain('先合并或归档')
    expect(snapshotOf(wiki.wikiDirOf(cwd))).toEqual(before)
  })
})

// ── 6. 索引重算 ──────────────────────────────────────────────────────────────

describe('rebuildWikiIndex', () => {
  test('行格式正确、按读次数降序、返回页数与字节数', () => {
    writeOk(input({ slug: '页一', title: '构建入口', summary: '先 build 再检查', sources: ['a.md', 'b.md'] }))
    writeOk(input({ slug: '页二', title: '检查顺序', summary: '检查放在构建之后', sources: ['c.md', 'd.md'] }))
    wiki.bumpWikiRead(cwd, '页一', NOW)
    wiki.bumpWikiRead(cwd, '页一', NOW + 1)
    wiki.bumpWikiRead(cwd, '页一', NOW + 2)
    const info = wiki.rebuildWikiIndex(cwd)
    expect(info.pages).toBe(2)
    expect(info.lines).toBe(2)
    expect(info.written, '正常目录下索引应当写盘成功').toBe(true)
    const pages = wiki.listWikiPages(cwd)
    expect(info.totalBytes).toBe(pages.reduce((sum, page) => sum + page.bytes, 0))
    const lines = wiki.readWikiIndexLines(cwd, 30)
    expect(lines[0]).toBe('- 页一 —— 先 build 再检查（2 源，用过 3 次）')
    expect(lines[1]).toBe('- 页二 —— 检查放在构建之后（2 源，用过 0 次）')
  })

  test('坏页跳过（不进行数、不计字节），stat 报坏页数', () => {
    writeOk(input({ slug: '好页' }))
    mkdirSync(wiki.wikiDirOf(cwd), { recursive: true })
    writeFileSync(join(wiki.wikiDirOf(cwd), '坏页.md'), '---\nslug: 坏页\ntitle: 缺摘要\n---\n正文\n', 'utf8')
    const info = wiki.rebuildWikiIndex(cwd)
    expect(info.pages).toBe(1)
    expect(info.lines).toBe(1)
    expect(wiki.readWikiIndexLines(cwd, 30)).toHaveLength(1)
    expect(wiki.wikiStatOf(cwd, true).brokenPages).toBe(1)
  })

  test('原子写：不留临时文件、空知识库也写出一份空索引', () => {
    writeOk(input())
    const names = readdirSync(wiki.wikiDirOf(cwd))
    expect(names.some((name) => name.includes('.tmp-'))).toBe(false)
    expect(indexRaw().endsWith('\n')).toBe(true)

    // 换一个没有页面的工作区：重算得到空索引文件（内容为空串），读取方按空数组处理
    const empty = join(home.home, 'empty-cwd')
    mkdirSync(empty, { recursive: true })
    expect(wiki.rebuildWikiIndex(empty).lines).toBe(0)
    expect(existsSync(wiki.wikiIndexFileOf(empty))).toBe(true)
    expect(wiki.readWikiIndexLines(empty, 30)).toEqual([])
    rmSync(wiki.wikiDirOf(empty), { recursive: true, force: true })
  })
})

// ── 7. 读索引行 ──────────────────────────────────────────────────────────────

describe('readWikiIndexLines', () => {
  test('超过 maxLines 截断，省略行也算一行', () => {
    for (const slug of ['页一', '页二', '页三', '页四', '页五']) writeOk(input({ slug }))
    const lines = wiki.readWikiIndexLines(cwd, 3)
    expect(lines).toHaveLength(3)
    expect(lines[2]).toContain('还有 3 页没列')
    expect(lines[2]).toContain('wiki list')
  })

  test('缺失文件 → 空数组', () => {
    expect(wiki.readWikiIndexLines(cwd, 30)).toEqual([])
  })

  test('未超限返回全部（与 index.md 的行数一致）', () => {
    writeOk(input({ slug: '页一' }))
    writeOk(input({ slug: '页二' }))
    const lines = wiki.readWikiIndexLines(cwd, 30)
    expect(lines).toHaveLength(2)
    expect(lines.every((line) => line.startsWith('- '))).toBe(true)
  })
})

// ── 8. 归档 ──────────────────────────────────────────────────────────────────

describe('archiveWikiPage', () => {
  test('移到 .archive/：原位置没了、字节相同、索引与台账摘掉', () => {
    writeOk(input())
    const file = wiki.wikiFileOf(cwd, 'pnpm-构建口径')
    const beforeBytes = Buffer.byteLength(readFileSync(file, 'utf8'), 'utf8')
    const result = wiki.archiveWikiPage(cwd, 'pnpm-构建口径', NOW)
    expect(result.ok).toBe(true)
    expect(existsSync(file)).toBe(false)
    const archivedPath = join(wiki.wikiArchiveDirOf(cwd), 'pnpm-构建口径.md')
    expect(result.archivePath).toBe(archivedPath)
    expect(Buffer.byteLength(readFileSync(archivedPath, 'utf8'), 'utf8')).toBe(beforeBytes)
    expect(wiki.readWikiIndexLines(cwd, 30)).toEqual([])
    expect(wiki.readWikiLedger(cwd).entries['pnpm-构建口径']).toBeUndefined()
    expect(wiki.wikiStatOf(cwd, true).archived).toBe(1)
  })

  test('重复归档 → 回执说已经在归档里，归档仍只有一份', () => {
    writeOk(input())
    expect(wiki.archiveWikiPage(cwd, 'pnpm-构建口径', NOW).ok).toBe(true)
    const again = wiki.archiveWikiPage(cwd, 'pnpm-构建口径', NOW + 1)
    expect(again.ok).toBe(false)
    expect(again.error ?? '').toContain('已经归档')
    const names = readdirSync(wiki.wikiArchiveDirOf(cwd))
    expect(names).toEqual(['pnpm-构建口径.md'])
  })

  test('同一 slug 同一 now 连续归档 3 次：三份都在，内容各是第几版（不覆盖）', () => {
    for (const version of [1, 2, 3]) {
      writeOk(input({ body: `第 ${String(version)} 版正文。` }))
      expect(wiki.archiveWikiPage(cwd, 'pnpm-构建口径', NOW).ok).toBe(true)
    }
    const archiveDir = wiki.wikiArchiveDirOf(cwd)
    const names = readdirSync(archiveDir).sort()
    expect(names).toEqual([
      'pnpm-构建口径.1700000000000-1.md',
      'pnpm-构建口径.1700000000000.md',
      'pnpm-构建口径.md',
    ])
    const contents = names.map((name) => readFileSync(join(archiveDir, name), 'utf8'))
    expect(contents[0]).toContain('第 3 版正文')
    expect(contents[1]).toContain('第 2 版正文')
    expect(contents[2]).toContain('第 1 版正文')
  })

  test('归档不存在的页 → 回执说不存在', () => {
    const result = wiki.archiveWikiPage(cwd, '没有这页', NOW)
    expect(result.ok).toBe(false)
    expect(result.error ?? '').toContain('不存在')
    expect(snapshotOf(wiki.wikiDirOf(cwd))).toEqual({})
  })
})

// ── 9. 台账 ──────────────────────────────────────────────────────────────────

describe('台账', () => {
  test('坏 .wiki.json 按空表处理，之后还能正常写新页', () => {
    writeOk(input({ slug: '页一' }))
    writeFileSync(join(wiki.wikiDirOf(cwd), wiki.WIKI_LEDGER_FILE), '{这不是 JSON', 'utf8')
    expect(wiki.readWikiLedger(cwd).entries).toEqual({})
    expect(wiki.listWikiPages(cwd)).toHaveLength(1)
    const result = wiki.writeWikiPage(cwd, input({ slug: '页二' }), LIMITS, NOW)
    expect(result.ok).toBe(true)
    expect(wiki.readWikiLedger(cwd).entries['页二']).toBeDefined()
  })

  test('bumpWikiRead：计数 +1、lastReadAt 更新；不存在 / 坏页不写台账，返回布尔', () => {
    writeOk(input())
    expect(wiki.bumpWikiRead(cwd, 'pnpm-构建口径', NOW), '正常读一次应落台账').toBe(true)
    expect(wiki.bumpWikiRead(cwd, 'pnpm-构建口径', NOW + 5)).toBe(true)
    const entry = wiki.readWikiLedger(cwd).entries['pnpm-构建口径']
    expect(entry?.reads).toBe(2)
    expect(entry?.lastReadAt).toBe(NOW + 5)
    expect(wiki.listWikiPages(cwd)[0].reads).toBe(2)

    const before = snapshotOf(wiki.wikiDirOf(cwd))
    expect(wiki.bumpWikiRead(cwd, '没有这页', NOW)).toBe(false)
    mkdirSync(wiki.wikiDirOf(cwd), { recursive: true })
    writeFileSync(join(wiki.wikiDirOf(cwd), '坏页.md'), '不是页面', 'utf8')
    expect(wiki.bumpWikiRead(cwd, '坏页', NOW)).toBe(false)
    const after = snapshotOf(wiki.wikiDirOf(cwd))
    expect(after['.wiki.json']).toBe(before['.wiki.json'])
    expect(Object.keys(wiki.readWikiLedger(cwd).entries)).toEqual(['pnpm-构建口径'])
  })

  test('超过 WIKI_LEDGER_MAX：按 lastReadAt 升序淘汰最久未读', () => {
    writeOk(input({ slug: '留存页' }))
    const entries: Record<string, unknown> = {}
    for (let index = 0; index <= wiki.WIKI_LEDGER_MAX; index += 1) {
      entries[`p${String(index)}`] = {
        reads: 1,
        lastReadAt: index,
        updatedAt: 0,
        hash: 'x',
        bytes: 1,
      }
    }
    writeFileSync(
      join(wiki.wikiDirOf(cwd), wiki.WIKI_LEDGER_FILE),
      `${JSON.stringify({ version: 1, entries }, null, 2)}\n`,
      'utf8',
    )
    const ledger = wiki.readWikiLedger(cwd)
    expect(Object.keys(ledger.entries)).toHaveLength(wiki.WIKI_LEDGER_MAX)
    // 501 条手写记录：超上限 1 条，淘汰最久未读的 p0（「留存页」的台账在重写这份文件时已经没了）
    expect(ledger.entries['p0']).toBeUndefined()
    expect(ledger.entries[`p${String(wiki.WIKI_LEDGER_MAX)}`]).toBeDefined()
    expect(ledger.entries['p1']).toBeDefined()
  })
})

// ── 10. stat 与工作区键 ──────────────────────────────────────────────────────

describe('wikiStatOf', () => {
  test('页数 / 字节 / 索引 / 坏页 / 归档六项读数', () => {
    writeOk(input({ slug: '页一', body: '第一页正文。' }))
    writeOk(input({ slug: '页二', body: '第二页正文。' }))
    mkdirSync(wiki.wikiDirOf(cwd), { recursive: true })
    writeFileSync(join(wiki.wikiDirOf(cwd), '坏页.md'), '没有头部的一页', 'utf8')
    expect(wiki.archiveWikiPage(cwd, '页二', NOW).ok).toBe(true)

    const stat = wiki.wikiStatOf(cwd, true)
    const pages = wiki.listWikiPages(cwd)
    expect(stat.enabled).toBe(true)
    expect(stat.pages).toBe(1)
    expect(stat.bytes).toBe(pages.reduce((sum, page) => sum + page.bytes, 0))
    expect(stat.brokenPages).toBe(1)
    expect(stat.archived).toBe(1)
    expect(stat.indexLines).toBe(1)
    expect(stat.indexBytes).toBe(Buffer.byteLength(indexRaw(), 'utf8'))
    expect(wiki.wikiStatOf(cwd, false).enabled).toBe(false)
  })

  test('workspaceKey 与 memory.ts 的实现同口径（防两份算法漂移）', () => {
    // 消歧键只作用于短路径（≤48）；长路径两侧都直接回旧键，这条钉的是旧键算法一致。
    const longCwd = join(home.home, 'workspace-with-a-long-directory-name-for-key-alignment')
    expect(wiki.wikiDirOf(longCwd)).toBe(join(wiki.wikiRoot(), memory.workspaceKey(longCwd)))
  })
})
