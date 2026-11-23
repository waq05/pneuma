/**
 * media-gen 的公共运行期层：HTTP 小工具、下载、MIME 校验、落附件仓库、组装卡片。
 *
 * ## 为什么这些放在一个文件里
 *
 * 三个适配器都要发请求、要 sleep、要拼 URL；工具与设置页都要把「适配器给的字节」变成
 * 「附件引用 + 卡片」。这些是纯机械动作，放一处才不会出现「openai 适配器重试了、
 * async-template 忘了」这种偏差。适配器只认业务字段，把机械动作全部交给这里。
 *
 * ## 卡片契约（与界面侧逐字一致，别改字段名）
 *
 * ```
 * presentation.call   = { card: 'media', kind, prompt, model, provider }
 * presentation.result = { card: 'media', kind, items: [{ sha, url, mime, bytes, name }] }
 * ```
 *
 * 只带 `url`（`/api/attachments/<sha>?name=…`）与元数据，**不带 base64**：`presentation`
 * 会原样落进会话 jsonl（`src/core/session.ts:1036`），且它不经过密钥遮红链
 * （`src/core/tools.ts:81-84`），所以这里写进去的每个字段都必须与值无关、可重放。
 *
 * ## 依赖方向
 *
 * 本文件对 `adapters.ts` 只做 `import type`；三个适配器反过来在运行期 import 本文件的
 * HTTP 工具。若这里运行期 import `adapters.ts`，ESM 会形成环，初始化顺序不可预测。
 *
 * @module dsc/plugins/media-gen/media
 */
import { readFileSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import type { AttachmentMeta } from '@pneuma/runtime/core/attachments.js'
import {
  MAX_IMAGE_BYTES,
  MAX_MEDIA_BYTES,
  attachmentStore,
  displayName,
  isVisionImageMime,
  sniffMedia,
} from '@pneuma/runtime/core/attachments.js'
import { formatBytes } from '@pneuma/runtime/core/bytes.js'
import type { MediaKind } from './config.js'
import type { MediaGenItem } from './adapters.js'

/** 一次生成结果落盘后的引用（卡片只认这五个字段）。 */
export interface MediaAttachmentRef {
  sha: string
  url: string
  mime: string
  bytes: number
  name: string
}

// ── HTTP 小工具（三个适配器 + 下载共用）──────────────────────────────────────

/** 拼 URL：去掉 base 末尾的 `/` 与 path 开头的 `/`。 */
export function joinUrl(baseUrl: string, path: string): string {
  const base = baseUrl.trim().replace(/\/+$/, '')
  const tail = path.trim().replace(/^\/+/, '')
  if (tail === '') return base
  if (base === '') return `/${tail}`
  return `${base}/${tail}`
}

/** `Authorization: Bearer` 头；没有 key 时给空对象（让端点自己报 401）。 */
export function bearerHeaders(apiKey: string): Record<string, string> {
  return apiKey.trim() === '' ? {} : { authorization: `Bearer ${apiKey.trim()}` }
}

/** 与 fetch 兼容的实现（全局 fetch 或测试塞的假端点）。 */
export function fetchOf(fetchImpl?: typeof fetch): typeof fetch {
  return fetchImpl ?? fetch
}

/** 把响应体压成一行、截到 `limit` 个字符：HTTP 错误里放 body 时用。 */
export function bodySnippet(text: string, limit = 500): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= limit ? flat : `${flat.slice(0, limit)}…`
}

/** 读响应文本，读失败给空串（错误路径上别因为读 body 再抛一次）。 */
export async function readBodyText(response: Response): Promise<string> {
  try {
    return await response.text()
  } catch {
    return ''
  }
}

/** 非 2xx 的响应翻成一句话：状态码 + body 前 500 字（设计文档 §6.1 的要求）。 */
export async function httpErrorOf(response: Response, what: string): Promise<Error> {
  const text = bodySnippet(await readBodyText(response))
  const detail = text === '' ? '（响应体为空）' : text
  return new Error(`${what}失败：HTTP ${String(response.status)} ${detail}`)
}

