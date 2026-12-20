/**
 * `.worktreeinclude` 的拷贝：`git worktree add` 只检出已跟踪的文件，而 `.env` 这类被忽略
 * 的文件常常是项目能跑起来的前提。
 *
 * 规则（docs/voice-input-and-worktree-design.md §5.5.1，与 ZCode 同一套）：
 *   - **只在源仓库根有 `.worktreeinclude` 时才拷**。没有默认清单：凭空猜一份（比如把
 *     `node_modules` 也算上）会让建树从几秒变成几分钟，还占掉一个盘。
 *   - 拷的是「被 git 忽略、且匹配清单」的未跟踪文件。已跟踪的由检出提供，不在范围内。
 *   - 只拷普通文件：符号链接跳过；**目标路径的任一父目录是软链就整个失败**——防的是
 *     「软链把文件写到工作树之外」。
 *   - 不覆盖已存在的文件；优先写时复制（macOS APFS / Linux btrfs 支持），不支持退回普通拷贝。
 *   - 任一文件失败即整个创建失败：缺文件的树往往跑不起来，静默跳过只会让人以为功能坏了。
 *
 * @module dsc/plugins/worktree/copy
 */
import { constants } from 'node:fs'
import { copyFile, lstat, mkdir, readFile, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { gitRun } from '@pneuma/runtime/core/git-exec.js'
import {
  WORKTREE_COPY_CONCURRENCY,
  WORKTREE_INCLUDE_FILE,
  ignoredCandidatesArgs,
  includeCandidatesArgs,
  pickIncludedFiles,
} from '@pneuma/runtime/core/worktree.js'

/** 某个相对路径的拷贝失败。带上路径，用户能自己去修那个文件。 */
export class WorktreeCopyError extends Error {
  readonly relativePath: string

  constructor(relativePath: string, cause: unknown) {
    super(`${relativePath}：${cause instanceof Error ? cause.message : String(cause)}`)
    this.name = 'WorktreeCopyError'
    this.relativePath = relativePath
  }
}

/** 源仓库根有没有 `.worktreeinclude`。 */
export async function hasIncludeFile(repoRoot: string): Promise<boolean> {
  const info = await stat(join(repoRoot, WORKTREE_INCLUDE_FILE)).catch(() => null)
  return info?.isFile() === true
}

/**
 * 算要拷哪些相对路径。
 *
 * 两步：先按 `.worktreeinclude` 拿候选，再拿「仓库规则下真被忽略」的全集，两者取交集。
 * 为什么不用 `git check-ignore` 逐步过滤：它对 `-z` 要求配 `--stdin`，而执行层不接 stdin
 * （真踩过：`fatal: -z only makes sense with --stdin`）。两次 `ls-files` 也更快——
 * 一次进程而不是每 64 个路径一个进程。
 */
export async function listIncludedFiles(repoRoot: string): Promise<string[]> {
  if (!(await hasIncludeFile(repoRoot))) return []
  const candidates = await gitRun(repoRoot, includeCandidatesArgs(), { maxBuffer: 32 * 1024 * 1024 })
  if (!candidates.ok) {
    throw new WorktreeCopyError(WORKTREE_INCLUDE_FILE, candidates.stderr.trim() || '读不到清单候选')
  }
  const ignored = await gitRun(repoRoot, ignoredCandidatesArgs(), { maxBuffer: 32 * 1024 * 1024 })
  if (!ignored.ok) {
    throw new WorktreeCopyError(WORKTREE_INCLUDE_FILE, ignored.stderr.trim() || '读不到被忽略的文件清单')
  }
  return pickIncludedFiles(
    candidates.stdout.split('\0').filter((path) => path !== ''),
    ignored.stdout.split('\0').filter((path) => path !== ''),
  )
}

/** 目标路径的任一父目录是软链就拒绝：否则 `copyFile` 会把内容写到树外面去。 */
async function assertNoSymlinkParent(worktreeRoot: string, relativePath: string): Promise<void> {
  let current = worktreeRoot
  for (const segment of dirname(relativePath).split(/[\\/]/)) {
    if (segment === '' || segment === '.') continue
    current = join(current, segment)
    const info = await lstat(current).catch(() => null)
    // 父目录还不存在：后面 mkdir 会自己建，不是软链，放行。
    if (info === null) return
    if (info.isSymbolicLink()) throw new Error('父目录是符号链接')
  }
}

/** 拷一个文件；不是普通文件（软链、目录、设备）返回 false。 */
async function copyOne(repoRoot: string, worktreeRoot: string, relativePath: string): Promise<boolean> {
  const from = join(repoRoot, relativePath)
  // lstat 而不是 stat：软链本身不跟，直接跳过。
  const info = await lstat(from).catch(() => null)
  if (info?.isFile() !== true) return false
  await assertNoSymlinkParent(worktreeRoot, relativePath)
  const to = join(worktreeRoot, relativePath)
  await mkdir(dirname(to), { recursive: true })
  // EXCL = 不覆盖已存在的文件；FICLONE = 优先写时复制。
  try {
    await copyFile(from, to, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'EEXIST') return false
    // 文件系统不支持写时复制（Windows、ext4 上的某些挂载）：退回普通拷贝。
    if (code === 'ENOTSUP' || code === 'EINVAL' || code === 'ENOSYS') {
      await copyFile(from, to, constants.COPYFILE_EXCL)
    } else {
      throw error
    }
  }
  return true
}

/**
 * 把清单里的文件拷进新工作树。
 *
 * @param onOutput - 每拷完一批报一次（创建记录里显示进度，而不是干等）
 * @returns 实际拷了几个；0 表示清单是空的或全被跳过
 */
export async function copyIncludedFiles(
  repoRoot: string,
  worktreeRoot: string,
  onOutput?: (text: string) => void,
): Promise<number> {
  const paths = await listIncludedFiles(repoRoot)
  if (paths.length === 0) return 0
  let copied = 0
  let next = 0
  const worker = async (): Promise<void> => {
    while (next < paths.length) {
      const relativePath = paths[next] ?? ''
      next += 1
      try {
        if (await copyOne(repoRoot, worktreeRoot, relativePath)) copied += 1
      } catch (error) {
        throw new WorktreeCopyError(relativePath, error)
      }
    }
  }
  const workers = Array.from({ length: Math.min(WORKTREE_COPY_CONCURRENCY, paths.length) }, worker)
  const results = await Promise.allSettled(workers)
  const failed = results.find((result) => result.status === 'rejected')
  if (failed !== undefined && failed.status === 'rejected') throw failed.reason
  onOutput?.(`Copied ${String(copied)} file${copied === 1 ? '' : 's'} from ${WORKTREE_INCLUDE_FILE}\n`)
  return copied
}

/** 读清单原文（给设置页 / 日志用；不在就返回空串）。 */
export async function readIncludeFile(repoRoot: string): Promise<string> {
  return readFile(join(repoRoot, WORKTREE_INCLUDE_FILE), 'utf8').catch(() => '')
}

/**
 * 把一批相对路径（fork 时源目录里的未跟踪文件）拷进新工作树。
 *
 * 与 `.worktreeinclude` 那一步同一套防线：不跟软链、父目录是软链就失败、不覆盖已有文件。
 * 任一个文件失败就抛出去（带相对路径），由调用方回滚新树。
 *
 * @returns 实际拷了几个（目录 / 软链 / 已存在的跳过）
 */
export async function copyUntrackedFiles(
  sourceRoot: string,
  targetRoot: string,
  relativePaths: readonly string[],
): Promise<number> {
  let copied = 0
  for (const relativePath of relativePaths) {
    try {
      if (await copyOne(sourceRoot, targetRoot, relativePath)) copied += 1
    } catch (error) {
      throw new WorktreeCopyError(relativePath, error)
    }
  }
  return copied
}
