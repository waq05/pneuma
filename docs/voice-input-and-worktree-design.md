# numa 语音输入与工作树模式详细设计

<!-- docs-check:external: docs/chat/composer-voice-input.md -->
<!-- docs-check:external: docs/git/worktree.md -->

> 对标实现：ZCode（`D:\zcode-code\ZCode`）的 `docs/chat/composer-voice-input.md` 与 `docs/git/worktree.md`。
> 本文分两半：前半写 ZCode 的设计思路与实现（带 `文件:行号`），后半写 numa（本仓，`D:\dsc`）的详细设计。
> 状态（2026-12-05）：**第一批已落地**——工作树后端（插件 + 契约 + 数据 + 三个宿主方法）与两个
> 零依赖纯逻辑模块（`core/worktree.ts`、`core/voice.ts`）已实现并过门禁；语音插件、界面入口、
> 只读降级尚未开始。落地过程中改了五处设计，记在 §9。

---

## 0 一页结论

**语音输入。**

ZCode 的骨架是「页面采集音频、宿主持有连接、识别结果写进输入框里一块受管的文字」。numa 照这个骨架做，但要换两个零件：

1. **没有 zcode-server 那样的实时 ASR 服务**。numa 全仓搜不到任何语音/音频代码（`git grep getUserMedia|MediaRecorder|麦克风|whisper` 零命中），所以第一版做「说完再识别」的批量转写，复用已有的 provider 密钥，不做 WebSocket 流式。
2. **输入框是 `<textarea>` 不是 Lexical**（`src/packages/ui-composer/ui/ui.tsx:861-872`）。语音文字那套「受管片段」逻辑要重写，但用 textarea 的 `selectionStart` 做区间替换，比 Lexical 的节点写法简单一个量级。

**工作树模式。**

ZCode 的核心模型只有一句话：**worktree 不是新工作区，它只是会话的 cwd**（`docs/git/worktree.md:18`）。这句在 numa 上几乎天然成立，因为 numa 的会话本来就自带 cwd、且 cwd 不可变：

- 会话元数据里就有 `cwd`，写进 jsonl 首行（`src/core/session.ts:26-43`）；
- 已经有 `newSessionIn(cwd)` 让会话在指定目录出生（`src/contract/snapshot.ts:158`、`src/packages/runtime/index.ts:164-166`）；
- 桌面侧的 git / 文件 / 终端都按**当前会话的 cwd** 取基准（`src/packages/desktop-dock/index.ts:380-386`），所以 worktree 会话一开，整条界面自动作用在 worktree 上——ZCode 为此审计了上百处，numa 零改造；
- 沙箱可写根也按会话 cwd 算（`src/packages/sandbox/index.ts:1083-1090`），天然把写入关在 worktree 里；
- checkpoint 的影子仓库按 cwd 的哈希分目录（`src/packages/checkpoint/shadow.ts:107-131`），天然隔离。

numa 真正要多写的只有三处：一个工作树插件（建/删/列举 + 进度投影）、会话元数据加一个 `worktree` 字段、侧栏分组的键从 `cwd` 换成「源仓库」。

---

## 1 ZCode 语音输入：设计思路与实现

### 1.1 设计思路（七条取舍）

| # | 取舍 | 理由（原文依据） |
| --- | --- | --- |
| 1 | 采集在渲染层，WebSocket 在宿主进程 | 生产环境渲染层来自 `file://`，浏览器会带 `Origin` 头，服务端只放行 http(s) 来源；Node 端连接不带 `Origin`，按原生客户端放行（`composer-voice-input.md:272`） |
| 2 | 识别结果不是「插入一段文字」，而是编辑器里一块受管的「语音文字」 | 临时结果要整段替换而不是追加；用户可能同时在打字；最终结果只能替换这块、不能碰用户输入（`:69`、`:249`） |
| 3 | 用户一开始打字就结束录音 | 单写者原则：编辑器的「非程序化更新」只有一方能写，两方同时改必然打架（`:98`、`:100`） |
| 4 | 点击发送不直接取消，而是等最终结果再发 | 否则只发出临时文本、丢掉服务端优化后的结果（`:88`；代码注释里记着这个 bug：`useComposerVoiceInput.ts:300-301`） |
| 5 | 每次录音一个 attempt id，旧 attempt 的事件直接丢 | 快速连点会造成串话（`:252`） |
| 6 | 客户端不加任何超时 | 服务端有 start 5s / idle 15s / finish 15s 的超时，到期会发 error 并断开（`:253`） |
| 7 | 失败分类收敛成 9 个结构化码，UI 不认服务端原始错误码 | 界面只按分类给文案，服务端换实现不影响界面（`contract.ts:9-19`） |

### 1.2 实现分层

| 层 | 文件 | 干什么 |
| --- | --- | --- |
| 契约 | `packages/services/src/voice-input/contract.ts:32-42` | `start` / `sendAudio` / `finish` / `cancel` + `onEvent` |
| 宿主服务 | `packages/services/src/voice-input/voiceInputService.ts` | 申请 ticket（`:124-148`）→ 建 WS → 转发二进制帧（`:115-122`）→ 把服务端事件转成 4 类 UI 事件 |
| 采集 | `packages/ui/src/voice-input/adapters/pcmCapture.ts` | `getUserMedia`（`:78-80`）→ AudioWorklet → 16kHz 单声道 PCM16，每 100ms 3200 字节（`:7-8`） |
| 状态机 | `packages/ui/src/voice-input/ui/useComposerVoiceInput.ts` | idle / requesting / recording / finishing 四态（`:1-19` 注释里的图） |
| 写入编辑器 | `packages/ui/src/LexicalChatInput.tsx:574-670` | `createVoiceTextWriter`：只认「节点内容以上次写入文本开头」，否则拒绝写入 |
| 界面 | `packages/ui/src/voice-input/ui/VoiceInputControls.tsx` | 麦克风钮 → 录音胶囊（10 根竖条波形 + 停止块） |
| 快捷键 | `packages/ui/src/voice-input/ui/useVoiceInputShortcut.ts` | 默认 `CmdOrCtrl+Shift+D`（`packages/shared/src/shortcutCommands.ts:106`） |
| E2E | `packages/desktop/test/e2e/helpers/asr-mock-server.ts` | 用替身接管 ASR，Chromium 假麦克风（`--use-fake-device-for-media-stream`） |

### 1.3 五处值得抄的实现细节

1. **`started` 之前的音频先缓存、之后按顺序补发**（`voiceInputService.ts:162`）。用户点下按钮就开始采集，而 WS 握手要几百毫秒，这段开头的话不能丢。
2. **`finish` 早到也要补发**（`voiceInputService.ts:163`）：`finishRequested` 在 `started` 之前被置位时，等 `started` 一到立刻补发 `{"type":"finish"}`。这解决了「点得太快」的竞态。
3. **`stop()` 会 flush 出不足 100ms 的尾块，而 flush 发生在 `capture.stop()` 内部**（`pcmCapture.ts:126-139`）。所以「停止录音后就丢音频」会截断最后一个音节——ZCode 的注释里明确记着这个坑（`useComposerVoiceInput.ts:265-268`）。
4. **波形峰值走独立订阅，不进 React state**（`useComposerVoiceInput.ts:82-88`、`:270`）。每秒 10 次的电平变化若进 state，整个 Composer 每 100ms 重渲染一次。
5. **代理问题的判定是三条件的与**：`viaProxy && opened && !started && !wasClean`（`voiceInputService.ts:268-271`）。缺 `opened` 会把「服务端在握手阶段用 403 拒绝」误判成代理问题，把人引去排查代理。

### 1.4 三处不能照搬

| 不能抄 | 原因 |
| --- | --- |
| 实时流式 WS | ZCode 依赖自家 zcode-server 的 `/api/v1/asr/tickets` + WS 协议。numa 没有这个服务，自己造一套实时协议（含 VAD、断句、部分结果合并）不是第一版该付的成本 |
| Lexical 的 unmergeable 文本节点 | numa 的输入框是受控 `<textarea>`，没有节点模型；但 textarea 有 `selectionStart`，区间替换反而更直接 |
| 主进程 `getUserMedia` 前置权限检查 | ZCode 在 main 进程用 `systemPreferences.getMediaAccessStatus` 预检。numa 的界面是 HTTP 伺服的网页（`desktop/electron/main/index.ts:417-419`、`:1486`），走浏览器那条路更统一；但**桌面主窗口必须补权限处理器**（见 §4.9） |

---

## 2 ZCode 工作树：设计思路与实现

### 2.1 设计思路（核心只有一句话）

> **worktree 不是一个新的 workspace，它只是会话的 cwd。**（`docs/git/worktree.md:18`）

由此推出全部设计：

