/**
 * 做梦节拍器：空闲计时 + 每日预算 + 四道闸门。
 *
 * 纯逻辑：不读磁盘、不起内核、不认识模型。时间、定时器、预算读写、真跑一轮的动作
 * 全部由构造参数注入——所以包级测试能拿假时钟把「跨天重置」「当日上限」「连续失败
 * 熔断」一条条推过去，不用真等六小时。
 *
 * 闸门顺序照设计文档 §2.2（先便宜后贵）：
 *   1. `busy`（有会话在跑）→ 跳过；
 *   2. 距上次真跑完不到 `everyMs` → 跳过；
 *   3. 跨天 → 重置当天的轮数与失败数；
 *   4. 当天已跑满 `maxPerDay` 轮 → 跳过；
 *   5. 当天连续失败满 {@link DREAM_FUSE_FAILURES} 轮 → 当天不再跑。
 *
 * 三条行为约定：
 *   - 到点过闸被拒就**不重排**，等下一次用户活动（`touch()`）重新起表——否则被拒之后
 *     自己再排一轮，就变成每 `idleMs` 空转一次；
 *   - 定时器必须 `unref()`：做梦是后台功能，不该因为它存在就拖住进程退出；
 *   - 一轮被用户打断（`aborted`）不算轮次也不算失败，但**要推进「上次跑完」的时刻**：
 *     否则用户每次活动都能让被打断的轮重来，6 小时间隔与当日上限对这类轮次全部失效；
 *   - 请求预算到数 / 墙钟超时由 runner 归成 `failed`（不是 `aborted`），照常累加连续失败，
 *     连续失败到 {@link DREAM_FUSE_FAILURES} 就当天熔断——防止反复超时白烧预算。
 *
 * @module dsc/plugins/memory-dream/scheduler
 */
import type { DreamRecord } from '@pneuma/runtime/contract.js'

/** 当天连续失败几轮就熔断（设计文档 §2.2 第 5 条：失败两次当天不再跑）。 */
export const DREAM_FUSE_FAILURES = 2

/**
 * 做梦预算（`.dreams.json` 的 `budget` 那一段）。
 *
 * 全局一份、不按工作区拆：多个工作区各算一份的话，整天开着几个仓库就等于把每日轮数
 * 放大成 N 倍。每轮的 `cwd` 记在 {@link DreamRecord} 里，归属照样看得见。
 */
export interface DreamBudget {
  /**
   * 上次有轮次收尾的时刻（任何结局都推进：做完 / 跳过 / 失败 / 被打断；0 = 从没跑过）。
   *
   * 管的是 6 小时间隔这道闸：间隔按「距上次真跑过」算，不按「距上次成功」算——否则
   * 被打断或失败的轮次等于没发生，用户一活动就能无限重跑。
   */
  lastAt: number
  /** 上次记账那一天的本地日期（`YYYY-MM-DD`）；变了就是跨天。 */
  day: string
  /** 当天真跑完的轮数（跳过、打断、失败都不算）。 */
  count: number
  /** 当天连续失败的轮数（成功一轮清零）。 */
  failures: number
}

/** 一道闸门的判定：过，或者一条给人看的拒绝理由。 */
export type DreamGate = { ok: true } | { ok: false; reason: string }

/** 构造参数：全部依赖注入，包级测试换假时钟与假定时器。 */
export interface DreamSchedulerOptions {
  /** 一轮用户活动之后等多久算空闲（毫秒）。 */
  idleMs(): number
  /** 两次做梦之间至少隔多久（毫秒）。 */
  everyMs(): number
  /** 一天最多跑几轮。 */
  maxPerDay(): number
  /** 现在（毫秒）。 */
  now(): number
  /** 读预算（读不到就给全零，不抛）。 */
  read(): DreamBudget
  /**
   * 写预算。
   *
   * @deprecated 生产装配里 `memory-dream/index.ts` 传入的是空写（注释「`write` 是空写死路径」处）：
   *   真正的「追记录 + 更新预算」由 `commitDream` 在一次跨进程锁内完成（M6），走 `settle()`
   *   就成了锁外读改写。这个注入只为包级测试保留（假 read/write 世界验预算语义），
   *   **不要接真实落盘**。
   */
  write(budget: DreamBudget): void
  /** 到点、过闸之后真跑一轮。实现方自己负责「进程内不并发」。 */
  onFire(): void
  /** 有没有会话正在跑（`dsc/agent-status` 维护的 working 集合非空即忙）。 */
  isBusy(): boolean
  /** 定时器（测试注入假钟）；缺省 `setTimeout` 并 `unref()`。 */
  setTimer?(callback: () => void, ms: number): unknown
  /** 取消定时器（与 {@link DreamSchedulerOptions.setTimer} 成对）。 */
  clearTimer?(handle: unknown): void
}

