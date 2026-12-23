/**
 * `.rules` 规则文件仓库（P2）：读 `$DSC_HOME/rules/*.rules`、旧 JSON `policy.rules` 迁移、
 * 以及把审批通过的前缀规则写回 codex 兼容文本。
 *
 * 文件层只负责 IO/合并/迁移；语法与匹配在 `rules.ts`，两边都保持纯逻辑可测。
 *
 * @module dsc/core/security/rules-store
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  mergeRulesDocuments,
  parseRulesSource,
  type ExecPolicyDecision,
  type ParseRulesOptions,
  type PatternToken,
  type PrefixRuleDef,
  type RulesDocument,
} from './rules.js'

/** 规则目录：`$DSC_HOME/rules`（codex 的 `$CODEX_HOME/rules` 同位）。 */
export function rulesDirectory(dscHome: string): string {
  return join(dscHome, 'rules')
}

/** 默认规则文件名（用户手改的兜底文件；其它 `*.rules` 按文件名字典序加载）。 */
export const DEFAULT_RULES_FILENAME = 'default.rules'

const directoryCache = new Map<string, { signature: string; doc: RulesDocument }>()

/** 自检/需要立即重读时清掉目录缓存。 */
export function clearRulesDirectoryCache(): void {
  directoryCache.clear()
}

/**
 * 加载目录下的全部 `.rules` 文件（文件名字典序）。
 * 按目录文件列表 + mtime/size 缓存，避免每条命令/每个网络请求都同步读盘解析；
 * 目录不存在 = 空规则集（首次使用/未启用规则是正常状态，不算错误）。
 */
export function loadRulesDirectory(dir: string, options: ParseRulesOptions = {}): RulesDocument {
  if (!existsSync(dir)) {
    directoryCache.delete(dir)
    return { rules: [], networkRules: [], hostExecutables: new Map(), problems: [] }
  }
  let names: string[]
  try {
    names = readdirSync(dir).filter((name) => name.toLowerCase().endsWith('.rules')).sort()
  } catch (error) {
    return {
      rules: [],
      networkRules: [],
      hostExecutables: new Map(),
      problems: [`读规则目录 ${dir} 失败：${error instanceof Error ? error.message : String(error)}`],
    }
  }
  const signatureParts: string[] = []
  for (const name of names) {
    try {
      const info = statSync(join(dir, name))
      signatureParts.push(`${name}:${String(info.mtimeMs)}:${String(info.size)}`)
    } catch {
      signatureParts.push(`${name}:missing`)
    }
  }
  const signature = `${options.allowPromptUser === true ? 'pu1' : 'pu0'}|${signatureParts.join('|')}`
  const cached = directoryCache.get(dir)
  if (cached !== undefined && cached.signature === signature) return cached.doc
  const docs: RulesDocument[] = []
  for (const name of names) {
    const file = join(dir, name)
    try {
      docs.push(parseRulesSource(readFileSync(file, 'utf8'), name, options))
    } catch (error) {
      docs.push({
        rules: [],
        networkRules: [],
        hostExecutables: new Map(),
        problems: [`读规则文件 ${file} 失败：${error instanceof Error ? error.message : String(error)}`],
      })
    }
  }
  const merged = mergeRulesDocuments(docs)
  directoryCache.set(dir, { signature, doc: merged })
  return merged
}

/** 把一条前缀规则序列化成 codex `.rules` 文本（decision/justification/match/not_match 全保留）。 */
export function formatPrefixRule(rule: {
  pattern: readonly PatternToken[]
  decision: ExecPolicyDecision
  justification?: string
  canonicalMatching?: boolean
  match?: readonly (string | readonly string[])[]
  notMatch?: readonly (string | readonly string[])[]
}): string {
  const lines: string[] = []
  const patternText = `[${rule.pattern.map((token) => JSON.stringify(token)).join(', ')}]`
  lines.push(`prefix_rule(`)
  lines.push(`    pattern = ${patternText},`)
  lines.push(`    decision = ${JSON.stringify(rule.decision)},`)
  if (rule.justification !== undefined) {
    lines.push(`    justification = ${JSON.stringify(rule.justification)},`)
  }
  if (rule.canonicalMatching === true) lines.push('    canonical_matching = True,')
  if (rule.match !== undefined && rule.match.length > 0) {
    lines.push(`    match = [${rule.match.map(formatExample).join(', ')}],`)
  }
  if (rule.notMatch !== undefined && rule.notMatch.length > 0) {
    lines.push(`    not_match = [${rule.notMatch.map(formatExample).join(', ')}],`)
  }
  lines.push(')')
  return lines.join('\n')
}

