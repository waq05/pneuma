# TUI 层差距记录：Numa TUI 对照 Codex TUI

> **记录日期**：2026-12-20（只读源码调研，未改代码）
> **对照基线**：
> - Numa：`src/packages/tui`，分支 `feat/ui-motion-layout`，HEAD `d97fcf03`（2026-12-19）
> - Codex：`D:\codex\codex\codex-rs\tui\src`，本地快照 HEAD `a4b1d1879f`（2026-12-19）
>
> **范围**：只记 **TUI 这个界面插件的表现层 / 交互层 / 终端协议层** 差距。Numa 的内核（ReAct loop、工具执行、会话存储、压缩、子代理调度）与桌面版共用，**这些对齐项不改内核**。
> **产品级功能差距**（侧栏、侧会话、多代理总览、用量仪表盘、云端/远端/语音、宠物等）单独记在 [product-gap-vs-codex.md](product-gap-vs-codex.md)，不与 TUI 混记。
>
> **口径提醒**：行号是上述快照时点的定位；两边代码都会继续前进，回源时请按文件/符号重新定位。外部 Codex 只代表本地快照，不代表其最新状态。
> **规模口径**：Numa TUI 的 TS/TSX 约 1.9 万行（非测试约 1.06 万行；18 个 spec、460 个 test/it 用例）；Codex TUI `src` 下 1,481 个 `.rs`、约 65.8 万行、7,089 个 `#[test]`/`#[tokio::test]`。

---

## 0. 结论摘要

1. **Numa TUI** 是一个轻量 Ink 应用：备用屏 + 固定帧（`rows-1`）+ 自建「行锚点」转录视口 + 手写 Markdown 子集 + 自建点击命中区 + 一组卡片/选择器浮层。
2. **Codex TUI** 是重量级 ratatui 应用：双转录模式（inline scrollback / 自有全屏）+ 语义化行模型（`HyperlinkLine` / `TextLayout` / 源偏移）+ 虚拟化转录引擎（选区、复制、搜索、折叠、链接、书签、表格导航）+ syntect 语法高亮 + 完整 Markdown 管线 + 终端能力探测与协议（键盘增强 / OSC 8 / 52 / 9 / 777 / 22 / 标题 / Kitty·Sixel 图片）+ 可配置键位、主题、状态栏、标题。
3. 用户提出的 5 个问题不是 5 个孤立 bug，而是缺 3 层能力：
   - **转录交互层**：没有文本选区、复制管线、链接元数据、搜索、unseen-activity 语义。
   - **富文本渲染层**：没有「语义行模型」，所以选区、点击链接、复制、语法高亮、表格重排无处落脚。
   - **终端协议与配置层**：全时鼠标捕获（与终端原生选区冲突）、固定键位/主题、无通知/标题/图片协议/能力探测/无障碍降级。
4. 另外还有两类要分开看：
   - **共享层已有、TUI 没消费**：contract 里的 `ToolCallView` 字段、共享 `UiPrefsView`（回合/过程折叠、`toolDefaultOpen` 等）、runtime 的队列编辑/队友/工作树/用量/侧问等接口、桌面侧已有 shiki/markdown/折叠分组资产。这些不是内核缺口。
   - **产品级功能**（Codex 产品面）：单独文档记录，不算 TUI 对齐。

---

## 1. 分类口径

| 类别 | 含义 | 改动面 | 例子 |
|---|---|---|---|
| TUI 内部 | 终端渲染、终端交互、终端协议、TUI 自身状态与组件 | `src/packages/tui/**`（+ 测试/文档） | 选区/复制、OSC 8、语法高亮适配、工具卡重构、滚动锚点、Composer 编辑 |
| TUI 消费已有共享层 | runtime / contract / 桌面逻辑已有数据或能力，只差 TUI 接线或渲染 | `src/packages/tui/**`；必要时抽公共纯函数 | `editQueued`、`ToolCallView.subCalls`、`toolDefaultOpen`、`surfaces.backgroundWorks` |
| 共享偏好/契约新增 | 新增 TUI 偏好若要与桌面共用设置体系，需要动共享界面层 | `src/contract/session.ts`、`src/packages/settings/**`、`src/packages/ui-settings/**`（非内核） | copyOnSelect、vim、theme、keymap、通知、终端标题 |
| 产品级功能 | Codex 产品能力，不属于「TUI 表现层」 | 另文评估（可能涉及 runtime、桌面、产品设计） | 侧栏、侧会话、多代理总览、仪表盘、云端、语音、宠物 |

---

## 2. Numa TUI 现状

### 2.1 模块清单

| 层 | 文件 | 关键实现 |
|---|---|---|
| 入口/生命周期 | `src/packages/tui/index.ts` | TTY 下写 `1049h+2J+H` 进备用屏（`:30-31,41-44`）；`exitOnCtrlC:false`（`:68-77`）；`tui/exit` 与 disposer 双路径 teardown（`:79-105`）；插件槽 `TUI_SLOTS.noticeExtensions`（`:48-65`，`src/packages/ui-core/tui-plugin-api.ts:15-22`） |
| 顶层状态/布局 | `src/packages/tui/app/App.tsx`（2162 行） | 80ms 合并快照 `useCoalescedSnapshot`（`:192`，`src/packages/tui/app/snapshot-subscribe.ts:26`）；固定帧 `frameRows = rows - 1`（`:635-641`）；键盘优先级路由（`:1376-1831`）；鼠标 SGR 路由（`:1380-1445`）；首页/对话页切换（`:230-241,2036-2161`） |
| 转录视口 | `src/packages/tui/app/TranscriptViewport.tsx`、`src/packages/tui/app/scroll-model.ts` | 视口顶**内容锚点** `{id,index,offset}`，`null`=跟尾（`TranscriptViewport.tsx:140-150`，`scroll-model.ts:165-217`）；行高表 `HeightCache` + 估算 `estimateLines`（`scroll-model.ts:25-109`）；裁剪用负 `marginBottom` 逐行滚（`TranscriptViewport.tsx:357`）；`pinned` 题面浮在第一行（`:381-387`）；右侧 `TimelineRail` 刻度（`:392-399`） |
| 转录渲染 | `src/packages/tui/app/ChatView.tsx`、`src/packages/tui/app/ToolCard.tsx`、`src/packages/tui/app/DiffBlock.tsx`、`src/packages/tui/app/MarkdownView.tsx`、`src/packages/tui/app/markdown.ts`、`src/packages/tui/app/mermaid-ascii.ts` | 条目类型：user/thinking/text/tool/subagent/plan/system/turn-end/turn-max-tokens/model-retry/changes/turnDiff（`ChatView.tsx:401-548`）；思考默认折叠成「标签 + 恒定 3 行瀑布」，`Ctrl+T` 全局展开（`ChatView.tsx:144-187,432-457`，`App.tsx:1823-1825`）；工具卡默认一行，展开只给 80/200 字截断（`ToolCard.tsx:39-41,78-111`）；手写 Markdown 子集（标题 1-3、粗斜体、行内代码、链接、列表、引用、围栏代码、简单表格；`markdown.ts:38-175`）；mermaid-ascii 自绘（`mermaid-ascii.ts`，1392 行） |
| 输入 | `src/packages/tui/app/Composer.tsx`、`src/packages/tui/app/history-store.ts` | 受控 `value+caret`（`Composer.tsx:192,214`）；←→/Home/End/Ctrl+A/E/U/K/W（`:426-455`）；Shift+Enter/Ctrl+J 换行（`:413-417`）；↑↓ 仅空草稿时翻持久历史（`:457-470`，最多 200 条，`history-store.ts:12-40`）；`/` 命令补全 + `/model ` 模型补全 + `@` 文件补全（`:227-288`，5 行窗口）；Ctrl+V 贴图走 PowerShell 读剪贴板（`src/packages/tui/app/clipboard-image.ts:22-44`，`App.tsx:1079-1107`） |
| 图片 | `src/packages/tui/app/attach.ts`、`src/packages/tui/app/image-blocks.ts` | 本地路径按文本提取读 data URL（10MB 上限）；预览用 PowerShell + 半块字符 `▀` + 24bit SGR（`image-blocks.ts:28-50`，仅 Windows） |
| 鼠标 | `src/packages/tui/app/mouse.ts`、`src/packages/tui/app/click.ts`、`src/packages/tui/app/pointer.ts`、`src/packages/tui/app/cursor.ts` | 全时开启 SGR `1000;1002;1003;1006`（`App.tsx:454-470`）；`parseMouse` 支持一包多条（`mouse.ts:38-52`）；命中区按 yoga 现量 `absoluteTop/measuredSpan`（`click.ts:27-73`）；指针 hover 只服务刻度列（`pointer.ts:29-46`）；`useParkedCursor` 把 IME 光标停到输入框（`cursor.ts:19-35`） |
| 浮层/卡片 | `src/packages/tui/app/ApprovalCard.tsx`、`src/packages/tui/app/AskCard.tsx`、`src/packages/tui/app/PlanReviewCard.tsx`、`src/packages/tui/app/SessionPicker.tsx`、`src/packages/tui/app/SettingsOverlay.tsx`、`src/packages/tui/app/TranscriptOverlay.tsx`、`src/packages/tui/app/AgentsOverlay.tsx`、`src/packages/tui/app/PreviewOverlay.tsx`、`src/packages/tui/app/ModelPicker.tsx`、`src/packages/tui/app/PresetPicker.tsx`、`src/packages/tui/app/SkillsPicker.tsx`、`src/packages/tui/app/SuggestionCard.tsx`、`src/packages/tui/app/PickerFrame.tsx` | 审批四档 `y/a/p/n` + `v` 展开 diff（`ApprovalCard.tsx:56-62`）；提问逐题作答（含多选/自由文本）；计划评审 `y/n/e/v`；会话选择器两级「工作区→会话」+ 活动/归档页 + 筛选 + 改名/置顶/归档/恢复/删除确认/分叉（`SessionPicker.tsx:78-213`，`App.tsx:1567-1660`）；`/settings` schema 驱动编辑页（switch/select/text/number/button/info/rows/checks，`SettingsOverlay.tsx:112-476`）；`Ctrl+O` 回看/子代理只读转录（`TranscriptOverlay.tsx:60-107`） |
| 状态栏/任务 | `src/packages/tui/app/StatusBar.tsx`、`src/packages/tui/app/TaskStrips.tsx` | 固定一行、左右两组、按优先级整段丢弃（`StatusBar.tsx:81-98,180-246`）；段：回合状态/模型/排队数/effort/缓存/tokens/费用/模式/权限/ctx/工作目录/会话/子代理 chips；段显隐来自 `prefs.ui.statusBar`（`src/packages/settings/index.ts:374-445`）；Goal/Todo 常驻条 |
| 动效 | `src/packages/tui/app/motion.tsx`、`src/packages/tui/app/ticker.ts`、`src/packages/tui/app/Home.tsx` | 共享节拍器（同周期一个 interval）；思考标题 `ShimmerText`；首页 5 行大字扫光 + 标语星光 + 空格星光；`prefs.ui.motion.{animations,starfield}`（`src/contract/session.ts:169-187`） |
| 主题/键位 | `src/packages/tui/app/theme.ts`、`src/packages/tui/app/keymap.ts` | 固定真彩 hex 色板（`theme.ts:17-53`）；`keymap.ts` **只是显示名表**，不是注册表（`:8-11` 注释明说输入层仍逐条 if） |

### 2.2 已具备的资产（对齐时应保留）

- 行锚点滚动模型 + 恒定帧 + 行高表/估算，且单测钉住「估算 == 渲染」与滚动稳定性（`src/packages/tui/app/chat-style.spec.ts`、`src/packages/tui/app/scroll-model.int.spec.ts`、`src/packages/tui/app/transcript-scroll.spec.ts`）。
- 右侧轮数刻度栏：悬停 250ms 读数、点击/拖动 scrub、`[`/`]` 跳轮共用一套纯函数（`src/packages/tui/app/TimelineRail.tsx:46-47,165-204`，`scroll-model.ts:386-517`）。
- IME 光标停靠（Windows Terminal 拼音预览画在输入框内）。
- SGR 鼠标分包解析、命中区现量几何、拖动只认刻度列。
- 细节产品化：审批卡的 meaning/reason/risk/diff 与 escalation、计划评审带反馈退回、提问多题逐题、子代理实时卡、压缩活动行、任务条、设置页 checks/rows 编辑、会话两级选择器、mermaid ASCII。
- 动效基础设施（共享 ticker、动画/星光开关）。

