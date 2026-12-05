/**
 * 本轮临时目录的登记表：认领范围、pid、清单文件，以及「登记一个目录」。
 *
 * ## 为什么单独一个模块
 *
 * `setupFiles`（`tests/setup/canonical-tmp.ts`）在 CJS 化的上下文里加载，那里
 * `import.meta.url` 拿不到 `file:` scheme。而 `tmp-clean.ts` 顶层用
 * `fileURLToPath(new URL('./rm-release.mjs', import.meta.url))` 定位那个释放句柄的脚本，
 * 从 setupFiles 直接 import 它会抛 `TypeError: The URL must be of scheme file`，
 * 整份配置一个测试都跑不起来（2026-12-05 实测：`ui` 车道报 "no tests"）。
 *
 * 所以把「登记」这部分拆出来：`canonical-tmp.ts` 只依赖本文件，`tmp-clean.ts` 反过来
 * 从这里 re-export，对外接口保持原样。
 *
 * @module dsc/tests/support/run-registry
 */
import { appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'

/**
 * 清理时认领的全部前缀。
 *
 * 为什么不止 `dsc-`：`src/packages` 下各包的 `tests/` 与 `scripts/*.mjs` 里有一批历史目录
 * 直接用 `mkdtempSync(join(tmpdir(), 'numa-…'))` 建（`cli.spec.ts:38`、
 * `subagent.spec.ts:86`、`law-test.mjs:48` 等），绕过了 `createTempDir`。
 * 只认 `dsc-` 时它们既不进登记表、也不进 24 小时兜底，实测在开发机上攒下
 * 496 个目录 / 80MB。`pneuma-` 是老项目名，同理。
 */
export const TEMP_PREFIXES = ['dsc-', 'numa-', 'pneuma-'] as const

/** 目录名是否在清理的认领范围内。 */
export function isTempDirName(name: string): boolean {
  return TEMP_PREFIXES.some((prefix) => name.startsWith(prefix))
}

/** 路径比较用的规范形：先拍平成绝对路径，Windows 再折成小写。 */
export function normalize(path: string): string {
  const abs = resolve(path)
  return process.platform === 'win32' ? abs.toLowerCase() : abs
}

/**
 * 路径 `target` 是否在 `dir` 之内（含 `dir` 本身）。
 *
 * Windows 路径大小写不敏感，统一折成小写再比；`resolve` 先把 `..` 与相对路径拍平，
 * 免得 `a/../..` 这类写法绕过判断。
 */
export function isInside(target: string, dir: string): boolean {
  const left = normalize(target)
  const right = normalize(dir)
  if (left === right) return true
  const prefix = right.endsWith(sep) ? right : right + sep
  return left.startsWith(prefix)
}

/**
 * 本轮主进程 pid。
 *
 * `globalSetup` 把它写进 `DSC_RUN_PID`，worker 继承；没有 globalSetup 的配置
 * （直接用 `--config` 跑单层）退回 `process.ppid`——forks 池里 worker 的父进程就是主进程。
 */
export function currentRunPid(): number {
  const fromEnv = Number(process.env.DSC_RUN_PID)
  if (Number.isInteger(fromEnv) && fromEnv > 0) return fromEnv
  return process.ppid
}

/** `DSC_KEEP_TMP=1`：明确要求保留现场，不登记（下一轮也就不该替它清）。 */
function keepTmpRequested(): boolean {
  return process.env.DSC_KEEP_TMP === '1'
}

/** 本轮目录清单路径。 */
export function runDirsPath(runPid: number, root = tmpdir()): string {
  return join(root, `dsc-run-${String(runPid)}.dirs`)
}

/**
 * 登记一个本轮建的临时目录。
 *
 * 由 `tmp-dir.ts` 的 `createTempDir` 调用：**不写目录内的标记文件**，而是集中记在
 * 临时根下的 `dsc-run-<pid>.dirs`。为什么不在目录里放 `.dsc-run-pid`：`createTempDir`
 * 也用来建临时 git 仓库（`harness.tempRepo()`），多一个未跟踪文件会改变
 * `git status` 的读数，把 `turnDiff` / env-facts 这类用例带歪。登记表在目录外，
 * 对被测工作区零影响。
 */
export function registerRunDir(dir: string, runPid: number, root = tmpdir()): void {
  if (keepTmpRequested()) return
  // 只登记「临时根顶层的可认领目录」（createTempDir 的产物一定长这样）：
  // 清单被篡改或路径写错时，下一轮也不会拿它去删别的位置。
  if (!isInside(dir, root)) return
  if (normalize(dirname(resolve(dir))) !== normalize(root)) return
  if (!isTempDirName(basename(resolve(dir)))) return
  try {
    appendFileSync(runDirsPath(runPid, root), `${dir}\n`, 'utf8')
  } catch {
    // 临时根不可写：没有登记表就退回「24 小时过期清扫」这条老路。
  }
}
