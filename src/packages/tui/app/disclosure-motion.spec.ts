/**
 * 展开/收起行高补间纯函数（`disclosure-motion.ts`）：端点、单调性、取整与无动画降级。
 *
 * @module dsc/packages/tui/app/disclosure-motion.spec
 */
import { describe, expect, test } from 'vitest'
import type { TranscriptEntry } from '@pneuma/runtime/contract.js'
import {
  DISCLOSURE_DURATION_MS,
  DISCLOSURE_FRAME_MS,
  disclosureFinished,
  disclosureHeight,
  smoothstep,
} from './disclosure-motion.js'
import {
  estimateLines,
  HeightCache,
  layoutViewport,
  type EstimateOptions,
} from './scroll-model.js'

describe('smoothstep', () => {
  test('两端固定 0 / 1，中点 0.5，超出范围夹住', () => {
    expect(smoothstep(0)).toBe(0)
    expect(smoothstep(0.5)).toBe(0.5)
    expect(smoothstep(1)).toBe(1)
    expect(smoothstep(-1)).toBe(0)
    expect(smoothstep(2)).toBe(1)
  })
})

describe('disclosureHeight', () => {
  test('起始帧 = 起始行数、结束帧 = 目标行数', () => {
    expect(disclosureHeight(1, 10, 0)).toBe(1)
    expect(disclosureHeight(1, 10, DISCLOSURE_DURATION_MS)).toBe(10)
    expect(disclosureHeight(10, 1, 0)).toBe(10)
    expect(disclosureHeight(10, 1, DISCLOSURE_DURATION_MS)).toBe(1)
  })

  test('中间帧严格落在两端之间且单调（展开递增 / 收起递减）', () => {
    let previous = 1
    for (let elapsed = DISCLOSURE_FRAME_MS; elapsed < DISCLOSURE_DURATION_MS; elapsed += DISCLOSURE_FRAME_MS) {
      const value = disclosureHeight(1, 10, elapsed)
      expect(value).toBeGreaterThanOrEqual(previous)
      expect(value).toBeGreaterThanOrEqual(1)
      expect(value).toBeLessThanOrEqual(10)
      previous = value
    }
    expect(previous).toBeGreaterThan(1)

    let collapsePrevious = 10
    for (let elapsed = DISCLOSURE_FRAME_MS; elapsed < DISCLOSURE_DURATION_MS; elapsed += DISCLOSURE_FRAME_MS) {
      const value = disclosureHeight(10, 1, elapsed)
      expect(value).toBeLessThanOrEqual(collapsePrevious)
      expect(value).toBeGreaterThanOrEqual(1)
      expect(value).toBeLessThanOrEqual(10)
      collapsePrevious = value
    }
    expect(collapsePrevious).toBeLessThan(10)
  })

  test('行高至少 1 行；起止相同直接返回；duration ≤ 0 瞬时到目标', () => {
    expect(disclosureHeight(0, 5, 90)).toBeGreaterThanOrEqual(1)
    expect(disclosureHeight(4, 4, 90)).toBe(4)
    expect(disclosureHeight(1, 10, 10, 0)).toBe(10)
    expect(disclosureHeight(10, 1, 10, -1)).toBe(1)
  })
})

describe('disclosureFinished', () => {
  test('到时长（含）算完成，之前不算；无时长即完成', () => {
    expect(disclosureFinished(DISCLOSURE_DURATION_MS - 1)).toBe(false)
    expect(disclosureFinished(DISCLOSURE_DURATION_MS)).toBe(true)
    expect(disclosureFinished(0, 0)).toBe(true)
  })

  test('帧间隔配置合理（~30fps）', () => {
    expect(DISCLOSURE_FRAME_MS).toBeGreaterThanOrEqual(16)
    expect(DISCLOSURE_FRAME_MS).toBeLessThanOrEqual(40)
  })
})

describe('HeightCache 展开态变体与布局行高覆盖', () => {
  const tool: Extract<TranscriptEntry, { kind: 'tool' }> = {
    kind: 'tool',
    id: 1,
    call: {
      callId: 'c',
      name: 'x',
      argsText: '{"a":1}',
      resultText: 'r1\nr2\nr3\nr4',
      status: 'done',
    },
  }
  const expandedOptions: EstimateOptions = { toolOverrides: new Map([[tool.id, true]]) }

  test('同一 id 的折叠/展开实测高度互不串用', () => {
    const cache = new HeightCache()
    cache.useWidth(60)
    cache.set(tool.id, 1, 'tool:closed')
    cache.set(tool.id, 8, 'tool:open')
    expect(cache.get(tool.id, 'tool:closed')).toBe(1)
    expect(cache.get(tool.id, 'tool:open')).toBe(8)
    expect(cache.get(tool.id)).toBeUndefined()
    cache.delete(tool.id, 'tool:open')
    expect(cache.get(tool.id, 'tool:open')).toBeUndefined()
    expect(cache.get(tool.id, 'tool:closed')).toBe(1)
  })

  test('展开态按展开估算选变体（不被折叠态缓存顶掉）', () => {
    const cache = new HeightCache()
    cache.useWidth(60)
    cache.set(tool.id, 1, 'tool:closed')
    const collapsed = layoutViewport([tool], cache, { width: 60, viewportLines: 20, anchor: null })
    expect(collapsed.rows[0]).toBe(1)
    const expanded = layoutViewport([tool], cache, {
      width: 60,
      viewportLines: 20,
      anchor: null,
      ...expandedOptions,
    })
    // 1 标题 + 1 参数 + 4 结果 = 6（展开态没有实测缓存时按估算，不复用折叠态的 1）
    expect(expanded.rows[0]).toBe(estimateLines(tool, 60, expandedOptions))
    expect(expanded.rows[0]).toBe(6)
  })

  test('rowOverrides 优先级最高（补间中的裁剪高度压过实测与估算）', () => {
    const cache = new HeightCache()
    cache.useWidth(60)
    cache.set(tool.id, 1, 'tool:closed')
    cache.set(tool.id, 8, 'tool:open')
    const layout = layoutViewport([tool], cache, {
      width: 60,
      viewportLines: 20,
      anchor: null,
      ...expandedOptions,
      rowOverrides: new Map([[tool.id, 4]]),
    })
    expect(layout.rows[0]).toBe(4)
    expect(layout.totalLines).toBe(4)
  })
})
