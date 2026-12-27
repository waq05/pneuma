/**
 * 数据飞轮：把会话日志（L0）派生成**回合流水**（L1）的纯函数。
 *
 * ## 为什么是旁路派生，而不是往会话 jsonl 里加记录
 *
 * 会话日志是重放格式，往里加一种记录就要动 `Session.load` 的折叠语义与界面重放
 * （见 `session.ts` 的 `SessionRecord` 注释：老构建读到不认识的类型静默跳过，代价是
 * 少一段历史）。用量日志当年就是为了同一个理由另起一个文件（`core/usage-log.ts:5-8`）。
 * 这里照抄那条判断：**L1 只读 L0，从不写回**。附带好处是存量会话能回填——飞轮第一天
 * 就有数据，不用等新数据攒够。
 *
 * ## 一个「回合」怎么切
 *
 * 一条 `user` 记录到它之前的下一条 `user` 记录。日志里**没有**「回合结束」这种记录，
 * 所以边界只能靠下一条用户消息反推。**最后一个回合闭没闭由调用方决定**：这份日志是
 * 不是活的会话、这次是不是刚跑完一轮，只有索引器知道（`core/flywheel-index.ts` 的
 * `dropTail`）。纯函数不猜。
 *
 * ## 什么不进 L1
 *
 * 用户输入、模型正文、工具参数与结果原文、文件路径原文，一个字节都不进。留下的只有
 * 计数、枚举、时长与哈希。要看内容就回 L0 看——L0 永远不出机器。
 *
 * ## 已知取不到的东西（别在这里绕）
 *
 *   - `aborted`：日志里没有「用户中断」这种记录，只有 `notice` 里的 `turn-error`。
 *     所以 `end` 只有 `completed` / `error` 两态；中断只能从下一轮的行为间接看。
 *   - 单个工具的耗时：`tool` 记录只带结果写入时刻，发起时刻没落盘。
 *   - 记忆注入条数：不在会话日志里，由 memory 包自己的 `.usage.json` 记账，不在这里
 *     重复一套口径。
 *
 * @module dsc/core/flywheel
 */

/** L1 的 schema 版本。字段一改就加一，读的一侧见到更高的版本整批丢弃，不猜。 */
export const FLYWHEEL_SCHEMA = 1

/**
 * 回合是怎么结束的。
 *
 * 只有两态：日志里能证明的只有「跑完了」与「报过错」。用户中断（`aborted`）没有对应
 * 记录，硬凑一个只会让指标失真。
 */
export type TurnEnd = 'completed' | 'error'

/** 一个回合里的一次工具调用：只留名字与成败。 */
export interface TurnToolStat {
  /** 工具名（`bash` / `edit` / `skill`……）。 */
  n: string
  /** 有没有 `error` 字段。注意：工具可以「成功返回但结果内容说失败」，这里不判语义。 */
  ok: boolean
}

/**
 * 派生出来的一个回合。还没并上用量（要 join `usage.jsonl`）与反馈（要 join 反馈流）。
 */
export interface DerivedTurn {
  /** 本会话里的第几轮（0 基）。`rewind` 之后会重新排，可能有同号覆盖。 */
  turn: number
  /** 这一轮用户消息写入的时刻。 */
  startTs?: number
  /** 这一轮最后一条记录写入的时刻。 */
  endTs?: number
  /**
   * 这一轮的**活跃**毫秒数：相邻记录间隔逐段累加，单段超过 5 分钟按 5 分钟算
   * （会话隔夜续跑时那段「人走开了」不该算成跑了一整天）。
   */
  dur?: number
  /** 这一轮是机器投递起的头（队友汇报、定时任务、目标续跑），不是人打的字。 */
  notice: boolean
  end: TurnEnd
  /** 这一轮里 `turn-error` 提示的条数（≥1 时 `end` 就是 `error`）。 */
  err: number
  /** 这一轮里模型重试的条数。 */
  retry: number
  /** 这一轮里出现过压缩摘要。 */
  compacted: boolean
  /** 逐个工具调用的成败。 */
  tools: TurnToolStat[]
  /** 工具调用总数。 */
  tc: number
  /** 带 `error` 的工具调用数。 */
  tf: number
  /** 这一轮碰过的不同文件数。 */
  files: number
  /** 新增行数合计（同一文件改两次会各算一次）。 */
  added: number
  /** 删除行数合计（同上）。 */
  removed: number
  /** 这一轮读过的技能名（`skill` 工具的调用参数）。 */
  skills: string[]
  /**
   * 这一轮里用户对计划表的裁决（`state(plan)` 的 `decision`）。
   *
   * 只记「批了 / 拒了」，**不记拒因**：拒因是模型写进卡片、用来重做方案的原话，
   * 落盘时没有跟着 `PlanView` 一起存（`src/contract/task.ts` 的 `PlanView` 只有
   * file / title / text / decision）。要记拒因得先改那个类型，本期不动。
   */
  plan?: 'approved' | 'rejected'
  /** 这一轮用的端点与模型（取这一轮开始时最近的一条 `state(model)`）。 */
  prov?: string
  model?: string
}

