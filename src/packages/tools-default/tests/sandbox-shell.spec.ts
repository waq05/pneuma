/**
 * 沙箱档位下 bash 工具的**说明**必须与**实际执行器**同源（2026-12-02 报障）。
 *
 * 为什么非钉不可：模型看说明写命令。说明写「Git Bash」而实际交给 PowerShell 时，
 * 它会写 `ls -la`、`cd /d/dsc`，两条路都白跑——比「起不来」更难查。
 * 这一份只断言说明里的终端名，起进程的判定在 `core/terminal-env-sandbox.spec.ts`。
 *
 * @module @pneuma/tools-default/tests/sandbox-shell.spec
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, test } from 'vitest'

const HOME = mkdtempSync(join(tmpdir(), 'dsc-tools-sandbox-shell-'))
process.env['DSC_HOME'] = HOME

type Registry = typeof import('@pneuma/runtime/core/plugin-registry.js')
type Bash = typeof import('../bash.js')
let registry: Registry
let bash: Bash

const win = process.platform === 'win32'

beforeAll(async () => {
  registry = await import('@pneuma/runtime/core/plugin-registry.js')
  bash = await import('../bash.js')
})

afterAll(() => {
  delete process.env['DSC_HOME']
  rmSync(HOME, { recursive: true, force: true, maxRetries: 5 })
})

test('选了 Git Bash、沙箱开着：说明改成 PowerShell，模型才会写 PowerShell 语法', () => {
  registry.writePluginConfig('tools-default', { bashShell: 'gitbash' })
  registry.writePluginConfig('sandbox', { mode: 'workspace-write' })
  registry.writePluginEnabled('sandbox', true)
  const tool = bash.createBashTool()
  if (win) {
    expect(tool.description).toContain('执行 PowerShell 命令')
    expect(tool.description).not.toContain('执行 Git Bash 命令')
  } else {
    // 非 Windows 上「沙箱会不会包命令」这条判据不成立，一律按用户选的来。
    expect(tool.description).toContain('执行 Git Bash 命令')
  }
})

test('沙箱切到 danger-full-access：说明回到 Git Bash', () => {
  registry.writePluginConfig('tools-default', { bashShell: 'gitbash' })
  registry.writePluginConfig('sandbox', { mode: 'danger-full-access' })
  expect(bash.createBashTool().description).toContain('执行 Git Bash 命令')
})
