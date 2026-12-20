/**
 * 活动组与回合折叠测试：相邻活动聚合、顺序与非工具条目保持、回合切分、四档
 * processFold + 折叠时机 + 展开覆盖 + live 轮不折、摘要，以及 foldedReplies 下最终回复保留。
 *
 * @module dsc/packages/tui/app/activity-group.spec
 */
import { describe, expect, test } from 'vitest'
import type { ToolStatus, TranscriptEntry } from '@pneuma/runtime/contract.js'
import {
  collapseTurnSummary,
  flattenActivityGroups,
  flattenWithGroups,
  foldTurnView,
  isActivityGroup,
  shouldCollapseTurn,
  splitTurns,
  type ActivityGroup,
  type Turn,
  type TurnCollapseOptions,
} from './activity-group.js'

const user = (id: number, text = 'hi', extra: Partial<Extract<TranscriptEntry, { kind: 'user' }>> = {}): TranscriptEntry => ({
  kind: 'user',
  id,
  text,
  ...extra,
})

const reply = (
  id: number,
  text: string,
  extra: Partial<Extract<TranscriptEntry, { kind: 'text' }>> = {},
): TranscriptEntry => ({ kind: 'text', id, text, ...extra })

const tool = (
  id: number,
  status: ToolStatus = 'done',
  extra: { ts?: number; startedAt?: number; durationMs?: number } = {},
): TranscriptEntry => ({
  kind: 'tool',
  id,
  call: {
    callId: `call-${String(id)}`,
    name: 'bash',
    argsText: '{}',
    status,
    ...(extra.startedAt === undefined ? {} : { startedAt: extra.startedAt }),
    ...(extra.durationMs === undefined ? {} : { durationMs: extra.durationMs }),
  },
  ...(extra.ts === undefined ? {} : { ts: extra.ts }),
})

const thinking = (id: number, extra: { ts?: number; durationMs?: number } = {}): TranscriptEntry => ({
  kind: 'thinking',
  id,
  text: 'think',
  ...(extra.ts === undefined ? {} : { ts: extra.ts }),
  ...(extra.durationMs === undefined ? {} : { durationMs: extra.durationMs }),
})

const subagent = (
  id: number,
  state: 'working' | 'idle' | 'failed' | 'stopped',
  extra: { ts?: number; startedAt?: number; finishedAt?: number } = {},
): TranscriptEntry => ({
  kind: 'subagent',
  id,
  sub: {
    name: `agent-${String(id)}`,
    role: 'worker',
    task: 'do it',
    state,
    rounds: 1,
    toolCalls: 0,
    ...(extra.startedAt === undefined ? {} : { startedAt: extra.startedAt }),
    ...(extra.finishedAt === undefined ? {} : { finishedAt: extra.finishedAt }),
  },
  ...(extra.ts === undefined ? {} : { ts: extra.ts }),
})

const system = (id: number, text = 'note', ts?: number): TranscriptEntry => ({
  kind: 'system',
  id,
  text,
  ...(ts === undefined ? {} : { ts }),
})

const turnEnd = (
  id: number,
  reason: 'completed' | 'aborted' | 'error' = 'completed',
): TranscriptEntry => ({ kind: 'turn-end', id, reason })

/** 手工造一轮（绕开 splitTurns 的字段计算，方便测策略边界）。 */
const makeTurn = (entries: TranscriptEntry[], extra: Partial<Turn> = {}): Turn => {
  let finalReply: Extract<TranscriptEntry, { kind: 'text' }> | undefined
  let endReason: Turn['endReason']
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!
    if (finalReply === undefined && entry.kind === 'text' && entry.process !== true) finalReply = entry
    if (endReason === undefined && entry.kind === 'turn-end') endReason = entry.reason
    if (finalReply !== undefined && endReason !== undefined) break
  }
  return {
    index: 0,
    startIndex: 0,
    endIndex: entries.length - 1,
    entries,
    leading: false,
    live: false,
    latest: true,
    ...(finalReply === undefined ? {} : { finalReply }),
    ...(endReason === undefined ? {} : { endReason }),
    ...extra,
  }
}