function formatExample(example: string | readonly string[]): string {
  if (typeof example === 'string') return JSON.stringify(example)
  return `[${example.map((token) => JSON.stringify(token)).join(', ')}]`
}

/** 把一条规则追加进 `.rules` 文件文本（保留原内容；不存在则创建目录/文件）。 */
export function appendPrefixRule(options: {
  dir: string
  fileName?: string
  rule: Parameters<typeof formatPrefixRule>[0]
}): { file: string; text: string } {
  const file = join(options.dir, options.fileName ?? DEFAULT_RULES_FILENAME)
  if (!existsSync(options.dir)) mkdirSync(options.dir, { recursive: true })
  const existing = existsSync(file) ? readFileSync(file, 'utf8') : ''
  const prefix = existing === '' || existing.endsWith('\n') ? existing : `${existing}\n`
  const appended = `${prefix}${formatPrefixRule(options.rule)}\n`
  writeFileSync(file, appended, 'utf8')
  directoryCache.delete(options.dir)
  return { file, text: appended }
}

/**
 * 旧 JSON `policy.rules` → `.rules` 文本（迁移入口）。
 *
 * 旧格式：`{ rules: [{ pattern: string[], decision: "allow"|"ask"|"deny",
 * justification?, match?: string[], notMatch?: string[] }] }`。
 * 映射：allow→allow、ask→prompt、deny→forbidden；match/notMatch 的字符串按 shlex 转词元。
 * 不合法条目返回进 `problems`；可直接把返回的 `text` 写入 `$DSC_HOME/rules/default.rules`。
 */
export function migrateLegacyJsonRules(jsonText: string, sourceName = 'policy.rules'): {
  text: string
  rules: PrefixRuleDef[]
  problems: string[]
} {
  const problems: string[] = []
  let parsed: unknown
  try {
    parsed = JSON.parse(jsonText)
  } catch (error) {
    return {
      text: '',
      rules: [],
      problems: [`${sourceName}: 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`],
    }
  }
  const list = Array.isArray((parsed as { rules?: unknown })?.rules)
    ? (parsed as { rules: unknown[] }).rules
    : []
  const blocks: string[] = []
  const validRules: PrefixRuleDef[] = []
  let skipped = 0
  for (let index = 0; index < list.length; index += 1) {
    const item = list[index]
    if (item === null || typeof item !== 'object') {
      problems.push(`${sourceName}: 第 ${String(index + 1)} 条规则不是对象，已跳过`)
      skipped += 1
      continue
    }
    const raw = item as Record<string, unknown>
    const pattern = normalizePattern(raw.pattern, problems, sourceName, index)
    if (pattern === null) {
      skipped += 1
      continue
    }
    const decision = legacyDecision(raw.decision)
    if (decision === null) {
      problems.push(`${sourceName}: 第 ${String(index + 1)} 条规则 decision 只能是 allow/ask/deny，已跳过`)
      skipped += 1
      continue
    }
    const match = normalizeExamples(raw.match)
    const notMatch = normalizeExamples(raw.notMatch)
    blocks.push(formatPrefixRule({
      pattern,
      decision,
      ...(typeof raw.justification === 'string' ? { justification: raw.justification } : {}),
      ...(match === undefined ? {} : { match }),
      ...(notMatch === undefined ? {} : { notMatch }),
    }))
  }
  const text = blocks.length === 0 ? '' : `${blocks.join('\n\n')}\n`
  // 用真正的解析器校验迁移文本：坏规则（比如自检例子不命中）在加载期就被拦下
  const doc = parseRulesSource(text, `${sourceName}（迁移后）`)
  problems.push(...doc.problems)
  validRules.push(...doc.rules)
  if (skipped > 0) problems.push(`${sourceName}: 跳过 ${String(skipped)} 条旧规则`)
  return { text, rules: validRules, problems }
}

