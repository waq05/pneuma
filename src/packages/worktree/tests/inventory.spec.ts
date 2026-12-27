/**
 * 受管工作树的盘点与测量（纯文件系统，不起 git）：扫目录布局、逐棵算占用、读创建时间。
 *
 * 为什么单独钉这几条：设置页的「N 棵 · 约 X MB」与逐行大小依赖它们。扫错布局会把用户
 * 手建的目录也列成受管；占用算错 / 算到一半返回半截数会让合计是假的；跟随符号链接
 * 还会把树外的大目录算进来。
 *
 * @module dsc/plugins/worktree/tests/inventory
 */
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, test } from 'vitest'
import { measureWorktreeDirectory, scanManagedRoot, worktreeCreatedAt } from '../inventory.js'

const roots: string[] = []

function tempRoot(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  roots.push(dir)
  return dir
}

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

describe('scanManagedRoot：只认 <bucket4>/<name> 两级目录', () => {
  test('合法布局全部扫到，非法 bucket / 普通文件 / 根下文件跳过', async () => {
    const root = tempRoot('dsc-wt-scan-')
    mkdirSync(join(root, 'ab12', 'repo'), { recursive: true })
    mkdirSync(join(root, 'cd34', 'other'), { recursive: true })
    mkdirSync(join(root, 'zzzz', 'nope'), { recursive: true })
    mkdirSync(join(root, 'de56'), { recursive: true })
    writeFileSync(join(root, 'ef78'), 'not a directory')
    writeFileSync(join(root, 'stray.txt'), 'x')
    const found = await scanManagedRoot(root)
    expect(found.map((item) => `${item.bucket}/${item.name}`)).toEqual(['ab12/repo', 'cd34/other'])
    expect(found[0]?.path).toBe(join(root, 'ab12', 'repo'))
  })

  test('根不存在 / 空目录：返回空数组，不抛错', async () => {
    expect(await scanManagedRoot(join(tmpdir(), 'dsc-wt-does-not-exist-xyz'))).toEqual([])
    const root = tempRoot('dsc-wt-empty-')
    expect(await scanManagedRoot(root)).toEqual([])
  })
})

describe('measureWorktreeDirectory：占用与最近修改时间', () => {
  test('递归累加文件大小，取最大 mtime', async () => {
    const root = tempRoot('dsc-wt-measure-')
    const tree = join(root, 'ab12', 'repo')
    mkdirSync(join(tree, 'src', 'deep'), { recursive: true })
    writeFileSync(join(tree, 'a.txt'), '12345') // 5 bytes
    writeFileSync(join(tree, 'src', 'b.txt'), '123') // 3 bytes
    writeFileSync(join(tree, 'src', 'deep', 'c.txt'), '1234567') // 7 bytes
    const older = new Date('2026-01-01T00:00:00Z')
    const newer = new Date('2026-06-01T00:00:00Z')
    utimesSync(join(tree, 'a.txt'), older, older)
    utimesSync(join(tree, 'src', 'deep', 'c.txt'), newer, newer)
    const usage = await measureWorktreeDirectory(tree)
    expect(usage).not.toBeNull()
    expect(usage?.bytes).toBe(15)
    expect(usage?.modifiedAt).toBeGreaterThanOrEqual(newer.getTime() - 1000)
  })

  test('目录不存在返回 null（区别于 0 字节）', async () => {
    expect(await measureWorktreeDirectory(join(tmpdir(), 'dsc-wt-missing-tree-xyz'))).toBeNull()
  })
})

describe('worktreeCreatedAt：.git 文件的 mtime', () => {
  test('有 .git 文件时给时间；没有时给 null', async () => {
    const root = tempRoot('dsc-wt-created-')
    const tree = join(root, 'ab12', 'repo')
    mkdirSync(tree, { recursive: true })
    expect(await worktreeCreatedAt(tree)).toBeNull()
    writeFileSync(join(tree, '.git'), 'gitdir: x\n')
    const stamp = new Date('2026-03-04T05:06:07Z')
    utimesSync(join(tree, '.git'), stamp, stamp)
    expect(await worktreeCreatedAt(tree)).toBeGreaterThanOrEqual(stamp.getTime() - 1000)
  })
})
