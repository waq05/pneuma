/**
 * 终端图像协议：探测、编码（Kitty / iTerm2 / Sixel）与 halfblock 回退。
 *
 * - `detectImageProtocol` 复用 `capabilities.ts` 的纯探测结果，优先级
 *   kitty（Kitty 图形协议）> sixel > iterm2（OSC 1337 File）> halfblock；
 * - `encodeKitty`：base64 载荷按 4096 字符分块，`\x1b_G...;<chunk>\x1b\\`，
 *   首块带 `a=T,f=100,t=d,c=<列>,r=<行>,i=<id?>`，后续块只带 `m=<0|1>`；
 * - `encodeITerm2`：`\x1b]1337;File=name=<base64>;inline=1;size=<字节>;width=...;height=...:<base64>\x07`；
 * - `encodeSixel`：RGBA 混黑底后做 6x6x6 调色板量化（每通道 6 档），按 6 行一带输出
 *   合法的 DCS Sixel（`\x1bP0;1;0q"1;1;W;H#i;2;r;g;b...` 到 `\x1b\\`），带 `!n` 行程压缩；
 * - `resolveImageRenderer`：按协议返回编码器，未知/禁用/能力不足一律回退 halfblock；
 * - 安全上限：单张数据默认且最大 16 MiB、单边最大 4096 像素、Sixel 最多 400 万像素。
 *
 * @module dsc-tui/app/image-protocol
 */
import {
  detectCapabilities,
  type CapabilityEnv,
  type TerminalCapabilities,
} from './capabilities.js'

export type ImageProtocol = 'kitty' | 'sixel' | 'iterm2' | 'halfblock'

/** Kitty 图形协议单块 base64 载荷上限（字符数）。 */
export const KITTY_CHUNK_SIZE = 4096
/** 单张图片协议载荷安全上限（16 MiB）。 */
export const MAX_PROTOCOL_BYTES = 16 * 1024 * 1024
/** 单边像素/格数安全上限。 */
export const MAX_IMAGE_DIMENSION = 4096
/** Sixel 像素总数上限（400 万，约 1024x1024 的四倍）。 */
export const MAX_SIXEL_PIXELS = 4_000_000

/**
 * 探测最合适的图像协议。
 *
 * `caps` 为 `detectCapabilities` 结果的部分覆盖；显式传入的支持标志在 `env` 无 TTY
 * 信息时也视为可交互，显式 `isTTY: false` 则强制回退 halfblock。
 */
export function detectImageProtocol(
  env: CapabilityEnv = {},
  caps?: Partial<TerminalCapabilities>,
): ImageProtocol {
  const base = detectCapabilities(env)
  const explicitSupport =
    caps?.supportsKittyGraphics === true ||
    caps?.supportsSixel === true ||
    caps?.supportsITerm2Images === true
  const isTTY = caps?.isTTY ?? (explicitSupport ? true : base.isTTY)
  const term = (caps?.term ?? base.term).toLowerCase()
  if (!isTTY || term === 'dumb') return 'halfblock'
  if (caps?.supportsKittyGraphics ?? base.supportsKittyGraphics) return 'kitty'
  if (caps?.supportsSixel ?? base.supportsSixel) return 'sixel'
  if (caps?.supportsITerm2Images ?? base.supportsITerm2Images) return 'iterm2'
  return 'halfblock'
}

function validateImageData(data: Uint8Array, label: string): void {
  if (!(data instanceof Uint8Array)) throw new TypeError(`${label}: 需要 Uint8Array 数据`)
  if (data.byteLength === 0) throw new RangeError(`${label}: 图像数据为空`)
  if (data.byteLength > MAX_PROTOCOL_BYTES) {
    throw new RangeError(
      `${label}: 图像数据过大 (${String(data.byteLength)} > ${String(MAX_PROTOCOL_BYTES)})`,
    )
  }
}

