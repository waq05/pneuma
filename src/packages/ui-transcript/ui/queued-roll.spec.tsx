/**
 * 阶段组头切换翻滚（`queued-roll.tsx`）：队列/节奏与静态降级的行为面。
 *
 * 钉住四件事：
 * - 纯函数：卡顿超过 250ms 且有多条待播时只留最后一条；开启动画要同时满足三条件；
 * - 静态路径（jsdom 没有 matchMedia / reduced-motion / enabled=false）：直出最新内容，
 *   没有离开副本、没有 wrapper；
 * - 动画路径：新 key 进入时旧内容 aria-hidden 留在 DOM 里 300ms → 清掉；当前项带进入标记；
 *   待播最多两条、队满替换插队项、主线程不卡时逐条播放；
 * - 同 key 正文更新原地替换、不换节点、不重播动画。
 *
 * 另有 StepGroupRow 的一条接线：准备中 ↔ 运行中切换时两个 `.step-fold-label` 并存 300ms。
 *
 * @module dsc-ui-transcript/ui/queued-roll.spec
 */
import { afterEach, describe, expect, test, vi } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import {
  QueuedRoll,
  ROLL_TIMER_DRIFT_SKIP_MS,
  ROLL_TOTAL_MS,
  ROLL_TRANSITION_MS,
  resolveRollPlaybackQueue,
  shouldAnimateQueuedRoll,
} from './queued-roll.js'
import { StepGroupRow } from './step-group-row.js'
import type { StepGroup } from './process-groups.js'

const stubMatchMedia = (reduced = false): void => {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: reduced && query.includes('prefers-reduced-motion'),
    media: query,
    onchange: null,
    addListener: (): void => undefined,
    removeListener: (): void => undefined,
    addEventListener: (): void => undefined,
    removeEventListener: (): void => undefined,
    dispatchEvent: (): boolean => false,
  }))
}

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  delete document.documentElement.dataset.motion
})

describe('queued-roll：纯函数', () => {
  test('resolveRollPlaybackQueue：未卡顿原样返回，卡顿超阈值且多条时只留最后一条', () => {
    const queued = ['a', 'b']
    const normal = resolveRollPlaybackQueue(queued, 10)
    expect(normal).toEqual(['a', 'b'])
    expect(normal).not.toBe(queued)
    expect(resolveRollPlaybackQueue(queued, ROLL_TIMER_DRIFT_SKIP_MS + 1)).toEqual(['b'])
    // 只有一条待播时，卡顿也照播（没得跳）
    expect(resolveRollPlaybackQueue(['a'], 9999)).toEqual(['a'])
  })

  test('shouldAnimateQueuedRoll：开启 + 未减少动态 + 有动画环境，缺一不可', () => {
    expect(shouldAnimateQueuedRoll({ enabled: true, reducedMotion: false, canAnimate: true })).toBe(true)
    expect(shouldAnimateQueuedRoll({ enabled: false, reducedMotion: false, canAnimate: true })).toBe(false)
    expect(shouldAnimateQueuedRoll({ enabled: true, reducedMotion: true, canAnimate: true })).toBe(false)
    expect(shouldAnimateQueuedRoll({ enabled: true, reducedMotion: false, canAnimate: false })).toBe(false)
  })
})

describe('queued-roll：静态降级', () => {
  test('jsdom 没有 matchMedia：直出内容，不挂 wrapper、不留旧副本', () => {
    const view = render(<QueuedRoll contentKey="a" content={<span>A</span>} enabled />)
    expect(view.container.querySelector('.step-fold-roll')).toBeNull()
    expect(view.container.textContent).toBe('A')
    view.rerender(<QueuedRoll contentKey="b" content={<span>B</span>} enabled />)
    expect(view.container.querySelector('.step-fold-roll')).toBeNull()
    expect(view.container.textContent).toBe('B')
  })

  test('enabled=false：直出内容', () => {
    stubMatchMedia(false)
    const view = render(<QueuedRoll contentKey="a" content={<span>A</span>} enabled={false} />)
    view.rerender(<QueuedRoll contentKey="b" content={<span>B</span>} enabled={false} />)
    expect(view.container.querySelector('.step-fold-roll')).toBeNull()
    expect(view.container.textContent).toBe('B')
  })

  test('prefers-reduced-motion：直出内容', () => {
    stubMatchMedia(true)
    const view = render(<QueuedRoll contentKey="a" content={<span>A</span>} enabled />)
    view.rerender(<QueuedRoll contentKey="b" content={<span>B</span>} enabled />)
    expect(view.container.querySelector('.step-fold-roll')).toBeNull()
    expect(view.container.textContent).toBe('B')
  })
})

