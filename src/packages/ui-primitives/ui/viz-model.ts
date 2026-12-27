/**
 * 可视化卡（`card: 'viz'`）的纯逻辑：把宿主交来的卡片数据校验成界面能直接画的形状。
 *
 * 数据从哪来——**只认卡片数据，不解析结果文本**：宿主把一张图的全部字段按 `viz` 卡词汇
 * 交在 `presentation.result` 上（`src/contract/viz.ts` 定形状）。结果文本那边只有一句
 * 「生成了 3 张图」式的散文，从散文里抠数值与标签只能靠猜，猜错就把一条曲线画成另一条。
 *
 * 三条口径（与 `web-model` / `media-model` 同一套）：
 *
 *   1. **坏形状整份作废**：任何一个点不是有限数、任何一条边的端点指向不存在的节点、
 *      `donut` 给了两条系列——整份返回 `invalid`，调用方回落通用工具卡（参数与结果原文
 *      一个字都不丢）。半张图画出来比不画更糟：读者会把它当成全部事实。
 *   2. **超限截断、不整张作废**：点数 / 节点数 / 边数顶到上限时保留前 N 条并置
 *      `truncated`——趋势与结构还在，读者只要知道「这不是全部」。截断节点后两端有一端
 *      不在保留集里的边一起丢掉（留着就是一条画不出来的悬空边）。
 *   3. **可空字段只认「没给」**：`null` 与缺省等价；给了字符串以外的类型算坏数据
 *      （`title: 123` 不是「没有标题」，是宿主写坏了）。
 *
 * 本文件**零运行时 import**（只 `import type`）：与 `web-model` / `media-model` 同一条
 * 红线——探针用 Node 的类型擦除直接载入它跑真代码，不必在探针里复刻一份判据。
 *
 * @module dsc-ui-shell/plugins/transcript/tool-card/viz-model
 */
import type {
  VizCardView,
  VizChartSpec,
  VizFlowEdge,
  VizFlowNode,
  VizSeries,
  VizSeriesPoint,
} from '../../../contract.js'

/** 一张卡最多画几条系列（环形图只允许 1 条，见 {@link chartOutcome}）。 */
export const VIZ_MAX_SERIES = 8

/** 一条系列最多画几个点。 */
export const VIZ_MAX_POINTS = 240

/** 流程图最多画几个节点。 */
export const VIZ_MAX_NODES = 60

/** 流程图最多画几条边。 */
export const VIZ_MAX_EDGES = 120

/**
 * 解析结果三态。
 *
 * 为什么不用 `VizCardView | null`：`null` 一件事说了两个意思——「这不是 viz 卡」（该让别的
 * 形态接手）与「这是 viz 卡但数据坏了」（该回落通用卡）。两件事的下游动作相反，得分开。
 */
export type VizCardOutcome =
  | { readonly state: 'absent' }
  | { readonly state: 'invalid' }
  | { readonly state: 'ok'; readonly value: VizCardView }

/**
 * 读 `presentation.result` 那张卡。
 *
 * 只认 `card === 'viz'`：别的卡（`web` / `media` / `diff` …）由各自的渲染位置接手，这里
 * 返回 `absent`。卡在、`card` 对、但字段不合格时返回 `invalid`，让调用方回落通用卡。
 *
 * @param presentation - 工具卡上的 `presentation`（`ToolCallView.presentation`，外部输入）
 * @returns 三态之一
 */
export function vizCardOf(presentation: unknown): VizCardOutcome {
  if (!isRecord(presentation)) return { state: 'absent' }
  const card = presentation['result']
  if (!isRecord(card)) return { state: 'absent' }
  if (card['card'] !== 'viz') return { state: 'absent' }
  return vizCardOfValue(card)
}

/**
 * 直接校验一张卡片体（没有 `presentation.result` 那层包装）。
 *
 * 为什么单独开一个入口：正文里的 ```` ```viz ```` 围栏给的就是卡片体本身（`card: 'viz'`
 * 是宿主写给人看的路由标签，正文里不必再包一层）。两条来源共用同一份校验，形状只认一处。
 *
 * @param card - 卡片体（外部输入：模型写的 JSON 或宿主的 presentation.result）
 * @returns 三态之一
 */
export function vizCardOfValue(card: unknown): VizCardOutcome {
  if (!isRecord(card)) return { state: 'invalid' }
  if (card['card'] !== undefined && card['card'] !== 'viz') return { state: 'absent' }
  const kind = card['kind']
  if (kind !== 'chart' && kind !== 'flow') return { state: 'invalid' }
  const title = nullableText(card['title'])
  const caption = nullableText(card['caption'])
  if (title === undefined || caption === undefined) return { state: 'invalid' }
  return kind === 'chart' ? chartOutcome(card, title, caption) : flowOutcome(card, title, caption)
}

/**
 * 图表那一档：校验全量，再按上限截断。
 *
 * 环形图只认一条系列：多系列环形图没有公认画法（每圈叠一圈？还是并列几个环？），画出来
 * 读者只会问「这圈代表谁」。宁可回落通用卡，让模型改成分组柱状图。
 */
