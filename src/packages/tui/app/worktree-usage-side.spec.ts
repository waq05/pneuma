/**
 * H5/H6 待办面组件测试：工作树浮层纯函数、用量卡片行、旁问卡片行。
 *
 * @module dsc-tui/app/worktree-usage-side.spec
 */
import { describe, expect, test } from 'vitest'
import type { UsageStatsView } from '@pneuma/runtime/contract.js'
import type { ManagedWorktreeView } from '@pneuma/runtime/contract.js'
import {
  worktreeActiveSessions,
  worktreeDeleteAllowed,
  worktreeDeleteConfirmText,
  worktreeDeleteNeedsForce,
  worktreeRowText,
  worktreeVisibleRange,
} from './WorktreeOverlay.js'
import { cacheHitRate, compactCount, usageCardLines } from './UsageOverlay.js'
import { sideAskLines } from './SideAskOverlay.js'
import { displayWidth } from './display-width.js'

const row: ManagedWorktreeView = {
  path: '/repo/.numa/wt-1',
  bucket: 'a1b2',
  name: 'repo',
  repo: '/repo',
  head: 'abc1234',
  commitSubject: '',
  branch: 'feat/x',
  dirty: true,
  missing: false,
  sourceMissing: false,
  createdAt: null,
  sessions: [],
}

describe('worktree overlay helpers', () => {
  test('行文本包含分支/脏标记/占用，删除权限与后端口径一致', () => {
    expect(worktreeRowText(row)).toContain('feat/x')
    expect(worktreeRowText(row)).toContain('有改动')
    expect(worktreeDeleteAllowed(row)).toBe(true)
    // F-30：空闲 / 归档会话不挡删除；后端在运行中 / 终端占用时拒绝。
    expect(worktreeDeleteAllowed({ ...row, sessions: ['/w/s.jsonl'] })).toBe(true)
    // 源仓库缺失且还有未归档会话 → 后端必拒，前端先拦。
    expect(
      worktreeDeleteAllowed({
        ...row,
        sourceMissing: true,
        dirty: null,
        sessions: ['/w/s.jsonl'],
        activeSessionCount: 1,
      }),
    ).toBe(false)
    expect(
      worktreeDeleteAllowed({
        ...row,
        sourceMissing: true,
        dirty: null,
        sessions: ['/w/s.jsonl'],
        activeSessionCount: 0,
      }),
    ).toBe(true)
    // 目录缺失时仍允许清失效登记（与宿主 removeWorktree 的 prune 分支同口径）。
    expect(worktreeDeleteAllowed({ ...row, missing: true })).toBe(true)
    expect(worktreeDeleteConfirmText(row)).toContain('未提交改动')
    expect(worktreeDeleteConfirmText({ ...row, missing: true, dirty: false })).toContain('失效记录')
  })

  test('F-12 三态：dirty=null 显示无法读取改动 / 确认文案要求强删 / 关联会话说明', () => {
    const unknown = { ...row, dirty: null as boolean | null, sessions: ['/w/a.jsonl'] }
    expect(worktreeRowText(unknown)).toContain('无法读取改动')
    expect(worktreeRowText(unknown)).not.toContain('有改动')
    expect(worktreeRowText(unknown)).toContain('个会话')
    const text = worktreeDeleteConfirmText(unknown)
    expect(text).toContain('读不到未提交改动')
    expect(text).toContain('强制删除')
    expect(text).toContain('关联的 1 条会话')
    expect(worktreeDeleteNeedsForce(unknown)).toBe(true)
    expect(worktreeDeleteNeedsForce({ ...row, dirty: true })).toBe(true)
    expect(worktreeDeleteNeedsForce({ ...row, dirty: false })).toBe(false)
    // activeSessionCount 优先于 sessions.length 展示占用提示；旧宿主缺字段回落 sessions。
    const archivedOnly = {
      ...row,
      sessions: ['/w/a.jsonl', '/w/b.jsonl'],
      activeSessionCount: 0,
    }
    expect(worktreeRowText(archivedOnly)).toContain('0 未归档')
    expect(worktreeActiveSessions(archivedOnly)).toBe(0)
    expect(worktreeActiveSessions({ ...row, sessions: ['/w/a.jsonl', '/w/b.jsonl'] })).toBe(2)
  })

  test('worktreeVisibleRange：长列表按焦点居中且不超出总行数', () => {
    expect(worktreeVisibleRange(10, 5, 4)).toEqual({ start: 3, end: 7 })
    expect(worktreeVisibleRange(10, 0, 4)).toEqual({ start: 0, end: 4 })
    expect(worktreeVisibleRange(10, 1, 4)).toEqual({ start: 0, end: 4 })
    expect(worktreeVisibleRange(10, 9, 4)).toEqual({ start: 6, end: 10 })
    // 旧实现 start < viewportLines 时会多画：这里起点 0 时终点必须止于视口。
    expect(worktreeVisibleRange(10, 1, 6)).toEqual({ start: 0, end: 6 })
    expect(worktreeVisibleRange(10, 99, 4)).toEqual({ start: 6, end: 10 })
    expect(worktreeVisibleRange(10, -3, 4)).toEqual({ start: 0, end: 4 })
  })

  test('worktreeVisibleRange：短列表/空列表显示全部，viewport 缺省或非正也全部显示', () => {
    expect(worktreeVisibleRange(2, 1, 5)).toEqual({ start: 0, end: 2 })
    expect(worktreeVisibleRange(3, 1, 3)).toEqual({ start: 0, end: 3 })
    expect(worktreeVisibleRange(0, 0, 5)).toEqual({ start: 0, end: 0 })
    expect(worktreeVisibleRange(10, 4, undefined)).toEqual({ start: 0, end: 10 })
    expect(worktreeVisibleRange(10, 4, 0)).toEqual({ start: 0, end: 10 })
    expect(worktreeVisibleRange(10, 4, -3)).toEqual({ start: 0, end: 10 })
  })
})

