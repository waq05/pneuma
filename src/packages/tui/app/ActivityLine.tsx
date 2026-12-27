/**
 * 通用直播活动行（P1 F3）：把旧的「压缩上下文中」单行升级成可复用的活动块——
 * 标题（运行中走 ShimmerText 扫光）、状态 spinner / 状态色、计时（秒/分）、最多 3 行
 * 详情、可点的后台作业行、底部打断提示（Esc 打断等）。
 *
 * - `idle` 不订阅任何计时器、不扫光（静态一行）；`animations=false` 降级为静态颜色。
 * - 所有内容按显示宽度裁成单行，块高只随 details / backgroundWorks 条数变，不随文本抖动。
 * - 后台作业行与打断提示行可点（几何由 `click.ts` 在点击时现量）。
 *
 * @module dsc-tui/app/ActivityLine
 */
import { useRef } from 'react'
import { Box, Text, useStdout } from 'ink'
import type { DOMElement } from 'ink'
import type { JSX, ReactNode } from 'react'
import { measuredSpan, useClickRegion, type RegisterClick } from './click.js'
import { displayWidth } from './display-width.js'
import { ShimmerText } from './motion.js'
import { useTick } from './ticker.js'
import { ACCENT, INDENT, PALETTE, STATUS_COLOR, TEXT, mixHex } from './theme.js'

/** 活动行的状态档。 */
export type ActivityLineStatus = 'thinking' | 'working' | 'approval' | 'question' | 'plan' | 'idle'

/** 后台作业行（与 `BackgroundWorkView` 同形状的子集）。 */
export interface ActivityBackgroundWork {
  id: string
  title: string
  kind: 'job' | 'terminal' | string
}

/** 活动行组件 props。 */
export interface ActivityLineProps {
  title: string
  /** 详情行（最多取前 3 行；每行裁成单行）。 */
  details?: readonly string[]
  /** 开工时刻（epoch ms）；`elapsedMs` 缺省时按当前时间算并每秒刷新。 */
  startedAt?: number
  /** 直接给耗时（毫秒）；给出时优先于 startedAt 且不挂计时器。 */
  elapsedMs?: number
  status: ActivityLineStatus
  /** 底部提示文案；缺省运行中为「Esc 打断」、空闲不显示；空串 = 不显示。 */
  interruptHint?: string
  backgroundWorks?: readonly ActivityBackgroundWork[]
  /** 点打断提示（或按键等价动作）。 */
  onInterrupt?: () => void
  /** 点某个后台作业行。 */
  onFocusBackground?: (id: string) => void
  /** 界面动效总开关（缺省开；关掉后标题/spinner 静态，计时仍更新）。 */
  animations?: boolean
  /** 内容列数（缺省按终端列扣页边距）。 */
  width?: number
  /** 插件槽位（tui.activity.extensions）：底部附加节点；缺省不占行。 */
  extras?: ReactNode
  registerClick?: RegisterClick
}

/** 纯函数产出的行模型（渲染与单测共用）。 */
export interface ActivityLineRow {
  kind: 'title' | 'detail' | 'background' | 'hint'
  /** 该行可见文本（title 行只含裁剪后的标题，前缀/耗时由组件拼）。 */
  text: string
  /** title 行的耗时文本（秒/分；没有耗时缺省）。 */
  elapsed?: string
  status?: ActivityLineStatus
  /** background 行对应的作业 id / kind（点击目标）。 */
  workId?: string
  workKind?: string
}

/** 纯函数入参（组件把自己算好的 elapsedMs 传进来）。 */
export interface ActivityLineRowsInput {
  title: string
  details?: readonly string[]
  elapsedMs?: number
  status: ActivityLineStatus
  interruptHint?: string
  backgroundWorks?: readonly ActivityBackgroundWork[]
  width: number
}

/** 运行中的状态（只有运行中才扫光/转 spinner/默认显示打断提示）。 */
const isRunning = (status: ActivityLineStatus): boolean => status !== 'idle'

/** 状态对应的静态字形与颜色。 */
const STATUS_META: Record<ActivityLineStatus, { glyph: string; color?: string; running: boolean }> = {
  thinking: { glyph: '◐', color: STATUS_COLOR.pending, running: true },
  working: { glyph: '◐', color: STATUS_COLOR.pending, running: true },
  approval: { glyph: '⚠', color: STATUS_COLOR.waiting, running: true },
  question: { glyph: '?', color: STATUS_COLOR.waiting, running: true },
  plan: { glyph: '☐', color: STATUS_COLOR.waiting, running: true },
  idle: { glyph: '●', color: STATUS_COLOR.idle, running: false },
}

