/**
 * 终端标题：净化、格式化（spinner / Action Required / 可配项）、OSC 2 与控制器节流去重。
 *
 * @module dsc-tui/app/terminal-title.spec
 */
import { describe, expect, test } from 'vitest'
import {
  DEFAULT_TITLE_MAX_LENGTH,
  TitleController,
  createTitleRenderer,
  formatTerminalTitle,
  sanitizeTitle,
  titleSequence,
} from './terminal-title.js'

describe('sanitizeTitle', () => {
  test('剥 ANSI/OSC/控制符/BiDi，折叠空白并 trim', () => {
    expect(sanitizeTitle('  \x1b[31mHello\x1b[0m\n\tWorld  ')).toBe('Hello World')
    expect(sanitizeTitle('evil\x1b]0;x\x07\u202e!')).toBe('evil!')
    expect(sanitizeTitle('\u0000\u0007\u001b')).toBe('')
  })

  test('按码点截断，默认 200 上限并带省略号', () => {
    const long = sanitizeTitle('a'.repeat(300))
    expect(Array.from(long)).toHaveLength(DEFAULT_TITLE_MAX_LENGTH)
    expect(long.endsWith('…')).toBe(true)
    expect(long.startsWith('a'.repeat(DEFAULT_TITLE_MAX_LENGTH - 1))).toBe(true)

    expect(sanitizeTitle('hello', 3)).toBe('he…')
    expect(sanitizeTitle('hello', 1)).toBe('…')
    expect(sanitizeTitle('hello', 0)).toBe('')
    expect(sanitizeTitle('hello', -5)).toBe('')
    expect(sanitizeTitle('hello', Number.POSITIVE_INFINITY)).toBe('hello')
    expect(sanitizeTitle('你好世界', 3)).toBe('你好…')
  })
})

describe('formatTerminalTitle', () => {
  test('默认格式 Numa · <title> 与可配项', () => {
    expect(formatTerminalTitle({ sessionTitle: 'Fix tests' })).toBe('Numa · Fix tests')
    expect(formatTerminalTitle({})).toBe('Numa')
    expect(formatTerminalTitle({ sessionTitle: 'Fix tests', appName: 'Pneuma' })).toBe(
      'Pneuma · Fix tests',
    )
    expect(
      formatTerminalTitle({ sessionTitle: 'Fix tests', appName: 'Pneuma', separator: ' | ' }),
    ).toBe('Pneuma | Fix tests')
    expect(formatTerminalTitle({ sessionTitle: 'Only title', showAppName: false })).toBe(
      'Only title',
    )
    expect(formatTerminalTitle({ showAppName: false })).toBe('')
    expect(formatTerminalTitle({ appName: '', sessionTitle: 'Title' })).toBe('Title')
    expect(formatTerminalTitle({ sessionTitle: '' })).toBe('Numa')
  })

  test('运行中 spinner 帧（默认帧表 / 自定义帧 / 字符串帧）', () => {
    expect(formatTerminalTitle({ sessionTitle: 'Work', state: 'running' })).toBe(
      '⠋ Numa · Work',
    )
    expect(formatTerminalTitle({ sessionTitle: 'Work', state: 'running', spinnerFrame: 1 })).toBe(
      '⠙ Numa · Work',
    )
    expect(formatTerminalTitle({ sessionTitle: 'Work', state: 'running', spinnerFrame: 10 })).toBe(
      '⠋ Numa · Work',
    )
    expect(formatTerminalTitle({ sessionTitle: 'Work', state: 'running', spinnerFrame: -1 })).toBe(
      '⠙ Numa · Work',
    )
    expect(
      formatTerminalTitle({
        sessionTitle: 'Work',
        state: 'running',
        spinnerFrame: 3,
        spinnerFrames: ['a', 'b'],
      }),
    ).toBe('b Numa · Work')
    expect(
      formatTerminalTitle({ sessionTitle: 'Work', state: 'running', spinnerFrame: '◐' }),
    ).toBe('◐ Numa · Work')
    expect(
      formatTerminalTitle({ sessionTitle: 'Work', state: 'running', spinnerFrame: 1, spinnerSeparator: ' ' }),
    ).toBe('⠙ Numa · Work')
    expect(formatTerminalTitle({ showAppName: false, state: 'running', spinnerFrame: 0 })).toBe('⠋')
    expect(formatTerminalTitle({ sessionTitle: 'Work', state: 'idle', spinnerFrame: 1 })).toBe(
      'Numa · Work',
    )
  })

  test('等待审批/需要操作显示 [ ! ] Action Required，优先于 spinner', () => {
    expect(formatTerminalTitle({ sessionTitle: 'x', actionRequired: true })).toBe(
      '[ ! ] Action Required — Numa · x',
    )
    expect(formatTerminalTitle({ sessionTitle: 'x', state: 'waiting' })).toBe(
      '[ ! ] Action Required — Numa · x',
    )
    expect(formatTerminalTitle({ sessionTitle: 'x', state: 'action-required' })).toBe(
      '[ ! ] Action Required — Numa · x',
    )
    expect(formatTerminalTitle({ showAppName: false, actionRequired: true })).toBe(
      '[ ! ] Action Required',
    )
    expect(
      formatTerminalTitle({
        sessionTitle: 'x',
        actionRequired: true,
        actionRequiredLabel: 'NEED INPUT',
        actionRequiredSeparator: ' | ',
      }),
    ).toBe('NEED INPUT | Numa · x')
    expect(
      formatTerminalTitle({
        sessionTitle: 'x',
        state: 'running',
        actionRequired: true,
        spinnerFrame: 0,
      }),
    ).toBe('[ ! ] Action Required — Numa · x')
  })

  test('净化标题内容并支持最终长度上限', () => {
    const title = formatTerminalTitle({ sessionTitle: 'a\nb\x1b[31mc' })
    expect(title).toBe('Numa · a bc')
    expect(title).not.toMatch(/[\u0000-\u001f\u007f]/)

    const truncated = formatTerminalTitle({ sessionTitle: 'abcdef', maxLength: 10 })
    expect(Array.from(truncated)).toHaveLength(10)
    expect(truncated).toBe('Numa · ab…')
  })
})

