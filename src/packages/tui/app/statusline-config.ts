/**
 * 状态栏自定义配置模型（纯模块，不碰 React / ink）。
 *
 * - 内置段 catalog 对齐 `StatusBar.tsx` 现有段（turn/model/queued/effort/cache/tokens/cost/
 *   mode/policy/git/background/ctx/cwd/session/scheduled/chip），并接受 `status`/`context`/
 *   `queue` 等别名。
 * - `normalizeStatusLineConfig`：校验 id、颜色（#rrggbb/#rgb）、顺序去重并补全缺失段；
 *   缺省字段回落默认（默认隐藏 effort/tokens/mode/session）。
 * - `orderedSegments`：按配置顺序返回可见段（含自定义 provider id）。
 * - `providerOutput`：清洗 ANSI/控制符/BiDi、压成单行、按 UTF-8 字节与显示宽度截断。
 * - `runStatusProvider`：注入 runner 执行自定义 provider，带上限时（不阻塞）、缓存结果，
 *   失败返回空文本 + 错误标记（不抛异常）。
 * - `renderStatusLine` / `statusLineEntries`：只输出字符串/条目，与 StatusBar 组件解耦。
 * - 持久化 helper：`serializeStatusLineConfig` / `parseStatusLineConfig`（及别名）、
 *   `statusLinePrefsPatch` / `readStatusLinePrefs`（TUI prefs 里以 JSON 字符串存 `statusLine`）。
 *
 * @module dsc-tui/app/statusline-config
 */
import { sanitizeTerminalText } from './capabilities.js'
import { displayWidth } from './display-width.js'
import { normalizeThemeColor } from './theme-io.js'

/** 内置段定义。priority 越大在宽度不足时越晚被丢弃。 */
export interface StatusSegmentDefinition {
  readonly id: string
  readonly label: string
  readonly description: string
  readonly group: 'session' | 'usage' | 'context' | 'workspace' | 'runtime'
  readonly defaultEnabled: boolean
  readonly priority: number
}

/** 内置段 catalog（顺序即默认显示顺序，对齐 StatusBar.tsx 的左右组顺序）。 */
export const STATUS_SEGMENTS: readonly StatusSegmentDefinition[] = [
  { id: 'turn', label: '回合状态', description: '状态点与空闲/思考/执行/等待审批', group: 'session', defaultEnabled: true, priority: 100 },
  { id: 'model', label: '模型', description: '当前模型名', group: 'session', defaultEnabled: true, priority: 95 },
  { id: 'queued', label: '排队', description: '待投递队列条数', group: 'runtime', defaultEnabled: true, priority: 40 },
  { id: 'effort', label: '思考强度', description: 'effort 档位', group: 'session', defaultEnabled: false, priority: 30 },
  { id: 'cache', label: '缓存', description: '缓存命中率', group: 'usage', defaultEnabled: true, priority: 60 },
  { id: 'tokens', label: 'Token 累计', description: '输入/输出 token 累计', group: 'usage', defaultEnabled: false, priority: 35 },
  { id: 'cost', label: '费用', description: '本会话费用估算（≈¥，峰/谷）', group: 'usage', defaultEnabled: true, priority: 55 },
  { id: 'mode', label: '会话模式', description: '执行/计划/探索/免打扰', group: 'session', defaultEnabled: false, priority: 25 },
  { id: 'policy', label: '权限模式', description: '权限策略与复核者', group: 'session', defaultEnabled: true, priority: 65 },
  { id: 'git', label: 'Git', description: '分支与脏文件数', group: 'workspace', defaultEnabled: true, priority: 70 },
  { id: 'background', label: '后台', description: '后台任务数量', group: 'runtime', defaultEnabled: true, priority: 45 },
  { id: 'ctx', label: '上下文', description: '上下文用量百分比', group: 'context', defaultEnabled: true, priority: 75 },
  { id: 'cwd', label: '工作目录', description: '当前工作目录短路径', group: 'workspace', defaultEnabled: true, priority: 80 },
  { id: 'session', label: '会话', description: '当前会话短 id', group: 'session', defaultEnabled: false, priority: 50 },
  { id: 'scheduled', label: '计划任务', description: '已排期任务数量', group: 'runtime', defaultEnabled: true, priority: 42 },
  { id: 'chip', label: '子代理', description: '当前会话跑动的子代理 chip', group: 'runtime', defaultEnabled: true, priority: 38 },
]

