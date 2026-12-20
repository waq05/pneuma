/**
 * 工作树管理浮层（H5）：列出一个源仓库下由 numa 管理的工作树，支持进入其会话、
 * 删除（无会话占用才允许）、显示脏状态/缺失/已用会话数。
 *
 * 组件本身纯展示（焦点与确认状态由 App 持有，与 SessionPicker 同款），键盘也在 App；
 * 列表行与屏幕行 1:1（恒定帧），鼠标行号可直接映射下标。
 *
 * @module dsc-tui/app/WorktreeOverlay
 */
import { useRef } from 'react'
import { Box, Text } from 'ink'
import type { DOMElement } from 'ink'
import type { JSX } from 'react'
import type { ManagedWorktreeView } from '@pneuma/runtime/contract.js'
import { PickerFrame } from './PickerFrame.js'
import { measuredSpan, useClickRegion, type RegisterClick } from './click.js'
import { BORDER, MARK, PAD, STATUS_COLOR, TEXT } from './theme.js'

/** 工作树行摘要（纯函数，测试与渲染共用）。 */
export function worktreeRowText(row: ManagedWorktreeView): string {
  const branch = row.branch ?? `detached@${row.head === '' ? '?' : row.head}`
  const tags: string[] = []
  if (row.dirty) tags.push('有改动')
  if (row.missing) tags.push('目录缺失')
  if (row.sourceMissing) tags.push('源仓库不存在')
  if (row.sessions.length > 0) tags.push(`${row.sessions.length} 个会话`)
  const suffix = tags.length === 0 ? '' : ` · ${tags.join(' · ')}`
  return `${row.name} [${branch}]${suffix} · ${row.bucket}`
}

/** 是否允许删除 / 清记录：有会话占用时不允许；目录已缺失也允许清失效登记。 */
export function worktreeDeleteAllowed(row: ManagedWorktreeView): boolean {
  return row.sessions.length === 0
}

/** 删除确认提示文案。 */
export function worktreeDeleteConfirmText(row: ManagedWorktreeView): string {
  if (row.missing && !row.sourceMissing) {
    return `移除工作树 ${row.name}（${row.path}）的失效记录？按 y 确认，Esc 取消`
  }
  if (row.sourceMissing) {
    return `删除工作树 ${row.name}（${row.path}）？源仓库已不存在，无法检查未提交改动，删除后不能恢复。按 y 确认，Esc 取消`
  }
  const extras: string[] = []
  if (row.dirty) extras.push('未提交改动')
  return `删除工作树 ${row.name}（${row.path}）${extras.length > 0 ? `，将丢弃${extras.join('、')}` : ''}？按 y 确认，Esc 取消`
}

/** 当前焦点夹界（列表长度为 0 时归 0，避免 -1 索引脏状态）。 */
export function clampWorktreeIndex(index: number, total: number): number {
  if (total <= 0) return 0
  return Math.max(0, Math.min(total - 1, index))
}

/** 可见切片区间（0 基半开区间）：焦点居中但始终让出完整视口，短列表显示全部。 */
export interface WorktreeVisibleRange {
  readonly start: number
  readonly end: number
}

export function worktreeVisibleRange(
  total: number,
  index: number,
  viewportLines?: number,
): WorktreeVisibleRange {
  const count = Number.isFinite(total) ? Math.max(0, Math.floor(total)) : 0
  if (viewportLines === undefined || !Number.isFinite(viewportLines) || viewportLines <= 0) {
    return { start: 0, end: count }
  }
  const window = Math.max(1, Math.floor(viewportLines))
  const safe = clampWorktreeIndex(index, count)
  const start = Math.max(0, Math.min(safe - Math.floor(window / 2), count - window))
  return { start, end: Math.min(count, start + window) }
}

export function WorktreeOverlay({
  repo,
  rows,
  index,
  loading = false,
  error = null,
  confirmRemove = null,
  viewportLines,
  onRowClick,
  registerClick,
}: {
  repo: string
  rows: readonly ManagedWorktreeView[]
  index: number
  loading?: boolean
  error?: string | null
  /** 正在确认删除的工作树路径；有值时底部显示确认提示。 */
  confirmRemove?: string | null
  /** 可用列表行数（App 按帧几何算；省略 = 全部）。 */
  viewportLines?: number
  /** 鼠标点中某工作树行时派发（index 为 rows 下标）。 */
  onRowClick?: (index: number) => void
  registerClick?: RegisterClick
}): JSX.Element {
  const safe = clampWorktreeIndex(index, rows.length)
  const range = worktreeVisibleRange(rows.length, index, viewportLines)
  const visibleRows = rows.slice(range.start, range.end)
  const listRef = useRef<DOMElement | null>(null)
  useClickRegion(
    listRef,
    registerClick,
    onRowClick === undefined
      ? undefined
      : (col, row, top, height) => {
          if (row < top || row >= top + height) return false
          const position = range.start + (row - top)
          if (position < range.start || position >= range.end) return false
          const span = measuredSpan(listRef.current)
          if (span === null || col < span.left || col >= span.left + span.width) return false
          onRowClick(position)
          return true
        },
  )
  const confirming = confirmRemove === null ? null : rows.find((row) => row.path === confirmRemove) ?? null
  return (
    <PickerFrame>
      <Text {...TEXT.label} color={BORDER.active} wrap="truncate-end">
        工作树 · {repo || '(当前目录)'}（{rows.length} 个）
      </Text>
      {loading && rows.length === 0 ? (
        <Text {...TEXT.secondary}>正在读取工作树…</Text>
      ) : error !== null && error !== '' ? (
        <Text {...TEXT.label} color={STATUS_COLOR.failed} wrap="truncate-end">
          {error}
        </Text>
      ) : rows.length === 0 ? (
        <Text {...TEXT.secondary} wrap="truncate-end">
          还没有由 numa 管理的工作树（/worktree new [ref] [任务] 可新建）。
        </Text>
      ) : null}
      <Box ref={listRef} flexDirection="column">
        {visibleRows.map((row, offset) => {
          const position = range.start + offset
          const selected = position === safe
          return (
            <Text key={row.path} wrap="truncate-end">
              <Text color={selected ? BORDER.active : undefined}>{selected ? MARK.selected : MARK.idle}</Text>
              <Text {...TEXT.body}> {worktreeRowText(row)}</Text>
            </Text>
          )
        })}
      </Box>
      {confirming !== null ? (
        <Box paddingX={PAD.inline}>
          <Text {...TEXT.label} color={STATUS_COLOR.waiting} wrap="truncate-end">
            {worktreeDeleteConfirmText(confirming)}
          </Text>
        </Box>
      ) : (
        <Text {...TEXT.secondary} wrap="truncate-end">
          ↑↓ 选择 · Enter 打开其会话 · d 删除（无会话占用） · Esc 关闭
        </Text>
      )}
    </PickerFrame>
  )
}
