/**
 * @pneuma/dsh-sdk-bridge 的通知与等待单元测试：三条服务端通知 + `session/wait`。
 *
 * 同样不起进程：`createHandlers(deps)` 收注入（`handlers.ts:223`），把
 * `events` / `transcript` 换成假的，就能「手工发一个宿主事件，看 bridge 推了什么」。
 *
 * 钉住的线（每条对应一次真会出事的回归）：
 *   1. `dsc/agent-status` 的 `working` 与 `awaiting-approval` 都推 `session.status: running`，
 *      只有 `idle` 推 `idle`（卡在审批上也还没结束）；
 *   2. 别的会话（jsonl 路径对不上映射表）的状态与回合事件**不转发**——它们的 idle
 *      不代表这个客户端等的那一轮结束；
 *   3. `session.event` 是快照差分：同一份快照只发一次新条目，重复通知不重发，
 *      新条目 id 更大时追加；id 回落（换会话 / 恢复时 clear）只压基线不发；
 *   4. `session/wait` 以 `agent.isRunning()` 为准：已闲置立刻回 `{}`；在跑（即使状态是
 *      idle）就等它收；两条提示被合并进同一轮、只来一个 `turn-end` 也不影响收口；
 *   5. `session.query.completed` 只属于命令查询：命令引出模型活动就等这一轮 turn-end，
 *      纯状态命令在应答后立刻发；普通提示词的 turn-end 一条都不发；
 *   6. `session.event` 的两种形状：投递后先发入队回执 `agent/inbox/spliced`（id 与
 *      messageId 一致），定稿的助手正文发规范 `assistant/message`（不截断），
 *      idle 之前先把待发条目冲出去。
 *
 * 编译产物依赖：import 的是 `lib/packages/dsh-sdk-bridge/*.js`（理由见
 * `tests/_handlers-harness.mjs` 的文件头），跑之前先 `pnpm run build`。
 *
 * 运行：
 *   node src/packages/dsh-sdk-bridge/tests/notifications.test.mjs
 *
 * @module @pneuma/dsh-sdk-bridge/tests/notifications
 */
import { createFakeDeps, flush, loadBridgeModules, realCwd } from './_handlers-harness.mjs'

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

console.log('@pneuma/dsh-sdk-bridge 通知与等待：session.status / session.event / session.query.completed / session/wait')

// ── 装载 ─────────────────────────────────────────────────────────────────────

let createHandlers = null
let createSessionMap = null
let loadError = ''

try {
  const modules = await loadBridgeModules()
  createHandlers = modules.createHandlers
  createSessionMap = modules.createSessionMap
} catch (error) {
  loadError = error instanceof Error ? error.message : String(error)
}

check('编译产物可装载（handlers / session-map）', createHandlers !== null && createSessionMap !== null, loadError)

if (createHandlers === null || createSessionMap === null) {
  summarize()
}

// ── 1. session.status：三档状态映射 ──────────────────────────────────────────

console.log('\n[1] dsc/agent-status → session.status')
{
  const h = createFakeDeps(createSessionMap)
  const handlers = createHandlers(h.deps)
  try {
    h.emitAgentStatus({ state: 'working' })
    h.emitAgentStatus({ state: 'awaiting-approval' })
    h.emitAgentStatus({ state: 'idle' })
    await flush()

    const statuses = h.notificationsOf('session.status')
    check('三条状态各推一条 session.status', statuses.length === 3, `实际 ${String(statuses.length)} 条`)
    check('working → running', statuses[0]?.params?.status === 'running', clip(JSON.stringify(statuses[0]?.params)))
    check('awaiting-approval → running（卡在审批上也还没结束）', statuses[1]?.params?.status === 'running', clip(JSON.stringify(statuses[1]?.params)))
    check('idle → idle', statuses[2]?.params?.status === 'idle', clip(JSON.stringify(statuses[2]?.params)))
    check(
      '每条 session.status 都带绑定的 sessionId',
      statuses.every((item) => item.params?.sessionId === 's1'),
      clip(JSON.stringify(statuses.map((item) => item.params))),
    )
    check(
      'session.status 是通知帧（notify 只带 method + params）',
      statuses.every((item) => item.method === 'session.status'),
      clip(JSON.stringify(statuses.map((item) => item.method))),
    )
  } finally {
    handlers.dispose()
  }
}

