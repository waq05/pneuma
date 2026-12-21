/**
 * TUI 的 Ink `render()` 选项（单独成模块便于回归测试钉住）。
 *
 * 不要在 TTY 上开 `incrementalRendering`（Ink 6.8）：
 * 本界面根盒固定 `rows - 1` 行，Ink 判断非全屏后会补尾随换行；而增量渲染
 * `log-update.js` 的 `cursorUp(previousVisible - 1)` 按「光标在最后一行内容上」
 * 计算，带尾随换行时光标实际低一行，于是每次更新都把变化行写到下一行、旧行残留。
 * 实测会同时造成首页输入/提示行重复、`/resume` 列表重复、输入光标错位，以及
 * 展开/收起补间期间底部输入框重影。走 Ink 标准整帧擦写（外层仍有 BSU/ESU 同步）
 * 才能保证画面行列严格对应。
 *
 * @module dsc-tui/app/render-options
 */

/** 交给 Ink `render()` 的固定选项（全模式一致；不启用 incrementalRendering）。 */
export const TUI_RENDER_OPTIONS = {
  exitOnCtrlC: false,
} as const
