/**
 * 转录视口：把一段条目按**行**滚动地画在定高区域里，右侧带轮数刻度栏。
 *
 * 结构（自上而下）：
 *   [上占位 spacer] + [窗口内的条目] + [下占位 spacer]
 *   整叠内容 `flexShrink={0}` + `marginBottom={-shift}`，装在定高、`overflowY="hidden"`、
 *   `justifyContent="flex-end"` 的裁剪盒里——尾锚定 + 负 margin 就是逐行滚动（ink 按行
 *   裁切越界文本，见 `render-node-to-output.js` / `output.js`），折行也跟着走，不用自己算。
 *   spacer 让内容总高恒等于估算总行数，于是「视口顶落在第几行」就是全部滚动状态。
 *
 * 滚动状态是 **视口顶的内容行号 `top`**（null = 跟尾）而不是「距尾部多少行」：队友还在
 * 往尾部写的时候，距尾部计数会被新内容推着走——你正读到的地方会被顶下去；钉住顶行号才
 * 站得住（在顶部以上的条目已定稿、不可变，所以钉住是稳的）。
 *
 * 行高表：渲染前从上一帧量到的行里取真值（`measuredHeight`），没量过的用估算
 * （`scroll-model.estimateLines`）；内容宽度一改（刻度栏出现/消失）表就整表作废。
 * settled 条目不可变，所以量到一次就永久有效；只有 live 尾每帧重测。
 *
 * 视口行数由调用方按帧几何算好传进来（浮层是「帧行数 − 状态栏 − 浮层框架」，聊天是
 * 「帧行数 − 状态栏 − 聊天框架」），不在这里量，免得首帧拿不到数。
 *
 * @module dsc-tui/app/TranscriptViewport
 */
import { Box, Text, useStdout } from 'ink'
import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react'
import type { DOMElement } from 'ink'
import type { JSX, ReactNode } from 'react'
import type { TranscriptEntry } from '@pneuma/runtime/contract.js'
import { absoluteLeft, absoluteTop, measuredHeight, type RegisterClick } from './click.js'
import {
  activeTurnIndex,
  anchorAtRow,
  disclosureVariant,
  estimateLines,
  HeightCache,
  isEntryExpanded,
  layoutViewport,
  railEligible,
  railGeometry,
  RAIL_MIN_COLUMNS,
  RAIL_WIDTH,
  rowOfAnchor,
  turnJumpTarget,
  type EstimateOptions,
  type ScrollAnchor,
  type TurnMark,
  type ViewportLayout,
} from './scroll-model.js'
import {
  DISCLOSURE_FRAME_MS,
  disclosureFinished,
  disclosureHeight,
} from './disclosure-motion.js'
import { useTick } from './ticker.js'
import { TimelineRail } from './TimelineRail.js'
import {
  extractSelection,
  moveSelection,
  normalizeSelection,
  selectionEmpty,
  selectionForDoubleClick,
  selectionForDrag,
  selectionForTripleClick,
  type SelectableLine,
  type SelectionDirection,
  type SelectionPoint,
  type TranscriptSelection,
} from './transcript-selection.js'
import { entryVisualLines } from './entry-visual-lines.js'
import { createLayoutCache, entryLayoutKey } from './layout-cache.js'
import { displayWidth } from './display-width.js'
import { GAP, INDENT, TEXT } from './theme.js'

/** 流头部（聊天区的欢迎块）在行高表里的哨兵 id——它不是真条目，但占行、要参与排版。 */
const LEADING_ID = -1_000_000

/** 一次展开/收起补间的运行时状态（行高在 33ms 节拍上从 from 插值到 to）。 */
interface DisclosureTransition {
  id: number
  /** 目标展开态（true = 正在展开，false = 正在收起）。 */
  target: boolean
  from: number
  to: number
  startedAt: number
  /** 当前裁剪行数（每拍更新，渲染与布局都用它）。 */
  height: number
  /** 内层内容是否已经提交过一帧（提交前量到的还是旧内容的自然高度）。 */
  ready: boolean
}

/** 一次滚轮 = 几行（终端一格滚轮不分行，三行是「一格看得出动了」的最小值）。 */
export const WHEEL_LINES = 3

/**
 * 一轮的题面正文行号：跳过用户条目顶部的 USER_TOP_GAP 空行。
 * 跳轮/刻度对齐/上下键都用这一份口径，避免「题面已在顶」被误判成仍在中段而原地不动。
 */
function promptTopOf(turn: TurnMark, entries: readonly TranscriptEntry[]): number {
  const entry = entries[turn.index]
  return turn.top + (entry?.kind === 'user' && entry.internal !== true ? 1 : 0)
}

