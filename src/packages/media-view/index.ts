/**
 * 媒体显示（`@pneuma/media-view`，默认开）：一个 `display_media` 工具，把本地文件或
 * http(s) 直链里的图片 / 视频放进会话区的媒体卡。
 *
 * ## 为什么默认开
 *
 * 它不连外部服务、不要密钥、没有设置项：只读本机文件或下载一条公网直链，然后把字节交给
 * `core/attachments.ts` 那个所有附件都在用的仓库。装上就该能用，所以 `cordis.patch.yml`
 * 不写 `disabled: true`。反过来，关掉它之后模型只能回一句文件路径让用户自己找——
 * 「会话区能看媒体」这件事就不成立了。
 *
 * ## 为什么与 media-gen 分成两个包
 *
 * media-gen 是生成（需要用户自备 API key、有费用、默认关）；本包是显示（无外部依赖、默认开）。
 * 一个默认开启、一个默认关闭，塞进同一个开关会让用户为了「看图」去开一个还要配密钥的包。
 * 两个包画的是同一种卡片（`card: 'media'`），数据契约见 `media-model.ts` 文件头。
 *
 * @module @pneuma/media-view
 */
import type { Plugin } from '@deepseek-ai/cordis'
import { createDisplayMediaTool } from './tools.js'

export const mediaViewPlugin: Plugin.Object = {
  name: 'media-view',
  inject: ['tools'],
  apply(ctx) {
    // 工具始终注册：没有配置、没有服务，工具本身不该「消失」——模型看不见的工具等于不存在。
    const offTool = ctx.tools.register(createDisplayMediaTool())
    ctx.effect(() => offTool, 'media-view: tools.register(display_media)')

    return () => {
      offTool()
    }
  },
}
