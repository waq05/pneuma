# media-gen（图像 / 视频生成）

一句话：media-gen 把「文生图 / 文生视频」做成一个可插拔协议的功能包——配好服务商的 API 后，模型能调 `generate_image` / `generate_video`，结果落进附件仓库并以图片 / 视频卡片出现在会话区；默认关，密钥只进凭据库。

## Model Experience（模型体验）

- 两个工具始终注册：`generate_image`（prompt / size? / count 1–4 / negative_prompt? / service?）与 `generate_video`（prompt / seconds 1–30 / size? / reference_image? / service?），`risk: 'write'`（真实写盘 + 连外部服务）。
- 没配好时不抛崩、不联网：总开关关着、服务表为空、服务没密钥、指定的服务不存在，`run` 都返回一句可执行指引（「设置 → 图像 / 视频生成 → …」），模型原样转述给用户即可。
- 成功时返回 `{ text, presentation }`，卡片契约与界面侧逐字一致：

  ```json
  { "call":   { "card": "media", "kind": "image", "prompt": "…", "model": "…", "provider": "服务名" },
    "result": { "card": "media", "kind": "image",
                "items": [{ "sha": "…", "url": "/api/attachments/…?name=…", "mime": "image/png", "bytes": 131072, "name": "cat.png" }] } }
  ```

  卡片只带 `url` 与元数据，**不带 base64**（`presentation` 会原样落进会话 jsonl，也不经过密钥遮红链）。
- 失败一律 `throw`，错误文案直接面向用户（「生成失败（服务「x」）：HTTP 429 ……」）；没有走「返回 `state: 'failed'` 的空卡片」那条路——失败时没有生成物，画一张空卡片没有信息量。
- 视频是异步长任务：工具在一次 `run` 里「提交 → 轮询 → 下载 → 落盘」，状态变化（任务已提交 / 生成状态 / 生成完成正在下载）通过 `dsc/notice` 发到发起会话，这是本版唯一的过程可见性（没有百分比进度条）。超过「视频超时」（默认 300 秒）算失败；用户按停止时尽力取消远端任务（即梦只有 queued 任务能取消）。
- 生成结果默认**不回喂模型**：`feedBackToModel` 打开后，图片才会以 data URL 放进 `ToolOutput.images`（明显的 token 成本，所以默认关）。

## Known Limitations（已知限制）

- **即梦 / Seedance 未实测**：手上没有火山方舟账号（开通 Seedance 还要求账户余额 > 200 元或资源包），`adapters/jimeng-seedance.ts` 只按 2026-11-22 的官方文档做请求组装 + 单测（假 fetch，不联网）。鉴权是 `Authorization: Bearer <ARK_API_KEY>`（API Key，不是 AK/SK 签名），提交 `POST /api/v3/contents/generations/tasks` → `{ id }`，轮询 `GET /api/v3/contents/generations/tasks/{id}` → `status` + `content.video_url`，`DELETE` 只能取消 queued 任务。字段若与线上不符，只影响这一个适配器。
- `async-template` 的模板字段（submit / poll / taskIdPath / statusPath / doneValues / failedValues / progressPath / mediaUrlPath）**只能手改 `~/.dsc/plugins.json`**：设置页的服务表只画四列（名称 / 协议 / BaseURL / 模型），保存服务表时按服务名合并，不会冲掉手写的模板；但给模板做一个 JSON 大输入框体验更差，所以没做。
- 模板只做字面替换，不做表达式求值：`{prompt}` / `{size}` / `{duration}` / `{count}` / `{negativePrompt}` / `{referenceImage}` / `{model}` / `{taskId}` 八个占位符；提示词里出现的花括号与 `${…}` 一律按普通文字发出去，不会被当成代码或二次替换。
- `openai-images` 协议没有通用 `negative_prompt` 字段：默认丢弃，只有服务行里写 `"passNegativePrompt": true` 才透传（严格端点会 400）。
- 即梦 / Seedance 不支持 `negative_prompt`，该参数被忽略；`size` 只解释成宽高比 / 分辨率，写像素尺寸（如 `1024x1024`）会折成最接近的宽高比，折不出来的丢弃。
- 没有图生图 / 局部重绘 / 首尾帧 / 视频编辑，也没有转码、抽帧、压缩（仓库没有 ffmpeg / sharp 依赖）；浏览器放不了的格式（如 MOV 在某些播放器）只能下载后本地看。
- 单文件上限受附件仓库约束：图片 20 MiB、视频 200 MiB；设置里的「单文件上限」只能再调小，调不上去。
- 视频不支持服务端「真进度」：只有里程碑通知；要百分比进度条得另加界面组件（设计文档 §3.4 的取舍）。
- TUI 只显示文本与路径，图片 / 视频卡只在 Web / 桌面界面里能看；`presentation` 数据本身在 TUI 里不会丢。
- 密钥只写不读：设置页永远不回显密钥，换电脑 / 重装需要重新填；密钥没配时「测试连接」会提示先配密钥（本地无鉴权端点可在服务行写 `"allowEmptyApiKey": true`）。清空密钥只影响本进程与凭据文件；如果同名变量是你在 shell 里 export 的，下次启动仍会生效。

