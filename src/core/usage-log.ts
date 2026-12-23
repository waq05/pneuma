/**
 * 用量日志：每次模型请求追加一条到 `~/.dsc/usage/usage.jsonl`，设置「用量统计」
 * 分区从这里聚合（热力图 / 趋势 / 模型占比 / 连续活跃天数）。
 *
 * 为什么单独一个文件而不是塞进会话 jsonl：会话日志是重放格式，行里没有 usage
 * 也没有模型名，改它就要动重放语义；而用量是跨会话的全局量，天然是自己的流。
 * agent 插件在拿到模型响应的 usage 事件时落一条（见 plugins/agent.ts），
 * 这份日志从功能上线那刻开始积累，更早的会话没有记录。
 *
 * 2026-10-03 起记录前缀缓存明细（`ch`/`cm`）：命中率是「请求前缀有没有被改写」
 * 的直接读数——系统提示词改一个字节、注入并进头部，整段历史都会按全价重读。
 *
 * 0.6.67 起这个文件是两种行的**计量流**：请求行（带 token 与这一步的墙钟读数
 * `lm`/`ft`/`d`，界面据此算输出速度与首字延迟）与工具行（`k: 'tool'`，带调用耗时）。
 * 只认请求行的聚合（本文件的 readUsageRecords、设置页、会话用量卡）不受工具行影响。
 *
 * @module dsc/core/usage-log
 */
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import type { SessionUsageView, UsageDayView, UsageModelView, UsageStatsView } from '../contract.js'
// 计价口径与 TUI 的「本会话花费」同一份（core/pricing.ts）：逐笔按发生时刻分峰谷、
// 缓存命中与未命中分开算，不在这里另写一套乘法。
import { addUsageToBuckets, emptyCostBuckets, estimateSessionCostCny, isDeepseekProvider, isPeakHour, type CostBuckets } from './pricing.js'
import { dscPath } from './path-policy.js'

/**
 * 一次请求的前缀缓存断点归因（2026-11 起，只在 `DSC_CACHE_PROBE=1` 时写）。
 *
 * 它回答的是「这次为什么没命中」：命中率异常时只看 `ch`/`cm` 只能知道没命中，看不出
 * 是哪一段变了；带上「第一条签名不同的消息 + 系统提示/工具定义变没变」，排查才能指到组件。
 * 它不参与聚合：设置页与会话用量只看 token 与墙钟，这里只多带一段归因。
 */
export interface CacheBreakPoint {
  /** 第一条与上一次请求签名不同的消息下标；-1 = 消息前缀没变（只有 system / tools 变）。 */
  at: number
  /** 那一条消息的角色（取得到时；`at = -1` 时没有）。 */
  role?: string
  /** 系统提示正文变了。 */
  sys?: boolean
  /** 工具定义（名字 / 描述 / 参数）变了。 */
  tools?: boolean
  /**
   * 本次会话到目前为止观察到的「前缀改写纪元」：每次探测到非纯追加的断点就 +1。
   * 用来区分「正常首请求/纯追加」与「第 N 次前缀断点」（压缩、投影推进、系统提示变更）。
   */
  epoch?: number
}

/** 辅助模型调用来源：这些行不计入会话对话用量与实时费用回填（各自单列）。 */
export type UsageKind = 'judge' | 'title' | 'compact' | 'subagent' | 'dream' | 'ocr' | 'side-ask'

/** 认得且允许出现在请求行 `k` 上的辅助来源。 */
export const USAGE_KINDS: readonly UsageKind[] = [
  'judge',
  'title',
  'compact',
  'subagent',
  'dream',
  'ocr',
  'side-ask',
]

/** 原始 `k` 是否为合法的辅助请求来源。 */
export function isUsageKind(value: unknown): value is UsageKind {
  return typeof value === 'string' && (USAGE_KINDS as readonly string[]).includes(value)
}

/** usage.jsonl 里的一行。字段名压短：这文件每轮请求都要追加一行。 */
export interface UsageRecord {
  /** 请求完成时刻（毫秒）。 */
  t: number
  provider: string
  model: string
  /** 输入 / 输出 token。 */
  i: number
  o: number
  /** 输入里的前缀缓存命中 / 未命中 tokens（端点上报时才有；老记录没有这两项，按 0 计）。 */
  ch?: number
  cm?: number
  /** 发起请求的会话 uuid（队友的轮次也归到主会话名下时用它区分）。 */
  sid: string
  /**
   * 这一步的三个墙钟读数（毫秒，0.6.67 起；口径见 packages/session-core/loop.ts 的 stepTiming）：
   * `lm` 发出 → 定稿、`ft` 发出 → 第一口输出、`d` 第一口输出 → 定稿。
   *
   * 后两项成对出现：没拿到第一口就只有 `lm`。界面按「整会话累计 outputs ÷ 累计 d」
   * 算输出速度（core/throughput.ts），所以缺 `d` 的老请求不占分子也不占分母。
   */
  lm?: number
  ft?: number
  d?: number
  /**
   * 行来源标记：主会话 loop 落的行不带；辅助模型调用（判官 / 标题 / 摘要 / 队友 /
   * 做梦 / OCR / 旁问）带各自的来源。辅助行不折进会话用量卡与费用回填（实时路径
   * 没有它们），但设置页的总用量统计仍包含全部真实消耗。
   */
  k?: UsageKind
  /**
   * 缓存归因断点（2026-11 起）：这次请求的前缀与同会话上一次差在哪一段。
   * 只有开了探针（`DSC_CACHE_PROBE=1`）且不是该会话第一次请求时才有；
   * 字段本身不参与任何聚合，见 {@link CacheBreakPoint}。
   */
  bp?: CacheBreakPoint
}

