/**
 * 唤醒词口令匹配与唤醒会话提示词（纯函数，方便测试）。
 *
 * 为什么在宿主做匹配：界面端只做本地 VAD，把检测到的人声片段交给实时模型做语音转写；
 * 转写文本经 `conversation.item.input_audio_transcription.completed` 回到宿主，由这里
 * 做大小写/空格/标点归一后匹配口令。没有本地 ASR 依赖，也不把唤醒词识别绑死在某一种
 * 语言上；对默认口令 `hey skydive` 额外接受常见的中文前导词与英文变体。
 *
 * @module @pneuma/live-computer/wake
 */
import { DEFAULT_WAKE_PHRASE, isValidWakePhrase, normalizeWakeText } from './config.js'

export { normalizeWakeText }

/** 一句转写文本的紧凑形式 + 每个字符是否位于词首（词边界或句首）。 */
interface WakeTextView {
  compact: string
  boundaries: boolean[]
}

/** 把转写文本拆成「归一化紧凑串 + 词首边界表」，用于默认别名按词边界匹配。 */
function wakeTextView(text: string): WakeTextView {
  const raw = String(text ?? '')
    .normalize('NFKC')
    .toLowerCase()
  let compact = ''
  const boundaries: boolean[] = []
  let atBoundary = true
  for (const ch of raw) {
    if (/[\p{L}\p{N}]/u.test(ch)) {
      compact += ch
      boundaries.push(atBoundary)
      atBoundary = false
    } else {
      atBoundary = true
    }
  }
  return { compact, boundaries }
}

/** 默认口令的常见说法（归一化后的形式；均包含核心词 skydive）。 */
const DEFAULT_ALIASES = [
  'heyskydive',
  'haiskydive',
  'hiskydive',
  'helloskydive',
  '嘿skydive',
  '嗨skydive',
  '黑skydive',
  '喂skydive',
  '你好skydive',
  '您好skydive',
]

/** 给口令生成匹配候选（归一化后的短语 + 默认口令的变体；过短的自定义口令不产生候选）。 */
export function wakePhraseCandidates(phrase: string): string[] {
  const raw = phrase.trim() || DEFAULT_WAKE_PHRASE
  const normalized = normalizeWakeText(raw)
  const candidates = new Set<string>()
  if (!isValidWakePhrase(normalized)) return []
  if (normalized !== '') candidates.add(normalized)
  if (normalized === normalizeWakeText(DEFAULT_WAKE_PHRASE)) {
    for (const alias of DEFAULT_ALIASES) candidates.add(alias)
  }
  return [...candidates]
}

/**
 * 判断一句转写文本是否包含唤醒口令（忽略大小写、空格与标点）。
 * 默认口令的别名额外要求出现在句首或词边界，避免 "They skydive" 误命中 "heyskydive"。
 */
export function matchWakePhrase(transcript: string, phrase: string): boolean {
  const view = wakeTextView(transcript)
  if (view.compact === '') return false
  const raw = phrase.trim() || DEFAULT_WAKE_PHRASE
  const isDefault = normalizeWakeText(raw) === normalizeWakeText(DEFAULT_WAKE_PHRASE)
  for (const candidate of wakePhraseCandidates(phrase)) {
    if (candidate === '') continue
    if (!isDefault) {
      if (view.compact.includes(candidate)) return true
      continue
    }
    let from = 0
    while (from <= view.compact.length) {
      const at = view.compact.indexOf(candidate, from)
      if (at < 0) break
      if (view.boundaries[at] === true) return true
      from = at + 1
    }
  }
  return false
}

/**
 * 唤醒失败是否属于永久性配置 / 权限错误（无权限、凭据缺失、端点 / 模型配置非法、
 * 本地模型未就绪、回退模式等）。界面据此停止自动重试，只在设置变更或手动触发时再试；
 * 瞬时错误（超时、断网、限流、服务端 5xx）返回 false。
 */
export function isPermanentWakeError(message: string): boolean {
  const text = String(message ?? '').toLowerCase()
  if (text === '') return false
  if (
    /\b(?:401|403|404)\b|unauthor|forbidden|permission|access denied|invalid[_ ]api[_ ]key|incorrect api key|authentication|not found|model.*not.*found/.test(
      text,
    )
  ) {
    return true
  }
  if (
    /dashscope_api_key|凭据|未配置|无权限|权限不足|鉴权|认证失败|回退模式|fallback|本地离线|本地语音识别|没准备好|没开|没有开启|未开启|模型不存在|配置错误|非法.*(?:地址|模板|端点)|invalid.*(?:url|template|endpoint)/.test(
      text,
    )
  ) {
    return true
  }
  return false
}

/** 唤醒会话的 instructions：只用于转写上下文，不要求模型生成回复。 */
export function buildWakeInstructions(phrase: string): string {
  const target = phrase.trim() || DEFAULT_WAKE_PHRASE
  return [
    '你是 Puma 实时看屏的唤醒词监听器，只负责语音转写，不回答用户、不调用任何工具。',
    `唤醒口令是「${target}」。用户可能用中文或英文说出它；只需要忠实转写听到的语音。`,
  ].join('\n')
}
