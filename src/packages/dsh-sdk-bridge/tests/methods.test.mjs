/**
 * @pneuma/dsh-sdk-bridge 的方法级测试：initialize 落实、三条命令、工作目录。
 *
 * 不起进程、不碰模型：`createHandlers(deps)` 收注入（`handlers.ts` 的 `HandlerDeps`），
 * 把 llm / mode / permissionPresets / goal / session 全换成假的，直接断言
 * 「客户端发了什么 → bridge 调了哪个服务、回了什么帧」。
 *
 * 钉住的线（每条都对着规范里一句原文）：
 *   1. `initialize` 校验并**落实** provider / model / reasoningEffort / cwd：名字不存在
 *      回 `-32602`，名字存在就真的调 `setModel` / `setEffort`（规范：握手失败不许回退默认）；
 *   2. 握手成功之前 `session/prompt` 与 `session/query` 回 `-32002`；
 *   3. 四条命令的识别边界：裸 `/permission` 与 `/compact extra` **不是**命令，
 *      按普通提示词投递；认出来的命令回 `{ kind:'command', execution:{ commandId, name, result:{ text } } }`；
 *   4. `/permission <preset>` 走 `permissionPresets.use`，未知预设回 `-32602` 并列出可选；
 *   5. `/plan` 与 `/plan off` 切协作模式，`/plan <文本>` 先切模式再把正文投出去；
 *   6. `/goal` 无参显示、pause/resume/clear 走 `goalAction`、`edit <文本>` 走
 *      `editByUser`、其余整行文本走 `create`；
 *   7. `session/working-directory/set`：路径不是「绝对 + 存在 + 目录」回 `-32602`；
 *      与当前目录相同回 `{ cwd }`（幂等）；不同目录回 `-32603` 并说清「创建后不可改」。
 *
 * 编译产物依赖：import 的是 `lib/packages/dsh-sdk-bridge/*.js`（理由见
 * `tests/_handlers-harness.mjs` 的文件头），跑之前先 `pnpm run build`。
 *
 * 运行：
 *   node src/packages/dsh-sdk-bridge/tests/methods.test.mjs
 *
 * @module @pneuma/dsh-sdk-bridge/tests/methods
 */
import { join } from 'node:path'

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

/** 打印汇总并按失败数定退出码。 */
function summarize() {
  const seconds = ((Date.now() - startedAt) / 1000).toFixed(1)
  console.log(`\n通过 ${String(passed)}，失败 ${String(failed)}（共 ${String(total)} 条断言，${seconds}s）`)
  process.exit(failed === 0 ? 0 : 1)
}

/** 一次合法的 initialize（假端点与假模型都在 harness 的清单里）。 */
const GOOD_INIT = { cwd: realCwd, provider: 'fake-provider', model: 'fake-model' }

console.log('@pneuma/dsh-sdk-bridge 方法级：initialize / 四条命令 / 工作目录（假 deps，不起进程）')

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

// ── 1. initialize：校验并落实 ────────────────────────────────────────────────

