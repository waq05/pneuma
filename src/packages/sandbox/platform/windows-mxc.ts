/**
 * Windows MXC 原生 helper 后端（P4）：只走随安装分发的原生 helper，**没有 AppContainer 兜底**。
 * helper 缺失（启动时或运行期）按 fail-closed 处理：运行期直接抛错拒绝执行，绝不落回宿主直跑。
 *
 * helper 协议：
 *   helper --platform win32 --mode <read-only|workspace-write> --cwd <cwd>
 *          --network <on|off> --allow-write <path>... --read-only <path>... --deny-write <path>...
 *          -- <原命令 file> <args...>
 *
 * @module dsc/packages/sandbox/platform/windows-mxc
 */
import { mkdirSync } from 'node:fs'
import type { CommandRunner, SpawnPlan } from '@pneuma/runtime/core/tools/command-runner.js'
import { resolveNativeHelperBinary } from '@pneuma/runtime/core/security/native-helper.js'
import { protectedPlatformPaths, resolveEffectivePolicy, type PlatformRunnerOptions } from './common.js'

export interface WindowsMxcProbe {
  available: boolean
  executable: string
  detail: string
}

export interface WindowsMxcRunnerOptions extends PlatformRunnerOptions {
  helper?: () => { available: boolean; path: string; detail: string }
}

export function probeWindowsMxcHelper(options: { dscHome?: string; env?: NodeJS.ProcessEnv } = {}): WindowsMxcProbe {
  const found = resolveNativeHelperBinary(options)
  return { available: found.available, executable: found.path, detail: found.detail }
}

export interface WindowsMxcInvocation {
  file: string
  args: string[]
}

export function buildWindowsMxcInvocation(
  current: Pick<SpawnPlan, 'file' | 'args'>,
  options: {
    helper: string
    mode: 'read-only' | 'workspace-write'
    cwd: string
    networkAccess: boolean
    writableRoots: readonly string[]
    readOnlySubpaths: readonly string[]
    protectedPaths?: readonly string[]
  },
): WindowsMxcInvocation {
  return {
    file: options.helper,
    args: [
      '--platform', 'win32',
      '--mode', options.mode,
      '--cwd', options.cwd,
      '--network', options.networkAccess ? 'on' : 'off',
      ...options.writableRoots.flatMap((root) => ['--allow-write', root]),
      ...options.readOnlySubpaths.flatMap((path) => ['--read-only', path]),
      ...(options.protectedPaths ?? []).flatMap((path) => ['--deny-write', path]),
      '--',
      current.file,
      ...current.args,
    ],
  }
}

export function createWindowsMxcRunner(options: WindowsMxcRunnerOptions): CommandRunner & {
  describe(): string
  readonly available: boolean
  readonly nativeReady: boolean
} {
  const helperProbe =
    options.helper ??
    (() =>
      resolveNativeHelperBinary({
        dscHome: options.dscHome,
        env: process.env,
      }))
  let detail = ''
  const runner: CommandRunner = {
    id: 'sandbox-windows-mxc',
    order: 20,
    plan(run, current): SpawnPlan | null {
      const effective = resolveEffectivePolicy(options, run)
      if (effective.mode === 'danger-full-access') return null
      if (process.platform !== 'win32' && options.helper === undefined) {
        throw new Error('Windows MXC 后端只能在 Windows 上运行')
      }
      const helper = helperProbe()
      if (!helper.available) {
        throw new Error(`Windows MXC helper 不可用（不做 AppContainer 兜底），拒绝在无沙箱状态下执行：${helper.detail}`)
      }
      if (effective.workspaceWrite) {
        try {
          mkdirSync(effective.tmpDir, { recursive: true })
        } catch {
          // 由 helper / 命令报真实错误
        }
      }
      const protectedPaths = protectedPlatformPaths(effective.writableRoots, options.dscHome)
      const invocation = buildWindowsMxcInvocation(current, {
        helper: helper.path,
        mode: effective.mode,
        cwd: run.cwd,
        networkAccess: effective.networkAccess,
        writableRoots: effective.writableRoots,
        readOnlySubpaths: effective.readOnlySubpaths,
        protectedPaths,
      })
      detail = `Windows MXC 原生 helper：${helper.path}（可写根 ${effective.writableRoots.length} 个，网络 ${effective.networkAccess ? '开' : '关'}）`
      return { ...current, file: invocation.file, args: invocation.args, cwd: run.cwd }
    },
  }
  return {
    ...runner,
    describe: () => detail || 'Windows MXC 后端：尚未执行过命令',
    get available() {
      return helperProbe().available
    },
    get nativeReady() {
      return helperProbe().available
    },
  }
}
