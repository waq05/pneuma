/**
 * 数据飞轮的第二段：从回合流水里挖「问题签名」，出一份人能读的周报。
 *
 * ## 只吃 L1，不吃 L0
 *
 * 挖掘只读 `TurnRecord[]`（已经并上打标），**不回读会话原文**。原因有二：一是隐私边界
 * 只有一条线（L1 不含原话，挖掘就碰不到原话）；二是挖出来的结论必须能被数字复核——
 * 「某条记忆正文重复了三次」这种要读文本的判据，这里不做，也不假装做了。
 *
 * ## 画一条「不编内容」的底线
 *
 * 每个签名都必须带上**样本量与阈值**，并且样本不够时降级成 `medium` 或干脆不出。
 * 报表在一条高置信签名都没有时，必须明说「本周无高置信项」，不许拿 medium 凑数。
 * 这条是 M2 的验收项：自检里专门造了一份干净数据验它。
 *
 * ## 六个签名各自回答什么
 *
 * | id | 回答 | 数据来源 |
 * |---|---|---|
 * | `tool-fail` | 哪个工具在拖后腿（失败率高 / 连续挂） | `tools[].ok` |
 * | `error-turn` | 有多少轮是跑崩的 | `end` / `err` |
 * | `slow-turn` | 哪些轮慢到离谱 | `dur` |
 * | `skill-unhelpful` | 哪个技能命中了却没帮上忙 | `sk` × `fb` |
 * | `down-cluster` | 踩的原因是不是集中在一类 | `fbr` |
 * | `plan-rejected` | 计划表被打回的比例 | `pd` |
 *
 * ## 两个「想做但没做」的签名（写清楚，免得以后以为漏了）
 *
 * - **重复纠正**：判据是「同一句纠正一周出现三次以上」，要读记忆正文做近似去重。
 *   飞轮不碰正文，这条留给记忆包自己的核对台账（`.verify.json` 的 corrected 计数）。
 * - **死重记忆**：`memory-eval.ts` 已经有一份更细的口径（`injectedTurns ≥ 3` 且
 *   `citedCount = 0`，带覆盖率与错记率）。飞轮再算一遍就是两套口径，直接让人看
 *   `/memory eval` 更对。
 *
 * @module dsc/core/flywheel-mine
 */
import type { TurnRecord } from './flywheel-index.js'

/** 一天的毫秒数。 */
const DAY_MS = 86_400_000

/** 样本下限：少于这么多轮，只报数字不下结论。 */
export const MIN_TURNS = 20

/** 工具失败率的报告线 / 高置信线。 */
const TOOL_RATE_MED = 0.15
const TOOL_RATE_HIGH = 0.25
/** 一个工具至少被调过这么多次才进榜（三五次全挂是噪声）。 */
const TOOL_MIN_CALLS = 5
/** 连续失败多少轮算「连着挂」。 */
const TOOL_STREAK = 3

/** 报错回合占比的线。 */
const ERROR_TURN_RATE = 0.1

/** 慢回合：超过中位数的多少倍、且不短于多少毫秒。 */
const SLOW_FACTOR = 3
/**
 * 慢回合的绝对地板。
 *
 * 为什么是 5 分钟而不是 2 分钟：中位数通常在 100ms 量级（大量一问一答的短回合），
 * 拿 3 倍中位数当线等于拿「所有干活的回合」当异常——真数据上一跑就点了 50 轮，
 * 属于喊狼来了。5 分钟的活跃时长（相邻记录间隔累加、单段封顶 5 分钟）才配叫慢。
 */
const SLOW_FLOOR_MS = 300_000
/** 至少几轮才算「慢回合成问题」。 */
const SLOW_MIN_TURNS = 3

/** 技能：至少命中几次、命中后至少能有几轮被观察、踩率比基线高多少。 */
const SKILL_MIN_HITS = 5
const SKILL_MIN_FOLLOW = 5
const SKILL_DOWN_DELTA = 0.2
/** 技能命中后看后面几轮。 */
const SKILL_FOLLOW_TURNS = 3

