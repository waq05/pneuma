/**
 * 外部编辑器终端交接：退出/恢复备用屏与协议、摘/恢复 stdin readable 监听与 raw mode。
 *
 * @module dsc-tui/app/terminal-handoff.spec
 */
import { EventEmitter } from 'node:events'
import { describe, expect, test } from 'vitest'
import { suspendTerminalForEditor } from './terminal-handoff.js'

class FakeStdin extends EventEmitter {
  isTTY = true
  isRaw = true
  rawModes: boolean[] = []
  resumed = 0
  setRawMode(mode: boolean): void {
    this.rawModes.push(mode)
    this.isRaw = mode
  }
  resume(): void {
    this.resumed += 1
  }
}

function fakeStdout(isTTY = true): { stream: { isTTY: boolean; write: (data: string) => boolean }; writes: string[] } {
  const writes: string[] = []
  return {
    writes,
    stream: {
      isTTY,
      write: (data: string) => {
        writes.push(data)
        return true
      },
    },
  }
}

describe('suspendTerminalForEditor', () => {
  test('TTY：退出备用屏/关协议/关 raw mode/摘 readable 监听，restore 全恢复且幂等', () => {
    const stdin = new FakeStdin()
    const listener = (): void => {}
    stdin.on('readable', listener)
    const stdout = fakeStdout(true)
    const restore = suspendTerminalForEditor({
      stdin,
      stdout: stdout.stream,
      rawMode: false,
      supportsBracketedPaste: true,
      supportsFocusEvents: true,
      supportsKittyKeyboard: true,
    })

    const leave = stdout.writes.join('')
    expect(leave).toContain('\x1b[?1049l')
    expect(leave).toContain('\x1b[?1000;1002;1003;1006l')
    expect(leave).toContain('\x1b[?2004l')
    expect(leave).toContain('\x1b[?1004l')
    expect(leave).toContain('\x1b[<u')
    expect(leave).toContain('\x1b[?25h')
    expect(stdin.rawModes).toEqual([false])
    expect(stdin.listenerCount('readable')).toBe(0)

    restore()
    const enter = stdout.writes.join('')
    expect(enter).toContain('\x1b[?1049h')
    expect(enter).toContain('\x1b[?1000;1002;1003;1006h')
    expect(enter).toContain('\x1b[?2004h')
    expect(enter).toContain('\x1b[?1004h')
    expect(enter).toContain('\x1b[>1u')
    expect(stdin.rawModes).toEqual([false, true])
    expect(stdin.listenerCount('readable')).toBe(1)
    expect(stdin.resumed).toBe(1)

    const writesAfter = stdout.writes.length
    restore()
    expect(stdout.writes.length).toBe(writesAfter)
  })

  test('非 TTY：空操作；rawMode：不写备用屏与鼠标协议', () => {
    const stdin = new FakeStdin()
    const nonTTY = fakeStdout(false)
    const noop = suspendTerminalForEditor({ stdin, stdout: nonTTY.stream })
    noop()
    expect(nonTTY.writes).toEqual([])

    const rawStdin = new FakeStdin()
    const rawOut = fakeStdout(true)
    const rawMode = suspendTerminalForEditor({ stdin: rawStdin, stdout: rawOut.stream, rawMode: true })
    rawMode()
    const text = rawOut.writes.join('')
    expect(text).not.toContain('\x1b[?1049l')
    expect(text).not.toContain('\x1b[?1049h')
    expect(text).not.toContain('\x1b[?1000;1002;1003;1006l')
  })
})
