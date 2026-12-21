/**
 * Qwen-Omni-Realtime 适配器与 Provider 注册表的单元测试（不连真实网络）。
 *
 * 前置：`pnpm run build`（import 的是 lib/ 产物）。
 * 单独跑：node src/packages/live-computer/tests/qwen-realtime.test.mjs
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

// DSC_HOME 在 core/path-policy 模块加载时算死：必须先改环境再动态 import 被测模块
const HOME = mkdtempSync(join(tmpdir(), 'dsc-qwen-realtime-'))
const OLD_HOME = process.env.DSC_HOME
process.env.DSC_HOME = HOME

const {
  extractPartialAnnotations,
  normalizeQwenEvent,
  qwenRealtimeUrl,
  qwenSessionUpdate,
  sanitizeAudioBase64,
  sanitizeImageBase64,
  QwenRealtimeSession,
} = await import('../../../../lib/packages/live-computer/qwen-realtime.js')
const {
  listRealtimeProviders,
  normalizeRealtimeProvider,
  providerCredential,
  resolveRealtimeModel,
  DEFAULT_QWEN_MODEL,
} = await import('../../../../lib/packages/live-computer/providers.js')
const { DEFAULTS, resolveLiveConfig } = await import('../../../../lib/packages/live-computer/config.js')
const { createLiveSection } = await import('../../../../lib/packages/live-computer/settings.js')
const {
  buildWakeInstructions,
  matchWakePhrase,
  normalizeWakeText,
  wakePhraseCandidates,
} = await import('../../../../lib/packages/live-computer/wake.js')

/** 假 WebSocket：记录发出的 JSON 帧，可手动触发 open/message/close。 */
function fakeSocket() {
  const listeners = new Map()
  const sent = []
  const socket = {
    readyState: 0,
    sent,
    send(data) {
      sent.push(JSON.parse(data))
    },
    close() {
      socket.readyState = 3
      for (const fn of listeners.get('close') ?? []) fn(1000, 'closed')
    },
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(fn)
      return socket
    },
    emit(event, ...args) {
      if (event === 'open') socket.readyState = 1
      for (const fn of listeners.get(event) ?? []) fn(...args)
    },
    message(payload) {
      socket.emit('message', Buffer.from(JSON.stringify(payload)))
    },
  }
  return socket
}

