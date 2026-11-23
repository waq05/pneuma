# 图像 / 视频生成 + OCR 识图：实施设计

> 状态：**待拍板**（2026-11-22）。本文只做调研与设计；没有写代码、没有跑构建、没有提交。
>
> 已拍板的五件事：① 做在 Pneuma 仓库；② 生成侧做成可插拔协议适配层，视频先带「JSON 模板适配器 + 即梦/Seedance 一家」；③ OCR 三引擎都要（视觉模型 / Windows 本地 / 云 OCR）；④ 两个新包**默认关**；⑤ 生成结果**默认不回喂模型**。
>
> 开工姿势：从 `dev`（当前 `.worktrees/dev` 在 `cedc8622`）拉 `feat/media-gen`，用独立工作树。**主检出** `D:\dsc` 现在在 `wip/main-checkout-20261119`，有 21 个未跟踪文件（`check-*.log`、`coverage-*.log`、`gates-w14.log` 等），提交前别把它们带上。
>
> 落地状态（2026-11-22 补记）：本文写于集成分支落地前（dev@cedc8622 之前的检出），行号以实施时分支为准；批 0–3 已于 2026-11-22 落地，实际实现细节以 `src/packages/media-gen/`、`src/packages/ocr/`、`src/packages/ui-transcript/ui/tool-card/media-*.tsx` 为准。

## 0 一句话

新增两个功能包 `media-gen`（文生图 / 文生视频 + 可插拔协议适配层）与 `ocr`（三引擎识图），并在 `ui-transcript` 加一种 `media` 工具卡；生成物进附件仓库、卡片只带同源引用，密钥进 `credentials.yaml`。**不动 `src/core/**`、不动 `session-core/loop.ts`、不改协议消息格式。**

## 1 目标与非目标

**目标**

1. 配好 API 后，模型能调 `generate_image` / `generate_video`，结果以图卡 / 视频卡直接出现在会话区；刷新、重开、重放都在。
2. 协议可插拔：内置 OpenAI 兼容图片协议、异步任务 JSON 模板协议、即梦/Seedance 专用适配器；第三方插件能注册新协议，不改主包。
3. OCR 一个工具 `ocr_image`，三引擎可切、可回落。
4. 密钥不回显、不写 `plugins.json` 明文、不进会话日志。

**非目标（本期不做，写清免得误会）**

- TUI 里看图 / 看视频：TUI 只显示文本与路径（`src/packages/tui/app/ToolCard.tsx` 只画文本）。
- 图生图、视频首尾帧、参考图编辑、局部重绘。
- 转码、抽帧、压缩：仓库没有 ffmpeg / sharp 依赖，不做（`package.json:43-80`）。
- 实时百分比进度条：只有里程碑提示；真进度面要另加 `ctx.surfaces` + 界面组件，成本翻倍。
- 内容审核：由服务商负责，本机不做过滤。
- 云 OCR 首版只接一家，另两家留接口。
- 手机远控页的媒体卡：已随手机壳落地（本仓 2026-11-23 批次），不再是待做项。
- 展示动画、转场等细节。

## 2 现状（只列这次要依赖的）

| # | 事实 | 证据 |
|---|---|---|
| 1 | 输入侧（贴图 / 视频 / 文件）已完备，**输出侧为零**：没有生成工具，也没有媒体结果卡 | 附件仓库 `src/core/attachments.ts:226-245`；请求期投影 `src/core/session.ts:214-240` |
| 2 | 工具返回的 `images` **只给模型看，界面不显示**：`tool/result` 事件没有图片字段，适配层只取文本，工具卡只画文本 | `src/core/events.ts:80`；`src/adapter/transcript.ts:830-874`；`src/packages/ui-transcript/ui/tool-card/factory.tsx:650-676` |
| 3 | `presentation` 卡片槽**端到端已通**：落盘、刷新重放、按 callId 缝回工具卡都是现成的，`web_search` 是范例 | `src/core/tools.ts:85-99`；`src/packages/session-core/loop.ts:759-785`；`src/core/session.ts:1026`、`:1036`；`src/adapter/transcript.ts:889-900`、`:459-463`；`src/packages/web-search/index.ts:433-460` |
| 4 | 附件仓库可被内置包直接复用，同源路由**支持 Range**（视频拖进度条靠它） | 先例 `src/packages/superagent/sources/feishu-image.ts:41-42,63`；路由 `src/core/ui-server.ts:193-241` |
| 5 | 视频播放有先例（用户附件卡）；图片有现成灯箱组件 | `ui-transcript/ui/rows/user-row.tsx:39`；`ui-primitives/ui/image-lightbox.tsx` |
| 6 | 设置分区控件模板齐全（switch / number / select / text / rows / info / button），持久化走 `writePluginConfig` | 模板 `src/packages/image-diet/index.ts:75-110`；`rows` 渲染 `src/packages/ui-settings/ui/ui.tsx:15-16` |
| 7 | 密钥有正道：读 `resolveCredentialRef`（环境变量 → `~/.dsc/credentials.yaml` → dsh 凭据），写 `writeProviderKey`（进 credentials.yaml，mode 600） | `src/core/config.ts:352`；`src/core/config-store.ts:305-322`；先例 `src/packages/web-search/index.ts:16,125-132` |
| 8 | OCR 现在是零：`read_image` 只是把图递给模型（且只在 minimal 模式），`image-diet` 只裁历史图；全仓无 tesseract / paddle 依赖 | `src/packages/tools-default/image-tool.ts:33-61`；`src/core/image-diet.ts`；`package.json:43-80` |
| 9 | 新功能包是机械流程：建三件（package.json / cordis.patch.yml / index.ts），`pnpm build` 自动进 `@pneuma/base`；README 两段、`tests/*.test.mjs`、locale 是硬门禁 | `docs/plugin-development.md:347-360`；`scripts/build-packages.mjs`；`scripts/plugin-standard-check.mjs:8-30` |

**两条关键结论**

- 生成结果**不能**走「工具返回图」那条路：`tool/result` 事件与工具卡契约里都没有图片字段。必须走 `presentation` + 新卡。
- `presentation` 的落盘 / 重放 / 缝回已通，所以**宿主侧零改动**；唯一要动的是界面壳的一个工具卡形态。

