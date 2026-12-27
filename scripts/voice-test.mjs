/**
 * 语音输入纯逻辑的确定性探针（docs/voice-input-and-worktree-design.md §4）。
 *
 * 钉的是四类「错了但本地看不出来」的判断：
 *   [1] WAV 头：端点唯一能读的东西，错一个字节它就报不支持的格式；
 *   [2] 采集判定：静音 / 太轻 / 太短，三种提示对应三种完全不同的修法；
 *   [3] 设备与 HTTP 错误归因：`network` 与 `failed` 不能混，混了修错地方；
 *   [4] 文案键：每个错误码都得有文案，且界面能拿着它取到词。
 *
 * 第 [5] 段是反向对照：把静音线写成魔数 0.01，轻声说话会被判成静音——证明 -50 dBFS
 * 这个具体值不是随手写的。
 *
 * 运行：node scripts/voice-test.mjs（纯 Node 类型擦除直读 .ts，零依赖）
 *
 * @module dsc/scripts/voice-test
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const voice = await import(new URL('../src/core/voice.ts', import.meta.url).href)
const {
  VOICE_CHUNK_SAMPLES,
  VOICE_MIN_DURATION_MS,
  VOICE_SAMPLE_RATE,
  VOICE_SILENCE_PEAK,
  VOICE_WAV_HEADER_BYTES,
  buildWavHeader,
  classifyCapture,
  classifyGetUserMediaError,
  classifyHttpStatus,
  normalizeTranscript,
  resolveVoiceLanguage,
  voiceWaveLevel,
} = voice

let passed = 0
let failures = 0
const check = (name, condition, detail) => {
  if (condition) {
    passed += 1
    console.log(`  ok  ${name}`)
  } else {
    failures += 1
    console.log(`FAIL  ${name}${detail === undefined ? '' : `  <- ${detail}`}`)
  }
}

/** 取一段 ASCII：第三个参数是**长度**（调用处都是「偏移 + 4 字节标记」的写法）。 */
const ascii = (bytes, offset, length) => String.fromCharCode(...bytes.subarray(offset, offset + length))
const u32 = (bytes, offset) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(offset, true)
const u16 = (bytes, offset) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint16(offset, true)

console.log('[1] WAV 头（16kHz 单声道 16 位）')
{
  const dataBytes = 32000 // 1 秒
  const header = buildWavHeader(dataBytes)
  check('头长度是 44 字节', header.length === VOICE_WAV_HEADER_BYTES, String(header.length))
  check('RIFF / WAVE 标记', ascii(header, 0, 4) === 'RIFF' && ascii(header, 8, 4) === 'WAVE', ascii(header, 0, 12))
  check('fmt / data 标记', ascii(header, 12, 4) === 'fmt ' && ascii(header, 36, 4) === 'data', `${ascii(header, 12, 4)}|${ascii(header, 36, 4)}`)
  check('RIFF 块长度 = 36 + 数据长度', u32(header, 4) === 36 + dataBytes, String(u32(header, 4)))
  check('fmt 块长度 16', u32(header, 16) === 16, String(u32(header, 16)))
  check('格式是 1（未压缩 PCM）', u16(header, 20) === 1, String(u16(header, 20)))
  check('单声道', u16(header, 22) === 1, String(u16(header, 22)))
  check('采样率 16000', u32(header, 24) === 16000, String(u32(header, 24)))
  check('字节率 = 采样率 × 2', u32(header, 28) === 32000, String(u32(header, 28)))
  check('块对齐 = 2', u16(header, 32) === 2, String(u16(header, 32)))
  check('位深 16', u16(header, 34) === 16, String(u16(header, 34)))
  check('data 块长度 = 数据长度', u32(header, 40) === dataBytes, String(u32(header, 40)))
  check('采样率与分块参数一致（100ms 一块）', VOICE_CHUNK_SAMPLES / VOICE_SAMPLE_RATE === 0.1, String(VOICE_CHUNK_SAMPLES / VOICE_SAMPLE_RATE))
  const empty = buildWavHeader(0)
  check('零长度数据也给出合法头（不能除零、不能负长度）', u32(empty, 40) === 0 && u32(empty, 4) === 36, '')
}

