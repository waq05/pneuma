/**
 * 插件装配：注册了什么、卸载收不收回。
 *
 * 为什么要这一条：上一版的语音功能漏了 `surfaces.register` 的 effect，单测全绿、真宿主里
 * 麦克风钮永远不出现——只有装配面才验得出来。设置分区同理：没注册就等于「设置 → 语音输入」
 * 那页不存在，而报错文案还指着它。
 *
 * @module @pneuma/voice/tests/wiring
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'
import { buildWavHeader } from '@pneuma/runtime/core/voice.js'
import type { VoiceSurface } from '@pneuma/runtime/contract.js'
import type { VoiceService } from '@pneuma/runtime/services/types.js'
import { voicePlugin } from '../index.js'
import { AttachmentStore, setAttachmentStoreForTest } from '@pneuma/runtime/core/attachments.js'

/** 假 ctx：把 voice 用到的入口记下来（surfaces / settings / provide / effect / logger / get）。 */
function makeCtx(locals: Record<string, unknown> = {}): {
  ctx: Record<string, unknown>
  offs: string[]
  labels: string[]
  services: Record<string, unknown>
  surface: () => VoiceSurface
  section: () =>
    | {
        id: string
        fields: () => Array<{ type: string; alert?: boolean; text?: string; label?: string }>
      }
    | undefined
  sectionOptions: () => { inSettings?: boolean } | undefined
  /** 模拟 cordis 卸载：逐个执行 effect 返回的清理函数。 */
  runEffects: () => void
} {
  const offs: string[] = []
  const labels: string[] = []
  const effectOffs: (() => void)[] = []
  const services: Record<string, unknown> = {}
  let reader: (() => VoiceSurface) | null = null
  let section:
    | {
        id: string
        fields: () => Array<{ type: string; alert?: boolean; text?: string; label?: string }>
      }
    | undefined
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
      registerSection: (
        spec: {
          id: string
          fields: () => Array<{ type: string; alert?: boolean; text?: string; label?: string }>
        },
        options: { inSettings?: boolean },
      ) => {
        section = spec
        sectionOptions = options
        return () => {
          offs.push('section')
        }
      },
    },
    provide: (name: string, value: unknown) => {
      expect(name).toBe('voice')
      services[name] = value
      return () => {
        offs.push('service')
      }
    },
    get: (name: string) => locals[name],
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
    services,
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

  test('local 通道：localAsr.ready() 决定 configured 与设置状态行', () => {
    let ready = false
    const localAsr = {
      ready: () => ready,
      status: () => ({
        ready,
        phase: ready ? 'standby' : 'unprepared',
        ...(ready ? {} : { problem: '还没有下载本地语音识别模型' }),
      }),
    }
    const harness = makeCtx({ localAsr })
    ;(voicePlugin.apply as (ctx: unknown, passed?: unknown) => void)(harness.ctx, { channel: 'local' })
    expect(harness.surface().configured).toBe(false)
    expect(harness.surface().realtime).toBe(false)
    const missingInfo = harness.section()?.fields().find((field) => field.type === 'info')
    expect(missingInfo?.alert).toBe(true)
    expect(missingInfo?.text).toContain('本地语音识别')
    ready = true
    expect(harness.surface().configured).toBe(true)
    const readyInfo = harness.section()?.fields().find((field) => field.type === 'info')
    expect(readyInfo?.alert).toBe(false)
  })

  test('local 通道：没有 local-asr 插件时不可用；直接转写给出可读错误', async () => {
    const harness = makeCtx()
    ;(voicePlugin.apply as (ctx: unknown, passed?: unknown) => void)(harness.ctx, { channel: 'local' })
    expect(harness.surface().configured).toBe(false)
    const service = harness.services['voice'] as VoiceService
    const error = await service
      .transcribe({ audioRef: '/api/attachments/not-a-sha', requestId: 'r0' })
      .catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message.length).toBeGreaterThan(0)
  })

  test('local 通道批量转写交给 localAsr：补 WAV 头、结果 provider=local', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pneuma-voice-local-'))
    const store = new AttachmentStore({ root: join(dir, 'attachments') })
    setAttachmentStoreForTest(store)
    try {
      const meta = store.save('speech.pcm', Buffer.alloc(3200, 1))
      const calls: Array<{ audio: Uint8Array; language?: string }> = []
      const localAsr = {
        ready: () => true,
        status: () => ({ ready: true, phase: 'standby' }),
        transcribe: async (input: { audio: Uint8Array; language?: string }) => {
          calls.push(input)
          return { text: ' 本地听写 ', audioSeconds: 0.1, inferenceSeconds: 0.01 }
        },
      }
      const harness = makeCtx({ localAsr })
      ;(voicePlugin.apply as (ctx: unknown, passed?: unknown) => void)(harness.ctx, { channel: 'local' })
      const service = harness.services['voice'] as VoiceService
      const result = await service.transcribe({
        audioRef: meta.url,
        requestId: 'r1',
        format: { sampleRate: 16000, channels: 1 },
      })
      expect(result.text).toBe('本地听写')
      expect(result.provider).toBe('local')
      expect(result.model).toBe('sensevoice-small-int8')
      expect(calls).toHaveLength(1)
      expect(calls[0]?.language).toBe('auto')
      expect(Buffer.from(calls[0]!.audio).subarray(0, 4).toString('latin1')).toBe('RIFF')
      expect(Buffer.from(calls[0]!.audio).length).toBe(buildWavHeader(3200).length + 3200)
    } finally {
      setAttachmentStoreForTest(null)
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
