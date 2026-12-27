# media-view（媒体显示）

一句话：media-view 给模型两个工具——`display_media` 把本机文件或 http(s) 直链里的图片 / 视频放进会话区的媒体卡（图片出网格 + 灯箱，视频就地播放）；`view_video` 用本机 ffmpeg 抽静帧，让模型**真的看见视频画面**。它默认开，不连外部服务、不要密钥，只在用 `view_video` 时需要 ffmpeg。

## Model Experience（模型体验）

- 注册一个工具 `display_media`，参数只有 `sources`（1–12 个字符串：本地路径或 http(s) 直链），`risk: 'read'`（只读文件 / 下载公网直链，不写用户文件、不改配置）。
- 本地路径先过路径护栏（`readBlockReason`，与 `read` / `read_image` / `ocr_image` 同一份名单），相对路径按会话当前目录解析，`~` 会展开。
- 类型一律按文件头魔数判（`sniffMedia`），不信扩展名、不信 HTTP `Content-Type`：`.png` 里装着 pdf 也会被认出来并拒绝。
- 字节落进 `core/attachments.ts` 的附件仓库（内容寻址、同字节去重、按类别限大小），卡片只拿 `sha` 与同源 `url`，**不带 base64**。
- 成功时返回一句话（模型看不到画面，这句话是它转述给用户的依据）+ 卡片数据：
  `{ text: '已在会话里显示 2 张图（PNG，共 1.2 MB）：a.png、b.png', presentation: { call, result } }`。
- 失败一律 `throw`，错误文案直接面向用户：路径不存在「读不了 …」、非 2xx 带状态码与 body 前 500 字、格式不支持说明支持范围、图片视频混排要求分两次。
- 典型用法：`generate_image` 生成了图但想再加几张本地截图、`pwsh` 截了图、`web_fetch` 下载了视频，都用 `display_media` 展示给用户，而不是只回一句文件路径。

### 卡片契约（第三方插件也可以照这个写）

与 `ui-transcript` 的 `ui/tool-card/media-model.ts` 文件头逐字一致：

```json
{ "call":   { "card": "media", "kind": "image" },
  "result": { "card": "media", "kind": "image",
              "items": [{ "sha": "…", "url": "/api/attachments/<sha>?name=…",
                          "mime": "image/png", "bytes": 131072, "name": "a.png" }] } }
```

`kind` 只能是 `image` / `video`；`items` 里 `url` 只认 `/api/attachments/<sha>?name=…` 这一族（界面直接塞进 `<img src>` / `<video src>`），**绝不带 base64**——`presentation` 会原样落进会话 jsonl。`call` 只要求 `card` + `kind`；`prompt` / `model` / `provider` 是可选说明字段。第三方插件如果自己产出了附件，按同一形状写 `presentation` 就能复用这张卡。

## view_video（让模型看见视频画面）

`display_media` 只回报文件名 / 格式 / 大小，模型看不见画面；浏览器端的 canvas 抽帧跑在界面里，宿主进程拿不到。所以宿主这一侧用本机 ffmpeg 抽静帧：帧以 data URL 放进 `ToolOutput.images` 给模型看，同时落附件仓库、拼成一张 `kind: 'image'` 的媒体卡给用户核对「模型到底看到了哪几帧」。

```jsonc
// 参数
{ "source": "D:\\clips\\cat.mp4",            // 本地路径（绝对 / 相对当前目录）或 http(s) 直链
  "count": 6,                                 // 可选 1–12，缺省取设置里的值
  "at": [0.5, 2.0, 3.5] }                     // 可选：精确秒数，给了 at 就不看 count
```

- 返回 `{ text, images, presentation }`：`text` 说清抽了几帧、在哪些秒、视频多长、画面尺寸；`images` 是与时间点同序的 `data:image/jpeg;base64,…`；`presentation` 是 `card: 'media'`、`kind: 'image'` 的关键帧卡。
- **看不到运动过程**：它给你的是若干静帧，两帧之间发生了什么只能从前后画面推断。想看清一段快动作就多给几个 `at`，或把 `count` 调大。
- **依赖本机 ffmpeg**：找不到时工具报一句可操作的错。查找顺序 = 设置里的 ffmpeg 路径 → 环境变量 `DSC_FFMPEG` → PATH 里的 `ffmpeg`。
- 单条 ffmpeg 命令 60 秒超时；用户按停止会 kill 子进程并清理临时目录；参数直接进 argv（不经 shell），路径带空格 / 中文也不会被拆开。
- 想把视频给用户看（播放器），仍然用 `display_media`。

