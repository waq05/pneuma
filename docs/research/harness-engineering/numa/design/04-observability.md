# numa 改进详细设计 · 04 观测与诊断（O1–O6）

> 上位：[`README.md`](README.md)（共享契约，§2.1/§2.3/§2.4/§2.6/§2.7 必须遵守）、[`../improvement-design.md`](../improvement-design.md) §5。
> 对象：`D:\dsc`（分支 `fix/sandbox-fold-injection` @ `8baaf5d9`）。只写设计，不含实现代码；所有「现状」都带 `文件:行号`。
> 先把三个号说清：**runId** = 一次进程运行的号；**turnId** = 一轮用户请求的号；**toolCallId** = 一次工具调用的号。三个号串起来，排障时就不必再按时间猜哪几行属于同一次请求。
> 一条贯穿全册的约束：**本项不动 `src/contract/`**（§2.6.1 已把会话格式冻结），也不新增运行时依赖。

## 0 先看现场

### 0.1 本册要动的四份数据

| 数据 | 位置 | 写入方 | 现有字段 |
| --- | --- | --- | --- |
| 运行日志 | `~/.dsc/logs/<YYYY-MM-DD>/dsc-<pid>.jsonl`，写满轮转到 `.jsonl.1`（`sink.ts:245-247`、`:265-301`） | log 插件（`log/index.ts:120-123`） | `t/lvl/name/sn/msg`（`filter.ts:43-54`） |
| 会话日志 | `~/.dsc/sessions/<cwd slug>/<uuid>.jsonl`（`session.ts:424`、`:665`） | `Session.write()`（`session.ts:1327-1353`） | 13 类记录的联合类型见 `session.ts:218-307`（其中 `mode/todo/plan/goal` 已不再写、只为读回老日志），对话类每条带毫秒 `ts` |
| 用量流水 | `~/.dsc/usage/usage.jsonl`（`src/core/usage-log.ts:79-81`） | `agent/index.ts:113-124`、`approval/index.ts:1114` | 请求行 `t/i/o/ch/cm/sid/lm/ft/d`（`src/core/usage-log.ts:30-59`）；工具行 `k:'tool'/n/ms`（`:68-76`） |
| 诊断包 | `~/.dsc/exports/dsc-diag-<时间>.json.gz`（`bundle.ts:183-205`） | `/doctor --bundle`（`doctor/index.ts:175-191`） | `logs:{lines,tail}`（`bundle.ts:125`） |

### 0.2 四处与概要设计冲突（本册按这里的口径走）

1. **行数口径有两个值**：`bundle.ts:21` 声明 `LOG_TAIL_LIMIT=300`，`doctor/index.ts:183` 去要 `tail(300)`，而 `log/index.ts:48` 的 `TAIL_MAX=200` 在 `:189` 把它钳住，并且 `tail()` 只切内存环（`:188-193`）、全程不读磁盘。O4 修。
2. **`usage.jsonl` 算不出请求失败率**：`UsageRecord` 没有错误字段（`src/core/usage-log.ts:30-59`），而且请求失败时上游根本没有 `usage` 事件，连行都不会落（`packages/agent/index.ts:112` 的判据是 `event.type === 'usage'`）。O3 因此**不设「错误数」指标**，理由写在 §3。
3. **O6 面对的不是空地**：仓库已有一份会话倒排索引 `~/.dsc/cache/session-index.json`（`src/packages/session-search/session-index.ts:22-25`），中文按 1-gram + 2-gram 切词（`:185`），由 session-search 插件挂成 `ctx.sessionSearch`（`src/packages/session-search/index.ts:113-117`）。所以 O6 的口径是「复用现有索引做过滤，第一步不加 FTS5」，见 §6。
4. **O1 的「四层 grep」验收目前拿不到**：桌面主进程不写 `~/.dsc/logs`，它唯一的读数是自检文件（`desktop/electron/main/index.ts:1081-1090`）；渲染层没有任何日志通道。O1 的范围按代码重划，见 §1。

### 0.3 两条已定决策（本册按此收敛，不再讨论）

- **O2 不改会话文件格式**（契约新增 §2.6.1）：`usage.jsonl` 本来就带会话 id（`UsageRecord.sid`，`src/core/usage-log.ts:41-42`；`src/contract/usage.ts:96-102` 写明它是「按会话 id 汇总」的数据源），所以关联路径固定为 **`sessionId` → 日志（含 `runId`）→ `usage`**。会话 JSONL 一个字节都不动。
- **O4 只读本进程的日志文件**：`tail()` 回读磁盘时只认 `sink.file()` 指到的那一份，跨进程不混；共享常量 `LOG_TAIL_MAX=300` 放 `src/core/log-config.ts` 作唯一来源。

## 1 O1 内部 trace 关联键

- **目标与范围**：让同一次进程运行里的内核日志与工具子进程输出能用 `runId` 串起来，同一条请求的日志行再用 `turnId`/`toolCallId` 串起来。本项**不做**：不引入 OpenTelemetry、不跨进程传 traceparent、不把 `turnId`/`toolCallId` 写进会话事件（契约 §2.6 的死约束）、不给渲染层新造日志通道。
- **接口**：日志行新增四个可选字段（长名，按契约 §2.6，不改已有短名），环境变量 `NUMA_RUN_ID`（格式见 §2.1），不新增子命令。其中 `sessionId` 与 `runId` **必须落在同一行**——这一行是 O2 唯一的桥梁（§2.6.1），`sessionId` 在这头、`usage.sid` 在那头，中间靠日志把 `runId` 接上。字段只进日志，不进会话文件。一行长这样：
  `{"t":"2026-11-18T02:30:45.123Z","lvl":"info","name":"agent","sn":42,"msg":"…","runId":"20261118-103045-a3f1","sessionId":"6f1c…","turnId":"t-7","toolCallId":"call_0192…"}`。
  退出码不涉及（本项无命令）。
- **数据结构**：

| 字段 | 类型 | 产生方 | 生命周期 | 示例 |
| --- | --- | --- | --- | --- |
| `runId` | string，`YYYYMMDD-HHmmss-` + **4 位小写**十六进制 | 进程启动时生成（§2.1 的入口脚本或 `host/launch.ts:42` 的 `launch()`） | 整个进程；子进程继承后不变 | `20261118-103045-a3f1` |
| `sessionId` | string（uuid） | 已有：`Session.create()` 的 `meta.id`（`session.ts:664`） | 会话级，可跨进程 | `6f1c2a9e-…` |
| `turnId` | string，`t-<进程内单调序号>` | agent loop 开一轮时生成（`session-core/loop.ts:349`）；只求同一 `runId` 内唯一，会话事件自带 `id` 了，不必再造全局唯一号 | 一轮请求（`turn/start`→`turn/end`） | `t-7` |
| `toolCallId` | string | 已有：`ToolCall.id`，由模型流给出、循环透传（`loop.ts:733-748`、`:794-806`） | 一次工具调用 | `call_0192…` |

