# DSH · 自动化测试 + 性能基准 + 回归沉淀

仓库：`D:\deepseek-harness\deepseek-harness`，`master` @ e8f7b93a34（0.2.2-rc.2），pnpm monorepo，374 个 `packages/*/*` 包（连 `vendor/*` 的 9 个共 383 个工作区成员，统计时点 `e8f7b93a34`）。

## 1 结论摘要

1. DSH 的测试不是「一个 vitest 配置跑所有」，而是 8 个配置按产物形态切分：单元/覆盖率、真 API e2e、断网期望输出、录制回放快照、基准、Web 浏览器、Web 诊断、Web 压力；其中 `vitest.web.perf.config.ts` 与 `vitest.web-stress.config.ts` 不在任何默认清单里，只能人工触发。
2. 覆盖率门禁是全仓最硬的一条：`perFile: true` 加语句/分支/函数/行四项 100%，阈值本身没有降级开关；唯一放宽方式是写进 `vitest.config.ts` 的 exclude 清单并附上理由注释（`vitest.config.ts:263-418` 那一长串排除项就是这份账）。
3. 仓库级质量检查**不是** `scripts/*-test.mjs` 模式（整个仓库一个都没有），而是 `scripts/verify-*.ts`（`scripts` 根目录 82 个，其中 33 个是 `.spec.ts` 测试、49 个才是门禁脚本；`scripts/**` 递归 85 个）与 `scripts/gen-*.ts --check`（29 个）这类「自校验脚本」，由 `scripts/run-gates.ts` 用一张带依赖关系的门禁图并行调度（`scripts/run-gates.ts:312`）。
4. 本地没有「必须跑全量」的规定，恰恰相反：`docs/development.md:154` 明写 `check:all` "is not an agent instruction"；`AGENTS.md:119` 要求"Never default to the full suite"，CI 独占穷举覆盖率与平台矩阵。
5. 性能基准是**必过的 CI 门禁**（Linux PR 专属 job，限时 20 分钟），阈值公式统一为「参考机毫秒 × CI 时间缩放 2 × 波动余量 1.25」，四条常量都在 `benchmarks/support/calibration.ts:4-6`；环境变量不能覆盖任何预算（`benchmarks/AGENTS.md:13`）。
6. 测试替身分三层：`llm-replay` 用录制会话重建模型调用脚本（零密钥跑真 agent）、`llm-mock-server` 提供 24 种可编排的 HTTP/SSE 故障、`snapshots/` 下 313 个 `snapshot.yml` 场景录像即黄金输出。
7. 回归沉淀走「故障复盘 → 加一条会真的变红的门禁」闭环：4 篇 postmortem 每篇都有 Guardrails 段列出新增测试，`docs/testing.md:40` 把这条写成规则——"introduce the regression, watch red, revert"。

## 2 机制与流程

### 2.1 入口分层：scripts 是唯一真相，Makefile 不管测试

`package.json` 里共 205 条脚本，按后缀分成四族：`test*`（23 条，跑测试）、`check*`（17 条，跑门禁聚合）、`verify-*`（单条自校验）、`gen-*`（生成产物，带 `--check` 变体只比对不写）。`Makefile` 只封装 `build`/`web`/`desktop`/`dev-*` 五个目标，`.PHONY` 里根本没有 test（`Makefile:4`），注释也说"package.json scripts 才是 source of truth"（`Makefile:1-2`）。

触发条件与执行主体：

| 时机 | 主体 | 命令 | 串/并行 |
|---|---|---|---|
| 提交前 | lefthook（强制） | 暂存区 lint、空白符、翻译配对、归档 agent notes、pi-ai 元数据、vendor 清单（6 项） | 串行 |
| 推送前 | lefthook（强制） | `pnpm run typecheck` | 单条 |
| 推送前 | agent 自选（嘱咐） | 按改动面挑最少证据（`dsh-pre-push-checks` skill） | 人工决定 |
| PR | GitHub Actions | 6 条 lane：static / coverage / lint / bench / consumers / node-compat | lane 间并行，lane 内门禁图并行 |
| 本地全量（可选） | 人 | `pnpm run check:all` | 最多同时 8 个门禁 |

`check:all` 的成员是硬编码列表（`scripts/run-gates.ts:352-372`）：runtime closure、cordis config、client domain graph、`test`、approval policy、issue management、duplication、snapshot、expected output、build、build:web、hygiene 全集、doc-sync 全集、module graph。并发上限被压到 8 是因为 doc 类门禁每条都要建完整 `ts.Program`，不封顶会吃爆内存（`scripts/run-gates.ts:203-209`）。

### 2.2 失败怎么报

