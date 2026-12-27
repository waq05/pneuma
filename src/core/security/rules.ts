/**
 * codex `.rules` 兼容的 execpolicy 解析与求值核心（P2）。
 *
 * 支持语法（Starlark 子集，逐项对齐 `codex-rs/execpolicy/README.md`）：
 *   - `prefix_rule(pattern=[...], decision="allow"|"prompt"|"forbidden",
 *                  justification="...", match=[...], not_match=[...], canonical_matching=True)`
 *   - `network_rule(host="...", protocol="http"|"https"|"socks5_tcp"|"socks5_udp",
 *                   decision="allow"|"prompt"|"forbidden"|"deny", justification="...")`
 *   - `host_executable(name="git", paths=["/usr/bin/git", ...])`
 *
 * 规则性质：
 *   - 词元按序前缀匹配，`pattern` 元素可以是字符串或字符串列表（备选）；首词元固定；
 *   - `match` / `not_match` 是加载期自检（示例可写词元数组或 shlex 风格字符串）；
 *   - 多规则命中取最严（`forbidden > prompt-user > prompt > allow`）；
 *   - 绝对路径程序默认按精确首词元匹配；开启 host executable 解析才允许回退到 basename
 *     规则，且受 `host_executable` 声明约束（两边都有声明时路径必须同时命中）；
 *   - `canonical_matching=True` 走 Unicode 规范化 + 大小写折叠（NFD + 小写 + 去组合符）。
 *
 * 本模块是纯函数：不读文件、不碰插件；文件加载与命令切段由插件/调用方负责。
 *
 * @module dsc/core/security/rules
 */
import { isAbsolute } from 'node:path'

/** 规则/策略裁决（含仅管理端规则使用的 prompt-user）。 */
export type ExecPolicyDecision = 'allow' | 'prompt' | 'prompt-user' | 'forbidden'

/** 前缀里的一个匹配位：固定字符串或备选列表。 */
export type PatternToken = string | string[]

/** 一条 prefix_rule。 */
export interface PrefixRuleDef {
  kind: 'prefix-rule'
  pattern: PatternToken[]
  decision: ExecPolicyDecision
  justification?: string
  canonicalMatching: boolean
  /** 原始自检例子（已转成词元数组，保留给诊断）。 */
  match: string[][]
  notMatch: string[][]
  /** 规则所在行（报错/诊断用）。 */
  line: number
}

/** 网络规则协议（`https_connect` / `http-connect` 是 `https` 的别名）。 */
export type NetworkRuleProtocol = 'http' | 'https' | 'socks5_tcp' | 'socks5_udp'

/** 一条 network_rule。 */
export interface NetworkRuleDef {
  kind: 'network-rule'
  host: string
  protocol: NetworkRuleProtocol
  decision: ExecPolicyDecision
  justification?: string
  line: number
}

/** 一条 host_executable 声明。 */
export interface HostExecutableDef {
  kind: 'host-executable'
  name: string
  paths: string[]
  line: number
}

export type ExecPolicyRule = PrefixRuleDef | NetworkRuleDef | HostExecutableDef

/** 解析结果（坏规则进 `problems`，不影响其它规则加载）。 */
export interface RulesDocument {
  rules: PrefixRuleDef[]
  networkRules: NetworkRuleDef[]
  hostExecutables: Map<string, HostExecutableDef>
  problems: string[]
}

/** 单条命中记录（对齐 codex `RuleMatch` 的核心字段）。 */
export interface RuleMatch {
  kind: 'prefix-rule-match' | 'heuristics-rule-match'
  /** 命中的前缀（实际命令词元）。 */
  matchedPrefix: string[]
  decision: ExecPolicyDecision
  justification?: string
  /** 绝对路径回退到 basename 规则时给出实际解析到的程序路径。 */
  resolvedProgram?: string
}

/** 一条命令的求值结果（无规则命中时 `decision` 为 null）。 */
export interface RulesEvaluation {
  decision: ExecPolicyDecision | null
  matchedRules: RuleMatch[]
}

const DECISION_RANK: Record<ExecPolicyDecision, number> = {
  allow: 0,
  prompt: 1,
  'prompt-user': 2,
  forbidden: 3,
}

/** 取更严的裁决。 */
export function strictestDecision(left: ExecPolicyDecision, right: ExecPolicyDecision): ExecPolicyDecision {
  return DECISION_RANK[right] > DECISION_RANK[left] ? right : left
}