| 推论 | 原文 |
| --- | --- |
| workspace key、CLI 进程、标签页、草稿、sessions-index 全都属于原项目 | `:18-27` |
| 任务行第一次出现 `root_path ≠ workspace_path`，所有「默认两者相等」的读取方都要逐项核对 | `:463` |
| 按 cwd 工作的界面用 cwd，按归属工作的界面用 workspace | `:207-211` 的两列表 |
| 只有「新建任务」和「fork」两个创建入口，没有第三个 | `:10-14` |
| 创建记录只在宿主内存里，不写盘、重启不恢复 | `:39`、`:219` |

### 2.2 实现分层

| 层 | 文件 | 干什么 |
| --- | --- | --- |
| 布局纯函数 | `packages/shared/src/managed-worktree/layout.ts` | 受管根 `<数据根>/.zcode/worktrees`（`:7`）、bucket 4 位 hex（`:10`）、路径解析（`:53-70`） |
| Git 端口 | `packages/services/src/git/managed-worktree/gitWorktreeRepo.ts` | `create` / `remove` / `prune` / `listStartRefs` / `resolveManagedWorktree`，唯一执行 `git worktree` 的地方 |
| 编排服务 | `packages/services/src/managed-worktree-tasks/service.ts` | 创建记录、阶段推进、重试/放弃/不使用 worktree、幂等（`:51-75` 的 `CreationState`） |
| 删除租约 | `packages/services/src/managed-worktree-tasks/removal-gate.ts:35-77` | 「删除中」的唯一数据源 + 会话操作闸门 |
| 数据 | `tasks.worktree_root` 列（`:453-465`）、CLI 的 timeline part（`:486-495`） | 任务归属与「已创建 worktree」历史项 |

### 2.3 六个关键实现细节

1. **bucket 用非递归 `mkdir` 原子占用**（`gitWorktreeRepo.ts:400-408`）。两个任务同时创建时不会撞；冲突就重新随机。
2. **`git worktree add` 超时 10 分钟**（`:42` 注释）。大仓库是一次完整 checkout，用默认 15 秒会误判失败。
3. **fork 带入改动是「读补丁 + 在新树里 apply」**（`:244-266`、`:269-290`）：先 `rev-parse HEAD` 拿 SHA，再读已暂存/未暂存补丁与未跟踪文件清单；补丁文件写在 bucket 里（树之外），应用完就删。因为两边基于同一 SHA，补丁不可能冲突。
4. **拷贝被忽略文件有符号链接防线**（`:196-207`）：目标路径的任一父目录是软链就判失败，防止写到 worktree 之外；拷贝优先用写时复制（`COPYFILE_FICLONE`）。
5. **删除的九步顺序里，租约先于一切检查**（`docs/git/worktree.md:625-644`）。同步取租约（中间不许 `await`），再做任务、终端、改动、忙闲检查。这样「检查通过之后才冒出来的同目录 fork 子会话」也会被闸门拦住。
6. **幂等按首条消息的 `commandId`**（`:700`）：重复点发送不会建出第二个 worktree。

### 2.4 两处不能照搬

| 不能抄 | 原因 |
| --- | --- |
| Host 与 CLI 的跨进程编排 | ZCode 是「桌面 Host + 每项目一个 CLI 进程」，创建要跨进程下发 `createSession(cwd)` 并处理 ACK、回执、撤销预留。numa 一个宿主进程托管所有会话（`src/packages/agent/index.ts:46-47`），建树与开会话在同一进程里，顺序调用即可，不需要 ACK 那一套 |
| `tasks.worktree_root` 的迁移 | numa 没有 tasks-index 这张表，会话元数据就是 jsonl 首行；加字段只需在 `SessionMeta` 加可选键，旧会话天然为 `undefined`，不用迁移 |

---

## 3 numa 现状：有什么、缺什么

### 3.1 语音侧

| 能力 | 现状 | 证据 |
| --- | --- | --- |
| 输入框 | GUI 一份（React + `<textarea>`），TUI 一份（ink 自己实现受控输入） | `src/packages/ui-composer/ui/ui.tsx:861-872`；`src/packages/tui/app/Composer.tsx:325` |
| 三端界面 | 桌面 / 本机浏览器 / 手机**共用同一份壳产物** | `desktop/electron/main/index.ts:417-419`；`src/packages/remote/index.ts:34-39` |
| 宿主调用 | `POST /api/invoke {method,args}` + `GET /api/events`（SSE） | `src/packages/webserver/index.ts:188-189`；`src/core/host-methods.ts:25-130` |
| 二进制落盘 | `POST /api/attachments`，内容寻址（sha256），同字节只存一份 | `src/core/attachments.ts:13-14` |
| 语音/音频基础设施 | **零**。全仓 `getUserMedia` / `MediaRecorder` / `麦克风` / `speech` 零命中 | 实搜确认 |
| 桌面麦克风权限 | 主窗口**没有注册任何权限处理器**；只有 dock 视图有一条「一律拒绝」 | `desktop/electron/main/dock.ts:94` |
| 往输入框写字 | 已有 `composerDraft.insert(text)`，但它是**整段替换 + 光标放末尾** | `src/packages/ui-composer/ui/ui.tsx:135-139`、`:221-232` |

### 3.2 工作树侧

| 能力 | 现状 | 证据 |
| --- | --- | --- |
| 会话 cwd | 持久化在 jsonl 首行 `meta.cwd`，**出生后不可改** | `src/core/session.ts:26-43`；`src/packages/session/index.ts:99-114` |
| 会话在指定目录出生 | 已有 `newSessionIn(cwd)` | `src/contract/snapshot.ts:158`；`src/packages/runtime/index.ts:164-166` |
| 「项目」实体 | **没有**。侧栏直接拿 `session.cwd` 当分桶键 | `src/packages/ui-sessions/ui/grouping.ts:187` |
| git 界面 | 按**当前会话 cwd** 取基准，worktree 会话一开自动跟随 | `src/packages/desktop-dock/index.ts:380-386` |
| 沙箱可写根 | 按传入的 cwd 算 | `src/packages/sandbox/index.ts:1083-1090` |
| checkpoint | 影子仓库按 `cwd` 的哈希分目录，天然隔离 | `src/packages/checkpoint/shadow.ts:107-131` |
| git 安全调用 | `execFile` 参数数组、剥掉继承的 `GIT_*`、带超时 | `src/core/git-exec.ts:27-62` |
| worktree 代码 | **零**（只有命令审批名单里有 `'worktree'` 这个子命令名） | `src/core/command-policy.ts:387` |
| 子代理 cwd | 共享父会话 cwd | `src/packages/subagent/index.ts:1470` |
| 分叉 | `forkSession(filePath, index)` 只复制日志，新会话 cwd = 源会话 cwd | `src/core/session.ts:1950`、`:1979-1982` |

### 3.3 两个关键结论

**结论一：numa 做 worktree 比 ZCode 省事的地方，是「界面不用改」。**
因为 numa 的桌面侧每一个按目录工作的能力都从会话 cwd 取基准（dock 的 `baseCwd()`），worktree 会话一开，文件树、git 面板、终端、沙箱、checkpoint 全部自动作用在 worktree 上。ZCode 为此维护了一张「哪些界面改用任务 cwd」的清单（`docs/git/worktree.md:209-211`），numa 一张都不用。

**结论二：numa 比 ZCode 多事的地方，是「没有工作区身份」。**
ZCode 用 `workspace_key = 项目主目录` 把 worktree 会话绑回原项目。numa 没有这个键，侧栏按 cwd 分桶，所以 worktree 会话会**自己变成一个独立的工作区分组**。这不是存储问题（会话仍存在 `sessions/<slug(cwd)>/` 下），是展示问题：用户会看到两个「项目」。解决办法见 §5.7。

---

## 4 numa 语音输入详细设计

### 4.1 范围

| 做 | 不做 |
| --- | --- |
| 桌面窗口 + 本机浏览器（同一份壳） | TUI 录音（v1） |
| 说完再识别（批量转写） | 实时流式部分结果（v2） |
| 识别结果写入输入框、不自动发送 | 手机远控端（先不开，`REMOTE_SHELL_METHODS` 不放行） |
| 用户一打字 / 发送 / Escape / 切会话 / 输入框不可用 五条结束路径 | 录音留存、转写历史、语音指令 |

**为什么不和 ZCode 一样做实时。** 实时流式要三样东西：服务端的 WS 协议、VAD 断句、部分结果的合并与回滚。ZCode 这三样都在它自己的 zcode-server 里，客户端只是转发。numa 没有这个服务，自己造一套等于先写一个 ASR 网关。批量转写的体验差别只在「说话时看不到字」，而已有输入框的竞态复杂度反而低一个量级。

