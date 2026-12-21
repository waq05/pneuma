/**
 * 终端协议输入序列与按键规范化（纯模块）：焦点上报（DECSET 1004）、括弧粘贴（DECSET 2004），
 * 以及 Backspace / Delete 的原始序列区分。
 *
 * Ink 6 的 input parser 会把 `ESC[200~...ESC[201~` 拆成独立事件，但 useInput 层
 * 不认这些序列：`[200~` / `[201~` / `[I` / `[O` 会被当普通输入打进输入框。这里集中
 * 定义识别与粘贴文本净化，App / Composer 共用同一口径。
 *
 * 另外 Ink 6.8 的 parse-keypress 把 `\x7f`（DEL，多数终端的 Backspace）与 `ESC[3~`
 * （Delete）/ Kitty `ESC[127u` 都解析成 `key.delete`，且 useInput 会把 input 清空；
 * `editingKeyFromRaw` / `applyEditingKeyFlags` 让 `useTuiInput` 用原始序列把两者纠正回
 * `backspace` / `delete`，避免退格被 keymap 路由成 deleteForward。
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

/** Ink useInput 的按键对象里与退格 / 删除相关的两个标志（其余字段原样保留）。 */
export interface EditingKeyFlags {
  backspace?: boolean
  delete?: boolean
}

/** 从终端原始序列识别出的编辑键。 */
export type EditingKey = 'backspace' | 'delete'

/**
 * 从原始输入序列识别 Backspace / Delete：
 * - Backspace：DEL `\x7f`、BS `\x08`（含带 Meta 的 `ESC` 前缀）、Kitty `ESC[8u` / `ESC[127u`
 *   （可带 `;修饰:事件类型` 参数）；
 * - Delete：`ESC[3~`（可带修饰 / 事件类型）以及 rxvt 的 `ESC[3$` / `ESC[3^`。
 *
 * 其他序列（普通文本、方向键、鼠标、粘贴标记等）返回 null。
 */
export function editingKeyFromRaw(raw: string): EditingKey | null {
  if (raw === '\x7f' || raw === '\x08' || raw === '\x1b\x7f' || raw === '\x1b\x08') return 'backspace'
  if (/^\x1b\[(?:8|127)(?:;[\d:;]*)?u$/.test(raw)) return 'backspace'
  if (/^\x1b\[3(?:;[\d:;]*)?[~$^]$/.test(raw)) return 'delete'
  return null
}

/** 按原始序列纠正 Ink 误合并的退格 / 删除标志；其他按键原样返回。 */
export function applyEditingKeyFlags<K extends EditingKeyFlags>(key: K, raw: string): K {
  const kind = editingKeyFromRaw(raw)
  if (kind === null) return key
  return { ...key, backspace: kind === 'backspace', delete: kind === 'delete' }
}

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
