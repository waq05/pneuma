# live-computer（实时看屏操作）

一句话：live-computer 让模型连续看桌面、在其它应用上方画标注，并用 koffi 直接点鼠标、敲键盘；实时链路首选阿里云百炼 `qwen3.8-omni-flash-realtime`（可自由更换同系列模型），没有实时凭据时回退 DeepSeek Flash 视觉 + 工具调用。

## Model Experience（模型体验）

- **实时模式（Provider 适配器，默认 `auto` → `qwen`）**：宿主用 `DASHSCOPE_API_KEY` 连阿里云百炼 Qwen-Omni-Realtime WebSocket；界面每秒送一张主屏（或全部显示器合成）JPEG（≤190KB，720P/1fps），并持续送麦克风 PCM16 16k 音频（可选混入 Windows 系统音频 loopback）；模型输出文本/24k PCM 语音，并通过 `live_computer` Function Calling 下发 `say` / `annotations`（归一化 0–1000）/ `actions`。切换模型只改设置里的 `realtimeModel`（如 `qwen3.8-omni-flash-realtime` / `qwen3.5-omni-flash-realtime`），换厂商只需加适配器。
- **完整动作集**：`click` / `double_click` / `right_click` / `middle_click` / `move` / `drag`（可选 `durationMs`）/ `scroll`（`axis=vertical|horizontal`）/ `type` / `key` / `hotkey` / `wait`（可被停止打断）/ `release`（释放挂起键鼠）/ `inspect`（只读前台窗口）/ `stop` / `hangup`（结束会话）。兼容 `computer.` 前缀、`text`→`type`、`sleep`→`wait`、`x2/y2`、`modifiers`+`key`、`seconds` 等别名写法。
- **会话体验**：`realtimeInstructions` 与 `context`（会话上下文）进系统提示词；运行中修改上下文会经 `liveSetContext` 保存并追加 `[Updated session context …]` 消息；支持空闲超时（`idleTimeoutSeconds`，0=关）、会话时长上限、敏感确认超时（`confirmTimeoutSeconds`）、帧新鲜度窗口（`frameFreshnessMs`，默认 1500ms）、连接超时（15s）以及停止/超时时的挂起键鼠释放。Qwen 的 `speech_started/stopped` 与助手音频起止同时归一成 `voice-activity` 事件（`active/source`）；模型可在工具调用里用 `hold` / `directive` 请求 Planner Hold 与顶部短提示（`planner-setting` 事件），宿主也支持本地开关。
- **确认与标注**：模型可用 `confirm:{title,detail}` 或动作 `{type:"confirm",...}` 显式要求确认，批准后才执行 actions；`label` 在叠加层顶部显示短标签，`clearAnnotations` 清空已有标注（可传 `{ingress}` 或顶层 `ingress` 绑定画面帧，过期则忽略清层）；函数参数流式到达时会通过 `annotations-preview` 提前预览已闭合标注与墨迹点列（最终结果仍以完整参数解析为准）；被拦截的动作会推 `safety` 事件显示安全横幅。
- **画面新鲜度与物理打断**：界面每帧带上 `{epoch, revision, capturedAt}`，宿主保留最近帧索引；指针/键盘类动作（click/move/drag/scroll/type/key/hotkey）依据的画面帧超过 `frameFreshnessMs` 就拒绝执行，`release/inspect/stop/hangup` 始终放行；`ingress` 支持 `epoch:revision`、帧号或时间戳毫秒。模型执行动作期间通过 `GetAsyncKeyState` 轮询（60ms）检测用户物理键鼠，忽略基线已按住的键与模型自己注入的键/拖拽鼠标键；一旦检测到用户接管，中止当前动作、释放挂起输入并自动进入 Planner Hold。
- **Planner Hold**：胶囊展开面板、宿主 `liveSetPlannerHold` 与模型工具参数 `hold` 都能切换；开启期间模型的新动作不执行（release/inspect/stop/hangup 控制类仍放行），并广播 `planner-setting` 更新界面状态与横幅；`directive` 通过同一事件在顶部横幅显示短提示。
- **唤醒词（默认关闭）**：设置 `wakeWordEnabled` / `wakeWordPhrase`（默认 `hey skydive`）/ `wakeWordAsr`（`auto` 默认 / `local` / `qwen`）。开启后空闲时界面本地 VAD 只在检测到人声时分段送 PCM（`liveWakeStart/Audio/Commit/Stop`）：`local` 由 local-asr 插件用 SenseVoiceSmall int8 完全离线识别（宿主缓存 PCM 拼 16kHz WAV 调 `localAsr.transcribe`），不联网、不消耗百炼额度；`qwen` 用 Qwen 实时会话的手动 commit 转写（`turn_detection:null`）；`auto` 在本地模型就绪时优先本地，否则回退 Qwen。口令匹配忽略大小写/空格/标点，默认兼容「你好 skydive」「嘿 skydive」等别名，命中后广播 `wake-detected` 自动开始会话；设置保存广播 `preferences` 让界面即时生效：修改唤醒词口令或识别引擎后，空闲监听会自动用新配置重启（Qwen 会话重连、本地引擎直接换匹配口令），侧栏提示同步更新；会话进行中自动暂停监听，监听失败 15 秒后重试。
- **回退模式（`fallback`）**：沿用 DeepSeek Flash 视觉 + 工具调用；模型每轮看到当前屏幕一帧 JPEG、用户一句话、应用白名单与禁用动作约束（planner.ts 的 `systemPrompt`），必须调用 `live_computer` 返回 `say` / `annotations` / `actions`。
- 低风险动作直接经 koffi `SendInput` 执行；模型标了 `sensitive` 的动作、`computer.confirm` 与系统级热键先挂起等用户确认；Win 键、密钥形状文本与灾难命令文本永远拒绝；控制/只读动作（release/inspect/stop/hangup）不受白名单与禁用清单限制。
- 每步写一行独立审计到 `~/.dsc/audit/live-computer.jsonl`，并把摘要经 `appendNote` 落进当前会话日志（原始画面字节与音频不落日志）。
- 停用插件后：`liveStart` / `liveStep` 等方法报「插件没开」，快照面 `surfaces.liveComputer` 缺席；进行中的会话、实时连接与挂起键鼠一并收尾。

