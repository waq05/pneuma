/**
 * TUI 剪贴板抽象。
 *
 * 两条路径：
 * - `native`：平台命令（darwin `pbcopy` / win32 `clip` / Linux `wl-copy` 或 `xclip`），
 *   命令由 `nativeClipboardCommand` 纯函数构造，真正执行交给调用方注入的 `runner`；
 * - `osc52`：生成 `ESC ] 52 ; c ; <base64> BEL`，写到注入的 `writeStdout`，不依赖本地命令。
 *
 * 安全与边界：
 * - 空串、只含控制字符、超过字节上限都在触碰剪贴板之前失败，绝不写入空内容；
 * - 控制字符（NUL、ESC、BEL、DEL、C1 等）在复制前剥掉，保留制表/换行/回车；
 * - 不直接 spawn 子进程、不直接写 `process.stdout`，测试全部走注入。
 *
 * 自动选择规则：
 * - 显式指定 `native` / `osc52` 时只走该路径；
 * - `auto` 下，SSH 会话且提供了 writer 时先 OSC 52 再 native；否则先 native 再 OSC 52；
 * - 缺少 runner / writer 时跳过对应路径；全部失败返回 `{ ok: false, method, error }`。
 *
 * @module dsc-tui/app/clipboard
 */
import { tmuxPassthrough } from './capabilities.js'

/** native 路径默认的 UTF-8 字节上限（1 MiB）。 */
export const CLIPBOARD_MAX_BYTES = 1024 * 1024
/** OSC 52 路径默认的 UTF-8 字节上限（base64 后约 128 KiB，终端普遍可接受）。 */
export const OSC52_MAX_BYTES = 96 * 1024

/** 实际执行的剪贴板通道。 */
export type ClipboardMethod = 'native' | 'osc52'
/** 调用方请求的通道；`auto` 由实现选择。 */
export type CopyMethod = 'auto' | ClipboardMethod

/** 平台剪贴板命令（纯数据，由注入的 runner 执行）。 */
export interface ClipboardCommand {
  command: string
  args: string[]
}

/** runner / OSC 52 写入的归一化结果。 */
export interface ClipboardRunResult {
  ok: boolean
  error?: string
}

/** 注入 runner 的返回值：`true` / `undefined` 视为成功，对象显式表达成功或错误。 */
export type ClipboardRunnerResult = boolean | void | null | ClipboardRunResult

/** 执行 native 剪贴板命令；`input` 已经过净化，通过 stdin 传给命令。 */
export type ClipboardRunner = (
  command: string,
  args: string[],
  input: string,
) => ClipboardRunnerResult | Promise<ClipboardRunnerResult>

/** 写终端序列（OSC 52）的注入点。 */
export type ClipboardWriter = (data: string) => void | Promise<void>

export interface CopyTextOptions {
  /** 默认 `auto`。 */
  method?: CopyMethod
  /** 默认 `process.platform`。 */
  platform?: string
  /** 默认 `process.env`。 */
  env?: Record<string, string | undefined>
  /** native 路径必需。 */
  runner?: ClipboardRunner
  /** osc52 路径必需。 */
  writeStdout?: ClipboardWriter
  /** 覆盖默认字节上限（同时作用于 native 与 osc52）。 */
  maxBytes?: number
  /** 在 tmux 内用 DCS 包装 OSC 52（默认 false，由能力探测结果传入）。 */
  tmux?: boolean
}

export interface CopyResult {
  ok: boolean
  /** 失败时是最后尝试/请求的通道；auto 且无可尝试通道时为 `auto`。 */
  method: CopyMethod
  error?: string
  /** 净化后待复制文本的 UTF-8 字节数。 */
  bytes?: number
}

function envString(env: Record<string, string | undefined>, key: string): string {
  const value = env[key]
  return typeof value === 'string' ? value : ''
}

/**
 * 生成 OSC 52 序列：`\x1b]52;c;<base64>\x07`。
 *
 * 纯函数：base64 只含 ASCII 可打印字符，文本里的控制字符不会进入转义序列。
 * 不负责校验空串/大小，这两项由 `copyText` 在触碰终端前处理。
 */
export function clipboardSequence(text: string): string {
  const encoded = Buffer.from(text, 'utf8').toString('base64')
  return `\x1b]52;c;${encoded}\x07`
}

/**
 * 去掉剪贴板文本里不该留下的控制字符。
 *
 * 保留 `\t`、`\n`、`\r`；剥掉其余 C0、DEL 与 C1 控制字符。
 */
export function sanitizeClipboardText(text: string): string {
  return text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, '')
}

/**
 * 构造平台剪贴板命令。
 *
 * Linux 优先 Wayland（`wl-copy`），有 X11 `DISPLAY` 用 `xclip -selection clipboard`；
 * 两者都探测不到时仍退回 `wl-copy`（与现有 `/copy` 行为一致，失败由 auto 兜底到 OSC 52）。
 */
export function nativeClipboardCommand(
  platform: string,
  env: Record<string, string | undefined> = {},
): ClipboardCommand {
  const p = platform.toLowerCase()
  if (p === 'darwin') return { command: 'pbcopy', args: [] }
  if (p === 'win32') return { command: 'clip', args: [] }
  const wayland =
    envString(env, 'WAYLAND_DISPLAY') !== '' ||
    envString(env, 'XDG_SESSION_TYPE').toLowerCase() === 'wayland'
  if (wayland) return { command: 'wl-copy', args: [] }
  if (envString(env, 'DISPLAY') !== '') return { command: 'xclip', args: ['-selection', 'clipboard'] }
  return { command: 'wl-copy', args: [] }
}

