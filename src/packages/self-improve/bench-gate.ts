/**
 * 验证闸：promote 之前先看最近一次基准跑分有没有掉。
 *
 * ## 为什么放在 promote 这一步
 *
 * 候选来自模型（`propose`）或自修订轮，落盘之后就是「下一次的我照着做」的操作手册。
 * 改错了不会当场报错，而是几天后的一次执行里出事（见 `ledger.ts` 的文件头）。所以在
 * **写入磁盘的前一步**拦，比写完再回滚便宜得多。
 *
 * ## 为什么读文件而不是调服务
 *
 * 基准跑分由 `scripts/flywheel-bench/run.mjs` 产出，飞轮插件只负责采集与周报。
 * 两个功能包之间不互相依赖（`docs/memory-design.md` 的 v10 结论），所以这里约的是
 * **一份文件的形状**，不是一次跨包调用：
 *
 * ```
 * ~/.dsc/flywheel/bench/latest.json
 * { "score": 0..1, "resolved": n, "total": n, "baselineScore": 0..1|null,
 *   "regressions": [{ "id": "off-by-one", "to": "model_failed" }], "at": epochMs }
 * ```
 *
 * 文件不存在 = 还没跑过基准 = 放行（在没有任何基线的时候堵住一切 promote，只会让人
 * 把插件关掉，那比放宽更糟）。文件在且明确回归 = 拦。
 *
 * ## 逃生门
 *
 * 环境变量 `DSC_FLYWHEEL_BENCH_GATE=off` 关掉这道闸。给的是环境变量而不是设置项：
 * 它是「我知道自己在干什么」的一次性旁路，不该变成界面上一个可以永久点掉的开关。
 *
 * @module dsc/plugins/self-improve/bench-gate
 */
import { existsSync, readFileSync } from 'node:fs'
import { dscPath } from '@pneuma/runtime/core/path-policy.js'

/** 闸的判据结果。 */
export interface BenchVerdict {
  /** true = 可以 promote。 */
  ok: boolean
  /** 拦下来的原因（ok 时为空串）。 */
  reason: string
}

/** 基准结果文件的位置（与 `scripts/flywheel-bench/run.mjs` 的 `--latest` 约定一致）。 */
export function benchFile(): string {
  return dscPath('flywheel', 'bench', 'latest.json')
}

/** 结果文件里本模块认得的字段。 */
interface BenchPayload {
  agent?: unknown
  score?: unknown
  resolved?: unknown
  total?: unknown
  baselineScore?: unknown
  regressions?: unknown
  at?: unknown
}

/** 一条回归。 */
interface Regression {
  id?: unknown
  to?: unknown
}

/**
 * 判一次：现在能不能 promote。
 *
 * @returns 放行或拦下 + 一句人话。
 */
export function benchVerdict(): BenchVerdict {
  if ((process.env['DSC_FLYWHEEL_BENCH_GATE'] ?? '').toLowerCase() === 'off') {
    return { ok: true, reason: '' }
  }
  const file = benchFile()
  if (!existsSync(file)) return { ok: true, reason: '' }

  let payload: BenchPayload
  try {
    payload = JSON.parse(readFileSync(file, 'utf8')) as BenchPayload
  } catch {
    // 坏文件不该堵住正常使用：它是遥测，不是账本（与 `.usage.json` 同一条取舍）。
    return { ok: true, reason: '' }
  }

  const score = typeof payload.score === 'number' ? payload.score : null
  const baseline = typeof payload.baselineScore === 'number' ? payload.baselineScore : null
  const total = typeof payload.total === 'number' ? payload.total : 0
  const resolved = typeof payload.resolved === 'number' ? payload.resolved : 0
  const regressions = Array.isArray(payload.regressions) ? (payload.regressions as Regression[]) : []

  // 桩代理跑出来的分数不许当证据：`stub:apply` 天然满分，读它等于用假跑分把闸松开。
  // 这种结果一律当「没跑过」处理（放行），而不是当「跑得很好」。
  if (typeof payload.agent === 'string' && payload.agent.startsWith('stub:')) return { ok: true, reason: '' }

  if (regressions.length > 0) {
    const names = regressions
      .slice(0, 3)
      .map((item) => (typeof item.id === 'string' ? `${item.id}（${typeof item.to === 'string' ? item.to : '?'}）` : '?'))
      .join('、')
    const more = regressions.length > 3 ? ` 等 ${String(regressions.length)} 条` : ''
    return {
      ok: false,
      reason:
        `验证闸拦下了：最近一次基准跑分 ${String(resolved)}/${String(total)}，比基线差，` +
        `回归 ${names}${more}。先把题跑回绿再 promote：` +
        '`node scripts/flywheel-bench/run.mjs --agent <你的代理> --compare <基线> --latest ' + benchFile() + '`。' +
        '确实要硬落地，设 `DSC_FLYWHEEL_BENCH_GATE=off`。',
    }
  }
  if (score !== null && baseline !== null && score < baseline) {
    return {
      ok: false,
      reason:
        `验证闸拦下了：跑分 ${(score * 100).toFixed(0)}% 低于基线 ${(baseline * 100).toFixed(0)}%（逐题没有翻红，但总分掉了）。` +
        '重跑一次确认，或设 `DSC_FLYWHEEL_BENCH_GATE=off` 硬落地。',
    }
  }
  return { ok: true, reason: '' }
}
