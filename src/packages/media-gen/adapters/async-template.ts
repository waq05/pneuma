/**
 * `async-template` 协议：用 JSON 模板描述「提交任务 → 轮询 → 取结果地址」的通用异步协议。
 *
 * 有些视频服务既不是 OpenAI 形状、也没必要为它单独写一个适配器（比如自建网关、公司内部
 * 排队服务）。它们在结构上都是同一件事：POST 一个 JSON 拿到任务 id，GET 一个地址问状态，
 * 完成时响应里带媒体 URL。这个适配器把这三步做成配置：
 *
 * ```jsonc
 * // ~/.dsc/plugins.json 里 media-gen 条目的 services[] 某一行
 * {
 *   "name": "my-video",
 *   "protocol": "async-template",
 *   "baseUrl": "https://video.example.com",
 *   "model": "video-1",
 *   "submit":     { "url": "/tasks", "method": "POST", "headers": { "x-token": "…" },
 *                   "body": { "model": "{model}", "input": { "text": "{prompt}" },
 *                             "size": "{size}", "seconds": "{duration}" } },
 *   "taskIdPath": "data.task_id",
 *   "poll":       { "url": "/tasks/{taskId}", "method": "GET" },
 *   "statusPath": "data.status",
 *   "doneValues": ["succeeded", "completed"],
 *   "failedValues": ["failed", "error", "expired"],
 *   "progressPath": "data.progress",
 *   "mediaUrlPath": "data.video_url",
 *   "cancel":     { "url": "/tasks/{taskId}/cancel", "method": "POST" }
 * }
 * ```
 *
 * ## 只做字面替换，不求值
 *
 * 模板里的 `{prompt}` / `{size}` / `{duration}` / `{count}` / `{negativePrompt}` /
 * `{referenceImage}` / `{taskId}` / `{model}` 是字面占位符，**不做表达式求值**
 * （设计文档 §6.2）：配置文件不是代码，`${process.exit(1)}` 这种字符串必须原样进请求体。
 * 实现上只在一个正则里对照已知变量替换一次，替换进去的值不会再次扫描——所以提示词里即使
 * 写了 `{taskId}` 也不会被二次替换。整串恰好是一个数字变量（`"{duration}"`）时按数字发，
 * 避免把 5 秒发成字符串 `"5"` 让严格端点 400。
 *
 * ## 轮询与超时
 *
 * 间隔取 `pollIntervalMs`（缺省 5 秒，50ms–60s）；总时长取上层给的 `timeoutSeconds`。
 * 状态每变一次、进度值每变一次都通过 `onProgress` 报一条里程碑（界面侧只显示通知，不做
 * 百分比进度条——设计文档 §3.4 的取舍）。中断时若配了 `cancel` 就尽力取消远端任务，
 * 取消失败不覆盖原始的中断错误。
 *
 * @module dsc/plugins/media-gen/adapters/async-template
 */
import type { MediaAdapterContext, MediaGenAdapter, MediaGenItem, MediaGenResult } from '../adapters.js'
import {
  abortError,
  bearerHeaders,
  downloadMedia,
  fetchOf,
  httpErrorOf,
  joinUrl,
  jsonObjectOf,
  numberOption,
  sleep,
  textOption,
} from '../media.js'

/** 模板变量：值插入时不求值、不二次展开。 */
export type TemplateVars = Record<string, string | number | undefined>

/** 一次替换认得的占位符（只认这些名字，别的花括号原样保留）。 */
const TOKEN = /\{([a-zA-Z][a-zA-Z0-9_]*)\}/g

/** 整串恰好是一个占位符：数字变量按数字发（`"{duration}"` → `5`）。 */
const WHOLE_TOKEN = /^\{([a-zA-Z][a-zA-Z0-9_]*)\}$/

/**
 * 递归做字面替换：字符串替换占位符、数组逐项、对象逐键，其余类型原样返回。
 *
 * 关键性质（单测钉着）：**替换进去的内容不会被再次扫描**，所以提示词里出现 `{taskId}`
 * 或 `${x}` 都只是普通文字。未知占位符原样留着，方便用户排查拼错的模板。
 */
