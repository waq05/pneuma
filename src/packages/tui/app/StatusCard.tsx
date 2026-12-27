/**
 * `/status` 富卡片（P1 F6）：受控、纯展示——把快照里的会话 / 模型 / 端点 / 思考强度 /
 * 权限 / 模式 / 审阅者 / 上下文占用 / 本轮与累计 tokens / 缓存命中 / 费用 / git /
 * 速率限制 / 后台作业与排队画成一张卡。
 *
 * 内容由 {@link statusCardLines} 纯函数生成（按显示宽度 wrap，单行不超宽），组件只套
 * 边框与颜色。宽度约定：`statusCardLines` 的 `width` 是内容列数；`StatusCard` 的
 * `width` 是含边框与左右 padding 的外框总宽（内宽 = width − 4）。
 *
 * 速率限制在契约里还没有固定字段：这里按可选输入做兼容解析（数组或 `名称 → 限额`），
 * 认不出的形状直接忽略，绝不因为缺字段/脏字段抛给界面。
 *
 * @module dsc-tui/app/StatusCard
 */
import { Box, Text, useStdout } from 'ink'
import type { JSX } from 'react'
import type {
  BackgroundWorkView,
  ContextSegmentsView,
  GitSurface,
  RuntimeSurfaces,
  StatusView,
  TurnUsageView,
  UsageStatsView,
} from '@pneuma/runtime/contract.js'
import { compactTokens, shortCwd } from '@pneuma/runtime/core/text-format.js'
import { displayWidth } from './display-width.js'
import { shortId } from './StatusBar.js'
import { BORDER, PAD, PALETTE, STATUS_COLOR } from './theme.js'

/** 卡片里一行的一个带样式片段。 */
export interface StatusCardSpan {
  text: string
  color?: string
  dim?: boolean
  bold?: boolean
}

/** 卡片的一行：`text` 是 spans 的纯文本拼接，便于只断言文案。 */
export interface StatusCardLine {
  text: string
  spans: StatusCardSpan[]
}

/** 一条速率限制的可选投影：字段都按可选处理（契约尚无固定形状）。 */
export interface StatusCardRateLimitView {
  name?: string
  label?: string
  id?: string
  used?: number
  limit?: number
  remaining?: number
  resetAt?: number | string
  window?: string
  windowSeconds?: number
  percent?: number
  status?: string
}

/** 速率限制输入：数组或 `名称 → 限额对象`；脏值忽略。 */
export type StatusCardRateLimits =
  | readonly StatusCardRateLimitView[]
  | Record<string, unknown>
  | null
  | undefined

/** 上下文读数的可选覆盖（缺省读 status.contextUsed / contextWindow）。 */
export interface StatusCardContextOverride {
  used?: number
  window?: number
  /** 百分比（0–100）；给出时优先于 used / window 计算。 */
  percent?: number
  segments?: ContextSegmentsView
}

/** 模式 / 权限 / 审阅者的可选覆盖（缺省读 surfaces）。 */
export interface StatusCardPermissionsOverride {
  mode?: string
  policy?: string
  reviewer?: string
}

/** 排队 / 后台计数的可选覆盖。 */
export interface StatusCardQueueView {
  queued?: number
  notices?: number
  backgroundWorks?: number
}

/** `/status` 卡片的数据视图：`status` 必填，其余可选补足或覆盖。 */
export interface StatusCardView {
  status: StatusView
  surfaces?: Partial<RuntimeSurfaces>
  git?: Partial<GitSurface> | null
  usageStats?: UsageStatsView | null
  rateLimits?: StatusCardRateLimits
  model?: string
  provider?: string
  context?: StatusCardContextOverride
  effort?: string
  permissions?: StatusCardPermissionsOverride
  queue?: number | StatusCardQueueView
  turnState?: StatusView['turnState']
  /** 本轮累计用量（条目的 `usage`，`TurnUsageView` 口径）。 */
  turnUsage?: TurnUsageView | null
  backgroundWorks?: readonly BackgroundWorkView[]
  /** 会话标题（可选；不给自己只显示短 id）。 */
  sessionTitle?: string
}

