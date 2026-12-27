/**
 * Word / PowerPoint 视图（`packages/ui-primitives/ui/docx-view.tsx`、`pptx-view.tsx`）。
 *
 * jsdom 里没有真正的 OOXML 解析器，也没有排版引擎：两个渲染库都换成可控替身，
 * 组件本身真挂载、真跑 effect。钉的是四件事——字节确实解出来了、渲染库拿到的是
 * 「正文容器 + 样式容器」、失败时给人话文案、卸载后不再更新也不再持有放映器。
 *
 * @module dsc/packages/ui-primitives/ui/w13-office-view.spec
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'

/** 假的 docx-preview：只记调用参数，不真解析。 */
const docxMock = vi.hoisted(() => ({
  renderAsync: vi.fn<(data: Uint8Array, body: HTMLElement, style: HTMLElement, options: unknown) => Promise<void>>(),
}))

/** 假的放映器：记录 open / destroy 的调用顺序。 */
const pptxMock = vi.hoisted(() => {
  const calls: { open: number; destroy: number; opened: Uint8Array | null } = { open: 0, destroy: 0, opened: null }
  class FakeViewer {
    constructor(
      readonly host: HTMLElement,
      readonly options: unknown,
    ) {}
    async open(input: Uint8Array): Promise<void> {
      calls.open += 1
      calls.opened = input
    }
    destroy(): void {
      calls.destroy += 1
    }
  }
  return { calls, FakeViewer }
})

vi.mock('docx-preview', () => ({ renderAsync: docxMock.renderAsync }))
vi.mock('@aiden0z/pptx-renderer/browser', () => ({ PptxViewer: pptxMock.FakeViewer }))

import { DocxView } from './docx-view.js'
import { PptxView } from './pptx-view.js'

/** 4 个字节的假文档：只要长度对得上，就能证明 base64 解对了。 */
const BASE64 = 'QUJDRA=='

beforeEach(() => {
  docxMock.renderAsync.mockReset()
  docxMock.renderAsync.mockResolvedValue(undefined)
  pptxMock.calls.open = 0
  pptxMock.calls.destroy = 0
  pptxMock.calls.opened = null
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('DocxView', () => {
  test('把解出来的字节、正文容器与样式容器一起交给 docx-preview', async () => {
    const { container } = render(<DocxView base64={BASE64} />)
    await waitFor(() => {
      expect(docxMock.renderAsync).toHaveBeenCalledTimes(1)
    })
    const [data, body, style, options] = docxMock.renderAsync.mock.calls[0]!
    expect([...data]).toEqual([65, 66, 67, 68])
    expect(body.className).toBe('file-docx-body')
    expect(style.className).toBe('file-docx-style')
    expect(options).toMatchObject({ className: 'dsc-docx', breakPages: true })
    expect(container.querySelector('.file-docx')).not.toBeNull()
  })

  test('渲染中给占位；成功后占位消失', async () => {
    let finish!: () => void
    docxMock.renderAsync.mockReturnValue(
      new Promise<void>((resolve) => {
        finish = resolve
      }),
    )
    const { container } = render(<DocxView base64={BASE64} />)
    expect(container.querySelector('.file-preview-empty')).not.toBeNull()
    finish()
    await waitFor(() => {
      expect(container.querySelector('.file-preview-empty')).toBeNull()
    })
  })

  test('解析失败：写成人话，不抛到渲染层', async () => {
    docxMock.renderAsync.mockRejectedValue(new Error('不是有效的 docx'))
    const { container } = render(<DocxView base64={BASE64} />)
    await waitFor(() => {
      expect(container.textContent).toContain('不是有效的 docx')
    })
    expect(container.querySelector('.file-docx')).toBeNull()
  })

  test('文档里的链接点了不导航（拦掉默认行为）', async () => {
    docxMock.renderAsync.mockImplementation(async (_data, body) => {
      const link = document.createElement('a')
      link.href = 'https://example.com/'
      link.textContent = '外链'
      body.append(link)
    })
    const { container } = render(<DocxView base64={BASE64} />)
    await waitFor(() => expect(container.querySelector('.file-docx-body a')).not.toBeNull())
    const link = container.querySelector('.file-docx-body a') as HTMLAnchorElement
    const event = new MouseEvent('click', { bubbles: true, cancelable: true })
    link.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(true)
  })

  test('挂载中途卸载：解析完成也不再更新状态', async () => {
    let finish!: () => void
    docxMock.renderAsync.mockReturnValue(
      new Promise<void>((resolve) => {
        finish = resolve
      }),
    )
    const { unmount } = render(<DocxView base64={BASE64} />)
    await waitFor(() => expect(docxMock.renderAsync).toHaveBeenCalledTimes(1))
    unmount()
    finish()
    await Promise.resolve()
    expect(docxMock.renderAsync).toHaveBeenCalledTimes(1)
  })
})

describe('PptxView', () => {
  test('解出字节交给放映器，并能正常销毁', async () => {
    const { unmount } = render(<PptxView base64={BASE64} />)
    await waitFor(() => {
      expect(pptxMock.calls.open).toBe(1)
    })
    expect(pptxMock.calls.opened).not.toBeNull()
    expect([...pptxMock.calls.opened!]).toEqual([65, 66, 67, 68])
    unmount()
    expect(pptxMock.calls.destroy).toBe(1)
  })

  test('打开失败：写成人话', async () => {
    vi.spyOn(pptxMock.FakeViewer.prototype, 'open').mockRejectedValueOnce(new Error('坏幻灯片'))
    const { container } = render(<PptxView base64={BASE64} />)
    await waitFor(() => {
      expect(container.textContent).toContain('坏幻灯片')
    })
    expect(container.querySelector('.file-pptx')).toBeNull()
  })

  test('渲染中给占位', () => {
    const { container } = render(<PptxView base64={BASE64} />)
    expect(container.querySelector('.file-preview-empty')).not.toBeNull()
  })

  test('文档里的链接点了不导航', async () => {
    const { container } = render(<PptxView base64={BASE64} />)
    await waitFor(() => expect(pptxMock.calls.open).toBe(1))
    const host = container.querySelector('.file-pptx-body') as HTMLElement
    const link = document.createElement('a')
    link.href = 'https://example.com/'
    host.append(link)
    const event = new MouseEvent('click', { bubbles: true, cancelable: true })
    fireEvent(link, event)
    expect(event.defaultPrevented).toBe(true)
  })
})
