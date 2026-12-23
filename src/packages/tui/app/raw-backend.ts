/**
 * 非 Ink 的 inline / raw 终端后端（`DSC_TUI_RAW=1` / `DSC_TUI_INLINE=1`）。
 *
 * 与备用屏 Ink 界面相反：这里**不进备用屏、不开鼠标上报、不主动开关括弧粘贴**，把终端的
 * 原生 scrollback、搜索、鼠标选区/复制全部留给终端自己；但会识别 stdin 里
 * `ESC[200~ ... ESC[201~` 包起来的粘贴（整段插入草稿，不逐行提交）。运行时快照里的
 * 定稿条目经 `scrollback-writer` 追加写到 stdout（只增不重绘）；底部只有一块可重画的
 * 输入/状态区（`\r\x1b[2K` 清理），流式期间只重写那一块，不整屏重画。
 *
 * 输入行用 `textarea-model`（UTF-16 下标 + 字素边界编辑）：支持左右 / Home / End /
 * Ctrl+U·K·W / Ctrl+Z 撤销与重做（Ctrl+Shift+Z）、↑↓ 历史（history-store 或注入）、
 * Enter 提交、Shift+Enter 或 Ctrl+J 换行、Ctrl+C 打断或双击退出、Esc 打断（空闲时清空
 * 当前输入）、草稿落 `draft-store`。`/` 开头的输入交给注入的 `dispatchCommand`（包括
 * `/copy`）。审批 / 提问 / 计划直接以文本提示在底部展示，按 y/a/p/n、序号或 y/n 作答。
 *
 * 全部依赖（runtime / stdin / stdout / 命令派发 / 历史 / 草稿 / 时钟）都从参数注入，
 * 测试用假 runtime + PassThrough 驱动，不启真实进程、不依赖 Ink。导出
 * `shouldUseRawBackend(env, isTTY)` 供宿主判断是否走这条后端。
 *
 * @module dsc-tui/app/raw-backend
 */
import { StringDecoder } from 'node:string_decoder'
import type {
  ApprovalRequestView,
  AskQuestionItem,
  AskUserView,
  DscRuntime,
  RuntimeSnapshot,
  TranscriptEntry,
} from '@pneuma/runtime/contract.js'
import type { CommandContext } from '@pneuma/runtime/services/types.js'
import { sanitizeTerminalText } from './capabilities.js'
import { clearDraft, readDraft, saveDraft } from './draft-store.js'
import { loadHistory, recordHistory } from './history-store.js'
import { clipToWidth } from './line-model.js'
import { createScrollbackWriter, type ScrollbackWriter } from './scrollback-writer.js'
import {
  breakEditGroup,
  createTextAreaHistory,
  createTextAreaState,
  deleteBackward,
  deleteForward,
  insertText,
  killToEnd,
  killToStart,
  killWordBack,
  moveDocEnd,
  moveDocStart,
  moveLeft,
  moveRight,
  moveWordLeft,
  moveWordRight,
  redo,
  recordEdit,
  undo,
  visualLines,
  yank,
  type EditKind,
  type TextAreaHistory,
  type TextAreaState,
} from './textarea-model.js'
import { PALETTE, STATUS_COLOR } from './theme.js'

/** 双击 Ctrl+C 退出窗口（与 App 同口径）。 */
const EXIT_WINDOW_MS = 2000
/** 提问跳过的一题答案（与 AskCard / 桌面端 / ask 服务同口径）。 */
const SKIPPED_ANSWER = '（用户跳过了这一题）'
/** 提示符前缀（显示宽度 2 列）。 */
const PROMPT_PREFIX = '❯ '
/** 提示符续行缩进（与 PROMPT_PREFIX 等宽）。 */
const PROMPT_CONTINUE = '  '
/** 未定稿的 live 条目 id 一律为负；写入只认正 id（定稿）。 */
const PROMPT_PREFIX_WIDTH = 2
/** 括弧粘贴起止序列：TERMINAL 开启 2004 后用它们包住整段粘贴文本。 */
const PASTE_START = '\x1b[200~'
const PASTE_END = '\x1b[201~'
/** 单次粘贴收集上限（与 pendingBuffer 保护值同量级），超出部分丢弃。 */
const MAX_PASTE_LENGTH = 16_384
/** 裸 ESC 等待后续字节的默认时长（ms），用于跨 chunk 拼接 CSI 序列。 */
const ESCAPE_DELAY_MS = 30
/** 草稿落盘默认防抖（ms）：每键同步写盘改为合并写最后一次。 */
const DRAFT_SAVE_DELAY_MS = 150

/** 注入的 stdin 形状（Node TTY / PassThrough 都满足）。 */
export interface RawInputLike {
  isTTY?: boolean
  on(event: 'data', listener: (chunk: string | Buffer) => void): unknown
  on(event: 'end' | 'close', listener: () => void): unknown
  removeListener?(event: 'data', listener: (chunk: string | Buffer) => void): unknown
  removeListener?(event: 'end' | 'close', listener: () => void): unknown
  off?(event: 'data', listener: (chunk: string | Buffer) => void): unknown
  off?(event: 'end' | 'close', listener: () => void): unknown
  setRawMode?(mode: boolean): unknown
  resume?(): unknown
  pause?(): unknown
}

/** 注入的 stdout 形状。 */
export interface RawOutputLike {
  write(data: string): unknown
  columns?: number
  rows?: number
  isTTY?: boolean
  on?(event: 'resize', listener: () => void): unknown
  removeListener?(event: 'resize', listener: () => void): unknown
  off?(event: 'resize', listener: () => void): unknown
}

/** 后端只用到的 runtime 面（结构上就是 `DscRuntime` 的子集）。 */
export type RawRuntime = Pick<
  DscRuntime,
  | 'subscribe'
  | 'getSnapshot'
  | 'submit'
  | 'interrupt'
  | 'answerApproval'
  | 'answerQuestion'
  | 'answerPlan'
  | 'exit'
>

/** 历史持久化注入点（默认用 history-store）。 */
export interface RawHistoryStore {
  load(): string[]
  record(existing: string[], entry: string): string[]
}

/** 草稿持久化注入点（默认用 draft-store）。 */
export interface RawDraftStore {
  read(key: string | undefined): string
  save(key: string | undefined, text: string): void
  clear?(key: string | undefined): void
}

/** 解析后的按键事件（形状对齐 ink 的 useInput 第二参，另加 newline/ignored）。 */
export interface RawKeyEvent {
  input: string
  return?: boolean
  shift?: boolean
  ctrl?: boolean
  meta?: boolean
  escape?: boolean
  upArrow?: boolean
  downArrow?: boolean
  leftArrow?: boolean
  rightArrow?: boolean
  home?: boolean
  end?: boolean
  backspace?: boolean
  delete?: boolean
  tab?: boolean
  pageUp?: boolean
  pageDown?: boolean
  /** Ctrl+J / 显式换行键。 */
  newline?: boolean
  /** 不认识的转义序列：消费掉、不插入任何字符。 */
  ignored?: boolean
}

