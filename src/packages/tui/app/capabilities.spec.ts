/**
 * 终端能力纯探测：颜色级别、终端家族协议、tmux/screen/WSL/SSH、无障碍与序列辅助。
 *
 * @module dsc-tui/app/capabilities.spec
 */
import { describe, expect, test } from 'vitest'
import {
  bracketedPasteDisable,
  bracketedPasteEnable,
  detectCapabilities,
  focusDisable,
  focusEnable,
  mouseDisable,
  mouseEnable,
  sanitizeTerminalText,
  tmuxPassthrough,
} from './capabilities.js'

const PROTOCOL_KEYS = [
  'supportsOsc8',
  'supportsOsc52',
  'supportsOsc9',
  'supportsOsc777',
  'supportsOsc22',
  'supportsBracketedPaste',
  'supportsFocusEvents',
  'supportsKittyKeyboard',
  'supportsSynchronizedOutput',
  'supportsKittyGraphics',
  'supportsSixel',
  'supportsITerm2Images',
] as const

describe('基础字段与颜色级别', () => {
  test('非 TTY / TERM=dumb 关闭全部交互协议与颜色', () => {
    const nonTty = detectCapabilities(
      { TERM: 'xterm-256color', WT_SESSION: '1', COLORTERM: 'truecolor' },
      { isTTY: false, columns: 120, rows: 40 },
    )
    expect(nonTty.isTTY).toBe(false)
    expect(nonTty.columns).toBe(120)
    expect(nonTty.rows).toBe(40)
    expect(nonTty.colorLevel).toBe(0)
    for (const key of PROTOCOL_KEYS) expect(nonTty[key]).toBe(false)

    const dumb = detectCapabilities({ TERM: 'dumb' }, { isTTY: true })
    expect(dumb.isTTY).toBe(true)
    expect(dumb.colorLevel).toBe(0)
    for (const key of PROTOCOL_KEYS) expect(dumb[key]).toBe(false)
  })

  test('isTTY 默认按 TERM 推断；columns/rows 支持 env 与入参覆盖', () => {
    expect(detectCapabilities({}).isTTY).toBe(false)
    expect(detectCapabilities({ TERM: 'xterm' }).isTTY).toBe(true)
    expect(detectCapabilities({ TERM: 'dumb' }).isTTY).toBe(false)

    const defaults = detectCapabilities({ TERM: 'xterm' })
    expect(defaults.columns).toBe(80)
    expect(defaults.rows).toBe(24)

    const fromEnv = detectCapabilities({ TERM: 'xterm', COLUMNS: '132', LINES: '43' })
    expect(fromEnv.columns).toBe(132)
    expect(fromEnv.rows).toBe(43)

    const fromOptions = detectCapabilities(
      { TERM: 'xterm', COLUMNS: '132', LINES: '43' },
      { columns: 100, rows: 30 },
    )
    expect(fromOptions.columns).toBe(100)
    expect(fromOptions.rows).toBe(30)
  })

  test('颜色级别：FORCE_COLOR 最高优先，其次 NO_COLOR，再按 COLORTERM/TERM', () => {
    expect(detectCapabilities({ FORCE_COLOR: '3', NO_COLOR: '1' }, { isTTY: false }).colorLevel).toBe(3)
    expect(detectCapabilities({ FORCE_COLOR: '0' }, { isTTY: true }).colorLevel).toBe(0)
    expect(detectCapabilities({ FORCE_COLOR: '' }, { isTTY: false }).colorLevel).toBe(1)
    expect(detectCapabilities({ FORCE_COLOR: 'true' }, { isTTY: false }).colorLevel).toBe(1)
    expect(detectCapabilities({ FORCE_COLOR: '2' }, { isTTY: false }).colorLevel).toBe(2)
    expect(detectCapabilities({ FORCE_COLOR: '4' }, { isTTY: false }).colorLevel).toBe(3)
    expect(detectCapabilities({ FORCE_COLOR: 'weird' }, { isTTY: false }).colorLevel).toBe(1)

    expect(detectCapabilities({ TERM: 'xterm-256color', NO_COLOR: '1' }).colorLevel).toBe(0)
    expect(detectCapabilities({ TERM: 'xterm-256color', NO_COLOR: '' }).colorLevel).toBe(2)
    expect(detectCapabilities({ TERM: 'xterm', COLORTERM: 'truecolor' }).colorLevel).toBe(3)
    expect(detectCapabilities({ TERM: 'xterm', COLORTERM: '24bit' }).colorLevel).toBe(3)
    expect(detectCapabilities({ TERM: 'xterm-direct' }).colorLevel).toBe(3)
    expect(detectCapabilities({ TERM: 'xterm-256color' }).colorLevel).toBe(2)
    expect(detectCapabilities({ TERM: 'xterm', COLORTERM: '256' }).colorLevel).toBe(2)
    expect(detectCapabilities({ TERM: 'xterm' }).colorLevel).toBe(1)
    expect(detectCapabilities({}, { isTTY: true }).colorLevel).toBe(1)
  })
})

