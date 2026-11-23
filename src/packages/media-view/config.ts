/**
 * media-view 的配置：ffmpeg 路径、抽帧数量、帧宽。
 *
 * ## 为什么放 `plugins.json` 的 config 里
 *
 * 设置页保存走 {@link writeMediaViewConfig}，工具每次调用都调
 * {@link readMediaViewConfig} 现读磁盘（底层 `resolvePluginConfig` 现读 `~/.dsc/plugins.json`）。
 * 因此「改完设置保存 → 下一次 `view_video` 立刻按新值抽帧」，不需要重启宿主——与 media-gen
 * 的配置同一条口径。抽帧参数属于「日常跟着场景调」的旋钮（长视频多抽几帧、慢机器抽窄一点），
 * 重启一次宿主才能生效是不能接受的。
 *
 * 这里**没有密钥**：ffmpeg 是本机可执行文件，配置只是它的路径，写进普通配置不会被遮红，
 * 也不会进凭据库（与 media-gen 的 API key 处理方式相反，原因见那个包的 `settings.ts`）。
 *
 * @module @pneuma/media-view/config
 */
import { clampIntIn } from '@pneuma/runtime/core/clamp.js'
import { resolvePluginConfig, writePluginConfig } from '@pneuma/runtime/core/plugin-registry.js'

/** 配置键（`~/.dsc/plugins.json` 条目树里 `file` 等于这个名字那一项的 `config`）。 */
export const CONFIG_KEY = 'media-view'

/** 归一后的配置。 */
export interface MediaViewConfig {
  /** ffmpeg 可执行文件路径；空 = 自动找环境变量 `DSC_FFMPEG` 与 PATH 里的 `ffmpeg`。 */
  ffmpegPath: string
  /** 每次 `view_video` 默认抽几帧（1–12）。 */
  frameCount: number
  /** 抽出来的帧缩到多宽以内（320–1280 像素）。 */
  frameWidth: number
}

/** 控件区间（设置页、配置归一与抽帧实现共用一份，避免三处各写一套）。 */
export const MEDIA_VIEW_RANGES = {
  frameCount: { min: 1, max: 12 },
  frameWidth: { min: 320, max: 1280 },
} as const

/** 出厂配置：ffmpeg 自动找，6 帧、640 宽——1120 token 左右的图块够模型看清画面，又不至于太贵。 */
export function defaultMediaViewConfig(): MediaViewConfig {
  return {
    ffmpegPath: '',
    frameCount: 6,
    frameWidth: 640,
  }
}

/** 取一个字符串字段：不是字符串或只有空白时给空串。 */
function textOf(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/** 读配置：区间外的值夹回来，类型不对就用默认值。 */
export function readMediaViewConfig(passed?: unknown): MediaViewConfig {
  const raw = resolvePluginConfig(CONFIG_KEY, passed)
  const defaults = defaultMediaViewConfig()
  return {
    ffmpegPath: textOf(raw['ffmpegPath']),
    frameCount: clampIntIn(raw['frameCount'], MEDIA_VIEW_RANGES.frameCount, defaults.frameCount),
    frameWidth: clampIntIn(raw['frameWidth'], MEDIA_VIEW_RANGES.frameWidth, defaults.frameWidth),
  }
}

/** 非密钥配置的持久化出口（三个旋钮都走它）。 */
export function writeMediaViewConfig(patch: Record<string, unknown>): void {
  writePluginConfig(CONFIG_KEY, patch)
}