describe('① flattenWithGroups 活动组聚合', () => {
  test('相邻 tool/thinking/subagent 成组，其它条目原位保留且顺序不变', () => {
    const entries = [
      user(1),
      tool(2),
      thinking(3),
      reply(4, '中间回复'),
      tool(5),
      subagent(6, 'working'),
      system(7),
    ]
    const items = flattenWithGroups(entries)

    expect(items).toHaveLength(5)
    expect(items[0]).toBe(entries[0])
    const first = items[1]
    expect(isActivityGroup(first)).toBe(true)
    if (isActivityGroup(first)) {
      expect(first.kind).toBe('activity')
      expect(first.id).toBe('activity-2')
      expect(first.entries.map((entry) => entry.id)).toEqual([2, 3])
      expect(first.status).toBe('done')
    }
    expect(items[2]).toBe(entries[3])
    const second = items[3]
    expect(isActivityGroup(second)).toBe(true)
    if (isActivityGroup(second)) {
      expect(second.entries.map((entry) => entry.id)).toEqual([5, 6])
      expect(second.status).toBe('running')
    }
    expect(items[4]).toBe(entries[6])

    // 逆操作还原原始条目顺序，非工具条目一个不少。
    const restored = flattenActivityGroups(items)
    expect(restored).toEqual(entries)
    expect(restored.map((entry) => entry.id)).toEqual([1, 2, 3, 4, 5, 6, 7])
  })

  test('组状态聚合：running > failed > aborted > done；running 组没有 endedAt', () => {
    const runningGroup = flattenWithGroups([
      tool(1, 'done', { ts: 10 }),
      tool(2, 'running', { ts: 20 }),
      thinking(3, { ts: 30 }),
    ])[0] as ActivityGroup
    expect(runningGroup.status).toBe('running')
    expect(runningGroup.endedAt).toBeNull()

    const failedGroup = flattenWithGroups([
      tool(1, 'done', { ts: 10 }),
      tool(2, 'failed', { ts: 20 }),
    ])[0] as ActivityGroup
    expect(failedGroup.status).toBe('failed')
    expect(failedGroup.startedAt).toBe(10)
    expect(failedGroup.endedAt).toBe(20)

    const abortedGroup = flattenWithGroups([
      tool(1, 'rejected', { ts: 10 }),
      tool(2, 'aborted', { ts: 20 }),
    ])[0] as ActivityGroup
    expect(abortedGroup.status).toBe('aborted')

    const subFailed = flattenWithGroups([subagent(1, 'failed')])[0] as ActivityGroup
    expect(subFailed.status).toBe('failed')
    const subStopped = flattenWithGroups([subagent(1, 'stopped')])[0] as ActivityGroup
    expect(subStopped.status).toBe('aborted')
  })

  test('时间戳聚合：工具优先用 startedAt / durationMs，思考用 durationMs 反推开始', () => {
    const group = flattenWithGroups([
      tool(1, 'done', { startedAt: 100, durationMs: 50, ts: 160 }),
      thinking(2, { durationMs: 40, ts: 120 }),
    ])[0] as ActivityGroup
    expect(group.startedAt).toBe(80)
    expect(group.endedAt).toBe(160)
  })

  test('minGroupSize 控制立组门槛；单条活动默认也成组；组 id 重复时补后缀', () => {
    const entries = [user(1), tool(2), reply(3, 'x'), tool(4), thinking(5)]
    const threshold = flattenWithGroups(entries, { minGroupSize: 2 })
    expect(threshold[1]).toBe(entries[1])
    expect(isActivityGroup(threshold[2])).toBe(false)
    expect(isActivityGroup(threshold[3])).toBe(true)

    const singleDefault = flattenWithGroups([tool(1)])
    expect(isActivityGroup(singleDefault[0])).toBe(true)

    // 同一份条目表里 id 冲突（手造数据）也不产生重复组 id。
    const duplicateIds = flattenWithGroups([tool(1), reply(2, 'x'), tool(1)])
    const ids = duplicateIds.filter(isActivityGroup).map((group) => group.id)
    expect(new Set(ids).size).toBe(2)
  })
})