/** 解析网络协议别名；不认返回 null。 */
export function parseNetworkProtocol(raw: string): NetworkRuleProtocol | null {
  if (raw === 'http') return 'http'
  if (raw === 'https' || raw === 'https_connect' || raw === 'http-connect') return 'https'
  if (raw === 'socks5_tcp') return 'socks5_tcp'
  if (raw === 'socks5_udp') return 'socks5_udp'
  return null
}

/** 解析规则里的 decision；`deny` 是网络规则的兼容别名。 */
function parseDecision(value: unknown, network: boolean, allowPromptUser: boolean): ExecPolicyDecision | null {
  if (value === undefined) return 'allow'
  if (value === 'allow' || value === 'prompt' || value === 'forbidden') {
    return value
  }
  if (value === 'prompt-user') return allowPromptUser ? value : null
  if (network && value === 'deny') return 'forbidden'
  return null
}

// ── 轻量 Starlark 子集词法/语法 ─────────────────────────────────────────────

type TokenKind = 'ident' | 'string' | 'number' | 'punct'

interface Token {
  kind: TokenKind
  value: string
  line: number
}

type LiteralValue = string | number | boolean | LiteralValue[]

function tokenizeRules(source: string): { tokens: Token[]; problems: string[] } {
  const tokens: Token[] = []
  const problems: string[] = []
  let index = 0
  let line = 1
  while (index < source.length) {
    const ch = source[index]!
    if (ch === '\n') {
      line += 1
      index += 1
      continue
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      index += 1
      continue
    }
    if (ch === '#') {
      while (index < source.length && source[index] !== '\n') index += 1
      continue
    }
    if (ch === '"' || ch === "'") {
      const quote = ch
      const startLine = line
      index += 1
      let text = ''
      let closed = false
      while (index < source.length) {
        const cur = source[index]!
        if (cur === '\n') {
          problems.push(`第 ${String(startLine)} 行：字符串没有闭合`)
          break
        }
        if (cur === '\\') {
          const next = source[index + 1]
          if (next === undefined) break
          const escapes: Record<string, string> = {
            n: '\n', t: '\t', r: '\r', '\\': '\\', '"': '"', "'": "'",
          }
          text += escapes[next] ?? next
          index += 2
          continue
        }
        if (cur === quote) {
          closed = true
          index += 1
          break
        }
        text += cur
        index += 1
      }
      if (closed) tokens.push({ kind: 'string', value: text, line: startLine })
      continue
    }
    if (/[A-Za-z_]/.test(ch)) {
      const start = index
      while (index < source.length && /[A-Za-z0-9_]/.test(source[index]!)) index += 1
      tokens.push({ kind: 'ident', value: source.slice(start, index), line })
      continue
    }
    if (/[0-9]/.test(ch) || (ch === '-' && /[0-9]/.test(source[index + 1] ?? ''))) {
      const start = index
      index += 1
      while (index < source.length && /[0-9.]/.test(source[index]!)) index += 1
      tokens.push({ kind: 'number', value: source.slice(start, index), line })
      continue
    }
    if ('()[],='.includes(ch)) {
      tokens.push({ kind: 'punct', value: ch, line })
      index += 1
      continue
    }
    problems.push(`第 ${String(line)} 行：不认识的字符 ${JSON.stringify(ch)}`)
    index += 1
  }
  return { tokens, problems }
}

class RulesParser {
  private index = 0
  readonly problems: string[]
  private readonly tokens: Token[]
  private readonly sourceName: string
  private readonly allowPromptUser: boolean

  constructor(
    tokens: Token[],
    problems: string[],
    sourceName: string,
    allowPromptUser: boolean,
  ) {
    this.tokens = tokens
    this.problems = problems
    this.sourceName = sourceName
    this.allowPromptUser = allowPromptUser
  }

  private peek(): Token | undefined {
    return this.tokens[this.index]
  }

  private next(): Token | undefined {
    const token = this.tokens[this.index]
    if (token !== undefined) this.index += 1
    return token
  }

  private atPunct(value: string): boolean {
    const token = this.peek()
    return token !== undefined && token.kind === 'punct' && token.value === value
  }