// ── 2. 别的会话：状态与回合事件都不转发 ──────────────────────────────────────

console.log('\n[2] 别的会话（path 对不上映射表）：不转发')
{
  const h = createFakeDeps(createSessionMap)
  const handlers = createHandlers(h.deps)
  try {
    const before = h.notifications.length
    h.emitAgentStatus({ state: 'working', path: '/fake/other-agent.jsonl' })
    h.emitAgentStatus({ state: 'idle', path: '/fake/other-agent.jsonl' })
    h.emitTurnEnd('completed', { sessionPath: '/fake/other-agent.jsonl' })
    await flush()

    check('别的会话的状态与回合结束一条都不转发', h.notifications.length === before, clip(JSON.stringify(h.notifications)))
    check('别的会话的 idle 也不结算本会话的 wait', h.replies.length === 0, clip(JSON.stringify(h.replies)))
  } finally {
    handlers.dispose()
  }
}

// ── 3. session.event：快照差分 ───────────────────────────────────────────────

console.log('\n[3] session.event：同一份快照只发一次新条目')
{
  const h = createFakeDeps(createSessionMap, { entries: [] })
  const handlers = createHandlers(h.deps)
  try {
    const firstTwo = [
      { kind: 'text', id: 1, text: '第一段' },
      { kind: 'tool', id: 2, ts: 1_700_000_000_000 },
    ]
    h.setEntries(firstTwo)
    h.touchTranscript()
    await flush()

    const events = h.notificationsOf('session.event')
    check('新增两条 → 推两条 session.event', events.length === 2, `实际 ${String(events.length)} 条`)
    check(
      '正文条目发 assistant/message，工具条目发 transcript（entryId=2）',
      events[0]?.params?.event?.type === 'assistant/message' &&
        events[1]?.params?.event?.type === 'transcript' &&
        events[1]?.params?.event?.entryId === 2,
      clip(JSON.stringify(events.map((item) => item.params?.event))),
    )
    check(
      '载荷带 sessionId（正文在 data.message.content 里，工具在 entryKind 里）',
      events[0]?.params?.sessionId === 's1' && events[1]?.params?.event?.entryKind === 'tool',
      clip(JSON.stringify(events.map((item) => item.params))),
    )
    check(
      '正文按条目原文带出',
      events[0]?.params?.event?.data?.message?.content?.[0]?.text === '第一段',
      clip(JSON.stringify(events[0]?.params?.event)),
    )

    h.touchTranscript()
    await flush()
    check('重复通知同一份快照不重复发', h.notificationsOf('session.event').length === 2, `实际 ${String(h.notificationsOf('session.event').length)} 条`)

    // 同一条正文的两条条目（比如流式临时条目）不重新编号也不重发：负数 id 不是结算条目。
    h.setEntries([...firstTwo, { kind: 'text', id: -1, text: '还在流式输出' }])
    h.touchTranscript()
    await flush()
    check('流式临时条目（负数 id）不发', h.notificationsOf('session.event').length === 2, clip(JSON.stringify(h.notificationsOf('session.event').map((item) => item.params))))

    h.setEntries([...firstTwo, { kind: 'text', id: 3, text: '第三段' }])
    h.touchTranscript()
    await flush()
    const appended = h.notificationsOf('session.event')
    check('id 更大时追加一条', appended.length === 3, `实际 ${String(appended.length)} 条`)
    check(
      '追加的那条只发这一条，且是 assistant/message（正文「第三段」）',
      appended[2]?.params?.event?.type === 'assistant/message' &&
        appended[2]?.params?.event?.data?.message?.content?.[0]?.text === '第三段',
      clip(JSON.stringify(appended[2]?.params)),
    )

    // id 回落：会话被换过 / resume 时 clear()，这一帧只压基线，不把旧条目当新事件重发。
    h.setEntries([{ kind: 'text', id: 1, text: '换了一条会话' }])
    h.touchTranscript()
    await flush()
    check('id 回落（换会话）时这一帧不发', h.notificationsOf('session.event').length === 3, `实际 ${String(h.notificationsOf('session.event').length)} 条`)

    // 基线已经压回 1，之后 id=2 就是「新的」了。
    h.setEntries([
      { kind: 'text', id: 1, text: '换了一条会话' },
      { kind: 'text', id: 2, text: '新会话的第二条' },
    ])
    h.touchTranscript()
    await flush()
    const afterReset = h.notificationsOf('session.event')
    check(
      '基线压回后新条目照常发',
      afterReset.length === 4 &&
        afterReset[3]?.params?.event?.type === 'assistant/message' &&
        afterReset[3]?.params?.event?.data?.message?.content?.[0]?.text === '新会话的第二条',
      clip(JSON.stringify(afterReset.map((item) => item.params))),
    )
  } finally {
    handlers.dispose()
  }
}

