# Skydive 复刻：详细设计与开发规划
<!-- docs-check:external: src/ -->
<!-- docs-check:external: desktop/ -->
<!-- docs-check:external: scripts/ -->

状态：设计稿（已按 Provider 抽象落地 Qwen 实时链路 + 回退；Skydive 原生 WebRTC/OAuth 部分保留为后续 provider）
日期：2026-12-19

> **2026-12-19 决策更新（实施口径）**：实时模型不做成只接 Skydive 一家，而是做成
> **实时 Provider 抽象 + 可配置切换**；首个接入的 provider 是阿里云百炼
> `qwen3.8-omni-flash-realtime`（设置里可换百炼同系列模型，换厂商只需加适配器），
> Codex Skydive 协议保留为可选 provider，DeepSeek Flash 保持回退规划器。
> 因此 §5/§6/§11/§13/§14 中「Codex 凭据/信令」部分按 Provider 适配层实现：
> - 机构/模型配置：`realtimeProvider`（auto / qwen / fallback）、`realtimeModel`、
>   `qwenWorkspaceId`、`realtimeVoice`、`realtimeInstructions`；
> - Qwen 凭据：`DASHSCOPE_API_KEY`（env 或 `~/.dsc/credentials.yaml`），API key 只在宿主；
> - Qwen 适配器在宿主侧用 WebSocket 连接（`wss://{WorkspaceId}.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime?model=...`，
>   WorkspaceId 为空时退到 `wss://dashscope.aliyuncs.com/api-ws/v1/realtime?model=...`），
>   音频 PCM16 16k 上行 / 24k 下行，画面按 1fps JPEG 经 `input_image_buffer.append` 上行，
>   模型用统一 `live_computer` Function Calling 下发动作/标注；
> - 统一内部事件 `LiveRealtimeEvent` 经 `dsc/live-event` → SSE `event: live` → 界面控制器，
>   胶囊、叠加层、koffi、安全与确认完全复用；换模型/换厂商只改设置与适配器。
>
> **2026-12-19 第二轮实现进度（按 Provider 路线补齐）**：
>
> - **M0 / F1–F2 形态**：侧栏开关 + 桌面胶囊 + 透明叠加层 + 全局急停已完成；胶囊展开面板新增会话上下文编辑（`liveSetContext`）、日志、清空标注、叠加层开关、设置入口。
> - **M1 / F4–F6 实时链路**：Qwen-Omni-Realtime WebSocket（`qwen`）已接；PCM16 16k 上行 / 24k 播放、1fps JPEG（主屏或全部显示器合成）、文字输入、打断（`speech-started` 取消回复并清播放）、连接超时（15s）与断线收尾已实现。**按用户决定不做** Codex Skydive 原生链路（WebRTC/SkydiveEvents/Codex OAuth 登录），Skydive 的功能在 Qwen provider 上实现；不涉及 Codex 凭据/信令协议。
> - **M2 / F7–F9 命令与安全**：动作全集 `click/double_click/right_click/middle_click/move/drag/scroll(axis)/type/key/hotkey/wait/release/inspect/stop/hangup` + 字段别名兼容（`computer.` 前缀、`text`/`sleep`/`x2,y2`/`modifiers`/`seconds`/`count`）已实现；挂起键鼠追踪与 `releaseHeld`、可中断等待（停止时 AbortSignal）、控制动作免白名单/不可禁用、确认超时可配（`confirmTimeoutSeconds`）、执行失败/停止/超时自动释放键鼠已实现；显式确认 `confirm:{title,detail}`/`{type:"confirm"}`、安全横幅 `safety`、Planner Hold 本地开关与模型 `hold`/`directive`、动作暂停、胶囊确认倒计时、Y/N/Esc 与双击 Esc 急停、物理键鼠打断（自动释放输入并进入 Planner Hold）已实现。
> - **M3 / F10–F11 标注与多屏**：叠加层原语（box/rect/circle/line/arrow/text/label/ink）+ 顶部横幅 `banner`（待确认 / 标签 / 安全提示 / Planner Hold / Directive）+ 清空已实现；模型 `label` / `clearAnnotations` 字段已接入；Qwen 流式函数参数到达时通过 `annotations-preview` 提前预览已闭合标注与墨迹点列（最终仍以完整工具参数为准）；多屏采集合成（主屏优先轮转 `getDisplayMedia` + 离屏 canvas，最长边 2560）与虚拟桌面坐标映射（`captureScreenRect` / `toOverlayOps(capture:'all')`）已实现。`annotations.clear { ingress }` 已按本地帧标识（`epoch:revision` / 帧号 / 时间戳毫秒）与 `frameFreshnessMs` 实现新鲜度校验（过期忽略并记安全提示）；原生服务端时钟语义不做。
> - **M4 / F12–F15 体验与设置**：会话上下文（设置 + 胶囊编辑 + `liveSetContext`）、空闲超时（`idleTimeoutSeconds`）、帧新鲜度窗口（`frameFreshnessMs`）、麦克风开关/按设备名选择、系统音频 Windows loopback 混音（胶囊可运行中开关，不可用自动退回仅麦克风）、本地 TTS 回读（`speechSynthesis`，胶囊可开关，打断/`audio-clear` 取消）、采集帧率（`videoFps`）、采集连续 3 次失败自动停止、设置分区新增字段、胶囊状态补齐（听/说/操作/Planner Hold）均已实现。Qwen 侧 `speech_started/stopped` 与助手音频起止已归一为 `voice-activity`（`active/source`）；模型工具参数 `hold` / `directive` 与 `planner_setting` 别名映射为 `planner-setting` 事件；原生服务端事件不做；唤醒词当时未实现（第四轮已作为默认关闭的可选增强补齐）。
> - **M5 / F16 回退与验证**：DeepSeek 回退规划器保持可用；单测覆盖别名/新动作/显式确认/流式预览/koffi 假绑定/连接超时/上下文/stop 控制/空闲超时/偏好切换/多屏坐标换算/帧新鲜度/ingress/voice-activity/模型 Planner Hold/物理键鼠监测；全量门禁见交付记录。**未做**：用户真实桌面上的 WGC 采集、系统音频 loopback 与多屏实拍验收（自动化环境 `E_ACCESSDENIED` 限制），需交互式桌面手工确认。
>
> **2026-12-19 第三轮实现进度（收尾）**：
>
> - **帧新鲜度与 ingress**：界面 `capture.ts` 维护 `epoch/revision/capturedAt` 并随 `liveRealtimeImage` 发送；宿主 `index.ts` 保存最近帧索引，指针/键盘动作（click/move/drag/scroll/type/key/hotkey）超过 `frameFreshnessMs`（默认 1500ms，可配 200–10000ms）或 `ingress` 无法匹配时拒绝，`release/inspect/stop/hangup` 始终放行；`annotations.clear` 支持 `{ingress}` 或顶层 `ingress` 校验。
> - **事件源**：Qwen 适配器新增 `voice-activity`（用户说话/助手音频起止）；工具参数支持 `hold` / `plannerSetting` 与 `directive`，经 `planner-setting` 驱动胶囊状态、日志与横幅。
> - **物理键鼠打断**：koffi 新增 `GetAsyncKeyState` 绑定与 `begin/end/probePhysicalInput` 基线监测；模型执行动作期间每 60ms 探测，检测到用户接管即中止当前动作、释放挂起输入并自动进入 Planner Hold；胶囊内双层 Esc 700ms 内触发急停。
> - **M5 收尾**：胶囊补齐 `role=status`/`aria-live`、本地化 `aria-label`、键盘焦点样式；主窗口 `render-process-gone` 与 `app.will-quit` 兜底销毁叠加层/胶囊并注销急停快捷键。
>
> **2026-12-19 第四轮实现进度（可选唤醒词，默认关闭）**：
>
> - 配置 `wakeWordEnabled`（默认 false）与 `wakeWordPhrase`（默认 `hey skydive`），设置分区提供开关与口令输入；保存后经 `preferences` 事件即时刷新界面。
> - 界面新增 `WakeVad`/`WakeWordListener`：本地能量 VAD 只在检测到 ≥300ms 人声时按 100ms 块上传（预录 400ms、静音 600ms 收尾、单段上限 12s），不常传静音；宿主新增 `liveWakeStart/Audio/Commit/Stop`，用 Qwen 实时会话纯文本手动 commit 模式（`turn_detection:null`）只做输入音频转写，再用本地口令匹配（忽略大小写/空格/标点，默认口令兼容「你好 skydive」「嘿 skydive」等别名）触发 `wake-detected`，界面收到后自动开始实时看屏。
> - 侧栏开关在空闲监听时显示强调色圆点与「说口令开始」提示；会话开始/停止与唤醒监听互斥，监听失败 15 秒重试。开启后麦克风持续占用且人声片段会上传到百炼转写（默认关闭，设置页有说明）；不使用本地离线 ASR，也不依赖系统语言包。

> **2026-12-19 第五轮实现进度（选装本地离线 ASR 与本地唤醒）**：
> - 新增 `@pneuma/local-asr` 插件（order 3788，默认启用、模型按需下载）：基于 `sherpa-onnx-node@1.13.8` 在独立 CPU 子进程里跑 SenseVoiceSmall int8 + Silero VAD，模型（`model.int8.onnx` 239MB / `tokens.txt` / `silero_vad.onnx`，共约 230 MiB）按固定 revision 下载到 `~/.dsc/models/`，默认 `hf-mirror.com` 优先、`huggingface.co` 回退，并发 HEAD 探测、流式 SHA-256 + 大小校验、唯一 `.part` 临时文件校验后原子改名；设置 → 语音输入 → 本地语音识别（custom 分区，`parent: 'voice'` 并进语音输入页末尾，`LocalAsrPanel`）显示状态与下载进度，提供下载 / 取消 / 刷新；宿主方法 `localAsrStatus/localAsrPrepare/localAsrCancel`，空闲 300 秒回收子进程，取消/超时/崩溃立即终止，日志不记识别文本。
> - voice 插件新增 `local` 批量通道（`provider: 'local'`、`model: 'sensevoice-small-int8'`）：不依赖凭据与网络，`surfaces.voice.configured` 取决于 `localAsr.ready()`，模型未下载时不显示麦克风钮，设置页语音分区显示「本地离线识别状态」并指引去下载；保留 deepseek / openai / volcengine 三条原通道。
> - live-computer 新增 `wakeWordAsr: 'auto' | 'local' | 'qwen'`（默认 `auto`）：`auto` 在本地模型就绪时优先本地、否则回退 Qwen；`local` 只用本地模型识别 VAD 片段（宿主把缓存 PCM 拼成 16kHz WAV 交给 `localAsr.transcribe`，命中口令后广播 `wake-detected`），不联网、不消耗百炼额度；`qwen` 保持原来实时转写链路。设置保存仍经 `preferences` 广播即时生效，界面 VAD 分段与自动开会话无需改动。

本文档是「把实时看屏（live-computer）改造成完整复刻 OpenAI Codex Skydive」的落地设计。
读者是接手写代码的人（尤其是下一次坐在这儿的 AI 助手）。读之前先读
[development.md](development.md) 的 §4 装配、§5 契约、§7 扩展点，以及
[plugin-development.md](plugin-development.md) §10 界面插件。

| 想知道 | 去看 |
| --- | --- |
| 现在 codex 实时看屏实现到了哪一步 | `src/packages/live-computer/README.md`、`src/packages/ui-live/README.md` |
| 现场代码现状（整页/叠加层/原生桥） | `src/packages/ui-live/ui/ui.tsx`、`desktop/electron/main/live-overlay.ts`、`src/core/native-bridge.ts` |
| 怎么写插件、怎么过门禁 | [plugin-development.md](plugin-development.md)、[gates-playbook.md](gates-playbook.md) |
| 之前的设计先例 | [media-gen-plan.md](media-gen-plan.md)、[superagent-design.md](superagent-design.md) |

---

## 0. 一页纸摘要

| 项 | 结论 |
| --- | --- |
| 产品形态 | **没有独立工作台页**。侧栏用户条右侧一个启动/停止开关；启动后桌面出现一枚可交互的**胶囊**，标注/墨迹画在点击穿透的全屏叠加层上；配置进「设置 → 实时看屏操作」 |
| 主链路 | 连续屏幕视频（H.264）+ 麦克风（Opus）+ 可选系统音频 → WebRTC `POST https://chatgpt.com/realtime/sd` → SCTP 数据通道 `SkydiveEvents/1`（全双工） |
| 双向对话 | 语音由服务端实时识别/回复，用户可随时插话；文字输入走 `input.text.append`；胶囊显示状态、字幕/回复、确认与日志 |
| 电脑操作 | 完整动作集：鼠标移动/点击/双击/右键/拖拽/滚轮、键盘按键/组合键/Unicode 文本、等待/睡眠、释放挂起输入、停止/挂断、人体确认；按批次 `begin/delta/ready` 流式下发、`computer.command.results` 回执 |
| 标注 | `ink` 流式绘制、`annotations.clear` / `clear_overlay`、`computer.label.updated`、安全横幅；叠加层覆盖整个虚拟桌面、排除出采集 |
| 认证 | 只用用户自己的 Codex/ChatGPT 凭据：环境变量 → 本插件保存的 OAuth 凭据 → `~/.codex/auth.json`（只读）→ `codex app-server --stdio` JSON-RPC；token 只在宿主进程，不进渲染层与日志 |
| 回退 | 无实时凭据/网络时回退到现有 DeepSeek Flash 视觉规划器（回合制），胶囊、叠加层、确认、安全策略共用，形态与实时模式一致 |
| 平台 | **仅 Windows 10 2004+**（Electron 44 / Chromium 140 / koffi / WDA_EXCLUDEFROMCAPTURE） |
| 插件结构 | 不新建功能包；扩展现有 `src/packages/live-computer/`（宿主权威：认证/信令/会话/执行/安全/审计分开）与 `src/packages/ui-live/`（渲染层：采集/音频/WebRTC/协议/控制器）；桌面端新增胶囊窗口与原生桥通道 |
| 分期 | M0 形态重构（去整页 + 胶囊 + 开关，回退模式跑通）→ M1 实时链路（认证/信令/WebRTC/数据通道）→ M2 全量命令与安全 → M3 墨迹/标注协议与多屏映射 → M4 系统音频/上下文/回读/体验 → M5 打磨与全量验收 |

