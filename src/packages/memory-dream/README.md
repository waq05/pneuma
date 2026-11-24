# memory-dream（做梦器）

一句话：主会话空闲时，它在后台起一轮临时会话，让模型对着当前记忆条目做「回顾、纠正、抽象、补料」，写入仍由模型经 `memory` 工具完成。

## 快速开始（用户）

- 默认开：插件一装上就开始算空闲。最后一次用户动作 10 分钟后、没有会话在跑、距上轮满 6 小时、当天不满 4 轮、当天没连续失败 2 轮时，后台跑一轮（六个数都能手改，见下）。
- 看它做过什么：终端 `/dream list`；立刻来一轮：`/dream now`。这两条命令只在终端可用（桌面输入框的命令白名单里没有）。
- 想关：桌面端插件中心「官方可开关」→「做梦器」拨开关（热挂载，立即生效）；或手改 `~/.dsc/plugins.json` 里 `memory-dream` 的 `config.dreamEnabled`（包内开关，装载时读一次，改完要重启宿主）。六个键都没有设置页。
- 完整使用说明（默认值、命令、设置、数据备份、排错）：[docs/memory-usage.md](../../../docs/memory-usage.md)。

## Model Experience（模型体验）

- 一轮做梦 = 一条临时会话：文件落在 `~/.dsc/memory/dreams/<工作区名>-<时间戳>.jsonl`，跑完 `close()`，只留最近 30 条（连会话文件旁的 `.lock` 锚点与孤儿锁一起清，否则做一轮梦就永久多一个 lock）（`DREAM_SESSION_FILES_KEEP` / `trimDreamFiles`）。放在记忆目录下，所以不进会话列表、也不进 `session_search` 索引。
- 系统提示带「你现在能看到的记忆条目」快照 + 「核对候选」（M3，最多 5 条，一条一行 `- [格子/类型] 正文（原因：久未使用 | 注入多轮零引用 | 新写入待核对 | 这一格快满了，这条偏长，可降级成指针）`）+ 「待沉淀队列」+ 规矩 + 「回顾 → 核对判定 → 消化队列 → 额度紧时降级 → 建/维护知识库」的做法（`dreamSystemPrompt`）；队列只列 `target/type/正文`，内部 `id` 不给模型看；候选也不渲染内部 `key` 与出处文件路径。开工口令单独一句（`dreamPrompt`）。知识库开着时多一段【知识库索引】（只给索引行；空索引明说「（还没有知识库页面。）」），提示词同时给出 sources ≥ 2、links 只连已存在页、正文不超过设置里的单页上限（默认 8 KB）、错页用 write 覆盖、没用的 archive 等规矩（M6 补两步：建页前跑 `wiki` 的 `action:'missing'` 找「被别的页引用但还不存在」的缺口；旧页按 `updated` 做页核对——`read` 打开正文、按 `sources` 逐条复核结论，不成立就 `write`，整页过时就 `archive`）。队列写明「有 200 条上限、30 天过期，不是永久保存」，写页数写明「有硬预算，超了会被拒」。
- 核对判定（M3）：模型用 `memory` 工具的 `verdicts` 参数对候选逐条给 `confirmed` / `corrected` / `dropped`；`corrected` 要带新正文 `content` 与 `quote`——你查到的原文片段（transcript / 代码 / 工单），`quote` 必须出现在 `content` 里；`dropped` 的原样条目（带类型前缀）追加进 `.archive.md`。定位先按整条正文全等、再退回子串（嵌套正文用整条就能指准）；同一条正文出现在多个格子时带 `target` 消歧。真正拦住越界的是 `memory` 包的工具侧硬边界，提示词只是第一道说明。
- 指针降级（M4）：候选原因里多一档「这一格快满了，这条偏长，可降级成指针」（`REASON_LABELS.demote`，排在最前）。做法是用 `verdicts` 的 `corrected` 把正文改写成一行 `详见 notes/<文件名>.md —— <摘要>` 或（目标页已存在时）`详见 wiki/<slug>.md —— <摘要>`，`quote` 填同一句摘要；摘要必须原样取自这条正文（工具侧按子串校验）。旧正文会由 `memory` 包搬进 `notes/`，模型随时可以用 `read` 打开。提示词同时写明「别自己写文件（建知识库页只能用 wiki 的 write）」。
- 知识库（M5）：`brief.wiki.enabled` 时做法串末尾多一步「建/维护知识库」，提示词要求「先核对、后建库，库里的页要能指回来源」；写页/归档由 `memory` 包的 `wiki` 工具做，每轮有硬预算。
- 每轮开工先做知识库 90 天自动归档（M6）：`beginDream` 在给索引之前跑一次 `archiveStaleWikiPages`——只归「从未读过、有效更新时间超过 90 天」的页，跳过被任何可解析页 `links` 引用的页，单次最多 3 页、只移进 `.archive/`。所以这一轮的索引与页数已经反映归档后的现状；它不计入本轮的写页 / 归档预算，属于维护动作。
- 审批开着时只出报告（M6）：`memory` 包的 `writeApproval` 打开时，这一轮的记忆写入、核对判定与知识库 `wiki write` / `archive` 一条都不落盘（记忆包工具入口直接回「写审批开着：这一轮只出报告」），待沉淀队列原样留着等用户 `/memory pending approve <序号>|all`；例外是上面那条 90 天自动归档照常执行（只移不删、不新增内容）。看到这句回执不要再重试写入。
- 工具白名单按轮现算：基础四件是 `memory`、`session_search`、`read`、`grep`（`DREAM_TOOL_ALLOW`）；知识库开着时这一轮临时加 `wiki`。`tools()` 与守卫用同一个集合，守卫拒绝理由里的名单也跟着这一轮走；模型凭空喊别的工具名会被拒并写明理由。
- 宿主守卫链（M6）：做梦轮不再整条替换 `ctx.guards`（`dreamGuardsOf(allow, hostGuard)`）。顺序是：① 白名单先拒未知工具；② `memory` / `wiki` 且 `risk === 'write'` 直接放行（它们只写 `~/.dsc/memory/` 下的插件内部数据，过沙箱会按越界写拒、退一步 defer 给审批会挂一张没人点的卡）；③ `read` / `grep` / `session_search` 等只读工具把会话身份改写成**触发这一轮的宿主会话**再问宿主链（沙箱 / 模式 / 钩子照常判）；④ 白名单里其它风险档（exec / 未标 / 名字对但风险不是 read-write）一律拒并说明「这一轮只用只读工具与记忆写入」。工具结果 `observe` 全走宿主链（遮红生效）。身份用改写而不是 `registerSessionResolver`：那是全局表，会波及正常会话的归属判定。缺 `guards` 服务或会话身份的假宿主退回纯白名单旧行为。
- 条目一条都没有、待沉淀队列也空时整轮跳过（`outcome: 'skipped'`），不烧模型请求（`runDream` 的跳过分支）；memory 包的总开关 `enabled = false` 时 `beginDream` 会给空队列与空条目，于是同一跳过分支直接生效（M5 审计 B3）。
- 预算（M5 审计 C1/C2）：每次 `usage` 自增请求数，到 `dreamMaxTurns`（默认 6）**只挂 `overBudget`、不立刻取消**；下一次 `tool/call`（说明还有下一步要烧钱）才 `cancel()`，若这次就是最终答复则按正常 `completed` 收尾。单轮墙钟 `dreamSeconds`（默认 180 秒）到点 `cancel()`。何时取消由纯函数 `budgetStep` 判定。
- 取消来源与收尾口径（M5 审计 C2）：`cancelReason` 分 `user` / `budget` / `wall`。外部 `agent.cancel()`（用户回来 / 插件卸载）记 `user` → 账本 `aborted`（不计轮次、不算失败）；预算/墙钟是自己踩的刹车 → 账本 `failed` 并写「这一轮被预算/墙钟截断，没做完」，进连续失败熔断。映射只在一处：`settleOutcome`。
- 记账（`scheduler.ts` 的纯函数 `nextBudget`；落盘在 `index.ts` 的 `commitDream`）：所有结局都推进 `lastAt`（6 小时间隔对被打断/失败的轮次同样生效）；`done` 当日轮数 +1、连续失败清零；`failed` 连续失败 +1（`DREAM_FUSE_FAILURES = 2` 当天熔断）；`skipped` / `aborted` 不计轮次、不计失败。
- 账本跨进程锁（M6）：`.dreams.json` 的「读 → 追记录（裁到最近 20 条）→ `nextBudget` 更新预算 → 临时文件 + rename 写回」在一次 `withDreamsLock` 内完成（`dream-lock.ts`），两个宿主同时做梦也不会丢记录或把当日预算改回去；拿不到锁 / 写不进去时发 `dsc/notice` 如实说明，不静默丢账。
- 一轮什么时候算收完：`turn/end` 只记原因，等 `onIdle`（循环连 git 聚合都收完才调）才结算并关会话；墙钟到点立即结算，另有 `maxMs + 15 秒`宽限兜底——某个工具或流不吃 abort 时，这一轮也不会永远挂着、把布尔锁和写租约占住（`runDream` 的结算与兜底计时器）。
- 做梦花的 token 也记进 `~/.dsc/usage/usage.jsonl`，`sid` 是 dream 会话 id，按它过滤就能单看做梦的账。
- 写入边界：做梦轮 `add` 只准新增开工时那一轮发下去的待沉淀队列里的事实（正文匹配 + 同一格，一条 add 只消化一条），`replace` / `remove` 只准动这一轮【核对候选】里的条目（还要在开工快照里唯一命中）；队列之外的 `add`、候选之外的改动都直接拒（由 `memory` 包在工具入口实现：`memory/index.ts` 的 `dreamBoundaryOf`）。**做梦会消化队列**：落盘成功的 add 对应的条目从 `.pending.json` 删掉，没写完的留着下一轮。
- 收工不删队列：`endDream` 清「做梦进行中」标记、记这一轮的核对判定，没被消化的待沉淀条目原样留在队列里（删除只发生在 add 落盘成功之后）。
- 账本多一个 `verdicts` 字段（M3）：这一轮确认 / 纠正 / 删除各几条，三项全 0 时不写；`/dream list` 对有的轮多显示一行「核对：确认 X · 纠正 Y · 删除 Z」（`describeRecord`）。
- 节拍：`dsc/turn-start` / `dsc/turn-end`（主会话）与 `dsc/agent-status`（主会话 + 后台队友，M6 接线）一起维护忙集合；dream 会话自己那条状态直接忽略，免得把 `isBusy()` 永久占真。四道闸门顺序是忙 → 间隔 → 跨天重置 → 当日上限 → 连续失败熔断（`scheduler.ts` 的 `DreamScheduler` / `canRun`）。
- 命令：`/dream now` 立刻跑一轮（绕过节拍，仍受忙与失败熔断约束）；`/dream list` 列最近 20 轮（命令注册）。拒绝理由会直接回给用户。
- 停用之后，模型侧少掉的只有「空闲自己做一轮」这件事：`memory` 工具照常，模型的读写能力一条不少。

