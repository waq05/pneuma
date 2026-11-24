/**
 * `handlers.ts` 的单元测试工具：假 deps、装载编译产物、冲刷微任务。
 *
 * 为什么单独一份：反向请求（审批 / 提问）与三条通知都要造同一套假 deps，
 * 两份用例各写一遍「造一张卡、发一个事件、收一串通知」迟早漂移。
 *
 * **为什么 import 编译产物 S 而不是 `src/**\/*.ts`**：试过，两条都堵死。
 *   1. Node 24 的类型剥离是「只删类型」，`handlers.ts` 里 `class BridgeError` 用了构造器
 *      参数属性（`readonly code: number`），这不是可删语法，直接 import .ts 会抛
 *      `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`；
 *   2. `handlers.ts` 写的是 `import ... from './session-map.js'`（编译后的相对路径），
 *      源码目录里没有 `.js`，解析当场失败。
 * 这也与包级测试闸的口径一致（`scripts/package-tests.mjs:13`：测试 import 的是 lib/，
 * 跑之前先 `pnpm run build`）。
 *
 * 假 deps 的边界：只实现 `handlers.ts` 真的会调的那几个方法，**不求形状完整**。
 * 少实现一个方法就会在调用处直接抛 TypeError，比「悄悄返回 undefined」更容易发现。
 *
 * @module @pneuma/dsh-sdk-bridge/tests/handlers-harness
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { repoRoot } from './_bridge-harness.mjs'

/**
 * 编译产物目录：`lib/packages/dsh-sdk-bridge/`。
 *
 * @returns {string} 绝对路径（不保证存在）。
 */
export function bridgeLibDir() {
  return join(repoRoot(), 'lib', 'packages', 'dsh-sdk-bridge')
}

/**
 * 装载 `createHandlers` 与 `createSessionMap`。
 *
 * @returns {Promise<{ createHandlers: Function, createSessionMap: Function, files: string[] }>}
 * @throws {Error} 编译产物缺失（提示先 `pnpm run build`）。
 */
export async function loadBridgeModules() {
  const handlersFile = join(bridgeLibDir(), 'handlers.js')
  const mapFile = join(bridgeLibDir(), 'session-map.js')
  const files = [handlersFile, mapFile]
  for (const file of files) {
    if (!existsSync(file)) {
      throw new Error(
        `缺少编译产物 ${file}：包级测试 import 的是 lib/ 下的编译结果，先跑 pnpm run build`,
      )
    }
  }
  const handlers = await import(pathToFileURL(handlersFile).href)
  const sessionMap = await import(pathToFileURL(mapFile).href)
  return { createHandlers: handlers.createHandlers, createSessionMap: sessionMap.createSessionMap, files }
}

/**
 * 装载传输层的 `createTransport`（协议层用例用）。
 *
 * @returns {Promise<Function>} `createTransport`。
 * @throws {Error} 编译产物缺失（提示先 `pnpm run build`）。
 */
export async function loadProtocolModule() {
  const file = join(bridgeLibDir(), 'protocol.js')
  if (!existsSync(file)) {
    throw new Error(`缺少编译产物 ${file}：包级测试 import 的是 lib/ 下的编译结果，先跑 pnpm run build`)
  }
  const module = await import(pathToFileURL(file).href)
  return module.createTransport
}

/** 让已经排好的 Promise 回调全部跑完（一次宏任务足够冲干净这串微任务）。 */
export function flush() {
  return new Promise((done) => setImmediate(done))
}

/**
 * 造一份假 deps，并把「记下来的东西」原样交出去供断言。
 *
 * @param {Function} createSessionMap `session-map.ts` 的工厂（用真的，别造假 Map）。
 * @param {object} [options] 会话口径与初始快照。
 * @param {string} [options.sessionId] 客户端给的 DSH 会话 id，缺省 `s1`。
 * @param {string} [options.sessionPath] 会话 jsonl 路径，缺省 `/fake/session-s1.jsonl`。
 * @param {string} [options.metaId] numa 的 `meta.id`，缺省 `meta-s1`。
 * @param {string} [options.cwd] 工作目录，缺省 `/fake/work`。
 * @param {boolean} [options.bind] 是否预先绑好会话映射，缺省 true。
 * @param {Array<object>} [options.entries] `session.event` 的初始快照条目。
 * @returns {object} 见文件末尾的返回对象注释。
 */
