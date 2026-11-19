# ZCode · 链路追踪、日志、指标与 AI 辅助闭环

> 源码：`D:\zcode-code\ZCode`，`main` @ fec97590（v3.18.2）。全部行号来自本次实际读到的位置。
> 注意：这个 checkout 里没有 `.gitlab-ci.yml`，也没有 `scripts/ci/`。`git ls-files` 只匹配到 `.husky/pre-push` 一个 CI/钩子文件，因此凡是"CI 强制"的说法，我只能引用仓库内文档的描述，不能引用流水线定义本身（见第 7 节）。

## 1 结论摘要

1. ZCode 把观测拆成三条互不干扰的通道：CLI Agent 的 OTel Trace/Metric（`zcode-cli-agent`）、Desktop Renderer 的 `ui_action` Trace（`zcode-desktop-renderer`）、2026-09 新增的本地 TTFT 专用通道（`zcode-local-ttft`）。三条通道共用 ARMS/OTLP 出口，但数据模型不混，边界写在 `docs/monitoring/README.md:3-5` 和 `docs/trace/README.md:3-5`。
2. Trace 拓扑是固定的四层：`agent_turn → agent_step → model_call → model_attempt`，工具路径另挂 `tool_execution → command_execution`。判断标准是"一个独立生命周期才创建一个 Span"，瞬时里程碑用 Event、单条事实用 Attribute（`docs/trace/cli-agent-telemetry.md:35`、`:109`）。
3. TTFT 指标共 10 个 Histogram + 2 个 Counter，全部共用一套 15 个显式桶（1ms→300000ms 加 +Inf）。埋点用 OTel View 强制 `EXPLICIT_BUCKET_HISTOGRAM`，并把单 instrument 的聚合基数限到 256（`packages/desktop/src/main/localTtftExporter.ts:63-105`，桶常量 `packages/shared/src/local-ttft/contract.ts:11-12`）。
4. 跨进程时钟校准不用 NTP，而是借已有的 command query RPC 打一次往返：`offset=(start+end-receivedAt-sentAt)/2`，`error=往返净值/2`，超 10ms 判失败、60 秒过期；不达标不猜，质量降级成 `missing`（`contract.ts:65-82`、`docs/monitoring/local-ttft-queries.md:53`）。
5. `traceId` 不是 W3C traceparent 传下来的，而是 `observationId` 去掉连字符（`packages/desktop/src/main/localTtftSpans.ts:12`）。跨进程只传"启用决策 + 关联 ID"，所以 renderer→main→CLI 的串联靠业务 ID 而不是 OTel Context——这条设计在第 6 节是给 numa 的关键输入。
6. 日志分两套落盘：Desktop main 写 `~/.zcode/v2/logs/YYYY-MM-DD.log`（`packages/desktop/src/main/logger.ts:142`），CLI 写 `~/.zcode/cli/log`（`apps/zcode-cli/packages/adapters/src/logging/index.ts:252`）。CLI 那套是 JSONL，`LogEntry` 直接带 `traceId/sessionId/turnId/spanId` 字段（`apps/zcode-cli/packages/contracts/src/logging/logger.ts:31-45`），脱敏用按键名黑名单的 `DefaultLogRedactor`（`apps/zcode-cli/packages/adapters/src/logging/serialize.ts:15-17`）。
7. E2E 产物是可机读的六件套：`summary.json/md`、`test-results.ndjson`、`workers.ndjson`、`lifecycle-events.ndjson`、`perf/process-samples-*.ndjson`、失败 case 的 `case.json` + `video.webm`。写方在 `e2e-reporting.ts`，读方有三类：自带 viewer、CI 结果报告脚本、以及要求"必须引用 run-id 才算 covered"的 skill。
8. **判断：这套体系是"给 agent 读的数据源"，但只到半成品。** 数据格式（NDJSON/JSON + 固定字段）对机器友好，还有 skill 教怎么读、有"引用 run-id 才算覆盖"的硬规则；但仓库内没有任何脚本把"读产物 → 定位 → 改代码"自动化，AI 分析发生在 ZCode 之外的会话里，链条靠文档嘱咐维持。

## 2 机制与流程

### 2.1 三条通道与链路标识

| 通道 | service.name | 谁产生 | 数据模型 | 谁消费 |
| --- | --- | --- | --- | --- |
| CLI Agent Trace/Metric | `zcode-cli-agent` | `apps/zcode-cli` 内核 | OTel Span + Metric，Schema 版本 6 | 阿里云 ARMS（北京租户）、本地 OTLP 接收器 |
| Desktop Renderer 操作 Trace | `zcode-desktop-renderer` | renderer | 只增 `ui_action` Span | ARMS |
| 本地 TTFT | `zcode-local-ttft` | renderer 主计 + main 导出 + CLI 补阶段 | 专用 Span + 10 Histogram | ARMS / Grafana 模板 / E2E 断言 |

CLI 侧的主拓扑写在 `docs/trace/cli-agent-telemetry.md:35` 起：`agent_turn` 下挂 `agent_step`，`agent_step` 下挂 `model_call`（逻辑请求，覆盖重试后的整体结果）与 `tool_execution`，`model_call` 再挂 1..n 个 `model_attempt`（真实物理请求）。统计口径按层分开：逻辑成功率看 `model_call`，Provider 的 429/500 与 TTFT 看 `model_attempt`（同文件 `:56-58`）。这是"同一件事分逻辑层和物理层各记一次"，因为重试会让两者数量不等。

Renderer 的 `ui_action` 明确**不传播到 CLI**：它只新增一个 Span，Web、手机、Host、CLI、RPC 与 ZCode Protocol 都不接入，Host/CLI 不接收 Trace Context（`docs/trace/desktop-renderer-user-action-trace.md:6`、`:21`）。所以"renderer 点了一下 → main → provider"这条链路没有统一的 traceparent；两端各自成 Trace。

