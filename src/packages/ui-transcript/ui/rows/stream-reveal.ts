/**
 * 思考行折叠摘要的逐字流式显示（2026-12-20 用户反馈：图3 的「思考 · 摘要」要一个字一个字
 * 平滑输出，模型输出很快时也不能整块跳出来）。
 *
 * 两步：
 *   1. 纯函数 {@link stepReveal}：一帧内最多推进多少字素；
 *   2. {@link useStreamReveal}：用 requestAnimationFrame 驱动，尊重减少动态效果。
 *
 * 推进速度：基础 {@link REVEAL_BASE_CPS} 字/秒；积压（还没显示的字）越多越快，
 * `base + backlog * gain`，封顶 {@link REVEAL_MAX_CPS} 字/秒——即便一次 delta 甩来几十个字，
 * 也是几十帧连续滚出（每帧最多约 4 个字），而不是一帧整块出现。
 * 换段（目标文本被完全改写）时退回公共前缀重新流式展开；`live=false` 立即收尾。
 *
 * 纯函数零 DOM，hook 只碰 requestAnimationFrame / matchMedia，测试可直接钉规则。
 *
 * @module dsc-ui-transcript/ui/rows/stream-reveal
 */
import { useEffect, useRef, useState } from 'react'

/** 基础逐字速度（字素/秒）：约每 2 帧一个字，接近日常阅读节奏。 */
export const REVEAL_BASE_CPS = 36
/** 最快追赶快（字素/秒）：约每帧 4 个字，输出很快时仍然看得出逐个滚动。 */
export const REVEAL_MAX_CPS = 240
/** 积压每多 1 个字，每秒多追这么多（36 + 40*8 已封顶）。 */
export const REVEAL_GAIN_CPS = 8
/** 单帧最多按这么多毫秒积分：切后台回来不一次倒完所有积压。 */
const MAX_FRAME_DT_MS = 64

/** 模块级字素切分单例：rAF 每帧调用，不能每帧 new 一个 Intl.Segmenter 复用。 */
type SegmenterCtor = new (locales?: string, options?: { granularity: string }) => {
  segment(input: string): Iterable<{ segment: string }>
}
const SegmenterImpl = (Intl as unknown as { Segmenter?: SegmenterCtor }).Segmenter
const GRAPHEME_SEGMENTER = typeof SegmenterImpl === 'function'
  ? new SegmenterImpl(undefined, { granularity: 'grapheme' })
  : null

/** 按字素切；Intl.Segmenter 缺席时退回码点数组。 */
function graphemes(text: string): string[] {
  if (GRAPHEME_SEGMENTER !== null) {
    const parts: string[] = []
    for (const item of GRAPHEME_SEGMENTER.segment(text)) parts.push(item.segment)
    return parts
  }
  return Array.from(text)
}

/** 一帧推进的结果。 */
export interface RevealStep {
  shown: string
  carry: number
  done: boolean
}

/**
 * 纯函数：把当前显示文本往目标推进一帧。
 *
 * `carry` 是上一帧不足一个字的余数（按时间积分，与刷新率无关）。
 * 当 `shown` 不是 `target` 的前缀（换段 / 目标被重写），先退到公共前缀再继续。
 */
export function stepReveal(shown: string, target: string, carry: number, dtMs: number): RevealStep {
  if (shown === target) return { shown, carry: 0, done: true }
  // 每帧只切 target 一次（F-48 B2-9）：常见路径下 shown 一定是 target 的字素前缀，
  // 直接在 targetParts 上数出 shown 占了几段，不再每帧把 shown 也重切一遍。
  const targetParts = graphemes(target)
  let shownCount = 0
  if (shown !== '') {
    if (target.startsWith(shown)) {
      let units = 0
      for (const part of targetParts) {
        if (units >= shown.length) break
        units += part.length
        shownCount += 1
      }
      if (units !== shown.length) {
        // 边界没对齐（外接的 shown 不是字素前缀）：退回按字素切一次 shown。
        const shownParts = graphemes(shown)
        shownCount = 0
        while (shownCount < shownParts.length && shownCount < targetParts.length && shownParts[shownCount] === targetParts[shownCount]) {
          shownCount += 1
        }
        if (shownCount < shownParts.length) carry = 0
      }
    } else {
      // 目标被改写（换段）：退回公共前缀，下一拍从那里重新流式展开。
      const shownParts = graphemes(shown)
      let prefix = 0
      const common = Math.min(shownParts.length, targetParts.length)
      while (prefix < common && shownParts[prefix] === targetParts[prefix]) prefix += 1
      shownCount = prefix
      if (prefix < shownParts.length) carry = 0
      if (prefix === targetParts.length) return { shown: target, carry: 0, done: true }
    }
  }
  const backlog = targetParts.length - shownCount
  if (backlog <= 0) return { shown: target, carry: 0, done: true }
  const speed = Math.min(REVEAL_MAX_CPS, REVEAL_BASE_CPS + backlog * REVEAL_GAIN_CPS)
  const dt = Math.min(MAX_FRAME_DT_MS, Math.max(0, Number.isFinite(dtMs) ? dtMs : 0))
  const total = Math.max(0, carry) + (dt / 1000) * speed
  const whole = Math.floor(total)
  const nextCarry = total - whole
  const take = Math.min(backlog, whole)
  const next = targetParts.slice(0, shownCount + take).join('')
  return { shown: next, carry: nextCarry, done: next === target }
}

/** 是否要求减少动态效果：系统媒体查询或应用内设置（`data-motion='reduced'`）。 */
export function reducedRevealMotion(): boolean {
  const root = typeof document === 'undefined' ? null : document.documentElement
  if (root?.dataset?.['motion'] === 'reduced') return true
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches
  } catch {
    return false
  }
}

/**
 * 逐字流式显示 `target`。
 * - `live=true` 时从已显示文本向 `target` 逐帧推进，`target` 变化时继续追赶；
 * - `live=false`、减少动态效果、或没有 requestAnimationFrame 时直接给全文。
 */
export function useStreamReveal(target: string, live: boolean): string {
  const reduced = reducedRevealMotion()
  const [shown, setShown] = useState<string>(() => (live && !reduced ? '' : target))
  const shownRef = useRef(shown)
  shownRef.current = shown
  const targetRef = useRef(target)
  targetRef.current = target
  const liveRef = useRef(live)
  liveRef.current = live

  useEffect(() => {
    if (!live || reduced) {
      if (shownRef.current !== target) {
        shownRef.current = target
        setShown(target)
      }
      return undefined
    }
    if (shownRef.current === target) return undefined
    if (typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') {
      shownRef.current = target
      setShown(target)
      return undefined
    }
    let frameId = 0
    let last = typeof performance === 'undefined' ? Date.now() : performance.now()
    let carry = 0
    const frame = (now: number): void => {
      if (!liveRef.current) return
      const currentTarget = targetRef.current
      const dt = now - last
      last = now
      const next = stepReveal(shownRef.current, currentTarget, carry, dt)
      carry = next.carry
      if (next.shown !== shownRef.current) {
        shownRef.current = next.shown
        setShown(next.shown)
      }
      if (shownRef.current === targetRef.current) return
      frameId = window.requestAnimationFrame(frame)
    }
    frameId = window.requestAnimationFrame(frame)
    return () => {
      window.cancelAnimationFrame(frameId)
    }
  }, [target, live, reduced])

  return live && !reduced ? shown : target
}
