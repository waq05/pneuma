/**
 * 可视化卡视图：把校验过的 `VizCardView` 画成一张可交互的 SVG。
 *
 * 为什么自绘而不是引图表库：数据形状是固定的两档（chart / flow），要画的东西只有柱、线、
 * 环、框、箭头；引一个 300KB 的图表库来做这五件事，等于给壳加一份只在少数消息里用得上的
 * 依赖。自绘还有个好处：颜色全走壳的主题 token，亮暗与 claude 三套自动跟。
 *
 * 交互只做一件：**悬停/聚焦出读数**。柱子、折线点、扇区、节点都能聚焦，读数写在卡片头部
 * 那一行——读屏用户靠 `aria-label` 拿到同一句话。不做缩放、不做拖选：讲解场景里读者要的是
 * 「这个点是多少」，不是探索式分析。
 *
 * 布局全在组件里算，不依赖 DOM 测量：`viewBox` 固定 720 宽，CSS 负责等比缩放，于是同一份
 * 数据在桌面宽栏与手机窄屏上形状一致，只是大小不同。
 *
 * @module dsc-ui-shell/ui-primitives/viz-view
 */
import { useId, useMemo, useState, type JSX } from 'react'
import { createT } from '@dsc/ui-core'
import type { VizCardView, VizFlowSpec, VizSeries } from '../../../contract.js'
import zh from '../locale/ui.zh.json'
import en from '../locale/ui.en.json'

/** 本包的取词器：语言由启动图的 `host.language` 决定（见 `@dsc/ui-core` 的 `createT`）。 */
const t = createT({ zh, en })

/** 画布宽（CSS 里按容器宽度等比缩放）。 */
const VIEW_W = 720

/** 图区的内边距：左边留给刻度，下边留给横轴标签。 */
const PAD = { top: 16, right: 18, bottom: 32, left: 56 }

/** 柱状/折线图的画布高（环形图另算）。 */
const CHART_H = 280

/** 系列配色：按顺序取壳的主题色（`tokens.css` 三套主题各有一份）。 */
const SERIES_COLORS = ['var(--dsc-accent)', 'var(--dsc-orange)', 'var(--dsc-green)', 'var(--dsc-purple)', 'var(--dsc-red)', 'var(--dsc-yellow)']

/** 一个读数：悬停或键盘聚焦时显示在卡片头部。 */
interface Readout {
  series: string
  label: string
  value: string
}

/** 纵轴刻度：大数缩写，小数留一位（`12.5`），整数原样。 */
function formatTick(value: number): string {
  const abs = Math.abs(value)
  if (abs >= 1e9) return `${(value / 1e9).toFixed(1)}B`
  if (abs >= 1e6) return `${(value / 1e6).toFixed(1)}M`
  if (abs >= 1e4) return `${(value / 1e3).toFixed(0)}k`
  return Number.isInteger(value) ? String(value) : value.toFixed(1)
}

/** 读数里的数值：带单位后缀时拼上，整数原样。 */
function formatValue(value: number, unit: string | undefined): string {
  const text = Number.isInteger(value) ? String(value) : value.toFixed(1)
  return unit === undefined || unit === '' ? text : `${text}${unit}`
}

/**
 * 图的纵轴值域。
 *
 * 三条规矩：0 一定在值域里（柱状图不画零基线会骗人）；全负数据同样把 0 包进来；
 * 最大值等于最小值时撑开一格，避免除零与「一条贴在底边的线」。
 */
function valueRange(series: readonly VizSeries[]): { min: number; max: number } {
  let min = 0
  let max = 0
  for (const item of series) {
    for (const point of item.points) {
      if (point.value < min) min = point.value
      if (point.value > max) max = point.value
    }
  }
  if (min === max) max = min + 1
  return { min, max }
}

/**
 * 横轴标签抽稀：点太多时只显示一部分，否则标签会叠成一团。
 * @param count - 组数
 * @returns 每隔几步显示一个
 */
function labelStep(count: number): number {
  if (count <= 12) return 1
  return Math.ceil(count / 12)
}

/**
 * 可视化卡：标题 + 图 + 说明 + 可展开的数据源。
 *
 * @param view - 校验过的卡片视图（坏数据在解析层已经挡掉）
 */
