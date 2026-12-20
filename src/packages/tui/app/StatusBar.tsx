/**
 * 底部状态栏（0.6.59 对齐 dsh StatusLine 的规格）：**一行**、无框。
 *
 * 段间 ` · ` 暗淡分隔（theme 的 SEP.dot），左右两组 space-between；后台芯片可点，
 * 直达转录。段显隐走 prefs.ui.statusBar（设置 → 终端界面 → 状态栏，0.6.62），
 * 开关与数据双条件、缺一整段缺席；总宽超出预算时按 priority **整段丢弃**（对齐 dsh
 * 的「段缺席优于段截断」——旧版全靠 ink 的 flex 等比压缩，宽终端一挤就段段变
 * `xxx...`），可丢的全丢光仍放不下才让 cwd/model 收缩截断。≈¥ 只在 DeepSeek 官方
 * 端点且模型有价目时出现（峰谷按北京时段分桶估算）。行数恒定是选择器几何的组成部分。
 *
 * 曾经还有第二行「context 分段进度条」（整幅蓝条 + `25k/512k 4.9%` 读数）：那一条
 * 每帧占一行、横跨整幅，把本来就紧的正文又压掉一行，而它给的信息在 `ctx 4.9%` 这个
 * 字段里已经有了——用户明确要求去掉。压力提示没丢：占用 ≥80% 琥珀、≥95% 红，染在
 * `ctx` 这个字段上（见下面 `right` 的装配）。
 *
 * @module dsc-tui/app/StatusBar
 */
import { useRef } from 'react'
import { Box, Text, useStdout } from 'ink'
import type { DOMElement } from 'ink'
import type { JSX, ReactNode } from 'react'
import type { RuntimeSnapshot, RuntimeSurfaces, StatusBarPrefsView, StatusView } from '@pneuma/runtime/contract.js'
import { measuredSpan, useClickRegion, type RegisterClick } from './click.js'
import { displayWidth } from './display-width.js'
import { sanitizeTerminalText } from './capabilities.js'
import { PAD, PALETTE, SEP, STATUS_COLOR, TEXT } from './theme.js'
import { useTick } from './ticker.js'
import { compactTokens, shortCwd } from '@pneuma/runtime/core/text-format.js'

/** 回合状态词：中文硬编码，本项目不做 i18n。 */
const TURN_LABEL: Record<StatusView['turnState'], string> = {
  idle: '空闲',
  thinking: '思考中',
  working: '执行中',
  'awaiting-approval': '等待审批',
}

/** 回合状态色：进行中的两种状态共用一个状态色，空闲只靠暗淡色。 */
const TURN_COLOR: Record<StatusView['turnState'], string | undefined> = {
  idle: STATUS_COLOR.idle,
  thinking: STATUS_COLOR.pending,
  working: STATUS_COLOR.pending,
  'awaiting-approval': STATUS_COLOR.waiting,
}

/** 后台会话状态点的形状与颜色（working 青 / 待审批黄 / 已完成未读绿 / 失败红）。 */
const BACKGROUND_DOT: Record<RuntimeSnapshot['sessionStates'][string], { mark: string; color: string | undefined }> = {
  working: { mark: '◐', color: STATUS_COLOR.pending },
  'awaiting-approval': { mark: '⚠', color: STATUS_COLOR.waiting },
  'just-finished': { mark: '✓', color: STATUS_COLOR.done },
  error: { mark: '✗', color: STATUS_COLOR.failed },
}

/** 会话 jsonl 路径的短标识（文件名去后缀取前 8 位）。 */
export const shortId = (sessionPath: string): string =>
  (sessionPath.split(/[\\/]/).pop() ?? sessionPath).replace(/\.jsonl$/, '').slice(0, 8)

/**
 * 字段行的一个段（0.6.62 起可配置）：text 是静态短文本，chip 是可点的后台会话。
 * priority 小者先丢，-1 = 永不丢（状态点与模型名是身份信息）。
 */