TTFT 通道是例外，它要跨进程算阶段，因此设计成"Renderer 是一次发送观测的唯一 owner，CLI 只记录有界、无正文的阶段事实，Main 只验证并批量导出已完成的事实"（`docs/monitoring/ttft-stage-telemetry.md:274`）。启用决策随命令下发并冻结在命令的可选 `ttft` 上下文里，避免 renderer 与 CLI 各自随机采样产生碎片（同文件 `:168`）。

链路标识的做法：一次发送有一个稳定的 `observationId`，发送前准备阶段就建立，并向下关联 `commandId/inputId/queryId/turnId/productTurnId/logicalCallId/requestId`（`ttft-stage-telemetry.md:22`、`:166`）。Span 生成时直接 `traceId = observationId.replaceAll("-","")`，`rootId = traceId.slice(0,16)`（`localTtftSpans.ts:12-13`），查询文档也确认"`observation_id` 去连字符后的值就是 trace ID"（`local-ttft-queries.md:51`）。这是**确定性派生**，不依赖上下文注入，代价是同一条链路在 OTel 语义上不是父子关系，而是同一个 traceId 下的多个 Span。

### 2.2 日志：分级、落盘、脱敏、诊断包

Desktop main 的 logger 只有四个级别 `debug|info|warn|error`（`packages/desktop/src/main/logger.ts:31`），行格式固定为 `[时间戳] [级别] [pid:N] [来源] 消息`（`:98`）。`debug` 只在非 production 落盘，理由写在注释里："高频 browser/CDP 等协议细节只在本地开发记录，避免生产日志量与命令流同数量级"（`:146-150`）。renderer 的日志通过 IPC 转入同一文件，来源标成 `renderer`（`:157`），也就是 main 是日志写入的唯一落点。

日志目录有两条分支：E2E 测试态读 `ZCODE_E2E_RUNTIME_LOG_DIR`（按 worker 隔离），生产态是 `<appConfigDir>/logs`（`logger.ts:8-15`）。启动时同步跑一次保留期清理，失败只 warn 不阻断（`:21-29`）。另外有专用分流的 `web-remote-control-relay` 日志，落到 `logs/web-remote-control/`，注释写明原因是"远控 relay trace 与主日志混放时，目录内文件会快速增多，人工排查不直观"（`:127-131`）。

CLI 侧走 `@zcode/contracts` 的 `Logger` 接口，`LogEntry` 除了时间/级别/消息，还带 `traceId/sessionId/turnId/spanId/parentSpanId/toolCallId/durationMs/status` 和结构化 `error`（`apps/zcode-cli/packages/contracts/src/logging/logger.ts:31-45`）。默认落盘目录 `~/.zcode/cli/log`（`adapters/src/logging/index.ts:252`），目录可用 `ZCODE_LOG_DIR` 覆盖、级别用 `minLevel`/环境变量、控制台输出由 `ZCODE_LOG_CONSOLE=1` 打开（同文件 `:201-217`）。脱敏发生在序列化阶段：`DefaultLogRedactor` 用键名正则 `/(?:api[-_]?key|authorization|cookie|credential|password|secret|token)/i` 命中就整值替换成 `[Redacted]`，同时有深度上限和循环引用保护（`serialize.ts:15-17`、`:42`）。

诊断包（用户可导出的排障包）在 `packages/desktop/src/main/exportLogs.ts`：用 `yazl` 打 zip（`:19`），把 desktop main 日志、`~/.zcode/cli` 下的 CLI 日志、内存诊断目录、CUA Helper 诊断文件一起收进来（`:34-53`）。同一模块里还有一段"从日志文本里重新解析敏感值"的逻辑（`:274-342`），说明脱敏不是只靠写入时黑名单，导出时还会二次处理。

TTFT 自己有一条旁路：消息里含 `[ttft] ` 标记的日志不进同步 `appendFileSync`，而是进异步队列，注释写明原因是"TTFT 会经过 renderer IPC 和 host relay；只分流专用标记，避免观测同步写盘拖慢被测链路"（`logger.ts:101-105`）；队列溢出时会补写一条 `ttft.log.dropped`（`:40-46`）。

### 2.3 指标：埋点 → 分桶 → 跨进程校准 → 查询

**埋点位置**（三处，缺一不可）：

| 环节 | 文件 | 做什么 |
| --- | --- | --- |
| Renderer 记录 | `packages/ui/src/v4/telemetry/local-ttft/localTtftRecord.ts` | 组装一条 `LocalTtftRecord`，算 `intervals`、判 `quality`（`:43`、`:133`） |
| Main 导出 | `packages/desktop/src/main/localTtftExporter.ts` | 去重、算标签、把区间喂给 10 个 Histogram（`:81-105`、`:150/161/180/198`） |
| CLI 补阶段 | `apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/local-ttft/recorder.ts` | 记 CLI 侧的 stage/detail 区间（`:93-99`、`:249`） |

**分桶**：`LOCAL_TTFT_BUCKETS_MS = [1,5,10,20,50,100,200,500,1000,2000,5000,10000,30000,60000,300000]`（`contract.ts:11-12`），文档里补了 `+Inf`（`local-ttft-queries.md:45`）。用 OTel View 按 instrument 名前缀 `zcode.local_ttft.*` 强制 `EXPLICIT_BUCKET_HISTOGRAM` 并设 `aggregationCardinalityLimit: 256`（`localTtftExporter.ts:63-77`），所以分桶不是各 instrument 自己声明，而是导出层统一施加。阈值取 1ms 到 5 分钟这种跨四个数量级的分布，是为了同一套桶既能看正常首字（几百毫秒）也能看卡死的样本（几十秒）。

**标签**：主样本标签是 `provider/model/quality/visibility/send_mode/app_version/os`，stage Histogram 再加固定 `stage`。provider/model 组合每个 exporter 最多保留 16 组，其余归 `other`（`localTtftExporter.ts:123-133`；文档 `local-ttft-queries.md:13`）。关联 ID、requestId、工作区、路径、用户一律不进指标标签，只进 Trace——理由是高基数会炸时序库（`local-ttft-queries.md:131`）。

**跨进程时钟校准**（四个步骤）：

