/**
 * media-gen 插件（图像 / 视频生成，默认关）：配好 API 后模型能调 `generate_image` /
 * `generate_video`，结果以媒体卡出现在会话区。
 *
 * 这个文件只做装配，具体职责分在几个模块里：
 *
 * | 模块 | 职责 |
 * | --- | --- |
 * | `config.ts` | 服务表 / 默认服务 / 超时 / 上限 / 回喂开关的归一与持久化 |
 * | `credentials.ts` | 每个服务的密钥 ref 推导、读凭据库、写凭据库（只写不读） |
 * | `adapters.ts` | 协议接口 + 注册表 + 第三方 `provide('mediaGen')` |
 * | `adapters/*.ts` | 三个内置协议：openai-images / async-template / jimeng-seedance |
 * | `media.ts` | HTTP、下载、MIME 校验、落附件仓库、拼卡片数据 |
 * | `tools.ts` | `generate_image` / `generate_video` 的 schema 与 run |
 * | `settings.ts` | 设置分区 `media-gen`（order 12，进设置页） |
 *
 * 为什么默认关（`cordis.patch.yml` 的 `disabled: true`）：它要用户自备生成服务的 API key，
 * 装上不等于能干活；没配好时工具只回一句可执行指引，不会静默失败。
 *
 * 依赖边界：工具始终注册（没配服务时也不会「消失」），因为模型看不见的工具等于不存在；
 * 而适配器注册表是可选服务（`ctx.get('mediaGen')`），第三方插件读不到就当本包没开。
 *
 * @module dsc/plugins/media-gen
 */
import type { Plugin } from '@deepseek-ai/cordis'
import { resolvePluginConfig } from '@pneuma/runtime/core/plugin-registry.js'
import { AdapterRegistry, builtinAdapters } from './adapters.js'
import { CONFIG_KEY, readMediaGenConfig } from './config.js'
import { buildMediaGenSection } from './settings.js'
import { createImageTool, createVideoTool, type MediaToolDeps } from './tools.js'

export const mediaGenPlugin: Plugin.Object = {
  name: 'media-gen',
  inject: ['tools', 'settings'],
  apply(ctx) {
    const registry = new AdapterRegistry()
    for (const adapter of builtinAdapters()) registry.register(adapter)
    /** 插件卸载后别再往会话里发通知（后台任务不应该在卸载后还说话）。 */
    let disposed = false

    // 每次调用都现读磁盘：设置页保存后下一次工具调用立刻生效，不必重启宿主。
    const config = (): ReturnType<typeof readMediaGenConfig> => readMediaGenConfig(resolvePluginConfig(CONFIG_KEY))
    const deps: MediaToolDeps = {
      config,
      adapters: registry,
      notice: (sessionPath, text) => {
        if (!disposed) ctx.emit('dsc/notice', text, undefined, sessionPath)
      },
    }

    // ── 可选服务：第三方插件用它注册新协议（读不到 = 本包没开，不要写进 inject）──────
    const offService = ctx.provide('mediaGen', {
      registerAdapter: (adapter) => {
        registry.register(adapter)
        // 协议下拉是设置分区 fields() 现算的：抖一次让界面重新拉一遍声明。
        if (!disposed) ctx.emit('dsc/changed')
      },
      listAdapters: () => registry.list(),
    })

    // ── 两个工具（始终注册，没配服务时 run 回可执行指引）────────────────────────
    const offImage = ctx.tools.register(createImageTool(deps))
    const offVideo = ctx.tools.register(createVideoTool(deps))

    // ── 设置分区（进设置页左栏：API 配置属于日常操作，不该埋进插件中心）──────────
    const offSection = ctx.settings.registerSection(buildMediaGenSection({ config, adapters: registry }), {
      inSettings: true,
    })

    ctx.effect(() => offService, 'media-gen: provide')
    ctx.effect(() => offImage, 'media-gen: tools.register(generate_image)')
    ctx.effect(() => offVideo, 'media-gen: tools.register(generate_video)')
    ctx.effect(() => offSection, 'media-gen: settings.registerSection')

    return () => {
      disposed = true
      offSection()
      offImage()
      offVideo()
      offService()
    }
  },
}
