/**
 * `view_video` 工具：用 ffmpeg 从视频里抽几张静帧，交给视觉模型**真的看画面**。
 *
 * ## 为什么需要它
 *
 * `display_media` 能让用户看见视频，但模型只拿到文件名与 sha——`src/packages/media-view/tools.ts`
 * 的描述里就写着「模型看不到视频内容」。浏览器端有一套 canvas 抽帧（`ui-composer` 的
 * `attachments.ts`），可那跑在界面里：宿主进程没有「反向问界面要一张图」的通道。宿主里唯一
 * 能走的路就是本机 ffmpeg 抽帧，把 jpg 塞进 `ToolOutput.images`。
 *
 * ## 能看什么、不能看什么（描述里也必须说清）
 *
 * 能看：若干个具体时刻的完整画面（构图、颜色、文字、物体）。
 * 不能看：帧与帧之间的运动过程——两帧之间发生了什么，模型只能从前后两张静帧推测。所以抽帧
 * 数量与时间点才要能调（`count` / `at`），让模型自己决定哪几秒值得看。
 *
 * ## 卡片与回执
 *
 * 帧同时做两件事：以 data URL 放进 `images` 给模型看；以附件落进仓库并拼成 `card: 'media'`
 * 的卡片（`kind: 'image'`）给用户看——用户因此能核对「模型到底看到了哪几帧」，而不是只看到
 * 一句「我看了 6 帧」。卡片只带 `sha` / `url` / 元数据，不带 base64（口径见 `media.ts`）。
 *
 * ## 失败一律抛错
 *
 * 找不到 ffmpeg、没有视频流、抽帧失败都直接 throw，错误文案面向用户且能照着修（装 ffmpeg、
 * 填设置、换一个文件）。没有「返回一张空卡」这条路：失败时没有可看的画面。
 *
 * @module @pneuma/media-view/view-video
 */
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, parse } from 'node:path'
import { MAX_MEDIA_BYTES, attachmentStore } from '@pneuma/runtime/core/attachments.js'
import { formatBytes } from '@pneuma/runtime/core/bytes.js'
import { clampInt } from '@pneuma/runtime/core/clamp.js'
import { errText } from '@pneuma/runtime/core/err-text.js'
import { readBlockReason } from '@pneuma/runtime/core/path-policy.js'
import type { ToolContext, ToolEntry, ToolOutput } from '@pneuma/runtime/core/tools.js'
import type { MediaViewConfig } from './config.js'
import { MEDIA_VIEW_RANGES } from './config.js'
import type { DownloadedFile, DownloadOptions, MediaItem } from './media.js'
import { cardOf, downloadToFile, isRemoteSource, itemOf, localPathOf } from './media.js'
import type { RunFfmpeg } from './video-frames.js'
import { extractFrames, findFfmpeg, frameTimestamps, probeVideoInfo } from './video-frames.js'

/** 工具的运行期依赖（测试可以塞假 `run` / 假下载器）。 */
export interface ViewVideoDeps {
  /** 现读配置：设置页保存后下一次调用立刻生效。 */
  config(): MediaViewConfig
  /** 假的外部命令执行器（单测用；不传就真跑 ffmpeg）。 */
  run?: RunFfmpeg
  /** 假的 fetch（远端直链的单测用；不传就用全局 fetch）。 */
  fetchImpl?: typeof fetch
  /**
   * 假的下载器（单测用）：不传就走 `media.ts` 的 `downloadToFile`。抽出这个口子是为了让
   * 远端用例能把「临时文件清理」断言在自己的临时目录上，不必和别的测试抢 `os.tmpdir()`
   * 里 `dsc-media-view-*` 那批目录。
   */
  download?: (source: string, options: DownloadOptions) => Promise<DownloadedFile>
}

/** 收口 `source` 参数：本地路径或 http(s) 直链。 */
function readSource(args: Record<string, unknown>): string {
  const raw = args['source']
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new Error('source 必须是本地视频路径或 http(s) 直链，例如 "clip.mp4" 或 "https://example.com/a.mp4"。')
  }
  return raw.trim()
}