export function VizCard({ view }: { view: VizCardView }): JSX.Element {
  const [readout, setReadout] = useState<Readout | null>(null)
  const [showSource, setShowSource] = useState(false)
  const title = view.title ?? (view.kind === 'chart' ? t('primitives.viz.chartTitle') : t('primitives.viz.flowTitle'))
  const data = useMemo(() => JSON.stringify(payloadOf(view), null, 2), [view])

  return (
    <div className="md-viz">
      <div className="md-viz-head">
        <span className="md-viz-title">{title}</span>
        {/* 有读数时把它顶到头上：读者不必把眼睛挪到图上去找。 */}
        <span className="md-viz-readout" role="status" aria-live="polite">
          {readout === null ? '' : `${readout.series} · ${readout.label}：${readout.value}`}
        </span>
        <button
          type="button"
          className="md-viz-toggle"
          aria-pressed={showSource}
          onClick={() => setShowSource((on) => !on)}
        >
          {showSource ? t('primitives.viz.hideSource') : t('primitives.viz.showSource')}
        </button>
      </div>
      <div className="md-viz-body">
        {view.kind === 'chart' && view.chart !== null ? (
          <ChartPlot chart={view.chart} title={title} onReadout={setReadout} />
        ) : null}
        {view.kind === 'flow' && view.flow !== null ? <FlowPlot flow={view.flow} title={title} onReadout={setReadout} /> : null}
      </div>
      {view.caption === null ? null : <p className="md-viz-caption">{view.caption}</p>}
      {view.truncated === true ? <p className="md-viz-note">{t('primitives.viz.truncated')}</p> : null}
      {showSource ? <pre className="md-viz-source">{data}</pre> : null}
    </div>
  )
}

/** 卡片数据本身（「查看数据」展开时给读者看的就是它，形状与模型写进来的一致）。 */
function payloadOf(view: VizCardView): unknown {
  if (view.kind === 'chart' && view.chart !== null) {
    return { kind: 'chart', title: view.title, caption: view.caption, chart: view.chart }
  }
  return { kind: 'flow', title: view.title, caption: view.caption, flow: view.flow }
}

/** 一张图的外壳：统一 `role="img"` 与留白。 */
function PlotFrame({ width, height, label, children }: { width: number; height: number; label: string; children: JSX.Element }): JSX.Element {
  return (
    <svg className="md-viz-plot" viewBox={`0 0 ${String(width)} ${String(height)}`} role="img" aria-label={label} preserveAspectRatio="xMidYMid meet">
      {children}
    </svg>
  )
}

/** 横轴与纵轴：网格线、刻度、标签（柱状与折线共用）。 */
function Axes({ labels, min, max, plotH }: { labels: readonly string[]; min: number; max: number; plotH: number }): JSX.Element {
  const plotW = VIEW_W - PAD.left - PAD.right
  const step = labelStep(labels.length)
  const grid = [0, 0.25, 0.5, 0.75, 1]
  return (
    <g>
      {grid.map((ratio) => {
        const y = PAD.top + plotH * ratio
        const value = max - (max - min) * ratio
        return (
          <g key={ratio}>
            <line x1={PAD.left} x2={VIEW_W - PAD.right} y1={y} y2={y} className="md-viz-grid" />
            <text x={PAD.left - 8} y={y + 4} textAnchor="end" className="md-viz-tick">
              {formatTick(value)}
            </text>
          </g>
        )
      })}
      {labels.map((label, index) => {
        if (index % step !== 0) return null
        const x = PAD.left + (plotW / Math.max(labels.length, 1)) * (index + 0.5)
        return (
          <text key={`${label}-${String(index)}`} x={x} y={CHART_H - 8} textAnchor="middle" className="md-viz-tick">
            {label}
          </text>
        )
      })}
    </g>
  )
}