test('设置分区：实时 provider / 模型 / 空间 / 音色 / 指令字段可读写，恢复的高级键可见，非法 provider 被拒', () => {
  const patches = []
  const section = createLiveSection({
    getConfig: () => resolveLiveConfig({}),
    status: () => ({
      planner: 'realtime',
      provider: 'qwen',
      model: DEFAULT_QWEN_MODEL,
      configured: true,
      koffi: { available: true },
    }),
    stop: async () => {},
    saveConfig: (patch) => patches.push(patch),
  })
  const fields = section.fields().map((field) => field.key).filter(Boolean)
  for (const key of [
    'realtimeProvider',
    'realtimeModel',
    'captureDisplay',
    'videoFps',
    'micEnabled',
    'systemAudio',
    'readback',
    'idleTimeoutSeconds',
    'confirmTimeoutSeconds',
    'wakeWordEnabled',
    'wakeWordPhrase',
    'wakeWordAsr',
    'model',
  ]) {
    assert.ok(fields.includes(key), `缺少设置字段 ${key}`)
  }
  for (const key of [
    'qwenWorkspaceId',
    'qwenWsTemplate',
    'realtimeVoice',
    'realtimeInstructions',
    'context',
    'micDevice',
    'frameFreshnessMs',
    'provider',
  ]) {
    const field = section.fields().find((item) => item.key === key)
    assert.ok(field, `恢复的高级字段缺失：${key}`)
    assert.equal(field.advanced, true, `${key} 应放在高级组`)
  }
  const actions = section.fields().filter((field) => field.type === 'button').map((field) => field.action)
  assert.deepEqual(actions, ['check-live'])
  assert.ok(!section.fields().some((field) => field.type === 'info' && field.text?.includes('koffi')))
  assert.ok(section.save('realtimeProvider', 'bogus'))
  assert.equal(patches.length, 0)
  assert.equal(section.save('realtimeProvider', 'qwen'), undefined)
  assert.deepEqual(patches.at(-1), { realtimeProvider: 'qwen' })
  assert.equal(section.save('realtimeModel', ''), '模型名不能为空。')
  assert.equal(section.save('realtimeModel', 'qwen3.5-omni-flash-realtime'), undefined)
  assert.deepEqual(patches.at(-1), { realtimeModel: 'qwen3.5-omni-flash-realtime' })
  assert.equal(section.save('qwenWorkspaceId', ' ws-1 '), undefined)
  assert.deepEqual(patches.at(-1), { qwenWorkspaceId: 'ws-1' })
  assert.equal(section.save('realtimeVoice', 'Cherry'), undefined)
  assert.deepEqual(patches.at(-1), { realtimeVoice: 'Cherry' })
  assert.equal(section.save('realtimeInstructions', '简短回答'), undefined)
  assert.deepEqual(patches.at(-1), { realtimeInstructions: '简短回答' })
  assert.equal(section.save('context', '我在写周报'), undefined)
  assert.deepEqual(patches.at(-1), { context: '我在写周报' })
  assert.ok(section.save('captureDisplay', 'weird'))
  assert.equal(section.save('captureDisplay', 'all'), undefined)
  assert.deepEqual(patches.at(-1), { captureDisplay: 'all' })
  assert.ok(section.save('videoFps', 100))
  assert.equal(section.save('videoFps', 20), undefined)
  assert.deepEqual(patches.at(-1), { videoFps: 20 })
  assert.equal(section.save('micEnabled', false), undefined)
  assert.deepEqual(patches.at(-1), { micEnabled: false })
  assert.equal(section.save('micDevice', ' Microphone (Realtek) '), undefined)
  assert.deepEqual(patches.at(-1), { micDevice: 'Microphone (Realtek)' })
  assert.equal(section.save('systemAudio', true), undefined)
  assert.deepEqual(patches.at(-1), { systemAudio: true })
  assert.equal(section.save('readback', true), undefined)
  assert.deepEqual(patches.at(-1), { readback: true })
  assert.ok(section.save('idleTimeoutSeconds', -1))
  assert.equal(section.save('idleTimeoutSeconds', 0), undefined)
  assert.deepEqual(patches.at(-1), { idleTimeoutSeconds: 0 })
  assert.ok(section.save('confirmTimeoutSeconds', 5))
  assert.equal(section.save('confirmTimeoutSeconds', 90), undefined)
  assert.deepEqual(patches.at(-1), { confirmTimeoutSeconds: 90 })
  assert.ok(section.save('frameFreshnessMs', 100))
  assert.equal(section.save('frameFreshnessMs', ''), undefined)
  assert.deepEqual(patches.at(-1), { frameFreshnessMs: null })
  assert.equal(section.save('frameFreshnessMs', 2500), undefined)
  assert.deepEqual(patches.at(-1), { frameFreshnessMs: 2500 })
  assert.equal(section.save('wakeWordEnabled', true), undefined)
  assert.deepEqual(patches.at(-1), { wakeWordEnabled: true })
  assert.equal(section.save('wakeWordPhrase', '嘿 看屏幕'), undefined)
  assert.deepEqual(patches.at(-1), { wakeWordPhrase: '嘿 看屏幕' })
  assert.equal(section.save('wakeWordPhrase', '   '), '唤醒词不能为空。')
  assert.equal(section.save('wakeWordPhrase', '  !!!  '), '唤醒词至少包含一个字母、数字或汉字（标点与空格不计）。')
  assert.match(section.save('wakeWordPhrase', 'ok') ?? '', /至少需要 3/)
  assert.match(section.save('wakeWordPhrase', '好') ?? '', /至少需要 3/)
  assert.ok(section.save('wakeWordAsr', 'bogus'))
  assert.equal(section.save('wakeWordAsr', 'local'), undefined)
  assert.deepEqual(patches.at(-1), { wakeWordAsr: 'local' })
  assert.equal(section.save('wakeWordAsr', 'qwen'), undefined)
  assert.deepEqual(patches.at(-1), { wakeWordAsr: 'qwen' })
  assert.equal(section.save('wakeWordAsr', 'auto'), undefined)
  assert.deepEqual(patches.at(-1), { wakeWordAsr: 'auto' })
  const values = section.values()
  assert.equal(values.realtimeProvider, 'auto')
  assert.equal(values.realtimeModel, DEFAULT_QWEN_MODEL)
  assert.equal(values.context, '')
  assert.equal(values.videoFps, 15)
  assert.equal(values.idleTimeoutSeconds, 120)
  assert.equal(values.confirmTimeoutSeconds, 60)
  assert.equal(values.frameFreshnessMs, 1500)
  assert.equal(values.wakeWordEnabled, false)
  assert.equal(values.wakeWordPhrase, 'hey skydive')
  assert.equal(values.wakeWordAsr, 'auto')
  for (const key of [
    'provider',
    'realtimeVoice',
    'qwenWorkspaceId',
    'qwenWsTemplate',
    'realtimeInstructions',
    'context',
    'micDevice',
    'frameFreshnessMs',
  ]) {
    assert.ok(key in values, `values() 缺少恢复的高级键 ${key}`)
  }
  // 恢复的键可编辑 / 可清空
  assert.equal(section.save('provider', ''), undefined)
  assert.deepEqual(patches.at(-1), { provider: '' })
  assert.equal(section.save('qwenWorkspaceId', 'ws-2'), undefined)
  assert.deepEqual(patches.at(-1), { qwenWorkspaceId: 'ws-2' })
  assert.equal(section.save('context', ''), undefined)
  assert.deepEqual(patches.at(-1), { context: '' })
})

