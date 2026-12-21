/**
 * BiDi 与显示宽度辅助（纯模块）。
 *
 * 覆盖：
 * - RTL 探测（希伯来/阿拉伯等字母与 RLM/ALM 方向标记）；
 * - BiDi 控制符识别/剥离（LRM/RLM/ALM、LRE/RLE/PDF/LRO/RLO、LRI/RLI/FSI/PDI 及
 *   已废弃的 206A..206F 整形控制符），以及 `isolateRtl` 用 FSI/PDI 隔离一段文本；
 * - `bidiSafeTerminalText`：剥 ANSI/OSC 转义、C0/C1/DEL 与全部 BiDi 控制符，保留
 *   换行（CRLF/CR 归一为 LF）与制表；可选对含 RTL 的每一行包 FSI/PDI。链接/标题
 *   写入终端前过一遍即可保证控制符不会被带进 OSC 序列；
 * - `detectAmbiguousWide`：只认显式开关 `NUMA_AMBIGUOUS_WIDTH`（兼容旧 `AMBIGUOUS_WIDTH`），
 *   默认关闭——不按 LANG/LC_ALL/LC_CTYPE 自动开启（中文系统默认终端把这类字符画 1 列）；
 * - `cellWidth(char, { ambiguousWide })`：BiDi 友好的单字/字符串列宽（控制符、组合
 *   附加符、零宽连接符与已有双宽字符口径来自 `display-width.ts`，EAW=Ambiguous 在
 *   `ambiguousWide` 开启时记 2 列）；
 * - `wrapBidiText`：按逻辑顺序折行（保留换行、按空白/宽字符断点，超长词按列宽硬切），
 *   不改变 RTL 逻辑顺序，可选对每行 RTL 结果做 FSI/PDI 隔离。
 *
 * @module dsc-tui/app/text-direction
 */
import { sanitizeTerminalText, type CapabilityEnv } from './capabilities.js'
import { isWideCodePoint } from './display-width.js'

/** FSI：First Strong Isolate，RTL 隔离起点。 */
export const BIDI_FSI = '\u2068'
/** PDI：Pop Directional Isolate，隔离终点。 */
export const BIDI_PDI = '\u2069'

const BIDI_CONTROL_TEST = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u206f]/u
const BIDI_CONTROL_PATTERN = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u206f]/gu
const RTL_CHAR_TEST =
  /[\u0590-\u08ff\u200f\ufb1d-\ufdff\ufe70-\ufefc\u{10800}-\u{10fff}\u{1e800}-\u{1efff}]/u
const ZERO_WIDTH_CATEGORY_TEST = /^(?:\p{Mark}|\p{Cf})$/u
const WHITESPACE_TOKEN = /^[ \t]+$/

/** 是否包含 RTL 字母（希伯来/阿拉伯/叙利亚等）或 RTL/ALM 方向标记。 */
export function hasRtlChars(text: string): boolean {
  if (typeof text !== 'string' || text === '') return false
  return RTL_CHAR_TEST.test(text)
}

/** 是否包含 BiDi 控制符（方向标记、嵌入/覆盖、隔离及废弃整形控制符）。 */
export function containsBidiControls(text: string): boolean {
  if (typeof text !== 'string' || text === '') return false
  return BIDI_CONTROL_TEST.test(text)
}

/** 剥掉全部 BiDi 控制符，其余字符原样保留。 */
export function stripBidiControls(text: string): string {
  if (typeof text !== 'string' || text === '') return ''
  return text.replace(BIDI_CONTROL_PATTERN, '')
}

/** 用 FSI/PDI 包裹非空文本（空串返回空串）。 */
export function isolateRtl(text: string): string {
  if (typeof text !== 'string' || text === '') return ''
  return `${BIDI_FSI}${text}${BIDI_PDI}`
}

export interface BidiSafeOptions {
  /** 对每个含 RTL 字符的输出行包 FSI/PDI（默认 false）。 */
  isolate?: boolean
}

/**
 * 把不可信文本净化成可安全写入终端的文本。
 *
 * 先走 `capabilities.sanitizeTerminalText` 去掉 ANSI/OSC/DCS 转义、C0/C1/DEL，再剥离
 * 全部 BiDi 控制符；保留 `\n` 与 `\t`（CRLF/CR 归一为 LF）。`isolate: true` 时对每个
 * 含 RTL 字符的行用 FSI/PDI 隔离，避免方向溢出到相邻内容。
 */
