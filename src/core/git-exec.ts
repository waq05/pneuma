/**
 * 受控执行 git 的公共层：`execFile` 固定子命令数组（无 shell、无拼接）＋ `--porcelain -z`
 * 输出的解析与路径基准换算。
 *
 * 谁在用：`desktop-dock` 插件（dock 面板的文件与 git 那一批 op）与 `git` 插件（当前工作区
 * 的分支/改动读数快照面）。两处都在读同一个工作区的现状，执行姿势与解析规则必须**只有
 * 一份**——尤其是 `-z` 的 rename 双记录：漏跳过紧跟的那条，一次重命名会被数成两个改动。
 *
 * 路径基准：git 报的永远是**仓库根相对**路径，而 dsc 的文件读取边界与界面展示都以**会话
 * 工作目录**为基准。两套基准在这一层一刀切开（{@link toWorkspacePath}）：工作目录之外的
 * 变更整条不列，既不越出安全边界，也不让界面上点一行得到「读不到这个条目」。
 *
 * @module dsc/core/git-exec
 */
import { execFile } from 'node:child_process'

/**
 * 子进程的环境：剥掉继承来的 `GIT_*`，再叠调用方给的。
 *
 * 为什么先剥：用户 shell 里只要设过 `GIT_DIR`（git worktree、多仓并行时很常见），每条命令
 * 都会被带到那个仓去；只叠我们自己的值挡不住没传的那几个。剥干净再叠，调用方给什么就是
 * 什么，没给的一律按「普通 git」走。
 */
function childEnv(extra?: Record<string, string | undefined>): Record<string, string> {
  // 只把有值的键交给 execFile：`undefined` 在这里表示「这次不覆盖」，不是要写一个
  // 字符串 "undefined" 进去；显式过滤，子进程拿到的环境只有一种解释。
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    // Windows 的环境变量名不区分大小写：`Git_Dir` 一样会影响 git，按大写判才剥得干净。
    if (key.toUpperCase().startsWith('GIT_') || value === undefined) continue
    env[key] = value
  }
  if (extra !== undefined) {
    for (const [key, value] of Object.entries(extra)) {
      if (value !== undefined) env[key] = value
    }
  }
  return env
}

/**
 * 受控执行 git（固定首参字面量 + 参数数组；无 shell）。超时由 execFile 自己收进程。
 *
 * @param env - 额外环境变量（影子仓库靠 `GIT_DIR` / `GIT_WORK_TREE` / `GIT_INDEX_FILE`
 *   隔离，见 `packages/checkpoint/shadow.ts`）。不传 = 与从前完全一致。
 */
export function git(
  cwd: string,
  args: string[],
  timeoutMs = 15000,
  env?: Record<string, string | undefined>,
): Promise<string> {
  return new Promise((resolveDone, rejectDone) => {
    execFile(
      'git',
      args,
      // timeout 原来只在自己这层 reject，git 进程继续跑（2026-09-29 审查）：
      // 交给 execFile 的 timeout + killSignal，超时连进程一起收掉。
      { cwd, env: childEnv(env), maxBuffer: 8 * 1024 * 1024, windowsHide: true, timeout: timeoutMs, killSignal: 'SIGKILL' },
      (error, stdout, stderr) => {
        if (error !== undefined && error !== null) {
          rejectDone(new Error(String(stderr || error.message).slice(0, 800)))
        } else {
          resolveDone(String(stdout))
        }
      },
    )
  })
}

/** {@link gitRun} 的结果：**不抛错**，把三种结局都摆出来。 */
export interface GitRunResult {
  ok: boolean
  /** 退出码；被信号杀掉或压根没起来时是 null。 */
  code: number | null
  stdout: string
  stderr: string
  /** 超时被 kill（`git worktree add` 在大仓库上会碰到）。 */
  timedOut: boolean
}

/**
 * 与 {@link git} 相同的执行姿势，但**不抛错**、且能把输出边跑边交出去。
 *
 * 为什么另开一个而不是给 `git` 加参数：`git` 的契约是「成功给 stdout、失败抛一句
 * 800 字以内的 stderr」，工作树创建要的是「成功失败都拿到完整 stderr + 退出码，
 * 并且每来一行就上屏」。两者的形状差得太远，塞进一个函数会让两边的调用点都变糊。
 *
 * @param onOutput - 每来一段输出调一次（stdout 与 stderr 都算）。用于把 `git worktree add`
 *   的进度实时写进创建记录。
 */
export function gitRun(
  cwd: string,
  args: string[],
  options: { timeoutMs?: number; onOutput?: (text: string) => void; maxBuffer?: number } = {},
): Promise<GitRunResult> {
  const onOutput = options.onOutput
  return new Promise((done) => {
    const child = execFile(
      'git',
      args,
      {
        cwd,
        env: childEnv(),
        maxBuffer: options.maxBuffer ?? 8 * 1024 * 1024,
        windowsHide: true,
        timeout: options.timeoutMs ?? 15000,
        killSignal: 'SIGKILL',
      },
      (error, stdout, stderr) => {
        done({
          ok: error === undefined || error === null,
          code: error === null || error === undefined ? 0 : (error as { code?: number }).code ?? null,
          stdout: String(stdout),
          stderr: String(stderr),
          timedOut: error !== undefined && error !== null && error.killed === true && error.signal === 'SIGKILL',
        })
      },
    )
    if (onOutput !== undefined) {
      child.stdout?.on('data', (chunk: unknown) => onOutput(String(chunk)))
      child.stderr?.on('data', (chunk: unknown) => onOutput(String(chunk)))
    }
  })
}

/**
 * `--porcelain=v1 -z` 的输出解析。
 *
 * 为什么必须带 `-z`：默认（不带 -z）的 porcelain 会对非 ASCII 路径做 C 引号转义
 * （`?? "DeepSeek\351\262\270\351\261\274.svg"`），界面照着这个串去 diff / 暂存
 * 都对不上号；-z 用 NUL 分隔、路径原样给。
 * rename / copy 记录后面还跟一条「原路径」记录（R  c.txt\0a.txt\0），要连同跳过。
 */
export function parsePorcelainZ(text: string): { code: string; file: string }[] {
  const records = text.split('\0')
  const entries: { code: string; file: string }[] = []
  for (let at = 0; at < records.length; at += 1) {
    const record = records[at] ?? ''
    if (record === '') continue
    const code = record.slice(0, 2)
    entries.push({ code, file: record.slice(3) })
    if (code[0] === 'R' || code[0] === 'C') at += 1
  }
  return entries
}

/** 工作目录在仓库里的前缀（`git rev-parse --show-prefix` 的 `sub/` 形式；仓库根处为空串）。 */
export async function repoPrefix(cwd: string): Promise<string> {
  const out = await git(cwd, ['rev-parse', '--show-prefix']).catch(() => '')
  return out.trim().replace(/\\/g, '/')
}

/**
 * 把 git 报的**仓库根相对**路径 rebase 到**工作目录相对**；落在工作目录之外给 null。
 *
 * 命令仍然按仓库根相对的路径给（git 自己按 cwd 解释 pathspec 也没问题），展示一律用
 * 这份剥过前缀的路径。
 */
export function toWorkspacePath(repoPath: string, prefix: string): string | null {
  if (prefix === '') return repoPath
  const dir = prefix.replace(/\/+$/, '')
  if (repoPath === dir || repoPath === dir + '/') return '.'
  return repoPath.startsWith(prefix) ? repoPath.slice(prefix.length) : null
}
