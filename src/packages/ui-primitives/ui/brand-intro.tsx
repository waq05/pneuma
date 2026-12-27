/**
 * 空会话首屏的品牌入场动画（codex empty_state_animation 的桌面轻量版）。
 *
 * codex 在 TUI 里用 Braille 点阵做 3D 花形/文字变形；桌面这里沿用「粒子从旋转的
 * 环收束成品牌字」的时间轴，但只画 Canvas 2D 点阵、不搬 3D 光栅器：
 *   - 0–2.6s：点从椭圆环旋转收束到 `PNEUMA` 字样采样点（错峰 delay）
 *   - 2.6–3.4s：整体淡到静态低透明度（终态由 CSS 承接）
 *   - 播完即停（无持续 rAF）；切到后台或 reduced-motion 直接画静态终态
 *
 * 颜色全读主题令牌（readCssColor），深浅/Claude 主题自动跟随。
 *
 * @module dsc-ui-shell/ui-primitives/brand-intro
 */
import { useEffect, useRef, type ReactNode } from 'react'
import { readCssColor } from './css'
import { usePrefersReducedMotion } from './motion'

interface Target {
  x: number
  y: number
}

const WORD = 'PNEUMA'
const SAMPLE_W = 360
const SAMPLE_H = 120
const SAMPLE_STEP = 3
const MAX_DOTS = 420
const INTRO_MS = 2600
const SETTLE_MS = 800

/** 确定性伪随机（0..1）：同一颗粒子每次布局摆动一致，不在重挂时乱跳。 */
function hash01(seed: number): number {
  let x = Math.imul(seed ^ 0x9e3779b9, 0x85ebca6b)
  x ^= x >>> 13
  x = Math.imul(x, 0xc2b2ae35)
  x ^= x >>> 16
  return (x >>> 0) / 4294967296
}

function easeOutCubic(t: number): number {
  const v = 1 - Math.min(1, Math.max(0, t))
  return 1 - v * v * v
}

/** 把品牌词画进离屏画布采样成点阵，再映射到实际画布尺寸。 */
function sampleTargets(width: number, height: number): Target[] {
  const off = document.createElement('canvas')
  off.width = SAMPLE_W
  off.height = SAMPLE_H
  let ctx: CanvasRenderingContext2D | null = null
  try {
    ctx = off.getContext('2d')
  } catch {
    return []
  }
  if (ctx === null) return []
  ctx.clearRect(0, 0, SAMPLE_W, SAMPLE_H)
  ctx.fillStyle = '#ffffff'
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.font = '700 58px "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif'
  ctx.fillText(WORD, SAMPLE_W / 2, SAMPLE_H / 2)
  const data = ctx.getImageData(0, 0, SAMPLE_W, SAMPLE_H).data
  const points: Target[] = []
  const scaleX = width / SAMPLE_W
  const scaleY = height / SAMPLE_H
  for (let y = 0; y < SAMPLE_H; y += SAMPLE_STEP) {
    for (let x = 0; x < SAMPLE_W; x += SAMPLE_STEP) {
      const alpha = data[(y * SAMPLE_W + x) * 4 + 3] ?? 0
      if (alpha < 120) continue
      points.push({ x: x * scaleX, y: y * scaleY })
      if (points.length >= MAX_DOTS) return points
    }
  }
  return points
}

/**
 * 品牌序列画布：尺寸交给 CSS（`.brand-intro`），这里负责 DPR 与时间轴。
 */