/** catalog 别名（用户输入/旧配置 → 规范段 id）。 */
export const STATUS_SEGMENT_ALIASES: Readonly<Record<string, string>> = {
  status: 'turn',
  state: 'turn',
  context: 'ctx',
  contextpercent: 'ctx',
  queue: 'queued',
  subagent: 'chip',
  subagents: 'chip',
  agent: 'chip',
  agents: 'chip',
  backgroundworks: 'background',
  'background-works': 'background',
  workdir: 'cwd',
  directory: 'cwd',
}

/** 默认隐藏的内置段（catalog 里 defaultEnabled=false 的项）。 */
export const DEFAULT_HIDDEN_SEGMENTS: readonly string[] = STATUS_SEGMENTS.filter(
  (segment) => !segment.defaultEnabled,
).map((segment) => segment.id)

/** 自定义 provider 输出在宽度不足时的丢弃优先级（介于 background 与 queued 之间）。 */
export const CUSTOM_SEGMENT_PRIORITY = 44

/** 自定义 provider 配置（输入可为部分字段）。 */
export interface StatusProviderConfig {
  readonly id: string
  readonly label?: string
  /** 可执行命令（或 shell 命令片段，取决于 shell 字段）。 */
  readonly command: string
  readonly args?: readonly string[]
  readonly shell?: boolean
  readonly timeoutMs?: number
  readonly cacheMs?: number
  readonly maxBytes?: number
  readonly maxWidth?: number
  readonly color?: string
  readonly prefix?: string
}

/** 归一后的自定义 provider 配置（所有数值字段已夹到合法范围）。 */
export interface NormalizedStatusProviderConfig {
  readonly id: string
  readonly label: string
  readonly command: string
  readonly args: readonly string[]
  readonly shell: boolean
  readonly timeoutMs: number
  readonly cacheMs: number
  readonly maxBytes: number
  readonly maxWidth: number
  readonly prefix: string
  readonly color?: string
}

/** 状态栏自定义配置（持久化形态）。 */
export interface StatusLineConfig {
  readonly order?: readonly string[]
  readonly hidden?: readonly string[]
  readonly colors?: Readonly<Record<string, string>>
  readonly customProviders?: readonly StatusProviderConfig[]
}

/** 归一后的状态栏配置（字段齐全）。 */
export interface NormalizedStatusLineConfig {
  readonly order: readonly string[]
  readonly hidden: readonly string[]
  readonly colors: Readonly<Record<string, string>>
  readonly customProviders: readonly NormalizedStatusProviderConfig[]
}

/** provider 运行上下文（传给注入的 runner）。 */
export interface StatusProviderRunContext {
  readonly id: string
  readonly command: string
  readonly args: readonly string[]
  readonly shell: boolean
  readonly timeoutMs: number
  readonly maxBytes: number
  readonly maxWidth: number
  readonly prefix: string
  readonly config: NormalizedStatusProviderConfig
}

/** 注入的 provider 执行器：返回原始输出（可同步或异步）。 */
export type StatusProviderRunner = (context: StatusProviderRunContext) => string | Promise<string>

/** provider 执行结果。 */
export interface StatusProviderResult {
  readonly id: string
  readonly ok: boolean
  /** 净化/截断后的文本；失败时恒为空串。 */
  readonly text: string
  /** 失败标记：timeout / invalid-provider / runner-unavailable / 具体错误消息。 */
  readonly error?: string
  readonly cached: boolean
  readonly elapsedMs: number
}

/** provider 缓存条目。 */
export interface StatusProviderCacheEntry {
  readonly at: number
  readonly result: StatusProviderResult
}

