/**
 * 父进程掉线自退：stdin 管道关闭（end / close / error）时 worker 立即退出。
 *
 * @module @pneuma/local-asr/tests/parent-watch.spec
 */
import { PassThrough } from 'node:stream'
import { describe, expect, test } from 'vitest'
import { exitWhenParentGone } from '../parent-watch.js'

/** 等一个宏任务 + 微任务，让流事件派发完。 */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0))
}

describe('exitWhenParentGone', () => {
  test('父进程关闭 stdin（end）时退出，且只退出一次', async () => {
    const stdin = new PassThrough()
    const exits: number[] = []
    const stop = exitWhenParentGone(stdin, (code) => exits.push(code))
    stdin.end()
    await settle()
    expect(exits).toEqual([0])
    // 再触发 close / error 也不重复退出。
    stdin.destroy()
    await settle()
    expect(exits).toEqual([0])
    stop()
  })

  test('stdin 被直接销毁（close，无 end）也会退出', async () => {
    const stdin = new PassThrough()
    const exits: number[] = []
    const stop = exitWhenParentGone(stdin, (code) => exits.push(code))
    stdin.destroy()
    await settle()
    expect(exits).toEqual([0])
    stop()
  })

  test('取消监听后不再触发', async () => {
    const stdin = new PassThrough()
    const exits: number[] = []
    const stop = exitWhenParentGone(stdin, (code) => exits.push(code))
    stop()
    stdin.end()
    await settle()
    expect(exits).toEqual([])
  })
})
