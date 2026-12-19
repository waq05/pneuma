/**
 * 工作树的 git 适配器：把「建 / 删 / 列 / 查」四件事翻成 git 命令。
 *
 * 只用 `core/git-exec.ts` 那两个口子（`git` 与 `gitRun`），不自己 spawn：那两份都做了
 * 「无 shell、固定首参、剥掉继承的 `GIT_*`、超时收进程」。工作树这一层最容易踩的正是
 * `GIT_DIR`——用户在自己的 shell 里设过它，或者这个仓库本身就在一条工作树里。
 *
 * 边界：这一份只管「跑命令、把结果转成结构化对象」，**不做编排**（记录阶段、开会话、
 * 失败后重试）——编排在 `index.ts`，因为那才是要维护状态的地方。
 *
 * @module dsc/plugins/worktree/git
 */
import { existsSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import { git, gitRun } from '@pneuma/runtime/core/git-exec.js'
import {
  WORKTREE_ADD_TIMEOUT_MS,
  WORKTREE_REMOVE_TIMEOUT_MS,
  classifyGitFailure,
  isSamePath,
  parseWorktreeListPorcelain,
  startPointErrorText,
  type PorcelainWorktree,
  type WorktreeErrorCode,
} from '@pneuma/runtime/core/worktree.js'

/** 带分类的失败：`code` 给界面选文案，`detail` 给用户看原文。 */
export class WorktreeGitError extends Error {
  readonly code: WorktreeErrorCode

  constructor(code: WorktreeErrorCode, detail: string) {
    super(detail)
    this.name = 'WorktreeGitError'
    this.code = code
  }
}

/** 目录与仓库的关系：仓库根 + 这个目录在仓库里的前缀（`packages/ui/` 这样，仓库根处为空串）。 */
export interface SourceRepo {
  repoRoot: string
  /** 目录相对仓库根的前缀（posix 分隔符、带结尾斜杠）；仓库根处为空串。 */
  prefix: string
}

/**
 * 解析一个目录属于哪个仓库，以及它在仓库里的位置。
 *
 * @returns 不是仓库时 null（不抛错：界面上「非 git 项目」是一个正常状态，不是错误）
 */
export async function resolveSourceRepo(directory: string): Promise<SourceRepo | null> {
  const top = await gitRun(directory, ['rev-parse', '--show-toplevel'])
  if (!top.ok) return null
  const raw = top.stdout.trim()
  if (raw === '') return null
  // git 打印的路径用正斜杠（`C:/code/numa`）。这里换成平台原生分隔符再往上传：
  // 这个值会被写进会话 meta、当作侧栏的归组键、还会和别处算出来的路径比较——
  // 两种分隔符混在一个值域里，迟早比出一个「看起来相同却不等」的 bug。
  const repoRoot = resolve(raw)
  const prefixed = await gitRun(repoRoot, ['rev-parse', '--show-prefix'])
  return { repoRoot, prefix: prefixed.ok ? prefixed.stdout.trim().replace(/\\/g, '/') : '' }
}

/**
 * 把一个 ref 解析成 commit SHA。
 *
 * 先解析成 SHA 再检出（而不是直接 `worktree add <ref>`）有两个好处：fork 时父任务的改动
 * 是相对这个 SHA 打的补丁，两边基准一致才不会冲突；失败时能确定是「起点无效」而不是
 * 「检出过程中出了别的事」。
 */
export async function resolveCommit(repoRoot: string, ref?: string): Promise<string> {
  const target = ref === undefined || ref.trim() === '' ? 'HEAD' : ref.trim()
  const result = await gitRun(repoRoot, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${target}^{commit}`])
  const sha = result.stdout.trim()
  if (result.ok && sha !== '') return sha
  // 探测那次带 `--quiet`，git 的原因连同退出码一起被吞了（用户只看到一句「解析不到起点」）。
  // 不带 `--quiet` 再问一次：起点是分支名时那句 `ambiguous argument` 才有内容可给，
  // 也才是 `classifyGitFailure` 认得出的原文。
  const loud = await gitRun(repoRoot, ['rev-parse', '--verify', '--end-of-options', `${target}^{commit}`])
  // 用户给的是起点名字时，「解析不到」就是「起点无效」；按 stderr 的措辞归不到这一类
  // （名字不存在时 git 只说 `Needed a single revision`，那句话对分类没有信息量）。
  const failure = classifyGitFailure(loud.stderr)
  throw new WorktreeGitError(
    loud.ok || target !== 'HEAD' ? 'invalid-start-ref' : failure,
    // 一个提交都没有的仓库，两次都只剩 `Needed a single revision`：真正的解释按仓库状态说，
    // 不然用户看到的是行话，不知道是该提交一次还是该换目录（2026-12-14 现场）。
    startPointErrorText({
      target,
      headRef: await readHeadRef(repoRoot),
      reason: loud.stderr.trim() || result.stderr.trim(),
    }),
  )
}

/** `git symbolic-ref --short HEAD` 给出的分支名；HEAD 不指向任何分支（分离 / 坏掉）时 null。 */
async function readHeadRef(repoRoot: string): Promise<string | null> {
  const result = await gitRun(repoRoot, ['symbolic-ref', '--short', 'HEAD'])
  const name = result.stdout.trim()
  return result.ok && name !== '' ? name : null
}

/**
 * 起点 commit 里有没有这个子目录。
 *
 * 项目主目录是仓库子目录时（monorepo），会话 cwd 要落在 `<工作树>/<前缀>`；前缀在新树里
 * 不存在就没法建出这条会话的目录，早失败比建完再报错好。
 */
export async function hasSubdirectory(repoRoot: string, commit: string, prefix: string): Promise<boolean> {
  const path = prefix.replace(/\/+$/, '')
  if (path === '') return true
  const result = await gitRun(repoRoot, ['cat-file', '-t', `${commit}:${path}`])
  return result.ok && result.stdout.trim() === 'tree'
}

/**
 * 检出工作树（detached HEAD）。
 *
 * 输出经 `onOutput` 实时交出去：大仓库这一步要几十秒，界面上得有东西在动。
 *
 * @throws WorktreeGitError（`git-failed`；超时也算它，原文里写着 timed out）
 */
export async function addWorktree(
  repoRoot: string,
  worktreeRoot: string,
  commit: string,
  onOutput?: (text: string) => void,
): Promise<void> {
  const result = await gitRun(repoRoot, ['worktree', 'add', '--detach', worktreeRoot, commit], {
    timeoutMs: WORKTREE_ADD_TIMEOUT_MS,
    ...(onOutput === undefined ? {} : { onOutput }),
  })
  if (!result.ok) {
    const detail = result.timedOut ? `检出超时（${String(WORKTREE_ADD_TIMEOUT_MS / 60000)} 分钟）` : result.stderr.trim()
    throw new WorktreeGitError(classifyGitFailure(result.stderr), detail || `git worktree add 退出码 ${String(result.code)}`)
  }
}

/**
 * 删掉工作树目录与 git 里的登记。
 *
 * 不带 `--force` 时 git 自己会拒掉带改动的树——这是第二道闸（第一道是调用方先按
 * `removalRefusal` 查一遍），两道都在，不重复不冲突。
 *
 * 三条实现细节都是踩出来的：
 *   1. **在源仓库里执行**，不在工作树里。工作树被删到一半时它自己的 `.git` 已经没了，
 *      再以它为 cwd 跑 git 只会得到「not a git repository」。
 *   2. **失败重试三次**（隔 250ms）。Windows 上 `Permission denied` 多半是杀软在扫刚写进去
 *      的文件、索引服务开着句柄，几百毫秒后自己就没了。
 *   3. **目录没了就算成功**。git 会先删 `.git` 再删文件，中途被挡住时目录里只剩半截；
 *      这时登记其实已经清掉，再报错等于让用户对着一件已经办成的事重试。
 */
export async function removeWorktree(repoRoot: string, worktreePath: string, force: boolean): Promise<void> {
  const args = ['worktree', 'remove', ...(force ? ['--force'] : []), worktreePath]
  let stderr = ''
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const result = await gitRun(repoRoot, args, { timeoutMs: WORKTREE_REMOVE_TIMEOUT_MS })
    if (result.ok) return
    stderr = result.stderr
    if (!existsSync(worktreePath)) {
      await pruneWorktrees(repoRoot)
      return
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 250))
  }
  // 三次都报错：登记可能已经清掉了（只剩半截目录），那也算删掉了。
  const listed = await listWorktrees(repoRoot).catch(() => [])
  if (!listed.some((entry) => isSamePath(entry.path, worktreePath))) {
    await pruneWorktrees(repoRoot)
    return
  }
  throw new WorktreeGitError(
    classifyGitFailure(stderr),
    stderr.trim() || 'git worktree remove 失败（文件被占用？）',
  )
}

/** 列这个仓库登记的全部工作树（主检出也在里面）。 */
export async function listWorktrees(repoRoot: string): Promise<PorcelainWorktree[]> {
  const result = await gitRun(repoRoot, ['worktree', 'list', '--porcelain', '-z'])
  if (!result.ok) {
    throw new WorktreeGitError(classifyGitFailure(result.stderr), result.stderr.trim() || '读不到工作树清单')
  }
  return parseWorktreeListPorcelain(result.stdout)
}

/** 工作树里有没有改动（含未跟踪文件）。读失败返回 null（不让「读不到」被当成「干净」）。 */
export async function isDirty(worktreePath: string): Promise<boolean | null> {
  const result = await gitRun(worktreePath, ['status', '--porcelain', '-z'])
  if (!result.ok) return null
  return result.stdout.length > 0
}

/**
 * 清掉残留的工作树目录。
 *
 * git 有时「登记删了、目录还留半截」（`.git` 先被删，随后某个文件被占用）。这一步补一刀，
 * 否则 bucket 目录删不掉，管理弹窗里会留一条 `missing` 的空壳。同样重试三次：Windows 上
 * 刚被 git 用过的文件句柄要过一小会儿才松。
 */
export async function cleanupWorktreeDirectory(worktreePath: string): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (!existsSync(worktreePath)) return
    await rm(worktreePath, { recursive: true, force: true }).catch(() => undefined)
    if (!existsSync(worktreePath)) return
    await new Promise((resolveWait) => setTimeout(resolveWait, 250))
  }
}

/** 清掉失效的登记（目录已被用户在 numa 之外删掉了）。 */
export async function pruneWorktrees(repoRoot: string): Promise<void> {
  await git(repoRoot, ['worktree', 'prune']).catch(() => undefined)
}

/** 删掉本次残留的 bucket 目录之后，把 git 里可能留下的半成品登记也清掉。 */
export async function rollbackWorktree(repoRoot: string, worktreeRoot: string): Promise<void> {
  await gitRun(repoRoot, ['worktree', 'remove', '--force', worktreeRoot], {
    timeoutMs: WORKTREE_REMOVE_TIMEOUT_MS,
  })
  await pruneWorktrees(repoRoot)
}
