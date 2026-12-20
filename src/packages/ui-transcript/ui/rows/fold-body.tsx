/**
 * 思考行与工具卡共用的折叠体（ZCode `CollapsibleContent` 的轻量同构）。
 *
 * 为什么收成一份：两边原来各写一份 `{open ? <div>…</div> : null}`，展开/收起都是瞬时
 * 跳变；对齐 ZCode 之后两边要共享同一套时序——
 *   - 展开：量实测高度，0 → px 高度动画 + 内层 opacity 0 → 1，结束后高度清回 auto
 *     （思考还在直播吐字时继续长高，不会被固定高度裁掉）；
 *   - 收起：px → 0 + 内层 opacity 1 → 0，**内容延迟 300ms 才卸载**（ZCode 的
 *     `REASONING_CONTENT_COLLAPSE_UNMOUNT_DELAY_MS` / `TOOL_CONTENT_COLLAPSE_UNMOUNT_DELAY_MS`）；
 *   - 可打断：收起动画跑到一半又点开（或反向），从**当前屏幕高度 / 当前透明度**接着跑；
 *   - 收起时焦点若在正文里，先移回行头（`returnFocusRef`），键盘用户不丢位置；
 *   - `prefers-reduced-motion` 或 `data-motion='reduced'` 时直接切换，不播放动画；
 *   - jsdom 没有 `Element.prototype.animate`，也走同步切换（测试不依赖动画引擎）。
 *
 * 高度动画为什么不走 CSS：CSS `grid 0fr → 1fr` 的终点按过渡起点内容高度算，流式内容
 * 一长就被裁剪（见 `views.css` 的教训）；纯 CSS `height: auto → 0` 又不可过渡。这里用
 * Web Animations API 写明确像素关键帧，时长与缓动读取 `tokens.css` 的
 * `--dsc-dur-disclosure` / `--dsc-ease-disclosure`（无样式表环境回落 300ms / ease-in-out）。
 *
 * @module dsc-ui-shell/plugins/transcript/rows/fold-body
 */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { prefersReducedMotion } from '@dsc/ui'

/** 无样式表环境（jsdom / 首帧）的兜底：与 tokens.css 的 `--dsc-dur-disclosure` 同值。 */
const FALLBACK_DURATION_MS = 300
const FALLBACK_EASE = 'ease-in-out'

/** 读折叠动效令牌；读不到就用 ZCode 同款 300ms ease-in-out。 */
function readDisclosureTiming(): { durationMs: number; easing: string } {
  if (typeof document === 'undefined' || typeof window === 'undefined') {
    return { durationMs: FALLBACK_DURATION_MS, easing: FALLBACK_EASE }
  }
  const style = window.getComputedStyle(document.documentElement)
  const rawDuration = style.getPropertyValue('--dsc-dur-disclosure').trim()
  const rawEase = style.getPropertyValue('--dsc-ease-disclosure').trim()
  let durationMs = FALLBACK_DURATION_MS
  if (rawDuration !== '') {
    const value = Number.parseFloat(rawDuration)
    if (Number.isFinite(value)) {
      durationMs = rawDuration.endsWith('ms') ? value : rawDuration.endsWith('s') ? value * 1000 : value
    }
  }
  return { durationMs, easing: rawEase === '' ? FALLBACK_EASE : rawEase }
}

/** 此刻能不能播动画：降级设置优先，其次是浏览器支持（jsdom 没有 Element.animate）。 */
function canAnimate(element: HTMLElement): boolean {
  return typeof element.animate === 'function' && !prefersReducedMotion()
}

export interface CollapsibleBodyProps {
  /** 逻辑开合状态（行头 `aria-expanded` 跟的是它；收起动画期间 DOM 仍挂 300ms）。 */
  open: boolean
  /** 外层容器类名（`.think-body` / `.tool-body`）：高度动画与 overflow 裁剪挂在它上面。 */
  className: string
  /** 内层容器类名（`.think-body-clip` / `.tool-body-inner`）：内距、滚动区与淡入淡出挂在它上面。 */
  innerClassName?: string
  /** 收起时焦点若在正文里，把手回给这个元素（通常是行头）。 */
  returnFocusRef?: RefObject<HTMLElement | null>
  /** 展开区正文。 */
  children: ReactNode
}

/**
 * 可展开 / 收起的正文壳：见模块头。
 *
 * 收起且在动画窗口之外时返回 `null`（内容不进 DOM，与 ZCode 的延迟卸载同一语义）；
 * 展开与收起动画期间外层始终是 `className` 那个盒子，内层是 `innerClassName` 盒子。
 */
