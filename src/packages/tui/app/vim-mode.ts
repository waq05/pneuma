/**
 * Composer 的纯 Vim 状态机（不碰 React / ink），与 `textarea-model` 的
 * `TextAreaState = { value, caret }` 直接兼容（下标一律 UTF-16 code unit）。
 *
 * 模式：`normal` / `insert` / `replace` / `visual` / `visual-line`。
 *
 * 支持的动作：
 * - 移动：h / j / k / l、w / W / b / B / e / E、0 / ^ / $、gg / G（带计数前缀）；
 *   `f` / `F` / `t` / `T` 同行查找字符，`;` / `,` 重复 / 反向重复；
 * - 操作符：`d` / `c` / `y` 配合同上动作、`dd` / `cc` / `yy`、`D`（= `d$`）、`C`（= `c$`）、
 *   `s` / `S`、`x` / `X`、`dw` / `de` / `d$`、`cw`（词中到词尾，保留尾随空格）/ `cc` /
 *   `ciw` / `diw` / `yiw`（`aw` 也支持）；文本对象 `i"` / `a"`、`i'` / `a'`、反引号、
 *   `i(` / `a(`（`b`/`)`）、`i[` / `a[`、`i{` / `a{`（`B`/`}`）；`>` / `<` 缩进 / 反缩进；
 * - 编辑：`J` 合并行、`~` 切换大小写；
 * - 插入：`i` / `I` / `a` / `A` / `o` / `O`、`r`（替换 1 或 count 个字素）、`R`（替换模式）；
 * - 可视：`v` / `V` 进入，移动扩选，`d` / `x` 删除、`y` 复制、`c` 修改、`o` 交换两端，
 *   `u` / `U` / `~` 选区大小写、`>` / `<` 缩进、`Esc` 退出；
 * - 粘贴：`p` / `P`（charwise 贴光标后 / 前；linewise 贴当前行下 / 上，支持计数）；
 * - 寄存器：默认 `"`，`"a`–`"z` 选择命名寄存器、`"A`–`"Z` 追加、`"_` 黑洞寄存器；
 *   yank / delete / change 存入所选寄存器，linewise（`yy` / `dd` / `cc` / `V` 选区）带 linewise 标记；
 * - 撤销 / 重做：normal 模式 `u` 撤销、任意模式 `Ctrl+R`（也接受 `\x12`）重做。宿主可通过
 *   `opts.undo` / `opts.redo` 注入 `textarea-model` 的历史栈；不注入时返回
 *   `action: { type:'undo' | 'redo' }` 且不动 model，由宿主自己调；
 * - `Esc` 退出当前模式 / 取消待办前缀；数字前缀可多位累积（`12l`、`2dd`、`d2w`）。
 *
 * 已知不支持（会返回 `hint` 提示，不静默吞键）：行撤销 `U`、宏录制 / 回放 `q` / `@`、
 * `.` 重复上一次修改、`:` 命令行与 `:s`、标记 `m` / `'`、折叠等。
 *
 * 返回的 `action` 告诉宿主发生了什么副作用（编辑 / yank / undo / redo），无副作用为 null；
 * `hint` 是给底部提示条的可选短文案。纯函数：state / model / registers 均不可变。
 *
 * @module dsc-tui/app/vim-mode
 */
import { displayWidth } from './display-width.js'
import {
  clampCaret,
  deleteBackward,
  deleteForward,
  graphemeRanges,
  insertText,
  nextGrapheme,
  prevGrapheme,
  type TextAreaState,
} from './textarea-model.js'

export type VimMode = 'normal' | 'insert' | 'replace' | 'visual' | 'visual-line'
export type VimOperator = 'd' | 'c' | 'y' | '>' | '<'
export type VimEditKind = 'insert' | 'delete' | 'replace' | 'paste'

/** 寄存器里存的内容：文本 + 是否 linewise（整行粘贴口径）。 */
export interface VimRegisterValue {
  readonly text: string
  readonly linewise: boolean
}

/** Vim 状态（不可变；每次按键返回新对象）。 */
export interface VimState {
  readonly mode: VimMode
  /** 数字前缀（多位数累积；空串 = 未指定）。 */
  readonly count: string
  /** 待执行操作符（d / c / y）；null = 无。 */
  readonly operator: VimOperator | null
  /** 操作符之后的计数（d2w 的 2；空串 = 未指定）。 */
  readonly operatorCount: string
  /** 刚按了 `"` 正在等待寄存器名。 */
  readonly awaitingRegister: boolean
  /** 已通过 `"x` 选定、等下一条命令使用的寄存器名；null = 默认寄存器 `"`。 */
  readonly pendingRegister: string | null
  /** 刚按了 `g` 等第二个 `g`。 */
  readonly pendingG: boolean
  /** 刚按了 `r` 等替换字符。 */
  readonly pendingReplace: boolean
  /** 操作符后按了 `i` / `a` 等文本对象第二个键（ciw / di" / da(…）。 */
  readonly pendingTextObject: 'i' | 'a' | null
  /** 刚按了 `f` / `F` / `t` / `T`，等下一个查找字符。 */
  readonly pendingFind: 'f' | 'F' | 't' | 'T' | null
  /** 上一次查找（`;` / `,` 重复用）；null = 还没查找过。 */
  readonly lastFind: { readonly kind: 'f' | 'F' | 't' | 'T'; readonly char: string } | null
  /** 寄存器表：默认寄存器 `"` 与命名寄存器 a-z；值为文本与 linewise 标记。 */
  readonly registers: Readonly<Record<string, VimRegisterValue>>
  /** visual / visual-line 的锚点（UTF-16 偏移）；非可视模式为 null。 */
  readonly visualAnchor: number | null
  /** j / k 连续移动记住的显示列；null = 下次按当前光标计算。 */
  readonly preferredColumn: number | null
}

/** 副作用动作：宿主据此记录撤销栈 / 提示 / 状态。 */
export type VimAction =
  | { readonly type: 'edit'; readonly kind: VimEditKind }
  | {
      readonly type: 'yank'
      readonly register: string
      readonly text: string
      readonly linewise: boolean
    }
  | { readonly type: 'undo' }
  | { readonly type: 'redo' }

export interface VimReduceOptions {
  /** 撤销回调（通常包 textarea-model undo）；不传则返回 action `{ type:'undo' }`。 */
  readonly undo?: (model: TextAreaState) => TextAreaState
  /** 重做回调；不传则返回 action `{ type:'redo' }`。 */
  readonly redo?: (model: TextAreaState) => TextAreaState
}

export interface VimReduceResult {
  readonly state: VimState
  readonly model: TextAreaState
  readonly action: VimAction | null
  readonly hint?: string
}

/** 新建 Vim 状态；默认 normal 模式，空寄存器表。 */
export function createVimState(mode: VimMode = 'normal'): VimState {
  const valid: VimMode =
    mode === 'insert' || mode === 'replace' || mode === 'visual' || mode === 'visual-line'
      ? mode
      : 'normal'
  return {
    mode: valid,
    count: '',
    operator: null,
    operatorCount: '',
    awaitingRegister: false,
    pendingRegister: null,
    pendingG: false,
    pendingReplace: false,
    pendingTextObject: null,
    pendingFind: null,
    lastFind: null,
    registers: {},
    visualAnchor: null,
    preferredColumn: null,
  }
}

function vimResult(
  state: VimState,
  model: TextAreaState,
  action: VimAction | null,
  hint?: string,
): VimReduceResult {
  return hint === undefined ? { state, model, action } : { state, model, action, hint }
}

/** 清掉所有待办前缀、回到 normal 模式（寄存器与 lastFind 保留，pendingRegister 清）。 */
function idleNormal(state: VimState): VimState {
  return {
    mode: 'normal',
    count: '',
    operator: null,
    operatorCount: '',
    awaitingRegister: false,
    pendingRegister: null,
    pendingG: false,
    pendingReplace: false,
    pendingTextObject: null,
    pendingFind: null,
    lastFind: state.lastFind,
    registers: state.registers,
    visualAnchor: null,
    preferredColumn: null,
  }
}

function idleVisual(state: VimState, mode: 'visual' | 'visual-line', anchor: number): VimState {
  // `"av`：进入 visual 不能把已选中的寄存器丢掉（E-06）。
  return {
    ...idleNormal(state),
    pendingRegister: state.pendingRegister,
    mode,
    visualAnchor: anchor,
  }
}

function withRegister(
  registers: Readonly<Record<string, VimRegisterValue>>,
  name: string,
  value: VimRegisterValue,
): Readonly<Record<string, VimRegisterValue>> {
  return { ...registers, [name]: value }
}

/**
 * 写入寄存器（E-06）：
 * - `"_` 黑洞寄存器：不存任何内容，返回原表；
 * - `"A`–`"Z`：追加到对应小写寄存器（行式 / 字符式都为纯文本追加，行式之间补 `\n`）；
 * - `"a`–`"z` / 默认 `"`：覆盖写入。
 */
function writeRegister(
  registers: Readonly<Record<string, VimRegisterValue>>,
  name: string,
  text: string,
  linewise: boolean,
): Readonly<Record<string, VimRegisterValue>> {
  if (name === '_') return registers
  if (/^[A-Z]$/.test(name)) {
    const target = name.toLowerCase()
    const existing = registers[target]
    if (existing === undefined || existing.text === '') {
      return withRegister(registers, target, { text, linewise })
    }
    const combined =
      existing.linewise || linewise
        ? `${existing.text}\n${text}`
        : `${existing.text}${text}`
    return withRegister(registers, target, {
      text: combined,
      linewise: existing.linewise || linewise,
    })
  }
  return withRegister(registers, name, { text, linewise })
}

/** 读取寄存器（黑洞 / 不存在返回 undefined；`A` 读回小写 `a`）。 */
function readRegister(
  registers: Readonly<Record<string, VimRegisterValue>>,
  name: string,
): VimRegisterValue | undefined {
  if (name === '_') return undefined
  const target = /^[A-Z]$/.test(name) ? name.toLowerCase() : name
  return registers[target]
}

function isValidRegisterName(name: string): boolean {
  return name === '"' || name === '_' || /^[a-zA-Z]$/.test(name)
}

// ── 按键归一化 ──────────────────────────────────────────────────────────────

const SPECIAL_KEYS = new Set([
  'Escape',
  'Enter',
  'Backspace',
  'Delete',
  'Tab',
  'ArrowLeft',
  'ArrowRight',
  'ArrowUp',
  'ArrowDown',
  'Home',
  'End',
  'Ctrl+R',
])

function normalizeKey(key: string): string {
  if (typeof key !== 'string' || key === '') return ''
  if (key === '\x1b' || key === 'Esc' || key === 'Escape') return 'Escape'
  if (key === '\r' || key === '\n' || key === 'Enter') return 'Enter'
  if (key === '\x7f' || key === '\x08' || key === 'Backspace') return 'Backspace'
  if (key === '\x12' || key.toLowerCase() === 'ctrl+r') return 'Ctrl+R'
  if (key === '\t' || key === 'Tab') return 'Tab'
  if (
    key === 'ArrowLeft' ||
    key === 'ArrowRight' ||
    key === 'ArrowUp' ||
    key === 'ArrowDown' ||
    key === 'Home' ||
    key === 'End' ||
    key === 'Delete'
  ) {
    return key
  }
  return key
}