/** 踩：至少几踩、单一原因占到多少。 */
const REASON_MIN_DOWNS = 5
const REASON_SHARE = 0.5

/** 计划表：至少几次裁决、打回率多少。 */
const PLAN_MIN_DECIDED = 5
const PLAN_REJECT_RATE = 0.3

/** 每个签名最多挂几个回看指针（再多就没人看了）。 */
const MAX_POINTERS = 5

/** 签名编号。 */
export type SignatureId =
  | 'tool-fail'
  | 'tool-streak'
  | 'error-turn'
  | 'slow-turn'
  | 'skill-unhelpful'
  | 'down-cluster'
  | 'plan-rejected'

/** 置信档。`high` 才配得上「这一条该改」。 */
export type SignatureLevel = 'high' | 'medium'

/** 回看指针：哪条会话的第几轮，为什么值得回看。 */
export interface TurnPointer {
  sid: string
  turn: number
  ts: number
  why: string
}

/** 一条问题签名。 */
export interface Signature {
  id: SignatureId
  level: SignatureLevel
  /** 一行标题（报表的小标题）。 */
  title: string
  /** 一句话结论。 */
  summary: string
  /** 支撑数字，一条一行。 */
  evidence: string[]
  /** 可以去回看的回合。 */
  pointers: TurnPointer[]
}

/** 全窗口的基线读数。 */
export interface MineBaseline {
  turns: number
  sessions: number
  /** 踩过的轮次占比；一次都没打标时为 null。 */
  downRate: number | null
  /** 工具调用失败率；没调过工具时为 null。 */
  failRate: number | null
  /** 回合耗时的中位数 / 95 分位（毫秒）；没有时长数据时为 null。 */
  p50Dur: number | null
  p95Dur: number | null
}

/** 一份周报数据。 */
export interface MineReport {
  /** 窗口起点（含）。 */
  from: number
  /** 窗口终点（含）。 */
  to: number
  days: number
  turns: number
  sessions: number
  baseline: MineBaseline
  signatures: Signature[]
  /** 数据不足或口径说明，不是错误。 */
  notes: string[]
}

/** 挖掘选项。 */
export interface MineOptions {
  /** 现在时刻（自检要钉死它）。 */
  now?: number
  /** 看最近多少天（默认 7）。 */
  days?: number
}

/** 取分位数（0..1），输入需已排序。 */
function quantile(sorted: readonly number[], ratio: number): number | null {
  if (sorted.length === 0) return null
  const index = Math.min(sorted.length - 1, Math.max(0, Math.round((sorted.length - 1) * ratio)))
  return sorted[index] ?? null
}

/** 百分比，保留一位小数；分母为 0 时给 `—`。 */
function percent(value: number, total: number): string {
  if (total === 0) return '—'
  return `${(value / total * 100).toFixed(1)}%`
}

/** 毫秒说成人话（秒 / 分）。 */
function duration(ms: number): string {
  if (ms < 1000) return `${String(Math.round(ms))}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  return `${(ms / 60_000).toFixed(1)}min`
}

/** 一条回合的时间戳说成「哪天的第几轮」。 */
function pointOf(turn: TurnRecord, why: string): TurnPointer {
  return { sid: turn.sid, turn: turn.turn, ts: turn.ts, why }
}

/**
 * 时刻说成日期（**本地时区**）。
 *
 * 与分片命名（`dayOf`）同一个口径：报表是给人看的，「昨天」得是用户过的那个昨天。
 * 用 `toISOString()` 会得到 UTC 日期，跨零点前后的报表会跟分片对不上。
 */
function localDay(ts: number): string {
  const date = new Date(ts)
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${String(date.getFullYear())}-${month}-${day}`
}

/**
 * 挖一遍。
 *
 * @param turns - 已经并上打标的回合流水（`attachFeedback` 的产物）。
 * @param options - 窗口与「现在」。
 * @returns 报表数据，见 {@link MineReport}。
 */