## Known Limitations（已知限制）

- 默认关：官方插件，要在插件中心或设置里打开才会挂载（cordis.patch.yml 的 `disabled: true`）。
- 只做 Windows：koffi 输入器只绑定 user32/kernel32；其它平台 `liveStatus` 会如实报 koffi 不可用（config.ts / koffi-input.ts）。
- 实时模型需要 `DASHSCOPE_API_KEY`（env 或 `~/.dsc/credentials.yaml`）与百炼实时模型的访问权限；Qwen3.8 的端点域名带业务空间 ID（`wss://{WorkspaceId}.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime?model=...`），设置里可填 `qwenWorkspaceId` 或自定义模板；未填时回落默认 dashscope 域名（实测可直接连）。
- 实时链路走宿主 WebSocket（音频/PCM + 1fps JPEG），**不是** WebRTC 连续视频流；Codex Skydive 原生 WebRTC/SkydiveEvents 协议、Codex OAuth 设备码登录未接（Provider 抽象已留位）。
- 画面是 1fps JPEG 抽帧，模型看不到两帧之间的变化；多屏模式把各屏合成为一张虚拟桌面画面（最长边 2560）。
- 标注是一次性下发（`annotations` 整体替换），流式墨迹仅基于 Qwen 流式函数参数做预览（不保证每个 token 都刷新）；`annotations.clear` 的 `ingress` 采用本地帧标识（`epoch:revision` / 帧号 / 时间戳毫秒）并受 `frameFreshnessMs` 校验，不是 Skydive 原生服务端时钟语义（原生链路按用户决定不做）。叠加层顶部横幅（待确认 / 标签 / 安全提示 / Planner Hold / Directive）已支持。
- 系统音频 loopback 仅 Windows；不可用时自动退回仅麦克风并在日志提示；本地 TTS 回读使用系统 `speechSynthesis`。
- 原始帧附件读完即删；实时模式图片帧只经内存/base64 发送，不落盘。
- 物理键鼠打断只在模型执行动作期间轮询 `GetAsyncKeyState`（约 60ms 间隔）：极短的一次轻点可能漏检；基线时已按住的键与模型注入的键/拖拽鼠标键被忽略。急停仍可走侧栏开关、胶囊停止按钮、胶囊内双击 Esc 或全局快捷键 `Ctrl+Shift+F12`。
- 唤醒词是默认关闭的可选实现：界面只做本地能量 VAD 分段，识别引擎取决于 `wakeWordAsr`——`local` 需要先在「设置 → 语音输入 → 本地语音识别」下载 local-asr 模型（约 230 MiB，完全离线，首次转写有子进程冷启动延迟）；`qwen` 需要 `DASHSCOPE_API_KEY` 与实时模型可用（占用麦克风、消耗百炼额度）；`auto` 本地模型未就绪时回退 Qwen。local-asr 插件停用且引擎为 `local` 时会明确报错。其它实时 Provider（GLM/OpenAI/Gemini 等）留了 Provider 适配接缝，尚未接适配器。
- 审计里的动作/指令/回复都过 `redact()`，不记录原始画面字节、音频与密钥。
