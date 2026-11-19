# 三套 agent harness 的工程能力研究：codex / ZCode / DSH，以及对 numa 的改进建议

> 研究对象：OpenAI Codex（`D:\codex\codex`，main @ `748ab55ca7`）、Z.ai ZCode（`D:\zcode-code\ZCode`，main @ `fec97590`，v3.18.2）、DeepSeek Harness（`D:\deepseek-harness\deepseek-harness`，master @ `e8f7b93a34`，0.2.2-rc.2）。
> 被改进对象：numa / Pneuma（`D:\dsc`，分支 `fix/sandbox-fold-injection`）。
> 方法：12 个研究单元（1 harness × 1 维度）并行执行，每个断言落到 `文件:行号`；再经 3 个交叉验证代理、3 个修正代理、4 个复验代理闭环。**全程只读，未运行任何构建、测试、CI。**

## 0 一页结论

**四维度各自的关键结论（每条都有对应文档与证据行）**

1. **测试与基准：三家的测试都「多」，但能自动判红的排序相反。** 测试规模是 codex（1764 个 insta 快照）> DSH（2721 个 `*.spec.ts`、313 个场景录像）> ZCode（757 个 E2E spec、169 条工程测试清单）；而性能门禁强度是 DSH（10 个 bench 全为 PR 必过，预算 = 参考机 ×2×1.25）> ZCode（1 条 E2E 墙钟硬阈值）> codex（bench-smoke 只验能编译能启动，首 token/工具/压缩/恢复四条路径零基准）。见 `00-对比-1-2.md` §1。
2. **质量门禁的落点决定维护成本，没有免费选项。** codex 把强制全放 CI、本地零钩子，仓库零维护但 PR 可让 main 变红；DSH 的 pre-commit 只做 6 项秒级检查、全矩阵留给 CI，代价是暂存 lint 关掉类型感知；ZCode 用唯一一条 husky pre-push 串 8 步强拦，代价是推送慢、工具链必须本机齐。见 `00-对比-1-2.md` §2.1。
3. **规格必须能被执行，否则会腐烂；三家各找一个机器锚点。** codex 锚在生成物（schemars/ts-rs 生成 schema，fixture 逐字节断言，物理上无法分叉），代价是人读规格搬出仓库；DSH 锚在门禁清单（`doc-sync` 43 个叶子门禁 + 文档词数上限，根 AGENTS.md 实测 2077 词/上限 2080），代价是每加一份文档要维护 manifest；ZCode 锚在 2359 行 `architecture-policy.yaml`（13 类规则、只拦新增违规），代价是 92 条例外的人工债。见 `00-对比-3-4.md` §1。
4. **可观测性的形态由各自的排障故事决定，而 AI 闭环普遍没建成。** codex 有完整 OTel span 与 76 条指标名，但默认不导出、AI 触发器已被删除；ZCode 有 4 层 trace 拓扑 + 15 桶 TTFT histogram + 由业务 ID 派生的 traceId，AI 闭环走到 **L2**（`--apply` 事务 + 台账审计是唯一「机器验证 agent 改动」的实例）；DSH 没有 trace，链路靠 append-only session event（`seq` 单调 + `callId` 配对），AI 闭环断在最后一公里（无 CI AI job）。见 `00-对比-3-4.md` §4。

**对 numa 最重要的三条（完整 19 条见 `numa/improvements.md`）**

- **P0-1**：三层铁律第 1 条（`src/core/` 不碰 ink/electron/react）目前只写在 `docs/development.md:45-46`，`scripts/` 零检查器——这是「嘱咐」而不是「强制」，补一个 `check-core-boundaries.mjs` 进推门。
- **P0-3**：`AGENTS.md:7` 说「check:all 归 CI」，但 `verify.yml` 实际只跑 style/core/ui，`plugin`、`dsh`、`remote` 三条从未上过 CI。
- **4.2**：`/doctor --bundle` 声明取 300 行日志（`bundle.ts:21`），实际只从内存环取 200 行（`log/index.ts:48`），且不读磁盘上已落盘的日志——重启后排障，诊断包会是空的。

## 1 研究方法与边界

**分工。** 12 个单元按「harness × 维度」切开，每个单元一个子代理，互不重叠；每个单元必须交七节文档（结论摘要 / 机制与流程 / 证据表 / 三维覆盖 / 基准或缺口 / 强制 vs 嘱咐 / 查不到）。统一模板在 `_BRIEF.md`，任务矩阵在 `_MATRIX.md`。

