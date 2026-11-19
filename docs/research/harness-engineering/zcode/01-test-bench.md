# ZCode · 自动化测试与性能基准

版本：`main` @ fec97590（v3.18.2）。源码根 `D:\zcode-code\ZCode`。证据口径：只读源码与文档，未跑任何测试。

## 1 结论摘要

1. **ZCode 在 2026-10-26 主动砍掉了 App 业务单测**，只保留 CLI、CUA、桌面 E2E、浏览器/设备验收和工程工具测试；根 Vitest 用 169 条精确路径清单注册工程测试（`scripts/engineering-test-files.json:2-170`），禁止通配符，根目录也不再提供 `pnpm test`。
2. **单测入口是 `pnpm test:engineering`**（`package.json:81`），增量选择直接调 Vitest 官方依赖图（`scripts/run-affected-engineering-tests.mjs:69-73`）；当 Vitest 判成"整个套件都要跑"时脚本明确打印"已跳过工程测试（未执行测试）"并返回 0（`:93-98`），因此"没跑"不会被写进"通过"。
3. **工程测试被压成单 worker 串行**：`pool: "forks"`、`fileParallelism: false`、`maxWorkers: 1`（`vitest.config.ts:66-68`），全局 `testTimeout`/`hookTimeout` 30 秒、外层 `maxWorkers: 4`（`:53-55`）。原因是这些用例要 spawn 真实 git、zip、Electron 模块，并发会互相打穿超时（同处注释原文）。
4. **离线可跑靠两个测试替身**：CLI 侧 `fake-provider-server.ts` 是进程内 `node:http` 服务器 + 故障程序 + 罐头模型（`fake-provider-server.ts:1-12`）；桌面 E2E 侧 `upstream-replay-server.ts` 按 fixture 回放，SSE 逐 event 保留 `sequence`/`offsetMs`（`docs/testing/e2e-sse-capture-replay.md:22-26`），容器默认 `--network none`（同文件 `:93-101`）。
5. **E2E 规模大但默认不跑**：`packages/desktop/test/e2e` 下 757 个 spec，其中 163 个在 `manual-review/` 里等人工验收。正式集合靠 Docker 跑（`Dockerfile.desktop-e2e`、`pnpm test:e2e:container`），产物是 summary.md/json + 逐 case NDJSON + 可选的进程/容器性能采样（`docs/testing/desktop-e2e-container.md:21-27`）。
6. **HTML 报告不是静态文件**：`packages/e2e-report` 是一个 Vite + Chart.js 的 viewer（`packages/e2e-report/package.json:17,24`），必须先 `pnpm dev:e2e-report` 起服务，再按 summary 里的 `files.viewerUrl` 打开（`docs/testing/desktop-e2e-reporting.md:52-64`）。真正能离线打开的 HTML 只有覆盖率报告（Istanbul `coverage/ui-renderer-html/index.html`）。
7. **性能基准有真数据、几乎没有 CI 门禁**：唯一写死的硬阈值是桌面 E2E 全量父墙钟 `<= 1,036,892ms`（= 首次基线 2,073,785ms 的 50%，`docs/testing/desktop-e2e-runtime-performance.md:34-41`）；其余优化结论（冷启动首帧 -24.3%、会话打开 2704→1476ms）都是文档化的人工对照实验，作者自己写明"性能阈值是回归门禁，不是产品功能合同"并排除跨机器墙钟 pass/fail（`docs/performance/v4-conversation-cold-hydration.md:31`）。
8. **B 层里真正的强制只有 pre-push 一条链**（`.husky/pre-push` → `pnpm verify:pre-push`，`package.json:34`）；"agent 改完先跑测试再交"没有任何 hook 去执行，只写在 `AGENTS.md:44,48` 和 `.agents/skills/e2e-case-lifecycle/SKILL.md:165-171` 里。

## 2 机制与流程

### 2.1 分层与命令：谁在什么时候跑什么

ZCode 的测试分成五个互不替代的层，每层有独立入口，没有统一的 `pnpm test`：

| 层 | 命令 | 执行主体 | 触发条件 |
| --- | --- | --- | --- |
| 工程 Vitest（根） | `pnpm test:engineering [文件]` / `pnpm test:engineering:affected --scope push` | 人 + pre-push | 手跑；push 时自动跑增量 |
| 工程工具自测（`node --test`） | `pnpm test:architecture`、`pnpm db:schema:check`、`pnpm test:engineering-tools` | pre-push | push |
| CLI（`apps/zcode-cli`） | `pnpm --dir apps/zcode-cli test`（内部 `turbo run test`） | 人 | 手跑，1006 个 test 文件 |
| CUA | 根 Vitest `cua-placeholder` 项目（`packages/zcode-cua/vitest.config.ts:5-12`） | 人 | 随根 Vitest |
| 桌面 E2E | `pnpm test:e2e` / `test:e2e:container` / `test:e2e:windows:sharded` | 人 + CI 手动 job | 显式调用 |

工程 Vitest 的注册方式值得单独说：清单是人工维护的 169 条相对路径（`scripts/engineering-test-files.json:2-170`），`vitest.config.ts:65` 直接 `include: engineeringTestFiles`。为什么不用 glob？退役规格写得很清楚：`工程 Vitest 文件使用显式清单注册，禁止重新使用 packages/*/test 的业务单测通配符`（`docs/testing/unit-test-quality.md:13`）。

### 2.2 并行、超时、环境变量

