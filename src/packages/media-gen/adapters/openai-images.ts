/**
 * `openai-images` 协议：OpenAI 兼容的同步图片接口。
 *
 * 请求形状照设计文档 §6.1：
 *
 * ```
 * POST {baseUrl}/images/generations
 * { model, prompt, size?, n, response_format: 'b64_json' }
 * ```
 *
 * 覆盖面最广：gpt-image-1、DALL·E 3 与大量「OpenAI 兼容」中转网关都是这个形状。响应认
 * `data[].b64_json`（首选）与 `data[].url`（网关不认 `response_format` 时退回，拿到了就
 * 立刻下载——中转的临时地址随时会过期）。
 *
 * 失败口径：HTTP 非 2xx 把 body 前 500 字放进错误（不给用户看一整页 HTML）；429 / 5xx
 * 退避后重试一次（网关限流是常态，不重试会让模型转述一个本来能成功的失败）。
 *
 * 没做图生图 / 局部重绘：设计文档 §1 明确列为非目标。
 *
 * @module dsc/plugins/media-gen/adapters/openai-images
 */
import type { MediaAdapterContext, MediaGenAdapter, MediaGenItem, MediaGenResult } from '../adapters.js'
import {
  abortError,
  bearerHeaders,
  bodySnippet,
  downloadMedia,
  fetchOf,
  httpErrorOf,
  joinUrl,
  jsonObjectOf,
  readBodyText,
  sleep,
} from '../media.js'

/** 429 / 5xx 后的退避时长（毫秒）：一次就够，不做指数退避。 */
const RETRY_DELAY_MS = 700

/** 429 / 5xx 值得重试；别的 4xx 是参数问题，重试只会把同一个错误再犯一遍。 */
function retryable(status: number): boolean {
  return status === 429 || status >= 500
}

/** `data[].b64_json` → 字节；解不出来就报一句能看懂的错。 */
function bufferFromBase64(raw: string): Buffer {
  const bytes = Buffer.from(raw, 'base64')
  if (bytes.length === 0) throw new Error('图片生成接口返回的 b64_json 解不出字节')
  return bytes
}

/** 发一次 POST；连不上 / 被中断分别给一句能看的错。 */
async function postOnce(url: string, body: Record<string, unknown>, ctx: MediaAdapterContext): Promise<Response> {
  try {
    return await fetchOf(ctx.fetchImpl)(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...bearerHeaders(ctx.apiKey) },
      body: JSON.stringify(body),
      signal: ctx.signal,
    })
  } catch (error) {
    if (ctx.signal.aborted) throw abortError(ctx.signal)
    throw new Error(`连不上图片生成接口 ${url}：${error instanceof Error ? error.message : String(error)}`)
  }
}

/** POST 并处理 429 / 5xx 重试；返回的响应可能是失败态（由调用方报错）。 */
async function postWithRetry(url: string, body: Record<string, unknown>, ctx: MediaAdapterContext): Promise<Response> {
  const first = await postOnce(url, body, ctx)
  if (!retryable(first.status)) return first
  const firstText = bodySnippet(await readBodyText(first))
  await sleep(RETRY_DELAY_MS, ctx.signal)
  const second = await postOnce(url, body, ctx)
  if (!retryable(second.status)) return second
  const secondText = bodySnippet(await readBodyText(second))
  throw new Error(
    `图片生成接口连续两次失败：HTTP ${String(second.status)} ` +
      `${secondText === '' ? firstText : secondText}`,
  )
}

/** 从响应里收一条产出：b64_json 直接用，url 立刻下载，别的形状跳过。 */
async function itemOf(entry: Record<string, unknown>, ctx: MediaAdapterContext): Promise<MediaGenItem | null> {
  const b64 = entry['b64_json']
  if (typeof b64 === 'string' && b64.trim() !== '') {
    return { bytes: bufferFromBase64(b64), mime: '', name: '' }
  }
  const url = entry['url']
  if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
    const downloaded = await downloadMedia(url, { signal: ctx.signal, fetchImpl: ctx.fetchImpl, what: '下载生成的图片' })
    return { bytes: downloaded.bytes, mime: downloaded.mime, name: downloaded.name }
  }
  return null
}