function validateDimension(value: number, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${field} 必须是正整数`)
  }
  if (value > MAX_IMAGE_DIMENSION) {
    throw new RangeError(`${field} 超过上限 ${String(MAX_IMAGE_DIMENSION)}`)
  }
  return value
}

export interface KittyEncodeOptions {
  /** 显示列数（终端格）。 */
  columns: number
  /** 显示行数（终端格）。 */
  rows: number
  /** 可选图片 id（Kitty 协议 `i=`）。 */
  id?: number
}

/**
 * 编码 Kitty 图形协议序列。
 *
 * base64 按 4096 字符分块：首块控制串带 `a=T,f=100,t=d,c,r,i?,m`，后续块只有 `m`；
 * 每块形如 `\x1b_G<control>;<chunk>\x1b\\`，最后一块 `m=0`。
 */
export function encodeKitty(data: Uint8Array, options: KittyEncodeOptions): string {
  validateImageData(data, 'kitty')
  const columns = validateDimension(options.columns, 'columns')
  const rows = validateDimension(options.rows, 'rows')
  if (options.id !== undefined) {
    if (!Number.isInteger(options.id) || options.id <= 0 || options.id > 0xffffffff) {
      throw new RangeError('id 必须是正整数')
    }
  }
  const base64 = Buffer.from(data).toString('base64')
  const chunks: string[] = []
  for (let offset = 0; offset < base64.length; offset += KITTY_CHUNK_SIZE) {
    chunks.push(base64.slice(offset, offset + KITTY_CHUNK_SIZE))
  }
  const idPart = options.id !== undefined ? `,i=${String(options.id)}` : ''
  let output = ''
  for (let index = 0; index < chunks.length; index += 1) {
    const chunk = chunks[index] ?? ''
    const more = index < chunks.length - 1
    const control =
      index === 0
        ? `a=T,f=100,t=d,c=${String(columns)},r=${String(rows)}${idPart},m=${more ? '1' : '0'}`
        : `m=${more ? '1' : '0'}`
    output += `\x1b_G${control};${chunk}\x1b\\`
  }
  return output
}

export interface ITerm2EncodeOptions {
  /** 文件名（base64 编码后写进 `name=`），默认 `image.png`。 */
  name?: string
  /** 显示宽度：数字（格）、`40px`、`50%`、`cells` 或 `'auto'`。 */
  width?: number | string
  /** 显示高度：同 `width`。 */
  height?: number | string
}

function sanitizeITerm2Dimension(value: number | string | undefined): string {
  if (value === undefined) return 'auto'
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return 'auto'
    return String(Math.min(MAX_IMAGE_DIMENSION, Math.max(1, Math.round(value))))
  }
  const trimmed = value.trim().toLowerCase()
  if (trimmed === 'auto') return 'auto'
  const match = /^(\d+(?:\.\d+)?)(px|%|cells)?$/.exec(trimmed)
  if (match === null) return 'auto'
  const amount = Number(match[1])
  if (!Number.isFinite(amount) || amount <= 0) return 'auto'
  const unit = match[2] ?? ''
  const clamped = unit === '%' ? Math.min(100, amount) : Math.min(MAX_IMAGE_DIMENSION, amount)
  return `${String(clamped)}${unit}`
}

/**
 * 编码 iTerm2 内联图片（OSC 1337 File）。
 *
 * 参数顺序固定为 `name=<base64 文件名>;inline=1;size=<字节>;width=...;height=...`，
 * 文件名走 base64、宽高做白名单校验，恶意控制字符不会进入 OSC 头。
 */
export function encodeITerm2(data: Uint8Array, options: ITerm2EncodeOptions = {}): string {
  validateImageData(data, 'iterm2')
  const rawName =
    typeof options.name === 'string' && options.name !== '' ? options.name : 'image.png'
  const name = Buffer.from(rawName, 'utf8').toString('base64')
  const width = sanitizeITerm2Dimension(options.width)
  const height = sanitizeITerm2Dimension(options.height)
  const args = `name=${name};inline=1;size=${String(data.byteLength)};width=${width};height=${height}`
  const payload = Buffer.from(data).toString('base64')
  return `\x1b]1337;File=${args}:${payload}\x07`
}

function quantizeChannel(value: number): number {
  const clamped = Math.max(0, Math.min(255, Math.round(value)))
  const level = Math.round((clamped / 255) * 5)
  return Math.round((level / 5) * 255)
}

function channelPercent(value: number): number {
  return Math.round((value * 100) / 255)
}

function appendSixelRun(output: string, char: string, count: number): string {
  if (count <= 0) return output
  if (count >= 4) return `${output}!${String(count)}${char}`
  return output + char.repeat(count)
}

/**
 * 把 RGBA 像素编码成 Sixel 序列（开头 `\x1bP0;1;0q`，结尾 `\x1b\\`）。
 *
 * 简化策略：半透明像素先混到黑底；每通道量化到 6 档（共 216 色，足够 Sixel 256
 * 色表），只输出实际用到的颜色；每个 6 行带内按颜色输出 `#i` 色号 + 6 位掩码字符
 * （`?`..`~`），同色连续位用 `!n<char>` 压缩，颜色层之间 `$`、带之间 `-`。
 * 同时输出 `"1;1;<宽>;<高>` 光栅属性，解码器可按它还原尺寸。
 */
