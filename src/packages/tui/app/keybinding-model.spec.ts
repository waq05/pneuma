/**
 * keybinding-model 测试：组合解析/规范化、格式显示、上下文匹配、默认覆盖与冲突检测。
 *
 * @module dsc/packages/tui/app/keybinding-model.spec
 */
import { describe, expect, test } from 'vitest'
import {
  KEY_ACTIONS,
  KEY_CONTEXTS,
  buildKeymap,
  formatKeyBinding,
  keyLabel,
  keymapConflicts,
  matchKeyCombo,
  parseKeyCombo,
  type KeyBindingAction,
} from './keybinding-model.js'

function actionById(id: string): KeyBindingAction {
  const action = KEY_ACTIONS.find((candidate) => candidate.id === id)
  if (action === undefined) throw new Error(`missing action ${id}`)
  return action
}

describe('parseKeyCombo', () => {
  test('解析并规范修饰键顺序与键名别名', () => {
    expect(parseKeyCombo('ctrl+c')).toEqual({
      key: 'c',
      ctrl: true,
      alt: false,
      shift: false,
      meta: false,
      combo: 'Ctrl+C',
    })
    expect(parseKeyCombo('Shift+Ctrl+Enter')).toMatchObject({
      key: 'enter',
      ctrl: true,
      alt: false,
      shift: true,
      meta: false,
      combo: 'Ctrl+Shift+Enter',
    })
    expect(parseKeyCombo('  shift + alt + x ')).toMatchObject({
      key: 'x',
      ctrl: false,
      alt: true,
      shift: true,
      meta: false,
      combo: 'Alt+Shift+X',
    })
    expect(parseKeyCombo('meta+option+pgup')).toMatchObject({
      key: 'pageup',
      ctrl: false,
      alt: true,
      shift: false,
      meta: true,
      combo: 'Alt+Meta+PgUp',
    })
  })

  test('键名别名与特殊 token', () => {
    expect(parseKeyCombo('esc')?.key).toBe('escape')
    expect(parseKeyCombo('return')?.key).toBe('enter')
    expect(parseKeyCombo('Page_Down')?.key).toBe('pagedown')
    expect(parseKeyCombo('↑')?.key).toBe('up')
    expect(parseKeyCombo('空格')?.key).toBe('space')
    expect(parseKeyCombo('F12')?.combo).toBe('F12')
    expect(parseKeyCombo('?')?.combo).toBe('?')
    expect(parseKeyCombo('[')?.combo).toBe('[')
    expect(parseKeyCombo('/settings')).toMatchObject({ key: '/settings', combo: '/settings' })
    expect(parseKeyCombo('Shift+Tab')?.combo).toBe('Shift+Tab')
  })

  test('加号键本身', () => {
    expect(parseKeyCombo('+')).toMatchObject({ key: '+', combo: '+' })
    expect(parseKeyCombo('Ctrl++')).toMatchObject({ key: '+', ctrl: true, combo: 'Ctrl++' })
    expect(parseKeyCombo(parseKeyCombo('Ctrl++')!.combo)?.combo).toBe('Ctrl++')
  })

  test('无效组合返回 null', () => {
    expect(parseKeyCombo('')).toBeNull()
    expect(parseKeyCombo('   ')).toBeNull()
    expect(parseKeyCombo('Ctrl')).toBeNull()
    expect(parseKeyCombo('Ctrl+Shift')).toBeNull()
    expect(parseKeyCombo('Ctrl+')).toBeNull()
    expect(parseKeyCombo('a+b')).toBeNull()
    expect(parseKeyCombo('Hyper+C')).toBeNull()
  })
})

