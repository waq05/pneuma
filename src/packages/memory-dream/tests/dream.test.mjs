/**
 * @pneuma/memory-dream 的包级测试：只钉这个包自己的东西。
 *
 * 钉四类：
 *   1. 节拍器 `DreamScheduler` 的四道闸门（忙 / 间隔 / 跨天重置 / 当日上限 / 连续失败熔断），
 *      全部用假时钟 + 假定时器推进，不真等；
 *   2. 一轮收尾后的预算记账（done / skipped / failed / aborted 各怎么记）；
 *   3. 成本护栏的取消防火时机与收尾口径（usage 到数只挂标记、tool/call 才取消；
 *      用户打断记 aborted，预算/墙钟截断记 failed 并进连续失败熔断）；
 *   4. 做梦指令里确实带着条目原文与四步做法（模型侧看到什么，是这个包的主要产出）；
 *   5. package.json / cordis.patch.yml 的声明（order 285、overridable、一行 insert）。
 *
 * 不测的（属于 `scripts/` 的集成探针，需要整套内核）：起真会话、真模型、写 `~/.dsc`、
 * `dsc/turn-end` 联动。本文件全程不碰真实家目录，也不起内核。
 *
 * 前置：`pnpm run build`（本测试 import 的是 `lib/` 下的编译产物）。
 * 单独跑：`node src/packages/memory-dream/tests/dream.test.mjs`
 *
 * @module @pneuma/memory-dream/tests
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

const { DreamScheduler, DREAM_FUSE_FAILURES, localDayKey, nextBudget } = await import(
  '../../../../lib/packages/memory-dream/scheduler.js'
)
const { DREAMS_LOCK_BUSY, withDreamsLock } = await import('../../../../lib/packages/memory-dream/dream-lock.js')
const { tryOsLock } = await import('../../../../lib/core/os-lock.js')
const { budgetStep, settleOutcome, dreamGuardsOf } = await import('../../../../lib/packages/memory-dream/runner.js')
const { dreamPrompt, dreamSystemPrompt } = await import('../../../../lib/packages/memory-dream/prompt.js')

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')

/** 通过了几条用例、写了几条断言（用例数按仓库惯例在最后一行打印）。 */
let passed = 0
let asserts = 0

/** 断言一条，同时把计数加上（报告里要写「几个断言」）。 */
function ok(condition, message) {
  assert.ok(condition, message)
  asserts += 1
}

/** 相等的断言（同上，为了统一计数）。 */
function eq(actual, expected, message) {
  assert.equal(actual, expected, message)
  asserts += 1
}

/** 本地时区的某天中午：用本地构造器，跨时区跑也不会落到别的日期。 */
const base = new Date(2026, 10, 23, 12, 0, 0).getTime()
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/**
 * 假世界：假时钟、假预算、假定时器、假 busy。
 *
 * 定时器按 id 记账，取消过的记在 `cancelled` 里：`fire(id)` 只在还在册时真的跑回调，
 * 这样「touch 重挂」这类用例能验出旧表确实被清掉了，而不是「又挂了一个新的」。
 */
function fakeWorld(options = {}) {
  const world = {
    now: options.now ?? base,
    budget: options.budget ?? { lastAt: 0, day: '', count: 0, failures: 0 },
    busy: options.busy ?? false,
    idleMs: options.idleMs ?? 10 * MINUTE,
    everyMs: options.everyMs ?? 6 * HOUR,
    maxPerDay: options.maxPerDay ?? 4,
    timers: new Map(),
    cancelled: new Set(),
    nextTimerId: 1,
    fired: 0,
  }
  world.setTimer = (callback, ms) => {
    const id = world.nextTimerId
    world.nextTimerId += 1
    world.timers.set(id, { callback, ms })
    return id
  }
  world.clearTimer = (id) => {
    world.cancelled.add(id)
    world.timers.delete(id)
  }
  /** 触发一个挂着的计时器（模拟到点）。 */
  world.fire = (id) => {
    if (world.cancelled.has(id)) return
    const row = world.timers.get(id)
    if (row === undefined) return
    world.timers.delete(id)
    row.callback()
  }
  /** 当前挂着的第一个计时器 id（没有就返回 null）。 */
  world.armed = () => (world.timers.size === 0 ? null : [...world.timers.keys()][0])
  world.scheduler = new DreamScheduler({
    idleMs: () => world.idleMs,
    everyMs: () => world.everyMs,
    maxPerDay: () => world.maxPerDay,
    now: () => world.now,
    read: () => ({ ...world.budget }),
    write: (budget) => {
      world.budget = { ...budget }
    },
    onFire: () => {
      world.fired += 1
    },
    isBusy: () => world.busy,
    setTimer: world.setTimer,
    clearTimer: world.clearTimer,
  })
  return world
}

