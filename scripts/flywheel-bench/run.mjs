/**
 * 数据飞轮的验证闸：跑一遍小任务集，按四态判分，出基线对比。
 *
 * ## 为什么要有它
 *
 * 技能、记忆、提示词的改动都是「下次执行才会出事」的类型（见 `self-improve/ledger.ts`
 * 的文件头）。没有一份固定的题，就没有任何东西能证明「这次改动是变好了还是变坏了」。
 * 这一步是把「记录历史」变成「飞轮」的唯一开关。
 *
 * ## 判分只有四态，环境问题不算模型失败
 *
 * | 状态 | 谁判 | 含义 |
 * |---|---|---|
 * | `resolved` | 任务的 check | 目标达成，且原有行为没坏 |
 * | `model_failed` | 任务的 check | 跑了但没做对 |
 * | `unverifiable` | 任务的 check | 判不了（缺依赖、目标没出现），**不能说人家没修好** |
 * | `untrustworthy` | 本运行器 | 这一跑本身不可信：代理超时 / 崩溃 / 检查脚本自己抛错 |
 *
 * 把环境问题算成模型失败，是评测里最常见的脏数据（`docs/dsh-sdk-eval-integration.md:150-158`
 * 记了同一口径）。所以 `unverifiable` 与 `model_failed` 必须分开。
 *
 * ## 代理是可插拔的，本文件不含任何模型协议
 *
 * `--agent` 只认三种：
 *   - `stub:apply` —— 把任务自带的 `solution` 写进工作目录（**用来验运行器本身**，不代表模型能力）；
 *   - `stub:nil`   —— 什么都不做（验「失败路径」）；
 *   - `cmd:<命令>` —— 在工作目录里执行一条命令，谁改的文件都行。
 *
 * 真跑模型走 `cmd:`，例如仓库里已有的 SDK 客户端：
 *   `--agent "cmd:python scripts/dsh-sdk-eval/python/solve_patch.py --issue-file $BENCH_TASK …"`
 * 本运行器不内置模型调用：写一套没被真跑过的协议客户端，只会得到「看起来能跑」的假证据。
 *
 * 用法：
 *   node scripts/flywheel-bench/run.mjs --agent stub:apply
 *   node scripts/flywheel-bench/run.mjs --agent stub:nil --json
 *   node scripts/flywheel-bench/run.mjs --agent "cmd:…" --k 3 --compare baseline.json
 *   node scripts/flywheel-bench/run.mjs --agent stub:apply --write-baseline baseline.json
 *
 * 退出码：默认只看「跑起来了没有」；给了 `--min <0..1>` 才按分数线判（低于就退 1）。
 *
 * @module dsc/scripts/flywheel-bench/run
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..', '..')
const TASKS_DIR = join(HERE, 'tasks')

/** 四态判分。 */
export const STATUSES = ['resolved', 'model_failed', 'unverifiable', 'untrustworthy']

/** 一条任务的默认超时（毫秒）。真模型一题通常两三分钟。 */
const DEFAULT_TIMEOUT_MS = 180_000

/** 解析命令行：只认 `--flag value` 与 `--flag=value`。 */
function parseArgs(argv) {
  const out = { agent: '', k: 1, suite: '', compare: '', writeBaseline: '', latest: '', timeout: DEFAULT_TIMEOUT_MS, min: null, json: false, only: [] }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--json') { out.json = true; continue }
    if (!arg.startsWith('--')) {
      // 不认位置参数：`cmd:` 代理的命令里带空格时，外壳会把它拆成好几个 argv，
      // 把命令碎片当成任务 id 会得到一句「没有匹配的任务」，看不出真正的原因。
      throw new Error(`不认识的参数：${arg}（要指定单条任务用 --only <id,id>）`)
    }
    const eq = arg.indexOf('=')
    const key = (eq === -1 ? arg.slice(2) : arg.slice(2, eq))
    const value = eq === -1 ? argv[++index] : arg.slice(eq + 1)
    if (value === undefined) throw new Error(`参数 ${arg} 缺值`)
    switch (key) {
      case 'agent': out.agent = value; break
      case 'k': out.k = Math.max(1, Number.parseInt(value, 10) || 1); break
      case 'suite': out.suite = value; break
      case 'only': out.only = value.split(',').map((item) => item.trim()).filter((item) => item !== ''); break
      case 'compare': out.compare = value; break
      case 'write-baseline': out.writeBaseline = value; break
      case 'latest': out.latest = value; break
      case 'timeout': out.timeout = Math.max(1000, Number.parseInt(value, 10) || DEFAULT_TIMEOUT_MS); break
      case 'min': out.min = Math.min(1, Math.max(0, Number(value))); break
      default: throw new Error(`不认识的参数：${arg}`)
    }
  }
  return out
}