门禁调度器给每个 gate 记 `status`（passed/failed/skipped）、`durationMs`、逐行 stdout/stderr、`exitCode`、`signal`（`scripts/run-gates.ts:66-79`）。有一条容易被忽略的规则：被共享 abort signal 打断的 gate 即使子进程捕获信号后退出 0，也不能记成 passed（`scripts/run-gates.ts:75-78` 的 `aborted` 字段）。覆盖率失败的诊断专门做了补充：内置阈值只报文件名，仓库自写 CJS reporter 额外打印每个未覆盖语句/分支/函数的精确 `path:line:col`（`vitest.config.ts:12-16`）。

基准测试的失败报告另有一套：每个 worker 子进程失败时带出 exit、signal、timeout、stderr 尾部，临时目录即使失败也清理（`benchmarks/agent-continuation/README.md:21`）。

### 2.3 八个 vitest 配置逐个说清

| 配置 | 测什么 | 怎么跑 | include / exclude 要点 |
|---|---|---|---|
| `vitest.config.ts` | 单元 + 覆盖率门禁 | `pnpm run test` / `test:coverage` | 4 类 glob：`packages/*/*/tests/**`、`apps/*/tests/**`、`scripts/**/*.spec.ts`、`website/tests/**`（:137-142）。按 OS 剔除 POSIX 专属包（bash/sandbox/ssh，:24-43）；拆成 `thread-safe` 与 `process-bound` 两个 project（:212-253） |
| `vitest.e2e.config.ts` | 真 API e2e | `pnpm run test:e2e` | 只收 `*.e2e.ts`，自动 `loadEnvFile('.env')`；无 key 自跳过；`testTimeout 120s`、`retry 2`、`maxWorkers 4`（:45-60） |
| `vitest.expected.config.ts` | 无录制会话的组装期望输出 | `pnpm run test:expected` | 只收 `apps/cli/tests/**/*.expected.e2e.ts`（:12-14） |
| `vitest.snapshot.config.ts` | 录制会话回放 + 快照比对 | `test:snapshot` / `:record` / `:refresh` | 收 `snapshots/**/*.snapshot.ts` 与语料文件；`DSH_SNAPSHOT=replay` 才允许文件级并行，record/refresh 强制串行（:33-41, :66-71） |
| `vitest.bench.config.ts` | 性能门禁 | `pnpm run test:bench` | 收 `benchmarks/**/*.bench.ts` 与 `*.bench.client.ts`；`maxWorkers 2`、`testTimeout 600s`、`disableConsoleIntercept`（:20-28） |
| `vitest.web.config.ts` | Chromium 里的 Web e2e + 快照 | `pnpm run test:web` | 收 `apps/web/tests/**/*.e2e.ts|*.snapshot.ts` 加 inspector 的 browser e2e；`fileParallelism: false`（:26-35） |
| `vitest.web.perf.config.ts` | 手动高基数诊断 | `pnpm run test:web:perf` | 继承 web 配置，加 `--expose-gc`，只收 `*.perf.ts` / `*.perf.client.ts`（:12-16） |
| `vitest.web-stress.config.ts` | 可选浏览器压力 | `pnpm run test:web:stress` | 只收 `apps/web/stress-tests/**/*.stress.ts`，注释明说"no default Vitest config includes `*.stress.ts`"（:5-10） |

另有 `vitest.shared.ts` 提供两个共用件：装饰器预转译插件与 `--no-webstorage` execArgv（`vitest.shared.ts:9-15`）。

### 2.4 覆盖率怎么从"一个进程跑 2700 个文件"变成可执行

per-file 100% 的代价是必须一次性看到全量结果，但单进程跑不完。解法是**分区 + 合并**（`scripts/coverage-partitions.ts:1-4`）：

- 从 `DSH_COVERAGE_PARTITIONS` 读分区数（CI 自托管时设 4），每个分区起一个单 worker 的 Vitest 进程，各自吐一个 coverage blob。
- 分区进程里设 `DSH_COVERAGE_PARTITION_MODE=1`，`vitest.config.ts` 见到它就把 thresholds 与 reporter 双双置空（`vitest.config.ts:423-436`），避免每个分区各自判红。
- 最后跑一次合并，只有合并后的完整清单才执行 per-file 阈值（`coverage-partitions.ts:2-4`）。
- 每个分区还挂两个自定义 reporter：一个把路径规范化成 POSIX 拼写（跨平台 blob 合并要靠它，`coverage-partitions.ts:23-29`），一个记录每个文件的耗时，喂给 CI cache 的 `.coverage-times.json`。

另有一个"重套件豁免"机制，但它是**有成员契约的开关**，不是降标准：`scripts/coverage-exempt.ts:2-11` 写明一个套件只有在其覆盖的所有被度量文件都已被别的套件 100% 覆盖时才能进豁免名单。豁免只去掉 v8 插桩开销，套件本身仍然在旁边的 gate 里以无插桩模式跑一遍，正确性信号不变（`:7-10`）。名单目前 5 条（typert、webworker-runtime、`install-lefthook`、`oxlint-contract`、`change-scope`）。这里有个工程细节值得学：`DSH_COVERAGE_EXEMPT_HEAVY` 必须经环境变量传，因为 CLI 的 `--exclude` 到不了 per-project 的 include 解析（`:22-26`）。