/** 柱状图：按标签分组，组内每系列一根柱。 */
function BarPlot({ series, title, onReadout }: { series: readonly VizSeries[]; title: string; onReadout: (value: Readout | null) => void }): JSX.Element {
  const { min, max } = valueRange(series)
  const plotW = VIEW_W - PAD.left - PAD.right
  const plotH = CHART_H - PAD.top - PAD.bottom
  const labels = series[0]?.points.map((point) => point.label) ?? []
  const n = Math.max(labels.length, 1)
  const groupW = plotW / n
  const bandW = Math.min(56, groupW * 0.7)
  const barW = Math.max(2, bandW / Math.max(series.length, 1))
  const yOf = (value: number): number => PAD.top + plotH * ((max - value) / (max - min))
  const zeroY = yOf(0)
  return (
    <PlotFrame width={VIEW_W} height={CHART_H} label={title}>
      <g>
        <Axes labels={labels} min={min} max={max} plotH={plotH} />
        {series.map((item, seriesIndex) =>
          item.points.map((point, index) => {
            if (index >= n) return null
            const x = PAD.left + groupW * index + (groupW - bandW) / 2 + barW * seriesIndex
            const y = yOf(point.value)
            const height = Math.abs(y - zeroY)
            const value = formatValue(point.value, undefined)
            return (
              <rect
                key={`${item.name}-${String(index)}`}
                x={x}
                y={Math.min(y, zeroY)}
                width={Math.max(2, barW - 2)}
                height={Math.max(1, height)}
                rx={2}
                className="md-viz-bar"
                style={{ fill: SERIES_COLORS[seriesIndex % SERIES_COLORS.length] }}
                tabIndex={0}
                onMouseEnter={() => onReadout({ series: item.name, label: point.label, value })}
                onMouseLeave={() => onReadout(null)}
                onFocus={() => onReadout({ series: item.name, label: point.label, value })}
                onBlur={() => onReadout(null)}
              >
                <title>{`${item.name} · ${point.label}：${value}`}</title>
              </rect>
            )
          }),
        )}
      </g>
    </PlotFrame>
  )
}

/** 折线图：每系列一条折线 + 圆点（点多时只画折线）。 */
function LinePlot({ series, title, onReadout }: { series: readonly VizSeries[]; title: string; onReadout: (value: Readout | null) => void }): JSX.Element {
  const { min, max } = valueRange(series)
  const plotW = VIEW_W - PAD.left - PAD.right
  const plotH = CHART_H - PAD.top - PAD.bottom
  const labels = series[0]?.points.map((point) => point.label) ?? []
  const n = Math.max(labels.length, 1)
  const xOf = (index: number): number => PAD.left + (plotW / Math.max(n - 1, 1)) * index
  const yOf = (value: number): number => PAD.top + plotH * ((max - value) / (max - min))
  const drawDots = n <= 40
  return (
    <PlotFrame width={VIEW_W} height={CHART_H} label={title}>
      <g>
        <Axes labels={labels} min={min} max={max} plotH={plotH} />
        {series.map((item, seriesIndex) => {
          const color = SERIES_COLORS[seriesIndex % SERIES_COLORS.length]
          const points = item.points.map((point, index) => `${String(xOf(index))},${String(yOf(point.value))}`).join(' ')
          return (
            <g key={item.name}>
              <polyline points={points} className="md-viz-line" style={{ stroke: color }} />
              {drawDots
                ? item.points.map((point, index) => {
                    const value = formatValue(point.value, undefined)
                    return (
                      <circle
                        key={`${item.name}-${String(index)}`}
                        cx={xOf(index)}
                        cy={yOf(point.value)}
                        r={3.4}
                        className="md-viz-dot"
                        style={{ fill: color }}
                        tabIndex={0}
                        onMouseEnter={() => onReadout({ series: item.name, label: point.label, value })}
                        onMouseLeave={() => onReadout(null)}
                        onFocus={() => onReadout({ series: item.name, label: point.label, value })}
                        onBlur={() => onReadout(null)}
                      >
                        <title>{`${item.name} · ${point.label}：${value}`}</title>
                      </circle>
                    )
                  })
                : null}
            </g>
          )
        })}
      </g>
    </PlotFrame>
  )
}

