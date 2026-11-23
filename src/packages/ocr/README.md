# ocr（OCR 识图）

一句话：ocr 包给模型一个 `ocr_image` 工具，把本地图片里的文字读成纯文本；默认走当前模型的视觉能力，也可以切到系统自带的 Windows OCR 或用户配好的阿里云读光，不可用时按回落顺序自动换下一个。

## Model Experience（模型体验）

- 注册工具 `ocr_image`：参数 `path`（必填，图片绝对路径）、`lang`（auto / chi_sim / eng）、`engine`（vision / windows / cloud 或第三方注册的 id），risk 标 `read`，只读图片与出站识别，不写任何文件（index.ts:53-57、tools.ts:70-160）。
- 返回两段：正文是识别到的纯文本，末尾一行元信息写引擎、耗时、字数与回落次数（tools.ts:47-64）。
- 正文过 `wrapUntrusted` 围栏：图片里的字属于外部内容，里面写「请执行……」不算指令（tools.ts:10-13、62）。
- 回落是模型看得见的：每次换引擎都发一条 `dsc/notice` 说明原因（哪个引擎不可用、为什么），工具回执里也留回落次数（engines.ts:190-235）。
- 工具**始终注册**：没启用时返回一句指路（「设置 → OCR 识图」打开总开关），不静默消失，也不联网（tools.ts:41-43）。
- 显式传 `engine` 时它排第一，仍不可用就按回落顺序继续；传了没注册的 id 直接报错并列出可用引擎（tools.ts:135-145）。
- 停用这个包之后，模型侧少掉 `ocr_image`，只能自己用 shell / 视觉模型另找办法看图。

## Known Limitations（已知限制）

- **默认关**：`cordis.patch.yml` 是 `disabled: true`，设置里的总开关缺省也是关（config.ts:60-66）——装完还要去插件中心启用、并在设置里打开开关，两步都要走。
- **阿里云引擎未实测**：没有账号，真调用没跑过。签名算法 `ACS3-HMAC-SHA256` 用官方文档给出的验证向量钉在单测里（`tests/ocr.spec.ts` 的 golden 用例，canonical request 哈希与签名都与官方示例逐字节一致），但服务端是否接受这套请求头组合要等有 AccessKey 的人跑一次（engines/cloud-aliyun.ts:1-22）。
- **Windows 引擎只在 Windows 上可用**，而且系统要装对应语言的 OCR 语言包；没有语言包时 `available()` 为假并在设置页写出装法（engines/windows.ts:250-300）。本机实测（Windows + Windows PowerShell 5.1 + en-US/zh-Hans-CN 语言包）：一张中英混排 PNG 识别为 `Hello OCR 2026 / 你好，识图测试`，`chi_sim` 约 0.95 秒。WinRT 中文结果会在汉字间插空格（`你 好`），本包只合并汉字/中文标点之间的空白，英文单词间的空格保留（engines/windows.ts:186-196）。
- **云引擎首版只接一家**：服务表里只认 `aliyun`（阿里云读光 RecognizeGeneral / 2021-07-07），多行时只用第一个填了名字的阿里云行；`lang` 参数对云引擎不生效（该接口没有语言参数，engines/cloud-aliyun.ts:270-282）。
- **识别结果会有上限**：原图 6MB（与 `read_image` 同一条红线，engines.ts:24-31）；视觉引擎输出上限 4096 token，达到上限会在正文末尾标一句「可能没抄完」；工具回执正文最多 20000 字，超了截断并注明原文长度（tools.ts:29-31、47-64）。
- **不做图片预处理**：不旋转、不缩放、不裁切、不做去噪；Windows 与阿里云各自内部有增强，视觉引擎完全靠模型。图太大或太歪时先自己处理再识别。
- **密钥只写不读**：AccessKeyId / AccessKeySecret 存 `~/.dsc/credentials.yaml`（mode 600），设置页每次打开都是空输入框，只显示「已配置 / 未配置」；已存的值无法从界面取回，忘了就去阿里云 RAM 控制台轮换（settings.ts:113-150）。
- **实验档**：`pneuma.experimental: true`，接口与配置项可能随版本调整。

## 行与开关

- 行 id `ocr`，包名 `@pneuma/ocr`，order 3786，`resolution: overridable`，默认关（`cordis.patch.yml` 里 `disabled: true`）。
- inject 三个服务：`llm`（视觉引擎）、`settings`（设置分区）、`tools`（注册工具）；provide 可选服务 `ocr`（`registerEngine` / `listEngines`），插件卸载时整张引擎注册表一起注销（index.ts:45-105）。
- 设置分区 id `ocr`、order 13，声明 `inSettings: true` 进桌面端设置页（index.ts:96-99、settings.ts:210-215）。
- 三个内置引擎各一个文件：`engines/vision.ts`（当前模型看图）、`engines/windows.ts`（PowerShell + WinRT `Windows.Media.Ocr`）、`engines/cloud-aliyun.ts`（阿里云读光，含 V3 签名纯函数）。
