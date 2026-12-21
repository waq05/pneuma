/**
 * `html-viz` 围栏的沙箱装配（ui 层，jsdom）。
 *
 * 钉七件事：
 *
 *   1. 只有 `html-viz` 围栏渲染，```` ```html ```` 仍然只是代码（别把代码示例跑起来）；
 *   2. 文档包壳时把 CSP 写进 `<head>`（完整文档 / 有 `<html>` / 纯片段三种输入）；
 *   3. 上传成功 → iframe 指向 `/api/viz/<token>`，`sandbox="allow-scripts"`，
 *      且**没有** `allow-same-origin`；
 *   4. 上传失败 → 退回 Blob，`sandbox=""`（最严的一档）；
 *   5. 超限不渲染，铺源码 + 一句说明；
 *   6. 「放大 / 源码」开关可用，源码默认收起；
 *   7. 交互模式送出去的是「放行内联脚本」那份策略，静态兜底仍是脚本全关。
 *
 * jsdom 没有 `URL.createObjectURL`、也不该真发网络请求：两者都在这里换桩，
 * 验的是组件怎么用它们，不是浏览器实现。
 *
 * @module dsc-ui-shell/ui-primitives/html-block.spec
 */
import { afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { buildDocument } from './html-doc.js'
import { HtmlBlock } from './html-block.js'
import { MarkdownView } from './markdown.js'
import zh from '../locale/ui.zh.json'

const createObjectURL = vi.fn((_blob: Blob) => 'blob:mock-view')
const revokeObjectURL = vi.fn()
const fetchMock = vi.fn()

beforeAll(() => {
  URL.createObjectURL = createObjectURL as unknown as typeof URL.createObjectURL
  URL.revokeObjectURL = revokeObjectURL as unknown as typeof URL.revokeObjectURL
  vi.stubGlobal('fetch', fetchMock)
})

beforeEach(() => {
  // 默认「宿主没有这个路由」：各用例按需改成成功。
  fetchMock.mockResolvedValue({ ok: false, json: async () => ({}) })
})

afterEach(() => {
  cleanup()
  createObjectURL.mockClear()
  revokeObjectURL.mockClear()
  fetchMock.mockClear()
})

/** 让上传成功，返回一个文档地址。 */
function uploadSucceeds(url = '/api/viz/token-1'): void {
  fetchMock.mockResolvedValue({ ok: true, json: async () => ({ ok: true, url }) })
}

/** 等 iframe 出现（停顿 + 上传/建 Blob 都是异步的）。 */
async function waitFrame(container: HTMLElement): Promise<HTMLIFrameElement> {
  await waitFor(
    () => {
      expect(container.querySelector('iframe')).not.toBeNull()
    },
    { timeout: 3000 },
  )
  return container.querySelector('iframe') as HTMLIFrameElement
}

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

test('交互模式：上传成功 → 独立地址 + allow-scripts，且不给同源权', async () => {
  uploadSucceeds('/api/viz/live-1')
  const { container } = render(<MarkdownView text={'```html-viz\n<script>1</script>\n```'} path="" />)
  const frame = await waitFrame(container)
  expect(frame.getAttribute('src')).toBe('/api/viz/live-1')
  expect(frame.getAttribute('sandbox')).toBe('allow-scripts')
  // 送上去的是放行内联脚本的那份策略。
  const init = fetchMock.mock.calls[0]?.[1] as { body?: string } | undefined
  expect(init?.body ?? '').toContain("script-src 'unsafe-inline'")
  expect(init?.body ?? '').not.toContain("script-src 'none'")
})

test('上传失败：退回 Blob + 最严的空 sandbox', async () => {
  const { container } = render(<MarkdownView text={'```html-viz\n<div>hi</div>\n```'} path="" />)
  const frame = await waitFrame(container)
  expect(frame.getAttribute('sandbox')).toBe('')
  expect(frame.getAttribute('src')).toBe('blob:mock-view')
})

test('上传失败时建的是「脚本全关」的文档', async () => {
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
    reader.readAsText(blob as Blob)
  })
  expect(text).toContain('Content-Security-Policy')
  expect(text).toContain("script-src 'none'")
  expect(text).toContain('<p>raw fragment</p>')
})

test('流式中不上传、不建 Blob、不挂 iframe：只显示 pending/源码，定稿后才渲染（F-48 B2-8）', async () => {
  uploadSucceeds('/api/viz/stream-final')
  const finalCode = '```html-viz\n<div>stream hi</div>\n```'
  const { container, rerender } = render(
    <MarkdownView text={'```html-viz\n<div>stream\n```'} path="" streaming />,
  )
  await new Promise((resolve) => setTimeout(resolve, 430))
  expect(fetchMock).not.toHaveBeenCalled()
  expect(createObjectURL).not.toHaveBeenCalled()
  expect(container.querySelector('iframe')).toBeNull()
  expect(container.querySelector('.md-htmlviz-note')?.textContent).toBe(zh['primitives.htmlViz.pending'])
  expect(container.querySelector('.md-htmlviz-source')?.textContent).toContain('<div>stream')

  // 流式中 delta 更新内容：同样不触发上传 / Blob / iframe。
  rerender(<MarkdownView text={finalCode} path="" streaming />)
  await new Promise((resolve) => setTimeout(resolve, 430))
  expect(fetchMock).not.toHaveBeenCalled()
  expect(createObjectURL).not.toHaveBeenCalled()
  expect(container.querySelector('iframe')).toBeNull()

  // 定稿后才走上传 → iframe。
  rerender(<MarkdownView text={finalCode} path="" streaming={false} />)
  const frame = await waitFrame(container)
  expect(frame.getAttribute('src')).toBe('/api/viz/stream-final')
  expect(fetchMock).toHaveBeenCalledTimes(1)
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
  const frame = await waitFrame(container)
  expect(container.querySelector('.md-htmlviz-source')).toBeNull()

  // 源码开关（第一个按钮文案随语言变，按顺序找更稳）
  const buttons = container.querySelectorAll('.md-htmlviz-toggle')
  expect(buttons.length).toBe(2)
  fireEvent.click(buttons[1] as Element)
  expect(container.querySelector('.md-htmlviz-source')?.textContent).toContain('<div>hi</div>')

  expect(frame.style.height).toBe('420px')
  fireEvent.click(buttons[0] as Element)
  expect(frame.style.height).toBe('760px')
})
