/**
 * 一轮做梦的 runner：建一条临时会话 → 组装循环依赖 → 驱动模型 → 收尾。
 *
 * 为什么不复用主会话：`requestOnce` 每次把 `[system, ...session.messages]` 整份发给
 * 模型，没有 `beforeRequest` 就没有压缩；复用一条会话跨轮追加，上下文会一路涨到爆窗。
 * 所以**每轮新建一条 dream 会话**，跑完 `close()`，文件留在 `~/.dsc/memory/dreams/`。
 *
 * 会话文件为什么不在会话根目录：放在 `~/.dsc/memory/` 下面，天然不进会话列表、
 * 也不进 `session_search` 的索引（索引只扫 `sessions/` 与几个归档目录）。
 *
 * 收尾的硬要求（写在这里，改的人别漏）：不管成功、跳过、被打断还是出错，都要
 * `session.close()` + `memory.endDream()`。`endDream` 漏了，状态会一直停在「上一轮正在
 * 做梦」；用户会话不会因此被误当成做梦写入（`isDreaming` 按会话 id 精确匹配），但 M2 的
 * 候选键集跟着驻留，而且下一轮 `beginDream` 之前没人确认上一轮真的收工了。
 *
 * 一轮什么时候算结束：`turn/end` 只记原因，不在这里结算——它发出时循环的 `finally`
 * （git 聚合等）还没跑完，那时就关会话有竞态。正常收工等 `onIdle`（循环彻底闲下来才调）；
 * 墙钟到点与宽限超时是兜底，防「工具/流不吃 abort」时一轮永远挂着。
 *
 * 成本护栏的两条口径（F3 审计修复，改之前先看这一节）：
 *   - 请求数到 `maxTurns` 的那一次**不许在 `usage` 里取消**：`usage` 发在回复落库之后、
 *     循环判 `aborted` 之前，当场取消会把「第 maxTurns 次请求就是正常最终答复」的一轮
 *     记成被打断。到数只挂 `overBudget`，下一次 `tool/call` 才取消（有下一步才继续烧钱）；
 *     若没有 `tool/call`，这一轮按正常 `completed` 收尾。
 *   - 取消要分来源：用户回来打断（外部 `agent.cancel()`）→ 账本 `aborted`；预算到数 /
 *     墙钟超时是我们自己踩的刹车 → 账本 `failed` 并写清截断原因。后一类进连续失败熔断，
 *     才不会「每次超时都不记账、白天无限重跑」。口径由 {@link settleOutcome} 一处决定。
 *
 * @module dsc/plugins/memory-dream/runner
 */
import { mkdirSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { DreamBrief, DreamRecord, DreamVerdictTally } from '@pneuma/runtime/contract.js'
import type { CoreEvent } from '@pneuma/runtime/core/events.js'
import type { ToolEntry } from '@pneuma/runtime/core/tools.js'
import type { ToolGuardChain, ToolGuardVerdict } from '@pneuma/runtime/core/tool-guards.js'
import { appendUsageRecord } from '@pneuma/runtime/core/usage-log.js'
import { dscPath } from '@pneuma/runtime/core/path-policy.js'
import { errText } from '@pneuma/runtime/core/err-text.js'
import { Session } from '@pneuma/runtime/core/session.js'
import type { LlmService, MemoryService, ToolService } from '@pneuma/runtime/services/types.js'
import { MiniAgent } from '@pneuma/session-core/loop.js'
import { dreamPrompt, dreamSystemPrompt } from './prompt.js'

/** dream 会话文件留最近多少条：更老的删掉，不做无上限的历史。 */
export const DREAM_SESSION_FILES_KEEP = 30

/** 会话文件旁的锁锚点后缀（`src/core/os-lock.ts` 的 `LOCK_SUFFIX`，这里不 import 它）。 */
const LOCK_SUFFIX = '.lock'

/**
 * 做梦轮允许模型用的**基础**工具名。
 *
 * M5 起 `wiki` 在知识库开着（`brief.wiki?.enabled === true`）时才临时加进这一轮的白名单：
 * 工具集合与守卫必须同一份（{@link dreamGuardsOf}），否则模型能看见却不能用、或能用却
 * 被守卫拒。这一份常量保持四件不变——既有探针/测试引用它时行为不变。
 */
const DREAM_TOOL_ALLOW = new Set(['memory', 'session_search', 'read', 'grep'])

/**
 * 做梦轮**直接放行**、不过宿主守卫链的工具：它们只写插件内部数据（记忆三格、知识库页），
 * 目标是 `~/.dsc/memory/` 下的文件，不在宿主工作区里。
 *
 * 为什么不能过宿主链：沙箱按 `risk: 'write'` 判写目标，`~/.dsc` 天然在「可写根」之外，
 * 会把做梦轮正常写记忆判成越界写拒掉；退一步让它 defer 给审批，做梦轮没有用户界面，
 * 卡片必然超时——这正是任务书要求「绝不弹审批卡」的那条底线。改写边界不靠沙箱，靠
 * 记忆包自己的做梦边界（`dreamBoundaryOf`）与每轮额度硬拒。
 */
const DREAM_INTERNAL_WRITE_TOOLS: ReadonlySet<string> = new Set(['memory', 'wiki'])

/**
 * 允许名但风险档不对时的拒绝理由（P2-6）：白名单只该装只读工具与显式内部写工具，
 * 将来若有人往白名单里加了执行 / 联网类工具，走到这里必须被拒，不能默认放行。
 */
const DREAM_RISK_DENY_REASON = '这一轮只用只读工具与记忆写入'

/**
 * 宿主守卫链 + 冻结的宿主会话身份（M6）。
 *
 * `chain` 是宿主那条共享链（`ctx.guards`，沙箱 8 / 模式 10 / 钩子 20/25 / 审批 30 都在
 * 上面）。`sessionId` / `sessionPath` 是**触发这一轮的宿主会话**：dream 会话是临时新开的，
 * 不在宿主名册里，沙箱会按「归属会话已经结束」直接 deny（`sandbox/index.ts:298-308` →
 * `core/guard-session.ts:57-76`），所以 gate 前把入参身份改写成它。
 */
export interface DreamHostGuard {
  chain: ToolGuardChain
  sessionId: string
  sessionPath: string
}

/**
 * 做梦守卫：先按白名单拒未知工具；只读工具再过宿主守卫链（沙箱 / 模式 / 钩子照常生效），
 * **显式内部写工具（memory / wiki）且 risk === 'write'** 才直接放行；白名单里其它风险档
 * （exec / 未标）一律 deny；`observe` 全走宿主链（遮红生效）。
 *
 * P2-6 为什么不再用 `risk !== 'read' 就放行`：那条判据把「白名单里出现写/执行类工具」
 * 默认当成内部写直通。将来往 `DREAM_TOOL_ALLOW` 加一个 `risk: 'exec'` 的工具，就会在
 * 做梦轮里绕过沙箱 / 模式 / 钩子整条宿主链——而白名单本身只是「模型看得见什么」，不是
 * 权限证明。现在只有 {@link DREAM_INTERNAL_WRITE_TOOLS} 这张显名单能直通，且要求风险档
 * 正好是 write；其它允许名但风险不对的一律拒并说明「这一轮只用只读工具与记忆写入」。
 *
 * 为什么在守卫里再拦一道、而 `tools()` 已经过滤过：模型可以凭空喊一个没给它的工具名
 * （照历史习惯），不拦就会真的去执行。
 *
 * 为什么做成工厂：M5 的白名单每轮现算（知识库开着才多一个 `wiki`），守卫必须与
 * `tools()` 用同一份集合，拒绝理由里的名单也跟着这一轮实际可用工具走。
 *
 * `host` 缺省时退回 M1 的纯白名单行为（包级测试与独立调用不要求宿主在场）。
 */
export function dreamGuardsOf(allow: ReadonlySet<string>, host?: DreamHostGuard): ToolGuardChain {
  const deniedOf = (toolName: string): Extract<ToolGuardVerdict, { action: 'deny' }> | null =>
    allow.has(toolName) ? null : { action: 'deny', reason: `做梦轮只用 ${[...allow].join('、')}，不用 ${toolName}` }
  if (host === undefined) {
    return {
      async gate({ toolName }) {
        return deniedOf(toolName) ?? { action: 'pass' }
      },
      observe(_toolName, text) {
        return text
      },
    }
  }
  return {
    async gate(input) {
      const denied = deniedOf(input.toolName)
      if (denied !== null) return denied
      // 显式内部写工具（memory / wiki）：只有风险档真是 write 才直通。过宿主链会被沙箱
      // 当越界写拒，或挂一张等不到的审批卡（见 DREAM_INTERNAL_WRITE_TOOLS 的注释）。
      if (DREAM_INTERNAL_WRITE_TOOLS.has(input.toolName)) {
        return input.risk === 'write' ? { action: 'pass' } : { action: 'deny', reason: DREAM_RISK_DENY_REASON }
      }
      // 只读工具照常问宿主链：会话身份改成冻结的宿主会话，守卫按它的沙箱 / 模式档位判。
      if (input.risk === 'read') {
        return host.chain.gate({ ...input, sessionId: host.sessionId, sessionPath: host.sessionPath })
      }
      // P2-6：允许名但风险不是 read（也不是上面直通的内部 write）的工具一律拒——不能让它
      // 以「名字在白名单里」为理由绕过宿主链。
      return { action: 'deny', reason: DREAM_RISK_DENY_REASON }
    },
    observe(toolName, text) {
      // 遮红观察者全在宿主链上：dream 的工具结果也要过一遍，否则密钥形状的字符串会进
      // dream 会话日志（与主会话同一条缝）。
      return host.chain.observe(toolName, text)
    },
  }
}

/** 做梦器要用到的服务面：只取真用到的几个方法（不把整个 Context 塞进来）。 */
export interface DreamRunServices {
  llm: Pick<LlmService, 'routeForSession' | 'stream' | 'providerOf' | 'modelOf'>
  tools: Pick<ToolService, 'list'>
  memory: Pick<MemoryService, 'beginDream' | 'endDream'>
}

/** 跑一轮做梦要的依赖。 */
export interface DreamRunDeps {
  /** 这一轮针对的工作区（dream 会话的 cwd，也是记忆 workspace 那一格的口径）。 */
  cwd: string
  services: DreamRunServices
  /** 单轮最多几次模型请求：到数后还要调工具才取消，按预算截断收尾（最终答复照常 done）。 */
  maxTurns: number
  /** 单轮墙钟上限（毫秒）：到点中断，按墙钟截断记 `failed`。 */
  maxMs: number
  /** 现在（毫秒）；缺省 `Date.now`，探针可换假钟。 */
  now?(): number
  /** 这一轮 agent 建出来 / 收掉时的回调（插件据此在用户开口时打断）。 */
  onAgent?(agent: MiniAgent | null): void
  /** dream 会话文件目录；缺省 `~/.dsc/memory/dreams`。 */
  dreamsDir?(): string
  /**
   * 宿主守卫链与冻结的宿主会话身份；缺省只走白名单（旧行为）。
   * 插件接线见 `index.ts` 的 `startDream`：冻结 `ctx.session.current()`，别在 dream 会话上
   * 注册会话归属解析器（那是全局表，会波及正常会话的判定）。
   */
  hostGuard?: DreamHostGuard
}

/** 一个能从外面 resolve 的 Promise（这一轮到底算收了没有，见模块头的三条结算路径）。 */
function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((settle) => {
    resolve = settle
  })
  return { promise, resolve }
}

