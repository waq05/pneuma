/**
 * 动效共用的运行时小件：reduced-motion 判定、停靠卡进/退场过渡。
 *
 * 为什么单独收一份：`prefers-reduced-motion` 在 CSS 里已有全局兜底，但 JS 驱动的
 * 粒子/星光/画布动画必须自己查；`data-motion='reduced'`（设置 → 外观 → 动效的总开关）
 * 和系统媒体查询是「或」关系，两边都关才算允许动。各插件自己抄一套判定，迟早出现
 * 「设置关了但星光还在跑」「系统关了但扫光没停」。
 *
 * @module dsc-ui-shell/ui-primitives/motion
 */
import { useEffect, useRef, useState, type ReactNode } from 'react'

/** 现在是否应当降级为静态（系统减少动态效果或用户在设置里关掉总开关）。 */
export function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined') return false
  if (typeof document !== 'undefined' && document.documentElement.dataset.motion === 'reduced') {
    return true
  }
  return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

/** 订阅上述判定：系统媒体查询翻转、或 `data-motion` 被 `applyAppearance` 改写时重渲染。 */
export function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState<boolean>(() => prefersReducedMotion())
  useEffect(() => {
    if (typeof window === 'undefined') return undefined
    const update = (): void => {
      setReduced(prefersReducedMotion())
    }
    const media = typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)')
      : null
    media?.addEventListener?.('change', update)
    const observer = typeof MutationObserver === 'undefined'
      ? null
      : new MutationObserver(update)
    observer?.observe(document.documentElement, { attributes: true, attributeFilter: ['data-motion'] })
    return () => {
      media?.removeEventListener?.('change', update)
      observer?.disconnect()
    }
  }, [])
  return reduced
}

/**
 * 底部停靠卡（审批 / 计划 / 提问 / 队列 / 通知）的统一进/退场包装。
 *
 * 为什么不在各自组件里写 keyframes：
 *   - 进场：mount 后 260ms 上浮（`--dsc-dur-enter`，`[0.23,1,0.32,1]`）
 *   - 退场：父级把 `show` 置 false 时不能立刻卸载，要先播 180ms 淡出再消失；
 *     这里缓存最后一次 children，在退场期间继续画它。
 * 只动 opacity/transform，不改布局高度；reduced-motion 时直接卸载/无动画入场。
 */
export function DockTransition({
  show,
  children,
  className,
}: {
  show: boolean
  children: ReactNode
  className?: string
}): ReactNode {
  const reduced = usePrefersReducedMotion()
  const [mounted, setMounted] = useState(show)
  const [leaving, setLeaving] = useState(false)
  const lastChildren = useRef<ReactNode>(children)
  if (show) lastChildren.current = children

  useEffect(() => {
    if (show) {
      setMounted(true)
      setLeaving(false)
      return undefined
    }
    if (!mounted) return undefined
    if (reduced) {
      setMounted(false)
      setLeaving(false)
      return undefined
    }
    setLeaving(true)
    const timer = window.setTimeout(() => {
      setMounted(false)
      setLeaving(false)
    }, 180)
    return () => window.clearTimeout(timer)
  }, [show, mounted, reduced])

  if (!mounted) return null
  return (
    <div
      className={`dsc-dock-transition${leaving ? ' dsc-dock-leaving' : ''}${className === undefined ? '' : ` ${className}`}`}
      data-dock-state={leaving ? 'leaving' : 'entered'}
    >
      {show ? children : lastChildren.current}
    </div>
  )
}

/**
 * 状态读数的逐字翻牌（ZCode `FlipMetricValue` 的轻量版）：数值变了才翻，160ms。
 * 外层 `aria-label` 给读屏完整原文，内层字符 aria-hidden，避免逐字朗读。
 */
export function FlipMetric({ value, className }: { value: string; className?: string }): ReactNode {
  const chars = Array.from(value)
  return (
    <span
      className={`dsc-flip-metric${className === undefined ? '' : ` ${className}`}`}
      role="text"
      aria-label={value}
    >
      {chars.map((ch, index) => (
        <span key={index} className="dsc-flip-cell" aria-hidden="true">
          <span key={`${String(index)}-${ch}`} className="dsc-flip-char">
            {ch}
          </span>
        </span>
      ))}
    </span>
  )
}