function isPrintableInput(key: string): boolean {
  if (key === '') return false
  if (SPECIAL_KEYS.has(key)) return false
  if (/^(?:Ctrl|Alt|Meta)\+/i.test(key)) return false
  return true
}

function isSingleGrapheme(text: string): boolean {
  if (text === '') return false
  return nextGrapheme(text, 0) === text.length
}

// ── 行 / 字素 / 显示列工具 ──────────────────────────────────────────────────

interface LineSpan {
  readonly index: number
  readonly start: number
  readonly end: number
  readonly text: string
}

let cachedSpansValue: string | null = null
let cachedSpans: LineSpan[] = []

function lineSpans(value: string): LineSpan[] {
  if (value === cachedSpansValue) return cachedSpans
  const spans: LineSpan[] = []
  let start = 0
  let index = 0
  for (;;) {
    const newline = value.indexOf('\n', start)
    const end = newline === -1 ? value.length : newline
    spans.push({ index, start, end, text: value.slice(start, end) })
    if (newline === -1) break
    start = newline + 1
    index += 1
  }
  cachedSpansValue = value
  cachedSpans = spans
  return spans
}

function lineAt(value: string, offset: number): LineSpan {
  const spans = lineSpans(value)
  const pos = clampCaret(value, offset)
  let low = 0
  let high = spans.length - 1
  let chosen = spans[0]!
  while (low <= high) {
    const mid = (low + high) >> 1
    const span = spans[mid]!
    if (span.start <= pos) {
      chosen = span
      low = mid + 1
    } else {
      high = mid - 1
    }
  }
  return chosen
}

function snapToGraphemeStart(value: string, offset: number): number {
  const pos = clampCaret(value, offset)
  if (pos <= 0) return 0
  if (pos >= value.length) return value.length
  const end = nextGrapheme(value, pos)
  return prevGrapheme(value, end)
}

/** normal 模式光标必须落在字素起点；非空行的行尾吸附到最后一个字素起点。 */
function normalPosition(value: string, offset: number): number {
  const pos = snapToGraphemeStart(value, offset)
  const span = lineAt(value, pos)
  if (span.start === span.end) return span.start
  if (pos <= span.start) return span.start
  if (pos >= span.end) return prevGrapheme(value, span.end)
  return pos
}

function normalModel(value: string, caret: number): TextAreaState {
  return { value, caret: normalPosition(value, caret) }
}

function firstNonBlankOffset(value: string, span: LineSpan): number {
  let cursor = span.start
  while (cursor < span.end) {
    const end = Math.min(nextGrapheme(value, cursor), span.end)
    const segment = value.slice(cursor, end)
    if (!/^\s+$/u.test(segment)) return cursor
    if (end <= cursor) break
    cursor = end
  }
  return span.end
}

function lineStartOffsetAt(value: string, lineIndex: number): number {
  const spans = lineSpans(value)
  const clamped = Math.max(0, Math.min(lineIndex, spans.length - 1))
  return spans[clamped]!.start
}

function displayColumnOf(value: string, span: LineSpan, offset: number): number {
  const within = Math.max(span.start, Math.min(offset, span.end))
  return displayWidth(value.slice(span.start, within))
}

function offsetAtDisplayColumn(
  value: string,
  span: LineSpan,
  targetColumn: number,
  mode: 'normal' | 'insert',
): number {
  if (span.start === span.end) return span.start
  let cursor = span.start
  let column = 0
  let lastStart = span.start
  while (cursor < span.end) {
    const end = Math.min(nextGrapheme(value, cursor), span.end)
    if (end <= cursor) break
    const width = displayWidth(value.slice(cursor, end))
    if (mode === 'insert') {
      if (column >= targetColumn) return cursor
      if (column + width > targetColumn) return cursor
      if (end >= span.end) return span.end
    } else if (column + width > targetColumn) {
      return cursor
    } else {
      lastStart = cursor
    }
    column += width
    cursor = end
  }
  return mode === 'insert' ? span.end : lastStart
}

// ── 词法 / 词移动 ───────────────────────────────────────────────────────────

type TokenKind = 'space' | 'word' | 'punct'

interface Token {
  readonly start: number
  readonly end: number
  readonly text: string
  readonly kind: TokenKind
}

let cachedTokenValue: string | null = null
let cachedTokens: Token[] = []

function classifyToken(text: string): TokenKind {
  if (text.length === 1) {
    const code = text.charCodeAt(0)
    if (code === 32 || code === 9 || code === 10 || code === 11 || code === 12 || code === 13) {
      return 'space'
    }
    if (
      (code >= 48 && code <= 57) ||
      (code >= 65 && code <= 90) ||
      (code >= 97 && code <= 122) ||
      code === 95
    ) {
      return 'word'
    }
    if (code < 128) return 'punct'
  }
  if (/^\s+$/u.test(text)) return 'space'
  if (/^[\p{L}\p{N}\p{M}_]+$/u.test(text)) return 'word'
  return 'punct'
}

/**
 * 词法切分：单次遍历已切好的字素表（O(N)），同一文本连续命令命中缓存。
 * 旧实现对每个 token 调 `nextGrapheme` 从头线性扫，整体 O(N²)（F-52）。
 */
function tokenize(value: string): Token[] {
  if (cachedTokenValue === value) return cachedTokens
  const tokens: Token[] = []
  for (const range of graphemeRanges(value)) {
    tokens.push({
      start: range.index,
      end: range.end,
      text: range.segment,
      kind: classifyToken(range.segment),
    })
  }
  cachedTokenValue = value
  cachedTokens = tokens
  return tokens
}

function tokenKind(token: Token, bigWord: boolean): TokenKind {
  if (bigWord && token.kind !== 'space') return 'word'
  return token.kind
}

function tokenIndexContaining(tokens: readonly Token[], offset: number): number {
  let low = 0
  let high = tokens.length - 1
  let answer = tokens.length
  while (low <= high) {
    const mid = (low + high) >> 1
    const token = tokens[mid]!
    if (token.end > offset) {
      answer = mid
      high = mid - 1
    } else {
      low = mid + 1
    }
  }
  if (answer < tokens.length && tokens[answer]!.start <= offset) return answer
  return tokens.length
}

/** w / W：向前到下一个词首（exclusive 终点，可能等于 value.length）。 */
function wordForwardRaw(value: string, startOffset: number, count: number, bigWord: boolean): number {
  const tokens = tokenize(value)
  let index = tokenIndexContaining(tokens, startOffset)
  const steps = Math.max(1, count)
  for (let step = 0; step < steps; step += 1) {
    if (index >= tokens.length) return value.length
    const currentKind = tokenKind(tokens[index]!, bigWord)
    if (currentKind !== 'space') {
      while (index < tokens.length && tokenKind(tokens[index]!, bigWord) === currentKind) index += 1
    }
    while (index < tokens.length && tokenKind(tokens[index]!, bigWord) === 'space') index += 1
    if (index >= tokens.length) return value.length
  }
  return tokens[index]!.start
}

/** b / B：向后到当前词首（光标在词中时）或上一个词首。 */
function wordBackwardRaw(value: string, startOffset: number, count: number, bigWord: boolean): number {
  const tokens = tokenize(value)
  if (tokens.length === 0) return 0
  let index = tokenIndexContaining(tokens, startOffset)
  if (index >= tokens.length) {
    index = tokens.length - 1
    while (index >= 0 && tokenKind(tokens[index]!, bigWord) === 'space') index -= 1
    if (index < 0) return 0
  }
  const steps = Math.max(1, count)
  for (let step = 0; step < steps; step += 1) {
    const current = tokens[index]
    if (current === undefined) return 0
    const currentKind = tokenKind(current, bigWord)
    if (currentKind !== 'space' && index > 0) {
      const previousKind = tokenKind(tokens[index - 1]!, bigWord)
      if (previousKind === currentKind) {
        while (index > 0 && tokenKind(tokens[index - 1]!, bigWord) === currentKind) index -= 1
        continue
      }
    }
    index -= 1
    while (index >= 0 && tokenKind(tokens[index]!, bigWord) === 'space') index -= 1
    if (index < 0) return 0
    const kind = tokenKind(tokens[index]!, bigWord)
    while (index > 0 && tokenKind(tokens[index - 1]!, bigWord) === kind) index -= 1
  }
  return tokens[index]?.start ?? 0
}

/**
 * e / E：向后跳到词尾（返回目标词最后一个字素的起点）。
 *
 * `advanceFromEnd=true`（普通 e/E 移动）时，光标已在当前词尾则继续跳到下一个词尾；
 * `false`（操作符 de/ce 用）时停在当前词尾，避免从词尾再吃掉下一个词。
 */
function wordEndMotion(
  value: string,
  startOffset: number,
  count: number,
  bigWord: boolean,
  advanceFromEnd: boolean,
): { readonly offset: number; readonly found: boolean } {
  const tokens = tokenize(value)
  if (tokens.length === 0) return { offset: startOffset, found: false }
  let index = tokenIndexContaining(tokens, startOffset)
  if (index >= tokens.length) {
    index = tokens.length - 1
    while (index >= 0 && tokenKind(tokens[index]!, bigWord) === 'space') index -= 1
    if (index < 0) return { offset: startOffset, found: false }
  }
  const steps = Math.max(1, count)
  let lastIndex = index
  let found = false
  for (let step = 0; step < steps; step += 1) {
    const current = tokens[index]
    if (current === undefined) break
    let enteredFromSpace = false
    if (tokenKind(current, bigWord) === 'space') {
      let nextIndex = index
      while (nextIndex < tokens.length && tokenKind(tokens[nextIndex]!, bigWord) === 'space') {
        nextIndex += 1
      }
      if (nextIndex >= tokens.length) break
      index = nextIndex
      enteredFromSpace = true
    }
    const kind = tokenKind(tokens[index]!, bigWord)
    let runEnd = index
    while (runEnd < tokens.length - 1 && tokenKind(tokens[runEnd + 1]!, bigWord) === kind) {
      runEnd += 1
    }
    const shouldAdvance = step > 0 || (advanceFromEnd && !enteredFromSpace)
    if (runEnd === index && shouldAdvance) {
      let nextIndex = index + 1
      while (nextIndex < tokens.length && tokenKind(tokens[nextIndex]!, bigWord) === 'space') {
        nextIndex += 1
      }
      if (nextIndex >= tokens.length) break
      const nextKind = tokenKind(tokens[nextIndex]!, bigWord)
      let nextRunEnd = nextIndex
      while (
        nextRunEnd < tokens.length - 1 &&
        tokenKind(tokens[nextRunEnd + 1]!, bigWord) === nextKind
      ) {
        nextRunEnd += 1
      }
      index = nextRunEnd
    } else {
      index = runEnd
    }
    lastIndex = index
    found = true
  }
  if (!found) {
    const fallback = tokens[Math.min(lastIndex, tokens.length - 1)]?.start ?? startOffset
    return { offset: fallback, found: false }
  }
  return { offset: tokens[lastIndex]!.start, found: true }
}

