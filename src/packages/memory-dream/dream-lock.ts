/**
 * `.dreams.json` 的跨进程锁：把「读账本 → 改预算/追记录 → 写回」串行化。
 *
 * ## 为什么需要
 *
 * 终端宿主与桌面宿主（或两个终端）同时做梦时，两边都能先读到同一份旧账本、再先后写回，
 * 后写覆盖先写：丢记录，或者把「今天已做 4 轮」改回 3 轮（预算被改回去，当天多跑一轮）。
 * 账本的「临时文件 + rename」只保证文件不写坏，不保证两次读改写不互相覆盖（审计 M5 P0-2
 * 同源问题，文档 §16.4 第 1 条把这份文件列为未覆盖）。
 *
 * ## 为什么本包自己写一份、不 import memory 包的 `memory-lock.ts`
 *
 * 功能包之间不许互相依赖（`memory-dream/package.json` 没有 memory 包），跨包 import 连
 * 构建都对不上。这里复用内核的 OS 锁底座 {@link tryOsLock}（Windows 命名互斥量 / POSIX
 * flock）自己包重试循环；底座不可用（koffi 缺失、平台不认识）时退回与
 * `src/packages/memory/memory-lock.ts` 同款的 mkdir 锁目录做法（来源见下）。
 *
 * ## 边界
 *
 * - **不可重入**：一次拿锁内完成整个读改写，锁里绝不再拿同一把（会自等超时）。
 * - 锁内不许 `await`：账本读写都是同步的，持锁时间是毫秒级。
 * - 拿不到锁返回 `{ok:false}`，调用方**必须**如实报失败（写 `dsc/notice`），不许不拿锁
 *   继续写——静默覆盖正是这个模块要消灭的东西。
 *
 * @module dsc/plugins/memory-dream/dream-lock
 */
import { mkdirSync, rmSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import { tryOsLock } from '@pneuma/runtime/core/os-lock.js'

/** 等锁默认上限：与 memory 包的 `DEFAULT_LOCK_TIMEOUT_MS` 同一口径（2 秒）。 */
export const DREAMS_LOCK_TIMEOUT_MS = 2000

/** 两次试锁之间的间隔（memory 包同款 15ms）。 */
const DREAMS_LOCK_POLL_MS = 15

/** 退回 mkdir 锁目录时，mtime 超过这么久就当持有者已崩（memory-lock.ts 的 10 秒口径）。 */
const DREAMS_LOCK_STALE_MS = 10_000

/** 等锁超时给用户看的话术（提醒回执原样带出）。 */
export const DREAMS_LOCK_BUSY = '另一个进程正在写做梦账本，稍后再试'

/** 拿锁参数（测试可以缩小时限）。 */
export interface DreamLockOptions {
  /** 等锁最长时间（毫秒）。 */
  timeoutMs?: number
  /** 重试间隔（毫秒）。 */
  pollMs?: number
}

/** 锁内跑完的结果：拿到锁跑成功，或没拿到锁。 */
export type DreamLockResult<T> = { ok: true; value: T } | { ok: false; error: string }

/** 同步睡一会儿：不占 CPU、也不把事件循环让出去（锁内不许 await 的配套）。 */
function sleepSync(ms: number): void {
  if (ms <= 0) return
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {
    // 极端环境（禁用 SharedArrayBuffer）退回忙等：只影响这几十毫秒的 CPU。
    const end = Date.now() + ms
    while (Date.now() < end) {
      // 忙等：没有别的同步睡眠手段
    }
  }
}

/** 取 errno 码（拿不到就空串）。 */
function errorCodeOf(error: unknown): string {
  if (error === null || typeof error !== 'object') return ''
  const code = (error as NodeJS.ErrnoException).code
  return typeof code === 'string' ? code : ''
}

/** 锁目录的年龄（毫秒）；不存在或读不出返回 null。 */
function lockAgeMs(lockDir: string): number | null {
  try {
    return Date.now() - statSync(lockDir).mtimeMs
  } catch {
    return null
  }
}

/** 删锁目录：删不掉就留着（下一个持锁者按陈旧锁处理）。 */
function removeLockDir(lockDir: string): void {
  try {
    rmSync(lockDir, { recursive: true, force: true })
  } catch {
    // 释放路径不能把一次成功的写入反过来报成失败
  }
}

/**
 * mkdir 锁目录兜底（OS 锁底座不可用时）。
 *
 * 做法与 `src/packages/memory/memory-lock.ts:127-170` 同款：非递归 `mkdirSync` 原子抢占
 * （递归版对已存在目录不抛 `EEXIST`，会把「别人持有」误判成「我拿到了」）；锁目录 mtime
 * 超过 10 秒视为陈旧锁删掉重试；等超时如实失败。区别只有同进程不自抢（同步执行到底）。
 */
function withMkdirLock<T>(
  filePath: string,
  fn: () => T,
  deadline: number,
  pollMs: number,
): DreamLockResult<T> {
  const lockDir = `${filePath}.lock`
  let staleTries = 0
  for (;;) {
    try {
      mkdirSync(dirname(lockDir), { recursive: true })
      mkdirSync(lockDir)
    } catch (error) {
      const code = errorCodeOf(error)
      if (code !== 'EEXIST') {
        // 目标路径本身坏了（DSC_HOME 被文件占着）：锁建不出来，写盘也建不出来。
        // 降级为不加锁，让真正的写盘错误如实冒出来。
        if (code === 'ENOTDIR' || code === 'ENOENT') return { ok: true, value: fn() }
        return { ok: false, error: `没能给做梦账本加锁：${error instanceof Error ? error.message : String(error)}` }
      }
      const age = lockAgeMs(lockDir)
      if (age !== null && age > DREAMS_LOCK_STALE_MS) {
        staleTries += 1
        removeLockDir(lockDir)
        if (staleTries <= 3) continue
      }
      if (Date.now() >= deadline) return { ok: false, error: DREAMS_LOCK_BUSY }
      sleepSync(Math.min(pollMs, Math.max(1, deadline - Date.now())))
      continue
    }
    try {
      return { ok: true, value: fn() }
    } finally {
      removeLockDir(lockDir)
    }
  }
}

/**
 * 在 `.dreams.json` 的跨进程锁里跑一段同步读改写。
 *
 * @param filePath - 要保护的账本文件路径（锁锚点由 OS 锁 / 锁目录自己管）。
 * @param fn - 锁内要跑的同步读改写（账本读 + 改 + 写一次做完）。
 * @param options - 等锁上限与重试间隔。
 * @returns 拿到锁跑成功返回 `{ok:true, value}`；等超时返回 `{ok:false, error}`，
 *   调用方必须把这一轮「账没记上」如实说给用户，不许静默继续。
 */
export function withDreamsLock<T>(
  filePath: string,
  fn: () => T,
  options: DreamLockOptions = {},
): DreamLockResult<T> {
  const timeoutMs = Math.max(0, Math.floor(options.timeoutMs ?? DREAMS_LOCK_TIMEOUT_MS))
  const pollMs = Math.max(1, Math.floor(options.pollMs ?? DREAMS_LOCK_POLL_MS))
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const attempt = tryOsLock(filePath)
    if (attempt.kind === 'ok') {
      try {
        return { ok: true, value: fn() }
      } finally {
        attempt.lock.release()
      }
    }
    if (attempt.kind === 'unsupported') return withMkdirLock(filePath, fn, deadline, pollMs)
    if (Date.now() >= deadline) return { ok: false, error: DREAMS_LOCK_BUSY }
    sleepSync(Math.min(pollMs, Math.max(1, deadline - Date.now())))
  }
}
