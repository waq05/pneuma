/**
 * 正文里的 ```` ```html-viz ```` 围栏：模型写的单文件 HTML 关进沙箱渲染。
 *
 * 为什么只认 `html-viz`、不认 `html`：会话里贴一段 HTML 代码是常事，把它自动跑起来等于
 * 「看一眼示例 = 执行一次脚本」。只认这个专用围栏名，模型想让人看的时候才写它。
 *
 * ## 两条路，先试交互再退静态
 *
 * 1. **交互**：把文档 POST 到 `/api/viz`，拿回一个真实地址 `/api/viz/<token>`，iframe 用它。
 *    普通 HTTP 文档的 CSP 由响应头决定、不继承父页面，所以模型写的内联脚本能跑。
 *    iframe 用 `sandbox="allow-scripts"`——**不给** `allow-same-origin`，文档因此落在不透明源里：
 *    拿不到父页面的 DOM、Cookie、localStorage；文档自己的 CSP 再挡住全部对外通道
 *    （`connect-src 'none'`、`img-src data: blob:`、`form-action 'none'`）。
 * 2. **静态**：上传不可用时退回 Blob URL + `sandbox=""`。此时文档走的是被父 CSP 覆盖的那条
 *    路，脚本本来也跑不起来，能用的只是 CSS / `<details>` / `:hover` 这些声明式交互。
 *
 * 为什么不再用 `srcdoc`：`srcdoc` / `blob:` / `data:` 三种子文档都继承父页面 CSP
 * （父页面是 `script-src 'self'`），内联脚本一律不执行——这是上一版的实测结论，也是本版
 * 改走独立路由的原因。
 *
 * 壳文档那边要允许 `frame-src 'self' blob:`（`core/ui-server.ts` 的
 * `UI_CONTENT_SECURITY_POLICY`），手机远控服的是同一份策略。
 *
 * 体积上限：256 KB（原文，不是编码后）。超了不渲染，把源码铺出来——一段 2 MB 的页面
 * 塞进 iframe 只会让整条会话卡住。
 *
 * @module dsc-ui-shell/ui-primitives/html-block
 */
import { useEffect, useMemo, useState, type JSX } from 'react'
import { createT } from '@dsc/ui-core'
import { buildDocument } from './html-doc'
import zh from '../locale/ui.zh.json'
import en from '../locale/ui.en.json'

/** 本包的取词器：语言由启动图的 `host.language` 决定（见 `@dsc/ui-core` 的 `createT`）。 */
const t = createT({ zh, en })

/** 原文上限（UTF-8 字节数）：超了只铺源码。 */
const MAX_FRAGMENT_BYTES = 256 * 1024

/**
 * 包壳与 JSON 外壳的余量：客户端量的是围栏原文，服务端量的是「包好文档、再套 JSON」之后
 * 的字节。留 4KB 收口，避免贴边时客户端以为没超、服务端回 413，交互能力静默退回静态。
 */
const DOCUMENT_OVERHEAD_BYTES = 4096

/** 等这段 HTML 停顿多久再渲染（毫秒）：流式中的半截文档跑起来会闪。 */
const SETTLE_MS = 350

/** 卡片默认高度与放大后的高度（像素）。 */
const FRAME_HEIGHT = 420
const FRAME_HEIGHT_EXPANDED = 760

/** 交互文档的存取地址（与 `core/viz-route.ts` 的 `VIZ_PATH` 一致）。 */
const VIZ_ENDPOINT = '/api/viz'

/** iframe 的来源：`live` 表示走了独立地址、允许脚本；`static` 表示 Blob 兜底。 */
interface Frame {
  url: string
  live: boolean
}

/**
 * UTF-8 字节数。
 *
 * 为什么不用 `code.length`：那是 UTF-16 码元数，一段中文页面按字符算只有按字节算的四成，
 * 客户端以为没超、服务端按字节拒掉（413），于是交互能力静默退回静态——用户只看到提示语变了。
 */
function byteLength(text: string): number {
  return typeof TextEncoder === 'function' ? new TextEncoder().encode(text).length : text.length
}

/**
 * 把文档交给宿主换一个真实地址；用不了（离线、旧宿主、TUI 之外没有服务）就返回 null。
 *
 * 不抛异常：这条路失败是**正常分支**，调用方据此退回 Blob 静态渲染。
 */
async function uploadDocument(code: string): Promise<string | null> {
  if (typeof fetch !== 'function') return null
  try {
    const response = await fetch(VIZ_ENDPOINT, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ html: buildDocument(code, { scripts: true }) }),
    })
    if (!response.ok) return null
    const payload: unknown = await response.json()
    if (typeof payload !== 'object' || payload === null) return null
    const record = payload as Record<string, unknown>
    if (record['ok'] !== true || typeof record['url'] !== 'string') return null
    return record['url']
  } catch {
    return null
  }
}