- **串行优先**：工程项目的 `fileParallelism: false` + `maxWorkers: 1`（`vitest.config.ts:67-68`）；全仓库默认 `maxWorkers: 4`、两个超时都是 30_000ms（`:53-55`）。
- **安静但不哑**：`silent: "passed-only"`（`:48`）只吞通过用例的 console，失败日志与断言 diff 原样保留。注释给了量化原因：全量 run 的 stdout 曾膨胀到约 3.3MB，超过 CI 单条命令 256KB 上限，收敛后约 140KB（`:43-47`）。
- **涂改测试环境**：`vitest.setup.ts` 在入口做四件事——固定 `GIT_CONFIG_*` 让 git 子进程 `autocrlf=false`/`eol=lf`（`:5,19-22`）、Windows 下把 `System32` 拨回 PATH 最前让 `tar` 解析到 bsdtar 而不是 Git Bash 的 GNU tar（`:11-18`）、清掉 `ZCODE_DATA_BASE_DIR` 防止服务层用例误写真实目录（`:30-34`）、`vi.mock("node:os")` 把 `homedir()` 改读 `HOME`/`USERPROFILE` 实现单测 HOME 隔离（`:36-45`）。
- **默认固定发布目标**：`ZCODE_TEST_RELEASE_TARGET=darwin`、`ARCH=aarch64`（`:23-25`），否则打包类用例在 Linux/macOS 上会拿到不同平台语义。
- **runner 本身被改**：仓库对 `vitest@4.1.7` 打了一行补丁，把 `await Promise.resolve(setImmediate)` 改成 `await new Promise((r) => setImmediate(r))`（`patches/vitest@4.1.7.patch:1-6`）——原写法根本没等回调，这是真 bug 修复而不是绕过。

### 2.3 测试替身：为什么能离线、怎么注入

两层替身，思路相同、协议不同。

**CLI 单测层：进程内假 provider。** `startFakeProviderServer` 一台进程内 http 服务器，同时说 Anthropic Messages 与 OpenAI chat completions 两种 wire，前面挂一个与格式无关的"故障程序"，后面是一个按对话进度（已出现的 `tool_result` 数）决定的罐头模型；只绑 `127.0.0.1:0`，一格一台，`close()` 连同挂着的 socket 一起销毁（`apps/zcode-cli/packages/bootstrap/tests/helpers/fake-provider-server.ts:1-12`）。故障程序返回的判决类型是注入能力的核心：`serve` / `status`（可带 code、bodyShape）/ `reset` / `hang` / `cut`（在 headers、message_start 或可见输出之后切）/ `stream_error` / `delay`（`同文件:35-49`）。测试里只要写一个 `program: (request) => Verdict` 就把"第 N 次请求返回 500""第 2 个并发请求挂死"这类场景变成纯函数。

**桌面 E2E 层：录制/回放。** `upstream-replay-server.ts` 集中维护 fixture 匹配、capture artifact、chunk timeline 和 SSE 时间轴（`packages/desktop/test/e2e/helpers/upstream-replay-server.ts:1`），fixture 支持 `match`（bodyIncludes/pathIncludes/lastUserMessageIncludes…）、`response.chunks`、`closeMode`、`delayMs`（`:58-90`）。协议文档说明了 SSE 为什么必须按 event 而不是 TCP chunk 记录：`chunk 边界不稳定，产品语义真正关心的是 message_start、content_block_delta、message_stop 等 event 的出现顺序和节奏`（`docs/testing/e2e-sse-capture-replay.md:27`）。回放时按 `offsetMs` 分段写、不设 `content-length`；`closeMode: "destroy"` 用来构造 SSE 中途异常断开（`:47-50`）。

**文件系统故障注入。** 磁盘满不靠真写满：`ZCODE_E2E_FS_FAULTS` 传一条 JSON 规则数组，字段是 `code`（ENOSPC/EACCES/EPERM）、`operations`（mkdir/writeFile/rename/sqliteOpen/sqliteRun/any）、`pathIncludes`/`pathEndsWith`/`pathRegex`、`maxMatches`（`docs/testing/e2e-fs-fault-injection.md:41-64`）。注入器自带硬门禁：只有 `ZCODE_ENV === "test"`，或显式 `ZCODE_E2E_FS_FAULTS_ALLOW=1` 才生效（`apps/zcode-cli/packages/adapters/src/storage/fs-fault-injection.ts:206-207`），避免环境变量残留把生产环境写坏。抛出的错误保留 `ErrnoException` 形状并额外挂 `zcodeFsFaultId`，让产品层按真实错误码处理、artifact 又能定位命中的 rule（同文档 `:76-85`）。

### 2.4 E2E：容器、报告、覆盖率

