/**
 * world-state 状态更新在转录折叠器里的行为：实时事件与重放日志折出同一种独立折叠卡，
 * turn-aborted 提醒不画成用户气泡、也不进条目表。
 *
 * @module dsc/adapter/transcript-world-state.spec
 */
import { describe, expect, test } from 'vitest'
import type { ChatMessage } from '../core/llm.js'
import { formatContextBatch, worldStateEntryViewOf, type WorldStateContextItem } from '../core/world-state.js'
import { sameEntries } from '../packages/transcript/index.js'
import { Transcript } from './transcript.js'

const ITEMS: WorldStateContextItem[] = [
  { id: 'instructions', text: '## 项目与用户指令\n规则', full: true, version: 1, hash: 'h1', snapshot: { digest: 'd1' } },
  { id: 'model', text: '## 模型（替换）\nmodel-b', version: 1, hash: 'h2', snapshot: { model: 'b' } },
]

function contextMessage(items: WorldStateContextItem[], ts = 1000): ChatMessage {
  const states: NonNullable<ChatMessage['contextStates']> = {}
  for (const item of items) {
    states[item.id] = { version: item.version ?? 1, hash: item.hash ?? '', snapshot: item.snapshot ?? null }
  }
  return {
    role: 'user',
    content: formatContextBatch(items.map((item) => item.text)),
    ts,
    contextKind: 'world-state',
    contextStates: states,
    contextView: worldStateEntryViewOf(items),
  }
}

describe('world-state 独立折叠卡（adapter）', () => {
  test('实时事件折出 world-state 条目；空段清单不建条目', () => {
    const live = new Transcript()
    const state = worldStateEntryViewOf(ITEMS)
    expect(live.reduce({ type: 'world-state', state }, 1000)).toBe(true)
    const entry = live.entries[0]
    expect(entry?.kind).toBe('world-state')
    if (entry?.kind === 'world-state') {
      expect(entry.state.sections.map((section) => [section.id, section.action])).toEqual([
        ['instructions', 'full'],
        ['model', 'replace'],
      ])
      expect(entry.state.chars).toBe(formatContextBatch(ITEMS.map((item) => item.text)).length)
    }
    expect(live.reduce({ type: 'world-state', state: { sections: [], chars: 0 } }, 1001)).toBe(false)
  })

  test('重放 context 记录折出同一张卡（不再是一条 system 行），与实时条目判等', () => {
    const live = new Transcript()
    live.reduce({ type: 'world-state', state: worldStateEntryViewOf(ITEMS) }, 1000)
    const replay = new Transcript()
    replay.replayHistory([contextMessage(ITEMS)])
    expect(replay.entries.some((entry) => entry.kind === 'system')).toBe(false)
    expect(replay.entries.filter((entry) => entry.kind === 'world-state')).toHaveLength(1)
    expect(sameEntries(live.entries, replay.entries)).toBe(true)
  })

  test('老消息没有 contextView 时按 contextStates 兜底（保留段 id 与撤销动作）', () => {
    const legacy = new Transcript()
    legacy.replayHistory([
      {
        role: 'user',
        content: formatContextBatch(['## 模型（撤销）\n之前的信息不再适用。']),
        ts: 50,
        contextKind: 'world-state',
        contextStates: { model: { version: 1, hash: '', snapshot: null } },
      },
    ])
    const entry = legacy.entries[0]
    expect(entry?.kind).toBe('world-state')
    if (entry?.kind === 'world-state') {
      expect(entry.state.sections).toEqual([{ id: 'model', action: 'revoke', chars: 0 }])
    }
  })

  test('旧兜底：snapshot 缺省按撤销；contextStates 也没有时合成一段摘要不丢消息', () => {
    const transcript = new Transcript()
    transcript.replayHistory([
      {
        role: 'user',
        content: '（旧状态正文）',
        ts: 60,
        contextKind: 'world-state',
        contextStates: { model: { version: 1, hash: '', snapshot: undefined } },
      },
      {
        role: 'user',
        content: '只有正文没有段清单的老状态',
        ts: 61,
        contextKind: 'world-state',
      },
    ])
    const entries = transcript.entries.filter((entry) => entry.kind === 'world-state')
    expect(entries).toHaveLength(2)
    if (entries[0]?.kind === 'world-state') {
      expect(entries[0].state.sections).toEqual([{ id: 'model', action: 'revoke', chars: 0 }])
    }
    if (entries[1]?.kind === 'world-state') {
      expect(entries[1].state.sections).toEqual([
        {
          id: 'context',
          action: 'replace',
          chars: '只有正文没有段清单的老状态'.length,
          preview: '只有正文没有段清单的老状态',
        },
      ])
    }
  })

  test('turn-aborted 上下文提醒只给模型：重放不画用户气泡也不建条目', () => {
    const transcript = new Transcript()
    const changed = transcript.replayHistory([
      {
        role: 'user',
        content: '上一轮被中断的提醒',
        ts: 200,
        contextKind: 'turn-aborted',
      },
    ])
    expect(changed).toBe(false)
    expect(transcript.entries).toEqual([])
  })
})
