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
 *   4. `session/wait` 只收到 `turn-end` 不回复，紧接着同一个会话的 `idle` 才回 `{}`；
 *   5. `dsc/turn-end` 推 `session.query.completed`，`finishReason` 与 reason 一致。
 *
 * 编译产物依赖：import 的是 `lib/packages/dsh-sdk-bridge/*.js`（理由见
 * `tests/_handlers-harness.mjs` 的文件头），跑之前先 `pnpm run build`。
 *
 * 运行：
 *   node src/packages/dsh-sdk-bridge/tests/notifications.test.mjs
 *
 * @module @pneuma/dsh-sdk-bridge/tests/notifications
 */
import { createFakeDeps, flush, loadBridgeModules } from './_handlers-harness.mjs'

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
      'entryId 按快照顺序（1, 2）',
      events.map((item) => item.params?.event?.entryId).join(',') === '1,2',
      clip(JSON.stringify(events.map((item) => item.params))),
    )
    check(
      '载荷带 sessionId 与 entryKind',
      events[0]?.params?.sessionId === 's1' && events[0]?.params?.event?.entryKind === 'text',
      clip(JSON.stringify(events[0]?.params)),
    )
    check(
      '正文按条目原文带出',
      events[0]?.params?.event?.text === '第一段',
      clip(JSON.stringify(events[0]?.params)),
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
      '追加的那条 entryId 是 3、且只发这一条',
      appended[2]?.params?.event?.entryId === 3,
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
    check('基线压回后新条目照常发', afterReset.length === 4 && afterReset[3]?.params?.event?.entryId === 2, clip(JSON.stringify(afterReset.map((item) => item.params))))
  } finally {
    handlers.dispose()
  }
}

// ── 4. session/wait：turn-end 之后紧接 idle 才回 ─────────────────────────────

console.log('\n[4] session/wait：只收到 turn-end 不回复，紧随其后的 idle 才回 {}')
{
  const h = createFakeDeps(createSessionMap)
  const handlers = createHandlers(h.deps)
  try {
    handlers.handle('session/wait', { sessionId: 's1' }, 7)
    await flush()
    check('session/wait 不立刻回复', h.replies.length === 0 && h.errors.length === 0, clip(JSON.stringify({ replies: h.replies, errors: h.errors })))

    // 没 turn-end 的 idle 不算完成（客户端可能同时等「本轮结束」与「整条会话空闲」）。
    h.emitAgentStatus({ state: 'idle' })
    await flush()
    check('没有 turn-end 的 idle 不回复', h.replies.length === 0, clip(JSON.stringify(h.replies)))

    h.emitTurnEnd('completed')
    await flush()
    check('只收到 turn-end 也不回复', h.replies.length === 0, clip(JSON.stringify(h.replies)))

    h.emitAgentStatus({ state: 'idle' })
    await flush()
    check('紧随同一个会话的 idle 才回 {}', h.replies.length === 1, `实际 ${String(h.replies.length)} 条回复`)
    check('回复用的是客户端给的请求 id', h.replies[0]?.id === 7, clip(JSON.stringify(h.replies[0])))
    check('回复结果就是空对象 {}', isEmptyObject(h.replies[0]?.result), clip(JSON.stringify(h.replies[0])))

    h.emitAgentStatus({ state: 'idle' })
    await flush()
    check('同一条 wait 只回一次（不会被第二次 idle 再回一遍）', h.replies.length === 1, `实际 ${String(h.replies.length)} 条回复`)

    // 另一条 wait：别人的 turn-end 不算，自己的才算。
    handlers.handle('session/wait', { sessionId: 's1' }, 8)
    await flush()
    h.emitTurnEnd('completed', { sessionPath: '/fake/other-agent.jsonl' })
    h.emitAgentStatus({ state: 'idle' })
    await flush()
    check('别的会话的 turn-end 不让本会话的 wait 提前完成', h.replies.length === 1, clip(JSON.stringify(h.replies)))

    h.emitTurnEnd('aborted')
    h.emitAgentStatus({ state: 'idle' })
    await flush()
    check('本会话 turn-end + idle 后第二条 wait 也回', h.replies.length === 2 && h.replies[1]?.id === 8, clip(JSON.stringify(h.replies)))
  } finally {
    handlers.dispose()
  }
}

// ── 5. session.query.completed：reason → finishReason ────────────────────────

console.log('\n[5] dsc/turn-end → session.query.completed')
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
    h.setMessageId('mid-7')
    for (const reason of ['completed', 'aborted', 'error']) h.emitTurnEnd(reason)
    await flush()

    const completed = h.notificationsOf('session.query.completed')
    check('三次 turn-end 各推一条 session.query.completed', completed.length === 3, `实际 ${String(completed.length)} 条`)
    check(
      'finishReason 与 reason 逐条一致',
      completed.map((item) => item.params?.finishReason).join(',') === 'completed,aborted,error',
      clip(JSON.stringify(completed.map((item) => item.params))),
    )
    check(
      'finalResponse 取最近一个 user 条目之后的助手正文',
      completed[0]?.params?.finalResponse === '最终答复',
      clip(JSON.stringify(completed[0]?.params)),
    )
    check(
      'commandId 取最近一次投递的 messageId',
      completed[0]?.params?.commandId === 'mid-7',
      clip(JSON.stringify(completed[0]?.params)),
    )
    check(
      '通知带绑定的 sessionId',
      completed.every((item) => item.params?.sessionId === 's1'),
      clip(JSON.stringify(completed.map((item) => item.params))),
    )
  } finally {
    handlers.dispose()
  }

  // 从没投递过：commandId 给空串，不能是 undefined 或 null。
  const empty = createFakeDeps(createSessionMap, { entries: [] })
  const emptyHandlers = createHandlers(empty.deps)
  try {
    empty.emitTurnEnd('completed')
    await flush()
    const payload = empty.notificationsOf('session.query.completed')[0]?.params
    check('从没投递过时 commandId 是空串', payload?.commandId === '', clip(JSON.stringify(payload)))
    check('没有助手正文时 finalResponse 是空串', payload?.finalResponse === '', clip(JSON.stringify(payload)))
  } finally {
    emptyHandlers.dispose()
  }
}

// ── 汇总 ─────────────────────────────────────────────────────────────────────

summarize()