const BRAILLE = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']
const BRAILLE_MS = 120
const SECONDS_MS = 1000

/** 按显示宽度裁单行（CJK 双宽安全），超宽补 `…`。 */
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

/** 压成单行（去换行、首尾裁掉）。 */
const oneLine = (text: string): string => text.replace(/\r?\n/g, ' ').trim()

/**
 * 耗时的人话格式（秒 / 分；与 ChatView 的思考耗时同口径，但 0 起显示 `0s` 而不是空串，
 * 因为活动行从第一刻就站在那里）。
 */
export function activityElapsed(elapsedMs: number): string {
  if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return '0s'
  const totalSeconds = Math.floor(elapsedMs / 1000)
  if (totalSeconds < 1) return '0s'
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  if (hours > 0) return `${String(hours)}h${String(minutes)}m`
  if (minutes > 0) return `${String(minutes)}m${String(seconds)}s`
  return `${String(seconds)}s`
}

/**
 * 生成活动行的行模型（纯函数）：title → details（最多 3 行）→ backgroundWorks → hint。
 * 所有行按 `width` 裁成单行；title 的裁剪宽度预留 spinner 前缀与耗时后缀，保证整行 ≤ width。
 */
export function activityLineRows(input: ActivityLineRowsInput): ActivityLineRow[] {
  const width = Math.max(4, Math.floor(Number.isFinite(input.width) ? input.width : 80))
  const running = isRunning(input.status)
  const elapsed = input.elapsedMs === undefined ? '' : activityElapsed(input.elapsedMs)
  const elapsedWidth = elapsed === '' ? 0 : 3 + displayWidth(elapsed)
  // 前缀是「字形 + 一个空格」= 2 列。
  const titleRoom = Math.max(1, width - 2 - elapsedWidth)
  const rows: ActivityLineRow[] = [
    {
      kind: 'title',
      text: clipDisplay(oneLine(input.title), titleRoom),
      ...(elapsed === '' ? {} : { elapsed }),
      status: input.status,
    },
  ]

  const details = (input.details ?? []).filter((line) => oneLine(line) !== '').slice(0, 3)
  for (const detail of details) {
    const text = `${' '.repeat(INDENT.detail)}${clipDisplay(oneLine(detail), Math.max(1, width - INDENT.detail))}`
    rows.push({ kind: 'detail', text })
  }

  for (const work of input.backgroundWorks ?? []) {
    const glyph = work.kind === 'terminal' ? '▣' : '⚙'
    const title = oneLine(work.title === '' ? work.id : work.title)
    rows.push({
      kind: 'background',
      text: `${glyph} ${clipDisplay(title, Math.max(1, width - 2))}`,
      workId: work.id,
      workKind: work.kind,
    })
  }

  const hint =
    input.interruptHint !== undefined
      ? oneLine(input.interruptHint)
      : running
        ? 'Esc 打断'
        : ''
  if (hint !== '') {
    rows.push({ kind: 'hint', text: clipDisplay(hint, width) })
  }
  return rows
}

/** 运行中的盲文 spinner（共享节拍；关动效时静态第一帧）。 */
function ActivitySpinner({
  color,
  pulse,
  animations,
}: {
  color: string
  pulse: boolean
  animations: boolean
}): JSX.Element {
  const frame = useTick(BRAILLE_MS, animations)
  if (!animations) return <Text color={color}>{BRAILLE[0]}</Text>
  const tone = pulse ? mixHex(PALETTE.brand, PALETTE.ice, (Math.sin(frame * 0.9) + 1) / 2) : color
  return <Text color={tone}>{BRAILLE[frame % BRAILLE.length]}</Text>
}

/** 可点的单行（背景作业 / 打断提示）：行对列也要对，量不到几何就不触发。 */
function ClickableRow({
  text,
  color,
  dim,
  onPress,
  registerClick,
}: {
  text: string
  color?: string
  dim?: boolean
  onPress?: () => void
  registerClick?: RegisterClick
}): JSX.Element {
  const ref = useRef<DOMElement | null>(null)
  useClickRegion(
    ref,
    onPress === undefined ? undefined : registerClick,
    onPress === undefined
      ? undefined
      : (col, row, top, height) => {
          if (row < top || row >= top + height) return false
          const span = measuredSpan(ref.current)
          if (span === null || col < span.left || col >= span.left + span.width) return false
          onPress()
          return true
        },
  )
  return (
    <Box ref={ref}>
      <Text color={color} dimColor={dim === true} wrap="truncate-end">
        {text}
      </Text>
    </Box>
  )
}