1. Renderer 侧发现当前 workspace 没有校准样本、或样本超过 60 秒，就发起探测（`localTtftObserver.ts:125-127`）。
2. 探测复用已有的 command query RPC，带上 `clock: true` 和一个 `sessionId: null` 的假命令（`packages/ui/src/v4/agentConversationTransport.ts:112-118`）；协议层强制校验"clock 探测不能查会话命令"（`packages/shared/src/zcode-protocol-v4/command.ts:596`）。
3. CLI 返回自己收发这一帧的单调 epoch 时间，renderer 用 `calibrateLocalTtftClock(start, end, clock)` 算 offset/error，并在 error ≤10ms 时接受（`contract.ts:65-82`）。
4. 同一时刻只有一个在途探测（`agentConversationTransport.ts:106-109`），避免握手风暴。

质量三态的定义很克制：`clock_invalid` 只表示检测到时钟异常（负区间、休眠暂停、墙钟漂移超界），`missing` 只表示校准缺失/过期导致跨进程阶段缺段（`local-ttft-queries.md:13`）。CLI 侧的漂移检测是独立每秒采样：暂停超过 5 秒、耗时倒流、或墙钟与单调钟的累计差超过 100ms 就标不可靠（`apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/local-ttft-clock.ts:1-3`、`:16-18`）。renderer 侧还有一条"阶段跨度超过 5 秒未收口就标 clockInvalid"的兜底（`localTtftObserver.ts:331-335`）。

**谁能读、怎么查**：仓库内没有查询这些 histogram 的脚本（`scripts/` 下搜 `local_ttft` 零命中，只有架构快照里出现过字样）。查询入口全是文档 + 模板：PromQL 用 `histogram_quantile(0.50, sum by (le) (sum_over_time(zcode_local_ttft_duration_bucket{quality="complete"}[5m])))`，P95 就是把 0.50 换 0.95；阶段分位数加 `by (le,stage)`（`local-ttft-queries.md:22-26`、`:43`）。口径上有个坑被文档专门点出：exporter 输出的是 DELTA Histogram，ARMS 存的是每次上报的区间值，所以要 `sum_over_time` 而不是 `rate/increase`（同文件 `:33`）。

本地不接 ARMS 也能读：`packages/desktop/scripts/ttft-otlp-receiver.mjs` 起一个 loopback 随机端口的 OTLP 接收器，用 `@opentelemetry/otlp-transformer` 解 protobuf，暴露 `GET /records` 和 `POST /reset`（`:1-22`）；E2E 用例通过 `ttft-otlp-fixture.ts` 自动拉起它，把 `OTEL_EXPORTER_OTLP_*_ENDPOINT` 全指过来（`ttft-otlp-fixture.ts:8-14`、`:33-38`）。有了这个，"指标对不对"就能被机器断言——`conversation-session-ttft-stages.test.ts:162-164` 直接断言导出的 `explicitBounds` 等于那 15 个桶边界，`:161` 断言总 count 为 1，`:168` 反向断言高基数键**不**出现在 dataPoint 标签里。

### 2.4 E2E 产物与失败归因

一次运行写到 `packages/desktop/.e2e-artifacts/<run-id>/`，核心产物与写方：

| 产物 | 内容 | 写入位置 |
| --- | --- | --- |
| `test-results.ndjson` | 逐 case 标题、状态、耗时、错误摘要 | `e2e-reporting.ts:210`、`:413` |
| `lifecycle-events.ndjson` | prepare/worker/session/hook/complete 耗时，失败事件带 `status=failed` + 错误摘要 | `:211`、`:433-438` |
| `workers.ndjson` | 完成环境登记的 cid/spec | `:336` |
| `perf/process-samples-*.ndjson` | `app.getAppMetrics()` 采的 main/renderer/GPU/utility CPU 与内存，按 worker 分文件 | `:237`、`:274` |
| `summary.json` / `summary.md` | 机器可读 / 人可读汇总 | `:213-214`、`:475-476` |

`summary.json` 由 `writeE2ESummary` 汇总生成（`e2e-reporting-summary.ts:571`），它回读所有 NDJSON：测试结果 `:502`、lifecycle `:203`、`process-samples-*` 用 glob 收 `:117`、最终 files 清单里给出各路径 `:537-542`。文档对这个分层有一句话概括："`summary.json` 和 `summary.md` 仍是整次运行的主报告"（`docs/testing/e2e-failure-artifact-report-upload.md:31`），其余都是 best-effort。

失败证据是另一套开关：`ZCODE_E2E_FAILURE_ARTIFACTS=1` 才采失败 case 的日志与视频，默认 `pnpm test:e2e` 不产生，理由是"避免日常回归增加磁盘与 CPU 开销"（同文件 `:7`）。落盘结构是 `failures/<worker-id>/<case-id>/attempt-<retry>/`，里面有 `case.json`、`logs/index.json`、`logs/...`、`video.webm`；`case.json` 记完整标题和视频相对路径，上传器只认 `version: 1` 且 `result.passed: false` 的清单（`:15-26`）。日志按 `beforeTest` 记 byte offset、失败时只拷新增字节（`:27`），这条设计依赖"一个 worker 内 Mocha case 串行"这个前提，文档也明说若将来并发就必须改成结构化 `caseId` 上下文（`:64`）。

**失败归因**是这样算的：CI 最后一步跑 `scripts/ci/report-e2e-ci-result.mjs`，它既是报告器又是 summary 门禁——读 `summary.json`，按 `ZCODE_E2E_SPEC` 展开期望 spec 校验覆盖，WDIO 为 0 但 summary 缺失或覆盖不符就退出 1（`docs/testing/conversation-session-automatic-e2e-ci.md:251`）。它有一步专门做"相同错误汇总：同一首行错误出现 ≥2 次时合并计数，用来看共同根因"（`:246`）。hook 失败在 summary 里没有记录，所以报告脚本会从 WDIO spec reporter 输出里按 worker 提取失败标题和错误首行，再按 spec 合并（`:255`）。归因前提写得很直白："一个 worker（cid）只跑一个 spec"，同一 cid 出现多个 `» spec` 时报告不归因、按"日志里没有定位到"处理（`:255`）。

### 2.5 AI 辅助分析、修复、验证

