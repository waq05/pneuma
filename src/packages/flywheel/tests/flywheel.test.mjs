/**
 * 数据飞轮的包级测试：派生规则与落盘规则。
 *
 * 钉四件事：
 *   1. 回合怎么切（user 起头、下一条 user 收尾）、`turn-error` 怎么算失败、`rewind` 怎么截断；
 *   2. 派生成什么样（工具成败、改动行数、技能名、模型）；
 *   3. 落盘：按天分片、`size+mtime` 没变就跳过、`dropTail` 只裁最后一个回合；
 *   4. 作废与打标：`rewind` 追加墓碑后读回来是短的；打标按 `sid#turn` join 到回合上。
 *
 * 全程在临时目录里跑，传显式 `roots`，不碰真的 `~/.dsc`。
 * 前置：`pnpm run build`（import 的是 lib/ 产物）。
 *
 * 单独跑：node src/packages/flywheel/tests/flywheel.test.mjs
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { deriveTurns } from '../../../../lib/core/flywheel.js'
import {
  appendFeedback,
  attachFeedback,
  indexSessions,
  readFeedback,
  readTurns,
  turnCountOf,
} from '../../../../lib/core/flywheel-index.js'

/** 一次会话记录：给行序与时间戳，省得每条都手写。 */
function record(type, ts, extra = {}) {
  return { type, ts, ...extra }
}

/** 造一份最小可用的功能包目录树（只放会话与用量两条流）。 */
function makeRoots() {
  const base = mkdtempSync(join(tmpdir(), 'dsc-flywheel-'))
  const roots = {
    flywheel: join(base, 'flywheel'),
    sessions: join(base, 'sessions'),
    usage: join(base, 'usage', 'usage.jsonl'),
  }
  mkdirSync(join(roots.sessions, 'D-work'), { recursive: true })
  mkdirSync(join(base, 'usage'), { recursive: true })
  writeFileSync(roots.usage, '', 'utf8')
  return { base, roots, cleanup: () => rmSync(base, { recursive: true, force: true }) }
}

/** 往临时会话库里写一份会话日志。 */
function writeSession(roots, name, records) {
  const file = join(roots.sessions, 'D-work', `${name}.jsonl`)
  writeFileSync(file, records.map((item) => `${JSON.stringify(item)}\n`).join(''), 'utf8')
  return file
}

test('派生：user 起头、下一条 user 收尾，turn-error 让 end 变 error', () => {
  const records = [
    { type: 'meta', id: 's1', cwd: 'D:\\work' },
    { type: 'state', id: 'model', payload: { provider: 'p', model: 'm' } },
    record('user', 1000, { text: '第一问' }),
    record('assistant', 1500, { text: '第一答', reasoning: '' }),
    record('tool', 1600, { callId: 'c1', name: 'bash', text: 'ok' }),
    record('tool', 1700, { callId: 'c2', name: 'edit', text: 'boom', error: '失败' }),
    record('notice', 1800, { notice: { kind: 'turn-error', text: '模型挂了' } }),
    record('user', 2000, { text: '第二问' }),
    record('assistant', 2600, { text: '第二答', reasoning: '' }),
  ]
  const turns = deriveTurns(records)
  assert.equal(turns.length, 2)
  assert.equal(turns[0].turn, 0)
  assert.equal(turns[0].end, 'error')
  assert.equal(turns[0].err, 1)
  assert.equal(turns[0].tc, 2)
  assert.equal(turns[0].tf, 1)
  assert.equal(turns[0].dur, 800)
  assert.equal(turns[0].prov, 'p')
  assert.equal(turns[0].model, 'm')
  assert.equal(turns[1].end, 'completed')
  assert.equal(turns[1].dur, 600)
  assert.deepEqual(turns[0].tools, [{ n: 'bash', ok: true }, { n: 'edit', ok: false }])
})

test('派生：changes 折算成文件数与增删行，skill 调用收进 skills', () => {
  const records = [
    record('user', 1000, { text: '干活' }),
    record('assistant', 1100, {
      text: '', reasoning: '',
      toolCalls: [{ id: 'k1', name: 'skill', arguments: '{"name":"diagnose-windows-sandbox-acl"}' }],
    }),
    record('tool', 1200, {
      callId: 'c1', name: 'write', text: 'ok',
      changes: [{ path: 'a.ts', added: 10, removed: 2, hunks: [], status: 'modified' }, { path: 'b.ts', added: 5, removed: 0, hunks: [], status: 'added' }],
    }),
    record('tool', 1300, { callId: 'c2', name: 'skill', text: '{"ok":true}' }),
    record('user', 2000, { text: '再来' }),
  ]
  const [first] = deriveTurns(records)
  assert.equal(first.files, 2)
  assert.equal(first.added, 15)
  assert.equal(first.removed, 2)
  assert.deepEqual(first.skills, ['diagnose-windows-sandbox-acl'])
})