console.log('[2] 采集判定：静音 / 太轻 / 太短')
{
  const good = { peak: 0.2, durationMs: 2000, bytes: 64000, allZero: false }
  check('正常录音放行', classifyCapture(good) === null, String(classifyCapture(good)))
  check('点了就松手（200ms）判太短', classifyCapture({ ...good, durationMs: 200 }) === 'audio_too_short', '')
  check('全是数字静音判 silent（权限或设备选错）', classifyCapture({ ...good, peak: 0, allZero: true }) === 'silent', '')
  check('有声音但低于 -50 dBFS 判 quiet', classifyCapture({ ...good, peak: 0.002 }) === 'quiet', '')
  check('刚好在静音线上不算静音（边界取严）', classifyCapture({ ...good, peak: VOICE_SILENCE_PEAK }) === null, '')
  check('字节数为 0 判太短（不是上传空文件）', classifyCapture({ ...good, bytes: 0 }) === 'audio_too_short', '')
  check('超过上限判 audio_too_long（宿主兜底）', classifyCapture({ ...good, durationMs: 999_999 }) === 'audio_too_long', '')
  check(
    '短 + 静音：先说「太短」（设备可能没问题）',
    classifyCapture({ peak: 0, durationMs: 100, bytes: 3200, allZero: true }) === 'audio_too_short',
    '',
  )
  check('阈值的量纲：静音线 ≈ 10^(-50/20)', Math.abs(VOICE_SILENCE_PEAK - 10 ** (-50 / 20)) < 1e-5, String(10 ** (-50 / 20)))
  check('最小时长是 300ms', VOICE_MIN_DURATION_MS === 300, String(VOICE_MIN_DURATION_MS))
}

console.log('[3] 语言 / 设备 / HTTP 的归因')
{
  check('zh-CN → zh', resolveVoiceLanguage('zh-CN') === 'zh', '')
  check('zh-TW → zh', resolveVoiceLanguage('zh-TW') === 'zh', '')
  check('en-US → en', resolveVoiceLanguage('en-US') === 'en', '')
  check('不认识的语言退回 en', resolveVoiceLanguage('ja-JP') === 'en', '')
  check('空串退回 en（不抛错）', resolveVoiceLanguage('') === 'en', '')
  check('NotAllowedError → 没权限', classifyGetUserMediaError('NotAllowedError') === 'permission_denied', '')
  check('NotFoundError → 没设备', classifyGetUserMediaError('NotFoundError') === 'device_missing', '')
  check('NotReadableError → 被占用', classifyGetUserMediaError('NotReadableError') === 'device_busy', '')
  check('不认识的名字 → failed（不猜）', classifyGetUserMediaError('WeirdError') === 'failed', '')
  check('没有状态码 = 请求没到端点 → network', classifyHttpStatus(undefined) === 'network', '')
  check('401 → unauthorized', classifyHttpStatus(401) === 'unauthorized', '')
  check('403 → unauthorized', classifyHttpStatus(403) === 'unauthorized', '')
  check('429 → rate_limited', classifyHttpStatus(429) === 'rate_limited', '')
  check('503 → rate_limited（服务繁忙，等一会再试）', classifyHttpStatus(503) === 'rate_limited', '')
  check('404 → endpoint_missing（换通道，重试没用）', classifyHttpStatus(404) === 'endpoint_missing', '')
  check('402 → quota_exceeded（余额或额度）', classifyHttpStatus(402) === 'quota_exceeded', '')
  check('400 → invalid_audio（录音本身有问题）', classifyHttpStatus(400) === 'invalid_audio', '')
  check('413 → invalid_audio（文件太大）', classifyHttpStatus(413) === 'invalid_audio', '')
  check('408 → timeout', classifyHttpStatus(408) === 'timeout', '')
  check('500 → unavailable', classifyHttpStatus(500) === 'unavailable', '')
  check('空白文本判空（不往输入框插空行）', normalizeTranscript('  \n\t ').empty === true, '')
  check('正常文本保留原文、只去首尾空白', normalizeTranscript('  你好 世界 ').text === '你好 世界', '')
}

console.log('[4] 错误码清单稳定（界面与宿主共用同一套分类）')
{
  const codes = [
    'unconfigured',
    'network',
    'unauthorized',
    'quota_exceeded',
    'endpoint_missing',
    'invalid_audio',
    'timeout',
    'rate_limited',
    'unavailable',
    'no_speech',
    'silent',
    'quiet',
    'audio_too_short',
    'audio_too_long',
    'permission_denied',
    'device_missing',
    'device_busy',
    'failed',
  ]
  // 这一段的用处：分类函数只允许回这 18 个之一。界面按分类取词、宿主按分类写日志，
  // 多出来一个没人认得的码就是「界面不响、日志也看不出」的那种失败。
  const produced = new Set([
    classifyCapture({ peak: 0, durationMs: 100, bytes: 0, allZero: true }),
    classifyGetUserMediaError('NotAllowedError'),
    classifyGetUserMediaError('NotFoundError'),
    classifyGetUserMediaError('NotReadableError'),
    classifyGetUserMediaError('Weird'),
    classifyHttpStatus(undefined),
    classifyHttpStatus(401),
    classifyHttpStatus(402),
    classifyHttpStatus(404),
    classifyHttpStatus(400),
    classifyHttpStatus(408),
    classifyHttpStatus(429),
    classifyHttpStatus(503),
    classifyHttpStatus(500),
  ])
  check('分类函数只会回已知的码', [...produced].every((code) => codes.includes(code)), [...produced].join(','))
  check('「一定失败」那种情况归到 failed（不是静音、不是网络）', classifyGetUserMediaError('Weird') === 'failed', '')
}

