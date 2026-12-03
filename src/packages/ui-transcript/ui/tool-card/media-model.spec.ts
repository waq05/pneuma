/**
 * 媒体工具卡的判据与卡片数据解析（ui 层）。
 *
 * 契约（与媒体生成功能包逐字一致，见 `docs/media-gen-plan.md` §3.2）：
 *
 * ```
 * presentation.call   = { card: 'media', kind: 'image' | 'video', prompt?, model?, provider? }
 * presentation.result = { card: 'media', kind: 'image' | 'video',
 *                         items: [{ sha, url, mime, bytes, name }], state?: 'failed', reason?: string }
 * ```
 *
 * 这里钉四类行为：认卡（只有 `card: 'media'` 才算）、坏形状回落（一条字段不对就整份 null，
 * 让调用方落回通用卡）、多张图（顺序与条数原样）、失败态（`state: 'failed'` 是合法形状）。
 * `media-model.ts` 零 import，直接 import 跑的就是产品代码。
 *
 * @module dsc-ui-transcript/ui/tool-card/media-model.spec
 */
import { expect, test } from 'vitest'
import en from '../../locale/ui.en.json'
import zh from '../../locale/ui.zh.json'
import {
  isImageMime,
  isPlayableVideoMime,
  mediaCallOf,
  mediaResultOf,
  shortMimeOf,
  type MediaItem,
} from './media-model.js'

/** 一个合法的生成物（路径与 sha 用仓库同一个形状：64 位小写十六进制）。 */
const SHA_A = '3f2a'.padEnd(64, '0')
const SHA_B = '9b1c'.padEnd(64, '1')
const IMAGE_ITEM: MediaItem = {
  sha: SHA_A,
  url: `/api/attachments/${SHA_A}?name=cat.png`,
  mime: 'image/png',
  bytes: 131072,
  name: 'cat.png',
}
const VIDEO_ITEM: MediaItem = {
  sha: SHA_B,
  url: `/api/attachments/${SHA_B}?name=wave.mp4`,
  mime: 'video/mp4',
  bytes: 3355443,
  name: 'wave.mp4',
}

/** 一次结果卡片的 presentation（只给 result，是生成成功时宿主交来的主要形状）。 */
const resultOf = (result: Record<string, unknown>): unknown => ({ result })

// ── 认卡：card 必须是 media，kind 必须是两档之一 ──────────────────────────────

test('图片结果卡：kind / items 原样带出来', () => {
  const card = mediaResultOf(resultOf({ card: 'media', kind: 'image', items: [IMAGE_ITEM] }))
  expect(card).not.toBeNull()
  expect(card?.kind).toBe('image')
  expect(card?.state).toBe('ok')
  expect(card?.items).toEqual([IMAGE_ITEM])
})

test('视频结果卡：kind 是 video', () => {
  const card = mediaResultOf(resultOf({ card: 'media', kind: 'video', items: [VIDEO_ITEM] }))
  expect(card?.kind).toBe('video')
  expect(card?.items[0]?.mime).toBe('video/mp4')
})

test('多张图：条数与顺序原样（头行徽章按条数说话）', () => {
  const second: MediaItem = { ...IMAGE_ITEM, sha: SHA_B, url: `/api/attachments/${SHA_B}?name=dog.png`, name: 'dog.png' }
  const card = mediaResultOf(resultOf({ card: 'media', kind: 'image', items: [IMAGE_ITEM, second] }))
  expect(card?.items).toHaveLength(2)
  expect(card?.items.map((item) => item.name)).toEqual(['cat.png', 'dog.png'])
})

test('没有 presentation / 不是对象 / 没有 result → 不是媒体卡', () => {
  expect(mediaResultOf(undefined)).toBeNull()
  expect(mediaResultOf(null)).toBeNull()
  expect(mediaResultOf('media')).toBeNull()
  expect(mediaResultOf({})).toBeNull()
  expect(mediaResultOf({ result: 'media' })).toBeNull()
})

test('card 不是 media（web / diff / terminal）→ 不是这张卡', () => {
  expect(mediaResultOf(resultOf({ card: 'web', kind: 'image', items: [IMAGE_ITEM] }))).toBeNull()
  expect(mediaResultOf(resultOf({ card: 'diff', diffs: [] }))).toBeNull()
})

// ── 坏形状回落：一条不对就整份 null（调用方落回通用卡，原文还在） ─────────────

test('kind 缺失 / 是别的值 → 整份 null（猜不出画图还是画播放器）', () => {
  expect(mediaResultOf(resultOf({ card: 'media', items: [IMAGE_ITEM] }))).toBeNull()
  expect(mediaResultOf(resultOf({ card: 'media', kind: 'audio', items: [IMAGE_ITEM] }))).toBeNull()
  expect(mediaResultOf(resultOf({ card: 'media', kind: 1, items: [IMAGE_ITEM] }))).toBeNull()
})

test('items 不是数组 / 空数组 → 整份 null（成功态必须真有一件生成物）', () => {
  expect(mediaResultOf(resultOf({ card: 'media', kind: 'image' }))).toBeNull()
  expect(mediaResultOf(resultOf({ card: 'media', kind: 'image', items: [] }))).toBeNull()
  expect(mediaResultOf(resultOf({ card: 'media', kind: 'image', items: {} }))).toBeNull()
})

