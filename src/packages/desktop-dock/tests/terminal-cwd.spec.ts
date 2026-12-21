/**
 * 工作树删除前的终端目录追踪（F-40）：`cwdAfterTerminalInput` 解析终端输入里的简单 `cd`，
 * 支持相对 / 绝对 / 引号 / `cd -` / `cd ~`，不认识的复合命令与不存在的目录保持原值。
 *
 * @module dsc/packages/desktop-dock/tests/terminal-cwd.spec
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, describe, expect, test } from 'vitest'
import { cwdAfterTerminalInput } from '../index.js'

const roots: string[] = []
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  roots.push(dir)
  return dir
}

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

describe('cwdAfterTerminalInput：终端 cd 追踪（F-40）', () => {
  const root = tempDir('dsc-term-cwd-')
  const repo = join(root, 'repo')
  const sub = join(repo, 'sub')
  const spaced = join(repo, 'my dir')
  const home = join(root, 'home')
  mkdirSync(sub, { recursive: true })
  mkdirSync(spaced, { recursive: true })
  mkdirSync(home, { recursive: true })
  writeFileSync(join(repo, 'file.txt'), 'x', 'utf8')

  test('相对路径 / 引号 / 大小写 CD / cd - / cd ~', () => {
    let state = cwdAfterTerminalInput(repo, repo, 'cd sub\n', home)
    expect(resolve(state.cwd)).toBe(resolve(sub))
    expect(resolve(state.prevCwd)).toBe(resolve(repo))

    // 普通命令 / 空格不动 cwd；Windows 下 cmd 接受大写 CD。
    state = cwdAfterTerminalInput(state.cwd, state.prevCwd, 'pwd\necho hi\n', home)
    expect(resolve(state.cwd)).toBe(resolve(sub))

    state = cwdAfterTerminalInput(state.cwd, state.prevCwd, 'CD -', home)
    expect(resolve(state.cwd)).toBe(resolve(repo))
    expect(resolve(state.prevCwd)).toBe(resolve(sub))

    state = cwdAfterTerminalInput(state.cwd, state.prevCwd, 'cd ~', home)
    expect(resolve(state.cwd)).toBe(resolve(home))

    state = cwdAfterTerminalInput(repo, repo, 'cd "my dir"\n', home)
    expect(resolve(state.cwd)).toBe(resolve(spaced))

    state = cwdAfterTerminalInput(repo, repo, "cd 'my dir'", home)
    expect(resolve(state.cwd)).toBe(resolve(spaced))

    state = cwdAfterTerminalInput(sub, repo, 'cd ..', home)
    expect(resolve(state.cwd)).toBe(resolve(repo))
  })

  test('复合命令 / 变量 / 不存在目录 / 普通文件不更新 cwd', () => {
    for (const input of [
      'cd sub && echo hi\n',
      'cd sub; ls\n',
      'cd sub | cat\n',
      'cd sub > out\n',
      'cd $HOME\n',
      'cd `pwd`\n',
      'cd no-such-dir\n',
      'cd file.txt\n',
    ]) {
      const state = cwdAfterTerminalInput(repo, repo, input, home)
      expect(resolve(state.cwd), input).toBe(resolve(repo))
      expect(resolve(state.prevCwd), input).toBe(resolve(repo))
    }
  })
})