/** `count` 参数：缺省取配置值，给了就夹进 1–12。 */
function countOf(args: Record<string, unknown>, config: MediaViewConfig): number {
  if (args['count'] === undefined || args['count'] === null) return config.frameCount
  return clampInt(args['count'], MEDIA_VIEW_RANGES.frameCount.min, MEDIA_VIEW_RANGES.frameCount.max, config.frameCount)
}

/** `at` 参数：不传返回 undefined；传了必须是数组（逐个值的合法性交给 `frameTimestamps`）。 */
function atOf(args: Record<string, unknown>): readonly unknown[] | undefined {
  const raw = args['at']
  if (raw === undefined || raw === null) return undefined
  if (!Array.isArray(raw)) throw new Error('at 必须是秒数数组，例如 [0.5, 2, 3.5]；不想指定就干脆不传 at。')
  return raw
}

/** 准备好 ffmpeg 要读的本地文件（本地源先过路径护栏，远端源先下载到临时文件）。 */
interface PreparedSource {
  /** ffmpeg 读的本地绝对路径。 */
  input: string
  /** 展示用文件名（回执与帧附件名都用它）。 */
  name: string
  /** 远端源下载出的临时文件；本地源没有。调用方负责删它所在的目录。 */
  downloaded?: DownloadedFile
}

/**
 * 本地源：路径护栏 → 普通文件 / 非空 / 不超上限。
 *
 * 与 `display_media` 同一份护栏与同一句文案口径（`readBlockReason` + `MAX_MEDIA_BYTES`）：
 * 同一类错误在同一个包里两种说法，用户会以为踩到了两个不同的坑。
 */
async function prepareLocalSource(source: string, ctx: ToolContext): Promise<PreparedSource> {
  const path = localPathOf(ctx.cwd, source)
  const blocked = readBlockReason(path)
  if (blocked !== null) throw new Error(blocked)
  let info: Awaited<ReturnType<typeof stat>>
  try {
    info = await stat(path)
  } catch (error) {
    throw new Error(`读不了 ${path}：${errText(error)}`)
  }
  if (!info.isFile()) throw new Error(`${path} 不是普通文件：请给一个视频文件。`)
  if (info.size === 0) throw new Error(`${path} 是空文件，里面没有画面可抽。`)
  if (info.size > MAX_MEDIA_BYTES) {
    throw new Error(`${path} 有 ${formatBytes(info.size)}，超过单文件上限 ${formatBytes(MAX_MEDIA_BYTES)}。`)
  }
  return { input: path, name: basename(path) }
}

/** 远端源：下载落临时文件（下载层自己保证超限 / 中断时清理）。 */
async function prepareRemoteSource(
  source: string,
  ctx: ToolContext,
  download: ViewVideoDeps['download'],
  fetchImpl: typeof fetch | undefined,
): Promise<PreparedSource> {
  const downloaded = await (download ?? downloadToFile)(source, { signal: ctx.signal, fetchImpl })
  // URL 里猜不出文件名时给一个兜底展示名；抽出来的帧名只取它的主干（见 `createViewVideoTool`）。
  return { input: downloaded.path, name: downloaded.name === '' ? '远端视频' : downloaded.name, downloaded }
}

/** 帧附件的名字：`<源文件名主干>-<序号>.jpg`，序号从 1 开始、与时间点顺序一致。 */
function frameNameOf(sourceName: string, index: number): string {
  const stem = parse(sourceName).name.trim()
  return `${stem === '' ? 'video' : stem}-${String(index + 1)}.jpg`
}

/**
 * 拼给模型看的那句话。
 *
 * 模型拿到帧图之后仍然需要文字锚点：「第几秒」「多长」「多大」是它回答用户时的坐标；
 * 最后一句「看不到帧之间的运动」是必须写明的边界——否则它会把两张静帧的差异说成
 * 「视频里发生了某个连续动作」。
 */
function summarizeFrames(
  sourceName: string,
  info: { durationSeconds: number; width: number; height: number },
  timestamps: readonly number[],
  config: MediaViewConfig,
): string {
  const seconds = timestamps.map((value) => `${value.toFixed(1)}s`).join(' / ')
  const size =
    info.width > 0 && info.height > 0
      ? `原画面 ${String(info.width)}×${String(info.height)}，帧缩到最宽 ${String(config.frameWidth)} 像素`
      : `帧缩到最宽 ${String(config.frameWidth)} 像素`
  return `从 ${sourceName}（${info.durationSeconds.toFixed(1)} 秒）里抽了 ${String(timestamps.length)} 帧给你看：${seconds}。${size}。你看不到帧与帧之间的运动，只能从这些静帧推断。`
}

