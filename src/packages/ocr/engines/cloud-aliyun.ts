/**
 * cloud-aliyun 引擎：阿里云读光 OCR（通义/达摩院，Action = `RecognizeGeneral`，Version = `2021-07-07`）。
 *
 * 官方文档（2026-11-22 查）：
 *   - 请求：RPC 风格，`POST /`，图片二进制直接放 HTTP body（`body` 字段，10MB 以内），
 *     `content-type: application/octet-stream`；也可以在 query 里传 `Url`（不支持 base64）。
 *   - 鉴权：V3 签名 `ACS3-HMAC-SHA256`（不是老的 RPC `HMAC-SHA1`）：
 *     `CanonicalRequest = method\nURI\nquery\ncanonicalHeaders\nsignedHeaders\nsha256(body)`，
 *     `StringToSign = "ACS3-HMAC-SHA256\n" + sha256Hex(CanonicalRequest)`，
 *     `Signature = hmacSha256Hex(AccessKeySecret, StringToSign)`，
 *     `Authorization: ACS3-HMAC-SHA256 Credential=<AK>,SignedHeaders=<…>,Signature=<…>`。
 *     规范细节与官方验证向量见 {@link signAliyunV3} 与 `tests/ocr.spec.ts`。
 *   - 响应：`{ RequestId, Data }`，`Data` 是一段 JSON 字符串，里面 `content` 是识别文字，
 *     `prism_wordsInfo` 是逐块结果。失败时带 `Code` / `Message`。
 *
 * 没有账号，真调用没实测：签名算法用官方给的验证向量钉住了（见单测），但服务端是否接受
 * 这套请求头组合要等有 AccessKey 的人跑一次。README 的 Known Limitations 写明「未实测」。
 *
 * @module @pneuma/ocr/engines/cloud-aliyun
 */
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { resolveCredentialRef } from '@pneuma/runtime/core/config.js'
import { errText } from '@pneuma/runtime/core/err-text.js'
import {
  activeCloudService,
  credentialRefs,
  endpointOf,
  type CloudServiceRow,
  type OcrConfig,
} from '../config.js'
import { loadImageForOcr, type LoadedImage, type OcrEngine, type OcrInput, type OcrResult } from '../engines.js'

/** 读光通用文字识别的 Action。 */
export const ALIYUN_OCR_ACTION = 'RecognizeGeneral'

/** 读光 OCR 产品的 API 版本。 */
export const ALIYUN_OCR_VERSION = '2021-07-07'

/** V3 签名算法名（官方只支持这一种）。 */
export const ALIYUN_SIGNATURE_ALGORITHM = 'ACS3-HMAC-SHA256'

/** 云 OCR 的网络上限：一张图 + 排队，给 60 秒。 */
const CLOUD_TIMEOUT_MS = 60_000

/** SHA-256 → 小写十六进制。 */
export function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

/** HMAC-SHA256 → 小写十六进制。 */
export function hmacSha256Hex(secret: string, text: string): string {
  return createHmac('sha256', secret).update(text, 'utf8').digest('hex')
}

/**
 * RFC 3986 编码（阿里云签名用）：`encodeURIComponent` 之外还要把 `!'()*` 也编码，
 * 空格要 `%20`（`encodeURIComponent` 已经是），`~` 保留。
 */
export function percentEncode(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  )
}

/** 一次 V3 签名的输入。 */
export interface AliyunSignParams {
  /** HTTP 方法（大写）。 */
  method: string
  /** 端点主机名（`host` 头，例如 `ocr-api.cn-hangzhou.aliyuncs.com`）。 */
  host: string
  /** 资源路径；RPC 风格固定 `/`。 */
  uri?: string
  /** query 参数（可选，RPC 风格通常为空）。 */
  query?: Record<string, string>
  /** 参与签名的请求头（大小写无所谓；`host` 可不传，会用 {@link host} 补上）。 */
  headers: Record<string, string>
  /** 请求体原始字节（图片二进制）。 */
  body: Uint8Array
  accessKeyId: string
  accessKeySecret: string
  /** 注入时钟（单测用）；缺省当前时间。 */
  now?: Date
  /** 注入 nonce（单测用）；缺省 32 位随机十六进制。 */
  nonce?: string
}

