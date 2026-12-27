/**
 * 两条识别通道的请求形状与失败分类。
 *
 * 为什么值得单独钉：404 在上一版被归进「其它」，界面于是说「请重试」——用户照做一万次
 * 也还是 404。这里把「哪个状态码属于哪一类」和「请求打到哪个地址、带什么字段」分开验，
 * 任何一边写错都能当场看出来。
 *
 * @module @pneuma/voice/tests/engine-channels
 */
import { afterEach, describe, expect, test, vi } from 'vitest'
import { transcribeAudio, VoiceEngineError } from '../engine.js'

/** 换掉全局 fetch，记下调用参数，回一个固定响应。 */
function stubFetch(make: () => Response): { url: string; init: RequestInit }[] {
  const calls: { url: string; init: RequestInit }[] = []
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
    calls.push({ url, init })
    return Promise.resolve(make())
  })
  return calls
}

/** 一段合法的空 WAV（44 字节头）：引擎只看字节，不解析内容。 */
const WAV = Buffer.alloc(44)

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('deepseek 通道：请求打到 DeepSeek 官方接口', () => {
  test('URL 是 <origin>/v1/tools/asr，baseUrl 结尾斜杠不会拼出双斜杠', async () => {
    const calls = stubFetch(() => json({ text: '你好', duration_ms: 1200 }))
    const result = await transcribeAudio({
      channel: 'deepseek',
      baseUrl: 'https://api.deepseek.com/',
      apiKey: 'k',
      audio: WAV,
    })
    expect(result.text).toBe('你好')
    expect(calls[0].url).toBe('https://api.deepseek.com/v1/tools/asr')
    expect(calls[0].init.method).toBe('POST')
  })

  test('body 是 multipart，唯一字段 file，声明 audio/wav（不用 FormData：取消时会泄漏）', async () => {
    const calls = stubFetch(() => json({ text: '好' }))
    await transcribeAudio({ channel: 'deepseek', baseUrl: 'https://api.deepseek.com', apiKey: 'k', audio: WAV })
    const init = calls[0].init
    const body = init.body as Buffer
    const head = body.subarray(0, 200).toString('latin1')
    expect(head).toContain('name="file"; filename="speech.wav"')
    expect(head).toContain('Content-Type: audio/wav')
    expect(String((init.headers as Record<string, string>)['content-type'])).toMatch(/^multipart\/form-data; boundary=/)
  })

  test('鉴权头是 Bearer key', async () => {
    const calls = stubFetch(() => json({ text: '好' }))
    await transcribeAudio({ channel: 'deepseek', baseUrl: 'https://api.deepseek.com', apiKey: 'sk-test', audio: WAV })
    expect((calls[0].init.headers as Record<string, string>).Authorization).toBe('Bearer sk-test')
  })

  test('响应只有 { text } 也能读（duration_ms 是可选的）', async () => {
    stubFetch(() => json({ text: ' 你好 ' }))
    const result = await transcribeAudio({ channel: 'deepseek', baseUrl: 'https://x', apiKey: 'k', audio: WAV })
    expect(result.text).toBe('你好')
  })
})

describe('openai 通道：保持原有形状', () => {
  test('URL 是 <baseUrl>/audio/transcriptions，模型名走 form', async () => {
    const calls = stubFetch(() => json({ text: 'hi' }))
    await transcribeAudio({
      channel: 'openai',
      baseUrl: 'https://gw.example.com/v1',
      apiKey: 'k',
      model: 'whisper-1',
      audio: WAV,
    })
    expect(calls[0].url).toBe('https://gw.example.com/v1/audio/transcriptions')
    const form = calls[0].init.body as FormData
    expect(form.get('model')).toBe('whisper-1')
    expect(form.get('response_format')).toBe('json')
  })
})

describe('失败分类：每一类说清楚「该怎么办」', () => {
  const cases: [number, string, string][] = [
    [404, 'endpoint_missing', '这个端点没有语音识别接口'],
    [402, 'quota_exceeded', '额度用完'],
    [400, 'invalid_audio', '这段录音服务不认'],
    [413, 'invalid_audio', '这段录音服务不认'],
    [401, 'unauthorized', '拒绝了这个密钥'],
    [429, 'rate_limited', '繁忙'],
    [500, 'unavailable', '暂时不可用'],
  ]
  for (const [status, code, text] of cases) {
    test(`${String(status)} → ${code}`, async () => {
      stubFetch(() => new Response('boom', { status }))
      const error = await transcribeAudio({
        channel: 'deepseek',
        baseUrl: 'https://x',
        apiKey: 'k',
        audio: WAV,
      }).catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(VoiceEngineError)
      expect((error as VoiceEngineError).code).toBe(code)
      expect((error as VoiceEngineError).message).toContain(text)
    })
  }

  test('响应里的 text 是空白 → no_speech（不能往输入框插一个看不见的空行）', async () => {
    stubFetch(() => json({ text: '   ' }))
    const error = await transcribeAudio({ channel: 'deepseek', baseUrl: 'https://x', apiKey: 'k', audio: WAV }).catch(
      (caught: unknown) => caught,
    )
    expect((error as VoiceEngineError).code).toBe('no_speech')
  })

  test('不是 JSON → 明说「端点没有返回 JSON」，不去猜服务商', async () => {
    stubFetch(() => new Response('<html>gateway</html>', { status: 200 }))
    const error = await transcribeAudio({ channel: 'deepseek', baseUrl: 'https://x', apiKey: 'k', audio: WAV }).catch(
      (caught: unknown) => caught,
    )
    expect((error as VoiceEngineError).message).toContain('没有返回 JSON')
  })
})