/** `startRawBackend` 的入参。 */
export interface RawBackendOptions {
  runtime: RawRuntime
  stdin: RawInputLike
  stdout: RawOutputLike
  /** 宿主注入的命令派发口（`/` 开头的输入全部交给它，含 `/copy`）。 */
  dispatchCommand?: (input: string, runtime: DscRuntime, ui: CommandContext) => boolean
  /** 环境变量（只读；默认 process.env）。 */
  env?: Record<string, string | undefined>
  /** 固定列宽覆盖（默认 stdout.columns → env.COLUMNS → 80）。 */
  width?: number
  /** 是否输出 ANSI 颜色（默认按 NO_COLOR / FORCE_COLOR / stdout.isTTY / TERM 推断）。 */
  color?: boolean
  /** 语法高亮主题名（透传给 scrollback-writer）。 */
  theme?: string
  /** 思考块是否展开（默认 true）。 */
  expandThinking?: boolean
  /** 历史记录实现（测试注入）。 */
  historyStore?: RawHistoryStore
  /** 草稿存储实现（测试注入）。 */
  draftStore?: RawDraftStore
  /** 当前时钟（测试双击 Ctrl+C 用）。 */
  now?: () => number
  /** 双击 Ctrl+C 退出窗口（ms，默认 2000）。 */
  exitWindowMs?: number
  /** 裸 ESC 等待后续字节的时长（ms，默认 30；0 表示立即结算）。 */
  escapeDelayMs?: number
  /** 单次 bracketed paste 收集上限（字符，默认 16384）。 */
  maxPasteLength?: number
  /** 草稿落盘防抖（ms，默认 150；0 = 每次改动同步写，测试用）。 */
  draftSaveDelayMs?: number
}

/** 返回给宿主的句柄。 */
export interface RawBackendHandle {
  dispose(): void
  /** 以给定文本走一次提交（命令派发 / runtime.submit），返回是否提交。 */
  submit(text: string): boolean
  /**
   * 处理一个按键：传 `RawKeyEvent` 对象，或传原始输入字符串（会按终端转义序列解析），
   * 或传 `(input, extra)` 组合（如 `handleKey('c', { ctrl: true })`）。
   */
  handleKey(key: RawKeyEvent | string, extra?: Partial<RawKeyEvent>): boolean
  /** 当前输入行文本（测试/诊断用）。 */
  getValue(): string
  /** 是否已释放。 */
  isDisposed(): boolean
}

interface BottomRow {
  text: string
  color?: string
  bold?: boolean
  dim?: boolean
}

interface ParsedKey {
  key: RawKeyEvent
  consumed: number
}

/** 一批题里的单题（`AskUserView` 的单题投影结构上也就满足它）。 */
type QuestionListEntry = AskQuestionItem

const CONTROL_KEYS: Readonly<Record<number, RawKeyEvent>> = {
  0x01: { input: 'a', ctrl: true },
  0x03: { input: 'c', ctrl: true },
  0x05: { input: 'e', ctrl: true },
  0x0b: { input: 'k', ctrl: true },
  0x12: { input: 'r', ctrl: true },
  0x15: { input: 'u', ctrl: true },
  0x17: { input: 'w', ctrl: true },
  0x19: { input: 'y', ctrl: true },
  0x1a: { input: 'z', ctrl: true },
}

function envValue(env: Record<string, string | undefined>, key: string): string {
  const value = env[key]
  return typeof value === 'string' ? value : ''
}

function isTruthyEnv(value: string): boolean {
  const normalized = value.trim().toLowerCase()
  return (
    normalized === '1' ||
    normalized === 'true' ||
    normalized === 'yes' ||
    normalized === 'on' ||
    normalized === 'y'
  )
}

/**
 * 判断是否走非 Ink 的 inline/raw 后端：`DSC_TUI_RAW=1` 或 `DSC_TUI_INLINE=1`，且 stdout
 * 是 TTY（非 TTY 没法开原始输入循环，仍走原来的路）。
 */
export function shouldUseRawBackend(
  env: Record<string, string | undefined>,
  isTTY: boolean,
): boolean {
  if (isTTY !== true) return false
  return isTruthyEnv(envValue(env, 'DSC_TUI_RAW')) || isTruthyEnv(envValue(env, 'DSC_TUI_INLINE'))
}

function resolveColor(
  options: RawBackendOptions,
  env: Record<string, string | undefined>,
  stdout: RawOutputLike,
): boolean {
  if (options.color !== undefined) return options.color
  if (envValue(env, 'NO_COLOR') !== '') return false
  const force = envValue(env, 'FORCE_COLOR')
  if (force !== '' && force !== '0' && force.toLowerCase() !== 'false') return true
  if (envValue(env, 'TERM').toLowerCase() === 'dumb') return false
  return stdout.isTTY === true
}

/** 用户输入 / 草稿 / 历史召回时的净化：保留换行与制表，剥掉其余控制符与 BiDi 控制符。 */
function sanitizeInput(text: string): string {
  if (typeof text !== 'string' || text === '') return ''
  return text
    .replace(/\r\n?/g, '\n')
    .replace(
      /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g,
      '',
    )
}

/** 单行展示净化（压平换行、展开 tab、剥控制符）。 */
function oneLine(text: string | undefined | null): string {
  if (typeof text !== 'string' || text === '') return ''
  return sanitizeTerminalText(text.replace(/\r?\n/g, ' ').replace(/\t/g, '  '))
}

function fitRow(text: string, width: number): string {
  return clipToWidth(oneLine(text), Math.max(1, width), { ellipsis: true })
}

function hexToSgr(color: string | undefined): string | null {
  if (typeof color !== 'string') return null
  const match = /^#([0-9a-f]{6})$/i.exec(color.trim())
  if (match === null) return null
  const numeric = Number.parseInt(match[1]!, 16)
  const r = (numeric >> 16) & 0xff
  const g = (numeric >> 8) & 0xff
  const b = numeric & 0xff
  return `38;2;${r};${g};${b}`
}

function sessionsKey(snapshot: RuntimeSnapshot): string {
  const id = (snapshot as { status?: { sessionId?: unknown } }).status?.sessionId
  return typeof id === 'string' && id !== '' ? id : 'unsaved'
}

function safeLoadHistory(store: RawHistoryStore): string[] {
  try {
    const loaded = store.load()
    if (!Array.isArray(loaded)) return []
    return loaded.filter((item): item is string => typeof item === 'string')
  } catch {
    return []
  }
}

function sameRows(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false
  }
  return true
}

function chunkFromLines(lines: readonly string[]): string {
  if (lines.length === 0) return ''
  return `${lines.join('\n')}\n`
}

// ── 终端按键序列解析 ────────────────────────────────────────────────────────

function arrowEvent(final: string, mask: number): RawKeyEvent {
  const shift = (mask & 1) !== 0
  const meta = (mask & 2) !== 0
  const ctrl = (mask & 4) !== 0
  const key: RawKeyEvent = { input: '', shift, meta, ctrl }
  if (final === 'A') key.upArrow = true
  else if (final === 'B') key.downArrow = true
  else if (final === 'C') key.rightArrow = true
  else if (final === 'D') key.leftArrow = true
  return key
}

