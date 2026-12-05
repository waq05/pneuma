/**
 * PowerPoint 视图（.pptx）：`@aiden0z/pptx-renderer` 把 OOXML 包解析成演示模型，再逐页
 * 渲染进容器（文本、形状、表格、图片、图表）。
 *
 * 数据来自 dock 的 `fs-read`（`kind:'bytes'` + pptx 的 MIME，≤10MB 由宿主兜住）。
 * 解析库懒加载：只看 Markdown / PDF 的会话不会为它付下载成本。
 *
 * 安全：`externalMedia: 'block'` —— 演示文稿里指向外部地址的图片/音视频关系一律不解析，
 * 避免打开一份文件就对外发请求。渲染出来的链接同样拦下，不让界面被导航走。
 *
 * @module dsc-ui-shell/platform/pptx-view
 */
import { useEffect, useRef, useState, type JSX } from 'react'
import { createT } from '@dsc/ui-core'
import zh from '../locale/ui.zh.json'
import en from '../locale/ui.en.json'

/** 本包的取词器：语言由启动图的 `host.language` 决定（见 `@dsc/ui-core` 的 `createT`）。 */
const t = createT({ zh, en })

/** 放映区句柄的最小形状：只用到 `destroy`（其余能力留给以后加翻页/缩放）。 */
interface PptxViewerHandle {
  destroy: () => void
}

/** PowerPoint 视图：吃 fs-read 给的 base64，渲染成可滚动的幻灯片列表。 */
export function PptxView({ base64 }: { base64: string }): JSX.Element {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const [failed, setFailed] = useState('')
  const [ready, setReady] = useState(false)
  useEffect(() => {
    const host = hostRef.current
    if (host === null) return
    let on = true
    let viewer: PptxViewerHandle | null = null
    setFailed('')
    setReady(false)
    host.replaceChildren()
    const blockLinks = (event: MouseEvent): void => {
      if (event.target instanceof Element && event.target.closest('a[href]') !== null) event.preventDefault()
    }
    host.addEventListener('click', blockLinks)
    void (async () => {
      const { PptxViewer } = await import('@aiden0z/pptx-renderer/browser')
      const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0))
      const instance = new PptxViewer(host, {
        fitMode: 'contain',
        externalMedia: 'block',
        lazyMedia: true,
        onSlideError: () => undefined,
      })
      viewer = instance
      await instance.open(bytes, { renderMode: 'list', lazyMedia: true })
      if (on) setReady(true)
    })().catch((error: unknown) => {
      if (on) setFailed(error instanceof Error ? error.message : String(error))
    })
    return () => {
      on = false
      host.removeEventListener('click', blockLinks)
      viewer?.destroy()
    }
  }, [base64])
  if (failed !== '') return <div className="file-preview-empty">{t('primitives.pptx.failed', { message: failed })}</div>
  return (
    <div className="file-pptx">
      {!ready && <div className="file-preview-empty">{t('primitives.pptx.rendering')}</div>}
      <div ref={hostRef} className="file-pptx-body" />
    </div>
  )
}