/** 光标所在词的连续同类段（iw 文本对象）；换行不并入空白段。 */
function wordRunRange(value: string, offset: number): { start: number; end: number } | null {
  const tokens = tokenize(value)
  if (tokens.length === 0) return null
  let index = tokenIndexContaining(tokens, offset)
  if (index >= tokens.length) {
    index = tokens.length - 1
    while (index >= 0 && tokens[index]!.kind === 'space') index -= 1
    if (index < 0) return null
  }
  const token = tokens[index]
  if (token === undefined) return null
  const kind = token.kind
  if (kind === 'space' && token.text === '\n') return null
  let first = index
  while (first > 0) {
    const previous = tokens[first - 1]
    if (previous === undefined || previous.kind !== kind) break
    if (kind === 'space' && previous.text === '\n') break
    first -= 1
  }
  let last = index
  while (last < tokens.length - 1) {
    const next = tokens[last + 1]
    if (next === undefined || next.kind !== kind) break
    if (kind === 'space' && next.text === '\n') break
    last += 1
  }
  return { start: tokens[first]!.start, end: tokens[last]!.end }
}

// ── f/F/t/T 字符查找 ────────────────────────────────────────────────────────

type FindKind = 'f' | 'F' | 't' | 'T'

interface FindMotionResult {
  readonly motion: number
  readonly range: { readonly start: number; readonly end: number } | null
  readonly found: boolean
}

function reverseFindKind(kind: FindKind): FindKind {
  switch (kind) {
    case 'f':
      return 'F'
    case 'F':
      return 'f'
    case 't':
      return 'T'
    case 'T':
      return 't'
  }
}

/**
 * 同行查找字符（count 为第几处）。`motion` 是普通移动后的落点；`range` 是操作符
 * （d/c 等）删除的字符区间：`f` 含目标、`t` 到目标前、`F` 含目标、`T` 到目标后。
 */
function findCharMotion(
  value: string,
  caret: number,
  kind: FindKind,
  char: string,
  count: number,
): FindMotionResult {
  const span = lineAt(value, caret)
  const pos = normalPosition(value, caret)
  if (char === '' || char.includes('\n')) return { motion: pos, range: null, found: false }
  const steps = Math.max(1, count)
  const forward = kind === 'f' || kind === 't'
  let found = -1
  if (forward) {
    let searchFrom = Math.min(span.end, nextGrapheme(value, pos))
    for (let step = 0; step < steps; step += 1) {
      const at = value.indexOf(char, searchFrom)
      if (at === -1 || at + char.length > span.end) {
        return { motion: pos, range: null, found: false }
      }
      found = at
      searchFrom = nextGrapheme(value, at)
      if (searchFrom <= at || searchFrom > span.end) break
    }
  } else {
    if (pos <= span.start) return { motion: pos, range: null, found: false }
    let searchFrom = Math.max(span.start, prevGrapheme(value, pos))
    for (let step = 0; step < steps; step += 1) {
      const at = value.lastIndexOf(char, searchFrom)
      if (at < span.start || at < 0) return { motion: pos, range: null, found: false }
      found = at
      if (at <= span.start) break
      searchFrom = prevGrapheme(value, at)
    }
  }
  if (found < 0) return { motion: pos, range: null, found: false }
  if (kind === 'f') {
    const targetEnd = Math.min(value.length, nextGrapheme(value, found))
    return {
      motion: found,
      range: pos < found ? { start: pos, end: targetEnd } : null,
      found: true,
    }
  }
  if (kind === 'F') {
    return {
      motion: found,
      range: found < pos ? { start: found, end: pos } : null,
      found: true,
    }
  }
  if (kind === 't') {
    const motion = Math.max(span.start, prevGrapheme(value, found))
    return {
      motion,
      range: found > pos ? { start: pos, end: found } : null,
      found: true,
    }
  }
  const motion = Math.min(span.end, nextGrapheme(value, found))
  return {
    motion,
    range: motion < pos ? { start: motion, end: pos } : null,
    found: true,
  }
}

// ── 文本对象 / 行操作 ───────────────────────────────────────────────────────

function wordObjectRange(
  value: string,
  caret: number,
  inner: boolean,
): { start: number; end: number } | null {
  const run = wordRunRange(value, caret)
  if (run === null) return null
  if (inner) return run
  const runText = value.slice(run.start, run.end)
  if (/^\s+$/u.test(runText)) {
    let end = run.end
    if (end < value.length && value[end] !== '\n') {
      const next = wordRunRange(value, end)
      if (next !== null) end = next.end
    }
    return { start: run.start, end }
  }
  let cursor = run.end
  while (cursor < value.length) {
    const nextEnd = nextGrapheme(value, cursor)
    if (nextEnd <= cursor) break
    const segment = value.slice(cursor, nextEnd)
    if (segment === '\n' || !/^\s+$/u.test(segment)) break
    cursor = nextEnd
  }
  if (cursor > run.end) return { start: run.start, end: cursor }
  cursor = run.start
  while (cursor > 0) {
    const prevStart = prevGrapheme(value, cursor)
    const segment = value.slice(prevStart, cursor)
    if (segment === '\n' || !/^\s+$/u.test(segment)) break
    cursor = prevStart
  }
  return { start: cursor, end: run.end }
}

function quoteObjectRange(
  value: string,
  caret: number,
  quote: string,
  inner: boolean,
): { start: number; end: number } | null {
  const span = lineAt(value, caret)
  const positions: number[] = []
  for (let index = span.start; index < span.end; index += 1) {
    if (value[index] === quote) positions.push(index)
  }
  let chosen: { open: number; close: number } | null = null
  for (let pair = 0; pair + 1 < positions.length; pair += 2) {
    const open = positions[pair]!
    const close = positions[pair + 1]!
    if (caret <= close && caret >= open) {
      chosen = { open, close }
      break
    }
    if (caret < open) {
      chosen = { open, close }
      break
    }
  }
  if (chosen === null) return null
  return inner
    ? { start: chosen.open + 1, end: chosen.close }
    : { start: chosen.open, end: chosen.close + 1 }
}

function bracketObjectRange(
  value: string,
  caret: number,
  openChar: string,
  closeChar: string,
  inner: boolean,
): { start: number; end: number } | null {
  const span = lineAt(value, caret)
  const stack: number[] = []
  const pairs: Array<{ open: number; close: number }> = []
  for (let index = span.start; index < span.end; index += 1) {
    const char = value[index]
    if (char === openChar) stack.push(index)
    else if (char === closeChar) {
      const open = stack.pop()
      if (open !== undefined) pairs.push({ open, close: index })
    }
  }
  if (pairs.length === 0) return null
  let chosen: { open: number; close: number } | null = null
  let bestSize = Number.POSITIVE_INFINITY
  for (const pair of pairs) {
    if (caret >= pair.open && caret <= pair.close) {
      const size = pair.close - pair.open
      if (size < bestSize) {
        bestSize = size
        chosen = pair
      }
    }
  }
  if (chosen === null) {
    for (const pair of pairs) {
      if (pair.open >= caret && (chosen === null || pair.open < chosen.open)) chosen = pair
    }
  }
  if (chosen === null) return null
  return inner
    ? { start: chosen.open + 1, end: chosen.close }
    : { start: chosen.open, end: chosen.close + 1 }
}

function textObjectRange(
  value: string,
  caret: number,
  inner: boolean,
  key: string,
): { start: number; end: number } | null {
  if (key === 'w' || key === 'W') return wordObjectRange(value, caret, inner)
  if (key === '"' || key === "'" || key === '`') return quoteObjectRange(value, caret, key, inner)
  if (key === '(' || key === ')' || key === 'b') return bracketObjectRange(value, caret, '(', ')', inner)
  if (key === '[' || key === ']') return bracketObjectRange(value, caret, '[', ']', inner)
  if (key === '{' || key === '}' || key === 'B') return bracketObjectRange(value, caret, '{', '}', inner)
  return null
}

interface ValueEdit {
  readonly value: string
  readonly caret: number
  readonly changed: boolean
}

/** J：把当前行与后续行合并（默认合并 1 对；带计数时总共合并 count 行）。 */
function joinLinesAt(
  value: string,
  caret: number,
  count: number,
  hasExplicitCount: boolean,
): ValueEdit {
  const span = lineAt(value, caret)
  const pairs = hasExplicitCount ? Math.max(0, count - 1) : 1
  if (pairs <= 0) return { value, caret, changed: false }
  let nextValue = value
  let lineEnd = span.end
  let joined = 0
  for (let step = 0; step < pairs; step += 1) {
    if (lineEnd >= nextValue.length) break
    const nextNewline = nextValue.indexOf('\n', lineEnd + 1)
    const nextEnd = nextNewline === -1 ? nextValue.length : nextNewline
    const nextTrimmed = nextValue.slice(lineEnd + 1, nextEnd).replace(/^\s+/, '')
    const left = nextValue.slice(span.start, lineEnd)
    const needsSpace = left !== '' && !/\s$/.test(left) && nextTrimmed !== ''
    const replacement = `${needsSpace ? ' ' : ''}${nextTrimmed}`
    nextValue = nextValue.slice(0, lineEnd) + replacement + nextValue.slice(nextEnd)
    lineEnd += replacement.length
    joined += 1
  }
  if (joined === 0) return { value, caret, changed: false }
  return {
    value: nextValue,
    caret: normalPosition(nextValue, Math.min(span.end, nextValue.length)),
    changed: true,
  }
}

function toggleCaseSegment(segment: string): string {
  const lower = segment.toLowerCase()
  const upper = segment.toUpperCase()
  if (segment === lower && upper !== segment) return upper
  if (segment === upper && lower !== segment) return lower
  return segment === lower ? upper : lower
}

function toggleCaseText(text: string): string {
  let out = ''
  for (const range of graphemeRanges(text)) out += toggleCaseSegment(range.segment)
  return out
}

function toggleCaseMotion(value: string, caret: number, count: number): ValueEdit {
  const span = lineAt(value, caret)
  let cursor = caret
  let replaced = ''
  for (let step = 0; step < count && cursor < span.end; step += 1) {
    const end = Math.min(nextGrapheme(value, cursor), span.end)
    if (end <= cursor) break
    replaced += toggleCaseSegment(value.slice(cursor, end))
    cursor = end
  }
  if (cursor === caret) return { value, caret, changed: false }
  const insertedEnd = caret + replaced.length
  const nextValue = value.slice(0, caret) + replaced + value.slice(cursor)
  const nextCaret =
    cursor < span.end
      ? insertedEnd
      : Math.max(span.start, prevGrapheme(nextValue, insertedEnd))
  return { value: nextValue, caret: normalPosition(nextValue, nextCaret), changed: true }
}

const INDENT_UNIT = '  '

function indentLineText(line: string, direction: '>' | '<'): string {
  if (direction === '>') return line === '' ? line : `${INDENT_UNIT}${line}`
  if (line.startsWith('\t')) return line.slice(1)
  let remove = 0
  while (remove < INDENT_UNIT.length && line[remove] === ' ') remove += 1
  return line.slice(remove)
}

