/**
 * 阶段组头的切换翻滚（对齐 ZCode `QueuedSummaryContent` 的队列与节奏）。
 *
 * 对照 `D:\zcode-code\ZCode\packages\ui\src\ToolCallBlocks\QueuedSummaryContent.tsx`：
 *   - `contentKey` 变了才换一条：旧内容向上退出、新内容从下方进入，300ms
 *     `cubic-bezier(0.4, 0, 0.2, 1)`（`dsc-step-roll-in/out`，样式见 views.css）；
 *   - 每条新内容至少停留 300ms 过渡 + 500ms 停留（共 800ms）；待播最多 2 条，
 *     队列满时只替换第二条（插队项）；主线程卡顿超过 250ms 时丢掉过期项、直接收敛到最新；
 *   - 同一个 key 内正文更新原地替换：不重播动画，也不换文本节点；
 *   - key 回退（`A → B → C → A` / 回退到已在队的 key）：当前项与队列里排在最新目标之后的
 *     过期快照全部丢弃，只留最新目标一条——组头的 `rollKey` 会在同组换工具时复用
 *     （`read|run → thinking → read|prep → read|run`），不收敛就会把过期阶段推上屏；
 *   - 关闭动画、`prefers-reduced-motion`、`data-motion='reduced'`、jsdom（没有
 *     `window.matchMedia`）下直接渲染最新内容，不挂定时器——现有单测与降级路径拿到的
 *     是同一份 DOM（没有第二份离开副本）。
 *
 * 为什么不引 `motion/react`：仓库没有这条依赖，这里只需要一次 300ms 的位移淡入淡出，
 * CSS keyframes + React 快照队列就能得到同一套观感，不往界面壳里再塞一个运行期包。
 *
 * @module dsc-ui-transcript/ui/queued-roll
 */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { usePrefersReducedMotion } from '@dsc/ui-primitives'

/** 新旧内容切换的过渡时长（毫秒），与 ZCode `SUMMARY_ROLL_TRANSITION_MS` 同值。 */
export const ROLL_TRANSITION_MS = 300
/** 新内容落位后的最短停留（毫秒），与 ZCode `SUMMARY_ROLL_HOLD_MS` 同值。 */
export const ROLL_HOLD_MS = 500
/** 一次切换的总周期（过渡 + 停留）。 */
export const ROLL_TOTAL_MS = ROLL_TRANSITION_MS + ROLL_HOLD_MS
/** 主线程卡顿判定（毫秒）：定时器晚到超过它且队列还有旧项时，直接跳到最新项。 */
export const ROLL_TIMER_DRIFT_SKIP_MS = 250
/** 待播队列上限（不含当前显示项）。 */
export const ROLL_MAX_PENDING = 2

/**
 * 决定这一拍该播哪些待播项（ZCode `resolveQueuedSummaryPlaybackQueue` 同口径）：
 * 卡顿恢复后不逐条补播过期内容，只播最后一条。
 */
export function resolveRollPlaybackQueue<T>(queuedContent: readonly T[], timerDriftMs: number): T[] {
  if (timerDriftMs > ROLL_TIMER_DRIFT_SKIP_MS && queuedContent.length > 1) {
    return queuedContent.slice(-1)
  }
  return [...queuedContent]
}

/**
 * 是否允许翻滚动画：显式开启 + 未要求减少动态效果 + 环境有媒体查询/CSS 动画引擎。
 *
 * jsdom 没有 `window.matchMedia`（tests/setup/dom.ts 不预埋桩）：直接渲染静态内容，
 * 既不在 DOM 里多留一份旧文案，也不挂定时器干扰单测。
 */
export function shouldAnimateQueuedRoll(input: {
  enabled: boolean
  reducedMotion: boolean
  canAnimate: boolean
}): boolean {
  return input.enabled && !input.reducedMotion && input.canAnimate
}

function getCurrentTimestamp(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now()
}

interface RollSnapshot {
  key: string
  content: ReactNode
  grow: boolean
}

export interface QueuedRollProps {
  /** 切换身份：变了才播翻滚（同 key 的正文更新原地替换）。 */
  contentKey: string
  /** 当前内容。 */
  content: ReactNode
  /** 是否允许翻滚：仅运行中的组；已定稿 / 存量组直接渲染最新内容。 */
  enabled: boolean
  /**
   * 是否让滚性格吃掉整行剩余宽度（有实时详情时为真：详情占满、箭头贴行尾；
   * 无详情时为假：收缩到标题宽度，箭头紧贴标题）。
   */
  grow?: boolean
}

export function QueuedRoll(props: QueuedRollProps): ReactNode {
  const reduced = usePrefersReducedMotion()
  const canAnimate = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
  if (!shouldAnimateQueuedRoll({ enabled: props.enabled, reducedMotion: reduced, canAnimate })) {
    return <>{props.content}</>
  }
  return (
    <AnimatedRoll contentKey={props.contentKey} content={props.content} grow={props.grow === true} />
  )
}

