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
 * 一个真实存在的目录。
 *
 * `initialize.cwd` 现在会被校验（必须是绝对路径下的现存目录），用例不能再拿
 * `'/fake/work'` 当工作目录——那会被判成 `-32602`。会话 `meta.cwd` 仍可写假的，
 * 那是 `session.current()` 的返回值，不参与目录校验。
 */
export const realCwd = repoRoot()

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
  /**
   * 四条命令与 initialize 落地的记录：
   *   - `modelCalls` / `effortCalls`：`ctx.llm.setModel` / `setEffort` 真的被调了什么；
   *   - `modeCalls`：`ctx.mode.setMode` 的档位；
   *   - `presetCalls`：`ctx.permissionPresets.use` 的名字；
   *   - `goalActions` / `goalCreates` / `goalEdits`：`/goal` 三条分支各自落到哪个口子；
   *   - `openedArgs`：`ctx.session.open` 收到的参数（验 initialize.cwd 有没有用上）。
   */
  const modelCalls = []
  const effortCalls = []
  const outputCapCalls = []
  const modeCalls = []
  const presetCalls = []
  const goalActions = []
  const goalCreates = []
  const goalEdits = []
  const goalPersists = []
  const openedArgs = []
  /** 投递记录：`{ text, images, sessionId }`（验命令有没有把正文投出去）。 */
  const followups = []
  /** `agent.isRunning()` 的调用记录（路径）。 */
  const isRunningCalls = []
  /**
   * 假 `agent.isRunning` 的返回值：`session/wait` 的唯一判据。
   *
   * 默认 false（空闲）；用例要模拟「在跑」就 `setAgentRunning(true)`，跑完再置回 false。
   */
  let agentRunning = options.agentRunning ?? false
  /** `compact.run()` 被调的次数。 */
  let compactRuns = 0

  const turnEndListeners = []
  const agentStatusListeners = []
  const changedListeners = []
  const noticeListeners = []
  const transcriptListeners = []
  const subagentStartedListeners = []
  const subagentEndedListeners = []

  let entries = options.entries ?? []
  let approvalCard = null
  let questionCard = null
  let currentCwd = cwd

  /** 假 `ctx.llm` 的状态：当前路由、可选模型清单、被要求在哪个档位上失败。 */
  const llmState = {
    provider: options.provider ?? 'fake-provider',
    model: options.model ?? 'fake-model',
    choices: options.modelChoices ?? [
      {
        provider: 'fake-provider',
        model: 'fake-model',
        thinkingLevels: ['off', 'low', 'high', 'max'],
      },
      { provider: 'fake-provider', model: 'second-model', thinkingLevels: [] },
    ],
    /** 非 null 时 `setEffort` 抛这个错误（模拟「这个模型没这一档」）。 */
    effortError: options.effortError ?? null,
  }

  /** 假 `ctx.mode` 的状态：当前档与可切清单。 */
  const modeState = {
    current: 'build',
    options: options.modeOptions ?? [
      { id: 'build', label: '执行', hint: '放手干活' },
      { id: 'plan', label: '计划', hint: '先出计划等批准' },
    ],
  }

  /** 假 `ctx.permissionPresets` 的状态。 */
  const presetState = {
    options: options.presetOptions ?? [
      { name: 'safe', label: '安全' },
      { name: 'full-access', label: '完全访问' },
    ],
    notice: options.presetNotice ?? '权限预设切到「{name}」',
    error: options.presetError ?? null,
  }

  /** 假 `ctx.goal` 的状态。 */
  const goalState = {
    view: options.goalView ?? null,
    snapshot: null,
    createError: options.goalCreateError ?? null,
    editError: options.goalEditError ?? null,
    actionError: options.goalActionError ?? null,
  }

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
    /** `ctx.agent`：记下投递了什么；`turnEndOnFollowup` 时投递当拍就发 turn-end。 */
    agent: {
      followup(text, images, sessionId) {
        followups.push({ text, images, sessionId })
        // 模拟最刁钻的时序：命令的输入刚入队，这一轮就结束了（turn-end 落在
        // `deliver()` 里面）。用来钉「pendingCommandId 必须先记再投递」。
        if (options.turnEndOnFollowup === true) {
          broadcast(turnEndListeners, 'completed', { sessionId: metaId, sessionPath })
        }
      },
      /** `session/wait` 唯一依据：按用例摆好的 `agentRunning` 返回。 */
      isRunning(filePath) {
        isRunningCalls.push(filePath)
        return typeof agentRunning === 'function' ? agentRunning(filePath) : agentRunning
      },
    },
    /** `ctx.session`：`current()` 是投递与读 cwd 的唯一来源；`open` 记下参数。 */
    session: {
      async open(filePath, cwd) {
        openedArgs.push({ filePath, cwd })
        if (cwd !== undefined) currentCwd = cwd
      },
      current() {
        return { filePath: sessionPath, meta: { id: metaId, cwd: currentCwd } }
      },
    },
    compact: {
      async run() {
        compactRuns += 1
      },
    },
    /** `ctx.llm`：initialize 的 provider / model / effort 落到这里，调用全记下来。 */
    llm: {
      get provider() {
        return llmState.provider
      },
      get model() {
        return llmState.model
      },
      listModels() {
        return llmState.choices
      },
      setModel(provider, model) {
        llmState.provider = provider
        llmState.model = model
        modelCalls.push({ provider, model })
      },
      setEffort(effort, quiet) {
        effortCalls.push({ effort, quiet })
        if (llmState.effortError !== null) throw new Error(llmState.effortError)
      },
      setOutputCap(maxTokens) {
        outputCapCalls.push(maxTokens)
      },
    },
    /** `ctx.mode`：`/plan` 切档位；`setMode` 与真插件一样发一句 notice。 */
    mode: {
      surface() {
        return { current: modeState.current, options: modeState.options }
      },
      setMode(next) {
        modeState.current = next
        modeCalls.push(next)
        const option = modeState.options.find((item) => item.id === next)
        broadcast(noticeListeners, `协作模式切换为「${option?.label ?? next}」，副档位：${next}`)
      },
    },
    /** `ctx.permissionPresets`：`/permission <preset>` 走 `use()`。 */
    permissionPresets: {
      surface() {
        return { options: presetState.options }
      },
      use(name) {
        presetCalls.push(name)
        if (presetState.error !== null) throw new Error(presetState.error)
        if (!presetState.options.some((item) => item.name === name)) {
          throw new Error(`没有名为「${name}」的权限预设`)
        }
        const notice = presetState.notice.replaceAll('{name}', name)
        broadcast(noticeListeners, notice)
        return notice
      },
    },
    /** `ctx.goal`：`/goal` 三条分支各自记到自己的数组。 */
    goal: {
      goalView() {
        return goalState.view
      },
      get goals() {
        return {
          get snapshot() {
            return goalState.snapshot
          },
          create(objective, maxRounds) {
            goalCreates.push({ objective, maxRounds })
            if (goalState.createError !== null) return { ok: false, error: goalState.createError }
            goalState.snapshot = { objective, maxRounds: maxRounds ?? 20 }
            return { ok: true, snapshot: goalState.snapshot }
          },
          editByUser(patch) {
            goalEdits.push(patch)
            if (goalState.editError !== null) return { ok: false, error: goalState.editError }
            goalState.snapshot = { objective: patch.objective, maxRounds: 20 }
            return { ok: true, snapshot: goalState.snapshot }
          },
        }
      },
      goalAction(action) {
        goalActions.push(action)
        if (goalState.actionError !== null) return { ok: false, error: goalState.actionError }
        // 与真插件一致：清空之后快照是 null（`persist()` 要能把这条 null 写回日志）。
        if (action === 'clear') goalState.snapshot = null
        // 也与真插件一致：goalAction 内部自己落一次盘。桥**不该**再调一次 persist()，
        // 否则一次 /goal clear 会写出两条相同的 payload:null（假件替真插件记这本账）。
        goalPersists.push(goalState.snapshot)
        broadcast(noticeListeners, `目标：${action === 'pause' ? '已暂停' : action === 'resume' ? '已继续' : '已清空'}`)
        return { ok: true }
      },
      persist() {
        goalPersists.push(goalState.snapshot)
      },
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
      onNotice: subscription(noticeListeners),
      onSubagentStarted: subscription(subagentStartedListeners),
      onSubagentEnded: subscription(subagentEndedListeners),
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
    modelCalls,
    effortCalls,
    outputCapCalls,
    modeCalls,
    presetCalls,
    goalActions,
    goalCreates,
    goalEdits,
    goalPersists,
    openedArgs,
    followups,
    isRunningCalls,
    /** 摆 `agent.isRunning()` 的返回值（true = 会话在跑回合）。 */
    setAgentRunning(next) {
      agentRunning = next
    },
    /** `compact.run()` 被调了几次。 */
    compactRunCount: () => compactRuns,
    setApprovalCard(card) {
      approvalCard = card
    },
    setQuestionCard(card) {
      questionCard = card
    },
    setEntries(next) {
      entries = next
    },
    /** 改当前会话的 cwd（`session/working-directory/*` 用例要一个真实存在的目录）。 */
    setCwd(next) {
      currentCwd = next
    },
    /** 改 `ctx.llm` 的可选模型清单（验 initialize 的端点 / 模型校验）。 */
    setModelChoices(choices) {
      llmState.choices = choices
    },
    /** 让 `setEffort` 抛错（模拟「当前模型没有这一档」）。 */
    setEffortError(message) {
      llmState.effortError = message
    },
    /** 改 `/goal` 无参时要显示的当前目标。 */
    setGoalView(view) {
      goalState.view = view
    },
    touchTranscript() {
      broadcast(transcriptListeners)
    },
    /** 手动发一条 `dsc/notice`（模拟插件自己喊话）。 */
    emitNotice(text, kind, sessionPath) {
      broadcast(noticeListeners, text, kind, sessionPath)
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
    /** 发一条「新派了子代理」的宿主事件（验 `subagent.started` 的帧形状）。 */
    emitSubagentStarted(payload) {
      broadcast(subagentStartedListeners, payload)
    },
    /** 发一条「子代理 run 结束」的宿主事件（验 `subagent.finished` 的帧形状）。 */
    emitSubagentEnded(payload) {
      broadcast(subagentEndedListeners, payload)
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
    /** 本会话的标识，省得每个用例各写一遍。 */
    sessionId,
    sessionPath,
  }
}
