/**
 * @pneuma/dsh-sdk-bridge 的反向请求单元测试：审批卡与提问卡。
 *
 * 这一层不走进程、不碰模型：`createHandlers(deps)` 本来就收注入（`handlers.ts:223`
 * 的 `HandlerDeps`），把 `approval` / `ask` / `events` / `request` 全换成假的，
 * 就能直接验「客户端声明能力之后，bridge 到底发出了什么、回填了什么」。
 *
 * 钉住的线（每条对应一次真会出事的回归）：
 *   1. 没声明 `initialize.approvalRequests === true` 时，`awaiting-approval` **不抢**宿主界面
 *      的应答链（一张卡被两边同时答，答案会互相盖掉）；
 *   2. 声明了且 `pendingView()` 有卡：发出 `approval/request`，params 与卡一致；
 *   3. 同一张卡重复触发只发一次（按卡 id 去重），换一张卡照常发；
 *   4. 三档结论映射：`allowed-once → allow-once`、`rejected → reject`、`cancelled → reject`，
 *      认不出的值一律按拒（绝不默认放行）；
 *   5. 没声明 `capabilities.userQuestions === true` 时，有提问卡也不发 `user-question/ask`；
 *   6. 声明了：`questions` 数组与卡上题目逐项对得上（含老会话只有单题字段时的退化）；
 *   7. `{answers:[…]}` 逐题回填成字符串，`{cancelled:true}` 一题都不回填；
 *   8. 多题按题序逐题回填（第 1 次 `answerQuestion` 解决第 1 题）；
 *   9. 协议层：客户端回来的响应帧按 id 结算给 `request()`，陌生 id 忽略，error 帧 reject，
 *      dispose 时挂起的反向请求不永挂；
 *  10. `user-question.cancelled`：卡在 numa 侧消失时发一次 `{requestId, sessionId}`，
 *      应答先到绝不发，卸载之后也不发。
 *
 * 编译产物依赖：import 的是 `lib/packages/dsh-sdk-bridge/*.js`（理由见
 * `tests/_handlers-harness.mjs` 的文件头），跑之前先 `pnpm run build`。
 *
 * 运行：
 *   node src/packages/dsh-sdk-bridge/tests/reverse.test.mjs
 *
 * @module @pneuma/dsh-sdk-bridge/tests/reverse
 */
import { PassThrough } from 'node:stream'

import { createFakeDeps, flush, loadBridgeModules, loadProtocolModule, realCwd } from './_handlers-harness.mjs'

const startedAt = Date.now()

let total = 0
let passed = 0
let failed = 0

/**
 * 记一条断言。不抛错，让后面的用例继续跑完，FAIL 才看得全。
 *
 * @param {string} name 断言名（一句话说清「该发生什么」）。
 * @param {boolean} ok 成立与否。
 * @param {string} [detail] 失败时的现场。
 */
function check(name, ok, detail = '') {
  total += 1
  if (ok) {
    passed += 1
    console.log(`  PASS  ${name}`)
  } else {
    failed += 1
    console.log(`  FAIL  ${name}${detail === '' ? '' : ` — ${detail}`}`)
  }
}

/** 提示里贴现场用，别把整轮输出刷爆。 */
function clip(text, max = 320) {
  const oneLine = String(text).split('\n').join(' ⏎ ')
  return oneLine.length <= max ? oneLine : `${oneLine.slice(0, max)}…`
}

/** `{}`：空对象，不是 null、不是数组。 */
function isEmptyObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 0
}

/** 打印汇总并按失败数定退出码。 */
function summarize() {
  const seconds = ((Date.now() - startedAt) / 1000).toFixed(1)
  console.log(`\n通过 ${String(passed)}，失败 ${String(failed)}（共 ${String(total)} 条断言，${seconds}s）`)
  process.exit(failed === 0 ? 0 : 1)
}

console.log('@pneuma/dsh-sdk-bridge 反向请求：审批卡与提问卡（假 deps，不起进程）')

// ── 装载 ─────────────────────────────────────────────────────────────────────