**证据纪律。** 每条结论必须落到 `文件:行号`；读不到的写进「查不到」；区分**强制**（脚本/CI/hook）与**嘱咐**（文档/提示词）；不引用未运行得出的数字。这条纪律是本次研究能交叉验证的前提。

**三层验收。** ①内容验收：七节齐全、证据表 ≥15 行、摘要每条有证据；②证据验收：抽检 `文件:行号` 回源码核对；③一致性验收：同一 harness 四篇之间、跨 harness 之间不能互相矛盾。

**已知边界（读结论前必须知道）。**

- **ZCode 的 CI 配置不在检出版本里**：`.gitlab-ci.yml`、`.gitlab/ci/*`、`scripts/ci/` 全部缺失，所有「CI 会跑什么」都属于**文档声称**，不是读到的流水线定义。四篇 ZCode 文档都加了限定词。
- **没有运行任何构建或测试**：耗时、覆盖率百分比、flaky 率、基准实测值一律未验证，结论只谈「有没有机制」，不谈「跑得多快」。
- **研究目录是 untracked**：无法用 diff 证明修正只动了被点名处，只能做点对点核对（已做）。
- **DSH 工作区包数**：374 个 `packages/*/*` 包 + vendor 9 个 = 383，但 `pnpm-workspace.yaml` 全文的工作区成员是 397（还含 `apps/*`、`native/*`、`benchmarks`、`website`、`python/sdk-runtime`），引用时注意口径。

## 2 四维度横向对比

### 2.1 维度 1：自动化测试、性能基准与回归沉淀

| 能力 | codex | ZCode | DSH |
| --- | --- | --- | --- |
| 测试分层 | crate 单测 / 集成 / 真二进制进程 e2e / insta 快照 | 5 层互不替代，刻意不提供统一 `pnpm test` | 8 个 vitest 配置按产物形态切分 |
| 测试替身 | wiremock + SSE 事件构造器；34 个 crate 依赖 wiremock | 假 provider 7 种判决（serve/status/reset/hang/cut/stream_error/delay）+ SSE 逐 event 回放 + FS 故障注入 | `llm-replay` 录制回放 + `llm-mock-server` 24 种具名故障 + 313 个场景录像 |
| 快照 | 1764 个 `.snap`，请求历史归一化（动态值替换、长段压成 `<OMITTED>`） | 0 个快照，改用逐字节 + SHA-256 + 计数断言 | 313 个 `snapshot.yml` |
| 覆盖率门禁 | 无 | 无（E2E 覆盖率默认关闭） | **perFile 四项 100%**，PR 阻塞 |
| 性能基准 | 1 个 divan 微基准 + 1 个只跑 `--help` 的 macrobench | 1 条 E2E 墙钟硬阈值（≤1,036,892ms） | 10 个 bench 目录全为 PR 门禁，预算公式统一 |
| 回归沉淀 | commit body `## Testing` 约定，无脚本校验 | bug 台账 → case catalog → 覆盖矩阵 → 机械审计 | postmortem Guardrails，规则是「引入回归、看它变红、再还原」 |
| 三维覆盖 | 流错误/沙箱拒绝/取消 + 超长上下文/并发/Windows 路径 | 故障矩阵做笛卡尔积、`it.each` 展开 | 逐条点名落表：流中断/审批无人听/ENOSPC/CRLF/非法文件名 |

**读法：** 三家最强的共同资产不是快照也不是覆盖率，而是**「故障可以编程」的测试替身**——这是 e2e 能在离线环境跑、异常场景能穷举的根本。反过来，性能基准是三家差距最大的一项：只有 DSH 把它变成了「会变红的门禁」，另两家要么零基准，要么只有一条墙钟阈值。

### 2.2 维度 2：代码规范、质量检查与 CI/CD

