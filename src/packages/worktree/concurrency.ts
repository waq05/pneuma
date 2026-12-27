/**
 * 工作树包内的小并发工具：限流映射与计数信号量（零依赖，单测在 `tests/concurrency.spec.ts`）。
 *
 * 为什么放包里而不是拉一个库：只有两处用（列表里互不依赖的 git 调用、占用测量的 `lstat`），
 * 规则也很简单——「最多同时 N 个、结果按输入顺序返回、任一失败整体拒绝」。
 *
 * @module dsc/plugins/worktree/concurrency
 */

/** 并发上限至少为 1（0 / 负数按 1 处理，免得调用方写错时什么都不跑）。 */
function normalizeLimit(limit: number): number {
  return Number.isFinite(limit) && limit >= 1 ? Math.floor(limit) : 1
}

/**
 * 对数组逐项跑异步任务，最多同时 `limit` 个；结果按输入顺序返回。
 *
 * 任一任务失败时其它已启动的任务仍会跑完自己的当前项（不强行取消），但整体以第一个失败
 * 拒绝——与 `Promise.all` 的语义一致，只多了并发上限。
 */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  task: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const count = items.length
  if (count === 0) return []
  const results = new Array<R>(count)
  const width = Math.min(normalizeLimit(limit), count)
  const errors: unknown[] = []
  let stopped = false
  let next = 0
  const worker = async (): Promise<void> => {
    for (;;) {
      if (stopped) return
      const index = next
      if (index >= count) return
      next += 1
      try {
        results[index] = await task(items[index]!, index)
      } catch (error) {
        if (!stopped) {
          stopped = true
          errors.push(error)
        }
        return
      }
    }
  }
  await Promise.all(Array.from({ length: width }, () => worker()))
  if (errors.length > 0) throw errors[0]
  return results
}

/** 返回一个「最多同时跑 `limit` 个任务」的执行器；超出时排队等空位。 */
export function createLimiter(limit: number): <T>(task: () => Promise<T>) => Promise<T> {
  const width = normalizeLimit(limit)
  let active = 0
  const waiting: Array<() => void> = []
  return async <T>(task: () => Promise<T>): Promise<T> => {
    if (active >= width) {
      await new Promise<void>((resolve) => {
        waiting.push(resolve)
      })
    }
    active += 1
    try {
      return await task()
    } finally {
      active -= 1
      const next = waiting.shift()
      if (next !== undefined) next()
    }
  }
}