// ── 4. session/wait：问 isRunning，已闲立刻回；在跑就等它收 ────────────────

console.log('\n[4] session/wait：isRunning=false 立刻回 {}；在跑（即使状态 idle）就等')
{
  /** 等轮询跑几拍。 */
  const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

  const h = createFakeDeps(createSessionMap)
  const handlers = createHandlers(h.deps)
  try {
    // session/wait 现在要求先握手（规范：requests require initialization）。
    handlers.handle('initialize', { cwd: realCwd, provider: 'fake-provider', model: 'fake-model' }, 0)
    /** 只看某个 wait 请求 id 的回复（initialize 自己也会回一条，不能数总数）。 */
    const repliesOf = (requestId) => h.replies.filter((item) => item.id === requestId)

    // 本来就空闲（isRunning=false）：静置复看后立刻回 {}。
    handlers.handle('session/wait', { sessionId: 's1' }, 6)
    await sleep(450)
    check(
      '本来就空闲的会话立刻回 {}',
      repliesOf(6).length === 1 && isEmptyObject(repliesOf(6)[0]?.result),
      clip(JSON.stringify({ replies: h.replies, errors: h.errors, running: h.isRunningCalls })),
    )
    check(
      'isRunning 是按会话 jsonl 路径问的',
      h.isRunningCalls.at(-1) === '/fake/session-s1.jsonl',
      clip(JSON.stringify(h.isRunningCalls)),
    )

    // 在跑：isRunning=true；状态就算报 idle 也不许收工。
    h.setAgentRunning(true)
    h.emitAgentStatus({ state: 'idle' })
    handlers.handle('session/wait', { sessionId: 's1' }, 7)
    await sleep(500)
    check(
      'isRunning=true 时即使状态是 idle 也不回',
      repliesOf(7).length === 0 && h.errors.length === 0,
      clip(JSON.stringify({ replies: h.replies, errors: h.errors })),
    )

    // 跑完变闲：isRunning 翻 false 之后回 {}。
    h.setAgentRunning(false)
    await sleep(650)
    check('跑完变闲后回 {}', repliesOf(7).length === 1 && isEmptyObject(repliesOf(7)[0]?.result), clip(JSON.stringify(repliesOf(7))))

    // 辅助信号：状态报 working 时，即使 isRunning 还是 false 也不收工。
    h.emitAgentStatus({ state: 'working' })
    handlers.handle('session/wait', { sessionId: 's1' }, 8)
    await sleep(500)
    check('状态是 working 时也不回（状态先于 isRunning 的那一拍）', repliesOf(8).length === 0, clip(JSON.stringify(h.replies)))
    h.emitAgentStatus({ state: 'idle' })
    await sleep(650)
    check('状态回到 idle 后回 {}', repliesOf(8).length === 1 && isEmptyObject(repliesOf(8)[0]?.result), clip(JSON.stringify(repliesOf(8))))
  } finally {
    handlers.dispose()
  }

  // 两条提示被合并进同一轮、只来一个 turn-end：旧「投递数」实现会永远差 1 挂住。
  const merged = createFakeDeps(createSessionMap)
  const mergedHandlers = createHandlers(merged.deps)
  try {
    mergedHandlers.handle('initialize', { cwd: realCwd, provider: 'fake-provider', model: 'fake-model' }, 0)
    const repliesOf = (requestId) => merged.replies.filter((item) => item.id === requestId)
    merged.setAgentRunning(true)
    mergedHandlers.handle('session/prompt', { sessionId: 's1', contentBlocks: [{ type: 'text', text: '第一条' }] }, 10)
    await flush()
    mergedHandlers.handle('session/prompt', { sessionId: 's1', contentBlocks: [{ type: 'text', text: '第二条' }] }, 11)
    await flush()
    mergedHandlers.handle('session/wait', { sessionId: 's1' }, 12)
    await sleep(300)
    check('两条提示都投出去后 wait 不急着回', repliesOf(12).length === 0, clip(JSON.stringify(merged.replies)))
    // 只来一个 turn-end（合并进同一轮），isRunning 仍为 true：wait 继续等。
    merged.emitTurnEnd('completed')
    await sleep(350)
    check('只来一个 turn-end 也不误判空闲', repliesOf(12).length === 0, clip(JSON.stringify(merged.replies)))
    merged.setAgentRunning(false)
    await sleep(650)
    check(
      '两条提示合并成一轮（只报一次 turn-end）也能回到 {}',
      repliesOf(12).length === 1 && isEmptyObject(repliesOf(12)[0]?.result),
      clip(JSON.stringify(merged.replies)),
    )
  } finally {
    mergedHandlers.dispose()
  }
}