  private expectPunct(value: string, context: string): Token {
    const token = this.next()
    if (token === undefined || token.kind !== 'punct' || token.value !== value) {
      const at = token?.line ?? this.tokens[this.index - 1]?.line ?? 0
      throw new RuleSyntaxError(`第 ${String(at)} 行：${context} 缺少 ${value}`)
    }
    return token
  }

  parseDocument(): RulesDocument {
    const doc: RulesDocument = {
      rules: [],
      networkRules: [],
      hostExecutables: new Map(),
      problems: this.problems,
    }
    while (this.peek() !== undefined) {
      const startIndex = this.index
      try {
        const callee = this.next()
        if (callee === undefined) break
        if (callee.kind !== 'ident') {
          throw new RuleSyntaxError(`第 ${String(callee.line)} 行：顶层只允许函数调用`)
        }
        this.expectPunct('(', `${callee.value} 调用`)
        const parsedKwargs = this.parseKwargs()
        this.expectPunct(')', `${callee.value} 调用`)
        if (this.atPunct(',')) this.next()
        this.applyCall(callee.value, parsedKwargs.kwargs, callee.line, doc, parsedKwargs.duplicate)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        doc.problems.push(`${this.sourceName}: ${message}`)
        // 跳过坏调用的剩余词元，至少前进一格避免死循环
        if (this.index === startIndex) this.index += 1
        while (this.peek() !== undefined) {
          const token = this.peek()!
          // 下一个顶层调用：ident 后面紧跟 '('
          const following = this.tokens[this.index + 1]
          if (token.kind === 'ident' && following?.kind === 'punct' && following.value === '(') break
          this.index += 1
        }
      }
    }
    return doc
  }

  private parseKwargs(): { kwargs: Map<string, { value: LiteralValue; line: number }>; duplicate: boolean } {
    const result = new Map<string, { value: LiteralValue; line: number }>()
    let duplicate = false
    while (!this.atPunct(')')) {
      const key = this.next()
      if (key === undefined) throw new RuleSyntaxError('参数列表在文件结尾中断')
      if (key.kind !== 'ident') throw new RuleSyntaxError(`第 ${String(key.line)} 行：参数名必须是标识符`)
      this.expectPunct('=', `${key.value} 参数`)
      const value = this.parseValue()
      if (result.has(key.value)) {
        // 与 Starlark 重复关键字一样算加载错误；保留第一个值继续解析
        duplicate = true
        this.problems.push(`第 ${String(key.line)} 行：参数 ${key.value} 重复`)
      } else {
        result.set(key.value, { value, line: key.line })
      }
      if (this.atPunct(',')) {
        this.next()
        continue
      }
      if (!this.atPunct(')')) {
        const bad = this.peek()
        throw new RuleSyntaxError(`第 ${String(bad?.line ?? key.line)} 行：参数之间缺少逗号`)
      }
    }
    return { kwargs: result, duplicate }
  }

  private parseValue(): LiteralValue {
    const token = this.next()
    if (token === undefined) throw new RuleSyntaxError('表达式在文件结尾中断')
    if (token.kind === 'string') return token.value
    if (token.kind === 'number') {
      const value = Number(token.value)
      if (!Number.isFinite(value)) throw new RuleSyntaxError(`第 ${String(token.line)} 行：非法数字 ${token.value}`)
      return value
    }
    if (token.kind === 'ident') {
      if (token.value === 'True' || token.value === 'true') return true
      if (token.value === 'False' || token.value === 'false') return false
      throw new RuleSyntaxError(`第 ${String(token.line)} 行：不支持的标识符 ${token.value}`)
    }
    if (token.value === '[') {
      const list: LiteralValue[] = []
      while (!this.atPunct(']')) {
        list.push(this.parseValue())
        if (this.atPunct(',')) {
          this.next()
          continue
        }
        if (!this.atPunct(']')) {
          const bad = this.peek()
          throw new RuleSyntaxError(`第 ${String(bad?.line ?? token.line)} 行：列表元素之间缺少逗号`)
        }
      }
      this.expectPunct(']', '列表')
      return list
    }
    throw new RuleSyntaxError(`第 ${String(token.line)} 行：不支持的表达式 ${token.value}`)
  }