---

## 1. 背景：Skydive 的实际运行逻辑

以下事实来自对 Codex Skydive 的逆向结论，并交叉核对了开源参考客户端
`colonelpanic8/freefall`（`src/protocol.rs`、`src/session.rs`、`src/bar.rs`、`src/auth.rs`、
其 protocol 文档）与 `ThinkFlowLab/openSkydive` 的 README。协议细节属于**逆向所得**，
实现时必须把不确定性封装在适配层（见 §5.8、§15.3）。

### 1.1 用户可见行为

1. **一个开关**：Codex 里没有实时看屏的页面/聊天工作台，只有一个启动/停止入口。
2. **胶囊**：启动后屏幕上出现一枚小而可折叠的浮动胶囊（参考实现是透明圆角 pill/控制条）：
   状态、提示词输入、麦克风开关、开始/停止；可拖动、可折叠、记住位置；需要用户确认时
   在胶囊里显示 Approve/Deny；可展开日志/设置。
3. **连续会话**：连接建立后屏幕视频与麦克风音频**持续上行**；用户随时说话或打字插话，
   模型一边看一边下命令、画标注；不是「填一句 → 发一次 → 等回答」。
4. **标注层**：墨迹/框/箭头/文字画在一张覆盖桌面的**点击穿透**透明层上，用户还能正常
   操作底层应用；停止/清空时全部清掉。
5. **停止**：开关、胶囊停止、`Ctrl+Shift+F12` 急停、服务端 `computer.stop`/`hangup` 都能
   结束会话；结束后释放还按着的键鼠、关采集/麦克风、清叠加层、隐藏胶囊。
6. **确认与安全**：风险动作先请求确认；安全事件期间有横幅/状态；拒绝确认后同一批次后续
   动作不再执行。

### 1.2 协议与数据流（逆向事实）

- **信令**：`POST https://chatgpt.com/realtime/sd`，请求头带
  `Authorization: Bearer <access_token>`（可选 `chatgpt-account-id`、`oai-client-version`）。
  请求体是 `{ session, transport }`：`session.type = "skydive"`，`session.computer` 声明
  平台、命令扩展（`["hangup"]`）、`reasoning_effort`、`timing`
  （`sleep_mode:"relative"`, `client_monotonic:true`, `client_action_freshness:true`）、
  `drawing.supported`（`["ink","annotations.clear"]`）；`transport.type = "webrtc"` 带本地
  SDP offer；响应返回 `transport.sdp`（answer）。
- **媒体**：WebRTC；视频 H.264，音频 Opus（第二条 audio m-line 是 `system_audio`，服务端
  可能只接受一条，需要按 answer 的 `a=sendrecv/sendonly/recvonly/inactive` 方向回退）。
- **数据通道**：预协商的 SCTP 数据通道，协议标识 `SkydiveEvents/1`（消息为 JSON）。
- **上行事件**：
  - `input.text.append`：`{ event_id, type, text, source:"typed", submission_id }`；
    会话上下文更新也复用这条，文本格式 `[Updated session context — apply for the rest of
    this session]:\n...`。
  - `computer.command.results`：`{ event_id, type, results:[{ command_id, timestamp, status,
    code? }], held_modifiers }`；`timestamp` 是命令开始到结束的微秒数，`status` 为
    `succeeded` / `failed`，失败时 `code` 目前见 `execution_failed`。
- **下行事件**（`src/session.rs` 中可见）：
  - 生命周期：`session.created`、`session.closed { reason }`、`dc_closed`、`fatal { message }`。
  - 输入：`input.accepted { client_event_id }`、`submit_text { text }`。
  - 命令：`computer.commands { updates[] }`（`op: begin|delta|ready`，`batch_seq`、
    `command_id`、`command`）；命令类型含 `click`、`text`、`hotkey`、`wait`、`confirm`、`ink`、
    `inspect` 等，以及带 `computer.` 前缀的特殊项：`computer.stop`、`computer.hangup`、
    `computer.wait`、`computer.sleep`、`computer.confirm`、`computer.confirm.cancel`、
    `computer.release`、`computer.text`。
  - 安全/确认：`computer.safety.started`、`computer.safety.finished { outcome, explanation }`、
    `computer.confirm.cancel`、`confirm_response { command_id, approved }`。
  - 画面/控制：`annotations.clear { ingress }`、`clear_overlay`、`computer.label.updated`、
    `planner_setting { change }`、`voice_activity`、`mic_level { level }`、`stats`、`log`、
    `audio_clear`（经 `sent { event:"audio_clear" }`）、`telemetry.frame`。
- **确认流程**：`computer.confirm` 命令要求人工确认（标题/详情）；本地挂起一个确认，默认
  超时约 60 秒；允许/拒绝/取消/超时分别回结果；拒绝后该批次后续非「永远允许」的命令跳过。
- **画面新鲜度**：客户端把帧的 `epoch`/本地单调时钟与命令的 `ingress` 绑定；过期的指针类
  命令不执行；`release`/`hangup`/`stop`/`confirm.cancel` 始终允许。
- **认证**：参考客户端解析顺序为环境变量 → 自存 OAuth（PKCE 浏览器回调或设备码，refresh
  token 到期前刷新）→ `~/.codex/auth.json`（`tokens.access_token/id_token/account_id`）→
  启动本机 `codex app-server --stdio` 走 JSON-RPC（`initialize` → `initialized` →
  `account/read`）。官方 Skydive helper 的细节还包含独立进程、Statsig gate、本地 socket
  与 `codex app-server` 鉴权；Windows 上我们通过上述多来源等价适配，尽量不依赖内部 UNIX
  socket。

### 1.3 当前实现 vs 目标

| 维度 | 当前实现（0.9.4） | 目标（复刻 Skydive） |
| --- | --- | --- |
| 入口 | 侧栏图标**切整页**（`ui.tsx:145`） | 侧栏图标**开关**；无整页 |
| 界面 | 整页含预览/状态卡/输入/日志 | 桌面胶囊 + 设置分区；无预览页 |
| 会话 | 回合制：发指令→抓一帧→DeepSeek→动作/标注 | 全双工 WebRTC：连续视频+音频+数据通道；DeepSeek 仅回退 |
| 采集 | `getDisplayMedia` 主屏 + WebCodecs 统计 | 主屏/可选多屏持续采集，视频轨直送 WebRTC（H.264），WebCodecs 只做统计/快照 |
| 音频 | 无 | 麦克风 Opus（VAD/电平），可选系统音频第二条 Opus；可选本地回读 |
| 命令 | click/double_click/right_click/move/drag/scroll/type/key/hotkey/wait | 全量命令 + 双击/右键/中键/按下-释放/挂起修饰键/release/inspect/hangup/stop/confirm |
| 协议 | 私有 `liveStep` JSON | Skydive 信令 + `SkydiveEvents/1` 数据通道事件全量 |
| 标注 | box/rect/circle/line/arrow/text/label/ink（一次绘制） | 流式 ink、清层、标签、安全横幅、多屏/DPI 映射 |
| 认证 | DeepSeek API key | Codex/ChatGPT OAuth（env/文件/app-server/设备码），token 仅在宿主 |
| 恢复/超时 | 会话时长上限、确认 TTL | 会话时长、空闲超时、连接超时、确认 60s、异常/断线清理 |

---

## 2. 目标、非目标与约束

### 2.1 目标（功能全量清单）

| # | 功能 | 说明 | 阶段 |
| --- | --- | --- | --- |
| F1 | 开关入口 | 侧栏用户条右侧图标一键开始/停止；活动态指示点；失败 toast；不再切页 | M0 |
| F2 | 桌面胶囊 | 可拖动/折叠/展开、状态、输入、麦克风/系统音频/叠加层开关、停止、确认、日志、打开设置 | M0 |
| F3 | 连续屏幕采集 | 主屏（默认）或全显示器持续流，H.264 优先，掉帧/权限/错误处理 | M0/M1 |
| F4 | 实时信令与认证 | Codex 凭据多来源解析、OAuth 刷新/登录、SDP 交换 | M1 |
| F5 | WebRTC 全双工 | 视频轨 + 麦克风轨 +（可选）系统音频轨 + `SkydiveEvents/1` 数据通道 | M1/M4 |
| F6 | 语音/文本对话 | 服务端语音事件、`input.text.append`、字幕/回复展示、插话 | M1/M4 |
| F7 | 命令执行全量 | 全部鼠标/键盘/等待/释放/停止/确认命令，koffi 原生执行 | M2 |
| F8 | 批处理与回执 | `begin/delta/ready` 聚合、`computer.command.results`、batch_seq、去重、过期丢弃 | M2 |
| F9 | 确认与安全 | 胶囊内 Allow/Deny、超时、cancel、安全事件横幅、白名单/禁用/敏感策略、审计与 note | M2 |
| F10 | 标注/墨迹 | 完整 ink/标注/清除/标签/横幅，点击穿透、排除采集、坐标映射 | M3 |
| F11 | 多显示器与 DPI | 虚拟桌面坐标、负坐标、混合缩放、捕获布局切换 | M3/M4 |
| F12 | 上下文与规划控制 | 会话上下文编辑/更新、`planner_setting`、Hold/Directive 提示、`submit_text` | M4 |
| F13 | 本地回读（可选） | 回复/标签 TTS 朗读、`audio_clear` 取消；可在设置关掉 | M4 |
| F14 | 会话生命周期 | 时长上限、空闲超时、连接超时、断线/致命错误、中断清理与恢复提示 | M1/M4 |
| F15 | 设置分区 | 模式/认证/端点/模型/音视频设备/屏幕/安全/超时/快捷键/审计/回退规划器 | M0–M4 |
| F16 | 回退规划器 | 无实时凭据时 DeepSeek 视觉工具调用；同一套胶囊/叠加层/安全 | M0 |

### 2.2 非目标

- 不做 macOS / Linux（Windows-only 是既定产品决策）。
- 不做「绕过账号权限/付费墙」的认证：只使用用户本机已有或被明确授权的自己的凭据。
- 不照搬参考客户端 freefall 的私有功能：`@ff` 本地命令、demo 模式、Nix 打包、托盘菜单等。
- 不保留旧整页（预览/状态卡/活动日志页）；需要日志时看胶囊展开面板与审计文件。
- 不把原始帧/音频长期落盘（仅内存/短生命周期附件；审计只记动作与摘要）。
- 唤醒词（hey skydive）不属于官方 Skydive 核心体验；本项目提供默认关闭的可选实现：
  本地能量 VAD 分段 + 可选的识别引擎（`wakeWordAsr`: `auto` 本地模型就绪时用离线 SenseVoice，否则 Qwen 实时转写；也可强制 `local` / `qwen`）；
  本地模型由选装的 local-asr 插件按需下载，未下载时回退 Qwen；实时模式下对话语音仍由服务端识别。
- 不修改 `src/core/` 既有行为（只扩展白名单/契约/原生桥规格，见 §12.1）。

### 2.3 硬约束

1. 三层铁律：`src/core/` 不出现 ink/react/electron；界面只调 `host-stdio` / `INVOKABLE_METHODS`
   白名单；新功能走 cordis 扩展点，不改 `src/packages/session-core/loop.ts`。
2. 功能包之间的依赖只允许走库包/core/契约；`live-computer` 与 `ui-live` 彼此不能相对 import。
3. 原生能力只走 `window.dscNative`（`NATIVE_OPS` / `NATIVE_EVENTS` 白名单 + 参数规格校验）。
4. 自检用临时 HOME，不碰真实 `~/.dsc`；不提交密钥；token 只在宿主进程内存/0600 文件。
5. 平台：Electron 44 / Chromium 140；WebRTC 编码/采集用 Chromium 原生 API；Windows 输入
   继续用 koffi，不引入原生编译扩展。

---

## 3. 总体架构

### 3.1 组件图

