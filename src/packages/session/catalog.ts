/**
 * 侧栏会话目录：把「会话在列表里」当成一条**客户端事实**维护，而不是每次扫盘算出的快照。
 *
 * 为什么需要它（2026-12-07 报障）：点「新会话」发第一条消息，那一轮里侧栏的行会消失、
 * 顶栏标题退回「新会话」，一轮结束又自己好了。根因是旧的刷新方式把扫盘结果**整份覆盖**
 * 缓存：而 `Session.write()` 先把 `metaWritten` 置真、写入流才异步打开文件
 * （`src/core/session.ts:1431` 与 `:1451`），这段窗口期里 `persisted === true` 但磁盘上
 * 还读不到这个会话——补行判据 `!persisted` 已经不成立、扫盘又扫不到，那一行就被抹掉了。
 *
 * dsh 是另一套做法（`packages/api/session-controller/src/client/sessions/manager.ts:483`）：
 * 新建会话成功就先往目录里写一行占位，之后每次刷新都是**合并**，只有显式的 remove 才删行。
 * 这里照搬这条规矩，落到 numa 的磁盘权威语义上：
 *
 * - 扫盘是权威（外部删了文件，行该消失）——但只对**已经被扫盘确认过**的行生效；
 * - 本地补的行（当前会话）不会被扫盘的「没看到」删掉，它只能被显式换掉；
 * - `unsaved` 与 dsh 的 `blank` 同向：只会从 true 翻成没有，不会翻回来。
 *
 * 纯内存、无 I/O，行从哪来全由调用方决定——这样每条不变量都能单测钉住。
 *
 * @module dsc/packages/session/catalog
 */
import type { SessionSummary } from '@pneuma/runtime/services/types.js'

/** 目录里的一行。 */
interface CatalogRow {
  summary: SessionSummary
  /**
   * true = 这一行来自一次成功的扫盘，磁盘上有据可查；
   * false = 宿主给当前会话补的本地行（文件可能还没出现）。
   */
  confirmed: boolean
}

/**
 * 会话目录。
 *
 * 调用方只做四件事：扫盘成功就 {@link applyScan}，当前会话变了就 {@link hold}，
 * 归档/删除成功就 {@link drop}，读列表用 {@link list}。
 */
export class SessionCatalog {
  private readonly rows = new Map<string, CatalogRow>()
  /** 对外快照：内容没变时保持同一引用，免得消费方每次读都当成新数据。 */
  private snapshot: SessionSummary[] = []
  private dirty = false

  /**
   * 用一次成功的扫盘合并目录。
   *
   * 合并规则三条：扫到的覆盖（磁盘是权威）；扫不到的**已确认**行删掉（外部删除）；
   * 扫不到的本地行留着（窗口期读不到不等于没有）。
   *
   * 注意：扫盘抛错时不要调这个函数——那会把一次读失败当成「所有会话都没了」。
   */
  applyScan(scanned: readonly SessionSummary[]): void {
    const seen = new Set<string>()
    for (const summary of scanned) {
      seen.add(summary.id)
      this.rows.set(summary.id, { summary, confirmed: true })
    }
    for (const [id, row] of [...this.rows]) {
      if (seen.has(id)) continue
      if (!row.confirmed) continue
      this.rows.delete(id)
    }
    this.dirty = true
  }

  /**
   * 写一条本地行（当前会话）。同一时刻最多留一条：新的一来，上一条本地行就让位。
   *
   * 两条分支：目录里已有这一行的**扫盘真行**时只翻 `unsaved`（不拿本地字段盖掉
   * title / updatedAt 这些只有磁盘才知道的值）；否则整行写入。
   */
  hold(summary: SessionSummary): void {
    const existing = this.rows.get(summary.id)
    if (existing?.confirmed === true) {
      // `unsaved` 只降不升：真行已经在列表里，说明这条会话磁盘上有文件。
      if (existing.summary.unsaved !== true || summary.unsaved === true) return
      this.rows.set(summary.id, { summary: withoutUnsaved(existing.summary), confirmed: true })
      this.dirty = true
      return
    }
    for (const [id, row] of [...this.rows]) {
      if (!row.confirmed && id !== summary.id) this.rows.delete(id)
    }
    this.rows.set(summary.id, { summary, confirmed: false })
    this.dirty = true
  }

  /** 显式移除（归档 / 永久删除 / 清掉切走的空会话）。 */
  drop(id: string): void {
    if (this.rows.delete(id)) this.dirty = true
  }

  /** 清掉所有本地行：切走会话时用，免得「点几次堆几行」。 */
  releasePlaceholders(): void {
    for (const [id, row] of [...this.rows]) {
      if (!row.confirmed) {
        this.rows.delete(id)
        this.dirty = true
      }
    }
  }

  /** 这一行是不是已经被扫盘确认过（补刷守卫据此决定还要不要再扫一次）。 */
  isConfirmed(id: string): boolean {
    return this.rows.get(id)?.confirmed === true
  }

  /**
   * 就地改一行的展示属性（改名 / 置顶）。跳过整表扫描，但只改内存——
   * 磁盘上的 sidecar 由调用方写，两边的值必须一致。
   */
  patch(id: string, fields: { title?: string; pinnedAt?: number }): void {
    const row = this.rows.get(id)
    if (row === undefined) return
    const next: SessionSummary = { ...row.summary }
    if ('title' in fields) {
      if (fields.title === undefined) delete next.title
      else next.title = fields.title
    }
    if ('pinnedAt' in fields) {
      if (fields.pinnedAt === undefined) delete next.pinnedAt
      else next.pinnedAt = fields.pinnedAt
    }
    this.rows.set(id, { summary: next, confirmed: row.confirmed })
    this.dirty = true
  }

  /**
   * 读目录。
   *
   * 顺序复刻改造前那份（`ui-sessions` 的排序是纯函数，输入顺序只当同键时的次序）：
   * 本地行第一 → 活动区按 createdAt 倒序 → 归档区按 archivedAt 倒序。
   */
  list(): SessionSummary[] {
    if (this.dirty) {
      this.snapshot = [...this.rows.values()].sort(compareRows).map((row) => row.summary)
      this.dirty = false
    }
    return this.snapshot
  }
}

/** 分组：本地行（0）先于活动区（1），归档区（2）最后。 */
function rank(row: CatalogRow): number {
  if (!row.confirmed) return 0
  return row.summary.archivedAt === undefined ? 1 : 2
}

/** 组内次序：本地行与活动区按创建时间倒序，归档区按归档时间倒序。 */
function compareRows(a: CatalogRow, b: CatalogRow): number {
  const byRank = rank(a) - rank(b)
  if (byRank !== 0) return byRank
  if (rank(a) === 2) return (b.summary.archivedAt ?? 0) - (a.summary.archivedAt ?? 0)
  return b.summary.createdAt - a.summary.createdAt
}

/** 去掉 `unsaved`（不是置成 undefined，是让这个键不存在：快照要能整份比对）。 */
function withoutUnsaved(summary: SessionSummary): SessionSummary {
  const next: SessionSummary = { ...summary }
  delete next.unsaved
  return next
}