- **容器镜像**：`Dockerfile.desktop-e2e` 基于 `node:24.14.0-bookworm`，预装 GTK/X11/字体/DBus/xvfb（`Dockerfile.desktop-e2e:8`，细节见 `docs/testing/desktop-e2e-container.md:133`）；默认 `linux/amd64`，Chromedriver 缓存进 Docker volume，避免每轮联网下载（同文档 `:88-95`）。
- **默认跑什么**：`pnpm run test:e2e:container` 跑 5 个 smoke/回归 spec，其中 DeepSeek provider case 默认走 fixture replay，只有显式 `E2E_PROVIDER_HTTP_MODE=capture` 才要真 key（`docs/testing/desktop-e2e-container.md:11-20`）。
- **准入制**：conversation session 有独立 `conversation-session-verified` preset，verified 集合只允许 Docker `replay-isolated` 已准入的 spec；当前该集合为空，命令在访问 Docker daemon 之前就 exit 2 提示先做单 case admission（`:55-59`）。转正工具 `e2e:docker:admit --verified --artifact <run-id> --apply`（`:76-84`）。
- **产物**：`manifest.json`、`test-results.ndjson`、`summary.json/md`、`workers.ndjson`、`lifecycle-events.ndjson`、`perf/process-samples-*.ndjson`、`perf/container-samples.ndjson`，开 `ZCODE_E2E_COVERAGE=1` 后追加 `coverage/ui-renderer-*`、`lcov.info`、`heatmap/index.html`（`docs/testing/desktop-e2e-reporting.md:32-48`）。
- **覆盖率是四运行域**：renderer / main / host / cli 各自出 Istanbul 报告，明确"四层百分比必须独立展示，不能相加成一个总百分比"，任一层缺 raw 就整次标 `incomplete`（`docs/testing/desktop-e2e-reporting.md:144-145`）。覆盖默认关闭，只在 `ZCODE_E2E_COVERAGE=1` 时插桩（`:84`）。
- **失败证据**：`ZCODE_E2E_FAILURE_ARTIFACTS=1` 才采集，逐 case 写 `case.json` + 新增字节的日志 + `video.webm`（Electron `capturePage()` 逐帧，失败才 ffmpeg 编码），并规定"超时只写 `collectionErrors`，不得覆盖原始测试结果"（`docs/testing/e2e-failure-artifact-report-upload.md:7,23-29`）。

### 2.5 性能基准：怎么测、谁来判

ZCode 没有通用 benchmark harness（`scripts/` 下搜不到 `bench`/`latency`/`p95` 脚本，根 `package.json` 也没有 bench 脚本）。它有三类"性能测试"，性质完全不同：

1. **E2E 运行时性能验收（唯一有硬阈值）**：入口 `pnpm test:e2e:windows:sharded`，固定 `--shards=10`，父 runner 完整墙钟必须 `<= 首次基线 * 0.50`（`docs/testing/desktop-e2e-runtime-performance.md:602-611`）。基线是 2,073,785ms / 约 53 spec / 86 active case，减半线 1,036,892ms（`:34-41`）。这份文档记录了 18 轮实验，每轮都写 run id、墙钟、shard worker 分布；还专门规定"失败后提前退出、复用旧 build、改变 spec 范围的结果不能与基线比较"（`:14-16`），并把"exit 0 但缺 summary"改判为失败（`:346-348`）。
2. **人工对照实验（有数字、无门禁）**：例如冷恢复首帧，方法是"只读备份数据库 + 同一 fixture + 每组预热一次 + 各启动 5 个 fresh `app-server --stdio` 进程"，取中位数，并逐字节校验 initial frame 仍是 157745 bytes / snapshot SHA-256 一致（`docs/performance/v4-conversation-cold-hydration.md:268-282`）；结论 `ready → complete initial frame` 中位数 1922.2ms → 1455.7ms（-24.3%，`:275`）。
3. **遥测指标（有埋点、无阈值）**：本地 TTFT 用三个毫秒 Histogram（`zcode.local_ttft.duration` / `.stage.duration` / `.first_text.duration`，`docs/monitoring/local-ttft-queries.md:13`），分桶边界 1/5/10/20/50/100/200/500/1000/…/300000ms，跨进程时钟校准误差上限 10ms、有效期 60 秒（`docs/monitoring/ttft-stage-telemetry.md:285`）。它产出 P50/P95 供人查，但不做 CI 断言。

一句话概括这套取舍：**性能优化必须先给出可复现的采样方法，再谈收益；只有 E2E 全量墙钟被写成可自动判定的门槛**。

### 2.6 失败之后：谁拦、谁回滚、谁记账

环节到这里才闭环。ZCode 对不同层的失败给了不同处置，没有一处是"失败了就重跑"：

> 口径提醒：本节凡写"CI 里如何如何"的地方，依据的是 `docs/testing/*.md` 与 `docs/desktop-ci-cd.md` 的描述，不是读到的流水线定义——本 checkout 不含 `.gitlab-ci.yml`、`.gitlab/ci/*` 与 `scripts/ci/`（见 §7 第 1 条）。读到时请按"文档声称"而非"已核实"对待。

- **工程测试失败**：Vitest 的 module 状态为 failed 或存在 unhandled error 时脚本返回 1（`scripts/run-affected-engineering-tests.mjs:102-105`）；`.husky/pre-push` 最后一行直接 `pnpm run verify:pre-push`，没有 `|| true`，因此非零退出直接拒绝 push。
- **脚本自身出错**：返回 2 而不是 1（`scripts/run-affected-engineering-tests.mjs:38,106-110`），把"测试挂了"和"工具坏了"分开，避免运维误判。
- **E2E 失败**：summary 仍然写出（`summary.json`/`summary.md` 由 WDIO `onComplete` 权威收口，`docs/testing/desktop-e2e-reporting.md:78-82`）；CI 里该 job `allow_failure: true` 不阻塞合并，但 MR 上 `kind=case` 的失败会被 `after_script` 抓出来给 MR 加 `Draft:` 并评论失败 spec 与错误首行（`docs/testing/conversation-session-automatic-e2e-ci.md:55-64`）。hook 失败、没 case 结果、安装/构建失败一律不标 Draft，避免把基础设施抖动当成产品回归。
- **case 转正失败**：写文件按一次事务处理，audit 不通过就回滚 spec、fixture、manifest 和覆盖矩阵，然后非零退出（`.agents/skills/e2e-case-lifecycle/SKILL.md:82-87`）。
- **性能验收失败**：允许失败，但不允许用手段换数字。验收要求"父墙钟 <=1,036,892.5ms、10 个 summary、55 个请求 spec 和至少 82 个 test result"同时满足，少 case 的"快"不算过线（`docs/testing/desktop-e2e-runtime-performance.md:459-460`）；文档还专门写"不能通过关闭失败证据或减少 case 达标"（`:411-412`）。
- **最终记账**：失败与未决项落到 `docs/issues/<slug>/<NN>-<slug>.md`，用 `Status:` 行标状态（`docs/agents/issue-tracker.md:8-9`）；能复现的产品问题再把回归用例路径写回该文件（`docs/issues/e2e-promotion/01-project-create-telemetry-source.md:11`）。