- **注入点**（四个层各自怎么拿到 `runId`）：
  - **渲染层**（Electron renderer）：拿 IPC 参数。主进程启动时生成 `runId`，经 preload 白名单下发（`desktop/electron/preload/index.ts`，与 `dsc:get-cwd`（`desktop/electron/main/index.ts:848`）同一形态）。渲染层只拿它显示与复制，不写日志文件——它没有 logger 通道。
  - **主进程**（Electron main）：`desktop/electron/main/index.ts` 启动时生成 `runId` 并写回 `process.env.NUMA_RUN_ID`；`hostEnv()`（同文件 `:257-264`）把整个 `process.env` 复制给宿主，`protocol.ts:90-95` 的 `utilityProcess.fork(entry, [], { env })` 收下，宿主内核由此继承。它的自检行也该带同一个号（`:1081`），否则「启动慢」和「内核日志」还是两张皮。
  - **内核**（TUI 或宿主 utilityProcess）：`host/launch.ts:42` 的 `launch()` 开头检查 `process.env.NUMA_RUN_ID`，有就沿用、没有就按 §2.1 生成并写回环境（注意 `:47` 是 `readUiConfig()`，别把那行当入口）。接口化的理由是：TUI（`boot.ts:14`）和 headless（`headless.ts`）共用这一个入口，不该各写一份。
  - **工具子进程**：只靠环境变量继承。bash 走 `tools-default/bash.ts:426` 的 `scrubChildEnv(process.env)`，而 `secrets.ts:164-168` 只剥 `DSC_/DSH_/HERMES_/OPENAI_/ANTHROPIC_/DEEPSEEK_` 前缀——`NUMA_` 不在其中，所以能到；沙箱 runner 走 `sandbox/win/backend.ts:399` 的 `env: current.env`，同一条路。
  - **字段怎么落到行上**：`log/index.ts:120-123` 的 `export()` 取上下文，`filter.ts:61-68` 的 `toRecord()` 追加四个字段。上下文用 `node:async_hooks` 的 `AsyncLocalStorage`（零依赖；仓库现在零命中，`grep AsyncLocalStorage src/` 无结果）：`agent/index.ts:105-163` 的 `emit` 里已有会话在手，`loop.ts:349` 设 `turnId`、`loop.ts:733` 设 `toolCallId`，出作用域自动还原。不用「给每个 `ctx.logger.*` 加参数」的办法：全仓调用点太多，漏一个就断链。
  - **崩溃现场**：`log/index.ts:132-144` 的 `capture()` 手工拼记录、不走 `toRecord`，这里必须单独补 `runId`（进程级错误没有会话上下文，但 `runId` 一定有）。

- **边界与错误**：
  1. **并发会话**：一个进程可能同时跑多个 agent（`agent/index.ts:160` 的 active 判据），ALS 按异步链隔离，不会串会话；但 `process.on('exit')` 的刷盘（`log/index.ts:174-180`）已经离开作用域，只能带 `runId`，带不上 `sessionId`——这是可接受的降级。
  2. **子进程未继承**：MCP/LSP 子进程走白名单 `core/child-env.ts:20-32`，默认一个都不带，要单独把 `NUMA_RUN_ID` 加进 `BASE_ENV_NAMES` 或按调用方 `declaredNames` 传；`scrubChildEnv` 会擅自剥 `DSC_` 前缀，所以契约把前缀钉成 `NUMA_`（§2.1），改名就等于丢号。
  3. **日志轮转边界**：一次运行可能横跨 `.jsonl` 与 `.jsonl.1`（`sink.ts:287-301`），同一 `runId` 的行会落在两个文件；读取方（O2）必须遍历文件，不能只读「当前那一份」。
  4. **脱敏**：`toRecord` 先 `redact` 再落盘（`filter.ts:67`），新字段是 uuid 与十六进制，本来不含用户文本；但 `toolCallId` 来源于模型输出，落盘前仍要按 `^[A-Za-z0-9._:-]{1,64}$` 校验，不合规就丢这个字段、不丢整行。
  5. **旧日志没有字段**：所有读取方一律把「字段缺失」当「不知道」，不做时间推断、不拿邻近行补；O2 在这种情形下退化为时间窗对齐并标 `degraded: true`（§2 边界 5）。

- **兼容性**：`LogRecord`（`filter.ts:43-54`）只加可选字段，现有唯一调用方是 `log/index.ts:122` 与测试，都读不到也不会坏；`/log`、诊断包、`numa trace` 全部按可选字段处理。会话文件在本项**不变**（`turnId`/`toolCallId` 不进会话事件）。
- **自测**：新探针 `scripts/run-id-test.mjs`，测的是 `src/core/run-id.ts` 的两个纯函数 `resolveRunId()` / `withTrace()`——**放 `src/core/` 是因为内核启动要用它，放 `scripts/` 会被产品代码反向 import，方向就反了**；探针因此只能 import `lib/`，按 §2.5 在文件头标 `@needs-build`，归 `nightly`（见 §7.1）。断言：① 生成 1000 个号，全部匹配 §2.1 正则（含小写十六进制）且互不重复；② 同一秒内连生成 3 个，随机后缀不同；③ 传入非法 `NUMA_RUN_ID` 时 `resolveRunId()` 走「重新生成」而不是原样返回；④ `withTrace()` 合并上下文时，`sessionId` 缺失不产出 `undefined` 字段（JSON 里不能出现 `"sessionId":null`）。用临时 HOME 起跑，不碰 `~/.dsc`。
- **验收**：`NUMA_RUN_ID=20261118-103045-a3f1 node lib/boot.js`，然后 `(Select-String -Pattern '"runId":"20261118-103045-a3f1"' -Path ~\.dsc\logs\*\*.jsonl).Count` ≥ 1，且同一文件里能数出至少一轮 `turnId` 与一次 `toolCallId`。反向：把 `run-id-test.mjs` 里的格式断言改成 `yyyyMMdd`（大写），测试必须非零退出。
- **工作量/风险**：约 150 行（新增 40 行 + 埋点 5 处 + 测试 60 行）。风险一（带数字）：按当前日志平均每行约 250 字节估，8 MiB 单文件约装 3.3 万行；加 90 字节后约 2.4 万行（−26%），同一文件覆盖的时间窗因此变窄。**建议 v1 不改** `sink.ts:32-37` 的默认值——字节预算是体积闸、不是行数闸，改了反而让一天的日志更早被轮转覆盖；等实测某一天超过 8 MiB（`sink.ts:265` 会轮转并在 `.1` 上覆盖旧历史）再把 `maxFileBytes` 提到 12 MiB，别拍脑袋。风险二：ALS 在老版本 Node 与某些打包环境下有性能争议，需在真实会话里量一次开销量级。

