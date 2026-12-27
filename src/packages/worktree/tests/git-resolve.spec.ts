/**
 * `resolveCommit` 在真仓库上的三种结局：能解析、仓库没有 HEAD、起点名字不存在。
 *
 * 为什么单开一份、而不是只测 `startPointErrorText`：那个纯函数只说「该说什么」，真正决定
 * 用户看到哪一句的是这里的三步——`--quiet` 探测失败后**不带 --quiet 再问一次**、查
 * `symbolic-ref --short HEAD`、再把两者拼成一句话。2026-12-14 的用户现场正是第二种：
 * 会话目录是个 clone 半途失败的仓库（HEAD 停在 `refs/heads/.invalid`），界面只给了一句
 * 「解析不到起点：HEAD」，用户不知道该提交还是该换目录。
 *
 * 本机必须真有 git（与 `@pneuma/git` 的包级测试同一前提）。
 *
 * @module dsc/plugins/worktree/tests/git-resolve
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, expect, test } from 'vitest'
import { resolveCommit, WorktreeGitError } from '../git.js'

/** 每个用例建的临时目录，收尾统一删。 */
const roots: string[] = []

function gitIn(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

function tempRoot(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  roots.push(dir)
  return dir
}

/** 已 init、一次提交都没有的仓库。 */
function emptyRepo(prefix: string): string {
  const root = tempRoot(prefix)
  gitIn(root, ['init', '-q'])
  return root
}

/** 有初始提交的仓库，返回提交 SHA。 */
function committedRepo(prefix: string): { root: string; sha: string } {
  const root = emptyRepo(prefix)
  gitIn(root, ['-c', 'user.name=wt-spec', '-c', 'user.email=wt-spec@example.com', 'commit', '-q', '--allow-empty', '-m', 'init'])
  return { root, sha: gitIn(root, ['rev-parse', 'HEAD']).trim() }
}

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

test('有提交的仓库：起点就是 HEAD 那个提交', async () => {
  const { root, sha } = committedRepo('dsc-wt-resolve-ok-')
  expect(await resolveCommit(root)).toBe(sha)
})

test('刚 init 的空仓库：说清「一个提交都没有」，不把人埋进 git 行话', async () => {
  const root = emptyRepo('dsc-wt-resolve-unborn-')
  const error = await resolveCommit(root).catch((reason: unknown) => reason)
  expect(error).toBeInstanceOf(WorktreeGitError)
  const text = (error as Error).message
  expect(text).toContain('解析不到起点：HEAD')
  expect(text).toContain('一个提交都没有')
  // 分支名要点出来（这套用例跑的 git init 默认分支名可能是 master 或 main）。
  expect(text).toMatch(/HEAD 指向 (master|main)/)
  expect(text).not.toContain('Needed a single revision')
})

test('clone 半途失败（HEAD 停在 refs/heads/.invalid）：说清是 clone / fetch 没跑完', async () => {
  const root = emptyRepo('dsc-wt-resolve-broken-')
  writeFileSync(join(root, '.git', 'HEAD'), 'ref: refs/heads/.invalid\n')
  // 前提自立：这确实是「HEAD 指不到任何分支」那种坏法，不是用例自己造歪了。
  expect(readFileSync(join(root, '.git', 'HEAD'), 'utf8')).toContain('.invalid')

  const error = await resolveCommit(root).catch((reason: unknown) => reason)
  expect(error).toBeInstanceOf(WorktreeGitError)
  expect((error as Error).message).toContain('clone / fetch 没跑完')
  expect((error as Error).message).toContain('换到真正的仓库目录')
})

test('起点名字不存在：分类是 invalid-start-ref，话里点出那个名字', async () => {
  const { root } = committedRepo('dsc-wt-resolve-badref-')
  const error = await resolveCommit(root, 'no-such-ref-xyz').catch((reason: unknown) => reason)
  expect(error).toBeInstanceOf(WorktreeGitError)
  expect((error as WorktreeGitError).code).toBe('invalid-start-ref')
  expect((error as Error).message).toContain('解析不到起点：no-such-ref-xyz')
})