export function bidiSafeTerminalText(
  text: string,
  options: BidiSafeOptions = {},
): string {
  if (typeof text !== 'string' || text === '') return ''
  let safe = sanitizeTerminalText(text)
  safe = stripBidiControls(safe).replace(/\r\n?/g, '\n')
  if (options.isolate === true) {
    safe = safe
      .split('\n')
      .map((line) => (line !== '' && hasRtlChars(line) ? isolateRtl(line) : line))
      .join('\n')
  }
  return safe
}

function parseExplicitBoolean(raw: string | undefined): boolean | undefined {
  if (typeof raw !== 'string') return undefined
  const value = raw.trim().toLowerCase()
  if (value === '') return undefined
  if (value === '1' || value === 'true' || value === 'yes' || value === 'on' || value === 'wide' || value === '2') {
    return true
  }
  if (
    value === '0' ||
    value === 'false' ||
    value === 'no' ||
    value === 'off' ||
    value === 'narrow' ||
    value === 'n'
  ) {
    return false
  }
  return undefined
}

/**
 * 探测 East Asian Ambiguous 字符是否按 2 列宽显示。
 *
 * 只认显式开关（`NUMA_AMBIGUOUS_WIDTH` 优先于旧变量 `AMBIGUOUS_WIDTH`）；
 * 默认 false，不再按 `LANG` / `LC_ALL` / `LC_CTYPE` 的 ja/zh/ko 自动开启——中文
 * 系统下 Git Bash 常设 `LANG=zh_CN.UTF-8`，而终端默认把 `…`/`×`/框线画成 1 列，
 * 自动开启会让含这些字符的表格整体错位。
 */
export function detectAmbiguousWide(env: CapabilityEnv = process.env): boolean {
  for (const key of ['NUMA_AMBIGUOUS_WIDTH', 'AMBIGUOUS_WIDTH'] as const) {
    const explicit = parseExplicitBoolean(env[key])
    if (explicit !== undefined) return explicit
  }
  return false
}