function csiUEvent(code: number, modifierParam: number): RawKeyEvent {
  const rawModifier = Number.isFinite(modifierParam) && modifierParam > 0 ? modifierParam : 1
  const mask = Math.max(0, rawModifier - 1)
  const shift = (mask & 1) !== 0
  const meta = (mask & 2) !== 0
  const ctrl = (mask & 4) !== 0
  if (code === 13) return { input: '\r', return: true, shift, meta, ctrl }
  if (code === 9) return { input: '\t', tab: true, shift, meta, ctrl }
  if (code === 27) return { input: '', escape: true, shift, meta, ctrl }
  if (code === 127 || code === 8) return { input: '', backspace: true, shift, meta, ctrl }
  if (code === 32) return { input: ' ', shift, meta, ctrl }
  if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return { input: '', ignored: true }
  const char = String.fromCodePoint(code)
  if (ctrl && char.toLowerCase() === 'z') return { input: 'z', ctrl: true, shift, meta: false }
  return { input: char, shift, meta, ctrl }
}

function parseCsi(buffer: string): ParsedKey | null {
  let finalIndex = -1
  for (let index = 2; index < buffer.length; index += 1) {
    const code = buffer.charCodeAt(index)
    if (code >= 0x40 && code <= 0x7e) {
      finalIndex = index
      break
    }
  }
  if (finalIndex === -1) return null
  const final = buffer[finalIndex]!
  const params = buffer.slice(2, finalIndex)
  const consumed = finalIndex + 1
  const ignored = (): ParsedKey => ({ key: { input: '', ignored: true }, consumed })

  if (final === 'A' || final === 'B' || final === 'C' || final === 'D') {
    const parts = params.split(';')
    const modifier = parts.length >= 2 ? Number.parseInt(parts[1] ?? '1', 10) : 1
    const safeModifier = Number.isFinite(modifier) && modifier > 0 ? modifier : 1
    return { key: arrowEvent(final, safeModifier - 1), consumed }
  }
  if (final === 'H') return { key: { input: '', home: true }, consumed }
  if (final === 'F') return { key: { input: '', end: true }, consumed }
  if (final === 'Z') return { key: { input: '\t', tab: true, shift: true }, consumed }
  if (final === 'u') {
    const parts = params.split(';')
    const code = Number.parseInt(parts[0] ?? '', 10)
    const modifier = parts.length >= 2 ? Number.parseInt(parts[1] ?? '1', 10) : 1
    if (!Number.isFinite(code)) return ignored()
    return { key: csiUEvent(code, modifier), consumed }
  }
  if (final === '~') {
    const parts = params.split(';')
    if (parts[0] === '27' && parts.length >= 3) {
      const modifier = Number.parseInt(parts[1] ?? '1', 10)
      const code = Number.parseInt(parts[2] ?? '', 10)
      if (!Number.isFinite(code)) return ignored()
      return { key: csiUEvent(code, modifier), consumed }
    }
    if (parts.length >= 2 && parts[0] === '13' && parts[1] === '2') {
      return { key: { input: '\r', return: true, shift: true }, consumed }
    }
    const code = Number.parseInt(parts[0] ?? '', 10)
    if (code === 1 || code === 7) return { key: { input: '', home: true }, consumed }
    if (code === 4 || code === 8) return { key: { input: '', end: true }, consumed }
    if (code === 3) return { key: { input: '', delete: true }, consumed }
    if (code === 5) return { key: { input: '', pageUp: true }, consumed }
    if (code === 6) return { key: { input: '', pageDown: true }, consumed }
    return ignored()
  }
  return ignored()
}

function parseEscape(buffer: string): ParsedKey | null {
  if (buffer.length === 1) return { key: { input: '', escape: true }, consumed: 1 }
  const second = buffer[1]!
  if (second === '[') return parseCsi(buffer)
  if (second === 'O') {
    if (buffer.length < 3) return null
    const final = buffer[2]!
    if (final === 'A' || final === 'B' || final === 'C' || final === 'D') {
      return { key: arrowEvent(final, 0), consumed: 3 }
    }
    if (final === 'H') return { key: { input: '', home: true }, consumed: 3 }
    if (final === 'F') return { key: { input: '', end: true }, consumed: 3 }
    return { key: { input: '', ignored: true }, consumed: 3 }
  }
  if (second === ']') {
    const bel = buffer.indexOf('\x07', 2)
    const st = buffer.indexOf('\x1b\\', 2)
    let end = -1
    let terminatorLength = 0
    if (bel !== -1 && (st === -1 || bel < st)) {
      end = bel
      terminatorLength = 1
    } else if (st !== -1) {
      end = st
      terminatorLength = 2
    }
    if (end === -1) {
      if (buffer.length > 4096) return { key: { input: '', ignored: true }, consumed: buffer.length }
      return null
    }
    return { key: { input: '', ignored: true }, consumed: end + terminatorLength }
  }
  if (second === 'P' || second === '^' || second === '_') {
    const st = buffer.indexOf('\x1b\\', 2)
    if (st === -1) {
      if (buffer.length > 4096) return { key: { input: '', ignored: true }, consumed: buffer.length }
      return null
    }
    return { key: { input: '', ignored: true }, consumed: st + 2 }
  }
  if (second === '\x1b') return { key: { input: '', escape: true }, consumed: 1 }
  const cp = buffer.codePointAt(1)!
  const char = String.fromCodePoint(cp)
  return { key: { input: char, meta: true }, consumed: 1 + char.length }
}

/** 从缓冲区头解析一个按键事件；不完整序列返回 null（等下一块数据）。 */
function parseNextKey(buffer: string): ParsedKey | null {
  if (buffer.length === 0) return null
  const first = buffer[0]!
  if (first === '\x1b') return parseEscape(buffer)
  if (first === '\r') {
    const consumed = buffer[1] === '\n' ? 2 : 1
    return { key: { input: '\r', return: true }, consumed }
  }
  if (first === '\n') return { key: { input: 'j', ctrl: true, newline: true }, consumed: 1 }
  if (first === '\x7f' || first === '\x08') {
    return { key: { input: '', backspace: true }, consumed: 1 }
  }
  if (first === '\t') return { key: { input: '\t', tab: true }, consumed: 1 }
  const code = first.charCodeAt(0)
  if (code < 0x20) {
    const mapped = CONTROL_KEYS[code]
    if (mapped !== undefined) return { key: { ...mapped }, consumed: 1 }
    return { key: { input: '', ctrl: true, ignored: true }, consumed: 1 }
  }
  let text = ''
  let index = 0
  while (index < buffer.length) {
    const cp = buffer.codePointAt(index)!
    if (
      cp === 0x1b ||
      cp === 0x0a ||
      cp === 0x0d ||
      cp === 0x09 ||
      cp === 0x7f ||
      cp < 0x20
    ) {
      break
    }
    if (cp >= 0x80 && cp <= 0x9f) {
      index += 1
      continue
    }
    const char = String.fromCodePoint(cp)
    text += char
    index += char.length
  }
  if (index === 0) {
    const cp = buffer.codePointAt(0)!
    const char = String.fromCodePoint(cp)
    return { key: { input: '', ctrl: true, ignored: true }, consumed: char.length }
  }
  if (text === '') return { key: { input: '', ctrl: true, ignored: true }, consumed: index }
  return { key: { input: text }, consumed: index }
}

// ── 后端实现 ────────────────────────────────────────────────────────────────

/** inline / raw 终端后端：构造即启动（等价 `startRawBackend`）。 */
export class RawBackend implements RawBackendHandle {
  private readonly runtime: RawRuntime
  private readonly stdin: RawInputLike
  private readonly stdout: RawOutputLike
  private readonly dispatchCommand: RawBackendOptions['dispatchCommand']
  private readonly env: Record<string, string | undefined>
  private readonly fixedWidth: number | undefined
  private readonly color: boolean
  private readonly historyStore: RawHistoryStore
  private readonly drafts: RawDraftStore
  private readonly now: () => number
  private readonly exitWindowMs: number
  private readonly escapeDelayMs: number
  private readonly maxPasteLength: number
  private readonly draftSaveDelayMs: number
  private readonly writer: ScrollbackWriter
  private readonly decoder = new StringDecoder('utf8')