/**
 * 工具调用行：同一个文件的第二种行（`k: 'tool'`，0.6.67 起）。
 *
 * 为什么和请求行同一个文件：两者都是「这个会话花了多少时间/多少 token」的计量，
 * 而且界面读它只需要读一个文件；靠 `k` 与 i/o 的有无区分两种行，
 * 只认请求行的聚合（设置页的用量统计、会话用量）自然跳过工具行。
 */
export interface UsageToolRecord {
  t: number
  sid: string
  k: 'tool'
  /** 工具名。 */
  n: string
  /** 这次调用「发起 → 结果」的墙钟毫秒（含失败、被拒、被打断的调用）。 */
  ms: number
}

/** 用量日志的绝对路径（宿主写、壳进程读，两边都从这里取，绝不各拼一份）。 */
export function usageLogFile(): string {
  return dscPath('usage', 'usage.jsonl')
}

/** 追加一条用量记录。写失败绝不打断对话轮次——统计少一条无所谓。 */
export function appendUsageRecord(record: Omit<UsageRecord, 't'>): void {
  append(record)
}

/** 追加一条工具调用记录（同上：写失败不影响轮次）。 */
export function appendToolRecord(record: Omit<UsageToolRecord, 't' | 'k'>): void {
  append({ k: 'tool', ...record })
}

function append(row: Omit<UsageRecord, 't'> | Omit<UsageToolRecord, 't'>): void {
  try {
    mkdirSync(dscPath('usage'), { recursive: true })
    appendFileSync(usageLogFile(), `${JSON.stringify({ t: Date.now(), ...row })}\n`, 'utf8')
  } catch {
    // 磁盘满 / 目录被占用：放弃这一条，下轮再试
  }
}

/**
 * 读全部**请求**行。坏行跳过；文件不存在 = 还没有任何记录。
 * 工具行（`k: 'tool'`）没有 i/o，下面的校验自然把它们挡在外面——只认 token 记账的
 * 聚合（设置页用量统计、连续活跃天）因此不会被工具行改变口径。
 */
export function readUsageRecords(): UsageRecord[] {
  const file = usageLogFile()
  if (!existsSync(file)) return []
  const out: UsageRecord[] = []
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (line === '') continue
    try {
      const row = JSON.parse(line) as Partial<UsageRecord>
      if (typeof row.t !== 'number' || typeof row.i !== 'number' || typeof row.o !== 'number') continue
      // 归因字段原样透传（读侧对未知/坏值一贯是「当没有」）：老行没有它，坏形状丢掉。
      const bp = readBreakPoint(row.bp)
      const kind = isUsageKind(row.k) ? row.k : undefined
      out.push({
        t: row.t,
        provider: typeof row.provider === 'string' ? row.provider : '',
        model: typeof row.model === 'string' ? row.model : '',
        i: row.i,
        o: row.o,
        ...(typeof row.ch === 'number' ? { ch: row.ch } : {}),
        ...(typeof row.cm === 'number' ? { cm: row.cm } : {}),
        sid: typeof row.sid === 'string' ? row.sid : '',
        ...(kind === undefined ? {} : { k: kind }),
        ...(typeof row.lm === 'number' && row.lm >= 0 ? { lm: row.lm } : {}),
        ...(typeof row.ft === 'number' && row.ft >= 0 ? { ft: row.ft } : {}),
        ...(typeof row.d === 'number' && row.d >= 0 ? { d: row.d } : {}),
        ...(bp === null ? {} : { bp }),
      })
    } catch {
      // 半截行（写盘中断）跳过
    }
  }
  return out
}