export function createFakeDeps(createSessionMap, options = {}) {
  const sessionId = options.sessionId ?? 's1'
  const sessionPath = options.sessionPath ?? '/fake/session-s1.jsonl'
  const metaId = options.metaId ?? 'meta-s1'
  const cwd = options.cwd ?? '/fake/work'

  const sessions = createSessionMap()
  if (options.bind !== false) sessions.bind(sessionId, sessionPath)

  const notifications = []
  const replies = []
  const errors = []
  const requests = []
  const approvalAnswers = []
  const questionAnswers = []

  const turnEndListeners = []
  const agentStatusListeners = []
  const changedListeners = []
  const transcriptListeners = []

  let entries = options.entries ?? []
  let approvalCard = null
  let questionCard = null

  /**
   * 造一根「订阅 → 退订」线：cordis 与 transcript 都是这个形状。
   *
   * @param {Function[]} list 监听器数组。
   * @returns {Function} subscribe(listener) → off()
   */
  const subscription = (list) => (listener) => {
    list.push(listener)
    return () => {
      const at = list.indexOf(listener)
      if (at >= 0) list.splice(at, 1)
    }
  }

  /** 广播给一份拷贝：监听器自己退订时不能把这一轮遍历搅乱。 */
  const broadcast = (list, ...args) => {
    for (const listener of [...list]) listener(...args)
  }

  const deps = {
    /** `ctx.agent`：只记「投递了什么」用不上，这里留空实现。 */
    agent: {
      followup() {},
    },
    /** `ctx.session`：`current()` 是投递与读 cwd 的唯一来源。 */
    session: {
      async open() {},
      current() {
        return { filePath: sessionPath, meta: { id: metaId, cwd } }
      },
    },
    compact: {
      async run() {},
    },
    /** `ctx.transcript`：快照由用例用 `setEntries` 摆好，`touchTranscript()` 触发回调。 */
    transcript: {
      subscribe: subscription(transcriptListeners),
      getSnapshot() {
        return { entries }
      },
    },
    /** `ctx.approval`：卡由 `setApprovalCard` 摆，结论记进 `approvalAnswers`。 */
    approval: {
      pendingView() {
        return approvalCard
      },
      answer(value) {
        approvalAnswers.push(value)
      },
    },
    /** `ctx.ask`：同上，答案记进 `questionAnswers`。 */
    ask: {
      pendingQuestion() {
        return questionCard
      },
      answerQuestion(value) {
        questionAnswers.push(value)
      },
    },
    events: {
      onTurnEnd: subscription(turnEndListeners),
      onAgentStatus: subscription(agentStatusListeners),
      onChanged: subscription(changedListeners),
    },
    sessions,
    replyResult(id, result) {
      replies.push({ id, result })
    },
    replyError(id, code, message) {
      errors.push({ id, code, message })
    },
    notify(method, params) {
      notifications.push({ method, params })
    },
    /**
     * 反向请求：记下 method / params，并把 resolve / reject 交出去。
     *
     * 为什么不在这里「直接回一个答案」：审批与提问的用例要验的是**客户端回什么
     * 之后 handler 做了什么**，所以必须由用例决定什么时候、用什么值结算。
     */
    request(method, params) {
      const entry = { method, params, resolve: null, reject: null }
      requests.push(entry)
      return new Promise((resolve, reject) => {
        entry.resolve = resolve
        entry.reject = reject
      })
    },
    shutdown() {},
  }

  return {
    deps,
    sessions,
    /** 所有 `notify` 调用，按时间顺序。 */
    notifications,
    replies,
    errors,
    /** 所有反向请求，按时间顺序。 */
    requests,
    approvalAnswers,
    questionAnswers,
    setApprovalCard(card) {
      approvalCard = card
    },
    setQuestionCard(card) {
      questionCard = card
    },
    setEntries(next) {
      entries = next
    },
    touchTranscript() {
      broadcast(transcriptListeners)
    },
    /**
     * 发一轮结束事件。
     *
     * @param {string} reason `completed` / `aborted` / `error`。
     * @param {{ sessionId?: string, sessionPath?: string }} [signal] 归属；缺省是本会话。
     */
    emitTurnEnd(reason, signal = {}) {
      broadcast(turnEndListeners, reason, {
        sessionId: signal.sessionId ?? metaId,
        sessionPath: signal.sessionPath ?? sessionPath,
      })
    },
    /** 发一条跨界运行状态；缺省是本会话。 */
    emitAgentStatus(payload) {
      broadcast(agentStatusListeners, {
        sessionId: payload.sessionId ?? metaId,
        path: payload.path ?? sessionPath,
        state: payload.state,
      })
    },
    emitChanged() {
      broadcast(changedListeners)
    },
    /** 结算第 index 条反向请求（按请求顺序）。 */
    resolveRequest(index, value) {
      const entry = requests[index]
      if (entry === undefined) throw new Error(`没有第 ${String(index)} 条反向请求（共 ${String(requests.length)} 条）`)
      entry.resolve(value)
    },
    /** 让第 index 条反向请求以错误落地。 */
    rejectRequest(index, error) {
      const entry = requests[index]
      if (entry === undefined) throw new Error(`没有第 ${String(index)} 条反向请求（共 ${String(requests.length)} 条）`)
      entry.reject(error instanceof Error ? error : new Error(String(error)))
    },
    /** 只取某一类通知。 */
    notificationsOf(method) {
      return notifications.filter((item) => item.method === method)
    },
    /** 记下最近一次投递的 messageId（`session.query.completed` 的 commandId 取它）。 */
    setMessageId(value) {
      sessions.rememberMessageId(sessionId, value)
    },
    /** 本会话的标识，省得每个用例各写一遍。 */
    sessionId,
    sessionPath,
  }
}
