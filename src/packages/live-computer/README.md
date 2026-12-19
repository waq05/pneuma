# live-computer（实时看屏操作）

一句话：live-computer 让模型连续看桌面、在其它应用上方画标注，并用 koffi 直接点鼠标、敲键盘；实时模型接口首版留空，默认走 DeepSeek Flash 视觉 + 工具调用回退。

## Model Experience（模型体验）

- 模型每轮看到：当前屏幕的一帧 JPEG（由界面压成附件引用传入，宿主读完即删）、用户的一句话、应用白名单与禁用动作约束（planner.ts 的 `systemPrompt`）。
- 模型必须调用 `live_computer` 工具返回 `say`（一句中文）、`annotations`（box/rect/circle/line/arrow/text/label/ink 标注，坐标归一化 0–1000）、`actions`（click/double_click/right_click/move/drag/scroll/type/key/hotkey/wait）。
- 低风险动作直接经 koffi `SendInput` 执行；模型标了 `sensitive` 的动作与系统级热键先挂起等用户确认；Win 键、密钥形状文本与灾难命令文本永远拒绝。
- 每步写一行独立审计到 `~/.dsc/audit/live-computer.jsonl`，并把「指令 → 回复 → 动作」摘要经 `appendNote` 落进当前会话日志（原始画面字节不落日志）。
- 停用插件后：`liveStart` / `liveStep` 等方法报「插件没开」，快照面 `surfaces.liveComputer` 缺席。

## Known Limitations（已知限制）

- 默认关：官方插件，要在插件中心或设置里打开才会挂载（cordis.patch.yml 的 `disabled: true`）。
- 只做 Windows：koffi 输入器只绑定 user32/kernel32；其它平台 `liveStatus` 会如实报 koffi 不可用（config.ts / koffi-input.ts）。
- 实时模型接口是空的：`RealtimeModelProvider` 注册表首版没有任何内置实时音视频适配器；回退规划器是「一轮一帧」的视觉 + 工具调用，不是全双工语音/视频流。
- 触发是用户驱动：连续采集与 WebCodecs 编码在界面里一直跑，但模型规划只在用户发指令、按「看一眼」或确认动作时发生；自动连续观察留给以后接入的真实时模型。
- 坐标归一化到 0–1000：模型输出与分辨率解耦；采集默认只拍主显示器，多屏时叠加层覆盖虚拟桌面但动作按主屏矩形换算。
- 原始帧附件读完即删；如果用户恰好同时上传了字节完全相同的截图附件，会被一并删掉（内容寻址的已知取舍）。
- 物理键鼠打断（用户一碰键盘就暂停模型）这一版没做；急停走界面按钮或全局快捷键 `Ctrl+Shift+F12`。
- 审计里的动作/指令/回复都过 `redact()`，不记录原始画面字节与密钥。
