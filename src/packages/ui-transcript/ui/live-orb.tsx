/**
 * 直播行的变形图标：105 个点组成的球体，每隔 ~5 秒收束成 Z 字形再散回球体
 * （对照 ZCode `packages/ui/src/components/ai-elements/chat-loading.tsx` 的 `ChatLoadingOrbs`）。
 *
 * 几何只生成一次（模块级常量）：球面用 Fibonacci 点阵，Z 字用离屏点阵抽 27 个锚点，
 * 其余点按间隔索引落在锚点附近的连线位置。每帧只改 SVG 的 cx/cy/opacity，不动布局。
 *
 * 降级：
 *   - `prefers-reduced-motion: reduce` 或设置里的 `data-motion='reduced'`：停成静态 Z 字形；
 *   - 无 rAF 的纯 DOM 测试环境：同样静态 Z（不挂循环定时器，测试不留句柄）。
 *
 * @module dsc-ui-shell/plugins/transcript/live-orb
 */
import { useEffect, useRef, type ReactNode } from 'react'
import { usePrefersReducedMotion } from '@dsc/ui-primitives'

/** Z 字点阵的锚点（20×20 视口坐标）；点阵外轮廓来自 5 行 × 5 列字形。 */
const ORB_Z_POINTS = [
  [3, 4], [5, 4], [7, 4], [9, 4], [13, 4], [15, 4], [17, 4],
  [11, 6], [13, 6], [15, 6],
  [9, 8], [11, 8], [13, 8],
  [9, 10], [11, 10],
  [7, 12], [9, 12], [11, 12],
  [5, 14], [7, 14], [9, 14],
  [3, 16], [5, 16], [7, 16], [11, 16], [13, 16], [15, 16], [17, 16],
] as const
const ORB_POINT_COUNT = 105
const ORB_Z_TARGETS = new Map(
  ORB_Z_POINTS.map((point, index) => [
    Math.floor((index * ORB_POINT_COUNT) / ORB_Z_POINTS.length),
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

/** 把一颗点写到静态 Z 位置（降级态与初始帧共用）。 */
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
        const target = ORB_Z_TARGETS.get(index)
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
        const target = ORB_Z_TARGETS.get(index)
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
          const target = ORB_Z_TARGETS.get(index)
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
