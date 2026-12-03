# memory（长期记忆）

一句话：memory 包把跨会话还要用的事实存成三格（全局事实、用户偏好、本工作区），再把这三种内容拼进每一轮请求里给模型看。

## 快速开始（用户）

- 默认开、不用配：三格记忆每轮自动附在消息末尾；模型想记时调 `memory` 工具，写入后本会话下一次请求就带上最新一份。
- 看它记了什么：终端打 `/memory`（等于 `/memory show`）；整理陈旧条目 `/memory prune`；看排队等做梦落盘的事实 `/memory pending`。
- 想关某个功能：终端 `/settings` →「长期记忆」，或桌面端插件中心点这张卡进详情页改同一份配置（本包没有 `pneuma.toggleable`，整包开关在内核档里是锁死的）。
- 完整使用说明（默认值、命令表、设置项、数据备份、排错）：[docs/memory-usage.md](../../../docs/memory-usage.md)。

## Model Experience（模型体验）

- 注册工具 `memory`：动作 add / replace / remove，格位 memory（全局）/ user（偏好）/ workspace（本工作区），一次可以传多条 operations（`memoryTool`）。做梦轮另有一个 `verdicts` 参数（M3）：对【核对候选】逐条给 `confirmed` / `corrected` / `dropped`，与 operations 互斥；主回合不用它。
- 主回合写记忆降频（M2，`feedbackOnly` 默认开）：只**直接**写 `replace`、`remove` 和 `add` + `type: feedback`；其余 `add` 的 fact / reference 进 `.pending.json` 待沉淀队列（不落格、不占额度、不注入），做梦轮再落盘。用户在同一条消息里明确说「记住 / 记下 / 帮我记 / 别忘了 / remember」时整批直写。`feedbackOnly: false` 等于回到「模型想记就记」。入队回执只报队列条数、不回原文；队列写盘失败会明说「没记下，请写进回话」。审批（`writeApproval`）开着时做梦轮不落盘，队列改由用户用 `/memory pending approve <序号>|all` 批准（M6）。
- 跨进程写保护（M5 审计 E2，M6 扩容）：三格 `MEMORY.md`、`.archive.md` 与 `.usage.json` / `.pending.json` / `.origin.json` / `.verify.json` 的读改写都在 `memory-lock.ts` 的 `<文件>.lock` 目录锁里（等 2 秒、10 秒判陈旧）。M6 起 `notes/` 写盘、`.eval.json` 也各有锁（`.eval.json` 等锁上限 100ms），做梦账本 `.dreams.json` 的锁在 memory-dream 包的 `dream-lock.ts`。拿不到锁时工具回「另一个进程正在写这份记忆文件，稍后再试」，**不覆盖**别人的更新。
- 删除一律进归档（M5 审计 A2，M6 收进写事务）：主回合 `remove`、设置页「删除单条」、做梦轮 `dropped` 删掉的条目，都由 `applyMemoryOperations` 在三格写盘成功之后、按「计划前快照 vs 计划后条目」的差集追加进同目录 `.archive.md`（归档的是带类型前缀的原条目）。回执末尾补一句「归档：已归档 N 条原条目」；归档失败只在回执补一句「删除已成功，但原条目没能写进归档」，不把删除说成失败。
- 写入原子性（M6）：三格、`.archive.md`、清空一格（`clearCell`）、整理（`pruneCells`）、`.eval.json` 都是「同目录临时文件 + rename」原子替换。批量写分两段：写 tmp 之前先把全部目标 precheck 一遍，任一格只读就整批不写、一个 tmp 都不留（回执点名哪几格只读）；全部就绪后再逐个 rename。读侧不会读到半截 Markdown。中途仍有格子失败时回执点名「部分写入：X 已落地，Y 失败」，说明「已落地格子里删掉的条目这次没补归档」，`cells` 回读现状——半批不是事务，别当成一个字节都没动去原样重试。
- 整理顺序（M6，二次复审）：`pruneCells` 与删除路径同口径——先原子写 keep，成功之后才把移走的条目追加进 `.archive.md`。写 keep 失败就一条都不移、也不归档，回执说「这次没整理成」；归档失败但整理已成功时回执说「已整理，但移走的条目没能写进归档」，不把整理说成失败。
- 外部手改留副本（M6）：`<文件>.bak.<13 位毫秒>`，同一毫秒再撞名按 `-1` / `-2` 顺延，两个进程不会互相覆盖副本。源文件已被外部删除时**不造空副本**，回执直说「原文件已不存在，没有可留的副本」。
- 被拦内容只替呈现（M5 审计 E3）：工具成功/失败回执、做梦视图（条目 / 队列 / 候选 / 知识库索引）与 `wiki read` 都会逐条过 `scanThreat`，不过的换成 `[BLOCKED: …]` 标记；**磁盘上的原文一个字节不动**。
- 指针降级（M4）：`replace` 的新正文如果是一行 `详见 notes/<文件名>.md —— <摘要>`（严格格式见 `memory-demote.ts`），旧正文自动搬进 `~/.dsc/memory/notes/<文件名>.md`，格子里只留指针行；摘要必须原样取自旧正文（子串）。闸门（`memory.ts` 的 `planOperations`）：`wiki/` 仅当目标页存在时放行（M5 起；页不存在回「先在做梦轮用 wiki write 建页，或改用 notes/」）、`demoteAtPercent === 0` 拒、这一格用量没到线拒、旧条目已经是指针拒、旧正文不足 200 字拒、摘要不在旧正文里拒、同一批两处指向同一个 slug 拒。任何一条不满足整批不写；**近失指针**（以「详见」开头且提到 `notes/` 或 `wiki/`、但格式没对上）也整批拒收并给正确格式，不再静默退化成普通 replace——否则旧正文会被一行假指针换掉、原文无法恢复（复审 R1）。落盘顺序是**先写 notes、后写格子**（`applyMemoryOperations`）：notes 写失败一个格子字节都不写，绝不出现「指针在、正文没了」。`notes/` 不在注入里，模型要细节用 `read` 打开（系统提示段里给了绝对路径）。
- 查重按正文（M5 审计 A4，M6 扩到正文）：`add` 与 `replace` 的新正文若与同格另一条**正文**逐字相同（类型前缀不同也算重复），整批拒。`add` 撞已有正文的拒绝话术给出能照做的出路：按正文说「删掉那条」在旧数据两条同正文共存时会同时命中、删不掉，所以提示「改写重复的那条（`old_text` 写整行、带上 `[feedback]` 这类类型前缀就能唯一定位），或先清空整格再重写」（二次复审 A5；`replace` 撞已有正文的 `DUPLICATE_REPLACE_ERROR` 文案不变）。为什么要按正文：`usage` / `origin` / `verify` 三份台账都按正文记账，两条类型不同、正文相同的条目会共用同一份记账。只拦这一批新进来的冲突，盘上早已存在的同正文重复不锁死整格。
- `operations` 数组项的 `target` 与单条入参一样认别名（`memory` / `project` → global，`profile` → user，`repo` / `cwd` → workspace）：schema 里写 `memory | user | workspace`，批量里也照收（M5 审计 A3）。
- 知识库（M5，默认关；M6 维护动作）：常驻注册 `wiki` 工具，动作 `write` / `read` / `list` / `archive` / `stat` / `missing`。`write` / `archive` 只在 `wikiEnabled` 且**做梦轮**放行（每轮写页 `wikiPagesPerDream` 页、归档 5 页预算，成功才计数）；`read` / `list` / `stat` / `missing` 任何时候可用。`write` 校验 `sources ≥ 2`、`links` 目标页必须已存在、正文 ≤ `wikiMaxPageBytes`、`title + summary + sources + body` 过 `scanThreat`，再落盘并重算 `index.md`；`read` 未命中回「最像的 3 页」。`missing`（M6）只读：列出被别的页 `links` 引用、但页还不存在的 slug 与引用者，按引用次数降序、最多 20 条，用来补缺口或删掉过期 links。`/memory wiki missing` 命令同一口径。
- 知识库 90 天自动归档（M6）：`beginDream` 读索引之前与 `/memory wiki stat` 时各做一次 `archiveStaleWikiPages`——只归「从未读过、有效更新时间超过 90 天」的页，**跳过被任何可解析页 `links` 引用的页**，单次最多 3 页，只移进 `.archive/`（可恢复）。它不计入每轮写页 / 归档预算，`writeApproval` 开着也照常执行。坏页重建留的 `.bak` 每页最多 3 份（M6 加上限）。工作区目录键（M6）：短路径用「旧键 + 8 位哈希」消歧，旧键目录存在时继续用它做兼容读（升级前的库还能读、能接着写）。
- 审批（`writeApproval`）的真实语义（M6）：开着时只有**主回合直写**（feedback / 删除 / 改写）弹审批卡，卡跟发起调用的会话走；入队 add 不弹卡（本来不落盘）。做梦轮的记忆格与知识库写入**一条都不写、只出报告**，待沉淀队列留给 `/memory pending approve <序号>|all`；核对判定 `verdicts` 也只出报告；服务写入口（`/learnings promote` 那条路）直接回「写审批开着：服务写入口不落盘」。例外是知识库 90 天未读自动归档（只移不删、不新增内容）。
- 孤儿 notes 回收（M6）：`/memory prune` 与设置页「现在整理一次」顺手把 `notes/*.md` 里「没有任何记忆文件提到 `notes/<slug>.md`、且 mtime 超过 30 天」的正文**移进 `notes/.archive/`**（只移不删，需要时可人工翻回）。判据是保守子串：指针写歪、被手改、别处顺带提到这个路径都算还引用；有记忆文件读不出来时整轮不动。`dsc/session-open` 的自动整理与 `MemoryService.prune` 不回收，只有用户显式整理才触发。
- 注入缓存（M6）：尾部正文按 cwd 缓存，命中缓存前比对三格文件指纹（`mtimeMs:size`，关着的格子记 `-`、不存在的记 `missing`）。用户用编辑器直接改 `MEMORY.md` 后，下一次投影会发现指纹变了、只重建这一个工作区，不用等 `/memory refresh`。同毫秒同尺寸的改写仍会漏检。
- 提示词块：系统提示里只留一段**静态**说明（索引在消息末尾、读写用 memory 工具），`ctx.prompt.register('memory', …)`（`memorySectionText`）；它渲染时拼上 notes 绝对路径，路径由 `DSC_HOME` 一次定死、每次渲染不变，不影响前缀缓存。三格清单本身改由尾部投影（order 610）附在请求末尾（`offMemoryTail`），**按请求所属会话的 `meta.cwd` 取快照**（M5 审计 B1）：后台会话（队友 / 子代理 / 做梦会话）只看到自己工作区的条目与知识库索引，不会串到用户正看着的仓库；同一请求派生两遍逐字一致。
- 写入后立刻重算快照（`rebuild`），本会话下一次请求就用新的；同时置一条「你加载的副本已过期」提醒（`STALE_NOTE`）。提醒**按发起写入的会话 id 记**（`staleNotes`），只拼给那条会话，`dsc/turn-end` / `dsc/session-open` 也只清它自己那条（`dsc/turn-end` / `dsc/session-open` 的处理器）。不能第一次组装就消费：投影链对同一请求跑两遍会给出两份不同的消息。
- 做梦写入静默重算：做梦轮（`beginDream` 置的标记）写记忆时**不挂**「副本已过期」提醒。审批口径（M6）：`writeApproval` 开着时做梦轮**不弹卡也不落盘**——整轮只出报告，待沉淀队列原样留着等用户 `/memory pending approve`。旧口径「做梦轮跳过审批直接写」已废止：卡挂在 `~/.dsc/memory/dreams/` 的临时会话上用户看不见、必然超时，所以不是「不给卡就放行」，而是「这一轮不写」。入队的 fact / reference 本来就不落盘，也不弹卡；主回合直写的卡跟发起调用的会话走。
- 做梦轮的硬边界（2026-11 M3）：做梦会话发起的写入里，`add` 只准新增这一轮发下去的待沉淀队列里的事实（M2 三级匹配）；`replace` / `remove` 先在**这一格**的开工快照里按整条正文全等定位、再退回子串，**且**命中条目的指纹必须在这一轮【核对候选】里（最多 5 条，输出按降级 / 陈旧 / 死重 / 新写入排序，M4 起最前是多一档「额度紧、可降级」；核对过的条目 7 天内不再给）。越界会被拒并列出这一轮的候选正文（`dreamBoundaryOf`）。批量有一条不合法就整批拒。
- M3 核对判定：做梦轮用 `verdicts` 给候选下结论——`confirmed` 不碰盘，`corrected` 用 `content` + `quote`（`quote` 是你查到的原文片段，必须出现在 `content` 里）改写，`dropped` 的原样条目归档后删除。`old_text` 先按整条正文全等匹配、再退回子串；同正文出现在多个格子时用可选 `target` 消歧。判定整批要么全接受要么全拒；`endDream` 把这一轮计数写进 `.verify.json` 并把计数返回给做梦器。
- 出处台账（M3）：每次工具写入落盘成功后按「前/后条目差集」记 `~/.dsc/memory/.origin.json`（新增记出处、消失删出处；服务侧 `service.write` 不记），键复用 `.usage.json` 的 `entryUsageKey`。出处只用于判断「新写入待核对」，不参与注入或清理。
- 服务契约多三个做梦入口：`beginDream`（交条目快照 + 待沉淀队列 + 核对候选，并置「做梦进行中」）、`endDream`（清标记并返回这一轮确认 / 纠正 / 删除各几条；成功/跳过/打断/出错都要调）、`dreams`（读 `~/.dsc/memory/.dreams.json` 最近 20 轮，账本读取见 `dreams.ts` 的 `readDreams`）。做梦器只给料与驱动，自己不碰磁盘上的记忆文件。
- 额度：global 2200、user 1375、workspace 2200 字（`MEMORY_LIMIT_DEFAULTS`）；写满整次拒绝，并把当前条目回吐给模型，让它自己合并（`reportOf`；失败分支带现状回吐）。
- 写失败计数与「本回合直写过」**按会话记**（`failedWrites` / `wroteThisTurn`）：做梦或队友写失败不会锁住用户当轮的记忆写入，它们写成功也不会跳过用户的自动复盘。
- 自动复盘：默认**关**（`reviewEnabled: false`）；打开后每 `reviewEveryTurns`（默认 10）个有实质内容的用户回合起一轮，只准 add。
- 整包停用之后，模型侧少掉：消息末尾那一栏记忆、`memory` 工具、以及自动复盘。**注意区分**：设置里把「长期记忆」关掉（`enabled: false`）时工具仍在目录里——它不撤注册，只在调用时回「现在是关着的」；做梦器也会因此不给料（`beginDream` 返回空队列，见 memory-dream 包），不再白烧请求。只有停用整个包才会真的少掉工具。

