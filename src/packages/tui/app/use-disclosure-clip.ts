/**
 * 通用开合行高补间 hook（非转录视口：差异块 / 计划卡等）。
 *
 * 与 `TranscriptViewport` 的补间同一套时长与曲线（`disclosure-motion.ts`）：
 * - 目标变化时从「上一帧画出来的高度」起算，中点反向也能平滑接上；
 * - 动画期间内容保持展开态（`expanded: true`），收起不会提前卸载导致闪一下；
 * - 目标高度优先用上一帧实测的自然高度（`contentRef` 指向内层不裁剪的内容盒），
 *   没有实测时退回调用方给的估算；
 * - `enabled=false` 时瞬时切换，不订阅节拍器。
 *
 * @module dsc-tui/app/use-disclosure-clip
 */
import { useEffect, useRef } from 'react'
import type { RefObject } from 'react'
import type { DOMElement } from 'ink'
import { measuredHeight } from './click.js'
import {
  DISCLOSURE_FRAME_MS,
  disclosureFinished,
  disclosureHeight,
} from './disclosure-motion.js'
import { useTick } from './ticker.js'

export interface DisclosureClipState {
  /** 动画中的裁剪行高；undefined = 不裁剪，按内容自然高度。 */
  height: number | undefined
  /** 内容按展开态渲染（收起动画未结束时仍为 true）。 */
  expanded: boolean
  /** 是否正在补间。 */
  animating: boolean
}

interface ClipTransition {
  from: number
  to: number
  startedAt: number
  height: number
  target: boolean
  /** 内层内容是否已经按本帧内容提交过（提交前量到的还是旧内容）。 */
  ready: boolean
}

/**
 * @param target - 目标展开态。
 * @param estimateHeight - 估算给定展开态的行数（没有实测时用）。
 * @param enabled - 是否启用动画（非 TTY / 关闭动效时传 false）。
 * @param contentRef - 指向内层内容盒（与裁剪盒分开：外层定高裁剪，内层 flexShrink=0 保留自然高）。
 */
export function useDisclosureClip(
  target: boolean,
  estimateHeight: (expanded: boolean) => number,
  enabled: boolean,
  contentRef: RefObject<DOMElement | null>,
): DisclosureClipState {
  const lastTarget = useRef(target)
  /** 上一帧实测到的自然高度（按内容展开态分键；与动画裁剪高度无关）。 */
  const heights = useRef<{ collapsed?: number; expanded?: number }>({})
  /** 上一帧提交的内层内容展开态。 */
  const renderedExpanded = useRef(target)
  const transition = useRef<ClipTransition | null>(null)
  const now = Date.now()

  // 1. 量上一帧提交的内层内容自然高度（读的是 yoga 上一帧几何）。
  const measured = measuredHeight(contentRef.current)
  if (measured !== null && measured > 0) {
    if (renderedExpanded.current) heights.current.expanded = measured
    else heights.current.collapsed = measured
  }

  // 2. 目标变化 → 起一段补间（从当前显示高度开始）。
  if (target !== lastTarget.current) {
    const previousTarget = lastTarget.current
    lastTarget.current = target
    if (!enabled) {
      transition.current = null
    } else {
      const existing = transition.current
      const from =
        existing !== null && !disclosureFinished(now - existing.startedAt)
          ? existing.height
          : (previousTarget ? heights.current.expanded : heights.current.collapsed) ??
            Math.max(1, Math.round(estimateHeight(previousTarget)))
      const to =
        (target ? heights.current.expanded : heights.current.collapsed) ??
        Math.max(1, Math.round(estimateHeight(target)))
      if (from === to) {
        transition.current = null
      } else {
        transition.current = {
          from,
          to,
          startedAt: now,
          height: from,
          target,
          ready: false,
        }
      }
    }
  }

  // 3. 内层已提交一帧后，用实测高度校准目标（展开时内容自然高度 = 目标高度）。
  let active = transition.current
  if (active !== null && active.ready && active.target) {
    const natural = heights.current.expanded
    if (natural !== undefined && natural > 0 && natural !== active.to) active.to = natural
  }

  // 4. 推进补间 / 到点收尾。
  if (active !== null) {
    if (disclosureFinished(now - active.startedAt)) {
      transition.current = null
      active = null
    } else {
      active.height = disclosureHeight(active.from, active.to, now - active.startedAt)
    }
  }
  useTick(DISCLOSURE_FRAME_MS, enabled && transition.current !== null)

  const animating = transition.current !== null
  const expanded = animating ? true : target
  // 提交后：标记补间内容已可见，并记下本帧内层内容的展开态。
  useEffect(() => {
    const current = transition.current
    if (current !== null) current.ready = true
    renderedExpanded.current = animating ? true : target
  })
  return {
    height: animating ? transition.current!.height : undefined,
    expanded,
    animating,
  }
}
