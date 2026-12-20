# 产品级功能差距记录：Numa 对照 Codex（与 TUI 层分开）

> **记录日期**：2026-12-20（二轮核实：2026-12-20）
> **对照基线**：
> - Codex：`D:\codex\codex\codex-rs\tui\src`，本地快照 HEAD `a4b1d1879f`（2026-12-19）
> - Numa：`feat/ui-motion-layout` @ `d97fcf03`（2026-12-19）
>
> **这份文件记什么**：从 Codex TUI 源码里观察到的 **产品级能力/大面板/跨端功能**，以及 Numa 侧在 runtime / 契约 / 包 / 桌面界面里是否有对应物。**它不是 TUI 层缺陷清单**——TUI 只是界面插件，内核、runtime、桌面共用同一套内核；TUI 层的差距与对齐清单单独记在 [tui-gap-vs-codex.md](tui-gap-vs-codex.md)。
>
> **调研深度与限制**：
> - 这些条目来自 TUI 对照时对 Codex TUI 入口/模块的观察，不代表对 Codex 全产品的完整盘点（很多功能在 Codex 其它 crate/服务里）。
> - Numa 侧已按条目核对到 `src/packages` 插件实现、runtime/契约与桌面 UI 文件（二轮核实：P1–P14 均有代码证据或明确「未找到」）；**未跑完整产品流程/真机交互验收**。
> - 原先标「未验证」的 P7–P14 已逐项核实；仍未覆盖的是真机/流程验收与 Codex 其它 crate 的全量盘点。

---

## 1. 分类口径

| 类别 | 含义 | 处置 |
|---|---|---|
| **A** runtime/契约已有，只差界面壳 | Numa 的 runtime 接口或 contract 投影已经有数据/动作，缺 TUI 或桌面壳的呈现 | 属产品/界面项，在现有投影上做 UI 即可，不是内核缺口 |
| **B** 桌面已有/部分有，TUI 没有 | 桌面壳或其界面包具备/部分具备某能力，TUI 未提供 | 若要 TUI 追平，做 TUI 壳/适配；不是内核缺口 |
| **C** 产品/运行时尚无对应能力 | Numa 目前没有同等 runtime/产品能力 | 需要产品决策 + runtime/契约/桌面协同，不能当 TUI bug |
| **D** 已拍板不做 | 用户已明确不做 | 不做 |

---

## 2. Numa 侧已核对的底料（非完整审计）

### 2.1 runtime 方法（`src/packages/runtime/index.ts`）

| 能力 | 接口位置 | 备注 |
|---|---|---|
| 队列消息编辑/撤回/插话 | `src/packages/runtime/index.ts:155-169`（`editQueued` / `removeQueued` / `steerQueued`） | TUI 已露出队列条（预览/编辑/撤回/插话） |
| 工作树创建/列举/移除 | `src/packages/runtime/index.ts:178-192` | 桌面 composer 勾选 + 会话侧栏管理弹窗已接；TUI 无入口 |
| 队友/看板 | `src/packages/runtime/index.ts:329-365`（`listTeammates` / `listTeamBoard` / `openTeammate` / `stopTeammate` / `messageTeammate` / `removeTeammate`） | 桌面状态面板/团队页签已消费；TUI 简化名单 |
| 转录窥视 | `src/packages/runtime/index.ts:386`（`peekTranscript`） | TUI 已用于子代理只读回看 |
| 权限/模式/预设/技能/模型/设置/命令 | `src/packages/runtime/index.ts:432-620` 区间（`setPolicy` / `setReviewer` / `listPermissionPresets` / `listPresets` / `usePreset` / `listModels` / `listSkills` / `getSettingsSections` / `runUiCommand` 等） | TUI 接了大部分 |
| 用量统计 | `src/packages/runtime/index.ts:639`（`usageStats`） | 桌面有完整用量页；TUI `/usage` 仍是文本回执 |
| 旁路只读提问 | `src/packages/runtime/index.ts:644-677`（`sideAsk` / `sideAskCancel`） | 桌面 `ui-ask` 右侧栏旁问已用；只读单轮，不是 Codex 侧会话线程 |
| 会话管理 | `src/packages/runtime/index.ts:675-706` 区间（`restoreSessions` / `purgeSessions` / `renameSession` / `setSessionPinned` / `listUserMessages` / `forkSession` / `rewindSession`） | TUI 已接部分（会话选择器、fork、撤回） |
| 退出/审批/计划/提问 | `src/packages/runtime/index.ts:495-511,796-800` 区间 | TUI 已接 |

