/**
 * live-computer 的配置与规划端点解析（存 `~/.dsc/plugins.json` 的 `live-computer` 条目）。
 *
 * 端点解析分两步：先看用户在设置里点名的端点（不存在 / 已改名时自动回退，不锁死在报错态）；
 * 没点名就优先找配好的 `deepseek` 端点里的目标模型，再退到默认端点；都没有时退回官方
 * origin + `DEEPSEEK_API_KEY`（与 voice 插件同一个兜底口径——有聊天用的 key 就能用）。
 * 模型必须声明 `image` 模态，因为整条链路靠视觉输入工作。
 *
 * @module @pneuma/live-computer/config
 */
import { readConfig, resolveCredentialRef, type ProviderConfig } from '@pneuma/runtime/core/config.js'
import { resolvePluginConfig } from '@pneuma/runtime/core/plugin-registry.js'
import { clampInt } from '@pneuma/runtime/core/clamp.js'
import type { LiveWakeAsrEngine } from '@pneuma/runtime/contract.js'

/** 插件配置键（`plugins.json` 条目树）。 */
export const CONFIG_KEY = 'live-computer'

/** 官方 DeepSeek origin（没有 deepseek 端点时的兜底）。 */
export const DEEPSEEK_BASE_URL = 'https://api.deepseek.com'

/** 默认凭据名（与 voice 共用一份聊天 key）。 */
export const DEEPSEEK_CREDENTIAL = 'DEEPSEEK_API_KEY'

/** 默认回退规划模型（支持视觉与工具调用）。 */
export const DEFAULT_MODEL = 'deepseek-flash'

/** 默认唤醒词（口令）。 */
export const DEFAULT_WAKE_PHRASE = 'hey skydive'

/** 自定义唤醒词的最小归一化长度（至少 3 个字母/数字/汉字，避免「好」「ok」这类口令句句误命中）。 */
export const MIN_WAKE_PHRASE_LENGTH = 3

/** 归一化唤醒文本：NFKC、小写、去掉所有标点与空白。 */
export function normalizeWakeText(text: string): string {
  return String(text ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '')
}

/** 唤醒词是否满足最小长度（归一化后至少 3 个字符）。 */
export function isValidWakePhrase(phrase: string): boolean {
  return normalizeWakeText(phrase).length >= MIN_WAKE_PHRASE_LENGTH
}

/** 归一后的插件配置。 */
export interface LiveComputerConfig {
  /** `config.yaml` 里的端点名；空串 = 自动挑（deepseek 端点 → 默认端点 → 官方兜底）。 */
  provider: string
  /** 视觉规划模型名。 */
  model: string
  /** 实时 provider：auto（有 Qwen 凭据走实时，否则回退）/ qwen / fallback。 */
  realtimeProvider: string
  /** 实时模型名（同协议可自由更换，如 qwen3.8-omni-flash-realtime / qwen3.5-omni-flash-realtime）。 */
  realtimeModel: string
  /** 阿里云百炼业务空间 ID（Qwen WebSocket 域名前缀；留空走默认 dashscope 域名）。 */
  qwenWorkspaceId: string
  /** 可选：自定义 Qwen WebSocket 地址模板（支持 {workspaceId} / {model} 占位符）。 */
  qwenWsTemplate: string
  /** 实时模音色（Qwen 默认 Tina）。 */
  realtimeVoice: string
  /** 附加在实时系统提示词后面的自定义指令。 */
  realtimeInstructions: string
  /** 会话上下文（用户提供，模型每轮遵循；胶囊与设置里可改）。 */
  context: string
  /** 是否采集主屏或全部显示器（all 需要多屏合成）。 */
  captureDisplay: 'primary' | 'all'
  /** 采集帧率（5–30）。 */
  videoFps: number
  /** 启动时是否开麦克风。 */
  micEnabled: boolean
  /** 麦克风设备名（包含匹配；空 = 系统默认）。 */
  micDevice: string
  /** Windows loopback 系统音频是否作为附加输入混入。 */
  systemAudio: boolean
  /** 本地 TTS 回读模型回复（默认关）。 */
  readback: boolean
  /** 空闲超时秒数（0 = 关；只对实时链路生效）。 */
  idleTimeoutSeconds: number
  /** 敏感确认超时秒数（10–300）。 */
  confirmTimeoutSeconds: number
  /** 画面新鲜度窗口（毫秒）：超过窗口的指针/键盘动作不执行。 */
  frameFreshnessMs: number
  /** 唤醒词监听（默认关）：开启后空闲时本地 VAD 分段上传，由实时模型转写匹配唤醒词。 */
  wakeWordEnabled: boolean
  /** 唤醒词口令（默认 hey skydive；支持自定义短语）。 */
  wakeWordPhrase: string
  /** 唤醒词的识别引擎：auto（本地模型就绪优先本地，否则 Qwen）/ local / qwen。 */
  wakeWordAsr: LiveWakeAsrEngine
  /** 应用白名单：逗号分隔的进程名或窗口标题片段；空 = 不限。 */
  allowedApps: string
  /** 禁用动作：逗号分隔（click / type / key / scroll / drag / move / wait）。 */
  disabledActions: string
  /** 敏感动作是否需要用户确认（模型标 sensitive 或系统级热键）。 */
  confirmSensitive: boolean
  /** 单场会话最长多少分钟（到点自动收摊）。 */
  maxSessionMinutes: number
  /** 动作之间的间隔毫秒（给目标程序喘口气）。 */
  actionDelayMs: number
  /** 独立审计开关（`~/.dsc/audit/live-computer.jsonl`）。 */
  auditEnabled: boolean
}

