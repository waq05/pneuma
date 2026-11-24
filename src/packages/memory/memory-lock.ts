/**
 * 跨进程文件锁：在目标文件旁用「原子 mkdir 锁目录」把读改写串行化。
 *
 * ## 为什么要有它
 *
 * 记忆的三格 Markdown 与四份台账（`.usage.json` / `.origin.json` / `.verify.json` /
 * `.pending.json`）全是同步的「读 → 改 → 写」。单进程内不会交错（同步执行到底），
 * 但终端宿主与桌面宿主（或两个终端）同时写同一份文件时，两边都能通过「读」再先后
 * 「写」，后写覆盖先写，先写的那条永久消失（M5 审计 P0-2 实测：24 次写入只活下来 3 条）。
 *
 * ## 为什么用 mkdir
 *
 * `mkdir` 建同名目录在 NTFS 与 POSIX 上都是原子的：要么建出来（拿到锁），要么 `EEXIST`
 * （别人拿着）。锁目录名固定为 `<目标文件>.lock`，里面不写内容，释放就是删掉它。
 * 不在目标文件上做加锁标记：用户会直接用编辑器改 `MEMORY.md`，工具不能往数据文件里
 * 塞自己的标记。
 *
 * ## 拿不到锁怎么办
 *
 * 轮询等（默认最多 2000ms，每 15ms 试一次）。锁目录 mtime 超过 {@link LOCK_STALE_MS}
 * （10 秒）视为持有者崩溃留下的陈旧锁，删掉重试。等到超时就返回 `{ok:false}`，
 * 调用方**必须**把这次操作如实报成失败，不许不拿锁继续写——静默覆盖正是这个模块要
 * 消灭的东西。
 *
 * ## 边界（写在这里，让评审看得见）
 *
 * - 锁粒度 = 单文件；多文件按调用方给的固定顺序取，全部拿到才干活，`finally` 逆序释放。
 * - 锁内不许 `await`：所有调用方都是同步读改写；拿锁期间不会把事件循环让出去，
 *   因此同一进程内不可能自己跟自己抢锁。
 * - 锁目录所在目录本身就建不出来（`DSC_HOME` 被一个文件占着这类坏路径）时返回
 *   `degraded` 句柄：不加锁继续，让后面真正的写盘把「目录建不出来」如实报错。
 *   这种情况写盘必然失败，不会留下未加锁的成功写入。父路径被非目录占着时递归 mkdir
 *   抛的是 `EEXIST`（不是 `ENOTDIR`），同样按坏路径降级，不能当成「别人拿着锁」白等。
 * - 10 秒判陈旧的前提是「一次读改写是毫秒级的」。本模块包住的都是读几个 KB + 写几个
 *   KB 的同步操作；真有人把锁持有超过 10 秒，第二个进程会夺锁——这是取舍，不是漏洞。
 *
 * @module dsc/plugins/memory/memory-lock
 */
import { mkdirSync, rmSync, statSync } from 'node:fs'
import { dirname } from 'node:path'

/** 等锁的默认上限：用户正开着会话，不值得为一次整理卡住几秒。 */
export const DEFAULT_LOCK_TIMEOUT_MS = 2000

/** 两次试锁之间的默认间隔：太密白烧 CPU，太疏超过 2 秒才试十来次。 */
export const DEFAULT_LOCK_POLL_MS = 15

/** 锁目录 mtime 超过这么久就认为持有者已经崩了：删掉重试。 */
export const LOCK_STALE_MS = 10_000

/** 等锁超时回给调用方的固定话术（工具回执会原样带出去）。 */
export const LOCK_BUSY_ERROR = '另一个进程正在写这份记忆文件，稍后再试'

/** 拿锁的方式（测试可以改小，生产用默认值）。 */
export interface FileLockOptions {
  /** 等锁最长时间（毫秒），默认 {@link DEFAULT_LOCK_TIMEOUT_MS}。 */
  timeoutMs?: number
  /** 每次重试之间歇多久（毫秒），默认 {@link DEFAULT_LOCK_POLL_MS}。 */
  pollMs?: number
}

/**
 * 拿到手的锁。`release` 幂等，`degraded = true` 表示锁目录建不出来、这次没真加锁
 * （见模块头的边界说明）。
 */
export interface AcquiredFileLock {
  ok: true
  release: () => void
  degraded: boolean
}

/** 没拿到锁：`busy` 为 true 是「别的进程正拿着」，false 是锁目录本身建不出来。 */
export interface FileLockFailure {
  ok: false
  error: string
  busy: boolean
}

/** 某一格/台账文件对应的锁目录路径。 */
export function lockDirOf(filePath: string): string {
  return `${filePath}.lock`
}

/** 同步睡一会儿：不占 CPU，也不把事件循环让出去（锁内不许 await 的配套）。 */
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

/** 取 `node:fs` 错误的 errno 码（拿不到就空串）。 */
function errorCodeOf(error: unknown): string {
  if (error === null || typeof error !== 'object') return ''
  const code = (error as NodeJS.ErrnoException).code
  return typeof code === 'string' ? code : ''
}

/** 取错误信息（给人看）。 */
function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 锁目录若存在，返回它被建出来多久了（毫秒）；不存在或读不出 mtime 返回 null。 */
function lockAgeMs(lockDir: string): number | null {
  try {
    return Date.now() - statSync(lockDir).mtimeMs
  } catch {
    return null
  }
}