## 2 O2 `numa trace <sessionId>`

- **目标与范围**：给定会话 id，一条只读命令按时间列出「这个会话的日志、用量、事件」。本项**不做**：不做聚合统计（O3）、不做全文检索（O6）、不新增任何存储、**不改会话文件格式**（契约 §2.6.1：关联路径只有 `sessionId` → 日志（含 `runId`）→ `usage` 这一条）。
- **接口**：`numa trace <sessionId> [--since <ISO>] [--until <ISO>] [--source session,log,usage] [--limit 500] [--with-text] [--json]`。人类可读输出三列（时间、来源、内容摘要）；`--json` 输出 NDJSON，一行一个合并后的事件。退出码：0 = 正常输出（含降级输出）；2 = 参数错，**含「会话 id 不存在」**——这是入参错，按 §2.7 归 2，不占 1（1 只留给「检查发现违规」）；日志目录读不到也是 2。
- **数据结构**（合并后的一行）：

| 字段 | 类型 | 来源 | 说明 |
| --- | --- | --- | --- |
| `t` | number（epoch 毫秒） | 日志 `Date.parse(t)`（`filter.ts:46`）、usage `t`（`src/core/usage-log.ts:32`）、会话 `ts`（`session.ts:231-232`） | 统一到毫秒，跨源可比 |
| `source` | `'session' \| 'log' \| 'usage'` | — | 排序的次键，见「排序键」 |
| `line` | number | 源文件行号 | 同源同毫秒的稳定键 |
| `runId`/`turnId`/`toolCallId` | string?，可缺 | O1 的日志字段 | 老日志没有就是缺 |
| `degraded` | boolean | 本命令自己算 | `true` = 这次是「时间窗对齐」出来的，不保证同一次运行 |
| `kind` | string | 日志是 `lvl`（`filter.ts:47`）、会话是 `type`、usage 是 `model` 或 `tool` | 人类可读的摘要用 |
| `text` | string? | 日志 `msg`（已脱敏）；会话正文默认**不输出**，见边界 4 | 仅在 `--with-text` 时给会话正文 |
- **注入点**：
  - **`runId` 从日志来**（这是 §2.6.1 定下的唯一路径）：命令先扫 `~/.dsc/logs` 下全部 `dsc-*.jsonl*`，挑出 `sessionId` 等于目标的日志行，把它们身上的 `runId` 收成一个集合——一个会话被恢复、换进程续跑时就会有多个 `runId`，全都留着。会话 JSONL 只按文件名（`<uuid>.jsonl`，`session.ts:665`）挑出那一个文件，**不读也不写**任何 `runId` 字段。
  - **再把 `usage` 接上**：`usage.jsonl` 的行自带 `sid`（`src/core/usage-log.ts:41-42`），按 `sid` + 时间窗筛即可；`src/contract/usage.ts:96-102` 本来就规定它是「按会话 id 汇总」的数据源，所以这一步不需要新字段。
  - **读取方**：新脚本 `src/packages/cli/trace-cli.ts`（与 `config-cli.ts` 同落点），由 `bin/dsc.js:57-66` 那段「子命令交给 cli 包」的分支 spawn。**必须同批改 `:59` 的判据**：现在是 `first === 'config' || first === 'plugin'`，要把 `'trace'`（以及 O3 的 `'stats'`、O6 的 `'sessions'`）加进去，再在 `:60` 的三元里映射到各自的脚本文件名；不改这一行，三条新命令会落进 `:67` 的 else，被当成一次普通启动交给 `lib/boot.js`。要长久的解法是把「子命令名 → 脚本」做成 `@pneuma/cli` 包里的一张表在 `:57` 读，本文不强制（两种都行，但必须改 `:59`）。`bin/dsc.js` 保持零依赖。
  - **数据源路径**：日志 `~/.dsc/logs`（`log/index.ts:186`）、usage `usageLogFile()`（`src/core/usage-log.ts:79-81`）、会话 `sessionsRoot()`（`session.ts:424`）。
- **排序键**：主键 `t` 升序；同一毫秒按 `source` 固定序 `session(0) < log(1) < usage(2)`——会话是事实源，日志是旁证，用量是计量；还相同就按源内行号。日志自身另有全局序号 `sn`（`filter.ts:50-51`），同毫秒的日志行按 `sn` 排比按文件行号更准，所以日志段先用 `sn`。
- **边界与错误**：
  1. **并发会话**：日志是整进程的，一个 `runId` 覆盖同进程里的所有会话，所以按 `sessionId` 挑行之后还要再按时间窗收窄；`sessionId` 都缺的行不进本次输出（它们仍在日志里，只是归不到任何会话）。
  2. **子进程未继承**：工具子进程只能带 `runId`，带不了 `sessionId`；所以工具层的时间线来自「宿主转述的那条日志」（带 `toolCallId`），不是子进程自述。这一点要在输出里说明，别让人以为子进程自己会记账。
  3. **日志轮转与跨天**：一次会话横跨 `.jsonl` 与 `.jsonl.1`、甚至跨日期目录，读取必须遍历当天目录下全部 `dsc-*.jsonl*`，再按需往前一天。
  4. **脱敏**：日志行已脱敏（`filter.ts:67`）；会话正文是明文历史，`--json` 默认只给 `textLength` 不给 `text`，要正文得显式 `--with-text`——否则一条 NDJSON 带几十 KB 用户原文，灌进 agent 上下文或终端回滚缓冲都是事故。
  5. **旧日志没有 `sessionId`**：O1 之前的日志行没有这个字段，按 `sessionId` 挑行会一条都挑不到。此时退化为**时间窗对齐**（用会话文件里第一条带 `ts` 的记录与最后一条之间做窗），输出每行带 `degraded: true`，并在 stderr 说明「这些行没有会话 id，只保证时间落在窗内，不保证属于同一轮」——不假装成功，也不因此报错。
  6. **时钟差**：usage 的 `t` 是 `Date.now()`（`src/core/usage-log.ts:96`），日志的 `t` 来自消息时间戳（`filter.ts:63`），同一事件两边可能差 1-2 ms。合并时用 ±2 ms 容差归成一组再按 `source` 排，否则同一条记录在两次运行里会换位置。
