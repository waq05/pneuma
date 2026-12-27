import { cellWidth } from './text-direction.js'

/**
 * 终端显示宽度（全仓库唯一一份）。
 *
 * 为什么单独一个模块：`displayWidth` + `isWideCodePoint` 此前在
 * `src/packages/tui/app/click.ts` 与 `src/packages/tui/app/markdown.ts` 各写一遍（后者注释说是「避免互相 import 循环」，实际是避免让
 * 纯文本模块拖进 React/ink）。抽成第三个无依赖模块，两边都引，谁也不欠谁。
 *
 * 口径（F-50）：**先按字素（grapheme cluster）切，再算每个字素的终端列宽**。
 * - CJK / 全角 / 常用 emoji 记 2 列；
 * - emoji 组合序列（ZWJ 家庭、肤色修饰、VS16、keycap、旗帜）整体记 2 列；
 * - 组合附加符（`e` + U+0301、`か` + U+3099）不重复计数：`é` = 1、`が` = 2；
 *   纯组合标记 / 控制符 / 零宽字符记 0；
 * - `\t` 按终端制表位推进：`8 - col % 8`（依赖起始列，第二个参数 `startColumn`；
 *   折行 / 光标列等调用点传当前行已占列数）；
 * - EAW=Ambiguous 字符在 `setAmbiguousWidthMode(true)` 时由 `cellWidth` 口径记 2 列，
 *   框线 / 制表符保持固定 1 列（与 F-09 的 `text-direction.cellWidth` 一致）。
 *
 * 表格列宽、点击命中区、换行计算必须与渲染同源，否则终端里对不齐。
 *
 * @module dsc-tui/app/display-width
 */

/** 与终端一致的显示宽度：CJK/全角/emoji 记 2 列，其余记 1 列。 */
let ambiguousWide = false

/** 运行期配置 East Asian Ambiguous 宽度（`NUMA_AMBIGUOUS_WIDTH` 等；缺省 false 保持旧口径）。 */
export function setAmbiguousWidthMode(enabled: boolean): void {
  ambiguousWide = enabled === true
}

const TAB_SIZE = 8

/** 需要按字素簇（而不是逐码点）处理的字符：控制符 / 制表 / 组合标记 / ZWJ / VS / keycap / emoji。 */
const NEEDS_GRAPHEME_RE =
  /[\u0000-\u001f\u007f-\u009f\u200b-\u200d\u202a-\u202e\u2060-\u206f\ufe00-\ufe0f\u20e3\u3099\u309a\p{M}\p{Cf}\p{Extended_Pictographic}\u{1f1e6}-\u{1f1ff}\u{1f3fb}-\u{1f3ff}]/u

const EXTENDED_PICTOGRAPHIC_RE = /\p{Extended_Pictographic}/u
const EMOJI_PRESENTATION_CHAR_RE = /^(?:\p{Emoji_Presentation}|\p{Regional_Indicator})$/u
const EMOJI_VS16_RE = /^\p{Emoji}\uFE0F/u
const KEYCAP_RE = /\u20e3/u
const REGIONAL_PAIR_RE = /^\p{Regional_Indicator}{2}$/u
const ZERO_WIDTH_CATEGORY_RE = /^(?:\p{Mark}|\p{Cf})$/u

let cachedSegmenter: Intl.Segmenter | null | undefined

function getSegmenter(): Intl.Segmenter | null {
  if (cachedSegmenter !== undefined) return cachedSegmenter
  try {
    cachedSegmenter =
      typeof Intl.Segmenter === 'function'
        ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
        : null
  } catch {
    cachedSegmenter = null
  }
  return cachedSegmenter
}

/** 字素宽缓存（字符串 → 列宽）：emoji 组合 / 组合字符重复计算太贵。 */
const graphemeWidthCache = new Map<string, number>()
const MAX_GRAPHEME_CACHE = 4096

function isZeroWidthSingle(char: string, code: number): boolean {
  if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true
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
  return ZERO_WIDTH_CATEGORY_RE.test(char)
}

function singleCodePointWidth(char: string, code: number, allowAmbiguous: boolean): number {
  if (code === 0x09) return 0 // 调用方按起始列处理制表符
  if (isZeroWidthSingle(char, code)) return 0
  // 框线 / 制表字符是表格几何基元，任何宽度模式下固定 1 列（与 cellWidth 同一条规矩）。
  if (code >= 0x2500 && code <= 0x257f) return 1
  if (allowAmbiguous) return cellWidth(char, { ambiguousWide: true })
  if (EMOJI_PRESENTATION_CHAR_RE.test(char) || isWideCodePoint(code)) return 2
  return 1
}

