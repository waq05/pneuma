/**
 * 平台沙箱后端（P4）：Linux bwrap / macOS Seatbelt / Windows MXC helper 的纯参数构造、
 * 原生 helper 发现与 runner 换执行体。自检不依赖本机真装 bwrap/sandbox-exec/helper。
 *
 * @module dsc/packages/sandbox/tests/platform
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { resolveNativeHelper, resolveNativeHelperBinary } from '../../../core/security/native-helper.js'
import { buildBubblewrapArgs, buildLinuxInvocation, createLinuxBubblewrapRunner } from '../platform/linux.js'
import { buildSeatbeltProfile, createMacSeatbeltRunner } from '../platform/macos.js'
import {
  buildWindowsMxcInvocation,
  createWindowsMxcRunner,
  probeWindowsMxcHelper,
} from '../platform/windows-mxc.js'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('resolveNativeHelper / resolveNativeHelperBinary', () => {
  test('bwrap 与 sandbox-exec 走 PATH 探测；找不到如实 unavailable', () => {
    const bwrap = resolveNativeHelper('bubblewrap', {
      platform: 'linux',
      env: { PATH: '/usr/bin' },
      findInPath: (name) => (name === 'bwrap' ? '/usr/bin/bwrap' : null),
    })
    expect(bwrap).toMatchObject({ available: true, executable: '/usr/bin/bwrap' })
    const missing = resolveNativeHelper('sandbox-exec', {
      platform: 'darwin',
      env: {},
      isExecutable: () => false,
    })
    expect(missing.available).toBe(false)
    expect(missing.detail).toContain('没找到')
  })

  test('原生 helper 按 env 覆盖 / dscHome/bin 候选解析（Windows 带 .exe）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsc-helper-'))
    dirs.push(dir)
    const linuxHelper = join(dir, 'bin', 'dsc-sandbox-helper')
    const found = resolveNativeHelperBinary({
      platform: 'linux',
      dscHome: dir,
      env: { DSC_HOME: dir },
      isExecutable: (path) => path === linuxHelper,
    })
    expect(found).toMatchObject({ available: true, path: linuxHelper })
    const winHelper = join(dir, 'bin', 'dsc-sandbox-helper.exe')
    const win = resolveNativeHelperBinary({
      platform: 'win32',
      dscHome: dir,
      env: { DSC_HOME: dir, DSC_SANDBOX_HELPER: winHelper },
      isExecutable: (path) => path === winHelper,
    })
    expect(win).toMatchObject({ available: true, path: winHelper })
  })
})

describe('Linux bubblewrap', () => {
  test('buildBubblewrapArgs 按模式/网络生成隔离参数', () => {
    const rw = buildBubblewrapArgs({
      cwd: '/work',
      writableRoots: ['/work', '/tmp/sbx'],
      readOnlySubpaths: ['/work/generated'],
      networkAccess: false,
      workspaceWrite: true,
    })
    expect(rw).toContain('--unshare-net')
    expect(rw).toContain('--unshare-pid')
    expect(rw).toContain('--bind')
    expect(rw).toContain('/work/generated')
    expect(rw).toContain('--chdir')
    expect(rw.filter((item) => item === '--bind')).toHaveLength(2)
    const ro = buildBubblewrapArgs({
      cwd: '/work',
      writableRoots: ['/work'],
      readOnlySubpaths: [],
      networkAccess: true,
      workspaceWrite: false,
    })
    expect(ro).toContain('--share-net')
    expect(ro).not.toContain('--bind')
  })

  test('有原生 helper 时走 helper 协议，否则直接 bwrap', () => {
    const current = { file: 'sh', args: ['-c', 'echo hi'] }
    const helper = buildLinuxInvocation(current, {
      cwd: '/work',
      workspaceWrite: true,
      writableRoots: ['/work'],
      readOnlySubpaths: ['/work/.git'],
      networkAccess: false,
      bwrap: '/usr/bin/bwrap',
      helperPath: '/opt/dsc-sandbox-helper',
    })
    expect(helper).toMatchObject({ file: '/opt/dsc-sandbox-helper', usedHelper: true })
    expect(helper.args.slice(0, 3)).toEqual(['--linux-bwrap', '--bwrap', '/usr/bin/bwrap'])
    expect(helper.args).toEqual(expect.arrayContaining(['--allow-write', '/work', '--read-only', '/work/.git', '--', 'sh', '-c', 'echo hi']))
    const direct = buildLinuxInvocation(current, {
      cwd: '/work',
      workspaceWrite: false,
      writableRoots: [],
      readOnlySubpaths: [],
      networkAccess: true,
      bwrap: '/usr/bin/bwrap',
    })
    expect(direct).toMatchObject({ file: '/usr/bin/bwrap', usedHelper: false })
    expect(direct.args.at(-3)).toBe('sh')
  })

  test('runner 按探测结果换执行体；运行期不可用抛错拒绝而非落回宿主', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsc-linux-'))
    dirs.push(dir)
    const run = { command: 'echo hi', cwd: dir, timeoutMs: 1000, signal: new AbortController().signal }
    const base = { file: 'sh', args: ['-c', 'echo hi'], env: {}, cwd: dir }
    const runner = createLinuxBubblewrapRunner({
      mode: () => 'workspace-write',
      networkAccess: () => false,
      dscHome: dir,
      probe: () => ({ available: true, executable: '/usr/bin/bwrap', detail: 'ok' }),
      helper: () => ({ available: false, path: '', detail: 'no helper' }),
    })
    const planned = await runner.plan(run, base)
    expect(planned?.file).toBe('/usr/bin/bwrap')
    expect(planned?.args).toContain('--bind')
    const missing = createLinuxBubblewrapRunner({
      mode: () => 'read-only',
      networkAccess: () => true,
      dscHome: dir,
      probe: () => ({ available: false, executable: 'bwrap', detail: 'missing' }),
      helper: () => ({ available: false, path: '', detail: '' }),
    })
    expect(() => missing.plan(run, base)).toThrow(/拒绝在无沙箱状态下执行/)
  })

  test('runner 传入受保护路径并授予只读，且 danger-full-access 显式跳过', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsc-linux-protected-'))
    dirs.push(dir)
    const work = join(dir, 'work')
    mkdirSync(join(work, '.git'), { recursive: true })
    mkdirSync(join(dir, 'security.json'), { recursive: true }) // 存在即可，用于验证 dscHome 控制路径进入列表
    const runner = createLinuxBubblewrapRunner({
      mode: () => 'workspace-write',
      networkAccess: () => false,
      dscHome: dir,
      probe: () => ({ available: true, executable: '/usr/bin/bwrap', detail: 'ok' }),
      helper: () => ({ available: false, path: '', detail: '' }),
    })
    const run = { command: 'echo hi', cwd: work, timeoutMs: 1000, signal: new AbortController().signal }
    const planned = await runner.plan(run, { file: 'sh', args: ['-c', 'echo hi'], env: {}, cwd: work })
    expect(planned?.args).toEqual(expect.arrayContaining(['--ro-bind', join(work, '.git'), join(work, '.git')]))
    expect(planned?.args).toEqual(expect.arrayContaining(['--ro-bind', join(dir, 'security.json'), join(dir, 'security.json')]))
    const danger = createLinuxBubblewrapRunner({
      effective: () => ({ mode: 'danger-full-access', networkAccess: true }),
      networkAccess: () => true,
      dscHome: dir,
      probe: () => ({ available: false, executable: 'bwrap', detail: 'missing' }),
      helper: () => ({ available: false, path: '', detail: '' }),
    })
    expect(await danger.plan(run, { file: 'sh', args: ['-c', 'echo hi'], env: {}, cwd: work })).toBeNull()
  })
})

describe('macOS Seatbelt', () => {
  test('profile 写清 deny default、可写根、受保护路径与网络策略', () => {
    const profile = buildSeatbeltProfile({
      cwd: '/Users/me/work',
      workspaceWrite: true,
      writableRoots: ['/Users/me/work', '/tmp/sbx'],
      readOnlySubpaths: ['/Users/me/work/generated'],
      networkAccess: false,
    })
    expect(profile).toContain('(deny default)')
    expect(profile).toContain('(allow file-write*')
    expect(profile).toContain('"/Users/me/work"')
    expect(profile).toContain('(deny file-write* (subpath "/Users/me/work/.git"))')
    expect(profile).toContain('(deny file-write* (subpath "/Users/me/work/generated"))')
    expect(profile).toContain('(deny network*)')
    const netOn = buildSeatbeltProfile({
      cwd: '/w',
      workspaceWrite: false,
      writableRoots: [],
      readOnlySubpaths: [],
      networkAccess: true,
    })
    expect(netOn).toContain('(allow network*)')
    expect(netOn).not.toContain('(allow file-write*')
  })

  test('runner 用 sandbox-exec -p 包装原命令', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsc-mac-'))
    dirs.push(dir)
    const runner = createMacSeatbeltRunner({
      mode: () => 'workspace-write',
      networkAccess: () => true,
      dscHome: dir,
      probe: () => ({ available: true, executable: '/usr/bin/sandbox-exec', detail: 'ok' }),
    })
    const plan = await runner.plan(
      { command: 'ls', cwd: dir, timeoutMs: 1000, signal: new AbortController().signal },
      { file: 'sh', args: ['-c', 'ls'], env: {}, cwd: dir },
    )
    expect(plan?.file).toBe('/usr/bin/sandbox-exec')
    expect(plan?.args.slice(0, 2)).toEqual(['-p', expect.stringContaining('(version 1)')])
    expect(plan?.args.slice(-4)).toEqual(['--', 'sh', '-c', 'ls'])
  })
})

describe('Windows MXC helper', () => {
  test('协议参数与无 helper 时不兜底', async () => {
    const invocation = buildWindowsMxcInvocation(
      { file: 'powershell.exe', args: ['-Command', 'dir'] },
      {
        helper: 'C:/dsc/bin/dsc-windows-sandbox-helper.exe',
        mode: 'read-only',
        cwd: 'C:/work',
        networkAccess: false,
        writableRoots: [],
        readOnlySubpaths: [],
      },
    )
    expect(invocation.file).toContain('dsc-windows-sandbox-helper.exe')
    expect(invocation.args).toEqual(expect.arrayContaining(['--platform', 'win32', '--mode', 'read-only', '--network', 'off']))
    expect(invocation.args.at(-3)).toBe('powershell.exe')

    const dir = mkdtempSync(join(tmpdir(), 'dsc-mxc-'))
    dirs.push(dir)
    const missing = createWindowsMxcRunner({
      mode: () => 'workspace-write',
      networkAccess: () => false,
      dscHome: dir,
      helper: () => ({ available: false, path: '', detail: 'missing' }),
    })
    expect(missing.available).toBe(false)
    expect(() =>
      missing.plan(
        { command: 'dir', cwd: dir, timeoutMs: 1000, signal: new AbortController().signal },
        { file: 'cmd', args: ['/c', 'dir'], env: {}, cwd: dir },
      ),
    ).toThrow(/拒绝在无沙箱状态下执行/)
    const fakeProbe = probeWindowsMxcHelper({
      dscHome: dir,
      env: { DSC_HOME: dir },
    })
    expect(fakeProbe.available).toBe(false)
  })
})
