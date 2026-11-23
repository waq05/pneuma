/**
 * 媒体工具卡的纯逻辑（图像 / 视频生成，`generate_image` / `generate_video`）：这次生成了
 * 什么、几张、什么格式、多大、失败没有。
 *
 * 数据从哪来：**工具卡上的卡片数据**（`ToolCallView.presentation`），不是结果文本。
 * 宿主对这张卡的词汇是：
 *
 * ```
 * presentation.call   = { card: 'media', kind: 'image' | 'video', prompt?, model?, provider? }
 * presentation.result = { card: 'media', kind: 'image' | 'video',
 *                         items: [{ sha, url, mime, bytes, name }], state?: 'failed', reason?: string }
 * ```
 *
 * 为什么不解析结果文本：生成工具的结果是「已生成 1 张图：1024×1024，PNG 128 KB」这种给人看的
 * 一句话，**没有结构化字段**；从散文里抠路径 / 体积只能靠猜，猜错就把一张图的地址画成另一张。
 *
 * 与宿主的关系：宿主有同一份判据（`src/packages/ui-transcript/ui/tool-card/media-model.ts`），
 * 这里**照着它的语义另写一份**——遥控端跑在浏览器里，import 不到宿主那套 Node 侧模块图。
 * 两份判据的口径一起变才有意义，所以那边改了要回来对一遍；注释写清为什么，不是为了复用。
 *
 * 三条口径（与宿主同一套）：
 *   1. **`url` 只拿引用、绝不碰字节**：卡片只把 `/api/attachments/<sha>` 塞进 `<img>` /
 *      `<video>`，由宿主同源路由伺服（支持 Range，手机上拖视频进度条靠它）；
 *   2. **卡片数据不合格就返回 null**：调用方据此回落通用工具卡（原样参数与结果原文都在，
 *      一个字都不丢）。半张卡比通用卡更糟——读者会以为「生成物就是这样」；
 *   3. **失败态是卡片的一种合法形状**：`state: 'failed'` + `reason` 时没有 `items`，
 *      那不是坏数据，界面要画那句 reason。
 *
 * 本文件零 React、零 DOM：selfcheck 用 Node 的类型擦除直接载入它跑真代码，不必在探针里
 * 复刻一份判据。
 */

import { formatBytes } from './attachments.js'

/** 这张卡认的两档生成物。 */
export type MediaKind = 'image' | 'video'

/** 一件生成物：同源引用 + 展示用的元数据（字段形状见模块头）。 */
export interface MediaItem {
  /** 附件仓库的 sha256（64 位小写十六进制）。 */
  sha: string
  /** 同源读取地址（`/api/attachments/<sha>?name=…`），直接塞进 `<img src>` / `<video src>`。 */
  url: string
  /** 宿主按魔数判出来的类型（`image/png` / `video/mp4` …）；渲染层按它决定画图还是画播放器。 */
  mime: string
  /** 字节数（宿主写的是落盘长度）。 */
  bytes: number
  /** 展示用文件名（宿主已安全化）。 */
  name: string
}

/** 调用阶段卡片里这张卡用得上的字段（`presentation.call`）。 */
export interface MediaCall {
  /** 生成的是图片还是视频。 */
  kind: MediaKind
  /** 用户交给生成工具的描述；没给就是 null。 */
  prompt: string | null
  /** 实际用的模型名；没给就是 null。 */
  model: string | null
  /** 服务名；没给就是 null。 */
  provider: string | null
}

/** 结果卡片解析出来的视图（`presentation.result`）。 */
export interface MediaResult {
  /** 生成的是图片还是视频。 */
  kind: MediaKind
  /** 生成物清单，按宿主给的顺序；失败态为空数组。 */
  items: MediaItem[]
  /** `ok` = 生成成功（`items` 非空）；`failed` = 生成失败（`reason` 是人话，可能为空）。 */
  state: 'ok' | 'failed'
  /** 失败原因（人话）；成功或宿主没给就是 null。 */
  reason: string | null
}

/** 可渲染图片的 MIME 前缀：浏览器 `<img>` 吃得下这一整族（含 svg）。 */
const IMAGE_MIME_PREFIX = 'image/'

