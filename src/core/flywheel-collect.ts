/**
 * 数据飞轮的第三段：把回合流水聚合成**能发出去的计数表**，以及导出。
 *
 * ## 为什么先做聚合、不先做上报
 *
 * 「把数字送到某台服务器」需要端点、账号、隐私声明；「把流水数成计数」不需要任何这些。
 * 而后者是前者的全部内容——传输只是最后一跳。所以 M4 的第一版只做两件事：数清楚、写下来，
 * 用户自己决定发给谁。用户亲手看过再发，比任何「已脱敏」的承诺都硬。
 *
 * ## 口径只有一份
 *
 * 周报（`flywheel-mine.ts`）与导出（本模块）必须用同一个 `tally()` 数数。各写一套的话，
 * 半年后会出现「周报说 bash 失败 3%、导出说 12%」——这比没有数据更糟。
 *
 * ## 发出去的只有计数
 *
 * 没有会话 id、没有文件路径、没有用户原话、没有模型回复、没有错误堆栈。唯一的稳定标识是
 * `install`（本机随机 id，可一键重置）——它只用来「同一个人不同天算不算同一个人」，
 * 不绑机器、不绑账号。要更狠的话，把 `install` 也置空，导出仍然成立（只是失去留存口径）。
 *
 * @module dsc/core/flywheel-collect
 */
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { TurnRecord } from './flywheel-index.js'

/** 导出格式版本。字段一变就加一，读的一侧按版本整批丢弃。 */
export const EXPORT_SCHEMA = 1

/** 一天的计数。字段全是数字，没有文本。 */
export interface DailyStat {
  /** 本地日期 `YYYY-MM-DD`。 */
  day: string
  turns: number
  sessions: number
  /** 回合是怎么结束的。 */
  ends: { completed: number; error: number }
  /** 工具名 → 调用次数 / 失败次数。 */
  tools: Record<string, { calls: number; fails: number }>
  /** 模型名 → 回合数（模型名认不出来时归到 `(未记)`）。 */
  models: Record<string, number>
  /** token 合计；`turnsWithUsage` 是有用量账的回合数，0 说明这段数据没有账。 */
  tokens: { input: number; output: number; cacheHit: number; cacheMiss: number; turnsWithUsage: number }
  /** 打标合计与原因分布（原因没写的归到 `(未写)`）。 */
  feedback: { up: number; down: number; reasons: Record<string, number> }
  /** 技能名 → 命中轮数。 */
  skills: Record<string, number>
}

/** 一份导出文件。 */
export interface ExportPayload {
  v: number
  /** 本机随机 id（可重置）。不想要可以置空，导出仍成立。 */
  install: string
  /** 应用版本。 */
  app?: string
  /** `process.platform`。 */
  os: string
  /** Node 主版本号。 */
  node: string
  /** 窗口起止（本地日期）。 */
  from: string
  to: string
  days: DailyStat[]
  /** 口径说明（数据不足、老会话没有用量账之类）。 */
  notes: string[]
}

/**
 * 一次数数的结果：窗口级的合计与分组。
 *
 * 周报与导出共用它。**改这里的口径就是同时改两份产物的口径**，这是故意的。
 */
export interface Tally {
  turns: number
  /** 去重后的会话数。 */
  sessions: number
  toolCalls: number
  toolFails: number
  /** 工具名 → 调用与失败次数。 */
  byTool: Map<string, { calls: number; fails: number }>
  /** 打成「踩」的回合数。 */
  downs: number
  /** 打过标的回合数（赞 + 踩）。 */
  marked: number
  /** 打标原因 → 次数（只在踩上有原因）。 */
  reasons: Map<string, number>
  /** 结束状态 → 次数。 */
  ends: { completed: number; error: number }
  /** 模型 → 回合数。 */
  models: Map<string, number>
  /** token 合计。 */
  tokens: { input: number; output: number; cacheHit: number; cacheMiss: number; turnsWithUsage: number }
  /** 技能 → 命中轮数。 */
  skills: Map<string, number>
}

/** 模型名认不出来时的桶。 */
const UNKNOWN_MODEL = '(未记)'
/** 踩了但没写原因时的桶。 */
const UNKNOWN_REASON = '(未写)'

/** 建一个空的统计器。 */
function emptyTally(): Tally {
  return {
    turns: 0,
    sessions: 0,
    toolCalls: 0,
    toolFails: 0,
    byTool: new Map(),
    downs: 0,
    marked: 0,
    reasons: new Map(),
    ends: { completed: 0, error: 0 },
    models: new Map(),
    tokens: { input: 0, output: 0, cacheHit: 0, cacheMiss: 0, turnsWithUsage: 0 },
    skills: new Map(),
  }
}

/**
 * 数一遍。
 *
 * @param turns - 回合流水（已并上打标）。
 * @returns 窗口级合计，见 {@link Tally}。
 */
