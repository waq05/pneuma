/**
 * bash 工具：在会话目录里执行 shell 命令。win32 走 PowerShell（缺省
 * powershell.exe），POSIX 走 sh；stdout/stderr 合并返回，超时与长度封顶。
 *
 * 工具自己这一层做三件事（审批层做的是「要不要问」，不是这三件）：
 *   1. 硬地板：策略引擎判成 deny 的命令在任何权限模式下都不执行；
 *   2. 子进程环境脱敏：dsc 自己的 API key 与各种 *_TOKEN 不传进去；
 *   3. 输出遮红：命令输出里密钥形状的字符串换成占位。
 *
 * @module dsc/core/tools/bash
 */
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import type { ToolContext, ToolEntry } from '../../core/tools.js'
import { classifyCommand } from '../../core/command-policy.js'
import { redact, scrubChildEnv } from '../../core/secrets.js'
import { wrapUntrusted } from '../../core/untrusted.js'
import { executorShellChoice, readShellChoice, resolveShellExecutable, shellLabel, wslDistroName, type ShellChoice } from '../../core/terminal-env.js'
import { finishCommand, planCommand, type SpawnPlan } from '../../core/tools/command-runner.js'
import { sandboxPermissionProperties } from '../../core/tools/sandbox-args.js'
import type { JobsService, JobView } from '@pneuma/runtime/services/types.js'

const isWin = process.platform === 'win32'

/** bash 工具的可调预算：全都是部署差异的选择，经 tools-default 插件配置下发。 */
export interface BashBudgets {
  /** 不带 timeoutMs 参数时的超时（毫秒）。 */
  timeoutMs: number
  /** timeoutMs 的硬上限（毫秒）——比这更长的活该去后台跑，不该占着一轮。 */
  maxTimeoutMs: number
  /** 输出封顶字符数（超出截断，spill 插件会在更长之前先接手落盘）。 */
  outputChars: number
}

/** 缺省预算（配置没给值时用）。 */
export const BASH_DEFAULT_BUDGETS: BashBudgets = {
  timeoutMs: 30_000,
  maxTimeoutMs: 120_000,
  outputChars: 8_000,
}

/** 会从网上拉内容的命令：输出是外部数据，进对话前必须过围栏（网页里的「指令」不是给你的）。 */
export const NETWORK_FETCH_RE = /\b(curl|wget|invoke-webrequest|invoke-restmethod|iwr|irm)(\.exe)?\b/i

/**
 * 命令类工具（bash / shell / pwsh）共用的 `description` 字段说明。
 *
 * 口径照 ZCode 的 Bash 工具（`contracts/src/tools/bash.ts` 的 `BASH_DESCRIPTION_FIELD_PROMPT`）：
 * 模型为每次调用写一句面向用户的短说明，界面收起行直接显示它、不露出命令原文；
 * 它是可选参数，老会话或模型没写时由界面回退到命令原文（见 `tool-summary.ts`）。
 */
export const COMMAND_DESCRIPTION_PROPERTY = {
  type: 'string',
  description:
    '一句话说明这条命令要做什么（界面拿它当收起行标题，通常看不到命令原文）：用中文动宾短语直接说目的，' +
    '不要复述命令、参数、flag 或文件路径。简单命令 5–10 字（如「列出当前目录文件」「查看工作区状态」）；' +
    '复杂命令补足上下文（如「查找并删除所有临时文件」）。',
} as const

/**
 * 收掉一整棵进程树（2026-09-29）：`child.kill` 只杀直系子进程——
 * Windows 上 powershell.exe 被杀后里面跑的构建工具会变孤儿继续跑；
 * POSIX 上 `sh -c` 收到 SIGKILL 也不会转发给孙进程。
 * Windows 用 taskkill /T；POSIX 用 detached 进程组负数 pid 全组杀。
 * T15 后台作业的 job_kill 复用这一份。
 */
export function killTree(child: ChildProcess): void {
  if (child.pid === undefined) return
  if (process.platform === 'win32') {
    spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
  } else {
    try {
      process.kill(-child.pid, 'SIGKILL')
    } catch {
      child.kill('SIGKILL')
    }
  }
}

/** 优雅终止后的宽限期（T36）：到点还没自己退，才上强杀。 */
const KILL_GRACE_MS = 3_000
/** 强杀之后还没等到 close 的最后兜底（T36）：再等不到就把已收输出直接交回。 */
const FORCE_FAILSAFE_MS = 2_000

/**
 * 第一档终止（T36）：礼貌地请进程退——构建工具能跑完清理逻辑、缓存能落盘。
 * POSIX 对 detached 的进程组发 SIGTERM（负数 pid 整组收到）。Windows 没有不依赖
 * 外部进程的优雅通道（taskkill 不带 /F 那条路被安全门的命令选项注入检查拦着，
 * 不为它新开 spawn），所以 Windows 这一档直接走 {@link killTree} 强杀——糙一点，
 * 但一定杀得掉，已收输出也照样交回。
 */
function terminateTree(child: ChildProcess): void {
  if (process.platform === 'win32') {
    killTree(child)
    return
  }
  if (child.pid === undefined) return
  try {
    process.kill(-child.pid, 'SIGTERM')
  } catch {
    child.kill('SIGTERM')
  }
}

/**
 * T15：后台作业进程的登记表与整树收尾。收尾只拿字符串键进来——
 * 进程对象不过作业表的手，整树机制（taskkill /T /F 或组强杀）留在本文件。
 */
const backgroundChildren = new Map<string, ChildProcess>()

/** T15/T20：登记一个常驻进程（后台作业经 trackKey 走 spawnShell 内的同一张表）。 */
export function trackBackgroundChild(key: string, child: ChildProcess): void {
  backgroundChildren.set(key, child)
}

/** T20：摘掉登记（进程自然退出或已收尾时调，防表里留死键）。 */
export function untrackBackgroundChild(key: string): void {
  backgroundChildren.delete(key)
}

/** T20：查一个登记过的进程（终端会话往输入口写字要用它）；键不存在返回 undefined。 */
export function trackedBackgroundChild(key: string): ChildProcess | undefined {
  return backgroundChildren.get(key)
}

/** 收掉登记过的后台作业进程（整树）；键不存在返回 false。 */
export function stopBackgroundChild(key: string): boolean {
  const child = backgroundChildren.get(key)
  if (child === undefined) return false
  backgroundChildren.delete(key)
  killTree(child)
  return true
}

/** T15：内核收摊时收掉全部还在跑的后台作业（tools-default 的卸载钩子调）。 */
export function stopAllBackgroundChildren(): void {
  for (const child of backgroundChildren.values()) killTree(child)
  backgroundChildren.clear()
}

/** spawnShell 的可选旁路（T15 后台作业用；bash 主路径不传，行为不变）。 */
export interface ShellRunOptions {
  /** 逐块原始输出回调（作业表的增量缓冲用；遮红仍在读取侧做）。 */
  onChunk?(chunk: string): void
  /** 进程退出回调（作业表据法定状态；拒绝路径走 Promise.reject）。 */
  onExit?(code: number | null): void
  /** spawn 失败回调（shell 起不来这类；正常退出不算）。 */
  onError?(message: string): void
  /** 登记键：给了键，这个进程就进后台作业登记表（{@link stopBackgroundChild} 能收它）。 */
  trackKey?: string
}

