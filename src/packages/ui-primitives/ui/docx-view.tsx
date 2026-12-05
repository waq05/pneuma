/**
 * Word 视图（.docx）：`docx-preview` 把 OOXML 包渲染成 DOM（页、段落、表格、图片）。
 *
 * 数据来自 dock 的 `fs-read`（`kind:'bytes'` + docx 的 MIME，≤10MB 由宿主兜住），
 * 这里只吃 base64。解析库是懒加载的独立 chunk：不打开 Word 文件就不下载它。
 *
 * 与 `PdfView` 的差异：PDF 走 canvas 逐页截图，Word 走 DOM 直排——所以正文可以选中、
 * 可以复制，代价是样式以 docx-preview 的实现为准（分页线、页眉页脚是近似还原）。
 *
 * 安全：渲染出来的 `<a>` 一律拦下，不让文档里的链接把整个界面导航走；外链交给用户的
 * 浏览器自己开（宿主没有把「系统打开网址」这条桥暴露给预览层，所以这里只做拦截）。
 *
 * @module dsc-ui-shell/platform/docx-view
 */
import { useEffect, useRef, useState, type JSX } from 'react'
import { createT } from '@dsc/ui-core'
// 本包自己的中英对照：`locale/ui.zh.json` 是语义真源（中文原文），`ui.en.json` 是译本。
import zh from '../locale/ui.zh.json'
import en from '../locale/ui.en.json'

/** 本包的取词器：语言由启动图的 `host.language` 决定（见 `@dsc/ui-core` 的 `createT`）。 */
const t = createT({ zh, en })

/** Word 视图：吃 fs-read 给的 base64，渲染成可滚动的文档页。 */
export function DocxView({ base64 }: { base64: string }): JSX.Element {
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const styleRef = useRef<HTMLDivElement | null>(null)
  const [failed, setFailed] = useState('')
  const [ready, setReady] = useState(false)
  useEffect(() => {
    const body = bodyRef.current
    const styleHost = styleRef.current
    if (body === null || styleHost === null) return
    let on = true
    setFailed('')
    setReady(false)
    body.replaceChildren()
    styleHost.replaceChildren()
    // 文档里的链接不许把界面导航走：一律拦下，避免预览页变成任意网页的入口。
    const blockLinks = (event: MouseEvent): void => {
      if (event.target instanceof Element && event.target.closest('a[href]') !== null) event.preventDefault()
    }
    body.addEventListener('click', blockLinks)
    void (async () => {
      const { renderAsync } = await import('docx-preview')
      const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0))
      await renderAsync(bytes, body, styleHost, {
        className: 'dsc-docx',
        inWrapper: true,
        breakPages: true,
        ignoreLastRenderedPageBreak: true,
        renderHeaders: true,
        renderFooters: true,
        renderFootnotes: true,
        renderEndnotes: true,
      })
      if (on) setReady(true)
    })().catch((error: unknown) => {
      if (on) setFailed(error instanceof Error ? error.message : String(error))
    })
    return () => {
      on = false
      body.removeEventListener('click', blockLinks)
    }
  }, [base64])
  if (failed !== '') return <div className="file-preview-empty">{t('primitives.docx.failed', { message: failed })}</div>
  return (
    <div className="file-docx">
      <div ref={styleRef} className="file-docx-style" />
      {!ready && <div className="file-preview-empty">{t('primitives.docx.rendering')}</div>}
      <div ref={bodyRef} className="file-docx-body" />
    </div>
  )
}
