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
import { DEFAULT_WAKE_PHRASE } from './config.js'

/** 归一化转写文本：NFKC、小写、去掉所有标点与空白。 */
export function normalizeWakeText(text: string): string {
  return String(text ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '')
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

/** 给口令生成匹配候选（归一化后的短语 + 默认口令的变体）。 */
export function wakePhraseCandidates(phrase: string): string[] {
  const raw = phrase.trim() || DEFAULT_WAKE_PHRASE
  const normalized = normalizeWakeText(raw)
  const candidates = new Set<string>()
  if (normalized !== '') candidates.add(normalized)
  if (normalized === normalizeWakeText(DEFAULT_WAKE_PHRASE)) {
    for (const alias of DEFAULT_ALIASES) candidates.add(alias)
  }
  return [...candidates]
}

/** 判断一句转写文本是否包含唤醒口令（忽略大小写、空格与标点）。 */
export function matchWakePhrase(transcript: string, phrase: string): boolean {
  const text = normalizeWakeText(transcript)
  if (text === '') return false
  for (const candidate of wakePhraseCandidates(phrase)) {
    if (candidate !== '' && text.includes(candidate)) return true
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
