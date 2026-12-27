/**
 * 终端增强：OSC 22 指针形状与门控、颜色级别探测、真彩/256/16/none 量化与界面配色。
 *
 * @module dsc-tui/app/terminal-enhancements.spec
 */
import { describe, expect, test } from 'vitest'
import {
  applyColorLevel,
  detectColorLevel,
  pointerShapeSequence,
  quantizeColor,
  supportsPointerShape,
} from './terminal-enhancements.js'

describe('pointerShapeSequence / supportsPointerShape', () => {
  test('三种指针形状生成 OSC 22 序列，未知形状返回空串', () => {
    expect(pointerShapeSequence('hand')).toBe('\x1b]22;pointer\x07')
    expect(pointerShapeSequence('default')).toBe('\x1b]22;default\x07')
    expect(pointerShapeSequence('text')).toBe('\x1b]22;text\x07')
    expect(pointerShapeSequence('crosshair' as never)).toBe('')
  })

  test('能力探测：env 与 caps 覆盖', () => {
    expect(supportsPointerShape({ TERM: 'xterm' })).toBe(true)
    expect(supportsPointerShape({ TERM: 'xterm' }, { supportsOsc22: false })).toBe(false)
    expect(supportsPointerShape({ TERM: 'dumb' })).toBe(false)
    expect(
      supportsPointerShape({ TERM: 'xterm-256color', TERM_PROGRAM: 'Windows Terminal' }),
    ).toBe(false)
    expect(supportsPointerShape({}, { supportsOsc22: true })).toBe(true)
    expect(supportsPointerShape({}, { supportsOsc22: true, isTTY: false })).toBe(false)
    expect(supportsPointerShape({}, { supportsOsc22: true, isScreen: true })).toBe(false)
  })

  test('序列门控：不支持/关闭时返回空串，支持时返回序列', () => {
    expect(pointerShapeSequence('hand', { env: { TERM: 'xterm' } })).toBe('\x1b]22;pointer\x07')
    expect(
      pointerShapeSequence('hand', {
        env: { TERM: 'xterm-256color', TERM_PROGRAM: 'Windows Terminal' },
      }),
    ).toBe('')
    expect(pointerShapeSequence('default', { caps: { supportsOsc22: false, isTTY: true } })).toBe('')
    expect(
      pointerShapeSequence('default', {
        caps: { supportsOsc22: true, isTTY: true, isScreen: false },
      }),
    ).toBe('\x1b]22;default\x07')
    expect(pointerShapeSequence('text', { env: { TERM: 'xterm' }, enabled: false })).toBe('')
    expect(
      pointerShapeSequence('hand', {
        caps: { supportsOsc22: true, isTTY: true, isScreen: true },
      }),
    ).toBe('')
    expect(pointerShapeSequence('hand', { caps: { supportsOsc22: true } })).toBe(
      '\x1b]22;pointer\x07',
    )
  })
})

describe('detectColorLevel', () => {
  test('考虑 NO_COLOR / COLORTERM / TERM 与 isTTY', () => {
    expect(detectColorLevel({ TERM: 'xterm-256color' }, true)).toBe('256')
    expect(detectColorLevel({ TERM: 'xterm' }, true)).toBe('16')
    expect(detectColorLevel({ TERM: 'xterm-256color', COLORTERM: 'truecolor' }, true)).toBe(
      'truecolor',
    )
    expect(detectColorLevel({ TERM: 'xterm', COLORTERM: '24bit' }, true)).toBe('truecolor')
    expect(detectColorLevel({ TERM: 'xterm-direct' })).toBe('truecolor')
    expect(detectColorLevel({}, true)).toBe('16')
    expect(detectColorLevel({})).toBe('none')

    expect(
      detectColorLevel({ NO_COLOR: '1', TERM: 'xterm-256color', COLORTERM: 'truecolor' }, true),
    ).toBe('none')
    expect(detectColorLevel({ NO_COLOR: '', TERM: 'xterm-256color' }, true)).toBe('256')
    expect(detectColorLevel({ TERM: 'dumb' }, true)).toBe('none')
    expect(
      detectColorLevel({ TERM: 'xterm-256color', COLORTERM: 'truecolor' }, false),
    ).toBe('none')
    expect(detectColorLevel({ FORCE_COLOR: '2' }, false)).toBe('256')
    expect(detectColorLevel({ FORCE_COLOR: '3', NO_COLOR: '1' }, false)).toBe('truecolor')
  })
})

