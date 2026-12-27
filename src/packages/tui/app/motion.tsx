/**
 * TUI 动效小件（codex shimmer / ignition 的终端版）。
 *
 * 终端只有颜色和字符两维：扫光用逐字颜色（真彩 hex，Ink/chalk 自动向 256/16 色降级），
 * 且所有动画都走 `ticker.ts` 的共享节拍器——同周期全进程一个定时器、最后一个订阅者
 * 走掉就清掉；不驱动任何布局/行数变化（帧高与快照几何保持不变）。
 *
 * 首帧（tick=0）一律返回静态样式：整屏快照在首帧抓取，不用为了动效重录 golden；
 * 真正的扫光从第二拍开始。`animations=false` 时永远静态。
 *
 * @module dsc-app/motion
 */
import { Text } from 'ink'
import { useEffect, useState, type JSX, type ReactNode } from 'react'
import { PALETTE, mixHex } from './theme.js'
import { useTick } from './ticker.js'

const SHIMMER_MS = 90
const SHIMMER_PERIOD_CHARS = 20
const SHIMMER_BAND = 5

/**
 * 状态标题扫光（codex `shimmer.rs` 的逐字时间函数）：
 * 2 秒扫一轮，正中间 ±5 字的钟形亮带，颜色从底色线性混向冰蓝。
 */
export function ShimmerText({
  text,
  color,
  animations,
  italic,
  bold,
}: {
  text: string
  color?: string
  animations: boolean
  italic?: boolean
  bold?: boolean
}): JSX.Element {
  const frame = useTick(SHIMMER_MS, animations)
  if (!animations || frame === 0) {
    return (
      <Text {...(color === undefined ? {} : { color })} italic={italic} bold={bold}>
        {text}
      </Text>
    )
  }
  const chars = Array.from(text)
  const base = color ?? PALETTE.accent
  const period = chars.length + SHIMMER_PERIOD_CHARS
  const pos = ((frame * SHIMMER_MS) / 2000) % 1 * period
  const spans: ReactNode[] = chars.map((ch, index) => {
    const distance = Math.abs(index + SHIMMER_PERIOD_CHARS / 2 - pos)
    const intensity = distance <= SHIMMER_BAND
      ? 0.5 * (1 + Math.cos((Math.PI * distance) / SHIMMER_BAND))
      : 0
    const tone = mixHex(base, PALETTE.ice, intensity * 0.9)
    return (
      <Text key={`${String(index)}-${ch}`} color={tone} bold={bold || intensity > 0.6} italic={italic}>
        {ch}
      </Text>
    )
  })
  return <Text>{spans}</Text>
}

/** 首页大字/标语的扫光：0 时为原样静态；`progress` 0..1 是这一轮扫光的位置。 */
export function shimmerColor(base: string, x: number, progress: number): string {
  const center = -0.25 + progress * 1.75
  const dist = Math.abs(x - center)
  const half = 0.22
  if (dist >= half) return base
  const intensity = 0.5 * (1 + Math.cos((Math.PI * dist) / half))
  return mixHex(base, PALETTE.ice, intensity * 0.75)
}

/**
 * 只填空格的星光（codex sparkle_field 的 TUI 版）：在给定宽度的空白缩进里按节拍
 * 点亮稀疏的 `·` / `*` / `+`，15 秒后停回全空格。长度恒等于 `count`，不改任何行宽。
 */
export function StarfieldSpaces({
  count,
  animations,
  starfield,
}: {
  count: number
  animations: boolean
  starfield: boolean
}): JSX.Element {
  const [done, setDone] = useState(false)
  const frame = useTick(150, animations && starfield && count > 0 && !done)
  useEffect(() => {
    if (!done && frame >= 100) setDone(true)
  }, [done, frame])
  const width = Math.max(0, Math.floor(count))
  if (!animations || !starfield || count <= 0 || frame === 0 || done || frame >= 100) {
    return <Text>{' '.repeat(width)}</Text>
  }
  const chars: string[] = new Array(width).fill(' ')
  const starCount = Math.max(1, Math.floor(width / 14))
  for (let i = 0; i < starCount; i += 1) {
    const seed = i * 37 + 11
    const pos = (seed * 13 + frame) % width
    const phase = Math.sin(frame * 0.45 + i * 1.7)
    if (phase < -0.1) continue
    chars[pos] = phase > 0.72 ? '*' : phase > 0.3 ? '+' : '·'
  }
  return <Text>{chars.join('')}</Text>
}

/**
 * 首页标语的星光：不在文字外另加字符（不改变整行宽度），只让原有字符按节拍明灭。
 * 延迟 300ms 起播、约 1.5s 后停回静态（首帧与 golden 一致；空闲不挂计时器）。
 */
export function StarTagline({
  text,
  animations,
  starfield,
}: {
  text: string
  animations: boolean
  starfield: boolean
}): JSX.Element {
  const [active, setActive] = useState(false)
  const [done, setDone] = useState(false)
  useEffect(() => {
    if (!animations || !starfield) return undefined
    const timer = setTimeout(() => {
      setActive(true)
    }, 300)
    return () => clearTimeout(timer)
  }, [animations, starfield])
  const frame = useTick(150, active && !done)
  useEffect(() => {
    if (active && frame >= 10) setDone(true)
  }, [active, frame])
  if (!animations || !starfield || !active || done || frame === 0) {
    return <Text color={PALETTE.accent}>{text}</Text>
  }
  const phase = frame * 0.35
  const spans = Array.from(text).map((ch, index) => {
    const twinkle = 0.5 + 0.5 * Math.sin(phase + index * 0.62)
    return (
      <Text key={`${String(index)}-${ch}`} color={mixHex(PALETTE.accent, PALETTE.pale, twinkle * 0.55)}>
        {ch}
      </Text>
    )
  })
  return <Text>{spans}</Text>
}
