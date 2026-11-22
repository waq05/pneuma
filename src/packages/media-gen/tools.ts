/**
 * media-gen 的两个工具：`generate_image` / `generate_video`。
 *
 * ## 形状
 *
 * 工具**始终注册**（不因没配服务而消失）：模型看不见的工具等于不存在，用户配好服务后模型
 * 也不会知道有这个能力。没配好时 `run` 返回一句可执行指引（「设置 → 图像 / 视频生成」），
 * 不联网、不抛崩，模型能原样转述给用户。
 *
 * `risk: 'write'`：真实写盘（附件仓库）并连外部服务（可能产生费用），按设计文档 §3.3 标 write。
 *
 * ## 成功返回
 *
 * ```
 * { text: '给模型看的一句结论',
 *   presentation: { call: {card:'media', kind, prompt, model, provider},
 *                   result: {card:'media', kind, items:[{sha,url,mime,bytes,name}]} },
 *   images?: data URL[] }   // 只有 feedBackToModel 打开且是图片时才有
 * ```
 *
 * 失败一律 `throw`（错误文案直接面向用户，不给堆栈）。另一条「返回 `state: 'failed'` 的卡片」
 * 的路没有走：失败时没有生成物，画一张空卡片对用户没有信息量，工具卡的失败态已经能说明原因。
 *
 * ## 视频为什么在 `run` 里阻塞
 *
 * 宿主工具没有进度通道（`tool/result` 只在结束时发一次），所以提交 → 轮询 → 下载 → 落盘
 * 全在一次 `run` 里做完；状态变化用 `dsc/notice` 发到发起会话（`ToolContext.sessionPath`），
 * 这是这一版唯一的进度可见性（设计文档 §3.4）。用户按停止 → `ctx.signal` 触发 → 适配器
 * 尽力取消远端任务 → 抛「已按你的停止取消」。
 *
 * @module dsc/plugins/media-gen/tools
 */
import { clampInt } from '@pneuma/runtime/core/clamp.js'
import { errText } from '@pneuma/runtime/core/err-text.js'
import type { ToolContext, ToolEntry, ToolOutput } from '@pneuma/runtime/core/tools.js'
import type { AdapterRegistry, MediaGenAdapter } from './adapters.js'
import { adapterContextOf } from './adapters.js'
import type { MediaGenConfig, MediaGenServiceConfig, MediaKind } from './config.js'
import { MEDIA_GEN_RANGES, findService } from './config.js'
import { readCredential } from './credentials.js'
import type { MediaAttachmentRef } from './media.js'
import {
  attachmentDataUrl,
  buildMediaCard,
  loadReferenceImage,
  saveGeneratedItems,
  summarizeItems,
} from './media.js'

/** 工具的运行期依赖（插件在 `apply` 里装配）。 */
export interface MediaToolDeps {
  /** 现读配置：保存完设置立刻生效，不用重启宿主。 */
  config(): MediaGenConfig
  /** 协议注册表（内置 + 第三方）。 */
  adapters: AdapterRegistry
  /** 往发起调用的会话发一条里程碑通知（视频异步任务用；插件卸载后是 no-op）。 */
  notice(sessionPath: string, text: string): void
}

/** 总开关关着时返回的指引：一句话说清「去哪打开」。 */
const GUIDE_SWITCH = '图像 / 视频生成现在是关的：设置 → 图像 / 视频生成 → 打开最上面的开关，再配好一个生成服务。'

/** 一个服务都没有时的指引。 */
const GUIDE_NO_SERVICE =
  '还没配置生成服务：设置 → 图像 / 视频生成 → 在服务表里加一行（名称 / 协议 / BaseURL / 模型），并在下面填好这个服务的密钥。'

/** 没有该类别服务时的指引。 */
function guideNoKind(kind: MediaKind): string {
  return kind === 'image'
    ? '还没有可用的图片生成服务：设置 → 图像 / 视频生成 → 服务表里加一个图片协议（openai-images）的服务，或把默认图片服务选上。'
    : '还没有可用的视频生成服务：设置 → 图像 / 视频生成 → 服务表里加一个视频协议（async-template / jimeng-seedance）的服务，或把默认视频服务选上。'
}

