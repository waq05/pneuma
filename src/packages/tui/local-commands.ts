/**
 * TUI 专属斜杠命令的 spec 表（`/theme`、`/keymap`、`/worktree` 等）。
 *
 * 这些命令在 `App.tsx` 的输入处理里直接截获（要改 TUI 本地状态与浮层），不进
 * commands 插件的内置表——但补全面板、`/help` 与前缀展开读的是 `allSpecs()`，
 * 不注册的话用户看不到它们、也搜不到。TUI 插件挂载时把它们注册进 commands 服务
 * （`shell` 不标，桌面壳的菜单与派发闸天然看不到）；卸载时随 disposer 摘掉。
 *
 * @module dsc-tui/local-commands
 */
import type { CommandSpec } from '@pneuma/runtime/services/types.js'

export const TUI_LOCAL_COMMANDS: readonly CommandSpec[] = [
  { name: 'theme', args: '[<主题id> | auto | import <文件> | export <id> <文件>]', label: '主题', description: '查看或切换主题（无参数打开选择器）' },
  { name: 'keymap', args: '[set <动作id> <组合键> | reset [动作id|all]]', label: '键位', description: '查看快捷键指南或覆盖键位' },
  { name: 'statusline', args: '[list|reset|order|hide|show|color|provider]', label: '状态栏', description: '查看或调整状态栏（无参数打开设置页）' },
  { name: 'side', args: '<问题>', label: '旁问', description: '只读一次性旁问（不落盘、不改会话）' },
  { name: 'worktree', args: '[new <ref|-> <消息>]', label: '工作树', description: '管理受管工作树（无参数打开列表）' },
  { name: 'title', args: '[on|off]', label: '标题', description: '开关终端窗口标题' },
  { name: 'fold', args: '[verbose|standard|off]', label: '折叠', description: '切换过程折叠程度' },
  { name: 'bidi', args: '[on|off]', label: 'BiDi', description: '开关双向文本隔离' },
  { name: 'mouse', args: 'selection|right|middle <on|off>', label: '鼠标', description: '查看或调整鼠标行为' },
  { name: 'copyonselect', args: '[on|off]', label: '拖选复制', description: '拖选后自动复制' },
  { name: 'scroll', args: '<1-10>', label: '滚轮', description: '设置滚轮每格滚动行数' },
  { name: 'notify', args: '<auto|osc9|osc777|bel|off> [always|unfocused]', label: '通知', description: '设置回合完成通知方式与条件' },
  { name: 'image', args: '<auto|kitty|sixel|iterm2|halfblock>', label: '图片', description: '设置终端图片预览协议' },
  { name: 'pointer', args: '[on|off]', label: '指针', description: '开关 OSC 22 指针形状' },
  { name: 'vim', args: '[on|off]', label: 'Vim', description: '开关输入框 Vim 模式' },
]
