/**
 * 设置分区与插件装配：custom 分区声明 parent=voice 并进语音输入页，localAsr 服务提供状态 / 准备 / 取消 / 转写接口。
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
  test('id / order / custom / 并进语音输入页 / 空字段', () => {
    const section = createLocalAsrSection()
    expect(section.id).toBe('local-asr')
    expect(section.order).toBe(16)
    expect(section.custom).toBe(true)
    expect(section.parent).toBe('voice')
    expect(section.fields()).toEqual([])
    expect(section.values()).toEqual({})
    expect(section.title.length).toBeGreaterThan(0)
    expect(section.subtitle?.length ?? 0).toBeGreaterThan(0)
  })

  test('保存模型路径：绝对路径写盘、空串恢复默认、相对路径与准备中拒绝', async () => {
    const patches: Array<Record<string, string | null>> = []
    let preparing = false
    const section = createLocalAsrSection({
      isPreparing: () => preparing,
      update: (patch) => {
        patches.push(patch)
      },
    })
    const tag = ['D:', 'models', 'sensevoice'].join('\\')
    expect(await section.save?.('modelDirectory', tag)).toBeUndefined()
    expect(patches).toEqual([{ modelDirectory: tag }])
    expect(await section.save?.('vadModelPath', '')).toBeUndefined()
    expect(patches[1]).toEqual({ vadModelPath: null })
    expect(await section.save?.('modelDirectory', 'relative/path')).toContain('绝对路径')
    expect(await section.save?.('other', 'x')).toContain('未知')
    preparing = true
    expect(await section.save?.('modelDirectory', tag)).toContain('准备中')
    expect(patches).toHaveLength(2)
  })
})

describe('local-asr 插件装配', () => {
  test('provide localAsr、注册进设置页、卸载时收尾', async () => {
    const home = makeHome()
    const provided: Record<string, unknown> = {}
    const sections: Array<{ id: string }> = []
    const sectionOptions: Array<{ inSettings?: boolean }> = []
    const effects: Array<() => void> = []
    const listeners = new Map<string, () => void>()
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
      on: (event: string, listener: () => void) => {
        listeners.set(event, listener)
        return () => {
          listeners.delete(event)
        }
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
    // 宿主退出必须挂了同步收尾监听（否则子进程会变成孤儿）。
    expect(listeners.has('dsc/exit')).toBe(true)
    expect(() => listeners.get('dsc/exit')?.()).not.toThrow()
    for (const off of effects) off()
    expect(listeners.has('dsc/exit')).toBe(false)
    await service.dispose()
  })
})