/** 出厂默认值。 */
export const DEFAULTS: LiveComputerConfig = {
  provider: '',
  model: DEFAULT_MODEL,
  realtimeProvider: 'auto',
  realtimeModel: 'qwen3.8-omni-flash-realtime',
  qwenWorkspaceId: '',
  qwenWsTemplate: '',
  realtimeVoice: 'Tina',
  realtimeInstructions: '',
  context: '',
  captureDisplay: 'primary',
  videoFps: 15,
  micEnabled: true,
  micDevice: '',
  systemAudio: false,
  readback: false,
  idleTimeoutSeconds: 120,
  confirmTimeoutSeconds: 60,
  frameFreshnessMs: 1500,
  wakeWordEnabled: false,
  wakeWordPhrase: DEFAULT_WAKE_PHRASE,
  wakeWordAsr: 'auto',
  allowedApps: '',
  disabledActions: '',
  confirmSensitive: true,
  maxSessionMinutes: 30,
  actionDelayMs: 120,
  auditEnabled: true,
}

/** 读配置并夹取到合法区间（读盘坏了也要能起来）。 */
export function resolveLiveConfig(passed: unknown): LiveComputerConfig {
  const raw = resolvePluginConfig(CONFIG_KEY, passed)
  const text = (value: unknown, fallback: string, max: number): string =>
    typeof value === 'string' ? value.trim().slice(0, max) : fallback
  const bool = (value: unknown, fallback: boolean): boolean =>
    value === undefined ? fallback : value === true || value === 'true'
  const phraseRaw = text(raw.wakeWordPhrase, DEFAULTS.wakeWordPhrase, 80) || DEFAULTS.wakeWordPhrase
  return {
    provider: text(raw.provider, DEFAULTS.provider, 200),
    model: text(raw.model, DEFAULTS.model, 200) || DEFAULTS.model,
    realtimeProvider: text(raw.realtimeProvider, DEFAULTS.realtimeProvider, 40) || DEFAULTS.realtimeProvider,
    realtimeModel: text(raw.realtimeModel, DEFAULTS.realtimeModel, 200) || DEFAULTS.realtimeModel,
    qwenWorkspaceId: text(raw.qwenWorkspaceId, DEFAULTS.qwenWorkspaceId, 120),
    qwenWsTemplate: text(raw.qwenWsTemplate, DEFAULTS.qwenWsTemplate, 500),
    realtimeVoice: text(raw.realtimeVoice, DEFAULTS.realtimeVoice, 80) || DEFAULTS.realtimeVoice,
    realtimeInstructions: text(raw.realtimeInstructions, DEFAULTS.realtimeInstructions, 4000),
    context: text(raw.context, DEFAULTS.context, 8000),
    captureDisplay: raw.captureDisplay === 'all' ? 'all' : 'primary',
    videoFps: clampInt(raw.videoFps, 5, 30, DEFAULTS.videoFps),
    micEnabled: bool(raw.micEnabled, DEFAULTS.micEnabled),
    micDevice: text(raw.micDevice, DEFAULTS.micDevice, 200),
    systemAudio: bool(raw.systemAudio, DEFAULTS.systemAudio),
    readback: bool(raw.readback, DEFAULTS.readback),
    idleTimeoutSeconds: clampInt(raw.idleTimeoutSeconds, 0, 3600, DEFAULTS.idleTimeoutSeconds),
    confirmTimeoutSeconds: clampInt(raw.confirmTimeoutSeconds, 10, 300, DEFAULTS.confirmTimeoutSeconds),
    frameFreshnessMs: clampInt(raw.frameFreshnessMs, 200, 10_000, DEFAULTS.frameFreshnessMs),
    wakeWordEnabled: bool(raw.wakeWordEnabled, DEFAULTS.wakeWordEnabled),
    wakeWordPhrase: isValidWakePhrase(phraseRaw) ? phraseRaw : DEFAULTS.wakeWordPhrase,
    wakeWordAsr:
      raw.wakeWordAsr === 'local' || raw.wakeWordAsr === 'qwen' || raw.wakeWordAsr === 'auto'
        ? raw.wakeWordAsr
        : DEFAULTS.wakeWordAsr,
    allowedApps: text(raw.allowedApps, DEFAULTS.allowedApps, 2000),
    disabledActions: text(raw.disabledActions, DEFAULTS.disabledActions, 500),
    confirmSensitive: bool(raw.confirmSensitive, DEFAULTS.confirmSensitive),
    maxSessionMinutes: clampInt(raw.maxSessionMinutes, 1, 240, DEFAULTS.maxSessionMinutes),
    actionDelayMs: clampInt(raw.actionDelayMs, 0, 2000, DEFAULTS.actionDelayMs),
    auditEnabled: bool(raw.auditEnabled, DEFAULTS.auditEnabled),
  }
}