### 2.5 Web 浏览器 lane 也分两段

`test:web:ci` 走 `scripts/run-web-snapshots.ts`，逻辑和基准那套一样：先串行跑 3 个会改工作区或吃浏览器 CPU 的文件（`hmr-live`、`client-plugin-live`、`present-svg`），全部过了才开一个有界并行池跑剩余文件（`scripts/run-web-snapshots.ts:5-31`）。并行度由 `DSH_WEB_SNAPSHOT_WORKERS` 给，非法值直接抛错而不是静默回退（`:11-15`）。

### 2.6 测试替身：三层，用途不重叠

- **`llm-replay`（录制回放）**：从 v3 会话 JSONL 的 embedded Assistant stream 推导出每次模型调用的脚本，按首调用顺序把脚本绑给新的父子会话（`packages/test-support/llm-replay/src/index.ts:1-8`）。它支持三种脚本条目：正常 chunk、带前缀后抛错、以及"卡住等取消"（:67-74）。这是零密钥跑"真 agent + 固定模型输出"的核心。
- **`llm-mock-server`（故障注入）**：一个会说话的 Messages HTTP/SSE 服务器，24 种具名行为（`connection_reset`、`partial_disconnect`、`stall`、`malformed_event`、`rate_limit`、`context_overflow`、`random` 等，`packages/test-support/llm-mock-server/src/index.ts:16-41`），可独立 `pnpm run mock:llm` 起服务让真适配器打过来。
- **`snapshots/`（黄金输出）**：313 个 `snapshot.yml` 场景，`snapshots/` 目录共 1,974 个文件（场景 313 个 + 其余 1,661 个 JSONL/sidecar/驱动/文档），4 个顶层目录按接口分（`session/`、`sdk/`、`acp/`、`web/`），但只有 3 个 driver（`headless.snapshot.ts`、`sdk.snapshot.ts`、`acp.snapshot.ts`）遍历这些场景。

`docs/testing.md:29` 定了替代边界：只 mock 昂贵或不确定的那一端（模型适配器、网络、时钟），下游全部用真的；ACP 的 bridge 测试保留真工具注册表与 JSONL 持久化，只把 `MockAdapter` 当唯一 mock。

### 2.7 基准流水线：两阶段串行 + 报告产物

`pnpm run test:bench` = `build:bench`（构建库 + 编译 worker + 构建 Web）→ `build:web` → `test:bench:built`（`package.json:66`）。CI 走 `check:ci:bench`，内部顺序一样（`scripts/run-ci-bench.ts:12-15`）。

真正跑测试的是 `scripts/run-bench-suite.ts`，它把文件切成两阶段（`scripts/run-bench-suite.ts:10-21`）：

- **first 阶段**：跑"能容忍邻居"的用例，两文件并行（`maxWorkers 2`），把 6 个敏感文件用 `--exclude` 排除。
- **last 阶段**：`--no-file-parallelism --maxWorkers=1` 单独跑那 6 个敏感文件（browser 三件、`session-open`、`agent-continuation`）。

为什么必须分：`session-open` 的端点预算 63 ms / 120 ms，邻居进程一压就跑到 76 / 131 ms；`agent-continuation` 的请求历史预算 297 ms，健康中位数 212 ms，有邻居时 342 ms（`scripts/run-bench-suite.ts:15-20`）。

跑完 `benchmarks/support/scaling-report.ts` 的 globalSetup 生成 `benchmarks/.dsh-report/report.html`，CI 把它作为 `benchmark-report` artifact 上传（`.github/workflows/ci.yml:324-332`）。报告表格列是 端点 / 实测 / CI 预算 / 存储等待占比 / 平均忙碌 CPU 数 / 各机器档位推算值（`benchmarks/support/scaling-report.ts:265`）。

## 3 证据表