**skill 层**：`.agents/skills/` 下有 10 个 skill 目录，其中 6 个带 `disable-model-invocation: true`（`ai-elements`、`dep-refs`、`dogfood`、`e2e-case-lifecycle`、`react-best-practices`、`zcode-large-task-fixture`），意思是只能被用户显式调用、模型不能自行触发。与本单元直接相关的是 `e2e-case-lifecycle`：它规定了"矩阵行只能在引用了一次实际通过运行的产物（例如 `packages/desktop/.e2e-artifacts/desktop-e2e-<run-id>`）时才能标 `covered`"，并且"新断言没跑过不算数，若被前置步骤或已知基线失败挡住，就保持 `partial`/`failing` 并写 `blocked by <baseline id or symptom>`"（`.agents/skills/e2e-case-lifecycle/SKILL.md:38`）。

这个 skill 把"读失败产物"变成可执行流程：人工评审用例跑 `ZCODE_E2E_MANUAL_REVIEW=1 ... test:e2e --spec ...` 产出证据（`:51`）；要视频证据时用 `startElectronWindowRecording`（`:58-64`）；转正先 dry run 再 `--apply`（`:71-78`）；`--apply` 把 spec/fixture/manifest/matrix 的写入当成一个文件系统事务，跑 `pnpm audit:conversation-session-coverage`，审计失败就整体回滚并非零退出（`:82-87`）。这是"AI 修复后必须自证"的机制化——不是靠 agent 自觉，而是靠事务 + 审计脚本。

`dogfood` skill 是另一个方向：系统化探索 Web 应用找 bug，产出带截图/录像/复现步骤的结构化报告，"so findings can be handed directly to the responsible teams"（`.agents/skills/dogfood/SKILL.md:3`）。

**文档层（结论怎么落盘）**：`docs/issues/e2e-promotion/` 下是"批量 E2E 转正期间记录"的 bug 台账，单条记录包含规格编号、复现、根因、代码位置、回归用例路径、证据 run-id，例如 `01-project-create-telemetry-source.md:1-12` 写着"根因：`useRootWorkspaceActions.startDraftInWorkspace` 漏传 `createSource`"、"回归：[create-telemetry](...pending/conversation-session-create-telemetry.test.ts)。保留失败断言"、"证据：`packages/desktop/.e2e-artifacts/pending-promotion-resume-3-...`"。这条链路是**失败 → 根因 → pending 用例保留失败断言 → 修好后回放转正**，AI 在这个环里做的是"读证据写台账"和"修代码"，但台账格式是人定的。

`docs/superpowers/plans/` 是另一类：AI 可执行的实现计划，文件头就写"For agentic workers: REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking."（`docs/superpowers/plans/2026-06-25-input-lag-telemetry.md:3`）。计划里连"埋点失败只 warn、绝不阻断输入主流程"这类约束都写进 Global Constraints（同文件 `:11-16`）。也就是说 ZCode 把 SPEC/plan 写成了 agent 可吃的格式。

`docs/analysis/` 是根因分析的落盘处，`fix-handoff-v4.md:1-4` 的写法是"交接自 staging 会话…本 worktree 已完成第一阶段根因分析…你是实施者。评审方已完成三轮对抗评审"，说明这里的分工是**分析、实施、评审由不同 agent/人分头做**。

**`apps/zcode-cli/tools/provider-regression/` 是什么**：一个独立开发工具，按 Provider/Model/Case 三级上限跑真实供应商调用回归，结果持续保存脱敏快照，`outputDir` 下每轮建独立 `runId` 目录（`CONTRACT.md:1-3`）。它确实是"AI 可读的中间层"，但**只到一半**：执行时写 JSON 快照，结束后有 Markdown 摘要，HTML 由独立脚本把任意完整 JSON 快照离线转出来（`docs/builtin-provider-maintenance/regression-testing.md:90`），`report-cli.ts:4` 的用法就是 `--input <report.json> --output <report.html>`。JSON 是权威，HTML 是渲染。不过它测的是"内置供应商的模型调用能力对不对"，不是"读日志定位产品 bug"，两者不要混。

**CI 侧 AI 分析**：没找到。`scripts/` 下搜 `claude|gpt|openai|auto-fix|ai-review|agent` 只命中三条无关结果（一条是 `audit-zcode-agent-remnants.mjs:9` 的关键词黑名单，把 `claude|codex|gemini|opencode` 当残留品牌词检查）。`mark-mr-draft-on-e2e-failure.mjs` 是纯机械规则（E2E 失败就把 MR 标题加 `Draft:`，`automatic-e2e-ci.md:62`），不涉及模型。

## 3 证据表

