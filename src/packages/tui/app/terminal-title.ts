/**
 * 终端标题：净化、格式化、OSC 2 序列与带节流/去重的写入控制器。
 *
 * 默认格式 `Numa · <sessionTitle>`；运行中（`state: 'running'`）前缀 spinner 帧；
 * 等待审批/提问（`state: 'waiting'` 或 `actionRequired: true`）前缀 `[ ! ] Action Required`。
 * 标题文本去掉 ANSI/控制字符、BiDi 控制符与换行，按码点截断。
 *
 * 控制器不持有定时器：写入按注入的 `now` 做节流（默认 100ms），窗口内新标题挂起，
 * 由下一次到期的 `update` 或显式 `flush` 写入；相同标题去重，writer 抛错不向外传播。
 *
 * @module dsc-tui/app/terminal-title
 */
import { sanitizeTerminalText } from './capabilities.js'
import { bidiSafeTerminalText } from './text-direction.js'

export const DEFAULT_APP_NAME = 'Numa'
export const DEFAULT_TITLE_SEPARATOR = ' · '
export const DEFAULT_ACTION_REQUIRED_LABEL = '[ ! ] Action Required'
export const DEFAULT_ACTION_REQUIRED_SEPARATOR = ' — '
export const DEFAULT_TITLE_MAX_LENGTH = 200
export const DEFAULT_SPINNER_FRAMES: readonly string[] = [
  '⠋',
  '⠙',
  '⠹',
  '⠸',
  '⠼',
  '⠴',
  '⠦',
  '⠧',
  '⠇',
  '⠏',
]

export type TerminalTitleState = 'idle' | 'running' | 'waiting' | 'action-required'

export interface TerminalTitleOptions {
  /** 默认 `Numa`。 */
  appName?: string
  /** 会话标题。 */
  sessionTitle?: string
  /** 默认 `idle`。 */
  state?: TerminalTitleState
  /** 需要用户操作（审批/提问）时显示 Action Required 标签。 */
  actionRequired?: boolean
  /** spinner 帧索引或自定义帧字符。 */
  spinnerFrame?: number | string
  /** 自定义 spinner 帧表。 */
  spinnerFrames?: readonly string[]
  /** 自定义 Action Required 文案。 */
  actionRequiredLabel?: string
  /** 模板项之间的分隔符，默认 `' · '`。 */
  separator?: string
  /** Action Required 与标题之间的分隔符，默认 `' — '`。 */
  actionRequiredSeparator?: string
  /** spinner 与标题之间的分隔符，默认 `' '`。 */
  spinnerSeparator?: string
  /** 是否显示 app 名，默认 true。 */
  showAppName?: boolean
  /** 最终标题最大码点数（含省略号），默认 200。 */
  maxLength?: number
}

function cleanTitleText(text: string): string {
  if (typeof text !== 'string' || text === '') return ''
  const safe = process.env.NUMA_BIDI_ISOLATE === '1'
    ? bidiSafeTerminalText(text, { isolate: true })
    : sanitizeTerminalText(text)
  return safe.replace(/\s+/g, ' ').trim()
}

function cleanSeparator(text: string): string {
  if (typeof text !== 'string' || text === '') return ''
  return sanitizeTerminalText(text).replace(/[\r\n\t]+/g, ' ')
}

function truncateCodePoints(text: string, maxLength: number): string {
  if (!Number.isFinite(maxLength)) return text
  const limit = Math.max(0, Math.floor(maxLength))
  if (limit === 0) return ''
  const points = Array.from(text)
  if (points.length <= limit) return text
  if (limit === 1) return '…'
  return `${points.slice(0, limit - 1).join('')}…`
}

/**
 * 净化标题文本：剥 ANSI/控制符/BiDi，折叠空白成单空格并 trim，按码点截断（默认 200）。
 */
export function sanitizeTitle(
  text: string,
  maxLength: number = DEFAULT_TITLE_MAX_LENGTH,
): string {
  return truncateCodePoints(cleanTitleText(text), maxLength)
}

function resolveSpinner(
  frame: number | string | undefined,
  frames: readonly string[] | undefined,
): string {
  const cleanedFrames = (frames ?? DEFAULT_SPINNER_FRAMES)
    .map((item) => cleanTitleText(item))
    .filter((item) => item !== '')
  const table = cleanedFrames.length > 0 ? cleanedFrames : DEFAULT_SPINNER_FRAMES
  if (typeof frame === 'string') {
    const direct = cleanTitleText(frame)
    if (direct !== '') return direct
  } else if (typeof frame === 'number' && Number.isFinite(frame)) {
    const index = Math.abs(Math.trunc(frame)) % table.length
    const item = table[index]
    if (item !== undefined && item !== '') return item
  }
  return table[0] ?? DEFAULT_SPINNER_FRAMES[0] ?? '⠋'
}

/**
 * 生成终端标题显示文本。
 *
 * 可配项包括 app 名、会话标题、分隔符、是否显示 app 名、spinner 帧表/帧、Action Required
 * 文案与最终码点上限。Action Required 优先于运行中 spinner。
 */