test('派生：rewind 只保留前 keep 条人打的用户消息', () => {
  const records = [
    record('user', 1000, { text: '一' }),
    record('assistant', 1100, { text: 'a', reasoning: '' }),
    record('user', 2000, { text: '二' }),
    record('assistant', 2100, { text: 'b', reasoning: '' }),
    record('user', 3000, { text: '三' }),
    record('rewind', 3100, { keep: 1 }),
    record('user', 3200, { text: '三（改）' }),
    record('assistant', 3300, { text: 'c', reasoning: '' }),
  ]
  const turns = deriveTurns(records)
  assert.equal(turns.length, 2)
  assert.equal(turns[0].turn, 0)
  assert.equal(turns[1].turn, 1)
  // 机器投递（origin: notice）不算「人打的」，keep 只数人打的那些。
  const withNotice = deriveTurns([
    record('user', 1000, { text: '人' }),
    record('user', 1100, { text: '机器', origin: 'notice' }),
    record('assistant', 1200, { text: 'x', reasoning: '' }),
    record('rewind', 1300, { keep: 0 }),
    record('user', 1400, { text: '重来' }),
  ])
  assert.equal(withNotice.length, 1)
})

test('派生：跨夜续跑不把「人走开的那段」算成耗时', () => {
  // 真数据上撞到过：用户第二天接着跑，`endTs - startTs` 会算出 46 天。
  const day = 24 * 60 * 60 * 1000
  const records = [
    record('user', 1000, { text: '一' }),
    record('assistant', 1400, { text: 'a', reasoning: '' }),
    record('user', 1000 + day, { text: '第二天接着问' }),
    record('assistant', 1000 + day + 300, { text: 'b', reasoning: '' }),
  ]
  const turns = deriveTurns(records)
  assert.equal(turns.length, 2)
  // 第一轮只有 400ms 的间隔；第二轮是同一条 user 之后 300ms。
  assert.equal(turns[0].dur, 400)
  assert.equal(turns[1].dur, 300)
  // 单段间隔封顶 5 分钟：跨夜那一段不会以一整天计入任何一轮。
  assert.ok(turns[0].dur < 60_000, `第一轮活跃时长应远小于一分钟，实际 ${String(turns[0].dur)}`)
})

test('落盘：按天分片、dropTail 只裁最后一个回合、没变就跳过', () => {
  const { roots, cleanup } = makeRoots()
  try {
    const file = writeSession(roots, 's1', [
      { type: 'meta', id: 's1', cwd: 'D:\\work' },
      record('user', Date.parse('2026-12-01T10:00:00Z'), { text: '一' }),
      record('assistant', Date.parse('2026-12-01T10:00:10Z'), { text: 'a', reasoning: '' }),
      record('user', Date.parse('2026-12-02T10:00:00Z'), { text: '二' }),
      record('assistant', Date.parse('2026-12-02T10:00:10Z'), { text: 'b', reasoning: '' }),
      record('user', Date.parse('2026-12-02T11:00:00Z'), { text: '三' }),
      record('assistant', Date.parse('2026-12-02T11:00:10Z'), { text: 'c', reasoning: '' }),
    ])

    // 活会话在轮中索引：最后一个回合还没闭合，不发。
    const first = indexSessions({ roots, dropTail: () => true, app: 'test' })
    assert.equal(first.scanned, 1)
    assert.equal(first.turns, 2)
    assert.equal(readTurns(roots).length, 2)
    assert.equal(turnCountOf(file), 3)

    // 再来一次：文件没变，跳过。
    const second = indexSessions({ roots, dropTail: () => true })
    assert.equal(second.turns, 0)
    assert.equal(second.skipped, 1)

    // 轮尾跑完（turn-end 触发，不裁尾）：补上第三个回合。
    indexSessions({ roots, dropTail: () => false })
    assert.equal(readTurns(roots).length, 3)
  } finally {
    cleanup()
  }
})