| # | 事实（一句话） | 证据（路径:行号） |
| --- | --- | --- |
| 1 | CLI Agent Trace 已从 monitoring 目录独立到 docs/trace，两套文档不得互相重定义口径 | `docs/monitoring/README.md:3-5`、`:38-40` |
| 2 | 文档分核心规范 + 专题参考两层，字段字典必须随代码同步维护 | `docs/trace/README.md:3-5`、`:9-14`、`:40-43` |
| 3 | 主 Agent Turn 拓扑固定为 agent_turn→agent_step→model_call→model_attempt | `docs/trace/cli-agent-telemetry.md:35` |
| 4 | 逻辑成功率看 model_call、Provider 与 TTFT 看 model_attempt，两层分开统计 | `docs/trace/cli-agent-telemetry.md:56-58` |
| 5 | 建 Span 的判据是"一个独立生命周期"，瞬时里程碑用 Event、跨请求聚合用 Metric | `docs/trace/cli-agent-telemetry.md:109-121` |
| 6 | Trace 不写本地日志、不走 RUM，本地日志只承载生命周期与可导出排障信息 | `docs/trace/cli-agent-telemetry.md:74-76` |
| 7 | Renderer 的 ui_action Trace 只增一个 Span，Host/CLI/RPC 零改动、不接收 Trace Context | `docs/trace/desktop-renderer-user-action-trace.md:6`、`:21` |
| 8 | Renderer 是一次发送观测的唯一 owner，CLI 只记有界无正文阶段，Main 只验证与批量导出 | `docs/monitoring/ttft-stage-telemetry.md:274` |
| 9 | 观测上下文与启用决策必须跨进程一致传播，不能让两端各自随机采样 | `docs/monitoring/ttft-stage-telemetry.md:168` |
| 10 | 一次发送有稳定 observationId，向下关联 command/input/query/turn/logicalCall/request 七个 ID | `docs/monitoring/ttft-stage-telemetry.md:22`、`:166` |
| 11 | traceId 由 observationId 去连字符确定性派生，rootId 取前 16 位 | `packages/desktop/src/main/localTtftSpans.ts:12-13` |
| 12 | 查询文档确认 observation_id 去连字符等于 traceID，根 span 与子 span 用同一 Renderer 单调时钟 | `docs/monitoring/local-ttft-queries.md:51` |
| 13 | 三个主 Histogram 是毫秒 Histogram、DELTA temporality，默认看板只选 quality=complete | `docs/monitoring/local-ttft-queries.md:13` |
| 14 | 桶边界 1/5/10/20/50/100/200/500/1000/2000/5000/10000/30000/60000/300000 加 +Inf | `docs/monitoring/local-ttft-queries.md:45` |
| 15 | 桶边界常量在 shared 包里，15 个值 | `packages/shared/src/local-ttft/contract.ts:11-12` |
| 16 | 导出层用 View 强制 EXPLICIT_BUCKET_HISTOGRAM，单 instrument 聚合基数上限 256 | `packages/desktop/src/main/localTtftExporter.ts:63-77` |
| 17 | 10 个 Histogram + 2 个 Counter 的 instrument 名与单位在这里定义 | `packages/desktop/src/main/localTtftExporter.ts:81-105` |
| 18 | 落样有三道闸：只有 success、timingReliable、sendMode≠guided 的 first_output 才进 duration | `packages/desktop/src/main/localTtftExporter.ts:144-155` |
| 19 | provider/model 最多留 16 组，超出的打 other；quality/visibility/send_mode/os 一起进标签 | `packages/desktop/src/main/localTtftExporter.ts:123-133` |
| 20 | 时钟校准公式 offset=(start+end-receivedAt-sentAt)/2、error=往返净值/2，超 10ms 直接返回 null | `packages/shared/src/local-ttft/contract.ts:65-82` |
| 21 | 误差上限与有效期的常量是 10ms / 60000ms | `packages/shared/src/local-ttft/contract.ts:42-43` |
| 22 | 校准靠已有 command query RPC 带 clock:true，用 sessionId:null 的假命令且不等待结果就发送 | `packages/ui/src/v4/agentConversationTransport.ts:110-119` |
| 23 | 协议层硬约束 clock 探测不能查会话命令 | `packages/shared/src/zcode-protocol-v4/command.ts:592-597` |
| 24 | 校准过期或无样本才探测，且同一时刻只允许一个在途探测 | `packages/ui/src/v4/telemetry/local-ttft/localTtftObserver.ts:125-127`、`agentConversationTransport.ts:106-109` |
| 25 | quality 三态语义：clock_invalid 只标时钟异常，校准缺失只记 missing | `docs/monitoring/local-ttft-queries.md:13` |
| 26 | CLI 侧漂移检测每秒采样，暂停>5s、倒流、墙钟与单调钟差>100ms 判不可靠 | `apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/local-ttft-clock.ts:1-3`、`:16-18` |
| 27 | renderer 侧把"墙钟与单调钟累计差>100ms"与"5 秒未收口"标成 clockInvalid | `packages/ui/src/v4/telemetry/local-ttft/localTtftRecord.ts:51`、`localTtftObserver.ts:331-335` |
| 28 | DELTA Histogram 在 ARMS 里必须用 sum_over_time，不能当累计 Counter 做 rate | `docs/monitoring/local-ttft-queries.md:33` |
| 29 | P50/P95 的 PromQL 模板与"分位数图必须配同窗口 count"的要求 | `docs/monitoring/local-ttft-queries.md:22-26`、`:99` |
| 30 | 容量估算：10 Histogram + 2 Counter、15 桶，约 46592 条序列/同资源组 | `docs/monitoring/local-ttft-queries.md:131` |
| 31 | 本地不接平台也能读指标：仓库自带 OTLP 接收器，解 protobuf 后暴露 /records | `packages/desktop/scripts/ttft-otlp-receiver.mjs:1-22` |
| 32 | E2E 自动拉起隔离 OTLP 接收器并把三个 signal endpoint 全指过来 | `packages/desktop/test/e2e/helpers/ttft-otlp-fixture.ts:8-14`、`:33-38` |
| 33 | E2E 直接断言导出的 explicitBounds 等于那 15 个桶边界，且高基数键不出现在指标标签 | `packages/desktop/test/e2e/conversation-session/telemetry/conversation-session-ttft-stages.test.ts:161-169` |
| 34 | Desktop main 日志四级、行格式含时间戳/级别/pid/来源 | `packages/desktop/src/main/logger.ts:31`、`:93-100` |
| 35 | debug 级别只在非 production 落盘，理由是生产日志量会与命令流同数量级 | `packages/desktop/src/main/logger.ts:146-150` |
| 36 | renderer 日志经 IPC 转 main 后写同一文件，来源标 renderer | `packages/desktop/src/main/logger.ts:157` |
| 37 | 测试态日志目录按 worker 隔离，生产态是 appConfigDir/logs | `packages/desktop/src/main/logger.ts:8-15` |
| 38 | 启动时跑日志保留期清理，失败只 warn | `packages/desktop/src/main/logger.ts:21-29` |
| 39 | 高频 relay trace 分流到 logs/web-remote-control/ 子目录 | `packages/desktop/src/main/logger.ts:119-139` |
| 40 | [ttft] 标记日志走异步队列，避免同步写盘拖慢被测链路；丢弃时补 ttft.log.dropped | `packages/desktop/src/main/logger.ts:33-50`、`:101-105` |
| 41 | CLI 日志默认落 ~/.zcode/cli/log，可用 ZCODE_LOG_DIR / ZCODE_LOG_CONSOLE 覆盖 | `apps/zcode-cli/packages/adapters/src/logging/index.ts:201-217`、`:252` |
| 42 | CLI LogEntry 带 traceId/sessionId/turnId/spanId/parentSpanId/toolCallId/durationMs/status | `apps/zcode-cli/packages/contracts/src/logging/logger.ts:31-45` |
| 43 | CLI 脱敏按键名黑名单整值替换，带深度上限与循环引用保护 | `apps/zcode-cli/packages/adapters/src/logging/serialize.ts:15-17`、`:42` |
| 44 | 诊断包用 yazl 打 zip，收 desktop 日志 + CLI 日志 + 内存诊断 + CUA Helper 诊断 | `packages/desktop/src/main/exportLogs.ts:19`、`:34-53` |
| 45 | 导出阶段仍会从日志文本里二次解析敏感值 | `packages/desktop/src/main/exportLogs.ts:274-342` |
| 46 | E2E 六件套产物的路径与写入点：test-results/lifecycle/workers/process-samples/summary | `packages/desktop/test/e2e/reporting/e2e-reporting.ts:210-214`、`:237`、`:336`、`:413`、`:433-438` |
| 47 | summary 由 writeE2ESummary 汇总，回读 tests/lifecycle/process-samples 并给 files 清单 | `packages/desktop/test/e2e/reporting/e2e-reporting-summary.ts:117`、`:202-203`、`:502`、`:537-542`、`:571` |
| 48 | 产物内容定义：test-results 逐 case、workers 是环境登记、lifecycle 记耗时失败带 status=failed、perf 走 getAppMetrics | `docs/testing/desktop-e2e-reporting.md:33-45` |
| 49 | viewer 的边界是"读 summary.json 渲染视图"，不直接读 WDIO runtime 或业务代码 | `docs/testing/desktop-e2e-reporting.md:52` |
| 50 | 起 viewer 的命令是 pnpm dev:e2e-report，summary.md/json 里带 viewerUrl | `docs/testing/desktop-e2e-reporting.md:57`、`:60-63` |
| 51 | 失败产物默认关闭，需 ZCODE_E2E_FAILURE_ARTIFACTS=1；CI job 必须在 job variables 里显式设 | `docs/testing/e2e-failure-artifact-report-upload.md:7` |
| 52 | 失败产物结构含 case.json/logs/video.webm，上传器只读 version:1 且 passed:false | `docs/testing/e2e-failure-artifact-report-upload.md:15-26` |
| 53 | 上传分两步：先 multipart 传 summary 拿 report_id，再按失败 case 标题逐个补传视频 | `docs/testing/e2e-failure-artifact-report-upload.md:35-38` |
| 54 | 报告上传失败只记 warning，不得改变 CI job 状态 | `docs/testing/e2e-failure-artifact-report-upload.md:54` |
| 55 | 报告脚本同时是 summary 门禁，覆盖不符或 summary 缺失退出 1 | `docs/testing/conversation-session-automatic-e2e-ci.md:251` |
| 56 | 报告脚本做"相同首行错误出现 ≥2 次合并计数"的共同根因汇总 | `docs/testing/conversation-session-automatic-e2e-ci.md:246` |
| 57 | 失败归因前提是一个 worker 只跑一个 spec，多 spec 时不归因 | `docs/testing/conversation-session-automatic-e2e-ci.md:255` |
| 58 | e2e-case-lifecycle 标 covered 必须引用实际通过的 run-id 产物，新断言没跑过不算 | `.agents/skills/e2e-case-lifecycle/SKILL.md:38` |
| 59 | skill 明确要求只能用户显式调用，模型不能自行触发 | `.agents/skills/e2e-case-lifecycle/SKILL.md:4`；`.agents/skills/dogfood/SKILL.md:5` |
| 60 | 转正 --apply 是文件系统事务，审计失败整体回滚并非零退出 | `.agents/skills/e2e-case-lifecycle/SKILL.md:82-87` |
| 61 | dogfood 产出带截图/录像/复现步骤的结构化报告，可直接交给责任团队 | `.agents/skills/dogfood/SKILL.md:3` |
| 62 | docs/issues 台账单条含规格、复现、根因、代码位置、回归用例、证据 run-id | `docs/issues/e2e-promotion/01-project-create-telemetry-source.md:1-12` |
| 63 | superpowers 计划文件头要求 agent 用子代理搬计划逐项执行，并带 checkbox | `docs/superpowers/plans/2026-06-25-input-lag-telemetry.md:3` |
| 64 | 计划把"埋点上报失败只 warn、绝不阻断主流程"写成 Global Constraint | `docs/superpowers/plans/2026-06-25-input-lag-telemetry.md:11-16` |
| 65 | provider-regression 是独立工具，按 Provider/Model/Case 三级上限跑真实调用并存脱敏快照 | `apps/zcode-cli/tools/provider-regression/CONTRACT.md:1-3` |
| 66 | provider-regression 报告先存 JSON，HTML 由独立脚本读 JSON 转出 | `docs/builtin-provider-maintenance/regression-testing.md:90`；`apps/zcode-cli/tools/provider-regression/src/report-cli.ts:4` |
| 67 | scripts/ 下没有任何 AI 分析脚本，唯一命中是品牌词残留检查 | `scripts/audit-zcode-agent-remnants.mjs:9` |
| 68 | MR 失败自动加 Draft 是机械规则，不含模型判断 | `docs/testing/conversation-session-automatic-e2e-ci.md:62` |
| 69 | AGENTS.md 只用文字规定日志分级与"不写凭据"，没有对应门禁 | `AGENTS.md:79-86` |
| 70 | 推送前强制跑 verify:pre-push（工作区/lint/文档陈词/schema/架构/受影响工程测试） | `.husky/pre-push:16`、`package.json:34` |
| 71 | 转正覆盖审计是根脚本里的强制入口 | `package.json:25` |
| 72 | 仓库内没有 .gitlab-ci.yml 与 scripts/ci/，CI 定义不在本 checkout | `git ls-files` 仅匹配到 `.husky/pre-push`（本次实测） |
| 73 | 三条通道的 service.name：TTFT 写死在代码里，另两条只在文档 | `packages/desktop/src/main/localTtftExporter.ts:39`（`zcode-local-ttft`）；`docs/trace/cli-agent-telemetry.md:426`（`zcode-cli-agent`）、`docs/trace/desktop-renderer-user-action-trace.md:88`（`zcode-desktop-renderer`） |
| 74 | Desktop main 日志默认写 `~/.zcode/v2/logs/YYYY-MM-DD.log` | `packages/desktop/src/main/logger.ts:142`（注释原文） |

