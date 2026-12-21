/**
 * 设置分区 `voice` 的声明与写入。
 *
 * 只钉三件事：控件清单与顺序、值从哪来、非法输入会不会被静默吞掉。麦克风下拉的**选项**
 * 不在这里验——那一半由页面的 `enumerateDevices()` 现填（见 ui-settings 的 voice-device），
 * 宿主只负责给出「系统默认」与当前选中的名字。
 *
 * @module @pneuma/voice/tests/settings
 */
import { describe, expect, test } from 'vitest'
import type { SettingsField, SettingsValues } from '@pneuma/runtime/contract.js'
import { DEFAULT_VOICE_CONFIG, VOICE_DEVICE_MAX, type VoiceConfig } from '../config.js'
import { VOICE_MAX_SECONDS_MAX, VOICE_MAX_SECONDS_MIN, VOICE_MODEL_MAX, createVoiceSection } from '../settings.js'

/** 造一个会写回内存的配置读取器（saveConfig 直接改这份对象）。 */
function makeSection(
  overrides: Partial<VoiceConfig> = {},
  localAsrStatus?: () => { ready: boolean; problem?: string },
): {
  section: ReturnType<typeof createVoiceSection>
  writes: Record<string, unknown>[]
  configNow: () => VoiceConfig
} {
  let current: VoiceConfig = { ...DEFAULT_VOICE_CONFIG, configured: true, ...overrides }
  const writes: Record<string, unknown>[] = []
  const section = createVoiceSection({
    getConfig: () => current,
    saveConfig: (patch) => {
      writes.push(patch)
      current = { ...current, ...(patch as Partial<VoiceConfig>) }
    },
    ...(localAsrStatus === undefined ? {} : { localAsrStatus }),
  })
  return { section, writes, configNow: () => current }
}

/** 字段的 key 清单（按钮与 info 行没有 key）。 */
const fieldKeys = (fields: SettingsField[]): string[] =>
  fields.flatMap((field) => ('key' in field ? [field.key] : []))

/** 按 key 取一条字段（比按下标取稳：通道切换会改变字段数量）。 */
function fieldOf(fields: SettingsField[], key: string): SettingsField | undefined {
  return fields.find((field) => 'key' in field && field.key === key)
}

/** 取一条失败原因；断言它确实是一句能展示的话，而不是 true / undefined。 */
function failureOf(result: unknown): string {
  expect(typeof result).toBe('string')
  const text = String(result)
  expect(text.length).toBeGreaterThan(0)
  return text
}