console.log('\n[1] initialize 校验并落实 provider / model / reasoningEffort / cwd')
{
  const h = createFakeDeps(createSessionMap)
  const handlers = createHandlers(h.deps)
  try {
    // 不存在的端点：-32602，且说清哪个名字不认。
    handlers.handle('initialize', { ...GOOD_INIT, provider: 'nope-provider' }, 1)
    check(
      '不存在的 provider → -32602',
      h.errors.at(-1)?.code === -32602,
      clip(JSON.stringify(h.errors.at(-1))),
    )
    check(
      '错误信息点名哪个端点不认、并列出可用的',
      typeof h.errors.at(-1)?.message === 'string' &&
        h.errors.at(-1).message.includes('nope-provider') &&
        h.errors.at(-1).message.includes('fake-provider'),
      clip(String(h.errors.at(-1)?.message)),
    )

    // 端点存在、模型不存在。
    handlers.handle('initialize', { ...GOOD_INIT, model: 'nope-model' }, 2)
    check('端点存在但模型不存在 → -32602', h.errors.at(-1)?.code === -32602, clip(JSON.stringify(h.errors.at(-1))))
    check(
      '错误信息列出该端点可用的模型',
      typeof h.errors.at(-1)?.message === 'string' && h.errors.at(-1).message.includes('fake-model'),
      clip(String(h.errors.at(-1)?.message)),
    )

    // 只给一项：路由半截生效，报错。
    handlers.handle('initialize', { cwd: realCwd, provider: 'fake-provider' }, 3)
    check('只给 provider 不给 model → -32602', h.errors.at(-1)?.code === -32602, clip(JSON.stringify(h.errors.at(-1))))

    // 三项必填（规范 types.ts:18-33：cwd / provider / model 都没有问号）。
    handlers.handle('initialize', {}, 20)
    check('三项全不给 → -32602', h.errors.at(-1)?.code === -32602, clip(JSON.stringify(h.errors.at(-1))))
    check('错误点名缺 cwd', String(h.errors.at(-1)?.message ?? '').includes('cwd'), clip(String(h.errors.at(-1)?.message)))
    handlers.handle('initialize', { provider: 'fake-provider', model: 'fake-model' }, 21)
    check('少 cwd → -32602', h.errors.at(-1)?.code === -32602, clip(JSON.stringify(h.errors.at(-1))))

    // 类型校验：糊弄值不能静默当成 false / 吞掉。
    handlers.handle('initialize', { ...GOOD_INIT, approvalRequests: 'yes' }, 22)
    check('approvalRequests 是字符串 → -32602', h.errors.at(-1)?.code === -32602, clip(JSON.stringify(h.errors.at(-1))))
    check('错误点名 approvalRequests', String(h.errors.at(-1)?.message ?? '').includes('approvalRequests'), clip(String(h.errors.at(-1)?.message)))
    handlers.handle('initialize', { ...GOOD_INIT, maxTokens: -5 }, 23)
    check('maxTokens 是负数 → -32602', h.errors.at(-1)?.code === -32602, clip(JSON.stringify(h.errors.at(-1))))
    handlers.handle('initialize', { ...GOOD_INIT, maxTokens: 1.5 }, 24)
    check('maxTokens 不是整数 → -32602', h.errors.at(-1)?.code === -32602, clip(JSON.stringify(h.errors.at(-1))))
    handlers.handle('initialize', { ...GOOD_INIT, capabilities: 'yes' }, 25)
    check('capabilities 是字符串 → -32602', h.errors.at(-1)?.code === -32602, clip(JSON.stringify(h.errors.at(-1))))
    handlers.handle('initialize', { ...GOOD_INIT, capabilities: { userQuestions: 'true' } }, 26)
    check('capabilities.userQuestions 是字符串 → -32602', h.errors.at(-1)?.code === -32602, clip(JSON.stringify(h.errors.at(-1))))
    handlers.handle('initialize', { ...GOOD_INIT, approvalRequests: true, maxTokens: 1234 }, 27)
    check(
      '合法的 approvalRequests + maxTokens 能握手成功',
      h.replies.some((item) => item.id === 27 && item.result?.serverInfo !== undefined),
      clip(JSON.stringify(h.replies.at(-1))),
    )

    // 合法的两项：无错误、真的调了 setModel。
    handlers.handle('initialize', { ...GOOD_INIT, model: 'second-model' }, 4)
    const okReply = h.replies.find((item) => item.id === 4)
    check('合法的 provider/model：回 serverInfo', okReply?.result?.serverInfo?.name === 'deepseek-harness-sdk-runtime', clip(JSON.stringify(okReply)))
    check(
      '合法的 provider/model 真的调了 ctx.llm.setModel',
      h.modelCalls.at(-1)?.provider === 'fake-provider' && h.modelCalls.at(-1)?.model === 'second-model',
      clip(JSON.stringify(h.modelCalls)),
    )

    // reasoningEffort：对得上的档位真的落地。
    handlers.handle('initialize', { ...GOOD_INIT, reasoningEffort: 'high' }, 5)
    check(
      'reasoningEffort=high 调了 setEffort(high, quiet=true)',
      h.effortCalls.at(-1)?.effort === 'high' && h.effortCalls.at(-1)?.quiet === true,
      clip(JSON.stringify(h.effortCalls)),
    )

    // 对不上的档位：-32602 并列出可选值，不静默忽略。
    handlers.handle('initialize', { ...GOOD_INIT, reasoningEffort: 'medium' }, 6)
    check('reasoningEffort=medium → -32602', h.errors.at(-1)?.code === -32602, clip(JSON.stringify(h.errors.at(-1))))
    check(
      '错误信息列出 numa 的可选档位',
      typeof h.errors.at(-1)?.message === 'string' &&
        ['default', 'off', 'low', 'high', 'max'].every((level) => h.errors.at(-1).message.includes(level)),
      clip(String(h.errors.at(-1)?.message)),
    )

    handlers.handle('initialize', { ...GOOD_INIT, reasoningEffort: '' }, 7)
    check('reasoningEffort 是空串 → -32602', h.errors.at(-1)?.code === -32602, clip(JSON.stringify(h.errors.at(-1))))

    // 模型不支持这一档：服务抛错 → -32602，消息带服务的原话。
    h.setEffortError('这个模型没声明思考能力，只有「默认」可选')
    handlers.handle('initialize', { ...GOOD_INIT, reasoningEffort: 'max' }, 8)
    check(
      '模型没有这一档时 setEffort 的错变成 -32602',
      h.errors.at(-1)?.code === -32602 && String(h.errors.at(-1)?.message).includes('没声明思考能力'),
      clip(JSON.stringify(h.errors.at(-1))),
    )
    h.setEffortError(null)

    // maxTokens：合法的正整数真的落到 ctx.llm.setOutputCap，不当成「收下不生效」。
    const capCallsBefore = h.outputCapCalls.length
    handlers.handle('initialize', { ...GOOD_INIT, maxTokens: 1234 }, 9)
    check(
      'maxTokens 合法 → 握手成功',
      h.replies.some((item) => item.id === 9 && item.result?.serverInfo !== undefined),
      clip(JSON.stringify(h.replies.at(-1))),
    )
    check(
      'maxTokens 1234 真的落到 ctx.llm.setOutputCap',
      h.outputCapCalls.length === capCallsBefore + 1 && h.outputCapCalls.at(-1) === 1234,
      clip(JSON.stringify(h.outputCapCalls)),
    )

    // 不给 maxTokens 的 initialize 不许去动会话已有的上限（不是「清成无上限」）。
    const capsAfterFirst = h.outputCapCalls.length
    handlers.handle('initialize', GOOD_INIT, 27)
    check(
      'initialize 不带 maxTokens 时不再调 setOutputCap（不误清上限）',
      h.outputCapCalls.length === capsAfterFirst,
      clip(JSON.stringify(h.outputCapCalls)),
    )

    // cwd：相对路径 / 不存在的目录都算参数错。
    handlers.handle('initialize', { ...GOOD_INIT, cwd: '.' }, 10)
    check('cwd 是相对路径 → -32602', h.errors.at(-1)?.code === -32602, clip(JSON.stringify(h.errors.at(-1))))
    handlers.handle('initialize', { ...GOOD_INIT, cwd: join(realCwd, 'no-such-dir-xyz') }, 11)
    check('cwd 不存在 → -32602', h.errors.at(-1)?.code === -32602, clip(JSON.stringify(h.errors.at(-1))))
  } finally {
    handlers.dispose()
  }

  // initialize.cwd 真的要落到新建会话上（numa 只在新建时吃 cwd）。
  const fresh = createFakeDeps(createSessionMap, { bind: false })
  const freshHandlers = createHandlers(fresh.deps)
  try {
    freshHandlers.handle('initialize', { ...GOOD_INIT, model: 'second-model', maxTokens: 512 }, 1)
    freshHandlers.handle('session/query', { sessionId: 's1', contentBlocks: [{ type: 'text', text: '你好' }] }, 2)
    await flush()
    check(
      '新建会话时把 initialize.cwd 交给 session.open',
      fresh.openedArgs[0]?.cwd === realCwd && fresh.openedArgs[0]?.filePath === undefined,
      clip(JSON.stringify(fresh.openedArgs)),
    )
    check(
      '新建会话之后把 initialize 的模型再落一次（模型选择按会话存）',
      fresh.modelCalls.length === 2 && fresh.modelCalls[1]?.model === 'second-model',
      clip(JSON.stringify(fresh.modelCalls)),
    )
    check(
      '新建会话之后把 maxTokens 也再落一次（上限同样按会话存）',
      fresh.outputCapCalls.length === 2 && fresh.outputCapCalls[1] === 512,
      clip(JSON.stringify(fresh.outputCapCalls)),
    )
    // setModel 每次都往会话日志追加一条 state 记录：第二条提示词不许再落一次。
    freshHandlers.handle('session/prompt', { sessionId: 's1', contentBlocks: [{ type: 'text', text: '再说一句' }] }, 3)
    await flush()
    check(
      '同一条会话的后续投递不再重复写模型选择（避免日志翻倍）',
      fresh.modelCalls.length === 2,
      clip(JSON.stringify(fresh.modelCalls)),
    )
    check(
      '同一条会话的后续投递不再重复写 maxTokens',
      fresh.outputCapCalls.length === 2,
      clip(JSON.stringify(fresh.outputCapCalls)),
    )
  } finally {
    freshHandlers.dispose()
  }
}

