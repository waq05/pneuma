/**
 * 媒体工具卡渲染体的渲染断言（ui 层）。
 *
 * 契约见 `media-model.spec.ts` 的文件头。这里钉的是**画法**，每条都对着一句设计口径：
 *
 * - 头行徽章：图片「2 张图 · PNG 128 KB」（多张时 MIME 取第一张）、视频「视频 · MP4 3.2 MB」；
 * - 图片卡：网格里的 `<img>` 用同源地址（不是 base64）、`alt` 是文件名；点缩略图开灯箱，Esc 关；
 * - 视频卡：`<video controls playsInline preload="metadata">`，src 就是卡片数据里的地址；
 * - 降级：浏览器播不了的容器（`video/quicktime`）画 `<a download>`，**不画**播不了的播放器；
 * - 失败态：画 reason，不画图 / 播放器；running 且没有结果时画「生成中」；
 * - 卡片数据认不出（模型已判 null）但结果原文在：摊原文，不交白卷。
 *
 * jsdom 不加载媒体、也不跑布局：这里只验 DOM 结构与属性，尺寸与真实解码归
 * `desktop/shots/_verify-media-cards.mjs`。
 *
 * @module dsc-ui-transcript/ui/tool-card/media-view.spec
 */
import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, expect, test } from 'vitest'
import type { ToolCallView } from '@dsc/ui'
import type { MediaItem, MediaResult } from './media-model.js'
import { MediaBadge, MediaBody } from './media-view.js'

afterEach(cleanup)

const SHA_A = '3f2a'.padEnd(64, '0')
const SHA_B = '9b1c'.padEnd(64, '1')
const IMAGE: MediaItem = {
  sha: SHA_A,
  url: `/api/attachments/${SHA_A}?name=cat.png`,
  mime: 'image/png',
  bytes: 131072,
  name: 'cat.png',
}
const IMAGE_B: MediaItem = {
  sha: SHA_B,
  url: `/api/attachments/${SHA_B}?name=dog.png`,
  mime: 'image/png',
  bytes: 131072,
  name: 'dog.png',
}
const VIDEO: MediaItem = {
  sha: SHA_B,
  url: `/api/attachments/${SHA_B}?name=wave.mp4`,
  mime: 'video/mp4',
  bytes: 3355443,
  name: 'wave.mp4',
}

/** 一条工具调用（渲染体只读 status 与 resultText）。 */
function callOf(status: ToolCallView['status'], resultText?: string): ToolCallView {
  return { callId: 'c1', name: 'generate_image', argsText: '{"prompt":"猫"}', status, ...(resultText === undefined ? {} : { resultText }) }
}

/** 一次成功的结果视图。 */
const okResult = (kind: 'image' | 'video', items: MediaItem[]): MediaResult => ({ kind, items, state: 'ok', reason: null })

/** 渲染展开体。 */
function body(result: MediaResult | null, status: ToolCallView['status'] = 'done', resultText?: string): ReturnType<typeof render> {
  return render(<MediaBody call={callOf(status, resultText)} result={result} />)
}

// ── 头行徽章 ─────────────────────────────────────────────────────────────────

test('图片徽章：张数 + 第一张的格式与体积', () => {
  const { container } = render(<MediaBadge result={okResult('image', [IMAGE, IMAGE_B])} />)
  expect(container.querySelector('.tc-media-badge')?.textContent).toBe('2 张图 · PNG 128 KB')
})

test('视频徽章：视频 + 格式与体积（不说条数）', () => {
  const { container } = render(<MediaBadge result={okResult('video', [VIDEO])} />)
  expect(container.querySelector('.tc-media-badge')?.textContent).toBe('视频 · MP4 3.2 MB')
})

test('失败态与「还没结果」→ 徽章什么都不画（不让读者以为生成了一个空文件）', () => {
  const failed = render(<MediaBadge result={{ kind: 'video', items: [], state: 'failed', reason: '超时' }} />)
  expect(failed.container.querySelector('.tc-media-badge')).toBeNull()
  failed.unmount()
  const none = render(<MediaBadge result={null} />)
  expect(none.container.querySelector('.tc-media-badge')).toBeNull()
})

// ── 图片卡：网格 + 灯箱 ──────────────────────────────────────────────────────

