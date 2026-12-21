/**
 * `/agents` 名单的分组 / 过滤 / 窗口切片纯函数测试。
 *
 * 覆盖：当前会话全列、其他会话只列在跑的队友、工作状态的后台会话本地化与去重、
 * 跨重启残留的 stopped/idle 队友不再铺满名单；以及显示行窗口跟随选中项。
 *
 * @module dsc/packages/tui/app/agents-overlay.spec
 */
import { describe, expect, test } from 'vitest'
import type { SessionSummary, TeammateView } from '@pneuma/runtime/contract.js'
import {
  agentDisplayWindow,
  buildAgentDisplayRows,
  buildAgentRows,
} from './AgentsOverlay.js'

function mate(overrides: Partial<TeammateView> & { name: string }): TeammateView {
  return {
    role: 'explorer',
    state: 'working',
    task: '读代码',
    file: `/s/${overrides.name}.jsonl`,
    parent: 'lead',
    depth: 1,
    rounds: 1,
    startedAt: 1,
    ...overrides,
  }
}

const session = (id: string, title: string): SessionSummary => ({
  id,
  cwd: '/w',
  createdAt: 1,
  updatedAt: 2,
  title,
})

describe('buildAgentRows：按会话过滤、分组、去重', () => {
  const sessions = [
    session('/s/cur-uuid.jsonl', '当前标题'),
    session('/s/other-uuid.jsonl', '别的会话'),
    session('/s/bg-uuid.jsonl', '后台会话标题'),
  ]
  const teammates = [
    mate({ name: 'cur-working', sessionId: 'cur-uuid', state: 'working' }),
    mate({ name: 'cur-stopped', sessionId: 'cur-uuid', state: 'stopped' }),
    mate({ name: 'other-working', sessionId: 'other-uuid', file: '/s/other-t.jsonl' }),
    mate({ name: 'other-stopped', sessionId: 'other-uuid', state: 'stopped' }),
    mate({ name: 'old-working', state: 'working' }), // 老名册没有 sessionId
    mate({ name: 'old-stopped', state: 'stopped' }),
  ]
  const states = {
    '/s/other-t.jsonl': 'working', // 与队友行同文件：必须去重
    '/s/bg-uuid.jsonl': 'awaiting-approval',
    '/s/finished.jsonl': 'just-finished', // 非运行态不进总览
    '/s/cur-uuid.jsonl': 'working', // 当前会话自身不当后台行
  } as const
  const rows = buildAgentRows(teammates, states, {
    currentSessionId: 'cur-uuid',
    currentSessionPath: '/s/cur-uuid.jsonl',
    currentSessionTitle: '当前标题',
    sessions,
  })

  test('当前会话全列并置顶；其他会话只留 working；老记录按未标记来源', () => {
    expect(rows.map((row) => row.key)).toEqual([
      'cur-working',
      'cur-stopped',
      'other-working',
      'old-working',
      '/s/bg-uuid.jsonl',
    ])
    expect(rows[0]).toMatchObject({
      sessionKey: '__current__',
      sessionLabel: '当前会话 · 当前标题',
    })
    expect(rows[1]).toMatchObject({ sessionKey: '__current__', stateText: '已停止' })
    expect(rows[2]).toMatchObject({
      sessionKey: '/s/other-uuid.jsonl',
      sessionLabel: '会话 · 别的会话',
    })
    expect(rows[3]).toMatchObject({
      sessionKey: '__unknown__',
      sessionLabel: '其他会话（未标记来源）',
    })
  })

  test('后台会话只留 working / awaiting-approval，状态词本地化，不重复队友文件', () => {
    expect(rows.some((row) => row.key === '/s/other-t.jsonl')).toBe(false)
    expect(rows.some((row) => row.key === '/s/finished.jsonl')).toBe(false)
    expect(rows.some((row) => row.key === '/s/cur-uuid.jsonl')).toBe(false)
    const bg = rows.find((row) => row.key === '/s/bg-uuid.jsonl')
    expect(bg).toMatchObject({
      kind: 'session',
      title: '后台会话标题',
      stateText: '等待审批',
      detail: '后台会话 · 等待审批',
      sessionLabel: '会话 · 后台会话标题',
    })
  })
})

describe('buildAgentDisplayRows / agentDisplayWindow：分组标题与窗口', () => {
  const rows = [
    { ...mate({ name: 'a', sessionId: 'cur' }), kind: 'teammate' as const, key: 'a', title: 'a（explorer）', detail: '任务', stateText: '工作中', stateColor: undefined, sessionKey: '__current__', sessionLabel: '当前会话' },
    { ...mate({ name: 'b', sessionId: 'cur' }), kind: 'teammate' as const, key: 'b', title: 'b（explorer）', detail: '任务', stateText: '已停止', stateColor: undefined, sessionKey: '__current__', sessionLabel: '当前会话' },
    { ...mate({ name: 'c', sessionId: 'x' }), kind: 'teammate' as const, key: 'c', title: 'c（explorer）', detail: '任务', stateText: '工作中', stateColor: undefined, sessionKey: '/s/x.jsonl', sessionLabel: '会话 · X' },
  ]

  test('分组标题只插在分组首行之前，且不参与选中下标', () => {
    const display = buildAgentDisplayRows(rows)
    expect(display.map((entry) => (entry.kind === 'section' ? `#${entry.label}` : entry.row.key))).toEqual([
      '#当前会话',
      'a',
      'b',
      '#会话 · X',
      'c',
    ])
    expect(display.filter((entry) => entry.kind === 'item').map((entry) => (entry.kind === 'item' ? entry.index : -1))).toEqual([0, 1, 2])
  })

  test('窗口跟随选中项；选中最后一行时窗口回到底部，提示前后还有内容', () => {
    const display = buildAgentDisplayRows([...rows, ...rows, ...rows]) // 12 个显示行
    const window = agentDisplayWindow(display, 2, 3)
    expect(window.rows.length).toBe(3)
    expect(window.hasBefore || window.hasAfter).toBe(true)
    const visible = window.rows.find((entry) => entry.kind === 'item' && entry.index === 2)
    expect(visible, '选中项必须在可见窗口内').toBeDefined()

    const lastIndex = rows.length * 3 - 1
    const tail = agentDisplayWindow(buildAgentDisplayRows([...rows, ...rows, ...rows]), lastIndex, 4)
    expect(tail.rows.some((entry) => entry.kind === 'item' && entry.index === lastIndex)).toBe(true)
    expect(tail.hasAfter).toBe(false)
  })

  test('行数不足视口时全量显示，不出现窗口指示', () => {
    const display = buildAgentDisplayRows(rows)
    const window = agentDisplayWindow(display, 0, 20)
    expect(window.rows).toHaveLength(display.length)
    expect(window.start).toBe(0)
    expect(window.end).toBe(display.length)
    expect(window.hasBefore).toBe(false)
    expect(window.hasAfter).toBe(false)
  })
})