test('起表挂一个空闲计时器；touch 清掉旧表重挂', () => {
  const world = fakeWorld()
  world.scheduler.start()
  const first = world.armed()
  ok(first !== null, 'start() 之后应该挂上一个计时器')
  eq(world.timers.get(first).ms, world.idleMs, '计时器时长就是 idleMs')
  world.scheduler.touch()
  const second = world.armed()
  ok(second !== first, 'touch() 之后应该换成一个新的计时器')
  ok(world.cancelled.has(first), '旧计时器必须被取消（否则会有两个表同时到点）')
  eq(world.timers.size, 1, '任何时刻只许挂一个计时器')
  world.fire(first)
  eq(world.fired, 0, '被取消的旧表到点也不该真跑一轮')
  world.fire(second)
  eq(world.fired, 1, '新表到点、过闸之后真跑一轮')
  passed += 1
})

test('到点跑完不重排：等下一次用户活动（touch）再起表', () => {
  const world = fakeWorld()
  world.scheduler.start()
  world.fire(world.armed())
  eq(world.fired, 1, '第一拍到点时跑了一轮')
  eq(world.timers.size, 0, '跑完不该自己再排下一拍（否则变成每 idleMs 空转一次）')
  world.scheduler.touch()
  eq(world.timers.size, 1, '下一次用户活动重新起表')
  passed += 1
})

test('stop() 停表：之后旧表到点不跑，也不再挂表', () => {
  const world = fakeWorld()
  world.scheduler.start()
  const armed = world.armed()
  world.scheduler.stop()
  eq(world.timers.size, 0, 'stop() 要把挂着的表清掉')
  world.fire(armed)
  eq(world.fired, 0, '停表之后旧表到点也不该跑')
  world.scheduler.touch()
  eq(world.timers.size, 0, '停表之后 touch 不该重新起表（插件已卸载）')
  passed += 1
})

test('闸门一 busy：有会话在跑就不做梦', () => {
  const world = fakeWorld({ busy: true })
  const gate = world.scheduler.canRun(true)
  eq(gate.ok, false, '忙的时候闸门必须拒')
  ok(gate.reason.includes('正在跑'), '拒绝理由要说清是「有人在跑」')
  world.scheduler.start()
  world.fire(world.armed())
  eq(world.fired, 0, '忙的时候到点也不该真跑')
  passed += 1
})

test('闸门二 间隔：距上次不到 everyMs 就跳过，过了就放行', () => {
  const world = fakeWorld()
  world.budget = { lastAt: world.now - HOUR, day: localDayKey(world.now), count: 1, failures: 0 }
  const denied = world.scheduler.canRun(false)
  eq(denied.ok, false, '刚做完一小时（间隔六小时）应该拒')
  ok(denied.reason.includes('6 小时'), '拒绝理由要说清间隔是多少')
  world.budget = { ...world.budget, lastAt: world.now - 7 * HOUR }
  eq(world.scheduler.canRun(false).ok, true, '超过六小时就放行')
  passed += 1
})

test('闸门三 跨天重置：昨天的轮数与失败数不算今天的', () => {
  const world = fakeWorld()
  world.budget = { lastAt: 0, day: '2020-01-01', count: 4, failures: 2 }
  const gate = world.scheduler.canRun(false)
  eq(gate.ok, true, '跨天之后当日上限与熔断都要清零')
  world.scheduler.settle('done')
  eq(world.budget.day, localDayKey(world.now), '跨天后的账要写成今天的日期')
  eq(world.budget.count, 1, '今天第一轮记成 1')
  eq(world.budget.failures, 0, '跨天之后连续失败清零')
  passed += 1
})