```
┌──────────────────────────── 桌面主进程 (Electron main) ────────────────────────────┐
│  live-overlay.ts  : 全屏透明叠加层（点击穿透、排除采集、canvas 绘制）                 │
│  live-capsule.ts  : 可交互胶囊窗口（置顶、拖动、展开、确认、输入、排除采集）           │
│  live-window.ts   : 窗口创建/SetWindowDisplayAffinity/几何与位置持久化共用            │
│  index.ts         : NATIVE_HANDLERS(liveOverlay/liveCapsule/liveDisplayInfo)、       │
│                     全局快捷键、主窗口权限(media/display-capture/loopback)、           │
│                     live-capsule-action 事件转发                                       │
└───────────▲────────────────────────────────────────────────────────▲───────────────┘
            │ window.dscNative（白名单 + 参数校验）                        │ 胶囊 preload IPC
            │                                                           │
┌───────────┴──────────────────── 主窗口渲染层 (ui-live 插件) ───────────┴──────────────┐
│  ui.tsx         : 插件 apply、侧栏开关（不注册 shell.page）                             │
│  controller.ts  : 状态机、模式选择、胶囊状态发布、确认、日志/字幕、事件分发              │
│  capture.ts     : 屏幕采集（主屏/多屏）、视频轨、JPEG 快照、帧 epoch/revision、统计       │
│  audio.ts       : 麦克风、系统音频 loopback、电平/VAD、静音、TTS 回读                   │
│  realtime.ts    : RTCPeerConnection、SDP offer/answer、SkydiveEvents/1 编解码、收发队列   │
│  protocol.ts    : 本地形状/校验/坐标换算/胶囊 reducer（不依赖 DOM）                      │
└───────────┬────────────────────────────────────────────────────────────▲──────────────┘
            │ host-stdio 白名单方法（liveAuth*/liveRealtime*/liveCommandBatch/...）│ SSE/快照
            │                                                             │
┌───────────┴───────────────────── 运行时宿主 (live-computer 插件) ──────┴──────────────┐
│  index.ts        : 服务 liveComputer、surfaces、设置分区、mount/dispose                │
│  auth.ts         : 凭据解析/刷新/登录（env → 自存 OAuth → codex auth.json → app-server） │
│  realtime.ts     : 会话台账、SDP 信令 POST、命令批次安全评估、确认队列、审计/note         │
│  commands.ts     : Skydive 命令归一化/字段校验/风险分级/结果构造                         │
│  safety.ts       : 白名单、禁用动作、敏感确认、密钥/危险文本拦截、审计文案                │
│  koffi-input.ts  : SendInput 全量命令、挂起修饰键/鼠标、release、inspect 前台窗口        │
│  planner.ts      : 保留的 DeepSeek 视觉回退规划器                                       │
│  config.ts/settings.ts : 配置最终源 + 设置 UI（含认证状态/登录按钮）                     │
└──────────────────────────────────────────────────────────────────────────────────────┘
```

### 3.2 职责边界（为什么这么切）

| 层 | 负责 | 不负责 |
| --- | --- | --- |
| 桌面主进程 | 原生窗口生命周期、置顶/穿透/排除采集、全局快捷键、权限、胶囊 DOM 与用户操作转发 | 模型、协议、安全决策、token |
| `ui-live`（渲染层） | 媒体采集、WebRTC 连接、数据通道事件编解码、字幕/日志缓存、胶囊状态、坐标换算 | 持有 token、直接执行原生输入、绕过安全检查 |
| `live-computer`（宿主） | 凭据与信令（token 不出宿主）、会话台账、命令安全/执行、确认队列、审计与 note、设置 | 屏幕/音频采集、WebRTC 媒体栈（Node 无 WebRTC） |
| `src/contract/live.ts` | 宿主与界面共享的稳定形状 | 平台实现与 UI 细节 |

### 3.3 关键设计决策

1. **媒体/WebRTC 放渲染层，信令与 token 放宿主**。
   WebRTC、`getDisplayMedia`、`getUserMedia`、WebAudio、WebCodecs 都只在 Chromium 渲染层
   可用；而 access token 不能进渲染层（界面插件是第三方可替换代码）。因此渲染层生成 SDP
   offer，调宿主 `liveRealtimeConnect` 让宿主带 Bearer 头 POST 到 `/realtime/sd`，宿主把
   answer SDP 回给渲染层设置远端描述。媒体流由浏览器直连服务端，token 不经手渲染层。
2. **胶囊与叠加层拆成两个窗口**。
   叠加层必须全屏点击穿透，不能接收点击；胶囊要能输入/点按钮/拖动/聚焦。合在一个窗口
   只能靠 `setIgnoreMouseEvents` 动态切换，易出 bug 且输入法/拖动体验差。两个独立窗口：
   - 叠加层：虚拟桌面大小、`ignoreMouseEvents(true,{forward:true})`、`focusable:false`、纯 canvas；
   - 胶囊：仅胶囊大小的可交互窗口、`frame:false, transparent:true, alwaysOnTop, skipTaskbar`、
     可聚焦、拖动区域 `-webkit-app-region: drag`，默认主屏顶部居中，位置持久化。
   两个窗口都调用 `SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE)`，避免模型看到自己。
3. **胶囊由主进程渲染，不走插件 React**。
   胶囊是桌面原生窗口，不在主窗口 DOM 里；由主进程加载极简 HTML/CSS/JS + 专用 preload
   （`live-capsule.ts`），经 `window.liveCapsule` 推状态/收动作。样式/文案中英双语随状态
   下发，避免渲染层与主进程各维护一套词典；文案的单一来源仍是 `ui-live/locale`（控制器
   生成已翻译的状态文本）。
4. **实时优先、回退兜底**。
   `mode: auto` 时若认证可用且实时连接成功走 Skydive 协议；没有凭据/连接失败/用户选
   `fallback` 时走现有 DeepSeek 回合制规划器。回退模式复用同一套胶囊、叠加层、命令安全
   与确认交互，只是没有连续音频/服务端语音。
5. **命令执行权威在宿主**。
   渲染层把数据通道里的 `computer.commands` 归一化后交给宿主 `liveCommandBatch`；宿主做
   禁用动作、白名单、敏感判定、确认挂起、koffi 执行与审计，返回标准 results，渲染层再
   序列化成 `computer.command.results` 发回服务端。渲染层从不自己调 `SendInput`。
6. **所有新协议字段集中在契约与适配器**。
   逆向协议可能变：`realtime.ts` 负责消息编解码与未知事件容错；宿主 `commands.ts` 负责
   字段归一化（兼容 `click` 与 `computer.click` 这类前缀差异）。不在业务逻辑里散落字段名。
7. **不新建包**。
   沿用 `live-computer` 与 `ui-live`（已列入插件清单/基线/门禁），减少 inventory、版本、
   order 与门禁的连锁改动；新增文件都在两个包内部。

---

## 4. 会话状态机与生命周期

### 4.1 状态

宿主与界面共用一份会话视图（`LiveStatusView` 扩展 `phase`）：

| phase | 含义 | 胶囊显示 |
| --- | --- | --- |
| `idle` | 未启动（插件可能已停用） | 胶囊隐藏；侧栏按钮未激活 |
| `starting` | 认证/信令/连接/采集准备中 | 胶囊显示「正在连接…」（灰/黄点），可取消 |
| `active` | 会话进行中（实时或回退） | 绿点；实时模式显示语音/思考/操作状态 |
| `awaiting_confirm` | 有敏感/显式确认 | 黄点 + 确认卡片（允许/拒绝） |
| `stopping` | 正在收尾 | 黄点「正在停止…」 |
| `error` | 启动或会话出错（胶囊短暂显示原因后回 idle） | 红点 + 错误文案（约 5s 或点击关闭） |

实时模式在 `active` 内还有子状态（只影响胶囊提示与输入可用性，不阻塞停止）：
`listening`（听）、`thinking`（思考/看屏）、`acting`（执行命令）、`speaking`（模型回复中）、
`safety`（安全检查中）、`planner_hold`（Planner Hold）。

### 4.2 启动流程（实时模式）

```
用户点侧栏按钮（或胶囊/快捷键）
  → controller.start():
      1. native 可用性检查 → liveStatus 预检(pluginRunning/configured) → liveDisplayInfo
      2. liveAuthStatus: 凭据是否可用
      3. native liveOverlay show（先建叠加层；排除采集）
      4. native liveCapsule show（先建胶囊，显示 connecting）
      5. liveStart（宿主建台账/写审计/note）
      6. capture.start()（视频轨/JPEG 快照就绪）+ audio.start()（麦克风；可选系统音频）
      7. realtime.connect():
         - RTCPeerConnection + addTrack(video/mic/systemAudio) + createDataChannel
         - createOffer → setLocalDescription → 等 ICE gathering 完成（或超时）
         - host liveRealtimeConnect({offerSdp, session}) → 带认证 POST /realtime/sd → answerSdp
         - setRemoteDescription(answer) → 监视 iceConnectionState/connectionState
         - dc.onopen → 等待 session.created → phase=active
      8. 胶囊隐藏/展开态切到 active；开始空闲计时/时长上限计时
```

失败回滚：任何一步失败都按「停止收尾」顺序清理（采集/音频 stop、peer close、overlay/capsule
hide、host liveStop），胶囊显示错误原因并 toast；若配置为 `auto` 且实时认证不可用，直接
走回退规划器（不显示错误，胶囊标注「回退模式」）。

### 4.3 停止/清理（所有入口统一）

触发：侧栏开关、胶囊停止、`Ctrl+Shift+F12`、服务端 `computer.stop`/`computer.hangup`、
`session.closed`、`dc_closed`、`fatal`、采集连续失败、空闲/时长超时、插件停用、应用退出。

收尾顺序（幂等）：

1. 标记 stopping；取消进行中的 `liveCommandBatch`/确认等待（拒绝所有 pending confirm）。
2. 释放挂起输入：koffi release（keyup/mouseup 所有 held modifiers/buttons）。
3. 停止音频轨（麦克风/系统音频）、停止屏幕采集；关闭 RTCPeerConnection 与数据通道。
4. 清空并隐藏叠加层（`liveOverlay clear/hide`）、隐藏胶囊（`liveCapsule hide`）。
5. 调宿主 `liveRealtimeClose`（若实时）与 `liveStop`：写审计、note、清 pending、台账置空。
6. controller 状态回 `idle`，日志保留最近摘要（内存），胶囊下次启动重置。

### 4.4 超时与错误

| 项 | 默认 | 说明 |
| --- | --- | --- |
| 信令/连接超时 | 15s | 认证取 token + POST 信令；超时给可读错误并回 idle |
| `session.created` 等待 | 8s | 对齐参考实现；超时断开 |
| 数据通道就绪 | 与连接超时合并 | close/error 立即失败 |
| 确认超时 | 60s | 到期按拒绝处理，返回 failed 结果并解除批次阻塞 |
| `wait`/`sleep` | 0–2s | 超出夹取；由宿主定时，期间可被 stop 中断 |
| 会话最长时长 | 30 min（可配 1–240） | 沿用 `maxSessionMinutes`，到点自动停止并 note |
| 空闲超时 | 120s（可配，0=关） | 无语音活动/文本/命令交互后自动断开（参考实现有 idle_timeout） |
| 帧新鲜度窗口 | 1.5s（可配） | 过期指针命令不执行；控制类命令始终允许 |
| 屏幕采集连续失败 | 3 次 | 自动停止并提示「屏幕采集失败」（WGC/权限问题） |

断线不自动重连（WebRTC 会话与 SDP 绑定）；胶囊提示原因，用户再次点开关会新建会话。

### 4.5 帧 epoch / revision 与新鲜度

- 采集器维护 `epoch`（屏幕布局/分辨率/采集流变化时 +1）与 `revision`（每帧 +1），以及
  `capturedAt`（`performance.now()` 单调时钟）。
- 渲染层把最新帧元数据随 `liveCommandBatch` 传给宿主；宿主按「epoch 一致 + 距 capturedAt
  不超过窗口」判断命令是否基于当前画面（指针/键盘动作），过期则返回 `failed` 结果并记录
  日志；`release`/`stop`/`hangup`/`confirm.cancel` 永远放行。
- 实时模式下 WebRTC 视频帧不进渲染层？——实际使用 `getDisplayMedia` 的 `<video>` 轨道时，
  渲染层用 `requestVideoFrameCallback` 同步维护 `revision/capturedAt`；即使帧由 WebRTC
  原生编码，计数与最近帧时间仍可得。
- `ingress` 字段具体语义（服务端时钟/帧序号）在 M1 抓包核对（§15.3）；适配器保留字段并
  支持三种策略：按 ingress 匹配帧序号（若抓包证实）、按本地时间窗、仅 epoch 校验。

---

## 5. 协议适配层（Skydive wire protocol）

### 5.1 信令请求

- 方法/URL：`POST {endpoint}`，默认 `https://chatgpt.com/realtime/sd`（设置可改，仅允许
  `https://`；测试/本地调试可显式配 `http://127.0.0.1`）。
- 请求头：
  - `Authorization: Bearer <access_token>`
  - `chatgpt-account-id: <account_id>`（有则带）
  - `oai-client-version: <version>`（默认按抓包/参考实现，允许设置覆盖）
  - `Content-Type: application/json`
  - `Accept: application/json`
- 约束：禁止重定向（3xx 视为错误）、总超时 20s、响应体上限 1MB、错误体解析
  `error.message`/`detail`/`error_description` 并截断 200 字，错误文本经 `redact()` 脱敏。
- 401/403 映射为「登录过期/无权限」；429 为「额度/频率受限」；5xx 为「服务暂时不可用」。

### 5.2 `session` 对象

```json
{
  "session": {
    "type": "skydive",
    "computer": {
      "platform": "windows",
      "command_extensions": ["hangup"],
      "reasoning_effort": "medium",
      "timing": {
        "sleep_mode": "relative",
        "client_monotonic": true,
        "client_action_freshness": true
      },
      "drawing": {
        "supported": ["ink", "annotations.clear"]
      }
    },
    "context": "（可选：用户会话上下文）",
    "input": [
      { "type": "message", "role": "user", "content": [{ "type": "input_text", "text": "（可选首条输入）" }] }
    ]
  },
  "transport": {
    "type": "webrtc",
    "dcid": 0,
    "sdp": "v=0\r\n..."
  }
}
```