let createHandlers = null
let createSessionMap = null
let createTransport = null
let loadError = ''

try {
  const modules = await loadBridgeModules()
  createHandlers = modules.createHandlers
  createSessionMap = modules.createSessionMap
  createTransport = await loadProtocolModule()
} catch (error) {
  loadError = error instanceof Error ? error.message : String(error)
}

check('编译产物可装载（handlers / session-map / protocol）', createHandlers !== null && createSessionMap !== null && createTransport !== null, loadError)

if (createHandlers === null || createSessionMap === null || createTransport === null) {
  summarize()
}

/** 造一张审批卡（只带 handler 真的会读的三个字段，`handlers.ts:96-100`）。 */
function approvalCard(overrides = {}) {
  return { id: 'card-1', toolName: 'write', reason: '要写 /etc/hosts（在工作区之外）', ...overrides }
}

/** 造一张两题的提问卡（`contract/task.ts:226-236` 的形状）。 */
function twoQuestionCard(overrides = {}) {
  return {
    id: 'ask-1',
    question: '选哪个方案？',
    header: '方案',
    options: [{ label: 'A' }, { label: 'B' }],
    multiSelect: false,
    allowFreeText: true,
    questions: [
      {
        question: '选哪个方案？',
        header: '方案',
        options: [{ label: 'A', description: '方案 A 的说明' }, { label: 'B' }],
        multiSelect: false,
        allowFreeText: true,
      },
      {
        question: '还要注意什么？',
        options: [{ label: '性能' }, { label: '可读性' }],
        multiSelect: true,
        allowFreeText: false,
      },
    ],
    ...overrides,
  }
}

// ── 1. 没声明审批能力：不发 approval/request ──────────────────────────────────

console.log('\n[1] initialize 没声明 approvalRequests：不接管审批卡')
{
  const h = createFakeDeps(createSessionMap)
  const handlers = createHandlers(h.deps)
  try {
    h.setApprovalCard(approvalCard())
    // 三种「不是 true」的写法：缺省、显式 false、字符串 'true'（`handlers.ts:519` 只认 === true）。
    for (const [label, params] of [
      ['缺省', {}],
      ['显式 false', { approvalRequests: false }],
      ["字符串 'true'", { approvalRequests: 'true' }],
    ]) {
      handlers.handle('initialize', { cwd: realCwd, provider: 'fake-provider', model: 'fake-model', ...params }, 1)
      h.emitAgentStatus({ state: 'awaiting-approval' })
      await flush()
      check(`approvalRequests ${label}：不发 approval/request`, h.requests.length === 0, `实际发了 ${String(h.requests.length)} 条`)
    }
    check(
      '但仍照常发 session.status（状态本身要通知客户端）',
      h.notificationsOf('session.status').length === 3,
      clip(JSON.stringify(h.notifications)),
    )
  } finally {
    handlers.dispose()
  }
}

// ── 2. 声明了且有卡：发请求，params 与卡一致 ─────────────────────────────────

console.log('\n[2] 声明 approvalRequests 且有卡：发出 approval/request')
{
  const h = createFakeDeps(createSessionMap)
  const handlers = createHandlers(h.deps)
  try {
    handlers.handle('initialize', { cwd: realCwd, provider: 'fake-provider', model: 'fake-model', approvalRequests: true }, 1)
    h.setApprovalCard(approvalCard())
    h.emitAgentStatus({ state: 'awaiting-approval' })
    await flush()

    check('发出且只发出一条反向请求', h.requests.length === 1, `实际 ${String(h.requests.length)} 条`)
    const request = h.requests[0]
    check('method 是 approval/request', request?.method === 'approval/request', String(request?.method))
    check('params.sessionId 是绑定的那条会话', request?.params?.sessionId === h.sessionId, clip(JSON.stringify(request?.params)))
    check('params.toolName 与卡一致', request?.params?.toolName === 'write', clip(JSON.stringify(request?.params)))
    check(
      'params.reason 与卡逐字一致',
      request?.params?.reason === '要写 /etc/hosts（在工作区之外）',
      clip(JSON.stringify(request?.params)),
    )
    check(
      'pendingView() 为 null（不是审批卡）时什么都不发',
      await (async () => {
        h.setApprovalCard(null)
        h.emitAgentStatus({ state: 'awaiting-approval' })
        await flush()
        return h.requests.length === 1
      })(),
      `实际 ${String(h.requests.length)} 条`,
    )
  } finally {
    handlers.dispose()
  }
}

