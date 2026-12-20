/**
 * 终端通知协议（OSC 9 / OSC 777 / BEL）与过滤。
 *
 * 协议：
 * - OSC 9：`ESC ] 9 ; <message> BEL`；
 * - OSC 777：`ESC ] 777 ; notify ; <title> ; <body> BEL`；
 * - BEL：`\x07`（不带文本）；
 * - tmux 内对 OSC 序列套 DCS 透传包装。
 *
 * 安全与边界：标题/正文先剥掉 ANSI/控制字符并压成单行；文本负载 UTF-8 上限默认 4 KiB，
 * 超长按 code point 截断。`auto` 规则：支持 OSC 9 → `osc9`；否则支持 OSC 777 → `osc777`；
 * 否则退回 `bel`。
 *
 * 过滤：可配置 `condition`（`unfocused` 默认，`focus` 为同义别名；`always` 总是发送）、
 * `focused` 注入状态与 `events` 事件类型白名单（approvals / questions / turn-complete）。
 *
 * @module dsc-tui/app/notifications
 */
import type { TerminalCapabilities } from './capabilities.js'
import { sanitizeTerminalText, tmuxPassthrough } from './capabilities.js'
import { bidiSafeTerminalText } from './text-direction.js'

/** 默认文本负载上限（UTF-8 字节）。 */
export const NOTIFICATION_MAX_BYTES = 4 * 1024

export const NOTIFICATION_EVENTS: readonly NotificationEvent[] = [
  'approvals',
  'questions',
  'turn-complete',
]

export type NotificationMethod = 'auto' | 'osc9' | 'osc777' | 'bel' | 'off'
export type ResolvedNotificationMethod = 'osc9' | 'osc777' | 'bel' | 'off'
export type NotificationEvent = 'approvals' | 'questions' | 'turn-complete'
export type NotificationCondition = 'unfocused' | 'always' | 'focus'

export interface NotificationFormatOptions {
  /** 在 tmux 内时用 DCS 包装 OSC 序列。 */
  isTmux?: boolean
  /** 文本负载 UTF-8 上限，默认 4096。 */
  maxBytes?: number
  /** `auto` 决策用（也可通过 `capabilities` 传）。 */
  supportsOsc9?: boolean
  supportsOsc777?: boolean
  capabilities?: Partial<Pick<TerminalCapabilities, 'supportsOsc9' | 'supportsOsc777' | 'isTmux'>>
}

export type TerminalWriter = ((data: string) => void) | { write(data: string): unknown }

export interface NotifyTerminalOptions {
  title?: string
  body?: string
  /** 默认 `auto`。 */
  method?: NotificationMethod
  /** 本次通知对应的事件类型；提供时按 `events` 白名单过滤。 */
  event?: NotificationEvent
  /** 允许的事件类型；默认三个都允许。 */
  events?: readonly NotificationEvent[]
  /** 通知条件：默认 `unfocused`；`focus` 为 `unfocused` 的别名；`always` 总会发送。 */
  condition?: NotificationCondition
  /** 当前终端是否聚焦（注入状态），默认 false。 */
  focused?: boolean
  /** 是否在 tmux 内；覆盖 `capabilities.isTmux`。 */
  isTmux?: boolean
  capabilities?: Partial<Pick<TerminalCapabilities, 'supportsOsc9' | 'supportsOsc777' | 'isTmux'>>
  maxBytes?: number
}

export interface NotifyResult {
  sent: boolean
  method: ResolvedNotificationMethod
  /** 未发送时的原因：disabled / event-filtered / focused / empty / write failed。 */
  reason?: string
  sequence?: string
  bytes?: number
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

/** 通知文本净化：去 ANSI/控制符/BiDi，换行与制表压成空格，折叠空白并 trim。 */
export function sanitizeNotificationText(text: string): string {
  if (typeof text !== 'string' || text === '') return ''
  const safe = process.env.NUMA_BIDI_ISOLATE === '1'
    ? bidiSafeTerminalText(text, { isolate: true })
    : sanitizeTerminalText(text)
  return safe
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text === '') return ''
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  let output = ''
  let used = 0
  for (const char of text) {
    const size = Buffer.byteLength(char, 'utf8')
    if (used + size > maxBytes) break
    output += char
    used += size
  }
  return output
}

function composeMessage(title: string, body: string): string {
  if (title !== '' && body !== '') return `${title}: ${body}`
  return title || body
}

