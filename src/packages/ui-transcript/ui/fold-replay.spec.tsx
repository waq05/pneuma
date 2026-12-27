/**
 * 折叠存档在「重放 / 重开 / 编辑重发」后的行为（F-45，ui 层真渲染）。
 *
 * 钉三件事：
 *   1. 同会话压缩后重开（宿主 clear + 从 0 重放、轮号前移）：旧存档按 `${sessionId}:` 前缀
 *      清干净，新的第 2 轮思考行按默认收起，不继承旧轮的展开态；
 *   2. 切到另一条会话（dsc/session-open 重开）：清掉目标会话自己的旧存档；
 *   3. 编辑重发：keep..当前最大轮的逐轮键清掉，新长出来的第 2 轮默认收起。
 *
 * @module dsc-ui-transcript/ui/fold-replay.spec
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import { useContext, type ComponentType, type ReactNode } from 'react'
import { RuntimeProvider, type HostChannel } from '@dsc/ui-runtime'
import type { HostSnapshot, SlotRenderApi, TranscriptEntry, UiPluginApi } from '@dsc/ui'
import { clearFoldPrefix, readFold, writeFold } from './fold-state.js'
import { FlowActionsContext, TRANSCRIPT_NODE_SLOT, type FlowActions, type TranscriptChildSlot } from './shared.js'
import plugin from './ui.js'

// ── 插件装载与渲染替身（同 w14-flow-edges） ────────────────────────────────────

interface FlowProps {
  renderSlot: SlotRenderApi<TranscriptChildSlot>['renderSlot']
}

function applyPlugin(): ComponentType<FlowProps> {
  const registered: Array<{ slot: string; component: unknown }> = []
  const fakeUi = {
    slots: {
      register: (slot: string, _options: unknown, component: unknown): void => {
        registered.push({ slot, component })
      },
      declare: (): void => undefined,
      registerFactory: (): void => undefined,
    },
    provide: (): void => undefined,
    consume: (): undefined => undefined,
  } as unknown as UiPluginApi
  plugin.apply(fakeUi)
  const found = registered.find((item) => item.slot === 'shell.main')
  if (found === undefined) throw new Error('transcript 插件没有把流组件注册进 shell.main')
  return found.component as ComponentType<FlowProps>
}

const TranscriptFlow = applyPlugin()

let flowActions: FlowActions | null = null

function ActionsProbe(): null {
  flowActions = useContext(FlowActionsContext)
  return null
}

const renderSlot = ((slot: TranscriptChildSlot, _owner: unknown, fallback?: ReactNode): ReactNode => (
  <>
    {fallback}
    {slot === TRANSCRIPT_NODE_SLOT ? <ActionsProbe /> : null}
  </>
)) as unknown as SlotRenderApi<TranscriptChildSlot>['renderSlot']

interface ChannelHarness extends HostChannel {
  set(next: HostSnapshot): void
}

function makeChannel(initial: HostSnapshot): ChannelHarness {
  let snapshot = initial
  const listeners = new Set<() => void>()
  const invoke = ((method: string, _args: readonly unknown[] = []): Promise<unknown> => {
    if (method === 'getUiPrefs') return Promise.resolve({})
    if (method === 'rewindSession') return Promise.resolve({ ok: true })
    if (method === 'submit' || method === 'refreshSessions' || method === 'openSession') return Promise.resolve(null)
    return Promise.reject(new Error(`测试不触发 ${method}`))
  }) as unknown as HostChannel['invoke']
  return {
    getSnapshot: () => snapshot,
    getHello: () => null,
    getStatus: () => 'open',
    getHostError: () => null,
    getPluginsFrame: () => null,
    onPlugins: () => () => undefined,
    onAsk: () => () => undefined,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    invoke,
    reconnect: () => undefined,
    close: () => undefined,
    set(next: HostSnapshot) {
      snapshot = next
      for (const listener of [...listeners]) listener()
    },
  }
}

let seq = 0
const userOf = (text: string): TranscriptEntry =>
  ({ kind: 'user', id: (seq += 1), text, ts: seq }) as TranscriptEntry
const thinkOf = (text: string): TranscriptEntry => ({ kind: 'thinking', id: (seq += 1), text, ts: seq }) as TranscriptEntry
const textOf = (text: string): TranscriptEntry => ({ kind: 'text', id: (seq += 1), text, ts: seq }) as TranscriptEntry
const roundOf = (question: string, thinking: string, answer: string): TranscriptEntry[] => [
  userOf(question),
  thinkOf(thinking),
  textOf(answer),
]

interface SnapshotOver {
  sessionPath?: string
  sessionId?: string
  turnState?: string
}

function snapshotOf(entries: TranscriptEntry[], over: SnapshotOver = {}): HostSnapshot {
  return {
    entries,
    liveEntries: [],
    status: {
      cwd: 'D:/demo',
      sessionPath: over.sessionPath ?? 'D:/demo/demo-session.jsonl',
      sessionId: over.sessionId ?? 'uuid-1',
      turnState: over.turnState ?? 'idle',
    },
  } as unknown as HostSnapshot
}

async function flush(times = 4): Promise<void> {
  await act(async () => {
    for (let index = 0; index < times; index += 1) await Promise.resolve()
  })
}

const thinkExpanded = (container: HTMLElement): string[] =>
  [...container.querySelectorAll('.think-head')].map((head) => head.getAttribute('aria-expanded') ?? '')

beforeEach(() => {
  flowActions = null
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    },
  )
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
  clearFoldPrefix(['uuid-1:', 'uuid-2:'])
})

describe('压缩后重开不串轮（F-45）', () => {
  test('同会话重放（轮号前移）：旧展开态整份清掉，新第 2 轮默认收起', async () => {
    const oldEntries = [
      ...roundOf('第一问', '第一轮思考', '第一答'),
      ...roundOf('第二问', '第二轮思考', '第二答'),
      ...roundOf('第三问', '第三轮思考', '第三答'),
    ]
    // 旧轮 1 / 轮 2 的整轮、思考行、阶段组都手动展开过。
    for (const key of [
      'uuid-1:turn:1', 'uuid-1:turn:2',
      'uuid-1:r1:thinking:0', 'uuid-1:r2:thinking:0',
      'uuid-1:step:r1:thinking:0', 'uuid-1:step:r2:thinking:0',
    ]) {
      writeFold(key, true)
    }
    const channel = makeChannel(snapshotOf(oldEntries))
    const view = render(
      <RuntimeProvider channel={channel}>
        <TranscriptFlow renderSlot={renderSlot} />
      </RuntimeProvider>,
    )
    await flush()
    // 挂载时旧存档生效（上两轮思考是展开的）。
    expect(thinkExpanded(view.container).filter((state) => state === 'true')).toHaveLength(2)

    // 宿主压缩后重开：历史换成「摘要 + 末尾一轮」，原第 3 轮变成第 1 轮，ID 从 1 重发。
    const replayed = [
      userOf('[历史摘要] 之前聊过的内容'),
      userOf('第三问'),
      thinkOf('第三轮思考'),
      textOf('第三答'),
    ].map((entry, index): TranscriptEntry => ({ ...entry, id: index + 1 }) as TranscriptEntry)
    act(() => channel.set(snapshotOf(replayed)))
    await flush()

    // 整条会话的旧键清空（含被移到新轮号上的旧键）。
    for (const key of [
      'uuid-1:turn:1', 'uuid-1:turn:2',
      'uuid-1:r1:thinking:0', 'uuid-1:r2:thinking:0',
      'uuid-1:step:r1:thinking:0', 'uuid-1:step:r2:thinking:0',
    ]) {
      expect(readFold(key, false), `${key} 应已清`).toBe(false)
    }
    // 新重放出来的思考行默认收起（不继承旧 r1 的展开态）。
    expect(thinkExpanded(view.container)).toEqual(['false'])
    const fold = view.container.querySelector('.turn-fold') as HTMLElement | null
    expect(fold).not.toBeNull()
    expect(fold?.hasAttribute('data-open')).toBe(false)
    expect(view.container.querySelector('[data-turn-manual="1"]')).toBeNull()
  })

  test('切到另一条会话（重开）：目标会话自己上次留下的旧存档按会话前缀清掉', async () => {
    for (const key of ['uuid-2:turn:0', 'uuid-2:r0:thinking:0', 'uuid-2:step:r0:thinking:0']) {
      writeFold(key, true)
    }
    const channel = makeChannel(snapshotOf(roundOf('A 的题面', 'A 的思考', 'A 的答')))
    const view = render(
      <RuntimeProvider channel={channel}>
        <TranscriptFlow renderSlot={renderSlot} />
      </RuntimeProvider>,
    )
    await flush()
    // 切到 B：旧存档里 B 的 r0 思考是展开的，但重开应当把它清掉。
    act(() =>
      channel.set(
        snapshotOf(roundOf('B 的题面', 'B 的思考', 'B 的答'), {
          sessionPath: 'D:/demo/other.jsonl',
          sessionId: 'uuid-2',
        }),
      ),
    )
    await flush()
    for (const key of ['uuid-2:turn:0', 'uuid-2:r0:thinking:0', 'uuid-2:step:r0:thinking:0']) {
      expect(readFold(key, false), `${key} 应已清`).toBe(false)
    }
    expect(thinkExpanded(view.container)).toEqual(['false'])
  })
})

describe('编辑重发后新第 2 轮默认收起（F-45）', () => {
  test('清掉 keep..最大轮的键，新长出来的第 2 轮思考行按默认收起挂载', async () => {
    const initialEntries = [
      ...roundOf('第一问', '第一轮思考', '第一答'),
      ...roundOf('第二问，我要改这句', '第二轮思考', '第二答'),
      ...roundOf('第三问', '第三轮思考', '第三答'),
    ]
    for (const key of [
      'uuid-1:turn:2',
      'uuid-1:r2:thinking:0',
      'uuid-1:step:r2:thinking:0',
    ]) {
      writeFold(key, true)
    }
    const channel = makeChannel(snapshotOf(initialEntries))
    const view = render(
      <RuntimeProvider channel={channel}>
        <TranscriptFlow renderSlot={renderSlot} />
      </RuntimeProvider>,
    )
    await flush()
    expect(thinkExpanded(view.container).filter((state) => state === 'true')).toHaveLength(1)

    const actions = flowActions as FlowActions | null
    if (actions === null) throw new Error('没拿到动作表')
    // 编辑第二条用户消息（keep = 1）：作废 round 1 及之后的回答。
    act(() => {
      actions.editAndResend(initialEntries[3] as Extract<TranscriptEntry, { kind: 'user' }>, '改过的话')
    })
    await flush(6)
    // 被作废的轮键已清（round 1 与 round 2 都清；编辑重发后新答还是同号轮）。
    expect(readFold('uuid-1:turn:2', false)).toBe(false)
    expect(readFold('uuid-1:r2:thinking:0', false)).toBe(false)
    expect(readFold('uuid-1:step:r2:thinking:0', false)).toBe(false)

    // 宿主按截断后的历史重放 + 新回答长成新的 3 轮；ID 从 1 重发。
    const nextEntries = [
      ...roundOf('第一问', '第一轮思考', '第一答'),
      ...roundOf('改过的话', '第二轮新的思考', '第二答'),
      ...roundOf('第三问', '第三轮新的思考', '第三答'),
    ].map((entry, index): TranscriptEntry => ({ ...entry, id: index + 1 }) as TranscriptEntry)
    act(() => channel.set(snapshotOf(nextEntries)))
    await flush()
    // 新第 2、第 3 轮的思考行全部默认收起，不会继承旧存档的展开态。
    expect(thinkExpanded(view.container)).toEqual(['false', 'false', 'false'])
    expect(view.container.querySelector('[data-turn-manual="1"]')).toBeNull()
  })
})
