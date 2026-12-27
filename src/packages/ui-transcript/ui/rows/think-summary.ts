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

/**
 * 行首可能是堆叠的引用 / 标题 / 列表记号（`> ## - foo`），逐层剥掉。
 *
 * 标题与引用都**要求后面有空格**（F-48 B2-6）：`#include <stdio.h>`、`#1 问题`、`>5 个`
 * 不是 markdown 记号，是代码或数量比较；旧正则 `^#{1,6}\s*` / `^>\s*` 会把它们剥掉。
 */
const LEADING_MARKERS: readonly RegExp[] = [
  /^#{1,6}(?:\s+|$)/u,
  /^>\s+/u,
  /^[-*+]\s+/u,
  /^\d+[.)]\s+/u,
  /^\d+、\s*/u,
]

/** 行内代码段：清理都跳过它，免得 `` `__init__` `` / `` `**x**` `` 被当 markdown 记号剥掉。 */
const CODE_SPAN = /`[^`]*`/gu
/** 代码段占位符（清理完再还原）。 */
const CODE_SLOT = /\u0000(\d+)\u0000/gu

/**
 * 把一行 markdown 摘成可读文字：
 *   - 逐层去掉行首 `#` 标题、`>` 引用、`-`/`*`/`+` 列表、`1.`/`1)`/`1、` 序号；
 *   - 只去掉**成对**的加粗记号 `**…**` / `__…__`（注释里的 `#include`、代码里的
 *     `__init__` 这类不能撕坏）；
 *   - 行内代码段整体保留（`` `#include <stdio.h>` `` 原样显示）。
 */
export function cleanSummaryLine(line: string): string {
  const codes: string[] = []
  let value = line.trimStart().replace(CODE_SPAN, (span) => {
    codes.push(span)
    return `\u0000${String(codes.length - 1)}\u0000`
  })
  for (;;) {
    let next = value
    for (const marker of LEADING_MARKERS) next = next.replace(marker, '').trimStart()
    if (next === value) break
    value = next
  }
  value = value
    .replace(/\*\*([^*]+)\*\*/gu, '$1')
    // 成对 `__…__` 才算加粗；但 `__init__` 这类「整段是标识符」的内容不是加粗，保留原样
    //（否则 Python 双下划线名会被撕成 init，F-48 B2-6）。
    .replace(/__([^_]+?)__/gu, (match: string, content: string) =>
      /^[A-Za-z_][A-Za-z0-9_]*$/.test(content) ? match : content)
    .trim()
  return value.replace(CODE_SLOT, (_, index: string) => codes[Number(index)] ?? '')
}

/** 模块级字素切分单例（Intl.Segmenter 构造一次复用，不按帧新建；缺席退成码点数组）。 */
type SegmenterCtor = new (locales?: string, options?: { granularity: string }) => {
  segment(input: string): Iterable<{ segment: string }>
}
const SegmenterImpl = (Intl as unknown as { Segmenter?: SegmenterCtor }).Segmenter
const GRAPHEME_SEGMENTER = typeof SegmenterImpl === 'function'
  ? new SegmenterImpl(undefined, { granularity: 'grapheme' })
  : null

/** 按字素切（复用模块级 Segmenter 单例，没有退成码点数组）；截断时按段边界切。 */
function splitGraphemes(text: string): string[] {
  if (GRAPHEME_SEGMENTER !== null) {
    const segments: string[] = []
    for (const part of GRAPHEME_SEGMENTER.segment(text)) segments.push(part.segment)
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
