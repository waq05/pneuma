#!/usr/bin/env node
/**
 * 会话回放观测脚本（2026-12-21，上下文/工具结果优化用）。
 *
 * 固定输出一份指标，方便优化前后对同一份会话日志做对比：
 *   - 重建后的历史：系统提示 / 工具结果 / 助手消息 / 用户消息 / world-state 上下文 的字符与估算 token；
 *   - 工具结果按工具拆分：调用次数、总字符、平均/最大、占比（含 read 次数）；
 *   - 自动压缩次数（日志里的 `summary` 记录条数）；
 *   - 前缀缓存：按同会话用量记录（`usage.jsonl`）统计请求数、输入 token、命中/未命中与命中率；
 *   - 工具定义：日志里没有 schema，用 `--tools-chars` 传入当前实测值（可选）。
 *
 * 重建口径尽量对齐 `Session.load`：world-state 拼抬头/尾注、`turn-aborted` 不丢正文、
 * assistant 计入工具调用参数、重复 callId 的工具结果只认首条、`rewind` 按人打用户消息截断
 *（含 keep=0）。坏 JSONL 行跳过，不是对象的行也跳过。
 *
 * 用法：
 *   node scripts/context-replay-report.mjs <session.jsonl> [--usage <usage.jsonl>] [--tools-chars 19721]
 *   node scripts/context-replay-report.mjs <session.jsonl> --json
 *   node scripts/context-replay-report.mjs --help
 *
 * 依赖构建产物里的 token 估算（`pnpm run build` 后可用）。
 */
import { existsSync, readFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

const USAGE =
  '用法：node scripts/context-replay-report.mjs <session.jsonl> [--usage <usage.jsonl>] [--tools-chars N] [--json] [--help]'

const args = process.argv.slice(2)
if (args.includes('--help') || args.includes('-h')) {
  console.log(USAGE)
  process.exit(0)
}

let json = false
let usageFileFlag
let toolsCharsRaw
const positional = []
for (let index = 0; index < args.length; index += 1) {
  const arg = args[index]
  if (arg === '--json') {
    json = true
    continue
  }
  if (arg === '--usage' || arg === '--tools-chars') {
    const value = args[index + 1]
    if (value === undefined || value.startsWith('--')) {
      console.error(`${arg} 需要一个值\n${USAGE}`)
      process.exit(2)
    }
    if (arg === '--usage') usageFileFlag = value
    else toolsCharsRaw = value
    index += 1
    continue
  }
  if (arg.startsWith('--usage=')) {
    usageFileFlag = arg.slice('--usage='.length)
    continue
  }
  if (arg.startsWith('--tools-chars=')) {
    toolsCharsRaw = arg.slice('--tools-chars='.length)
    continue
  }
  if (arg.startsWith('-')) {
    console.error(`不认识的参数：${arg}\n${USAGE}`)
    process.exit(2)
  }
  positional.push(arg)
}
if (positional.length !== 1) {
  console.error(USAGE)
  process.exit(2)
}
const sessionFile = positional[0]

let estimateTextTokens
let formatContextBatch
let TEAMMATE_REPORT_OPEN
let REVIEW_FINDINGS_OPEN
try {
  ;({ estimateTextTokens } = await import('../lib/core/token-estimate.js'))
  ;({ formatContextBatch } = await import('../lib/core/world-state.js'))
  ;({ TEAMMATE_REPORT_OPEN, REVIEW_FINDINGS_OPEN } = await import('../lib/core/team-board.js'))
} catch (error) {
  console.error(`读不到 lib/core 构建产物（先跑 pnpm run build）：${String(error)}`)
  process.exit(2)
}

/** 逐行解析 jsonl：坏行与不是对象的行跳过；文件读不了给可读错误并退 2。 */
function readJsonl(file) {
  let raw
  try {
    raw = readFileSync(file, 'utf8')
  } catch (error) {
    console.error(`读不了 ${file}：${error instanceof Error ? error.message : String(error)}`)
    process.exit(2)
  }
  const out = []
  for (const line of raw.split(/\r?\n/)) {
    if (line.trim() === '') continue
    try {
      const parsed = JSON.parse(line)
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) out.push(parsed)
    } catch {
      // 坏行不影响其余记录
    }
  }
  return out
}

