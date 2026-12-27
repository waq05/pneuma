/**
 * `viz` 围栏的入口（ui 层，jsdom）。
 *
 * 钉三件事：
 *
 *   1. 合法 JSON 变成一张卡片（柱子画出来）；
 *   2. 坏 JSON / 坏形状退回源码 + 一句说明，不空白；
 *   3. 解析前先显示「准备中」并把原文铺上（流式时读者不会看到空卡片）。
 *
 * @module dsc-ui-shell/ui-primitives/viz-block.spec
 */
import { afterEach, expect, test } from 'vitest'
import { cleanup, render, waitFor } from '@testing-library/react'
import { MarkdownView } from './markdown.js'

afterEach(() => {
  cleanup()
})

/** 一段合法的卡片 JSON。 */
function chartJson(): string {
  return JSON.stringify({
    kind: 'chart',
    title: '月度成本',
    chart: { type: 'bar', series: [{ name: '直营', points: [{ label: '1月', value: 12 }, { label: '2月', value: 18 }] }] },
  })
}

test('viz 围栏渲染成卡片', async () => {
  const { container } = render(<MarkdownView text={'```viz\n' + chartJson() + '\n```'} path="" />)
  // 解析前：先铺原文
  expect(container.querySelector('.md-viz--pending')).not.toBeNull()
  await waitFor(
    () => {
      expect(container.querySelector('rect.md-viz-bar')).not.toBeNull()
    },
    { timeout: 3000 },
  )
  expect(container.querySelector('.md-viz--pending')).toBeNull()
})

test('坏 JSON 退回源码，不空白', async () => {
  const { container } = render(<MarkdownView text={'```viz\n{ not json }\n```'} path="" />)
  await waitFor(
    () => {
      expect(container.querySelector('.md-viz-source')?.textContent).toContain('{ not json }')
    },
    { timeout: 3000 },
  )
  expect(container.querySelector('.md-viz-note')?.textContent ?? '').not.toBe('')
})

test('形状不合格（比如没有 kind）退回源码', async () => {
  const { container } = render(<MarkdownView text={'```viz\n{"chart":{"type":"bar"}}\n```'} path="" />)
  await waitFor(
    () => {
      expect(container.querySelector('.md-viz-source')).not.toBeNull()
    },
    { timeout: 3000 },
  )
})

test('流式中不解析、不进入失败态：只显示 pending/源码，定稿后才出卡片（F-48 B2-8）', async () => {
  const { container, rerender } = render(
    <MarkdownView text={'```viz\n{"kind":"chart"'} path="" streaming />,
  )
  // 超过 250ms 停顿也不该解析半截 JSON 闪「没读懂」。
  await new Promise((resolve) => setTimeout(resolve, 380))
  expect(container.querySelector('.md-viz--pending')).not.toBeNull()
  expect(container.querySelector('.md-viz-source')?.textContent).toContain('{"kind":"chart"')
  expect(container.querySelector('.md-viz:not(.md-viz--pending)')).toBeNull()

  // 定稿后（streaming=false）给完整围栏再解析成卡片。
  rerender(<MarkdownView text={'```viz\n' + chartJson() + '\n```'} path="" streaming={false} />)
  await waitFor(
    () => {
      expect(container.querySelector('rect.md-viz-bar')).not.toBeNull()
    },
    { timeout: 3000 },
  )
})

test('不是 viz 的围栏仍走代码块', () => {
  const { container } = render(<MarkdownView text={'```json\n{"a":1}\n```'} path="" />)
  expect(container.querySelector('.md-viz')).toBeNull()
  expect(container.querySelector('.md-code-block')).not.toBeNull()
})
