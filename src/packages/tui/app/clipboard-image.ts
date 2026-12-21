/**
 * 剪贴板图片读取（跨平台）：Ctrl+V 贴图的后半段。
 *
 * 终端把「粘贴」限定成文本——Windows Terminal 的粘贴动作对纯图片剪贴板不发任何
 * 字节，所以贴图必须在按键层自己接（\x16 = Ctrl+V）再读系统剪贴板，与 codex
 * （arboard）/ Claude Code（同路线）同构。优先级：
 *   1. FileDrop（资源管理器复制的文件）→ 首个是图片扩展名就返回那个路径；
 *   2. 位图 → 存成 PNG 临时文件（提交时 attach.ts 再读成 data URL）；
 *   3. 文本 → 原样返回（调用方拼回输入框，兜住「终端没转发粘贴」的场合）。
 *
 * 平台策略：
 * - win32 / WSL：PowerShell 脚本读 FileDrop / 位图 / 文本（WSL 走 powershell.exe，
 *   返回的 Windows 盘符路径转换成 `/mnt/<drive>/...`）；
 * - darwin：优先 `pngpaste -`（装了就快），失败或没有时退回 osascript 读 PNGf / 文本；
 * - linux：`wl-paste` 优先，`xclip` / `xsel` 兜底，分别尝试 `image/png` 与文本。
 *
 * 安全与边界：
 * - 图像大小上限默认且最大 1 GiB（`CLIPBOARD_IMAGE_MAX_BYTES`），超出即丢弃；
 * - 临时文件固定写进本次读取的临时目录，命令超时默认 8 秒；
 * - 文件路径只接受图片扩展名（`.png/.jpg/.jpeg/.webp/.gif/.bmp`，大小写不敏感）；
 * - 任何异常（runner 抛错、非零退出、超时、fs 失败、非法输出）都折叠成
 *   `none` / `text`，绝不向界面抛错；runner 与 fs 可注入，测试不碰真实剪贴板/磁盘。
 *
 * @module dsc-tui/app/clipboard-image
 */
import { execFile } from 'node:child_process'
import { mkdtempSync, readdirSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'

export type ClipboardResult =
  /**
   * `temp` = 本进程（或本进程调用的剪贴板脚本）在临时目录里落盘的 PNG，清理时允许删除；
   * `false` 表示用户磁盘上的原图（FileDrop），绝不能被 cleanup 删除。
   */
  | { kind: 'image'; path: string; temp: boolean }
  | { kind: 'text'; text: string }
  | { kind: 'none' }

/** 归一后的平台分类；WSL 是 Linux 的特殊分支（借 Windows 宿主 PowerShell 读剪贴板）。 */
export type ClipboardPlatform = 'win32' | 'wsl' | 'darwin' | 'linux' | 'unknown'

/** 命令 stdout 的形态：带标签脚本输出 / 原始 PNG 字节 / 纯文本。 */
export type ClipboardOutput = 'tagged' | 'png' | 'text'

export type ClipboardEnv = Record<string, string | undefined>

/** 单条平台剪贴板命令（纯数据，由注入的 runner 执行）。 */
export interface ClipboardCommand {
  /** 稳定标识（诊断与测试用）。 */
  id: string
  command: string
  args: string[]
  output: ClipboardOutput
}

/** 传给 runner 的执行参数。 */
export interface ClipboardExecOptions {
  timeoutMs: number
  /** 单张图片字节上限（已按 1 GiB 封顶）。 */
  maxBytes: number
  /** stdout 是否按二进制读取（PNG 字节）。 */
  binary: boolean
  /** 附加环境变量（临时目录通过 `NUMA_CLIPBOARD_TEMP` 传给脚本）。 */
  env: Record<string, string>
}

/** runner 的归一化返回值。 */
export interface ClipboardRunResult {
  ok: boolean
  /** 文本命令输出（UTF-8）。 */
  stdout?: string
  /** 二进制命令输出（PNG 字节）。 */
  bytes?: Uint8Array
  error?: string
  timedOut?: boolean
}

export type ClipboardRunner = (
  command: string,
  args: string[],
  options: ClipboardExecOptions,
) => ClipboardRunResult | Promise<ClipboardRunResult>

/** 注入的文件系统依赖（测试用来避免真实落盘/读盘）。 */
export interface ClipboardFs {
  mkdtemp(prefix: string): string | Promise<string>
  writeFile(path: string, data: Uint8Array): void | Promise<void>
  statSize(path: string): number | null | Promise<number | null>
}

export interface ReadClipboardImageOptions {
  /** 默认 `process.platform`。 */
  platform?: string
  /** 默认 `process.env`。 */
  env?: ClipboardEnv
  /** 默认走 `execFile` 的平台命令。 */
  runner?: ClipboardRunner
  /** 覆盖文件系统依赖。 */
  fs?: Partial<ClipboardFs>
  /** 临时文件目录；省略时在系统临时目录下 `mkdtemp` 创建。 */
  tempDir?: string
  /** 命令超时（毫秒），默认 `CLIPBOARD_TIMEOUT_MS`。 */
  timeoutMs?: number
  /** 图片字节上限，默认且最大 `CLIPBOARD_IMAGE_MAX_BYTES`（1 GiB）。 */
  maxBytes?: number
}

/** 图片大小上限：1 GiB。 */
export const CLIPBOARD_IMAGE_MAX_BYTES = 1024 * 1024 * 1024
/** 单条剪贴板命令超时：8 秒。 */
export const CLIPBOARD_TIMEOUT_MS = 8000
/** 文本命令 stdout 缓冲上限（4 MiB）。 */
const TEXT_MAX_BUFFER = 4 * 1024 * 1024

const IMAGE_EXTENSIONS: ReadonlySet<string> = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.bmp',
])