/** `runStatusProvider` 选项。 */
export interface RunStatusProviderOptions {
  /** 注入执行器；省略时返回 runner-unavailable（模块本身不启动进程）。 */
  readonly runner?: StatusProviderRunner
  /** 覆盖超时（毫秒）；省略用 provider.timeoutMs（默认 1500）。 */
  readonly timeoutMs?: number
  /** 覆盖缓存 TTL（毫秒）；省略用 provider.cacheMs（默认 0）。 */
  readonly cacheMs?: number
  /** 时钟注入（默认 Date.now）。 */
  readonly now?: () => number
  /** 缓存表注入（默认模块级缓存）。 */
  readonly cache?: Map<string, StatusProviderCacheEntry>
}

/** `providerOutput` 选项。 */
export interface ProviderOutputOptions {
  /** UTF-8 字节上限，默认 512；<=0 返回空串。 */
  readonly maxBytes?: number
  /** 显示宽度上限（CJK 记 2 列），默认 40；<=0 返回空串。 */
  readonly maxWidth?: number
  /** 是否清洗 ANSI/控制符/BiDi，默认 true。 */
  readonly sanitize?: boolean
}

/** 状态栏输出条目（`statusLineEntries` 返回）。 */
export interface StatusLineEntry {
  readonly id: string
  readonly text: string
  readonly color?: string
  readonly priority: number
}

/** 状态栏字符串拼装入参。 */
export interface StatusLineRenderInput {
  readonly config?: StatusLineConfig
  /** 段 id → 文本（规范 id；别名键不识别）。 */
  readonly values?: Readonly<Record<string, string | undefined>>
  /** 自定义 provider id → 已解析文本（与 values 合并，values 优先）。 */
  readonly providerOutputs?: Readonly<Record<string, string | undefined>>
  /** 宽度预算（显示列）；省略不丢段。 */
  readonly width?: number
  /** 段间分隔符，默认 ` · `。 */
  readonly separator?: string
}

export const DEFAULT_STATUS_PROVIDER_TIMEOUT_MS = 1500
export const DEFAULT_STATUS_PROVIDER_CACHE_MS = 0
export const DEFAULT_STATUS_PROVIDER_MAX_BYTES = 512
export const DEFAULT_STATUS_PROVIDER_MAX_WIDTH = 40
export const MAX_STATUS_CUSTOM_PROVIDERS = 16
export const MAX_PROVIDER_ARGS = 32
export const MAX_PROVIDER_ARG_LENGTH = 256
export const MAX_PROVIDER_COMMAND_LENGTH = 512

const SEGMENT_BY_ID: ReadonlyMap<string, StatusSegmentDefinition> = new Map(
  STATUS_SEGMENTS.map((segment) => [segment.id, segment]),
)
const CATALOG_IDS: readonly string[] = STATUS_SEGMENTS.map((segment) => segment.id)
const CATALOG_ID_SET: ReadonlySet<string> = new Set(CATALOG_IDS)

const PROVIDER_ID_PATTERN = /^[a-z][a-z0-9_-]{0,23}$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function singleLine(value: string, maxLength: number): string {
  return sanitizeTerminalText(value)
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength)
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(min, Math.min(max, Math.round(value)))
}

function clampLimit(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(0, Math.floor(value))
}

/**
 * 规范化内置段 id：trim/小写、展开别名；不认识的返回 null。
 * 注意：自定义 provider id 不走这里（由 `normalizeProviderId` 校验且禁止撞内置/别名）。
 */
export function normalizeSegmentId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const key = raw.trim().toLowerCase()
  if (key === '') return null
  const alias = STATUS_SEGMENT_ALIASES[key]
  if (alias !== undefined) return alias
  return CATALOG_ID_SET.has(key) ? key : null
}

/** 规范化自定义 provider id：小写；必须 `[a-z][a-z0-9_-]{0,23}` 且不能与内置段/别名冲突。 */
export function normalizeProviderId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const key = raw.trim().toLowerCase()
  if (!PROVIDER_ID_PATTERN.test(key)) return null
  if (CATALOG_ID_SET.has(key)) return null
  if (STATUS_SEGMENT_ALIASES[key] !== undefined) return null
  return key
}