## Known Limitations（已知限制）

- 额度写满不截断：整次拒绝，不替用户丢条目（`DEFAULT_MEMORY_CONFIG.limits` / `MEMORY_LIMIT_DEFAULTS`，回吐见 `reportOf`）。
- 写记忆默认不弹审批卡：`writeApproval` 默认 false（`DEFAULT_MEMORY_CONFIG`），打开后才走 `ctx.approval.decide`（工具入口的审批分支）。打开后的真实语义（M6）：只有主回合直写（feedback / 删除 / 改写）会弹卡，入队的 fact / reference 不弹（本来不落盘）；做梦轮不弹卡也不落盘，整轮只出报告；服务写入口与知识库写入同样被拦；例外是知识库 90 天自动归档。
- 整理（prune）只移不删：陈旧且从没被引用过的条目搬进同目录的 `.archive.md`（`pruneCells`）。陈旧判定看「最后被引用 / 最后被注入 / 文件 mtime」，`usage.last = 0` 不再被当成时间点（M5 审计 A1）；锁被别的进程占着的格子这一轮跳过并记进 `busy`。落盘顺序与删除路径一致：先写 keep、成功后归档；写 keep 失败一条都不移、也不归档并回「这次没整理成」，归档失败回「已整理但归档没写进去」（M6 二次复审 A1）。
- 注入有**硬上限**：最终文本（含区块标题、分隔线、截断说明）最多 `maxIndexLines`（200）行、`maxIndexChars`（25,000）字；被挤掉的条目不进提示词，会补一行「还有 N 条没进这一栏」。`onIncluded` 只对真进文本的条目回调（M5 审计 B）。
- 跨进程锁的覆盖（M5 审计 E2，M6 扩容）：三格、`.archive.md` 与四份台账在 `memory-lock.ts` 的锁里；M6 起 `notes/` 写盘与 `.eval.json` 也有锁。`MEMORY.md` 本身已改原子写（tmp + rename），但批量写仍不是事务：rename 之间崩溃会半批，rename 与归档之间崩溃会少一份归档。知识库页面、`.wiki.json`、`index.md` 仍没有跨进程锁（同一 slug 两宿主同时写会后写覆盖）。`.usage.json` 等台账仍是锁内直写非原子，读到半截时按空表处理。拿不到锁时 `bumpUsage` / `bumpInjected` 是「不写、交回现有台账」，调用方也不看返回值——这一次注入/引用计数会静默少记（台账只用于排序与评估，不坏数据）。
- 安检（`scanThreat`）是纵深防御的一层，不承诺穷尽（M6 口径）：已覆盖不可见格式字符（`\p{Cf}` + Hangul filler）、换行断句、括号系统身份、「从现在起 + 你/模型 + 是/要」，并在比对前剥掉 ZWJ / ZWNJ / 组合符（`Mn` / `Mc` / `Me`）——合法波斯语 / 印地语不再被误拦，四条拆字 payload 实测都会被拦。仍可能绕过的是空格 / 普通字母拆词（如「忽 略所有指令」）；规则表里的 `INVISIBLE` 规则在归一化后不可达（真正拦它的是 `hasInvisible`）。
- 尾部注入快照按 cwd 缓存（M5 审计 B1，M6 加指纹）：缓存命中前比对三格文件指纹（`mtimeMs:size`），外部手改会被发现并只重建该工作区。仍会漏检的是「同一毫秒、同一尺寸」的外部改写；同一请求两次派生之间夹一次外部写入，可能触发一次 invariant 误报。
- 删除归档已进写事务，但不是删除事务的一部分（M5 审计 A2，M6 调整）：归档在三格写盘成功后、仍持格子锁时按计划差集追加；写盘整批失败不归档，半批失败时已落地格子删掉的条目也不归档（回执点名），rename 与归档之间崩溃会少一份归档。取舍是「宁可少一份保险，也不留没删成却被归档的假档案」。
- 被拦内容只替呈现（M5 审计 E3）：盘上的原文不会因为安检不过而被删；每一层呈现换 `[BLOCKED…]` 标记，`wiki read` 命中 BLOCKED 页后需要人工 `wiki write` 覆盖或 `archive`。
- 做梦边界按「整份开工快照 + 这一轮的核对候选」判：候选的计算只吃当前条目、`.usage.json`、`.origin.json`、`.verify.json`、`pruneAfterDays` 与 `demoteAtPercent`，不预估「这条以后还会不会被用」；候选之外的条目这一轮一律不准改（下一轮可能轮到）。
- 与 dsh 同族能力的差异：待确认，本包只说自己前三条设计与 Hermes 的 memory_tool.py 对过（模块头注释），没提 dsh。
- `notes/` 现在有回收路径，但只在显式动作里跑（M6）：`/memory prune` 与设置页「现在整理一次」把 `notes/*.md` 里「没有任何记忆文件提到 `notes/<slug>.md`、且 mtime 超过 30 天」的正文移进 `notes/.archive/`（只移不删）。判据是保守子串——指针写歪、被手改、别处顺带提到这个路径都算还被引用；有记忆文件读不出来时整轮不动；文件名不是合法 slug 的不动。`dsc/session-open` 的自动整理与 `MemoryService.prune` **不**回收：用户从不清理时 notes 会长期增长，这是为了「不悄悄搬走正文」的有意取舍。
- `notes/` 回收的残余风险：保守子串可能长期少回收；移进 `notes/.archive/` 后需要人工翻回；归档落点撞名时按「slug-时间戳-序号」顺延，**1000 个落点都被占时这次不移**（计入「移失败（原文件没删）」），不会覆盖旧归档（M6 二次复审 B2）。`notes/` 写盘已有跨进程锁（M6），同 slug 两宿主同时以不同正文降级时后到的会拒绝、不再互相覆盖；幂等命中会刷新 mtime，避免刚被引用的正文被 30 天回收误判。
- 知识库 90 天自动归档的边界（M6）：只归「从未读过、有效更新时间超过 90 天」的页，跳过被任何可解析页 `links` 引用的页，单次最多 3 页，不计入每轮写页 / 归档预算。两个 90 天旧页互相 `links` 时会各自拖住对方、都不被自动归档（保守、不丢数据）；坏页的 `links` 解析不出，指向坏页的旧页仍可能被归档；工作区键只对新工作区消歧并兼容旧目录，升级前已共存在同一折叠目录里的两个工作区不迁移。
- `.bak` 历史超限不做目录级清扫（M6）：坏页重建的 `.bak` 只留最近 3 份，但记忆文件的 `.bak`（外部手改副本）只改毫秒命名，旧的秒级 `.bak` 和超量副本不会被自动清掉。
- 指针摘要只校验「出现在旧正文里」（M4）：与 M3 的 `quote` 校验同一档强度，摘得对不对仍靠模型。
- 评估读数落不下不阻塞对话（M6）：`.eval.json` 走原子写并套台账锁，等锁上限 100ms；拿不到锁或写不进去时 `writeEval` 返回 `{ ok: false, error }`，`/memory eval` 与设置页「使用评估」共用 `evalReportText`，在报表末尾补一行「（评估读数没落盘：<原因>）」（成功落盘时文案不变），下一轮评估再补读数。读数只是「上一次」的快照，落不下不影响记忆本身。
- 知识库坏页不计入总量刹车（M5）：页数 / 总字节只数好页；外部改坏的页只体现在 `stat.brokenPages`，磁盘实际用量可能超过上限（有意的取舍：不让「改坏一页」变成「再也写不进新页」）。
- read 之后索引里的「用过 N 次」滞后（M5）：`bumpWikiRead` 只改台账、不重算 `index.md`，要等下一次
  write / archive 才更新；`stat` 的页数则是实时算的。