  private applyCall(
    callee: string,
    kwargs: Map<string, { value: LiteralValue; line: number }>,
    line: number,
    doc: RulesDocument,
    duplicate: boolean,
  ): void {
    const knownByCallee: Record<string, readonly string[]> = {
      prefix_rule: ['pattern', 'decision', 'justification', 'match', 'not_match', 'canonical_matching'],
      network_rule: ['host', 'protocol', 'decision', 'justification'],
      host_executable: ['name', 'paths'],
    }
    const known = knownByCallee[callee]
    if (known === undefined) {
      this.problems.push(`${this.sourceName}: 第 ${String(line)} 行：不支持的规则函数 ${callee}`)
      return
    }
    let unknown = false
    for (const key of kwargs.keys()) {
      if (!known.includes(key)) {
        this.problems.push(`${this.sourceName}: 第 ${String(line)} 行：${callee} 不认识参数 ${key}`)
        unknown = true
      }
    }
    // 未知/重复参数/坏规则整条丢弃（不因拼写错误退化成默认 allow）。
    if (unknown || duplicate) return
    if (callee === 'prefix_rule') {
      const rule = buildPrefixRule(kwargs, line, (message) => this.problems.push(`${this.sourceName}: ${message}`), this.allowPromptUser)
      if (rule !== null) doc.rules.push(rule)
    } else if (callee === 'network_rule') {
      const rule = buildNetworkRule(kwargs, line, (message) => this.problems.push(`${this.sourceName}: ${message}`), this.allowPromptUser)
      if (rule !== null) doc.networkRules.push(rule)
    } else {
      const def = buildHostExecutable(kwargs, line, (message) => this.problems.push(`${this.sourceName}: ${message}`))
      if (def !== null) doc.hostExecutables.set(def.name, def)
    }
  }
}

class RuleSyntaxError extends Error {}

function asString(value: LiteralValue | undefined): string | null {
  return typeof value === 'string' ? value : null
}

function asStringArray(value: LiteralValue | undefined): string[] | null {
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) return null
  return value as string[]
}

/** 一个自检例子的值 → 词元数组（数组原样，字符串按 shell 词法切）。 */
function exampleTokens(value: LiteralValue): string[] | null {
  if (Array.isArray(value)) return asStringArray(value)
  if (typeof value === 'string') return tokenizeExample(value)
  return null
}

/** 轻量 shlex：支持单引号、双引号、反斜杠转义与空白分隔。 */
export function tokenizeExample(command: string): string[] {
  const tokens: string[] = []
  let current = ''
  let started = false
  let quote: '"' | "'" | null = null
  for (let index = 0; index < command.length; index += 1) {
    const ch = command[index]!
    if (quote !== null) {
      if (ch === quote) {
        quote = null
      } else if (quote === '"' && ch === '\\' && index + 1 < command.length) {
        current += command[index + 1]
        index += 1
      } else {
        current += ch
      }
      started = true
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      started = true
      continue
    }
    if (ch === '\\' && index + 1 < command.length) {
      current += command[index + 1]
      index += 1
      started = true
      continue
    }
    if (/\s/.test(ch)) {
      if (started) {
        tokens.push(current)
        current = ''
        started = false
      }
      continue
    }
    current += ch
    started = true
  }
  if (started) tokens.push(current)
  return tokens
}

/** 词元规范化 key：NFD + 小写 + 去掉组合符 + NFC（close enough to codex canonical folding）。 */
export function canonicalTokenKey(token: string): string {
  return token.normalize('NFD').toLowerCase().replace(/\p{M}/gu, '').normalize('NFC')
}

function tokensEqual(left: string, right: string, canonical: boolean): boolean {
  return canonical ? canonicalTokenKey(left) === canonicalTokenKey(right) : left === right
}

function patternTokenMatches(patternToken: PatternToken, token: string, canonical: boolean): boolean {
  if (typeof patternToken === 'string') return tokensEqual(patternToken, token, canonical)
  return patternToken.some((alt) => tokensEqual(alt, token, canonical))
}

/** 前缀规则匹配：返回命中的前缀（实际命令词元），不匹配返回 null。 */
export function matchPrefixRule(rule: Pick<PrefixRuleDef, 'pattern' | 'canonicalMatching'>, argv: readonly string[]): string[] | null {
  if (argv.length < rule.pattern.length || rule.pattern.length === 0) return null
  for (let index = 0; index < rule.pattern.length; index += 1) {
    const expected = rule.pattern[index]!
    const actual = argv[index]!
    if (!patternTokenMatches(expected, actual, rule.canonicalMatching)) return null
  }
  return argv.slice(0, rule.pattern.length)
}