function applyIndentLines(
  value: string,
  fromLine: number,
  toLine: number,
  direction: '>' | '<',
): ValueEdit {
  const spans = lineSpans(value)
  const from = Math.max(0, Math.min(Math.min(fromLine, toLine), spans.length - 1))
  const to = Math.max(0, Math.min(Math.max(fromLine, toLine), spans.length - 1))
  const startSpan = spans[from]!
  const endSpan = spans[to]!
  const block = value.slice(startSpan.start, endSpan.end)
  const transformed = block
    .split('\n')
    .map((line) => indentLineText(line, direction))
    .join('\n')
  if (transformed === block) return { value, caret: startSpan.start, changed: false }
  const nextValue = value.slice(0, startSpan.start) + transformed + value.slice(endSpan.end)
  return { value: nextValue, caret: normalPosition(nextValue, startSpan.start), changed: true }
}

// ── 计数 / 移动 ─────────────────────────────────────────────────────────────

/** 计数上限：防止 `9999999999p` 之类超大计数分配 GB 级数组 / 抛 RangeError。 */
export const MAX_VIM_COUNT = 9999
/** 粘贴重复结果的最大字符数（repeatText / repeatLines 的安全阀）。 */
const MAX_REPEAT_CHARS = 1_000_000

function parseCount(digits: string, fallback = 1): number {
  if (typeof digits !== 'string' || digits === '') return fallback
  const parsed = Number.parseInt(digits, 10)
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback
  return Math.min(parsed, MAX_VIM_COUNT)
}

/** 追加计数位：超过上限后钉在 MAX_VIM_COUNT，计数串不会无限增长/溢出。 */
function appendCount(digits: string, key: string): string {
  const next = `${digits}${key}`
  if (next.length > 8) return String(MAX_VIM_COUNT)
  const parsed = Number.parseInt(next, 10)
  if (!Number.isFinite(parsed)) return String(MAX_VIM_COUNT)
  return String(Math.min(parsed, MAX_VIM_COUNT))
}

function hasCount(state: VimState): boolean {
  return state.count !== '' || state.operatorCount !== ''
}

function totalOperatorCount(state: VimState): number {
  const total = parseCount(state.count, 1) * parseCount(state.operatorCount, 1)
  return Number.isFinite(total) && total > 0 ? Math.min(total, MAX_VIM_COUNT) : 1
}

interface MotionMove {
  readonly offset: number
  readonly column: number | null
}

function moveByMotion(
  value: string,
  caret: number,
  key: string,
  count: number,
  hasExplicitCount: boolean,
  preferredColumn: number | null,
): MotionMove | null {
  const spans = lineSpans(value)
  const span = lineAt(value, caret)
  switch (key) {
    case 'h': {
      let offset = caret
      for (let step = 0; step < count; step += 1) {
        if (offset <= span.start) break
        const previous = prevGrapheme(value, offset)
        if (previous < span.start) break
        offset = previous
      }
      return { offset: normalPosition(value, offset), column: null }
    }
    case 'l': {
      let offset = caret
      for (let step = 0; step < count; step += 1) {
        if (offset >= span.end) break
        const next = Math.min(nextGrapheme(value, offset), span.end)
        if (next <= offset || next >= span.end) break
        offset = next
      }
      return { offset: normalPosition(value, offset), column: null }
    }
    case '0':
      return { offset: normalPosition(value, span.start), column: null }
    case '^': {
      const raw = firstNonBlankOffset(value, span)
      return {
        offset: normalPosition(value, raw < span.end ? raw : span.start),
        column: null,
      }
    }
    case '$': {
      const targetIndex = Math.max(0, Math.min(span.index + count - 1, spans.length - 1))
      const targetSpan = spans[targetIndex]!
      const raw =
        targetSpan.start === targetSpan.end
          ? targetSpan.start
          : prevGrapheme(value, targetSpan.end)
      return { offset: normalPosition(value, raw), column: null }
    }
    case 'w':
    case 'W': {
      const raw = wordForwardRaw(value, caret, count, key === 'W')
      return { offset: normalPosition(value, raw), column: null }
    }
    case 'b':
    case 'B': {
      const raw = wordBackwardRaw(value, caret, count, key === 'B')
      return { offset: normalPosition(value, raw), column: null }
    }
    case 'e':
    case 'E': {
      const result = wordEndMotion(value, caret, count, key === 'E', true)
      return { offset: normalPosition(value, result.found ? result.offset : caret), column: null }
    }
    case 'j':
    case 'k': {
      const column = preferredColumn ?? displayColumnOf(value, span, caret)
      const delta = key === 'j' ? count : -count
      const targetIndex = Math.max(0, Math.min(span.index + delta, spans.length - 1))
      const targetSpan = spans[targetIndex]!
      const raw = offsetAtDisplayColumn(value, targetSpan, column, 'normal')
      return { offset: normalPosition(value, raw), column }
    }
    case 'G': {
      const targetIndex = hasExplicitCount
        ? Math.max(0, Math.min(count - 1, spans.length - 1))
        : spans.length - 1
      const targetSpan = spans[targetIndex]!
      return { offset: normalPosition(value, targetSpan.start), column: null }
    }
    default:
      return null
  }
}

/** 操作符 + 动作（charwise）的删除区间；不支持的组合返回 null。 */
function operatorMotionRange(
  value: string,
  caret: number,
  key: string,
  count: number,
): { readonly start: number; readonly end: number } | null {
  const spans = lineSpans(value)
  const span = lineAt(value, caret)
  switch (key) {
    case 'h': {
      let target = caret
      for (let step = 0; step < count; step += 1) {
        if (target <= span.start) break
        const previous = prevGrapheme(value, target)
        if (previous < span.start) break
        target = previous
      }
      return target < caret ? { start: target, end: caret } : null
    }
    case 'l': {
      let endpoint = caret
      for (let step = 0; step < count; step += 1) {
        if (endpoint >= span.end) break
        const next = Math.min(nextGrapheme(value, endpoint), span.end)
        if (next <= endpoint) break
        endpoint = next
      }
      return endpoint > caret ? { start: caret, end: endpoint } : null
    }
    case '0':
      return span.start < caret ? { start: span.start, end: caret } : null
    case '^': {
      const raw = firstNonBlankOffset(value, span)
      const target = raw < span.end ? raw : span.start
      if (target === caret) return null
      return { start: Math.min(target, caret), end: Math.max(target, caret) }
    }
    case '$': {
      const targetIndex = Math.max(0, Math.min(span.index + count - 1, spans.length - 1))
      const endpoint = spans[targetIndex]!.end
      return endpoint > caret ? { start: caret, end: endpoint } : null
    }
    case 'w':
    case 'W': {
      const target = wordForwardRaw(value, caret, count, key === 'W')
      return target > caret ? { start: caret, end: Math.min(target, value.length) } : null
    }
    case 'b':
    case 'B': {
      const target = wordBackwardRaw(value, caret, count, key === 'B')
      return target < caret ? { start: target, end: caret } : null
    }
    case 'e':
    case 'E': {
      const result = wordEndMotion(value, caret, count, key === 'E', false)
      if (!result.found) return null
      const endpoint = nextGrapheme(value, result.offset)
      return endpoint > caret ? { start: caret, end: endpoint } : null
    }
    default:
      return null
  }
}

/** cw / cW：词中改到本词尾（不吃尾随空格）；空白上等同 dw；count 延伸到后续词尾。 */
function changeWordRange(
  value: string,
  caret: number,
  bigWord: boolean,
  count: number,
): { start: number; end: number } | null {
  const tokens = tokenize(value)
  if (tokens.length === 0) return null
  let index = tokenIndexContaining(tokens, caret)
  if (index >= tokens.length) index = tokens.length - 1
  const token = tokens[index]
  if (token === undefined) return null
  const currentKind = tokenKind(token, bigWord)
  if (currentKind === 'space') {
    const target = wordForwardRaw(value, caret, count, bigWord)
    return target > caret ? { start: caret, end: target } : null
  }
  let endIndex = index
  while (
    endIndex < tokens.length - 1 &&
    tokenKind(tokens[endIndex + 1]!, bigWord) === currentKind
  ) {
    endIndex += 1
  }
  let end = tokens[endIndex]!.end
  for (let remaining = 1; remaining < count; remaining += 1) {
    let next = endIndex + 1
    while (next < tokens.length && tokenKind(tokens[next]!, bigWord) === 'space') next += 1
    if (next >= tokens.length) break
    const kind = tokenKind(tokens[next]!, bigWord)
    let runEnd = next
    while (runEnd < tokens.length - 1 && tokenKind(tokens[runEnd + 1]!, bigWord) === kind) {
      runEnd += 1
    }
    endIndex = runEnd
    end = tokens[endIndex]!.end
  }
  return end > caret ? { start: caret, end } : null
}

// ── 操作符应用 ──────────────────────────────────────────────────────────────

function applyCharwiseOperator(
  state: VimState,
  value: string,
  caret: number,
  range: { start: number; end: number } | null,
  operator: VimOperator,
): VimReduceResult {
  const registerName = state.pendingRegister ?? '"'
  const idle = idleNormal(state)
  if (range === null || range.end <= range.start) {
    if (operator === 'c') {
      const insertCaret =
        range === null ? clampCaret(value, caret) : Math.max(0, Math.min(range.start, value.length))
      return vimResult(
        { ...idle, mode: 'insert' },
        { value, caret: insertCaret },
        null,
        '-- INSERT --',
      )
    }
    return vimResult(idle, normalModel(value, caret), null)
  }
  const start = Math.max(0, Math.min(range.start, value.length))
  const end = Math.max(start, Math.min(range.end, value.length))
  const text = value.slice(start, end)
  if (operator === 'y') {
    if (text === '') return vimResult(idle, normalModel(value, caret), null)
    const registers = writeRegister(state.registers, registerName, text, false)
    return vimResult(
      { ...idle, registers },
      normalModel(value, caret),
      { type: 'yank', register: registerName, text, linewise: false },
      registerName === '_' ? '已复制（黑洞寄存器，不保存）' : `已存入寄存器 ${registerName}`,
    )
  }
  const nextValue = value.slice(0, start) + value.slice(end)
  const registers =
    text === ''
      ? state.registers
      : writeRegister(state.registers, registerName, text, false)
  if (operator === 'c') {
    const insertCaret = Math.max(0, Math.min(start, nextValue.length))
    return vimResult(
      { ...idle, registers, mode: 'insert' },
      { value: nextValue, caret: insertCaret },
      text === '' ? null : { type: 'edit', kind: 'delete' },
      '-- INSERT --',
    )
  }
  if (operator === '>' || operator === '<') {
    return vimResult(idle, normalModel(value, caret), null, `不支持字符式缩进：${operator}`)
  }
  return vimResult(
    { ...idle, registers },
    normalModel(nextValue, start),
    { type: 'edit', kind: 'delete' },
    text === '' ? undefined : registerName === '_' ? '已删除（黑洞寄存器）' : `已存入寄存器 ${registerName}`,
  )
}

function deleteLineRangeValue(value: string, from: number, to: number): string {
  const spans = lineSpans(value)
  const startSpan = spans[from]
  const endSpan = spans[to]
  if (startSpan === undefined || endSpan === undefined) return value
  if (to < spans.length - 1) {
    const nextStart = spans[to + 1]!.start
    return value.slice(0, startSpan.start) + value.slice(nextStart)
  }
  if (from > 0) {
    const previousEnd = spans[from - 1]!.end
    return value.slice(0, previousEnd)
  }
  return ''
}

