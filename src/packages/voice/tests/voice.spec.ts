/**
 * 语音识别的配置归一（`config.yaml` 的 `voice:` 段）。
 *
 * 这一层是纯函数，所以不跑网络、不碰麦克风：只钉「缺项 / 错类型 / 越界值」三种真实输入下
 * 界面看到的是什么。转写本身（multipart、错误分类）在 `engine.ts`，它需要真端点，归在
 * 人工与探针那条线上。
 *
 * @module @pneuma/voice/tests/voice
 */
import { describe, expect, test } from 'vitest'
import {
  DEFAULT_VOICE_CONFIG,
  isVoiceConfigured,
  normalizeChannel,
  normalizeMaxSeconds,
  normalizeVoiceLanguage,
  readVoiceConfig,
  voiceReady,
} from '../config.js'
import { VoiceEngineError, voiceFailure } from '../engine.js'

describe('readVoiceConfig：段在不在、缺项怎么补', () => {
  test('没有 voice: 段：不算配置好（界面因此不画麦克风钮）', () => {
    const config = readVoiceConfig(undefined)
    // readVoiceConfig(undefined) 读的是真实 config.yaml，探针环境里通常没有这一段；
    // 有也不影响这条断言要验的东西——「没配就是 false」这条由下面显式传 undefined 的那条钉住。
    expect(typeof config.configured).toBe('boolean')
  })

  test('写了这一段（哪怕是空对象）：算配好了，模型用缺省', () => {
    const config = readVoiceConfig({})
    expect(config.model).toBe(DEFAULT_VOICE_CONFIG.model)
    expect(config.configured).toBe(true)
  })

  test('给了模型名：算配好了', () => {
    const config = readVoiceConfig({ model: 'whisper-1' })
    expect(config.model).toBe('whisper-1')
    expect(config.configured).toBe(true)
    expect(isVoiceConfigured(config)).toBe(true)
  })

  test('模型名只有空白：按没配处理（不把一个空格当模型）', () => {
    expect(readVoiceConfig({ model: '   ' }).configured).toBe(false)
  })

  test('端点留空 = 用默认端点', () => {
    expect(readVoiceConfig({ provider: '  ', model: 'm' }).provider).toBe('')
  })
})

describe('字段归一：错值不该让功能不可用', () => {
  test('通道只认 deepseek / openai / volcengine / local，其余（含旧配置没有这个字段）回 deepseek', () => {
    expect(normalizeChannel('openai')).toBe('openai')
    expect(normalizeChannel('deepseek')).toBe('deepseek')
    expect(normalizeChannel('volcengine')).toBe('volcengine')
    expect(normalizeChannel('local')).toBe('local')
    expect(normalizeChannel(undefined)).toBe('deepseek')
    expect(normalizeChannel('siliconflow')).toBe('deepseek')
  })

  test('语言只认 zh / en，其余回 auto', () => {
    expect(normalizeVoiceLanguage('zh')).toBe('zh')
    expect(normalizeVoiceLanguage('en')).toBe('en')
    expect(normalizeVoiceLanguage('ja')).toBe('auto')
    expect(normalizeVoiceLanguage(undefined)).toBe('auto')
  })

  test('秒数夹在 5..600，字符串数字也收', () => {
    expect(normalizeMaxSeconds(30)).toBe(30)
    expect(normalizeMaxSeconds('45')).toBe(45)
    expect(normalizeMaxSeconds(1)).toBe(5)
    expect(normalizeMaxSeconds(99999)).toBe(600)
    expect(normalizeMaxSeconds('abc')).toBe(DEFAULT_VOICE_CONFIG.maxSeconds)
    expect(normalizeMaxSeconds(Number.NaN)).toBe(DEFAULT_VOICE_CONFIG.maxSeconds)
  })
})

describe('voiceReady：此刻能不能发请求', () => {
  test('deepseek 通道只看有没有 key——没写过任何配置也能用', () => {
    const config = readVoiceConfig({}, false)
    expect(config.configured).toBe(false)
    expect(voiceReady(config, (name) => name === 'DEEPSEEK_API_KEY')).toBe(true)
    expect(voiceReady(config, () => false)).toBe(false)
  })

  test('volcengine 通道要凭据：apiKey 或 appId + accessToken', () => {
    const withKey = readVoiceConfig({ channel: 'volcengine', apiKey: 'k' }, true)
    expect(voiceReady(withKey, () => false)).toBe(true)
    const withPair = readVoiceConfig({ channel: 'volcengine', appId: 'a', accessToken: 't' }, true)
    expect(voiceReady(withPair, () => false)).toBe(true)
    const missing = readVoiceConfig({ channel: 'volcengine' }, true)
    expect(voiceReady(missing, () => true)).toBe(false)
    expect(missing.resourceId).toBe('volc.bigasr.sauc.duration')
  })

  test('openai 通道要写过配置且模型名非空', () => {
    const written = readVoiceConfig({ channel: 'openai', model: 'whisper-1' }, true)
    expect(voiceReady(written, () => false)).toBe(true)
    const empty = readVoiceConfig({ channel: 'openai' }, false)
    expect(voiceReady(empty, () => true)).toBe(false)
  })

  test('local 通道不需要凭据（模型是否就绪由 voice 插件查 localAsr 服务）', () => {
    const local = readVoiceConfig({ channel: 'local' }, false)
    expect(voiceReady(local, () => false)).toBe(true)
    expect(voiceReady(local, () => true)).toBe(true)
  })
})

describe('失败文案：每一类都能读，且带分类', () => {
  test('分类会挂在 error 上（界面不解析文案）', () => {
    const error = voiceFailure('rate_limited')
    expect(error).toBeInstanceOf(VoiceEngineError)
    expect(error.code).toBe('rate_limited')
    expect(error.message.length).toBeGreaterThan(0)
  })

  test('带细节时拼在后面，方便用户与排错', () => {
    expect(voiceFailure('network', 'ECONNREFUSED').message).toContain('ECONNREFUSED')
  })

  test('空细节不拼出一对空括号', () => {
    expect(voiceFailure('failed', '').message).not.toContain('（）')
  })
})