## 4 强制 vs 嘱咐

**强制（脚本/钩子/门禁，每次必跑或必然阻断）**

- 推送前：`.husky/pre-push:16` 调 `pnpm run verify:pre-push`，后者串了工作区检查、`check:e2e-remote-targets`、lint、`docs:stale-phrases:check`、`db:schema:check`、架构测试、`architecture:check --changed`、`test:engineering:affected --scope push`（`package.json:34`）。这里面**没有任何一条**检查日志或 E2E 产物。
- 覆盖审计：`pnpm audit:conversation-session-coverage`（`package.json:25`）由转正事务强制调用，审计不过就回滚（`.agents/skills/e2e-case-lifecycle/SKILL.md:82-87`）。这是"结论必须可验证"落成机器门禁的唯一一处。
- E2E summary 校验：CI 结果报告脚本读 `summary.json` 并校验 spec 覆盖，不符就退出 1（`docs/testing/conversation-session-automatic-e2e-ci.md:251`）。
- 失败产物采集与上传：CI job 必须在自己的 `variables` 里显式设 `ZCODE_E2E_FAILURE_ARTIFACTS="1"`，不能靠项目级外部变量（`docs/testing/e2e-failure-artifact-report-upload.md:7`）——写成了硬要求，但因为产物只是 best-effort，"采集失败"不会阻断 job。
- 注意：以上"CI 侧"的强制项全部来自文档描述。`.gitlab-ci.yml` 与 `scripts/ci/*` 不在这个 checkout，我无法核对它们确实存在。