describe('queued-roll：翻滚与队列', () => {
  test('切 key：旧内容向上离开 300ms 后移除，新内容带进入标记；同 key 原地更新换字不换节点', () => {
    stubMatchMedia(false)
    vi.useFakeTimers()
    const view = render(<QueuedRoll contentKey="a" content={<span>A</span>} enabled />)
    const initial = view.container.querySelector('.step-fold-roll-item[data-roll-state="current"]')
    expect(initial?.textContent).toBe('A')
    // 首次渲染不播进入动画（对齐 ZCode 的 AnimatePresence initial={false}）
    expect(initial?.hasAttribute('data-roll-enter')).toBe(false)

    view.rerender(<QueuedRoll contentKey="b" content={<span>B</span>} enabled />)
    const leaving = view.container.querySelector('.step-fold-roll-item[data-roll-state="leaving"]')
    const current = view.container.querySelector('.step-fold-roll-item[data-roll-state="current"]')
    expect(leaving?.textContent).toBe('A')
    expect(leaving?.getAttribute('aria-hidden')).toBe('true')
    expect(leaving?.hasAttribute('data-roll-leave')).toBe(true)
    expect(current?.textContent).toBe('B')
    expect(current?.hasAttribute('data-roll-enter')).toBe(true)

    act(() => {
      vi.advanceTimersByTime(ROLL_TRANSITION_MS)
    })
    expect(view.container.querySelector('.step-fold-roll-item[data-roll-state="leaving"]')).toBeNull()
    expect(view.container.querySelector('.step-fold-roll-item[data-roll-state="current"]')?.textContent).toBe('B')

    // 同 key 更新：文本原地替换，节点不变，也不产生离开副本
    const before = view.container.querySelector('.step-fold-roll-item[data-roll-state="current"]')
    view.rerender(<QueuedRoll contentKey="b" content={<span>B2</span>} enabled />)
    const after = view.container.querySelector('.step-fold-roll-item[data-roll-state="current"]')
    expect(after).toBe(before)
    expect(after?.textContent).toBe('B2')
    expect(view.container.querySelector('.step-fold-roll-item[data-roll-state="leaving"]')).toBeNull()
  })

  test('队列最多两条待播：队满替换插队项，按 800ms 节奏逐条播，中间项被跳过', () => {
    stubMatchMedia(false)
    vi.useFakeTimers()
    const view = render(<QueuedRoll contentKey="a" content={<span>A</span>} enabled />)
    // 首次切到 B：开始 800ms 周期（此时仍在动画期）
    view.rerender(<QueuedRoll contentKey="b" content={<span>B</span>} enabled />)
    // 动画期内连续来 C / D / E：待播队列 = [C, E]（D 被 E 顶掉）
    view.rerender(<QueuedRoll contentKey="c" content={<span>C</span>} enabled />)
    view.rerender(<QueuedRoll contentKey="d" content={<span>D</span>} enabled />)
    view.rerender(<QueuedRoll contentKey="e" content={<span>E</span>} enabled />)
    const currentText = (): string =>
      view.container.querySelector('.step-fold-roll-item[data-roll-state="current"]')?.textContent ?? ''
    expect(currentText()).toBe('B')

    act(() => {
      vi.advanceTimersByTime(ROLL_TOTAL_MS - ROLL_TRANSITION_MS)
    })
    expect(currentText()).toBe('B')
    act(() => {
      vi.advanceTimersByTime(ROLL_TRANSITION_MS)
    })
    // B 周期到时（800ms）：播 C
    expect(currentText()).toBe('C')
    expect(view.container.textContent).not.toContain('D')
    act(() => {
      vi.advanceTimersByTime(ROLL_TOTAL_MS)
    })
    // C 周期到时：直接播 E，D 永远没上屏
    expect(currentText()).toBe('E')
    expect(view.container.textContent).not.toContain('D')
  })

  test('key 回退到当前显示项（A→B→C→B）：清空过期队列，不闪回 C', () => {
    stubMatchMedia(false)
    vi.useFakeTimers()
    const view = render(<QueuedRoll contentKey="a" content={<span>A</span>} enabled />)
    const currentText = (): string =>
      view.container.querySelector('.step-fold-roll-item[data-roll-state="current"]')?.textContent ?? ''
    view.rerender(<QueuedRoll contentKey="b" content={<span>B</span>} enabled />)
    view.rerender(<QueuedRoll contentKey="c" content={<span>C</span>} enabled />)
    view.rerender(<QueuedRoll contentKey="b" content={<span>B</span>} enabled />)
    expect(currentText()).toBe('B')
    act(() => {
      vi.advanceTimersByTime(ROLL_TOTAL_MS)
    })
    expect(currentText()).toBe('B')
    expect(view.container.textContent).not.toContain('C')
  })

  test('key 回退到上一帧显示项（A→B→C→A）：丢弃过期队列，只回到 A', () => {
    stubMatchMedia(false)
    vi.useFakeTimers()
    const view = render(<QueuedRoll contentKey="a" content={<span>A</span>} enabled />)
    const currentText = (): string =>
      view.container.querySelector('.step-fold-roll-item[data-roll-state="current"]')?.textContent ?? ''
    // A 已显示时切到 B：B 被 promote，上一帧显示项是 A，800ms 周期开始
    view.rerender(<QueuedRoll contentKey="b" content={<span>B</span>} enabled />)
    view.rerender(<QueuedRoll contentKey="c" content={<span>C</span>} enabled />)
    // 回到 A（上一帧显示项）：C 已过期，队列收敛成 [A]
    view.rerender(<QueuedRoll contentKey="a" content={<span>A</span>} enabled />)
    expect(currentText()).toBe('B')
    expect(view.container.textContent).not.toContain('C')
    act(() => {
      vi.advanceTimersByTime(ROLL_TOTAL_MS)
    })
    expect(currentText()).toBe('A')
    act(() => {
      vi.advanceTimersByTime(ROLL_TOTAL_MS * 2)
    })
    expect(currentText()).toBe('A')
    expect(view.container.textContent).not.toContain('C')
  })

  test('回退到已在队的 key（队列 [C, D] 时又来 C）：截掉它后面的过期项，D 不上屏', () => {
    stubMatchMedia(false)
    vi.useFakeTimers()
    const view = render(<QueuedRoll contentKey="a" content={<span>A</span>} enabled />)
    const currentText = (): string =>
      view.container.querySelector('.step-fold-roll-item[data-roll-state="current"]')?.textContent ?? ''
    view.rerender(<QueuedRoll contentKey="b" content={<span>B</span>} enabled />)
    view.rerender(<QueuedRoll contentKey="c" content={<span>C</span>} enabled />)
    view.rerender(<QueuedRoll contentKey="d" content={<span>D</span>} enabled />)
    view.rerender(<QueuedRoll contentKey="c" content={<span>C</span>} enabled />)
    act(() => {
      vi.advanceTimersByTime(ROLL_TOTAL_MS)
    })
    expect(currentText()).toBe('C')
    act(() => {
      vi.advanceTimersByTime(ROLL_TOTAL_MS * 2)
    })
    expect(currentText()).toBe('C')
    expect(view.container.textContent).not.toContain('D')
  })

  test('grow：按当前显示项挂 data-roll-grow（有详情撑满整行，无详情收缩）', () => {
    stubMatchMedia(false)
    const view = render(<QueuedRoll contentKey="a" content={<span>A</span>} enabled grow={false} />)
    const roll = (): Element | null => view.container.querySelector('.step-fold-roll')
    expect(roll()?.hasAttribute('data-roll-grow')).toBe(false)
    view.rerender(<QueuedRoll contentKey="a" content={<span>A</span>} enabled grow />)
    expect(roll()?.getAttribute('data-roll-grow')).toBe('1')
    view.rerender(<QueuedRoll contentKey="a" content={<span>A</span>} enabled grow={false} />)
    expect(roll()?.hasAttribute('data-roll-grow')).toBe(false)
  })
})