describe('② splitTurns 回合切分', () => {
  test('人类 user 开新轮，steering / internal 并进当前轮；记录 live / endReason / finalReply', () => {
    const entries = [
      user(1, '第一轮'),
      thinking(2),
      user(3, '插话', { steering: true }),
      tool(4),
      user(5, '状态更新', { internal: true }),
      reply(6, '第一轮回答'),
      turnEnd(7, 'completed'),
      user(8, '第二轮'),
      reply(-9, '流式中'),
    ]
    const turns = splitTurns(entries)
    expect(turns).toHaveLength(2)
    expect(turns[0]?.user?.id).toBe(1)
    expect(turns[0]?.entries.map((entry) => entry.id)).toEqual([1, 2, 3, 4, 5, 6, 7])
    expect(turns[0]?.startIndex).toBe(0)
    expect(turns[0]?.endIndex).toBe(6)
    expect(turns[0]?.latest).toBe(false)
    expect(turns[0]?.live).toBe(false)
    expect(turns[0]?.endReason).toBe('completed')
    expect(turns[0]?.finalReply?.id).toBe(6)

    expect(turns[1]?.user?.id).toBe(8)
    expect(turns[1]?.entries.map((entry) => entry.id)).toEqual([8, -9])
    expect(turns[1]?.latest).toBe(true)
    expect(turns[1]?.live).toBe(true)
    expect(turns[1]?.finalReply?.id).toBe(-9)
  })

  test('第一条用户消息之前的条目收成 leading 轮；空表返回空数组', () => {
    expect(splitTurns([])).toEqual([])
    const entries = [system(1), user(2), reply(3, 'ok'), turnEnd(4, 'error')]
    const turns = splitTurns(entries)
    expect(turns).toHaveLength(2)
    expect(turns[0]).toMatchObject({ leading: true, index: 0, latest: false })
    expect(turns[0]?.user).toBeUndefined()
    expect(turns[0]?.entries.map((entry) => entry.id)).toEqual([1])
    expect(turns[1]).toMatchObject({ leading: false, index: 1, latest: true })
    expect(turns[1]?.user?.id).toBe(2)
    expect(turns[1]?.endReason).toBe('error')
  })

  test('没有人类 user 时全部归入 leading 轮', () => {
    const turns = splitTurns([system(1), tool(2)])
    expect(turns).toHaveLength(1)
    expect(turns[0]?.leading).toBe(true)
    expect(turns[0]?.latest).toBe(true)
  })
})

