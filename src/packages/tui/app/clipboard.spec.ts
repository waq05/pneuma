/**
 * 剪贴板抽象：OSC 52 序列、控制符净化、平台命令、auto 回退与失败语义。
 *
 * @module dsc-tui/app/clipboard.spec
 */
import { describe, expect, test } from 'vitest'
import type { ClipboardRunner, ClipboardRunnerResult } from './clipboard.js'
import {
  CLIPBOARD_MAX_BYTES,
  OSC52_MAX_BYTES,
  clipboardSequence,
  copyText,
  nativeClipboardCommand,
  sanitizeClipboardText,
} from './clipboard.js'
import { tmuxPassthrough } from './capabilities.js'

interface RunCall {
  command: string
  args: string[]
  input: string
}

function recordingRunner(
  result?: ClipboardRunnerResult,
): { calls: RunCall[]; runner: ClipboardRunner } {
  const calls: RunCall[] = []
  const runner: ClipboardRunner = (command, args, input) => {
    calls.push({ command, args, input })
    return result
  }
  return { calls, runner }
}

describe('clipboardSequence / sanitizeClipboardText', () => {
  test('生成标准 OSC 52 序列（UTF-8 base64）', () => {
    expect(clipboardSequence('hello')).toBe('\x1b]52;c;aGVsbG8=\x07')
    const text = '你好, clipboard ✓'
    const sequence = clipboardSequence(text)
    expect(sequence.startsWith('\x1b]52;c;')).toBe(true)
    expect(sequence.endsWith('\x07')).toBe(true)
    const payload = sequence.slice('\x1b]52;c;'.length, -1)
    expect(Buffer.from(payload, 'base64').toString('utf8')).toBe(text)
  })

  test('控制字符进 base64 后不污染转义序列', () => {
    const sequence = clipboardSequence('a\x1b]0;evil\x07b')
    expect(sequence.startsWith('\x1b]52;c;')).toBe(true)
    expect(sequence.endsWith('\x07')).toBe(true)
    const payload = sequence.slice('\x1b]52;c;'.length, -1)
    expect(payload).toMatch(/^[A-Za-z0-9+/=]*$/)
    expect(payload).not.toMatch(/[\u0000-\u001f\u007f]/)
  })

  test('净化保留制表/换行/回车，剥掉其余 C0、DEL 与 C1', () => {
    const dirty = 'a\u0000b\u001b[31mc\u0007d\te\nf\rg\u007fh\u0085i'
    expect(sanitizeClipboardText(dirty)).toBe('ab[31mcd\te\nf\rghi')
  })
})

describe('nativeClipboardCommand', () => {
  test('平台命令：darwin pbcopy / win32 clip', () => {
    expect(nativeClipboardCommand('darwin', {})).toEqual({ command: 'pbcopy', args: [] })
    expect(nativeClipboardCommand('win32', {})).toEqual({ command: 'clip', args: [] })
  })

  test('Linux：Wayland 优先 wl-copy，X11 用 xclip -selection clipboard，默认 wl-copy', () => {
    expect(nativeClipboardCommand('linux', { WAYLAND_DISPLAY: 'wayland-0', DISPLAY: ':0' })).toEqual({
      command: 'wl-copy',
      args: [],
    })
    expect(nativeClipboardCommand('linux', { XDG_SESSION_TYPE: 'wayland' })).toEqual({
      command: 'wl-copy',
      args: [],
    })
    expect(nativeClipboardCommand('linux', { DISPLAY: ':0' })).toEqual({
      command: 'xclip',
      args: ['-selection', 'clipboard'],
    })
    expect(nativeClipboardCommand('linux', {})).toEqual({ command: 'wl-copy', args: [] })
  })
})

describe('copyText 前置校验：失败不碰剪贴板', () => {
  test('空串返回失败且不调用 runner/writer（各 method）', async () => {
    for (const method of ['auto', 'native', 'osc52'] as const) {
      const { calls, runner } = recordingRunner(true)
      const writes: string[] = []
      const result = await copyText('', {
        method,
        platform: 'darwin',
        env: {},
        runner,
        writeStdout: (data) => {
          writes.push(data)
        },
      })
      expect(result.ok).toBe(false)
      expect(result.method).toBe(method)
      expect(result.error).toContain('empty')
      expect(calls).toHaveLength(0)
      expect(writes).toHaveLength(0)
    }
  })

  test('只含控制字符的文本失败且不调用 runner/writer', async () => {
    const { calls, runner } = recordingRunner(true)
    const writes: string[] = []
    const result = await copyText('\u0000\u001b\u0007', {
      platform: 'darwin',
      env: {},
      runner,
      writeStdout: (data) => {
        writes.push(data)
      },
    })
    expect(result.ok).toBe(false)
    expect(result.error).toContain('control')
    expect(calls).toHaveLength(0)
    expect(writes).toHaveLength(0)
  })

  test('超过 maxBytes 时提前失败，不调用 runner/writer', async () => {
    const { calls, runner } = recordingRunner(true)
    const writes: string[] = []
    const result = await copyText('123456', {
      method: 'native',
      platform: 'darwin',
      env: {},
      maxBytes: 5,
      runner,
      writeStdout: (data) => {
        writes.push(data)
      },
    })
    expect(result).toMatchObject({ ok: false, method: 'native', bytes: 6 })
    expect(result.error).toContain('too large')
    expect(calls).toHaveLength(0)
    expect(writes).toHaveLength(0)
  })

  test('纯空白文本是合法内容，不会被当成空串', async () => {
    const { calls, runner } = recordingRunner(undefined)
    const result = await copyText('   ', { method: 'native', platform: 'darwin', env: {}, runner })
    expect(result.ok).toBe(true)
    expect(calls[0]?.input).toBe('   ')
  })
})

