# DSH（DeepSeek Harness）· 链路追踪、日志、指标采集与分析 + AI 辅助闭环

源码：`D:\deepseek-harness\deepseek-harness`，`master` @ `e8f7b93a34`（0.2.2-rc.2）。
下文所有 `文件:行号` 都来自本机实际读到的那一行；读不到的写进第 7 节。

## 1 结论摘要

1. **没有 trace/span 模型。** 全仓 `spanId`/`tracer`/`startSpan` 命中 0 条；`traceId` 仅在 2 处测试夹具出现（`scripts/persistence-developer.spec.ts:48`、`:53`），没有任何 span 创建点。OTel 只用了 Logs 信号（`sdk-logs`、`api-logs`）；工作区没有任何 tracing SDK 依赖或使用点（`docs/dependency-catalog.json:4474` 里的 `@opentelemetry/sdk-trace` 只是历史发布产物安装树里的传递依赖）。agent 内部链路完全靠一份 append-only 的 **session event log** 承载。
2. **链路载体是 `SessionEvent`，事件类型由 `SessionEventMap` 一处枚举。** 一次 turn 的串联键是 `(turn, step)` 元组加单调递增的 `seq`，工具调用靠 `callId` 把 `tool/call` 与 `tool/result` 配对；子任务不是 span 子节点，而是独立 child Session，用 header 的 `parentSession` + `delegationDepth` 表达亲缘。
3. **没有通用日志框架。** `ctx.logger` 来自 vendored Cordis，只有 `error/warn/info/debug` 四级；默认只挂一个 1000 条的**内存环形缓冲**，不落盘、不轮转、日志层也不脱敏（脱敏只发生在遥测出口）。就 `ctx.logger` 与启动诊断而言，落盘只发生在启动失败：报告写到 **`$DSH_HOME/logs/startup-*.log`**（0600/0700），且报告头明说"原始诊断可能含凭据，分享前自查"；仓库另有 plugin-manager、liveshare、桌面更新三处非 logger 落盘（见 §2.2）。
4. **指标有 token 和耗时，没有成本。** `TokenUsage` 五个计数随 `assistant/message` 一起落盘（没有独立 usage 事件）；`session-stats` 投影从完整日志折出 `llmMs/toolMs/ttftMs/decodeMs`；金额/单价字段在 `llm-pi-ai` 里被显式清零且无消费者。
5. **诊断能力是一套"会话查询服务"，不是诊断子命令。** `dsh` 没有 `doctor`/`logs`/`sessions` 子命令；`packages/runtime-diagnostics` 在 git 里没有任何被跟踪文件；运行时 invariant 注册表在 v0.2.0-rc.2 仍提供，下一版起整体移除，当前 0.2.2-rc.2 源码已无 `ctx.invariants` 与 `./invariant` 子路径。排障的实际入口是 `ctx.sessionQuery`（精确读、过滤、FTS5 搜索、血缘与事件关系追踪）+ `/export` ZIP + 启动日志。
6. **AI 闭环是"嘱咐型"的。** `AGENTS.md:116-121` 加 `dsh-pre-push-checks` skill 把"改完跑哪些门禁、怎么报证据"写成了流程；本地强制面是 lefthook 的 6 个 pre-commit 检查加一条 pre-push typecheck，合入前的强制面是三条 `checks passed` 必需检查与 CI lane；`gh pr checks` 之后的失败归因、修复、复盘全靠 agent 自己走文本流程。
7. **复盘把故障沉淀成 guardrail，链路很完整。** `docs/postmortem/` 把写法定死成 `Executive summary / Summary / Timeline / Root cause / Guardrails / Lessons` 六段，实例里的故障时间线直接用**持久化 session log 的 seq 号**定位——诊断证据落在第 2 条那套事件日志上，guardrail 一律落成测试、脚本或规则。
8. **可观测性数据主要是给人和 UI 读的。** 唯一明确"为 agent 设计"的可观测接口只有两个：实验性的 `tool-session-query`（五个 model-facing 工具）和 `tool-cordis`（运行时 API/插件树巡检）。日志和指标都没有喂给 agent 的通道。

## 2 机制与流程

### 2.1 链路追踪：日志即链路

**事件类型枚举只有一处**：`SessionEventMap`（`packages/core/session/src/types.ts:287`）。核心成员按一次 turn 的时间顺序是：

| 事件 | 携带什么 | 行号 |
|---|---|---|
| `turn/start` | `turn` | `packages/core/session/src/types.ts:294` |
| `step/start` | `turn, step`（一个 step = 一次模型调用 + 它请求的工具执行） | `.../types.ts:305` |
| `request/header` | 本次请求的完整 header（provider/model/工具 schema） | `.../types.ts:398` |
| `request/context` | 路由元数据（contextWindow 等），只在变化时记 | `.../types.ts:410` |
| `assistant/message` | 组装后的消息 + 计时流 `stream` + `usage` | `.../types.ts:349` |
| `assistant/attempt` | 没产出可见消息的尝试（失败/重试/中断） | `.../types.ts:363` |
| `tool/call` / `tool/result` | `callId` 配对；result 带 `isError` 与 `error{name,code}` | `.../types.ts:369`、`383` |
| `step/end` / `turn/end` | `turn, step`；`turn/end` 带结构化结束原因 | `.../types.ts:307`、`303` |