/** 校验并归一单个自定义 provider 配置；非法返回 null。 */
export function normalizeStatusProviderConfig(
  raw: unknown,
): NormalizedStatusProviderConfig | null {
  if (!isRecord(raw)) return null
  const id = normalizeProviderId(raw['id'])
  if (id === null) return null

  const rawCommand = raw['command']
  if (typeof rawCommand !== 'string') return null
  const command = singleLine(rawCommand, MAX_PROVIDER_COMMAND_LENGTH)
  if (command === '') return null

  const rawLabel = typeof raw['label'] === 'string' ? singleLine(raw['label'], 64) : ''
  const label = rawLabel === '' ? id : rawLabel

  const args: string[] = []
  if (Array.isArray(raw['args'])) {
    for (const arg of raw['args'].slice(0, MAX_PROVIDER_ARGS)) {
      if (typeof arg !== 'string') continue
      args.push(
        arg
          .replace(/[\u0000-\u001f\u007f]/g, ' ')
          .slice(0, MAX_PROVIDER_ARG_LENGTH),
      )
    }
  }

  const prefix =
    typeof raw['prefix'] === 'string' ? singleLine(raw['prefix'], 24) : ''
  const color = normalizeThemeColor(raw['color'])

  return {
    id,
    label,
    command,
    args,
    shell: raw['shell'] === true,
    timeoutMs: clampInt(raw['timeoutMs'], DEFAULT_STATUS_PROVIDER_TIMEOUT_MS, 10, 60_000),
    cacheMs: clampInt(raw['cacheMs'], DEFAULT_STATUS_PROVIDER_CACHE_MS, 0, 600_000),
    maxBytes: clampInt(raw['maxBytes'], DEFAULT_STATUS_PROVIDER_MAX_BYTES, 8, 8192),
    maxWidth: clampInt(raw['maxWidth'], DEFAULT_STATUS_PROVIDER_MAX_WIDTH, 1, 200),
    prefix,
    ...(color === null ? {} : { color }),
  }
}

function knownSegmentId(raw: unknown, known: ReadonlySet<string>): string | null {
  if (typeof raw !== 'string') return null
  const key = raw.trim().toLowerCase()
  if (key === '') return null
  const canonical = normalizeSegmentId(key) ?? key
  return known.has(canonical) ? canonical : null
}

/**
 * 归一状态栏配置：校验段 id/provider id/颜色，顺序去重，未列出的已知段追加到末尾；
 * `hidden`/`colors` 只保留已知 id；`customProviders` 去重（先到先得）。坏输入一律回落默认。
 */
export function normalizeStatusLineConfig(input?: unknown): NormalizedStatusLineConfig {
  const source = isRecord(input) ? input : {}

  const providers: NormalizedStatusProviderConfig[] = []
  const providerIds = new Set<string>()
  if (Array.isArray(source['customProviders'])) {
    for (const rawProvider of source['customProviders'].slice(0, MAX_STATUS_CUSTOM_PROVIDERS)) {
      const provider = normalizeStatusProviderConfig(rawProvider)
      if (provider === null || providerIds.has(provider.id)) continue
      providerIds.add(provider.id)
      providers.push(provider)
    }
  }

  const knownIds = [...CATALOG_IDS, ...providers.map((provider) => provider.id)]
  const knownSet = new Set(knownIds)

  let order: string[]
  const rawOrder = source['order']
  if (Array.isArray(rawOrder)) {
    order = []
    const seen = new Set<string>()
    for (const entry of rawOrder) {
      const id = knownSegmentId(entry, knownSet)
      if (id === null || seen.has(id)) continue
      seen.add(id)
      order.push(id)
    }
    for (const id of knownIds) {
      if (!seen.has(id)) order.push(id)
    }
  } else {
    order = [...knownIds]
  }

  let hidden: string[]
  const rawHidden = source['hidden']
  if (Array.isArray(rawHidden)) {
    hidden = []
    const seen = new Set<string>()
    for (const entry of rawHidden) {
      const id = knownSegmentId(entry, knownSet)
      if (id === null || seen.has(id)) continue
      seen.add(id)
      hidden.push(id)
    }
  } else {
    hidden = [...DEFAULT_HIDDEN_SEGMENTS]
  }

  const colors: Record<string, string> = {}
  const rawColors = source['colors']
  if (isRecord(rawColors)) {
    for (const [rawId, rawColor] of Object.entries(rawColors)) {
      const key = rawId.trim().toLowerCase()
      const id = normalizeSegmentId(key) ?? key
      if (id === '' || !knownSet.has(id)) continue
      const color = normalizeThemeColor(rawColor)
      if (color !== null) colors[id] = color
    }
  }

  return { order, hidden, colors, customProviders: providers }
}

