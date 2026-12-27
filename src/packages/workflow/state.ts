/**
 * 工作流状态与步骤的类型（单独一份纯类型文件，测试与 index.ts 共用，避免循环引用）。
 *
 * @module dsc/plugins/workflow/state
 */

/** 工作流所处的阶段。 */
export type WorkflowPhase = 'running' | 'paused' | 'completed' | 'failed' | 'cancelled'

/** 工作流的一步：标题 + 单独发给模型的 prompt。 */
export interface WorkflowStep {
  title: string
  prompt: string
}

/** 存在会话状态条目 `'workflow'` 里的完整投影。 */
export interface WorkflowState {
  title: string
  goal: string
  steps: WorkflowStep[]
  /**
   * 当前步下标：-1 = 计划刚登记、第一步还没投递；i >= 0 = 第 i 步已投递（正在跑
   * 或被打断/失败停在这一步）；completed 时指向最后一步。
   */
  index: number
  phase: WorkflowPhase
  startedAt: number
  updatedAt: number
  /** 暂停 / 失败的原因（人话）。 */
  error?: string
}
