/**
 * 子代理总览浮层（0.6.57，/agents 打开）：按会话分组的名单——当前会话置顶（队友在前、
 * 后台会话在后），其他会话只列还在跑的队友与后台会话（跨重启残留的历史名册不再铺满
 * 整屏）。选中行 Enter / 点击进入它的转录浮层（只读 peek）。
 *
 * 整屏浮层与 SessionPicker 同款几何：恒定帧里 flexGrow 撑满，列表按选中项居中取窗
 * （App 把终端行数算成 viewportLines 传进来），溢出从底部裁掉。纯展示。
 *
 * @module dsc-tui/app/AgentsOverlay
 */
import { useMemo, useRef } from 'react'
import { Box, Text } from 'ink'
import type { DOMElement } from 'ink'
import type { JSX } from 'react'
import type { RuntimeSnapshot, SessionSummary, TeammateView } from '@pneuma/runtime/contract.js'
import { PickerFrame } from './PickerFrame.js'
import { measuredSpan, useClickRegion, type RegisterClick } from './click.js'
import { MARK, STATUS_COLOR, TEXT } from './theme.js'

/** 队友状态的词与颜色。 */
const TEAM_STATE: Record<TeammateView['state'], { text: string; color: string | undefined }> = {
  working: { text: '工作中', color: STATUS_COLOR.pending },
  idle: { text: '待命', color: STATUS_COLOR.done },
  stopped: { text: '已停止', color: undefined },
  failed: { text: '出错', color: STATUS_COLOR.failed },
}

/** 后台会话状态点的形状与颜色（与 StatusBar 同源；不互相 import 保持浮层自洽）。 */
const BACKGROUND_DOT: Record<RuntimeSnapshot['sessionStates'][string], { mark: string; color: string | undefined }> = {
  working: { mark: '◐', color: STATUS_COLOR.pending },
  'awaiting-approval': { mark: '⚠', color: STATUS_COLOR.waiting },
  'just-finished': { mark: '✓', color: STATUS_COLOR.done },
  // 跑挂的那一轮：叉号 + 失败色，和「跑完了」的形状不同，不用靠颜色猜。
  error: { mark: '✗', color: STATUS_COLOR.failed },
}

const BACKGROUND_STATE_TEXT: Record<RuntimeSnapshot['sessionStates'][string], string> = {
  working: '工作中',
  'awaiting-approval': '等待审批',
  'just-finished': '刚完成',
  error: '出错',
}

/** 浮层固定框架行数：上下边框 2 + 标题 1 + 底部提示（或传话输入）1。 */
export const AGENTS_OVERLAY_CHROME_ROWS = 4

/** 会话 jsonl 路径的短标识（文件名去后缀取前 8 位）。 */
const shortId = (sessionPath: string): string =>
  (sessionPath.split(/[\\/]/).pop() ?? sessionPath).replace(/\.jsonl$/, '').slice(0, 8)

/** 会话文件名的完整 uuid 部分（用来把 sessionId 与 jsonl 路径对上）。 */
const fileUuid = (sessionPath: string): string =>
  (sessionPath.split(/[\\/]/).pop() ?? sessionPath).replace(/\.jsonl$/, '')

export interface AgentRow {
  kind: 'teammate' | 'session'
  /** teammate 名 / 会话 jsonl 路径（打开转录的钥匙）。 */
  key: string
  file: string
  title: string
  detail: string
  stateText: string
  stateColor: string | undefined
  /** 所属会话分组键（当前会话 = `__current__`）。 */
  sessionKey: string
  /** 所属会话分组标题（当前会话 / 会话标题 / 短 id）。 */
  sessionLabel: string
}

/** 装配名单需要知道的「当前在看哪条会话」上下文。 */
export interface AgentRowContext {
  /** 当前会话 id（meta.id）。 */
  currentSessionId?: string
  /** 当前会话 jsonl 路径。 */
  currentSessionPath?: string
  /** 当前会话标题（没有就按当前会话 id 显示）。 */
  currentSessionTitle?: string
  /** 会话清单（把队友的 sessionId / 后台会话路径映射成标题与 cwd）。 */
  sessions?: readonly SessionSummary[]
}

