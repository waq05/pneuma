/**
 * memory-dream 插件：空闲做梦器（M1 骨架）。
 *
 * 主会话每收一轮尾就重新起表；空闲够久、不忙、今天还有预算、也没连环失败时，在后台
 * 起一轮「做梦」：新建一条临时会话、给模型一份记忆条目快照，让它回顾、纠正、抽象、
 * 补料。写入一律由模型经 `memory` 工具完成——做梦器只负责**给料 + 驱动**，永远不碰
 * 磁盘上的记忆文件（服务契约里也没给它 write / prune）。
 *
 * 为什么单独一个包：它不是记忆本身，而是记忆的节拍器；用户可以从插件中心单独关掉它，
 * 关掉之后记忆的读写完全不受影响。
 *
 * @module dsc/plugins/memory-dream
 */
import type { Plugin } from '@deepseek-ai/cordis'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { DreamRecord } from '@pneuma/runtime/contract.js'
import { resolvePluginConfig } from '@pneuma/runtime/core/plugin-registry.js'
import { clampInt as clamp } from '@pneuma/runtime/core/clamp.js'
import { dscPath } from '@pneuma/runtime/core/path-policy.js'
import type { MiniAgent } from '@pneuma/session-core/loop.js'
import type { AgentStatusPayload } from '@pneuma/runtime/services/types.js'
import { DreamScheduler, nextBudget, type DreamBudget } from './scheduler.js'
import { withDreamsLock } from './dream-lock.js'
import { runDream } from './runner.js'

/** 配置键（`~/.dsc/plugins.json` 里 `file` 等于这个名字那一项的 `config`）。 */
const CONFIG_KEY = 'memory-dream'

/** 账本留最近多少轮（与契约层的 `DreamRecord` 注释、设计文档 §5.4 同一口径）。 */
const DREAM_RECORDS_KEEP = 20

/** 插件配置（`dreamEnabled` 等键的值；区间外的值夹回来，类型不对就用默认）。 */
interface DreamConfig {
  /** 总开关：关掉之后既不起表也不跑手动命令。 */
  enabled: boolean
  /** 用户活动之后等多少分钟算空闲。 */
  idleMinutes: number
  /** 两轮做梦之间至少隔几小时。 */
  dreamEveryHours: number
  /** 一天最多跑几轮。 */
  dreamMaxPerDay: number
  /** 单轮最多几次模型请求。 */
  dreamMaxTurns: number
  /** 单轮墙钟上限（秒）。 */
  dreamSeconds: number
}

/** 取配置：默认值见任务书（M1 不加设置项，只认 `plugins.json` 里手写的键）。 */
function readConfig(passed?: unknown): DreamConfig {
  const raw = resolvePluginConfig(CONFIG_KEY, passed)
  const flag = (value: unknown, fallback: boolean): boolean =>
    value === undefined ? fallback : value === true || value === 'true'
  return {
    enabled: flag(raw.dreamEnabled, true),
    idleMinutes: clamp(raw.idleMinutes, 1, 24 * 60, 10),
    dreamEveryHours: clamp(raw.dreamEveryHours, 1, 24 * 7, 6),
    dreamMaxPerDay: clamp(raw.dreamMaxPerDay, 1, 50, 4),
    dreamMaxTurns: clamp(raw.dreamMaxTurns, 1, 50, 6),
    dreamSeconds: clamp(raw.dreamSeconds, 30, 3600, 180),
  }
}

/**
 * 账本（`~/.dsc/memory/.dreams.json`）：预算 + 每轮的账。
 *
 * 为什么预算与记录同一个文件：两者同一条生命周期（一轮跑完一起变），拆两个文件就得
 * 保证两处一致，坏一处就出现「记了轮数但没有账」。记忆包的 `dreams()` 读同一个文件的
 * `records`（它只读，写入只在这里）。
 */
interface DreamLedger {
  version: 1
  budget: DreamBudget
  records: DreamRecord[]
}