describe('quantizeColor', () => {
  test('truecolor：输出 38;2;r;g;b，支持 3/6 位 hex 与空白', () => {
    expect(quantizeColor('#ff0000', 'truecolor')).toBe('38;2;255;0;0')
    expect(quantizeColor('#7DA1DE', 'truecolor')).toBe('38;2;125;161;222')
    expect(quantizeColor('#f00', 'truecolor')).toBe('38;2;255;0;0')
    expect(quantizeColor(' #FF0000 ', 'truecolor')).toBe('38;2;255;0;0')
  })

  test('256：色立方与灰阶最近色', () => {
    expect(quantizeColor('#ff0000', '256')).toBe('38;5;196')
    expect(quantizeColor('#0f0', '256')).toBe('38;5;46')
    expect(quantizeColor('#000000', '256')).toBe('38;5;16')
    expect(quantizeColor('#ffffff', '256')).toBe('38;5;231')
    expect(quantizeColor('#808080', '256')).toBe('38;5;244')
    expect(quantizeColor('#121212', '256')).toBe('38;5;233')
    expect(quantizeColor('#7DA1DE', '256')).toBe('38;5;110')
  })

  test('16：标准 ANSI 暗/亮色号映射', () => {
    expect(quantizeColor('#000000', '16')).toBe('30')
    expect(quantizeColor('#800000', '16')).toBe('31')
    expect(quantizeColor('#00ff00', '16')).toBe('92')
    expect(quantizeColor('#000080', '16')).toBe('34')
    expect(quantizeColor('#0000ff', '16')).toBe('94')
    expect(quantizeColor('#c0c0c0', '16')).toBe('37')
    expect(quantizeColor('#808080', '16')).toBe('90')
    expect(quantizeColor('#ffffff', '16')).toBe('97')
    expect(quantizeColor('#ff0000', '16')).toBe('91')
    expect(quantizeColor('#7DA1DE', '16')).toBe('37')
  })

  test('none 与非法输入返回空串', () => {
    expect(quantizeColor('#ff0000', 'none')).toBe('')
    expect(quantizeColor('red', 'truecolor')).toBe('')
    expect(quantizeColor('#12', '256')).toBe('')
    expect(quantizeColor('#gggggg', '16')).toBe('')
    expect(quantizeColor('#ff0000', 'bogus' as never)).toBe('')
  })
})

describe('applyColorLevel', () => {
  test('按级别返回量化后的 hex，none/非法/undefined 返回 undefined', () => {
    expect(applyColorLevel('#F00', 'truecolor')).toBe('#ff0000')
    expect(applyColorLevel('#7DA1DE', 'truecolor')).toBe('#7da1de')
    expect(applyColorLevel('#ff0000', '256')).toBe('#ff0000')
    expect(applyColorLevel('#7DA1DE', '256')).toBe('#87afd7')
    expect(applyColorLevel('#808080', '256')).toBe('#808080')
    expect(applyColorLevel('#ff0000', '16')).toBe('#ff0000')
    expect(applyColorLevel('#7DA1DE', '16')).toBe('#c0c0c0')
    expect(applyColorLevel('#ff0000', 'none')).toBeUndefined()
    expect(applyColorLevel(undefined, 'truecolor')).toBeUndefined()
    expect(applyColorLevel('not-hex', '256')).toBeUndefined()
    expect(applyColorLevel('#ff0000', 'bogus' as never)).toBeUndefined()
  })
})