describe('native 路径', () => {
  test('成功：按平台命令传净化后的文本到 stdin', async () => {
    const { calls, runner } = recordingRunner(undefined)
    const result = await copyText('hello\u0000\tworld', {
      method: 'native',
      platform: 'darwin',
      env: {},
      runner,
    })
    expect(result).toEqual({
      ok: true,
      method: 'native',
      bytes: Buffer.byteLength('hello\tworld', 'utf8'),
    })
    expect(calls).toEqual([{ command: 'pbcopy', args: [], input: 'hello\tworld' }])
  })

  test('Linux X11 / Windows 命令透传', async () => {
    const linux = recordingRunner(true)
    const linuxResult = await copyText('x', {
      method: 'native',
      platform: 'linux',
      env: { DISPLAY: ':0' },
      runner: linux.runner,
    })
    expect(linuxResult.ok).toBe(true)
    expect(linux.calls[0]).toMatchObject({ command: 'xclip', args: ['-selection', 'clipboard'] })

    const win = recordingRunner({ ok: true })
    const winResult = await copyText('x', {
      method: 'native',
      platform: 'win32',
      env: {},
      runner: win.runner,
    })
    expect(winResult.ok).toBe(true)
    expect(win.calls[0]).toMatchObject({ command: 'clip', args: [] })
  })

  test('失败形态：返回 false / 错误对象 / 同步抛错 / 异步拒绝 / 未注入 runner', async () => {
    const falseRunner: ClipboardRunner = () => false
    expect(await copyText('x', { method: 'native', runner: falseRunner })).toMatchObject({
      ok: false,
      method: 'native',
    })

    const errorRunner: ClipboardRunner = () => ({ ok: false, error: 'no clipboard' })
    const objectError = await copyText('x', { method: 'native', runner: errorRunner })
    expect(objectError.ok).toBe(false)
    expect(objectError.error).toBe('no clipboard')

    const throwingRunner: ClipboardRunner = () => {
      throw new Error('spawn failed')
    }
    const thrown = await copyText('x', { method: 'native', runner: throwingRunner })
    expect(thrown.ok).toBe(false)
    expect(thrown.error).toContain('spawn failed')

    const rejectingRunner: ClipboardRunner = async () => {
      throw new Error('rejected')
    }
    const rejected = await copyText('x', { method: 'native', runner: rejectingRunner })
    expect(rejected.ok).toBe(false)
    expect(rejected.error).toContain('rejected')

    const missing = await copyText('x', { method: 'native' })
    expect(missing.ok).toBe(false)
    expect(missing.error).toContain('runner')
  })
})

describe('osc52 路径', () => {
  test('成功：writer 收到净化文本对应的 OSC 52 序列', async () => {
    const writes: string[] = []
    const result = await copyText('hello\u0000 world', {
      method: 'osc52',
      writeStdout: async (data) => {
        writes.push(data)
      },
    })
    expect(result).toMatchObject({ ok: true, method: 'osc52' })
    expect(result.bytes).toBe(Buffer.byteLength('hello world', 'utf8'))
    expect(writes).toEqual([clipboardSequence('hello world')])
  })

  test('未注入 writer / writer 抛错 / 异步拒绝都返回失败', async () => {
    const missing = await copyText('x', { method: 'osc52' })
    expect(missing).toMatchObject({ ok: false, method: 'osc52' })
    expect(missing.error).toContain('writer')

    const throwing = await copyText('x', {
      method: 'osc52',
      writeStdout: () => {
        throw new Error('stdout closed')
      },
    })
    expect(throwing.ok).toBe(false)
    expect(throwing.error).toContain('stdout closed')

    const rejecting = await copyText('x', {
      method: 'osc52',
      writeStdout: async () => {
        throw new Error('async boom')
      },
    })
    expect(rejecting.ok).toBe(false)
    expect(rejecting.error).toContain('async boom')
  })

  test('超过 OSC 52 默认字节上限时失败且不写序列', async () => {
    const writes: string[] = []
    const result = await copyText('a'.repeat(OSC52_MAX_BYTES + 1), {
      method: 'osc52',
      writeStdout: (data) => {
        writes.push(data)
      },
    })
    expect(result.ok).toBe(false)
    expect(result.error).toContain('too large')
    expect(writes).toHaveLength(0)
  })

  test('tmux 选项用 DCS 包装 OSC 52 序列', async () => {
    const writes: string[] = []
    const result = await copyText('hi', {
      method: 'osc52',
      tmux: true,
      writeStdout: (data) => {
        writes.push(data)
      },
    })
    expect(result.ok).toBe(true)
    expect(writes).toEqual([tmuxPassthrough(clipboardSequence('hi'))])
    expect(writes[0]?.startsWith('\x1bPtmux;\x1b\x1b]52;c;')).toBe(true)
  })
})