test('闸门四 当日上限：当天跑满 maxPerDay 轮就跳过', () => {
  const world = fakeWorld()
  const today = localDayKey(world.now)
  world.budget = { lastAt: 0, day: today, count: 3, failures: 0 }
  eq(world.scheduler.canRun(false).ok, true, '只跑了 3 轮（上限 4）还该放行')
  world.budget = { ...world.budget, count: 4 }
  const gate = world.scheduler.canRun(false)
  eq(gate.ok, false, '跑满 4 轮之后当天不再跑')
  ok(gate.reason.includes('4'), '拒绝理由要带上限数字')
  passed += 1
})

test('闸门五 连续失败熔断：失败满两轮当天不再跑，手工也不强跑', () => {
  const world = fakeWorld()
  const today = localDayKey(world.now)
  world.budget = { lastAt: 0, day: today, count: 0, failures: DREAM_FUSE_FAILURES - 1 }
  eq(world.scheduler.canRun(false).ok, true, '只失败 1 轮（阈值 2）还该放行')
  world.budget = { ...world.budget, failures: DREAM_FUSE_FAILURES }
  eq(world.scheduler.canRun(false).ok, false, '失败满两轮自动节拍熔断')
  eq(world.scheduler.canRunNow(false).ok, false, '手工 /dream now 也受熔断约束')
  passed += 1
})

test('手工 /dream now 绕过节拍：间隔与当日上限都跳过', () => {
  const world = fakeWorld()
  const today = localDayKey(world.now)
  world.budget = { lastAt: world.now, day: today, count: world.maxPerDay, failures: 0 }
  eq(world.scheduler.canRun(false).ok, false, '自动节拍：刚跑完且当天满额，应该拒')
  eq(world.scheduler.canRunNow(false).ok, true, '手工：绕过节拍（间隔与当日上限）应该放行')
  eq(world.scheduler.canRunNow(true).ok, false, '手工也躲不开 busy')
  passed += 1
})

test('记账：done 加轮数清零失败，failed 叠失败，aborted 推进间隔但不计轮次', () => {
  const world = fakeWorld()
  const today = localDayKey(world.now)
  world.budget = { lastAt: world.now - 10 * HOUR, day: today, count: 2, failures: DREAM_FUSE_FAILURES - 1 }
  world.scheduler.settle('done')
  eq(world.budget.count, 3, 'done：当日轮数 +1')
  eq(world.budget.failures, 0, 'done：连续失败清零')
  eq(world.budget.lastAt, world.now, 'done：上次收尾的时刻更新')

  world.budget = { ...world.budget, lastAt: world.now - 10 * HOUR, count: 3, failures: 0 }
  world.scheduler.settle('failed')
  eq(world.budget.failures, 1, 'failed：连续失败 +1')
  eq(world.budget.count, 3, 'failed：不算一轮做完')
  eq(world.budget.lastAt, world.now, 'failed：上次收尾的时刻更新')
  world.scheduler.settle('failed')
  eq(world.budget.failures, 2, '连续两轮失败')
  eq(world.scheduler.canRun(false).ok, false, '两轮失败之后当天熔断')

  // F3-C2：用户打断（aborted）不再「什么都不改」——要推进 lastAt（6 小时间隔对
  // 被打断的轮次生效），但轮数与失败数都不动（不吃当日预算、不进失败熔断）。
  world.budget = { lastAt: world.now - 10 * HOUR, day: today, count: 3, failures: 1 }
  world.scheduler.settle('aborted')
  eq(world.budget.lastAt, world.now, 'aborted：上次收尾的时刻更新（间隔闸门对被打断轮生效）')
  eq(world.budget.count, 3, 'aborted：不算轮次')
  eq(world.budget.failures, 1, 'aborted：不算失败')
  passed += 1
})