describe('keyLabel / formatKeyBinding', () => {
  test('键名显示名', () => {
    expect(keyLabel('enter')).toBe('Enter')
    expect(keyLabel('escape')).toBe('Esc')
    expect(keyLabel('pageup')).toBe('PgUp')
    expect(keyLabel('pagedown')).toBe('PgDn')
    expect(keyLabel('up')).toBe('↑')
    expect(keyLabel('space')).toBe('空格')
    expect(keyLabel('f1')).toBe('F1')
    expect(keyLabel('c')).toBe('C')
    expect(keyLabel('?')).toBe('?')
    expect(keyLabel('/settings')).toBe('/settings')
  })

  test('格式化单个/数组/解析结果，并可往返解析', () => {
    expect(formatKeyBinding('ctrl+o')).toBe('Ctrl+O')
    expect(formatKeyBinding(['Shift+Enter', 'ctrl+j'])).toBe('Shift+Enter / Ctrl+J')
    expect(formatKeyBinding(parseKeyCombo('Esc')!)).toBe('Esc')
    expect(formatKeyBinding('Space')).toBe('空格')
    expect(parseKeyCombo(formatKeyBinding('ctrl+shift+enter'))?.combo).toBe('Ctrl+Shift+Enter')
    expect(parseKeyCombo(formatKeyBinding('Space'))?.key).toBe('space')
    expect(formatKeyBinding('not a combo')).toBe('not a combo')
  })
})

describe('KEY_ACTIONS 覆盖与默认键位表', () => {
  test('动作 id 唯一、覆盖所有上下文、必需快捷键齐全', () => {
    const ids = KEY_ACTIONS.map((action) => action.id)
    expect(new Set(ids).size).toBe(ids.length)
    for (const context of KEY_CONTEXTS) {
      expect(KEY_ACTIONS.some((action) => action.context === context), `context ${context}`).toBe(true)
    }

    const combos = new Set<string>()
    for (const action of KEY_ACTIONS) {
      for (const key of action.defaultKeys) {
        const parsed = parseKeyCombo(key)
        expect(parsed, `${action.id} 的 ${key}`).not.toBeNull()
        combos.add(parsed!.combo)
      }
    }
    for (const required of [
      'Ctrl+C',
      'Ctrl+O',
      'Ctrl+T',
      'Ctrl+V',
      'Ctrl+F',
      'Ctrl+Home',
      'Ctrl+End',
      'Shift+Enter',
      'Ctrl+J',
      'PgUp',
      'PgDn',
      '[',
      ']',
      'Esc',
      'Enter',
      '?',
    ]) {
      expect(combos.has(parseKeyCombo(required)!.combo), required).toBe(true)
    }
    expect(actionById('composer.externalEditor').defaultKeys).toEqual(['Ctrl+G'])
  })

  test('默认键位表没有解析错误与冲突', () => {
    const keymap = buildKeymap()
    expect(keymap.entries).toHaveLength(KEY_ACTIONS.length)
    expect(keymap.warnings).toEqual([])
    expect(keymap.conflicts).toEqual([])
    expect(keymap.byId['composer.newline']!.labels).toEqual(['Shift+Enter', 'Ctrl+J'])
    expect(keymap.byId['composer.newline']!.overridden).toBe(false)
  })
})

