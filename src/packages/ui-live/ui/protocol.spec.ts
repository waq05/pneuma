/**
 * ui-live 纯逻辑测试：标注归一化坐标 → 叠加层局部 DIP 坐标、动作摘要。
 *
 * @module @pneuma/ui-live/ui/protocol.spec
 */
import { describe, expect, test } from 'vitest'
import {
  captureScreenRect,
  describeLiveAction,
  formatBytes,
  orderedDisplays,
  toOverlayOps,
  type LiveDisplayInfo,
} from './protocol.js'

const INFO: LiveDisplayInfo = {
  primary: {
    id: 1,
    bounds: { x: 0, y: 0, width: 1920, height: 1080 },
    physicalBounds: { x: 0, y: 0, width: 1920, height: 1080 },
    scaleFactor: 1,
    primary: true,
  },
  displays: [],
  virtualBounds: { x: 0, y: 0, width: 1920, height: 1080 },
  overlay: { shown: false, excludedFromCapture: false },
  stopShortcut: 'CommandOrControl+Shift+F12',
}

const zh = { t: (key: string, vars?: Record<string, string | number>): string => `${key}:${JSON.stringify(vars ?? {})}` }

describe('toOverlayOps', () => {
  test('把归一化标注换算成主屏叠加层局部 DIP 像素', () => {
    const ops = toOverlayOps(
      [
        { type: 'box', x: 100, y: 200, width: 300, height: 100, text: '按钮', color: '#00ff00' },
        { type: 'circle', x: 500, y: 500, width: 100, height: 100 },
        { type: 'arrow', x: 100, y: 100, toX: 900, toY: 900 },
        { type: 'line', x: 0, y: 0, toX: 1000, toY: 1000 },
        { type: 'text', x: 250, y: 750, text: '这里' },
        { type: 'ink', points: [{ x: 0, y: 0 }, { x: 500, y: 1000 }] },
      ],
      INFO,
    )
    expect(ops).toHaveLength(6)
    const box = ops[0]!
    expect(box.type).toBe('box')
    expect(box.x).toBeCloseTo(192)
    expect(box.y).toBeCloseTo(216)
    expect(box.width).toBeCloseTo(576)
    expect(box.height).toBeCloseTo(108)
    expect(box.text).toBe('按钮')
    expect(box.color).toBe('#00ff00')
    const circle = ops[1]!
    expect(circle.x).toBeCloseTo(960)
    expect(circle.y).toBeCloseTo(540)
    const arrow = ops[2]!
    expect(arrow.toX).toBeCloseTo(1728)
    expect(arrow.toY).toBeCloseTo(972)
    const ink = ops[5]!
    expect(ink.points?.[1]).toEqual({ x: 960, y: 1080 })
  })

  test('虚拟桌面有负原点时按主屏偏移换算', () => {
    const shifted: LiveDisplayInfo = {
      ...INFO,
      primary: { ...INFO.primary, bounds: { x: -1920, y: 0, width: 1920, height: 1080 } },
      virtualBounds: { x: -1920, y: 0, width: 3840, height: 1080 },
    }
    const ops = toOverlayOps([{ type: 'line', x: 0, y: 0, toX: 1000, toY: 1000 }], shifted)
    expect(ops[0]!.x).toBeCloseTo(0)
    expect(ops[0]!.y).toBeCloseTo(0)
    expect(ops[0]!.toX).toBeCloseTo(1920)
    expect(ops[0]!.toY).toBeCloseTo(1080)
  })

  test('丢弃缺字段 / 非法颜色 / 未知类型，不产出坏指令', () => {
    const ops = toOverlayOps(
      [
        { type: 'box', x: 10, y: 10 },
        { type: 'text', text: 'ok', color: 'red' },
        { type: 'unknown', x: 1, y: 2 },
        { type: 'ink', points: [{ x: 1, y: 2 }] },
        { type: 'circle', x: 500, y: 500 },
      ],
      INFO,
    )
    expect(ops.map((op) => op.type)).toEqual(['text', 'circle'])
    expect(ops[0]!.color).toBeUndefined()
    expect(ops[1]!.width).toBeGreaterThan(0)
  })

  test('多屏：全部显示器模式按虚拟桌面映射，负坐标副屏也正确', () => {
    const dual: LiveDisplayInfo = {
      ...INFO,
      primary: {
        id: 2,
        bounds: { x: 0, y: 0, width: 1920, height: 1080 },
        physicalBounds: { x: 0, y: 0, width: 1920, height: 1080 },
        scaleFactor: 1,
        primary: true,
      },
      displays: [
        {
          id: 1,
          bounds: { x: -1920, y: 0, width: 1920, height: 1080 },
          physicalBounds: { x: -1920, y: 0, width: 1920, height: 1080 },
          scaleFactor: 1,
          primary: false,
        },
        {
          id: 2,
          bounds: { x: 0, y: 0, width: 1920, height: 1080 },
          physicalBounds: { x: 0, y: 0, width: 1920, height: 1080 },
          scaleFactor: 1,
          primary: true,
        },
      ],
      virtualBounds: { x: -1920, y: 0, width: 3840, height: 1080 },
    }
    expect(orderedDisplays(dual).map((item) => item.id)).toEqual([2, 1])
    expect(captureScreenRect(dual, 'primary')).toEqual({ x: 0, y: 0, width: 1920, height: 1080 })
    expect(captureScreenRect(dual, 'all')).toEqual({ x: -1920, y: 0, width: 3840, height: 1080 })
    const ops = toOverlayOps([{ type: 'line', x: 0, y: 0, toX: 1000, toY: 1000 }], dual, { capture: 'all' })
    expect(ops[0]!.x).toBeCloseTo(0)
    expect(ops[0]!.toX).toBeCloseTo(3840)
    expect(ops[0]!.toY).toBeCloseTo(1080)
  })
})

describe('describeLiveAction / formatBytes', () => {
  test('动作摘要把坐标与文本带出来', () => {
    expect(describeLiveAction({ type: 'click', x: 1, y: 2 }, zh.t)).toContain('action.click')
    expect(describeLiveAction({ type: 'type', text: '你好' }, zh.t)).toContain('你好')
    expect(describeLiveAction({ type: 'hotkey', key: 'ctrl+c' }, zh.t)).toContain('ctrl+c')
    expect(describeLiveAction({ type: 'drag', x: 1, y: 2, toX: 3, toY: 4 }, zh.t)).toContain('"toX":3')
    expect(describeLiveAction({ type: 'middle_click', x: 1, y: 2 }, zh.t)).toContain('action.middle_click')
    expect(describeLiveAction({ type: 'release' }, zh.t)).toContain('action.release')
    expect(describeLiveAction({ type: 'inspect' }, zh.t)).toContain('action.inspect')
    expect(describeLiveAction({ type: 'stop' }, zh.t)).toContain('action.stop')
    expect(describeLiveAction({ type: 'hangup' }, zh.t)).toContain('action.hangup')
  })

  test('字节格式化', () => {
    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(2048)).toBe('2.0 KB')
    expect(formatBytes(3 * 1024 * 1024)).toBe('3.00 MB')
  })
})