  private value: TextAreaState = createTextAreaState('')
  private editHistory: TextAreaHistory = createTextAreaHistory()
  private killBuffer = ''
  private history: string[] = []
  private historyIndex = -1
  private historyDraft = ''
  private draftKey: string | undefined

  private pendingBuffer = ''
  private pendingOutput: string[] = []
  private drawnRows: string[] = []
  private rendering = false
  private renderQueued = false
  private disposed = false

  private pasting = false
  private pasteContent = ''
  private pasteTail = ''
  private escapeTimer: ReturnType<typeof setTimeout> | null = null
  /** 草稿写盘防抖：每键同步写盘在大草稿/慢盘上卡输入，合并到一个短定时器里写最后一次。 */
  private draftTimer: ReturnType<typeof setTimeout> | null = null
  private draftDirty = false

  private rawModeEnabled = false
  private resumed = false
  private resizeAttached = false
  private inputEndAttached = false
  private unsubscribeRuntime: (() => void) | null = null

  private lastCtrlC = Number.NEGATIVE_INFINITY
  private askIndex = 0
  private lastQuestionId: string | null = null

  private readonly onData = (chunk: string | Buffer): void => {
    if (this.disposed) return
    const text = typeof chunk === 'string' ? chunk : this.decoder.write(chunk)
    this.feedInput(text)
  }

  /** stdin 结束（EOF / 关闭）：安全收尾，恢复 raw mode 并摘掉所有监听。 */
  private readonly onInputEnd = (): void => {
    if (this.disposed) return
    this.dispose()
  }

  private readonly onResize = (): void => {
    this.render()
  }

  private readonly onSnapshot = (): void => {
    this.render()
  }

  constructor(options: RawBackendOptions) {
    this.runtime = options.runtime
    this.stdin = options.stdin
    this.stdout = options.stdout
    this.dispatchCommand = options.dispatchCommand
    this.env = options.env ?? process.env
    this.fixedWidth = options.width
    this.color = resolveColor(options, this.env, this.stdout)
    this.historyStore = options.historyStore ?? { load: loadHistory, record: recordHistory }
    this.drafts = options.draftStore ?? { read: readDraft, save: saveDraft, clear: clearDraft }
    this.now = options.now ?? (() => Date.now())
    this.exitWindowMs = options.exitWindowMs ?? EXIT_WINDOW_MS
    this.escapeDelayMs =
      typeof options.escapeDelayMs === 'number' && Number.isFinite(options.escapeDelayMs)
        ? Math.max(0, Math.floor(options.escapeDelayMs))
        : ESCAPE_DELAY_MS
    this.maxPasteLength =
      typeof options.maxPasteLength === 'number' && Number.isFinite(options.maxPasteLength)
        ? Math.max(1, Math.floor(options.maxPasteLength))
        : MAX_PASTE_LENGTH
    this.draftSaveDelayMs =
      typeof options.draftSaveDelayMs === 'number' && Number.isFinite(options.draftSaveDelayMs)
        ? Math.max(0, Math.floor(options.draftSaveDelayMs))
        : DRAFT_SAVE_DELAY_MS
    this.history = safeLoadHistory(this.historyStore)

    let initial: RuntimeSnapshot
    try {
      initial = this.runtime.getSnapshot()
    } catch {
      initial = {
        entries: [],
        status: {
          sessionId: null,
          model: 'unknown',
          effort: 'default',
          turnState: 'idle',
          usage: null,
          contextWindow: 0,
          contextUsed: 0,
          contextSegments: { system: 0, prompt: 0, assistant: 0, thinking: 0, tools: 0 },
          progress: { turns: 0, steps: 0 },
        },
        surfaces: {} as RuntimeSnapshot['surfaces'],
        sessions: [],
        sessionsLoading: false,
        sessionStates: {},
        subagents: [],
        queued: [],
        notices: [],
      }
    }
    this.draftKey = sessionsKey(initial)
    this.loadDraftFor(this.draftKey)
    this.writer = createScrollbackWriter({
      write: (chunk: string) => {
        this.pendingOutput.push(chunk)
      },
      width: this.scrollbackWidth(),
      color: this.color,
      ...(options.theme === undefined ? {} : { theme: options.theme }),
      ...(options.expandThinking === undefined ? {} : { expandThinking: options.expandThinking }),
    })
    this.attach()
  }

  // ── 生命周期 ──────────────────────────────────────────────────────────────

  private attach(): void {
    if (typeof this.stdin.setRawMode === 'function') {
      try {
        this.stdin.setRawMode(true)
        this.rawModeEnabled = true
      } catch {
        this.rawModeEnabled = false
      }
    }
    this.stdin.on('data', this.onData)
    try {
      this.stdin.on('end', this.onInputEnd)
      this.stdin.on('close', this.onInputEnd)
      this.inputEndAttached = true
    } catch {
      this.inputEndAttached = false
    }
    if (typeof this.stdout.on === 'function') {
      try {
        this.stdout.on('resize', this.onResize)
        this.resizeAttached = true
      } catch {
        this.resizeAttached = false
      }
    }
    try {
      this.unsubscribeRuntime = this.runtime.subscribe(this.onSnapshot)
    } catch {
      this.unsubscribeRuntime = null
    }
    if (typeof this.stdin.resume === 'function') {
      try {
        this.stdin.resume()
        this.resumed = true
      } catch {
        this.resumed = false
      }
    }
    this.render()
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.clearEscapeTimer()
    this.flushDraftSave()
    this.eraseBottom()
    const stdin = this.stdin
    if (typeof stdin.removeListener === 'function') {
      stdin.removeListener('data', this.onData)
      if (this.inputEndAttached) {
        stdin.removeListener('end', this.onInputEnd)
        stdin.removeListener('close', this.onInputEnd)
      }
    } else if (typeof stdin.off === 'function') {
      stdin.off('data', this.onData)
      if (this.inputEndAttached) {
        stdin.off('end', this.onInputEnd)
        stdin.off('close', this.onInputEnd)
      }
    }
    this.inputEndAttached = false
    if (this.resizeAttached) {
      if (typeof this.stdout.removeListener === 'function') {
        this.stdout.removeListener('resize', this.onResize)
      } else if (typeof this.stdout.off === 'function') {
        this.stdout.off('resize', this.onResize)
      }
      this.resizeAttached = false
    }
    if (this.unsubscribeRuntime !== null) {
      try {
        this.unsubscribeRuntime()
      } catch {
        // 退订失败不影响释放
      }
      this.unsubscribeRuntime = null
    }
    if (this.resumed) {
      try {
        this.stdin.pause?.()
      } catch {
        // ignore
      }
      this.resumed = false
    }
    if (this.rawModeEnabled) {
      try {
        this.stdin.setRawMode?.(false)
      } catch {
        // ignore
      }
      this.rawModeEnabled = false
    }
    this.pendingBuffer = ''
    this.pasting = false
    this.pasteContent = ''
    this.pasteTail = ''
    this.pendingOutput = []
    this.writer.dispose()
  }