// ── 5. session.query.completed：只属于命令查询 ───────────────────────────────

console.log('\n[5] session.query.completed 只给命令查询（普通提示词不发）')
{
  const h = createFakeDeps(createSessionMap, {
    entries: [
      { kind: 'text', id: 1, text: '我先看看' },
      { kind: 'user', id: 2, text: '嗯' },
      { kind: 'text', id: 3, text: '最终答复' },
    ],
  })
  const handlers = createHandlers(h.deps)
  try {
    // 普通提示词那一轮：规范里这条通知只属于命令查询。
    h.emitTurnEnd('completed')
    await flush()
    check(
      '普通提示词的 turn-end 不发 session.query.completed',
      h.notificationsOf('session.query.completed').length === 0,
      clip(JSON.stringify(h.notifications)),
    )

    handlers.handle('initialize', { cwd: realCwd, provider: 'fake-provider', model: 'fake-model' }, 100)
    handlers.handle(
      'session/query',
      { sessionId: 's1', contentBlocks: [{ type: 'text', text: '/permission safe' }] },
      101,
    )
    await flush()

    const queryReply = h.replies.find((item) => item.id === 101)
    const execution = queryReply?.result?.execution
    const completed = h.notificationsOf('session.query.completed')
    check('纯状态命令（/permission）应答后立刻发一条 completed', completed.length === 1, `实际 ${String(completed.length)} 条`)
    check(
      'commandId 与应答里的 execution.commandId 一致',
      completed[0]?.params?.commandId === execution?.commandId,
      clip(JSON.stringify({ completed: completed[0]?.params, execution })),
    )
    check('finishReason 是 completed', completed[0]?.params?.finishReason === 'completed', clip(JSON.stringify(completed[0]?.params)))
    check(
      '纯状态命令没有属于自己的助手正文，finalResponse 给空串（不拿上一轮顶替）',
      completed[0]?.params?.finalResponse === '',
      clip(JSON.stringify(completed[0]?.params)),
    )
    check('completed 带绑定的 sessionId', completed[0]?.params?.sessionId === 's1', clip(JSON.stringify(completed[0]?.params)))

    // 命令引出模型活动（/plan 带正文）：应答后先不发，等这一轮 turn-end。
    handlers.handle(
      'session/query',
      { sessionId: 's1', contentBlocks: [{ type: 'text', text: '/plan 看看这个仓库' }] },
      102,
    )
    await flush()
    check('引出模型活动的命令在 turn-end 之前不发 completed', h.notificationsOf('session.query.completed').length === 1, `实际 ${String(h.notificationsOf('session.query.completed').length)} 条`)

    const planReply = h.replies.find((item) => item.id === 102)
    h.emitTurnEnd('aborted')
    await flush()
    const deferred = h.notificationsOf('session.query.completed')
    check('这一轮 turn-end 之后才发第二条 completed', deferred.length === 2, `实际 ${String(deferred.length)} 条`)
    check(
      '延迟那条的 commandId 是 /plan 应答里的那个',
      deferred[1]?.params?.commandId === planReply?.result?.execution?.commandId,
      clip(JSON.stringify({ deferred: deferred[1]?.params, execution: planReply?.result?.execution })),
    )
    check('finishReason 跟着 turn-end 的 reason 走（aborted）', deferred[1]?.params?.finishReason === 'aborted', clip(JSON.stringify(deferred[1]?.params)))
    check(
      '延迟那条带上这一轮最后一段助手正文',
      deferred[1]?.params?.finalResponse === '最终答复',
      clip(JSON.stringify(deferred[1]?.params)),
    )

    // 同一轮再来一次 turn-end：命令已经结算过，不许重复发。
    h.emitTurnEnd('completed')
    await flush()
    check('同一条命令只结算一次（第二个 turn-end 不再发）', h.notificationsOf('session.query.completed').length === 2, `实际 ${String(h.notificationsOf('session.query.completed').length)} 条`)
  } finally {
    handlers.dispose()
  }

  // 没有助手正文时 finalResponse 是空串，不能是 undefined 或 null。
  const empty = createFakeDeps(createSessionMap, { entries: [] })
  const emptyHandlers = createHandlers(empty.deps)
  try {
    emptyHandlers.handle('initialize', { cwd: realCwd, provider: 'fake-provider', model: 'fake-model' }, 100)
    emptyHandlers.handle(
      'session/query',
      { sessionId: 's1', contentBlocks: [{ type: 'text', text: '/permission safe' }] },
      101,
    )
    await flush()
    const payload = empty.notificationsOf('session.query.completed')[0]?.params
    check('没有助手正文时 finalResponse 是空串', payload?.finalResponse === '', clip(JSON.stringify(payload)))
    check('completed 的 commandId 不是空串（命令自己造的 id）', typeof payload?.commandId === 'string' && payload.commandId !== '', clip(JSON.stringify(payload)))
  } finally {
    emptyHandlers.dispose()
  }
}

