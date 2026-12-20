/**
 * 终端增强纯模块：OSC 22 指针形状与能力门控、颜色级别探测与量化、界面配色辅助。
 *
 * - `pointerShapeSequence`：生成 `\x1b]22;pointer\x07` 等指针形状序列；可选传
 *   `env` / `caps` 做能力门控（OSC 22 探测复用 `capabilities.ts` 的 `supportsOsc22`），
 *   不支持时返回空串，调用方可直接拼进输出。
 * - `detectColorLevel`：把 `capabilities.ts` 的 0..3 颜色级别映射到
 *   `'truecolor' | '256' | '16' | 'none'`，遵循 FORCE_COLOR > NO_COLOR > 非 TTY/dumb >
 *   COLORTERM/TERM 的既有优先级。
 * - `quantizeColor`：把 hex 颜色量化成对应级别的**前景 SGR 参数**（`38;2;r;g;b`、
 *   `38;5;n`、`30-37/90-97`，none 为 `''`）。256 色在 6x6x6 色立方（16..231）与
 *   24 级灰阶（232..255）里找最近欧氏距离；16 色按标准 ANSI 暗/亮色表找最近色。
 * - `applyColorLevel`：界面侧配色助手，返回该级别下最接近的 `#rrggbb`（none/非法
 *   颜色返回 `undefined`，交给终端默认色）。
 *
 * @module dsc-tui/app/terminal-enhancements
 */
import {
  detectCapabilities,
  type CapabilityEnv,
  type TerminalCapabilities,
} from './capabilities.js'

export type PointerShape = 'hand' | 'default' | 'text'

export type ColorLevel = 'truecolor' | '256' | '16' | 'none'

type PointerShapeCaps = Partial<
  Pick<TerminalCapabilities, 'supportsOsc22' | 'isTTY' | 'isScreen'>
>

const POINTER_SHAPE_NAMES: Record<PointerShape, string> = {
  hand: 'pointer',
  default: 'default',
  text: 'text',
}

export interface PointerShapeOptions {
  /** false 时返回空串（调用方全局关闭指针增强）。 */
  enabled?: boolean
  /** 覆盖能力字段；`supportsOsc22` / `isTTY` 为 false 或 `isScreen` 为 true 时不发序列。 */
  caps?: PointerShapeCaps
  /** 未传 `caps` 时按环境现场探测 OSC 22 能力。 */
  env?: CapabilityEnv
}

/**
 * 探测终端是否支持 OSC 22 指针形状。
 *
 * 默认按 `detectCapabilities(env)`；`caps` 可覆盖 `supportsOsc22` / `isTTY` / `isScreen`。
 * 显式 `caps.supportsOsc22: true` 且未给 `isTTY` 时视为可交互（方便纯能力覆写）。
 */
export function supportsPointerShape(
  env: CapabilityEnv = {},
  caps?: PointerShapeCaps,
): boolean {
  const base = detectCapabilities(env)
  const supportsOsc22 = caps?.supportsOsc22 ?? base.supportsOsc22
  const isTTY = caps?.isTTY ?? (caps?.supportsOsc22 === true ? true : base.isTTY)
  const isScreen = caps?.isScreen ?? base.isScreen
  return supportsOsc22 && isTTY && !isScreen
}

/**
 * 生成 OSC 22 指针形状序列：hand → `pointer`，default/text 原样，均以 BEL 结束。
 *
 * 传入 `options.env` 或 `options.caps` 时按 `supportsPointerShape` 门控；不传时返回原始
 * 序列（纯函数，便于测试与调用方自行判定）。
 */
export function pointerShapeSequence(
  shape: PointerShape,
  options: PointerShapeOptions = {},
): string {
  if (options.enabled === false) return ''
  const name = POINTER_SHAPE_NAMES[shape]
  if (name === undefined) return ''
  if (options.caps !== undefined || options.env !== undefined) {
    if (!supportsPointerShape(options.env ?? {}, options.caps)) return ''
  }
  return `\x1b]22;${name}\x07`
}

