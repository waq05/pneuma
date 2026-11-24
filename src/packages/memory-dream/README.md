# memory-dream（做梦器）

一句话：主会话空闲时，它在后台起一轮临时会话，让模型对着当前记忆条目做「回顾、纠正、抽象、补料」，写入仍由模型经 `memory` 工具完成。

## Model Experience（模型体验）

- 一轮做梦 = 一条临时会话：文件落在 `~/.dsc/memory/dreams/<工作区名>-<时间戳>.jsonl`，跑完 `close()`，只留最近 30 条（连会话文件旁的 `.lock` 锚点与孤儿锁一起清，否则做一轮梦就永久多一个 lock）（`DREAM_SESSION_FILES_KEEP` / `trimDreamFiles`）。放在记忆目录下，所以不进会话列表、也不进 `session_search` 索引。
- 系统提示带「你现在能看到的记忆条目」快照 + 「核对候选」（M3，最多 5 条，一条一行 `- [格子/类型] 正文（原因：久未使用 | 注入多轮零引用 | 新写入待核对 | 这一格快满了，这条偏长，可降级成指针）`）+ 「待沉淀队列」+ 规矩 + 「回顾 → 核对判定 → 消化队列 → 额度紧时降级 → 建/维护知识库」的做法（`dreamSystemPrompt`）；队列只列 `target/type/正文`，内部 `id` 不给模型看；候选也不渲染内部 `key` 与出处文件路径。开工口令单独一句（`dreamPrompt`）。知识库开着时多一段【知识库索引】（只给索引行；空索引明说「（还没有知识库页面。）」），提示词同时给出 sources ≥ 2、links 只连已存在页、正文不超过设置里的单页上限（默认 8 KB）、错页用 write 覆盖、没用的 archive 等规矩。队列写明「有 200 条上限、30 天过期，不是永久保存」，写页数写明「有硬预算，超了会被拒」。
- 核对判定（M3）：模型用 `memory` 工具的 `verdicts` 参数对候选逐条给 `confirmed` / `corrected` / `dropped`；`corrected` 要带新正文 `content` 与 `quote`——你查到的原文片段（transcript / 代码 / 工单），`quote` 必须出现在 `content` 里；`dropped` 的原样条目（带类型前缀）追加进 `.archive.md`。定位先按整条正文全等、再退回子串（嵌套正文用整条就能指准）；同一条正文出现在多个格子时带 `target` 消歧。真正拦住越界的是 `memory` 包的工具侧硬边界，提示词只是第一道说明。
- 指针降级（M4）：候选原因里多一档「这一格快满了，这条偏长，可降级成指针」（`REASON_LABELS.demote`，排在最前）。做法是用 `verdicts` 的 `corrected` 把正文改写成一行 `详见 notes/<文件名>.md —— <摘要>` 或（目标页已存在时）`详见 wiki/<slug>.md —— <摘要>`，`quote` 填同一句摘要；摘要必须原样取自这条正文（工具侧按子串校验）。旧正文会由 `memory` 包搬进 `notes/`，模型随时可以用 `read` 打开。提示词同时写明「别自己写文件（建知识库页只能用 wiki 的 write）」。
- 知识库（M5）：`brief.wiki.enabled` 时做法串末尾多一步「建/维护知识库」，提示词要求「先核对、后建库，库里的页要能指回来源」；写页/归档由 `memory` 包的 `wiki` 工具做，每轮有硬预算。
- 工具白名单按轮现算：基础四件是 `memory`、`session_search`、`read`、`grep`（`DREAM_TOOL_ALLOW`）；知识库开着时这一轮临时加 `wiki`。`tools()` 与 `dreamGuardsOf(allow)` 用同一个集合，守卫拒绝理由里的名单也跟着这一轮走；模型凭空喊别的工具名会被拒并写明理由。
- 条目一条都没有、待沉淀队列也空时整轮跳过（`outcome: 'skipped'`），不烧模型请求（`runDream` 的跳过分支）；memory 包的总开关 `enabled = false` 时 `beginDream` 会给空队列与空条目，于是同一跳过分支直接生效（M5 审计 B3）。
- 预算（M5 审计 C1/C2）：每次 `usage` 自增请求数，到 `dreamMaxTurns`（默认 6）**只挂 `overBudget`、不立刻取消**；下一次 `tool/call`（说明还有下一步要烧钱）才 `cancel()`，若这次就是最终答复则按正常 `completed` 收尾。单轮墙钟 `dreamSeconds`（默认 180 秒）到点 `cancel()`。何时取消由纯函数 `budgetStep` 判定。
- 取消来源与收尾口径（M5 审计 C2）：`cancelReason` 分 `user` / `budget` / `wall`。外部 `agent.cancel()`（用户回来 / 插件卸载）记 `user` → 账本 `aborted`（不计轮次、不算失败）；预算/墙钟是自己踩的刹车 → 账本 `failed` 并写「这一轮被预算/墙钟截断，没做完」，进连续失败熔断。映射只在一处：`settleOutcome`。
- 记账（`scheduler.ts` 的 `settle`）：所有结局都推进 `lastAt`（6 小时间隔对被打断/失败的轮次同样生效）；`done` 当日轮数 +1、连续失败清零；`failed` 连续失败 +1（`DREAM_FUSE_FAILURES = 2` 当天熔断）；`skipped` / `aborted` 不计轮次、不计失败。
- 一轮什么时候算收完：`turn/end` 只记原因，等 `onIdle`（循环连 git 聚合都收完才调）才结算并关会话；墙钟到点立即结算，另有 `maxMs + 15 秒`宽限兜底——某个工具或流不吃 abort 时，这一轮也不会永远挂着、把布尔锁和写租约占住（`runDream` 的结算与兜底计时器）。
- 做梦花的 token 也记进 `~/.dsc/usage/usage.jsonl`，`sid` 是 dream 会话 id，按它过滤就能单看做梦的账。
- 写入边界：做梦轮 `add` 只准新增开工时那一轮发下去的待沉淀队列里的事实（正文匹配 + 同一格，一条 add 只消化一条），`replace` / `remove` 只准动这一轮【核对候选】里的条目（还要在开工快照里唯一命中）；队列之外的 `add`、候选之外的改动都直接拒（由 `memory` 包在工具入口实现：`memory/index.ts` 的 `dreamBoundaryOf`）。**做梦会消化队列**：落盘成功的 add 对应的条目从 `.pending.json` 删掉，没写完的留着下一轮。
- 收工不删队列：`endDream` 清「做梦进行中」标记、记这一轮的核对判定，没被消化的待沉淀条目原样留在队列里（删除只发生在 add 落盘成功之后）。
- 账本多一个 `verdicts` 字段（M3）：这一轮确认 / 纠正 / 删除各几条，三项全 0 时不写；`/dream list` 对有的轮多显示一行「核对：确认 X · 纠正 Y · 删除 Z」（`describeRecord`）。
- 节拍：`dsc/turn-start` / `dsc/turn-end` 维护忙集合（只覆盖**发总线事件**的 agent；后台队友不发，见 Known Limitations），`dsc/agent-status` 补审批卡那一路；dream 会话自己那条状态直接忽略，免得把 `isBusy()` 永久占真。四道闸门顺序是忙 → 间隔 → 跨天重置 → 当日上限 → 连续失败熔断（`scheduler.ts` 的 `DreamScheduler` / `canRun`）。
- 命令：`/dream now` 立刻跑一轮（绕过节拍，仍受忙与失败熔断约束）；`/dream list` 列最近 20 轮（命令注册）。拒绝理由会直接回给用户。
- 停用之后，模型侧少掉的只有「空闲自己做一轮」这件事：`memory` 工具照常，模型的读写能力一条不少。