test('成本护栏：usage 到数只挂标记，下一次 tool/call 才取消（最终答复照常收工）', () => {
  // maxTurns=1：第 1 次请求就是最终答复（没有 tool/call）——不许在 usage 里取消。
  let overBudget = false
  /** 跑一步纯判定，顺带维护 overBudget 标记（与 runner 的接线同构）。 */
  const step = (event, requests) => {
    const action = budgetStep({ event, requests, maxTurns: 1, overBudget })
    if (action === 'arm') overBudget = true
    return action
  }
  eq(step('usage', 1), 'arm', '第 1 次请求到数：只挂 overBudget，不取消')
  eq(overBudget, true, 'overBudget 标记要置上')
  eq(settleOutcome('completed', null).outcome, 'done', '没有 tool/call（最终答复）→ 按正常收工')

  // maxTurns=2，第 2 次响应还要调工具：下一次 tool/call 才取消。
  overBudget = false
  const step2 = (event, requests) => {
    const action = budgetStep({ event, requests, maxTurns: 2, overBudget })
    if (action === 'arm') overBudget = true
    return action
  }
  eq(step2('usage', 1), 'none', '没到数：不挂标记')
  eq(step2('tool/call', 1), 'none', '没到数时的工具调用不许取消（否则每轮第一个工具就被打断）')
  eq(step2('usage', 2), 'arm', '第 2 次请求到数：挂标记')
  eq(step2('tool/call', 2), 'cancel', '到数之后还要调工具 → 这时才取消')
  const cut = settleOutcome('aborted', 'budget')
  eq(cut.outcome, 'failed', '预算取消收尾记 failed（不是 aborted）')
  passed += 1
})

test('收尾口径：用户打断记 aborted，预算/墙钟截断记 failed 并写清原因', () => {
  eq(settleOutcome('completed', null).outcome, 'done', '正常完成 → done')
  eq(settleOutcome('completed', 'user').outcome, 'done', '已经做完再被 cancel 也不能翻成打断/失败')
  const error = settleOutcome('error', null)
  eq(error.outcome, 'failed', '模型请求失败 → failed')
  ok(error.error.includes('模型请求失败'), '模型失败要保留原错误文案')

  const user = settleOutcome('aborted', 'user')
  eq(user.outcome, 'aborted', '用户回来打断 → aborted（不吃失败熔断）')
  eq(user.error, undefined, '用户打断不写错误原因')

  for (const reason of ['budget', 'wall']) {
    const cut = settleOutcome('aborted', reason)
    eq(cut.outcome, 'failed', `${reason} 截断 → failed（进连续失败熔断）`)
    eq(cut.error, '这一轮被预算/墙钟截断，没做完', `${reason} 截断要写清原因`)
  }
  eq(settleOutcome(null, null).outcome, 'aborted', '没收到 turn/end 又没人取消 → 兜底 aborted（不冒充成功）')
  passed += 1
})

test('预算/墙钟截断记 failed：连续失败累加到阈值就熔断', () => {
  const world = fakeWorld()
  const today = localDayKey(world.now)
  world.budget = { lastAt: 0, day: today, count: 1, failures: 0 }
  // 预算与墙钟两类截断都由 settleOutcome 归成 failed，scheduler 只认 outcome。
  for (let index = 0; index < 3; index += 1) {
    world.now += HOUR
    const settled = settleOutcome('aborted', index % 2 === 0 ? 'budget' : 'wall')
    eq(settled.outcome, 'failed', `第 ${String(index + 1)} 次截断要记 failed`)
    world.scheduler.settle(settled.outcome)
    eq(world.budget.count, 1, 'failed 不占当日轮次')
    eq(world.budget.failures, index + 1, '连续失败如实累加')
    eq(world.budget.lastAt, world.now, 'failed 要推进上次收尾时刻')
  }
  // 间隔闸门先跑：把时钟推过一个间隔，确认拒的是熔断那一条，不是被间隔挡住的假绿。
  world.now += world.everyMs
  const gate = world.scheduler.canRun(false)
  eq(gate.ok, false, '连续 3 次 failed 之后仍在熔断')
  ok(gate.reason.includes('熔断'), '拒绝理由要写明熔断（阈值是设计文档的连续 2 轮）')
  eq(world.scheduler.canRunNow(false).ok, false, '手工 /dream now 也熔断')
  passed += 1
})

