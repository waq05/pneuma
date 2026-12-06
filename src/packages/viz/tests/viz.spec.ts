/**
 * viz 包级测试：提示词段注册的身份与内容，以及「停用只丢提示词」的边界。
 *
 * 假 ctx 只实现 `prompt.register` 与 `effect`：本包不碰别的服务，多实现一项就是多余的
 * 耦合（也掩盖了「inject 写宽了」这种错）。
 *
 * @module @pneuma/viz/tests
 */
import { expect, test } from 'vitest'
import { VIZ_GUIDANCE, vizPlugin } from '../index.js'

/** 注册进提示词表的那一段（apply 里同步赋值）。 */
let registered: { id: string; text: string; order: number | undefined } | undefined
/** `ctx.effect` 收下的退订包装。 */
let effectWrapped: (() => unknown) | undefined

vizPlugin.apply(
  {
    prompt: {
      register: (id: string, text: () => string, options?: { order?: number }) => {
        registered = { id, text: text(), order: options?.order }
        return () => {}
      },
    },
    effect: (execute: () => unknown) => {
      effectWrapped = execute
    },
  } as never,
  {} as never,
)

test('注册的是 viz 这一段，顺序在规则段之后', () => {
  expect(registered?.id).toBe('viz')
  expect(registered?.order).toBe(64)
})

test('指引覆盖四种画法，并给出可直接照抄的例子', () => {
  expect(registered?.text).toBe(VIZ_GUIDANCE)
  expect(VIZ_GUIDANCE).toContain('markdown 表格')
  expect(VIZ_GUIDANCE).toContain('viz 围栏')
  expect(VIZ_GUIDANCE).toContain('mermaid 围栏')
  expect(VIZ_GUIDANCE).toContain('html-viz 围栏')
  // 例子必须是能直接过解析层的形状：kind 与 type 字段都在。
  expect(VIZ_GUIDANCE).toContain('"kind":"chart"')
  expect(VIZ_GUIDANCE).toContain('"type":"bar"')
  expect(VIZ_GUIDANCE).toContain('"kind":"flow"')
})

test('上限数字写进了指引（与解析层同口径）', () => {
  expect(VIZ_GUIDANCE).toContain('8 条')
  expect(VIZ_GUIDANCE).toContain('240')
  expect(VIZ_GUIDANCE).toContain('60')
  expect(VIZ_GUIDANCE).toContain('120')
})

test('注册交给 ctx.effect 退订（插件卸载后不留半句话）', () => {
  expect(typeof effectWrapped).toBe('function')
  expect(() => {
    effectWrapped?.()
  }).not.toThrow()
})