export function encodeSixel(rgba: Uint8Array, width: number, height: number): string {
  if (!(rgba instanceof Uint8Array)) throw new TypeError('sixel: 需要 Uint8Array RGBA 数据')
  if (rgba.byteLength > MAX_PROTOCOL_BYTES) {
    throw new RangeError('sixel: 图像数据超过安全上限')
  }
  const w = validateDimension(width, 'width')
  const h = validateDimension(height, 'height')
  if (w * h > MAX_SIXEL_PIXELS) {
    throw new RangeError(`sixel: 像素数超过上限 ${String(MAX_SIXEL_PIXELS)}`)
  }
  const required = w * h * 4
  if (required > MAX_PROTOCOL_BYTES) {
    throw new RangeError('sixel: 图像数据超过安全上限')
  }
  if (rgba.byteLength < required) {
    throw new RangeError(
      `sixel: RGBA 数据不足 (${String(rgba.byteLength)} < ${String(required)})`,
    )
  }

  const palette: { r: number; g: number; b: number }[] = []
  const colorIndex = new Map<number, number>()
  const indices = new Uint8Array(w * h)
  for (let pixel = 0; pixel < w * h; pixel += 1) {
    const base = pixel * 4
    const alpha = rgba[base + 3] ?? 255
    let red = rgba[base] ?? 0
    let green = rgba[base + 1] ?? 0
    let blue = rgba[base + 2] ?? 0
    if (alpha !== 255) {
      const ratio = Math.max(0, Math.min(255, alpha)) / 255
      red = Math.round(red * ratio)
      green = Math.round(green * ratio)
      blue = Math.round(blue * ratio)
    }
    const qr = quantizeChannel(red)
    const qg = quantizeChannel(green)
    const qb = quantizeChannel(blue)
    const key = (qr << 16) | (qg << 8) | qb
    let index = colorIndex.get(key)
    if (index === undefined) {
      index = palette.length
      palette.push({ r: qr, g: qg, b: qb })
      colorIndex.set(key, index)
    }
    indices[pixel] = index
  }

  let output = `\x1bP0;1;0q"1;1;${String(w)};${String(h)}`
  for (let index = 0; index < palette.length; index += 1) {
    const color = palette[index]!
    output += `#${String(index)};2;${String(channelPercent(color.r))};${String(channelPercent(color.g))};${String(channelPercent(color.b))}`
  }

  const bandCount = Math.ceil(h / 6)
  for (let band = 0; band < bandCount; band += 1) {
    const y0 = band * 6
    const colorsInBand = new Set<number>()
    for (let y = y0; y < Math.min(h, y0 + 6); y += 1) {
      for (let x = 0; x < w; x += 1) {
        colorsInBand.add(indices[y * w + x] ?? 0)
      }
    }
    const sorted = Array.from(colorsInBand).sort((a, b) => a - b)
    for (let position = 0; position < sorted.length; position += 1) {
      const color = sorted[position]!
      output += `#${String(color)}`
      let runChar = ''
      let runLength = 0
      for (let x = 0; x < w; x += 1) {
        let mask = 0
        for (let dy = 0; dy < 6; dy += 1) {
          const y = y0 + dy
          if (y < h && indices[y * w + x] === color) mask |= 1 << dy
        }
        const char = String.fromCharCode(63 + mask)
        if (char === runChar) {
          runLength += 1
        } else {
          output = appendSixelRun(output, runChar, runLength)
          runChar = char
          runLength = 1
        }
      }
      output = appendSixelRun(output, runChar, runLength)
      if (position < sorted.length - 1) output += '$'
    }
    if (band < bandCount - 1) output += '-'
  }
  return `${output}\x1b\\`
}

export interface ResolveImageRendererOptions {
  /** false 时直接回退 halfblock（例如用户关闭了无损图片协议）。 */
  enabled?: boolean
  /** 单张图片字节上限；默认且最大 `MAX_PROTOCOL_BYTES`。 */
  maxBytes?: number
  /** 终端能力探测结果；对应协议能力为 false 时回退 halfblock。 */
  capabilities?: Partial<
    Pick<
      TerminalCapabilities,
      'supportsKittyGraphics' | 'supportsSixel' | 'supportsITerm2Images'
    >
  >
  /** 等价于 `capabilities` 的扁平写法（`capabilities` 优先）。 */
  supportsKittyGraphics?: boolean
  supportsSixel?: boolean
  supportsITerm2Images?: boolean
}

