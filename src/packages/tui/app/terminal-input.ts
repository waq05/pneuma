/**
 * 终端协议输入序列（纯模块）：焦点上报（DECSET 1004）与括弧粘贴（DECSET 2004）。
 *
 * Ink 6 的 input parser 会把 `ESC[200~...ESC[201~` 拆成独立事件，但 useInput 层
 * 不认这些序列：`[200~` / `[201~` / `[I` / `[O` 会被当普通输入打进输入框。这里集中
 * 定义识别与粘贴文本净化，App / Composer 共用同一口径。
 *
 * 注意 Ink 把同一输入事件广播给所有 useInput 监听者（App 顶层与 Composer 都会收到），
 * 两层必须各自消费这些序列、不要重复插入：Composer 负责累积/插入，App 在括弧粘贴
 * 期间忽略键盘动作。
 *
 * @module dsc-tui/app/terminal-input
 */

/** 焦点事件：DECSET 1004 上报 `ESC [ I`（聚焦）/ `ESC [ O`（失焦）。 */
export type FocusInputKind = 'focus-in' | 'focus-out' | null

/** 判断一次 Ink useInput 事件是不是焦点上报序列（Ink 会剥掉前导 ESC）。 */
export function focusInputKind(input: string): FocusInputKind {
  if (input === '[I' || input === '\x1b[I') return 'focus-in'
  if (input === '[O' || input === '\x1b[O') return 'focus-out'
  return null
}

/** 括弧粘贴开始标记（`ESC [ 2 0 0 ~`；Ink 剥掉前导 ESC 后是 `[200~`）。 */
export function isBracketedPasteStart(input: string): boolean {
  return input === '[200~' || input === '\x1b[200~'
}

/** 括弧粘贴结束标记（`ESC [ 2 0 1 ~`）。 */
export function isBracketedPasteEnd(input: string): boolean {
  return input === '[201~' || input === '\x1b[201~'
}

/** 单次粘贴收集上限（字符），防止异常输入撑爆输入框/草稿。 */
export const MAX_BRACKETED_PASTE_CHARS = 1_000_000

/**
 * 净化粘贴文本：CRLF/CR 归一成 LF，剥掉控制字符（保留换行与制表）与 BiDi 控制符，
 * 超过上限按上限截断。与 raw 后端 `sanitizeInput` 同一口径。
 */
export function sanitizePastedText(
  text: string,
  maxChars: number = MAX_BRACKETED_PASTE_CHARS,
): string {
  if (typeof text !== 'string' || text === '') return ''
  const cleaned = text
    .replace(/\r\n?/g, '\n')
    .replace(
      /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g,
      '',
    )
  const limit = Number.isFinite(maxChars) ? Math.max(1, Math.floor(maxChars)) : MAX_BRACKETED_PASTE_CHARS
  return cleaned.length > limit ? cleaned.slice(0, limit) : cleaned
}
