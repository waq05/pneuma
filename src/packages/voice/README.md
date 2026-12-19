# voice（语音输入）

一句话：语音包把页面录好的一段音频换成文字——麦克风在页面里，转写走你选的通道（缺省是 DeepSeek 官方），结果直接填进输入框。

## 四条通道

- **`deepseek`（缺省）**：`POST https://api.deepseek.com/v1/tools/asr`，multipart 单字段 `file`，回 `{ text, duration_ms }`。端点与密钥借 `config.yaml` 里 `deepseek` 端点那一份——**有聊天用的 key 就能听写，不需要为语音再配一遍**。按音频时长计费，单次 ≤ 120 秒 / 8 MiB，不重试（没有幂等键，重发就是重复扣费）。批量：说完再识别。
- **`openai`**：任意 OpenAI 兼容端点的 `POST <baseUrl>/audio/transcriptions`（whisper-1、gpt-4o-transcribe、国内多数兼容网关）。需要显式写 `voice:` 段（端点 + 模型名）。批量：说完再识别。
- **`volcengine`**：火山引擎大模型流式语音识别（`wss://openspeech.bytedance.com/api/v3/sauc/bigmodel`，WebSocket 二进制帧 + gzip JSON）。**实时**：说话时每个 100ms 的音频块直接送给服务端，服务端回全量文本快照（`result`），界面把它实时替换进输入框，停止后用最终文本收尾（照 ZCode 的 `composer-voice-input` 交互）。凭据填火山旧版控制台的 App ID + Access Token，或新版控制台的单个 API Key。
- **`local`**：本地离线 SenseVoice（由 `@pneuma/local-asr` 插件的 `localAsr` 服务提供，基于 `sherpa-onnx-node` 的 CPU 子进程）。**批量**：说完再识别，不联网、不需要凭据、不消耗云端额度；模型（约 230 MiB）要在「设置 → 语音输入 → 本地语音识别」里下载并校验，未就绪时 `surfaces.voice.configured` 为 false（界面不画麦克风钮），设置页的语音分区会显示状态并指引去下载。结果 `provider: 'local'`、`model: 'sensevoice-small-int8'`。

四条通道的失败分类是同一张表（`src/core/voice.ts` 的 `classifyHttpStatus`）：404 是「这个端点没有语音识别接口」而不是「重试一下」，402 是额度用完，400/413 是录音本身有问题。火山错误码（45000001 参数 / 45000002 空音频 / 45000151 格式 / 55000031 服务繁忙）在 `volcengine.ts` 里归到同一套 `VoiceErrorCode`。

## Model Experience（模型体验）

- **不注册任何工具**：模型看不见「语音」这件事。它只会发现用户这一轮的输入里多了一句话。
- **提示词贡献为零**：没有 `ctx.prompt` 调用。识别出来的文本就是普通用户消息，走的是输入框那条路。
- **不改变权限**：这个包不碰文件、不起进程，只读一份附件字节、发一次 HTTP 请求。
- **停用之后**：麦克风钮消失（界面读不到 `surfaces.voice`），其余一切照旧；若通道选的是 `local`，`localAsr` 服务缺席会让它同样不可用并报「本地语音识别插件没开」。

## Known Limitations（已知限制）

- **批量通道仍是「说完再识别」，实时通道才边说话边出字**：`deepseek` / `openai` 只回一次最终文本；`volcengine` 走 WebSocket 实时识别：`partial` 每次是完整文本快照（整段替换），`final` 换成最终文本；用户打字会自动结束录音并保留用户后缀，Escape 删掉语音文字。
- **实时通道要单独配火山凭据**：不像 `deepseek` 借聊天 key 就能用。没有凭据时该通道不可用（界面按 `surfaces.voice.configured` 不画麦克风钮），把通道切回 `deepseek` / `openai` 即可用批量。
- **实时通道的失败**：连接超时（10 秒）、尾包后等最终结果超时（20 秒）、服务端错误帧都会经 `event: voice` 的 `error` 事件推回界面；已写入的临时文字保留为普通文本，不自动重试。
- **不能分段编辑识别结果**：批量结果一次性插入光标处；实时的临时文字也是整段替换，最终文本落定后就是普通文本。说错了重新录一次，或者手动改。
- **波形是本地画的**：录音时输入框上方 80 格竖条按每 100ms 的电平推进（`ui-composer/ui/ui.tsx` 的 `VoiceWave`），电平按 dBFS 映射（-50 ~ -10 dBFS → 0..1，照 ZCode），静音 3px 圆点、满格 18px，不依赖服务端。识别中只剩「正在识别」一个跳动点。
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

### 本地离线通道

1. 打开「设置 → 语音输入」，在本页末尾的「本地语音识别」点「下载并安装模型」（默认从 hf-mirror.com 下载，失败回退 huggingface.co；校验大小与 SHA-256）。
2. 在同一页把识别通道选成「本地离线识别（SenseVoice，需先下载模型）」。
3. 回到输入框，麦克风钮出现；录音、停止后由 local-asr 子进程识别并插入文字。