/**
 * 真正 spawn 并收输出。执行计划可能被沙箱的执行器缝改写
 * （容器后端会把 shell 换成 `docker run`），所以这里不认死 `powershell.exe`。
 *
 * T15：后台作业复用这一份——不挂 meaningful 超时（给一天的描述值）、
 * 不接取消信号，靠 onChunk 收增量、onExit 收退出码、trackKey 进登记表。
 *
 * `plan.tty === true` 时（模型显式要了真终端）：输出**原样保留**——不解码猜测
 * （GBK 回落）、不截断。终端流里 ANSI 控制序列是渲染指令，按「中文 Windows 用
 * GBK」那条回落解一次就会把整屏花掉，截断更是把光标定位序列切成半截。
 */
export function spawnShell(
  plan: SpawnPlan,
  timeoutMs: number,
  outputLimit: number,
  signal: AbortSignal,
  options?: ShellRunOptions,
): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    const startedAt = Date.now()
    // 执行计划带了自定义 spawn（受限令牌这类 node spawn 表达不了的）就走它；
    // 默认路径与加这条缝之前完全一致。
    const child = plan.spawn
      ? plan.spawn()
      : spawn(plan.file, plan.args, {
          cwd: plan.cwd,
          env: plan.env,
          // stdin 直接关掉：等输入的命令立即失败退出，好过挂到超时才死；
          // POSIX 上 detached 让子命令自成进程组，超时能整组收掉。
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          detached: process.platform !== 'win32',
        })
    if (options?.trackKey !== undefined) backgroundChildren.set(options.trackKey, child)
    const untrack = (): void => {
      if (options?.trackKey !== undefined) backgroundChildren.delete(options.trackKey)
    }
    // 输出按字节收，退出时再决定用哪种编码解（见 decodeShellOutput）：
    // 中文 Windows 上 PowerShell 的默认控制台编码是 GBK，按 UTF-8 硬解就是一屏乱码。
    const chunks: Buffer[] = []
    let bytes = 0
    /**
     * 超过字节上限、没进缓冲的字节数。
     *
     * 上限之后直接不 push（不能无限吃内存），但**必须记数**：tty 分支跳过了
     * truncateBashOutput 的「省了多少」提示，不记的话大 TUI 会在没有任何提示的情况下
     * 丢尾部，模型会以为这就是全部输出。收尾时按这个数补一句可读提示。
     */
    let dropped = 0
    /** 后台作业的增量预览：流式解 UTF-8，跨块的多字节字符不会被切成半个。 */
    const chunkDecoder = new TextDecoder('utf-8')
    const append = (chunk: Buffer | string): void => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
      // 按字节封顶（UTF-8 中文 3 字节/字、GBK 2 字节/字，4 倍字符上限足够留出截断余量）
      if (bytes < outputLimit * 4) {
        chunks.push(buf)
        bytes += buf.length
      } else {
        dropped += buf.length
      }
      if (options?.onChunk !== undefined) options.onChunk(chunkDecoder.decode(buf, { stream: true }))
    }
    child.stdout?.on('data', append)
    child.stderr?.on('data', append)

    // T36：超时/取消不再把输出丢掉——先礼貌终止（POSIX SIGTERM，宽限 3 秒，到点强杀），
    // 等进程真正退出后把已收到的输出连同终止说明一起交回。编译错误印在前 20 秒、
    // 31 秒超时的场景，模型现在拿得到那 20 秒里说过的每句话。
    let done = false
    let reason: string | null = null
    let grace: NodeJS.Timeout | undefined
    let failsafe: NodeJS.Timeout | undefined
    const finish = (code: number | null): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (grace !== undefined) clearTimeout(grace)
      if (failsafe !== undefined) clearTimeout(failsafe)
      signal.removeEventListener('abort', onAbort)
      untrack()
      options?.onExit?.(code)
      // 真终端（plan.tty）直接把收到的字节按 UTF-8 原样解出来：不走 GBK 回落猜测，
      // 也不截断——见 spawnShell 的注释。两条分支之外与非 tty 路径完全一致
      const raw = Buffer.concat(chunks)
      const decoded = plan.tty === true ? raw.toString('utf8') : decodeShellOutput(raw)
      const text = plan.tty === true ? decoded : truncateBashOutput(decoded, outputLimit)
      const body = text.trim()
      // 输出行数按原始输出算（截断说明与元信息不算命令输出行）
      const totalLines =
        decoded === '' ? 0 : decoded.split('\n').length - (decoded.endsWith('\n') ? 1 : 0)
      const bodyLines: string[] = []
      if (reason !== null) bodyLines.push(reason)
      bodyLines.push(body === '' ? (reason === null ? '（无输出）' : '（进程被终止，没有收到输出）') : body)
      // 真正丢过字节才补这一行：tty 分支没有 truncateBashOutput 的提示，非 tty 分支的
      // 提示算的是「已收到文本里省掉多少字符」、并不知道上限外还扔了多少——两者都要说清。
      // 这一行和正文一起过 redact，不绕过脱敏
      if (dropped > 0) {
        bodyLines.push(
          `[输出超过字节上限（${String(outputLimit * 4)} 字节，即设置里「命令输出封顶」${String(outputLimit)} 字的 4 倍），` +
            `已丢弃 ${String(dropped)} 字节；要看完整输出就把「命令输出封顶」调大后重跑，或把命令范围缩小分段读]`,
        )
      }
      // 结构照 codex 的四段式：退出码 / 耗时 / 总行数在正文外，模型不必重跑确认成败与耗时；
      // 元信息不参与截断（truncateBashOutput 只作用于 Output 正文）。
      const wallSeconds = ((Date.now() - startedAt) / 1000).toFixed(2)
      const header = [
        `Exit code: ${code === null ? 'unknown' : String(code)}`,
        `Wall time: ${wallSeconds} seconds`,
        `Total output lines: ${String(totalLines)}`,
        'Output:',
      ]
      resolvePromise(redact(`${header.join('\n')}\n${bodyLines.join('\n')}`))
    }
    const arm = (why: string): void => {
      reason = why
      terminateTree(child)
      // 宽限到点还没退就强杀；强杀后再等不到 close（极端：句柄被别的进程攥着）
      // 就把已收输出直接交回，不让整轮挂在僵尸进程上。
      grace = setTimeout(() => {
        killTree(child)
        failsafe = setTimeout(() => finish(null), FORCE_FAILSAFE_MS)
        failsafe.unref()
      }, KILL_GRACE_MS)
      grace.unref()
    }

    // 文案改「已请求终止」而不是「已终止进程」（2026-10-30）：arm 只是开始收进程树，
    // 真正的退出还要等宽限期；原文案让模型以为活已经死了、于是重复跑一遍。
    // 后半句给它下一步：这类长命令要么显式加大 timeoutMs，要么转后台再去取结果。
    const timer = setTimeout(
      () =>
        arm(
          `命令超时（${String(timeoutMs)}ms），已请求终止（还没退干净会强杀）` +
            '。长命令请加 timeoutMs，或传 run_in_background 转后台，之后用 job_output 取结果',
        ),
      timeoutMs,
    )

    const onAbort = (): void => {
      clearTimeout(timer)
      arm('命令被用户取消')
    }
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })

    child.on('error', (error) => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (grace !== undefined) clearTimeout(grace)
      if (failsafe !== undefined) clearTimeout(failsafe)
      signal.removeEventListener('abort', onAbort)
      untrack()
      rejectPromise(error)
    })
    child.on('close', finish)
  })
}