事件信封统一是 `{type, seq, time, data, ignorable?}`，`seq` 在会话内单调递增、`time` 是 Unix 毫秒（`packages/core/session/src/types.ts:506-529`）。也就是说**"什么时候发生的"由事件时间戳给出，"谁在谁里面"由 turn/step 元组给出，"调用和结果怎么配对"由 callId 给出**，不存在 span 树的父子 id。

**流式延迟也埋在这一层**：`assistant/message.stream` 是 `AssistantStreamRecord`，文本/推理/工具参数按 run 打包成 `time0 + dt[]`，原始 chunk 带单点 `time`（`packages/llm/llm/src/assistant-stream.ts:20-43`）；`assistantStreamFirstTokenTime()` 从记录本身算出首 token 时刻（同文件 `:333`）。所以 TTFT 不是采集来的指标，而是**从落盘日志里事后可算的量**。

**子任务怎么串**：subagent 是独立 Session，header 里 `parentSession`（`packages/core/session/src/types.ts:112`）、`origin: 'subagent'`（`:122`）、`delegationDepth`（`:128`，持久化以便重启后递归预算不重置）。fork 子会话用 `session/end-seed` 标出继承前缀的切点（`:435`）。跨会话的血缘要查就得用 `ctx.sessionQuery.traceSession()`（`docs/subsystems/session-query.md:228`）。

一条设计约束把"日志"和"链路"钉成一件事：**Model-visible ⟺ logged**——任何进入模型请求的东西必须能从 session log 重建，新的模型可见输入必须新增 session 事件（`AGENTS.md:138`）。因此这份日志不是"调试辅助"，而是链路的唯一真相。

### 2.2 日志：四级 + 内存环形缓冲 + 只有崩溃才落盘

`ctx.logger` 是 vendored Cordis 的 `LoggerService`：

- 级别只有 `error | warn | info | debug`，数值 0/1/2/3（`vendor/cordis/src/logger.ts:13`、`:22-27`）；默认阈值 INFO（`:155`），exporter 可以按 logger 名单独设级别。
- 记录是结构化对象 `{sn, ts, name, type, level, args, fiber?}`（`vendor/cordis/src/logger.ts:30-38`），不是拼好的字符串——这点对机器消费友好。
- 默认只注册一个 exporter 把消息推入 `buffer`，`bufferSize = 1000`，溢出丢最旧的（`vendor/cordis/src/logger.ts:195`、`:213-225`）。
- 全仓没有 pino/winston，没有 `logDir` 配置，没有 `DSH_LOG`/log level 环境变量，没有轮转实现。

**就 `ctx.logger` 与启动诊断而言，落盘的唯一路径是启动失败**：boot 期间挂一个 `levels: { default: 2 }` 的 exporter，只收 warn/error 存进 `startupLogs`，失败时塞进 `StartupError.startup.messages`（`packages/boot/app-boot/src/index.ts:1232-1237`、`:1268`）；CLI 再把整份报告写到 `$DSH_HOME/logs/startup-<ISO 时间>-<uuid>.log`，目录 0700、文件 0600（`apps/cli/src/startup-diagnostics.ts:58-62`）。报告第一行是自曝风险：

> WARNING: Raw diagnostics may contain configuration or credential values from plugin errors. Review before sharing.

（`apps/cli/src/startup-diagnostics.ts:40`）

这就是 DSH 的"脱敏"现状：**靠文件权限加警告，不靠过滤器**。真正的脱敏逻辑只存在于遥测出口——`session-telemetry/record` 是一条 waterfall，但 seam **自带零规则**，导出数据"和你挂的规则一样干净"（`docs/subsystems/session-telemetry.md:144`）。

**"唯一"只对 `ctx.logger` 与启动诊断成立。** 仓库里另有三类非 `ctx.logger` 的落盘：plugin-manager 把 pnpm 与 git 执行日志写进 profile 下的 `.plugin-manager/logs/`（`packages/boot/plugin-manager/src/operations.ts:311-314`、`github-connection.ts:64-67`）；liveshare 隧道把子进程输出写进 `tmpdir` 的 `tunnel.log`（`packages/experimental/liveshare/src/host/tunnel-worker.ts:82-83`）；桌面更新把审计与清理告警写成 JSONL（`apps/desktop/src/update-journal.ts:70-72`、`update-cleanup-log.ts:25`）。它们都不是 `ctx.logger` 的 exporter，"运行期 warn/error 不落盘、进程外拿不到"的结论不变。

测试里能反过来把日志当数据源：往 profile 里注入一个临时 plugin，先 `ctx.logger.buffer.forEach(report)` 再挂 `levels:{default:3}` 的 exporter 全量写文件，让 e2e 断言 warn/error（`apps/cli/tests/profiles/web/tests/web-failure-matrix.expected.e2e.ts:52-53`）。这说明日志虽然是内存态，但结构上可被机器读。

