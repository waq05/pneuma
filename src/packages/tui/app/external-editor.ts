/**
 * 外部编辑器纯逻辑 + 注入 Runner（Composer 的 Ctrl+E 草稿编辑）。
 *
 * 流程：解析 `$VISUAL` / `$EDITOR`（缺省按平台给默认：win32 `notepad`、darwin
 * `open -W -t`、其余 `nano`）→ 写临时 `.md` 文件 → 等编辑器退出 → 读回 → 清理临时文件。
 *
 * 纯逻辑与副作用分离：
 * - `parseEditorCommand` / `resolveEditor` 不碰 IO，支持带引号的命令与参数
 *   （`code --wait`、`"C:\Program Files\Microsoft VS Code\code.exe" --wait`）；
 * - `openInExternalEditor` 的写 / 读 / 删 / 执行四个副作用全部可注入；测试注入 runner
 *   与内存文件桩，绝不真起子进程。生产缺省用 `spawnExternalEditorRunner`（stdio 继承，
 *   Windows 非 `.exe` 命令走 shell 以兼容 `.cmd` shim）。
 *
 * 边界口径（由 spec 钉住）：
 * - 编辑器返回非 0 / 抛错 / runner 返回失败：`{ ok:false, error }`，`error` 保留退出码与
 *   原始错误文本，不读取文件；
 * - `signal` 取消或 `timeoutMs` 超时：`{ ok:false, error }`（错误里带「取消」/「超时」），
 *   即使 runner 不响应 signal，也会在竞速中立刻返回，临时文件照常清理；
 * - 空文件是合法编辑结果：用户把草稿删光并保存，返回 `{ ok:true, text:'' }`（不悄悄
 *   保留原文）；只有编辑器失败才保留「未应用修改」的语义；
 * - 写临时文件失败时不跑编辑器、不调 unlink（文件没建成）；runner / 读失败也一定走
 *   finally 清理，清理本身失败不掩盖主结果。
 *
 * @module dsc-tui/app/external-editor
 */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, unlink as unlinkFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

/** 编辑器命令来源。 */
export type EditorSource = 'VISUAL' | 'EDITOR' | 'explicit' | 'default'

/** 解析后的编辑器命令（命令 + argv 数组，不经过 shell）。 */
export interface ParsedEditorCommand {
  command: string
  args: string[]
}

/** `resolveEditor` 的结果：命令、来源与原始配置文本。 */
export interface ResolvedEditor extends ParsedEditorCommand {
  source: EditorSource
  raw: string
}

/** runner 执行上下文：取消 / 超时时 signal 会触发（默认 runner 会杀子进程）。 */
export interface ExternalEditorRunContext {
  readonly signal?: AbortSignal
}

/** runner 的结构化结果；`ok:false` 时 `error` / `code` 会被保留到失败信息里。 */
export interface ExternalEditorRunResult {
  readonly ok: boolean
  readonly code?: number | null
  readonly error?: string
}

/** runner 返回值：`true` / `undefined` / `null` 视为成功，布尔 false 或对象显式失败。 */
export type ExternalEditorRunnerResult =
  | boolean
  | void
  | null
  | ExternalEditorRunResult

/** 执行外部编辑器并等待退出（resolve 时编辑器已关闭）。 */
export type ExternalEditorRunner = (
  command: string,
  args: string[],
  context: ExternalEditorRunContext,
) => ExternalEditorRunnerResult | Promise<ExternalEditorRunnerResult>

