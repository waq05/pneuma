/**
 * worktree 插件的编排层（真 git、临时仓库 / 临时数据根，假 cordis ctx）：
 *   - F-12：`git status` 读不到（目录还在）不能走「清失效登记」把目录静默 `rm -rf`；
 *           默认拒 `git-failed`，显式 `force` 才有出口；目录确实不存在才清失效登记；
 *   - F-41：删除后复核目录是否真的没了，残留要报错而不是假称成功；
 *   - F-13：从受管工作树里再建树，起点取当前工作树的 HEAD 而不是主检出；
 *   - F-37：归档会话展示但不挡删除；源仓库已删、只剩归档会话的工作树删得掉；
 *   - F-38：占用测量短缓存（root mtime / TTL 失效）。
 *
 * `DSC_HOME` 必须在 import `../index.js` 之前指进临时目录（`path-policy` 加载时算）。
 *
 * @module dsc/plugins/worktree/tests/worktree-service
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import type { ManagedWorktreeView } from '@pneuma/runtime/contract.js'
import type { WorktreeService } from '@pneuma/runtime/services/types.js'
import type { SessionSummary } from '@pneuma/runtime/contract.js'

const HOME = mkdtempSync(join(tmpdir(), 'dsc-worktree-service-'))
const PREV_HOME = process.env['DSC_HOME']

interface GitOptions {
  cwd: string
  args: string[]
}

function gitIn(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

function gitText({ cwd, args }: GitOptions): string {
  return gitIn(cwd, args)
}

const identity = ['-c', 'user.name=wt-service', '-c', 'user.email=wt-service@example.com', '-c', 'commit.gpgsign=false']

const roots: string[] = []
function tempRoot(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  roots.push(dir)
  return dir
}

/** 有初始提交（`a.txt` = base）的仓库。 */
function committedRepo(prefix: string): { root: string; sha: string } {
  const root = tempRoot(prefix)
  gitIn(root, ['init', '-q', '-b', 'main'])
  gitIn(root, ['config', 'core.autocrlf', 'false'])
  writeFileSync(join(root, 'a.txt'), 'base\n', 'utf8')
  gitIn(root, [...identity, 'add', '-A'])
  gitIn(root, [...identity, 'commit', '-qm', 'init'])
  return { root, sha: gitText({ cwd: root, args: ['rev-parse', 'HEAD'] }).trim() }
}

interface SessionRowFixture {
  id: string
  cwd: string
  worktree?: { root: string; repo?: string }
  archivedAt?: number
  createdAt?: number
  updatedAt?: number
}

interface HarnessOptions {
  sessions?: SessionRowFixture[]
  currentPath?: string
  currentCwd?: string
}

interface Harness {
  service: WorktreeService
  sessions: SessionRowFixture[]
  calls: {
    opened: Array<{ filePath?: string; cwd?: string; seeds?: { worktree?: { repo: string; root: string; ref: string | null; sha: string } } }>
    followups: unknown[][]
    notes: Array<{ kind: string; text: string }>
  }
  setRunning(paths: string[]): void
  setCurrent(path: string, cwd: string): void
}

let worktreePlugin: typeof import('../index.js').worktreePlugin
let WorktreeGitError: typeof import('../git.js').WorktreeGitError

beforeAll(async () => {
  process.env['DSC_HOME'] = HOME
  const mod = await import('../index.js')
  worktreePlugin = mod.worktreePlugin
  WorktreeGitError = (await import('../git.js')).WorktreeGitError
})

afterAll(() => {
  if (PREV_HOME === undefined) delete process.env['DSC_HOME']
  else process.env['DSC_HOME'] = PREV_HOME
  for (const root of roots) {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    } catch {
      // 被子进程短暂占着：留给系统清
    }
  }
})