/** 解析出来的规划端点。 */
export interface PlannerEndpoint {
  provider: string
  model: string
  baseUrl: string
  apiKey: string
}

/** 端点解析结果：失败时给一句人能照着改的原因。 */
export type PlannerResolution =
  | { ok: true; endpoint: PlannerEndpoint }
  | { ok: false; provider: string; model: string; problem: string }

/** 某个端点里这个模型能否吃图（声明的 modalities 必须含 image）。 */
function visionEntry(provider: ProviderConfig, model: string): { ok: true } | { ok: false; problem: string } {
  if (provider.api !== undefined && provider.api !== 'openai-completions') {
    return {
      ok: false,
      problem: `端点 ${provider.name} 使用 ${provider.api} 协议；视觉回退仅支持 OpenAI 兼容端点（api: openai-completions）。`,
    }
  }
  const entry = provider.models.find((item) => item.id === model)
  if (entry === undefined) {
    return { ok: false, problem: `config.yaml 的端点 ${provider.name} 中没有模型 ${model}，请先添加该模型。` }
  }
  const modalities = entry.modalities ?? ['text']
  if (!modalities.includes('image')) {
    return {
      ok: false,
      problem: `端点 ${provider.name} 的模型 ${model} 未声明 image 输入；请在 config.yaml 中添加 modalities: [text, image]。`,
    }
  }
  return { ok: true }
}

/**
 * 解析规划端点。
 *
 * 顺序：点名的端点（存在时）→ 配好的名为 `deepseek` 的端点 → 默认端点（仅当它声明了视觉模型）→
 * 官方 origin + DEEPSEEK_API_KEY。点名的端点不存在时按自动顺序继续；其它失败给一句能照着改的原因。
 */
export function resolvePlannerEndpoint(config: LiveComputerConfig): PlannerResolution {
  const model = config.model.trim() || DEFAULT_MODEL
  const named = config.provider.trim()
  let core
  try {
    core = readConfig()
  } catch (error) {
    return {
      ok: false,
      provider: named,
      model,
      problem: `读配置失败：${error instanceof Error ? error.message : String(error)}`,
    }
  }

  if (named !== '') {
    const provider = core.providers[named]
    if (provider !== undefined) {
      const check = visionEntry(provider, model)
      if (!check.ok) return { ok: false, provider: named, model, problem: check.problem }
      return { ok: true, endpoint: { provider: named, model, baseUrl: provider.baseUrl, apiKey: provider.apiKey } }
    }
    // 点名到已删除 / 改名的端点：不锁死在报错状态，按下面的自动选择继续找可用端点。
  }

  const deepseek = core.providers['deepseek']
  if (deepseek !== undefined) {
    const check = visionEntry(deepseek, model)
    if (check.ok) {
      return { ok: true, endpoint: { provider: 'deepseek', model, baseUrl: deepseek.baseUrl, apiKey: deepseek.apiKey } }
    }
  }
  const fallbackProvider = core.providers[core.defaultProvider]
  if (fallbackProvider !== undefined && fallbackProvider.name !== 'deepseek') {
    const check = visionEntry(fallbackProvider, model)
    if (check.ok) {
      return {
        ok: true,
        endpoint: { provider: fallbackProvider.name, model, baseUrl: fallbackProvider.baseUrl, apiKey: fallbackProvider.apiKey },
      }
    }
  }
  const credential = resolveCredentialRef(DEEPSEEK_CREDENTIAL)
  if (credential !== '') {
    return { ok: true, endpoint: { provider: 'deepseek', model, baseUrl: DEEPSEEK_BASE_URL, apiKey: credential } }
  }
  if (deepseek !== undefined) {
    const check = visionEntry(deepseek, model)
    return { ok: false, provider: 'deepseek', model, problem: check.ok ? '规划端点不可用' : check.problem }
  }
  return {
    ok: false,
    provider: '',
    model,
    problem: `没有可用的视觉模型：请配置 ${DEEPSEEK_CREDENTIAL}，或在 config.yaml 的 deepseek 端点中添加模型 ${model}（modalities: [text, image]）。`,
  }
}