**引擎选择。** 复用已有 provider 的 `baseUrl` + `apiKey`（`src/core/config.ts:37-51`），走 OpenAI 兼容的 `POST /v1/audio/transcriptions`（multipart）。这条协议被 whisper-1、gpt-4o-transcribe、以及国内多数兼容网关支持。理由是 numa 的密钥本来就在 `config.yaml` 的 providers 里，不新增一套凭据存储。

> **2026-12-19 补：火山实时通道。** 用户要求「说话时实时出字」后新增 `volcengine` 通道：宿主直连火山大模型流式语音识别（`wss://openspeech.bytedance.com/api/v3/sauc/bigmodel`，不依赖 zcode-server），页面每 100ms 送一块 PCM（`voiceAudio`），服务端的 `result.text` 全量快照经 SSE `event: voice` 推回，界面用 `voice-text.ts` 的受管区间整段替换；停止后 `voiceFinish` 等 `final`。批量两条通道保留为缺省与回落。设计细节见 `src/packages/voice/README.md`。

### 4.2 架构与数据流

```text
壳（浏览器语境：桌面窗口 / 本机浏览器）
  getUserMedia → AudioWorklet → 16kHz 单声道 PCM16 → 打包成 WAV
        │
        │ ① POST /api/attachments（音频字节，内容寻址）→ 拿 /api/attachments/<sha>
        │ ② POST /api/invoke { method: "voiceTranscribe", args: [{ audioRef, language }] }
        ▼
宿主（同一进程）
  voice 插件：读附件 → multipart POST <provider.baseUrl>/audio/transcriptions
        │
        │ ③ 中间进度经 SSE `event: voice` 回推（阶段 + 字节数）
        ▼
壳：结果写入输入框的「语音文字」区间，不自动发送
```

一次录音只有一个宿主方法调用（`voiceTranscribe`），因为批量转写没有增量的文字。中间只有两件事需要回推：上传进度和「正在识别」。这两件都走同一条 SSE 事件，不占快照。

### 4.3 落点清单

| 文件 | 动作 | 职责 |
| --- | --- | --- |
| `src/core/voice.ts` | **新增** | 错误码、语言映射、上限常量、失败分类纯函数。零依赖、浏览器安全（照 `src/core/dock-ops.ts:23` 的写法，三处共用） |
| `src/packages/voice/index.ts` | **新增** | 宿主插件：`voiceTranscribe` / `voiceCancel`、设置分区、引擎调用 |
| `src/packages/voice/config.ts` | **新增** | 读 `config.yaml` 的 `voice:` 段（provider / model / language / maxSeconds） |
| `src/packages/voice/engine.ts` | **新增** | 调 OpenAI 兼容转写端点；超时、重试、错误码归一 |
| `src/packages/voice/settings.ts` | **新增** | 设置分区（照 `src/packages/media-gen/settings.ts:44-47` 的 `hostT` 写法） |
| `src/contract/runtime.ts` | 改 | `DscRuntime` 加 `voiceTranscribe` / `voiceCancel` 签名 |
| `src/packages/runtime/index.ts` | 改 | 两个方法转调 `ctx.voice` |
| `src/core/host-methods.ts:25` | 改 | 白名单加两个方法（漏了编不过，`:133-141` 会报） |
| `src/core/ui-methods.ts:94` | 改 | `UI_METHODS` 加两个；`:314` 的 `UI_ARG_SPECS` 加实参规格 |
| `src/core/ui-events.ts` | 改 | 加 `voice` 事件类型 |
| `src/packages/webserver/index.ts` | 改 | 订阅 `dsc/voice-progress` → 推 `event: voice` |
| `src/packages/ui-runtime/ui/host-channel.ts` | 改 | 加订阅入口（照 `ask` 那条） |
| `src/packages/ui-composer/ui/voice.ts` | **新增** | 采集 + WAV 打包 + 电平统计 + `insertAtCaret`（独立模块，便于探针直接读） |
| `src/packages/ui-composer/ui/voice-text.ts` | **新增** | 语音文字区间的纯逻辑（可单测，不碰 React） |
| `src/packages/ui-composer/ui/ui.tsx` | 改 | 麦克风钮 / 录音胶囊 / 波形；`voiceState` 状态机、调用宿主与写回输入框（hook 实现在组件内） |
| `src/packages/ui-composer/locale/ui.zh.json` / `ui.en.json` | 改 | 文案（键集必须一致，`scripts/ui-locale-test.mjs` 会查） |
| `desktop/electron/main/index.ts` | 改 | 主窗口注册权限处理器（只放麦克风） |

### 4.4 契约

```ts
// src/core/voice.ts（零依赖，界面与宿主共用）
export type VoiceErrorCode =
  | 'unconfigured'        // 没配 voice 段
  | 'network'             // 连不上端点（DNS / 超时 / 代理）
  | 'unauthorized'        // 401 / 403
  | 'rate_limited'        // 429
  | 'unavailable'         // 5xx
  | 'audio_too_short'     // 少于 300ms
  | 'silent'              // 峰值低于 -50 dBFS
  | 'no_speech'           // 端点返回空文本
  | 'audio_too_long'      // 超过 maxSeconds
  | 'failed'              // 其他

/** 转写结果：只有最终文本，没有中间态（批量语义）。 */
export interface VoiceTranscribeView {
  text: string
  durationMs: number
  provider: string
  model: string
}

// src/contract/runtime.ts（DscRuntime 新增）
voiceTranscribe(input: {
  audioRef: string                 // "/api/attachments/<sha>"
  language?: 'zh' | 'en'           // 缺省跟随界面语言
  requestId: string                // 取消用票据
}): Promise<VoiceTranscribeView>
voiceCancel(requestId: string): Promise<boolean>
```

### 4.5 采集

用 AudioWorklet，不用 `MediaRecorder`：

- `MediaRecorder` 给出的是 WebM/Opus 容器，很多兼容网关不接受；而 PCM 是所有端点都认的。
- `new AudioContext({ sampleRate: 16000 })` 让 Chromium 完成重采样，worklet 只做 Float32 → Int16 和分块，代码可以整段复用 ZCode 的结构（`packages/ui/src/voice-input/adapters/pcmCapture.ts:11-54`）。

产出格式：44 字节 WAV 头 + PCM 数据。WAV 头在停止时一次补上，因为采样数要等采完才知道。

采集侧同时统计三件事，用于失败分类（照 ZCode 的判定表 `composer-voice-input.md:197-205`）：

| 判定 | 条件 | 结果 |
| --- | --- | --- |
| 全静音 | 所有采样值为 0 | `silent`，不上传 |
| 音量过低 | 峰值 < -50 dBFS | `silent`，不上传 |
| 时长过短 | 少于 300ms | `audio_too_short`，不上传 |

时长上限 `maxSeconds`（缺省 120 秒）：到点自动停止并走正常结束路径，不报错、保留已采音频。

### 4.6 上传与转写

**上传走附件口，不新开端点。** 理由：`POST /api/attachments` 已经做了内容寻址、去重、鉴权、清理（`src/core/attachments.ts:13-14`），音频和图片在传输层没有区别。需要加一处：附件仓库的 MIME 白名单要接受 `audio/wav`，否则会被拒。这是本设计唯一需要改动附件模块的地方。

**转写在宿主做。** 密钥不出宿主，界面永远只拿到文本。请求形状：

```http
POST <provider.baseUrl>/audio/transcriptions
Authorization: Bearer <provider.apiKey>
Content-Type: multipart/form-data
  file=@audio.wav;type=audio/wav
  model=whisper-1
  language=zh
  response_format=json
```

超时 60 秒（比 ZCode 的 finish 超时宽松，因为批量要等整段处理完）。不重试：用户就在旁边，重试按钮比自动重试更诚实。

**进度回推。** 两个阶段：`uploading`（字节进度）与 `transcribing`。事件形状：

```ts
{ type: 'voice-progress', requestId, stage: 'uploading' | 'transcribing', percent: number }
```

界面只在录音胶囊里显示「正在识别…」，不显示百分比条——批量转写通常 1-3 秒，进度条只会闪一下。

### 4.7 语音文字：输入框里的受管区间

这是整个功能最需要设计的地方。`composerDraft.insert` 现在是「整段替换 + 光标放末尾」（`src/packages/ui-composer/ui/ui.tsx:221-232`），满足不了「临时结果整段替换、用户后缀保留、光标不跳」。

**协议（扩 `composerDraft`）：**

```ts
interface ComposerDraftService {
  insert(text: string): void            // 原有，不动
  voiceBegin(): void                    // 记录插入点 = 当前 selectionStart
  voiceSet(text: string): boolean       // 只替换语音区间；前缀被改过返回 false
  voiceEnd(options?: { remove?: boolean }): void
}
```

**实现（textarea 版比 Lexical 简单）。** 内部状态只有一项：`{ start: number, written: string }`。