// ── 2. 未握手：session/prompt 与 session/query 都拒 ───────────────────────────

console.log('\n[2] initialize 成功之前，投递类请求一律拒绝')
{
  const h = createFakeDeps(createSessionMap)
  const handlers = createHandlers(h.deps)
  try {
    handlers.handle('session/prompt', { sessionId: 's1', contentBlocks: [{ type: 'text', text: '你好' }] }, 1)
    await flush()
    check('未 initialize 的 session/prompt → -32002', h.errors.at(-1)?.code === -32002, clip(JSON.stringify(h.errors.at(-1))))

    handlers.handle('session/query', { sessionId: 's1', contentBlocks: [{ type: 'text', text: '你好' }] }, 2)
    await flush()
    check('未 initialize 的 session/query → -32002', h.errors.at(-1)?.code === -32002, clip(JSON.stringify(h.errors.at(-1))))
    check('被拒的投递一条都没投出去', h.followups.length === 0, clip(JSON.stringify(h.followups)))

    // 另外两个「requires initialization」的方法：resume 与 wait。
    handlers.handle('session/resume', { sessionId: 's1' }, 7)
    await flush()
    check('未 initialize 的 session/resume → -32002', h.errors.at(-1)?.code === -32002, clip(JSON.stringify(h.errors.at(-1))))
    handlers.handle('session/wait', { sessionId: 's1' }, 8)
    await flush()
    check('未 initialize 的 session/wait → -32002', h.errors.at(-1)?.code === -32002, clip(JSON.stringify(h.errors.at(-1))))

    // initialize 失败（端点不存在）不算握手成功：之后仍然拒。
    handlers.handle('initialize', { ...GOOD_INIT, provider: 'nope' }, 3)
    handlers.handle('session/prompt', { sessionId: 's1', contentBlocks: [{ type: 'text', text: '你好' }] }, 4)
    await flush()
    check('initialize 失败之后仍未握手（prompt 继续 -32002）', h.errors.at(-1)?.code === -32002, clip(JSON.stringify(h.errors.at(-1))))

    handlers.handle('initialize', GOOD_INIT, 5)
    handlers.handle('session/prompt', { sessionId: 's1', contentBlocks: [{ type: 'text', text: '你好' }] }, 6)
    await flush()
    const reply = h.replies.find((item) => item.id === 6)
    check('握手成功之后 session/prompt 正常回 messageId', typeof reply?.result?.messageId === 'string', clip(JSON.stringify(reply)))
    check('握手成功之后投递真的到了 agent', h.followups.at(-1)?.text === '你好', clip(JSON.stringify(h.followups)))
  } finally {
    handlers.dispose()
  }
}

// ── 3. 命令：识别边界与三条命令的落点 ────────────────────────────────────────