- `platform` 按抓包核对是否要求 `"windows"`/`"win32"`；适配器集中定义。
- `context` 来自设置/胶囊上下文编辑；为空则不传或传空串（按服务端容忍度，M1 核对）。
- `input` 仅在会话启动前用户已输入文本时带；否则省略，后续用 `input.text.append`。

### 5.3 媒体与数据通道

- `RTCPeerConnection` 配置：STUN 可省略（直连服务端），按需加设置里的 `iceServers`（默认空）。
- 视频 transceiver：优先 H.264（`avc1.42001f`/`avc1.4d0028` 等，按
  `RTCRtpSender.getCapabilities('video')` 过滤）；不可用回退 VP8/VP9 并记录。
- 音频：麦克风 Opus 轨；系统音频第二条音频轨（若服务端 answer 只有一条 audio m-line 或
  方向不接受第二条，则按方向策略：仅麦克风，或本地 VAD 混音单轨——默认仅麦克风，设置可开
  「混音」，M4 实现）。
- 数据通道：`pc.createDataChannel('SkydiveEvents/1', { ordered: true })`（label/protocol 按
  参考实现；若核对为不同名字，改 `CHANNEL_NAME` 常量）。发送前若通道未 open，入队（上限
  100 条，按类型合并 `computer.command.results` 外的文本）；断开时清队。
- 非 trickle：等 `iceGatheringState === 'complete'` 或 1.5s 超时后把当前 `localDescription.sdp`
  发给宿主；宿主回 answer 后 `setRemoteDescription({type:'answer', sdp})`。
- 监视：`connectionstatechange`/`iceconnectionstatechange`/`dc.onclose`；`failed`/`disconnected`
  超过 5s 触发停止；`getStats()` 采样 fps/bitrate/rtt 供调试（不常驻 UI）。

### 5.4 客户端上行事件

| 事件 | 字段 | 何时发 |
| --- | --- | --- |
| `input.text.append` | `event_id: "evt_<uuid>"`, `type`, `text`, `source:"typed"`, `submission_id: uuid` | 胶囊输入提交 / 上下文更新（文本加 `[Updated session context ...]` 前缀）/ 清理上下文 |
| `computer.command.results` | `event_id`, `type`, `results:[{command_id,timestamp,status,code?}]`, `held_modifiers: string[]` | 命令批次执行完成或确认决议后；`timestamp` 微秒 |

实现要求：
- `event_id` 用 UUID v4 去横杠并加 `evt_` 前缀（与参考实现一致，集中在一个函数里）；
- 每条用户文本带新的 `submission_id`；输入框发送后置灰直到 `input.accepted` 对应
  `client_event_id`（或 5s 超时恢复）；
- `held_modifiers` 由 koffi 层维护（按下的修饰键集合，如 `["ctrl"]`），随每次回执上传。

### 5.5 服务端下行事件处理表

| 事件 | 载荷（逆向已知/疑点） | 处理 | 界面/副作用 |
| --- | --- | --- | --- |
| `session.created` | 会话元数据（待抓包） | 标记连接就绪、重置空闲计时 | 胶囊 active；记录审计 `session-created` |
| `session.closed` | `{ reason }`；`reason` 以 `_error` 结尾按错误 | 按 §4.3 收尾 | 胶囊错误/关闭提示 |
| `input.accepted` | `{ client_event_id }` | 清输入等待态 | 胶囊输入恢复 |
| `computer.commands` | `{ updates:[{op,batch_seq,command_id,command}] }` | 按 `command_id`/`batch_seq` 聚合流式更新；`ready` 时交给宿主执行；`begin/delta` 更新「正在操作」提示 | 胶囊状态 acting；执行后回 `computer.command.results` |
| `computer.confirm.cancel` | `{ target_command_id? / confirm_id? / command_id? }` | 取消对应 pending 确认，解除批次；被取消的命令不回执行 | 胶囊关闭确认卡 |
| `computer.safety.started` | `{}` | 标记 safety 状态，暂停执行新批次 | 胶囊/叠加层显示「安全检查中」横幅 |
| `computer.safety.finished` | `{ outcome, explanation }` | 退出 safety；若 `outcome` 表示拦截，展示说明、清理相关待执行 | 横幅/胶囊提示 |
| `confirm_response` | `{ command_id, approved }`（方向/语义待抓包） | 若收到则按命令 ID 更新本地确认；无匹配忽略 | 兼容保留 |
| `annotations.clear` | `{ ingress }` | 新鲜度校验通过后清空标注层 | 叠加层清空 |
| `clear_overlay` | — | 清空标注层与标签 | 叠加层清空 |
| `computer.label.updated` | `{ title?, text?, label? }` | 更新叠加层/胶囊顶部标签或字幕 | 显示 3–5s 或常驻 |
| `planner_setting` | `{ change }` | 更新 planner 状态（本地记录，胶囊显示 Planner/Hold） | 胶囊状态/设置提示 |
| `submit_text` | `{ text }` | 填入胶囊输入框（或按抓包语义自动提交；默认填入不自动交） | 胶囊输入框 |
| `voice_activity` | 语音活动状态（待抓包） | 更新 listening/speaking 指示 | 胶囊声波/状态点 |
| `mic_level` | `{ level }` 0..1 | 更新电平条（节流渲染） | 胶囊电平条 |
| `stats` | 服务端统计 | 仅调试日志/统计 | 不打断界面 |
| `log` | `{ message }` | 写入活动日志（截断） | 胶囊展开面板可看 |
| `sent` | `{ event }`（`audio_clear` 触发清理） | 取消本地 TTS 回读/清音频队列 | 回读停止 |
| `telemetry.frame` | 帧遥测 | 忽略（或记录调试） | — |
| `fatal` | `{ message }` | 显示错误并按 §4.3 停止 | 胶囊错误 |
| `dc_closed` | — | 立即收尾 | 胶囊关闭 |
| 未识别事件 | — | 每个 `type` 只记一次警告日志，不抛错 | 调试日志 |

### 5.6 命令批处理与回执

- 渲染层（`realtime.ts`）维护 `Map<command_id, CommandState>`：
  - `begin`：记录命令骨架，胶囊可显示「准备操作」；
  - `delta`：合并字段（部分命令流式填充参数）；
  - `ready`：冻结命令，按 `batch_seq` 分组（同一批次内保持到达顺序），调用宿主
    `liveCommandBatch({ batchSeq, commands, frame: { epoch, revision, capturedAt }, screen, modifiers })`。
- 宿主 `commands.ts` 负责把 wire 命令归一化成内部联合类型：
  - 统一去掉可选的 `computer.` 前缀（兼容 `click` 与 `computer.click` 等混用）；
  - 校验坐标/文本长度/按键名/时长；非法命令返回 `failed` 结果（`code:"execution_failed"`）并说明；
  - 未知命令类型：不执行，返回 failed，写日志（不崩会话）。
- 批次语义：
  - 顺序执行；某条失败/被拦截时继续语义按参考实现：普通命令失败继续下一条还是停止？——默认**同类顺序执行，被安全拦截则后续非控制命令跳过**；控制类命令（release/stop/hangup/confirm.cancel）始终执行。
  - 遇到 `computer.confirm`：挂起当前批次并返回 `pendingConfirm`；胶囊展示标题/详情；
    批准后继续执行该批次剩余命令；拒绝/超时后剩余命令标记 failed（不执行）。
  - `computer.confirm.cancel`：按 command_id/target_command_id/confirm_id 取消对应挂起。
- 回执：
  - 批次中已完成的命令可先回 `computer.command.results`；确认挂起时先回已完成部分，确认决议
    后再回该确认及后续命令的结果（或按抓包确认是合并回执更合适；适配器支持两种策略）。
  - 每条结果：`{ command_id, timestamp: 微秒, status: "succeeded"|"failed", code?: "execution_failed" }`。
  - 无命令的批次（纯控制/确认取消）也回执（空 results + held_modifiers），保持服务端状态机推进。

### 5.7 标注/墨迹协议

- 绘制命令经 `computer.commands` 到达，命令类型属于绘制类（`ink`、以及 `box`/`rect`/`circle`/
  `line`/`arrow`/`text`/`label`/`annotations.clear` 等兼容别名），由渲染层转成叠加层绘制指令，
  **不经宿主 koffi**。
- wire 形状（参考实现）：`{ type:"ink", tool?, text?, points:[{x,y}...], color?, width? }`；
  推理：
  - 逐条/流式到达时按 `command_id` 累积 points，叠加层增量绘制；
  - `ready` 时标记完成；`begin/delta` 期间即可实时预览（与命令流同步）；
  - `annotations.clear { ingress }`：仅当 `ingress` 通过新鲜度校验才清层（过期忽略并记日志）；
  - `clear_overlay`：无条件清层；
  - `computer.label.updated` / 安全横幅用叠加层顶部固定区域或胶囊显示。
- 坐标：wire 坐标的基准在 M1/M3 抓包核对（物理虚拟桌面像素 vs 捕获画面像素 vs 逻辑点）。
  适配器统一产出**叠加层局部 DIP 坐标**（经 `liveDisplayInfo` 映射）；回退规划器继续用归一化
  0–1000 转 DIP。两条路径的换算函数都在 `ui/protocol.ts`，有单元测试覆盖 100%/125%/150% DPI
  与负坐标多屏。
- 渲染原语：现有 `live-overlay.ts` 的 canvas 渲染扩展为支持：`ink`（折线、平滑、宽度/颜色/
  tool 别名）、`box/rect`、`circle`、`line`、`arrow`、`text`、`label`、安全横幅、标签；
  `draw`/`clear` 走 `executeJavaScript` 或更新后的 op 协议；坐标/数值全部二次校验，防注入
  （颜色只认 `#rrggbb`，文本截断，点数上限）。
- 叠加层自身 WDA_EXCLUDEFROMCAPTURE，避免标注进入模型视野形成反馈环。

### 5.8 兼容性与未知消息

- 所有 wire 字段解析采用「容忍缺省 + 严格校验关键字段」：未知事件/命令类型记日志后忽略；
  关键字段类型不对的命令按 failed 回执。
- 协议集中常量：`CHANNEL_NAME`、`SESSION_TYPE`、`PLATFORM`、命令前缀、事件名集合；改动都在
  `src/packages/ui-live/ui/realtime.ts` 与 `src/packages/live-computer/realtime.ts`/`commands.ts`。
- 维护一份协议 fixture（`tests/fixtures/*.json`）用于单测回放；抓包核对后补全字段样例。

---

## 6. 认证与账号

### 6.1 凭据来源优先级（宿主 `auth.ts`）

1. **环境变量**（测试/CI/高级用户）：`DSC_SKYDIVE_ACCESS_TOKEN`，可选
   `DSC_SKYDIVE_ACCOUNT_ID`；显式设置后不再回退（与参考实现一致）。
2. **公开凭据名**：`~/.dsc/credentials.yaml` 里 `SKYDIVE_ACCESS_TOKEN`（借现有
   `resolveCredentialRef`，方便只在 yaml 配一次）。
3. **本插件登录存储**：`~/.dsc/skydive/auth.json`（目录 0700、文件 0600，原子写入）：
   `{ access_token, refresh_token?, id_token?, account_id?, expires_at?, issuer? }`；到期前
   120s 自动刷新（全局锁防并发刷新）；刷新失败提示重新登录。
4. **Codex 文件（只读）**：`${CODEX_HOME:-~/.codex}/auth.json` 的
   `tokens.access_token` / `tokens.id_token` / `tokens.account_id`；我们绝不改写它。
5. **`codex app-server --stdio`**：启动 `codex app-server --stdio`，按行 JSON-RPC 调
   `initialize` → `initialized` → `account/read { refreshToken:false }`；从结果取 token/
   account_id 或 `codexHome` 再读 auth.json；超时 5s，失败带原因。
6. 都不可用：`configured=false`，`mode:auto` 时自动走回退规划器；`mode:realtime` 时胶囊/
   设置提示去登录或配置。

### 6.2 登录流程（可选但纳入设计）

- **设备码优先**（Windows 桌面最稳）：
  - POST `https://api.openai.com/api/accounts/deviceauth/usercode` 取 `device_auth_id`/`user_code`；
  - 设置页/胶囊显示验证地址 `https://auth.openai.com/codex/device` 与 `user_code`；
  - 轮询 `/api/accounts/deviceauth/token`（等待/成功/超时）；成功后用授权码换 token（PKCE
    verifier）并写入 `~/.dsc/skydive/auth.json`。
- **浏览器 PKCE**：本机起临时 loopback（端口占用自动退化设备码），
  `https://auth.openai.com/oauth/authorize` 带 `code_challenge_method=S256`、offline scope；
  回调后换 token。
- 设置页提供：登录、退出登录（只删本插件存储）、账号邮箱/计划/到期状态、复制验证链接。
- 登录相关方法超时与取消：`liveAuthLogin` 返回 `{ verificationUrl, userCode?, expiresIn }`，
  后续状态经 `liveAuthStatus` 或 `liveAuthPoll` 查询；`liveAuthCancel` 取消轮询。
  为控制首版复杂度，M1 先实现「读现有系统凭据」，M4 补设备码登录 UI。

### 6.3 请求头与安全