```text
value = [前置内容][语音文字 written][用户后缀]
                 ↑ start

voiceSet(next):
  若 value.slice(start, start + written.length) !== written  → 返回 false（前缀被用户改过）
  value = value.slice(0, start) + next + value.slice(start + written.length)
  written = next
  光标：若原光标在语音区间内，按长度差平移；否则不动

voiceEnd({ remove }):
  remove = true  → 把语音区间整段删掉，用户后缀保留
  remove = false → 语音文字就地变成普通文本
  清空内部状态
```

四个必须处理的细节：

1. **受控 textarea 的光标恢复要放在 `useLayoutEffect` 里**。`setText` 之后浏览器会把光标弹到末尾，必须在绘制前 `setSelectionRange` 恢复，否则用户会看到光标跳一下。
2. **「用户开始打字」的判定 = `onChange` 且不是程序化写入**。用 `voiceWriting` 标志位区分：程序写入前置位、写入后清位；`onChange` 时若不在写入中，就是用户输入 → 结束录音（`settle('user-input')`）。
3. **粘贴和删除都算用户输入**。它们同样触发 `onChange`，走同一条路径。
4. **发送前等最终结果**。`send()`（`ui.tsx:373`）当前直接读 `text` 发出去。要改成：若在转写中，先 `await settle()` 拿到最终文本，再读当时的 `text` 发出。等待期间按钮保持「正在识别」，重复点击不重复发送。

### 4.8 状态机与交互

```text
idle ──点击/命令──▶ requesting ──采集就绪──▶ recording ──点击/打字/发送──▶ transcribing ──结果──▶ idle
                       │                        │                            │
                       ├── Escape ──────────────┴────────────────────────────┴──▶ idle（删除语音文字）
                       └── 失败 / 切会话 / 输入框不可用 ───────────────────────▶ idle（保留语音文字）
```

| 情况 | 语音文字 | 宿主 |
| --- | --- | --- |
| 点击停止 | 替换为最终文本 | 上传 + 转写 |
| 用户开始打字 | 替换为最终文本，用户输入保留 | 上传 + 转写 |
| 点击发送 / Enter | 等最终文本写入后再发 | 上传 + 转写 |
| 按 Escape | 删除语音文字；用户后缀保留 | `voiceCancel` |
| 切会话 / 输入框不可用 | 保留临时文字（随草稿保存） | `voiceCancel` |
| 采集为静音 / 过短 | 不上传，保留已有文字 | 不调宿主 |

不自动发送。切会话时草稿随 `DRAFT_STORE` 保留（`ui.tsx:120-129`），语音文字作为普通文本留在草稿里。

### 4.9 权限与失败

**桌面必须补这一处，否则点了没反应。** 现在主窗口没有注册权限处理器（全仓只有 `desktop/electron/main/dock.ts:94` 对 dock 视图一律拒绝）。要在 `desktop/electron/main/index.ts` 建窗口时补：

```ts
session.setPermissionRequestHandler((contents, permission, callback) => {
  // 只放麦克风，且只给主窗口。其余（摄像头、地理位置、通知…）一律拒。
  const allowed = permission === 'media' && contents === mainWindow?.webContents
  callback(allowed)
})
```

同时要放行 `media` 的权限检查（`setPermissionCheckHandler`），否则 `getUserMedia` 的前置检查会直接失败。

**浏览器 / 手机**：由浏览器自己弹权限框，`getUserMedia` 抛错时按错误名分类（`NotAllowedError` / `NotFoundError` / `NotReadableError`）。

**失败文案（9 类 + 3 类采集侧）**，中文原文进 `locale/ui.zh.json`，译本进 `ui.en.json`：

| 码 | 文案要点 |
| --- | --- |
| `unconfigured` | 还没配置语音识别，去设置里选一个端点 |
| `network` | 连不上语音识别服务，检查网络或代理 |
| `unauthorized` | 端点拒绝了这个密钥 |
| `rate_limited` | 识别繁忙，稍后再试 |
| `unavailable` | 识别服务暂时不可用 |
| `audio_too_short` | 说话时间太短 |
| `silent` | 没有收到麦克风声音（权限或设备选错） |
| `no_speech` | 没识别到内容，靠近麦克风再说一次 |
| `audio_too_long` | 达到单次时长上限，已识别的文字保留 |
| `permission_denied` | 浏览器/系统没给麦克风权限，附「打开说明」 |
| `device_missing` | 没检测到麦克风 |
| `device_busy` | 麦克风被其他应用占用 |

日志：每次失败写一条，字段是 `requestId` / 码 / 阶段 / 端点名 / 耗时。**不记录识别文本和音频内容**（照 ZCode 的口径 `composer-voice-input.md:236`）。

### 4.10 平台边界

| 平台 | 第一版 |
| --- | --- |
| 桌面窗口 | 做。补权限处理器后可用 |
| 本机浏览器 | 做。浏览器自己管权限 |
| 手机远控 | 不做。`REMOTE_SHELL_METHODS` 不放这两个方法，按钮不显示（拿不到能力就不画） |
| TUI | 不做录音。可选给 `/voice <音频文件>`：把已有文件转成文字填进输入框，复用同一个宿主引擎，成本很低 |

### 4.11 门禁与验收

**探针（新增）**：`scripts/voice-test.mjs`，假引擎 + 假音频。
覆盖：WAV 头正确（采样率/声道/位深/数据长度）、三类采集失败判定、9 类错误码映射、`voice-text.ts` 的前缀拒绝与光标平移、`UI_ARG_SPECS` 校验。

**单测（新增）**：
- `src/packages/voice/tests/volcengine.spec.ts`：错误码映射表（`voice.spec.ts` 测配置归一 / `voiceReady` / 失败文案）。
- `src/packages/ui-composer/ui/voice-text.spec.ts`：区间替换六种情形（空、首写、替换、用户前缀被改、用户后缀、删除）。

**界面截图**：`desktop/shots/` 加一条，跑 4 态 × 深浅两主题。

**人工验收清单（12 条）**：

1. 未配置 `voice:` 时按钮不显示。
2. 配置后点按钮，桌面弹系统麦克风授权；允许后开始录音。
3. 说话时胶囊显示波形，停止后显示「正在识别」。
4. 识别结果出现在光标处，不自动发送。
5. 再点按钮结束后，文字替换为最终结果。
6. 录音中打字：录音结束，最终结果替换语音文字，用户输入保留。
7. 录音中点发送：等最终结果写入后再发，发出去的是最终文本。
8. 录音中按 Escape：语音文字删除，用户后缀保留。
9. 静音录音：提示「没有收到麦克风声音」，不上传。
10. 端点返回 429：提示识别繁忙，输入框里的临时文字保留。
11. 识别中切会话：不串台，原会话草稿保留临时文字。
12. 深色/浅色、中文/英文下按钮与胶囊显示正确。

---

## 5 numa 工作树模式详细设计

### 5.1 核心模型

沿用 ZCode 的那一句话，落成 numa 的三个事实：

```text
worktree 只是会话的 cwd。

① 会话的身份是 uuid（不是目录）。存储路径 sessions/<slug(cwd)>/ 只是「文件放哪」。
② 会话的目录在出生时写死，之后不可变。worktree 会话与普通会话在地上一层没有区别。
③ 「这个会话属于哪个项目」在 numa 里没有这个字段，只能由 cwd 推导。所以 worktree 会话
   要回到原项目分组，只能靠新加的 worktree.repo 字段——这就是本设计唯一的新概念。
```

### 5.2 与 ZCode 的概念对照

| ZCode | numa 对应 | 差异 |
| --- | --- | --- |
| `workspace_key`（项目主目录） | 无。用 `session.worktree.repo` 代替，只用于展示 | numa 不需要选进程，所以不需要 workspace key |
| `tasks.root_path`（cwd） | `SessionMeta.cwd`（`src/core/session.ts:28`） | 同一个东西 |
| `tasks.worktree_root` | `SessionMeta.worktree.root` | numa 不做 monorepo 子目录那层，`root` 与 `cwd` 相同 |
| 创建记录（宿主内存） | `surfaces.worktree` 快照片段（宿主内存） | 同一思路，numa 走快照推送，不走事件订阅 |
| 删除租约 | 宿主内的一个 `Set<string>` | numa 单宿主单窗口，进程内锁就够 |
| CLI timeline part「已创建 worktree」 | 会话首轮追加一条 `note` 记录 | numa 的 jsonl 本来就有 `note` 类型 |
| `.worktreeinclude` | 同名同语法 | 完全照抄 |

### 5.3 落点清单