const records = readJsonl(sessionFile)
const meta = records.find((record) => record.type === 'meta')
const sessionId = meta?.id ?? basename(sessionFile).replace(/\.jsonl$/, '')

// 与 Session.load 同口径重建最终历史（summary 截尾、rewind 截断、工具结果去重）。
/**
 * @type {Array<{
 *   role: 'user' | 'assistant' | 'tool'
 *   text: string
 *   reasoning?: string
 *   toolCallsText?: string
 *   name?: string
 *   contextKind?: string
 *   origin?: string
 * }>}
 */
let messages = []
let systemPromptText = ''
let compactions = 0
const repliedCalls = new Set()

const isContextMessage = (message) =>
  message.contextKind === 'world-state' || message.contextKind === 'turn-aborted'

/** 与 core/session.ts 的 isHumanUserMessage 同口径（rewind 截断点靠它）。 */
function isHumanUserMessage(message) {
  if (message.role !== 'user') return false
  if (isContextMessage(message)) return false
  if (message.origin === 'notice') return false
  return !message.text.startsWith(TEAMMATE_REPORT_OPEN) && !message.text.startsWith(REVIEW_FINDINGS_OPEN)
}

/** 与 core/session.ts 的 cutIndexBeforeUser 同口径；没有这一条返回 -1。 */
function cutIndexBeforeUser(list, keep) {
  let seen = 0
  for (let index = 0; index < list.length; index += 1) {
    if (!isHumanUserMessage(list[index])) continue
    if (seen === keep) return index
    seen += 1
  }
  return -1
}

for (const record of records) {
  switch (record.type) {
    case 'state': {
      if (record.id === 'system-prompt' && typeof record.payload?.text === 'string') {
        systemPromptText = record.payload.text
      }
      break
    }
    case 'user': {
      messages.push({
        role: 'user',
        text: String(record.text ?? ''),
        ...(record.origin === 'notice' ? { origin: 'notice' } : {}),
      })
      break
    }
    case 'context': {
      if (record.kind === 'turn-aborted') {
        messages.push({ role: 'user', text: String(record.text ?? ''), contextKind: 'turn-aborted' })
        break
      }
      const texts = (record.items ?? [])
        .map((item) => String(item.text ?? ''))
        .filter((text) => text.trim() !== '')
      if (texts.length === 0) break
      messages.push({ role: 'user', text: formatContextBatch(texts), contextKind: 'world-state' })
      break
    }
    case 'assistant': {
      const toolCalls = Array.isArray(record.toolCalls) && record.toolCalls.length > 0
        ? JSON.stringify(record.toolCalls)
        : ''
      messages.push({
        role: 'assistant',
        text: String(record.text ?? ''),
        reasoning: typeof record.reasoning === 'string' ? record.reasoning : '',
        toolCallsText: toolCalls,
      })
      break
    }
    case 'tool': {
      // Session.load 对同一 callId 只认首条（中断修复的合成件在前的场景）；
      // 重复记录模型看不到，也不算进工具结果统计。
      const callId = typeof record.callId === 'string' ? record.callId : ''
      if (callId !== '') {
        if (repliedCalls.has(callId)) break
        repliedCalls.add(callId)
      }
      messages.push({
        role: 'tool',
        name: String(record.name ?? 'unknown'),
        text: String(record.text ?? ''),
      })
      break
    }
    case 'summary': {
      compactions += 1
      const keep = Number.isInteger(record.keep) ? record.keep : 0
      const tail = keep > 0 ? messages.slice(-keep) : []
      messages = [{ role: 'user', text: String(record.text ?? '') }, ...tail]
      break
    }
    case 'rewind': {
      const keep = Number.isFinite(record.keep) && record.keep >= 0 ? Math.floor(record.keep) : 0
      const cut = cutIndexBeforeUser(messages, keep)
      if (cut >= 0) messages = messages.slice(0, cut)
      break
    }
    default:
      break
  }
}

