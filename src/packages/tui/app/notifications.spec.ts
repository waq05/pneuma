/**
 * 通知协议：OSC 9 / OSC 777 / BEL / tmux 包装、净化、字节上限与条件/事件过滤。
 *
 * @module dsc-tui/app/notifications.spec
 */
import { describe, expect, test } from 'vitest'
import { tmuxPassthrough } from './capabilities.js'
import {
  NOTIFICATION_EVENTS,
  NOTIFICATION_MAX_BYTES,
  formatNotification,
  notifyTerminal,
  resolveNotificationMethod,
  sanitizeNotificationText,
} from './notifications.js'

describe('formatNotification', () => {
  test('off / bel / 空内容的协议输出', () => {
    expect(formatNotification('Title', 'Body', 'off')).toBe('')
    expect(formatNotification('Title', 'Body', 'bel')).toBe('\x07')
    expect(formatNotification('', '', 'bel')).toBe('\x07')
    expect(formatNotification('', '', 'osc9')).toBe('')
    expect(formatNotification('', '', 'osc777')).toBe('')
  })

  test('OSC 9 把标题与正文合成单条消息', () => {
    expect(formatNotification('Build', 'done', 'osc9')).toBe('\x1b]9;Build: done\x07')
    expect(formatNotification('Only title', '', 'osc9')).toBe('\x1b]9;Only title\x07')
    expect(formatNotification('', 'Only body', 'osc9')).toBe('\x1b]9;Only body\x07')
  })

  test('OSC 777 使用 notify 固定字段并分离标题/正文', () => {
    expect(formatNotification('Build', 'done', 'osc777')).toBe('\x1b]777;notify;Build;done\x07')
    expect(formatNotification('', 'body', 'osc777')).toBe('\x1b]777;notify;;body\x07')
    expect(formatNotification('title', '', 'osc777')).toBe('\x1b]777;notify;title;\x07')
  })

  test('auto 规则：OSC 9 优先，其次 OSC 777，最后 BEL', () => {
    expect(resolveNotificationMethod('auto', {})).toBe('bel')
    expect(resolveNotificationMethod('auto', { supportsOsc9: true })).toBe('osc9')
    expect(resolveNotificationMethod('auto', { supportsOsc777: true })).toBe('osc777')
    expect(
      resolveNotificationMethod('auto', {
        capabilities: { supportsOsc9: true, supportsOsc777: true },
      }),
    ).toBe('osc9')
    expect(
      resolveNotificationMethod('auto', { capabilities: { supportsOsc777: true } }),
    ).toBe('osc777')
    expect(resolveNotificationMethod('osc777', { supportsOsc9: true })).toBe('osc777')
    expect(resolveNotificationMethod('osc9', { supportsOsc777: true })).toBe('osc9')
    expect(resolveNotificationMethod('bel', { supportsOsc9: true })).toBe('bel')
    expect(resolveNotificationMethod('off', { supportsOsc9: true })).toBe('off')

    expect(formatNotification('T', 'B', 'auto', { supportsOsc9: true })).toBe('\x1b]9;T: B\x07')
    expect(formatNotification('T', 'B', 'auto', { supportsOsc777: true })).toBe(
      '\x1b]777;notify;T;B\x07',
    )
    expect(formatNotification('T', 'B', 'auto', {})).toBe('\x07')
  })

  test('净化控制字符/ANSI/BiDi 并把换行压成单行', () => {
    expect(sanitizeNotificationText('a\x1b[31mb\x07c\n d\t e')).toBe('abc d e')
    expect(sanitizeNotificationText('x\u202ey')).toBe('xy')
    const sequence = formatNotification(
      'Hi\x1b]0;evil\x07\nWorld',
      'line1\nline2\t!',
      'osc9',
    )
    expect(sequence).toBe('\x1b]9;Hi World: line1 line2 !\x07')
    expect(sequence.slice(5, -1)).not.toMatch(/[\u0000-\u001f\u007f]/)
  })

  test('文本负载默认 4 KiB 上限，按 code point 截断', () => {
    expect(NOTIFICATION_MAX_BYTES).toBe(4 * 1024)
    const ascii = formatNotification('', 'x'.repeat(5000), 'osc9')
    const asciiPayload = ascii.slice('\x1b]9;'.length, -1)
    expect(Buffer.byteLength(asciiPayload, 'utf8')).toBe(NOTIFICATION_MAX_BYTES)

    const cjk = formatNotification('', '你'.repeat(2000), 'osc9')
    const cjkPayload = cjk.slice('\x1b]9;'.length, -1)
    expect(Buffer.byteLength(cjkPayload, 'utf8')).toBeLessThanOrEqual(NOTIFICATION_MAX_BYTES)
    expect(cjkPayload).toMatch(/^你+$/)
    expect(cjkPayload.length).toBeGreaterThan(0)
  })

  test('自定义 maxBytes 约束 osc9 与 osc777 的标题/正文', () => {
    expect(formatNotification('', 'abcdefgh', 'osc9', { maxBytes: 5 })).toBe('\x1b]9;abcde\x07')
    expect(formatNotification('ab', 'cdefgh', 'osc777', { maxBytes: 5 })).toBe(
      '\x1b]777;notify;ab;cde\x07',
    )
    expect(formatNotification('abcdef', 'x', 'osc777', { maxBytes: 3 })).toBe(
      '\x1b]777;notify;abc;\x07',
    )
  })

  test('tmux 下 OSC 序列套 DCS 包装，BEL 不包装', () => {
    expect(formatNotification('T', 'B', 'osc9', { isTmux: true })).toBe(
      tmuxPassthrough('\x1b]9;T: B\x07'),
    )
    expect(formatNotification('T', 'B', 'osc777', { capabilities: { isTmux: true } })).toBe(
      tmuxPassthrough('\x1b]777;notify;T;B\x07'),
    )
    expect(formatNotification('T', 'B', 'bel', { isTmux: true })).toBe('\x07')
  })
})