/** 签名结果：要发出去的完整头 + 中间量（单测与排错用）。 */
export interface AliyunSignedRequest {
  headers: Record<string, string>
  canonicalRequest: string
  stringToSign: string
  signature: string
  authorization: string
}

/** ISO 8601 秒级 UTC（`2023-10-26T10:22:32Z`）。 */
function isoSeconds(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z')
}

/** 是否参与签名的头：`host`、`content-type`、`x-acs-*`。 */
function isSignedHeader(name: string): boolean {
  return name === 'host' || name === 'content-type' || name.startsWith('x-acs-')
}

/**
 * 构造一次阿里云 V3（ACS3-HMAC-SHA256）签名请求。
 *
 * 算法照官方《Request syntax and signature method V3》：头名一律小写并按字典序排，
 * 头值去首尾空格；`CanonicalHeaders` 每条以 `\n` 收尾，拼进 `CanonicalRequest` 时
 * 再补一个 `\n`（官方示例里 headers 与 signedHeaders 之间那行空行就是这么来的）。
 *
 * @throws `x-acs-action` / `x-acs-version` 缺失或 accessKey 为空时（装配错误，早报）。
 */
export function signAliyunV3(params: AliyunSignParams): AliyunSignedRequest {
  if (params.accessKeyId.trim() === '' || params.accessKeySecret.trim() === '') {
    throw new Error('阿里云 OCR 的 AccessKeyId / AccessKeySecret 有空值，没法签名')
  }
  const normalized: Record<string, string> = {}
  for (const [name, value] of Object.entries(params.headers)) normalized[name.trim().toLowerCase()] = String(value).trim()
  normalized['host'] = params.host.trim()
  normalized['x-acs-content-sha256'] = sha256Hex(params.body)
  normalized['x-acs-date'] = normalized['x-acs-date'] ?? isoSeconds(params.now ?? new Date())
  normalized['x-acs-signature-nonce'] = normalized['x-acs-signature-nonce'] ?? (params.nonce ?? randomBytes(16).toString('hex'))
  for (const required of ['x-acs-action', 'x-acs-version']) {
    if ((normalized[required] ?? '') === '') throw new Error(`阿里云 OCR 签名缺少 ${required} 头`)
  }
  const signedNames = Object.keys(normalized)
    .filter(isSignedHeader)
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
  const canonicalHeaders = signedNames.map((name) => `${name}:${normalized[name] ?? ''}\n`).join('')
  const signedHeaders = signedNames.join(';')
  const query = Object.entries(params.query ?? {})
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([name, value]) => `${percentEncode(name)}=${percentEncode(value)}`)
    .join('&')
  const uri = params.uri === undefined || params.uri === '' ? '/' : params.uri
  const canonicalUri = uri
    .split('/')
    .map((segment) => percentEncode(segment))
    .join('/')
  const hashedPayload = sha256Hex(params.body)
  const canonicalRequest = `${params.method.toUpperCase()}\n${canonicalUri}\n${query}\n${canonicalHeaders}\n${signedHeaders}\n${hashedPayload}`
  const stringToSign = `${ALIYUN_SIGNATURE_ALGORITHM}\n${sha256Hex(canonicalRequest)}`
  const signature = hmacSha256Hex(params.accessKeySecret, stringToSign)
  const authorization = `${ALIYUN_SIGNATURE_ALGORITHM} Credential=${params.accessKeyId},SignedHeaders=${signedHeaders},Signature=${signature}`
  const headers: Record<string, string> = { ...normalized, Authorization: authorization }
  return { headers, canonicalRequest, stringToSign, signature, authorization }
}

