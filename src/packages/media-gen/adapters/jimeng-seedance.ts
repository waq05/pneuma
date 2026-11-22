/**
 * `jimeng-seedance` 协议：即梦 / Seedance（火山引擎·火山方舟）视频生成。
 *
 * ## 接入依据（2026-11-22 查官方文档）
 *
 * - 鉴权：**API Key**，`Authorization: Bearer <ARK_API_KEY>`（不是 AK/SK 签名）。
 * - 默认 Base URL：`https://ark.cn-beijing.volces.com/api/v3`。
 * - 提交：`POST /contents/generations/tasks`
 *   body `{ model, content: [{ type: 'text', text }, { type: 'image_url', image_url: { url }, role: 'first_frame' }? ], ratio?, duration?, resolution? }`
 *   → `{ id }`（响应只有 id）。
 * - 轮询：`GET /contents/generations/tasks/{id}` → `{ status, content: { video_url }, error: { code, message } }`；
 *   状态机 `queued / running / succeeded / failed / cancelled / expired`。
 * - 取消：`DELETE /contents/generations/tasks/{id}`——**只有 queued 状态能取消**，running
 *   会被服务端拒绝；所以中断时「尽力取消」而不是承诺一定停掉。
 * - 结果 URL 有效期 24 小时（Seedance 2.5 另有下载次数上限），拿到立刻下载落盘。
 *
 * 参考图支持 base64 data URL（`content.image_url.url` 可填 `data:image/png;base64,…`），
 * 所以本地图片路径由上层读成 data URL 后直接透传；公网 URL 也原样透传。
 *
 * ## 没有实测
 *
 * 手上没有火山方舟账号（模型开通还要求账户余额 > 200 元或有资源包），所以这里只做了
 * **按文档的请求组装** + 本包单测（假 fetch，不联网）。真实提交 / 轮询的字段若与文档
 * 不符，只影响这一个适配器，另外两个协议不受牵连。README 的 Known Limitations 写明了这点。
 *
 * @module dsc/plugins/media-gen/adapters/jimeng-seedance
 */
import type { MediaAdapterContext, MediaGenAdapter, MediaGenInput, MediaGenItem, MediaGenResult } from '../adapters.js'
import {
  abortError,
  bearerHeaders,
  bodySnippet,
  downloadMedia,
  fetchOf,
  httpErrorOf,
  jsonObjectOf,
  joinUrl,
  numberOption,
  readBodyText,
  sleep,
  textOption,
} from '../media.js'

/** 火山方舟官方默认接口根地址。 */
export const JIMENG_DEFAULT_BASE_URL = 'https://ark.cn-beijing.volces.com/api/v3'

/** 文档给出的宽高比取值（`adaptive` 只对部分模型/任务类型有效）。 */
const SUPPORTED_RATIOS = ['16:9', '4:3', '1:1', '3:4', '9:16', '21:9'] as const

/** 文档给出的分辨率取值。 */
const SUPPORTED_RESOLUTIONS = ['480p', '720p', '1080p', '4k'] as const

/** 把 `1024x1024` 这类像素尺寸折成最接近的宽高比；折不出来的给 undefined。 */
function ratioOfPixelSize(size: string): string | undefined {
  const matched = /^(\d+)\s*[x×]\s*(\d+)$/i.exec(size.trim())
  if (matched === null) return undefined
  const width = Number(matched[1])
  const height = Number(matched[2])
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return undefined
  const target = width / height
  let best: string | undefined
  let bestDelta = Number.POSITIVE_INFINITY
  for (const ratio of SUPPORTED_RATIOS) {
    const [left, right] = ratio.split(':')
    const delta = Math.abs(Number(left) / Number(right) - target)
    if (delta < bestDelta) {
      bestDelta = delta
      best = ratio
    }
  }
  // 只接受比较接近的：`5:1` 这种折成一个不相干的宽高比反而更糟。
  return bestDelta <= 0.15 ? best : undefined
}

/**
 * `size` 参数 → 方舟的 `ratio` / `resolution`。
 *
 * 工具 schema 说 size 可以写 `16:9` / `9:16` / `1:1`，也允许用户写分辨率（`720p`）；
 * 像素尺寸（`1024x1024`）按最接近的宽高比折。认知不出来的值直接丢掉（服务端有默认值）。
 */
export function jimengSizeHints(size: string | undefined): { ratio?: string; resolution?: string } {
  const raw = (size ?? '').trim()
  if (raw === '') return {}
  const lower = raw.toLowerCase()
  if ((SUPPORTED_RESOLUTIONS as readonly string[]).includes(lower)) return { resolution: lower }
  if ((SUPPORTED_RATIOS as readonly string[]).includes(raw) || lower === 'adaptive') {
    return { ratio: lower === 'adaptive' ? 'adaptive' : raw }
  }
  const ratio = ratioOfPixelSize(raw)
  return ratio === undefined ? {} : { ratio }
}

