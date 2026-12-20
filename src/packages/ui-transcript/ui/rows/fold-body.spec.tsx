/**
 * 共享折叠体（`rows/fold-body.tsx`）的渲染段（ui 层，真渲染）。
 *
 * 覆盖对齐 ZCode 之后的新时序：
 * - jsdom 没有 `Element.prototype.animate`：同步切换（收起立刻卸载，既有测试不依赖定时器）；
 * - 有动画能力时：收起后正文延迟 300ms 才卸载，期间 `data-state=closed`；
 * - 打断：收起动画跑到一半又展开，取消旧动画与卸载定时器，并从**当前**高度 / 透明度接着跑；
 * - 焦点：收起时焦点在正文里，先移回 `returnFocusRef`；
 * - reduced-motion（`data-motion='reduced'`）：不播动画、同步切换；
 * - 首帧就是展开态（读存档重挂）与 StrictMode 重放：不播入场动画。
 *
 * @module dsc-ui-transcript/ui/rows/fold-body.spec
 */
import { afterEach, describe, expect, test, vi } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import { StrictMode, useRef, type ReactNode } from 'react'
import { CollapsibleBody } from './fold-body.js'

const rectDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'getBoundingClientRect')
const animateDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'animate')

/** 可变的「当前渲染高度」：模拟动画跑到一半时浏览器给出的中间高度。 */
let currentHeight = 120
/** 内容自然高度（外层没有内联 height 时，jsdom 里按这个返）。 */
let naturalHeight = 120

/**
 * 让 jsdom 的元素报高度（折叠体量高要用真实像素）。
 *
 * 外层有内联 `style.height` 时（动画进行中 / 刚写完起始帧）返回当前的中间高度；
 * 清掉内联高度后返回自然高度——这样「打断后重新量目标高度」也能被测到。
 */
function stubHeight(): void {
  currentHeight = 120
  naturalHeight = 120
  Object.defineProperty(HTMLElement.prototype, 'getBoundingClientRect', {
    configurable: true,
    value: function heightOf(this: HTMLElement) {
      const height = this.style.height !== '' ? currentHeight : naturalHeight
      return {
        height,
        top: 0,
        left: 0,
        right: 0,
        bottom: height,
        width: 320,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }
    },
  })
}

/** 模拟 Web Animations API：返回带 cancel 的假 Animation，并记录每次调用与产物。 */
function stubAnimate(): {
  animate: ReturnType<typeof vi.fn>
  created: Array<{ cancel: ReturnType<typeof vi.fn> }>
} {
  const created: Array<{ cancel: ReturnType<typeof vi.fn> }> = []
  const animate = vi.fn(() => {
    const animation = { cancel: vi.fn() }
    created.push(animation)
    return animation
  })
  Object.defineProperty(HTMLElement.prototype, 'animate', { configurable: true, value: animate })
  return { animate, created }
}

/** 取 mock.calls 里某一次动画的高度关键帧（`[{height}, {height}]`）。 */
function heightFramesOf(call: unknown): string[] {
  const frames = call as Array<{ height?: string }>
  return frames.map((frame) => frame.height ?? '')
}

/** 取 mock.calls 里某一次动画的透明度关键帧（`[{opacity}, {opacity}]`）。 */
function opacityFramesOf(call: unknown): number[] {
  const frames = call as Array<{ opacity?: number }>
  return frames.map((frame) => frame.opacity ?? -1)
}

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  delete document.documentElement.dataset.motion
  if (rectDescriptor === undefined) Reflect.deleteProperty(HTMLElement.prototype, 'getBoundingClientRect')
  else Object.defineProperty(HTMLElement.prototype, 'getBoundingClientRect', rectDescriptor)
  if (animateDescriptor === undefined) Reflect.deleteProperty(HTMLElement.prototype, 'animate')
  else Object.defineProperty(HTMLElement.prototype, 'animate', animateDescriptor)
})

describe('降级路径（jsdom 无 Element.animate）', () => {
  test('展开立刻渲染、收起立刻卸载，不依赖动画引擎', () => {
    const { container, rerender } = render(
      <CollapsibleBody open={false} className="body" innerClassName="inner">
        <span data-testid="content">正文</span>
      </CollapsibleBody>,
    )
    expect(container.querySelector('.body')).toBeNull()
    rerender(
      <CollapsibleBody open className="body" innerClassName="inner">
        <span data-testid="content">正文</span>
      </CollapsibleBody>,
    )
    expect(container.querySelector('.body')?.getAttribute('data-state')).toBe('open')
    expect(container.querySelector('[data-testid="content"]')).toBeTruthy()
    rerender(
      <CollapsibleBody open={false} className="body" innerClassName="inner">
        <span data-testid="content">正文</span>
      </CollapsibleBody>,
    )
    expect(container.querySelector('.body')).toBeNull()
  })

  test('收起时焦点在正文里：先还回行头', () => {
    function Host({ open }: { open: boolean }): ReactNode {
      const headRef = useRef<HTMLButtonElement | null>(null)
      return (
        <>
          <button type="button" ref={headRef} id="head2">行头</button>
          <CollapsibleBody open={open} className="body" innerClassName="inner" returnFocusRef={headRef}>
            <button type="button" id="inner-btn2">正文按钮</button>
          </CollapsibleBody>
        </>
      )
    }
    const host = render(<Host open />)
    const innerBtn = host.container.querySelector('#inner-btn2') as HTMLButtonElement
    innerBtn.focus()
    expect(document.activeElement).toBe(innerBtn)
    host.rerender(<Host open={false} />)
    expect(document.activeElement).toBe(host.container.querySelector('#head2'))
  })
})