/** 缺省定时器：`unref()` 让后台计时不拖住进程退出（先例见 `packages/tools-default/index.ts:130`）。 */
function defaultSetTimer(callback: () => void, ms: number): unknown {
  const timer = setTimeout(callback, ms)
  timer.unref?.()
  return timer
}

/** 缺省取消定时器。 */
function defaultClearTimer(handle: unknown): void {
  clearTimeout(handle as ReturnType<typeof setTimeout>)
}

/** 本地时区的 `YYYY-MM-DD`：跨天按用户所在时区的零点算，不按 UTC。 */
export function localDayKey(at: number): string {
  const date = new Date(at)
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${String(date.getFullYear())}-${month}-${day}`
}

/** 把毫秒说成人话（拒绝理由里用）。 */
function describeSpan(ms: number): string {
  if (ms >= 3_600_000) return `${String(Math.round(ms / 3_600_000))} 小时`
  return `${String(Math.max(1, Math.round(ms / 60_000)))} 分钟`
}

/**
 * 一轮收尾后的预算**纯计算**（不做 IO、不认识锁）。
 *
 * 为什么抽成纯函数（M6）：账本要跨进程加锁，而 scheduler 的两个注入（read/write）之间隔着
 * 「锁外」的时间窗——真正落盘要由插件在**一次锁内**完成「追记录 + 按它更新预算」。这里只
 * 负责算，插件 `commitDream` 与 {@link DreamScheduler.settle} 共用同一份口径，不会两处
 * 各算一套。
 *
 * - `done`：轮数 +1、连续失败清零；
 * - `skipped`：没料可做，只把「上次跑完」的时刻往后推，不占当日轮次；
 * - `failed`：连续失败 +1（到 {@link DREAM_FUSE_FAILURES} 当天熔断）；
 * - `aborted`：用户回来打断，只推进 `lastAt`，不计轮次、不算失败；
 * - 跨天：先把当天的轮数与失败数清零再记（账本里存的就是新一天的数）。
 *
 * @param budget - 旧预算。
 * @param outcome - 这一轮的结局。
 * @param at - 收尾时刻（毫秒）。
 */
export function nextBudget(budget: DreamBudget, outcome: DreamRecord['outcome'], at: number): DreamBudget {
  const today = localDayKey(at)
  const sameDay = budget.day === today
  const next: DreamBudget = { ...budget, lastAt: at, day: today }
  if (!sameDay) {
    next.count = 0
    next.failures = 0
  }
  if (outcome === 'done') {
    next.count += 1
    next.failures = 0
  } else if (outcome === 'failed') {
    next.failures += 1
  }
  return next
}

/** 做梦节拍器。 */
export class DreamScheduler {
  private readonly setTimer: (callback: () => void, ms: number) => unknown
  private readonly clearTimer: (handle: unknown) => void
  /** 表起了没有（`start()` 之后、`stop()` 之前）。 */
  private started = false
  /** 当前挂着的空闲计时器；null = 没挂。 */
  private timer: unknown = null

  constructor(private readonly opts: DreamSchedulerOptions) {
    this.setTimer = opts.setTimer ?? defaultSetTimer
    this.clearTimer = opts.clearTimer ?? defaultClearTimer
  }

  /**
   * 起表（插件装载时一次）。
   *
   * 插件一装上就开始算空闲：用户开着宿主但一直没说话，同样属于「空闲」，该做的事
   * 不必等他先聊一句。真正的节拍由 `touch()` 在每次用户活动后重置。
   */
  start(): void {
    this.started = true
    this.arm()
  }

  /** 停表（插件卸载时一次）：计时器不取消的话，插件卸了还会再触发一轮做梦。 */
  stop(): void {
    this.started = false
    this.disarm()
  }

  /** 任何用户活动（回合结束、用户开口）：清表重来。 */
  touch(): void {
    if (!this.started) return
    this.arm()
  }

  /**
   * 到点后的四道闸门（顺序见模块头注释）。
   * @param busy - 有没有会话在跑。
   */
  canRun(busy: boolean): DreamGate {
    if (busy) return { ok: false, reason: '有会话正在跑，先让人把话说完' }
    const at = this.opts.now()
    const budget = this.readBudget(at)
    const everyMs = this.opts.everyMs()
    if (budget.lastAt > 0 && at - budget.lastAt < everyMs) {
      return { ok: false, reason: `距上次做梦不到 ${describeSpan(everyMs)}` }
    }
    if (budget.count >= this.opts.maxPerDay()) {
      return { ok: false, reason: `今天已经做过 ${String(budget.count)} 轮（上限 ${String(this.opts.maxPerDay())}）` }
    }
    if (budget.failures >= DREAM_FUSE_FAILURES) {
      return { ok: false, reason: `今天已经连续失败 ${String(budget.failures)} 轮，熔断到明天` }
    }
    return { ok: true }
  }

  /**
   * `/dream now` 用的闸门：绕过节拍（间隔与当日上限），仍受 `busy` 与失败熔断约束。
   *
   * 为什么留这两条：忙的时候做梦想抢前台的模型与磁盘；连续失败往往是端点没配好，
   * 手动点多少次都一样，先别烧。
   */
  canRunNow(busy: boolean): DreamGate {
    if (busy) return { ok: false, reason: '有会话正在跑，先让人把话说完' }
    const budget = this.readBudget(this.opts.now())
    if (budget.failures >= DREAM_FUSE_FAILURES) {
      return { ok: false, reason: `今天已经连续失败 ${String(budget.failures)} 轮，熔断到明天（手工也不强跑）` }
    }
    return { ok: true }
  }

  /**
   * 一轮收尾后记账：更新预算，下一次节拍按新数判（语义见 {@link nextBudget}）。
   *
   * @deprecated 生产路径走 `memory-dream/index.ts` 的 `commitDream`（一次跨进程锁内连记录
   *   与预算一起写，M6）。本方法调用注入的 `read` / `write`，而生产装配里的 `write` 是空写，
   *   所以生产里调它等于不落盘。**本方法仅供包级测试**（用假 read/write 世界验预算语义），
   *   不要在新代码里接它。
   */
  settle(outcome: DreamRecord['outcome'], at: number = this.opts.now()): void {
    this.opts.write(nextBudget(this.opts.read(), outcome, at))
  }
  /** 起一个空闲计时器（已有的先取消）。 */
  private arm(): void {
    this.disarm()
    this.timer = this.setTimer(() => {
      this.timer = null
      this.fire()
    }, Math.max(0, this.opts.idleMs()))
  }

  /** 取消挂着的空闲计时器。 */
  private disarm(): void {
    if (this.timer === null) return
    this.clearTimer(this.timer)
    this.timer = null
  }

  /** 到点：过闸才跑；被拒就结束，不重排（等下一次 `touch()`）。 */
  private fire(): void {
    if (!this.started) return
    if (!this.canRun(this.opts.isBusy()).ok) return
    try {
      this.opts.onFire()
    } catch {
      // 真跑一轮的动作自己负责报错；这里吞掉，别让一次异常把表弄死。
    }
  }

  /** 读预算并做跨天重置（只改读出来的副本，落盘交给 `settle()`）。 */
  private readBudget(at: number): DreamBudget {
    const budget = { ...this.opts.read() }
    const today = localDayKey(at)
    if (budget.day !== today) {
      budget.day = today
      budget.count = 0
      budget.failures = 0
    }
    return budget
  }
}
