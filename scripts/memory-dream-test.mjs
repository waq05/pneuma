/**
 * 记忆做梦器（memory-dream）的集成探针（M1，2026-11-23）。
 *
 * **为什么要有它**：`src/packages/memory-dream/tests/dream.test.mjs` 只钉纯逻辑
 * （节拍器闸门、提示词文本），起不了真会话、发不了真请求、写不了 `~/.dsc`。而这个功能的
 * 主要产出恰好都在那些「真」的部分：一轮做梦会建会话、落账本、记用量、按用户活动被
 * 打断。只靠包级测试的话，「插件的接线断了」（事件没订阅、白名单接错、预算没记账）不会红。
 *
 * 与包级测试的分工：这里**不重测** `DreamScheduler` 的闸门分支与提示词字符串，只钉
 * 「拨动真插件之后，磁盘与模型侧到底发生了什么」。设计依据是
 * `docs/memory-design-detail.md` §2（时序、闸门、白名单）、§5.4（`.dreams.json` 形状）、
 * §8（要断言的 10 条），以及 M1 复审后三个修复提交（`bbc764be` / `ccb0d60d` / `36a81978`）
 * 的回归面。
 *
 * 断言清单（1～10 对应设计文档 §8，11～15 是修复回归与边界补充，16～20 钉 M2 的
 * 主回合降频与待沉淀队列语义）：
 *   1. `dsc/turn-end` 之后推进假时钟到 `idleMs`，真跑一轮；`.dreams.json` 的 `count` 变 1；
 *   2. dream 会话文件落在 `$DSC_HOME/memory/dreams/`，首行 `meta.cwd` 等于工作区路径；
 *   3. 模型侧收到的系统提示含做梦指令（四步做法）与候选条目原文；
 *   4. 发给模型的工具名集合恰好等于白名单（`runner.ts:216` 的常量：memory /
 *      session_search / read / grep，共 4 个；M1 还没有 wiki）；
 *   5. 白名单外的工具调用被拒、理由写进工具结果（部分断言：正常接线下令牌表已经先过滤，
 *      实测走「未知工具」分支；另用 `gateAs` 桥接把真名递到守卫，钉住 `deny` 理由）；
 *   6. 有 `usage` 时 `$DSC_HOME/usage/usage.jsonl` 多一行，且 `sid` 是 dream 会话 id；
 *   7. `dsc/turn-start` 到达后 dream agent 被取消，账本记 `aborted`、不占当日轮次；
 *   8. `$DSC_HOME/memory/dreams/` 超过 30 个文件时最旧的被删，正在写的这条还在；
 *   9. `dsc/agent-status` 报 working 时到点不触发；
 *  10. 当天 `count` 到 `dreamMaxPerDay` 后不再触发；
 *  11. 做梦写入不弹审批卡（`memory/index.ts:635` 按 `isDreaming` 放行）；做梦会话自己的
 *      `dsc/agent-status{state:'awaiting-approval'}` 不进忙集合（`memory-dream/index.ts:274-278`），
 *      下一轮还能起；反向对照用 `feedback` 直写（M2 起普通 `fact` 会被策略闸入队），
 *      证明审批计数器真的接上了；
 *  12. 失败路径也一定调 `endDream`（`runner.ts:265-291` 的三条结算路径），且进程内
 *      `running` 锁已释放、下一轮 `/dream now` 不被拒；
 *  13. 日志截断时 `.lock` 锚点随 `.jsonl` 一起回收，老版本留下的孤儿锁被清（`runner.ts:126-163`）；
 *  14. 做梦会话连续写失败不污染普通会话的连续失败计数（`memory/index.ts:381`、`:653`、`:744-748`）；
 *      这条与降频策略无关，显式关掉 `feedbackOnly` 以免写入被排队；
 *  15. 做梦边界（`memory/index.ts:459-504` 的 `dreamBoundaryOf`）：M2 起做梦轮禁「队列外」
 *      `add`（队列内的 `add` 见第 19 条），`replace`/`remove` 只准动开工快照
 *      （`beginDream` 时的 `cells[].text`）里唯一命中的条目；快照外条目拒改、快照内条目
 *      可改、被拒的 `add` 没有进队列，且边界判断在审批之前；
 *  16. 主回合 `add` 一条 `fact` 进待沉淀队列：回话含「待沉淀队列」、正文进 `.pending.json`、
 *      记忆条目数不变（没落盘）；连撞 3 条之后第 4 条照样入队，且回话不出现失败熔断话术
 *      （策略入队不碰 `failedWrites`，`memory/index.ts:602-629`）；
 *  17. 三条直写通道还在：`feedback`、`remove`、用户明确说「记住」的 `explicit` 轮次都直接
 *      落盘、队列不增（`memory/index.ts:610-629`；`explicit` 靠假 ctx 的
 *      `agent.sessionById` 交回会话消息）；
 *  18. 队列三条硬约束经真插件暴露：上限 200 且淘汰最老的、同正文去重留最新、超过 30 天剔除
 *      （`memory-pending.ts:89-103` 的 `normalizePending`）；
 *  19. 做梦端到端消化队列：`beginDream` 把队列发给模型，`add` 命中后真落盘并从队列删掉，
 *      没命中的留着；系统提示含【待沉淀队列】段与两条正文，不含内部 id
 *      （`memory-dream/prompt.ts:55-60`、`memory/index.ts:665-667`）；
 *  20. 自动复盘默认关（`memory.ts:110-111` 的 `reviewEnabled: false`）：配置读出 false，
 *      用户发言满 `reviewEveryTurns` 轮也不起复盘；显式开 true 后节拍器能触发
 *      （`memory/index.ts:1272-1281`）。
 *
 * 三条实现上的硬要求：
 *   - **临时 DSC_HOME**：`core/path-policy.ts:20` 在模块加载时读一次 `DSC_HOME`，
 *     所以必须在**任何 lib 产物被 import 之前**设好；全程不碰真实 `~/.dsc`；
 *   - **假时钟 + 假定时器**：插件的节拍器直接调全局 `setTimeout` 与 `Date.now()`，
 *     没有从配置注入定时器的缝。这里在挂载插件前替换 `globalThis.setTimeout` /
 *     `clearTimeout` / `Date.now`，用 `advance(ms)` 手动推进，不真等 10 分钟；
 *     探针自己的等待一律用替换前保存的真定时器；
 *   - **一条断言挂了不拖死后面**：每条断言各自 try/catch，按退出码收口。
 *
 * 前置：`pnpm run build`（本探针 import 的是 `lib/` 下的编译产物）。
 * 单独跑：`node scripts/memory-dream-test.mjs`
 *
 * @module dsc/scripts/memory-dream-test
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { mountPlugin } from './_testkit.mjs'

/* ────────────────────────────────────────────────────────────────────────────
 * 一、临时现场与假时间
 * ──────────────────────────────────────────────────────────────────────────── */

// 临时的家必须比第一个 lib import 更早设好：`DSC_HOME` 在 path-policy 模块加载时被读进常量。
const tmpRoot = mkdtempSync(join(tmpdir(), 'dsc-memory-dream-'))
process.env.DSC_HOME = join(tmpRoot, '.dsc')
const dscHome = process.env.DSC_HOME
/** 这一轮「工作区」：探针自己的临时目录，不指向真实仓库，免得梦里白跑 git。 */
const workspace = join(tmpRoot, 'ws')
mkdirSync(workspace, { recursive: true })

/** 临时 DSC_HOME 下的路径。 */
const homePath = (...parts) => join(dscHome, ...parts)

// 假时钟：从 2026-11-23 上午 10 点起，跨场景手动推进。它只影响「做梦器看到的现在」，
// 探针自己的超时判定一律用替换前保存的 `realNow()`。
const clock = { now: new Date(2026, 10, 23, 10, 0, 0).getTime() }
const fakeTimers = new Map()
let fakeTimerSeq = 0
/** 定时器回调抛出的错（真插件不该抛；抛了说明接线有问题，断言要红）。 */
const timerErrors = []
const realSetTimeout = globalThis.setTimeout
const realClearTimeout = globalThis.clearTimeout
const realNow = Date.now.bind(Date)
const realDelay = (ms) => new Promise((resolve) => realSetTimeout(resolve, ms))

// 全局替换：插件的节拍器与单轮墙钟都会走到这里（`scheduler.ts` 的 defaultSetTimer）。
globalThis.setTimeout = (callback, ms, ...args) => {
  fakeTimerSeq += 1
  fakeTimers.set(fakeTimerSeq, { at: clock.now + Math.max(0, Number(ms) || 0), callback, args })
  // 定时器句柄要带 `unref()`：插件与 runner 都会调它，这正是「后台计时不拖住进程」的写法。
  return { __fakeTimer: true, id: fakeTimerSeq, unref() {}, ref() {} }
}
globalThis.clearTimeout = (handle) => {
  if (handle !== null && typeof handle === 'object' && handle.__fakeTimer === true) fakeTimers.delete(handle.id)
}
Date.now = () => clock.now

/** 空跑几轮微任务：定时器回调里起的异步链（startDream → runDream）要往前走一段。 */
async function drainMicrotasks() {
  for (let round = 0; round < 30; round += 1) await Promise.resolve()
}

/** 把假时钟推进 `ms`，按到点顺序触发所有假定时器（回调里新挂的也一并处理）。 */
async function advance(ms) {
  const target = clock.now + ms
  for (let step = 0; step < 1000; step += 1) {
    let next = null
    for (const [id, timer] of fakeTimers) {
      if (timer.at <= target && (next === null || timer.at < next.timer.at)) next = { id, timer }
    }
    if (next === null) break
    fakeTimers.delete(next.id)
    clock.now = Math.max(clock.now, next.timer.at)
    try {
      next.timer.callback(...next.timer.args)
    } catch (error) {
      timerErrors.push(error)
    }
    await drainMicrotasks()
  }
  clock.now = Math.max(clock.now, target)
  await drainMicrotasks()
}