// ── 3. 同一张卡重复触发只发一次 ──────────────────────────────────────────────

console.log('\n[3] 去重：同一张卡只问一次，换一张卡照常发')
{
  const h = createFakeDeps(createSessionMap)
  const handlers = createHandlers(h.deps)
  try {
    handlers.handle('initialize', { cwd: realCwd, provider: 'fake-provider', model: 'fake-model', approvalRequests: true }, 1)
    h.setApprovalCard(approvalCard())
    h.emitAgentStatus({ state: 'awaiting-approval' })
    await flush()
    h.emitAgentStatus({ state: 'awaiting-approval' })
    await flush()
    check('连续两次 awaiting-approval 只发一次', h.requests.length === 1, `实际 ${String(h.requests.length)} 条`)

    h.emitAgentStatus({ state: 'awaiting-approval' })
    await flush()
    check('第三次也不重复发', h.requests.length === 1, `实际 ${String(h.requests.length)} 条`)

    h.setApprovalCard(approvalCard({ id: 'card-2', toolName: 'bash', reason: '要跑 rm -rf' }))
    h.emitAgentStatus({ state: 'awaiting-approval' })
    await flush()
    check('换一张新卡（新 id）照常发', h.requests.length === 2, `实际 ${String(h.requests.length)} 条`)
    check(
      '第二条请求带的是新卡的 toolName',
      h.requests[1]?.params?.toolName === 'bash',
      clip(JSON.stringify(h.requests[1]?.params)),
    )
  } finally {
    handlers.dispose()
  }
}

// ── 4. 三档结论的映射 ────────────────────────────────────────────────────────

console.log('\n[4] 客户端结论回填：allowed-once / rejected / cancelled')
{
  const cases = [
    { outcome: 'allowed-once', expect: 'allow-once', label: 'allowed-once → allow-once' },
    { outcome: 'rejected', expect: 'reject', label: 'rejected → reject' },
    { outcome: 'cancelled', expect: 'reject', label: 'cancelled → reject（取消不叫放行）' },
    { outcome: 'whatever', expect: 'reject', label: '认不出的值 → reject（绝不默认放行）' },
  ]
  for (const item of cases) {
    const h = createFakeDeps(createSessionMap)
    const handlers = createHandlers(h.deps)
    try {
      handlers.handle('initialize', { cwd: realCwd, provider: 'fake-provider', model: 'fake-model', approvalRequests: true }, 1)
      h.setApprovalCard(approvalCard())
      h.emitAgentStatus({ state: 'awaiting-approval' })
      await flush()
      h.resolveRequest(0, { outcome: item.outcome })
      await flush()
      check(
        item.label,
        h.approvalAnswers.length === 1 && h.approvalAnswers[0] === item.expect,
        `实际 ${clip(JSON.stringify(h.approvalAnswers))}`,
      )
    } finally {
      handlers.dispose()
    }
  }
}

// ── 5. 没声明提问能力：不发 user-question/ask ────────────────────────────────

console.log('\n[5] initialize 没声明 capabilities.userQuestions：不接管提问卡')
{
  const h = createFakeDeps(createSessionMap)
  const handlers = createHandlers(h.deps)
  try {
    h.setQuestionCard(twoQuestionCard())
    for (const [label, params] of [
      ['完全没有 capabilities', {}],
      ['capabilities 是空对象', { capabilities: {} }],
      ["userQuestions 是字符串 'true'", { capabilities: { userQuestions: 'true' } }],
    ]) {
      handlers.handle('initialize', { cwd: realCwd, provider: 'fake-provider', model: 'fake-model', ...params }, 1)
      h.emitChanged()
      await flush()
      check(`userQuestions ${label}：不发 user-question/ask`, h.requests.length === 0, `实际发了 ${String(h.requests.length)} 条`)
    }
  } finally {
    handlers.dispose()
  }
}

