/**
 * paste-burst 状态机测试（假时间注入）。
 *
 * @module dsc/packages/tui/app/paste-burst.spec
 */
import { describe, expect, test } from 'vitest'
import {
  createPasteBurst,
  flushPasteBurst,
  isPasteBurstDue,
  observePasteKey,
  pasteBurstFlushAt,
} from './paste-burst.js'

const CONFIG = { windowMs: 10, enterSuppressionMs: 50, flushTimeoutMs: 30 }

describe('createPasteBurst / 配置', () => {
  test('默认配置与自定义配置', () => {
    expect(createPasteBurst().config).toEqual({
      windowMs: 24,
      enterSuppressionMs: 80,
      flushTimeoutMs: 40,
    })
    expect(createPasteBurst(CONFIG).config).toEqual(CONFIG)
    expect(createPasteBurst({ windowMs: -5, enterSuppressionMs: Number.NaN }).config).toEqual({
      windowMs: 0,
      enterSuppressionMs: 80,
      flushTimeoutMs: 40,
    })
  })

  test('空状态 flush 是空操作，定时器查询为 null', () => {
    const burst = createPasteBurst(CONFIG)
    const result = flushPasteBurst(burst, 10)
    expect(result.action).toBe('insert')
    expect(result.text).toBeUndefined()
    expect(result.burst).toEqual(burst)
    expect(pasteBurstFlushAt(burst)).toBeNull()
    expect(isPasteBurstDue(burst, 100)).toBe(false)
  })
})

describe('单字符 pending 与超时 flush', () => {
  test('首字符 defer，超时后按普通输入 insert', () => {
    const first = observePasteKey(createPasteBurst(CONFIG), { input: 'a', now: 0 })
    expect(first.action).toBe('defer')
    expect(first.text).toBeUndefined()
    expect(first.burst.buffer).toBe('a')
    expect(first.burst.active).toBe(false)
    expect(pasteBurstFlushAt(first.burst)).toBe(30)
    expect(isPasteBurstDue(first.burst, 29)).toBe(false)
    expect(isPasteBurstDue(first.burst, 30)).toBe(true)

    const flushed = flushPasteBurst(first.burst, 30)
    expect(flushed.action).toBe('insert')
    expect(flushed.text).toBe('a')
    expect(flushed.burst.buffer).toBe('')
    expect(flushed.burst.active).toBe(false)
    expect(flushed.burst.suppressEnterUntil).toBeNull()
  })

  test('慢速连续两键：旧字符 insert，新字符成为新 pending', () => {
    let burst = observePasteKey(createPasteBurst(CONFIG), { input: 'a', now: 0 }).burst
    const second = observePasteKey(burst, { input: 'b', now: 100 })
    expect(second.action).toBe('insert')
    expect(second.text).toBe('a')
    expect(second.burst.buffer).toBe('b')
    expect(second.burst.active).toBe(false)
    expect(second.burst.lastCharAt).toBe(100)
    const flushed = flushPasteBurst(second.burst, 130)
    expect(flushed.action).toBe('insert')
    expect(flushed.text).toBe('b')
  })

  test('单 emoji（两个 UTF-16 单元、一个字素）仍按字符处理而不是整块 paste', () => {
    const first = observePasteKey(createPasteBurst(CONFIG), { input: '😀', now: 0 })
    expect(first.action).toBe('defer')
    expect(first.burst.buffer).toBe('😀')
    const flushed = flushPasteBurst(first.burst, 30)
    expect(flushed.action).toBe('insert')
    expect(flushed.text).toBe('😀')
  })

  test('非字符键（空 input）把 pending 交回并清空缓冲', () => {
    const pending = observePasteKey(createPasteBurst(CONFIG), { input: 'a', now: 0 }).burst
    const result = observePasteKey(pending, { input: '', now: 5 })
    expect(result.action).toBe('insert')
    expect(result.text).toBe('a')
    expect(result.burst.buffer).toBe('')
  })
})

