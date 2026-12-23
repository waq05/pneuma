/**
 * 输入区草稿的 localStorage 持久化：只存可恢复的正文 / 历史 / 已完成附件，
 * 坏 JSON / 配额满 / 存储不可用一律静默降级，不把输入框带崩。
 *
 * @module dsc-ui-composer/ui/draft-persist.spec
 */
import { describe, expect, test } from 'vitest'
import type { ComposerDraft, DraftAttachment } from './draft.js'
import {
  DRAFT_STORAGE_KEY,
  exportComposerDrafts,
  loadComposerDrafts,
  MAX_DRAFT_ATTACHMENTS,
  MAX_DRAFT_TEXT,
  MAX_HOST_DRAFT_CHARS,
  mergeHostComposerDrafts,
  saveComposerDrafts,
  type DraftStorage,
} from './draft-persist.js'

class MemoryStorage implements DraftStorage {
  readonly map = new Map<string, string>()
  failNext = false
  getItem(key: string): string | null {
    return this.map.get(key) ?? null
  }
  setItem(key: string, value: string): void {
    if (this.failNext) throw new Error('QuotaExceededError')
    this.map.set(key, value)
  }
}

const SHA = 'a'.repeat(64)
const ATTACHMENT_URL = `/api/attachments/${SHA}?name=shot.png`

function attachment(overrides: Partial<DraftAttachment> = {}): DraftAttachment {
  const meta = {
    sha: SHA,
    kind: 'image' as const,
    name: 'shot.png',
    mime: 'image/png',
    bytes: 12,
    url: ATTACHMENT_URL,
    path: 'C:\\tmp\\shot.png',
  }
  return {
    id: 'att-1',
    kind: 'image',
    name: 'shot.png',
    mime: 'image/png',
    bytes: 12,
    meta,
    previewUrl: meta.url,
    frames: [],
    uploading: null,
    error: null,
    ...overrides,
  }
}