describe('分区身份与控件清单', () => {
  test('id voice、order 15、标题与说明都来自字典', () => {
    const { section } = makeSection()
    expect(section.id).toBe('voice')
    expect(section.order).toBe(15)
    expect(section.title.length).toBeGreaterThan(0)
    expect(section.subtitle?.length ?? 0).toBeGreaterThan(0)
  })

  test('deepseek 通道的控件顺序：通道、麦克风、语言、单次上限（没有模型那一栏）', () => {
    const { section } = makeSection()
    expect(fieldKeys(section.fields())).toEqual(['channel', 'device', 'language', 'maxSeconds'])
  })

  test('volcengine 通道出现凭据与资源 id 四栏；凭据声明成 secret（不按普通文本框渲染）', () => {
    const { section } = makeSection({ channel: 'volcengine' })
    const fields = section.fields()
    expect(fieldKeys(fields)).toEqual([
      'channel',
      'appId',
      'accessToken',
      'apiKey',
      'resourceId',
      'device',
      'language',
      'maxSeconds',
    ])
    for (const key of ['appId', 'accessToken', 'apiKey']) {
      expect(fieldOf(fields, key)?.type).toBe('secret')
    }
    expect(fieldOf(fields, 'resourceId')?.type).toBe('text')
  })

  test('openai 通道才出现「转写模型」那一栏', () => {
    const { section } = makeSection({ channel: 'openai' })
    expect(fieldKeys(section.fields())).toEqual(['channel', 'model', 'device', 'language', 'maxSeconds'])
  })

  test('local 通道出现本地模型状态行（就绪 / 未下载），不出现云凭据或模型栏', () => {
    const ready = makeSection({ channel: 'local' }, () => ({ ready: true }))
    const fields = ready.section.fields()
    expect(fieldKeys(fields)).toEqual(['channel', 'device', 'language', 'maxSeconds'])
    const readyInfo = fields.find((field) => field.type === 'info')
    if (readyInfo?.type !== 'info') throw new Error('应当有一行 local info')
    expect(readyInfo.label).toContain('本地')
    expect(readyInfo.alert).toBe(false)
    const missing = makeSection({ channel: 'local' }, () => ({ ready: false, problem: '还没有下载本地语音识别模型' }))
    const missingInfo = missing.section.fields().find((field) => field.type === 'info')
    if (missingInfo?.type !== 'info') throw new Error('应当有一行 local info')
    expect(missingInfo.alert).toBe(true)
    expect(missingInfo.text).toContain('本地语音识别')
  })

  test('channel 选项包含 local', () => {
    const { section } = makeSection()
    const channel = fieldOf(section.fields(), 'channel')
    if (channel?.type !== 'select') throw new Error('channel 应当是 select')
    expect(channel.options.map((option) => option.value)).toContain('local')
  })

  test('deepseek 通道补一行密钥状态：有 key 显示已配置，没有就标红', () => {
    const ready = createVoiceSection({ getConfig: () => DEFAULT_VOICE_CONFIG, hasDeepSeekKey: () => true })
    const missing = createVoiceSection({ getConfig: () => DEFAULT_VOICE_CONFIG, hasDeepSeekKey: () => false })
    const readyInfo = ready.fields().find((field) => field.type === 'info')
    const missingInfo = missing.fields().find((field) => field.type === 'info')
    if (readyInfo?.type !== 'info' || missingInfo?.type !== 'info') throw new Error('应当有一行 info')
    expect(readyInfo.alert).toBe(false)
    expect(missingInfo.alert).toBe(true)
  })

  test('麦克风是下拉，第一项是空值（系统默认）', () => {
    const { section } = makeSection()
    const device = fieldOf(section.fields(), 'device')
    expect(device?.type).toBe('select')
    if (device?.type !== 'select') throw new Error('device 应当是 select')
    expect(device.options[0]?.value).toBe('')
    expect(device.options[0]?.label.length).toBeGreaterThan(0)
  })

  test('已选的设备名会补进选项：TUI 与插件中心也能看见当前值', () => {
    const { section } = makeSection({ device: 'USB Audio Device' })
    const device = fieldOf(section.fields(), 'device')
    if (device?.type !== 'select') throw new Error('device 应当是 select')
    expect(device.options.map((option) => option.value)).toEqual(['', 'USB Audio Device'])
    expect(device.options[1]?.label).toBe('USB Audio Device')
  })

  test('语言下拉三档：跟随界面 / 中文 / 英文', () => {
    const { section } = makeSection()
    const language = fieldOf(section.fields(), 'language')
    if (language?.type !== 'select') throw new Error('language 应当是 select')
    expect(language.options.map((option) => option.value)).toEqual(['auto', 'zh', 'en'])
  })

  test('单次上限是数字：deepseek 通道卡在服务端的 120 秒', () => {
    const { section } = makeSection()
    const seconds = fieldOf(section.fields(), 'maxSeconds')
    expect(seconds?.type).toBe('number')
    if (seconds?.type !== 'number') throw new Error('maxSeconds 应当是 number')
    expect(seconds.min).toBe(VOICE_MAX_SECONDS_MIN)
    expect(seconds.max).toBe(120)
  })

  test('openai 通道的上限仍是 600 秒（没有服务端的 120 秒限制）', () => {
    const { section } = makeSection({ channel: 'openai' })
    const seconds = fieldOf(section.fields(), 'maxSeconds')
    if (seconds?.type !== 'number') throw new Error('maxSeconds 应当是 number')
    expect(seconds.max).toBe(VOICE_MAX_SECONDS_MAX)
  })
})