- **兼容性**：纯只读，会话文件一个字节都不动（这是 §2.6.1 的硬要求）；老日志走 `degraded` 路径，退出码仍是 0 而不是 2——「降级了」不是「入参错」。
- **自测**：`scripts/trace-merge-test.mjs` —— ① 三源各 2 条，断言输出按 `t` 升序；② 同一毫秒三条，断言顺序是 session→log→usage；③ 日志行缺 `sessionId` 时全部输出带 `degraded: true`，且总条数 = 时间窗内的条数；④ `--limit 3` 时保留**最新** 3 条而不是最老 3 条。用临时 HOME（`DSC_HOME` 指向 temp 目录）造日志与 usage，不碰 `~/.dsc`。
- **验收**：`node lib/packages/cli/trace-cli.js <真实 sessionId> --source log --json` 的行数与日志目录里 `sessionId` 匹配的行数一致。反向：传一个不存在的会话 id，退出码必须是 **2**，stderr 要写清找过哪些目录；再拿一份没有 `sessionId` 的老日志跑，输出必须带 `degraded: true` 且退出码 0。
- **工作量/风险**：约 110 行（比原方案少，因为不用再往会话里写东西）。风险：日志目录文件数与 `--limit` 的默认值要调（10 天 × 三进程 × 轮转可能上百份）；另一个风险是「一个会话横跨多个 `runId`」时，日志可能散在多个日期目录，遍历上界要先按会话的第一条/最后一条 `ts` 收窄，否则一次查询会扫全天目录。

## 3 O3 `numa stats --days 7`

- **目标与范围**：一条命令回答「最近 N 天是不是变慢了、花了多少 token、工具慢在哪」。本项**不做**：不联网、不上报、不写新文件、不做逐会话明细（那是 O2）。
- **接口**：`numa stats [--days 7] [--since <ISO>] [--until <ISO>] [--json]`。人类可读输出「按天表 + 合计」；`--json` 输出**一个** JSON 对象（聚合结果不是流，所以不用 NDJSON）。退出码：0 = 正常（含 0 条记录）；2 = 参数非法或 `usage.jsonl` 读不了。
- **数据结构**（`--json` 顶层）：`{version:1, from, to, requests, inputTokens, outputTokens, cacheHitRate, latency:{llm,ttft,decode}, tools:{calls,totalMs}, byDay:[…]}`。其中每个 `latency` 段是 `{p50, p95, n, sparse}`。**没有 `errors` 字段**，理由见下。

| 指标 | 源字段 | 产生方 | 缺失时 |
| --- | --- | --- | --- |
| 请求数、token | `i`/`o` | `packages/agent/index.ts:113-124` | 缺 `i`/`o` 的行按坏行跳过（沿用 `src/core/usage-log.ts:115`） |
| 缓存命中率 | `ch`/`cm` | 同上 | 2026-10-03 前的记录没有，**成对才算**（照 `src/core/usage-log.ts:373-379`），否则命中率被老数据拉低 |
| 三段耗时 | `lm`/`ft`/`d` | `loop.ts:129-141` 的 `stepTiming` | 缺 `ft`/`d` 的老行不进首字与解码分位数，只进 `llm`，`n` 分开报 |
| 工具耗时 | `k:'tool'` 行的 `ms` | `packages/agent/index.ts:141-143` | 被打断的调用没有 `ms`，不记账 |

- **分位数算法（最近秩法，不插值）**：把样本升序排好，`p` 分位取第 `ceil(p × n)` 个（1 开始计数）；`n = 0` 返回 `null`，`n = 1` 就返回那一个；`p50` 与 `p95` 共用同一个函数，只换 `p`。为什么不用插值：插值会造出样本里不存在的数（比如 12.5 ms），排障时你拿这个数回原始文件 `grep` 一条都对不上；最近秩法的结果一定对应某一条真实记录。`n < 20` 时把 `sparse` 置 `true`，提醒「p95 其实就是最大值」。
- **空数据处理**：0 条记录时 `--json` 里分位数一律 `null` 而不是 0，`requests: 0`，人类输出打一行「这个区间没有用量记录（文件：<路径>）」。`--days` 超过实际跨度时 `from` 取最早一条记录，不补零日、不用补出来的天数当分母。
- **注入点**：读取复用 `src/core/usage-log.ts:107-134` 的 `readUsageRecords()`（已跳过坏行与工具行）。但它在 `:111` 整份 `readFileSync`，几十 MB 会吃内存；`src/core/usage-log.ts:448-524` 的 `readSessionCostBuckets` 已经示范了 1 MiB 块扫 + `StringDecoder` 的写法。设计取舍：v1 用现成函数 + 读取前按 `t` 预筛，文件超过 32 MiB 时在 stderr 打一行「本次全量读入，后续要换块扫」；块扫列为第二步。工具行没有现成读取入口（`readUsageRecords` 在 `:115` 按有无 `i/o` 把它们挡在外面），需要新增 `readUsageRows(): {requests, tools}`，而 `readUsageRecords` 保持不动（它还有 5 个消费方，改口径要一起动）。
- **为什么没有「错误数」**（决策，不是漏做）：`usage.jsonl` 只记成功的请求——`packages/agent/index.ts:112` 的判据是 `event.type === 'usage'`，请求失败时上游根本没有这个事件，于是连行都不落。没有行就没有分母，「失败率」用这份数据算出来一定是 0，而 0 是最坏的谎话。所以 v1 **不设**这一栏。若将来确实要失败率，唯一诚实的来源是**日志里 `lvl=error` 的行数**，那是另一个口径（含启动失败、插件报错等非请求错误），必须单独起名（如 `logErrors`）、单独标注「来源=运行日志，非请求失败率」，不能塞进本命令的 `usage` 口径里混算。
- **边界与错误**：
  1. **并发写入**：别的进程正在追加，最后一行可能只写了一半；`src/core/usage-log.ts:111` 按行切之后 `JSON.parse` 失败即跳过（`:129-131`），代价是少算最后一条，可接受。
  2. **跨天边界**：按本地时区切天（`localDateKey`，`src/core/usage-log.ts:137-142`），与设置页「用量统计」同一口径，不按 UTC——否则用户的「昨天」会在早上 8 点跳变。
  3. **`k:'judge'` 行**（`src/core/usage-log.ts:53-58`）：判官请求真花钱，所以 token 计入；但它的 `d` 不是用户等的那段，所以排除在延迟样本外，否则 p95 被一批后台请求带偏。
  4. **两个区间同时给**：`--since` 与 `--days` 取较窄的那个，不叠加，避免「两个过滤条件各算一遍」算出两个口径。
  5. **坏值**：负数或 NaN 的 `t`/`i`/`o` 按 `readNumber`（`src/core/usage-log.ts:317-319`）的规则当没上报，不进分位数。
- **兼容性**：只读；不改 `readUsageRecords` 的返回形状；`--json` 的字段集首次发布后只加不改。
- **自测**：`scripts/usage-stats-test.mjs` —— ① 造 100 条 `lm = 1..100`，断言 `p50 = 50`、`p95 = 95`（最近秩，手算对得上）；② 空样本时 `p50 === null` 且 `JSON.parse` 成功；③ 混入一条半截行与一条 `i = -1` 的行，断言 `n = 98`；④ 混入一条 `k:'tool'` 行，断言它进 `tools.calls` 不进 `requests`。样本写在临时 `DSC_HOME/usage/usage.jsonl` 下，不碰 `~/.dsc`。
- **验收**：`node scripts/usage-stats-test.mjs`；真实数据 `node lib/packages/cli/stats-cli.js --days 7 --json` 用 `node -e "JSON.parse(...)"` 验一遍可解析。反向：`--days 0` 必须退出码 2；把测试里第 100 条改成 1000，p95 必须跟着变（证明不是写死的）。
- **工作量/风险**：约 100 行 + 测试 70 行。风险低；唯一实际风险是真实 `usage.jsonl` 的体积与全量读入的峰值内存，已用「超 32 MiB 告警」兜住。

