/**
 * 数据飞轮周报的包级测试：六个签名各自的触发行与非触发行。
 *
 * 钉三件事：
 *   1. 每个签名在「该触发」的数据上真的触发，且级别（高置信 / 待观察）对不对；
 *   2. **不该触发时不编内容**——干净数据必须出「本周无高置信项」，样本不足必须写清；
 *   3. 技能的基线要剔掉被观察的回合（否则效果越强基线越高，签名永远不触发）。
 *
 * 构造数据不读盘、不碰 `~/.dsc`；只喂 `TurnRecord[]`。
 * 前置：`pnpm run build`（import 的是 lib/ 产物）。
 *
 * 单独跑：node src/packages/flywheel/tests/report.test.mjs
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { formatReport, mine, MIN_TURNS } from '../../../../lib/core/flywheel-mine.js'

/** 报表里的「现在」：钉死它，日期算出来才是稳定的。 */
const NOW = Date.UTC(2026, 11, 5, 12, 0, 0)

/** 一小时的毫秒数。 */
const HOUR = 3_600_000

/**
 * 造一条回合。
 *
 * @param {number} index 第几轮（同时决定时刻：越靠后越新）。
 * @param {object} [over] 覆盖字段。
 */
function turn(index, over = {}) {
  const ts = NOW - (100 - index) * HOUR
  return {
    v: 1,
    sid: over.sid ?? 's1',
    rev: 0,
    turn: index,
    ts,
    cwd: 'aaaaaaaaaaaa',
    tc: 0,
    tf: 0,
    tools: [],
    end: 'completed',
    err: 0,
    retry: 0,
    ...over,
  }
}

/** 一次工具调用。 */
function call(name, ok) {
  return { n: name, ok }
}

/** 取某个签名的全部条目。 */
function all(report, id) {
  return report.signatures.filter((signature) => signature.id === id)
}

test('干净数据：一条高置信都不出，报表明说「无高置信项」', () => {
  const turns = Array.from({ length: 24 }, (_, index) => turn(index, { tc: 1, tools: [call('bash', true)] }))
  const report = mine(turns, { now: NOW })
  assert.equal(report.turns, 24)
  assert.equal(report.signatures.filter((signature) => signature.level === 'high').length, 0)
  const text = formatReport(report)
  assert.ok(text.includes('本周无高置信项'), '干净数据必须写「本周无高置信项」')
  assert.equal(text.includes('🔴'), false, '不该出现高置信标记')
})

test('样本不足：写清「低于下限」，不硬下结论', () => {
  const turns = Array.from({ length: 5 }, (_, index) => turn(index, { tc: 1, tools: [call('bash', false)] }))
  const report = mine(turns, { now: NOW })
  assert.equal(report.turns, 5)
  assert.ok(
    report.notes.some((note) => note.includes(String(MIN_TURNS))),
    `样本不足的说明里应写清下限，实际：${JSON.stringify(report.notes)}`,
  )
  assert.ok(formatReport(report).includes('口径说明'))
})

test('工具失败率：同一工具 6/20 失败 → 高置信，且带回看坐标', () => {
  const turns = Array.from({ length: 20 }, (_, index) =>
    turn(index, { tc: 1, tf: index % 3 === 0 ? 1 : 0, tools: [call('bash', index % 3 !== 0)] }),
  )
  const report = mine(turns, { now: NOW })
  const found = all(report, 'tool-fail')
  assert.equal(found.length, 1, `应命中 1 条工具失败签名，实际 ${String(found.length)}`)
  assert.equal(found[0].level, 'high')
  assert.ok(found[0].summary.includes('bash'))
  assert.ok(found[0].pointers.length > 0, '高置信项必须带回看坐标')
  assert.ok(found[0].pointers.length <= 5)
})

test('连续失败：同一个工具连挂 3 轮单独成一条高置信签名', () => {
  const turns = [
    turn(0, { tc: 1, tf: 1, tools: [call('bash', false)] }),
    turn(1, { tc: 1, tf: 1, tools: [call('bash', false)] }),
    turn(2, { tc: 1, tf: 1, tools: [call('bash', false)] }),
    ...Array.from({ length: 20 }, (_, index) => turn(index + 3, { tc: 1, tools: [call('read', true)] })),
  ]
  const report = mine(turns, { now: NOW })
  const found = all(report, 'tool-streak')
  assert.equal(found.length, 1, `应命中连续失败签名，实际 ${String(found.length)}`)
  assert.equal(found[0].level, 'high')
  assert.equal(found[0].pointers.length, 1)
  assert.equal(found[0].pointers[0].turn, 2)
})

