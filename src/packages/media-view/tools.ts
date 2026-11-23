/**
 * `display_media` 工具：把本地文件或 http(s) 直链里的图片 / 视频显示到会话区。
 *
 * ## 为什么需要它
 *
 * 「生成了一张图 / 录了一段视频」之后，模型如果只回一句路径，用户得自己去文件管理器找；
 * 会话区已有媒体卡（图片网格 + 灯箱、视频播放器），但没有一条「把已有媒体放上去」的通道。
 * 这个工具就是那条通道，口径与 `core/attachments.ts` 一致：字节先落附件仓库（内容寻址、
 * 去重、按类别限大小），卡片只拿 `sha` 与同源 `url`，绝不把 base64 塞进会话日志。
 *
 * ## 类型只认魔数
 *
 * 扩展名与 URL 的 `Content-Type` 都不可信（`.png` 里可能是 pdf、图床可能一律回
 * `application/octet-stream`），所以一律 `sniffMedia` 按文件头判；认不出的一律报「不在支持范围」，
 * 而不是硬存成一张空白卡。图片只认 PNG / JPEG / WebP / GIF（界面 `<img>` 画得出的四类），
 * 视频认 MP4 / MOV / M4V / WebM / AVI（浏览器放不了的格式由媒体卡自己降级成下载卡）。
 *
 * ## 失败一律抛错
 *
 * 错误文案直接面向用户（路径读不了、HTTP 403、格式不支持、混排），没有「返回一张失败卡」
 * 这条路：失败时没有任何可显示的字节，画一张空卡对用户没有信息量。
 *
 * @module @pneuma/media-view/tools
 */
import { readFileSync, statSync } from 'node:fs'
import { basename } from 'node:path'
import {
  MAX_MEDIA_BYTES,
  attachmentStore,
  sniffMedia,
  type AttachmentMeta,
} from '@pneuma/runtime/core/attachments.js'
import { formatBytes } from '@pneuma/runtime/core/bytes.js'
import { errText } from '@pneuma/runtime/core/err-text.js'
import { readBlockReason } from '@pneuma/runtime/core/path-policy.js'
import type { ToolContext, ToolEntry, ToolOutput } from '@pneuma/runtime/core/tools.js'
import {
  MAX_SOURCES,
  SUPPORTED_FORMATS,
  assertDisplayable,
  cardOf,
  downloadSource,
  isRemoteSource,
  itemOf,
  localPathOf,
  summarize,
  type MediaKind,
} from './media.js'

/** 判魔数只读前 64 字节（与 `core/attachments.ts` 的 HEAD_BYTES 同一个口径）。 */
const HEAD_BYTES = 64

/**
 * 读并收口 `sources` 参数。
 *
 * 三个错误分别对应「参数形状不对 / 没给 / 给太多」：模型看得到具体原因，下次就知道怎么改。
 */
export function readSources(args: Record<string, unknown>): string[] {
  const raw = args['sources']
  if (!Array.isArray(raw)) {
    throw new Error('sources 必须是数组：把本地路径或 http(s) 直链放进数组，例如 ["a.png", "https://example.com/b.mp4"]。')
  }
  if (raw.length === 0) throw new Error('sources 不能为空：至少给一个本地路径或 http(s) 直链。')
  if (raw.length > MAX_SOURCES) {
    throw new Error(`一次最多显示 ${String(MAX_SOURCES)} 个媒体，这次给了 ${String(raw.length)} 个：请分几次调用。`)
  }
  return raw.map((value, index) => {
    if (typeof value !== 'string' || value.trim() === '') {
      throw new Error(`sources[${String(index)}] 必须是非空的本地路径或 http(s) 直链。`)
    }
    return value.trim()
  })
}

/** 远端文件猜不出名字时的兜底展示名（按魔数判出的 MIME 给扩展名）。 */
function fallbackRemoteName(index: number, mime: string): string {
  return `remote-${String(index + 1)}.${mime.split('/')[1] ?? 'bin'}`
}

/** 落附件仓库；把仓库的报错（超上限、空文件）包成一句面向用户的话。 */
function saveAttachment(name: string, bytes: Buffer): AttachmentMeta {
  try {
    return attachmentStore().save(name, bytes)
  } catch (error) {
    throw new Error(`保存附件失败：${errText(error)}`)
  }
}

