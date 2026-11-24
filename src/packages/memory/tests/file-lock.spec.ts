/**
 * `memory-lock.ts` 的包级回归（M5 审计 E2，P0：跨进程写静默丢更新）。
 *
 * 钉四件事：
 *   1. 正常拿锁：回调执行、返回值透传、锁目录最后被删掉；释放后能立刻再拿；
 *   2. 别人持锁时：等到超时如实失败、回调不执行、目标文件一个字节不变；
 *   3. 陈旧锁（持有者崩了留下的）：mtime 超过 10 秒后可以被后来者删掉重试；
 *   4. 回调抛错也释放锁（`finally`），不会把下一次写入永久挡在门外。
 *
 * 只碰 `mkdtempSync` 的临时目录，不摸真实 `~/.dsc`。多进程真并发没法在单测里造
 * （同步函数不会交错），所以这里用「手动建锁目录」模拟另一个进程持锁。
 *
 * @module @pneuma/memory/tests/file-lock
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, test } from 'vitest'
import { acquireFileLock, LOCK_BUSY_ERROR, lockDirOf, withFileLock } from '../memory-lock.js'

const root = mkdtempSync(join(tmpdir(), 'dsc-memory-lock-'))

afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

/** 造一个带初始内容的目标文件，返回路径。 */
function targetFileOf(name: string): string {
  const file = join(root, name)
  mkdirSync(root, { recursive: true })
  writeFileSync(file, '初始内容\n', 'utf8')
  return file
}

/** 模拟另一个进程持锁：手动建锁目录（mtime 就是现在，不算陈旧）。 */
function holdLockLikeAnotherProcess(file: string): string {
  const lockDir = lockDirOf(file)
  mkdirSync(lockDir, { recursive: true })
  return lockDir
}

describe('withFileLock：拿锁、释放、再拿', () => {
  test('正常拿锁：回调执行、返回值透传、锁目录最后不在了', () => {
    const file = targetFileOf('normal.txt')
    const result = withFileLock(file, () => {
      // 锁内能读到目标文件，也能写它（锁只保护入口，不挡正常读写）。
      expect(readFileSync(file, 'utf8')).toBe('初始内容\n')
      writeFileSync(file, '锁内改过\n', 'utf8')
      expect(existsSync(lockDirOf(file)), '锁内锁目录应当在').toBe(true)
      return 42
    })
    expect(result).toEqual({ ok: true, value: 42 })
    expect(readFileSync(file, 'utf8')).toBe('锁内改过\n')
    expect(existsSync(lockDirOf(file)), '释放后锁目录不该留下').toBe(false)
  })

  test('释放后能立刻再拿：第二个调用者正常进入', () => {
    const file = targetFileOf('again.txt')
    const first = withFileLock(file, () => 'first')
    const second = withFileLock(file, () => 'second')
    expect(first).toEqual({ ok: true, value: 'first' })
    expect(second).toEqual({ ok: true, value: 'second' })
    expect(existsSync(lockDirOf(file))).toBe(false)
  })

  test('回调抛错也释放锁：错误原样抛出，锁目录不残留', () => {
    const file = targetFileOf('throws.txt')
    expect(() =>
      withFileLock(file, () => {
        throw new Error('回调自己炸了')
      }),
    ).toThrow('回调自己炸了')
    expect(existsSync(lockDirOf(file)), '抛错路径也必须释放锁').toBe(false)
    // 再拿一次证明没被自己卡住。
    expect(withFileLock(file, () => 'ok')).toEqual({ ok: true, value: 'ok' })
  })

  test('不同文件的锁互不影响', () => {
    const one = targetFileOf('one.txt')
    const two = targetFileOf('two.txt')
    const held = acquireFileLock(one)
    expect(held.ok).toBe(true)
    try {
      expect(withFileLock(two, () => 'two')).toEqual({ ok: true, value: 'two' })
    } finally {
      if (held.ok) held.release()
    }
  })
})

describe('withFileLock：别人持锁时诚实失败', () => {
  test('等锁超时返回固定话术，回调不执行，目标文件一个字节不变', () => {
    const file = targetFileOf('busy.txt')
    const before = readFileSync(file, 'utf8')
    const lockDir = holdLockLikeAnotherProcess(file)
    let called = false
    try {
      const result = withFileLock(
        file,
        () => {
          called = true
          writeFileSync(file, '不该写进去\n', 'utf8')
          return 'never'
        },
        { timeoutMs: 120, pollMs: 10 },
      )
      expect(result).toEqual({ ok: false, error: LOCK_BUSY_ERROR })
      expect(called, '拿不到锁时回调一次都不该执行').toBe(false)
      expect(readFileSync(file, 'utf8'), '目标文件必须原样').toBe(before)
    } finally {
      rmSync(lockDir, { recursive: true, force: true })
    }
  })
})

describe('withFileLock：陈旧锁恢复', () => {
  test('锁目录 mtime 超过 10 秒视为持有者已崩：删掉重试并成功', () => {
    const file = targetFileOf('stale.txt')
    const lockDir = holdLockLikeAnotherProcess(file)
    const elevenSecondsAgo = new Date(Date.now() - 11_000)
    utimesSync(lockDir, elevenSecondsAgo, elevenSecondsAgo)
    try {
      const result = withFileLock(file, () => 'recovered', { timeoutMs: 500, pollMs: 10 })
      expect(result).toEqual({ ok: true, value: 'recovered' })
      expect(existsSync(lockDir), '陈旧锁应当被删掉且本次锁也释放了').toBe(false)
    } finally {
      rmSync(lockDir, { recursive: true, force: true })
    }
  })

  test('刚建出来（mtime 是现在）的锁不算陈旧：不能夺走别人的锁', () => {
    const file = targetFileOf('fresh-lock.txt')
    const lockDir = holdLockLikeAnotherProcess(file)
    try {
      const result = withFileLock(file, () => 'should-not-run', { timeoutMs: 120, pollMs: 10 })
      expect(result).toEqual({ ok: false, error: LOCK_BUSY_ERROR })
      expect(existsSync(lockDir), '新鲜锁不该被删').toBe(true)
    } finally {
      rmSync(lockDir, { recursive: true, force: true })
    }
  })
})