const POWERSHELL_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms | Out-Null
$sep = [char]9
$drop = [Windows.Forms.Clipboard]::GetDataObject().GetData('FileDrop')
if ($drop -ne $null -and $drop.Length -gt 0) {
  Write-Output ("FILE" + $sep + $drop[0])
  exit
}
$img = [Windows.Forms.Clipboard]::GetImage()
if ($img -ne $null) {
  $outDir = $env:NUMA_CLIPBOARD_TEMP
  if ([string]::IsNullOrEmpty($outDir) -or -not ($outDir -match '^[A-Za-z]:|^\\\\\\\\')) {
    $outDir = $env:TEMP
  }
  if (-not (Test-Path -LiteralPath $outDir)) {
    New-Item -ItemType Directory -Path $outDir -Force | Out-Null
  }
  $path = Join-Path $outDir ("muse-paste-" + [Guid]::NewGuid().ToString('N').Substring(0,8) + ".png")
  $img.Save($path, [Drawing.Imaging.ImageFormat]::Png)
  Write-Output ("IMAGE" + $sep + $path)
  exit
}
$text = [Windows.Forms.Clipboard]::GetText()
if ($text -ne $null -and $text -ne '') {
  Write-Output ("TEXT" + $sep + $text)
  exit
}
Write-Output "NONE"
`

const OSASCRIPT_SCRIPT = `
set outDir to system attribute "NUMA_CLIPBOARD_TEMP"
if outDir is "" then set outDir to POSIX path of (path to temporary items)
set outPath to outDir & "/muse-paste-" & (do shell script "uuidgen | tr -dc 'A-Za-z0-9' | cut -c1-8") & ".png"
try
  set pngData to the clipboard as «class PNGf»
  set f to open for access (POSIX file outPath) with write permission
  set eof of f to 0
  write pngData to f
  close access f
  return "IMAGE" & (ASCII character 9) & outPath
on error
end try
try
  set clipText to the clipboard as text
  if clipText is not "" then return "TEXT" & (ASCII character 9) & clipText