test('配置默认值与 provider 选择（可自由更换模型）', () => {
  const config = resolveLiveConfig({})
  assert.equal(config.realtimeProvider, DEFAULTS.realtimeProvider)
  assert.equal(config.realtimeModel, DEFAULT_QWEN_MODEL)
  assert.equal(config.frameFreshnessMs, 1500)
  assert.equal(config.wakeWordEnabled, false)
  assert.equal(config.wakeWordPhrase, 'hey skydive')
  assert.equal(config.wakeWordAsr, 'auto')
  assert.equal(resolveLiveConfig({ wakeWordPhrase: '   ' }).wakeWordPhrase, 'hey skydive')
  assert.equal(resolveLiveConfig({ wakeWordPhrase: 'ok' }).wakeWordPhrase, 'hey skydive')
  assert.equal(resolveLiveConfig({ wakeWordPhrase: '小屏小屏' }).wakeWordPhrase, '小屏小屏')
  assert.equal(resolveLiveConfig({ wakeWordAsr: 'local' }).wakeWordAsr, 'local')
  assert.equal(resolveLiveConfig({ wakeWordAsr: 'bogus' }).wakeWordAsr, 'auto')
  assert.equal(resolveLiveConfig({ frameFreshnessMs: 50 }).frameFreshnessMs, 200)
  assert.equal(resolveLiveConfig({ frameFreshnessMs: 99999 }).frameFreshnessMs, 10000)
  assert.equal(resolveRealtimeModel({ ...config, realtimeModel: '' }), DEFAULT_QWEN_MODEL)
  assert.equal(resolveRealtimeModel({ ...config, realtimeModel: 'qwen3.5-omni-flash-realtime' }), 'qwen3.5-omni-flash-realtime')
  assert.equal(normalizeRealtimeProvider('auto'), 'auto')
  assert.equal(normalizeRealtimeProvider('qwen'), 'qwen')
  assert.equal(normalizeRealtimeProvider('bailian'), 'qwen')
  assert.equal(normalizeRealtimeProvider('fallback'), 'fallback')
  assert.equal(normalizeRealtimeProvider('deepseek'), 'fallback')
  assert.equal(normalizeRealtimeProvider('weird'), 'auto')
})

test('Provider 清单按 DASHSCOPE_API_KEY 判定可用，不泄露密钥', () => {
  const old = process.env.DASHSCOPE_API_KEY
  try {
    delete process.env.DASHSCOPE_API_KEY
    const config = resolveLiveConfig({ realtimeProvider: 'qwen' })
    const missing = providerCredential(config)
    assert.ok(missing.problem && missing.problem.includes('DASHSCOPE_API_KEY'))
    const listMissing = listRealtimeProviders(config)
    assert.equal(listMissing[0].id, 'qwen')
    assert.equal(listMissing[0].configured, false)
    assert.ok(listMissing[0].models.some((m) => m.id === 'qwen3.8-omni-flash-realtime'))
    process.env.DASHSCOPE_API_KEY = 'sk-test-not-secret'
    const ready = providerCredential(config)
    assert.equal(ready.problem, undefined)
    assert.equal(ready.value, 'sk-test-not-secret')
    const listReady = listRealtimeProviders(config)
    assert.equal(listReady[0].configured, true)
    assert.ok(!JSON.stringify(listReady).includes('sk-test-not-secret'))
  } finally {
    if (old === undefined) delete process.env.DASHSCOPE_API_KEY
    else process.env.DASHSCOPE_API_KEY = old
  }
})