export function mine(turns: readonly TurnRecord[], options: MineOptions = {}): MineReport {
  const now = options.now ?? Date.now()
  const days = options.days ?? 7
  const from = now - days * DAY_MS
  const window = turns.filter((turn) => turn.ts >= from && turn.ts <= now)

  const notes: string[] = []
  const sessions = new Set(window.map((turn) => turn.sid)).size

  const durs = window
    .map((turn) => turn.dur)
    .filter((dur): dur is number => typeof dur === 'number' && dur >= 0)
    .sort((left, right) => left - right)

  const downs = window.filter((turn) => turn.fb === 'down').length
  const marked = window.filter((turn) => turn.fb !== undefined).length
  const toolCalls = window.reduce((sum, turn) => sum + turn.tc, 0)
  const toolFails = window.reduce((sum, turn) => sum + turn.tf, 0)

  const baseline: MineBaseline = {
    turns: window.length,
    sessions,
    downRate: marked === 0 ? null : downs / marked,
    failRate: toolCalls === 0 ? null : toolFails / toolCalls,
    p50Dur: quantile(durs, 0.5),
    p95Dur: quantile(durs, 0.95),
  }

  if (window.length < MIN_TURNS) {
    notes.push(`窗口内只有 ${String(window.length)} 轮，低于 ${String(MIN_TURNS)} 轮的下限：下面只列数字与坐标，不能当结论用。`)
  }
  if (marked === 0) {
    notes.push('窗口内一次标都没打：所有跟踩有关的签名这一轮不判断（打标用 /fb up 或 /fb down <原因>）。')
  }

  const signatures: Signature[] = []

  /* ── 1. 工具失败 ──────────────────────────────────────────────────────── */
  {
    const stats = new Map<string, { calls: number; fails: number }>()
    for (const turn of window) {
      for (const tool of turn.tools) {
        const row = stats.get(tool.n) ?? { calls: 0, fails: 0 }
        row.calls += 1
        if (!tool.ok) row.fails += 1
        stats.set(tool.n, row)
      }
    }
    const ranked = [...stats.entries()]
      .filter(([, row]) => row.calls >= TOOL_MIN_CALLS)
      .map(([name, row]) => ({ name, ...row, rate: row.fails / row.calls }))
      .sort((left, right) => right.rate - left.rate || right.fails - left.fails)
    const worst = ranked[0]
    if (worst !== undefined && worst.rate >= TOOL_RATE_MED) {
      const level: SignatureLevel = worst.rate >= TOOL_RATE_HIGH ? 'high' : 'medium'
      const pointers: TurnPointer[] = []
      for (const turn of window) {
        if (pointers.length >= MAX_POINTERS) break
        if (!turn.tools.some((tool) => tool.n === worst.name && !tool.ok)) continue
        pointers.push(pointOf(turn, `${worst.name} 失败`))
      }
      signatures.push({
        id: 'tool-fail',
        level,
        title: `工具失败集中在 \`${worst.name}\``,
        summary: `${worst.name} 被调 ${String(worst.calls)} 次、失败 ${String(worst.fails)} 次（${percent(worst.fails, worst.calls)}），高于 ${String(Math.round(TOOL_RATE_MED * 100))}% 的报告线。`,
        evidence: ranked.slice(0, 3).map((row) => `${row.name}：${String(row.fails)}/${String(row.calls)} 失败（${percent(row.fails, row.calls)}）`),
        pointers,
      })
    }

    // 连续挂：同一会话里同一个工具连着 3 轮都以失败收场。
    const streaks: TurnPointer[] = []
    const bySession = new Map<string, TurnRecord[]>()
    for (const turn of window) {
      const list = bySession.get(turn.sid) ?? []
      list.push(turn)
      bySession.set(turn.sid, list)
    }
    for (const list of bySession.values()) {
      const ordered = [...list].sort((left, right) => left.turn - right.turn)
      let runTool = ''
      let run = 0
      for (const turn of ordered) {
        const failed = turn.tools.filter((tool) => !tool.ok)
        const same = failed.length > 0 && failed.every((tool) => tool.n === runTool)
        if (same) run += 1
        else {
          runTool = failed[0]?.n ?? ''
          run = failed.length > 0 ? 1 : 0
        }
        if (run === TOOL_STREAK) streaks.push(pointOf(turn, `${runTool} 连续 ${String(TOOL_STREAK)} 轮失败`))
      }
    }
    if (streaks.length > 0) {
      signatures.push({
        id: 'tool-streak',
        level: 'high',
        title: '同一个工具连着挂',
        summary: `${String(streaks.length)} 处出现「同一个工具连续 ${String(TOOL_STREAK)} 轮失败」，这不是偶发。`,
        evidence: streaks.slice(0, MAX_POINTERS).map((point) => `${point.sid.slice(0, 8)}…第 ${String(point.turn)} 轮：${point.why}`),
        pointers: streaks.slice(0, MAX_POINTERS),
      })
    }
  }

  /* ── 2. 报错回合 ──────────────────────────────────────────────────────── */
  {
    const errored = window.filter((turn) => turn.end === 'error')
    if (window.length >= MIN_TURNS && errored.length > 0 && errored.length / window.length >= ERROR_TURN_RATE) {
      signatures.push({
        id: 'error-turn',
        level: errored.length / window.length >= ERROR_TURN_RATE * 2 ? 'high' : 'medium',
        title: '跑崩的回合偏多',
        summary: `${String(errored.length)}/${String(window.length)} 轮以 error 收场（${percent(errored.length, window.length)}），报告线 ${String(Math.round(ERROR_TURN_RATE * 100))}%。`,
        evidence: [`模型重试累计 ${String(window.reduce((sum, turn) => sum + turn.retry, 0))} 次`],
        pointers: errored.slice(0, MAX_POINTERS).map((turn) => pointOf(turn, '以 error 收场')),
      })
    }
  }

  /* ── 3. 慢回合 ────────────────────────────────────────────────────────── */
  {
    const p50 = baseline.p50Dur
    if (p50 !== null) {
      const limit = Math.max(p50 * SLOW_FACTOR, SLOW_FLOOR_MS)
      const slow = window.filter((turn) => typeof turn.dur === 'number' && turn.dur > limit)
      if (slow.length >= SLOW_MIN_TURNS) {
        const total = slow.reduce((sum, turn) => sum + (turn.dur ?? 0), 0)
        signatures.push({
          id: 'slow-turn',
          level: 'medium',
          title: '有一批回合的活跃时长偏长',
          summary: `${String(slow.length)} 轮活跃超过 ${duration(limit)}（中位数 ${duration(p50)}），合计 ${duration(total)}。`,
          evidence: [
            `95 分位 ${baseline.p95Dur === null ? '—' : duration(baseline.p95Dur)}`,
            `最慢一轮 ${duration(Math.max(...slow.map((turn) => turn.dur ?? 0)))}`,
          ],
          pointers: [...slow]
            .sort((left, right) => (right.dur ?? 0) - (left.dur ?? 0))
            .slice(0, MAX_POINTERS)
            .map((turn) => pointOf(turn, `耗时 ${duration(turn.dur ?? 0)}`)),
        })
      }
    }
  }

  /* ── 4. 技能命中却没帮上忙 ────────────────────────────────────────────── */
  {
    /** 会话内取「某个回合之后 N 轮」用的键。 */
    const keyOf = (turn: TurnRecord): string => `${turn.sid}#${String(turn.turn)}`
    const bySession = new Map<string, TurnRecord[]>()
    for (const turn of window) {
      const list = bySession.get(turn.sid) ?? []
      list.push(turn)
      bySession.set(turn.sid, list)
    }
    for (const list of bySession.values()) list.sort((left, right) => left.turn - right.turn)

    /** 技能 → 它每次被读到的位置（会话内的下标）。 */
    const hits = new Map<string, Array<{ list: TurnRecord[]; index: number }>>()
    for (const list of bySession.values()) {
      for (let index = 0; index < list.length; index += 1) {
        for (const skill of list[index]!.sk ?? []) {
          const bucket = hits.get(skill) ?? []
          bucket.push({ list, index })
          hits.set(skill, bucket)
        }
      }
    }

    for (const [skill, positions] of hits) {
      if (positions.length < SKILL_MIN_HITS) continue
      const followed: TurnRecord[] = []
      const followedKeys = new Set<string>()
      for (const { list, index } of positions) {
        for (const next of list.slice(index + 1, index + 1 + SKILL_FOLLOW_TURNS)) {
          followed.push(next)
          followedKeys.add(keyOf(next))
        }
      }
      const markedFollowed = followed.filter((turn) => turn.fb !== undefined)
      if (markedFollowed.length < SKILL_MIN_FOLLOW) continue
      const downsFollowed = markedFollowed.filter((turn) => turn.fb === 'down')

      // 基线要**剔掉**这些被观察的回合：把它们算进基线，效果越强基线越高，
      // 签名就永远触发不了（一开始写成全局基线，自检里量出这个自相矛盾）。
      const rest = window.filter((turn) => turn.fb !== undefined && !followedKeys.has(keyOf(turn)))
      if (rest.length === 0) continue
      const baseRate = rest.filter((turn) => turn.fb === 'down').length / rest.length
      const rate = downsFollowed.length / markedFollowed.length
      if (rate - baseRate < SKILL_DOWN_DELTA) continue

      signatures.push({
        id: 'skill-unhelpful',
        level: 'high',
        title: `技能 \`${skill}\` 命中后更容易被踩`,
        summary: `读了 ${String(positions.length)} 次，之后 ${String(markedFollowed.length)} 个已打标回合里被踩 ${String(downsFollowed.length)} 个（${percent(downsFollowed.length, markedFollowed.length)}），其余回合是 ${(baseRate * 100).toFixed(1)}%。`,
        evidence: [
          `差值 ${((rate - baseRate) * 100).toFixed(1)} 个百分点，报告线 ${String(Math.round(SKILL_DOWN_DELTA * 100))}`,
          `对照样本 ${String(rest.length)} 个已打标回合`,
        ],
        pointers: downsFollowed.slice(0, MAX_POINTERS).map((turn) => pointOf(turn, `读了 ${skill} 之后这一轮被踩`)),
      })
    }
  }

  /* ── 5. 踩的原因集中 ──────────────────────────────────────────────────── */
  {
    const reasons = new Map<string, number>()
    for (const turn of window) {
      if (turn.fb !== 'down') continue
      const key = turn.fbr ?? '(没写原因)'
      reasons.set(key, (reasons.get(key) ?? 0) + 1)
    }
    const ranked = [...reasons.entries()].sort((left, right) => right[1] - left[1])
    const top = ranked[0]
    if (top !== undefined && downs >= REASON_MIN_DOWNS && top[1] / downs >= REASON_SHARE) {
      signatures.push({
        id: 'down-cluster',
        level: 'high',
        title: '踩的原因集中在同一类',
        summary: `${String(downs)} 踩里有 ${String(top[1])} 踩是「${top[0]}」（${percent(top[1], downs)}）。`,
        evidence: ranked.map(([reason, count]) => `${reason}：${String(count)}`),
        pointers: window
          .filter((turn) => turn.fb === 'down' && (turn.fbr ?? '(没写原因)') === top[0])
          .slice(0, MAX_POINTERS)
          .map((turn) => pointOf(turn, `被踩：${top[0]}`)),
      })
    }
  }

  /* ── 6. 计划表被打回 ──────────────────────────────────────────────────── */
  {
    const decided = window.filter((turn) => turn.pd !== undefined)
    const rejected = decided.filter((turn) => turn.pd === 'rejected')
    if (decided.length >= PLAN_MIN_DECIDED && rejected.length / decided.length >= PLAN_REJECT_RATE) {
      signatures.push({
        id: 'plan-rejected',
        level: 'medium',
        title: '计划表被打回的比例偏高',
        summary: `${String(rejected.length)}/${String(decided.length)} 次裁决是打回（${percent(rejected.length, decided.length)}），报告线 ${String(Math.round(PLAN_REJECT_RATE * 100))}%。`,
        evidence: ['拒因没有落盘（`PlanView` 只存文件、标题、正文、裁决），要定位得回会话里看当时那句话'],
        pointers: rejected.slice(0, MAX_POINTERS).map((turn) => pointOf(turn, '计划被打回')),
      })
    }
  }

  signatures.sort((left, right) => {
    if (left.level !== right.level) return left.level === 'high' ? -1 : 1
    return left.id.localeCompare(right.id)
  })

  return { from, to: now, days, turns: window.length, sessions, baseline, signatures, notes }
}

