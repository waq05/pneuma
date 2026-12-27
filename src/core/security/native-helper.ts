/**
 * 原生 helper 发现（P4）：平台后端（bubblewrap / Seatbelt / Windows MXC）的
 * 可执行文件与最小原生 helper 的定位/探测。
 *
 * 只做路径解析与存在性探测（不 spawn、不执行），方便自检注入假文件系统；
 * 真正执行计划在各平台 runner 里。找不到时如实返回 `available: false`，
 * 受管要求强制时由调用方 fail-closed，绝不悄悄退回无隔离执行。
 *
 * @module dsc/core/security/native-helper
 */
import { accessSync, constants, statSync } from 'node:fs'
import { delimiter, dirname, isAbsolute, join } from 'node:path'

export type NativeHelperKind = 'bubblewrap' | 'sandbox-exec' | 'windows-mxc'

export interface NativeHelperSpec {
  kind: NativeHelperKind
  platform: NodeJS.Platform
  /** 首选可执行文件（PATH 命令名或绝对路径）。 */
  executable: string
  /** 候选列表（按优先级）。 */
  candidates: string[]
  available: boolean
  detail: string
}

export interface NativeHelperLookupOptions {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  dscHome?: string
  /** 自检注入：判断路径是否是可执行文件。 */
  isExecutable?: (path: string, platform: NodeJS.Platform) => boolean
  /** 自检注入：把 PATH 命令名解析成绝对路径；返回 null = 没找到。 */
  findInPath?: (name: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv) => string | null
}

const HELPER_BASENAME = 'dsc-sandbox-helper'

function executableExtensions(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
  if (platform !== 'win32') return ['']
  const raw = env['PATHEXT'] ?? '.EXE;.CMD;.BAT;.COM'
  return raw.split(';').map((item) => item.trim().toLowerCase()).filter((item) => item !== '')
}

function defaultIsExecutable(path: string, platform: NodeJS.Platform): boolean {
  try {
    const info = statSync(path)
    if (!info.isFile()) return false
    if (platform === 'win32') return true
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

function defaultFindInPath(name: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string | null {
  if (isAbsolute(name)) return defaultIsExecutable(name, platform) ? name : null
  const pathValue = env['PATH'] ?? env['Path'] ?? ''
  const dirs = pathValue.split(delimiter).filter((dir) => dir.trim() !== '')
  const exts = executableExtensions(platform, env)
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = join(dir, platform === 'win32' && !name.toLowerCase().endsWith(ext) ? `${name}${ext}` : name)
      if (defaultIsExecutable(candidate, platform)) return candidate
    }
  }
  return null
}

/** 原生 helper 候选路径（可执行文件由用户/安装器放到这里，未随仓库二进制分发）。 */
export function nativeHelperCandidates(options: { dscHome?: string; platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv } = {}): string[] {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const dscHome = options.dscHome ?? env['DSC_HOME'] ?? ''
  const ext = platform === 'win32' ? '.exe' : ''
  const out: string[] = []
  const override = env['DSC_SANDBOX_HELPER']?.trim()
  if (override !== undefined && override !== '') out.push(override)
  if (dscHome !== '') out.push(join(dscHome, 'bin', `${HELPER_BASENAME}${ext}`))
  // 可信安装目录兜底；绝不搜索当前工作区（项目可被不可信输入影响，放一个同名 helper 即获宿主执行）。
  out.push(join(dirname(process.execPath), 'bin', `${HELPER_BASENAME}${ext}`))
  return [...new Set(out)]
}

/** 探测某平台的原生 helper（bubblewrap / sandbox-exec / windows-mxc）。 */
export function resolveNativeHelper(kind: NativeHelperKind, options: NativeHelperLookupOptions = {}): NativeHelperSpec {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const isExecutable = options.isExecutable ?? defaultIsExecutable
  const findInPath = options.findInPath ?? defaultFindInPath
  const dscHome = options.dscHome ?? env['DSC_HOME'] ?? ''
  const candidates: string[] = []

  if (kind === 'bubblewrap') {
    candidates.push(env['DSC_BWRAP']?.trim() || 'bwrap')
    candidates.push('/usr/bin/bwrap', '/bin/bwrap')
  } else if (kind === 'sandbox-exec') {
    candidates.push('/usr/bin/sandbox-exec')
  } else {
    candidates.push(...nativeHelperCandidates({ dscHome, platform, env }))
  }

  let executable = ''
  for (const candidate of candidates) {
    if (candidate === '') continue
    const resolved = isAbsolute(candidate)
      ? (isExecutable(candidate, platform) ? candidate : null)
      : findInPath(candidate, platform, env)
    if (resolved !== null) {
      executable = resolved
      break
    }
  }

  if (executable === '') {
    const label = kind === 'bubblewrap' ? 'bubblewrap（bwrap）' : kind === 'sandbox-exec' ? 'Seatbelt（sandbox-exec）' : 'Windows MXC helper'
    return {
      kind,
      platform,
      executable: candidates[0] ?? '',
      candidates,
      available: false,
      detail: `没找到 ${label}；候选：${candidates.join('、') || '（空）'}`,
    }
  }
  return {
    kind,
    platform,
    executable,
    candidates,
    available: true,
    detail: `找到 ${kind}：${executable}`,
  }
}

/** 本机最小原生 helper 是否就位（受管模式下要求真隔离时用）。 */
export function resolveNativeHelperBinary(options: NativeHelperLookupOptions = {}): { available: boolean; path: string; detail: string } {
  const env = options.env ?? process.env
  const isExecutable = options.isExecutable ?? defaultIsExecutable
  const platform = options.platform ?? process.platform
  const candidates = nativeHelperCandidates({ ...options, env, platform })
  for (const candidate of candidates) {
    if (isExecutable(candidate, platform)) {
      return { available: true, path: candidate, detail: `找到原生沙箱 helper：${candidate}` }
    }
  }
  return { available: false, path: '', detail: `未找到原生沙箱 helper；候选：${candidates.join('、') || '（空）'}` }
}