const tokensOf = (text) => (text === '' ? 0 : estimateTextTokens(text))
const charsOf = (text) => text.length
const sum = (items, pick) => items.reduce((total, item) => total + pick(item), 0)

const userMessages = messages.filter((message) => message.role === 'user' && !isContextMessage(message))
const contextMessages = messages.filter((message) => message.role === 'user' && isContextMessage(message))
const assistantMessages = messages.filter((message) => message.role === 'assistant')
const toolMessages = messages.filter((message) => message.role === 'tool')

const systemChars = charsOf(systemPromptText)
const systemTokens = tokensOf(systemPromptText)
const userChars = sum(userMessages, (message) => charsOf(message.text))
const contextChars = sum(contextMessages, (message) => charsOf(message.text))
const assistantChars = sum(
  assistantMessages,
  (message) => charsOf(message.text) + charsOf(message.reasoning ?? '') + charsOf(message.toolCallsText ?? ''),
)
const toolChars = sum(toolMessages, (message) => charsOf(message.text))
const toolCharsRead = sum(
  toolMessages.filter((message) => message.name === 'read'),
  (message) => charsOf(message.text),
)

const userTokens = sum(userMessages, (message) => tokensOf(message.text))
const contextTokens = sum(contextMessages, (message) => tokensOf(message.text))
const assistantTokens = sum(
  assistantMessages,
  (message) =>
    tokensOf(message.text) + tokensOf(message.reasoning ?? '') + tokensOf(message.toolCallsText ?? ''),
)
const toolTokens = sum(toolMessages, (message) => tokensOf(message.text))
const messageTokens = userTokens + contextTokens + assistantTokens + toolTokens
const totalTokens = systemTokens + messageTokens

const toolStats = new Map()
for (const message of toolMessages) {
  const name = message.name ?? 'unknown'
  const stat = toolStats.get(name) ?? { calls: 0, chars: 0, max: 0 }
  const length = message.text.length
  stat.calls += 1
  stat.chars += length
  stat.max = Math.max(stat.max, length)
  toolStats.set(name, stat)
}

let toolDefinitionsChars = null
const parsedToolsChars = toolsCharsRaw === undefined ? null : Number(toolsCharsRaw)
if (Number.isFinite(parsedToolsChars) && parsedToolsChars > 0) toolDefinitionsChars = parsedToolsChars
const toolsTokens = toolDefinitionsChars === null ? null : Math.round(toolDefinitionsChars * 0.65)

// 用量：按会话 id 过滤；主请求（无 k）才计前缀缓存命中率。
let usageFile = usageFileFlag
if (usageFile === undefined) {
  const candidates = [
    process.env.DSC_HOME ? join(process.env.DSC_HOME, 'usage', 'usage.jsonl') : undefined,
    join(dirname(sessionFile), '..', '..', 'usage', 'usage.jsonl'),
  ].filter(Boolean)
  usageFile = candidates.find((candidate) => existsSync(candidate))
}
const usage = { available: false, requests: 0, inputTokens: 0, cacheHitTokens: 0, cacheMissTokens: 0, hitRate: null }
if (usageFile !== undefined && existsSync(usageFile)) {
  const rows = readJsonl(usageFile).filter((row) => row.sid === sessionId && row.k === undefined)
  usage.available = rows.length > 0
  usage.requests = rows.length
  usage.inputTokens = sum(rows, (row) => Number(row.i) || 0)
  usage.cacheHitTokens = sum(rows, (row) => Number(row.ch) || 0)
  usage.cacheMissTokens = sum(rows, (row) => Number(row.cm) || 0)
  const denom = usage.cacheHitTokens + usage.cacheMissTokens
  usage.hitRate = denom > 0 ? usage.cacheHitTokens / denom : null
}