| # | 事实（一句话） | 证据（路径:行号） |
|---|---|---|
| 1 | 单元测试的 include 是 4 类 glob，脚本自己的 spec 也在门禁内 | `vitest.config.ts:137` |
| 2 | 覆盖率门禁是 perFile + 四项 100%，无开关 | `vitest.config.ts:419-431` |
| 3 | 覆盖率只度量 `packages/*/*/src`，types/bin/worker 入口排除 | `vitest.config.ts:260-269` |
| 4 | Windows 上按包剔除 bash/sandbox/ssh 等 POSIX 专属测试 | `vitest.config.ts:24-43` |
| 5 | 单元测试拆 thread-safe / process-bound 两个 project | `vitest.config.ts:212-253` |
| 6 | e2e 专用配置：无 key 自跳过、120s 超时、retry 2 | `vitest.e2e.config.ts:45-60` |
| 7 | 快照 lane 只在 replay 模式下并行，record/refresh 强制串行 | `vitest.snapshot.config.ts:66-71` |
| 8 | Web 压力配置明说默认配置不收 `*.stress.ts` | `vitest.web-stress.config.ts:5-10` |
| 9 | 基准配置两文件并行、600s 超时、globalSetup 生成报告 | `vitest.bench.config.ts:18-28` |
| 10 | `check:all` 的成员是 14 项硬编码门禁 | `scripts/run-gates.ts:352-372` |
| 11 | `check:all` 等 doc 类聚合把并发压到 8 | `scripts/run-gates.ts:203-209` |
| 12 | 被 abort 打断的 gate 不得记为 passed | `scripts/run-gates.ts:75-78` |
| 13 | 仓库没有 `*-test.mjs` 脚本模式，checks 是 verify-*/gen-* 加 run-gates | `package.json:88-103` |
| 14 | `check:all` 明确不是 agent 指令 | `docs/development.md:154` |
| 15 | Makefile 没有 test 目标，只有 build/web/desktop/dev | `Makefile:4` |
| 16 | 阈值公式：参考机毫秒 × 2（CI 时间缩放）× 1.25（波动余量） | `benchmarks/support/calibration.ts:4-14` |
| 17 | 环境变量不得覆盖性能预算 | `benchmarks/AGENTS.md:13` |
| 18 | 基准输入必须从审阅过的常量合成，禁止用录制会话或真实用户数据 | `benchmarks/AGENTS.md:9` |
| 19 | 必过的 CI 基准 job 独占 runner、限时 20 分钟、无条件装 Chromium | `.github/workflows/ci.yml:270-318` |
| 20 | 基准分两阶段，6 个敏感文件必须单跑 | `scripts/run-bench-suite.ts:10-46` |
| 21 | session-open 的参考期望：迁移开 220ms、读 8ms、恢复 24ms、投影 14ms | `benchmarks/session-open/session-open.bench.ts:51-59` |
| 22 | session-open 重开预算取整为 63ms，首开 agent resume 审定上限 562ms | `benchmarks/session-open/session-open.bench.ts:63-64` 与 `:71` |
| 23 | terminal-io 预算：稳态 ingest 20ms / complete 50ms / 5MiB 120ms，容量放大上限 4× | `benchmarks/terminal-io/terminal-io.bench.ts:13-14` |
| 24 | conversation-fold 大窗口：50 万 delta 压成 1600 条记录，折叠预算 16ms（CI 40ms） | `benchmarks/conversation-fold/conversation-fold.bench.client.ts:36-41` |
| 25 | long-session-browser 三端点 900/700/520ms → 1125/875/650ms | `benchmarks/long-session-browser/long-session.bench.ts:17-22,132` |
| 26 | agent-continuation 四端点 900/900/5500/600ms → 1125/1125/7000/750ms；请求历史 297ms 单列 | `benchmarks/agent-continuation/agent-continuation.bench.ts:18-33` |
| 27 | active-stream-reconnect：替换 50ms → 125ms，保留堆 30MiB 不参与时间缩放 | `benchmarks/active-stream-reconnect/README.md:5` 与 `reconnect.bench.client.ts:9-10,35` |
| 28 | session-corpus 整文件含 seeding 限时 300s，列表 3000 会话、搜索 1000 会话 | `benchmarks/session-corpus/session-corpus.bench.ts:29` 与 `README.md:7` |
| 29 | session-corpus 的 CI 期望来自两台托管 runner 的实测中位数上取整 | `benchmarks/session-corpus/session-corpus.bench.ts:47-67` |
| 30 | 内存档位基准在 4g/8g 无 swap cgroup 下重跑同一批文件 | `scripts/run-memory-pressure-bench.ts:11,20-25` |
| 31 | 机器档位表含 2015 笔电到 EPYC 托管 runner，参考机是 Apple M4 Pro | `benchmarks/support/machine-profiles.ts:31-47` |
| 32 | 基准目录里也有非预算的输入自检（合成历史必须保住 system 头） | `benchmarks/agent-continuation/synthetic-history.bench.ts:15-38` |
| 33 | `BENCHMARK.md` 只有 3 行，阈值不在文档里而在代码常量里 | `BENCHMARK.md:1-3` |
| 34 | llm-replay 支持正常 chunk / 抛错 / 挂起三类回放条目 | `packages/test-support/llm-replay/src/index.ts:67-74` |
| 35 | mock LLM 服务器提供 24 种具名故障行为 | `packages/test-support/llm-mock-server/src/index.ts:16-41` |
| 36 | 快照目录只放会话驱动的用例，文件名与 header 必须一致 | `snapshots/AGENTS.md:3-7` |
| 37 | 只 mock 昂贵边界，下游保持真实实现 | `docs/testing.md:29` |
| 38 | 回归门禁必须证明"引入回归会变红" | `docs/testing.md:40` |
| 39 | 覆盖率 100% 不能证明功能可用（ACP 事故的复盘结论） | `docs/postmortem/0001-acp-default-export-drops-inject.md:98` |
| 40 | 复盘必须列出实际加的门禁，其中包括一条无密钥真 Loader e2e | `docs/postmortem/0001-acp-default-export-drops-inject.md:100-106` |
| 41 | 复盘收录标准：机理隐蔽、系统性、重查成本高 | `docs/postmortem/README.md:9` |
| 42 | pre-commit 六项：暂存区 lint / 空白 / 翻译配对 / 归档 agent notes / pi-ai 元数据 / vendor 清单 | `lefthook.yml:5-33` |
| 43 | pre-push 只跑 incremental typecheck | `lefthook.yml:46-49` |
| 44 | 推送前选证据的 skill 明说"hooks 之外没有统一本地基线" | `.agents/skills/dsh-pre-push-checks/SKILL.md:29` |
| 45 | 非平凡改动必须同 PR 更新零密钥录制快照 | `AGENTS.md:161` |
| 46 | 不许默认跑全量套件，CI 独占穷举覆盖率 | `AGENTS.md:119` |
| 47 | 覆盖率分区：每分区单 worker，只有合并后的完整清单才执行 per-file 阈值 | `scripts/coverage-partitions.ts:1-4` |
| 48 | 分区进程内 thresholds 与 reporter 双双置空 | `vitest.config.ts:423-436` |
| 49 | 重套件豁免有成员契约：被度量文件必须已被其他套件 100% 覆盖 | `scripts/coverage-exempt.ts:2-11` |
| 50 | Web 快照 lane 先串行 3 个文件，全过才开有界并行池 | `scripts/run-web-snapshots.ts:5-31` |

