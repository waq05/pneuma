/**
 * mermaid 围栏的渲染分派与失败降级（ui 层，jsdom）。
 *
 * 钉四件事：
 *
 *   1. ```` ```mermaid ```` 走 `MermaidView`，不再当普通代码块（不出 `pre.shiki`）；
 *   2. 画出 SVG 后插进 `.md-mermaid-body`，源码默认收起；
 *   3. 画不出来（mermaid 抛错）时把源码铺出来，卡片不空白；
 *   4. 非 mermaid 围栏仍走原来的代码块（回归：别把整条代码块路改坏）。
 *
 * mermaid 本体在 jsdom 里跑不了（要真实布局 API），所以 `vi.mock('mermaid')` 换掉它；
 * 被测的是视图自己的分派、停顿与降级，不是 mermaid 的排版。
 *
 * @module dsc-ui-shell/ui-primitives/mermaid-view.spec
 */
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { cleanup, render, waitFor } from '@testing-library/react'
import { MarkdownView } from './markdown.js'
import zh from '../locale/ui.zh.json'

const renderSvg = vi.fn()

vi.mock('mermaid', () => ({
  default: {
    initialize: vi.fn(),
    render: (...args: unknown[]) => renderSvg(...args) as unknown,
  },
}))

beforeEach(() => {
  renderSvg.mockReset()
})

afterEach(() => {
  cleanup()
})

test('mermaid 围栏走 MermaidView，画好后插入 SVG', async () => {
  renderSvg.mockResolvedValue({ svg: '<svg data-fake="diagram"></svg>' })
  const { container } = render(<MarkdownView text={'```mermaid\ngraph TD\nA-->B\n```'} path="" />)

  expect(container.querySelector('.md-code-block--mermaid')).not.toBeNull()
  expect(container.querySelector('.md-mermaid')).not.toBeNull()
  // 停顿期间先铺源码，读者不至于看到空白
  expect(container.querySelector('.md-mermaid-source')?.textContent).toContain('graph TD')
  expect(container.querySelector('pre.shiki')).toBeNull()

  await waitFor(
    () => {
      expect(container.querySelector('.md-mermaid-body svg')).not.toBeNull()
    },
    { timeout: 3000 },
  )
  // 画好之后源码默认收起
  expect(container.querySelector('.md-mermaid-source')).toBeNull()
})

test('画不出来时源码铺出来，不是空白卡片', async () => {
  renderSvg.mockRejectedValue(new Error('unsupported syntax'))
  const { container } = render(<MarkdownView text={'```mermaid\nnot a real diagram\n```'} path="" />)

  await waitFor(
    () => {
      expect(container.querySelector('.md-mermaid-source')?.textContent).toContain('not a real diagram')
    },
    { timeout: 3000 },
  )
  expect(container.querySelector('.md-mermaid-body')).toBeNull()
})

test('流式中不画半截图：停顿超过 350ms 仍只显示 pending/源码，定稿后才画（F-48 B2-8）', async () => {
  renderSvg.mockResolvedValue({ svg: '<svg data-fake="stream"></svg>' })
  const { container, rerender } = render(
    <MarkdownView text={'```mermaid\ngraph TD\nX-->Y\n```'} path="" streaming />,
  )
  await new Promise((resolve) => setTimeout(resolve, 430))
  expect(renderSvg).not.toHaveBeenCalled()
  expect(container.querySelector('.md-mermaid--pending')).not.toBeNull()
  expect(container.querySelector('.md-mermaid-source')?.textContent).toContain('X-->Y')
  expect(container.textContent).not.toContain(zh['primitives.mermaid.failed'])

  rerender(<MarkdownView text={'```mermaid\ngraph TD\nX-->Y\n```'} path="" streaming={false} />)
  await waitFor(
    () => {
      expect(container.querySelector('.md-mermaid-body svg')).not.toBeNull()
    },
    { timeout: 3000 },
  )
  expect(renderSvg).toHaveBeenCalledTimes(1)
})

test('流式中坏语法也不提前进入失败态，定稿后才把失败原因铺出来（F-48 B2-8）', async () => {
  renderSvg.mockRejectedValue(new Error('unsupported syntax'))
  const { container, rerender } = render(
    <MarkdownView text={'```mermaid\nbroken stream diagram\n```'} path="" streaming />,
  )
  await new Promise((resolve) => setTimeout(resolve, 430))
  expect(container.querySelector('.md-mermaid--pending')).not.toBeNull()
  expect(container.querySelector('.md-mermaid-source')?.textContent).toContain('broken stream diagram')
  expect(container.textContent).not.toContain(zh['primitives.mermaid.failed'])

  rerender(<MarkdownView text={'```mermaid\nbroken stream diagram\n```'} path="" streaming={false} />)
  await waitFor(
    () => {
      expect(container.textContent).toContain(zh['primitives.mermaid.failed'])
    },
    { timeout: 3000 },
  )
})

test('不是 mermaid 的围栏仍走代码块', () => {
  const { container } = render(<MarkdownView text={'```ts\nconst a = 1\n```'} path="" />)

  expect(container.querySelector('.md-code-block--mermaid')).toBeNull()
  expect(container.querySelector('.md-mermaid')).toBeNull()
  expect(container.querySelector('.md-code-block')).not.toBeNull()
})