**嘱咐（文档/提示词/约定，模型可能不照做）**

- `AGENTS.md:79-86` 的日志分级：UI 用 `packages/ui/src/logger.ts`、服务用 `createServiceLogger`、debug 只放高频诊断、不在日志写凭据。没有脚本检查这些。
- `docs/trace/README.md:43-46` 的文档维护规则："新增或修改 Span/Attribute/Event/Metric 必须更新对应专题参考"。全靠人记。
- 第 2.5 节的所有 skill 行为：`covered` 要引用 run-id、转正前先 dry run、失败视频用 Electron 内录而不是系统录屏——都是 skill 写的流程，触发靠人。
- `docs/monitoring/local-ttft-queries.md` 的查询纪律（不能把区间值当累计 Counter、分位数图必须配 count、不得相加 P95）：纯嘱托，没有查询器来强制。

## 5 B 层：agent 在 ZCode 仓库里开发时能用的排障手段

按"从便宜到贵"排：

1. **读本地日志**。Desktop 现场的日志在 `~/.zcode/v2/logs/YYYY-MM-DD.log`（`logger.ts:142`），CLI 在 `~/.zcode/cli/log`（`index.ts:252`），CLI 是 JSONL 带业务 ID，`grep '"sessionId":"sess_..."'` 就能串起一条会话。E2E 态日志按 worker 落在 `.e2e-artifacts/<run-id>/runtime-logs/<worker-id>/{desktop,agent}/`（`e2e-failure-artifact-report-upload.md:17`），不用猜是哪一次。
2. **读 E2E NDJSON**。`test-results.ndjson` 一行一个 case，`lifecycle-events.ndjson` 一行一个阶段，`perf/process-samples-*.ndjson` 一行一次采样。这三份都是 append-only 的扁平结构，`jq -c 'select(.status=="failed")'` 就能筛。`summary.json` 里已经把 tests/lifecycle/processSamplesGlob 的路径都列出来（`e2e-reporting-summary.ts:537-542`），agent 不用记目录约定。
3. **起 viewer 看汇总**。`pnpm dev:e2e-report`（`package.json:13`）起 `packages/e2e-report` 的 Vite 应用，用 `summary.md` 里的 `viewerUrl` 打开。viewer 只读 `summary.json`，不碰 runtime（`desktop-e2e-reporting.md:52`），所以这是最安全的一种读法——不会因为打开报告而扰动被测对象。
4. **用隔离 OTLP 接收器验指标**。设 `ZCODE_LOCAL_TTFT_ENABLED=1` 并把三个 `OTEL_EXPORTER_OTLP_*_ENDPOINT` 指向本地 `ttft-otlp-receiver.mjs`，然后 `GET /records` 看原始 OTLP。这条路不需要 ARMS 权限，且能验到桶边界和数据点标签（`conversation-session-ttft-stages.test.ts:161-169` 就是这么做的）。
5. **查 ARMS/Grafana**。需要平台权限：北京租户的 ARMS 能查 `zcode-cli-agent` / `zcode-desktop-renderer` / `zcode-local-ttft` 三套数据；P50/P95 用文档里的 PromQL（`local-ttft-queries.md:22-26`），或者导入 `docs/monitoring/dashboards/local-ttft.json`。这一步是唯一出不了本机的环节。
6. **按 skill 走流程**。要动 E2E 就调 `e2e-case-lifecycle`（先读 case catalog、覆盖矩阵、workflow），要发现 bug 就调 `dogfood`，要先想清楚改动影响面就调 `feature-boundary-planner`。这三个都是 `disable-model-invocation`，必须用户点名。

哪些是强制的：第 4 条里的 E2E 断言不是由 CI 强制跑——用例存在与否由文档与台账约定，CI job 为 `allow_failure`，不阻断合并，只有显式跑 E2E 时它才生效；第 1、2、3 条全靠 agent 自己想起来。哪些是嘱咐：日志分级、NDJSON 字段语义、skill 流程——都写在文档里，没有一条脚本会拦住不照做的人。

