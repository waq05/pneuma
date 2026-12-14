/**
 * 数据飞轮的落盘层：把 L0 会话日志派生成 L1 回合流水，**按天分片**追加。
 *
 * ## 目录长什么样
 *
 * ```
 * ~/.dsc/flywheel/
 *   turns/2026-12-05.jsonl   一天一个分片，只追加，从不改写
 *   feedback.jsonl           用户打标（赞 / 踩 + 原因），只追加
 *   index.json               索引进度：每个会话文件读到第几个回合、上次的 size/mtime
 * ```
 *
 * ## 为什么按天分片而不是一个文件
 *
 * 单文件一年下来会长到几百 MB，而且任何「读最近七天」都要整份扫。按天分片之后，
 * 周报只读七个文件；归档旧分片就是删文件，不用改写。
 *
 * ## 改写历史靠「墓碑」，不靠重写分片
 *
 * 用户「编辑并重发」会在会话日志里留下一条 `rewind`，把后面的回合作废。分片是只追加的，
 * 所以作废也写成一条 `{"k":"drop"}` 记录追加进去，读的时候按顺序应用——与 `session.ts`
 * 自己处理 `rewind` 的办法一模一样（那边也是「一条记录都不删，靠声明作废」）。
 *
 * ## 为什么反馈单独一条流
 *
 * 回合行写下去就不再改（不可变），打标只能在读的时候 join。好处是「标错了可以重标」，
 * 坏处是读的人必须记得 join——所以 `attachFeedback` 是唯一的读入口。
 *
 * @module dsc/core/flywheel-index
 */
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, sep } from 'node:path'
import { deriveSession, deriveTurns, FLYWHEEL_SCHEMA, type DerivedTurn, type RawRecord, type TurnEnd, type TurnToolStat } from './flywheel.js'
import { withExclusiveLock } from './lockfile.js'
import { dscPath } from './path-policy.js'

/** 三处落点。显式传是为了自检能在临时目录里跑，不去碰真的 `~/.dsc`。 */
export interface FlywheelRoots {
  /** 飞轮自己的目录（`~/.dsc/flywheel`）。 */
  flywheel: string
  /** 会话库根（`~/.dsc/sessions`）。 */
  sessions: string
  /** 请求级用量流（`~/.dsc/usage/usage.jsonl`）。 */
  usage: string
}

/** 默认落点：全部从 `DSC_HOME` 派生。 */
export function defaultRoots(): FlywheelRoots {
  return {
    flywheel: dscPath('flywheel'),
    sessions: dscPath('sessions'),
    usage: dscPath('usage', 'usage.jsonl'),
  }
}

/** 分片目录。 */
export function turnsDir(roots: FlywheelRoots = defaultRoots()): string {
  return join(roots.flywheel, 'turns')
}

/** 索引进度文件。 */
export function stateFile(roots: FlywheelRoots = defaultRoots()): string {
  return join(roots.flywheel, 'index.json')
}

/** 反馈流。 */
export function feedbackFile(roots: FlywheelRoots = defaultRoots()): string {
  return join(roots.flywheel, 'feedback.jsonl')
}

/** 周报目录（`/flywheel report` 往这里写 markdown）。 */
export function reportsDir(roots: FlywheelRoots = defaultRoots()): string {
  return join(roots.flywheel, 'reports')
}

/** 导出目录（`/flywheel export` 往这里写 JSON 与 markdown）。 */
export function exportsDir(roots: FlywheelRoots = defaultRoots()): string {
  return join(roots.flywheel, 'exports')
}

/**
 * 本机安装标识的文件。
 *
 * 它是**唯一**一个会跨天识别同一个人的东西，所以单独放一个文件：看得见、删得掉、
 * 想换身份就删了它（下一次导出会重新生成）。
 */
export function installIdFile(roots: FlywheelRoots = defaultRoots()): string {
  return join(roots.flywheel, 'install-id')
}