（表 50 行。）

### 3.1 规模基线（本代理用 `git ls-files` 计的绝对数）

| 内容 | 数量 | 说明 |
|---|---|---|
| workspace 包 | 374（加 `vendor/*` 9 个共 383） | `packages/*/*/package.json`；383 是含 vendor 的工作区成员总数 |
| `*.spec.ts(x)` 单元 spec | 2,721 | 其中 176 个在 `scripts/` 下，测的是门禁与生成器自己 |
| `*.e2e.ts` | 391 | 真 API 与真进程两类混在一起 |
| 基准文件 | 10 | 8 个测预算 + `projection-list` + 1 个输入自检 |
| 快照场景 | 313 | `snapshots/**/snapshot.yml` |
| 快照目录文件 | 1,974 | 场景 313 个 + 其余 1,661 个（会话 JSONL、prompt/schema sidecar、驱动、文档）；总数不与场景并列计数 |
| `verify-*.ts` | 82 | `scripts` 根目录 82 个（含 33 个 `.spec.ts` 测试、49 个门禁脚本）；`scripts/**` 递归 85 个 |
| 生成器（带 `--check`） | 29 | `scripts/gen-*.ts` |
| agent 技能 | 22 | `.agents/skills/*/SKILL.md` |
| Agent Note | 4,091 | `.agents/notes/**`，含 i18n 与归档 |

## 4 三维覆盖：正常 / 异常 / 边界，逐条点名

### 4.1 异常场景

| 异常 | 具体用例 | 文件:行号 |
|---|---|---|
| 模型返回 finish 错误 | `translates finish {kind:error} into a turn error with a logged error event` | `packages/core/agent-loop/tests/contract-regressions.spec.ts:770` |
| 模型返回 aborted | `translates finish {kind:aborted} into a turn error coded ABORTED` | 同上 `:809` |
| 断流（半截 EOF） | `exposes a clean partial EOF as non-default-retryable STREAM_CLOSED` | `packages/llm/llm-retry/tests/transport-recovery.spec.ts:192` |
| 卡住不回 | `turns a stalled body into TIMEOUT and succeeds on the next request` | 同上 `:217` |
| 重试预算耗尽 | `stops after the configured transport retry budget is exhausted` | 同上 `:296` |
| 工具执行中被取消 | `parks context finalized after a tool-step abort until another wakeup` | `contract-regressions.spec.ts:85` |
| 审批无人监听 | `fails closed to unavailable when nobody listens, auditing the asked/decided pair` | `packages/interaction/user-approval/tests/approval.spec.ts:67` |
| 审批中途取消 | `resolves cancelled when the signal aborts mid-question and discards the late answer` | 同上 `:286` |
| 权限监听器掉链 | `lets a non-owning listener delegate via next() down to the fail-closed default` | 同上 `:191` |
| 磁盘写满 | 模拟 fsync ENOSPC 后 `expect(handle.append(turn2)).rejects.toThrow(/ENOSPC/)` | `packages/session/session-persistence-jsonl/tests/jsonl.spec.ts:1809-1819` |
| 插件抛异常 | `plugin exceptions are contained` 整组 | `contract-regressions.spec.ts:348` |

### 4.2 边界条件