console.log('\n[3] 命令：/compact /permission /plan /goal 与识别边界')
{
  const h = createFakeDeps(createSessionMap, {
    goalView: { objective: '把协议补完', phase: 'active', rounds: 2, maxRounds: 20 },
  })
  const handlers = createHandlers(h.deps)
  try {
    handlers.handle('initialize', GOOD_INIT, 1)

    /** 发一条 session/query 并让异步分支跑完。 */
    const query = async (text, id) => {
      handlers.handle('session/query', { sessionId: 's1', contentBlocks: [{ type: 'text', text }] }, id)
      await flush()
      return { reply: h.replies.find((item) => item.id === id), error: h.errors.find((item) => item.id === id) }
    }

    // 识别边界：裸 /permission 与带参数的 /compact 都不是命令。
    const barePermission = await query('/permission', 10)
    check(
      '裸 /permission 不是命令，按普通提示词投递',
      barePermission.reply?.result?.kind === 'prompt' && h.presetCalls.length === 0,
      clip(JSON.stringify({ reply: barePermission.reply, presetCalls: h.presetCalls })),
    )
    check('裸 /permission 的正文原样投给 agent', h.followups.at(-1)?.text === '/permission', clip(JSON.stringify(h.followups.at(-1))))

    const compactExtra = await query('/compact extra', 11)
    check(
      '/compact extra 不是命令（/compact 不收参数）',
      compactExtra.reply?.result?.kind === 'prompt' && h.compactRunCount() === 0,
      clip(JSON.stringify({ reply: compactExtra.reply, runs: h.compactRunCount() })),
    )

    // /compact：走 compact 服务。
    const compact = await query('/compact', 12)
    check('/compact 回 kind=command', compact.reply?.result?.kind === 'command', clip(JSON.stringify(compact.reply)))
    check('/compact 的 execution.name 是 compact', compact.reply?.result?.execution?.name === 'compact', clip(JSON.stringify(compact.reply?.result?.execution)))
    check('/compact 真的调了 ctx.compact.run', h.compactRunCount() === 1, `实际 ${String(h.compactRunCount())} 次`)
    check('command 结果带 result.text（字符串）', typeof compact.reply?.result?.execution?.result?.text === 'string', clip(JSON.stringify(compact.reply?.result?.execution)))

    // /permission：走预设服务。
    const permission = await query('/permission safe', 13)
    check('/permission <preset> 回 kind=command', permission.reply?.result?.kind === 'command', clip(JSON.stringify(permission.reply)))
    check('/permission 的 execution.name 是 permission', permission.reply?.result?.execution?.name === 'permission', clip(JSON.stringify(permission.reply?.result?.execution)))
    check('/permission 调了 use("safe")', h.presetCalls.join(',') === 'safe', clip(JSON.stringify(h.presetCalls)))
    check(
      '/permission 的 result.text 非空',
      typeof permission.reply?.result?.execution?.result?.text === 'string' && permission.reply.result.execution.result.text !== '',
      clip(JSON.stringify(permission.reply?.result?.execution?.result)),
    )

    // 未知预设：JSON-RPC 错误，且不回退成普通提示词。
    const badPreset = await query('/permission nope', 14)
    check('未知预设 → -32602', badPreset.error?.code === -32602, clip(JSON.stringify(badPreset.error)))
    check(
      '未知预设的错误列出可选项',
      typeof badPreset.error?.message === 'string' && badPreset.error.message.includes('safe') && badPreset.error.message.includes('full-access'),
      clip(String(badPreset.error?.message)),
    )
    check('未知预设没有落到普通提示词', badPreset.reply === undefined, clip(JSON.stringify(badPreset.reply)))

    // /plan 与 /plan off：切协作模式。
    const plan = await query('/plan', 15)
    check('/plan 回 kind=command', plan.reply?.result?.kind === 'command', clip(JSON.stringify(plan.reply)))
    check('/plan 切到计划模式（mode.setMode("plan")）', h.modeCalls.at(-1) === 'plan', clip(JSON.stringify(h.modeCalls)))
    check(
      '/plan 的 result.text 提到计划模式',
      String(plan.reply?.result?.execution?.result?.text ?? '').includes('计划'),
      clip(JSON.stringify(plan.reply?.result?.execution?.result)),
    )

    const planOff = await query('/plan off', 16)
    check('/plan off 回 kind=command', planOff.reply?.result?.kind === 'command', clip(JSON.stringify(planOff.reply)))
    check('/plan off 切回执行模式（mode.setMode("build")）', h.modeCalls.at(-1) === 'build', clip(JSON.stringify(h.modeCalls)))

    // /plan <文本>：先切模式，再投递正文。
    const beforeFollowups = h.followups.length
    const planBody = await query('/plan 先看仓库结构', 17)
    check('/plan <文本> 回 kind=command', planBody.reply?.result?.kind === 'command', clip(JSON.stringify(planBody.reply)))
    check('/plan <文本> 先切计划模式', h.modeCalls.at(-1) === 'plan', clip(JSON.stringify(h.modeCalls)))
    check(
      '/plan <文本> 把正文当普通提示词投出去',
      h.followups.length === beforeFollowups + 1 && h.followups.at(-1)?.text === '先看仓库结构',
      clip(JSON.stringify(h.followups.at(-1))),
    )
    check(
      '/plan <文本> 投递时带上了入队回执的 messageId',
      h.notificationsOf('session.event').some((item) => item.params?.event?.type === 'agent/inbox/spliced'),
      clip(JSON.stringify(h.notificationsOf('session.event').map((item) => item.params?.event?.type))),
    )

    // /goal：无参显示、pause、clear、edit、create；每条改状态的分支都要落会话日志。
    const goalShow = await query('/goal', 18)
    check('/goal 无参回 kind=command', goalShow.reply?.result?.kind === 'command', clip(JSON.stringify(goalShow.reply)))
    check(
      '/goal 无参显示当前目标',
      String(goalShow.reply?.result?.execution?.result?.text ?? '').includes('把协议补完'),
      clip(JSON.stringify(goalShow.reply?.result?.execution?.result)),
    )
    check('/goal 无参不写会话日志（没改状态）', h.goalPersists.length === 0, `实际 ${String(h.goalPersists.length)} 次`)

    const goalPause = await query('/goal pause', 19)
    check('/goal pause 走 goalAction("pause")', h.goalActions.join(',') === 'pause', clip(JSON.stringify(h.goalActions)))
    check(
      '/goal pause 的 result.text 非空',
      String(goalPause.reply?.result?.execution?.result?.text ?? '').includes('暂停'),
      clip(JSON.stringify(goalPause.reply?.result?.execution?.result)),
    )
    check('pause 只由 goalAction 内部落一次会话日志（桥不重复写）', h.goalPersists.length === 1, `实际 ${String(h.goalPersists.length)} 次`)

    const persistsBeforeClear = h.goalPersists.length
    const goalClear = await query('/goal clear', 22)
    check('/goal clear 走 goalAction("clear")', h.goalActions.at(-1) === 'clear', clip(JSON.stringify(h.goalActions)))
    check(
      'clear 只新增一条 goal 状态（桥不再重复落盘）',
      h.goalPersists.length === persistsBeforeClear + 1,
      `实际新增 ${String(h.goalPersists.length - persistsBeforeClear)} 条`,
    )
    check('清空写回日志的快照是 null（盖掉上一条真目标）', h.goalPersists.at(-1) === null, clip(JSON.stringify(h.goalPersists.at(-1))))

    const goalEdit = await query('/goal edit 换成新目标', 20)
    check(
      '/goal edit <文本> 走 editByUser({objective})',
      h.goalEdits.at(-1)?.objective === '换成新目标',
      clip(JSON.stringify(h.goalEdits)),
    )
    check(
      '/goal edit 的 result.text 说清新目标',
      String(goalEdit.reply?.result?.execution?.result?.text ?? '').includes('换成新目标'),
      clip(JSON.stringify(goalEdit.reply?.result?.execution?.result)),
    )
    check('/goal edit 之后落了一次会话日志', h.goalPersists.length === 3, `实际 ${String(h.goalPersists.length)} 次`)

    const goalCreate = await query('/goal 做一个搜索命令', 21)
    check('/goal <文本> 走 goals.create', h.goalCreates.at(-1)?.objective === '做一个搜索命令', clip(JSON.stringify(h.goalCreates)))
    check(
      '/goal <文本> 的 result.text 说清已建立',
      String(goalCreate.reply?.result?.execution?.result?.text ?? '').includes('目标已建立'),
      clip(JSON.stringify(goalCreate.reply?.result?.execution?.result)),
    )
    check('/goal <文本> 之后落了一次会话日志', h.goalPersists.length === 4, `实际 ${String(h.goalPersists.length)} 次`)
    check(
      '建目标写回日志的快照带着新目标原文',
      h.goalPersists.at(-1)?.objective === '做一个搜索命令',
      clip(JSON.stringify(h.goalPersists.at(-1))),
    )
  } finally {
    handlers.dispose()
  }

  // 命令服务报错要变成 JSON-RPC 错误，不能变成「看起来成功但什么都没做」。
  const failing = createFakeDeps(createSessionMap, { goalCreateError: '本会话已经有目标在跑' })
  const failingHandlers = createHandlers(failing.deps)
  try {
    failingHandlers.handle('initialize', GOOD_INIT, 1)
    failingHandlers.handle('session/query', { sessionId: 's1', contentBlocks: [{ type: 'text', text: '/goal 再来一个' }] }, 2)
    await flush()
    check('goals.create 失败 → JSON-RPC 错误（不回成功帧）', failing.errors.at(-1)?.code === -32603, clip(JSON.stringify(failing.errors.at(-1))))
    check('建目标失败不写会话日志（状态没变）', failing.goalPersists.length === 0, `实际 ${String(failing.goalPersists.length)} 次`)
    check(
      '错误信息带服务给的原因',
      String(failing.errors.at(-1)?.message ?? '').includes('已经有目标'),
      clip(String(failing.errors.at(-1)?.message)),
    )
    check('失败时不回 kind=command（没有假成功）', failing.replies.every((item) => item.id !== 2), clip(JSON.stringify(failing.replies)))
  } finally {
    failingHandlers.dispose()
  }
}