function validatePrefixExample(
  rule: PrefixRuleDef,
  example: string[],
  shouldMatch: boolean,
): boolean {
  const matched = matchPrefixRule(rule, example) !== null
  return matched === shouldMatch
}

function buildPrefixRule(
  kwargs: Map<string, { value: LiteralValue; line: number }>,
  line: number,
  problem: (message: string) => void,
  allowPromptUser: boolean,
): PrefixRuleDef | null {
  const rawPattern = kwargs.get('pattern')?.value
  if (!Array.isArray(rawPattern) || rawPattern.length === 0) {
    problem(`第 ${String(line)} 行：prefix_rule 的 pattern 必须是非空列表`)
    return null
  }
  const pattern: PatternToken[] = []
  for (let index = 0; index < rawPattern.length; index += 1) {
    const item = rawPattern[index]!
    if (typeof item === 'string') {
      if (item === '') {
        problem(`第 ${String(line)} 行：prefix_rule 的 pattern 不能含空字符串`)
        return null
      }
      pattern.push(item)
      continue
    }
    if (Array.isArray(item) && item.length > 0 && item.every((alt) => typeof alt === 'string' && alt !== '')) {
      if (index === 0) {
        problem(`第 ${String(line)} 行：prefix_rule 的首词元必须是固定字符串（不能是备选列表）`)
        return null
      }
      pattern.push(item as string[])
      continue
    }
    problem(`第 ${String(line)} 行：prefix_rule 的 pattern 元素必须是字符串或非空字符串列表`)
    return null
  }
  const decision = parseDecision(kwargs.get('decision')?.value, false, allowPromptUser)
  if (decision === null) {
    problem(`第 ${String(line)} 行：prefix_rule 的 decision 必须是 allow / prompt / forbidden`)
    return null
  }
  const rawJustification = kwargs.get('justification')?.value
  if (rawJustification !== undefined && typeof rawJustification !== 'string') {
    problem(`第 ${String(line)} 行：prefix_rule 的 justification 必须是字符串`)
    return null
  }
  const rawCanonical = kwargs.get('canonical_matching')?.value
  if (rawCanonical !== undefined && typeof rawCanonical !== 'boolean') {
    problem(`第 ${String(line)} 行：prefix_rule 的 canonical_matching 必须是布尔值`)
    return null
  }
  const match: string[][] = []
  const notMatch: string[][] = []
  for (const [key, target] of [['match', match], ['not_match', notMatch]] as const) {
    const raw = kwargs.get(key)?.value
    if (raw === undefined) continue
    if (!Array.isArray(raw)) {
      problem(`第 ${String(line)} 行：prefix_rule 的 ${key} 必须是列表`)
      return null
    }
    for (const example of raw) {
      const tokens = exampleTokens(example)
      if (tokens === null || tokens.length === 0) {
        problem(`第 ${String(line)} 行：prefix_rule 的 ${key} 例子必须是词元数组或非空字符串`)
        return null
      }
      target.push(tokens)
    }
  }
  const rule: PrefixRuleDef = {
    kind: 'prefix-rule',
    pattern,
    decision,
    ...(typeof rawJustification === 'string' ? { justification: rawJustification } : {}),
    canonicalMatching: rawCanonical === true,
    match,
    notMatch,
    line,
  }
  for (const example of match) {
    if (!validatePrefixExample(rule, example, true)) {
      problem(`第 ${String(line)} 行：match 例子 ${JSON.stringify(example)} 没有命中本规则`)
      return null
    }
  }
  for (const example of notMatch) {
    if (!validatePrefixExample(rule, example, false)) {
      problem(`第 ${String(line)} 行：not_match 例子 ${JSON.stringify(example)} 意外命中了本规则`)
      return null
    }
  }
  return rule
}

