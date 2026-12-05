/**
 * 导出（M4a）的包级测试：计数口径、按天聚合、导出结构、安装标识。
 *
 * 钉四件事：
 *   1. `tally()` 的每个桶都数对了（工具、结束状态、模型、token、打标、技能）；
 *   2. `aggregateByDay()` 按本地日期切、按日期升序；
 *   3. 导出里**没有会话 id 与任何文本**（只有计数），且数据缺口写进 `notes`；
 *   4. `installId` 生成一次就固定，内容坏了会重新生成。
 *
 * 构造数据不读盘、不碰 `~/.dsc`；`installId` 用临时目录。
 * 前置：`pnpm run build`。
 *
 * 单独跑：node src/packages/flywheel/tests/export.test.mjs
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  aggregateByDay,
  buildExport,
  ensureInstallId,
  formatExportMarkdown,
  tally,
} from '../../../../lib/core/flywheel-collect.js'

/** 本地日期字符串（测试自己算，避免跟实现共用同一个函数）。 */
function localDay(ts) {
  const date = new Date(ts)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

/** 造一条回合。 */
function turn(over = {}) {
  return {
    v: 1,
    sid: 'sess-aaaaaaaa',
    rev: 0,
    turn: 0,
    ts: Date.now(),
    cwd: 'ffffffffffff',
    tc: 0,
    tf: 0,
    tools: [],
    end: 'completed',
    err: 0,
    retry: 0,
    ...over,
  }
}

test('tally：每个桶都数对', () => {
  const turns = [
    turn({
      turn: 0,
      tc: 2,
      tf: 1,
      tools: [{ n: 'bash', ok: true }, { n: 'edit', ok: false }],
      model: 'm-a',
      i: 100,
      o: 10,
      ch: 60,
      cm: 40,
      fb: 'down',
      fbr: 'wrong',
      sk: ['skill-x'],
    }),
    turn({
      turn: 1,
      sid: 'sess-bbbbbbbb',
      tc: 1,
      tools: [{ n: 'bash', ok: false }],
      model: 'm-a',
      i: 50,
      o: 5,
      fb: 'up',
    }),
    turn({ turn: 2, end: 'error', err: 1 }),
  ]
  const counted = tally(turns)
  assert.equal(counted.turns, 3)
  assert.equal(counted.sessions, 2, '两条会话应算 2 个')
  assert.equal(counted.toolCalls, 3)
  assert.equal(counted.toolFails, 2)
  assert.deepEqual(counted.byTool.get('bash'), { calls: 2, fails: 1 })
  assert.deepEqual(counted.byTool.get('edit'), { calls: 1, fails: 1 })
  assert.equal(counted.ends.completed, 2)
  assert.equal(counted.ends.error, 1)
  assert.equal(counted.marked, 2, '赞 + 踩各算一条打标')
  assert.equal(counted.downs, 1)
  assert.equal(counted.reasons.get('wrong'), 1)
  assert.equal(counted.models.get('m-a'), 2)
  assert.equal(counted.models.get('(未记)'), 1)
  assert.equal(counted.tokens.input, 150)
  assert.equal(counted.tokens.output, 15)
  assert.equal(counted.tokens.cacheHit, 60)
  assert.equal(counted.tokens.cacheMiss, 40)
  assert.equal(counted.tokens.turnsWithUsage, 2)
  assert.equal(counted.skills.get('skill-x'), 1)
})

test('aggregateByDay：按本地日期切、升序', () => {
  const base = new Date(2026, 11, 3, 10, 0, 0).getTime()
  const day = 24 * 3600 * 1000
  const turns = [
    turn({ ts: base + day, turn: 0 }),
    turn({ ts: base, turn: 1 }),
    turn({ ts: base + 1000, turn: 2 }),
  ]
  const days = aggregateByDay(turns)
  assert.equal(days.length, 2)
  assert.equal(days[0].day, localDay(base))
  assert.equal(days[0].turns, 2)
  assert.equal(days[1].day, localDay(base + day))
  assert.equal(days[1].turns, 1)
  assert.ok(days[0].day < days[1].day, '按日期升序')
})

test('buildExport：导出里没有会话 id，也没有文本字段', () => {
  const turns = [
    turn({ tc: 1, tools: [{ n: 'bash', ok: true }], model: 'm-a', i: 10, o: 1, fb: 'up' }),
  ]
  const payload = buildExport(turns, { install: 'abcd1234', app: '0.9.4', from: '2026-12-01', to: '2026-12-05' })
  const text = JSON.stringify(payload)
  assert.equal(text.includes('sess-aaaaaaaa'), false, '导出里出现了会话 id')
  assert.equal(text.includes('ffffffffffff'), false, '导出里出现了 cwd 哈希')
  assert.equal(payload.install, 'abcd1234')
  assert.equal(payload.v, 1)
  assert.equal(payload.days.length, 1)
  assert.ok(typeof payload.os === 'string' && payload.os !== '')
  // 有打标、有用量，就不该出现那两条缺口说明。
  assert.equal(payload.notes.some((note) => note.includes('一次标都没打')), false)
  assert.equal(payload.notes.some((note) => note.includes('没有 token 账')), false)
})

test('buildExport：数据缺口写进口径说明', () => {
  const turns = [turn({ turn: 0 }), turn({ turn: 1, model: undefined, i: undefined })]
  const payload = buildExport(turns, { install: 'abcd1234', from: '2026-12-05', to: '2026-12-05' })
  assert.ok(payload.notes.some((note) => note.includes('一次标都没打')), `应提醒没打标，实际：${JSON.stringify(payload.notes)}`)
  assert.ok(payload.notes.some((note) => note.includes('token 账')), '应提醒没有用量账')
  assert.ok(payload.notes.some((note) => note.includes('认不出模型')), '应提醒认不出模型')

  const empty = buildExport([], { install: 'abcd1234', from: '2026-12-05', to: '2026-12-05' })
  assert.equal(empty.days.length, 0)
  assert.ok(empty.notes.some((note) => note.includes('一个回合都没有')))
})

test('formatExportMarkdown：人话摘要，含总量与工具表', () => {
  const turns = [
    turn({ tc: 2, tf: 1, tools: [{ n: 'bash', ok: true }, { n: 'bash', ok: false }], model: 'm-a', i: 100, o: 10, fb: 'down', fbr: 'wrong' }),
    turn({ turn: 1, tc: 1, tools: [{ n: 'edit', ok: true }], model: 'm-a', i: 20, o: 2, fb: 'up' }),
  ]
  const payload = buildExport(turns, { install: 'abcd1234', app: '0.9.4', from: '2026-12-05', to: '2026-12-05' })
  const text = formatExportMarkdown(payload)
  assert.ok(text.includes('numa 使用摘要'), '要有标题')
  assert.ok(text.includes('abcd1234'), '要带安装标识')
  assert.ok(text.includes('| 工具 | 调用 | 失败 | 失败率 |'), '要有工具表')
  assert.ok(text.includes('bash'), '要列 bash')
  assert.ok(text.includes('口径说明') === false, '这组数据没有缺口，不该有口径说明')
  assert.equal(text.includes('sess-aaaaaaaa'), false)
})

test('installId：生成一次就固定，坏了会重生成', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsc-install-'))
  try {
    const file = join(dir, 'nested', 'install-id')
    const first = ensureInstallId(file)
    assert.match(first, /^[0-9a-f]{8}$/, `应是 8 位十六进制，实际 ${first}`)
    assert.ok(existsSync(file), '文件应被建出来')
    assert.equal(ensureInstallId(file), first, '第二次读到的必须是同一个')

    writeFileSync(file, '这不是一个合法标识\n', 'utf8')
    const third = ensureInstallId(file)
    assert.match(third, /^[0-9a-f]{8}$/)
    assert.notEqual(third, '这不是一个合法标识')
    assert.equal(readFileSync(file, 'utf8').trim(), third)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