/** 删锁目录：删不掉就留着（下一个持锁者会按陈旧锁处理）。 */
function removeLockDir(lockDir: string): void {
  try {
    rmSync(lockDir, { recursive: true, force: true })
  } catch {
    // 删不掉不抛：释放路径不能把一次成功的写入反过来报成失败
  }
}

/**
 * 拿一把文件锁（同步、轮询等待）。
 *
 * @param filePath - 要保护的目标文件；锁目录是 `<filePath>.lock`。
 * @param options - 等锁上限与轮询间隔。
 * @returns 拿到返回 `release`；等超时返回 `LOCK_BUSY_ERROR`；锁目录建不出来时分两种：
 *   坏路径（`ENOTDIR` / `ENOENT`）返回降级句柄让真实写盘报错，其余（权限这类）
 *   返回 `busy:false` 的失败。
 */
export function acquireFileLock(filePath: string, options: FileLockOptions = {}): AcquiredFileLock | FileLockFailure {
  const timeoutMs = Math.max(0, Math.floor(options.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS))
  const pollMs = Math.max(1, Math.floor(options.pollMs ?? DEFAULT_LOCK_POLL_MS))
  const lockDir = lockDirOf(filePath)
  const deadline = Date.now() + timeoutMs
  let staleTries = 0
  for (;;) {
    // 先建父目录，再用**非递归** mkdir 建锁目录：递归版对已存在的目录不抛 EEXIST，
    // 拿它当锁会把「别人持有」误判成「我拿到了」。
    try {
      mkdirSync(dirname(lockDir), { recursive: true })
    } catch (error) {
      // 父路径被一个非目录占着（`notes/` 被同名文件占住、`DSC_HOME` 被文件占住）时，
      // 递归 mkdir 抛的是 EEXIST 而不是 ENOTDIR。这不是「别人拿着锁」：白等 2 秒再回
      // 「另一个进程正在写」会把坏路径说成并发。锁建不出来，写盘同样建不出来，降级为
      // 不加锁，让真正的写盘错误如实冒出来（与下面的 ENOTDIR/ENOENT 同一处理）。
      const code = errorCodeOf(error)
      if (code === 'EEXIST' || code === 'ENOTDIR' || code === 'ENOENT') {
        return { ok: true, degraded: true, release: () => undefined }
      }
      return { ok: false, error: `没能给这份记忆文件加锁：${errorMessageOf(error)}`, busy: false }
    }
    try {
      mkdirSync(lockDir)
      return { ok: true, degraded: false, release: () => removeLockDir(lockDir) }
    } catch (error) {
      const code = errorCodeOf(error)
      if (code !== 'EEXIST') {
        if (code === 'ENOTDIR' || code === 'ENOENT') {
          // 目标路径本身坏了（比如 DSC_HOME 被一个文件占着）：锁建不出来，写盘也建不出来。
          // 降级为不加锁，让真正的写盘错误如实冒出来，别把「路径坏了」说成「别人在写」。
          return { ok: true, degraded: true, release: () => undefined }
        }
        return { ok: false, error: `没能给这份记忆文件加锁：${errorMessageOf(error)}`, busy: false }
      }
    }
    const age = lockAgeMs(lockDir)
    if (age !== null && age > LOCK_STALE_MS) {
      staleTries += 1
      removeLockDir(lockDir)
      // 删掉后立刻重试；连删几次还是 EEXIST（权限问题删不掉）就不再空转，按忙处理。
      if (staleTries <= 3) continue
    }
    if (Date.now() >= deadline) return { ok: false, error: LOCK_BUSY_ERROR, busy: true }
    sleepSync(Math.min(pollMs, Math.max(1, deadline - Date.now())))
  }
}

/**
 * 按给定顺序一次拿多把锁（要么全拿到，要么一把不留）。
 *
 * 顺序由调用方固定（记忆三格按 `MEMORY_TARGETS`，格子先于归档），这样两个进程即使
 * 同时需要多把锁也不会互相等成环。
 */
export function acquireFileLocks(
  filePaths: readonly string[],
  options: FileLockOptions = {},
): { ok: true; release: () => void; degraded: boolean } | { ok: false; error: string } {
  const held: AcquiredFileLock[] = []
  const releaseAll = (): void => {
    for (let index = held.length - 1; index >= 0; index -= 1) held[index]!.release()
  }
  for (const filePath of filePaths) {
    const lock = acquireFileLock(filePath, options)
    if (!lock.ok) {
      releaseAll()
      return { ok: false, error: lock.error }
    }
    held.push(lock)
  }
  let released = false
  return {
    ok: true,
    degraded: held.some((lock) => lock.degraded),
    release: () => {
      if (released) return
      released = true
      releaseAll()
    },
  }
}

/**
 * 在目标文件锁里跑一段同步逻辑。
 *
 * `fn` 抛错时锁照样释放（`finally`），错误原样抛给调用方——锁不是吞错的理由。
 *
 * @param filePath - 要保护的目标文件。
 * @param fn - 锁内要跑的同步读改写。
 * @param options - 等锁上限与轮询间隔。
 * @returns `{ok:true, value}`；拿不到锁时 `{ok:false, error}`（带着
 *   {@link LOCK_BUSY_ERROR} 或加锁失败原因），调用方必须按失败回话。
 */
export function withFileLock<T>(
  filePath: string,
  fn: () => T,
  options: FileLockOptions = {},
): { ok: true; value: T } | { ok: false; error: string } {
  const lock = acquireFileLock(filePath, options)
  if (!lock.ok) return { ok: false, error: lock.error }
  try {
    return { ok: true, value: fn() }
  } finally {
    lock.release()
  }
}
