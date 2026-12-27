/**
 * 工作树管理浮层（H5）：列出一个源仓库下由 numa 管理的工作树，支持进入其会话、
 * 删除（与后端口径一致：空闲 / 干净可删，运行中 / 终端占用由后端拒绝）、显示三态改动
 * （有改动 / 干净 / 无法读取）与目录缺失 / 用到的会话数。
 *
 * 三态契约（F-12）：`dirty === null` = 目录还在但读不到改动（git status 失败/超时/源仓库
 * 缺失），不是干净、也不是目录缺失；`missing` 严格表示目录不存在；`activeSessionCount`
 * 是未归档会话数（旧宿主缺字段时按 `sessions.length` 兜底）。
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

/** 仍在占用（会挡删除）的未归档会话数；旧宿主没给 `activeSessionCount` 时保守按 sessions 总数。 */
export function worktreeActiveSessions(row: ManagedWorktreeView): number {
  if (typeof row.activeSessionCount === 'number' && Number.isFinite(row.activeSessionCount)) {
    return Math.max(0, Math.floor(row.activeSessionCount))
  }
  return row.sessions.length
}

/** 工作树行摘要（纯函数，测试与渲染共用）。 */
export function worktreeRowText(row: ManagedWorktreeView): string {
  const branch = row.branch ?? `detached@${row.head === '' ? '?' : row.head}`
  const tags: string[] = []
  if (row.dirty === true) tags.push('有改动')
  else if (row.dirty === null) tags.push('无法读取改动')
  if (row.missing) tags.push('目录缺失')
  if (row.sourceMissing) tags.push('源仓库不存在')
  if (row.sessions.length > 0) {
    const active = worktreeActiveSessions(row)
    tags.push(
      active === row.sessions.length
        ? `${row.sessions.length} 个会话`
        : `${row.sessions.length} 个会话（${active} 未归档）`,
    )
  }
  const suffix = tags.length === 0 ? '' : ` · ${tags.join(' · ')}`
  return `${row.name} [${branch}]${suffix} · ${row.bucket}`
}

/**
 * 是否允许发起删除 / 清记录。
 *
 * 与后端口径对齐（F-30）：空闲但有会话、甚至已归档会话都不挡删除——后端只在会话正在跑 /
 * 终端占用 / 源仓库缺失且还有未归档会话 / 有改动未确认时拒绝。这里只预先拦掉前端已知
 * 必被后端拒绝的「源仓库不存在 + 还有未归档会话」（旧宿主缺 activeSessionCount 时按
 * sessions 总数兜底）；其余交给确认流程与后端拒绝并上屏原因。
 */
export function worktreeDeleteAllowed(row: ManagedWorktreeView): boolean {
  if (row.sourceMissing && worktreeActiveSessions(row) > 0) return false
  return true
}

/** 删除是否需要带 `force: true`（有改动或读不到改动都要显式确认丢弃）。 */
export function worktreeDeleteNeedsForce(row: ManagedWorktreeView): boolean {
  return row.dirty === true || row.dirty === null
}

function sessionsNote(row: ManagedWorktreeView): string {
  if (row.sessions.length === 0) return ''
  return `关联的 ${row.sessions.length} 条会话会保留；工作树目录删除后，它们打开时会因目录不存在变为只读`
}

/** 删除确认提示文案（覆盖 dirty 三态 / missing / sourceMissing / 关联会话保留说明）。 */
export function worktreeDeleteConfirmText(row: ManagedWorktreeView): string {
  if (row.missing && !row.sourceMissing) {
    const note = sessionsNote(row)
    return `移除工作树 ${row.name}（${row.path}）的失效记录？目录已不存在，只会清掉登记${note === '' ? '' : `；${note}`}。按 y 确认，Esc 取消`
  }
  if (row.sourceMissing) {
    const note = sessionsNote(row)
    return `删除工作树 ${row.name}（${row.path}）？源仓库已不存在，无法检查未提交改动，删除后不能恢复${note === '' ? '' : `；${note}`}。按 y 确认，Esc 取消`
  }
  const parts: string[] = [`删除工作树 ${row.name}（${row.path}）`]
  if (row.dirty === true) parts.push('，将丢弃未提交改动')
  else if (row.dirty === null) parts.push('，读不到未提交改动（按未知改动处理，确认后强制删除）')
  const note = sessionsNote(row)
  if (note !== '') parts.push(`；${note}`)
  parts.push('？按 y 确认，Esc 取消')
  return parts.join('')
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
  notice = null,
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
  /** 浮层内提示（全局 notice 在浮层打开时被主界面盖住，这里单独露出）。 */
  notice?: string | null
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
    onRowClick === undefined || loading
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
      {loading ? (
        <Text {...TEXT.secondary} wrap="truncate-end">
          正在读取工作树…
        </Text>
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
        {loading
          ? null
          : visibleRows.map((row, offset) => {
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
      {notice !== null && notice !== '' ? (
        <Text {...TEXT.label} color={STATUS_COLOR.waiting}>
          {notice}
        </Text>
      ) : null}
      {confirming !== null ? (
        <Box paddingX={PAD.inline}>
          <Text {...TEXT.label} color={STATUS_COLOR.waiting} wrap="truncate-end">
            {worktreeDeleteConfirmText(confirming)}
          </Text>
        </Box>
      ) : (
        <Text {...TEXT.secondary} wrap="truncate-end">
          ↑↓ 选择 · Enter 打开其会话 · d 删除 · Esc 关闭
        </Text>
      )}
    </PickerFrame>
  )
}