### 2.3 用户 5 个问题的根因定位

| 用户反馈 | Numa 根因（文件:行） | Codex 对应做法 | 对齐项 |
|---|---|---|---|
| 不能鼠标直接选中复制 | 进程存活期全时开启 SGR 鼠标捕获（`App.tsx:454-470`），正文拖动只被刻度列消费（`TimelineRail.tsx:186`）；没有文本选区模型；`/copy` 仅取最后一条 `text` 条目并用平台命令写剪贴板（`src/packages/commands/index.ts:408-434`）；无 OSC 52、无 Markdown/HTML 复制 | 转录选区（字符/词/行、双击/三击、Shift 扩选、拖动自动滚动、表格选区）+ `copy_on_select` / PRIMARY selection + `is_copy_key` + copy mode + 原生/OSC 52 剪贴板（`transcript_view/input.rs:419-570`，`text_selection.rs:13-64`，`clipboard_copy.rs:1-120`） | P0-2（依赖 P0-1；剪贴板抽象 P1） |
| 思考折叠状态没了；工具调用与思考字样没有颜色区分 | 思考标签与正文都用 `TEXT.secondary`（`ChatView.tsx:432-457`），折叠只有全局 `Ctrl+T`（`App.tsx:1823-1825`）；工具卡一行 `⚙ 调用 xx 工具 · 状态`（`ToolCard.tsx:26-36,78-96`）同样暗淡，只有状态小字带色；无块级展开状态/活动组/回合折叠 | ReasoningSummaryCell 用 dim+italic 摘要、`• ` 前缀、独立 Markdown 渲染（`history_cell/messages.rs:365-455`）；ExecCell 活动点动画、`Running/Ran/Exploring/Explored`、绿✓/红• bold、bash 高亮、输出 dim（`exec_cell/render.rs:149-190,375-389,518-539`）；ActivityGroup + turn_details 折叠（`history_cell/activity_group.rs`，`transcript_view/turn_details.rs:1-110`） | P0-5（依赖 P0-1） |
| 思考输出过程中无法上滑，一直向下刷新 | 锚点按 `entry.id`；条目 id 迁移/消失时 `rowOfAnchor` 返回 `Number.MAX_SAFE_INTEGER`（`scroll-model.ts:204-217`），经 `layoutViewport` 夹成 `shift=0`（`:248-257`）直接回尾；无 `unseen_activity` 语义（只有距尾条数差 `App.tsx:139-163,688-690`） | `Position::Latest / Reading(Anchor)` + 稳定 `EntryKey` + 变更时重基（`transcript_view.rs:111-180`，`transcript_view/mutations.rs:20-35`），阅读中只置 `unseen_activity`，follow control 提示 `New activity · ↓ Back to bottom`（`transcript_view/follow_control.rs:52-110`） | P0-6 |
| 无法点击链接 | 无 OSC 8、无链接元数据；Markdown 链接只画强调色下划线 + `(url)` 文本（`MarkdownView.tsx:59-93`，`markdown.ts:41`），点击区只有按钮/卡片/刻度 | 链接挂在行模型上，写缓冲时合成 OSC 8；点击/悬停映射 `OpenLink / OpenDocument / OpenAgent`（`terminal_hyperlinks.rs:1-110`，`transcript_view/input.rs:25-46,138-157`）；OSC 22 手型指针（`tui/link_pointer.rs`） | P0-3 |
| 没有代码块，无法与正文区分 | 围栏代码只加两格缩进 + 淡色 ```` ```lang ```` 行，正文同 `TEXT.body` 暖白（`MarkdownView.tsx:245-260`）；无语法高亮、无行内代码/代码块主题层级 | syntect + two_face ~250 语言、30+ 主题、自定义主题、流式高亮、行内代码取主题 raw-markup 色（`render/highlight.rs:1-70,160-193`，`markdown_render.rs:1294-1345`） | P0-4 |

---

## 3. Codex TUI 对照基线

| 域 | Codex 实现（文件:行） | 要点 |
|---|---|---|
| 双转录模式 | `transcript_mode.rs:7-24`；`tui/alternate_screen.rs`；`insert_history.rs`；`app/owned_transcript.rs:172-178,320-336,1448-1455` | `Owned`（自有全屏，鼠标/选区/搜索/链接全自管）与 `Terminal`（inline + 写终端 scrollback，交给终端原生选择/搜索/回滚）；`alternate_screen` 可配；`raw_output_mode` / `fullscreen_transcript`（`config/types.rs:1059-1068`） |
| 终端协议 | `tui.rs:129-132,265-281,705-719,947-981`；`terminal_capabilities.rs`；`terminal_capabilities/{keyboard_modes,images,terminal_probe,ambiguous_width,tmux,tmux_clipboard}.rs` | 焦点事件、bracketed paste、Kitty 键盘增强栈、鼠标捕获按表面策略开关、同步输出/帧限速、终端标识/颜色级别/WSL/SSH/tmux/Zellij、OSC 查询（带 deadline）、原子清理、panic 恢复 |
| 转录引擎 | `transcript_view.rs:111-180` 及 20+ 子模块 | `Position::Latest / Reading(Anchor)`；选区（字符/词/行、双击/三击、Shift 扩选、边缘滚动、表格矩形/单元格、PRIMARY selection、`copy_on_select`）；`select_mode`（Vim 风格键盘选择、计数、mark、yank、表格导航）；`copy_mode`（整条/部分语义复制）；`search`（全量增量搜索、跨分页、footer、恢复原位置）；`disclosure` 折叠；`turn_details` 回合详情折叠；`follow_control`；`bookmark`；`dot_navigation`；`text_images`；`mutations`（`unseen_activity`） |
| 链接 | `terminal_hyperlinks.rs:1-110`；`transcript_view/input.rs:25-46,138-157`；`tui/link_pointer.rs`；`tui/alternate_screen.rs:80-100` | 链接以元数据挂在行模型上，**最后写缓冲才合成 OSC 8**（`\x1b]8;;url\x07text\x1b]8;;\x07`），不参与宽度计算；点击/悬停 OpenLink / OpenDocument / OpenAgent；OSC 22 手型指针；目的地安全过滤（控制符、8KB 上限） |
| Markdown/高亮 | `markdown.rs`；`markdown_render.rs:1-22,93-122,1294-1345`；`render/highlight.rs:1-70,160-193`；`diff_render.rs:1-36`；`wrapping.rs`；`width.rs` | pulldown-cmark 全量事件（表格/任务列表/删除线/数学/脚注事件/Mermaid/本地文件链接/内联可视化/自动 URL 识别）；表格按列类型分配宽度并可退成 key-value；syntect+two_face ~250 语言 + 30+ 内置主题 + 自定义 `.tmTheme` + 流式高亮；diff 带行号/gutter/明暗背景/16·256·真彩降级/语法高亮/跨行状态；URL 不拆行；BiDi；East Asian Ambiguous 宽度 |
| 流式渲染 | `streaming/mod.rs`、`streaming/controller.rs:1-75`、`markdown_stream.rs`、`markdown_text_merge.rs`、`table_detect.rs` | 换行门控收集 + 代码围栏/表格 holdback（表格稳定前不吐行）+ prose preview 暂留 + commit tick 分帧提交 + chunking 自适应排空 |
| 历史单元 | `history_cell/*`（30+ 文件）；`exec_cell/render.rs:149-190,375-389,518-539` | ReasoningSummaryCell、ExecCell（活动点动画、`Running/Ran/Exploring/Explored`、绿✓/红•、bash 高亮、输出 dim、省略行计数、交互输入）、ActivityGroup/ActivityDetails、hook/MCP/搜索/审批/计划/会话/异步问答/动态工具/内联可视化等 |
| 输入框 | `bottom_pane/textarea.rs:1-30`、`bottom_pane/chat_composer.rs:1-160` 及 `chat_composer/*` | 字素/文本元素原子化、可视行换行与鼠标选区/滚轮浏览、kill buffer + Ctrl+Y、undo/redo 快照与合并、Vim 模式、paste burst 检测、`Ctrl+R` 历史搜索、slash 参数补全（位置/命名/MCP server）、`@`（plugins/files/skills）与 `$`（skills/apps）提及、shell `!` 模式、图片粘贴（多平台）、外部编辑器、右键/中键粘贴、sparkle、footer 动态提示 |
| 弹层栈 | `bottom_pane/mod.rs`；`approval_overlay.rs`；`request_user_input/mod.rs`；`list_selection_view.rs`；`shortcut_overlay.rs`；`status_line_setup.rs`；`title_setup.rs`；`config_panel/mod.rs` | 统一 `BottomPaneView` 栈；通用 `ListSelectionView`（筛选/分页/开关/副操作/侧栏预览/列宽模式）；审批覆盖 Exec/Permissions/ApplyPatch/McpElicitation 多决策；提问卡 notes/分页/未答确认/自动解决倒计时；`?` 快捷键指南；`/statusline`、`/title`、`/config`；`/theme` 实时预览可取消还原；resume picker 分页 + 转录预览 |
| 状态/通知/标题 | `status_indicator_widget.rs:1-100`、`summary_shimmer.rs`、`shimmer.rs`、`motion.rs`；`notifications/mod.rs:14-48`、`notifications/osc.rs`；`terminal_title.rs:1-90`；`chatwidget/status_surfaces.rs:1-80` | 状态行标题采样渐隐/滚动 shimmer、计时、打断提示、详情多行；通知 OSC 9 / OSC 777 / BEL 可配 + 焦点过滤 + 事件类型 + tmux DCS + 字节上限；终端标题可配项、spinner、`[ ! ] Action Required` 闪烁、净化控制符/BiDi；状态栏 30+ 可配项 + 自定义 statusline provider |
| 动效/无障碍 | `motion.rs:22-80`、`screen_reader.rs:1-32`、`empty_state_animation.rs`、`app/pane_motion.rs`、`config/types.rs:1004-1019` | `MotionMode` 集中降级；启动探测屏幕阅读器自动关动画并落盘；reduced 下 spinner 静态 `◌`、shimmer 退纯文本；动画/特效分项开关；侧栏 180ms 缓动；首页 blossom 动画（Numa 已有自己的大字/星光） |
| 配置/键位 | `config/types.rs:992-1196`；`keymap.rs:1-180`；`keymap/bindings.rs`；`tui_keymap.rs` | `[tui]` 约 40 项；键位按上下文（global/chat/composer/editor/vim/list/pager/agents/approval）解析，冲突检测、chords/leader、`/keymap`、Vim 映射 |
| 工程/测试 | `src` 下 1,481 `.rs`、7,089 测试属性；`transcript_view_tests.rs` 等 | 快照测试覆盖各视图/弹层/主题/终端能力；有锚点存活、流式 holdback、选区、复制等行为测试 |

---

## 4. TUI 层差距清单（按域编号）

> 优先级：**P0** = 当前 5 个痛点及其直接根因；**P1** = 体验/能力明显缺口；**P2** = 架构/大改/可选。  
> 「改动面」：**TUI** = 只改 `src/packages/tui`（含测试/文档）；**共享偏好** = 需共享偏好/设置声明；**共享契约** = 需 runtime/contract 补投影（仍非内核）；**产品** = 见产品文档。

### A. 终端、屏幕与协议

| ID | Numa 现状 → Codex 做法 | 修法 | 优先级 / 改动面 |
|---|---|---|---|
| A1 | 只有备用屏硬编码（`src/packages/tui/index.ts:30-31,41-44`）→ Codex 支持 `Owned` 全屏 / `Terminal` inline scrollback / `raw_output_mode`（`transcript_mode.rs:7-24`，`insert_history.rs`） | 先保留全屏默认；补 inline/raw 作为终端原生滚动+选择逃生口（大改） | P2 / TUI |
| A2 | 鼠标跟踪**进程存活期全开** `1000;1002;1003;1006`（`App.tsx:454-470`）→ Codex 按表面策略：owned 开、inline 关（`tui.rs:129-132,705-719,947-981`） | 选区上线前先提供「Shift 原生选择」提示；新增鼠标捕获/复制偏好（`copy_on_select` 等） | P0/P1 / TUI + 共享偏好 |
| A3 | 无终端能力探测（直接写序列）→ Codex `terminal_capabilities.rs`（终端名、tmux/Zellij/screen、WSL、SSH、颜色级别、Windows 控制台、probe deadline） | 新增能力探测模块（终端识别 + 颜色级别 + tmux/WSL/SSH + 支持协议） | P1 / TUI |
| A4 | 无键盘增强 → Codex Kitty keyboard enhancement 栈 + modifier reporting + VS Code/WSL 规避 + 原子 pop/panic 恢复（`keyboard_modes.rs:1-120`） | 可选启用，仅检测到支持时 push/pop 配对 | P1 / TUI |
| A5 | 无 focus 事件、无显式 bracketed paste 管理、无同步输出/帧限速 → Codex `tui.rs:265-281` EnableBracketedPaste/EnableFocusChange + FrameRequester + synchronized update + `frame_rate_limiter.rs` | 启用 bracketed paste（`2004h/l`）与 focus tracking（`1004h/l`）；粘贴走单次 paste 事件；帧合并已有快照层可保持 | P1 / TUI |
| A6 | IME 光标已用 `useCursor` 停靠（`cursor.ts:19-35`）→ Codex 维护可见光标 + 隐藏光标锚点（`custom_terminal.rs:87-100`）+ 光标形状 | 基本对齐；补光标形状（输入/普通）与失焦隐藏 | P1 / TUI |
| A7 | 退出清理只有 teardown + `process.on('exit')` 还原 1049l（`src/packages/tui/index.ts:79-105`）→ Codex 全局 `ALTERNATE_SCREEN`、光标/键盘/鼠标/焦点恢复、panic/信号清理（`tui/alternate_screen.rs:24-120`，`tui.rs:328-420`） | 退出/异常统一恢复鼠标、焦点、光标可见、标题、键盘模式 | P1 / TUI |
| A8 | 仅回合结束 BEL `\x07`（`App.tsx:427-440`）→ Codex 通知可配 OSC9/777/BEL、仅失焦/总是、事件类型、tmux DCS、字节上限（`notifications/mod.rs:14-48`，`chatwidget/notifications.rs:1-100`） | 新增通知模块 + prefs（method/condition/types）；默认 Auto（OSC9 支持则用，否则 BEL）；审批/提问也可通知 | P1 / TUI + 共享偏好 |
| A9 | 无终端标题 → Codex `terminal_title.rs:1-90` + 可配项 `title_setup.rs:31-90` + activity spinner/action required 闪烁（`chatwidget/status_surfaces.rs:30-50`） | 默认标题 `Numa · <thread>`；运行中 spinner、等待审批闪烁；净化控制符；可配项 | P1 / TUI + 共享偏好 |
| A10 | Markdown 链接只是强调色+下划线+`(url)` 文本，不可点（`MarkdownView.tsx:59-93`）；无 OSC 8 → Codex `terminal_hyperlinks.rs` + `OpenLink/OpenDocument/OpenAgent`（`transcript_view/input.rs:25-46`）+ OSC 22 指针 | 行模型标注链接区间；折行后再合成 OSC 8；点击命中链接；本地文件链接走系统打开/预览 | P0 / TUI |
| A11 | `/copy` 仅 spawn `pbcopy`/`clip`/`wl-copy`（`src/packages/commands/index.ts:423-429`），无选区、无 OSC 52、无 HTML → Codex 原生剪贴板 + Markdown+HTML + OSC 52 + tmux 转发 + 未确认提示 + PRIMARY selection（`clipboard_copy.rs:1-120`，`clipboard_html.rs:1-30`） | 抽 TUI 的剪贴板抽象（native + OSC 52 兜底 + 平台命令 + 复制结果/未确认提示）；支持纯文本/Markdown/HTML | P0/P1 / TUI |
| A12 | 图片仅 PowerShell 剪贴板 + 半块字符（`clipboard-image.ts:22-44`，`image-blocks.ts:28-50`），Linux/macOS 不可用 → Codex Kitty/Sixel/iTerm2 + 图像解码缩放 + 占位重绘保持（`terminal_capabilities/images.rs:1-40`，`transcript_image.rs:1-70`，`image_decode.rs:1-35`） | 平台化图片粘贴（Windows/WSL/macOS/Linux）；优先 Kitty/Sixel/iTerm2，退回半块字符 | P1 / TUI |
| A13 | 宽度按码点粗判双宽（`display-width.ts:22-42`），无 BiDi、无 ambiguous width、无组合字符处理 → Codex `width.rs:1-70`、`wrapping.rs:1-80`、`terminal_hyperlinks/bidi.rs` | 引入 grapheme 分割 + 显示宽度表 + ambiguous width 可配；BiDi 至少不把控制符带入标题/OSC | P1 / TUI |
| A14 | 每次快照重排整树 Ink；无 resize reflow 上限、无分帧提交 → Codex `app/resize_reflow.rs`、`resize_reflow_cap.rs`、`streaming/commit_tick.rs` | 行模型缓存 + 只渲染可见窗口（已有 overscan）；流式提交节流 + resize 去抖 | P1/P2 / TUI |

### B. 转录渲染（Markdown、代码、思考、工具、Diff、图片）

| ID | Numa 现状 → Codex 做法 | 修法 | 优先级 / 改动面 |
|---|---|---|---|
| B1 | Markdown 子集：标题仅 1-3、无任务列表/删除线/数学/脚注/图片/HTML/嵌套列表/多行表格对齐（`markdown.ts:38-175`）→ Codex pulldown-cmark 全量事件 + 专用管线（`markdown_render.rs:1-22,93-122`） | 扩展 `markdown.ts`：任务列表、删除线、4-6 级标题、嵌套列表、表格对齐/单元格样式、图片（alt 占位） | P0 / TUI |
| B2 | 代码块无语法高亮：两格缩进 + 淡色 lang 行、正文同色（`MarkdownView.tsx:245-260`）→ Codex syntect+two_face、主题、流式高亮、行内代码主题色（`render/highlight.rs:1-70`） | 新建 TUI 语法高亮模块（可复用仓库已有 shiki 依赖或轻量引擎）；代码块按语言着色 + 主题；行内代码主题色；复制入口 | P0 / TUI |
| B3 | 流式 Markdown：每个 delta 全量 parse + 全树重渲染（`MarkdownView.tsx:276`），半截围栏/表格会闪 → Codex `streaming/*`（换行门控、围栏/表格 holdback、prose preview、commit tick、chunking） | 增量渲染控制器：按换行提交、代码围栏/未完表格 holdback、最后一行保留游标、缓存已渲染块 | P1 / TUI |
| B4 | 表格：固定框线或超宽退成 key-value（`MarkdownView.tsx:96-172`）→ Codex 按列类型分配宽度、迭代收缩、转置降级、表格可选中复制（`markdown_render.rs:12-46`，`transcript_view/select_mode/table.rs`） | 表格列宽按显示宽度与内容类型分配；单元格 span 样式；超宽降级规则明确；表格内换行/复制 | P1 / TUI |
| B5 | 链接不可点、URL 只补注；无自动 URL、无本地文件链接（`markdown.ts:41`，`MarkdownView.tsx:75-83`）→ Codex 自动 URL + OSC 8 + 本地文件链接/侧栏打开（`terminal_hyperlinks.rs`，`markdown_render/local_links.rs`） | 行内模型标注 link 起止列/目的地；渲染注入 OSC 8；本地路径识别与点击行为；宽度计算排除 OSC 8 | P0 / TUI |
| B6 | 思考：标签暗淡斜体 + 恒定 3 行瀑布/全局展开，标签与工具字样没有层级色差（`ChatView.tsx:432-457`）→ Codex ReasoningSummaryCell dim+italic、`• ` 前缀、独立 Markdown 渲染、transcript_only 控制（`history_cell/messages.rs:365-455`） | 标签 vs 正文分层（标签状态/强调色、正文 dim）；折叠态保留 3 行瀑布 + 每块独立展开/收起；完成后默认折叠；展开全文 Markdown 渲染 | P0 / TUI |
| B7 | 工具卡默认一行 `⚙ 调用 xx 工具 · 状态`，展开只显示 80/200 字符截断（`ToolCard.tsx:39-41,78-111`）；运行中无动画、无高亮、无行号/省略计数 → Codex ExecCell：活动点动画、`Running/Ran`、绿✓/红•、`Exploring/Explored`、bash 高亮、输出 dim、省略行提示、交互输入（`exec_cell/render.rs:149-190,222-236,375-389,518-539`） | 重构工具单元：状态点/动词颜色区分（运行 shimmer/完成绿/失败红/已拒绝）、命令语法高亮、输出 dim + 行截断 +「还有 N 行」提示、展开后完整参数/结果（滚动/分页）、disclosure 箭头；保留默认折叠 | P0 / TUI |
| B8 | 无工具活动聚合/回合详情折叠；相邻工具各自成行（`ChatView.tsx:465-473`）→ Codex ActivityGroup/ActivityDetails 聚合 + `turn_details` 默认折叠已完成回合 + disclosure（`history_cell/activity_group.rs`，`transcript_view/turn_details.rs:1-110`） | 同回合相邻工具归组，完成默认折叠为摘要（可展开每个调用）；`collapseTurnDetails` 偏好（共享偏好已有相近项） | P1 / TUI + 共享偏好 |
| B9 | Diff：纯红绿行 + 14 行折叠，无行号/gutter/背景/高亮（`DiffBlock.tsx:15-58`）→ Codex `diff_render.rs:1-36` 行号、gutter、主题背景、16/256/真彩、语法高亮、跨行状态、TAB 展开、折行保样式 | 新建 TUI 差异渲染器：行号、`+/-` gutter、主题背景、语法高亮；复制/滚动；审批 diff 共用 | P1 / TUI |
| B10 | 历史单元类型少：仅 12 种（`ChatView.tsx:401-548`）→ Codex 30+ 单元（会话、启动警告、警告、审批、计划、补丁、通知、分隔线、搜索、MCP、MCP 结果、活动、异步回复/问题、hook、动态工具、计算机活动等） | 按现有 contract 补：活动组、搜索/工具结果展示、系统事件/分隔线等；不在 contract 的类型见产品文档 | P1 / TUI |
| B11 | 图片：用户消息只有「🖼 N 张图片 · 点击预览」，无助手产物图片、无协议渲染（`ChatView.tsx:338-366`，`App.tsx:1122-1128`）→ Codex `transcript_image.rs:1-70` + `transcript_image/composer.rs` | 先接已有 user `images` 的协议渲染/缩略图；助手产物图片若无 contract 字段，属共享契约/产品需求 | P1/P2 / TUI（已有字段部分） |
| B12 | 无「复制代码块/工具输出/选中文本」入口；`/copy` 只复制最后一条文本（`src/packages/commands/index.ts:408-434`）→ Codex 语义 copy mode + Markdown/HTML | 随选区/复制层一起：复制选中、代码块、整条回复、工具输出；富文本剪贴板可选 | P0/P1 / TUI |
| B13 | 无表格/列表特定宽度与折行策略；CJK 折行由 Ink 处理，超长行 `clipLine` 硬截（`ChatView.tsx:107-142`）→ Codex `wrapping.rs`（URL 不拆、adaptive wrap）、`line_truncation.rs` | 行模型统一折行：URL 不拆、CJK/emoji 边界、续行缩进 | P1 / TUI |
| B14 | Mermaid：自研 ASCII 图（1392 行，失败退回源码+原因）→ Codex 有 mermaid 管线 + 流式/快照测试；**这是 Numa 少数可保留的特色** | 保留；后续可复用新语法高亮/主题色 | 保留 |

### C. 转录交互（选择、复制、搜索、链接、滚动、折叠）

| ID | Numa 现状 → Codex 做法 | 修法 | 优先级 / 改动面 |
|---|---|---|---|
| C1 | 无文本选区：鼠标拖拽只给刻度列认（`click.ts:75-115`，`TimelineRail.tsx:186`）→ Codex 字符/词/行、双击/三击、Shift 扩选、边缘自动滚动、跨条目、表格矩形/单元格、PRIMARY selection、`copy_on_select`（`text_selection.rs:13-64`，`transcript_view/input.rs:1-16,419-570`，`selection.rs:1-20`） | 新建选区层：内容坐标 anchor/active（entry id + char offset），渲染选中 span 反显；拖拽状态机（down/drag/up、阈值、自动滚动）；双击选词、三击选行；Shift 扩选；与刻度栏/卡片点击优先级互斥 | P0 / TUI |
| C2 | 无复制选中/Cmd+C；`/copy` 只取最后一条 `text`（`src/packages/commands/index.ts:410-418`）→ Codex `is_copy_key`（Ctrl+C/Cmd+C/Ctrl+Shift+C/Ctrl+Insert）+ copy mode 整段/部分/单条（`copy_mode.rs:22-110`） | 有选区→复制选区并清选区（反馈「已复制 N 字符」）；无选区→保持现状 `/copy`；右键复制可选；走新剪贴板抽象 | P0 / TUI |
| C3 | 无键盘选择模式 → Codex `select_mode`（Vim motion/计数/mark/yank/表格导航，`select_mode.rs:1-120`） | 先做 `Shift+↑↓←→` 扩选、`Esc` 取消；Vim select mode 作为 P1/P2 独立项 | P1 / TUI |
| C4 | 无 transcript 搜索 → Codex 增量搜索全量转录、跨分页、footer 进度/计数、保留原位置、循环（`transcript_view/search.rs:1-8`，`search_footer.rs`，`search_presentation.rs`） | `Ctrl+F` 搜索：按行模型扫描，匹配高亮 + 当前项反显 + footer `第 n/m 个`，Enter/n/N 跳转并滚动，Esc 还原原锚点 | P1 / TUI |
| C5 | 链接不可点、无 hover/pointer → Codex `ViewAction::OpenLink/OpenDocument/OpenAgent` + OSC 22（`transcript_view/input.rs:25-46`，`transcript_view.rs:542-650`） | 行模型存链接区间；点击处理先查链接；支持 OSC 22 手型指针；打开系统浏览器/文件预览 | P0 / TUI |
| C6 | **滚动锚点会被 live 更新拉回尾部**：锚点按 `entry.id`；id 消失时 `rowOfAnchor` 返回 `MAX_SAFE_INTEGER`，经 `layoutViewport` 夹成 `shift=0` 回尾（`scroll-model.ts:204-217,254-257`）；流式 live 尾 id 变化/条目迁移时阅读位置弹回底部；无 `unseen_activity` 语义（只有距尾条数差 `App.tsx:139-163,688-690`）→ Codex `Position::Reading(Anchor)` + 稳定 `EntryKey`/重基（`transcript_view.rs:111-160`，`mutations.rs:20-35`），新内容只置 `unseen_activity`，follow control 显示 `New activity · ↓ Back to bottom`（`follow_control.rs:52-110`） | ① 锚点失效时**不要回尾**：保留最近相邻锚点/相对视口位置；② live 尾提供稳定键（流式期间 id 不变，live→settled 迁移时重基锚点）；③ `unseen_activity` 布尔：Reading 状态有新 finalized 条目/live 活动置位，回底清除；④ 回归测试：长流式 thinking/text 中上滑，跨 N 次快照、live→settled 后视口顶内容不变 | **P0** / TUI |
| C7 | 滚动快捷键：PgUp/PgDn、↑↓/j/k（overlay）、`[`/`]` 跳轮、滚轮 3 行固定；无 Ctrl+Home/End；回底仅空输入 Enter/End（`App.tsx:1557-1565,1786-1793,1814-1822`，`TranscriptViewport.tsx:53`）→ Codex `Ctrl+Home/End`（含 Alt+< / > 备用，`input.rs:61-110`）、滚轮速度 `mouse_scroll_speed`、`Esc` 回底 | 加 Ctrl+Home 到顶、Ctrl+End 回底、`Esc` 在 Reading 回底（与 Esc 打断/撤回优先级要对）；`wheelLines`/speed 偏好 | P0/P1 / TUI + 共享偏好 |
| C8 | 折叠：思考全局 `Ctrl+T`（非逐块）、工具卡点击、计划/diff `v`（`App.tsx:1823-1825`，`ChatView.tsx:465-473`）；无逐条 disclosure 焦点/键盘导航 → Codex `disclosure.rs`（活动焦点、展开箭头 `▸/▾/⌕`、键盘聚焦、状态按 entry 键保持，`transcript_view/disclosure.rs`，`turn_details.rs:50-110`） | 每块思考/工具/活动组独立展开状态；折叠箭头可点且可键盘聚焦；`Ctrl+T` 全局保留兼容 | P0/P1 / TUI |
| C9 | 回看浮层 `Ctrl+O` 复用 `Entry`，无搜索/选区/复制（`TranscriptOverlay.tsx:60-107`）→ Codex `TranscriptOverlay` 复用同一 `TranscriptView`，天然具备搜索/选区/链接/复制（`pager_overlay.rs:1-100`） | 行模型/选区/搜索做成视口能力，聊天区与回看浮层共用；浮层内加搜索与选区复制 | P0/P1 / TUI |
| C10 | 双击 Esc 撤回 = fork 新会话最后一条用户消息并放回输入框（`App.tsx:1046-1075,1794-1812`）→ Codex 双击 Esc 进入回看选轮，方向键选任意提示词，Enter 回到该轮前并放回输入框（`app_backtrack.rs:1-90`） | 保留 Numa fork 语义，升级为可浏览选择（回看里选轮/选用户消息）；或提供两档 | P1 / TUI |
| C11 | 无书签/会话内位置恢复；会话切换回来靠重新加载 → Codex `bookmark.rs`、`saved_position`、`held_reading`（`transcript_view.rs:111-180`） | 切会话保存 Reading 锚点与滚动量，回来恢复 | P2 / TUI |

### D. 输入框与 Composer

| ID | Numa 现状 → Codex 做法 | 修法 | 优先级 / 改动面 |
|---|---|---|---|
| D1 | 受控 `value+caret` 单 Text；只有字符级 ←→/Home/End 与 4 个 emacs 键（`Composer.tsx:353-480`）→ Codex `TextArea`：字素/文本元素原子化、可视行换行、鼠标选字/滚轮浏览、单条 kill buffer + Ctrl+Y、undo/redo（`textarea.rs:1-30`） | 升级为独立 TextArea 模型：grapheme 光标、词移动/删除、kill/yank、undo/redo、鼠标点选/拖动选、滚轮浏览（光标留原位） | P1 / TUI |
| D2 | 无 Vim 模式 → Codex 完整 Vim（normal/insert/replace/operator/text object/counts/register/search/undo，`textarea/vim_commands.rs`，`keymap.rs:287-370`） | 可选 `/vim` + 偏好 `vimModeDefault`；完整 normal/insert/replace 与常用 motion/operator | P1/P2 / TUI + 共享偏好 |
| D3 | 历史：↑↓ 仅空草稿；持久 200 条压平（`Composer.tsx:457-470`，`history-store.ts:12-40`）→ Codex 持久+会话内历史（含元数据/附件）、`Ctrl+R` 反向搜索、footer 预览、Esc 还原草稿（`chat_composer_history.rs`，`history_search.rs:1-40`） | 加会话内历史 + 富条目（保留选区/附件）；`Ctrl+R` 搜索 + footer 行；↑↓ 支持草稿中间翻阅；可编辑后再提交 | P1 / TUI |
| D4 | 无撤销/重做 → Codex `edit_history.rs` 快照 + 合并；撤销包含附件；粘贴 burst 单独一步；Vim 事务 | 随 TextArea 模型补 undo/redo（Ctrl+Z/Y、Ctrl+Shift+Z），提交后清空栈 | P1 / TUI |
| D5 | 无 paste burst 检测（依赖 Ink/终端；Windows 无 bracketed paste 时快速输入可能误触发）→ Codex `paste_burst.rs:1-30`（间隔窗口、pending first char、retro capture、Enter 抑制窗口） | 加轻量 `pasteBurst` 状态机（启用 bracketed paste 后保留 Windows 兜底） | P1 / TUI |
| D6 | 贴图仅 Ctrl+V 且仅 Windows PowerShell；无 Linux/macOS；无粘贴占位/光标处挂附件（`clipboard-image.ts:22-44`，`App.tsx:1079-1107`）→ Codex 剪贴板图片 worker（macOS/WSL/Windows/Linux 暂存文件）、粘贴位置保留、pending image guard、拖入图片、1GiB 上限、composer 缩略图（`clipboard_paste.rs:1-40`，`chat_composer/image_paste.rs:1-35`） | 平台化剪贴板（与 A12 共用）；粘贴位置按光标固定；支持文件拖入/路径；失败给原因 | P1 / TUI |
| D7 | 补全：仅行首 `/` 命令、`/model ` 参数、`@` 文件（单 token，多根）；5 行窗口（`Composer.tsx:227-288`，`src/packages/commands-core/commands-completion.ts:38-77`）→ Codex `@` = plugins/files/skills、`$` = skills/apps、slash 参数（位置/命名/`--name=`/MCP server）、plugin/skill popup、模糊匹配与使用频率排序、原子文本元素与分隔符规则（`chat_composer.rs:1-160`，`mentions_v2/*`，`slash_argument.rs:1-40`） | 先补：命令参数补全（policy/effort/permission/review 等）、`$` 技能、`@` 插件提及（视 runtime 投影）；分隔符/原子范围；统一列表风格 | P1 / TUI（依赖现有清单） |
| D8 | 无 `!` shell 模式 → Codex 输入首字符 `!` 进 shell 模式、隐藏补全、footer 区分（`chat_composer.rs` 头注释） | 若 runtime 支持 shell 执行：加 `!` 前缀模式；否则不做 | P2 / 产品 |
| D9 | 无外部编辑器 → Codex `VISUAL/EDITOR` 打开临时文件，尊重沙箱可写目录（`external_editor.rs:1-60`） | 加偏好 + 启动子进程外部编辑器（Windows 注意 .cmd shim） | P1 / TUI |
| D10 | 无右键/中键粘贴 → Codex `app/right_click_paste.rs:1-70`（Auto/On/Off，inline/SSH/owner 限制） | 视终端支持做右键粘贴（可选默认 Auto） | P2 / TUI |
| D11 | 换行/提交键固定：Shift+Enter / Ctrl+J 换行（`Composer.tsx:413-417`）→ Codex submit/queue/newline 均可配，运行中 Enter 默认入队（`keymap.rs:239-250`，`bottom_pane/mod.rs` 头注释） | 支持键位配置；运行中 Enter 入队；排队预览（见 D12） | P1 / TUI + 共享偏好 |
| D12 | 运行中提交：Numa 由 runtime 收件箱排队，状态栏只显示 `⌛ 排队 N 条`（`StatusBar.tsx:194-195`）；无排队预览/编辑 → Codex `pending_input_preview.rs` + `edit_queued_message` 键（`keymap.rs:216`） | 加待发送预览条；可编辑/撤回排队消息（runtime 已有 `editQueued/removeQueued/steerQueued`） | P1 / TUI 接共享层 |
| D13 | 草稿只存在组件状态；会话切换/关闭可能丢 → Codex 会话草稿恢复（`input_restore.rs`、local history） | 草稿按会话持久化，切会话恢复 | P1 / TUI |
| D14 | 无 sparkle/输入效果（首页有星光）→ Codex `sparkle.rs`/`sparkle_field.rs` | 可选装饰；不做也行 | P2 / TUI |

### E. 浮层、卡片与设置

| ID | Numa 现状 → Codex 做法 | 修法 | 优先级 / 改动面 |
|---|---|---|---|
| E1 | 每个选择器手写键盘路由与重复样式（`App.tsx:1567-1785`，`ModelPicker`/`PresetPicker`/`SkillsPicker`/`AgentsOverlay`）→ Codex 统一 `ListSelectionView`（筛选/分页/开关/副操作/侧栏预览/列宽模式/滚动状态，`bottom_pane/list_selection_view.rs:1-120`） | 抽 `ListSelection` 组件与 reducer，所有 picker 复用；统一搜索/分页/列布局 | P1 / TUI |
| E2 | 审批卡覆盖 y/a/p/n/v 与 risk/meaning/reason/policy/escalation/hardline（`ApprovalCard.tsx:56-183`），但不支持长命令滚动/命令高亮/更多决策说明 → Codex `ApprovalOverlay` 覆盖 Exec/Permissions/ApplyPatch/McpElicitation 多决策、命令高亮、diff、网络/权限附加信息、键位可配（`bottom_pane/approval_overlay.rs:1-140`，`render/highlight.rs`） | 命令语法高亮；长内容可滚动/展开；补决策粒度；键位接 keymap | P1 / TUI |
| E3 | 提问卡逐题作答、单选/多选/自由文本、Esc 跳过（`AskCard.tsx:38-130`，`App.tsx:1475-1508`）→ Codex `RequestUserInputOverlay` 每题选项+notes、Tab 分页、未答提交确认、自动解决倒计时、滚动（`request_user_input/mod.rs:1-150`） | 每题独立 notes/多题 tab/未答确认/滚动；长选项可折叠 | P1 / TUI |
| E4 | 设置页 schema 驱动、三级导航、checks/rows 编辑，但无搜索/字段内联帮助入口（`SettingsOverlay.tsx:112-476`，`settings-model.ts`）→ Codex `/config` 目录 + 分组编辑 + 搜索 + 专用面板（`config_panel/mod.rs:1-90`） | 加 `/settings <词>` 搜索/过滤；状态栏/主题/键位/标题入口复用 SettingsOverlay | P1 / TUI |
| E5 | 无 `/theme` 选择器与实时预览/取消还原 → Codex `theme_picker.rs:1-30`（30+ 主题 + 自定义 `.tmTheme` + 侧栏预览 + 取消还原） | 配合主题系统：列表选择 + 实时预览 + Esc 还原 + 回车持久化 | P1 / TUI |
| E6 | 无 `/statusline` 配置（只有固定段开关）→ Codex `status_line_setup.rs:57-190`（30+ 项、排序、自定义 provider、颜色） | 状态栏升级为项清单配置（顺序/开关/自定义命令输出可选）；持久化到 prefs | P1 / TUI + 共享偏好 |
| E7 | 无终端标题配置 → Codex `title_setup.rs:31-90` | 随 A9 加配置面板 | P1 / TUI + 共享偏好 |
| E8 | 无 `?` 快捷键指南 → Codex `shortcut_overlay.rs:1-110`（分组动作列表、可切键盘、响应式） | 根据键位注册表自动生成 `?` 面板 | P1 / TUI |
| E9 | 会话选择器已较完整（两级、活动/归档、筛选、改名/置顶/归档/恢复/删除确认/分叉，`SessionPicker.tsx:78-213`），但无转录预览、无分页、无列表模式配置 → Codex `resume_picker.rs:1-100` + `resume_picker_transcript_preview.rs` + 分页/归档/来源过滤 | 加右侧/下方转录预览、分页加载、`sessionPickerView`/排序配置 | P1/P2 / TUI（预览数据用 runtime 已有接口） |
| E10 | 计划卡正文纯文本折叠（`PlanReviewCard.tsx`）→ Codex 计划 Markdown 渲染 + 滚动 + 计划模式产品面 | 计划正文按 Markdown 渲染 + 可滚动；`/plan` 产品面见产品文档 | P1 / TUI |
| E11 | 审批/提问/MCP elicitation 等更广的表单类视图（MCP 表单、hooks 浏览器、app link 等）→ Codex 多个 BottomPaneView（`mcp_server_elicitation.rs`，`hooks_browser_view.rs`，`app_link_view.rs`，`user_verification.rs`） | Numa runtime 有 `mcp`/`hooks` 等包，但对应表单型交互是否有完整投影/是否要 TUI 形态是产品级问题，见产品文档 | 产品 / 见产品文档 |

### F. 状态栏、页脚、通知与活动展示

| ID | Numa 现状 → Codex 做法 | 修法 | 优先级 / 改动面 |
|---|---|---|---|
| F1 | 状态栏固定 12 段、固定顺序；无 git 分支/PR/项目名/hostname/rate limit/版本/线程名/provider/任务进度等（`StatusBar.tsx:180-242`）→ Codex 30+ 可配项 + 自定义 provider（`status_line_setup.rs:57-190`，`config/types.rs:1120-1128`） | 项清单可配（开关已有一半）+ git 分支等低成本项；预留自定义 provider | P1 / TUI + 共享偏好 |
| F2 | 无动态页脚/提示行（只有卡片/浮层固定 HINT 字符串，`keymap.ts:47-58`）→ Codex `footer.rs` + `passive_hints.rs` 优先级适配、两行回退、交互提示（queue/newline/external editor/transcript/search/agents/shell/vim/plan/goal/ide/context/warning） | Composer 底行做 context-sensitive hint 区；按优先级丢弃；`?` 打开快捷键（接 E8） | P1 / TUI |
| F3 | 直播活动行：chat 尾部压缩行 + 状态栏状态点；无独立状态标题 shimmer/耗时/详情多行/打断提示/后台进程控制 → Codex `StatusIndicatorWidget`（标题采样渐隐、shimmer、计时、详情 3 行、hook 活动、打断键提示，`status_indicator_widget.rs:1-100`，`summary_shimmer.rs`） | 把现有压缩行升级为通用活动行（标题/详情/计时/打断键/shimmer），保留现有 ticker | P1 / TUI |
| F4 | 无按焦点/事件类型过滤的通知（见 A8） | 同 A8 | P1 / TUI |
| F5 | 无后台线程审批队列预览/统一执行页脚/异步问题提示 → Codex `pending_thread_approvals.rs`、`unified_exec_footer.rs`、`async_questions.rs` | 先看 runtime 是否有 `surfaces.backgroundWorks` 等数据，决定是否 TUI 呈现（见 H7/产品文档） | P1/P2 / TUI 接共享层 |
| F6 | `/status` 只走 notice 文本 → Codex `/status` 卡 + 状态面板 + 用量/限额（`status/*`：card/rate_limits/thread_usage/account） | `/status` 输出富卡片（会话、模型、权限、ctx、速率限制、费用） | P1/P2 / TUI |

### G. 主题、键位、动效与无障碍

| ID | Numa 现状 → Codex 做法 | 修法 | 优先级 / 改动面 |
|---|---|---|---|
| G1 | 固定 hex 色板（`theme.ts:17-53`）；无 `/theme`、无明暗探测、无自定义主题、无颜色级别降级 → Codex 主题体系（30+ 内置、自定义 `.tmTheme`、`/theme` 实时预览、自动明暗、ANSI/256/truecolor 量化、状态栏用主题色，`render/highlight.rs:160-193`，`theme_picker.rs`） | 新建可切换主题对象（tokens：accent/text/secondary/border/status/diff/syntax palette）；探测颜色级别与背景；`/theme` + 偏好持久化；语法高亮与 diff/状态栏共用 | P1 / TUI + 共享偏好 |
| G2 | 键位硬编码在各组件 + `keymap.ts` 只是文案表（`keymap.ts:8-11`，`App.tsx:1376-1831`）；不可改键、无上下文冲突检测 → Codex `RuntimeKeymap` 分上下文 + chords/leader + 冲突校验 + `/keymap`（`keymap.rs:1-180`，`keymap/bindings.rs`，`tui_keymap.rs`） | 抽 `keymap.ts` 为动作注册表（action id + 上下文 + 默认绑定 + 显示文案），App/Composer/浮层从表取；偏好支持覆盖与冲突校验；`/keymap` 展示/编辑 | P1 / TUI + 共享偏好 |
| G3 | 动效仅 `ShimmerText` + 首页大字/星光；`prefs.ui.motion` 两项；TUI 不探测系统 reduced motion/屏幕阅读器（`motion.tsx:22-64`，`Home.tsx:75-107`）→ Codex `MotionMode` + `screen_reader.rs` 探测后永久关闭 + reduced 降级（静止 `◌`、纯文本 shimmer）+ 细粒度 `TuiEffects`（`motion.rs:22-80`，`config/types.rs:1004-1019`） | 保留现有动效；增加 TUI 端 reduced-motion 探测（环境变量/终端设置）、`--no-motion`、更多特效分项；弹层/页面切换动效（若 Ink 可做）不应造成行高抖动 | P1 / TUI |
| G4 | 无屏幕阅读器/无障碍模式；颜色是唯一信息载体（状态仅靠色差）→ Codex screen reader 探测 + reduced 模式 + 文本标签补充 | 关键状态同时给形状/文字（已有 ✓✗◐ 等，保持）；加 `screenReader`/`reducedMotion` 偏好自动关动效 | P1/P2 / TUI |
| G5 | Unicode/BiDi 简化（见 A13） | 同 A13 | P1 / TUI |
| G6 | `NO_COLOR`：Ink/chalk 有基础色降级，但主题、真彩逻辑自管 → Codex `terminal_palette` 彩色级别（`StdoutColorLevel`）统一探测 | 统一色彩级别探测，渲染只走 theme token | P1 / TUI |

### H. 共享层已有、TUI 尚未消费（不算内核缺口）

| ID | 共享层已有（文件:行） | TUI 现状 | 修法 | 优先级 / 改动面 |
|---|---|---|---|---|
| H1 | `ToolCallView` 已有 `subCalls`、`presentation`、`change`、`argsPreview`、完整 `resultText`、`durationMs`（`src/contract/transcript.ts:24-110`） | `ToolCard.tsx` 只用名字/状态/耗时，展开截断 80/200 字（`ToolCard.tsx:39-41,78-111`）；`subCalls`/`presentation`/`change` 未用 | 在 TUI 工具卡/活动组渲染这些字段；无需改 runtime | P0/P1 / TUI |
| H2 | 共享 `UiPrefsView` 已有 `processFold`、`collapseTiming`、`foldedReplies`、`reasoningDefaultOpen`、`toolDefaultOpen`、完成音/通知等（`src/contract/session.ts:197-300`） | `App.tsx:444-452` 只读 `reasoningDefaultOpen`；折叠只靠本地 `expandedTools` + 全局 `expandThinking` | 接 `toolDefaultOpen`、回合/过程折叠、完成音等；TUI 设置页暴露 | P1 / TUI |
| H3 | runtime 已有队列编辑 `editQueued/removeQueued/steerQueued`（`src/packages/runtime/index.ts:155-169`） | 状态栏只显示 `⌛ 排队 N 条`（`StatusBar.tsx:194-195`） | 加排队预览/编辑/撤回 UI（D12） | P1 / TUI |
| H4 | runtime 已有队友/子代理接口 `listTeammates/openTeammate/stopTeammate/messageTeammate/removeTeammate/peekTranscript`（`src/packages/runtime/index.ts:329-386`） | 只有简单名单 + 只读转录（`AgentsOverlay.tsx`） | TUI 可加更丰富名单/操作；完整指挥官是产品级（见产品文档） | P1 / TUI |
| H5 | runtime 已有 `worktree` 创建/列举/移除（`src/packages/runtime/index.ts:178-192`）与 `surfaces.worktree`（`src/contract/runtime.ts:495`） | TUI 无入口 | 可选 TUI 入口；完整工作树浏览器是产品级 | P2 / TUI（如产品批准） |
| H6 | runtime 已有 `usageStats`（`src/packages/runtime/index.ts:639`）、`sideAsk/sideAskCancel`（`:644-677`）、`restoreSessions/purgeSessions/renameSession/setSessionPinned/listUserMessages/forkSession`（`:683-706`） | TUI 只接了部分命令/选择器动作；用量仅 `/usage` 文本 | 按需接入 TUI 展示；完整仪表盘/侧问交互属产品级 | P1/P2 / TUI |
| H7 | `RuntimeSurfaces` 已投影 `git`、`permissionPresets`、`preset`、`backgroundWorks`、`planDirectory`、`scheduled`、`superagent`、`worktree`、`voice` 等（`src/contract/runtime.ts:450-500`） | TUI 只消费 `pendingApproval/pendingQuestion/pendingPlan/goal/todos/mode/policy` 等少数几项（`App.tsx:194-196,2042,2080,2151`） | 选适合 TUI 的投影做条/面板（如 git、backgroundWorks）；其余产品级另议 | P1/P2 / TUI |
| H8 | 仓库已有 shiki / react-markdown / remark-gfm 依赖（`package.json:90-119`）；桌面侧已有 Markdown 高亮管线（`src/packages/ui-primitives/ui/markdown.tsx:1-30`，`src/packages/ui-primitives/ui/highlight.ts:1-20`）与折叠/过程分组逻辑（`src/packages/ui-transcript/ui/fold-state.ts:1-30`，`src/packages/ui-transcript/ui/process-groups.ts`，`src/packages/ui-transcript/ui/round-fold.tsx`） | TUI 是 Ink 渲染，不能直接复用 DOM 组件；目前完全手写子集、无高亮、无分组折叠 | TUI 端无法直接 import DOM 组件，但可复用语言/主题映射与纯函数逻辑思路（或抽公共纯模块）；也可直接用 shiki（需评估 TUI 启动/内存成本） | P0/P1 / TUI（复用需设计） |

### I. 工程、测试与扩展

| ID | Numa 现状 → Codex 做法 | 修法 | 优先级 / 改动面 |
|---|---|---|---|
| I1 | 18 个 spec / 460 用例，多为 Ink 假 stdout 帧断言与几何探针；无终端协议级/PTY 测试；无主题/快照矩阵 → Codex 7,089 测试属性 + insta 快照 + 终端能力/选区/流式测试 | 随 P0 加：选区/复制/链接/OSC 帧断言（`FORCE_COLOR=3`）；PTY 集成探针/Windows Terminal 手验清单；快照回归 | P1 / TUI |
| I2 | TUI 扩展点仅 `TUI_SLOTS.noticeExtensions`（`src/packages/tui/index.ts:48-65`，`src/packages/ui-core/tui-plugin-api.ts:15-22`）→ Codex 插件目录/App/连接器/MCP/状态栏 provider/动态工具等扩展面 | 保持 Numa 插件架构，按需加 TUI slot（状态栏段、工具卡装饰等）；先不加 | P2 / TUI |
| I3 | 行高估算与渲染强耦合：任何结构变化要同步 `estimateLines`，否则滚动漂移（`scroll-model.ts:63-109`，`src/packages/tui/app/chat-style.spec.ts` 有「估算 == 渲染」测试） | 改为从同一行模型产出行数（渲染与估算共用 layout），消除双口径；新渲染器上线重跑估算一致性 | P1 / TUI |
| I4 | 偏好只有 `ui.statusBar.*`、`ui.reasoningDefaultOpen`、`ui.motion.*`（`src/contract/session.ts:139-300`，`src/packages/settings/index.ts:374-470`）→ Codex `[tui]` 约 40 项 + `ConfigEditsBuilder` | 按 P1 特性逐项加共享偏好或 TUI 私有 prefs，并补设置页/文档 | P1 / TUI + 共享偏好 |

---

## 5. 对齐清单

### 批次 1（P0，直接解决当前 5 个问题 + 地基）— 建议先做

| 编号 | 对齐项 | 关键改动位 | 验收 | 规模 |
|---|---|---|---|---|
| P0-1 | **语义行模型**：条目渲染为「逻辑行 → 换行后的物理行 + 源偏移 + 样式 span + 链接区间」，估算与渲染共用 | 新 TUI 行模型模块（参考 Codex `HyperlinkLine`/`TextLayout`，`terminal_hyperlinks.rs`、`transcript_view/text.rs`）；`ChatView`/`MarkdownView`/`scroll-model.ts:63-109` 改由它产行数 | 同一条目在 40/60/100 列下行数与 layout 一致；`chat-style.spec.ts` 的「估算==渲染」全绿；`test:tui` 全绿 | M |
| P0-2 | **转录选区 + 复制（问题 1）**：拖选（字符/词/行，双击/三击、Shift 扩选、边缘自动滚）、选区反显、`Ctrl+C/Cmd+C/Ctrl+Shift+C/Ctrl+Insert`、右键复制、`/copy` 复制选区或整条、复制反馈、空选区不破坏剪贴板；`copy_on_select`/`clear_selection` 可选默认关 | 新 `transcript-selection.ts`（anchor/active 内容坐标，参考 `transcript_view/selection.rs`、`text_selection.rs:13-64`）；新 `clipboard.ts`（native+OSC52+平台命令，参考 `clipboard_copy.rs`）；`App.tsx:1380-1445` 鼠标路由加 down/drag/up 状态机；`ChatView` 选区着色；`TranscriptViewport` 暴露 scroll-into-view | 单元：选区坐标/双击词/三击行/跨条目反显 SGR；集成：假 stdin 发 SGR 拖拽 → 剪贴板 stub 收到正确文本；空选区不调用剪贴板；不破坏刻度栏 scrub/卡片点击/选择器点击现有测试；真机 Windows Terminal Shift 外拖选复制 | M |
| P0-3 | **OSC 8 链接可点（问题 4）**：Markdown 链接/裸 URL/本地文件路径生成链接区间；折行后再合成 OSC 8（不参与宽度）；点击打开（系统 opener/文件预览）；可选 OSC 22 手型；安全过滤控制符/超长目的地 | 行模型产链接区间；`MarkdownView.tsx:59-93` 不再拼 `(url)` 文本（或仅 hover 显示）；`App.tsx` 点击优先查链接；新 `links.ts`（OSC8 合成、URL 提取、打开器，参考 `terminal_hyperlinks.rs:1-110`、`tui/link_pointer.rs`）；`markdown.ts:41` 扩 bare URL | 单元：帧含 `\x1b]8;;<url>\x07` 且剥离后显示宽度不变；链接区间点击触发注入的 opener；控制符 URL 不生成 OSC8；真机点击打开通过 | S/M |
| P0-4 | **代码块语法高亮 + Markdown 补齐（问题 5）**：引入语法高亮引擎 + 主题 token；代码块/行内代码/工具 bash/后续 diff 共用；补任务列表、删除线、4-6 级标题、嵌套列表、表格单元格样式 | 新 `syntax.ts` + 主题 token；`markdown.ts:38-175` 扩 block/span；`MarkdownView.tsx:245-260` 代码块高亮；`ToolCard` 命令高亮；`chat-style.spec.ts`/`markdown-render.spec.ts` 更新 | 帧断言：TS/JS/Python/bash/JSON 等不同前景色 SGR；未知语言退纯文本；行数不变；超大输入（>512KB 或 >10k 行、单行 >4KiB）跳过高亮回退；真机代码块与正文可区分 | M |
| P0-5 | **思考/工具/活动视觉层级与折叠（问题 2）**：思考标签与正文分层、每块独立展开/收起（点标题/块/键盘）、流式呼吸色+spinner 保留；工具卡：活动点动画、`Running/Ran/Exploring/Explored`、绿✓/红•、输出 dim、省略行计数、展开完整参数/结果（可滚动/分页）、活动组聚合、`collapseTurnDetails` 默认折叠已完结工具；接 `toolDefaultOpen` | `ChatView.tsx:432-457` 思考层级；`ToolCard.tsx:26-111` 重构（参考 `exec_cell/render.rs`、`history_cell/messages.rs:365-455`）；`App.tsx` 思考展开集合按 entry id；`scroll-model.ts:63-109` 同步估算；活动组参考 `history_cell/activity_group.rs`、`transcript_view/turn_details.rs` | 帧断言：思考标签/工具动词颜色 SGR 与正文不同；运行中工具动画帧变化；展开完整 args/结果并有「还有 N 行」；折叠/展开行数与估算一致 | M |
| P0-6 | **滚动稳定性与跟随（问题 3 根因）**：① 锚点失效不回尾（保留相邻锚点/相对位置）；② live→settled id 迁移或条目替换时重基；③ `unseen_activity` + 胶囊区分「新活动」；④ `Ctrl+Home/End` 到顶/回底，`Esc` 在 Reading 回底（优先级要正确）；⑤ 可选 `mouseScrollSpeed` | `scroll-model.ts:204-217,254-257`；`TranscriptViewport.tsx:140-150,244-252`；`ChatView.tsx` live 尾 id 稳定/迁移；`App.tsx:139-163,688-690,1786-1793`；参考 `transcript_view.rs:111-180`、`mutations.rs:20-35`、`follow_control.rs:52-110` | 单测：锚点失效保持最近位置而非 `shift=0`；模拟 live→settled id 变化后 top 锚点不变；集成：长流式回复 PgUp 后持续 20 次快照，视口首行不变；回底恢复跟尾；`scroll-model.int.spec.ts` 绿 | S/M |
| P0-7 | 收尾：更新 `scripts/_tui-visual-shot.mjs` 场景（长回复+思考+工具+代码块+链接）与文档；跑 `pnpm run test:tui`、`pnpm run build`（涉及构建面时）与真机走查（Windows Terminal；有条件的 WezTerm/kitty/Ghostty 验 OSC 8） | — | 报 PASS/FAIL 数 + 退出码 | S |

**P0 为什么先做这批**：全部落在 `src/packages/tui`（P0-6 只读共享层不改 runtime；P0-2 剪贴板在 TUI 内部），不依赖内核/产品决策；P0-1 是其余 5 项的地基；直接覆盖用户 5 个痛点。

### 批次 2（P1，体验与配置体系）

- **终端协议与生命周期**：能力探测、bracketed paste/focus、键盘增强（可选）、退出/异常恢复清理、剪贴板 OSC 52/平台抽象、跨平台图片粘贴与 Kitty/Sixel/iTerm2、通知（OSC9/777/BEL + 焦点/事件类型）、终端标题（可配/spinner/action required）、Unicode 宽度/BiDi 基础（A2-A13，C7、D6）。
- **Composer 升级**：TextArea（grapheme/词移动/鼠标选字/undo/redo/kill-yank）、`Ctrl+R` 历史搜索与草稿还原、paste burst、会话草稿恢复、排队预览/编辑（接 `editQueued/removeQueued/steerQueued`）、slash 参数/`$` 提及、外部编辑器、键位可配、footer hints（D1-D13，F2）。
- **配置化三件套**：主题系统 + `/theme` 实时预览、键位注册表 + `/keymap` + `?` 快捷键指南、状态栏项清单/顺序/颜色 + 终端标题项、`/settings` 搜索与新增偏好（G1-G2，E4-E8，F1，I4）。
- **通用列表选择器 + 弹层增强**：抽 `ListSelection`；审批命令高亮/长内容滚动/决策粒度；提问卡 notes/分页/未答确认；计划正文 Markdown；`/status` 卡片（E1-E3、E10、F6、B8-B9）。
- **转录引擎 P1 项**：`Ctrl+F` 搜索（跨分页、高亮、计数、还原锚点）、回看浮层共享搜索/选区/复制、`Shift+方向键` 扩选、折叠 disclosure 键盘导航、双击 Esc 选轮编辑、会话阅读位置保存、表格宽度算法/复制（C3/C4/C8/C9/C10/C11，B3/B4）。
- **共享层消费**：`ToolCallView` 丰富字段、`toolDefaultOpen`/过程折叠偏好、surfaces 中适合 TUI 的投影（如 `git`、`backgroundWorks`）（H1-H8）。

### 批次 3（P2，架构与可选大改）

- **Inline/scrollback 模式**：`/tui`、`/raw`、`alternate_screen` 策略；需处理 Ink 与终端 scrollback 的冲突（可能需非 Ink 渲染后端或原始文本回退）；验收：退出后终端 scrollback 完整、原生选择/搜索可用。
- **性能/流式架构**：增量渲染控制器（代码围栏/表格 holdback、commit tick、chunking）、行模型/布局缓存、分页与虚拟化强化（参考 `streaming/*`、`transcript_view/*`）。
- **TUI 可选扩展**：TUI slots（状态栏段/工具卡装饰）、更多主题/动画特效选项。
- **产品级功能**（不在本文档实施）：见 [product-gap-vs-codex.md](product-gap-vs-codex.md)。

---

## 6. 验收方式与风险

### 6.1 测试与验收口径

- 现有 TUI 测试：`pnpm run test:tui`（tui project，18 个 spec / 460 用例）；涉及构建面的改动跑 `pnpm run build` 与相应检查（`check:plugin` 等按 `AGENTS.md`）。
- 帧级断言沿用 `src/packages/tui/app/chat-style.spec.ts` 的做法：顶层 `process.env.FORCE_COLOR = '3'` 后再动态 import Ink/组件，假 stdout 抓帧，断言 SGR 真彩色/反显/宽高；行数估算与渲染一致性测试必须保持全绿。
- 交互测试沿用 `src/packages/tui/app/app-features.spec.ts`、`gutter-hover.spec.ts`、`picker...` 的 SGR 假输入（`\x1b[<b;x;yM`）方式，注入剪贴板/打开器 stub，不触碰真实系统剪贴板/浏览器。
- 真机走查：Windows Terminal 为主（项目当前主目标），有条件补 WezTerm/kitty/Ghostty 验 OSC 8、OSC 52、通知与图片协议；`scripts/_tui-visual-shot.mjs`、`scripts/_tui-visual-run.mjs` 可做视觉走查辅助。
- 交付时按 `AGENTS.md` 报 PASS/FAIL 数与退出码，不写「全部通过」。

### 6.2 主要风险

1. **行高估算回归**：`chat-style.spec.ts` 有「估算 == 渲染」硬约束；P0-4/P0-5 改变行数规则（任务列表、工具组、完整展开）时必须同步估算与测试，否则滚动再次漂移（I3）。
2. **鼠标优先级冲突**：现有左键按下派发点击区、拖拽只给刻度列；选区上线后需明确「按下落点（链接/按钮/选区起点）→ 拖动阈值 → 松手点击/复制」状态机，不能破坏现有 `app-features.spec.ts` / `gutter-hover.spec.ts` / 选择器点击测试。
3. **终端差异**：OSC 8/52/22/通知/图片协议因终端而异；必须有能力探测与降级路径，不能假设真彩/超链接。
4. **OSC 8 与 Ink 换行**：必须在折行完成后注入 escape 序列，不能靠 Ink 在带 OSC 8 的字符串上自动 wrap；宽度计算必须先剥离链接元数据（沿用行模型）。
5. **测试环境**：Ink 在非 TTY/管道下受颜色与 SGR 影响，沿用 `FORCE_COLOR=3` 与假 stdout；新协议用注入假流，不依赖真终端。
6. **共享层边界**：P0 不碰 `src/core/**`、`session-core/loop.ts`；新增共享偏好（copyOnSelect/vim/theme/keymap 等）放 P1，按共享 `contract/session.ts` + `settings` 路径统一评审。

---

## 7. 不在本文档范围

- **产品级功能差距**（侧会话、侧栏、多代理总览指挥官、工作树浏览器、用量/分析仪表盘、Recap、云端/远端/daemon、语音、插件/应用/连接器目录、MCP/hooks 表单界面、宠物等）：见 [product-gap-vs-codex.md](product-gap-vs-codex.md)。
- **内核/运行时**（ReAct loop、工具执行、会话存储、压缩、子代理调度、权限地板）：与桌面版共用，TUI 对齐不改。
- **已拍板不做**：内置宠物；年度 Recap。

---

## 8. 2026-12-20 对齐实施记录

> 本节只记录本轮落地状态，**不等于清单每一项都无保留完成**：已做的列证据，未做/半做的明确写「未做/部分」。

### 8.1 已落地（代码 + 测试）

| 域 | 落地内容 | 主要文件 |
|---|---|---|
| P0-1 语义行模型 | `StyledSpan`/`semanticLines`/`wrapSpans`（CJK/emoji/URL 不拆）+ `markdown-layout` 统一出物理行；`estimateLines` 与 `MarkdownView` 共用布局；`TranscriptViewport` 把内容列宽传给 Entry | `src/packages/tui/app/line-model.ts`、`markdown-layout.ts`、`scroll-model.ts`、`MarkdownView.tsx`、`TranscriptViewport.tsx` |
| P0-2 选区/复制 | 内容坐标选区模型（字符/词/行、双击选词/三击整行、跨条目、UTF-16 列）；鼠标 down/move/up 路由、越界自动滚、选区反显（Markdown/展开思考）；`Ctrl+C`/`Ctrl+Shift+C`/`Cmd+C`/右键复制/`/copy` 优先选区、复制反馈、Esc 清选区；抽 `clipboard.ts`（native + OSC 52 + tmux 包装 + 注入点）；`copyOnSelect` 本地偏好 | `transcript-selection.ts`、`clipboard.ts`、`TranscriptViewport.tsx`、`App.tsx`、`entry-visual-lines.ts` |
| P0-3 链接 | `links.ts`（安全过滤/OSC8/裸 URL/`file://` 解码/命令构造）；Markdown 布局保留 link 元数据，渲染合成 OSC 8 不再重复补注 `(url)`（关闭链接时回退补注）；MarkdownView 点击命中链接 → 系统 opener | `links.ts`、`markdown-layout.ts`、`MarkdownView.tsx`、`App.tsx` |
| P0-4 语法高亮/Markdown | `syntax.ts`（Shiki 同步 + 15 语言 + 双主题 + 超限降级）；任务列表/删除线/1–6 级标题/嵌套列表/图片 alt/裸 URL/多行引用/分割线/表格样式保留+CJK 对齐；工具卡命令/结果按工具名着色 | `syntax.ts`、`markdown.ts`、`markdown-layout.ts`、`MarkdownView.tsx`、`ToolCard.tsx` |
| P0-5 层级与折叠 | 思考标签独立颜色（merged）+ 正文 dim；逐块点击展开/覆盖表 + 全局 Ctrl+T；工具卡活动点动画/状态色/动词与工具名层级/箭头；展开完整参数/结果（200 行上限+「还有 N 行」）、`argsPreview`/`subCalls`/`change`/`presentation`；接 `toolDefaultOpen` | `ChatView.tsx`、`ToolCard.tsx`、`App.tsx`、`scroll-model.ts` |
| P0-6 滚动稳定性 | 锚点 id 失效按旧下标保位（不再返 `MAX_SAFE_INTEGER` 回尾）；live 负 id 定稿迁移回归；`unseen_activity` 状态与「新活动」胶囊；Ctrl+Home/Ctrl+End/Esc Reading 回底；滚轮行数读 `mouseScrollSpeed` | `scroll-model.ts`、`TranscriptViewport.tsx`、`App.tsx`、`ChatView.tsx` |
| P0-7 收尾 | 新增/更新测试；`_tui-visual-shot.mjs` 增加 `rich` 场景（长回复+思考+工具+代码块+链接+任务列表）；文档与产品文档分册 | `scripts/_tui-visual-shot.mjs`、`alignment.spec.ts`、`composer-upgrades.spec.ts` |
| P1 终端协议 | `capabilities.ts`（TTY/颜色级别/OSC8/52/9/777/22/括弧粘贴/focus/Kitty/WSL/SSH/tmux/屏幕阅读器/reduced-motion）；TTY 下括弧粘贴+focus+Kitty push/pop、退出复位鼠标/光标形状/光标可见、`index.ts` 1049 退出兜底；输入光标形状 `DECSCUSR 6`；`notifications.ts`（OSC9/777/BEL + tmux + 事件/焦点/字节上限）接回合/审批/提问/计划；`terminal-title.ts` 标题控制（Numa · 会话，运行 spinner / Action Required，节流去重） | `capabilities.ts`、`notifications.ts`、`terminal-title.ts`、`App.tsx`、`Composer.tsx`、`src/packages/tui/index.ts` |
| P1 Composer | `textarea-model.ts`（字素移动/删除、undo/redo、kill/yank、可视行）；`history-search.ts`（Ctrl+R 双向匹配/还原草稿）；`paste-burst.ts`（单字符延迟合批、Enter 抑制）；`$` 技能提及 + `/policy` `/reviewer` `/effort` 参数补全；草稿按会话持久化（宿主开启）；`Ctrl+R/Ctrl+Z/Ctrl+Y` 接入 | `textarea-model.ts`、`history-search.ts`、`paste-burst.ts`、`draft-store.ts`、`Composer.tsx` |
| P1 主题/键位/配置 | `theme-presets.ts` 5 套主题；`theme.ts` 运行期原地切色 + 生成 Shiki 主题；`/theme [name]` 实时预览/Esc 还原/Enter 落盘；`keybinding-model.ts` 注册表/解析/冲突；`/keymap` 与 `?` 指南；`/settings <词>` 过滤；`/statusline` 进设置过滤；TUI 设置页新增工具卡默认展开/过程折叠/收起时机/回复保留/完成音字段 | `theme-presets.ts`、`theme.ts`、`KeymapOverlay.tsx`、`ThemePicker.tsx`、`keybinding-model.ts`、`settings-model.ts`、`src/packages/settings/index.ts` |
| P1 队列/状态栏/计划 | `QueueStrip`（排队列表+编辑/撤回/插话，Alt+E/X/S + 点击）与只读 notices；状态栏新增 git 分支/脏计数、后台作业数、日程数段；计划正文改 Markdown 渲染 | `QueueStrip.tsx`、`App.tsx`、`StatusBar.tsx`、`PlanReviewCard.tsx` |
| P1 搜索/共享层 | `Ctrl+F` 转录搜索（计数、上下跳转、Markdown 反显、回看/子代理浮层共用）；`Ctrl+F` 不改写选区；`entry-visual-lines.ts` 供搜索/选区/复制同源 | `transcript-search.ts`、`SearchBar.tsx`、`entry-visual-lines.ts`、`App.tsx`、`ChatView.tsx` |
| P2 部分 | `DSC_TUI_INLINE=1` / `DSC_TUI_RAW=1` 不进备用屏并跳过鼠标捕获（保留 Ink 固定帧，非完整 scrollback 后端）；`list-selection.ts` 纯模型已备好复用 | `src/packages/tui/index.ts`、`list-selection.ts`、`App.tsx` |

### 8.2 二轮补齐（原未完成清单全部落地）

> 2026-12-20 二轮：对上一轮列出的「部分/未做」逐项补齐。以下均为本轮代码 + 测试落地内容。

- **活动组聚合 / 整轮详情折叠**（B8/P0-5）：`activity-group.ts` 按相邻 tool/thinking/subagent 聚合、按人类 user 切轮；`ChatView` 用 `foldTurnView` 折叠历史已完结轮，保留 user、非活动条目与最终回复，折叠处落一行 `已折叠 N 条过程 · 工具数 · N 组活动 · 耗时 · 状态` 摘要；`processFold=compact/detailed` 且 `collapseTiming=completion` 时最新已完结轮也折叠，`/fold [on|off]` 可实时收起/展开；搜索期间自动禁用折叠以免命中项躲进摘要。
- **键盘选区 / 转录 Vim 复制模式 / 书签 / 阅读位置**（C3/C11）：`transcript-vim.ts` + `Shift+方向键/Home/End` 扩选（`TranscriptViewport.extendSelection`、活动端自动滚入视口）；`Alt+V` 进 Vim 复制模式（h/j/k/l、w/b/e、0/^/$、gg/G、v 字符/整行、y 复制、Esc 退出）；`reading-position.ts` 存书签与每会话阅读锚点（`$DSC_HOME/tui-reading.json`，非 TTY 测试内仅内存），`Alt+B` 加/删书签、`Alt+P`/`Alt+N` 跳转，切会话恢复上次阅读位置，回尾清理 heldReading。
- **搜索分页与节流**（C4）：`transcript-search-pager.ts`（每页 60 条增量扫描、可注入时钟节流）接进 App `Ctrl+F`：30ms 防抖后按 0ms 分帧扫描并增量刷新 `n/m` 计数与命中反显；回看/子代理浮层共用同一搜索条。
- **回看 / 子代理浮层选区 UX**（C9）：`TranscriptViewport` 暴露 `onSelectionChange`，两个浮层在有选区时显示「已选内容 · Ctrl+C 复制 · Esc 取消选区」提示行；浮层内拖选/复制/搜索共用同一视口状态。
- **统一列表选择器 `ListSelection`**（E1）：新增 `ListSelection.tsx`（标题/筛选/固定行高/分页/侧预览/badge/多选/点击命中），`ModelPicker`/`PresetPicker`/`SkillsPicker` 已迁移复用；`SessionPicker` 接入 `previewLoader` 右侧转录预览、分页/加载更多/滚到底自动翻页（`session-preview.ts` 把 `peekTranscript` 条目整形为预览行，宽终端 ≥110 列启用）。
- **键位覆盖真正驱动输入层**（G2）：新增 `key-router.ts`（Ink 事件 → 键位上下文动作；Ink 的 meta 位按 Alt 处理，裸 Esc 不误带 Alt）；App 主聊天、浮层、审批、Composer（编辑/补全/历史/撤销重做/kill/yank/提交/换行/外部编辑器）都改走 `routeKey(keymap, …)`；新增 `composer.yank` 并拆开 redo/yank 冲突；`/keymap set <动作> <键>` / `/keymap reset [动作|all]` 可即时改键并写盘。
- **状态栏项顺序/隐藏/颜色/自定义 provider + 动态页脚**（E6/F1/F2）：`statusline-config.ts` 归一 order/hidden/colors/customProviders；`StatusBar` 支持多 provider、组内重排、隐藏、颜色覆盖、定时刷新与优先级丢段；App 启动按配置每 5s 执行 provider（注入 `spawn`、超时/字节/宽度上限）并把输出并入状态栏；`/statusline [list|reset|order|hide|show|color|provider add/remove]` 接线（hide/show 同步基础段开关）；`footer-hints.ts` 按上下文优先级生成动态页脚（运行中/队列/多行/Vim/外部编辑器/后台/上下文压力，空闲不占行）。
- **主题体系扩展**（G1）：`theme-io.ts`（自定义主题 JSON 解析/序列化/校验/内置优先/自动明暗探测）；`theme-presets.ts` 运行期自定义主题注册；`/theme auto` 按终端环境自动选明暗、`/theme import <json>` 导入并持久化、`/theme export <id> <文件>` 导出；`theme.ts` 按颜色级别（256/16）就近量化主题/语法主题，`/theme` 选择器列出内置 + 自定义。
- **终端协议与文本方向**（A3-A13 补齐）：悬停按命中区包围盒发 OSC 22 指针形状（`/pointer on|off`）；`/bidi on|off` 接入 BiDi 隔离（标题/通知净化走 `bidiSafeTerminalText`）；`display-width` 支持 ambigWide 模式并复用 `text-direction.cellWidth` 精确表；多平台剪贴板图片（`clipboard-image.ts`：Windows/WSL PowerShell、macOS osascript/pngpaste、Linux wl-paste/xclip/xsel，1GiB/超时/临时文件清理）+ 粘贴防重入；右键/中键粘贴（`/mouse right|middle on|off`，有选区右键仍优先复制）；Kitty/iTerm2/Sixel 图片协议检测与编码（`image-protocol.ts`，Sixel 配 `png-decode.ts` 纯 PNG 解码）接进预览浮层（不支持/编码失败回退半块字符）；滚动条/预览极值受协议上限保护。
- **Composer 升级**（D1-D13）：Vim 状态机 `vim-mode.ts` 接入（`/vim on|off` 或 `Alt+M`：insert/normal/replace/visual/visual-line、计数、寄存器、p/e 词移动、dd/yy/ciw、撤销/重做，模式提示在输入框内）；`external-editor.ts` 接入 `Ctrl+G`（$VISUAL/$EDITOR、临时文件、失败保留原文）；`composer-selection.ts` 接入输入框鼠标点选/拖选/取消与选区替换/删除，选区可 `Ctrl+C` 复制（优先转录选区，其次输入框选区）；输入框按显示宽度硬折行、最多 8 行窗口，滚轮滚动草稿（光标保持原位、光标变化自动滚回可见区）；`rich-history.ts` 记录会话级富历史（保留附件/来源元数据，兼容旧 `history-store`）。
- **流式渲染 / 缓存 / scrollback 后端**（P2 架构）：`streaming-controller.ts` 接入 `MarkdownView`（未闭合围栏/表头 holdback、commit tick 50ms、帧内 4000 字符 chunking、半截行预览）；`layout-cache.ts` 的 LRU + `entryLayoutKey` 接入 `TranscriptViewport` 选区行表（内容/宽度/展开态/主题变更自动失效）；`scrollback-writer.ts` + `raw-backend.ts` 实现非 Ink append-only scrollback 后端并在 `src/packages/tui/index.ts` 按 `DSC_TUI_RAW/INLINE + TTY` 接入（不进备用屏、不开鼠标，保留原生 scrollback/选区/搜索，支持输入/历史/补全派发/审批提问计划应答/草稿）。
- **TUI 扩展槽**（I2）：`TUI_SLOTS` 新增 `statusBarExtensions`、`composerFooterExtensions`、`toolCardExtensions`、`activityLineExtensions`、`transcriptRowExtensions`；宿主声明并在 App→StatusBar/Composer/ToolCard/ActivityLine/TranscriptViewport 渲染接入。
- **卡片与共享层交互面**（B7/B9/E2/E3/F3/F5/F6/H4/H5/H6）：`ApprovalCard` 长命令/参数净化+语法高亮+8 行滚动窗口+完整决策信息；`AskCard` 每题 notes/Tab 分题/未答二次确认/180s 自动解决倒计时（纯 reducer）；`DiffBlock` 行号 gutter/TAB 展开/跨行 hunk 头着色/扩展名语法高亮；`ActivityLine` 独立活动行（shimmer/spinner/计时/最多 3 行详情/后台作业点选/打断提示）；`StatusCard` 接 `/status` 富卡片（会话/模型/端点/权限/上下文/本轮与累计 token/缓存/费用/后台/全局用量）；`QueueStrip` 已可编辑/撤回/插话；`AgentsOverlay` 支持队友停止/传话/移除（确认）；`WorktreeOverlay` + `/worktree`（列表/打开会话/删除确认/新建）；`UsageOverlay` + `/usage`（用量统计卡）；`SideAskOverlay` + `/side <问题>`（只读旁问 + Esc 取消）；MCP elicitation 在共享层本就经 ApprovalCard 呈现，TUI 直接复用。
- **真实伪终端协议探针**：用 Python `winpty`（WinPTY 后端）启动真实伪终端跑构建产物 `lib/packages/tui/app/App.js` 与 `raw-backend.js`：Ink 模式验证真实 PTY 中渲染正文/代码/输入框/状态栏、ANSI 配色、PTY 输入提交；raw 模式验证不进备用屏、不开鼠标、既有转录输出到 scrollback、提交进入 `runtime.submit`（8/8 PASS）。WinPTY 后端自身会过滤 OSC 8/DECSET，相关协议序列仍由假 TTY 集成/单元测试逐字节钉住；图形终端（Windows Terminal/WezTerm/Kitty）人工走查需在有桌面会话的终端复核。

### 8.3 本轮验证

- `pnpm run build`：退出码 **0**（tsc + runtime 适配 + 91 包构建）。
- `pnpm run test:tui`：**63 个测试文件 / 1073 个用例全部 PASS，0 FAIL，退出码 0**（上一轮基线 33 文件 / 671 用例）。
- `pnpm exec tsc -p tsconfig.spec.json --noEmit`：退出码 **0**。
- `pnpm run typecheck`：退出码 **0**。
- `pnpm run check:style`：**2442 个文件全部通过，退出码 0**。
- `node scripts/_tui-visual-shot.mjs rich 110 40`：退出码 **0**（长回复+思考+工具+代码块+OSC8 链接+任务列表帧可见）。
- 真实 WinPTY 伪终端探针（Ink + raw 两个后端）：**8 PASS / 0 FAIL，退出码 0**（见 §8.2 末条）。
- `pnpm run docs-check`：新/改文档 0 新增违规；仓库仍有既有 18 条 `docs/voice-input-and-worktree-design.md` 基线违规（退出码 1，本轮未触碰该文件）。

### 8.4 审查后修复（三轮）

> 2026-12-20 对 §8.1/§8.2 做逐项复审发现的问题已在本轮修掉，并补回归测试。

- **Composer 草稿/选区/外部编辑器**：切会话空草稿清掉旧会话残留、旧文本不串写新 key、切会话/卸载同步 flush，补 `composer-draft.spec.ts`；外部编辑器传入 10 分钟超时 + AbortSignal（Esc/卸载/切会话取消，占用期间不接收输入避免回包覆盖）；输入框新增双击选词/三击选行、上下边框不命中、折行边界光标归属修正、Vim/外编前缀计入列宽、Esc 清选区、modal/转录拖选清输入框选区；paste burst 统一按字素/批量口径并先 flush 旧缓冲；`Home/End` 改回行首行尾；`@` 候选随会话/工作区重置。
- **Vim 与全局键**：normal/visual 下带 Ctrl/Alt(Meta) 键留给 App 全局路由（Alt+M/V/B/E/X/S、Ctrl+F/O 等不再被 Vim 吃掉产生待定操作符），Shift+方向/Home/End 留给转录选区；normal/visual 方向键/Home/End 映射 h/j/k/l/0/$；visual/visual-line 选区反显；`rich-history` 初始化改为只读一次并供历史状态使用。
- **提问卡**：每题 notes 随选项/跳过/自由答案合并为 `答案（备注：...）` 提交；无选项时笔记可兜底提交；倒计时对齐 ask 插件默认 900s；选项点击加列区间校验；PlanReviewCard 反馈态命中行与宽度；Worktree/Agents 浮层鼠标行点击。
- **行模型/滚动/阅读位置**：估算与可见行表统一 `links: true` 口径并补齐用户题面空行/压缩/图片/工具预览/空思考/子代理行高；负 id 直播锚点复用按旧下标保位；`HeightCache` 换会话清空且宽度/会话切换首帧不写回旧测量；跳轮锚到题面正文行（跳过 USER_TOP_GAP）并统一刻度对齐口径；回尾 `clearPosition` 清旧阅读位置；落盘 250ms 防抖 + 卸载 flush；`/status` 拉取 `usageStats` 展示全局用量；`/title on` 重开恢复标题；`/theme` 导入缺 id 自动生成自定义 id、显式内置 id 报错，`/theme export` 支持含空格路径，Shiki 主题按内容签名刷新；`/statusline` hide/show 归一别名；设置页「用量」直达浮层。
- **选择器/浮层**：Model/Preset/SkillsPicker 接 ListSelection 点击回调（`onHighlight/onSelect/registerClick/width`），App 移除固定行号映射，过滤字段与 App 对齐；WorktreeOverlay 新增 `worktreeVisibleRange` 修复视口切片并接 viewportLines/行点击；AgentsOverlay 行点击接转录打开；AskCard 选项列校验；PlanReviewCard 反馈态点击修复。
- **协议/安全/资源**：Windows opener 改 `rundll32.exe url.dll,FileProtocolHandler` 并让 App 复用 `links.ts` 命令（不再 `cmd /c start`）；PNG `inflateSync` 加 `maxOutputLength`；clipboard 临时文件导出清理并在提交/移除/撤回/卸载时调用，修复 WSL 路径；状态栏 provider 超时/超字节/清理时 kill 子进程（SIGKILL 升级）且仅 provider 列表变化重启；raw 后端新增 bracketed paste（跨 chunk/截断）、跨 chunk CSI 拼接、stdin end/close 收尾；`RESTORE_TERMINAL` 与 App 卸载/`/pointer off` 复位 OSC 22；`/mouse selection on|off`、`/copyonselect`、`/scroll`、`/notify`、`/image` 偏好入口补齐。
- **规范**：移除 render 期全局副作用（配色/宽字符设置挪到首次 theme 初始化、BiDi env 改 effect、阅读 store 移入 effect）；清除 `App.tsx`/`Composer.tsx` 中真实 ESC 控制字节；主聊天复用同一 `renderComposer`（补回 animations/ignition）；`copyInfoText` 走 clipboard 抽象并带 tmux；移除未用导入并修复空列表下移 -1 索引；新增 `theme.spec.ts`、`entry-visual-lines.spec.ts`、`composer-draft.spec.ts` 及 picks/raw/clipboard/links/png 等回归用例。

**三轮验证**（2026-12-20，本机）：
- `pnpm run build`：退出码 **0**。
- `pnpm run test:tui`：**66 个测试文件 / 1108 个用例全部 PASS，0 FAIL，退出码 0**。
- `pnpm exec vitest run --project integration src/packages/tui/app/scroll-model.int.spec.ts`：**1 文件 / 85 用例 PASS，退出码 0**。
- `pnpm run typecheck`：退出码 **0**；`pnpm exec tsc -p tsconfig.spec.json --noEmit`：退出码 **0**。
- `pnpm run check:style`：**2445 个文件全部通过，退出码 0**。
- 未重跑：真实图形终端人工走查、WinPTY PTY 探针（协议层由单测/集成与假终端覆盖）。
