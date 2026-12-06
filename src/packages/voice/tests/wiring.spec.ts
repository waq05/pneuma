/**
 * 插件装配：注册了什么、卸载收不收回。
 *
 * 为什么要这一条：上一版的语音功能漏了 `surfaces.register` 的 effect，单测全绿、真宿主里
 * 麦克风钮永远不出现——只有装配面才验得出来。设置分区同理：没注册就等于「设置 → 语音输入」
 * 那页不存在，而报错文案还指着它。
 *
 * @module @pneuma/voice/tests/wiring
 */
import { describe, expect, test } from 'vitest'
import type { VoiceSurface } from '@pneuma/runtime/contract.js'
import { voicePlugin } from '../index.js'

/** 假 ctx：把 voice 用到的五个入口记下来（surfaces / settings / provide / effect / logger）。 */
function makeCtx(): {
  ctx: Record<string, unknown>
  offs: string[]
  labels: string[]
  surface: () => VoiceSurface
  section: () => { id: string } | undefined
  sectionOptions: () => { inSettings?: boolean } | undefined
  /** 模拟 cordis 卸载：逐个执行 effect 返回的清理函数。 */
  runEffects: () => void
} {
  const offs: string[] = []
  const labels: string[] = []
  const effectOffs: (() => void)[] = []
  let reader: (() => VoiceSurface) | null = null
  let section: { id: string } | undefined
  let sectionOptions: { inSettings?: boolean } | undefined
  const ctx = {
    surfaces: {
      register: (id: string, read: () => VoiceSurface) => {
        expect(id).toBe('voice')
        reader = read
        return () => {
          offs.push('surface')
        }
      },
    },
    settings: {
      registerSection: (spec: { id: string }, options: { inSettings?: boolean }) => {
        section = spec
        sectionOptions = options
        return () => {
          offs.push('section')
        }
      },
    },
    provide: (name: string) => {
      expect(name).toBe('voice')
      return () => {
        offs.push('service')
      }
    },
    effect: (execute: () => unknown, label: string) => {
      labels.push(label)
      const off = execute()
      if (typeof off === 'function') effectOffs.push(off as () => void)
      return () => undefined
    },
    logger: { info: () => undefined, warn: () => undefined },
  }
  return {
    ctx,
    offs,
    labels,
    surface: () => {
      if (reader === null) throw new Error('surfaces.register 没被调用')
      return reader()
    },
    section: () => section,
    sectionOptions: () => sectionOptions,
    runEffects: () => {
      for (const off of effectOffs) off()
    },
  }
}

describe('语音插件装配', () => {
  test('inject surfaces 与 settings，名字是 voice', () => {
    expect(voicePlugin.name).toBe('voice')
    expect(voicePlugin.inject).toEqual(['surfaces', 'settings'])
  })

  test('三个 effect 都装上：界面投影、设置分区、卸载时收掉在跑的请求', () => {
    const harness = makeCtx()
    ;(voicePlugin.apply as (ctx: unknown, passed?: unknown) => void)(harness.ctx, {})
    expect(harness.labels).toEqual([
      'voice: surfaces.register',
      'voice: settings.registerSection',
      'voice: abort running transcriptions',
    ])
  })

  test('设置分区进设置页（inSettings），id 是 voice', () => {
    const harness = makeCtx()
    ;(voicePlugin.apply as (ctx: unknown, passed?: unknown) => void)(harness.ctx, {})
    expect(harness.section()?.id).toBe('voice')
    expect(harness.sectionOptions()?.inSettings).toBe(true)
  })

  test('界面投影带 device：页面据此选麦克风', () => {
    const harness = makeCtx()
    ;(voicePlugin.apply as (ctx: unknown, passed?: unknown) => void)(harness.ctx, {})
    const surface = harness.surface()
    expect(typeof surface.configured).toBe('boolean')
    expect(typeof surface.device).toBe('string')
    expect(surface.maxSeconds).toBeGreaterThanOrEqual(5)
    expect(surface.maxSeconds).toBeLessThanOrEqual(600)
  })

  test('卸载把界面投影与设置分区都收回去', () => {
    const harness = makeCtx()
    ;(voicePlugin.apply as (ctx: unknown, passed?: unknown) => void)(harness.ctx, {})
    harness.runEffects()
    expect(harness.offs).toEqual(['surface', 'section'])
  })
})
