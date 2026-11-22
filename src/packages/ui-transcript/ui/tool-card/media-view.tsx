/**
 * 媒体工具卡的渲染体（图像 / 视频生成）：头行一枚徽章（`2 张图 · PNG 128 KB` / `视频 · MP4 3.2 MB`），
 * 展开体按 MIME 分三种画法。
 *
 * 为什么字节不进卡片：生成物是宿主附件仓库里的对象，卡片只拿同源地址
 * （`/api/attachments/<sha>?name=…`）。`<img src>` / `<video src>` 直接吃这条路由，视频拖进度条
 * 走它的 Range 支持（`core/ui-server.ts` 的 `parseRange`）；把 base64 塞进界面契约等于每次会话
 * 快照都驮着几 MB（`read-image-model.ts` 的文件头记过同一笔账）。
 *
 * 三种画法按**每件生成物的 MIME** 分，不按 `kind` 硬套：
 *  - `image/*` → 网格里的缩略图，点开用现成的 {@link ImageLightbox}（Esc / 点遮罩关）；
 *  - `video/mp4` / `video/webm` / `video/ogg` → `<video controls playsInline preload="metadata">`；
 *  - 其余（`video/quicktime`、`application/octet-stream`…）→ 一张下载卡。浏览器播不了的容器
 *    给一个黑屏播放器，比直说「下载」更糟：读者会以为文件坏了。
 *
 * 三种「还没有内容」也分开画，不共用同一句占位（与 read / web 卡同一套取舍）：
 *  - 生成中（`call.status` 是 running / preparing）→ 一句「生成中」；
 *  - 生成失败（卡片数据带 `state: 'failed'`）→ 宿主给的 reason（没给就说「生成失败」，不编原因）；
 *  - 跑完了却没有可用的卡片数据（形状坏了 / 老会话）→ 摊**结果原文**，绝不画空壳。
 *
 * @module dsc-ui-shell/plugins/transcript/tool-card/media-view
 */
import { useState, type ReactNode } from 'react'
import { createT, type ToolCallView } from '@dsc/ui'
// 体积读数与贴图放大浮层与文件树、预览面板、输入区附件同一份实现。
import { formatBytes, ImageLightbox } from '@dsc/ui-primitives'
import { isImageMime, isPlayableVideoMime, shortMimeOf, type MediaItem, type MediaResult } from './media-model'
// 本包自己的中英对照：`locale/ui.zh.json` 是语义真源（中文原文），`ui.en.json` 是译本。
import zh from '../../locale/ui.zh.json'
import en from '../../locale/ui.en.json'

/** 本包的取词器：语言由启动图的 `host.language` 决定（见 `@dsc/ui` 的 `createT`）。 */
const t = createT({ zh, en })

/**
 * 头行那枚徽章。
 *
 * 图片报「几张 + 第一张的格式与体积」：多张图共用一次生成请求时，格式与体积差不了多少，
 * 逐张报成一串只会把头行撑爆（MIME 取第一张是设计文档写死的口径）。视频报「视频 + 格式与
 * 体积」——一次生成只有一个视频，条数是废话。
 *
 * 失败态与「还没结果」**什么都不画**：状态列已经说了失败，徽章再报一个「0 张图」只会让人
 * 以为生成出了一个空文件。
 *
 * @param result 结果视图（还没落地 / 形状认不出时是 null）
 */
export function MediaBadge({ result }: { result: MediaResult | null }): ReactNode {
  if (result === null || result.state === 'failed') return null
  const first = result.items[0]
  if (first === undefined) return null
  const mime = shortMimeOf(first.mime)
  const size = formatBytes(first.bytes)
  if (result.kind === 'image') {
    return (
      <span className="tc-media-badge">
        {t('transcript.tool.mediaImageBadge', { count: result.items.length, mime, size })}
      </span>
    )
  }
  return (
    <span className="tc-media-badge">{t('transcript.tool.mediaVideoBadge', { mime, size })}</span>
  )
}