export interface OpenExternalEditorOptions {
  /** 当前草稿文本（原样写入临时文件；UTF-16 / 多行 / CJK 都支持）。 */
  readonly text: string
  /**
   * 显式编辑器命令：字符串（走 `parseEditorCommand`）或已解析对象；省略 / 空串时
   * 回退到 `resolveEditor(env, platform)`。
   */
  readonly editor?: string | ParsedEditorCommand | null
  /** 默认 `process.platform`。 */
  readonly platform?: string
  /** 默认 `process.env`。 */
  readonly env?: Record<string, string | undefined>
  /** 省略时用默认 spawn runner；测试必须注入以免真起进程。 */
  readonly runner?: ExternalEditorRunner
  /** 写临时文件，默认 `fs/promises.writeFile`（自动建父目录）。 */
  readonly write?: (path: string, content: string) => void | Promise<void>
  /** 读临时文件，默认 `fs/promises.readFile`。 */
  readonly read?: (path: string) => string | Promise<string>
  /** 删临时文件，默认 `fs/promises.unlink`；清理失败忽略。 */
  readonly unlink?: (path: string) => void | Promise<void>
  /** 调用方取消信号；已取消时在写临时文件前直接失败。 */
  readonly signal?: AbortSignal
  /** 等编辑器的超时毫秒数（正数生效，缺省 / <= 0 不设超时）。 */
  readonly timeoutMs?: number
  /** 临时文件目录，默认 `os.tmpdir()`（测试注入假路径用）。 */
  readonly tempDir?: string
}

/** `openInExternalEditor` 的返回值：成功带读回文本，失败带人可读错误。 */
export type OpenExternalEditorResult =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly error: string }

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

/**
 * Windows 命令行参数引用（CRT argv 规则）：含空白或双引号时用双引号包住，内部双引号
 * 转义、结尾反斜杠加倍。`cmd.exe /c` 走 `shell: true` 时 Node 只按空格拼接，不引用
 * 带空格的临时文件路径（用户目录带空格时编辑器会收到拆碎的路径）。
 */