/**
 * 读一件本地文件：路径护栏 → 存在 / 是普通文件 / 非空 / 不超上限 → 按魔数判类型 → 落仓库。
 *
 * 读之前先 `stat`：几百 MB 的视频如果先 `readFileSync` 再判上限，内存会先被吃掉一大截。
 * 上限先按「所有附件类别里最宽的一档」（200MiB）拦，图片更严的 20MiB 由仓库自己再判一次。
 */
function loadLocalFile(source: string, ctx: ToolContext): AttachmentMeta {
  const path = localPathOf(ctx.cwd, source)
  // 路径护栏：与 read / read_image / ocr_image 同一份名单（凭据、私钥、dsc 自己的控制文件）。
  const blocked = readBlockReason(path)
  if (blocked !== null) throw new Error(blocked)
  let info: ReturnType<typeof statSync>
  try {
    info = statSync(path)
  } catch (error) {
    throw new Error(`读不了 ${path}：${errText(error)}`)
  }
  if (!info.isFile()) throw new Error(`${path} 不是普通文件：只能显示磁盘上的图片或视频文件。`)
  if (info.size === 0) throw new Error(`${path} 是空文件，没有可显示的内容。`)
  if (info.size > MAX_MEDIA_BYTES) {
    throw new Error(`${path} 有 ${formatBytes(info.size)}，超过单文件上限 ${formatBytes(MAX_MEDIA_BYTES)}。`)
  }
  let bytes: Buffer
  try {
    bytes = readFileSync(path)
  } catch (error) {
    throw new Error(`读不了 ${path}：${errText(error)}`)
  }
  const sniffed = sniffMedia(bytes.subarray(0, HEAD_BYTES))
  assertDisplayable(sniffed.kind, path)
  return saveAttachment(basename(path), bytes)
}

/** 下载一件远端文件：拿全字节 → 按魔数判类型 → 落仓库。 */
async function loadRemoteFile(source: string, index: number, ctx: ToolContext): Promise<AttachmentMeta> {
  const downloaded = await downloadSource(source, { signal: ctx.signal })
  const sniffed = sniffMedia(downloaded.bytes.subarray(0, HEAD_BYTES))
  assertDisplayable(sniffed.kind, source)
  const name = downloaded.name === '' ? fallbackRemoteName(index, sniffed.mime) : downloaded.name
  return saveAttachment(name, downloaded.bytes)
}

/** 建 `display_media` 工具。 */
export function createDisplayMediaTool(): ToolEntry {
  return {
    name: 'display_media',
    description: [
      '把本地文件或 http(s) 直链的图片 / 视频显示到会话区：用户能在会话里看见图、直接播放视频。',
      '模型自己看不到视频内容（画面只能靠文字描述得知），所以结果里会回报文件名、格式与大小。',
      '生成、下载、截图、录制得到的媒体，都用它展示给用户，而不是只回一句文件路径。',
      `支持 ${SUPPORTED_FORMATS}；单文件图片 20MiB、视频 200MiB；一次最多 ${String(MAX_SOURCES)} 个，同一批只能是图片或只能是视频（分两次显示）。`,
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        sources: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          maxItems: MAX_SOURCES,
          description: '本地路径（绝对或相对当前目录）或 http(s) 直链',
        },
      },
      required: ['sources'],
    },
    // 只读：读本机文件 / 下载公网直链，不写用户文件、不改配置。附件仓库的写入是实现细节，
    // 与 read_image 把图读进对话同属「读」这一档。
    risk: 'read',
    async run(args, ctx): Promise<ToolOutput> {
      const sources = readSources(args)
      const metas: AttachmentMeta[] = []
      for (const [index, source] of sources.entries()) {
        if (ctx.signal.aborted) throw new Error('已按你的停止取消显示媒体。')
        metas.push(isRemoteSource(source) ? await loadRemoteFile(source, index, ctx) : loadLocalFile(source, ctx))
      }
      // 混排只会得到一张「只能画一半」的卡：卡片按 kind 只有一个值，图片网格与播放器不能同卡。
      const kinds = metas.map((meta) => meta.kind)
      if (new Set(kinds).size > 1) throw new Error('同一批只显示一种：图片和视频分两次显示。')
      const firstKind = kinds[0]
      assertDisplayable(firstKind, '这批文件')
      const kind: MediaKind = firstKind
      const items = metas.map(itemOf)
      return { text: summarize(kind, items), presentation: cardOf(kind, items) }
    },
  }
}