| 能力 | codex | ZCode | DSH |
| --- | --- | --- | --- |
| 静态检查 | rustfmt + clippy（36 条 deny 双写并脚本比对）+ cargo-shear + codespell + prettier + ruff | oxlint **空规则集**，实际只有 `max-lines` 800 + 2 条 Hooks 规则 | oxlint（typeAware）+ jscpd + 82 个 `verify-*.ts` |
| 架构约束 | 3 个精确脚本 + cargo-deny 白名单 | 2359 行策略 yaml（137 模块 / 92 例外 / 13 类规则） | 4 个脚本级约束 + 19 个门禁聚合的依赖图 |
| 本地钩子 | **零**（无 husky/lefthook/pre-commit） | 仅 `pre-push` 串 8 步 | pre-commit 6 项 + pre-push 只 typecheck |
| PR 阻塞项 | 6 个工作流，**无 Rust 测试**（bazel 被移出 required） | 不可证（CI 文件不在检出） | 3 条稳定必需检查，含覆盖率与基准 |
| 发布 | tag + 单写者锁 + 签名 | release-it 改版本 → 人工 approve → validate → publish | 排练天天跑、发布手动点 + 环境审批 |
| 灰度 | 无 | 服务端 `status=3` + `device_mid` | 桌面 feed 按百分比，只许升不许降 |
| 回滚 | **无脚本、无 kill switch** | 人工改 release API 状态 / 装回旧版 | 唯一人工只读脚本，只回写 feed YAML、不动 tag |

**读法：** 三家的「强制」都放在 CI，差别在本地钩子做多重。三家共同的空白是**发布后回滚**——所谓「回滚」实质都是「发新版本止损」，没有一家能做到自动回退。

### 2.3 维度 3：SPEC 工程（约束怎么写成可验证的规格）

| 能力 | codex | ZCode | DSH |
| --- | --- | --- | --- |
| 规格的家 | 人读规格搬去官网外链，仓库内几乎空壳 | 六处分散（`specs/` 1 篇、`docs/specs/` 15 篇、`docs/` 根 289 篇…） | 一个事实一个家（根 AGENTS.md / 子树 AGENTS.md / `docs/subsystems/` / 包 README） |
| 机器校验 | 生成物 + fixture 逐字节断言；没有 markdown 内容校验 | 只有 `check-stale-doc-phrases`（3 条作废措辞） | `doc-sync` 43 个叶子门禁 + 词数预算 + 双语配对 + 589 条类型映射 |
| 可执行规格 | `execpolicy` 里 `match`/`not_match` 是加载时跑的示例 | `architecture-policy.yaml` + 13 类规则判定器 | `gen-*.ts --check` 新鲜度 + 门禁 manifest |
| 规格↔测试 | 靠快照承担契约 | **用例台账**（catalog → matrix → 审计脚本，校验文件存在/有断言/无 skip） | 复盘 Guardrails 回写成测试或门禁 |
| 对 agent 的注入 | 3 个局部 AGENTS.md（根目录没有） | `AGENTS.md` + `.agents/skills/**` + plan mode 计划 | AGENTS.md 由插件注入，全局/项目各 64KB 预算 |

**读法：** 「规格」只有被机器校验时才是真约束。三种锚点分别换来不同的东西：codex 用生成物换「不可能分叉」、DSH 用门禁清单换「文档形状可控」、ZCode 用策略 yaml 换「覆盖面宽」。ZCode 的用例台账是唯一把 spec 与 test 钉到**可审计**的机制，代价是 92 条例外与清单维护。

### 2.4 维度 4：链路追踪、日志、指标与 AI 辅助闭环

| 能力 | codex | ZCode | DSH |
| --- | --- | --- | --- |
| 链路标识 | 标准 OTel span（`app_server.request` → `mcp.tools.call`），**默认不导出** | 4 层 trace 拓扑 + 由 `observationId` 派生的 traceId（不走 W3C 传播） | **无 trace/span**，链路 = append-only session event（`seq` + `callId` 配对 + `parentSession`） |
| 日志落盘 | 默认 SQLite `logs_2.sqlite`；plaintext 需显式配 `log_dir` | Desktop 按天 `.log`、CLI JSONL（直接带 traceId/sessionId） | 不落盘，只有 1000 条内存环 + 启动失败报告 |
| 指标 | 76 条 OTel 指标名，默认 Statsig 上报，可 opt-out | 10 个 Histogram + 2 个 Counter，15 个显式桶，跨进程时钟校准 ≤10ms | token 用量 + `llmMs/toolMs/ttftMs/decodeMs`，无成本 |
| 诊断入口 | rollout JSONL + `/feedback` 打 Sentry | 六类 NDJSON + viewer + `provider-regression` 报告 | `ctx.sessionQuery`（FTS5 + 17 个稳定错误码） |
| AI 闭环 | **断在起点**（触发 workflow 已删） | **L2**：`--apply` 事务 + 台账审计 | **断在最后一公里**（无 CI AI job） |