export function quoteWindowsShellArg(value: string): string {
  if (typeof value !== 'string' || value === '') return '""'
  if (!/[\s"]/u.test(value)) return value
  let out = '"'
  let backslashes = 0
  for (const char of value) {
    if (char === '\\') {
      backslashes += 1
      continue
    }
    if (char === '"') {
      out += `${'\\'.repeat(backslashes * 2 + 1)}"`
      backslashes = 0
      continue
    }
    out += `${'\\'.repeat(backslashes)}${char}`
    backslashes = 0
  }
  out += `${'\\'.repeat(backslashes * 2)}"`
  return out
}

export interface EditorSpawnSpec {
  command: string
  args: string[]
  shell: boolean
}

/**
 * 计算 spawn 参数：非 Windows 或 `.exe/.com` 直接 spawn（不经过 shell，Node 自己处理
 * 引号）；Windows 上 `code` 这类 `.cmd` shim 需要 shell，此时命令与参数统一按
 * `quoteWindowsShellArg` 预先引用，保证带空格的临时文件路径不被拆开。
 */
export function editorSpawnSpec(
  command: string,
  args: readonly string[],
  platform: string = process.platform,
): EditorSpawnSpec {
  const useShell =
    platform.toLowerCase() === 'win32' && !/\.(?:exe|com)$/i.test(command)
  if (!useShell) return { command, args: [...args], shell: false }
  return {
    command: quoteWindowsShellArg(command),
    args: args.map((arg) => quoteWindowsShellArg(arg)),
    shell: true,
  }
}

/** 外部编辑器结果 → 是否写回 / 提示文案（退出码 0 但内容没变不报「已写回」）。 */
export function externalEditorOutcome(
  result: OpenExternalEditorResult,
  currentText: string,
): { apply: boolean; text?: string; notice: string } {
  if (!result.ok) {
    return { apply: false, notice: `外部编辑器打开失败：${result.error}` }
  }
  if (result.text === currentText) {
    return { apply: false, notice: '外部编辑器已关闭（内容未变化）' }
  }
  return { apply: true, text: result.text, notice: '已从外部编辑器写回草稿' }
}

/**
 * 解析编辑器命令行为 `{ command, args }`。
 *
 * 支持单 / 双引号包住带空格的路径或参数（`"C:\Program Files\...\code.exe" --wait`、
 * `code --user-data-dir "/tmp/my dir"`）；引号内普通反斜杠按字面保留（Windows 路径安全），
 * 只把 `\"` / `\\` 当转义。未闭合引号按到行尾处理；空串返回 `{ command:'', args:[] }`。
 */
export function parseEditorCommand(commandLine: string): ParsedEditorCommand {
  const source = typeof commandLine === 'string' ? commandLine : ''
  const tokens: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  let hasToken = false

  const push = (): void => {
    if (!hasToken) return
    tokens.push(current)
    current = ''
    hasToken = false
  }

  for (let index = 0; index < source.length; index += 1) {
    const char = source[index] ?? ''
    if (quote === "'") {
      if (char === "'") quote = null
      else current += char
      hasToken = true
      continue
    }
    if (quote === '"') {
      if (char === '"') {
        quote = null
        hasToken = true
        continue
      }
      if (char === '\\') {
        const next = source[index + 1]
        if (next === '"' || next === '\\') {
          current += next
          index += 1
          hasToken = true
          continue
        }
      }
      current += char
      hasToken = true
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      hasToken = true
      continue
    }
    if (/\s/.test(char)) {
      push()
      continue
    }
    if (char === '\\') {
      const next = source[index + 1]
      if (next !== undefined && (/\s/.test(next) || next === '"' || next === "'" || next === '\\')) {
        current += next
        index += 1
        hasToken = true
        continue
      }
      current += char
      hasToken = true
      continue
    }
    current += char
    hasToken = true
  }
  push()

  const [command = '', ...args] = tokens
  return { command, args }
}

/**
 * 解析要用的外部编辑器：`VISUAL` 优先于 `EDITOR`（非空且能解析出命令才算），都没有时
 * 按平台给缺省：win32 `notepad`、darwin `open -W -t`、其余（linux 等）`nano`。
 */
export function resolveEditor(
  env: Record<string, string | undefined> = {},
  platform: string = process.platform,
): ResolvedEditor {
  const safeEnv = env ?? {}
  const candidates: Array<{ key: 'VISUAL' | 'EDITOR'; source: EditorSource }> = [
    { key: 'VISUAL', source: 'VISUAL' },
    { key: 'EDITOR', source: 'EDITOR' },
  ]
  for (const candidate of candidates) {
    const value = safeEnv[candidate.key]
    const raw = typeof value === 'string' ? value.trim() : ''
    if (raw === '') continue
    const parsed = parseEditorCommand(raw)
    if (parsed.command === '') continue
    return { command: parsed.command, args: parsed.args, source: candidate.source, raw }
  }
  const normalized = (typeof platform === 'string' ? platform : process.platform).toLowerCase()
  if (normalized === 'win32') {
    return { command: 'notepad', args: [], source: 'default', raw: 'notepad' }
  }
  if (normalized === 'darwin') {
    return { command: 'open', args: ['-W', '-t'], source: 'default', raw: 'open -W -t' }
  }
  return { command: 'nano', args: [], source: 'default', raw: 'nano' }
}

function resolveEditorOption(
  editor: string | ParsedEditorCommand | null | undefined,
  env: Record<string, string | undefined>,
  platform: string,
): ResolvedEditor {
  if (typeof editor === 'string') {
    const raw = editor.trim()
    if (raw !== '') {
      const parsed = parseEditorCommand(raw)
      if (parsed.command !== '') {
        return { command: parsed.command, args: parsed.args, source: 'explicit', raw }
      }
    }
  } else if (editor !== null && editor !== undefined && typeof editor === 'object') {
    const command = typeof editor.command === 'string' ? editor.command.trim() : ''
    if (command !== '') {
      const args = Array.isArray(editor.args)
        ? editor.args.filter((arg): arg is string => typeof arg === 'string')
        : []
      return {
        command,
        args,
        source: 'explicit',
        raw: [command, ...args].join(' '),
      }
    }
  }
  return resolveEditor(env, platform)
}

function abortErrorText(signal: AbortSignal, fallback: string): string {
  const reason = (signal as { readonly reason?: unknown }).reason
  if (reason instanceof Error && reason.message !== '' && reason.name !== 'AbortError') {
    return `${fallback}：${reason.message}`
  }
  if (typeof reason === 'string' && reason !== '') return `${fallback}：${reason}`
  return fallback
}

function normalizeRunResult(result: ExternalEditorRunnerResult): ExternalEditorRunResult {
  if (result === undefined || result === null || result === true) return { ok: true }
  if (result === false) return { ok: false, error: '外部编辑器执行失败（runner returned false）' }
  if (result.ok) return { ok: true, ...(result.code === undefined ? {} : { code: result.code }) }
  const parts: string[] = []
  if (typeof result.error === 'string' && result.error !== '') parts.push(result.error)
  if (typeof result.code === 'number') parts.push(`退出码 ${String(result.code)}`)
  const detail = parts.join('；')
  return {
    ok: false,
    error: detail === '' ? '外部编辑器执行失败' : `外部编辑器执行失败：${detail}`,
  }
}

function runEditorWithCancellation(
  runner: ExternalEditorRunner,
  editor: ParsedEditorCommand,
  options: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
): Promise<ExternalEditorRunResult> {
  const callerSignal = options.signal
  if (callerSignal?.aborted === true) {
    return Promise.resolve({ ok: false, error: abortErrorText(callerSignal, '外部编辑器已取消') })
  }
  const timeoutMs =
    typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : null

  const controller = new AbortController()
  let timedOut = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let abortListener: (() => void) | null = null
  let rejectAbort: ((error: Error) => void) | null = null
  const abortPromise = new Promise<never>((_, reject) => {
    rejectAbort = reject
  })
  const triggerAbort = (error: Error): void => {
    if (controller.signal.aborted) return
    controller.abort(error)
    rejectAbort?.(error)
  }
  if (callerSignal !== undefined) {
    abortListener = () => {
      triggerAbort(new Error(abortErrorText(callerSignal, '外部编辑器已取消')))
    }
    callerSignal.addEventListener('abort', abortListener, { once: true })
  }
  if (timeoutMs !== null) {
    timer = setTimeout(() => {
      timedOut = true
      triggerAbort(new Error(`外部编辑器超时（${String(timeoutMs)}ms）`))
    }, timeoutMs)
    ;(timer as { unref?: () => void }).unref?.()
  }

  return (async () => {
    try {
      const runPromise = Promise.resolve().then(() =>
        runner(editor.command, [...editor.args], { signal: controller.signal }),
      )
      // 取消 / 超时竞速先返回后，晚到的 runner rejection 不能再变成未处理异常。
      void runPromise.catch(() => undefined)
      const outcome = await Promise.race([runPromise, abortPromise])
      return normalizeRunResult(outcome)
    } catch (error) {
      if (timedOut) {
        return { ok: false, error: `外部编辑器超时（${String(timeoutMs)}ms）` }
      }
      if (callerSignal?.aborted === true) {
        return { ok: false, error: abortErrorText(callerSignal, '外部编辑器已取消') }
      }
      if (controller.signal.aborted) {
        return { ok: false, error: errorMessage(error) || '外部编辑器已取消' }
      }
      return { ok: false, error: `外部编辑器执行失败：${errorMessage(error)}` }
    } finally {
      if (timer !== null) clearTimeout(timer)
      if (callerSignal !== undefined && abortListener !== null) {
        callerSignal.removeEventListener('abort', abortListener)
      }
    }
  })()
}

/**
 * 默认 runner：spawn 编辑器并等它退出（stdio 继承，供真实 TUI 让出终端给编辑器用）。
 *
 * Windows 下非 `.exe` 命令走 shell（`code` 常是 `code.cmd` shim，直接 spawn 会 ENOENT）；
 * `signal` 由 Node spawn 负责终止子进程。一般只在生产用，测试注入自己的 runner。
 */
export function spawnExternalEditorRunner(
  command: string,
  args: string[],
  context: ExternalEditorRunContext = {},
): Promise<ExternalEditorRunResult> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>
    try {
      const spec = editorSpawnSpec(command, args)
      child = spawn(spec.command, spec.args, {
        stdio: 'inherit',
        shell: spec.shell,
        ...(context.signal === undefined ? {} : { signal: context.signal }),
      })
    } catch (error) {
      resolve({ ok: false, error: errorMessage(error) })
      return
    }
    let settled = false
    const finish = (result: ExternalEditorRunResult): void => {
      if (settled) return
      settled = true
      resolve(result)
    }
    child.once('error', (error) => finish({ ok: false, error: errorMessage(error) }))
    child.once('exit', (code, signal) => {
      if (code === 0) {
        finish({ ok: true, code })
        return
      }
      const detail =
        code !== null && code !== undefined
          ? `退出码 ${String(code)}`
          : signal !== null && signal !== undefined
            ? `信号 ${signal}`
            : '未知退出状态'
      finish({ ok: false, code: code ?? null, error: `外部编辑器异常退出（${detail}）` })
    })
  })
}

