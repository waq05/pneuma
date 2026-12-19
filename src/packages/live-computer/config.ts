/**
 * live-computer 的配置与规划端点解析（存 `~/.dsc/plugins.json` 的 `live-computer` 条目）。
 *
 * 端点解析分两步：先看用户在设置里点名的端点；没点名就优先找配好的 `deepseek` 端点里的
 * 目标模型，再退到默认端点；都没有时退回官方 origin + `DEEPSEEK_API_KEY`（与 voice 插件
 * 同一个兜底口径——有聊天用的 key 就能用）。模型必须声明 `image` 模态，因为整条链路
 * 靠视觉输入工作。
 *
 * @module @pneuma/live-computer/config
 */
import { readConfig, resolveCredentialRef, type ProviderConfig } from '@pneuma/runtime/core/config.js'
import { resolvePluginConfig } from '@pneuma/runtime/core/plugin-registry.js'
import { clampInt } from '@pneuma/runtime/core/clamp.js'

/** 插件配置键（`plugins.json` 条目树）。 */
export const CONFIG_KEY = 'live-computer'

/** 官方 DeepSeek origin（没有 deepseek 端点时的兜底）。 */
export const DEEPSEEK_BASE_URL = 'https://api.deepseek.com'

/** 默认凭据名（与 voice 共用一份聊天 key）。 */
export const DEEPSEEK_CREDENTIAL = 'DEEPSEEK_API_KEY'

/** 默认回退规划模型（支持视觉与工具调用）。 */
export const DEFAULT_MODEL = 'deepseek-flash'

/** 归一后的插件配置。 */
export interface LiveComputerConfig {
  /** `config.yaml` 里的端点名；空串 = 自动挑（deepseek 端点 → 默认端点 → 官方兜底）。 */
  provider: string
  /** 视觉规划模型名。 */
  model: string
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
  return {
    provider: text(raw.provider, DEFAULTS.provider, 200),
    model: text(raw.model, DEFAULTS.model, 200) || DEFAULTS.model,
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
      problem: `端点 ${provider.name} 配的是 ${provider.api} 协议；live-computer 的视觉回退只支持 OpenAI 兼容端点（api: openai-completions）`,
    }
  }
  const entry = provider.models.find((item) => item.id === model)
  if (entry === undefined) {
    return { ok: false, problem: `config.yaml 的端点 ${provider.name} 里没有模型 ${model}；先把它加进 models 清单` }
  }
  const modalities = entry.modalities ?? ['text']
  if (!modalities.includes('image')) {
    return {
      ok: false,
      problem: `端点 ${provider.name} 的模型 ${model} 没有声明 image 模态；在 config.yaml 给它加 modalities: [text, image]`,
    }
  }
  return { ok: true }
}

/**
 * 解析规划端点。
 *
 * 顺序：点名的端点 → 配好的名为 `deepseek` 的端点 → 默认端点（仅当它声明了视觉模型）→
 * 官方 origin + DEEPSEEK_API_KEY。任何一步失败都给一句能照着改的原因。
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
    if (provider === undefined) {
      return { ok: false, provider: named, model, problem: `config.yaml 里没有名为 ${named} 的端点（或它的 API key 没配好）` }
    }
    const check = visionEntry(provider, model)
    if (!check.ok) return { ok: false, provider: named, model, problem: check.problem }
    return { ok: true, endpoint: { provider: named, model, baseUrl: provider.baseUrl, apiKey: provider.apiKey } }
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
    problem: `还没有可用的视觉模型：配一个 ${DEEPSEEK_CREDENTIAL} 凭据，或在 config.yaml 的 deepseek 端点里加模型 ${model}（modalities: [text, image]）`,
  }
}