describe('③ shouldCollapseTurn 档位 / 时机 / 覆盖', () => {
  const completeTurn = makeTurn([
    user(1),
    tool(2, 'done'),
    reply(3, 'done'),
    turnEnd(4, 'completed'),
  ])
  const base: TurnCollapseOptions = {
    processFold: 'standard',
    collapseTiming: 'completion',
    foldedReplies: 'final',
    turnState: 'idle',
  }

  test('compact / standard / detailed 完成轮收起，verbose 永不收起', () => {
    expect(shouldCollapseTurn(completeTurn, { ...base, processFold: 'compact' })).toBe(true)
    expect(shouldCollapseTurn(completeTurn, { ...base, processFold: 'standard' })).toBe(true)
    expect(shouldCollapseTurn(completeTurn, { ...base, processFold: 'detailed' })).toBe(true)
    expect(shouldCollapseTurn(completeTurn, { ...base, processFold: 'verbose' })).toBe(false)
  })

  test('live 轮不折：turn.live 或最新一轮 turnState 活跃；历史轮在别人跑动时仍可折', () => {
    const liveTurn = makeTurn([user(1), tool(2, 'running')], { live: true, latest: true })
    expect(shouldCollapseTurn(liveTurn, base)).toBe(false)
    expect(shouldCollapseTurn(liveTurn, { ...base, processFold: 'verbose' })).toBe(false)

    const latest = splitTurns([user(1), tool(2), reply(3, 'ok'), turnEnd(4)])[0]!
    expect(shouldCollapseTurn(latest, { ...base, turnState: 'working' })).toBe(false)
    expect(shouldCollapseTurn(latest, { ...base, turnState: 'thinking' })).toBe(false)
    expect(shouldCollapseTurn(latest, { ...base, turnState: 'awaiting-approval' })).toBe(false)
    expect(shouldCollapseTurn(latest, { ...base, turnState: 'idle' })).toBe(true)

    // 第二轮的会话里，第一轮是历史轮：当前在跑也能收起。
    const twoTurns = splitTurns([user(1), tool(2), reply(3, 'a'), turnEnd(4), user(5), tool(6)])
    expect(shouldCollapseTurn(twoTurns[0]!, { ...base, turnState: 'working' })).toBe(true)
    expect(shouldCollapseTurn(twoTurns[1]!, { ...base, turnState: 'working' })).toBe(false)
  })

  test('collapseTiming next-input：最新一轮完成也先摊着，等有下一轮才折', () => {
    const latest = makeTurn([user(1), tool(2), reply(3, 'ok')], { latest: true })
    expect(
      shouldCollapseTurn(latest, { ...base, collapseTiming: 'next-input', turnState: 'idle' }),
    ).toBe(false)
    const historical = makeTurn([user(1), tool(2), reply(3, 'ok')], { latest: false })
    expect(
      shouldCollapseTurn(historical, { ...base, collapseTiming: 'next-input', turnState: 'idle' }),
    ).toBe(true)
    // 新回合还在跑时，上一轮历史轮该折。
    expect(
      shouldCollapseTurn(historical, { ...base, collapseTiming: 'next-input', turnState: 'working' }),
    ).toBe(true)
  })

  test('collapsedAt 有值表示已折叠，即使 next-input 最新轮也保持折叠；null 表示无记录', () => {
    const latest = makeTurn([user(1), tool(2), reply(3, 'ok')], { latest: true })
    expect(
      shouldCollapseTurn(latest, {
        ...base,
        collapseTiming: 'next-input',
        collapsedAt: 1234,
      }),
    ).toBe(true)
    expect(
      shouldCollapseTurn(latest, {
        ...base,
        collapseTiming: 'next-input',
        collapsedAt: null,
      }),
    ).toBe(false)
    // 直播中的轮即使有 collapsedAt 也不折（跑动中必须摊开）。
    const live = makeTurn([user(1), tool(2, 'running')], { live: true, latest: true })
    expect(shouldCollapseTurn(live, { ...base, collapsedAt: 1234 })).toBe(false)
  })

  test('已展开覆盖优先：options.expanded / isExpanded / turn.expanded 强制不折', () => {
    expect(shouldCollapseTurn(completeTurn, { ...base, expanded: true })).toBe(false)
    expect(shouldCollapseTurn(completeTurn, { ...base, isExpanded: true })).toBe(false)
    const expandedTurn = makeTurn(completeTurn.entries, { expanded: true })
    expect(shouldCollapseTurn(expandedTurn, base)).toBe(false)
    // 展开覆盖也压过 collapsedAt。
    expect(shouldCollapseTurn(expandedTurn, { ...base, collapsedAt: 99 })).toBe(false)
  })

  test('leading 轮不折；缺省字段按 standard / completion / idle 处理', () => {
    const leading = makeTurn([system(1)], { leading: true, latest: false })
    expect(shouldCollapseTurn(leading, base)).toBe(false)
    expect(shouldCollapseTurn(completeTurn)).toBe(true)
    expect(shouldCollapseTurn(completeTurn, { processFold: 'verbose' })).toBe(false)
  })
})

