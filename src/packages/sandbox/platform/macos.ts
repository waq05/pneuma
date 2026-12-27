/**
 * macOS Seatbelt 后端（P4）：用系统自带 `/usr/bin/sandbox-exec -p <profile>` 跑命令。
 * 受保护路径（.git/.ssh/.env/凭据/dsc 控制文件）在 profile 里显式 deny 写。
 *
 * @module dsc/packages/sandbox/platform/macos
 */
import { mkdirSync } from 'node:fs'
import type { CommandRunner, SpawnPlan } from '@pneuma/runtime/core/tools/command-runner.js'
import { resolveNativeHelper } from '@pneuma/runtime/core/security/native-helper.js'
import { protectedPlatformPaths, resolveEffectivePolicy, type PlatformRunnerOptions } from './common.js'

export interface SeatbeltProbe {
  available: boolean
  executable: string
  detail: string
}

export interface MacSeatbeltRunnerOptions extends PlatformRunnerOptions {
  probe?: () => SeatbeltProbe
  protectedSubpaths?: readonly string[]
}

export function probeSeatbelt(): SeatbeltProbe {
  const spec = resolveNativeHelper('sandbox-exec')
  return { available: spec.available, executable: spec.executable, detail: spec.detail }
}

function seatbeltString(value: string): string {
  return JSON.stringify(value.replace(/\\/g, '/'))
}

export function buildSeatbeltProfile(input: {
  cwd: string
  workspaceWrite: boolean
  writableRoots: readonly string[]
  readOnlySubpaths: readonly string[]
  protectedPaths?: readonly string[]
  networkAccess: boolean
  protectedSubpaths?: readonly string[]
}): string {
  const lines: string[] = ['(version 1)', '(deny default)']
  lines.push('(allow process*)', '(allow sysctl-read)', '(allow mach-lookup)')
  lines.push('(allow file-read*)')
  if (input.workspaceWrite) {
    lines.push('(allow file-write*')
    for (const root of input.writableRoots) lines.push(`    (subpath ${seatbeltString(root)})`)
    lines.push(')')
    for (const sub of input.readOnlySubpaths) {
      lines.push(`(deny file-write* (subpath ${seatbeltString(sub)}))`)
    }
    for (const sub of input.protectedSubpaths ?? ['.git', '.agents', '.codex', '.aws', '.ssh']) {
      const path = `${input.cwd.replace(/\\/g, '/')}/${sub.replace(/^\/+|\/+$/g, '')}`
      lines.push(`(deny file-write* (subpath ${seatbeltString(path)}))`)
    }
    for (const path of input.protectedPaths ?? []) {
      lines.push(`(deny file-write* (subpath ${seatbeltString(path)}))`)
    }
  }
  if (input.networkAccess) lines.push('(allow network*)')
  else lines.push('(deny network*)')
  return lines.join('\n')
}

export function buildSeatbeltInvocation(
  current: Pick<SpawnPlan, 'file' | 'args'>,
  options: { profile: string; executable: string },
): { file: string; args: string[] } {
  return {
    file: options.executable,
    args: ['-p', options.profile, '--', current.file, ...current.args],
  }
}

export function createMacSeatbeltRunner(options: MacSeatbeltRunnerOptions): CommandRunner & {
  describe(): string
} {
  const probe = options.probe ?? probeSeatbelt
  let detail = ''
  const runner: CommandRunner = {
    id: 'sandbox-macos-seatbelt',
    order: 20,
    plan(run, current): SpawnPlan | null {
      const effective = resolveEffectivePolicy(options, run)
      if (effective.mode === 'danger-full-access') return null
      const seatbelt = probe()
      if (!seatbelt.available) {
        throw new Error(`macOS Seatbelt 后端不可用，拒绝在无沙箱状态下执行：${seatbelt.detail}`)
      }
      if (effective.workspaceWrite) {
        try {
          mkdirSync(effective.tmpDir, { recursive: true })
        } catch {
          // 由进程自己报真实错误
        }
      }
      const protectedPaths = protectedPlatformPaths(effective.writableRoots, options.dscHome)
      const profile = buildSeatbeltProfile({
        cwd: run.cwd,
        workspaceWrite: effective.workspaceWrite,
        writableRoots: effective.writableRoots,
        readOnlySubpaths: effective.readOnlySubpaths,
        protectedPaths,
        networkAccess: effective.networkAccess,
        protectedSubpaths: options.protectedSubpaths,
      })
      const invocation = buildSeatbeltInvocation(current, { profile, executable: seatbelt.executable })
      detail = `macOS 沙箱：Seatbelt（${seatbelt.executable}；可写根 ${effective.writableRoots.length} 个，网络 ${effective.networkAccess ? '开' : '关'}）`
      return { ...current, file: invocation.file, args: invocation.args, cwd: run.cwd }
    },
  }
  return {
    ...runner,
    describe: () => detail || 'macOS 沙箱（Seatbelt）：尚未执行过命令',
  }
}