/** 读 JSON 对象；不是合法 JSON 或顶层不是对象时抛一句可展示的错。 */
export async function jsonObjectOf(response: Response, what: string): Promise<Record<string, unknown>> {
  const text = await readBodyText(response)
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error(`${what}返回的不是 JSON：${bodySnippet(text) === '' ? '（空响应）' : bodySnippet(text)}`)
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${what}返回的 JSON 顶层不是对象`)
  }
  return parsed as Record<string, unknown>
}

/** 中断信号对应的错误：带上调用方给的理由（有的话），名字固定成 AbortError。 */
export function abortError(signal: AbortSignal): Error {
  const reason = signal.reason
  if (reason instanceof Error) return reason
  const error = new Error(typeof reason === 'string' && reason !== '' ? reason : '操作已中断')
  error.name = 'AbortError'
  return error
}

/** 可被中断的 sleep：轮询间隔用，信号一触发立刻醒（不让用户按了停止还干等 5 秒）。 */
export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    if (signal.aborted) {
      reject(abortError(signal))
      return
    }
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(abortError(signal))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolvePromise()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/** 读配置里的数字字段：不是有限数就用缺省，并夹进区间。 */
export function numberOption(
  options: Record<string, unknown>,
  key: string,
  min: number,
  max: number,
  fallback: number,
): number {
  const raw = options[key]
  const num = Number(raw)
  if (raw === undefined || raw === null || raw === '' || !Number.isFinite(num)) return fallback
  return Math.min(Math.max(Math.round(num), min), max)
}

/** 读配置里的字符串字段：空白或缺失用缺省。 */
export function textOption(options: Record<string, unknown>, key: string, fallback = ''): string {
  const raw = options[key]
  return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : fallback
}

// ── MIME 与上限 ──────────────────────────────────────────────────────────────

/** 常见 MIME 的短标签（给工具结论与卡片头行用）。 */
const MIME_LABELS: Record<string, string> = {
  'image/png': 'PNG',
  'image/jpeg': 'JPEG',
  'image/webp': 'WebP',
  'image/gif': 'GIF',
  'video/mp4': 'MP4',
  'video/webm': 'WebM',
  'video/quicktime': 'MOV',
  'video/x-m4v': 'M4V',
  'video/x-msvideo': 'AVI',
}

/** MIME → 短标签；不认识的取 `/` 后面那段。 */
export function mimeLabel(mime: string): string {
  return MIME_LABELS[mime] ?? (mime.split('/')[1] ?? mime)
}

/** MIME → 落盘扩展名（也用于给没名字的结果造名字）。 */
const MIME_EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'video/x-m4v': 'm4v',
  'video/x-msvideo': 'avi',
}

/** 按类别与配置算单文件上限：配置上限与附件仓库类别上限取小。 */
export function limitBytesOf(kind: MediaKind, maxFileMb: number): number {
  const configured = Math.max(1, Math.round(maxFileMb)) * 1024 * 1024
  return Math.min(configured, kind === 'image' ? MAX_IMAGE_BYTES : MAX_MEDIA_BYTES)
}

/**
 * 核一条适配器产出的真实类型与大小。
 *
 * 判据顺序：先按魔数 sniff（不信服务商给的 Content-Type / 协议字段），魔数认得出就以它为准；
 * 认不出时才退回适配器给的 MIME，但**类别必须对**（图就是图、视频就是视频）。图片另外只认
 * 视觉端点吃得下的四类（PNG / JPEG / WebP / GIF）；BMP / SVG / ICO / AVIF 界面画得出来但
 * 端点不认，这里宁可现在报错，也不让整条请求被拒。
 */
export function resolveItemMime(item: MediaGenItem, kind: MediaKind): string {
  const sniffed = sniffMedia(item.bytes.subarray(0, 64))
  const declared = item.mime.trim().toLowerCase()
  const mime = sniffed.kind === kind ? sniffed.mime : declared
  if (!mime.startsWith(`${kind}/`)) {
    throw new Error(`生成服务返回了 ${mime === '' ? '未知格式' : mime}，不是${kind === 'image' ? '图片' : '视频'}`)
  }
  // 这里是「能不能喂给生成服务当参考图 / 返回值」的口径，不是「界面能不能显示」：
  // 视觉端点只吃 PNG / JPEG / WebP / GIF，BMP / SVG / ICO / AVIF 原样发出去会让整条请求失败。
  if (kind === 'image' && !isVisionImageMime(mime)) {
    throw new Error(`生成服务返回的图片格式 ${mime} 浏览器显示不了（只支持 PNG / JPEG / WebP / GIF）`)
  }
  return mime
}

/** MIME → 扩展名；不认识的给 `bin`。 */
export function extensionOf(mime: string): string {
  return MIME_EXTENSIONS[mime] ?? 'bin'
}

/** 按 MIME 造一个默认文件名（适配器没给名字时用）。 */
function fallbackName(mime: string, index: number): string {
  return `generated-${String(index + 1)}.${extensionOf(mime)}`
}

// ── 下载 ─────────────────────────────────────────────────────────────────────

/** 下载到的字节与元数据。 */
export interface DownloadedMedia {
  bytes: Buffer
  mime: string
  name: string
}

/**
 * 下载一个远端媒体地址（同步图片协议给的 `data[].url`、异步协议的 `mediaUrlPath`）。
 *
 * `Content-Type` 只在魔数认不出时兜底；URL 里的文件名只用于展示，落盘名永远是 sha。
 * 视频结果 URL 通常 24 小时过期（即梦文档），所以拿到就下、不要缓存地址。
 */
export async function downloadMedia(
  url: string,
  options: { signal: AbortSignal; fetchImpl?: typeof fetch; headers?: Record<string, string>; what?: string },
): Promise<DownloadedMedia> {
  if (!/^https?:\/\//i.test(url)) throw new Error(`下载地址不是 http(s)：${url}`)
  const what = options.what ?? '下载生成结果'
  let response: Response
  try {
    response = await fetchOf(options.fetchImpl)(url, {
      method: 'GET',
      headers: options.headers,
      signal: options.signal,
    })
  } catch (error) {
    if (options.signal.aborted) throw abortError(options.signal)
    throw new Error(`${what}失败：${error instanceof Error ? error.message : String(error)}`)
  }
  if (!response.ok) throw await httpErrorOf(response, what)
  const bytes = Buffer.from(await response.arrayBuffer())
  if (bytes.length === 0) throw new Error(`${what}失败：下载到的是空文件`)
  const sniffed = sniffMedia(bytes.subarray(0, 64))
  const declared = (response.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
  const mime = sniffed.kind === 'file' && declared !== '' ? declared : sniffed.mime
  let name = ''
  try {
    const pathname = new URL(url).pathname
    name = displayName(pathname.split('/').pop() ?? '')
  } catch {
    name = ''
  }
  return { bytes, mime, name: name === 'attachment' || name === '' ? fallbackName(mime, 0) : name }
}

// ── 参考图 ───────────────────────────────────────────────────────────────────

/**
 * 把工具参数里的 `reference_image` 变成适配器能用的形状。
 *
 * http(s) URL 与 data URL 原样透传；本地路径读成 data URL（即梦的 image_url 字段就吃
 * `data:image/png;base64,…`）。读之前按附件仓库同一套魔数校验，别把随便一个文件当图发出去。
 */
export function loadReferenceImage(value: string, cwd: string): string {
  const raw = value.trim()
  if (/^https?:\/\//i.test(raw) || /^data:/i.test(raw)) return raw
  const path = isAbsolute(raw) ? raw : resolve(cwd, raw)
  let bytes: Buffer
  try {
    bytes = readFileSync(path)
  } catch {
    throw new Error(`参考图读不了：${path}（给绝对路径，或 http(s) / data URL）`)
  }
  if (bytes.length === 0) throw new Error(`参考图是空文件：${path}`)
  if (bytes.length > MAX_IMAGE_BYTES) {
    throw new Error(`参考图超过 ${formatBytes(MAX_IMAGE_BYTES)} 上限：${path}`)
  }
  const sniffed = sniffMedia(bytes.subarray(0, 64))
  // 参考图要原样发给生成服务，判据与视觉端点同一档（能显示 ≠ 能喂端点，见 isVisionImageMime）。
  if (sniffed.kind !== 'image' || !isVisionImageMime(sniffed.mime)) {
    throw new Error(`参考图不是 PNG / JPEG / WebP / GIF：${path}`)
  }
  return `data:${sniffed.mime};base64,${bytes.toString('base64')}`
}

// ── 落盘与卡片 ───────────────────────────────────────────────────────────────

/** 把适配器的产出逐条落进附件仓库；返回给卡片的引用。 */
export function saveGeneratedItems(
  items: readonly MediaGenItem[],
  kind: MediaKind,
  maxFileMb: number,
): MediaAttachmentRef[] {
  if (items.length === 0) throw new Error('生成服务没有返回任何结果')
  const limit = limitBytesOf(kind, maxFileMb)
  const store = attachmentStore()
  return items.map((item, index) => {
    const mime = resolveItemMime(item, kind)
    if (item.bytes.length > limit) {
      throw new Error(
        `生成结果 ${formatBytes(item.bytes.length)} 超过单文件上限 ${formatBytes(limit)}：` +
          '去设置 → 图像 / 视频生成 调大「单文件上限」，或让它生成小一点的尺寸',
      )
    }
    const name = item.name.trim() === '' ? fallbackName(mime, index) : displayName(item.name)
    const meta: AttachmentMeta = store.save(name, item.bytes)
    return { sha: meta.sha, url: meta.url, mime: meta.mime, bytes: meta.bytes, name: meta.name }
  })
}

/** 卡片数据（`presentation`）；字段名与界面侧约定逐字一致，只带引用不带字节。 */
export interface MediaCardData {
  call: { card: 'media'; kind: MediaKind; prompt: string; model: string; provider: string }
  result: { card: 'media'; kind: MediaKind; items: MediaAttachmentRef[] }
}

/** 拼卡片数据。prompt 截到 500 字：卡片只展示开头，别让超长提示词把 jsonl 撑大。 */
export function buildMediaCard(args: {
  kind: MediaKind
  prompt: string
  model: string
  provider: string
  items: readonly MediaAttachmentRef[]
}): MediaCardData {
  const prompt = args.prompt.length <= 500 ? args.prompt : `${args.prompt.slice(0, 500)}…`
  return {
    call: { card: 'media', kind: args.kind, prompt, model: args.model, provider: args.provider },
    result: { card: 'media', kind: args.kind, items: [...args.items] },
  }
}

/** 一句人话的总量说明：`2 张图（PNG，共 256 KB）` / `视频（MP4，3.2 MB）`。 */
export function summarizeItems(kind: MediaKind, items: readonly MediaAttachmentRef[]): string {
  const label = mimeLabel(items[0]?.mime ?? '')
  if (kind === 'video') {
    return `视频（${label}，${formatBytes(items.reduce((sum, item) => sum + item.bytes, 0))}）`
  }
  return `${String(items.length)} 张图（${label}，共 ${formatBytes(items.reduce((sum, item) => sum + item.bytes, 0))}）`
}

/** 把一条图片附件读回 data URL：只在「生成结果交给模型看」打开时用。 */
export function attachmentDataUrl(item: MediaAttachmentRef): string {
  const meta = attachmentStore()
  const bytes = readFileSync(meta.pathOf(item.sha))
  return `data:${item.mime};base64,${bytes.toString('base64')}`
}