/** 本地时区的 YYYY-MM-DD（getMonth/getDate 都按本地算，热力图的「天」跟着系统走）。 */
export function localDateKey(ts: number): string {
  const date = new Date(ts)
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${String(date.getFullYear())}-${month}-${day}`
}

/** 热力图最多回看多久：一年多一点，跨年也能和 GitHub 一样看到整条带子。 */
const MAX_SPAN_DAYS = 370

/**
 * 把原始记录聚合成设置页要用的统计视图。
 * days 从首条记录所在日（不足一年时）或 370 天前（更早时）到今天，逐日给全
 * （没记录的日子是零日）——热力图要连续的格子，空档由这里补齐。
 * 前缀缓存明细只统计上报了它的记录（`ch`/`cm` 缺失按 0 计），命中率因此不会被老记录拉偏。
 */
export function aggregateUsage(records: UsageRecord[]): UsageStatsView {
  const days = new Map<string, UsageDayView>()
  const models = new Map<string, UsageModelView>()
  // 逐日逐模型的峰谷分桶：只装能计价的记录（DeepSeek 端点），零日与别家端点不进表。
  const dayBuckets = new Map<string, Map<string, CostBuckets>>()
  let totalInput = 0
  let totalOutput = 0
  let totalTurns = 0
  let totalCacheHit = 0
  let totalCacheMiss = 0
  let sinceTs: number | null = null

  for (const record of records) {
    const key = localDateKey(record.t)
    let day = days.get(key)
    if (day === undefined) {
      day = { date: key, inputTokens: 0, outputTokens: 0, turns: 0, byModel: {} }
      days.set(key, day)
    }
    const tokens = record.i + record.o
    day.inputTokens += record.i
    day.outputTokens += record.o
    day.turns += 1
    const modelKey = `${record.provider}/${record.model}`
    day.byModel[modelKey] = (day.byModel[modelKey] ?? 0) + tokens
    totalInput += record.i
    totalOutput += record.o
    totalTurns += 1
    totalCacheHit += record.ch ?? 0
    totalCacheMiss += record.cm ?? 0
    if (sinceTs === null || record.t < sinceTs) sinceTs = record.t
    if (isDeepseekProvider(record.provider)) {
      let byModel = dayBuckets.get(key)
      if (byModel === undefined) {
        byModel = new Map()
        dayBuckets.set(key, byModel)
      }
      let bucket = byModel.get(record.model)
      if (bucket === undefined) {
        bucket = emptyCostBuckets()
        byModel.set(record.model, bucket)
      }
      // 峰谷按**那一笔发生时刻**判（北京时间工作日 9-12 / 14-18 为峰），与 TUI 花费同口径。
      // 字段名从压短的那套（i/o/ch/cm）换成计价函数要的长名，不在这里重排内存布局。
      addUsageToBuckets(
        bucket,
        {
          inputTokens: record.i,
          outputTokens: record.o,
          ...(record.ch === undefined ? {} : { cacheHitTokens: record.ch }),
          ...(record.cm === undefined ? {} : { cacheMissTokens: record.cm }),
        },
        isPeakHour(new Date(record.t)),
      )
    }
    let model = models.get(modelKey)
    if (model === undefined) {
      model = { key: modelKey, inputTokens: 0, outputTokens: 0, turns: 0, cacheHitTokens: 0, cacheMissTokens: 0 }
      models.set(modelKey, model)
    }
    model.inputTokens += record.i
    model.outputTokens += record.o
    model.turns += 1
    model.cacheHitTokens += record.ch ?? 0
    model.cacheMissTokens += record.cm ?? 0
  }

  // 逐日补零：起点 = max(首条记录所在日, 今天-369天)，终点 = 今天
  const today = new Date()
  today.setHours(12, 0, 0, 0)
  const filled: UsageDayView[] = []
  if (sinceTs !== null) {
    const first = new Date(sinceTs)
    first.setHours(12, 0, 0, 0)
    const earliest = new Date(today)
    earliest.setDate(earliest.getDate() - (MAX_SPAN_DAYS - 1))
    const cursor = new Date(first < earliest ? earliest : first)
    while (cursor <= today) {
      const key = localDateKey(cursor.getTime())
      filled.push(days.get(key) ?? { date: key, inputTokens: 0, outputTokens: 0, turns: 0, byModel: {} })
      cursor.setDate(cursor.getDate() + 1)
    }
  }

  // 连续活跃天数：从今天（今天没有就从昨天）往前数连续有记录的日子
  const active = new Set(days.keys())
  let currentStreak = 0
  const probe = new Date(today)
  if (!active.has(localDateKey(probe.getTime()))) probe.setDate(probe.getDate() - 1)
  while (active.has(localDateKey(probe.getTime()))) {
    currentStreak += 1
    probe.setDate(probe.getDate() - 1)
  }
  let longestStreak = 0
  let run = 0
  for (const day of filled) {
    if (day.turns > 0) {
      run += 1
      if (run > longestStreak) longestStreak = run
    } else {
      run = 0
    }
  }

  let peakDay: UsageDayView | null = null
  for (const day of days.values()) {
    const tokens = day.inputTokens + day.outputTokens
    const peakTokens = peakDay === null ? -1 : peakDay.inputTokens + peakDay.outputTokens
    if (tokens > peakTokens) peakDay = day
  }

  // 逐日花费：把当天的峰谷分桶交给 pricing 的估算函数（元，未取整），算不出来的日子不写字段。
  // 合计用「逐日相加」而不是重算一份：两者口径一致，且避免给零日编出一个 0 元。
  let totalCostCny: number | undefined
  for (const day of filled) {
    const byModel = dayBuckets.get(day.date)
    if (byModel === undefined) continue
    const priced = estimateSessionCostCny([...byModel.entries()].map(([model, buckets]) => ({ model, buckets })))
    if (priced === undefined) continue
    day.costCny = priced.total
    totalCostCny = (totalCostCny ?? 0) + priced.total
  }

  return {
    ...(totalCostCny === undefined ? {} : { totalCostCny }),
    sinceTs,
    totalInputTokens: totalInput,
    totalOutputTokens: totalOutput,
    totalCacheHitTokens: totalCacheHit,
    totalCacheMissTokens: totalCacheMiss,
    totalTurns,
    activeDays: active.size,
    currentStreakDays: currentStreak,
    longestStreakDays: longestStreak,
    peakDay,
    days: filled,
    models: [...models.values()].sort(
      (a, b) => b.inputTokens + b.outputTokens - (a.inputTokens + a.outputTokens),
    ),
  }
}

/** 读 + 聚合一步到位（runtime 的 usageStats() 用）。 */
export function buildUsageStats(): UsageStatsView {
  return aggregateUsage(readUsageRecords())
}

/** 日志里一行的原始形状（还没校验过的 JSON）。字段名见 {@link UsageRecord} / {@link UsageToolRecord}。 */
interface RawUsageRow {
  t?: unknown
  sid?: unknown
  i?: unknown
  o?: unknown
  ch?: unknown
  cm?: unknown
  model?: unknown
  lm?: unknown
  ft?: unknown
  d?: unknown
  k?: unknown
  ms?: unknown
  bp?: unknown
}

/** 非负有限数才算真值（缺项、负数、NaN 一律当没上报）。 */
function readNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

/**
 * 校验一行里的归因字段；形状不对返回 null（当没有）。
 *
 * 只认 `{ at: 整数, role?: 字符串, sys?: 布尔, tools?: 布尔 }`：以后字段加长，
 * 老版本读到的「多出来的键」会被丢掉——透传的是**已知形状**，不是整段 JSON。
 */
function readBreakPoint(value: unknown): CacheBreakPoint | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const row = value as Record<string, unknown>
  const at = row['at']
  if (typeof at !== 'number' || !Number.isInteger(at)) return null
  return {
    at,
    ...(typeof row['role'] === 'string' ? { role: row['role'] } : {}),
    ...(row['sys'] === true ? { sys: true } : {}),
    ...(row['tools'] === true ? { tools: true } : {}),
    ...(typeof row['epoch'] === 'number' && Number.isInteger(row['epoch']) && row['epoch'] >= 0
      ? { epoch: row['epoch'] }
      : {}),
  }
}

/** 用量视图的零值起点；纯函数与分块扫描共用同一份形状。 */
function createUsageView(): SessionUsageView {
  return {
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheHitTokens: 0,
    cacheMissTokens: 0,
    lastInputTokens: 0,
    lastAt: 0,
    llmMs: 0,
    ttftMs: 0,
    ttftSteps: 0,
    decodeMs: 0,
    decodeTokens: 0,
    toolMs: 0,
    toolCalls: 0,
  }
}

/**
 * 把一条已确认属于本会话的请求/工具行折进会话用量视图。
 *
 * 两种行各算各的：
 * - 请求行（有 i/o）进请求数、输入/输出 token 与缓存明细；墙钟三项按「首字延迟与解码期
 *   成对」的规则累计——只有拿到第一口（`ft`）的请求才能再进 `d` 与那批 token，
 *   0.6.67 之前的老行两个都没有，于是既不进分子也不进分母（宁缺不假）；
 * - 工具行（`k: 'tool'`）只进工具耗时与次数，不碰任何 token 口径。
 */
function foldUsageLine(view: SessionUsageView, row: RawUsageRow): void {
  // 工具行：只有耗时，没有 token
  if (row.k === 'tool') {
    const ms = readNumber(row.ms)
    if (ms === null) return
    view.toolMs += ms
    view.toolCalls += 1
    return
  }
  // 辅助调用（judge / title / compact / subagent / dream / ocr / side-ask）不是对话轮次：
  // 不折进会话用量卡（实时路径也不会把它们 emit 进 transcript），与费用回填口径一致。
  if (row.k !== undefined) return
  const input = readNumber(row.i)
  const output = readNumber(row.o)
  if (input === null || output === null) return
  view.requests += 1
  view.inputTokens += input
  view.outputTokens += output
  // 缓存两栏成对上报才算数（写入端一次写两个键）：缺一个的行不进分母，不然命中率会被算低
  const cacheHit = readNumber(row.ch)
  const cacheMiss = readNumber(row.cm)
  if (cacheHit !== null && cacheMiss !== null) {
    view.cacheHitTokens += cacheHit
    view.cacheMissTokens += cacheMiss
  }
  const llm = readNumber(row.lm)
  if (llm !== null) view.llmMs += llm
  const ttft = readNumber(row.ft)
  if (ttft !== null) {
    view.ttftMs += ttft
    view.ttftSteps += 1
    // 解码期是「第一口输出 → 定稿」，没有第一口就没有解码期；有解码期才带上输出 token
    const decode = readNumber(row.d)
    if (decode !== null) {
      view.decodeMs += decode
      view.decodeTokens += output
    }
  }
  // 「最后一次」按时间戳取，不靠文件顺序：追加写不保证同一毫秒里的先后
  const at = readNumber(row.t) ?? 0
  if (at >= view.lastAt) {
    view.lastAt = at
    view.lastInputTokens = input
  }
}

/** 把一条主对话请求行折进按模型分的峰谷费用桶；返回是否真计入了一条请求。 */
function foldCostLine(byModel: Map<string, CostBuckets>, row: RawUsageRow): boolean {
  if (row.k === 'tool') return false // 工具行没有 token
  // 所有辅助调用行（判官 / 标题 / 摘要 / 队友 / 做梦 / OCR / 旁问）跳过：它们不走
  // 会话 loop、没有 transcript.emit，实时费用桶里从来没有这一笔；回填若算进来，
  // 切回来的费用就比切走前大。两边都不折，保持一致。
  if (row.k !== undefined) return false
  const input = readNumber(row.i)
  const output = readNumber(row.o)
  if (input === null || output === null) return false
  const model = typeof row.model === 'string' ? row.model : ''
  let bucket = byModel.get(model)
  if (bucket === undefined) {
    bucket = emptyCostBuckets()
    byModel.set(model, bucket)
  }
  const cacheHit = readNumber(row.ch)
  const cacheMiss = readNumber(row.cm)
  addUsageToBuckets(
    bucket,
    {
      inputTokens: input,
      outputTokens: output,
      ...(cacheHit === null ? {} : { cacheHitTokens: cacheHit }),
      ...(cacheMiss === null ? {} : { cacheMissTokens: cacheMiss }),
    },
    isPeakHour(new Date(readNumber(row.t) ?? 0)),
  )
  return true
}

/** 一条扫描/折叠共用的状态：会话视图、费用桶与已计入的请求行数。 */
interface UsageFoldState {
  view: SessionUsageView
  buckets: Map<string, CostBuckets>
  requestRows: number
}

/** 会话 id 在 JSONL 里的字面量（含引号与转义）：预筛必须按序列化后的形式匹配。 */
function sessionIdNeedle(sessionId: string): string {
  return JSON.stringify(sessionId)
}

/** 解析一行并按 sessionId 过滤；命中本会话就同时折进视图与费用桶。 */
function foldParsedLine(line: string, sessionId: string, needle: string, state: UsageFoldState): void {
  if (line === '' || !line.includes(needle)) return
  let row: RawUsageRow
  try {
    row = JSON.parse(line) as RawUsageRow
  } catch {
    return // 半截行（写盘中断）跳过
  }
  if (row.sid !== sessionId) return
  foldUsageLine(state.view, row)
  if (foldCostLine(state.buckets, row)) state.requestRows += 1
}

/** 视图/桶对外返回前都拷一份：读取是纯函数，调用方改自己的那份不影响缓存。 */
function cloneUsageView(view: SessionUsageView): SessionUsageView {
  return { ...view }
}

function cloneCostBuckets(source: ReadonlyMap<string, CostBuckets>): Map<string, CostBuckets> {
  const next = new Map<string, CostBuckets>()
  for (const [model, buckets] of source) {
    next.set(model, { peak: { ...buckets.peak }, idle: { ...buckets.idle } })
  }
  return next
}

/**
 * 按会话 id 折叠这份日志（纯函数：喂文本，出视图）——壳进程与测试都用它，口径只此一份。
 *
 * 预筛：不含 sessionId 的行直接跳过，不做 JSON.parse；进入 JSON 后再按 `row.sid` 精确过滤。
 * 这个会话一行都没有时返回 null（界面据此整段省略，不显示一个全 0 的账）。
 */
export function foldSessionUsage(text: string, sessionId: string): SessionUsageView | null {
  if (sessionId === '') return null
  const view = createUsageView()
  const needle = sessionIdNeedle(sessionId)
  for (const line of text.split(/\r?\n/)) {
    if (line === '' || !line.includes(needle)) continue
    let row: RawUsageRow
    try {
      row = JSON.parse(line) as RawUsageRow
    } catch {
      continue // 半截行（写盘中断）跳过
    }
    if (row.sid !== sessionId) continue
    foldUsageLine(view, row)
  }
  return view.requests === 0 && view.toolCalls === 0 ? null : view
}

/** 前缀采样的一个点：绝对偏移 + 该处的原始字节。 */
interface UsagePrefixSample {
  offset: number
  bytes: Buffer
}

/** 一份会话用量扫描的缓存：完整行累积 + 当前文件快照的对外结果（含无换行尾行）。 */
interface SessionUsageCacheEntry {
  file: string
  dev: number
  ino: number
  /** 已消费到的字节偏移：总在最后一个完整换行之后。 */
  offset: number
  /** 已消费前缀的采样指纹（头/尾 + 中间多点）：前缀被改写时能发现，而不是只认首尾。 */
  samples: UsagePrefixSample[]
  /** 上次渲染时的文件大小 / mtime / ctime：大小不变时据此判定同长度改写。 */
  snapshotSize: number
  mtimeMs: number
  ctimeMs: number
  state: UsageFoldState
  renderedUsage: SessionUsageView
  renderedBuckets: Map<string, CostBuckets>
  renderedRequestRows: number
}

/** 缓存上限：切会话是来回切，留最近这些会话就够；避免长跑进程里按会话数无限长。 */
const SESSION_USAGE_CACHE_LIMIT = 64
/** 校验「还是同一份前文」时每个采样点比对的字节数。 */
const USAGE_SAMPLE_BYTES = 64
/** 前缀采样点：开头、1/8 … 7/8 与末尾；多点采样能检出首尾之间的同长度改写。 */
const USAGE_SAMPLE_FRACTIONS = [0, 0.125, 0.25, 0.375, 0.5, 0.625, 0.75, 0.875] as const
/** 每个会话一份扫描状态；键是 sessionId。 */
const sessionUsageCache = new Map<string, SessionUsageCacheEntry>()

/** 新建一份空扫描状态。 */
function emptySessionUsageEntry(file: string, stat: { dev: number; ino: number }): SessionUsageCacheEntry {
  const state: UsageFoldState = { view: createUsageView(), buckets: new Map(), requestRows: 0 }
  return {
    file,
    dev: stat.dev,
    ino: stat.ino,
    offset: 0,
    samples: [],
    snapshotSize: 0,
    mtimeMs: 0,
    ctimeMs: 0,
    state,
    renderedUsage: state.view,
    renderedBuckets: state.buckets,
    renderedRequestRows: 0,
  }
}

/** 核对已消费前缀的采样指纹：全部对得上才允许沿用缓存。 */
function verifyPrefixSamples(entry: SessionUsageCacheEntry, fd: number): boolean {
  if (entry.offset <= 0) return true
  if (entry.samples.length === 0) return false
  try {
    for (const sample of entry.samples) {
      const bytes = Buffer.allocUnsafe(sample.bytes.length)
      const read = readSync(fd, bytes, 0, bytes.length, sample.offset)
      if (read !== sample.bytes.length || !bytes.equals(sample.bytes)) return false
    }
    return true
  } catch {
    return false
  }
}

/** 缓存里记下的前缀是否仍是同一份文件的前缀（文件/设备/长度/采样字节都对得上才允许增量扫）。 */
function hasSameConsumedPrefix(
  entry: SessionUsageCacheEntry,
  file: string,
  fd: number,
  stat: { dev: number; ino: number; size: number; mtimeMs: number; ctimeMs: number },
): boolean {
  if (entry.file !== file || entry.dev !== stat.dev || entry.ino !== stat.ino) return false
  if (stat.size < entry.snapshotSize) return false
  if (stat.size === entry.snapshotSize) {
    // 大小没变：mtime/ctime 也没动才允许复用上次渲染结果；同长度改写（哪怕改在
    // 采样点之外）通常会推进 mtime/ctime。粗时间戳文件系统上时间可能不推进，再用
    // 多点采样指纹兜底。
    if (entry.mtimeMs !== stat.mtimeMs || entry.ctimeMs !== stat.ctimeMs) return false
    return verifyPrefixSamples(entry, fd)
  }
  // 文件变长了：只允许在前缀之后追加。多点采样指纹（含首尾）都要对得上。
  if (stat.size < entry.offset) return false
  if (entry.offset === 0) return true
  return verifyPrefixSamples(entry, fd)
}

/** 扫描到新 offset 后更新前缀采样指纹；读不到就清空，下次宁可全量重扫。 */
function refreshUsageTail(entry: SessionUsageCacheEntry, fd: number): void {
  if (entry.offset <= 0) {
    entry.samples = []
    return
  }
  const length = Math.min(USAGE_SAMPLE_BYTES, entry.offset)
  const offsets = new Set<number>()
  for (const fraction of USAGE_SAMPLE_FRACTIONS) {
    offsets.add(Math.max(0, Math.min(entry.offset - length, Math.floor(entry.offset * fraction))))
  }
  offsets.add(Math.max(0, entry.offset - length))
  const samples: UsagePrefixSample[] = []
  try {
    for (const offset of [...offsets].sort((left, right) => left - right)) {
      const bytes = Buffer.allocUnsafe(length)
      const read = readSync(fd, bytes, 0, length, offset)
      if (read !== length) {
        entry.samples = []
        return
      }
      samples.push({ offset, bytes: Buffer.from(bytes) })
    }
  } catch {
    entry.samples = []
    return
  }
  entry.samples = samples
}

/** 记进缓存并按最近使用排序；超过上限丢掉最旧会话。 */
function rememberSessionUsage(sessionId: string, entry: SessionUsageCacheEntry): void {
  sessionUsageCache.delete(sessionId)
  sessionUsageCache.set(sessionId, entry)
  while (sessionUsageCache.size > SESSION_USAGE_CACHE_LIMIT) {
    const oldest = sessionUsageCache.keys().next().value
    if (oldest === undefined) break
    sessionUsageCache.delete(oldest)
  }
}

/**
 * 读 + 折叠当前会话的用量（壳进程的 `dsc:session-usage` IPC 与测试用）。
 * 文件不存在、读不了、这个会话一行都没有：一律 null——界面据此整段省略。
 *
 * 与 {@link readSessionCostBuckets} 共用同一遍分块扫描：切会话/恢复时两个入口先后调，
 * 第一次扫完之后第二次只读同一会话刚追加的字节；不再整份 `readFileSync` 把几十 MB
 * 日志读进内存、也不为别的会话逐行 JSON.parse。
 */
export function readSessionUsage(sessionId: string): SessionUsageView | null {
  if (sessionId === '') return null
  // 费用桶与用量视图共用扫描状态；文件不存在/读不了时这里会清理缓存并返回 null。
  readSessionCostBuckets(sessionId)
  const entry = sessionUsageCache.get(sessionId)
  if (entry === undefined) return null
  if (entry.renderedUsage.requests === 0 && entry.renderedUsage.toolCalls === 0) return null
  return cloneUsageView(entry.renderedUsage)
}

/** 按块扫用量日志的块大小：会话切换是同步路径，整份读进来会随文件长到几十 MB。 */
const COST_SCAN_CHUNK = 1 << 20

/**
 * 读「某条会话按模型分好的峰谷 token 桶」——会话费用回填的唯一数据源（P0-5）。
 *
 * 为什么需要：状态栏那格费用来自 `Transcript.costBuckets`（内存累计），而每次打开会话
 * 都先 `clear()` 把它换成空 Map；重放历史又明确不重放 usage。于是切走再切回，费用整格
 * 消失。磁盘这本账（每次请求一行，带模型、token、缓存明细与发生时刻）足够把桶原样还原。
 *
 * 为什么不塞进 {@link foldSessionUsage}：`SessionUsageView` 是宿主与壳进程共用的契约
 * 形状（contract/usage.ts），它只表达折叠后的标量；费用要的是「按模型 × 峰谷」的 token
 * 原样。这里也只搬 token、不算钱——单价表在 core/pricing 一份，钱由
 * `estimateSessionCostCny` 算，不在这里另写一遍乘法。
 *
 * 为什么自己按块读：usage.jsonl 是跨会话的流水，几十 MB 时全量 `readFileSync` 会把整份
 * 文件驻留内存。这里按 1 MiB 块扫，只留一行的残尾（用 StringDecoder 处理跨块的多字节
 * 字符），并且先用会话 id 预筛——不含它的行连 JSON 都不解析。
 *
 * 增量：同一会话在进程内记下「已扫到哪个字节、前文尾指纹、累计视图与费用桶」。文件只追加
 * 时下一次只扫新尾部；文件被截断、替换或前缀尾字节变了就从头重扫。完整行进缓存，没有
 * 换行符的尾行只折进本次返回值（不前进 offset，下次重扫不会重复计数）。
 *
 * 口径与内存路径对齐：按每笔的 `t` 判峰谷（与实时按事件到达时刻判是同一时刻，写盘就在
 * 同一毫秒附近），不按 provider 过滤——usage 事件里没有端点名，内存桶本来就不看端点，
 * 加了过滤反而会让回填值比切走前小。端点是否计价由快照那一次 `isDeepseekProvider` 判定。
 *
 * 只折会话 loop 落的行：判官行（`k: 'judge'`）不算——判官不走会话 loop，实时桶里没有它，
 * 回填也不折，保持两边一致。
 *
 * @returns 模型 → 峰谷桶；这条会话一行请求都没有时返回 null（调用方据此不填，别把没有
 *          账画成 0 元）。
 */
export function readSessionCostBuckets(sessionId: string): Map<string, CostBuckets> | null {
  if (sessionId === '') return null
  const file = usageLogFile()
  let fd: number
  try {
    fd = openSync(file, 'r')
  } catch {
    sessionUsageCache.delete(sessionId)
    return null // 还没生成 / 正被别的进程占着：没有账可还原
  }
  try {
    // 用 fstat 而不是先 stat 路径再 open：校验与读取必须针对同一个 fd，避免两者之间
    // 文件被替换/轮转时拿旧 stat 去比新文件。
    let stat: ReturnType<typeof fstatSync>
    try {
      stat = fstatSync(fd)
    } catch {
      sessionUsageCache.delete(sessionId)
      return null
    }
    const needle = sessionIdNeedle(sessionId)
    let entry = sessionUsageCache.get(sessionId)
    const samePrefix = entry !== undefined && hasSameConsumedPrefix(entry, file, fd, stat)
    if (entry !== undefined && !samePrefix) entry = undefined
    if (entry === undefined) entry = emptySessionUsageEntry(file, stat)
    const fullyCached =
      samePrefix &&
      stat.size === entry.snapshotSize &&
      entry.mtimeMs === stat.mtimeMs &&
      entry.ctimeMs === stat.ctimeMs
    if (!fullyCached && stat.size > entry.offset) {
      const decoder = new StringDecoder('utf8')
      const buffer = Buffer.allocUnsafe(COST_SCAN_CHUNK)
      let carry = ''
      let position = entry.offset
      let completeOffset = entry.offset
      let scanFailed = false
      let reachedEof = false
      for (;;) {
        let read = 0
        try {
          read = readSync(fd, buffer, 0, buffer.length, position)
        } catch {
          // 读失败：已经折过的完整行照样算数，但不能把当前文件标成「完整缓存」。
          scanFailed = true
          break
        }
        if (read < 0) {
          scanFailed = true
          break
        }
        if (read === 0) {
          reachedEof = true
          break
        }
        const chunk = buffer.subarray(0, read)
        const lastNewline = chunk.lastIndexOf(0x0a)
        const text = carry + decoder.write(chunk)
        if (lastNewline < 0) {
          carry = text
          position += read
          continue
        }
        const lines = text.split('\n')
        const nextCarry = lines.pop() ?? ''
        for (const line of lines) foldParsedLine(line, sessionId, needle, entry.state)
        carry = nextCarry
        // 换行是单字节 0x0A，原始字节下标就是精确的消费边界；多字节字符不会被拆在它前面
        completeOffset = position + lastNewline + 1
        position += read
      }
      const tailLine = carry + decoder.end()
      entry.offset = completeOffset
      refreshUsageTail(entry, fd)
      const renderedState: UsageFoldState = {
        view: cloneUsageView(entry.state.view),
        buckets: cloneCostBuckets(entry.state.buckets),
        requestRows: entry.state.requestRows,
      }
      // 写盘中断留下的无换行尾行：只折进本次结果，不并入缓存状态（offset 没越过它）。
      // 读失败/没读到 EOF 时 carry 可能不完整，不能折进展示结果。
      if (!scanFailed && reachedEof) foldParsedLine(tailLine, sessionId, needle, renderedState)
      entry.renderedUsage = renderedState.view
      entry.renderedBuckets = renderedState.buckets
      entry.renderedRequestRows = renderedState.requestRows
      if (scanFailed || !reachedEof) {
        // 没扫到文件尾：不把当前 stat 记为完整快照，否则下次会被误判成 fullyCached。
        // offset 已推进到最后一个完整行；下次从 offset 继续重试。
        entry.snapshotSize = Math.min(entry.snapshotSize, entry.offset)
        entry.mtimeMs = stat.mtimeMs
        entry.ctimeMs = stat.ctimeMs
        rememberSessionUsage(sessionId, entry)
        return entry.renderedRequestRows === 0 ? null : cloneCostBuckets(entry.renderedBuckets)
      }
    }
    // 完整扫描（或完全命中缓存 / 文件为空）时才记下当前快照元信息。
    if (!fullyCached) {
      entry.snapshotSize = stat.size
      entry.mtimeMs = stat.mtimeMs
      entry.ctimeMs = stat.ctimeMs
    }
    rememberSessionUsage(sessionId, entry)
    return entry.renderedRequestRows === 0 ? null : cloneCostBuckets(entry.renderedBuckets)
  } finally {
    try {
      closeSync(fd)
    } catch {
      // 关不掉不影响已经读到的账
    }
  }
}
