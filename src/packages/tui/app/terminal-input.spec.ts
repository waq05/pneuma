/**
 * 终端协议输入序列：焦点上报 / 括弧粘贴起止标记识别与粘贴文本净化。
 *
 * @module dsc-tui/app/terminal-input.spec
 */
import { describe, expect, test } from 'vitest'
import {
  focusInputKind,
  isBracketedPasteEnd,
  isBracketedPasteStart,
  MAX_BRACKETED_PASTE_CHARS,
  sanitizePastedText,
} from './terminal-input.js'

describe('focusInputKind / 括弧粘贴标记', () => {
  test('识别 DECSET 1004 焦点序列（带或不带前导 ESC）', () => {
    expect(focusInputKind('[I')).toBe('focus-in')
    expect(focusInputKind('\x1b[I')).toBe('focus-in')
    expect(focusInputKind('[O')).toBe('focus-out')
    expect(focusInputKind('\x1b[O')).toBe('focus-out')
    expect(focusInputKind('I')).toBeNull()
    expect(focusInputKind('')).toBeNull()
  })

  test('识别 DECSET 2004 括弧粘贴起止标记', () => {
    expect(isBracketedPasteStart('[200~')).toBe(true)
    expect(isBracketedPasteStart('\x1b[200~')).toBe(true)
    expect(isBracketedPasteStart('[201~')).toBe(false)
    expect(isBracketedPasteEnd('[201~')).toBe(true)
    expect(isBracketedPasteEnd('\x1b[201~')).toBe(true)
    expect(isBracketedPasteEnd('[200~')).toBe(false)
    expect(isBracketedPasteStart('paste')).toBe(false)
  })
})

describe('sanitizePastedText', () => {
  test('CRLF/CR 归一成 LF，保留换行与制表，剥控制字符与 BiDi 控制符', () => {
    expect(sanitizePastedText('a\r\nb\rc\td')).toBe('a\nb\nc\td')
    expect(sanitizePastedText('a\u0003b\u001b[31mc')).toBe('ab[31mc')
    expect(sanitizePastedText('a\u202eb\u200ec')).toBe('abc')
    expect(sanitizePastedText('😀 中文')).toBe('😀 中文')
    expect(sanitizePastedText('')).toBe('')
    expect(sanitizePastedText('x'.repeat(20), 5)).toBe('xxxxx')
    expect(MAX_BRACKETED_PASTE_CHARS).toBeGreaterThan(0)
  })
})
