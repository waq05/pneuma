# ui-live（实时看屏界面）

一句话：实时看屏的界面单元——侧栏用户条右侧只有开始/停止开关（没有独立页面）；运行期间由桌面主进程显示桌面胶囊与透明标注叠加层，控制器负责连续采集、音频、SSE 实时事件与胶囊状态同步。

## Model Experience（模型体验）

- 纯界面单元：宿主半是空 `apply`，不注册工具、不改提示词（index.ts）。
- 不直接调用模型：实时模式下把麦克风 100ms PCM 块经 `liveRealtimeAudio`、1fps JPEG 画面经 `liveRealtimeImage` 交给宿主 `@pneuma/live-computer`（由它连 Qwen-Omni-Realtime）；回退模式下把帧上传附件仓库再调 `liveStep` 走 DeepSeek 视觉工具调用。
- 宿主推来的统一实时事件（`dsc/live-event` → SSE `event: live` → `HostChannel.onLive`）驱动字幕、音频播放（24k PCM）、叠加层标注/横幅与确认卡；也处理 `annotations-clear`、`label-updated`、`safety`、`audio-clear`、`submit-text`、`mic-level`、`planner-setting`（含 `directive` 短提示）、`voice-activity`（用户/助手说话起止）、`log` 等归一事件。
- 运行偏好来自 `liveStatus.preferences`：采集帧率、主屏/全部显示器、是否开麦、麦克风设备名、系统音频 loopback、TTS 回读、空闲/确认超时、当前上下文与唤醒词开关/口令/识别引擎（`wakeWordAsr`，默认 `auto`，本地模型就绪时走离线 SenseVoice，否则 Qwen 实时转写）。全部显示器模式把多屏合成为一张虚拟桌面画面并按虚拟桌面换算坐标；系统音频由屏幕采集的 loopback 轨与麦克风在 WebAudio 里混音，模型说话（`speaking`）、本地 PCM 队列仍在播放或本地 TTS 朗读期间会把 loopback 增益置 0，避免把模型自己的声音采回上行；回读用 `speechSynthesis` 朗读最终回复，打断/清音频时立即取消。
- 唤醒词监听（`wakeWordEnabled`，默认关闭）：空闲时控制器用 `WakeWordListener`（`audio.ts` 的 `WakeVad`）监听麦克风——本地能量 VAD 只在确认人声时按 100ms 块经 `liveWakeAudio` / `liveWakeCommit` 上传片段（预录 400ms、静音 600ms 收尾、单段上限 12s）；宿主按 `wakeWordAsr` 选本地离线 SenseVoice 或 Qwen 实时转写（`auto` 本地就绪优先），命中后发 `wake-detected`。控制器收到命中后先进入 2.5 秒可取消确认（侧栏入口或停止可取消，8 秒冷却内不重复触发），再自动 `start()`；监听失败按 15→30→60→120→300 秒（±20% 抖动）退避重试，后端标为 `permanent` 的配置/权限错误停止自动重试，等设置变更或手动触发。界面这一侧不区分引擎，片段格式与事件协议相同。会话开始/停止会自动暂停/恢复监听；侧栏按钮空闲监听时显示强调色圆点与「说口令开始」提示；设置保存的 `preferences` 事件会立即刷新监听状态——口令或识别引擎变化时控制器自动停掉旧监听并按新设置重启。
- 实时画面帧带 `{epoch, revision, capturedAt}` 元数据（`capture.ts` / `sendImageFrame`），宿主据此做新鲜度校验与 `annotations.clear` 的 `ingress` 匹配；多屏切换/分辨率变化会推进 epoch。
- 胶囊展开面板可编辑会话上下文（保存调 `liveSetContext` 并立即告知模型）、查看日志、清空标注、开关叠加层/系统音频/本地朗读/Planner Hold；控制台在待确认时显示倒计时与动作摘要（支持胶囊聚焦时 Y/N/Esc），双层 Esc（700ms 内）触发急停；状态区带 `role=status`/`aria-live`、按钮带本地化 `aria-label` 与键盘焦点样式；并在叠加层顶部显示横幅（待确认 / 标签 / 安全提示 / Planner Hold / Directive）。运行中切换系统音频会重开采集与麦克风混音管线；切换朗读用 `liveSetPreference` 写回设置。
- 实时状态细化：胶囊显示「正在听… / 正在操作… / 正在说话… / 实时看屏中 / Planner Hold」；`voice-activity` 事件驱动听/说指示，`annotations-preview` 事件用于流式墨迹/标注预览，随后由最终 `annotations` 覆盖；物理键鼠打断由宿主进入 Planner Hold 后经 `planner-setting` 同步到胶囊与横幅。
- 界面画到桌面上的标注来自宿主返回的归一化 0–1000 坐标，经 `toOverlayOps` 换算成叠加层窗口局部 DIP 坐标（ui/protocol.ts）；主屏模式映射主屏矩形，全部显示器模式映射虚拟桌面。
- 停用本单元后：模型侧能力不变（宿主插件仍可被其他界面调用），只是桌面端不再有开关、胶囊与叠加层绘制。

