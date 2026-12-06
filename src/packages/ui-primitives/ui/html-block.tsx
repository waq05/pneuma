/**
 * 正文里的 ```` ```html-viz ```` 围栏：模型写的单文件 HTML 关进沙箱**静态**渲染。
 *
 * 为什么只认 `html-viz`、不认 `html`：会话里贴一段 HTML 代码是常事，把它自动跑起来等于
 * 「看一眼示例 = 执行一次脚本」。只认这个专用围栏名，模型想让人看的时候才写它。
 *
 * 隔离做法（三层）：
 *
 *   1. **Blob URL**：文档在内存里拼好再交给 iframe，不发请求、不落盘、不占附件仓库；
 *   2. **`sandbox=""`**：脚本、表单、弹窗、同源权全关——最严的那一档。能交互的只剩
 *      HTML/CSS 自带的声明式行为（`<details>`、`:hover`、CSS 动画）；
 *   3. **文档自己的 CSP**（`buildDocument` 写进 `<head>`）：`script-src 'none'`、
 *      `connect-src 'none'`、`img-src` 只留 data/blob、`form-action` / `base-uri` /
 *      `frame-src` 全关。
 *
 * 为什么这一版不允许脚本：srcdoc / blob: / data: 三种子文档都会**继承父页面 CSP**
 * （父页面是 `script-src 'self'`，实测三种方式下内联脚本全部不执行）；要真交互就得让
 * 子文档走独立路由、由响应头给它自己的策略，那要动本机与远程两套服务端鉴权，留到下一批。
 * 当前边界写清楚：**声明式交互可用，命令式脚本不可用**。
 *
 * 壳文档那边只需要 `frame-src 'self' blob:`（`core/ui-server.ts` 的
 * `UI_CONTENT_SECURITY_POLICY`），手机远控服的是同一份策略。
 *
 * 体积上限：256 KB（原文，不是编码后）。超了不渲染，把源码铺出来——一段 2 MB 的页面
 * 塞进 iframe 只会让整条会话卡住。
 *
 * @module dsc-ui-shell/ui-primitives/html-block
 */
import { useEffect, useState, type JSX } from 'react'
import { createT } from '@dsc/ui-core'
import { buildDocument } from './html-doc'
import zh from '../locale/ui.zh.json'
import en from '../locale/ui.en.json'

/** 本包的取词器：语言由启动图的 `host.language` 决定（见 `@dsc/ui-core` 的 `createT`）。 */
const t = createT({ zh, en })

/** 原文上限（字符数）：超了只铺源码。 */
const MAX_FRAGMENT_CHARS = 256 * 1024

/** 等这段 HTML 停顿多久再渲染（毫秒）：流式中的半截文档跑起来会闪。 */
const SETTLE_MS = 350

/** 卡片默认高度与放大后的高度（像素）。 */
const FRAME_HEIGHT = 420
const FRAME_HEIGHT_EXPANDED = 760

/**
 * 子文档的包装与 CSP 在 `html-doc.ts`（零依赖纯函数，探针直接载入它跑真代码）。
 * 这里只负责生命周期、体积上限与界面。
 */

/**
 * 一个 `html-viz` 围栏。
 *
 * @param code - 围栏内容（模型写的单文件 HTML）
 */
export function HtmlBlock({ code }: { code: string }): JSX.Element {
  const [settled, setSettled] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [showSource, setShowSource] = useState(false)
  const [url, setUrl] = useState<string | null>(null)
  const tooLarge = code.length > MAX_FRAGMENT_CHARS

  // 停顿后再渲染：流式中的半截文档每 30ms 变一次，跑起来会闪、还会报一堆脚本错。
  useEffect(() => {
    setSettled(false)
    if (tooLarge) return
    const timer = window.setTimeout(() => setSettled(true), SETTLE_MS)
    return () => {
      window.clearTimeout(timer)
    }
  }, [code, tooLarge])

  // Blob 生命周期跟着这份文档走：换内容就建新的，卸载就回收（不回收等于一直占着内存）。
  useEffect(() => {
    if (!settled || tooLarge || typeof URL.createObjectURL !== 'function') return
    const next = URL.createObjectURL(new Blob([buildDocument(code)], { type: 'text/html' }))
    setUrl(next)
    return () => {
      URL.revokeObjectURL(next)
    }
  }, [code, settled, tooLarge])

  const sourceVisible = showSource || tooLarge || url === null

  return (
    <div className="md-htmlviz">
      <div className="md-htmlviz-head">
        <span className="md-htmlviz-title" title={t('primitives.htmlViz.staticHint')}>
          {t('primitives.htmlViz.title')}
        </span>
        <span className="md-htmlviz-acts">
          <button
            type="button"
            className="md-htmlviz-toggle"
            aria-pressed={expanded}
            onClick={() => setExpanded((on) => !on)}
            disabled={url === null}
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
        <p className="md-htmlviz-note">{t('primitives.htmlViz.tooLarge', { max: MAX_FRAGMENT_CHARS / 1024 })}</p>
      ) : url === null ? (
        <p className="md-htmlviz-note">{t('primitives.htmlViz.pending')}</p>
      ) : (
        <iframe
          className="md-htmlviz-frame"
          title={t('primitives.htmlViz.title')}
          // 空 sandbox = 最严：脚本、表单、弹窗、同源权全关。能交互的只剩 HTML/CSS
          // 自带的声明式行为（details、:hover、CSS 动画）——这正是本批交付的边界。
          sandbox=""
          src={url}
          style={{ height: expanded ? FRAME_HEIGHT_EXPANDED : FRAME_HEIGHT }}
        />
      )}
      {sourceVisible ? <pre className="md-htmlviz-source">{code}</pre> : null}
    </div>
  )
}