/** 阿里云读光响应里 `Data` 解开之后的形状（只列用得到的字段）。 */
interface AliyunOcrPayload {
  content?: unknown
  prism_wordsInfo?: unknown
}

/**
 * 解析读光响应正文（纯函数，单测覆盖）。
 *
 * 两种形状都认：`{ RequestId, Data: "{\"content\":…}" }`（文档示例）与已经展开的
 * `{ content: … }`。`Data` 里的 `content` 为空时退到 `prism_wordsInfo` 逐块拼行。
 *
 * @throws 返回错误码、不是 JSON、或两种字段都没有时。
 */
export function parseAliyunOcrResponse(text: string): string {
  let doc: unknown
  try {
    doc = JSON.parse(text)
  } catch (error: unknown) {
    throw new Error(`阿里云 OCR 返回的不是 JSON：${errText(error)}（原文前 200 字：${text.slice(0, 200)}）`)
  }
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) {
    throw new Error(`阿里云 OCR 返回了认不出的结构（${typeof doc}）`)
  }
  const envelope = doc as Record<string, unknown>
  const code = typeof envelope.Code === 'string' ? envelope.Code : ''
  if (code !== '' && code !== 'OK') {
    const message = typeof envelope.Message === 'string' ? envelope.Message : '没有说明'
    throw new Error(`阿里云 OCR 返回错误 ${code}：${message}`)
  }
  let payload: unknown = envelope.Data ?? envelope.data ?? envelope
  if (typeof payload === 'string') {
    try {
      payload = JSON.parse(payload)
    } catch (error: unknown) {
      throw new Error(`阿里云 OCR 的 Data 不是 JSON：${errText(error)}`)
    }
  }
  if (payload === null || typeof payload !== 'object') throw new Error('阿里云 OCR 的 Data 形状不对')
  const body = payload as AliyunOcrPayload
  if (typeof body.content === 'string') return body.content
  if (Array.isArray(body.prism_wordsInfo)) {
    const lines = body.prism_wordsInfo
      .map((item) => (item !== null && typeof item === 'object' ? (item as Record<string, unknown>).word : undefined))
      .filter((word): word is string => typeof word === 'string' && word !== '')
    if (lines.length > 0) return lines.join('\n')
  }
  throw new Error('阿里云 OCR 没有返回文字（响应里既没有 content 也没有 prism_wordsInfo）')
}

/** 造 cloud 引擎的依赖。 */
export interface CloudAliyunEngineOptions {
  /** 设置页与通知里显示的名字。 */
  label: string
  /** 现读配置（保存后下一次调用即生效）。 */
  getConfig: () => OcrConfig
  /** 读凭据（缺省 {@link resolveCredentialRef}：环境变量 → `~/.dsc/credentials.yaml`）。 */
  getCredential?: (ref: string) => string
  /** 注入 fetch（测试用）。 */
  fetchImpl?: typeof fetch
  /** 注入时钟（测试用）。 */
  now?: () => number
  /** 注入读图（测试用）。 */
  load?: (imagePath: string) => Promise<LoadedImage>
}

/** 有效云服务 + 两份凭据；缺哪个用 null 标出来。 */
interface CloudTarget {
  service: CloudServiceRow
  idRef: string
  secretRef: string
  accessKeyId: string
  accessKeySecret: string
}

/** 取当前的云服务与凭据（设置页「测试」与识别共用）。 */
export function cloudTargetOf(
  config: OcrConfig,
  getCredential: (ref: string) => string,
): CloudTarget | null {
  const service = activeCloudService(config)
  if (service === null) return null
  const refs = credentialRefs(service.name)
  return {
    service,
    ...refs,
    accessKeyId: getCredential(refs.idRef),
    accessKeySecret: getCredential(refs.secretRef),
  }
}

