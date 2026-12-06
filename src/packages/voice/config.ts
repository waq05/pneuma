/**
 * 转写引擎的配置归一（`config.yaml` 的 `voice:` 段 + `plugins.json` 里设置页写的那一份）。
 *
 * **密钥不在这里**：识别用的是你已经在 `config.yaml` 里配好的那个端点（`providers.<name>`
 * 的 `baseUrl` + `apiKey`），所以这个插件不需要第二套凭据。`provider` 留空就用默认端点。
 *
 * 两层配置的分工：`config.yaml` 是手写的默认层，设置页写进 `plugins.json` 的那一份压过它。
 * 合并只走 {@link resolveVoiceConfig} 一个函数——装配时与运行期各读一份会漂移。
 *
 * @module @pneuma/voice/config
 */
import { readConfig } from '@pneuma/runtime/core/config.js'
import { resolvePluginConfig } from '@pneuma/runtime/core/plugin-registry.js'

/** 插件在条目树里的键：设置页保存的配置挂在这个文件名下。 */
export const CONFIG_KEY = 'voice'

/** 识别语言：auto = 跟随界面语言。 */
export type VoiceLangSetting = 'auto' | 'zh' | 'en'

/** 设备名的长度上限：脏值不该无限长（设置页与 plugins.json 都只是字符串）。 */
export const VOICE_DEVICE_MAX = 120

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
  /**
   * 设置里选中的麦克风，存的是**设备名**（`MediaDeviceInfo.label`），不是 `deviceId`。
   *
   * 为什么不是 deviceId：它由浏览器按 origin 派生，而界面服务的端口缺省是 0（系统分配，
   * 见 `src/packages/webserver/index.ts` 的 `pickPort`），每次启动 origin 都变，deviceId
   * 随之失效。设备名跨 origin 稳定，代价是重名设备只能取第一个、换了 USB 口要重选。
   * 空串 = 系统默认输入。
   */
  device: string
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
  device: '',
  configured: false,
}

/** 语言归一：认不出的值退回 auto（不因为一个错值让整个功能不可用）。 */
export function normalizeVoiceLanguage(value: unknown): VoiceLangSetting {
  return value === 'zh' || value === 'en' ? value : 'auto'
}

/**
 * 设备名归一：非字符串当「没选」，去掉首尾空白并截到 {@link VOICE_DEVICE_MAX} 字。
 *
 * 为什么截断：这个值从 `plugins.json` 与设置页两处进来，其中一处被手改坏就会变成一个
 * 超长串；录音时要拿它跟 `MediaDeviceInfo.label` 逐个比，长度上限是廉价的保险。
 */
export function normalizeVoiceDevice(value: unknown): string {
  if (typeof value !== 'string') return ''
  return value.trim().slice(0, VOICE_DEVICE_MAX)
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
    device: normalizeVoiceDevice(record.device),
    configured: raw !== undefined && !blankModel,
  }
}

/** 是不是一个能当配置记录用的对象（null / 数组 / 标量都不算）。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 合成一份「此刻该用的配置」：`config.yaml` 的 `voice:` 段当默认层，
 * 设置页写进 `plugins.json` 的那一份压过它。
 *
 * 为什么需要这一层：装配时 `apply(ctx, config)` 拿到的是**插件配置**（条目树里那一份），
 * 而 `config.yaml` 的 `voice:` 段是用户手写的默认值。两边各读一份的话，手写的那份永远
 * 不生效——上一版就是这个症状（`config.yaml` 里写 `voice:` 等于白写）。
 *
 * @param passed - 装配时进来的第二参数（`apply(ctx, passed)`）
 */
export function resolveVoiceConfig(passed?: unknown): VoiceConfig {
  const yaml = readConfig().voice
  const fromPlugins = resolvePluginConfig(CONFIG_KEY, passed)
  return readVoiceConfig({ ...(isRecord(yaml) ? yaml : {}), ...fromPlugins })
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