**会话日志的另一条出口是上传**：`session-log-deepseek` 把 canonical session log 作为 `dsh_session_log` 请求字段随官方 DeepSeek 请求增量上传，默认 `enabled: true`、`maxBytes` 8 MiB（`packages/session/session-log-deepseek/README.md:31-32`）。这是 **opt-out**（默认开、Web 设置里可关：`:36`），并且不进入模型输入（`:79`）。OTel 通道那条是 opt-in：只有用户显式 `/feedback` 才放行完整前缀，`sharing` 有 `full | feedback-only | disabled` 三态（`docs/subsystems/session-telemetry.md:70`、`:90`）。

### 2.3 指标：token 与耗时齐了，成本没采

- **token**：`TokenUsage { inputTokens, outputTokens, totalTokens?, cacheReadTokens?, cacheWriteTokens?, reasoningTokens? }`（`packages/llm/llm/src/types.ts:182-196`），计数互斥（缓存读写单列）。它随 `assistant/message` 一起落盘，类型注释明确"没有独立的 usage 记录"（`packages/core/session/src/types.ts:341-355`）。
- **耗时**：`session-stats` 投影从完整 durable log 折出 `turns / steps / llmMs / toolMs / ttftMs / ttftSteps / decodeMs / decodeTokens`（`packages/session/session-stats/README.md:44-47`），口径是"匹配的 `tool/call`→`tool/result` 墙钟时间"这类事件对。它是**给客户端显示的读模型**，注册不到模型可见面（同文件 `:106`）。
- **成本**：没有。`llm-pi-ai` 里 `NO_COST` 把 cost 全清零，注释写"没有消费者读它"（`packages/llm/llm-pi-ai/src/catalog.ts:35-38`）。`token-meter` 算的是请求压力与位置计价（估算 token 数），不是金额（`docs/subsystems/token-meter.md:29`）。
- **工具错误率**：没有聚合指标，只有逐条 `tool/result` 的 `isError` 与 `error{name, code}`（`packages/core/session/src/types.ts:383-393`）。唯一把它抬成"级别"的地方是会话遥测：`isError`、`turn/end` 的错误原因、`agent-error` 运维记录被预先映射成 `severity: 'error'`，"让接收方零配置告警"（`docs/subsystems/session-telemetry.md:20`）。
- **上报**：产品分析事件走 OTLP/HTTP，**只有 Desktop 采集**，且只发显式选定字段，不自动收 session 数据或身份（`docs/subsystems/product-telemetry.md:5`、`:7`）。OTel 插件本身只是传输层，"挂载它不产生队列、身份或网络连接"（`docs/subsystems/otel.md:5`）。

### 2.4 诊断与会话回放

`ctx.sessionQuery` 是排障主入口（`docs/subsystems/session-query.md:5`），能力分四层：

1. **精确读**：`readSession` 拿完整可回放校验的原始日志，`readEvent` 拿一条事件 + 前后窗口，`readSurface` 拿当前模型面（`docs/subsystems/session-query.md:431`、`:515`、`:489`）。
2. **过滤**：会话维度按 `id / cwd / created-at / parent / availability`，事件维度按 `seq / time / type / surface / text`，数组内 OR、数组间 AND、区间闭区间（同文件 `:118-137`、`:111`）。
3. **搜索**：`searchSessions` 跨会话分组排序、`searchEvents` 单会话内搜，背后是 SQLite FTS5 索引（同文件 `:408`、`:416`、`:5`）。
4. **关系追踪**：`traceSession` 给祖先链 + 递归后代树，`traceEvent` 给"被谁替换 / 引用了谁"的定向边（同文件 `:228`、`:303-330`）。

错误是**17 个稳定码**的封闭集合（`session-query.md:347-365`），机器可路由——这是"给程序读"的明确信号。

**回放**：`pnpm run test:snapshot` 是 keyless 的录制会话回放，跑真实 profile（`AGENTS.md:91`）；`snapshots/` 顶层放 session-driven fixture，输出期望放 owner 本地（`AGENTS.md:161`）。测试脚手架会拒绝把结构化的 `UNKNOWN_TOOL` 结果提交成期望输出（`docs/postmortem/0002-js-expression-disabled-filesystem-tools.md:41`）。

**用户报障时工程师拿到什么**：① 会话文件——按"归一化 cwd 目录 / 转义 id 目录"落盘（`packages/session/session-persistence-jsonl/README.md:61-62`），默认 zstd 压缩，配 `compression: 'none'` 时是可直接读的 JSONL（同文件 `:12`）；② Web 的 `/export` 下载 `dsh-session-<id>.zip`，含本会话 + 子会话 + 附件（`packages/session-query/session-log-export/README.md:12`）；③ 崩溃时的 `$DSH_HOME/logs/startup-*.log`；④ `dsh --dump-config` 的组合树与 `--dump-config-schema`（`docs/cli-help.md:43-47`）；⑤ headless 的 `--json` 把运行事件按 NDJSON 打到 stdout（`docs/cli-help.md:115`、`:130`）。