## 3 证据表

| # | 事实（一句话） | 证据（路径:行号） |
| --- | --- | --- |
| 1 | App 业务单测于 2026-10-26 退役，按归属删除，不逐项宣称无价值 | `docs/testing/unit-test-quality.md:5-8` |
| 2 | 保留范围：Agent CLI、CUA、桌面 E2E、浏览器/设备验收、构建发布架构 schema 等工程测试 | `docs/testing/unit-test-quality.md:10-12` |
| 3 | 工程 Vitest 用显式清单注册，禁止回归到业务单测通配符 | `docs/testing/unit-test-quality.md:13` |
| 4 | 根 Vitest 只注册工程测试与 CUA 两个 project | `vitest.config.ts:57-72` |
| 5 | 工程 project 串行：forks pool + fileParallelism false + maxWorkers 1 | `vitest.config.ts:66-68` |
| 6 | 全局 testTimeout / hookTimeout 均为 30_000ms，外层 maxWorkers 4 | `vitest.config.ts:53-55` |
| 7 | `silent: "passed-only"` 只隐藏通过用例 console，全绿输出从约 3.3MB 收敛到约 140KB | `vitest.config.ts:43-48` |
| 8 | 清单共 169 条精确路径（首条 `.agents/skills/.../generate-large-task-fixture.test.mjs`） | `scripts/engineering-test-files.json:2-170` |
| 9 | 单测入口 `test:engineering` = `vitest run --project engineering` | `package.json:81` |
| 10 | 增量入口 `test:engineering:affected` 调自研脚本，pre-push 用 `--scope push` | `package.json:34,82` |
| 11 | 增量选择直接驱动 Vitest 官方依赖图（config.changed / getRelevantTestSpecifications） | `scripts/run-affected-engineering-tests.mjs:69-73` |
| 12 | 全量选择时打印"已跳过工程测试（未执行测试）"且不阻止 Push | `scripts/run-affected-engineering-tests.mjs:93-98` |
| 13 | 退出码语义：0=通过/无选中/跳过全量，1=测试失败，2=阻止执行 | `scripts/run-affected-engineering-tests.mjs:38` |
| 14 | pre-push 链：工作区 → 远程目标 → lint → 过时文档措辞 → schema → 架构 → 受影响工程测试 | `package.json:34` |
| 15 | pre-push 由 husky 触发，用当前 PATH 的 node/pnpm，不自动装工具也不 stash | `docs/testing/pre-push-hook.md:3` |
| 16 | 未执行、零收集、平台跳过、环境失败均不代表测试通过 | `docs/testing/pre-push-hook.md:37-38` |
| 17 | 入口统一清 GIT_CONFIG、Windows 下把 System32 拨回 PATH 最前 | `vitest.setup.ts:5,11-18` |
| 18 | 单测通过 `vi.mock("node:os")` 把 homedir 改读 HOME/USERPROFILE | `vitest.setup.ts:36-45` |
| 19 | 仓库补丁修 Vitest 的 `setImmediate` 未等待问题（一行） | `patches/vitest@4.1.7.patch:1-6` |
| 20 | 假 provider 是进程内 http 服务器，前挂故障程序、后接罐头模型 | `apps/zcode-cli/packages/bootstrap/tests/helpers/fake-provider-server.ts:1-12` |
| 21 | 故障程序判决类型：serve/status/reset/hang/cut/stream_error/delay | `apps/zcode-cli/packages/bootstrap/tests/helpers/fake-provider-server.ts:35-49` |
| 22 | 假 provider 只绑 127.0.0.1:0，一格一台，close 连 socket 一起销毁 | `apps/zcode-cli/packages/bootstrap/tests/helpers/fake-provider-server.ts:10-12` |
| 23 | E2E 上游回放服务集中维护 fixture 匹配、capture artifact 与 SSE 时间轴 | `packages/desktop/test/e2e/helpers/upstream-replay-server.ts:1` |
| 24 | fixture 支持 maxMatches/closeMode/delayMs/releaseAfterChunks 等回放控制 | `packages/desktop/test/e2e/helpers/upstream-replay-server.ts:58-90` |
| 25 | SSE record 逐 event 记 sequence/offsetMs/byteLength/text | `docs/testing/e2e-sse-capture-replay.md:22-26` |
| 26 | SSE 按 event 而非 TCP chunk 解析，因为 chunk 边界不稳定 | `docs/testing/e2e-sse-capture-replay.md:27` |
| 27 | 有 events 时按 offsetMs 分段写且不设 content-length；destroy 构造中途断开 | `docs/testing/e2e-sse-capture-replay.md:47-50` |
| 28 | 默认 replay，显式 `E2E_PROVIDER_HTTP_MODE=capture` 才出网录制 | `docs/testing/e2e-sse-capture-replay.md:88-89` |
| 29 | 容器 `replay-isolated` 加 `--network none` 强制回放 | `docs/testing/e2e-sse-capture-replay.md:93-101` |
| 30 | FS 故障只在 `ZCODE_ENV=test` 或显式 ALLOW=1 下生效 | `apps/zcode-cli/packages/adapters/src/storage/fs-fault-injection.ts:206-207` |
| 31 | FS 故障规则字段：code/operations/pathIncludes/maxMatches | `docs/testing/e2e-fs-fault-injection.md:41-64` |
| 32 | 注入错误保留 ErrnoException 形状并挂 zcodeFsFaultId | `docs/testing/e2e-fs-fault-injection.md:76-85` |
| 33 | D01–D05 五个存储故障 case 仍是 decision-needed，有注入能力不等于已覆盖 | `docs/testing/e2e-fs-fault-injection.md:103` |
| 34 | 容器入口 `pnpm run test:e2e:container`，默认 5 个 smoke/回归 spec | `docs/testing/desktop-e2e-container.md:8-17` |
| 35 | 容器产物含 summary.md/json、test-results.ndjson、perf 采样 | `docs/testing/desktop-e2e-container.md:21-27` |
| 36 | conversation verified preset 当前为空，未准入时 exit 2 | `docs/testing/desktop-e2e-container.md:55-59` |
| 37 | 报告产物清单（含 lifecycle-events、四域 coverage、heatmap） | `docs/testing/desktop-e2e-reporting.md:32-48` |
| 38 | HTML 报告是 `packages/e2e-report` 的 Vite viewer，读 summary.json 渲染 | `docs/testing/desktop-e2e-reporting.md:52` |
| 39 | viewer 用 Chart.js，`pnpm dev:e2e-report` 起在 4173 端口 | `packages/e2e-report/package.json:17,24` |
| 40 | 四运行域覆盖率必须独立展示，任一层缺 raw 则整体 incomplete | `docs/testing/desktop-e2e-reporting.md:144-145` |
| 41 | 覆盖率默认关闭，只在 `ZCODE_E2E_COVERAGE=1` 时插桩 | `docs/testing/desktop-e2e-reporting.md:84` |
| 42 | 失败产物需 `ZCODE_E2E_FAILURE_ARTIFACTS=1`，逐 case 存 case.json/日志/video.webm | `docs/testing/e2e-failure-artifact-report-upload.md:7,9-29` |
| 43 | 性能验收入口固定 10 shard，父墙钟须 <= 首次基线 50% | `docs/testing/desktop-e2e-runtime-performance.md:5-10,602-611` |
| 44 | 首次基线 2,073,785ms，减半线 1,036,892ms，约 53 spec / 86 case | `docs/testing/desktop-e2e-runtime-performance.md:34-41` |
| 45 | 定向 spec、复用旧 build、失败早退、改范围的结果不能与基线比较 | `docs/testing/desktop-e2e-runtime-performance.md:14-16` |
| 46 | exit 0 但缺 summary 的 child 改判失败，禁止把空跑当成功 | `docs/testing/desktop-e2e-runtime-performance.md:346-348` |
| 47 | 冷恢复基准方法：同 fixture + 预热 + 5 个 fresh 进程取中位数 | `docs/performance/v4-conversation-cold-hydration.md:268-271` |
| 48 | 冷恢复实测 ready→首帧中位数 1922.2ms → 1455.7ms（-24.3%） | `docs/performance/v4-conversation-cold-hydration.md:275` |
| 49 | 逐字节校验：initial frame 157745B、snapshot SHA-256 前后一致 | `docs/performance/v4-conversation-cold-hydration.md:280-282` |
| 50 | 性能阈值是回归门禁不是产品功能合同，排除跨机器墙钟 pass/fail | `docs/performance/v4-conversation-cold-hydration.md:31` |
| 51 | 会话打开基准主指标=真实 pointer click→首个可见 conversation row | `docs/performance/session-open-workspace-catalog.md:34-36` |
| 52 | 会话打开中位数：Agent reused 796→766ms，Agent spawned 2704→1476ms | `docs/performance/session-open-workspace-catalog.md:52-56` |
| 53 | 侧栏渲染优化报主线程工作中位数 -22.4%，帧间隔 P95 两版均 17.5ms | `docs/performance/sidebar-toggle-rendering.md:81` |
| 54 | TTFT 三个毫秒 Histogram，OTLP DELTA temporality | `docs/monitoring/local-ttft-queries.md:13` |
| 55 | TTFT 分桶 1/5/10/…/300000ms，跨进程校准误差上限 10ms | `docs/monitoring/ttft-stage-telemetry.md:285` |
| 56 | TTFT 第一版精度目标只说"能区分几十毫秒到数秒"，不承诺亚毫秒 | `docs/monitoring/ttft-stage-telemetry.md:190` |
| 57 | 故障矩阵行 B3 普通 429、B4 5xx 在内重试、B14 未知业务码 1314 | `apps/zcode-cli/packages/bootstrap/tests/workflow-fault-matrix.retry.test.ts:201-230` |
| 58 | 故障矩阵行 B5 连接重置、B6 挂起→流空闲超时、B7 可见输出前切断 | `apps/zcode-cli/packages/bootstrap/tests/workflow-fault-matrix.retry.test.ts:283-309` |
| 59 | 矩阵并发轴 W1/W2/W4/W8/W16 与拓扑 S-pipe/S-nest/S-phase | `apps/zcode-cli/packages/bootstrap/tests/helpers/fault-matrix-scripts.ts:83-91` |
| 60 | 每个矩阵 cell 超时 30s，settle 后留 200ms 宽限 | `apps/zcode-cli/packages/bootstrap/tests/helpers/fault-matrix-cells.ts:30,33` |
| 61 | 会话库写 ENOSPC 注入 case 用 rule id `D01-session-history-enospc` | `apps/zcode-cli/packages/adapters/tests/session-store.test.ts:751-776` |
| 62 | 启动期数据库锁不释放时返回结构化超时 | `apps/zcode-cli/packages/adapters/tests/session-store.test.ts:905` |
| 63 | fork 事务每个阶段注入故障都回滚 child 与全部 canonical facts | `apps/zcode-cli/packages/adapters/tests/session-store.test.ts:1777` |
| 64 | 权限拒绝：sed 在执行前被拒并发出 denial，不再请求审批 | `apps/zcode-cli/packages/core/tests/bash-permission.test.ts:416` |
| 65 | 工具超时：排队 120ms 的工具在 60ms 超时下仍成功，排队不计时 | `apps/zcode-cli/packages/core/tests/tool-deadline.test.ts:189` |
| 66 | 超长上下文：compact prompt 过长时丢弃更早轮次重试摘要 | `apps/zcode-cli/packages/core/tests/runtime-compact.test.ts:2995` |
| 67 | 并发会话：同一 runtime 上并发 prompt turn 排队 | `apps/zcode-cli/packages/core/tests/runtime-tool-loop.test.ts:1350` |
| 68 | Windows 路径：能匹配带引号的 Chromium profile 路径且不误伤相邻目录 | `packages/desktop/test/e2eProcessCleanup.test.ts:290` |
| 69 | Windows 路径：HOME 匹配兼容反斜杠与斜杠归一 | `packages/desktop/test/e2eProcessCleanup.test.ts:435` |
| 70 | 平台不可验的行为显式 skip 并写明由 CI 承担，如 Windows 无符号链接权限 | `packages/desktop/test/devElectronAppBundle.test.ts:88-89` |
| 71 | bug 台账格式：规格/复现/根因/代码/回归/证据六段式 | `docs/issues/e2e-promotion/01-project-create-telemetry-source.md:5-14` |
| 72 | 台账状态行用 `Status:`，取值含 needs-triage/in-progress/done 等 | `docs/agents/issue-tracker.md:9` |
| 73 | Issue 用本地 Markdown，路径 `docs/issues/<feature-slug>/<NN>-<slug>.md` | `docs/agents/issue-tracker.md:8` |
| 74 | 覆盖审计目标是把 case 数量从人工口头统计变成可重复机械检查 | `docs/testing/conversation-session-case-coverage-audit.md:3` |
| 75 | 审计命令 `--check` 查口径一致，`--require-complete` 才是最终覆盖门禁 | `docs/testing/conversation-session-case-coverage-audit.md:33-40` |
| 76 | 审计刻意不挂 test/pre-push，因为转正期间文档常处于过程态 | `docs/testing/conversation-session-case-coverage-audit.md:25` |
| 77 | 只有引用实际通过 run 的 artifact 才能把矩阵行标 covered | `.agents/skills/e2e-case-lifecycle/SKILL.md:38` |
| 78 | 转正把写文件当一次事务，audit 失败则回滚 spec/fixture/manifest/矩阵 | `.agents/skills/e2e-case-lifecycle/SKILL.md:82-87` |
| 79 | 退役证据要在每处写 `retired:原路径`，不能只在顶部说明 | `docs/testing/unit-test-quality.md:54` |
| 80 | E2E 改动收尾必跑三条：typecheck:e2e、typecheck、lint | `.agents/skills/e2e-case-lifecycle/SKILL.md:165-171` |
| 81 | 根 AGENTS.md 嘱咐：交互改动先维护 E2E 再改实现 | `AGENTS.md:44` |
| 82 | 根 AGENTS.md 嘱咐：必须执行 typecheck 与 lint 并报真实结果 | `AGENTS.md:48` |
| 83 | CLI AGENTS.md 嘱咐：改动 tool 前先读并更新 00-tool-change-chain | `apps/zcode-cli/AGENTS.md:8` |
| 84 | CLI AGENTS.md 嘱咐：测试 case 是关键，能证明结果符合预期 | `apps/zcode-cli/AGENTS.md:9` |
| 85 | MR 变更 spec 的 Windows E2E 自动 job：只跑改动 spec，allow_failure | `docs/testing/conversation-session-automatic-e2e-ci.md:34-42` |
| 86 | MR 上 case 失败会在 after_script 里给 MR 加 Draft 并评论 | `docs/testing/conversation-session-automatic-e2e-ci.md:55-64` |
| 87 | `prepare` 钩子自动装 husky，因此 pre-push 跟着 install 一起生效 | `package.json:20` |
| 88 | 仓库不含 benchmark 脚本，CLI 文档自认 benchmark 评分协议仍须单独适配 | `apps/zcode-cli/docs/usage/13-automation.md:3` |
| 89 | 根目录不再提供 `pnpm test` | `package.json` 的 `scripts` 无 `test` 键（本次实测 `ConvertFrom-Json`；测试入口只剩 `test:e2e`（`:27`）、`test:engineering`（`:81`）等分类脚本） |
| 90 | E2E spec 757 个文件、manual-review 163 个；含 `.skip` 的文件 18 个（manual-review 内 7 个），正式集合 594 个 | 统计：`packages/desktop/test/e2e` 递归 `*.test.ts`/`*.spec.ts` 计 757，路径含 `manual-review` 的 163，`\.skip\b` 命中 18/7（统计时点 `fec97590`） |
| 91 | 能离线直接打开的 HTML 只有 Istanbul 覆盖率报告；E2E viewer 必须先起 Vite 服务 | `docs/testing/desktop-e2e-reporting.md:42`（`coverage/ui-renderer-html/index.html`）、`:52-64`；`packages/e2e-report/package.json:17,24` |
| 92 | 仓库没有 post-edit / post-task hook，唯一的 husky hook 是 pre-push | `.husky/` 下只有 `pre-push` 一个文件（本次 `Get-ChildItem .husky -Force`）；`package.json:20` 的 `prepare` 只装 husky 与构建 CUA |

