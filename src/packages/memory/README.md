# memory（长期记忆）

一句话：memory 包把跨会话还要用的事实存成三格（全局事实、用户偏好、本工作区），再把这三种内容拼进每一轮请求里给模型看。

## Model Experience（模型体验）

- 注册工具 `memory`：动作 add / replace / remove，格位 memory（全局）/ user（偏好）/ workspace（本工作区），一次可以传多条 operations（`memoryTool`）。做梦轮另有一个 `verdicts` 参数（M3）：对【核对候选】逐条给 `confirmed` / `corrected` / `dropped`，与 operations 互斥；主回合不用它。
- 指针降级（M4）：`replace` 的新正文如果是一行 `详见 notes/<文件名>.md —— <摘要>`（严格格式见 `memory-demote.ts`），旧正文自动搬进 `~/.dsc/memory/notes/<文件名>.md`，格子里只留指针行；摘要必须原样取自旧正文（子串）。闸门（`memory.ts` 的 `planOperations`）：`wiki/` 仅当目标页存在时放行（M5 起；页不存在回「先在做梦轮用 wiki write 建页，或改用 notes/」）、`demoteAtPercent === 0` 拒、这一格用量没到线拒、旧条目已经是指针拒、旧正文不足 200 字拒、摘要不在旧正文里拒、同一批两处指向同一个 slug 拒。任何一条不满足整批不写；**近失指针**（以「详见」开头且提到 `notes/` 或 `wiki/`、但格式没对上）也整批拒收并给正确格式，不再静默退化成普通 replace——否则旧正文会被一行假指针换掉、原文无法恢复（复审 R1）。落盘顺序是**先写 notes、后写格子**（`applyMemoryOperations`）：notes 写失败一个格子字节都不写，绝不出现「指针在、正文没了」。`notes/` 不在注入里，模型要细节用 `read` 打开（系统提示段里给了绝对路径）。
- 知识库（M5，默认关）：常驻注册 `wiki` 工具，动作 `write` / `read` / `list` / `archive` / `stat`。`write` / `archive` 只在 `wikiEnabled` 且**做梦轮**放行（每轮写页 `wikiPagesPerDream` 页、归档 5 页预算，成功才计数）；`read` / `list` / `stat` 任何时候可用。`write` 校验 `sources ≥ 2`、`links` 目标页必须已存在、正文 ≤ `wikiMaxPageBytes`、`title + summary + sources + body` 过 `scanThreat`，再落盘并重算 `index.md`；`read` 未命中回「最像的 3 页」。知识库索引由尾部投影拼在三格快照之后（只收 `- `（短横线+空格）开头的页面行与自家的「（还有 N 页没列）」省略行、逐行安检、≤ `wikiInjectLines` 行（含省略行）；总开关或 `wikiEnabled` 关着时尾部输出与 M4 逐字相同）。系统提示段在 `wikiEnabled` 时多一句知识库目录。
- 提示词块：系统提示里只留一段**静态**说明（索引在消息末尾、读写用 memory 工具），`ctx.prompt.register('memory', …)`（`memorySectionText`）；它渲染时拼上 notes 绝对路径，路径由 `DSC_HOME` 一次定死、每次渲染不变，不影响前缀缓存。三格清单本身改由尾部投影（order 610）附在请求末尾（`offMemoryTail`）。
- 写入后立刻重算快照（`rebuild`），本会话下一次请求就用新的；同时置一条「你加载的副本已过期」提醒（`STALE_NOTE`）。提醒**按发起写入的会话 id 记**（`staleNotes`），只拼给那条会话，`dsc/turn-end` / `dsc/session-open` 也只清它自己那条（`dsc/turn-end` / `dsc/session-open` 的处理器）。不能第一次组装就消费：投影链对同一请求跑两遍会给出两份不同的消息。
- 做梦写入静默重算：做梦轮（`beginDream` 置的标记）写记忆时**不挂**「副本已过期」提醒，也**不弹审批卡**——那张卡挂在 `~/.dsc/memory/dreams/` 的临时会话上，界面的待办列表只渲染当前查看会话，用户看不见、必然等满超时。
- 做梦轮的硬边界（2026-11 M3）：做梦会话发起的写入里，`add` 只准新增这一轮发下去的待沉淀队列里的事实（M2 三级匹配）；`replace` / `remove` 先在**这一格**的开工快照里按整条正文全等定位、再退回子串，**且**命中条目的指纹必须在这一轮【核对候选】里（最多 5 条，输出按降级 / 陈旧 / 死重 / 新写入排序，M4 起最前是多一档「额度紧、可降级」；核对过的条目 7 天内不再给）。越界会被拒并列出这一轮的候选正文（`dreamBoundaryOf`）。批量有一条不合法就整批拒。
- M3 核对判定：做梦轮用 `verdicts` 给候选下结论——`confirmed` 不碰盘，`corrected` 用 `content` + `quote`（`quote` 是你查到的原文片段，必须出现在 `content` 里）改写，`dropped` 的原样条目归档后删除。`old_text` 先按整条正文全等匹配、再退回子串；同正文出现在多个格子时用可选 `target` 消歧。判定整批要么全接受要么全拒；`endDream` 把这一轮计数写进 `.verify.json` 并把计数返回给做梦器。
- 出处台账（M3）：每次工具写入落盘成功后按「前/后条目差集」记 `~/.dsc/memory/.origin.json`（新增记出处、消失删出处；服务侧 `service.write` 不记），键复用 `.usage.json` 的 `entryUsageKey`。出处只用于判断「新写入待核对」，不参与注入或清理。
- 服务契约多三个做梦入口：`beginDream`（交条目快照 + 待沉淀队列 + 核对候选，并置「做梦进行中」）、`endDream`（清标记并返回这一轮确认 / 纠正 / 删除各几条；成功/跳过/打断/出错都要调）、`dreams`（读 `~/.dsc/memory/.dreams.json` 最近 20 轮，账本读取见 `dreams.ts` 的 `readDreams`）。做梦器只给料与驱动，自己不碰磁盘上的记忆文件。
- 额度：global 2200、user 1375、workspace 2200 字（`MEMORY_LIMIT_DEFAULTS`）；写满整次拒绝，并把当前条目回吐给模型，让它自己合并（`reportOf`；失败分支带现状回吐）。
- 写失败计数与「本回合直写过」**按会话记**（`failedWrites` / `wroteThisTurn`）：做梦或队友写失败不会锁住用户当轮的记忆写入，它们写成功也不会跳过用户的自动复盘。
- 自动复盘：默认每 10 个有实质内容的用户回合起一轮，只准 add。
- 整包停用之后，模型侧少掉：消息末尾那一栏记忆、`memory` 工具、以及每 10 回合一次的自动复盘。**注意区分**：设置里把「长期记忆」关掉（`enabled: false`）时工具仍在目录里——它不撤注册，只在调用时回「现在是关着的」；只有停用整个包才会真的少掉工具。