| 文件 | 动作 | 职责 |
| --- | --- | --- |
| `src/core/worktree.ts` | **新增** | 纯逻辑：受管根、bucket 命名、路径解析与归属判定、错误码、`.worktreeinclude` 匹配。零依赖，探针直接读 |
| `src/packages/worktree/index.ts` | **新增** | 宿主插件：建 / 删 / 列举、进度投影、`worktree` surface |
| `src/packages/worktree/git.ts` | **新增** | 调 `git worktree add/remove/list/prune`，复用 `src/core/git-exec.ts` |
| `src/packages/worktree/copy.ts` | **新增** | `.worktreeinclude` 清单计算与拷贝（含软链防线、写时复制） |
| `src/core/session.ts:26-43` | 改 | `SessionMeta` 加 `worktree?` 字段 |
| `src/core/session.ts:688`、`:741` | 改 | `create` 写入、`buildFromLog` 回读 |
| `src/core/session.ts:1950` | 改 | `forkSession` 加可选 cwd 覆盖 |
| `src/contract/session.ts` | 改 | `SessionSummary` 加 `worktree?`（摘要要带出去，侧栏才画得出） |
| `src/packages/session/index.ts:403-414` | 改 | `toSummary` 带出 `worktree` |
| `src/contract/runtime.ts` | 改 | `DscRuntime` 加 `createWorktreeSession` / `listWorktrees` / `removeWorktree` |
| `src/packages/runtime/index.ts` | 改 | 三个方法转调 `ctx.worktree` |
| `src/core/host-methods.ts:25`、`src/core/ui-methods.ts:94`、`:314` | 改 | 白名单与实参规格 |
| `src/packages/ui-sessions/ui/grouping.ts:193` | 改 | 分桶键从 `session.cwd` 换成「源仓库」 |
| `src/packages/ui-composer/ui/ui.tsx` | 改 | 底栏加 worktree 复选框；发送走 `createWorktreeSession` |
| `src/packages/ui-composer/ui/ui.tsx` | 改 | 创建进度的对话内卡片 |
| `src/packages/ui-sessions/ui/ui.tsx` | 改 | 管理弹窗（列 / 删 / 打开） |
| `locale/ui.zh.json` / `ui.en.json` | 改 | 文案 |

### 5.4 目录布局与受管判定

```text
<DSC_HOME>/worktrees/          （缺省 ~/.dsc/worktrees）
  <bucket>/                    4 位小写 hex，非递归 mkdir 原子占用
    <仓库名>/                  linked worktree，.git 是文件
```

**为什么不放在项目里（不像 numa 开发时那样用 `.worktrees/`）。**

| 放项目里 | 放 DSC_HOME 下 |
| --- | --- |
| 要么污染用户的 `.gitignore`，要么每次 `git status` 都看见一堆未跟踪目录 | 用户的仓库永远干净 |
| 每个项目一份，清理要跑 N 次 | 一条命令清全部，一眼看得见占多少磁盘 |
| 多项目同名目录会混 | bucket 隔离，路径可反查源仓库 |

**受管判定**（三条全中才算）：
1. 路径符合 `<根>/<bucket4>/<名字>` 两级布局；
2. 出现在源仓库的 `git worktree list --porcelain` 里；
3. 该目录的 `.git` 是**文件**（linked worktree 的标记）。

不满足的条目不显示、也不允许从 numa 里删除——用户自己建的 worktree 不归我们管。

### 5.5 创建流程

```text
1  界面：用户勾选「独立工作树」→ 点发送
   invoke('createWorktreeSession', [{ projectRoot, ref, firstInput }])
2  宿主：git rev-parse --show-toplevel（projectRoot）→ 源仓库根
   不是仓库 → 报 not-repository，界面保留草稿
3  git rev-parse --verify '<ref>^{commit}' → 起点 SHA
   失败 → invalid-start-ref
4  非递归 mkdir <根>/<随机4hex> → bucket
5  git worktree add --detach <bucket>/<仓库名> <SHA>   （超时 10 分钟）
   stdout/stderr 逐行追加到 surfaces.worktree 的创建记录
   失败 → 删 bucket → git worktree prune → 记录标 failed
6  按 .worktreeinclude 拷贝被忽略文件（见 §5.5.1）
   任一失败 → 回滚（remove --force）→ 记录标 failed / copy-failed
7  ctx.session.open(undefined, worktreeRoot)   ← 与 newSessionIn 同一条路
   会话 meta 写入 worktree: { repo, root, ref, sha }
8  会话首轮追加一条 note：已创建工作树 <路径>（从 <ref> 检出）
9  ctx.agent.followup(firstInput)              ← 与 submit 同一条内部路径
10 删除创建记录，释放阻止退出计数
```

**为什么建树和开会话要合成一个宿主方法。** 界面分两步调（先 `newSessionIn` 再 `submit`）会闪一个空会话：`newSessionIn` 完成后界面立刻切到新会话，此时首条消息还没发，用户看到空白对话再看到消息冒出来。合成一个方法后，界面在记录出现时就切过去，直到消息落地才切换，中间显示进度卡。

**失败后的三个操作**（照 ZCode `docs/git/worktree.md:153-157`）：

| 操作 | 行为 |
| --- | --- |
| 重试 | 删残留 → 重新建 |
| 不用工作树 | 在源仓库主目录建会话并发首条消息 |
| 放弃 | 删残留与记录，正文回到草稿 |

#### 5.5.1 `.worktreeinclude`

与 ZCode 完全同规则（`docs/git/worktree.md:132-147`）：

- 只在源仓库根有 `.worktreeinclude` 时才拷（gitignore 语法，一行一个模式）；
- 取值范围 = `git ls-files --others --ignored --exclude-from=.worktreeinclude` 与 `--exclude-standard` 的交集；
- 只拷普通文件，符号链接跳过；目标路径任一父目录是软链则整个创建失败；
- 不覆盖已存在文件；优先写时复制；并发 16；
- 进度写进创建记录：`Copied N files from .worktreeinclude`。

没有默认清单。numa 没有「本地覆盖说明文件」约定，凭空拷 `node_modules` 会让创建慢到不可用。

### 5.6 数据设计

**只加一个字段：**

```ts
// src/core/session.ts:26-43
export interface SessionMeta {
  id: string
  cwd: string
  createdAt: number
  title?: string
  origin?: 'subagent'
  parentSession?: string
  /**
   * 这个会话运行在 numa 管理的 worktree 里时才有值。
   * 为什么要存 repo：删掉 worktree 之后、或重启之后，只有它能回答「源仓库是哪个」，
   * 也才有办法把会话放回原来的项目分组（numa 没有 workspace key）。
   */
  worktree?: {
    repo: string       // 源仓库根（绝对路径）
    root: string       // worktree 根（绝对路径）
    ref: string | null // 检出起点：分支名 / tag / null = 当时 HEAD
    sha: string        // 起点 commit
  }
}
```

不落盘的三样：创建记录（宿主内存）、worktree 列表（每次问 git）、删除中的租约（宿主内存）。

**为什么不做存储迁移。** 会话文件仍放 `sessions/<slug(cwd)>/<id>.jsonl`（`src/core/session.ts:696`）。目录只是磁盘上的摆放，不影响身份；改它会牵动归档、删除、指针、清理一串逻辑，收益为零。

**为什么这个字段必须进 jsonl 首行而不是 sidecar。** sidecar（`~/.dsc/sessions/meta.json`）只放展示属性，且归档搬文件时不能跟着乱；「这个会话在哪个 worktree 里」是会话本身的执行环境事实，属于 jsonl。

### 5.7 侧栏归组与只读降级

**归组。** 现在按 `session.cwd` 分桶（`src/packages/ui-sessions/ui/grouping.ts:187`）。改成：

```ts
const key = session.worktree?.repo ?? session.cwd ?? t('group.unspecified')
```

于是 worktree 会话回到源项目的分组里，组的标题仍是源目录名。会话行右侧加一个分支图标 + `<仓库名> · <bucket>`（bucket 从 worktree 路径解析，不额外存）。

**只读降级（必须新写）。** worktree 目录被用户手动 `git worktree remove` 或删掉之后：

- 现在：新建会话才检查目录（`src/packages/session/index.ts:389-400`），**恢复老会话不检查**。用户会点开一条会话、发消息、然后收到一堆 `ENOENT`。
- 要做：会话可用性 = `existsSync(meta.cwd)`，为假时输入框换成一行说明「工作目录已不存在：<路径>」，禁用发送，但保留查看历史、重命名、删除、归档。判断按 `meta.cwd`，不按 `worktree.root`——万一用户把目录挪了回来，它就该恢复。

这个降级对普通会话同样有价值，属于顺手补齐。

### 5.8 删除

删除是最容易出事的地方。numa 的删除比 ZCode 简单，因为只有一个宿主进程，但**会话是并发的**（一个宿主托管多条会话，`src/packages/agent/index.ts:46-47`）。

**拒绝条件（任一命中即拒）：**

| 条件 | 判据 |
| --- | --- |
| 有会话正在跑这一轮 | 该会话的回合状态是 working |
| 有会话有排队输入 | 那个会话的 inbox 非空 |
| 有后台作业 / 终端在这个目录 | 后台作业表的 cwd |
| 有未提交改动，且用户没勾「丢弃改动」 | 对该 worktree 跑 `git status --porcelain` |