// ── 4. session/working-directory ─────────────────────────────────────────────

console.log('\n[4] working-directory：get 会建会话、set 校验路径、同目录幂等、换目录 -32603')
{
  const h = createFakeDeps(createSessionMap, { cwd: realCwd })
  const handlers = createHandlers(h.deps)
  try {
    /** 发一条工作目录请求并等异步分支跑完。 */
    const call = async (method, params, id) => {
      handlers.handle(method, params, id)
      await flush()
      return { reply: h.replies.find((item) => item.id === id), error: h.errors.find((item) => item.id === id) }
    }

    const got = await call('session/working-directory/get', { sessionId: 's1' }, 1)
    check('get 回当前会话的 cwd', got.reply?.result?.cwd === realCwd, clip(JSON.stringify(got.reply ?? got.error)))

    // 同一条目录：幂等成功（客户端恢复会话后常会再 set 一次）。
    const same = await call('session/working-directory/set', { sessionId: 's1', path: realCwd }, 2)
    check('与当前目录相同 → { cwd }', same.reply?.result?.cwd === realCwd, clip(JSON.stringify(same.reply ?? same.error)))
    check('同目录不报错', h.errors.length === 0, clip(JSON.stringify(h.errors)))

    // 相对路径。
    const relative = await call('session/working-directory/set', { sessionId: 's1', path: 'src' }, 3)
    check('相对路径 → -32602', relative.error?.code === -32602, clip(JSON.stringify(relative.error)))
    check('相对路径的错误说清要绝对路径', String(relative.error?.message ?? '').includes('绝对路径'), clip(String(relative.error?.message)))

    // 不存在的目录。
    const missing = await call('session/working-directory/set', { sessionId: 's1', path: join(realCwd, 'no-such-dir-xyz') }, 4)
    check('不存在的目录 → -32602', missing.error?.code === -32602, clip(JSON.stringify(missing.error)))
    check('不存在的错误说清目录不存在', String(missing.error?.message ?? '').includes('不存在'), clip(String(missing.error?.message)))

    // 存在但是文件。
    const file = await call('session/working-directory/set', { sessionId: 's1', path: import.meta.filename }, 5)
    check('路径是文件而不是目录 → -32602', file.error?.code === -32602, clip(JSON.stringify(file.error)))
    check('文件的错误说清不是目录', String(file.error?.message ?? '').includes('不是目录'), clip(String(file.error?.message)))

    // path 类型不对。
    const wrongType = await call('session/working-directory/set', { sessionId: 's1', path: 42 }, 6)
    check('path 不是字符串 → -32602', wrongType.error?.code === -32602, clip(JSON.stringify(wrongType.error)))

    // 换一个真实存在的目录：numa 结构上做不到，必须如实报错。
    const changed = await call('session/working-directory/set', { sessionId: 's1', path: join(realCwd, 'src') }, 7)
    check('换目录 → -32603', changed.error?.code === -32603, clip(JSON.stringify(changed.error)))
    check(
      '换目录的错误说清「会话数据、创建后不可改」并给出新开会话的办法',
      String(changed.error?.message ?? '').includes('会话自己的数据') &&
        String(changed.error?.message ?? '').includes('创建后不可改') &&
        String(changed.error?.message ?? '').includes('新开一条会话'),
      clip(String(changed.error?.message)),
    )
    check('换目录没有回成功帧', changed.reply === undefined, clip(JSON.stringify(changed)))
  } finally {
    handlers.dispose()
  }

  // 规范：get / set 对未知 sessionId 都会建会话（协议 README:56）。
  const fresh = createFakeDeps(createSessionMap, { bind: false, cwd: realCwd })
  const freshHandlers = createHandlers(fresh.deps)
  try {
    freshHandlers.handle('initialize', GOOD_INIT, 1)
    freshHandlers.handle('session/working-directory/get', { sessionId: 'fresh-s1' }, 2)
    await flush()
    check(
      'get 遇到未知会话会新建（session.open 收到 initialize.cwd）',
      fresh.openedArgs.length === 1 && fresh.openedArgs[0]?.cwd === realCwd,
      clip(JSON.stringify(fresh.openedArgs)),
    )
    check(
      'get 回的是新建会话的 cwd',
      fresh.replies.find((item) => item.id === 2)?.result?.cwd === realCwd,
      clip(JSON.stringify(fresh.replies)),
    )
  } finally {
    freshHandlers.dispose()
  }
}

