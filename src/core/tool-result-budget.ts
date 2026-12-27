/**
 * 工具结果入口预算：单条工具结果进历史前的字符上限（按模型窗口自适应）。
 *
 * 为什么单独抽一条纯函数：`read` 的字符硬顶、`bash` 的输出封顶、以及设置页上的默认值
 * 都要按「模型窗口多大」来收放——三处各写一套公式迟早漂。口径只有这一份：
 *   - 单条结果的 token 预算 = 窗口 × 1.2%，夹在 [2,000, 12,000] token；
 *   - 按 3 字符/token 折成字符（保守估计，中文会比实际更早收口）；
 *   - 永远不超过工具自己的配置上限：大窗口保持现状，小窗口自动收紧；
 *   - 窗口未知（最小装配 / 查不到会话）时回落配置值。
 *
 * 只做算术，不读配置、不碰插件状态。
 *
 * @module dsc/core/tool-result-budget
 */

/** 预算换算常量（导出供文档/测试对账）。 */
export const RESULT_BUDGET = {
  /** 单条结果 token 预算占窗口的比例。 */
  windowRatio: 0.012,
  /** token 预算下限：再小连一次正常读都放不下。 */
  minTokens: 2_000,
  /** token 预算上限：单条工具结果不能把窗口的大头一口吃掉。 */
  maxTokens: 12_000,
  /** token → 字符的保守折算。 */
  charsPerToken: 3,
} as const

/**
 * 按模型窗口收紧配置的单条结果字符上限。
 *
 * @param configuredChars - 配置里的上限（字符）
 * @param windowTokens - 模型上下文窗口（token）；未知传 undefined/null
 * @returns 实际生效的字符上限（永不超过 configuredChars）
 */
export function windowAwareResultChars(
  configuredChars: number,
  windowTokens?: number | null,
): number {
  const configured = Math.floor(configuredChars)
  if (!Number.isFinite(configured) || configured <= 0) return 0
  if (
    windowTokens === undefined ||
    windowTokens === null ||
    !Number.isFinite(windowTokens) ||
    windowTokens <= 0
  ) {
    return configured
  }
  const tokens = Math.min(
    RESULT_BUDGET.maxTokens,
    Math.max(RESULT_BUDGET.minTokens, Math.round(windowTokens * RESULT_BUDGET.windowRatio)),
  )
  const chars = Math.round(tokens * RESULT_BUDGET.charsPerToken)
  return Math.max(1, Math.min(configured, chars))
}

/** 工具结果预算的类别（不同类别的配置口径不同）。 */
export type ToolResultKind = 'read' | 'exec' | 'search' | 'other'

/** 按工具名归类：决定套哪一项配置上限。 */
export function toolResultKind(toolName: string): ToolResultKind {
  const name = toolName.trim().toLowerCase()
  if (name === 'read') return 'read'
  if (name === 'bash' || name === 'shell' || name === 'pwsh' || name === 'terminal') return 'exec'
  if (name === 'grep' || name === 'glob' || name === 'web_search' || name === 'web_fetch') return 'search'
  return 'other'
}

/** 各类工具的「配置上限」；没给的类别不设限（返回 undefined）。 */
export interface ToolResultCaps {
  read?: number
  exec?: number
  search?: number
  other?: number
}

/**
 * 某个工具当前该用的单条结果字符上限（统一的预算出口）。
 *
 * @param toolName - 工具名（按 {@link toolResultKind} 归类）
 * @param windowTokens - 模型上下文窗口（token）；未知传 undefined
 * @param caps - 各类工具的配置上限（来自插件配置）
 * @returns 实际生效的上限；该类没有配置上限时返回 undefined
 */
export function toolResultBudgetChars(
  toolName: string,
  windowTokens: number | undefined | null,
  caps: ToolResultCaps,
): number | undefined {
  const kind = toolResultKind(toolName)
  const configured = caps[kind]
  if (configured === undefined) return undefined
  return windowAwareResultChars(configured, windowTokens)
}
