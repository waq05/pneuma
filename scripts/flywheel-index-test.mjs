/**
 * 数据飞轮的集成探针：真装插件、真写盘。
 *
 * 为什么包级测试不够：`src/packages/flywheel/tests/flywheel.test.mjs` 钉的是派生与落盘的
 * **纯规则**，而飞轮真正会出事的地方在接线面：
 *   1. 两条命令真的注册上了（`/flywheel`、`/fb`）；
 *   2. `/flywheel index` 真的会在 `$DSC_HOME/flywheel/turns/` 下写出按天分片；
 *   3. 分片里**一个用户原文都没有**（隐私红线，这条只能拿真数据端到端验）；
 *   4. `/fb down <原因>` 真的把标写进 `feedback.jsonl`，且轮号指着上一个回合；
 *   5. `dsc/turn-end` 真的会驱动一次增量索引。
 *
 * 全程在临时 `DSC_HOME` 里跑，不碰真的 `~/.dsc`。前置：`pnpm run build`（装的是 lib/ 产物）。
 *
 * 单独跑：node scripts/flywheel-index-test.mjs
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mountPlugin, runCommand, tick } from './_testkit.mjs'

/** 临时主目录：会话库与飞轮目录都从这里派生。 */
const HOME = mkdtempSync(join(tmpdir(), 'dsc-flywheel-probe-'))
process.env['DSC_HOME'] = join(HOME, '.dsc')
const DSC = process.env['DSC_HOME']

/** 用户原文里埋一句独一无二的话，最后断言它没有出现在分片里。 */
const SECRET = '这是用户的原话不该落进飞轮-7f3a91'

const passed = []
const failures = []

/** 跑一条断言：通过记一行，失败记原因并继续（一次看全，别让第一条失败挡住后面的）。 */
async function check(name, fn) {
  try {
    const detail = await fn()
    passed.push(name)
    console.log(`PASS ${name}${detail === undefined ? '' : ` — ${detail}`}`)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    failures.push(`${name}: ${message}`)
    console.log(`FAIL ${name} — ${message}`)
  }
}