| 边界 | 具体用例 | 文件:行号 |
|---|---|---|
| 空输入 | `leaves the log unchanged for empty input and accepts a single array member` | `packages/core/session/tests/append.spec.ts:30` |
| 空日志修复 | `returns nothing for an empty log` | `packages/core/session/tests/repair.spec.ts:112` |
| 空会话 fork | `forks an empty live session as an independent empty seeded session` | `packages/core/session/tests/fork.spec.ts:62` |
| 超长上下文（打开） | 200 轮 ×（500 文本 + 125 推理 delta）= 127,400 事件 | `benchmarks/session-open/session-open.bench.ts:33` |
| 超长上下文（折叠） | 20 万轮窗口里 50 万 delta 压成 1600 记录 | `benchmarks/conversation-fold/conversation-fold.bench.client.ts:36-38` |
| 超长上下文（压缩） | `requires every result from a multiple-call assistant message`（工具配对不配平即拒） | `packages/compaction/compaction/tests/tool-pairing.spec.ts:92` |
| 并发会话 | `rejects concurrent maintenance while one job owns the Agent` | `packages/core/agent-loop/tests/loop.spec.ts:333` |
| 同一会话挂两个 store | `prevents simultaneous attachment of one session object to two stores` | `packages/core/session/tests/session.spec.ts:1336` |
| 并发列举 | `bounds directory and stat reads across concurrent listings of one backend` | `packages/session/session-persistence-jsonl/tests/jsonl.spec.ts:2889` |
| Windows 路径大小写 | `deduplicates Windows executable paths regardless of letter case` | `packages/api/terminal-controller/tests/controller.spec.ts:640` |
| Windows 非法文件名 | `rewrites Windows-invalid characters` / `protects reserved device names` | `packages/attachment/attachment-local/tests/file-store.spec.ts:45,55` |
| CRLF 读写 | `round-trips CRLF: matches on LF, writes back CRLF` | `packages/fs/fs-local/tests/fsio.spec.ts:968` |
| CRLF 打补丁 | `CRLF input retains CR on untouched lines` 参数化表 | `packages/fs/fs-patch/tests/apply.spec.ts:62-63` |
| 作用域隔离（跨 agent 不串） | `dispatches to global and matching agent-scoped listeners, never a foreign scope` | `approval.spec.ts:199` |

## 5 性能基准：9 个目录各自测什么

目录组织原则写在 `benchmarks/AGENTS.md:5`：按**用户路径**分目录，不镜像包树；Host 侧用 `*.bench.ts`，Client 侧用 `*.bench.client.ts`。9 个目录：

| 目录 | 测的用户路径 | 关键负载 | 有 README？ |
|---|---|---|---|
| `session-open` | 首次/再次打开大会话、agent resume | 127,400 事件的 released-v0 会话，5 个新进程取中位数 | 无（只有代码注释） |
| `terminal-io` | 终端输出不进内存爆炸 | 1 MiB / 5 MiB 输出打进 128 KiB 与 4 MiB 保留窗口 | 无 |
| `conversation-fold` | Web GUI 打开长会话时的 Client 折叠 | 200 轮 × 2000 delta，加 write/bash 参数流式准备 | 无 |
| `user-text` | 发送前凭据打码的耗时与内存 | 8 类 256k 文档 + 7 类含凭据文档 + 128KiB 对抗形状 | 无 |
| `agent-continuation` | 长历史请求、冷工具续跑、fork 子发现 | SDK-minimal 跑 100 轮 800 次真文件读 | 有 |
| `long-session-browser` | Chromium 里开 240 轮会话、翻旧页、看 Trajectory、边流边打字 | 三个新浏览器进程 + 三个隔离 scaffold | 有 |
| `active-stream-reconnect` | 重连时重建未完成的 10 万 delta 推理前缀 | 三个 plain-Node 子进程，测替换时间与强制 GC 后保留堆 | 有 |
| `session-corpus` | 会话列表、内容搜索、fork | 列表 3000 会话、搜索 1000、fork 1000；seeding 写 1.5GB zstd | 有 |
| `support` | 共用设施 | `built-worker.ts`、`calibration.ts`、`machine-profiles.ts`、`scaling-report.ts` | 无 |

只有 4 个目录有 README，其余 4 个的阈值与动机只能从 bench 文件顶部注释和 `.agents/notes/implemented/testing/` 下的 Agent Note 读（如 `2026-09-04-session-open-performance-gate.md`、`2026-09-28-session-corpus-performance.md`、`2026-09-06-backend-continuation-performance.md`、`2026-09-06-frontend-performance-budgets.md`、`2026-10-11-user-text-credential-matching.md`）。

### 5.1 阈值怎么定

四条机制叠起来：