**不存在的**：`dsh doctor`、`dsh logs`、`dsh sessions` 这些子命令；`docs/cli-help.md` 的全部子命令只有 `plugin / acp / headless / sdk / sdk-minimal / web`（`docs/cli-help.md:12-18`）。`packages/runtime-diagnostics/` 目录在 `git ls-files` 里 0 个文件，只剩构建残留。运行时 invariant 注册表（`ctx.invariants` 与各包的 `./invariant` 子路径）在 v0.2.0-rc.2 仍提供，从下一版起整体移除，当前 0.2.2-rc.2 源码已无这些模块，监听器失败改为"包含并记录"而不是再抛（`docs/upgrade-guide/v0.2.0-rc.2/remove-runtime-invariants/guide.md:12-14`）。

### 2.5 AI 辅助分析 / 修复 / 验证

**（a）AGENTS.md 的 B 层核心：改完必须跑什么、怎么报证据。** `AGENTS.md:116` 一句把流程指向 skill：

> Before pushing, follow [dsh-pre-push-checks](.agents/skills/dsh-pre-push-checks/SKILL.md); report only commands run.

随后 `AGENTS.md:118-121` 四条逐一对应门禁：

| 规则 | 原文要点 | 对应门禁 |
|---|---|---|
| `:118` | 证据要匹配改动面：聚焦行为测试、模型/用户输出快照、文档跑 `doc-sync`、发布路径跑 built smoke、provider 跑真实 API e2e | 选门禁的原则，不是某条命令 |
| `:119` | 不默认跑全量，不为了提交/推送重复已通过的检查；CI 才有穷尽覆盖和平台矩阵 | 反"跑一遍全量=安全"的错觉，把全量成本推给 CI |
| `:120` | `test:coverage` 而**不是** `test` 才是覆盖率门禁 | 覆盖率门槛在 `pnpm run test:coverage`（per-file 100%，`AGENTS.md:88`），单跑 `test` 不算过门 |
| `:121` | 用 `build:artifacts` 开发；声称完成前必须在最新 `build:artifacts` 之后跑 `build:check`，或直接 `build` | 产物面门禁：`build:check` 只读已有产物、不重建，顺序错了证据无效 |

**（b）`dsh-pre-push-checks` 把"提交前检查"固化成什么。** 不是命令清单，而是**选择算法 + 判定标准**：

- 先量出改动面：`pnpm --silent run change-scope --base <verified-base-ref>`，它输出带 `formatVersion` 的 JSON（`scripts/change-scope.ts:8`、`:12-25`），把 committed/staged/unstaged/untracked 路径分开列；命令"从不猜或自己 fetch base"（`.agents/skills/dsh-pre-push-checks/SKILL.md:22`、`:25`）。
- 再按改动面选最小证据：包行为跑所属 Vitest 文件；文档/Agent Notes/目录跑 `pnpm run doc-sync`；UI 走 UI 工作流；模型可见输出跑聚焦快照；清单/公开导出/构建配置跑 `build` + hygiene + built smoke；真实 provider 跑 e2e（`SKILL.md:33-42`）。
- 覆盖率要**同时点名测试和源范围**：`--coverage.include='packages/<group>/<package>/src/**/*.ts'`，并明确禁止用 `--passWithNoTests`、降阈值、缩小 include 来掩盖没覆盖的文件（`SKILL.md:56-64`、`:75`）。
- 只在三种情况全量重演：用户明确要求、诊断 CI 失败、改动面大到没有更窄的可信集合（`SKILL.md:79`）。
- 失败即停："不要推上去赌 CI 会不一样"；怀疑环境问题要给出命令、失败用例、平台差异三项证据（`SKILL.md:100-107`）。
- 推完看远端：`gh pr checks`；`no checks reported` 且 `total_count: 0` 时先读 mergeability——PR 处于 `CONFLICTING` 时 GitHub 不创建 workflow run，**缺信号是冲突，不是基础设施坏了**（`SKILL.md:122-136`）。

**（c）复盘模板怎么闭环。** `docs/postmortem/README.md` 定死了写法：开篇 Executive summary（30 秒读懂"什么坏了、根因、为什么漏了、长期教训"），然后是 Summary / Timeline / Root cause / Guardrails；并要求"把这次复盘促成的 guardrail（测试、AGENTS.md 规则、ADR）链接起来"（`README.md:9`、`:11`）。触发条件也写死了：bug 到过不该到的地方（真实用户、合入的 PR、发布的版本），且"有意思的是**我们的流程为什么放它过去**"（`README.md:5`）。

两个实例：