test('图片卡：每张一个缩略图，src 是同源地址（不是 base64）、alt 是文件名', () => {
  const { container } = body(okResult('image', [IMAGE, IMAGE_B]))
  const imgs = [...container.querySelectorAll('.tc-media-thumb img')] as HTMLImageElement[]
  expect(imgs).toHaveLength(2)
  expect(imgs[0]?.getAttribute('src')).toBe(IMAGE.url)
  expect(imgs[0]?.getAttribute('alt')).toBe('cat.png')
  expect(imgs[1]?.getAttribute('alt')).toBe('dog.png')
  // 反向钉：卡片只拿地址，绝不把字节塞进 src。
  expect(String(imgs[0]?.getAttribute('src') ?? '')).not.toContain('base64')
})

test('点缩略图开灯箱；Esc 关掉（与用户贴图同一个 ImageLightbox）', () => {
  const { container } = body(okResult('image', [IMAGE]))
  fireEvent.click(container.querySelector('.tc-media-thumb') as HTMLElement)
  const lightbox = document.querySelector('.img-lightbox')
  expect(lightbox).not.toBeNull()
  expect((lightbox?.querySelector('img') as HTMLImageElement).getAttribute('src')).toBe(IMAGE.url)
  fireEvent.keyDown(window, { key: 'Escape' })
  expect(document.querySelector('.img-lightbox')).toBeNull()
})

// ── 视频卡 ──────────────────────────────────────────────────────────────────

test('视频卡：<video controls playsInline preload="metadata">，src 是卡片数据里的地址', () => {
  const { container } = body(okResult('video', [VIDEO]))
  const video = container.querySelector('video') as HTMLVideoElement | null
  expect(video).not.toBeNull()
  expect(video?.getAttribute('src')).toBe(VIDEO.url)
  expect(video?.hasAttribute('controls')).toBe(true)
  expect(video?.hasAttribute('playsinline')).toBe(true)
  expect(video?.getAttribute('preload')).toBe('metadata')
  // 视频卡里不该同时冒出图片网格（两档不串）。
  expect(container.querySelector('.tc-media-thumb')).toBeNull()
})

// ── 降级：浏览器播不了的 MIME 画下载卡 ───────────────────────────────────────

test('播不了的容器（video/quicktime）→ <a download>，不画 <video>', () => {
  const { container } = body(okResult('video', [{ ...VIDEO, mime: 'video/quicktime', name: 'clip.mov' }]))
  expect(container.querySelector('video')).toBeNull()
  const link = container.querySelector('.tc-media-download') as HTMLAnchorElement | null
  expect(link).not.toBeNull()
  expect(link?.getAttribute('href')).toBe(VIDEO.url)
  expect(link?.getAttribute('download')).toBe('clip.mov')
})

test('图片族之外的 MIME（octet-stream）同样降级成下载卡', () => {
  const { container } = body(okResult('image', [{ ...IMAGE, mime: 'application/octet-stream', name: 'raw.bin' }]))
  expect(container.querySelector('img')).toBeNull()
  expect(container.querySelector('.tc-media-download')?.textContent).toContain('raw.bin')
})

// ── 失败态 / 生成中 / 认不出结果 ─────────────────────────────────────────────

test('失败态：画 reason，不画图也不画播放器', () => {
  const { container } = body({ kind: 'video', items: [], state: 'failed', reason: '超过 300 秒仍未完成' })
  expect(container.textContent).toContain('超过 300 秒仍未完成')
  expect(container.querySelector('img')).toBeNull()
  expect(container.querySelector('video')).toBeNull()
})

test('失败态没有 reason → 画一句「生成失败」（不编原因）', () => {
  const { container } = body({ kind: 'image', items: [], state: 'failed', reason: null })
  expect(container.querySelector('.tc-media-note')?.textContent).toBe('生成失败')
})

test('running 且结果还没到 → 画「生成中」', () => {
  for (const status of ['running', 'preparing'] as const) {
    const { container } = body(null, status)
    expect(container.textContent, status).toBe('生成中')
    container.remove()
  }
})

test('跑完却没有可用的卡片数据、结果原文在 → 摊原文（不交白卷）', () => {
  const { container } = body(null, 'done', '已生成 1 张图：1024×1024')
  expect(container.querySelector('.tc-media-raw')?.textContent).toBe('已生成 1 张图：1024×1024')
})
