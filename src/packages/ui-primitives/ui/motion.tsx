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
 * 浮层/菜单的进/退场包装：`show` 转 false 时先留着上一帧播 180ms 退场动画再卸载。
 *
 * 用 render 函数而不是包一层 div：浮层大多是绝对定位、还有 `> .model-pop` 这类直连子级
 * 选择器，多套一层盒子会改定位/选择器命中的是哪个元素。`children(leaving)` 的 `leaving`
 * 交给消费方挂到 `data-leaving`，CSS 据此切退场 keyframes。
 *
 * 纯 DOM 测试环境（jsdom 没有 `window.matchMedia` / CSS 动画引擎）里不等待：转 false 立即
 * 卸载，避免“关闭后立刻断言卸载”的用例被 180ms 延时拖成假红；真实浏览器/Electron 里
 * `matchMedia` 恒存在，退场动画正常播。
 */
export function Presence({
  show,
  children,
  exitMs = 180,
}: {
  show: boolean
  children: (leaving: boolean) => ReactNode
  exitMs?: number
}): ReactNode {
  const reduced = usePrefersReducedMotion()
  const animate = typeof window !== 'undefined' && typeof window.matchMedia === 'function' && !reduced
  const [mounted, setMounted] = useState(show)
  const [leaving, setLeaving] = useState(false)
  const lastRender = useRef<((leaving: boolean) => ReactNode) | null>(null)
  if (show) lastRender.current = children
  useEffect(() => {
    if (show) {
      setMounted(true)
      setLeaving(false)
      return undefined
    }
    if (!mounted) return undefined
    if (!animate) {
      setMounted(false)
      setLeaving(false)
      return undefined
    }
    setLeaving(true)
    const timer = window.setTimeout(() => {
      setMounted(false)
      setLeaving(false)
    }, exitMs)
    return () => window.clearTimeout(timer)
  }, [show, mounted, animate, exitMs])

  // show 初次翻 true 时 mounted 还是 false（effect 要到提交后才跑）：这一刻必须直接画
  // children，不能让浮层晚一帧挂载——父组件的聚焦/量宽 effect 都挂在 show 这个依赖上，
  // 晚一帧它们拿到的 ref 还是 null。
  if (!mounted && !show) return null
  if (show) return children(false)
  const render = lastRender.current
  return render === null ? null : render(leaving)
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
