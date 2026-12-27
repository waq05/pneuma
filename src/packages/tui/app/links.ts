/**
 * 链接解析、OSC 8 合成与打开命令构造。
 *
 * 安全口径：
 * - `sanitizeLinkUrl` 拒绝控制字符、超过 8 KiB 的目的地、以及除
 *   `http/https/mailto/file/agent` 之外的 scheme；相对路径与 Windows 盘符路径放行；
 * - OSC 8 只对净化后的 URL 生成，危险 URL 返回空串/原文本；OSC 8 序列不参与显示宽度；
 * - `openLink` 不直接 spawn 任何进程：没有注入 `opener` 时只返回构造好的命令与目标，
 *   本地文件（`document`）解码 `file://` 后传路径，网页链接传 URL。
 *
 * @module dsc-tui/app/links
 */
import { displayWidth } from './display-width.js'

/** URL 目的地上限（UTF-8 字节）。 */
export const MAX_LINK_URL_BYTES = 8 * 1024

export type LinkKind = 'link' | 'document' | 'agent'

export interface UrlMatch {
  /** 净化后的 URL。 */
  url: string
  /** 在输入文本中的 UTF-16 起始偏移（含）。 */
  start: number
  /** 在输入文本中的 UTF-16 结束偏移（不含）。 */
  end: number
}

export interface LinkInfo {
  url: string
  kind: LinkKind
}

/** 带可选链接元数据的文本片段；拼接起来就是显示文本。 */
export interface LinkSpan {
  text: string
  link?: LinkInfo
}

export interface LinkHit {
  span: LinkSpan
  url: string
  kind: LinkKind
  /** 链接在整行显示坐标中的起始列（0 基）。 */
  startCol: number
  /** 链接在整行显示坐标中的结束列（不含）。 */
  endCol: number
}

export interface OpenCommand {
  command: string
  args: string[]
  /** 实际传给命令的目标：URL 原样，本地文件为解码后的路径。 */
  target: string
  kind: LinkKind
}

export type LinkOpenerResult = boolean | void | { ok?: boolean; error?: string }

export type LinkOpener = (target: string, info: OpenLinkInfo) => LinkOpenerResult

export interface OpenLinkInfo {
  url: string
  kind: LinkKind
  target: string
  command: OpenCommand | null
}

export interface OpenLinkDeps {
  /** 默认 `process.platform`。 */
  platform?: string
  /** 注入的打开器；不传则只做校验与命令构造，不执行。 */
  opener?: LinkOpener
  /** 本地文件二次确认回调；返回 true 才允许交给 opener。 */
  confirm?: (info: OpenLinkInfo) => boolean
}

export interface OpenLinkResult {
  ok: boolean
  url: string | null
  kind: LinkKind | null
  target?: string
  command?: OpenCommand | null
  policy?: LinkOpenPolicy
  code?: LinkPolicyCode
  /** policy=confirm 但调用方未提供 confirm 回调（或确认被拒绝）。 */
  needsConfirm?: boolean
  error?: string
}

/** 打开链接的裁决：远程链接直接放行；本地文件需确认；可执行文件 / UNC 直接拒绝。 */
export type LinkOpenPolicy = 'allow' | 'confirm' | 'block'

export interface LinkPolicyDecision {
  policy: LinkOpenPolicy
  code?: LinkPolicyCode
  reason?: string
}

export type LinkPolicyCode = 'invalid' | 'unc' | 'executable' | 'local'

const ALLOWED_SCHEMES = new Set(['http', 'https', 'mailto', 'file', 'agent'])
const CONTROL_PATTERN = /[\u0000-\u001f\u007f-\u009f]/
const WINDOWS_DRIVE_PATH = /^[A-Za-z]:[\\/]/
/**
 * 本地文件里可直接执行 / 会被系统当作程序或脚本打开的扩展名（不区分大小写）。
 * 模型输出里的本地链接一律先过 linkOpenPolicy：这些扩展名直接拒绝，不交给 ShellExecute。
 */
