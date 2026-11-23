/**
 * media-view 的纯逻辑层：源地址归一、远端下载、卡片数据与回执文案。
 *
 * ## 卡片契约（与界面侧逐字一致，别改字段名）
 *
 * ```
 * presentation.call   = { card: 'media', kind: 'image' | 'video' }
 * presentation.result = { card: 'media', kind, items: [{ sha, url, mime, bytes, name }] }
 * ```
 *
 * 只带 `url`（`/api/attachments/<sha>?name=…`）与元数据，**不带 base64**：`presentation`
 * 会原样落进会话 jsonl（`src/core/session.ts` 的 tool 记录），且它不经过密钥遮红链
 * （`src/core/tools.ts` 的 `ToolPresentation` 注释）。写进去的每个字段都必须与值无关、可重放。
 *
 * ## 与 media-gen 的关系
 *
 * 两个包都画 `card: 'media'`，但职责不同：media-gen 负责**生成**（外部服务、密钥、长任务），
 * 本包负责**显示**（已有的本地文件或 http(s) 直链）。所以这里不引 media-gen 的任何代码，
 * 只复用 `core/attachments.ts` 这一份仓库实现——功能包之间互相 import 是门禁禁止的方向。
 *
 * @module @pneuma/media-view/media
 */
import { createWriteStream } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { Readable, Transform, type TransformCallback } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { displayName, MAX_MEDIA_BYTES } from '@pneuma/runtime/core/attachments.js'
import type { AttachmentKind } from '@pneuma/runtime/core/attachments.js'
import { formatBytes } from '@pneuma/runtime/core/bytes.js'
import { errText } from '@pneuma/runtime/core/err-text.js'
import { expandHome } from '@pneuma/runtime/core/path-policy.js'

/** 一次调用最多显示几件：超过这个数，会话区一次铺满网格反而看不清。 */
export const MAX_SOURCES = 12

/** 本工具认的两类显示物。 */
export type MediaKind = 'image' | 'video'

/** 一次显示里的单件（卡片只认这五个字段，别的字段一律不进 `presentation`）。 */
export interface MediaItem {
  /** 附件仓库的 sha256（64 位小写十六进制）。 */
  sha: string
  /** 同源读取地址（`/api/attachments/<sha>?name=…`），界面直接塞进 `<img src>` / `<video src>`。 */
  url: string
  /** 宿主按魔数判出来的类型。 */
  mime: string
  /** 字节数。 */
  bytes: number
  /** 展示用文件名（已安全化）。 */
  name: string
}

/** 卡片数据；字段名与界面侧约定逐字一致。 */
export interface MediaCardData {
  call: { card: 'media'; kind: MediaKind }
  result: { card: 'media'; kind: MediaKind; items: MediaItem[] }
}

/** 能显示的格式范围（报错与 README 共用一句话）。 */
export const SUPPORTED_FORMATS = 'PNG / JPEG / WebP / GIF / BMP / SVG / ICO / AVIF 图片与 MP4 / MOV / WebM / AVI 视频'

/** 常见 MIME 的短标签：头行徽章与回执里用，别把 `image/png` 整串塞进一句话。 */
const MIME_LABELS: Record<string, string> = {
  'image/png': 'PNG',
  'image/jpeg': 'JPEG',
  'image/webp': 'WebP',
  'image/gif': 'GIF',
  'image/bmp': 'BMP',
  'image/svg+xml': 'SVG',
  'image/x-icon': 'ICO',
  'image/avif': 'AVIF',
  'video/mp4': 'MP4',
  'video/webm': 'WebM',
  'video/quicktime': 'MOV',
  'video/x-m4v': 'M4V',
  'video/x-msvideo': 'AVI',
}

/** MIME → 短标签；不认识的取 `/` 后面那段（不给一个空字符串）。 */
export function mimeLabel(mime: string): string {
  return MIME_LABELS[mime] ?? (mime.split('/')[1] ?? mime)
}

/** 源是不是 http(s) 直链（其余一律按本地路径处理）。 */
export function isRemoteSource(value: string): boolean {
  return /^https?:\/\//i.test(value)
}