/**
 * 浏览器能直接播的视频容器。
 *
 * 只认这三种：`<video>` 拿到别的（`video/quicktime` / `video/x-msvideo` / HLS 的
 * `application/vnd.apple.mpegurl`）时要么黑屏、要么根本不认，画一个空播放器比一张下载卡更糟。
 */
const PLAYABLE_VIDEO_MIMES: ReadonlySet<string> = new Set(['video/mp4', 'video/webm', 'video/ogg'])

/** 附件 sha 的合法形状（与 `src/core/attachments.ts` 同一条：64 位小写十六进制）。 */
const SHA_RE = /^[0-9a-f]{64}$/

/** 同源附件地址（形状见宿主 `core/attachments.ts` 的 `attachmentUrl`；只认这一族）。 */
const ATTACHMENT_URL_RE = /^\/api\/attachments\/[0-9a-f]{64}(?:\?|$)/

/** 一张卡最多画这么多件；协议层已经截过 12，这里再兜一次（单独调用也不失控）。 */
const MAX_ITEMS = 12

/**
 * 一个 MIME 能不能画成 `<img>`。
 *
 * @param mime 宿主给的类型（可能是空串或别的形状）
 * @returns 是图片族就 true
 */
export function isImageMime(mime: string): boolean {
  return mime.toLowerCase().startsWith(IMAGE_MIME_PREFIX)
}

/**
 * 一个 MIME 能不能交给浏览器 `<video>` 直接播。
 *
 * @param mime 宿主给的类型
 * @returns 是 mp4 / webm / ogg 就 true
 */
export function isPlayableVideoMime(mime: string): boolean {
  return PLAYABLE_VIDEO_MIMES.has(mime.toLowerCase())
}

/**
 * MIME 的短格式：`image/png` → `PNG`，`video/mp4` → `MP4`。
 *
 * 头行与说明行要挤在一行里，`image/png` 这十个字符比整句读数还长。认不出斜杠就原样交回，
 * 不擅自补前缀。
 *
 * @param mime 宿主给的类型
 */
export function shortMimeOf(mime: string): string {
  const slash = mime.indexOf('/')
  if (slash < 0 || slash === mime.length - 1) return mime
  return mime.slice(slash + 1).toUpperCase()
}

/**
 * 头行那枚徽章的文字（`2 张图 · PNG 128 KB` / `视频 · MP4 3.2 MB`）。
 *
 * 图片报「几张 + 第一张的格式与体积」（多张图共用一次生成请求时格式体积差不了多少）；
 * 视频报「视频 + 格式与体积」（一次生成只有一个视频，条数是废话）。失败态与没有结果时
 * **什么都不报**：状态列已经说了失败，再报「0 张图」只会让人以为生成了一个空文件。
 *
 * @param result 结果视图（还没落地 / 形状认不出时是 null）
 * @returns 徽章文字；不该显示时是空串
 */
export function mediaBadgeOf(result: MediaResult | null): string {
  if (result === null || result.state === 'failed') return ''
  const first = result.items[0]
  if (first === undefined) return ''
  const mime = shortMimeOf(first.mime)
  const size = formatBytes(first.bytes)
  if (result.kind === 'image') return `${String(result.items.length)} 张图 · ${mime} ${size}`
  return `视频 · ${mime} ${size}`
}

/**
 * 读调用阶段卡片（`presentation.call`）。
 *
 * 什么时候用得上：宿主把「准备生成什么」先交出来、结果还没落地时（还在跑的那一瞬），
 * 卡片据此认领调用并画「生成中」。`kind` 是唯一必填字段——没有它连画图还是画播放器都决定
 * 不了；`prompt` / `model` / `provider` 是可选的说明字段。
 *
 * @param presentation 工具卡上的卡片数据（跨进程重放来的未校验数据）
 * @returns 调用视图；不是媒体卡或形状不对时 null（回落通用卡）
 */
export function mediaCallOf(presentation: unknown): MediaCall | null {
  if (!isRecord(presentation)) return null
  const call = presentation['call']
  if (!isRecord(call)) return null
  if (call['card'] !== 'media') return null
  const kind = mediaKindOf(call['kind'])
  if (kind === null) return null
  // 可选字段要么没给、要么是字符串：给了数字 / null 这种形状说明宿主写坏了，整份不认
  //（「没说」与「说了一个读不懂的值」是两件事，后者画出来只会误导）。
  for (const key of ['prompt', 'model', 'provider'] as const) {
    if (!optionalTextOk(call[key])) return null
  }
  return {
    kind,
    prompt: optionalText(call['prompt']),
    model: optionalText(call['model']),
    provider: optionalText(call['provider']),
  }
}

