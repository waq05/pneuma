/**
 * TUI 本地命令 spec 表：名字唯一、带中文短名与说明、与内置命令表不冲突。
 *
 * 这些 spec 由 tui 插件注册进 commands 服务后才会出现在补全 / `/help` / 前缀展开里；
 * 这里钉住表本身，避免 App 里新增了本地命令却漏进表（或撞内置名）。
 *
 * @module dsc/packages/tui/app/local-commands.spec
 */
import { describe, expect, test } from 'vitest'
import { BUILT_IN_COMMANDS } from '@pneuma/commands-core/commands-completion.js'
import { TUI_LOCAL_COMMANDS } from '../local-commands.js'

describe('TUI_LOCAL_COMMANDS', () => {
  test('覆盖所有 TUI 本地命令且名字唯一', () => {
    const names = TUI_LOCAL_COMMANDS.map((spec) => spec.name)
    expect(new Set(names).size).toBe(names.length)
    expect(names).toEqual([
      'theme',
      'keymap',
      'statusline',
      'side',
      'worktree',
      'title',
      'fold',
      'bidi',
      'mouse',
      'copyonselect',
      'scroll',
      'notify',
      'image',
      'pointer',
      'vim',
    ])
  })

  test('每条都有中文短名和说明，不与内置命令撞名，也不进桌面壳菜单', () => {
    const builtin = new Set(BUILT_IN_COMMANDS.map((spec) => spec.name))
    for (const spec of TUI_LOCAL_COMMANDS) {
      expect(spec.label, spec.name).toBeTruthy()
      expect(spec.description, spec.name).toBeTruthy()
      expect(builtin.has(spec.name), `${spec.name} 与内置命令撞名`).toBe(false)
      expect(spec.shell, `${spec.name} 不该标 shell`).toBeUndefined()
    }
  })
})