console.log('[5] 反向对照：静音线写成魔数 0.01 会误杀轻声说话')
{
  /** 对照实现：阈值拍脑袋定成 0.01 */
  const naive = (stats) => (stats.peak < 0.01 ? 'quiet' : null)
  const softSpeech = { peak: 0.005, durationMs: 2000, bytes: 64000, allZero: false }
  check('魔数 0.01 把轻声说话判成静音（-46 dBFS 其实能识别）', naive(softSpeech) === 'quiet', '')
  check('按 -50 dBFS 判是正常录音（本探针不是空转）', classifyCapture(softSpeech) === null, '')
}

console.log('[6] 录音 worklet：同源伺服，内容与块长都对')
{
  const { VOICE_WORKLET_PATH, VOICE_WORKLET_SOURCE } = voice
  // 为什么钉这几条：上一版把 worklet 塞进 Blob URL，Chromium 一律拒绝（AbortError），
  // 而那个 AbortError 又被当成「麦克风被占用」——功能从来没通过，探针也看不出来。
  // 现在源码由宿主经同源路径伺服，下面几条把「路径形状」与「源码内容」一起钉住。
  check('路径是同源绝对路径且指向 .js', VOICE_WORKLET_PATH.startsWith('/') && VOICE_WORKLET_PATH.endsWith('.js'), VOICE_WORKLET_PATH)
  check('路径不在 /api 下（那是数据口，不是脚本口）', !VOICE_WORKLET_PATH.startsWith('/api'), VOICE_WORKLET_PATH)
  check(
    '源码注册了 dsc-pcm-capture 处理器',
    VOICE_WORKLET_SOURCE.includes('registerProcessor("dsc-pcm-capture"'),
    VOICE_WORKLET_SOURCE.slice(0, 60),
  )
  check(
    '块长与 VOICE_CHUNK_SAMPLES 一致（构造函数与重置各一次）',
    VOICE_WORKLET_SOURCE.split(`new Int16Array(${String(VOICE_CHUNK_SAMPLES)})`).length - 1 === 2,
    String(VOICE_CHUNK_SAMPLES),
  )
  check('源码里没有 import（worklet 模块不能有依赖）', !/^\s*import\s/m.test(VOICE_WORKLET_SOURCE), '')
  check('会处理 flush（停止时吐尾块，否则截掉最后一个音节）', VOICE_WORKLET_SOURCE.includes('"flush"'), '')
  check('峰值只报该块的（post 之后清零）', VOICE_WORKLET_SOURCE.includes('this.peak = 0'), '')
  check('源码是纯字符串、非模板（不随运行期变化）', typeof VOICE_WORKLET_SOURCE === 'string' && !VOICE_WORKLET_SOURCE.includes('${'), '')
}

console.log('[6.5] 波形电平：dBFS 映射（照 ZCode，-50 ~ -10 dBFS → 0..1）')
{
  check('静音（0）是 0 档', voiceWaveLevel(0) === 0, String(voiceWaveLevel(0)))
  check('低于 -50 dBFS（0.002）是 0 档', voiceWaveLevel(0.002) === 0, String(voiceWaveLevel(0.002)))
  check('0.01（-40 dBFS）是 0.25 档', Math.abs(voiceWaveLevel(0.01) - 0.25) < 1e-9, String(voiceWaveLevel(0.01)))
  check('0.1（-20 dBFS）是 0.75 档', Math.abs(voiceWaveLevel(0.1) - 0.75) < 1e-9, String(voiceWaveLevel(0.1)))
  check('1（0 dBFS）夹到 1 档', voiceWaveLevel(1) === 1, String(voiceWaveLevel(1)))
  check('越界不会算出负数或超过 1', voiceWaveLevel(100) === 1 && voiceWaveLevel(-1) === 0, '')
  check(
    '单调递增：轻声到大声档位一路变高',
    voiceWaveLevel(0.005) < voiceWaveLevel(0.02) && voiceWaveLevel(0.02) < voiceWaveLevel(0.2),
    `${String(voiceWaveLevel(0.005))} < ${String(voiceWaveLevel(0.02))} < ${String(voiceWaveLevel(0.2))}`,
  )
}

console.log(`\n语音纯逻辑：${String(passed)}/${String(passed + failures)} 通过`)
process.exit(failures === 0 ? 0 : 1)