test('踩的原因集中：6 踩里 4 个 wrong → 高置信', () => {
  const turns = Array.from({ length: 20 }, (_, index) =>
    turn(index, {
      tc: 1,
      tools: [call('read', true)],
      ...(index < 4 ? { fb: 'down', fbr: 'wrong' } : {}),
      ...(index >= 4 && index < 6 ? { fb: 'down', fbr: 'slow' } : {}),
      ...(index >= 6 && index < 10 ? { fb: 'up' } : {}),
    }),
  )
  const report = mine(turns, { now: NOW })
  const found = all(report, 'down-cluster')
  assert.equal(found.length, 1, `应命中踩因集中，实际 ${String(found.length)}`)
  assert.equal(found[0].level, 'high')
  assert.ok(found[0].summary.includes('wrong'))
})

test('技能没帮上忙：命中后的踩率明显高于其余回合', () => {
  // 前 5 轮读了技能 a；其中第 1、2 轮之后被踩；其余回合干净。
  const turns = Array.from({ length: 30 }, (_, index) => {
    const skill = index < 5 ? { sk: ['a'] } : {}
    const marked = index >= 1 && index <= 7 ? { fb: index === 2 || index === 4 ? 'down' : 'up' } : { fb: 'up' }
    return turn(index, { tc: 1, tools: [call('read', true)], ...skill, ...marked })
  })
  const report = mine(turns, { now: NOW })
  const found = all(report, 'skill-unhelpful')
  assert.equal(found.length, 1, `应命中技能无效签名，实际 ${String(found.length)}；签名：${report.signatures.map((s) => s.id).join(',')}`)
  assert.equal(found[0].level, 'high')
  assert.ok(found[0].summary.includes('其余回合'))
})

test('慢回合：4 轮活跃超过 5 分钟 → 待观察', () => {
  const turns = Array.from({ length: 20 }, (_, index) =>
    turn(index, { tc: 1, tools: [call('read', true)], dur: index >= 16 ? 480_000 : 10_000 }),
  )
  const report = mine(turns, { now: NOW })
  const found = all(report, 'slow-turn')
  assert.equal(found.length, 1, `应命中慢回合，实际 ${String(found.length)}`)
  assert.equal(found[0].level, 'medium')
  assert.equal(found[0].pointers.length, 4)
})

test('计划打回：6 次裁决里 3 次打回 → 待观察', () => {
  const turns = Array.from({ length: 20 }, (_, index) =>
    turn(index, {
      tc: 1,
      tools: [call('read', true)],
      ...(index < 6 ? { pd: index % 2 === 0 ? 'rejected' : 'approved' } : {}),
    }),
  )
  const report = mine(turns, { now: NOW })
  const found = all(report, 'plan-rejected')
  assert.equal(found.length, 1, `应命中计划打回，实际 ${String(found.length)}`)
  assert.equal(found[0].level, 'medium')
})

test('窗口过滤：7 天以外的回合不进统计', () => {
  const fresh = Array.from({ length: 10 }, (_, index) => turn(index))
  const stale = Array.from({ length: 10 }, (_, index) =>
    turn(index, { ts: NOW - 30 * 24 * HOUR, tc: 1, tf: 1, tools: [call('bash', false)] }),
  )
  const report = mine([...fresh, ...stale], { now: NOW })
  assert.equal(report.turns, 10, '30 天前的回合不该进 7 天窗口')
  assert.equal(all(report, 'tool-fail').length, 0)
})

test('报表含口径：基线表、窗口、做法说明', () => {
  const turns = Array.from({ length: 20 }, (_, index) => turn(index, { tc: 1, tools: [call('bash', true)] }))
  const text = formatReport(mine(turns, { now: NOW, days: 14 }))
  assert.ok(text.includes('基线'), '报表要有基线一节')
  assert.ok(text.includes('窗口 14 天'), '报表要写清窗口天数')
  assert.ok(text.includes('/flywheel report'), '报表末尾要说怎么做这份报表')
})
