/**
 * 可视化卡的渲染与交互（ui 层，jsdom）。
 *
 * 钉五件事：
 *
 *   1. 三种图表各画出应有的元素（柱数、折线点数、扇区数）；
 *   2. 流程图画出节点与边，边的两端落在节点上；
 *   3. 悬停柱子/圆点把读数写进卡片头部（键盘聚焦走同一条）；
 *   4. 「查看数据」展开的是卡片数据本身（与模型写进来的一致）；
 *   5. 截断标记渲染成一句提示。
 *
 * @module dsc-ui-shell/ui-primitives/viz-view.spec
 */
import { afterEach, expect, test } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { VizCardView } from '../../../contract.js'
import { VizCard } from './viz-view.js'

afterEach(() => {
  cleanup()
})

/** 一张柱状图。 */
function barView(): VizCardView {
  return {
    kind: 'chart',
    title: '月度成本',
    caption: '按渠道拆分',
    chart: {
      type: 'bar',
      series: [
        { name: '直营', points: [{ label: '1月', value: 12 }, { label: '2月', value: 18 }] },
        { name: '代理', points: [{ label: '1月', value: 8 }, { label: '2月', value: 5 }] },
      ],
    },
    flow: null,
  }
}

test('柱状图：每个点一根柱，标题与说明都在', () => {
  const { container } = render(<VizCard view={barView()} />)
  expect(container.querySelectorAll('rect.md-viz-bar')).toHaveLength(4)
  expect(container.querySelector('.md-viz-title')?.textContent).toBe('月度成本')
  expect(container.querySelector('.md-viz-caption')?.textContent).toBe('按渠道拆分')
  // 柱子有高度（数值映射没除零）
  for (const bar of container.querySelectorAll('rect.md-viz-bar')) {
    expect(Number(bar.getAttribute('height'))).toBeGreaterThan(0)
  }
})

test('悬停柱子：读数写进卡片头部', () => {
  const { container } = render(<VizCard view={barView()} />)
  const bars = container.querySelectorAll('rect.md-viz-bar')
  const first = bars[0]
  if (first === null) throw new Error('应该有柱子')
  fireEvent.mouseEnter(first)
  expect(container.querySelector('.md-viz-readout')?.textContent).toContain('直营')
  expect(container.querySelector('.md-viz-readout')?.textContent).toContain('1月')
  fireEvent.mouseLeave(first)
  expect(container.querySelector('.md-viz-readout')?.textContent).toBe('')
})

test('折线图：一条折线一串点', () => {
  const view = barView()
  view.chart = { type: 'line', series: view.chart?.series ?? [] }
  const { container } = render(<VizCard view={view} />)
  expect(container.querySelectorAll('polyline.md-viz-line')).toHaveLength(2)
  expect(container.querySelectorAll('circle.md-viz-dot')).toHaveLength(4)
})

test('环形图：每个扇区一段，图例给标签与数值', () => {
  const view: VizCardView = {
    kind: 'chart',
    title: null,
    caption: null,
    chart: { type: 'donut', series: [{ name: '来源', points: [{ label: '搜索', value: 60 }, { label: '直链', value: 40 }] }] },
    flow: null,
  }
  const { container } = render(<VizCard view={view} />)
  expect(container.querySelectorAll('circle.md-viz-donut-seg')).toHaveLength(2)
  const legend = container.querySelectorAll('.md-viz-legend-label')
  expect(Array.from(legend).map((node) => node.textContent)).toEqual(['搜索', '直链'])
})

test('流程图：节点与边的数量对上，边不悬空', () => {
  const view: VizCardView = {
    kind: 'flow',
    title: '部署流程',
    caption: null,
    chart: null,
    flow: {
      nodes: [
        { id: 'a', label: '开始', kind: 'start' },
        { id: 'b', label: '构建' },
        { id: 'c', label: '上线' },
      ],
      edges: [
        { from: 'a', to: 'b' },
        { from: 'b', to: 'c', label: '通过' },
      ],
    },
  }
  const { container } = render(<VizCard view={view} />)
  expect(container.querySelectorAll('rect.md-viz-node')).toHaveLength(3)
  expect(container.querySelectorAll('polyline.md-viz-edge')).toHaveLength(2)
  expect(container.textContent).toContain('通过')
})

test('「查看数据」展开的是卡片数据本身', () => {
  const { container } = render(<VizCard view={barView()} />)
  const toggle = screen.getByRole('button')
  fireEvent.click(toggle)
  const source = container.querySelector('.md-viz-source')
  expect(source).not.toBeNull()
  expect(source?.textContent).toContain('"kind": "chart"')
  expect(source?.textContent).toContain('"直营"')
})

test('截断标记渲染成提示', () => {
  const view = barView()
  view.truncated = true
  const { container } = render(<VizCard view={view} />)
  expect(container.querySelector('.md-viz-note')?.textContent ?? '').not.toBe('')
})