function mountHarness(options: HarnessOptions = {}): Harness {
  const sessions = options.sessions ?? []
  const calls: Harness['calls'] = { opened: [], followups: [], notes: [] }
  const state = {
    currentPath: options.currentPath ?? 'C:/fake/current.jsonl',
    currentCwd: options.currentCwd ?? 'C:/fake',
  }
  let running = new Set<string>()
  const session = {
    get sessions() {
      return sessions
    },
    current() {
      return {
        filePath: state.currentPath,
        meta: { cwd: state.currentCwd },
        appendNote: (kind: string, text: string) => {
          calls.notes.push({ kind, text })
        },
      }
    },
    async open(
      filePath?: string,
      cwd?: string,
      seeds?: { worktree?: { repo: string; root: string; ref: string | null; sha: string } },
    ) {
      calls.opened.push({ filePath, cwd, seeds })
      if (filePath !== undefined) state.currentPath = filePath
      return undefined
    },
    fork() {
      return { ok: true, path: 'C:/fake/fork.jsonl' }
    },
  }
  const agent = {
    followup: (...args: unknown[]) => {
      calls.followups.push(args)
    },
    isRunning: (path: string) => running.has(path),
  }
  const services = new Map<string, unknown>()
  const ctx = {
    effect: (fn: () => unknown) => {
      fn()
      return () => undefined
    },
    emit: () => undefined,
    get: (name: string) => services.get(name),
    provide: (name: string, value: unknown) => {
      services.set(name, value)
    },
    session,
    agent,
    surfaces: { register: () => () => undefined },
    settings: { registerSection: () => () => undefined },
  }
  worktreePlugin.apply(ctx as never, undefined as never)
  return {
    service: services.get('worktree') as WorktreeService,
    sessions,
    calls,
    setRunning: (paths) => {
      running = new Set(paths)
    },
    setCurrent: (path, cwd) => {
      state.currentPath = path
      state.currentCwd = cwd
    },
  }
}

/** 在受管布局下建一条真 linked worktree（buckets 用固定合法值）。 */
function addManagedWorktree(repo: string, bucket = 'ab12'): string {
  const path = join(HOME, 'worktrees', bucket, basename(repo))
  mkdirSync(join(HOME, 'worktrees', bucket), { recursive: true })
  gitIn(repo, [...identity, 'worktree', 'add', '-q', '--detach', path, 'HEAD'])
  return path
}

function porcelainPaths(repo: string): string[] {
  return gitText({ cwd: repo, args: ['worktree', 'list', '--porcelain'] })
    .split(/\r?\n/)
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length))
}

/** 把工作树的 `.git` 文件写坏（Windows 上 git 给它隐藏属性，先清掉才能覆盖）。 */
function breakGitFile(wt: string): void {
  const file = join(wt, '.git')
  if (process.platform === 'win32') {
    execFileSync('attrib', ['-H', file], { stdio: 'ignore', windowsHide: true })
  }
  writeFileSync(file, 'garbage\n', 'utf8')
}

describe('F-12：读不到改动不能当成目录已不存在', () => {
  test('目录还在但 .git 损坏（dirty=null）且没 force：拒 git-failed，目录与文件原样保留', async () => {
    const { root } = committedRepo('dsc-wt-f12-broken-')
    const wt = addManagedWorktree(root)
    writeFileSync(join(wt, 'a.txt'), 'unsubmitted-change\n', 'utf8')
    breakGitFile(wt)
    const harness = mountHarness()
    const error = await harness.service.remove({ path: wt, repo: root }).catch((reason: unknown) => reason)
    expect(error).toBeInstanceOf(WorktreeGitError)
    expect((error as InstanceType<typeof WorktreeGitError>).code).toBe('git-failed')
    expect(existsSync(wt)).toBe(true)
    expect(existsSync(join(wt, 'a.txt'))).toBe(true)
  })

  test('同一棵损坏的树显式 force 后能清掉（不留死路），登记也一并清掉', async () => {
    const { root } = committedRepo('dsc-wt-f12-force-')
    const wt = addManagedWorktree(root)
    breakGitFile(wt)
    const harness = mountHarness()
    await harness.service.remove({ path: wt, repo: root, force: true })
    expect(existsSync(wt)).toBe(false)
    expect(porcelainPaths(root).some((path) => path.replaceAll('\\', '/').endsWith(wt.replaceAll('\\', '/')))).toBe(false)
  })

  test('目录确实不存在（!exists）：不传 force 也走清失效登记分支', async () => {
    const { root } = committedRepo('dsc-wt-f12-missing-')
    const wt = addManagedWorktree(root)
    rmSync(wt, { recursive: true, force: true })
    expect(existsSync(wt)).toBe(false)
    const harness = mountHarness()
    await harness.service.remove({ path: wt, repo: root })
    expect(porcelainPaths(root).some((path) => path.replaceAll('\\', '/').endsWith(wt.replaceAll('\\', '/')))).toBe(false)
  })

  test('有改动没 force：拒 worktree-dirty；带 force 才删', async () => {
    const { root } = committedRepo('dsc-wt-dirty-')
    const wt = addManagedWorktree(root)
    writeFileSync(join(wt, 'a.txt'), 'changed\n', 'utf8')
    const harness = mountHarness()
    await expect(harness.service.remove({ path: wt, repo: root })).rejects.toThrow('未提交的改动')
    expect(existsSync(wt)).toBe(true)
    await harness.service.remove({ path: wt, repo: root, force: true })
    expect(existsSync(wt)).toBe(false)
  })
})