- **0003（Web agent 验证了替代服务而不是它自己的 GUI）**：证据源就是持久化事件日志——头信息记 cwd，初始 `request/header` 是 seq 6，几个关键动作分别在 seq 30939/31865/34309/34441/34681，"时间线跟着事件走，不靠事后报告重建意图"（`docs/postmortem/0003-web-agent-gui-feedback-loop.md:17`、`:27-30`）。根因是"没有持久记录把 GUI 源码、构建产物、服务进程、目标 origin 与浏览器验收串起来"（`:34`）。Guardrails 落成四件事：把 canonical URL 写进**logged 的 `app:web-surface` prompt section** 和 `$DSH_WEB_URL`（`:42`）、`apps/web` 裸 Vite serve 在配置期就拒绝（`:44`）、分层真实路径测试（`:45`）、PR 证据保留截图与真实模型前后对照（`:46`）。
- **0001（ACP 一连接就崩）**：178 个单测全绿、100% 行覆盖，功能全坏（`:13`、`:98`）。现场手段是"在 vendored `reflect.ts` 里给真实 fiber walk 打 `console.error`，再把真实子进程跑起来"（`:23`）；教训写成一句"Trust the trace, not the theory"（`:113`）。Guardrails：无 key 的真实 Loader stdio e2e（`:104`）、`TSX_TSCONFIG_PATH` 修正让 e2e 跑源码而不是陈旧 `lib/`（`:105`）、把"test the real entry path / 行覆盖不等于行为覆盖"写进 `docs/testing.md`（`:106`）。
- 第三个例子补一条机器化的：0002 的 guardrail 是 `verify-cordis-config` 脚本拒绝 Loader entry 元数据里的表达式节点，外加 snapshot 脚手架拒绝结构化 `UNKNOWN_TOOL`（`docs/postmortem/0002-js-expression-disabled-filesystem-tools.md:40-41`）——即"复盘结论要变成脚本或测试，不能只写在文档里"。

**（d）有没有"agent 读 CI 失败再修"的机制？** 没有自动化部分。`.github/workflows/` 里没有任何 agent/bot 修复任务，唯一的 bot 判定是 `dependabot[bot]`（`.github/workflows/ci-windows.yml:37`、`:126`）。闭环靠文本流程：`SKILL.md:79` 允许"诊断 CI 失败时"本地全量重演，`SKILL.md:122-128` 要求 push 后自己读 `gh pr checks` 并"先查失败再归因"；`dsh-ci-test-reliability` skill 则专门规定"不可靠测试/CI flaky"的诊断与隔离原则（`.agents/skills/dsh-ci-test-reliability/SKILL.md:3`、`:18-27`）。所以是 **agent 手动闭环（读 CI → 修 → 重验）**，不是系统自动闭环。

**（e）agent 能用的自省工具**：`tool-cordis` 两个只读工具查 Host/Client 运行时 API 和 live Loader 树（`packages/extensions/tool-cordis/README.md:12`、`:28`）；`tool-session-query` 五个工具查历史会话（`packages/experimental/tool-session-query/src/index.ts:51-54`、`:66-121`）；Auto review 用当前模型在每次工具调用前评估风险，**默认关闭**（`packages/experimental/auto-review/README.md:12`）。

## 3 证据表

