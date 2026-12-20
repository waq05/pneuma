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
import { afterEach, describe, expect, test } from 'vitest'
import { cleanup, fireEvent, render } from '@testing-library/react'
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
    const { container, rerender } = render(
      <FoldPrefsContext.Provider value={prefsOf()}>
        <ThinkRow entry={think('第一段写完了。\n\n还在吐第二段')} live={true} />
      </FoldPrefsContext.Provider>,
    )
    expect(container.querySelector('.think-spin')).toBeTruthy()
    expect(container.querySelector('.think-sr')).toBeTruthy()
    const shimmer = container.querySelector('[data-shimmer]')
    expect(shimmer).toBeTruthy()
    // 直播的摘要取「最新一个写完的段落的首行」，不是正在吐字的那一段。
    expect((shimmer as HTMLElement).getAttribute('data-shimmer')).toBe('第一段写完了。')
    rerender(
      <FoldPrefsContext.Provider value={prefsOf()}>
        <ThinkRow entry={think('第一段写完了。\n\n还在吐第二段')} live={false} />
      </FoldPrefsContext.Provider>,
    )
    expect(container.querySelector('.think-spin')).toBeNull()
    expect(container.querySelector('.think-sr')).toBeNull()
    expect(container.querySelector('[data-shimmer]')).toBeNull()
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