// ── 6. 声明了：发请求，questions 与卡一致 ────────────────────────────────────

console.log('\n[6] 声明 userQuestions 且有卡：questions 数组与卡上题目对得上')
{
  const h = createFakeDeps(createSessionMap)
  const handlers = createHandlers(h.deps)
  try {
    handlers.handle('initialize', { cwd: realCwd, provider: 'fake-provider', model: 'fake-model', capabilities: { userQuestions: true } }, 1)
    h.setQuestionCard(twoQuestionCard())
    h.emitChanged()
    await flush()

    check('发出且只发出一条反向请求', h.requests.length === 1, `实际 ${String(h.requests.length)} 条`)
    const request = h.requests[0]
    const questions = request?.params?.questions
    check('method 是 user-question/ask', request?.method === 'user-question/ask', String(request?.method))
    check('params.requestId 是卡 id', request?.params?.requestId === 'ask-1', clip(JSON.stringify(request?.params)))
    check('params.sessionId 是绑定的那条会话', request?.params?.sessionId === h.sessionId, clip(JSON.stringify(request?.params)))
    check('questions 是两题', Array.isArray(questions) && questions.length === 2, clip(JSON.stringify(questions)))
    check(
      '每题都带稳定 id（卡 id:题序）',
      questions?.[0]?.id === 'ask-1:0' && questions?.[1]?.id === 'ask-1:1',
      clip(JSON.stringify(questions?.map((item) => item?.id))),
    )
    check('第 1 题题干与卡一致', questions?.[0]?.question === '选哪个方案？', clip(JSON.stringify(questions?.[0])))
    check(
      '第 1 题选项保留 label 与 description',
      JSON.stringify(questions?.[0]?.options) === JSON.stringify([{ label: 'A', description: '方案 A 的说明' }, { label: 'B' }]),
      clip(JSON.stringify(questions?.[0]?.options)),
    )
    check(
      '第 1 题两档开关与卡一致',
      questions?.[0]?.multiSelect === false && questions?.[0]?.allowFreeText === true,
      clip(JSON.stringify(questions?.[0])),
    )
    check('第 1 题题头带上了', questions?.[0]?.header === '方案', clip(JSON.stringify(questions?.[0])))
    check(
      '第 2 题多选与自由输入与卡一致',
      questions?.[1]?.multiSelect === true && questions?.[1]?.allowFreeText === false,
      clip(JSON.stringify(questions?.[1])),
    )
    check('第 2 题没有题头，就不塞 header 键', questions?.[1]?.header === undefined, clip(JSON.stringify(questions?.[1])))

    // 同一张卡重复触发不重复问：交完第 1 题之后卡还在，id 不变（`handlers.ts:775` 的理由）。
    h.emitChanged()
    await flush()
    check('同一张提问卡重复触发只发一次', h.requests.length === 1, `实际 ${String(h.requests.length)} 条`)
  } finally {
    handlers.dispose()
  }
}

// ── 7. answers 回填 / cancelled 不回填 ───────────────────────────────────────

