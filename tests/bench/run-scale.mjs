/**
 * 规模化基准入口：串起 S1–S3，每条跑 7 次取中位数，与 `scale-baseline.json` 比。
 *
 * 与 `run.mjs` 同口径：每条基准单独子进程（模块级状态干净）、计时在子进程内部、
 * 基线绑 runner（平台 + 核数 + CPU 型号）、退化线 1.5×、首跑写基线待人审。
 * 基线文件分开存（`scale-baseline.json`），不覆盖 B1–B4 的历史基线。
 *
 * @module tests/bench/run-scale
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { cpus } from 'node:os'
import { join } from 'node:path'
import { BENCH_DIR, REPO_ROOT, runBenchChild } from './helpers.mjs'

const RUNS = 7
const THRESHOLD = 1.5
const CHILD_TIMEOUT_MS = 180_000
const BASELINE_FILE = join(BENCH_DIR, 'scale-baseline.json')
const BASELINE_SCHEMA = 1

const BENCHES = [
  { id: 's1-session-list', file: 's1-session-list.mjs', label: 'S1 千会话列表刷新' },
  { id: 's2-usage-scan', file: 's2-usage-scan.mjs', label: 'S2 50MB 用量日志回读' },
  { id: 's3-startup-phases', file: 's3-startup-phases.mjs', label: 'S3 启动分段' },
]

/** 基线比较时必须一致的结构性字段（防止换数据集后拿更小的活跟旧基线比出假绿）。 */
const STRUCTURAL_DETAIL = {
  's1-session-list': ['sessions', 'active', 'archived', 'workspaces'],
  's2-usage-scan': ['sizeMb', 'bytes', 'lines', 'targetLines', 'requests', 'models'],
  's3-startup-phases': [],
}