  isDisposed(): boolean {
    return this.disposed
  }

  getValue(): string {
    return this.value.value
  }

  // ── 对外按键 / 提交 ────────────────────────────────────────────────────────

  handleKey(key: RawKeyEvent | string, extra?: Partial<RawKeyEvent>): boolean {
    if (this.disposed) return false
    if (typeof key === 'string') {
      if (extra !== undefined) {
        const event: RawKeyEvent = { ...extra, input: key }
        const handled = this.dispatchKey(event)
        this.render()
        return handled
      }
      return this.feedInput(key)
    }
    const merged = extra === undefined ? key : { ...key, ...extra }
    const event: RawKeyEvent = {
      ...merged,
      input: typeof merged.input === 'string' ? merged.input : '',
    }
    const handled = this.dispatchKey(event)
    this.render()
    return handled
  }

  private feedInput(data: string): boolean {
    if (this.disposed || data === '') return false
    this.clearEscapeTimer()
    this.pendingBuffer += data
    let handled = false
    for (;;) {
      if (this.pendingBuffer.length === 0) break
      if (this.pasting) {
        const result = this.consumePasteInput(this.pendingBuffer)
        this.pendingBuffer = result.remainder
        if (result.inserted) handled = true
        continue
      }
      if (this.pendingBuffer.startsWith(PASTE_START)) {
        this.pendingBuffer = this.pendingBuffer.slice(PASTE_START.length)
        this.pasting = true
        this.pasteContent = ''
        this.pasteTail = ''
        continue
      }
      // 单独的 ESC 可能只是 `ESC [ A` 等序列被拆包后的第一块：等一小会儿再结算。
      if (this.pendingBuffer === '\x1b') {
        this.scheduleEscapeFlush()
        break
      }
      const parsed = parseNextKey(this.pendingBuffer)
      if (parsed === null) {
        if (this.pendingBuffer.length > 16_384) this.pendingBuffer = ''
        break
      }
      this.pendingBuffer = this.pendingBuffer.slice(parsed.consumed)
      if (parsed.key.ignored === true) continue
      if (this.dispatchKey(parsed.key)) handled = true
    }
    this.render()
    return handled
  }

  private scheduleEscapeFlush(): void {
    if (this.escapeTimer !== null) return
    this.escapeTimer = setTimeout(() => {
      this.escapeTimer = null
      if (this.disposed) return
      if (this.pendingBuffer !== '\x1b') return
      this.pendingBuffer = ''
      this.dispatchKey({ input: '', escape: true })
      this.render()
    }, this.escapeDelayMs)
  }

  private clearEscapeTimer(): void {
    if (this.escapeTimer === null) return
    clearTimeout(this.escapeTimer)
    this.escapeTimer = null
  }

  /**
   * 消费粘贴态下的一段输入：跨 chunk 拼接 `ESC[201~`（末尾保留最多 8 字符的候选前缀），
   * 收到终止符后把整段内容（经 sanitize，保留换行）一次性插入草稿。
   */
  private consumePasteInput(chunk: string): { remainder: string; inserted: boolean } {
    const scan = this.pasteTail + chunk
    this.pasteTail = ''
    const endIndex = scan.indexOf(PASTE_END)
    if (endIndex === -1) {
      const keep = Math.min(PASTE_END.length - 1, scan.length)
      this.appendPasteContent(scan.slice(0, scan.length - keep))
      this.pasteTail = keep > 0 ? scan.slice(scan.length - keep) : ''
      return { remainder: '', inserted: false }
    }
    this.appendPasteContent(scan.slice(0, endIndex))
    const remainder = scan.slice(endIndex + PASTE_END.length)
    return { remainder, inserted: this.finishPaste() }
  }

  private appendPasteContent(text: string): void {
    if (text === '') return
    const remaining = this.maxPasteLength - this.pasteContent.length
    if (remaining <= 0) return
    this.pasteContent += remaining >= text.length ? text : text.slice(0, remaining)
  }

  private finishPaste(): boolean {
    const raw = this.pasteContent
    this.pasteContent = ''
    this.pasteTail = ''
    this.pasting = false
    // 粘贴里的 Ctrl+C 等控制符按现有 sanitize 规则剥掉；换行保留，不触发提交。
    const printable = sanitizeInput(raw)
    if (printable === '') return false
    this.insertKeyText(printable, 'paste')
    return true
  }

  /**
   * 以给定文本提交（等价于输入行回车）：空白串不提交；`/` 开头交 `dispatchCommand`；
   * 其余交 `runtime.submit`。提交成功会清空当前输入与草稿并记入历史。
   */
  submit(text: string): boolean {
    if (this.disposed) return false
    const trimmed = typeof text === 'string' ? text.trim() : ''
    if (trimmed === '') return false
    this.resetInputState(true)
    this.recordHistory(trimmed)
    if (trimmed.startsWith('/')) {
      if (this.dispatchCommand !== undefined) {
        this.dispatchCommand(
          trimmed,
          this.runtime as unknown as DscRuntime,
          this.makeCommandContext(),
        )
      } else {
        this.writer.writeNotice(`未接入命令插件：${trimmed}`)
      }
    } else {
      try {
        this.runtime.submit(trimmed)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        this.writer.writeNotice(`提交失败：${message}`)
      }
    }
    this.render()
    return true
  }

  private recordHistory(entry: string): void {
    let next: string[] = this.history
    try {
      const recorded = this.historyStore.record(this.history, entry)
      if (Array.isArray(recorded)) next = recorded.filter((item): item is string => typeof item === 'string')
    } catch {
      // 历史写不进去不影响提交
    }
    this.history = next
    this.historyIndex = -1
    this.historyDraft = ''
  }

  private makeCommandContext(): CommandContext {
    const notice = (text: string): void => {
      this.writer.writeNotice(text)
      this.render()
    }
    const unavailable = (name: string): void => {
      notice(`${name}：raw 模式不支持浮层，请用带参数的命令`)
    }
    return {
      openPicker: () => unavailable('会话选择'),
      openModels: () => unavailable('模型选择'),
      openPresets: () => unavailable('模式选择'),
      openSkills: () => unavailable('技能选择'),
      openAgents: () => unavailable('子代理总览'),
      openSettings: () => unavailable('设置页'),
      notice,
    }
  }

  // ── 按键派发 ──────────────────────────────────────────────────────────────

  private getSnapshotSafe(): RuntimeSnapshot | null {
    try {
      return this.runtime.getSnapshot()
    } catch {
      return null
    }
  }

  private dispatchKey(key: RawKeyEvent): boolean {
    if (key.ignored === true) return false
    const snapshot = this.getSnapshotSafe()
    if (snapshot === null) return false
    const input = typeof key.input === 'string' ? key.input : ''
    const lower = input.toLowerCase()

    // Ctrl+C 永远优先（与 App 同序：打断 / 双击退出，模态卡也不吞）。
    if (key.ctrl === true && key.meta !== true && lower === 'c') {
      this.handleCtrlC(snapshot)
      return true
    }

    const surfaces = (snapshot.surfaces ?? {}) as Partial<RuntimeSnapshot['surfaces']>
    const approval = surfaces.pendingApproval ?? null
    if (approval !== null) return this.handleApprovalKey(key, approval)
    const question = surfaces.pendingQuestion ?? null
    if (question !== null) return this.handleQuestionKey(key, question)
    const plan = surfaces.pendingPlan ?? null
    if (plan !== null) return this.handlePlanKey(key)
    return this.handleNormalKey(key, snapshot)
  }