function summaryLabel(summary: SessionSummary): string {
  if (summary.title !== undefined && summary.title !== '') return summary.title
  if (summary.cwd !== '') return summary.cwd
  return shortId(summary.id)
}

/**
 * 名单装配（App 与测试共用同一条规则，避免两处漂移）。
 *
 * 分组规则：
 * - 当前会话：列全部队友（working/idle/stopped/failed）；
 * - 其他会话：只列 working 的队友（正在跑才值得出现在总览里，跨重启残留的历史记录不铺开）；
 * - 后台会话：只列 working / awaiting-approval 状态的，且与队友行按文件路径去重；
 * - 没带 sessionId 的老名册记录按「其他会话（未标记来源）」归组，只在 working 时展示。
 */
export function buildAgentRows(
  teammates: TeammateView[],
  sessionStates: RuntimeSnapshot['sessionStates'],
  context: AgentRowContext = {},
): AgentRow[] {
  const currentId = context.currentSessionId ?? ''
  const currentPath = context.currentSessionPath ?? ''
  const hasCurrent = currentId !== '' || currentPath !== ''
  const summaries = context.sessions ?? []
  const byUuid = new Map<string, SessionSummary>()
  const byPath = new Map<string, SessionSummary>()
  for (const summary of summaries) {
    byPath.set(summary.id, summary)
    byUuid.set(fileUuid(summary.id), summary)
  }
  const currentKeys = new Set<string>()
  for (const value of [currentId, currentPath]) {
    if (value === '') continue
    currentKeys.add(value)
    currentKeys.add(fileUuid(value))
  }
  const matchesCurrent = (value: string | undefined): boolean => {
    if (value === undefined || value === '') return false
    return currentKeys.has(value) || currentKeys.has(fileUuid(value))
  }
  const currentSummary =
    byPath.get(currentPath) ?? (currentId === '' ? undefined : (byUuid.get(fileUuid(currentId)) ?? byPath.get(currentId)))
  const currentTitle =
    context.currentSessionTitle !== undefined && context.currentSessionTitle !== ''
      ? context.currentSessionTitle
      : currentSummary === undefined
        ? ''
        : summaryLabel(currentSummary)
  const currentLabel = currentTitle === '' ? '当前会话' : `当前会话 · ${currentTitle}`

  interface Group {
    key: string
    label: string
    current: boolean
    rows: AgentRow[]
  }
  const groups = new Map<string, Group>()
  const ensureGroup = (key: string, label: string, current: boolean): Group => {
    let group = groups.get(key)
    if (group === undefined) {
      group = { key, label, current, rows: [] }
      groups.set(key, group)
    }
    return group
  }
  const resolveGroup = (
    sessionRef: string | undefined,
  ): { key: string; label: string; current: boolean } => {
    if (sessionRef !== undefined && matchesCurrent(sessionRef)) {
      return { key: '__current__', label: currentLabel, current: true }
    }
    if (sessionRef === undefined || sessionRef === '') {
      return { key: '__unknown__', label: '其他会话（未标记来源）', current: false }
    }
    const summary = byUuid.get(fileUuid(sessionRef)) ?? byPath.get(sessionRef)
    if (summary !== undefined) {
      return { key: summary.id, label: `会话 · ${summaryLabel(summary)}`, current: false }
    }
    return { key: `sid:${sessionRef}`, label: `会话 · ${shortId(sessionRef)}`, current: false }
  }

  for (const mate of teammates) {
    const inCurrent = hasCurrent && matchesCurrent(mate.sessionId)
    // 没有当前会话上下文（老的直接调用）保持旧行为：全部列出。
    if (hasCurrent && !inCurrent && mate.state !== 'working') continue
    const groupInfo = resolveGroup(mate.sessionId)
    const group = ensureGroup(groupInfo.key, groupInfo.label, groupInfo.current)
    const state = TEAM_STATE[mate.state]
    group.rows.push({
      kind: 'teammate',
      key: mate.name,
      file: mate.file,
      title: `${mate.name}（${mate.role}）`,
      detail: mate.task === '' ? `第 ${mate.rounds} 轮` : `${mate.task} · 第 ${mate.rounds} 轮`,
      stateText: state.text,
      stateColor: state.color,
      sessionKey: groupInfo.key,
      sessionLabel: groupInfo.label,
    })
  }

  const teammateFiles = new Set(teammates.map((mate) => mate.file))
  for (const [sessionPath, state] of Object.entries(sessionStates)) {
    // 只有正在跑的才进总览；just-finished / error 是会话行上的未读徽标，不属于子代理总览。
    if (state !== 'working' && state !== 'awaiting-approval') continue
    if (teammateFiles.has(sessionPath)) continue
    if (matchesCurrent(sessionPath)) continue
    const summary = byPath.get(sessionPath) ?? byUuid.get(fileUuid(sessionPath))
    const groupInfo = resolveGroup(summary?.id ?? sessionPath)
    if (groupInfo.current) continue
    const group = ensureGroup(groupInfo.key, groupInfo.label, false)
    const dot = BACKGROUND_DOT[state]
    group.rows.push({
      kind: 'session',
      key: sessionPath,
      file: sessionPath,
      title: summary === undefined ? shortId(sessionPath) : summaryLabel(summary),
      detail: state === 'awaiting-approval' ? '后台会话 · 等待审批' : '后台会话 · 运行中',
      stateText: BACKGROUND_STATE_TEXT[state],
      stateColor: dot.color,
      sessionKey: groupInfo.key,
      sessionLabel: groupInfo.label,
    })
  }

  // 当前会话分组置顶，其余保持首次出现的顺序（队友名册按 startedAt 倒序，已是最新在前）。
  return [...groups.values()]
    .sort((left, right) => Number(right.current) - Number(left.current))
    .flatMap((group) => group.rows)
}