export function BrandIntro(): ReactNode {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const reduced = usePrefersReducedMotion()

  useEffect(() => {
    const canvas = canvasRef.current
    if (canvas === null) return undefined
    let ctx: CanvasRenderingContext2D | null = null
    try {
      ctx = canvas.getContext('2d')
    } catch {
      return undefined
    }
    if (ctx === null) return undefined

    const accent = readCssColor('--dsc-accent') ?? '#5686fe'
    const muted = readCssColor('--dsc-text-tertiary') ?? '#8a8f98'
    let targets: Target[] = []
    let cssW = 360
    let cssH = 120
    let raf = 0
    let resizeObserver: ResizeObserver | null = null
    let visibilityWatcher: (() => void) | null = null
    let started = 0
    let elapsed = 0
    let running = false

    const measure = (): void => {
      const box = canvas.getBoundingClientRect()
      cssW = Math.max(1, Math.round(box.width))
      cssH = Math.max(1, Math.round(box.height))
      const dpr = Math.min(2, window.devicePixelRatio || 1)
      canvas.width = Math.round(cssW * dpr)
      canvas.height = Math.round(cssH * dpr)
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      targets = sampleTargets(cssW, cssH)
    }

    const drawStatic = (): void => {
      measure()
      ctx.clearRect(0, 0, cssW, cssH)
      ctx.fillStyle = muted
      ctx.globalAlpha = 0.34
      for (let i = 0; i < targets.length; i += 1) {
        const p = targets[i]!
        ctx.beginPath()
        ctx.arc(p.x, p.y, i % 5 === 0 ? 1.3 : 0.9, 0, Math.PI * 2)
        ctx.fill()
      }
      ctx.globalAlpha = 1
    }

    const paint = (time: number): void => {
      ctx.clearRect(0, 0, cssW, cssH)
      const ringX = cssW * 0.36
      const ringY = cssH * 0.42
      for (let i = 0; i < targets.length; i += 1) {
        const target = targets[i]!
        const seed = i + 1
        const delay = hash01(seed * 17) * 360
        const raw = Math.min(1, Math.max(0, (time - delay) / INTRO_MS))
        const t = easeOutCubic(raw)
        const angle = (i / Math.max(1, targets.length)) * Math.PI * 2 + time * 0.00042 + hash01(seed) * 0.4
        const pulse = 1 + 0.12 * Math.sin(time * 0.002 + i * 0.31)
        const fromX = cssW / 2 + Math.cos(angle) * ringX * pulse
        const fromY = cssH / 2 + Math.sin(angle) * ringY * pulse
        // 旋转收束：半径随进度收缩，同时继续转一点，形成「花形旋入」的观感。
        const spin = t * 0.9
        const cos = Math.cos(spin)
        const sin = Math.sin(spin)
        const rx = fromX - cssW / 2
        const ry = fromY - cssH / 2
        const spiralX = cssW / 2 + rx * cos - ry * sin
        const spiralY = cssH / 2 + rx * sin + ry * cos
        const x = spiralX + (target.x - spiralX) * t
        const y = spiralY + (target.y - spiralY) * t
        const dot = Math.max(0.45, 1.45 - t * 0.55)
        ctx.globalAlpha = Math.min(1, 0.12 + t) * (i % 7 === 0 ? 0.95 : 0.72)
        ctx.fillStyle = i % 7 === 0 ? accent : muted
        ctx.beginPath()
        ctx.arc(x, y, dot, 0, Math.PI * 2)
        ctx.fill()
      }
      ctx.globalAlpha = 1
    }

    const tick = (now: number): void => {
      if (!running) return
      if (document.visibilityState === 'hidden') {
        running = false
        return
      }
      elapsed = now - started
      if (elapsed >= INTRO_MS + 360 + SETTLE_MS) {
        running = false
        drawStatic()
        return
      }
      paint(Math.min(elapsed, INTRO_MS + 360))
      raf = requestAnimationFrame(tick)
    }

    if (reduced) {
      drawStatic()
      return undefined
    }

    measure()
    started = performance.now()
    running = true
    raf = requestAnimationFrame(tick)

    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => {
        if (!running) drawStatic()
      })
      resizeObserver.observe(canvas)
    }
    visibilityWatcher = () => {
      if (document.visibilityState !== 'visible' || running) return
      if (elapsed >= INTRO_MS + 360 + SETTLE_MS) {
        drawStatic()
        return
      }
      // 收回前台时从当前进度续播，不重头闪一遍。
      started = performance.now() - elapsed
      running = true
      raf = requestAnimationFrame(tick)
    }
    document.addEventListener('visibilitychange', visibilityWatcher)

    return () => {
      running = false
      cancelAnimationFrame(raf)
      resizeObserver?.disconnect()
      if (visibilityWatcher !== null) document.removeEventListener('visibilitychange', visibilityWatcher)
    }
  }, [reduced])

  return <canvas ref={canvasRef} className="brand-intro-canvas" aria-hidden="true" />
}