describe('values：缺省与当前值', () => {
  test('deepseek 缺省只给非密钥的基础字段；不含火山凭据字段（哪怕配置里写着）', async () => {
    const { section } = makeSection({ appId: 'app-leak', accessToken: 'tok-leak', apiKey: 'key-leak' })
    const values = (await section.values()) as SettingsValues
    expect(values).toEqual({
      channel: 'deepseek',
      device: '',
      language: 'auto',
      maxSeconds: 120,
    })
    expect(JSON.stringify(values)).not.toContain('leak')
    expect('appId' in values).toBe(false)
    expect('accessToken' in values).toBe(false)
    expect('apiKey' in values).toBe(false)
  })

  test('openai 通道返回转写模型名，不返回密钥字段', async () => {
    const { section } = makeSection({ channel: 'openai', apiKey: 'key-leak' })
    const values = (await section.values()) as SettingsValues
    expect(values).toEqual({
      channel: 'openai',
      model: 'whisper-1',
      device: '',
      language: 'auto',
      maxSeconds: 120,
    })
    expect(JSON.stringify(values)).not.toContain('leak')
  })

  test('volcengine 通道：密钥只回「已设置」布尔，永不包含明文原文', async () => {
    const { section } = makeSection({
      channel: 'volcengine',
      appId: 'app-plain',
      accessToken: 'token-plain',
      apiKey: '',
    })
    const values = (await section.values()) as SettingsValues
    expect(values).toEqual({
      channel: 'volcengine',
      appIdConfigured: true,
      accessTokenConfigured: true,
      apiKeyConfigured: false,
      resourceId: 'volc.bigasr.sauc.duration',
      device: '',
      language: 'auto',
      maxSeconds: 120,
    })
    const serialized = JSON.stringify(values)
    expect(serialized).not.toContain('app-plain')
    expect(serialized).not.toContain('token-plain')
    expect('appId' in values).toBe(false)
    expect('accessToken' in values).toBe(false)
    expect('apiKey' in values).toBe(false)
  })

  test('volcengine 通道：三项都空时 Configured 全为 false', async () => {
    const { section } = makeSection({ channel: 'volcengine' })
    const values = (await section.values()) as SettingsValues
    expect(values).toMatchObject({
      appIdConfigured: false,
      accessTokenConfigured: false,
      apiKeyConfigured: false,
    })
  })

  test('读的是此刻的配置，不是建分区那一刻的快照', async () => {
    const { section, configNow } = makeSection({ channel: 'openai' })
    expect(configNow().model).toBe('whisper-1')
    const before = (await section.values()) as SettingsValues
    expect(before.model).toBe('whisper-1')
    // 模拟「设置页刚存过」：值立刻反映在下一次 values() 上（不重启宿主）。
    await section.save!('model', 'whisper-large-v3')
    const after = (await section.values()) as SettingsValues
    expect(after.model).toBe('whisper-large-v3')
  })
})

describe('save：麦克风', () => {
  test('设备名写进去，首尾空白去掉', async () => {
    const { section, writes } = makeSection()
    expect(await section.save!('device', '  USB Audio Device  ')).toBeUndefined()
    expect(writes).toEqual([{ device: 'USB Audio Device' }])
  })

  test('空串是合法值：回到系统默认输入', async () => {
    const { section, writes } = makeSection({ device: 'USB Audio Device' })
    expect(await section.save!('device', '')).toBeUndefined()
    expect(writes).toEqual([{ device: '' }])
  })

  test('超长设备名截到上限，不把一整段脏数据写进配置', async () => {
    const { section, writes } = makeSection()
    await section.save!('device', 'x'.repeat(VOICE_DEVICE_MAX + 50))
    const written = writes[0]?.device
    expect(typeof written).toBe('string')
    expect(String(written).length).toBe(VOICE_DEVICE_MAX)
  })

  test('非字符串当作没选', async () => {
    const { section, writes } = makeSection({ device: 'USB Audio Device' })
    await section.save!('device', 42)
    expect(writes).toEqual([{ device: '' }])
  })
})