test('WebSocket 地址：WorkspaceId 域名 / 默认 dashscope / 自定义模板', () => {
  const base = resolveLiveConfig({})
  const model = 'qwen3.8-omni-flash-realtime'
  assert.equal(
    qwenRealtimeUrl(base, model),
    `wss://dashscope.aliyuncs.com/api-ws/v1/realtime?model=${model}`,
  )
  const withWorkspace = resolveLiveConfig({ qwenWorkspaceId: 'ws-abc123' })
  assert.equal(
    qwenRealtimeUrl(withWorkspace, model),
    `wss://ws-abc123.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime?model=${model}`,
  )
  const templated = resolveLiveConfig({ qwenWsTemplate: 'wss://example.test/{workspaceId}/{model}' })
  assert.equal(qwenRealtimeUrl(templated, model), `wss://example.test//${model}`)
})

test('session.update：16k 输入 / 24k 输出 / server VAD / live_computer 工具', () => {
  const config = resolveLiveConfig({ realtimeVoice: 'Cherry' })
  const update = qwenSessionUpdate(config, '系统提示词', 'qwen3.8-omni-flash-realtime')
  assert.equal(update.type, 'session.update')
  const session = update.session
  assert.equal(session.instructions, '系统提示词')
  assert.equal(session.audio.input.format.sample_rate, 16000)
  assert.equal(session.audio.input.format.channels, 1)
  assert.equal(session.audio.output.format.sample_rate, 24000)
  assert.equal(session.audio.output.voice, 'Cherry')
  assert.equal(session.turn_detection.type, 'server_vad')
  assert.equal(session.tools.length, 1)
  assert.equal(session.tools[0].type, 'function')
  assert.equal(session.tools[0].name, 'live_computer')
  assert.equal(session.tools[0].parameters.type, 'object')
  const props = session.tools[0].parameters.properties
  for (const key of ['say', 'label', 'clearAnnotations', 'ingress', 'hold', 'directive', 'confirm', 'annotations', 'actions']) {
    assert.ok(props[key], `工具参数缺少 ${key}`)
  }
})

test('唤醒词：口令匹配（默认别名词边界 / 自定义短语）与唤醒 session.update', () => {
  assert.equal(normalizeWakeText(' Hey,  Sky-Dive!! '), 'heyskydive')
  assert.equal(matchWakePhrase('Hey Skydive!', 'hey skydive'), true)
  assert.equal(matchWakePhrase('hey, sky dive please', 'hey skydive'), true)
  assert.equal(matchWakePhrase('你好 skydive', 'hey skydive'), true)
  assert.equal(matchWakePhrase('嘿，斯盖戴夫', 'hey skydive'), false)
  assert.equal(matchWakePhrase('嘿 skydive', 'hey skydive'), true)
  assert.equal(matchWakePhrase('They skydive every weekend', 'hey skydive'), false)
  assert.equal(matchWakePhrase('theyskydive', 'hey skydive'), false)
  assert.equal(matchWakePhrase('sky diving is fun', 'hey skydive'), false)
  assert.equal(matchWakePhrase('hey there', 'hey skydive'), false)
  assert.equal(matchWakePhrase('Open the window', 'hey skydive'), false)
  assert.equal(matchWakePhrase('小屏小屏', '小屏小屏'), true)
  assert.equal(matchWakePhrase('请打开小屏小屏设置', '小屏小屏'), true)
  assert.equal(matchWakePhrase('Hey Skydive', '小屏小屏'), false)
  assert.equal(matchWakePhrase('ok', 'ok'), false, '过短口令不生效')
  assert.equal(wakePhraseCandidates('ok').length, 0)
  assert.equal(wakePhraseCandidates('hey skydive').includes('你好skydive'), true)
  assert.equal(wakePhraseCandidates('小屏小屏').includes('你好skydive'), false)
  const config = resolveLiveConfig({ realtimeVoice: 'Tina' })
  const update = qwenSessionUpdate(config, buildWakeInstructions('hey skydive'), 'qwen3.8-omni-flash-realtime', 'wake')
  assert.equal(update.type, 'session.update')
  const session = update.session
  assert.deepEqual(session.modalities, ['text'])
  assert.equal(session.turn_detection, null)
  assert.equal(session.tools, undefined)
  assert.equal(session.audio.input.format.sample_rate, 16000)
  assert.equal(session.input_audio_transcription.model, 'qwen3-asr-flash-realtime')
  assert.match(session.instructions, /hey skydive/)
})