/** 模型请求失败时写进账本的错误文案（明细在 dream 会话日志里，这里只留一句人话）。 */
const MODEL_ERROR_TEXT = '模型请求失败（端点或请求出错，明细在 dream 会话日志里）'

/** 这一轮为什么被取消：`user` 用户回来打断；`budget` 请求预算到数；`wall` 墙钟超时；null 没取消。 */
export type DreamCancelReason = 'user' | 'budget' | 'wall' | null

/**
 * 请求预算到数后「下一步该不该取消」的纯判定（语义见模块头「成本护栏」）。
 *
 * `usage` 到数只回 `arm`（挂标记，不取消）；之后来 `tool/call` 才回 `cancel`。
 * 最终答复没有 `tool/call`，于是这一轮不取消、`turn/end` 按 `completed` 收尾——
 * 正好第 `maxTurns` 次请求做完的活不会被误记成「被打断」。
 */
export function budgetStep(input: {
  event: 'usage' | 'tool/call'
  requests: number
  maxTurns: number
  overBudget: boolean
}): 'none' | 'arm' | 'cancel' {
  if (input.event === 'usage') return input.requests >= input.maxTurns ? 'arm' : 'none'
  return input.overBudget ? 'cancel' : 'none'
}

/**
 * 收尾口径（唯一一处把「为什么结束」折成账本 `outcome` 的地方）。
 *
 * - `completed` → `done`；`error` → `failed`（模型请求失败）；
 * - `aborted`（含没收到 `turn/end` 的兜底）要看取消来源：用户打断照旧 `aborted`；
 *   预算/墙钟是我们自己踩的刹车，记 `failed` 并写清原因，才会进连续失败熔断，
 *   防止端点/模型反复超时时白天无限重跑、白烧日预算。
 */