/**
 * 解析 `auto` 通知方式。
 *
 * 规则：`supportsOsc9` 为真 → `osc9`；否则 `supportsOsc777` 为真 → `osc777`；否则 `bel`。
 */
export function resolveNotificationMethod(
  method: NotificationMethod,
  options: NotificationFormatOptions = {},
): ResolvedNotificationMethod {
  if (method !== 'auto') return method
  const supportsOsc9 = options.supportsOsc9 ?? options.capabilities?.supportsOsc9 ?? false
  if (supportsOsc9) return 'osc9'
  const supportsOsc777 = options.supportsOsc777 ?? options.capabilities?.supportsOsc777 ?? false
  if (supportsOsc777) return 'osc777'
  return 'bel'
}

/**
 * 生成通知转义序列。
 *
 * - `off` 返回空串；`bel` 返回 `\x07`；
 * - OSC 9/777 在标题与正文都为空时返回空串；
 * - 文本负载按 UTF-8 字节上限截断（默认 4096），tmux 下 OSC 序列包一层 DCS。
 */
export function formatNotification(
  title: string,
  body: string,
  method: NotificationMethod,
  options: NotificationFormatOptions = {},
): string {
  const resolved = resolveNotificationMethod(method, options)
  if (resolved === 'off') return ''
  if (resolved === 'bel') return '\x07'

  const maxBytes =
    options.maxBytes === undefined ? NOTIFICATION_MAX_BYTES : Math.max(0, Math.floor(options.maxBytes))
  const safeTitle = sanitizeNotificationText(title)
  const safeBody = sanitizeNotificationText(body)
  const isTmux = options.isTmux ?? options.capabilities?.isTmux ?? false
  let sequence: string

  if (resolved === 'osc9') {
    const message = truncateUtf8(composeMessage(safeTitle, safeBody), maxBytes)
    if (message === '') return ''
    sequence = `\x1b]9;${message}\x07`
  } else {
    let titleOut = safeTitle
    let bodyOut = safeBody
    const titleBytes = Buffer.byteLength(safeTitle, 'utf8')
    if (titleBytes >= maxBytes) {
      titleOut = truncateUtf8(safeTitle, maxBytes)
      bodyOut = ''
    } else {
      bodyOut = truncateUtf8(safeBody, maxBytes - titleBytes)
    }
    if (titleOut === '' && bodyOut === '') return ''
    sequence = `\x1b]777;notify;${titleOut};${bodyOut}\x07`
  }

  return isTmux ? tmuxPassthrough(sequence) : sequence
}

function writeToTerminal(writer: TerminalWriter, data: string): void {
  if (typeof writer === 'function') {
    writer(data)
    return
  }
  writer.write(data)
}

/**
 * 按条件/事件过滤并发送通知。
 *
 * 过滤顺序：`off` → 事件白名单 → 焦点条件 → 空内容；通过后调用注入的 writer（函数或
 * `{ write }` 对象）。writer 抛错不向外抛出，返回 `sent: false` 与原因。
 */
export function notifyTerminal(
  writer: TerminalWriter,
  options: NotifyTerminalOptions = {},
): NotifyResult {
  const methodOption = options.method ?? 'auto'
  const resolved = resolveNotificationMethod(methodOption, options)
  if (resolved === 'off') {
    return { sent: false, method: 'off', reason: 'disabled' }
  }

  const event = options.event
  const allowedEvents = options.events ?? NOTIFICATION_EVENTS
  if (event !== undefined && !allowedEvents.includes(event)) {
    return { sent: false, method: resolved, reason: `event-filtered:${event}` }
  }

  const condition = options.condition ?? 'unfocused'
  const focused = options.focused === true
  if ((condition === 'unfocused' || condition === 'focus') && focused) {
    return { sent: false, method: resolved, reason: 'focused' }
  }

  const sequence = formatNotification(options.title ?? '', options.body ?? '', resolved, {
    isTmux: options.isTmux ?? options.capabilities?.isTmux ?? false,
    maxBytes: options.maxBytes,
    supportsOsc9: options.capabilities?.supportsOsc9,
    supportsOsc777: options.capabilities?.supportsOsc777,
  })
  if (sequence === '') {
    return { sent: false, method: resolved, reason: 'empty' }
  }

  try {
    writeToTerminal(writer, sequence)
  } catch (error) {
    return {
      sent: false,
      method: resolved,
      reason: `write failed: ${errorMessage(error)}`,
      sequence,
    }
  }
  return {
    sent: true,
    method: resolved,
    sequence,
    bytes: Buffer.byteLength(sequence, 'utf8'),
  }
}