**顺序（每一步失败都停住，不继续）：**

```text
1  取锁（进程内 Set<worktreeRoot>）；已在删除中 → 直接拒
2  列出 cwd 落在这个 worktree 里的全部会话（含 origin='subagent' 的队友会话）
3  逐个检查忙闲；任一忙 → 拒，锁保持到操作结束
4  没有未提交改动，或用户已确认丢弃
5  git worktree remove <path>（不带 --force 时 git 自己会拒带改动的树）
6  rmdir bucket（空才删，非空保留现场）
7  释放锁
```

**为什么要单独看队友会话。** 子代理共享父会话 cwd（`src/packages/subagent/index.ts:1470`），且它们不进「上次会话」指针。只看用户正在看的会话，会在队友还在 worktree 里改代码时把目录删掉。

**为什么不加审批卡。** 建和删都是用户自己在界面上点的，不是模型要动手。审批卡的语义是「模型请求越权」，用在这里只会让每次建树多一次点击。但如果以后加「模型可调用的 worktree 工具」，那条必须走审批（`src/core/dock-ops.ts:14-16` 的分档口径）。

### 5.9 fork 到 worktree

numa 的分叉只复制日志（`src/core/session.ts:1950`），新会话的 cwd 直接抄源会话（`:1979-1980`）。改成可选覆盖：

```ts
forkSession(filePath: string, beforeUserMessage: number, cwd?: string, worktree?: SessionMeta['worktree']): string
```

`cwd` 与 `worktree` 同时给才有意义。界面侧：分叉菜单加一项「在新工作树中分叉」，流程与 §5.5 相同（先建树，再 fork 到那个目录）。

**第一版带不带未提交改动？** 建议带，理由：不带的话用户会以为改动丢了。实现就是 ZCode 那套（`gitWorktreeRepo.ts:244-290`）：读已暂存/未暂存补丁 + 未跟踪文件，在新树里 `git apply --index` / `git apply`，补丁文件写在 bucket 里、用完就删。因为两边基于同一 SHA，不会冲突。

这条可以放到第二版。第一版先做「分叉到新树、只带已提交内容」，菜单文案写清「不带未提交的改动」。

### 5.10 与既有机制的关系

| 机制 | 关系 | 证据 |
| --- | --- | --- |
| 沙箱 | 可写根按会话 cwd 算，worktree 会话自动只在树内可写 | `src/packages/sandbox/index.ts:1083-1090` |
| checkpoint | 影子仓库按 cwd 哈希分目录，自动隔离，回合标签互不影响 | `src/packages/checkpoint/shadow.ts:107-131` |
| 文件树 / git / 终端 | dock 的 `baseCwd()` = 当前会话 cwd，自动作用在 worktree | `src/packages/desktop-dock/index.ts:380-386` |
| 分支切换 | dock 的 `git-checkout` 走 `baseCwd()`，在 worktree 里新建/切换分支不会动主检出 | `src/packages/desktop-dock/index.ts:669-676` |
| 审批 | 写类 op 的审批卡带 cwd，用户看得见这次动的是哪棵树 | `src/packages/desktop-dock/index.ts:402-429` |
| 子代理 | 共享父会话 cwd，天然落在同一棵 worktree 里；**不要**再给队友叠加一层 worktree | `src/packages/subagent/index.ts:1470` |
| `@` 补全授权范围 | `workspaceRoots` 只影响补全与面板授权范围，不影响会话归属。worktree 路径不在其中时，只有「越界读写」那条拒绝会触发；dock 的 `inside` 检查用的是 cwd，不是 `workspaceRoots` | `src/core/config.ts:145-158`、`src/packages/desktop-dock/index.ts:165` |

**需要实测确认的一条**：worktree 在 `~/.dsc/worktrees/` 下，不在用户配置的 `workspaceRoots` 里。理论上 dock 的 `inside(cwd)` 与沙箱的 `canWrite(path, cwd)` 都只看 cwd，所以不受影响；但要跑一次实机验证（建树、在树里改文件、提交、看文件树）。如果被拒，就把 worktree 根加进 `workspaceRoots` 的运行时视图（只读追加，不写配置文件）。

### 5.11 界面

**入口一：输入区底栏的复选框。** 位置在分支钮右边，与分支钮同高（numa 的底栏已经挤，所以做成图标+文字的小胶囊，不另起一行）。勾上后，分支钮变成「从哪个分支检出」——**不切换本地分支**，只记录起点。这一条必须写提示，否则用户会以为主检出被切了。

**入口二：对话内的进度卡。** 发送后立刻出现一张卡，标题「正在创建工作树」，下面滚 git 输出（等宽字体，最多保留末尾 32KB）。创建完成后卡片留在会话首轮，可展开回看——它就是 §5.5 第 8 步那条 `note`。

**入口三：管理弹窗。** 侧栏项目行的右键菜单 → 「工作树」。列：名字、路径、分支或 detached、HEAD 短 SHA、有无改动、哪些会话在用。操作：打开会话、复制路径、删除、移除记录（目录已被用户删掉时）。

**状态怎么推给界面。** 用 surface，不用事件：

```ts
// src/contract/runtime.ts 的 RuntimeSurfaces 加一格
worktree: {
  /** 正在创建 / 失败的记录；空数组 = 空闲 */
  creations: WorktreeCreationView[]
  /** 这个项目下 numa 管理的 worktree 列表（按需拉，不轮询） */
  list: ManagedWorktreeView[]
}

interface WorktreeCreationView {
  id: string
  repo: string
  phase: 'creating' | 'starting-session' | 'failed'
  worktreePath: string | null
  output: string        // 末尾 32KB
  error: { code: string; detail?: string } | null
}
```

登记方式照 `src/packages/git/index.ts:191-197`：`ctx.effect(() => ctx.surfaces.register('worktree', read))`。git 输出每来一行就改一次记录，界面跟着重渲染——创建本身只持续几秒，这个量级可以接受。若要更省，把输出累积到 200ms 推一次。

### 5.12 门禁与验收

**探针（新增）**：`scripts/worktree-test.mjs`，用临时仓库（`git init` + 一次提交）。
覆盖：bucket 命名与解析、归属判定三条、`.worktreeinclude` 交集计算、软链父目录拒绝、创建/删除/列举、非仓库与无效起点报错、`SessionMeta.worktree` 序列化往返。

**单测（新增）**：
- `src/packages/worktree/tests/worktree.spec.ts`：纯逻辑（布局、解析、错误码）。
- `src/packages/worktree/tests/*.int.spec.ts`：真 git 调用，归 integration 层（照 `docs/testing-deviations.md:86` 的规矩：真进程 + 短超时容易假红，必须进 integration）。

**人工验收（16 条）**：

1. 勾选后发送：发送前不建任何目录；发送后先出进度卡，再出会话。
2. 会话 cwd 是新树，`git worktree list` 能看到它，主检出不变。
3. 非 git 项目：复选框不显示。
4. worktree 模式下选另一个分支：本地 checkout 分支不变，新树从该分支检出。
5. 会话里看文件树 / git 面板 / 终端：都作用在树里（不是主检出）。
6. 在树里新建并切换分支：主检出不变。
7. 树里改文件、提交：checkpoint 与主检出互不影响。
8. 侧栏：worktree 会话归在源项目组下，行上有分支图标。
9. 重启 numa 打开该会话：正常冷恢复，cwd 还是树。
10. `.worktreeinclude` 列 `.env`：新树里有同样的 `.env`。
11. 没有 `.worktreeinclude`：不拷任何被忽略文件。
12. 创建失败（无效起点）：显示 git 原文，「放弃」后不留目录和会话，草稿恢复。
13. 删除干净空闲的树：目录和 bucket 都消失，会话变为只读提示。
14. 有未提交改动时删除：被拒；勾「丢弃改动」后允许。
15. 会话正在跑时删除：被拒，会话继续跑。
16. 队友会话还在树里时删除：被拒（不能只查用户正在看的会话）。

---

## 6 分批实施

按「能独立验收」切，每批都能单独合。

