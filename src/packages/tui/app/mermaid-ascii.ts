/**
 * 终端 mermaid 子集渲染器：把 flowchart / sequenceDiagram 画成定宽字符图。
 *
 * 为什么不用 mermaid 库：它是浏览器渲染器（1MB 起步，依赖 DOM/measure），终端里既跑不动
 * 也不需要它的样式；这里只要「一眼看出结构」。上限照抄 codex 的
 * `codex-rs/mermaid`（节点 16 / 边 24 / 标签 40 列 / 画布 65536 格 / 源码 16KB），
 * 超限或语法没覆盖到就返回失败，由调用方退回原始代码块——**绝不画半张图**。
 *
 * 画法也照抄 codex：节点按声明顺序单列堆叠（不做分层），每条边从节点右框边出发，
 * 在自己的竖直车道（lane）上绕行回到目标节点，所以边之间永远不会共线；
 * LR/RL 方向把整张画布转置 90°，TL 的箭头与拐角符号同步转置。
 *
 * 纯函数、无 React/ink 依赖（宽度口径用同目录 `display-width.ts`）。
 *
 * @module dsc-tui/app/mermaid-ascii
 */

import { displayWidth } from './display-width.js'

/** 源码上限：再长就不像一张图了。 */
export const MERMAID_ASCII_MAX_SOURCE = 16 * 1024
/** 节点上限（含 flowchart 节点与 sequence 参与者）。 */
export const MERMAID_ASCII_MAX_NODES = 16
/** 边上限。 */
export const MERMAID_ASCII_MAX_EDGES = 24
/** 单个标签的显示列上限。 */
export const MERMAID_ASCII_MAX_LABEL = 40
/** 画布格数上限（宽 × 高）。 */
export const MERMAID_ASCII_MAX_CELLS = 64 * 1024

/** 渲染失败的原因：调用方据此决定提示语，不据此决定画什么。 */
export type MermaidAsciiFailure = 'unsupported' | 'limit' | 'too-wide'

/** 渲染结果：成功给字符行，失败给原因。 */
export type MermaidAsciiResult =
  | { readonly ok: true; readonly lines: readonly string[] }
  | { readonly ok: false; readonly reason: MermaidAsciiFailure }

/** 解析期就用异常打断，渲染入口统一捕获成 Result。 */
class MermaidError extends Error {
  readonly reason: MermaidAsciiFailure

  constructor(reason: MermaidAsciiFailure) {
    super(reason)
    this.reason = reason
  }
}

function unsupported(): never {
  throw new MermaidError('unsupported')
}

function limit(): never {
  throw new MermaidError('limit')
}

function tooWide(): never {
  throw new MermaidError('too-wide')
}

/** 渲染入口：失败不抛异常，调用方看 `ok` 决定降级方式。 */
export function renderMermaidAscii(source: string, maxWidth: number): MermaidAsciiResult {
  try {
    if (source.length > MERMAID_ASCII_MAX_SOURCE) limit()
    const statements = splitStatements(source)
    const header = statements.shift()
    if (header === undefined) unsupported()
    if (header === 'sequenceDiagram') return { ok: true, lines: renderSequence(statements, maxWidth) }
    const graph = isRelationHeader(header) ? parseRelations(header, statements) : parseFlowchart(header, statements)
    return { ok: true, lines: renderGraph(graph, maxWidth) }
  } catch (error) {
    if (error instanceof MermaidError) return { ok: false, reason: error.reason }
    throw error
  }
}

// ───────────────────────────── 词法：语句切分 ─────────────────────────────

/**
 * 按行 + 分号切语句。注释整行丢弃；引号、flowchart 的 `[]`/`{}`/`|` 里的分号不算分隔符，
 * sequence 引号是字面量（不参与配对），class/state 的 `:` 之后整行按字面量处理。
 */
