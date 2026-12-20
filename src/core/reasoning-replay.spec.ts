/**
 * 历史 `reasoning_content` 重放策略测试：四档行为、幂等/原数组不动、别名归一。
 *
 * @module dsc/core/reasoning-replay.spec
 */
import { expect, test } from 'vitest'
import type { ChatMessage } from './llm.js'
import {
  applyReasoningReplay,
  DEFAULT_REASONING_REPLAY,
  normalizeReasoningReplay,
} from './reasoning-replay.js'

const messages: ChatMessage[] = [
  { role: 'system', content: 'sys' },
  { role: 'user', content: '第一轮' },
  { role: 'assistant', content: 'a1', reasoning_content: 'r1' },
  { role: 'user', content: '第二轮' },
  { role: 'assistant', content: '', reasoning_content: 'r2', tool_calls: [] },
  { role: 'tool', tool_call_id: 't', content: '结果' },
  { role: 'assistant', content: 'a3', reasoning_content: 'r3' },
]

test('缺省策略是 last-turn：只保留最后一条 user 之后的思考', () => {
  expect(DEFAULT_REASONING_REPLAY).toBe('last-turn')
  const out = applyReasoningReplay(messages)
  expect(out[2]?.reasoning_content).toBeUndefined()
  expect(out[4]?.reasoning_content).toBe('r2')
  expect(out[6]?.reasoning_content).toBe('r3')
})

test('all 原样返回同一引用；none 全部剥掉；last-assistant 只留最近一条', () => {
  expect(applyReasoningReplay(messages, 'all')).toBe(messages)

  const none = applyReasoningReplay(messages, 'none')
  expect(none.every((message) => message.reasoning_content === undefined)).toBe(true)
  expect(none).not.toBe(messages)
  // 不改输入
  expect(messages[2]?.reasoning_content).toBe('r1')

  const last = applyReasoningReplay(messages, 'last-assistant')
  expect(last[2]?.reasoning_content).toBeUndefined()
  expect(last[4]?.reasoning_content).toBeUndefined()
  expect(last[6]?.reasoning_content).toBe('r3')
})

test('没有可裁的思考时返回同一引用；重复运行幂等', () => {
  const plain: ChatMessage[] = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: '问' },
    { role: 'assistant', content: '答' },
  ]
  expect(applyReasoningReplay(plain, 'none')).toBe(plain)
  const once = applyReasoningReplay(messages, 'last-turn')
  expect(applyReasoningReplay(once, 'last-turn')).toBe(once)
})

test('策略别名归一：认不出的值返回 undefined（由调用方回落缺省）', () => {
  expect(normalizeReasoningReplay('all')).toBe('all')
  expect(normalizeReasoningReplay(' last_turn ')).toBe('last-turn')
  expect(normalizeReasoningReplay('last')).toBe('last-assistant')
  expect(normalizeReasoningReplay('off')).toBe('none')
  expect(normalizeReasoningReplay('bogus')).toBeUndefined()
  expect(normalizeReasoningReplay(42)).toBeUndefined()
})