/** 空账本（文件不存在、坏掉时用）。 */
function emptyLedger(): DreamLedger {
  return { version: 1, budget: { lastAt: 0, day: '', count: 0, failures: 0 }, records: [] }
}

/** 账本路径。 */
function dreamsFile(): string {
  return dscPath('memory', '.dreams.json')
}

/** 读账本：读不到 / 坏掉按空账处理（账本是审计面，它坏掉不该挡住做梦）。 */
function readLedger(): DreamLedger {
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(dreamsFile(), 'utf8')) as unknown
  } catch {
    return emptyLedger()
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return emptyLedger()
  const row = raw as Record<string, unknown>
  const rawBudget = row['budget']
  const budgetRow = rawBudget !== null && typeof rawBudget === 'object' && !Array.isArray(rawBudget) ? (rawBudget as Record<string, unknown>) : {}
  const budget: DreamBudget = {
    lastAt: typeof budgetRow['lastAt'] === 'number' && Number.isFinite(budgetRow['lastAt']) ? budgetRow['lastAt'] : 0,
    day: typeof budgetRow['day'] === 'string' ? budgetRow['day'] : '',
    count: typeof budgetRow['count'] === 'number' ? budgetRow['count'] : 0,
    failures: typeof budgetRow['failures'] === 'number' ? budgetRow['failures'] : 0,
  }
  const records = Array.isArray(row['records']) ? (row['records'] as DreamRecord[]) : []
  return { version: 1, budget, records }
}

/**
 * 写账本：先写临时文件再 rename 覆盖。
 *
 * @returns true = 落盘成功；false = 写不进去（磁盘满 / 目录被占），由调用方如实回报。
 */
function writeLedger(ledger: DreamLedger): boolean {
  const target = dreamsFile()
  let tmp: string | null = null
  try {
    mkdirSync(dirname(target), { recursive: true })
    // 为什么不直接 writeFileSync 到目标：写到一半被进程杀掉会留半截 JSON，读侧按空账
    // 处理 → 预算清零、当天轮数从头算。同目录 rename 是原子的，要么旧的要么新的。
    // 代价：临时文件名带 pid + 时间戳，每次唯一；进程在 writeFileSync 与 rename 之间被
    // 强杀时，`~/.dsc/memory/` 下会留一份 `.dreams.json.tmp-*` 垃圾（不坏数据，下次不会
    // 复用这个名字）。正常路径靠 renameSync 把临时文件收走，不落垃圾。
    tmp = `${target}.tmp-${String(process.pid)}-${String(Date.now())}`
    writeFileSync(tmp, `${JSON.stringify(ledger, null, 2)}\n`, 'utf8')
    renameSync(tmp, target)
    tmp = null
    return true
  } catch {
    if (tmp !== null) {
      try {
        rmSync(tmp, { force: true })
      } catch {
        // 删不掉就留着：只是一份临时垃圾，不影响账本读取
      }
    }
    return false
  }
}

/**
 * 把一轮的账与预算在**一次跨进程锁内**写回（M6）。
 *
 * 为什么要连记录与预算一次写完：原先「追记录」与「scheduler.settle 改预算」各做一次
 * 「读 → 改 → 写」，两次之间隔着锁外的时间窗；两个宿主同时做梦时后写覆盖先写，会丢记录、
 * 还可能把当日预算改回去（审计 §16.4 第 1/6 条）。现在锁内一次完成：读旧账 → 追记录并裁到
 * 最近 {@link DREAM_RECORDS_KEEP} 条 → 用同一份旧预算算 {@link nextBudget} → 写回。
 *
 * 拿不到锁 / 写不进去都返回失败，由调用方发 `dsc/notice` 如实说明——预算与记录不静默丢。
 */
function commitDream(record: DreamRecord, at: number): { ok: true } | { ok: false; error: string } {
  const locked = withDreamsLock(dreamsFile(), () => {
    const ledger = readLedger()
    ledger.records = [...ledger.records, record].slice(-DREAM_RECORDS_KEEP)
    ledger.budget = nextBudget(ledger.budget, record.outcome, at)
    return writeLedger(ledger)
  })
  if (!locked.ok) return locked
  return locked.value ? { ok: true } : { ok: false, error: '账本写不进去（磁盘满或目录不可写）' }
}