- token 只在宿主进程；绝不拼进 URL、绝不写日志/审计/错误文案（`redact()` 统一脱敏）。
- 请求只在宿主发（渲染层拿不到 token）；HTTPS 强制、禁止重定向、20s 超时、响应大小上限。
- 错误分类文案（登录过期/无权限/网络/服务端/额度）集中在 `auth.ts`/`realtime.ts`，中文可读，
  并可一键切回回退模式。
- `liveStatus` 只暴露 `auth: { configured, source, accountLabel?, plan?, expired?, problem? }`，
  不返回 token。

---

## 7. 媒体管线（Windows）

### 7.1 屏幕采集与视频

- **主屏默认**：沿用 `setDisplayMediaRequestHandler` 自动选主屏；`getDisplayMedia` 得到
  `MediaStream`，`<video>` 播放后 `stream.getVideoTracks()[0]` 直接加入 peer connection
  的 video transceiver（让 Chromium WebRTC 编 H.264，延迟最低、无需自研 RTP 封装）；
  transceiver 用 `setCodecPreferences` 把 H.264 排前。
- **WebCodecs 的去留**：保留 `capture.ts` 的 `VideoEncoder` 作为统计/诊断与快照来源，但不再
  作为发送链路；若 H.264 WebRTC 不可用则记录能力并回退 VP8（设置提示）。
- **帧统计与快照**：`requestVideoFrameCallback` 每帧更新 `revision/capturedAt`；回退规划器/
  「看一眼」用 `grabJpeg` 压图上传附件。实时模式不逐帧截图，不落盘。
- **多显示器（M4）**：设置 `captureDisplay: primary|all`。`all` 时对每台显示器各取一条
  `getDisplayMedia`（`setDisplayMediaRequestHandler` 按请求序号/目标显示器返回对应 source），
  按虚拟桌面布局合成为一张 OffscreenCanvas 流（`canvas.captureStream(fps)` 作为 WebRTC 视频
  轨），坐标映射用虚拟桌面物理矩形；合成分辨率上限 2560/3840 可配，避免 4K×多屏卡顿。
- **采集权限**：主窗口 `setPermissionRequestHandler` 已放行 `media` 与 `display-capture`；
  系统音频 loopback 需要 Electron `setDisplayMediaRequestHandler` 回调返回
  `audio: 'loopback'`（仅 Windows/macOS 支持），按 Electron 44 能力探测，不可用则设置里
  禁用该开关并说明。
- **错误**：`NotAllowedError`（系统隐私设置关掉屏幕录制/桌面访问）、`NotReadableError`、
  `Could not start video source`（WGC `E_ACCESSDENIED` 常见于受保护/自动化会话）都转成
  中文可操作提示；连续失败 3 次自动停止。

### 7.2 音频

- **麦克风轨道**：`getUserMedia({ audio: { deviceId, echoCancellation:true,
  noiseSuppression:true, autoGainControl:true }, video:false })`；设备按名称选择（沿用 voice
  插件的「设备名而非 deviceId」经验）。静音 = `track.enabled=false`；不停止轨道以便快速恢复。
- **电平/语音活动**：WebAudio `AudioContext` + `AnalyserNode`（或 `AudioWorklet`）计算 RMS
  映射 0..1（与 `core/voice.ts` 的 dBFS 口径一致更好），节流 10Hz 推给胶囊；本地做轻量 VAD
  辅助（能量阈值）用于「正在说话」指示与空闲计时；服务端 `mic_level`/`voice_activity` 事件
  到达时优先用服务端值。
- **系统音频**：与屏幕采集同一次 `getDisplayMedia({video:true,audio:true})` 的 loopback 音轨
  取出；在 SDP 中作为第二条 audio m-line（指向 `system_audio`）。若 answer 只接受一条
  audio（另一条 `inactive`/缺失），按设置：默认仅保留麦克风；可选「混音」用
  `AudioContext` 把麦克风+系统音频混成一条轨（M4）。胶囊/设置明确显示系统音频是否在共享。
- **本地回读（M4 可选）**：回复/标签文本经 `speechSynthesis`（Windows SAPI 语音）朗读，
  受设置开关/音量控制；收到 `audio_clear`/`sent{event:'audio_clear'}` 立即 `cancel()`；
  不朗读整段屏幕文本，只朗读模型回复与短标签（对齐参考实现「只读标签/回复」原则）。

### 7.3 坐标与 DPI

- 采集视频分辨率与物理屏幕矩形：`liveDisplayInfo` 已返回 DIP bounds、`physicalBounds`、
  `scaleFactor`、`virtualBounds`。
- 模型/协议坐标到 `SendInput`：按捕获画面所在屏幕矩形的物理像素换算到虚拟桌面绝对坐标
  （`SendInput` 的 0–65535 归一化已在 `koffi-input.ts`）。
- 协议坐标到叠加层：按 `virtualBounds`（DIP）换算到叠加层局部 DIP；缩放/负坐标由统一
  函数处理，单测覆盖 100%/125%/150%/200% 与左右/上下副屏。
- 多显示器切换/拔插：监听 `display-added/removed/metrics-changed`（主进程推事件或下次
  `liveDisplayInfo` 对比），变化时 `epoch+1` 并重建采集。

### 7.4 性能指标与策略

- 屏幕采集 15 fps 默认可配 5–30；分辨率上限 1920×1080（主屏）/2560（多屏），编码码率
  2500 kbps 默认（可配）。
- 视频轨用 WebRTC 原生编码，避免主线程二次编码；`requestVideoFrameCallback` 只做轻量计数。
- 帧/命令走异步队列；掉帧策略：只保留最新帧，不排队积压。
- 胶囊状态更新节流 100ms；电平条只用 CSS transform 更新，避免 React/DOM 重排。
- 目标：采集到发送本地延迟 < 150ms；数据通道命令到执行开始 < 50ms（不含动作间隔）；
  30 分钟会话内存波动 < 50MB。

---

## 8. 命令执行与安全

### 8.1 命令全集

wire 类型归一化后映射到内部命令联合类型；括号内为字段（`x/y` 按坐标系，M1 核对）：

| 类别 | 命令 | 字段 | 执行 |
| --- | --- | --- | --- |
| 指针 | `click` / `double_click` / `right_click` / `middle_click` | `x, y, button?, count?`（或 `click` 带 `button/count`） | 移动到点 + 按下/抬起（可多击） |
| 指针 | `move` | `x, y` | 绝对移动（`MOUSEEVENTF_MOVE|ABSOLUTE|VIRTUALDESK`） |
| 指针 | `drag` | 起点 `x,y` → 终点 `toX,toY`（或 `x2,y2`），`button?`, `durationMs?` | 按下→分段移动→抬起（带间隔） |
| 指针 | `scroll` | `x, y, amount, axis?`（正负/档数） | `MOUSEEVENTF_WHEEL`（`H` 轴支持） |
| 键盘 | `type` / `text` | `text` | `KEYEVENTF_UNICODE` 逐 UTF-16 码元输入 |
| 键盘 | `key` / `hotkey` | `key`/`name`/`modifiers`/`combo` | 按下修饰键→按主键→逆序抬起；支持常见键名全集 |
| 键盘/指针 | `release` / `computer.release` | — | 释放所有 held 修饰键/鼠标键（清队列、`release_inputs`） |
| 时间 | `wait` / `sleep` | `ms`/`seconds`/`duration` | 夹取 0–2000ms（可配上限），可被停止打断 |
| 会话 | `stop` / `hangup`（`computer.stop`/`computer.hangup`） | — | 请求宿主/渲染层结束会话（见 §4.3） |
| 确认 | `confirm`（`computer.confirm`） | `title`/`detail`/`text` | 不执行实际操作：挂起等用户允许/拒绝 |
| 确认 | `confirm.cancel` | `target_command_id?`/`confirm_id?`/`command_id?` | 取消挂起确认 |
| 检查 | `inspect` | 视抓包（窗口/屏幕查询） | 只读返回前台窗口/显示信息（不点击不输入） |
| 绘制 | `ink` / `annotations.clear` 等 | 见 §5.7 | 交给叠加层，不经 koffi |
| 未知 | 其他 | — | failed + 日志，不执行 |

> wire 字段存在多种命名（如 `hotkey` 用 `name`，`wait` 用 `ms`/`seconds`）——统一在
> `commands.ts` 归一化，兼容别名；不认识的字段忽略，认不出的命令按 failed 处理。

### 8.2 koffi 输入实现

- 复用现有 `INPUT` 手写布局（x64 40B / ia32 28B）与 `SendInput`、Unicode 输入、虚拟桌面
  绝对坐标。
- 扩展键名表：字母/数字/符号、F1–F24、方向键、Home/End/PageUp/PageDown/Insert/Delete、
  Space/Enter/Tab/Esc/Backspace、CapsLock/NumLock/ScrollLock、PrintScreen/Pause/Apps、小键盘。
  组合键字符串解析（`ctrl+shift+s`、`alt+f4`）与修饰键规范化（ctrl/control、win/meta）。
- **挂起输入追踪**：`keydown`/`mousedown` 记录到 `held` 集合；`release`/停止/异常时对所有
  held 发 keyup/mouseup；`held_modifiers` 回执按当前集合输出（如 `["ctrl","shift"]`）。
- **安全边界**：Win 键保持禁止（或按策略确认）；文本长度上限 20k；坐标限虚拟桌面范围；
  动作间 `actionDelayMs` 可配；拖拽分段移动用时间片避免被目标程序丢事件。
- **前台读取**：`GetForegroundWindow`/`GetWindowTextW`/`QueryFullProcessImageNameW` 继续
  用于白名单；`inspect` 可附带屏幕/显示器信息。

### 8.3 安全判定（宿主）

每个命令/批次执行前经过：

1. **类型/字段校验**：非法 → failed，说明原因。
2. **禁用动作清单**（设置 `disabledActions`）：命中 → 拦截（双击/右键映射到 click 的同名
   规则沿用现有 `disabledNameOf`）。
3. **应用白名单**（设置 `allowedApps`）：非 `wait/sleep/release/stop/hangup/inspect` 的动作
   检查当前前台窗口进程名/标题；不匹配 → 拦下整批。
4. **敏感确认**：`computer.confirm` 显式要求确认一律挂起；模型显式 `sensitive` 或系统级
   热键（`alt+f4`、`ctrl+shift+esc`、`ctrl+alt+del` 等）在 `confirmSensitive=true` 时挂起。
5. **永久拒绝**：Win 键、密钥/凭据形状文本（复用 `classifyCommand`/`redact` 规则）、灾难性
   命令文本（关机/格式化/删除等）拒绝并写日志。
6. **安全事件**：服务端 `computer.safety.started` 期间收到的新批次：控制类命令放行、其余
   等待 `computer.safety.finished` 后处理或按服务端语义拒绝（默认拒绝并记日志，避免绕过
   服务端安全判定）。
7. **确认流程**：挂起确认带 token/TTL 60s；胶囊显示；允许 → 继续执行剩余命令；拒绝/超时 →
   剩余命令全部 failed（控制类除外）；记录审计 `confirm`。
8. **回退规划器**：沿用现有 `evaluateActions` 与 `classifyAction` 逻辑，动作模型映射到同一
   安全分段（保持现有测试通过）。

### 8.4 审计与日志

- 独立审计 `~/.dsc/audit/live-computer.jsonl` 追加记录：
  `ts, kind: session-start|session-connect|session-stop|command|confirm|safety|auth|error,
  sessionId, batchSeq, commandId, commands[], results[], detail?`；
  不记录原始帧/音频字节，token 脱敏。
- 模型可见 ⟺ 日志：关键事件通过 `ctx.session.current().appendNote('live-computer', ...)`
  落当前会话日志：
  - 会话开始/结束（模式、时长、认证来源）；
  - 用户文本输入（截断）与模型回复/字幕最终文本（截断）；
  - 命令批次摘要（类型/摘要/结果）与确认决议；
  - 安全拦截/错误。
  - 语音音频本身不转写入日志（服务端最终 transcript 事件才记文本，按抓包字段）。
- 日志截断（单条 ≤ 2000 字符，会话日志最多保留最近若干条）避免屏幕内容/隐私大量入日志；
  高敏输入（密码形状）不写原文。

---

## 9. 叠加层、胶囊与界面

### 9.1 侧栏入口

- 位置：`SIDEBAR_USER_ACTION_SLOT`（用户条右侧图标，order 10），保留 `IconActivity`。
- 行为：点击 = 开关（idle → start；active → stop；starting/stopping → 禁用）；不再
  `setShellPage`，不再注册 `shell.page`。`aria-pressed` 反映运行态；进行中显示 `.live`
  徽标点；tooltip 随状态变化（开始/停止实时看屏）。
- 错误 toast：原生桥不可用 / 插件未开 / 认证不可用且回退也不可用时用 `toastErr` 提示；
  插件未开时提示去插件中心打开。
- 移除：`LivePage`、页面样式相关常量与 `shell.page` 注册，以及仅页面用的 locale 键（保留
  `entry`/`entry.badge` 等）。

### 9.2 胶囊窗口（`desktop/electron/main/live-capsule.ts`）

**形态**：
- 圆角玻璃胶囊（深色半透明，跟随主题可选浅色），无边框透明窗口；默认主屏顶部居中
  （距顶 12px），可拖动（`-webkit-app-region: drag`，输入/按钮 `no-drag`），记住每台显示器
  的位置并钳制在可见区域内。