## 4 三维覆盖：正常 / 异常 / 边界

ZCode 不按"三维"命名，但三类的落点很清楚：正常路径靠 E2E 正式 case，异常路径靠故障矩阵和注入器，边界靠参数化表驱动用例。

**正常路径**——容器 smoke 集合只验证"Electron 能在虚拟显示里启动主窗口并创建默认工作区"，加 `upstream-provider.test.ts` 验证 DeepSeek 走 fixture 回放（`docs/testing/desktop-e2e-container.md:11-20`）。业务语义的正常路径在正式 E2E 里，靠 case catalog + coverage matrix 登记（`docs/conversation-session-case-catalog.md` 4637 行，`docs/testing/conversation-session-e2e-coverage-matrix.md` 5470 行）。

**异常路径**——这是 ZCode 做得最系统的一块。故障矩阵把"故障类型 × 并发/拓扑形状 × apiFormat"做成笛卡尔积，用 `it.each` 展开成用例：B3 普通 429、B4 5xx、B14 未知业务码 1314 都断言"completed、失败数 = N、请求数 = 逻辑请求数 + N"（`workflow-fault-matrix.retry.test.ts:232-266`）；B5 连接重置、B6 挂起→流空闲超时、B7 可见输出前切断分别对应传输层三种断法（`:283-309`）。决策 25 允许"可见输出前切断后重试"，但 B7 的全量行特意多跑一次 `openai-chat-completions` 格式（`:309`），说明作者把"哪种 wire 允许重试"当独立变量。另外三个文件分轴：`workflow-fault-matrix.lifecycle.test.ts` 管 3008 忙/生命周期，`workflow-fault-matrix.stop.test.ts` 管停止语义，`fault-matrix-harness.test.ts` 保装置自身正确。