export function settleOutcome(
  endReason: 'completed' | 'aborted' | 'error' | null,
  cancelReason: DreamCancelReason,
): { outcome: 'done' | 'aborted' | 'failed'; error?: string } {
  if (endReason === 'completed') return { outcome: 'done' }
  if (endReason === 'error') return { outcome: 'failed', error: MODEL_ERROR_TEXT }
  if (cancelReason === 'budget' || cancelReason === 'wall') {
    return { outcome: 'failed', error: '这一轮被预算/墙钟截断，没做完' }
  }
  return { outcome: 'aborted' }
}

/** 缺省的 dream 会话目录。 */
function defaultDreamsDir(): string {
  return dscPath('memory', 'dreams')
}

/**
 * 工作目录折成能当文件名的一段：`D:\dsc` → `d-dsc`。
 *
 * 与 memory 包的 `workspaceKey` 同一个思路但不 import 它（功能包之间不许互相依赖）；
 * 这里只用来给会话文件起名，不需要与记忆目录的键完全一致。
 */
function workspaceSlug(cwd: string): string {
  const flat = cwd
    .replace(/[\\/:_\s]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase()
  return flat === '' ? 'root' : flat.slice(0, 48)
}

/**
 * 只留最近 keep 条 dream 会话文件，顺带清掉它们的锁锚点与孤儿锁；删不掉的不影响这一轮。
 *
 * 为什么必须连着 `.lock` 一起删：会话文件旁的锁锚点由 `core/os-lock.ts` 刻意不 unlink
 *（POSIX flock 语义要求文件一直在），只截 `.jsonl` 的话每做一轮梦就永久多一个 lock
 * 文件——日志停在 30 条，锁却一直涨。
 */
function trimDreamFiles(dir: string, keep: number): void {
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return
  }
  const rows = names
    .filter((name) => name.endsWith('.jsonl'))
    .map((name) => {
      try {
        return { name, at: statSync(join(dir, name)).mtimeMs }
      } catch {
        return { name, at: 0 }
      }
    })
    .sort((a, b) => b.at - a.at)
  const kept = new Set(rows.slice(0, keep).map((row) => row.name))
  for (const row of rows.slice(keep)) {
    for (const name of [row.name, `${row.name}${LOCK_SUFFIX}`]) {
      try {
        rmSync(join(dir, name), { force: true })
      } catch {
        // 删不掉就留着：多一份旧日志不碍事
      }
    }
  }
  // 孤儿锁：对应 `.jsonl` 已经不在了（老版本只删 jsonl 留下的那些），一并清掉。
  for (const name of names) {
    if (!name.endsWith(LOCK_SUFFIX)) continue
    if (kept.has(name.slice(0, -LOCK_SUFFIX.length))) continue
    try {
      rmSync(join(dir, name), { force: true })
    } catch {
      // 同上
    }
  }
}