## Known Limitations（已知限制）

- `/dream list` 能看到每轮「确认 / 纠正 / 删除」的计数，但看不到逐条判定的正文与引文；逐条明细在 `.verify.json` 的 `history` 里。**逐条明细的命令入口至今没做**（原计划 M4 补，M4/M5 都没补），要看只能直接读台账；想看某一轮的消息流，用 `/dream list` 给出的会话文件路径只读打开 jsonl。
- 候选集只覆盖「这一轮最该核对的 5 条」：排序依赖 `.usage.json` / `.origin.json` / `.verify.json` 三份台账；M4 起降级档排最前，额度紧时它会把其它核对候选挤出 5 条之外（下一轮再给）。台账缺失或损坏时候选会退化成「全按陈旧处理」，不报错也不补偿。
- 边界是「整份开工快照 + 这一轮的核对候选」：候选之外的条目做梦轮看到但不准改（工具侧会拒），一轮最多只动 5 条，不追求一次收敛全部条目。
- 后台队友忙集合（审计 P1-7）**M6 已接线**：`subagent/index.ts` 在队友回合起止发 `dsc/agent-status`（turn/start → working，turn/end 且 `settle` 之后 → idle），stop / 移除 / 挤出名单 / 插件卸载这些回合外收摊路径也显式补 idle。只发状态点、**不补** `dsc/turn-start` / `dsc/turn-end`：turn-start 处理器会取消正在做的梦（语义是「用户回来了」），队友每起一轮就会打断一轮梦。残余风险：`stop` 是先还 idle 再等真正的 `turn/end`，中间有毫秒级假空闲；approval / ask / plan 的历史 working 状态点可能给父会话留状态到下次 turn-end；整个宿主进程被强杀时没有收尾事件，忙集合随进程一起消失，不跨进程留账。
- 失败熔断按「连续两轮 `failed`」判，不看失败原因：用户回来打断记 `aborted`，不计入熔断；预算 / 墙钟截断记 `failed`，会进熔断（防止反复超时白烧日预算）；端点没配好时会连空两轮再熔断（这正是要它停下来的场景）。
- **账本跨进程锁已补（M6）**：`.dreams.json` 的读改写现在在 `withDreamsLock` 里一次完成，两个宿主同时做梦不会互相覆盖。仍有的窗口：进程正好在写临时文件与 `rename` 之间被强杀，会留一份 `.dreams.json.tmp-*` 垃圾（不坏数据、不复用该名字）；锁只防并发，不防进程崩在半路。
- 没有设置分区：所有可调项（`dreamEnabled` / `idleMinutes` / `dreamEveryHours` / `dreamMaxPerDay` / `dreamMaxTurns` / `dreamSeconds`）只认 `~/.dsc/plugins.json` 里 `memory-dream` 那一项的 `config`，设置页改不了（**至今没有设置分区**，不是「M1 暂缓」）。
- 做梦会话里的 `usage` 行会进全局用量统计；桌面端「用量」面板会不会把它算进某条会话的账没有实测（按 `sid` 可以过滤）。
- 真模型调用没有在探针里跑过：包级测试只钉节拍器与话术，端到端由 `scripts/memory-dream-test.mjs` 的集成探针覆盖（假模型）。
- 知识库页的质量没有验收（M5）：做梦轮会不会按提示词建页、页面结论与 `sources` 对不对得上，只有假模型 + 单测覆盖；M5 的效果验收是人工流程，不做自动评分。`wiki` 不在基础白名单里，知识库关着时这一轮还是四件工具。M6 的 `wiki missing` 与「旧页按 sources 复核」只是提示词引导，不是硬校验。
- 守卫链的边界（M6）：只读工具按**触发时会话的沙箱档位**判——用户在全访问会话里触发一轮梦，dream 的 `read` 就不受围栏；hooks 的 `ask` 级仍可能让 dream 的 `read` 等到墙钟超时。`memory` / `wiki` 写**不过**宿主链（设计豁免：它们只写 `~/.dsc/memory/` 内部数据），边界靠记忆包的做梦边界（`dreamBoundaryOf`）与每轮额度兜底；白名单里出现非 read / 非显式内部 write 的工具会被拒。
- 审批开着时这一轮只出报告（M6）：`writeApproval` 打开后，做梦轮的记忆写入、核对判定、知识库 `wiki write` / `archive` 一条都不落盘，队列留给用户 `/memory pending approve`；这不是「跳过审批直接写」，而是「这一轮不写」。例外是 90 天未读自动归档照常执行。
- 知识库 90 天自动归档的边界（M6）：只归「从未读过、有效更新时间超过 90 天」的页，跳过被任何可解析页 `links` 引用的页，单次最多 3 页、不计入本轮写页 / 归档预算。两个 90 天旧页互相 `links` 时会各自拖住对方、都不被自动归档（保守、不丢数据）；坏页的 `links` 解析不出，指向坏页的旧页仍可能被归档。
- 知识库没有跨进程锁（M6 未动）：`.wiki.json`、页面与 `index.md` 只有单文件原子写，同一 slug 两个宿主同时写仍后写覆盖（单进程内会拒）；做梦轮写的页也受这条限制。
- `.dreams.json.lock` 在 POSIX 上是永久空锚点（内核 OS 锁的设计：文件锁锚点不删）；Windows 用命名互斥量、不落文件。锁只防并发，不防进程崩在半路（临时文件与 rename 之间被强杀会留一份 `.tmp-*` 垃圾，不坏数据）。

## 行与开关

- 行 id `memory-dream`，包名 `@pneuma/memory-dream`，`pneuma.order` 285（memory 是 280，做梦排在记忆之后）。
- `resolution: overridable`：profile 里同名的新版本可以覆盖它。
- 默认开、可在插件中心单独停用（`pneuma.toggleable: true`）：`cordis.patch.yml` 里没有 `disabled`；插件中心拨的是条目树的 `disabled`（热挂载，立即生效）。`plugins.json` 的 `dreamEnabled = false` 是包内开关，只在插件装载时读一次，改完要重启宿主才生效——两者不是一回事。
- `inject` 六个服务：`session`、`llm`、`tools`、`memory`、`commands`、`guards`（M6 起守卫链接入）。
- 账本 `~/.dsc/memory/.dreams.json`：`budget`（上次收尾时刻、当天日期、轮数、连续失败）与 `records`（最近 20 轮）同一个文件；写入走「跨进程锁内读改写 + 临时文件 + rename」原子替换（M6，`dream-lock.ts` / `commitDream`），记忆包的 `dreams()` 读同一份 `records`（`readLedger` / `writeLedger`）。