console.log('\n[7] 客户端答案回填：answers 逐题交回，cancelled 一题都不交')
{
  // 老会话回放的视图没有 questions 字段，只有单题字段（`contract/task.ts:216-224`）。
  const singleCard = {
    id: 'ask-single',
    question: '继续吗？',
    options: [{ label: 'A' }, { label: 'B' }],
    multiSelect: false,
    allowFreeText: true,
  }

  {
    const h = createFakeDeps(createSessionMap)
    const handlers = createHandlers(h.deps)
    try {
      handlers.handle('initialize', { cwd: realCwd, provider: 'fake-provider', model: 'fake-model', capabilities: { userQuestions: true } }, 1)
      h.setQuestionCard(singleCard)
      h.emitChanged()
      await flush()
      check(
        '没有 questions 字段时退回单题字段（1 题）',
        h.requests[0]?.params?.questions?.length === 1,
        clip(JSON.stringify(h.requests[0]?.params)),
      )
      h.resolveRequest(0, { answers: [{ id: 'q1', selected: ['A'] }] })
      await flush()
      check(
        'answers[0].selected 回填成文本 A',
        h.questionAnswers.length === 1 && h.questionAnswers[0] === 'A',
        clip(JSON.stringify(h.questionAnswers)),
      )
    } finally {
      handlers.dispose()
    }
  }

  {
    const h = createFakeDeps(createSessionMap)
    const handlers = createHandlers(h.deps)
    try {
      handlers.handle('initialize', { cwd: realCwd, provider: 'fake-provider', model: 'fake-model', capabilities: { userQuestions: true } }, 1)
      h.setQuestionCard({ ...singleCard, id: 'ask-cancel' })
      h.emitChanged()
      await flush()
      h.resolveRequest(0, { cancelled: true })
      await flush()
      check(
        'cancelled:true 时一次 answerQuestion 都不调',
        h.questionAnswers.length === 0,
        clip(JSON.stringify(h.questionAnswers)),
      )
    } finally {
      handlers.dispose()
    }
  }
}

// ── 8. 多题按题序逐题回填 ────────────────────────────────────────────────────

console.log('\n[8] 多题按题序逐题回填（第 1 次调用解决第 1 题）')
{
  const h = createFakeDeps(createSessionMap)
  const handlers = createHandlers(h.deps)
  try {
    handlers.handle('initialize', { cwd: realCwd, provider: 'fake-provider', model: 'fake-model', capabilities: { userQuestions: true } }, 1)
    h.setQuestionCard(twoQuestionCard())
    h.emitChanged()
    await flush()
    h.resolveRequest(0, {
      answers: [
        { id: 'q1', selected: ['A', 'B'] },
        { id: 'q2', custom: ' 性能优先 ' },
      ],
    })
    await flush()

    check('两题各回填一次', h.questionAnswers.length === 2, clip(JSON.stringify(h.questionAnswers)))
    check(
      '第 1 次回填的是第 1 题的答案（多选项用「、」连接）',
      h.questionAnswers[0] === 'A、B',
      clip(JSON.stringify(h.questionAnswers)),
    )
    check(
      '第 2 次回填的是第 2 题的答案（自由文本去首尾空白）',
      h.questionAnswers[1] === '性能优先',
      clip(JSON.stringify(h.questionAnswers)),
    )
  } finally {
    handlers.dispose()
  }

  // 带 id 的应答：客户端乱序回也要对到正确的题上（协议要求按 id 对答）。
  const byId = createFakeDeps(createSessionMap)
  const byIdHandlers = createHandlers(byId.deps)
  try {
    byIdHandlers.handle('initialize', { cwd: realCwd, provider: 'fake-provider', model: 'fake-model', capabilities: { userQuestions: true } }, 1)
    byId.setQuestionCard(twoQuestionCard())
    byId.emitChanged()
    await flush()
    byId.resolveRequest(0, {
      answers: [
        { id: 'ask-1:1', custom: '第二题的答案' },
        { id: 'ask-1:0', selected: ['A'] },
      ],
    })
    await flush()
    check(
      '乱序的带 id 应答按题对：第 1 题拿第 1 题的答案',
      byId.questionAnswers[0] === 'A',
      clip(JSON.stringify(byId.questionAnswers)),
    )
    check(
      '乱序的带 id 应答按题对：第 2 题拿第 2 题的答案',
      byId.questionAnswers[1] === '第二题的答案',
      clip(JSON.stringify(byId.questionAnswers)),
    )
  } finally {
    byIdHandlers.dispose()
  }
}

// ── 9. 协议层：响应帧结算 / 陌生 id / error 帧 / dispose ─────────────────────