async function defaultWrite(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, content, 'utf8')
}

async function defaultRead(path: string): Promise<string> {
  return readFile(path, 'utf8')
}

async function defaultUnlink(path: string): Promise<void> {
  await unlinkFile(path)
}

function tempFilePath(options: OpenExternalEditorOptions): string {
  const dir =
    typeof options.tempDir === 'string' && options.tempDir !== '' ? options.tempDir : tmpdir()
  return join(dir, `pneuma-composer-${String(process.pid)}-${randomUUID()}.md`)
}

/**
 * 用外部编辑器编辑一段文本：写临时 `.md` → 等编辑器退出 → 读回 → 清理，返回
 * `{ ok:true, text }` 或 `{ ok:false, error }`。
 *
 * `text` 原样写入（不压平换行），读回内容原样返回（空文件返回 `text:''`，视为用户主动
 * 清空草稿）。写 / 读 / 删 / runner 全部可注入；`signal` 已取消时不创建临时文件。
 */
export async function openInExternalEditor(
  options: OpenExternalEditorOptions,
): Promise<OpenExternalEditorResult> {
  const text = typeof options.text === 'string' ? options.text : String(options.text ?? '')
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const editor = resolveEditorOption(options.editor, env, platform)
  if (editor.command === '') {
    return { ok: false, error: '未配置外部编辑器（VISUAL / EDITOR 为空）' }
  }
  if (options.signal?.aborted === true) {
    return { ok: false, error: abortErrorText(options.signal, '外部编辑器已取消') }
  }

  const filePath = tempFilePath(options)
  const write = options.write ?? defaultWrite
  const read = options.read ?? defaultRead
  const remove = options.unlink ?? defaultUnlink
  const runner = options.runner ?? spawnExternalEditorRunner
  let wrote = false

  try {
    try {
      await write(filePath, text)
      wrote = true
    } catch (error) {
      return { ok: false, error: `写入临时文件失败：${errorMessage(error)}` }
    }

    const runResult = await runEditorWithCancellation(runner, editor, {
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    })
    if (!runResult.ok) {
      return { ok: false, error: runResult.error ?? '外部编辑器执行失败' }
    }

    let content: string
    try {
      const raw = await read(filePath)
      content = typeof raw === 'string' ? raw : String(raw ?? '')
    } catch (error) {
      return { ok: false, error: `读取临时文件失败：${errorMessage(error)}` }
    }
    return { ok: true, text: content }
  } finally {
    if (wrote) {
      try {
        await remove(filePath)
      } catch {
        // 尽力清理：临时文件删不掉不能盖掉已经读回来的编辑结果 / 主错误。
      }
    }
  }
}