/** 载入任务集：`tasks/*.mjs`，每个文件一个任务。 */
async function loadTasks(suite, only) {
  if (!existsSync(TASKS_DIR)) throw new Error(`任务目录不存在：${TASKS_DIR}`)
  const files = readdirSync(TASKS_DIR).filter((name) => name.endsWith('.mjs')).sort()
  const tasks = []
  for (const name of files) {
    const mod = await import(pathToFileURL(join(TASKS_DIR, name)).href)
    const task = mod.default
    if (task === undefined || typeof task.id !== 'string') throw new Error(`${name} 没导出合法的 default（要有 id）`)
    // 摘下文件名：`cmd:` 代理要靠它拿到任务原文的路径（文件名不一定等于 id）。
    tasks.push({ ...task, file: join(TASKS_DIR, name) })
  }
  const wanted = tasks.filter((task) => suite === '' || (task.suite ?? 'smoke') === suite)
  if (only.length === 0) return wanted
  return wanted.filter((task) => only.includes(task.id))
}

/** 把任务自带的起始文件写进工作目录，并把需求原文落成 `TASK.md`。 */
function writeSeed(task, workdir) {
  for (const [name, body] of Object.entries(task.seed ?? {})) {
    const target = join(workdir, name)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, body, 'utf8')
  }
  // 需求原文写进工作目录：外部代理只认路径，不该去解析任务模块。
  writeFileSync(join(workdir, 'TASK.md'), `# ${task.id}\n\n${task.prompt}\n`, 'utf8')
  return join(workdir, 'TASK.md')
}

/** 桩代理：`apply` 把答案写进去，`nil` 什么都不做。 */
function runStub(mode, task, workdir) {
  if (mode === 'nil') return { ok: true, detail: '桩代理未做任何改动' }
  for (const [name, body] of Object.entries(task.solution ?? {})) {
    const target = join(workdir, name)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, body, 'utf8')
  }
  return { ok: true, detail: `桩代理写入 ${String(Object.keys(task.solution ?? {}).length)} 个文件` }
}

/** 跑一条外部命令当代理。 */
function runCommand(command, task, workdir, timeout, taskFile) {
  const result = spawnSync(command, {
    cwd: workdir,
    shell: true,
    encoding: 'utf8',
    timeout,
    env: {
      ...process.env,
      BENCH_TASK: taskFile,
      BENCH_WORKDIR: workdir,
      BENCH_TASK_ID: task.id,
    },
  })
  if (result.error !== undefined && result.error !== null) {
    return { ok: false, detail: `代理起不来：${result.error.message}` }
  }
  if (result.signal !== null && result.signal !== undefined) {
    return { ok: false, detail: `代理被信号 ${String(result.signal)} 杀掉（多半是超时 ${String(timeout)}ms）` }
  }
  if (result.status !== 0) {
    const tail = (result.stderr ?? '').trim().split('\n').slice(-3).join(' / ')
    return { ok: false, detail: `代理退出码 ${String(result.status)}：${tail.slice(0, 200)}` }
  }
  return { ok: true, detail: '代理正常退出' }
}

/** 执行任务的 check；抛错算 `untrustworthy`（判不了，不许赖模型）。 */
async function runCheck(task, workdir) {
  const read = (name) => readFileSync(join(workdir, name), 'utf8')
  const load = (name) => import(`${pathToFileURL(join(workdir, name)).href}?t=${String(Date.now())}`)
  try {
    const verdict = await task.check({ workdir, read, load })
    const status = verdict?.status
    if (!STATUSES.includes(status)) return { status: 'untrustworthy', detail: `check 返回了不认识的状态：${String(status)}` }
    return { status, detail: String(verdict.detail ?? '') }
  } catch (error) {
    return { status: 'untrustworthy', detail: `check 自己抛错：${error instanceof Error ? error.message : String(error)}` }
  }
}

/** 写一份可被门禁读的结果文件。 */
function summarize(run) {
  return {
    suite: run.suite,
    at: run.at,
    agent: run.agent,
    k: run.k,
    score: run.score,
    resolved: run.resolved,
    total: run.total,
    unverifiable: run.tasks.filter((task) => task.status === 'unverifiable').length,
    untrustworthy: run.tasks.filter((task) => task.status === 'untrustworthy').length,
    tasks: run.tasks.map((task) => ({ id: task.id, status: task.status, statuses: task.statuses, detail: task.detail })),
  }
}