// ── 5. session/wait：未知会话立刻拒，不进等待循环 ─────────────────────────────

console.log('\n[5] session/wait：未创建过的会话 id 立刻报错')
{
  const h = createFakeDeps(createSessionMap, { bind: false })
  const handlers = createHandlers(h.deps)
  try {
    handlers.handle('initialize', GOOD_INIT, 1)
    handlers.handle('session/wait', { sessionId: 'never-created' }, 2)
    await flush()
    check('未知会话 → 立刻回 -32602（不是挂 30 分钟）', h.errors.at(-1)?.code === -32602, clip(JSON.stringify(h.errors.at(-1))))
    check(
      '错误说清 wait 不会创建会话',
      String(h.errors.at(-1)?.message ?? '').includes('不会创建会话'),
      clip(String(h.errors.at(-1)?.message)),
    )
    check('没有留下任何挂着的等待（否则会拖到超时）', h.replies.filter((item) => item.id === 2).length === 0, clip(JSON.stringify(h.replies)))

    // 已绑定且本来就空闲：轮询看到 isRunning=false，静置复看后回 {}。
    const bound = createFakeDeps(createSessionMap)
    const boundHandlers = createHandlers(bound.deps)
    try {
      boundHandlers.handle('initialize', GOOD_INIT, 1)
      boundHandlers.handle('session/wait', { sessionId: 's1' }, 2)
      await new Promise((done) => setTimeout(done, 450))
      check(
        '已绑定且本来就空闲的会话立刻回 {}（不挂 30 分钟）',
        bound.replies.filter((item) => item.id === 2).length === 1 &&
          JSON.stringify(bound.replies.find((item) => item.id === 2)?.result) === '{}' &&
          bound.errors.length === 0,
        clip(JSON.stringify({ replies: bound.replies, errors: bound.errors })),
      )
    } finally {
      boundHandlers.dispose()
    }
  } finally {
    handlers.dispose()
  }
}

// ── 5b. session/resume：本进程没绑过就查落盘映射（跨进程恢复） ────────────────

console.log('\n[5b] session/resume：落盘映射可跨进程恢复；文件不在要报清楚')
{
  // 内存里一条都没有，落盘映射里记着两条：一条文件在、一条文件已经没了。
  const h = createFakeDeps(createSessionMap, { bind: false })
  const looked = []
  h.deps.sessionStore = {
    remember() {},
    lookup(sessionId) {
      looked.push(sessionId)
      if (sessionId === 'persisted-s1') return { filePath: '/sessions/persisted-s1.jsonl' }
      if (sessionId === 'gone-s1') return { missing: '/sessions/gone-s1.jsonl' }
      return undefined
    },
  }
  const handlers = createHandlers(h.deps)
  try {
    handlers.handle('initialize', GOOD_INIT, 1)
    handlers.handle('session/resume', { sessionId: 'persisted-s1' }, 2)
    await flush()
    check('resume 查了落盘映射', looked.includes('persisted-s1'), clip(JSON.stringify(looked)))
    check(
      'resume 打开了落盘映射里记的那条日志',
      h.openedArgs.at(-1)?.filePath === '/sessions/persisted-s1.jsonl',
      clip(JSON.stringify(h.openedArgs)),
    )
    check(
      'resume 成功回 {}',
      JSON.stringify(h.replies.find((item) => item.id === 2)?.result) === '{}',
      clip(JSON.stringify(h.replies.find((item) => item.id === 2))),
    )
    check(
      'resume 之后内存映射也绑上了（后续 wait / query 认得这条会话）',
      h.deps.sessions.filePathFor('persisted-s1') === '/sessions/persisted-s1.jsonl',
      clip(JSON.stringify(h.deps.sessions.filePathFor('persisted-s1'))),
    )
  } finally {
    handlers.dispose()
  }

  // 映射在、日志文件已经不在：-32602，且说清是文件没了，不许去 open 一个不存在的路径。
  const gone = createFakeDeps(createSessionMap, { bind: false })
  gone.deps.sessionStore = {
    remember() {},
    lookup: (sessionId) => (sessionId === 'gone-s1' ? { missing: '/sessions/gone-s1.jsonl' } : undefined),
  }
  const goneHandlers = createHandlers(gone.deps)
  try {
    goneHandlers.handle('initialize', GOOD_INIT, 1)
    goneHandlers.handle('session/resume', { sessionId: 'gone-s1' }, 2)
    await flush()
    check('落盘映射的日志文件不在 → -32602', gone.errors.at(-1)?.code === -32602, clip(JSON.stringify(gone.errors.at(-1))))
    check(
      '错误说清「日志文件已经不在了」并给出路',
      String(gone.errors.at(-1)?.message ?? '').includes('日志文件已经不在了'),
      clip(String(gone.errors.at(-1)?.message)),
    )
    check('文件不在时没有去 open', gone.openedArgs.length === 0, clip(JSON.stringify(gone.openedArgs)))
  } finally {
    goneHandlers.dispose()
  }

  // 谁都没记过：仍是原来的「没有映射」错误。
  const unknown = createFakeDeps(createSessionMap, { bind: false })
  unknown.deps.sessionStore = { remember() {}, lookup: () => undefined }
  const unknownHandlers = createHandlers(unknown.deps)
  try {
    unknownHandlers.handle('initialize', GOOD_INIT, 1)
    unknownHandlers.handle('session/resume', { sessionId: 'never-s1' }, 2)
    await flush()
    check('落盘映射也没有 → -32602', unknown.errors.at(-1)?.code === -32602, clip(JSON.stringify(unknown.errors.at(-1))))
    check(
      '错误仍是「没有会话映射」',
      String(unknown.errors.at(-1)?.message ?? '').includes('没有 sessionId=never-s1 的会话映射'),
      clip(String(unknown.errors.at(-1)?.message)),
    )
  } finally {
    unknownHandlers.dispose()
  }
}

