/**
 * 验证闸的集成探针：真跑 `flywheel-bench` 运行器，再验 `self-improve` 的 promote 前置。
 *
 * 为什么包级测试不够：运行器是脚本、前置在另一个包的写入路径上，两边都不能只靠单测。
 * 这里钉五件事：
 *   1. `stub:apply` 能把题做全对（判分链路通），`stub:nil` 全错（失败路径通）；
 *   2. 跑多次取多数（`--k 3`）；
 *   3. `--write-baseline` / `--compare` 能认出回归；
 *   4. 结果文件 `latest.json` 的形状就是验证闸读的那份；
 *   5. `benchVerdict()`：没结果放行、有回归拦下、`DSC_FLYWHEEL_BENCH_GATE=off` 放行。
 *
 * 全程在临时目录里跑，不碰真的 `~/.dsc`。前置：`pnpm run build`。
 *
 * 单独跑：node scripts/flywheel-bench-test.mjs
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const RUNNER = join(ROOT, 'scripts', 'flywheel-bench', 'run.mjs')

/** 临时根：结果文件与 DSC_HOME 都放这里。 */
const HOME = mkdtempSync(join(tmpdir(), 'dsc-bench-probe-'))
process.env['DSC_HOME'] = join(HOME, '.dsc')

const passed = []
const failures = []

/** 跑一条断言。 */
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

