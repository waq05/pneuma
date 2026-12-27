/**
 * 信号兜底恢复：SIGTERM / SIGINT / SIGHUP（Win 加 SIGBREAK）同步恢复终端后重投信号。
 *
 * @module dsc-tui/app/signal-restore.spec
 */
import { EventEmitter } from 'node:events'
import { describe, expect, test } from 'vitest'
import { installTerminalSignalRestore, type SignalProcessLike } from './signal-restore.js'

function fakeProcess(pid = 4242): {
  target: SignalProcessLike
  emitter: EventEmitter
  kills: Array<[number, string | number | undefined]>
  exits: Array<number | undefined>
  listenCount: (event: string) => number
} {
  const emitter = new EventEmitter()
  const kills: Array<[number, string | number | undefined]> = []
  const exits: Array<number | undefined> = []
  const target: SignalProcessLike = {
    on: (event, listener) => emitter.on(event, listener),
    removeListener: (event, listener) => emitter.removeListener(event, listener),
    kill: (targetPid, signal) => {
      kills.push([targetPid, signal])
      return true
    },
    exit: (code) => {
      exits.push(code)
    },
    pid,
  }
  return {
    target,
    emitter,
    kills,
    exits,
    listenCount: (event) => emitter.listenerCount(event),
  }
}

describe('installTerminalSignalRestore', () => {
  test('收到 SIGTERM 同步恢复并移除监听、重投原信号；只执行一次', () => {
    const { target, emitter, kills, exits, listenCount } = fakeProcess()
    const events: string[] = []
    const dispose = installTerminalSignalRestore(target, () => events.push('restore'), 'linux')
    expect(listenCount('SIGTERM')).toBe(1)
    expect(listenCount('SIGINT')).toBe(1)
    expect(listenCount('SIGHUP')).toBe(1)
    expect(listenCount('SIGBREAK')).toBe(0)

    emitter.emit('SIGTERM')
    expect(events).toEqual(['restore'])
    expect(kills).toEqual([[4242, 'SIGTERM']])
    expect(exits).toEqual([])
    expect(listenCount('SIGTERM')).toBe(0)
    expect(listenCount('SIGINT')).toBe(0)

    // 再触发不会重复恢复
    emitter.emit('SIGTERM')
    expect(events).toEqual(['restore'])
    dispose()
  })

  test('Windows 额外监听 SIGBREAK（Ctrl+Break）；kill 失败时按信号码退出兜底', () => {
    const { target, emitter, exits } = fakeProcess(0)
    const events: string[] = []
    installTerminalSignalRestore(target, () => events.push('restore'), 'win32')
    expect(emitter.listenerCount('SIGBREAK')).toBe(1)
    emitter.emit('SIGBREAK')
    expect(events).toEqual(['restore'])
    expect(exits).toEqual([149])
  })

  test('返回的卸载函数摘掉所有监听', () => {
    const { target, emitter } = fakeProcess()
    const dispose = installTerminalSignalRestore(target, () => {}, 'linux')
    dispose()
    expect(emitter.listenerCount('SIGTERM')).toBe(0)
    expect(emitter.listenerCount('SIGINT')).toBe(0)
    expect(emitter.listenerCount('SIGHUP')).toBe(0)
  })
})