/**
 * 从 jsonl 读出来的一条原始记录：只认 `type`，别的一律按未知处理。
 *
 * 为什么不用 `SessionRecord`：那个类型在 `session.ts` 里没有导出，而这里是**读历史**，
 * 要能容忍老版本缺字段、将来多字段。用宽松结构 + 逐字段校验，坏一行就跳过一行。
 */
export interface RawRecord {
  readonly type?: unknown
  readonly [key: string]: unknown
}

/** 派生时的累加器：比 `DerivedTurn` 多几个中间量，出口会剥掉。 */
interface Accumulator extends DerivedTurn {
  readonly paths: Set<string>
  readonly skillSet: Set<string>
  /** 本回合「活跃」毫秒数：相邻记录间隔加起来，超大间隔按上限截断。 */
  active: number
  /** 上一条带时刻的记录的时刻。 */
  lastTs?: number
}

/**
 * 相邻两条记录间隔里有「人在不在」这件事：会话隔天续跑时，间隔可能是几十小时。
 *
 * 超过这个上限的间隔不计入活跃时长——它是「人走开了」，不是「这一轮跑了这么久」。
 * 不截的话，一次跨夜的续跑会让「最慢的一轮」变成 46 天（真数据上撞到过）。
 */
const GAP_CAP_MS = 5 * 60 * 1000

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** 新建一个回合的累加器。 */
function openTurn(record: RawRecord, index: number, model: ModelChoice): Accumulator {
  const startTs = asNumber(record['ts'])
  return {
    turn: index,
    ...(startTs === undefined ? {} : { startTs, lastTs: startTs }),
    notice: record['origin'] === 'notice',
    end: 'completed',
    err: 0,
    retry: 0,
    compacted: false,
    tools: [],
    tc: 0,
    tf: 0,
    files: 0,
    added: 0,
    removed: 0,
    skills: [],
    ...(model.prov === undefined ? {} : { prov: model.prov }),
    ...(model.model === undefined ? {} : { model: model.model }),
    paths: new Set<string>(),
    skillSet: new Set<string>(),
    active: 0,
  }
}
/** 会话当前用的端点与模型：从 `state(model)` 记录里读，按写入顺序覆盖。 */
interface ModelChoice {
  prov?: string
  model?: string
}

/** 记一下这条记录的时刻：回合的结束时刻取其中最大的那个，同时累加活跃时长。 */
function touch(acc: Accumulator, record: RawRecord): void {
  const ts = asNumber(record['ts'])
  if (ts === undefined) return
  if (acc.lastTs !== undefined && ts > acc.lastTs) {
    acc.active += Math.min(ts - acc.lastTs, GAP_CAP_MS)
  }
  acc.lastTs = ts
  acc.endTs = acc.endTs === undefined ? ts : Math.max(acc.endTs, ts)
}

/** `changes` 字段可能是单个对象，也可能是一次调用改多个文件时的数组。 */
function changesOf(record: RawRecord): readonly unknown[] {
  const raw = record['changes']
  if (Array.isArray(raw)) return raw
  if (raw !== undefined && raw !== null && typeof raw === 'object') return [raw]
  return []
}