test('唤醒模式会话：手动 append + commit 触发转写事件', () => {
  const socket = fakeSocket()
  const events = []
  const session = new QwenRealtimeSession({
    config: resolveLiveConfig({}),
    apiKey: 'sk-test',
    instructions: '唤醒词监听',
    mode: 'wake',
    onEvent: (event) => events.push(event),
    onToolCall: () => {
      throw new Error('唤醒模式不应调用工具')
    },
    socketFactory: () => socket,
  })
  session.connect()
  socket.emit('open')
  const update = socket.sent[0]
  assert.equal(update.type, 'session.update')
  assert.equal(update.session.turn_detection, null)
  assert.equal(update.session.tools, undefined)
  socket.message({ type: 'session.updated' })
  assert.equal(events.at(-1).type, 'ready')
  session.sendAudio('QUJD')
  session.commitAudioBuffer()
  assert.ok(socket.sent.some((msg) => msg.type === 'input_audio_buffer.append' && msg.audio === 'QUJD'))
  assert.ok(socket.sent.some((msg) => msg.type === 'input_audio_buffer.commit'))
  socket.message({
    type: 'conversation.item.input_audio_transcription.completed',
    transcript: 'Hey Skydive',
  })
  const transcript = events.find((event) => event.type === 'user-transcript' && event.final === true)
  assert.ok(transcript)
  assert.equal(transcript.text, 'Hey Skydive')
  session.close('测试结束')
})

test('normalizeQwenEvent：服务端事件归一成统一内部事件', () => {
  assert.deepEqual(normalizeQwenEvent({ type: 'input_audio_buffer.speech_started' }, 1), {
    type: 'speech-started',
    at: 1,
  })
  assert.deepEqual(normalizeQwenEvent({ type: 'input_audio_buffer.speech_stopped' }, 2), {
    type: 'speech-stopped',
    at: 2,
  })
  assert.deepEqual(
    normalizeQwenEvent({ type: 'conversation.item.input_audio_transcription.delta', delta: '你好' }, 3),
    { type: 'user-transcript', delta: '你好', at: 3 },
  )
  assert.deepEqual(
    normalizeQwenEvent({ type: 'conversation.item.input_audio_transcription.completed', transcript: '你好吗' }, 4),
    { type: 'user-transcript', text: '你好吗', final: true, at: 4 },
  )
  assert.deepEqual(normalizeQwenEvent({ type: 'response.audio_transcript.delta', delta: '好的' }, 5), {
    type: 'assistant-delta',
    delta: '好的',
    at: 5,
  })
  assert.deepEqual(normalizeQwenEvent({ type: 'response.audio_transcript.done', transcript: '好的' }, 6), {
    type: 'assistant-done',
    text: '好的',
    final: true,
    at: 6,
  })
  assert.deepEqual(normalizeQwenEvent({ type: 'response.audio.delta', delta: 'AAAA' }, 7), {
    type: 'audio-delta',
    audio: 'AAAA',
    sampleRate: 24000,
    at: 7,
  })
  assert.deepEqual(normalizeQwenEvent({ type: 'response.audio.done' }, 8), { type: 'audio-done', at: 8 })
  assert.deepEqual(normalizeQwenEvent({ type: 'error', error: { message: '坏了' } }, 9), {
    type: 'error',
    error: '坏了',
    message: '坏了',
    at: 9,
  })
  assert.equal(normalizeQwenEvent({ type: 'response.audio_transcript.delta', delta: '' }), null)
  assert.equal(normalizeQwenEvent({ type: 'unknown.event' }), null)
  assert.equal(normalizeQwenEvent({ type: 'response.done', response: { usage: { total_tokens: 5 } } }, 10).type, 'usage')
})

test('音频/图片 base64 校验：去 data URL 前缀、拒绝超限与非法字符；190KB JPEG 编码后可通过', () => {
  assert.equal(sanitizeImageBase64('data:image/jpeg;base64,QUJD'), 'QUJD')
  assert.throws(() => sanitizeImageBase64('not base64!!'), /base64/)
  assert.throws(() => sanitizeImageBase64('A'.repeat(260 * 1024)), /250KB/)
  // 190KB 原始 JPEG → base64 约 253.3KB，低于 250KiB 上限（与 ui-methods 400KB JSON 规格一致）
  const encoded190k = 'A'.repeat(4 * Math.ceil(190_000 / 3))
  assert.equal(encoded190k.length, 253_336)
  assert.equal(sanitizeImageBase64(encoded190k).length, 253_336)
  assert.equal(sanitizeAudioBase64('QUJD'), 'QUJD')
  assert.throws(() => sanitizeAudioBase64(''), /音频块/)
})

