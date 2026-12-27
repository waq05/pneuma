/**
 * 输入区草稿的跨刷新存档（localStorage）。
 *
 * 为什么需要：`ui.tsx` 的 `DRAFT_STORE` 是模块级 Map，页面切走/组件卸载能保住，但
 * 刷新或重启界面壳就整份清空（用户 2026-10-29 的原话是「先不做跨重启」；0.9.x 体验批
 * 改为保住已上传附件与正文——刷新丢草稿是最容易让人骂人的一种小事故）。
 *
 * 只落能重建的东西：正文、本机历史、已经上传完成（`meta !== null`）的附件引用。
 * 上传中的 objectURL / 失败条目**不存**——刷新后它们本来也无效，恢复出来只会是死图。
 * 读写一律吞异常（隐私模式禁用 localStorage、配额满、坏 JSON 都按空存档处理）。
 *
 * 桌面壳每次启动换随机端口，localStorage 按源隔离：同一份可恢复草稿还会镜像到宿主
 * `settings.json`（`ui.composerDrafts`，由 ComposerBox 经 `getUiPrefs`/`setUiPrefs`
 * 接线），跨宿主重启时合并回来；本地同源草稿优先，只补缺失的 key。
 *
 * @module dsc-ui-shell/plugins/composer/draft-persist
 */
import type { AttachmentMeta, ComposerDraft, DraftAttachment } from './draft.js'

/** 存储键；带版本号，形状改了直接换键（旧键当没有）。 */
export const DRAFT_STORAGE_KEY = 'dsc.composer.drafts.v1'
/** 最多存几份草稿（与 TUI 的 tui-drafts.json 同值）。 */
export const MAX_DRAFTS = 50
/** 单份正文上限（UTF-16 字符），防止误粘贴把 localStore 撑爆。 */
export const MAX_DRAFT_TEXT = 200_000
/** 单份历史的条数上限。 */
export const MAX_DRAFT_HISTORY = 50
/** 单份草稿的附件条数上限（与草稿表/历史同档，防止坏档无限膨胀；图片单条消息上限 20 仍由宿主把关）。 */
export const MAX_DRAFT_ATTACHMENTS = 50
/** 单份草稿的视频抽帧条数上限（与宿主 `MAX_VIDEO_FRAMES` 同值）。 */
export const MAX_DRAFT_FRAMES = 12
/** 单份草稿序列化后的字符上限：防止单条超大历史把整份存档撑爆。 */
export const MAX_DRAFT_CHARS = 512 * 1024
/** 整个存档的字符预算（约 2 MiB）：超过时先丢最旧的草稿，避免每次写都撞配额。 */
export const MAX_DRAFT_TOTAL_CHARS = 2 * 1024 * 1024

