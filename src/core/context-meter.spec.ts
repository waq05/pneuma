/**
 * ContextMeter / ContextGate 纯逻辑测试。
 *
 * 钉住：服务端用量锚点换算、固定开销反推、压缩失效后回落本地估算，以及门控三态
 * （fresh 冻结 / pressure / idle）与关闭开关的旧行为。
 *
 * @module dsc/core/context-meter.spec
 */
import { expect, test } from 'vitest'
import {
  ContextMeter,
  DEFAULT_CONTEXT_TUNING,
  evaluateContextGate,
  type ContextTuning,
} from './context-meter.js'
import { estimateMessagesTokens } from './token-estimate.js'

test('门控：低占用且近期活跃（fresh）冻结前缀改写', () => {
  const decision = evaluateContextGate(
    { usedTokens: 20_000, windowTokens: 128_000, lastActivityAt: 1_000, now: 1_000 + 59 * 60_000 },
    DEFAULT_CONTEXT_TUNING,
  )
  expect(decision).toEqual({ pressure: false, idle: false, allowPrefixEdits: false, reason: 'fresh' })
})

test('门控：占用达到压力线（默认 50%）允许改写', () => {
  const decision = evaluateContextGate(
    {
      usedTokens: 64_000,
      windowTokens: 128_000,
      lastActivityAt: 1_000,
      now: 1_000 + 59 * 60_000,
    },
    DEFAULT_CONTEXT_TUNING,
  )
  expect(decision).toEqual({ pressure: true, idle: false, allowPrefixEdits: true, reason: 'pressure' })
})

test('门控：空闲超过 idleMinutes（缓存已冷）允许一次性清理', () => {
  const decision = evaluateContextGate(
    {
      usedTokens: 1_000,
      windowTokens: 128_000,
      lastActivityAt: 1_000,
      now: 1_000 + 60 * 60_000,
    },
    DEFAULT_CONTEXT_TUNING,
  )
  expect(decision).toEqual({ pressure: false, idle: true, allowPrefixEdits: true, reason: 'idle' })
})

test('门控：压力与空闲同时成立时压力优先', () => {
  const decision = evaluateContextGate(
    {
      usedTokens: 70_000,
      windowTokens: 128_000,
      lastActivityAt: 1_000,
      now: 1_000 + 120 * 60_000,
    },
    DEFAULT_CONTEXT_TUNING,
  )
  expect(decision.reason).toBe('pressure')
  expect(decision.allowPrefixEdits).toBe(true)
})

test('门控：总开关关闭时放行（旧行为），idleMinutes=0 关闭空闲通道', () => {
  const disabled: ContextTuning = { ...DEFAULT_CONTEXT_TUNING, enabled: false }
  expect(
    evaluateContextGate(
      { usedTokens: 0, windowTokens: 128_000, lastActivityAt: 0, now: 999_999_999 },
      disabled,
    ),
  ).toEqual({ pressure: false, idle: false, allowPrefixEdits: true, reason: 'disabled' })

  const noIdle: ContextTuning = { ...DEFAULT_CONTEXT_TUNING, idleMinutes: 0 }
  expect(
    evaluateContextGate(
      { usedTokens: 100, windowTokens: 128_000, lastActivityAt: 1, now: 999_999_999_999 },
      noIdle,
    ).reason,
  ).toBe('fresh')
})

test('ContextMeter：锚点估算 = input + output + 锚点后新增消息；反推固定开销', () => {
  const meter = new ContextMeter()
  const messages = [
    { role: 'user' as const, content: '第一问' },
    { role: 'assistant' as const, content: '答' },
  ]
  const sent = estimateMessagesTokens(messages.slice(0, 1))
  meter.record({
    sessionId: 's1',
    inputTokens: 1_000,
    outputTokens: 200,
    messageCount: 2,
    sentEstimatedTokens: sent,
    at: 123,
  })
  // 固定开销 = 1000 - 发出消息估算；应被记住。
  expect(meter.overheadOf('s1')).toBe(Math.round(1_000 - sent))
  expect(meter.lastActivity('s1')).toBe(123)
  expect(meter.estimate('s1', messages)).toMatchObject({
    tokens: 1_200,
    source: 'provider',
    anchorAt: 123,
    anchorInputTokens: 1_000,
  })
  const next = [...messages, { role: 'tool' as const, content: 'x'.repeat(30) }]
  const delta = estimateMessagesTokens([next[2]!])
  expect(meter.estimate('s1', next).tokens).toBe(Math.ceil(1_200 + delta))
  expect(meter.estimate('s1', next).source).toBe('provider')
})

test('ContextMeter：压缩失效后回落本地估算 + 固定开销；历史变短也走回落', () => {
  const meter = new ContextMeter()
  const messages = [
    { role: 'user' as const, content: 'x'.repeat(100) },
    { role: 'assistant' as const, content: 'y'.repeat(100) },
  ]
  meter.record({
    sessionId: 's1',
    inputTokens: 500,
    outputTokens: 50,
    messageCount: 2,
    sentEstimatedTokens: 10,
    at: 1,
  })
  expect(meter.overheadOf('s1')).toBe(490)
  meter.invalidate('s1')
  const local = meter.estimate('s1', messages)
  expect(local.source).toBe('estimate')
  expect(local.tokens).toBe(Math.ceil(estimateMessagesTokens(messages) + 490))
  // 锚点还在但历史被压缩变短：同样回落。
  meter.record({
    sessionId: 's2',
    inputTokens: 500,
    outputTokens: 50,
    messageCount: 4,
    sentEstimatedTokens: 10,
    at: 2,
  })
  expect(meter.estimate('s2', messages).source).toBe('estimate')
})

test('ContextMeter：按会话隔离且表有界（最多 64 条）', () => {
  const meter = new ContextMeter()
  for (let index = 0; index < 65; index += 1) {
    meter.record({
      sessionId: `s${String(index)}`,
      inputTokens: 100 + index,
      outputTokens: 1,
      messageCount: 0,
      sentEstimatedTokens: 0,
      at: index,
    })
  }
  expect(meter.anchorOf('s0')).toBeUndefined()
  expect(meter.anchorOf('s64')?.inputTokens).toBe(164)
  expect(meter.anchorOf('s1')?.inputTokens).toBe(101)
})