console.log('\n[9] 协议层：客户端回的响应帧按 id 结算给 request()')
{
  /** 假 stdin：PassThrough 有 setEncoding / on / pause，正好是 transport 要的那几个口子。 */
  const stdin = new PassThrough()
  /** 假 stdout：只记下写了什么（send 里是一行一个 JSON）。 */
  const written = []
  const stdout = {
    write(chunk, callback) {
      written.push(String(chunk))
      if (typeof callback === 'function') callback()
      return true
    },
  }
  const onRequest = []
  const transport = createTransport({ stdin, stdout, onRequest: (frame) => onRequest.push(frame) })

  /** 现在 stdout 上已经写出的帧（按行解析）。 */
  const frames = () =>
    written
      .join('')
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line))

  /** 喂一帧进 stdin（模拟客户端 → bridge 方向）。 */
  const feed = async (frame) => {
    stdin.write(`${JSON.stringify(frame)}\n`)
    await flush()
  }

  try {
    const pending = transport.request('approval/request', { sessionId: 's1', toolName: 'write' })
    await flush()
    const first = frames()[0]
    check('反向请求写出的帧带 jsonrpc / id / method / params', first?.jsonrpc === '2.0' && typeof first?.method === 'string', clip(JSON.stringify(first)))
    check('反向请求的 id 从 100 万起（与客户端 id 号段不重叠）', typeof first?.id === 'number' && first.id >= 1_000_000, clip(JSON.stringify(first)))
    check('反向请求的 params 原样带出去', first?.params?.sessionId === 's1' && first?.params?.toolName === 'write', clip(JSON.stringify(first?.params)))

    await feed({ jsonrpc: '2.0', id: first.id, result: { outcome: 'allowed-once' } })
    const settled = await pending
    check('响应帧按 id 结算给 request()，result 原样交回', settled?.outcome === 'allowed-once', clip(JSON.stringify(settled)))

    // 陌生 id：客户端不该在我们没问的时候「回答」什么，必须丢掉且不崩。
    await feed({ jsonrpc: '2.0', id: 42, result: { nope: true } })
    const second = transport.request('user-question/ask', { requestId: 'ask-1' })
    await flush()
    const secondFrame = frames()[frames().length - 1]
    check('陌生 id 的响应帧不崩、也不影响后续请求（新 id 照发）', secondFrame?.id !== 42, clip(JSON.stringify(secondFrame)))
    await feed({ jsonrpc: '2.0', id: secondFrame.id, result: { answers: [] } })
    const secondResult = await second
    check('陌生 id 之后的反向请求仍能正常结算', isEmptyObject(secondResult?.result ?? secondResult) || Array.isArray(secondResult?.answers), clip(JSON.stringify(secondResult)))

    // error 帧：reject，不 resolve。
    const third = transport.request('approval/request', { sessionId: 's1' })
    await flush()
    const thirdFrame = frames()[frames().length - 1]
    const thirdOutcome = third.then(
      () => 'resolved',
      (error) => `rejected:${error instanceof Error ? error.message : String(error)}`,
    )
    await feed({ jsonrpc: '2.0', id: thirdFrame.id, error: { code: -32603, message: '客户端拒了' } })
    const thirdResult = await thirdOutcome
    check('客户端回 error 帧 → request() reject', thirdResult.startsWith('rejected:'), clip(thirdResult))
    check('reject 的消息里带得上 code 与原文', thirdResult.includes('-32603') && thirdResult.includes('客户端拒了'), clip(thirdResult))

    // dispose：挂着的反向请求必须被收掉，不能永挂。
    const atDispose = transport.request('approval/request', { sessionId: 's1' }).then(
      () => 'resolved',
      (error) => `rejected:${error instanceof Error ? error.message : String(error)}`,
    )
    transport.dispose()
    const afterDispose = await atDispose
    check('dispose 时挂着的反向请求以错误收掉（不永挂）', afterDispose.startsWith('rejected:'), clip(afterDispose))
    const afterDisposeNew = await transport.request('approval/request', {}).then(
      () => 'resolved',
      () => 'rejected',
    )
    check('dispose 之后不再发出新的反向请求', afterDisposeNew === 'rejected', afterDisposeNew)
  } catch (error) {
    check(`协议层用例意外中断：${error instanceof Error ? error.message : String(error)}`, false)
  }
}