describe('④ collapseTurnSummary 与 foldTurnView', () => {
  test('摘要统计工具数、耗时与状态', () => {
    const entries = [
      user(1, 'go', { ts: 1000 }),
      tool(2, 'done', { startedAt: 1100, durationMs: 200, ts: 1300 }),
      tool(3, 'done', { ts: 1400 }),
      reply(4, 'finish', { ts: 1500 }),
      turnEnd(5, 'completed'),
    ]
    const turn = makeTurn(entries, { latest: true })
    expect(collapseTurnSummary(turn, { turnState: 'idle' })).toEqual({
      toolCount: 2,
      durationMs: 500,
      status: 'done',
    })
    expect(collapseTurnSummary(turn, { turnState: 'working' })).toEqual({
      toolCount: 2,
      durationMs: 500,
      status: 'running',
    })

    const failed = makeTurn([
      user(1, 'go', { ts: 10 }),
      tool(2, 'failed'),
      turnEnd(3, 'completed'),
    ])
    expect(collapseTurnSummary(failed).status).toBe('failed')
    const aborted = makeTurn([user(1, 'go', { ts: 10 }), turnEnd(2, 'aborted')])
    expect(collapseTurnSummary(aborted).status).toBe('aborted')
    const errored = makeTurn([user(1, 'go', { ts: 10 }), turnEnd(2, 'error')], {
      endReason: 'error',
    })
    expect(collapseTurnSummary(errored).status).toBe('failed')
    expect(collapseTurnSummary(makeTurn([user(1, 'go')])).durationMs).toBeNull()
  })

  test('foldedReplies=final 收起后只留最终回答与用户/非过程条目；all 保留全部回复', () => {
    const entries = [
      user(1, '问题'),
      thinking(2),
      reply(3, '过程前言', { process: true }),
      reply(4, '阶段回复'),
      tool(5, 'done'),
      system(6, '系统提示'),
      reply(7, '最终回答'),
      turnEnd(8, 'completed'),
    ]
    const turn = makeTurn(entries)

    const finalView = foldTurnView(turn, {
      processFold: 'standard',
      collapseTiming: 'completion',
      foldedReplies: 'final',
      turnState: 'idle',
    })
    expect(finalView.collapsed).toBe(true)
    expect(finalView.summary.toolCount).toBe(1)
    expect(finalView.visibleEntries.map((entry) => entry.id)).toEqual([1, 6, 7, 8])
    expect(finalView.hiddenEntries.map((entry) => entry.id)).toEqual([2, 3, 4, 5])
    // 最终回答永远保留。
    expect(finalView.visibleEntries).toContain(turn.finalReply)

    const allView = foldTurnView(turn, {
      processFold: 'standard',
      collapseTiming: 'completion',
      foldedReplies: 'all',
      turnState: 'idle',
    })
    expect(allView.collapsed).toBe(true)
    expect(allView.visibleEntries.map((entry) => entry.id)).toEqual([1, 4, 6, 7, 8])
    // 过程正文（process: true）在 all 档也跟过程一起收起；思考/工具仍隐藏。
    expect(allView.hiddenEntries.map((entry) => entry.id)).toEqual([2, 3, 5])
    expect(turn.finalReply?.id).toBe(7)
  })

  test('verbose / 已展开 / live 轮：不收起，全部条目可见、隐藏为空', () => {
    const entries = [user(1), tool(2), reply(3, '中间'), reply(4, '最终')]
    const turn = makeTurn(entries)
    const verboseView = foldTurnView(turn, { processFold: 'verbose', turnState: 'idle' })
    expect(verboseView.collapsed).toBe(false)
    expect(verboseView.visibleEntries).toEqual(entries)
    expect(verboseView.hiddenEntries).toEqual([])

    const expandedView = foldTurnView(turn, {
      processFold: 'standard',
      turnState: 'idle',
      expanded: true,
    })
    expect(expandedView.collapsed).toBe(false)
    expect(expandedView.visibleEntries).toEqual(entries)

    const liveView = foldTurnView(turn, {
      processFold: 'standard',
      turnState: 'working',
    })
    expect(liveView.collapsed).toBe(false)
    expect(liveView.hiddenEntries).toEqual([])
  })

  test('foldTurnView 在 turn.finalReply 缺失时也能从条目里认出最终回答', () => {
    const entries = [user(1), reply(2, '中间'), tool(3), reply(4, '最后')]
    const turn = makeTurn(entries)
    delete turn.finalReply
    expect(turn.finalReply).toBeUndefined()
    const view = foldTurnView(turn, {
      processFold: 'standard',
      foldedReplies: 'final',
      turnState: 'idle',
    })
    expect(view.visibleEntries.map((entry) => entry.id)).toEqual([1, 4])
    expect(view.hiddenEntries.map((entry) => entry.id)).toEqual([2, 3])
  })
})