describe('save：模型与语言', () => {
  test('模型名写进去，首尾空白去掉', async () => {
    const { section, writes } = makeSection()
    expect(await section.save!('model', ' gpt-4o-transcribe ')).toBeUndefined()
    expect(writes).toEqual([{ model: 'gpt-4o-transcribe' }])
  })

  test('空模型当场拒：不能让界面画着麦克风钮却永远发不出去', async () => {
    const { section, writes } = makeSection()
    failureOf(await section.save!('model', '   '))
    failureOf(await section.save!('model', 123))
    expect(writes).toEqual([])
  })

  test('模型名超长当场拒', async () => {
    const { section, writes } = makeSection()
    const failure = failureOf(await section.save!('model', 'm'.repeat(VOICE_MODEL_MAX + 1)))
    expect(failure).toContain(String(VOICE_MODEL_MAX))
    expect(writes).toEqual([])
  })

  test('语言只认三档，认不出的当场拒（不静默退回 auto）', async () => {
    const { section, writes } = makeSection()
    expect(await section.save!('language', 'zh')).toBeUndefined()
    expect(await section.save!('language', 'auto')).toBeUndefined()
    failureOf(await section.save!('language', 'ja'))
    failureOf(await section.save!('language', ''))
    expect(writes).toEqual([{ language: 'zh' }, { language: 'auto' }])
  })
})

describe('save：单次上限', () => {
  test('区间内的整数与数字字符串都收', async () => {
    const { section, writes } = makeSection()
    expect(await section.save!('maxSeconds', 30)).toBeUndefined()
    expect(await section.save!('maxSeconds', '45')).toBeUndefined()
    expect(writes).toEqual([{ maxSeconds: 30 }, { maxSeconds: 45 }])
  })

  test('越界与垃圾当场拒，不悄悄夹成边界值', async () => {
    const { section, writes } = makeSection()
    failureOf(await section.save!('maxSeconds', 1))
    failureOf(await section.save!('maxSeconds', 99999))
    failureOf(await section.save!('maxSeconds', 'abc'))
    failureOf(await section.save!('maxSeconds', Number.NaN))
    expect(writes).toEqual([])
  })

  test('小数四舍五入到整秒', async () => {
    const { section, writes } = makeSection()
    expect(await section.save!('maxSeconds', 30.6)).toBeUndefined()
    expect(writes).toEqual([{ maxSeconds: 31 }])
  })

  test('deepseek 通道拒掉超过 120 秒的值：服务端会 413，不如当场说', async () => {
    const { section, writes } = makeSection()
    failureOf(await section.save!('maxSeconds', 300))
    expect(writes).toEqual([])
  })
})

describe('save：火山凭据与通道', () => {
  test('通道接受 volcengine', async () => {
    const { section, writes } = makeSection()
    expect(await section.save!('channel', 'volcengine')).toBeUndefined()
    expect(writes).toEqual([{ channel: 'volcengine' }])
  })

  test('通道接受 local；未知通道仍被拒', async () => {
    const { section, writes } = makeSection()
    expect(await section.save!('channel', 'local')).toBeUndefined()
    expect(writes).toEqual([{ channel: 'local' }])
    failureOf(await section.save!('channel', 'bogus'))
    expect(writes).toEqual([{ channel: 'local' }])
  })

  test('凭据去掉首尾空白；空串合法（清除）', async () => {
    const { section, writes } = makeSection({ channel: 'volcengine' })
    expect(await section.save!('appId', ' app-1 ')).toBeUndefined()
    expect(await section.save!('accessToken', 'token-1')).toBeUndefined()
    expect(await section.save!('apiKey', '')).toBeUndefined()
    expect(writes).toEqual([{ appId: 'app-1' }, { accessToken: 'token-1' }, { apiKey: '' }])
  })

  test('超长凭据当场拒；资源 id 空串回落缺省值', async () => {
    const { section, writes } = makeSection({ channel: 'volcengine' })
    failureOf(await section.save!('accessToken', 't'.repeat(5000)))
    expect(writes).toEqual([])
    expect(await section.save!('resourceId', '  ')).toBeUndefined()
    expect(writes).toEqual([{ resourceId: 'volc.bigasr.sauc.duration' }])
  })
})

describe('save：认不出的键', () => {
  test('返回一句原因，不写任何东西', async () => {
    const { section, writes } = makeSection()
    const failure = failureOf(await section.save!('nope', 'x'))
    expect(failure).toContain('nope')
    expect(writes).toEqual([])
  })
})