/** 列表显示行：分组标题 + 条目行（sections 不参与键盘选中）。 */
export type AgentDisplayRow =
  | { kind: 'section'; key: string; label: string }
  | { kind: 'item'; key: string; row: AgentRow; index: number }

export function buildAgentDisplayRows(rows: readonly AgentRow[]): AgentDisplayRow[] {
  const out: AgentDisplayRow[] = []
  let lastKey: string | undefined
  rows.forEach((row, index) => {
    if (row.sessionKey !== lastKey) {
      out.push({ kind: 'section', key: `section:${row.sessionKey}:${index}`, label: row.sessionLabel })
      lastKey = row.sessionKey
    }
    out.push({ kind: 'item', key: `item:${index}:${row.kind}:${row.key}`, row, index })
  })
  return out
}

export interface AgentDisplayWindow {
  readonly start: number
  readonly end: number
  readonly rows: readonly AgentDisplayRow[]
  readonly hasBefore: boolean
  readonly hasAfter: boolean
}

/** 按选中项居中的可见窗口（行数不足 viewportLines 时全显示）。 */
export function agentDisplayWindow(
  display: readonly AgentDisplayRow[],
  selectedIndex: number,
  viewportLines: number,
): AgentDisplayWindow {
  const total = display.length
  const windowSize = Math.max(1, Math.floor(Number.isFinite(viewportLines) ? viewportLines : 1))
  if (total === 0) return { start: 0, end: 0, rows: [], hasBefore: false, hasAfter: false }
  const selectedRow = display.findIndex((entry) => entry.kind === 'item' && entry.index === selectedIndex)
  const maxStart = Math.max(0, total - windowSize)
  const start =
    selectedRow < 0
      ? Math.min(Math.max(0, 0), maxStart)
      : Math.min(Math.max(0, selectedRow - Math.floor((windowSize - 1) / 2)), maxStart)
  const end = Math.min(total, start + windowSize)
  return { start, end, rows: display.slice(start, end), hasBefore: start > 0, hasAfter: end < total }
}

export interface AgentsPrompt {
  mode: 'message' | 'confirm-remove'
  target: string
  text: string
}