## 设置项（设置 → 通用 → 媒体显示，order 14，并进「通用」页末尾）

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| ffmpeg 路径 | 空 | 空 = 自动找 PATH（也读 `DSC_FFMPEG`）；装了却找不到时填完整路径 |
| 抽帧数量 | 6 | 1–12，`view_video` 不传 `count` 时用它 |
| 帧宽 / 像素 | 640 | 320–1280，视频更窄时不放大 |

三项都写 `~/.dsc/plugins.json` 的 `config`（不是密钥），保存后**下一次工具调用**立刻生效，不必重启宿主。


## 支持格式与上限

| 类别 | 认的格式（按魔数） | 单文件上限 |
| --- | --- | --- |
| 图片 | PNG / JPEG / WebP / GIF | 20 MiB（附件仓库类别上限） |
| 视频 | MP4 / MOV / M4V / WebM / AVI | 200 MiB（附件仓库类别上限） |

- 一次最多 12 个；同一批只能全是图片或全是视频。
- 浏览器直接播不了的视频容器（MOV / AVI / M4V 等，浏览器只认 mp4 / webm / ogg）由媒体卡自己降级成「下载」卡；界面能画什么由 `media-model.ts` 的 `isPlayableVideoMime` 决定。

## Known Limitations（已知限制）

- **BMP / SVG / TIFF 等不显示**：附件仓库按 dsh 的口径只收 PNG / JPEG / WebP / GIF 四类图片，其余按「文件」原样存；本工具遇到「文件」类别直接报错说明支持范围，不会画一张空白图。
- **同一批不能混排**：卡片只有一个 `kind`，图片网格与视频播放器不能画在同一张卡上；图片和视频要分两次调用。
- **`display_media` 只给文字**：它不把画面喂给模型（视频尤其如此），模型只拿到文件名、格式、大小与 `sha`；要看视频画面用 `view_video`（静帧，不是连续画面）。
- **`view_video` 看到的是静帧**：帧与帧之间的运动过程看不到；抽帧数量 / 时间点可以调，但不会得到连续视频理解。
- **`view_video` 依赖本机 ffmpeg**：仓库不引任何 npm 依赖，也不自带二进制；没装 ffmpeg 时只有这个工具不可用，`display_media` 照常工作。
- **不替用户下载大文件做缓存管理**：下载的字节全部落附件仓库（内容寻址），同一份字节只存一份，但仓库没有自动过期策略，删附件仍走宿主的清理路径；`view_video` 的远端下载到临时目录、用完立刻删。
- **默认开意味着任何会话都能调**：它的风险档是 `read`，但确实会把本地文件（在读禁名单之外）与公网内容带进会话区的可见范围；不想用时到插件中心关掉这一行。
- **TUI 里看不到图**：媒体卡只在 Web / 桌面界面渲染；`presentation` 数据本身在 TUI 不丢，但用户只能看到那句文字回执。

## 与 media-gen 的分工

| 包 | 做什么 | 默认 | 依赖 |
| --- | --- | --- | --- |
| `media-gen` | **生成**图片 / 视频（调外部服务，可能要花钱） | 关（要配 API key） | 服务商 API |
| `media-view`（本包） | **显示**已有的图片 / 视频 + **读**视频画面（ffmpeg 抽静帧） | 开 | 本机 ffmpeg（仅 `view_video` 需要） |

两者画同一种卡片，所以界面上看起来一样；区别只在「字节从哪来」。生成完想再展示几张别的素材，用 `display_media`；要凭空画图，用 `generate_image`。

## 行与开关

- 行 id `media-view`，包名 `@pneuma/media-view`，order 3787，`resolution: overridable`。
- **默认开**：`cordis.patch.yml` 不写 `disabled: true`。插件中心该行标 `toggleable: true`，不进「实验」档，用户随时可关。
- inject 两个服务：`tools` 与 `settings`。不 provide 服务；注册设置分区 `media-view`（order 14），包清单的 `pneuma.settingsSection` 指向它。
- 卸载时 `ctx.effect` 与返回的 disposer 一起把两个工具与设置分区注销，模型侧少掉 `display_media` / `view_video`。