模型缓存在 `~/.dsc/models/sensevoice-onnx/`（`model.int8.onnx` + `tokens.txt`）与 `~/.dsc/models/silero/silero_vad.onnx`；也可以离线部署：

```json
{
  "modelDirectory": "D:/models/sensevoice-onnx",
  "vadModelPath": "D:/models/silero/silero_vad.onnx",
  "threads": 2,
  "idleTimeoutMs": 300000
}
```

（写在 `plugins.json` 的 `local-asr` 条目下。）

### 火山引擎实时通道

说明：实时识别的凭据与 ZCode 的 zcode-server 不同——numa 没有那台服务，由宿主直接连火山引擎的 WebSocket 端点。旧版控制台填 `appId` + `accessToken`，新版控制台只填 `apiKey`（填了它就不看前两项）：

```yaml
voice:
  channel: volcengine
  appId: "你的 APP ID"            # 旧版控制台 X-Api-App-Key
  accessToken: "你的 Access Token" # 旧版控制台 X-Api-Access-Key
  resourceId: volc.bigasr.sauc.duration # 可省略；并发包改 volc.bigasr.sauc.concurrent
  # apiKey: "新版控制台的 X-Api-Key"    # 新版填这一项即可
  language: auto                  # 省略 = auto（火山双向流由服务端识别语种）
  maxSeconds: 120                 # 5~600；到点自动停止
  device: ""                      # 输入设备名；省略/空 = 系统默认
```

实时链路：页面每个 100ms 的 PCM 块 → `voiceAudio`（base64）→ 宿主串行转发到火山 WS；服务端回的 `result.text` 经 SSE `event: voice` 的 `partial` 推回页面，整段替换输入框里的「语音文字」；停止后 `voiceFinish` 发尾包，等服务端 `completed` 的 `final`。设置页「语音输入」里选「火山引擎实时识别」会多出 App ID / Access Token / API Key / 资源 ID 四栏（保存在本机 `plugins.json`）。

`plugins.json` 里同名的一份压过这里——设置页「语音输入」写的就是那一份，两层由 `resolveVoiceConfig` 合并（手写段在 `config.yaml` 里照样生效）。

## 行与开关

- 行 id `voice`，包名 `@pneuma/voice`，order 3789（3790 归 flywheel：合并 `feat/data-flywheel` 时两边都写了 3790，插件门禁当场报了「order 被 2 个包共用」）。
- resolution 是 overridable，默认开：它不注册工具、不改仓库，没配好时也只回一句指路。
- provide 一个 `voice`（`transcribe` / `startRealtime` / `sendRealtime` / `finishRealtime` / `cancel`）与一片快照面 `surfaces.voice`（`configured` / `maxSeconds` / `device` / `realtime`）。`configured` 的意思是**此刻能不能发请求**（deepseek 有 key、volcengine 有凭据、local 要 `localAsr.ready()`、openai 要端点能解析），不是「配置文件写过没」；`realtime: true` 只在 volcengine 通道为真。
- 一个设置分区 `voice`（order 15，`inSettings: true`）：识别通道、麦克风、识别语言、单次上限；`openai` 通道多一栏转写模型，`volcengine` 通道多出那四栏凭据，`deepseek` 通道换成一行密钥状态，`local` 通道换成一行「本地离线识别状态」（就绪 / 模型未下载并指引去本页下方的本地语音识别）。
- 宿主方法：批量 `voiceTranscribe` / `voiceCancel`，实时 `voiceStart` / `voiceAudio` / `voiceFinish`（都可经 `voiceCancel` 撤掉）；全部进 `core/host-methods.ts` 与 `core/ui-methods.ts`（含实参规格；`voiceAudio` 的 JSON 上限 16KB）。
- 实时事件：voice 插件发 cordis 事件 `dsc/voice-event` → webserver 扇出为 SSE `event: voice` → `ui-runtime` 的 `HostChannel.onVoice` 交给输入区。与 `event: ask` 一样是瞬时事件，不进快照帧、不补帧。
- 音频走宿主的裸字节口 `POST /api/attachments` 落盘（内容寻址），批量转写只收一个 `/api/attachments/<sha>` 引用；实时通道每块音频直接走 `voiceAudio`。
- WAV 头只有一处实现：`core/voice.ts` 的 `buildWavHeader`。页面传裸 PCM + `format`，宿主补头。
- 波形电平映射：`core/voice.ts` 的 `voiceWaveLevel`（dBFS，-50 ~ -10 → 0..1）；界面和 `scripts/voice-test.mjs` 共用同一份。火山协议帧编解码在 `volcengine-protocol.ts`，WS 会话在 `volcengine.ts`。