function normalizePattern(
  value: unknown,
  problems: string[],
  sourceName: string,
  index: number,
): PatternToken[] | null {
  if (!Array.isArray(value) || value.length === 0) {
    problems.push(`${sourceName}: 第 ${String(index + 1)} 条规则缺合法 pattern，已跳过`)
    return null
  }
  const out: PatternToken[] = []
  for (let i = 0; i < value.length; i += 1) {
    const item = value[i]
    // 旧 JSON 规则末尾 `*` 表示「吃掉剩余词元」；prefix_rule 本身就是前缀匹配，迁移时去掉末尾 `*`。
    if (item === '*') {
      if (i !== value.length - 1 || i === 0) {
        problems.push(`${sourceName}: 第 ${String(index + 1)} 条规则的 pattern 只能在末尾用 * 通配，已跳过`)
        return null
      }
      break
    }
    if (typeof item === 'string' && item !== '') {
      out.push(item)
      continue
    }
    if (Array.isArray(item) && item.length > 0 && item.every((alt) => typeof alt === 'string' && alt !== '')) {
      if (i === 0 || (item as string[]).includes('*')) {
        problems.push(`${sourceName}: 第 ${String(index + 1)} 条规则首词元或备选不能是 *，已跳过`)
        return null
      }
      out.push(item as string[])
      continue
    }
    problems.push(`${sourceName}: 第 ${String(index + 1)} 条规则 pattern 元素非法，已跳过`)
    return null
  }
  if (out.length === 0) {
    problems.push(`${sourceName}: 第 ${String(index + 1)} 条规则 pattern 为空，已跳过`)
    return null
  }
  return out
}

function legacyDecision(value: unknown): ExecPolicyDecision | null {
  if (value === 'allow') return 'allow'
  if (value === 'ask') return 'prompt'
  if (value === 'deny') return 'forbidden'
  return null
}

function normalizeExamples(value: unknown): Array<string | string[]> | undefined {
  if (!Array.isArray(value)) return undefined
  const out: Array<string | string[]> = []
  for (const item of value) {
    if (typeof item === 'string' && item.trim() !== '') {
      // 旧格式 match 是命令字符串；验证阶段解析器会自己 tokenize，这里原样保留字符串
      out.push(item)
      continue
    }
    if (Array.isArray(item) && item.every((token) => typeof token === 'string')) {
      out.push(item as string[])
    }
  }
  return out.length === 0 ? undefined : out
}

/** 把一条网络规则追加进 codex 兼容 `.rules` 文本（P6：审批永久允许网络访问时用）。 */
export function formatNetworkRule(rule: {
  host: string
  protocol: 'http' | 'https' | 'socks5_tcp' | 'socks5_udp'
  decision: ExecPolicyDecision
  justification?: string
}): string {
  const lines = [
    'network_rule(',
    `    host = ${JSON.stringify(rule.host)},`,
    `    protocol = ${JSON.stringify(rule.protocol)},`,
    `    decision = ${JSON.stringify(rule.decision)},`,
  ]
  if (rule.justification !== undefined) lines.push(`    justification = ${JSON.stringify(rule.justification)},`)
  lines.push(')')
  return lines.join('\n')
}

/** 把一条 network_rule 追加进 `.rules` 文件（不存在则创建目录/文件）。 */
export function appendNetworkRule(options: {
  dir: string
  fileName?: string
  rule: Parameters<typeof formatNetworkRule>[0]
}): { file: string; text: string } {
  const file = join(options.dir, options.fileName ?? DEFAULT_RULES_FILENAME)
  if (!existsSync(options.dir)) mkdirSync(options.dir, { recursive: true })
  const existing = existsSync(file) ? readFileSync(file, 'utf8') : ''
  const prefix = existing === '' || existing.endsWith('\n') ? existing : `${existing}\n`
  const appended = `${prefix}${formatNetworkRule(options.rule)}\n`
  writeFileSync(file, appended, 'utf8')
  directoryCache.delete(options.dir)
  return { file, text: appended }
}

/** 给定一条命令行词元，命中规则文件后的变更建议（allow-always 用）。 */
export function suggestedPrefixFromRule(rule: PrefixRuleDef): string[] {
  const out: string[] = []
  for (const token of rule.pattern) {
    if (typeof token === 'string') out.push(token)
    else out.push(token[0] ?? '')
  }
  return out
}
