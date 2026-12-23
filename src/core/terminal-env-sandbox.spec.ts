/**
 * 沙箱与终端选择的互斥（2026-12-02 报障：「bash 工具一直报起不来」）。
 *
 * 现场：Windows 上选了 Git Bash、沙箱档位 workspace-write，命令由受限令牌包起来跑，
 * 而 MSYS2 在写受限令牌下建不了共享内存对象（CreateFileMapping 返回 Win32 错误 5）。
 * 移除 Low 完整性降级后这一点依旧成立（根因是 WRITE_RESTRICTED，不是完整性）。
 * 修法在 `core/terminal-env.ts` 的 `executorShellChoice`：撞车时把执行器换成 PowerShell。
 *
 * 这一份只钉**选择逻辑**（不真起进程）：换不换、按哪个档位换、插件停用之后还换不换。
 * 「工具说明跟着换」由 `packages/tools-default/tests/sandbox-shell.spec.ts` 钉。
 *
 * @module dsc/core/terminal-env-sandbox.spec
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, test } from 'vitest'

const HOME = mkdtempSync(join(tmpdir(), 'dsc-terminal-sandbox-'))
process.env['DSC_HOME'] = HOME

type TerminalEnv = typeof import('./terminal-env.js')
type Registry = typeof import('./plugin-registry.js')
let env: TerminalEnv
let registry: Registry

/** 这台机器是不是 Windows：换不换执行器的判据只在 Windows 上成立。 */
const win = process.platform === 'win32'

beforeAll(async () => {
  env = await import('./terminal-env.js')
  registry = await import('./plugin-registry.js')
})

afterAll(() => {
  delete process.env['DSC_HOME']
  rmSync(HOME, { recursive: true, force: true, maxRetries: 5 })
})

test('workspace-write 档：MSYS 系（gitbash / sh）换成 PowerShell，别的原样', () => {
  registry.writePluginConfig('sandbox', { mode: 'workspace-write' })
  registry.writePluginEnabled('sandbox', true)
  const expected = win ? 'powershell' : 'gitbash'
  expect(env.executorShellChoice('gitbash')).toBe(expected)
  expect(env.executorShellChoice('sh')).toBe(win ? 'powershell' : 'sh')
  // PowerShell 家族本来就能在写受限令牌下起来（token.ts 的设计前提），一个字都不改。
  expect(env.executorShellChoice('powershell')).toBe('powershell')
  expect(env.executorShellChoice('pwsh')).toBe('pwsh')
  expect(env.executorShellChoice('wsl')).toBe('wsl')
})

test('只读档同样换：它也是受限令牌', () => {
  registry.writePluginConfig('sandbox', { mode: 'read-only' })
  expect(env.executorShellChoice('gitbash')).toBe(win ? 'powershell' : 'gitbash')
})

test('danger-full-access 不设围栏：Git Bash 原样交给它', () => {
  registry.writePluginConfig('sandbox', { mode: 'danger-full-access' })
  expect(env.executorShellChoice('gitbash')).toBe('gitbash')
  expect(env.executorShellNote('gitbash')).toBeNull()
})

test('沙箱插件停用 = 没人包命令 = 不换', () => {
  registry.writePluginConfig('sandbox', { mode: 'workspace-write' })
  registry.writePluginEnabled('sandbox', false)
  expect(env.executorShellChoice('gitbash')).toBe('gitbash')
  expect(env.executorShellNote('gitbash')).toBeNull()
})

test('真换过才给提示句，且提示里写清怎么换回去', () => {
  registry.writePluginConfig('sandbox', { mode: 'workspace-write' })
  registry.writePluginEnabled('sandbox', true)
  const note = env.executorShellNote('gitbash')
  if (!win) {
    expect(note).toBeNull()
    return
  }
  expect(note).toContain('PowerShell')
  expect(note).toContain('danger-full-access')
  // 没换执行的（PowerShell 家族）不该冒这句提示。
  expect(env.executorShellNote('pwsh')).toBeNull()
})