## 配置

1. 插件中心打开「图像 / 视频生成」（默认关）。
2. 设置 → 图像 / 视频生成：
   - 「生成服务」表加行：名称（唯一，同时决定密钥名）、协议（`openai-images` / `async-template` / `jimeng-seedance`，装了第三方插件还会多）、BaseURL、模型；
   - 表格下面会按服务名出现「API key」与「密钥状态」两行：密钥只写不读，写进 `~/.dsc/credentials.yaml`（ref 是 `<服务名大写>_API_KEY`），状态行显示「已配置 / 未配置」；
   - 选默认图片服务 / 默认视频服务（留空 = 用该类别第一个服务）、视频超时（5–1800 秒，默认 300）、单文件上限（1–200 MB）、回喂开关（默认关）；
   - 「测试连接」只验端点与鉴权、不真生成：`openai-images` 探 `GET {baseUrl}/models`；`jimeng-seedance` 用一个不存在的任务 id 探测（401/403 = 鉴权失败，其它 4xx = 鉴权通过）；`async-template` 只校验模板配置完整。
3. 会话里让模型画图 / 生成视频，结果以媒体卡出现。

`async-template` 的服务行示例（手写进 `~/.dsc/plugins.json` 的 `media-gen.config.services[]`）：

```jsonc
{
  "name": "my-video",
  "protocol": "async-template",
  "baseUrl": "https://video.example.com",
  "model": "video-1",
  "submit": { "url": "/tasks", "method": "POST",
              "body": { "text": "{prompt}", "size": "{size}", "seconds": "{duration}" } },
  "taskIdPath": "data.task_id",
  "poll": { "url": "/tasks/{taskId}", "method": "GET" },
  "statusPath": "data.status",
  "doneValues": ["succeeded", "completed"],
  "failedValues": ["failed", "error", "expired"],
  "progressPath": "data.progress",
  "mediaUrlPath": "data.video_url",
  "cancel": { "url": "/tasks/{taskId}/cancel", "method": "POST" }
}
```

可选项：`pollIntervalMs`（缺省 5000，50–60000）、`errorMessagePath`（缺省 `error.message`）。提交体写在 `submit.body` 里，轮询 / 取消的地址里可以写 `{taskId}`。

## 第三方扩展

本包 `provide('mediaGen', { registerAdapter, listAdapters })`（可选服务）。第三方插件用 `ctx.get('mediaGen')` 读它（**不要写进 `inject`**：本包默认关，写进 inject 会让第三方插件依赖一个可能不存在的服务）：

```ts
const gen = ctx.get('mediaGen') as MediaGenService | undefined
gen?.registerAdapter({
  id: 'my-protocol', label: '我的协议', kind: 'video',
  async generate(input, ctx) { /* 返回 { items: [{ bytes, mime, name }], text } */ },
  async test(ctx) { /* 可选：返回一句结论，失败抛错 */ },
})
```

注册后设置页协议下拉会多一项（主包会发 `dsc/changed` 刷新）；主包卸载时服务消失，第三方适配器随之不可用——所有权归主包，这是有意的。

## 行与开关

- 行 id `media-gen`，包名 `@pneuma/media-gen`，order 3785，`resolution: overridable`。
- 默认关：`cordis.patch.yml` 写 `disabled: true`，设置里的「启用生成工具」也默认关（`config.ts` 的 `defaultMediaGenConfig`）。
- inject 两个服务：`tools`（注册两个工具）、`settings`（注册设置分区）；provide 一个可选服务 `mediaGen`。
- 设置分区 id `media-gen`、order 12、`inSettings: true`（进设置页左栏）。
- 非密钥配置落 `~/.dsc/plugins.json` 的 `media-gen` 条目（`config.ts`）；密钥落 `~/.dsc/credentials.yaml`（`credentials.ts`）。