function median(values) {
  const sorted = [...values].sort((left, right) => left - right)
  const middle = sorted.length >> 1
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

function round(value) {
  return Math.round(value * 1000) / 1000
}

function runnerId() {
  const cpuList = cpus()
  return `${process.platform}-${process.arch}/${String(cpuList.length)}c/${(cpuList[0]?.model ?? 'unknown').replace(/\s+/g, ' ').trim()}`
}

function environment() {
  const cpuList = cpus()
  return {
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    cpu: cpuList[0]?.model ?? 'unknown',
    cores: cpuList.length,
  }
}

function measure(bench) {
  const samples = []
  for (let run = 1; run <= RUNS; run += 1) {
    process.stdout.write(`  ${bench.label}  第 ${run}/${RUNS} 次 … `)
    const result = runBenchChild(bench.file, REPO_ROOT, CHILD_TIMEOUT_MS)
    if (result.id !== bench.id) throw new Error(`结果 id 不匹配：期望 ${bench.id}，收到 ${String(result.id)}`)
    if (!Number.isFinite(result.value) || result.value <= 0) {
      throw new Error(`测量值不是正数（收到 ${String(result.value)}）`)
    }
    samples.push(result)
    console.log(`${result.value.toFixed(1)}ms`)
  }
  const values = samples.map((sample) => sample.value)
  const medianValue = median(values)
  const medianSample =
    samples.reduce((best, sample) =>
      Math.abs(sample.value - medianValue) < Math.abs(best.value - medianValue) ? sample : best,
    )
  return { median: medianValue, detail: medianSample.detail }
}

function buildBaseline(measured) {
  const benchmarks = {}
  for (const bench of BENCHES) {
    const entry = measured.get(bench.id)
    benchmarks[bench.id] = {
      label: bench.label,
      metric: 'ms',
      median: round(entry.median),
      ...(entry.detail === undefined ? {} : { detail: entry.detail }),
    }
  }
  return {
    schema: BASELINE_SCHEMA,
    note: '由 tests/bench/run-scale.mjs 首跑写入；数值为本机 7 次中位数，人审后提交。',
    recordedAt: new Date().toISOString(),
    runner: runnerId(),
    environment: environment(),
    runs: RUNS,
    regressionRatio: THRESHOLD,
    benchmarks,
  }
}

function readBaseline() {
  let parsed
  try {
    parsed = JSON.parse(readFileSync(BASELINE_FILE, 'utf8'))
  } catch (error) {
    throw new Error(`读不出基线 ${BASELINE_FILE}：${error instanceof Error ? error.message : String(error)}`)
  }
  if (parsed.schema !== BASELINE_SCHEMA) {
    throw new Error(`基线 schema 是 ${String(parsed.schema)}，期望 ${String(BASELINE_SCHEMA)}`)
  }
  if (parsed.benchmarks === null || typeof parsed.benchmarks !== 'object') {
    throw new Error('基线缺少 benchmarks 对象')
  }
  return parsed
}

function compare(baseline, measured) {
  console.log('')
  console.log(`基线：${BASELINE_FILE}`)
  console.log(`录制：${String(baseline.recordedAt)}  node ${String(baseline.environment?.node)}  ${String(baseline.environment?.platform)}`)
  console.log('')
  let degraded = 0
  for (const bench of BENCHES) {
    const current = measured.get(bench.id)
    const saved = baseline.benchmarks[bench.id]
    if (saved === undefined || !Number.isFinite(saved.median) || saved.median <= 0) {
      console.error(`${bench.label}  基线缺少有效 median，判失败`)
      degraded += 1
      continue
    }
    const structural = (STRUCTURAL_DETAIL[bench.id] ?? []).flatMap((key) => {
      if (saved.detail?.[key] === undefined) return [`${key}: 基线缺失`]
      if (current.detail?.[key] !== saved.detail[key]) {
        return [`${key}: 基线=${String(saved.detail[key])} 本次=${String(current.detail?.[key])}`]
      }
      return []
    })
    if (structural.length > 0) {
      degraded += 1
      console.error(`${bench.label}  数据集结构不一致（${structural.join('；')}），判失败`)
      continue
    }
    const ratio = current.median / saved.median
    const slower = ratio > THRESHOLD
    if (slower) degraded += 1
    const status = slower ? `FAIL（耗时退化，阈值 ${THRESHOLD}×）` : 'OK'
    console.log(
      `${bench.label.padEnd(18, ' ')} 基线 ${saved.median.toFixed(1)}ms  中位数 ${current.median.toFixed(1)}ms  ${ratio.toFixed(2)}×  ${status}`,
    )
  }
  return degraded
}

async function main() {
  // 数据集大小由基准自己决定：继承的环境变量会让本次跑小数据跟旧基线比出假绿。
  delete process.env.DSC_BENCH_USAGE_MB
  console.log(`规模化基准：${BENCHES.length} 条 × ${RUNS} 次，退化线 ${THRESHOLD}×`)
  console.log(`工作树：${REPO_ROOT}`)
  console.log(`runner：${runnerId()}`)
  console.log('')

  const measured = new Map()
  let failed = false
  for (const bench of BENCHES) {
    try {
      measured.set(bench.id, measure(bench))
    } catch (error) {
      console.error(`${bench.label} 测量失败：${error instanceof Error ? error.message : String(error)}`)
      failed = true
    }
    console.log('')
  }
  if (failed || measured.size !== BENCHES.length) {
    console.error(`基准没有全部跑完（${measured.size}/${BENCHES.length} 条有结果），不写基线、不判退化。`)
    process.exitCode = 1
    return
  }

  if (!existsSync(BASELINE_FILE)) {
    console.log('测量结果（7 次中位数）：')
    for (const bench of BENCHES) console.log(`  ${bench.label}  ${round(measured.get(bench.id).median).toFixed(1)}ms`)
    const baseline = buildBaseline(measured)
    writeFileSync(BASELINE_FILE, `${JSON.stringify(baseline, null, 2)}\n`, 'utf8')
    console.log('')
    console.log(`首跑建立基线，人审后提交：${BASELINE_FILE}`)
    process.exitCode = 0
    return
  }

  const baseline = readBaseline()
  const sameRunner = baseline.runner === runnerId()
  const enforce = process.argv.includes('--enforce')
  if (!sameRunner && !enforce) {
    console.log(`基线录在：${String(baseline.runner)}`)
    console.log('runner 不同：本次只记录，不判退化（基线绑机器）。')
    console.log('')
    console.log('本次中位数（供人工比对）：')
    for (const bench of BENCHES) console.log(`  ${bench.label}  ${round(measured.get(bench.id).median).toFixed(1)}ms`)
    process.exitCode = 0
    return
  }

  const degraded = compare(baseline, measured)
  console.log('')
  if (degraded > 0) {
    console.error(`${degraded} 条基准退化（阈值 ${THRESHOLD}×）。先确认不是机器负载，再找对应的提交。`)
    process.exitCode = 1
  } else {
    console.log(`全部在 ${THRESHOLD}× 以内。`)
    process.exitCode = 0
  }
}

await main()
