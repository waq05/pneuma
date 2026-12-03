/**
 * 指针降级（M4）：把一条长记忆改写成一行指针，正文搬进 `~/.dsc/memory/notes/`。
 *
 * 为什么降级：三格记忆总共只有 5,775 字（2200 + 1375 + 2200），一格用到 90% 时模型
 * 再想记新事实就只剩两条路——删掉旧条目，或者把长条目改短。指针给了第三种选择：
 * 记忆格里只留一行「详见 notes/<文件名>.md —— 摘要」，正文原样落进 notes/ 文件；
 * 注入时只占那一行，模型要细节再用 `read` 打开文件。旧正文一个字都不丢。
 *
 * 格式（严格，不给模糊空间）：
 *
 * ```
 * 详见 notes/pnpm-构建口径.md —— 本仓库构建必须先跑 build 再跑 check
 * ```
 *
 * - 动词固定 `详见`，目录只认 `notes` 与 `wiki`（`wiki` 留给 M5，M4 的写入路径一律拒）；
 * - slug 走 {@link isNotesSlug}：字母 / 数字 / 中文 / 下划线 / 短横线，不含点、斜杠、空白；
 * - 摘要必须**原样取自这条正文**（调用方校验子串），最长 {@link DEMOTE_MAX_SUMMARY} 字；
 * - 整行最长 {@link POINTER_MAX_CHARS} 字，超了就不当指针（按普通正文走原逻辑，不降级）。
 *
 * 失败怎么算：写 notes 文件失败（slug 非法 / 已有别的内容 / 写盘报错）返回 `ok:false`
 * 与给人看的原因；调用方（`memory.ts` 的 `applyMemoryOperations`）据此整批不写格子——
 * 先把正文落好再写指向它的指针，绝不允许出现「指针在、正文没了」。
 *
 * 导入方向：本文件**不许** import `memory.ts`（防环），只用 `dscPath`、`memory-lock.ts`
 * 与 node 内置模块；`memory.ts` 单方向 import 它。
 *
 * @module dsc/plugins/memory/memory-demote
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { dscPath } from '../../core/path-policy.js'
import { acquireFileLock } from './memory-lock.js'

/** 指针行的前缀（与设计稿 §M4 的格式一致）。 */
export const POINTER_VERB = '详见'

/** 缺省降级线：一格用到 90% 才开始降级。 */
export const DEFAULT_DEMOTE_AT_PERCENT = 90

/** 值得降级的最短正文：再短的话指针省不下额度，还丢了注入细节。 */
export const DEMOTE_MIN_CHARS = 200

/** 指针摘要的最大长度：指针本身要短，否则等于没降级。 */
export const DEMOTE_MAX_SUMMARY = 120

/** 指针行整行的最大长度：超过就不当指针（按普通正文处理，不降级）。 */
export const POINTER_MAX_CHARS = 160

/** 一行指针的严格形状（`——` 是两个 U+2014；摘要里不许有换行）。 */
const POINTER_PATTERN = /^详见\s+(notes|wiki)\/([^\s/\\]+)\.md\s+——\s*(.+)$/u

/** slug 的合法形状：开头是字母 / 数字 / 中文，后面只许字母、数字、中文、下划线、短横线。 */
const NOTES_SLUG_PATTERN = /^[A-Za-z0-9\u4e00-\u9fff][A-Za-z0-9\u4e00-\u9fff_-]{0,63}$/u

/** 解析出来的一行指针。 */
export interface ParsedPointer {
  /** `notes` = 正文在 `~/.dsc/memory/notes/`；`wiki` 留给 M5。 */
  kind: 'notes' | 'wiki'
  /** 文件名去掉 `.md` 的部分。 */
  slug: string
  /** `——` 后面那句话，必须原样取自原条目。 */
  summary: string
}

/**
 * 解析一行指针；不是指针返回 null。
 *
 * 判据从严：动词、目录、`.md`、`——` 分隔与摘要缺一不可；slug 与摘要长度也在这里卡住。
 * 任何一条不满足都返回 null——调用方会把它当普通正文，走原来的改写逻辑。
 */
export function parsePointer(text: string): ParsedPointer | null {
  const line = text.trim()
  if (line === '' || line.length > POINTER_MAX_CHARS) return null
  const matched = POINTER_PATTERN.exec(line)
  if (matched === null) return null
  const kind = matched[1] as 'notes' | 'wiki'
  const slug = matched[2] as string
  if (!isNotesSlug(slug)) return null
  const summary = (matched[3] as string).trim()
  if (summary === '' || summary.length > DEMOTE_MAX_SUMMARY) return null
  return { kind, slug, summary }
}