test('作废：rewind 之后重索引，被改写的那一轮要重发', () => {
  const { roots, cleanup } = makeRoots()
  try {
    writeSession(roots, 's2', [
      { type: 'meta', id: 's2', cwd: 'D:\\work' },
      record('user', 1000, { text: '一' }),
      record('assistant', 1100, { text: 'a', reasoning: '' }),
      record('user', 2000, { text: '二' }),
      record('assistant', 2100, { text: 'b', reasoning: '' }),
      record('user', 3000, { text: '三' }),
      record('assistant', 3100, { text: 'c', reasoning: '' }),
    ])
    indexSessions({ roots, dropTail: () => false })
    assert.equal(readTurns(roots).length, 3)

    // 用户「编辑并重发」：只留第一条用户消息，第二轮整段重写成新内容。
    writeSession(roots, 's2', [
      { type: 'meta', id: 's2', cwd: 'D:\\work' },
      record('user', 1000, { text: '一' }),
      record('assistant', 1100, { text: 'a', reasoning: '' }),
      record('user', 2000, { text: '二' }),
      record('assistant', 2100, { text: 'b', reasoning: '' }),
      record('user', 3000, { text: '三' }),
      record('assistant', 3100, { text: 'c', reasoning: '' }),
      record('rewind', 5000, { keep: 1 }),
      record('user', 5100, { text: '二（改）' }),
      record('assistant', 5200, { text: 'b2', reasoning: '' }),
    ])
    const report = indexSessions({ roots, dropTail: () => false })
    // 第 1 轮被改写、第 2 轮被作废：两轮都要重发/删掉，所以计 2。
    assert.equal(report.dropped, 2)
    const after = readTurns(roots)
    assert.equal(after.length, 2)
    assert.equal(after[1].turn, 1)
  } finally {
    cleanup()
  }
})

test('用量：同一会话的请求按回合时间窗 join，没有匹配就不写 token 字段', () => {
  const { roots, cleanup } = makeRoots()
  try {
    writeFileSync(roots.usage, [
      JSON.stringify({ t: 1100, sid: 's3', i: 100, o: 10, ch: 50, cm: 50, provider: 'prov-u', model: 'model-u' }),
      JSON.stringify({ t: 3100, sid: 's3', i: 200, o: 20 }),
      JSON.stringify({ t: 9999, sid: 'other', i: 1, o: 1 }),
    ].join('\n') + '\n', 'utf8')
    writeSession(roots, 's3', [
      { type: 'meta', id: 's3', cwd: 'D:\\work' },
      // 会话日志里写的是 state(model) 的旧值：用量流里有模型时应当以用量流为准。
      { type: 'state', id: 'model', payload: { provider: 'prov-s', model: 'model-s' } },
      record('user', 1000, { text: '一' }),
      record('assistant', 1200, { text: 'a', reasoning: '' }),
      record('user', 3000, { text: '二' }),
      record('assistant', 3200, { text: 'b', reasoning: '' }),
      record('user', 4000, { text: '三' }),
      record('assistant', 4100, { text: 'c', reasoning: '' }),
    ])
    indexSessions({ roots, dropTail: () => false })
    const turns = readTurns(roots)
    assert.equal(turns.length, 3)
    assert.equal(turns[0].i, 100)
    assert.equal(turns[0].ch, 50)
    // 有请求行的那一轮：模型取用量流。
    assert.equal(turns[0].prov, 'prov-u')
    assert.equal(turns[0].model, 'model-u')
    assert.equal(turns[1].i, 200)
    assert.equal(turns[1].o, 20)
    // 没有请求行的那一轮：模型退回会话日志里记的那个。
    assert.equal(turns[1].prov, 'prov-s')
    assert.equal(turns[1].model, 'model-s')
    // 第三轮没有对应的用量行：字段缺省，而不是 0——「没记过账」与「花了 0 个 token」必须分得开。
    assert.equal(turns[2].i, undefined)
    assert.equal(turns[2].o, undefined)
  } finally {
    cleanup()
  }
})

test('打标：按 sid#turn join 到回合上，后写的覆盖先写的', () => {
  const { roots, cleanup } = makeRoots()
  try {
    writeSession(roots, 's4', [
      { type: 'meta', id: 's4', cwd: 'D:\\work' },
      record('user', 1000, { text: '一' }),
      record('assistant', 1100, { text: 'a', reasoning: '' }),
      record('user', 2000, { text: '二' }),
      record('assistant', 2100, { text: 'b', reasoning: '' }),
    ])
    indexSessions({ roots, dropTail: () => false })
    const turns = readTurns(roots)
    assert.equal(turns.length, 2)

    appendFeedback({ sid: 's4', turn: 1, ts: 3000, fb: 'down', reason: 'wrong' }, roots)
    appendFeedback({ sid: 's4', turn: 1, ts: 3100, fb: 'up' }, roots)
    appendFeedback({ sid: 's4', turn: 0, ts: 3200, fb: 'down', reason: 'slow' }, roots)

    const joined = attachFeedback(turns, readFeedback(roots))
    assert.equal(joined[0].fb, 'down')
    assert.equal(joined[0].fbr, 'slow')
    assert.equal(joined[1].fb, 'up')
    assert.equal(joined[1].fbr, undefined)
    // 原对象不被改：分片里的行是不可变的。
    assert.equal(turns[0].fb, undefined)
  } finally {
    cleanup()
  }
})
