/**
 * 语音文字受管区间的纯逻辑单测（`./voice-text.ts`）。
 *
 * @module dsc-ui-shell/composer/voice-text.spec
 */
import { describe, expect, test } from 'vitest'
import { applyVoiceText, beginVoiceText, removeVoiceText, settleVoiceText } from './voice-text'

describe('实时语音文字：受管区间', () => {
  test('光标在中间：中间结果插在中间并随快照整段替换（不追加）', () => {
    const region = beginVoiceText('前后', 1)
    const first = applyVoiceText('前后', region, '你好')
    expect(first.value).toBe('前你好后')
    expect(first.caret).toBe(3)
    const second = applyVoiceText(first.value, first.region, '你好世界')
    expect(second.value).toBe('前你好世界后')
    expect(second.caret).toBe(5)
  })

  test('光标在末尾：前缀保留，结果接在末尾', () => {
    const region = beginVoiceText('padding ', 8)
    const applied = applyVoiceText('padding ', region, '你好')
    expect(applied.value).toBe('padding 你好')
    expect(applied.caret).toBe(10)
  })

  test('最终文本替换临时结果（空最终文本 = 删除临时文字）', () => {
    const region = beginVoiceText('a', 1)
    const partial = applyVoiceText('a', region, '临时')
    const settled = settleVoiceText(partial.value, partial.region, '最终')
    expect(settled.value).toBe('a最终')
    expect(settled.caret).toBe(3)
    const cleared = settleVoiceText(partial.value, partial.region, '')
    expect(cleared.value).toBe('a')
  })

  test('用户接管（在语音文字后追加输入）：最终文本只替换语音那段，后缀保留且光标不动', () => {
    const region = beginVoiceText('', 0)
    const partial = applyVoiceText('', region, '你好')
    const userEdited = `${partial.value}，等一下`
    const settled = settleVoiceText(userEdited, partial.region, '你好，世界。', { userTookOver: true })
    expect(settled.value).toBe('你好，世界。，等一下')
    expect(settled.caret).toBeNull()
  })

  test('用户改了语音文字中间的内容：最终结果不写入，保留用户版本', () => {
    const region = beginVoiceText('', 0)
    const partial = applyVoiceText('', region, '你好世界')
    const userEdited = '你改世界'
    const settled = settleVoiceText(userEdited, partial.region, '最终文本', { userTookOver: true })
    expect(settled.value).toBe('你改世界')
    expect(settled.caret).toBeNull()
  })

  test('用户改了锚点之前的内容（起点前插入）：最终文本不写入，不把整段话重复插到末尾', () => {
    const region = beginVoiceText('后', 1)
    const partial = applyVoiceText('后', region, '你好')
    const userEdited = `开头${partial.value}`
    const settled = settleVoiceText(userEdited, partial.region, '你好世界', { userTookOver: true })
    expect(settled.value).toBe('开头后你好')
  })

  test('取消（Escape）：删掉语音文字，保留用户后缀', () => {
    const region = beginVoiceText('', 0)
    const partial = applyVoiceText('', region, '临时话')
    const withSuffix = `${partial.value}保留`
    const removed = removeVoiceText(withSuffix, partial.region)
    expect(removed.value).toBe('保留')
    expect(removed.caret).toBe(0)
  })

  test('取消时用户改过语音文字中间：不冒险删用户的字', () => {
    const region = beginVoiceText('', 0)
    const partial = applyVoiceText('', region, '你好')
    const removed = removeVoiceText('你改', partial.region)
    expect(removed.value).toBe('你改')
    expect(removed.caret).toBeNull()
  })

  test('锚点之前被用户改过：中间结果不再写入（起点前的快照对不上）', () => {
    const region = beginVoiceText('ab', 1)
    const applied = applyVoiceText('xab', region, '识别结果')
    expect(applied.value).toBe('xab')
    expect(applied.caret).toBeNull()
  })
})