/** 密钥没配时的指引。 */
function guideKeyMissing(service: MediaGenServiceConfig): string {
  return `服务「${service.name}」还没配 API key：设置 → 图像 / 视频生成 → 在「${service.name}」的密钥框里填上并保存（只写不读，不会显示原文）。`
}

/** 一次选服务的结果：成功给 service + adapter，失败给一句可执行指引。 */
interface PickedService {
  service?: MediaGenServiceConfig
  adapter?: MediaGenAdapter
  guidance?: string
}

/**
 * 选服务：显式 `service` 优先，其次配置里的默认服务，最后退到该类别第一个可用的服务。
 *
 * 退到「第一个」是为了让只配了一个服务的用户不必再选一次默认值——设置页里默认服务留空
 * 就是「用第一个」的意思（`config.ts` 的注释也这么写）。
 */
function pickService(deps: MediaToolDeps, config: MediaGenConfig, kind: MediaKind, requested: string): PickedService {
  const wanted = requested.trim()
  if (wanted !== '') {
    const service = findService(config.services, wanted)
    if (service === undefined) {
      return { guidance: `服务表里没有「${wanted}」这个服务：设置 → 图像 / 视频生成 → 检查服务名，或改用它已有的服务。` }
    }
    const adapter = deps.adapters.get(service.protocol)
    if (adapter === undefined) {
      return {
        guidance: `服务「${wanted}」的协议「${service.protocol}」没有注册：换一个内置协议，或让提供它的插件先打开。`,
      }
    }
    if (adapter.kind !== kind) {
      return {
        guidance: `服务「${wanted}」是${adapter.kind === 'image' ? '图片' : '视频'}服务，不能用来生成${kind === 'image' ? '图片' : '视频'}。`,
      }
    }
    return { service, adapter }
  }
  const preferred = kind === 'image' ? config.defaultImage : config.defaultVideo
  if (preferred !== '') {
    const service = findService(config.services, preferred)
    const adapter = service === undefined ? undefined : deps.adapters.get(service.protocol)
    if (service !== undefined && adapter !== undefined && adapter.kind === kind) return { service, adapter }
  }
  for (const service of config.services) {
    const adapter = deps.adapters.get(service.protocol)
    if (adapter !== undefined && adapter.kind === kind) return { service, adapter }
  }
  return { guidance: config.services.length === 0 ? GUIDE_NO_SERVICE : guideNoKind(kind) }
}

/** 视频超时的组合信号：用户停止与超时两路，谁先到算谁。 */
interface CombinedSignal {
  signal: AbortSignal
  /** 超时定时器是否已经触发（抛错时据此区分「用户停的」与「等太久了」）。 */
  timedOut(): boolean
  dispose(): void
}

/** 拼一个「用户中断 ∪ 超时」的信号；图片不设超时（同步接口，用户随时能停）。 */
function combinedSignal(userSignal: AbortSignal, timeoutSeconds: number | null): CombinedSignal {
  if (timeoutSeconds === null) {
    return { signal: userSignal, timedOut: () => false, dispose: () => undefined }
  }
  const timeoutController = new AbortController()
  const timer = setTimeout(() => {
    timeoutController.abort(new Error(`超过 ${String(timeoutSeconds)} 秒仍未完成`))
  }, timeoutSeconds * 1000)
  return {
    signal: AbortSignal.any([userSignal, timeoutController.signal]),
    timedOut: () => timeoutController.signal.aborted,
    dispose: () => clearTimeout(timer),
  }
}

/** 失败文案：中断、超时、其它失败各给一句用户能照着做的话。 */
function failureOf(
  error: unknown,
  args: { kind: MediaKind; service: MediaGenServiceConfig; userAborted: boolean; timedOut: boolean; timeoutSeconds: number | null },
): Error {
  if (args.userAborted) return new Error('已按你的停止取消这次生成。')
  if (args.timedOut && args.timeoutSeconds !== null) {
    return new Error(
      `${args.kind === 'image' ? '图片' : '视频'}生成超过 ${String(args.timeoutSeconds)} 秒还没完成，已放弃等待：` +
        '可以在设置 → 图像 / 视频生成 里把「视频超时」调大，或稍后再试。',
    )
  }
  if (error instanceof Error && error.name === 'AbortError') return new Error('生成已中断。')
  return new Error(`生成失败（服务「${args.service.name}」）：${errText(error)}`)
}