## Known Limitations（已知限制）

- `/dream list` 能看到每轮「确认 / 纠正 / 删除」的计数，但看不到逐条判定的正文与引文；逐条明细在 `.verify.json` 的 `history` 里。**逐条明细的命令入口至今没做**（原计划 M4 补，M4/M5 都没补），要看只能直接读台账；想看某一轮的消息流，用 `/dream list` 给出的会话文件路径只读打开 jsonl。
- 候选集只覆盖「这一轮最该核对的 5 条」：排序依赖 `.usage.json` / `.origin.json` / `.verify.json` 三份台账；M4 起降级档排最前，额度紧时它会把其它核对候选挤出 5 条之外（下一轮再给）。台账缺失或损坏时候选会退化成「全按陈旧处理」，不报错也不补偿。
- 边界是「整份开工快照 + 这一轮的核对候选」：候选之外的条目做梦轮看到但不准改（工具侧会拒），一轮最多只动 5 条，不追求一次收敛全部条目。
- 后台队友干活期间**拦不住做梦**：`subagent` 自己的 MiniAgent 只改本地状态、转发转录，从不 `ctx.emit` `dsc/turn-start` / `dsc/turn-end`，也不发 `dsc/agent-status`，所以忙集合收集不到队友，做梦可以和它并发烧模型。**M1 登记、M2–M5 都没有接线**（审计 P1-7），这条仍是已知限制，不再写「M2 再接线」。
- 失败熔断按「连续两轮 `failed`」判，不看失败原因：用户回来打断记 `aborted`，不计入熔断；预算 / 墙钟截断记 `failed`，会进熔断（防止反复超时白烧日预算）；端点没配好时会连空两轮再熔断（这正是要它停下来的场景）。
- **账本没有跨进程锁**：`.dreams.json` 用「临时文件 + rename」保证单文件原子，但两个宿主同时写会「后写覆盖先写」（可能丢 records 或把当日预算改回去）。`memory-lock.ts` 的锁只包记忆三格与四份台账，没包这个文件。
- 没有设置分区：所有可调项（`dreamEnabled` / `idleMinutes` / `dreamEveryHours` / `dreamMaxPerDay` / `dreamMaxTurns` / `dreamSeconds`）只认 `~/.dsc/plugins.json` 里 `memory-dream` 那一项的 `config`，设置页改不了（**至今没有设置分区**，不是「M1 暂缓」）。
- 做梦会话里的 `usage` 行会进全局用量统计；桌面端「用量」面板会不会把它算进某条会话的账没有实测（按 `sid` 可以过滤）。
- 真模型调用没有在探针里跑过：包级测试只钉节拍器与话术，端到端由 `scripts/memory-dream-test.mjs` 的集成探针覆盖（假模型）。
- 知识库页的质量没有验收（M5）：做梦轮会不会按提示词建页、页面结论与 `sources` 对不对得上，只有假模型 + 单测覆盖；M5 的效果验收是人工流程，不做自动评分。`wiki` 不在基础白名单里，知识库关着时这一轮还是四件工具。

## 行与开关

- 行 id `memory-dream`，包名 `@pneuma/memory-dream`，`pneuma.order` 285（memory 是 280，做梦排在记忆之后）。
- `resolution: overridable`：profile 里同名的新版本可以覆盖它。
- 默认开、可在插件中心单独停用（`pneuma.toggleable: true`）：`cordis.patch.yml` 里没有 `disabled`；运行期的开关是 `plugins.json` 的 `dreamEnabled = false`。
- `inject` 五个服务：`session`、`llm`、`tools`、`memory`、`commands`。
- 账本 `~/.dsc/memory/.dreams.json`：`budget`（上次收尾时刻、当天日期、轮数、连续失败）与 `records`（最近 20 轮）同一个文件；写入走「临时文件 + rename」原子替换（无跨进程锁，见已知限制），记忆包的 `dreams()` 读同一份 `records`（`readLedger` / `writeLedger`）。
