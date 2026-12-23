/**
 * TUI 首启模型配置判据（与桌面 `ui-transcript` 首屏引导同口径）：
 * 没有端点 → `no-provider`；有端点但没有任何「有 Key 且有模型」的可用项 → `no-key`；
 * 至少一个可用项 → `null`（不显示引导）。
 *
 * 旧宿主 / 测试假 runtime 没有 `getModelConfig` 时由调用方传 null，判据也返回 null，
 * 保持老首页不变。
 *
 * @module dsc-tui/app/model-setup
 */
import type { ModelConfigView } from '@pneuma/runtime/contract.js'

/** 首屏引导的种类；null = 模型已配好，不用提示。 */
export type ModelSetupKind = 'no-provider' | 'no-key' | 'no-model'

/** 从模型配置全貌算出首屏引导种类；形状不对按未知返回 null（与桌面端同口径）。 */
export function modelSetupOf(config: ModelConfigView | null | undefined): ModelSetupKind | null {
  if (config === null || config === undefined) return null
  const providers = (config as { providers?: unknown }).providers
  if (!Array.isArray(providers)) return null
  const known = providers.every(
    (provider) =>
      provider !== null &&
      typeof provider === 'object' &&
      typeof (provider as { keyConfigured?: unknown }).keyConfigured === 'boolean' &&
      Array.isArray((provider as { models?: unknown }).models),
  )
  if (!known) return null
  if (providers.length === 0) return 'no-provider'
  const ready = providers.some(
    (provider) =>
      provider.keyConfigured === true && Array.isArray(provider.models) && provider.models.length > 0,
  )
  if (ready) return null
  return providers.some((provider) => provider.keyConfigured === true) ? 'no-model' : 'no-key'
}

/** 引导文案：一句说清缺什么、下一步在终端里怎么走（输入 /settings 打开模型设置，或 /doctor）。 */
export function modelSetupHint(kind: ModelSetupKind): string {
  if (kind === 'no-provider') return '无模型端点：输入 /settings 配「模型」，或运行 /doctor。'
  if (kind === 'no-model') return '端点还没有可用模型：输入 /settings 配「模型」，或运行 /doctor。'
  return '模型缺 API Key：输入 /settings 配「模型」，或运行 /doctor。'
}