/**
 * 时刻落在哪一天（本地时区）。
 *
 * 用本地日期而不是 UTC：周报是给人看的，「昨天」得是用户过的那个昨天。
 */
export function dayOf(ts: number): string {
  const date = new Date(ts)
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

/** 某一天的分片路径。 */
export function shardFile(roots: FlywheelRoots, ts: number): string {
  return join(turnsDir(roots), `${dayOf(ts)}.jsonl`)
}

/** L1 的一行：一个回合。字段名压短，因为这个文件每轮都要追加。 */
export interface TurnRecord {
  /** schema 版本。 */
  v: number
  /** 会话 uuid。 */
  sid: string
  /**
   * 这一行的版本号：同一个 `(sid, turn)` 有多行时，取 `rev` 最大的那行。
   *
   * 为什么需要它：`rewind` 会让某一轮「重写自己」，而分片是按天排的——重写出来的行可能
   * 落在旧分片、墓碑可能落在新分片，读的顺序靠不住。有了版本号就不靠顺序：作废是
   * 「这条墓碑的 `rev` 比那些行新」，读的一侧按 `rev` 判，跟文件顺序无关。
   */
  rev: number
  /** 本会话第几轮（0 基）。 */
  turn: number
  /** 回合结束时刻（毫秒）；拿不到结束时刻就用开始时刻。 */
  ts: number
  /** 工作目录的哈希（前 12 位），不存路径原文。 */
  cwd: string
  /** 应用版本。 */
  app?: string
  prov?: string
  model?: string
  /** 这一轮的活跃毫秒数（相邻记录间隔累加，单段超 5 分钟按 5 分钟算）。 */
  dur?: number
  /** 工具调用数 / 其中带 error 的数。 */
  tc: number
  tf: number
  /** 逐个工具调用。 */
  tools: TurnToolStat[]
  end: TurnEnd
  /** `turn-error` 条数 / 模型重试条数。 */
  err: number
  retry: number
  /** 这一轮是机器投递起的头。 */
  notice?: true
  /** 这一轮里压缩过。 */
  compact?: true
  /** 输入 / 输出 token（从用量流 join；老会话没有）。 */
  i?: number
  o?: number
  /** 前缀缓存命中 / 未命中。 */
  ch?: number
  cm?: number
  /** 改动文件数 / [新增行, 删除行]。 */
  df?: number
  dl?: [number, number]
  /** 读过的技能名。 */
  sk?: string[]
  /** 这一轮里计划表的裁决（只有批 / 拒两态；拒因没有落盘，见 `core/flywheel.ts`）。 */
  pd?: 'approved' | 'rejected'
  /** 用户打标（读的时候 join 进来，不落在这条流里）。 */
  fb?: 'up' | 'down'
  fbr?: FeedbackReason
}

/**
 * 作废声明：`sid` 的 `turn >= from`、且 `rev` 小于本条的 `rev` 的行，全部不算了。
 */
export interface DropRecord {
  v: number
  k: 'drop'
  sid: string
  rev: number
  from: number
  ts: number
}

/** 分片里可能出现的一行。 */
export type ShardRecord = TurnRecord | DropRecord

/** 打标的原因。固定五个，多一个就多一条没人填的分支。 */
export type FeedbackReason = 'wrong' | 'incomplete' | 'overreach' | 'slow' | 'other'

/** 允许的原因清单（命令解析与设置页共用一份）。 */
export const FEEDBACK_REASONS: readonly FeedbackReason[] = ['wrong', 'incomplete', 'overreach', 'slow', 'other']

/** 一条打标。 */
export interface FeedbackRecord {
  v: number
  sid: string
  turn: number
  ts: number
  fb: 'up' | 'down'
  reason?: FeedbackReason
  /** 用户顺嘴写的一句（可选，最长 200 字）。 */
  note?: string
}

/** 一个会话文件的索引进度。 */
interface FileProgress {
  /** 会话 uuid（从 meta 读，读不到就用文件名）。 */
  sid: string
  /** 已经发出去的回合数。 */
  turns: number
  /** 上次是不是**故意**裁掉了最后一个回合。调用方这次的要求变了就得重跑。 */
  tail: boolean
  /** 上次索引时的文件大小（字节）。 */
  size: number
  /** 上次索引时的 mtime（毫秒）。 */
  mtime: number
  /** 当前版本号，rewind 重写时加一。 */
  rev: number
}

/** `index.json` 的形状。 */
interface IndexState {
  v: number
  files: Record<string, FileProgress>
}

/** 一次索引的统计。 */
export interface IndexReport {
  /** 扫到的会话文件数。 */
  scanned: number
  /** 真正读了盘、有新内容的文件数。 */
  changed: number
  /** 新写出的回合行数。 */
  turns: number
  /** 因为 rewind 作废掉的回合数。 */
  dropped: number
  /** 没变、跳过的文件数。 */
  skipped: number
  /** 读不动的文件（坏 JSON、权限），一句话一条。 */
  errors: string[]
}

/** 索引选项。 */
export interface IndexOptions {
  roots?: FlywheelRoots
  /** 只索引这几个绝对路径（按 turn-end 增量时用）。 */
  only?: readonly string[]
  /**
   * 这个会话的**最后一个回合**先不发。
   *
   * 用在哪：活会话在轮中索引时，最后一条用户消息还没有下一轮来证明它结束了。
   * 按 turn-end 触发时必须返回 false——那一刻最后一个回合刚跑完，正是要发的那条。
   */
  dropTail?: (sid: string) => boolean
  /** 写到每行上的应用版本。 */
  app?: string
  /** 现在时刻（作废声明的时间戳用；自检要钉死它）。 */
  now?: number
}

/** 工作目录的哈希：12 位十六进制，够区分、又不泄露路径。 */
export function cwdKey(cwd: string): string {
  return createHash('sha256').update(cwd, 'utf8').digest('hex').slice(0, 12)
}

/** 读一份会话文件：返回原始记录与 meta。坏行跳过，不整份放弃。 */
function readSessionFile(file: string): { records: RawRecord[]; meta: { id?: string; cwd?: string } } {
  const text = readFileSync(file, 'utf8')
  const records: RawRecord[] = []
  let meta: { id?: string; cwd?: string } = {}
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      continue
    }
    if (parsed === null || typeof parsed !== 'object') continue
    const record = parsed as RawRecord
    if (record['type'] === 'meta' && meta.id === undefined) {
      const id = record['id']
      const cwd = record['cwd']
      meta = {
        ...(typeof id === 'string' ? { id } : {}),
        ...(typeof cwd === 'string' ? { cwd } : {}),
      }
    }
    records.push(record)
  }
  return { records, meta }
}

