/**
 * 实时模型 Provider 注册表（可自由更换模型/厂商的接缝）。
 *
 * 每个 provider 描述：凭据名、模型清单与能力（输入/输出模态、是否支持工具调用、VAD、
 * 传输方式）、默认模型与帮助文案。界面设置按能力显示/禁用开关；更换 provider 或模型
 * 只需要改配置，公共的胶囊、叠加层、koffi、安全与确认不需要动。
 *
 * 目前已接入：
 * - `qwen`：阿里云百炼 Qwen-Omni-Realtime（WebSocket，宿主侧连接；默认模型
 *   `qwen3.8-omni-flash-realtime`）；
 * - `fallback`：现有 DeepSeek Flash 视觉规划器（回合制，不是全双工，仍走 `liveStep`）。
 *
 * 新增厂商（GLM-Realtime / OpenAI Realtime / Gemini Live / Codex Skydive）时，在这里
 * 加一条模型/能力声明，并实现对应的会话适配器；`ui-live` 与桌面窗口无需改动。
 *
 * @module @pneuma/live-computer/providers
 */
import { resolveCredentialRef } from '@pneuma/runtime/core/config.js'
import type { LiveRealtimeModelInfo, LiveRealtimeProviderInfo } from '@pneuma/runtime/contract.js'
import type { LiveComputerConfig } from './config.js'

/** Qwen 百炼的凭据名（env 或 `~/.dsc/credentials.yaml` 的 refs）。 */
export const QWEN_CREDENTIAL = 'DASHSCOPE_API_KEY'

/** 默认实时模型。 */
export const DEFAULT_QWEN_MODEL = 'qwen3.8-omni-flash-realtime'

/** Qwen 百炼可选的实时模型（同协议，换模型只改设置）。 */
export const QWEN_REALTIME_MODELS: readonly LiveRealtimeModelInfo[] = [
  {
    id: 'qwen3.8-omni-flash-realtime',
    label: 'Qwen3.8 Omni Flash Realtime（推荐）',
    input: ['text', 'audio', 'image'],
    output: ['text', 'audio'],
    toolCalling: true,
    serverVad: true,
    transport: 'both',
  },
  {
    id: 'qwen3.5-omni-flash-realtime',
    label: 'Qwen3.5 Omni Flash Realtime',
    input: ['text', 'audio', 'image'],
    output: ['text', 'audio'],
    toolCalling: true,
    serverVad: true,
    transport: 'both',
  },
  {
    id: 'qwen3.5-omni-plus-realtime',
    label: 'Qwen3.5 Omni Plus Realtime',
    input: ['text', 'audio', 'image'],
    output: ['text', 'audio'],
    toolCalling: true,
    serverVad: true,
    transport: 'both',
  },
  {
    id: 'qwen3-omni-flash-realtime-2025-09-15',
    label: 'Qwen3 Omni Flash Realtime（2025-09-15）',
    input: ['text', 'audio', 'image'],
    output: ['text', 'audio'],
    toolCalling: true,
    serverVad: true,
    transport: 'both',
  },
]

/** 某个 provider 的凭据是否就绪（不读日志、不返回密钥）。 */
export function providerCredential(config: LiveComputerConfig): { value: string; problem?: string } {
  const value = resolveCredentialRef(QWEN_CREDENTIAL)
  if (value.trim() === '') {
    return {
      value: '',
      problem: `还没有 ${QWEN_CREDENTIAL} 凭据：在环境变量或 ~/.dsc/credentials.yaml 里配一份阿里云百炼 API Key`,
    }
  }
  return { value }
}

/** 组装界面的 provider 列表（含此刻是否可用）。 */
export function listRealtimeProviders(config: LiveComputerConfig): LiveRealtimeProviderInfo[] {
  const cred = providerCredential(config)
  return [
    {
      id: 'qwen',
      label: '阿里云百炼 Qwen-Omni-Realtime',
      credential: QWEN_CREDENTIAL,
      models: [...QWEN_REALTIME_MODELS],
      defaultModel: DEFAULT_QWEN_MODEL,
      configured: cred.problem === undefined,
      ...(cred.problem === undefined ? {} : { problem: cred.problem }),
      help: 'WebSocket 实时音视频 + Function Calling；按百炼官方计费。可在设置里换同系列实时模型。',
    },
  ]
}

/** 解析当前设置下的实时 provider（`qwen` / `fallback`）。 */
export type RealtimePlan =
  | { planner: 'realtime'; provider: 'qwen'; model: string; configured: true }
  | { planner: 'fallback'; provider: string; model: string; configured: boolean; problem?: string }
  | { planner: 'none'; provider: string; model: string; configured: false; problem: string }

/** 把配置里的 provider 名归一成内部 id。 */
export function normalizeRealtimeProvider(value: string): 'auto' | 'qwen' | 'fallback' {
  const v = value.trim().toLowerCase()
  if (v === 'qwen' || v === 'qwen-realtime' || v === 'bailian' || v === 'dashscope') return 'qwen'
  if (v === 'fallback' || v === 'deepseek') return 'fallback'
  return 'auto'
}

/** 当前实时模型名（空则回落默认）。 */
export function resolveRealtimeModel(config: LiveComputerConfig): string {
  const model = config.realtimeModel.trim()
  return model === '' ? DEFAULT_QWEN_MODEL : model.slice(0, 200)
}