/**
 * 跑一轮做梦，返回这一轮的账（调用方负责把账写进 `.dreams.json`）。
 *
 * 永不抛错：开工就失败（建目录、拿写租约）也折成 `outcome: 'failed'` 的账交回去。
 * 这样调用方的预算记账（`scheduler.settle`）只有一条路径。
 */
export async function runDream(deps: DreamRunDeps): Promise<DreamRecord> {
  const now = deps.now ?? Date.now
  const startedAt = now()
  const id = `${workspaceSlug(deps.cwd)}-${String(startedAt)}`
  const dir = (deps.dreamsDir ?? defaultDreamsDir)()
  const file = join(dir, `${id}.jsonl`)
  const record: DreamRecord = {
    id,
    sessionId: id,
    cwd: deps.cwd,
    startedAt,
    outcome: 'done',
    ops: {},
    requests: 0,
  }
  let session: Session | null = null
  let agent: MiniAgent | null = null
  /** 原始 `cancel`（未包来源标记）；MiniAgent 建出来之前是 null，调它是空操作。 */
  let cancelAgent: (() => void) | null = null
  let wallTimer: ReturnType<typeof setTimeout> | null = null
  let graceTimer: ReturnType<typeof setTimeout> | null = null
  /** 「做梦进行中」标记置上了没有：只有置上了才需要清。 */
  let dreaming = false
  /**
   * 这一轮被接受的核对判定计数（M3）：`endDream` 返回来，收尾时写进 `record.verdicts`。
   * 三项全 0 时不写这个字段（没有核对的轮不该在账本里多一行「核对 0」）。
   */
  let tally: DreamVerdictTally = { confirmed: 0, corrected: 0, dropped: 0 }

  try {
    // dream 会话文件不在会话根目录：目录得自己建。Session.create 内部马上要拿写租约
    //（锁文件就在会话文件旁边），所以这一步必须在 create 之前（照 subagent/index.ts:1440）。
    mkdirSync(dir, { recursive: true })
    const dreamSession = Session.create(deps.cwd, file, { id })
    session = dreamSession
    const brief: DreamBrief = deps.services.memory.beginDream({ sessionId: id, cwd: deps.cwd })
    dreaming = true
    // 一条记忆都没有、待沉淀队列也空时没有可维护的对象，直接跳过（不烧模型请求）。
    // M2 起队列里的事实也是这一轮的活：只有条目快照空、队列也空才真跳过。
    if (brief.cells.length === 0 && (brief.pending?.length ?? 0) === 0) {
      record.outcome = 'skipped'
      return record
    }

    const finished = deferred<'completed' | 'aborted' | 'error'>()
    /**
     * `turn/end` 报上来的收尾原因：这里只记不结算。
     *
     * 为什么不拿它当结算点：`turn/end` 发出时循环的 `finally`（收件箱出账、git 聚合）还没
     * 跑完，那一刻 `session.close()` 会和还在跑的收尾动作抢状态。真正的结算点是 `onIdle`。
     */
    let endReason: 'completed' | 'aborted' | 'error' | null = null
    /**
     * 这一轮的白名单与工具投影：知识库开着才多一个 `wiki`（M5）。
     *
     * 两个地方必须用同一份 `allow`：`tools()` 决定模型看得见什么，`guards` 决定它真喊
     * 出来时放不放行。分开算的话，要么模型看见却不能用（烧一轮），要么能用却没列出来。
     */
    const allow: ReadonlySet<string> = brief.wiki?.enabled === true ? new Set([...DREAM_TOOL_ALLOW, 'wiki']) : DREAM_TOOL_ALLOW
    const tools = (): ToolEntry[] => deps.services.tools.list().filter((tool) => allow.has(tool.name))
    /** 这一轮被谁取消（见 {@link DreamCancelReason}）：先到先得，后到的取消不覆盖。 */
    let cancelReason: DreamCancelReason = null
    /** 请求数到 `maxTurns` 之后挂上；下一次 `tool/call` 才真取消（见模块头「成本护栏」）。 */
    let overBudget = false
    /**
     * 自己踩刹车（预算到数 / 墙钟超时）：先记来源，再调原始 cancel。
     *
     * 不走 `agent.cancel()`——那一个被包成「外部调用 = 用户打断」，自己取消会被记成 user，
     * 于是预算/墙钟截断就漏掉了「记 failed、进连续失败熔断」这条口径。
     */
    const cancelFor = (reason: 'budget' | 'wall'): void => {
      if (cancelReason === null) cancelReason = reason
      try {
        cancelAgent?.()
      } catch {
        // 已收摊的 agent 再 cancel 是空操作，别让它顶掉收尾
      }
    }

    agent = new MiniAgent(
      {
        route: () => deps.services.llm.routeForSession(dreamSession),
        // 系统提示每轮现拼（一次请求内不变）：身份 + 四步做法 + 条目快照。
        systemPrompt: () => ({ text: dreamSystemPrompt(brief), sections: [] }),
        // 只看白名单：`tools.list()` 是全量注册表，这里手动投影（不走 visible()）。
        tools,
        guards: dreamGuardsOf(allow, deps.hostGuard),
        emit: (event: CoreEvent) => {
          if (event.type === 'usage') {
            record.requests += 1
            record.inputTokens = (record.inputTokens ?? 0) + event.inputTokens
            record.outputTokens = (record.outputTokens ?? 0) + event.outputTokens
            // 做梦花的 token 也进 `~/.dsc/usage/`：成本要可见（`sid` 是 dream 会话 id，
            // 与主会话分开，按 sid 过滤就能单看做梦的账）。
            appendUsageRecord({
              k: 'dream',
              provider: deps.services.llm.providerOf(dreamSession),
              model: deps.services.llm.modelOf(dreamSession),
              i: event.inputTokens,
              o: event.outputTokens,
              ...(event.cacheHitTokens === undefined ? {} : { ch: event.cacheHitTokens }),
              ...(event.cacheMissTokens === undefined ? {} : { cm: event.cacheMissTokens }),
              sid: id,
              ...(event.llmMs === undefined ? {} : { lm: event.llmMs }),
              ...(event.ttftMs === undefined ? {} : { ft: event.ttftMs }),
              ...(event.decodeMs === undefined ? {} : { d: event.decodeMs }),
            })
            // 到数先挂标记，别当场取消：这一次响应可能就是最终答复（审计 P0-C1）。
            if (budgetStep({ event: 'usage', requests: record.requests, maxTurns: deps.maxTurns, overBudget }) === 'arm') {
              overBudget = true
            }
            return
          }
          if (event.type === 'tool/call') {
            record.ops[event.name] = (record.ops[event.name] ?? 0) + 1
            // 预算已到数且还要调工具：说明还有下一步要烧钱，这时才真取消。
            if (budgetStep({ event: 'tool/call', requests: record.requests, maxTurns: deps.maxTurns, overBudget }) === 'cancel') {
              cancelFor('budget')
            }
            return
          }
          // 其余事件（message / delta / tool/result …）做梦不需要：不转发、不落界面。
          if (event.type === 'turn/end') endReason = event.reason
        },
        // 循环彻底闲下来才调（runTurn 的 finally 跑完之后，见 loop.ts 的 enqueueTurn）：
        // 正常收工以此结算，会话这时才关，不会和 git 聚合抢。
        // 缺省按 `aborted`：没收到 `turn/end` 就说明这一轮没收干净，不冒充成功。
        onIdle: () => {
          finished.resolve(endReason ?? 'aborted')
        },
        // 与主 agent 同一条缝：端点声明什么协议由 llm 服务派发。
        stream: (api, request, handlers) => deps.services.llm.stream(api, request, handlers),
      },
      dreamSession,
    )
    try {
      deps.onAgent?.(agent)
    } catch {
      // 插件侧的登记失败不该让这一轮起不来
    }
    // 外部打断的唯一入口是 `agent.cancel()`（`index.ts` 的用户回来 / 插件卸载）。包一层记
    // 来源：从这里进来的一律按用户打断；runner 自己的预算/墙钟取消走 cancelFor()，不经过这里。
    cancelAgent = agent.cancel.bind(agent)
    agent.cancel = (): void => {
      if (cancelReason === null) cancelReason = 'user'
      cancelAgent?.()
    }
    // 单轮墙钟上限：模型卡死时不能让「有 dream 在跑」的布尔锁一直挂着。
    // 到点先 cancel，再结算——工具/流不吃 abort 时 turn/end 与 onIdle 都可能永远不来。
    // 口径按已经收到的 `turn/end` 算：可能只是 git 聚合拖过了墙钟，那一轮其实已经
    // `completed`，不能误记成被打断。代价：结算后 runner 会先 `session.close()`，而循环
    // 可能还在跑收尾；`Session` 会重开写流（append 模式），最多少一张「文件已更改」聚合卡。
    // 这是「绝不挂着」的取舍：宁可丢一张卡，也不能让布尔锁与写租约占死。
    const wall = setTimeout(() => {
      cancelFor('wall')
      finished.resolve(endReason ?? 'aborted')
    }, Math.max(1000, deps.maxMs))
    wall.unref?.()
    wallTimer = wall
    // 宽限兜底：cancel 之后正常几秒内就会收尾；15 秒还没消息说明有东西挂住了，不再等。
    const grace = setTimeout(() => {
      finished.resolve(endReason ?? 'aborted')
    }, Math.max(1000, deps.maxMs) + 15_000)
    grace.unref?.()
    graceTimer = grace
    agent.followup(dreamPrompt(), undefined, 'notice')
    const reason = await finished.promise
    const settled = settleOutcome(reason, cancelReason)
    record.outcome = settled.outcome
    if (settled.error !== undefined) record.error = settled.error
  } catch (error) {
    record.outcome = 'failed'
    record.error = errText(error)
  } finally {
    // 顺序：先停 agent、再清标记、再关会话、最后清旧文件——任何一步抛错都不能挡住
    // 后面的步骤（尤其是 endDream：标记不清，M2 的候选键集会跟着驻留到下一轮）。
    try {
      cancelAgent?.()
    } catch {
      // 已经收摊
    }
    if (wallTimer !== null) clearTimeout(wallTimer)
    if (graceTimer !== null) clearTimeout(graceTimer)
    try {
      deps.onAgent?.(null)
    } catch {
      // 插件侧登记失败不影响收尾
    }
    if (dreaming) {
      try {
        // 旧版假服务（集成探针里的 JS 假实现）可能还返回 undefined：`??` 兜底成全 0。
        // 一个过时的假实现不该把一整轮已经做完的梦变成失败（测试代理之后会补真返回值）。
        tally = (deps.services.memory.endDream() as DreamVerdictTally | undefined) ?? { confirmed: 0, corrected: 0, dropped: 0 }
      } catch {
        // 清标记失败也只能算了：下一轮 beginDream 会重新置
      }
    }
    try {
      session?.close()
    } catch {
      // 关会话失败（文件已被删）不影响这一轮的账
    }
    record.endedAt = now()
    if (session?.persisted === true) record.file = file
    // M3：这一轮真的核对过才写计数，三项全 0 时账本里不留字段。
    if (tally.confirmed + tally.corrected + tally.dropped > 0) record.verdicts = tally
    trimDreamFiles(dir, DREAM_SESSION_FILES_KEEP)
  }
  return record
}