// ── 10. user-question.cancelled：卡在 numa 侧消失时告诉客户端别等 ─────────────

console.log('\n[10] user-question.cancelled：卡消失时发一次，应答先到就不发')
{
  /** 比轮询间隔（250ms）多留一点余量：等两拍。 */
  const afterPoll = () => new Promise((done) => setTimeout(done, 600))

  // 场景 1：桥已发出 user-question/ask，卡在 numa 侧消失（用户在宿主界面答了 / 回合中断）。
  {
    const h = createFakeDeps(createSessionMap)
    const handlers = createHandlers(h.deps)
    try {
      handlers.handle('initialize', { cwd: realCwd, provider: 'fake-provider', model: 'fake-model', capabilities: { userQuestions: true } }, 1)
      h.setQuestionCard(twoQuestionCard())
      h.emitChanged()
      await flush()
      check('先发出 user-question/ask', h.requests.length === 1, `实际 ${String(h.requests.length)} 条`)

      h.setQuestionCard(null)
      await afterPoll()

      const cancelled = h.notificationsOf('user-question.cancelled')
      check('卡消失后发一条 user-question.cancelled', cancelled.length === 1, `实际 ${String(cancelled.length)} 条`)
      check(
        'cancelled 的 requestId 就是那张卡的 id',
        cancelled[0]?.params?.requestId === 'ask-1',
        clip(JSON.stringify(cancelled[0]?.params)),
      )
      check('cancelled 带绑定的 sessionId', cancelled[0]?.params?.sessionId === 's1', clip(JSON.stringify(cancelled[0]?.params)))
      check('按取消收尾：一题都不回填', h.questionAnswers.length === 0, clip(JSON.stringify(h.questionAnswers)))

      // 不重复发：再等两拍还是只有一条。
      await afterPoll()
      check('同一张卡不重复发 cancelled', h.notificationsOf('user-question.cancelled').length === 1, `实际 ${String(h.notificationsOf('user-question.cancelled').length)} 条`)
    } finally {
      handlers.dispose()
    }
  }

  // 场景 2：应答先到 —— 绝不能再发 cancelled（两条路不能抢）。
  {
    const h = createFakeDeps(createSessionMap)
    const handlers = createHandlers(h.deps)
    try {
      handlers.handle('initialize', { cwd: realCwd, provider: 'fake-provider', model: 'fake-model', capabilities: { userQuestions: true } }, 1)
      h.setQuestionCard(twoQuestionCard())
      h.emitChanged()
      await flush()
      h.resolveRequest(0, { answers: [{ id: 'q1', selected: ['A'] }] })
      // 回应之后卡也撤掉：这是真实时序（答完卡就收），更接近「两边同时消失」。
      h.setQuestionCard(null)
      await afterPoll()
      check('应答先到：不发 cancelled', h.notificationsOf('user-question.cancelled').length === 0, clip(JSON.stringify(h.notificationsOf('user-question.cancelled'))))
      check(
        '应答先到：答案照常回填（两题都落地，没答的那题交空串）',
        h.questionAnswers.length === 2 && h.questionAnswers[0] === 'A' && h.questionAnswers[1] === '',
        clip(JSON.stringify(h.questionAnswers)),
      )
    } finally {
      handlers.dispose()
    }
  }

  // 场景 3：卸载之后不再往 stdout 写通知。
  {
    const h = createFakeDeps(createSessionMap)
    const handlers = createHandlers(h.deps)
    try {
      handlers.handle('initialize', { cwd: realCwd, provider: 'fake-provider', model: 'fake-model', capabilities: { userQuestions: true } }, 1)
      h.setQuestionCard(twoQuestionCard())
      h.emitChanged()
      await flush()
      h.setQuestionCard(null)
      handlers.dispose()
      await afterPoll()
      check('dispose 之后不发 cancelled', h.notificationsOf('user-question.cancelled').length === 0, clip(JSON.stringify(h.notificationsOf('user-question.cancelled'))))
    } finally {
      handlers.dispose()
    }
  }
}

// ── 汇总 ─────────────────────────────────────────────────────────────────────

summarize()
