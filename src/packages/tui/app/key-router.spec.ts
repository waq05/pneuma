/**
 * 键位路由的纯函数测试：默认键位、上下文隔离、用户覆盖与解绑。
 *
 * @module dsc-tui/app/key-router.spec
 */
import { describe, expect, test } from 'vitest'
import { buildKeymap } from './keybinding-model.js'
import { contextKeyHints, keyHintFor, matchingActions, routeKey } from './key-router.js'

describe('key-router', () => {
  test('默认键位按上下文命中', () => {
    const keymap = buildKeymap()
    expect(routeKey(keymap, 'chat', 'o', { ctrl: true })).toBe('global.transcript')
    expect(routeKey(keymap, 'chat', 'f', { ctrl: true })).toBe('chat.search')
    expect(routeKey(keymap, 'composer', 'r', { ctrl: true })).toBe('composer.historySearch')
    expect(routeKey(keymap, 'composer', 'g', { ctrl: true })).toBe('composer.externalEditor')
    expect(routeKey(keymap, 'chat', 'v')).toBe('chat.toggleDetail')
    expect(routeKey(keymap, 'chat', 'x')).toBeNull()
  })

  test('具体上下文优先于 global，并在多上下文里按传入顺序', () => {
    const keymap = buildKeymap({ 'chat.search': 'Ctrl+O' })
    const matches = matchingActions(keymap, ['chat'], { input: 'o', ctrl: true })
    expect(matches[0]).toBe('chat.search')
    expect(matches).toContain('global.transcript')
  })

  test('用户覆盖与解绑真正改变路由', () => {
    const keymap = buildKeymap({
      'composer.historySearch': 'Ctrl+Shift+R',
      'global.transcript': null,
    })
    expect(routeKey(keymap, 'composer', 'r', { ctrl: true })).toBeNull()
    expect(routeKey(keymap, 'composer', 'r', { ctrl: true, shift: true })).toBe('composer.historySearch')
    expect(routeKey(keymap, 'chat', 'o', { ctrl: true })).toBeNull()
    expect(keyHintFor(keymap, 'composer.historySearch', 'Ctrl+R')).toBe('Ctrl+Shift+R')
    expect(keyHintFor(keymap, 'global.transcript', '回看')).toBe('回看')
  })

  test('contextKeyHints 汇总当前上下文的键位展示', () => {
    const keymap = buildKeymap()
    const hints = contextKeyHints(keymap, ['composer'])
    expect(hints['composer.submit']).toBe('Enter')
    expect(hints['composer.newline']).toBe('Shift+Enter')
    expect(hints['global.interrupt']).toBe('Ctrl+C')
  })
})
