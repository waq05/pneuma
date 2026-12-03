/**
 * @pneuma/dsh-sdk-bridge 的子代理生命周期通知测试：`subagent.started` / `subagent.finished`。
 *
 * 不起进程：`createHandlers(deps)` 收注入（`handlers.ts` 的 `HandlerDeps`），把宿主事件
 * 换成假的，就能「手工发一条 `dsc/subagent-started` / `dsc/subagent-ended`，看桥上推了什么」。
 *
 * 钉住的线（每条对应一次真会出事的回归）：
 *   1. `subagent.started` 的载荷**只有**协议要的两个 id，不夹带 numa 内部字段；
 *      其中 `parentSessionId` 必须是**客户端那份 sessionId**（numa 的 `meta.id` 客户端
 *      不认识，会话树会挂不上），`childSessionId` 才是 numa 的子会话 id；
 *   2. `subagent.finished` 的字段按协议发全：provider / agentId / parentSessionId /
 *      childSessionId / status / stopReason，一个都不少；
 *   3. `lastAssistantMessage` 由宿主事件的纯字符串转成 `[{ type:'text', text }]`；
 *      宿主没给正文时**省略这个键**（协议：没产出就不带，不是空数组、不是空串）；
 *   4. `status` 的口径照官方：`completed` → `'ok'`，`aborted` / `error` → `'error'`；
 *   5. 卸载之后两条事件都不再往 stdout 写帧。
 *
 * 宿主侧「started 只在新派时发、revive 不发」由 `@pneuma/subagent` 的包级测试钉住
 * （`src/packages/subagent/tests/subagent.test.mjs`），这一层只验帧形状。
 *
 * 编译产物依赖：import 的是 `lib/packages/dsh-sdk-bridge/*.js`（理由见
 * `tests/_handlers-harness.mjs` 的文件头），跑之前先 `pnpm run build`。
 *
 * 运行：
 *   node src/packages/dsh-sdk-bridge/tests/subagent-events.test.mjs
 *
 * @module @pneuma/dsh-sdk-bridge/tests/subagent-events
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

/** 打印汇总并按失败数定退出码。 */
function summarize() {
  const seconds = ((Date.now() - startedAt) / 1000).toFixed(1)
  console.log(`\n通过 ${String(passed)}，失败 ${String(failed)}（共 ${String(total)} 条断言，${seconds}s）`)
  process.exit(failed === 0 ? 0 : 1)
}

console.log('@pneuma/dsh-sdk-bridge 子代理生命周期：subagent.started / subagent.finished')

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

// ── 1. subagent.started：只有协议要的两个 id ─────────────────────────────────

console.log('\n[1] dsc/subagent-started → subagent.started')
{
  const h = createFakeDeps(createSessionMap)
  const handlers = createHandlers(h.deps)
  try {
    h.emitSubagentStarted({ parentSessionId: 'meta-parent', childSessionId: 'meta-child' })
    await flush()

    const frames = h.notificationsOf('subagent.started')
    check('一条宿主事件推一条 subagent.started', frames.length === 1, `实际 ${String(frames.length)} 条`)
    check(
      '载荷逐字带 parentSessionId / childSessionId',
      frames[0]?.params?.parentSessionId === 'meta-parent' &&
        frames[0]?.params?.childSessionId === 'meta-child',
      clip(JSON.stringify(frames[0]?.params)),
    )
    check(
      '载荷只有协议要的两个键（不夹带 numa 内部字段）',
      JSON.stringify(Object.keys(frames[0]?.params ?? {}).sort()) === '["childSessionId","parentSessionId"]',
      clip(JSON.stringify(frames[0]?.params)),
    )
    check('subagent.started 是通知帧（method + params，没有 id）', frames[0]?.method === 'subagent.started', clip(JSON.stringify(frames[0])))
  } finally {
    handlers.dispose()
  }
}

// ── 2. subagent.finished：字段发全 + 正文转 ContentBlock ────────────────────

console.log('\n[2] dsc/subagent-ended → subagent.finished')
{
  const h = createFakeDeps(createSessionMap)
  const handlers = createHandlers(h.deps)
  try {
    h.emitSubagentEnded({
      provider: 'spawn',
      agentId: 'meta-child',
      parentSessionId: 'meta-parent',
      childSessionId: 'meta-child',
      status: 'ok',
      stopReason: 'completed',
      lastAssistantMessage: '做完了，证据在 a.ts:1',
    })
    await flush()

    const frames = h.notificationsOf('subagent.finished')
    const params = frames[0]?.params ?? {}
    check('一条宿主事件推一条 subagent.finished', frames.length === 1, `实际 ${String(frames.length)} 条`)
    check(
      'provider / agentId / parentSessionId / childSessionId 原样透传',
      params.provider === 'spawn' &&
        params.agentId === 'meta-child' &&
        params.parentSessionId === 'meta-parent' &&
        params.childSessionId === 'meta-child',
      clip(JSON.stringify(params)),
    )
    check('stopReason=completed → status=ok', params.status === 'ok' && params.stopReason === 'completed', clip(JSON.stringify(params)))
    check(
      'lastAssistantMessage 被包成 [{ type:"text", text }]',
      Array.isArray(params.lastAssistantMessage) &&
        params.lastAssistantMessage.length === 1 &&
        params.lastAssistantMessage[0]?.type === 'text' &&
        params.lastAssistantMessage[0]?.text === '做完了，证据在 a.ts:1',
      clip(JSON.stringify(params.lastAssistantMessage)),
    )
    check('subagent.finished 是通知帧（method + params，没有 id）', frames[0]?.method === 'subagent.finished', clip(JSON.stringify(frames[0])))
  } finally {
    handlers.dispose()
  }
}