function graphemeClusterWidth(grapheme: string, allowAmbiguous: boolean): number {
  if (grapheme === '') return 0
  if (grapheme === '\t') return 0
  let firstChar = ''
  let codePoints = 0
  for (const char of grapheme) {
    if (codePoints === 0) firstChar = char
    codePoints += 1
    if (codePoints > 1) break
  }
  if (codePoints <= 1) {
    const code = firstChar.codePointAt(0) ?? 0
    return singleCodePointWidth(firstChar, code, allowAmbiguous)
  }
  // 多码点字素：emoji 序列整体按 2 列（ZWJ 家庭 / 肤色 / VS16 / keycap / 旗帜）。
  if (
    EXTENDED_PICTOGRAPHIC_RE.test(grapheme) ||
    KEYCAP_RE.test(grapheme) ||
    EMOJI_VS16_RE.test(grapheme) ||
    REGIONAL_PAIR_RE.test(grapheme)
  ) {
    return 2
  }
  if (allowAmbiguous) return cellWidth(grapheme, { ambiguousWide: true })
  let width = 0
  for (const char of grapheme) {
    const code = char.codePointAt(0) ?? 0
    width += singleCodePointWidth(char, code, false)
  }
  return width
}

function cachedGraphemeWidth(grapheme: string, allowAmbiguous: boolean): number {
  const key = allowAmbiguous ? `a:${grapheme}` : `n:${grapheme}`
  const cached = graphemeWidthCache.get(key)
  if (cached !== undefined) return cached
  const width = graphemeClusterWidth(grapheme, allowAmbiguous)
  if (graphemeWidthCache.size >= MAX_GRAPHEME_CACHE) graphemeWidthCache.clear()
  graphemeWidthCache.set(key, width)
  return width
}

/**
 * 终端显示列宽；`startColumn` 是这段文本起始处的列号（0 基），只影响 `\t`
 * 的推进（`8 - col % 8`）。返回的是文本自身占用的列数（不是结束列）。
 */
export function displayWidth(text: string, startColumn = 0): number {
  if (typeof text !== 'string' || text === '') return 0
  const start =
    typeof startColumn === 'number' && Number.isFinite(startColumn)
      ? Math.max(0, Math.trunc(startColumn))
      : 0
  // 快路径：没有组合 / 控制 / emoji / 制表符时，逐码点与逐字素等价。
  if (!NEEDS_GRAPHEME_RE.test(text)) {
    if (ambiguousWide) return cellWidth(text, { ambiguousWide: true })
    let width = 0
    for (const char of text) {
      const code = char.codePointAt(0) ?? 0
      width += EMOJI_PRESENTATION_CHAR_RE.test(char) || isWideCodePoint(code) ? 2 : 1
    }
    return width
  }
  let column = start
  const segmenter = getSegmenter()
  if (segmenter !== null) {
    for (const part of segmenter.segment(text)) {
      const segment = part.segment
      if (segment === '') continue
      if (segment === '\t') {
        column += TAB_SIZE - (column % TAB_SIZE)
        continue
      }
      column += cachedGraphemeWidth(segment, ambiguousWide)
    }
  } else {
    for (const char of text) {
      if (char === '\t') {
        column += TAB_SIZE - (column % TAB_SIZE)
        continue
      }
      column += cachedGraphemeWidth(char, ambiguousWide)
    }
  }
  return column - start
}

/** 按字素切分（供需要逐簇截断的调用点复用同一套 Segmenter 口径）。 */
export function splitDisplayGraphemes(text: string): string[] {
  if (typeof text !== 'string' || text === '') return []
  const segmenter = getSegmenter()
  if (segmenter !== null) {
    const out: string[] = []
    for (const part of segmenter.segment(text)) {
      if (part.segment !== '') out.push(part.segment)
    }
    return out
  }
  return Array.from(text)
}

/** 码位属不属于「双宽」区间。 */
export function isWideCodePoint(code: number): boolean {
  return (
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2e80 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe4f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x1f300 && code <= 0x1faff) ||
    (code >= 0x20000 && code <= 0x3fffd)
  )
}
