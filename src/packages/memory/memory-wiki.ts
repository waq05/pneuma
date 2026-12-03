/**
 * 结构化知识库存储层（M5）：把「跨 ≥2 个来源才拼得出的结论」存成 Markdown 页面。
 *
 * ## 为什么要这一层
 *
 * 三格记忆是「一条一条的事实」，塞不下「A 文件怎么调 B 文件、为什么这么约定」这种要
 * 把几个文件拼起来才成立的结论；硬塞会挤爆字数上限，而且下一条相关事实来的时候只能
 * 整条重写。知识库把这类结论落成**页**：头部写清来源（sources，≥2 个不同文件）与页间
 * 链接（links），正文写「怎么做 + 为什么」，索引只有「标题 + 一句话摘要」进请求尾部，
 * 细节按需 `read`。
 *
 * 宿主布局（与三格同一把工作区尺子 `workspaceKey(cwd)`；短路径键额外带哈希后缀消歧，
 * 旧键目录存在时继续用它做兼容读，见 {@link wikiDirOf}）：
 *
 * ```
 * ~/.dsc/memory/wiki/<工作区键>/
 *   index.md              # 注入与人工查看都用它；由最近一次工具动作重算
 *   <slug>.md             # 页面：行式 front matter + 正文
 *   .archive/<slug>.md    # 归档，只移不删（含 90 天未读自动归档）
 *   .wiki.json            # 台账：读次数、最后读时刻、内容哈希、字节
 * ```
 *
 * 维护动作（M6）：`missingWikiLinks` 给死链清单；`archiveStaleWikiPages` 把「从未读过且
 * 90 天没更新」的页分批搬进 `.archive/`；坏页重建的 `.bak` 只留最近几份（不再无限累积）。
 *
 * ## 三道刹车（默认关，先证明值钱）
 *
 * 1. **单源不建页**：sources 去重后 <2 就拒——单个事实写进记忆格，不进知识库；
 * 2. **单页 / 总量上限**：一页 8 KB、总量 200 页 / 512 KB，超了整页不写、索引不变，
 *    并把「最像的几页」回吐给模型（让它合并或归档，而不是反复重试）；
 * 3. **索引行数上限**：注入最多 30 行（含省略行），超了截断并说明还有多少页没列。
 *
 * 为什么只做梦轮写：主回合的注意力在用户这一句上，随手建页会造出大量半成品；做梦轮
 * 是收拾期，先核对、后建库，写之前看得到整张知识库索引，天然不容易建同义页。存储层
 * 不判断「现在是不是做梦轮」——那是工具入口的事（`index.ts`），这里是纯盘上动作。
 *
 * ## 为什么不引 YAML
 *
 * 页面格式是本文件自己定的行式 front matter：只认 `key: value`、`sources` / `links` 两种
 * 列表写法，不认嵌套、不认多行字符串（D3）。坏页（front matter 不闭合、缺 slug/title/
 * summary、来源 <2）读到时返回 `null`，由列表与索引跳过，`stat` 报「坏页 N 个」。
 * 这一层宁可比 YAML 笨，也不要多一个解析器的行为面。
 *
 * ## 导入方向
 *
 * 本文件**不许** import `memory.ts`（M5 起那边要 import 本文件拿 `wikiFileOf`，反向会成环），
 * 只用 node 内置、`dscPath` 与 `memory-demote.ts` 的 `isNotesSlug`。工作区键的算法与
 * `memory.ts` 的 `workspaceKey` 逐字同口径（见 {@link workspaceKeyOf} 的注释）。
 *
 * 所有异常都折成 `{ ok: false, error }` / `null` / 空数组，不向调用方抛：知识库坏了不该
 * 让记忆工具与做梦轮跟着崩，最坏是这一次页没写成。
 *
 * @module dsc/plugins/memory/memory-wiki
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import type { WikiPageInput, WikiPageView, WikiStat } from '../../contract/memory.js'
import { dscPath } from '../../core/path-policy.js'
import { isNotesSlug } from './memory-demote.js'

// ── 常量 ─────────────────────────────────────────────────────────────────────

/** 索引文件名（注入与人工查看共用这一份，由 `rebuildWikiIndex` 重算）。 */
export const WIKI_INDEX_FILE = 'index.md'

/** 归档目录名：只移不删，归档过的页永远能翻回来。 */
export const WIKI_ARCHIVE_DIR = '.archive'

/** 台账文件名：读次数 / 最后读时刻 / 内容哈希 / 字节。 */
export const WIKI_LEDGER_FILE = '.wiki.json'

/** 一页至少要几个**不同**来源：单源事实进记忆格，跨来源结论才进知识库。 */
export const WIKI_MIN_SOURCES = 2

/** 标题最大长度（字符数）：标题只进索引，太长会把索引撑爆。 */
export const WIKI_MAX_TITLE = 100

/** 一句话摘要最大长度（字符数）：索引每页只占一行。 */
export const WIKI_MAX_SUMMARY = 120

/** 单个来源的最大长度（字符数）：来源是文件路径，正常不会接近这个数。 */
export const WIKI_MAX_SOURCE_CHARS = 300

/** 一页最多连几个别的页：链接是给人/模型顺藤摸瓜用的，不是目录。 */
export const WIKI_MAX_LINKS = 20

/** 总量刹车触发时回吐几个「最像的页」：3 个够模型挑一个合并。 */
export const WIKI_CANDIDATES_ON_FULL = 3

/** 台账最多记多少页：超了按最后读时刻淘汰，不让一个 JSON 无界长。 */
export const WIKI_LEDGER_MAX = 500

/** 坏页重建留下的 `.bak` 最多留几份（同一页）：再多只是磁盘账上看不见的垃圾。 */
export const WIKI_BAK_KEEP = 3

/** 90 天没被读过就自动归档的阈值（M6-B3b）。 */
export const WIKI_AUTO_ARCHIVE_AGE_MS = 90 * 24 * 60 * 60 * 1000

/** 自动归档单次最多搬几页：一次清空太多会让注入索引突然变脸，剩下的留给下一轮。 */
export const WIKI_AUTO_ARCHIVE_LIMIT = 3

/** `wiki missing` 最多列几条死链：再多让调用方先补前几条。 */
export const WIKI_MISSING_LIMIT = 20

/** 行式 front matter 的边界行。 */
const FRONT_MATTER = '---'

/** 台账格式版本（字段形状变了才加）。 */
const WIKI_LEDGER_VERSION = 1

/** 索引行拼接符（与 M4 指针同款的两个 U+2014）。 */
const INDEX_SEPARATOR = '——'

// ── 类型 ─────────────────────────────────────────────────────────────────────

/** 台账里一页的读数。 */
export interface WikiLedgerEntry {
  /** 被 `read` 过几次。 */
  reads: number
  /** 最后一次 `read` 的时刻（毫秒）；从没读过是 0。 */
  lastReadAt: number
  /** 最后一次写入的时刻（毫秒）；手抄进来的页是 0。 */
  updatedAt: number
  /** 写入时整页内容的 sha256 前 16 位：写前比对，发现外部手改。 */
  hash: string
  /** 写入时的整页字节数。 */
  bytes: number
}

/** `.wiki.json` 的形状：坏文件一律按空表读。 */
export interface WikiLedger {
  version: number
  entries: Record<string, WikiLedgerEntry>
}

/** 写页时的三道数字刹车（值来自配置，存储层只管执行）。 */
export interface WikiWriteLimits {
  /** 页数上限。 */
  maxPages: number
  /** 总字节上限。 */
  totalBytes: number
  /** 单页字节上限。 */
  maxPageBytes: number
}