export function CollapsibleBody({
  open,
  className,
  innerClassName,
  returnFocusRef,
  children,
}: CollapsibleBodyProps): ReactNode {
  const [mounted, setMounted] = useState(open)
  const outerRef = useRef<HTMLDivElement | null>(null)
  const innerRef = useRef<HTMLDivElement | null>(null)
  const animationsRef = useRef<Animation[]>([])
  const timerRef = useRef<number | null>(null)
  const runRef = useRef(0)
  /** 挂载后的第一次 layout effect 不算「切换」：展开着挂上来的行（存档 / 受控）直接呈现。 */
  const firstRef = useRef(true)
  /**
   * 上一次真正处理过的 `open` 值（null = 还没跑过）。
   *
   * 为什么不是「用 firstRef 挡第一次」：应用开了 `StrictMode`，开发态挂载后会重放一次
   * layout effect；只按「第几次执行」判断的话，首帧已展开的行在第二次执行时会被当成一次
   * 真实切换，播一遍 H→H 的空动画并临时写死高度。按「上次提交的 open 是否变化」去重，
   * 重放同一状态时直接返回。
   */
  const lastOpenRef = useRef<boolean | null>(null)

  /** 把动画期写下的内联值还回去（高度回到 auto，直播内容可以继续长高）。 */
  const clearInline = (): void => {
    const outer = outerRef.current
    const inner = innerRef.current
    if (outer !== null) {
      outer.style.height = ''
      outer.style.overflow = ''
      outer.style.willChange = ''
    }
    if (inner !== null) inner.style.opacity = ''
  }

  /** 打断正在跑的动画 / 定时器，并让旧回调失效。 */
  const cancel = (): void => {
    runRef.current += 1
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
    for (const animation of animationsRef.current) animation.cancel()
    animationsRef.current = []
  }

  // 组件整体卸载：把定时器与动画收干净，别留到已经不在的节点上。
  useEffect(() => () => {
    cancel()
  }, [])

  useLayoutEffect(() => {
    // StrictMode 重放同一个 open：不是新切换，别重播动画。
    if (lastOpenRef.current === open) return
    lastOpenRef.current = open
    const outer = outerRef.current
    const inner = innerRef.current
    const isFirst = firstRef.current
    firstRef.current = false
    /** 这一次 render 之前正文是不是已经在屏幕上（false = 从卸载态 / 首次挂载展开）。 */
    const wasMounted = mounted

    if (open) {
      if (!mounted) setMounted(true)
      if (isFirst) {
        clearInline()
        return
      }
      // 先从「此刻屏幕上的样子」取样，再打断旧动画（收起跑一半时点开，从这里接着长）。
      const startHeight = wasMounted && outer !== null ? outer.getBoundingClientRect().height : 0
      const startOpacity = wasMounted && inner !== null
        ? Number.parseFloat(window.getComputedStyle(inner).opacity)
        : 0
      cancel()
      clearInline()
      if (outer === null || !canAnimate(outer)) return
      // 清掉内联高度后量自然高度（展开区有 max-height 内滚，量到的就是外壳应有的高度）。
      const targetHeight = outer.getBoundingClientRect().height
      if (targetHeight <= 0) return
      const fromOpacity = Number.isFinite(startOpacity) ? startOpacity : 0
      outer.style.height = `${String(startHeight)}px`
      outer.style.overflow = 'hidden'
      outer.style.willChange = 'height'
      if (inner !== null) inner.style.opacity = `${String(fromOpacity)}`
      const { durationMs, easing } = readDisclosureTiming()
      const runId = runRef.current
      const heightAnimation = outer.animate(
        [{ height: `${String(startHeight)}px` }, { height: `${String(targetHeight)}px` }],
        { duration: durationMs, easing, fill: 'forwards' },
      )
      const opacityAnimation = inner === null
        ? null
        : inner.animate(
            [{ opacity: fromOpacity }, { opacity: 1 }],
            { duration: durationMs, easing, fill: 'forwards' },
          )
      animationsRef.current = opacityAnimation === null ? [heightAnimation] : [heightAnimation, opacityAnimation]
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null
        // 任何一次 open 切换都会在 layout effect 里 cancel()（递增 runId 并清定时器），
        // 这里只认自己那一轮的 runId。
        if (runRef.current !== runId) return
        for (const animation of animationsRef.current) animation.cancel()
        animationsRef.current = []
        clearInline()
      }, durationMs)
      return
    }

    // open === false：收起
    if (!mounted) return
    if (outer === null) {
      setMounted(false)
      return
    }
    // 焦点还在正文里（链接 / 按钮）：趁内容还在，先移回行头。
    if (outer.contains(document.activeElement)) {
      const target = returnFocusRef?.current
      if (target !== null && target !== undefined && typeof target.focus === 'function') target.focus()
    }
    if (isFirst) {
      clearInline()
      setMounted(false)
      return
    }
    const startHeight = outer.getBoundingClientRect().height
    const startOpacity = inner === null ? 0 : Number.parseFloat(window.getComputedStyle(inner).opacity)
    cancel()
    clearInline()
    if (!canAnimate(outer) || startHeight <= 0) {
      setMounted(false)
      return
    }
    const fromOpacity = Number.isFinite(startOpacity) ? startOpacity : 1
    outer.style.height = `${String(startHeight)}px`
    outer.style.overflow = 'hidden'
    outer.style.willChange = 'height'
    if (inner !== null) inner.style.opacity = `${String(fromOpacity)}`
    const { durationMs, easing } = readDisclosureTiming()
    const runId = runRef.current
    const heightAnimation = outer.animate(
      [{ height: `${String(startHeight)}px` }, { height: '0px' }],
      { duration: durationMs, easing, fill: 'forwards' },
    )
    const opacityAnimation = inner === null
      ? null
      : inner.animate(
          [{ opacity: fromOpacity }, { opacity: 0 }],
          { duration: durationMs, easing, fill: 'forwards' },
        )
    animationsRef.current = opacityAnimation === null ? [heightAnimation] : [heightAnimation, opacityAnimation]
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null
      if (runRef.current !== runId) return
      // 动画末帧（fill: forwards）保持 0 高，直到这一拍卸载，避免先取消再闪回原高度。
      animationsRef.current = []
      setMounted(false)
    }, durationMs)
  }, [open])

  if (!open && !mounted) return null
  return (
    <div
      ref={outerRef}
      className={className}
      data-state={open ? 'open' : 'closed'}
    >
      <div ref={innerRef} className={innerClassName}>
        {children}
      </div>
    </div>
  )
}