## 3 总体设计

### 3.1 组件

```
宿主进程
├─ @pneuma/media-gen（新）
│   ├─ 工具：generate_image / generate_video
│   ├─ 适配器注册表 + 内置 openai-images / async-template / jimeng-seedance
│   ├─ 设置分区 media-gen（服务表、密钥、超时、回喂开关、测试连接）
│   └─ 对外服务 provide('mediaGen', { registerAdapter, listAdapters })
├─ @pneuma/ocr（新）
│   ├─ 工具：ocr_image
│   ├─ 引擎：vision / windows / cloud + 回落链
│   ├─ 设置分区 ocr
│   └─ 对外服务 provide('ocr', { registerEngine, listEngines })
└─ 附件仓库（已有）：生成物落盘、同源 URL、Range

界面
└─ @pneuma/ui-transcript（改）：media 卡（图片网格 / 视频播放器 / 降级下载卡 / 失败态）
```

两个包都默认关（`cordis.patch.yml` 的行写 `disabled: true`），并标 `experimental: true`，先落「实验」档。

### 3.2 数据契约

工具返回（`ToolOutput`，形状见 `src/core/tools.ts:94-114`）：

```ts
return {
  text: '已生成 1 张图：1024×1024，PNG 128 KB',
  presentation: {
    call:   { card: 'media', kind: 'image', prompt: '…', model: '…', provider: '…' },
    result: { card: 'media', kind: 'image', items: [{ sha, url, mime, bytes, name }] },
  },
}
```

约束：

- 只带 `url`（`/api/attachments/<sha>?name=…`）与元数据，**不带 base64**；`presentation` 会原样落进 jsonl（`src/core/session.ts:1036`）。
- **卡片数据里绝不放密钥**：`presentation` 不经过密钥遮红链（`src/core/tools.ts:81-84`），工具文本会过。
- 失败时不返回卡片：`throw`（工具卡按失败态显示原因）；另一种做法是返回 `card:'media'` + `state:'failed'` + 一句人话。两选一在批 2 实现时定（附录 A 两种形状都给了）。
- 卡片数据必须**纯数据、重放可重建**：它参与会话重放判等（`src/packages/transcript/index.ts:444-467` 的 `shape()` 不剔除 `presentation`）。

适配器接口（宿主半）：

```ts
export interface MediaGenInput {
  prompt: string
  size?: string            // '1024x1024' / '16:9' 由适配器解释
  count?: number
  durationSeconds?: number
  negativePrompt?: string
  referenceImage?: string  // 第一版只透传，不承诺所有适配器支持
}

export interface MediaGenResult {
  items: { bytes: Buffer; mime: string; name: string }[]
  text: string             // 给模型看的一句结论
}

export interface MediaGenAdapter {
  id: string               // 设置页协议下拉的取值
  label: string
  kind: 'image' | 'video'
  generate(
    input: MediaGenInput,
    ctx: { config: Record<string, string>; signal: AbortSignal; onProgress?: (note: string) => void },
  ): Promise<MediaGenResult>
  test?(ctx: { config: Record<string, string>; signal: AbortSignal }): Promise<string>
}
```

OCR 引擎接口：

```ts
export interface OcrInput { imagePath: string; mime: string; lang?: string }
export interface OcrResult { text: string; engine: string; ms: number }
export interface OcrEngine {
  id: 'vision' | 'windows' | 'cloud' | string
  label: string
  available(): Promise<boolean>
  recognize(input: OcrInput, ctx: { signal: AbortSignal }): Promise<OcrResult>
}
```

### 3.3 存储、密钥、安全

- **生成物**：`attachmentStore().save(name, bytes)` 拿元数据（sha / url / path / bytes / mime）。图片上限 20MiB、视频 200MiB 沿用（`src/core/attachments.ts:49-52`）；同字节自动去重。
- **密钥**：每个生成服务一个 ref，默认 `<服务名大写>_API_KEY`；写入 `~/.dsc/credentials.yaml`（mode 600，`src/core/config-store.ts:110-116`），读取走 `resolveCredentialRef`（环境变量优先，`src/core/config.ts:352`）。设置页只显示「已配置 / 未配置」，**不回显值**。
- **不进 plugins.json 明文**：非密钥字段（服务表、默认服务、超时）写 `writePluginConfig`；密钥单独进凭据库。这一点与 `web-search` 现有做法（明文进 plugins.json）**不同**，理由是凭据库本来就是干这个的。
- **审批与沙箱**：`generate_*` 标 `risk: 'write'`（真实写盘 + 连外部服务）；`ocr_image` 标 `risk: 'read'`（只读出站，与 `web_search` 同档）。工具参数里没有文件目标，沙箱的写目标判定只拿得到 target（`src/packages/sandbox/index.ts:272-274`：target 为空直接 PASS），所以内部落盘不会被围栏拦；**哪档权限会自动放行、哪档弹审批卡、联网是否需要额外开关，批 1 实测后再写进文档**（见 §10）。
- **出站网络**：直接 `fetch`；代理与超时按现有 `DSC_*` 习惯读取，实现时再定变量名。

### 3.4 视频时序（为什么是阻塞式）

Pneuma 的工具没有进度通道（`tool/result` 只在结束时发一次，`src/core/events.ts:80`），所以第一版：

1. 工具在 `run()` 内同步提交任务、轮询、下载、落盘；
2. 状态变化（提交成功 / 开始生成 / 下载中）时发一条 `dsc/notice`（带 `sessionPath`，只投给发起会话，照 `src/packages/approval/index.ts:1229` 的写法），用户能看到进行到哪一步；
3. 用户按停止 → `AbortSignal` 触发 → 适配器尽力取消远端任务；
4. 超过配置时长（默认 300 秒）→ 抛错，卡片显示失败原因与建议。

里程碑通知是**第一版唯一的进度可见性**。真进度条需要 `ctx.surfaces` 注册一块状态 + 界面组件读取，留到第二版。

## 4 文件级改动清单

### 4.1 新增 `src/packages/media-gen/`（约 17 个文件）