/** 回合状态词与颜色（与 StatusBar 同口径）。 */
const TURN_LABEL: Record<StatusView['turnState'], string> = {
  idle: '空闲',
  thinking: '思考中',
  working: '执行中',
  'awaiting-approval': '等待审批',
}

const TURN_COLOR: Record<StatusView['turnState'], string | undefined> = {
  idle: STATUS_COLOR.idle,
  thinking: STATUS_COLOR.pending,
  working: STATUS_COLOR.pending,
  'awaiting-approval': STATUS_COLOR.waiting,
}

/** 标签列宽（按显示列计，保证值对齐）。 */
const FIELD_WIDTH = 10

/** 把标签补齐到固定列宽（值从同一列起排）。 */
const padLabel = (label: string): string => {
  const gap = Math.max(1, FIELD_WIDTH - displayWidth(label))
  return `${label}${' '.repeat(gap)}`
}

/** 合并相邻同样式片段（减少节点；换行拆开的同色片段也会合回去）。 */
function mergeSpans(spans: readonly StatusCardSpan[]): StatusCardSpan[] {
  const out: StatusCardSpan[] = []
  for (const span of spans) {
    if (span.text === '') continue
    const last = out[out.length - 1]
    if (
      last !== undefined &&
      last.color === span.color &&
      Boolean(last.dim) === Boolean(span.dim) &&
      Boolean(last.bold) === Boolean(span.bold)
    ) {
      out[out.length - 1] = { ...last, text: last.text + span.text }
    } else {
      out.push({ ...span })
    }
  }
  return out
}

/** 片段序列 → 一行（含文本缓存）。 */
function lineOf(spans: readonly StatusCardSpan[]): StatusCardLine {
  const merged = mergeSpans(spans)
  return { text: merged.map((span) => span.text).join(''), spans: merged }
}

/**
 * 按显示宽度逐字符折行（CJK/emoji 双宽不劈开），保留每段颜色。
 * 换行后每行显示宽度都 ≤ maxWidth（maxWidth 至少按 2 列处理，宽字符才放得下）。
 */
function wrapSpans(spans: readonly StatusCardSpan[], maxWidth: number): StatusCardLine[] {
  const width = Math.max(2, Math.floor(maxWidth))
  const lines: StatusCardLine[] = []
  let current: StatusCardSpan[] = []
  let currentWidth = 0
  const flush = (): void => {
    lines.push(lineOf(current))
    current = []
    currentWidth = 0
  }
  for (const span of spans) {
    const text = span.text.replace(/\r\n?/g, '\n')
    let buffer = ''
    const flushBuffer = (): void => {
      if (buffer === '') return
      current.push({ ...span, text: buffer })
      buffer = ''
    }
    for (const char of text) {
      if (char === '\n') {
        flushBuffer()
        flush()
        continue
      }
      const charWidth = displayWidth(char)
      if (currentWidth + charWidth > width) {
        flushBuffer()
        flush()
        if (charWidth > width) continue
      }
      buffer += char
      currentWidth += charWidth
    }
    flushBuffer()
  }
  if (current.length > 0 || lines.length === 0) flush()
  return lines
}

/** 安全取有限数字。 */
const finiteNumber = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined

/** 可选字符串。 */
const nonEmptyString = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

/** 百分比文本：一位小数（与状态栏 `ctx` 同口径）。 */
const formatPercent = (percent: number | undefined): string =>
  percent === undefined || !Number.isFinite(percent) ? '--%' : `${percent.toFixed(1)}%`

/** 上下文压力色：≥95% 红、≥80% 琥珀，其余强调蓝。 */
const pressureColor = (percent: number | undefined): string | undefined => {
  if (percent === undefined || !Number.isFinite(percent)) return undefined
  if (percent >= 95) return PALETTE.error
  if (percent >= 80) return PALETTE.warning
  return PALETTE.accent
}

/** 解析一个限额项：只认 numeric 字段，认不出的返回 null（不画）。 */
interface ResolvedRateLimit {
  name: string
  detail: string
  ratio: number | undefined
  status: string | undefined
}