/** 视口对外的手柄：App 的键位与鼠标处理打这里（视口自己持有滚动状态）。 */
export interface TranscriptViewportApi {
  /** 按行滚：正数往上（看更早的）。 */
  scrollLines: (delta: number) => void
  /** 跳到上/下一轮。 */
  jumpTurn: (direction: 'up' | 'down') => void
  /** 跳到指定轮。 */
  jumpToTurn: (index: number) => void
  /** 回到底部（跟尾）。 */
  toTail: () => void
  /** 跳到最顶（Ctrl+Home）。 */
  toTop: () => void
  /** 翻一页的行数（一屏减一行；视口行数自己量的，调用方不必知道）。 */
  page: () => number
  /** 是不是贴着最新。 */
  atTail: () => boolean
  /** 离开尾部阅读期间有没有新内容（胶囊区分「新活动」）。 */
  unseenActivity: () => boolean
  /** 把某条条目的第 line 行（条目内 0 基）滚到视口顶（搜索跳转用）。 */
  scrollToEntryLine: (entryId: number, line: number) => void
  /** 鼠标按下开始选区（col/row 是 SGR 1 基屏幕坐标；clickCount 2/3 = 选词/整行）。返回是否命中转录区。 */
  beginSelection: (col: number, row: number, clickCount?: 1 | 2 | 3) => boolean
  /** 拖动更新选区活动端（越界自动滚动一行并夹到边缘）。 */
  dragSelection: (col: number, row: number) => void
  /** 松手结束拖动（空选区不保留）。 */
  endSelection: () => void
  /** 清空选区。 */
  clearSelection: () => void
  /** 当前是否有非空选区。 */
  hasSelection: () => boolean
  /** 取选区文本（无选区返回空串）。 */
  getSelectionText: () => string
  /** Shift+方向键 / Vim 复制模式：移动活动端扩展选区（无选区时从当前视口底行建锚）。返回是否命中转录区。 */
  extendSelection: (direction: SelectionDirection) => boolean
  /** 设置/替换当前选区（Vim 模式或恢复用）；null/空清空。 */
  setSelection: (selection: TranscriptSelection | null) => void
  /** 当前选区坐标（Vim 复制模式/浮层提示用）。 */
  getSelection: () => TranscriptSelection | null
  /** 当前条目表按可见布局铺平的选区行（Vim 复制模式/测试用）。 */
  selectableLines: () => SelectableLine[]
  /** 当前阅读锚点（null = 跟尾；会话阅读位置存取用）。 */
  getAnchor: () => ScrollAnchor | null
  /** 恢复阅读锚点（null = 回尾）。 */
  setAnchor: (anchor: ScrollAnchor | null) => void
  /** 当前这份布局（测试与探针读）。 */
  layout: () => ViewportLayout | null
}

export interface TranscriptViewportProps {
  /** 全量条目（顺序即时间序）。 */
  entries: TranscriptEntry[]
  /** 没画刻度栏时可用的内容宽度（列）——调用方按帧几何扣掉边框与内边距。 */
  maxWidth: number
  /**
   * 视口行数。省略 = **自己量**（聊天区下面是会变高的卡片与输入区，算不出固定值）：
   * 先用一个宽松的默认值起排（尾锚定不受它影响，画面本来就是对的），量到真值后重排一次。
   */
  viewportLines?: number
  /** 终端总列数（刻度栏门槛与它自己占的列数用）。 */
  columns: number
  /**
   * 刻度栏**居中**用的高度（省略 = 视口行数）。视口行数会随页脚变（「回到底部」胶囊、
   * 草稿行数），按它居中会让整块刻度每滚一下挪一格；调用方传一个「只在终端改变尺寸时才变」
   * 的高度（聊天区是「帧高 − 状态栏」），刻度栏就静止了。
   */
  railCenterLines?: number
  /**
   * 思考块当前是不是展开的：只影响**没量到过的**条目的行数估算（一条思考块展开态十几行、
   * 折叠态只画两行）。估错了会连带「跳过段」的高度一起错，表现出来就是「滚轮前几格不动、
   * 再滚一下弹回底部」。
   */
  expandThinking?: boolean
  /** 每块思考/工具卡的展开覆盖（选区/搜索的可见行映射用，与聊天区同源）。 */
  thinkingOverrides?: ReadonlyMap<number, boolean>
  toolOverrides?: ReadonlyMap<number, boolean>
  toolDefaultOpen?: boolean
  /**
   * 界面动效总开关（展开/收起补间）。缺省开，但只在真 TTY 生效——
   * 非 TTY（快照/管道/测试）与 reduced-motion 下瞬时切换，保证整屏断言稳定。
   */
  animations?: boolean
  /**
   * 一条条目怎么画（第二参=当前内容列宽；第三参=当前选区，用于反显；
   * 第四参=开合补间期间的强制展开态，动画里收起也保留展开内容直到收完）。
   */
  renderEntry: (
    entry: TranscriptEntry,
    width: number,
    selection?: TranscriptSelection | null,
    expandedOverride?: boolean,
  ) => ReactNode
  /** 画不画右侧刻度栏（浮层画；窄屏由 `railEligible` 再判一次）。 */
  showRail?: boolean
  registerClick?: RegisterClick
  /** 「是不是贴着最新」变化时回调（聊天那颗回到底部的胶囊用）。 */
  onAtTailChange?: (atTail: boolean) => void
  /** 阅读中来了新活动时回调（回到底部胶囊据此显示「新活动」）。 */
  onUnseenActivityChange?: (unseen: boolean) => void
  /** 选区有无变化时回调（回看浮层据此显示选区操作提示）。 */
  onSelectionChange?: (hasSelection: boolean) => void
  /** 阅读锚点变化时回调（null = 跟尾；会话阅读位置保存/恢复用）。 */
  onAnchorChange?: (anchor: ScrollAnchor | null) => void
  /** 插件槽位：条目行尾附加内容（tui.transcript.extensions）。 */
  rowExtras?: (entry: TranscriptEntry) => ReactNode
  /** 没有条目时的占位文案。 */
  emptyHint?: string
  /**
   * 挂在**流最顶上**的块（聊天区的启动欢迎页）：随内容一起从顶上滚走，所以它是流里的
   * 第一个「条目」（占行、参与行高表），不是固定表头。
   */
  leading?: ReactNode
  /** 视口顶部固定的内容（浮层标题行这类，不参与滚动）。 */
  header?: (layout: ViewportLayout) => ReactNode
  /**
   * **浮在视口第一行上**的钉住块（聊天的「当前轮题面」）：零高容器 + 负 `marginTop`，压在
   * 内容第一行上，而不是挤掉一行。
   *
   * 为什么不占一行（两条都是用户报过的）：占一行会改内容坐标——同样格数滚上去再滚回来就差
   * 一行到不了底；也会把右侧刻度栏整体推下去一格（「上下滑动时刻度会上下晃」）。浮上去之后
   * 视口、刻度、滚动坐标全部不动，代价是**可见内容少一行**（与 dsh 挤掉一行的观感一致）。
   *
   * 只有滚离尾部（`top !== null`）时才给「当前轮」；第三参是正文列宽（盖满第一行用）。
   */
  pinned?: (active: TurnMark, layout: ViewportLayout, width: number) => ReactNode
  /** 视口底部固定的内容（提示行、回到底部胶囊）。 */
  footer?: ReactNode
  /**
   * 当前会话的身份（切换会话时变化）。
   *
   * 为什么不能用首条条目的 id 代替：条目 id 由 adapter 按 `seq` 发号，每个会话都从 1 开始，
   * 换会话后首条 id 仍然是 1，复位条件永远不成立（审查抓到过）。
   */
  conversationKey?: string
}

