/**
 * 可视化卡（`card: 'viz'`）的解析判据（ui 层）。
 *
 * 契约见 `src/contract/viz.ts`；这里钉四类行为：
 *
 *   1. **认卡**：只有 `presentation.result.card === 'viz'` 才算，别的形态一律 `absent`
 *      （让 web / media / diff 各自的渲染位置继续接手）；
 *   2. **坏形状整份作废**：任何一个字段不合格都返回 `invalid`，调用方回落通用工具卡；
 *   3. **超限截断**：系列 / 点数 / 节点 / 边顶到上限时保留前 N 条并置 `truncated`，不整张作废；
 *   4. **两档互斥**：`chart` 档的 `flow` 一定是 null，反之亦然。
 *
 * `viz-model.ts` 零运行时 import，这里直接 import 跑的就是产品代码。
 *
 * @module dsc-ui-transcript/ui/tool-card/viz-model.spec
 */
import { expect, test } from 'vitest'
import { VIZ_MAX_EDGES, VIZ_MAX_NODES, VIZ_MAX_POINTS, VIZ_MAX_SERIES, vizCardOf } from './viz-model.js'

/** 架一张卡：`card: 'viz'` 加任意载荷。 */
function card(payload: Record<string, unknown>): unknown {
  return { result: { card: 'viz', ...payload } }
}

/** 一条合法系列。 */
const SERIES = { name: '收入', points: [{ label: '1月', value: 12 }, { label: '2月', value: 18 }] }

test('不是 viz 卡时返回 absent，让别的形态接手', () => {
  expect(vizCardOf(undefined).state).toBe('absent')
  expect(vizCardOf(null).state).toBe('absent')
  expect(vizCardOf({}).state).toBe('absent')
  expect(vizCardOf({ result: { card: 'web' } }).state).toBe('absent')
  expect(vizCardOf({ result: { card: 'viz', kind: 'chart', chart: { type: 'bar', series: [SERIES] } } }).state).toBe('ok')
})

test('kind 缺失或认不出是坏数据', () => {
  expect(vizCardOf(card({ chart: { type: 'bar', series: [SERIES] } })).state).toBe('invalid')
  expect(vizCardOf(card({ kind: 'pie', chart: { type: 'bar', series: [SERIES] } })).state).toBe('invalid')
})

test('图表：缺规格、空系列、坏数值、空标签都作废', () => {
  expect(vizCardOf(card({ kind: 'chart' })).state).toBe('invalid')
  expect(vizCardOf(card({ kind: 'chart', chart: { type: 'bar', series: [] } })).state).toBe('invalid')
  expect(
    vizCardOf(card({ kind: 'chart', chart: { type: 'bar', series: [{ name: 'A', points: [{ label: 'x', value: Number.NaN }] }] } })).state,
  ).toBe('invalid')
  expect(
    vizCardOf(card({ kind: 'chart', chart: { type: 'bar', series: [{ name: 'A', points: [{ label: 'x', value: '1' }] }] } })).state,
  ).toBe('invalid')
  expect(
    vizCardOf(card({ kind: 'chart', chart: { type: 'bar', series: [{ name: ' ', points: [{ label: 'x', value: 1 }] }] } })).state,
  ).toBe('invalid')
  expect(
    vizCardOf(card({ kind: 'chart', chart: { type: 'bar', series: [{ name: 'A', points: [] }] } })).state,
  ).toBe('invalid')
})

test('环形图只认一条系列', () => {
  const two = { kind: 'chart', chart: { type: 'donut', series: [SERIES, { name: '支出', points: [{ label: '1月', value: 3 }] }] } }
  expect(vizCardOf(card(two)).state).toBe('invalid')
  const one = { kind: 'chart', chart: { type: 'donut', series: [SERIES] } }
  expect(vizCardOf(card(one)).state).toBe('ok')
})