const toolBreakdown = [...toolStats.entries()]
  .map(([name, stat]) => ({
    name,
    calls: stat.calls,
    chars: stat.chars,
    avgChars: stat.calls > 0 ? Math.round(stat.chars / stat.calls) : 0,
    maxChars: stat.max,
    share: toolChars > 0 ? stat.chars / toolChars : 0,
  }))
  .sort((left, right) => right.chars - left.chars)

const report = {
  session: { id: sessionId, file: sessionFile },
  messages: {
    count: messages.length,
    user: { count: userMessages.length, chars: userChars, tokens: Math.round(userTokens) },
    context: { count: contextMessages.length, chars: contextChars, tokens: Math.round(contextTokens) },
    assistant: { count: assistantMessages.length, chars: assistantChars, tokens: Math.round(assistantTokens) },
    tool: { count: toolMessages.length, chars: toolChars, tokens: Math.round(toolTokens) },
  },
  systemPrompt: { chars: systemChars, tokens: Math.round(systemTokens) },
  toolDefinitions: toolDefinitionsChars === null ? null : { chars: toolDefinitionsChars, tokens: toolsTokens },
  total: {
    chars: systemChars + userChars + contextChars + assistantChars + toolChars,
    tokens: Math.round(totalTokens),
    toolShare: totalTokens > 0 ? Math.round((toolTokens / totalTokens) * 1000) / 10 : 0,
  },
  readCalls: toolStats.get('read')?.calls ?? 0,
  readChars: toolCharsRead,
  compactions,
  usage,
  tools: toolBreakdown,
}

if (json) {
  console.log(JSON.stringify(report, null, 2))
  process.exit(0)
}

const pct = (value) => `${(value * 100).toFixed(1)}%`
console.log(`会话 ${sessionId}（${sessionFile}）`)
console.log(`历史 ${messages.length} 条，估算总计 ${report.total.tokens} token（${report.total.chars} 字符）`)
console.log(
  `  系统提示 ${Math.round(systemTokens)} (${systemChars} 字符)｜工具结果 ${Math.round(toolTokens)} (${toolChars} 字符，占总计 ${report.total.toolShare}%)｜` +
    `助手 ${Math.round(assistantTokens)}｜用户 ${Math.round(userTokens)}｜world-state 上下文 ${Math.round(contextTokens)}`,
)
if (report.toolDefinitions !== null) {
  console.log(`  工具定义 ${report.toolDefinitions.tokens} token（${report.toolDefinitions.chars} 字符，按 0.65 token/字符估）`)
} else {
  console.log('  工具定义 （未提供 --tools-chars，日志里不存 schema）')
}
console.log(`自动压缩 ${compactions} 次`)
if (usage.available) {
  console.log(
    `前缀缓存：${usage.requests} 次主请求，输入 ${usage.inputTokens} token，命中 ${usage.cacheHitTokens}，未命中 ${usage.cacheMissTokens}` +
      `（命中率 ${usage.hitRate === null ? '—' : pct(usage.hitRate)}）`,
  )
} else {
  console.log('前缀缓存：（没找到该会话的 usage 记录）')
}
console.log(`read 调用 ${report.readCalls} 次，共 ${toolCharsRead} 字符`)
console.log('工具结果拆分：')
for (const row of toolBreakdown.slice(0, 12)) {
  console.log(
    `  ${row.name.padEnd(14)} ${String(row.calls).padStart(4)} 次  ${String(row.chars).padStart(7)} 字符  ` +
      `均 ${String(row.avgChars).padStart(5)}  最大 ${String(row.maxChars).padStart(6)}  占 ${pct(row.share)}`,
  )
}