export type StatusBarSegment =
  | { kind: 'text'; id: string; text: string; tone: 'label' | 'secondary'; color?: string; priority: number }
  | {
      kind: 'chip'
      id: string
      sessionPath: string
      state: RuntimeSnapshot['sessionStates'][string]
      priority: number
      /** 颜色覆盖（layout.colors 按段 id 给）；缺省按后台状态点色。 */
      color?: string
    }

type FieldSegment = StatusBarSegment

/** 自定义 provider 段：每次渲染调 render() 取一行文本（按预算截断），按 priority 参与丢段。 */
export interface StatusBarProviderLayout {
  id: string
  render: () => string
  /** 越小越先丢（与内置段同一把尺；缺省 10）。 */
  priority?: number
  /** 定时刷新周期（毫秒；缺省不额外起计时器，只跟随父组件重渲染）。 */
  intervalMs?: number
}

/** 状态栏布局覆盖（可选；不传时与旧版输出完全一致）。 */
export interface StatusBarLayout {
  /** 段 id 顺序（组内重排；未列出的段按原序排在后面；跨左右两组移动不支持）。 */
  order?: string[]
  /** 隐藏的段 id。 */
  hidden?: string[]
  /** 段 id → 颜色覆盖。 */
  colors?: Record<string, string>
  /** 自定义 provider 段（单数兼容；多 provider 用 providers）。 */
  provider?: StatusBarProviderLayout
  /** 多个自定义 provider 段（按 order 排序；ID 与内置段相同时原位替换）。 */
  providers?: StatusBarProviderLayout[]
}

/** 归一后的布局：全键列表 + 校验过的 provider（坏值丢弃，不抛给界面）。 */
export interface NormalizedStatusBarLayout {
  order: string[]
  hidden: string[]
  colors: Record<string, string>
  provider?: { id: string; render: () => string; priority: number; intervalMs?: number }
  providers?: Array<{ id: string; render: () => string; priority: number; intervalMs?: number }>
}

/** 左右两组的段集合（buildStatusSegments 的返回值）。 */
export interface StatusBarGroups {
  left: StatusBarSegment[]
  right: StatusBarSegment[]
}

/** buildStatusSegments 的入参：快照/偏好/可选布局与预算。 */
export interface BuildStatusSegmentsInput {
  status: StatusView
  surfaces: RuntimeSurfaces
  subagents: RuntimeSnapshot['subagents']
  queued: number
  config: StatusBarPrefsView
  layout?: StatusBarLayout
  /** 可用列预算（provider 输出按预算截断；不传则只清换行不截断）。 */
  budget?: number
}

/** provider 段的缺省 priority：越大越晚被丢（10 排在所有内置可丢段之后）。 */
export const DEFAULT_PROVIDER_PRIORITY = 10

/** 按显示宽度截单行（CJK 双宽安全），超宽补 `…`。 */
const clipDisplay = (text: string, maxWidth: number): string => {
  if (maxWidth <= 0) return ''
  if (displayWidth(text) <= maxWidth) return text
  if (maxWidth === 1) return '…'
  let width = 0
  let out = ''
  for (const char of text) {
    const charWidth = displayWidth(char)
    if (width + charWidth > maxWidth - 1) break
    out += char
    width += charWidth
  }
  return `${out}…`
}