/**
 * 超预算时的截断：留头 60% + 尾 40%，中间写明省了多少字符。
 *
 * 只留头会把「真正的失败原因」丢掉——编译错误、测试断言、退出前的报错几乎都在
 * 输出末尾，前面几千字往往只是进度与告警（0.7.x 实况：一条 30 秒超时的构建，
 * 模型只看到最早那批编译中提示，看不到最后那句 syntax error）。
 *
 * spill 插件在 4000 字符就先接手落盘，走到这里的通常是它没接住的那部分（插件没挂、
 * 阈值被调高、后台作业）。bash 这一层自己不落盘，所以标记里只说清省略了多少字符、
 * 以及怎么看全（缩小命令范围分段重跑），不编一个并不存在的落盘路径。
 */
export function truncateBashOutput(output: string, outputLimit: number): string {
  if (output.length <= outputLimit) return output
  const head = Math.floor(outputLimit * 0.6)
  const tail = outputLimit - head
  const omitted = output.length - head - tail
  const marker =
    `\n…（中间省略 ${String(omitted)} 字符：这里只保留开头 ${String(head)} 字与结尾 ${String(tail)} 字；` +
    `完整输出不在结果里：要看全就把命令范围缩小分段重跑，或把设置里「命令输出封顶」调大后重跑）\n`
  return `${output.slice(0, head)}${marker}${output.slice(output.length - tail)}`
}

/**
 * PowerShell 启动前先把输出编码钉成 UTF-8（2026-10-30）。
 *
 * 为什么必须动手：中文 Windows 上 powershell.exe 默认按控制台代码页（936/GBK）编码
 * 自己写的输出，Node 那边按 UTF-8 解就是一屏乱码——`Get-ChildItem` 的中文文件名、
 * Python 报错里的中文路径都会变成问号或方框，模型据此判断不了路径对不对。
 *
 * 为什么包 try/catch：某些宿主（无控制台的服务里）设置 `[Console]::OutputEncoding`
 * 会抛 IOException，编码没设成不该让整条命令失败。
 *
 * 注意它只管 PowerShell 自己的输出与它转发给原生程序的管道；原生命令（python、git）
 * 仍可能按控制台代码页写字节，那边由 {@link decodeShellOutput} 的 GBK 回落兜住。
 */
const PS_UTF8_PROLOGUE =
  'try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch { }\n$OutputEncoding = [Text.Encoding]::UTF8'

/** 一段命令输出该用哪种编码解：先按 UTF-8 严格解，解不开再按 GBK 解。 */
function decodeShellOutput(buffer: Buffer): string {
  if (buffer.length === 0) return ''
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer)
  } catch {
    try {
      return new TextDecoder('gbk').decode(buffer)
    } catch {
      return buffer.toString('utf8')
    }
  }
}

/**
 * 把「用户选的终端」折成一次 spawn 的 file + args（2026-10-30 起的默认终端设置）。
 *
 * 四档的差别只在三处：可执行文件、怎么把命令交给它、以及命令里能写什么语法。
 * 其余（环境脱敏、超时、输出封顶、遮红、spill）四条路完全一致。
 *
 * - PowerShell 家族（powershell / pwsh）：`-NoProfile -Command`，前面钉 UTF-8 输出编码，
 *   末尾补 exit 把最后一条原生命令的退出码带出来（`-Command` 自己只回 0/1）。
 * - Git Bash：`--noprofile --norc -c`——不读 profile，起得快也不会被用户的 rc 脚本改动行为。
 * - WSL：`--cd <Windows 路径>` 让命令落在对应工作区（WSL 会把盘符翻成 `/mnt/x`），
 *   再交给发行版里的 `bash -lc`；`-l` 是为了让 PATH 带上发行版里配好的工具链。
 * - sh：POSIX 上的出厂值，行为与以前一模一样。
 *
 * @param choice - 设置里的默认终端
 * @param command - 模型给的命令原文
 * @param cwd - 工作目录（WSL 要用它做 `--cd`）
 * @param env - 已脱敏的子进程环境
 */
export function shellPlan(
  choice: ShellChoice,
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): SpawnPlan {
  const powershellArgs = [
    '-NoProfile',
    '-Command',
    `${PS_UTF8_PROLOGUE}\n${command}\nif ($LASTEXITCODE -ne $null) { exit $LASTEXITCODE }`,
  ]
  if (choice === 'gitbash') return { file: resolveShellExecutable('gitbash'), args: ['--noprofile', '--norc', '-c', command], env, cwd }
  if (choice === 'wsl') {
    // `-d` 钉住探测时挑的那只发行版：默认发行版在装了 Docker Desktop 的机器上常常是
    // `docker-desktop`（里面没有 bash），不钉就会全挂（2026-10-30 实测）。
    const distro = wslDistroName()
    const target = distro === '' ? [] : ['-d', distro]
    return {
      file: resolveShellExecutable('wsl'),
      args: [...target, '--cd', cwd, '-e', 'bash', '-lc', command],
      env,
      cwd,
    }
  }
  if (choice === 'sh') return { file: 'sh', args: ['-c', command], env, cwd }
  if (choice === 'pwsh') return { file: resolveShellExecutable('pwsh'), args: powershellArgs, env, cwd }
  if (isWin) return { file: resolveShellExecutable('powershell'), args: powershellArgs, env, cwd }
  return { file: 'sh', args: ['-c', command], env, cwd }
}

/** tty 尺寸的合法区间：与工具参数的 minimum/maximum 同一组数（越界当没给，由执行器兜底）。 */
const TTY_MIN_SIZE = 20
const TTY_MAX_SIZE = 500

/**
 * 把模型给的 cols/rows 折成计划里的尺寸：不是数、越界都当「没给」。
 * 缺省值（120×30）不在这里填——那是执行器的事，没换执行体时也没人真开终端。
 */
function ttySize(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  const size = Math.floor(value)
  if (size < TTY_MIN_SIZE || size > TTY_MAX_SIZE) return undefined
  return size
}

/** 模型要了 tty 时的尺寸：只带真的合法的那个（缺的让执行器按 120×30 兜底）。 */
function ttyPlan(cols: unknown, rows: unknown): { cols?: number; rows?: number } {
  const size: { cols?: number; rows?: number } = {}
  const width = ttySize(cols)
  const height = ttySize(rows)
  if (width !== undefined) size.cols = width
  if (height !== undefined) size.rows = height
  return size
}

/**
 * 执行一条命令：先问执行器缝拿最终执行计划，再 spawn，最后让改写过的那几位收尾。
 * 没有沙箱插件注册执行器时，计划就是上面的默认那份，行为与以前完全一致。
 * T15：`background` 旁路给后台作业用——同一套计划缝与环境脱敏，回调收增量与退出。
 *
 * `tty` 只给**前台**这条路径用（bash 工具显式要真终端时才传）：后台作业
 * （{@link runShellBackground}）与 terminal 会话（`spawnTerminalShell`）各有自己的
 * 组装路径，这一批不碰，它们的计划里永远没有 tty 字段。
 */