| 文件 | 职责 |
|---|---|
| `package.json` | `pneuma` 段：`bundle.patch`、`order: 3785`、`resolution: overridable`、`title`、`description`、`settingsSection: "media-gen"`、`toggleable: true`、`experimental: true`、`engines.pneuma` |
| `cordis.patch.yml` | `insert: [{ id: media-gen, name: '@pneuma/media-gen', disabled: true }]` |
| `index.ts` | 插件对象：读配置、注册两个工具、注册设置分区、`provide('mediaGen', …)`、disposer |
| `config.ts` | 配置归一（服务表、默认服务、超时、上限、回喂开关），写 `writePluginConfig` |
| `credentials.ts` | 服务 key ref 的解析与写入（`resolveCredentialRef` / `writeProviderKey`）、脱敏状态 |
| `adapters.ts` | 注册表 + 内置适配器装配 + 对外接口 |
| `adapters/openai-images.ts` | 同步图片协议（§6.1） |
| `adapters/async-template.ts` | 异步任务 JSON 模板协议（§6.2） |
| `adapters/jimeng-seedance.ts` | 即梦 / Seedance 专用（鉴权 + 提交 / 轮询 + 下载，§6.3） |
| `media.ts` | 下载字节、MIME 校验、落附件仓库、组装 presentation |
| `tools.ts` | `generate_image` / `generate_video` 的 schema 与 `run` |
| `settings.ts` | 设置分区字段与 `save` / `action` |
| `locale/ui.zh.json`、`locale/ui.en.json` | 设置页与工具回执文案（两份键集一致） |
| `locale/en.json` | 插件中心标题 / 描述（英文） |
| `README.md` | 必写两段：`Model Experience`、`Known Limitations` |
| `src/packages/media-gen/tests/media-gen.spec.ts` | 包级单测（Vitest unit 层）：配置归一、密钥 ref、模板渲染、presentation 组装、三个适配器的假 fetch 用例；**42 条**，不联网（设计时计划写 `.test.mjs`，落地按包内单测规范改成 `.spec.ts`） |

### 4.2 新增 `src/packages/ocr/`（约 15 个文件）

`package.json`（`order: 3786`、`settingsSection: "ocr"`、`disabled: true`、`experimental: true`）、`cordis.patch.yml`、`index.ts`、`config.ts`、`engines.ts`、`engines/vision.ts`、`engines/windows.ts`、`engines/cloud-aliyun.ts`、`tools.ts`、`settings.ts`、`locale/*`、`README.md`、`src/packages/ocr/tests/ocr.spec.ts`（落地 15 个文件、**43 条**单测）。

### 4.3 修改 `src/packages/ui-transcript/`（新 2 个文件 + 改 6 个）

| 文件 | 改什么 |
|---|---|
| `ui/tool-card/media-model.ts`（新） | 从 `call.presentation` 认 `card === 'media'`；解析 kind / items / 失败态；纯函数，无 React |
| `ui/tool-card/media-view.tsx`（新） | 头行徽章（`1 张图 · PNG 128 KB` / `视频 · MP4 3.2 MB`）+ 展开体（图片网格 + 灯箱 / `<video controls>` / 降级下载卡 / 失败说明） |
| `ui/tool-card/factory.tsx` | 认领 media 卡：判据与渲染位置照 web 卡（`:303-315`、`:571-575`）；头行徽章与展开体接进来 |
| `ui/process-groups.ts` | 新类别 `media`（分组标题「生成媒体 · N 次」），照 `readImage` 那三处 |
| `locale/ui.zh.json`、`locale/ui.en.json` | 新增词条（两份键集一致、英文无汉字，`scripts/ui-locale-test.mjs` 会判） |
| `ui-renderer/ui/styles/legacy/views.css` | 卡片样式，命名照 `.tc-shot`、`.entry-user-images`、`.user-video-card` |
| `ui-primitives/ui/tool-summary.ts` | `generate_image` / `generate_video` 的动词与图标（照 `:197-198`），`ocr_image` 顺带补一条 |

### 4.4 新增探针与截图脚本

| 文件 | 内容 |
|---|---|
| `src/packages/ui-transcript/ui/tool-card/media-model.spec.ts`、`src/packages/ui-transcript/ui/tool-card/media-view.spec.tsx` | 媒体卡单测（落地形态）：卡片数据解析 / 失败与降级 / 徽章与展开体，**19 + 12 条**，自动进 `pnpm run test` 的 ui 层（设计时计划写真机静态探针 `scripts/` 下的 `ui-media-card-test.mjs`，落地改成包内单测，比文本断言更贴卡的实际行为） |
| `desktop/shots/_verify-media-cards.mjs` | 真 Electron + 隔离 HOME：预置 PNG / MP4 到附件仓库、种一条带 `presentation` 的会话；断言图片 `naturalWidth`、视频元素、轨迹页不画卡、重开仍在；截图落在 `desktop/shots/` 下的 `_media-cards.png` 与 `_media-cards-more.png`（截图产物不进版本库；**31 条断言**，本机跑、不进 CI；照 `desktop/shots/_verify-web-image-cards.mjs:27-48` 的骨架，用 `_probe-kit.mjs`） |
| `src/packages/media-gen/tests/media-gen.spec.ts` | 见 4.1（42 条） |
| `src/packages/ocr/tests/ocr.spec.ts` | 引擎选择与回落、失败文案、`inject` / disposer（43 条） |

### 4.5 文档与快照（同批改）

- `docs/baseline/0.9.0/inventory.json`：`node scripts/plugin-inventory-check.mjs --write` 后提交差异。**快照当前真值**：80 个插件行 / 27 个设置分区 / 22 个界面单元；落地后实测变成 **82 个插件行 / 27 个设置分区 / 22 个界面单元**（界面单元不变，因为媒体卡长在 `ui-transcript` 里；两个新包默认关、设置分区不挂载，所以分区数也不变）。`docs/development.md` 那句「55 插件 / 24 设置分区 / 19 界面单元」是旧数字，同批一并校正。
- `docs/development.md` §4 功能档表补两行；清单快照数字更新；§7 扩展点补「生成协议 / OCR 引擎」两条。
- `README.md` 功能清单补一条（配置 API → 会话区生图 / 生视频、OCR）。
- `docs/plugin-development.md` 增补：第三方插件怎么用 `mediaGen` / `ocr` 服务注册协议与引擎。
- `docs/development-log.md` 按惯例写一节。