/** provider 输出收敛成一行：去换行、压空白、去首尾。 */
const sanitizeProviderText = (value: unknown): string => {
  if (value === undefined || value === null) return ''
  return sanitizeTerminalText(String(value))
    .replace(/\s*\r?\n\s*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * 归一状态栏布局：坏档 / 老宿主 / 手改配置一律回落空布局，不抛。
 * order / hidden 只收非空字符串并去重；colors 只收非空字符串值；provider 必须带 id 与 render。
 */
export function normalizeStatusBarLayout(value: unknown): NormalizedStatusBarLayout {
  const source = typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}
  const stringList = (raw: unknown): string[] => {
    if (!Array.isArray(raw)) return []
    const seen = new Set<string>()
    const out: string[] = []
    for (const item of raw) {
      if (typeof item !== 'string') continue
      const id = item.trim()
      if (id === '' || seen.has(id)) continue
      seen.add(id)
      out.push(id)
    }
    return out
  }
  const colors: Record<string, string> = {}
  if (typeof source.colors === 'object' && source.colors !== null && !Array.isArray(source.colors)) {
    for (const [rawKey, rawColor] of Object.entries(source.colors as Record<string, unknown>)) {
      const key = rawKey.trim()
      if (key === '' || typeof rawColor !== 'string') continue
      const color = rawColor.trim()
      if (color === '') continue
      colors[key] = color
    }
  }
  const normalizeProvider = (raw: unknown): NonNullable<NormalizedStatusBarLayout['provider']> | undefined => {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
    const candidate = raw as Record<string, unknown>
    const id = typeof candidate.id === 'string' ? candidate.id.trim() : ''
    if (id === '' || typeof candidate.render !== 'function') return undefined
    const priority =
      typeof candidate.priority === 'number' && Number.isFinite(candidate.priority)
        ? candidate.priority
        : DEFAULT_PROVIDER_PRIORITY
    const intervalMs =
      typeof candidate.intervalMs === 'number' && Number.isFinite(candidate.intervalMs) && candidate.intervalMs > 0
        ? candidate.intervalMs
        : undefined
    return {
      id,
      render: candidate.render as () => string,
      priority,
      ...(intervalMs === undefined ? {} : { intervalMs }),
    }
  }
  let provider: NormalizedStatusBarLayout['provider']
  const rawProvider = source.provider
  provider = normalizeProvider(rawProvider)
  const rawProviders = source.providers
  let providers: NormalizedStatusBarLayout['providers']
  if (Array.isArray(rawProviders)) {
    const list: Array<NonNullable<NormalizedStatusBarLayout['provider']>> = []
    const seen = new Set<string>()
    for (const raw of rawProviders) {
      const item = normalizeProvider(raw)
      if (item === undefined || seen.has(item.id)) continue
      seen.add(item.id)
      list.push(item)
    }
    if (list.length > 0) providers = list
  }
  return {
    order: stringList(source.order),
    hidden: stringList(source.hidden),
    colors,
    ...(provider === undefined ? {} : { provider }),
    ...(providers === undefined ? {} : { providers }),
  }
}

/**
 * 应用布局到左右两组段：隐藏、按 id 覆盖颜色、组内按 order 重排。
 * 返回新数组（入参段对象不原地改；未覆盖的段保留原引用）。
 */
export function applyStatusSegmentLayout(
  groups: StatusBarGroups,
  layout?: StatusBarLayout | NormalizedStatusBarLayout | unknown,
): StatusBarGroups {
  const normalized = normalizeStatusBarLayout(layout)
  const hidden = new Set(normalized.hidden)
  const orderIndex = new Map<string, number>()
  normalized.order.forEach((id, index) => {
    if (!orderIndex.has(id)) orderIndex.set(id, index)
  })
  const transform = (segments: readonly StatusBarSegment[]): StatusBarSegment[] => {
    const kept = segments
      .filter((segment) => !hidden.has(segment.id))
      .map((segment) => {
        const color = normalized.colors[segment.id]
        return color === undefined ? segment : { ...segment, color }
      })
    if (orderIndex.size === 0) return kept
    return kept
      .map((segment, index) => ({ segment, index }))
      .sort((a, b) => {
        const left = orderIndex.get(a.segment.id)
        const right = orderIndex.get(b.segment.id)
        if (left === undefined && right === undefined) return a.index - b.index
        if (left === undefined) return 1
        if (right === undefined) return -1
        return left - right || a.index - b.index
      })
      .map((entry) => entry.segment)
  }
  return { left: transform(groups.left), right: transform(groups.right) }
}

/**
 * 从快照/配置装配状态栏左右两组段（纯函数；StatusBar 渲染与单测共用）。
 *
 * 默认路径与旧版逐段一致：开关（config）与数据双条件缺一整段缺席；priority 只决定
 * 谁先丢，不决定组内顺序。传入 layout 时依次叠加 provider 段与 applyStatusSegmentLayout。
 */
export function buildStatusSegments(input: BuildStatusSegmentsInput): StatusBarGroups {
  const { status, surfaces, subagents, queued, config } = input
  const layout = normalizeStatusBarLayout(input.layout)
  const modeLabel =
    surfaces.mode.options.find((option) => option.id === surfaces.mode.current)?.label ??
    surfaces.mode.current
  const policyLabel =
    surfaces.policy.options.find((option) => option.id === surfaces.policy.current)?.label ??
    surfaces.policy.current
  // 审阅者后缀：权限档只说「能不能自动放行」，谁在裁是另一根轴——先给模型判官看的
  // 时候补一句，一眼看出现在的审批实际落在谁手里（不给后缀 = 本人点卡）。
  const reviewerSuffix = surfaces.policy.reviewer === 'auto-review' ? '·AI 复核' : ''
  const usage = status.usage
  const cacheHit = usage?.cacheHitTokens ?? 0
  const cacheMiss = usage?.cacheMissTokens ?? 0
  const cacheTotal = cacheHit + cacheMiss
  const ctxPct =
    status.contextWindow > 0 ? `${((status.contextUsed ?? 0) / status.contextWindow * 100).toFixed(1)}%` : '--%'
  // 上下文压力的提醒：原来染在进度条读数上，条去掉后落到 `ctx` 这一段（≥80% 琥珀、
  // ≥95% 红）。读数仍然是「最近一次请求的 prompt_tokens / 窗口」的比值。
  const ctxRatio = status.contextWindow > 0 ? (status.contextUsed ?? 0) / status.contextWindow : 0
  const ctxColor = ctxRatio >= 0.95 ? PALETTE.error : ctxRatio >= 0.8 ? PALETTE.warning : undefined

  // 段装配：开关（config）与数据（usage/cost/cwd）双条件，缺一整段缺席。
  // priority 只排「谁先被丢」，与左右组内的显示顺序无关。
  const left: StatusBarSegment[] = [
    {
      kind: 'text',
      id: 'turn',
      text: `${status.turnState === 'idle' ? '●' : '◐'} ${TURN_LABEL[status.turnState]}`,
      tone: 'label',
      color: TURN_COLOR[status.turnState],
      priority: -1,
    },
  ]
  if (config.model) left.push({ kind: 'text', id: 'model', text: status.model, tone: 'secondary', priority: -1 })
  // 排队中的输入（0.6.67）：回合跑动中提交的消息在内核收件箱里等着出账，终端这边
  // 没有队列条，至少让「我刚发的那句排上了」看得见。priority 0：这条是临时状态，
  // 挤不下时比 turn/model/会话先让位的只有它（比错字好）。
  if (queued > 0)
    left.push({ kind: 'text', id: 'queued', text: `⌛ 排队 ${String(queued)} 条`, tone: 'secondary', priority: 0 })
  if (config.effort)
    left.push({ kind: 'text', id: 'effort', text: `effort ${status.effort ?? '-'}`, tone: 'secondary', priority: 5 })
  if (config.cache && usage !== null && cacheTotal > 0)
    left.push({ kind: 'text', id: 'cache', text: `缓存${Math.round((cacheHit / cacheTotal) * 100)}%`, tone: 'secondary', priority: 3 })
  if (config.tokens && usage !== null)
    left.push({
      kind: 'text',
      id: 'tokens',
      text: `tok ${compactTokens(usage.inputTokens)}↑ ${compactTokens(usage.outputTokens)}↓`,
      tone: 'secondary',
      priority: 0,
    })
  // 费用估算：峰谷按北京时段分桶（core/pricing），估不出来就不显示这个字段
  if (config.cost && status.cost !== undefined)
    left.push({
      kind: 'text',
      id: 'cost',
      text: `≈¥${status.cost.total.toFixed(2)} ${status.cost.peakNow ? '峰' : '谷'}`,
      tone: 'secondary',
      priority: 2,
    })
  if (config.mode) left.push({ kind: 'text', id: 'mode', text: `模式 ${modeLabel}`, tone: 'secondary', priority: 4 })
  if (config.policy) left.push({ kind: 'text', id: 'policy', text: `权限 ${policyLabel}${reviewerSuffix}`, tone: 'secondary', priority: 7 })
  // git 分支 + 脏文件数（surfaces.git 已有投影；旧 mock / 插件缺省时整段不画）。
  const git = (surfaces as Partial<RuntimeSurfaces>).git
  if (git?.repo === true && git.branch !== '') {
    left.push({
      kind: 'text',
      id: 'git',
      text: `⎇ ${git.branch.length > 18 ? `${git.branch.slice(0, 17)}…` : git.branch}${git.dirtyFileCount > 0 ? `*${String(git.dirtyFileCount)}` : ''}`,
      tone: 'secondary',
      priority: 8,
      ...(git.dirtyFileCount > 0 ? { color: STATUS_COLOR.waiting } : {}),
    })
  }
  const backgroundWorks = (surfaces as Partial<RuntimeSurfaces>).backgroundWorks
  if (Array.isArray(backgroundWorks) && backgroundWorks.length > 0) {
    left.push({
      kind: 'text',
      id: 'background',
      text: `⚙ 后台 ${String(backgroundWorks.length)}`,
      tone: 'secondary',
      priority: 5,
    })
  }

  const right: StatusBarSegment[] = []
  if (config.ctx) right.push({ kind: 'text', id: 'ctx', text: `ctx ${ctxPct}`, tone: 'secondary', priority: 6, ...(ctxColor === undefined ? {} : { color: ctxColor }) })
  if (config.cwd && status.cwd !== undefined && status.cwd !== '')
    right.push({ kind: 'text', id: 'cwd', text: shortCwd(status.cwd), tone: 'secondary', priority: 9 })
  if (config.session)
    right.push({
      kind: 'text',
      id: 'session',
      text: status.sessionId === null ? '未打开会话' : `会话 ${shortId(status.sessionId)}`,
      tone: 'secondary',
      priority: 1,
    })
  const scheduled = (surfaces as Partial<RuntimeSurfaces>).scheduled
  if (Array.isArray(scheduled) && scheduled.length > 0) {
    right.push({
      kind: 'text',
      id: 'scheduled',
      text: `⏱ ${String(scheduled.length)} 计划`,
      tone: 'secondary',
      priority: 8,
    })
  }
  // 子代理 chip 只收当前会话派出去、还在干活的队友（0.6.65 收紧作用域）：
  // 收工即消失、切走会话即消失；跨会话动态只活在 /resume 行内状态点与 /agents。
  for (const chip of subagents) {
    right.push({
      kind: 'chip',
      id: `chip:${chip.sessionPath}`,
      sessionPath: chip.sessionPath,
      state: chip.state,
      priority: 8,
    })
  }

  // 自定义 provider（可多个）：追加到左组（若同 id 已有段则原位替换）；隐藏列表里的不渲染。
  const providerList = [
    ...(layout.provider === undefined ? [] : [layout.provider]),
    ...(layout.providers ?? []),
  ]
  for (const provider of providerList) {
    if (layout.hidden.includes(provider.id)) continue
    let text = ''
    try {
      text = sanitizeProviderText(provider.render())
    } catch {
      text = ''
    }
    if (input.budget !== undefined) {
      const budget = Math.max(10, Math.floor(input.budget))
      text = clipDisplay(text, Math.max(8, Math.floor(budget / 2)))
    }
    if (text === '') continue
    const providerSegment: StatusBarSegment = {
      kind: 'text',
      id: provider.id,
      text,
      tone: 'secondary',
      priority: provider.priority,
    }
    const replaceIn = (segments: StatusBarSegment[]): boolean => {
      const index = segments.findIndex((segment) => segment.id === provider.id)
      if (index < 0) return false
      segments[index] = providerSegment
      return true
    }
    if (!replaceIn(left) && !replaceIn(right)) left.push(providerSegment)
  }

  return applyStatusSegmentLayout({ left, right }, layout)
}

/** 段的显示宽度（chip 按渲染文本 `mark id` 算）。 */
const segmentWidth = (segment: FieldSegment): number => {
  if (segment.kind === 'chip') {
    return displayWidth(`${BACKGROUND_DOT[segment.state].mark} ${shortId(segment.sessionPath)}`)
  }
  return displayWidth(segment.text)
}

/** 一组段的总宽：段宽之和 + 段间 ` · ` 分隔（组内只有一段时没有分隔）。 */
const groupWidth = (segments: readonly FieldSegment[]): number =>
  segments.reduce((sum, segment) => sum + segmentWidth(segment), 0) +
  Math.max(0, segments.length - 1) * displayWidth(SEP.dot)

/**
 * 优先级丢段：左右组总宽（+ 最小 2 列组间缝）超出预算时，按 priority 从小到大
 * **整段**丢弃重算，直到放得下或没有可丢段。返回筛选后的两份列表（原数组不动）。
 */
function fitSegments(
  left: readonly FieldSegment[],
  right: readonly FieldSegment[],
  budget: number,
): { left: FieldSegment[]; right: FieldSegment[] } {
  let leftFitted = [...left]
  let rightFitted = [...right]
  const overflow = (): boolean => groupWidth(leftFitted) + groupWidth(rightFitted) + 2 > budget
  while (overflow()) {
    const droppable = [...leftFitted, ...rightFitted]
      .filter((segment) => segment.priority >= 0)
      .sort((a, b) => a.priority - b.priority)[0]
    if (droppable === undefined) break
    leftFitted = leftFitted.filter((segment) => segment !== droppable)
    rightFitted = rightFitted.filter((segment) => segment !== droppable)
  }
  return { left: leftFitted, right: rightFitted }
}

/** 后台会话芯片：一枚状态点 + 短 id，整枚可点，点了开那个会话的转录浮层。 */
function BackgroundChip({
  sessionPath,
  state,
  color,
  onOpen,
  registerClick,
}: {
  sessionPath: string
  state: RuntimeSnapshot['sessionStates'][string]
  color?: string
  onOpen: (sessionPath: string) => void
  registerClick?: RegisterClick
}): JSX.Element {
  const ref = useRef<DOMElement | null>(null)
  const dot = BACKGROUND_DOT[state]
  useClickRegion(ref, registerClick, (col, row, top, height) => {
    if (row < top || row >= top + height) return false
    // 同排还有别的 chip 与文本段：只查行不查列会让任何点击都命中第一个注册的
    // chip（0.6.66 实锤），列区间也要对上——量不到列就宁可无操作。
    const span = measuredSpan(ref.current)
    if (span === null || col < span.left || col >= span.left + span.width) return false
    onOpen(sessionPath)
    return true
  })
  return (
    <Box ref={ref} flexShrink={0}>
      <Text {...TEXT.label} color={color ?? dot.color} wrap="truncate-end">
        {dot.mark} {shortId(sessionPath)}
      </Text>
    </Box>
  )
}

export function StatusBar({
  status,
  surfaces,
  subagents,
  queued,
  config,
  layout,
  onOpenAgent,
  extras,
  registerClick,
}: {
  status: StatusView
  surfaces: RuntimeSurfaces
  subagents: RuntimeSnapshot['subagents']
  /**
   * 待投递条数（0.6.67）：回合跑动中提交的消息先在内核收件箱里排队，界面这边没有
   * 队列条可点，至少要看得见「我刚才那一句排上了」。数的是**整条收件箱**——用户输入
   * （`queued`）与机器通知（`notices`，队友汇报那类）都在等出账，只数前者会把通知漏掉。
   * 0 就不画这一段。
   */
  queued: number
  /** 段显隐（prefs.ui.statusBar；设置 → 终端界面 → 状态栏 子页可改）。 */
  config: StatusBarPrefsView
  /** 段顺序/隐藏/颜色/provider 覆盖（可选；不传时与旧版输出完全一致）。 */
  layout?: StatusBarLayout
  /** 点后台芯片：打开那个会话的转录浮层（子代理查看入口之一）。 */
  onOpenAgent?: (sessionPath: string) => void
  /** 插件槽位（tui.statusbar.extensions）：右组尾部的附加节点；缺省不占行。 */
  extras?: ReactNode
  registerClick?: RegisterClick
}): JSX.Element {
  const { stdout } = useStdout()
  // 自定义 provider 的定时刷新：intervalMs > 0 才订阅共享节拍器（无 provider 时零计时器）。
  const normalizedLayout = normalizeStatusBarLayout(layout)
  const refreshMs = Math.max(
    normalizedLayout.provider?.intervalMs ?? 0,
    ...(normalizedLayout.providers ?? []).map((provider) => provider.intervalMs ?? 0),
  )
  useTick(refreshMs > 0 ? refreshMs : 1000, refreshMs > 0)

  // 宽度预算 = 终端列 − root 的页边距；丢段后仍溢出才让 cwd/model 收缩截断。
  const budget = Math.max(10, (stdout?.columns ?? 100) - PAD.page * 2)
  const groups = buildStatusSegments({ status, surfaces, subagents, queued, config, layout, budget })
  const fitted = fitSegments(groups.left, groups.right, budget)
  const shrink = groupWidth(fitted.left) + groupWidth(fitted.right) + 2 > budget
  const flexible = (segment: FieldSegment): boolean =>
    shrink && segment.kind === 'text' && (segment.id === 'cwd' || segment.id === 'model')

  /** 一组段 → 带 ` · ` 分隔的节点序列；分隔钉死不缩，可缩的只有 cwd/model。 */
  const renderGroup = (segments: readonly FieldSegment[]): JSX.Element[] =>
    segments.map((segment, index) => (
      <Box key={segment.id} flexShrink={flexible(segment) ? 1 : 0}>
        {index > 0 ? (
          <Box flexShrink={0}>
            <Text {...TEXT.secondary}>{SEP.dot}</Text>
          </Box>
        ) : null}
        {segment.kind === 'chip' ? (
          <BackgroundChip
            sessionPath={segment.sessionPath}
            state={segment.state}
            color={segment.color}
            onOpen={onOpenAgent === undefined ? () => {} : onOpenAgent}
            registerClick={onOpenAgent === undefined ? undefined : registerClick}
          />
        ) : (
          <Text
            {...(segment.tone === 'label' ? TEXT.label : TEXT.secondary)}
            color={segment.color}
            wrap="truncate-end"
          >
            {segment.text}
          </Text>
        )}
      </Box>
    ))

  return (
    // 一行定高：条数恒定是选择器/视口几何的组成部分（`App` 的 statusbarLines 按 1 算）
    <Box justifyContent="space-between">
      <Box>{renderGroup(fitted.left)}</Box>
      <Box>
        {renderGroup(fitted.right)}
        {extras === undefined || extras === null ? null : extras}
      </Box>
    </Box>
  )
}