/** 会话库里所有仍然有效的会话文件（跳过归档区与队友目录）。 */
export function listSessionFiles(sessionsRoot: string): string[] {
  const out: string[] = []
  const walk = (dir: string): void => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        // 点开头的（`.archived` / `.teammates`）不是用户会话：归档是「已经收起来的历史」，
        // 队友日志是同一份工作的另一份抄本，计入就是双份成本。
        if (entry.name.startsWith('.')) continue
        walk(join(dir, entry.name))
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        out.push(join(dir, entry.name))
      }
    }
  }
  walk(sessionsRoot)
  // 目录顺序不稳定（不同文件系统返回不一样），排一次让自检与增量都稳定。
  return out.sort()
}

/** 用量流里的一行。只认本模块要用的那几个字段。 */
interface UsageRow {
  t: number
  i: number
  o: number
  ch: number
  cm: number
  /** 这一笔请求实际用的端点与模型。 */
  prov?: string
  model?: string
}

/** 解析过一遍的用量流缓存：`路径 + size + mtime` 变了才重读。 */
const usageCache = new Map<string, { size: number; mtime: number; rows: Map<string, UsageRow[]> }>()

/**
 * 读用量流，按会话 id 分组，组内按时刻升序。
 *
 * 为什么要缓存：turn-end 每轮都索引一次，而用量流可能有几 MB；每轮重读一遍纯属浪费。
 */
