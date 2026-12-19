# local-asr（本地离线语音识别）

一句话：选装一个本地 CPU 语音识别服务（SenseVoiceSmall int8 + Silero VAD，基于 `sherpa-onnx-node`），语音输入与实时看屏唤醒词都可以完全离线转写；模型不随安装包分发，首次使用时在设置页按需下载并校验。

## 它做什么

- 提供共享服务 `localAsr`（`status` / `prepare` / `cancel` / `ready` / `transcribe` / `dispose`）。
- 激活时只检查 `~/.dsc/models/` 的缓存（不下载、不加载原生模型）；模型缺失时状态是 `unprepared`。
- 设置 → 语音输入 → 本地语音识别（分区 `local-asr`，`custom: true`，order 16，声明 `parent: 'voice'` 并进语音输入页末尾，不单占左导航）：显示模型状态、下载进度，提供「下载并安装 / 取消 / 刷新状态」；模型缓存目录与 VAD 文件路径可直接编辑保存（留空恢复默认，保存后管理器和子进程按新路径重新检查）；界面由 `ui-settings` 的 `LocalAsrPanel` 手画，数据走宿主方法 `localAsrStatus` / `localAsrPrepare` / `localAsrCancel` 与 `setSettingValue`。
- 首次转写时在独立子进程里加载 `sherpa-onnx-node` 的 `OfflineRecognizer` 与 Silero `Vad`；空闲 300 秒回收子进程，下次自动拉起；取消 / 超时 / 崩溃都会终止并回收子进程。
- 模型下载：`hf-mirror.com` 优先、`huggingface.co` 回退（并发 HEAD 探测排序，按大小 + SHA-256 校验，写唯一 `.part` 临时文件后原子改名）。
- 资源（与 DSH 的 `speech-to-text-sensevoice` 同一组固定 revision）：
  - `model.int8.onnx` 239,233,841 字节，SHA-256 `c71f0ce0…cd51`；
  - `tokens.txt` 315,894 字节；
  - `silero_vad.onnx` 1,807,522 字节。
  - 合计约 230 MiB；下载到 `~/.dsc/models/sensevoice-onnx/` 与 `~/.dsc/models/silero/`。

## 消费者怎么接

- **voice 插件**：通道 `local`。`surfaces.voice.configured` 只有在 `localAsr.ready()` 为真时为真；未下载模型时输入框不画麦克风钮，设置页的语音输入分区会提示去下载。走批量 `voiceTranscribe`，结果 `provider: 'local'`、`model: 'sensevoice-small-int8'`。
- **live-computer 插件**：设置项 `wakeWordAsr: 'auto' | 'local' | 'qwen'`。`local` 只用本地模型匹配唤醒词；`auto` 在本地模型就绪时优先本地、否则走原有的 Qwen 实时转写；`qwen` 保持原行为。本地唤醒把每个 VAD 人声片段拼成 16kHz 单声道 WAV 交给 `localAsr.transcribe`，命中口令后广播 `wake-detected`。
- **其他插件**：`ctx.get('localAsr')` 可选读取；插件停用时 `undefined`。

## 配置

`plugins.json` 的 `local-asr` 条目（一般不用手写；下载与管理都在设置面板）：

```json
{
  "modelDirectory": "D:/models/sensevoice-onnx",
  "vadModelPath": "D:/models/silero/silero_vad.onnx",
  "modelOrigin": "https://hf-mirror.com",
  "modelOrigins": ["https://hf-mirror.com", "https://huggingface.co"],
  "threads": 2,
  "idleTimeoutMs": 300000
}
```

- `modelDirectory` / `vadModelPath`：可选的绝对路径；目录里已有 `model.int8.onnx` 与 `tokens.txt`（VAD 是单个文件）时直接使用、跳过哈希校验，缺文件时由「下载并安装」下载到该位置并校验。留空 / 删除键回默认 `~/.dsc/models/`。
- `modelOrigin` / `modelOrigins`：可选的下载源 origin；只认 http/https，其他值回落默认顺序。
- `threads`：CPU 推理线程数（默认 2）；`idleTimeoutMs`：空闲回收子进程的时间（默认 300000，0 = 常驻）。

## Model Experience（模型体验）

- **不注册任何工具**：模型看不见「本地语音识别」这件事。转写结果最后仍是普通用户消息或一次唤醒事件。
- **提示词贡献为零**：没有 `ctx.prompt` 调用。
- **不改变权限**：不读会话、不碰工具；只读自己管理目录里的模型文件，并起本机环回 HTTP 子进程。
- **日志不记录识别文本**：只记字节数、字符数与耗时；报错只带文件名与失败分类，不把原始 URL / 本机路径甩到界面。
- **停用之后**：`localAsr` 服务消失；voice 的 `local` 通道不可用（麦克风钮消失），live-computer 的本地唤醒会明确报「本地语音识别插件没开」。

## Known Limitations（已知限制）

- **首次下载约 230 MiB**：需要网络与约 300 MiB 可用磁盘；下载失败按失败原因提示（网络 / DNS / 证书 / 磁盘 / HTTP / 校验），可重试；不支持断点续传（失败后重新下载整文件）。
- **只支持 16kHz 单声道 16 位 PCM WAV**：页面录音（`core/voice.ts` 的 `buildWavHeader` 补头）与唤醒片段都是这个格式；其他采样率 / 双声道 WAV 会被拒并提示。
- **冷启动延迟**：安装后首次转写要加载 ONNX 模型（通常数秒）；之后空闲 300 秒回收，再说话会重新加载。回收时间可在配置里改大或设 0 常驻。
- **CPU 推理**：不启用 GPU；长录音会先被 Silero VAD 切段再逐段识别，600 秒上限的语音识别会比短句慢。
- **模型语言**：SenseVoiceSmall 支持中文、英文、粤语、日语、韩语（`auto` 自动判断）；voice 的设置目前只暴露 auto/zh/en 三档。
- **单进程串行**：同一时刻只跑一个推理，排队上限 4；超出的转写直接报「排队已满」。
- **没有进度推送事件**：设置面板靠每 500ms 轮询 `localAsrStatus`；关掉面板后准备任务仍在后台继续（取消要再点取消）。

## 行与开关

- 行 id `local-asr`，包名 `@pneuma/local-asr`，order 3788（在 voice 3789 之前）。
- resolution 是 overridable，默认开；`cordis.patch.yml` 没有 `disabled`。不下载模型时只做一次磁盘检查，无副作用。
- 原生依赖 `sherpa-onnx-node@1.13.8` 在根 `package.json` 的 dependencies 里，桌面打包脚本会按依赖闭包把 `sherpa-onnx-win-x64` 等平台包一起带进运行时。
- 子进程入口是编译产物同目录的 `worker.js`；桌面版用 `process.execPath`（Electron）启动时靠 `ELECTRON_RUN_AS_NODE=1` 走 Node 入口，认证 token 走 `PNEUMA_LOCAL_ASR_TOKEN` 环境变量。