describe('burst 检测与 retro 首字符', () => {
  test('快速连续字符合并为一次 flush，首字符包含在内', () => {
    let burst = createPasteBurst(CONFIG)
    let result = observePasteKey(burst, { input: 'a', now: 0 })
    expect(result.action).toBe('defer')
    burst = result.burst

    result = observePasteKey(burst, { input: 'b', now: 5 })
    expect(result.action).toBe('defer')
    expect(result.burst.buffer).toBe('ab')
    expect(result.burst.active).toBe(true)
    burst = result.burst

    result = observePasteKey(burst, { input: 'c', now: 8 })
    expect(result.action).toBe('defer')
    expect(result.burst.buffer).toBe('abc')
    burst = result.burst
    expect(pasteBurstFlushAt(burst)).toBe(38)

    result = flushPasteBurst(burst, 38)
    expect(result.action).toBe('flush')
    expect(result.text).toBe('abc')
    burst = result.burst
    expect(burst.buffer).toBe('')
    expect(burst.active).toBe(false)
    expect(burst.lastPasteAt).toBe(38)
    expect(burst.suppressEnterUntil).toBe(88)
  })

  test('burst 结算后 Enter 在抑制窗口内被吞，窗口外放行', () => {
    let burst = createPasteBurst(CONFIG)
    burst = observePasteKey(burst, { input: 'a', now: 0 }).burst
    burst = observePasteKey(burst, { input: 'b', now: 5 }).burst
    burst = flushPasteBurst(burst, 35).burst

    const suppressed = observePasteKey(burst, { isReturn: true, now: 60 })
    expect(suppressed.action).toBe('suppressEnter')
    expect(suppressed.text).toBeUndefined()
    expect(suppressed.burst.buffer).toBe('')

    const allowed = observePasteKey(burst, { isReturn: true, now: 85 })
    expect(allowed.action).toBe('insert')
    expect(allowed.text).toBeUndefined()
  })

  test('burst 中快速 Enter 作为粘贴内容里的换行，不提交', () => {
    let burst = createPasteBurst(CONFIG)
    burst = observePasteKey(burst, { input: 'a', now: 0 }).burst
    burst = observePasteKey(burst, { input: 'b', now: 2 }).burst

    let result = observePasteKey(burst, { isReturn: true, now: 4 })
    expect(result.action).toBe('suppressEnter')
    expect(result.text).toBeUndefined()
    burst = result.burst
    expect(burst.buffer).toBe('ab\n')
    expect(burst.active).toBe(true)
    expect(burst.lastCharAt).toBe(4)

    result = observePasteKey(burst, { input: 'c', now: 6 })
    expect(result.action).toBe('defer')
    burst = result.burst
    expect(burst.buffer).toBe('ab\nc')

    result = flushPasteBurst(burst, 36)
    expect(result.action).toBe('flush')
    expect(result.text).toBe('ab\nc')
    expect(result.burst.suppressEnterUntil).toBe(86)

    const suppressed = observePasteKey(result.burst, { isReturn: true, now: 40 })
    expect(suppressed.action).toBe('suppressEnter')
  })

  test('burst 结束后窗口内 Enter 先吐出文本并抑制提交', () => {
    let burst = createPasteBurst(CONFIG)
    burst = observePasteKey(burst, { input: 'a', now: 0 }).burst
    burst = observePasteKey(burst, { input: 'b', now: 2 }).burst

    let result = observePasteKey(burst, { isReturn: true, now: 20 })
    expect(result.action).toBe('suppressEnter')
    expect(result.text).toBe('ab')
    expect(result.burst.buffer).toBe('')
    expect(result.burst.suppressEnterUntil).toBe(70)

    result = observePasteKey(result.burst, { isReturn: true, now: 30 })
    expect(result.action).toBe('suppressEnter')
    expect(result.text).toBeUndefined()

    result = observePasteKey(result.burst, { isReturn: true, now: 70 })
    expect(result.action).toBe('insert')
    expect(result.text).toBeUndefined()
  })

  test('burst 远超抑制窗口后才来的 Enter：先 flush 文本，再交回调用方处理 Enter', () => {
    let burst = createPasteBurst(CONFIG)
    burst = observePasteKey(burst, { input: 'a', now: 0 }).burst
    burst = observePasteKey(burst, { input: 'b', now: 2 }).burst

    const result = observePasteKey(burst, { isReturn: true, now: 100 })
    expect(result.action).toBe('flush')
    expect(result.text).toBe('ab')
    expect(result.burst.buffer).toBe('')
    expect(result.burst.suppressEnterUntil).toBe(150)
  })

  test('burst 后慢速新字符：旧 burst flush，新字符成为 pending', () => {
    let burst = createPasteBurst(CONFIG)
    burst = observePasteKey(burst, { input: 'a', now: 0 }).burst
    burst = observePasteKey(burst, { input: 'b', now: 2 }).burst

    const result = observePasteKey(burst, { input: 'c', now: 100 })
    expect(result.action).toBe('flush')
    expect(result.text).toBe('ab')
    expect(result.burst.buffer).toBe('c')
    expect(result.burst.active).toBe(false)
    expect(result.burst.lastCharAt).toBe(100)
    expect(result.burst.lastPasteAt).toBe(100)
    expect(result.burst.suppressEnterUntil).toBe(150)

    const flushed = flushPasteBurst(result.burst, 130)
    expect(flushed.action).toBe('insert')
    expect(flushed.text).toBe('c')
  })

  test('burst 中遇到非字符键：先 flush 再交回该键', () => {
    let burst = createPasteBurst(CONFIG)
    burst = observePasteKey(burst, { input: 'a', now: 0 }).burst
    burst = observePasteKey(burst, { input: 'b', now: 2 }).burst

    const result = observePasteKey(burst, { input: '', now: 5 })
    expect(result.action).toBe('flush')
    expect(result.text).toBe('ab')
    expect(result.burst.buffer).toBe('')
    expect(result.burst.suppressEnterUntil).toBe(55)
  })
})