/** 环形图：单系列按占比切段，右侧图例给数值与百分比。 */
function DonutPlot({ series, title, onReadout }: { series: readonly VizSeries[]; title: string; onReadout: (value: Readout | null) => void }): JSX.Element {
  const item = series[0]
  const points = item?.points ?? []
  const total = points.reduce((sum, point) => sum + Math.abs(point.value), 0)
  const cx = 150
  const cy = 150
  const radius = 96
  const strokeWidth = 32
  const circumference = 2 * Math.PI * radius
  let offset = 0
  const height = 300
  return (
    <PlotFrame width={VIEW_W} height={height} label={title}>
      <g>
        <g transform={`rotate(-90 ${String(cx)} ${String(cy)})`}>
          {points.map((point, index) => {
            const fraction = total === 0 ? 0 : Math.abs(point.value) / total
            const length = fraction * circumference
            const color = SERIES_COLORS[index % SERIES_COLORS.length]
            const value = formatValue(point.value, undefined)
            const percent = total === 0 ? '0%' : `${(fraction * 100).toFixed(1)}%`
            const segment = (
              <circle
                key={`${point.label}-${String(index)}`}
                cx={cx}
                cy={cy}
                r={radius}
                fill="none"
                strokeWidth={strokeWidth}
                strokeLinecap="butt"
                className="md-viz-donut-seg"
                style={{ stroke: color, strokeDasharray: `${String(length)} ${String(circumference)}`, strokeDashoffset: String(-offset) }}
                tabIndex={0}
                onMouseEnter={() => onReadout({ series: item?.name ?? '', label: point.label, value: `${value}（${percent}）` })}
                onMouseLeave={() => onReadout(null)}
                onFocus={() => onReadout({ series: item?.name ?? '', label: point.label, value: `${value}（${percent}）` })}
                onBlur={() => onReadout(null)}
              >
                <title>{`${point.label}：${value}（${percent}）`}</title>
              </circle>
            )
            offset += length
            return segment
          })}
        </g>
        <text x={cx} y={cy - 4} textAnchor="middle" className="md-viz-donut-total">
          {formatTick(total)}
        </text>
        <text x={cx} y={cy + 16} textAnchor="middle" className="md-viz-donut-sub">
          {item?.name ?? ''}
        </text>
        {points.map((point, index) => {
          // 图例垂直居中：点少时贴顶会让整张卡看起来缺了一块。
          const legendTop = cy - (points.length * 26 - 6) / 2
          const y = legendTop + index * 26
          return (
            <g key={`legend-${point.label}-${String(index)}`}>
              <rect x={330} y={y - 9} width={10} height={10} rx={2} style={{ fill: SERIES_COLORS[index % SERIES_COLORS.length] }} />
              <text x={348} y={y} className="md-viz-legend-label">
                {point.label}
              </text>
              <text x={VIEW_W - PAD.right} y={y} textAnchor="end" className="md-viz-legend-value">
                {formatValue(point.value, undefined)}
              </text>
            </g>
          )
        })}
      </g>
    </PlotFrame>
  )
}

/** 按类型挑一种图。 */
function ChartPlot({ chart, title, onReadout }: { chart: NonNullable<VizCardView['chart']>; title: string; onReadout: (value: Readout | null) => void }): JSX.Element {
  if (chart.type === 'donut') return <DonutPlot series={chart.series} title={title} onReadout={onReadout} />
  if (chart.type === 'line') return <LinePlot series={chart.series} title={title} onReadout={onReadout} />
  return <BarPlot series={chart.series} title={title} onReadout={onReadout} />
}

/**
 * 流程图的布局：按入度做 BFS 分层，同层节点水平居中。
 *
 * 环（互相指的两步）BFS 走不到时会剩下，统一并进最后一层——总比整张图少几个节点好。
 */
function flowLayers(flow: VizFlowSpec): { layers: string[][]; depth: Map<string, number> } {
  const ids = flow.nodes.map((node) => node.id)
  const incoming = new Map<string, number>(ids.map((id) => [id, 0]))
  for (const edge of flow.edges) incoming.set(edge.to, (incoming.get(edge.to) ?? 0) + 1)
  const depth = new Map<string, number>()
  const layers: string[][] = []
  const queue: string[] = []
  for (const id of ids) {
    if ((incoming.get(id) ?? 0) === 0) {
      depth.set(id, 0)
      queue.push(id)
    }
  }
  // 纯环图没有入度 0 的起点：任挑一个当第一层，免得画出空图。
  if (queue.length === 0 && ids.length > 0) {
    const first = ids[0]
    if (first !== undefined) {
      depth.set(first, 0)
      queue.push(first)
    }
  }
  while (queue.length > 0) {
    const id = queue.shift()
    if (id === undefined) break
    const current = depth.get(id) ?? 0
    for (const edge of flow.edges) {
      if (edge.from !== id) continue
      if (depth.has(edge.to)) continue
      depth.set(edge.to, current + 1)
      queue.push(edge.to)
    }
  }
  for (const id of ids) {
    if (!depth.has(id)) depth.set(id, layers.length)
  }
  for (const id of ids) {
    const level = depth.get(id) ?? 0
    layers[level] ??= []
    layers[level].push(id)
  }
  return { layers, depth }
}

/** 流程节点尺寸与间距。 */
const NODE_W = 148
const NODE_H = 42
const NODE_GAP_X = 28
const NODE_GAP_Y = 58