function applyLinewiseOperator(
  state: VimState,
  value: string,
  caret: number,
  startLineIndex: number,
  endLineIndex: number,
  operator: VimOperator,
): VimReduceResult {
  const spans = lineSpans(value)
  const from = Math.max(0, Math.min(Math.min(startLineIndex, endLineIndex), spans.length - 1))
  const to = Math.max(0, Math.min(Math.max(startLineIndex, endLineIndex), spans.length - 1))
  const startSpan = spans[from]!
  const endSpan = spans[to]!
  const idle = idleNormal(state)
  if (operator === '>' || operator === '<') {
    const edited = applyIndentLines(value, from, to, operator)
    if (!edited.changed) return vimResult(idle, normalModel(value, caret), null)
    return vimResult(
      idle,
      normalModel(edited.value, edited.caret),
      { type: 'edit', kind: 'replace' },
    )
  }
  const blockText = value.slice(startSpan.start, endSpan.end)
  const registerName = state.pendingRegister ?? '"'
  const registers = writeRegister(state.registers, registerName, blockText, true)
  if (operator === 'y') {
    return vimResult(
      { ...idle, registers },
      normalModel(value, caret),
      { type: 'yank', register: registerName, text: blockText, linewise: true },
      registerName === '_' ? '已复制（黑洞寄存器，不保存）' : `已存入寄存器 ${registerName}`,
    )
  }
  if (operator === 'c') {
    const nextValue = value.slice(0, startSpan.start) + value.slice(endSpan.end)
    const insertCaret = Math.max(0, Math.min(startSpan.start, nextValue.length))
    return vimResult(
      { ...idle, registers, mode: 'insert' },
      { value: nextValue, caret: insertCaret },
      { type: 'edit', kind: 'delete' },
      '-- INSERT --',
    )
  }
  const nextValue = deleteLineRangeValue(value, from, to)
  const nextCaret = normalPosition(nextValue, lineStartOffsetAt(nextValue, from))
  return vimResult(
    { ...idle, registers },
    { value: nextValue, caret: nextCaret },
    { type: 'edit', kind: 'delete' },
    registerName === '_' ? '已删除（黑洞寄存器）' : `已存入寄存器 ${registerName}`,
  )
}

function repeatText(text: string, count: number): string {
  if (count <= 1 || text === '') return text
  const maxRepeats = Math.max(1, Math.floor(MAX_REPEAT_CHARS / text.length))
  return text.repeat(Math.min(count, maxRepeats))
}

function repeatLines(text: string, count: number): string {
  if (count <= 1) return text
  const maxRepeats = Math.max(1, Math.floor(MAX_REPEAT_CHARS / (text.length + 1)))
  const times = Math.min(count, maxRepeats)
  return Array.from({ length: times }, () => text).join('\n')
}

function applyPut(
  state: VimState,
  value: string,
  caretInput: number,
  after: boolean,
): VimReduceResult {
  const registerName = state.pendingRegister ?? '"'
  const register = readRegister(state.registers, registerName)
  const idle = idleNormal(state)
  const caret = normalPosition(value, caretInput)
  if (register === undefined || (register.text === '' && !register.linewise)) {
    return vimResult(idle, { value, caret }, null)
  }
  const count = parseCount(state.count, 1)
  if (register.linewise) {
    const block = repeatLines(register.text, count)
    const span = lineAt(value, caret)
    if (after) {
      const insertAt = span.end
      const nextValue = value.slice(0, insertAt) + '\n' + block + value.slice(insertAt)
      return vimResult(
        idle,
        normalModel(nextValue, insertAt + 1),
        { type: 'edit', kind: 'paste' },
      )
    }
    const insertAt = span.start
    const nextValue = value.slice(0, insertAt) + block + '\n' + value.slice(insertAt)
    return vimResult(idle, normalModel(nextValue, insertAt), { type: 'edit', kind: 'paste' })
  }
  const pasted = repeatText(register.text, count)
  const span = lineAt(value, caret)
  let insertAt: number
  if (after) {
    insertAt =
      span.start === span.end
        ? span.start
        : Math.min(nextGrapheme(value, caret), span.end)
  } else {
    insertAt = caret
  }
  const nextValue = value.slice(0, insertAt) + pasted + value.slice(insertAt)
  return vimResult(idle, normalModel(nextValue, insertAt), { type: 'edit', kind: 'paste' })
}

function applyPendingReplace(
  state: VimState,
  model: TextAreaState,
  replacement: string,
): VimReduceResult {
  const value = model.value
  const caret = normalPosition(value, model.caret)
  const count = parseCount(state.count, 1)
  const span = lineAt(value, caret)
  const graphemes: Array<{ start: number; end: number }> = []
  let cursor = caret
  while (cursor < span.end && graphemes.length < count) {
    const end = Math.min(nextGrapheme(value, cursor), span.end)
    if (end <= cursor) break
    graphemes.push({ start: cursor, end })
    cursor = end
  }
  const idle = idleNormal(state)
  if (graphemes.length === 0) return vimResult(idle, { value, caret }, null)
  const first = graphemes[0]!
  const last = graphemes[graphemes.length - 1]!
  const replacementText = repeatText(replacement, graphemes.length)
  const nextValue = value.slice(0, first.start) + replacementText + value.slice(last.end)
  return vimResult(
    idle,
    normalModel(nextValue, first.start),
    { type: 'edit', kind: 'replace' },
  )
}

// ── 可视模式选区 ────────────────────────────────────────────────────────────

function visualCharRange(
  value: string,
  anchorInput: number,
  activeInput: number,
): { start: number; end: number } {
  const anchor = normalPosition(value, anchorInput)
  const active = normalPosition(value, activeInput)
  const low = Math.min(anchor, active)
  const high = Math.max(anchor, active)
  const end = Math.min(Math.max(low, nextGrapheme(value, high)), value.length)
  return { start: low, end }
}

function visualLineBounds(
  value: string,
  anchorInput: number,
  activeInput: number,
): { from: number; to: number; start: number; end: number; text: string } {
  const anchorLine = lineAt(value, normalPosition(value, anchorInput))
  const activeLine = lineAt(value, normalPosition(value, activeInput))
  const from = Math.min(anchorLine.index, activeLine.index)
  const to = Math.max(anchorLine.index, activeLine.index)
  const spans = lineSpans(value)
  const startSpan = spans[from]!
  const endSpan = spans[to]!
  return {
    from,
    to,
    start: startSpan.start,
    end: endSpan.end,
    text: value.slice(startSpan.start, endSpan.end),
  }
}

function applyVisualOperator(
  state: VimState,
  mode: 'visual' | 'visual-line',
  value: string,
  caret: number,
  anchor: number,
  operator: 'd' | 'y' | 'c',
): VimReduceResult {
  const registerName = state.pendingRegister ?? '"'
  const idle = idleNormal(state)
  if (mode === 'visual-line') {
    const bounds = visualLineBounds(value, anchor, caret)
    const registers = writeRegister(state.registers, registerName, bounds.text, true)
    if (operator === 'y') {
      return vimResult(
        { ...idle, registers },
        normalModel(value, bounds.start),
        { type: 'yank', register: registerName, text: bounds.text, linewise: true },
        registerName === '_' ? '已复制（黑洞寄存器，不保存）' : `已存入寄存器 ${registerName}`,
      )
    }
    const spans = lineSpans(value)
    if (operator === 'c') {
      const startSpan = spans[bounds.from]!
      const endSpan = spans[bounds.to]!
      const nextValue = value.slice(0, startSpan.start) + value.slice(endSpan.end)
      const insertCaret = Math.max(0, Math.min(startSpan.start, nextValue.length))
      return vimResult(
        { ...idle, registers, mode: 'insert' },
        { value: nextValue, caret: insertCaret },
        { type: 'edit', kind: 'delete' },
        '-- INSERT --',
      )
    }
    const nextValue = deleteLineRangeValue(value, bounds.from, bounds.to)
    const nextCaret = normalPosition(nextValue, lineStartOffsetAt(nextValue, bounds.from))
    return vimResult(
      { ...idle, registers },
      { value: nextValue, caret: nextCaret },
      { type: 'edit', kind: 'delete' },
      registerName === '_' ? '已删除（黑洞寄存器）' : `已存入寄存器 ${registerName}`,
    )
  }
  const range = visualCharRange(value, anchor, caret)
  const text = value.slice(range.start, range.end)
  if (operator === 'y') {
    const registers =
      text === ''
        ? state.registers
        : writeRegister(state.registers, registerName, text, false)
    return vimResult(
      { ...idle, registers },
      normalModel(value, range.start),
      text === '' ? null : { type: 'yank', register: registerName, text, linewise: false },
      text === '' ? undefined : registerName === '_' ? '已复制（黑洞寄存器，不保存）' : `已存入寄存器 ${registerName}`,
    )
  }
  const nextValue = value.slice(0, range.start) + value.slice(range.end)
  const registers =
    text === ''
      ? state.registers
      : writeRegister(state.registers, registerName, text, false)
  if (operator === 'c') {
    const insertCaret = Math.max(0, Math.min(range.start, nextValue.length))
    return vimResult(
      { ...idle, registers, mode: 'insert' },
      { value: nextValue, caret: insertCaret },
      text === '' ? null : { type: 'edit', kind: 'delete' },
      '-- INSERT --',
    )
  }
  return vimResult(
    { ...idle, registers },
    normalModel(nextValue, range.start),
    { type: 'edit', kind: 'delete' },
    text === '' ? undefined : registerName === '_' ? '已删除（黑洞寄存器）' : `已存入寄存器 ${registerName}`,
  )
}

// ── 历史动作 / 插入 / 替换 ──────────────────────────────────────────────────

function applyHistoryAction(
  kind: 'undo' | 'redo',
  state: VimState,
  model: TextAreaState,
  opts: VimReduceOptions,
): VimReduceResult {
  const handler = kind === 'undo' ? opts.undo : opts.redo
  const nextModel = handler === undefined ? model : handler(model)
  const targetMode: VimMode =
    state.mode === 'visual' || state.mode === 'visual-line' ? 'normal' : state.mode
  const nextState: VimState = { ...idleNormal(state), mode: targetMode }
  return vimResult(
    nextState,
    nextModel,
    handler === undefined ? { type: kind } : null,
    kind === 'undo' ? '撤销' : '重做',
  )
}

function moveVerticalInsert(value: string, caret: number, delta: number): number {
  const spans = lineSpans(value)
  const span = lineAt(value, caret)
  const column = displayColumnOf(value, span, caret)
  const targetIndex = Math.max(0, Math.min(span.index + delta, spans.length - 1))
  const targetSpan = spans[targetIndex]!
  return offsetAtDisplayColumn(value, targetSpan, column, 'insert')
}

