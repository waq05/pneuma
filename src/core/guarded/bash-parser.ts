import { parse } from 'unbash'
import type { AndOr, Command, Node, Pipeline, Redirect, Script, Statement, Word, WordPart } from 'unbash'
import { commandBasename, literalPosixWord, type CommandWord } from './word.js'
import { unwrapCommand } from './wrappers.js'

export interface BashCommandAnalysis {
  readonly commands: CommandWord[][]
  readonly hasDynamicWords: boolean
  readonly hasParseErrors: boolean
  readonly hasUnsupportedSyntax: boolean
}

const MAX_BASH_PARSE_LENGTH = 10_000
const SUPPORTED_CONTAINER_NODES = new Set(['AndOr', 'Pipeline', 'Statement'])

function emptyAnalysis(): BashCommandAnalysis {
  return {
    commands: [],
    hasDynamicWords: false,
    hasParseErrors: false,
    hasUnsupportedSyntax: false,
  }
}

export function analyzeBashCommand(command: string): BashCommandAnalysis {
  const trimmed = command.trim()
  if (trimmed.length === 0) return emptyAnalysis()
  if (command.length > MAX_BASH_PARSE_LENGTH) {
    return { ...emptyAnalysis(), hasParseErrors: true }
  }

  let script: Script & { errors?: unknown[] }
  try {
    script = parse(command)
  } catch {
    return { ...emptyAnalysis(), hasParseErrors: true }
  }

  const analysis: MutableBashCommandAnalysis = {
    commands: [],
    hasDynamicWords: false,
    hasParseErrors: Boolean(script.errors?.length),
    unsupportedNodeTypes: new Set(),
  }

  for (let index = 0; index < script.commands.length; index += 1) {
    collectStatementCommands(command, script.commands[index]!, {
      analysis,
      statementRedirects: [],
    })
  }

  return freezeAnalysis(analysis)
}

interface MutableBashCommandAnalysis {
  commands: CommandWord[][]
  hasDynamicWords: boolean
  hasParseErrors: boolean
  unsupportedNodeTypes: Set<string>
}

interface CollectContext {
  analysis: MutableBashCommandAnalysis
  statementRedirects: Redirect[]
}

function collectStatementCommands(
  source: string,
  statement: Statement,
  context: CollectContext,
): void {
  if (statement.background) {
    context.analysis.unsupportedNodeTypes.add('background')
  }
  if (statement.redirects.length > 0 && redirectsHaveDynamicWords(statement.redirects)) {
    context.analysis.hasDynamicWords = true
  }
  collectNodeCommands(source, statement.command, {
    ...context,
    statementRedirects: [...context.statementRedirects, ...statement.redirects],
  })
}

function collectNodeCommands(source: string, node: Node, context: CollectContext): void {
  switch (node.type) {
    case 'Command':
      collectSimpleCommand(source, node, context)
      return
    case 'AndOr':
      collectAndOrCommands(source, node, context)
      return
    case 'Pipeline':
      collectPipelineCommands(source, node, context)
      return
    case 'Statement':
      collectStatementCommands(source, node, context)
      return
    default:
      context.analysis.unsupportedNodeTypes.add(node.type)
  }
}

function collectAndOrCommands(source: string, node: AndOr, context: CollectContext): void {
  for (const command of node.commands) {
    collectNodeCommands(source, command, context)
  }
}

function collectPipelineCommands(source: string, node: Pipeline, context: CollectContext): void {
  const firstCommandIndex = context.analysis.commands.length
  for (const command of node.commands) {
    collectNodeCommands(source, command, context)
  }
  // unbash 将 time 关键字从 argv 提升为 Pipeline.time；恢复这个已定位的 wrapper，
  // 否则 time -o file 的参数会被误当成 executable，漏掉后续真实命令。
  const first = context.analysis.commands[firstCommandIndex]
  if (node.time && first) {
    const firstWord = first[0]
    const prefix = source.slice(node.pos, firstWord?.start)
    const time = /\btime\b/.exec(prefix)
    if (time) {
      first.unshift({
        value: 'time',
        dynamic: false,
        hasUnquotedGlob: false,
        start: node.pos + time.index,
        end: node.pos + time.index + 4,
      })
    }
  }
}

function collectSimpleCommand(source: string, command: Command, context: CollectContext): void {
  const redirects = [...context.statementRedirects, ...command.redirects]
  const words = [command.name, ...command.suffix].filter(isWord)
  const hasDynamicWords =
    words.some(wordHasDynamicParts) ||
    command.prefix.some(
      (assignment) => assignment.value !== undefined && wordHasDynamicParts(assignment.value),
    ) ||
    redirectsHaveDynamicWords(redirects)
  if (hasDynamicWords) context.analysis.hasDynamicWords = true

  context.analysis.commands.push(
    words.map((word) => {
      const fact = literalPosixWord(word.text, word.pos, word.end)
      // 只取顶层字面片段的 glob；变量/命令替换/brace 的载荷不是删除目标的词面证据。
      if (word.parts)
        fact.hasUnquotedGlob = word.parts.some(
          (part) =>
            part.type === 'Literal' &&
            literalPosixWord(part.text, 0, part.text.length).hasUnquotedGlob,
        )
      return fact
    }),
  )
}

function redirectsHaveDynamicWords(redirects: Redirect[]): boolean {
  return redirects.some((redirect) => {
    return (
      (redirect.target !== undefined && wordHasDynamicParts(redirect.target)) ||
      (redirect.body !== undefined && wordHasDynamicParts(redirect.body))
    )
  })
}

function wordHasDynamicParts(word: Word): boolean {
  // 命令替换和进程替换会在主命令前执行，权限判断不能把它们当成普通 argv。
  return word.parts?.some(partHasDynamicExecution) ?? false
}

function partHasDynamicExecution(part: WordPart): boolean {
  switch (part.type) {
    case 'AnsiCQuoted':
    case 'Literal':
    case 'SingleQuoted':
      return false
    case 'DoubleQuoted':
    case 'LocaleString':
      return part.parts.some(partHasDynamicExecution)
    case 'CommandExpansion':
    case 'ProcessSubstitution':
      return true
    case 'ArithmeticExpansion':
    case 'BraceExpansion':
    case 'ExtendedGlob':
    case 'ParameterExpansion':
    case 'SimpleExpansion':
      return true
    default:
      return true
  }
}

function isWord(word: Word | undefined): word is Word {
  return word !== undefined
}

function freezeAnalysis(analysis: MutableBashCommandAnalysis): BashCommandAnalysis {
  const unsupportedNodeTypes = [...analysis.unsupportedNodeTypes].filter(
    (type) => !SUPPORTED_CONTAINER_NODES.has(type),
  )
  return {
    commands: analysis.commands,
    hasDynamicWords: analysis.hasDynamicWords,
    hasParseErrors: analysis.hasParseErrors,
    hasUnsupportedSyntax: unsupportedNodeTypes.length > 0,
  }
}

export { commandBasename, unwrapCommand }