function buildNetworkRule(
  kwargs: Map<string, { value: LiteralValue; line: number }>,
  line: number,
  problem: (message: string) => void,
  allowPromptUser: boolean,
): NetworkRuleDef | null {
  const rawHost = asString(kwargs.get('host')?.value)
  if (rawHost === null || rawHost.trim() === '') {
    problem(`第 ${String(line)} 行：network_rule 的 host 必须是字符串`)
    return null
  }
  const host = rawHost.trim().toLowerCase().replace(/\.+$/, '')
  if (host === '') {
    problem(`第 ${String(line)} 行：network_rule 的 host 不能为空`)
    return null
  }
  if (host.includes('*')) {
    problem(`第 ${String(line)} 行：network_rule 不支持通配符主机 ${JSON.stringify(rawHost)}`)
    return null
  }
  if (/[\s/]/.test(host) || host.includes('://') || host.includes(':') || host.includes('[')) {
    problem(`第 ${String(line)} 行：network_rule 的 host 应该是裸域名/主机名（不能带端口、路径或通配符）${JSON.stringify(rawHost)}`)
    return null
  }
  const rawProtocol = asString(kwargs.get('protocol')?.value)
  const protocol = rawProtocol === null ? null : parseNetworkProtocol(rawProtocol)
  if (protocol === null) {
    problem(`第 ${String(line)} 行：network_rule 的 protocol 必须是 http / https / socks5_tcp / socks5_udp`)
    return null
  }
  const decision = parseDecision(kwargs.get('decision')?.value, true, allowPromptUser)
  if (decision === null) {
    problem(`第 ${String(line)} 行：network_rule 的 decision 必须是 allow / prompt / forbidden（或 deny）`)
    return null
  }
  const rawJustification = kwargs.get('justification')?.value
  if (rawJustification !== undefined && typeof rawJustification !== 'string') {
    problem(`第 ${String(line)} 行：network_rule 的 justification 必须是字符串`)
    return null
  }
  return {
    kind: 'network-rule',
    host,
    protocol,
    decision,
    ...(typeof rawJustification === 'string' ? { justification: rawJustification } : {}),
    line,
  }
}

function basenameOfExecutable(raw: string): string {
  const normalized = raw.replace(/\\/g, '/')
  const last = normalized.slice(normalized.lastIndexOf('/') + 1)
  return last
}

function isAbsoluteExecutablePath(raw: string): boolean {
  return isAbsolute(raw) || /^[A-Za-z]:[\\/]/.test(raw) || raw.startsWith('\\\\')
}

function buildHostExecutable(
  kwargs: Map<string, { value: LiteralValue; line: number }>,
  line: number,
  problem: (message: string) => void,
): HostExecutableDef | null {
  const name = asString(kwargs.get('name')?.value)
  if (name === null || name.trim() === '') {
    problem(`第 ${String(line)} 行：host_executable 的 name 必须是非空字符串`)
    return null
  }
  if (/[\\/]/.test(name)) {
    problem(`第 ${String(line)} 行：host_executable 的 name 必须是裸可执行文件名，不能带路径分隔符`)
    return null
  }
  const rawPaths = kwargs.get('paths')?.value
  const paths = asStringArray(rawPaths)
  if (paths === null || paths.length === 0) {
    problem(`第 ${String(line)} 行：host_executable 的 paths 必须是非空绝对路径列表`)
    return null
  }
  for (const path of paths) {
    if (!isAbsoluteExecutablePath(path)) {
      problem(`第 ${String(line)} 行：host_executable 的 paths 必须都是绝对路径：${JSON.stringify(path)}`)
      return null
    }
    if (basenameOfExecutable(path) !== name) {
      problem(`第 ${String(line)} 行：host_executable 的路径 ${JSON.stringify(path)} 的 basename 不是 ${JSON.stringify(name)}`)
      return null
    }
  }
  return { kind: 'host-executable', name, paths, line }
}

export interface ParseRulesOptions {
  /** 是否接受 `prompt-user`（只给受管规则加载器开；普通用户规则文件不允许）。 */
  allowPromptUser?: boolean
}

/** 解析一份 `.rules` 源文本。坏规则记入 `problems` 并跳过，不拖垮整份文件。 */
export function parseRulesSource(
  source: string,
  sourceName = '<rules>',
  options: ParseRulesOptions = {},
): RulesDocument {
  const { tokens, problems } = tokenizeRules(source)
  if (problems.length > 0) {
    // 词法有错时仍尝试解析已拿到的词元（尽量多报）；语法层问题会继续叠加
  }
  const parser = new RulesParser(tokens, problems, sourceName, options.allowPromptUser === true)
  return parser.parseDocument()
}