- 两种高度：
  - **折叠态**（约 460×44）：状态点 + 状态/最新回复一行（省略号）+ 单行输入框 + 麦克风图标 +
    停止按钮 + 展开箭头（确认时替换/叠加确认卡）。
  - **展开态**（约 520×360，可调）：头部状态/模式/账号提示；字幕/回复区（最近若干条，
    可滚动）；活动日志；上下文编辑（保存即发上下文更新）；开关行（系统音频、叠加层、回读、
    Planner/Hold）；确认卡；「打开设置」按钮。
- 状态点颜色：绿=看屏中/在线，蓝=说话/思考，黄=等待确认/安全检查/回退模式提示，红=错误，
  灰=连接中/未启动。
- 交互：
  - 输入框 Enter 提交：实时模式发 `input.text.append`（带 `submission_id`，等
    `input.accepted` 后恢复），回退模式触发一次 `liveStep`；Shift+Enter 换行可选。
  - 「看一眼」按钮：回退模式 `observe`；实时模式可发一条观察类文本（可配）。
  - 麦克风按钮：静音/取消静音；实时模式显示本地电平与 `voice_activity`；系统音频按钮同理。
  - 停止按钮：触发 controller.stop（与侧栏开关/快捷键等价）。
  - 确认卡：显示 reason/title/命令摘要（最多 5 条，超出折叠）+「允许 / 拒绝」+ 倒计时；
    快捷键 Y/N、Enter/Esc（仅胶囊聚焦且无输入焦点冲突时）。
  - 展开面板：可查看最近日志、编辑上下文、切换开关、打开设置分区；不提供「预览」画面
    （采集画面不上屏，减少暴露面；调试可在设置里开「本地预览窗口」可选）。
  - 焦点：`showInactive()` 启动不抢焦点；点输入框才聚焦；Esc Esc 在胶囊内触发急停（与
    参考实现一致，可选）；失焦不关闭，只有停止隐藏。
- 位置/尺寸持久化：`~/.dsc/live-capsule.json`（或桌面 state 文件新增字段），字段
  `{ displayId?, x, y, expanded, width? }`；显示器变化时重新钳制。
- 与主窗口渲染层的桥：专用 preload `desktop/electron/preload/live-capsule.ts` 暴露
  `window.liveCapsule = { onState(listener), action(action, payload?), ready(), version }`；
  主进程校验 action 白名单与载荷大小后转发给主窗口 `dsc:live-capsule-action` 事件；
  渲染层用 `native.on('live-capsule-action', ...)` 接收。

**胶囊状态载荷**（渲染层 `liveCapsule update` 推送，节流 100ms，≤ 64KB）：

```json
{
  "phase": "active",
  "mode": "realtime",
  "statusText": "正在看屏",
  "tone": "green",
  "reply": "已经帮你把设置改成深色",
  "transcript": [{ "role": "user|assistant|system", "text": "...", "at": 0 }],
  "log": [{ "role": "user|assistant|action|blocked|system", "text": "..." }],
  "input": { "placeholder": "...", "value": "", "disabled": false, "pending": false },
  "mic": { "muted": false, "level": 0.42, "speaking": true, "available": true },
  "systemAudio": { "on": false, "available": true },
  "overlay": { "on": true },
  "planner": { "hold": false, "label": "" },
  "confirm": { "token": "...", "title": "...", "reason": "...", "actions": ["点击 (100, 200)"], "expiresAt": 0 },
  "error": "",
  "locale": "zh",
  "expanded": false,
  "authNote": "回退模式：未登录 Codex" 
}
```

### 9.3 全屏叠加层（`desktop/electron/main/live-overlay.ts`）

- 保留现有：虚拟桌面全屏透明、`setIgnoreMouseEvents(true,{forward:true})`、
  `focusable:false`、`skipTaskbar`、`setAlwaysOnTop('screen-saver')`、WDA 排除采集、
  `Ctrl+Shift+F12` 急停只注册显示期间。
- 扩展绘制原语与状态：ink（带 tool/width/color）、box/rect/circle/line/arrow/text/label、
  顶部标签/安全横幅（`banner`）、清除；所有数值/颜色/文本长度服务端二次校验（防注入）。
- 坐标统一由渲染层换算为叠加层局部 DIP；多屏时叠加层窗口覆盖 `virtualBounds`。
- 叠加层显示/隐藏由 controller 统一控制；停止与崩溃时销毁（`disposeLiveOverlay`）。

### 9.4 确认、安全与字幕

- 确认卡片在胶囊内（不在整页）；同时叠加层可在目标区域画高亮框（若有）。
- 服务端安全事件在胶囊状态显示「安全检查中…」，`finished` 后按 `explanation` 显示一条
  短提示；安全期间的命令批次策略见 §8.3。
- 字幕/回复：实时模式展示服务端回复/转录（具体事件字段抓包核对；若服务端只发语音没有
  文本，则至少显示状态与本地回退字幕）；回退模式显示模型 `say` 与动作摘要。
- 本地回读（可选）：对回复/短标签用 `speechSynthesis` 朗读；`audio_clear` 取消。

### 9.5 原生桥扩展

`src/core/native-bridge.ts` 增加（白名单 + 实参规格校验）：

| 操作/事件 | 签名 | 说明 |
| --- | --- | --- |
| `liveOverlay`（扩展） | `[action: 'show'|'hide'|'clear'|'draw'|'banner', payload?]` | `draw` 接受 `{ops}`（≤512KB）；`banner` 传 `{text?, tone?, ttlMs?}`（≤4KB） |
| `liveCapsule`（新增） | `[action: 'show'|'hide'|'update', payload?]` | `update` 传 §9.2 状态 JSON（≤64KB）；返回 `{shown, bounds?}` |
| `liveDisplayInfo`（扩展） | `[]` | 增加 `capabilities: { loopbackAudio, h264 }` 与胶囊状态（可选） |
| 事件 `live-stop-requested` | `{}` | 保留：快捷键/胶囊急停 |
| 事件 `live-capsule-action`（新增） | `{ action, payload? }` | 胶囊动作（submit/observe/stop/confirm/reject/mic-toggle/system-audio-toggle/overlay-toggle/expand/settings/context/planner-hold）→ 主窗口渲染层 |

- `NATIVE_OPS`/`NATIVE_EVENTS`/`NATIVE_ARG_SPECS` 同步更新；`native-bridge.spec.ts` 与
  `scripts/ui-native-bridge-test.mjs` 的动作动词白名单已含 `live`，新增事件需加入白名单。
- 主进程 `NATIVE_HANDLERS` 增加 `liveCapsule` 分派；`mainWindow.on('closed')` / 应用退出时
  `disposeLiveOverlay()` 同时销毁胶囊与快捷键。

### 9.6 设置分区（`settingsSection: 'live-computer'`）

在现有分区上扩展字段（保存即时生效，读盘容错夹取）：

- 状态：插件状态、当前模式（实时/回退）、连接状态、认证来源/账号/到期、koffi 状态、急停快捷键。
- 模式与实时：`mode`（auto/realtime/fallback）、`endpoint`、`clientVersion`、
  `reasoningEffort`、`context`、`captureDisplay`（primary/all）、`videoFps`、`videoBitrateKbps`、
  `idleTimeoutSeconds`。
- 音频：`micEnabled`、`micDevice`、`systemAudio`、`readback`（开关）、`wakeWordEnabled` / `wakeWordPhrase` / `wakeWordAsr`（唤醒词，默认关闭；识别引擎 auto/local/qwen）。
- 本地离线 ASR（`@pneuma/local-asr`）：默认启用但不自动下载，设置 → 语音输入 → 本地语音识别里按需下载并校验模型（约 230 MiB 到 `~/.dsc/models/`）；voice 的 `local` 通道与 live-computer 的本地唤醒共用 `localAsr` 服务。
- 回退规划器：`provider`、`model`（现有）。
- 安全：`allowedApps`、`disabledActions`、`confirmSensitive`、`confirmTimeoutSeconds`、
  `actionDelayMs`、`maxSessionMinutes`、`auditEnabled`。
- 按钮：开始/停止会话、检查认证、登录/退出、测试叠加层、清空标注。
- 登录设备码流程的二维码/链接/输入框（M4）。

---

## 10. 回退规划器（DeepSeek）的定位

- 保留现有 `planner.ts`、`safety.ts`、`config.ts` 的端点解析（DeepSeek Flash 视觉 + 工具
  调用）与 `liveStep/liveConfirm` 宿主方法，作为 `mode=fallback` 的完整能力。
- 触发：
  - 用户在设置选 `fallback`；
  - `auto` 下认证不可用或实时连接立刻失败（可配置是否自动回退）；
  - 胶囊输入/「看一眼」在回退模式触发一次 `liveStep`（与现有行为一致）。
- 共用：胶囊状态（模式标签「回退」）、确认卡、安全策略、叠加层、审计/note、会话时长/停止；
  差异：无连续音频/服务端语音，只有回合制抓帧，胶囊不显示语音电平（或显示本地静音状态）。
- 实时模式下的 `liveStep` 仍可用于「只看一眼」本地快照/标注（可选，不发送给服务端）；默认
  不在实时会话中触发 DeepSeek，避免双模型并发。
- 后续若接入其它实时 provider（非 Codex），实现同一 `RealtimeModelProvider` 接口注册即可。

---

## 11. 契约与宿主方法清单

### 11.1 契约新增/扩展（`src/contract/live.ts`）

- `LiveMode = 'auto' | 'realtime' | 'fallback'`
- `LivePhase = 'idle' | 'starting' | 'active' | 'awaiting_confirm' | 'stopping' | 'error'`
- `LiveAuthStatus` / `LiveAuthSource` / `LiveLoginStart`
- `LiveRealtimeSessionSpec`（`context`, `reasoningEffort`, `display`, `audio`, `capabilities`）
- `LiveRealtimeConnectInput { offerSdp, session }` / `LiveRealtimeConnectResult { ok, answerSdp?, sessionId?, problem? }`
- `LiveSkydiveEvent`（下行事件联合，宽松对象 + `type` 字段）
- `LiveCommandUpdate { op, batchSeq, commandId, command }`
- `LiveCommand`（归一化后的联合类型，覆盖 §8.1）
- `LiveCommandBatchInput { batchSeq, commands, frame: { epoch, revision, capturedAt }, screen, modifiers }`
- `LiveCommandResult { commandId, timestampUs, status, code? }`
- `LiveCommandOutcome { results, blocked?, pendingConfirm?, safety? }`
- `LivePendingConfirm` 扩展 `title`, `commandIds`, `expiresAt`
- `LiveTranscriptEntry { role, text, final, at }`
- `LiveStatusView` 扩展：`phase`, `mode`, `connection: 'disconnected'|'connecting'|'connected'|'reconnecting'`, `auth`, `audio: { micAvailable, micMuted, systemAudio, level }`, `sessionId`, `provider`, `model`, `planner`, `configured`, `problem?`, `allowlist`, `disabledActions`, `actionsExecuted`, `pendingConfirm`, `koffi`, `auditEnabled`, `expiresAt`, `lastError?`
- `LiveSurface` 扩展同步状态（侧栏/诊断读）。

### 11.2 宿主/界面方法（`INVOKABLE_METHODS` + `UI_METHODS` + `UI_ARG_SPECS`）

| 方法 | 入参 | 返回 | 说明 |
| --- | --- | --- | --- |
| `liveStart`（扩展） | `LiveStartInput?`（可带 mode/context） | `LiveStatusView` | 建会话台账、写审计/note |
| `liveStop` | — | `LiveStatusView` | 收会话（幂等） |
| `liveStatus` | — | `LiveStatusView` | 状态/认证/音视频能力 |
| `liveStep`（保留） | `LiveStepInput` | `LiveStepResult` | 回退规划器一步 |
| `liveConfirm`（保留） | `LiveConfirmInput` | `LiveStepResult` | 回退确认 |
| `liveRealtimeConnect`（新） | `LiveRealtimeConnectInput`（json ≤ 1MB） | `LiveRealtimeConnectResult` | 宿主带凭据 POST 信令 |
| `liveRealtimeClose`（新） | `{ reason?: string }?` | `LiveStatusView` | 断开记录/审计 |
| `liveCommandBatch`（新） | `LiveCommandBatchInput`（json ≤ 256KB） | `LiveCommandOutcome` | 安全判定/koffi 执行/审计 |
| `liveConfirmAction`（新） | `{ token, approve, reason? }` | `LiveCommandOutcome` | 确认/拒绝挂起批次 |
| `liveCancelConfirm`（新） | `{ token? / commandIds? }` | `LiveCommandOutcome` | 取消挂起确认（`confirm.cancel`） |
| `liveTranscript`（新） | `LiveTranscriptEntry` | `{ ok: boolean }` | 记录字幕/输入/回复到日志（模型可见⟺日志） |
| `liveAuthStatus`（新） | — | `LiveAuthStatus` | 认证状态（不含 token） |
| `liveAuthLogin`（新，M4） | `{ mode?: 'device'|'browser' }?` | `LiveLoginStart` | 发起登录 |
| `liveAuthPoll`（新，M4） | — | `LiveAuthStatus` | 轮询/刷新令牌 |
| `liveAuthLogout`（新，M4） | — | `LiveAuthStatus` | 清除本插件凭据 |

- 参数规格：`liveRealtimeConnect` 1MB JSON、`liveCommandBatch` 256KB JSON、其余参照现有
  上限；全部加入 `INVOKABLE_METHODS`、`UI_METHODS`、`UI_ARG_SPECS`；运行时适配层
  `src/packages/runtime/index.ts` 转发并在插件缺失时返回占位状态（保持现有口径）。