export interface ImageRendererEncodeOptions {
  /** Kitty：显示列数（默认 40）。 */
  columns?: number
  /** Kitty：显示行数（默认 20）。 */
  rows?: number
  /** Kitty：图片 id。 */
  id?: number
  /** iTerm2：文件名。 */
  name?: string
  /** iTerm2：显示宽/高（数字、`40px`、`50%` 或 `'auto'`）。 */
  width?: number | string
  height?: number | string
  /** Sixel：RGBA 原始像素宽高（`data` 必须是 RGBA 字节）。 */
  pixelWidth?: number
  pixelHeight?: number
}

export interface ImageRenderer {
  protocol: ImageProtocol
  /** true 表示已回退到 halfblock 字符画（`encode` 固定返回 null）。 */
  fallback: boolean
  /** 编码为终端序列；halfblock 返回 null，由调用方走 `renderImageBlock`。 */
  encode(data: Uint8Array, options?: ImageRendererEncodeOptions): string | null
}

function resolveRendererMaxBytes(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return MAX_PROTOCOL_BYTES
  return Math.min(MAX_PROTOCOL_BYTES, Math.max(0, Math.floor(value)))
}

function validateRendererData(data: Uint8Array, maxBytes: number, label: string): void {
  if (!(data instanceof Uint8Array)) throw new TypeError(`${label}: 需要 Uint8Array 数据`)
  if (data.byteLength > maxBytes) {
    throw new RangeError(
      `${label}: 图像数据过大 (${String(data.byteLength)} > ${String(maxBytes)})`,
    )
  }
}

/**
 * 按协议解析出可用的图像渲染器；未知协议、`enabled: false` 或能力标志为 false
 * 时回退 halfblock。`halfblock` 的 `encode` 返回 null（真渲染由 `image-blocks.ts` 负责）。
 */
export function resolveImageRenderer(
  protocol: ImageProtocol | string,
  options: ResolveImageRendererOptions = {},
): ImageRenderer {
  const caps = options.capabilities
  const kittyAllowed = caps?.supportsKittyGraphics ?? options.supportsKittyGraphics
  const sixelAllowed = caps?.supportsSixel ?? options.supportsSixel
  const itermAllowed = caps?.supportsITerm2Images ?? options.supportsITerm2Images
  let resolved: ImageProtocol = 'halfblock'
  if (options.enabled !== false) {
    if (protocol === 'kitty' && kittyAllowed !== false) resolved = 'kitty'
    else if (protocol === 'sixel' && sixelAllowed !== false) resolved = 'sixel'
    else if (protocol === 'iterm2' && itermAllowed !== false) resolved = 'iterm2'
  }

  if (resolved === 'halfblock') {
    return {
      protocol: 'halfblock',
      fallback: true,
      encode: () => null,
    }
  }

  const maxBytes = resolveRendererMaxBytes(options.maxBytes)
  if (resolved === 'kitty') {
    return {
      protocol: 'kitty',
      fallback: false,
      encode: (data, encodeOptions = {}) => {
        validateRendererData(data, maxBytes, 'kitty')
        const columns = encodeOptions.columns ?? 40
        const rows = encodeOptions.rows ?? 20
        return encodeKitty(data, {
          columns,
          rows,
          ...(encodeOptions.id === undefined ? {} : { id: encodeOptions.id }),
        })
      },
    }
  }
  if (resolved === 'iterm2') {
    return {
      protocol: 'iterm2',
      fallback: false,
      encode: (data, encodeOptions = {}) => {
        validateRendererData(data, maxBytes, 'iterm2')
        return encodeITerm2(data, {
          name: encodeOptions.name,
          width: encodeOptions.width,
          height: encodeOptions.height,
        })
      },
    }
  }
  return {
    protocol: 'sixel',
    fallback: false,
    encode: (data, encodeOptions = {}) => {
      validateRendererData(data, maxBytes, 'sixel')
      if (encodeOptions.pixelWidth === undefined || encodeOptions.pixelHeight === undefined) {
        throw new RangeError('sixel: 需要 pixelWidth/pixelHeight')
      }
      return encodeSixel(data, encodeOptions.pixelWidth, encodeOptions.pixelHeight)
    },
  }
}
