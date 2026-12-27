/**
 * microcompact 接入统一上下文门控的行为：fresh 冻结、压力下按阈值推进、空闲一次清完。
 *
 * 用假 compact 服务返回场景里的 gate 判定，不依赖整套内核。
 *
 * @module @pneuma/microcompact/tests/gate
 */
import { expect, test } from 'vitest'
import type { ChatMessage } from '@pneuma/runtime/core/llm.js'
import type { ContextGateView } from '@pneuma/runtime/services/types.js'
import { microcompactPlugin } from '../index.js'

type Projection = (messages: ChatMessage[], session: unknown) => ChatMessage[]

function mountGate(gate: ContextGateView | undefined): Projection {
  let projection: Projection | null = null
  const stub = {
    get: (name: string) =>
      name === 'compact'
        ? gate === undefined
          ? undefined
          : { contextGate: () => gate }
        : undefined,
    prompt: {
      registerProjection: (_id: string, fn: Projection) => {
        projection = fn
        return () => {}
      },
    },
    settings: { registerSection: () => () => {} },
    session: {
      current: () => {
        throw new Error('测试里应显式传会话')
      },
    },
    provide: () => () => {},
    effect: (execute: () => unknown) => {
      const off = execute()
      return typeof off === 'function' ? off : () => {}
    },
  }
  microcompactPlugin.apply(stub as never, {})
  if (projection === null) throw new Error('没有注册投影')
  return projection
}

const gate = (over: Partial<ContextGateView>): ContextGateView => ({
  pressure: false,
  idle: false,
  allowPrefixEdits: false,
  reason: 'fresh',
  usedTokens: 0,
  windowTokens: 128_000,
  pressureAdvanceChars: 32_768,
  ...over,
})

const sessionOf = (id: string): { meta: { id: string }; toolErrors: Map<string, string> } => ({
  meta: { id },
  toolErrors: new Map(),
})

function conversation(count: number, text: string): ChatMessage[] {
  const list: ChatMessage[] = [{ role: 'system', content: 'sys' }, { role: 'user', content: '开跑' }]
  for (let index = 1; index <= count; index += 1) {
    list.push(
      { role: 'assistant', content: '', tool_calls: [{ id: `h${String(index)}`, type: 'function', function: { name: 'bash', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: `h${String(index)}`, content: text },
    )
  }
  return list
}
const cleared = (list: ChatMessage[]): number =>
  list.filter((m) => m.role === 'tool' && typeof m.content === 'string' && m.content.startsWith('[旧工具结果已清理')).length

test('fresh：门控冻结清理点，旧结果保持原文', () => {
  const projection = mountGate(gate({ reason: 'fresh' }))
  expect(cleared(projection(conversation(8, 'x'.repeat(4500)), sessionOf('g-fresh')))).toBe(0)
})

test('pressure：新增可省字符不到 pressureAdvanceChars 时不动，达到后推进', () => {
  const projection = mountGate(gate({ pressure: true, allowPrefixEdits: true, reason: 'pressure' }))
  // 8 条 × 4500 字符：3 条候选 ≈ 13.5K < 32K，不推进。
  expect(cleared(projection(conversation(8, 'x'.repeat(4500)), sessionOf('g-pressure-small')))).toBe(0)
  // 20 条 → 15 条候选 ≈ 67K ≥ 32K：一次清掉。
  const out = projection(conversation(20, 'x'.repeat(4500)), sessionOf('g-pressure-big'))
  expect(cleared(out)).toBe(15)
})

test('idle：缓存已冷，一次性清掉全部候选（不受 minFreePercent 限制）', () => {
  const projection = mountGate(gate({ idle: true, allowPrefixEdits: true, reason: 'idle' }))
  const messages = conversation(8, 'x'.repeat(4500))
  // 系统提示被撑大让 minFreePercent=25 过不了门槛，但空闲时缓存已冷，仍应清完。
  messages[0] = { role: 'system', content: `sys${'说明'.repeat(20_000)}` }
  expect(cleared(projection(messages, sessionOf('g-idle')))).toBe(3)
})
