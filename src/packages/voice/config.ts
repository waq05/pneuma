/**
 * 转写引擎的配置归一（读 `config.yaml` 的 `voice:` 段）。
 *
 * **密钥不在这里**：识别用的是你已经在 `config.yaml` 里配好的那个端点（`providers.<name>`
 * 的 `baseUrl` + `apiKey`），所以这个插件不需要第二套凭据。`provider` 留空就用默认端点。
 *
 * @module @pneuma/voice/config
 */
import { readConfig } from '@pneuma/runtime/core/config.js'

/** 识别语言：auto = 跟随界面语言。 */
export type VoiceLangSetting = 'auto' | 'zh' | 'en'

/** 归一后的整份配置。 */
export interface VoiceConfig {
  /** 用哪个端点（`config.yaml` 里 providers 的键）；空串 = 默认端点。 */
  provider: string
  /** 转写模型名（端点那侧的实现名，例如 `whisper-1`）。 */
  model: string
  /** 识别语言。 */
  language: VoiceLangSetting
  /** 单次录音上限（秒）：到点自动停止，不报错。 */
  maxSeconds: number
  /** `config.yaml` 里写了 `voice:` 段（界面据此决定麦克风钮画不画）。 */
  configured: boolean
}

/**
 * 缺省配置：用默认端点、`whisper-1`（OpenAI 兼容端点上最常见的一个转写模型）、
 * 语言跟随界面、单次 120 秒。
 *
 * 为什么默认 120 秒：一段话 120 秒已经很长（正常一句话 3-10 秒），再长就该分段录；
 * 而端点对上传体积的限制差异很大，120 秒的 16kHz 单声道 PCM 约 3.8MB，落在常见上限内。
 */
export const DEFAULT_VOICE_CONFIG: VoiceConfig = {
  provider: '',
  model: 'whisper-1',
  language: 'auto',
  maxSeconds: 120,
  configured: false,
}

/** 语言归一：认不出的值退回 auto（不因为一个错值让整个功能不可用）。 */
export function normalizeVoiceLanguage(value: unknown): VoiceLangSetting {
  return value === 'zh' || value === 'en' ? value : 'auto'
}

/** 秒数归一：只认 5..600 的有限数，其余退回缺省。 */
export function normalizeMaxSeconds(value: unknown): number {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN
  if (!Number.isFinite(parsed)) return DEFAULT_VOICE_CONFIG.maxSeconds
  return Math.min(600, Math.max(5, Math.round(parsed)))
}

/** 读配置：缺项用缺省、错类型退回缺省；不因为配置写坏让插件起不来。 */
export function readVoiceConfig(passed?: unknown): VoiceConfig {
  // `passed === undefined` 走 config.yaml；显式传（含 null）就当调用方给的那一份。
  const raw = passed === undefined ? readConfig().voice : passed
  const record = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {}
  const text = (value: unknown, fallback: string): string =>
    typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback
  const model = text(record.model, DEFAULT_VOICE_CONFIG.model)
  // 「写了这一段就是想要它」：`voice:` 存在即算配置好，模型缺省用 whisper-1。
  // 唯一的例外是显式写了空白模型名（`model: "   "`）——那多半是手滑，按没配处理，
  // 让界面给出「去配一下」的明确提示，而不是拿缺省值悄悄发请求。
  const blankModel = typeof record.model === 'string' && record.model.trim() === ''
  return {
    provider: text(record.provider, DEFAULT_VOICE_CONFIG.provider),
    model,
    language: normalizeVoiceLanguage(record.language),
    maxSeconds: normalizeMaxSeconds(record.maxSeconds),
    configured: raw !== undefined && !blankModel,
  }
}

/**
 * 配置算不算「能用了」：`config.yaml` 里有 `voice:` 段、且模型名非空。
 *
 * 端点与密钥来自 providers，那几个缺失由调用时现判（并且报得出是哪一项）。界面用这个值
 * 决定「麦克风钮画不画」——没配时干脆不画，而不是画出来点了才报错。
 */
export function isVoiceConfigured(config: VoiceConfig): boolean {
  return config.configured
}
