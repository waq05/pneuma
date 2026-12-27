/**
 * TUI 错误文案的「人话化」：把模型端点抛上来的原始报错折成一句可行动的话。
 *
 * 为什么只在 TUI 渲染层做：同一条错误在桌面端有卡片、重试行与设置入口配合展示，
 * TUI 只有一行 `ⓘ 错误：…`，直接照抄 `fetch failed` / `HTTP 401` 用户不知道下一步
 * 该点哪里。这里只改展示，不改落盘原文（会话记录与排障仍保留原始错误）。
 *
 * @module dsc-tui/app/error-humanize
 */

/** 一条条目的展示文本：只有 `system` + `error` 走人话化，其余原样（布局/选区/搜索共用）。 */
export function displayTextOf(entry: { kind: string; level?: string; text: string }): string {
  return entry.kind === 'system' && entry.level === 'error' ? humanizeTuiError(entry.text) : entry.text
}

/** 把多行错误压成一行，最多保留 `limit` 个字符（原始错误摘要用）。 */
function oneLine(text: string, limit = 400): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > limit ? `${flat.slice(0, limit)}…` : flat
}

/** 原始错误里有没有出现某个网络层错误码 / 关键字。 */
function hasAny(text: string, patterns: readonly RegExp[]): boolean {
  return patterns.some((pattern) => pattern.test(text))
}

/**
 * 把一条错误文本换成可行动的说明；认不出的错误原样返回。
 *
 * 入参可以是带 `错误：` 前缀的完整 system 条目文本，也可以是不带前缀的原始错误。
 */
export function humanizeTuiError(text: string): string {
  const prefixed = /^错误[：:]\s*/.test(text)
  const raw = text.replace(/^错误[：:]\s*/, '').trim()
  if (raw === '') return text
  const suffix = `（原始错误：${oneLine(raw)}）`
  const wrap = (hint: string): string => `${prefixed ? '错误：' : ''}${hint}${suffix}`

  if (/\bHTTP\s+401\b|\bUnauthorized\b|invalid[_\s-]?api[_\s-]?key/i.test(raw)) {
    return wrap('模型端点拒绝鉴权（401）：在「设置 → 模型」里检查 API Key 是否填对、是否过期')
  }
  if (/\bHTTP\s+403\b|\bForbidden\b/i.test(raw)) {
    return wrap('模型端点拒绝访问（403）：检查 API Key 权限、账号状态或端点访问限制')
  }
  if (/\bHTTP\s+429\b|rate[_\s-]?limit|too many requests/i.test(raw)) {
    return wrap('模型端点限流（429）：稍等片刻再试，或换一个端点 / 模型')
  }
  if (/\bHTTP\s+404\b|model[_\s-]?not[_\s-]?found|model[^\n]{0,80}does not exist/i.test(raw)) {
    return wrap('模型端点或模型名不存在（404）：在「设置 → 模型」里核对 Base URL 与模型名')
  }
  if (
    /context.{0,24}(length|window)|maximum.{0,20}context|(prompt|input).{0,20}too long|too many (tokens|输入)|上下文.{0,10}(长度|超)|length limit/i.test(
      raw,
    )
  ) {
    return wrap('上下文超出模型窗口：输入 /compact 压缩历史，或换一个窗口更大的模型')
  }
  if (/\bHTTP\s+5\d\d\b|bad gateway|service unavailable|gateway time-?out/i.test(raw)) {
    return wrap('模型服务端暂时出错：稍后重试，或换一个端点')
  }
  if (/连接超时|connect(?:ion)?\s*timeout|ETIMEDOUT|请求超时|request timeout/i.test(raw)) {
    return wrap('连接模型端点超时：检查网络 / 代理，或调大 llm 连接超时')
  }
  if (/流空闲超过|流中断|stream interrupted|stream idle/i.test(raw)) {
    return wrap('模型流式响应中断：稍后重试；反复出现请检查网络或代理')
  }
  if (
    hasAny(raw, [
      /连接失败/,
      /fetch failed/i,
      /ECONNREFUSED/,
      /ECONNRESET/,
      /ENOTFOUND/,
      /EAI_AGAIN/,
      /network[_\s-]?error/i,
    ])
  ) {
    return wrap('连不上模型端点：检查「设置 → 模型」里的 Base URL 与网络，或运行 /doctor 体检')
  }
  if (
    /certificate|self[_\s-]?signed|\bTLS\b|\bSSL\b/i.test(raw) &&
    /(fetch|https?|请求|连接|模型|endpoint|proxy|代理)/i.test(raw)
  ) {
    return wrap('TLS 证书校验失败：检查代理证书或系统时间')
  }
  return text
}