/** 建 `view_video` 工具。 */
export function createViewVideoTool(deps: ViewVideoDeps): ToolEntry {
  return {
    name: 'view_video',
    description: [
      '用 ffmpeg 从视频里抽几张静帧，你真的能看到画面（帧以图片附在结果里），不是只拿到文件名。',
      '你看不到帧与帧之间的运动过程：两帧之间发生了什么只能靠前后画面推断，所以 count / at 要按需要选。',
      '想把视频显示给用户看（播放器），用 display_media；这个工具是给模型自己看画面的。',
      'source 支持本地路径（绝对或相对当前目录）与 http(s) 直链；count 1–12，默认取设置里的值；at 可以指定精确秒数（给了 at 就不用 count）。',
      '需要本机装 ffmpeg（PATH 里有就行；找不到时在设置 → 通用 → 媒体显示 里填完整路径）。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        source: {
          type: 'string',
          description: '本地视频路径（绝对或相对当前目录）或 http(s) 直链',
        },
        count: {
          type: 'number',
          minimum: MEDIA_VIEW_RANGES.frameCount.min,
          maximum: MEDIA_VIEW_RANGES.frameCount.max,
          description: '抽几帧，1–12；不传就用设置里的值',
        },
        at: {
          type: 'array',
          items: { type: 'number' },
          maxItems: MEDIA_VIEW_RANGES.frameCount.max,
          description: '精确的抽帧秒数（在视频时长内），给了它就不用 count',
        },
      },
      required: ['source'],
    },
    // 只读：读本地视频 / 下载直链、抽出的帧只是临时文件；写附件仓库是实现细节（与 read_image
    // 把图读进对话同属「读」这一档）。
    risk: 'read',
    async run(args, ctx): Promise<ToolOutput> {
      const config = deps.config()
      const source = readSource(args)
      const count = countOf(args, config)
      const at = atOf(args)
      // 先找 ffmpeg：没有它，后面无论下载还是抽帧都白做一次。
      const ffmpegPath = await findFfmpeg(config.ffmpegPath, { run: deps.run, signal: ctx.signal })
      let downloaded: DownloadedFile | undefined
      let frameDirectory: string | undefined
      try {
        const prepared = isRemoteSource(source)
          ? await prepareRemoteSource(source, ctx, deps.download, deps.fetchImpl)
          : await prepareLocalSource(source, ctx)
        downloaded = prepared.downloaded
        const info = await probeVideoInfo(ffmpegPath, prepared.input, { run: deps.run, signal: ctx.signal })
        const timestamps = frameTimestamps(info.durationSeconds, count, at)
        frameDirectory = await mkdtemp(join(tmpdir(), 'dsc-view-video-'))
        const frames = await extractFrames({
          ffmpegPath,
          input: prepared.input,
          timestamps,
          outputDir: frameDirectory,
          width: config.frameWidth,
          run: deps.run,
          signal: ctx.signal,
        })
        // 入库 + 读回字节：帧只有几十 KB，读回做 data URL 比让宿主再从仓库转一道更直接。
        const store = attachmentStore()
        const items: MediaItem[] = []
        const images: string[] = []
        for (const [index, framePath] of frames.entries()) {
          const meta = await store.saveFile(framePath, frameNameOf(prepared.name, index))
          // 帧只有几十 KB：直接读回做 data URL，不用再让宿主走一遍「附件 → 请求」的转换。
          images.push(`data:${meta.mime};base64,${store.read(meta.sha).toString('base64')}`)
          items.push(itemOf(meta))
        }
        return {
          text: summarizeFrames(prepared.name, info, timestamps, config),
          images,
          presentation: cardOf('image', items),
        }
      } finally {
        // 帧目录与远端临时文件都是这次调用的产物：成功、失败、用户按停止都要清掉。
        if (frameDirectory !== undefined) {
          await rm(frameDirectory, { recursive: true, force: true }).catch(() => undefined)
        }
        if (downloaded !== undefined) {
          await rm(dirname(downloaded.path), { recursive: true, force: true }).catch(() => undefined)
        }
      }
    },
  }
}