/**
 * 一个 `html-viz` 围栏。
 *
 * 停顿、上传、兜底都在**同一个** effect 里：拆成两个的话，`code` 变化时上一轮的
 * `settled=true` 还在，会先按旧状态发一次请求、再被清掉——流式长文档会重复落库，
 * 还可能把别的卡片挤出 32 份的容量。
 *
 * @param code - 围栏内容（模型写的单文件 HTML）
 */
export function HtmlBlock({ code, streaming = false }: { code: string; streaming?: boolean }): JSX.Element {
  const [expanded, setExpanded] = useState(false)
  const [showSource, setShowSource] = useState(false)
  const [rawFrame, setFrame] = useState<Frame | null>(null)
  // 粗筛：UTF-8 最坏 3 字节/码元，码元数 ×3 都没超就一定不超——流式里每来一段就全量
  // 编码一次是 O(n²)，大文档会明显卡。
  const fragmentBytes = useMemo(() => {
    if (code.length * 3 <= MAX_FRAGMENT_BYTES - DOCUMENT_OVERHEAD_BYTES) return 0
    return byteLength(code)
  }, [code])
  const tooLarge = fragmentBytes > MAX_FRAGMENT_BYTES - DOCUMENT_OVERHEAD_BYTES

  useEffect(() => {
    // 换内容就先把旧图撤掉：留着上一个 iframe 会让人以为新内容已经画好了。
    setFrame(null)
    // 流式中（F-48 B2-8）：未定稿的 HTML 停顿 350ms 不代表写完了——上传半截文档 / 建 Blob
    // 挂 iframe 会在 delta 到来后再清掉重来。流式期间不传、不挂 iframe，只显示 pending/源码。
    if (streaming || tooLarge) return undefined
    let cancelled = false
    let blobUrl: string | null = null
    const timer = window.setTimeout(() => {
      void (async () => {
        const liveUrl = await uploadDocument(code)
        if (cancelled) return
        if (liveUrl !== null) {
          setFrame({ url: liveUrl, live: true })
          return
        }
        if (typeof URL.createObjectURL !== 'function') return
        blobUrl = URL.createObjectURL(new Blob([buildDocument(code)], { type: 'text/html' }))
        setFrame({ url: blobUrl, live: false })
      })()
    }, SETTLE_MS)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
      if (blobUrl !== null) URL.revokeObjectURL(blobUrl)
    }
  }, [code, tooLarge, streaming])

  // 流式期间即便 frame 状态还残留上一帧，也不挂 iframe（effect 下一拍才清）。
  const frame = streaming ? null : rawFrame
  const sourceVisible = showSource || tooLarge || frame === null
  const hint = frame?.live === true ? t('primitives.htmlViz.liveHint') : t('primitives.htmlViz.staticHint')

  return (
    <div className="md-htmlviz">
      <div className="md-htmlviz-head">
        <span className="md-htmlviz-title" title={hint}>
          {t('primitives.htmlViz.title')}
        </span>
        <span className="md-htmlviz-acts">
          <button
            type="button"
            className="md-htmlviz-toggle"
            aria-pressed={expanded}
            onClick={() => setExpanded((on) => !on)}
            disabled={frame === null}
          >
            {expanded ? t('primitives.htmlViz.collapse') : t('primitives.htmlViz.expand')}
          </button>
          <button
            type="button"
            className="md-htmlviz-toggle"
            aria-pressed={showSource}
            onClick={() => setShowSource((on) => !on)}
          >
            {showSource ? t('primitives.htmlViz.hideSource') : t('primitives.htmlViz.showSource')}
          </button>
        </span>
      </div>
      {tooLarge ? (
        <p className="md-htmlviz-note">{t('primitives.htmlViz.tooLarge', { max: MAX_FRAGMENT_BYTES / 1024 })}</p>
      ) : frame === null ? (
        <p className="md-htmlviz-note">{t('primitives.htmlViz.pending')}</p>
      ) : (
        <iframe
          className="md-htmlviz-frame"
          title={t('primitives.htmlViz.title')}
          // 交互模式只放开脚本；静态模式（Blob 兜底）沿用最严的空 sandbox。
          sandbox={frame.live ? 'allow-scripts' : ''}
          src={frame.url}
          style={{ height: expanded ? FRAME_HEIGHT_EXPANDED : FRAME_HEIGHT }}
        />
      )}
      {sourceVisible ? <pre className="md-htmlviz-source">{code}</pre> : null}
    </div>
  )
}