function loadUsage(file: string): Map<string, UsageRow[]> {
  const empty = new Map<string, UsageRow[]>()
  if (!existsSync(file)) return empty
  let stat
  try {
    stat = statSync(file)
  } catch {
    return empty
  }
  const cached = usageCache.get(file)
  if (cached !== undefined && cached.size === stat.size && cached.mtime === stat.mtimeMs) return cached.rows

  const rows = new Map<string, UsageRow[]>()
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return empty
  }
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      continue
    }
    if (parsed === null || typeof parsed !== 'object') continue
    const record = parsed as { t?: unknown; sid?: unknown; i?: unknown; o?: unknown; ch?: unknown; cm?: unknown; provider?: unknown; model?: unknown }
    if (typeof record.t !== 'number' || typeof record.sid !== 'string') continue
    const row: UsageRow = {
      t: record.t,
      i: typeof record.i === 'number' ? record.i : 0,
      o: typeof record.o === 'number' ? record.o : 0,
      ch: typeof record.ch === 'number' ? record.ch : 0,
      cm: typeof record.cm === 'number' ? record.cm : 0,
      ...(typeof record.provider === 'string' && record.provider !== '' ? { prov: record.provider } : {}),
      ...(typeof record.model === 'string' && record.model !== '' ? { model: record.model } : {}),
    }
    const list = rows.get(record.sid)
    if (list === undefined) rows.set(record.sid, [row])
    else list.push(row)
  }
  for (const list of rows.values()) list.sort((left, right) => left.t - right.t)
  usageCache.set(file, { size: stat.size, mtime: stat.mtimeMs, rows })
  return rows
}

/**
 * 把一个回合的请求用量取出来。
 *
 * 口径：**会话 id 相同、请求完成时刻落在这一轮的 [开始, 结束] 区间里**。用量流记的是
 * 请求完成时刻，日志记的是回合起止，两边只能按时间窗对齐——这是本模块唯一一处「猜」，
 * 猜错的代价是多算或漏算一轮的 token，不影响回合本身的成败与时长。
 */
function usageOf(rows: Map<string, UsageRow[]>, sid: string, from: number, to: number): UsageRow | undefined {
  const list = rows.get(sid)
  if (list === undefined || list.length === 0) return undefined
  let sum: UsageRow | undefined
  for (const row of list) {
    if (row.t < from) continue
    if (row.t > to) break
    sum ??= { t: 0, i: 0, o: 0, ch: 0, cm: 0 }
    sum.i += row.i
    sum.o += row.o
    sum.ch += row.ch
    sum.cm += row.cm
    // 模型取这一轮**最后一笔**请求的：中途换模型的，按「最后用的那个」记，
    // 比记成第一个更能说明这一轮最终是在哪个模型上跑完的。
    if (row.prov !== undefined) sum.prov = row.prov
    if (row.model !== undefined) sum.model = row.model
  }
  return sum
}