- 事件：新增 cordis 事件或复用 `dsc/notice`；`ui-live` 通过 `useHostChannel`/SSE 或现有
  `surfaces` 快照获取状态；胶囊动作走原生事件不进 service API。

### 11.3 原生桥表

见 §9.5。所有新增 op/event 进 `NATIVE_OPS`/`NATIVE_EVENTS`/`NATIVE_ARG_SPECS`；
`desktop/electron/main/index.ts` 的 `NATIVE_HANDLERS` 检查类型覆盖。

---

## 12. 文件级改动清单

### 12.1 契约 / 内核白名单 / 运行时适配

| 文件 | 动作 | 内容 |
| --- | --- | --- |
| `src/contract/live.ts` | 改 | 扩展 §11.1 类型；保留旧类型兼容 |
| `src/contract/runtime.ts` | 改 | 导入新类型；`DscRuntime` 新方法签名；`RuntimeSurfaces` 更新 |
| `src/services/types.ts` | 改 | `LiveComputerService` 新方法；`Context.liveComputer` 类型 |
| `src/core/host-methods.ts` | 改 | `INVOKABLE_METHODS` 加入新方法 |
| `src/core/ui-methods.ts` | 改 | `UI_METHODS` + `UI_ARG_SPECS` 新方法/上限 |
| `src/core/native-bridge.ts` | 改 | `liveCapsule` op、`liveOverlay` 扩展、`live-capsule-action` 事件、参数规格 |
| `src/core/native-bridge.spec.ts` | 改 | 新 op/事件/校验用例；动词白名单 |
| `src/packages/runtime/index.ts` | 改 | 转发新方法；插件缺失占位状态 |

### 12.2 宿主插件 `src/packages/live-computer/`

| 文件 | 动作 | 内容 |
| --- | --- | --- |
| `index.ts` | 改 | 注册新服务方法、surface、设置、清理逻辑 |
| `config.ts` | 改 | 新配置字段与夹取/默认值 |
| `settings.ts` | 改 | 设置分区字段/按钮/认证状态 |
| `auth.ts` | 新 | 凭据解析/刷新/登录（env/credentials/自存/codex 文件/app-server）、脱敏 |
| `realtime.ts` | 新 | 会话台账、信令 POST（fetch）、确认队列、安全事件、审计/note |
| `commands.ts` | 新 | wire 命令归一化/字段校验/风险分级/结果构造/fixture 解析 |
| `safety.ts` | 改 | 扩展命令安全分类、白名单/禁用/敏感/危险文本、审计描述 |
| `koffi-input.ts` | 改 | 全量按键表、组合键、拖拽、滚轮轴、held 输入与 release、inspect、动作间隔 |
| `planner.ts` | 保留/小改 | 回退规划器与注册表；必要时适配新 `LiveAction` |
| `locale/ui.zh.json` / `ui.en.json` | 改 | 新设置/错误/状态文案 |
| `tests/*.test.mjs` / `*.spec.ts` | 改/新 | auth、commands、realtime wiring（假 fetch）、safety、koffi 夹具 |
| `README.md` | 改 | Model Experience / Known Limitations 更新 |

### 12.3 界面插件 `src/packages/ui-live/`

| 文件 | 动作 | 内容 |
| --- | --- | --- |
| `ui/ui.tsx` | 改（大幅精简） | 只保留插件 apply、侧栏开关、原生事件监听；删除 `LivePage` 与 `shell.page` 注册 |
| `ui/controller.ts` | 改 | 新状态机、模式、胶囊状态发布（节流）、确认、日志/字幕、会话收尾 |
| `ui/capture.ts` | 改 | 视频轨直送、主屏/多屏（M4）、JPEG 快照、帧 epoch/revision、能力探测 |
| `ui/audio.ts` | 新 | 麦克风/系统音频/电平/VAD/静音/TTS 回读 |
| `ui/realtime.ts` | 新 | RTCPeerConnection、SDP 流程、数据通道编解码、事件队列、连接监控 |
| `ui/protocol.ts` | 改 | wire 类型/校验、命令/ink 归一化、坐标/DPI 换算、胶囊 reducer |
| `ui/i18n.ts` / `locale/*` | 改 | 删除页面专用键，增加胶囊/状态/错误/设置键（中英对齐） |
| `tests/*` | 改/新 | protocol/状态机/reducer/文案测试 |
| `README.md` / `package.json` description | 改 | 去掉「实时控制页」描述；入口与限制说明 |

### 12.4 桌面端 `desktop/electron/`

| 文件 | 动作 | 内容 |
| --- | --- | --- |
| `main/live-window.ts` | 新 | 排除采集（WDA）、窗口通用选项、位置持久化/钳制 |
| `main/live-capsule.ts` | 新 | 胶囊 BrowserWindow、HTML/CSS/JS、preload 加载、状态更新、展开/确认/拖动、动作转发 |
| `preload/live-capsule.ts` | 新 | contextBridge `window.liveCapsule`（onState/action/ready） |
| `main/live-overlay.ts` | 改 | 复用 live-window；扩展 draw/banner/清除；与胶囊生命周期协调 |
| `main/index.ts` | 改 | `liveCapsule` handler、`live-capsule-action` 转发、`media`/loopback 权限、displayMedia handler（主屏/多屏/系统音频）、快捷键、退出清理 |
| `preload/index.ts` | 小改 | 原生事件通过 NATIVE_EVENT_SET 自动白名单；无需新增方法（除非调整类型） |
| `desktop/shots/live-capsule-*.mjs` | 新 | CDP 实拍胶囊/叠加层/开关（临时 HOME） |

### 12.5 门禁、基线、文档

| 文件 | 动作 | 内容 |
| --- | --- | --- |
| `scripts/ui-native-bridge-test.mjs` | 改 | 新 op/事件名、参数校验断言 |
| `scripts/ui-sidebar-footer-test.mjs` | 改 | 入口按钮不再要求切页，断言开关/状态类 |
| `scripts/ui-mobile-shell-test.mjs` / `scripts/ui-sidebar-order-test.mjs` | 改 | 入口与 locale 变更同步 |
| `scripts/ui-skills-market-test.mjs` | 改 | 契约变更允许清单加入 `src/contract/live.ts`（已加）与新增方法（若必要） |
| `scripts/law/manual-confirm.json` | 改 | 动态 invoke 登记行号随改动同步 |
| `scripts/ui-sweep.mjs` / `ui-settings-nav-test.mjs` | 改 | 设置路径/导航若有变化同步 |
| `docs/baseline/0.9.0/inventory.json` | 改 | `ui-live` 描述/界面单元变化同步 |
| `README.md` / 包 README | 改 | 功能说明、默认关列表、已知限制（Windows/认证/协议风险/WGC 自动化限制） |
| 新探针 `scripts/ui-live-*.mjs` | 新 | 胶囊/协议/状态机按需要登记（自动进门禁） |

---

## 13. 配置与设置（最终源 `live-computer`）

| 字段 | 默认 | 取值 | 说明 |
| --- | --- | --- | --- |
| `mode` | `auto` | auto/realtime/fallback | auto：可用实时走实时，否则回退 |
| `endpoint` | `https://chatgpt.com/realtime/sd` | URL | 仅 https；测试可显式 localhost |
| `clientVersion` | 抓包/参考值 | string | `oai-client-version` 请求头 |
| `reasoningEffort` | `medium` | low/medium/high | `computer.reasoning_effort` |
| `authSource` | `auto` | auto/env/file/codex-file/app-server | 凭据来源偏好 |
| `context` | `''` | ≤8k 字符 | 会话上下文；变更时发 `input.text.append` 更新 |
| `captureDisplay` | `primary` | primary/all | 采集主屏或全部显示器 |
| `videoFps` | `15` | 5–30 | 采集与编码帧率 |
| `videoBitrateKbps` | `2500` | 500–8000 | 实时视频码率 |
| `micEnabled` | `true` | bool | 启动时开麦 |
| `micDevice` | `''` | 设备名 | 空=系统默认；按名称选 |
| `systemAudio` | `false` | bool | Windows loopback 系统音频第二条轨 |
| `readback` | `false` | bool | 本地 TTS 朗读回复/标签（M4） |
| `idleTimeoutSeconds` | `120` | 0–3600（0=关） | 无活动自动断开 |
| `confirmTimeoutSeconds` | `60` | 10–300 | 敏感确认超时 |
| `frameFreshnessMs` | `1500` | 200–10000 | 画面帧新鲜度窗口；过期帧上的指针/键盘动作与 `annotations.clear` 被拒 |
| `wakeWordEnabled` | `false` | bool | 唤醒词监听（默认关）：空闲时本地 VAD 分段 + 按 `wakeWordAsr` 选本地/Qwen 识别口令 |
| `wakeWordPhrase` | `hey skydive` | ≤80 字符 | 唤醒词口令；忽略大小写/空格/标点，默认兼容常见中文前导词；可自定义（如「小屏小屏」），保存后正在监听的会话自动重启并使用新口令 |
| `wakeWordAsr` | `auto` | `auto`/`local`/`qwen` | 唤醒识别引擎：auto=本地模型就绪优先本地否则 Qwen；local=仅离线 SenseVoice；qwen=仅实时转写 |
| `local-asr.modelDirectory` / `vadModelPath` | 空 | 绝对路径 | 可在语音输入页的本地语音识别面板编辑（留空恢复默认）；已有文件直接使用并跳过哈希校验，缺文件时下载到该位置；默认 `~/.dsc/models/` |
| `allowedApps` | `''` | 逗号分隔进程/标题 | 空=不限；沿用现有 |
| `disabledActions` | `''` | 逗号分隔动作 | 沿用现有 |
| `confirmSensitive` | `true` | bool | 敏感动作/显式敏感需确认 |
| `actionDelayMs` | `120` | 0–2000 | 动作间隔 |
| `maxSessionMinutes` | `30` | 1–240 | 会话时长上限 |
| `auditEnabled` | `true` | bool | 写 `~/.dsc/audit/live-computer.jsonl` |
| `provider` / `model` | 空 / `deepseek-flash` | 现有 | 回退规划器端点（auto） |

凭据名：`DSC_SKYDIVE_ACCESS_TOKEN`（env）、`SKYDIVE_ACCESS_TOKEN`（credentials.yaml）、
`~/.dsc/skydive/auth.json`、`DEEPSEEK_API_KEY`（回退）。

---

## 14. 实施分期与验收

> 每期结束跑完整门禁：`pnpm run build`、`pnpm run typecheck:spec`、`pnpm -C ui-shell run build`、
> `pnpm -C ui-shell run typecheck`、`pnpm --dir desktop typecheck`、`pnpm run check:plugin`、
> `pnpm run check:ui`、`pnpm run law`、`pnpm run check:style`、`npx vitest run --project ui`。
> 涉及界面实拍时在临时 HOME 下起 Electron（`--no-sandbox`，TMP 重定向）用 CDP 验证。

### M0 形态重构：去整页 + 胶囊 + 开关（回退模式跑通）

**改动**：§12.4 的 `live-window.ts`/`live-capsule.ts`/`preload/live-capsule.ts`；`liveCapsule`
桥与 `live-capsule-action`；`ui-live` 删除整页、按钮变开关、controller 发布胶囊状态、胶囊
输入/看一眼/确认/停止驱动现有 `liveStep/liveConfirm`；设置分区保留；locale 清理。

**出口条件**：
- 侧栏点击开始/停止，不再切页；无 `shell.page` 注册。
- 胶囊出现在主屏顶部，可拖动/展开；输入指令走回退规划，模型 `say`/动作摘要/确认卡在胶囊
  显示；允许/拒绝生效；标注出现在叠加层；`Ctrl+Shift+F12`/胶囊停止可收尾，叠加层与胶囊
  销毁，采集停止。
- 插件未开/无原生桥/未配规划器时给出可读 toast/胶囊错误。

**验证**：新探针/单测 + CDP smoke（假规划端点）；`check:ui` 57+ 通过；law/manual-confirm 同步。

### M1 实时链路：认证 + 信令 + WebRTC + 数据通道

**改动**：`auth.ts`（读 env/credentials/codex 文件/app-server；刷新）、`realtime.ts` 宿主信令
与台账、新 host 方法、`ui/realtime.ts`、`capture.ts` 视频轨、`audio.ts` 麦克风、胶囊
listening/thinking 状态、`input.text.append`、`session.created/closed`、日志/审计、停止清理。

**出口条件**：
- 有 Codex 凭据时可连上 `/realtime/sd`，视频（H.264 优先）与麦克风（Opus）持续上行，
  数据通道 `SkydiveEvents/1` 打开并收到 `session.created`；胶囊显示实时状态。
- 胶囊输入文字成功发送 `input.text.append` 并收到 `input.accepted`；停止/挂断/断线正确收尾。
- 凭据缺失/过期/网络失败给出中文可操作错误；`auto` 可自动回退到 M0 回退模式。
- 假 fetch 信令服务测试（offer→answer 流程、请求头、错误映射、token 不泄露）。

**验证**：host/UI 单测 + fixture 回放；真账号在交互式桌面手工验证（记录结果）。

### M2 命令全量 + 安全 + 确认

**改动**：`commands.ts` 全量归一化、`koffi-input.ts` 扩展与 held 输入、`liveCommandBatch`/
`liveConfirmAction`/`liveCancelConfirm`、`computer.command.results`、批次/新鲜度/确认队列、
`computer.safety.*` 处理、胶囊确认卡、审计/note/transcript。