/** 从 options 里取一个布尔字段；不是布尔就给缺省。 */
function boolOption(options: Record<string, unknown>, key: string, fallback: boolean | undefined): boolean | undefined {
  const raw = options[key]
  if (typeof raw === 'boolean') return raw
  if (raw === 'true') return true
  if (raw === 'false') return false
  return fallback
}

/** 组装提交体（纯函数：单测直接断言字段映射，不联网）。 */
export function buildSubmitBody(input: MediaGenInput, ctx: MediaAdapterContext): Record<string, unknown> {
  if (input.prompt.trim() === '') throw new Error('prompt 不能为空')
  if (ctx.model.trim() === '') {
    throw new Error('jimeng-seedance 要填模型名（例如 doubao-seedance-1-0-pro-250528；Model ID 见火山方舟控制台）')
  }
  const content: Record<string, unknown>[] = [{ type: 'text', text: input.prompt }]
  const reference = (input.referenceImage ?? '').trim()
  if (reference !== '') {
    content.push({ type: 'image_url', image_url: { url: reference }, role: 'first_frame' })
  }
  // 服务行 options 里的显式配置优先于工具参数（用户配的服务默认值更权威）。
  const hints = jimengSizeHints(input.size)
  const ratio = textOption(ctx.options, 'ratio', hints.ratio ?? '')
  const resolution = textOption(ctx.options, 'resolution', hints.resolution ?? '')
  const body: Record<string, unknown> = { model: ctx.model, content }
  if (ratio !== '') body['ratio'] = ratio
  if (resolution !== '') body['resolution'] = resolution
  if (input.durationSeconds !== undefined && Number.isFinite(input.durationSeconds)) {
    body['duration'] = Math.min(Math.max(Math.round(input.durationSeconds), 1), 30)
  } else {
    const fixed = Number(ctx.options['duration'])
    if (Number.isFinite(fixed) && fixed > 0) body['duration'] = Math.round(fixed)
  }
  const audio = boolOption(ctx.options, 'generate_audio', undefined)
  if (audio !== undefined) body['generate_audio'] = audio
  const watermark = boolOption(ctx.options, 'watermark', undefined)
  if (watermark !== undefined) body['watermark'] = watermark
  const cameraFixed = boolOption(ctx.options, 'camera_fixed', undefined)
  if (cameraFixed !== undefined) body['camera_fixed'] = cameraFixed
  const lastFrame = boolOption(ctx.options, 'return_last_frame', undefined)
  if (lastFrame !== undefined) body['return_last_frame'] = lastFrame
  return body
}

/** 方舟根地址：服务行没填就用官方默认。 */
function baseOf(ctx: MediaAdapterContext): string {
  const raw = ctx.baseUrl.trim()
  return raw === '' ? JIMENG_DEFAULT_BASE_URL : raw
}

/** 提交任务并拿 task id。 */
async function submitTask(ctx: MediaAdapterContext, body: Record<string, unknown>): Promise<string> {
  const url = joinUrl(baseOf(ctx), '/contents/generations/tasks')
  let response: Response
  try {
    response = await fetchOf(ctx.fetchImpl)(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...bearerHeaders(ctx.apiKey) },
      body: JSON.stringify(body),
      signal: ctx.signal,
    })
  } catch (error) {
    if (ctx.signal.aborted) throw abortError(ctx.signal)
    throw new Error(`连不上火山方舟 ${url}：${error instanceof Error ? error.message : String(error)}`)
  }
  if (!response.ok) throw await httpErrorOf(response, '提交视频生成任务')
  const payload = await jsonObjectOf(response, '提交视频生成任务')
  const id = payload['id']
  if (typeof id !== 'string' || id.trim() === '') {
    throw new Error('火山方舟没有返回任务 id（响应里没有字符串 id 字段）')
  }
  return id.trim()
}

/** 中断时尽力取消：只有 queued 的任务能取消，running 会被服务端拒绝；失败一律吞掉。 */
async function cancelQuietly(ctx: MediaAdapterContext, taskId: string): Promise<void> {
  try {
    await fetchOf(ctx.fetchImpl)(joinUrl(baseOf(ctx), `/contents/generations/tasks/${encodeURIComponent(taskId)}`), {
      method: 'DELETE',
      headers: bearerHeaders(ctx.apiKey),
      signal: AbortSignal.timeout(3000),
    })
  } catch {
    // 见文件头：running 任务本来就取消不了，远端会自己跑完/超时。
  }
}