export const TranscriptViewport = forwardRef<TranscriptViewportApi, TranscriptViewportProps>(
  function TranscriptViewport(
    { entries, maxWidth, viewportLines, columns, railCenterLines, expandThinking, thinkingOverrides, toolOverrides, toolDefaultOpen, animations = true, renderEntry, showRail = false, registerClick, onAtTailChange, onUnseenActivityChange, onSelectionChange, onAnchorChange, rowExtras, emptyHint, leading, header, pinned, footer, conversationKey },
    ref,
  ): JSX.Element {
    /** 视口顶的**内容锚点**（哪一条的第几行）；null = 跟尾（新内容长出来就一直跟着尾巴）。 */
    const [anchor, setAnchor] = useState<ScrollAnchor | null>(null)
    const anchorRef = useRef<ScrollAnchor | null>(null)
    anchorRef.current = anchor
    /** 转录选区（内容坐标：entryId + 条目内视觉行 + UTF-16 列偏移）。 */
    const [selection, setSelection] = useState<TranscriptSelection | null>(null)
    const selectionRef = useRef<TranscriptSelection | null>(null)
    selectionRef.current = selection
    /** 供选区映射读的最新内容宽度与展开态（回调闭包里不捕获旧值）。 */
    const contentWidthRef = useRef(20)
    const selectionOptionsRef = useRef({
      thinkingOverrides,
      toolOverrides,
      toolDefaultOpen,
      expandThinking: expandThinking === true,
    })
    selectionOptionsRef.current = {
      thinkingOverrides,
      toolOverrides,
      toolDefaultOpen,
      expandThinking: expandThinking === true,
    }
    /** 阅读中（anchor !== null）来了新内容：不清视口，只置这一位，由胶囊提示。 */
    const [unseen, setUnseen] = useState(false)
    const unseenRef = useRef(false)
    unseenRef.current = unseen
    /** 条目内容指纹：id + 文本长度 + 状态（流式增量 / 新条目都算「新活动」）。 */
    const fingerprint = entries
      .map((entry) => {
        const text = 'text' in entry && typeof entry.text === 'string' ? entry.text : ''
        const status = entry.kind === 'tool' ? entry.call.status : entry.kind === 'subagent' ? entry.sub.state : ''
        return `${entry.id}:${entry.kind}:${text.length}:${status}`
      })
      .join('\u0001')
    const lastFingerprint = useRef(fingerprint)
    useEffect(() => {
      if (lastFingerprint.current === fingerprint) return
      lastFingerprint.current = fingerprint
      if (anchorRef.current !== null) setUnseen(true)
    }, [fingerprint])
    useEffect(() => {
      if (anchor === null) setUnseen(false)
    }, [anchor])
    useEffect(() => {
      unseenRef.current = unseen
      onUnseenActivityChange?.(unseen)
    }, [unseen, onUnseenActivityChange])
    useEffect(() => {
      onSelectionChange?.(!selectionEmpty(selection))
    }, [selection, onSelectionChange])
    useEffect(() => {
      onAnchorChange?.(anchor)
    }, [anchor, onAnchorChange])
    /** 自己量到的裁剪盒高度（`viewportLines` 省略时用；`flexGrow` 撑出来的高度量不到就先用默认）。 */
    const [selfLines, setSelfLines] = useState(0)
    const boxRef = useRef<DOMElement | null>(null)
    const lines = viewportLines ?? (selfLines > 0 ? selfLines : 30)
    /** 行高表（宽度变了自动作废）。 */
    const heights = useRef<HeightCache>(new HeightCache()).current
    const nodes = useRef(new Map<number, DOMElement | null>())
    /** 补间期间的内层内容节点：量它的自然高度来校准目标行数（外层被裁剪固定高度）。 */
    const contentNodes = useRef(new Map<number, DOMElement | null>())
    const atTail = useRef(true)
    /** 本轮量到「与估算不符」的条数（>0 就要按真值重排一次）。 */
    const fixups = useRef(0)
    const [, setPass] = useState(0)
    const fixupDone = useRef(false)
    /** 展开/收起补间状态（id → 过渡）。 */
    const transitions = useRef(new Map<number, DisclosureTransition>())
    /** 上一次见到的展开目标（props 算出来的目标态），用来识别「刚点了开/合」。 */
    const lastTargets = useRef(new Map<number, boolean>())
    /** 上一帧真正渲染出来的内容展开态：量高时按它取变体，不能用刚变的新目标写旧高度。 */
    const renderedStates = useRef(new Map<number, boolean>())
    const { stdout } = useStdout()
    const motionOn = animations !== false && stdout?.isTTY === true

    // 流头部当成一条「伪条目」参与排版：占它的行、跟着滚，但不进窗口的 renderEntry
    const layoutEntries: TranscriptEntry[] =
      leading === undefined
        ? entries
        : [{ kind: 'system', id: LEADING_ID, text: '' } as TranscriptEntry, ...entries]
    /** id → 条目（量到真值时查它的估算值）。 */
    const byId = new Map(layoutEntries.map((entry) => [entry.id, entry]))
    /** 估算口径：必须与实际渲染口径一致（逐条开合 + 全局默认 + 动画裁剪行覆盖）。 */
    const disclosureOptions: EstimateOptions = {
      expandThinking: expandThinking === true,
      toolDefaultOpen: toolDefaultOpen === true,
      ...(thinkingOverrides === undefined ? {} : { thinkingOverrides }),
      ...(toolOverrides === undefined ? {} : { toolOverrides }),
    }

    // 刻度栏先按列数定「要不要给它留位」；画不画再按轮数/内容高度复核（不画就把列还给正文）
    const wantRail = showRail && columns >= RAIL_MIN_COLUMNS
    const width = Math.max(20, maxWidth - (wantRail ? RAIL_WIDTH : 0))
    const widthChanged = heights.useWidth(width)
    // 换会话/换宽度后的第一帧：上一帧的实测节点属于旧会话或旧宽度，不能写回刚清空的表。
    const previousConversationRef = useRef(conversationKey)
    const conversationChanged = previousConversationRef.current !== conversationKey
    if (conversationChanged) {
      previousConversationRef.current = conversationKey
      heights.clear()
    }
    const staleMeasurements = widthChanged || conversationChanged
    if (staleMeasurements) {
      transitions.current.clear()
      lastTargets.current.clear()
      renderedStates.current.clear()
      fixupDone.current = false
    }

    // ── 展开/收起补间：识别目标变化 → 记录起始/目标行数 ──────────────────────
    const now = Date.now()
    const presentDisclosureIds = new Set<number>()
    for (const entry of layoutEntries) {
      if (entry.kind !== 'thinking' && entry.kind !== 'tool') continue
      presentDisclosureIds.add(entry.id)
      const target = isEntryExpanded(entry, disclosureOptions)
      const previous = lastTargets.current.get(entry.id)
      if (previous === undefined) {
        lastTargets.current.set(entry.id, target)
        continue
      }
      if (previous === target) continue
      lastTargets.current.set(entry.id, target)
      fixupDone.current = false
      if (!motionOn) {
        transitions.current.delete(entry.id)
        continue
      }
      const oldOptions: EstimateOptions = { ...disclosureOptions, expandedOverride: previous }
      const newOptions: EstimateOptions = { ...disclosureOptions, expandedOverride: target }
      const existing = transitions.current.get(entry.id)
      // 中途反向（展开一半又点收起）：从「上一帧真正画出来的裁剪高度」接着动，
      // 不用当前墙上时间重算（重算会把还没画出来的进度算进去，画面先跳一截再反向）。
      const currentHeight = existing === undefined ? undefined : existing.height
      const from =
        currentHeight ??
        heights.get(entry.id, disclosureVariant(entry, oldOptions)) ??
        estimateLines(entry, width, oldOptions)
      const to =
        heights.get(entry.id, disclosureVariant(entry, newOptions)) ??
        estimateLines(entry, width, newOptions)
      if (from === to) {
        transitions.current.delete(entry.id)
        continue
      }
      transitions.current.set(entry.id, {
        id: entry.id,
        target,
        from,
        to,
        startedAt: now,
        height: from,
        ready: false,
      })
    }
    // 折叠/换条目/换会话后清掉不再存在的条目状态，免得旧 id 复用时认错。
    for (const id of [...transitions.current.keys()]) {
      if (!presentDisclosureIds.has(id)) transitions.current.delete(id)
    }
    for (const id of [...lastTargets.current.keys()]) {
      if (!presentDisclosureIds.has(id)) lastTargets.current.delete(id)
    }

    // 动画中的目标行数校准：内层内容已提交后，用它量到的自然高度替换估算，
    // 避免展开收尾时差一两行又跳一下。
    if (!staleMeasurements) {
      for (const transition of [...transitions.current.values()]) {
        if (!transition.ready) continue
        const entry = byId.get(transition.id)
        const natural = measuredHeight(contentNodes.current.get(transition.id))
        if (entry === undefined || natural === null || natural <= 0) continue
        heights.set(
          transition.id,
          natural,
          disclosureVariant(entry, { ...disclosureOptions, expandedOverride: true }),
        )
        if (transition.target && natural !== transition.to) transition.to = natural
      }
    }

    // 推进补间：到点的移出过渡表（这一帧就按目标态渲染），其余写回当前裁剪高度。
    const animatedRows = new Map<number, number>()
    const finishedNow = new Set<number>()
    for (const transition of [...transitions.current.values()]) {
      if (disclosureFinished(now - transition.startedAt)) {
        transitions.current.delete(transition.id)
        finishedNow.add(transition.id)
        if (transition.target) {
          const entry = byId.get(transition.id)
          if (entry !== undefined) {
            heights.set(
              transition.id,
              transition.to,
              disclosureVariant(entry, { ...disclosureOptions, expandedOverride: true }),
            )
          }
        }
        continue
      }
      transition.height = disclosureHeight(transition.from, transition.to, now - transition.startedAt)
      animatedRows.set(transition.id, transition.height)
    }
    // 有补间时才订阅共享节拍器（30fps）；最后一个补间结束就退订，静默时零计时器。
    useTick(DISCLOSURE_FRAME_MS, motionOn && transitions.current.size > 0)

    // 渲染前先把上一帧量到的行数收进行高表：这一帧的布局就能用上真值。
    // （读的是上一帧的 yoga 几何——`click.ts` 的命中判定也是这么「用的时候才量」。）
    // 只有「首次量到、且与估算不符」才记一笔重排请求：纯文本条目估算本来就准，不必多排，
    // 否则流式增量（每条都要新量一次）会把提交次数拖着翻倍。
    if (!staleMeasurements) {
      for (const [id, node] of nodes.current) {
        // 补间中的外层高度是裁剪高度，不是条目自然高度；收尾这一帧也先跳过，
        // 等目标内容真正提交后再量（否则会把旧裁剪高度写进目标变体）。
        if (transitions.current.has(id) || finishedNow.has(id)) continue
        const measured = measuredHeight(node)
        if (measured === null) continue
        const entry = byId.get(id)
        if (entry === undefined) continue
        const renderedState = renderedStates.current.get(id)
        const variantOptions: EstimateOptions =
          renderedState === undefined
            ? disclosureOptions
            : { ...disclosureOptions, expandedOverride: renderedState }
        const variant = disclosureVariant(entry, variantOptions)
        const known = heights.get(id, variant)
        heights.set(id, measured, variant)
        if (known !== undefined) continue
        if (estimateLines(entry, width, variantOptions) !== measured) fixups.current += 1
      }
    }

    const layoutOptions: EstimateOptions = {
      ...disclosureOptions,
      ...(animatedRows.size > 0 ? { rowOverrides: animatedRows } : {}),
    }
    // 布局：锚点 → 视口顶行号 → 窗口切片与滚动量。刻度栏占不占位要按「画出来没有」
    // 复核，所以可能按两个宽度各排一次（`railOn` 为假时把 2 列还给正文，下一帧就正）。
    const measuredLayout = layoutViewport(layoutEntries, heights, { width, viewportLines: lines, anchor, ...layoutOptions })
    const railOn =
      wantRail &&
      railEligible({
        columns,
        turnCount: measuredLayout.turns.length,
        viewportLines: lines,
        contentLines: measuredLayout.totalLines,
      })
    const layout =
      railOn || !wantRail
        ? measuredLayout
        : layoutViewport(layoutEntries, heights, { width: maxWidth, viewportLines: lines, anchor, ...layoutOptions })
    const windowEntries = layoutEntries.slice(layout.start, layout.end)
    const turns = layout.turns
    const activeIndex = activeTurnIndex(turns, layout.shift, layout, lines)
    const viewportTop = Math.max(0, layout.totalLines - lines - layout.shift)
    /** 本帧提交后的内容展开态（供下一帧测量按变体记账，以及校准内层自然高度）。 */
    const renderedNow = new Map<number, boolean>()
    for (const entry of layoutEntries) {
      if (entry.kind !== 'thinking' && entry.kind !== 'tool') continue
      const active = transitions.current.has(entry.id)
      renderedNow.set(
        entry.id,
        active ? true : (lastTargets.current.get(entry.id) ?? isEntryExpanded(entry, disclosureOptions)),
      )
    }
    /** 目标展开态指纹：切换开合后补排一帧，让量高把新变体的真值写进表。 */
    const targetSignature = layoutEntries
      .filter((entry) => entry.kind === 'thinking' || entry.kind === 'tool')
      .map((entry) => `${String(entry.id)}:${isEntryExpanded(entry, disclosureOptions) ? '1' : '0'}`)
      .join(',')
    const lastTargetSignature = useRef(targetSignature)
    // 刻度栏照 dsh：块纵向居中、两头的箭头永远画（没有目标画暗色），窗口贴尾时钉在最新。
    // 居中高度用调用方给的稳定值（视口行数会随页脚变化，按它居中会「滚动时刻度上下晃」）
    const geometry = railOn
      ? railGeometry({
          turnCount: turns.length,
          activeIndex,
          rows: lines,
          centerRows: railCenterLines,
          atBottom: layout.shift === 0,
          viewportTop,
          maxTop: layout.maxShift,
          turnTops: turns.map((turn) => promptTopOf(turn, layoutEntries)),
        })
      : null
    // 轮数不够（<2 轮）或画不下就整列不画——右边空着，正文也不必让位
    const contentWidth = railOn ? width : maxWidth
    contentWidthRef.current = contentWidth
    // 浮在视口第一行上的钉住块（只在滚离尾部、且真有当前轮时给）：内容坐标不动，它只是压在第一行上
    const activeTurn = turns[activeIndex]
    const pinnedNode =
      pinned === undefined || layout.top === null || activeTurn === undefined
        ? null
        : pinned(activeTurn, layout, contentWidth)

    // 手柄与夹界都读「刚画出去的那一帧」：键位/鼠标发生在帧之后，读到的是最新值
    const layoutRef = useRef(layout)
    layoutRef.current = layout
    const linesRef = useRef(lines)
    linesRef.current = lines
    /** 本帧参与排版的条目（含流头部伪条目）：滚动手柄按行号换算锚点时要查它。 */
    const layoutEntriesRef = useRef(layoutEntries)
    layoutEntriesRef.current = layoutEntries

    /**
     * 往上/往下滚 delta 行（正数 = 往更早的看）。
     *
     * 两条都踩过（用户报的「连滚不动 + 突然弹回底部」）：
     * - **必须用函数式更新**：终端把连续几格滚轮合并成一包是常态，一个任务里会连着调
     *   好几次；若每次都读「上一次渲染时的位置」来算，几次都从同一个基准起算，最后只有
     *   一格生效——五格滚轮只走三行。函数式更新拿的是累积后的最新值，几格就是几格。
     * - **行号算完立刻换成锚点**：行号是估算坐标系里的坐标，跳过段一旦被量到真值就缩水，
     *   同一个行号指的内容会变；钉成「哪一条的第几行」之后，跳过段怎么变视线都不动
     *   （见 `scroll-model.ScrollAnchor`）。
     */
    const scrollLines = useCallback((delta: number) => {
      setAnchor((previous) => {
        const current = layoutRef.current
        const entries = layoutEntriesRef.current
        const from = previous === null ? current.maxShift : rowOfAnchor(current.rows, entries, previous)
        const next = Math.max(0, Math.min(current.maxShift, from - delta))
        return anchorAtRow(current.rows, entries, next, current.maxShift)
      })
    }, [])

    const jumpToTurn = useCallback((index: number) => {
      const current = layoutRef.current
      const turn = current.turns[index]
      if (turn === undefined) return
      // 锚在题面正文行（跳过 USER_TOP_GAP）：跳轮后题面贴视口顶，钉住浮层正好盖住它，
      // 下一行就是回复首行；锚在空行会多顶一行空白。
      const maxTop = Math.max(0, current.totalLines - linesRef.current)
      const row = Math.min(promptTopOf(turn, layoutEntriesRef.current), maxTop)
      setAnchor(anchorAtRow(current.rows, layoutEntriesRef.current, row, current.maxShift))
    }, [])

    /** 刻度悬停读数条上的题面预览（轮下标 → 该轮题面首行；读的是上一帧的布局与条目表）。 */
    const turnPreview = useCallback((turn: number): string | null => {
      const mark = layoutRef.current.turns[turn]
      const entry = mark === undefined ? undefined : layoutEntriesRef.current[mark.index]
      if (entry === undefined || entry.kind !== 'user') return null
      return entry.text.replace(/\s+/g, ' ').trim()
    }, [])

    const jumpTurn = useCallback(
      (direction: 'up' | 'down') => {
        const current = layoutRef.current
        const viewport = Math.max(0, current.totalLines - lines - current.shift)
        // 箭头的目标与刻度栏用同一条纯函数（`[`/`]` 键与点击不会给出不同的落点）
        const next = turnJumpTarget({
          turnCount: current.turns.length,
          activeIndex: activeTurnIndex(current.turns, current.shift, current, lines),
          direction,
          viewportTop: viewport,
          maxTop: current.maxShift,
          turnTops: current.turns.map((turn) => promptTopOf(turn, layoutEntriesRef.current)),
        })
        if (next !== null) jumpToTurn(next)
      },
      [jumpToTurn, lines],
    )

    /** 显示列（0 基）→ 文本 UTF-16 偏移（贴到最近的字符边界）。 */
    function offsetAtDisplayCol(text: string, col: number): number {
      if (col <= 0 || text === '') return 0
      let width = 0
      let index = 0
      while (index < text.length) {
        const code = text.codePointAt(index) ?? 0
        const char = String.fromCodePoint(code)
        const w = displayWidth(char)
        if (width + w > col) return col - width >= w / 2 ? index + char.length : index
        width += w
        index += char.length
      }
      return text.length
    }

    /** 当前条目表按可见布局铺平的选区行表（与复制/双击选词同源）。 */
    const visualCache = useRef(createLayoutCache<SelectableLine[]>({ maxEntries: 256 })).current
    const selectionLines = useCallback((): SelectableLine[] => {
      const opt = selectionOptionsRef.current
      const width = contentWidthRef.current
      const realEntries = layoutEntriesRef.current.filter((entry) => entry.id !== LEADING_ID)
      const out: SelectableLine[] = []
      for (const entry of realEntries) {
        const expandedThinking =
          entry.kind === 'thinking'
            ? (opt.thinkingOverrides?.get(entry.id) ?? opt.expandThinking)
            : undefined
        const expandedTool =
          entry.kind === 'tool'
            ? opt.toolOverrides?.has(entry.id) === true
              ? opt.toolOverrides.get(entry.id) === true
              : opt.toolDefaultOpen === true
            : undefined
        const key = entryLayoutKey(entry, width, {
          ...(expandedThinking === undefined ? {} : { expandedThinking }),
          ...(expandedTool === undefined ? {} : { expandedTool }),
          showAffordance: true,
          extra: 'selection',
        })
        const visual = visualCache.getOrCompute(key, () =>
          entryVisualLines(entry, {
            width,
            ...(expandedThinking === undefined ? {} : { expandedThinking }),
            ...(expandedTool === undefined ? {} : { expandedTool }),
            showAffordance: true,
          }),
        )
        for (const line of visual) out.push({ entryId: line.entryId, line: line.line, text: line.text })
      }
      return out
    }, [visualCache])

    /** 视口内局部坐标 → 选区点（越界内容行夹到内容边界）。 */
    function pointAtLocal(localCol: number, localRow: number): SelectionPoint | null {
      const current = layoutRef.current
      const entries = layoutEntriesRef.current
      const viewport = Math.max(1, linesRef.current)
      const contentTop = Math.max(0, current.totalLines - viewport - current.shift)
      const maxRow = Math.max(0, current.totalLines - 1)
      const contentRow = Math.max(0, Math.min(maxRow, contentTop + localRow))
      let walk = 0
      const opt = selectionOptionsRef.current
      for (let index = 0; index < entries.length; index += 1) {
        const height = current.rows[index] ?? 0
        if (contentRow < walk + height) {
          const entry = entries[index]!
          if (entry.id === LEADING_ID) return null
          const rowInEntry = contentRow - walk
          const expandedThinking =
            entry.kind === 'thinking'
              ? (opt.thinkingOverrides?.get(entry.id) ?? opt.expandThinking)
              : undefined
          const expandedTool =
            entry.kind === 'tool'
              ? opt.toolOverrides?.has(entry.id) === true
                ? opt.toolOverrides.get(entry.id) === true
                : opt.toolDefaultOpen === true
              : undefined
          const visual = entryVisualLines(entry, {
            width: contentWidthRef.current,
            ...(expandedThinking === undefined ? {} : { expandedThinking }),
            ...(expandedTool === undefined ? {} : { expandedTool }),
            showAffordance: true,
          })
          const lineIndex = Math.max(0, Math.min(visual.length - 1, rowInEntry))
          const text = visual[lineIndex]?.text ?? ''
          return { entryId: entry.id, line: lineIndex, col: offsetAtDisplayCol(text, Math.max(0, localCol)) }
        }
        walk += height
      }
      return null
    }

    const beginSelection = useCallback((col: number, row: number, clickCount: 1 | 2 | 3 = 1): boolean => {
      const top = absoluteTop(boxRef.current)
      const left = absoluteLeft(boxRef.current)
      if (top === null || left === null) return false
      const localRow = row - 1 - top
      const localCol = col - 1 - left
      if (localRow < 0 || localRow >= linesRef.current || localCol < 0) return false
      const point = pointAtLocal(localCol, localRow)
      if (point === null) return false
      if (clickCount >= 2) {
        const lines = selectionLines()
        const selected =
          clickCount === 2 ? selectionForDoubleClick(lines, point) : selectionForTripleClick(lines, point)
        if (selected !== null) {
          const normalized = normalizeSelection(lines, selected)
          selectionRef.current = normalized
          setSelection(normalized)
          return true
        }
      }
      const created = selectionForDrag(point, point, 'char')
      selectionRef.current = created
      setSelection(created)
      return true
    }, [selectionLines])

    const dragSelection = useCallback((col: number, row: number): void => {
      const currentSelection = selectionRef.current
      if (currentSelection === null) return
      const top = absoluteTop(boxRef.current)
      const left = absoluteLeft(boxRef.current)
      if (top === null || left === null) return
      let localRow = row - 1 - top
      const localCol = Math.max(0, col - 1 - left)
      if (localRow < 0) {
        scrollLines(1)
        localRow = 0
      } else if (localRow >= linesRef.current) {
        scrollLines(-1)
        localRow = Math.max(0, linesRef.current - 1)
      }
      const point = pointAtLocal(localCol, localRow)
      if (point === null) return
      const next: TranscriptSelection = { ...currentSelection, active: point }
      selectionRef.current = next
      setSelection(next)
    }, [scrollLines])

    const endSelection = useCallback((): void => {
      if (selectionEmpty(selectionRef.current)) {
        selectionRef.current = null
        setSelection(null)
      }
    }, [])

    /**
     * Shift+方向键 / Vim 复制模式扩选活动端。没有选区时以「当前视口最底可见行行尾」为锚，
     * 扩选后若活动端移出可见区就把视口滚到它那一行（上下都跟手）。
     */
    const extendSelection = useCallback((direction: SelectionDirection): boolean => {
      const lines = selectionLines()
      if (lines.length === 0) return false
      const current = selectionRef.current
      let base: TranscriptSelection
      if (current === null || selectionEmpty(current)) {
        const now = layoutRef.current
        const viewport = Math.max(1, linesRef.current)
        const top = Math.max(0, now.totalLines - viewport - now.shift)
        const bottomRow = Math.max(0, Math.min(now.totalLines - 1, top + viewport - 1))
        const point =
          pointAtLocal(contentWidthRef.current, bottomRow - top) ??
          (lines[0] === undefined
            ? { entryId: -1, line: 0, col: 0 }
            : { entryId: lines[0].entryId, line: lines[0].line, col: lines[0].text.length })
        base = selectionForDrag(point, point, 'char')
      } else {
        base = current
      }
      const next = normalizeSelection(lines, moveSelection(base, lines, direction))
      selectionRef.current = next
      setSelection(next)
      // 让活动端留在可见区（只移动必要的行数；不改变跟尾状态以外的东西）
      const layoutNow = layoutRef.current
      const entries = layoutEntriesRef.current
      const index = entries.findIndex((entry) => entry.id === next.active.entryId)
      if (index >= 0) {
        let row = 0
        for (let at = 0; at < index; at += 1) row += layoutNow.rows[at] ?? 0
        row += Math.max(0, Math.min(next.active.line, Math.max(0, (layoutNow.rows[index] ?? 1) - 1)))
        const viewport = Math.max(1, linesRef.current)
        const top = Math.max(0, layoutNow.totalLines - viewport - layoutNow.shift)
        if (row < top) scrollLines(top - row)
        else if (row >= top + viewport) scrollLines(-(row - (top + viewport - 1)))
      }
      return true
    }, [scrollLines, selectionLines])

    const replaceSelection = useCallback((next: TranscriptSelection | null): void => {
      if (next === null || selectionEmpty(next)) {
        selectionRef.current = null
        setSelection(null)
        return
      }
      const normalized = normalizeSelection(selectionLines(), next)
      selectionRef.current = normalized
      setSelection(normalized)
    }, [selectionLines])

    const clearSelection = useCallback((): void => {
      selectionRef.current = null
      setSelection(null)
    }, [])

    const getSelectionText = useCallback((): string => {
      const current = selectionRef.current
      if (current === null || selectionEmpty(current)) return ''
      return extractSelection(selectionLines(), current)
    }, [selectionLines])

    useImperativeHandle(
      ref,
      (): TranscriptViewportApi => ({
        scrollLines,
        jumpTurn,
        jumpToTurn,
        toTail: () => setAnchor(null),
        toTop: () => {
          const current = layoutRef.current
          const at = anchorAtRow(current.rows, layoutEntriesRef.current, 0, current.maxShift)
          setAnchor(at)
        },
        page: () => Math.max(1, linesRef.current - 1),
        atTail: () => layoutRef.current.shift === 0,
        unseenActivity: () => unseenRef.current,
        scrollToEntryLine: (entryId: number, line: number) => {
          const current = layoutRef.current
          const entries = layoutEntriesRef.current
          const index = entries.findIndex((entry) => entry.id === entryId)
          if (index === -1) return
          let row = 0
          for (let at = 0; at < index; at += 1) row += current.rows[at] ?? 0
          row += Math.max(0, Math.min(line, Math.max(0, (current.rows[index] ?? 1) - 1)))
          const clamped = Math.max(0, Math.min(current.maxShift, row))
          setAnchor(anchorAtRow(current.rows, entries, clamped, current.maxShift))
        },
        beginSelection,
        dragSelection,
        endSelection,
        clearSelection,
        hasSelection: () => !selectionEmpty(selectionRef.current),
        getSelectionText,
        extendSelection,
        setSelection: replaceSelection,
        getSelection: () => selectionRef.current,
        selectableLines: () => selectionLines(),
        getAnchor: () => anchorRef.current,
        setAnchor: (next: ScrollAnchor | null) => {
          setAnchor(next)
        },
        layout: () => layoutRef.current,
      }),
      [beginSelection, clearSelection, dragSelection, endSelection, extendSelection, getSelectionText, jumpToTurn, jumpTurn, replaceSelection, scrollLines, selectionLines],
    )

    const atTailNow = layout.shift === 0
    useEffect(() => {
      if (atTail.current === atTailNow) return
      atTail.current = atTailNow
      onAtTailChange?.(atTailNow)
    }, [atTailNow, onAtTailChange])

    /**
     * 量到的真值要「落地一次」：首帧的位置全是估算出来的，排完这一帧才拿到真实行高——
     * 不重排一次，首屏就可能停在错误的行上（试过：可视区里出现半屏空占位）。
     *
     * 补排**只做一次**（`fixupDone`）：这一帧新量到的行会让窗口整体平移，平移又量到
     * 一批新行，每次都「与估算不符」就每次都再补一帧——补排会自己喂自己，一路撞到
     * React 的嵌套更新上限（表现为 `Maximum update depth exceeded`，提交率从 ~12 次/秒
     * 飙到 85 以上）。首屏对齐只需要落地一次，之后的行高由下一口合并快照（≤80ms）带上。
     */
    /**
     * 换了会话要重新允许补排一次。
     *
     * `fixupDone` 是老死不复位的，而这个组件在聊天区是同一个实例复用（切会话不重建）：
     * 不复位的话，新会话首屏不会再补排，「可视区里半屏空占位」那个老毛病会回来。
     * 复位键用会话身份（条目 id 每个会话都从 1 起，不能拿来判）。
     */
    useEffect(() => {
      fixupDone.current = false
      // 换会话：旧锚点属于上一份条目表，不能按下标硬搬到新会话（整表换人就该回尾）。
      setAnchor(null)
      setUnseen(false)
      setSelection(null)
    }, [conversationKey])
    // 每次提交后：补间里的内层内容已真正画出来，下一帧可以量它的自然高度；
    // 同时记下本帧的渲染展开态，供测量循环按「产生这个高度的状态」记进对应变体。
    useEffect(() => {
      for (const transition of transitions.current.values()) transition.ready = true
      renderedStates.current = renderedNow
    })
    useEffect(() => {
      if (lastTargetSignature.current === targetSignature) return
      lastTargetSignature.current = targetSignature
      setPass((current) => current + 1)
    }, [targetSignature])
    useEffect(() => {
      if (viewportLines !== undefined) return
      const measured = measuredHeight(boxRef.current)
      if (measured === null || measured === selfLines) return
      setSelfLines(measured)
    })
    useEffect(() => {
      if (fixupDone.current || fixups.current === 0) return
      fixupDone.current = true
      fixups.current = 0
      setPass((current) => current + 1)
    })

    return (
      <Box flexDirection="column" flexGrow={1} minHeight={0}>
        {header?.(layout)}
        <Box flexDirection="row" minHeight={0} flexGrow={1}>
          <Box
            ref={boxRef}
            flexDirection="column"
            width={contentWidth}
            {...(viewportLines === undefined ? { flexGrow: 1, minHeight: 0 } : { height: viewportLines, flexShrink: 0 })}
            overflowY="hidden"
            justifyContent="flex-end"
          >
            <Box flexDirection="column" flexShrink={0} gap={GAP.none} marginBottom={-layout.shift}>
              {layout.aboveLines > 0 ? <Box height={layout.aboveLines} flexShrink={0} /> : null}
              {windowEntries.map((entry) => {
                const transition = transitions.current.get(entry.id)
                if (transition === undefined) {
                  return (
                    <Box
                      key={entry.id}
                      ref={(node: DOMElement | null) => {
                        if (node === null) nodes.current.delete(entry.id)
                        else nodes.current.set(entry.id, node)
                      }}
                      flexDirection="column"
                      flexShrink={0}
                      gap={GAP.none}
                    >
                      {entry.id === LEADING_ID ? leading : renderEntry(entry, contentWidth, selection)}
                      {entry.id === LEADING_ID || rowExtras === undefined ? null : rowExtras(entry)}
                    </Box>
                  )
                }
                // 补间期间：外层固定成当前裁剪高度并裁掉溢出，内层保留展开内容（收藏起时
                // 内容不提前卸载，否则 1fr→0 那种「高度先归零」的闪会重演）。
                return (
                  <Box
                    key={entry.id}
                    ref={(node: DOMElement | null) => {
                      if (node === null) nodes.current.delete(entry.id)
                      else nodes.current.set(entry.id, node)
                    }}
                    flexDirection="column"
                    flexShrink={0}
                    gap={GAP.none}
                    height={transition.height}
                    overflowY="hidden"
                  >
                    <Box
                      ref={(node: DOMElement | null) => {
                        if (node === null) contentNodes.current.delete(entry.id)
                        else contentNodes.current.set(entry.id, node)
                      }}
                      flexDirection="column"
                      flexShrink={0}
                      gap={GAP.none}
                    >
                      {entry.id === LEADING_ID
                        ? leading
                        : renderEntry(entry, contentWidth, selection, true)}
                      {entry.id === LEADING_ID || rowExtras === undefined ? null : rowExtras(entry)}
                    </Box>
                  </Box>
                )
              })}
              {layout.belowLines > 0 ? <Box height={layout.belowLines} flexShrink={0} /> : null}
              {layoutEntries.length === 0 ? (
                <Box marginLeft={INDENT.detail}>
                  <Text {...TEXT.secondary}>{emptyHint ?? '（这个会话还没有条目）'}</Text>
                </Box>
              ) : null}
              {/* 钉住块：零高容器里的 1 行，负 margin 把它抬到裁剪盒第一行上（`-(行数 + 滚动量)`：
                  内容列底部的行减这么多正好是第一行）。**排在最后**才画在内容之上。 */}
              {pinnedNode === null ? null : (
                <Box height={0} flexShrink={0}>
                  <Box marginTop={-(lines + layout.shift)} flexDirection="column">
                    {pinnedNode}
                  </Box>
                </Box>
              )}
            </Box>
          </Box>
          {/* 这一列在正文**右侧**（照 dsh-TUI 的位置；用户在右边找它）：≥2 轮画轮数刻度，
              一轮的会话整列不画（没有可跳的目标，画出来只是噪音） */}
          {geometry !== null ? (
            <TimelineRail
              geometry={geometry}
              registerClick={registerClick}
              onPickTurn={jumpToTurn}
              turnText={turnPreview}
            />
          ) : null}
        </Box>
        {footer}
      </Box>
    )
  },
)
