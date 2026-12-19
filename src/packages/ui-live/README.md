# ui-live（实时看屏界面）

一句话：实时看屏的界面单元——连续采集主屏并跑 WebCodecs 编码，把模型返回的标注画到桌面透明叠加层上，并提供开始 / 停止 / 指令 / 确认 / 日志的控制页。

## Model Experience（模型体验）

- 纯界面单元：宿主半是空 `apply`，不注册工具、不改提示词（index.ts）。
- 不直接调用模型：它把每轮最新一帧压成 JPEG 上传附件仓库，再把引用发给宿主方法 `liveStep`；模型规划、安全判定与 koffi 执行都在 `@pneuma/live-computer`（README.md、ui/controller.ts）。
- 界面画到桌面上的标注来自宿主返回的归一化 0–1000 坐标，经 `toOverlayOps` 换算成叠加层窗口局部 DIP 坐标（ui/protocol.ts）。
- 停用本单元后：模型侧能力不变（宿主插件仍可被其他界面调用），只是桌面端不再有控制页与叠加层绘制。

## Known Limitations（已知限制）

- 只在桌面版可用：需要 `window.dscNative` 的原生桥（透明叠加层 `liveOverlay`、显示器信息 `liveDisplayInfo`）；浏览器 / 手机壳里打开这一页只显示一句说明（ui/controller.ts）。
- 连续采集只拍主显示器：桌面主进程的 `setDisplayMediaRequestHandler` 自动选主屏；叠加层覆盖整个虚拟桌面但标注按主屏矩形映射。
- 触发是用户驱动的：`requestVideoFrameCallback` + `VideoEncoder` 持续跑，但模型规划只在发指令 / 只看一眼 / 确认时发生。
- `MediaStreamTrackProcessor` 没有用（改用 `<video>` + `requestVideoFrameCallback`，兼容面更宽）；WebCodecs 不可用时只保留连续采样并显示一条提示。
- 每轮上传的帧在宿主读完即删；上传走现有 `/api/attachments`（请求体上限 20MB，JPEG 帧远小于它）。

## 行与开关

- 行 id `ui-live`，包名 `@pneuma/ui-live`，order 370，默认装载（不写 disabled）。
- 页面入口在 `shell.sidebar.user-actions`（用户条右侧图标键，order 10）与 `shell.page`（order 40）。
- 宿主包 `@pneuma/live-computer` 默认关；宿主没开时页面显示「未启动」。