function isRemoteSession(env: Record<string, string | undefined>): boolean {
  return (
    envString(env, 'SSH_CONNECTION') !== '' ||
    envString(env, 'SSH_CLIENT') !== '' ||
    envString(env, 'SSH_TTY') !== ''
  )
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

function normalizeRunnerResult(result: ClipboardRunnerResult): ClipboardRunResult {
  if (result === undefined || result === null) return { ok: true }
  if (typeof result === 'boolean') {
    return result ? { ok: true } : { ok: false, error: 'runner returned false' }
  }
  if (result.ok) return { ok: true }
  return { ok: false, error: result.error ?? 'runner returned failure' }
}

async function runNative(
  text: string,
  platform: string,
  env: Record<string, string | undefined>,
  runner: ClipboardRunner | undefined,
  maxBytes: number,
): Promise<ClipboardRunResult> {
  if (runner === undefined) return { ok: false, error: 'native clipboard runner not provided' }
  const bytes = Buffer.byteLength(text, 'utf8')
  if (bytes > maxBytes) return { ok: false, error: `text too large (${String(bytes)} bytes > ${String(maxBytes)})` }
  const { command, args } = nativeClipboardCommand(platform, env)
  try {
    const outcome = normalizeRunnerResult(await runner(command, args, text))
    if (outcome.ok) return { ok: true }
    return { ok: false, error: outcome.error ?? `${command} failed` }
  } catch (error) {
    return { ok: false, error: `native clipboard failed: ${errorMessage(error)}` }
  }
}

async function runOsc52(
  text: string,
  writeStdout: ClipboardWriter | undefined,
  maxBytes: number,
  tmux: boolean,
): Promise<ClipboardRunResult> {
  if (writeStdout === undefined) return { ok: false, error: 'stdout writer not provided' }
  const bytes = Buffer.byteLength(text, 'utf8')
  if (bytes > maxBytes) {
    return { ok: false, error: `text too large for OSC 52 (${String(bytes)} bytes > ${String(maxBytes)})` }
  }
  const sequence = clipboardSequence(text)
  const payload = tmux ? tmuxPassthrough(sequence) : sequence
  try {
    await writeStdout(payload)
    return { ok: true }
  } catch (error) {
    return { ok: false, error: `OSC 52 write failed: ${errorMessage(error)}` }
  }
}

/**
 * 复制文本到剪贴板。
 *
 * 空串/只含控制字符/超限会在调用 runner/writer 之前返回失败；失败时不会写入空内容。
 */
export async function copyText(text: string, options: CopyTextOptions = {}): Promise<CopyResult> {
  const requested: CopyMethod = options.method ?? 'auto'
  if (typeof text !== 'string' || text.length === 0) {
    return { ok: false, method: requested, error: 'clipboard text is empty' }
  }
  const sanitized = sanitizeClipboardText(text)
  if (sanitized.length === 0) {
    return { ok: false, method: requested, error: 'clipboard text contains only control characters' }
  }
  const bytes = Buffer.byteLength(sanitized, 'utf8')
  if (options.maxBytes !== undefined) {
    const cap = Math.max(0, Math.floor(options.maxBytes))
    if (bytes > cap) {
      return {
        ok: false,
        method: requested,
        error: `text too large (${String(bytes)} bytes > ${String(cap)})`,
        bytes,
      }
    }
  }

  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const tmux = options.tmux === true
  const nativeCap = options.maxBytes ?? CLIPBOARD_MAX_BYTES
  const oscCap = options.maxBytes ?? OSC52_MAX_BYTES

  if (requested === 'native') {
    const outcome = await runNative(sanitized, platform, env, options.runner, nativeCap)
    return outcome.ok
      ? { ok: true, method: 'native', bytes }
      : { ok: false, method: 'native', error: outcome.error, bytes }
  }
  if (requested === 'osc52') {
    const outcome = await runOsc52(sanitized, options.writeStdout, oscCap, tmux)
    return outcome.ok
      ? { ok: true, method: 'osc52', bytes }
      : { ok: false, method: 'osc52', error: outcome.error, bytes }
  }

  const hasRunner = options.runner !== undefined
  const hasWriter = options.writeStdout !== undefined
  const order: ClipboardMethod[] = []
  if (isRemoteSession(env) && hasWriter) {
    order.push('osc52')
    if (hasRunner) order.push('native')
  } else {
    if (hasRunner) order.push('native')
    if (hasWriter) order.push('osc52')
  }
  if (order.length === 0) {
    return { ok: false, method: 'auto', error: 'no clipboard runner or stdout writer provided', bytes }
  }

  const errors: string[] = []
  let lastMethod: ClipboardMethod | undefined
  for (const method of order) {
    lastMethod = method
    const outcome =
      method === 'native'
        ? await runNative(sanitized, platform, env, options.runner, nativeCap)
        : await runOsc52(sanitized, options.writeStdout, oscCap, tmux)
    if (outcome.ok) return { ok: true, method, bytes }
    errors.push(`${method}: ${outcome.error ?? 'failed'}`)
  }
  return {
    ok: false,
    method: lastMethod ?? 'auto',
    error: errors.join('; '),
    bytes,
  }
}