export function substituteTemplate(value: unknown, vars: TemplateVars): unknown {
  if (typeof value === 'string') {
    const whole = WHOLE_TOKEN.exec(value)
    if (whole !== null) {
      const name = whole[1] ?? ''
      const exact = vars[name]
      if (exact !== undefined) return exact
      return value
    }
    return value.replace(TOKEN, (match, name: string) => {
      const replacement = vars[name]
      return replacement === undefined ? match : String(replacement)
    })
  }
  if (Array.isArray(value)) return value.map((entry) => substituteTemplate(entry, vars))
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[key] = substituteTemplate(entry, vars)
    }
    return out
  }
  return value
}

/**
 * 按点路径取一个字段：`data.task_id`、`data.items.0.url`。
 *
 * 只认点号分段与数组下标；取不到给 undefined（模板配置写错时由调用方报「配置里没找到」，
 * 不要让 JSON 结构差异变成 TypeError）。
 */
export function readPath(value: unknown, path: string): unknown {
  const keys = path.trim().split('.').filter((key) => key !== '')
  let current: unknown = value
  for (const key of keys) {
    if (Array.isArray(current)) {
      const index = Number(key)
      if (!Number.isInteger(index) || index < 0 || index >= current.length) return undefined
      current = current[index]
      continue
    }
    if (current === null || typeof current !== 'object') return undefined
    current = (current as Record<string, unknown>)[key]
  }
  return current
}

/** 模板里的一段请求描述（submit / poll / cancel 共用）。 */
interface RequestTemplate {
  url: string
  method: string
  headers: Record<string, string>
  body: unknown
}

/** 绝对地址：模板里写全 URL 就用它，写相对路径就拼服务 BaseURL。 */
function absoluteUrl(baseUrl: string, rawUrl: string): string {
  if (/^https?:\/\//i.test(rawUrl)) return rawUrl
  if (baseUrl.trim() === '') {
    throw new Error('async-template 的模板里用了相对地址，但服务没填 BaseURL')
  }
  return joinUrl(baseUrl, rawUrl)
}

/** 把模板里的一段请求解析成可执行形状；缺 url 直接报配置错。 */
function requestTemplateOf(options: Record<string, unknown>, key: string, fallbackMethod: string): RequestTemplate {
  const raw = options[key]
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`async-template 缺少 ${key} 配置（一个带 url 的对象）`)
  }
  const record = raw as Record<string, unknown>
  const url = textOption(record, 'url')
  if (url === '') throw new Error(`async-template 的 ${key}.url 是空的`)
  const headers: Record<string, string> = {}
  const rawHeaders = record['headers']
  if (rawHeaders !== null && typeof rawHeaders === 'object' && !Array.isArray(rawHeaders)) {
    for (const [name, value] of Object.entries(rawHeaders as Record<string, unknown>)) {
      if (typeof value === 'string') headers[name] = value
    }
  }
  return {
    url,
    method: textOption(record, 'method', fallbackMethod).toUpperCase(),
    headers,
    body: record['body'],
  }
}

/** 一套已经解析好的模板配置。 */
interface TemplateSpec {
  submit: RequestTemplate
  taskIdPath: string
  poll: RequestTemplate
  statusPath: string
  doneValues: string[]
  failedValues: string[]
  progressPath: string
  mediaUrlPath: string
  cancel: RequestTemplate | null
  errorMessagePath: string
  pollIntervalMs: number
}

/** 取一个字符串数组；不是数组/没有有效项时用缺省。 */
function stringListOption(options: Record<string, unknown>, key: string, fallback: string[]): string[] {
  const raw = options[key]
  if (!Array.isArray(raw)) return fallback
  const values = raw.filter((entry): entry is string => typeof entry === 'string' && entry.trim() !== '').map((entry) => entry.trim())
  return values.length === 0 ? fallback : values
}

/**
 * 解析并校验模板配置；缺项时抛一句能直接照着改的错。
 *
 * 「测试连接」按钮与真正生成共用这一份校验：两边口径必须一样，否则会出现「测试说没问题、
 * 一生成就报缺配置」那种最没用的提示。
 */