/**
 * 通用直播活动行：受控纯展示（计时与节拍器除外，不读 runtime 状态）。
 */
export function ActivityLine({
  title,
  details,
  startedAt,
  elapsedMs,
  status,
  interruptHint,
  backgroundWorks,
  onInterrupt,
  onFocusBackground,
  animations = true,
  width,
  extras,
  registerClick,
}: ActivityLineProps): JSX.Element {
  const { stdout } = useStdout()
  const columns = Math.max(
    12,
    Math.floor(width ?? Math.max(20, (stdout?.columns ?? 100) - 4)),
  )
  const meta = STATUS_META[status]
  const running = isRunning(status)
  const liveElapsed = running && elapsedMs === undefined && startedAt !== undefined
  // 计时读数每秒跳一格（共享 1s 节拍；没给 startedAt / idle / 关动效时不订阅）。
  useTick(SECONDS_MS, animations && liveElapsed)
  const effectiveElapsedMs =
    elapsedMs !== undefined
      ? elapsedMs
      : startedAt !== undefined && running
        ? Math.max(0, Date.now() - startedAt)
        : undefined

  const rows = activityLineRows({
    title,
    ...(details === undefined ? {} : { details }),
    ...(effectiveElapsedMs === undefined ? {} : { elapsedMs: effectiveElapsedMs }),
    status,
    ...(interruptHint === undefined ? {} : { interruptHint }),
    ...(backgroundWorks === undefined ? {} : { backgroundWorks }),
    width: columns,
  })
  const titleRow = rows.find((row) => row.kind === 'title')
  const detailRows = rows.filter((row) => row.kind === 'detail')
  const backgroundRows = rows.filter((row) => row.kind === 'background')
  const hintRow = rows.find((row) => row.kind === 'hint')

  const titleColor = meta.color
  const shimmer = running && animations
  const spinnerColor = titleColor ?? PALETTE.accent
  const spinning = status === 'thinking' || status === 'working'

  return (
    <Box flexDirection="column" width={columns} flexShrink={0}>
      <Box flexDirection="row">
        <Box flexShrink={0}>
          {running && spinning ? (
            <ActivitySpinner
              color={spinnerColor}
              pulse={status === 'thinking'}
              animations={animations}
            />
          ) : (
            <Text {...(running ? {} : TEXT.secondary)} color={meta.color}>
              {meta.glyph}
            </Text>
          )}
        </Box>
        <Box flexShrink={0}>
          <Text> </Text>
        </Box>
        <Box flexShrink={1} minWidth={0}>
          {shimmer ? (
            <ShimmerText
              text={titleRow?.text ?? ''}
              color={titleColor}
              animations={animations}
              bold
            />
          ) : (
            <Text
              {...(running ? { color: titleColor, bold: true } : { ...TEXT.secondary, color: titleColor })}
              wrap="truncate-end"
            >
              {titleRow?.text ?? ''}
            </Text>
          )}
        </Box>
        {titleRow?.elapsed === undefined ? null : (
          <Box flexShrink={0}>
            <Text {...TEXT.secondary}>{` · ${titleRow.elapsed}`}</Text>
          </Box>
        )}
      </Box>
      {detailRows.map((row, index) => (
        <Text key={`detail-${String(index)}`} {...TEXT.secondary} wrap="truncate-end">
          {row.text}
        </Text>
      ))}
      {backgroundRows.map((row) => {
        const clickable = onFocusBackground !== undefined && row.workId !== undefined
        return (
          <ClickableRow
            key={`work-${row.workId ?? row.text}`}
            text={row.text}
            color={clickable ? ACCENT : undefined}
            dim={!clickable}
            {...(clickable && row.workId !== undefined
              ? { onPress: () => onFocusBackground(row.workId!) }
              : {})}
            registerClick={registerClick}
          />
        )
      })}
      {hintRow === undefined ? null : (
        <ClickableRow
          text={hintRow.text}
          color={onInterrupt === undefined ? undefined : ACCENT}
          dim={onInterrupt === undefined}
          {...(onInterrupt === undefined ? {} : { onPress: onInterrupt })}
          registerClick={registerClick}
        />
      )}
      {extras === undefined || extras === null ? null : extras}
    </Box>
  )
}
