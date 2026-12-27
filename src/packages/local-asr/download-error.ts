/**
 * 模型下载失败分类（不把原始报错 / URL / 本机路径直接甩给界面）。
 *
 * 分类口径与 DSH 的 `speech-to-text-sensevoice/download-error.ts` 一致：DNS、连接、
 * 证书、磁盘与超时分开报，界面据此给「检查网络 / 换源 / 清空间」这类可操作的说明。
 *
 * @module @pneuma/local-asr/download-error
 */

/** 下载失败分类。 */
export type DownloadFailureReason =
  | 'dns'
  | 'timeout'
  | 'certificate'
  | 'storage'
  | 'network'
  | 'http'
  | 'integrity'
  | 'unknown'

/** 下载失败时带的结构化诊断（不含原始 cause 文本）。 */
export interface DownloadFailure {
  reason: DownloadFailureReason
  /** 失败的文件名。 */
  resource: string
  /** 实际下载源 origin（日志用；不拼进用户文案）。 */
  source?: string
  status?: number
  code?: string
}

const CODES: readonly [DownloadFailureReason, RegExp][] = [
  ['dns', /^(ENOTFOUND|EAI_AGAIN)$/],
  ['timeout', /^(ETIMEDOUT|ERR_SOCKET_CONNECTION_TIMEOUT|UND_ERR_(CONNECT|HEADERS|BODY)_TIMEOUT)$/],
  [
    'certificate',
    /^(CERT_[A-Z_]+|ERR_TLS_CERT_ALTNAME_INVALID|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT_LOCALLY)$/,
  ],
  ['storage', /^(ENOSPC|EDQUOT|EACCES|EPERM|EROFS)$/],
  ['network', /^(ECONNREFUSED|ECONNRESET|ENETUNREACH|EHOSTUNREACH|EPIPE|UND_ERR_SOCKET)$/],
]

/** 沿着 cause 链找已知错误码，命中归到对应分类。 */
export function classifyDownloadFailure(failure: unknown): Pick<DownloadFailure, 'reason' | 'code'> {
  const pending: unknown[] = [failure]
  const visited = new Set<Error>()
  let reason: DownloadFailureReason = 'unknown'
  while (pending.length > 0) {
    const error = pending.shift()
    if (!(error instanceof Error) || visited.has(error)) continue
    visited.add(error)
    if (error.name === 'TimeoutError') return { reason: 'timeout' }
    if ('code' in error && typeof (error as { code?: unknown }).code === 'string') {
      const code = (error as { code: string }).code
      for (const [kind, pattern] of CODES) {
        if (pattern.test(code)) return { reason: kind, code }
      }
    }
    if (error instanceof TypeError && error.message === 'fetch failed') reason = 'network'
    pending.push(error.cause)
    if (error instanceof AggregateError) pending.push(...error.errors)
  }
  return { reason }
}

/** 下载 / 准备阶段的可展示错误（message 是给用户看的中文原文）。 */
export class LocalAsrDownloadError extends Error {
  readonly download: DownloadFailure

  constructor(download: DownloadFailure, options?: ErrorOptions) {
    super(describeDownloadFailure(download))
    this.name = 'LocalAsrDownloadError'
    this.download = download
    if (options !== undefined) this.cause = options.cause
  }
}

/** 把结构化失败翻译成一句给用户看的原因。 */
export function describeDownloadFailure(download: DownloadFailure): string {
  const name = download.resource
  switch (download.reason) {
    case 'http':
      return `下载 ${name} 失败：下载源返回 HTTP ${String(download.status ?? '?')}`
    case 'dns':
      return `下载 ${name} 失败：解析不到下载源域名（请检查网络或代理）`
    case 'timeout':
      return `下载 ${name} 失败：连接下载源超时（请检查网络或换一个下载源）`
    case 'network':
      return `下载 ${name} 失败：连不上下载源（请检查网络或代理）`
    case 'certificate':
      return `下载 ${name} 失败：下载源证书校验不通过（请检查系统时间或代理证书）`
    case 'storage':
      return `下载 ${name} 失败：磁盘空间不足或没有写入权限`
    case 'integrity':
      return `下载 ${name} 失败：文件大小或 SHA-256 校验不通过，已删除损坏的临时文件`
    default:
      return `下载 ${name} 失败`
  }
}
