/**
 * 设置分区与插件装配：custom 分区占导航位，localAsr 服务提供状态 / 准备 / 取消 / 转写接口。
 *
 * @module @pneuma/local-asr/tests/settings.spec
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { localAsrPlugin } from '../index.js'
import { createLocalAsrSection } from '../settings.js'

const tempDirs: string[] = []
function makeHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'pneuma-local-asr-home-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('local-asr 设置分区', () => {
  test('id / order / custom / 空字段', () => {
    const section = createLocalAsrSection()
    expect(section.id).toBe('local-asr')
    expect(section.order).toBe(16)
    expect(section.custom).toBe(true)
    expect(section.fields()).toEqual([])
    expect(section.values()).toEqual({})
    expect(section.title.length).toBeGreaterThan(0)
    expect(section.subtitle?.length ?? 0).toBeGreaterThan(0)
  })
})

describe('local-asr 插件装配', () => {
  test('provide localAsr、注册进设置页、卸载时收尾', async () => {
    const home = makeHome()
    const provided: Record<string, unknown> = {}
    const sections: Array<{ id: string }> = []
    const sectionOptions: Array<{ inSettings?: boolean }> = []
    const effects: Array<() => void> = []
    const ctx = {
      settings: {
        about: () => ({ version: '0', apiVersion: 0, home, skillsDir: '', pluginsDir: '' }),
        registerSection: (spec: { id: string }, options: { inSettings?: boolean }) => {
          sections.push(spec)
          sectionOptions.push(options)
          return () => undefined
        },
      },
      provide: (name: string, value: unknown) => {
        provided[name] = value
      },
      effect: (fn: () => unknown) => {
        const off = fn()
        if (typeof off === 'function') effects.push(off as () => void)
        return () => undefined
      },
      logger: { info: () => undefined, warn: () => undefined },
    }
    expect(localAsrPlugin.name).toBe('local-asr')
    expect(localAsrPlugin.inject).toEqual(['settings'])
    ;(localAsrPlugin.apply as (ctx: unknown, passed?: unknown) => void)(ctx, {})
    const service = provided['localAsr'] as {
      status: () => { phase: string; ready: boolean; pluginRunning: boolean }
      cancel: () => Promise<{ phase: string }>
      ready: () => boolean
      transcribe: (input: { audio: Uint8Array }) => Promise<unknown>
      dispose: () => Promise<void>
    }
    expect(service).toBeDefined()
    expect(sections.map((item) => item.id)).toContain('local-asr')
    expect(sectionOptions[0]?.inSettings).toBe(true)
    const status = service.status()
    expect(status.pluginRunning).toBe(true)
    expect(typeof status.ready).toBe('boolean')
    // 刚开始检查 / 或已发现没有模型：都不是 ready，但状态立即可用
    expect(['checking', 'unprepared']).toContain(status.phase)
    await expect(service.transcribe({ audio: new Uint8Array(10) })).rejects.toMatchObject({ code: 'unavailable' })
    const cancelled = await service.cancel()
    expect(typeof cancelled.phase).toBe('string')
    for (const off of effects) off()
    await service.dispose()
  })
})
