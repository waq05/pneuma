/**
 * 流式 Markdown 渲染控制器（纯函数/类，不碰 React / ink）。
 *
 * 为什么需要它：流式回答每个 delta 都整篇 parse + 重渲染，半截代码围栏、半截表格会把
 * 画面闪成另一副样子。这里按「完整行」提交流式文本，并在三类边界上 holdback：
 * - `fence`：未闭合的 ``` / ~~~ 代码围栏——从开围栏那一行起整段压住，只提交它之前的
 *   已闭合部分；围栏闭合后一次性释放；
 * - `table`：完整的疑似表头（带未转义 `|` 的最后一行）——等下一行可能是分隔行
 *   （`:--` / `--:` / `:--:`）再定，避免先按段落画再跳成表格；
 * - `partial-line`：最后一行还没收到换行（半截行），留到下一拍再提交。
 *
 * 提交按 `commitIntervalMs` 节流：未到间隔时只更新 `previewText` 与 `tailText`，不推进
 * `committedText`。设了 `maxCharsPerFrame` 时每次提交最多推进这么多个 UTF-16 字符，
 * 超长 chunk 由 `chunkText` 按字素边界切开、尽量落在换行后，避免一帧塞太多字卡住。
 *
 * 不变式：`committedText + tailText === fullText`（每次 push 的输入）。
 *
 * @module dsc-tui/app/streaming-controller
 */

/** 压住尾巴的原因；`none` 表示剩余内容只是还没到下一次提交时钟。 */
export type StreamingHoldback = 'none' | 'fence' | 'table' | 'partial-line'

export interface StreamingControllerOptions {
  /** 两次提交之间的最小间隔（毫秒），默认 50；0 表示每次 push 都能提交。 */
  commitIntervalMs?: number
  /** 单次提交最多推进多少字符（UTF-16，按字素边界切）；省略 = 不限制。 */
  maxCharsPerFrame?: number
}

export interface StreamingPushResult {
  /** 已提交给 Markdown 渲染层的稳定前缀（总以完整行结束）。 */
  committedText: string
  /** 还没提交的尾巴（含 holdback 与节流暂存的内容）。 */
  tailText: string
  /** 尾巴被压住的原因；受节流影响但不属于结构 holdback 时是 `none`。 */
  holdback: StreamingHoldback
  /** 最近一次提交的时刻；一次都还没提交过时为 null。 */
  committedAt: number | null
}

export interface StreamingController {
  /** 喂进**累计全文**（增长中的完整流式文本），返回本次提交结果。 */
  push(fullText: string, now?: number): StreamingPushResult
  /** 清空提交状态（换会话 / 重新开始一条流）。 */
  reset(): void
  readonly committedText: string
  /** 最近一次 push 的完整预览文本（含未提交尾巴）。 */
  readonly previewText: string
  readonly committedAt: number | null
  /**
   * 是否还有「安全可提交但被节流 / 单帧上限挡住」的内容（调用方应挂定时器补刷；
   * 结构 holdback（围栏/表格/半截行）不算，因为它们要等新内容到达才释放）。
   */
  readonly pendingCommit: boolean
}

interface CompleteLine {
  /** 去掉行尾 `\r\n` / `\n` 的正文。 */
  text: string
  /** 本行起始 UTF-16 偏移。 */
  start: number
}

interface FenceOpen {
  char: '`' | '~'
  length: number
}

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/
const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/
const TABLE_SEPARATOR_CELL_RE = /^:?-+:?$/

/** 这一行里有没有未转义的 `|`（`\|` 不算分隔符）。 */
function hasUnescapedPipe(line: string): boolean {
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]
    if (char === '\\') {
      index += 1
      continue
    }
    if (char === '|') return true
  }
  return false
}

/** 行尾是不是未转义的 `|`（奇偶反斜杠判定）。 */
function endsWithUnescapedPipe(text: string): boolean {
  if (!text.endsWith('|')) return false
  let backslashes = 0
  for (let index = text.length - 2; index >= 0 && text[index] === '\\'; index -= 1) {
    backslashes += 1
  }
  return backslashes % 2 === 0
}

