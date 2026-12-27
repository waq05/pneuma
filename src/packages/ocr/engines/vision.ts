/**
 * vision 引擎：把图交给当前模型（`ctx.llm`）读，提示词固定「只输出识别到的文字」。
 *
 * `available()` 先看 `ctx.llm.inputModalities` 有没有 `image`：没勾图片模态的模型发图会被
 * 网关拒（或图被内核在请求前换成一句说明），提前判出来给一句能照做的指引，好过发出去再 400。
 *
 * 请求走 `ctx.llm.stream(route.api, …)`，与正常对话同一个协议适配器、同一份端点配置，
 * 所以端点要的归因头、思考开关这些都由路由层决定，这里只组装 messages。
 *
 * @module @pneuma/ocr/engines/vision
 */
import type { LlmRoute, StreamHandlers, StreamRequest, StreamResult } from '@pneuma/runtime/core/llm.js'
import type { OcrEngine, OcrInput, OcrResult } from '../engines.js'
import { dataUrlOf, loadImageForOcr, type LoadedImage } from '../engines.js'
import { appendUsageRecord } from '@pneuma/runtime/core/usage-log.js'

/** vision 引擎需要的 llm 能力（结构上就是宿主 `ctx.llm` 的这几项）。 */
export interface VisionLlm {
  readonly inputModalities: readonly string[]
  /** 端点名（仅用于用量记账；老调用点/测试桩可以不给）。 */
  readonly provider?: string
  route(): LlmRoute
  stream(api: string, request: StreamRequest, handlers: StreamHandlers): Promise<StreamResult>
}

/** 造 vision 引擎的依赖。 */
export interface VisionEngineOptions {
  llm: VisionLlm
  /** 设置页与通知里显示的名字（index.ts 用 t('engine.vision.label') 传进来）。 */
  label: string
  /** 注入时钟（测试用）；缺省 `Date.now`。 */
  now?: () => number
  /** 注入读图（测试用）；缺省 {@link loadImageForOcr}。 */
  load?: (imagePath: string) => Promise<LoadedImage>
}

/** 固定提示词：不解释、不总结，只把字抄出来，换行照原样保留。 */
export const VISION_PROMPT = '只输出识别到的文字，保留原始换行，不要解释。'

/** 按语言追加一句（不改上面那句的语义，只给模型一个倾向）。 */
function promptOf(lang?: string): string {
  if (lang === 'chi_sim') return `${VISION_PROMPT}优先按简体中文识别。`
  if (lang === 'eng') return `${VISION_PROMPT}优先按英文识别。`
  return VISION_PROMPT
}

/** 识别结果达到输出上限时补的一句：模型没抄完，别让调用方以为图里就这些字。 */
const TRUNCATED_NOTE = '\n（识别结果达到模型输出上限，后面的字可能没抄完；可把图切小再识别）'

/** 建 vision 引擎。模型不收图时 `available()` 为假，回落链会落到下一个引擎。 */
export function createVisionEngine(options: VisionEngineOptions): OcrEngine {
  const now = options.now ?? Date.now
  const load = options.load ?? loadImageForOcr
  return {
    id: 'vision',
    label: options.label,
    async available() {
      return options.llm.inputModalities.includes('image')
    },
    async unavailableReason() {
      const modalities = options.llm.inputModalities.join('、')
      return (
        `当前模型不带图片输入（声明的模态：${modalities === '' ? '无' : modalities}）。` +
        '到「设置 → 模型」给这个模型勾上图片，或把默认引擎换成 windows / cloud'
      )
    },
    async recognize(input: OcrInput, ctx): Promise<OcrResult> {
      const started = now()
      const image = await load(input.imagePath)
      const route = options.llm.route()
      const result = await options.llm.stream(
        route.api,
        {
          baseUrl: route.baseUrl,
          apiKey: route.apiKey,
          model: route.model,
          maxTokens: 4096,
          // 识别是抄写任务：不要随机性，也不要思考过程（思考内容不算正文，白花 token）。
          temperature: 0,
          signal: ctx.signal,
          messages: [
            { role: 'system', content: promptOf(input.lang) },
            {
              role: 'user',
              content: [
                { type: 'text', text: '请识别这张图片里的文字。' },
                { type: 'image_url', image_url: { url: dataUrlOf(image.mime, image.bytes) } },
              ],
            },
          ],
        },
        { onDelta() {} },
      )
      const text = result.text.trim()
      // OCR 也是真实模型调用：记一条辅助用量（k: 'ocr'），设置页总账能看到。
      try {
        if (result.usage !== null) {
          appendUsageRecord({
            k: 'ocr',
            provider: options.llm.provider ?? '',
            model: route.model,
            i: result.usage.inputTokens,
            o: result.usage.outputTokens,
            ...(result.usage.cacheHitTokens === undefined ? {} : { ch: result.usage.cacheHitTokens }),
            ...(result.usage.cacheMissTokens === undefined ? {} : { cm: result.usage.cacheMissTokens }),
            sid: '',
            lm: now() - started,
          })
        }
      } catch {
        // 记账失败不影响识别结果
      }
      if (text === '') {
        throw new Error('模型没有返回任何文字（可能这张图里没有字，或这个端点其实不支持视觉）')
      }
      return {
        text: result.finishReason === 'length' ? `${text}${TRUNCATED_NOTE}` : text,
        engine: 'vision',
        ms: now() - started,
      }
    },
  }
}
