/**
 * 平台沙箱后端共用：可写根/只读子路径/受保护路径汇总与运行参数。
 *
 * @module dsc/packages/sandbox/platform/common
 */
import { existsSync, readdirSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import type { CommandRun } from '../../../core/tools/command-runner.js'
import { canonicalizePath, sandboxTmpDir } from '../policy.js'

export interface PlatformEffectivePolicy {
  mode: 'read-only' | 'workspace-write' | 'danger-full-access'
  writableRoots?: readonly string[]
  readOnlySubpaths?: readonly string[]
  networkAccess: boolean
  tmpDir?: string
}

export interface PlatformRunnerOptions {
  /** 旧接口：静态/全局模式的回调；给了 `effective` 时以后者为准。 */
  mode?: () => 'read-only' | 'workspace-write'
  /** 按本次命令的会话解析真实档位、可写根、只读子路径与网络（含 grants/security.json/session 档）。 */
  effective?: (run: CommandRun) => PlatformEffectivePolicy
  extraRoots?: () => readonly string[]
  readOnlySubpaths?: () => readonly string[]
  networkAccess: () => boolean
  dscHome: string
}

function pathKey(path: string, win32: boolean): string {
  const clean = path.replace(/[\\/]+$/, '')
  return win32 ? clean.toLowerCase() : clean
}

/** 一次调用的可写根：工作区 + 私有临时目录 + 附加根（去重保序，POSIX 区分大小写）。 */
export function resolveWritableRoots(
  cwd: string,
  extraRoots: readonly string[],
  dscHome: string,
  win32 = process.platform === 'win32',
): { roots: string[]; tmpDir: string } {
  const canonical = canonicalizePath(cwd, { win32, cwd })
  const base = canonical.ok ? canonical.path : resolve(cwd)
  const tmpDir = sandboxTmpDir(dscHome, base)
  const raw = [cwd, tmpDir, ...extraRoots]
  const roots: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    const trimmed = item.trim()
    if (trimmed === '') continue
    const resolved = canonicalizePath(trimmed, { win32, cwd })
    const abs = resolved.ok ? resolved.path : resolve(cwd, trimmed)
    const key = pathKey(abs, win32)
    if (seen.has(key)) continue
    seen.add(key)
    roots.push(abs)
  }
  return { roots, tmpDir }
}

/** 只读子路径：解析成绝对路径列表（去重保序，POSIX 区分大小写）。 */
export function resolveReadOnlySubpaths(
  cwd: string,
  raw: readonly string[],
  win32 = process.platform === 'win32',
): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    const trimmed = item.trim()
    if (trimmed === '') continue
    const resolved = canonicalizePath(trimmed, { win32, cwd })
    const abs = resolved.ok ? resolved.path : resolve(cwd, trimmed)
    const key = pathKey(abs, win32)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(abs)
  }
  return out
}

const CONTROL_NAMES = new Set([
  'config.yaml',
  'config.yml',
  'credentials.yaml',
  'credentials.yml',
  'policy.rules',
  'plugins.json',
  'hooks.json',
  'hooks-trusted.json',
  'lifecycle-hooks.json',
  'security.json',
  'managed-security.json',
])

const CREDENTIAL_SUFFIXES = ['.pem', '.key', '.pfx', '.p12', '.ppk', '.kdbx', '.p8']
const CREDENTIAL_NAMES = new Set([
  'id_rsa',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
  'authorized_keys',
  'known_hosts',
  '.npmrc',
  '.pypirc',
  '.netrc',
  '_netrc',
  'auth.json',
  'credentials.json',
  'secrets.yaml',
  'secrets.yml',
])

function isProtectedName(name: string): boolean {
  const lower = name.toLowerCase()
  if (lower.startsWith('.env') && !lower.includes('example') && !lower.includes('sample') && !lower.includes('template')) return true
  if (CREDENTIAL_NAMES.has(lower)) return true
  return CREDENTIAL_SUFFIXES.some((suffix) => lower.endsWith(suffix))
}

/**
 * 汇总需要交给 OS 层只读/禁止写的路径：可写根内的 .git/.ssh/凭据文件 + dsc 控制文件/rules。
 * 只返回当前真实存在的路径（bwrap/Seatbelt 挂载不存在的路径会失败）。
 */
export function protectedPlatformPaths(writableRoots: readonly string[], dscHome: string): string[] {
  const out = new Set<string>()
  for (const root of writableRoots) {
    for (const name of ['.git', '.ssh', '.aws', '.gnupg']) {
      const dir = join(root, name)
      if (existsSync(dir)) out.add(dir)
    }
    try {
      for (const name of readdirSync(root)) {
        if (isProtectedName(name)) out.add(join(root, name))
      }
    } catch {
      // 根目录不可读/不存在：跳过扫描（挂载时不存在本来也无从保护）
    }
  }
  for (const name of CONTROL_NAMES) {
    const file = join(dscHome, name)
    if (existsSync(file)) out.add(file)
  }
  const rulesDir = join(dscHome, 'rules')
  if (existsSync(rulesDir)) out.add(rulesDir)
  const caDir = join(dscHome, 'sandbox', 'ca')
  if (existsSync(caDir)) out.add(caDir)
  return [...new Set(out)]
}

/** 从工作目录解析 platform specific 的有效策略统一入口（runner 共用）。 */
export function resolveEffectivePolicy(
  options: PlatformRunnerOptions,
  run: CommandRun,
): {
  mode: 'read-only' | 'workspace-write' | 'danger-full-access'
  workspaceWrite: boolean
  writableRoots: string[]
  readOnlySubpaths: string[]
  networkAccess: boolean
  tmpDir: string
} {
  const eff = options.effective?.(run)
  if (eff !== undefined) {
    if (eff.mode === 'danger-full-access') {
      return {
        mode: eff.mode,
        workspaceWrite: false,
        writableRoots: [],
        readOnlySubpaths: [],
        networkAccess: eff.networkAccess,
        tmpDir: eff.tmpDir ?? resolveWritableRoots(run.cwd, [], options.dscHome).tmpDir,
      }
    }
    const { roots, tmpDir } = resolveWritableRoots(run.cwd, [], options.dscHome)
    const workspaceWrite = eff.mode === 'workspace-write'
    return {
      mode: eff.mode,
      workspaceWrite,
      writableRoots: workspaceWrite ? [...(eff.writableRoots ?? roots)] : [],
      readOnlySubpaths: [...(eff.readOnlySubpaths ?? [])],
      networkAccess: eff.networkAccess,
      tmpDir: eff.tmpDir ?? tmpDir,
    }
  }
  const mode = options.mode?.() ?? 'read-only'
  const workspaceWrite = mode === 'workspace-write'
  const { roots, tmpDir } = resolveWritableRoots(run.cwd, options.extraRoots?.() ?? [], options.dscHome)
  return {
    mode,
    workspaceWrite,
    writableRoots: workspaceWrite ? roots : [],
    readOnlySubpaths: resolveReadOnlySubpaths(run.cwd, options.readOnlySubpaths?.() ?? []),
    networkAccess: options.networkAccess(),
    tmpDir,
  }
}

export { basename }