/** East Asian Width = Ambiguous 的常见码位区间（按起点升序）。 */
const AMBIGUOUS_WIDE_RANGES: readonly (readonly [number, number])[] = [
  [0x00a1, 0x00a1],
  [0x00a4, 0x00a4],
  [0x00a7, 0x00a8],
  [0x00aa, 0x00aa],
  [0x00ad, 0x00ae],
  [0x00b0, 0x00b4],
  [0x00b6, 0x00ba],
  [0x00bc, 0x00bf],
  [0x00c6, 0x00c6],
  [0x00d0, 0x00d0],
  [0x00d7, 0x00d8],
  [0x00de, 0x00e1],
  [0x00e6, 0x00e6],
  [0x00e8, 0x00ea],
  [0x00ec, 0x00ed],
  [0x00f0, 0x00f0],
  [0x00f2, 0x00f3],
  [0x00f7, 0x00fa],
  [0x00fc, 0x00fc],
  [0x00fe, 0x00fe],
  [0x0101, 0x0101],
  [0x0111, 0x0111],
  [0x0113, 0x0113],
  [0x011b, 0x011b],
  [0x0126, 0x0127],
  [0x012b, 0x012b],
  [0x0131, 0x0133],
  [0x0138, 0x0138],
  [0x013f, 0x0142],
  [0x0144, 0x0144],
  [0x014b, 0x014b],
  [0x014d, 0x014d],
  [0x0152, 0x0153],
  [0x0166, 0x0167],
  [0x016b, 0x016b],
  [0x01ce, 0x01ce],
  [0x01d0, 0x01d0],
  [0x01d2, 0x01d2],
  [0x01d4, 0x01d4],
  [0x01d6, 0x01d6],
  [0x01d8, 0x01d8],
  [0x01da, 0x01da],
  [0x01dc, 0x01dc],
  [0x01f0, 0x01f0],
  [0x0207, 0x0207],
  [0x0209, 0x0209],
  [0x020b, 0x020b],
  [0x0251, 0x0251],
  [0x0261, 0x0261],
  [0x02c4, 0x02c4],
  [0x02c7, 0x02c7],
  [0x02c9, 0x02c9],
  [0x02cd, 0x02cd],
  [0x02d0, 0x02d0],
  [0x02d8, 0x02db],
  [0x02dd, 0x02dd],
  [0x02e0, 0x02e0],
  [0x0391, 0x03c9],
  [0x0401, 0x0401],
  [0x0410, 0x044f],
  [0x0451, 0x0451],
  [0x2010, 0x2010],
  [0x2013, 0x2016],
  [0x2018, 0x2027],
  [0x2030, 0x203e],
  [0x2047, 0x2051],
  [0x2053, 0x205e],
  [0x2103, 0x2103],
  [0x2109, 0x2109],
  [0x2121, 0x2121],
  [0x2126, 0x2126],
  [0x2153, 0x215f],
  [0x2160, 0x216b],
  [0x2170, 0x2179],
  [0x2189, 0x2189],
  [0x2190, 0x2194],
  [0x21b8, 0x21b9],
  [0x21d2, 0x21d2],
  [0x21d4, 0x21d4],
  [0x2200, 0x2200],
  [0x2202, 0x2207],
  [0x220b, 0x220b],
  [0x220f, 0x220f],
  [0x2211, 0x2211],
  [0x2215, 0x2215],
  [0x221a, 0x221a],
  [0x221d, 0x2220],
  [0x2223, 0x2223],
  [0x2225, 0x2225],
  [0x2227, 0x222c],
  [0x222e, 0x222e],
  [0x2234, 0x2237],
  [0x223c, 0x223d],
  [0x2248, 0x2248],
  [0x224b, 0x224c],
  [0x2252, 0x2252],
  [0x2260, 0x2261],
  [0x2264, 0x2267],
  [0x226a, 0x226b],
  [0x226e, 0x226f],
  [0x2282, 0x2283],
  [0x2286, 0x2287],
  [0x2295, 0x2295],
  [0x2299, 0x2299],
  [0x22a5, 0x22a5],
  [0x22bf, 0x22bf],
  [0x2312, 0x2312],
  [0x2460, 0x24e9],
  [0x24eb, 0x254b],
  [0x2550, 0x2573],
  [0x2580, 0x258f],
  [0x2592, 0x2595],
  [0x25a0, 0x25a1],
  [0x25a3, 0x25a5],
  [0x25a8, 0x25a9],
  [0x25b2, 0x25b3],
  [0x25b6, 0x25b7],
  [0x25bc, 0x25bd],
  [0x25c0, 0x25c1],
  [0x25c6, 0x25c8],
  [0x25cb, 0x25cb],
  [0x25ce, 0x25d1],
  [0x25e2, 0x25e5],
  [0x25ef, 0x25ef],
  [0x2605, 0x2606],
  [0x2609, 0x2609],
  [0x260f, 0x2610],
  [0x261c, 0x261e],
  [0x2640, 0x2640],
  [0x2642, 0x2642],
  [0x2660, 0x2661],
  [0x2663, 0x2665],
  [0x2667, 0x266a],
  [0x266c, 0x266d],
  [0x266f, 0x266f],
  [0x269e, 0x269f],
  [0x26bf, 0x26bf],
  [0x26c6, 0x26c6],
  [0x26cd, 0x26cd],
  [0x26e0, 0x26e0],
  [0x26e8, 0x26e8],
  [0x26fa, 0x26fa],
  [0x273d, 0x273d],
  [0x2776, 0x277f],
  [0x2b56, 0x2b59],
  [0x3248, 0x324f],
  [0xe000, 0xf8ff],
  [0xfffd, 0xfffd],
]

function isAmbiguousWideCodePoint(code: number): boolean {
  for (const [start, end] of AMBIGUOUS_WIDE_RANGES) {
    if (code < start) return false
    if (code <= end) return true
  }
  return false
}

function isZeroWidthCodePoint(char: string, code: number): boolean {
  if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true
  if (BIDI_CONTROL_TEST.test(char)) return true
  if (
    code === 0x00ad ||
    code === 0x200b ||
    code === 0x200c ||
    code === 0x200d ||
    code === 0x2060 ||
    code === 0xfeff
  ) {
    return true
  }
  if (code >= 0xfe00 && code <= 0xfe0f) return true
  if (code >= 0xe0100 && code <= 0xe01ef) return true
  return ZERO_WIDTH_CATEGORY_TEST.test(char)
}

export interface CellWidthOptions {
  /** East Asian Ambiguous 字符记 2 列（CJK 区域终端）。 */
  ambiguousWide?: boolean
}

/** 制表符与框线/制表字符：表格对齐的几何基元，任何宽度模式下都固定按 1 列算。 */
function isFixedSingleWidthCodePoint(code: number): boolean {
  return code === 0x09 || (code >= 0x2500 && code <= 0x257f)
}

/**
 * BiDi 友好的列宽：控制符/BiDi 控制符/组合附加符/零宽字符记 0，CJK/全角/emoji 记
 * 2，EAW=Ambiguous 在 `ambiguousWide` 开启时记 2，其余记 1。制表符与框线字符
 * （U+2500–U+257F）固定 1 列（即使显式开了 ambiguousWide，表格框线也不能变宽）。
 * 输入多码点时逐码点求和。
 */