/** 写一页的结果。`notes` 给调用方拼回执用（失败时是空串）。 */
export interface WikiWriteResult {
  ok: boolean
  /** 失败原因（给人看的话，直接回给模型）。 */
  error?: string
  /** 成功时的动作描述。 */
  notes: string
  /** 成功时这一页写完后的元数据（含台账里的读次数）。 */
  page?: WikiPageView
  /**
   * 索引重算有没有真的写盘（`rebuildWikiIndex` 的返回）。极端情况（权限/磁盘满）下页面与
   * 台账写成功、索引写失败：回执不能再说「索引已重算」，要按实际值说话（审查 S11）。
   */
  indexWritten?: boolean
}

/** 归档一页的结果。 */
export interface WikiArchiveResult {
  ok: boolean
  error?: string
  /** 归档后的绝对路径（`<工作区目录>/.archive/<slug>.md`）。 */
  archivePath?: string
}

/** 重算索引的读数。 */
export interface WikiIndexInfo {
  /** 进了索引的好页数。 */
  pages: number
  /** 好页总字节数。 */
  totalBytes: number
  /** 索引行数（未截断，等于好页数）。 */
  lines: number
  /** 索引文件有没有真的写盘（写失败被吞，页面与台账不受影响）。 */
  written: boolean
}

// ── 路径 ─────────────────────────────────────────────────────────────────────

/**
 * 把工作目录折成一个能当目录名的**旧键**（M4 起的历史口径）。
 *
 * **与 `memory.ts` 的 `workspaceKey` 逐字同口径**（那边是同一个工作区的 `.pending.json`
 * 与 `workspace` 那格用的尺子）。为什么复制而不是 import：M5 起 `memory.ts` 要 import 本
 * 文件拿 `wikiFileOf`，本文件再反向 import 就成环。改口径时两边一起改，`wiki.spec.ts` 里
 * 有一条用例拿 `memory.ts` 的实现对齐。
 *
 * 注意这只是**兼容用的旧键**：短路径（flat 长度 ≤ 48）会折叠碰撞（`D:\a_b` 与 `D:\a\b`
 * 都得到 `d-a-b`，§15.4 第 8 条），所以实际目录用 {@link wikiDirOf} 的消歧键，旧键目录
 * 只在兼容读时使用（见那里的注释）。
 */
function workspaceKeyOf(cwd: string): string {
  const full = resolve(cwd)
  const flat = full
    .replace(/[:\\/_\s]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase()
  if (flat.length <= 48) return flat === '' ? 'root' : flat
  return `${flat.slice(0, 48)}-${createHash('sha1').update(full.toLowerCase()).digest('hex').slice(0, 8)}`
}

/**
 * 工作区目录的消歧键（M6-B3d）：旧键 + 短哈希后缀。
 *
 * 为什么只给短键加后缀：长路径的旧键本身已经带了「路径 sha1 前 8 位」，碰撞概率可忽略；
 * 短键是裸的折叠结果，`D:\a_b` / `D:\a\b` / `D:\a b` 会落到同一个目录。加 8 位哈希后
 * 新工作区各自一个目录。旧键保持不变，`wiki.spec.ts` 那条「与 memory.ts 同口径」的用例
 * 钉的是长路径（测试 cwd 都在临时目录里、长度 > 48），因此不会因为这条改动而漂。
 */
function uniqueWorkspaceKeyOf(cwd: string): string {
  const legacy = workspaceKeyOf(cwd)
  const full = resolve(cwd)
  const flat = full
    .replace(/[:\\/_\s]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase()
  if (flat === '') return legacy
  const hash = createHash('sha1').update(full.toLowerCase()).digest('hex').slice(0, 8)
  if (flat.length <= 48) return `${flat}-${hash}`
  return legacy
}

/** 知识库根目录（`~/.dsc/memory/wiki`）。 */
export function wikiRoot(): string {
  return join(dscPath('memory'), 'wiki')
}

/**
 * 某个工作区的知识库目录（`wiki/<工作区键>`）。
 *
 * 短路径用带哈希后缀的消歧键；但**旧键目录存在时继续用它**（M6-B3d 兼容承诺）：
 * 升级前建好的知识库必须还能读、还能接着写，不能因为换键把用户的页「读丢」。代价是
 * 已经存在的折叠碰撞（两个旧工作区共享一个旧目录）这一轮不自动拆开——拆开等于迁移，
 * 要动用户数据，留给以后有明确迁移脚本时再做（写进报告的风险项）。
 *
 * 解析顺序：消歧键目录存在 → 用它；否则旧键目录存在 → 用旧键（兼容）；都没有 → 消歧键。
 */
export function wikiDirOf(cwd: string): string {
  const legacy = workspaceKeyOf(cwd)
  const unique = uniqueWorkspaceKeyOf(cwd)
  if (legacy === unique) return join(wikiRoot(), legacy)
  if (existsSync(join(wikiRoot(), unique))) return join(wikiRoot(), unique)
  if (existsSync(join(wikiRoot(), legacy))) return join(wikiRoot(), legacy)
  return join(wikiRoot(), unique)
}

/** 某个 slug 对应的页面文件路径。调用方先用 {@link isWikiSlug} 校验，别拿它做路径拼接校验。 */
export function wikiFileOf(cwd: string, slug: string): string {
  return join(wikiDirOf(cwd), `${slug}.md`)
}

/** 某个工作区的归档目录。 */
export function wikiArchiveDirOf(cwd: string): string {
  return join(wikiDirOf(cwd), WIKI_ARCHIVE_DIR)
}

/** 某个工作区的索引文件路径。 */
export function wikiIndexFileOf(cwd: string): string {
  return join(wikiDirOf(cwd), WIKI_INDEX_FILE)
}

/** 某个工作区的台账文件路径。 */
function wikiLedgerFileOf(cwd: string): string {
  return join(wikiDirOf(cwd), WIKI_LEDGER_FILE)
}

/**
 * slug 合法性：与 M4 指针**同一字符集**（字母 / 数字 / 中文 / 下划线 / 短横线，开头不许是
 * 下划线与短横线，最长 64）。
 *
 * 为什么不另写一套：M4 的 `parsePointer` 已经按这个口径接受 `详见 wiki/<slug>.md`，若页面
 * 只准 ASCII，指针能解析却找不到页，凭空多一类必错状态（D2）。
 */
export function isWikiSlug(slug: string): boolean {
  return typeof slug === 'string' && isNotesSlug(slug)
}

// ── 小工具 ───────────────────────────────────────────────────────────────────

/** 换行归一：CRLF / 单个 CR 都折成 LF（Windows 手写的页不能因此解析失败）。 */
function normalizeNewlines(text: string): string {
  return text.replace(/\r\n?/gu, '\n')
}

/** 折成一行：front matter 的每个值都必须单行，渲染时兜底把换行折成空格。 */
function singleLine(text: string): string {
  return normalizeNewlines(String(text)).replace(/\n+/gu, ' ').trim()
}

/** 去首尾空白、丢空项、保留首次出现：来源与链接都按这个口径去重。 */
function uniqueList(items: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of items) {
    if (typeof item !== 'string') continue
    const text = item.trim()
    if (text === '' || seen.has(text)) continue
    seen.add(text)
    out.push(text)
  }
  return out
}

/** 整页内容指纹：sha256 前 16 位（台账拿它发现「被外面改过」）。 */
function contentHash(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16)
}

/** 写入时刻的日期 `YYYY-MM-DD`（UTC，换机器/时区不会让同一次写入的日期漂）。 */
function dateStamp(now: number): string {
  const at = Number.isFinite(now) ? now : Date.now()
  return new Date(at).toISOString().slice(0, 10)
}

/** 字节数说成人话：正好整除按整数，否则一位小数。 */
function kbText(bytes: number): string {
  const kb = bytes / 1024
  return Number.isInteger(kb) ? String(kb) : kb.toFixed(1)
}