/**
 * 媒体卡的展开体。
 *
 * @param call 这条工具调用（只读 `status` 与结果原文：还在跑时给一句占位，认不出结果时摊原文）
 * @param result 结果视图（还没落地 / 形状认不出时是 null）
 */
export function MediaBody({ call, result }: { call: ToolCallView; result: MediaResult | null }): ReactNode {
  /** 正在放大查看的那张图（点了缩略图才有值，Esc / 点遮罩关）。 */
  const [zoom, setZoom] = useState<MediaItem | null>(null)

  if (result === null) {
    // 生成中：宿主把结果交回来之前，卡片只知道「这一次调用还活着」。
    if (call.status === 'running' || call.status === 'preparing') {
      return (
        <div className="tc-media">
          <p className="tc-media-note">{t('transcript.tool.mediaGenerating')}</p>
        </div>
      )
    }
    /*
     * 跑完了却没有可用的卡片数据（形状不合格、老会话只留了文本）：摊**原文**，不画空壳。
     * 为什么不能就地 return null：这张卡是靠卡片数据认领的，展开体再交白卷，读者看到的就是
     * 「点开之后什么都没有」——比通用卡还糟（通用卡至少把结果摊着）。原文就在 `call.resultText` 上。
     */
    const raw = typeof call.resultText === 'string' ? call.resultText : ''
    if (raw.trim() === '') return null
    return (
      <div className="tc-media">
        <pre className="tc-media-raw">{raw}</pre>
      </div>
    )
  }

  if (result.state === 'failed') {
    return (
      <div className="tc-media">
        <p className="tc-media-note">{result.reason ?? t('transcript.tool.mediaFailed')}</p>
      </div>
    )
  }

  return (
    <>
      <div className="tc-media">
        <div className={result.kind === 'image' ? 'tc-media-grid' : 'tc-media-list'}>
          {result.items.map((item) => (
            <MediaItemView key={`${item.sha}:${item.name}`} item={item} onZoom={setZoom} />
          ))}
        </div>
      </div>
      {zoom === null ? null : (
        <ImageLightbox src={zoom.url} alt={zoom.name} onClose={() => { setZoom(null) }} />
      )}
    </>
  )
}

/**
 * 一件生成物：按它自己的 MIME 挑三种画法之一（判据见模块头）。
 *
 * @param item 生成物（地址、类型、体积、名字）
 * @param onZoom 点缩略图时交给父组件的开灯箱回调
 */
function MediaItemView({ item, onZoom }: { item: MediaItem; onZoom(item: MediaItem): void }): ReactNode {
  if (isImageMime(item.mime)) {
    return (
      <button
        type="button"
        className="tc-media-thumb"
        title={item.name}
        aria-label={item.name}
        onClick={() => {
          onZoom(item)
        }}
      >
        <img src={item.url} alt={item.name} />
      </button>
    )
  }
  if (isPlayableVideoMime(item.mime)) {
    return (
      <figure className="tc-media-video-card" data-media-kind="video">
        <video
          className="tc-media-video"
          src={item.url}
          controls
          playsInline
          preload="metadata"
          aria-label={item.name}
        />
        <figcaption className="tc-media-caption">
          <span className="tc-media-name" title={item.name}>
            {item.name}
          </span>
          <span className="tc-media-meta">{`${shortMimeOf(item.mime)} · ${formatBytes(item.bytes)}`}</span>
        </figcaption>
      </figure>
    )
  }
  // 浏览器播不了这个容器：一张下载卡，不装播放器（理由见模块头）。
  return (
    <a className="tc-media-download" href={item.url} download={item.name} title={item.name}>
      <span className="tc-media-name">{item.name}</span>
      <span className="tc-media-meta">{`${shortMimeOf(item.mime)} · ${formatBytes(item.bytes)}`}</span>
    </a>
  )
}