test('记账：skipped 只把间隔往后推，不占当日轮次', () => {
  const world = fakeWorld()
  const today = localDayKey(world.now)
  world.budget = { lastAt: 0, day: today, count: 1, failures: 0 }
  world.scheduler.settle('skipped')
  eq(world.budget.lastAt, world.now, 'skipped：上次跑完的时刻要更新（否则空闲时反复重试）')
  eq(world.budget.count, 1, 'skipped：不占当日轮次')
  passed += 1
})

test('预算纯函数 nextBudget（M6）：跨天重置 + 四种结局与 settle 同口径', () => {
  const today = localDayKey(base)
  const done = nextBudget({ lastAt: 0, day: today, count: 2, failures: 1 }, 'done', base)
  eq(done.count, 3, 'done：轮数 +1')
  eq(done.failures, 0, 'done：连续失败清零')
  eq(done.lastAt, base, 'done：上次收尾时刻更新')
  const failed = nextBudget({ lastAt: 0, day: today, count: 2, failures: 1 }, 'failed', base)
  eq(failed.count, 2, 'failed：不占当日轮次')
  eq(failed.failures, 2, 'failed：连续失败 +1')
  const aborted = nextBudget({ lastAt: 0, day: today, count: 2, failures: 1 }, 'aborted', base)
  eq(aborted.count, 2, 'aborted：不计轮次')
  eq(aborted.failures, 1, 'aborted：不算失败')
  eq(aborted.lastAt, base, 'aborted：仍推进 lastAt')
  const crossed = nextBudget({ lastAt: 0, day: '2020-01-01', count: 4, failures: 2 }, 'skipped', base)
  eq(crossed.day, today, '跨天：日期写成今天')
  eq(crossed.count, 0, '跨天：轮数清零')
  eq(crossed.failures, 0, '跨天：失败数清零')

  // 与 scheduler.settle 同一口径：两处各算一套就是「后写覆盖先写」的根因之一。
  const world = fakeWorld()
  world.budget = { lastAt: 0, day: today, count: 2, failures: 1 }
  world.scheduler.settle('done')
  eq(world.budget.count, done.count, 'settle 与 nextBudget 算出的轮数必须一致')
  eq(world.budget.failures, done.failures, 'settle 与 nextBudget 算出的失败数必须一致')
  passed += 1
})

test('账本跨进程锁（M6）：锁内跑读改写；被占时如实超时失败、锁内写不执行', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsc-dream-lock-'))
  const file = join(dir, '.dreams.json')
  let ran = 0
  const first = withDreamsLock(file, () => {
    ran += 1
    return 'ok'
  })
  eq(first.ok, true, '没别人持锁时能拿到')
  eq(first.value, 'ok', '回调的返回值原样带出')
  eq(ran, 1, '锁内逻辑真的跑了')

  // 同一个目标再拿一把：Windows 命名互斥量对同进程同名 mutex 也报 ALREADY_EXISTS（busy），
  // 拿来钉「拿不到锁不许静默继续写」。其他平台 flock 的进程内语义不保证一致，只验成功路径。
  const held = tryOsLock(file)
  if (process.platform === 'win32' && held.kind === 'ok') {
    let inner = 0
    const busy = withDreamsLock(
      file,
      () => {
        inner += 1
        return true
      },
      { timeoutMs: 60, pollMs: 5 },
    )
    eq(busy.ok, false, '锁被占时如实失败')
    eq(busy.error, DREAMS_LOCK_BUSY, '失败原因写明是另一个进程在写')
    eq(inner, 0, '拿不到锁时锁内写一次都不许跑（不许静默覆盖）')
    held.lock.release()
  } else if (held.kind === 'ok') {
    held.lock.release()
  }

  const again = withDreamsLock(file, () => 42)
  eq(again.ok, true, '释放之后还能再拿')
  eq(again.value, 42, '第二次回调照常跑')
  rmSync(dir, { recursive: true, force: true })
  passed += 1
})