function chartOutcome(
  card: Record<string, unknown>,
  title: string | null,
  caption: string | null,
): VizCardOutcome {
  const spec = card['chart']
  if (!isRecord(spec)) return { state: 'invalid' }
  const type = spec['type']
  if (type !== 'bar' && type !== 'line' && type !== 'donut') return { state: 'invalid' }
  const unit = nullableText(spec['unit'])
  if (unit === undefined) return { state: 'invalid' }
  const rawSeries = spec['series']
  if (!Array.isArray(rawSeries) || rawSeries.length === 0) return { state: 'invalid' }
  if (type === 'donut' && rawSeries.length !== 1) return { state: 'invalid' }
  const series: VizSeries[] = []
  for (const item of rawSeries as readonly unknown[]) {
    const parsed = seriesOf(item)
    if (parsed === null) return { state: 'invalid' }
    series.push(parsed)
  }

  let truncated = false
  let kept = series
  if (kept.length > VIZ_MAX_SERIES) {
    kept = kept.slice(0, VIZ_MAX_SERIES)
    truncated = true
  }
  const limited = kept.map((item) => {
    if (item.points.length <= VIZ_MAX_POINTS) return item
    truncated = true
    return { name: item.name, points: item.points.slice(0, VIZ_MAX_POINTS) }
  })
  const chart: VizChartSpec =
    unit === null ? { type, series: limited } : { type, series: limited, unit }
  return {
    state: 'ok',
    value: {
      kind: 'chart',
      title,
      caption,
      chart,
      flow: null,
      ...(truncated ? { truncated: true } : {}),
    },
  }
}

/** 一条系列：名字非空、点表非空、每个点标签非空且数值有限。 */
function seriesOf(value: unknown): VizSeries | null {
  if (!isRecord(value)) return null
  const name = value['name']
  if (typeof name !== 'string' || name.trim() === '') return null
  const rawPoints = value['points']
  if (!Array.isArray(rawPoints) || rawPoints.length === 0) return null
  const points: VizSeriesPoint[] = []
  for (const item of rawPoints as readonly unknown[]) {
    if (!isRecord(item)) return null
    const label = item['label']
    if (typeof label !== 'string' || label.trim() === '') return null
    const number = item['value']
    if (typeof number !== 'number' || !Number.isFinite(number)) return null
    points.push({ label, value: number })
  }
  return { name, points }
}

/**
 * 流程那一档：节点 id 唯一、边的两端都必须指向存在的节点（悬空边是坏数据，不是「待补」）。
 *
 * 截断时先砍节点再砍边：留下的边必须两端都在保留集里，否则画出来是一条没有落点的线。
 */
function flowOutcome(
  card: Record<string, unknown>,
  title: string | null,
  caption: string | null,
): VizCardOutcome {
  const spec = card['flow']
  if (!isRecord(spec)) return { state: 'invalid' }
  const rawNodes = spec['nodes']
  if (!Array.isArray(rawNodes) || rawNodes.length === 0) return { state: 'invalid' }
  const nodes: VizFlowNode[] = []
  const ids = new Set<string>()
  for (const item of rawNodes as readonly unknown[]) {
    if (!isRecord(item)) return { state: 'invalid' }
    const id = item['id']
    if (typeof id !== 'string' || id.trim() === '' || ids.has(id)) return { state: 'invalid' }
    const label = item['label']
    if (typeof label !== 'string' || label.trim() === '') return { state: 'invalid' }
    const kind = item['kind']
    if (
      kind !== undefined &&
      kind !== 'start' &&
      kind !== 'end' &&
      kind !== 'process' &&
      kind !== 'decision'
    ) {
      return { state: 'invalid' }
    }
    ids.add(id)
    nodes.push(kind === undefined ? { id, label } : { id, label, kind })
  }
  const rawEdges = spec['edges']
  if (!Array.isArray(rawEdges) || rawEdges.length === 0) return { state: 'invalid' }
  const edges: VizFlowEdge[] = []
  for (const item of rawEdges as readonly unknown[]) {
    if (!isRecord(item)) return { state: 'invalid' }
    const from = item['from']
    const to = item['to']
    if (typeof from !== 'string' || typeof to !== 'string') return { state: 'invalid' }
    if (!ids.has(from) || !ids.has(to)) return { state: 'invalid' }
    const label = nullableText(item['label'])
    if (label === undefined) return { state: 'invalid' }
    edges.push(label === null ? { from, to } : { from, to, label })
  }

  let truncated = false
  let keptNodes = nodes
  if (keptNodes.length > VIZ_MAX_NODES) {
    keptNodes = keptNodes.slice(0, VIZ_MAX_NODES)
    truncated = true
  }
  const allowed = new Set(keptNodes.map((node) => node.id))
  let keptEdges = edges.filter((edge) => allowed.has(edge.from) && allowed.has(edge.to))
  if (keptEdges.length !== edges.length) truncated = true
  if (keptEdges.length > VIZ_MAX_EDGES) {
    keptEdges = keptEdges.slice(0, VIZ_MAX_EDGES)
    truncated = true
  }
  return {
    state: 'ok',
    value: {
      kind: 'flow',
      title,
      caption,
      chart: null,
      flow: { nodes: keptNodes, edges: keptEdges },
      ...(truncated ? { truncated: true } : {}),
    },
  }
}

/**
 * 可空文本：缺省与 `null` 都当「没给」，给字符串就原样。
 * @param value - 外部输入里的字段值
 * @returns 字符串 / null / undefined（undefined 表示坏数据）
 */
function nullableText(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null
  return typeof value === 'string' ? value : undefined
}

/** 普通对象判定（数组与 null 都不算）。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