// ── 6. contentBlocks：空白、纯图片、命令 + 额外块 ────────────────────────────

console.log('\n[6] contentBlocks 校验：空白拒绝、纯图片放行、命令独占文本块')
{
  const h = createFakeDeps(createSessionMap)
  const handlers = createHandlers(h.deps)
  try {
    handlers.handle('initialize', GOOD_INIT, 1)

    /** 发一条投递请求并让异步分支跑完。 */
    const send = async (method, blocks, id) => {
      handlers.handle(method, { sessionId: 's1', contentBlocks: blocks }, id)
      await flush()
      return { reply: h.replies.find((item) => item.id === id), error: h.errors.find((item) => item.id === id) }
    }

    // 症状 a：只含空白的文本块不能再当普通提示词投出去。
    const blank = await send('session/prompt', [{ type: 'text', text: '   \n\t  ' }], 10)
    check('只含空白的文本块 → -32602', blank.error?.code === -32602, clip(JSON.stringify(blank.error)))
    check('空白输入一条都没投出去', h.followups.length === 0, clip(JSON.stringify(h.followups)))

    // 空数组同样拒绝。
    const emptyArray = await send('session/prompt', [], 11)
    check('空 contentBlocks 数组 → -32602', emptyArray.error?.code === -32602, clip(JSON.stringify(emptyArray.error)))

    // 症状 b：纯图片输入必须放行（规范：image-only input is allowed）。
    const imageOnly = await send(
      'session/prompt',
      [{ type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' }],
      12,
    )
    check('纯图片输入放行，回 messageId', typeof imageOnly.reply?.result?.messageId === 'string', clip(JSON.stringify(imageOnly.reply ?? imageOnly.error)))
    check(
      '纯图片投递时正文是空串、图片带上',
      h.followups.at(-1)?.text === '' && h.followups.at(-1)?.images?.length === 1,
      clip(JSON.stringify(h.followups.at(-1))),
    )

    // 症状 c：命令只认第一个文本块；还有别的文本块 → 执行前拒绝，绝不合并。
    const modeBefore = h.modeCalls.length
    const merged = await send(
      'session/query',
      [
        { type: 'text', text: '/plan off' },
        { type: 'text', text: '额外一行' },
      ],
      13,
    )
    check('命令 + 第二个文本块 → -32602（不合并成「带正文的 /plan」）', merged.error?.code === -32602, clip(JSON.stringify(merged.error)))
    check('被拒的命令没有执行（模式没被切走）', h.modeCalls.length === modeBefore, clip(JSON.stringify(h.modeCalls)))
    check('第二个文本块没有被当成正文投出去', h.followups.length === 1, clip(JSON.stringify(h.followups)))
    check(
      '错误说清命令必须独占文本块',
      String(merged.error?.message ?? '').includes('独占'),
      clip(String(merged.error?.message)),
    )

    // 命令 + 非编码（引用式）图片：规范要求拒绝。
    const durableImage = await send(
      'session/query',
      [
        { type: 'text', text: '/compact' },
        { type: 'image', url: 'https://example.invalid/p.png' },
      ],
      14,
    )
    check('命令 + 引用式图片 → -32602', durableImage.error?.code === -32602, clip(JSON.stringify(durableImage.error)))

    // 命令 + 别的内容块类型：规范要求拒绝。
    const otherBlock = await send(
      'session/query',
      [
        { type: 'text', text: '/compact' },
        { type: 'file', path: 'a.txt' },
      ],
      15,
    )
    check('命令 + 其它块类型 → -32602', otherBlock.error?.code === -32602, clip(JSON.stringify(otherBlock.error)))

    // 命令 + 编码图片：放行。
    const runsBefore = h.compactRunCount()
    const withImage = await send(
      'session/query',
      [
        { type: 'text', text: '/compact' },
        { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' },
      ],
      16,
    )
    check('命令 + 编码图片放行', withImage.reply?.result?.kind === 'command', clip(JSON.stringify(withImage.reply ?? withImage.error)))
    check('命令照常执行', h.compactRunCount() === runsBefore + 1, `实际 ${String(h.compactRunCount())} 次`)

    // 纯图片的命令查询：没有文本块，不认命令，按普通提示词投递。
    const imageOnlyQuery = await send('session/query', [{ type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' }], 17)
    check('纯图片的 session/query 按普通提示词投递', imageOnlyQuery.reply?.result?.kind === 'prompt', clip(JSON.stringify(imageOnlyQuery.reply ?? imageOnlyQuery.error)))
  } finally {
    handlers.dispose()
  }
}

// ── 7. 中文命令别名 ─────────────────────────────────────────────────────────

console.log('\n[7] 中文别名：/压缩 /权限 /计划 /目标')
{
  const h = createFakeDeps(createSessionMap, {
    goalView: { objective: '把协议补完', phase: 'active', rounds: 1, maxRounds: 20 },
  })
  const handlers = createHandlers(h.deps)
  try {
    handlers.handle('initialize', GOOD_INIT, 1)
    const query = async (text, id) => {
      handlers.handle('session/query', { sessionId: 's1', contentBlocks: [{ type: 'text', text }] }, id)
      await flush()
      return { reply: h.replies.find((item) => item.id === id), error: h.errors.find((item) => item.id === id) }
    }

    const plan = await query('/计划', 10)
    check('/计划 等价于 /plan', plan.reply?.result?.execution?.name === 'plan', clip(JSON.stringify(plan.reply ?? plan.error)))
    check('/计划 切到计划模式', h.modeCalls.at(-1) === 'plan', clip(JSON.stringify(h.modeCalls)))

    const planOff = await query('/计划 off', 11)
    check('/计划 off 切回执行模式', planOff.reply?.result?.execution?.name === 'plan' && h.modeCalls.at(-1) === 'build', clip(JSON.stringify({ reply: planOff.reply, modeCalls: h.modeCalls })))

    const permission = await query('/权限 safe', 12)
    check('/权限 <preset> 等价于 /permission', permission.reply?.result?.execution?.name === 'permission', clip(JSON.stringify(permission.reply ?? permission.error)))
    check('/权限 调了 use("safe")', h.presetCalls.at(-1) === 'safe', clip(JSON.stringify(h.presetCalls)))

    const barePermission = await query('/权限', 13)
    check('裸 /权限 仍然不是命令（按普通提示词投递）', barePermission.reply?.result?.kind === 'prompt', clip(JSON.stringify(barePermission.reply ?? barePermission.error)))

    const compact = await query('/压缩', 14)
    check('/压缩 等价于 /compact', compact.reply?.result?.execution?.name === 'compact', clip(JSON.stringify(compact.reply ?? compact.error)))

    const compactExtra = await query('/压缩 多余参数', 15)
    check('/压缩 带参数不是命令', compactExtra.reply?.result?.kind === 'prompt', clip(JSON.stringify(compactExtra.reply ?? compactExtra.error)))

    const goalShow = await query('/目标', 16)
    check('/目标 无参显示当前目标', String(goalShow.reply?.result?.execution?.result?.text ?? '').includes('把协议补完'), clip(JSON.stringify(goalShow.reply?.result ?? goalShow.error)))

    const goalCreate = await query('/目标 做个搜索命令', 17)
    check('/目标 <文本> 走 goals.create', h.goalCreates.at(-1)?.objective === '做个搜索命令', clip(JSON.stringify(h.goalCreates)))
    check('/目标 <文本> 起了一轮（正文投了出去）', h.followups.at(-1)?.text === '做个搜索命令', clip(JSON.stringify(h.followups.at(-1))))
    check('/目标 <文本> 的应答是 command', goalCreate.reply?.result?.kind === 'command', clip(JSON.stringify(goalCreate.reply ?? goalCreate.error)))
  } finally {
    handlers.dispose()
  }
}

// ── 8. /goal <目标> 起一轮 + pendingCommandId 先记后投 ───────────────────────

console.log('\n[8] /goal <目标> 真的起一轮；turn-end 落在投递当拍也不丢 completed')
{
  // 常规时序：建完目标 → 投递 → turn-end 才发 completed。
  const h = createFakeDeps(createSessionMap)
  const handlers = createHandlers(h.deps)
  try {
    handlers.handle('initialize', GOOD_INIT, 1)
    handlers.handle('session/query', { sessionId: 's1', contentBlocks: [{ type: 'text', text: '/goal 做个搜索命令' }] }, 2)
    await flush()
    check('建完目标把目标原文当提示词投了一轮', h.followups.at(-1)?.text === '做个搜索命令', clip(JSON.stringify(h.followups.at(-1))))
    check('turn-end 之前不发 completed（等这一轮真的结束）', h.notificationsOf('session.query.completed').length === 0, `实际 ${String(h.notificationsOf('session.query.completed').length)} 条`)
    h.emitTurnEnd('completed')
    await flush()
    check('这一轮 turn-end 之后发一条 completed', h.notificationsOf('session.query.completed').length === 1, `实际 ${String(h.notificationsOf('session.query.completed').length)} 条`)
  } finally {
    handlers.dispose()
  }

  // 最刁钻的时序：turn-end 在 `deliver()` 里面就来了。
  // `pendingCommandId` 必须先记、再投；否则这一拍消费不到，completed 永远不发。
  const racy = createFakeDeps(createSessionMap, { turnEndOnFollowup: true })
  const racyHandlers = createHandlers(racy.deps)
  try {
    racyHandlers.handle('initialize', GOOD_INIT, 1)
    racyHandlers.handle('session/query', { sessionId: 's1', contentBlocks: [{ type: 'text', text: '/plan 先看仓库' }] }, 2)
    await flush()
    check(
      'turn-end 落在投递当拍也能发 completed（pendingCommandId 先记后投）',
      racy.notificationsOf('session.query.completed').length === 1,
      `实际 ${String(racy.notificationsOf('session.query.completed').length)} 条：${clip(JSON.stringify(racy.notifications))}`,
    )
    check(
      'completed 的 commandId 与应答里的一致',
      racy.notificationsOf('session.query.completed')[0]?.params?.commandId ===
        racy.replies.find((item) => item.id === 2)?.result?.execution?.commandId,
      clip(JSON.stringify({ completed: racy.notificationsOf('session.query.completed')[0]?.params, reply: racy.replies.find((item) => item.id === 2) })),
    )
  } finally {
    racyHandlers.dispose()
  }
}

// ── 汇总 ─────────────────────────────────────────────────────────────────────

summarize()