describe('终端家族协议能力', () => {
  test('Windows Terminal', () => {
    const caps = detectCapabilities({
      TERM: 'xterm-256color',
      TERM_PROGRAM: 'Windows Terminal',
      WT_SESSION: 'abc',
    })
    expect(caps).toMatchObject({
      supportsOsc8: true,
      supportsOsc52: true,
      supportsOsc9: true,
      supportsOsc777: false,
      supportsOsc22: false,
      supportsBracketedPaste: true,
      supportsFocusEvents: true,
      supportsKittyKeyboard: false,
      supportsSynchronizedOutput: true,
      supportsKittyGraphics: false,
      supportsSixel: false,
      supportsITerm2Images: false,
    })
  })

  test('iTerm2', () => {
    const caps = detectCapabilities({
      TERM: 'xterm-256color',
      TERM_PROGRAM: 'iTerm.app',
      ITERM_SESSION_ID: 'w0t0p0',
      COLORTERM: 'truecolor',
    })
    expect(caps.colorLevel).toBe(3)
    expect(caps).toMatchObject({
      supportsOsc8: true,
      supportsOsc52: true,
      supportsOsc9: true,
      supportsOsc777: false,
      supportsOsc22: true,
      supportsBracketedPaste: true,
      supportsFocusEvents: true,
      supportsKittyKeyboard: false,
      supportsSynchronizedOutput: true,
      supportsKittyGraphics: false,
      supportsSixel: false,
      supportsITerm2Images: true,
    })
  })

  test('kitty', () => {
    const caps = detectCapabilities({ TERM: 'xterm-kitty', KITTY_WINDOW_ID: '1' })
    expect(caps).toMatchObject({
      supportsOsc8: true,
      supportsOsc52: true,
      supportsOsc9: true,
      supportsOsc22: true,
      supportsBracketedPaste: true,
      supportsFocusEvents: true,
      supportsKittyKeyboard: true,
      supportsSynchronizedOutput: true,
      supportsKittyGraphics: true,
      supportsSixel: false,
      supportsITerm2Images: false,
    })
  })

  test('WezTerm', () => {
    const caps = detectCapabilities({
      TERM: 'xterm-256color',
      TERM_PROGRAM: 'WezTerm',
      WEZTERM_PANE: '0',
    })
    expect(caps).toMatchObject({
      supportsOsc8: true,
      supportsOsc52: true,
      supportsOsc9: true,
      supportsOsc777: true,
      supportsOsc22: true,
      supportsKittyKeyboard: true,
      supportsSynchronizedOutput: true,
      supportsKittyGraphics: true,
      supportsSixel: true,
      supportsITerm2Images: true,
    })
  })

  test('Apple Terminal：不误判为支持 OSC 8/52（即使 TERM=xterm-256color）', () => {
    const caps = detectCapabilities({
      TERM: 'xterm-256color',
      TERM_PROGRAM: 'Apple_Terminal',
    })
    expect(caps.colorLevel).toBe(2)
    expect(caps).toMatchObject({
      supportsOsc8: false,
      supportsOsc52: false,
      supportsOsc9: false,
      supportsOsc777: false,
      supportsOsc22: false,
      supportsBracketedPaste: true,
      supportsFocusEvents: true,
      supportsKittyKeyboard: false,
      supportsSynchronizedOutput: false,
      supportsKittyGraphics: false,
      supportsSixel: false,
      supportsITerm2Images: false,
    })
  })

  test('Linux console：所有协议关闭', () => {
    const caps = detectCapabilities({ TERM: 'linux' }, { isTTY: true })
    for (const key of PROTOCOL_KEYS) expect(caps[key]).toBe(false)
    expect(caps.colorLevel).toBe(1)
  })

  test('tmux：识别 isTmux 并排除 isScreen，OSC/粘贴可用，图形协议保守关闭', () => {
    const caps = detectCapabilities({
      TERM: 'screen-256color',
      TMUX: '/tmp/tmux-1000/default,123,0',
      STY: '1234.pts',
    })
    expect(caps.isTmux).toBe(true)
    expect(caps.isScreen).toBe(false)
    expect(caps.colorLevel).toBe(2)
    expect(caps).toMatchObject({
      supportsOsc8: true,
      supportsOsc52: true,
      supportsOsc9: true,
      supportsOsc777: true,
      supportsBracketedPaste: true,
      supportsFocusEvents: true,
      supportsSynchronizedOutput: true,
      supportsKittyKeyboard: false,
      supportsKittyGraphics: false,
      supportsSixel: false,
      supportsITerm2Images: false,
    })
  })

  test('GNU screen：识别 isScreen 且协议关闭', () => {
    const caps = detectCapabilities({ TERM: 'screen-256color', STY: '1234.pts' })
    expect(caps.isScreen).toBe(true)
    expect(caps.isTmux).toBe(false)
    expect(caps.colorLevel).toBe(2)
    expect(caps).toMatchObject({
      supportsOsc8: false,
      supportsOsc52: false,
      supportsOsc9: false,
      supportsOsc777: false,
      supportsOsc22: false,
      supportsBracketedPaste: false,
      supportsFocusEvents: false,
      supportsKittyKeyboard: false,
      supportsSynchronizedOutput: false,
      supportsKittyGraphics: false,
      supportsSixel: false,
      supportsITerm2Images: false,
    })
  })

  test('WSL 与 SSH 标记来自环境变量', () => {
    expect(detectCapabilities({ TERM: 'xterm' }).isWsl).toBe(false)
    expect(detectCapabilities({ TERM: 'xterm', WSL_DISTRO_NAME: 'Ubuntu' }).isWsl).toBe(true)
    expect(detectCapabilities({ TERM: 'xterm', WSL_INTEROP: '/run/WSL/1_interop' }).isWsl).toBe(true)
    expect(detectCapabilities({ TERM: 'xterm' }).isSsh).toBe(false)
    expect(detectCapabilities({ TERM: 'xterm', SSH_CONNECTION: '1 2 3 4' }).isSsh).toBe(true)
    expect(detectCapabilities({ TERM: 'xterm', SSH_CLIENT: '1 2 3' }).isSsh).toBe(true)
    expect(detectCapabilities({ TERM: 'xterm', SSH_TTY: '/dev/pts/0' }).isSsh).toBe(true)
  })
})