test('会话流程：session.created → session.update → session.updated → ready；音频/图片排队', () => {
  const socket = fakeSocket()
  const events = []
  const calls = []
  const session = new QwenRealtimeSession({
    config: resolveLiveConfig({ qwenWorkspaceId: 'ws-test' }),
    apiKey: 'sk-test',
    instructions: '你是助手',
    onEvent: (event) => events.push(event),
    onToolCall: (call) => calls.push(call),
    socketFactory: (url, options) => {
      assert.equal(url, 'wss://ws-test.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime?model=qwen3.8-omni-flash-realtime')
      assert.equal(options.headers.Authorization, 'Bearer sk-test')
      return socket
    },
  })
  session.connect()
  assert.equal(socket.sent.length, 0)
  socket.emit('open')
  // 有些服务端不发 session.created 时也兜底发 update
  assert.equal(socket.sent[0].type, 'session.update')
  socket.message({ type: 'session.created', session: { id: 's1' } })
  assert.ok(socket.sent.some((msg) => msg.type === 'session.update'))
  socket.message({ type: 'session.updated' })
  assert.equal(events.at(-1).type, 'ready')

  // 音频之前先发图片：先补一块静音音频再发图（服务端要求先有音频）
  session.sendImage('QUJD', { x: 0, y: 0, width: 1920, height: 1080 })
  assert.ok(socket.sent.some((msg) => msg.type === 'input_audio_buffer.append'))
  const imageIndex = socket.sent.findIndex((msg) => msg.type === 'input_image_buffer.append' && msg.image === 'QUJD')
  const audioIndex = socket.sent.findIndex((msg) => msg.type === 'input_audio_buffer.append')
  assert.ok(imageIndex > audioIndex && audioIndex >= 0)
  assert.deepEqual(session.screen, { x: 0, y: 0, width: 1920, height: 1080 })
  session.sendAudio('QUJD')
  assert.ok(socket.sent.some((msg) => msg.type === 'input_audio_buffer.append' && msg.audio === 'QUJD'))
  session.sendImage('REVG')
  assert.ok(socket.sent.some((msg) => msg.type === 'input_image_buffer.append' && msg.image === 'REVG'))

  // 用户打断：response.created 后 speech_started 触发 response.cancel
  socket.message({ type: 'response.created', response: { id: 'r1' } })
  socket.message({ type: 'input_audio_buffer.speech_started' })
  assert.ok(socket.sent.some((msg) => msg.type === 'response.cancel'))
  assert.ok(events.some((event) => event.type === 'speech-started'))
  socket.close()
  assert.equal(events.at(-1).type, 'closed')
})

test('voice-activity：用户说话起止与助手音频起止都推送归一事件', () => {
  const socket = fakeSocket()
  const events = []
  const session = new QwenRealtimeSession({
    config: resolveLiveConfig({}),
    apiKey: 'sk-test',
    instructions: 'x',
    onEvent: (event) => events.push(event),
    onToolCall: () => {},
    socketFactory: () => socket,
  })
  session.connect()
  socket.emit('open')
  socket.message({ type: 'session.updated' })
  events.length = 0

  socket.message({ type: 'input_audio_buffer.speech_started' })
  assert.deepEqual(
    events.filter((event) => event.type === 'voice-activity'),
    [{ type: 'voice-activity', active: true, source: 'user', at: events.find((event) => event.type === 'voice-activity').at }],
  )
  socket.message({ type: 'input_audio_buffer.speech_stopped' })
  const afterUser = events.filter((event) => event.type === 'voice-activity')
  assert.equal(afterUser.length, 2)
  assert.equal(afterUser[1].active, false)
  assert.equal(afterUser[1].source, 'user')
  assert.ok(events.some((event) => event.type === 'speech-stopped'))

  socket.message({ type: 'response.created', response: { id: 'r1' } })
  socket.message({ type: 'response.audio.delta', delta: 'AAAA' })
  socket.message({ type: 'response.audio.delta', delta: 'BBBB' })
  socket.message({ type: 'response.audio.done' })
  const assistantEvents = events.filter((event) => event.type === 'voice-activity' && event.source === 'assistant')
  assert.deepEqual(
    assistantEvents.map((event) => event.active),
    [true, false],
    '重复 audio.delta 不重复推送 active=true',
  )
  socket.close()
})