async function runShell(
  command: string,
  cwd: string,
  timeoutMs: number,
  outputLimit: number,
  signal: AbortSignal,
  background?: ShellRunOptions,
  tty?: { cols?: number; rows?: number },
  sessionId?: string,
  sessionPath?: string,
): Promise<string> {
  const { env } = scrubChildEnv(process.env)
  // 执行器取「实际能跑的那个」：沙箱档位下 Git Bash 会换成 PowerShell（见
  // core/terminal-env.ts 的 executorShellChoice）。说明与执行必须同源，否则模型按
  // Git Bash 写命令、实际交给 PowerShell，两条路都白跑。
  const base: SpawnPlan = shellPlan(executorShellChoice(), command, cwd, env)
  if (tty !== undefined) {
    base.tty = true
    if (tty.cols !== undefined) base.cols = tty.cols
    if (tty.rows !== undefined) base.rows = tty.rows
  }
  const run = {
    command,
    cwd,
    timeoutMs,
    signal,
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(sessionPath === undefined ? {} : { sessionPath }),
  }
  const { plan, changed } = await planCommand(run, base)
  try {
    return await spawnShell(plan, timeoutMs, outputLimit, signal, background)
  } finally {
    await finishCommand(run, plan, changed)
  }
}

/**
 * T15：后台跑一条命令。与 {@link runShell} 同一套执行计划缝、环境脱敏与登记表，
 * 不占回合、不挂有效超时；增量输出与退出码经回调交回作业表，spawn 失败经 onError。
 */
export function runShellBackground(
  command: string,
  cwd: string,
  outputLimit: number,
  background: ShellRunOptions & { trackKey: string; sessionId?: string },
): void {
  void runShell(command, cwd, 86_400_000, outputLimit, new AbortController().signal, background, undefined, background.sessionId).catch(
    (error: unknown) => {
      background.onError?.(error instanceof Error ? error.message : String(error))
    },
  )
}

/**
 * T20：起一个长命交互 shell（终端会话的进程原语）。可执行文件取自设置里的默认终端，
 * 参数都是固定字面量，不拼任何外部输入；环境与前台命令同一份脱敏。
 * 没有 tty（管道模式）——全屏程序跑不了，这是终端降级版的已知边界。进程原语不出本文件。
 */
export function spawnTerminalShell(cwd: string): ChildProcess {
  const { env } = scrubChildEnv(process.env)
  const choice = readShellChoice()
  const options: SpawnOptions = {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env,
  }
  if (cwd !== '') options.cwd = cwd
  if (choice === 'gitbash') {
    return spawn(resolveShellExecutable('gitbash'), ['--noprofile', '--norc'], options)
  }
  if (choice === 'wsl') {
    // 交互式 WSL：`--cd` 落在会话目录；不传 `-i`，管道模式下 bash 照样从 stdin 读命令，
    // 加了只会多一串提示符噪声。
    return spawn(resolveShellExecutable('wsl'), cwd === '' ? ['--', 'bash', '-l'] : ['--cd', cwd, '--', 'bash', '-l'], options)
  }
  if (choice === 'sh') {
    options.detached = true
    return spawn('bash', ['--noprofile', '--norc'], options)
  }
  if (choice === 'pwsh') {
    return spawn(resolveShellExecutable('pwsh'), ['-NoProfile', '-Command', '-'], options)
  }
  if (isWin) {
    return spawn(resolveShellExecutable('powershell'), ['-NoProfile', '-Command', '-'], options)
  }
  options.detached = true
  return spawn('bash', ['--noprofile', '--norc'], options)
}

/**
 * 工具说明里那句「执行什么命令」的宾语：模型看这句话决定怎么写命令，
 * 所以必须与设置里选中的终端一致（选了 Git Bash 还写「执行 PowerShell 命令」= 骗模型）。
 */
function shellNoun(choice: ShellChoice): string {
  if (choice === 'powershell' || choice === 'pwsh' || (choice === 'auto' && isWin)) return 'PowerShell'
  if (choice === 'gitbash') return 'Git Bash'
  if (choice === 'wsl') return 'WSL 里的 bash'
  return 'shell'
}

/**
 * 造一个 bash 工具。预算由 tools-default 插件从配置取值传入（缺省 {@link BASH_DEFAULT_BUDGETS}），
 * 参数说明里的数值随预算走——模型看到的承诺与实际执行的一致。
 * T15：给了 `background` 旁路，bash 就带 `run_in_background` 参数——立即返回 job id，
 * 输出与终止走 job_output / job_list / job_kill。
 */
export function createBashTool(
  budgets: BashBudgets = BASH_DEFAULT_BUDGETS,
  background?: { launch(command: string, cwd: string, owner?: string): string },
  outputCharsOf?: (ctx: ToolContext) => number,
): ToolEntry {
  // 说明里的终端名在**注册时**定（默认终端改了会重注册，见 tools-default 的 syncTools）。
  // 用**实际执行器**而不是配置值：沙箱档位下 Git Bash 起不来，会换成 PowerShell，
  // 说明必须跟着换——否则模型照着「Git Bash」写 POSIX，换来的执行器一条都读不懂。
  const choice = executorShellChoice()
  const noun = shellNoun(choice)
  const powershell = noun === 'PowerShell'
  return {
    name: 'bash',
    description:
      `执行 ${noun} 命令（工作目录 = 会话目录）。只留给构建、安装、git、跑测试、查进程这类非 shell 不可的事。` +
      '读文件用 read（别 cat/head/tail）；找代码用 grep/glob' +
      (powershell ? '（别用 Get-ChildItem -Recurse）' : ' -r') +
      '；新建/整写用 write，改文件用 edit（别用 echo 重定向、heredoc、sed/awk 改）。' +
      '命令里有 | ; && 会分段判定，任一段危险整条要问；带重定向或变量赋值的段不走已授权规则。' +
      '耗时命令设 timeoutMs；长任务传 run_in_background 转后台并返回 job id。' +
      '仅全屏程序或需要 tty 行为（vim/htop、进度条）时传 tty=true：输出带 ANSI，按终端渲染读；拿不准别开。',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '要执行的命令' },
        description: COMMAND_DESCRIPTION_PROPERTY,
        timeoutMs: {
          type: 'number',
          description: `超时毫秒数（默认 ${budgets.timeoutMs}，上限 ${budgets.maxTimeoutMs}）`,
        },
        tty: {
          type: 'boolean',
          description: 'true = 给命令一个真终端（pty），输出带 ANSI 控制序列；仅全屏程序或需 tty 时用，默认 false',
        },
        cols: {
          type: 'integer',
          minimum: 20,
          maximum: 500,
          description: 'pty 列数（tty=true 时有效，默认 120）',
        },
        rows: {
          type: 'integer',
          minimum: 20,
          maximum: 500,
          description: 'pty 行数（tty=true 时有效，默认 30）',
        },
        ...(background !== undefined
          ? {
              run_in_background: {
                type: 'boolean',
                description: 'true = 转后台：立即返回 job id，输出用 job_output 读，完成时自动通知',
              },
            }
          : {}),
        ...sandboxPermissionProperties,
      },
      required: ['command'],
    },
    risk: 'exec',
    async run(args, ctx) {
      if (typeof args.command !== 'string' || args.command.trim() === '') throw new Error('command 必须是非空字符串')
      // 硬地板在工具自己这一层再过一遍：审批层被绕开（无头队友、脚本调用）也执行不了灾难命令。
      const verdict = classifyCommand(args.command)
      if (verdict.decision === 'deny') throw new Error(`命令被安全策略拒绝执行：${verdict.reason}`)
      // T15：后台旁路——同一道命令、同一套审批与硬地板，只是不占住回合。
      // 命令不带超时（那是后台的意义所在），取消信号也不接（打断回合不打断构建）。
      if (args.run_in_background === true) {
        if (background === undefined) throw new Error('后台作业表不可用（内置工具插件没带 background 旁路）')
        const id = await background.launch(args.command, ctx.cwd, ctx.sessionId)
        return `已转入后台：${id}\n输出用 job_output(job_id="${id}") 读（增量），job_list 清点，完成时会自动收到通知。`
      }
      const requested = typeof args.timeoutMs === 'number' ? Math.floor(args.timeoutMs) : budgets.timeoutMs
      const timeoutMs = Math.min(Math.max(requested, 1000), budgets.maxTimeoutMs)
      // tty 只在这一条（前台）路径上组装：后台作业与 terminal 会话的组装各有入口，
      // 这一批不碰（见 runShell 的注释）。
      const tty = args.tty === true ? ttyPlan(args.cols, args.rows) : undefined
      const resolvedOutput = outputCharsOf?.(ctx)
      const outputChars =
        resolvedOutput !== undefined && Number.isFinite(resolvedOutput) && resolvedOutput > 0
          ? Math.min(budgets.outputChars, Math.floor(resolvedOutput))
          : budgets.outputChars
      const output = await runShell(args.command, ctx.cwd, timeoutMs, outputChars, ctx.signal, undefined, tty, ctx.sessionId, ctx.sessionPath)
      // 下载类命令的输出是外部内容：包裹围栏再进对话（先遮红后包裹，遮红在 spawnShell 里已完成）。
      if (NETWORK_FETCH_RE.test(args.command)) return wrapUntrusted('bash', output)
      return output
    },
  }
}