/**
 * 把工具参数里的本地路径收成绝对路径。
 *
 * 先展开 `~`：用户和模型都可能写 `~/Pictures/a.png`，而 `resolve(cwd, '~/…')` 会把它
 * 当成工作目录下一个叫 `~` 的目录。相对路径按会话当前目录解析，与其它文件工具同一口径。
 */
export function localPathOf(cwd: string, value: string): string {
  const expanded = expandHome(value)
  return isAbsolute(expanded) ? expanded : resolve(cwd, expanded)
}

/**
 * 从 URL 里猜一个展示用文件名（只用于展示，落盘名永远是 sha）。
 *
 * 猜不出来就回空串，由调用方按 MIME 造一个兜底名；`decodeURIComponent` 对坏转义序列会抛，
 * 这种 URL 里的名字本来也不可信，保持原样即可。
 */
export function nameOfUrl(url: string): string {
  let pathname: string
  try {
    pathname = new URL(url).pathname
  } catch {
    return ''
  }
  const last = pathname.split('/').pop() ?? ''
  let decoded = last
  try {
    decoded = decodeURIComponent(last)
  } catch {
    // 坏的百分号转义：用原串，不因为一个文件名让整次下载失败
  }
  const name = displayName(decoded)
  return name === 'attachment' ? '' : name
}

/** 把响应体压成一行、截到 `limit` 字：HTTP 错误里放 body 时用。 */
function bodySnippet(text: string, limit = 500): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= limit ? flat : `${flat.slice(0, limit)}…`
}

/** 读响应体，读失败给空串（错误路径上别因为读 body 再抛一次）。 */
async function readBodyText(response: Response): Promise<string> {
  try {
    return await response.text()
  } catch {
    return ''
  }
}

/** 下载落盘后的临时文件（调用方负责删）。 */
export interface DownloadedFile {
  /** 临时文件绝对路径：在 `os.tmpdir()` 下的一次性目录里，用完连同目录一起删。 */
  path: string
  /** 从 URL 猜到的展示名；猜不到是空串。 */
  name: string
  /** 实际写入的字节数。 */
  bytes: number
}

/** 下载选项（测试塞假 fetch，运行时用全局 fetch）。 */
export interface DownloadOptions {
  /** 用户按停止时中断下载。 */
  signal: AbortSignal
  /** 测试用的假 fetch；不传就用全局 fetch。 */
  fetchImpl?: typeof fetch
}

/**
 * 下载一个 http(s) 直链到临时文件。
 *
 * 为什么不把字节拿进内存：视频动辄几十 MB，`arrayBuffer()` 会先攒一整份 Buffer，交给附件仓库
 * 时还要再复制一次；改成 `Readable.fromWeb` → `createWriteStream` 边下边写，进程内存只剩
 * 流缓冲那一小块，同时边写边数字节，超上限立刻停。
 *
 * 临时文件的清理责任在调用方：成功时调用方用 `finally` 删 `path` 所在目录；失败路径（超限、
 * 中断、读不出来）这里自己删。
 *
 * 为什么不信 `Content-Type`：类型最终由调用方按文件头魔数判（`sniffMedia`），这里只负责把
 * 字节拿全。非 2xx 的错误带上状态码与 body 前 500 字——模型与用户都要能看出「是 403 还是 502」。
 */