### 2.2 契约投影（`src/contract/runtime.ts:450-500`）

`RuntimeSurfaces` 已投影：

- `git`（分支与改动计数）、`permissionPresets`、`preset`、`mode`、`policy`
- `pendingApproval` / `pendingQuestion` / `pendingPlan` / `goal` / `todos`
- `backgroundWorks`（后台作业与终端会话）、`planDirectory`（计划目录）
- `scheduled?`（定点任务）、`superagent`（Super Agent 工单）
- `worktree?`（工作树创建进度）、`voice?`（语音输入）

### 2.3 运行时/共享包存在性（二轮已核对到实现文件）

- 运行时/功能包：`src/packages/worktree`、`src/packages/voice`、`src/packages/mcp`、`src/packages/hooks`、`src/packages/superagent`、`src/packages/schedule`、`src/packages/goal`、`src/packages/plan`、`src/packages/todo`、`src/packages/memory`、`src/packages/remote`、`src/packages/plugin-manager`、`src/packages/session-search`、`src/packages/subagent` 均有对应实现（下方逐项给证据）。
- 桌面界面包：`src/packages/ui-preview`、`src/packages/ui-files`、`src/packages/ui-superagent`、`src/packages/ui-team`、`src/packages/ui-tasks`、`src/packages/ui-plugins`、`src/packages/ui-skills`、`src/packages/ui-sessions`、`src/packages/ui-terminal`、`src/packages/ui-layout`、`src/packages/ui-dockkit`、`src/packages/ui-ask`、`src/packages/ui-settings`、`src/packages/ui-status`、`src/packages/ui-statusbar` 等已落地为界面功能（下方给证据）。
- 远端能力：`src/packages/remote` 提供局域网手机端配对/远程控制；`docs/remote-tunnel.md` 明确外部隧道（cloudflared/ssh）无代码实现。
- 桌面布局：`src/packages/ui-layout/ui/app.tsx:263-360,425-493` + `ui-dockkit` 多标签/两窗格右 dock，与 Codex 的 chooser/chat/document/subagents 四类左侧栏不是一一对应。

### 2.4 TUI 侧目前实际露出的产品入口（对照用）

- 命令（内置 + 动态注册）：`src/packages/commands-core/commands-completion.ts:32-78` 列出的 new/resume/agents/compact/model/policy/reviewer/permission/effort/thinking/fork/plugins/ui-trust/update/status/usage/diff/copy/export/review/review-status/review-cancel/settings/help/exit，以及插件注册命令（如 `goal` 在 `src/packages/goal/index.ts:280`、`todo` 在 `src/packages/todo/index.ts:386`、`memory` 在 `src/packages/memory/index.ts:1982`）；TUI 另拦截 `/theme`、`/keymap`。
- 卡片/浮层：审批、提问、计划评审、任务条（`src/packages/tui/app/TaskStrips.tsx:23-57`）、队列条（`src/packages/tui/app/QueueStrip.tsx`）、会话选择器、模型/模式/技能选择器、设置页（支持 `/settings <词>` 过滤）、子代理名单与只读转录、主题选择器、键位表。
- 仍没有的 Codex 产品面见下表；这些不属于 TUI 表现层缺陷。

---

## 3. 产品级差距清单（二轮核实）

> 优先级仅表达「若要做，先评估谁」；不是因为 TUI 缺了它们就把它们算成 TUI 缺陷。

