/**
 * 思考行（`rows/think-row.tsx`）的渲染段（ui 层，真渲染）。
 *
 * 2026-12-20 对齐 ZCode 的 Reasoning（`defaultOpen=false`）之后的口径：
 * - **跑动中、定稿、老会话重开一律收起起步**；只有同一进程里用户手点过的存档会读回；
 * - 桌面端不再消费 `FoldPrefs.reasoningOpen`（设置页的下拉已删除），所以这里不再有
 *   「设置一翻、已画出的行跟着翻」的用例——取而代之的是「prefs 怎么变都不自动展开」；
 * - 收起态正文不进 DOM；点击 / 键盘 Enter / Space 开合、手动存档优先于默认收起；
 * - 直播的「还活着」仍由扫光 / 摘要 / 小圈承载；
 * - 展开区正文仍优先画 `transcript.reasoning.body` 槽给的 `body`。
 *
 * @module dsc-ui-transcript/ui/think-row.spec
 */
import { afterEach, describe, expect, test, vi } from 'vitest'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import type { TranscriptEntry } from '@dsc/ui'
import { FOLD_PREFS, FoldPrefsContext, type FoldPrefs } from './shared.js'
import { clearFold, hasFold, readFold, writeFold } from './fold-state.js'
import { ThinkRow } from './rows/think-row.js'

afterEach(() => {
  cleanup()
  clearFold('trspec:manual-open')
  clearFold('trspec:manual')
  clearFold('trspec:manual-remount')
})

let seq = 0
const think = (text: string): Extract<TranscriptEntry, { kind: 'thinking' }> =>
  ({ kind: 'thinking', id: (seq += 1), text }) as Extract<TranscriptEntry, { kind: 'thinking' }>

const prefsOf = (over: Partial<FoldPrefs> = {}): FoldPrefs => ({ ...FOLD_PREFS, ...over })

describe('默认收起：跑动中 / 定稿 / 历史重开都不自动摊开', () => {
  test('定稿行默认收起：行头 aria-expanded=false，展开体不在 DOM 里', () => {
    const { container } = render(<ThinkRow entry={think('定稿的思考')} live={false} />)
    const head = container.querySelector('.think-head') as HTMLElement
    expect(head.getAttribute('aria-expanded')).toBe('false')
    expect(container.querySelector('.think-body')).toBeNull()
    expect((container.querySelector('.think-block') as HTMLElement).classList.contains('open')).toBe(false)
  })

  test('直播行同样收起起步（0.6.67「思考完毕闪屏折叠」的行为面）', () => {
    const { container } = render(
      <FoldPrefsContext.Provider value={prefsOf()}>
        <ThinkRow entry={think('还在直播的思考')} live={true} />
      </FoldPrefsContext.Provider>,
    )
    expect((container.querySelector('.think-head') as HTMLElement).getAttribute('aria-expanded')).toBe('false')
    expect(container.querySelector('.think-body')).toBeNull()
  })

  test('prefs 变化不会让没有手动存档的行自动展开（桌面不再有 reasoningOpen 开关）', () => {
    const entry = think('不受 prefs 影响的定稿行')
    const { container, rerender } = render(
      <FoldPrefsContext.Provider value={prefsOf()}>
        <ThinkRow entry={entry} live={false} />
      </FoldPrefsContext.Provider>,
    )
    expect(container.querySelector('.think-body')).toBeNull()
    rerender(
      <FoldPrefsContext.Provider value={prefsOf({ policy: { ...FOLD_PREFS.policy, reasoningPreview: false } })}>
        <ThinkRow entry={entry} live={false} />
      </FoldPrefsContext.Provider>,
    )
    expect(container.querySelector('.think-body')).toBeNull()
    expect((container.querySelector('.think-head') as HTMLElement).getAttribute('aria-expanded')).toBe('false')
  })

  test('手动存档优先于默认收起（用户点开过的直播行重挂仍摊着）', () => {
    writeFold('trspec:manual-open', true)
    const { container } = render(
      <FoldPrefsContext.Provider value={prefsOf()}>
        <ThinkRow entry={think('点开过的直播思考')} live={true} storeKey="trspec:manual-open" />
      </FoldPrefsContext.Provider>,
    )
    expect((container.querySelector('.think-head') as HTMLElement).getAttribute('aria-expanded')).toBe('true')
    expect(container.querySelector('.think-body')).toBeTruthy()
  })

  test('带存档键的行：手动点开写存档，重挂读回；手动收起也写存档', () => {
    const entry = think('手动优先的定稿行')
    const { container, unmount } = render(
      <FoldPrefsContext.Provider value={prefsOf()}>
        <ThinkRow entry={entry} live={false} storeKey="trspec:manual-remount" />
      </FoldPrefsContext.Provider>,
    )
    // 出厂口径收起；用户点开 → 写存档。
    fireEvent.click(container.querySelector('.think-head') as HTMLElement)
    expect(hasFold('trspec:manual-remount')).toBe(true)
    expect(container.querySelector('.think-body')).toBeTruthy()
    // 重挂（换会话再切回来那种）：读回的是手动展开。
    unmount()
    const again = render(
      <FoldPrefsContext.Provider value={prefsOf()}>
        <ThinkRow entry={entry} live={false} storeKey="trspec:manual-remount" />
      </FoldPrefsContext.Provider>,
    )
    expect(again.container.querySelector('.think-body')).toBeTruthy()
    fireEvent.click(again.container.querySelector('.think-head') as HTMLElement)
    expect(again.container.querySelector('.think-body')).toBeNull()
    expect(hasFold('trspec:manual-remount')).toBe(true)
    // 手动收起写的是 false（不是只把键留在那里）：到处兜底 true 也必须读回 false。
    expect(readFold('trspec:manual-remount', true)).toBe(false)
    again.unmount()
    const third = render(
      <FoldPrefsContext.Provider value={prefsOf()}>
        <ThinkRow entry={entry} live={false} storeKey="trspec:manual-remount" />
      </FoldPrefsContext.Provider>,
    )
    expect(third.container.querySelector('.think-body')).toBeNull()
  })
})

