/**
 * 手机端的媒体卡：图片网格 + 视频播放器 + 加载失败兜底。
 *
 * 为什么遥控端要自己画：手机上跑的是插件壳（`ui-shell` 产物），壳里读图卡与预览页签都依赖
 * `dock`，而远程方法白名单**不开放 dock**（`src/packages/remote/index.ts` 的文件头写明）。
 * 媒体卡不碰 dock——它只把卡片数据里的同源地址（`/api/attachments/<sha>`）塞进 `<img>` /
 * `<video>`，宿主那条路由支持 Range，手机 Safari 拖视频进度条靠它。
 *
 * 三件事按件分流（与桌面壳的 `media-view.tsx` 同一套判据，判据本身在 `lib/media.ts`）：
 *  - `image/*` → 网格缩略图，点开全屏浮层（点遮罩 / 按 Esc 关）；
 *  - `video/mp4` / `video/webm` / `video/ogg` → `<video controls playsInline preload="metadata">`；
 *  - 浏览器播不了的容器（`video/quicktime` 等）→ 一张下载卡。黑屏播放器比直说「下载」更糟：
 *    读者会以为文件坏了。
 *
 * 加载失败也要有出路：附件可能被清理、网络可能断，这时给一句人话 + 下载链接，不留一个
 * 加载中的空框（手机上尤其明显：空白格会被当成「还在加载」一直等）。
 */
import { useEffect, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { formatBytes } from '../lib/attachments.js'
import {
  isImageMime,
  isPlayableVideoMime,
  shortMimeOf,
  type MediaItem,
  type MediaResult,
} from '../lib/media.js'

/** 媒体卡要画的东西：结果视图 + 两个「还没有内容」的分支判据。 */
export interface MediaCardProps {
  /** 结果视图（卡片数据认不出 / 还没回来时是 null）。 */
  result: MediaResult | null
  /** 这次调用是否还在跑（结果还没回来时画「生成中」）。 */
  running: boolean
  /** 卡片数据认不出时摊的结果原文（老会话只留了文本）。 */
  fallbackText: string
}

/** 一件生成物在失败集合里的键：同一个附件在同一张卡里只失败一次。 */
function itemKey(item: MediaItem): string {
  return `${item.sha}:${item.name}`
}

/**
 * 媒体卡本体。
 *
 * 钩子必须无条件先声明（React 的规矩），所以「生成中 / 失败 / 原文兜底」三个分支放在钩子之后。
 *
 * @param props 见 {@link MediaCardProps}
 */
export function MediaCard({ result, running, fallbackText }: MediaCardProps): ReactNode {
  /** 正在放大查看的那张图；null = 没开。 */
  const [zoom, setZoom] = useState<MediaItem | null>(null)
  /** 加载失败的那些件的键（图片 / 视频共用一张表）。 */
  const [failed, setFailed] = useState<ReadonlySet<string>>(() => new Set())

  if (result === null) {
    // 结果还没回来：只画一句「生成中」，不占位（生成可能要几十秒）。
    if (running) return <p className="media-note">生成中…</p>
    // 跑完了却没有可用的卡片数据：摊结果原文，不画空壳（原文字不丢）。
    if (fallbackText.trim() === '') return null
    return <pre className="media-raw">{fallbackText}</pre>
  }

  if (result.state === 'failed') {
    return <p className="media-note">{result.reason ?? '生成失败'}</p>
  }

  const markFailed = (item: MediaItem): void => {
    setFailed((previous) => {
      const key = itemKey(item)
      if (previous.has(key)) return previous
      const next = new Set(previous)
      next.add(key)
      return next
    })
  }

  return (
    <>
      <div className={result.kind === 'image' ? 'media-grid' : 'media-list'}>
        {result.items.map((item) => (
          <MediaItemView key={itemKey(item)} item={item} failed={failed.has(itemKey(item))} onFail={markFailed} onZoom={setZoom} />
        ))}
      </div>
      {zoom === null ? null : <MediaLightbox item={zoom} onClose={() => { setZoom(null) }} />}
    </>
  )
}

/**
 * 一件生成物：按它自己的 MIME 挑画法（不按 `kind` 硬套——同一张卡里混进一件播不了的
 * 视频时，逐件分流才不会把它画成一张破图）。
 */
function MediaItemView({
  item,
  failed,
  onFail,
  onZoom,
}: {
  item: MediaItem
  failed: boolean
  onFail(item: MediaItem): void
  onZoom(item: MediaItem): void
}): ReactNode {
  if (isImageMime(item.mime)) {
    if (failed) {
      return (
        <div className="media-fallback">
          <span className="media-note">图片加载失败</span>
          <a className="media-download" href={item.url} download={item.name}>
            下载原图
          </a>
        </div>
      )
    }
    return (
      <button
        type="button"
        className="media-thumb"
        title={item.name}
        aria-label={item.name}
        onClick={() => {
          onZoom(item)
        }}
      >
        {/* lazy：一屏里可能挂十几张生成物，手机流量和内存都不该在打开会话时一起付。 */}
        <img src={item.url} alt={item.name} loading="lazy" decoding="async" onError={() => { onFail(item) }} />
      </button>
    )
  }

  if (isPlayableVideoMime(item.mime)) {
    return (
      <figure className="media-video-card">
        {failed ? (
          <p className="media-note">视频加载失败，试试下载原文件。</p>
        ) : (
          <video
            className="media-video"
            src={item.url}
            controls
            playsInline
            preload="metadata"
            aria-label={item.name}
            onError={() => { onFail(item) }}
          />
        )}
        <figcaption className="media-caption">
          <span className="media-name" title={item.name}>
            {item.name}
          </span>
          <span className="media-meta">{`${shortMimeOf(item.mime)} · ${formatBytes(item.bytes)}`}</span>
        </figcaption>
        {failed ? (
          <a className="media-download" href={item.url} download={item.name}>
            下载视频
          </a>
        ) : null}
      </figure>
    )
  }

  // 浏览器播不了这个容器：一张下载卡，不装播放器（理由见文件头）。
  return (
    <a className="media-download" href={item.url} download={item.name} title={item.name}>
      <span className="media-name">{item.name}</span>
      <span className="media-meta">{`${shortMimeOf(item.mime)} · ${formatBytes(item.bytes)}`}</span>
    </a>
  )
}

/**
 * 全屏放大浮层。
 *
 * 挂到 `document.body`：工具卡自己有 `overflow: hidden`，浮层留在里面会被裁掉（与桌面壳的
 * `ImageLightbox` 同一个理由）。交互契约照它：**点任意处关（图与遮罩都算）+ Esc 关**，
 * 图片本身不拦事件。
 */
function MediaLightbox({ item, onClose }: { item: MediaItem; onClose(): void }): ReactNode {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [onClose])

  return createPortal(
    <div className="media-lightbox" role="dialog" aria-modal="true" aria-label="放大查看" onClick={onClose}>
      <img src={item.url} alt={item.name} />
    </div>,
    document.body,
  )
}
