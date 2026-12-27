/**
 * 转录搜索（P1 C4 的纯逻辑层）：在 `entry-visual-lines` 铺出的可见行里做增量子串匹配，
 * 与渲染/刻度栏/选区共用同一份行文本口径。
 *
 * 匹配 `col` 是该视觉行内的 UTF-16 字符下标（不是显示列）；渲染层按 span 文本切片高亮，
 * 点击/滚动映射再用 `displayWidth` 换算到显示列。查询为空返回空表；大小写默认不敏感。
 *
 * @module dsc-tui/app/transcript-search
 */
import type { TranscriptEntry } from '@pneuma/runtime/contract.js'
import { displayWidth } from './display-width.js'
import {
  transcriptVisualLines,
  type EntryVisualOptions,
  type VisualLine,
} from './entry-visual-lines.js'

export interface SearchMatch {
  entryId: number
  /** 条目内 0 基视觉行号。 */
  line: number
  /** 行内 UTF-16 起始下标。 */
  col: number
  /** 匹配长度（UTF-16）。 */
  length: number
  /** 该视觉行完整文字（footer 预览用）。 */
  text: string
}

/** 在一组视觉行里找全部不重叠匹配。 */
export function searchVisualLines(
  lines: readonly VisualLine[],
  query: string,
  caseSensitive = false,
): SearchMatch[] {
  const needle = query.trim()
  if (needle === '') return []
  const hay = caseSensitive ? needle : needle.toLowerCase()
  const matches: SearchMatch[] = []
  for (const line of lines) {
    const text = caseSensitive ? line.text : line.text.toLowerCase()
    if (text.length < hay.length) continue
    let from = 0
    while (from <= text.length - hay.length) {
      const at = text.indexOf(hay, from)
      if (at === -1) break
      matches.push({
        entryId: line.entryId,
        line: line.line,
        col: at,
        length: needle.length,
        text: line.text,
      })
      from = at + Math.max(1, hay.length)
    }
  }
  return matches
}

/** 直接对条目表搜索（按给定宽度折行后的可见文本）。 */
export function searchTranscript(
  entries: readonly TranscriptEntry[],
  query: string,
  options: EntryVisualOptions & {
    thinkingOverrides?: ReadonlyMap<number, boolean>
    toolOverrides?: ReadonlyMap<number, boolean>
    toolDefaultOpen?: boolean
    showAffordance?: boolean
    caseSensitive?: boolean
  },
): SearchMatch[] {
  const lines = transcriptVisualLines(entries, options)
  return searchVisualLines(lines, query, options.caseSensitive === true)
}

/** 搜索光标移动（n/N / Enter）：循环或夹住。 */
export function stepMatch(current: number, total: number, direction: 1 | -1, wrap = true): number {
  if (total <= 0) return -1
  if (current < 0) return direction === 1 ? 0 : total - 1
  const next = current + direction
  if (wrap) return ((next % total) + total) % total
  return Math.max(0, Math.min(total - 1, next))
}

/**
 * 把匹配高亮区（UTF-16 起止）换算成显示列区间（供选区/点击判断；OSC 8 不参与宽度）。
 * 返回 [startCol, endCol)。
 */
export function matchDisplayColumns(line: string, col: number, length: number): [number, number] {
  let startCol = 0
  let endCol = 0
  for (let index = 0; index < line.length; ) {
    const code = line.codePointAt(index) ?? 0
    const char = String.fromCodePoint(code)
    const width = displayWidth(char)
    if (index < col) startCol += width
    if (index < col + length) endCol += width
    index += char.length
  }
  return [startCol, Math.max(startCol, endCol)]
}