| 批次 | 内容 | 改动面 | 验收 |
| --- | --- | --- | --- |
| B1 | `src/core/worktree.ts` + 探针 | 1 新文件 + 1 探针 | `scripts/worktree-test.mjs` 全绿 |
| B2 | 工作树插件（建/删/列）+ 三个宿主方法 + 白名单 | 1 新包 + 5 处白名单 | 探针 + `typecheck` + `check-core` |
| B3 | `SessionMeta.worktree` + `forkSession` 加 cwd + 摘要带出 | `core/session.ts`、`contract/session.ts`、session 插件 | 序列化往返单测 + 老会话兼容 |
| B4 | 界面：复选框、进度卡、管理弹窗、侧栏归组 | ui-composer、ui-sessions、文案 | `check:ui` + 截图 + 人工 16 条 |
| B5 | 只读降级（cwd 不存在） | session 插件 + ui-composer | 手工删目录后打开会话 |
| V1 | `src/core/voice.ts` + 探针（零依赖，纯逻辑） | 1 新文件 + 1 探针 | `scripts/voice-test.mjs` |
| V2 | voice 插件（引擎 + 设置分区）+ 两个宿主方法 | 1 新包 + 白名单 + 事件 | 假引擎单测 |
| V3 | 采集（WAV）+ 桌面权限处理器 | `ui/voice.ts`、`desktop/electron/main/index.ts` | 桌面实机点一下能录 |
| V4 | 语音文字协议 + 状态机 + 按钮 + 文案 | ui-composer | `check:ui` + 单测 + 人工 12 条 |

B1-B3 与 V1-V2 互不依赖，可以并行；B4 与 V4 都动 `ui-composer/ui/ui.tsx`，要串行或提前切好位置（V4 加按钮在底栏右侧，B4 加复选框在分支钮右侧，物理位置不冲突，但同一个文件要协调）。

---

## 7 不做与风险

### 7.1 明确不做

| 不做 | 理由 |
| --- | --- |
| 实时流式识别 | 没有 ASR 服务，自造协议成本不成比例（§4.1） |
| TUI 录音 | 无浏览器麦克风，要另起录音子进程；跨平台成本高 |
| 手机远控的语音 | `REMOTE_SHELL_METHODS` 不放行，按钮不出现 |
| 任务在本地与 worktree 之间迁移 | cwd 出生即定（`src/packages/session/index.ts:99-114`），迁移要改这条铁律 |
| 自动清理工作树 | 删了就丢改动，只能人点 |
| 创建记录写盘、重启恢复 | 第一版按内存处理；中断后由管理弹窗清残留 |
| 模型可调用的 worktree 工具 | 要另做一套「任务附加 worktree」的记录表，第二版再说 |

### 7.2 风险

| 风险 | 影响 | 处置 |
| --- | --- | --- |
| worktree 不在 `workspaceRoots` 里，可能被越界检查拦 | 树里改不了文件 | B2 阶段先实测；被拒就把树根加进运行时视图 |
| 新树没有 `node_modules`，项目跑不起来 | 用户以为功能坏了 | 文档 + 进度卡里明确写「依赖需要在新树里自行安装」；`.worktreeinclude` 是唯一出口 |
| 一次 checkout 大仓库要几十秒 | 用户以为卡死 | 进度卡实时滚 git 输出；超时放宽到 10 分钟 |
| 队友会话共享父 cwd，删树时被漏查 | 目录删除时队友还在写 | 删除前按 cwd 前缀列全部会话，含 `origin='subagent'` |
| 界面两处同改 `ui-composer/ui/ui.tsx` | 合并冲突 | B4 与 V4 串行，或先合 V4 |
| 语音识别文本质量 | 用户不满意 | 端点可换（配 provider），不做本地兜底 |

---

## 8 证据索引

**ZCode 语音输入**：`packages/services/src/voice-input/{contract.ts,voiceInputService.ts}`、`packages/ui/src/voice-input/{adapters/pcmCapture.ts,ui/useComposerVoiceInput.ts,ui/VoiceInputControls.tsx,ui/useVoiceInputShortcut.ts}`、`packages/ui/src/LexicalChatInput.tsx:574-670`、`docs/chat/composer-voice-input.md`、`packages/desktop/test/e2e/ui-shell/composer/composer-voice-input.test.ts`。

**ZCode 工作树**：`docs/git/worktree.md`、`packages/shared/src/managed-worktree/layout.ts`、`packages/services/src/git/managed-worktree/gitWorktreeRepo.ts`、`packages/services/src/managed-worktree-tasks/{service.ts,removal-gate.ts,contract.ts}`。

**numa 现状**：`src/core/session.ts:26-43`、`:1950`、`:1979-1982`；`src/packages/session/index.ts:93-129`、`:389-400`、`:403-414`；`src/contract/snapshot.ts:158`；`src/packages/runtime/index.ts:139-166`；`src/packages/desktop-dock/index.ts:165`、`:380-386`、`:402-429`、`:606`、`:669`；`src/core/dock-ops.ts:30-48`；`src/core/host-methods.ts:25-147`；`src/core/ui-methods.ts:94`、`:314`；`src/packages/ui-composer/ui/ui.tsx:135-139`、`:221-232`、`:373-460`、`:861-872`；`src/packages/ui-sessions/ui/grouping.ts:187`；`src/packages/git/index.ts:191-197`；`src/packages/surfaces/index.ts`；`src/packages/sandbox/index.ts:1083-1090`；`src/packages/checkpoint/shadow.ts:107-131`；`src/packages/subagent/index.ts:1470`；`src/core/git-exec.ts:27-62`；`src/core/attachments.ts:13-14`；`src/core/config.ts:37-51`、`:145-158`；`desktop/electron/main/dock.ts:94`；`desktop/electron/main/index.ts:417-419`、`:1486`。

---

## 9 实施进度与踩过的坑（第一批，2026-12-05）

### 9.1 已落地

| 文件 | 内容 |
| --- | --- |
| `src/core/worktree.ts` | 布局、受管判定、`-z` 清单解析、拷贝清单求交、失败归因。零依赖（只用 `node:path`） |
| `src/core/voice.ts` | 错误码、采集判定、WAV 头、语言映射、文案键。**零 import**（浏览器与宿主共用） |
| `src/packages/worktree/{index,git,copy,sessions}.ts` | 建树 / 删树 / 列表 / `.worktreeinclude` 拷贝；判断规则抽在 `sessions.ts` 便于单测 |
| `src/contract/worktree.ts` | 界面读的进度面、列表行、三个动作的签名 |
| `src/core/session.ts` | `SessionMeta.worktree`（含 `normalizeSessionWorktree` 容错）、`SessionSeeds.worktree`、`forkSession` 的 cwd 覆盖 |
| 白名单 | `host-methods.ts` / `ui-methods.ts`（含实参规格）/ `services/types.ts`；手机远控不放行 |
| 探针 | `scripts/worktree-test.mjs`（44 条）、`scripts/worktree-e2e-test.mjs`（30 条，真宿主 + 真 git）、`scripts/voice-test.mjs`（46 条） |
| 单测 | `src/packages/worktree/tests/worktree.spec.ts`（25 条）、`src/packages/voice/tests/voice.spec.ts`（15 条）、`src/packages/ui-composer/ui/voice-insert.spec.ts`（6 条） |

**第二批（2026-12-05，界面与语音）**

| 文件 | 内容 |
| --- | --- |
| `src/packages/ui-sessions/ui/grouping.ts` | 侧栏按 `worktree.repo` 归组（+3 条行为测试） |
| `src/packages/transcript/index.ts` + `contract/runtime.ts` | 快照加 `cwdMissing`；输入区据此换成只读说明 |
| `src/packages/ui-composer/ui/ui.tsx` | 独立工作树复选框、创建进度卡、语音按钮与三态、发送走 `createWorktreeSession` |
| `src/packages/voice/*` | 配置（`config.yaml` 的 `voice:` 段）、引擎（OpenAI 兼容 multipart）、服务（票据取消）、`surfaces.voice` |
| `src/packages/ui-composer/ui/voice.ts` | 页面侧采集（AudioWorklet → PCM）、上传、`insertAtCaret` |
| `src/core/config.ts` + `migrate.ts` | `voice:` 段的解析（只搬原文，判据在插件里） |
| `desktop/electron/main/index.ts` | 主窗口的麦克风权限闸（只放 `media`） |

### 9.2 还没做

分叉到新工作树的入口、工作树的管理弹窗与全局设置页已在第二批 / 第三批落地（见 §11）；第三批还补了起点 ref 选择、分叉带入未提交改动、占用测量与删除前终端检查。仍未做：TUI 的全局工作树设置页（桌面端设置提供）、录音波形、手机的语音链路。

### 9.3 五处设计修正（都是探针逼出来的）

1. **`git check-ignore -z` 用不了。** 它对 `-z` 要求配 `--stdin`，而我们这层执行口不接 stdin，
   真跑就是 `fatal: -z only makes sense with --stdin`。改成两次 `ls-files` 求交
   （`includeCandidatesArgs` + `ignoredCandidatesArgs` → `pickIncludedFiles`）：一次进程而不是
   每 64 条一个进程，也更快。设计稿 §5.5.1 里的「`check-ignore` 过滤」作废。
2. **快照片段少一行就整片缺席，而服务照样在。** `ctx.effect(() => ctx.surfaces.register(...))`
   在重写插件时被我弄丢，结果 `ctx.get('worktree')` 有值、`surfaces.ids` 里却没有 `worktree`，
   界面永远看不到创建进度。这条只有起宿主才抓得到——包级单测与类型检查都是绿的。