### 4.6 明确不动

`src/core/**`、`src/contract/**`、`src/adapter/**`、`src/services/types.ts`、`src/packages/session-core/loop.ts`、`src/packages/tui/**`、`desktop/**`（除截图脚本）、`remote-web/**`。<!-- docs-check:ignore: remote-web 已于 2026-11-23 删除，这里是历史批次的文件白名单 -->

## 5 配置流程（用户视角）

1. 启动 → 插件中心开启「图像 / 视频生成」与「OCR 识图」（默认关）。
2. 设置 → 图像 / 视频生成：
   - 服务表（`rows`）每行：名称 / 协议（下拉：`openai-images`、`async-template`、`jimeng-seedance`）/ BaseURL / 模型；
   - 每个服务一行密钥输入（**只写不读**，旁边显示「已配置 / 未配置」）；
   - 默认图片服务、默认视频服务、视频超时秒数、单文件上限、生成结果交给模型看（默认关）；
   - 按钮「测试连接」。
3. 设置 → OCR 识图：默认引擎（vision / windows / cloud）、回落顺序、语言、云 OCR 服务表与密钥、按钮「测试」。
4. 会话里用自然语言触发；模型调工具；结果卡片出现。

工具**始终注册**（不因没配服务而消失），未配置时 `run` 直接返回一句可执行的指引（「还没配置生成服务：设置 → 图像 / 视频生成」），这样模型能转告用户，也不会因为保存配置后没热重载而看不到工具。

## 6 生成协议适配层

### 6.1 `openai-images`（同步）

- 请求：`POST {baseUrl}/images/generations`，JSON `{ model, prompt, size, n, response_format: 'b64_json' }`；端点不认 `response_format` 时退回 `url`。
- 响应：`data[].b64_json` 或 `data[].url`（url 立即下载，不等过期）。
- 失败：HTTP 非 2xx 读 body 前 500 字进错误；429 / 5xx 退避重试一次。
- 这是覆盖面最广的一种：gpt-image-1、DALL·E 3 与大量兼容中转网关都是这个形状。

### 6.2 `async-template`（异步任务，JSON 模板）

配置字段（存 `plugins.json` 的 `config`）：

```
submit:     { url, method, headers{}, body{...} }   // 字符串里的 {prompt} / {size} / {duration} 字面替换
taskIdPath: 'data.task_id'
poll:       { url: 'https://…/{taskId}', method, headers{} }
statusPath: 'data.status'
doneValues: ['succeeded','completed']
failedValues: ['failed','error']
progressPath: 'data.progress'
mediaUrlPath: 'data.video_url'
```

- 模板只做字面替换（`{prompt}` / `{taskId}` 等），**不做表达式求值**，避免配置文件变成可执行代码。
- 轮询间隔与总超时走全局配置；进度字段存在时进 `onProgress`，转成里程碑通知。

### 6.3 `jimeng-seedance`（具体厂商）

- 鉴权方式、提交与轮询端点、状态机、返回字段**以官方文档为准**；实现时先用一次最小请求跑通，再落字段映射。
- 待确认：用 API Key（Bearer）还是 AK/SK 签名；是否需要先把素材上传到对象存储（这两点会改变适配器复杂度）。
- 设计上它是一个独立适配器文件，接错也不影响另外两个协议。

### 6.4 第三方扩展

- 主包 `provide('mediaGen', { registerAdapter, listAdapters })`；第三方插件用 `ctx.get('mediaGen')` 读（可选服务，读不到就当没开，不写进 `inject`）。
- 设置页协议下拉的数据源 = 注册表里已注册的 id（内置 + 第三方）；注册后发 `dsc/changed` 抖一次。
- 主包卸载时服务消失，第三方注册的适配器随之不可用（服务由主包持有，这是有意的所有权归属）。

## 7 OCR 三引擎

1. **vision（默认）**：先判 `ctx.llm.inputModalities.includes('image')`（`src/services/types.ts:132`）；读图（复用 `read_image` 的上限与魔数校验）→ data URL → `ctx.llm.stream(route.api, { baseUrl, apiKey, model, messages: [...] }, handlers)`（`src/core/llm.ts:104-131`）→ 取文本。提示词固定「只输出识别到的文字，保留原始换行，不要解释」。
2. **windows**：`powershell -NoProfile -Command` 调 WinRT `Windows.Media.Ocr`；需系统装了对应语言的 OCR 包，`available()` 返回 false 时设置页写清怎么装。仅 Windows 可用。
3. **cloud**：适配器接口（百度 / 腾讯 / 阿里 / 讯飞各一个文件）；首版接一家，另两家留接口。签名逻辑放适配器内，key 走凭据库。
4. **回落链**：`默认引擎 → 配置的回落顺序`；每次回落发一条通知说明原因；全部不可用时抛错，文案指出去设置里配哪一项。

## 8 分期与验收

| 批 | 范围 | 主要改动 | 验收命令（dev 分支现行门禁） | 产出 |
|---|---|---|---|---|
| 0 | 媒体卡打通（假数据） | `ui-transcript` 新 2 改 6 + 两个探针 | `pnpm run typecheck`；`pnpm run build:ui`；`pnpm run check:ui`；`pnpm run test`；`pnpm run check:style`；`node desktop/shots/_verify-media-cards.mjs`（真机截图，本机跑、不进 CI） | 截图（图片卡 / 视频卡 / 降级卡），重开仍在 |
| 1 | `media-gen` 骨架 + `openai-images` | 新包约 17 文件 | `pnpm run typecheck`；`pnpm run build`；`pnpm run test`（含新包 42 条单测）；`pnpm run check:plugin`；`pnpm run check:style` | 真生图进对话 |
| 2 | `async-template` + `jimeng-seedance` + 里程碑 | 3 个适配器文件 + `tools.ts` | 同批 1 + 超时 / 中断用例（也在 `pnpm run test` 里） | 真生视频、可播、可中断 |
| 3 | `ocr` 三引擎 | 新包约 15 文件 | 同批 1 + 假视觉端点 / 真 Windows OCR（本机实测） | 截图、扫描件各识别一次 |
| 4 | 文档 + 快照 + 全量门禁 | docs / README / inventory | `pnpm run docs-check`；`pnpm run probe-inventory`；`pnpm run check:all`（退出码 0） | 可交付 |