function splitStatements(source: string): string[] {
  const result: string[] = []
  let classBody = false
  for (const rawLine of source.split(/\r?\n/)) {
    let rest = rawLine.trim()
    if (rest.startsWith('%%{')) unsupported()
    if (rest.startsWith('%%')) continue
    if (/[#&][A-Za-z0-9_]+;/.test(rest)) unsupported()
    while (rest.length > 0) {
      const header = result[0] ?? ''
      const diagramHeader = header.split(/\s+/)[0] ?? ''
      if (
        header === 'classDiagram' &&
        (classBody || (rest.startsWith('class ') && classHeaderHasBody(rest)))
      ) {
        classBody = rest !== '}'
        result.push(rest)
        break
      }
      const colonText =
        header === 'classDiagram' || header === 'stateDiagram' || header === 'stateDiagram-v2'
      const flowchart = diagramHeader === 'flowchart' || diagramHeader === 'graph'
      let close: string | null = null
      let quoted = false
      let literal = header === 'sequenceDiagram'
      let end = -1
      for (let index = 0; index < rest.length; index += 1) {
        const char = rest[index]
        if (char === '"' && !literal) {
          quoted = !quoted
          continue
        }
        if (char === ':' && colonText && !quoted) {
          literal = true
          continue
        }
        if (char === ';' && !quoted && close === null) {
          end = index
          break
        }
        if (flowchart && !quoted) {
          if (close !== null && close === char) close = null
          else if (close === null && char === '[') close = ']'
          else if (close === null && char === '{') close = '}'
          else if (close === null && char === '|') close = '|'
        }
      }
      const statement = end < 0 ? rest : rest.slice(0, end)
      rest = end < 0 ? '' : rest.slice(end + 1).trim()
      if (statement.trim().length > 0) result.push(statement.trim())
    }
  }
  return result
}

/** `class Foo {` 这种带块的行：`{` 之前不能有分号（那样是一行写完的紧凑声明）。 */
function classHeaderHasBody(rest: string): boolean {
  const open = rest.indexOf('{')
  return open >= 0 && !rest.slice(0, open).includes(';')
}

/** 读标签到闭合符（开引号时先跳到配对引号）。返回 [原始标签, 剩余]。 */
function delimitedLabel(text: string, close: string): [string, string] {
  if (text.startsWith('"')) {
    const index = text.indexOf('"', 1)
    if (index < 0) unsupported()
    const end = index + 1
    const tail = text.slice(end)
    if (!tail.startsWith(close)) unsupported()
    return [text.slice(0, end), tail.slice(close.length)]
  }
  const index = text.indexOf(close)
  if (index < 0) unsupported()
  return [text.slice(0, index), text.slice(index + close.length)]
}

/** 标识符：字母开头，后接字母/数字/下划线。返回 [id, 剩余]。 */
function identifier(rest: string): [string, string] {
  const trimmed = rest.trimStart()
  const matched = /^[A-Za-z][A-Za-z0-9_]*/.exec(trimmed)
  if (matched === null) unsupported()
  const id = matched[0]
  // 与 codex 同口径：超长标识符算「语法之外」，不算「超出绘制上限」。
  if (id.length > MERMAID_ASCII_MAX_LABEL) unsupported()
  return [id, trimmed.slice(id.length)]
}

const ANY_WHITESPACE = [' ', '\t']

function hasSpacePrefix(text: string): boolean {
  return ANY_WHITESPACE.some((prefix) => text.startsWith(prefix))
}

// ───────────────────────────── 标签校验 ─────────────────────────────

/** 标签内容检查：不可见字符画不准边框，标记语言需要解码，一律拒绝。 */
function checkLabel(label: string): void {
  if (label.trim().length === 0) unsupported()
  checkLabelContent(label)
}

function checkLabelContent(label: string): void {
  const forbidden = ['┌', '┐', '└', '┘', '├', '┤', '╪', '◄']
  // 组合符（U+0301 这类）在终端里不单独占列，画布按 1 列算只会让整行左移、右边框错位。
  if (/\p{M}/u.test(label)) unsupported()
  for (const char of label) {
    const code = char.codePointAt(0) ?? 0
    // 控制字符（\n 由 multiline_label 提前拆掉）与零宽字符都会让画布错位。
    if (code < 0x20 || code === 0x7f || code === 0x200b || code === 0x200d) unsupported()
    if (forbidden.includes(char)) unsupported()
  }
  if (/<[A-Za-z/!?]/.test(label)) unsupported()
  if (displayWidth(label) > MERMAID_ASCII_MAX_LABEL) limit()
}

/** flowchart 标签：去引号；未加引号时不允许内嵌结构符。 */
function flowchartLabel(label: string): string {
  if (label.startsWith('"`')) unsupported()
  let text: string
  if (label.startsWith('"')) {
    if (!label.endsWith('"') || label.length < 2) unsupported()
    text = label.slice(1, -1)
  } else {
    if (/[[\]{}|]/.test(label)) unsupported()
    text = label
  }
  if (text.includes('"')) unsupported()
  return text
}

/** 多行标签：`<br>` 变行；空行保留但不涂空格（否则会盖住连线）。 */
function multilineLabel(label: string): string {
  const text = flowchartLabel(label).replace(/<br\s*\/?>/g, '\n')
  if (text.trim().length === 0) unsupported()
  return text
    .split('\n')
    .map((line) => {
      checkLabelContent(line)
      return line.trim().length === 0 ? '' : line
    })
    .join('\n')
}

// ───────────────────────────── flowchart 解析 ─────────────────────────────

type Direction = 'down' | 'up' | 'right' | 'left'

type Shape = 'rect' | 'decision' | 'stadium'

interface FlowNode {
  id: string
  label: string
  shape: Shape
  declared: boolean
  /** 成员行：class 的字段/方法、state 的描述、ER 的属性。画在标签下面，用一条 `─` 分隔。 */
  members: string[]
}

interface FlowEdge {
  from: number
  to: number
  label: string
  targetLabel: string
  sourceTip: string
  targetTip: string
  dashed: boolean
}

/** 分组框（`subgraph … end`）：成员节点连续排布，外面套一圈框线。 */
interface FlowSubgraph {
  id: string
  label: string
  nodes: number[]
}

interface FlowGraph {
  direction: Direction
  nodes: FlowNode[]
  edges: FlowEdge[]
  subgraphs: FlowSubgraph[]
}

function parseDirection(text: string): Direction {
  switch (text) {
    case 'TD':
    case 'TB':
      return 'down'
    case 'BT':
      return 'up'
    case 'LR':
      return 'right'
    case 'RL':
      return 'left'
    default:
      unsupported()
  }
}

const RESERVED_IDS = new Set([
  'end',
  'subgraph',
  'direction',
  'style',
  'class',
  'classDef',
  'linkStyle',
  'click',
])

/** 边运算符：按长到短匹配，避免 `-->` 被 `--` 抢走。 */
const EDGE_OPERATORS: readonly [string, string, string, boolean][] = [
  ['<-.->', '◄', '◄', true],
  ['<-->', '◄', '◄', false],
  ['-.->', '─', '◄', true],
  ['-.-', '─', '─', true],
  ['-->', '─', '◄', false],
  ['---', '─', '─', false],
]

function parseFlowchart(header: string, body: readonly string[]): FlowGraph {
  const tokens = header.split(/\s+/).filter((token) => token.length > 0)
  let direction: Direction
  if (tokens.length === 1 && (tokens[0] === 'flowchart' || tokens[0] === 'graph')) {
    direction = 'down'
  } else if (tokens.length === 2 && (tokens[0] === 'flowchart' || tokens[0] === 'graph')) {
    direction = parseDirection(tokens[1])
  } else {
    unsupported()
  }
  const graph: FlowGraph = { direction, nodes: [], edges: [], subgraphs: [] }
  let block: number | null = null
  for (const statement of body) {
    if (statement === 'end') {
      if (block === null) unsupported()
      // 空组不画：一个没有成员的框什么也不说明。
      if (graph.subgraphs[block]?.nodes.length === 0) unsupported()
      block = null
      continue
    }
    if (statement.startsWith('subgraph ') || statement.startsWith('subgraph\t')) {
      if (block !== null) unsupported()
      if (graph.subgraphs.length === MERMAID_ASCII_MAX_NODES) limit()
      const text = statement.slice('subgraph'.length).trim()
      let id: string
      let label: string
      const open = text.indexOf('[')
      if (open >= 0 && !text.startsWith('"')) {
        // `subgraph 组id[显示名]`
        const head = text.slice(0, open).trim()
        const [parsedId, restId] = identifier(head)
        if (restId.length > 0) unsupported()
        const [raw, restLabel] = delimitedLabel(text.slice(open + 1), ']')
        if (restLabel.trim().length > 0) unsupported()
        id = `${parsedId}`
        label = flowchartLabel(raw)
      } else {
        // `subgraph 显示名`：名字里没空白时拿名字当 id，否则生成一个。
        for (const operator of ['--', '==', '-.', '.-', '~~~']) {
          if (!text.startsWith('"') && text.includes(operator)) unsupported()
        }
        label = flowchartLabel(text)
        id = /\s/.test(label) ? `subGraph${String(graph.subgraphs.length)}` : label
      }
      checkLabel(label)
      if (id.length === 0 || graph.subgraphs.some((group) => group.id === id)) unsupported()
      block = graph.subgraphs.length
      graph.subgraphs.push({ id, label, nodes: [] })
      continue
    }
    let rest = statement
    let [from, remaining] = parseNodeList(rest, graph, block)
    rest = remaining
    while (rest.trimStart().length > 0) {
      rest = rest.trimStart()
      let label = ''
      let sourceTip = '─'
      let targetTip = '◄'
      let dashed = false
      const operator = EDGE_OPERATORS.find(([token]) => rest.startsWith(token))
      if (operator !== undefined) {
        const [token, source, target, isDashed] = operator
        const afterToken = rest.slice(token.length)
        // `---o` / `---x` 是圆头与叉头端点，本版不画；不拦的话 o/x 会被当成下一个节点 id，
        // 画出一条指向「节点 x」的假连线。
        if (target === '─' && (afterToken.startsWith('o') || afterToken.startsWith('x'))) unsupported()
        rest = afterToken.trimStart()
        if (rest.startsWith('|')) {
          const [raw, remainingLabel] = delimitedLabel(rest.slice(1), '|')
          label = multilineLabel(raw)
          rest = remainingLabel
        }
        sourceTip = source
        targetTip = target
        dashed = isDashed
      } else if (rest.startsWith('--') || rest.startsWith('-.')) {
        const stem = rest.startsWith('--') ? '--' : '.-'
        const after = rest.slice(2)
        const close = after.indexOf(stem)
        if (close < 0) unsupported()
        const text = after.slice(0, close)
        if (!hasSpacePrefix(text) || !text.trimEnd().endsWith(' ')) unsupported()
        rest = after.slice(close + stem.length)
        if (!rest.startsWith('>')) unsupported()
        rest = rest.slice(1)
        label = multilineLabel(text.trim())
        dashed = stem === '.-'
      } else {
        unsupported()
      }
      const [to, next] = parseNodeList(rest, graph, block)
      rest = next
      if (from.length * to.length > MERMAID_ASCII_MAX_EDGES - graph.edges.length) limit()
      for (const target of to) {
        for (const source of from) {
          graph.edges.push({
            from: source,
            to: target,
            label,
            targetLabel: '',
            sourceTip,
            targetTip,
            dashed,
          })
        }
      }
      from = to
    }
  }
  if (block !== null || graph.nodes.length === 0) unsupported()
  // 一组里一个节点都没有、或组名撞上节点名，码里就有歧义，整张图不画。
  for (const group of graph.subgraphs) {
    if (group.nodes.length === 0) unsupported()
    if (graph.nodes.some((node) => node.id === group.id)) unsupported()
  }
  return graph
}

/** 解析一个或多个用 `&` 并联的节点，返回索引与剩余文本。 */
function parseNodeList(rest: string, graph: FlowGraph, block: number | null): [number[], string] {
  let [node, remaining] = parseNode(rest, graph, block)
  const nodes = [node]
  for (;;) {
    const trimmed = remaining.trimStart()
    if (!trimmed.startsWith('&')) break
    if (nodes.length === MERMAID_ASCII_MAX_EDGES) limit()
    ;[node, remaining] = parseNode(trimmed.slice(1), graph, block)
    nodes.push(node)
  }
  return [nodes, remaining]
}

function parseNode(rest: string, graph: FlowGraph, block: number | null): [number, string] {
  const [id, afterId] = identifier(rest)
  if (RESERVED_IDS.has(id)) unsupported()
  // 长的形状定界符不能被当成简单节点里的标点。
  for (const open of ['[(', '[[', '[/', '[\\', '{{']) {
    if (afterId.startsWith(open)) unsupported()
  }
  let shape: Shape | null = null
  let open = ''
  let close = ''
  if (afterId.startsWith('[')) {
    shape = 'rect'
    open = '['
    close = ']'
  } else if (afterId.startsWith('{')) {
    shape = 'decision'
    open = '{'
    close = '}'
  } else if (afterId.startsWith('([')) {
    shape = 'stadium'
    open = '(['
    close = '])'
  }
  const index = nodeIndex(graph, id)
  if (block !== null) {
    // 一个节点只能属于一个组：先查所有组（codex parse.rs:208-215 同口径）。
    // 重复归组时后一组会变成空组，收尾检查再整张图退回源码，不画带空洞的图。
    const owned = graph.subgraphs.some((group) => group.nodes.includes(index))
    const group = graph.subgraphs[block]
    if (!owned && group !== undefined) group.nodes.push(index)
  }
  if (shape !== null) {
    const [raw, remaining] = delimitedLabel(afterId.slice(open.length), close)
    const label = multilineLabel(raw)
    const node = graph.nodes[index]
    if (node === undefined) unsupported()
    if (node.declared && (node.label !== label || node.shape !== shape)) unsupported()
    node.label = label
    node.shape = shape
    node.declared = true
    return [index, remaining]
  }
  return [index, afterId]
}

function nodeIndex(graph: FlowGraph, id: string): number {
  const existing = graph.nodes.findIndex((node) => node.id === id)
  if (existing >= 0) return existing
  if (graph.nodes.length === MERMAID_ASCII_MAX_NODES) limit()
  graph.nodes.push({ id, label: id, shape: 'rect', declared: false, members: [] })
  return graph.nodes.length - 1
}

// ───────────────────────────── state / class / er 解析 ─────────────────────────────

/** 节点成员（class 字段、state 描述、ER 属性）的行数上限。 */
const MEMBER_LIMIT = 16

/** 这几种图与 flowchart 共用一套画法：解析后产出的都是 `FlowGraph`。 */
function isRelationHeader(header: string): boolean {
  return (
    header === 'stateDiagram' ||
    header === 'stateDiagram-v2' ||
    header === 'classDiagram' ||
    header === 'erDiagram'
  )
}

/** state / class / er 的统一入口：前两者走 state 语法，后两者走关系语法。 */
function parseRelations(header: string, body: readonly string[]): FlowGraph {
  if (header === 'stateDiagram' || header === 'stateDiagram-v2') return parseState(body)
  return parseClassOrEr(header === 'erDiagram', body)
}

/** 往节点里追加一行成员：第一次是「标签」，之后才进成员表（与 codex 的 add_description 同口径）。 */
function addDescription(graph: FlowGraph, index: number, description: string): void {
  const node = graph.nodes[index]
  if (node === undefined) unsupported()
  if (!node.declared) {
    node.label = description
    node.declared = true
    return
  }
  if (node.members.length === MEMBER_LIMIT) limit()
  node.members.push(description)
}

/**
 * 读基数标注（`"1"`、`"0..*"` 这类）。没写就返回空串，剩下的文本原样交回。
 *
 * 只认引号形式：不带引号的基数会和节点 id 混在一起，分不清哪里是基数、哪里是节点。
 */
function cardinality(rest: string): [string, string] {
  const trimmed = rest.trimStart()
  if (!trimmed.startsWith('"')) return ['', trimmed]
  const close = trimmed.indexOf('"', 1)
  if (close < 0) unsupported()
  const value = trimmed.slice(1, close)
  checkLabel(value)
  return [value, trimmed.slice(close + 1)]
}

/** class 的成员行：不接受花括号（那是另一个块的开始）。 */
function classMember(line: string): string {
  if (line.includes('{') || line.includes('}')) unsupported()
  checkLabel(line)
  return line
}

/** ER 属性行：`type name [PK,FK] ["注释"]`，规范化成一行文本。 */
function erAttribute(line: string): string {
  const [dataType, afterType] = identifier(line)
  if (!/^\s/.test(afterType)) unsupported()
  const [name, afterName] = identifier(afterType)
  const rest = afterName.trim()
  let keys = rest
  let comment: string | null = null
  const quote = rest.indexOf('"')
  if (quote >= 0) {
    const tail = rest.slice(quote + 1)
    if (!tail.endsWith('"') || tail.slice(0, -1).includes('"')) unsupported()
    comment = tail.slice(0, -1)
    checkLabel(comment)
    keys = rest.slice(0, quote).trim()
  }
  if (keys.length > 0 && !keys.split(',').every((key) => ['PK', 'FK', 'UK'].includes(key.trim()))) unsupported()
  let result = `${dataType} ${name}`
  if (keys.length > 0) result += ` ${keys}`
  if (comment !== null) result += ` — ${comment}`
  checkLabel(result)
  return result
}

function parseClassOrEr(er: boolean, body: readonly string[]): FlowGraph {
  const graph: FlowGraph = { direction: 'down', nodes: [], edges: [], subgraphs: [] }
  let block: number | null = null
  let directionSeen = false
  for (const line of body) {
    if (block !== null) {
      if (line === '}') {
        block = null
        continue
      }
      const member = er ? erAttribute(line) : classMember(line)
      const node = graph.nodes[block]
      if (node === undefined) unsupported()
      if (node.members.length === MEMBER_LIMIT) limit()
      node.members.push(member)
      continue
    }
    if (line.startsWith('direction ')) {
      if (directionSeen) unsupported()
      graph.direction = parseDirection(line.slice('direction '.length).trim())
      directionSeen = true
      continue
    }
    const declaration = !er && line.startsWith('class ')
    let rest = declaration ? line.slice('class '.length) : line
    const [id, afterId] = identifier(rest)
    rest = afterId.trimStart()
    // accTitle / accDescr 是无障碍用的替代文本块，本渲染器不消费它们。
    const title = id === 'accTitle' || (er && id.toLowerCase() === 'acctitle')
    const description = id === 'accDescr' || (er && id.toLowerCase() === 'accedescr')
    if (
      !declaration &&
      ((title && rest.startsWith(':')) || (description && (rest.startsWith(':') || rest.startsWith('{'))))
    ) {
      unsupported()
    }
    const from = nodeIndex(graph, id)
    if (rest === '{' && (er || declaration)) {
      block = from
      continue
    }
    if (declaration || (er && rest.length === 0)) {
      if (rest.length > 0) unsupported()
      continue
    }
    if (!er && rest.startsWith(':') && !rest.startsWith('::')) {
      const member = rest.slice(1).trim()
      checkLabel(member)
      const node = graph.nodes[from]
      if (node === undefined) unsupported()
      if (node.members.length === MEMBER_LIMIT) limit()
      node.members.push(member)
      continue
    }

    // 关系行：`A <|-- B`、`A ||--o{ B : 说明`
    let sourceCard = ''
    if (!er) {
      const [card, afterCard] = cardinality(rest)
      sourceCard = card
      rest = afterCard
    }
    rest = rest.trimStart()
    const dash = rest.indexOf('--')
    const dot = rest.indexOf('..')
    const split = dash < 0 ? dot : dot < 0 ? dash : Math.min(dash, dot)
    if (split < 0) unsupported()
    if (split > 2) unsupported()
    const left = rest.slice(0, split)
    const dashed = rest.slice(split, split + 2) === '..'
    rest = rest.slice(split + 2)

    let sourceTip = '─'
    let targetTip = '─'
    let targetCard = ''
    if (er) {
      const sourceCards: Record<string, string> = { '||': '1', '|o': '0..1', '}|': '1..many', '}o': '0..many' }
      sourceCard = sourceCards[left] ?? unsupported()
      const right = rest.slice(0, 2)
      const targetCards: Record<string, string> = { '||': '1', 'o|': '0..1', '|{': '1..many', 'o{': '0..many' }
      targetCard = targetCards[right] ?? unsupported()
      rest = rest.slice(2)
    } else {
      const sourceTips: Record<string, string> = { '': '─', '<': '◄', '<|': '◁', '*': '◆', o: '◇' }
      sourceTip = sourceTips[left] ?? unsupported()
      for (const [token, tip] of [
        ['|>', '◁'],
        ['>', '◄'],
        ['*', '◆'],
        ['o', '◇'],
      ] as const) {
        if (!rest.startsWith(token)) continue
        // 单字母聚合符不能吃掉一个以 o 开头的节点 id。
        if (token === 'o' && /^[A-Za-z0-9_]/.test(rest.slice(1))) continue
        targetTip = tip
        rest = rest.slice(token.length)
        break
      }
      const [card, afterCard] = cardinality(rest)
      targetCard = card
      rest = afterCard
    }

    const [toId, afterTo] = identifier(rest)
    const to = nodeIndex(graph, toId)
    rest = afterTo.trim()
    let label = ''
    if (rest.startsWith(':') && !rest.startsWith('::')) {
      const text = rest.slice(1).trim()
      if (er && text.includes('"')) unsupported()
      checkLabel(text)
      label = text
    } else if (rest.length > 0 || er) {
      unsupported()
    }
    if (graph.edges.length === MERMAID_ASCII_MAX_EDGES) limit()
    const composed = sourceCard === '' ? label : label === '' ? `(${sourceCard})` : `(${sourceCard}) ${label}`
    graph.edges.push({
      from,
      to,
      label: composed,
      targetLabel: targetCard === '' ? '' : `(${targetCard})`,
      sourceTip,
      targetTip,
      dashed,
    })
  }
  if (block !== null || graph.nodes.length === 0) unsupported()
  return graph
}

/** 扁平状态机：`[*]` 是初始/终止伪状态，`A --> B : 事件` 是有向迁移。 */
function parseState(body: readonly string[]): FlowGraph {
  const graph: FlowGraph = { direction: 'down', nodes: [], edges: [], subgraphs: [] }
  let directionSeen = false
  for (const line of body) {
    if (line === 'state' || line === 'direction' || line === 'note' || line === 'end' || line === 'hide') {
      unsupported()
    }
    if (line.startsWith('direction ')) {
      if (directionSeen) unsupported()
      graph.direction = parseDirection(line.slice('direction '.length).trim())
      directionSeen = true
      continue
    }
    let rest = line
    // `state "显示名" as 别名`
    if (rest.startsWith('state "')) {
      const after = rest.slice('state "'.length)
      const close = after.indexOf('"')
      if (close < 0) unsupported()
      const label = after.slice(0, close)
      checkLabel(label)
      const tail = after.slice(close + 1).trimStart()
      if (!tail.startsWith('as ')) unsupported()
      const [id, afterId] = identifier(tail.slice(3))
      if (afterId.trim().length > 0) unsupported()
      addDescription(graph, nodeIndex(graph, id), label)
      continue
    }
    let from: number
    if (rest.startsWith('[*]')) {
      rest = rest.slice(3)
      from = nodeIndex(graph, '[initial]')
      const node = graph.nodes[from]
      if (node !== undefined) node.label = '● initial'
    } else {
      const [id, afterId] = identifier(rest)
      rest = afterId
      const lower = id.toLowerCase()
      if ((lower === 'acctitle' || lower === 'accedescr') && rest.trimStart().startsWith(':')) unsupported()
      from = nodeIndex(graph, id)
    }
    rest = rest.trim()
    if (rest.length === 0 && graph.nodes[from]?.id !== '[initial]') continue
    if (rest.startsWith(':') && !rest.startsWith('::')) {
      if (graph.nodes[from]?.id === '[initial]') unsupported()
      const description = rest.slice(1).trim()
      checkLabel(description)
      addDescription(graph, from, description)
      continue
    }
    if (!rest.startsWith('-->')) unsupported()
    rest = rest.slice(3).trimStart()
    let to: number
    if (rest.startsWith('[*]')) {
      rest = rest.slice(3)
      to = nodeIndex(graph, '[final]')
      const node = graph.nodes[to]
      if (node !== undefined) node.label = '◎ final'
    } else {
      const [id, afterId] = identifier(rest)
      to = nodeIndex(graph, id)
      rest = afterId
    }
    rest = rest.trim()
    let label = ''
    if (rest.startsWith(':') && !rest.startsWith('::')) {
      label = rest.slice(1).trim()
      checkLabel(label)
    } else if (rest.length > 0) {
      unsupported()
    }
    if (graph.edges.length === MERMAID_ASCII_MAX_EDGES) limit()
    graph.edges.push({ from, to, label, targetLabel: '', sourceTip: '─', targetTip: '◄', dashed: false })
  }
  if (graph.nodes.length === 0) unsupported()
  return graph
}

// ───────────────────────────── 画布 ─────────────────────────────

/** 一个字符格：`\0` 是宽字符的占位（输出时跳过），`' '` 是空格。 */
type Cell = string

interface Canvas {
  cells: Cell[][]
  horizontal: boolean
}

function makeCanvas(width: number, height: number, horizontal: boolean): Canvas {
  const cells: Cell[][] = []
  for (let y = 0; y < height; y += 1) {
    cells.push(new Array<Cell>(width).fill(' '))
  }
  return { cells, horizontal }
}

/** 转置 90°（LR/RL 方向画同一张纵向图再转过来）。 */
function transposeCell(cell: string): string {
  switch (cell) {
    case '─':
      return '│'
    case '│':
      return '─'
    case '┄':
      return '┆'
    case '┆':
      return '┄'
    case '┐':
      return '└'
    case '└':
      return '┐'
    case '╮':
      return '╰'
    case '╰':
      return '╮'
    case '├':
      return '┬'
    case '┬':
      return '├'
    case '◄':
      return '▲'
    case '▲':
      return '◄'
    case '◁':
      return '△'
    case '△':
      return '◁'
    default:
      return cell
  }
}

/** 写一格。越界静默丢弃：宁可少一笔，也不让整张图抛异常。 */
function setCell(canvas: Canvas, across: number, along: number, cell: Cell): void {
  const y = canvas.horizontal ? across : along
  const x = canvas.horizontal ? along : across
  const row = canvas.cells[y]
  if (row === undefined || x < 0 || x >= row.length) return
  row[x] = canvas.horizontal ? transposeCell(cell) : cell
}

function getCell(canvas: Canvas, across: number, along: number): Cell {
  const y = canvas.horizontal ? across : along
  const x = canvas.horizontal ? along : across
  const row = canvas.cells[y]
  if (row === undefined || x < 0 || x >= row.length) return ' '
  return canvas.horizontal ? transposeCell(row[x]) : row[x]
}

/** 写文字：宽字符占两格，第二格留 `\0` 占位。越界截断。 */
function putText(row: Cell[], column: number, text: string): void {
  let x = column
  for (const char of text) {
    const width = displayWidth(char)
    if (x < 0 || x >= row.length) return
    row[x] = char
    for (let i = 1; i < width; i += 1) {
      if (x + i < row.length) row[x + i] = '\0'
    }
    x += width
  }
}

/** 画布 → 行：跳过占位、右裁空格。 */
function finish(canvas: Canvas): string[] {
  return canvas.cells.map((row) => {
    let text = ''
    for (const cell of row) {
      if (cell === '\0') continue
      text += cell
    }
    return text.replace(/\s+$/, '')
  })
}

// ───────────────────────────── flowchart 绘制 ─────────────────────────────

function nodeLines(node: FlowNode): string[] {
  const lines = node.label.split('\n')
  if (node.shape === 'decision') lines[0] = `◇ ${lines[0] ?? ''}`
  if (node.members.length > 0) {
    // 成员行与标签之间画一条横线，长度取「标签/成员里最宽的一行」。
    const width = Math.max(...lines.map((line) => displayWidth(line)), ...node.members.map((line) => displayWidth(line)))
    lines.push('─'.repeat(width))
    lines.push(...node.members)
  }
  return lines
}

/**
 * 单列堆叠 + 右侧独立车道。
 *
 * 纵向（TD/TB）直接画；LR/RL 画好再转置，BT 把节点顺序倒过来。每个节点的高度 =
 * 标签行数 + 端口数 + 2（上下边框），端口就是「从这里出去/进来的那条边」的锚点，
 * 所以同一节点的多条边不会叠在同一点上。
 *
 * 有 `subgraph` 时整张图往右让 2 列（`inset`），组内节点连续排布、外面套一圈框；
 * 组内边用靠近节点的车道，跨组的边用框外的车道，所以框线不会被无关的连线穿过。
 */
function renderGraph(graph: FlowGraph, maxWidth: number): string[] {
  const horizontal = graph.direction === 'right' || graph.direction === 'left'
  const labels = graph.nodes.map(nodeLines)
  const boxCross = horizontal
    ? Math.max(0, ...labels.map((lines) => lines.length)) + 2
    : Math.max(0, ...labels.flat().map((line) => displayWidth(line))) + 4
  const edgeLabelWidth = Math.max(
    0,
    ...graph.edges.flatMap((edge) => [edge.label, edge.targetLabel]).flatMap((label) => label.split('\n')).map((line) => displayWidth(line)),
  )
  const edgeLabelHeight = Math.max(
    1,
    ...graph.edges.flatMap((edge) => [edge.label, edge.targetLabel]).map((label) => label.split('\n').length),
  )

  const counts = new Array<number>(graph.nodes.length).fill(0)
  const ports: [number, number][] = []
  for (const edge of graph.edges) {
    const source = counts[edge.from] ?? 0
    counts[edge.from] = source + (horizontal ? 1 : edge.label.split('\n').length)
    const target = counts[edge.to] ?? 0
    counts[edge.to] = target + (horizontal ? 1 : edge.targetLabel.split('\n').length)
    ports.push([source, target])
  }
  const stride = horizontal ? edgeLabelWidth + 2 : 1
  const sizes = labels.map((lines, index) =>
    horizontal
      ? Math.max(
          Math.max(0, ...lines.map((line) => displayWidth(line))) + 4,
          (counts[index] ?? 0) * stride + 2,
        )
      : lines.length + (counts[index] ?? 0) + 2,
  )

  const grouped = graph.subgraphs.length > 0
  const inset = grouped ? 2 : 0
  const membership = new Array<number | null>(graph.nodes.length).fill(null)
  graph.subgraphs.forEach((group, groupIndex) => {
    for (const node of group.nodes) membership[node] = groupIndex
  })

  // 同一组的节点必须连续：遇到组就把整组按声明顺序铺开，组与组之间不交错。
  const order: number[] = []
  for (const [node, group] of membership.entries()) {
    if (order.includes(node)) continue
    if (group === null) {
      order.push(node)
    } else {
      const members = [...(graph.subgraphs[group]?.nodes ?? [])].sort((a, b) => a - b)
      order.push(...members)
    }
  }
  if (graph.direction === 'up' || graph.direction === 'left') order.reverse()

  const starts = new Array<number>(graph.nodes.length).fill(0)
  const frames = graph.subgraphs.map((): [number, number] => [0, 0])
  let along = 0
  let position = 0
  while (position < order.length) {
    const node = order[position] ?? 0
    const group = membership[node] ?? null
    if (group === null) {
      starts[node] = along
      along += (sizes[node] ?? 0) + 2
      position += 1
      continue
    }
    const frameStart = along
    along += 2
    while (position < order.length && membership[order[position] ?? 0] === group) {
      const member = order[position] ?? 0
      starts[member] = along
      along += (sizes[member] ?? 0) + 2
      position += 1
    }
    if (horizontal) {
      along = Math.max(along, frameStart + displayWidth(graph.subgraphs[group]?.label ?? '') + 4)
    }
    frames[group] = [frameStart, along - 1]
    along += 2
  }

  const firstLane = inset + boxCross + (horizontal ? edgeLabelHeight + 3 : edgeLabelWidth + 5)
  const internal = graph.edges.map(
    (edge) => membership[edge.from] !== null && membership[edge.from] === membership[edge.to],
  )
  const internalCount = internal.filter((value) => value).length
  let frameCross = inset + boxCross + 2
  if (graph.edges.length > 0) frameCross = Math.max(frameCross, firstLane + internalCount * 2 + 1)
  if (!horizontal && grouped) {
    frameCross = Math.max(frameCross, ...graph.subgraphs.map((group) => displayWidth(group.label) + 4))
  }
  const externalLane = grouped ? frameCross + 2 : firstLane
  let nextInternal = 0
  let nextExternal = 0
  const lanes: number[] = internal.map((isInternal) => {
    if (isInternal) {
      const lane = firstLane + nextInternal * 2
      nextInternal += 1
      return lane
    }
    const lane = externalLane + nextExternal * 2
    nextExternal += 1
    return lane
  })
  const across = Math.max(
    inset + boxCross,
    ...(lanes.length > 0 ? lanes.map((lane) => lane + 1) : [inset + boxCross]),
    grouped ? frameCross : 0,
  )
  const width = horizontal ? along - 2 : across
  const height = horizontal ? across : along - 2
  if (width > maxWidth) tooWide()
  if (width * height > MERMAID_ASCII_MAX_CELLS) limit()

  const canvas = makeCanvas(width, height, horizontal)

  // 分组框先画：节点的框线在 inset 之后，与它不重叠，后画的节点不会把组框擦掉。
  graph.subgraphs.forEach((group, groupIndex) => {
    const [start, end] = frames[groupIndex] ?? [0, 0]
    for (let x = 1; x < frameCross - 1; x += 1) {
      setCell(canvas, x, start, '─')
      setCell(canvas, x, end, '─')
    }
    for (let y = start + 1; y < end; y += 1) {
      setCell(canvas, 0, y, '│')
      setCell(canvas, frameCross - 1, y, '│')
    }
    setCell(canvas, 0, start, '┌')
    setCell(canvas, frameCross - 1, start, '┐')
    setCell(canvas, 0, end, '└')
    setCell(canvas, frameCross - 1, end, '┘')
    const row = canvas.cells[horizontal ? 0 : start]
    if (row !== undefined) putText(row, horizontal ? start + 2 : 2, group.label)
  })

  for (const [index, lines] of labels.entries()) {
    const start = starts[index] ?? 0
    const end = start + (sizes[index] ?? 0) - 1
    const stadium = graph.nodes[index]?.shape === 'stadium'
    const [topLeft, topRight, bottomLeft, bottomRight] = stadium
      ? ['╭', '╮', '╰', '╯']
      : ['┌', '┐', '└', '┘']
    setCell(canvas, inset, start, topLeft)
    setCell(canvas, inset + boxCross - 1, start, topRight)
    setCell(canvas, inset, end, bottomLeft)
    setCell(canvas, inset + boxCross - 1, end, bottomRight)
    for (let x = 1; x < boxCross - 1; x += 1) {
      setCell(canvas, inset + x, start, '─')
      setCell(canvas, inset + x, end, '─')
    }
    for (let y = start + 1; y < end; y += 1) {
      setCell(canvas, inset, y, '│')
      setCell(canvas, inset + boxCross - 1, y, '│')
    }
    for (const [lineIndex, line] of lines.entries()) {
      // 横向时画布已经转置过：行是 across 轴（所以要带 inset）、列是 along 轴。
      if (horizontal) putText(canvas.cells[inset + lineIndex + 1] ?? [], start + 2, line)
      else putText(canvas.cells[start + lineIndex + 1] ?? [], inset + 2, line)
    }
  }

  const endpoints = graph.edges.map((edge, index) => {
    const [sourcePort, targetPort] = ports[index] ?? [0, 0]
    const offset = (node: number, port: number): number =>
      (starts[node] ?? 0) +
      (horizontal
        ? 1 + port * stride
        : (labels[node]?.length ?? 0) + 1 + port)
    return [offset(edge.from, sourcePort), offset(edge.to, targetPort)] as const
  })

  // 先画所有车道，再画端点行：交叉标记与遍历顺序无关。
  graph.edges.forEach((edge, index) => {
    const [source, target] = endpoints[index] ?? [0, 0]
    const lane = lanes[index] ?? 0
    for (let y = Math.min(source, target) + 1; y < Math.max(source, target); y += 1) {
      setCell(canvas, lane, y, edge.dashed ? '┆' : '│')
    }
  })
  graph.edges.forEach((edge, index) => {
    const [source, target] = endpoints[index] ?? [0, 0]
    const lane = lanes[index] ?? 0
    for (const y of [source, target]) {
      for (let x = inset + boxCross; x < lane; x += 1) {
        const existing = getCell(canvas, x, y)
        // 跨组边要穿过组框的右边线，那里画 `┼` 表示「线穿过去了」，不是框的分叉点。
        const atFrameEdge =
          grouped && x === frameCross - 1 && membership[y === source ? edge.from : edge.to] !== null
        const cell = atFrameEdge ? '┼' : existing === '│' || existing === '┆' ? '╪' : edge.dashed ? '┄' : '─'
        setCell(canvas, x, y, cell)
      }
    }
    setCell(canvas, inset + boxCross - 1, source, '├')
    setCell(canvas, inset + boxCross - 1, target, '├')
    setCell(canvas, inset + boxCross, source, edge.sourceTip)
    setCell(canvas, inset + boxCross, target, edge.targetTip)
    setCell(canvas, lane, source, source < target ? '┐' : '┘')
    setCell(canvas, lane, target, source < target ? '┘' : '┐')
    for (const [port, label] of [
      [source, edge.label],
      [target, edge.targetLabel],
    ] as const) {
      if (label.length === 0) continue
      const x = horizontal ? port + 1 : inset + boxCross + 2
      const baseY = horizontal ? inset + boxCross + 1 : port
      // 标签可能有 `<br>` 换来的多行：逐行往下写。整串交给 putText 的话，`\n` 会被当成
      // 一个显示宽度 1 的字符塞进同一行，本行后面全歪、ink 渲染时还会突然断行。
      for (const [lineIndex, line] of label.split('\n').entries()) {
        const row = canvas.cells[baseY + lineIndex]
        if (row !== undefined) putText(row, x, line)
      }
    }
  })

  return finish(canvas)
}

// ───────────────────────────── sequenceDiagram ─────────────────────────────

type SequenceEvent =
  | {
      kind: 'message'
      from: number
      to: number
      text: string
      dashed: boolean
      arrow: string
    }
  | { kind: 'open'; text: string }
  | { kind: 'branch'; text: string }
  | { kind: 'close' }
  | { kind: 'note'; left: number; right: number; text: string }

const SEQUENCE_MAX_PARTICIPANTS = 8
const SEQUENCE_MAX_EVENTS = 64
const SEQUENCE_MAX_FRAMES = 4

const SEQUENCE_ARROWS: readonly [string, boolean, string][] = [
  ['-->>', true, '▶'],
  ['->>', false, '▶'],
  ['-->', true, '┄'],
  ['->', false, '─'],
  ['--x', true, 'x'],
  ['-x', false, 'x'],
]

/** 参与者表：id → [id, 显示名, 是否显式声明]。 */
interface People {
  entries: { id: string; label: string; declared: boolean }[]
}

function participant(people: People, id: string): number {
  const existing = people.entries.findIndex((entry) => entry.id === id)
  if (existing >= 0) return existing
  if (people.entries.length === SEQUENCE_MAX_PARTICIPANTS) limit()
  people.entries.push({ id, label: id, declared: false })
  return people.entries.length - 1
}

/** 事件表上限只在入表这一处判，省得每个分支各写一遍。 */
function pushSequenceEvent(events: SequenceEvent[], event: SequenceEvent): void {
  if (events.length === SEQUENCE_MAX_EVENTS) limit()
  events.push(event)
}

function renderSequence(body: readonly string[], maxWidth: number): string[] {
  const people: People = { entries: [] }
  const events: SequenceEvent[] = []
  const blocks: { kind: string; branched: boolean }[] = []

  for (const line of body) {
    let rest = line
    if (line.startsWith('participant ') || line.startsWith('actor ')) {
      rest = line.startsWith('participant ') ? line.slice('participant '.length) : line.slice('actor '.length)
      const [id, afterId] = identifier(rest)
      rest = afterId
      const trimmed = rest.trimStart()
      let label = id
      if (trimmed.startsWith('as ')) {
        label = trimmed.slice(3)
        checkLabel(label)
      } else if (rest.trim().length === 0) {
        label = id
      } else {
        unsupported()
      }
      const index = participant(people, id)
      const person = people.entries[index]
      if (person === undefined || person.declared) unsupported()
      person.label = line.startsWith('actor ') ? `${label} (actor)` : label
      person.declared = true
      continue
    }
    if (line === 'end') {
      if (blocks.pop() === undefined) unsupported()
      pushSequenceEvent(events, { kind: 'close' })
      continue
    }
    if (line.startsWith('else ')) {
      const top = blocks[blocks.length - 1]
      if (top === undefined || top.kind !== 'alt' || top.branched) unsupported()
      top.branched = true
      const text = line.slice('else '.length)
      checkLabel(text)
      pushSequenceEvent(events, { kind: 'branch', text: `else ${text}` })
      continue
    }
    const frame = /^(loop|alt|opt|critical|break)\s+(.+)$/.exec(line)
    if (frame !== null) {
      const [, kind, text] = frame
      checkLabel(text ?? '')
      if (blocks.length === SEQUENCE_MAX_FRAMES) limit()
      blocks.push({ kind: kind ?? '', branched: false })
      pushSequenceEvent(events, { kind: 'open', text: `${kind} ${text}` })
      continue
    }
    if (line.startsWith('Note over ') || line.startsWith('note over ')) {
      rest = line.startsWith('Note over ') ? line.slice('Note over '.length) : line.slice('note over '.length)
      const [leftId, afterLeft] = identifier(rest)
      rest = afterLeft
      const left = participant(people, leftId)
      let right = left
      if (rest.trimStart().startsWith(',')) {
        const [nextId, afterComma] = identifier(rest.trimStart().slice(1))
        right = participant(people, nextId)
        rest = afterComma
      }
      const afterColon = rest.trimStart()
      if (!afterColon.startsWith(':')) unsupported()
      const text = afterColon.slice(1).trim()
      checkLabel(text)
      pushSequenceEvent(events, { kind: 'note', left: Math.min(left, right), right: Math.max(left, right), text })
      continue
    }
    // 消息
    const [fromId, afterFrom] = identifier(line)
    rest = afterFrom.trimStart()
    let operator: { dashed: boolean; arrow: string } | null = null
    for (const [token, dashed, arrow] of SEQUENCE_ARROWS) {
      if (rest.startsWith(token)) {
        rest = rest.slice(token.length)
        operator = { dashed, arrow }
        break
      }
    }
    if (operator === null) unsupported()
    const [toId, afterTo] = identifier(rest)
    rest = afterTo.trimStart()
    if (!rest.startsWith(':')) unsupported()
    const text = rest.slice(1).trim()
    checkLabel(text)
    const from = participant(people, fromId)
    const to = participant(people, toId)
    pushSequenceEvent(events, { kind: 'message', from, to, text, dashed: operator.dashed, arrow: operator.arrow })
  }
  if (blocks.length > 0 || people.entries.length === 0) unsupported()

  const nameWidth = Math.max(0, ...people.entries.map((person) => displayWidth(person.label)))
  const textWidth = Math.max(
    0,
    ...events.map((event) => {
      if (event.kind === 'message' || event.kind === 'open' || event.kind === 'branch') {
        return displayWidth(event.text)
      }
      if (event.kind === 'note') return displayWidth(event.text) + 6
      return 0
    }),
  )
  const boxWidth = nameWidth + 4
  const stride = Math.max(boxWidth + 2, textWidth + 4)
  const centers = people.entries.map((_, index) => 10 + Math.floor(boxWidth / 2) + stride * index)
  const last = centers[centers.length - 1] ?? 0
  const width = Math.max(last + boxWidth - Math.floor(boxWidth / 2) + 10, last + textWidth + 14)
  if (width * (3 + 4 * events.length) > MERMAID_ASCII_MAX_CELLS) limit()

  const rows: Cell[][] = [0, 1, 2].map(() => new Array<Cell>(width).fill(' '))
  people.entries.forEach((person, index) => {
    const center = centers[index] ?? 0
    const left = center - Math.floor(boxWidth / 2)
    const right = left + boxWidth - 1
    const top = rows[0]
    const middle = rows[1]
    const bottom = rows[2]
    if (top === undefined || middle === undefined || bottom === undefined) return
    top[left] = '┌'
    top[right] = '┐'
    bottom[left] = '└'
    bottom[right] = '┘'
    for (let x = left + 1; x < right; x += 1) {
      top[x] = '─'
      bottom[x] = '─'
    }
    middle[left] = '│'
    middle[right] = '│'
    putText(middle, left + 2, person.label)
  })

  let depth = 0
  for (const event of events) {
    const count = event.kind === 'message' && event.from === event.to ? 4 : 3
    const top = rows.length
    for (let i = 0; i < count; i += 1) {
      const row = new Array<Cell>(width).fill(' ')
      for (const center of centers) row[center] = '│'
      for (let level = 0; level < depth; level += 1) {
        row[level * 2] = '│'
        row[width - 1 - level * 2] = '│'
      }
      rows.push(row)
    }
    if (event.kind === 'message') {
      const a = centers[event.from] ?? 0
      const b = centers[event.to] ?? 0
      const arrow = a >= b && event.arrow === '▶' ? '◀' : event.arrow
      const stroke = event.dashed ? '┄' : '─'
      const nameRow = rows[top]
      const lineRow = rows[top + 1]
      const tailRow = rows[top + 2]
      if (nameRow === undefined || lineRow === undefined || tailRow === undefined) continue
      putText(nameRow, Math.min(a, b) + 2, event.text)
      if (a === b) {
        for (let x = a; x < a + 4; x += 1) {
          lineRow[x] = stroke
          tailRow[x] = stroke
        }
        lineRow[a] = '├'
        lineRow[a + 4] = '┐'
        tailRow[a + 4] = '┘'
        tailRow[a] = arrow
      } else {
        for (let x = Math.min(a, b); x <= Math.max(a, b); x += 1) lineRow[x] = stroke
        for (const center of centers) {
          if (center > Math.min(a, b) && center < Math.max(a, b)) lineRow[center] = '┼'
        }
        lineRow[a] = a < b ? '├' : '┤'
        lineRow[b] = arrow
      }
    } else if (event.kind === 'note') {
      const label = `Note: ${event.text}`
      const start = centers[event.left] ?? 0
      const end = Math.max(centers[event.right] ?? 0, start + displayWidth(label) + 3)
      const topRow = rows[top]
      const middleRow = rows[top + 1]
      const bottomRow = rows[top + 2]
      if (topRow === undefined || middleRow === undefined || bottomRow === undefined) continue
      for (let x = start; x <= end; x += 1) {
        topRow[x] = '─'
        bottomRow[x] = '─'
        middleRow[x] = ' '
      }
      topRow[start] = '┌'
      topRow[end] = '┐'
      bottomRow[start] = '└'
      bottomRow[end] = '┘'
      middleRow[start] = '│'
      middleRow[end] = '│'
      putText(middleRow, start + 2, label)
    } else if (event.kind === 'open' || event.kind === 'branch') {
      const opening = !event.text.startsWith('else ')
      if (opening) depth += 1
      const left = (depth - 1) * 2
      const right = width - 1 - left
      const topRow = rows[top]
      if (topRow === undefined) continue
      for (let x = left; x <= right; x += 1) topRow[x] = '─'
      topRow[left] = opening ? '┌' : '├'
      topRow[right] = opening ? '┐' : '┤'
      putText(topRow, left + 2, event.text)
      for (const row of rows.slice(top + 1, top + 3)) {
        row[left] = '│'
        row[right] = '│'
      }
    } else {
      depth -= 1
      const left = depth * 2
      const right = width - 1 - left
      const topRow = rows[top]
      if (topRow === undefined) continue
      for (let x = left; x <= right; x += 1) topRow[x] = '─'
      topRow[left] = '└'
      topRow[right] = '┘'
      for (const row of rows.slice(top + 1, top + 3)) {
        row[left] = ' '
        row[right] = ' '
      }
    }
  }

  for (const row of rows) {
    const lastFilled = row.reduce((last, cell, index) => (cell === ' ' ? last : index), -1)
    if (lastFilled >= maxWidth) tooWide()
  }
  return rows.map((row) => row.filter((cell) => cell !== '\0').join('').replace(/\s+$/, ''))
}