| # | 事实（一句话） | 证据（路径:行号） |
|---|---|---|
| 1 | 全仓 `spanId`/`tracer`/`startSpan` 0 命中，`traceId` 仅 2 处测试夹具，无 span 创建点；OTel 只用 Logs 信号（`api`/`api-logs`/`sdk-logs`/`otlp-exporter-base` 等），工作区没有 tracing SDK 依赖或使用点 | `git grep spanId\|tracer\|startSpan` 命中 0 条；`traceId` 2 条（`scripts/persistence-developer.spec.ts:48`、`:53`）；`packages/telemetry/otel/package.json:35-39`；工作区 `**/package.json` 搜 `sdk-trace`/`api-trace` 为 0，`docs/dependency-catalog.json:4474` 的 `sdk-trace` 属历史发布产物安装树（`direct: false`） |
| 2 | 事件类型枚举集中在一处 `SessionEventMap` | `packages/core/session/src/types.ts:287` |
| 3 | 一次 turn 的开闭是 `turn/start` / `turn/end`，后者带结构化结束原因 | `packages/core/session/src/types.ts:294`、`:303` |
| 4 | 一个 step = 一次模型调用 + 它请求的工具执行，开闭各一条事件 | `packages/core/session/src/types.ts:305`、`:307` |
| 5 | `assistant/message` 同时携带组装消息、计时流和 `usage`，没有独立 usage 事件 | `packages/core/session/src/types.ts:341-355` |
| 6 | `tool/call` 与 `tool/result` 用 `callId` 配对，失败信息在 `error{name,code}` | `packages/core/session/src/types.ts:369`、`:383-393` |
| 7 | 事件信封是 `{type, seq, time, data, ignorable?}`，seq 会话内单调、time 为 Unix 毫秒 | `packages/core/session/src/types.ts:506-529` |
| 8 | 子会话亲缘靠 header 的 `parentSession` / `origin` / `delegationDepth`，不是 span 父子 | `packages/core/session/src/types.ts:112`、`:122`、`:128` |
| 9 | 模型流按 `time0 + dt[]` 记录，TTFT 可从落盘日志反算 | `packages/llm/llm/src/assistant-stream.ts:20-43`、`:333` |
| 10 | `TokenUsage` 五类计数互斥，缓存读写单列 | `packages/llm/llm/src/types.ts:182-196` |
| 11 | `session-stats` 折出 llmMs/toolMs/ttftMs/decodeMs 等墙钟指标 | `packages/session/session-stats/README.md:44-47` |
| 12 | sessionStats 只是客户端读模型，不注册任何模型可见面 | `packages/session/session-stats/README.md:106` |
| 13 | logger 只有 error/warn/info/debug 四级，数值 0-3 | `vendor/cordis/src/logger.ts:13`、`:22-27` |
| 14 | 默认阈值 INFO，exporter 可按 logger 名设级别 | `vendor/cordis/src/logger.ts:155` |
| 15 | 默认只有一个 1000 条的环形缓冲 exporter，不落盘 | `vendor/cordis/src/logger.ts:195`、`:213-225` |
| 16 | 就 `ctx.logger` 与启动诊断而言，落盘只发生在启动失败（写 `$DSH_HOME/logs/startup-*.log`）；另有 plugin-manager、liveshare、桌面更新三处非 logger 落盘（见 §2.2） | `apps/cli/src/startup-diagnostics.ts:58-59`；`packages/boot/plugin-manager/src/operations.ts:311-314`；`packages/experimental/liveshare/src/host/tunnel-worker.ts:82-83`；`apps/desktop/src/update-journal.ts:70-72` |
| 17 | 该目录 0700、文件 0600 | `apps/cli/src/startup-diagnostics.ts:61-62` |
| 18 | 报告头警告原始诊断可能含配置或凭据，靠权限+警告而非过滤器 | `apps/cli/src/startup-diagnostics.ts:40` |
| 19 | boot 只收集 warn/error 进 StartupError，info/debug 不落盘 | `packages/boot/app-boot/src/index.ts:1232-1237`、`:1268` |
| 20 | 测试可注入 plugin 把 logger.buffer 与 debug 全量导出成文件来断言 | `apps/cli/tests/profiles/web/tests/web-failure-matrix.expected.e2e.ts:52-53` |
| 21 | 会话遥测把事件自带的失败标志预映射成 severity=error | `docs/subsystems/session-telemetry.md:20` |
| 22 | 遥测脱敏是一条 waterfall，seam 自带零规则，导出干净程度=部署挂的规则 | `docs/subsystems/session-telemetry.md:144` |
| 23 | 会话共享模式有 full/feedback-only/disabled 三态，OTel 后端要显式 feedback 才放行 | `docs/subsystems/session-telemetry.md:70`、`:90` |
| 24 | 产品遥测只 Desktop 采集、只发显式选定字段、不自动收 session 数据或身份 | `docs/subsystems/product-telemetry.md:5`、`:7` |
| 25 | canonical session log 默认随官方 API 增量上传，可在设置里关 | `packages/session/session-log-deepseek/README.md:31`、`:36` |
| 26 | 该上传不进入模型输入，只是请求字段的兄弟 | `packages/session/session-log-deepseek/README.md:79` |
| 27 | 查询服务覆盖精确读/过滤/FTS5 搜索/血缘与事件关系 | `docs/subsystems/session-query.md:5`、`:408`、`:228` |
| 28 | 过滤谓词与会话/事件两套维度，数组内 OR、间 AND、闭区间 | `docs/subsystems/session-query.md:118-137` |
| 29 | 查询错误是 17 个稳定码的封闭集合，可机器路由 | `docs/subsystems/session-query.md:347-365` |
| 30 | `/export` 出 ZIP，含本会话+子会话+附件 | `packages/session-query/session-log-export/README.md:12` |
| 31 | 会话落盘按"归一化 cwd 目录/转义 id 目录"，可切无压缩纯 JSONL | `packages/session/session-persistence-jsonl/README.md:61-62`、`:12` |
| 32 | CLI 子命令只有 plugin/acp/headless/sdk/sdk-minimal/web，没有 doctor/logs/sessions | `docs/cli-help.md:12-18` |
| 33 | runtime-diagnostics 目录在 git 里无被跟踪文件；运行时 invariant 注册表 v0.2.0-rc.2 仍提供、下一版起移除（当前 HEAD 已无源码） | `git ls-files packages/runtime-diagnostics` 为 0；`docs/upgrade-guide/v0.2.0-rc.2/remove-runtime-invariants/guide.md:12-14` |
| 34 | 推送前必须走 pre-push skill，且只报跑过的命令 | `AGENTS.md:116` |
| 35 | 证据要匹配改动面；不默认全量；coverage 门禁是 test:coverage；完成前 build:check/build | `AGENTS.md:118-121` |
| 36 | 模型可见必须可从日志重建（Model-visible ⟺ logged） | `AGENTS.md:138` |
| 37 | change-scope 输出带 formatVersion 的 JSON，显式区分四类路径 | `scripts/change-scope.ts:8`、`:12-25` |
| 38 | skill 用 change-scope 判改动面，且禁止猜 base | `.agents/skills/dsh-pre-push-checks/SKILL.md:22`、`:25` |
| 39 | 覆盖率证据要同时点名测试文件与源范围，禁止靠降阈值/缩 include | `.agents/skills/dsh-pre-push-checks/SKILL.md:56-64`、`:75` |
| 40 | 只有用户要求/诊断 CI/全仓改动才本地全量重演 | `.agents/skills/dsh-pre-push-checks/SKILL.md:79` |
| 41 | 失败即停不赌 CI；环境问题要给命令/失败用例/平台差异三项证据 | `.agents/skills/dsh-pre-push-checks/SKILL.md:100-107` |
| 42 | 推后读 `gh pr checks`；CONFLICTING 时无 run 是冲突不是基础设施 | `.agents/skills/dsh-pre-push-checks/SKILL.md:122-136` |
| 43 | lefthook pre-commit 六项（i18n 配对/归档 notes/staged oxlint --fix/whitespace/pi-ai 元数据/vendor manifest） | `lefthook.yml:5-32` |
| 44 | pre-push 只有一条增量 typecheck，CI 才是全量门禁 | `lefthook.yml:46-49`；`lefthook.yml:1-2` |
| 45 | CI 分 static / coverage / lint / bench / snapshots-and-artifacts 等 job | `.github/workflows/ci.yml:49`、`:116`、`:217`、`:275`、`:342` |
| 46 | 复盘固定六段，开篇 30 秒 Executive summary，并要求链接 guardrail | `docs/postmortem/README.md:11`、`:9` |
| 47 | 0003 用持久化日志的 seq 号定位时间线，不靠事后报告 | `docs/postmortem/0003-web-agent-gui-feedback-loop.md:17` |
| 48 | 0003 的 guardrail 之一是把 canonical URL 写进 logged prompt section + `$DSH_WEB_URL` | `docs/postmortem/0003-web-agent-gui-feedback-loop.md:42` |
| 49 | 0001 是 100% 行覆盖下功能全坏，教训"Trust the trace, not the theory" | `docs/postmortem/0001-acp-default-export-drops-inject.md:98`、`:113` |
| 50 | 0001/0002 的 guardrail 都落成脚本或测试（真实 Loader e2e、verify-cordis-config、snapshot 拒绝 UNKNOWN_TOOL） | `docs/postmortem/0001-acp-default-export-drops-inject.md:104-106`；`docs/postmortem/0002-js-expression-disabled-filesystem-tools.md:40-41` |
| 51 | CI 里没有任何 AI/bot 修复 job，唯一 bot 判定是 dependabot | `.github/workflows/ci-windows.yml:37`、`:126` |
| 52 | 五个 model-facing 会话查询工具（实验、opt-in），prompt 文本固定一段 | `packages/experimental/tool-session-query/src/index.ts:51-54`、`:66-121` |
| 53 | 默认 Web/Desktop 用 sessionQuery 服务，实验工具是独立可选消费者 | `packages/session-query/README.md:40` |
| 54 | tool-cordis 只读巡检运行时 API 与 live Loader 树 | `packages/extensions/tool-cordis/README.md:12`、`:28` |
| 55 | headless `--json` 把运行事件按 NDJSON 打到 stdout | `docs/cli-help.md:115`、`:130` |