/**
 * 假宿主守卫链：模拟沙箱「按会话归属判」的口径（`sandbox/index.ts:298-308`）——
 * 认不出归属会话直接拒；read 放行；write 越界拒；observe 做遮红。
 */
function fakeHostChain() {
  const gates = []
  const observed = []
  const host = {
    sessionId: 'host-session',
    sessionPath: 'C:/dsc/sessions/host.jsonl',
    chain: {
      async gate(input) {
        gates.push(input)
        if (input.sessionId !== 'host-session') {
          return { action: 'deny', reason: '沙箱拒绝：这次调用归属的会话已经结束' }
        }
        if (input.risk === 'read') return { action: 'defer' }
        return { action: 'deny', reason: '沙箱拒绝：写目标不在可写根里' }
      },
      observe(_toolName, text) {
        observed.push(text)
        return text.replace(/sk-[A-Za-z0-9]+/g, '[已遮红]')
      },
    },
  }
  return { host, gates, observed }
}

/** 一次工具调用的守卫入参：会话身份故意写 dream 会话（不是宿主会话）。 */
function gateInput(toolName, risk, extra = {}) {
  return {
    toolName,
    risk,
    cwd: 'C:\\dsc',
    args: {},
    signal: new AbortController().signal,
    sessionId: 'dream-1',
    sessionPath: 'C:/dsc/memory/dreams/dream-1.jsonl',
    ...extra,
  }
}

test('守卫组合（M6）：先白名单拒未知工具，读工具带宿主身份过宿主链', async () => {
  const { host, gates } = fakeHostChain()
  const guards = dreamGuardsOf(new Set(['memory', 'read', 'grep', 'session_search']), host)

  const unknown = await guards.gate(gateInput('bash', 'exec'))
  eq(unknown.action, 'deny', '白名单外的工具当场拒')
  ok(unknown.reason.includes('做梦轮只用'), '拒绝理由要列出这一轮可用的工具')
  eq(gates.length, 0, '未知工具不需要问宿主链（先便宜后贵）')

  const read = await guards.gate(gateInput('read', 'read', { args: { path: 'C:\\outside\\x.txt' } }))
  eq(read.action, 'defer', '读工具问过宿主链后放行（宿主对只读不设围栏）')
  eq(gates.length, 1, '读工具确实问了宿主链')
  eq(gates[0].sessionId, 'host-session', '守卫看到的是冻结的宿主会话 id，不是 dream 会话 id')
  eq(gates[0].sessionPath, 'C:/dsc/sessions/host.jsonl', '会话路径也改写成宿主会话')
  passed += 1
})

test('守卫组合（M6）：写插件内部数据的工具直接放行，不进宿主链（否则沙箱按越界写拒）', async () => {
  const { host, gates } = fakeHostChain()
  const guards = dreamGuardsOf(new Set(['memory', 'read', 'wiki']), host)
  for (const [toolName, risk] of [
    ['memory', 'write'],
    ['wiki', 'write'],
  ]) {
    const verdict = await guards.gate(gateInput(toolName, risk))
    eq(verdict.action, 'pass', `${toolName} 直接放行（做梦写记忆 / 建页是插件内部数据）`)
  }
  eq(gates.length, 0, '写内部数据的工具不该问宿主链（沙箱按 write 判会拒、审批会挂一张等不到的卡）')
  passed += 1
})