/** 宿主同源附件地址（与 `core/attachments.ts` 的 `parseAttachmentUrl` 同口径）。 */
const ATTACHMENT_URL = /^\/api\/attachments\/[0-9a-f]{64}(?:\?[^\s#]*)?$/

function isAttachmentUrl(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 1024 && ATTACHMENT_URL.test(value)
}

/** 只要求 `getItem` / `setItem`：测试可注入内存实现，不依赖真 localStorage。 */
export interface DraftStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

function defaultStorage(): DraftStorage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

/** 截到上限，不切在代理对中间。 */
function clampText(text: string, max: number): string {
  if (text.length <= max) return text
  let end = max
  const last = text.charCodeAt(end - 1)
  if (last >= 0xd800 && last <= 0xdbff) end -= 1
  return text.slice(0, end)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stringOf(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** 校验一条已完成的附件引用；上传中/失败的返回 null。 */
function sanitizeAttachment(raw: unknown): DraftAttachment | null {
  if (!isRecord(raw) || raw['uploading'] !== null) return null
  if (raw['error'] !== null && raw['error'] !== undefined) return null
  const metaRaw = raw['meta']
  if (!isRecord(metaRaw)) return null
  const meta: AttachmentMeta | null = (() => {
    const sha = stringOf(metaRaw['sha'])
    const kind = metaRaw['kind']
    const name = stringOf(metaRaw['name'])
    const mime = stringOf(metaRaw['mime'])
    const bytes = finiteNumber(metaRaw['bytes'])
    const url = stringOf(metaRaw['url'])
    const path = stringOf(metaRaw['path'])
    if (
      sha === null ||
      name === null ||
      mime === null ||
      bytes === null ||
      url === null ||
      path === null ||
      (kind !== 'image' && kind !== 'video' && kind !== 'file') ||
      // 只认宿主同源附件地址：blob:/data:/外站 URL 刷新后都不可用，也不该落盘。
      !isAttachmentUrl(url)
    ) {
      return null
    }
    return { sha, kind, name, mime, bytes, url, path }
  })()
  if (meta === null) return null
  const id = stringOf(raw['id'])
  const name = stringOf(raw['name'])
  const mime = stringOf(raw['mime'])
  const bytes = finiteNumber(raw['bytes'])
  const kind = raw['kind']
  if (
    id === null ||
    name === null ||
    mime === null ||
    bytes === null ||
    (kind !== 'image' && kind !== 'video' && kind !== 'file')
  ) {
    return null
  }
  const framesRaw = Array.isArray(raw['frames']) ? raw['frames'].slice(0, MAX_DRAFT_FRAMES) : []
  const frames = framesRaw.filter((item): item is string => isAttachmentUrl(item))
  return {
    id,
    kind,
    name,
    mime,
    bytes,
    meta,
    // 恢复时预览地址用宿主的同源 URL（上传时的 blob 地址已经随刷新失效）。
    previewUrl: meta.url,
    frames,
    uploading: null,
    error: null,
  }
}

function isEmptyDraft(draft: ComposerDraft): boolean {
  return draft.value === '' && draft.history.length === 0 && (draft.attachments ?? []).length === 0
}

function sanitizeDraft(raw: unknown): ComposerDraft | null {
  if (!isRecord(raw)) return null
  const value = stringOf(raw['value'])
  if (value === null) return null
  // 先截数量再 map/filter：坏档里几十万条数组不会先被全量遍历/复制。
  const historyRaw = Array.isArray(raw['history']) ? raw['history'].slice(-MAX_DRAFT_HISTORY) : []
  const history = historyRaw
    .filter((item): item is string => typeof item === 'string')
    .map((item) => clampText(item, MAX_DRAFT_TEXT))
  const attachmentsRaw = Array.isArray(raw['attachments']) ? raw['attachments'].slice(0, MAX_DRAFT_ATTACHMENTS) : []
  const attachments = attachmentsRaw
    .map((item) => sanitizeAttachment(item))
    .filter((item): item is DraftAttachment => item !== null)
  const draft: ComposerDraft = {
    value: clampText(value, MAX_DRAFT_TEXT),
    history,
    attachments,
  }
  return isEmptyDraft(draft) ? null : draft
}

/** 读存档：没有 / 坏了 / 形状不对都当空表，绝不抛。 */
export function loadComposerDrafts(storage: DraftStorage | null = defaultStorage()): Map<string, ComposerDraft> {
  const store = new Map<string, ComposerDraft>()
  if (storage === null) return store
  let parsed: unknown
  try {
    const text = storage.getItem(DRAFT_STORAGE_KEY)
    if (text === null || text === '') return store
    parsed = JSON.parse(text)
  } catch {
    return store
  }
  if (!isRecord(parsed)) return store
  for (const [key, raw] of Object.entries(parsed)) {
    if (key === '') continue
    const draft = sanitizeDraft(raw)
    if (draft === null) continue
    // 与 save 同一方向：保留最后 MAX_DRAFTS 条（最近的），而不是最先的。
    if (store.size >= MAX_DRAFTS) {
      const oldest = store.keys().next().value
      if (oldest !== undefined) store.delete(oldest)
    }
    store.set(key, draft)
  }
  return store
}

/** 宿主镜像形状（与 contract 的 ComposerDraftView 结构一致；这里不跨包引契约类型）。 */
export interface HostComposerDraft {
  value: string
  history: string[]
  attachments: Array<Record<string, unknown>>
}

/**
 * 宿主镜像的单次总字符上限：对齐 `setUiPrefs` 的 JSON 实参上限（`MAX_PREF_JSON = 32000`），
 * 留出 `{composerDrafts: ...}` 外壳与转义余量；超过它协议层会整次拒绝且界面无提示。
 */
export const MAX_HOST_DRAFT_CHARS = 29_000

/** 一条草稿的可恢复副本；空草稿返回 null。 */
function sanitizedDraftOf(draft: ComposerDraft): ComposerDraft | null {
  const value = clampText(draft.value, MAX_DRAFT_TEXT)
  const history = draft.history.map((item) => clampText(item, MAX_DRAFT_TEXT)).slice(-MAX_DRAFT_HISTORY)
  const attachments = (draft.attachments ?? [])
    .slice(0, MAX_DRAFT_ATTACHMENTS)
    .map((item) => sanitizeAttachment(item))
    .filter((item): item is DraftAttachment => item !== null)
  if (value === '' && history.length === 0 && attachments.length === 0) return null
  return { value, history, attachments }
}

/**
 * 把一份草稿压进 `budget` 字符内：先丢最旧历史，再截正文，最后丢附件。
 * 单条草稿自身超过总预算时靠它兜底，避免整个存档永远写不进。
 */
function trimDraftToBudget(draft: ComposerDraft, budget: number): ComposerDraft | null {
  let value = draft.value
  let history = [...draft.history]
  let attachments = [...(draft.attachments ?? [])]
  const sizeOf = (): number => JSON.stringify({ value, history, attachments }).length
  while (sizeOf() > budget && history.length > 0) history = history.slice(1)
  if (sizeOf() > budget) {
    const overhead = JSON.stringify({ value: '', history, attachments }).length
    const allowed = Math.max(0, budget - overhead)
    value = clampText(value, Math.min(value.length, allowed))
  }
  while (sizeOf() > budget && attachments.length > 0) attachments = attachments.slice(0, -1)
  if (value === '' && history.length === 0 && attachments.length === 0) return null
  return { value, history, attachments }
}

/** 只把可恢复的部分写出去（上传中的附件与它的 blob 地址一律不落）。 */
export function saveComposerDrafts(
  store: ReadonlyMap<string, ComposerDraft>,
  storage: DraftStorage | null = defaultStorage(),
): void {
  if (storage === null) return
  const entries: Array<[string, ComposerDraft]> = []
  for (const [key, draft] of store) {
    if (key === '') continue
    const sanitized = sanitizedDraftOf(draft)
    if (sanitized === null) continue
    const trimmed = trimDraftToBudget(sanitized, MAX_DRAFT_CHARS)
    if (trimmed !== null) entries.push([key, trimmed])
  }
  let kept = entries.slice(-MAX_DRAFTS)
  let serialized = JSON.stringify(Object.fromEntries(kept))
  // 先按总字符预算裁最旧的，尽量不让 setItem 抛配额错（抛了再走下面的丢半兜底）。
  while (kept.length > 1 && serialized.length > MAX_DRAFT_TOTAL_CHARS) {
    kept = kept.slice(1)
    serialized = JSON.stringify(Object.fromEntries(kept))
  }
  // 只剩一条仍超总预算（极端坏档）：再压一次，保证至少能尝试写入。
  if (kept.length === 1 && serialized.length > MAX_DRAFT_TOTAL_CHARS) {
    const only = kept[0]
    if (only !== undefined) {
      const trimmed = trimDraftToBudget(only[1], MAX_DRAFT_TOTAL_CHARS - only[0].length - 32)
      if (trimmed !== null) {
        kept = [[only[0], trimmed]]
        serialized = JSON.stringify(Object.fromEntries(kept))
      }
    }
  }
  for (;;) {
    try {
      storage.setItem(DRAFT_STORAGE_KEY, serialized)
      return
    } catch {
      // 配额满或存储不可用：丢一半最旧的再试，只剩一条还写不进就放弃。
      if (kept.length <= 1) return
      kept = kept.slice(Math.ceil(kept.length / 2))
      serialized = JSON.stringify(Object.fromEntries(kept))
    }
  }
}

/** 宿主镜像的写出口（ComposerBox 挂载时注册；桌面壳换端口后靠它恢复）。 */
let hostSaver: ((drafts: Record<string, HostComposerDraft>) => void) | null = null

/** 注册/摘掉宿主镜像出口（传 null 摘掉）。 */
export function setComposerDraftsHostSaver(saver: ((drafts: Record<string, HostComposerDraft>) => void) | null): void {
  hostSaver = saver
}

/**
 * 把可恢复草稿导出成宿主镜像形状。
 *
 * 最终序列化长度一定 ≤ {@link MAX_HOST_DRAFT_CHARS}：从最新往旧保留，单条超预算时
 * 先压单条（丢最旧历史 → 截正文 → 丢附件），保证 `setUiPrefs` 的 32KB 实参校验能过。
 */
export function exportComposerDrafts(
  store: ReadonlyMap<string, ComposerDraft>,
): Record<string, HostComposerDraft> {
  const entries: Array<[string, ComposerDraft]> = []
  for (const [key, draft] of store) {
    if (key === '') continue
    const sanitized = sanitizedDraftOf(draft)
    if (sanitized === null) continue
    const trimmed = trimDraftToBudget(sanitized, MAX_HOST_DRAFT_CHARS)
    if (trimmed !== null) entries.push([key, trimmed])
  }
  const hostOf = (draft: ComposerDraft): HostComposerDraft => ({
    value: draft.value,
    history: [...draft.history],
    attachments: (draft.attachments ?? []).map((item) => ({ ...item })),
  })
  const kept: Array<[string, HostComposerDraft]> = []
  for (let index = entries.length - 1; index >= 0 && kept.length < MAX_DRAFTS; index -= 1) {
    const entry = entries[index]
    if (entry === undefined) continue
    const [key, draft] = entry
    const candidate = Object.fromEntries([[key, hostOf(draft)], ...kept])
    const serialized = JSON.stringify(candidate)
    if (serialized.length <= MAX_HOST_DRAFT_CHARS) {
      kept.unshift([key, hostOf(draft)])
      continue
    }
    if (kept.length === 0) {
      const trimmed = trimDraftToBudget(draft, Math.max(0, MAX_HOST_DRAFT_CHARS - key.length - 32))
      if (trimmed !== null) kept.unshift([key, hostOf(trimmed)])
    }
  }
  return Object.fromEntries(kept)
}

/** 把宿主镜像合并回本地存档：只补本地没有（或本地只是空占位）的 key，返回新增条数。 */
export function mergeHostComposerDrafts(store: Map<string, ComposerDraft>, raw: unknown): number {
  if (!isRecord(raw)) return 0
  let added = 0
  for (const [key, value] of Object.entries(raw)) {
    if (key === '' || key === '__proto__' || key === 'prototype' || key === 'constructor') continue
    const existing = store.get(key)
    if (existing !== undefined && !isEmptyDraft(existing)) continue
    const draft = sanitizeDraft(value)
    if (draft === null) continue
    store.delete(key)
    store.set(key, draft)
    added += 1
    if (store.size > MAX_DRAFTS) {
      const oldest = store.keys().next().value
      if (oldest !== undefined && oldest !== key) store.delete(oldest)
    }
  }
  return added
}

/** 待落盘的防抖定时器：每次按键/上传进度只重置它，不在主线程同步序列化整张表。 */
let pendingSave: { store: ReadonlyMap<string, ComposerDraft>; timer: ReturnType<typeof setTimeout> } | null = null

/** 排一次延迟落盘（默认 300ms）；连续输入只在安静下来后写一次。 */
export function scheduleComposerDraftsSave(
  store: ReadonlyMap<string, ComposerDraft>,
  delayMs = 300,
  storage: DraftStorage | null = defaultStorage(),
): void {
  if (storage === null && hostSaver === null) return
  if (pendingSave !== null) clearTimeout(pendingSave.timer)
  const timer = setTimeout(() => {
    pendingSave = null
    if (storage !== null) saveComposerDrafts(store, storage)
    hostSaver?.(exportComposerDrafts(store))
  }, delayMs)
  pendingSave = { store, timer }
}

/** 立即把挂起的落盘写掉（pagehide / blur / 组件卸载时调）。 */
export function flushComposerDrafts(storage: DraftStorage | null = defaultStorage()): void {
  if (pendingSave === null) return
  clearTimeout(pendingSave.timer)
  const { store } = pendingSave
  pendingSave = null
  if (storage !== null) saveComposerDrafts(store, storage)
  hostSaver?.(exportComposerDrafts(store))
}
