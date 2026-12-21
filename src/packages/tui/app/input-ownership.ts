/**
 * 输入归属判定（纯函数）：App 与 Composer 的 useInput 都会收到同一按键事件，
 * Esc 这种「有局部子状态就先退子状态」的键必须只有一个所有者。
 *
 * Composer 拥有 Esc 的情形（全部按状态判定，不看草稿是否为空）：
 * - 输入框被 modal 禁用时归 App（返回 false）；
 * - 外部编辑器运行中（取消编辑器）；
 * - 反向历史搜索 / 补全面板 / 输入框选区 / Vim 模式（任何子模式，包括 insert 退出）；
 * 其余情况（普通编辑中的 Esc）归 App：打断回合 / 双击撤回 / 清转录选区。
 *
 * @module dsc-tui/app/input-ownership
 */

export interface ComposerEscapeState {
  /** 输入框被上层 modal 禁用。 */
  readonly disabled: boolean
  /** 外部编辑器占用中。 */
  readonly externalEditorBusy: boolean
  /** Ctrl+R 反向历史搜索打开。 */
  readonly historySearch: boolean
  /** 输入框内有鼠标拖选。 */
  readonly hasSelection: boolean
  /** Vim 模式开启（insert / normal / visual 均由 Composer 处理 Esc）。 */
  readonly vimMode: boolean
  /** 补全面板打开。 */
  readonly panelOpen: boolean
}

/** Composer 是否应该消费这次 Esc（App 据此不再广播式重复处理）。 */
export function composerOwnsEscape(state: ComposerEscapeState): boolean {
  if (state.disabled) return false
  return (
    state.externalEditorBusy ||
    state.historySearch ||
    state.hasSelection ||
    state.vimMode ||
    state.panelOpen
  )
}