**为什么批 0 单独先做**：媒体卡是唯一要动界面壳的地方，先证明「卡片能显示、能重放、轨迹页不串」，后面两个包才敢按这个契约写。批 0 不注册任何工具，随时可回滚（只涉及 `ui-transcript` 与探针）。

## 9 验证台账

本文写于实现前，当时**一条命令都没跑**；下面是本仓库现行门禁（实施完成后的实测读数见 [docs/development-log.md](development-log.md) 2026-11-22 那一节）。开工后每批必须留下：

- `pnpm run typecheck`：类型检查（`tsc --noEmit`）；
- `pnpm run build` / `pnpm run build:ui`：退出码 + 末尾 10 行输出；
- `pnpm run check:plugin`：插件闸 PASS / FAIL（清单快照 + 组合门禁 + 换包 e2e）；新包单测已迁进 `pnpm run test`，不再挂在这里；
- `pnpm run check:ui`：界面探针 PASS / FAIL（`scripts/ui-*.test.mjs` 按文件名自动收录）；
- `pnpm run check:core`：只在动了 `src/core/**` 时跑（本设计预期不需要）；
- `pnpm run test`：unit + ui + tui 三层（media-gen 42 条、ocr 43 条、媒体卡 19 + 12 条都在这里）；
- `pnpm run law`：三条铁律（core 不引界面依赖 / 界面只调 INVOKABLE_METHODS / 功能分支不许改 loop.ts）；
- `pnpm run check:style`：制表符 / 行尾空白 / BOM / 混用行尾 / 末尾缺换行；
- `pnpm run probe-inventory`：探针台账（新增 `scripts/*.mjs` 必须落进六类之一）；
- `pnpm run docs-check`：文档路径与相对链接（`docs/**` 与 `AGENTS.md`）；
- `pnpm run check:all`：全量门禁串起来，**退出码 0** 才算可交付（不含 `check:ui:e2e`）；
- 截图：`desktop/shots/` 下的 `_media-cards.png` 与 `_media-cards-more.png`（图片、视频、失败、降级四态；探针运行后生成，不进版本库）；
- 真协议验证：假端点探针（不联网）+ 用户自备 key 的一次真调用（记在交接里，不入 CI）；
- 即梦 / Seedance 与阿里云 OCR 两处**未实测**（手上没有可用账号），证据停在单测与官方签名向量比对，细节见两个包的 README。

## 10 风险与回滚

| 风险 | 影响 | 对策 | 回滚 |
|---|---|---|---|
| 生成协议字段与文档不符 | 单协议不可用 | 适配器彼此隔离；先最小请求验证 | 停用该适配器或整包（默认关） |
| 即梦鉴权方式未确认 | 视频这批装不上 | 实现前先跑一次最小请求；模板适配器兜底 | 只上图片，视频延后 |
| 视频超时 / 远端任务悬挂 | 卡住一轮 | 可配超时 + 中断时尽力取消 | 用户按停止 |
| 浏览器播不了的格式（mov / m3u8） | 只有下载卡 | 按 MIME 降级，文案说清 | — |
| 单文件超 200MiB | 拒绝落盘 | 提前检查并报错 | 调上限要动 core 常量，不在本期 |
| 生成工具弹审批卡 | 每次生成要确认 | 实测后写清哪档自动放行；文档给建议 | 用户改权限预设 |
| 密钥被带进日志 / 卡片 | 泄露 | `presentation` 不放 key；文本过遮红；探针断言 | — |
| inventory 数字漂移 | 门禁红 | 同批 `--write` 并人工核对差异 | `git revert` 该文件 |
| 两个包默认关，用户以为没装 | 体验疑惑 | 插件中心描述写清「配好 API 再开」；工具没配时给可执行提示 | — |
| WinRT OCR 在部分机器不可用 | 本地引擎失效 | `available()` 探测 + 设置页写清装法 + 回落 vision | 停用 windows 引擎 |

## 11 待拍板 / 待补

1. 包 `order`：建议 `media-gen` 3785、`ocr` 3786（现有 3780 `dsh-compat`、3800 `superagent` 之间）。有异议就换段。
2. 设置分区是否进设置页左栏（`inSettings: true`，order 12 / 13）？建议进：API 配置属于用户日常操作，不该埋进插件中心。
3. 云 OCR 首版接哪家（百度 / 腾讯 / 阿里 / 讯飞）？还是本轮只留接口？
4. 即梦 / Seedance 的鉴权方式与是否有可用测试账号；没有账号时视频这批只能拿假端点验收。
5. 批 0 是否先合入一次（只动 `ui-transcript` + 探针，不注册工具，随时可回滚）？

> 落地补记（2026-11-22）：以上五项都已拍板——order 3785 / 3786、两个分区都进设置页左栏（order 12 / 13）、云 OCR 首版接阿里云读光、即梦 / Seedance 按官方文档实现但**未实测**、批 0 单独先合。证据与限制见两个包的 README。

## 附录 A：`presentation` JSON 示例

成功（图片）：

```json
{
  "call":   { "card": "media", "kind": "image", "prompt": "戴安全帽的柴犬", "model": "gpt-image-1", "provider": "openai-a" },
  "result": { "card": "media", "kind": "image",
              "items": [{ "sha": "3f2a…", "url": "/api/attachments/3f2a…?name=cat.png",
                          "mime": "image/png", "bytes": 131072, "name": "cat.png" }] }
}
```

成功（视频）：

```json
{
  "call":   { "card": "media", "kind": "video", "prompt": "海浪拍岸", "model": "seedance-1.0", "provider": "jimeng" },
  "result": { "card": "media", "kind": "video",
              "items": [{ "sha": "9b1c…", "url": "/api/attachments/9b1c…?name=wave.mp4",
                          "mime": "video/mp4", "bytes": 3355443, "name": "wave.mp4" }] }
}
```