/** 一轮的账里给人看的那几行（`/dream list`）。 */
function describeRecord(record: DreamRecord): string {
  const at = new Date(record.startedAt)
  const pad = (value: number): string => String(value).padStart(2, '0')
  const when = `${String(at.getFullYear())}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`
  const outcome =
    record.outcome === 'done' ? '做完' : record.outcome === 'skipped' ? '没料跳过' : record.outcome === 'aborted' ? '被打断' : '失败'
  const seconds = record.endedAt === undefined ? '—' : `${String(Math.max(0, Math.round((record.endedAt - record.startedAt) / 1000)))} 秒`
  const ops = Object.entries(record.ops)
    .map(([name, count]) => `${name}×${String(count)}`)
    .join('、')
  // M3：有核对判定时多一行「确认 / 纠正 / 删除」，没有核对的轮不显示（账本里也没有字段）。
  const verdicts =
    record.verdicts === undefined
      ? ''
      : `\n    核对：确认 ${String(record.verdicts.confirmed)} · 纠正 ${String(record.verdicts.corrected)} · 删除 ${String(record.verdicts.dropped)}`
  return [
    `${when} · ${record.cwd} · ${outcome} · 请求 ${String(record.requests)} 次 · ${seconds}`,
    `    动过：${ops === '' ? '没动任何东西' : ops}${verdicts}${record.error === undefined ? '' : `\n    错误：${record.error}`}${record.file === undefined ? '' : `\n    会话：${record.file}`}`,
  ].join('\n')
}

