/**
 * Esc 输入归属判定：Composer 子状态 / Vim / 外编消费 Esc 时 App 不再重复处理。
 *
 * @module dsc-tui/app/input-ownership.spec
 */
import { describe, expect, test } from 'vitest'
import { composerOwnsEscape, type ComposerEscapeState } from './input-ownership.js'

const base: ComposerEscapeState = {
  disabled: false,
  externalEditorBusy: false,
  historySearch: false,
  hasSelection: false,
  vimMode: false,
  panelOpen: false,
}

describe('composerOwnsEscape', () => {
  test('普通编辑态归 App（返回 false）', () => {
    expect(composerOwnsEscape(base)).toBe(false)
  })

  test('modal 禁用输入框时归 App', () => {
    expect(
      composerOwnsEscape({
        ...base,
        disabled: true,
        vimMode: true,
        panelOpen: true,
        hasSelection: true,
        externalEditorBusy: true,
        historySearch: true,
      }),
    ).toBe(false)
  })

  test('子状态（外编/历史搜索/选区/Vim/补全面板）任一成立都由 Composer 消费', () => {
    for (const key of ['externalEditorBusy', 'historySearch', 'hasSelection', 'vimMode', 'panelOpen'] as const) {
      expect(composerOwnsEscape({ ...base, [key]: true }), key).toBe(true)
    }
  })
})