## 4 O4 诊断包日志残

- **目标与范围**：`/doctor --bundle` 的日志既包含内存环、也包含最近落盘的行，行数口径只有一个来源，包内写清「要了多少、给了多少」。本项**不做**：不改体检 9 项的判定、不改包格式（仍是 gzip JSON）、不把整份日志打进包。
- **接口**：`ctx.log.tail(count)` 保持 `string[]` 不变（老调用方零改动）；新增 `tailDetailed(count): {requested, actual, lines, source: 'memory'|'disk'|'memory+disk'}`。诊断包 `logs` 从 `{lines, tail}` 扩成 `{lines, requested, actual, source, tail}`——只加不删，老读包脚本照旧能读 `lines`/`tail`。本项无新命令，退出码不涉及。
- **数据结构**（包内 `logs` 段，只加不删）：

| 字段 | 类型 | 旧包里有没有 | 含义 |
| --- | --- | --- | --- |
| `lines` | number | 有（`bundle.ts:125`） | 实际给了多少行，等于 `actual`，保留老名字 |
| `requested` | number | 新增 | 调用方要了多少行（诊断包固定 `LOG_TAIL_MAX`） |
| `actual` | number | 新增 | 真拿到多少行；与 `requested` 不等时由 `source` 解释 |
| `source` | `'memory' \| 'disk' \| 'memory+disk'` | 新增 | `disk` = 回读本进程那一份；`memory+disk` = 内存环不足、拼上了磁盘；`memory` = 只拿到内存，见「内存不足」判据 |
| `tail` | string[] | 有 | 日志正文，已脱敏（`buildBundle()` 里还会再抹一次家目录，`bundle.ts:141-142`） |

- **注入点**（四处，都在已有函数里改，不新建包）：`log/index.ts:188-193` 的 `service.tail` 旁边加 `tailDetailed`；`sink.ts` 里加 `readTail`（它才掌握路径与轮转，`:244-247`）；`bundle.ts:125` 的 `logs` 段与 `buildBundle()`（`:139-181`）收两个新数；`doctor/index.ts:183` 把 `log?.tail(300)` 换成 `tailDetailed(LOG_TAIL_MAX)`，没装 log 插件时给 `{requested, actual:0, lines:[], source:'memory'}`。
- **共享常量（回答「共享常量还是新函数」：两者都要，常量是主修）**：`LOG_TAIL_MAX = 300` 落到 `src/core/log-config.ts`——那里已经是日志口径的唯一来源（级别定义与 `readLogConfig`，`log/index.ts:27` 从它 import）。`log/index.ts:48` 的 `TAIL_MAX` 改为 import 这个常量；`bundle.ts:21` 的 `LOG_TAIL_LIMIT` 删掉、同样 import。`/log` 的默认条数仍是 20（`log/index.ts:211`），只是上限从 200 变成 300。
- **倒读实现放在 `sink.ts`**：因为文件路径、当天目录、轮转规则都归 `LogSink` 管（`sink.ts:244-247`、`:265-301`），log 插件不该自己拼路径。新增 `LogSink.readTail(count)`。
- **倒读算法**（写清步骤，不写代码）：
  1. `openSync(path, 'r')` 打开**这一个**文件，`fstatSync` 拿 size——**size 就是本次的读取上界**，之后文件再变长也不看（见边界 1）。
  2. 每次向前读 `min(8 KiB, pos)` 字节；在这个块里从后往前找 `\n`（0x0A）切行。
  3. 块首那段可能是「上一块的后半行」，留到下一块拼起来；凑够 N 行或读到 pos = 0 就停，不整文件读入。
  4. 结果反转成时间升序再返回。
  5. 最后一段若**不以 `\n` 结尾**，整段丢弃——文件正在被写时那是半行 JSON，半行比没有更坏，它会让人以为日志丢了；下一次调用就能读到完整版本。
  6. UTF-8 安全：`\n` 是 0x0A，而 UTF-8 多字节序列的续字节都在 0x80–0xBF，永远不等于 0x0A，所以按字节切行不会把汉字切开（这条要写进注释，否则下一个人会用 `StringDecoder` 反向解码、把行切坏）。
- **「内存不足」判据与文件范围**：`ctx.logger.buffer.length < requested` 才回读，且只读缺的那几条。文件**只认 `sink.file()` 指到的那一份**（`sink.ts:124-126`，本进程当天的 `dsc-<pid>.jsonl`），不跨进程、不跨天、不去读别份 `.jsonl` 或 `.1`——这是定下来的决策：诊断包里的日志必须能被读包的人认定「就是这一进程的」，掺了别进程的行反而说不清。代价写在边界 2、3 里。硬上限：最多读 1 MiB 原始字节，够 300 行还读不完就按 `actual < requested` 如实上报。
- **边界与错误**：
  1. **文件正在被写（倒读边界）**：读取上界 = `fstatSync` 那一刻的 `size`，之后追加的行本次不看；若末尾不以 `\n` 结尾（正在写的那一行），整段丢弃。所以 `actual` 可能比 `requested` 少 1-2 行，包里的 `actual` 就是解释，不需要额外说明。
  2. **轮转瞬间**：`renameSync` 那一刻（`sink.ts:294-296`）原路径可能刚消失，`openSync` 失败就当作「本进程这份暂时读不到」，直接降级为内存那几行，不换文件、不报错。
  3. **进程刚启动、本进程还没有文件**：`file()` 返回的是「将要写的那份」（`sink.ts:124-126`），它还不存在，于是 `actual` 可能是 0、`source` 为 `memory`。这正是「重启后包里日志偏少」的诚实表现——不拿上一个进程的日志充数，否则读包的人会把它当成这次启动的现场。
  4. **多进程**：同一天目录里还有 TUI、宿主等别的 `dsc-<pid>.jsonl`，本项**不读它们**。要跨进程并排看，用 O2 的 `numa trace`（那里才按 `runId`/`sessionId` 合并）。
  5. **读失败**：权限、占用、目录被删，一律降级为「只给内存那几行」，`source` 写 `memory`，不假装读到了。