/** 造一份会话日志：三轮，最后还有一轮没闭合（只有 user，没有收尾）。 */
function seedSession() {
  const dir = join(DSC, 'sessions', 'D-work')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'probe-1.jsonl')
  // 时刻要落在「最近 7 天」里，否则 /flywheel report 的窗口会把它们全滤掉。
  const base = Date.now() - 6 * 3_600_000
  const at = (offset) => base + offset
  const lines = [
    { type: 'meta', id: 'probe-1', cwd: 'D:\\work', createdAt: at(0) },
    { type: 'state', id: 'model', payload: { provider: 'p', model: 'm' } },
    { type: 'user', text: SECRET, ts: at(1000) },
    { type: 'assistant', text: '好的', reasoning: '', ts: at(1400) },
    { type: 'tool', callId: 'c1', name: 'bash', text: 'ok', ts: at(1500) },
    { type: 'user', text: '第二问', ts: at(2000) },
    { type: 'assistant', text: '第二答', reasoning: '', ts: at(2300) },
    { type: 'tool', callId: 'c2', name: 'edit', text: '炸了', error: '失败', ts: at(2400) },
    { type: 'notice', notice: { kind: 'turn-error', text: '模型挂了' }, ts: at(2500) },
    { type: 'user', text: '第三问', ts: at(3000) },
    { type: 'assistant', text: '第三答', reasoning: '', ts: at(3300) },
    { type: 'user', text: '第四问（还没跑完）', ts: at(4000) },
  ]
  writeFileSync(file, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`, 'utf8')
  return file
}

/** 读全部分片，返回解析后的行。 */
function readShards() {
  const dir = join(DSC, 'flywheel', 'turns')
  if (!existsSync(dir)) return []
  const out = []
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith('.jsonl')) continue
    for (const line of readFileSync(join(dir, name), 'utf8').split('\n')) {
      if (line.trim() !== '') out.push(JSON.parse(line))
    }
  }
  return out
}

const file = seedSession()

/* ── 一、装配面 ────────────────────────────────────────────────────────────── */

const events = new Map()
const session = {
  filePath: file,
  meta: { id: 'probe-1', cwd: 'D:\\work' },
}
const mounted = await mountPlugin('flywheel', {
  seed: {
    // cordis 的 effect(fn) 会立即执行 fn；假 ctx 默认不执行，命令就一条都注册不上。
    effect(run) {
      return run()
    },
    on(name, handler) {
      events.set(name, handler)
      return () => events.delete(name)
    },
    session: { current: () => session },
  },
})
const { captured } = mounted

await check('两条命令都注册上了', () => {
  assert.ok(captured.commands.has('flywheel'), `/flywheel 没注册（现有：${[...captured.commands.keys()].join(', ')}）`)
  assert.ok(captured.commands.has('fb'), '/fb 没注册')
  return `/flywheel、/fb（args：${captured.commands.get('fb').spec.args}）`
})

await check('turn-end 事件挂上了', () => {
  assert.ok(events.has('dsc/turn-end'), '没订阅 dsc/turn-end，轮尾增量不会发生')
  return 'dsc/turn-end'
})

/* ── 二、回填 ──────────────────────────────────────────────────────────────── */

await check('/flywheel index 写出按天分片，且不含用户原文', async () => {
  const notices = await runCommand(captured, 'flywheel', ['index'])
  const rows = readShards()
  assert.ok(rows.length > 0, `/flywheel index 后一个回合都没入账（回执：${notices.join(' / ')}）`)
  assert.equal(rows.length, 3, `四轮里最后一轮没闭合，应入账 3 轮，实际 ${String(rows.length)}`)
  const text = JSON.stringify(rows)
  assert.equal(text.includes(SECRET), false, '分片里出现了用户原文')
  assert.equal(text.includes('D:\\\\work'), false, '分片里出现了 cwd 原文（应该是哈希）')
  const first = rows[0]
  assert.equal(typeof first.cwd, 'string', 'cwd 应是哈希字符串')
  assert.equal(first.cwd.length, 12, `cwd 哈希应 12 位，实际 ${String(first.cwd.length)}`)
  assert.equal(first.prov, 'p')
  assert.equal(first.model, 'm')
  // 第二轮带 turn-error，必须是 error。
  const errored = rows.filter((row) => row.end === 'error')
  assert.equal(errored.length, 1, `应有 1 轮 error，实际 ${String(errored.length)}`)
  assert.equal(errored[0].tf, 1, 'error 那一轮应记 1 次工具失败')
  const shards = readdirSync(join(DSC, 'flywheel', 'turns')).filter((name) => name.endsWith('.jsonl'))
  return `${String(rows.length)} 轮、${String(shards.length)} 个分片、无原文`
})

await check('再跑一次 index：没变的文件跳过', async () => {
  const notices = await runCommand(captured, 'flywheel', ['index'])
  const line = notices.join(' ')
  assert.ok(line.includes('跳过'), `回执里应说跳过，实际「${line}」`)
  assert.equal(readShards().length, 3, '重复索引不该重复入账')
  return line
})

/* ── 三、打标 ──────────────────────────────────────────────────────────────── */

await check('/fb down wrong 写进反馈流，轮号指向上一个回合', async () => {
  const notices = await runCommand(captured, 'fb', ['down', 'wrong', '答非所问'])
  const feedbackFile = join(DSC, 'flywheel', 'feedback.jsonl')
  assert.ok(existsSync(feedbackFile), `反馈流没建出来（回执：${notices.join(' / ')}）`)
  const rows = readFileSync(feedbackFile, 'utf8').split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line))
  assert.equal(rows.length, 1, `应只有一条打标，实际 ${String(rows.length)}`)
  assert.equal(rows[0].fb, 'down')
  assert.equal(rows[0].reason, 'wrong')
  assert.equal(rows[0].turn, 3, `上一个回合是第 3 轮（0 基），实际 ${String(rows[0].turn)}`)
  assert.equal(rows[0].note, '答非所问')
  return `第 ${String(rows[0].turn)} 轮 👎 wrong`
})

await check('/fb down 不给原因会被拒，盘上不新增', async () => {
  const notices = await runCommand(captured, 'fb', ['down'])
  const feedbackFile = join(DSC, 'flywheel', 'feedback.jsonl')
  const count = readFileSync(feedbackFile, 'utf8').split('\n').filter((line) => line.trim() !== '').length
  assert.equal(count, 1, '缺原因的那一标不该落盘')
  assert.ok(notices.join(' ').includes('原因'), `回执应提示原因，实际「${notices.join(' / ')}」`)
  return '拒收且不落盘'
})

await check('/fb up 记一条赞', async () => {
  await runCommand(captured, 'fb', ['up'])
  const rows = readFileSync(join(DSC, 'flywheel', 'feedback.jsonl'), 'utf8')
    .split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line))
  assert.equal(rows.length, 2)
  assert.equal(rows[1].fb, 'up')
  assert.equal(rows[1].reason, undefined)
  return '第 3 轮 👍'
})

/* ── 四、轮尾增量 ──────────────────────────────────────────────────────────── */

await check('turn-end 之后新闭合的那一轮自动入账', async () => {
  // 用户把第四轮跑完了：文件长出一条 assistant。
  const before = readFileSync(file, 'utf8')
  writeFileSync(file, `${before}${JSON.stringify({ type: 'assistant', text: '第四答', reasoning: '', ts: 4300 })}\n`, 'utf8')
  const handler = events.get('dsc/turn-end')
  assert.ok(handler !== undefined, '没有 turn-end 处理函数')
  handler('completed', { sessionId: 'probe-1' })
  // 插件挪到 setImmediate 才跑，等两拍。
  await tick(10)
  await tick(10)
  const rows = readShards()
  assert.equal(rows.length, 4, `turn-end 之后应入账 4 轮，实际 ${String(rows.length)}`)
  return `/flywheel status 之外的自动路径可用`
})

await check('/flywheel status 报得出账面', async () => {
  const notices = await runCommand(captured, 'flywheel', ['status'])
  const line = notices.join(' ')
  assert.ok(line.includes('4 轮'), `账面应写 4 轮，实际「${line}」`)
  assert.ok(line.includes('打标'), `账面应报打标数，实际「${line}」`)
  return line
})

/* ── 五、周报 ──────────────────────────────────────────────────────────────── */

await check('/flywheel report 写出周报，样本不足时不编结论', async () => {
  const notices = await runCommand(captured, 'flywheel', ['report'])
  const line = notices.join(' ')
  // 4 轮远低于 20 轮的下限：报表不许硬下结论，必须明说无高置信项。
  assert.ok(line.includes('无高置信项'), `样本不足时回执应说无高置信项，实际「${line}」`)
  const dir = join(DSC, 'flywheel', 'reports')
  assert.ok(existsSync(dir), `周报目录没建出来（回执：${line}）`)
  const files = readdirSync(dir).filter((name) => name.endsWith('.md'))
  assert.equal(files.length, 1, `应写出 1 份周报，实际 ${String(files.length)}`)
  const text = readFileSync(join(dir, files[0]), 'utf8')
  assert.ok(text.includes('基线'), '周报缺少基线一节')
  assert.ok(text.includes('本周无高置信项'), '周报正文该写「本周无高置信项」')
  assert.ok(text.includes('低于 20 轮'), `周报该写清样本不足，实际正文前 200 字「${text.slice(0, 200)}」`)
  assert.equal(text.includes(SECRET), false, '周报里出现了用户原文')
  return `${files[0]}（${String(text.length)} 字节）`
})

await check('/flywheel report 30 能换窗口', async () => {
  const notices = await runCommand(captured, 'flywheel', ['report', '30'])
  assert.ok(notices.join(' ').includes('30 天'), `回执应写 30 天，实际「${notices.join(' / ')}」`)
  return '窗口可调'
})

/* ── 六、导出（M4a）────────────────────────────────────────────────────────── */

await check('/flywheel export 写出 JSON 与 markdown，且不含原文与会话 id', async () => {
  const notices = await runCommand(captured, 'flywheel', ['export'])
  const dir = join(DSC, 'flywheel', 'exports')
  assert.ok(existsSync(dir), `导出目录没建出来（回执：${notices.join(' / ')}）`)
  const others = readdirSync(dir).filter((name) => name.endsWith('.json'))
  assert.equal(others.length, 1, `应写出 1 份 JSON，实际 ${String(others.length)}`)
  const stem = others[0].replace(/\.json$/, '')

  const json = readFileSync(join(dir, `${stem}.json`), 'utf8')
  const payload = JSON.parse(json)
  assert.match(payload.install, /^[0-9a-f]{8}$/, `安装标识应是 8 位十六进制，实际 ${String(payload.install)}`)
  assert.equal(payload.v, 1)
  assert.ok(payload.days.length >= 1, '应至少有一天')
  assert.equal(json.includes(SECRET), false, '导出里出现了用户原文')
  assert.equal(json.includes('probe-1'), false, '导出里出现了会话 id')
  assert.equal(json.includes('D:\\\\work'), false, '导出里出现了 cwd 原文')
  // 计数确实数进去了：夹具里 bash 成功一次、edit 失败一次。
  const tools = Object.assign({}, ...payload.days.map((day) => day.tools))
  assert.equal(tools.bash?.calls, 1, `bash 应被调 1 次，实际 ${JSON.stringify(tools.bash)}`)
  assert.equal(tools.edit?.fails, 1, `edit 应失败 1 次，实际 ${JSON.stringify(tools.edit)}`)

  const md = readFileSync(join(dir, `${stem}.md`), 'utf8')
  assert.ok(md.includes('numa 使用摘要'), 'markdown 缺标题')
  assert.ok(md.includes(payload.install), 'markdown 要带安装标识')
  assert.equal(md.includes(SECRET), false, 'markdown 里出现了用户原文')
  return `${stem}.json + .md`
})

await check('/flywheel export reset 删掉安装标识', async () => {
  const idFile = join(DSC, 'flywheel', 'install-id')
  assert.ok(existsSync(idFile), '导出之后应当有 install-id 文件')
  const notices = await runCommand(captured, 'flywheel', ['export', 'reset'])
  assert.equal(existsSync(idFile), false, 'reset 之后文件应被删掉')
  assert.ok(notices.join(' ').includes('安装标识'), `回执应提到安装标识，实际「${notices.join(' / ')}」`)
  return '已删除，下次导出会重新生成'
})

/* ── 五、收口 ──────────────────────────────────────────────────────────────── */

mounted.dispose()
rmSync(HOME, { recursive: true, force: true })

console.log(`通过 ${String(passed.length)} 失败 ${String(failures.length)}`)
if (failures.length > 0) {
  console.log(`（共 ${String(passed.length + failures.length)} 条，失败明细见上面的 FAIL 行）`)
}
process.exit(failures.length === 0 ? 0 : 1)