## Known Limitations（已知限制）

- 额度写满不截断：整次拒绝，不替用户丢条目（文件头 8 行，回吐见 `reportOf`）。
- 写记忆默认不弹审批卡：`writeApproval` 默认 false（`DEFAULT_MEMORY_CONFIG`），打开后才走 `ctx.approval.decide`（工具入口的审批分支）；但**做梦轮永远跳过审批**（原因见 Model Experience），打开审批也只管用户会话。
- 整理（prune）只移不删：陈旧且从没被引用过的条目搬进同目录的 `.archive.md`（文件头 12 行）。
- 注入有上限：最多 200 行、25000 字（`DEFAULT_MEMORY_CONFIG` 的 `maxIndexLines` / `maxIndexChars`），被预算挤掉的条目不进提示词。
- 做梦边界按「整份开工快照 + 这一轮的核对候选」判：候选的计算只吃当前条目、`.usage.json`、`.origin.json`、`.verify.json`、`pruneAfterDays` 与 `demoteAtPercent`，不预估「这条以后还会不会被用」；候选之外的条目这一轮一律不准改（下一轮可能轮到）。
- 与 dsh 同族能力的差异：待确认，本包只说自己前三条设计与 Hermes 的 memory_tool.py 对过（文件头 7 行），没提 dsh。
- `notes/` 只增不减（M4）：降级搬进去的正文没有回收路径，指针条目后来被删/改写时 notes 文件仍留在盘上（孤儿文件不参与注入，只占磁盘）。
- `notes/` 写入没有跨进程锁（M4）：同一 slug 被两个宿主同时以**不同**正文降级时，后 rename 的会盖掉先写的（单进程内会拒）；与 `.origin.json` / `.verify.json` 同类。
- 指针摘要只校验「出现在旧正文里」（M4）：与 M3 的 `quote` 校验同一档强度，摘得对不对仍靠模型。
- 知识库坏页不计入总量刹车（M5）：页数 / 总字节只数好页；外部改坏的页只体现在 `stat.brokenPages`，
  磁盘实际用量可能超过上限（有意的取舍：不让「改坏一页」变成「再也写不进新页」）。