describe('auto 选择与回退', () => {
  test('本地环境：先 native，成功则不调用 writer', async () => {
    const { calls, runner } = recordingRunner(true)
    const writes: string[] = []
    const result = await copyText('local', {
      platform: 'darwin',
      env: {},
      runner,
      writeStdout: (data) => {
        writes.push(data)
      },
    })
    expect(result).toMatchObject({ ok: true, method: 'native' })
    expect(calls).toHaveLength(1)
    expect(writes).toHaveLength(0)
  })

  test('本地环境：native 失败回退 OSC 52', async () => {
    const order: string[] = []
    const runner: ClipboardRunner = () => {
      order.push('native')
      return false
    }
    const writes: string[] = []
    const result = await copyText('fallback', {
      platform: 'darwin',
      env: {},
      runner,
      writeStdout: (data) => {
        order.push('osc52')
        writes.push(data)
      },
    })
    expect(result).toMatchObject({ ok: true, method: 'osc52' })
    expect(order).toEqual(['native', 'osc52'])
    expect(writes).toEqual([clipboardSequence('fallback')])
  })

  test('全部失败：返回最后尝试的通道与合并错误', async () => {
    const runner: ClipboardRunner = () => ({ ok: false, error: 'clip missing' })
    const result = await copyText('both fail', {
      platform: 'linux',
      env: {},
      runner,
      writeStdout: () => {
        throw new Error('tty gone')
      },
    })
    expect(result.ok).toBe(false)
    expect(result.method).toBe('osc52')
    expect(result.error).toContain('native: clip missing')
    expect(result.error).toContain('osc52: OSC 52 write failed: tty gone')
  })

  test('SSH 会话：即使有 runner 也优先 OSC 52', async () => {
    const { calls, runner } = recordingRunner(true)
    const writes: string[] = []
    const result = await copyText('remote', {
      platform: 'linux',
      env: { SSH_CONNECTION: '1 2 3 4' },
      runner,
      writeStdout: (data) => {
        writes.push(data)
      },
    })
    expect(result).toMatchObject({ ok: true, method: 'osc52' })
    expect(calls).toHaveLength(0)
    expect(writes).toHaveLength(1)
  })

  test('SSH 会话：OSC 52 失败时回退 native', async () => {
    const order: string[] = []
    const runner: ClipboardRunner = () => {
      order.push('native')
      return true
    }
    const result = await copyText('remote fallback', {
      platform: 'linux',
      env: { SSH_TTY: '/dev/pts/1' },
      runner,
      writeStdout: () => {
        order.push('osc52')
        throw new Error('not supported')
      },
    })
    expect(result).toMatchObject({ ok: true, method: 'native' })
    expect(order).toEqual(['osc52', 'native'])
  })

  test('没有任何注入依赖时失败且说明原因', async () => {
    const result = await copyText('x', { platform: 'darwin', env: {} })
    expect(result).toMatchObject({ ok: false, method: 'auto' })
    expect(result.error).toContain('no clipboard runner or stdout writer')
  })

  test('只注入 writer 时自动走 osc52；只注入 runner 时自动走 native', async () => {
    const writes: string[] = []
    const onlyWriter = await copyText('w', {
      platform: 'darwin',
      env: {},
      writeStdout: (data) => {
        writes.push(data)
      },
    })
    expect(onlyWriter).toMatchObject({ ok: true, method: 'osc52' })
    expect(writes).toHaveLength(1)

    const { calls, runner } = recordingRunner(true)
    const onlyRunner = await copyText('r', {
      platform: 'darwin',
      env: { SSH_CONNECTION: '1 2 3 4' },
      runner,
    })
    expect(onlyRunner).toMatchObject({ ok: true, method: 'native' })
    expect(calls).toHaveLength(1)
  })

  test('默认字节上限常量满足 native > osc52', () => {
    expect(CLIPBOARD_MAX_BYTES).toBeGreaterThan(OSC52_MAX_BYTES)
    expect(OSC52_MAX_BYTES).toBe(96 * 1024)
    expect(CLIPBOARD_MAX_BYTES).toBe(1024 * 1024)
  })
})