| ID | 产品能力（Codex 证据） | Numa 现状（二轮核实证据） | 分类 | 判断 / 建议 |
|---|---|---|---|---|
| P1 | **侧会话 `/side` `/btw`**：独立侧线程快速提问，主线程保持焦点；侧会话可切换、返回；父线程状态提示（`D:\codex\codex\codex-rs\tui\src\app\side.rs:1-30`、`app\sidebar.rs:1-80`、`slash_command.rs` 的 Side/Btw） | **桌面已有旁问，不是侧线程**：`ui-ask` 右侧栏页签/选区浮钮/`Ctrl+Shift+K`/命令面板调 `sideAsk`（`src/packages/ui-ask/ui/ui.tsx:1-18,137-162,197-224,476`）；`sideAsk/sideAskCancel` 只读单轮、仅内存、不写主会话（`src/packages/runtime/index.ts:644-677`、`src/core/side-ask.ts:1-13`）。无 `/side` `/btw` 命令、无侧线程 fork/切换/持久化/父线程状态提示；TUI 无入口 | **B+C**（桌面旁问已有；独立侧线程需产品/runtime 设计） | 若要真侧会话先定义线程语义（是否继承上下文、是否落盘、如何切换/返回、父线程状态提示），再 runtime/桌面/TUI 同批；不能把现有 `sideAsk` 当同一功能 |
| P2 | **多标签侧栏 / 多窗格**：chooser/chat/document/subagents 四类内容页签、tab strip、拖拽改宽/缩放、滑入动画（`app\sidebar.rs:1-80`、`app\side_pane.rs:1-40`、`app\pane_motion.rs:1-40`） | **桌面右 dock 已有多标签 + 两窗格分栏**：`ui-dockkit` 多页签/最多 2 窗格/拖拽改宽/按会话持久化（`src/packages/ui-dockkit/ui/dock-model.ts:10-30,37-66,95-110,584-633`、`dock.tsx:192-230,250-273`）、独立面板布局（`src/packages/ui-layout/ui/app.tsx:263-360,425-493`），已有文件/Git/预览/补丁/子代理/终端/浏览器/旁问等页签（`src/packages/ui-files/ui/ui.tsx:83-87`、`ui-preview/ui/ui.tsx:90-100`、`ui-team/ui/ui.tsx:132-142`、`ui-terminal/ui/ui.tsx:74`、`ui-browser/ui/ui.tsx:61`、`ui-ask/ui/ui.tsx:148-154`）；左侧栏仍是工作区/会话列表，不是 Codex 四类内容侧栏；TUI 单栏 | **B**（桌面已有；缺口是 Codex 四类左侧栏形态与 TUI 入口） | 完整多标签侧栏是桌面产品设计；若只 TUI 追平，单列可选面板（文件/子代理/会话）成本低 |
| P3 | **工作树浏览器/管理**：列举本机工作树、归属会话、恢复/复制路径/移除、托管创建（`worktree_browser.rs:1-20`、`app\managed_worktree_creation.rs`） | **桌面已完成闭环并与 ZCode 对齐**：runtime 创建/列举/测量/移除/Fork（`src/packages/runtime/index.ts`、`src/packages/worktree/index.ts`）、composer 勾选 / 起点 ref 选择 / 进度卡（`src/packages/ui-composer/ui/{ui,branch-menu}.tsx`）、侧栏「工作树…」管理弹窗与「在新工作树里分叉」（含未提交改动搬运，`src/packages/ui-sessions/ui/ui.tsx`）、设置 → 工作树全局页（`src/packages/ui-settings/ui/worktrees.tsx`：按仓库分组、占用与时间、筛选、打开会话/目录、复制路径、删除/失效记录清理）、删除前会话 + 终端占用检查（`desktop-dock` `terminalsUnder`）、`listWorktrees({})` / `measureWorktree` / fork options 全链路白名单与实参规格；TUI `/worktree` 浮层有列出/新建/删除（全局设置页仍在桌面端） | **A/B**（桌面与宿主闭环；TUI 有基础入口） | 剩余只有 ZCode 的多设备（远端 Source Server）维度，numa 单宿主进程无对应物；如需 TUI 全局清点可另开一单 |
| P4 | **多代理总览 / 指挥官**：跨会话分组、置顶、归档、搜索、预加载、用量/活动详情、生命周期清理（`app\agents_overview.rs:1-120`、`app\agent_center`、`app\agent_picker.rs`） | **已有当前会话面板与部分产品页**：runtime 队友/看板/转录（`src/packages/runtime/index.ts:329-392`）、`subagent` 角色/任务板/团队消息（`src/packages/subagent/README.md:1-40`、`subagent/index.ts:2472,2519`）、桌面状态面板智能体/共享任务区（`src/packages/ui-status/ui/ui.tsx:35-55,313-330,827-898,1096-1133`）、`ui-team` 子代理只读转录页签与面包屑（`src/packages/ui-team/ui/ui.tsx:118-145,162-184`）、Super Agent 五页工单台（`src/packages/ui-superagent/README.md:1-20`、`ui-superagent/ui/ui.tsx:73-78,151-194`）；TUI `/agents` 简化名单+只读转录；未找到跨会话分组/置顶/归档/搜索/预加载/活动用量详情及 `messageTeammate` 桌面入口 | **B+C**（基础与部分页面已有；完整指挥官缺失） | 先做 TUI 名单增强（状态/操作/过滤）；完整跨会话指挥官需产品语义（分组/置顶/归档/用量） |
| P5 | **账号用量 / 分析仪表盘**：多标签（tokens/tasks/models/plan/usage/activity/chat panel 等）（`analytics.rs:1-120`） | **桌面已有完整用量页**：设置→用量统计汇总卡/Token 热力图/7·30 天模型趋势/模型占比/缓存命中（`src/packages/ui-settings/ui/usage.tsx:1-17,262-411`，挂载 `ui-settings/ui/ui.tsx:150,165,750-751`）；侧栏今日用量（`src/packages/ui-sessions/ui/ui.tsx:1702-1718`、`ui-runtime/ui/usage-today.ts:1-60`）；状态栏速度/耗时/token（`src/packages/ui-statusbar/ui/ui.tsx:24-30,83-102,593-620`）；数据源 `usageStats()`（`src/packages/runtime/index.ts:639-641`、`src/contract/usage.ts:22-99`）；TUI `/usage` 仍是文本回执 | **B**（桌面已有；没有独立 analytics 包只是组织方式） | TUI 可做 `/usage` 卡片或轻量面板；相对 Codex 的 tasks/plan/activity/chat panel 等维度需确认 `usageStats` 是否足够 |
| P6 | **会话 Recap / Dot**：会话回顾 `/recap`（`app\recap.rs`、`recap*`）、Dot 会话/面板（`app\dots*`、`slash_command.rs` 的 Recap/Dot） | **全仓搜索确认无实现**：无 recap 包/命令/契约/界面（`git grep -ni recap` 仅命中 `desktop/electron/main/index.ts:1492,1575` 的 `captureCaptionStrip` 子串）；`.session-dot` 只是会话四态状态点（`src/packages/ui-sessions/ui/ui.tsx:125-138,1986-1987`）；年度 Recap 已拍板不做 | **C/D**（会话级待产品拍板；年度 D） | 会话级 Recap/Dot 需产品先决定是否要做；年度 Recap 不做，不在 TUI 对齐顺手实现 |
| P7 | **云端任务 / 多后端 / daemon / 远程控制**：cloud environments/open、`/app` 转桌面、`/rc` 远程控制、daemon 菜单、backend registry/selection、thread routing（`app\cloud_environments.rs`、`app\remote_control.rs`、`app\daemon_menu.rs`、`app\backend_registry.rs`、`app\thread_routing.rs`） | **远程控制已有局域网手机端；云/daemon/多后端没有**：`src/packages/remote/index.ts:1-41,405-470,938-965,1055-1107`（配对/设备 Cookie/WS·SSE/Web Push/设置分区）、`remote/types.ts:54-80,105-122`、`remote/routes.ts:315-425`；`docs/remote-tunnel.md:7-8` 明确隧道靠外部 cloudflared/ssh、无代码；Super Agent 有手动/GitHub/飞书来源与工单/工作树执行（`src/packages/superagent/README.md:15-26`、`sources/*`）；webhook 只出站（`superagent-webhook/README.md:3,20`）；CLI 只有 config/plugin/update（`src/packages/cli/index.ts:17-22`）；全仓未找到 cloud environment/daemon/backend registry/thread routing | **A/B（远程） + C（云/daemon/多后端）** | 远程条目已完成；云/daemon/多后端/`/app` 属跨端产品/运行时，不在 TUI 对齐 |
| P8 | **实时语音对话**：voice strip、实时设置/静音/停止、realtime 传输与重连（`chatwidget\realtime.rs:1-80`、`app\realtime_settings.rs`、`/voice`） | **桌面语音输入完整，实时对话没有**：`voice` 插件批量录音转写（`src/packages/voice/README.md:1-4,19-24`、`voice/index.ts:44-214`）、`surfaces.voice`（`src/contract/runtime.ts:491-500`）、composer 麦克风钮/VoiceWave/设置语音分区（`ui-composer/ui/ui.tsx:800-820,1532-1545,1635-1665`、`ui-settings/ui/voice-device.tsx:180`）；无 `/voice` 命令、TUI 无入口、手机白名单不放行 `voiceTranscribe`；全仓无 realtime/流式 ASR/VAD 实现（`docs/voice-input-and-worktree-design.md:17,169-173`） | **B（语音输入桌面已有）+ C（实时对话）** | TUI 语音入口只是壳；实时语音对话是新产品/服务端能力，需产品立项 |
| P9 | **插件 / 应用 / 连接器 / MCP / Hooks 浏览与表单**：`/plugins`、`/apps`、`/mcp`、`/hooks`（`chatwidget\plugin_catalog.rs`、`connectors.rs`、`hooks_browser_view.rs:52`、`mcp_server_elicitation.rs:151-200`、`app_link_view.rs:53-68`） | **部分已有，不少已落地**：MCP 服务/配置分区/协议能力，elicitation 当前走通用审批卡（`src/packages/mcp/index.ts:157-215,527-550,718-805`、`mcp/mcp.ts:147-157,771-811`）；Hooks 有 `/hooks`、`/lifecycle-hooks`、设置表单、能力表与问题告警（`src/packages/hooks/index.ts:572-600,655-662,894-902,917-1114`、`lifecycle-hooks.ts:52-57,93-185`）；桌面插件中心（`src/packages/ui-plugins/ui/ui.tsx:148,304-320,331-336,1009`）与技能中心两页签（`ui-skills/ui/ui.tsx:1-25,316-321`）；缺独立 `/mcp` `/apps` `/connectors`、连接器/应用目录、按 JSON Schema 的结构化 elicitation 表单、hooks 独立浏览浮层 | **A/B（运行时/桌面配置面已有；缺产品 UI）** | 余项是产品 UI/协议表单增强，不是内核缺口；按需补 `/mcp` 浏览/schema 表单 |
| P10 | **引导 / 登录 / 设备登录 / 更新提示 / 反馈上传**（`onboarding\onboarding_screen.rs`、`onboarding\auth.rs`、`device_login.rs`、`update_prompt.rs`、`app\feedback_upload.rs`） | **更新提示全链路已有；账号/登录/引导/上传没有**：更新检查/下载/安装与 `/update`、`numa update`、设置「关于」、品牌栏更新键（`src/packages/commands-core/commands-completion.ts:56`、`commands/index.ts:647-659`、`settings/index.ts:482-541`、`ui-settings/ui/ui.tsx:1347-1352`、`ui-layout/ui/update-button.tsx:40-49`、`desktop/electron/main/update.ts:177,318,406,458`、`bin/dsc.js:59-60`、`cli/index.ts:20-24`）；无账号系统（模型端点 API key：`ui-settings/ui/models.tsx:1-25,872-903`、`settings/index.ts:614-660`）；无多步 onboarding/登录/反馈上传（flywheel 明确不上传：`flywheel/README.md:3,42,78-91`；轮尾赞踩已移除：`ui-transcript/ui/rows/foot.tsx:23-25`）；手机配对是远程接入不是账号 | **A/B（更新已完成）+ C/D（账号/上传按产品）** | 更新无需再做；账号/设备登录/上传若做是产品/服务端能力，本地优先产品可明确不做 |
| P11 | **目标 / 计划 / 持久化模式 / 记忆 / 日程**（`chatwidget\goal_menu.rs`、`goal_display.rs`、`/persistent`、`/memories`、`app\daybreak.rs`） | **基础能力与主要入口已实现，少数产品面没有**：Goal 服务/命令/自动续跑/桌面与 TUI 条（`src/packages/goal/index.ts:215,279-305,313-333,366-387`、`ui-tasks/ui/ui.tsx:1-20,31`、`tui/app/TaskStrips.tsx:23-57`）；Plan 工具/投影/桌面与 TUI 评审卡（`src/packages/plan/index.ts:205,224,234`、`ui-prompt/ui/ui.tsx:688-733`、`tui/app/PlanReviewCard.tsx:31`）；Todo（`src/packages/todo/index.ts:82,237,385-395`）；Memory `/memory` + 设置分区（`src/packages/memory/index.ts:1981-2149,2368-2549`）；Schedule surface/命令/设置（`src/packages/schedule/index.ts:288,417-497,561-666`、`ui-status/ui/ui.tsx:51-52,577-582`）；未找到 `/persistent`、Daybreak、独立 `/memories` 页、TUI 日程面板；桌面壳 `/` 菜单只放行 `shell:true` 命令，插件命令从桌面输入框被闸拒（`runtime/index.ts:534-542`、`ui-status` 面板承接） | **A/B（大部分已有）+ C（`/persistent`、Daybreak 等）** | 先按产品功能表勾选剩余 TUI 入口（日程面板/独立记忆页）；`/persistent`、Daybreak 单独立项 |
| P12 | **内置宠物**（`pets.rs`、`app\pets.rs`、`chatwidget\pets.rs`、`/pets`） | 全仓 `src`/`desktop`/`ui-shell` 未找到 pets 实现；用户已拍板不做 | **D** | **不做** |
| P13 | **年度 Recap** | 全仓 `src`/`desktop` 未找到年度 recap 实现；用户已拍板不做（会话级见 P6） | **D** | **不做**；会话级 recap 待产品拍板（P6） |
| P14 | **其余 Codex 产品面板**：IDE 上下文（`/ide`）、快捷指令 `quick_dials`、启动 hooks 审查、实验特性面板、debug config、workspace 通知/标题、服务等级/赞助/企业 | **逐项核实**：① IDE 上下文**没有**（无 `/ide`；LSP 只是代码导航/诊断：`src/packages/lsp/README.md:1-9`；选区动作是聊天正文：`ui-ask/ui/ui.tsx:82,270`）；② 快捷指令**没有同名功能**，已有命令面板 `Ctrl+K` 与斜杠命令（`ui-palette/README.md:1-10`、`ui-palette/ui/ui.tsx:329`）；③ 启动 hooks 审查**部分**：`/hooks` `/lifecycle-hooks` 状态/配置/问题告警已有（`hooks/index.ts:572-600,655-662,894-902`、`lifecycle-hooks.ts:52-57`），无启动时审查流程；④ 实验特性**部分**：插件级 `pneuma.experimental` 标注与插件中心分组启停已有（`src/contract/plugin.ts:26-32`、`core/plugin-loader.ts:1634,1662`、`ui-plugins/ui/ui.tsx:10-15,100-101,331-336,580-581`），无非插件级开关面板；⑤ debug config **部分**：日志分区（`log/index.ts:289-349`）、桌面隐藏日志分区（`ui-settings/ui/ui.tsx:287`）、CLI `config show/migrate`（`cli/config-cli.ts:2-4`），无独立 debug 面板；⑥ workspace 通知/标题**部分**：桌面全局通知设置/系统通知（`ui-settings/ui/appearance.tsx:411-420,520-590`、`desktop/electron/main/index.ts:877,1068-1085`）、工作区别名/会话改名（`ui-sessions/ui/ui.tsx:447-450,735-744`）、顶栏标题（`ui-layout/ui/app.tsx:768-780`），无按工作区通知/标题配置；⑦ 服务等级/赞助/企业**没有**（全仓无 `serviceTier/subscription/billing/sponsor/enterprise` 实现） | **B/C（已核实，不再整体标未验证）** | 已有部分不再当缺口；IDE 上下文、独立启动审查/debug 面板、按工作区通知/标题、账号计费体系按产品需要单独立项 |

