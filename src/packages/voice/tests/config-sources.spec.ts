/**
 * 两层配置的合并：`config.yaml` 的 `voice:` 段当默认层，设置页写进 `plugins.json` 的压过它。
 *
 * 为什么单独一份：上一版的 `readVoiceConfig(config)` 拿的是装配时那份插件配置，导致
 * `config.yaml` 里手写的 `voice:` 段**从来没被读过**。这一层把「谁压谁」钉死，免得
 * 下次又有人绕过合并函数去直读一侧。
 *
 * @module @pneuma/voice/tests/config-sources
 */
import { describe, expect, test, vi } from 'vitest'
import { normalizeVoiceDevice } from '../config.js'

/** 两个配置来源的可变替身（`vi.hoisted` 保证它们在 mock 工厂之前就位）。 */
const sources = vi.hoisted(() => ({
  yaml: undefined as unknown,
  plugins: {} as Record<string, unknown>,
}))

vi.mock('@pneuma/runtime/core/config.js', () => ({
  readConfig: () => ({ voice: sources.yaml }),
}))

vi.mock('@pneuma/runtime/core/plugin-registry.js', () => ({
  resolvePluginConfig: () => sources.plugins,
  writePluginConfig: () => ({}),
}))

const { resolveVoiceConfig } = await import('../config.js')

describe('resolveVoiceConfig：手写段与设置页两处都生效', () => {
  test('只有 config.yaml 写了：读得到（上一版这里永远读到缺省）', () => {
    sources.yaml = { device: 'USB Audio Device', model: 'whisper-large-v3' }
    sources.plugins = {}
    const config = resolveVoiceConfig({})
    expect(config.device).toBe('USB Audio Device')
    expect(config.model).toBe('whisper-large-v3')
    expect(config.configured).toBe(true)
  })

  test('只有设置页写过：读得到', () => {
    sources.yaml = undefined
    sources.plugins = { device: 'Headset Mic' }
    const config = resolveVoiceConfig({})
    expect(config.device).toBe('Headset Mic')
    expect(config.model).toBe('whisper-1')
  })

  test('两处都写：设置页压过手写段（用户刚在界面上改过）', () => {
    sources.yaml = { model: 'whisper-1', language: 'zh', device: 'Old Mic' }
    sources.plugins = { language: 'en', device: 'New Mic' }
    const config = resolveVoiceConfig({})
    expect(config.model).toBe('whisper-1')
    expect(config.language).toBe('en')
    expect(config.device).toBe('New Mic')
  })

  test('两处都没有：缺省值，且设备是系统默认', () => {
    sources.yaml = undefined
    sources.plugins = {}
    const config = resolveVoiceConfig({})
    expect(config.device).toBe('')
    expect(config.model).toBe('whisper-1')
    expect(config.language).toBe('auto')
    expect(config.maxSeconds).toBe(120)
    // 上一版这里恒为 true：合并函数永远传一个对象，而「传了对象」被当成「配置写过」。
    // 结果是没配过的人也看到麦克风钮，点下去拿默认端点发请求，端点没有转写接口就 404。
    expect(config.configured).toBe(false)
  })

  test('手写段写坏了（不是对象）就当没有，不炸', () => {
    sources.yaml = 'oops'
    sources.plugins = { device: 'Headset Mic' }
    expect(resolveVoiceConfig({}).device).toBe('Headset Mic')
  })
})

describe('normalizeVoiceDevice：脏值不进配置', () => {
  test('非字符串一律当没选', () => {
    expect(normalizeVoiceDevice(undefined)).toBe('')
    expect(normalizeVoiceDevice(null)).toBe('')
    expect(normalizeVoiceDevice(42)).toBe('')
    expect(normalizeVoiceDevice({})).toBe('')
  })

  test('去首尾空白', () => {
    expect(normalizeVoiceDevice('  Headset Mic \n')).toBe('Headset Mic')
  })

  test('超长截断', () => {
    expect(normalizeVoiceDevice('x'.repeat(500)).length).toBe(120)
  })
})