describe('matchKeyCombo 上下文与按键匹配', () => {
  test('ink 风格事件匹配默认动作', () => {
    expect(matchKeyCombo({ input: 'o', ctrl: true }, actionById('global.transcript'))).toBe(true)
    expect(matchKeyCombo({ input: 'o' }, actionById('global.transcript'))).toBe(false)
    expect(matchKeyCombo({ input: 'o', ctrl: true, alt: true }, actionById('global.transcript'))).toBe(false)
    expect(matchKeyCombo({ pageUp: true }, actionById('chat.pageUp'))).toBe(true)
    expect(matchKeyCombo({ escape: true }, actionById('overlay.close'))).toBe(true)
    expect(matchKeyCombo({ input: '?' }, actionById('chat.help'))).toBe(true)
    expect(matchKeyCombo({ input: 'v' }, actionById('chat.toggleDetail'))).toBe(true)
  })

  test('Enter 与 Shift+Enter 区分；Ctrl+J（LF \\n）与 Enter（CR \\r）区分', () => {
    expect(matchKeyCombo({ return: true }, actionById('composer.submit'))).toBe(true)
    expect(matchKeyCombo({ return: true }, actionById('composer.newline'))).toBe(false)
    expect(matchKeyCombo({ return: true, shift: true }, actionById('composer.newline'))).toBe(true)
    expect(matchKeyCombo({ return: true, shift: true }, actionById('composer.submit'))).toBe(false)
    expect(matchKeyCombo({ input: '\r', shift: true }, 'Shift+Enter')).toBe(true)
    expect(matchKeyCombo({ input: 'j', ctrl: true }, 'Ctrl+J')).toBe(true)
    expect(matchKeyCombo({ input: 'j', ctrl: true }, actionById('composer.newline'))).toBe(true)
    expect(matchKeyCombo({ input: 'J', ctrl: true }, 'Ctrl+J')).toBe(false)
    // Ink 把 Ctrl+J 送成 input='\\n'（Ctrl 位为 false）：仍要归一成 Ctrl+J 而非 Enter 提交。
    expect(matchKeyCombo({ input: '\n' }, 'Ctrl+J')).toBe(true)
    expect(matchKeyCombo({ input: '\n' }, actionById('composer.newline'))).toBe(true)
    expect(matchKeyCombo({ input: '\n' }, actionById('composer.submit'))).toBe(false)
    expect(matchKeyCombo({ input: '\r' }, actionById('composer.submit'))).toBe(true)
    expect(matchKeyCombo({ input: '\r' }, actionById('composer.newline'))).toBe(false)
  })

  test('上下文匹配：global 通配，特定上下文隔离', () => {
    const transcript = actionById('global.transcript')
    expect(matchKeyCombo({ input: 'o', ctrl: true, context: 'composer' }, transcript)).toBe(true)
    expect(matchKeyCombo({ input: 'o', ctrl: true }, transcript, 'overlay')).toBe(true)

    const chatTop = actionById('chat.scrollTop')
    expect(matchKeyCombo({ home: true, ctrl: true, context: 'chat' }, chatTop)).toBe(true)
    expect(matchKeyCombo({ home: true, ctrl: true }, chatTop, 'chat')).toBe(true)
    expect(matchKeyCombo({ home: true, ctrl: true, context: 'composer' }, chatTop)).toBe(false)
    expect(matchKeyCombo({ home: true, ctrl: true }, chatTop, 'composer')).toBe(false)
    // 不给上下文时只比按键
    expect(matchKeyCombo({ home: true, ctrl: true }, chatTop)).toBe(true)

    expect(matchKeyCombo({ input: '?', context: 'chat' }, actionById('chat.help'))).toBe(true)
    expect(matchKeyCombo({ input: '?', context: 'composer' }, actionById('chat.help'))).toBe(false)
  })

  test('字符串 / 解析结果 / KeymapEntry 绑定', () => {
    expect(matchKeyCombo({ input: 'x', alt: true }, 'Alt+X')).toBe(true)
    expect(matchKeyCombo({ input: 'x', alt: true }, parseKeyCombo('Alt+X')!)).toBe(true)
    expect(matchKeyCombo({ input: 'x', alt: true }, 'Ctrl+X')).toBe(false)

    const keymap = buildKeymap({ 'composer.submit': ['Ctrl+Enter'] })
    const entry = keymap.byId['composer.submit']!
    expect(matchKeyCombo({ return: true, ctrl: true }, entry)).toBe(true)
    expect(matchKeyCombo({ return: true }, entry)).toBe(false)
    expect(matchKeyCombo({ return: true }, actionById('composer.submit'))).toBe(true)
  })
})