describe('F-13：从工作树里再建树，起点取当前工作树的 HEAD', () => {
  test('当前目录在 linked worktree（有更新的提交）：新建的树检出的是那条提交', async () => {
    const { root, sha: mainSha } = committedRepo('dsc-wt-f13-')
    const linked = join(tempRoot('dsc-wt-f13-linked-'), 'wt')
    gitIn(root, [...identity, 'worktree', 'add', '-q', '-b', 'feature', linked, 'HEAD'])
    writeFileSync(join(linked, 'a.txt'), 'feature-change\n', 'utf8')
    gitIn(linked, [...identity, 'commit', '-qam', 'feature commit'])
    const featureSha = gitText({ cwd: linked, args: ['rev-parse', 'HEAD'] }).trim()
    expect(featureSha).not.toBe(mainSha)

    const harness = mountHarness({ currentPath: 'C:/fake/linked.jsonl', currentCwd: linked })
    const result = await harness.service.createSession({ repo: linked, text: '开工' })
    expect(result.sessionPath).not.toBe('')
    const opened = harness.calls.opened[0]
    expect(opened?.seeds?.worktree).toBeDefined()
    const createdRoot = opened?.seeds?.worktree?.root ?? ''
    expect(existsSync(createdRoot)).toBe(true)
    expect(gitText({ cwd: createdRoot, args: ['rev-parse', 'HEAD'] }).trim()).toBe(featureSha)
    expect(harness.calls.followups).toHaveLength(1)
    // 清理建出来的树，别留到 afterAll 之外。
    await harness.service.remove({ path: createdRoot, repo: root })
  })
})

describe('F-37：归档会话展示但不挡删除', () => {
  test('源仓库已删除、只剩归档会话：remove 成功清掉目录', async () => {
    const { root } = committedRepo('dsc-wt-f37-gone-')
    const wt = addManagedWorktree(root)
    const archived: SessionRowFixture = {
      id: 'C:/fake/archived.jsonl',
      cwd: wt,
      worktree: { root: wt, repo: root },
      archivedAt: 123,
    }
    // 模拟源仓库目录被删（工作树 .git 文件还在，能反推出源仓库路径）。
    rmSync(root, { recursive: true, force: true })
    const harness = mountHarness({ sessions: [archived] })
    await harness.service.remove({ path: wt, repo: root })
    expect(existsSync(wt)).toBe(false)
  })

  test('源仓库已删除、还有未归档会话：仍拒 worktree-in-use', async () => {
    const { root } = committedRepo('dsc-wt-f37-active-')
    const wt = addManagedWorktree(root)
    const active: SessionRowFixture = {
      id: 'C:/fake/active.jsonl',
      cwd: wt,
      worktree: { root: wt, repo: root },
    }
    rmSync(root, { recursive: true, force: true })
    const harness = mountHarness({ sessions: [active] })
    const error = await harness.service.remove({ path: wt, repo: root }).catch((reason: unknown) => reason)
    expect((error as InstanceType<typeof WorktreeGitError>).code).toBe('worktree-in-use')
    expect(existsSync(wt)).toBe(true)
  })

  test('列表视图：sessions 保留归档会话供展示，activeSessionCount 不把它算占用', async () => {
    const { root } = committedRepo('dsc-wt-f37-view-')
    const wt = addManagedWorktree(root)
    const sessions: SessionRowFixture[] = [
      { id: 'C:/fake/active.jsonl', cwd: wt, worktree: { root: wt, repo: root } },
      { id: 'C:/fake/archived.jsonl', cwd: wt, worktree: { root: wt, repo: root }, archivedAt: 99 },
    ]
    const harness = mountHarness({ sessions })
    const rows = await harness.service.list({ repo: root })
    const row = rows.find((item) => item.path === wt)
    expect(row).toBeDefined()
    expect(row?.sessions.sort()).toEqual(['C:/fake/active.jsonl', 'C:/fake/archived.jsonl'])
    expect(row?.activeSessionCount).toBe(1)
  })
})