export function cellWidth(char: string, options: CellWidthOptions = {}): number {
  if (typeof char !== 'string' || char === '') return 0
  const ambiguousWide = options.ambiguousWide === true
  let width = 0
  for (const point of char) {
    const code = point.codePointAt(0) ?? 0
    if (isFixedSingleWidthCodePoint(code)) {
      width += 1
      continue
    }
    if (isZeroWidthCodePoint(point, code)) continue
    if (isWideCodePoint(code)) {
      width += 2
      continue
    }
    if (ambiguousWide && isAmbiguousWideCodePoint(code)) {
      width += 2
      continue
    }
    width += 1
  }
  return width
}

function measureText(text: string, ambiguousWide: boolean): number {
  let width = 0
  for (const point of text) width += cellWidth(point, { ambiguousWide })
  return width
}

function splitWordByCells(word: string, columns: number, ambiguousWide: boolean): string[] {
  const chunks: string[] = []
  let current = ''
  let width = 0
  for (const point of word) {
    const pointWidth = cellWidth(point, { ambiguousWide })
    if (width > 0 && width + pointWidth > columns) {
      chunks.push(current)
      current = ''
      width = 0
    }
    current += point
    width += pointWidth
  }
  if (current !== '' || chunks.length === 0) chunks.push(current)
  return chunks
}

function wrapLogicalLine(
  line: string,
  columns: number,
  ambiguousWide: boolean,
): string[] {
  if (line === '') return ['']
  if (measureText(line, ambiguousWide) <= columns) return [line]
  if (WHITESPACE_TOKEN.test(line)) return [line]

  const tokens = line.split(/([ \t]+)/).filter((part) => part !== '')
  const lines: string[] = []
  let current = ''
  let currentWidth = 0
  let pending = ''

  const startWithToken = (token: string, tokenWidth: number): void => {
    if (tokenWidth <= columns) {
      current = token
      currentWidth = tokenWidth
      return
    }
    const chunks = splitWordByCells(token, columns, ambiguousWide)
    for (let index = 0; index < chunks.length - 1; index += 1) {
      lines.push(chunks[index] ?? '')
    }
    current = chunks[chunks.length - 1] ?? ''
    currentWidth = measureText(current, ambiguousWide)
  }

  for (const token of tokens) {
    if (WHITESPACE_TOKEN.test(token)) {
      pending += token
      continue
    }
    const tokenWidth = measureText(token, ambiguousWide)
    const pendingWidth = measureText(pending, ambiguousWide)
    if (current === '') {
      if (pendingWidth + tokenWidth <= columns) {
        current = pending + token
        currentWidth = pendingWidth + tokenWidth
        pending = ''
        continue
      }
      pending = ''
      startWithToken(token, tokenWidth)
      continue
    }
    if (currentWidth + pendingWidth + tokenWidth <= columns) {
      current += pending + token
      currentWidth += pendingWidth + tokenWidth
      pending = ''
      continue
    }
    pending = ''
    lines.push(current)
    current = ''
    currentWidth = 0
    startWithToken(token, tokenWidth)
  }
  if (current !== '' || lines.length === 0) lines.push(current)
  return lines
}

export interface WrapBidiTextOptions {
  /** East Asian Ambiguous 字符记 2 列。 */
  ambiguousWide?: boolean
  /** 对每个含 RTL 字符的输出行包 FSI/PDI（默认 false）。 */
  isolate?: boolean
}

/**
 * 按逻辑顺序折行（不重排、不反转 RTL），保留原有换行；按空白断点换行，宽字符
 * （CJK）可在字符间断开，超长词按列宽硬切；折行处空白丢弃。`columns <= 0` 或非有限
 * 数时原样返回。
 */
export function wrapBidiText(
  text: string,
  columns: number,
  options: WrapBidiTextOptions = {},
): string {
  if (typeof text !== 'string' || text === '') return ''
  if (typeof columns !== 'number' || !Number.isFinite(columns) || Math.floor(columns) <= 0) {
    return text
  }
  const width = Math.floor(columns)
  const ambiguousWide = options.ambiguousWide === true
  const sourceLines = text.replace(/\r\n?/g, '\n').split('\n')
  const wrapped: string[] = []
  for (const line of sourceLines) {
    const pieces = wrapLogicalLine(line, width, ambiguousWide)
    for (const piece of pieces) {
      wrapped.push(
        options.isolate === true && piece !== '' && hasRtlChars(piece)
          ? isolateRtl(piece)
          : piece,
      )
    }
  }
  return wrapped.join('\n')
}