export function tally(turns: readonly TurnRecord[]): Tally {
  const out = emptyTally()
  const sessions = new Set<string>()
  for (const turn of turns) {
    out.turns += 1
    sessions.add(turn.sid)
    out.ends[turn.end] += 1
    // 工具数优先从明细数：`tc`/`tf` 本来就是 `tools[]` 的汇总，两边只认一个源，
    // 手写的行（自检里那种）才不会出现「明细说 2 次失败、汇总说 1 次」。
    // 没有明细时才退回汇总（防御老数据或将来裁掉明细的情况）。
    if (turn.tools.length === 0) {
      out.toolCalls += turn.tc
      out.toolFails += turn.tf
    } else {
      for (const tool of turn.tools) {
        const row = out.byTool.get(tool.n) ?? { calls: 0, fails: 0 }
        row.calls += 1
        if (!tool.ok) row.fails += 1
        out.byTool.set(tool.n, row)
      }
      out.toolCalls += turn.tools.length
      out.toolFails += turn.tools.filter((tool) => !tool.ok).length
    }
    if (turn.fb !== undefined) {
      out.marked += 1
      if (turn.fb === 'down') {
        out.downs += 1
        const reason = turn.fbr ?? UNKNOWN_REASON
        out.reasons.set(reason, (out.reasons.get(reason) ?? 0) + 1)
      }
    }
    const model = turn.model ?? UNKNOWN_MODEL
    out.models.set(model, (out.models.get(model) ?? 0) + 1)
    if (typeof turn.i === 'number') {
      out.tokens.turnsWithUsage += 1
      out.tokens.input += turn.i
      out.tokens.output += turn.o ?? 0
      out.tokens.cacheHit += turn.ch ?? 0
      out.tokens.cacheMiss += turn.cm ?? 0
    }
    for (const skill of turn.sk ?? []) {
      out.skills.set(skill, (out.skills.get(skill) ?? 0) + 1)
    }
  }
  out.sessions = sessions.size
  return out
}

/** 把 Map 转成按次数降序的普通对象（导出要能 JSON 化）。 */
function ranked(map: Map<string, number>): Record<string, number> {
  const out: Record<string, number> = {}
  for (const [key, value] of [...map.entries()].sort((left, right) => right[1] - left[1])) out[key] = value
  return out
}

/**
 * 按本地日期分天聚合。
 *
 * @param turns - 回合流水（已并上打标）。窗口由调用方先过滤好。
 * @returns 按日期升序的每日计数。
 */
export function aggregateByDay(turns: readonly TurnRecord[]): DailyStat[] {
  const buckets = new Map<string, TurnRecord[]>()
  for (const turn of turns) {
    const day = dayOf(turn.ts)
    const list = buckets.get(day) ?? []
    list.push(turn)
    buckets.set(day, list)
  }
  const days: DailyStat[] = []
  for (const day of [...buckets.keys()].sort()) {
    const counted = tally(buckets.get(day) ?? [])
    const tools: Record<string, { calls: number; fails: number }> = {}
    for (const [name, row] of [...counted.byTool.entries()].sort((left, right) => right[1].calls - left[1].calls)) {
      tools[name] = { calls: row.calls, fails: row.fails }
    }
    days.push({
      day,
      turns: counted.turns,
      sessions: counted.sessions,
      ends: counted.ends,
      tools,
      models: ranked(counted.models),
      tokens: counted.tokens,
      feedback: { up: counted.marked - counted.downs, down: counted.downs, reasons: ranked(counted.reasons) },
      skills: ranked(counted.skills),
    })
  }
  return days
}