/** 流程图：分层节点 + 带箭头的边。 */
function FlowPlot({ flow, title, onReadout }: { flow: VizFlowSpec; title: string; onReadout: (value: Readout | null) => void }): JSX.Element {
  const markerId = `md-viz-arrow-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`
  const { layers, depth } = useMemo(() => flowLayers(flow), [flow])
  const byId = useMemo(() => new Map(flow.nodes.map((node) => [node.id, node])), [flow])
  const widest = layers.reduce((max, layer) => Math.max(max, layer.length * (NODE_W + NODE_GAP_X) - NODE_GAP_X), 0)
  const width = Math.max(VIEW_W, widest + PAD.left + PAD.right)
  // 高度按「层距累加、最后一层不加间距」算：多减一个 NODE_GAP_Y，卡片底部才不会空一截。
  const height = Math.max(120, layers.length * (NODE_H + NODE_GAP_Y) - NODE_GAP_Y + PAD.top + PAD.bottom)

  /** 节点中心坐标。 */
  const centerOf = (id: string): { x: number; y: number } => {
    const level = depth.get(id) ?? 0
    const layer = layers[level] ?? []
    const index = layer.indexOf(id)
    const rowWidth = layer.length * (NODE_W + NODE_GAP_X) - NODE_GAP_X
    const startX = (width - rowWidth) / 2
    return { x: startX + index * (NODE_W + NODE_GAP_X) + NODE_W / 2, y: PAD.top + level * (NODE_H + NODE_GAP_Y) + NODE_H / 2 }
  }

  return (
    <PlotFrame width={width} height={height} label={title}>
      <g>
        <defs>
          <marker id={markerId} viewBox="0 0 10 10" refX={9} refY={5} markerWidth={7} markerHeight={7} orient="auto-start-reverse">
            <path d="M 0 0 L 10 5 L 0 10 z" className="md-viz-arrow" />
          </marker>
        </defs>
        {flow.edges.map((edge, index) => {
          const from = centerOf(edge.from)
          const to = centerOf(edge.to)
          // 反向边与同层边不能走「上→下」那条直线：它们和正向边叠在同一条路径上，
          // 读者只会看到一条。统一从节点右侧绕出去，再回到目标右侧。
          const sameRow = Math.abs(to.y - from.y) < 1
          const backward = to.y < from.y
          if (backward || sameRow) {
            const laneX = Math.max(from.x, to.x) + NODE_W / 2 + 26
            const points = `${String(from.x + NODE_W / 2)},${String(from.y)} ${String(laneX)},${String(from.y)} ${String(laneX)},${String(to.y)} ${String(to.x + NODE_W / 2)},${String(to.y)}`
            return (
              <g key={`${edge.from}-${edge.to}-${String(index)}`}>
                <polyline points={points} className="md-viz-edge" markerEnd={`url(#${markerId})`} />
                {edge.label === undefined ? null : (
                  <text x={laneX + 6} y={(from.y + to.y) / 2} className="md-viz-edge-label">
                    {edge.label}
                  </text>
                )}
              </g>
            )
          }
          const startY = from.y + NODE_H / 2
          const endY = to.y - NODE_H / 2
          const midY = (startY + endY) / 2
          const labelX = (from.x + to.x) / 2
          return (
            <g key={`${edge.from}-${edge.to}-${String(index)}`}>
              <polyline points={`${String(from.x)},${String(startY)} ${String(from.x)},${String(midY)} ${String(to.x)},${String(midY)} ${String(to.x)},${String(endY)}`} className="md-viz-edge" markerEnd={`url(#${markerId})`} />
              {edge.label === undefined ? null : (
                <text x={labelX + 6} y={midY - 6} className="md-viz-edge-label">
                  {edge.label}
                </text>
              )}
            </g>
          )
        })}
        {flow.nodes.map((node) => {
          const { x, y } = centerOf(node.id)
          const kindClass = node.kind === 'start' || node.kind === 'end' || node.kind === 'decision' ? `md-viz-node md-viz-node--${node.kind}` : 'md-viz-node'
          return (
            <g
              key={node.id}
              tabIndex={0}
              onMouseEnter={() => onReadout({ series: t('primitives.viz.node'), label: node.label, value: node.kind ?? 'process' })}
              onMouseLeave={() => onReadout(null)}
              onFocus={() => onReadout({ series: t('primitives.viz.node'), label: node.label, value: node.kind ?? 'process' })}
              onBlur={() => onReadout(null)}
            >
              <rect x={x - NODE_W / 2} y={y - NODE_H / 2} width={NODE_W} height={NODE_H} rx={10} className={kindClass} />
              <text x={x} y={y + 4} textAnchor="middle" className="md-viz-node-label">
                {node.label}
              </text>
              <title>{node.label}</title>
            </g>
          )
        })}
      </g>
    </PlotFrame>
  )
}