/**
 * 读结果卡片（`presentation.result`）。
 *
 * 判据顺序（与宿主 `media-model.ts` 一致）：
 *  1. `card === 'media'`——别的卡各有自己的渲染位置；
 *  2. `kind` 只能是 `image` / `video`——决定画网格还是播放器，猜不得；
 *  3. `state` 要么没给（成功），要么是 `'failed'`——别的值说明宿主与界面已经不一致；
 *  4. 失败态只认 `reason`（可空字符串），**不读 `items`**：失败时宿主不保证有清单；
 *  5. 成功态 `items` 必须是非空数组，每一项五个字段都过类型校验。
 *
 * 注意：协议层（`protocol.ts`）在把快照交给组件之前已经按同一判据洗过一遍——坏件在那里
 * 就被丢掉了。这里再校验一次是为了「单独调用也安全」；走到这一步的输入已经是洗过的，
 * 所以第 5 条不会因为一件坏数据把整张卡回收。
 *
 * @param presentation 工具卡上的卡片数据
 * @returns 结果视图；不是媒体卡或形状不对时 null（回落通用卡）
 */
export function mediaResultOf(presentation: unknown): MediaResult | null {
  if (!isRecord(presentation)) return null
  const result = presentation['result']
  if (!isRecord(result)) return null
  if (result['card'] !== 'media') return null
  const kind = mediaKindOf(result['kind'])
  if (kind === null) return null
  const state = result['state']
  if (state !== undefined && state !== 'failed') return null
  if (state === 'failed') {
    const reason = result['reason']
    if (reason !== undefined && typeof reason !== 'string') return null
    const text = typeof reason === 'string' ? reason.trim() : ''
    return { kind, items: [], state: 'failed', reason: text === '' ? null : text }
  }
  const rawItems = result['items']
  if (!Array.isArray(rawItems) || rawItems.length === 0) return null
  const list: readonly unknown[] = rawItems
  const items: MediaItem[] = []
  for (const raw of list) {
    const item = mediaItemOf(raw)
    if (item === null) return null
    items.push(item)
    if (items.length >= MAX_ITEMS) break
  }
  if (items.length === 0) return null
  return { kind, items, state: 'ok', reason: null }
}

/** `kind` 字段 → 两档之一；给了别的（数组、数字、`'audio'`）一律 null。 */
function mediaKindOf(value: unknown): MediaKind | null {
  return value === 'image' || value === 'video' ? value : null
}

/**
 * 一件生成物的五个字段校验。
 *
 * 为什么 `sha` 与 `url` 都要求形状：`url` 会直接进 `<img src>` / `<video src>` / `<a href>`，
 * 一个 `javascript:` 或跨站地址到了这里就是「把外部字符串当资源地址用」。宿主自己写的一定是
 * `/api/attachments/<sha>?name=…`，所以只认这一族。
 *
 * @param value 未校验的一件
 * @returns 归一化后的一件；形状不对返回 null
 */
function mediaItemOf(value: unknown): MediaItem | null {
  if (!isRecord(value)) return null
  const sha = value['sha']
  if (typeof sha !== 'string' || !SHA_RE.test(sha)) return null
  const url = value['url']
  if (typeof url !== 'string' || !ATTACHMENT_URL_RE.test(url)) return null
  const mime = value['mime']
  if (typeof mime !== 'string' || mime.trim() === '') return null
  const bytes = value['bytes']
  if (typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < 0) return null
  const name = value['name']
  if (typeof name !== 'string' || name.trim() === '') return null
  return { sha, url, mime: mime.trim(), bytes, name: name.trim() }
}

/** 可选说明字段：没给 → null；给了字符串 → 去空白后非空即原文，空串 → null。 */
function optionalText(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim()
  return text === '' ? null : text
}

/** 可选说明字段的形状判定：`undefined` 或字符串算合格。 */
function optionalTextOk(value: unknown): boolean {
  return value === undefined || typeof value === 'string'
}

/** JSON 对象（不是数组、不是 null）。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
