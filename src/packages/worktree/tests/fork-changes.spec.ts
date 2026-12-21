/**
 * 工作树的 git 侧新增能力（真 git 仓库，临时目录）：
 *   - `resolveSourceRepo` 在 linked worktree 里把源仓库归到主仓库（不认成工作树自己）；
 *   - `resolveWorktreeSource` 在源仓库被删掉后仍能从 `.git` 文件反推出原仓库；
 *   - `readWorktreeChanges` / `applyWorktreeChanges` 把暂存 / 未暂存 / 未跟踪三样改动
 *     原样搬进新工作树（fork 到新工作树用）。
 *
 * 本机必须真有 git（与 git-resolve.spec.ts 同一前提）。
 *
 * @module dsc/plugins/worktree/tests/fork-changes
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, expect, test } from 'vitest'
import { isSamePath } from '@pneuma/runtime/core/worktree.js'
import { copyUntrackedFiles } from '../copy.js'
import {
  applyWorktreeChanges,
  readCommitSubject,
  readWorktreeChanges,
  resolveSourceRepo,
  resolveWorktreeSource,
} from '../git.js'

const roots: string[] = []

function gitIn(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

function tempRoot(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  roots.push(dir)
  return dir
}

const identity = ['-c', 'user.name=wt-spec', '-c', 'user.email=wt-spec@example.com', '-c', 'commit.gpgsign=false']

function committedRepo(prefix: string): string {
  const root = tempRoot(prefix)
  gitIn(root, ['init', '-q'])
  // 测试里按 \n 写、按 \n 断言：关掉 autocrlf，别让 Windows 的 CRLF 把内容比较搅浑。
  gitIn(root, ['config', 'core.autocrlf', 'false'])
  writeFileSync(join(root, 'a.txt'), 'one\n', 'utf8')
  writeFileSync(join(root, 'tracked.txt'), 'base\n', 'utf8')
  gitIn(root, [...identity, 'add', '-A'])
  gitIn(root, [...identity, 'commit', '-qm', 'init'])
  return root
}

function addLinkedWorktree(repo: string, target: string): void {
  gitIn(repo, [...identity, 'worktree', 'add', '-q', '--detach', target, 'HEAD'])
}

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

test('resolveSourceRepo：linked worktree 里的目录归到主仓库，prefix 按树内相对路径算', async () => {
  const repo = committedRepo('dsc-wt-source-')
  const wt = join(tempRoot('dsc-wt-source-linked-'), 'wt')
  addLinkedWorktree(repo, wt)
  mkdirSync(join(wt, 'sub'), { recursive: true })
  const source = await resolveSourceRepo(join(wt, 'sub'))
  expect(source).not.toBeNull()
  expect(isSamePath(source!.repoRoot, resolve(repo))).toBe(true)
  expect(source!.prefix).toBe('sub/')
  expect(isSamePath((await resolveWorktreeSource(wt)) ?? '', resolve(repo))).toBe(true)
})

test('resolveWorktreeSource：源仓库目录删掉后，仍能从工作树的 .git 文件反推出原仓库', async () => {
  const repo = committedRepo('dsc-wt-source-gone-')
  const wt = join(tempRoot('dsc-wt-source-gone-linked-'), 'wt')
  addLinkedWorktree(repo, wt)
  rmSync(repo, { recursive: true, force: true })
  const derived = await resolveWorktreeSource(wt)
  expect(derived).not.toBeNull()
  expect(isSamePath(derived!, resolve(repo))).toBe(true)
})

test('readWorktreeChanges / applyWorktreeChanges：暂存、未暂存、未跟踪一起搬进新工作树', async () => {
  const repo = committedRepo('dsc-wt-carry-')
  const wt = join(tempRoot('dsc-wt-carry-linked-'), 'wt')
  addLinkedWorktree(repo, wt)

  // 源目录三样改动：a.txt 暂存、tracked.txt 未暂存、b.txt 与 nested/c.txt 未跟踪。
  writeFileSync(join(repo, 'a.txt'), 'two\n', 'utf8')
  gitIn(repo, ['add', 'a.txt'])
  writeFileSync(join(repo, 'tracked.txt'), 'changed\n', 'utf8')
  writeFileSync(join(repo, 'b.txt'), 'new\n', 'utf8')
  mkdirSync(join(repo, 'nested'), { recursive: true })
  writeFileSync(join(repo, 'nested', 'c.txt'), 'nested\n', 'utf8')

  const changes = await readWorktreeChanges(repo)
  expect(changes.staged).toContain('a.txt')
  expect(changes.unstaged).toContain('tracked.txt')
  expect(changes.untracked.sort()).toEqual(['b.txt', 'nested/c.txt'])
  expect(changes.stagedCount).toBe(1)
  expect(changes.unstagedCount).toBe(1)

  const carried = await applyWorktreeChanges(wt, changes, copyUntrackedFiles)
  expect(carried).toBe(4)
  expect(readFileSync(join(wt, 'a.txt'), 'utf8')).toBe('two\n')
  expect(readFileSync(join(wt, 'tracked.txt'), 'utf8')).toBe('changed\n')
  expect(readFileSync(join(wt, 'b.txt'), 'utf8')).toBe('new\n')
  expect(readFileSync(join(wt, 'nested', 'c.txt'), 'utf8')).toBe('nested\n')
  // 暂存状态也要带过去：新树里 a.txt 在 index 里（tracked.txt 只在工作区）。
  expect(gitIn(wt, ['diff', '--cached', '--name-only'])).toContain('a.txt')
  expect(gitIn(wt, ['diff', '--cached', '--name-only'])).not.toContain('tracked.txt')
  expect(existsSync(join(wt, '.git'))).toBe(true)
})

test('源 cwd 是仓库子目录：补丁与未跟踪路径按仓库根处理', async () => {  const repo = committedRepo('dsc-wt-carry-sub-')
  mkdirSync(join(repo, 'sub'), { recursive: true })
  writeFileSync(join(repo, 'sub', 't.txt'), 'base\n', 'utf8')
  gitIn(repo, [...identity, 'add', '-A'])
  gitIn(repo, [...identity, 'commit', '-qm', 'add sub'])
  const wt = join(tempRoot('dsc-wt-carry-sub-linked-'), 'wt')
  addLinkedWorktree(repo, wt)

  writeFileSync(join(repo, 'sub', 't.txt'), 'changed\n', 'utf8')
  writeFileSync(join(repo, 'sub', 'new.txt'), 'new\n', 'utf8')
  const changes = await readWorktreeChanges(join(repo, 'sub'))
  expect(isSamePath(changes.sourceRoot, resolve(repo))).toBe(true)
  expect(changes.untracked).toEqual(['sub/new.txt'])

  await applyWorktreeChanges(wt, changes, copyUntrackedFiles)
  expect(readFileSync(join(wt, 'sub', 't.txt'), 'utf8')).toBe('changed\n')
  expect(readFileSync(join(wt, 'sub', 'new.txt'), 'utf8')).toBe('new\n')
})

test('readCommitSubject：读得到 HEAD 的提交说明，空 SHA / 无效 SHA 返回空串', async () => {
  const repo = committedRepo('dsc-wt-subject-')
  const head = gitIn(repo, ['rev-parse', 'HEAD']).trim()
  expect(await readCommitSubject(repo, head)).toBe('init')
  expect(await readCommitSubject(repo, '')).toBe('')
  expect(await readCommitSubject(repo, '0'.repeat(40))).toBe('')
})

test('F-39：用户的 diff.noprefix / color.diff / diff.external 配置不影响带改动分叉', async () => {
  const repo = committedRepo('dsc-wt-diffconfig-')
  gitIn(repo, ['config', 'diff.noprefix', 'true'])
  gitIn(repo, ['config', 'diff.mnemonicPrefix', 'true'])
  gitIn(repo, ['config', 'color.diff', 'always'])
  // 一个不存在的外部 diff 助手：没有 --no-ext-diff 时 git diff 会直接失败。
  gitIn(repo, ['config', 'diff.external', 'definitely-missing-diff-helper-9f3a'])
  writeFileSync(join(repo, 'a.txt'), 'two\n', 'utf8')
  gitIn(repo, ['add', 'a.txt'])
  writeFileSync(join(repo, 'tracked.txt'), 'changed\n', 'utf8')
  writeFileSync(join(repo, 'new.txt'), 'new\n', 'utf8')
  const wt = join(tempRoot('dsc-wt-diffconfig-linked-'), 'wt')
  addLinkedWorktree(repo, wt)

  const changes = await readWorktreeChanges(repo)
  // 补丁头固定 a/b（不受 diff.noprefix 影响）、不带颜色转义。
  expect(changes.staged).toContain('a/a.txt')
  expect(changes.staged).toContain('b/a.txt')
  expect(changes.staged).not.toContain('\u001b[')
  const carried = await applyWorktreeChanges(wt, changes, copyUntrackedFiles)
  expect(carried).toBe(3)
  expect(readFileSync(join(wt, 'a.txt'), 'utf8')).toBe('two\n')
  expect(readFileSync(join(wt, 'tracked.txt'), 'utf8')).toBe('changed\n')
  expect(readFileSync(join(wt, 'new.txt'), 'utf8')).toBe('new\n')
  expect(gitIn(wt, ['diff', '--cached', '--name-only'])).toContain('a.txt')
})