/** 出厂默认状态栏配置（归一后）。 */
export const DEFAULT_STATUS_LINE_CONFIG: NormalizedStatusLineConfig = normalizeStatusLineConfig()

/** 按配置顺序返回可见段 id（已去掉 hidden；包含自定义 provider id）。 */
export function orderedSegments(config?: StatusLineConfig | null): string[] {
  const normalized = normalizeStatusLineConfig(config)
  const hidden = new Set(normalized.hidden)
  return normalized.order.filter((id) => !hidden.has(id))
}

/** 取段颜色：配置 colors 优先，其次自定义 provider 自带 color。 */
export function segmentColor(
  config: StatusLineConfig | undefined,
  id: string,
): string | undefined {
  const normalized = normalizeStatusLineConfig(config)
  const canonical = normalizeSegmentId(id) ?? id.trim().toLowerCase()
  const fromMap = normalized.colors[canonical]
  if (fromMap !== undefined) return fromMap
  return normalized.customProviders.find((provider) => provider.id === canonical)?.color
}

function utf8Length(text: string): number {
  return new TextEncoder().encode(text).length
}

function truncateByWidth(text: string, maxWidth: number): string {
  if (text === '' || maxWidth < 1) return ''
  if (displayWidth(text) <= maxWidth) return text
  const ellipsis = '…'
  let out = ''
  let used = 0
  for (const char of text) {
    const width = displayWidth(char)
    if (used + width + 1 > maxWidth) break
    out += char
    used += width
  }
  return out === '' && maxWidth < 1 ? '' : `${out}…`
}

function truncateByBytes(text: string, maxBytes: number): string {
  if (text === '') return ''
  if (maxBytes < 1) return ''
  if (utf8Length(text) <= maxBytes) return text
  const ellipsis = '…'
  const ellipsisBytes = utf8Length(ellipsis)
  if (maxBytes < ellipsisBytes) return ''
  let out = ''
  let used = 0
  for (const char of text) {
    const size = utf8Length(char)
    if (used + size + ellipsisBytes > maxBytes) break
    out += char
    used += size
  }
  return `${out}${ellipsis}`
}

/**
 * 清理 provider 原始输出：默认剥 ANSI/控制符/BiDi、换行/制表压空格并折叠空白；
 * 再按 UTF-8 字节（maxBytes，默认 512）与显示宽度（maxWidth，默认 40）截断，截断加 `…`。
 */
export function providerOutput(raw: string, options: ProviderOutputOptions = {}): string {
  if (typeof raw !== 'string' || raw === '') return ''
  const maxBytes = clampLimit(options.maxBytes, DEFAULT_STATUS_PROVIDER_MAX_BYTES)
  const maxWidth = clampLimit(options.maxWidth, DEFAULT_STATUS_PROVIDER_MAX_WIDTH)
  if (maxBytes < 1 || maxWidth < 1) return ''

  let text = options.sanitize === false ? raw : sanitizeTerminalText(raw)
  text = text
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (text === '') return ''
  const byteLimited = truncateByBytes(text, maxBytes)
  return truncateByWidth(byteLimited, maxWidth)
}

const defaultProviderCache = new Map<string, StatusProviderCacheEntry>()

/** 清空模块级 provider 缓存（测试隔离用）。 */
export function clearStatusProviderCache(): void {
  defaultProviderCache.clear()
}

function providerCacheKey(provider: NormalizedStatusProviderConfig): string {
  return `${provider.id}\u0000${provider.shell ? 'shell' : 'exec'}\u0000${provider.command}\u0000${JSON.stringify(provider.args)}`
}

function providerErrorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  const cleaned = singleLine(message, 160)
  return cleaned === '' ? 'failed' : cleaned
}

