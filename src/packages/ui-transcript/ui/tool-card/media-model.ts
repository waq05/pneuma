/**
 * 媒体工具卡的纯逻辑（图像 / 视频生成，`generate_image` / `generate_video`）：这次生成了什么、
 * 几张、什么格式、多大、失败没有。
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
 * 一句话，**没有结构化字段**（文件名、附件地址都在卡片数据里）。从散文里抠路径 / 体积只能靠猜，
 * 猜错就把一张图的地址画成另一张。卡片数据是结构化、可重放、刷新会话还在的（`core/session.ts`
 * 的 tool 记录与 `adapter/transcript.ts` 的 `tool/presentation` 分支），所以这里只认它。
 *
 * 三条口径：
 *   1. **`url` 只拿引用、绝不碰字节**：卡片只把 `/api/attachments/<sha>?name=…` 塞进
 *      `<img src>` / `<video src>`，由宿主同源路由（支持 Range，视频拖进度条靠它）伺服；
 *      base64 塞进界面契约等于每次会话快照都驮着几 MB（`read-image-model.ts` 的文件头记过
 *      同一笔账）；
 *   2. **卡片数据不合格就返回 null**：调用方据此回落通用工具卡（原样参数与结果原文都在，
 *      一个字都不丢）。半张卡比通用卡更糟——读者会以为「生成物就是这样」；
 *   3. **失败态是卡片的一种合法形状**：`state: 'failed'` + `reason` 时没有 `items`，那不是
 *      坏数据（生成工具在进度已过、最终失败时可以这么回，见设计文档附录 A）。
 *
 * 本文件**零 import**：与 `read-image-model.ts` / `web-model.ts` 同一条红线——Node 的类型擦除
 * 能直接载入它跑真代码，不必在探针里复刻一份判据。
 *
 * @module dsc-ui-shell/plugins/transcript/tool-card/media-model
 */

/** 这张卡认的两档生成物。 */
export type MediaKind = 'image' | 'video'

/** 一件生成物：同源引用 + 展示用的元数据（字段形状见模块头）。 */
export interface MediaItem {
  /** 附件仓库的 sha256（64 位小写十六进制）。 */
  sha: string
  /** 同源读取地址（`/api/attachments/<sha>?name=…`），直接塞进 `<img src>` / `<video src>`。 */
  url: string
  /** 宿主按魔数判出来的类型（`image/png` / `video/mp4` …）；渲染层按它决定画图、画播放器还是降级。 */
  mime: string
  /** 字节数（宿主写的是落盘长度，这里原样带出来给 `formatBytes`）。 */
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
  /** 服务名（配置里那张服务表的名称）；没给就是 null。 */
  provider: string | null
}

/** 结果卡片解析出来的视图（`presentation.result`）。 */
export interface MediaResult {
  /** 生成的是图片还是视频（头行徽章与展开体都按它分流）。 */
  kind: MediaKind
  /** 生成物清单，按宿主给的顺序；失败态为空数组。 */
  items: MediaItem[]
  /**
   * `ok` = 生成成功（`items` 非空）；`failed` = 生成失败（`reason` 是人话，可能为空）。
   *
   * 为什么不用 `result | null` 两态：失败是**卡片数据自己声明的**一种收尾，界面要画那句
   * reason；把它当「没有数据」会退化成通用卡，理由反而藏进结果文本里。
   */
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
 * 与设计文档「按 MIME 降级，文案说清」同一条口径。
 */
const PLAYABLE_VIDEO_MIMES: ReadonlySet<string> = new Set(['video/mp4', 'video/webm', 'video/ogg'])

/** 附件 sha 的合法形状（与 `core/attachments.ts` 同一条：64 位小写十六进制）。 */
const SHA_RE = /^[0-9a-f]{64}$/

/** 同源附件地址（形状见 `core/attachments.ts` 的 `attachmentUrl`；只认这一族）。 */
const ATTACHMENT_URL_RE = /^\/api\/attachments\/[0-9a-f]{64}(?:\?|$)/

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
 * 头行那枚徽章要挤在一行里，`image/png` 这十个字符比整句读数还长。认不出斜杠（宿主写了别的
 * 形状）就原样交回去，不擅自补前缀。口径与 `read-image-view.tsx` 的 `shortMimeOf` 相同——
 * 两边各自一份是因为那张卡不该为了一个五行的函数反向依赖这张卡。
 *
 * @param mime 宿主给的类型
 */
export function shortMimeOf(mime: string): string {
  const slash = mime.indexOf('/')
  if (slash < 0 || slash === mime.length - 1) return mime
  return mime.slice(slash + 1).toUpperCase()
}

/**
 * 读调用阶段卡片（`presentation.call`）。
 *
 * 什么时候用得上：宿主把「准备生成什么」先交出来、结果还没落地时（`state` 还没有的那一瞬），
 * 卡片据此认领调用并画「生成中」。`kind` 是这一档唯一必填的字段——没有它渲染层连画图还是画
 * 播放器都决定不了；`prompt` / `model` / `provider` 是可选的说明字段。
 *
 * @param presentation 工具卡上的卡片数据（跨进程 / 从日志重放来的未校验数据）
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
 * 判据顺序：
 *  1. `card === 'media'`——别的卡（web / diff / terminal…）各有自己的渲染位置；
 *  2. `kind` 只能是 `image` / `video`——决定画网格还是播放器，猜不得；
 *  3. `state` 要么没给（成功），要么是 `'failed'`——别的值说明宿主与界面已经不一致；
 *  4. 失败态只认 `reason`（可空字符串），**不读 `items`**：失败时宿主不保证有清单；
 *  5. 成功态 `items` 必须是非空数组，每一项五个字段都过类型校验。**一条坏的就整份不认**：
 *     卡片是给人看的，一份自己都说不清某件生成物是什么的数据，画出来只会让读者认错图。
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
  }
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
 * `/api/attachments/<sha>?name=…`（`core/attachments.ts` 的 `attachmentUrl`），所以只认这一族。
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
