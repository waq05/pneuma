# remote（远程控制）

一句话：remote 包把这条会话开给同一局域网里的手机浏览器，管谁伺服、谁能进来、进来能做什么、有事怎么通知。

## Model Experience（模型体验）

- 不注册工具、不注册提示段、不做投影：它对模型没有直接贡献，全部工作在 HTTP / WebSocket 服务与界面快照上（index.ts:427-431）。
- 手机端只有壳一档（`ui-shell` 产物，与桌面同源）；经典档已于 2026-11-23 删除，壳产物缺失时给说明占位页（见下一节）。
- 唯一碰得到模型可见面的地方：命令输出经 `transcript.system` 落成会话条目，手机与桌面读同一份（index.ts:80）。
- 停用之后，模型侧没有变化：不注册工具与提示段，也就没有可少的东西；用户侧失去手机接入、审批卡与轮完成的推送（文件头 1-4、20-22）。

## 手机壳（只有一档）

- 手机端加载的就是与桌面同源的**插件壳**（`ui-shell` 产物，`lib/ui/assets`）：静态产物、启动图（`/boot.js`）、数据通道（`/api/events` + `/api/invoke`）三件都从 remote 这一侧出。
- 壳产物没构建时不再回落任何旧界面：`GET /` 给一张说明占位页（一句人话 + `pnpm run build:ui` + 重启宿主），对话流里同时说一声（routes.ts 的 `SHELL_MISSING_HTML`、index.ts 的 `shellUiOf`）。经典档（`remote-web/`）已于 2026-11-23 删除。
- 未配对时 `GET /` 仍是配对页、`/pair.js` 仍拿得到；配对成功换 HttpOnly 设备 Cookie（EventSource 带不了自定义头）。
- 数据通道的方法白名单是 `REMOTE_SHELL_METHODS`（`types.ts`）：底子是 `REMOTE_METHODS`，多出 `setUiPrefs`、`restoreSessions`、`listUiCommands` / `runUiCommand`、设置页两块只读投影（`getModelConfig` / `listPresets` / `readPreset`）、`usePreset`、`superagentPeekSession`；每条都要过 `validateUiArgs` 的形校验，凭据写入与宿主生命周期一律不在里面。

## Known Limitations（已知限制）

- 默认关：偏好里 `remote.enabled` 是 false，要用户在设置里打开（core/prefs.ts:316）。
- 进门的规矩：配对码 8 位、30 分钟有效、错 5 次锁 1 小时，明文码与 token 只落 sha256、码不进 transcript；所有路由都查 Host 头，必须是 IP 字面量或 localhost 且端口对得上，用来挡 DNS rebinding（文件头 11-14，core/remote/pairing.ts:26-38）。
- 只开一份方法白名单：凭据类（saveProvider / setProviderKey / setSettingValue / runSettingAction）与宿主生命周期（dock / exit）一律不开放（文件头 16-18）。
- 同一台机器只允许一个进程听端口：先抢 `~/.dsc/remote/.owner.json` 主控位，抢不到就完全休眠、每 30 秒回头看一次（文件头 6-9、index.ts:96）。
- 通知有节流：同类推送 10 秒一次，卡挂满 120 秒还没人理最多再提醒 3 声，短于 15 秒的轮不通报（index.ts:98-106）。
- 帧协议只留最近 120 帧：客户端带的 `lastSeq` 落在缓冲窗口外就回落成 hello + 一帧全量（文件头 24-32）。

## 行与开关

- 行 id `remote`，包名 `@pneuma/remote`，order 9020。
- resolution 是 overridable（package.json 的 `pneuma.resolution`）。
- 插件默认挂载（`cordis.patch.yml` 里没有 `disabled`），但远程功能默认关，要开 `prefs.remote.enabled`（core/prefs.ts:316）。
- inject 六个服务：`session`、`transcript`、`agent`、`ui`、`approval`、`settings`（index.ts:431）。
- 设置分区 id `remote`，order 40；默认端口 17321，可填 1024..65535（index.ts:836-857，core/prefs.ts:101-103）。
- `pneuma.title` 2026-11-04 起是「远程控制」，与设置页里那个分区同名（原为包名 `remote`，两处对不上）。
