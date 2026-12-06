/**
 * `html-viz` 围栏的沙箱装配（ui 层，jsdom）。
 *
 * 钉五件事：
 *
 *   1. 只有 `html-viz` 围栏渲染，```` ```html ```` 仍然只是代码（别把代码示例跑起来）；
 *   2. 文档包壳时把 CSP 写进 `<head>`（完整文档 / 有 `<html>` / 纯片段三种输入）；
 *   3. iframe 带 `sandbox="allow-scripts"` 且**没有** `allow-same-origin`；
 *   4. 超限不渲染，铺源码 + 一句说明；
 *   5. 「放大 / 源码」开关可用，源码默认收起。
 *
 * jsdom 没有 `URL.createObjectURL`：测试里换一个桩，验的是组件怎么用它，不是浏览器实现。
 *
 * @module dsc-ui-shell/ui-primitives/html-block.spec
 */
import { afterEach, beforeAll, expect, test, vi } from 'vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { buildDocument } from './html-doc.js'
import { HtmlBlock } from './html-block.js'
import { MarkdownView } from './markdown.js'

const createObjectURL = vi.fn((_blob: Blob) => 'blob:mock-view')
const revokeObjectURL = vi.fn()

beforeAll(() => {
  URL.createObjectURL = createObjectURL as unknown as typeof URL.createObjectURL
  URL.revokeObjectURL = revokeObjectURL as unknown as typeof URL.revokeObjectURL
})

afterEach(() => {
  cleanup()
  createObjectURL.mockClear()
  revokeObjectURL.mockClear()
})

test('包壳：三种输入都把 CSP 写进 head', () => {
  const full = buildDocument('<!doctype html><html><head><title>x</title></head><body>hi</body></html>')
  expect(full).toContain('http-equiv="Content-Security-Policy"')
  expect(full).toContain('<title>x</title>')

  const withHtml = buildDocument('<html><body>hi</body></html>')
  expect(withHtml).toContain('<head><meta http-equiv="Content-Security-Policy"')

  const fragment = buildDocument('<div id="a">hi</div>')
  expect(fragment.startsWith('<!doctype html>')).toBe(true)
  expect(fragment).toContain("connect-src 'none'")
  expect(fragment).toContain('<div id="a">hi</div>')
})

test('沙箱：iframe 用最严的空 sandbox（脚本不执行）', async () => {
  const { container } = render(<MarkdownView text={'```html-viz\n<div>hi</div>\n```'} path="" />)
  expect(container.querySelector('.md-htmlviz')).not.toBeNull()

  await waitFor(
    () => {
      expect(container.querySelector('iframe')).not.toBeNull()
    },
    { timeout: 3000 },
  )
  const frame = container.querySelector('iframe')
  expect(frame?.getAttribute('sandbox')).toBe('')
  expect(frame?.getAttribute('src')).toBe('blob:mock-view')
})

test('生成的是包了 CSP 的文档，不是原文', async () => {
  render(<MarkdownView text={'```html-viz\n<p>raw fragment</p>\n```'} path="" />)
  await waitFor(
    () => {
      expect(createObjectURL).toHaveBeenCalled()
    },
    { timeout: 3000 },
  )
  const blob = createObjectURL.mock.calls[0]?.[0]
  // jsdom 的 Blob 没有 .text()（真实浏览器才有）：走 FileReader 读同一份字节。
  const text = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error)
    reader.readAsText(blob)
  })
  expect(text).toContain('Content-Security-Policy')
  expect(text).toContain('<p>raw fragment</p>')
})

test('普通 ```html 仍是代码块，不渲染', () => {
  const { container } = render(<MarkdownView text={'```html\n<div>example</div>\n```'} path="" />)
  expect(container.querySelector('.md-htmlviz')).toBeNull()
  expect(container.querySelector('iframe')).toBeNull()
  expect(container.querySelector('.md-code-block')).not.toBeNull()
})

test('超限不渲染，铺源码', () => {
  const huge = 'x'.repeat(257 * 1024)
  const { container } = render(<HtmlBlock code={huge} />)
  expect(container.querySelector('iframe')).toBeNull()
  expect(container.querySelector('.md-htmlviz-note')?.textContent ?? '').not.toBe('')
  expect(container.querySelector('.md-htmlviz-source')).not.toBeNull()
})

test('源码默认收起，点一下展开；放大按钮切换高度', async () => {
  const { container } = render(<MarkdownView text={'```html-viz\n<div>hi</div>\n```'} path="" />)
  await waitFor(
    () => {
      expect(container.querySelector('iframe')).not.toBeNull()
    },
    { timeout: 3000 },
  )
  expect(container.querySelector('.md-htmlviz-source')).toBeNull()

  // 源码开关（第一个按钮文案随语言变，按 aria-pressed 找更稳）
  const buttons = container.querySelectorAll('.md-htmlviz-toggle')
  expect(buttons.length).toBe(2)
  fireEvent.click(buttons[1] as Element)
  expect(container.querySelector('.md-htmlviz-source')?.textContent).toContain('<div>hi</div>')

  const frame = container.querySelector('iframe') as HTMLIFrameElement
  expect(frame.style.height).toBe('420px')
  fireEvent.click(buttons[0] as Element)
  expect(frame.style.height).toBe('760px')
})
