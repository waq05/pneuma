/**
 * 思考行折叠摘要的纯文本规则：取哪一段、去掉哪些 markdown 行首标记、截多长。
 *
 * 2026-12-20 用户反馈（图3）：折叠态「思考 · 摘要」要像模型输出一样逐字流式展示，
 * 且 `## 4 步骤` 这种原始 markdown 记号要清掉。规则全在这里，React 只负责渲染：
 *
 *   - **直播中**取「当前正在写的那段」的首行（该段还空时回落最新写完段的首行）——
 *     原来要求段落里已经出现换行才显示，整句在换行那一拍整段跳出；现在第一行边写边出，
 *     逐字平滑交给 {@link ./stream-reveal}；
 *   - **定稿后**仍取全文首行；清理行首 `#` / `>` / 列表符 / 数字序号与 `**` / `__`。
 *
 * 纯函数、零依赖，`think-row.spec.tsx` 直接逐条钉。
 *
 * @module dsc-ui-transcript/ui/rows/think-summary
 */

/** 摘要最多留几个字素簇（按字素切，别把代理对 / emoji 组合劈成半个字）。 */
const MAX_SUMMARY_CHARS = 80

/** 段落分隔：一行里只有空白（或空行）的一行。 */
const PARAGRAPH_SEPARATOR = /\r?\n(?:[\t ]*\r?\n)+/

/** 首行：到第一个换行为止（没有换行就是整段）。 */
function firstLineOf(text: string): string {
  const newline = text.search(/\r?\n/)
  return newline === -1 ? text : text.slice(0, newline)
}

/** 行首可能是堆叠的引用 / 标题 / 列表记号（`> ## - foo`），逐层剥掉。 */
const LEADING_MARKERS: readonly RegExp[] = [
  /^#{1,6}\s*/u,
  /^>\s*/u,
  /^[-*+]\s+/u,
  /^\d+[.)]\s+/u,
  /^\d+、\s*/u,
]

/**
 * 把一行 markdown 摘成可读文字：
 *   - 逐层去掉行首 `#` 标题、`>` 引用、`-`/`*`/`+` 列表、`1.`/`1)`/`1、` 序号；
 *   - 去掉行内加粗记号 `**` / `__`（与旧版 `.replaceAll('**', '')` 同口径，另补 `__`）；
 *   - 其余文字保持原样（不吞下标 / 代码等有信息量的内容）。
 */
export function cleanSummaryLine(line: string): string {
  let value = line.trimStart()
  for (;;) {
    let next = value
    for (const marker of LEADING_MARKERS) next = next.replace(marker, '').trimStart()
    if (next === value) break
    value = next
  }
  return value.replace(/\*\*|__/gu, '').trim()
}

/** 按字素切（有 Intl.Segmenter 用它，没有退成码点数组）；截断时按段边界切。 */
function splitGraphemes(text: string): string[] {
  const Segmenter = (Intl as unknown as { Segmenter?: new (locales?: string, options?: { granularity: string }) => { segment(input: string): Iterable<{ segment: string }> } }).Segmenter
  if (typeof Segmenter === 'function') {
    const segments: string[] = []
    for (const part of new Segmenter(undefined, { granularity: 'grapheme' }).segment(text)) segments.push(part.segment)
    return segments
  }
  return Array.from(text)
}

/** 摘要收到单行能显示的长度：截断后补省略号（多出来的字本来就看不见）。 */
export function clipSummary(text: string): string {
  const chars = splitGraphemes(text)
  return chars.length > MAX_SUMMARY_CHARS ? `${chars.slice(0, MAX_SUMMARY_CHARS).join('')}…` : text
}

/**
 * 思考行的摘要原文（未截断）：
 *   - `live`：最新一段（正在写的那段）的首行，空了才回落到前面最新写完段的首行；
 *   - 非 `live`：全文首行。
 * 两路都过 {@link cleanSummaryLine} 清掉 markdown 记号。
 */
export function summaryText(text: string, live: boolean): string {
  if (!live) return cleanSummaryLine(firstLineOf(text))
  const paragraphs = text.split(PARAGRAPH_SEPARATOR)
  const current = paragraphs[paragraphs.length - 1] ?? ''
  const currentFirst = cleanSummaryLine(firstLineOf(current))
  if (currentFirst !== '') return currentFirst
  for (let index = paragraphs.length - 2; index >= 0; index -= 1) {
    const candidate = cleanSummaryLine(firstLineOf(paragraphs[index] ?? ''))
    if (candidate !== '') return candidate
  }
  return ''
}

/**
 * 折叠摘要最终显示文本（已截断）。
 * @param text - 思考原文（可能还在流式增长）
 * @param live - 这一条还在直播
 */
export function summaryForRow(text: string, live: boolean): string {
  return clipSummary(summaryText(text, live))
}