**AI 辅助闭环四级定义（本次研究自定，用于横向比较）：**
- **L0 无**：没有可机读的失败数据。
- **L1 有人读**：数据机读、人类或 agent 手工读取并定位。
- **L2 机器验**：agent 的改动由脚本事务式校验（不通过就整体回滚）。
- **L3 自动修**：失败自动触发分析 → 改代码 → 复跑验证，全程无人工。

三家的实际位置：ZCode L2（唯一实例是 `e2e-case-lifecycle` 的转正事务）、codex L1、DSH L1。**结论：AI 闭环缺的不是数据，是触发器与归因。**

## 3 三套 harness 的一句话画像

- **codex = 快照帝国 + CI 集中门禁 + 生成物即规格 + 遥测齐全但默认关。** 强项是上下文快照与 wiremock 离线测试；弱项是性能基准与 AI 闭环，且 PR 门禁里没有 Rust 测试（bazel 被移出 required）。
- **ZCode = 显式清单 + 用例台账 + 策略 yaml + 事务式转正。** 强项是异常场景穷举（故障程序 + FS 故障注入）与「spec→test」可审计链路；弱项是 lint 面极窄、CI 配置不在仓库、229/122/92 这类数字容易被误读。
- **DSH = 自建门禁调度器 + 覆盖率/基准双门禁 + 文档预算 + 事件日志即链路。** 强项是把「文档里的话」尽可能变成门禁（43 个 doc-sync 叶子、词数上限 2080）；弱项是没有 trace、日志不落盘、诊断入口是查询 API 而非命令。

## 4 对 numa 的改进建议（摘要）

完整方案（19 条，含现状/对标/改哪个文件/怎么验收/代价）见 [`numa/improvements.md`](numa/improvements.md)，现状基线见 [`numa/00-baseline.md`](numa/00-baseline.md)。分三档：

**P0（3 条，不补就会持续误导）**
1. 把三层铁律第 1 条脚本化：新增 `check-core-boundaries.mjs`，进推门 CI。
2. 补探针孤儿台账：三条 `*-check.mjs` 没有任何门禁引用，等于没跑。
3. 补 CI 覆盖核对：`check:plugin`/`check:dsh`/`check:remote` 从未在 CI 跑过。

**P1（8 条，建议 6 周内分批）** 包括：性能基线先 `--write` 出数两周再决定是否判红（不要一上来就判红，numa 没有独占 runner，会 flake）、修 `/doctor --bundle` 的日志截断、给失败产物定机读契约、trace id 用业务 ID 派生而不是 W3C 传播（ZCode 的方案更适合多进程结构）。

**明确不要抄的（9 条）** 包括：codex 的 31 个 workflow、ZCode 的 2359 行策略 yaml（numa 683 个 TS 文件，维护不起 92 条例外）、DSH 的 100% perFile 覆盖率（会逼出一堆 exclude）。

**需要拍板的三个问题**：①CI 预算（夜跑加三条 check，耗时未知，需先手动计时）；②性能要不要判红；③桌面端要不要做自动更新（现在 `release.yml:142` 是 `--publish never`，做起来 2–3 周）。

## 5 文档索引

**研究主体（12 篇）**

| 维度 | codex | ZCode | DSH |
| --- | --- | --- | --- |
| 1 测试与基准 | [`codex/01`](codex/01-test-bench.md) | [`zcode/01`](zcode/01-test-bench.md) | [`dsh/01`](dsh/01-test-bench.md) |
| 2 规范/质量/CI-CD | [`codex/02`](codex/02-quality-cicd.md) | [`zcode/02`](zcode/02-quality-cicd.md) | [`dsh/02`](dsh/02-quality-cicd.md) |
| 3 SPEC | [`codex/03`](codex/03-spec.md) | [`zcode/03`](zcode/03-spec.md) | [`dsh/03`](dsh/03-spec.md) |
| 4 可观测与 AI 闭环 | [`codex/04`](codex/04-observability.md) | [`zcode/04`](zcode/04-observability.md) | [`dsh/04`](dsh/04-observability.md) |

**横向综合（2 篇）**：[`00-对比-1-2`](00-对比-1-2.md)（维度 1-2 矩阵 + 24 条抽检）、[`00-对比-3-4`](00-对比-3-4.md)（维度 3-4 矩阵 + AI 闭环分级）。