test('文字输入、工具调用聚合与 function_call_output 回填', () => {
  const socket = fakeSocket()
  const events = []
  const calls = []
  const session = new QwenRealtimeSession({
    config: resolveLiveConfig({}),
    apiKey: 'sk-test',
    instructions: '你是助手',
    onEvent: (event) => events.push(event),
    onToolCall: (call) => calls.push(call),
    socketFactory: () => socket,
  })
  session.connect()
  socket.emit('open')
  socket.message({ type: 'session.updated' })

  session.sendText('把浏览器设置改成深色')
  assert.ok(socket.sent.some((msg) => msg.type === 'conversation.item.create' && msg.item.role === 'user'))
  assert.ok(socket.sent.some((msg) => msg.type === 'response.create'))

  // 流式工具参数：output_item.added → function_call_arguments.delta/done
  socket.message({
    type: 'response.output_item.added',
    item: { id: 'item_1', type: 'function_call', call_id: 'call_1', name: 'live_computer', arguments: '' },
  })
  socket.message({
    type: 'response.function_call_arguments.delta',
    item_id: 'item_1',
    call_id: 'call_1',
    name: 'live_computer',
    delta: '{"say":"好的","annotations":[],',
  })
  socket.message({
    type: 'response.function_call_arguments.done',
    item_id: 'item_1',
    call_id: 'call_1',
    arguments: '"actions":[{"type":"click","x":100,"y":200}]}',
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].callId, 'call_1')
  assert.equal(calls[0].name, 'live_computer')
  assert.match(calls[0].arguments, /"x":100/)

  session.sendToolOutput('call_1', { ok: true, executed: ['点击 (100, 200)'] })
  const output = socket.sent.find((msg) => msg.type === 'conversation.item.create' && msg.item?.type === 'function_call_output')
  assert.ok(output)
  assert.equal(output.item.call_id, 'call_1')
  assert.match(output.item.output, /"ok":true/)
  const creates = socket.sent.filter((msg) => msg.type === 'response.create')
  assert.ok(creates.length >= 2)
})

test('工具调用去重与 output_item.done 作为兜底路径', () => {
  const socket = fakeSocket()
  const calls = []
  const session = new QwenRealtimeSession({
    config: resolveLiveConfig({}),
    apiKey: 'sk-test',
    instructions: 'x',
    onEvent: () => {},
    onToolCall: (call) => calls.push(call),
    socketFactory: () => socket,
  })
  session.connect()
  socket.emit('open')
  socket.message({
    type: 'response.output_item.done',
    item: { id: 'item_2', type: 'function_call', call_id: 'call_2', name: 'live_computer', arguments: '{"say":"看一眼","annotations":[],"actions":[]}' },
  })
  assert.equal(calls.length, 1)
  socket.message({
    type: 'response.output_item.done',
    item: { id: 'item_2', type: 'function_call', call_id: 'call_2', name: 'live_computer', arguments: '{"say":"看一眼","annotations":[],"actions":[]}' },
  })
  assert.equal(calls.length, 1)
})

test('连接超时：服务端迟迟不发 session.updated 时给出错误并关闭', async () => {
  const socket = fakeSocket()
  const events = []
  const session = new QwenRealtimeSession({
    config: resolveLiveConfig({}),
    apiKey: 'sk-test',
    instructions: 'x',
    onEvent: (event) => events.push(event),
    onToolCall: () => {},
    socketFactory: () => socket,
    connectTimeoutMs: 20,
  })
  session.connect()
  socket.emit('open')
  await new Promise((resolve) => setTimeout(resolve, 60))
  assert.ok(events.some((event) => event.type === 'error' && /超时/.test(event.error)))
  assert.equal(events.at(-1).type, 'closed')
})

test('extractPartialAnnotations：从流式参数里预览已闭合标注与未闭合 ink 点列', () => {
  const partial =
    '{"say":"画线","annotations":[{"type":"box","x":100,"y":120,"width":80,"height":40,"text":"按钮"},' +
    '{"type":"ink","points":[{"x":10,"y":20},{"x":30,"y":40},{"x":50,"y":60}'
  const annotations = extractPartialAnnotations(partial)
  assert.equal(annotations.length, 2)
  assert.equal(annotations[0].type, 'box')
  assert.equal(annotations[0].text, '按钮')
  assert.equal(annotations[1].type, 'ink')
  assert.deepEqual(annotations[1].points, [
    { x: 10, y: 20 },
    { x: 30, y: 40 },
    { x: 50, y: 60 },
  ])
  assert.deepEqual(extractPartialAnnotations('{"say":"没有标注"}'), [])
  assert.deepEqual(extractPartialAnnotations('not json'), [])
})