## 6 对比提示：给 numa 的输入

**判断：这套体系是"给 agent 读的数据源"，不是"给人看的仪表盘"。但它缺最后一公里。** 依据四条：

1. **数据格式是机器优先的**。NDJSON 一行一事件、字段扁平、append-only（`e2e-reporting.ts:413`、`:433-438`）；`summary.json` 只是 NDJSON 的索引（`e2e-reporting-summary.ts:537-542`）；连 Trae/Metric 都刻意把高基数信息赶进 Trace、把指标标签压到低基数（`local-ttft-queries.md:131`），这是给程序聚合的取舍，不是给眼睛看的。
2. **有专门写给 agent 的读取规范**。`docs/monitoring/local-ttft-trace-reading.md` 整篇在教"怎么读一条 TTFT Trace"：先滤掉 `checkpoint`/`start`/`.started`，`.started` 的 duration=0 表示"没收到结束边界"而不是零耗时（`:27`、`:33`），六阶段按真实时间排序（`:35`），`missing_stages` 里缺的项"不等于该阶段耗时为 0"（`:86`），只有 start 没有根 span 是"未收口"不是失败（`:103`）。这种"常见误读清单"（`:109-111`）是写给会推理的读者的，不是写给报表用户的。
3. **有把覆盖判定钉在产物上的规则**。`e2e-case-lifecycle` 不允许"新断言没跑过算 covered"，必须引用 `.e2e-artifacts/<run-id>`（`SKILL.md:38`）。这把"结论"和"可机读证据"绑死，是数据源思维的典型特征。
4. **但没有自动化消费方**。仓库里搜不到任何脚本读 `local_ttft`（只有架构快照里出现过字样）；没有脚本读 NDJSON 做归因，CI 那一步只做"同一首行错误计数"（`automatic-e2e-ci.md:246`）；没有 CI 侧 AI 分析脚本（证据 67、68）。也就是说"agent 读"这件事发生在 ZCode 仓库之外的会话里，靠 skill 文档把人/agent 引到正确路径。

**可以抄的三点**：

- **"关联 ID 确定性派生 traceId"**（`localTtftSpans.ts:12`）。跨进程不传上下文也能串同一条链路，代价小、可重放；对 numa 这种 renderer/内核/桌面三进程的结构比强推 traceparent 现实得多。
- **"质量三态 + 缺失不填零"**（`local-ttft-queries.md:13`、`:45`）。`complete/missing/clock_invalid` 三态让"没采到"和"采到 0"在数据层就可区分，查询侧只能按要求过滤，不能悄悄把缺段算进分位数。numa 的性能数据如果也有跨进程，这条直接能用。
- **"指标正确性靠 E2E 断言桶边界"**（`conversation-session-ttft-stages.test.ts:162-169`）。埋点最容易腐烂的地方是"没人验证它真在报"，ZCode 用解真实 OTLP 的用例把桶、count、标签黑名单都钉住，这份用例本身就是回归资产。

**不该照抄的一点**：`traceId` 与 OTel 语义脱钩（父子关系丢失），换来的是查询要走"同 traceId 多 root"的模式；`local-ttft-trace-reading.md:103` 的"未收口"判定就是这种设计的副产物。numa 若已有规范的上下文传播，没必要放弃。

## 7 查不到 / 未确认

1. **CI 流水线定义不在本 checkout**：`git ls-files` 只匹配到 `.husky/pre-push`，没有 `.gitlab-ci.yml`、没有 `.github/`、没有 `scripts/ci/`。第 4 节所有"CI 强制"都只能转述 `docs/testing/*.md` 的描述，无法核对实现。这是"查不到"，不是"没有"。
2. **`scripts/ci/*.mjs` 全部缺失**：`push-e2e-metrics-to-bitable.mjs`、`push-e2e-report-to-feedback.mjs`、`report-e2e-ci-result.mjs`、`validate-e2e-summary-spec-coverage.mjs`、`mark-mr-draft-on-e2e-failure.mjs` 都只在文档里被引用，文件不在仓库内。因此"CI 如何做失败归因"我只能引文档步骤，不能读代码。
3. **ARMS 侧的实际消费方未核验**：仓库里没有 dashboard 查询代码、没有阈值告警定义。`docs/monitoring/local-ttft-queries.md:7` 自己写着"仍未完成：控制台界面瀑布目视确认、打包版编译注入写入路径、7 天 Trace / 30 天 Metric 保留及实际费用"。指标是否真的被人看过、看了多久，无从判断。
4. **没有端到端耗时数据**：仓库里有单个用例的耗时断言（如 `conversation-session-ttft-stages.test.ts:107` 的 30 秒等待），但没有整条 CI 流水线的墙钟时间记录，所以第 2 节不写耗时量级。
5. **没跑过任何查询**：本单元只读源码，没有连 ARMS，也没有起 `ttft-otlp-receiver.mjs`。所有 PromQL 与桶边界都是从文档和代码抄的，没有真实执行输出。
6. **AI 分析链的"执行者"没定义**：`docs/issues/e2e-promotion/*` 记录的是"某次批量 E2E 转正期间"的结果，`docs/superpowers/plans/*` 是写给 agentic worker 的计划，但仓库里没有一份文档规定"谁在什么时候读 `.e2e-artifacts` 并写台账"。可能是人，也可能是 ZCode 之外的 agent 会话；从仓库内容无法判定。
7. **`docs/analysis/` 与 `docs/superpowers/` 的产出是否闭环**：`fix-handoff-v4.md` 写明了"分析→实施→评审"三段分离，但我没有逐篇核对每份分析是否真有对应的回归用例落地。抽查的 `docs/issues/e2e-promotion/01` 有完整回归链接，其余 20+ 篇未逐一核对。
8. **日志脱敏的误报率**：`DefaultLogRedactor` 按键名黑名单，键名叫 `token` 的合法字段（例如 token 计数字段）也会被整值替换。是否有例外放行逻辑，只在 `serialize.ts` 里读了核心 30 行，没有逐行看完序列化的全部分支。