export const openaiImagesAdapter: MediaGenAdapter = {
  id: 'openai-images',
  label: 'OpenAI Images（同步 /images/generations）',
  kind: 'image',

  async generate(input, ctx): Promise<MediaGenResult> {
    if (ctx.baseUrl.trim() === '') {
      throw new Error('openai-images 协议要填 BaseURL（例如 https://api.openai.com/v1）')
    }
    if (ctx.model.trim() === '') throw new Error('openai-images 协议要填模型名（例如 gpt-image-1）')
    if (input.prompt.trim() === '') throw new Error('prompt 不能为空')
    const count = Math.min(Math.max(Math.round(input.count ?? 1), 1), 4)
    const body: Record<string, unknown> = {
      model: ctx.model,
      prompt: input.prompt,
      n: count,
      response_format: 'b64_json',
    }
    if (input.size !== undefined && input.size.trim() !== '') body['size'] = input.size.trim()
    // negative_prompt 不是 OpenAI 官方字段：默认不发（严格端点会 400），
    // 中转网关支持时在服务行的 options 里写 "passNegativePrompt": true 打开透传。
    if (
      input.negativePrompt !== undefined &&
      input.negativePrompt.trim() !== '' &&
      ctx.options['passNegativePrompt'] === true
    ) {
      body['negative_prompt'] = input.negativePrompt.trim()
    }
    const url = joinUrl(ctx.baseUrl, '/images/generations')
    ctx.onProgress?.('正在请求图片生成接口')
    const response = await postWithRetry(url, body, ctx)
    if (!response.ok) throw await httpErrorOf(response, '调用图片生成接口')
    const payload = await jsonObjectOf(response, '图片生成接口')
    const data = payload['data']
    if (!Array.isArray(data) || data.length === 0) {
      throw new Error('图片生成接口没有返回 data[]（检查 BaseURL 是不是 OpenAI 兼容的 /v1 地址）')
    }
    const items: MediaGenItem[] = []
    for (const entry of data) {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue
      const item = await itemOf(entry as Record<string, unknown>, ctx)
      if (item !== null) items.push(item)
    }
    if (items.length === 0) {
      throw new Error('图片生成接口返回的 data[] 里既没有 b64_json 也没有可下载的 url')
    }
    // 名字/类型交给 media.saveGeneratedItems 按魔数核（b64_json 那条 adapter 不知道格式）。
    return { items, text: `已生成 ${String(items.length)} 张图` }
  },

  async test(ctx): Promise<string> {
    if (ctx.baseUrl.trim() === '') throw new Error('openai-images 协议要填 BaseURL')
    const url = joinUrl(ctx.baseUrl, '/models')
    let response: Response
    try {
      response = await fetchOf(ctx.fetchImpl)(url, {
        method: 'GET',
        headers: bearerHeaders(ctx.apiKey),
        signal: ctx.signal,
      })
    } catch (error) {
      if (ctx.signal.aborted) throw abortError(ctx.signal)
      throw new Error(`连不上端点 ${url}：${error instanceof Error ? error.message : String(error)}`)
    }
    if (response.status === 401 || response.status === 403) {
      throw new Error(`鉴权失败（HTTP ${String(response.status)}）：检查服务密钥是否填写正确`)
    }
    if (response.status === 404 || response.status === 405) {
      return '端点可达，但没有 /models 接口，无法进一步验证；第一次生成时才会真校验协议'
    }
    if (!response.ok) {
      const text = bodySnippet(await readBodyText(response))
      throw new Error(`端点返回 HTTP ${String(response.status)} ${text === '' ? '' : text}`)
    }
    const payload = await jsonObjectOf(response, '模型清单接口')
    const models = payload['data']
    const count = Array.isArray(models) ? models.length : 0
    return count > 0 ? `连接正常：端点可用，模型清单 ${String(count)} 个` : '连接正常：端点可用'
  },
}