export const memoryDreamPlugin: Plugin.Object = {
  name: 'memory-dream',
  // `guards`（M6）：做梦轮的工具调用也要过宿主守卫链——只读工具问沙箱 / 模式 / 钩子，
  // 结果过遮红；不给的话 dream 会话是一条绕过整条链的独立通道。
  inject: ['session', 'llm', 'tools', 'memory', 'commands', 'guards'],
  apply(ctx, passed) {
    let config = readConfig(passed)
    /** 有会话在跑：`dsc/agent-status`（主会话与后台队友）、`dsc/turn-start/end`（主会话）一起维护，非空即忙。 */
    const working = new Set<string>()
    /** 在跑的那一轮的 agent：用户开口时用它打断。 */
    let activeAgent: MiniAgent | null = null
    /** 在跑的那一轮的 dream 会话 id：别把它记进 `working`，也别让它被当成用户活动。 */
    let activeSessionId: string | null = null
    /** 进程内布尔锁：同一个进程不并发两轮做梦。 */
    let running = false
    /** 插件已卸载：还在飞的那一轮回来时不再写账本、不再往对话里发话。 */
    let disposed = false

    const isBusy = (): boolean => working.size > 0

    const scheduler = new DreamScheduler({
      idleMs: () => config.idleMinutes * 60_000,
      everyMs: () => config.dreamEveryHours * 3_600_000,
      maxPerDay: () => config.dreamMaxPerDay,
      now: () => Date.now(),
      read: () => readLedger().budget,
      // `read` 仍被节拍器的闸门用到（只读旧预算判间隔 / 当日轮数 / 熔断）。
      // `write` 是**空写**死路径：真正的落盘在 `commitDream` 里、一次跨进程锁内连记录与预算
      // 一起写（M6）。在这里再写一遍就是「锁外读改写」，两个宿主同时做梦会互相覆盖（审计
      // §16.4 第 1 条）。因此 `DreamScheduler.settle()` 在生产里不再被调用，只留给包级测试
      // 用假 read/write 验预算语义——别把真实落盘接到这里（见 scheduler.ts 上的 @deprecated）。
      write: () => undefined,
      isBusy,
      onFire: () => {
        startDream(false)
      },
    })

    /**
     * 起一轮做梦。
     * @param manual - 是不是 `/dream now` 手动点的：绕过节拍，但仍受忙与失败熔断约束；
     *                 结果与拒绝理由都直接回给用户（后台自动跑的那轮不打扰人，除非失败）。
     */
    const startDream = (manual: boolean): void => {
      if (disposed) return
      if (!config.enabled) {
        if (manual) ctx.emit('dsc/notice', '做梦器现在是关着的（打开 ~/.dsc/plugins.json，把 memory-dream 的 dreamEnabled 改成 true）')
        return
      }
      if (running) {
        if (manual) ctx.emit('dsc/notice', '已经有一轮做梦在跑了，等它收工再说')
        return
      }
      const gate = manual ? scheduler.canRunNow(isBusy()) : scheduler.canRun(isBusy())
      if (!gate.ok) {
        if (manual) ctx.emit('dsc/notice', `这一轮先不做梦：${gate.reason}`)
        return
      }
      running = true
      if (manual) ctx.emit('dsc/notice', '开始了一轮做梦；做完会记进 ~/.dsc/memory/.dreams.json（/dream list 可查）')
      // 冻结宿主会话身份（M6）：守卫链按会话查沙箱 / 模式 / 审批档位，而 dream 会话是临时
      // 新开的、不在宿主名册里，沙箱会按「归属会话已经结束」直接拒。所以现在记下触发这一
      // 轮的会话（id + jsonl 路径），dream 的只读工具按它改写守卫入参（先例：
      // `subagent/index.ts:1017-1030` 的会话别名解析）。不写成全局 resolver：那是所有会话
      // 共用的表，dream 之外没人需要，注册错还会影响正常会话的归属判定。
      // 缺 guards 服务或会话身份（包级探针 / 假宿主）时退回纯白名单旧行为，不硬造一条空链。
      const host = ctx.session.current()
      const hostId = typeof host.meta.id === 'string' ? host.meta.id : ''
      const hostPath = typeof host.filePath === 'string' ? host.filePath : ''
      const hostGuard =
        ctx.guards !== undefined && hostId !== '' && hostPath !== ''
          ? { chain: ctx.guards, sessionId: hostId, sessionPath: hostPath }
          : undefined
      void runDream({
        cwd: host.meta.cwd,
        services: { llm: ctx.llm, tools: ctx.tools, memory: ctx.memory },
        ...(hostGuard === undefined ? {} : { hostGuard }),
        maxTurns: config.dreamMaxTurns,
        maxMs: config.dreamSeconds * 1000,
        onAgent: (agent) => {
          activeAgent = agent
          // 上一轮收工（agent 为 null）时，把它那条 dream 会话从忙集合里摘掉：正常路径
          // 它根本不会进来（runner 不发总线事件），但审批等其它路径可能记过一笔，留着
          // 就会让 `isBusy()` 永远为真、之后每一轮都被拒（M1 复审的泄漏）。
          if (agent === null) {
            if (activeSessionId !== null) working.delete(activeSessionId)
            activeSessionId = null
            return
          }
          activeSessionId = agent.sessionId
        },
      })
        .then((record) => {
          // 插件已经卸载：这一轮不做梦的账了，也不再往对话流里发话。
          if (disposed) return
          // 记录与预算一次锁内写完（M6）：两个宿主同时做梦也不会互相覆盖、预算不会被改回去。
          const committed = commitDream(record, Date.now())
          if (!committed.ok) {
            // 不静默丢账：告诉用户这一轮的记录与预算都没写进去，下一轮按旧账判。
            ctx.emit('dsc/notice', `这一轮做梦的账没记上（${committed.error}）：预算与记录都按没写算`)
          }
          if (record.outcome === 'failed') {
            ctx.emit('dsc/notice', `做梦失败：${record.error ?? '未知原因'}`)
          } else if (manual) {
            const what = record.outcome === 'done' ? '做完了' : record.outcome === 'skipped' ? '没东西可做，跳过了' : '被用户打断，先收工'
            ctx.emit('dsc/notice', `这一轮做梦${what}（模型请求 ${String(record.requests)} 次）`)
          }
        })
        .catch((error: unknown) => {
          // runDream 自己兜住了所有异常；走到这里说明记账/收尾这一步炸了，别把锁留在原处。
          if (disposed) return
          ctx.emit('dsc/notice', `做梦收尾时出错：${error instanceof Error ? error.message : String(error)}`)
        })
        .finally(() => {
          running = false
          activeAgent = null
          activeSessionId = null
        })
    }

    // ── 节拍：用户活动重置空闲计时，回合起止维护忙集合 ────────────────────────
    // turn-start/end 记忙只覆盖**发总线事件**的 agent（agent 插件、审批、ask、plan 这些）。
    // 后台队友（subagent 自己的 MiniAgent）不发 turn-start/end——那会在用户没回来时取消正在
    // 做的梦；M6 起由 `subagent/index.ts` 的 `emitTeammateStatus` 在队友回合起止发
    // `dsc/agent-status`（working / idle），stop / 移除 / 挤出名单 / 卸载时也显式补 idle。
    // 所以队友干活期间 working 非空，做梦被忙闸拦住，不会和队友并发烧模型（审计 P1-7）。
    ctx.on('dsc/turn-start', (payload) => {
      // 载荷缺省（老式直接 emit / 探针）时按「只是用户活动」处理，别拿 undefined 去取字段。
      if (payload !== undefined) working.add(payload.sessionId)
      // 用户回来了（开始新一轮对话）：正在跑的那一轮立刻停，半截日志留着，下一轮新文件重来。
      try {
        activeAgent?.cancel()
      } catch {
        // 已经收工
      }
      if (config.enabled) scheduler.touch()
    })
    ctx.on('dsc/turn-end', (_reason, signal) => {
      if (signal !== undefined) working.delete(signal.sessionId)
      if (!config.enabled) return
      scheduler.touch()
    })
    // 跨会话运行状态：审批卡等路径也会发；dream 会话自己那一条直接忽略——它没有对应的
    // 收尾事件，记进来就永远删不掉，`isBusy()` 恒真、之后每一轮做梦都被拒。
    ctx.on('dsc/agent-status', (payload: AgentStatusPayload) => {
      if (activeSessionId !== null && payload.sessionId === activeSessionId) return
      if (payload.state === 'idle') working.delete(payload.sessionId)
      else working.add(payload.sessionId)
    })

    // ── /dream ───────────────────────────────────────────────────────────────
    ctx.effect(
      () =>
        ctx.commands.register(
          { name: 'dream', args: '[now | list]', description: '空闲做梦器：立刻做一轮 / 看最近几轮做了什么' },
          ({ args, ui }) => {
            const sub = (args[0] ?? '').toLowerCase()
            if (sub === 'now') {
              startDream(true)
              return
            }
            if (sub === 'list') {
              const records = ctx.memory.dreams()
              if (records.length === 0) {
                ui.notice('还没有做过梦。空闲一会儿会自动做，也可以 /dream now 立刻来一轮。')
                return
              }
              ui.notice(`最近 ${String(records.length)} 轮做梦（新的在前）：\n${records.map(describeRecord).join('\n')}`)
              return
            }
            ui.notice('用法：/dream now 立刻做一轮；/dream list 看最近几轮做了什么')
          },
        ),
      'memory-dream: commands.register',
    )

    // 插件装载即起表；卸载时必须停表——计时器不取消，插件都卸了还会再触发一轮做梦。
    if (config.enabled) scheduler.start()
    ctx.effect(
      () => () => {
        // 卸载之后还在飞的那一轮回来时不再写账本、不再往对话流里发话（见 startDream 的
        // `.then`）：否则插件的行都摘了，对话里还会冒出一条做梦结果。
        disposed = true
        scheduler.stop()
        try {
          activeAgent?.cancel()
        } catch {
          // 已经收工
        }
      },
      'memory-dream: stop scheduler',
    )
  },
}