/** 一个派生回合 → 分片里的那一行。 */
function toRecord(
  turn: DerivedTurn,
  sid: string,
  cwd: string,
  usage: UsageRow | undefined,
  app: string | undefined,
  now: number,
  rev: number,
): TurnRecord {
  const ts = turn.endTs ?? turn.startTs ?? now
  // 模型优先取用量流里这一轮最后一笔请求的：会话日志里 `state(model)` 只在**换模型**时
  // 写，老会话一半的回合会没有模型名（实测 693 轮里 361 轮是空的）。用量流每条请求都有，
  // 覆盖面大得多；两边都没有才留空。
  const prov = usage?.prov ?? turn.prov
  const model = usage?.model ?? turn.model
  return {
    v: FLYWHEEL_SCHEMA,
    sid,
    rev,
    turn: turn.turn,
    ts,
    cwd,
    ...(app === undefined ? {} : { app }),
    ...(prov === undefined ? {} : { prov }),
    ...(model === undefined ? {} : { model }),
    ...(turn.dur === undefined ? {} : { dur: turn.dur }),
    tc: turn.tc,
    tf: turn.tf,
    tools: turn.tools,
    end: turn.end,
    err: turn.err,
    retry: turn.retry,
    ...(turn.notice ? { notice: true as const } : {}),
    ...(turn.compacted ? { compact: true as const } : {}),
    // 用量一条都没匹配上就不写这四个字段：写 0 会被当成「这一轮没花 token」，
    // 而事实是「老会话没有这笔账」，两者在报表里必须分得开。
    ...(usage === undefined ? {} : { i: usage.i, o: usage.o, ch: usage.ch, cm: usage.cm }),
    ...(turn.files === 0 && turn.added === 0 && turn.removed === 0
      ? {}
      : { df: turn.files, dl: [turn.added, turn.removed] as [number, number] }),
    ...(turn.skills.length === 0 ? {} : { sk: turn.skills }),
    ...(turn.plan === undefined ? {} : { pd: turn.plan }),
  }
}

/** 读 `index.json`；不存在或坏了都当空状态（重头索引一遍，不猜）。 */
function readState(file: string): IndexState {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
    if (parsed === null || typeof parsed !== 'object') return { v: 1, files: {} }
    const state = parsed as { v?: unknown; files?: unknown }
    if (state.v !== 1 || state.files === null || typeof state.files !== 'object') return { v: 1, files: {} }
    return { v: 1, files: state.files as Record<string, FileProgress> }
  } catch {
    return { v: 1, files: {} }
  }
}

/** 原子写 `index.json`：先写同目录临时文件，再 rename 顶替。 */
function writeState(file: string, state: IndexState): void {
  mkdirSync(dirname(file), { recursive: true })
  const temp = `${file}.${String(process.pid)}.tmp`
  writeFileSync(temp, `${JSON.stringify(state)}\n`, 'utf8')
  renameSync(temp, file)
}

/** 追加若干行到分片，按天分组，一组写一次。 */
function appendByDay(roots: FlywheelRoots, records: readonly ShardRecord[]): void {
  const groups = new Map<string, string[]>()
  for (const record of records) {
    const file = shardFile(roots, record.ts)
    const line = JSON.stringify(record)
    const list = groups.get(file)
    if (list === undefined) groups.set(file, [line])
    else list.push(line)
  }
  if (groups.size === 0) return
  mkdirSync(turnsDir(roots), { recursive: true })
  for (const [file, lines] of groups) appendFileSync(file, `${lines.join('\n')}\n`, 'utf8')
}

/**
 * 跑一次索引。
 *
 * 拿不到写锁时**抛错**而不是静默跳过：调用方要么是用户手打的命令（该告诉他），
 * 要么是 turn-end 的自增（该让它下一轮再补，而不是假装成功）。
 */
