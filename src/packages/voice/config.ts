/**
 * 转写配置归一（`config.yaml` 的 `voice:` 段 + `plugins.json` 里设置页写的那一份）。
 *
 * ## 两条通道，两套「配好了」的判据
 *
 * - `deepseek`：只要有 `DEEPSEEK_API_KEY` 就能用——密钥与端点都借聊天那份配置，
 *   用户不需要为语音再填一遍。所以**什么都没配也是有 key 就能用的**。
 * - `openai`：需要用户显式写 `voice:` 段（端点 + 模型名）。
 *
 * 因此「配置文件里写了没」与「此刻能不能用」是两件事，分开两个函数：
 * {@link readVoiceConfig} 只回答前者，{@link voiceReady} 回答后者。
 *
 * @module @pneuma/voice/config
 */
import { readConfig } from '@pneuma/runtime/core/config.js'
import type { VoiceChannel } from '@pneuma/runtime/core/voice.js'
import { resolvePluginConfig } from '@pneuma/runtime/core/plugin-registry.js'

/** 插件在条目树里的键：设置页保存的配置挂在这个文件名下。 */
export const CONFIG_KEY = 'voice'

/**
 * DeepSeek 通道用的凭据名。
 *
 * 与 `config.yaml` 里 `deepseek` 端点的 `apiKeyEnv` 是对得上的一对（那个字段缺省就是它）；
 * 换部署时如果用户改了端点的 `apiKeyEnv`，以端点里写的为准——见 `packages/voice/index.ts`
 * 的 `resolveDeepSeekEndpoint`。
 */
export const DEEPSEEK_CREDENTIAL = 'DEEPSEEK_API_KEY'

/** DeepSeek 官方 origin（用户没在 `config.yaml` 里写 `deepseek` 端点时的兜底）。 */
export const DEEPSEEK_BASE_URL = 'https://api.deepseek.com'

/** 识别语言：auto = 跟随界面语言。 */
export type VoiceLangSetting = 'auto' | 'zh' | 'en'

/** 设备名的长度上限：脏值不该无限长（设置页与 plugins.json 都只是字符串）。 */
export const VOICE_DEVICE_MAX = 120

/** 归一后的整份配置。 */
export interface VoiceConfig {
  /** 走哪条通道：`deepseek`（缺省，DeepSeek 官方）/ `openai`（OpenAI 兼容）。 */
  channel: VoiceChannel
  /** `openai` 通道用哪个端点（`config.yaml` 里 providers 的键）；空串 = 默认端点。 */
  provider: string
  /** `openai` 通道的转写模型名（端点那侧的实现名，例如 `whisper-1`）。 */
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
  /** 「配置文件里真的写过这个功能」——没写过时设置页要提示一句「还没配」，界面据此决定画不画引导。 */
  configured: boolean
}

/**
 * 缺省配置：DeepSeek 通道、`whisper-1`（只在切到 `openai` 通道时用得上）、
 * 语言跟随界面、单次 120 秒。
 *
 * 为什么默认 120 秒：一段话 120 秒已经很长（正常一句话 3-10 秒），再长就该分段录；
 * 而端点对上传体积的限制差异很大，120 秒的 16kHz 单声道 PCM 约 3.8MB，落在常见上限内
 * （DeepSeek 官方上限是 8 MiB / 120 秒）。
 */
export const DEFAULT_VOICE_CONFIG: VoiceConfig = {
  channel: 'deepseek',
  provider: '',
  model: 'whisper-1',
  language: 'auto',
  maxSeconds: 120,
  device: '',
  configured: false,
}

/** 通道归一：认不出的值（含旧配置里没有这个字段）一律回落 `deepseek`。 */
export function normalizeChannel(value: unknown): VoiceChannel {
  return value === 'openai' ? 'openai' : 'deepseek'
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

/**
 * 读配置：缺项用缺省、错类型退回缺省；不因为配置写坏让插件起不来。
 *
 * @param passed - 合并后的配置记录
 * @param explicit - 调用方是不是**真的**拿到了配置（有 `voice:` 段或设置页写过）。
 *   不传时按「`passed` 不是 undefined」推断——这与旧行为一致，测试与直接调用者不必改。
 */
export function readVoiceConfig(passed?: unknown, explicit?: boolean): VoiceConfig {
  const raw = passed === undefined ? readConfig().voice : passed
  const record = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {}
  const text = (value: unknown, fallback: string): string =>
    typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback
  const model = text(record.model, DEFAULT_VOICE_CONFIG.model)
  // 唯一的例外是显式写了空白模型名（`model: "   "`）——那多半是手滑，按没配处理，
  // 让界面给出「去配一下」的明确提示，而不是拿缺省值悄悄发请求。
  const blankModel = typeof record.model === 'string' && record.model.trim() === ''
  const written = explicit ?? raw !== undefined
  return {
    channel: normalizeChannel(record.channel),
    provider: text(record.provider, DEFAULT_VOICE_CONFIG.provider),
    model,
    language: normalizeVoiceLanguage(record.language),
    maxSeconds: normalizeMaxSeconds(record.maxSeconds),
    device: normalizeVoiceDevice(record.device),
    configured: written && !blankModel,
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
 * **上一版还有一个更严重的错**：这里无条件传一个合并后的对象（哪怕 `{}`），而
 * `readVoiceConfig` 用「传进来的不是 undefined」当「配置写过」的证据——于是什么都没配也
 * 被判成配好了，界面画了麦克风钮，点下去拿默认端点发请求，端点没有转写接口就 404。
 * 现在把「有没有人写过」显式传下去，而不是让下游从对象本身猜。
 *
 * @param passed - 装配时进来的第二参数（`apply(ctx, passed)`）
 */
export function resolveVoiceConfig(passed?: unknown): VoiceConfig {
  const yaml = readConfig().voice
  const fromPlugins = resolvePluginConfig(CONFIG_KEY, passed)
  const merged = { ...(isRecord(yaml) ? yaml : {}), ...fromPlugins }
  const written = isRecord(yaml) || Object.keys(fromPlugins).length > 0
  return readVoiceConfig(merged, written)
}

/**
 * 配置算不算「能发请求」。
 *
 * 比 `configured` 严一档，也是界面画不画麦克风钮的唯一判据：
 *   - `deepseek`：拿到 `DEEPSEEK_API_KEY` 就算可用（端点有兜底）；
 *   - `openai`：写过配置、模型名非空，并且真能解析出端点（缺密钥时由调用方再判一道）。
 *
 * @param config - 归一后的配置
 * @param hasCredential - 凭据查询（生产传 `resolveCredentialRef`，测试传替身）
 */
export function voiceReady(config: VoiceConfig, hasCredential: (name: string) => boolean): boolean {
  if (config.channel === 'deepseek') return hasCredential(DEEPSEEK_CREDENTIAL)
  return config.configured && config.model.trim() !== ''
}

/**
 * 「配置文件里写过吗」的旧入口（界面与设置页还在用）。
 *
 * 注意它不是「能用吗」——那个问题交给 {@link voiceReady}。两者分开是因为
 * `deepseek` 通道什么都没配也能用：有 key 就行。
 */
export function isVoiceConfigured(config: VoiceConfig): boolean {
  return config.configured
}