function resolveRateLimitItem(name: string, raw: unknown): ResolvedRateLimit | null {
  if (typeof raw !== 'object' || raw === null) return null
  const item = raw as Record<string, unknown>
  const displayName = nonEmptyString(item.name) ?? nonEmptyString(item.label) ?? nonEmptyString(item.id) ?? name
  const used = finiteNumber(item.used) ?? finiteNumber(item.usage) ?? finiteNumber(item.usedTokens)
  const limit = finiteNumber(item.limit) ?? finiteNumber(item.total) ?? finiteNumber(item.quota)
  const remaining = finiteNumber(item.remaining) ?? finiteNumber(item.left)
  const explicitPercent =
    finiteNumber(item.percent) ?? finiteNumber(item.usedPercent) ?? finiteNumber(item.utilization)
  const percent =
    explicitPercent ?? (used !== undefined && limit !== undefined && limit > 0 ? (used / limit) * 100 : undefined)
  const ratio =
    percent !== undefined ? percent / 100 : used !== undefined && limit !== undefined && limit > 0 ? used / limit : undefined
  const parts: string[] = []
  if (used !== undefined && limit !== undefined) parts.push(`${String(used)}/${String(limit)}`)
  else if (used !== undefined) parts.push(`已用 ${String(used)}`)
  else if (remaining !== undefined) parts.push(`剩余 ${String(remaining)}`)
  if (percent !== undefined && Number.isFinite(percent)) parts.push(`${Math.round(percent)}%`)
  const window = nonEmptyString(item.window)
  if (window !== undefined) parts.push(`窗口 ${window}`)
  const windowSeconds = finiteNumber(item.windowSeconds)
  if (windowSeconds !== undefined) parts.push(`窗口 ${String(windowSeconds)}s`)
  const resetAt = item.resetAt
  if (typeof resetAt === 'string' && resetAt.trim() !== '') parts.push(`重置 ${resetAt.trim()}`)
  else {
    const resetMs = finiteNumber(resetAt)
    if (resetMs !== undefined) {
      const date = new Date(resetMs >= 1e12 ? resetMs : resetMs * 1000)
      if (!Number.isNaN(date.getTime())) parts.push(`重置 ${date.toISOString().slice(11, 16)}Z`)
    }
  }
  if (parts.length === 0) {
    const statusText = nonEmptyString(item.status)
    if (statusText === undefined) return null
    parts.push(statusText)
  }
  return {
    name: displayName,
    detail: parts.join(' · '),
    ratio,
    status: nonEmptyString(item.status),
  }
}

/** 归一速率限制输入（数组 / 对象）；脏项丢弃。 */
function resolveRateLimits(input: StatusCardRateLimits): ResolvedRateLimit[] {
  if (input === null || input === undefined) return []
  const entries: Array<[string, unknown]> = Array.isArray(input)
    ? input.map((item, index) => [`限额 ${String(index + 1)}`, item])
    : typeof input === 'object'
      ? Object.entries(input as Record<string, unknown>)
      : []
  const out: ResolvedRateLimit[] = []
  for (const [name, raw] of entries) {
    const resolved = resolveRateLimitItem(name, raw)
    if (resolved !== null) out.push(resolved)
  }
  return out
}

/** 取 surface 当前档位的显示名（缺省 undefined）。 */
function surfaceLabel(
  surface: { current?: unknown; options?: unknown } | undefined,
): string | undefined {
  if (surface === undefined || typeof surface.current !== 'string') return undefined
  const options = Array.isArray(surface.options)
    ? (surface.options as Array<{ id?: unknown; label?: unknown }>)
    : []
  const found = options.find((option) => option.id === surface.current)
  return typeof found?.label === 'string' ? found.label : surface.current
}

/** tokens 片段：输入 x↑ 输出 y↓。 */
function tokenSpans(usage: { inputTokens: number; outputTokens: number }): StatusCardSpan[] {
  return [
    { text: '输入 ', dim: true },
    { text: `${compactTokens(usage.inputTokens)}↑`, color: PALETTE.text },
    { text: ' 输出 ', dim: true },
    { text: `${compactTokens(usage.outputTokens)}↓`, color: PALETTE.text },
  ]
}