/** 按未转义管道切单元格；`\|` 还原成字面 `|`，首尾竖线可省。 */
function splitTableCells(line: string): string[] {
  let text = line.trim()
  if (text === '') return []
  if (text.startsWith('|')) text = text.slice(1)
  if (endsWithUnescapedPipe(text)) text = text.slice(0, -1)
  const cells: string[] = []
  let current = ''
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (char === '\\' && text[index + 1] === '|') {
      current += '|'
      index += 1
      continue
    }
    if (char === '|') {
      cells.push(current.trim())
      current = ''
      continue
    }
    current += char
  }
  cells.push(current.trim())
  return cells
}

/** 表格分隔行：带未转义管道，且每格都是 `:?-+:?`。 */
function isTableSeparatorLine(line: string): boolean {
  if (!hasUnescapedPipe(line)) return false
  const cells = splitTableCells(line)
  if (cells.length === 0) return false
  return cells.every((cell) => TABLE_SEPARATOR_CELL_RE.test(cell))
}

/** 这一行是不是代码围栏开头（``` 或 ~~~，至多 3 格缩进）。 */
function openFenceOf(line: string): FenceOpen | null {
  const match = FENCE_OPEN_RE.exec(line)
  if (match === null) return null
  const fence = match[1] ?? ''
  const info = match[2] ?? ''
  // CommonMark：反引号围栏的 info string 里不能再有反引号（避免把行内代码当围栏）。
  if (fence[0] === '`' && info.includes('`')) return null
  return { char: fence[0] as '`' | '~', length: fence.length }
}

/** 这一行能不能闭合给定的围栏（同字符、长度不短于开围栏、行尾只有空白）。 */
function isFenceClose(line: string, fence: FenceOpen): boolean {
  const match = FENCE_CLOSE_RE.exec(line)
  if (match === null) return false
  const text = match[1] ?? ''
  return text[0] === fence.char && text.length >= fence.length
}

interface StreamAnalysis {
  /** 可以安全提交到的前缀末尾（UTF-16 偏移）。 */
  safeEnd: number
  /** 结构 holdback 原因。 */
  holdback: StreamingHoldback
}

/**
 * 扫一遍累计全文，算出可提交边界与 holdback 原因。
 *
 * 只有以 `\n` 收尾的完整行参与围栏 / 表格判断；最后一行没换行一律 `partial-line`
 * 压住（表头 / 围栏的判定优先，因为那决定了更早的完整行要不要一起压）。
 */
function analyzeStream(fullText: string): StreamAnalysis {
  if (fullText.length === 0) return { safeEnd: 0, holdback: 'none' }

  const lines: CompleteLine[] = []
  let cursor = 0
  while (cursor < fullText.length) {
    const nl = fullText.indexOf('\n', cursor)
    if (nl === -1) break
    let text = fullText.slice(cursor, nl)
    if (text.endsWith('\r')) text = text.slice(0, -1)
    lines.push({ text, start: cursor })
    cursor = nl + 1
  }
  const partialStart = cursor
  const partial = fullText.slice(partialStart)

  let fence: (FenceOpen & { start: number }) | null = null
  let tableHoldStart = -1
  let inTable = false
  let index = 0
  while (index < lines.length) {
    const line = lines[index]!
    if (fence !== null) {
      if (isFenceClose(line.text, fence)) fence = null
      index += 1
      continue
    }
    const opened = openFenceOf(line.text)
    if (opened !== null) {
      fence = { ...opened, start: line.start }
      inTable = false
      index += 1
      continue
    }
    if (inTable) {
      // 表格行：非空且带未转义管道就还是行；空行 / 无管道行结束表格。
      if (line.text.trim() === '' || !hasUnescapedPipe(line.text)) inTable = false
      index += 1
      continue
    }
    if (hasUnescapedPipe(line.text) && !isTableSeparatorLine(line.text)) {
      const next = lines[index + 1]
      if (next !== undefined && isTableSeparatorLine(next.text)) {
        // 表头 + 分隔行已齐：整张表成立，表头与分隔行都安全。
        inTable = true
        index += 2
        continue
      }
      if (next === undefined) {
        // 完整行区最后一行像表头：等下一行（很可能就是分隔行）再提交。
        tableHoldStart = line.start
        break
      }
    }
    index += 1
  }

  if (fence !== null) return { safeEnd: fence.start, holdback: 'fence' }
  if (tableHoldStart >= 0) return { safeEnd: tableHoldStart, holdback: 'table' }
  if (partial !== '') return { safeEnd: partialStart, holdback: 'partial-line' }
  return { safeEnd: fullText.length, holdback: 'none' }
}