/** 建阿里云读光引擎：可用 = 配了服务且两个密钥都在。 */
export function createAliyunCloudEngine(options: CloudAliyunEngineOptions): OcrEngine {
  const getCredential = options.getCredential ?? resolveCredentialRef
  const fetchImpl = options.fetchImpl ?? fetch
  const now = options.now ?? Date.now
  const load = options.load ?? loadImageForOcr
  return {
    id: 'cloud',
    label: options.label,
    async available() {
      const target = cloudTargetOf(options.getConfig(), getCredential)
      return target !== null && target.accessKeyId !== '' && target.accessKeySecret !== ''
    },
    async unavailableReason() {
      const target = cloudTargetOf(options.getConfig(), getCredential)
      if (target === null) {
        return '还没配云 OCR 服务：到「设置 → OCR 识图 → 云 OCR 服务」加一行（协议选阿里云读光），再填 AccessKeyId / AccessKeySecret'
      }
      const missing: string[] = []
      if (target.accessKeyId === '') missing.push(`${target.idRef}`)
      if (target.accessKeySecret === '') missing.push(`${target.secretRef}`)
      return missing.length === 0
        ? `云服务「${target.service.name}」不可用`
        : `云服务「${target.service.name}」还缺密钥：${missing.join('、')}（设置 → OCR 识图里填，只写不读）`
    },
    async recognize(input: OcrInput, ctx): Promise<OcrResult> {
      const started = now()
      const config = options.getConfig()
      const target = cloudTargetOf(config, getCredential)
      if (target === null) {
        throw new Error('还没配云 OCR 服务：到「设置 → OCR 识图」的云服务表里加一行')
      }
      if (target.accessKeyId === '' || target.accessKeySecret === '') {
        throw new Error(`云服务「${target.service.name}」的 AccessKeyId / AccessKeySecret 还没填全`)
      }
      const image = await load(input.imagePath)
      // 语言：读光 RecognizeGeneral 没有语言参数（文档只列 Url / body），这一项对云引擎不生效。
      const endpoint = new URL(endpointOf(target.service))
      const signed = signAliyunV3({
        method: 'POST',
        host: endpoint.host,
        uri: endpoint.pathname === '' ? '/' : endpoint.pathname,
        headers: {
          'content-type': 'application/octet-stream',
          'x-acs-action': ALIYUN_OCR_ACTION,
          'x-acs-version': ALIYUN_OCR_VERSION,
        },
        body: image.bytes,
        accessKeyId: target.accessKeyId,
        accessKeySecret: target.accessKeySecret,
      })
      const controller = new AbortController()
      const onAbort = (): void => controller.abort()
      if (ctx.signal.aborted) controller.abort()
      ctx.signal.addEventListener('abort', onAbort, { once: true })
      const timer = setTimeout(() => controller.abort(), CLOUD_TIMEOUT_MS)
      let text: string
      try {
        const response = await fetchImpl(endpoint, {
          method: 'POST',
          // Content-Length / Host 由 fetch 自己补；签名里写的是同一个 host 值，服务端按收到的头重算。
          headers: signed.headers,
          body: image.bytes,
          signal: controller.signal,
        })
        const raw = await response.text()
        if (!response.ok) {
          throw new Error(`阿里云 OCR 返回 HTTP ${String(response.status)}：${raw.slice(0, 300)}`)
        }
        text = parseAliyunOcrResponse(raw)
      } catch (error: unknown) {
        if (ctx.signal.aborted) throw new Error('云 OCR 已取消（用户中断了这一轮）')
        if (controller.signal.aborted) throw new Error(`云 OCR 超时（${String(CLOUD_TIMEOUT_MS / 1000)} 秒没返回）`)
        throw error instanceof Error ? error : new Error(errText(error))
      } finally {
        clearTimeout(timer)
        ctx.signal.removeEventListener('abort', onAbort)
      }
      return { text, engine: 'cloud', ms: now() - started }
    },
  }
}