function reduceInsert(
  state: VimState,
  key: string,
  model: TextAreaState,
): VimReduceResult {
  const value = model.value
  const caret = clampCaret(value, model.caret)
  if (key === 'Escape') {
    const span = lineAt(value, caret)
    let target = caret
    if (caret > span.start) target = prevGrapheme(value, caret)
    if (target < span.start) target = span.start
    return vimResult(
      { ...idleNormal(state), mode: 'normal' },
      { value, caret: normalPosition(value, target) },
      null,
      '-- NORMAL --',
    )
  }
  const baseState: VimState = { ...idleNormal(state), mode: 'insert' }
  if (key === 'Enter') {
    const next = insertText({ value, caret }, '\n')
    return vimResult(baseState, next, { type: 'edit', kind: 'insert' })
  }
  if (key === 'Tab') {
    const next = insertText({ value, caret }, '\t')
    return vimResult(baseState, next, { type: 'edit', kind: 'insert' })
  }
  if (key === 'Backspace') {
    const next = deleteBackward({ value, caret })
    return vimResult(
      baseState,
      next,
      next.value === value && next.caret === caret ? null : { type: 'edit', kind: 'delete' },
    )
  }
  if (key === 'Delete') {
    const next = deleteForward({ value, caret })
    return vimResult(
      baseState,
      next,
      next.value === value && next.caret === caret ? null : { type: 'edit', kind: 'delete' },
    )
  }
  if (key === 'ArrowLeft') {
    return vimResult(baseState, { value, caret: prevGrapheme(value, caret) }, null)
  }
  if (key === 'ArrowRight') {
    return vimResult(baseState, { value, caret: nextGrapheme(value, caret) }, null)
  }
  if (key === 'ArrowUp' || key === 'ArrowDown') {
    const delta = key === 'ArrowUp' ? -1 : 1
    return vimResult(baseState, { value, caret: moveVerticalInsert(value, caret, delta) }, null)
  }
  if (key === 'Home') {
    return vimResult(baseState, { value, caret: lineAt(value, caret).start }, null)
  }
  if (key === 'End') {
    return vimResult(baseState, { value, caret: lineAt(value, caret).end }, null)
  }
  if (!isPrintableInput(key)) {
    return vimResult(baseState, { value, caret }, null)
  }
  const next = insertText({ value, caret }, key)
  return vimResult(baseState, next, { type: 'edit', kind: 'insert' })
}

function replaceSingleAtCaret(
  value: string,
  caret: number,
  char: string,
): { value: string; caret: number; changed: boolean } {
  const pos = clampCaret(value, caret)
  const span = lineAt(value, pos)
  if (pos < span.end) {
    const end = Math.min(nextGrapheme(value, pos), span.end)
    if (end > pos) {
      return {
        value: value.slice(0, pos) + char + value.slice(end),
        caret: pos + char.length,
        changed: true,
      }
    }
  }
  const insertAt = Math.max(0, Math.min(pos, value.length))
  return {
    value: value.slice(0, insertAt) + char + value.slice(insertAt),
    caret: insertAt + char.length,
    changed: true,
  }
}

function reduceReplace(
  state: VimState,
  key: string,
  model: TextAreaState,
): VimReduceResult {
  const value = model.value
  const caret = clampCaret(value, model.caret)
  if (key === 'Escape') {
    const span = lineAt(value, caret)
    let target = caret
    if (caret > span.start) target = prevGrapheme(value, caret)
    if (target < span.start) target = span.start
    return vimResult(
      { ...idleNormal(state), mode: 'normal' },
      { value, caret: normalPosition(value, target) },
      null,
      '-- NORMAL --',
    )
  }
  const baseState: VimState = { ...idleNormal(state), mode: 'replace' }
  if (key === 'Enter') {
    const next = insertText({ value, caret }, '\n')
    return vimResult(baseState, next, { type: 'edit', kind: 'insert' })
  }
  if (key === 'Tab') {
    const next = insertText({ value, caret }, '\t')
    return vimResult(baseState, next, { type: 'edit', kind: 'insert' })
  }
  if (key === 'Backspace') {
    const next = deleteBackward({ value, caret })
    return vimResult(
      baseState,
      next,
      next.value === value && next.caret === caret ? null : { type: 'edit', kind: 'delete' },
    )
  }
  if (key === 'Delete') {
    const next = deleteForward({ value, caret })
    return vimResult(
      baseState,
      next,
      next.value === value && next.caret === caret ? null : { type: 'edit', kind: 'delete' },
    )
  }
  if (key === 'ArrowLeft') {
    return vimResult(baseState, { value, caret: prevGrapheme(value, caret) }, null)
  }
  if (key === 'ArrowRight') {
    return vimResult(baseState, { value, caret: nextGrapheme(value, caret) }, null)
  }
  if (key === 'ArrowUp' || key === 'ArrowDown') {
    const delta = key === 'ArrowUp' ? -1 : 1
    return vimResult(baseState, { value, caret: moveVerticalInsert(value, caret, delta) }, null)
  }
  if (key === 'Home') {
    return vimResult(baseState, { value, caret: lineAt(value, caret).start }, null)
  }
  if (key === 'End') {
    return vimResult(baseState, { value, caret: lineAt(value, caret).end }, null)
  }
  if (!isPrintableInput(key)) {
    return vimResult(baseState, { value, caret }, null)
  }
  let nextValue = value
  let nextCaret = caret
  let changed = false
  let cursor = 0
  while (cursor < key.length) {
    const end = nextGrapheme(key, cursor)
    if (end <= cursor) break
    const char = key.slice(cursor, end)
    const outcome = replaceSingleAtCaret(nextValue, nextCaret, char)
    nextValue = outcome.value
    nextCaret = outcome.caret
    changed = outcome.changed || changed
    cursor = end
  }
  return vimResult(
    baseState,
    { value: nextValue, caret: nextCaret },
    changed ? { type: 'edit', kind: 'replace' } : null,
  )
}

// ── normal 操作符待动作 ─────────────────────────────────────────────────────

function unsupportedKeyHint(key: string): string | undefined {
  if (key === 'U') return '未实现：U 行撤销（已知不支持）'
  if (key === 'q') return '未实现：q 宏录制（已知不支持）'
  if (key === '@') return '未实现：@ 宏回放（已知不支持）'
  if (key === '.') return '未实现：. 重复（已知不支持）'
  if (key === ':') return '未实现：: 命令行（已知不支持）'
  if (key === 'm' || key === "'") return `未实现：${key} 标记（已知不支持）`
  if (isPrintableInput(key) && isSingleGrapheme(key)) return `未实现：${key}`
  return undefined
}

function reduceOperatorPending(
  state: VimState,
  key: string,
  model: TextAreaState,
): VimReduceResult {
  const value = model.value
  const caret = normalPosition(value, model.caret)
  const operator = state.operator
  const idle = idleNormal(state)
  if (operator === null) return reduceNormal(state, key, model, {})

  if (key === 'Escape') {
    return vimResult(idle, { value, caret }, null, '-- NORMAL --')
  }
  if (state.pendingTextObject !== null) {
    const inner = state.pendingTextObject === 'i'
    const range = textObjectRange(value, caret, inner, key)
    if (range === null) {
      return vimResult(
        idle,
        normalModel(value, caret),
        null,
        `未找到文本对象：${state.pendingTextObject}${key}`,
      )
    }
    return applyCharwiseOperator(state, value, caret, range, operator)
  }
  if (state.pendingFind !== null) {
    if (!isSingleGrapheme(key)) {
      return vimResult(idle, { value, caret }, null, `无效查找字符：${key}`)
    }
    const kind = state.pendingFind
    const count = totalOperatorCount(state)
    const found = findCharMotion(value, caret, kind, key, count)
    const nextState: VimState = { ...state, pendingFind: null, lastFind: { kind, char: key } }
    if (!found.found) {
      return vimResult(idleNormal(nextState), normalModel(value, caret), null, `未找到字符：${key}`)
    }
    return applyCharwiseOperator(nextState, value, caret, found.range, operator)
  }
  if (key === '"') {
    return vimResult(
      { ...state, awaitingRegister: true, pendingTextObject: null, pendingFind: null },
      model,
      null,
    )
  }
  if (key === 'g') {
    return vimResult({ ...state, pendingG: true, pendingTextObject: null, pendingFind: null }, model, null)
  }
  if (key === 'f' || key === 'F' || key === 't' || key === 'T') {
    return vimResult(
      {
        ...state,
        pendingFind: key,
        pendingG: false,
        pendingTextObject: null,
        awaitingRegister: false,
        pendingReplace: false,
      },
      model,
      null,
    )
  }
  if (key === ';' || key === ',') {
    const last = state.lastFind
    if (last === null) {
      return vimResult(
        { ...idle, lastFind: null },
        { value, caret },
        null,
        '没有可重复的字符查找',
      )
    }
    const kind = key === ';' ? last.kind : reverseFindKind(last.kind)
    const count = totalOperatorCount(state)
    const found = findCharMotion(value, caret, kind, last.char, count)
    if (!found.found) {
      return vimResult({ ...idle, lastFind: last }, normalModel(value, caret), null, `未找到字符：${last.char}`)
    }
    return applyCharwiseOperator({ ...state, pendingFind: null }, value, caret, found.range, operator)
  }
  const spans = lineSpans(value)
  const span = lineAt(value, caret)
  if (key === operator) {
    const count = totalOperatorCount(state)
    const endIndex = Math.max(0, Math.min(span.index + count - 1, spans.length - 1))
    return applyLinewiseOperator(state, value, caret, span.index, endIndex, operator)
  }
  if (key === 'd' || key === 'c' || key === 'y' || key === '>' || key === '<') {
    return vimResult(
      {
        ...state,
        operator: key,
        operatorCount: '',
        pendingG: false,
        pendingReplace: false,
        awaitingRegister: false,
        pendingTextObject: null,
        pendingFind: null,
        preferredColumn: null,
      },
      model,
      null,
    )
  }
  if (key === 'i' || key === 'a') {
    return vimResult({ ...state, pendingTextObject: key }, model, null)
  }
  const count = totalOperatorCount(state)
  if (key === 'j' || key === 'k') {
    const delta = key === 'j' ? count : -count
    const targetIndex = Math.max(0, Math.min(span.index + delta, spans.length - 1))
    return applyLinewiseOperator(state, value, caret, span.index, targetIndex, operator)
  }
  if (key === 'G') {
    const lineNumber = hasCount(state) ? count : spans.length
    const targetIndex = Math.max(0, Math.min(lineNumber - 1, spans.length - 1))
    return applyLinewiseOperator(state, value, caret, span.index, targetIndex, operator)
  }
  if (key === 'w' || key === 'W') {
    if (operator === 'c') {
      const range = changeWordRange(value, caret, key === 'W', count)
      return applyCharwiseOperator(state, value, caret, range, operator)
    }
    const range = operatorMotionRange(value, caret, key, count)
    return applyCharwiseOperator(state, value, caret, range, operator)
  }
  if (
    key === 'h' ||
    key === 'l' ||
    key === '0' ||
    key === '^' ||
    key === '$' ||
    key === 'b' ||
    key === 'B' ||
    key === 'e' ||
    key === 'E'
  ) {
    const range = operatorMotionRange(value, caret, key, count)
    return applyCharwiseOperator(state, value, caret, range, operator)
  }
  const hint = unsupportedKeyHint(key)
  return vimResult(idle, { value, caret }, null, hint ?? `未实现：${operator}${key}`)
}