失败（进度已过但最终失败；也可以直接 `throw`，二选一）：

```json
{ "call": { "card": "media", "kind": "video", "prompt": "…" },
  "result": { "card": "media", "kind": "video", "state": "failed", "reason": "超过 300 秒仍未完成" } }
```

## 附录 B：工具 schema 草案

```jsonc
// generate_image
{
  "type": "object",
  "properties": {
    "prompt":          { "type": "string", "description": "画面描述，写清主体、风格、构图" },
    "size":            { "type": "string", "description": "如 1024x1024 / 1536x1024；不填用服务默认" },
    "count":           { "type": "integer", "minimum": 1, "maximum": 4, "description": "生成几张，默认 1" },
    "negative_prompt": { "type": "string", "description": "不要出现的内容（部分服务支持）" },
    "service":         { "type": "string", "description": "服务名；不填用默认图片服务" }
  },
  "required": ["prompt"]
}

// generate_video
{
  "type": "object",
  "properties": {
    "prompt":           { "type": "string" },
    "seconds":          { "type": "integer", "minimum": 1, "maximum": 30 },
    "size":             { "type": "string", "description": "如 16:9 / 9:16 / 1:1" },
    "reference_image":  { "type": "string", "description": "本地图片路径（部分服务支持首帧）" },
    "service":          { "type": "string" }
  },
  "required": ["prompt"]
}

// ocr_image
{
  "type": "object",
  "properties": {
    "path":   { "type": "string", "description": "图片绝对路径（png/jpg/webp/gif）" },
    "lang":   { "type": "string", "description": "chi_sim / eng / auto（缺省 auto）" },
    "engine": { "type": "string", "description": "vision / windows / cloud；不填用默认引擎" }
  },
  "required": ["path"]
}
```

## 附录 C：设置分区字段草案

`media-gen` 分区：

| 控件 | key | 默认 | 说明 |
|---|---|---|---|
| switch | `enabled` | 关 | 总开关（关 = 工具返回指引，不联网） |
| rows | `services` | 空 | 列：名称 / 协议 / BaseURL / 模型 |
| text × N | `key:<服务名>` | 空 | 每个服务一行，只写不读；旁边 `fact` 显示已配置否 |
| select | `defaultImage` | 空 | 默认图片服务 |
| select | `defaultVideo` | 空 | 默认视频服务 |
| number | `videoTimeoutSeconds` | 300 | 5–1800 |
| number | `maxFileMb` | 200 | 1–200（上限受 core 常量约束） |
| switch | `feedBackToModel` | 关 | 生成结果是否作为图片交给模型看 |
| button | `test` | — | 测试默认服务连通性 |

`ocr` 分区：

| 控件 | key | 默认 | 说明 |
|---|---|---|---|
| switch | `enabled` | 关 | 总开关 |
| select | `defaultEngine` | `vision` | vision / windows / cloud |
| text | `fallbackOrder` | `vision,windows` | 逗号分隔，按序回落 |
| select | `lang` | `auto` | auto / chi_sim / eng |
| rows | `cloudServices` | 空 | 名称 / 协议 / BaseURL / 模型 |
| text × N | `key:<服务名>` | 空 | 云 OCR 密钥，只写不读 |
| button | `test` | — | 测试默认引擎 |
| switch | `autoOcrAttachments` | 关 | 文本模型收到图时自动 OCR（第二版实现，先占位不生效） |

## 附录 D：通用媒体显示（media-view，2026-11-23）

### D.1 为什么要单独一批

前两批把「生成」做完后，实际使用暴露出一个洞：媒体卡的渲染层是通的（图片网格、灯箱、视频播放器，
`ui-transcript/ui/tool-card/media-view.tsx`），但**只有生成工具能产出这张卡**。用官方 CLI（即梦
`dreamina-canvas`）或 ffmpeg 生成 / 下载的文件，模型只能回一句路径，用户还得自己去文件管理器找。
补的不是「再做一个生成器」，而是「把已有的媒体放上会话区」这一条通道。

### D.2 为什么是新包、默认开，而不是塞进 media-gen

- 放进 media-gen：那个包默认关、要用户自备 API key；为了「看一眼本地视频」被迫去开一个要密钥的
  包，说不通。
- 放进 tools-default：显示能力要写 `presentation`（`src/core/tools.ts` 的 `ToolPresentation`，是
  「工具对界面说话」的槽）；内置工具集是内核侧的读写工具，混进去会把两条边界搅在一起。
- 新建 `media-view` 包：默认开（不连外部服务、不要密钥、无设置项）、可停用、插件页可见。`pneuma.order`
  3787，`cordis.patch.yml` 不写 `disabled: true`。

### D.3 数据流

`display_media(sources: string[])` → 本地路径 / http(s) 直链 → `sniffMedia` 按魔数认类型（不信扩展名）
→ `attachmentStore().save()`（内容寻址去重、图片 ≤20MiB、视频 ≤200MiB）→ `presentation`
`{ card:'media', kind, items:[{sha,url,mime,bytes,name}] }` → 会话 jsonl → 重放 → 媒体卡。
`risk: 'read'`：只读源文件 / 公网直链，不写用户文件；附件仓库的写入是缓存（与 `read_image` 把图读进
对话同属「读」这一档）。同一批只能一种类型：卡片头行徽章与网格 / 列表布局按 `kind` 走，混排会报出
误导读数，所以直接拒绝并提示分两次。

### D.4 同批改的两处现有界面

1. **标准档 `read` 读到图片也出读图卡**：`read` 读图的回执与 `read_image` 逐字相同
   （`core/tools/fs-tools.ts:103-113` vs `tools-default/image-tool.ts:57-60`），读图卡原先只认
   `read_image` 这个名字，于是标准档读图只落一段文字。现在认两个名字；`read` 另外要求结果里真有
   那句图片回执（否则一次文本读取会被画成空图卡），并让普通 read 卡让位。