describe('titleSequence', () => {
  test('生成 OSC 2 序列并净化控制符/换行', () => {
    expect(titleSequence('Numa · Fix')).toBe('\x1b]2;Numa · Fix\x07')
    expect(titleSequence('Hi\nThere\x1b]0;evil\x07')).toBe('\x1b]2;Hi There\x07')
    expect(titleSequence('')).toBe('\x1b]2;\x07')
  })
})

describe('TitleController / createTitleRenderer', () => {
  test('首次立即写、相同标题去重、节流窗口挂起并在到期后写最新值', () => {
    let time = 0
    const writes: string[] = []
    const controller = createTitleRenderer({
      writer: (data) => writes.push(data),
      throttleMs: 100,
      now: () => time,
    })
    expect(controller).toBeInstanceOf(TitleController)
    expect(controller.current()).toBeNull()

    expect(controller.update('A')).toBe(true)
    expect(controller.current()).toBe('A')
    expect(writes).toEqual([titleSequence('A')])
    expect(controller.update('A')).toBe(false)
    expect(writes).toHaveLength(1)

    time = 40
    expect(controller.update('B')).toBe(false)
    expect(controller.current()).toBe('A')
    time = 50
    expect(controller.update('B')).toBe(false)
    expect(controller.update('C')).toBe(false)
    expect(controller.flush(false)).toBe(false)
    expect(writes).toHaveLength(1)

    expect(controller.flush()).toBe(true)
    expect(writes[1]).toBe(titleSequence('C'))
    expect(controller.current()).toBe('C')
    expect(controller.flush()).toBe(false)

    time = 120 // 距上次写入 (50) 70ms，仍在窗口内
    expect(controller.update('D')).toBe(false)
    time = 150 // 窗口到期：同一挂起标题此时应真正写入
    expect(controller.update('D')).toBe(true)
    expect(writes[2]).toBe(titleSequence('D'))
    expect(controller.current()).toBe('D')
  })

  test('回到已写标题会取消挂起；immediate 跳过节流', () => {
    let time = 0
    const writes: string[] = []
    const controller = new TitleController({
      writer: (data) => writes.push(data),
      throttleMs: 100,
      now: () => time,
    })
    expect(controller.update('A')).toBe(true)
    time = 10
    expect(controller.update('B')).toBe(false)
    time = 20
    expect(controller.update('A')).toBe(false) // 取消 pending B
    time = 500
    expect(controller.flush()).toBe(false)
    expect(writes).toEqual([titleSequence('A')])

    time = 510
    expect(controller.update('B', { immediate: true })).toBe(true)
    expect(writes[1]).toBe(titleSequence('B'))
    time = 520
    expect(controller.update('C')).toBe(false)
    time = 530
    expect(controller.update('D')).toBe(false)
    expect(controller.flush()).toBe(true)
    expect(writes[2]).toBe(titleSequence('D'))
  })

  test('默认节流 100ms、净化后的标题参与去重、支持 { write } writer', () => {
    let time = 0
    const writes: string[] = []
    const controller = new TitleController({
      writer: {
        write: (data) => {
          writes.push(data)
        },
      },
      now: () => time,
    })
    expect(controller.update('  Hi\x1b[31m  ')).toBe(true)
    expect(controller.current()).toBe('Hi')
    expect(writes).toEqual([titleSequence('Hi')])
    expect(controller.update(' Hi ')).toBe(false)

    time = 50
    expect(controller.update('Next')).toBe(false)
    time = 100
    expect(controller.update('Next')).toBe(true)
    expect(writes).toEqual([titleSequence('Hi'), titleSequence('Next')])
  })

  test('setTitle 经格式化后写入', () => {
    const writes: string[] = []
    const controller = new TitleController({
      writer: (data) => writes.push(data),
      throttleMs: 0,
      now: () => 0,
    })
    expect(
      controller.setTitle({ sessionTitle: 'Fix', state: 'running', spinnerFrame: 0 }),
    ).toBe(true)
    expect(controller.current()).toBe('⠋ Numa · Fix')
    expect(writes).toEqual([titleSequence('⠋ Numa · Fix')])

    expect(controller.setTitle({ sessionTitle: 'Fix', state: 'running', spinnerFrame: 1 })).toBe(
      true,
    )
    expect(controller.current()).toBe('⠙ Numa · Fix')
    expect(writes[1]).toBe(titleSequence('⠙ Numa · Fix'))
  })

  test('writer 抛错返回 false 且保持状态；dispose 后不再写入', () => {
    let fail = true
    const writes: string[] = []
    const controller = new TitleController({
      writer: (data) => {
        if (fail) throw new Error('tty closed')
        writes.push(data)
      },
      throttleMs: 0,
      now: () => 0,
    })
    expect(controller.update('A')).toBe(false)
    expect(controller.current()).toBeNull()
    fail = false
    expect(controller.update('A')).toBe(true)
    expect(controller.current()).toBe('A')
    expect(writes).toEqual([titleSequence('A')])

    controller.dispose()
    expect(controller.update('B')).toBe(false)
    expect(controller.update('C', { immediate: true })).toBe(false)
    expect(controller.flush()).toBe(false)
    expect(writes).toEqual([titleSequence('A')])
    expect(controller.current()).toBe('A')
  })
})