// ── normal 模式 ─────────────────────────────────────────────────────────────

function reduceNormal(
  state: VimState,
  key: string,
  model: TextAreaState,
  opts: VimReduceOptions,
): VimReduceResult {
  const value = model.value
  const currentCaret = normalPosition(value, model.caret)

  if (key === 'Escape') {
    return vimResult(idleNormal(state), { value, caret: currentCaret }, null, '-- NORMAL --')
  }
  if (state.awaitingRegister) {
    if (key === 'Escape') {
      return vimResult(idleNormal(state), { value, caret: currentCaret }, null, '已取消寄存器')
    }
    if (isValidRegisterName(key)) {
      return vimResult(
        {
          ...state,
          awaitingRegister: false,
          pendingRegister: key === '"' ? null : key,
          pendingTextObject: null,
          pendingFind: null,
        },
        model,
        null,
        key === '_' ? '寄存器 _（黑洞）' : `寄存器 ${key}`,
      )
    }
    // E-06：非法寄存器名只取消等待并给提示，绝不把第二键当普通命令执行（"1y / "Ayy）。
    return vimResult(
      { ...state, awaitingRegister: false, pendingRegister: null },
      model,
      null,
      `无效寄存器名：${key}（可用 " / a-z / A-Z / _）`,
    )
  }
  if (state.pendingReplace) {
    if (isPrintableInput(key) && isSingleGrapheme(key)) {
      return applyPendingReplace(state, { value, caret: currentCaret }, key)
    }
    return vimResult(
      idleNormal(state),
      { value, caret: currentCaret },
      null,
      key === 'Escape' ? '已取消替换' : `无法替换为：${key}`,
    )
  }
  if (state.pendingFind !== null) {
    if (state.operator !== null) return reduceOperatorPending(state, key, model)
    if (key === 'Escape') {
      return vimResult(idleNormal(state), { value, caret: currentCaret }, null, '已取消查找')
    }
    if (!isSingleGrapheme(key)) {
      return vimResult(idleNormal(state), { value, caret: currentCaret }, null, `无效查找字符：${key}`)
    }
    const kind = state.pendingFind
    const count = parseCount(state.count, 1)
    const found = findCharMotion(value, currentCaret, kind, key, count)
    const nextState: VimState = {
      ...idleNormal(state),
      lastFind: { kind, char: key },
    }
    if (!found.found) {
      return vimResult(nextState, { value, caret: currentCaret }, null, `未找到字符：${key}`)
    }
    return vimResult(
      nextState,
      { value, caret: normalPosition(value, found.motion) },
      null,
    )
  }
  if (state.pendingG) {
    const spans = lineSpans(value)
    if (key === 'g') {
      if (state.operator !== null) {
        const count = totalOperatorCount(state)
        const lineNumber = hasCount(state) ? count : 1
        const targetIndex = Math.max(0, Math.min(lineNumber - 1, spans.length - 1))
        const currentIndex = lineAt(value, currentCaret).index
        return applyLinewiseOperator(
          state,
          value,
          currentCaret,
          currentIndex,
          targetIndex,
          state.operator,
        )
      }
      const count = parseCount(state.count, 1)
      const targetIndex =
        state.count !== '' ? Math.max(0, Math.min(count - 1, spans.length - 1)) : 0
      const targetSpan = spans[targetIndex]!
      return vimResult(
        { ...idleNormal(state), preferredColumn: null },
        { value, caret: normalPosition(value, targetSpan.start) },
        null,
      )
    }
    return vimResult(
      idleNormal(state),
      { value, caret: currentCaret },
      null,
      `未实现：g${key}`,
    )
  }
  if (/^[1-9]$/.test(key)) {
    if (state.operator !== null) {
      return vimResult({ ...state, operatorCount: appendCount(state.operatorCount, key) }, model, null)
    }
    return vimResult({ ...state, count: appendCount(state.count, key) }, model, null)
  }
  if (key === '0') {
    const digits = state.operator !== null ? state.operatorCount : state.count
    if (digits !== '') {
      if (state.operator !== null) {
        return vimResult({ ...state, operatorCount: appendCount(state.operatorCount, key) }, model, null)
      }
      return vimResult({ ...state, count: appendCount(state.count, key) }, model, null)
    }
  }
  if (state.operator !== null) {
    return reduceOperatorPending(state, key, model)
  }

  const count = parseCount(state.count, 1)
  const hasExplicitCount = state.count !== ''

  if (key === 'f' || key === 'F' || key === 't' || key === 'T') {
    return vimResult(
      {
        ...state,
        pendingFind: key,
        pendingG: false,
        pendingReplace: false,
        awaitingRegister: false,
        pendingTextObject: null,
      },
      model,
      null,
    )
  }
  if (key === ';' || key === ',') {
    const last = state.lastFind
    if (last === null) {
      return vimResult(
        { ...idleNormal(state), lastFind: null },
        { value, caret: currentCaret },
        null,
        '没有可重复的字符查找',
      )
    }
    const kind = key === ';' ? last.kind : reverseFindKind(last.kind)
    const found = findCharMotion(value, currentCaret, kind, last.char, count)
    if (!found.found) {
      return vimResult(
        { ...idleNormal(state), lastFind: last },
        { value, caret: currentCaret },
        null,
        `未找到字符：${last.char}`,
      )
    }
    return vimResult(
      { ...idleNormal(state), lastFind: last },
      { value, caret: normalPosition(value, found.motion) },
      null,
    )
  }
  if (key === 'J') {
    const edited = joinLinesAt(value, currentCaret, count, hasExplicitCount)
    if (!edited.changed) return vimResult(idleNormal(state), { value, caret: currentCaret }, null)
    return vimResult(
      idleNormal(state),
      normalModel(edited.value, edited.caret),
      { type: 'edit', kind: 'replace' },
    )
  }
  if (key === '~') {
    const edited = toggleCaseMotion(value, currentCaret, count)
    if (!edited.changed) return vimResult(idleNormal(state), { value, caret: currentCaret }, null)
    return vimResult(
      idleNormal(state),
      normalModel(edited.value, edited.caret),
      { type: 'edit', kind: 'replace' },
    )
  }
  if (key === 'u') {
    return applyHistoryAction('undo', state, model, opts)
  }
  if (key === 'v' || key === 'V') {
    const targetMode: 'visual' | 'visual-line' = key === 'v' ? 'visual' : 'visual-line'
    return vimResult(
      idleVisual(state, targetMode, currentCaret),
      { value, caret: currentCaret },
      null,
      targetMode === 'visual' ? '-- VISUAL --' : '-- VISUAL LINE --',
    )
  }
  if (key === '"') {
    return vimResult(
      {
        ...state,
        awaitingRegister: true,
        pendingG: false,
        pendingReplace: false,
        pendingTextObject: null,
      },
      model,
      null,
    )
  }
  if (key === 'g') {
    return vimResult(
      {
        ...state,
        pendingG: true,
        pendingReplace: false,
        awaitingRegister: false,
        pendingTextObject: null,
      },
      model,
      null,
    )
  }
  if (key === 'r') {
    return vimResult(
      {
        ...state,
        pendingReplace: true,
        pendingG: false,
        awaitingRegister: false,
        pendingTextObject: null,
      },
      model,
      null,
    )
  }
  if (key === 'd' || key === 'c' || key === 'y' || key === '>' || key === '<') {
    return vimResult(
      {
        ...state,
        operator: key,
        operatorCount: '',
        pendingG: false,
        pendingReplace: false,
        awaitingRegister: false,
        pendingTextObject: null,
        pendingFind: null,
        visualAnchor: null,
        preferredColumn: null,
      },
      model,
      null,
    )
  }
  if (key === 'R') {
    return vimResult(
      { ...idleNormal(state), mode: 'replace' },
      { value, caret: currentCaret },
      null,
      '-- REPLACE --',
    )
  }
  if (key === 'i' || key === 'I' || key === 'a' || key === 'A' || key === 'o' || key === 'O') {
    const span = lineAt(value, currentCaret)
    const idle: VimState = { ...idleNormal(state), mode: 'insert' }
    if (key === 'i') {
      return vimResult(idle, { value, caret: currentCaret }, null, '-- INSERT --')
    }
    if (key === 'I') {
      const target = firstNonBlankOffset(value, span)
      return vimResult(idle, { value, caret: clampCaret(value, target) }, null, '-- INSERT --')
    }
    if (key === 'a') {
      const target =
        span.start === span.end
          ? span.start
          : Math.min(nextGrapheme(value, currentCaret), span.end)
      return vimResult(idle, { value, caret: target }, null, '-- INSERT --')
    }
    if (key === 'A') {
      return vimResult(idle, { value, caret: span.end }, null, '-- INSERT --')
    }
    if (key === 'o') {
      const nextValue = value.slice(0, span.end) + '\n' + value.slice(span.end)
      return vimResult(
        idle,
        { value: nextValue, caret: span.end + 1 },
        { type: 'edit', kind: 'insert' },
        '-- INSERT --',
      )
    }
    const nextValue = value.slice(0, span.start) + '\n' + value.slice(span.start)
    return vimResult(
      idle,
      { value: nextValue, caret: span.start },
      { type: 'edit', kind: 'insert' },
      '-- INSERT --',
    )
  }
  if (key === 'x' || key === 'X') {
    const span = lineAt(value, currentCaret)
    if (key === 'x') {
      let endpoint = currentCaret
      for (let step = 0; step < count; step += 1) {
        if (endpoint >= span.end) break
        const next = Math.min(nextGrapheme(value, endpoint), span.end)
        if (next <= endpoint) break
        endpoint = next
      }
      const range = endpoint > currentCaret ? { start: currentCaret, end: endpoint } : null
      return applyCharwiseOperator(state, value, currentCaret, range, 'd')
    }
    let target = currentCaret
    for (let step = 0; step < count; step += 1) {
      if (target <= span.start) break
      const previous = prevGrapheme(value, target)
      if (previous < span.start) break
      target = previous
    }
    const range = target < currentCaret ? { start: target, end: currentCaret } : null
    return applyCharwiseOperator(state, value, currentCaret, range, 'd')
  }
  if (key === 'D') {
    const range = operatorMotionRange(value, currentCaret, '$', count)
    return applyCharwiseOperator(state, value, currentCaret, range, 'd')
  }
  if (key === 'C') {
    const span = lineAt(value, currentCaret)
    const range = { start: currentCaret, end: span.end }
    return applyCharwiseOperator(state, value, currentCaret, range, 'c')
  }
  if (key === 's') {
    const range = operatorMotionRange(value, currentCaret, 'l', count)
    return applyCharwiseOperator(state, value, currentCaret, range, 'c')
  }
  if (key === 'S') {
    const spans = lineSpans(value)
    const span = lineAt(value, currentCaret)
    const endIndex = Math.max(0, Math.min(span.index + count - 1, spans.length - 1))
    return applyLinewiseOperator(state, value, currentCaret, span.index, endIndex, 'c')
  }
  if (key === 'Y') {
    const spans = lineSpans(value)
    const span = lineAt(value, currentCaret)
    const endIndex = Math.max(0, Math.min(span.index + count - 1, spans.length - 1))
    return applyLinewiseOperator(state, value, currentCaret, span.index, endIndex, 'y')
  }
  if (key === 'p' || key === 'P') {
    return applyPut(state, value, currentCaret, key === 'p')
  }
  if (
    key === 'h' ||
    key === 'j' ||
    key === 'k' ||
    key === 'l' ||
    key === '0' ||
    key === '^' ||
    key === '$' ||
    key === 'w' ||
    key === 'W' ||
    key === 'b' ||
    key === 'B' ||
    key === 'e' ||
    key === 'E' ||
    key === 'G'
  ) {
    const move = moveByMotion(
      value,
      currentCaret,
      key,
      count,
      hasExplicitCount,
      state.preferredColumn,
    )
    if (move !== null) {
      return vimResult(
        { ...idleNormal(state), preferredColumn: move.column },
        { value, caret: normalPosition(value, move.offset) },
        null,
      )
    }
  }
  const hint = unsupportedKeyHint(key)
  return vimResult(idleNormal(state), { value, caret: currentCaret }, null, hint)
}