export function AgentsOverlay({
  rows,
  index,
  prompt = null,
  viewportLines = 20,
  onOpenAgent,
  registerClick,
}: {
  rows: AgentRow[]
  index: number
  /** 传话输入态 / 移除确认态（App 持有键盘路由；省略 = 普通列表）。 */
  prompt?: AgentsPrompt | null
  /** 可见列表行数（帧高扣掉边框、标题与提示行；由 App 按终端行数算）。 */
  viewportLines?: number
  /** 鼠标点中某行时派发（index 为 rows 下标；传话/确认态下不触发）。 */
  onOpenAgent?: (index: number, row: AgentRow) => void
  registerClick?: RegisterClick
}): JSX.Element {
  const safeIndex = rows.length === 0 ? 0 : Math.max(0, Math.min(index, rows.length - 1))
  const displayRows = useMemo(() => buildAgentDisplayRows(rows), [rows])
  const window = useMemo(
    () => agentDisplayWindow(displayRows, safeIndex, viewportLines),
    [displayRows, safeIndex, viewportLines],
  )
  const listRef = useRef<DOMElement | null>(null)
  useClickRegion(
    listRef,
    registerClick,
    onOpenAgent === undefined || prompt !== null
      ? undefined
      : (col, row, top, height) => {
          if (row < top || row >= top + height) return false
          const offset = Math.floor(row - top)
          if (offset < 0 || offset >= window.rows.length) return false
          const entry = window.rows[offset]
          if (entry === undefined || entry.kind !== 'item' || onOpenAgent === undefined) return false
          const span = measuredSpan(listRef.current)
          if (span === null || col < span.left || col >= span.left + span.width) return false
          onOpenAgent(entry.index, entry.row)
          return true
        },
  )
  const windowed = displayRows.length > window.rows.length
  return (
    <PickerFrame>
        <Text {...TEXT.label} color={STATUS_COLOR.pending} wrap="truncate-end">
          子代理与后台会话（{rows.length} 个）
          {windowed ? ` · 显示 ${window.start + 1}–${window.end}/${displayRows.length}` : ''}
        </Text>
        {rows.length === 0 ? (
          <Text {...TEXT.secondary} wrap="truncate-end">
            当前会话没有子代理；其他会话正在跑的也会列在这里。派活（智能体团队 / subagent 工具）之后这里能看到它们。
          </Text>
        ) : null}
        <Box ref={listRef} flexDirection="column">
          {window.rows.map((entry) => {
            if (entry.kind === 'section') {
              return (
                <Text key={entry.key} {...TEXT.secondary} wrap="truncate-end">
                  ─ {entry.label}
                </Text>
              )
            }
            const row = entry.row
            const selected = entry.index === safeIndex
            return (
              <Text key={entry.key} wrap="truncate-end">
                <Text color={selected ? STATUS_COLOR.pending : undefined}>{selected ? MARK.selected : MARK.idle}</Text>
                <Text {...TEXT.body}>{row.title}</Text>
                <Text {...TEXT.label} color={row.stateColor}>
                  {' '}
                  · {row.stateText}
                </Text>
                <Text {...TEXT.secondary}> {row.detail}</Text>
              </Text>
            )
          })}
        </Box>
        {prompt !== null ? (
          <Text
            {...TEXT.label}
            color={prompt.mode === 'confirm-remove' ? STATUS_COLOR.waiting : STATUS_COLOR.pending}
            wrap="truncate-end"
          >
            {prompt.mode === 'message'
              ? `给 ${prompt.target} 传话：${prompt.text}▌（Enter 发送 · Esc 取消）`
              : `移除队友 ${prompt.target}？按 y 确认 · Esc 取消`}
          </Text>
        ) : (
          <Text {...TEXT.secondary} wrap="truncate-end">
            ↑↓ 选择 · PgUp/PgDn 翻页 · Enter 查看 · s 停止 · m 传话 · r 移除 · Esc 关闭
          </Text>
        )}
    </PickerFrame>
  )
}