/** 轮询直到完成 / 失败 / 超时 / 中断。 */
async function pollTask(ctx: MediaAdapterContext, taskId: string): Promise<MediaGenResult> {
  const pollIntervalMs = numberOption(ctx.options, 'pollIntervalMs', 1000, 60_000, 5000)
  const deadline = Date.now() + ctx.timeoutSeconds * 1000
  const url = joinUrl(baseOf(ctx), `/contents/generations/tasks/${encodeURIComponent(taskId)}`)
  let lastStatus = ''
  for (;;) {
    if (ctx.signal.aborted) {
      await cancelQuietly(ctx, taskId)
      throw abortError(ctx.signal)
    }
    let response: Response
    try {
      response = await fetchOf(ctx.fetchImpl)(url, {
        method: 'GET',
        headers: bearerHeaders(ctx.apiKey),
        signal: ctx.signal,
      })
    } catch (error) {
      if (ctx.signal.aborted) throw abortError(ctx.signal)
      throw new Error(`查询视频生成任务失败：${error instanceof Error ? error.message : String(error)}`)
    }
    if (!response.ok) throw await httpErrorOf(response, '查询视频生成任务')
    const payload = await jsonObjectOf(response, '查询视频生成任务')
    const status = typeof payload['status'] === 'string' ? payload['status'].trim() : ''
    if (status !== lastStatus) {
      lastStatus = status
      ctx.onProgress?.(`生成状态：${status === '' ? '未知' : status}`)
    }
    if (status === 'succeeded') {
      const content = payload['content']
      const videoUrl =
        content !== null && typeof content === 'object'
          ? (content as Record<string, unknown>)['video_url']
          : undefined
      if (typeof videoUrl !== 'string' || !/^https?:\/\//i.test(videoUrl)) {
        throw new Error('任务成功，但响应 content.video_url 里没有可下载的 http(s) 地址')
      }
      ctx.onProgress?.('生成完成，正在下载视频')
      const downloaded = await downloadMedia(videoUrl, {
        signal: ctx.signal,
        fetchImpl: ctx.fetchImpl,
        what: '下载生成的视频',
      })
      const item: MediaGenItem = { bytes: downloaded.bytes, mime: downloaded.mime, name: downloaded.name }
      return { items: [item], text: '已生成 1 个视频' }
    }
    if (status === 'failed' || status === 'expired' || status === 'cancelled') {
      const error = payload['error']
      const message =
        error !== null && typeof error === 'object'
          ? (error as Record<string, unknown>)['message']
          : undefined
      const detail = typeof message === 'string' && message.trim() !== '' ? `：${message.trim()}` : ''
      throw new Error(`视频生成任务失败（状态 ${status}）${detail}`)
    }
    if (Date.now() >= deadline) {
      await cancelQuietly(ctx, taskId)
      throw new Error(`视频生成超过 ${String(ctx.timeoutSeconds)} 秒仍未完成（最后状态 ${status === '' ? '未知' : status}）`)
    }
    try {
      await sleep(pollIntervalMs, ctx.signal)
    } catch (error) {
      // 等待期间被中断：先把远端任务尽力取消，再把中断错误往上抛。
      if (ctx.signal.aborted) await cancelQuietly(ctx, taskId)
      throw error
    }
  }
}

export const jimengSeedanceAdapter: MediaGenAdapter = {
  id: 'jimeng-seedance',
  label: '即梦 / Seedance（火山方舟，API Key）',
  kind: 'video',

  async generate(input, ctx): Promise<MediaGenResult> {
    const body = buildSubmitBody(input, ctx)
    ctx.onProgress?.('正在提交视频生成任务')
    const taskId = await submitTask(ctx, body)
    ctx.onProgress?.(`任务已提交（${taskId}），正在生成视频`)
    return pollTask(ctx, taskId)
  },

  async test(ctx): Promise<string> {
    // 用一个不存在的任务 id 探测：401/403 = 鉴权失败；4xx = 鉴权通过了、只是这个 id 不存在；
    // 这样不在用户账上开一个真任务、不花钱。
    const url = joinUrl(baseOf(ctx), '/contents/generations/tasks/seedance-connection-probe')
    let response: Response
    try {
      response = await fetchOf(ctx.fetchImpl)(url, {
        method: 'GET',
        headers: bearerHeaders(ctx.apiKey),
        signal: ctx.signal,
      })
    } catch (error) {
      if (ctx.signal.aborted) throw abortError(ctx.signal)
      throw new Error(`连不上火山方舟 ${url}：${error instanceof Error ? error.message : String(error)}`)
    }
    if (response.status === 401 || response.status === 403) {
      throw new Error(`鉴权失败（HTTP ${String(response.status)}）：检查密钥是不是有效的火山方舟 API Key`)
    }
    if (response.status === 404 || (response.status >= 400 && response.status < 500)) {
      return `鉴权通过：端点可达（探测用的任务 id 不存在，HTTP ${String(response.status)} 属正常）`
    }
    if (!response.ok) {
      const text = bodySnippet(await readBodyText(response))
      throw new Error(`端点返回 HTTP ${String(response.status)} ${text === '' ? '' : text}`)
    }
    return '连接正常：端点可达、鉴权通过'
  },
}
