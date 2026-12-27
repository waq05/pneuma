/**
 * HTML 可视化卡的文档存储：把模型写的 HTML 暂存在内存里，给它一个真实地址。
 *
 * 为什么要一个地址：`srcdoc` / `blob:` / `data:` 三种子文档都会继承父页面的 CSP
 * （`script-src 'self'`），模型写的脚本一律不执行。只有「普通 HTTP 文档」的 CSP 由
 * 自己的响应头决定，所以要让交互跑起来，子文档必须走一个真实 URL。
 *
 * 为什么放内存：内容是「这一次会话要看的图」，不是用户的文件。进程退出就该没有；
 * 落盘还要决定清理策略、隐私边界和磁盘配额，都是白来的复杂度。
 *
 * 这里只管存取与淘汰，不碰 http（路由在 `viz-route.ts`）。
 *
 * @module dsc/core/viz-store
 */

import { randomBytes } from 'node:crypto'

/** 单份 HTML 上限：256KB。超过这个数的「图」已经是应用而不是示意图。 */
export const VIZ_MAX_BYTES = 256 * 1024

/** 内存里最多留几份。超了删最旧的（按写入时间）。 */
export const VIZ_MAX_DOCS = 32

/** 一份文档活多久：30 分钟。刷新页面会重新 POST，不需要更久。 */
export const VIZ_TTL_MS = 30 * 60 * 1000

/**
 * 子文档自己的 CSP。
 *
 * 与父页面（`script-src 'self'`）的关键差别是 `script-src 'unsafe-inline'`：这正是
 * 「允许模型写的内联脚本跑」的那一条。其余全部收紧，替代掉沙箱放开脚本带来的风险：
 *
 * - `sandbox allow-scripts`：**顶层打开也生效**（iframe 的 sandbox 属性只管被嵌的那种）。
 *   有人把文档地址直接粘进新标签页时，它仍然是不透明源——读不到同源 localStorage，
 *   也就无法把读到的内容拼进地址带走；
 * - `connect-src 'none'`：fetch / XHR / WebSocket 全禁，脚本发不出任何网络请求；
 * - `img-src` 只留 `data:` / `blob:`：不能拿图片 URL 把数据带出去；
 * - `form-action 'none'`：不能提交表单外发；
 * - `base-uri 'none'`：不能改 `<base>` 把相对地址指向别处；
 * - `frame-src 'none'`：不能再嵌一层；
 * - `script-src` 没给 `'self'`：`<script src>` 也加载不了，只认内联。
 *
 * 与此配套，iframe 也带 `sandbox="allow-scripts"`（**不给** `allow-same-origin`）：
 * 两层叠起来，无论文档是被嵌还是被顶层打开，都拿不到父页面或同源存储。
 */
export const VIZ_DOCUMENT_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src data: blob:",
  "font-src data:",
  "media-src data: blob:",
  "connect-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
  "frame-src 'none'",
  "sandbox allow-scripts",
].join('; ')

/** 存进去的一份文档。 */
interface StoredDocument {
  html: string
  /** 写入时刻（毫秒），用来判过期与淘汰。 */
  at: number
}

/** 存取接口。两个服务（本机、远程）各持一个实例。 */
export interface VizStore {
  /** 存一份 HTML，返回它的 token。超上限抛错（调用方回 413）。 */
  put(html: string): string
  /** 取一份 HTML；不存在或已过期返回 null。 */
  get(token: string): string | null
  /** 当前份数（探针用）。 */
  size(): number
}

/** 造一个内存文档库。`now` 可注入，测试里不用等真实时间。 */
export function createVizStore(
  options: { maxDocs?: number; ttlMs?: number; now?: () => number } = {},
): VizStore {
  const maxDocs = options.maxDocs ?? VIZ_MAX_DOCS
  const ttlMs = options.ttlMs ?? VIZ_TTL_MS
  const now = options.now ?? Date.now
  const documents = new Map<string, StoredDocument>()

  /** 删掉过期的。put 前调一次就够：get 自己也会判过期。 */
  const sweep = (): void => {
    const cutoff = now() - ttlMs
    for (const [token, document] of documents) {
      if (document.at <= cutoff) documents.delete(token)
    }
  }

  return {
    put(html: string): string {
      const bytes = Buffer.byteLength(html, 'utf8')
      if (bytes > VIZ_MAX_BYTES) {
        throw new Error(`HTML 超过上限（${String(bytes)} > ${String(VIZ_MAX_BYTES)} 字节）`)
      }
      if (html.trim().length === 0) throw new Error('HTML 内容是空的')
      sweep()
      // 满了删最旧的：图是「最近要看的那几张」，旧的自然让位。
      while (documents.size >= maxDocs) {
        const oldest = [...documents.entries()].reduce<[string, StoredDocument] | null>(
          (best, entry) => (best === null || entry[1].at < best[1].at ? entry : best),
          null,
        )
        if (oldest === null) break
        documents.delete(oldest[0])
      }
      const token = randomBytes(18).toString('base64url')
      documents.set(token, { html, at: now() })
      return token
    },
    get(token: string): string | null {
      const document = documents.get(token)
      if (document === undefined) return null
      if (document.at <= now() - ttlMs) {
        documents.delete(token)
        return null
      }
      return document.html
    },
    size(): number {
      return documents.size
    },
  }
}
