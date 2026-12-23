# ui-composer（输入区）

一句话：输入区界面单元——输入框、模型与推理等级合一的一颗胶囊、权限预设、附件与排队消息条；模式（预设）钮挂在顶栏标题旁。

## Model Experience（模型体验）

- 纯界面单元：宿主半是空 `apply`，不注册工具、不写提示词（index.ts:3-9、30）。
- 用户消息经 `submit` 进入回合；插话与打断也走宿主通道，不另起一条模型链路（ui/ui.tsx:383、397、415）。
- `/` 指令在入口被拦下，不再把斜杠文本当普通消息发给模型（ui/ui.tsx:21-23）。
- 权限预设的写路径走原生桥 `usePermissionPreset`，不在界面通道白名单里（ui/ui.tsx:14-20、433-435）。

## 面板与数据

- 四个槽：通知条 order 40、排队条 order 45、输入框 order 50，排队条紧贴在输入框**上面**（ui/ui.tsx:156-158）；模式（预设）钮单独挂顶栏标题旁 `shell.header.lead`、order 10（ui/ui.tsx:160），排在「智能体团队」钮（order 20）前面。
- 模型与推理等级是**同一颗** chip：两个读数写在一颗钮上，点开是两行卡（模型 / 推理等级），点某一行才进各自的二级面板（ui/model-controls.tsx:555、573；三页互斥见 :254、:264）。
- 数据来自快照：`turnState`、`hasApproval`、`inboxCount`、`permissionPresets`、`preset`、`git`、`sessionPath`、`acceptsInput`（ui/ui.tsx:167-177）。
- **只读会话的输入位**（2026-11-19）：快照的 `status.acceptsInput === false` 时（收工的队友、一次性的子智能体），整张输入卡片换成一行说明，不给一个「敲完发现被吞」的输入框（ui/ui.tsx:697-716；样式 `.composer-readonly`）。判据来自 `agent.acceptsInput`（常驻 agent 或带 driver 的队友登记），缺省（老宿主不给这一项）按能输入画。
- 发送走 `submit`，插话走 `steerQueued`，打断走 `interrupt`（ui/ui.tsx:383、397、415）。
- 队列条用 `editQueued` / `removeQueued` / `steerQueued` 改收件箱（ui/queue-dock.tsx:76-103）。
- 停用后：输入框、模型与档位胶囊、附件、排队条、顶栏那颗模式钮一起消失；首屏能力卡的 `composerDraft` 写入服务也没了（ui/ui.tsx:111-125）。

## Known Limitations（已知限制）

- 草稿正文 / 历史 / 已完成上传的附件按会话持久化到 `localStorage`（`draft-persist.ts`，键 `dsc.composer.drafts.v1`，最多 50 份；写盘防抖 300ms，关页/失焦/卸载立即 flush）；上传中的 blob 地址与失败附件不保存；隐私模式 / 配额满时静默降级为进程内存档（ui/ui.tsx 的 `DRAFT_STORE` 与 `draft-persist.ts`）。桌面壳每次启动换随机端口属于跨源，因此同时镜像一份到宿主 `settings.json`（`ui.composerDrafts`，经 `getUiPrefs`/`setUiPrefs`），跨宿主重启时合并恢复；本地同源草稿优先，水合完成前不写宿主。宿主镜像导出预算 29KB（对齐 `setUiPrefs` 的 32KB 实参上限），单条超预算时先丢最旧历史再截正文/附件；远程壳读写 `getUiPrefs`/`setUiPrefs` 时草稿字段被剥离，不透出也不接受覆写。
- 历史输入只留 50 条（ui/ui.tsx:115）。
- 权限预设写口只对装了 preload 的桌面窗口开放，浏览器里点选项会明确说不行（ui/ui.tsx:18-20）。
- 视频要在本机抽 6 帧当图片带给模型，不支持视频输入的模型只能看关键帧（ui/ui.tsx:26-28）。
- 输入框自动增高上限 200px（ui/ui.tsx:112-113）。

## 行与开关

- 行 id `ui-composer`，包名 `@pneuma/ui-composer`，order 353（package.json:10-18）。
- resolution 是 overridable；默认开（cordis.patch.yml 里没有 `disabled`）。
- dsh.client：platform `pneuma`、api `^0.9.0`、phase `early`，没有 inject（package.json:20-26）。
- 宿主半 inject 无；界面半 provide `composerDraft`（index.ts:15-30；ui/ui.tsx:117-121）。
