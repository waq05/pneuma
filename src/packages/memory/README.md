# memory（长期记忆）

一句话：memory 包把跨会话还要用的事实存成三格（全局事实、用户偏好、本工作区），再把这三种内容拼进每一轮请求里给模型看。

## Model Experience（模型体验）

- 注册工具 `memory`：动作 add / replace / remove，格位 memory（全局）/ user（偏好）/ workspace（本工作区），一次可以传多条 operations（index.ts:405-513）。
- 提示词块：系统提示里只留一段**静态**说明（索引在消息末尾、读写用 memory 工具），`ctx.prompt.register('memory', …)`（`MEMORY_SECTION_TEXT`，index.ts:514）；三格清单本身改由尾部投影（order 610）附在请求末尾（`offMemoryTail`，index.ts:277）。
- 写入后立刻重算快照（`rebuild`，index.ts:213），本会话下一次请求就用新的；同时置一条「你加载的副本已过期」提醒（`STALE_NOTE`，index.ts:254）。提醒**按发起写入的会话 id 记**（`staleNotes`，index.ts:246-258），只拼给那条会话，`dsc/turn-end` / `dsc/session-open` 也只清它自己那条（index.ts:1028、1046）。不能第一次组装就消费：投影链对同一请求跑两遍会给出两份不同的消息。
- 做梦写入静默重算：做梦轮（`beginDream` 置的标记）写记忆时**不挂**「副本已过期」提醒（index.ts:499），也**不弹审批卡**（index.ts:464）——那张卡挂在 `~/.dsc/memory/dreams/` 的临时会话上，界面的待办列表只渲染当前查看会话，用户看不见、必然等满超时；做梦写入的边界由候选集（M2）与额度硬拒兜底。
- 服务契约多三个做梦入口：`beginDream`（交条目快照 + 置「做梦进行中」）、`endDream`（清标记，成功/跳过/打断/出错都要调）、`dreams`（读 `~/.dsc/memory/.dreams.json` 最近 20 轮，账本读取见 dreams.ts:52）（index.ts:532-558）。做梦器只给料与驱动，自己不碰磁盘上的记忆文件。
- 额度：global 2200、user 1375、workspace 2200 字（memory.ts:96-100）；写满整次拒绝，并把当前条目回吐给模型，让它自己合并（reportOf，index.ts:374-381；失败分支带现状回吐）。
- 写失败计数与「本回合直写过」**按会话记**（failedWrites / wroteThisTurn，index.ts:315、326）：做梦或队友写失败不会锁住用户当轮的记忆写入，它们写成功也不会跳过用户的自动复盘（index.ts:1042-1062）。
- 自动复盘：默认每 10 个有实质内容的用户回合起一轮，只准 add（index.ts:1072-1079）。
- 整包停用之后，模型侧少掉：消息末尾那一栏记忆、`memory` 工具、以及每 10 回合一次的自动复盘。**注意区分**：设置里把「长期记忆」关掉（`enabled: false`）时工具仍在目录里——它不撤注册，只在调用时回「现在是关着的」（index.ts:446、464）；只有停用整个包才会真的少掉工具。

## Known Limitations（已知限制）

- 额度写满不截断：整次拒绝，不替用户丢条目（文件头 8 行，回吐见 index.ts:374-381）。
- 写记忆默认不弹审批卡：`writeApproval` 默认 false（memory.ts:107），打开后才走 `ctx.approval.decide`（index.ts:464-483）；但**做梦轮永远跳过审批**（原因见 Model Experience），打开审批也只管用户会话。
- 整理（prune）只移不删：陈旧且从没被引用过的条目搬进同目录的 `.archive.md`（文件头 12 行）。
- 注入有上限：最多 200 行、25000 字（memory.ts:112-113），被预算挤掉的条目不进提示词。
- 与 dsh 同族能力的差异：待确认，本包只说自己前三条设计与 Hermes 的 memory_tool.py 对过（文件头 7 行），没提 dsh。

## 行与开关

- 行 id `memory`，包名 `@pneuma/memory`，order 280。
- resolution 是 overridable：profile 里同名的新版本可以覆盖它（core/plugin-loader.ts:1306-1312）。
- 默认开：cordis.patch.yml 里没有 `disabled`。
- inject 八个服务：`session`、`tools`、`prompt`、`approval`、`agent`、`commands`、`transcript`、`settings`（index.ts:175）。
- 数据落在 `~/.dsc/memory/`（文件头 4 行）；设置分区 id `memory`（index.ts:767 起），命令 `/memory` 看额度与条目（index.ts:564 起）。
