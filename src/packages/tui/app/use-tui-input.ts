/**
 * TUI 输入 hook：在 Ink 的 useInput 之上补回 Backspace / Delete 的区分。
 *
 * Ink 6.8 的 parseKeypress 把终端发来的 `\x7f`（DEL，多数终端的 Backspace）和
 * `ESC[3~`（实体 Delete）/ Kitty `ESC[127u` 都解析成 `key.delete`，useInput 又把
 * input 清空。只拿 useInput 的 `(input, key)` 无法区分两者，于是退格会被 keymap
 * 路由成 deleteForward（光标在行尾时是空操作）。
 *
 * Ink 的 StdinContext 暴露了 `internal_eventEmitter`，它在调用 useInput 之前在
 * `input` 事件里保留了原始序列。这里用 `prependListener` 先于所有 useInput 监听者
 * 记下当前事件的原始序列，再按 `editingKeyFromRaw` 的规则纠正 key 标志后交给调用方。
 * 兼容逻辑只放在本文件，App / Composer 仍按 keymap 处理按键。
 *
 * @module dsc-tui/app/use-tui-input
 */
import { useEffect, useRef } from 'react'
import { useInput, useStdin } from 'ink'
import { applyEditingKeyFlags } from './terminal-input.js'

type InkInputHandler = Parameters<typeof useInput>[0]

/** Ink useInput 传下来的按键对象（在原始序列纠正之后）。 */
export type TuiInputKey = Parameters<InkInputHandler>[1]

/**
 * 与 Ink useInput 同签名的输入 hook；额外用原始输入序列纠正 `backspace` / `delete`。
 */
export function useTuiInput(handler: (input: string, key: TuiInputKey) => void): void {
  const { internal_eventEmitter } = useStdin()
  const rawRef = useRef('')
  useEffect(() => {
    const capture = (raw: unknown): void => {
      rawRef.current = typeof raw === 'string' ? raw : ''
    }
    // 必须 prepend：Ink 的 useInput 也是 input 监听者，注册顺序上子组件可能早于父组件；
    // 用 prepend 保证所有原始序列捕获都排在任何 useInput 回调之前。
    internal_eventEmitter.prependListener('input', capture)
    return () => {
      internal_eventEmitter.removeListener('input', capture)
      rawRef.current = ''
    }
  }, [internal_eventEmitter])
  useInput((input, key) => {
    handler(input, applyEditingKeyFlags(key, rawRef.current))
  })
}
