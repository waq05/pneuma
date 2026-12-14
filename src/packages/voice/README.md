# voice（语音输入）

一句话：语音包把页面录好的一段音频换成文字——麦克风在页面里，转写走你选的通道（缺省是 DeepSeek 官方），结果直接填进输入框。

## 两条通道

- **`deepseek`（缺省）**：`POST https://api.deepseek.com/v1/tools/asr`，multipart 单字段 `file`，回 `{ text, duration_ms }`。端点与密钥借 `config.yaml` 里 `deepseek` 端点那一份——**有聊天用的 key 就能听写，不需要为语音再配一遍**。按音频时长计费，单次 ≤ 120 秒 / 8 MiB，不重试（没有幂等键，重发就是重复扣费）。
- **`openai`**：任意 OpenAI 兼容端点的 `POST <baseUrl>/audio/transcriptions`（whisper-1、gpt-4o-transcribe、国内多数兼容网关）。需要显式写 `voice:` 段（端点 + 模型名）。

两条通道的失败分类是同一张表（`src/core/voice.ts` 的 `classifyHttpStatus`）：404 是「这个端点没有语音识别接口」而不是「重试一下」，402 是额度用完，400/413 是录音本身有问题。

## Model Experience（模型体验）

- **不注册任何工具**：模型看不见「语音」这件事。它只会发现用户这一轮的输入里多了一句话。
- **提示词贡献为零**：没有 `ctx.prompt` 调用。识别出来的文本就是普通用户消息，走的是输入框那条路。
- **不改变权限**：这个包不碰文件、不起进程，只读一份附件字节、发一次 HTTP 请求。
- **停用之后**：麦克风钮消失（界面读不到 `surfaces.voice`），其余一切照旧。

## Known Limitations（已知限制）

- **第一版是「说完再识别」，没有边说话边出字**：批量转写只回一次最终文本。要流式得先有一个带 VAD 与断句的实时 ASR 服务，numa 目前没有（设计稿 §4.1 写了权衡）。
- **不能分段编辑识别结果**：文本一次性插入光标处，插进去之后就是普通文本；说错了重新录一次，或者手动改。
- **波形是本地画的**：录音时输入框上方 80 格竖条按每 100ms 的电平推进（`ui-composer/ui/ui.tsx` 的 `VoiceWave`），不依赖服务端。识别中只剩「正在识别」一个跳动点。
- **手机远控不放行**：`REMOTE_SHELL_METHODS` 里没有这两个方法，手机端不画麦克风钮（那条链路这一版没有验收过）。
- **不走 HTTP 代理**：转写用的是 Node 的原生 `fetch`，没有接宿主网络 transport 的代理与自定义 CA。端点在内网、或必须要代理才能出网时，这条会失败并明确报「连不上」。
- **一次录音只发一次请求**：超时（DeepSeek 30 秒 / OpenAI 兼容 60 秒）与用户取消都会让这次录音作废，不自动重试。
- **桌面端需要在主进程放行麦克风**：`desktop/electron/main/index.ts` 里注册了只放 `media` 的权限处理器；旧版本桌面端没有这一条时，点麦克风会拿到 `NotAllowedError`。
- **麦克风存的是设备名，不是 deviceId**：deviceId 由浏览器按 origin 派生，而界面服务的端口每次启动都不同（`webserver` 的 `pickPort` 缺省 0），origin 一变它就失效。代价是同名设备只能取第一个、设备换了 USB 口或改了名字要重选；选中的设备不在线时回落系统默认，并在输入框下方提示一句。
- **设备列表只存在于页面里**：宿主的 Node 环境枚举不到麦克风，所以设置页那一行由壳现枚举（`ui-settings/ui/voice-device.tsx`）；没授权时 Chromium 把设备名藏起来，得先点一次「允许并列出设备」。
- **「打不开麦克风」不一定是被占用**：Windows 关掉「允许桌面应用访问麦克风」时 Chromium 报的也是 `NotReadableError`，与真被占用同一个分类。所以那条错误旁边带一颗「打开系统设置」（桌面窗口里走原生桥 `openOsSettings`）。

## 配置

### DeepSeek 通道（缺省，通常不用配）

只要 `config.yaml` 里有 `deepseek` 端点（或凭据文件里有 `DEEPSEEK_API_KEY`），麦克风钮就会出现。想改录音上限或麦克风时再加一段：

```yaml
voice:
  channel: deepseek       # 缺省值，可省略
  maxSeconds: 120         # 5~600；到点自动停止，不报错
  device: ""              # 输入设备名（MediaDeviceInfo.label）；省略/空 = 系统默认
```

### OpenAI 兼容通道

切到这条通道后，端点与密钥复用你已经在用的 provider，不需要第二套凭据：

```yaml
voice:
  channel: openai
  provider: openai        # 省略 = 默认端点
  model: whisper-1        # 转写模型名；省略时按 whisper-1
  language: auto          # auto / zh / en；省略 = auto（跟随界面语言）
  maxSeconds: 120         # 5~600；到点自动停止，不报错
  device: ""              # 输入设备名（MediaDeviceInfo.label）；省略/空 = 系统默认
```

`deepseek` 通道不发 `language`：服务自己判断。

`plugins.json` 里同名的一份压过这里——设置页「语音输入」写的就是那一份，两层由 `resolveVoiceConfig` 合并（手写段在 `config.yaml` 里照样生效）。

## 行与开关

- 行 id `voice`，包名 `@pneuma/voice`，order 3789（3790 归 flywheel：合并 `feat/data-flywheel` 时两边都写了 3790，插件门禁当场报了「order 被 2 个包共用」）。
- resolution 是 overridable，默认开：它不注册工具、不改仓库，没配好时也只回一句指路。
- provide 一个 `voice`（`transcribe` / `cancel`）与一片快照面 `surfaces.voice`（`configured` / `maxSeconds` / `device`）。`configured` 的意思是**此刻能不能发请求**（deepseek 通道有 key 就算能用），不是「配置文件写过没」。
- 一个设置分区 `voice`（order 15，`inSettings: true`）：识别通道、麦克风、识别语言、单次上限；`openai` 通道才多一栏转写模型，`deepseek` 通道换成一行密钥状态。
- 两个宿主方法 `voiceTranscribe` / `voiceCancel`：进 `core/host-methods.ts` 与 `core/ui-methods.ts`（含实参规格）。
- 音频走宿主的裸字节口 `POST /api/attachments` 落盘（内容寻址），转写只收一个 `/api/attachments/<sha>` 引用。
- WAV 头只有一处实现：`core/voice.ts` 的 `buildWavHeader`。页面传裸 PCM + `format`，宿主补头。