test('可空字段只认没给：title 给了非字符串算坏数据', () => {
  expect(vizCardOf(card({ kind: 'chart', title: 123, chart: { type: 'bar', series: [SERIES] } })).state).toBe('invalid')
  const ok = vizCardOf(card({ kind: 'chart', title: '月度收入', caption: null, chart: { type: 'bar', series: [SERIES], unit: '万' } }))
  expect(ok.state).toBe('ok')
  if (ok.state !== 'ok') return
  expect(ok.value.title).toBe('月度收入')
  expect(ok.value.caption).toBeNull()
  expect(ok.value.kind).toBe('chart')
  expect(ok.value.flow).toBeNull()
  if (ok.value.chart === null) throw new Error('chart 应有规格')
  expect(ok.value.chart.unit).toBe('万')
})

test('图表的系列与点数超限时截断并标记', () => {
  const many = Array.from({ length: VIZ_MAX_SERIES + 2 }, (_, index) => ({
    name: `S${String(index)}`,
    points: Array.from({ length: VIZ_MAX_POINTS + 5 }, (_, point) => ({ label: `p${String(point)}`, value: point })),
  }))
  const outcome = vizCardOf(card({ kind: 'chart', chart: { type: 'line', series: many } }))
  expect(outcome.state).toBe('ok')
  if (outcome.state !== 'ok') return
  expect(outcome.value.chart?.series).toHaveLength(VIZ_MAX_SERIES)
  expect(outcome.value.chart?.series[0]?.points).toHaveLength(VIZ_MAX_POINTS)
  expect(outcome.value.truncated).toBe(true)
})

test('流程：节点 id 唯一、边两端必须存在', () => {
  const base = {
    kind: 'flow',
    flow: {
      nodes: [{ id: 'a', label: '开始', kind: 'start' }, { id: 'b', label: '处理' }],
      edges: [{ from: 'a', to: 'b', label: '下一步' }],
    },
  }
  const ok = vizCardOf(card(base))
  expect(ok.state).toBe('ok')
  if (ok.state !== 'ok') return
  expect(ok.value.chart).toBeNull()
  expect(ok.value.flow?.nodes).toHaveLength(2)
  expect(ok.value.flow?.edges[0]?.label).toBe('下一步')

  expect(vizCardOf(card({ kind: 'flow', flow: { nodes: [{ id: 'a', label: 'A' }, { id: 'a', label: 'B' }], edges: [{ from: 'a', to: 'b' }] } })).state).toBe('invalid')
  expect(vizCardOf(card({ kind: 'flow', flow: { nodes: [{ id: 'a', label: 'A' }], edges: [{ from: 'a', to: 'missing' }] } })).state).toBe('invalid')
  expect(vizCardOf(card({ kind: 'flow', flow: { nodes: [{ id: 'a', label: 'A', kind: 'cloud' }], edges: [] } })).state).toBe('invalid')
})

test('流程节点超限时，被截掉的节点上的边一起丢掉', () => {
  const nodes = Array.from({ length: VIZ_MAX_NODES + 3 }, (_, index) => ({ id: `n${String(index)}`, label: `节点${String(index)}` }))
  const edges = Array.from({ length: VIZ_MAX_EDGES + 10 }, (_, index) => ({
    from: `n${String(index % nodes.length)}`,
    to: `n${String((index + 1) % nodes.length)}`,
  }))
  const outcome = vizCardOf(card({ kind: 'flow', flow: { nodes, edges } }))
  expect(outcome.state).toBe('ok')
  if (outcome.state !== 'ok') return
  const kept = new Set(outcome.value.flow?.nodes.map((node) => node.id))
  expect(outcome.value.flow?.nodes).toHaveLength(VIZ_MAX_NODES)
  for (const edge of outcome.value.flow?.edges ?? []) {
    expect(kept.has(edge.from)).toBe(true)
    expect(kept.has(edge.to)).toBe(true)
  }
  expect(outcome.value.truncated).toBe(true)
})