## Known Limitations（已知限制）

- 只在桌面版可用：需要 `window.dscNative` 的原生桥（叠加层 `liveOverlay`、胶囊 `liveCapsule`、显示器信息 `liveDisplayInfo`）；浏览器 / 手机远程壳里入口隐藏，状态刷新静默跳过（不再加载即弹「远程壳不开放 liveStatus」）。
- 连续采集默认只拍主显示器；选「全部显示器」时按主屏优先顺序逐台 `getDisplayMedia` 并在离屏画布合成（最长边 2560，WebCodecs 编码默认关闭，需要诊断时用 `encodeVideo: true` 打开且只按 1fps 计数）。单台采集失败/系统收回会触发统一收尾。启动途中点停止会用代际号让挂起中的 `getDisplayMedia` / `getUserMedia` 返回后立刻停轨，不会留下孤儿采集；麦克风 8 秒超时会取消挂起启动并保持文字会话。
- 实时模式的画面是 1fps JPEG 抽帧（按 190KB / base64 253,336B + 元数据 < 254,976B 预算，超过宿主 250KiB 上限时逐级降分辨率，仍不合规则跳过本帧不计入连续失败）；连续 3 次抓帧/发送失败自动停止会话。胶囊状态载荷按 UTF-8 字节裁剪到 60KB 以内（保留最新日志与确认卡），被拒时至少写一条日志。麦克风采集用 WebAudio ScriptProcessor（不依赖 AudioWorklet），AudioContext 16k 采集 / 24k 播放；音频上行队列最多 10 块（丢最旧、保留最新并在日志/状态计数），系统音频 loopback 仅 Windows，且与麦克风混音后作为单路 16k PCM 上行。
- 唤醒词是默认关闭的可选实现：开启后麦克风在空闲时持续占用；`wakeWordAsr=qwen` 时人声片段上传到 Qwen 实时接口转写（需要实时模型凭据），`local` 或 `auto` 且本地模型就绪时走 local-asr 离线识别（需先下载模型，不消耗云端额度）；本地能量 VAD 在持续强噪声环境可能误分段。默认口令 `hey skydive` 兼容常见中文前导词，也可在设置里改成自定义短语。
- 输入是用户驱动的：实时模式说话或打字触发；回退模式在输入 /「看一眼」时触发一次 `liveStep`。停止后迟到的规划/确认结果按会话代际号丢弃，不写日志、不弹确认卡、不画标注。
- 胶囊窗口的按钮文案由 state.locale 选中文/英文；日志来自控制器最近 30 条。胶囊默认停在主屏工作区右上角（下移 88px 避开浏览器标签栏/地址栏与窗口控制按钮，可拖动并记住位置）；被外部关闭（如 Alt+F4）会通知渲染层并停止会话；急停快捷键注册失败写 stderr、不再谎报可用并提示改用胶囊/侧栏停止。胶囊自身与叠加层都用 `SetWindowDisplayAffinity` 排除采集。
- 每轮上传的帧在宿主读完即删；上传走现有 `/api/attachments`（请求体上限 20MB，JPEG 帧远小于它）。

## 行与开关

- 行 id `ui-live`，包名 `@pneuma/ui-live`，order 370，默认装载（不写 disabled）。
- 唯一入口在 `shell.sidebar.user-actions`（用户条右侧图标键，order 10）；点击 = 开始 / 停止，不切页。
- 宿主包 `@pneuma/live-computer` 默认关；宿主没开时开关报错并提示去插件中心打开。