describe('buildKeymap 覆盖与冲突检测', () => {
  test('用户覆盖单串/数组与解绑', () => {
    const keymap = buildKeymap({
      'composer.submit': 'Ctrl+Enter',
      'composer.newline': ['Ctrl+J'],
      'composer.complete': null,
      'composer.historyPrev': [],
    })
    expect(keymap.warnings).toEqual([])
    expect(keymap.byId['composer.submit']).toMatchObject({
      overridden: true,
      labels: ['Ctrl+Enter'],
    })
    expect(keymap.byId['composer.newline']!.labels).toEqual(['Ctrl+J'])
    expect(keymap.byId['composer.complete']).toMatchObject({ overridden: true, labels: [], keys: [] })
    expect(keymap.byId['composer.historyPrev']!.keys).toEqual([])
    // 未覆盖的动作保持默认
    expect(keymap.byId['composer.paste']!.overridden).toBe(false)
    expect(matchKeyCombo({ input: 'v', ctrl: true }, keymap.byId['composer.paste']!)).toBe(true)
  })

  test('未知动作与非法键位给出 warnings', () => {
    const unknown = buildKeymap({ 'no.such.action': ['Ctrl+X'] })
    expect(unknown.warnings).toEqual([
      expect.objectContaining({ code: 'unknown-action', actionId: 'no.such.action' }),
    ])

    const invalid = buildKeymap({ 'composer.submit': ['Enter', 'Ctrl+', 'a+b'] })
    expect(invalid.byId['composer.submit']!.labels).toEqual(['Enter'])
    expect(invalid.warnings.map((warning) => warning.code)).toEqual([
      'invalid-combo',
      'invalid-combo',
    ])
    expect(invalid.warnings[0]).toMatchObject({
      actionId: 'composer.submit',
      combo: 'Ctrl+',
      context: 'composer',
    })

    const unbindOnlyInvalid = buildKeymap({ 'composer.submit': 'Ctrl+' })
    expect(unbindOnlyInvalid.byId['composer.submit']!.keys).toEqual([])
    expect(unbindOnlyInvalid.warnings).toHaveLength(1)
  })

  test('已删除的未消费动作不再接受绑定；聊天/全局动作拒绝裸字符键', () => {
    // 旧表里只登记未接线的动作（composer.command.* / list.* / picker.* / editor.*）已删表，
    // 再 /keymap set 它们时走 unknown-action，不会谎称「立即生效」。
    for (const removed of ['composer.command.settings', 'list.up', 'picker.close', 'editor.save']) {
      const result = buildKeymap({ [removed]: 'Ctrl+X' })
      expect(result.warnings, removed).toEqual([
        expect.objectContaining({ code: 'unknown-action', actionId: removed }),
      ])
    }

    const bare = buildKeymap({ 'chat.search': 'g' })
    expect(bare.byId['chat.search']!.keys).toEqual([])
    expect(bare.warnings).toEqual([
      expect.objectContaining({
        code: 'invalid-combo',
        actionId: 'chat.search',
        combo: 'G',
        context: 'chat',
      }),
    ])
    // 默认的 chat.help '?' 仍是合法键位；带修饰键的覆盖不受影响。
    expect(buildKeymap().warnings).toEqual([])
    const modified = buildKeymap({ 'chat.search': 'Ctrl+Shift+F' })
    expect(modified.warnings).toEqual([])
    expect(modified.byId['chat.search']!.labels).toEqual(['Ctrl+Shift+F'])
  })

  test('同上下文重复键位冲突；同动作重复项去重', () => {
    const keymap = buildKeymap({ 'global.toggleThinking': ['Ctrl+O'] })
    expect(keymap.conflicts).toHaveLength(1)
    expect(keymap.conflicts[0]).toEqual({
      combo: 'Ctrl+O',
      context: 'global',
      actionIds: ['global.transcript', 'global.toggleThinking'],
      message: expect.stringContaining('Ctrl+O'),
    })
    expect(keymap.warnings).toHaveLength(1)
    expect(keymap.warnings[0]).toMatchObject({
      code: 'conflict',
      actionIds: ['global.transcript', 'global.toggleThinking'],
      combo: 'Ctrl+O',
      context: 'global',
    })

    const deduped = buildKeymap({ 'composer.submit': ['Enter', 'enter'] })
    expect(deduped.byId['composer.submit']!.labels).toEqual(['Enter'])
    expect(deduped.warnings).toEqual([])
  })

  test('global 与特定上下文重叠算冲突，不同特定上下文共用键位不算', () => {
    const overlap = buildKeymap({ 'composer.submit': ['Ctrl+O'] })
    expect(overlap.conflicts).toEqual([
      expect.objectContaining({
        combo: 'Ctrl+O',
        context: 'composer',
        actionIds: ['global.transcript', 'composer.submit'],
      }),
    ])

    const isolated = buildKeymap({
      'chat.search': ['Ctrl+Shift+F'],
      'composer.historySearch': ['Ctrl+Shift+F'],
    })
    expect(isolated.warnings).toEqual([])
    expect(isolated.conflicts).toEqual([])
  })

  test('keymapConflicts 可直接接收 entries 或整个 Keymap', () => {
    const keymap = buildKeymap({
      'global.interrupt': ['Ctrl+T'],
      'composer.submit': ['Ctrl+O'],
    })
    expect(keymap.conflicts.length).toBe(2)
    expect(keymapConflicts(keymap)).toEqual(keymap.conflicts)
    expect(keymapConflicts(keymap.entries)).toEqual(keymap.conflicts)
    expect(keymapConflicts(KEY_ACTIONS)).toEqual([])
  })
})