// ── 3. 停止原因映射：completed 之外一律 error，没正文就省略键 ────────────────

console.log('\n[3] 停止原因与 lastAssistantMessage 的省略口径')
{
  const h = createFakeDeps(createSessionMap)
  const handlers = createHandlers(h.deps)
  try {
    h.emitSubagentEnded({
      provider: 'spawn',
      agentId: 'c1',
      parentSessionId: 'p1',
      childSessionId: 'c1',
      status: 'error',
      stopReason: 'aborted',
    })
    h.emitSubagentEnded({
      provider: 'spawn',
      agentId: 'c2',
      parentSessionId: 'p1',
      childSessionId: 'c2',
      status: 'error',
      stopReason: 'error',
      lastAssistantMessage: '',
    })
    // status 直接用宿主给的那份：即便 stopReason 不是 completed，宿主说 ok 就发 ok
    // （将来官方 maxTokensAsSuccess 那种口径变化不能被桥重算覆盖）。
    h.emitSubagentEnded({
      provider: 'spawn',
      agentId: 'c3',
      parentSessionId: 'p1',
      childSessionId: 'c3',
      status: 'ok',
      stopReason: 'error',
    })
    await flush()

    const frames = h.notificationsOf('subagent.finished')
    check('aborted → status=error，stopReason 仍是 aborted', frames[0]?.params?.status === 'error' && frames[0]?.params?.stopReason === 'aborted', clip(JSON.stringify(frames[0]?.params)))
    check('error → status=error', frames[1]?.params?.status === 'error' && frames[1]?.params?.stopReason === 'error', clip(JSON.stringify(frames[1]?.params)))
    check(
      'status 用宿主给的那份（stopReason=error 但宿主说 ok 就发 ok）',
      frames[2]?.params?.status === 'ok' && frames[2]?.params?.stopReason === 'error',
      clip(JSON.stringify(frames[2]?.params)),
    )
    check(
      '没产出正文时省略 lastAssistantMessage 键（不是空数组）',
      !('lastAssistantMessage' in (frames[0]?.params ?? {})) && !('lastAssistantMessage' in (frames[1]?.params ?? {})),
      clip(JSON.stringify([frames[0]?.params, frames[1]?.params])),
    )
  } finally {
    handlers.dispose()
  }
}

// ── 4. parentSessionId 换成客户端 sessionId ─────────────────────────────────

console.log('\n[4] parentSessionId 是客户端 sessionId，不是 numa 的 meta.id')
{
  // 默认假件：客户端 id 是 `s1`，numa 的 meta.id 是 `meta-s1`，两者故意不同。
  // 会话文件的文件名就是 meta.id（numa 的落盘规则），反向查询按它匹配。
  const h = createFakeDeps(createSessionMap, { sessionPath: '/fake/meta-s1.jsonl' })
  const handlers = createHandlers(h.deps)
  try {
    h.emitSubagentStarted({ parentSessionId: 'meta-s1', childSessionId: 'child-uuid' })
    h.emitSubagentEnded({
      provider: 'spawn',
      agentId: 'child-uuid',
      parentSessionId: 'meta-s1',
      childSessionId: 'child-uuid',
      status: 'ok',
      stopReason: 'completed',
    })
    // 嵌套队友：父会话本身是队友会话，不是客户端那条根会话，翻不出来要原样透传。
    h.emitSubagentStarted({ parentSessionId: 'meta-nested', childSessionId: 'grand-uuid' })
    await flush()

    const starts = h.notificationsOf('subagent.started')
    const ends = h.notificationsOf('subagent.finished')
    check(
      'started 的 parentSessionId 是客户端 sessionId（s1）',
      starts[0]?.params?.parentSessionId === 's1',
      clip(JSON.stringify(starts[0]?.params)),
    )
    check(
      'started 的 childSessionId 保持 numa 的 meta.id（不编别名）',
      starts[0]?.params?.childSessionId === 'child-uuid',
      clip(JSON.stringify(starts[0]?.params)),
    )
    check(
      'finished 的 parentSessionId 也是客户端 sessionId',
      ends[0]?.params?.parentSessionId === 's1',
      clip(JSON.stringify(ends[0]?.params)),
    )
    check(
      'finished 的 agentId / childSessionId 仍是 numa 的 meta.id',
      ends[0]?.params?.agentId === 'child-uuid' && ends[0]?.params?.childSessionId === 'child-uuid',
      clip(JSON.stringify(ends[0]?.params)),
    )
    check(
      '父会话不是当前会话（嵌套队友）：原样透传，不冒充客户端 id',
      starts[1]?.params?.parentSessionId === 'meta-nested',
      clip(JSON.stringify(starts[1]?.params)),
    )
  } finally {
    handlers.dispose()
  }
}

// ── 5. 卸载之后不再写帧 ──────────────────────────────────────────────────────

console.log('\n[5] dispose 之后两条事件都不再往 stdout 写')
{
  const h = createFakeDeps(createSessionMap)
  const handlers = createHandlers(h.deps)
  handlers.dispose()
  const before = h.notifications.length
  h.emitSubagentStarted({ parentSessionId: 'p', childSessionId: 'c' })
  h.emitSubagentEnded({
    provider: 'spawn',
    agentId: 'c',
    parentSessionId: 'p',
    childSessionId: 'c',
    status: 'ok',
    stopReason: 'completed',
  })
  await flush()
  check('卸载后两条子代理事件都退订干净（零新帧）', h.notifications.length === before, clip(JSON.stringify(h.notifications.slice(before))))
}

summarize()