export async function downloadToFile(url: string, options: DownloadOptions): Promise<DownloadedFile> {
  if (!isRemoteSource(url)) throw new Error(`不是 http(s) 地址：${url}`)
  let response: Response
  try {
    response = await (options.fetchImpl ?? fetch)(url, { method: 'GET', signal: options.signal })
  } catch (error) {
    if (options.signal.aborted) throw new Error('已按你的停止取消显示媒体。')
    throw new Error(`下载失败：${url}（${errText(error)}）`)
  }
  if (!response.ok) {
    const text = bodySnippet(await readBodyText(response))
    throw new Error(`下载失败：${url} 返回 HTTP ${String(response.status)} ${text === '' ? '（响应体为空）' : text}`)
  }
  // 先看声明长度：别先下满 200MiB 再说太大。声明不可信（服务端可能不写或写错），
  // 所以下面「边写边数」的判据仍然保留。
  const declared = Number(response.headers.get('content-length') ?? '')
  if (Number.isFinite(declared) && declared > MAX_MEDIA_BYTES) {
    throw new Error(`下载失败：${url} 文件超过 ${formatBytes(MAX_MEDIA_BYTES)} 上限`)
  }
  if (response.body === null) throw new Error(`下载失败：${url} 拿到的是空文件`)
  const directory = await mkdtemp(join(tmpdir(), 'dsc-media-view-'))
  const path = join(directory, 'download.bin')
  const overLimit = (): Error => new Error(`下载失败：${url} 文件超过 ${formatBytes(MAX_MEDIA_BYTES)} 上限`)
  let bytes = 0
  // 计数放在管道里：读到多少算多少，超过上限就在这一块上中止，后面的字节一个都不写。
  const counter = new Transform({
    transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
      bytes += chunk.length
      if (bytes > MAX_MEDIA_BYTES) {
        callback(overLimit())
        return
      }
      callback(null, chunk)
    },
  })
  try {
    await pipeline(Readable.fromWeb(response.body), counter, createWriteStream(path), { signal: options.signal })
  } catch (error) {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined)
    if (options.signal.aborted) throw new Error('已按你的停止取消显示媒体。')
    // 自己抛的「超过上限」原样往上抛，别再包成「响应体读不出来」。
    if (error instanceof Error && error.message.startsWith('下载失败：')) throw error
    throw new Error(`下载失败：${url} 的响应体读不出来（${errText(error)}）`)
  }
  if (bytes === 0) {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined)
    throw new Error(`下载失败：${url} 拿到的是空文件`)
  }
  return { path, name: nameOfUrl(url), bytes }
}

/**
 * 一条附件元数据 → 卡片里的一件（只挑五个字段，`path` 这类本机绝对路径不许进日志）。
 */
export function itemOf(meta: { sha: string; url: string; mime: string; bytes: number; name: string }): MediaItem {
  return { sha: meta.sha, url: meta.url, mime: meta.mime, bytes: meta.bytes, name: meta.name }
}

/**
 * 按附件仓库的类别确认「这件能显示」，否则给一句说清范围的错。
 *
 * 附件仓库把认不出的格式一律存成 `file`（pdf / txt 都在这一档）：它们不是播放器或
 * `<img>` 吃得下的东西，硬画只会出现一张空白卡，所以现在就说清支持哪些格式。
 * 判据只看 `kind`：图片那一档现在含 BMP / SVG / ICO / AVIF（`sniffMedia` 已认），
 * 浏览器 `<img>` 本身就画得出来，不需要在这里再按 MIME 细分。
 */
export function assertDisplayable(kind: AttachmentKind, source: string): asserts kind is MediaKind {
  if (kind === 'image' || kind === 'video') return
  throw new Error(`${source} 不是能显示的图片或视频：本工具只支持 ${SUPPORTED_FORMATS}（类型按文件头判，不看扩展名）。`)
}

/** 拼卡片数据：`call` 只有 card + kind，`result` 带清单；两处都不带 base64。 */
export function cardOf(kind: MediaKind, items: readonly MediaItem[]): MediaCardData {
  return {
    call: { card: 'media', kind },
    result: { card: 'media', kind, items: [...items] },
  }
}

/**
 * 给模型看的回执：一句话说清显示了几件、什么格式、多大、分别叫什么。
 *
 * 模型看不到画面（视频尤其如此），这句文字就是它回答用户时唯一的依据，所以文件名、
 * 格式与总量都要在，不能只回一个 `ok`。
 */
export function summarize(kind: MediaKind, items: readonly MediaItem[]): string {
  const label = mimeLabel(items[0]?.mime ?? '')
  const total = items.reduce((sum, item) => sum + item.bytes, 0)
  const names = items.map((item) => item.name).join('、')
  if (kind === 'video') {
    return `已在会话里显示 ${String(items.length)} 段视频（${label}，${formatBytes(total)}）：${names}`
  }
  return `已在会话里显示 ${String(items.length)} 张图（${label}，共 ${formatBytes(total)}）：${names}`
}