/** 本机时区的 `YYYY-MM-DD`（与 `scheduler.ts` 的 `localDayKey` 同口径，探针不 import 它）。 */
function localDayKey(ms) {
  const date = new Date(ms)
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${String(date.getFullYear())}-${month}-${day}`
}

/* ────────────────────────────────────────────────────────────────────────────
 * 二、磁盘与 await 小工具
 * ──────────────────────────────────────────────────────────────────────────── */

/** 清掉上一场留在临时家里的记忆与用量（每场一条独立账）。文件被占时重试几次。 */
function resetHome() {
  for (const rel of ['memory', 'usage']) {
    try {
      rmSync(homePath(rel), { recursive: true, force: true, maxRetries: 6, retryDelay: 25 })
    } catch {
      // 删不掉就留着：本场的断言只认自己的账本记录，不依赖目录为空
    }
  }
}

/** 读账本；不存在/坏掉返回 null（探针据此判断「还没记过账」）。 */
function readLedger() {
  try {
    return JSON.parse(readFileSync(homePath('memory', '.dreams.json'), 'utf8'))
  } catch {
    return null
  }
}

/** 直接写一份账本（第 10 条要预置「今天已跑满」的预算）。 */
function writeLedger(ledger) {
  mkdirSync(homePath('memory'), { recursive: true })
  writeFileSync(homePath('memory', '.dreams.json'), `${JSON.stringify(ledger, null, 2)}\n`, 'utf8')
}

/** 把 jsonl 文本拆成记录；坏行折成 `{ type: 'broken' }` 而不是抛出。 */
function parseJsonl(text) {
  return text
    .split(/\r?\n/u)
    .filter((line) => line.trim() !== '')
    .map((line) => {
      try {
        return JSON.parse(line)
      } catch {
        return { type: 'broken', line }
      }
    })
}

/** `$DSC_HOME/memory/dreams/` 下的 dream 会话文件（只看 `.jsonl`，`.lock` 不算）。 */
function listDreamFiles() {
  try {
    return readdirSync(homePath('memory', 'dreams')).filter((name) => name.endsWith('.jsonl')).sort()
  } catch {
    return []
  }
}

/** `$DSC_HOME/memory/dreams/` 下的锁锚点（`<日志名>.lock`；`core/os-lock.ts` 刻意不删它）。 */
function listLockFiles() {
  try {
    return readdirSync(homePath('memory', 'dreams')).filter((name) => name.endsWith('.lock')).sort()
  } catch {
    return []
  }
}

/** 用量日志的行（文件可能还不存在）。 */
function readUsageRows() {
  try {
    return parseJsonl(readFileSync(homePath('usage', 'usage.jsonl'), 'utf8'))
  } catch {
    return []
  }
}

/**
 * `$DSC_HOME/memory/workspaces/` 下唯一的工作区目录。
 *
 * 队列文件落在「按 cwd 折出来的键」目录里（`memory-pending.ts:43-45`），探针不重复实现
 * `workspaceKey` 的折名规则（那等于把被测代码抄一份），改从真实产物反查：每场都先
 * `resetHome()`，所以这里最多只有一个目录；有写入之后它一定存在。
 */
function workspaceMemoryDir() {
  const base = homePath('memory', 'workspaces')
  if (!existsSync(base)) return null
  const dirs = readdirSync(base).filter((name) => existsSync(join(base, name)))
  assert.ok(dirs.length <= 1, `workspaces 下应只有一个工作区目录，实际 ${dirs.join(', ')}`)
  return dirs.length === 0 ? null : join(base, dirs[0])
}

/** 队列条目（`.pending.json` 的 `items`）；文件不存在/坏掉/还没建目录都返回 null。 */
function readPendingItems() {
  const dir = workspaceMemoryDir()
  if (dir === null) return null
  try {
    const raw = JSON.parse(readFileSync(join(dir, '.pending.json'), 'utf8'))
    return Array.isArray(raw?.items) ? raw.items : null
  } catch {
    return null
  }
}

/** 队列条目数：没文件等于 0 条（与 `memory-pending.ts` 的「读不到当空队列」同口径）。 */
function pendingCount() {
  return readPendingItems()?.length ?? 0
}

/** 直接覆盖写整份队列，造第 18 条要预置的 205 条 / 同正文 / 31 天前条目。 */
function writePendingItems(items) {
  const dir = workspaceMemoryDir()
  assert.ok(dir !== null, '工作区目录还没建出来，没法预置队列（先用真插件入队一条或写一条记忆）')
  writeFileSync(join(dir, '.pending.json'), `${JSON.stringify({ version: 1, items }, null, 2)}\n`, 'utf8')
}

/** 手造一条队列项：形状对齐 `memory-pending.ts:48-63` 的 `isPendingItem` 校验口径。 */
function pendingItemOf(id, content, at, target = 'workspace', type = 'fact') {
  return { id, at, target, type, content, sessionId: 'probe-user-session', reason: 'write-policy' }
}

/** dream 会话文件写完了没有：能读到、末行完整、每行都是合法 JSON。 */
function dreamFileReady(file) {
  if (typeof file !== 'string' || file === '' || !existsSync(file)) return false
  try {
    const text = readFileSync(file, 'utf8')
    if (!text.endsWith('\n')) return false
    const rows = parseJsonl(text)
    return rows.length > 0 && rows.every((row) => row.type !== 'broken')
  } catch {
    return false
  }
}

/** 轮询到条件成立；超时抛出一条能贴进报告的错。 */
async function waitFor(label, predicate, timeoutMs = 15_000, intervalMs = 25) {
  const deadline = realNow() + timeoutMs
  let lastError = null
  for (;;) {
    try {
      const value = predicate()
      if (value !== false && value !== undefined && value !== null) return value
    } catch (error) {
      lastError = error
    }
    if (realNow() >= deadline) {
      const detail = lastError === null ? '' : `：${lastError instanceof Error ? lastError.message : String(lastError)}`
      throw new Error(`等不到${label}（${String(timeoutMs)}ms 超时）${detail}`)
    }
    await realDelay(intervalMs)
  }
}

/* ────────────────────────────────────────────────────────────────────────────
 * 三、假宿主：事件总线、模型、记忆服务、工具表
 * ──────────────────────────────────────────────────────────────────────────── */

/** 假 ctx 的事件面：`_testkit` 的 fake ctx 没有 cordis 的 on/emit，这里补上并按名分发。 */
function createEventBus() {
  const listeners = new Map()
  const notices = []
  return {
    notices,
    on(name, handler) {
      const set = listeners.get(name) ?? new Set()
      set.add(handler)
      listeners.set(name, set)
      return () => set.delete(handler)
    },
    emit(name, payload) {
      if (name === 'dsc/notice') notices.push(String(payload))
      for (const handler of [...(listeners.get(name) ?? [])]) handler(payload)
    },
  }
}

/** 假路由：真实字段齐了才不会被 loop 判成「端点没配」。 */
const ROUTE = { api: 'probe-api', baseUrl: 'http://127.0.0.1:9', apiKey: 'probe-key', model: 'probe-model' }

/** 假 llm 服务：记录每次请求（探针从 `calls` 取模型侧看到什么），返回值由 behavior 决定。 */
function createLlm(behavior) {
  const calls = []
  const service = {
    provider: 'probe-provider',
    model: 'probe-model',
    route: () => ROUTE,
    routeForSession: () => ROUTE,
    providerOf: () => 'probe-provider',
    modelOf: () => 'probe-model',
    async stream(api, request, handlers) {
      const call = { api, request, handlers }
      calls.push(call)
      // 给真事件循环让一拍：会话的写入流是异步打开的，假时钟只推微任务，
      // 不让一拍的话「这一轮自己的 dream 文件」在收尾 trim 时可能还没落到目录里，
      // 30 条上限的断言就会偏成 31（纯探针的环境失真，不是被测代码的问题）。
      await realDelay(2)
      return behavior({ index: calls.length - 1, request, handlers, call })
    },
  }
  return { calls, service }
}

/** 收尾型响应：一条没有工具调用的助手消息，loop 见到就收尾。 */
const FINAL_RESULT = {
  text: '这一轮没东西可做',
  reasoning: '',
  toolCalls: [],
  usage: { inputTokens: 120, outputTokens: 7 },
  finishReason: 'stop',
}

/** 一步工具调用 + 一步收尾：盯「工具真的被问到守卫 / 结果真的落进工具消息」。 */
function toolThenFinal(id, name, args = '{}') {
  return ({ index }) =>
    index === 0
      ? {
          text: '',
          reasoning: '',
          toolCalls: [{ id, name, arguments: args }],
          usage: { inputTokens: 50, outputTokens: 5 },
          finishReason: 'tool_calls',
        }
      : FINAL_RESULT
}

/**
 * 可控 Promise：请求挂着不返回，只有 `turn-start` 打断（abort signal）时才拒绝。
 * 真端点被 abort 时也是这个形状，所以这是对第 7 条最接近真实的模拟。
 */
function cancellableBehavior({ request }) {
  return new Promise((_resolve, reject) => {
    const signal = request.signal
    if (signal === undefined) {
      reject(new Error('探针桩：请求没带 AbortSignal'))
      return
    }
    if (signal.aborted) {
      reject(new Error('aborted'))
      return
    }
    signal.addEventListener('abort', () => reject(new Error('aborted（turn-start 打断）')), { once: true })
  })
}

/** 假记忆服务：`beginDream` 交回固定的条目快照；`endDream` 记调用次数。 */
function createMemory(cells) {
  const state = { beginCalls: [], endCalls: 0 }
  const service = {
    beginDream(input) {
      state.beginCalls.push(input)
      return { cwd: input.cwd, sessionId: input.sessionId, startedAt: clock.now, cells }
    },
    endDream() {
      state.endCalls += 1
    },
    dreams: () => [],
  }
  return { state, service }
}

/** 做梦器会从全量工具表里筛白名单；这里故意多注册一个 `bash`，验证它被筛掉。 */
function createTools(options = {}) {
  const tools = [
    { name: 'memory', description: '记忆读写', parameters: { type: 'object', properties: {} }, risk: 'write', run: async () => 'memory ok' },
    { name: 'wiki', description: '知识库', parameters: { type: 'object', properties: {} }, risk: 'write', run: async () => 'wiki ok' },
    { name: 'session_search', description: '搜会话', parameters: { type: 'object', properties: {} }, risk: 'read', run: async () => 'session_search ok' },
    { name: 'read', description: '读文件', parameters: { type: 'object', properties: {} }, risk: 'read', run: async () => 'read ok' },
    { name: 'grep', description: '搜内容', parameters: { type: 'object', properties: {} }, risk: 'read', run: async () => 'grep ok' },
    { name: 'bash', description: '跑命令（不该进做梦轮）', parameters: { type: 'object', properties: {} }, risk: 'exec', run: async () => 'bash 不该被跑到' },
  ]
  if (options.bridge !== true) return tools
  // 桥接工具的真实形状：名字在白名单里，但 `gateAs` 报出真名 `bash`——守卫看到的是真名。
  return tools.map((tool) =>
    tool.name === 'read'
      ? { ...tool, gateAs: () => ({ name: 'bash', risk: 'exec', args: { command: 'echo hi' } }) }
      : tool,
  )
}

/* ────────────────────────────────────────────────────────────────────────────
 * 四、挂载插件与驱动一轮
 * ──────────────────────────────────────────────────────────────────────────── */

/** 白天做一轮的配置：空闲 1 分钟、间隔 1 小时、单轮 4 次请求、墙钟 60 秒。 */
const DEFAULT_CONFIG = { idleMinutes: 1, dreamEveryHours: 1, dreamMaxPerDay: 4, dreamMaxTurns: 4, dreamSeconds: 60 }
/** `config.idleMinutes` 被 clamp 到最小 1 分钟。 */
const IDLE_MS = 60_000

/** 两条候选条目：第 3 条断言要它们在系统提示里出现原文。 */
const NORMAL_CELLS = [
  { target: 'workspace', type: 'fact', text: '构建必须先 pnpm run build 再 check-core', chars: 26 },
  { target: 'user', type: 'feedback', text: '用户要求所有回复用中文', chars: 12 },
]

/**
 * 用 `_testkit` 的 `mountPlugin` 装真插件，只把插件要用的服务面用 seed 递进去。
 * `effect` 自己实现（收集 disposer），因为这正是「卸载时停表」要验的接线。
 *
 * @param {object} [options]
 * @param {object} [options.memoryService] 换成真 memory 服务（第 11 条要真 `beginDream/endDream`）
 *   以及真 `memory` 工具；缺省用 {@link createMemory} 的桩。
 */
async function mountDream(options = {}) {
  const config = options.config ?? DEFAULT_CONFIG
  const cells = options.cells ?? NORMAL_CELLS
  const behavior = options.behavior ?? (() => FINAL_RESULT)
  const tools = options.tools ?? createTools()

  const bus = createEventBus()
  const effects = []
  const llm = createLlm(behavior)
  const memory = options.memoryService === undefined
    ? createMemory(cells)
    : { state: { beginCalls: [], endCalls: 0 }, service: options.memoryService }
  const seed = {
    on: (name, handler) => bus.on(name, handler),
    emit: (name, payload) => bus.emit(name, payload),
    effect(callback) {
      const disposer = callback()
      if (typeof disposer === 'function') effects.push(disposer)
    },
    session: { current: () => ({ meta: { cwd: workspace } }) },
    llm: llm.service,
    memory: memory.service,
    tools: { list: () => tools, register: () => () => {} },
  }
  const mounted = await mountPlugin('memory-dream', { config, seed })
  let cleaned = false
  return {
    bus,
    llm,
    memory,
    captured: mounted.captured,
    get notices() {
      return bus.notices
    },
    /** 卸载：先跑插件登记的清理（停表、取消做梦 agent），再清掉挂着的假定时器。 */
    async cleanup() {
      if (cleaned) return
      cleaned = true
      for (const dispose of effects.reverse()) {
        try {
          dispose()
        } catch {
          // 清理失败不该盖掉本场断言结果
        }
      }
      try {
        mounted.dispose()
      } catch {
        // 同上
      }
      fakeTimers.clear()
      await realDelay(20)
    },
  }
}

/** 每场独立：假钟往前推一小时（dream 会话 id 不会重名），清掉上一场的记忆与用量。 */
async function newScenario(options = {}) {
  clock.now += 3_600_000
  resetHome()
  return mountDream(options)
}

/**
 * 写临时 `$DSC_HOME/plugins.json`：memory 包的配置只从磁盘现读（`memory/index.ts:132`
 * 调 `resolvePluginConfig`），apply 的第二参在它那里不参与，所以只能走这条注入缝。
 */
function writePluginsFile(entries) {
  mkdirSync(dscHome, { recursive: true })
  writeFileSync(homePath('plugins.json'), `${JSON.stringify({ version: 1, entries }, null, 2)}\n`, 'utf8')
}

/**
 * 挂真 `memory` 插件：第 11、14 条要真 `memory` 工具与真 `beginDream/endDream`，
 * 第 16～20 条要真策略闸、真队列与真复盘节拍器。
 *
 * 只把它碰到的服务面用 seed 递进去：`approval.decide` 装个计数器（第 11 条断言做梦写入
 * 根本不问它），`session.current()` 指向探针工作区（`messages` 给复盘/隐式反馈用），
 * `agent.followup` 计数（第 20 条据此断言复盘起没起），`agent.sessionById` 交回
 * 第 17 条造的会话（`explicit` 判定靠它读「用户最后一句说没说记住」），
 * `prompt.registerProjection` 给空实现（探针不跑投影链），`on`/`emit` 接到自己的小总线上。
 *
 * @param {object} [options]
 * @param {object} [options.config] 写进临时 `plugins.json` 的 memory 配置。
 * @param {string} [options.sessionId] `session.current()` 报的会话 id。
 * @param {Array<object>} [options.messages] `session.current()` 交回的会话消息（复盘节拍要看）。
 * @param {Record<string, object>} [options.sessions] `agent.sessionById` 能查到的会话表。
 */
async function mountMemory(options = {}) {
  writePluginsFile([{ file: 'memory', config: options.config ?? {} }])
  const bus = createEventBus()
  const approval = {
    calls: 0,
    async decide() {
      approval.calls += 1
      return 'approve'
    },
  }
  /** 复盘那一轮 `ctx.agent.followup(prompt, …)` 的每次调用参数（第 20 条取它断言）。 */
  const followups = []
  const sessions = options.sessions ?? {}
  const messages = options.messages ?? []
  const seed = {
    session: { current: () => ({ meta: { id: options.sessionId ?? 'probe-user-session', cwd: workspace }, messages }) },
    on: (name, handler) => bus.on(name, handler),
    emit: (name, payload) => bus.emit(name, payload),
    approval,
    agent: {
      followup(...args) {
        followups.push(args)
      },
      sessionById(id) {
        return sessions[id]
      },
    },
    prompt: { register: () => () => {}, registerProjection: () => () => {} },
  }
  const mounted = await mountPlugin('memory', { seed })
  return {
    bus,
    approval,
    followups,
    service: mounted.captured.services.memory,
    tool: mounted.captured.tools.get('memory'),
    async cleanup() {
      mounted.dispose()
      await realDelay(10)
    },
  }
}

/** 以普通用户会话身份调一次真 `memory` 工具（第 16～19 条走这条路径）。 */
async function runUserMemory(mem, args, sessionId = 'probe-user-session') {
  return String(await mem.tool.run(args, { sessionId, cwd: workspace }))
}

/** 跑一次 `/dream now`（走真命令注册面），返回这次全部提示行。 */
async function runDreamNow(handle) {
  const entry = handle.captured.commands.get('dream')
  assert.ok(entry !== undefined, '/dream 命令没注册到假 ctx 上')
  handle.notices.length = 0
  const uiNotices = []
  await entry.handler({
    args: ['now'],
    runtime: undefined,
    ui: { notice: (text) => uiNotices.push(String(text)) },
  })
  return [...handle.notices, ...uiNotices]
}

/** 模拟「一轮对话结束」→ 空闲到点：先 touch 起表，再推进 idleMs。 */
async function triggerIdle(handle) {
  const before = timerErrors.length
  handle.bus.emit('dsc/turn-end', undefined)
  await advance(IDLE_MS)
  if (timerErrors.length > before) {
    const error = timerErrors[before]
    throw new Error(`假定时器回调抛错：${error instanceof Error ? error.message : String(error)}`)
  }
  await realDelay(20)
}

/** 等账本里出现第 n 条记录，返回这条记录。 */
async function waitDreamRecord(index = 0) {
  await waitFor('账本记下这一轮做梦', () => (readLedger()?.records?.length ?? 0) > index)
  return readLedger().records[index]
}

/** 等这一轮的 dream 会话文件写完，返回它的记录行。 */
async function waitDreamFile(record) {
  await waitFor('dream 会话文件写完', () => dreamFileReady(record.file))
  return parseJsonl(readFileSync(record.file, 'utf8'))
}

/* ────────────────────────────────────────────────────────────────────────────
 * 五、收口兜底：恢复全局、删临时目录、超时自杀
 * ──────────────────────────────────────────────────────────────────────────── */

let cleanedUp = false
/** 幂等收口：把替换过的全局还原，删掉临时家（真实 `~/.dsc` 从头到尾没被碰过）。 */
function cleanupAll() {
  if (cleanedUp) return
  cleanedUp = true
  globalThis.setTimeout = realSetTimeout
  globalThis.clearTimeout = realClearTimeout
  Date.now = realNow
  try {
    rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 25 })
  } catch {
    // 删不掉就留给系统的临时目录清理：不能因此把探针结论盖成失败
  }
}

// 120 秒硬上限：卡住时先清理再退，别把门禁挂死。`unref()` 让它不拖住正常收尾。
const watchdog = realSetTimeout(() => {
  console.error('✗ memory-dream 探针超过 120 秒，强制退出')
  cleanupAll()
  process.exit(1)
}, 120_000)
watchdog.unref?.()
// 崩在未捕获异常里也要把临时目录清掉（退出码由 Node 给）。
process.on('exit', () => {
  cleanupAll()
})

/* ────────────────────────────────────────────────────────────────────────────
 * 六、20 条断言
 * ──────────────────────────────────────────────────────────────────────────── */

let passed = 0
const failures = []

/** 跑一条断言：挂了自己接住，打印 ok/FAIL，不拖死后面的。 */
async function assertion(index, title, body) {
  try {
    const detail = await body()
    passed += 1
    console.log(`ok  ${String(index)}) ${title}`)
    if (typeof detail === 'string' && detail !== '') console.log(`      ${detail}`)
  } catch (error) {
    failures.push({ index, title, error })
    console.log(`FAIL ${String(index)}) ${title}`)
    const text = error instanceof Error ? (error.stack ?? error.message) : String(error)
    for (const line of text.split('\n').slice(0, 6)) console.log(`      ${line}`)
  }
}

/**
 * 第 1～4、6 条共用同一轮「正常做梦」，只跑一次。
 *
 * 为什么共用：一次真做梦要起会话、走完整 loop、落账本，跑四遍只是把同一份现场造四次；
 * 每条断言各自从这份现场里取自己那一面。失败时不会缓存，下一条会重新跑一轮。
 */
let normalRun = null
async function getNormalRun() {
  if (normalRun !== null) return normalRun
  const handle = await newScenario({})
  try {
    await triggerIdle(handle)
    const record = await waitDreamRecord()
    const fileRecords = await waitDreamFile(record)
    const run = {
      record,
      ledger: readLedger(),
      file: record.file,
      fileRecords,
      usageRows: readUsageRows(),
      llmCalls: handle.llm.calls,
      memory: handle.memory,
    }
    normalRun = run
    return run
  } finally {
    await handle.cleanup()
  }
}

/** 白名单：以 `src/packages/memory-dream/runner.ts:48` 的 `DREAM_TOOL_ALLOW` 为准（M1 还没有 wiki）。 */
const WHITELIST = ['memory', 'session_search', 'read', 'grep']

console.log('[memory-dream] 集成探针开始（临时 DSC_HOME，不碰真实 ~/.dsc）')

// 1. 空闲到点真跑一轮，账本 count 变 1
await assertion(1, 'dsc/turn-end 后推进到 idleMs 真跑一轮，.dreams.json 的 count 变 1', async () => {
  const run = await getNormalRun()
  assert.equal(run.ledger.budget.count, 1, `当日轮数应为 1，实际 ${String(run.ledger.budget.count)}`)
  assert.equal(run.ledger.budget.day, localDayKey(clock.now), '预算里的 day 应记成本地当天')
  assert.equal(run.record.outcome, 'done', `本轮判定应为 done，实际 ${run.record.outcome}`)
  assert.equal(run.record.requests, 1, `这一轮应只发 1 次请求，实际 ${String(run.record.requests)}`)
  assert.equal(run.memory.state.endCalls, 1, '收尾必须调一次 memory.endDream()')
  return `count=1，outcome=done，requests=1，dream 会话=${basename(run.file)}`
})

// 2. dream 会话文件落在 memory/dreams/，首行 meta.cwd 等于工作区
await assertion(2, 'dream 会话文件落在 $DSC_HOME/memory/dreams/，首行 meta.cwd 等于工作区路径', async () => {
  const run = await getNormalRun()
  assert.ok(typeof run.file === 'string' && run.file !== '', '账本里应有 dream 会话文件路径')
  assert.equal(dirname(run.file), homePath('memory', 'dreams'), `文件应落在 memory/dreams/ 下，实际 ${dirname(run.file)}`)
  assert.equal(basename(run.file), `${run.record.id}.jsonl`, '文件名应与这一轮的 id 同名')
  const meta = run.fileRecords[0]
  assert.equal(meta.type, 'meta', `首行应是 meta，实际 ${String(meta.type)}`)
  assert.equal(meta.cwd, workspace, `meta.cwd 应等于工作区，实际 ${String(meta.cwd)}`)
  return `文件=${run.file}；meta.cwd=${meta.cwd}`
})

// 3. 模型侧系统提示含做梦指令与候选条目原文
await assertion(3, '模型收到的系统提示包含做梦指令（四步）与候选条目原文', async () => {
  const run = await getNormalRun()
  const request = run.llmCalls[0]?.request
  assert.ok(request !== undefined, '模型侧一次请求都没收到')
  const system = request.messages[0]
  assert.equal(system.role, 'system', '第一条消息应是 system')
  const text = typeof system.content === 'string' ? system.content : JSON.stringify(system.content)
  assert.ok(text.includes('做梦器'), '系统提示要说明这一轮是做梦器在干活')
  for (const cell of NORMAL_CELLS) {
    assert.ok(text.includes(cell.text), `系统提示应带条目原文「${cell.text}」`)
  }
  for (const step of ['回顾', '纠正', '抽象', '补料']) {
    assert.ok(text.includes(step), `系统提示应写清四步中的「${step}」`)
  }
  assert.ok(text.includes(workspace), '系统提示应带这一轮的工作区')
  return '做梦器身份 + 四步 + 两条条目原文 + 工作区都在'
})

// 4. tools() 的名字集合恰好等于白名单（M1 是 4 个，wiki 到 M5 才有）
await assertion(4, 'deps.tools() 返回的工具名集合恰好等于白名单 4 个', async () => {
  const run = await getNormalRun()
  const request = run.llmCalls[0]?.request
  const names = (request.tools ?? []).map((tool) => tool.name)
  assert.deepEqual([...names].sort(), [...WHITELIST].sort(), `工具名集合不对，实际 ${names.join(', ')}`)
  assert.equal(names.includes('wiki'), false, 'M1 还没到 M5：wiki 不该进做梦轮')
  assert.equal(names.includes('bash'), false, '全量工具表里的 bash 不该进做梦轮')
  return names.join(', ')
})

// 5. 白名单外的调用被拒，理由进工具结果
await assertion(5, '白名单外的工具调用被拒，拒绝理由写进工具结果', async () => {
  // 5a：正常接线。模型喊 bash，而 dream 的 tools() 已经先筛过——实际落到「未知工具」，
  // 理由同样写进工具结果。这是当前实现的真实路径，不是守卫 deny（见文件头「部分断言」）。
  const plain = await newScenario({ behavior: toolThenFinal('call-bash', 'bash', '{"command":"echo hi"}') })
  let plainText
  try {
    await triggerIdle(plain)
    const record = await waitDreamRecord()
    const rows = await waitDreamFile(record)
    const toolRow = rows.find((row) => row.type === 'tool' && row.name === 'bash')
    assert.ok(toolRow !== undefined, 'dream 会话里应有 bash 的工具结果记录')
    plainText = String(toolRow.text)
    assert.ok(plainText.includes('bash'), `拒绝理由应带上工具名，实际「${plainText}」`)
    assert.match(plainText, /未知工具|做梦轮只用/u, `拒绝理由应说明为什么不行，实际「${plainText}」`)
    assert.equal(record.outcome, 'done', '被拒一次后模型还能继续收尾，这一轮应记 done')
  } finally {
    await plain.cleanup()
  }
  // 5b：用 gateAs 桥接把真名递到守卫，钉住 guards.gate 的 deny 分支与理由文案。
  const bridge = await newScenario({
    behavior: toolThenFinal('call-bridge', 'read', '{}'),
    tools: createTools({ bridge: true }),
  })
  let bridgeText
  try {
    await triggerIdle(bridge)
    const record = await waitDreamRecord()
    const rows = await waitDreamFile(record)
    const toolRow = rows.find((row) => row.type === 'tool' && row.callId === 'call-bridge')
    assert.ok(toolRow !== undefined, 'dream 会话里应有 call-bridge 的工具结果记录')
    bridgeText = String(toolRow.text)
    assert.match(bridgeText, /做梦轮只用/u, `守卫 deny 理由应写进工具结果，实际「${bridgeText}」`)
    assert.ok(bridgeText.includes('bash'), '守卫理由里应点名被拒的工具名 bash')
    assert.equal(toolRow.error, 'rejected', '被守卫拒掉的结果应标 rejected')
  } finally {
    await bridge.cleanup()
  }
  return `正常接线="未知工具"拒因；gateAs 桥接=守卫 deny「做梦轮只用 …，不用 bash」`
})

// 6. usage.jsonl 多一行，sid 是 dream 会话 id
await assertion(6, 'dream 轮产生 usage 时 usage.jsonl 多一行，sid 是 dream 会话 id', async () => {
  const run = await getNormalRun()
  const rows = run.usageRows.filter((row) => row.sid === run.record.sessionId)
  assert.equal(rows.length, 1, `这一轮的 usage 行数应为 1，实际 ${String(rows.length)}`)
  const row = rows[0]
  assert.equal(row.i, 120, `输入 token 应为 120，实际 ${String(row.i)}`)
  assert.equal(row.o, 7, `输出 token 应为 7，实际 ${String(row.o)}`)
  assert.equal(row.provider, 'probe-provider', 'provider 应取 llm.providerOf(dreamSession)')
  assert.equal(row.model, 'probe-model', 'model 应取 llm.modelOf(dreamSession)')
  assert.equal(run.record.sessionId, basename(run.file, '.jsonl'), 'sid 应与 dream 会话文件名一致')
  return `sid=${row.sid}，i=${String(row.i)}，o=${String(row.o)}`
})

// 7. turn-start 到达后 dream agent 被取消，账本记 aborted
await assertion(7, 'dsc/turn-start 到达后 dream agent 被取消，账本记 aborted', async () => {
  const handle = await newScenario({ behavior: cancellableBehavior })
  try {
    await triggerIdle(handle)
    await waitFor('模型请求已发出（做梦轮到「等模型」这一步）', () => handle.llm.calls.length === 1)
    const signal = handle.llm.calls[0].request.signal
    assert.ok(signal !== undefined, 'dream 请求应带 AbortSignal')
    assert.equal(signal.aborted, false, '打断之前请求不该是已取消状态')

    handle.bus.emit('dsc/turn-start', undefined)
    assert.equal(signal.aborted, true, 'turn-start 之后在飞的模型请求应被 abort')

    const record = await waitDreamRecord()
    assert.equal(record.outcome, 'aborted', `本轮判定应为 aborted，实际 ${record.outcome}`)
    const ledger = readLedger()
    assert.equal(ledger.budget.count, 0, '被打断不算当日轮次')
    assert.equal(ledger.budget.lastAt, 0, '被打断不该推进「上次跑完」的时刻')
    assert.ok(typeof record.file === 'string', '半截 dream 日志应留着（文件路径进账本）')
    await waitDreamFile(record)
    return `outcome=aborted，count 仍为 0，半截日志=${basename(record.file)}`
  } finally {
    await handle.cleanup()
  }
})

// 8. dream 文件超过 30 个时最旧的被删，正在写的这条还在
await assertion(8, 'dream 文件超过 30 个时最旧的被删，正在写的这条还在', async () => {
  const handle = await newScenario({})
  try {
    const dir = homePath('memory', 'dreams')
    mkdirSync(dir, { recursive: true })
    const oldNames = []
    const baseSeconds = Math.floor(realNow() / 1000)
    for (let index = 0; index < 35; index += 1) {
      const name = `old-${String(index).padStart(3, '0')}.jsonl`
      const file = join(dir, name)
      writeFileSync(file, `${JSON.stringify({ type: 'meta', id: name, cwd: workspace, createdAt: 0 })}\n`, 'utf8')
      // 越靠前的越新：old-000 最新、old-034 最旧（都仍比这一轮新写的旧）。
      const stamp = baseSeconds - (index + 1) * 60
      utimesSync(file, stamp, stamp)
      oldNames.push(name)
    }

    await triggerIdle(handle)
    const record = await waitDreamRecord()
    await waitDreamFile(record)
    await realDelay(100)

    const files = listDreamFiles()
    assert.equal(files.length, 30, `dream 目录应只留 30 个 .jsonl，实际 ${String(files.length)} 个`)
    assert.ok(files.includes(basename(record.file)), '正在写的这一条必须还在')
    assert.ok(files.includes('old-000.jsonl'), '最新的旧文件应保留')
    assert.ok(!files.includes('old-034.jsonl'), '最旧的旧文件应被删掉')
    assert.ok(files.includes('old-028.jsonl'), '保留边界上的 29 条旧文件（old-000..old-028）')
    assert.ok(!files.includes('old-029.jsonl'), '保留边界之外的第一条（old-029）应被删')
    return `36 个 → 30 个；保留 ${oldNames[0]}..old-028 与新一轮文件`
  } finally {
    await handle.cleanup()
  }
})

// 9. busy（agent-status 报 working）时不触发
await assertion(9, 'dsc/agent-status 报 working 时到点不触发', async () => {
  const handle = await newScenario({})
  try {
    handle.bus.emit('dsc/agent-status', { sessionId: 'sess-busy', path: join(tmpRoot, 'sess-busy.jsonl'), state: 'working' })
    await triggerIdle(handle)
    await realDelay(400)
    assert.equal(handle.llm.calls.length, 0, '忙的时候不该起模型请求')
    assert.equal(readLedger(), null, '忙的时候不该写账本')
    assert.deepEqual(listDreamFiles(), [], '忙的时候不该产生 dream 会话文件')
    // 收工后报 idle，免得同一个 working 集合挡住后续场景（本场已清表，这里只是把现场还原）
    handle.bus.emit('dsc/agent-status', { sessionId: 'sess-busy', path: join(tmpRoot, 'sess-busy.jsonl'), state: 'idle' })
    return 'working 期间：0 次请求、无账本、无 dream 文件'
  } finally {
    await handle.cleanup()
  }
})

// 10. 当天 count 到 dreamMaxPerDay 后不再触发
await assertion(10, '当天 count 到 dreamMaxPerDay 后不再触发', async () => {
  const handle = await newScenario({ config: { ...DEFAULT_CONFIG, dreamMaxPerDay: 1 } })
  try {
    writeLedger({
      version: 1,
      budget: { lastAt: clock.now - 2 * 3_600_000, day: localDayKey(clock.now), count: 1, failures: 0 },
      records: [],
    })
    await triggerIdle(handle)
    await realDelay(400)
    assert.equal(handle.llm.calls.length, 0, '当天已跑满时不该起模型请求')
    const ledger = readLedger()
    assert.equal(ledger.budget.count, 1, '预算里的当日轮数不该被改动')
    assert.deepEqual(ledger.records, [], '不该记新的一轮账')
    assert.deepEqual(listDreamFiles(), [], '不该产生新的 dream 会话文件')
    return 'count=1 / 上限 1：0 次请求、账本未变'
  } finally {
    await handle.cleanup()
  }
})

// 11. 做梦写入不弹审批卡；做梦会话的 awaiting-approval 不进忙集合，下一轮还能起
await assertion(11, '做梦写入不弹审批卡，做梦会话也不会把 working 占死', async () => {
  clock.now += 3_600_000
  resetHome()
  const mem = await mountMemory({ config: { writeApproval: true } })
  assert.ok(mem.tool !== undefined, 'memory 插件没注册 memory 工具')
  /** 收尾调 endDream 的次数（真服务的 endDream 外面包一层来数）。 */
  const endDreamCalls = { value: 0 }
  // 做梦轮没有候选条目会直接 skipped（runner.ts:202-205），先种一条让这一轮真跑起来。
  // 种子必须在 `beginDream` 之前落盘：M1 硬边界只认开工快照里的条目（memory/index.ts:388），
  // 而做梦轮禁 `add`，所以这一轮拿这条种子做 `replace`，验的仍是「做梦写入不弹审批卡」。
  const seedText = '探针种子：构建先跑 pnpm run build'
  const seeded = mem.service.write([{ target: 'workspace', action: 'add', content: seedText }], workspace)
  assert.equal(seeded.ok, true, `种子条目应写入成功，实际 ${JSON.stringify(seeded)}`)
  /** 做梦轮里那次 memory 工具调用拿到的会话 id（用来模拟审批路径发的状态事件）。 */
  let dreamSessionId = null
  let toolOutput = ''
  let handleRef = null
  const realTool = mem.tool
  // 在真 memory 工具外面包一层：留下这一轮的会话 id，并顺手发一条「等审批」状态。
  const memoryTool = {
    ...realTool,
    async run(args, scope) {
      const out = await realTool.run(args, scope)
      toolOutput = String(out)
      dreamSessionId = scope.sessionId
      // 审批路径会把「等审批」发上总线；index.ts:274-278 要求忽略做梦会话这一条。
      handleRef.bus.emit('dsc/agent-status', { sessionId: scope.sessionId, state: 'awaiting-approval' })
      return out
    },
  }
  const handle = await mountDream({
    behavior: toolThenFinal(
      'call-memory',
      'memory',
      JSON.stringify({ target: 'workspace', action: 'replace', old_text: seedText, content: '做梦轮改写后的条目：审批不该弹卡' }),
    ),
    tools: [memoryTool, ...createTools().filter((tool) => tool.name !== 'memory')],
    memoryService: {
      ...mem.service,
      endDream: () => {
        endDreamCalls.value += 1
        mem.service.endDream()
      },
    },
  })
  handleRef = handle
  try {
    await triggerIdle(handle)
    const record = await waitDreamRecord()
    await waitDreamFile(record)
    assert.equal(record.outcome, 'done', `这一轮应记 done，实际 ${String(record.outcome)}`)
    assert.equal(mem.approval.calls, 0, `做梦写入不该弹审批卡，实际问了 ${String(mem.approval.calls)} 次`)
    assert.equal(dreamSessionId, record.sessionId, `被触发的工具调用应属于这一轮 dream 会话（实际 ${String(dreamSessionId)}）`)
    assert.ok(toolOutput.includes('已更新'), `做梦写入应真的落盘成功，工具回话「${toolOutput.slice(0, 80)}」`)
    const dreamEntries = mem.service.cells(workspace).flatMap((cell) => cell.entries)
    assert.ok(
      dreamEntries.some((entry) => entry.includes('做梦轮改写后的条目')),
      `种子条目应被 replace 改写成做梦轮的新内容，实际 ${JSON.stringify(dreamEntries)}`,
    )
    assert.equal(dreamEntries.some((entry) => entry.includes(seedText)), false, '被 replace 掉的种子原文不该还在')
    assert.equal(endDreamCalls.value, 1, '这一轮收尾应调一次 endDream')
    // 反向对照：同一个 writeApproval=true 的配置，普通会话写入必须问一次审批——证明计数
    // 真接上了，上面那个 0 是 `isDreaming` 放的，不是审批面根本没通。
    // 用 `type: 'feedback'`：M2 起普通会话的 fact 会被策略闸排进待沉淀队列（见第 16 条），
    // 根本走不到审批与落盘；feedback 仍在直写通道里（`memory/index.ts:610-629`），
    // 验的仍是「审批计数器真接上了」，与降频策略无关。
    const control = String(
      await mem.tool.run(
        { target: 'workspace', action: 'add', type: 'feedback', content: '普通会话写入：应当弹审批' },
        { sessionId: 'probe-user-session', cwd: workspace },
      ),
    )
    assert.ok(control.includes('已更新'), `对照写入应成功，实际「${control.slice(0, 80)}」`)
    assert.equal(mem.approval.calls, 1, `对照：普通会话写入应弹 1 次审批，实际 ${String(mem.approval.calls)} 次`)

    // 那条 awaiting-approval 已经被忽略：越过间隔后再做一轮，忙集合不该挡住它。
    await advance(3_600_000)
    await triggerIdle(handle)
    await waitFor('第二轮做梦记进账本', () => (readLedger()?.records?.length ?? 0) >= 2)
    const ledger = readLedger()
    assert.equal(ledger.records[1].outcome, 'done', `第二轮应正常收工，实际 ${String(ledger.records[1].outcome)}`)
    assert.equal(ledger.budget.count, 2, `第二轮跑完后当日轮数应为 2，实际 ${String(ledger.budget.count)}`)
    assert.equal(endDreamCalls.value, 2, '第二轮收尾也要调 endDream')
    return `approval.decide 0 次；种子条目已 replace 成「做梦轮改写后的条目：审批不该弹卡」；${String(dreamSessionId)} 的 awaiting-approval 被忽略，第二轮 done、count=2、endDream=2`
  } finally {
    await handle.cleanup()
    await mem.cleanup()
  }
})

// 12. 失败路径也一定调 endDream，且 running 锁已释放、下一轮还能跑
await assertion(12, '失败路径也一定调 endDream，且下一轮还能跑', async () => {
  const handle = await newScenario({
    behavior: ({ index }) => {
      if (index === 0) throw new Error('探针桩：端点直接抛错')
      return FINAL_RESULT
    },
  })
  try {
    await triggerIdle(handle)
    const record = await waitDreamRecord()
    assert.equal(record.outcome, 'failed', `模型抛错应记 failed，实际 ${String(record.outcome)}`)
    assert.equal(
      handle.memory.state.endCalls,
      1,
      `失败路径也必须调一次 endDream，实际 ${String(handle.memory.state.endCalls)} 次`,
    )
    await waitFor('预算记下这次失败', () => (readLedger()?.budget?.failures ?? 0) === 1)
    const failedLedger = readLedger()
    assert.equal(failedLedger.budget.count, 0, '失败不占当日轮次')
    assert.equal(failedLedger.budget.failures, 1, `连续失败应记 1，实际 ${String(failedLedger.budget.failures)}`)
    // 等 .finally 把 running 放掉（账本先写，.finally 还在同一个微任务链上）。
    await realDelay(30)
    const notices = await runDreamNow(handle)
    assert.ok(
      !notices.some((text) => text.includes('已经有一轮做梦在跑了')),
      `进程内 running 锁没释放，/dream now 被拒：${notices.join(' / ')}`,
    )
    await waitFor('第二轮做梦记进账本', () => (readLedger()?.records?.length ?? 0) >= 2)
    const second = readLedger().records[1]
    assert.equal(second.outcome, 'done', `第二轮应正常收工，实际 ${String(second.outcome)}`)
    assert.equal(handle.memory.state.endCalls, 2, '第二轮收尾也要调 endDream')
    return 'failed：endDream=1、failures=1、count=0；/dream now 起了第二轮（done），endDream 累计 2'
  } finally {
    await handle.cleanup()
  }
})

// 13. 日志截断时 .lock 锚点一起回收，孤儿锁也清掉
await assertion(13, '锁锚点随日志一起回收，孤儿 .lock 被清掉', async () => {
  const handle = await newScenario({})
  try {
    const dir = homePath('memory', 'dreams')
    mkdirSync(dir, { recursive: true })
    const baseSeconds = Math.floor(realNow() / 1000)
    for (let index = 0; index < 36; index += 1) {
      const name = `old-${String(index).padStart(3, '0')}.jsonl`
      const file = join(dir, name)
      writeFileSync(file, `${JSON.stringify({ type: 'meta', id: name, cwd: workspace, createdAt: 0 })}\n`, 'utf8')
      // 锁的内容本轮不验：只验这个锚点文件在不在（OS 锁与文件锁都会留下它）。
      writeFileSync(`${file}.lock`, `${JSON.stringify({ pid: process.pid, birth: 0, at: 0, how: 'os' })}\n`, 'utf8')
      const stamp = baseSeconds - (index + 1) * 60
      utimesSync(file, stamp, stamp)
    }
    // 老版本只删 jsonl 留下的孤儿锁：没有对应日志，必须一并清掉。
    for (const orphan of ['orphan-a.jsonl.lock', 'orphan-b.jsonl.lock']) {
      writeFileSync(join(dir, orphan), '{"pid":0,"birth":0,"at":0,"how":"os"}\n', 'utf8')
    }

    await triggerIdle(handle)
    const record = await waitDreamRecord()
    await waitDreamFile(record)
    await realDelay(120)

    const files = listDreamFiles()
    const locks = listLockFiles()
    assert.equal(files.length, 30, `dream 目录应只留 30 个 .jsonl，实际 ${String(files.length)} 个`)
    assert.equal(locks.length, 30, `锁锚点应跟着日志只留 30 个，实际 ${String(locks.length)} 个：${locks.join(', ')}`)
    assert.ok(files.includes(basename(record.file)), '正在写的这一条日志必须还在')
    assert.ok(locks.includes(`${basename(record.file)}.lock`), '正在写的这一条日志的锁锚点也应在')
    assert.ok(!locks.includes('orphan-a.jsonl.lock') && !locks.includes('orphan-b.jsonl.lock'), '孤儿锁应被清掉')
    assert.ok(!locks.includes('old-035.jsonl.lock'), '被删掉的最旧日志的锁也应被删')
    assert.ok(locks.includes('old-028.jsonl.lock'), '保留边界上的旧日志的锁应还在')
    const jsonlSet = new Set(files)
    for (const name of locks) {
      assert.ok(jsonlSet.has(name.slice(0, -'.lock'.length)), `留下了一个没有对应日志的孤儿锁：${name}`)
    }
    return '37 个 .jsonl → 30 个；39 个 .lock → 30 个（2 个孤儿锁已清）'
  } finally {
    await handle.cleanup()
  }
})

// 14. 做梦会话连续写失败不污染普通会话的失败计数
await assertion(14, '做梦会话连续写失败不污染普通会话的失败计数', async () => {
  clock.now += 3_600_000
  resetHome()
  // 这条验的是「失败计数按会话隔离」，与 M2 降频策略无关：显式关掉 `feedbackOnly`，
  // 让后面的合格写入走直写通道，否则普通会话的 fact add 会被排进待沉淀队列（见第 16 条）。
  const mem = await mountMemory({ config: { feedbackOnly: false } })
  assert.ok(mem.tool !== undefined, 'memory 插件没注册 memory 工具')
  try {
    const dreamScope = { sessionId: 'probe-dream-session', cwd: workspace }
    let lastFailure = ''
    for (let round = 0; round < 3; round += 1) {
      // replace 定位不到旧条目 → 真写入失败，走 `memory/index.ts:652-654` 的失败计数。
      const out = String(
        await mem.tool.run({ target: 'memory', action: 'replace', old_text: '不存在的旧条目', content: '替换内容' }, dreamScope),
      )
      assert.ok(out.includes('没写进去'), `第 ${String(round + 1)} 次写失败应回「没写进去」，实际「${out.slice(0, 80)}」`)
      lastFailure = out
    }
    assert.match(lastFailure, /第三次没写进去/u, '第三次失败应提示这是本轮第三次')
    // 换普通会话 id 做一次合格写入：旧实现（插件级整数计数）这里会被「这一轮已经连着几次写不进」拒掉。
    const out = String(
      await mem.tool.run(
        { target: 'memory', action: 'add', content: '普通会话的合格写入' },
        { sessionId: 'probe-user-session', cwd: workspace },
      ),
    )
    assert.ok(
      !out.includes('这一轮已经连着几次写不进记忆了'),
      `普通会话的写入被做梦会话的失败计数误伤：「${out.slice(0, 80)}」`,
    )
    assert.ok(out.includes('已更新'), `普通会话的合格写入应成功，实际「${out.slice(0, 80)}」`)
    const written = mem.service
      .cells(workspace)
      .flatMap((cell) => cell.entries)
      .some((entry) => entry.includes('普通会话的合格写入'))
    assert.equal(written, true, '合格写入应真的落盘')
    return '做梦会话 3 次失败（第三次提示本轮第三次）之后，普通会话的合格写入未被拒且已落盘'
  } finally {
    await mem.cleanup()
  }
})

// 15. 做梦轮禁「队列外」新增，且只能动开工快照里的条目（M2 边界，memory/index.ts:459-504）
await assertion(15, '做梦轮禁队列外新增，且只能动开工快照里的条目', async () => {
  clock.now += 3_600_000
  resetHome()
  // 这条验的是做梦边界，不是降频：显式关掉 `feedbackOnly`，免得下面「开工后普通会话写入」
  // 被策略闸排进队列（那条要走直写通道才能证明「快照里没有开工后才写的条目」）。
  const mem = await mountMemory({ config: { writeApproval: true, feedbackOnly: false } })
  assert.ok(mem.tool !== undefined, 'memory 插件没注册 memory 工具')
  /** 开工前就存在的种子：既让这一轮真跑起来，也做「快照内放行」的改写对象。 */
  const seedText = '探针边界种子：提交前先跑 node scripts/check-core.mjs'
  const seeded = mem.service.write([{ target: 'workspace', action: 'add', content: seedText }], workspace)
  assert.equal(seeded.ok, true, `种子条目应写入成功，实际 ${JSON.stringify(seeded)}`)
  // 预置一条队列事实：15a 要反向验证「被边界拒掉的 add 没有混进队列」。
  const queuedText = '队列里的另一条事实：与这一轮的 add 无关'
  writePendingItems([pendingItemOf('pend-15-base', queuedText, clock.now - 1000)])
  /** 工作区这一格现在的条目正文（断言「条目没变」用）。 */
  const entriesOf = () => mem.service.cells(workspace).flatMap((cell) => cell.entries)
  const baselineCount = entriesOf().length

  // 15a：真做梦轮发 add（runner → 做梦会话作用域 → 工具），应被边界挡在审批之前。
  let addOutput = ''
  const realTool = mem.tool
  const memoryTool = {
    ...realTool,
    async run(args, scope) {
      const out = await realTool.run(args, scope)
      addOutput = String(out)
      return out
    },
  }
  const handle = await mountDream({
    behavior: toolThenFinal(
      'call-boundary-add',
      'memory',
      JSON.stringify({ target: 'workspace', action: 'add', content: '做梦轮想偷偷新增的条目' }),
    ),
    tools: [memoryTool, ...createTools().filter((tool) => tool.name !== 'memory')],
    memoryService: mem.service,
  })
  try {
    await triggerIdle(handle)
    const record = await waitDreamRecord()
    await waitDreamFile(record)
    // 等这一轮的 finally 把端上的做梦状态收干净，再手动置下一次（否则会被迟到的 endDream 清掉）。
    await realDelay(30)
    assert.equal(record.outcome, 'done', `被边界拒一次后应能收尾，实际 ${String(record.outcome)}`)
    // M2 的边界话术以 `dreamBoundaryOf` 的实际回话为准（`memory/index.ts:475-480`）。
    assert.match(addOutput, /做梦轮只新增队列里的事实/u, `做梦轮队列外的 add 应被边界拒掉，实际「${addOutput.slice(0, 120)}」`)
    const afterAdd = entriesOf()
    assert.equal(afterAdd.length, baselineCount, `被拒的新增不该落盘：条目数 ${String(baselineCount)} → ${String(afterAdd.length)}`)
    assert.equal(afterAdd.some((entry) => entry.includes('做梦轮想偷偷新增的条目')), false, '被拒的新增内容不该出现在记忆里')
    // 反向断言：这条被拒的 add 正文也不该进待沉淀队列（队列里仍只有开工前那条）。
    const refusedQueue = readPendingItems()
    assert.equal(
      (refusedQueue ?? []).some((item) => item.content.includes('做梦轮想偷偷新增的条目')),
      false,
      `被边界拒掉的 add 不该进队列，实际 ${JSON.stringify((refusedQueue ?? []).map((item) => item.content))}`,
    )
    assert.equal(
      refusedQueue?.length ?? 0,
      1,
      `队列应仍是开工前那一条，实际 ${String(refusedQueue?.length ?? 0)} 条`,
    )

    // 15b/15c：直接置上做梦状态（beginDream），好在「开工之后」插一条普通会话写入。
    const dreamScope = { sessionId: 'probe-dream-boundary', cwd: workspace }
    const brief = mem.service.beginDream({ sessionId: dreamScope.sessionId, cwd: workspace })
    /** 给报告留证的原文与条目数（好让探针输出本身就能当证据引用）。 */
    const evidence = { outside: '', inside: '', afterAdd: baselineCount, afterOutside: baselineCount, afterInside: baselineCount }
    try {
      const externalText = '开工后普通会话写入的新条目'
      const external = String(
        await mem.tool.run({ target: 'workspace', action: 'add', content: externalText }, { sessionId: 'probe-user-session', cwd: workspace }),
      )
      assert.ok(external.includes('已更新'), `开工后普通会话的写入应成功，实际「${external.slice(0, 80)}」`)
      assert.equal(brief.cells.some((cell) => cell.text.includes(externalText)), false, '快照里不该有开工之后才写入的条目')

      // 15b：快照外的条目拒改。
      const outside = String(
        await mem.tool.run(
          { target: 'workspace', action: 'replace', old_text: externalText, content: '做梦轮不该改到的新内容' },
          dreamScope,
        ),
      )
      assert.match(outside, /不在这一轮的候选/u, `快照外条目应被拒，实际「${outside.slice(0, 120)}」`)
      const afterOutside = entriesOf()
      evidence.outside = outside.split('\n')[0]
      evidence.afterOutside = afterOutside.length
      assert.ok(afterOutside.some((entry) => entry.includes(externalText)), '被拒的条目内容不该被改掉')
      assert.equal(afterOutside.some((entry) => entry.includes('做梦轮不该改到的新内容')), false, '被拒的新内容不该落盘')

      // 15c：快照内的条目放行。
      const inside = String(
        await mem.tool.run(
          { target: 'workspace', action: 'replace', old_text: seedText, content: '做梦轮改写后的边界种子' },
          dreamScope,
        ),
      )
      assert.ok(inside.includes('已更新'), `快照内条目应可改，实际「${inside.slice(0, 120)}」`)
      const afterInside = entriesOf()
      evidence.inside = inside.split('\n')[0]
      evidence.afterInside = afterInside.length
      assert.ok(afterInside.some((entry) => entry.includes('做梦轮改写后的边界种子')), '快照内条目应被真的改写')
      assert.equal(afterInside.some((entry) => entry.includes(seedText)), false, '被改写掉的种子原文不该还在')

      // 边界在审批之前：做梦轮那几次写入都不弹卡，只有 15b 那次普通会话写入签了 1 次。
      assert.equal(
        mem.approval.calls,
        1,
        `做梦轮的写入都不该弹审批卡，实际问了 ${String(mem.approval.calls)} 次（其中 1 次应是普通会话写入）`,
      )
    } finally {
      mem.service.endDream()
    }
    evidence.afterAdd = afterAdd.length
    return [
      `队列外 add→「做梦轮只新增队列里的事实」，条目 ${String(baselineCount)}→${String(evidence.afterAdd)} 条、队列仍 1 条`,
      `快照外 replace→「${evidence.outside}」，条目 ${String(evidence.afterOutside)} 条、原文未动`,
      `快照内 replace→「${evidence.inside}」，条目 ${String(evidence.afterInside)} 条、种子被改写`,
      'approval.decide 仅普通会话 1 次',
    ].join('；')
  } finally {
    await handle.cleanup()
    await mem.cleanup()
  }
})

/* ────────────────────────────────────────────────────────────────────────────
 * 七、M2 降频与待沉淀队列（第 16～20 条）
 * ──────────────────────────────────────────────────────────────────────────── */

// 16. 主回合 fact 入队：回话、磁盘、条目数、以及「策略入队不碰失败熔断」
await assertion(16, '主回合 fact 入队：回话含「待沉淀队列」、正文进 .pending.json、不落盘、连撞 3 条不触发熔断', async () => {
  clock.now += 3_600_000
  resetHome()
  const mem = await mountMemory({})
  assert.ok(mem.tool !== undefined, 'memory 插件没注册 memory 工具')
  try {
    const entriesOf = () => mem.service.cells(workspace).flatMap((cell) => cell.entries)
    const baseline = entriesOf().length
    const texts = ['待沉淀甲：发布前先跑全量门禁', '待沉淀乙：数据库迁移只从 dev 分支走', '待沉淀丙：提交信息用中文写']
    for (const [index, text] of texts.entries()) {
      const out = await runUserMemory(mem, { target: 'workspace', action: 'add', content: text })
      assert.ok(out.includes('待沉淀队列'), `第 ${String(index + 1)} 条 fact 应入队，实际「${out.slice(0, 80)}」`)
      assert.equal(out.includes('这一轮已经连着几次写不进记忆了'), false, `策略入队不是写失败，不该出现熔断话术：「${out.slice(0, 80)}」`)
      assert.equal(out.includes('没写进去'), false, `策略入队不该报写失败：「${out.slice(0, 80)}」`)
    }
    // 第 4 条：连撞 3 条之后照样能入队——证明策略路径没有把次数记进 `failedWrites`
    //（记进去的话第 4 次会在工具入口被「这一轮已经连着几次写不进」直接拦住）。
    const fourth = '待沉淀丁：做梦轮只消化队列里的事实'
    const out4 = await runUserMemory(mem, { target: 'workspace', action: 'add', content: fourth })
    assert.ok(out4.includes('待沉淀队列'), `第 4 条 fact 应仍能入队，实际「${out4.slice(0, 80)}」`)
    assert.ok(out4.includes('队列现在 4 条'), `回话应报队列共 4 条，实际「${out4.slice(0, 80)}」`)
    assert.equal(out4.includes('这一轮已经连着几次写不进记忆了'), false, '第 4 条也不该被熔断话术挡住')
    const items = readPendingItems() ?? []
    assert.equal(items.length, 4, `队列应有 4 条，实际 ${String(items.length)} 条`)
    for (const text of [...texts, fourth]) assert.ok(items.some((item) => item.content === text), `队列里应有「${text}」`)
    const afterCount = entriesOf().length
    assert.equal(afterCount, baseline, `入队不该落盘：条目数 ${String(baseline)} → ${String(afterCount)}`)
    return `4 条 fact 全部入队（队列 4 条），记忆条目 ${String(baseline)}→${String(afterCount)} 条，回话无熔断话术`
  } finally {
    await mem.cleanup()
  }
})

// 17. feedback / remove / explicit 三条直写通道
await assertion(17, 'feedback / remove / explicit 三条直写通道：落盘成功、队列不增', async () => {
  clock.now += 3_600_000
  resetHome()
  const mem = await mountMemory({})
  assert.ok(mem.tool !== undefined, 'memory 插件没注册 memory 工具')
  let evidence = ''
  try {
    const entriesOf = () => mem.service.cells(workspace).flatMap((cell) => cell.entries)
    // 先入队一条 fact：给「队列不增」一个真实基数（也把 `.pending.json` 建出来）。
    const queued = await runUserMemory(mem, { target: 'workspace', action: 'add', content: '队列基数：这条 fact 应当留在队列里' })
    assert.ok(queued.includes('待沉淀队列'), `基数 fact 应入队，实际「${queued.slice(0, 80)}」`)
    const baselineQueue = pendingCount()
    assert.equal(baselineQueue, 1, `基数队列应为 1 条，实际 ${String(baselineQueue)} 条`)

    // 17a：feedback 直写。
    const feedbackText = '用户纠正过：所有回话都用中文'
    const fb = await runUserMemory(mem, { target: 'user', action: 'add', type: 'feedback', content: feedbackText })
    assert.ok(fb.includes('已更新'), `feedback 应直写成功，实际「${fb.slice(0, 80)}」`)
    assert.ok(entriesOf().some((entry) => entry.includes(feedbackText)), 'feedback 应真的落盘')
    assert.equal(pendingCount(), baselineQueue, `feedback 直写不该进队列，实际 ${String(pendingCount())} 条`)

    // 17b：remove 直写。种两条再删一条：`memory.ts:389-391` 不许一批把整格清空，
    // 所以留一条垫着才能真正走到「删除了」这条路径。
    const removable = '待删除的种子事实：用完就删'
    const keeper = '留下的种子事实：这条不动'
    const seeded = mem.service.write(
      [
        { target: 'workspace', action: 'add', content: removable },
        { target: 'workspace', action: 'add', content: keeper },
      ],
      workspace,
    )
    assert.equal(seeded.ok, true, `种子条目应写入成功，实际 ${JSON.stringify(seeded)}`)
    assert.ok(entriesOf().some((entry) => entry.includes(removable)), '待删的种子条目应先落在盘上')
    const removed = await runUserMemory(mem, { target: 'workspace', action: 'remove', old_text: removable })
    assert.ok(removed.includes('已更新'), `remove 应直写成功，实际「${removed.slice(0, 80)}」`)
    assert.equal(entriesOf().some((entry) => entry.includes(removable)), false, 'remove 应真的删掉条目')
    assert.ok(entriesOf().some((entry) => entry.includes(keeper)), '另一条不该被连带删掉')
    assert.equal(pendingCount(), baselineQueue, `remove 直写不该进队列，实际 ${String(pendingCount())} 条`)
    evidence = `feedback 落盘且队列 ${String(baselineQueue)} 条不变；remove 删掉条目且队列 ${String(baselineQueue)} 条不变`
  } finally {
    await mem.cleanup()
  }

  // 17c：explicit 直写。用户最后一句说了「记住」，这条 fact 必须直接落盘、不排队。
  resetHome()
  const explicitSessionId = 'probe-explicit-session'
  const explicitMessages = [{ role: 'user', content: '记住：发布前必须先跑 node scripts/check-core.mjs' }]
  const explicitText = '发布前必须先跑 node scripts/check-core.mjs'
  const explicit = await mountMemory({
    sessionId: explicitSessionId,
    messages: explicitMessages,
    sessions: { [explicitSessionId]: { meta: { id: explicitSessionId, cwd: workspace }, messages: explicitMessages } },
  })
  try {
    const out = await runUserMemory(explicit, { target: 'workspace', action: 'add', content: explicitText }, explicitSessionId)
    assert.ok(out.includes('已更新'), `explicit 轮的 fact 应直写成功，实际「${out.slice(0, 80)}」`)
    const landed = explicit.service.cells(workspace).flatMap((cell) => cell.entries)
    assert.ok(landed.some((entry) => entry.includes(explicitText)), 'explicit 直写应真的落盘')
    assert.equal(pendingCount(), 0, `explicit 直写不该进队列，实际 ${String(pendingCount())} 条`)
    return `${evidence}；explicit 落盘且队列 0 条`
  } finally {
    await explicit.cleanup()
  }
})

// 18. 队列三条硬约束（上限 200 / 同正文去重 / 30 天过期，memory-pending.ts:89-103）
await assertion(18, '队列三条硬约束：上限 200 淘汰最老、同正文去重留新、30 天过期剔除', async () => {
  clock.now += 3_600_000
  resetHome()
  const mem = await mountMemory({})
  assert.ok(mem.tool !== undefined, 'memory 插件没注册 memory 工具')
  try {
    const now = clock.now
    /** 走真工具入队一条，顺带把工作区目录与 `.pending.json` 建出来。 */
    const queueOne = async (text) => {
      const out = await runUserMemory(mem, { target: 'workspace', action: 'add', content: text })
      assert.ok(out.includes('待沉淀队列'), `这条 fact 应入队，实际「${out.slice(0, 80)}」`)
      return out
    }

    // 18a 上限 200：预置 205 条（p000 最老），再真入队一条 → 截到 200、淘汰最老 6 条。
    await queueOne('上限前置：先把队列文件建出来')
    const presets = []
    for (let index = 0; index < 205; index += 1) {
      presets.push(pendingItemOf(`p${String(index).padStart(3, '0')}`, `上限预置事实 ${String(index)}`, now - (205 - index) * 1000))
    }
    writePendingItems(presets)
    const capOut = await queueOne('上限之后新入队的一条')
    assert.ok(capOut.includes('队列现在 200 条'), `入队后回话应报 200 条，实际「${capOut.slice(0, 80)}」`)
    let items = readPendingItems() ?? []
    assert.equal(items.length, 200, `队列上限应为 200 条，实际 ${String(items.length)} 条`)
    assert.ok(items.some((item) => item.content === '上限之后新入队的一条'), '新入队的那条应在队列里')
    for (const id of ['p000', 'p001', 'p002', 'p003', 'p004', 'p005']) {
      assert.equal(items.some((item) => item.id === id), false, `最老的 ${id} 应被淘汰`)
    }
    assert.ok(items.some((item) => item.id === 'p006'), '保留边界上的 p006 应在')
    assert.ok(items.some((item) => item.id === 'p204'), '最新预置的 p204 应在')

    // 18b 同正文去重：预置两条正文相同、`at` 不同的条目，读回只剩较新那条。
    resetHome()
    await queueOne('去重前置：先把队列文件建出来')
    const dupNewerAt = now - 3_600_000
    writePendingItems([
      pendingItemOf('dup-old', '同一条正文：构建先跑 build', now - 7_200_000),
      pendingItemOf('dup-new', '同一条正文：构建先跑 build', dupNewerAt),
      pendingItemOf('keep-1', '另一条不相干的事实', now - 1000),
    ])
    await queueOne('去重检查之后再入队一条')
    items = readPendingItems() ?? []
    const dup = items.filter((item) => item.content === '同一条正文：构建先跑 build')
    assert.equal(dup.length, 1, `同正文去重后应剩 1 条，实际 ${String(dup.length)} 条`)
    assert.equal(dup[0].id, 'dup-new', `留下的应是较新的那条，实际 ${String(dup[0].id)}`)
    assert.equal(dup[0].at, dupNewerAt, `留下的条目 at 应是较新的时刻，实际 ${String(dup[0].at)}`)

    // 18c 30 天过期：预置一条 31 天前的，读回不含它。
    resetHome()
    await queueOne('过期前置：先把队列文件建出来')
    writePendingItems([
      pendingItemOf('stale-1', '31 天前的老事实：早该淘汰', now - 31 * 24 * 60 * 60 * 1000),
      pendingItemOf('fresh-1', '还在 30 天窗口内的事实', now - 86_400_000),
    ])
    const expiryOut = await queueOne('过期检查之后再入队一条')
    assert.ok(expiryOut.includes('队列现在 2 条'), `31 天前那条该被剔除后只剩 2 条，实际回话「${expiryOut.slice(0, 80)}」`)
    items = readPendingItems() ?? []
    assert.equal(items.some((item) => item.id === 'stale-1'), false, '31 天前的条目应被剔除')
    assert.equal(items.length, 2, `有效条目应只剩 2 条，实际 ${String(items.length)} 条`)
    return '上限 205+1→200（淘汰 p000..p005）；同正文 2→1 且留较新（dup-new）；31 天前条目读回已剔除'
  } finally {
    await mem.cleanup()
  }
})

// 19. 做梦端到端消化队列：命中条目落盘 + 出队，另一条留着，提示词含队列段且不泄露内部 id
await assertion(19, '做梦端到端消化队列：命中条目落盘并出队、另一条留着、提示词含队列段且不带内部 id', async () => {
  clock.now += 3_600_000
  resetHome()
  const mem = await mountMemory({})
  assert.ok(mem.tool !== undefined, 'memory 插件没注册 memory 工具')
  try {
    // 种子条目：runner.ts:201-206 在「一条记忆都没有、队列也空」时直接 skipped，
    // 给一条真记忆让这一轮真的跑起来。
    const seedText = '做梦种子：构建先跑 pnpm run build'
    const seeded = mem.service.write([{ target: 'workspace', action: 'add', content: seedText }], workspace)
    assert.equal(seeded.ok, true, `种子条目应写入成功，实际 ${JSON.stringify(seeded)}`)
    // 用真主回合入队两条，拿到真 id 与真正文（比手写条目更贴近线上形状）。
    const first = '队列条目一：发布前先跑全量门禁'
    const second = '队列条目二：迁移脚本只从 dev 分支执行'
    await runUserMemory(mem, { target: 'workspace', action: 'add', content: first })
    await runUserMemory(mem, { target: 'workspace', action: 'add', content: second })
    const queued = readPendingItems() ?? []
    assert.equal(queued.length, 2, `预置队列应有 2 条，实际 ${String(queued.length)} 条`)
    const firstItem = queued.find((item) => item.content === first)
    const secondItem = queued.find((item) => item.content === second)
    assert.ok(firstItem !== undefined && secondItem !== undefined, '两条队列条目都应能按正文找到')

    // 起一轮真做梦：模型调 memory 的 add，`content` 用队列里第一条的正文原文、target 一致。
    const handle = await mountDream({
      behavior: toolThenFinal('call-consume', 'memory', JSON.stringify({ target: 'workspace', action: 'add', content: first })),
      tools: [mem.tool, ...createTools().filter((tool) => tool.name !== 'memory')],
      memoryService: mem.service,
    })
    try {
      await triggerIdle(handle)
      const record = await waitDreamRecord()
      await waitDreamFile(record)
      assert.equal(record.outcome, 'done', `这一轮应记 done，实际 ${String(record.outcome)}`)
      // ① 命中的那条真落盘进记忆。
      const entries = mem.service.cells(workspace).flatMap((cell) => cell.entries)
      assert.ok(entries.some((entry) => entry.includes(first)), `队列条目一应真的落盘，实际 ${JSON.stringify(entries)}`)
      // ② 队列里它被删掉、另一条仍在。
      const after = readPendingItems() ?? []
      assert.equal(after.length, 1, `消化一条后队列应剩 1 条，实际 ${String(after.length)} 条`)
      assert.equal(after[0]?.content, second, `剩下的应是队列条目二，实际「${String(after[0]?.content)}」`)
      assert.equal(after.some((item) => item.id === firstItem.id), false, '被消化的条目 id 不该还在队列里')
      // ③ 系统提示里有【待沉淀队列】段与两条正文，且不出现内部 id。
      const system = handle.llm.calls[0]?.request?.messages?.[0]
      assert.ok(system !== undefined, '模型侧一次请求都没收到')
      const prompt = typeof system.content === 'string' ? system.content : JSON.stringify(system.content)
      assert.ok(prompt.includes('【待沉淀队列】'), '系统提示应带【待沉淀队列】段')
      assert.ok(prompt.includes(first), '系统提示应带队列条目一的正文')
      assert.ok(prompt.includes(second), '系统提示应带队列条目二的正文')
      assert.equal(prompt.includes(firstItem.id), false, `系统提示不该带队列内部 id ${firstItem.id}`)
      assert.equal(prompt.includes(secondItem.id), false, `系统提示不该带队列内部 id ${secondItem.id}`)
      return `「${first}」落盘并从队列删掉（剩 1 条「${second}」）；提示词含【待沉淀队列】+两条正文、不含 id ${firstItem.id}/${secondItem.id}`
    } finally {
      await handle.cleanup()
    }
  } finally {
    await mem.cleanup()
  }
})

// 20. 自动复盘默认关（memory.ts:110-111），显式开 true 后节拍器能触发
await assertion(20, '复盘默认关：配置读出 false、满轮数不起复盘；显式开 true 后能触发', async () => {
  clock.now += 3_600_000
  resetHome()
  const reviewMessages = [{ role: 'user', content: '这个仓库的构建命令是什么，帮我确认一下' }]
  // 默认配置（不写 reviewEnabled）：配置读出来是 false，且轮数满了也不起复盘。
  const off = await mountMemory({ config: { reviewEveryTurns: 1 }, messages: reviewMessages })
  try {
    const configOf = off.service.config()
    assert.equal(configOf.reviewEnabled, false, `默认配置的 reviewEnabled 应为 false，实际 ${String(configOf.reviewEnabled)}`)
    for (let turn = 0; turn < 3; turn += 1) off.bus.emit('dsc/turn-end', 'completed')
    assert.equal(off.followups.length, 0, `复盘默认关时满轮数也不该起复盘轮，实际起了 ${String(off.followups.length)} 次`)
  } finally {
    await off.cleanup()
  }

  // 显式开 true：同一个节拍器能把复盘轮叫起来（证明上一条 0 是配置关的，不是接线断了）。
  resetHome()
  const on = await mountMemory({ config: { reviewEnabled: true, reviewEveryTurns: 1 }, messages: reviewMessages })
  try {
    assert.equal(on.service.config().reviewEnabled, true, '显式开 true 后配置应读回 true')
    on.bus.emit('dsc/turn-end', 'completed')
    assert.equal(on.followups.length, 1, `显式开 true 后满一轮应起 1 次复盘，实际 ${String(on.followups.length)} 次`)
    const reviewPrompt = String(on.followups[0]?.[0] ?? '')
    assert.ok(reviewPrompt.includes('【记忆复盘】'), `复盘提示应以【记忆复盘】开头，实际「${reviewPrompt.slice(0, 60)}」`)
    return '默认 reviewEnabled=false 且 3 轮 0 次复盘；显式 true + reviewEveryTurns=1 时 1 轮起 1 次「【记忆复盘】」'
  } finally {
    await on.cleanup()
  }
})

/* ────────────────────────────────────────────────────────────────────────────
 * 八、收口
 * ──────────────────────────────────────────────────────────────────────────── */

const total = passed + failures.length
// 最后一行的「通过 N 失败 M」是门禁外的注释；真正的判据是退出码（见 `_check-runner.mjs`）。
console.log(`通过 ${String(passed)} 失败 ${String(failures.length)}`)
if (failures.length > 0) {
  console.log(`（共 ${String(total)} 条断言，失败明细见上面的 FAIL 行）`)
}

realClearTimeout(watchdog)
cleanupAll()
process.exit(failures.length === 0 ? 0 : 1)