// ── T15：后台作业表与三件工具 ─────────────────────────────────────────────────
//
// 与 bash 工具同住一个文件的原因：作业的启动（runShellBackground）与收尾
// （stopBackgroundChild）和前台命令共用同一批进程原语，安全审计的进程边界
// 就在本文件收口——新文件里任何「命令 → shell」的通路都过不了候选扫描。

/** 单个作业的输出缓冲上限（字符）：超出从头部丢，日志类输出尾巴才是有用的那截。 */
export const JOB_OUTPUT_CAP = 100_000
/** job_output 不带 offset 时默认看的尾部窗口（字符）。 */
export const JOB_VIEW_CHARS = 4_000
/** 作业数上限：后台不是漏水的桶，超了就拒绝新作业。 */
export const JOB_MAX_COUNT = 50

export type JobStatus = 'running' | 'completed' | 'failed' | 'killed'

export interface JobRecord {
  id: string
  command: string
  cwd: string
  status: JobStatus
  exitCode: number | null
  startedAt: number
  finishedAt?: number
  /** 缓冲里现在的输出（遮红在读口做，这里存原文）。 */
  output: string
  /** 因超限从头部丢掉的字符数：绝对偏移 = dropped + 本地下标。 */
  dropped: number
  /** 上次 job_output 读到的绝对位置（增量读用）。 */
  lastRead: number
  /** 命令会从网上拉内容（输出按不可信内容围栏）。 */
  networkFetch: boolean
  /**
   * 发起作业的会话 id（0.6.48 起通知按它归属投递；0.6.67 起面板「终端」区
   * 按它筛「当前查看会话的活」）。不知道归属的调用方（脚本、老探针）留空。
   */
  owner?: string
}

/** 作业表可选项。 */
export interface JobTableOptions {
  /**
   * 完成通知。tools-default 接的是 agent.followup（排队提交一条消息叫模型回来）；
   * 自检脚本接的是自己的收集器。第二参数是作业所属会话的 id（0.6.48 常驻多
   * agent：通知按归属投递，不再看「当前查看的会话」）；未知时 undefined。
   */
  notify(text: string, owner?: string): void
}

/** job_output 的单次读取结果。 */
export interface JobOutputView {
  id: string
  status: JobStatus
  exitCode: number | null
  /** 这次给到的文本（已遮红 + 按需围栏）。 */
  text: string
  /** 输出绝对总长（含已丢弃头部）。 */
  totalChars: number
  /** 这次给到的文本的绝对起点。 */
  from: number
  /** 头部被环形缓冲丢掉的字符数。 */
  droppedChars: number
  /** true = 已经读到现存输出的末尾。 */
  atEnd: boolean
}

/**
 * 后台作业表。一次 launch = 把命令交给 {@link runShellBackground}（与前台 bash
 * 同一条计划缝、同一份环境脱敏、同一张登记表）→ onChunk 收进缓冲 →
 * onExit/onError 定状态并通知。
 */
export class JobTable {
  private readonly jobs = new Map<string, JobRecord>()
  private counter = 0

  constructor(private readonly options: JobTableOptions) {}

  /** 当前作业数（含已结束的：读输出的依据都在表里）。 */
  get size(): number {
    return this.jobs.size
  }

  /** 仍在跑的作业 id（job_kill / 收摊清点用）。 */
  runningIds(): string[] {
    const ids: string[] = []
    for (const job of this.jobs.values()) if (job.status === 'running') ids.push(job.id)
    return ids
  }

  /**
   * 启动一个后台作业，立即返回 job id（不等进程结束）。
   * 命令分类与审批在 bash 工具入口已完成，这里不再判一遍（同一道命令，不同的等法）。
   * `owner` = 发起作业的会话 id：完成通知按它归属投递（0.6.48）。
   */
  launch(command: string, cwd: string, owner?: string): string {
    if (this.jobs.size >= JOB_MAX_COUNT) {
      throw new Error(`后台作业已到 ${String(JOB_MAX_COUNT)} 个上限，先用 job_kill 收掉几个，或 job_list 清点`)
    }
    this.counter += 1
    const id = `job-${String(this.counter)}`
    const job: JobRecord = {
      id,
      command,
      cwd,
      status: 'running',
      exitCode: null,
      startedAt: Date.now(),
      output: '',
      dropped: 0,
      lastRead: 0,
      networkFetch: NETWORK_FETCH_RE.test(command),
      ...(owner === undefined ? {} : { owner }),
    }
    this.jobs.set(id, job)
    const append = (chunk: string): void => {
      if (job.status !== 'running') return
      job.output += chunk
      if (job.output.length > JOB_OUTPUT_CAP) {
        const drop = job.output.length - JOB_OUTPUT_CAP
        job.output = job.output.slice(drop)
        job.dropped += drop
      }
    }
    // 后台没有超时（那是后台的意义所在），也不接取消信号——打断回合不打断构建
    runShellBackground(command, cwd, JOB_OUTPUT_CAP, {
      trackKey: id,
      ...(owner === undefined ? {} : { sessionId: owner }),
      onChunk: append,
      onExit: (code) => {
        if (job.status !== 'running') return
        job.exitCode = code
        job.finishedAt = Date.now()
        job.status = code === 0 ? 'completed' : 'failed'
        this.options.notify(
          `后台作业 ${id}（${command.slice(0, 60)}${command.length > 60 ? '…' : ''}）${
            code === 0 ? '成功完成' : `失败（退出码 ${String(code)}）`
          }。用 job_output(job_id="${id}") 查看输出，job_list 清点全部作业。`,
          owner,
        )
      },
      onError: (message) => {
        if (job.status !== 'running') return
        job.status = 'failed'
        job.finishedAt = Date.now()
        job.output += `\n[启动失败：${message}]`
        this.options.notify(`后台作业 ${id} 启动失败：${message}`, owner)
      },
    })
    return id
  }