test('流式工具参数：annotations-preview 在 delta 期间推送', () => {
  const socket = fakeSocket()
  const events = []
  const session = new QwenRealtimeSession({
    config: resolveLiveConfig({}),
    apiKey: 'sk-test',
    instructions: 'x',
    onEvent: (event) => events.push(event),
    onToolCall: () => {},
    socketFactory: () => socket,
  })
  session.connect()
  socket.emit('open')
  socket.message({ type: 'session.updated' })
  socket.message({
    type: 'response.output_item.added',
    item: { id: 'item_1', type: 'function_call', call_id: 'call_1', name: 'live_computer', arguments: '' },
  })
  socket.message({
    type: 'response.function_call_arguments.delta',
    item_id: 'item_1',
    call_id: 'call_1',
    delta: '{"say":"画线","annotations":[{"type":"ink","points":[{"x":10,"y":20},{"x":30,"y":40}]}]',
  })
  const preview = events.find((event) => event.type === 'annotations-preview')
  assert.ok(preview)
  assert.equal(preview.annotations?.[0]?.type, 'ink')
  assert.deepEqual(preview.annotations?.[0]?.points, [
    { x: 10, y: 20 },
    { x: 30, y: 40 },
  ])
})

test('sendContext：只追加会话上下文，不主动触发 response.create', () => {
  const socket = fakeSocket()
  const session = new QwenRealtimeSession({
    config: resolveLiveConfig({}),
    apiKey: 'sk-test',
    instructions: 'x',
    onEvent: () => {},
    onToolCall: () => {},
    socketFactory: () => socket,
  })
  session.connect()
  socket.emit('open')
  socket.sent.length = 0
  session.sendContext('[Updated session context — apply for the rest of this session]:\n我在写周报')
  assert.equal(socket.sent.length, 1)
  assert.equal(socket.sent[0].type, 'conversation.item.create')
  assert.match(socket.sent[0].item.content[0].text, /我在写周报/)
  assert.equal(socket.sent.some((msg) => msg.type === 'response.create'), false)
})

test('连接边角：同步构造失败补 closed 事件；关闭后的迟到 error 被忽略', () => {
  const events = []
  const failed = new QwenRealtimeSession({
    config: resolveLiveConfig({}),
    apiKey: 'sk-test',
    instructions: 'x',
    onEvent: (event) => events.push(event),
    onToolCall: () => {},
    socketFactory: () => {
      throw new Error('非法 WebSocket 地址')
    },
  })
  assert.throws(() => failed.connect(), /非法 WebSocket 地址/)
  assert.equal(failed.state, 'closed')
  assert.equal(events[0]?.type, 'error')
  assert.equal(events.at(-1)?.type, 'closed')
  assert.match(events.at(-1)?.message ?? '', /非法 WebSocket 地址/)

  const socket = fakeSocket()
  const late = []
  const session = new QwenRealtimeSession({
    config: resolveLiveConfig({}),
    apiKey: 'sk-test',
    instructions: 'x',
    onEvent: (event) => late.push(event),
    onToolCall: () => {},
    socketFactory: () => socket,
  })
  session.connect()
  socket.emit('open')
  session.close('用户停止')
  const before = late.length
  socket.emit('error', new Error('迟到的握手错误'))
  socket.message({ type: 'error', error: { message: '迟到的服务端错误' } })
  assert.equal(late.length, before, '关闭后的迟到事件不再转发')
  assert.equal(late.some((event) => event.type === 'error'), false)
})

test('音频背压：socket 缓冲超过阈值时丢弃并计数、写 log 事件', () => {
  const socket = fakeSocket()
  const events = []
  const session = new QwenRealtimeSession({
    config: resolveLiveConfig({}),
    apiKey: 'sk-test',
    instructions: 'x',
    onEvent: (event) => events.push(event),
    onToolCall: () => {},
    socketFactory: () => socket,
  })
  session.connect()
  socket.emit('open')
  socket.message({ type: 'session.updated' })
  socket.sent.length = 0
  socket.bufferedAmount = 300 * 1024
  session.sendAudio('QUJD')
  assert.equal(socket.sent.length, 0, '缓冲超限时不发送音频')
  assert.equal(session.audioDropped, 1)
  assert.equal(session.droppedAudio, 1)
  assert.ok(events.some((event) => event.type === 'log' && event.message.includes('丢弃')))
  socket.bufferedAmount = 0
  session.sendAudio('QUJD')
  assert.equal(socket.sent.length, 1)
  assert.equal(session.audioDropped, 1)
})

test('清理临时目录与环境', () => {
  if (OLD_HOME === undefined) delete process.env.DSC_HOME
  else process.env.DSC_HOME = OLD_HOME
  rmSync(HOME, { recursive: true, force: true })
})