**边界**——超长上下文有 `runtime-compact.test.ts:2995`（compact prompt 过长时丢更早轮次重试）；超长输入有 `tool-perf.test.ts:45`（超长命令不进完整 parser，也不伪造命令数量）；并发有 `runtime-tool-loop.test.ts:1350`（同一 runtime 上并发 prompt turn 排队）；Windows 路径有 `e2eProcessCleanup.test.ts:290,435`（带引号 profile 路径、HOME 斜杠归一）；平台做不到的显式 skip 并写清由谁承担（`devElectronAppBundle.test.ts:88-89`）。磁盘满/权限拒绝不靠真实环境，走 `ZCODE_E2E_FS_FAULTS` 注入（D01 ENOSPC 的用例在 `session-store.test.ts:751-776`）。

一处需要点明的诚实边界：注入能力已经接进 provider config、settings、SQLite open/history、workspace 写入、artifact、CLI 日志、desktop main 日志共 9 个入口，但 D01–D05 五个产品级 case 全部还是 `decision-needed`，文档明确写"不能因为具备注入能力就算产品 case 已覆盖"（`docs/testing/e2e-fs-fault-injection.md:103`）。

## 5 回归沉淀：从 bug 到用例的链路

链路是四段，每段都有落盘物：

1. **bug 台账**：131 个 Markdown 文件放在 `docs/issues/<slug>/`，每条固定写六样——规格（case catalog ID）、复现、根因、代码位置、回归用例路径、证据 run 目录。范例见 `docs/issues/e2e-promotion/01-project-create-telemetry-source.md:5-14`，其中"回归"直接指向 `conversation-session-create-telemetry.test.ts` 并写明"保留失败断言"，"证据"指向 `.e2e-artifacts/<run-id>/`。状态用 `Status:` 行，取值 `needs-triage`/`needs-info`/`ready-for-human`/`wontfix`/`in-progress`/`done`（`docs/agents/issue-tracker.md:9`）。
2. **case 台账**：catalog 登记"产品语义要不要这个 case"，coverage matrix 登记"当前有没有证据、证据是什么"。矩阵行标 `covered` 的硬条件是有一次通过的 run artifact（`.agents/skills/e2e-case-lifecycle/SKILL.md:38`），不满足只能 `partial`/`failing` 并写"blocked by …"。
3. **机械审计**：`node scripts/audit-conversation-session-case-coverage.mjs --check` 校验 catalog、coverage matrix、fault catalog、decision backlog、worksheet、回答草稿与生成 Markdown 之间的统计口径一致（`docs/testing/conversation-session-case-coverage-audit.md:3,33-40`）；`--require-complete` 才是最终门禁，还有未决产品 case 就失败。它有一条自我约束：注入根目录的环境变量必须在 `NODE_TEST_CONTEXT` 下才接受，防止生产进程把审计指向空目录静默跳过（`scripts/audit-conversation-session-case-coverage.mjs:31-36`）。审计不挂 pre-push，理由是转正期间文档常短暂不一致，挂上去会让每次提交都撞过程态门禁（`docs/testing/conversation-session-case-coverage-audit.md:25`）。
4. **快照策略：没有快照**。全仓库 `.snap` 文件 0 个；等价手段是"逐字节 + 哈希定格"，例如冷恢复断言 initial frame 恒为 157745 bytes、snapshot SHA-256 恒为 `5c8290e…`（`docs/performance/v4-conversation-cold-hydration.md:280-282`），以及故障矩阵每 cell 断言请求数与状态事件计数（`workflow-fault-matrix.retry.test.ts:246-253`）。这样做的代价是改一处行为要改断言常量，好处是不会出现"一键更新快照把回归一起盖掉"。
5. **退役证据的标记**：被删掉的历史单测不能继续算覆盖，矩阵里每处要写 `retired:原路径`，且状态行改成 `unit-retired`/`missing`（`docs/testing/unit-test-quality.md:49-56`）。这是把"测试被删"和"功能没人测"区分开的强制写法。