// ── visual 模式 ─────────────────────────────────────────────────────────────

function reduceVisual(
  state: VimState,
  key: string,
  model: TextAreaState,
  opts: VimReduceOptions,
): VimReduceResult {
  const value = model.value
  const caret = normalPosition(value, model.caret)
  const mode: 'visual' | 'visual-line' = state.mode === 'visual-line' ? 'visual-line' : 'visual'
  const anchor =
    state.visualAnchor === null ? caret : normalPosition(value, state.visualAnchor)
  const modeHint = mode === 'visual' ? '-- VISUAL --' : '-- VISUAL LINE --'

  if (key === 'Escape') {
    return vimResult(idleNormal(state), { value, caret }, null, '-- NORMAL --')
  }
  if (state.awaitingRegister) {
    if (key === 'Escape') {
      return vimResult(idleNormal(state), { value, caret }, null, '已取消寄存器')
    }
    if (isValidRegisterName(key)) {
      return vimResult(
        {
          ...state,
          awaitingRegister: false,
          pendingRegister: key === '"' ? null : key,
          pendingTextObject: null,
          pendingFind: null,
        },
        model,
        null,
        key === '_' ? '寄存器 _（黑洞）' : `寄存器 ${key}`,
      )
    }
    return vimResult(
      { ...state, awaitingRegister: false, pendingRegister: null },
      model,
      null,
      `无效寄存器名：${key}（可用 " / a-z / A-Z / _）`,
    )
  }
  if (state.pendingFind !== null) {
    if (!isSingleGrapheme(key)) {
      return vimResult(
        {
          ...state,
          pendingFind: null,
          count: '',
          visualAnchor: anchor,
        },
        { value, caret },
        null,
        `无效查找字符：${key}`,
      )
    }
    const kind = state.pendingFind
    const count = parseCount(state.count, 1)
    const found = findCharMotion(value, caret, kind, key, count)
    const nextState: VimState = {
      ...state,
      pendingFind: null,
      count: '',
      lastFind: { kind, char: key },
      visualAnchor: anchor,
      pendingG: false,
      awaitingRegister: false,
      pendingReplace: false,
      pendingTextObject: null,
    }
    if (!found.found) return vimResult(nextState, { value, caret }, null, `未找到字符：${key}`)
    return vimResult(
      nextState,
      { value, caret: normalPosition(value, found.motion) },
      null,
      modeHint,
    )
  }
  if (state.pendingG) {
    const spans = lineSpans(value)
    if (key === 'g') {
      const count = parseCount(state.count, 1)
      const targetIndex =
        state.count !== '' ? Math.max(0, Math.min(count - 1, spans.length - 1)) : 0
      const targetSpan = spans[targetIndex]!
      return vimResult(
        {
          ...state,
          count: '',
          pendingG: false,
          preferredColumn: null,
          visualAnchor: anchor,
        },
        { value, caret: normalPosition(value, targetSpan.start) },
        null,
        modeHint,
      )
    }
    return vimResult({ ...idleVisual(state, mode, anchor) }, { value, caret }, null, modeHint)
  }
  if (state.operator !== null) {
    return vimResult(idleVisual(state, mode, anchor), { value, caret }, null, modeHint)
  }
  if (/^[1-9]$/.test(key)) {
    return vimResult({ ...state, count: appendCount(state.count, key) }, model, null)
  }
  if (key === '0' && state.count !== '') {
    return vimResult({ ...state, count: appendCount(state.count, key) }, model, null)
  }
  if (key === '"') {
    return vimResult({ ...state, awaitingRegister: true }, model, null)
  }
  if (key === 'g') {
    return vimResult({ ...state, pendingG: true }, model, null)
  }
  if (key === 'v' || key === 'V') {
    const targetMode: 'visual' | 'visual-line' = key === 'v' ? 'visual' : 'visual-line'
    if (mode === targetMode) {
      return vimResult(idleNormal(state), { value, caret }, null, '-- NORMAL --')
    }
    return vimResult(
      {
        ...state,
        mode: targetMode,
        visualAnchor: anchor,
        count: '',
        operator: null,
        operatorCount: '',
        pendingG: false,
        pendingReplace: false,
        awaitingRegister: false,
        pendingTextObject: null,
        preferredColumn: null,
      },
      { value, caret },
      null,
      targetMode === 'visual' ? '-- VISUAL --' : '-- VISUAL LINE --',
    )
  }
  if (key === 'o') {
    return vimResult(
      { ...state, visualAnchor: caret },
      { value, caret: normalPosition(value, anchor) },
      null,
      modeHint,
    )
  }
  if (key === 'f' || key === 'F' || key === 't' || key === 'T') {
    return vimResult(
      { ...state, pendingFind: key, pendingG: false, visualAnchor: anchor },
      model,
      null,
    )
  }
  if (key === ';' || key === ',') {
    const last = state.lastFind
    if (last === null) {
      return vimResult(
        { ...idleVisual(state, mode, anchor), lastFind: null },
        { value, caret },
        null,
        '没有可重复的字符查找',
      )
    }
    const count = parseCount(state.count, 1)
    const kind = key === ';' ? last.kind : reverseFindKind(last.kind)
    const found = findCharMotion(value, caret, kind, last.char, count)
    if (!found.found) {
      return vimResult(
        { ...state, count: '', visualAnchor: anchor, lastFind: last },
        { value, caret },
        null,
        `未找到字符：${last.char}`,
      )
    }
    return vimResult(
      { ...state, count: '', visualAnchor: anchor, lastFind: last },
      { value, caret: normalPosition(value, found.motion) },
      null,
      modeHint,
    )
  }
  if (key === 'u' || key === 'U' || key === '~') {
    const transform = key === 'u' ? 'lower' : key === 'U' ? 'upper' : 'toggle'
    const linewise = mode === 'visual-line'
    const bounds = linewise
      ? visualLineBounds(value, anchor, caret)
      : visualCharRange(value, anchor, caret)
    const start = bounds.start
    const end = bounds.end
    const text = value.slice(start, end)
    const nextText =
      transform === 'lower'
        ? text.toLowerCase()
        : transform === 'upper'
          ? text.toUpperCase()
          : toggleCaseText(text)
    if (nextText === text) {
      return vimResult(idleNormal(state), normalModel(value, start), null, '-- NORMAL --')
    }
    const nextValue = value.slice(0, start) + nextText + value.slice(end)
    return vimResult(
      idleNormal(state),
      normalModel(nextValue, start),
      { type: 'edit', kind: 'replace' },
      '-- NORMAL --',
    )
  }
  if (key === '>' || key === '<') {
    let fromLine: number
    let toLine: number
    if (mode === 'visual-line') {
      const bounds = visualLineBounds(value, anchor, caret)
      fromLine = bounds.from
      toLine = bounds.to
    } else {
      const range = visualCharRange(value, anchor, caret)
      fromLine = lineAt(value, range.start).index
      toLine = lineAt(value, Math.max(range.start, range.end - 1)).index
    }
    const edited = applyIndentLines(value, fromLine, toLine, key)
    if (!edited.changed) {
      return vimResult(idleNormal(state), normalModel(value, anchor), null, '-- NORMAL --')
    }
    return vimResult(
      idleNormal(state),
      normalModel(edited.value, edited.caret),
      { type: 'edit', kind: 'replace' },
      '-- NORMAL --',
    )
  }
  if (key === 'd' || key === 'x' || key === 'y' || key === 'c') {
    const operator = key === 'y' ? 'y' : key === 'c' ? 'c' : 'd'
    return applyVisualOperator(state, mode, value, caret, anchor, operator)
  }
  const count = parseCount(state.count, 1)
  const hasExplicitCount = state.count !== ''
  if (
    key === 'h' ||
    key === 'j' ||
    key === 'k' ||
    key === 'l' ||
    key === '0' ||
    key === '^' ||
    key === '$' ||
    key === 'w' ||
    key === 'W' ||
    key === 'b' ||
    key === 'B' ||
    key === 'e' ||
    key === 'E' ||
    key === 'G'
  ) {
    const move = moveByMotion(
      value,
      caret,
      key,
      count,
      hasExplicitCount,
      state.preferredColumn,
    )
    if (move !== null) {
      return vimResult(
        {
          ...state,
          count: '',
          preferredColumn: move.column,
          visualAnchor: anchor,
          pendingG: false,
          awaitingRegister: false,
          pendingReplace: false,
          pendingTextObject: null,
        },
        { value, caret: normalPosition(value, move.offset) },
        null,
        modeHint,
      )
    }
  }
  const unsupported = unsupportedKeyHint(key)
  return vimResult(
    idleVisual(state, mode, anchor),
    { value, caret },
    null,
    unsupported ?? modeHint,
  )
}

// ── 入口 ────────────────────────────────────────────────────────────────────

/**
 * 处理一个按键，返回新的状态 / 文本模型 / 副作用动作（纯函数）。
 *
 * `key` 既可是单个字符，也接受命名键：`Esc` / `Escape` / `\x1b`、`Enter` / `\r`、
 * `Backspace`、`Delete`、`Tab`、方向键、`Ctrl+R` / `\x12`。insert / replace 模式下多字符
 * 的可打印 key 当粘贴文本处理（replace 逐字素覆盖）。
 */
export function vimReduce(
  state: VimState,
  key: string,
  model: TextAreaState,
  opts: VimReduceOptions = {},
): VimReduceResult {
  const value = typeof model.value === 'string' ? model.value : String(model.value ?? '')
  const safeModel: TextAreaState = { value, caret: clampCaret(value, model.caret) }
  const normalizedKey = normalizeKey(key)

  if (normalizedKey === 'Ctrl+R') {
    return applyHistoryAction('redo', state, safeModel, opts)
  }
  switch (state.mode) {
    case 'insert':
      return reduceInsert(state, normalizedKey, safeModel)
    case 'replace':
      return reduceReplace(state, normalizedKey, safeModel)
    case 'visual':
    case 'visual-line':
      return reduceVisual(state, normalizedKey, safeModel, opts)
    case 'normal':
    default:
      return reduceNormal(state, normalizedKey, safeModel, opts)
  }
}