## 4 强制 vs 嘱咐（B 层：用 DSH 开发 DSH 时排障靠什么）

| 环节 | 强制（hook / CI / 脚本） | 嘱咐（AGENTS.md / skill / docs） |
|---|---|---|
| 提交前 | lefthook pre-commit 6 项：i18n 配对、归档 notes、staged oxlint `--fix`、`git diff --check`、pi-ai provider 元数据、vendor manifest（`lefthook.yml:5-32`） | "推送前走 dsh-pre-push-checks、只报跑过的命令"（`AGENTS.md:116`）；"证据要匹配改动面"等四条（`AGENTS.md:118-121`） |
| 推送前 | lefthook pre-push 只跑 `pnpm run typecheck`（`lefthook.yml:46-49`） | 用 change-scope 判范围、按改动面选最小证据、聚焦覆盖率、只在三种情况全量（`SKILL.md:22-79`） |
| 合入前 | GitHub CI：static / coverage / lint / bench / snapshots 等 job（`.github/workflows/ci.yml:49-457`），覆盖率 per-file 100%（`AGENTS.md:88`） | "CI owns exhaustive coverage and the platform matrix"（`AGENTS.md:119`）；推后自查 `gh pr checks`（`SKILL.md:122-128`） |
| 排障 | 无强制手段。没有 doctor 命令、没有落盘运行日志、runtime invariants 已删 | "读持久化 session log 的 seq / 跑真实子进程 / 信任 trace 不信任理论"（`docs/postmortem/0001-acp-default-export-drops-inject.md:23`、`:113`） |
| 复盘 | 无 lint/CI 校验 postmortem 文件结构 | 模板段落与"必须链接 guardrail"（`docs/postmortem/README.md:9-11`） |

一句话：**强制面只管"代码能不能进仓库"（格式、类型、覆盖、构建），不管"你怎么定位问题"；排障与复盘全是嘱咐。**

## 5 DSH 的可观测性数据，是给"人看"还是给"agent 读"设计的？

**主体是给人和 UI 看的；明确给 agent 读的只有两个 opt-in 的实验性工具面。**

支持"给人/UI"的证据：