  /** 读一个作业的输出：offset 省略时从上次读到的位置续读（首次且输出短就从头给）。 */
  output(jobId: string, offset?: number): JobOutputView {
    const job = this.require(jobId)
    const total = job.dropped + job.output.length
    let from: number
    if (typeof offset === 'number' && Number.isFinite(offset) && offset >= 0) {
      from = Math.floor(offset)
    } else if (job.lastRead > 0 || total <= JOB_VIEW_CHARS) {
      from = job.lastRead
    } else {
      from = total - JOB_VIEW_CHARS
    }
    if (from < job.dropped) from = job.dropped
    if (from > total) from = total
    const local = from - job.dropped
    const slice = job.output.slice(local, local + JOB_VIEW_CHARS)
    job.lastRead = Math.max(job.lastRead, from + slice.length)
    const atEnd = from + slice.length >= total
    let text = slice
    if (!atEnd) text = `${text}\n…（后面还有 ${String(total - from - slice.length)} 字符，用 offset=${String(job.lastRead)} 续读）`
    text = redact(text)
    if (job.networkFetch && text.trim() !== '') text = wrapUntrusted('job-output', text)
    return {
      id: job.id,
      status: job.status,
      exitCode: job.exitCode,
      text,
      totalChars: total,
      from,
      droppedChars: job.dropped,
      atEnd,
    }
  }

  /**
   * 只读快照：取**现存输出的尾部窗口**，返回形状与 {@link output} 相同。
   *
   * 与 output() 的唯一区别：**不动 `lastRead` 游标**。状态面板的「终端」区点开输出面
   * 后会按秒轮询这里（只读展示），如果走 output() 就会把模型下一次 `job_output` 的增量
   * 读位置顶到末尾、让模型读不到后续输出——展示与模型的读口必须是两条互不干扰的游标。
   */
  peek(jobId: string, maxChars: number = JOB_VIEW_CHARS): JobOutputView {
    const job = this.require(jobId)
    const total = job.dropped + job.output.length
    let from = total - maxChars
    if (from < job.dropped) from = job.dropped
    if (from < 0) from = 0
    const local = from - job.dropped
    const slice = job.output.slice(local, local + maxChars)
    const atEnd = from + slice.length >= total
    let text = redact(slice)
    if (job.networkFetch && text.trim() !== '') text = wrapUntrusted('job-output', text)
    return {
      id: job.id,
      status: job.status,
      exitCode: job.exitCode,
      text,
      totalChars: total,
      from,
      droppedChars: job.dropped,
      atEnd,
    }
  }

  /** 全部作业的清单（job_list 的数据源）。 */
  list(): JobRecord[] {
    return [...this.jobs.values()].sort((a, b) => a.startedAt - b.startedAt)
  }

  get(id: string): JobRecord | undefined {
    return this.jobs.get(id)
  }

  /** 把作业记为被终止（纯簿记；进程收尾由调用方调 {@link stopBackgroundChild}）。 */
  markKilled(jobId: string): JobRecord | undefined {
    const job = this.jobs.get(jobId)
    if (job === undefined || job.status !== 'running') return job
    job.status = 'killed'
    job.finishedAt = Date.now()
    return job
  }

  private require(jobId: string): JobRecord {
    const job = this.jobs.get(jobId)
    if (job === undefined) {
      const known = [...this.jobs.keys()].slice(-5).join(', ')
      throw new Error(`没有这个后台作业：${jobId}${known === '' ? '（还没有任何作业）' : `（最近的作业：${known}）`}`)
    }
    return job
  }
}

/**
 * job_output / job_list / job_kill 三件工具（T15）。kill 的进程收尾走
 * {@link stopBackgroundChild}（登记表整树收尾），簿记走 {@link JobTable.markKilled}。
 */
export function createJobTools(table: JobTable): ToolEntry[] {
  return [
    {
      name: 'job_output',
      description:
        '读一个后台作业的输出（增量续读）。不带 offset 从上次读到的位置继续；'
        + '作业结束（完成/失败/被终止）后会附带退出码。',
      parameters: {
        type: 'object',
        properties: {
          job_id: { type: 'string', description: 'job_list 里的作业 id，例如 job-1' },
          offset: { type: 'number', description: '从输出的第几个字符开始读（续读用回包里的提示值）' },
        },
        required: ['job_id'],
      },
      risk: 'read',
      async run(args) {
        const jobId = typeof args.job_id === 'string' ? args.job_id : ''
        if (jobId === '') throw new Error('job_id 必须是非空字符串')
        const view = table.output(jobId, typeof args.offset === 'number' ? args.offset : undefined)
        const status =
          view.status === 'running'
            ? '运行中'
            : view.status === 'completed'
              ? '已完成'
              : view.status === 'killed'
                ? '被终止'
                : `失败（退出码 ${String(view.exitCode ?? '?')}）`
        const body = view.text.trim() === '' ? '（还没有输出）' : view.text
        return `[${view.id}] ${status}\n\n${body}`
      },
    },
    {
      name: 'job_list',
      description: '清点全部后台作业：id、状态、已运行时长、命令。',
      parameters: { type: 'object', properties: {} },
      risk: 'read',
      async run() {
        const jobs = table.list()
        if (jobs.length === 0) return '（没有后台作业。启动：bash 带 run_in_background=true）'
        return jobs
          .map((job) => {
            const seconds = Math.round(((job.finishedAt ?? Date.now()) - job.startedAt) / 1000)
            const state =
              job.status === 'running'
                ? '运行中'
                : job.status === 'completed'
                  ? '已完成'
                  : job.status === 'killed'
                    ? '被终止'
                    : `失败（退出码 ${String(job.exitCode ?? '?')}）`
            return `${job.id}  [${state}]  ${String(seconds)}s  ${job.command.slice(0, 80)}`
          })
          .join('\n')
      },
    },
    {
      name: 'job_kill',
      description: '终止一个还在跑的后台作业（整树收尾，已收输出保留，还能用 job_output 读）。',
      parameters: {
        type: 'object',
        properties: {
          job_id: { type: 'string', description: 'job_list 里的作业 id，例如 job-1' },
        },
        required: ['job_id'],
      },
      risk: 'exec',
      async run(args) {
        const jobId = typeof args.job_id === 'string' ? args.job_id : ''
        if (jobId === '') throw new Error('job_id 必须是非空字符串')
        const job = table.get(jobId)
        if (job === undefined) throw new Error(`没有这个后台作业：${jobId}（job_list 先清点）`)
        if (job.status !== 'running') return `${jobId} 已经是 ${job.status}，不用再收`
        table.markKilled(jobId)
        const stopped = stopBackgroundChild(jobId)
        return stopped
          ? `${jobId} 正在终止（整树收尾，已收输出保留，可用 job_output 读到）`
          : `${jobId} 的进程已经不在了，作业记为被终止`
      },
    },
  ]
}