## 6 B 层：在这个 harness 里开发时，什么强制、什么只是嘱咐

**强制的（脚本/钩子真正执行，逃不掉）**

| 强制项 | 机制 | 何时触发 |
| --- | --- | --- |
| 工作区必须干净、ref 必须解析到 commit | `scripts/check-push-worktree.mjs` | `git push` |
| lint（oxlint + 架构边界脚本） | `pnpm lint` | push |
| 过时文档措辞检查 | `scripts/check-stale-doc-phrases.mjs` | push |
| DB schema 契约 | `node --test sqlite-schema-contract.test.mjs` + tsx 检查 | push |
| 架构治理与源码规模 | `pnpm test:architecture`、`architecture:check --changed` | push |
| 受影响工程测试 | `test:engineering:affected --scope push` | push |
| MR 改动 spec 的 Windows E2E | GitLab `rules:changes` 自动 job（allow_failure） | MR |
| husky 安装本身 | `prepare` 脚本 | `pnpm install` |

这张表逐行标来源：前 6 行（push 链）来自 `package.json:34` 与 `.husky/pre-push:16`，是真正的门禁；「MR 改动 spec 的 Windows E2E」来自 `docs/testing/conversation-session-automatic-e2e-ci.md:34-42`，MR Draft 机制来自同文件 `:55-64`（都是文档描述，非流水线文件）；「husky 安装本身」来自 `package.json:20`。注意它的边界：**真正的阻断只覆盖 push 这一步**。本地改完不 push，没有 hook 会替你跑测试；`allow_failure` 的 E2E 失败也不阻塞合并。