  private handleCtrlC(snapshot: RuntimeSnapshot): void {
    const now = this.now()
    if (now - this.lastCtrlC < this.exitWindowMs) {
      this.lastCtrlC = Number.NEGATIVE_INFINITY
      this.runtime.exit()
      return
    }
    this.lastCtrlC = now
    const turnState = snapshot.status?.turnState ?? 'idle'
    if (turnState !== 'idle') {
      this.runtime.interrupt()
    } else {
      this.writer.writeNotice('再按一次 Ctrl+C 退出')
    }
  }

  private handleApprovalKey(key: RawKeyEvent, approval: ApprovalRequestView): boolean {
    if (key.escape === true) {
      this.runtime.answerApproval('reject')
      return true
    }
    if (key.ctrl === true || key.meta === true) return true
    const char = (key.input ?? '').trim().toLowerCase()
    if (char.length !== 1) return true
    if (approval.hardline === true) {
      if (char === 'n' || char === '4') this.runtime.answerApproval('reject')
      return true
    }
    const scopes = Array.isArray(approval.scopes)
      ? approval.scopes
      : (['once', 'session', 'always'] as const)
    if (char === 'y' || char === '1') this.runtime.answerApproval('allow-once')
    else if (char === 'a' || char === '2') {
      if (scopes.includes('session')) this.runtime.answerApproval('allow-session')
    } else if (char === 'p' || char === '3') {
      if (scopes.includes('always')) this.runtime.answerApproval('allow-always')
    } else if (char === 'n' || char === '4') this.runtime.answerApproval('reject')
    return true
  }

  private handlePlanKey(key: RawKeyEvent): boolean {
    if (key.escape === true) {
      this.runtime.answerPlan('rejected')
      return true
    }
    if (key.ctrl === true || key.meta === true) return true
    const char = (key.input ?? '').trim().toLowerCase()
    if (char === 'y') this.runtime.answerPlan('approved')
    else if (char === 'n') this.runtime.answerPlan('rejected')
    return true
  }

  private handleQuestionKey(key: RawKeyEvent, question: AskUserView): boolean {
    if (key.escape === true) {
      this.submitQuestionAnswer(question, SKIPPED_ANSWER, true)
      return true
    }
    if (key.return === true && key.shift !== true) {
      this.submitQuestionAnswer(question, this.value.value, false)
      return true
    }
    if ((key.return === true && key.shift === true) || key.newline === true) {
      this.insertKeyText('\n', 'type')
      return true
    }
    const input = key.input ?? ''
    if (this.value.value === '' && key.ctrl !== true && key.meta !== true && /^[1-9]$/.test(input)) {
      const active = this.activeQuestion(question)
      const index = Number.parseInt(input, 10) - 1
      if (index >= 0 && index < (active?.options.length ?? 0)) {
        this.submitQuestionAnswer(question, input, false)
        return true
      }
    }
    this.handleEditKey(key, { allowHistory: false })
    return true
  }

  private questionList(question: AskUserView): QuestionListEntry[] {
    if (Array.isArray(question.questions) && question.questions.length > 0) {
      return question.questions
    }
    return [question as QuestionListEntry]
  }

  private activeQuestion(question: AskUserView): QuestionListEntry | undefined {
    const list = this.questionList(question)
    const index = Math.min(Math.max(this.askIndex, 0), list.length - 1)
    return list[index] ?? list[0]
  }

  private submitQuestionAnswer(question: AskUserView, raw: string, skipped: boolean): boolean {
    const list = this.questionList(question)
    const activeIndex = Math.min(Math.max(this.askIndex, 0), list.length - 1)
    const active = list[activeIndex] ?? list[0]
    if (active === undefined) return false
    const options = Array.isArray(active.options) ? active.options : []
    const trimmed = raw.trim()
    let answer = trimmed
    if (skipped) {
      answer = SKIPPED_ANSWER
    } else if (trimmed === '') {
      if (options.length > 0) answer = options[0]?.label ?? ''
      else return false
    } else if (/^\d+(?:\s*[,、]\s*\d+)*$/.test(trimmed)) {
      const indices = trimmed.split(/[,、]/).map((part) => Number.parseInt(part.trim(), 10))
      const labels = indices
        .map((index) => options[index - 1]?.label)
        .filter((label): label is string => label !== undefined)
      if (labels.length === indices.length && labels.length > 0) {
        answer = labels.join('、')
      } else if (options.length > 0 && active.allowFreeText !== true) {
        return false
      }
    }
    if (answer === '') return false
    this.runtime.answerQuestion(answer)
    if (list.length > 1) this.askIndex = Math.min(activeIndex + 1, list.length - 1)
    if (this.value.value !== '') this.resetInputState(true)
    return true
  }

  private handleNormalKey(key: RawKeyEvent, snapshot: RuntimeSnapshot): boolean {
    const turnState = snapshot.status?.turnState ?? 'idle'
    const input = key.input ?? ''
    const lower = input.toLowerCase()
    if (key.escape === true) {
      if (turnState !== 'idle') {
        this.runtime.interrupt()
        return true
      }
      if (this.value.value !== '') this.resetInputState(true)
      return true
    }
    if (key.return === true && key.shift !== true) {
      this.submit(this.value.value)
      return true
    }
    if (
      (key.return === true && key.shift === true) ||
      key.newline === true ||
      (key.ctrl === true && lower === 'j')
    ) {
      this.insertKeyText('\n', 'type')
      return true
    }
    return this.handleEditKey(key, { allowHistory: true })
  }

  private handleEditKey(key: RawKeyEvent, options: { allowHistory: boolean }): boolean {
    const input = key.input ?? ''
    const lower = input.toLowerCase()

    if (key.backspace === true || key.delete === true) {
      const state = this.value
      const forward = key.delete === true && key.backspace !== true
      const next = forward ? deleteForward(state) : deleteBackward(state)
      this.updateState(next, 'delete', false, { group: forward ? 'deleteForward' : 'deleteBackward' })
      return true
    }
    if (key.leftArrow === true) {
      this.moveCaret(key.ctrl === true || key.meta === true ? moveWordLeft(this.value) : moveLeft(this.value))
      return true
    }
    if (key.rightArrow === true) {
      this.moveCaret(key.ctrl === true || key.meta === true ? moveWordRight(this.value) : moveRight(this.value))
      return true
    }
    if (key.home === true || (key.ctrl === true && lower === 'a')) {
      this.moveCaret(moveDocStart(this.value))
      return true
    }
    if (key.end === true || (key.ctrl === true && lower === 'e')) {
      this.moveCaret(moveDocEnd(this.value))
      return true
    }
    if (key.ctrl === true && lower === 'z') {
      const result = key.shift === true ? redo(this.value, this.editHistory) : undo(this.value, this.editHistory)
      this.editHistory = result.history
      this.value = result.state
      this.scheduleDraftSave()
      return true
    }
    if (key.ctrl === true && lower === 'y') {
      if (this.killBuffer !== '') {
        this.updateState(yank(this.value, this.killBuffer), 'paste')
      }
      return true
    }
    if (key.ctrl === true && lower === 'u') {
      const result = killToStart(this.value)
      this.killBuffer = result.killed
      this.updateState(result.state, 'delete', false, { group: 'killBackward' })
      return true
    }
    if (key.ctrl === true && lower === 'k') {
      const result = killToEnd(this.value)
      this.killBuffer = result.killed
      this.updateState(result.state, 'delete', false, { group: 'killForward' })
      return true
    }
    if (key.ctrl === true && lower === 'w') {
      const result = killWordBack(this.value)
      this.killBuffer = result.killed
      this.updateState(result.state, 'delete', false, { group: 'killBackward' })
      return true
    }
    if (key.upArrow === true || key.downArrow === true) {
      if (options.allowHistory) {
        this.browseHistory(key.upArrow === true ? 'older' : 'newer')
      }
      return true
    }
    if (key.pageUp === true || key.pageDown === true || key.tab === true) return true
    if (key.ctrl === true || key.meta === true || key.escape === true) return true

    const printable = sanitizeInput(input)
    if (printable === '') return false
    const kind: EditKind = printable.length > 1 || printable.includes('\n') ? 'paste' : 'type'
    this.insertKeyText(printable, kind)
    return true
  }

