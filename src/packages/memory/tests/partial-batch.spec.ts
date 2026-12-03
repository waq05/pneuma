/**
 * 半批失败回执（M6 二次复审 A2）：rename 阶段失败时，回执要点名已落地的格子、回读现状；
 * 已落地格子里删掉的条目这次没补归档也要如实说明。
 *
 * 为什么放单测：收尾修复把只读检查提前到写 tmp 之前（`applyLockedMemoryOperations` 的
 * precheck），真磁盘上「第二格只读」现在会整批拒、造不出半批；但 rename 循环里的兜底检查
 * 仍然存在（precheck 到 rename 之间目标可能被外部改成只读、磁盘故障等），这条失败路径的
 * 回执诚实性得继续钉住。这里把 `node:fs` 的 `renameSync` 包一层：第 N 次写记忆格（目标是
 * `MEMORY.md`）时抛一次 EPERM，其余原样透传。
 *
 * `DSC_HOME` 在动态 import 之前指到临时目录，一个字节都不碰真实 `~/.dsc`。
 *
 * @module @pneuma/memory/tests/partial-batch.spec
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, expect, test, vi } from 'vitest'

const HOME = mkdtempSync(join(tmpdir(), 'dsc-memory-partial-batch-'))
const savedHome = process.env['DSC_HOME']
process.env['DSC_HOME'] = join(HOME, '.dsc')

/** `renameSync` 的可控替身：只拦「目标文件是某格 MEMORY.md」的那几次。 */
const control = vi.hoisted(() => ({
  /** 第几次记忆格 rename 抛错；0 = 不抛。 */
  failOnCellRename: 0,
  /** 已经发生的记忆格 rename 次数。 */
  cellRenames: 0,
}))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    renameSync: (from: string, to: string) => {
      if (String(to).endsWith('MEMORY.md')) {
        control.cellRenames += 1
        if (control.failOnCellRename !== 0 && control.cellRenames === control.failOnCellRename) {
          throw Object.assign(new Error(`EPERM: 探针：rename 失败 ${String(to)}`), { code: 'EPERM' })
        }
      }
      return (actual.renameSync as unknown as (from: string, to: string) => void)(from, to)
    },
  }
})

const mem = await import('../memory.js')

let seq = 0
/** 每个用例自己的 cwd：workspace 那格按它折目录，互不干扰。 */
function workdir(): string {
  seq += 1
  const dir = join(HOME, `ws-${String(seq)}`)
  mkdirSync(dir, { recursive: true })
  return dir
}

/** 递归列文件（查 tmp 残留用）。 */
function walkFiles(dir: string): string[] {
  const out: string[] = []
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walkFiles(full))
    else out.push(full)
  }
  return out
}

afterEach(() => {
  control.failOnCellRename = 0
  control.cellRenames = 0
})

afterAll(() => {
  if (savedHome === undefined) delete process.env['DSC_HOME']
  else process.env['DSC_HOME'] = savedHome
  try {
    rmSync(HOME, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  } catch {
    // Windows 偶发 EPERM：临时目录留给系统清。
  }
})

test('半批失败（新增）：第二格 rename 抛错时回执点名已落地格、cells 回读现状，第一格已落地、失败格没建出来', () => {
  const cwd = workdir()
  const seeded = mem.applyMemoryOperations([{ target: 'global', action: 'add', content: '半批现场：旧的全局事实' }], cwd)
  expect(seeded.ok, JSON.stringify(seeded)).toBe(true)
  control.cellRenames = 0
  control.failOnCellRename = 2

  const result = mem.applyMemoryOperations(
    [
      { target: 'global', action: 'add', content: '半批：全局格这条已落地' },
      { target: 'workspace', action: 'add', content: '半批：工作区格这条失败' },
    ],
    cwd,
  )

  expect(result.ok).toBe(false)
  expect(result.error).toContain('记忆没能写进磁盘')
  expect(result.error).toContain('部分写入')
  expect(result.error).toContain('已落地')
  expect(result.error).toContain(mem.TARGET_LABELS.global)
  expect(result.error).toContain(mem.TARGET_LABELS.workspace)
  // 第一格真的落了盘，第二格没建出文件。
  expect(readFileSync(mem.memoryFileOf('global', cwd), 'utf8')).toContain('半批：全局格这条已落地')
  expect(existsSync(mem.memoryFileOf('workspace', cwd))).toBe(false)
  // cells 回读：已落地格看得到新条目，失败格是空条目（不是 undefined，也不是旧缓存）。
  const globalCell = result.cells.find((cell) => cell.target === 'global')
  const workspaceCell = result.cells.find((cell) => cell.target === 'workspace')
  expect(globalCell?.entries.join('\n')).toContain('半批：全局格这条已落地')
  expect(workspaceCell?.entries).toEqual([])
  // tmp 清理：失败后不留 .tmp- 垃圾。
  const tmpLeft = walkFiles(mem.memoryRoot()).filter((path) => path.includes('.tmp-'))
  expect(tmpLeft).toEqual([])
})

test('半批失败（删除）：已落地格子里删掉的条目这次没补归档，回执如实说明且不建 .archive.md', () => {
  const cwd = workdir()
  const seeded = mem.applyMemoryOperations(
    [
      { target: 'global', action: 'add', content: '归档缺口：留下的那条' },
      { target: 'global', action: 'add', content: '归档缺口：要删的那条' },
    ],
    cwd,
  )
  expect(seeded.ok, JSON.stringify(seeded)).toBe(true)
  control.cellRenames = 0
  control.failOnCellRename = 2

  const result = mem.applyMemoryOperations(
    [
      { target: 'global', action: 'remove', oldText: '归档缺口：要删的那条' },
      { target: 'workspace', action: 'add', content: '归档缺口：工作区格失败的那条' },
    ],
    cwd,
  )

  expect(result.ok).toBe(false)
  expect(result.error).toContain('部分写入')
  // M6 二次复审 B1：归档排在写盘成功之后，半批时已落地格子删掉的条目没补归档，回执要说清。
  expect(result.error).toContain('已落地格子里删掉的条目这次没补归档')
  const globalText = readFileSync(mem.memoryFileOf('global', cwd), 'utf8')
  expect(globalText).toContain('归档缺口：留下的那条')
  expect(globalText).not.toContain('归档缺口：要删的那条')
  // 删除已经落盘，但归档这次一步都没走到：不能凭空建出「没删成却被归档」的假档案。
  expect(existsSync(mem.archiveFileOf('global', cwd))).toBe(false)
})