describe('step-group-row 接线：准备中 ↔ 正在切换时翻滚', () => {
  const groupOf = (over: Partial<StepGroup> = {}): StepGroup =>
    ({
      roundIndex: 0,
      seq: 0,
      startIndex: 0,
      endIndex: 1,
      size: 2,
      members: [0, 1],
      counts: [{ kind: 'read', count: 2 }],
      failures: 0,
      closed: false,
      running: 'read',
      runningDetail: '第一版',
      preparing: false,
      ...over,
    }) as StepGroup

  test('preparing true 后，旧标题离开副本与新标题并存 300ms', () => {
    stubMatchMedia(false)
    vi.useFakeTimers()
    const view = render(<StepGroupRow group={groupOf()} open={false} showDetail onToggle={vi.fn()} />)
    const labels = (): string[] =>
      [...view.container.querySelectorAll('.step-fold-label')].map((node) => node.textContent ?? '')
    expect(labels()).toEqual(['正在读取文件'])

    view.rerender(<StepGroupRow group={groupOf({ preparing: true })} open={false} showDetail onToggle={vi.fn()} />)
    // 150ms 最短保留到点后，实时标题才换成「准备读取文件」
    act(() => {
      vi.advanceTimersByTime(150)
    })
    expect(labels()).toContain('准备读取文件')
    expect(labels()).toContain('正在读取文件')
    act(() => {
      vi.advanceTimersByTime(ROLL_TRANSITION_MS)
    })
    expect(labels()).toEqual(['准备读取文件'])
  })

  test('组内真实回退序列（read|run → thinking → read|prep → read|run）：过期的「准备读取文件」不上屏', () => {
    stubMatchMedia(false)
    vi.useFakeTimers()
    const view = render(<StepGroupRow group={groupOf()} open={false} showDetail onToggle={vi.fn()} />)
    const labels = (): string[] =>
      [...view.container.querySelectorAll('.step-fold-label')].map((node) => node.textContent ?? '')
    // t=0: 正在读取文件；切到 thinking（组里没有运行中的工具）
    view.rerender(
      <StepGroupRow group={groupOf({ running: undefined })} open={false} showDetail onToggle={vi.fn()} />,
    )
    act(() => {
      vi.advanceTimersByTime(150)
    })
    expect(labels()).toContain('正在分析请求')
    // t=150: 第二个 read 工具准备中
    view.rerender(
      <StepGroupRow group={groupOf({ preparing: true })} open={false} showDetail onToggle={vi.fn()} />,
    )
    act(() => {
      vi.advanceTimersByTime(150)
    })
    expect(labels()).not.toContain('准备读取文件')
    // t=300: 第二个工具开跑，rollKey 回到 read|run（上一帧显示项）
    view.rerender(<StepGroupRow group={groupOf()} open={false} showDetail onToggle={vi.fn()} />)
    act(() => {
      vi.advanceTimersByTime(150)
    })
    // 当前显示仍是「正在分析请求」，准备读取文件已从队列里被截掉
    expect(labels()).toContain('正在分析请求')
    expect(labels()).not.toContain('准备读取文件')
    // thinking 的 800ms 周期到点后直接回到「正在读取文件」
    act(() => {
      vi.advanceTimersByTime(ROLL_TOTAL_MS)
    })
    expect(labels()).toEqual(['正在读取文件'])
    act(() => {
      vi.advanceTimersByTime(ROLL_TOTAL_MS * 2)
    })
    expect(labels()).toEqual(['正在读取文件'])
  })

  test('resetKey 变化（切会话复用座位）：清掉旧会话的离开副本与队列', () => {
    stubMatchMedia(false)
    vi.useFakeTimers()
    const view = render(
      <StepGroupRow group={groupOf()} resetKey="s1" open={false} showDetail onToggle={vi.fn()} />,
    )
    view.rerender(
      <StepGroupRow group={groupOf({ preparing: true })} resetKey="s1" open={false} showDetail onToggle={vi.fn()} />,
    )
    act(() => {
      vi.advanceTimersByTime(150)
    })
    expect(view.container.querySelectorAll('.step-fold-label')).toHaveLength(2)
    // 切到另一条会话的同号组：翻滚器按 resetKey 重挂，只剩当前标题
    view.rerender(
      <StepGroupRow group={groupOf({ preparing: true })} resetKey="s2" open={false} showDetail onToggle={vi.fn()} />,
    )
    expect(view.container.querySelectorAll('.step-fold-label')).toHaveLength(1)
    expect(view.container.querySelector('.step-fold-label')?.textContent).toBe('准备读取文件')
  })
})