**numa（现状 + 概要 + 详细）**：[`numa/00-baseline`](numa/00-baseline.md)（现状盘点）、[`numa/improvements`](numa/improvements.md)（19 条详细方案）、[`numa/improvement-design`](numa/improvement-design.md)（30 个缺口的概要设计）、[`numa/design/`](numa/design/README.md)（详细设计：总纲 + 四个分册 + 验收设计，审查报告在 `design/verification/`）。

**验收记录（`verification/`）**：

| 文件 | 内容 |
| --- | --- |
| `codex-check.md` / `zcode-check.md` / `dsh-check.md` | 三个交叉验证报告（抽检明细 + 跨篇矛盾 + 必改清单） |
| `codex-fix-log.md` / `zcode-fix-log.md` / `dsh-fix-log.md` / `dsh-struct-fix-log.md` / `numa-fix-log.md` | 修正代理的逐条改动记录 |
| `codex-fix-recheck.md` / `zcode-fix-recheck.md` / `dsh-fix-recheck.md` | 修正后复验（改对没有、有没有改坏） |
| `numa-check.md` | 改进方案的事实与可执行性验证 |
| `修正清单.md` | 汇总的必改条目 |

**推荐阅读路径**：先读本文 §0 与 §2 建立对比框架 → 按维度读 `00-对比-1-2` 或 `00-对比-3-4` → 需要细节时再进单篇 → 最后读 `numa/improvements.md` 决定动手顺序。

## 6 验收结果与已知问题

**抽检总量 126 条**（不含复验），分布：`matrix-eng` 24 条、`codex-check` 20 条、`zcode-check` 18 条、`dsh-check` 18 条、`matrix-spec-obs` 8 条、`numa-check` 10 条、三次修正后复验 28 条。

**命中错误 11 处**（含 2 处重复命中同一事实），全部已修正并复验：

| # | 错误 | 正确事实 | 状态 |
| --- | --- | --- | --- |
| 1 | codex 全仓「唯一 AGENTS.md」 | 3 个（`code-mode-host`、`exec-server/src/sandbox_integrity`、`tui/src/bottom_pane`） | 已改 |
| 2 | codex 指标名「60 多个」 | 76 条 `pub const *_METRIC` | 已改 |
| 3 | codex `repo-checks` 的「7 组 Python 单测」 | 6 组 | 已改 |
| 4 | codex `blocking-ci`「汇总 6 个」 | 调 7 个、其中 6 个进 required | 已改 |
| 5 | codex regression 提交「8 条」/「542 条」 | 按标题 6/9/34 条；按正文 422 条、限段 312 条 | 已改 |
| 6 | ZCode 架构策略「229 个模块」/「229 条例外」 | 137 模块（121 条 `managed: true`）+ 92 例外 = 229 个 `- id:` | 已改（三处） |
| 7 | ZCode `§2.6` 把 CI 行为写成既成事实 | CI 配置不在检出，属文档声称 | 已加限定 |
| 8 | DSH 快照「1974 个提交文件」 | 313 场景 + 1661 其他 = 1974 | 已改 |
| 9 | DSH「traceId/spanId 0 命中」 | `traceId` 2 条（测试夹具）、`spanId` 0；无 span 模型仍成立 | 已改 |
| 10 | DSH「check:coverage」命令 | `test:coverage` | 已改 |
| 11 | numa P0-2「三条 `*-check.mjs` 全仓只命中自身」 | 被 `desktop/shots/_battery.mjs:9` 与 3 份 docs 引用，但无门禁引用 | 已改措辞 |

**已知未清项（不阻塞阅读，但读者要知道）：**

- `dsh/01` 把 374 + vendor 9 = 383 称作「工作区成员」不准确：`pnpm-workspace.yaml` 全文的工作区成员是 397（还含 `apps/*`、`native/*`、`benchmarks`、`website`、`python/sdk-runtime`）。引用时请用「383 个 packages/vendor 包」。
- `dsh/03-spec.md` 原先只有四节（内容并入 §2 的子节），已按复验方案补齐为七节，正文未新增研究。
- ZCode 的 CI 结论永远只能停留在「文档声称」，除非能拿到 `.gitlab-ci.yml` 与 `scripts/ci/`。
- 所有耗时、覆盖率百分比、flake 率均未验证：本次没有运行任何东西。