const EXECUTABLE_EXTENSIONS = new Set([
  '.exe',
  '.bat',
  '.cmd',
  '.com',
  '.pif',
  '.scr',
  '.msi',
  '.msp',
  '.mst',
  '.lnk',
  '.url',
  '.ps1',
  '.psm1',
  '.psd1',
  '.vbs',
  '.vbe',
  '.js',
  '.jse',
  '.wsf',
  '.wsh',
  '.hta',
  '.cpl',
  '.reg',
  '.jar',
  '.app',
  '.command',
  '.sh',
  '.bash',
  '.zsh',
  '.fish',
  '.py',
  '.pl',
  '.rb',
  '.rbw',
  '.vb',
  '.dll',
  '.sys',
  '.ocx',
])
const BARE_URL_PATTERN = /\bhttps?:\/\/[^\s<>"'`]+/gi
const MARKDOWN_LINK_PATTERN =
  /\[([^\]\n]+)\]\(\s*((?:<[^<>\n]+>)|(?:[^()\s]|\([^()\s]*\))+)(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)/g
const OSC8_PATTERN = /\x1b\]8;[^;\x07\x1b\x9c]*;[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)/g

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

/**
 * 净化并校验链接目的地；不合法返回 `null`。
 *
 * - 去首尾空白；空串、含 C0/C1 控制字符、UTF-8 超过 8 KiB 的拒绝；
 * - 放行 `http/https/mailto/file/agent` 与相对路径、Windows 盘符路径；
 * - 其余 scheme（`javascript:`、`data:`、`vbscript:` 等）一律拒绝。
 */