**嘱咐的（写在提示词/文档/skill 里，模型可能照做也可能不照做）**

- `AGENTS.md:44`："交互改动先维护 E2E 再改实现"；`AGENTS.md:48`："必须执行 `pnpm typecheck` 和 `pnpm lint`，报告真实结果"。
- `apps/zcode-cli/AGENTS.md:8-9`："改动任何 tool 之前必须先阅读并更新 `00-tool-change-chain.md`"、"其次是测试 case 很关键"。
- `.agents/skills/e2e-case-lifecycle/SKILL.md` 整篇是 E2E 的操作手册：什么时候放在 `manual-review/pending`、怎么 capture、怎么 promotion、收尾跑哪三条命令（`:165-171`）。但它头部写着 `disable-model-invocation: true`（`:4`），意味着这条 skill 不会被模型自动加载，要人显式点名。
- `docs/testing/unit-test-quality.md`、`docs/testing/pre-push-hook.md` 属于规格文档，约束的是"什么该做"，不执行任何动作。

**有没有"agent 自动跑测试再交"的流程？** 没有自动化闭环。仓库里能看到的只有：pre-push 跑增量工程测试（`package.json:34`）、`e2e-case-lifecycle` skill 手工列出收尾三命令（`.agents/skills/e2e-case-lifecycle/SKILL.md:165-171`）、以及 MR 阶段的自动 E2E job（勾选 `rules:changes` 才创建，`docs/testing/conversation-session-automatic-e2e-ci.md:34-42`）。没有任何 post-edit / post-task hook 会在 agent 交付前强制跑测试，也没有"测试没跑就不许结束"的机制。

## 7 查不到 / 未确认

1. **CI 配置文件不在这个检出里**。`docs/` 多处引用 `.gitlab/ci/*.yml`（如 `docs/testing/unit-test-quality.md:24`）和 `scripts/ci/push-e2e-report-to-feedback.mjs`（`docs/testing/e2e-failure-artifact-report-upload.md:35`），但本检出没有 `.gitlab/` 目录，`scripts/ci/` 也不存在，`**/.gitlab-ci.yml` 找不到。因此本篇章里所有 CI 相关结论都来自文档描述，不是读到的流水线定义。
2. **git 历史只有一个 squash commit**（`fec97590 chore: sync ZCode source v3.18.2`），看不到"bug 修复 + 回归用例"的成对提交。第 5 节的链路是从文档与台账结构读出来的，不能证明每次修复都真的补了回归。
3. **没有通用 benchmark 脚本**。`scripts/` 下 grep `bench`/`benchmark`/`latency`/`p95` 无命中，根 `package.json` 无 bench 类脚本；性能数字只能从 `docs/performance/` 与 `docs/testing/desktop-e2e-runtime-performance.md` 的历史记录里读，无法复跑。
4. **`apps/zcode-cli/docs/` 里的测试入口未逐一核实**。CLI 侧 33 个 package 各有自己的 `vitest.config.ts` 与 `turbo run test`，本次只核对了 `bootstrap`、`core`、`adapters` 的测试文件与证据，其余 package 的配置与用例没有逐包读。
5. **`test:e2e` 的默认 spec 数量未精确确认**。`listDefaultFormalE2ESpecs()` 是动态发现（`docs/testing/desktop-e2e-runtime-performance.md:25-26`），文档里同时出现 54、55、53 等历史数字；我只统计了目录下 757 个 spec 文件和 163 个 manual-review 文件，正式集合的当前准确条数没拿到。
6. **`skills-lock.json` 与测试无强制关系**。它只登记 4 个外部 skill 的来源与 hash（`skills-lock.json:3-24`：agent-browser / ai-elements / dogfood / electron），没有测试相关条目，不构成门禁。