export function formatTerminalTitle(input: TerminalTitleOptions = {}): string {
  const appName = cleanTitleText(input.appName ?? DEFAULT_APP_NAME)
  const sessionTitle = cleanTitleText(input.sessionTitle ?? '')
  const separator = cleanSeparator(input.separator ?? DEFAULT_TITLE_SEPARATOR)
  const showAppName = input.showAppName !== false

  let base: string
  if (showAppName && appName !== '' && sessionTitle !== '') {
    base = `${appName}${separator}${sessionTitle}`
  } else if (sessionTitle !== '') {
    base = sessionTitle
  } else {
    base = showAppName ? appName : ''
  }

  const state = input.state ?? 'idle'
  const wantsAction =
    input.actionRequired === true || state === 'waiting' || state === 'action-required'

  let title: string
  if (wantsAction) {
    const label = cleanTitleText(input.actionRequiredLabel ?? DEFAULT_ACTION_REQUIRED_LABEL) ||
      DEFAULT_ACTION_REQUIRED_LABEL
    const actionSeparator = cleanSeparator(
      input.actionRequiredSeparator ?? DEFAULT_ACTION_REQUIRED_SEPARATOR,
    )
    title = base === '' ? label : `${label}${actionSeparator}${base}`
  } else if (state === 'running') {
    const spinner = resolveSpinner(input.spinnerFrame, input.spinnerFrames)
    const spinnerSeparator = cleanSeparator(input.spinnerSeparator ?? ' ')
    title = base === '' ? spinner : `${spinner}${spinnerSeparator}${base}`
  } else {
    title = base
  }

  return truncateCodePoints(title, input.maxLength ?? DEFAULT_TITLE_MAX_LENGTH)
}

/** 生成 OSC 2 标题序列：`ESC ] 2 ; <sanitized title> BEL`。 */
export function titleSequence(title: string): string {
  return `\x1b]2;${sanitizeTitle(title)}\x07`
}

export type TitleWriter = ((data: string) => void) | { write(data: string): unknown }

export interface TitleControllerOptions {
  writer: TitleWriter
  /** 节流窗口（毫秒），默认 100。 */
  throttleMs?: number
  /** 注入时钟，默认 `Date.now`。 */
  now?: () => number
}

export interface TitleUpdateOptions {
  /** 跳过节流立即写入。 */
  immediate?: boolean
}

function writeTitle(writer: TitleWriter, data: string): void {
  if (typeof writer === 'function') {
    writer(data)
    return
  }
  writer.write(data)
}

/**
 * 终端标题写入控制器：负责净化、去重、节流与注入 writer/now。
 *
 * - `update(title)` 接收最终显示标题（会再次净化）；
 * - `setTitle(input)` 先经 `formatTerminalTitle` 格式化再写入；
 * - 节流窗口内的更新挂起为 pending，窗口到期后的下一次 update 或 `flush()` 写入最新值；
 * - 相同标题不重复写；writer 抛错时返回 false 且保持原状态。
 */
export class TitleController {
  private readonly writer: TitleWriter
  private readonly throttleMs: number
  private readonly now: () => number
  private currentTitle: string | null = null
  private pendingTitle: string | null = null
  private lastWriteAt: number | null = null
  private disposed = false

  constructor(options: TitleControllerOptions) {
    this.writer = options.writer
    const rawThrottle = options.throttleMs ?? 100
    this.throttleMs = Number.isFinite(rawThrottle) ? Math.max(0, Math.floor(rawThrottle)) : 100
    this.now = options.now ?? Date.now
  }

  update(title: string, options: TitleUpdateOptions = {}): boolean {
    if (this.disposed) return false
    const next = sanitizeTitle(title)
    if (next === this.currentTitle) {
      // 已写过的标题：取消挂起的新标题，避免窗口到期后写回旧值。
      this.pendingTitle = null
      return false
    }

    const time = this.now()
    const canWrite =
      options.immediate === true ||
      this.lastWriteAt === null ||
      time - this.lastWriteAt >= this.throttleMs
    if (!canWrite) {
      if (this.pendingTitle === next) return false
      this.pendingTitle = next
      return false
    }
    return this.write(next, time)
  }

  /** 格式化并更新标题。 */
  setTitle(input: TerminalTitleOptions, options: TitleUpdateOptions = {}): boolean {
    return this.update(formatTerminalTitle(input), options)
  }

  /**
   * 冲刷挂起的标题。
   *
   * `force` 默认 true（忽略节流窗口）；传 false 时仅在节流窗口到期后写入。
   */
  flush(force = true): boolean {
    if (this.disposed || this.pendingTitle === null) return false
    const time = this.now()
    if (!force && this.lastWriteAt !== null && time - this.lastWriteAt < this.throttleMs) {
      return false
    }
    return this.write(this.pendingTitle, time)
  }

  /** 最近一次成功写入的标题（净化为空串时是空串；从未写入为 null）。 */
  current(): string | null {
    return this.currentTitle
  }

  /** 停止后续写入；挂起的标题被丢弃。 */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.pendingTitle = null
  }

  private write(title: string, time: number): boolean {
    try {
      writeTitle(this.writer, titleSequence(title))
    } catch {
      return false
    }
    this.currentTitle = title
    this.lastWriteAt = time
    this.pendingTitle = null
    return true
  }
}

/** 创建一个标题写入控制器（`TitleController` 的工厂别名）。 */
export function createTitleRenderer(options: TitleControllerOptions): TitleController {
  return new TitleController(options)
}