export function sanitizeLinkUrl(url: string): string | null {
  if (typeof url !== 'string') return null
  const trimmed = url.trim()
  if (trimmed === '') return null
  if (CONTROL_PATTERN.test(trimmed)) return null
  if (Buffer.byteLength(trimmed, 'utf8') > MAX_LINK_URL_BYTES) return null
  if (WINDOWS_DRIVE_PATH.test(trimmed)) return trimmed
  // UNC / 扩展长度路径（\\host\share、\\?\C:\...、//host/share）先放行到
  // linkOpenPolicy，由策略层给出明确的 UNC 拒绝原因（而不是按未知 scheme 拒绝）。
  if (trimmed.startsWith('\\\\') || trimmed.startsWith('//')) return trimmed

  const schemeMatch = /^([^/?#]*):/.exec(trimmed)
  if (schemeMatch !== null) {
    const rawScheme = schemeMatch[1] ?? ''
    // 冒号前的部分必须是合法 scheme 名；带空白/零宽字符的混淆写法一律拒绝。
    if (!/^[A-Za-z][A-Za-z0-9+.-]*$/.test(rawScheme)) return null
    const scheme = rawScheme.toLowerCase()
    if (!ALLOWED_SCHEMES.has(scheme)) return null
    return trimmed
  }
  return trimmed
}

/** 判断链接类别：网页类、本地文档/路径、子代理链接；非法 URL 返回 `null`。 */
export function linkKind(url: string): LinkKind | null {
  const safe = sanitizeLinkUrl(url)
  if (safe === null) return null
  if (WINDOWS_DRIVE_PATH.test(safe)) return 'document'
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(safe)?.[1]?.toLowerCase()
  if (scheme === undefined) return 'document'
  if (scheme === 'agent') return 'agent'
  if (scheme === 'file') return 'document'
  if (scheme === 'http' || scheme === 'https' || scheme === 'mailto') return 'link'
  return null
}

function trimUrlCandidate(raw: string): string {
  let url = raw
  while (url.length > 0) {
    const last = url[url.length - 1] ?? ''
    if ('.,;:!?'.includes(last)) {
      url = url.slice(0, -1)
      continue
    }
    if (last === ')' || last === ']' || last === '}') {
      const open = last === ')' ? '(' : last === ']' ? '[' : '{'
      let opens = 0
      let closes = 0
      for (const char of url) {
        if (char === open) opens += 1
        else if (char === last) closes += 1
      }
      if (closes > opens) {
        url = url.slice(0, -1)
        continue
      }
    }
    break
  }
  return url
}

/** 提取文本中的裸 http(s) URL（自动剥掉句末标点与不配对的右括号）。 */
export function extractUrls(text: string): UrlMatch[] {
  if (typeof text !== 'string' || text === '') return []
  const matches: UrlMatch[] = []
  for (const match of text.matchAll(BARE_URL_PATTERN)) {
    const raw = match[0]
    const candidate = trimUrlCandidate(raw)
    const safe = sanitizeLinkUrl(candidate)
    if (safe === null) continue
    const start = match.index ?? 0
    matches.push({ url: safe, start, end: start + safe.length })
  }
  return matches
}

interface LinkCandidate {
  start: number
  end: number
  display: string
  link: LinkInfo
}

interface Range {
  start: number
  end: number
}

function overlapsAny(start: number, end: number, ranges: readonly Range[]): boolean {
  for (const range of ranges) {
    if (start < range.end && end > range.start) return true
  }
  return false
}

/**
 * 把一段文本切成带链接元数据的 spans。
 *
 * 支持两种写法：
 * - 裸 `http(s)://...` URL；
 * - Markdown `[文本](目标)`，输出只保留 `文本` 作为链接 span 的显示文本，目标放进
 *   `link.url`（目标被拒绝时保留原始 Markdown 文本，不生成链接）。
 *
 * 输出的 `spans.map((span) => span.text).join('')` 是去掉了合法 Markdown 链接语法的显示文本。
 */
export function linkifyText(text: string): LinkSpan[] {
  if (typeof text !== 'string' || text === '') return []

  const candidates: LinkCandidate[] = []
  const blocked: Range[] = []

  for (const match of text.matchAll(MARKDOWN_LINK_PATTERN)) {
    const start = match.index ?? 0
    const end = start + match[0].length
    const imagePrefix = start > 0 && text[start - 1] === '!'
    if (imagePrefix) {
      blocked.push({ start: start - 1, end })
      continue
    }
    const label = match[1] ?? ''
    let target = match[2] ?? ''
    if (target.startsWith('<') && target.endsWith('>')) target = target.slice(1, -1)
    const safe = sanitizeLinkUrl(target)
    const kind = safe === null ? null : linkKind(safe)
    if (safe === null || kind === null) {
      blocked.push({ start, end })
      continue
    }
    candidates.push({
      start,
      end,
      display: label,
      link: { url: safe, kind },
    })
  }

  const markdownRanges: Range[] = candidates.map((candidate) => ({
    start: candidate.start,
    end: candidate.end,
  }))
  const allBlocked = [...blocked, ...markdownRanges]

  for (const match of text.matchAll(BARE_URL_PATTERN)) {
    const rawStart = match.index ?? 0
    const rawEnd = rawStart + match[0].length
    if (overlapsAny(rawStart, rawEnd, allBlocked)) continue
    const candidate = trimUrlCandidate(match[0])
    const safe = sanitizeLinkUrl(candidate)
    const kind = safe === null ? null : linkKind(safe)
    if (safe === null || kind === null) continue
    candidates.push({
      start: rawStart,
      end: rawStart + candidate.length,
      display: safe,
      link: { url: safe, kind },
    })
  }

  candidates.sort((left, right) => left.start - right.start)

  const spans: LinkSpan[] = []
  let cursor = 0
  for (const candidate of candidates) {
    if (candidate.start < cursor) continue
    if (candidate.start > cursor) spans.push({ text: text.slice(cursor, candidate.start) })
    spans.push({ text: candidate.display, link: candidate.link })
    cursor = candidate.end
  }
  if (cursor < text.length) spans.push({ text: text.slice(cursor) })
  return spans
}

/** 生成 OSC 8 开始序列；URL 非法/含控制符时返回空串。 */
export function osc8Open(url: string): string {
  const safe = sanitizeLinkUrl(url)
  if (safe === null) return ''
  return `\x1b]8;;${safe}\x07`
}

/** 生成 OSC 8 关闭序列。 */
export function osc8Close(): string {
  return '\x1b]8;;\x07'
}

/** 用 OSC 8 包裹文本；URL 非法时原样返回文本。 */
export function wrapOsc8(text: string, url: string): string {
  const open = osc8Open(url)
  if (open === '') return text
  return `${open}${text}${osc8Close()}`
}

/** 去掉文本中的 OSC 8 序列（支持 BEL、ST 与 C1 ST 终止符）。 */
export function stripOsc8(text: string): string {
  return text.replace(OSC8_PATTERN, '')
}

/**
 * 按显示列命中链接 span。
 *
 * 逐 span 累加 `displayWidth(stripOsc8(span.text))`，OSC 8 序列不占宽度；命中返回
 * 链接区间与元数据，未命中返回 `null`。
 */
export function findLinkAt(spans: readonly LinkSpan[], col: number): LinkHit | null {
  if (!Number.isFinite(col) || col < 0) return null
  let cursor = 0
  for (const span of spans) {
    if (col < cursor) return null
    const width = displayWidth(stripOsc8(span.text))
    const endCol = cursor + width
    if (span.link !== undefined && col >= cursor && col < endCol) {
      return {
        span,
        url: span.link.url,
        kind: span.link.kind,
        startCol: cursor,
        endCol,
      }
    }
    cursor = endCol
  }
  return null
}

function fileUrlToPath(url: string, platform: string): string {
  let rest = url.slice('file:'.length)
  if (rest.startsWith('//')) {
    rest = rest.slice(2)
    if (/^[A-Za-z]:[\\/]/.test(rest)) {
      rest = `/${rest}`
    } else {
      const slash = rest.indexOf('/')
      if (slash > 0) rest = rest.slice(slash)
      else if (slash < 0) rest = ''
    }
  }
  if (platform.toLowerCase() === 'win32') {
    if (/^\/[A-Za-z]:/.test(rest)) rest = rest.slice(1)
    rest = rest.replace(/\//g, '\\')
  }
  try {
    return decodeURIComponent(rest)
  } catch {
    return rest
  }
}

function openTargetFor(safeUrl: string, kind: LinkKind, platform: string): string {
  if (kind === 'document' && /^file:/i.test(safeUrl)) {
    return fileUrlToPath(safeUrl, platform)
  }
  return safeUrl
}

/** `file://server/share/...` 这类带主机名的 file URL 实际走 UNC / 远程共享。 */
function fileUrlHasRemoteHost(url: string): boolean {
  const match = /^file:\/\/(.*)$/i.exec(url)
  if (match === null) return false
  const rest = match[1] ?? ''
  // file://C:/... 是本地盘符（不是主机名）。
  if (/^[A-Za-z]:[\\/]/.test(rest)) return false
  const slash = rest.indexOf('/')
  const host = slash < 0 ? rest : rest.slice(0, slash)
  return host !== '' && host.toLowerCase() !== 'localhost'
}

/** 判断本地目标是不是 UNC 路径（含 `\\?\` / `\\.\` 扩展前缀与 `//host/share` 变体）。 */
export function isUncPath(target: string): boolean {
  if (typeof target !== 'string') return false
  const trimmed = target.trim()
  if (trimmed === '') return false
  if (trimmed.startsWith('\\\\') || trimmed.startsWith('//')) return true
  // fileUrlToPath 在 POSIX 下会保留 // 开头；Windows 下解码后同样以 \\ 开头。
  return /^file:\/\/(?!\/|[A-Za-z]:[\\/]|[Ll][Oo][Cc][Aa][Ll][Hh][Oo][Ss][Tt][\\/])/.test(trimmed)
}

function executableExtensionOf(target: string): string | null {
  if (typeof target !== 'string' || target === '') return null
  // 去掉 Windows 容忍的尾部空格 / 点（x.exe. 仍会被当 exe 执行）与 URL 查询 / 片段。
  const withoutQuery = target.trim().replace(/[?#].*$/u, '')
  const cleaned = withoutQuery.replace(/[\s.]+$/u, '')
  const base = cleaned.split(/[\\/]/).pop() ?? cleaned
  const dot = base.lastIndexOf('.')
  if (dot <= 0) return null
  const ext = base.slice(dot).toLowerCase()
  return EXECUTABLE_EXTENSIONS.has(ext) ? ext : null
}

/**
 * 判断一次链接打开应该放行、二次确认还是拒绝（纯函数）。
 *
 * - `http/https/mailto/agent` 远程链接：`allow`；
 * - 本地路径 / `file:`：可执行扩展名 → `block`（code=executable）；UNC / 远程 file 主机
 *   → `block`（code=unc）；其余本地文件 → `confirm`（弹一次确认后才交给 opener）；
 * - 非法 / 未知 scheme → `block`（code=invalid）。
 */
export function linkOpenPolicy(
  url: string,
  platform: string = process.platform,
): LinkPolicyDecision {
  const safe = sanitizeLinkUrl(url)
  const kind = safe === null ? null : linkKind(safe)
  if (safe === null || kind === null) {
    return { policy: 'block', code: 'invalid', reason: '不支持的链接' }
  }
  if (kind !== 'document') return { policy: 'allow' }
  if (/^file:/i.test(safe) && fileUrlHasRemoteHost(safe)) {
    return { policy: 'block', code: 'unc', reason: '拒绝打开远程共享（UNC）路径' }
  }
  const target = openTargetFor(safe, kind, platform)
  if (isUncPath(target) || isUncPath(safe)) {
    return { policy: 'block', code: 'unc', reason: '拒绝打开远程共享（UNC）路径' }
  }
  const ext = executableExtensionOf(target) ?? executableExtensionOf(safe)
  if (ext !== null) {
    return { policy: 'block', code: 'executable', reason: `拒绝打开可执行文件（${ext}）` }
  }
  return { policy: 'confirm', code: 'local', reason: '本地文件，打开前需要确认' }
}

/**
 * 构造打开命令，不执行。
 *
 * 可执行文件 / UNC 路径直接返回 null（见 linkOpenPolicy）；本地普通文件仍需调用方做确认。
 * darwin 用 `open`，win32 用 `rundll32.exe url.dll,FileProtocolHandler <target>`（不经
 * cmd/shell 解析，target 里的 `&`、`|` 等元字符只作为单个参数传递），其余平台用
 * `xdg-open`；本地文档（含 `file://` URL）会先解码成文件路径。
 */
export function openCommandFor(url: string, platform: string = process.platform): OpenCommand | null {
  const safe = sanitizeLinkUrl(url)
  const kind = safe === null ? null : linkKind(safe)
  if (safe === null || kind === null) return null
  if (linkOpenPolicy(safe, platform).policy === 'block') return null
  const target = openTargetFor(safe, kind, platform)
  const p = platform.toLowerCase()
  if (p === 'darwin') return { command: 'open', args: [target], target, kind }
  if (p === 'win32') {
    return { command: 'rundll32.exe', args: ['url.dll,FileProtocolHandler', target], target, kind }
  }
  return { command: 'xdg-open', args: [target], target, kind }
}

/**
 * 安全打开链接：校验 URL、按策略拦截 / 二次确认、解析目标、调用注入的 opener。
 *
 * 没有 opener 时不执行任何操作，只返回已构造的 `command` / `target` 供调用方自行执行。
 */
export function openLink(url: string, deps: OpenLinkDeps = {}): OpenLinkResult {
  const safe = sanitizeLinkUrl(url)
  const kind = safe === null ? null : linkKind(safe)
  if (safe === null || kind === null) {
    return {
      ok: false,
      url: null,
      kind: null,
      policy: 'block',
      code: 'invalid',
      error: 'invalid or unsupported link url',
    }
  }
  const platform = deps.platform ?? process.platform
  const decision = linkOpenPolicy(safe, platform)
  if (decision.policy === 'block') {
    return {
      ok: false,
      url: safe,
      kind,
      policy: 'block',
      ...(decision.code === undefined ? {} : { code: decision.code }),
      error: decision.reason ?? 'blocked link',
    }
  }
  const command = openCommandFor(safe, platform)
  const target = command?.target ?? safe
  const info: OpenLinkInfo = { url: safe, kind, target, command }
  if (decision.policy === 'confirm') {
    if (deps.confirm === undefined) {
      return {
        ok: false,
        url: safe,
        kind,
        target,
        command,
        policy: 'confirm',
        needsConfirm: true,
        error: 'local file requires confirmation',
      }
    }
    let confirmed = false
    try {
      confirmed = deps.confirm(info) === true
    } catch (error) {
      return {
        ok: false,
        url: safe,
        kind,
        target,
        command,
        policy: 'confirm',
        error: `confirm failed: ${errorMessage(error)}`,
      }
    }
    if (!confirmed) {
      return {
        ok: false,
        url: safe,
        kind,
        target,
        command,
        policy: 'confirm',
        error: 'local file opening cancelled',
      }
    }
  }
  if (deps.opener === undefined) {
    return {
      ok: false,
      url: safe,
      kind,
      target,
      command,
      policy: decision.policy,
      error: 'no opener provided',
    }
  }
  try {
    const result = deps.opener(target, info)
    if (result === false) {
      return {
        ok: false,
        url: safe,
        kind,
        target,
        command,
        policy: decision.policy,
        error: 'opener returned false',
      }
    }
    if (result !== undefined && result !== null && typeof result === 'object' && result.ok === false) {
      return {
        ok: false,
        url: safe,
        kind,
        target,
        command,
        policy: decision.policy,
        error: result.error ?? 'opener failed',
      }
    }
    return { ok: true, url: safe, kind, target, command, policy: decision.policy }
  } catch (error) {
    return {
      ok: false,
      url: safe,
      kind,
      target,
      command,
      policy: decision.policy,
      error: `opener failed: ${errorMessage(error)}`,
    }
  }
}