2. **dock 预览页签支持视频**：`fs-read` 新增 `video` 回包（按魔数认、≤200MiB、落附件仓库只回
   `/api/attachments/<sha>` 同源地址），预览页签按它画 `<video controls playsInline preload="metadata">`；
   mov/avi 这类浏览器不认的容器退成说明 + 下载入口，不画空播放器。几十 MB 的 base64 不进 fs-read 回包。

### D.5 明确不动

- 极简模式的白名单仍是 `tools: shell, read_image`（`config-core/presets.ts:134`）：极简模式的定义与
  对照口径是产品设定，不因一个新工具而改。所以极简模式里没有 `display_media`。
- 没有「自动从工具输出里认媒体路径」的魔法：日志里随便一个 `out.png` 就弹卡，噪声大，还暗开一条读
  任意文件的隐式通道。要显示就明确调工具。

### D.6 验证台账

- 包内单测：`src/packages/media-view/tests/media-view.spec.ts` **19 条**——魔数分类（png / jpeg /
  webm EBML）、URL 下载假 fetch、非 2xx、混排 / 非媒体 / 超限 / 空参数 / 超 12 个 / 路径不存在、
  卡片契约字段、清单与译本。
- 界面单测：`ui-preview` 两个 spec 共 **21 条**（新增 3 条视频用例：可播容器、不可播容器、>200MiB
  占位）；`ui-transcript` 的读图卡 spec **21 条** + `factory.spec` **12 条**（新增 `read` 图片优先、
  `read` 文本回落）。
- 清单：`node scripts/plugin-inventory-check.mjs --write` 后 **83 个插件**（82 → 83）、设置分区
  **27 个不变**（新包无设置分区）、界面单元 **22 个不变**。
- 真机：`desktop/shots/_verify-media-display.mjs`（**25 条断言 25/25 全过**）—— 直接 import 构建产物里的 `createDisplayMediaTool()`
  用真实文件调 `run`，把返回的 `text` / `presentation` 原样写成会话记录，再在桌面里断言图片解码、
  视频 `readyState ≥ 2` 且 `videoWidth > 0`、`read` 读图卡从 dock `fs-read` 读回、
  重开会话卡片重建。样本用即梦 CLI 现场生成的 5 秒 720p 视频（10 积分，h264 1248×704，10.7MB）。
- 门禁：`pnpm run build`（84 功能包 / 84 行）、`typecheck`、`typecheck:spec`、`check:plugin`、
  `check:style`、`law`、`docs-check`、`probe-inventory` 全绿；`check:ui` 与 `pnpm test` 只剩已知的
  dev 基线红（`ui-command-menu-test.mjs` 的 TUI 断言、`usage-layout.spec.tsx` 的日期相关断言）。

### D.7 诚实边界

- 模型看不到视频画面：`display_media` 只给回执（文件名 / 格式 / 大小），要看画面得抽帧喂视觉模型，
  本批没做。
- 预览页签的视频只在桌面端：手机遥控页没有 dock 页签，视频仍走会话区媒体卡。
- bmp / svg 这类附件仓库认成「文件」的格式不显示（`<img>` 能画的只有 PNG / JPEG / WebP / GIF）。
- 大视频首次预览会整读一次文件算 sha（≤200MiB），第二次命中同一对象。
- `display_media` 的 http(s) 下载是整段进内存，没做流式；超 200MiB 的远端视频会先下载再被仓库拒绝。

## 附录 E：第二轮——模型看画面、手机、格式、流式（2026-11-23 同日）

### E.1 为什么有第二轮

附录 D 交付时列了四条边界：模型看不到视频画面、预览页签只在桌面、bmp/svg 这类格式不显示、大视频整读。用户逐条要：① 模型要能看画面 ② 手机补上 ③ bmp/svg 等格式适配 ④ 大视频流式。这一轮把四条各自「为什么以前没做」的原因逐个拆掉。

### E.2 模型看视频画面：为什么只能是 ffmpeg

- 工具结果带图这条通道本来就通：`core/tools.ts` 的 `ToolOutput.images`，`core/session.ts` 落成多模态 content。缺的只是「把视频变成图」。
- 浏览器端有一套 canvas 抽帧（`ui-composer/ui/attachments.ts`，用户自己贴视频时用），但工具跑在宿主进程，而宿主**没有反向问界面要东西的通道**（dock 全是界面→宿主，见 `core/dock-ops.ts`），借不到。
- 结论：宿主侧用本机 ffmpeg。代价是一条外部依赖，收益是模型真的看见画面。查找顺序 = 设置里的路径 → 环境变量 `DSC_FFMPEG` → PATH 里的 `ffmpeg`；都没有时工具报一句可操作的错，不假装成功。
- 工具 `view_video`（`risk: 'read'`）：在 10%–90% 区间等距取点，或按模型给的 `at` 秒数；每帧 `-ss` 精确跳、`scale='min(<帧宽>,iw)':-2`、`-q:v 4`；帧落附件仓库后以 data URL 交给模型，同时拼一张 `kind: 'image'` 的关键帧卡让用户核对「模型到底看到了哪几帧」。实测 5.02 秒 1248×704 的视频抽 6 帧（640 宽、合计 245KB），整次调用 1.7 秒。
- 设置分区 `media-view`（order 14）：ffmpeg 路径 / 抽帧数量（1–12）/ 帧宽（320–1280），写 `plugins.json` 的 `config`，保存后下一次工具调用立刻生效。

### E.3 手机端：真正坏的不是媒体卡，是「读图卡」和「预览页签」

- 先纠正一个判断：手机默认跑的是**插件壳**（`packages/remote/index.ts:37-42`），不是 `remote-web`。媒体卡只吃 `/api/attachments/<sha>` 同源地址，在手机上本来就能画。真正坏的是两处依赖 `dock` 的地方——`dock` 明确不在手机方法白名单（同文件 16-18 行）：读图卡取不到像素，预览页签整块不可用。
- 修法：`read` 读到图片时额外带一份 `card: 'media'` 的 presentation（url 指向附件仓库），工具卡装配按宿主能力二选一——有原生桥（桌面窗口）→ 读图卡优先；没有（手机 / 浏览器）→ 媒体卡优先。桌面观感不变，手机不再画空卡。
- 窄屏适配两档（≤640px / ≤480px）：390 宽下图片网格钉两列、长文件名省略、视频高度不超过 `min(420px, 40vh)`、灯箱 `100dvh` 且图收在 `calc(100vw - 24px)` 内。
- 经典档 `remote-web`（回落档）也补上媒体卡：协议层把 `presentation` 归一化进来（只认 `/api/attachments/` 开头的相对地址、最多 12 件、坏件单丢、认不出整份丢），新增 `MediaCard` 组件与全屏浮层。