/** 合并多份解析结果（后面的声明覆盖同名 host_executable，规则按顺序保留）。 */
export function mergeRulesDocuments(documents: readonly RulesDocument[]): RulesDocument {
  const merged: RulesDocument = {
    rules: [],
    networkRules: [],
    hostExecutables: new Map(),
    problems: [],
  }
  for (const doc of documents) {
    merged.rules.push(...doc.rules)
    merged.networkRules.push(...doc.networkRules)
    for (const [name, def] of doc.hostExecutables) merged.hostExecutables.set(name, def)
    merged.problems.push(...doc.problems)
  }
  return merged
}

export interface EvaluateOptions {
  /** 是否允许绝对路径程序回退到 basename 规则（默认 false，对齐 codex CLI 缺省）。 */
  resolveHostExecutables?: boolean
}

/** 判断一个绝对路径是否允许回退到 basename 规则（受 host_executable 声明约束）。 */
function hostExecutableAllowsFallback(
  doc: RulesDocument,
  ruleFirstToken: string,
  absoluteProgram: string,
  programBasename: string,
): boolean {
  const ruleDecl = doc.hostExecutables.get(ruleFirstToken)
  if (ruleDecl !== undefined && !ruleDecl.paths.some((path) => tokensEqual(path, absoluteProgram, false))) {
    return false
  }
  const programDecl = doc.hostExecutables.get(programBasename)
  if (programDecl !== undefined && !programDecl.paths.some((path) => tokensEqual(path, absoluteProgram, false))) {
    return false
  }
  return true
}

/** 对命令行词元求值：返回全部命中与最严裁决（无命中 `decision: null`）。 */
export function evaluateRules(
  argv: readonly string[],
  doc: RulesDocument,
  options: EvaluateOptions = {},
): RulesEvaluation {
  if (argv.length === 0) return { decision: null, matchedRules: [] }
  const program = argv[0]!
  const isAbsoluteProgram = isAbsoluteExecutablePath(program)
  const programBasename = basenameOfExecutable(program)
  const matches: RuleMatch[] = []

  // 精确首词元优先（对齐 codex：exact first-token matches first）；
  // canonical_matching 规则连首词元也按规范化比较
  let exactMatched = false
  for (const rule of doc.rules) {
    if (typeof rule.pattern[0] !== 'string' || !tokensEqual(rule.pattern[0], program, rule.canonicalMatching)) continue
    const prefix = matchPrefixRule(rule, argv)
    if (prefix === null) continue
    exactMatched = true
    matches.push({
      kind: 'prefix-rule-match',
      matchedPrefix: prefix,
      decision: rule.decision,
      ...(rule.justification === undefined ? {} : { justification: rule.justification }),
    })
  }

  // 绝对路径在无精确命中时允许回退到 basename 规则（受 host_executable 约束）
  if (!exactMatched && isAbsoluteProgram && options.resolveHostExecutables === true) {
    const basenameArgv = [programBasename, ...argv.slice(1)]
    for (const rule of doc.rules) {
      if (typeof rule.pattern[0] !== 'string' || !tokensEqual(rule.pattern[0], programBasename, rule.canonicalMatching)) continue
      if (!hostExecutableAllowsFallback(doc, rule.pattern[0], program, programBasename)) continue
      const prefix = matchPrefixRule(rule, basenameArgv)
      if (prefix === null) continue
      matches.push({
        kind: 'prefix-rule-match',
        matchedPrefix: prefix,
        decision: rule.decision,
        resolvedProgram: program,
        ...(rule.justification === undefined ? {} : { justification: rule.justification }),
      })
    }
  }

  if (matches.length === 0) return { decision: null, matchedRules: [] }
  let decision = matches[0]!.decision
  for (const match of matches.slice(1)) decision = strictestDecision(decision, match.decision)
  return { decision, matchedRules: matches }
}

/** 网络规则匹配：网络请求 (host, protocol) → 命中的规则。 */
export function matchNetworkRules(
  host: string,
  protocol: NetworkRuleProtocol,
  doc: RulesDocument,
): { decision: ExecPolicyDecision | null; matchedRules: NetworkRuleDef[] } {
  const matched = doc.networkRules.filter((rule) =>
    rule.protocol === protocol && rule.host.toLowerCase() === host.toLowerCase())
  if (matched.length === 0) return { decision: null, matchedRules: [] }
  let decision = matched[0]!.decision
  for (const rule of matched.slice(1)) decision = strictestDecision(decision, rule.decision)
  return { decision, matchedRules: matched }
}