- **兼容性**：`tail()` 签名不变；包字段只加不删；`buildBundle()` 仍按 `slice(-N)` 兜一次（`bundle.ts:142`），作为「调用方给了超量」的第二道闸。上限 200→300 是可见变化（`/log 250` 以前被钳到 200，现在给 250），`docs/` 里讲 `/log` 的那一处要同批改，否则文档又飘。
- **自测**：`scripts/log-tail-read-test.mjs` —— ① 造 3000 行、每行约 200 字节的临时日志，请求 100 行，断言 `lines.length === 100` 且最后一行等于文件最后一行；② 末尾追加一段不带换行的半行，断言半行被丢弃且仍拿到 100 行；③ 文件里放 3 行纯中文，断言倒读后无乱码（按字节切行不切坏 UTF-8）；④ 请求 0 与 -5 都返回空数组；⑤ 文件不存在时不抛、`source === 'memory'`。日志造在临时目录里，`LogSink` 的 `dir` 用注入参数指过去，不碰 `~/.dsc/logs`。
- **验收**：`node scripts/log-tail-read-test.mjs`；手工链路：重启 numa 后立刻 `/doctor --bundle`，把包解开看 `logs.actual > 0`（本进程已经写过启动日志）且 `actual <= requested`。反向：把 `LOG_TAIL_MAX` 临时改成 0，`log-tail-read-test.mjs` 必须非零退出（证明它真的读了这个常量）。
- **工作量/风险**：约 55 行（倒读 35 + 常量搬迁 10 + 包字段 5 + 只认本进程的收窄 −5）+ 测试 60 行。风险一：倒读的行边界最容易差一行，靠测试②③兜。风险二：只读本进程那份意味着**重启后第一次诊断包里的日志偏少**——这是决策接受的代价，靠 `actual`/`source` 两个字段说清，不靠猜。

## 5 O5 失败产物契约落地

- **目标与范围**：每条失败探针留一份机读产物，路径与 §2.3/§2.4 完全一致。本项**不做**：不改探针判定语义（判定只看退出码，`_check-runner.mjs:5-6`）、不改 `check:*` 的调用方式、不做远传。
- **接口**：`runSequential(files, {gate, runId, timeoutMs})`，新增参数全部可选（不传就不写产物，老调用方零改动）。两条产物路径分工写死（见下「落盘边界」）：探针级 `artifacts/<runId>/<gate>/<probe>/{report.json,stdout.txt}`，门禁级 `artifacts/<runId>/report.json`。退出码不变：有失败 → 1，参数/环境错 → 2。
- **数据结构**（探针级 `report.json`，字段**严格取 §2.4 的六个**，一个不多）：

| 字段 | 类型 | 例子 |
| --- | --- | --- |
| `file` | string | `session-dedupe-test.mjs` |
| `status` | `passed\|failed\|timeout\|skipped\|aborted` | `failed` |
| `exitCode` | number | `1` |
| `durationMs` | number | `8123` |
| `summary` | string | `3 PASS / 1 FAIL`（沿用 `_check-runner.mjs:128-134` 的取行规则）；stdout 被截断时在末尾追加一句「stdout 已截断到 2 MiB」，不再单开字段 |
| `touches` | string[] | 从探针文件头注释解析（§2.5），没有就空数组 |

  `artifacts[]` **只出现在门禁级报告的 `probes[]` 里**（§2.3 的 probes 项有它、§2.4 的探针级文件没有），由 `gate-run.mjs` 填，值形如 `artifacts/20261118-103045-a3f1/core/session-dedupe-test/stdout.txt`（相对仓库根、posix 斜杠）。

- **落盘边界（定死，别两处都写）**：
  - `runSequential` **只写探针级**两个文件（失败才写），并**返回结构化结果数组**（`{file,status,exitCode,durationMs,summary,touches}` 各条），**不写**门禁级 `report.json`——它只认识一个 `gate`，填不出 §2.3 的 `gates[]/stage/startedAt`。
  - 门禁级 `artifacts/<runId>/report.json` **只由 `scripts/gate-run.mjs` 写**：它知道 `stage`、起始/结束时间、多个门禁的 `gates[]`，并且负责原子写（先 `.tmp` 再 `renameSync`，§2.3 硬规则）。没有 `gate-run.mjs` 的场景（现在 `check:core` 直跑）就只有探针级产物，不硬造一份假的门禁报告。
- **注入点**：
  - **`runId` 生成**：最外层入口（`scripts/check-core.mjs:39`、`scripts/check-ui.mjs:54`、`scripts/gate-run.mjs`）生成并写 `process.env.NUMA_RUN_ID`；`runOne` 的 spawn 已经是 `{...process.env, NO_COLOR:'1'}`（`_check-runner.mjs:116`），探针进程自动继承，不必加命令行参数。
  - **`gate` 名**：由入口显式传入（`check-core.mjs` 传 `'core'`，`check-ui.mjs` 传 `'ui'`），不按文件名猜——否则 `session-dedupe-test.mjs` 这类内核探针会被误判归属。
  - **落盘点**：`_check-runner.mjs:126-135` 的 `close` 回调里，`code !== 0` 时写 `stdout.txt`（`out` 已经在手，`:119-121` 收的就是 stdout+stderr）+ `report.json`；通过的探针不落盘（省 IO，也免得每天堆几千个空目录）。
- **与 T2（并发）怎么共用同一个 `runId`**：T2 的并发执行器在同一个 `runId` 下同时跑多条探针。命名空间是 `<gate>/<probe>` 两级，`discover()` 在同一个目录里按文件名取（`_check-runner.mjs:95-100`），同名不可能出现，所以并发不会互相覆盖；探针子进程只写自己那一格，门禁级报告由调度器最后统一写，因此不需要文件锁。T2 量到的 `durationMs` 随 `runSequential` 的返回值汇进同一份报告，两边看的是同一个数。
- **边界与错误**：
  1. **两个 job 同时跑**：`runId` 不同，目录天然隔离；同一秒撞上则随机后缀（§2.1 的 4 位十六进制）兜住。
  2. **探针自己再 spawn 子进程**：`NUMA_RUN_ID` 是否继续往下传由探针决定，runner 不强制——这是明确记下的已知缺口，不假装覆盖。
  3. **写盘失败**：`mkdirSync`/`writeFileSync` 失败绝不能让门禁变红（产物是辅助品，不是判据），降级成终端打印，并在门禁级报告的 `probes[]` 里给该探针 `artifacts: []`。
  4. **脱敏**：`stdout.txt` 是探针原始输出，临时 HOME 的绝对路径会带出用户名，落盘前要过 `redactHome`（`doctor/checks/util.ts:38` 已有）。只做路径脱敏，不清业务文本——探针输出就是排障本体。
  5. **体积**：一次失败可能几 MB stdout，保留 10 份就是几十 MB。单文件截断到 2 MiB，**截断这件事写进 `summary` 文字**（「stdout 已截断到 2 MiB」），不新增 `stdoutTruncated` 字段——§2.4 的字段集不许扩，扩了就得先改 README，本册不同批做这件事。
  6. **保留与忽略**：本地保留最近 10 个 `runId`，启动时按目录名（时间戳前缀可排序）删最旧、跳过当前；`artifacts/` 现在不在 `.gitignore` 里，必须同批加。
  7. **Windows 路径**：写入用 `join(root, …)`（`root` 见 `_check-runner.mjs:54`），报告里的路径用 posix 斜杠（§2.3 要求相对仓库根、能直接贴 PR 评论）。