describe('usage overlay helpers', () => {
  test('compactCount 与 cacheHitRate', () => {
    expect(compactCount(999)).toBe('999')
    expect(compactCount(1200)).toBe('1.2k')
    expect(compactCount(2_500_000)).toBe('2.5M')
    expect(cacheHitRate(8000, 1500)).toBe(84.2)
    expect(cacheHitRate(0, 0)).toBeNull()
  })

  test('usageCardLines 汇总关键指标与空态', () => {
    const empty: UsageStatsView = {
      sinceTs: null,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalCacheHitTokens: 0,
      totalCacheMissTokens: 0,
      totalTurns: 0,
      activeDays: 0,
      currentStreakDays: 0,
      longestStreakDays: 0,
      peakDay: null,
      days: [],
      models: [],
    }
    expect(usageCardLines(empty)[0]).toContain('还没有用量记录')
    const stats: UsageStatsView = {
      ...empty,
      sinceTs: 1,
      totalInputTokens: 12000,
      totalOutputTokens: 3000,
      totalCacheHitTokens: 8000,
      totalCacheMissTokens: 1500,
      totalTurns: 12,
      activeDays: 4,
      currentStreakDays: 2,
      longestStreakDays: 3,
      totalCostCny: 1.25,
      peakDay: { date: '2026-12-20', inputTokens: 5000, outputTokens: 1000, turns: 4, byModel: {} },
      days: [{ date: '2026-12-20', inputTokens: 5000, outputTokens: 1000, turns: 4, byModel: {}, costCny: 0.5 }],
      models: [{ key: 'deepseek/deepseek-chat', inputTokens: 12000, outputTokens: 3000, turns: 12, cacheHitTokens: 8000, cacheMissTokens: 1500 }],
    }
    const lines = usageCardLines(stats, 60)
    expect(lines.join('\n')).toContain('前缀缓存命中 84.2%')
    expect(lines.join('\n')).toContain('峰值日 2026-12-20')
    expect(lines.join('\n')).toContain('deepseek/deepseek-chat')
    expect(lines.join('\n')).toContain('累计约 ¥1.25')
  })
})

describe('side ask overlay helpers', () => {
  test('加载/完成/失败三种行', () => {
    expect(sideAskLines({ question: '为什么？', quote: '', phase: 'loading', requestId: 'r1' })[1]).toContain('旁问中')
    const done = sideAskLines({
      question: '为什么？',
      quote: '原文',
      phase: 'done',
      requestId: 'r1',
      result: { text: '因为', model: 'm', ms: 12.4, stopped: false },
    })
    expect(done.join('\n')).toContain('因为')
    expect(done.join('\n')).toContain('完成 · m · 12ms')
    const fail = sideAskLines({ question: 'q', quote: '', phase: 'error', requestId: 'r1', error: '超时' })
    expect(fail.join('\n')).toContain('失败：超时')
  })
})

describe('side ask wrapping (F-16 #7)', () => {
  test('长行按显示宽度折行，不劈代理对 / 不丢内容', () => {
    const longCjk = '你'.repeat(30)
    const lines = sideAskLines(
      {
        question: longCjk,
        quote: '',
        phase: 'done',
        requestId: 'r-wrap',
        result: { text: `${'😀'.repeat(12)}\n${'a'.repeat(50)}`, model: 'm', ms: 1, stopped: false },
      },
      20,
    )
    for (const line of lines) {
      expect(displayWidth(line), line).toBeLessThanOrEqual(20)
      expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(line), line).toBe(false)
    }
    const joined = lines.join('')
    expect(joined).toContain('你'.repeat(30))
    expect(joined).toContain('😀'.repeat(12))
    expect(joined).toContain('a'.repeat(50))
  })

  test('超长无换行错误文本也折行，不截断', () => {
    const err = '很长的错误信息'.repeat(8)
    const lines = sideAskLines(
      { question: 'q', quote: '', phase: 'error', requestId: 'r', error: err },
      12,
    )
    const joined = lines.join('')
    expect(joined).toContain(err)
    for (const line of lines) expect(displayWidth(line)).toBeLessThanOrEqual(12)
  })
})