describe('无障碍与 reduced motion', () => {
  test('屏幕阅读器环境变量与显式选项；自动影响 reducedMotion', () => {
    expect(detectCapabilities({ TERM: 'xterm' }).screenReader).toBe(false)
    expect(detectCapabilities({ TERM: 'xterm' }).reducedMotion).toBe(false)

    const viaEnv = detectCapabilities({ TERM: 'xterm', NUMA_SCREEN_READER: '1' })
    expect(viaEnv.screenReader).toBe(true)
    expect(viaEnv.reducedMotion).toBe(true)

    expect(detectCapabilities({ TERM: 'xterm', SCREEN_READER: 'true' }).screenReader).toBe(true)
    expect(detectCapabilities({ TERM: 'xterm', ACCESSIBILITY: 'on' }).screenReader).toBe(true)

    const viaOption = detectCapabilities({ TERM: 'xterm', NUMA_SCREEN_READER: '0' }, { screenReader: true })
    expect(viaOption.screenReader).toBe(true)
    expect(viaOption.reducedMotion).toBe(true)
  })

  test('NO_MOTION 等环境变量与 options.reducedMotion 覆盖', () => {
    const noMotion = detectCapabilities({ TERM: 'xterm', NO_MOTION: '1' })
    expect(noMotion.screenReader).toBe(false)
    expect(noMotion.reducedMotion).toBe(true)

    expect(detectCapabilities({ TERM: 'xterm', NO_MOTION: '0' }).reducedMotion).toBe(false)
    expect(detectCapabilities({ TERM: 'xterm', REDUCED_MOTION: 'true' }).reducedMotion).toBe(true)

    const overridden = detectCapabilities(
      { TERM: 'xterm', NO_MOTION: '1' },
      { reducedMotion: false },
    )
    expect(overridden.reducedMotion).toBe(false)
  })
})