  private insertKeyText(text: string, kind: EditKind): void {
    const next = insertText(this.value, text)
    this.updateState(next, kind)
  }

  private browseHistory(direction: 'older' | 'newer'): void {
    if (direction === 'older') {
      if (this.history.length === 0) return
      let nextIndex: number
      if (this.historyIndex < 0) {
        this.historyDraft = this.value.value
        nextIndex = 0
      } else {
        nextIndex = Math.min(this.historyIndex + 1, this.history.length - 1)
      }
      this.historyIndex = nextIndex
      const recalled = this.history[nextIndex] ?? ''
      this.updateState(createTextAreaState(sanitizeInput(recalled)), 'other', true)
      return
    }
    if (this.historyIndex < 0) return
    const nextIndex = this.historyIndex - 1
    if (nextIndex < 0) {
      this.historyIndex = -1
      this.updateState(createTextAreaState(this.historyDraft), 'other', true)
      return
    }
    this.historyIndex = nextIndex
    const recalled = this.history[nextIndex] ?? ''
    this.updateState(createTextAreaState(sanitizeInput(recalled)), 'other', true)
  }

  private moveCaret(next: TextAreaState): void {
    if (next.caret === this.value.caret && next.value === this.value.value) return
    this.value = { value: this.value.value, caret: next.caret }
    // 光标移动打断撤销合并组（E-07）。
    this.editHistory = breakEditGroup(this.editHistory)
  }

  private updateState(
    next: TextAreaState,
    kind: EditKind,
    keepHistoryCursor = false,
    options?: { group?: string | null; breakGroup?: boolean },
  ): void {
    const before = this.value
    if (next.value === before.value && next.caret === before.caret) return
    this.editHistory = recordEdit(this.editHistory, before, next, kind, options)
    this.value = next
    if (!keepHistoryCursor) this.historyIndex = -1
    this.scheduleDraftSave()
  }

  private resetInputState(clearDraftFlag: boolean): void {
    this.value = createTextAreaState('')
    this.editHistory = createTextAreaHistory()
    this.killBuffer = ''
    this.historyIndex = -1
    this.historyDraft = ''
    if (clearDraftFlag) this.clearCurrentDraft()
  }

  // ── 草稿 / 历史 ────────────────────────────────────────────────────────────

  private loadDraftFor(key: string): void {
    let draft = ''
    try {
      draft = this.drafts.read(key)
    } catch {
      draft = ''
    }
    this.value = createTextAreaState(sanitizeInput(typeof draft === 'string' ? draft : ''))
    this.editHistory = createTextAreaHistory()
    this.historyIndex = -1
    this.historyDraft = ''
    this.draftDirty = false
  }

  /** 实际写盘（只在 flush / 同步路径调用）。 */
  private saveDraft(): void {
    if (this.draftKey === undefined) return
    try {
      this.drafts.save(this.draftKey, this.value.value)
    } catch {
      // 草稿不是关键路径
    }
  }

  /** 排一次防抖落盘；delay <= 0 时同步写（测试注入点）。 */
  private scheduleDraftSave(): void {
    if (this.draftKey === undefined) return
    this.draftDirty = true
    if (this.draftSaveDelayMs <= 0) {
      this.flushDraftSave()
      return
    }
    if (this.draftTimer !== null) return
    this.draftTimer = setTimeout(() => {
      this.draftTimer = null
      this.flushDraftSave()
    }, this.draftSaveDelayMs)
    ;(this.draftTimer as { unref?: () => void }).unref?.()
  }

  /** 立刻结算挂起的草稿写盘（切会话 / 退出 / 提交清草稿前调用）。 */
  private flushDraftSave(): void {
    if (this.draftTimer !== null) {
      clearTimeout(this.draftTimer)
      this.draftTimer = null
    }
    if (!this.draftDirty) return
    this.draftDirty = false
    this.saveDraft()
  }

  private clearCurrentDraft(): void {
    if (this.draftTimer !== null) {
      clearTimeout(this.draftTimer)
      this.draftTimer = null
    }
    this.draftDirty = false
    if (this.draftKey === undefined) return
    try {
      if (typeof this.drafts.clear === 'function') this.drafts.clear(this.draftKey)
      else this.drafts.save(this.draftKey, '')
    } catch {
      // 草稿不是关键路径
    }
  }

  private syncDraftKey(snapshot: RuntimeSnapshot): void {
    const next = sessionsKey(snapshot)
    if (this.draftKey === undefined) {
      this.draftKey = next
      this.loadDraftFor(next)
      return
    }
    if (next === this.draftKey) return
    this.flushDraftSave()
    this.draftKey = next
    this.loadDraftFor(next)
  }

  // ── 渲染调度（只重写底部输入/状态区，scrollback 追加） ─────────────────────

  private render(): void {
    if (this.disposed) return
    if (this.rendering) {
      this.renderQueued = true
      return
    }
    this.rendering = true
    try {
      do {
        this.renderQueued = false
        this.renderOnce()
      } while (this.renderQueued && !this.disposed)
    } finally {
      this.rendering = false
    }
  }

  private renderOnce(): void {
    if (this.disposed) return
    const snapshot = this.getSnapshotSafe()
    if (snapshot === null) return
    this.syncDraftKey(snapshot)
    this.syncModalState(snapshot)

    const entries: readonly TranscriptEntry[] = Array.isArray(snapshot.entries) ? snapshot.entries : []
    const result = this.writer.commit(entries)
    for (const update of result.updates) {
      if (update.lines.length === 0) continue
      this.pendingOutput.push(chunkFromLines(update.lines))
    }

    const width = this.terminalWidth()
    const rows = this.bottomRows(snapshot, width).map((row) => this.encodeRow(row, width))
    const rowsChanged = !sameRows(rows, this.drawnRows)

    if (this.pendingOutput.length > 0) {
      const chunk = this.pendingOutput.join('')
      this.pendingOutput.length = 0
      if (this.drawnRows.length > 0) this.eraseBottom()
      if (chunk !== '') {
        this.stdout.write(chunk)
        this.drawBottom(rows)
      } else if (rowsChanged) {
        this.drawBottom(rows)
      }
      return
    }
    if (rowsChanged) {
      if (this.drawnRows.length > 0) this.eraseBottom()
      this.drawBottom(rows)
    }
  }