### E.4 格式：八种图，但只有四种能喂模型

- `sniffMedia` 新增 BMP / ICO / SVG / AVIF。**AVIF 也是 ftyp 容器，必须排在 mp4 兜底之前**，否则会被整族判成视频（本批钉了这条回归）。
- 魔数要够严：BMP 除 `BM` 外要求偏移 14 处的 DIB 头长度合法；ICO 要求图像数量 > 0；SVG 要求文档以 `<svg` / `<?xml` / `<!--` / `<!DOCTYPE svg` 开头且 `<svg` 出现在 `<html` 之前。只看前两字节会把「BMW 报告.txt」和带内联 `<svg>` 的 HTML 都认成图。
- 「能显示」与「能喂视觉端点」拆成两个判据（`isImageMime` / `isVisionImageMime`）：端点只吃 PNG / JPEG / WebP / GIF，塞别的进去**整条请求被拒**。所以 BMP 用纯 JS 转成 PNG（`core/image-codec.ts`：BITMAPINFOHEADER + BI_RGB + 24/32bpp，zlib deflate 编 PNG），SVG / ICO / AVIF 只显示不喂模型（没有纯 JS 解码器，硬发就是整轮失败）。
- SVG 走附件路由时加 `content-security-policy: default-src 'none'; style-src 'unsafe-inline'; sandbox`：`<img>` 里安全，但用户直接打开附件地址时那是同源文档，不能让脚本跑起来。

### E.5 流式：三处整读进内存

- `AttachmentStore.saveFile(path, name)`：stat → 读 1024 字节头嗅探 → `createReadStream` 边读边算 sha → `copyFile` 到 tmp 再走既有 `publish()` 原子改名。源文件是用户的，不能 rename 走；`copyFile` 是内核态拷贝，不占进程内存。
- `downloadToFile(url)`：`Readable.fromWeb` → 计数 Transform → `createWriteStream`；`content-length` 先判、流中超限立刻中止并清临时目录、中断时同样清理。
- 三处调用点全部换掉：dock 的 `fs-read` 视频分支、`display_media` 的本地与远端、`view_video` 的远端源。

### E.6 验证台账

- 包内单测：`media-view` 两个 spec 共 **56 条**（`display_media` 28 + `view_video` 28；抽帧全部用注入的假 ffmpeg，不依赖本机装没装）。
- 内核单测：新增 `image-codec.spec.ts`（BMP 转 PNG 逐像素回读、不支持的 BMP 抛错）与 `attachments-stream.spec.ts`（11 条：sha 与 `save()` 一致、去重、0 字节 / 超限、8MiB 走通且证明没调 `readFileSync`、三条魔数负向）；`w12-attachments-extra`（八图 / 五视频 / AVIF 不被认成 mp4 / SVG BOM 与大小写 / 1024 窗口）、`w14-fs-tools`（`read` 三档文案 + 媒体卡）、`w13-ui-server-extra`（SVG CSP）。
- 界面单测：`factory.spec.tsx`（桌面 / 手机两态选卡）、`w12-process-groups`（`view_video → watch`）、`remote-web/selfcheck.mjs` **157/157**。<!-- docs-check:ignore: remote-web 已于 2026-11-23 删除，这里是历史验收记录 -->
- 真机读数（`view_video`）：即梦 5.02 秒 1248×704 视频 → 6 帧（0.5 / 1.3 / 2.1 / 2.9 / 3.7 / 4.5 秒）、640 宽、单帧 38–42KB、合计 **245,109 B**、整次 **1.5 秒**；6 个对象全在附件仓库，`presentation.result.kind = 'image'`、items 6 件、url 全是同源附件地址。
- 真机探针：`_verify-media-display.mjs`（回归）**25/25**；新增 `_verify-media-mobile.mjs` **21/21**——390×844 视口无横向溢出（`scrollWidth = 390`）、图片卡宽 271、灯箱 **390×844** 铺满且 Esc 可关、视频 `readyState = 4` / `videoWidth = 1248` / 时长 5 秒。截图 `_media-mobile.png` 与 `_media-mobile-lightbox.png`。
- 清单：83 插件不变、设置分区 **27 → 28**、界面单元 22 不变。
- 门禁：`build`（84 功能包 / 84 行）、`typecheck`、`typecheck:spec`、`check:plugin`（五条断言全过、换包 e2e 17 PASS / 0 FAIL）、`check:core` 17/17、`check:remote` 105/105、`check:style` 2189 文件、`law` 0 违规、`docs-check` 1127 处 0 违规、`probe-inventory` 全绿；`check:ui` 48/49、`pnpm test` 8417 passed / 4 failed，剩下的红全是已知基线（TUI 面板 title 列、`usage-layout` 日期相关）与并发抖动（3 条 lsp 单跑 57/57 全过）。

### E.7 诚实边界

- 模型看到的是静帧，**运动过程看不到**；帧与帧之间发生了什么只能从前后画面推断。
- ffmpeg 是外部依赖：没装就没有 `view_video`（工具报一句可操作的错），但 `display_media` 与手机显示不受影响。
- SVG / ICO / AVIF 的像素模型看不到（回执明说「你看不到像素」）；AVIF 浏览器能显示，但 Node 里没有解码器。
- 手机端的「读图卡脱钩」是在桌面 Electron 里按「非桌面分支」用单测覆盖的，**没有真手机**；390×844 的视觉证据来自 CDP 设备模拟（同一份壳产物、断点只看视口宽），不是真机实测。
- `at` 超过 12 个时保留最早的 12 个（不做均匀重采样）。