/** 组装成功输出：卡片 + 给模型的结论（+ 可选回喂图片）。 */
function successOutput(args: {
  kind: MediaKind
  prompt: string
  service: MediaGenServiceConfig
  items: MediaAttachmentRef[]
  adapterText: string
  feedBackToModel: boolean
}): ToolOutput {
  const summary = summarizeItems(args.kind, args.items)
  const head =
    args.adapterText.trim() === '' ? (args.kind === 'image' ? '图片生成好了' : '视频生成好了') : args.adapterText.trim()
  const model = args.service.model.trim() === '' ? '' : `，模型 ${args.service.model}`
  const text = `${head}：${summary}（服务 ${args.service.name}${model}）。卡片已出现在会话里。`
  const output: ToolOutput = {
    text,
    presentation: buildMediaCard({
      kind: args.kind,
      prompt: args.prompt,
      model: args.service.model,
      provider: args.service.name,
      items: args.items,
    }),
  }
  if (args.feedBackToModel && args.kind === 'image') {
    // 只有用户明确打开「生成结果交给模型看」才回喂：base64 进请求很贵，
    // 而且默认应该是「用户看图」，不是「模型再描述一遍图」。
    output.images = args.items.map((item) => attachmentDataUrl(item))
  }
  return output
}

/** `count` 参数：缺省 1，夹进 1–4。 */
function countOf(args: Record<string, unknown>): number {
  return clampInt(args['count'], MEDIA_GEN_RANGES.count.min, MEDIA_GEN_RANGES.count.max, 1)
}

/** `seconds` 参数：不传就交给适配器的默认值，传了就夹进 1–30。 */
function secondsOf(args: Record<string, unknown>): number | undefined {
  if (args['seconds'] === undefined) return undefined
  return clampInt(args['seconds'], MEDIA_GEN_RANGES.seconds.min, MEDIA_GEN_RANGES.seconds.max, 5)
}

/** 取一个可选字符串参数（trim 后为空当没传）。 */
function optionalText(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key]
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

/** 图片工具：同步协议，一次拿回全部字节。 */
export function createImageTool(deps: MediaToolDeps): ToolEntry {
  return {
    name: 'generate_image',
    description: [
      '用配置好的生图服务画图，结果以图片卡片直接出现在会话里（不是把图交给模型看）。',
      'prompt 写清主体、风格、构图；size 如 1024x1024 / 1536x1024，不填用服务默认；count 1–4 张。',
      '没配服务时这个工具会返回一句「去哪里配」的说明，把这句话转告用户即可。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: '画面描述，写清主体、风格、构图' },
        size: { type: 'string', description: '如 1024x1024 / 1536x1024；不填用服务默认' },
        count: { type: 'integer', minimum: 1, maximum: 4, description: '生成几张，默认 1' },
        negative_prompt: { type: 'string', description: '不要出现的内容（部分服务支持）' },
        service: { type: 'string', description: '服务名；不填用默认图片服务' },
      },
      required: ['prompt'],
    },
    risk: 'write',
    async run(args, ctx: ToolContext): Promise<ToolOutput> {
      const config = deps.config()
      if (!config.enabled) return { text: GUIDE_SWITCH }
      const prompt = String(args['prompt'] ?? '').trim()
      if (prompt === '') throw new Error('prompt 不能为空')
      const picked = pickService(deps, config, 'image', String(args['service'] ?? ''))
      if (picked.guidance !== undefined) return { text: picked.guidance }
      const service = picked.service as MediaGenServiceConfig
      const adapter = picked.adapter as MediaGenAdapter
      const apiKey = readCredential(service.name)
      if (apiKey === '' && service.options['allowEmptyApiKey'] !== true) return { text: guideKeyMissing(service) }
      const combined = combinedSignal(ctx.signal, null)
      try {
        const result = await adapter.generate(
          {
            prompt,
            size: optionalText(args, 'size'),
            count: countOf(args),
            negativePrompt: optionalText(args, 'negative_prompt'),
          },
          adapterContextOf(service, config, apiKey, combined.signal),
        )
        const items = saveGeneratedItems(result.items, 'image', config.maxFileMb)
        return successOutput({
          kind: 'image',
          prompt,
          service,
          items,
          adapterText: result.text,
          feedBackToModel: config.feedBackToModel,
        })
      } catch (error) {
        throw failureOf(error, {
          kind: 'image',
          service,
          userAborted: ctx.signal.aborted,
          timedOut: combined.timedOut(),
          timeoutSeconds: null,
        })
      } finally {
        combined.dispose()
      }
    },
  }
}