class StatusProviderTimeoutError extends Error {
  constructor() {
    super('timeout')
    this.name = 'StatusProviderTimeoutError'
  }
}

/**
 * 运行自定义状态栏 provider。
 *
 * - 通过注入的 `runner` 执行（模块本身不启动进程；未给 runner 直接返回 runner-unavailable）；
 * - 超时（`options.timeoutMs` 或 provider.timeoutMs）与 runner 抛错都返回 `{ok:false, text:'',
 *   error}`，不抛异常、不阻塞调用方；
 * - `cacheMs > 0` 时按 id+命令+参数缓存结果（成功与失败标记都缓存），命中返回 `cached:true`。
 */
export async function runStatusProvider(
  config: StatusProviderConfig,
  options: RunStatusProviderOptions = {},
): Promise<StatusProviderResult> {
  const provider = normalizeStatusProviderConfig(config)
  if (provider === null) {
    const rawId =
      isRecord(config) && typeof (config as unknown as Record<string, unknown>)['id'] === 'string'
        ? (config as unknown as { id: string }).id
        : ''
    return {
      id: rawId,
      ok: false,
      text: '',
      error: 'invalid-provider',
      cached: false,
      elapsedMs: 0,
    }
  }

  const clock = options.now ?? Date.now
  const startedAt = clock()
  const cacheMs = clampLimit(options.cacheMs ?? provider.cacheMs, provider.cacheMs)
  const cache = options.cache ?? defaultProviderCache
  const cacheKey = providerCacheKey(provider)

  if (cacheMs > 0) {
    const entry = cache.get(cacheKey)
    if (entry !== undefined) {
      const age = startedAt - entry.at
      if (age >= 0 && age < cacheMs) {
        return { ...entry.result, cached: true, elapsedMs: 0 }
      }
    }
  }

  const timeoutMs =
    typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs)
      ? Math.max(0, Math.floor(options.timeoutMs))
      : provider.timeoutMs
  const runner = options.runner
  let result: StatusProviderResult
  const finish = (value: Omit<StatusProviderResult, 'elapsedMs'>): StatusProviderResult => ({
    ...value,
    elapsedMs: Math.max(0, clock() - startedAt),
  })

  if (runner === undefined) {
    result = finish({
      id: provider.id,
      ok: false,
      text: '',
      error: 'runner-unavailable',
      cached: false,
    })
  } else if (timeoutMs === 0) {
    result = finish({
      id: provider.id,
      ok: false,
      text: '',
      error: 'timeout',
      cached: false,
    })
  } else {
    const context: StatusProviderRunContext = {
      id: provider.id,
      command: provider.command,
      args: provider.args,
      shell: provider.shell,
      timeoutMs,
      maxBytes: provider.maxBytes,
      maxWidth: provider.maxWidth,
      prefix: provider.prefix,
      config: provider,
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const runPromise = Promise.resolve().then(() => runner(context))
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new StatusProviderTimeoutError()), timeoutMs)
      })
      const raw = await Promise.race([runPromise, timeoutPromise])
      if (typeof raw !== 'string') {
        result = finish({
          id: provider.id,
          ok: false,
          text: '',
          error: 'invalid-output',
          cached: false,
        })
      } else {
        let text = providerOutput(raw, {
          maxBytes: provider.maxBytes,
          maxWidth: provider.maxWidth,
          sanitize: true,
        })
        if (provider.prefix !== '' && text !== '') text = `${provider.prefix} ${text}`
        result = finish({
          id: provider.id,
          ok: true,
          text,
          cached: false,
        })
      }
    } catch (error) {
      if (error instanceof StatusProviderTimeoutError) {
        result = finish({
          id: provider.id,
          ok: false,
          text: '',
          error: 'timeout',
          cached: false,
        })
      } else {
        result = finish({
          id: provider.id,
          ok: false,
          text: '',
          error: providerErrorText(error),
          cached: false,
        })
      }
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  if (cacheMs > 0) {
    cache.set(cacheKey, { at: clock(), result })
  }
  return result
}

