/**
 * 媒体显示（`@pneuma/media-view`，默认开）：两个工具，一个把已有图片 / 视频放进会话区
 * （`display_media`），一个让模型真的看见视频画面（`view_video`，ffmpeg 抽静帧）。
 *
 * ## 为什么默认开
 *
 * 它不连外部服务、不要密钥：`display_media` 只读本机文件或下载一条公网直链；`view_video`
 * 用本机 ffmpeg 抽帧，没装 ffmpeg 时只会在**真正调用时**给一句可操作的错。装上就该能用，
 * 所以 `cordis.patch.yml` 不写 `disabled: true`。反过来，关掉它之后模型只能回一句文件路径
 * 让用户自己找——「会话区能看媒体」这件事就不成立了。
 *
 * ## 为什么与 media-gen 分成两个包
 *
 * media-gen 是生成（需要用户自备 API key、有费用、默认关）；本包是显示 / 读画面（只依赖
 * 本机 ffmpeg，默认开）。一个默认开启、一个默认关闭，塞进同一个开关会让用户为了「看图」去开
 * 一个还要配密钥的包。两个包画的是同一种卡片（`card: 'media'`），数据契约见 `media.ts` 文件头。
 *
 * ## 为什么设置项在 plugins.json
 *
 * 三个抽帧配置（ffmpeg 路径 / 帧数 / 帧宽）由 `config.ts` 从 `~/.dsc/plugins.json` 现读，
 * 设置页保存后**下一次工具调用**立刻生效，不必重启（与 media-gen 同一条口径）。
 *
 * @module @pneuma/media-view
 */
import type { Plugin } from '@deepseek-ai/cordis'
import { resolvePluginConfig } from '@pneuma/runtime/core/plugin-registry.js'
import { CONFIG_KEY, readMediaViewConfig } from './config.js'
import { buildMediaViewSection } from './settings.js'
import { createDisplayMediaTool } from './tools.js'
import { createViewVideoTool } from './view-video.js'

export const mediaViewPlugin: Plugin.Object = {
  name: 'media-view',
  inject: ['tools', 'settings'],
  apply(ctx) {
    // 每次调用都现读磁盘：设置页保存后下一次工具调用立刻生效，不必重启宿主。
    const config = (): ReturnType<typeof readMediaViewConfig> => readMediaViewConfig(resolvePluginConfig(CONFIG_KEY))

    // 工具始终注册：没有配置、没装 ffmpeg，工具本身也不该「消失」——模型看不见的工具等于
    // 不存在，而「装了 ffmpeg 就能用」这件事得先让模型知道有这条路。
    const offDisplay = ctx.tools.register(createDisplayMediaTool())
    const offVideo = ctx.tools.register(createViewVideoTool({ config }))

    // 设置分区（进设置页左栏：ffmpeg 路径与抽帧参数属于日常操作，不该埋进插件中心）。
    const offSection = ctx.settings.registerSection(buildMediaViewSection({ config }), { inSettings: true })

    ctx.effect(() => offDisplay, 'media-view: tools.register(display_media)')
    ctx.effect(() => offVideo, 'media-view: tools.register(view_video)')
    ctx.effect(() => offSection, 'media-view: settings.registerSection')

    return () => {
      offSection()
      offVideo()
      offDisplay()
    }
  },
}