/** 视频工具：异步协议，提交 → 轮询 → 下载；状态变化发通知。 */
export function createVideoTool(deps: MediaToolDeps): ToolEntry {
  return {
    name: 'generate_video',
    description: [
      '用配置好的视频服务生成一段视频，结果以视频卡片直接出现在会话里（可播放 / 可下载）。',
      '这一步通常要等几分钟：工具会阻塞到生成完成，中途会在会话里发「任务已提交 / 生成中 / 下载中」的提示。',
      'prompt 描述画面与镜头运动；seconds 1–30 秒；size 如 16:9 / 9:16 / 1:1；reference_image 可给本地图片路径当首帧（部分服务支持）。',
      '没配服务时这个工具会返回一句「去哪里配」的说明，把这句话转告用户即可。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: '画面描述，写清主体、风格、镜头运动' },
        seconds: { type: 'integer', minimum: 1, maximum: 30, description: '视频时长（秒），不填用服务默认' },
        size: { type: 'string', description: '如 16:9 / 9:16 / 1:1 / 720p；不填用服务默认' },
        reference_image: { type: 'string', description: '本地图片路径或 URL（部分服务支持首帧）' },
        service: { type: 'string', description: '服务名；不填用默认视频服务' },
      },
      required: ['prompt'],
    },
    risk: 'write',
    async run(args, ctx: ToolContext): Promise<ToolOutput> {
      const config = deps.config()
      if (!config.enabled) return { text: GUIDE_SWITCH }
      const prompt = String(args['prompt'] ?? '').trim()
      if (prompt === '') throw new Error('prompt 不能为空')
      const picked = pickService(deps, config, 'video', String(args['service'] ?? ''))
      if (picked.guidance !== undefined) return { text: picked.guidance }
      const service = picked.service as MediaGenServiceConfig
      const adapter = picked.adapter as MediaGenAdapter
      const apiKey = readCredential(service.name)
      if (apiKey === '' && service.options['allowEmptyApiKey'] !== true) return { text: guideKeyMissing(service) }
      const reference = optionalText(args, 'reference_image')
      const referenceImage = reference === undefined ? undefined : loadReferenceImage(reference, ctx.cwd)
      const timeoutSeconds = config.videoTimeoutSeconds
      const combined = combinedSignal(ctx.signal, timeoutSeconds)
      const progress = (note: string): void => {
        deps.notice(ctx.sessionPath, note)
      }
      try {
        const result = await adapter.generate(
          {
            prompt,
            durationSeconds: secondsOf(args),
            size: optionalText(args, 'size'),
            referenceImage,
          },
          adapterContextOf(service, config, apiKey, combined.signal, { onProgress: progress }),
        )
        const items = saveGeneratedItems(result.items, 'video', config.maxFileMb)
        return successOutput({
          kind: 'video',
          prompt,
          service,
          items,
          adapterText: result.text,
          feedBackToModel: config.feedBackToModel,
        })
      } catch (error) {
        throw failureOf(error, {
          kind: 'video',
          service,
          userAborted: ctx.signal.aborted,
          timedOut: combined.timedOut(),
          timeoutSeconds,
        })
      } finally {
        combined.dispose()
      }
    },
  }
}
