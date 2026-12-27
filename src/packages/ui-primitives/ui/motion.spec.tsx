/**
 * 动效基元的行为面（ui 层，真渲染）：
 *   - `DockTransition`：进场挂载、退场先缓存最后一帧播 180ms 再卸载；
 *   - 总开关（`data-motion=reduced`）下退场立即卸载、不留动画；
 *   - `FlipMetric` 保留完整 aria-label，字符层 aria-hidden。
 *
 * @module dsc-ui-primitives/ui/motion.spec
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import { DockTransition, FlipMetric, Presence, prefersReducedMotion } from './motion.js'

beforeEach(() => {
  vi.useFakeTimers()
  delete document.documentElement.dataset.motion
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  delete document.documentElement.dataset.motion
})

describe('DockTransition：底部停靠卡进出场', () => {
  test('初始不显示时什么都不渲染', () => {
    const { container } = render(
      <DockTransition show={false}>
        <div className="card">卡</div>
      </DockTransition>,
    )
    expect(container.innerHTML).toBe('')
  })

  test('show 翻 false 后保留最后一帧 180ms，再卸载', () => {
    const { container, rerender } = render(
      <DockTransition show>
        <div className="card">卡</div>
      </DockTransition>,
    )
    expect(container.textContent).toContain('卡')
    expect(container.querySelector('.dsc-dock-transition')?.getAttribute('data-dock-state')).toBe('entered')

    rerender(
      <DockTransition show={false}>
        <div className="card">新内容不该覆盖退场帧</div>
      </DockTransition>,
    )
    // 退场期间继续画上一次的 children（不是新内容，也没有立刻卸载）
    expect(container.textContent).toContain('卡')
    expect(container.textContent).not.toContain('新内容')
    expect(container.querySelector('.dsc-dock-transition')?.getAttribute('data-dock-state')).toBe('leaving')

    act(() => {
      vi.advanceTimersByTime(179)
    })
    expect(container.querySelector('.dsc-dock-transition')).not.toBeNull()
    act(() => {
      vi.advanceTimersByTime(1)
    })
    expect(container.innerHTML).toBe('')
  })

  test('总开关 reduced：退场立即卸载', () => {
    document.documentElement.dataset.motion = 'reduced'
    expect(prefersReducedMotion()).toBe(true)
    const { container, rerender } = render(
      <DockTransition show>
        <div className="card">卡</div>
      </DockTransition>,
    )
    rerender(
      <DockTransition show={false}>
        <div className="card">卡</div>
      </DockTransition>,
    )
    expect(container.innerHTML).toBe('')
  })

  test('data-motion=reduced 优先于系统 matchMedia=false（两者是「或」关系）', () => {
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }))
    document.documentElement.dataset.motion = 'reduced'
    expect(prefersReducedMotion()).toBe(true)
  })
})

describe('Presence：浮层/弹窗退场延迟卸载', () => {
  const browserMatchMedia = (): void => {
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }))
  }

  test('有 matchMedia 时保留上一帧并挂 leaving 180ms，再卸载', () => {
    browserMatchMedia()
    const view = (show: boolean) => (
      <Presence show={show}>
        {(leaving) => (
          <div className="pop" data-leaving={leaving ? '1' : undefined}>
            面板
          </div>
        )}
      </Presence>
    )
    const { container, rerender } = render(view(true))
    expect(container.textContent).toBe('面板')
    expect(container.querySelector('[data-leaving="1"]')).toBeNull()

    rerender(view(false))
    expect(container.textContent).toBe('面板')
    expect(container.querySelector('.pop')?.getAttribute('data-leaving')).toBe('1')
    act(() => {
      vi.advanceTimersByTime(179)
    })
    expect(container.querySelector('.pop')).not.toBeNull()
    act(() => {
      vi.advanceTimersByTime(1)
    })
    expect(container.innerHTML).toBe('')
  })

  test('无 matchMedia 的纯 DOM 环境立即卸载（不把测试拖进 180ms 等待）', () => {
    const { container, rerender } = render(
      <Presence show>{(leaving) => <div className="pop" data-leaving={leaving ? '1' : undefined}>面板</div>}</Presence>,
    )
    rerender(<Presence show={false}>{(leaving) => <div className="pop" data-leaving={leaving ? '1' : undefined}>面板</div>}</Presence>)
    expect(container.innerHTML).toBe('')
  })

  test('总开关 reduced：有 matchMedia 也立即卸载', () => {
    browserMatchMedia()
    document.documentElement.dataset.motion = 'reduced'
    const view = (show: boolean) => (
      <Presence show={show}>{(leaving) => <div className="pop" data-leaving={leaving ? '1' : undefined}>面板</div>}</Presence>
    )
    const { container, rerender } = render(view(true))
    rerender(view(false))
    expect(container.innerHTML).toBe('')
  })
})

describe('FlipMetric：读数逐字翻牌', () => {
  test('外层有完整 aria-label，字符层对读屏隐藏', () => {
    const { container } = render(<FlipMetric value="12.3K" />)
    const root = container.querySelector('.dsc-flip-metric')
    expect(root?.getAttribute('aria-label')).toBe('12.3K')
    expect(root?.getAttribute('role')).toBe('text')
    const cells = container.querySelectorAll('.dsc-flip-cell')
    expect(cells).toHaveLength(5)
    expect(Array.from(cells).every((cell) => cell.getAttribute('aria-hidden') === 'true')).toBe(true)
  })
})