describe('终端序列辅助', () => {
  test('mouseEnable 各模式与 mouseDisable', () => {
    expect(mouseEnable()).toBe('\x1b[?1000;1002;1003;1006h')
    expect(mouseEnable('all')).toBe('\x1b[?1000;1002;1003;1006h')
    expect(mouseEnable('click')).toBe('\x1b[?1000;1006h')
    expect(mouseEnable('drag')).toBe('\x1b[?1002;1006h')
    expect(mouseEnable('move')).toBe('\x1b[?1003;1006h')
    expect(mouseEnable('off')).toBe('')
    expect(mouseDisable()).toBe('\x1b[?1000;1002;1003;1006l')
  })

  test('bracketed paste / focus 开关序列', () => {
    expect(bracketedPasteEnable()).toBe('\x1b[?2004h')
    expect(bracketedPasteDisable()).toBe('\x1b[?2004l')
    expect(focusEnable()).toBe('\x1b[?1004h')
    expect(focusDisable()).toBe('\x1b[?1004l')
  })

  test('tmuxPassthrough 加倍 ESC 并包 DCS', () => {
    const sequence = '\x1b]52;c;abc\x07'
    expect(tmuxPassthrough(sequence)).toBe('\x1bPtmux;\x1b\x1b]52;c;abc\x07\x1b\\')
    const multi = '\x1b]8;;x\x07t\x1b]8;;\x07'
    expect(tmuxPassthrough(multi)).toContain('\x1b\x1b]8;;x\x07')
    expect(tmuxPassthrough('plain')).toBe('\x1bPtmux;plain\x1b\\')
  })
})

describe('sanitizeTerminalText', () => {
  test('剥掉 ANSI CSI / OSC / DCS 序列', () => {
    expect(sanitizeTerminalText('\x1b[31mred\x1b[0m')).toBe('red')
    expect(sanitizeTerminalText('\x1b]0;window title\x07ok')).toBe('ok')
    expect(sanitizeTerminalText('\x1bPtmux;\x1b\x1b]52;c;x\x07\x1b\\done')).toBe('done')
  })

  test('剥掉控制字符与 BiDi 控制符，保留制表与换行、去掉回车', () => {
    expect(sanitizeTerminalText('a\u0000b\u0007c\td\ne\rf\u007fg\u0085h')).toBe('abc\td\nefgh')
    expect(sanitizeTerminalText('safe\u202eevil\u2066x')).toBe('safeevilx')
    expect(sanitizeTerminalText('')).toBe('')
  })
})
