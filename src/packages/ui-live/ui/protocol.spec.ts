/**
 * ui-live 纯逻辑测试：标注归一化坐标 → 叠加层局部 DIP 坐标、动作摘要。
 *
 * @module @pneuma/ui-live/ui/protocol.spec
 */
import { describe, expect, test } from 'vitest'
import {
  CAPSULE_PAYLOAD_BUDGET_BYTES,
  captureScreenRect,
  describeLiveAction,
  fitCapsuleState,
  formatBytes,
  orderedDisplays,
  toOverlayOps,
  truncateUtf8,
  utf8ByteLength,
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

describe('F-23-1 胶囊载荷按 UTF-8 字节裁剪', () => {
  test('中文字符按 3 字节计；超限时裁日志并保留最新内容与确认卡关键字段', () => {
    expect(utf8ByteLength('abc')).toBe(3)
    expect(utf8ByteLength('你好')).toBe(6)
    expect(utf8ByteLength('😀')).toBe(4)
    expect(truncateUtf8('你好世界', 10)).toBe('你好…')

    const heavy = '长'.repeat(1900)
    const state = {
      phase: 'active' as const,
      mode: 'realtime' as const,
      provider: 'qwen',
      model: 'qwen3.8-omni-flash-realtime',
      statusText: '实时看屏中',
      tone: 'green' as const,
      reply: '答'.repeat(1800),
      log: Array.from({ length: 30 }, (_, index) => ({
        role: 'assistant',
        roleLabel: '助手',
        text: `${String(index)}-${heavy}`,
        at: 1700000000000 + index,
      })),
      inputPlaceholder: '…',
      inputDisabled: false,
      inputBusy: false,
      micMuted: false,
      micAvailable: true,
      micLevel: 0.2,
      speaking: false,
      overlayOn: true,
      pendingConfirm: null,
      pendingActions: [],
      error: '',
      locale: 'zh' as const,
      expanded: true,
      authNote: '不限应用',
      context: '上下文'.repeat(1000),
      readback: false,
      systemAudio: false,
      plannerHold: false,
    }
    const rawBytes = utf8ByteLength(JSON.stringify(state))
    expect(rawBytes).toBeGreaterThan(64 * 1024)
    const fitted = fitCapsuleState(state)
    expect(utf8ByteLength(JSON.stringify(fitted))).toBeLessThanOrEqual(CAPSULE_PAYLOAD_BUDGET_BYTES)
    expect(fitted.log.length).toBeGreaterThan(0)
    expect(fitted.log.at(-1)?.at).toBe(state.log.at(-1)?.at)
    expect(fitted.statusText).toBe('实时看屏中')
    expect(fitted.log.at(-1)?.text.startsWith('29-')).toBe(true)

    // 待确认卡保留 reason/token/expiresAt，动作描述再长也会被压短
    const withPending = {
      ...state,
      pendingConfirm: {
        token: 'tok-123',
        reason: '敏感动作',
        actions: [{ type: 'click', x: 1, y: 2 }],
        expiresAt: 1700000100000,
      },
      pendingActions: [`点击按钮 ${'很长的动作描述'.repeat(500)}`],
    }
    const fittedPending = fitCapsuleState(withPending)
    expect(utf8ByteLength(JSON.stringify(fittedPending))).toBeLessThanOrEqual(CAPSULE_PAYLOAD_BUDGET_BYTES)
    expect(fittedPending.pendingConfirm?.token).toBe('tok-123')
    expect(fittedPending.pendingConfirm?.expiresAt).toBe(1700000100000)
    expect(fittedPending.pendingActions?.length).toBe(1)
  })

  test('未超限时原样返回', () => {
    const small = {
      phase: 'idle' as const,
      mode: 'none' as const,
      provider: '',
      model: '',
      statusText: '未开始',
      tone: 'gray' as const,
      reply: '',
      log: [],
      inputPlaceholder: '',
      inputDisabled: true,
      inputBusy: false,
      micMuted: false,
      micAvailable: false,
      micLevel: 0,
      speaking: false,
      overlayOn: true,
      pendingConfirm: null,
      error: '',
      locale: 'zh' as const,
      expanded: false,
      authNote: '',
    }
    expect(fitCapsuleState(small)).toBe(small)
  })
})
