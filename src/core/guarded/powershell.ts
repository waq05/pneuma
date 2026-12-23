import type { RuleMatch } from './git.js'
import type { CommandWord } from './word.js'

const MAX_LENGTH = 10_000

/**
 * PowerShell 的有限入口：只为危险命令匹配提供词法与简单命令切分。
 * 不解释变量展开、脚本块、控制流、函数、模块、别名重定义；超出文法标记 unsupported，
 * 由调用方按 YOLO 基础策略处理（现有正则安全网仍可能命中）。
 */
export function analyzePowerShellCommand(source: string): {
  commands: CommandWord[][]
  unsupported: boolean
} {
  if (source.length > MAX_LENGTH) return { commands: [], unsupported: true }
  const commands: CommandWord[][] = []
  let words: CommandWord[] = []
  let value = ''
  let start = -1
  let quote: "'" | '"' | null = null
  let dynamic = false
  let hasUnquotedGlob = false
  let skipTarget = false
  let unsupported = false
  let invalidSegment = false
  let blockDepth = 0
  let arrayDepth = 0

  const flushWord = (end: number) => {
    if (start < 0) return
    if (!skipTarget && value !== '') {
      words.push({ value, dynamic, hasUnquotedGlob, start, end })
    }
    skipTarget = false
    value = ''
    start = -1
    dynamic = false
    hasUnquotedGlob = false
  }
  const flushCommand = (end: number) => {
    flushWord(end)
    if (!invalidSegment && blockDepth === 0 && words.length > 0) commands.push(words)
    words = []
    invalidSegment = blockDepth > 0
  }
  const beginWord = (i: number) => {
    if (start < 0) start = i
  }

  for (let i = 0; i < source.length; i++) {
    const c = source[i]!
    if (quote === "'") {
      if (c === "'") {
        if (source[i + 1] === "'") {
          value += "'"
          i++
          continue
        }
        quote = null
        continue
      }
      value += c
      continue
    }
    if (quote === '"') {
      if (c === '"') {
        quote = null
        continue
      }
      if (c === '`') {
        const next = source[i + 1]
        if (next === undefined) {
          unsupported = true
          invalidSegment = true
          break
        }
        if (next === '\n' || next === '\r') {
          i++
          continue
        }
        value += next
        i++
        continue
      }
      if (c === '$') dynamic = true
      value += c
      continue
    }
    // 引号外
    if (c === '`') {
      beginWord(i)
      const next = source[i + 1]
      if (next === undefined) {
        unsupported = true
        invalidSegment = true
        break
      }
      if (next === '\n' || next === '\r') {
        i++
        continue
      }
      value += next
      i++
      continue
    }
    if (c === "'" || c === '"') {
      beginWord(i)
      quote = c
      continue
    }
    if (c === '#' && start < 0) {
      const newline = source.indexOf('\n', i)
      i = newline < 0 ? source.length : newline
      continue
    }
    if (/[ \t]/.test(c)) {
      flushWord(i)
      continue
    }
    if (c === ';' || c === '\n' || c === '\r') {
      flushCommand(i)
      continue
    }
    if (c === '|') {
      flushCommand(i)
      if (source[i + 1] === '|') i++
      continue
    }
    if (c === '&') {
      if (source[i + 1] === '&') {
        flushCommand(i)
        i++
        continue
      }
      // `&` 在命令开头是调用运算符（`& 'cmd'`）：保留为单独词，由匹配器剥掉。
      const atStart = words.length === 0 && start < 0
      if (atStart) {
        beginWord(i)
        value += c
        flushWord(i + 1)
        continue
      }
      unsupported = true
      invalidSegment = true
      continue
    }
    if (c === '>' || c === '<') {
      if (start >= 0 && /^\d+$/.test(value)) {
        value = ''
        start = -1
      }
      flushWord(i)
      if (source[i + 1] === c) i++
      if (source[i + 1] === '&' && /[\d-]/.test(source[i + 2] ?? '')) {
        i += 2
      } else skipTarget = true
      continue
    }
    if (c === '@' && source[i + 1] === '(') {
      // PowerShell 数组子表达式 @(...)：只当分组，不当作未知脚本块；逗号仍由目标切分处理。
      arrayDepth += 1
      i += 1
      continue
    }
    if (c === ')' && arrayDepth > 0) {
      arrayDepth -= 1
      continue
    }
    if (c === '(' || c === ')' || c === '{' || c === '}') {
      unsupported = true
      invalidSegment = true
      if (c === '(' || c === '{') blockDepth += 1
      else blockDepth = Math.max(0, blockDepth - 1)
      continue
    }
    if (c === '$' || c === '@') {
      beginWord(i)
      dynamic = true
      value += c
      continue
    }
    beginWord(i)
    if (/[*?[]/.test(c)) hasUnquotedGlob = true
    value += c
  }
  if (quote !== null || blockDepth > 0 || arrayDepth > 0) {
    unsupported = true
    invalidSegment = true
  }
  flushCommand(source.length)
  return { commands, unsupported }
}

const PS_FLAGS = new Set([
  '-recurse',
  '-r',
  '-force',
  '-f',
  '-whatif',
  '-wi',
  '-confirm',
  '-cf',
  '-verbose',
  '-vb',
  '-debug',
  '-db',
])
const PS_VALUES = new Set([
  '-path',
  '-literalpath',
  '-lp',
  '-pspath',
  '-filter',
  '-include',
  '-exclude',
  '-credential',
  '-stream',
])

/** PowerShell Remove-Item 及其别名：递归/多目标/未引用 glob 需要单次人工确认。 */
export function matchRemoveItem(args: CommandWord[]): RuleMatch {
  let recursive = false
  let whatIf = false
  let unsupported = false
  const targets: CommandWord[] = []
  for (let i = 0; i < args.length; i++) {
    const word = args[i]!
    if (word.dynamic) {
      targets.push(word)
      continue
    }
    const raw = word.value
    if (raw === '&') return undefined
    if (raw.startsWith('-') && raw.length > 1) {
      const colon = raw.indexOf(':')
      const name = (colon < 0 ? raw : raw.slice(0, colon)).toLowerCase()
      const attached = colon < 0 ? undefined : raw.slice(colon + 1).toLowerCase()
      if (name === '-recurse' || name === '-r') {
        recursive = attached !== '$false'
        continue
      }
      if (name === '-whatif' || name === '-wi') {
        whatIf = attached !== '$false'
        continue
      }
      if (PS_FLAGS.has(name)) continue
      if (PS_VALUES.has(name)) {
        if (attached === undefined) {
          const next = args[++i]
          if (!next) {
            unsupported = true
            break
          }
          targets.push(...splitPsTargets(next))
        } else {
          targets.push({
            value: attached,
            dynamic: false,
            hasUnquotedGlob: /[*?[]/.test(attached),
            start: word.start,
            end: word.end,
          })
        }
        continue
      }
      unsupported = true
      continue
    }
    targets.push(...splitPsTargets(word))
  }
  const realTargets = targets.filter((word) => word.value.trim() !== '')
  const matched =
    realTargets.length > 0 &&
    (recursive ||
      realTargets.length >= 2 ||
      realTargets.some((word) => word.hasUnquotedGlob))
  if (matched && !whatIf) return 'ps-remove-item'
  return unsupported && !matched ? undefined : false
}

function splitPsTargets(word: CommandWord): CommandWord[] {
  if (word.dynamic || !word.value.includes(',')) return [word]
  return word.value
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '')
    .map((part, index) => ({
      value: part,
      dynamic: false,
      hasUnquotedGlob: /[*?[]/.test(part),
      start: word.start + index,
      end: word.start + index + part.length,
    }))
}
