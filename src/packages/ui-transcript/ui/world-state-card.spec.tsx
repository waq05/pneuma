/**
 * 会话状态独立折叠卡（`rows/world-state-card.tsx`）：收起行读数、展开段清单、键盘开合、
 * 行体接线与存档键。文案同时核对中英字典都覆盖了全部 `transcript.worldState.*` 键。
 *
 * @module dsc-ui-transcript/ui/world-state-card.spec
 */
import { afterEach, describe, expect, test } from 'vitest'
import { cleanup, fireEvent, render } from '@testing-library/react'
import type { TranscriptEntry } from '@dsc/ui'
import type { Row } from './shared.js'
import { ShellSessionContext } from './shared.js'
import { RowBody } from './render.js'
import { WorldStateCard, type WorldStateEntryView } from './rows/world-state-card.js'
import { clearFold, readFold } from './fold-state.js'
import zh from '../locale/ui.zh.json'
import en from '../locale/ui.en.json'

afterEach(() => {
  cleanup()
  clearFold('s1:state-1')
})

const stateOf = (): WorldStateEntryView => ({
  sections: [
    { id: 'instructions', action: 'full', chars: 2876, preview: '## 项目与用户指令\n规则' },
    { id: 'mode', action: 'replace', chars: 103 },
    { id: 'model', action: 'revoke', chars: 20 },
  ],
  chars: 7026,
})

const rowOf = (entry: TranscriptEntry): Row =>
  ({ entry, live: false, at: 0, stable: 'state-1' }) as Row

describe('会话状态卡：收起读数与展开段清单', () => {
  test('收起行有标签、段数与字数（7K 折算）', () => {
    const { container } = render(<WorldStateCard state={stateOf()} />)
    const head = container.querySelector('.entry-state-head') as HTMLElement
    expect(head.getAttribute('aria-expanded')).toBe('false')
    expect(head.textContent).toContain('会话状态')
    expect(head.textContent).toContain('3 段')
    expect(head.textContent).toContain('7K 字')
  })

  test('点开列出每段的 id / 动作 / 字数；预览挂在行的 title 上', () => {
    const { container } = render(<WorldStateCard state={stateOf()} />)
    fireEvent.click(container.querySelector('.entry-state-head') as HTMLElement)
    const rows = [...container.querySelectorAll('.entry-state-tr:not(.entry-state-head-row)')] as HTMLElement[]
    expect(rows).toHaveLength(3)
    expect(rows.map((row) => row.querySelector('.entry-state-id')?.textContent)).toEqual([
      'instructions',
      'mode',
      'model',
    ])
    expect(rows.map((row) => row.querySelector('.entry-state-action')?.textContent)).toEqual([
      '全量',
      '替换',
      '撤销',
    ])
    expect(rows[0]?.querySelector('.entry-state-num')?.textContent).toBe('2.9K 字')
    expect(rows[0]?.getAttribute('title')).toBe('## 项目与用户指令\n规则')
    expect(rows[0]?.getAttribute('aria-label')).toBe('instructions 全量 ## 项目与用户指令 规则')
    expect(rows[1]?.getAttribute('title')).toBeNull()
    expect(rows[1]?.getAttribute('aria-label')).toBeNull()
  })

  test('键盘 Enter / 空格能开合；空段清单不画卡', () => {
    const { container } = render(<WorldStateCard state={stateOf()} />)
    const head = container.querySelector('.entry-state-head') as HTMLElement
    fireEvent.keyDown(head, { key: 'Enter' })
    expect(head.getAttribute('aria-expanded')).toBe('true')
    fireEvent.keyDown(head, { key: ' ' })
    expect(head.getAttribute('aria-expanded')).toBe('false')
    cleanup()
    const empty = render(<WorldStateCard state={{ sections: [], chars: 0 }} />)
    expect(empty.container.querySelector('.entry-state')).toBeNull()
  })

  test('RowBody 接线：会话 id 与行稳定身份拼成存档键', () => {
    const entry = { kind: 'world-state', id: 1, state: stateOf() } as TranscriptEntry
    const { container } = render(
      <ShellSessionContext.Provider value="s1">
        <RowBody row={rowOf(entry)} />
      </ShellSessionContext.Provider>,
    )
    fireEvent.click(container.querySelector('.entry-state-head') as HTMLElement)
    expect(readFold('s1:state-1', false)).toBe(true)
  })
})

describe('会话状态卡文案：中英键集一致且真译过', () => {
  test('所有 transcript.worldState.* 键两边都在且非空', () => {
    const keys = Object.keys(zh).filter((key) => key.startsWith('transcript.worldState.'))
    const enKeys = Object.keys(en).filter((key) => key.startsWith('transcript.worldState.'))
    expect(keys).toHaveLength(11)
    expect(keys.sort()).toEqual(enKeys.sort())
    for (const key of keys) {
      expect(typeof (zh as Record<string, unknown>)[key]).toBe('string')
      expect((zh as Record<string, string>)[key]).not.toBe('')
      expect((en as Record<string, string>)[key]).not.toBe('')
      expect((en as Record<string, string>)[key]).not.toMatch(/[\u4e00-\u9fff]/)
    }
  })
})