/** 从 `skill` 工具的调用参数里取技能名；参数不是合法 JSON 就当没调过。 */
function skillNameOf(argumentsText: unknown): string | undefined {
  if (typeof argumentsText !== 'string') return undefined
  try {
    const parsed: unknown = JSON.parse(argumentsText)
    if (parsed === null || typeof parsed !== 'object') return undefined
    const name = (parsed as { name?: unknown }).name
    return typeof name === 'string' && name !== '' ? name : undefined
  } catch {
    return undefined
  }
}

/** 把一条 assistant 记录里调过的技能收进本回合。 */
function collectSkills(acc: Accumulator, record: RawRecord): void {
  const calls = record['toolCalls']
  if (!Array.isArray(calls)) return
  for (const call of calls) {
    if (call === null || typeof call !== 'object') continue
    const entry = call as { name?: unknown; arguments?: unknown }
    if (entry.name !== 'skill') continue
    const name = skillNameOf(entry.arguments)
    if (name === undefined) continue
    acc.skillSet.add(name)
  }
}

/**
 * 一份会话日志派生出来的东西。
 */
export interface DerivedSession {
  /** 回合列表（含最后一个可能还没闭合的回合）。 */
  turns: DerivedTurn[]
  /**
   * 作废点：`turn >= voidFrom` 的行全都是「旧版本」，必须重发一遍。
   *
   * 为什么不是「发一条 drop 就完事」：`rewind keep=1` 之后，用户改的那一轮会**占回原来的
   * 轮号**（第 1 轮还是第 1 轮，只是正文变了）。只删后面几轮的话，被改写的那一轮会留在
   * 分片里，报表读到的是一份从没发生过的历史。所以墓碑从 `voidFrom` 起算，`voidFrom`
   * 之后的回合整段重发。多次 rewind 取最早的那个点——重发多几轮是无害的（读的一侧按
   * 版本号取最新，见 `flywheel-index.ts` 的 `rev`），漏发才是有害的。
   */
  voidFrom?: number
}

/**
 * 把一份会话日志的原始记录派生成回合列表。
 *
 * @param records - 按文件顺序排列的原始记录（已 `JSON.parse`，空行先剔掉）。
 * @returns 回合与作废点，见 {@link DerivedSession}。
 */
