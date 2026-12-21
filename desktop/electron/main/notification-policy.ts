/**
 * 系统通知的纯逻辑：载荷解析、tag → 会话路径 LRU、激活参数解析、内联回复校验与占位符。
 *
 * 为什么单独一份：`index.ts` 顶层 import electron，单测起不了 Electron；把判定留在
 * 这里，`index.ts` 只负责 Electron 对象与副作用（窗口、系统通知、宿主调用、可见失败提示），
 * 纯逻辑可以用 Node 直接跑。
 *
 * @module desktop/main/notification-policy
 */

/** 内存与落盘保留的映射上限（最近 50 条）。 */
export const NOTIFICATION_SESSION_LIMIT = 50
/** 与宿主 submit 文本上限 MAX_TEXT 同口径（src/core/ui-methods.ts）。 */
export const NOTIFICATION_REPLY_MAX = 32000
/** 与宿主 openSession 路径上限 MAX_PATH 同口径（src/core/ui-methods.ts）。 */
const NOTIFICATION_SESSION_PATH_MAX = 4096

/** 中文占位符：对齐 Codex 的「Reply to ChatGPT」中文版。 */
export const REPLY_PLACEHOLDER_ZH = '回复 Pneuma'
/** 英文占位符。 */
export const REPLY_PLACEHOLDER_EN = 'Reply to Pneuma'

/** 解析后的通知载荷；`sessionPath` 为 null = 渲染层没带或值不合法。 */
export interface NotificationPayload {
  title: string
  body: string
  sessionPath: string | null
}

/** 合法的会话路径：非空、不过长、不含 NUL（与宿主入口的尺子一致）。 */
function validSessionPath(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed === '' || trimmed.length > NOTIFICATION_SESSION_PATH_MAX || trimmed.includes('\u0000')) return null
  return trimmed
}

/**
 * 解析渲染层送来的通知载荷：`{ title, body?, sessionPath? }`。
 * title 缺失 / 空白返回 null；sessionPath 不合法按「没带」处理（不猜当前会话）。
 */
export function parseNotificationPayload(payload: unknown): NotificationPayload | null {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return null
  const record = payload as Record<string, unknown>
  const title = typeof record['title'] === 'string' ? record['title'].trim() : ''
  if (title === '') return null
  const body = typeof record['body'] === 'string' ? record['body'].trim() : ''
  return { title, body, sessionPath: validSessionPath(record['sessionPath']) }
}

/**
 * 通知 id → 会话路径的有界 LRU 表。
 *
 * 顺序约定：Map 的插入序最老在前；重新记住同一条会把它挪到最新。序列化只存
 * `{ version: 1, entries: [[id, sessionPath], ...] }`（不含标题 / 正文），载入时逐条校验。
 */
export class NotificationSessionStore {
  private readonly limit: number
  private readonly map = new Map<string, string>()

  constructor(limit: number = NOTIFICATION_SESSION_LIMIT) {
    this.limit = Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : NOTIFICATION_SESSION_LIMIT
  }

  get size(): number {
    return this.map.size
  }

  /** 记一条映射；超上限淘汰最老的。id / 路径为空或非法时忽略并返回 false。 */
  remember(id: string, sessionPath: string): boolean {
    if (id === '') return false
    const valid = validSessionPath(sessionPath)
    if (valid === null) return false
    if (this.map.has(id)) this.map.delete(id)
    this.map.set(id, valid)
    while (this.map.size > this.limit) {
      const oldest = this.map.keys().next().value
      if (oldest === undefined) break
      this.map.delete(oldest)
    }
    return true
  }

  /** 查映射；tag 为 null / 空串 / 未命中都返回 undefined。 */
  lookup(id: string | null | undefined): string | undefined {
    if (id === null || id === undefined || id === '') return undefined
    return this.map.get(id)
  }

  /** 从最老到最新列出全部条目。 */
  entries(): Array<[string, string]> {
    return [...this.map.entries()]
  }