/** 跑一次运行器，返回退出码与输出。 */
function run(args) {
  const result = spawnSync(process.execPath, [RUNNER, ...args], { cwd: ROOT, encoding: 'utf8', timeout: 180_000 })
  return { code: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

const baselineFile = join(HOME, 'baseline.json')
const goodFile = join(HOME, 'good.json')
const badFile = join(HOME, 'bad.json')

await check('stub:apply 把四道题全做对', () => {
  const result = run(['--agent', 'stub:apply', '--json', '--write-baseline', baselineFile, '--latest', goodFile])
  assert.equal(result.code, 0, `运行器退出码 ${String(result.code)}：${result.stderr.slice(0, 300)}`)
  const summary = JSON.parse(result.stdout)
  assert.equal(summary.total, 4, `应有 4 道题，实际 ${String(summary.total)}`)
  assert.equal(summary.resolved, 4, `应全对，实际 ${String(summary.resolved)}；细节：${JSON.stringify(summary.tasks)}`)
  assert.equal(summary.score, 1)
  return `${String(summary.resolved)}/${String(summary.total)}，${(summary.score * 100).toFixed(0)}%`
})

await check('stub:nil 全错（失败路径不被吞）', () => {
  const result = run(['--agent', 'stub:nil', '--json'])
  const summary = JSON.parse(result.stdout)
  assert.equal(summary.resolved, 0, `应 0 分，实际 ${String(summary.resolved)}`)
  const statuses = new Set(summary.tasks.map((task) => task.status))
  assert.ok(statuses.has('model_failed'), `应出现 model_failed，实际 ${[...statuses].join(',')}`)
  return `0/${String(summary.total)}，状态 ${[...statuses].join(',')}`
})

await check('--k 3 取多数', () => {
  const result = run(['--agent', 'stub:apply', '--json', '--k', '3', '--only', 'off-by-one'])
  const summary = JSON.parse(result.stdout)
  assert.equal(summary.k, 3)
  assert.equal(summary.total, 1, '--only 应只留一道题')
  assert.equal(summary.tasks[0].id, 'off-by-one')
  assert.equal(summary.tasks[0].statuses.length, 3, '应记下三次的状态')
  return `3 跑，状态 ${summary.tasks[0].statuses.join('/')}`
})

await check('--compare 认出回归并写进 latest.json', () => {
  const result = run(['--agent', 'stub:nil', '--compare', baselineFile, '--latest', badFile])
  const payload = JSON.parse(readFileSync(badFile, 'utf8'))
  assert.equal(payload.total, 4)
  assert.ok(Array.isArray(payload.regressions), 'latest.json 里要有 regressions 数组')
  assert.equal(payload.regressions.length, 4, `应有 4 条回归，实际 ${String(payload.regressions.length)}`)
  assert.equal(payload.baselineScore, 1, '要带上基线分，验证闸靠它判总分')
  assert.ok(result.stdout.includes('回归'), `人读输出应提到回归，实际「${result.stdout.slice(0, 200)}」`)
  return `4 条回归，基线 ${String(payload.baselineScore)}`
})

await check('代理崩溃记为 untrustworthy，不算模型失败', () => {
  const crashAgent = join(HOME, 'crash-agent.mjs')
  writeFileSync(crashAgent, 'console.error("模拟代理崩了"); process.exit(3)\n', 'utf8')
  const result = run(['--agent', `cmd:${process.execPath} ${crashAgent}`, '--json', '--only', 'off-by-one'])
  const summary = JSON.parse(result.stdout)
  assert.equal(summary.tasks[0].status, 'untrustworthy', `应记 untrustworthy，实际 ${summary.tasks[0].status}`)
  assert.equal(summary.untrustworthy, 1)
  return '代理退出码 3 → untrustworthy'
})

/* ── 验证闸本体 ────────────────────────────────────────────────────────────── */

const gate = await import('file:///D:/dsc/lib/packages/self-improve/bench-gate.js')

await check('没有基准结果时放行（不堵死一切 promote）', () => {
  rmSync(join(process.env['DSC_HOME'], 'flywheel'), { recursive: true, force: true })
  const verdict = gate.benchVerdict()
  assert.equal(verdict.ok, true, `应放行，实际：${verdict.reason}`)
  return '文件不存在 → ok'
})

await check('有回归时拦下，并给出怎么修', () => {
  const target = join(process.env['DSC_HOME'], 'flywheel', 'bench')
  mkdirSync(target, { recursive: true })
  writeFileSync(gate.benchFile(), JSON.stringify({
    score: 0.5,
    resolved: 2,
    total: 4,
    baselineScore: 1,
    regressions: [{ id: 'new-file', to: 'model_failed' }, { id: 'off-by-one', to: 'model_failed' }],
    at: Date.now(),
  }), 'utf8')
  const verdict = gate.benchVerdict()
  assert.equal(verdict.ok, false, '有回归必须拦')
  assert.ok(verdict.reason.includes('new-file'), `原因里要点名回归的题，实际：${verdict.reason}`)
  assert.ok(verdict.reason.includes('DSC_FLYWHEEL_BENCH_GATE'), '原因里要给逃生门')
  return '被拦下并点名 new-file'
})

await check('DSC_FLYWHEEL_BENCH_GATE=off 放行', () => {
  process.env['DSC_FLYWHEEL_BENCH_GATE'] = 'off'
  const verdict = gate.benchVerdict()
  delete process.env['DSC_FLYWHEEL_BENCH_GATE']
  assert.equal(verdict.ok, true, '逃生门应放行')
  return '环境变量旁路可用'
})

await check('逐题没红但总分掉了也拦', () => {
  writeFileSync(gate.benchFile(), JSON.stringify({
    score: 0.5,
    resolved: 2,
    total: 4,
    baselineScore: 0.75,
    regressions: [],
    at: Date.now(),
  }), 'utf8')
  const verdict = gate.benchVerdict()
  assert.equal(verdict.ok, false, '总分掉了也要拦')
  assert.ok(verdict.reason.includes('低于基线'), `原因要说清总分掉了，实际：${verdict.reason}`)
  return '总分判定生效'
})

await check('结果文件坏了不堵人（当没跑过）', () => {
  writeFileSync(gate.benchFile(), '{ 这不是 JSON', 'utf8')
  const verdict = gate.benchVerdict()
  assert.equal(verdict.ok, true, '坏文件应放行')
  return '坏 JSON → ok'
})

await check('桩代理的跑分不被采信（防止假绿）', () => {
  writeFileSync(gate.benchFile(), JSON.stringify({
    agent: 'stub:apply',
    score: 1,
    resolved: 4,
    total: 4,
    regressions: [{ id: 'x', to: 'model_failed' }],
  }), 'utf8')
  const verdict = gate.benchVerdict()
  assert.equal(verdict.ok, true, '桩结果应被当成没跑过，不许拿来当证据')
  return 'stub 结果被忽略'
})

/* ── 收口 ──────────────────────────────────────────────────────────────────── */

rmSync(HOME, { recursive: true, force: true })
console.log(`通过 ${String(passed.length)} 失败 ${String(failures.length)}`)
if (failures.length > 0) {
  console.log(`（共 ${String(passed.length + failures.length)} 条，失败明细见上面的 FAIL 行）`)
}
process.exit(failures.length === 0 ? 0 : 1)