/** 规整提交间隔：负数 / 非有限数按 0 处理。 */
function normalizeInterval(value: number | undefined): number {
  if (value === undefined) return 50
  if (!Number.isFinite(value)) return 0
  return Math.max(0, value)
}

/** 规整单帧字符上限：没设 / 非正 / 非有限数都当成不限制（null）。 */
function normalizeMaxChars(value: number | undefined): number | null {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return null
  return Math.max(1, Math.floor(value))
}

/**
 * 把一段超长文本切成不超过 `maxChars` 的块（UTF-16 长度口径）。
 *
 * - 不劈开代理对（emoji / 扩展区字符）；
 * - 尽量在换行之后断开，块内保持整行；
 * - `maxChars <= 0` / 非有限数夹成 1，不会死循环；空串返回 `[]`。
 */
export function chunkText(text: string, maxChars: number): string[] {
  if (text === '') return []
  const limit =
    maxChars === Number.POSITIVE_INFINITY
      ? Math.max(1, text.length)
      : Number.isFinite(maxChars)
        ? Math.max(1, Math.floor(maxChars))
        : 1
  const chunks: string[] = []
  let index = 0
  while (index < text.length) {
    let end = Math.min(text.length, index + limit)
    if (end < text.length) {
      const previous = text.charCodeAt(end - 1)
      const next = text.charCodeAt(end)
      if (previous >= 0xd800 && previous <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
        // 边界落在代理对中间：把整个字素留给下一块（单字素超限时也一起带走）。
        if (end - 1 > index) end -= 1
        else if (end + 1 <= text.length) end += 1
      }
    }
    const candidate = text.slice(index, end)
    const lastNewline = candidate.lastIndexOf('\n')
    if (lastNewline >= 0) end = index + lastNewline + 1
    // 别把 CRLF 拆到两块里。
    if (end < text.length && text[end - 1] === '\r' && text[end] === '\n') end += 1
    chunks.push(text.slice(index, end))
    index = end
  }
  return chunks
}

/**
 * 创建流式渲染控制器。
 *
 * `push` 接受**累计全文**（不是增量 delta），因此重复喂同一份文本也能推进被节流 / 分块
 * 暂存的提交。首次 push 立即提交（没有理由白等一个 tick）。
 */
export function createStreamingController(
  options: StreamingControllerOptions = {},
): StreamingController {
  const commitIntervalMs = normalizeInterval(options.commitIntervalMs)
  const maxCharsPerFrame = normalizeMaxChars(options.maxCharsPerFrame)

  let committedText = ''
  let committedEnd = 0
  let committedAt: number | null = null
  let lastCommitAt: number | null = null
  let previewText = ''
  let pendingCommit = false

  const reset = (): void => {
    committedText = ''
    committedEnd = 0
    committedAt = null
    lastCommitAt = null
    previewText = ''
    pendingCommit = false
  }

  const push = (fullText: string, now: number = Date.now()): StreamingPushResult => {
    const input = typeof fullText === 'string' ? fullText : ''
    if (!input.startsWith(committedText)) reset()
    previewText = input

    const analysis = analyzeStream(input)
    if (analysis.safeEnd < committedEnd) {
      // 输入被截短到已提交前缀以内（正常流不会发生）：状态归零重新开始。
      reset()
      previewText = input
    }

    const time = Number.isFinite(now) ? now : Date.now()
    const tickDue = lastCommitAt === null || time - lastCommitAt >= commitIntervalMs
    if (tickDue && analysis.safeEnd > committedEnd) {
      const available = input.slice(committedEnd, analysis.safeEnd)
      const next = maxCharsPerFrame === null ? available : (chunkText(available, maxCharsPerFrame)[0] ?? '')
      if (next !== '') {
        committedEnd += next.length
        committedText = input.slice(0, committedEnd)
        lastCommitAt = time
        committedAt = time
      }
    }
    pendingCommit = analysis.safeEnd > committedEnd

    return {
      committedText,
      tailText: input.slice(committedEnd),
      holdback: analysis.holdback,
      committedAt,
    }
  }

  return {
    push,
    reset,
    get committedText(): string {
      return committedText
    },
    get previewText(): string {
      return previewText
    },
    get committedAt(): number | null {
      return committedAt
    },
    get pendingCommit(): boolean {
      return pendingCommit
    },
  }
}