export function indexSessions(options: IndexOptions = {}): IndexReport {
  const roots = options.roots ?? defaultRoots()
  const now = options.now ?? Date.now()
  const report: IndexReport = { scanned: 0, changed: 0, turns: 0, dropped: 0, skipped: 0, errors: [] }
  const stateFile_ = stateFile(roots)
  mkdirSync(roots.flywheel, { recursive: true })

  withExclusiveLock(stateFile_, '数据飞轮索引正在另一个窗口写入，稍后再试', () => {
    const state = readState(stateFile_)
    const usage = loadUsage(roots.usage)
    const files = options.only ?? listSessionFiles(roots.sessions)

    for (const file of files) {
      let stat
      try {
        stat = statSync(file)
      } catch {
        report.errors.push(`${file}：读不到文件`)
        continue
      }
      report.scanned += 1
      const key = relative(roots.sessions, file).split(sep).join('/')
      const previous = state.files[key]
      // 跳过条件有两条，缺一条都会漏账：
      //   1. `size + mtime` 没变——文件没动过；
      //   2. 这次对「裁不裁尾」的要求与上次一致——文件没变，但上次是轮中索引（裁了尾）、
      //      这次是轮尾索引（该补上），那就必须重跑。
      const wantTailAhead = options.dropTail?.(previous?.sid ?? '') === true
      if (
        previous !== undefined &&
        previous.size === stat.size &&
        previous.mtime === stat.mtimeMs &&
        previous.tail === wantTailAhead
      ) {
        report.skipped += 1
        continue
      }

      let parsed
      try {
        parsed = readSessionFile(file)
      } catch (error) {
        report.errors.push(`${file}：${error instanceof Error ? error.message : String(error)}`)
        continue
      }
      const sid = parsed.meta.id ?? basename(file, '.jsonl')
      const cwd = cwdKey(parsed.meta.cwd ?? '')
      const derived = deriveSession(parsed.records)
      const turns = derived.turns
      // 裁尾只在「这一轮还没发过」时生效。已经发过还按调用方的要求裁，会把好数据抹掉：
      // 轮尾索引刚发完第 3 轮，用户随手敲一次 `/flywheel index`（活会话按裁尾处理），
      // 就会算出 usable=3 < 已发 4 轮，进而发一条 drop 把它删了。
      const wantTail = options.dropTail?.(sid) === true
      const tailDropped = wantTail && turns.length > 0 && (previous?.turns ?? 0) <= turns.length - 1
      const usable = tailDropped ? turns.slice(0, turns.length - 1) : turns

      let from = previous?.turns ?? 0
      let rev = previous?.rev ?? 0
      const fresh: ShardRecord[] = []
      // 两种「历史变了」的情况：
      //   1. 有 rewind：从最早的作废点起整段重发（改写的那一轮会占回原轮号）；
      //   2. 没有 rewind 但文件被截短了（外部改过日志）：退回按新长度起算，能补多少补多少。
      const voidFrom = derived.voidFrom !== undefined && derived.voidFrom < from
        ? derived.voidFrom
        : (usable.length < from ? usable.length : undefined)
      if (voidFrom !== undefined) {
        rev += 1
        fresh.push({ v: FLYWHEEL_SCHEMA, k: 'drop', sid, rev, from: voidFrom, ts: now })
        report.dropped += from - voidFrom
        from = voidFrom
      }
      for (const turn of usable.slice(from)) {
        const start = turn.startTs ?? turn.endTs ?? now
        const end = turn.endTs ?? start
        fresh.push(toRecord(turn, sid, cwd, usageOf(usage, sid, start, end), options.app, now, rev))
      }

      if (fresh.length > 0) {
        try {
          appendByDay(roots, fresh)
        } catch (error) {
          report.errors.push(`${file}：写入分片失败 ${error instanceof Error ? error.message : String(error)}`)
          continue
        }
        report.turns += fresh.filter((record) => !('k' in record)).length
      }
      report.changed += 1
      state.files[key] = {
        sid,
        turns: usable.length,
        tail: tailDropped,
        size: stat.size,
        mtime: stat.mtimeMs,
        rev,
      }
    }

    writeState(stateFile_, state)
  })

  return report
}

/** 分片文件列表（按文件名升序 = 按天升序）。 */
export function listShardFiles(roots: FlywheelRoots = defaultRoots()): string[] {
  try {
    return readdirSync(turnsDir(roots))
      .filter((name) => name.endsWith('.jsonl'))
      .sort()
      .map((name) => join(turnsDir(roots), name))
  } catch {
    return []
  }
}