/** 拼一行指针（渲染 + 单测共用）。 */
export function pointerText(slug: string, summary: string): string {
  return `${POINTER_VERB} notes/${slug}.md —— ${summary.trim()}`
}

/** `notes/` 目录绝对路径（`~/.dsc/memory/notes`）。 */
export function notesDir(): string {
  return join(dscPath('memory'), 'notes')
}

/** 一个 slug 对应的文件绝对路径。 */
export function notesFileOf(slug: string): string {
  return join(notesDir(), `${slug}.md`)
}

/** slug 合法性：`[A-Za-z0-9\u4e00-\u9fff][A-Za-z0-9\u4e00-\u9fff_-]{0,63}`，不含点、斜杠、空白。 */
export function isNotesSlug(slug: string): boolean {
  return NOTES_SLUG_PATTERN.test(slug)
}

/**
 * 幂等命中时把 notes 文件的 mtime 摸到「现在」。
 *
 * 为什么要摸（M6 复审 P2-8）：`/memory prune` 回收孤儿 notes 的判据是「没有任何记忆指针
 * 引用它、且 mtime 超过 30 天」（见 `index.ts` 的 `pruneNotesAndReport`）。同一轮降级被重试
 * 时会走到幂等分支；如果这里不刷新 mtime，一份**刚刚**又被引用到的正文会顶着旧 mtime，
 * 被当成孤儿删掉——内容明明在、指针明明指着它。
 *
 * 只刷新时间戳：摸不到 mtime 也不改变「内容已经在了」这个结论，所以失败静默。
 */
function touchNotesFile(file: string): void {
  try {
    const now = new Date()
    utimesSync(file, now, now)
  } catch {
    // 时间戳刷不动不影响幂等成功；最坏结果是这份 notes 早一轮被回收
  }
}

/**
 * 把旧正文写进 `notes/<slug>.md`。
 *
 * - 文件不存在 → 原子写（同目录 tmp + rename）；
 * - 已存在且内容相同 → 幂等成功（顺手刷新 mtime，避免被 30 天孤儿回收误判，见
 *   {@link touchNotesFile}）；
 * - 已存在且内容不同 → 拒绝（绝不覆盖：notes/ 里可能是用户手改过的正文）；
 * - slug 非法 / 写盘失败 → 返回 `ok:false` 与给人看的原因。
 *
 * 跨进程（M6，旧账 5c）：同一 slug 被两个宿主同时以不同正文降级时，原来后 `rename` 的会
 * 盖掉先写的（单进程内会拒，跨进程不会）。现在「判存在 → 写 tmp → rename」整段在该文件的
 * 锁里（`memory-lock.ts` 的 mkdir 锁目录，同步 API），拿不到锁就如实失败、绝不在锁外写。
 */
export function writeNotesBody(slug: string, body: string): { ok: boolean; path?: string; error?: string } {
  if (!isNotesSlug(slug)) {
    return { ok: false, error: `note 文件名不合法（只允许字母、数字、中文、下划线、短横线）：「${slug}」` }
  }
  const text = body.trim()
  if (text === '') return { ok: false, error: '要搬进 notes 的正文是空的' }
  const file = notesFileOf(slug)
  const lock = acquireFileLock(file)
  if (!lock.ok) return { ok: false, error: `写 notes/${slug}.md 失败：${lock.error}` }
  try {
    if (existsSync(file)) {
      const existing = readFileSync(file, 'utf8')
      if (existing.trim() === text) {
        touchNotesFile(file)
        return { ok: true, path: file }
      }
      return { ok: false, error: `notes/${slug}.md 里已经有别的内容了，绝不覆盖` }
    }
    mkdirSync(dirname(file), { recursive: true })
    const tmp = `${file}.tmp-${String(process.pid)}-${String(Date.now())}`
    try {
      writeFileSync(tmp, `${text}\n`, 'utf8')
      // 写 tmp 期间别人抢先建了同名文件：按「已存在」的规矩重新判一次，绝不 rename 覆盖。
      if (existsSync(file)) {
        const existing = readFileSync(file, 'utf8')
        if (existing.trim() === text) {
          touchNotesFile(file)
          return { ok: true, path: file }
        }
        return { ok: false, error: `notes/${slug}.md 里已经有别的内容了，绝不覆盖` }
      }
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
    return { ok: true, path: file }
  } catch (error) {
    return { ok: false, error: `写 notes/${slug}.md 失败：${error instanceof Error ? error.message : String(error)}` }
  } finally {
    lock.release()
  }
}