/** 一条签名的 markdown 片段。 */
function renderSignature(signature: Signature): string {
  const badge = signature.level === 'high' ? '🔴 高置信' : '🟡 待观察'
  const lines = [
    `### ${badge}　${signature.title}`,
    '',
    signature.summary,
    '',
  ]
  for (const line of signature.evidence) lines.push(`- ${line}`)
  if (signature.pointers.length > 0) {
    lines.push('', '回看：')
    for (const point of signature.pointers) {
      lines.push(`- \`${point.sid.slice(0, 8)}…\` 第 ${String(point.turn)} 轮 · ${new Date(point.ts).toLocaleString('zh-CN')} — ${point.why}`)
    }
  }
  lines.push('')
  return lines.join('\n')
}

/**
 * 把报表渲染成 markdown。
 *
 * @param report - {@link mine} 的产物。
 * @returns 一份可以直接存盘、也可以贴进对话的 markdown。
 */
export function formatReport(report: MineReport): string {
  const lines: string[] = [
    `# 数据飞轮周报（${localDay(report.from)} → ${localDay(report.to)}）`,
    '',
    `窗口 ${String(report.days)} 天 · ${String(report.turns)} 轮 · ${String(report.sessions)} 个会话`,
    '',
    '## 基线',
    '',
    '| 指标 | 读数 |',
    '|---|---|',
    `| 踩率（已打标的回合里） | ${report.baseline.downRate === null ? '—（一次都没打标）' : `${(report.baseline.downRate * 100).toFixed(1)}%`} |`,
    `| 工具失败率 | ${report.baseline.failRate === null ? '—（没调过工具）' : `${(report.baseline.failRate * 100).toFixed(1)}%`} |`,
    `| 回合耗时 中位 / 95 分位 | ${report.baseline.p50Dur === null ? '—' : duration(report.baseline.p50Dur)} / ${report.baseline.p95Dur === null ? '—' : duration(report.baseline.p95Dur)} |`,
    '',
  ]

  if (report.notes.length > 0) {
    lines.push('## 口径说明', '')
    for (const note of report.notes) lines.push(`- ${note}`)
    lines.push('')
  }

  const high = report.signatures.filter((signature) => signature.level === 'high')
  lines.push('## 本周结论', '')
  if (high.length === 0) {
    lines.push('**本周无高置信项。** 没有哪一条证据强到值得改技能或改提示词；下面的「待观察」只说明有个苗头，别照着它动手。', '')
  } else {
    lines.push(`本周有 ${String(high.length)} 条高置信项，按严重程度排在下面。`, '')
  }

  for (const signature of report.signatures) lines.push(renderSignature(signature))

  if (report.signatures.length === 0) {
    lines.push('（窗口内一个签名都没命中：没有工具失败异常、没有跑崩的回合、没有慢回合、没有打标、没有计划打回。）', '')
  }

  lines.push('---', '', '怎么做这份报表：`/flywheel report` 默认看最近 7 天；`/flywheel report 30` 看 30 天。挖掘只读回合流水，不读会话原文。')
  return lines.join('\n')
}