test('一件生成物字段不对 → 整份 null（不许跳过坏的那条画剩下的）', () => {
  const bad = [
    { ...IMAGE_ITEM, sha: 'not-a-sha' },
    { ...IMAGE_ITEM, url: 'https://example.com/cat.png' },
    { ...IMAGE_ITEM, url: '' },
    { ...IMAGE_ITEM, mime: '' },
    { ...IMAGE_ITEM, mime: 42 },
    { ...IMAGE_ITEM, bytes: -1 },
    { ...IMAGE_ITEM, bytes: 12.5 },
    { ...IMAGE_ITEM, bytes: '131072' },
    { ...IMAGE_ITEM, name: '' },
    { ...IMAGE_ITEM, name: 7 },
  ]
  for (const item of bad) {
    expect(mediaResultOf(resultOf({ card: 'media', kind: 'image', items: [IMAGE_ITEM, item] })), JSON.stringify(item)).toBeNull()
  }
  expect(mediaResultOf(resultOf({ card: 'media', kind: 'image', items: [null] }))).toBeNull()
})

test('state 只能是没给或 failed：别的值说明宿主与界面不一致 → 整份 null', () => {
  expect(mediaResultOf(resultOf({ card: 'media', kind: 'image', items: [IMAGE_ITEM], state: 'ok' }))).toBeNull()
  expect(mediaResultOf(resultOf({ card: 'media', kind: 'image', items: [IMAGE_ITEM], state: 'pending' }))).toBeNull()
})

// ── 失败态：state: 'failed' + reason，没有 items 也是合法形状 ─────────────────

test('失败态：不带 items 也认，reason 原样带出来', () => {
  const card = mediaResultOf(resultOf({ card: 'media', kind: 'video', state: 'failed', reason: '超过 300 秒仍未完成' }))
  expect(card).not.toBeNull()
  expect(card?.state).toBe('failed')
  expect(card?.kind).toBe('video')
  expect(card?.items).toEqual([])
  expect(card?.reason).toBe('超过 300 秒仍未完成')
})

test('失败态没有 reason → reason 是 null（渲染层退回一句「生成失败」，不编原因）', () => {
  const card = mediaResultOf(resultOf({ card: 'media', kind: 'image', state: 'failed' }))
  expect(card?.state).toBe('failed')
  expect(card?.reason).toBeNull()
})

test('失败态的 reason 给了非字符串 → 整份 null', () => {
  expect(mediaResultOf(resultOf({ card: 'media', kind: 'image', state: 'failed', reason: 42 }))).toBeNull()
})

// ── 调用阶段卡片：结果还没落地时靠它认领（画「生成中」） ─────────────────────

test('调用卡片：kind 与三个可选说明字段都带出来', () => {
  const call = mediaCallOf({
    call: { card: 'media', kind: 'image', prompt: '戴安全帽的柴犬', model: 'gpt-image-1', provider: 'openai-a' },
  })
  expect(call).toEqual({ kind: 'image', prompt: '戴安全帽的柴犬', model: 'gpt-image-1', provider: 'openai-a' })
})

test('调用卡片：可选字段没给 → null；空串也当没给', () => {
  const call = mediaCallOf({ call: { card: 'media', kind: 'video', prompt: '' } })
  expect(call).toEqual({ kind: 'video', prompt: null, model: null, provider: null })
})

test('调用卡片：card 不对 / kind 不对 / 可选字段给了别的类型 → null', () => {
  expect(mediaCallOf({ call: { card: 'web', kind: 'image' } })).toBeNull()
  expect(mediaCallOf({ call: { card: 'media' } })).toBeNull()
  expect(mediaCallOf({ call: { card: 'media', kind: 'image', prompt: 42 } })).toBeNull()
  expect(mediaCallOf(undefined)).toBeNull()
})

// ── MIME 判据：渲染层按它决定画图、画播放器还是降级成下载卡 ───────────────────

test('图片族按前缀认（含 svg）；别的类型不算图片', () => {
  expect(isImageMime('image/png')).toBe(true)
  expect(isImageMime('image/svg+xml')).toBe(true)
  expect(isImageMime('video/mp4')).toBe(false)
  expect(isImageMime('')).toBe(false)
})

test('只有 mp4 / webm / ogg 能交给 <video>（mov 与 m3u8 一律降级）', () => {
  expect(isPlayableVideoMime('video/mp4')).toBe(true)
  expect(isPlayableVideoMime('video/webm')).toBe(true)
  expect(isPlayableVideoMime('video/ogg')).toBe(true)
  expect(isPlayableVideoMime('video/quicktime')).toBe(false)
  expect(isPlayableVideoMime('application/vnd.apple.mpegurl')).toBe(false)
})

test('MIME 短格式：取斜杠之后并大写；认不出斜杠就原样', () => {
  expect(shortMimeOf('image/png')).toBe('PNG')
  expect(shortMimeOf('video/mp4')).toBe('MP4')
  expect(shortMimeOf('video/svg+xml')).toBe('SVG+XML')
  expect(shortMimeOf('opaque')).toBe('opaque')
})

// ── 本卡字典键（数据断言） ───────────────────────────────────────────────────

const MEDIA_KEYS = [
  'transcript.tool.mediaImageBadge',
  'transcript.tool.mediaVideoBadge',
  'transcript.tool.mediaGenerating',
  'transcript.tool.mediaFailed',
] as const

test('媒体卡用到的四个键两份字典都在（中文非空、英文真译过）', () => {
  for (const key of MEDIA_KEYS) {
    expect(typeof zh[key] === 'string' && (zh[key] as string).trim() !== '', `zh 有 ${key}`).toBe(true)
    expect(typeof en[key] === 'string' && (en[key] as string).trim() !== '', `en 有 ${key}`).toBe(true)
    expect(/[\u4e00-\u9fff]/.test(String(en[key] ?? '')), `${key} 的英文里没有汉字`).toBe(false)
  }
})