---

## 4. 结论与建议

1. **TUI 层对齐清单**见 [tui-gap-vs-codex.md](tui-gap-vs-codex.md)，与产品级功能分开推进。
2. **产品级差距分三档**（P1–P14 二轮核实后）：
   - **已有基础/桌面 UI，只差 TUI 补壳**：队列编辑/撤回/插话、工作树入口、队友名单增强、`/usage` 卡片、日程/记忆入口等（列表见 P3/P4/P5/P11 的 A/B 项）。这些不需要新内核，也不需要产品大改。
   - **需产品设计 + 桌面/界面协同**：多标签/多窗格、完整多代理指挥官、侧会话线程（区别于 `sideAsk` 旁问）、会话级 Recap/Dot、云端/多后端/daemon、实时语音对话、连接器/应用目录与 schema elicitation 表单、账号/登录/反馈上传（P1/P2/P4/P6/P7/P8/P9/P10/P14）。
   - **明确不做**：内置宠物（P12）、年度 Recap（P13）。
3. **范围纪律**：TUI 只是 UI，它能对齐的是**终端表现与交互**；凡是需要新线程语义、新后端、新协议表单、新数据统计口径的，都属于产品/runtime 范围，不应写成「TUI 没做所以是 TUI 的错」，也不应动 ReAct 内核来「让 TUI 看起来有」。
4. **下一步待拍板**：
   - 产品级「桌面已有、TUI 补壳」的低风险项（P3/P4/P5/P11 的 TUI 入口）是否排期；
   - 是否另做一次完整产品级真机/流程验收，把 P1–P14 的证据从源码核对推进到运行验证；
   - 需要新 runtime/产品设计的大项（P1 侧线程、P4 完整指挥官、P5 多标签分析、P6 会话 Recap、P7 云/多后端、P8 实时语音、P9 连接器/schema 表单、P10 账号）按产品路线单独立项。
