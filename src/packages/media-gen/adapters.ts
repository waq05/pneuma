/**
 * 生成协议的适配层：接口、注册表、内置适配器装配，以及「服务行 + 配置 → 运行期上下文」。
 *
 * ## 为什么要有适配层
 *
 * 文生图 / 文生视频没有统一协议：OpenAI 兼容网关是同步 JSON，多数国产视频服务是
 * 「提交任务 → 轮询 → 下载」的异步三段式，同一家厂商的字段还各写各的。设计文档 §3.2
 * 把差异收进一个很窄的接口：**输入只有提示词与几个可选参数，输出只有字节、MIME、名字与
 * 一句结论**。落盘、卡片、超时、中断都在上层（`tools.ts` / `media.ts`），适配器不管，
 * 所以换一家厂商只是多一个文件，不影响工具与界面。
 *
 * ## 第三方怎么接
 *
 * 插件 `provide('mediaGen', { registerAdapter, listAdapters })`（可选服务）。第三方插件
 * 用 `ctx.get('mediaGen')` 读它；读不到 = 本包没开，不要写进 `inject`（写进去会让第三方
 * 插件依赖一个默认关着的包）。注册后设置页协议下拉会多出这一项，主包卸载时服务消失、
 * 第三方适配器随之不可用——所有权归主包，这是有意的。
 *
 * ## 依赖方向（别改反）
 *
 * 这个文件 import 三个内置适配器；适配器文件只 import **类型** `import type`，运行期
 * 公共件（HTTP、sleep、URL 拼接）在 `media.ts`。反过来若让 `media.ts` 运行期 import 本文件，
 * 就形成 ESM 环，初始化的先后顺序会变得不可预测，所以这里的分界是刻意的。
 *
 * @module dsc/plugins/media-gen/adapters
 */
import type { MediaGenConfig, MediaGenServiceConfig, MediaKind } from './config.js'
import { asyncTemplateAdapter } from './adapters/async-template.js'
import { jimengSeedanceAdapter } from './adapters/jimeng-seedance.js'
import { openaiImagesAdapter } from './adapters/openai-images.js'

/** 一次生成请求（适配器的输入）。 */
export interface MediaGenInput {
  prompt: string
  /** `1024x1024` / `16:9` / `720p` 这类尺寸，由适配器解释。 */
  size?: string
  /** 生成几张（只对图片有意义，上层已夹到 1–4）。 */
  count?: number
  /** 视频秒数（上层已夹到 1–30）。 */
  durationSeconds?: number
  /** 不要出现的内容（只有部分协议支持；不支持时适配器忽略）。 */
  negativePrompt?: string
  /** 参考图：http(s) URL 或 data URL（上层已把本地路径读成 data URL）。 */
  referenceImage?: string
}

/** 适配器产出的一条媒体（还没落盘）。 */
export interface MediaGenItem {
  bytes: Buffer
  /** 由适配器判定；上层会再按魔数核一次，核不出才信它。 */
  mime: string
  /** 展示用文件名（不含路径）。 */
  name: string
}

/** 适配器的产出。 */
export interface MediaGenResult {
  items: MediaGenItem[]
  /** 给模型看的一句结论（例如「已生成 2 张 1024×1024 的图」）。 */
  text: string
}

/** 适配器运行期拿到的上下文。 */
export interface MediaAdapterContext {
  /** 接口根地址（服务行里的 BaseURL，已 trim；可能为空，由适配器决定默认值）。 */
  baseUrl: string
  /** 模型名（服务行里的模型列，原样）。 */
  model: string
  /** 服务的 API key 明文；适配器只许放进请求头，不许写进错误文案。 */
  apiKey: string
  /** 协议私有配置（服务行里除四列以外的键；见 config.ts 文件头）。 */
  options: Record<string, unknown>
  /** 中断信号：用户按停止或上层超时都会让它触发。 */
  signal: AbortSignal
  /** 注入 fetch（单测用）；缺省用全局 fetch。 */
  fetchImpl?: typeof fetch
  /** 进度里程碑：适配器在关键节点调它，上层转成会话里的通知。 */
  onProgress?: (note: string) => void
  /** 上层给的视频总超时秒数（异步适配器自己也要盯着，别超出预算）。 */
  timeoutSeconds: number
}

/** 一个生成协议。 */
export interface MediaGenAdapter {
  /** 协议 id：设置页下拉的取值，也是服务行 `protocol` 列的值。 */
  id: string
  /** 下拉里显示的名字。 */
  label: string
  kind: MediaKind
  generate(input: MediaGenInput, ctx: MediaAdapterContext): Promise<MediaGenResult>
  /**
   * 「测试连接」：不发真正的生成请求（那要花钱），只验端点与鉴权。
   * 返回一句可直接展示的结论；失败抛错（错误文案可直接给用户看）。
   */
  test?(ctx: MediaAdapterContext): Promise<string>
}

/** 对外服务：第三方插件注册 / 查协议。 */
export interface MediaGenService {
  /** 注册一个协议；id 重复时抛错（不静默覆盖内置协议）。 */
  registerAdapter(adapter: MediaGenAdapter): void
  /** 已注册的协议（按注册顺序）。 */
  listAdapters(): readonly MediaGenAdapter[]
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** 生成协议注册表（media-gen 插件提供；插件关着时不存在，读它要用 `ctx.get`）。 */
    mediaGen?: MediaGenService
  }
}

/** 协议注册表：插入顺序即设置页下拉顺序（内置三个在前，第三方在后）。 */
export class AdapterRegistry {
  private readonly adapters = new Map<string, MediaGenAdapter>()

  /** 注册一个协议；id 为空或重复都抛错——重复注册通常是两个插件抢同一个名字。 */
  register(adapter: MediaGenAdapter): void {
    if (typeof adapter.id !== 'string' || adapter.id.trim() === '') {
      throw new Error('生成协议缺少 id')
    }
    if (this.adapters.has(adapter.id)) {
      throw new Error(`生成协议 ${adapter.id} 已经注册过了`)
    }
    this.adapters.set(adapter.id, adapter)
  }

  /** 按 id 找协议；找不到给 undefined（上层翻成可执行指引）。 */
  get(id: string): MediaGenAdapter | undefined {
    return this.adapters.get(id)
  }

  /** 全部协议（插值顺序稳定；返回副本，调用方改不动注册表）。 */
  list(): MediaGenAdapter[] {
    return [...this.adapters.values()]
  }
}

/** 内置适配器：顺序就是设置页下拉的顺序。 */
export function builtinAdapters(): MediaGenAdapter[] {
  return [openaiImagesAdapter, asyncTemplateAdapter, jimengSeedanceAdapter]
}

/**
 * 由服务行 + 配置拼出适配器上下文。
 *
 * 抽在这里是因为工具（`tools.ts`）与设置页「测试连接」（`settings.ts`）都要拼，两处各写
 * 一份迟早会出现「测试能通、生成不通」这种最难查的偏差。
 */
export function adapterContextOf(
  service: MediaGenServiceConfig,
  config: MediaGenConfig,
  apiKey: string,
  signal: AbortSignal,
  extra: { onProgress?: (note: string) => void; fetchImpl?: typeof fetch } = {},
): MediaAdapterContext {
  return {
    baseUrl: service.baseUrl,
    model: service.model,
    apiKey,
    options: service.options,
    signal,
    onProgress: extra.onProgress,
    fetchImpl: extra.fetchImpl,
    timeoutSeconds: config.videoTimeoutSeconds,
  }
}