describe('F-12/F-41：列表三态与残留目录', () => {
  test('损坏 .git 的树在列表里 dirty 是 null（不折叠成 false），missing 是 false', async () => {
    const { root } = committedRepo('dsc-wt-view-null-')
    const wt = addManagedWorktree(root)
    breakGitFile(wt)
    const harness = mountHarness()
    const rows = await harness.service.list({ repo: root })
    const row = rows.find((item) => item.path === wt)
    expect(row).toBeDefined()
    expect(row?.dirty).toBeNull()
    expect(row?.missing).toBe(false)
    expect(row?.sourceMissing).toBe(false)
  })

  test('全局列表能看到登记已丢但目录还在的残留（待清理），dirty 为 null', async () => {
    const { root } = committedRepo('dsc-wt-residual-')
    const wt = join(HOME, 'worktrees', 'cd34', basename(root))
    mkdirSync(wt, { recursive: true })
    // 残留现场：目录还在、.git 指向一个已不存在的 worktree 管理目录（git 不再登记它）。
    writeFileSync(join(wt, '.git'), `gitdir: ${join(root, '.git', 'worktrees', 'gone')}\n`, 'utf8')
    writeFileSync(join(wt, 'leftover.txt'), 'still here\n', 'utf8')
    const harness = mountHarness()
    const rows = await harness.service.list()
    const row = rows.find((item: ManagedWorktreeView) => item.path === wt)
    expect(row).toBeDefined()
    expect(row?.missing).toBe(false)
    expect(row?.dirty).toBeNull()
    expect(row?.repo).toBe(root)
  })

  test.skipIf(process.platform !== 'win32')('删除后目录仍被占用：报错并保留现场，不假称成功', async () => {
    const { root } = committedRepo('dsc-wt-f41-locked-')
    const wt = addManagedWorktree(root)
    const locked = join(wt, 'locked')
    mkdirSync(locked, { recursive: true })
    const holder: ChildProcess = spawn(process.execPath, ['-e', 'setTimeout(() => undefined, 8000)'], {
      cwd: locked,
      stdio: 'ignore',
      windowsHide: true,
    })
    try {
      // 给子进程一点时间把 cwd 切进去，再删。
      await new Promise((resolve) => setTimeout(resolve, 300))
      const harness = mountHarness()
      await expect(harness.service.remove({ path: wt, repo: root })).rejects.toThrow()
      expect(existsSync(wt)).toBe(true)
    } finally {
      holder.kill()
    }
  }, 15_000)
})

describe('F-38：占用测量缓存', () => {
  test('同一目录连续测量命中缓存（返回同一结果）；目录 mtime 变化后重新计算', async () => {
    const tree = join(HOME, 'worktrees', 'ef56', 'measured')
    mkdirSync(tree, { recursive: true })
    writeFileSync(join(tree, 'a.txt'), '12345', 'utf8')
    const harness = mountHarness()
    const first = await harness.service.measure({ path: tree })
    expect(first?.bytes).toBe(5)
    const second = await harness.service.measure({ path: tree })
    expect(second).toBe(first)

    writeFileSync(join(tree, 'b.txt'), '123', 'utf8')
    const future = new Date(Date.now() + 5_000)
    utimesSync(tree, future, future)
    const third = await harness.service.measure({ path: tree })
    expect(third).not.toBe(first)
    expect(third?.bytes).toBe(8)
  })
})