// ── 6. 规范事件：入队回执与助手正文 ──────────────────────────────────────────

console.log('\n[6] session.event 的两种规范形状：agent/inbox/spliced + assistant/message')
{
  const h = createFakeDeps(createSessionMap, { entries: [] })
  const handlers = createHandlers(h.deps)
  try {
    handlers.handle('initialize', { cwd: realCwd, provider: 'fake-provider', model: 'fake-model' }, 1)
    handlers.handle('session/prompt', { sessionId: 's1', contentBlocks: [{ type: 'text', text: '你好' }] }, 2)
    await flush()

    const promptReply = h.replies.find((item) => item.id === 2)
    const messageId = promptReply?.result?.messageId
    const events = () => h.notificationsOf('session.event')
    const receipt = events().find((item) => item.params?.event?.type === 'agent/inbox/spliced')
    check('普通提示词投递后立刻发入队回执 agent/inbox/spliced', receipt !== undefined, clip(JSON.stringify(h.notifications)))
    check('回执挂在绑定的 sessionId 上', receipt?.params?.sessionId === 's1', clip(JSON.stringify(receipt?.params)))
    check(
      '回执 inserted 里正好有一项，id 与应答的 messageId 完全一致',
      receipt?.params?.event?.data?.inserted?.length === 1 &&
        receipt?.params?.event?.data?.inserted?.[0]?.id === messageId &&
        typeof messageId === 'string' &&
        messageId !== '',
      clip(JSON.stringify({ receipt: receipt?.params?.event, messageId })),
    )
    // 官方 isInboxReceipt 的判据（`dsh-sdk-client/lib/index.js:697-701`）。
    check(
      '回执满足官方 isInboxReceipt 判据',
      receipt !== undefined &&
        receipt.params.event.type === 'agent/inbox/spliced' &&
        Array.isArray(receipt.params.event.data.inserted) &&
        receipt.params.event.data.inserted.some((item) => item?.id === messageId),
      clip(JSON.stringify(receipt?.params?.event)),
    )
    const inserted = receipt?.params?.event?.data?.inserted?.[0]
    check(
      '回执项带 content（投出去的那段正文）',
      Array.isArray(inserted?.content) && inserted.content[0]?.type === 'text' && inserted.content[0]?.text === '你好',
      clip(JSON.stringify(inserted)),
    )
    check(
      '回执项带 source:{kind:"user"}，不再有自造的 role 字段',
      inserted?.source?.kind === 'user' && inserted !== undefined && !('role' in inserted),
      clip(JSON.stringify(inserted)),
    )

    // 助手正文定稿：一条 assistant/message，字段按规范。
    h.setEntries([{ kind: 'text', id: 1, text: '收到' }])
    h.touchTranscript()
    await flush()
    const assistantEvents = () => events().filter((item) => item.params?.event?.type === 'assistant/message')
    const first = assistantEvents()[0]
    const content = first?.params?.event?.data?.message?.content
    check('定稿的助手正文发 assistant/message', assistantEvents().length === 1, `实际 ${String(assistantEvents().length)} 条：${clip(JSON.stringify(events().map((item) => item.params?.event)))}`)
    check(
      'content 是数组且每项带字符串 type（validatedSessionEvent 的口径）',
      Array.isArray(content) && content.length > 0 && content.every((block) => block !== null && typeof block === 'object' && typeof block.type === 'string'),
      clip(JSON.stringify(content)),
    )
    check('正文原文原样带出', content?.[0]?.type === 'text' && content?.[0]?.text === '收到', clip(JSON.stringify(content)))
    check(
      '入队回执先于该轮正文到达',
      events().findIndex((item) => item.params?.event?.type === 'agent/inbox/spliced') <
        events().findIndex((item) => item.params?.event?.type === 'assistant/message'),
      clip(JSON.stringify(events().map((item) => item.params?.event?.type))),
    )

    // 工具条目仍走近似载荷：assistant/message 是**替换**，不是把所有条目都改掉。
    h.setEntries([
      { kind: 'text', id: 1, text: '收到' },
      { kind: 'tool', id: 2, ts: 1_700_000_000_000 },
    ])
    h.touchTranscript()
    await flush()
    check(
      '工具条目仍发近似 transcript 载荷（entryKind / entryId）',
      events().some((item) => item.params?.event?.type === 'transcript' && item.params?.event?.entryKind === 'tool' && item.params?.event?.entryId === 2),
      clip(JSON.stringify(events().map((item) => item.params?.event))),
    )

    // 助手正文不截断：客户端拿它当最终回复，截断等于给假回复。
    const longText = '很'.repeat(3000)
    h.setEntries([
      { kind: 'text', id: 1, text: '收到' },
      { kind: 'tool', id: 2, ts: 1_700_000_000_000 },
      { kind: 'text', id: 3, text: longText },
    ])
    h.touchTranscript()
    await flush()
    const longContent = assistantEvents()[1]?.params?.event?.data?.message?.content
    check(
      '助手正文不截断（3000 字原样带出）',
      longContent?.[0]?.text?.length === 3000,
      `实际 ${String(longContent?.[0]?.text?.length)} 字`,
    )

    // idle 之前必须把还没发的正文冲出去：`run()` 收到 idle 就收工。
    h.setEntries([
      { kind: 'text', id: 1, text: '收到' },
      { kind: 'tool', id: 2, ts: 1_700_000_000_000 },
      { kind: 'text', id: 3, text: longText },
      { kind: 'text', id: 4, text: '最后一句' },
    ])
    // 故意不调 touchTranscript：只让 idle 触发那次冲洗。
    h.emitAgentStatus({ state: 'idle' })
    await flush()
    const order = h.notifications.map((item) =>
      item.method === 'session.event' ? `event:${String(item.params?.event?.type)}` : item.method,
    )
    const lastAssistantAt = order.lastIndexOf('event:assistant/message')
    const idleAt = order.lastIndexOf('session.status')
    check('idle 之前先把待发的助手正文冲出去', lastAssistantAt >= 0 && idleAt >= 0 && lastAssistantAt < idleAt, clip(JSON.stringify(order)))
    check(
      '冲刷出来的那条就是最后一句',
      assistantEvents().at(-1)?.params?.event?.data?.message?.content?.[0]?.text === '最后一句',
      clip(JSON.stringify(assistantEvents().at(-1)?.params?.event)),
    )
  } finally {
    handlers.dispose()
  }
}

// ── 汇总 ─────────────────────────────────────────────────────────────────────

summarize()
