/**
 * 受管工作树的盘点与测量：扫 `<DSC_HOME>/worktrees` 下的布局、算目录占用与最近修改时间。
 *
 * 为什么与 `index.ts` 分开：这两件事只碰文件系统、不碰 git、不碰 cordis，能直接拿临时
 * 目录钉住（单测在 `tests/inventory.spec.ts`）；编排（问 git 要分支 / 缺登记、合并成
 * 界面行）留在 `index.ts`。
 *
 * 占用空间的规则对齐 ZCode（docs/git/worktree.md §3.10）：
 *   - 递归 `lstat` 累加文件大小，**不跟随符号链接**（链接本身算一个条目、不往下走）；
 *   - 最近修改时间取遍历到的条目的最大 mtime；
 *   - 目录不存在 / 读不到返回 null，界面据此显示「计算失败」而不是假装 0 字节。
 * 占用由设置页**逐个**调 `measureWorktree` 计算，不在 `listWorktrees` 里做——大仓库
 * 的依赖目录一次遍历可能要几秒，不能拖慢列表第一屏。
 *
 * @module dsc/plugins/worktree/inventory
 */
import type { Dirent } from 'node:fs'
import { lstat, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { WORKTREE_MEASURE_CONCURRENCY, isManagedBucket } from '@pneuma/runtime/core/worktree.js'
import { createLimiter, mapLimit } from './concurrency.js'

/** 受管根下扫到的一条工作树目录（两级布局：`<bucket4>/<name>`）。 */
export interface ScannedWorktree {
  /** `<managedRoot>/<bucket>/<name>` */
  path: string
  bucket: string
  name: string
}

/**
 * 扫受管根下的全部工作树目录。根不存在、单个 bucket 读不到都当空（不抛错）。
 *
 * 只认两级布局：bucket 必须是 4 位小写 hex，第二级必须是目录。不检查 `.git`
 * 是否有效——那一步归 `index.ts`（要问 git 才能定「受不受管」）。
 */
export async function scanManagedRoot(managedRoot: string): Promise<ScannedWorktree[]> {
  let buckets: string[]
  try {
    buckets = await readdir(managedRoot)
  } catch {
    return []
  }
  const out: ScannedWorktree[] = []
  for (const bucket of buckets.sort()) {
    if (!isManagedBucket(bucket)) continue
    const bucketDir = join(managedRoot, bucket)
    const info = await lstat(bucketDir).catch(() => null)
    if (info?.isDirectory() !== true) continue
    let names: string[]
    try {
      names = await readdir(bucketDir)
    } catch {
      continue
    }
    for (const name of names.sort()) {
      const path = join(bucketDir, name)
      const entryInfo = await lstat(path).catch(() => null)
      if (entryInfo?.isDirectory() !== true) continue
      out.push({ path, bucket, name })
    }
  }
  return out
}

/** 一棵工作树的占用与最近修改时间。 */
export interface WorktreeUsage {
  bytes: number
  /** 遍历到的条目里最大的 mtime（epoch 毫秒）；空目录退回目录自己的 mtime。 */
  modifiedAt: number | null
}

/**
 * 算一棵工作树目录的大小与最近修改时间。
 *
 * 目录不存在返回 null（调用方据此区分「还没算」「算不到」「算出来是 0」）。
 * 单个文件 / 子目录读不到时跳过它继续算，不因为一个被锁住的条目让整行测量失败。
 */
export async function measureWorktreeDirectory(root: string): Promise<WorktreeUsage | null> {
  const rootInfo = await lstat(root).catch(() => null)
  if (rootInfo === null) return null
  let bytes = 0
  let modifiedAt: number | null = rootInfo.mtimeMs
  const bump = (mtimeMs: number): void => {
    if (modifiedAt === null || mtimeMs > modifiedAt) modifiedAt = mtimeMs
  }
  // 全局 lstat 限流 + 目录队列：大仓库（node_modules 几万条）逐条 await 太慢，但也不能
  // 无上限并发把磁盘 / 网络盘打满（F-38）。目录之间并发 4 路，目录内条目并发 16 路，
  // lstat 本身全局最多 WORKTREE_MEASURE_CONCURRENCY 个在跑。
  const limitLstat = createLimiter(WORKTREE_MEASURE_CONCURRENCY)
  const dirWorkers = Math.min(4, WORKTREE_MEASURE_CONCURRENCY)
  const queue: string[] = [root]
  const waiters: Array<() => void> = []
  let pending = 1
  const wakeAll = (): void => {
    for (const wake of waiters.splice(0)) wake()
  }
  const nextDir = async (): Promise<string | null> => {
    for (;;) {
      const dir = queue.pop()
      if (dir !== undefined) return dir
      if (pending === 0) return null
      await new Promise<void>((resolve) => {
        waiters.push(resolve)
      })
    }
  }
  const worker = async (): Promise<void> => {
    for (;;) {
      const dir = await nextDir()
      if (dir === null) return
      let entries: Dirent[]
      try {
        entries = await readdir(dir, { withFileTypes: true })
      } catch {
        entries = []
      }
      if (entries.length > 0) {
        await mapLimit(entries, WORKTREE_MEASURE_CONCURRENCY, async (entry) => {
          const full = join(dir, entry.name)
          const info = await limitLstat(() => lstat(full)).catch(() => null)
          if (info === null) return
          // 目录自己的 size 是文件系统元数据（POSIX 上通常非 0），不算占用；软链不是目录，只计链接自身。
          if (!info.isDirectory()) bytes += info.size
          bump(info.mtimeMs)
          // 不跟随软链：只统计链接自身，不进入它指向的目录。
          if (info.isDirectory() && !info.isSymbolicLink()) {
            pending += 1
            queue.push(full)
            wakeAll()
          }
        })
      }
      pending -= 1
      if (pending === 0) wakeAll()
    }
  }
  await Promise.all(Array.from({ length: dirWorkers }, () => worker()))
  return { bytes, modifiedAt }
}

/** 工作树的创建时间：`.git` 文件的 mtime（`git worktree add` 写完不再变）。读不到给 null。 */
export async function worktreeCreatedAt(worktreeRoot: string): Promise<number | null> {
  const info = await lstat(join(worktreeRoot, '.git')).catch(() => null)
  return info === null ? null : info.mtimeMs
}