function AnimatedRoll({
  contentKey,
  content,
  grow,
}: {
  contentKey: string
  content: ReactNode
  grow: boolean
}): ReactNode {
  const [displayed, setDisplayed] = useState<RollSnapshot>(() => ({ key: contentKey, content, grow }))
  const [leaving, setLeaving] = useState<RollSnapshot | null>(null)
  const [enteredOnce, setEnteredOnce] = useState(false)
  const displayedRef = useRef<RollSnapshot>({ key: contentKey, content, grow })
  const queuedRef = useRef<RollSnapshot[]>([])
  /** 上一次显示项的 key：key 回退到它时，队列里排着的中间项都已过期。 */
  const previousKeyRef = useRef<string | null>(null)
  const animationTimerRef = useRef<number | null>(null)
  const leaveTimerRef = useRef<number | null>(null)
  const isAnimatingRef = useRef(false)

  useEffect(() => {
    const clearAnimationTimer = (): void => {
      if (animationTimerRef.current !== null) {
        window.clearTimeout(animationTimerRef.current)
        animationTimerRef.current = null
      }
    }
    const clearLeaveTimer = (): void => {
      if (leaveTimerRef.current !== null) {
        window.clearTimeout(leaveTimerRef.current)
        leaveTimerRef.current = null
      }
    }
    const enqueue = (snapshot: RollSnapshot): void => {
      const queue = queuedRef.current
      // 回退到上一帧显示项（A → B → C → A）：正在播与排队的都已过期，只留这一条。
      if (previousKeyRef.current === snapshot.key) {
        queuedRef.current = [snapshot]
        return
      }
      const existingIndex = queue.findIndex((item) => item.key === snapshot.key)
      if (existingIndex >= 0) {
        // 回退到已在队的 key：它后面的待播项都已过期，一并截掉；同 key 内容刷新成最新。
        queuedRef.current = [...queue.slice(0, existingIndex), snapshot]
        return
      }
      if (queue.length === 0) {
        queuedRef.current = [snapshot]
        return
      }
      // 最多当前项 + 两条待播：第一条待播不可覆盖，新项只能替换第二条（插队项）。
      queuedRef.current = [queue[0]!, snapshot].slice(0, ROLL_MAX_PENDING)
    }
    const promote = (snapshot: RollSnapshot): void => {
      const previous = displayedRef.current
      if (previous.key !== snapshot.key) {
        previousKeyRef.current = previous.key
        setLeaving(previous)
        clearLeaveTimer()
        leaveTimerRef.current = window.setTimeout(() => {
          leaveTimerRef.current = null
          setLeaving(null)
        }, ROLL_TRANSITION_MS)
      }
      displayedRef.current = snapshot
      setDisplayed(snapshot)
      setEnteredOnce(true)
      isAnimatingRef.current = true
      clearAnimationTimer()
      const expectedTimerAt = getCurrentTimestamp() + ROLL_TOTAL_MS
      animationTimerRef.current = window.setTimeout(() => {
        isAnimatingRef.current = false
        animationTimerRef.current = null
        const queuedContent = queuedRef.current
        const timerDrift = getCurrentTimestamp() - expectedTimerAt
        const nextQueue = resolveRollPlaybackQueue(queuedContent, timerDrift)
        const [nextQueued, ...restQueued] = nextQueue
        if (nextQueued === undefined) {
          queuedRef.current = []
          return
        }
        queuedRef.current = restQueued
        promote(nextQueued)
      }, ROLL_TOTAL_MS)
    }

    const nextContent: RollSnapshot = { key: contentKey, content, grow }
    if (displayedRef.current.key === nextContent.key) {
      // 同 key：只更新已提交快照；渲染直接取最新 props（见 rendered），不在 effect 里 setState。
      displayedRef.current = nextContent
      // 回退到当前显示项：先前排队的待播项全部过期，清掉，避免定时器到点把旧内容推上屏。
      queuedRef.current = []
      return
    }
    if (isAnimatingRef.current) {
      enqueue(nextContent)
      return
    }
    if (queuedRef.current.length > 0) {
      enqueue(nextContent)
      return
    }
    promote(nextContent)
    // 依赖里放 content / grow：父组件每次渲染都是新节点。同 key 分支只写 ref，不触发额外渲染；
    // 只有 key 变化才提交状态（与 ZCode 的 useEffect([content]) 同一套写法）。
  }, [contentKey, content, grow])

  useEffect(() => {
    return () => {
      if (animationTimerRef.current !== null) window.clearTimeout(animationTimerRef.current)
      if (leaveTimerRef.current !== null) window.clearTimeout(leaveTimerRef.current)
    }
  }, [])

  // 同 key 的正文更新直接取最新输入；切换 / 排队期间显示冻结的快照。
  const rendered =
    contentKey === displayed.key ? { key: contentKey, content, grow } : displayedRef.current
  return (
    <span className="step-fold-roll" data-roll-grow={rendered.grow ? '1' : undefined}>
      {leaving === null ? null : (
        <span
          key={`leave-${leaving.key}`}
          className="step-fold-roll-item"
          data-roll-state="leaving"
          data-roll-leave="1"
          aria-hidden="true"
        >
          {leaving.content}
        </span>
      )}
      <span
        key={rendered.key}
        className="step-fold-roll-item"
        data-roll-state="current"
        data-roll-enter={enteredOnce ? '1' : undefined}
      >
        {rendered.content}
      </span>
    </span>
  )
}