  toJSON(): { version: 1; entries: Array<[string, string]> } {
    return { version: 1, entries: this.entries() }
  }

  /** 从落盘 / 任意值恢复；坏条目逐条丢弃，绝不抛错。 */
  static fromJSON(raw: unknown, limit: number = NOTIFICATION_SESSION_LIMIT): NotificationSessionStore {
    const store = new NotificationSessionStore(limit)
    if (typeof raw !== 'object' || raw === null) return store
    const entries = (raw as { entries?: unknown }).entries
    if (!Array.isArray(entries)) return store
    for (const entry of entries) {
      if (!Array.isArray(entry) || entry.length !== 2) continue
      const id: unknown = entry[0]
      const sessionPath: unknown = entry[1]
      if (typeof id !== 'string' || id === '') continue
      const valid = validSessionPath(sessionPath)
      if (valid === null) continue
      store.remember(id, valid)
    }
    return store
  }
}

/** 解析通知激活参数里的 tag（Electron 生成的是 `type=reply&tag=<id>` 这类 query）。 */
export function notificationTagOf(raw: string): string | null {
  const match = /(?:^|&)tag=([^&]+)/.exec(raw)
  if (match === null) return null
  const value = match[1] ?? ''
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

/**
 * 构造带 tag 的激活参数（非 Windows-44 的实例监听分支用：原生 click / reply 事件
 * 本身不带 arguments，直接把当前通知的 id 塞进去走统一入口）。
 */
export function notificationTagArguments(id: string): string {
  return `tag=${encodeURIComponent(id)}`
}

/** 激活回调里认得的字段（Electron ActivationArguments 的结构子集）。 */
export interface NotificationActivationInput {
  type?: string
  arguments?: string
  reply?: string
  userInputs?: Record<string, unknown>
}

/** 解析后的激活请求。 */
export interface NotificationActivation {
  tag: string | null
  isReply: boolean
  replyText: string
}

/** 从激活回调的实参里解析 tag、是否回复、回复正文（trim 过）。 */
export function parseNotificationActivation(details: NotificationActivationInput): NotificationActivation {
  const rawArgs = typeof details.arguments === 'string' ? details.arguments : ''
  const tag = notificationTagOf(rawArgs)
  const replyText =
    typeof details.reply === 'string'
      ? details.reply.trim()
      : typeof details.userInputs?.['reply'] === 'string'
        ? (details.userInputs['reply'] as string).trim()
        : ''
  const isReply = details.type === 'reply' || /(?:^|&)type=reply(?:&|$)/.test(rawArgs) || replyText !== ''
  return { tag, isReply, replyText }
}

/** 回复校验结果：与宿主 submit 同一口径（trim 后非空且长度不超过 MAX_TEXT）。 */
export type NotificationReplyCheck =
  | { ok: true; text: string }
  | { ok: false; reason: 'empty' }
  | { ok: false; reason: 'too-long'; length: number }

export function validateNotificationReply(raw: string): NotificationReplyCheck {
  const text = raw.trim()
  if (text === '') return { ok: false, reason: 'empty' }
  if (text.length > NOTIFICATION_REPLY_MAX) return { ok: false, reason: 'too-long', length: text.length }
  return { ok: true, text }
}

/** 错误对象 → 一行可读文案。 */
export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 占位符按宿主语言取：`zh*` 中文，其它（含没读到）英文。 */
export function notificationReplyPlaceholder(language: string | null | undefined): string {
  const normalized = typeof language === 'string' ? language.trim().toLowerCase() : ''
  return normalized.startsWith('zh') ? REPLY_PLACEHOLDER_ZH : REPLY_PLACEHOLDER_EN
}

/**
 * 从 config.yaml 文本里取顶层 `language:` 的值（只认顶格行，嵌套的 `voice.language`
 * 不算）；没有该键 / 空值给 null。不做完整 YAML 解析，避免把配置读取的副作用带进来。
 */
export function languageFromConfigText(text: string): string | null {
  for (const rawLine of text.split(/\r?\n/)) {
    if (rawLine === '' || /^\s/.test(rawLine)) continue
    const line = rawLine.trim()
    if (line === '' || line.startsWith('#')) continue
    const match = /^language\s*:\s*(.*?)\s*(?:#.*)?$/.exec(line)
    if (match === null) continue
    let value = (match[1] ?? '').trim()
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1).trim()
    }
    return value === '' ? null : value
  }
  return null
}

