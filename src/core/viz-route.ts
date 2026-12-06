/**
 * HTML 可视化卡的服务端路由：`POST /api/viz` 存一份，`GET /api/viz/<token>` 取回。
 *
 * 两个服务器（本机 `core/ui-server.ts`、远程 `plugins/remote/routes.ts`）都挂这一份，
 * 各自只负责鉴权那一层——本机靠会话 Cookie，远程靠设备凭据；路由本身两处一模一样。
 *
 * 取回时给的是**它自己的 CSP**（`VIZ_DOCUMENT_CSP`），不是父页面的那份。这是整个
 * 可执行 HTML 卡能成立的前提：普通 HTTP 文档不继承父页面策略，`script-src
 * 'unsafe-inline'` 因此生效，而父页面仍然是 `script-src 'self'`。
 *
 * @module dsc/core/viz-route
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { isRecord } from './records.js'
import { readBodyBytes, sendJson, sendText } from './web-http.js'
import { VIZ_DOCUMENT_CSP, VIZ_MAX_BYTES, VIZ_TTL_MS, type VizStore } from './viz-store.js'

/** 路由前缀。存是 `POST /api/viz`，取是 `GET /api/viz/<token>`。 */
export const VIZ_PATH = '/api/viz'

/** JSON 外壳（`{"html":"…"}`）的额外字节余量。 */
const VIZ_BODY_OVERHEAD = 4096

/** 本路由的两个处理函数。 */
export interface VizRoute {
  /** 这个 pathname 归不归本路由管。 */
  matches(pathname: string): boolean
  /** 存一份：body 是 `{html}`，回 `{ok, url}`。 */
  handlePost(req: IncomingMessage, res: ServerResponse): Promise<void>
  /** 取一份：token 来自路径。 */
  handleGet(res: ServerResponse, token: string, method: string): void
}

/** 造一份路由。store 由调用方持有（每台服务器一个）。 */
export function createVizRoute(store: VizStore): VizRoute {
  return {
    matches(pathname: string): boolean {
      return pathname === VIZ_PATH || pathname.startsWith(`${VIZ_PATH}/`)
    },

    async handlePost(req: IncomingMessage, res: ServerResponse): Promise<void> {
      let raw: Buffer
      try {
        raw = await readBodyBytes(req, VIZ_MAX_BYTES + VIZ_BODY_OVERHEAD)
      } catch (error) {
        sendJson(res, 413, {
          ok: false,
          error: error instanceof Error ? error.message : '请求体过大',
        })
        return
      }
      let payload: unknown
      try {
        payload = JSON.parse(raw.toString('utf8'))
      } catch {
        sendJson(res, 400, { ok: false, error: '请求体不是 JSON' })
        return
      }
      const html = isRecord(payload) && typeof payload['html'] === 'string' ? payload['html'] : null
      if (html === null) {
        sendJson(res, 400, { ok: false, error: '请求体里要带 {html: string}' })
        return
      }
      try {
        const token = store.put(html)
        sendJson(res, 200, { ok: true, url: `${VIZ_PATH}/${token}`, expiresInMs: VIZ_TTL_MS })
      } catch (error) {
        // 唯一的失败原因就是超上限（或空内容），两者都是客户端问题。
        sendJson(res, 413, {
          ok: false,
          error: error instanceof Error ? error.message : '内容超限',
        })
      }
    },

    handleGet(res: ServerResponse, token: string, method: string): void {
      const html = store.get(token)
      if (html === null) {
        sendText(res, 404, '没有这份可视化文档（可能已过期，刷新页面会重新生成）')
        return
      }
      const body = Buffer.from(html, 'utf8')
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-length': String(body.length),
        // 子文档自己的策略：允许内联脚本，其余全关（理由见 viz-store.ts）。
        'content-security-policy': VIZ_DOCUMENT_CSP,
        'x-content-type-options': 'nosniff',
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
      })
      res.end(method === 'HEAD' ? undefined : body)
    },
  }
}