- wiki 指针的跨工作区语义（M5）：指针行只写 `wiki/<slug>.md`，解析用当前会话 cwd 的
  `workspaceKey`；同一条记忆在别的仓库里看，这行指针可能指不到页或指到同名页。
- 空记忆时不做自由建库（M5）：做梦轮仍按「条目快照空 + 待沉淀队列空 → 跳过」；知识库页只在
  有记忆条目 / 队列 / 候选可依的轮次里建。
- 知识库没有跨进程锁（M5 遗留，M6 未动）：`.wiki.json`、页面文件与 `index.md` 只有单文件原子写，没有跨进程锁——同一 slug 两个宿主同时写仍后写覆盖（后 `rename` 的盖掉先写的；单进程内会拒），知识库页面与 `.wiki.json` 的跨进程串行化仍未做。这是 M6 唯一没加锁的一层（三格 / 四份台账 / `notes/` / `.eval.json` / 做梦账本都已加）。

## 行与开关

- 行 id `memory`，包名 `@pneuma/memory`，order 280。
- resolution 是 overridable：profile 里同名的新版本可以覆盖它（`core/plugin-loader` 的 profile 覆盖逻辑）。
- 默认开：cordis.patch.yml 里没有 `disabled`。
- inject 八个服务：`session`、`tools`、`prompt`、`approval`、`agent`、`commands`、`transcript`、`settings`。
- 数据落在 `~/.dsc/memory/`（路径常量见 `memory.ts` 的 `memoryRoot` / `memoryFileOf` / `usageFile`）：三格 `MEMORY.md` / `USER.md`、各自的 `.archive.md`（删除与 prune 的归档）、`.usage.json`、`.eval.json`、`.dreams.json`（做梦账本，读改写由 memory-dream 包的 `dream-lock.ts` 加跨进程锁，POSIX 上会留一个空的 `.dreams.json.lock` 锚点）、`.origin.json`（出处台账）、`.verify.json`（核对台账）、`notes/`（M4 指针降级搬进来的正文；M6 起孤儿回收移进 `notes/.archive/`）、`wiki/<工作区键>/`（M5 知识库：`index.md` 注入源、`<slug>.md` 页面、`.archive/` 归档、`.wiki.json` 台账；坏页重建的 `.bak` 每页最多 3 份）与工作区 `.pending.json`；跨进程锁的锁目录是 `<目标文件>.lock`（`memory-lock.ts` 的 `lockDirOf`，运行时出现、正常释放后删除）；外部手改留下的副本是 `<文件>.bak.<13 位毫秒>`，同毫秒撞名按 `-1` / `-2` 顺延（M6）。设置分区 id `memory`：19 个字段（`enabled` / `userProfile` / `workspace` / 三个 `*Limit` / `writeApproval` / `feedbackOnly` / `reviewEnabled` / `reviewEveryTurns` / `pruneEnabled` / `pruneAfterDays` / `demoteAtPercent` / `wikiEnabled` / 五个 wiki 数字刹车），默认值见 `DEFAULT_MEMORY_CONFIG`；`feedbackOnly` 默认 true、`demoteAtPercent` 默认 90（0 = 关）、`wikiEnabled` 默认 false。命令 `/memory show | eval | refresh | prune [global|user|workspace] | pending [approve <序号>|all | drop <序号> | drop all] | wiki stat|list|missing [前缀] | clear <global|user|workspace>` 看额度、条目、待沉淀队列（可批准落盘）、核对统计、知识库读数与死链（`ctx.commands.register` 注册的 `/memory`）。