describe('有动画能力（300ms 高度 + fade、延迟卸载）', () => {
  test('展开挂载并播动画，结束后清掉内联高度；收起先留 300ms 再卸载', () => {
    vi.useFakeTimers()
    stubHeight()
    const { animate } = stubAnimate()
    function Host({ open }: { open: boolean }): ReactNode {
      return (
        <CollapsibleBody open={open} className="body" innerClassName="inner">
          <span>正文</span>
        </CollapsibleBody>
      )
    }
    const { container, rerender } = render(<Host open={false} />)
    expect(container.querySelector('.body')).toBeNull()

    rerender(<Host open />)
    const body = container.querySelector('.body') as HTMLElement
    expect(body).not.toBeNull()
    expect(body.getAttribute('data-state')).toBe('open')
    expect(animate).toHaveBeenCalledTimes(2) // 外层高度 + 内层 opacity
    expect(heightFramesOf(animate.mock.calls[0]?.[0])).toEqual(['0px', '120px'])

    act(() => {
      vi.advanceTimersByTime(300)
    })
    expect(body.style.height).toBe('')
    expect(body.style.overflow).toBe('')

    rerender(<Host open={false} />)
    expect(container.querySelector('.body')).not.toBeNull() // 收起动画期间还留着
    expect((container.querySelector('.body') as HTMLElement).getAttribute('data-state')).toBe('closed')
    const closeCalls = animate.mock.calls.slice(2)
    expect(heightFramesOf(closeCalls[0]?.[0])).toEqual(['120px', '0px'])

    act(() => {
      vi.advanceTimersByTime(299)
    })
    expect(container.querySelector('.body')).not.toBeNull()
    act(() => {
      vi.advanceTimersByTime(1)
    })
    expect(container.querySelector('.body')).toBeNull()
  })

  test('收起动画中途又展开：取消旧动画与卸载定时器，从当前高度 / 透明度接着跑', () => {
    vi.useFakeTimers()
    stubHeight()
    const { animate, created } = stubAnimate()
    function Host({ open }: { open: boolean }): ReactNode {
      return (
        <CollapsibleBody open={open} className="body" innerClassName="inner">
          <span>正文</span>
        </CollapsibleBody>
      )
    }
    const { container, rerender } = render(<Host open={false} />)
    rerender(<Host open />)
    act(() => {
      vi.advanceTimersByTime(300)
    })
    rerender(<Host open={false} />)
    expect(container.querySelector('.body')).not.toBeNull()
    // 收起动画创建了 2 个动画（高度 + 透明度）；跑到 120ms 时模拟浏览器的中间帧。
    const closeAnimations = created.slice(2)
    expect(closeAnimations).toHaveLength(2)
    act(() => {
      vi.advanceTimersByTime(120)
    })
    currentHeight = 30
    const innerEl = container.querySelector('.inner') as HTMLElement
    innerEl.style.opacity = '0.2'
    // 中途反悔：再次展开
    rerender(<Host open />)
    // 旧的收起动画被 cancel（两个都由 cancel() 收掉）
    expect(closeAnimations.every((animation) => animation.cancel.mock.calls.length > 0)).toBe(true)
    // 新动画的首帧是打断时刻的中间值 30px / 0.2，而不是 0 或满值
    const reopenCalls = animate.mock.calls.slice(4)
    expect(heightFramesOf(reopenCalls[0]?.[0])).toEqual(['30px', '120px'])
    expect(opacityFramesOf(reopenCalls[1]?.[0])).toEqual([0.2, 1])
    act(() => {
      vi.advanceTimersByTime(600)
    })
    expect(container.querySelector('.body')).not.toBeNull()
    expect((container.querySelector('.body') as HTMLElement).getAttribute('data-state')).toBe('open')
  })
})

describe('reduced-motion（data-motion=reduced）', () => {
  test('不播动画、收起立刻卸载（即使有 Element.animate）', () => {
    document.documentElement.dataset.motion = 'reduced'
    stubHeight()
    const { animate } = stubAnimate()
    function Host({ open }: { open: boolean }): ReactNode {
      return (
        <CollapsibleBody open={open} className="body" innerClassName="inner">
          <span>正文</span>
        </CollapsibleBody>
      )
    }
    const { container, rerender } = render(<Host open={false} />)
    rerender(<Host open />)
    expect(container.querySelector('.body')).not.toBeNull()
    expect(animate).not.toHaveBeenCalled()
    rerender(<Host open={false} />)
    expect(container.querySelector('.body')).toBeNull()
  })
})

describe('首帧已经是展开态（存档 / 受控）', () => {
  test('挂载时不播入场动画，直接呈现', () => {
    stubHeight()
    const { animate } = stubAnimate()
    const { container } = render(
      <CollapsibleBody open className="body" innerClassName="inner">
        <span>正文</span>
      </CollapsibleBody>,
    )
    expect(container.querySelector('.body')).not.toBeNull()
    expect(animate).not.toHaveBeenCalled()
  })

  test('StrictMode 重放同一 open：不播空动画、也不锁住内联高度', () => {
    stubHeight()
    const { animate } = stubAnimate()
    const { container } = render(
      <StrictMode>
        <CollapsibleBody open className="body" innerClassName="inner">
          <span>正文</span>
        </CollapsibleBody>
      </StrictMode>,
    )
    const body = container.querySelector('.body') as HTMLElement
    expect(body).not.toBeNull()
    expect(animate).not.toHaveBeenCalled()
    expect(body.style.height).toBe('')
    expect(body.style.overflow).toBe('')
  })
})