export function deriveSession(records: readonly RawRecord[]): DerivedSession {
  const turns: Accumulator[] = []
  let current: Accumulator | null = null
  /** 会话当前用的端点与模型：`state(model)` 每次写入都覆盖，新开的回合跟它走。 */
  const model: ModelChoice = {}
  /** 出现过的 rewind 里最早的作废点。 */
  let voidFrom: number | undefined

  for (const record of records) {
    const type = asString(record['type'])

    if (type === 'user') {
      current = openTurn(record, turns.length, model)
      turns.push(current)
      continue
    }

    if (type === 'rewind') {
      // 「从这里往后作废」：与 `Session.load` 的 `case 'rewind'` 同一条规则——保留前
      // `keep` 条**人打的**用户消息，后面的回合整个丢掉。越界的 keep 当没看见。
      const keep = asNumber(record['keep'])
      if (keep === undefined || keep < 0) continue
      const human: number[] = []
      for (let index = 0; index < turns.length; index += 1) {
        if (!turns[index]!.notice) human.push(index)
      }
      if (keep < human.length) {
        const cut = human[keep]!
        turns.length = cut
        voidFrom = voidFrom === undefined ? cut : Math.min(voidFrom, cut)
        // 只有真的截断了才把当前回合清空：越界的 keep 是「没看见」，后续记录照旧归到
        // 正在跑的那一轮里，不能因为一条无效声明把这一轮剩下的记录丢掉。
        current = null
      }
      continue
    }

    // `state(model)` 通常写在第一条用户消息**之前**，所以必须在「当前没有回合就跳过」
    // 那道门之前处理，否则每一轮都拿不到端点与模型。
    if (type === 'state' && record['id'] === 'model') {
      const payload = record['payload']
      if (payload !== null && typeof payload === 'object') {
        const choice = payload as { provider?: unknown; model?: unknown }
        if (typeof choice.provider === 'string') model.prov = choice.provider
        if (typeof choice.model === 'string') model.model = choice.model
      }
    }

    if (current === null) continue
    const acc: Accumulator = current

    switch (type) {
      case 'assistant':
        touch(acc, record)
        collectSkills(acc, record)
        break
      case 'tool': {
        touch(acc, record)
        const name = asString(record['name']) ?? '?'
        const ok = record['error'] === undefined
        acc.tools.push({ n: name, ok })
        acc.tc += 1
        if (!ok) acc.tf += 1
        for (const change of changesOf(record)) {
          if (change === null || typeof change !== 'object') continue
          const summary = change as { path?: unknown; added?: unknown; removed?: unknown }
          const path = asString(summary.path)
          if (path !== undefined) acc.paths.add(path)
          acc.added += asNumber(summary.added) ?? 0
          acc.removed += asNumber(summary.removed) ?? 0
        }
        break
      }
      case 'notice': {
        touch(acc, record)
        const notice = record['notice']
        const kind = notice !== null && typeof notice === 'object'
          ? asString((notice as { kind?: unknown }).kind)
          : undefined
        if (kind === 'turn-error') {
          acc.err += 1
          acc.end = 'error'
        } else if (kind === 'model-retry') {
          acc.retry += 1
        }
        break
      }
      case 'summary':
        touch(acc, record)
        acc.compacted = true
        break
      case 'state': {
        // 计划表的裁决落在这里（`state(plan)` 的 payload.decision）。只认最终两态，
        // `pending` 表示卡还挂着、没有裁决。
        touch(acc, record)
        if (record['id'] === 'plan') {
          const payload = record['payload']
          if (payload !== null && typeof payload === 'object') {
            const decision = (payload as { decision?: unknown }).decision
            if (decision === 'approved' || decision === 'rejected') acc.plan = decision
          }
        }
        break
      }
      default:
        // 其余 state / note / meta 与回合指标无关；正文一条都不留。
        touch(acc, record)
        break
    }
  }

  // 这里**不裁尾**：最后一个回合闭没闭，取决于「这份日志是不是活的会话、现在是不是
  // 刚跑完一轮」，那是调用方才知道的事（见 `core/flywheel-index.ts` 的 `dropTail`）。
  // 纯函数只管把记录翻译成回合，猜一次「应该还没完」就等于把最后一个回合丢掉。
  return {
    turns: turns.map((acc): DerivedTurn => {
      // 活跃时长优先；一条带时刻的记录都没有时才退回「末尾减开头」。
      const span = acc.startTs !== undefined && acc.endTs !== undefined && acc.endTs >= acc.startTs
        ? acc.endTs - acc.startTs
        : undefined
      const dur = acc.active > 0 ? acc.active : span
      return {
        turn: acc.turn,
        ...(acc.startTs === undefined ? {} : { startTs: acc.startTs }),
        ...(acc.endTs === undefined ? {} : { endTs: acc.endTs }),
        ...(dur === undefined ? {} : { dur }),
        notice: acc.notice,
        end: acc.end,
        err: acc.err,
        retry: acc.retry,
        compacted: acc.compacted,
        tools: acc.tools,
        tc: acc.tc,
        tf: acc.tf,
        files: acc.paths.size,
        added: acc.added,
        removed: acc.removed,
        skills: [...acc.skillSet],
        ...(acc.plan === undefined ? {} : { plan: acc.plan }),
        ...(acc.prov === undefined ? {} : { prov: acc.prov }),
        ...(acc.model === undefined ? {} : { model: acc.model }),
      }
    }),
    ...(voidFrom === undefined ? {} : { voidFrom }),
  }
}

/**
 * 只要回合列表的简写。
 *
 * @param records - 会话日志的原始记录。
 * @returns 回合列表，见 {@link DeriveSession}。做落盘的一侧要拿 `voidFrom` 处理 rewind，
 * 请直接用 {@link deriveSession}。
 */
export function deriveTurns(records: readonly RawRecord[]): DerivedTurn[] {
  return deriveSession(records).turns
}