function cleanSegmentText(value: unknown): string {
  if (typeof value !== 'string') return ''
  return sanitizeTerminalText(value)
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * 按配置顺序生成可见条目（隐藏/空文本跳过），带颜色与优先级；供测试与
 * `renderStatusLine` 复用。`values[id]` 优先于 `providerOutputs[id]`。
 */
export function statusLineEntries(input: StatusLineRenderInput = {}): StatusLineEntry[] {
  const normalized = normalizeStatusLineConfig(input.config)
  const hidden = new Set(normalized.hidden)
  const providerMap = new Map(normalized.customProviders.map((provider) => [provider.id, provider]))
  const entries: StatusLineEntry[] = []
  for (const id of normalized.order) {
    if (hidden.has(id)) continue
    const raw = input.values?.[id] ?? input.providerOutputs?.[id]
    const text = cleanSegmentText(raw)
    if (text === '') continue
    const definition = SEGMENT_BY_ID.get(id)
    const provider = providerMap.get(id)
    const color = normalized.colors[id] ?? provider?.color
    entries.push({
      id,
      text,
      priority: definition?.priority ?? CUSTOM_SEGMENT_PRIORITY,
      ...(color === undefined ? {} : { color }),
    })
  }
  return entries
}

/**
 * 把状态栏段拼成一行字符串（与 StatusBar 组件解耦）。
 * 给 `width` 时按优先级从低到高整段丢弃直到放下；只剩一段仍超宽则按显示宽度截断加 `…`。
 */
export function renderStatusLine(input: StatusLineRenderInput = {}): string {
  const separator = input.separator ?? ' · '
  const separatorWidth = displayWidth(separator)
  const entries = statusLineEntries(input)
  if (entries.length === 0) return ''

  const joinWidth = (list: readonly StatusLineEntry[]): number =>
    list.reduce((sum, entry) => sum + displayWidth(entry.text), 0) +
    Math.max(0, list.length - 1) * separatorWidth

  const width = input.width
  if (typeof width !== 'number' || !Number.isFinite(width)) {
    return entries.map((entry) => entry.text).join(separator)
  }
  const limit = Math.max(0, Math.floor(width))
  if (limit === 0) return ''

  const active = [...entries]
  while (active.length > 1 && joinWidth(active) > limit) {
    let dropIndex = 0
    for (let index = 1; index < active.length; index += 1) {
      if ((active[index]?.priority ?? 0) <= (active[dropIndex]?.priority ?? 0)) dropIndex = index
    }
    active.splice(dropIndex, 1)
  }
  if (joinWidth(active) > limit) {
    return truncateByWidth(active[0]?.text ?? '', limit)
  }
  return active.map((entry) => entry.text).join(separator)
}

/** `renderStatusLine` 的别名。 */
export const formatStatusLine = renderStatusLine

/** 序列化状态栏配置为稳定 JSON 字符串（2 空格缩进 + 末尾换行）。 */
export function serializeStatusLineConfig(config?: StatusLineConfig | null): string {
  return `${JSON.stringify(normalizeStatusLineConfig(config), null, 2)}\n`
}

/** 反序列化状态栏配置：接受 JSON 字符串或对象，坏档/空串回落默认（绝不抛）。 */
export function parseStatusLineConfig(raw: unknown): NormalizedStatusLineConfig {
  let source: unknown = raw
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (trimmed === '') return normalizeStatusLineConfig()
    try {
      source = JSON.parse(trimmed)
    } catch {
      return normalizeStatusLineConfig()
    }
  }
  return normalizeStatusLineConfig(source)
}

/** `parseStatusLineConfig` 的别名。 */
export const deserializeStatusLineConfig = parseStatusLineConfig

/** 生成写入 TUI 偏好的单键补丁（`statusLine` 存 JSON 字符串）。 */
export function statusLinePrefsPatch(
  config?: StatusLineConfig | null,
): { readonly statusLine: string } {
  return { statusLine: serializeStatusLineConfig(config) }
}

/** 从 TUI 偏好对象读取 `statusLine`（缺键/坏档回落默认）。 */
export function readStatusLinePrefs(prefs: unknown): NormalizedStatusLineConfig {
  if (!isRecord(prefs)) return normalizeStatusLineConfig()
  return parseStatusLineConfig(prefs['statusLine'])
}