on error
end try
return "NONE"
`

function envString(env: ClipboardEnv, key: string): string {
  const value = env[key]
  return typeof value === 'string' ? value : ''
}

/** 判断路径扩展名是否属于支持的图片集合（大小写不敏感）。 */
export function hasImageExtension(path: string): boolean {
  const dot = path.lastIndexOf('.')
  if (dot < 0) return false
  const ext = path.slice(dot).toLowerCase()
  return IMAGE_EXTENSIONS.has(ext)
}

/**
 * 从环境变量与 `process.platform` 探测剪贴板读取平台。
 *
 * Linux 下带 `WSL_DISTRO_NAME` / `WSL_INTEROP` / `WSLENV` 任一非空变量视为 WSL。
 */
export function detectClipboardPlatform(
  env: ClipboardEnv = process.env,
  platform: string = process.platform,
): ClipboardPlatform {
  const normalized = platform.toLowerCase()
  if (normalized === 'win32') return 'win32'
  if (normalized === 'darwin') return 'darwin'
  if (normalized === 'wsl') return 'wsl'
  if (normalized === 'linux') {
    const isWsl =
      envString(env, 'WSL_DISTRO_NAME') !== '' ||
      envString(env, 'WSL_INTEROP') !== '' ||
      envString(env, 'WSLENV') !== ''
    return isWsl ? 'wsl' : 'linux'
  }
  return 'unknown'
}

function resolvePlatform(platform: string, env: ClipboardEnv): ClipboardPlatform {
  const normalized = platform.toLowerCase()
  if (normalized === 'wsl') return 'wsl'
  if (normalized === 'win32' || normalized === 'darwin' || normalized === 'linux') {
    return detectClipboardPlatform(env, normalized)
  }
  return 'unknown'
}

/**
 * 构造某平台按优先级排列的全部剪贴板命令。
 *
 * - win32 / WSL：单条 PowerShell 脚本（`tagged` 输出）；
 * - darwin：`pngpaste -`（`png`）→ osascript（`tagged`，PNGf / 文本）；
 * - linux：`wl-paste` 图片/文本 → `xclip` 图片/文本 → `xsel` 文本。
 */
export function clipboardCommandsFor(
  platform: string,
  env: ClipboardEnv = {},
): ClipboardCommand[] {
  const resolved = resolvePlatform(platform, env)
  if (resolved === 'win32' || resolved === 'wsl') {
    return [
      {
        id: resolved === 'wsl' ? 'wsl-powershell' : 'win32-powershell',
        command: 'powershell.exe',
        args: ['-NoProfile', '-NonInteractive', '-Command', POWERSHELL_SCRIPT],
        output: 'tagged',
      },
    ]
  }
  if (resolved === 'darwin') {
    return [
      { id: 'darwin-pngpaste', command: 'pngpaste', args: ['-'], output: 'png' },
      {
        id: 'darwin-osascript',
        command: 'osascript',
        args: ['-e', OSASCRIPT_SCRIPT],
        output: 'tagged',
      },
    ]
  }
  if (resolved === 'linux') {
    return [
      {
        id: 'linux-wl-paste-image',
        command: 'wl-paste',
        args: ['--no-newline', '--type', 'image/png'],
        output: 'png',
      },
      {
        id: 'linux-wl-paste-text',
        command: 'wl-paste',
        args: ['--no-newline', '--type', 'text/plain;charset=utf-8'],
        output: 'text',
      },
      {
        id: 'linux-xclip-image',
        command: 'xclip',
        args: ['-selection', 'clipboard', '-t', 'image/png', '-o'],
        output: 'png',
      },
      {
        id: 'linux-xclip-text',
        command: 'xclip',
        args: ['-selection', 'clipboard', '-t', 'UTF8_STRING', '-o'],
        output: 'text',
      },
      {
        id: 'linux-xsel-text',
        command: 'xsel',
        args: ['--clipboard', '--output'],
        output: 'text',
      },
    ]
  }
  return []
}

/** 平台首选命令（Linux 为 `wl-paste` 图片，darwin 为 `pngpaste -`）；未知平台返回 `null`。 */
export function clipboardCommandFor(
  platform: string,
  env: ClipboardEnv = {},
): ClipboardCommand | null {
  return clipboardCommandsFor(platform, env)[0] ?? null
}

/**
 * Windows 盘符 / WSL UNC 路径转 WSL 路径：`C:\Users\a\x.png` → `/mnt/c/Users/a/x.png`，
 * `\\wsl$\Ubuntu\tmp\x.png` → `/tmp/x.png`。
 *
 * 挂载根默认 `/mnt`，可用 `NUMA_WSL_MOUNT_ROOT` 覆盖。非盘符/非 WSL UNC 路径原样返回。
 */
export function windowsPathToWslPath(path: string, env: ClipboardEnv = {}): string {
  const unc = /^\\\\wsl(?:\$|\.localhost)\\[^\\]+(?:\\(.*))?$/i.exec(path)
  if (unc !== null) {
    const rest = (unc[1] ?? '').replace(/\\/g, '/')
    return rest === '' ? '/' : `/${rest}`
  }
  const match = /^([A-Za-z]):(?:[\\/](.*))?$/.exec(path)
  if (match === null) return path
  const drive = (match[1] ?? '').toLowerCase()
  const rest = (match[2] ?? '').replace(/\\/g, '/')
  const configured = envString(env, 'NUMA_WSL_MOUNT_ROOT').replace(/\/+$/u, '')
  const root = configured !== '' ? configured : '/mnt'
  return rest === '' ? `${root}/${drive}` : `${root}/${drive}/${rest}`
}

/**
 * WSL 路径转 Windows PowerShell 可写的路径（`NUMA_CLIPBOARD_TEMP` 用）。
 *
 * `/mnt/c/...` → `C:\...`；挂载根外（如 `/tmp/...`）有 `WSL_DISTRO_NAME` 时转成
 * `\\wsl$\<distro>\tmp\...`，由 `windowsPathToWslPath` 再转回来；已是 Windows 路径原样
 * 返回；无法转换返回 null（调用方省略环境变量，让脚本回落到 `$env:TEMP`）。
 */
function wslPathToWindowsPath(path: string, env: ClipboardEnv = {}): string | null {
  if (path === '') return null
  if (/^[A-Za-z]:[\\/]/.test(path) || path.startsWith('\\\\')) return path
  if (!path.startsWith('/')) return null
  const configured = envString(env, 'NUMA_WSL_MOUNT_ROOT').replace(/\/+$/u, '')
  const root = configured !== '' ? configured : '/mnt'
  const mountPrefix = root.endsWith('/') ? root : `${root}/`
  if (path.startsWith(mountPrefix)) {
    const rest = path.slice(mountPrefix.length)
    const match = /^([A-Za-z])(?:\/(.*))?$/.exec(rest)
    if (match !== null) {
      const drive = (match[1] ?? '').toUpperCase()
      const tail = (match[2] ?? '').replace(/\//g, '\\')
      return tail === '' ? `${drive}:` : `${drive}:\\${tail}`
    }
  }
  const distro = envString(env, 'WSL_DISTRO_NAME').trim()
  if (distro === '') return null
  const tail = path.replace(/^\/+/, '').replace(/\//g, '\\')
  return tail === '' ? `\\\\wsl$\\${distro}` : `\\\\wsl$\\${distro}\\${tail}`
}

/** 剪贴板临时目录前缀（与 `mkdtemp` 创建的前缀一致，供清理函数识别）。 */
const CLIPBOARD_TEMP_PREFIX = 'numa-clipboard-'
/** 本进程落盘的剪贴板临时 PNG 文件名前缀（`tempImagePath` 与脚本里的 `muse-paste-`）。 */
const CLIPBOARD_TEMP_FILE_PREFIXES = ['numa-paste-', 'muse-paste-'] as const

function isPathInside(root: string, candidate: string): boolean {
  const normRoot = process.platform === 'win32' ? root.toLowerCase() : root
  const normCandidate = process.platform === 'win32' ? candidate.toLowerCase() : candidate
  const rel = relative(normRoot, normCandidate)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

/**
 * 只有「位于系统临时目录下、父目录是 `numa-clipboard-*`、文件名是 `numa-paste-*` /
 * `muse-paste-*`」的路径才允许被清理。FileDrop 返回的用户原图路径（即使在临时目录里、
 * 或名字带 `numa-paste-`）也不会通过目录前缀校验，清理函数对它是无操作。
 */
export function isClipboardTempFilePath(path: string, tempRoot: string = tmpdir()): boolean {
  if (typeof path !== 'string' || path === '') return false
  const resolved = resolve(path)
  const parent = dirname(resolved)
  if (!basename(parent).startsWith(CLIPBOARD_TEMP_PREFIX)) return false
  if (!CLIPBOARD_TEMP_FILE_PREFIXES.some((prefix) => basename(resolved).startsWith(prefix))) {
    return false
  }
  return isPathInside(resolve(tempRoot), resolved)
}

/**
 * 清理一次剪贴板贴图产生的临时文件：先校验路径确实落在临时目录且是本进程前缀，
 * 再同步 unlink；父目录名以 `numa-clipboard-` 开头且已空时一并 rmdir。
 *
 * 非临时路径（用户原图）直接返回，绝不删除。所有异常吞掉（文件可能已被移走/删除，
 * 或目录非空）。
 */
export function cleanupClipboardTempFile(path: string): void {
  if (!isClipboardTempFilePath(path)) return
  try {
    unlinkSync(path)
  } catch {
    // 文件已删除或无权限：仍尝试回收空的临时目录。
  }
  const parent = dirname(path)
  if (!basename(parent).startsWith(CLIPBOARD_TEMP_PREFIX)) return
  try {
    if (readdirSync(parent).length === 0) rmdirSync(parent)
  } catch {
    // 目录非空、已删除或无权限：忽略。
  }
}

function splitTaggedOutput(stdout: string): { tag: string; payload: string } {
  const normalized = stdout.replace(/^\uFEFF/u, '').replace(/\r\n/g, '\n')
  const lines = normalized.split('\n')
  let start = 0
  while (start < lines.length && lines[start] === '') start += 1
  if (start >= lines.length) return { tag: '', payload: '' }
  const first = lines[start] ?? ''
  const tab = first.indexOf('\t')
  const tag = (tab >= 0 ? first.slice(0, tab) : first).trim()
  const head = tab >= 0 ? first.slice(tab + 1) : ''
  if (tag === 'TEXT') {
    const rest = lines.slice(start + 1)
    while (rest.length > 0 && rest[rest.length - 1] === '') rest.pop()
    const payload = rest.length > 0 ? `${head}\n${rest.join('\n')}` : head
    return { tag, payload }
  }
  return { tag, payload: head }
}

/**
 * 解析 PowerShell / osascript 的带标签输出。
 *
 * 标签与载荷以首个制表符分隔：`FILE` / `IMAGE` / `TEXT` / `NONE`。`TEXT` 保留后续行
 * （换行拼接）；`FILE` 先过滤图片扩展名，非图片路径按文本返回；WSL 下盘符路径做转换。
 */
export function parseClipboardTaggedOutput(
  stdout: string,
  platform: ClipboardPlatform = 'win32',
  env: ClipboardEnv = {},
): ClipboardResult {
  if (typeof stdout !== 'string' || stdout === '') return { kind: 'none' }
  const { tag, payload } = splitTaggedOutput(stdout)
  const convertPath = (value: string): string =>
    platform === 'wsl' ? windowsPathToWslPath(value, env) : value
  if (tag === 'IMAGE') {
    if (payload === '') return { kind: 'none' }
    const path = convertPath(payload)
    // IMAGE 是脚本刚写出的位图临时文件；FILE 是用户剪贴板里原有的文件，绝不能当临时文件删。
    return hasImageExtension(path) ? { kind: 'image', path, temp: true } : { kind: 'none' }
  }
  if (tag === 'FILE') {
    if (payload === '') return { kind: 'none' }
    const path = convertPath(payload)
    return hasImageExtension(path) ? { kind: 'image', path, temp: false } : { kind: 'text', text: path }
  }
  if (tag === 'TEXT') {
    return { kind: 'text', text: payload }
  }
  return { kind: 'none' }
}

function normalizeMaxBytes(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return CLIPBOARD_IMAGE_MAX_BYTES
  return Math.min(CLIPBOARD_IMAGE_MAX_BYTES, Math.max(0, Math.floor(value)))
}

function normalizeTimeout(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return CLIPBOARD_TIMEOUT_MS
  return Math.floor(value)
}

function bytesToText(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('utf8')
}

const defaultClipboardFs: ClipboardFs = {
  mkdtemp: (prefix) => mkdtempSync(prefix),
  writeFile: (path, data) => {
    writeFileSync(path, data)
  },
  statSize: (path) => {
    try {
      return statSync(path).size
    } catch {
      return null
    }
  },
}

const defaultClipboardRunner: ClipboardRunner = (command, args, options) =>
  new Promise<ClipboardRunResult>((resolve) => {
    const env = { ...process.env, ...options.env }
    if (options.binary) {
      execFile(
        command,
        args,
        {
          timeout: options.timeoutMs,
          windowsHide: true,
          maxBuffer: options.maxBytes,
          encoding: 'buffer',
          env,
        },
        (error, stdout) => {
          if (error !== null) {
            const killed = (error as { killed?: boolean }).killed === true
            resolve({ ok: false, error: error.message, ...(killed ? { timedOut: true } : {}) })
            return
          }
          resolve({ ok: true, bytes: stdout as Buffer })
        },
      )
      return
    }
    execFile(
      command,
      args,
      {
        timeout: options.timeoutMs,
        windowsHide: true,
        maxBuffer: TEXT_MAX_BUFFER,
        encoding: 'utf8',
        env,
      },
      (error, stdout) => {
        if (error !== null) {
          const killed = (error as { killed?: boolean }).killed === true
          resolve({ ok: false, error: error.message, ...(killed ? { timedOut: true } : {}) })
          return
        }
        resolve({ ok: true, stdout: String(stdout) })
      },
    )
  })

let tempFileCounter = 0

function tempImagePath(tempDir: string): string {
  tempFileCounter += 1
  return join(tempDir, `numa-paste-${Date.now().toString(36)}-${tempFileCounter}.png`)
}

async function safeStatSize(fs: ClipboardFs, path: string): Promise<number | null> {
  try {
    const size = await fs.statSize(path)
    if (typeof size === 'number' && Number.isFinite(size) && size >= 0) return size
    return null
  } catch {
    return null
  }
}

/**
 * 读一次剪贴板（可注入 platform/env/runner/fs 与大小、超时上限）。
 *
 * 依次尝试平台命令：图片命中且不超过 `maxBytes` 返回 `{ kind: 'image', path }`；
 * 文本命中返回 `{ kind: 'text', text }`；全部失败或异常折叠成 `{ kind: 'none' }`。
 */
export async function readClipboardImageWith(
  options: ReadClipboardImageOptions = {},
): Promise<ClipboardResult> {
  try {
    const env = options.env ?? process.env
    const platform = detectClipboardPlatform(env, options.platform ?? process.platform)
    const commands = clipboardCommandsFor(platform, env)
    if (commands.length === 0) return { kind: 'none' }

    const runner = options.runner ?? defaultClipboardRunner
    const fs: ClipboardFs = { ...defaultClipboardFs, ...(options.fs ?? {}) }
    const timeoutMs = normalizeTimeout(options.timeoutMs)
    const maxBytes = normalizeMaxBytes(options.maxBytes)

    let tempDir: string | null = options.tempDir ?? null
    let tempDirFailed = false
    const ensureTempDir = async (): Promise<string | null> => {
      if (tempDir !== null) return tempDir
      if (tempDirFailed) return null
      try {
        tempDir = await fs.mkdtemp(join(tmpdir(), CLIPBOARD_TEMP_PREFIX))
        return tempDir
      } catch {
        tempDirFailed = true
        return null
      }
    }

    const tempEnvFor = (dir: string | null): Record<string, string> => {
      if (dir === null) return {}
      const mapped = platform === 'wsl' ? wslPathToWindowsPath(dir, env) : dir
      return mapped === null ? {} : { NUMA_CLIPBOARD_TEMP: mapped }
    }

    for (const command of commands) {
      const dir = await ensureTempDir()
      const execEnv = tempEnvFor(dir)
      let result: ClipboardRunResult
      try {
        result = await runner(command.command, command.args, {
          timeoutMs,
          maxBytes,
          binary: command.output === 'png',
          env: execEnv,
        })
      } catch {
        continue
      }
      if (result === undefined || result === null || result.ok !== true) continue

      if (command.output === 'tagged') {
        const stdout =
          result.stdout ?? (result.bytes !== undefined ? bytesToText(result.bytes) : '')
        const parsed = parseClipboardTaggedOutput(stdout, platform, env)
        if (parsed.kind === 'image') {
          const size = await safeStatSize(fs, parsed.path)
          if (size !== null && size > maxBytes) return { kind: 'none' }
          return parsed
        }
        if (parsed.kind === 'text') return parsed
        continue
      }

      if (command.output === 'text') {
        const text = result.stdout ?? (result.bytes !== undefined ? bytesToText(result.bytes) : '')
        if (text === '') continue
        return { kind: 'text', text }
      }

      // png：原始字节落成临时文件（调用方稍后按路径读成 data URL）。
      const bytes = result.bytes
      if (bytes === undefined || bytes.byteLength === 0) continue
      if (bytes.byteLength > maxBytes) return { kind: 'none' }
      const writeDir = await ensureTempDir()
      if (writeDir === null) continue
      const path = tempImagePath(writeDir)
      try {
        await fs.writeFile(path, bytes)
      } catch {
        continue
      }
      return { kind: 'image', path, temp: true }
    }
    return { kind: 'none' }
  } catch {
    return { kind: 'none' }
  }
}

/**
 * 读一次剪贴板（给 App 的无参调用保持兼容；可选参数供测试注入）。
 * 任何失败都折叠成 `none`，不向界面抛错。
 */
export async function readClipboardImage(
  options: ReadClipboardImageOptions = {},
): Promise<ClipboardResult> {
  try {
    return await readClipboardImageWith(options)
  } catch {
    return { kind: 'none' }
  }
}