/** 时刻说成本地日期。与分片命名、周报头同一个口径。 */
function dayOf(ts: number): string {
  const date = new Date(ts)
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${String(date.getFullYear())}-${month}-${day}`
}

/**
 * 生成一份导出。
 *
 * @param turns - 已按窗口过滤、并已并上打标的回合。
 * @param options - install / app / 窗口日期。
 * @returns 可序列化的导出对象与「该不该提醒用户」的说明。
 */
export function buildExport(
  turns: readonly TurnRecord[],
  options: { install: string; app?: string; from: string; to: string },
): ExportPayload {
  const days = aggregateByDay(turns)
  const total = tally(turns)
  const notes: string[] = []
  if (turns.length === 0) notes.push('窗口内一个回合都没有：这份导出是空的。')
  if (total.marked === 0 && turns.length > 0) notes.push('窗口内一次标都没打：反馈那一栏全是 0，不代表「没有不满意」。')
  if (total.tokens.turnsWithUsage === 0 && turns.length > 0) {
    notes.push('窗口内没有一个回合有 token 账：用量流是后来才有的，更早的会话查不到。')
  } else if (total.tokens.turnsWithUsage < turns.length) {
    notes.push(`${String(turns.length - total.tokens.turnsWithUsage)} 个回合没有 token 账（更早的会话没有用量记录），tokens 那一栏只统计有账的那部分。`)
  }
  if (total.models.has(UNKNOWN_MODEL)) {
    notes.push(`${String(total.models.get(UNKNOWN_MODEL) ?? 0)} 个回合认不出模型（老会话没有模型记录）。`)
  }
  return {
    v: EXPORT_SCHEMA,
    install: options.install,
    ...(options.app === undefined ? {} : { app: options.app }),
    os: process.platform,
    node: process.versions.node.split('.')[0] ?? '',
    from: options.from,
    to: options.to,
    days,
    notes,
  }
}

/** 把导出的数据渲染成人人可读的 markdown（给人贴、给 issue 用）。 */
export function formatExportMarkdown(payload: ExportPayload): string {
  const sum = (pick: (day: DailyStat) => number): number => payload.days.reduce((total, day) => total + pick(day), 0)
  const turns = sum((day) => day.turns)
  const sessions = sum((day) => day.sessions)
  const ok = sum((day) => day.ends.completed)
  const failed = sum((day) => day.ends.error)
  const up = sum((day) => day.feedback.up)
  const down = sum((day) => day.feedback.down)
  const input = sum((day) => day.tokens.input)
  const output = sum((day) => day.tokens.output)
  const withUsage = sum((day) => day.tokens.turnsWithUsage)

  const tools = new Map<string, { calls: number; fails: number }>()
  for (const day of payload.days) {
    for (const [name, row] of Object.entries(day.tools)) {
      const acc = tools.get(name) ?? { calls: 0, fails: 0 }
      acc.calls += row.calls
      acc.fails += row.fails
      tools.set(name, acc)
    }
  }
  const toolRows = [...tools.entries()].sort((left, right) => right[1].calls - left[1].calls).slice(0, 8)

  const models = new Map<string, number>()
  for (const day of payload.days) {
    for (const [name, count] of Object.entries(day.models)) models.set(name, (models.get(name) ?? 0) + count)
  }

  const reasons = new Map<string, number>()
  for (const day of payload.days) {
    for (const [name, count] of Object.entries(day.feedback.reasons)) reasons.set(name, (reasons.get(name) ?? 0) + count)
  }

  const percent = (part: number, whole: number): string => (whole === 0 ? '—' : `${(part / whole * 100).toFixed(1)}%`)
  const lines: string[] = [
    `# numa 使用摘要（${payload.from} → ${payload.to}）`,
    '',
    `安装标识 \`${payload.install}\` · 版本 ${payload.app ?? '—'} · ${payload.os} · Node ${payload.node}`,
    '',
    '## 总量',
    '',
    '| 指标 | 读数 |',
    '|---|---|',
    `| 会话 / 回合 | ${String(sessions)} / ${String(turns)} |`,
    `| 回合结果 | ${String(ok)} 完成、${String(failed)} 报错（${percent(failed, turns)}） |`,
    `| 打标 | ${String(up)} 赞、${String(down)} 踩${down === 0 ? '' : `（踩里 ${percent(reasons.get('wrong') ?? 0, down)} 是 wrong）`} |`,
    `| token | 输入 ${String(input)}、输出 ${String(output)}（有账的 ${String(withUsage)} 轮） |`,
    '',
  ]

  if (toolRows.length > 0) {
    lines.push('## 工具', '', '| 工具 | 调用 | 失败 | 失败率 |', '|---|---|---|---|')
    for (const [name, row] of toolRows) {
      lines.push(`| ${name} | ${String(row.calls)} | ${String(row.fails)} | ${percent(row.fails, row.calls)} |`)
    }
    lines.push('')
  }

  if (models.size > 0) {
    lines.push('## 模型', '')
    for (const [name, count] of [...models.entries()].sort((left, right) => right[1] - left[1])) {
      lines.push(`- ${name}：${String(count)} 轮`)
    }
    lines.push('')
  }

  if (payload.notes.length > 0) {
    lines.push('## 口径说明', '')
    for (const note of payload.notes) lines.push(`- ${note}`)
    lines.push('')
  }

  lines.push('---', '', '这份摘要由 `/flywheel export` 生成：只有计数，没有你的对话内容、文件路径与模型回复。', '')
  return lines.join('\n')
}

/**
 * 读本机安装标识；没有就生成一个。
 *
 * 为什么用文件而不是机器指纹：文件看得见、删得掉、能一键重置；机器指纹（MAC、硬盘序列号）
 * 用户既看不见也改不了，那是跟踪不是统计。
 *
 * @param file - 标识文件路径。
 * @param now - 生成新标识时用的随机源时刻（自检钉死它，正常调用不用传）。
 * @returns 8 位十六进制的标识。
 */
export function ensureInstallId(file: string, now = Date.now()): string {
  try {
    const existing = readFileSync(file, 'utf8').trim()
    if (/^[0-9a-f]{8}$/.test(existing)) return existing
  } catch {
    // 读不到就当没有
  }
  const id = randomBytes(4).toString('hex')
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${id}\n`, 'utf8')
  void now
  return id
}