- 指标是客户端读模型：`sessionStats` 从日志折出，明确写着"作为客户端呈现层"，不注册任何模型可见面（`packages/session/session-stats/README.md:12`、`:106`）。实验性的 Statistics 页更进一步——把上下文大小、TTFT、模型/工具时间、缓存命中率、输出速度画成表格（`packages/experimental/client-ui-stats/README.md:12`），纯 UI。
- 日志不落盘、也没有 agent 接口：`ctx.logger` 的 warn/error 存在 1000 条内存环里（`vendor/cordis/src/logger.ts:195`），进程外拿不到；启动报告是给人贴 issue 的（`apps/cli/src/startup-diagnostics.ts:27` 的"打印摘要并保存私有报告"）。
- 会话查询服务的第一消费方是 GUI/API：默认 Web 与 Desktop 走这套查询/索引/导出，实验性 model-facing 工具被明确标注为"separate optional consumer"（`packages/session-query/README.md:40`）。

支持"给 agent 读"的证据：

- `tool-session-query` 是唯一一个自称 model-facing 的可观测消费面：五个只读扁平工具、无 cursor/offset/limit 泄漏给模型、结果按 workspace（精确 `cwd` 相等）授权（`packages/experimental/tool-session-query/README.md:12`、`:53`）。它把"会话历史"这套原本给 GUI 的数据重新切成 agent 能吃的形状。
- `tool-cordis` 的定位就是"给 agent 用的只读运行时 API 发现"（`packages/extensions/tool-cordis/README.md:12`）。
- 数据结构本身是机器友好的：lossless JSON、判别式 union、连续 seq、17 个稳定错误码、`--json` NDJSON、change-scope 的 versioned JSON。**但这些是"可被机器解析"，不等于"为 agent 设计"**——同一套结构也服务 GUI 的渲染和 SQLite 索引。

结论分两层：

1. **诊断"系统出了什么事"**：数据在 session log 和遥测管道里，形态完全可机读，但默认只开放给人（GUI 展示、`/export` 下载、issue 里贴 log）。agent 只能通过 opt-in 的实验工具读到"过去会话里发生过什么"，读不到 runtime logger 的 warning/error。
2. **审计"agent 干了什么"**：这才是 DSH 真正为 agent 设计过的可观测性——`Model-visible ⟺ logged`（`AGENTS.md:138`）+ 可回放快照 + 事件关系追踪，让"人查 agent"这件事有确定答案。方向是反的：不是让 agent 读系统日志，而是让系统记全 agent 的每一步。

## 6 缺口与对 numa 的可借鉴点

1. **链路没有 span 层级，跨会话要靠 header 自己重建。** 一份 turn/step/callId 的事件流足以回答"这次失败发生哪个 step"，但回答"哪个工具在哪个子任务里最慢"要自己 join 多个 session 日志。numa 若只要单进程单会话，这套轻量模型够用，不必上 OTel tracing。
2. **日志没有落盘是最大缺口。** 用户报"刚才卡了一下"，工程师只能拿到 session log（如果会话已 flush）和崩溃报告；进程内部 warn 全部随内存环消失。可借鉴的最低成本做法：把 1000 条环形缓冲在异常退出/用户报障时 dump 成一个 0600 文件，格式直接用 Cordis 的 `Message` 结构。
3. **"复盘 guardrail 必须落成脚本或测试"这条纪律值得抄。** DSH 三个 postmortem 的 guardrail 全部指向具体测试/脚本/文档规则，而不是"以后注意"。numa 已有"规则配门禁，没门禁会变成摆设"的表述（`D:\dsc\AGENTS.md:67`），可以直接把 postmortem 模板搬过来对齐。

## 7 查不到 / 未确认

1. **`dsh doctor` 不存在**（任务里提到的这个名字在源码与 CLI help 里都搜不到；`docs/cli-help.md` 的子命令清单里没有它）。`packages/runtime-diagnostics` 在 git 里 0 个被跟踪文件，只剩 `lib/` 构建残留，无法确认它曾是做什么的。
2. **没有通用日志框架证据**：全仓没有 pino/winston 依赖或 `logDir` 配置；"运行期日志不落盘"是我按"`ctx.logger` 唯一写文件的地方是 startup-diagnostics + 测试注入的 exporter"推断的，不排除某个 shipped profile 通过 patch 挂了别的 exporter——我没有逐个 profile 的 cordis.yml 全读。
3. **没有成本/金额采集**：只确认了 `llm-pi-ai` 里 cost 被清零且无消费者；没有穷举所有 provider 适配器是否另有计价上报。
4. **"agent 读 CI 失败再修"没有代码实现**：我只能证明 `.github/workflows/` 里没有 AI job、技能文本要求手动看 `gh pr checks`；无法证明团队在 CI 之外没有自建的自动修复流水线。
5. **遥测是否默认开启的结论有边界**：会话日志随官方 DeepSeek API 上传默认 `enabled: true`（`session-log-deepseek/README.md:31`），但这是部署组合层面的事实；OTel 通道的默认值取决于各 profile 的 cordis.yml，我没有逐个核对。