test('守卫收紧（M6 复审 P2-6）：白名单允许名但风险档不是 read/write 的工具一律 deny、不问宿主链', async () => {
  const { host, gates } = fakeHostChain()
  const guards = dreamGuardsOf(new Set(['memory', 'wiki', 'read', 'grep']), host)

  // 名字在白名单里、风险却是执行档：不能因为「名字允许」就放它绕过宿主链。
  const execNamed = await guards.gate(gateInput('grep', 'exec'))
  eq(execNamed.action, 'deny', '白名单内但风险档是 exec 的工具必须拒')
  ok(execNamed.reason.includes('这一轮只用只读工具与记忆写入'), '拒绝理由要说明这一轮只允许只读与内部写')
  eq(gates.length, 0, '风险档不对的工具不该再问宿主链（先便宜后贵）')

  // 显式内部写工具（memory / wiki）只有风险档正好是 write 才直通。
  const memoryExec = await guards.gate(gateInput('memory', 'exec'))
  eq(memoryExec.action, 'deny', 'memory 工具风险档不是 write 时要拒（不能默认直通）')
  const wikiRead = await guards.gate(gateInput('wiki', 'read'))
  eq(wikiRead.action, 'deny', 'wiki 标成只读也不许直通（它是显式内部写工具）')
  const memoryWrite = await guards.gate(gateInput('memory', 'write'))
  eq(memoryWrite.action, 'pass', 'memory 且 risk=write 才直通')
  eq(gates.length, 0, '内部写工具直通不走宿主链')

  // 只读工具照旧按冻结宿主身份过链（与上面三条形成对照，证明放行面没被一起收紧掉）。
  const read = await guards.gate(gateInput('read', 'read'))
  eq(read.action, 'defer', '只读工具仍要过宿主链')
  eq(gates.length, 1, '只读工具确实问了宿主链')

  // 没接宿主链的包级纯白名单（`host` 缺省）保持旧行为：只按白名单判，风险档不参与——
  // 这是给「只想测白名单」的包级调用方留的路径；生产接线一定带宿主链，收紧在上面那段。
  const bare = dreamGuardsOf(new Set(['grep']))
  eq((await bare.gate(gateInput('grep', 'read'))).action, 'pass', '缺省 host 时白名单内照旧放行（旧行为不变）')
  eq((await bare.gate(gateInput('grep', 'exec'))).action, 'pass', '缺省 host 时不看风险档（旧行为不变，收紧只发生在接了宿主链时）')
  eq((await bare.gate(gateInput('bash', 'exec'))).action, 'deny', '白名单外照旧拒')
  passed += 1
})

test('守卫组合（M6）：observe 全走宿主链（遮红生效），缺省 host 时保持旧的白名单行为', async () => {
  const { host, observed } = fakeHostChain()
  const guards = dreamGuardsOf(new Set(['read']), host)
  const redacted = guards.observe('read', 'token=sk-abc123')
  eq(redacted, 'token=[已遮红]', '做梦轮的只读结果也要过遮红观察者')
  eq(observed.length, 1, '宿主链的 observe 被调用一次')

  const bare = dreamGuardsOf(new Set(['read']))
  eq((await bare.gate(gateInput('read', 'read'))).action, 'pass', '没接宿主链时读工具照旧放行（旧行为）')
  eq(bare.observe('read', 'token=sk-abc123'), 'token=sk-abc123', '没接宿主链时不加工结果')
  eq((await bare.gate(gateInput('bash', 'exec'))).action, 'deny', '白名单仍然生效')
  passed += 1
})