3. **git 打印的路径是正斜杠，直接存会埋雷。** `rev-parse --show-toplevel` 给
   `C:/Users/.../repo`，写进 `meta.worktree.repo` 后与别处算出来的 `C:\Users\...\repo` 永远不等。
   修法：`resolveSourceRepo` 里 `resolve()` 归一；清单成员比对改用 `isSamePath`（按路径段、
   Windows 不分大小写），不用字符串相等。
4. **首条消息之前，新会话不在 `sessions` 列表里。** `listSessions()` 会跳过「没有对话」的会话
   （`hasConversation` 的规矩）。于是刚建好的工作树会话「谁也没在用」，删除检查会当场放行。
   修法：`sessionRows()` 把 `ctx.session.current()` 补进去。
5. **Windows 上 `git worktree remove` 会偶发失败并留下半截目录。** 现在的做法：在**源仓库**里
   执行（工作树自己的 `.git` 可能已被删，以它为 cwd 会得到 `not a git repository`）、失败重试
   三次（隔 250ms）、登记没了就算成功、最后再 `cleanupWorktreeDirectory` 补一刀删残留。


---

## 10 第二批：界面与语音落地时的四处简化（2026-12-05）

设计稿写的是「理想形态」，落地时为了把这一批收在同一条可验收的线上，改了四处。每一条都写清
放弃了什么、为什么，免得下一批有人以为漏了。

1. **不做「语音文字受管区间」（§4.7 作废）。** ZCode 那套 `beginVoiceText / setVoiceText /
   endVoiceText` 是给**流式**服务的：临时结果要整段替换、还要和用户正在打的字抢同一个编辑器。
   这一版是批量识别，一次只回来一段最终文本，插一次就完了——只需要 `insertAtCaret`（纯函数，
   六条单测）。等做流式那天再回来补区间协议。
2. **不做识别进度的 SSE 事件（§4.6 的 `voice-progress` 作废）。** 上传与识别都在页面这一侧
   发起，本地状态（`recording` / `transcribing`）已经说得清「现在到哪一步」，再加一条事件通道
   要多改五处（ui-events / webserver / remote / host-channel / remote-web），收益只有一个转圈。
3. **WAV 头只在宿主拼。** 页面传裸 PCM + `format: { sampleRate, channels }`，宿主用
   `core/voice.ts` 的 `buildWavHeader` 补 44 字节。理由：头只有一处实现（探针逐字节钉住）；
   两份实现里错一份，本地听着完全正常、端点只回「不支持的格式」——这是最难查的一类失败。
4. **配置放 `config.yaml` 的 `voice:` 段，不另做设置页。** 转写用的是你已经在用的 provider
   （`baseUrl` + `apiKey`），而配端点本来就要打开这个文件；再教用户去 `plugins.json` 填一遍
   模型名，等于为一个字段多造一个概念。设置页那种分区留给需要「只写不读」密钥的功能

---

## 11 第三批：工作树设置区与 ZCode 对齐（2026-12-20）

本轮按用户要求「为 numa 添加 worktree 设置区，参考 ZCode」，并把 numa 工作树与 ZCode
（参考仓库的 worktree 文档 §3.10 / §3.11）的功能差距一并补齐。没有改核心模型（worktree 仍是
会话 cwd），只加了管理面与创建 / 分叉的缺口：

| 面 | 新增 / 改动 | 位置 |
| --- | --- | --- |
| 全局列举 | `listWorktrees` 的 `repo` 改为可选；省略时扫 `<DSC_HOME>/worktrees/<bucket>/<name>`，再用会话元数据里的 `worktree.repo` 调 `git worktree list` 合并，目录已缺失的失效登记也会列出；补 `createdAt`（`.git` mtime）、`commitSubject`（HEAD 提交说明）与 `sourceMissing` 字段 | `src/packages/worktree/{index,inventory,git}.ts`、`src/contract/worktree.ts` |
| 占用与时间 | 新增 `measureWorktree({ path })`：逐棵 `lstat` 累加文件大小、取最大 mtime，不跟随符号链接；设置页逐棵串行调用、全部算完才出合计 | `src/packages/worktree/inventory.ts`、`ui-settings/ui/worktrees.tsx` |
| 设置 → 工作树 | 新设置分区 `worktrees`（worktree 插件注册 `{ inSettings: true }`，`custom: true`，order 45），`ui-settings` 手画并对齐 ZCode 条目：按源仓库分组与筛选（含筛选空态）、刷新、空态 / 错误重试、创建中记录与「创建中」标签（创建中行不显示删除）、标题取最早会话 / 无会话时 `<仓库名> · <bucket>`、分支行带提交说明、状态标签（有改动 / 目录缺失 / 源仓库不存在 / 无会话）、占用与创建 / 修改时间、单个会话直开 / 多会话弹出列表（含已归档标记）、目录缺失直接「移除记录」（不确认，失败留行内）、删除确认（目录 / 忽略文件 / 具体警告 / 会话只读分行）、行尾「更多操作」菜单（打开目录 / 复制路径）、行内错误 | `src/packages/worktree/index.ts`、`src/packages/ui-settings/ui/{worktrees.tsx,ui.tsx}`、`locale/ui.*.json` |
| 删除约束 | `removalRefusal` 加终端检查与「源仓库已不存在且还有会话在用」拒绝（后者与 ZCode §3.11 同口径）；`desktop-dock` 记录 `term-spawn` 初始目录并暴露 `terminalsUnder(root)`；删除前有终端开着即拒 | `src/packages/worktree/sessions.ts`、`src/packages/desktop-dock/index.ts` |
| 失效 / 缺失清理 | `resolveManaged` 支持 repo 提示与会话元数据兜底；目录缺失时 `removeWorktree` 走 prune；源仓库缺失时只删受管目录；`ui-sessions` 弹窗与 TUI 浮层同步支持「移除记录」 | `src/packages/worktree/index.ts`、`ui-sessions/ui/ui.tsx`、`tui/app/WorktreeOverlay.tsx` |
| 起点 ref 选择 | 勾上 worktree 后分支钮进入「起点选择」模式：列本地分支 + 当前 HEAD，选中只记 ref，不切当前分支、不走 `git-checkout` 审批；发送时带 `ref` 给 `createWorktreeSession` | `src/packages/ui-composer/ui/{ui,branch-menu}.tsx` |
| 分叉到新工作树 | `forkSession(path, index, { worktree: { ref?, carryChanges? } })` 走 `worktree.forkSession`：新树按源会话 HEAD 或指定 ref 检出；`carryChanges` 读暂存 / 未暂存补丁 + 未跟踪文件并应用 / 拷贝到新树；侧栏分叉选择器加勾选项 | `src/packages/worktree/{index,git,copy}.ts`、`src/packages/runtime/index.ts`、`ui-sessions/ui/ui.tsx` |
| 白名单与本地化 | `measureWorktree` 进 `host-methods` / `ui-methods`（含实参规格）/ `services/types` / runtime；`forkSession` 第三参可省 JSON 规格；worktree 包补 `locale/ui.zh.json` / `ui.en.json`，TUI `CUSTOM_HINTS.worktrees` 一行引导 | `src/core/{host,ui}-methods.ts`、`tui/app/settings-model.ts` |
| 测试 / 探针 | `scripts/worktree-test.mjs` 补源仓库反推 6 条（50/50）；`tests/{worktree,inventory,fork-changes}.spec.ts` 补终端拒删、盘点测量、真 git 源仓库反推与改动搬运；新增 `ui-settings/ui/worktrees.spec.tsx`、`ui-composer/ui/{branch-menu-worktree,worktree-ref}.spec.tsx`、`ui-sessions/ui/page.spec.tsx` 分叉选项 | `scripts/`、`src/packages/**/tests`、`src/packages/**/ui/*.spec*` |

**明确不做的**（与 ZCode 的差异，都是 numa 没有对应物）：
- 多设备选择 / 远端设备上的工作树（numa 是单宿主进程，没有 ZCode 的 Source Server 设备模型）；
- 后台异步删除与删除记录（numa 单宿主同步删除，失败直接回行内错误，不落删除租约）；
- 编辑器偏好 / 在编辑器中打开（numa 只提供系统默认打开目录与复制路径）；
- 创建失败的「重试 / 不用工作树 / 放弃」三按钮（numa 仍是回滚 + 输入区错误提示，重试 = 再发一次）。

另外两处**没做**的，别当成 bug：录音波形（只有「正在录音」的提示）、手机的语音链路
（`REMOTE_SHELL_METHODS` 不放行，手机端不画麦克风钮）。分叉到新工作树、工作树管理弹窗与全局设置页已在第二批 / 第三批落地（见上表）。