describe('直播的三样信号（B33 [3]③ 的另一半）', () => {
  test('直播行带扫光取值、小圈与读屏说明；定稿行三样都没有', () => {
    const queue: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback): number => {
      queue.push(cb)
      return queue.length
    })
    vi.stubGlobal('cancelAnimationFrame', (): void => undefined)
    let clock = performance.now()
    const flush = (frames: number): void => {
      act(() => {
        for (let i = 0; i < frames; i += 1) {
          const batch = queue.splice(0)
          clock += 16
          for (const cb of batch) cb(clock)
        }
      })
    }
    try {
      const { container, rerender } = render(
        <FoldPrefsContext.Provider value={prefsOf()}>
          <ThinkRow entry={think('第一段写完了。\n\n还在吐第二段')} live={true} />
        </FoldPrefsContext.Provider>,
      )
      expect(container.querySelector('.think-spin')).toBeTruthy()
      expect(container.querySelector('.think-sr')).toBeTruthy()
      const shimmer = container.querySelector('[data-shimmer]')
      expect(shimmer).toBeTruthy()
      // 直播摘要是当前正在写的那段首行，逐帧流出后收在当前段首行上。
      expect((shimmer as HTMLElement).getAttribute('data-shimmer')).toBe('')
      flush(60)
      expect((container.querySelector('[data-shimmer]') as HTMLElement).getAttribute('data-shimmer')).toBe('还在吐第二段')
      rerender(
        <FoldPrefsContext.Provider value={prefsOf()}>
          <ThinkRow entry={think('第一段写完了。\n\n还在吐第二段')} live={false} />
        </FoldPrefsContext.Provider>,
      )
      expect(container.querySelector('.think-spin')).toBeNull()
      expect(container.querySelector('.think-sr')).toBeNull()
      expect(container.querySelector('[data-shimmer]')).toBeNull()
      // 定稿后取全文首行，不带摘要流式的残影。
      expect(container.querySelector('.think-summary-text')?.textContent).toBe('第一段写完了。')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  test('直播摘要逐字平滑展开（快输出也不整块跳），换段从新段首行重新展开', () => {
    const queue: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback): number => {
      queue.push(cb)
      return queue.length
    })
    vi.stubGlobal('cancelAnimationFrame', (): void => undefined)
    try {
      const first = '正在写第一行很长很长'
      const { container, rerender } = render(
        <FoldPrefsContext.Provider value={prefsOf()}>
          <ThinkRow entry={think(first)} live={true} />
        </FoldPrefsContext.Provider>,
      )
      let clock = performance.now()
      const flush = (frames: number): void => {
        act(() => {
          for (let i = 0; i < frames; i += 1) {
            const batch = queue.splice(0)
            clock += 16
            for (const cb of batch) cb(clock)
          }
        })
      }
      const shown = (): string => container.querySelector('.think-summary-text')?.textContent ?? ''
      expect(shown()).toBe('')
      flush(1)
      const afterOne = shown()
      expect(afterOne.length).toBeGreaterThan(0)
      expect(afterOne.length).toBeLessThan(first.length)
      expect(first.startsWith(afterOne)).toBe(true)
      // 一次 delta 甩来更多字：仍逐字追赶，不跳到全文。
      const extended = `${first}，继续往后写`
      rerender(
        <FoldPrefsContext.Provider value={prefsOf()}>
          <ThinkRow entry={think(extended)} live={true} />
        </FoldPrefsContext.Provider>,
      )
      flush(1)
      expect(extended.startsWith(shown())).toBe(true)
      expect(shown().length).toBeLessThan(extended.length)
      flush(120)
      expect(shown()).toBe(extended)
      // 换段：上文本被清掉，从新段首行重新逐字展开。
      const next = '第一段收尾。\n\n新段落的第一行'
      rerender(
        <FoldPrefsContext.Provider value={prefsOf()}>
          <ThinkRow entry={think(next)} live={true} />
        </FoldPrefsContext.Provider>,
      )
      flush(1)
      expect('新段落的第一行'.startsWith(shown())).toBe(true)
      expect(shown().includes('正在写')).toBe(false)
      flush(120)
      expect(shown()).toBe('新段落的第一行')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  test('减少动态效果时直播摘要直接显示全文（不逐字）', () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query.includes('prefers-reduced-motion'),
      media: query,
      onchange: null,
      addListener: (): void => undefined,
      removeListener: (): void => undefined,
      addEventListener: (): void => undefined,
      removeEventListener: (): void => undefined,
      dispatchEvent: (): boolean => false,
    }))
    try {
      const { container } = render(
        <FoldPrefsContext.Provider value={prefsOf()}>
          <ThinkRow entry={think('## 4 步骤')} live={true} />
        </FoldPrefsContext.Provider>,
      )
      expect(container.querySelector('.think-summary-text')?.textContent).toBe('4 步骤')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  test('reasoningPreview=false 的档位（compact）不画摘要；true 画', () => {
    const entry = think('要显示的摘要')
    const { container, rerender } = render(
      <FoldPrefsContext.Provider value={prefsOf({ policy: { ...FOLD_PREFS.policy, reasoningPreview: false } })}>
        <ThinkRow entry={entry} live={false} />
      </FoldPrefsContext.Provider>,
    )
    expect(container.querySelector('.think-summary')).toBeNull()
    rerender(
      <FoldPrefsContext.Provider value={prefsOf()}>
        <ThinkRow entry={entry} live={false} />
      </FoldPrefsContext.Provider>,
    )
    expect(container.querySelector('.think-summary')?.textContent).toBe('要显示的摘要')
  })
})

describe('开合交互与存档（ui-fold-prefs [5] 思考半）', () => {
  test('点击开合写存档；键盘 Enter / Space 同款且 preventDefault', () => {
    const { container } = render(
      <FoldPrefsContext.Provider value={prefsOf()}>
        <ThinkRow entry={think('交互的思考')} live={false} />
      </FoldPrefsContext.Provider>,
    )
    const head = container.querySelector('.think-head') as HTMLElement
    expect(head.getAttribute('role')).toBe('button')
    fireEvent.click(head)
    expect(container.querySelector('.think-body')).toBeTruthy()
    fireEvent.click(head)
    expect(container.querySelector('.think-body')).toBeNull()
    for (const key of ['Enter', ' ']) {
      const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
      head.dispatchEvent(event)
      expect(event.defaultPrevented).toBe(true)
    }
    // Enter 展开又被 Space 收回，净效果收起；中间各开合一次即是「各触发一次」。
    expect(container.querySelector('.think-body')).toBeNull()
  })
})

describe('正文区归 body prop（槽当选者接管）', () => {
  test('给了 body 就不画内置 ThinkText 的那一份（transcript.reasoning.body 选举的落点）', () => {
    const { container } = render(
      <FoldPrefsContext.Provider value={prefsOf()}>
        <ThinkRow
          entry={think('槽接管的思考')}
          live={false}
          body={<div data-testid="elected">当选者的排版</div>}
        />
      </FoldPrefsContext.Provider>,
    )
    fireEvent.click(container.querySelector('.think-head') as HTMLElement)
    expect(container.querySelector('[data-testid="elected"]')).toBeTruthy()
    expect(container.querySelector('.think-text')).toBeNull()
  })
})