- **兼容性**：新参数可选；终端输出格式不变（`_check-runner.mjs:149-166` 两行进度 + 失败尾巴 40 行，`:157-161`），产物只是旁路。
- **自测**：`scripts/artifact-contract-test.mjs`，产物与临时探针都造在临时目录（`DSC_HOME` + 临时 `artifacts`），不碰 `~/.dsc` —— ① 造一条必失败的临时探针，断言 `artifacts/<runId>/core/<probe>/report.json` 存在且 `status === 'failed'`；② 断言 `stdout.txt` 含探针最后一行的输出；③ 断言通过的探针不产生目录；④ 断言探针级报告的键集**恰好六个**（`file/status/exitCode/durationMs/summary/touches`，多一个就红），`status` 落在五个枚举值内；⑤ 清理逻辑只删最旧、不删当前 `runId`。
- **验收**：`node scripts/artifact-contract-test.mjs`。反向：把测试探针的 `process.exit(0)` 改成 `process.exit(3)`，断言 `exitCode === 3` 且 `status === 'failed'`（不能记成 `timeout`，那是环境问题）。
- **工作量/风险**：约 100 行 + 测试 90 行。风险：产物体积（靠 2 MiB 截断 + 保留 10 份兜）。原来那处「与 T2 抢写门禁级报告」的风险已经消掉——门禁级报告只有一个写者（`gate-run.mjs`）。

## 6 O6 `numa sessions query`

- **目标与范围**：给人和 agent 一个只读、机读的会话查询入口，**复用现有倒排索引做过滤，第一步不加 FTS5**。本项不做：不做语义检索、不改会话文件、不做任何写操作、不新建第二份索引。
- **接口**：`numa sessions query [--session <id>] [--run-id <runId>] [--since <ISO>] [--until <ISO>] [--type user,assistant,tool,notice,state] [--error <值>] [--text <词>] [--cwd <path>] [--include-archived] [--limit 200] [--with-text] [--require-hit] [--json]`。`--json` 输出 **NDJSON**（一行一个事件，流式，可在管道里被逐条消费）。退出码：0 = 正常（含 0 条）；2 = 参数错或会话目录读不到；`--require-hit` 时 0 条返回 1（供探针当断言用，符合 §2.7 的「1 = 断言失败」）。`--limit` 在**接口层就夹死**：默认 200、上限 500，传 501 按 500 处理并在 stderr 说一句，不留给调用方自己控制。
- **数据结构**（输出一行）：`{sessionId, file, cwd, line, type, ts, runId?, name?, error?, textLength}`——字段名沿用索引命中的形状（`session-index.ts:76-96` 的 `file`/`cwd`/`line`/`role`/`snippet`/`fuzzy?`），不另起 `path`，免得两处对不上。`ts` 缺失（老日志没有）时给 `null` 并带 `tsMissing: true`，不拿文件 mtime 冒充——那会把「不知道」说成「知道」。
- **过滤语义**：`--type` 精确匹配 `SessionRecord.type`（`session.ts:218-307`）；`--error` 匹配 `tool` 记录的 `error` 字段（`session.ts:253`）或 `notice.notice.kind === 'turn-error'`（`session.ts:394`）；`--run-id` 走 §2 的路径（日志里按 `sessionId` 收 `runId`，会话文件里没有这个字段）；多个条件之间是 AND。
- **注入点**（读哪里、怎么读）：目录规则不自己拼——用 `sessionsRoot()`（`session.ts:424`）+ `listSessions()`（`session.ts:1407`）拿到「文件 + id + mtime」的清单，再按 `--since/--until` 预筛掉不可能命中的文件；归档区用 `archivedRoot()`（`session.ts:1395`），默认不收。逐行读、读完判一次就丢，内存里只留 `--limit` 条。脚本落在 `src/packages/cli/sessions-cli.ts`，由 `bin/dsc.js:57-66` 的子命令分支 spawn，**同 §2 一样必须改 `:59` 的判据**（加 `'sessions'`），否则 `numa sessions query` 会被当成一次普通启动。
- **复用哪份索引、怎么复用**：索引已经存在——`~/.dsc/cache/session-index.json`（`src/packages/session-search/session-index.ts:22-25` 的版本与文件名常量），中文按 1-gram + 2-gram 切词（`:185`），由 session-search 插件维护并挂成 `ctx.sessionSearch`（`src/packages/session-search/index.ts:113-117`）。分工写清：
  - `--text <词>` 走这份索引，**必须显式传 `fuzzy: false`**：`search(query, options)` 在 `session-index.ts:592-598` 的默认行为是「严格 AND 无命中就转 `relaxedHits` 并给结果打 `fuzzy: true`」，不传 `fuzzy: false` 时它会把宽松召回也交出来，与本命令「命中数 = 索引里该词的行数」的自测断言直接打架。传 `{fuzzy: false}` 后走 `:593` 的短路，只回严格 AND 的结果。
  - 命中形状照抄 `SessionIndexHit`（`:76-96`）：`{sessionId, file, cwd, role, ts, snippet, line, fuzzy?}`；`fuzzy` 这一项在本命令里恒为 `undefined`（已经用 `fuzzy: false` 关掉），保留字段名是为了将来放开时不用改结构。
  - `--type/--run-id/--error/--since` 这些**索引里没有**的字段，只能扫描原文——索引只记「词项 → 行号」，不带事件类型与错误码，用它做结构化过滤会返回错的结果；所以 `--text` 与结构化条件同时给时，取索引命中集合与原文扫描的交集，不是只信索引。
  - **第一步不引入 FTS5**：SQLite 要新增依赖（README §0 禁止），而现有索引已经覆盖了全文检索这一层；等这份倒排索引撑不住（例如会话上万份、检索变慢）再谈 FTS5，那时也是替换实现，不是再加一层。