test('做梦指令里带着条目原文、待沉淀队列与四步做法', () => {
  const brief = {
    cwd: 'D:\\dsc',
    sessionId: 'dream-1',
    startedAt: base,
    cells: [
      { target: 'workspace', type: 'fact', text: '构建必须先 pnpm run build 再 check-core', chars: 30 },
      { target: 'user', type: 'feedback', text: '用户要求所有回复用中文', chars: 12 },
    ],
    pending: [
      { id: 'p-abc123', target: 'workspace', type: 'fact', content: '构建前先清 dist' },
      { id: 'p-def456', target: 'user', type: 'reference', content: '发布口径见 docs/release.md' },
    ],
  }
  const system = dreamSystemPrompt(brief)
  ok(system.includes('做梦器'), '系统提示要说明这一轮是做梦器在干活')
  ok(system.includes('构建必须先 pnpm run build 再 check-core'), '系统提示要带条目原文（模型看的就是这些）')
  ok(system.includes('用户要求所有回复用中文'), '每一条条目都要列出来')
  ok(system.includes('D:\\dsc'), '系统提示要带工作区')
  for (const step of ['回顾', '纠正', '抽象', '补料']) {
    ok(system.includes(step), `四步做法要写清「${step}」`)
  }
  ok(system.includes('只准动'), '要明确只准动给出的条目')
  // M2：待沉淀队列逐条列出来（只给 target/type/正文，不给内部 id）。
  ok(system.includes('待沉淀队列'), '要给出待沉淀队列这一段')
  ok(system.includes('构建前先清 dist'), '队列里的事实要逐条列给模型')
  ok(system.includes('发布口径见 docs/release.md'), '每一条队列事实都要列出来')
  ok(system.includes('[本工作区/事实]'), '队列行要带格子与类型')
  ok(!system.includes('p-abc123'), '内部 id 不给模型看')
  ok(system.includes('写不下就留着'), '要写明没写完的下一轮还会给')
  ok(system.includes('只准新增上面【待沉淀队列】里的事实'), 'M2 的 add 只准消化队列')
  const empty = dreamSystemPrompt({ ...brief, cells: [], pending: [] })
  ok(empty.includes('一条记忆都没有'), '没有条目时要明说，而不是留一段空白')
  ok(empty.includes('没有排队等你落盘的事实'), '队列空时也要明说')
  ok(dreamPrompt().includes('没东西可做'), '开工口令要给出「没东西可做就收工」的出口')
  passed += 1
})

test('做梦指令（M6）：知识库开着时补「wiki missing 找缺口」与「旧页按 sources 核对」两步', () => {
  const brief = {
    cwd: 'D:\\dsc',
    sessionId: 'dream-1',
    startedAt: base,
    cells: [{ target: 'workspace', type: 'fact', text: '构建先跑 build', chars: 7 }],
    wiki: { enabled: true, pages: 1, index: ['- build —— 构建口径（2 源，用过 1 次）'] },
  }
  const system = dreamSystemPrompt(brief)
  ok(system.includes("action:'missing'"), '建页前先查被引用但缺页的候选（依赖 M6-B 的 wiki missing 动作）')
  ok(system.includes('先补这些缺口'), '缺口候选优先补，别凭印象新建')
  ok(system.includes('页核对'), '要有一条旧页核对规矩')
  ok(system.includes('按 sources 逐条复核'), '核对口径是按 sources 复核结论还成不成立')
  ok(system.includes('整页都过时就 archive'), '整页都过时就归档（只移不删）')
  // 知识库关着时不该出现任何 wiki 动作指引（那轮工具表里根本没有 wiki）。
  const closed = dreamSystemPrompt({ cwd: 'D:\\dsc', sessionId: 'dream-1', startedAt: base, cells: [] })
  ok(!closed.includes("action:'missing'") && !closed.includes('页核对'), '知识库关着时不出现这两步')
  passed += 1
})

test('包声明：order 285、overridable、一行 insert、不带 settingsSection', () => {
  eq(pkg.name, '@pneuma/memory-dream', '包名')
  eq(pkg.pneuma.order, 285, 'order 取 285（memory 是 280，做梦要排在记忆之后）')
  eq(pkg.pneuma.resolution, 'overridable', 'resolution 是 overridable')
  eq(pkg.pneuma.title, '做梦器', '插件中心显示的中文名')
  eq(pkg.pneuma.settingsSection, undefined, 'M1 不加设置分区')
  eq(pkg.pneuma.bundle.patch, './cordis.patch.yml', '声明 patch 文件')
  const rows = patch.split('\n').filter((line) => line.trim().startsWith('- id:'))
  eq(rows.length, 1, 'cordis.patch.yml 恰好一条 insert 行')
  ok(patch.includes("id: memory-dream"), '行 id 与目录名一致')
  ok(patch.includes("name: '@pneuma/memory-dream'"), '行 name 等于包名')
  passed += 1
})

after(() => {
  console.log('断言 ' + String(asserts) + ' 条')
  console.log('通过 ' + String(passed) + ' 项')
})
