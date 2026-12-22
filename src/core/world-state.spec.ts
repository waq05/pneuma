import { describe, expect, test } from 'vitest'
import {
  collectWorldStateEntries,
  formatContextBatch,
  stableStringify,
  truncateWorldStateText,
  worldStateEntryViewOf,
  worldStateHash,
} from './world-state.js'

describe('world-state 纯函数', () => {
  test('stableStringify 对对象键序不敏感，数组保序', () => {
    expect(stableStringify({ b: 1, a: { d: 2, c: [3, 1] } })).toBe(
      stableStringify({ a: { c: [3, 1], d: 2 }, b: 1 }),
    )
    expect(stableStringify({ a: [1, 2] })).not.toBe(stableStringify({ a: [2, 1] }))
  })

  test('worldStateHash 稳定且区分变化', () => {
    const one = worldStateHash({ a: 1, b: 'x' })
    expect(one).toMatch(/^[0-9a-f]{16}$/)
    expect(worldStateHash({ b: 'x', a: 1 })).toBe(one)
    expect(worldStateHash({ a: 2, b: 'x' })).not.toBe(one)
  })

  test('formatContextBatch 带非用户发言抬头与尾注', () => {
    const text = formatContextBatch(['## A\n正文', '  ', '## B\n正文2'])
    expect(text).toContain('不是用户发言')
    expect(text).toContain('同名状态以最新一条为准')
    expect(text).toContain('## A\n正文')
    expect(text).toContain('## B\n正文2')
    expect(text.trimEnd().endsWith('（本条是程序自动附上的，不是用户发言）')).toBe(true)
    expect(formatContextBatch(['', '  '])).toBe('')
  })

  test('truncateWorldStateText 确定性头尾保留', () => {
    const text = 'a'.repeat(100) + 'z'.repeat(100)
    const cut = truncateWorldStateText(text, 60, 'instructions')
    expect(cut.length).toBeLessThan(text.length)
    expect(cut.startsWith('aaaa')).toBe(true)
    expect(cut).toContain('instructions 过长')
    expect(truncateWorldStateText('short', 60)).toBe('short')
  })

  test('collectWorldStateEntries 只认 world-state 消息且后写覆盖前写', () => {
    const delivered = collectWorldStateEntries([
      { role: 'user', content: 'hi' },
      {
        contextKind: 'world-state',
        contextStates: { model: { version: 1, hash: 'a', snapshot: { model: 'm1' } } },
      },
      {
        contextKind: 'world-state',
        contextStates: { model: { version: 1, hash: 'b', snapshot: { model: 'm2' } } },
      },
    ] as never)
    expect(Object.keys(delivered)).toEqual(['model'])
    expect(delivered.model?.hash).toBe('b')
  })

  test('worldStateEntryViewOf：全量 / 替换 / 撤销动作、字数与预览', () => {
    const items = [
      { id: 'instructions', text: '## 项目与用户指令\n规则', full: true, hash: 'h1', snapshot: { d: 1 } },
      { id: 'model', text: '## 模型（替换）\nmodel-b', hash: 'h2', snapshot: { model: 'b' } },
      { id: 'mode', text: '## 当前模式（撤销）\n旧条款不再适用', hash: '', snapshot: null },
      { id: 'empty', text: '   ' },
    ]
    const view = worldStateEntryViewOf(items)
    expect(view.sections.map((section) => [section.id, section.action, section.chars])).toEqual([
      ['instructions', 'full', '## 项目与用户指令\n规则'.length],
      ['model', 'replace', '## 模型（替换）\nmodel-b'.length],
      ['mode', 'revoke', '## 当前模式（撤销）\n旧条款不再适用'.length],
    ])
    expect(view.sections[0]?.preview).toBe('## 项目与用户指令\n规则')
    expect(view.chars).toBe(formatContextBatch(items.map((item) => item.text)).length)
  })
})