/**
 * 探测颜色级别（`'truecolor' | '256' | '16' | 'none'`）。
 *
 * 复用 `capabilities.detectCapabilities(env, { isTTY })`：FORCE_COLOR 最高优先，
 * 其次 NO_COLOR 非空、非 TTY / `TERM=dumb` 归 none，再按 COLORTERM/TERM 的
 * truecolor/24bit/direct 与 256 色判断，最后退回 16 色。
 */
export function detectColorLevel(env: CapabilityEnv = {}, isTTY?: boolean): ColorLevel {
  const capabilities = detectCapabilities(env, isTTY === undefined ? {} : { isTTY })
  switch (capabilities.colorLevel) {
    case 3:
      return 'truecolor'
    case 2:
      return '256'
    case 1:
      return '16'
    default:
      return 'none'
  }
}

interface Rgb {
  r: number
  g: number
  b: number
}

function parseHexColor(hex: string): Rgb | null {
  if (typeof hex !== 'string') return null
  const trimmed = hex.trim()
  const match = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.exec(trimmed)
  if (match === null) return null
  const digits = match[1]!
  if (digits.length === 3) {
    return {
      r: Number.parseInt(digits[0]! + digits[0]!, 16),
      g: Number.parseInt(digits[1]! + digits[1]!, 16),
      b: Number.parseInt(digits[2]! + digits[2]!, 16),
    }
  }
  return {
    r: Number.parseInt(digits.slice(0, 2), 16),
    g: Number.parseInt(digits.slice(2, 4), 16),
    b: Number.parseInt(digits.slice(4, 6), 16),
  }
}

function rgbToHex(rgb: Rgb): string {
  const channel = (value: number): string =>
    Math.max(0, Math.min(255, Math.round(value))).toString(16).padStart(2, '0')
  return `#${channel(rgb.r)}${channel(rgb.g)}${channel(rgb.b)}`
}

function distanceSquared(a: Rgb, b: Rgb): number {
  const dr = a.r - b.r
  const dg = a.g - b.g
  const db = a.b - b.b
  return dr * dr + dg * dg + db * db
}

const XTERM_CUBE_LEVELS = [0, 95, 135, 175, 215, 255] as const
const XTERM_GRAY_STEPS = 24

function nearestCubeLevel(value: number): number {
  let bestIndex = 0
  let bestDiff = Number.POSITIVE_INFINITY
  for (let index = 0; index < XTERM_CUBE_LEVELS.length; index += 1) {
    const diff = Math.abs(value - XTERM_CUBE_LEVELS[index]!)
    if (diff < bestDiff) {
      bestDiff = diff
      bestIndex = index
    }
  }
  return bestIndex
}

/** 256 色最近色：只搜索 16..231 色立方与 232..255 灰阶（避开随终端变化的 0..15）。 */
function nearest256Color(rgb: Rgb): { index: number; rgb: Rgb } {
  const cubeR = nearestCubeLevel(rgb.r)
  const cubeG = nearestCubeLevel(rgb.g)
  const cubeB = nearestCubeLevel(rgb.b)
  const cubeIndex = 16 + 36 * cubeR + 6 * cubeG + cubeB
  const cubeRgb: Rgb = {
    r: XTERM_CUBE_LEVELS[cubeR]!,
    g: XTERM_CUBE_LEVELS[cubeG]!,
    b: XTERM_CUBE_LEVELS[cubeB]!,
  }
  const cubeDistance = distanceSquared(rgb, cubeRgb)

  let grayBestIndex = 0
  let grayBestDistance = Number.POSITIVE_INFINITY
  for (let step = 0; step < XTERM_GRAY_STEPS; step += 1) {
    const level = 8 + step * 10
    const grayRgb: Rgb = { r: level, g: level, b: level }
    const distance = distanceSquared(rgb, grayRgb)
    if (distance < grayBestDistance) {
      grayBestDistance = distance
      grayBestIndex = step
    }
  }
  if (grayBestDistance < cubeDistance) {
    const level = 8 + grayBestIndex * 10
    return {
      index: 232 + grayBestIndex,
      rgb: { r: level, g: level, b: level },
    }
  }
  // 立方色索引更小（16..231 < 232..255），平局保留立方色更稳定。
  return { index: cubeIndex, rgb: cubeRgb }
}