/**
 * 生成 `/status` 卡片的内容行（纯函数，按显示宽度 wrap）。
 *
 * @param view - 状态视图。
 * @param width - 内容列数（不含卡片边框/padding）；最小按 2 列处理。
 */
export function statusCardLines(view: StatusCardView, width: number): StatusCardLine[] {
  const maxWidth = Math.max(2, Math.floor(Number.isFinite(width) ? width : 80))
  const status = view.status
  const surfaces = view.surfaces
  const turnState = view.turnState ?? status.turnState
  const model = view.model ?? status.model
  const provider = view.provider ?? status.provider
  const effort = view.effort ?? status.effort
  const rows: StatusCardSpan[][] = []

  // 标题行：状态 + 回合状态词（标题强调色，状态词按语义色）。
  rows.push([
    { text: '状态', color: PALETTE.accent, bold: true },
    { text: ` · ${TURN_LABEL[turnState]}`, color: TURN_COLOR[turnState], bold: true },
  ])

  const row = (label: string, value: readonly StatusCardSpan[]): void => {
    rows.push([{ text: padLabel(label), dim: true }, ...value])
  }

  // 会话 + 短 id（有标题时标题在前、短 id 在括号里）。
  const sessionValue: StatusCardSpan[] = []
  if (status.sessionId === null || status.sessionId === '') {
    sessionValue.push({ text: '未打开会话', dim: true })
  } else {
    const short = shortId(status.sessionId)
    const title = view.sessionTitle
    if (title !== undefined && title !== '') {
      sessionValue.push({ text: title, color: PALETTE.text })
      sessionValue.push({ text: `（${short}）`, dim: true })
    } else {
      sessionValue.push({ text: short, color: PALETTE.text })
    }
  }
  row('会话', sessionValue)

  if (status.cwd !== undefined && status.cwd !== '') {
    row('目录', [{ text: shortCwd(status.cwd), color: PALETTE.text }])
  }

  // 模型 + 端点。
  const modelValue: StatusCardSpan[] = [{ text: model, color: PALETTE.accent, bold: true }]
  if (provider !== undefined && provider !== '') modelValue.push({ text: ` @ ${provider}`, dim: true })
  row('模型', modelValue)

  row('思考强度', [{ text: String(effort), color: PALETTE.text }])

  // 模式 / 权限 / 审阅者（显式覆盖优先，其次 surfaces 投影）。
  const permissions = view.permissions
  const modeLabel = permissions?.mode ?? surfaceLabel(surfaces?.mode) ?? '—'
  const policyLabel = permissions?.policy ?? surfaceLabel(surfaces?.policy) ?? '—'
  const reviewerRaw = permissions?.reviewer ?? surfaces?.policy?.reviewer
  const reviewerLabel =
    reviewerRaw === 'auto-review'
      ? 'AI 复核'
      : reviewerRaw === 'user'
        ? '本人'
        : reviewerRaw === undefined || reviewerRaw === ''
          ? '—'
          : String(reviewerRaw)
  row('模式', [{ text: modeLabel, color: PALETTE.accent }])
  const permissionValue: StatusCardSpan[] = [
    { text: policyLabel, color: PALETTE.permission },
    { text: ' · 审阅者 ', dim: true },
    { text: reviewerLabel, color: PALETTE.permission },
  ]
  row('权限', permissionValue)

  // 上下文占用条 + 读数 / 百分比。
  const used = view.context?.used ?? status.contextUsed ?? 0
  const contextWindow = view.context?.window ?? status.contextWindow ?? 0
  const contextPercent =
    view.context?.percent !== undefined
      ? view.context.percent
      : contextWindow > 0
        ? (used / contextWindow) * 100
        : undefined
  const barWidth = Math.max(4, Math.min(20, Math.floor((maxWidth - FIELD_WIDTH) / 3)))
  const rawFill =
    contextPercent === undefined || !Number.isFinite(contextPercent)
      ? 0
      : Math.max(0, Math.min(barWidth, Math.round((contextPercent / 100) * barWidth)))
  // 有占用但不足一格时至少亮一格（否则 1.2% 在 20 格条上看起来像 0）。
  const fill = rawFill === 0 && barWidth > 0 && contextPercent !== undefined && contextPercent > 0 ? 1 : rawFill
  const contextColor = pressureColor(contextPercent)
  const contextValue: StatusCardSpan[] = [
    { text: '█'.repeat(fill), color: contextColor ?? PALETTE.accent },
    { text: '░'.repeat(barWidth - fill), dim: true },
    { text: ' ', dim: true },
  ]
  if (contextWindow > 0) {
    contextValue.push({ text: `${compactTokens(used)} / ${compactTokens(contextWindow)}`, color: PALETTE.text })
    contextValue.push({ text: ' · ', dim: true })
  }
  contextValue.push({ text: formatPercent(contextPercent), color: contextColor ?? PALETTE.text })
  row('上下文', contextValue)

  // 本轮 / 累计 tokens + 缓存命中率。
  if (view.turnUsage !== undefined && view.turnUsage !== null) {
    row('本轮', tokenSpans(view.turnUsage))
  } else {
    row('本轮', [{ text: '—', dim: true }])
  }

  const usage = status.usage
  if (usage !== null) {
    row('累计', tokenSpans(usage))
  } else {
    row('累计', [{ text: '—', dim: true }])
  }

  const cacheHit = usage?.cacheHitTokens ?? 0
  const cacheMiss = usage?.cacheMissTokens ?? 0
  const cacheTotal = cacheHit + cacheMiss
  if (usage !== null && cacheTotal > 0) {
    const hitPct = Math.round((cacheHit / cacheTotal) * 100)
    row('缓存', [
      { text: `命中 ${String(hitPct)}%`, color: PALETTE.accent },
      { text: ' · ', dim: true },
      { text: `${compactTokens(cacheHit)} / ${compactTokens(cacheTotal)}`, dim: true },
    ])
  } else {
    row('缓存', [{ text: '—', dim: true }])
  }

  // 费用（有投影才画）。
  if (status.cost !== undefined) {
    row('费用', [
      {
        text: `≈¥${status.cost.total.toFixed(2)} ${status.cost.peakNow ? '峰' : '谷'}`,
        color: PALETTE.warning,
      },
    ])
  }

  // git 分支 / 改动数（有投影且是仓库才画）。
  const git = view.git ?? surfaces?.git
  if (git?.repo === true && typeof git.branch === 'string' && git.branch !== '') {
    const dirty = typeof git.dirtyFileCount === 'number' ? git.dirtyFileCount : 0
    const gitValue: StatusCardSpan[] = [{ text: `⎇ ${git.branch}`, color: PALETTE.accent }]
    if (dirty > 0) {
      gitValue.push({ text: ` · ${String(dirty)} 处改动`, color: PALETTE.warning })
    } else {
      gitValue.push({ text: ' · 干净', dim: true })
    }
    row('Git', gitValue)
  }

  // 速率限制（可选兼容字段；没有就整块不画）。
  for (const limit of resolveRateLimits(view.rateLimits)) {
    const color =
      limit.status === 'limited' || limit.status === 'exceeded' || limit.status === 'error'
        ? PALETTE.error
        : limit.ratio !== undefined && limit.ratio >= 0.95
          ? PALETTE.error
          : limit.ratio !== undefined && limit.ratio >= 0.8
            ? PALETTE.warning
            : PALETTE.accent
    row('限额', [
      { text: limit.name, color: PALETTE.text },
      { text: ' ', dim: true },
      { text: limit.detail, color },
    ])
  }

  // 后台作业 / 排队 / 通知计数（都为 0 不画）。
  const backgroundList = view.backgroundWorks ?? surfaces?.backgroundWorks
  const backgroundFromList = Array.isArray(backgroundList) ? backgroundList.length : 0
  const queueView = typeof view.queue === 'object' && view.queue !== null ? view.queue : undefined
  const queuedCount = typeof view.queue === 'number' ? view.queue : queueView?.queued ?? 0
  const noticeCount = queueView?.notices ?? 0
  const backgroundCount = Math.max(backgroundFromList, queueView?.backgroundWorks ?? 0)
  if (backgroundCount > 0 || queuedCount > 0 || noticeCount > 0) {
    const counts: StatusCardSpan[] = []
    const join = (): void => {
      if (counts.length > 0) counts.push({ text: ' · ', dim: true })
    }
    if (backgroundCount > 0) {
      counts.push({ text: `⚙ ${String(backgroundCount)} 个后台作业`, color: PALETTE.accent })
    }
    if (queuedCount > 0) {
      join()
      counts.push({ text: `⌛ 排队 ${String(queuedCount)} 条`, color: PALETTE.warning })
    }
    if (noticeCount > 0) {
      join()
      counts.push({ text: `📨 待投递 ${String(noticeCount)} 条`, color: PALETTE.accent })
    }
    row('后台', counts)
  }

  // 全局用量统计（可选；有才画）。
  const stats = view.usageStats
  if (stats !== undefined && stats !== null) {
    const statValue: StatusCardSpan[] = [
      { text: '输入 ', dim: true },
      { text: compactTokens(stats.totalInputTokens ?? 0), color: PALETTE.text },
      { text: ' / 输出 ', dim: true },
      { text: compactTokens(stats.totalOutputTokens ?? 0), color: PALETTE.text },
      { text: ' · ', dim: true },
      { text: `${String(stats.totalTurns ?? 0)} 轮请求`, color: PALETTE.text },
    ]
    if (stats.totalCostCny !== undefined) {
      statValue.push({ text: ' · ', dim: true })
      statValue.push({ text: `≈¥${stats.totalCostCny.toFixed(2)}`, color: PALETTE.warning })
    }
    row('全局', statValue)
  }

  if (status.compactingSince !== undefined) {
    row('压缩', [{ text: '正在压缩上下文', color: STATUS_COLOR.pending }])
  }

  const lines: StatusCardLine[] = []
  for (const spans of rows) lines.push(...wrapSpans(spans, maxWidth))
  return lines
}

