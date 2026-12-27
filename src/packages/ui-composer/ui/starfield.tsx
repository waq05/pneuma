/**
 * 空输入区的星光场（codex `sparkle_field.rs` 的桌面版）。
 *
 * 只做三件事：确定性星点（不随机跳位）、低频闪烁（120ms 一拍，不 60fps 空转）、
 * 15 秒超时后 1 秒淡出即停。开关有三层：设置里的「新会话星光」总开关（`data-starfield`）、
 * 界面动效总开关 / 系统 reduced-motion（`prefersReducedMotion`）、以及输入区是否为空。
 *
 * 画布放在输入框底色之上、文字之下（`.composer` 建 isolation，canvas z-index -1），
 * 不拦截指针、不占布局；有草稿或附件时 `active=false` 自动淡出。
 *
 * @module dsc-ui-shell/plugins/composer/starfield
 */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { usePrefersReducedMotion } from '@dsc/ui-primitives'

const TICK_MS = 120
const IDLE_TIMEOUT_MS = 15_000
const FADE_MS = 1000

function hash01(seed: number): number {
  let x = Math.imul(seed ^ 0x45d9f3b, 0x45d9f3b)
  x ^= x >>> 16
  x = Math.imul(x, 0x45d9f3b)
  x ^= x >>> 16
  return (x >>> 0) / 4294967296
}

/** 星光场是否在设置里开启（订阅 data-starfield 的变化，改设置立即生效）。 */
function useStarfieldEnabled(): boolean {
  const [enabled, setEnabled] = useState(
    () => typeof document === 'undefined' || document.documentElement.dataset.starfield !== 'off',
  )
  useEffect(() => {
    const root = document.documentElement
    const update = (): void => setEnabled(root.dataset.starfield !== 'off')
    update()
    const observer = new MutationObserver(update)
    observer.observe(root, { attributes: true, attributeFilter: ['data-starfield'] })
    return () => observer.disconnect()
  }, [])
  return enabled
}

export function Starfield({ active }: { active: boolean }): ReactNode {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const enabled = useStarfieldEnabled()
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
    if (!active || !enabled || reduced) {
      canvas.style.opacity = '0'
      return undefined
    }
    canvas.style.opacity = '1'
    let cssW = 0
    let cssH = 0
    let measuredW = 0
    let measuredH = 0
    let timer = 0
    let stopped = false
    let elapsed = 0
    let last = performance.now()
    let visible = document.visibilityState !== 'hidden'
    const readAccent = (): string => {
      const probe = document.createElement('span')
      probe.style.color = 'var(--dsc-text-tertiary)'
      probe.style.display = 'none'
      document.body.append(probe)
      const value = getComputedStyle(probe).color || '#8a8f98'
      probe.remove()
      return value
    }
    let accent = readAccent()

    const resize = (): void => {
      const box = canvas.getBoundingClientRect()
      cssW = Math.max(1, Math.round(box.width))
      cssH = Math.max(1, Math.round(box.height))
      const dpr = Math.min(2, window.devicePixelRatio || 1)
      canvas.width = Math.round(cssW * dpr)
      canvas.height = Math.round(cssH * dpr)
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    }

    const resizeIfNeeded = (): void => {
      const box = canvas.getBoundingClientRect()
      const w = Math.max(1, Math.round(box.width))
      const h = Math.max(1, Math.round(box.height))
      if (w === measuredW && h === measuredH) return
      measuredW = w
      measuredH = h
      resize()
    }

    const draw = (): void => {
      if (stopped || !visible) return
      const now = performance.now()
      elapsed += now - last
      last = now
      if (elapsed >= IDLE_TIMEOUT_MS + FADE_MS) {
        stopped = true
        canvas.style.opacity = '0'
        return
      }
      const fade = elapsed > IDLE_TIMEOUT_MS ? Math.max(0, 1 - (elapsed - IDLE_TIMEOUT_MS) / FADE_MS) : 1
      if (elapsed > IDLE_TIMEOUT_MS) canvas.style.opacity = String(fade)
      ctx.clearRect(0, 0, cssW, cssH)
      const time = elapsed / 1000
      ctx.fillStyle = accent
      const step = 26
      for (let y = 10; y < cssH - 6; y += step) {
        for (let x = 12; x < cssW - 6; x += step) {
          const seed = Math.floor(x / step) * 131 + Math.floor(y / step) * 977
          const h = hash01(seed)
          if (h > 0.2) continue
          const phase = (time / (4 + (seed % 31) / 10) + (seed % 997) / 997) % 1
          const brightness = Math.sin(phase * Math.PI) ** 12 * 0.5
          if (brightness < 0.04) continue
          const jitterX = (hash01(seed + 3) - 0.5) * step * 0.7
          const jitterY = (hash01(seed + 7) - 0.5) * step * 0.7
          ctx.globalAlpha = Math.min(0.42, brightness * 1.15) * (fade > 0 ? 1 : 0)
          ctx.beginPath()
          ctx.arc(x + jitterX, y + jitterY, hash01(seed + 11) > 0.72 ? 1.5 : 1, 0, Math.PI * 2)
          ctx.fill()
        }
      }
      ctx.globalAlpha = 1
      timer = window.setTimeout(draw, TICK_MS)
    }

    // 页面隐藏时停表（不空转轮询），恢复时把计时基准挪到现在——隐藏时间不计入 15s 超时。
    const onVisibilityChange = (): void => {
      if (document.visibilityState === 'hidden') {
        visible = false
        window.clearTimeout(timer)
        timer = 0
        return
      }
      if (visible) return
      visible = true
      last = performance.now()
      if (!stopped) {
        window.clearTimeout(timer)
        timer = window.setTimeout(draw, TICK_MS)
      }
    }

    // 尺寸交给 ResizeObserver + 首帧量一次，不再每拍读写几何。
    resizeIfNeeded()
    last = performance.now()
    if (visible) timer = window.setTimeout(draw, TICK_MS)
    const resizeObserver = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(resizeIfNeeded)
    resizeObserver?.observe(canvas)
    // 主题切换（data-theme / data-theme-kind）时重取绘制用的文字色令牌。
    const themeObserver = typeof MutationObserver === 'undefined'
      ? null
      : new MutationObserver(() => {
          accent = readAccent()
        })
    themeObserver?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'data-theme-kind', 'style'],
    })
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      stopped = true
      visible = false
      window.clearTimeout(timer)
      resizeObserver?.disconnect()
      themeObserver?.disconnect()
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [active, enabled, reduced])

  return (
    <canvas
      ref={canvasRef}
      className="composer-starfield"
      aria-hidden="true"
      style={{ opacity: 0 }}
    />
  )
}