1. **参考机期望值**是代码常量，单位毫秒，人在 arm64 参考机（Apple M4 Pro）上测出来写死。
2. **CI 时间缩放 2×**，把 arm64 参考机换算成 x64 托管 runner。
3. **波动余量 1.25×** 只加到时间上，内存与无量纲比值不加。
4. 部分端点**不用 2× 缩放**，或直接用托管 runner 的实测中位数上取整。`session-open` 的重开上限 63 ms = `ceil(50 × 1.25)`，其中 50 ms 已经是托管 runner 实测 47.4–49.2 ms 的取整期望（`session-open.bench.ts:62-64`）；`long-session-browser` 的 open 上限 1125 ms = `ceil(900 × 1.25)`，用的是单独审定的托管期望 900 ms 而非参考机值（`long-session.bench.ts:17-20`）；`session-corpus` 全部端点走 `RECORDED_CI_MS` → `EXPECTED_CI_MS` 取整（`session-corpus.bench.ts:47-67`）。

每个 bench 断言前必须先 `recordTimings` 把端点和预算交给报告器，且要带 `BenchmarkCase` 说明"测的是什么、影响哪个用户场景"（`benchmarks/AGENTS.md:11`）。内存端点走 `recordPeakMemory`。

比例型预算单独一套：terminal-io 允许容量放大 32× 时 ingest 最多差 4×（`terminal-io.bench.ts:14,59`）；conversation-fold 允许 delta 放大 20× 时折叠成本最多 2.5×1.25（`:48-49`）；user-text 允许线性扫描 2×1.25（`user-text.bench.client.ts:61`）。

### 5.2 反向控制：预算本身也测

每个 bench 文件里都有几条"负控制"用例，用合成的超预算值验证断言真的会失败。例如 `active-stream-reconnect/reconnect.bench.client.ts:35-37` 断言 `REPLACE_BUDGET_MS === 125`、126 必抛、150 必抛；`long-session.bench.ts:132-134` 断言 open 预算恒为 1125、1126 必抛、2000 必抛。`benchmarks/AGENTS.md:13` 明确"temporary zero allowances exercise every rejection path"，回归沉淀的规矩在基准层同样执行。

## 6 回归沉淀与 B 层：哪些是强制，哪些只是嘱咐

### 6.1 故障复盘 → 回归用例的链路

`docs/postmortem/` 有 4 篇（001–004），每篇结构固定：Executive summary / Impact / Timeline / Root cause / Why every test missed it / Guardrails added / Lessons。入选标准写得很硬：机理**隐蔽**、原因**系统性**（缺口在测试/工具/约定，不是一次性手滑）、**重查成本高**（`docs/postmortem/README.md:9`）。

0001 那篇最有代表性：ACP 服务器上线即崩，而当时有 178 个绿单测和 100% 行覆盖（`:13`）。复盘结论是"没有一条测试走真实的 Loader 加载路径或真实的调用拓扑"（`:89-98`），因此 Guardrails 里加的第一条就是无密钥的 `session/new` 真 stdio e2e（`:104`），并写清了验证方式——"Verified it fails when `export default apply` is restored"。

这条"门禁必须能证明会变红"后来被提成通用规则：`docs/testing.md:40` 要求对无 `inject` 的插件加显式断言，并**引入回归、看它变红、再还原**。`docs/testing.md:35` 另有一条：验证世界而不是验证 agent 的自我报告，e2e 要外部重读文件或重跑命令。

`docs/defensive-patterns/`（5 个页面 + README）是同一逻辑的事前版：每条规则都写"必须成立什么、reviewer 用什么条件判、边界与谁批例外、正例与反例"（`docs/defensive-patterns/README.md:5`），最后一条习惯是"Require evidence：主张必须可证伪、可重算"（`:15`）。

fix commit 带测试的比例：仓库 26,771 个 commit 中 `fix` 开头 7,144 个、`test` 开头 3,451 个（`git log --grep` 统计）。抽样最近 35 个 `fix` commit，31 个改动了 `tests/` 或 `*.spec.ts`（本代理逐 commit `git show --name-only` 统计，非仓库文档数据）。

### 6.2 强制 vs 嘱咐

**强制（每次必执行，无法绕过）**：

- lefthook pre-commit：暂存区 lint 自动修、`git diff --cached --check` 空白、`*.i18n.yaml` 翻译配对、archived notes 冻结校验、pi-ai 提供方元数据、vendor 清单（六项，`lefthook.yml:5-33`）。
- lefthook pre-push：只跑 `pnpm run typecheck`（`lefthook.yml:46-49`）。
- CI 六条 lane：static 门禁、穷举覆盖率（per-file 100%，不达标直接红）、lint+duplication、基准、consumers（快照/产物消费方）、node-compat（`.github/workflows/ci.yml:41-558`）。
- 覆盖率阈值本身：配置里 `perFile: true` + 四项 100，低于即失败，没有 `--passWithNoTests` 或降阈值的合法路径（`docs/testing.md:10`、`.agents/skills/dsh-pre-push-checks/SKILL.md:75` 明令禁止这三个绕法）。

**嘱咐（模型通常照做，但没有机器保证）**：

