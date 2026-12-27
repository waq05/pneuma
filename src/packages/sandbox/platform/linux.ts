/**
 * Linux 沙箱后端（P4）：bubblewrap（bwrap）+ PID/网络/文件系统命名空间；
 * 有可信原生 helper（`dsc-sandbox-helper`）时由它补 Landlock/seccomp 外层，否则仅 bwrap。
 *
 * 运行期探测失败（bwrap/helper 消失）直接抛错拒绝执行，绝不返回 null 落回宿主直跑；
 * 会话档位/可写根/受保护路径由插件按本次命令的会话解析后通过 `effective` 传入。
 *
 * @module dsc/packages/sandbox/platform/linux
 */
import { mkdirSync } from 'node:fs'
import type { CommandRunner, SpawnPlan } from '@pneuma/runtime/core/tools/command-runner.js'
import { resolveNativeHelper, resolveNativeHelperBinary } from '@pneuma/runtime/core/security/native-helper.js'
import { protectedPlatformPaths, resolveEffectivePolicy, type PlatformRunnerOptions } from './common.js'

export interface BubblewrapProbe {
  available: boolean
  executable: string
  detail: string
}

export interface LinuxSandboxRunnerOptions extends PlatformRunnerOptions {
  probe?: () => BubblewrapProbe
  helper?: () => { available: boolean; path: string; detail: string }
}

export interface LinuxInvocation {
  file: string
  args: string[]
  detail: string
  usedHelper: boolean
}

export function probeLinuxBubblewrap(): BubblewrapProbe {
  const spec = resolveNativeHelper('bubblewrap')
  return { available: spec.available, executable: spec.executable, detail: spec.detail }
}

export function buildBubblewrapArgs(input: {
  cwd: string
  writableRoots: readonly string[]
  readOnlySubpaths: readonly string[]
  protectedPaths?: readonly string[]
  networkAccess: boolean
  workspaceWrite: boolean
  unshareUser?: boolean
}): string[] {
  const args: string[] = ['--die-with-parent', '--new-session', '--unshare-pid', '--unshare-uts', '--unshare-ipc']
  if (input.unshareUser === true) args.push('--unshare-user')
  if (input.networkAccess) args.push('--share-net')
  else args.push('--unshare-net')
  args.push('--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc')
  if (input.workspaceWrite) {
    for (const root of input.writableRoots) args.push('--bind', root, root)
    // 受保护路径在可写根绑定之后叠只读，覆盖 `.git`、`.env`、dsc 控制文件等。
    for (const path of input.protectedPaths ?? []) args.push('--ro-bind', path, path)
    for (const sub of input.readOnlySubpaths) args.push('--ro-bind', sub, sub)
  }
  args.push('--chdir', input.cwd, '--')
  return args
}

export function buildLinuxInvocation(
  current: Pick<SpawnPlan, 'file' | 'args'>,
  options: {
    cwd: string
    workspaceWrite: boolean
    writableRoots: readonly string[]
    readOnlySubpaths: readonly string[]
    protectedPaths?: readonly string[]
    networkAccess: boolean
    bwrap: string
    helperPath?: string
  },
): LinuxInvocation {
  const readOnlyAll = [...new Set([...(options.readOnlySubpaths ?? []), ...(options.protectedPaths ?? [])])]
  if (options.helperPath !== undefined && options.helperPath !== '') {
    const args = [
      '--linux-bwrap',
      '--bwrap', options.bwrap,
      '--mode', options.workspaceWrite ? 'workspace-write' : 'read-only',
      '--cwd', options.cwd,
      '--network', options.networkAccess ? 'on' : 'off',
      ...options.writableRoots.flatMap((root) => ['--allow-write', root]),
      ...readOnlyAll.flatMap((path) => ['--read-only', path]),
      '--',
      current.file,
      ...current.args,
    ]
    return {
      file: options.helperPath,
      args,
      detail: `Linux 沙箱：原生 helper（Landlock/seccomp）+ bwrap（${options.helperPath}）`,
      usedHelper: true,
    }
  }
  const args = [
    ...buildBubblewrapArgs({
      cwd: options.cwd,
      writableRoots: options.writableRoots,
      readOnlySubpaths: options.readOnlySubpaths,
      protectedPaths: options.protectedPaths,
      networkAccess: options.networkAccess,
      workspaceWrite: options.workspaceWrite,
      unshareUser: typeof process.getuid === 'function' && process.getuid() !== 0,
    }),
    current.file,
    ...current.args,
  ]
  return {
    file: options.bwrap,
    args,
    detail: `Linux 沙箱：bubblewrap（${options.bwrap}；PID/网络/文件系统命名空间）`,
    usedHelper: false,
  }
}

export function createLinuxBubblewrapRunner(options: LinuxSandboxRunnerOptions): CommandRunner & {
  describe(): string
  readonly usedHelper: boolean
  readonly nativeReady: boolean
} {
  const probe = options.probe ?? probeLinuxBubblewrap
  const helperProbe =
    options.helper ??
    (() =>
      resolveNativeHelperBinary({
        dscHome: options.dscHome,
        env: process.env,
      }))
  let usedHelper = false
  let detail = ''
  const runner: CommandRunner = {
    id: 'sandbox-linux-bubblewrap',
    order: 20,
    plan(run, current): SpawnPlan | null {
      const effective = resolveEffectivePolicy(options, run)
      // 显式 danger-full-access 会话不套沙箱（与策略层一致）。
      if (effective.mode === 'danger-full-access') return null
      const bwrap = probe()
      if (!bwrap.available) {
        throw new Error(`Linux 沙箱后端不可用，拒绝在无沙箱状态下执行：${bwrap.detail}`)
      }
      if (effective.workspaceWrite) {
        try {
          mkdirSync(effective.tmpDir, { recursive: true })
        } catch {
          // 临时目录建不出来由 bwrap 报真实错误
        }
      }
      const protectedPaths = protectedPlatformPaths(effective.writableRoots, options.dscHome)
      const helper = helperProbe()
      const helperPath = helper.available ? helper.path : undefined
      const invocation = buildLinuxInvocation(current, {
        cwd: run.cwd,
        workspaceWrite: effective.workspaceWrite,
        writableRoots: effective.writableRoots,
        readOnlySubpaths: effective.readOnlySubpaths,
        protectedPaths,
        networkAccess: effective.networkAccess,
        bwrap: bwrap.executable,
        ...(helperPath === undefined ? {} : { helperPath }),
      })
      usedHelper = invocation.usedHelper
      detail = invocation.detail
      return { ...current, file: invocation.file, args: invocation.args, cwd: run.cwd }
    },
  }
  return {
    ...runner,
    describe: () => detail || 'Linux 沙箱（bubblewrap）：尚未执行过命令',
    get usedHelper() {
      return usedHelper
    },
    get nativeReady() {
      return helperProbe().available
    },
  }
}