function templateSpecOf(ctx: MediaAdapterContext): TemplateSpec {
  const options = ctx.options
  const submit = requestTemplateOf(options, 'submit', 'POST')
  const poll = requestTemplateOf(options, 'poll', 'GET')
  const taskIdPath = textOption(options, 'taskIdPath')
  const statusPath = textOption(options, 'statusPath')
  const mediaUrlPath = textOption(options, 'mediaUrlPath')
  const missing = [
    taskIdPath === '' ? 'taskIdPath' : '',
    statusPath === '' ? 'statusPath' : '',
    mediaUrlPath === '' ? 'mediaUrlPath' : '',
  ].filter((entry) => entry !== '')
  if (missing.length > 0) {
    throw new Error(`async-template 缺少字段：${missing.join('、')}（按设计文档 §6.2 填进 plugins.json 的服务行）`)
  }
  const cancel = options['cancel'] === undefined ? null : requestTemplateOf(options, 'cancel', 'POST')
  return {
    submit,
    taskIdPath,
    poll,
    statusPath,
    doneValues: stringListOption(options, 'doneValues', ['succeeded', 'completed', 'success', 'done']),
    failedValues: stringListOption(options, 'failedValues', ['failed', 'error', 'cancelled', 'canceled', 'expired']),
    progressPath: textOption(options, 'progressPath'),
    mediaUrlPath,
    cancel,
    errorMessagePath: textOption(options, 'errorMessagePath', 'error.message'),
    pollIntervalMs: numberOption(options, 'pollIntervalMs', 50, 60_000, 5000),
  }
}

/** 拼请求头：模板头 + Bearer（模板自己写了 authorization 时不覆盖）。 */
function headersOf(template: RequestTemplate, apiKey: string): Record<string, string> {
  const hasAuth = Object.keys(template.headers).some((name) => name.toLowerCase() === 'authorization')
  return hasAuth ? { ...template.headers } : { ...bearerHeaders(apiKey), ...template.headers }
}

/** 发一次模板请求；把模板定义与变量都套进去。 */
async function requestOf(
  ctx: MediaAdapterContext,
  template: RequestTemplate,
  vars: TemplateVars,
  what: string,
): Promise<Record<string, unknown>> {
  const url = absoluteUrl(ctx.baseUrl, String(substituteTemplate(template.url, vars)))
  const headers = headersOf(template, ctx.apiKey)
  const method = template.method
  const bodyValue = substituteTemplate(template.body, vars)
  const init: RequestInit = { method, headers: { ...headers }, signal: ctx.signal }
  if (bodyValue !== undefined && method !== 'GET' && method !== 'HEAD') {
    init.body = JSON.stringify(bodyValue)
    init.headers = { 'content-type': 'application/json', ...headers }
  }
  let response: Response
  try {
    response = await fetchOf(ctx.fetchImpl)(url, init)
  } catch (error) {
    if (ctx.signal.aborted) throw abortError(ctx.signal)
    throw new Error(`${what}连不上 ${url}：${error instanceof Error ? error.message : String(error)}`)
  }
  if (!response.ok) throw await httpErrorOf(response, what)
  return jsonObjectOf(response, what)
}

/** 中断时尽力取消远端任务：用独立短超时，失败只吞掉（别覆盖原始中断错误）。 */
async function cancelQuietly(ctx: MediaAdapterContext, spec: TemplateSpec, taskId: string): Promise<void> {
  if (spec.cancel === null) return
  try {
    const url = absoluteUrl(ctx.baseUrl, String(substituteTemplate(spec.cancel.url, { taskId })))
    const headers = headersOf(spec.cancel, ctx.apiKey)
    await fetchOf(ctx.fetchImpl)(url, {
      method: spec.cancel.method,
      headers,
      signal: AbortSignal.timeout(3000),
    })
  } catch {
    // 取消失败不影响「已按你的停止中断」这个事实：远端任务会自己超时。
  }
}

/** 任务状态的中文说明：状态值原样带上，出错时附服务端 message。 */
function failureText(spec: TemplateSpec, payload: Record<string, unknown>, status: string): string {
  const message = readPath(payload, spec.errorMessagePath)
  const detail = typeof message === 'string' && message.trim() !== '' ? `：${message.trim()}` : ''
  return `生成任务失败（状态 ${status}）${detail}`
}