/** 按基线对比，找回归。 */
function compareWith(run, baseline) {
  const before = new Map((baseline.tasks ?? []).map((task) => [task.id, task.status]))
  const regressions = []
  const changed = []
  for (const task of run.tasks) {
    const was = before.get(task.id)
    if (was === task.status) continue
    changed.push({ id: task.id, from: was ?? '(新题)', to: task.status })
    if (was === 'resolved' && task.status !== 'resolved') regressions.push({ id: task.id, to: task.status })
  }
  return { regressions, changed, beforeScore: typeof baseline.score === 'number' ? baseline.score : null }
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.agent === '') throw new Error('必须给 --agent（stub:apply / stub:nil / cmd:<命令>）')
  const tasks = await loadTasks(options.suite, options.only)
  if (tasks.length === 0) throw new Error('没有匹配的任务')

  const runs = []
  for (const task of tasks) {
    const statuses = []
    const details = []
    for (let round = 1; round <= options.k; round += 1) {
      const workdir = mkdtempSync(join(tmpdir(), `numa-bench-${task.id.replace(/[^\w-]/g, '_')}-`))
      try {
        const taskFile = writeSeed(task, workdir)
        let agent
        if (options.agent === 'stub:apply') agent = runStub('apply', task, workdir)
        else if (options.agent === 'stub:nil') agent = runStub('nil', task, workdir)
        else if (options.agent.startsWith('cmd:')) agent = runCommand(options.agent.slice(4), task, workdir, options.timeout, taskFile)
        else throw new Error(`不认识的代理：${options.agent}`)
        if (!agent.ok) {
          statuses.push('untrustworthy')
          details.push(agent.detail)
          continue
        }
        const verdict = await runCheck(task, workdir)
        statuses.push(verdict.status)
        details.push(verdict.detail)
      } finally {
        rmSync(workdir, { recursive: true, force: true })
      }
    }
    // 跑多次取多数：k=3 时两跑对就算这条题过了（单跑噪声太大）。
    const resolvedRuns = statuses.filter((status) => status === 'resolved').length
    const status = resolvedRuns * 2 > statuses.length ? 'resolved' : pickWorst(statuses)
    runs.push({ id: task.id, status, statuses, detail: details.filter((text) => text !== '').join('；').slice(0, 300) })
  }

  const resolved = runs.filter((task) => task.status === 'resolved').length
  const run = {
    suite: options.suite === '' ? 'all' : options.suite,
    at: Date.now(),
    agent: options.agent,
    k: options.k,
    resolved,
    total: runs.length,
    score: runs.length === 0 ? 0 : resolved / runs.length,
    tasks: runs,
  }

  // 基线对比：`--compare` 读，`--write-baseline` 写。
  let comparison = null
  if (options.compare !== '') {
    if (!existsSync(options.compare)) throw new Error(`基线不存在：${options.compare}`)
    comparison = compareWith(run, JSON.parse(readFileSync(options.compare, 'utf8')))
  }

  const summary = summarize(run)
  // 桩代理的结果不许落到默认落点上：`stub:apply` 当然满分，那份结果一旦被验证闸读到，
  // 等于用一个假跑分把闸门松开了。桩想写文件只能显式 `--latest`（自检就这么用）。
  let latest = options.latest
  if (latest === '' && !options.agent.startsWith('stub:')) {
    latest = join(process.env['DSC_HOME'] ?? join(homedir(), '.dsc'), 'flywheel', 'bench', 'latest.json')
  }
  if (options.writeBaseline !== '') {
    mkdirSync(dirname(resolve(options.writeBaseline)), { recursive: true })
    writeFileSync(resolve(options.writeBaseline), `${JSON.stringify(summary, null, 2)}\n`, 'utf8')
  }
  if (latest !== '') {
    const payload = { ...summary, ...(comparison === null ? {} : { baselineScore: comparison.beforeScore, regressions: comparison.regressions }) }
    mkdirSync(dirname(resolve(latest)), { recursive: true })
    writeFileSync(resolve(latest), `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  }

  if (options.json) {
    console.log(JSON.stringify({ ...summary, ...(comparison === null ? {} : { comparison }) }, null, 2))
  } else {
    console.log(`数据飞轮验证闸：${run.suite}（代理 ${run.agent}，每题 ${String(options.k)} 跑）`)
    for (const task of run.tasks) {
      const mark = task.status === 'resolved' ? '✓' : task.status === 'model_failed' ? '✗' : '?'
      console.log(`  ${mark} ${task.id.padEnd(16)} ${task.status}${task.detail === '' ? '' : `  ${task.detail}`}`)
    }
    console.log(`  得分 ${String(run.resolved)}/${String(run.total)}（${(run.score * 100).toFixed(0)}%）`)
    if (comparison !== null) {
      console.log(`  对比基线 ${comparison.beforeScore === null ? '—' : `${(comparison.beforeScore * 100).toFixed(0)}%`}：`)
      if (comparison.changed.length === 0) console.log('  和基线一模一样')
      for (const item of comparison.changed) console.log(`  · ${item.id}：${item.from} → ${item.to}`)
      if (comparison.regressions.length > 0) console.log(`  ⚠ 回归 ${String(comparison.regressions.length)} 条`)
    }
    if (options.writeBaseline !== '') console.log(`  基线已写入 ${relative(ROOT, resolve(options.writeBaseline))}`)
    if (latest !== '') console.log(`  结果已写入 ${relative(ROOT, resolve(latest))}`)
  }

  if (options.min !== null && run.score < options.min) process.exit(1)
  process.exit(0)
}

/** 多条状态里挑最坏的那个（多数决平手时用）。 */
function pickWorst(statuses) {
  for (const worst of ['untrustworthy', 'model_failed', 'unverifiable', 'resolved']) {
    if (statuses.includes(worst)) return worst
  }
  return 'untrustworthy'
}

await main()