- 根 `AGENTS.md`：非平凡改动同 PR 更新零密钥快照（`:161`）；规划 unit/e2e/snapshot 三层并同时更新 TS 与 Python 两个 SDK 的期望输出（`:163-164`）；不许默认跑全量（`:119`）；`test:coverage` 而非 `test` 才是覆盖率门禁（`:120`）。
- `docs/testing.md` 全套：层级定义、with-key 政策（"inference is cheap here"，鼓励真 API 测试）、真实入口路径原则、快照必写条件。
- 22 个 `.agents/skills/*/SKILL.md`，其中 `dsh-pre-push-checks`（选证据）、`dsh-ci-test-reliability`（资源分配与 flake 诊断）、`dsh-speed-up-perf`（性能）、`dsh-code-review` 与测试直接相关。skill 靠 frontmatter 的 `description` 被 agent 按需加载，不加载就不会执行。
- `.agents/notes/`（4,091 个文件）的记录义务：只有"持久决策理由"才需要写，机械改动豁免（`AGENTS.md:157`）。

### 6.3 自举证据：DSH 用自己开发自己

- **明确拒绝"agent 必须跑 check:all"**。`docs/development.md:154` 原句：`Contributors can opt into the comprehensive local gate set with pnpm run check:all. The command is independent of the Git hooks and is not an agent instruction.` 这条是本次研究里最反直觉的发现，它和 numa 那种「新探针自动进门禁、全量 check:all 才算交付」正好相反。
- **门禁粒度按改动面**。`dsh-pre-push-checks` 的整个正文就是一张"改动类型 → 最少证据"的映射表（包行为跑 owning vitest 文件、文档跑 `doc-sync`、清单/导出跑 `build` + hygiene + 对应 smoke、真 provider 行为跑 `test:e2e`），并强调"不要重复已经通过的检查"（`.agents/skills/dsh-pre-push-checks/SKILL.md:33-44`）。
- **CI 独占穷举**。`AGENTS.md:119` 写明"CI owns exhaustive coverage and the platform matrix"，本地只在用户明确要求、诊断 CI 失败、或改动横跨全仓时才做完整排练（`dsh-pre-push-checks/SKILL.md:79`）。
- **门禁自己也被测**。`scripts/` 下有 176 个 spec 文件，测的是门禁与生成器自己（`scripts/run-gates.spec.ts` 测门禁图与依赖解析，`coverage-partitions.spec.ts` 测分区协调器，`lane-test-budget.spec.ts` 测超时预算换算）。也就是说"检查代码的脚本"和"产品代码"享有同一套覆盖率与回归要求。
- **benchmark 目录自己的 AGENTS.md**。`benchmarks/AGENTS.md` 是给在这个目录里干活的 agent 读的 18 条规矩（合成输入、不许覆盖预算、端点必须先上报再断言、helper 复用两次才上移 support），说明"agent 开发自己"这个模式已经下沉到子目录级提示词。

## 7 查不到 / 未确认

1. **各测试套件的实际耗时**：仓库里只有增量记录（`.coverage-times.json` 由 CI cache 存取，本地没有该文件），没有任何文档写"单测全跑 X 分钟"。基准 job 的 20 分钟上限写在 workflow 里，但不是实测值。
2. **CI 实跑通过率与 flake 率**：`dsh-ci-test-reliability` skill 提到 flake 诊断流程，但仓库内没有 flake 台账或统计数据文件。
3. **`vitest.expected.config.ts` 与 `vitest.snapshot.config.ts` 的用例条数**：`snapshots/` 下有 313 个 `snapshot.yml`，但一个 driver 文件是否每个场景都展开成一条 test，取决于 `headless.snapshot.ts`（1,567 行）里 `describe/it` 的动态生成逻辑。我读了这个文件的头部与导出清单，没有读完全部循环体，因此不报具体条数。
4. **`user-text` 与 `conversation-fold` 的"为什么没有 README"**：只能推测是较新加的目录尚未补文档（`user-text` 的 Agent Note 日期 2026-10-11，晚于其他几个）。这是推测，不作为结论。
5. **`.dsh-report/report.html` 的实际内容**：生成物在 CI artifact 里，本地未生成（我按要求没跑基准），只从 `scaling-report.ts` 的模板字符串读出列结构。
6. **基准在 Windows 上是否可跑**：`benchmarks/AGENTS.md:19` 提到 `pnpm run test:bench:memory 4g|8g` 在无 swap 的 cgroup 里重跑，而该脚本直接调 `systemd-run`（`scripts/run-memory-pressure-bench.ts:46-53`），是 Linux 专属；其他 bench 文件里我没有看到 Windows 分支判断，`ci.yml` 的基准 job 固定 `ubuntu-24.04`。Windows 能否完整跑基准，未确认。
7. **`check:all` 与本仓 CI 的关系**：`docs/development.md:154` 说它独立于 hooks，但没说它是否等价于 CI 全绿。从成员列表（`scripts/run-gates.ts:352-372`）看它不含 benchmark 与 web 浏览器快照 lane，因此**不等价**——这一点是从列表比对推断的，没有文档明说。