/**
 * `/status` 卡片组件：受控纯展示（不读状态、不注册动作），按宽度自动折行。
 *
 * @param view - 状态视图（`StatusView` + 可选补充/覆盖）。
 * @param width - 外框总宽（含边框与左右 padding）；缺省按终端列扣页边距。
 */
export function StatusCard({
  view,
  width,
  scroll = 0,
  viewportLines,
}: {
  view: StatusCardView
  width?: number
  /** 行滚动偏移（0 基；越界由组件夹住）。 */
  scroll?: number
  /** 可见内容行数（省略 = 全量显示，兼容旧调用）。 */
  viewportLines?: number
}): JSX.Element {
  const { stdout } = useStdout()
  const outer = Math.max(
    24,
    Math.floor(width ?? Math.max(24, (stdout?.columns ?? 100) - PAD.page * 2)),
  )
  const inner = Math.max(8, outer - 4)
  const lines = statusCardLines(view, inner)
  const total = lines.length
  const viewport =
    viewportLines !== undefined && Number.isFinite(viewportLines) && viewportLines > 0
      ? Math.max(1, Math.floor(viewportLines))
      : total
  const maxScroll = Math.max(0, total - viewport)
  const rawScroll = Number.isFinite(scroll) ? Math.floor(scroll) : 0
  const start = Math.max(0, Math.min(rawScroll, maxScroll))
  const visible = lines.slice(start, start + viewport)
  return (
    <Box
      borderStyle="round"
      borderColor={BORDER.frame}
      paddingX={PAD.inline}
      flexDirection="column"
      width={outer}
    >
      {visible.map((line, index) => (
        <Text key={start + index} wrap="truncate-end">
          {line.spans.map((span, spanIndex) => (
            <Text
              key={spanIndex}
              color={span.color}
              dimColor={span.dim === true}
              bold={span.bold === true}
            >
              {span.text}
            </Text>
          ))}
        </Text>
      ))}
    </Box>
  )
}
