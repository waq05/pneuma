/**
 * 直播行的变形图标：105 个点组成的球体，每隔 ~5 秒收束成大写 N 字形再散回球体
 * （对照 ZCode `packages/ui/src/components/ai-elements/chat-loading.tsx` 的 `ChatLoadingOrbs`）。
 *
 * 几何只生成一次（模块级常量）：球面用 Fibonacci 点阵，大写 N 字用点阵抽 18 个锚点，
 * 其余点按间隔索引落在锚点附近的连线位置。每帧只改 SVG 的 cx/cy/opacity，不动布局。
 *
 * 降级：
 *   - `prefers-reduced-motion: reduce` 或设置里的 `data-motion='reduced'`：停成静态大写 N 字形；
 *   - 无 rAF 的纯 DOM 测试环境：同样静态大写 N（不挂循环定时器，测试不留句柄）。
 *
 * @module dsc-ui-shell/plugins/transcript/live-orb
 */
import { useEffect, useRef, type ReactNode } from 'react'
import { usePrefersReducedMotion } from '@dsc/ui-primitives'

/** 大写 N 字点阵的锚点（20×20 视口坐标）；左右两条竖线 + 左上到右下的斜线，居中在 (10, 10)。 */
const ORB_N_POINTS = [
  // 左竖线
  [5, 4], [5, 6], [5, 8], [5, 10], [5, 12], [5, 14], [5, 16],
  // 右竖线
  [15, 4], [15, 6], [15, 8], [15, 10], [15, 12], [15, 14], [15, 16],
  // 斜线（左上角 → 右下角，与两条竖线的端点相接）
  [7, 6.4], [9, 8.8], [11, 11.2], [13, 13.6],
] as const
const ORB_POINT_COUNT = 105
const ORB_N_TARGETS = new Map(
  ORB_N_POINTS.map((point, index) => [
    Math.floor((index * ORB_POINT_COUNT) / ORB_N_POINTS.length),
    point,
  ]),
)
const ORB_SPHERE = Array.from({ length: ORB_POINT_COUNT }, (_, index) => {
  const y = 1 - (index / (ORB_POINT_COUNT - 1)) * 2
  const radius = Math.sqrt(Math.max(0, 1 - y * y))
  const theta = Math.PI * (3 - Math.sqrt(5)) * index
  return [Math.cos(theta) * radius, y, Math.sin(theta) * radius] as const
})
const easeOrbMorph = (t: number): number => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2)

/** 把一颗点写到静态 n 位置（降级态与初始帧共用）。 */
function setDot(dot: SVGCircleElement, x: number, y: number, r: number, opacity: number): void {
  dot.setAttribute('cx', x.toFixed(2))
  dot.setAttribute('cy', y.toFixed(2))
  dot.setAttribute('r', r.toFixed(2))
  dot.setAttribute('opacity', opacity.toFixed(2))
}

export function LiveOrb({ className }: { className?: string }): ReactNode {
  const reduced = usePrefersReducedMotion()
  const groupRef = useRef<SVGGElement | null>(null)

  useEffect(() => {
    const dots = Array.from(groupRef.current?.querySelectorAll('circle') ?? [])
    if (dots.length === 0) return undefined
    const paintStatic = (): void => {
      dots.forEach((dot, index) => {
        const target = ORB_N_TARGETS.get(index)
        const [x, y] = target ?? [10, 10]
        setDot(dot, x, y, 0.5, target ? 1 : 0)
      })
    }
    if (reduced || typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') {
      paintStatic()
      return undefined
    }
    let frameId = 0
    const startedAt = performance.now()
    const frame = (now: number): void => {
      const elapsed = (now - startedAt) % 8240
      // 只延长纯球体阶段，保留原有变形速度与 Z 停留时间（与 ZCode 同一套节拍）。
      const morph =
        elapsed < 5000
          ? 0
          : elapsed < 6296
            ? easeOrbMorph((elapsed - 5000) / 1296)
            : elapsed < 7160
              ? 1
              : elapsed < 7952
                ? 1 - easeOrbMorph((elapsed - 7160) / 792)
                : 0
      const angle = (now / 2500) * Math.PI * 2
      const cos = Math.cos(angle)
      const sin = Math.sin(angle)
      dots.forEach((dot, index) => {
        const sphere = ORB_SPHERE[index]
        if (sphere === undefined) return
        const [sx, sy, sz] = sphere
        const orbX = 10 + 8.5 * (sx * cos + sz * sin)
        const orbY = 10 - 8.5 * sy
        const depth = (-sx * sin + sz * cos + 1) / 2
        const orbOpacity = index % 3 === 0 ? 0.35 + 0.6 * depth : 0
        const target = ORB_N_TARGETS.get(index)
        const stagger =
          morph === 0 || morph === 1
            ? morph
            : Math.max(0, Math.min(1, morph + (index / dots.length - 0.5) * 0.06))
        const [zx, zy] = target ?? [orbX, orbY]
        const dx = zx - orbX
        const dy = zy - orbY
        const length = Math.hypot(dx, dy) || 1
        const arc = Math.sin(Math.PI * stagger) * 0.45 * (index % 2 ? 1 : -1)
        setDot(
          dot,
          orbX + dx * stagger - (dy / length) * arc,
          orbY + dy * stagger + (dx / length) * arc,
          0.5,
          orbOpacity + ((target ? 1 : 0) - orbOpacity) * stagger,
        )
      })
      frameId = window.requestAnimationFrame(frame)
    }
    frameId = window.requestAnimationFrame(frame)
    return () => {
      window.cancelAnimationFrame(frameId)
    }
  }, [reduced])

  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 20 20"
      className={`dsc-live-orb${className === undefined ? '' : ` ${className}`}`}
    >
      <g ref={groupRef} fill="currentColor">
        {ORB_SPHERE.map((_, index) => {
          const target = ORB_N_TARGETS.get(index)
          return (
            <circle
              key={index}
              cx={target?.[0] ?? 10}
              cy={target?.[1] ?? 10}
              r={0.5}
              opacity={target ? 1 : 0}
            />
          )
        })}
      </g>
    </svg>
  )
}