describe('草稿持久化', () => {
  test('落盘再读回：正文 / 历史 / 已完成附件（上传中与 blob 地址不落）', () => {
    const storage = new MemoryStorage()
    const done = attachment()
    const uploading = attachment({ id: 'att-2', meta: null, uploading: 0.5, previewUrl: 'blob:tmp', localUrl: 'blob:tmp' })
    const failed = attachment({ id: 'att-3', error: '上传失败' })
    const store = new Map<string, ComposerDraft>([
      ['C:\\w\\a.jsonl', { value: '打了一半的话', history: ['旧输入'], attachments: [done, uploading, failed] }],
    ])
    saveComposerDrafts(store, storage)
    expect(storage.map.has(DRAFT_STORAGE_KEY)).toBe(true)

    const loaded = loadComposerDrafts(storage)
    const draft = loaded.get('C:\\w\\a.jsonl')
    expect(draft?.value).toBe('打了一半的话')
    expect(draft?.history).toEqual(['旧输入'])
    expect(draft?.attachments).toHaveLength(1)
    expect(draft?.attachments?.[0]?.id).toBe('att-1')
    expect(draft?.attachments?.[0]?.previewUrl).toBe(ATTACHMENT_URL)
    expect(draft?.attachments?.[0]?.localUrl).toBeUndefined()
  })

  test('空草稿不落盘；坏 JSON / 非对象按空存档处理', () => {
    const storage = new MemoryStorage()
    saveComposerDrafts(new Map([['k', { value: '', history: [], attachments: [] }]]), storage)
    expect(storage.map.get(DRAFT_STORAGE_KEY)).toBe('{}')
    storage.map.set(DRAFT_STORAGE_KEY, '{bad')
    expect(loadComposerDrafts(storage).size).toBe(0)
    storage.map.set(DRAFT_STORAGE_KEY, '[]')
    expect(loadComposerDrafts(storage).size).toBe(0)
    storage.map.set(DRAFT_STORAGE_KEY, JSON.stringify({ '': { value: 'x' }, ok: 7 }))
    expect(loadComposerDrafts(storage).size).toBe(0)
  })

  test('历史条目同样截断；非 /api/attachments 的附件地址不落盘', () => {
    const storage = new MemoryStorage()
    const bad = attachment({ id: 'att-bad' })
    ;(bad.meta as { url: string }).url = 'https://evil.example/x.png'
    const store = new Map<string, ComposerDraft>([
      ['k', { value: 'x', history: ['h'.repeat(MAX_DRAFT_TEXT + 10)], attachments: [bad] }],
    ])
    saveComposerDrafts(store, storage)
    const loaded = loadComposerDrafts(storage).get('k')
    expect(loaded?.history[0]?.length).toBe(MAX_DRAFT_TEXT)
    expect(loaded?.attachments).toEqual([])
  })

  test('宿主镜像：导出可恢复部分；合并只补本地缺失的 key', () => {
    const store = new Map<string, ComposerDraft>([
      ['k1', { value: '本地优先', history: ['h'], attachments: [attachment()] }],
    ])
    const host = exportComposerDrafts(store)
    expect(host.k1?.value).toBe('本地优先')
    expect(host.k1?.attachments).toHaveLength(1)
    const merged = new Map<string, ComposerDraft>([['k1', { value: '本地', history: [], attachments: [] }]])
    const added = mergeHostComposerDrafts(merged, {
      k1: { value: '宿主旧值', history: [], attachments: [] },
      k2: { value: '宿主新值', history: ['旧'], attachments: [] },
    })
    expect(added).toBe(1)
    expect(merged.get('k1')?.value).toBe('本地')
    expect(merged.get('k2')?.value).toBe('宿主新值')
  })

  test('宿主镜像总长压在 setUiPrefs 预算内：单条超大裁剪、多条从旧丢起', () => {
    const big = new Map<string, ComposerDraft>([
      ['big', { value: 'v'.repeat(60_000), history: ['h'.repeat(20_000)], attachments: [] }],
    ])
    const single = exportComposerDrafts(big)
    expect(JSON.stringify(single).length).toBeLessThanOrEqual(MAX_HOST_DRAFT_CHARS)
    expect(single.big?.value.length).toBeGreaterThan(0)
    expect(single.big?.history).toEqual([])

    const many = new Map<string, ComposerDraft>()
    for (let index = 0; index < 10; index += 1) {
      many.set(`k${String(index)}`, { value: 'x'.repeat(5_000), history: [], attachments: [] })
    }
    const exported = exportComposerDrafts(many)
    expect(JSON.stringify(exported).length).toBeLessThanOrEqual(MAX_HOST_DRAFT_CHARS)
    expect(exported.k9?.value.length).toBe(5_000)
    expect(exported.k0).toBeUndefined()
  })

  test('宿主合并：本地空占位可被宿主草稿填充；空草稿与原型键跳过', () => {
    const store = new Map<string, ComposerDraft>([['k1', { value: '', history: [], attachments: [] }]])
    const raw = JSON.parse(
      '{"k1":{"value":"宿主草稿","history":[],"attachments":[]},"empty":{"value":"","history":[],"attachments":[]},"__proto__":{"value":"x"},"constructor":{"value":"y"}}',
    ) as unknown
    const added = mergeHostComposerDrafts(store, raw)
    expect(added).toBe(1)
    expect(store.get('k1')?.value).toBe('宿主草稿')
    expect(store.has('empty')).toBe(false)
    expect(store.has('__proto__')).toBe(false)
    expect(store.has('constructor')).toBe(false)
  })

  test('附件 URL 必须严格同源 64 位 sha；附件与抽帧数量封顶', () => {
    const bad = attachment({ id: 'att-bad' })
    ;(bad.meta as { url: string }).url = '/api/attachments/../evil'
    const manyFrames = Array.from({ length: 30 }, (_, index) => `${ATTACHMENT_URL}&frame=${String(index)}`)
    const good = attachment({ id: 'att-many', frames: manyFrames })
    const store = new Map<string, ComposerDraft>([
      ['k', { value: 'x', history: [], attachments: [bad, good, ...Array.from({ length: MAX_DRAFT_ATTACHMENTS + 5 }, () => attachment())] }],
    ])
    const storage = new MemoryStorage()
    saveComposerDrafts(store, storage)
    const loaded = loadComposerDrafts(storage).get('k')
    expect(loaded?.attachments?.length).toBeLessThanOrEqual(MAX_DRAFT_ATTACHMENTS)
    expect(loaded?.attachments?.[0]?.id).toBe('att-many')
    expect(loaded?.attachments?.every((item) => item.meta?.url !== '/api/attachments/../evil')).toBe(true)
    expect(loaded?.attachments?.[0]?.frames).toHaveLength(12)
  })

  test('正文超长截断；超过 50 份丢最旧的；配额失败时逐次丢一半不抛', () => {
    const storage = new MemoryStorage()
    const big = 'a'.repeat(MAX_DRAFT_TEXT + 50)
    const store = new Map<string, ComposerDraft>()
    for (let index = 0; index < 55; index += 1) store.set(`k${String(index)}`, { value: index === 54 ? big : `v${String(index)}`, history: [] })
    saveComposerDrafts(store, storage)
    const loaded = loadComposerDrafts(storage)
    expect(loaded.size).toBe(50)
    expect(loaded.has('k0')).toBe(false)
    expect(loaded.get('k54')?.value.length).toBe(MAX_DRAFT_TEXT)

    storage.failNext = true
    expect(() => saveComposerDrafts(new Map([['only', { value: 'x', history: [] }]]), storage)).not.toThrow()
  })
})
