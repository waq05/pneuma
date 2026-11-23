# memory-dream（做梦器）

一句话：主会话空闲时，它在后台起一轮临时会话，让模型对着当前记忆条目做「回顾、纠正、抽象、补料」，写入仍由模型经 `memory` 工具完成。

## Model Experience（模型体验）

- 一轮做梦 = 一条临时会话：文件落在 `~/.dsc/memory/dreams/<工作区名>-<时间戳>.jsonl`，跑完 `close()`，留最近 30 条（runner.ts:139、32）。放在记忆目录下，所以不进会话列表、也不进 `session_search` 索引。
- 系统提示带「你现在能看到的记忆条目」快照 + 四步做法 + 边界（做梦器身份、只准动给出的条目、不准新增条目、没东西做就收工）（prompt.ts:53-83）；开工口令单独一句（prompt.ts:85）。
- 工具只放行 `memory`、`wiki`、`session_search`、`read`、`grep`：`tools()` 先过滤一遍，守卫再拦一道，模型凭空喊别的工具名会被拒并写明理由（runner.ts:35、39-49）。
- 条目一条都没有时整轮跳过（`outcome: 'skipped'`），不烧模型请求（runner.ts:168-171）。
- 预算：每次 `usage` 自增请求数，到 `dreamMaxTurns`（默认 6）就 `cancel()`；单轮墙钟 `dreamSeconds`（默认 180）秒同样 `cancel()`；取消后按 `aborted` 收尾，不算失败（runner.ts:201-231）。
- 做梦花的 token 也记进 `~/.dsc/usage/usage.jsonl`，`sid` 是 dream 会话 id，按它过滤就能单看做梦的账（runner.ts:201）。
- 节拍：`dsc/turn-end` 重起空闲计时；`dsc/agent-status` 维护 working 集合，非空即忙；`dsc/turn-start` 打断正在跑的那一轮（index.ts:223-241）。四道闸门顺序是忙 → 间隔 → 跨天重置 → 当日上限 → 连续失败熔断（scheduler.ts:139-160）。
- 命令：`/dream now` 立刻跑一轮（绕过节拍，仍受忙与失败熔断约束）；`/dream list` 列最近 20 轮（index.ts:245-265）。拒绝理由会直接回给用户。
- 停用之后，模型侧少掉的只有「空闲自己做一轮」这件事：`memory` 工具照常，模型的读写能力一条不少。

## Known Limitations（已知限制）

- M1 骨架：还没有候选集与待沉淀队列，做梦轮看到的是全部条目快照，挑哪几条全凭模型判断；`/dream list` 也只有时间、结果、请求数、动过的工具，看不到逐条判定（M3 补）。
- 策略闸门还没做：做梦轮同样能 `remove` 不在快照里的老条目（M2 的「只准动候选条目」才会在 `memory` 工具入口拦下）。
- 失败熔断靠「连续两轮失败」判，不看失败原因；端点没配好时会连空两轮再熔断（这正是要它停下来的场景）。
- 没有设置分区：所有可调项（`dreamEnabled` / `idleMinutes` / `dreamEveryHours` / `dreamMaxPerDay` / `dreamMaxTurns` / `dreamSeconds`）只认 `~/.dsc/plugins.json` 里 `memory-dream` 那一项的 `config`，设置页改不了（M1 范围）。
- 做梦会话里的 `usage` 行会进全局用量统计；桌面端「用量」面板会不会把它算进某条会话的账没有实测（按 `sid` 可以过滤）。
- 真模型调用没有在探针里跑过：包级测试只钉节拍器与话术，端到端要等 `scripts/` 里的集成探针。

## 行与开关

- 行 id `memory-dream`，包名 `@pneuma/memory-dream`，`pneuma.order` 285（memory 是 280，做梦排在记忆之后）。
- `resolution: overridable`：profile 里同名的新版本可以覆盖它。
- 默认开：`cordis.patch.yml` 里没有 `disabled`；关掉的开关是 `plugins.json` 的 `dreamEnabled = false`。
- `inject` 五个服务：`session`、`llm`、`tools`、`memory`、`commands`（index.ts:137）。
- 账本 `~/.dsc/memory/.dreams.json`：`budget`（上次跑完时刻、当天日期、轮数、连续失败）与 `records`（最近 20 轮）同一个文件；记忆包的 `dreams()` 读同一份 `records`（index.ts:87-113）。