/** 轮询直到完成 / 失败 / 超时 / 中断。 */
async function pollUntilDone(
  ctx: MediaAdapterContext,
  spec: TemplateSpec,
  taskId: string,
): Promise<MediaGenResult> {
  const deadline = Date.now() + ctx.timeoutSeconds * 1000
  let lastStatus = ''
  let lastProgress = ''
  for (;;) {
    if (ctx.signal.aborted) {
      await cancelQuietly(ctx, spec, taskId)
      throw abortError(ctx.signal)
    }
    const payload = await requestOf(ctx, spec.poll, { taskId }, '查询生成任务')
    const statusValue = readPath(payload, spec.statusPath)
    const status = typeof statusValue === 'string' ? statusValue.trim() : String(statusValue ?? '')
    if (status !== lastStatus) {
      lastStatus = status
      ctx.onProgress?.(`生成状态：${status === '' ? '未知' : status}`)
    }
    if (spec.progressPath !== '') {
      const progressValue = readPath(payload, spec.progressPath)
      const progress = progressValue === undefined || progressValue === null ? '' : String(progressValue)
      if (progress !== '' && progress !== lastProgress) {
        lastProgress = progress
        ctx.onProgress?.(`生成进度：${progress}`)
      }
    }
    if (spec.doneValues.includes(status)) {
      const mediaUrl = readPath(payload, spec.mediaUrlPath)
      if (typeof mediaUrl !== 'string' || !/^https?:\/\//i.test(mediaUrl)) {
        throw new Error(`生成任务已完成，但 ${spec.mediaUrlPath} 里没有可下载的 http(s) 地址`)
      }
      ctx.onProgress?.('生成完成，正在下载结果')
      const downloaded = await downloadMedia(mediaUrl, {
        signal: ctx.signal,
        fetchImpl: ctx.fetchImpl,
        what: '下载生成结果',
      })
      const item: MediaGenItem = { bytes: downloaded.bytes, mime: downloaded.mime, name: downloaded.name }
      return { items: [item], text: '已生成 1 个结果' }
    }
    if (spec.failedValues.includes(status)) {
      throw new Error(failureText(spec, payload, status))
    }
    if (Date.now() >= deadline) {
      await cancelQuietly(ctx, spec, taskId)
      throw new Error(`任务超过 ${String(ctx.timeoutSeconds)} 秒仍未完成（最后状态 ${status === '' ? '未知' : status}）`)
    }
    try {
      await sleep(spec.pollIntervalMs, ctx.signal)
    } catch (error) {
      // 等待期间被中断：先把远端任务尽力取消，再把中断错误往上抛。
      if (ctx.signal.aborted) await cancelQuietly(ctx, spec, taskId)
      throw error
    }
  }
}

export const asyncTemplateAdapter: MediaGenAdapter = {
  id: 'async-template',
  label: '异步任务模板（submit / poll JSON）',
  kind: 'video',

  async generate(input, ctx): Promise<MediaGenResult> {
    if (input.prompt.trim() === '') throw new Error('prompt 不能为空')
    const spec = templateSpecOf(ctx)
    const vars: TemplateVars = {
      prompt: input.prompt,
      size: input.size,
      duration: input.durationSeconds,
      count: input.count,
      negativePrompt: input.negativePrompt,
      referenceImage: input.referenceImage,
      model: ctx.model,
    }
    ctx.onProgress?.('正在提交生成任务')
    const submitted = await requestOf(ctx, spec.submit, vars, '提交生成任务')
    const idValue = readPath(submitted, spec.taskIdPath)
    if (idValue === undefined || idValue === null || String(idValue).trim() === '') {
      throw new Error(`提交任务后没在 ${spec.taskIdPath} 里找到任务 id（检查 taskIdPath 配置）`)
    }
    const taskId = String(idValue).trim()
    ctx.onProgress?.(`任务已提交（${taskId}），等待生成`)
    return pollUntilDone(ctx, spec, taskId)
  },

  async test(ctx): Promise<string> {
    const spec = templateSpecOf(ctx)
    const submitUrl = absoluteUrl(ctx.baseUrl, spec.submit.url)
    // 只验配置，不联网：模板协议的提交是「真花钱的任务」，测试按钮不该替用户下单。
    // 轮询地址也拼一次，确保相对地址能拼出来（拼不出会当场报配置错）。
    const pollUrl = absoluteUrl(ctx.baseUrl, spec.poll.url.replace('{taskId}', 'test'))
    return `模板配置完整：提交 ${submitUrl}，轮询 ${pollUrl}（${spec.poll.method}，每 ${String(spec.pollIntervalMs)}ms 一次）；真实连通性在第一次生成时验证`
  },
}
