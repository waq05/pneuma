/**
 * 会话选择器右侧转录预览的数据整形（H / E9）：把 `peekTranscript` 的条目投影成
 * 可直接塞进预览栏的纯文本行，并按页码切页（`SessionPicker` 的 `previewLoader` 用）。
 *
 * 预览只是帮助辨认会话，不做 Markdown 布局（宽度随双栏变化，重排成本高）；每条条目
 * 压成一到两行摘要，超长行截断，并设总行上限防超大会话拖慢选择器。
 *
 * @module dsc-tui/app/session-preview
 */
import type { TranscriptEntry } from '@pneuma/runtime/contract.js'
import { displayTextOf } from './error-humanize.js'

/** 每页预览行数。 */
export const SESSION_PREVIEW_PAGE_SIZE = 40
/** 预览总行上限（超出截断）。 */
export const SESSION_PREVIEW_MAX_LINES = 4000
/** 单行预览最大字符数。 */
export const SESSION_PREVIEW_LINE_MAX = 180

function clip(text: string, max = SESSION_PREVIEW_LINE_MAX): string {
  const oneLine = text.replace(/\s+/g, ' ').trim()
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine
}

/** 把转录条目列表投影成预览行（纯函数）。 */
export function previewLinesOfEntries(entries: readonly TranscriptEntry[]): string[] {
  const out: string[] = []
  const push = (line: string): boolean => {
    out.push(clip(line))
    return out.length >= SESSION_PREVIEW_MAX_LINES
  }
  for (const entry of entries) {
    if (out.length >= SESSION_PREVIEW_MAX_LINES) break
    switch (entry.kind) {
      case 'user':
        if (entry.text !== '' || (entry.images?.length ?? 0) > 0) {
          push(`❯ ${entry.text}${entry.images !== undefined && entry.images.length > 0 ? ` [图 ${entry.images.length}]` : ''}`)
        }
        break
      case 'thinking':
        push(`⚓ 思考 ${entry.text}`)
        break
      case 'text':
        for (const line of entry.text.split('\n')) {
          if (push(line)) break
        }
        break
      case 'tool':
        push(`⚙ ${entry.call.name} · ${entry.call.status}${entry.call.resultText !== undefined && entry.call.resultText !== '' ? ` · ${entry.call.resultText}` : ''}`)
        break
      case 'plan':
        push(`📋 计划 ${entry.plan.title} · ${entry.plan.decision}`)
        break
      case 'system':
        push(`ⓘ ${displayTextOf(entry)}`)
        break
      case 'turn-end':
        push(entry.reason === 'error' ? '✗ 回合失败' : '⏹ 已停止')
        break
      case 'changes':
        push(`✎ ${entry.file.path} +${entry.file.added} −${entry.file.removed}`)
        break
      case 'turnDiff':
        push(`✎ 本轮改动 ${entry.files.length} 个文件`)
        break
      case 'turn-max-tokens':
        push('⚠ 输出达到长度上限')
        break
      case 'model-retry':
        push(`↻ 重试：${entry.text}`)
        break
      default:
        break
    }
    if (entry.kind !== 'text' && out.length > 0 && out[out.length - 1] === '') out.pop()
  }
  return out
}

/** 取预览第 page 页（0 基）与是否还有下一页。 */
export function previewPageOfEntries(
  entries: readonly TranscriptEntry[],
  page: number,
  pageSize = SESSION_PREVIEW_PAGE_SIZE,
): { lines: string[]; hasMore: boolean } {
  const safePage = Math.max(0, Math.floor(Number.isFinite(page) ? page : 0))
  const size = Math.max(1, Math.floor(pageSize))
  const all = previewLinesOfEntries(entries)
  const start = safePage * size
  const end = start + size
  return { lines: all.slice(start, end), hasMore: end < all.length }
}