- **边界与错误**：
  1. **正在写的会话**：`createWriteStream` 追加写（`session.ts:1356-1368`），尾部可能是不完整行，`JSON.parse` 失败即跳过（沿用 `bundle.ts:92-94` 的「半截行不算错误」），不报警。
  2. **老格式没有 `runId`**：O1 之前的日志行没有 `runId`/`sessionId`，`--run-id` 在这类会话上必然 0 命中。0 命中时要打一行提示（「N 个会话的日志是旧格式，没有 runId，改用 --since/--until」），不静默返回空。
  3. **大文件**：单会话文件超过 8 MiB 就跳过，记 `skipped: {path, reason}` 到 stderr（沿用 session-search 的 `maxFileBytes` 策略，`session-index.ts:52-56` 的边界值）。
  4. **脱敏**：会话正文是明文用户内容，默认不输出 `text`，只给 `textLength`；`--with-text` 才给全文。理由同 O2：agent 拿它当 grep 用时，一次 200 条 × 每条几十 KB 就足以把上下文撑爆。
  5. **中文路径与转义**：输出走 `JSON.stringify`，不拼 shell 引号；Windows 的 `\` 在 JSON 里自动转义。
  6. **并发读**：别的进程正在写同一份文件，读到一半文件变长是正常现象；只读前缀、不 seek、不缓存文件句柄，避免读到错位的行。`--limit` 限制的是**输出条数**不是扫描条数，所以条件严时会扫很多文件才凑够——扫描上界用 `--since` 与文件 mtime 预筛，不设「扫够 N 个文件就停」（那会漏命中）。
- **兼容性**：纯只读，不新增存储，不动会话格式；已有的 `session_search` 工具不受影响——它和本命令共用同一份索引文件，本命令只调它的 `search()` 读，不写索引、不重建（写索引永远是 session-search 插件的事）。
- **自测**：`scripts/session-query-test.mjs`，会话造在临时 `DSC_HOME/sessions` 下，不碰 `~/.dsc` —— ① 造 3 个会话、每个 5 行，按 `--type tool` 过滤出的条数正确；② 造一条带 `error:'tool-error'` 的 `tool` 记录，`--error tool-error` 只命中它；③ `--limit 2` 返回**最新** 2 条；④ 空目录返回 0 条且退出码 0；⑤ `--since` 晚于全部事件时 0 条，加 `--require-hit` 后退出码 1；⑥ 造一份索引，`--text` 命中数与索引里该词的行数一致，且每条的 `fuzzy` 都缺省（证明真的传了 `fuzzy: false`，没把宽松召回混进来）。
- **验收**：`node scripts/session-query-test.mjs`。反向：把 `--error` 的比较从「相等」改成「包含」，测试②必须红（证明过滤是精确匹配，不是模糊匹配冒充精确）。
- **工作量/风险**：约 130 行 + 测试 110 行（`--text` 那条只是调索引，不自已实现检索，所以比从零建索引少得多）。风险一：结构化过滤只能扫原文，会话目录几百个文件时慢，靠 `--since` + mtime 预筛；风险二：它是 agent 会直接调的命令，默认输出必须足够保守（`--limit 200`、不给正文），否则一条命令就能把上下文灌满。

## 7 实施顺序

| 顺序 | 项 | 前置 | 为什么这个次序 |
| --- | --- | --- | --- |
| 1 | O4 诊断包回读 | 无 | 只碰 log 包与 bundle 包，当天可验，且能立刻改善排障体验 |
| 2 | O1 trace 字段 | 无 | O2/O6 都等它；先落字段再谈查询 |
| 3 | O2 互查、O6 查询 | O1 | 两个都是只读 CLI，同一个落点（`src/packages/cli/`），可并行 |
| 4 | O3 指标汇总 | 无（但不阻塞别人） | 纯读 usage，随时可做 |
| 5 | O5 失败产物 | report.json 契约（§2.3）、T2 的并发执行器 | 依赖别人先定「谁写门禁级报告」 |

三处风险要盯：① O1 让日志行变长，轮转参数（`sink.ts:32-37`）要同批复核；② O5 的产物体积与 `.gitignore`；③ O6 一旦被 agent 常规调用，默认输出就是它的安全边界，宁可保守。

### 7.1 上闸位置与回退开关

六条自测脚本都命名成 `*-test.mjs`、都放在 `scripts/` 平铺层（`discover()` 不递归子目录，`_check-runner.mjs:95-100`），因此会被 `scripts/check-core.mjs:25` 的规则自动收进 `check:core`。归属写死如下：

| 脚本 | 归属 gate | 备注 |
| --- | --- | --- |
| `scripts/run-id-test.mjs` | `core` | 标 `@needs-build`（测 `src/core/run-id.ts`） |
| `scripts/log-tail-read-test.mjs` | `core` | 只用 `node:*`，零构建 |
| `scripts/usage-stats-test.mjs` | `core` | 零构建 |
| `scripts/trace-merge-test.mjs` | `core` | 零构建 |
| `scripts/session-query-test.mjs` | `core` | 零构建 |
| `scripts/artifact-contract-test.mjs` | `core` | 零构建 |

`stage` 是 **gate 级**字段（§2.2），探针行上不写它。所以要在 `gate.json` 里新建一条 `core`：`cmd` 为 `pnpm run check:core`、`stage` 为 `["nightly"]`——依据是 `verify.yml:96-99` 的 probe job 只在 `schedule` / `workflow_dispatch` 触发，推门（push/PR）只跑 style 与 typecheck，探针从来不在推门，六条新探针跟着进夜跑即可，不占推门预算。
**六个自测一律不碰 `~/.dsc`**：用临时 `DSC_HOME`（或 `LogSink` 的注入参数）造日志、会话与 usage，跑完删目录。这是 05 §2 的硬要求，也是这套脚本能被别人机器复现的前提。

**回退开关 `NUMA_GATE_DISABLE`**（05 §6）：命中名单里的 gate 一律记 `skipped` 并在报告里写明原因，**不许静默跳过**——静默跳过会让「全绿」变成谎话。解析规则：逗号分隔的 gate 名，`core` 命中即整条 `check:core` 记 `skipped`；单个探针名（如 `run-id-test.mjs`）命中则只跳那一条。开关只在 `gate-run.mjs` 与两个 `check-*.mjs` 入口读，探针自己不读。

## 8 发现的文档漂移（本册不改，转交）

范围先说清：`docs-check` 的扫描面是 `docs/**/*.md` 与根 `AGENTS.md`（与 `03-spec.md:173` 对齐）；根 `README.md` 归 `readme-test.mjs:76-77`（03-spec 定的分工），`docs-check` 不含它。它**扫不到** `src/packages/*/README.md`，所以下面两条不能只写「交 S3」，得由 01 分册或人工接——除非 S3 同批把包内 README 纳入范围。

- `src/packages/log/README.md:90` 写「桌面端三进程各写一份：主进程、utilityProcess、TUI 各自一份 `dsc-<pid>.jsonl`」，与代码不符：桌面主进程没有 cordis 内核，不经过 log 插件，它唯一的读数是 `DSC_DESKTOP_SELFCHECK_LOG` 指向的自检文件（`desktop/electron/main/index.ts:1081-1090`），产物目录里看不到主进程那份。正确说法是「utilityProcess 与 TUI 各写一份；桌面主进程只写自检文件」。
- 同文件 `:91` 说「没有合并视图」——O2 落地后这句也会过期，届时一并改。
