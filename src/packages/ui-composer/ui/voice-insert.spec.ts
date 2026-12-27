/**
 * 语音结果插入光标处的三条规则（2026-12-05）。
 *
 * 为什么是纯函数：插入点会撞上「用户刚切了会话、输入框被清空」「光标在中间」「前后没空格」
 * 三种真实情形，而它决定了用户看到的那句话长什么样——值得一条断言，而不是靠手点。
 *
 * @module dsc-ui-shell/plugins/composer/voice-insert.spec
 */
import { describe, expect, test } from 'vitest'
import { insertAtCaret } from './voice.js'

describe('insertAtCaret：识别结果落在哪', () => {
  test('空输入框：一句话放进去，光标在末尾', () => {
    expect(insertAtCaret('', '你好', 0)).toEqual({ value: '你好', caret: 2 })
  })

  test('光标在中间：插在中间，后半句不丢', () => {
    const result = insertAtCaret('前后', '中间', 1)
    expect(result.value).toBe('前 中间后')
    expect(result.caret).toBe(4)
  })

  test('光标越界（刚换过会话）：追加到末尾，不把原文切坏', () => {
    expect(insertAtCaret('abc', '尾巴', 999).value).toBe('abc 尾巴')
  })

  test('插入点前已是空白：不再补空格', () => {
    expect(insertAtCaret('abc ', '尾巴', 4).value).toBe('abc 尾巴')
  })

  test('空白识别结果：原文一字不动（端点偶尔回一个换行）', () => {
    expect(insertAtCaret('abc', '  \n ', 3)).toEqual({ value: 'abc', caret: 3 })
  })

  test('首尾空白去掉（识别结果带缩进很常见）', () => {
    expect(insertAtCaret('', '  你好世界  ', 0).value).toBe('你好世界')
  })
})