/**
 * 读回合流水，按版本号应用墓碑。
 *
 * 两趟：先收所有行（同一个 `(sid, turn)` 取 `rev` 最大的），再统一执行墓碑。
 * 不分先后扫——分片是按天排的，墓碑可能落在旧行前面的那个文件里（`rewind` 之后重发的
 * 行沿用原回合的时刻，可能比墓碑的日子更早）。按文件顺序应用就会漏删，这是实测踩过的。
 *
 * @param roots - 落点。
 * @param sinceDay - 只读这一天（含）之后的分片。
 */
export function readTurns(roots: FlywheelRoots = defaultRoots(), sinceDay?: string): TurnRecord[] {
  const files = listShardFiles(roots).filter((file) => sinceDay === undefined || basename(file, '.jsonl') >= sinceDay)
  const kept = new Map<string, TurnRecord>()
  const drops: DropRecord[] = []
  for (const file of files) {
    let text: string
    try {
      text = readFileSync(file, 'utf8')
    } catch {
      continue
    }
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue
      let parsed: unknown
      try {
        parsed = JSON.parse(line)
      } catch {
        continue
      }
      if (parsed === null || typeof parsed !== 'object') continue
      const record = parsed as ShardRecord
      if ((record as DropRecord).k === 'drop') {
        const drop = record as DropRecord
        if (typeof drop.sid === 'string' && typeof drop.from === 'number') drops.push(drop)
        continue
      }
      const turn = record as TurnRecord
      if (typeof turn.sid !== 'string' || typeof turn.turn !== 'number') continue
      const key = `${turn.sid}#${String(turn.turn)}`
      const existing = kept.get(key)
      if (existing === undefined || (turn.rev ?? 0) >= (existing.rev ?? 0)) kept.set(key, turn)
    }
  }
  for (const drop of drops) {
    for (const [key, turn] of kept) {
      if (turn.sid !== drop.sid) continue
      if (turn.turn < drop.from) continue
      if ((turn.rev ?? 0) >= drop.rev) continue
      kept.delete(key)
    }
  }
  return [...kept.values()].sort((left, right) => left.ts - right.ts)
}

/** 追加一条打标。 */
export function appendFeedback(record: Omit<FeedbackRecord, 'v'>, roots: FlywheelRoots = defaultRoots()): void {
  mkdirSync(roots.flywheel, { recursive: true })
  appendFileSync(feedbackFile(roots), `${JSON.stringify({ v: FLYWHEEL_SCHEMA, ...record })}\n`, 'utf8')
}

/** 读全部打标（按写入顺序）。 */
export function readFeedback(roots: FlywheelRoots = defaultRoots()): FeedbackRecord[] {
  let text: string
  try {
    text = readFileSync(feedbackFile(roots), 'utf8')
  } catch {
    return []
  }
  const out: FeedbackRecord[] = []
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      continue
    }
    if (parsed === null || typeof parsed !== 'object') continue
    const record = parsed as FeedbackRecord
    if (typeof record.sid !== 'string' || typeof record.turn !== 'number') continue
    if (record.fb !== 'up' && record.fb !== 'down') continue
    out.push(record)
  }
  return out
}

/**
 * 把打标并到回合上（同一个回合后写的覆盖先写的）。
 *
 * @returns 新的数组；传进来的回合对象一个都不改。
 */
export function attachFeedback(turns: readonly TurnRecord[], feedback: readonly FeedbackRecord[]): TurnRecord[] {
  if (feedback.length === 0) return [...turns]
  const byKey = new Map<string, FeedbackRecord>()
  for (const record of feedback) byKey.set(`${record.sid}#${String(record.turn)}`, record)
  return turns.map((turn) => {
    const mark = byKey.get(`${turn.sid}#${String(turn.turn)}`)
    if (mark === undefined) return turn
    return {
      ...turn,
      fb: mark.fb,
      ...(mark.reason === undefined ? {} : { fbr: mark.reason }),
    }
  })
}

/** 一个会话文件里已经有几个回合（`/fb` 打「上一轮」时用）。 */
export function turnCountOf(file: string): number {
  const { records } = readSessionFile(file)
  return deriveTurns(records).length
}