/** 配置里的数字刹车：非法 / 非正数回落到默认值（存储层不因为调用方传坏值而崩）。 */
function positiveLimit(value: number, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback
}

/**
 * 原子写：同目录临时文件写完再 `renameSync` 覆盖。
 *
 * 为什么不用「直接 writeFileSync」：写到一半被强杀会留半截 Markdown，读侧要么解析失败、
 * 要么把半页当整页。同目录 rename 是原子的——要么旧的，要么新的，没有中间态。
 * 任何异常都把临时文件删掉再往外抛（由调用方折成 `ok:false`）。
 */
function writeAtomic(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${String(process.pid)}-${String(Date.now())}-${Math.random().toString(36).slice(2, 8)}`
  try {
    writeFileSync(tmp, text, 'utf8')
    renameSync(tmp, file)
  } finally {
    if (existsSync(tmp)) {
      try {
        rmSync(tmp, { force: true })
      } catch {
        // 临时文件删不掉只是留一份垃圾，不影响这次写入的结论
      }
    }
  }
}

/** 把错误折成一句话。 */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

// ── 渲染与解析 ───────────────────────────────────────────────────────────────

/**
 * 渲染一页：行式 front matter + 正文。
 *
 * `sources` 固定渲染成块状列表（路径里带 `:` 也不用转义），`links` 固定渲染成行内数组
 * （D3 两种写法都认，写出去的只有这一种）。调用方先用 {@link validateWikiInput} 校验，
 * 这里只做换行兜底。
 *
 * @param input - 页面内容。
 * @param updated - 日期 `YYYY-MM-DD`（写入时刻由调用方生成）。
 */
export function renderWikiPage(input: WikiPageInput, updated: string): string {
  const lines: string[] = [
    FRONT_MATTER,
    `slug: ${singleLine(input.slug)}`,
    `title: ${singleLine(input.title)}`,
    `summary: ${singleLine(input.summary)}`,
    'sources:',
  ]
  for (const source of input.sources) lines.push(`  - ${singleLine(source)}`)
  const links = (input.links ?? []).map(singleLine).filter((link) => link !== '')
  lines.push(`links: [${links.join(', ')}]`)
  lines.push(`updated: ${singleLine(updated)}`)
  lines.push(FRONT_MATTER)
  const body = normalizeNewlines(input.body).trim()
  return `${lines.join('\n')}\n${body}\n`
}

/** 行内数组解析：`[a, b]`；不是这种写法返回 null（调用方据此判坏页）。 */
function parseInlineList(value: string): string[] | null {
  if (!value.startsWith('[') || !value.endsWith(']')) return null
  const inner = value.slice(1, -1).trim()
  if (inner === '') return []
  return inner
    .split(',')
    .map((item) => unquote(item))
    .filter((item) => item !== '')
}

/** 去掉列表项可能带着的一对引号（手写 `- "docs/a.md"` 也认）。 */
function unquote(text: string): string {
  const trimmed = text.trim()
  if (trimmed.length < 2) return trimmed
  const quoted =
    (trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))
  return quoted ? trimmed.slice(1, -1).trim() : trimmed
}

/** 合法日期形状；手抄页的 `updated` 不是这个形状就按空串理解，不把整页判坏。 */
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/u

/**
 * 解析一页。
 *
 * 坏页返回 `null`：front matter 不闭合、出现认不出的行、缺 slug/title/summary、slug 非法、
 * 来源去重后 <2。`links` 里的非法项、自指、重复项读取时丢弃（页面本体还有用，不整页判坏）；
 * `updated` 形状不对当空串。`meta.reads` 恒为 0——读次数在台账里，由 {@link listWikiPages}
 * 与 {@link readWikiPage} 叠加。
 */
export function parseWikiPage(raw: string): { meta: WikiPageView; body: string } | null {
  if (typeof raw !== 'string' || raw.trim() === '') return null
  const normalized = normalizeNewlines(raw)
  const lines = normalized.split('\n')
  if (lines[0].trim() !== FRONT_MATTER) return null
  let close = -1
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index].trim() === FRONT_MATTER) {
      close = index
      break
    }
  }
  if (close === -1) return null
  const fields = new Map<string, string>()
  const lists = new Map<string, string[]>()
  let cursor = 1
  while (cursor < close) {
    const line = lines[cursor].trim()
    cursor += 1
    if (line === '') continue
    const matched = /^([A-Za-z][A-Za-z0-9_-]*):[ \t]*(.*)$/u.exec(line)
    if (matched === null) return null
    const key = matched[1].toLowerCase()
    const value = matched[2].trim()
    if (key === 'sources' || key === 'links') {
      if (value !== '') {
        const inline = parseInlineList(value)
        if (inline === null) return null
        lists.set(key, inline)
        continue
      }
      const items: string[] = []
      while (cursor < close) {
        const itemLine = lines[cursor].trim()
        if (itemLine === '') {
          cursor += 1
          continue
        }
        if (!itemLine.startsWith('-')) break
        items.push(unquote(itemLine.slice(1)))
        cursor += 1
      }
      lists.set(key, items)
      continue
    }
    if (key === 'slug' || key === 'title' || key === 'summary' || key === 'updated') {
      fields.set(key, value)
      continue
    }
    // 不认识的键（以后版本加的、或用户手写的备注）整行忽略：页面还能用，别整页判坏。
  }
  const slug = (fields.get('slug') ?? '').trim()
  const title = (fields.get('title') ?? '').trim()
  const summary = (fields.get('summary') ?? '').trim()
  if (!isWikiSlug(slug)) return null
  if (title === '' || summary === '' || title.length > WIKI_MAX_TITLE || summary.length > WIKI_MAX_SUMMARY) {
    return null
  }
  const sources = uniqueList(lists.get('sources') ?? [])
  if (sources.length < WIKI_MIN_SOURCES) return null
  const links = uniqueList(lists.get('links') ?? [])
    .filter((link) => isWikiSlug(link) && link !== slug)
    .slice(0, WIKI_MAX_LINKS)
  const updatedRaw = (fields.get('updated') ?? '').trim()
  return {
    meta: {
      slug,
      title,
      summary,
      sources,
      links,
      updated: DATE_PATTERN.test(updatedRaw) ? updatedRaw : '',
      bytes: Buffer.byteLength(raw, 'utf8'),
      reads: 0,
    },
    body: lines.slice(close + 1).join('\n').trim(),
  }
}

// ── 结构校验（安检由调用方做）────────────────────────────────────────────────

/**
 * 结构校验：返回空串表示通过，否则是给人看的拒绝原因。
 *
 * 只查「这一页的形状对不对」，**不做安检**（提示词注入 / 不可见字符由工具入口对
 * title + summary + body 调 `scanThreat`）。也不查单页字节上限：那是写入时的刹车
 * （limits 里给），校验函数不带配置。
 */
export function validateWikiInput(input: WikiPageInput): string {
  if (input === null || typeof input !== 'object') return '页面输入必须是对象'
  const slug = typeof input.slug === 'string' ? input.slug.trim() : ''
  if (!isWikiSlug(slug)) {
    return `slug 不合法（只允许字母、数字、中文、下划线、短横线，最长 64 字符）：「${String(input.slug)}」`
  }
  if (typeof input.title !== 'string') return 'title 必须是字符串'
  if (typeof input.summary !== 'string') return 'summary 必须是字符串'
  const title = input.title.trim()
  const summary = input.summary.trim()
  if (title === '') return 'title 不能为空'
  if (summary === '') return 'summary 不能为空（索引只显示这一句摘要）'
  if (/\r|\n/u.test(input.title)) return 'title 必须是一行（不能有换行）'
  if (/\r|\n/u.test(input.summary)) return 'summary 必须是一行（不能有换行）'
  if (title.length > WIKI_MAX_TITLE) {
    return `title 太长（${String(title.length)} 字符，上限 ${String(WIKI_MAX_TITLE)}）；标题只进索引，压成一句话`
  }
  if (summary.length > WIKI_MAX_SUMMARY) {
    return `summary 太长（${String(summary.length)} 字符，上限 ${String(WIKI_MAX_SUMMARY)}）；索引每页只占一行`
  }
  if (!Array.isArray(input.sources)) return 'sources 必须是字符串数组（至少 2 个不同来源）'
  if (input.sources.some((source) => typeof source !== 'string')) return 'sources 里每一项都必须是字符串'
  const sources = uniqueList(input.sources)
  if (sources.length === 0) {
    return '这一页没有来源，不建；跨来源的知识才进知识库，单个事实写进记忆格'
  }
  if (sources.length < WIKI_MIN_SOURCES) {
    return '这一页只有一个来源，不建；跨来源的知识才进知识库，单个事实写进记忆格'
  }
  for (const source of sources) {
    if (/\r|\n/u.test(source)) return `来源必须写在一行里：「${source.slice(0, 40)}」`
    if (source.length > WIKI_MAX_SOURCE_CHARS) {
      return `来源太长（${String(source.length)} 字符，上限 ${String(WIKI_MAX_SOURCE_CHARS)}）：「${source.slice(0, 40)}…」`
    }
  }
  if (input.links !== undefined) {
    if (!Array.isArray(input.links)) return 'links 必须是 slug 字符串数组'
    if (input.links.some((link) => typeof link !== 'string')) return 'links 里每一项都必须是 slug 字符串'
    const links = uniqueList(input.links)
    if (links.length > WIKI_MAX_LINKS) {
      return `links 最多 ${String(WIKI_MAX_LINKS)} 个（现在 ${String(links.length)} 个）；页间链接不是目录`
    }
    for (const link of links) {
      if (!isWikiSlug(link)) {
        return `links 里的「${link}」不是合法 slug（只允许字母、数字、中文、下划线、短横线）`
      }
      if (link === slug) return `links 不许指向自己（「${link}」）`
    }
  }
  if (typeof input.body !== 'string') return 'body 必须是字符串'
  const body = normalizeNewlines(input.body).trim()
  if (body === '') return '正文是空的：写一句结论，再把出处与细节补上'
  const clash = body.split('\n').find((line) => line.startsWith(FRONT_MATTER))
  if (clash !== undefined) {
    return `正文里不许出现以 --- 开头的行（会和 front matter 混）：「${clash.slice(0, 30)}」`
  }
  return ''
}

/** 校验通过后的归一：trim、去重、换行归一。落盘与字节计算都用这一份。 */
function normalizeWikiInput(input: WikiPageInput): WikiPageInput {
  return {
    slug: input.slug.trim(),
    title: input.title.trim(),
    summary: input.summary.trim(),
    sources: uniqueList(input.sources),
    links: uniqueList(input.links ?? []),
    body: normalizeNewlines(input.body).trim(),
  }
}

// ── 台账 ─────────────────────────────────────────────────────────────────────

/** 台账里的一条是不是形状对：缺字段 / 类型不对的条目丢掉（坏条目不该让整份台账失效）。 */
function isLedgerEntry(value: unknown): value is WikiLedgerEntry {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const row = value as Record<string, unknown>
  return (
    typeof row.hash === 'string' &&
    typeof row.reads === 'number' &&
    Number.isFinite(row.reads) &&
    typeof row.lastReadAt === 'number' &&
    Number.isFinite(row.lastReadAt) &&
    typeof row.updatedAt === 'number' &&
    Number.isFinite(row.updatedAt) &&
    typeof row.bytes === 'number' &&
    Number.isFinite(row.bytes)
  )
}

/** 空台账（文件坏了、没写过都落这里）。 */
function emptyLedger(): WikiLedger {
  return { version: WIKI_LEDGER_VERSION, entries: {} }
}

/**
 * 读台账。
 *
 * 坏文件的三种情形（不存在、不是合法 JSON、形状不对）一律按空表处理：台账只影响读次数
 * 排序与外部改动检测，为它抛错等于让整个知识库不可用。
 *
 * 超过 {@link WIKI_LEDGER_MAX} 页时按 `lastReadAt` 升序淘汰（最久没读的先走）；平手按 slug
 * 升序，保证换机器/换进程的淘汰结果一致。
 */
export function readWikiLedger(cwd: string): WikiLedger {
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(wikiLedgerFileOf(cwd), 'utf8')) as unknown
  } catch {
    return emptyLedger()
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return emptyLedger()
  const rows = (raw as Record<string, unknown>)['entries']
  if (rows === null || typeof rows !== 'object' || Array.isArray(rows)) return emptyLedger()
  const entries: Record<string, WikiLedgerEntry> = {}
  for (const [slug, row] of Object.entries(rows as Record<string, unknown>)) {
    if (!isWikiSlug(slug) || !isLedgerEntry(row)) continue
    entries[slug] = {
      reads: row.reads,
      lastReadAt: row.lastReadAt,
      updatedAt: row.updatedAt,
      hash: row.hash,
      bytes: row.bytes,
    }
  }
  const slugs = Object.keys(entries)
  if (slugs.length <= WIKI_LEDGER_MAX) return { version: WIKI_LEDGER_VERSION, entries }
  slugs.sort((a, b) => entries[a].lastReadAt - entries[b].lastReadAt || (a < b ? -1 : a > b ? 1 : 0))
  const kept = slugs.slice(slugs.length - WIKI_LEDGER_MAX)
  const trimmed: Record<string, WikiLedgerEntry> = {}
  for (const slug of kept) trimmed[slug] = entries[slug]
  return { version: WIKI_LEDGER_VERSION, entries: trimmed }
}

/** 写台账（原子写）。写失败返回 false，由调用方决定怎么回话。 */
function writeLedger(cwd: string, ledger: WikiLedger): boolean {
  try {
    writeAtomic(wikiLedgerFileOf(cwd), `${JSON.stringify(ledger, null, 2)}\n`)
    return true
  } catch {
    return false
  }
}

// ── 读页与列页 ───────────────────────────────────────────────────────────────

/**
 * 读一页（含原文）。
 *
 * 不存在、读不出来、坏页、文件名与页内 slug 对不上，一律返回 null。`meta.reads` 来自台账。
 */
export function readWikiPage(cwd: string, slug: string): { meta: WikiPageView; raw: string } | null {
  if (!isWikiSlug(slug)) return null
  let raw: string
  try {
    raw = readFileSync(wikiFileOf(cwd, slug), 'utf8')
  } catch {
    return null
  }
  const parsed = parseWikiPage(raw)
  if (parsed === null || parsed.meta.slug !== slug) return null
  const ledger = readWikiLedger(cwd)
  return { meta: { ...parsed.meta, reads: ledger.entries[slug]?.reads ?? 0 }, raw }
}

/**
 * 按 slug 精确判「这一页能不能读出来」（M5 的 wiki 指针闸门用）。
 *
 * 与 {@link readWikiPage} **同口径**：文件名与页内 slug 完全一致、front matter 能解析，
 * 才算存在。为什么不用 `existsSync(wikiFileOf(cwd, slug))`：大小写不敏感的文件系统上
 * `casepage.md` 会命中 `CasePage.md`，但页内 slug 是 `CasePage`，`read` 精确比对会失败
 * ——exists 判存在会把「读不出来的页」放行成一行死指针（测试代理 P3）。
 */
export function hasWikiPage(cwd: string, slug: string): boolean {
  return readWikiPage(cwd, slug) !== null
}

/** 扫一遍知识库目录：好页（按 slug 升序）+ 坏页数。列表、索引、`stat`、总量刹车共用。 */
function scanPages(cwd: string): { pages: WikiPageView[]; broken: number } {
  let names: string[]
  try {
    names = readdirSync(wikiDirOf(cwd))
  } catch {
    return { pages: [], broken: 0 }
  }
  const ledger = readWikiLedger(cwd)
  const pages: WikiPageView[] = []
  let broken = 0
  for (const name of names) {
    if (!name.endsWith('.md') || name === WIKI_INDEX_FILE || name.startsWith('.')) continue
    const slug = name.slice(0, -'.md'.length)
    if (!isWikiSlug(slug)) {
      broken += 1
      continue
    }
    let raw: string
    try {
      raw = readFileSync(join(wikiDirOf(cwd), name), 'utf8')
    } catch {
      broken += 1
      continue
    }
    const parsed = parseWikiPage(raw)
    if (parsed === null || parsed.meta.slug !== slug) {
      broken += 1
      continue
    }
    pages.push({ ...parsed.meta, reads: ledger.entries[slug]?.reads ?? 0 })
  }
  pages.sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0))
  return { pages, broken }
}

/** 列全部好页（按 slug 升序）；坏页不返回，由 {@link wikiStatOf} 报数量。 */
export function listWikiPages(cwd: string): WikiPageView[] {
  return scanPages(cwd).pages
}

/** 一条「被引用但页不存在」的死链。 */
export interface WikiMissingLink {
  /** 被 links 引用、但按 `readWikiPage` 同口径读不出来的页 slug。 */
  slug: string
  /** 引用它的页面（按 slug 升序、去重）。 */
  referencedBy: string[]
}

/**
 * 死链清单（M6-B3）：列出「被别的页 `links` 引用、但页不存在」的 slug，按引用次数降序。
 *
 * 为什么只读、不做修复：页可能是有意先占位的（打算以后建），自动建空页只会造坏页；
 * 给做梦轮一张「最该补的几张」清单，让它自己决定补页还是删 links 更稳。
 * 坏页的 links 看不到（front matter 解析失败），所以坏页不会出现在 `referencedBy` 里。
 *
 * @param limit - 最多返回几条（默认 {@link WIKI_MISSING_LIMIT}）。
 */
export function missingWikiLinks(cwd: string, limit: number = WIKI_MISSING_LIMIT): WikiMissingLink[] {
  const pages = listWikiPages(cwd)
  const existing = new Set(pages.map((page) => page.slug))
  const refs = new Map<string, Set<string>>()
  for (const page of pages) {
    for (const link of page.links) {
      if (existing.has(link)) continue
      const by = refs.get(link) ?? new Set<string>()
      by.add(page.slug)
      refs.set(link, by)
    }
  }
  const rows = [...refs.entries()].map(([slug, by]) => ({
    slug,
    referencedBy: [...by].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
  }))
  rows.sort(
    (a, b) =>
      b.referencedBy.length - a.referencedBy.length || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0),
  )
  const max = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : WIKI_MISSING_LIMIT
  return rows.slice(0, max)
}

// ── 索引 ─────────────────────────────────────────────────────────────────────

/** 一页在索引里的那一行（工具、注入、做梦提示词共用一条口径）。 */
function indexLineOf(page: WikiPageView): string {
  return `- ${page.slug} ${INDEX_SEPARATOR} ${page.summary}（${String(page.sources.length)} 源，用过 ${String(page.reads)} 次）`
}

/** 读 `index.md` 的原始行与字节数（缺失 / 读不出来按空索引算）。 */
function indexInfo(cwd: string): { lines: string[]; bytes: number } {
  let raw: string
  try {
    raw = readFileSync(wikiIndexFileOf(cwd), 'utf8')
  } catch {
    return { lines: [], bytes: 0 }
  }
  const lines = normalizeNewlines(raw)
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.trim() !== '')
  return { lines, bytes: Buffer.byteLength(raw, 'utf8') }
}

/**
 * 按现有好页重算 `index.md`（原子写）。
 *
 * 顺序按台账读次数**降序**，平手按 slug 升序：模型最近读过的页更可能在下一轮还要用，
 * 排在前面不容易被 `wikiInjectLines` 截掉。坏页与读不出来的页跳过；索引只写「- 行」，
 * 标题与省略行由读取方加（注入与 `/memory wiki stat` 共用同一份文件）。
 */
export function rebuildWikiIndex(cwd: string): WikiIndexInfo {
  const { pages } = scanPages(cwd)
  const sorted = [...pages].sort(
    (a, b) => b.reads - a.reads || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0),
  )
  const lines = sorted.map(indexLineOf)
  const text = lines.length === 0 ? '' : `${lines.join('\n')}\n`
  let written = true
  try {
    writeAtomic(wikiIndexFileOf(cwd), text)
  } catch {
    // 索引写不进去不影响页面本身：下一轮注入最多是旧索引，页面与台账都是新的
    written = false
  }
  return {
    pages: pages.length,
    totalBytes: pages.reduce((sum, page) => sum + page.bytes, 0),
    lines: lines.length,
    written,
  }
}

/**
 * 读索引行（给尾部注入与做梦提示词用）。
 *
 * 文件缺失 / 空 / 读不出来返回空数组；超过 `maxLines` 时保留前 `maxLines - 1` 行并补一行
 * 「还有 N 页没列」——**省略行也算在 maxLines 里**（D4：注入行数上限含省略行）。
 */
export function readWikiIndexLines(cwd: string, maxLines: number): string[] {
  const limit = typeof maxLines === 'number' && Number.isFinite(maxLines) ? Math.floor(maxLines) : 0
  if (limit < 1) return []
  const lines = indexInfo(cwd).lines
  if (lines.length === 0) return []
  if (lines.length <= limit) return lines
  const shown = Math.max(0, limit - 1)
  const omitted = lines.length - shown
  return [...lines.slice(0, shown), `（还有 ${String(omitted)} 页没列，用 wiki list 看）`]
}

// ── 写页 ─────────────────────────────────────────────────────────────────────

/** 字符二元组集合：总量刹车回吐「最像的页」的粗排用（不做分词，中文也适用）。 */
function bigramsOf(text: string): Set<string> {
  const flat = text.toLowerCase().replace(/\s+/gu, '')
  const grams = new Set<string>()
  for (let index = 0; index + 1 < flat.length; index += 1) grams.add(flat.slice(index, index + 2))
  return grams
}

/** Jaccard 重叠度：两个集合的交集 / 并集。都没有文字时按 0 算。 */
function overlapScore(left: Set<string>, right: Set<string>): number {
  if (left.size === 0 || right.size === 0) return 0
  let shared = 0
  for (const gram of left) if (right.has(gram)) shared += 1
  return shared / (left.size + right.size - shared)
}

/**
 * 总量刹车触发时挑最像的几页：按 title + summary + slug 的字符二元组重叠度排序，
 * 平手按 slug 升序。一个都不重叠时退化成按 slug 取前三（至少让模型看见盘上有什么）。
 * 绝不抛错——回吐候选是帮忙，不是这次写入的前提。
 *
 * 导出给调用方复用（`write` 的总量刹车与 `read` 未命中回执同一套排序，避免 B 再抄一份）：
 *
 * ```ts
 * const candidates = similarPages(listWikiPages(cwd), { slug, title: '', summary: '', sources: [], body: '' }, 3)
 * ```
 */
export function similarPages(pages: readonly WikiPageView[], page: WikiPageInput, limit: number): string[] {
  const target = bigramsOf(`${page.title}${page.summary}${page.slug}`)
  const ranked = pages
    .filter((candidate) => candidate.slug !== page.slug)
    .map((candidate) => ({
      slug: candidate.slug,
      score: overlapScore(target, bigramsOf(`${candidate.title}${candidate.summary}${candidate.slug}`)),
    }))
    .sort((a, b) => b.score - a.score || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0))
  return ranked.slice(0, limit).map((row) => row.slug)
}

/** 坏页重建时给旧原文留的副本文件名：`<页>.md.bak.<毫秒>`，同名再撞就追加 `-<n>`。 */
function backupBrokenPage(file: string, raw: string): string {
  const base = `${file}.bak.${String(Date.now())}`
  let target = base
  let index = 0
  while (existsSync(target) && index < 1000) {
    index += 1
    target = `${base}-${String(index)}`
  }
  try {
    writeFileSync(target, raw, 'utf8')
  } catch {
    return ''
  }
  trimBrokenBackups(file)
  return target
}

/**
 * 坏页 `.bak` 只留最近几份（M6-B3c）。
 *
 * 以前每次坏页重建都写一份 `<页>.md.bak.<毫秒>`，没有回收路径、不计入总量刹车、也不进
 * `stat`（`scanPages` 只认 `.md` 结尾）——外部反复改坏 + 做梦反复重建会让它无限长
 * （§15.4 第 16 条）。这里保留「毫秒命名 + 上限」方案（不改成固定单份：保留几版旧原文比
 * 只留最后一版安全，磁盘成本又可算）。清理失败只吞掉：备份本身已经写成，回收只是维护。
 */
function trimBrokenBackups(file: string): void {
  const dir = dirname(file)
  const prefix = `${basename(file)}.bak.`
  const stale: Array<{ name: string; at: number }> = []
  try {
    for (const name of readdirSync(dir)) {
      if (!name.startsWith(prefix)) continue
      try {
        stale.push({ name, at: statSync(join(dir, name)).mtimeMs })
      } catch {
        // 读不到 mtime 的当不存在（不删它，也不参与排序）
      }
    }
  } catch {
    return
  }
  if (stale.length <= WIKI_BAK_KEEP) return
  // 新的在前，超出上限的（最老的几份）删掉；同毫秒并列时按文件名兜底，保证结果确定。
  stale.sort((a, b) => b.at - a.at || (a.name < b.name ? 1 : a.name > b.name ? -1 : 0))
  for (const item of stale.slice(WIKI_BAK_KEEP)) {
    try {
      rmSync(join(dir, item.name), { force: true })
    } catch {
      // 删不掉只是多留一份旧副本，不影响这次重建
    }
  }
}

/** 大小写不敏感文件系统上，找与 slug 仅大小写不同的已有页文件名（S3 回执点明用）。 */
function caseClashOf(cwd: string, slug: string): string {
  let names: string[]
  try {
    names = readdirSync(wikiDirOf(cwd))
  } catch {
    return ''
  }
  const lowered = slug.toLowerCase()
  for (const name of names) {
    if (!name.endsWith('.md')) continue
    const stem = name.slice(0, -'.md'.length)
    if (stem === slug) continue
    if (stem.toLowerCase() === lowered) return stem
  }
  return ''
}

/**
 * 写一页（新建或覆盖）。
 *
 * 顺序（每一步都是「先算清楚再动盘」）：
 *   1. 结构校验（不通过原样回执，一个字节都不写）；
 *   2. 单页字节上限；
 *   3. 死链：links 指向的页必须已存在（D6 的规矩，在存储层执行）；
 *   4. 外部改动检测：页已存在且**读得出来**时，磁盘 hash 必须等于台账里记的那一号；不等
 *      或台账没这页 → 拒，让模型先 `read` 一次（read 会把台账 hash 同步成磁盘现状）。
 *      **坏页例外**：front matter 被外部改坏后 `read` 永远读不回来、hash 也永远同步不了，
 *      此时允许 write 直接重建（重建前把旧原文另存 `<页>.md.bak.<毫秒>`，不静默丢内容）；
 *   5. 总量：按「其它页字节 + 这一页字节」算，超页数 / 超总字节整页不写，回吐最像的页；
 *   6. 原子写页面 → 更新台账 → 重算索引。
 *
 * 安检（`scanThreat`）**不在这里做**：调用方要对 title / summary / sources / body **四样
 * 一起**过一遍再调本函数——sources 会原样落进 front matter，`wiki read` 时整页原文又回到
 * 模型，漏检它等于开了个绕过口。
 *
 * 任何异常都折成 `ok:false`，不向调用方抛；拒收时页面与索引保持原样（死链 / 刹车 /
 * 外部改动检测都在写之前）。
 *
 * @param cwd - 工作目录（决定知识库落在哪个工作区）。
 * @param input - 页面内容。
 * @param limits - 三道刹车。
 * @param now - 写入时刻（毫秒，测试传假时钟；`updated` 取它的 UTC 日期）。
 */
export function writeWikiPage(
  cwd: string,
  input: WikiPageInput,
  limits: WikiWriteLimits,
  now: number,
): WikiWriteResult {
  const invalid = validateWikiInput(input)
  if (invalid !== '') return { ok: false, error: invalid, notes: '' }
  const page = normalizeWikiInput(input)
  const maxPageBytes = positiveLimit(limits?.maxPageBytes ?? 0, 8192)
  const maxPages = positiveLimit(limits?.maxPages ?? 0, 200)
  const totalBytes = positiveLimit(limits?.totalBytes ?? 0, 524_288)
  const text = renderWikiPage(page, dateStamp(now))
  const bytes = Buffer.byteLength(text, 'utf8')
  if (bytes > maxPageBytes) {
    return {
      ok: false,
      error: `这一页 ${kbText(bytes)} KB，超过 ${kbText(maxPageBytes)} KB；拆成两页，或把次要部分删掉`,
      notes: '',
    }
  }
  for (const link of page.links ?? []) {
    if (readWikiPage(cwd, link) === null) {
      return {
        ok: false,
        error: `links 里的「${link}」页还不存在（或者是坏页）；先建那一页，或者去掉这个链接`,
        notes: '',
      }
    }
  }
  const file = wikiFileOf(cwd, page.slug)
  const ledger = readWikiLedger(cwd)
  let backupPath = ''
  /** 坏页重建要留的旧原文：先记住，等总量刹车过了再落 `.bak`（审查 S4：失败分支不留新文件）。 */
  let brokenRaw: string | null = null
  if (existsSync(file)) {
    let raw: string
    try {
      raw = readFileSync(file, 'utf8')
    } catch (error) {
      return { ok: false, error: `wiki/${page.slug}.md 读不出来：${messageOf(error)}`, notes: '' }
    }
    const parsedDisk = parseWikiPage(raw)
    const readable = parsedDisk !== null && parsedDisk.meta.slug === page.slug
    if (!readable) {
      // 审查 M3：大小写不敏感的文件系统（Windows/macOS）上 `Page.md` 与请求的 `page` 命中的
      // 是同一个文件，解析出来的 slug 与请求仅大小写不同。以前会走「坏页重建」把它覆盖成
      // `page`，等于换掉页面身份——指向 `Page` 的 wiki 指针与别的页 `links: [Page]` 全成死链。
      // 这种情况直接拒收：按 M3 拒绝，不做大小写规范化（Q5）。
      let clash = ''
      if (parsedDisk !== null && parsedDisk.meta.slug.toLowerCase() === page.slug.toLowerCase()) {
        clash = parsedDisk.meta.slug
      } else if (parsedDisk === null) {
        // front matter 坏掉时拿不到页内 slug，按目录里的实际文件名判（大小写敏感文件系统上
        // 可能真的并存 `Page.md` 与 `page.md`）。
        clash = caseClashOf(cwd, page.slug)
      }
      if (clash !== '') {
        return {
          ok: false,
          error: `磁盘上已有大小写不同的同名页 wiki/${clash}.md，slug 请保持一致`,
          notes: '',
        }
      }
      // 坏页例外（M2）：readWikiPage 返回 null、bumpWikiRead 也不同步 hash，走「先 read 一次」
      // 是条死路。这里允许直接重建，但等总量刹车过了再留 `.bak`——用户的编辑永远优先，不许静默丢。
      brokenRaw = raw
    } else {
      const known = ledger.entries[page.slug]
      if (known === undefined) {
        // S3：大小写不敏感的文件系统（Windows/macOS）上 `Page.md` 与 slug `page` 命中同一个
        // 文件，只说「台账里没有记录」会让模型去 read 一个 slug 对不上的页，白烧一轮。
        const clash = caseClashOf(cwd, page.slug)
        const why = clash === '' ? '（可能是手动放进去的）' : `（磁盘上已有大小写不同的同名页 wiki/${clash}.md，slug 请与它保持一致）`
        return {
          ok: false,
          error: `wiki/${page.slug}.md 在磁盘上有，但台账里没有它的记录${why}。先 wiki read 一次再改`,
          notes: '',
        }
      }
      if (known.hash !== contentHash(raw)) {
        return { ok: false, error: '这一页被外部改过（编辑器/别的进程），先 wiki read 一次再改', notes: '' }
      }
    }
  }
  const scanned = scanPages(cwd)
  const others = scanned.pages.filter((item) => item.slug !== page.slug)
  const otherBytes = others.reduce((sum, item) => sum + item.bytes, 0)
  const nextPages = others.length + 1
  const nextBytes = otherBytes + bytes
  if (nextPages > maxPages || nextBytes > totalBytes) {
    const candidates = similarPages(scanned.pages, page, WIKI_CANDIDATES_ON_FULL)
    const hint =
      candidates.length === 0
        ? ''
        : `\n最像的 ${String(candidates.length)} 页：${candidates.join('、')}`
    return {
      ok: false,
      error:
        `已经 ${String(scanned.pages.length)} 页 / ${kbText(sumOf(scanned.pages))} KB（上限 ` +
        `${String(maxPages)} 页 / ${kbText(totalBytes)} KB），先合并或归档；` +
        `页数已经超了就先 archive 到上限以下再来改。` +
        `这一页写进去会到 ${String(nextPages)} 页 / ${kbText(nextBytes)} KB。${hint}`,
      notes: '',
    }
  }
  // S4：总量刹车与死链都过了才给坏页留 `.bak`——之前先备份会让「这次没写进去」也落一个文件。
  if (brokenRaw !== null) {
    backupPath = backupBrokenPage(file, brokenRaw)
    if (backupPath === '') {
      return {
        ok: false,
        error: `wiki/${page.slug}.md 已经损坏（front matter 读不出来），想重建但旧内容备份失败；先 wiki archive 归档再重建`,
        notes: '',
      }
    }
  }
  try {
    writeAtomic(file, text)
  } catch (error) {
    return { ok: false, error: `写 wiki/${page.slug}.md 失败：${messageOf(error)}`, notes: '' }
  }
  const previous = ledger.entries[page.slug]
  ledger.entries[page.slug] = {
    reads: previous?.reads ?? 0,
    lastReadAt: previous?.lastReadAt ?? 0,
    updatedAt: Number.isFinite(now) ? now : Date.now(),
    hash: contentHash(text),
    bytes,
  }
  const ledgerOk = writeLedger(cwd, ledger)
  const indexWritten = rebuildWikiIndex(cwd).written
  if (!ledgerOk) {
    return {
      ok: false,
      error: `页面已写入 wiki/${page.slug}.md，但台账保存失败；下次改这一页前先 wiki read 一次同步`,
      notes: '',
      indexWritten,
    }
  }
  const parsed = parseWikiPage(text)
  const view: WikiPageView =
    parsed === null
      ? {
          slug: page.slug,
          title: page.title,
          summary: page.summary,
          sources: page.sources,
          links: page.links ?? [],
          updated: dateStamp(now),
          bytes,
          reads: previous?.reads ?? 0,
        }
      : { ...parsed.meta, bytes, reads: previous?.reads ?? 0 }
  const rebuilt = backupPath === '' ? '' : `；原页已损坏读不出来，旧内容备份在 wiki/${basename(backupPath)}`
  return {
    ok: true,
    notes: `已写页 wiki/${page.slug}.md（${String(page.sources.length)} 源，${String(bytes)} 字节）${rebuilt}`,
    page: view,
    indexWritten,
  }
}

/** 扫描结果里所有页的字节和（回执里说「现在总共多少」用）。 */
function sumOf(pages: readonly WikiPageView[]): number {
  return pages.reduce((sum, page) => sum + page.bytes, 0)
}

// ── 归档 ─────────────────────────────────────────────────────────────────────

/** 归档目录里现在有几个 `.md` 文件（`stat` 的 `archived`）。 */
function archivedCount(cwd: string): number {
  try {
    return readdirSync(wikiArchiveDirOf(cwd)).filter((name) => name.endsWith('.md')).length
  } catch {
    return 0
  }
}

/**
 * 归档文件名找空位：`<slug>.md` → `<slug>.<stamp>.md` → `<slug>.<stamp>-1.md` → …
 *
 * 为什么不用「查一次 `<slug>.md`、冲突就用 `<slug>.<stamp>.md`」：同一毫秒（假时钟、系统
 * 时钟回拨、VM 调时）第二次归档会撞上 `<slug>.<stamp>.md`，第三次直接 rename 覆盖第二份
 * ——等于删掉一版证据，违背「只移不删」。所以这里一路找到第一个不存在的名字，绝不覆盖。
 */
function freeArchivePath(archiveDir: string, slug: string, stamp: number): string {
  const plain = join(archiveDir, `${slug}.md`)
  if (!existsSync(plain)) return plain
  for (let index = 0; index < 1000; index += 1) {
    const candidate =
      index === 0
        ? join(archiveDir, `${slug}.${String(stamp)}.md`)
        : join(archiveDir, `${slug}.${String(stamp)}-${String(index)}.md`)
    if (!existsSync(candidate)) return candidate
  }
  // 极端情况（同毫秒同名已有一千份）：退回随机后缀，仍然一个字节都不覆盖
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const candidate = join(archiveDir, `${slug}.${String(stamp)}-${Math.random().toString(36).slice(2, 10)}.md`)
    if (!existsSync(candidate)) return candidate
  }
  throw new Error('归档目录里同名文件太多，找不到空位')
}

/**
 * 归档一页：文件移进 `.archive/`，从台账与索引里摘掉。**只移不删**，归档过的页永远能翻回。
 *
 * 同名文件冲突时按 `<slug>.md` → `<slug>.<时刻>.md` → `<slug>.<时刻>-<n>.md` 找到第一个
 * 空位再 rename；同一毫秒里归档多次也不会覆盖上一份——那等于删掉证据。
 * 页面不存在 / 已经归档过，分别给可操作的回执。
 */
export function archiveWikiPage(cwd: string, slug: string, now: number): WikiArchiveResult {
  if (!isWikiSlug(slug)) {
    return { ok: false, error: `slug 不合法（只允许字母、数字、中文、下划线、短横线）：「${slug}」` }
  }
  const file = wikiFileOf(cwd, slug)
  if (!existsSync(file)) {
    if (existsSync(join(wikiArchiveDirOf(cwd), `${slug}.md`))) {
      return { ok: false, error: `知识库页面 wiki/${slug}.md 已经归档过了（在 .archive/ 里），没有可再归档的文件` }
    }
    return { ok: false, error: `知识库页面 wiki/${slug}.md 不存在，没有可归档的文件` }
  }
  const archiveDir = wikiArchiveDirOf(cwd)
  const stamp = Number.isFinite(now) ? Math.floor(now) : Date.now()
  let target = join(archiveDir, `${slug}.md`)
  try {
    mkdirSync(archiveDir, { recursive: true })
    target = freeArchivePath(archiveDir, slug, stamp)
    renameSync(file, target)
  } catch (error) {
    return { ok: false, error: `归档 wiki/${slug}.md 失败：${messageOf(error)}` }
  }
  const ledger = readWikiLedger(cwd)
  if (ledger.entries[slug] !== undefined) {
    delete ledger.entries[slug]
    writeLedger(cwd, ledger)
  }
  rebuildWikiIndex(cwd)
  return { ok: true, archivePath: target }
}

// ── 90 天未读自动归档（M6-B3b）──────────────────────────────────────────────

/** 一次自动归档的结果：成功了哪几页、几页失败（失败不改任何东西，只记数）。 */
export interface WikiAutoArchiveResult {
  /** 真的移进 `.archive/` 的页 slug（按归档顺序）。 */
  archived: string[]
  /** 归档失败的页数（只记不炸，下一次还会再试）。 */
  failed: number
}

/**
 * 一页的「有效更新时间」（自动归档的陈旧判据）。
 *
 * 优先用台账里的写入时刻（工具写页会记）；手抄/外部放进来的页台账里没有记录，退而用
 * front matter 的 `updated` 日期（UTC 零点）；再读不出来才退文件 mtime。三个来源都拿不到
 * 就当「不知道多旧」= 永远不自动归档（宁可少收，不许误收）。
 */
function updatedTimeOf(page: WikiPageView, row: WikiLedgerEntry | undefined, file: string): number {
  if (row !== undefined && row.updatedAt > 0) return row.updatedAt
  if (page.updated !== '') {
    const stamp = Date.parse(`${page.updated}T00:00:00Z`)
    if (Number.isFinite(stamp)) return stamp
  }
  try {
    return statSync(file).mtimeMs
  } catch {
    return Number.NaN
  }
}

/**
 * 把「从未读过、且 `updated` 超过 90 天」的页自动移进 `.archive/`（M6-B3b，§16.4 第 10 条）。
 *
 * 为什么挑「从未读过」：读过的页至少说明有人要过它，贸然归档会把还在用的页从索引里摘掉；
 * 从没读过的 90 天旧页更可能是建完就忘的废话。为什么有上限（默认 3 页）：一次清掉半库
 * 会让尾部注入的索引突然变脸，分几轮收更稳。失败只记数、不抛：调用方是做梦开始与
 * `/memory wiki stat`，维护动作不该把这两条路弄挂。
 *
 * 归档复用 {@link archiveWikiPage}：只移不删、台账摘掉、索引重算都是同一套口径。
 *
 * **跳过被活页 links 引用的页**（M6 复审 P2-3）：自动归档只从 wiki 目录把页移进 `.archive/`，
 * 若另一张活页的 `links` 还指着它，这一搬就让活页立刻多出一条死链（`wiki missing` 会报、
 * 做梦提示会教模型补页）。所以先扫一遍可解析页面的 links 集合，被引用的一律跳过；坏页
 * 解析不出 links，不参与这个集合（它们本来也不在 `pages` 里）。
 *
 * 单次上限 {@link WIKI_AUTO_ARCHIVE_LIMIT}（3 页），**不计入**每轮做梦的写页/归档预算
 * （`wikiPagesPerDream` 与 `DREAM_WIKI_ARCHIVES_PER_TURN` 只记 `wiki` 工具里的真写入）：
 * 这是维护动作，不进模型可见的「这一轮还能写几页」那笔账。
 *
 * @param now - 判定基准时刻（毫秒；做梦/命令都可以传自己的时钟）。
 * @param limit - 单次最多归档几页。
 */
export function archiveStaleWikiPages(
  cwd: string,
  now: number,
  limit: number = WIKI_AUTO_ARCHIVE_LIMIT,
): WikiAutoArchiveResult {
  const at = Number.isFinite(now) ? now : Date.now()
  const max = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : WIKI_AUTO_ARCHIVE_LIMIT
  const out: WikiAutoArchiveResult = { archived: [], failed: 0 }
  if (max === 0) return out
  const { pages } = scanPages(cwd)
  if (pages.length === 0) return out
  // 被任何可解析页面 links 引用的 slug：自动归档这些页会立刻造出死链（P2-3）。
  const referenced = new Set<string>()
  for (const page of pages) {
    for (const link of page.links) referenced.add(link)
  }
  const ledger = readWikiLedger(cwd)
  const threshold = at - WIKI_AUTO_ARCHIVE_AGE_MS
  const stale = pages
    .map((page) => {
      const row = ledger.entries[page.slug]
      const neverRead = row === undefined || (row.reads === 0 && row.lastReadAt === 0)
      const updatedAt = updatedTimeOf(page, row, wikiFileOf(cwd, page.slug))
      return { page, neverRead, updatedAt }
    })
    .filter(
      (item) =>
        item.neverRead &&
        Number.isFinite(item.updatedAt) &&
        item.updatedAt < threshold &&
        // P2-3：被活页 links 指着的页不自动归档，否则搬完就是一条死链。
        !referenced.has(item.page.slug),
    )
    .sort(
      (a, b) =>
        a.updatedAt - b.updatedAt || (a.page.slug < b.page.slug ? -1 : a.page.slug > b.page.slug ? 1 : 0),
    )
  for (const item of stale.slice(0, max)) {
    const result = archiveWikiPage(cwd, item.page.slug, at)
    if (result.ok) out.archived.push(item.page.slug)
    else out.failed += 1
  }
  return out
}

// ── 读数与读计数 ─────────────────────────────────────────────────────────────

/**
 * `/memory wiki stat` 与工具侧 `stat` 的读数。
 *
 * @param cwd - 工作目录。
 * @param enabled - 知识库开关（**必填**：由调用方从配置传入）。存储层不知道设置，不给默认值
 *   是为了让漏传在 `tsc` 阶段就红，而不是让 stat 静默报「关着」。
 */
export function wikiStatOf(cwd: string, enabled: boolean): WikiStat {
  const scanned = scanPages(cwd)
  const index = indexInfo(cwd)
  return {
    enabled,
    pages: scanned.pages.length,
    bytes: sumOf(scanned.pages),
    indexLines: index.lines.length,
    indexBytes: index.bytes,
    brokenPages: scanned.broken,
    archived: archivedCount(cwd),
  }
}

/**
 * 记一次 `read`：读次数 +1、最后读时刻 = now、台账 hash 同步成磁盘现状。
 *
 * 为什么 read 要同步 hash：用户用编辑器手改过页面后，模型读一遍就等于「我认了现状」，
 * 下一次 write 才不会被外部改动检测挡住。写台账失败不影响这次 read 的结果（吞掉）。
 *
 * 坏页（front matter 读不出来）不在这里同步：它本来就 `read` 不到，修它的路是
 * `write` 直接重建（坏页允许覆盖，旧原文留 `.bak`）或 `archive` 归档后重建。
 *
 * @returns 台账有没有真的落盘：读分支据此回吐实际读次数（审查 S5：写失败时不能报 +1）。
 */
export function bumpWikiRead(cwd: string, slug: string, now: number): boolean {
  if (!isWikiSlug(slug)) return false
  let raw: string
  try {
    raw = readFileSync(wikiFileOf(cwd, slug), 'utf8')
  } catch {
    return false
  }
  const parsed = parseWikiPage(raw)
  if (parsed === null || parsed.meta.slug !== slug) return false
  try {
    const ledger = readWikiLedger(cwd)
    const previous = ledger.entries[slug]
    ledger.entries[slug] = {
      reads: (previous?.reads ?? 0) + 1,
      lastReadAt: Number.isFinite(now) ? now : Date.now(),
      updatedAt: previous?.updatedAt ?? 0,
      hash: contentHash(raw),
      bytes: Buffer.byteLength(raw, 'utf8'),
    }
    return writeLedger(cwd, ledger)
  } catch {
    // 读计数写不进去只是少一次统计，不影响这次 read 的内容
    return false
  }
}