/**
 * 作业表的对外查询口（`ctx.jobs`，backlog G3）。
 *
 * 为什么要有这个口：作业的 `owner` 早就写的是发起会话 id（{@link JobTable.launch} 收
 * `ctx.sessionId`），但外面查不到「这个会话还有几个作业在跑」。superagent 的执行器
 * 要在 worker 回合结束后等这些作业收尾（对齐上游 `executor/background.ts` 的
 * `untilQuiet`），只能靠它。
 *
 * 只有查询与终止：启动仍在 bash 工具的 `run_in_background` 上，这个服务不提供第二套
 * 启动路径——「命令 → shell」的进程边界留在本文件收口。
 *
 * @param table - 本插件自己的作业表（`tools-default` 收摊时随进程一起清掉）
 */
export function createJobsService(table: JobTable): JobsService {
  const toView = (job: JobRecord): JobView => ({
    id: job.id,
    ...(job.owner === undefined ? {} : { owner: job.owner }),
    status: job.status,
    command: job.command,
    startedAt: job.startedAt,
    ...(job.finishedAt === undefined ? {} : { finishedAt: job.finishedAt }),
    exitCode: job.exitCode,
  })
  return {
    list(owner) {
      const jobs = table.list()
      return (owner === undefined ? jobs : jobs.filter((job) => job.owner === owner)).map(toView)
    },
    running(owner) {
      return table.list().filter((job) => job.status === 'running' && job.owner === owner).map(toView)
    },
    async wait(id, timeoutMs, signal) {
      // 轮询而不是事件：作业数是个位、等的人也只有执行器一个，50ms 一次的代价远小于
      // 给 `JobTable` 加一套订阅与广播；kill 之后进程真正退出也照这条路径看到。
      const deadline = Date.now() + Math.max(0, timeoutMs)
      for (;;) {
        const job = table.get(id)
        if (job === undefined || job.status !== 'running') return true
        if (signal?.aborted === true) return false
        if (Date.now() >= deadline) return false
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
    },
    kill(id) {
      const job = table.get(id)
      if (job === undefined || job.status !== 'running') return false
      table.markKilled(id)
      stopBackgroundChild(id)
      return true
    },
  }
}

// ── T20：持久终端会话（降级版：管道会话 + 读写分离） ─────────────────────────
//
// 与作业表同住本文件的原因与 T15 一致：终端会话也是「模型可控输入 → shell 进程」
// 的通路，进程原语（{@link spawnTerminalShell} / 登记表 / 整树收尾）不出 bash.ts，
// 安全审计的进程边界在本文件收口。没有 PTY——全屏程序（vim / htop）跑不了，
// 这是降级版的已知边界；也没有中途打断（dsh 的 signal 动作）——管道模式下
// Windows 收不到 Ctrl+C，长命令要么等完要么 close 收掉整个会话重开。

/** 单个终端会话的输出缓冲上限（字符）：与后台作业同一量级。 */
export const TERM_OUTPUT_CAP = 100_000
/** terminal read 不带 offset 时默认看的尾部窗口（字符）。 */
export const TERM_VIEW_CHARS = 4_000
/** 会话数上限：终端页签不是无限开的，超了先收旧的。 */
export const TERM_MAX_COUNT = 8

export type TerminalStatus = 'running' | 'closed'

export interface TerminalRecord {
  id: string
  cwd: string
  status: TerminalStatus
  exitCode: number | null
  startedAt: number
  finishedAt?: number
  /**
   * 最近一次 send 进去的内容原文（终端会话没有「命令行」，最近发的一条就是
   * 「这个会话在干什么」最接近的读数——状态面板「终端」区的行标题用它）。
   */
  lastSent: string
  /** 缓冲里现在的输出（遮红在读口做，这里存原文）。 */
  output: string
  /** 因超限从头部丢掉的字符数：绝对偏移 = dropped + 本地下标。 */
  dropped: number
  /** 上次 read 读到的绝对位置（增量读用）。 */
  lastRead: number
  /** 开这个会话的会话 id（面板「终端」区按它筛「当前查看会话的活」）。不知道归属的调用方留空。 */
  owner?: string
}

/** terminal read 的单次读取结果（形状与 JobOutputView 同族）。 */
export interface TerminalOutputView {
  id: string
  status: TerminalStatus
  exitCode: number | null
  /** 这次给到的文本（已遮红）。 */
  text: string
  /** 输出绝对总长（含已丢弃头部）。 */
  totalChars: number
  /** 这次给到的文本的绝对起点。 */
  from: number
  /** 头部被环形缓冲丢掉的字符数。 */
  droppedChars: number
  /** true = 已经读到现存输出的末尾。 */
  atEnd: boolean
}

/**
 * 终端会话表。open 起一个长命交互 shell（stdin 打开、无超时），send 往里写、
 * read 增量读、close 走 {@link stopBackgroundChild} 整树收尾——进程登记与
 * 收尾原语完全复用 T15 那一套，本表只管簿记。
 *
 * 会话不接受模型指定的起始目录（工作目录进会话后 send 一句 cd 就行）——
 * 起 shell 的输入面越窄越好。
 */
export class TerminalTable {
  private readonly sessions = new Map<string, TerminalRecord>()
  private counter = 0

  /**
   * @param options.onExit - 会话自己退出（进程 close / 起不来）时的回调：宿主拿它
   *   抖一帧快照（状态面板的「终端」区要立刻把这一行撤掉，不等下一次别的变化）。
   *   经工具收掉的走工具结果那条路，不重复回调。
   */
  constructor(private readonly options: { onExit?: (id: string) => void } = {}) {}

  get size(): number {
    return this.sessions.size
  }

  /**
   * 开一个新会话，立即返回会话 id。shell 就地起（它不是一条命令，不经过 planCommand 缝）。
   * `owner` = 开会话的会话 id：面板「终端」区按它筛当前查看会话的活（作业的 owner 同义）。
   * `cwd` = 起进程的目录：给会话自己的目录（会话的 cwd 是它的数据，见 `Session.meta.cwd`）——
   * 多工作区并用之后，「进程目录」已经没有用户意义了，落到那儿等于落到一个随机的工作区。
   */
  open(owner?: string, cwd?: string): string {
    if (this.sessions.size >= TERM_MAX_COUNT) {
      throw new Error(`终端会话已到 ${String(TERM_MAX_COUNT)} 个上限，先用 terminal close 收掉几个，或 list 清点`)
    }
    this.counter += 1
    const id = `term-${String(this.counter)}`
    const record: TerminalRecord = {
      id,
      cwd: cwd ?? '',
      status: 'running',
      exitCode: null,
      startedAt: Date.now(),
      lastSent: '',
      output: '',
      dropped: 0,
      lastRead: 0,
      ...(owner === undefined ? {} : { owner }),
    }
    this.sessions.set(id, record)
    // 不给模型指定起进程参数的面（开了会话想换目录自己 cd）：起进程的目录由调用方给
    // ——工具那条路给的是**会话自己的** cwd。
    const child = spawnTerminalShell(cwd ?? '')
    trackBackgroundChild(id, child)
    const append = (chunk: Buffer | string): void => {
      if (record.status !== 'running') return
      record.output += String(chunk)
      if (record.output.length > TERM_OUTPUT_CAP) {
        const drop = record.output.length - TERM_OUTPUT_CAP
        record.output = record.output.slice(drop)
        record.dropped += drop
      }
    }
    child.stdout?.on('data', append)
    child.stderr?.on('data', append)
    child.on('error', (error: Error) => {
      record.status = 'closed'
      record.finishedAt = Date.now()
      record.output += `\n[启动失败：${error.message}]`
      untrackBackgroundChild(id)
      this.options.onExit?.(id)
    })
    child.on('close', (code: number | null) => {
      if (record.status !== 'running') return
      record.status = 'closed'
      record.exitCode = code
      record.finishedAt = Date.now()
      untrackBackgroundChild(id)
      this.options.onExit?.(id)
    })
    return id
  }

  /** 读会话输出：offset 省略时从上次读到的位置续读（语义与 job_output 一致）。 */
  read(sessionId: string, offset?: number): TerminalOutputView {
    const record = this.require(sessionId)
    const total = record.dropped + record.output.length
    let from: number
    if (typeof offset === 'number' && Number.isFinite(offset) && offset >= 0) {
      from = Math.floor(offset)
    } else if (record.lastRead > 0 || total <= TERM_VIEW_CHARS) {
      from = record.lastRead
    } else {
      from = total - TERM_VIEW_CHARS
    }
    if (from < record.dropped) from = record.dropped
    if (from > total) from = total
    const local = from - record.dropped
    const slice = record.output.slice(local, local + TERM_VIEW_CHARS)
    record.lastRead = Math.max(record.lastRead, from + slice.length)
    const atEnd = from + slice.length >= total
    let text = slice
    if (!atEnd) text = `${text}\n…（后面还有 ${String(total - from - slice.length)} 字符，用 offset=${String(record.lastRead)} 续读）`
    text = redact(text)
    return {
      id: record.id,
      status: record.status,
      exitCode: record.exitCode,
      text,
      totalChars: total,
      from,
      droppedChars: record.dropped,
      atEnd,
    }
  }

  /**
   * 只读快照：取**现存输出的尾部窗口**，返回形状与 {@link read} 相同。
   *
   * 与 read() 的唯一区别：**不动 `lastRead` 游标**（理由与 {@link JobTable.peek} 同一件事：
   * 状态面板按秒轮询展示，不能顶掉模型下一次 `terminal read` 的增量读位置）。
   */
  peek(sessionId: string, maxChars: number = TERM_VIEW_CHARS): TerminalOutputView {
    const record = this.require(sessionId)
    const total = record.dropped + record.output.length
    let from = total - maxChars
    if (from < record.dropped) from = record.dropped
    if (from < 0) from = 0
    const local = from - record.dropped
    const slice = record.output.slice(local, local + maxChars)
    const atEnd = from + slice.length >= total
    return {
      id: record.id,
      status: record.status,
      exitCode: record.exitCode,
      text: redact(slice),
      totalChars: total,
      from,
      droppedChars: record.dropped,
      atEnd,
    }
  }

  /**
   * 往会话 stdin 写一段文本；要执行的命令自己带换行。
   * 这里就是终端工具的本体语义：模型输入 → 长命 shell 的输入口（与 bash 工具的
   * 「命令 → spawn」同一本质，只是执行环境常驻）。写入前不判内容——判与放行
   * 都在工具层的守卫链上做，本表只管把字节送进管道。
   */
  send(sessionId: string, data: string): void {
    const record = this.require(sessionId)
    if (record.status !== 'running') {
      throw new Error(`终端会话 ${sessionId} 已经结束（exitCode ${String(record.exitCode)}），开个新的再发`)
    }
    const session = trackedBackgroundChild(sessionId)
    const stdin = session?.stdin ?? null
    if (stdin === null || stdin.destroyed) {
      throw new Error(`终端会话 ${sessionId} 的输入口已经关了`)
    }
    stdin.write(data)
    // 写成功了才记（写失败那条不算「这个会话在干什么」）：状态面板的行标题用它。
    record.lastSent = data
  }

  /** 收掉一个会话（整树）；簿记走 close 状态。返回给模型看的一句话。 */
  close(sessionId: string): string {
    const record = this.require(sessionId)
    if (record.status !== 'running') return `终端会话 ${sessionId} 本来就已经结束`
    stopBackgroundChild(sessionId)
    record.status = 'closed'
    record.finishedAt = Date.now()
    return `终端会话 ${sessionId} 已收掉`
  }

  /** 全部会话的清单。 */
  list(): TerminalRecord[] {
    return [...this.sessions.values()].sort((a, b) => a.startedAt - b.startedAt)
  }

  private require(sessionId: string): TerminalRecord {
    const record = this.sessions.get(sessionId)
    if (record === undefined) {
      const known = [...this.sessions.keys()].slice(-5).join(', ')
      throw new Error(`没有这个终端会话：${sessionId}${known === '' ? '（还没有任何会话）' : `（现有的会话：${known}）`}`)
    }
    return record
  }
}

/**
 * terminal 单件工具（T20）：open / read / send / close / list 五个动作。
 * 没挂 PTY（降级版）：全屏程序跑不了；也没有中途打断——长命令等完或 close 重开。
 */
export function createTerminalTool(table: TerminalTable): ToolEntry {
  const noun = shellNoun(readShellChoice())
  return {
    name: 'terminal',
    description:
      `开一个持久的交互 ${noun} 会话（没有 tty：vim/htop 这类全屏程序跑不了）。` +
      '适合「先激活环境、再连续跑几条命令」的场景——环境在会话里留着，一次不用重设。' +
      'open 开会话，send 写命令（自带换行才执行），read 读输出（增量），close 收掉，list 清点。' +
      '没有中途打断：跑歪了的命令等它结束，或 close 收掉会话重开。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['open', 'read', 'send', 'close', 'list'], description: '要做什么' },
        session_id: { type: 'string', description: '会话 id，例如 term-1；read/send/close 必填' },
        data: { type: 'string', description: 'send 必填：写进会话的文本；要执行的命令自带换行' },
        offset: { type: 'number', description: 'read 可选：从输出的第几个字符开始读（续读用回包里的提示值）' },
      },
      required: ['action'],
    },
    risk: 'exec',
    async run(args, ctx) {
      const action = String(args.action ?? '')
      switch (action) {
        case 'open': {
          const id = table.open(ctx.sessionId, ctx.cwd)
          return `已开终端会话 ${id}。用 send(data="…\n") 发命令（自带换行才执行），read 读输出（启动需要一两秒，读空了稍等再读）。`
        }
        case 'read': {
          const view = table.read(String(args.session_id ?? ''), typeof args.offset === 'number' ? args.offset : undefined)
          const head = view.status === 'closed' ? `（会话已结束，exitCode ${String(view.exitCode)}）` : ''
          return `会话 ${view.id}${head}：\n${view.text}${view.atEnd ? '' : `\n（offset=${String(view.from + view.text.length)} 续读）`}`
        }
        case 'send': {
          const data = args.data
          if (typeof data !== 'string' || data === '') throw new Error('send 要带上 data（写进会话的文本，要执行的命令自带换行）')
          table.send(String(args.session_id ?? ''), data)
          return `已写进 ${String(args.session_id)}。用 read 读输出。`
        }
        case 'close':
          return table.close(String(args.session_id ?? ''))
        case 'list': {
          const sessions = table.list()
          if (sessions.length === 0) return '（还没有任何终端会话）'
          return sessions
            .map(
              (session) =>
                `- ${session.id}（${session.status}${session.status === 'closed' ? `，exitCode ${String(session.exitCode)}` : ''}）`,
            )
            .join('\n')
        }
        default:
          throw new Error(`不认识的 action「${action}」。要用的值：open / read / send / close / list`)
      }
    },
  }
}