  private syncModalState(snapshot: RuntimeSnapshot): void {
    const surfaces = (snapshot.surfaces ?? {}) as Partial<RuntimeSnapshot['surfaces']>
    const question = surfaces.pendingQuestion ?? null
    const id = question?.id ?? null
    if (id !== this.lastQuestionId) {
      this.lastQuestionId = id
      this.askIndex = 0
    }
  }

  private scrollbackWidth(): number {
    if (this.fixedWidth !== undefined && Number.isFinite(this.fixedWidth) && this.fixedWidth > 0) {
      return Math.max(8, Math.floor(this.fixedWidth))
    }
    return this.terminalWidth()
  }

  private terminalWidth(): number {
    if (this.fixedWidth !== undefined && Number.isFinite(this.fixedWidth) && this.fixedWidth > 0) {
      return Math.max(8, Math.floor(this.fixedWidth))
    }
    const columns = this.stdout.columns
    if (typeof columns === 'number' && Number.isFinite(columns) && columns > 0) {
      return Math.max(8, Math.floor(columns))
    }
    const parsed = Number.parseInt(envValue(this.env, 'COLUMNS'), 10)
    if (Number.isFinite(parsed) && parsed > 0) return Math.max(8, parsed)
    return 80
  }

  private bottomRows(snapshot: RuntimeSnapshot, width: number): BottomRow[] {
    const rows: BottomRow[] = []
    const surfaces = (snapshot.surfaces ?? {}) as Partial<RuntimeSnapshot['surfaces']>
    const approval = surfaces.pendingApproval ?? null
    const question = surfaces.pendingQuestion ?? null
    const plan = surfaces.pendingPlan ?? null
    const warning = STATUS_COLOR.waiting ?? PALETTE.warning

    if (approval !== null) {
      const toolName = oneLine(approval.toolName) || '未知工具'
      const args = oneLine(approval.argsSummary)
      rows.push({
        text: fitRow(`需要审批：${toolName}${args === '' ? '' : ` · ${args}`}`, width),
        color: warning,
        bold: true,
      })
      if (approval.meaning !== undefined && approval.meaning.trim() !== '') {
        rows.push({ text: fitRow(`  ${oneLine(approval.meaning)}`, width), dim: true })
      }
      if (approval.reason !== undefined && approval.reason.trim() !== '') {
        rows.push({ text: fitRow(`  原因：${oneLine(approval.reason)}`, width), dim: true })
      }
      const scopes = Array.isArray(approval.scopes)
        ? approval.scopes
        : (['once', 'session', 'always'] as const)
      const labels: string[] = []
      if (approval.hardline !== true) {
        labels.push('[y/1] 允许一次')
        if (scopes.includes('session')) labels.push('[a/2] 本会话允许')
        if (scopes.includes('always')) labels.push('[p/3] 永久允许')
      }
      labels.push('[n/4] 拒绝')
      rows.push({ text: fitRow(`  ${labels.join('  ')}`, width), color: warning, bold: true })
    } else if (question !== null) {
      const list = this.questionList(question)
      const activeIndex = Math.min(Math.max(this.askIndex, 0), list.length - 1)
      const active = list[activeIndex] ?? list[0]
      const header =
        list.length > 1
          ? `❓ 模型提问（第 ${activeIndex + 1}/${list.length} 题）：${oneLine(active?.question ?? '')}`
          : `❓ 模型提问：${oneLine(active?.question ?? question.question)}`
      rows.push({ text: fitRow(header, width), color: warning, bold: true })
      if (active?.header !== undefined && active.header !== '') {
        rows.push({ text: fitRow(`  【${oneLine(active.header)}】`, width), dim: true })
      }
      for (const [index, option] of (active?.options ?? []).entries()) {
        const description =
          option.description !== undefined && option.description !== ''
            ? ` — ${oneLine(option.description)}`
            : ''
        rows.push({ text: fitRow(`  ${index + 1}. ${oneLine(option.label)}${description}`, width) })
      }
      const hint =
        (active?.options?.length ?? 0) > 0
          ? '输入序号作答，或直接输入文字后回车 · Esc 跳过'
          : '输入答案后回车 · Esc 跳过'
      rows.push({ text: fitRow(`  ${hint}`, width), dim: true })
    } else if (plan !== null) {
      rows.push({
        text: fitRow(`☐ 计划评审：${oneLine(plan.title)}`, width),
        color: warning,
        bold: true,
      })
      if (oneLine(plan.file) !== '') {
        rows.push({ text: fitRow(`  计划文件：${oneLine(plan.file)}`, width), dim: true })
      }
      rows.push({ text: fitRow('  [y] 批准开工  [n] 拒绝', width), color: warning, bold: true })
    } else {
      const status = snapshot.status
      const turnState = status?.turnState ?? 'idle'
      let label = ''
      let color: string | undefined
      if (status?.compactingSince !== undefined) {
        label = '正在压缩上下文…'
        color = STATUS_COLOR.pending ?? PALETTE.accent
      } else if (turnState === 'thinking') {
        label = '思考中…'
        color = STATUS_COLOR.pending ?? PALETTE.accent
      } else if (turnState === 'working') {
        label = '执行中…'
        color = STATUS_COLOR.pending ?? PALETTE.accent
      } else if (turnState === 'awaiting-approval') {
        label = '等待审批…'
        color = warning
      }
      if (label !== '') {
        rows.push({
          text: fitRow(label, width),
          ...(color === undefined ? {} : { color }),
        })
      }
    }

    rows.push(...this.promptRows(width))
    return rows
  }

  private promptRows(width: number): BottomRow[] {
    const inputWidth = Math.max(1, width - PROMPT_PREFIX_WIDTH)
    const lines = visualLines(this.value.value, inputWidth)
    return lines.map((line, index) => ({
      text: `${index === 0 ? PROMPT_PREFIX : PROMPT_CONTINUE}${line.text}`,
    }))
  }

  private encodeRow(row: BottomRow, width: number): string {
    const flat = sanitizeTerminalText(row.text.replace(/\r?\n/g, ' ').replace(/\t/g, '  '))
    const fitted = clipToWidth(flat, width)
    if (!this.color) return fitted
    const codes: string[] = []
    if (row.bold === true) codes.push('1')
    if (row.dim === true) codes.push('2')
    const color = hexToSgr(row.color)
    if (color !== null) codes.push(color)
    if (codes.length === 0) return fitted
    return `\x1b[0;${codes.join(';')}m${fitted}\x1b[0m`
  }

  private eraseBottom(): void {
    if (this.drawnRows.length === 0) return
    let out = ''
    for (let index = this.drawnRows.length - 1; index >= 0; index -= 1) {
      out += '\r\x1b[2K'
      if (index > 0) out += '\x1b[1A'
    }
    this.stdout.write(out)
    this.drawnRows = []
  }

  private drawBottom(rows: readonly string[]): void {
    if (rows.length === 0) return
    let out = ''
    for (let index = 0; index < rows.length; index += 1) {
      if (index > 0) out += '\n'
      out += `\r\x1b[2K${rows[index] ?? ''}`
    }
    this.stdout.write(out)
    this.drawnRows = [...rows]
  }
}

/** 创建并启动 raw 后端（构造即订阅 runtime、开原始输入并画出初始 scrollback/提示符）。 */
export function startRawBackend(options: RawBackendOptions): RawBackend {
  return new RawBackend(options)
}