/** 切换 / 回复共用的动作依赖（index.ts 注入真实实现，测试注入桩）。 */
export interface NotificationActionDeps {
  lookup: (tag: string | null) => string | undefined
  openSession: (sessionPath: string) => Promise<void>
  log: (line: string) => void
  report: (message: string) => void
}

export type OpenNotificationOutcome = 'opened' | 'missing' | 'failed'

/**
 * 点击通知切会话：tag 查不到映射只记日志（窗口已唤回，不猜当前会话）；openSession
 * 失败记日志并给可见反馈。
 */
export async function openNotificationSessionForTag(
  tag: string | null,
  deps: NotificationActionDeps,
): Promise<OpenNotificationOutcome> {
  const sessionPath = deps.lookup(tag)
  if (sessionPath === undefined || sessionPath === '') {
    deps.log(`通知切换会话跳过：tag=${tag ?? 'null'} 没有会话映射`)
    return 'missing'
  }
  try {
    await deps.openSession(sessionPath)
    return 'opened'
  } catch (error) {
    const message = `切换会话失败：${errorText(error)}`
    deps.log(`通知${message}`)
    deps.report(message)
    return 'failed'
  }
}

export interface NotificationReplyDeps extends NotificationActionDeps {
  submit: (text: string) => Promise<void>
}

export type ReplyDeliveryOutcome = 'sent' | 'rejected' | 'failed' | 'empty'

/**
 * 内联回复投递：先校验长度与 tag 映射，再切回原会话，最后 submit。
 *
 * 三条拒绝规矩（防止把回复投错会话）：
 * - 超长 / 空：不切会话、不提交，超长给可见提示；
 * - tag 为 null 或查不到映射（应用重启、会话表淘汰、通知来自旧版本）：拒绝并提示；
 * - openSession 失败：不再向当前会话 submit，提示切换失败。
 */
export async function deliverNotificationReply(
  tag: string | null,
  rawText: string,
  deps: NotificationReplyDeps,
): Promise<ReplyDeliveryOutcome> {
  const checked = validateNotificationReply(rawText)
  if (!checked.ok) {
    if (checked.reason === 'empty') return 'empty'
    const message = `回复太长（${String(checked.length)} 字符，上限 ${String(NOTIFICATION_REPLY_MAX)}），未发送；请回到窗口内编辑后再发送。`
    deps.log(`通知回复被拒绝：${message}`)
    deps.report(message)
    return 'rejected'
  }
  const sessionPath = deps.lookup(tag)
  if (sessionPath === undefined || sessionPath === '') {
    const message =
      tag === null
        ? '通知没有带会话标识，找不到原会话，回复未发送。'
        : '找不到产生这条通知的会话（可能应用已重启或会话已归档），回复未发送。'
    deps.log(`通知回复被拒绝：tag=${tag ?? 'null'} 没有会话映射`)
    deps.report(message)
    return 'rejected'
  }
  try {
    await deps.openSession(sessionPath)
  } catch (error) {
    const message = `切换回原会话失败，回复未发送：${errorText(error)}`
    deps.log(`通知${message}`)
    deps.report(message)
    return 'failed'
  }
  try {
    await deps.submit(checked.text)
  } catch (error) {
    const message = `回复发送失败：${errorText(error)}`
    deps.log(`通知${message}`)
    deps.report(message)
    return 'failed'
  }
  return 'sent'
}
