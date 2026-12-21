/**
 * 工作树包内的并发工具（`concurrency.ts`）：限流映射保持顺序、并发不超上限、失败整体拒绝；
 * `createLimiter` 同时最多跑 limit 个任务。纯 Promise 逻辑，不碰文件系统。
 *
 * @module dsc/plugins/worktree/tests/concurrency
 */
import { describe, expect, test } from 'vitest'
import { createLimiter, mapLimit } from '../concurrency.js'

/** 让出一个事件循环，给并发任务交错的机会。 */
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

describe('mapLimit', () => {
  test('结果按输入顺序返回，并发不超过上限', async () => {
    let active = 0
    let peak = 0
    const items = [0, 1, 2, 3, 4, 5, 6, 7]
    const results = await mapLimit(items, 3, async (value) => {
      active += 1
      peak = Math.max(peak, active)
      await tick()
      active -= 1
      return value * 2
    })
    expect(results).toEqual([0, 2, 4, 6, 8, 10, 12, 14])
    expect(peak).toBeLessThanOrEqual(3)
    expect(peak).toBeGreaterThan(1)
  })

  test('空数组直接返回空；limit 非法按 1 处理但仍全部跑完', async () => {
    expect(await mapLimit([], 4, async () => 1)).toEqual([])
    const results = await mapLimit([1, 2, 3], 0, async (value) => value + 1)
    expect(results).toEqual([2, 3, 4])
  })

  test('任一任务失败：整体拒绝并抛出第一个错误', async () => {
    await expect(
      mapLimit([1, 2, 3], 2, async (value) => {
        if (value === 2) throw new Error('坏了')
        return value
      }),
    ).rejects.toThrow('坏了')
  })
})

describe('createLimiter', () => {
  test('最多同时跑 limit 个任务，结束后放行排队的', async () => {
    const limit = createLimiter(2)
    let active = 0
    let peak = 0
    const task = async (value: number): Promise<number> =>
      limit(async () => {
        active += 1
        peak = Math.max(peak, active)
        await tick()
        active -= 1
        return value
      })
    expect(await Promise.all([1, 2, 3, 4, 5].map((value) => task(value)))).toEqual([1, 2, 3, 4, 5])
    expect(peak).toBe(2)
  })
})
