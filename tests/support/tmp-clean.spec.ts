/**
 * 临时目录清理原语的认领边界：`dsc-` / `numa-` / `pneuma-` 都算，别的一概不碰。
 *
 * 为什么补这条：2026-11-27 查开发机 Temp，发现 1,544 个测试残留，其中 496 个是
 * `numa-` 开头——清理逻辑只认 `dsc-`，那批目录从建到删都没人管。这里钉住三件事：
 * 前缀判定、列表过滤、过期清扫的年龄边界；再加一条「只读文件不能挡住删除」，
 * 那是历史上一堆过期目录清不掉的直接原因（git 对象默认只读，`rmSync` 直接 EPERM）。
 *
 * @module dsc/tests/support/tmp-clean.spec
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, test } from 'vitest'
import { isTempDirName, listDscTempDirs, registerRunDir, removeTempDir, runDirsPath, sweepStaleTempDirs } from './tmp-clean.js'

const roots: string[] = []

/** 自建一个隔离根，别碰真实临时根下的别的目录。 */
function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'dsc-tmpclean-spec-'))
  roots.push(root)
  return root
}

afterAll(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

describe('isTempDirName', () => {
  test('三个认领前缀都算', () => {
    for (const name of ['dsc-a', 'numa-b', 'pneuma-c']) {
      expect(isTempDirName(name), name).toBe(true)
    }
  })

  test('前缀不完整或对不上的都不算', () => {
    for (const name of ['dsc', 'other-x', 'x-dsc-a', 'DSC-a']) {
      expect(isTempDirName(name), name).toBe(false)
    }
  })
})

describe('registerRunDir', () => {
  /**
   * 这条钉的是「被强杀之后还能不能收回来」。
   *
   * `canonical-tmp.ts` 用裸 `mkdtempSync` 建 `DSC_HOME`，不登记的话进程一被强杀，
   * teardown 和 exit 钩子都跑不到，那些目录就只能等 24 小时过期清扫——2026-12-05
   * 实测一次异常退出留下一整批（本机 4236 个空目录）。登记之后下一轮开跑按 pid 就能清。
   */
  test('顶层且可认领的目录才登记，嵌套目录与别的前缀都不写', () => {
    const root = tempRoot()
    const good = join(root, 'dsc-good')
    const nested = join(root, 'dsc-parent', 'dsc-child')
    const other = join(root, 'other-thing')
    for (const dir of [good, nested, other]) mkdirSync(dir, { recursive: true })

    registerRunDir(good, 424242, root)
    registerRunDir(nested, 424242, root) // 不是临时根的直接子目录
    registerRunDir(other, 424242, root) // 前缀不在认领范围

    const lines = readFileSync(runDirsPath(424242, root), 'utf8').trim().split('\n')
    expect(lines).toEqual([good])
  })
})

describe('listDscTempDirs', () => {
  test('只列认领前缀的目录，跳过同名的普通文件', () => {
    const root = tempRoot()
    mkdirSync(join(root, 'dsc-one'))
    mkdirSync(join(root, 'numa-two'))
    mkdirSync(join(root, 'other-three'))
    writeFileSync(join(root, 'dsc-file'), 'x')

    const names = listDscTempDirs(root)
      .map((entry) => entry.path.split(/[\\/]/).pop())
      .sort()
    expect(names).toEqual(['dsc-one', 'numa-two'])
  })
})

describe('sweepStaleTempDirs', () => {
  test('只删超过门槛的，门槛内的留着', () => {
    const root = tempRoot()
    const stale = join(root, 'dsc-stale')
    const fresh = join(root, 'numa-fresh')
    mkdirSync(stale)
    mkdirSync(fresh)

    const oldTime = new Date(Date.now() - 25 * 60 * 60 * 1000)
    utimesSync(stale, oldTime, oldTime)

    const result = sweepStaleTempDirs({ root, now: Date.now(), maxAgeMs: 24 * 60 * 60 * 1000 })

    expect(result.removed).toEqual([stale])
    expect(result.failed).toEqual([])
    expect(existsSync(stale)).toBe(false)
    expect(existsSync(fresh)).toBe(true)
  })
})

describe('removeTempDir', () => {
  test('拒绝未认领的名字，目录原样留着', () => {
    const root = tempRoot()
    const other = join(root, 'other-dir')
    mkdirSync(other)

    expect(removeTempDir(other)).toBe(false)
    expect(existsSync(other)).toBe(true)
  })

  test('拒绝临时根以外的路径', () => {
    expect(removeTempDir(process.cwd())).toBe(false)
  })

  test('只读文件挡不住删除（Windows 的 git 对象就是这种）', () => {
    const dir = join(tmpdir(), `dsc-tmpclean-spec-${String(process.pid)}-${String(Date.now())}`)
    mkdirSync(join(dir, '.git', 'objects', '4b'), { recursive: true })
    const object = join(dir, '.git', 'objects', '4b', 'deadbeef')
    writeFileSync(object, 'x')
    chmodSync(object, 0o444)

    expect(removeTempDir(dir)).toBe(true)
    expect(existsSync(dir)).toBe(false)
  })
})