- read 之后索引里的「用过 N 次」滞后（M5）：`bumpWikiRead` 只改台账、不重算 `index.md`，要等下一次
  write / archive 才更新；`stat` 的页数则是实时算的。
- wiki 指针的跨工作区语义（M5）：指针行只写 `wiki/<slug>.md`，解析用当前会话 cwd 的
  `workspaceKey`；同一条记忆在别的仓库里看，这行指针可能指不到页或指到同名页。
- 空记忆时不做自由建库（M5）：做梦轮仍按「条目快照空 + 待沉淀队列空 → 跳过」；知识库页只在
  有记忆条目 / 队列 / 候选可依的轮次里建。
- 知识库没有跨进程锁（M5，与 `notes/` 同类）：两个宿主同时以不同正文写同一个 slug 时，后
  `rename` 的会盖掉先写的（单进程内会拒）；`notes/` 孤儿回收与跨进程锁留 M6。

## 行与开关

- 行 id `memory`，包名 `@pneuma/memory`，order 280。
- resolution 是 overridable：profile 里同名的新版本可以覆盖它（`core/plugin-loader` 的 profile 覆盖逻辑）。
- 默认开：cordis.patch.yml 里没有 `disabled`。
- inject 八个服务：`session`、`tools`、`prompt`、`approval`、`agent`、`commands`、`transcript`、`settings`。
- 数据落在 `~/.dsc/memory/`（文件头 5 行）：三格 `MEMORY.md` / `USER.md`、`.usage.json`、`.eval.json`、`.dreams.json`、`.origin.json`（出处台账）、`.verify.json`（核对台账）、`notes/`（M4 指针降级搬进来的正文）、`wiki/<工作区键>/`（M5 知识库：`index.md` 注入源、`<slug>.md` 页面、`.archive/` 归档、`.wiki.json` 台账）与工作区 `.pending.json`；设置分区 id `memory`（`ctx.settings.registerSection` 注册的 `memory` 分区，数字字段 `demoteAtPercent` 默认 90、0 = 关；M5 加 `wikiEnabled`（默认 false）与 `wikiMaxPages` / `wikiTotalBytes` / `wikiMaxPageBytes` / `wikiInjectLines` / `wikiPagesPerDream` 五个刹车），命令 `/memory show | eval | refresh | prune | pending [drop <序号> | drop all] | wiki stat|list [前缀] | clear` 看额度、条目、待沉淀队列、核对统计与知识库读数（`ctx.commands.register` 注册的 `/memory`）。