interface Ansi16Entry {
  code: number
  r: number
  g: number
  b: number
}

const ANSI_16_PALETTE: readonly Ansi16Entry[] = [
  { code: 30, r: 0x00, g: 0x00, b: 0x00 },
  { code: 31, r: 0x80, g: 0x00, b: 0x00 },
  { code: 32, r: 0x00, g: 0x80, b: 0x00 },
  { code: 33, r: 0x80, g: 0x80, b: 0x00 },
  { code: 34, r: 0x00, g: 0x00, b: 0x80 },
  { code: 35, r: 0x80, g: 0x00, b: 0x80 },
  { code: 36, r: 0x00, g: 0x80, b: 0x80 },
  { code: 37, r: 0xc0, g: 0xc0, b: 0xc0 },
  { code: 90, r: 0x80, g: 0x80, b: 0x80 },
  { code: 91, r: 0xff, g: 0x00, b: 0x00 },
  { code: 92, r: 0x00, g: 0xff, b: 0x00 },
  { code: 93, r: 0xff, g: 0xff, b: 0x00 },
  { code: 94, r: 0x00, g: 0x00, b: 0xff },
  { code: 95, r: 0xff, g: 0x00, b: 0xff },
  { code: 96, r: 0x00, g: 0xff, b: 0xff },
  { code: 97, r: 0xff, g: 0xff, b: 0xff },
]

function nearest16Color(rgb: Rgb): { code: number; rgb: Rgb } {
  let best = ANSI_16_PALETTE[0]!
  let bestDistance = Number.POSITIVE_INFINITY
  for (const entry of ANSI_16_PALETTE) {
    const distance = distanceSquared(rgb, entry)
    if (distance < bestDistance) {
      bestDistance = distance
      best = entry
    }
  }
  return { code: best.code, rgb: { r: best.r, g: best.g, b: best.b } }
}

/**
 * 把 hex 颜色量化成对应级别的前景 SGR 参数。
 *
 * - truecolor：`38;2;r;g;b`；
 * - 256：`38;5;n`（6x6x6 色立方 + 24 级灰阶最近色）；
 * - 16：`30`..`37`（暗）/ `90`..`97`（亮）标准 ANSI 前景色号；
 * - none 或非法 hex：`''`。
 */
export function quantizeColor(hex: string, level: ColorLevel): string {
  const rgb = parseHexColor(hex)
  if (rgb === null) return ''
  switch (level) {
    case 'truecolor':
      return `38;2;${String(rgb.r)};${String(rgb.g)};${String(rgb.b)}`
    case '256': {
      const { index } = nearest256Color(rgb)
      return `38;5;${String(index)}`
    }
    case '16': {
      const { code } = nearest16Color(rgb)
      return String(code)
    }
    default:
      return ''
  }
}

/**
 * 界面配色助手：返回该颜色级别下最接近的 `#rrggbb`。
 *
 * none、非法颜色或未定义返回 `undefined`，调用方直接省略 `color` 交给终端默认色。
 */
export function applyColorLevel(
  hex: string | undefined,
  level: ColorLevel,
): string | undefined {
  if (hex === undefined || level === 'none') return undefined
  const rgb = parseHexColor(hex)
  if (rgb === null) return undefined
  switch (level) {
    case 'truecolor':
      return rgbToHex(rgb)
    case '256':
      return rgbToHex(nearest256Color(rgb).rgb)
    case '16':
      return rgbToHex(nearest16Color(rgb).rgb)
    default:
      return undefined
  }
}