**出口条件**：
- 回放 `computer.commands` 批次（begin/delta/ready）可执行 click/double_click/right_click/
  move/drag/scroll/type/hotkey/key/wait/inspect/stop/hangup/release；`computer.command.results`
  含正确 `command_id/timestamp/status/code/held_modifiers`。
- `computer.confirm` 在胶囊显示并阻塞批次；允许继续、拒绝/超时/取消后剩余命令 failed；
  `release` 与停止释放所有挂起键鼠；白名单/禁用动作/危险文本/密钥拦截生效；审计与 note
  记录完整；过期命令不执行。
- koffi 单测夹具覆盖新命令与按键表；宿主 wiring 测试用假输入面验证顺序与结果。

**验证**：单测 + 假传输回放；实机执行最小动作集（在记事本/计算器上）确认坐标/中文输入。

### M3 标注/墨迹协议 + 叠加层完善

**改动**：`realtime.ts` 支持绘制类命令与 `annotations.clear/clear_overlay/computer.label.updated`；
overlay 渲染原语扩展（ink 流式、tool/width/color、文本、banner）；清除新鲜度；多屏/DPI
映射函数与单测；叠加层排除采集验证。

**出口条件**：
- fixture 回放流式 ink 与各类标注正确绘制/累积/清除；过期 `annotations.clear` 被忽略；
  label/安全横幅显示；`clear_overlay` 清空。
- 100%/125%/150% DPI 与负坐标多屏换算单测通过；CDP 截图确认叠加层在应用上方且点击穿透、
  WDA 排除采集状态为 true。

**验证**：协议 fixture 单测 + CDP 实拍（临时 HOME）。

### M4 音频与体验：系统音频、多屏、上下文、回读、设置

**改动**：系统音频 loopback 第二轨与 SDP 方向回退/混音；`captureDisplay=all` 合成采集；
上下文编辑与更新协议；`planner_setting`/`submit_text`/Planner Hold 展示；TTS 回读；
`audio_clear` 取消；空闲/时长超时；设备码/浏览器登录 UI；快捷键与位置持久化完善；设置
分区补全。

**出口条件**：
- 开启系统音频时 answer 接受则两条 Opus 轨发送；拒绝时按策略回退且胶囊提示；loopback 不可用
  时设置禁用并说明。
- 多屏捕获/坐标映射正常；上下文修改发 `input.text.append` 并被日志记录；回读可开关且
  `audio_clear` 立即停止；空闲超时/时长上限/退出清理都走统一收尾。

**验证**：宿主/界面单测与假端点；交互式桌面手工验证系统音频/多屏/回读（本仓库自动化环境
WGC 可能 `E_ACCESSDENIED`，需在用户真实桌面确认）。

### M5 打磨、全量回归与可选增强

**改动**：性能调优（fps/内存/状态节流）、错误文案与空态、无障碍（胶囊焦点/标签）、崩溃
清理、文档/README/基线/门禁同步；可选本地回读、唤醒词与选装本地离线 ASR 已实现（唤醒词默认关闭，见第四、五轮）。

**出口条件**：
- 全部门禁全绿（PASS/FAIL 数 + 退出码自证）；完整 CDP smoke（临时 HOME）覆盖开关、胶囊、
  确认、停止、叠加层、空/错状态。
- 用户实机验收清单（§15.2）通过并记录已知限制（Windows-only、逆向协议、账号风险、WGC
  自动化限制）。

---

## 15. 测试与验证计划

### 15.1 自动化

1. **Vitest 单测（`--project ui` 与内核 spec）**
   - `ui/protocol.spec.ts`：wire 事件解析、命令归一化（前缀/别名/非法字段）、坐标/DPI
     换算、胶囊 reducer、状态文案。
   - `live-computer` spec：auth 优先级/刷新/脱敏；commands 校验与安全分级；批处理/确认/
     新鲜度；koffi 按键表与 held 输入（用假 bindings）；realtime 信令请求（假 fetch）。
   - `native-bridge.spec.ts`：新 op/事件、参数大小/枚举/合法性。
2. **包级与探针（`*.test.mjs`）**
   - `ui-live/tests/ui-live.test.mjs`：manifest/README/locale 两段与键对齐（新增英文无汉字）。
   - `live-computer/tests/plugin-wiring.test.mjs`：假宿主上下文 + 假 HTTP 端点验证 start/step/
     confirm/stop、审计/note、帧删除；新增 realtime 命令批次 wiring。
   - `scripts/ui-sidebar-footer-test.mjs` / `ui-mobile-shell-test.mjs` / `ui-sidebar-order-test.mjs`：
     入口按钮、用户条结构、类名/文案。
   - 新增 `scripts/ui-live-capsule-test.mjs`（或同类）：检查胶囊桥/op/事件契约、去除
     `shell.page` 的断言、开关行为源码判据；自动进门禁。
   - `scripts/ui-native-bridge-test.mjs` / `src/core/native-bridge.spec.ts` 白名单同步。
3. **CDP 桌面 smoke（临时 HOME、`--no-sandbox`、TMP 重定向）**
   - 启动 fallback 会话（本地假规划端点）：胶囊出现/展开/输入/确认/停止、叠加层绘制/
     清空、无整页、侧栏开关状态、窄栏/设置入口仍正常。
   - 可注入假实时传输（或 mock controller 状态）验证胶囊状态机；真实 WebRTC 联调用手工。
4. **门禁**：每期跑 §14 开头列出的全量命令，记录退出码与 PASS/FAIL 数；`law` 同步
   `scripts/law/manual-confirm.json`；`docs-check` 对新文档检查。

### 15.2 实机验收清单（交互式 Windows 桌面，不能靠 CI 替代）

- [ ] 首次开始弹出/放行屏幕采集与麦克风；胶囊置顶但不抢焦点；可拖动/记忆位置。
- [ ] 胶囊与叠加层不出现在采集画面里（截屏/回看模型画面确认，WDA 生效）。
- [ ] 实时会话：能连续看到屏幕视频流与音频（服务端有响应/字幕）；用户说话可打断。
- [ ] 文字输入：胶囊回车发送，服务端接受，回复/字幕显示；输入中状态恢复。
- [ ] 动作全集：在记事本/计算器/浏览器上验证点击、双击、右键、拖拽、滚轮、中文输入、
      组合键、等待、释放挂起键、停止/挂断。
- [ ] 确认：`computer.confirm`/敏感动作在胶囊显示，允许执行、拒绝跳过、超时/取消生效。
- [ ] 标注：流式墨迹/框/箭头/文字/清除/标签/安全横幅叠加在所有应用之上且可点击穿透。
- [ ] 多屏 + 125%/150% DPI：坐标命中正确、叠加层标注位置正确。
- [ ] 系统音频（若开启）：loopback 采集可用；不可用时明确提示。
- [ ] 停止：侧栏开关/胶囊/快捷键/服务端 hangup 均能清理窗口、采集、音频、挂起输入。
- [ ] 回退模式：断网/无实时凭据时自动或手动回退，胶囊标回退且 DeepSeek 规划可用。
- [ ] 异常：断线、错误凭据、插件停用、应用关闭后无残留窗口/快捷键/进程。

### 15.3 抓包/联调核对清单（M1 前必须完成）

逆向所得以下点需用真实账号/参考实现流量或抓包确认，确认前适配器按可配置/兼容策略实现：

1. 数据通道 label/protocol 与创建方式（`pc.createDataChannel` 参数、是否预协商 id 0）。
2. `session` 对象 `platform` 取值、`context`/`input` 是否可省略、`oai-client-version` 取值。
3. `session.created` / `session.closed` 载荷与错误 reason 约定。
4. `computer.commands` 精确字段：指令类型是否带 `computer.` 前缀、坐标字段命名与坐标系
   （物理像素/逻辑点/捕获画面像素）、`ingress` 语义与帧新鲜度匹配方式、`batch_seq` 作用域。
5. 命令全集与字段（双击/右键/拖拽/滚动/按键/释放/检查/确认/取消的具体字段名）。
6. 确认回路：`computer.confirm` 的结果回执与 `confirm_response` 方向/含义；拒绝后批次行为。
7. 标注/墨迹 wire 结构：`ink` 字段（tool/text/points/color/width）、流式更新方式、
   `annotations.clear { ingress }` 的新鲜度判定。
8. 语音/字幕：服务端是否推送 transcript/reply 文本事件及其类型名（决定胶囊字幕来源）。
9. 认证端点与请求头是否随时间变化；refresh 端点与 `codex app-server` 方法名。

---

## 16. 风险、合规与回滚

| 风险 | 影响 | 缓解 |
| --- | --- | --- |
| 逆向协议变动/抓包字段与假设不符 | 实时模式连不上或事件被忽略 | 常量化适配层、未知事件容错、fixture 回归、M1 前抓包核对；保留 DeepSeek 回退 |
| 使用未公开端点/账号 ToS 风险 | 账号被限制/功能不可用 | 只用用户本人凭据；设置页与 README 明示非官方协议与风险；不做绕过；默认可切回退 |
| token 泄露 | 账号安全 | token 只在宿主；HTTPS 禁止重定向；日志脱敏；自存文件 0600；不写审计/错误 |
| Electron 无 H.264/Opus 或 loopback 不可用 | 实时媒体失败 | 能力探测 + VP8/VP9 回退；loopback 开关禁用提示；M1 实机验证 |
| WGC 在受保护/自动化环境 `E_ACCESSDENIED` | 无法采集（CI 常见） | 中文提示与排查指引；实机验收；不把 CI 当采集证据 |
| DPI/多屏坐标错位 | 点击/标注偏移 | 统一换算函数 + 单测矩阵 + 实机清单 |
| 模型被屏幕内容/提示注入诱导危险操作 | 安全风险 | 命令白名单化（不执行 shell）、确认、白名单/禁用、密钥/危险文本拦截、安全事件期间禁用 |
| 胶囊/叠加层自身被采集 | 反馈环/隐私 | 双窗口均 WDA 排除采集并验证 |
| 实时模式常驻打开麦克风/屏幕 | 隐私顾虑 | 胶囊始终可见、系统托盘/快捷键可停；会话时长/空闲上限；设置可关系统音频/回读 |
| 改动触及白名单/门禁连锁 | 门禁红 | 按 §12.5 同批更新测试、law 行号、inventory；每期全量门禁 |

**回滚**：所有新方法/事件/界面均在 `live-computer` 与 `ui-live` 插件内；插件默认关闭（保持
现状 `disabled: true`），停用即热卸载（采集/音频/连接/窗口/快捷键全部在 dispose 收尾）。
若实时模式出问题，用户可切 `mode: fallback` 回到已验证的 DeepSeek 回合制。

**合规边界**：Skydive 协议与端点为 OpenAI 未公开接口，第三方客户端研究存在违反服务条款
与账号风险；本实现仅面向用户自己的账号，不做账号共享/绕过付费；文档与设置页明确提示，
不默认自动开启；用户可完全使用回退模式离线/本地规划。

---

## 17. 待拍板事项

| # | 事项 | 推荐 | 理由 |
| --- | --- | --- | --- |
| 1 | 实时模式默认开关 | `mode: auto`（有 Codex 凭据试实时，失败回退） | 开箱可用；无凭据/无网络不阻塞 |
| 2 | 默认采集范围 | 主屏；设置提供「全部显示器」 | 对齐 Skydive 的简单体验；多屏作为完整能力保留 |
| 3 | 系统音频默认 | 关 | 隐私与兼容性（loopback 依赖 Windows/Electron 支持） |
| 4 | 登录方式 | M1 读系统凭据；M4 补设备码登录（浏览器 PKCE 可选） | 先用用户已有 Codex 登录；设备码在 Windows 最稳 |
| 5 | 本地回读/唤醒词 | 回读 M4 可选（已实现）；唤醒词已作为默认关闭的可选实现（本地 VAD + 可选本地离线 ASR / Qwen 实时转写） | 非官方 Skydive 核心；默认关闭不影响开箱体验 |
| 6 | 协议不确定点处理 | 先做 M1 抓包核对再冻结适配器 | 避免按错误字段写完返工 |
| 7 | 回退模式是否自动在实时失败时接管 | 是（`auto` 下连接失败提示后可一键/自动回退） | 体验不中断，且不隐瞒实时失败原因 |

---

## 附录 A：核心事件/命令速查

**下发给渲染层的 `computer.commands` 处理顺序**：
`begin`（骨架入表）→ `delta`（合并字段/增量墨迹预览）→ `ready`（按 `batch_seq` 交给宿主
`liveCommandBatch`）→ 宿主返回 `LiveCommandOutcome` → 渲染层序列化
`computer.command.results` 发回服务端。

**确认时序**：

```
服务端 computer.commands(ready: [computer.confirm])
  → 渲染层 liveCommandBatch
  → 宿主挂起确认，返回 pendingConfirm
  → 胶囊确认卡（允许/拒绝/超时/取消）
  → 渲染层 liveConfirmAction / liveCancelConfirm
  → 宿主执行/拒绝剩余命令，返回 results
  → 渲染层 computer.command.results
```

**停止清理顺序**：停止输入定时器 → 取消确认 → 释放 held 键鼠 → 停音频/采集 → 关 peer/dc →
`liveOverlay clear/hide` + `liveCapsule hide` → `liveRealtimeClose` + `liveStop` → `idle`。