describe('整块 paste 与普通 Enter', () => {
  test('多字符 input 直接 flush，含已 pending 的首字符', () => {
    const direct = observePasteKey(createPasteBurst(CONFIG), {
      input: 'hello\nworld',
      now: 100,
    })
    expect(direct.action).toBe('flush')
    expect(direct.text).toBe('hello\nworld')
    expect(direct.burst.suppressEnterUntil).toBe(150)

    const suppressed = observePasteKey(direct.burst, { isReturn: true, now: 110 })
    expect(suppressed.action).toBe('suppressEnter')

    const pending = observePasteKey(createPasteBurst(CONFIG), { input: 'a', now: 0 }).burst
    const retro = observePasteKey(pending, { input: 'bc', now: 5 })
    expect(retro.action).toBe('flush')
    expect(retro.text).toBe('abc')
  })

  test('没有缓冲也没有抑制时 Enter 原样放行', () => {
    const burst = createPasteBurst(CONFIG)
    const result = observePasteKey(burst, { isReturn: true, now: 0 })
    expect(result.action).toBe('insert')
    expect(result.text).toBeUndefined()
    expect(result.burst).toEqual(burst)
  })

  test('单个 pending 字符后按 Enter：字符先 insert，Enter 仍放行（不误判为粘贴）', () => {
    const pending = observePasteKey(createPasteBurst(CONFIG), { input: 'a', now: 0 }).burst
    const result = observePasteKey(pending, { isReturn: true, now: 20 })
    expect(result.action).toBe('insert')
    expect(result.text).toBe('a')
    expect(result.burst.buffer).toBe('')
    expect(result.burst.suppressEnterUntil).toBeNull()
  })

  test('input 恰好是 \\r 且未标 isReturn 时也按 Enter 处理', () => {
    const result = observePasteKey(createPasteBurst(CONFIG), { input: '\r', now: 0 })
    expect(result.action).toBe('insert')
    expect(result.text).toBeUndefined()
  })
})