describe('notifyTerminal 过滤与注入', () => {
  test('默认条件（失焦才通知）：focused=false 发送，focused=true 跳过', () => {
    const writes: string[] = []
    const sent = notifyTerminal((data) => writes.push(data), {
      title: 'Turn',
      body: 'complete',
      method: 'osc9',
      focused: false,
    })
    expect(sent.sent).toBe(true)
    expect(sent.method).toBe('osc9')
    expect(sent.sequence).toBe('\x1b]9;Turn: complete\x07')
    expect(writes).toEqual([sent.sequence])
    expect(sent.bytes).toBe(Buffer.byteLength('\x1b]9;Turn: complete\x07', 'utf8'))

    const writes2: string[] = []
    const skipped = notifyTerminal((data) => writes2.push(data), {
      title: 'Turn',
      body: 'complete',
      method: 'osc9',
      focused: true,
    })
    expect(skipped.sent).toBe(false)
    expect(skipped.reason).toBe('focused')
    expect(writes2).toHaveLength(0)
  })

  test('condition=always 忽略焦点；condition=focus 是 unfocused 别名', () => {
    const writes: string[] = []
    const always = notifyTerminal((data) => writes.push(data), {
      title: 'T',
      method: 'osc9',
      condition: 'always',
      focused: true,
    })
    expect(always.sent).toBe(true)
    expect(writes).toHaveLength(1)

    const focusAlias = notifyTerminal((data) => writes.push(data), {
      title: 'T',
      method: 'osc9',
      condition: 'focus',
      focused: true,
    })
    expect(focusAlias.sent).toBe(false)
    expect(focusAlias.reason).toBe('focused')
    expect(writes).toHaveLength(1)
  })

  test('事件类型过滤：默认全部允许，events 白名单可裁剪', () => {
    for (const event of NOTIFICATION_EVENTS) {
      const writes: string[] = []
      const result = notifyTerminal((data) => writes.push(data), {
        title: 'T',
        method: 'bel',
        event,
        focused: false,
      })
      expect(result.sent).toBe(true)
      expect(writes).toEqual(['\x07'])
    }

    const writes: string[] = []
    const writer = (data: string): void => {
      writes.push(data)
    }
    expect(
      notifyTerminal(writer, {
        title: 'T',
        method: 'bel',
        event: 'approvals',
        events: ['approvals', 'turn-complete'],
      }).sent,
    ).toBe(true)
    expect(
      notifyTerminal(writer, {
        title: 'T',
        method: 'bel',
        event: 'turn-complete',
        events: ['approvals', 'turn-complete'],
      }).sent,
    ).toBe(true)
    const skipped = notifyTerminal(writer, {
      title: 'T',
      method: 'bel',
      event: 'questions',
      events: ['approvals', 'turn-complete'],
    })
    expect(skipped.sent).toBe(false)
    expect(skipped.reason).toBe('event-filtered:questions')
    expect(writes).toHaveLength(2)
  })

  test('事件过滤先于焦点过滤；off 最先短路', () => {
    const eventSkipped = notifyTerminal(() => {}, {
      title: 'T',
      method: 'osc9',
      event: 'questions',
      events: ['approvals'],
      focused: true,
    })
    expect(eventSkipped.sent).toBe(false)
    expect(eventSkipped.reason).toBe('event-filtered:questions')

    const off = notifyTerminal(() => {}, {
      title: 'T',
      method: 'off',
      event: 'questions',
      events: ['approvals'],
      focused: true,
    })
    expect(off.sent).toBe(false)
    expect(off.method).toBe('off')
    expect(off.reason).toBe('disabled')
  })

  test('auto 依据注入的 capabilities 选择协议', () => {
    const writes: string[] = []
    const osc9 = notifyTerminal((data) => writes.push(data), {
      title: 'T',
      body: 'B',
      capabilities: { supportsOsc9: true },
    })
    expect(osc9.sent).toBe(true)
    expect(osc9.method).toBe('osc9')
    expect(writes[0]).toBe('\x1b]9;T: B\x07')

    const osc777 = notifyTerminal((data) => writes.push(data), {
      title: 'T',
      body: 'B',
      capabilities: { supportsOsc777: true },
    })
    expect(osc777.method).toBe('osc777')
    expect(writes[1]).toBe('\x1b]777;notify;T;B\x07')

    const bel = notifyTerminal((data) => writes.push(data), {
      title: 'T',
      body: 'B',
      capabilities: {},
    })
    expect(bel.method).toBe('bel')
    expect(writes[2]).toBe('\x07')
  })

  test('writer 可为 { write } 对象；tmux 包装生效', () => {
    const writes: string[] = []
    const result = notifyTerminal(
      {
        write: (data) => {
          writes.push(data)
        },
      },
      {
        title: 'T',
        body: 'B',
        method: 'osc9',
        isTmux: true,
      },
    )
    expect(result.sent).toBe(true)
    expect(writes).toEqual([tmuxPassthrough('\x1b]9;T: B\x07')])
  })

  test('空内容不写 OSC 通知；BEL 仍可响铃', () => {
    const writes: string[] = []
    const empty = notifyTerminal((data) => writes.push(data), {
      title: '',
      body: '',
      method: 'osc9',
    })
    expect(empty.sent).toBe(false)
    expect(empty.reason).toBe('empty')
    expect(writes).toHaveLength(0)

    const bel = notifyTerminal((data) => writes.push(data), { title: '', body: '', method: 'bel' })
    expect(bel.sent).toBe(true)
    expect(writes).toEqual(['\x07'])
  })

  test('writer 抛错折叠为 sent=false，不向外抛出', () => {
    const result = notifyTerminal(
      () => {
        throw new Error('stdout closed')
      },
      { title: 'T', method: 'osc9' },
    )
    expect(result.sent).toBe(false)
    expect(result.method).toBe('osc9')
    expect(result.reason).toContain('write failed')
    expect(result.reason).toContain('stdout closed')
    expect(result.sequence).toBe('\x1b]9;T\x07')
  })
})
