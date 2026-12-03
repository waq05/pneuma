# codex 文档交叉验证

验证对象：`01-test-bench.md`、`02-quality-cicd.md`、`03-spec.md`、`04-observability.md`。
源码：`D:\codex\codex`，`main` @ `748ab55ca7`（只读，未运行构建/测试）。
方法：直读文件 + `git log`/grep/计数；每条给文档原引证据与实测结果。

## 0 总判定

- 抽检 **20 条：PASS 17 / FAIL 3 / 无法判定 0**；分布 `01`×4、`02`×4、`03`×6、`04`×6（03/04 为重点）。
- 3 条 FAIL 全部是"数字/唯一性"断言：`02` 的 AGENTS.md 唯一论、`02` 的 7 组 Python 单测、`04` 的"60 多个指标"；四篇的机制描述（schema 生成闭环、CI 分片、span/日志/指标链路）经抽检均与源码一致。
- 本次只验证文档与源码的一致性，不代表对文档"可借鉴价值/写作质量"的评价；未运行任何构建、测试、CI。
- 摘要层：**13 条**摘要断言在各自证据表里找不到支撑行；其中 `01` 的"8 条 regression"连数字也无法复现（实测口径见 §3）。
- 跨篇：4 个重点矛盾源里，3 个可自洽或可解释（CI 数量、基准、规格），**1 个必须改**（04 把本机命令定义成"强制"）；另有多处单篇事实/计数错误（见 §2.5 与 §4）。
- 结论：**有条件放行**。四篇的机制描述经抽检均与源码一致；放行条件是修完 §4 的 P0 三条（都是数字与"唯一"断言，不影响结论骨架）。

## 1 证据抽检明细（20 条）

计数口径：文件数/行数用 `Get-ChildItem` + `Select-String` 实测；"行号"均指 `748ab55ca7` 工作树当前内容，未做行号偏移换算。"文档给的证据"一栏照抄原文，不做改写。

| # | 文档·断言（原引） | 文档给的证据 | 实测结果 | 判定 |
| --- | --- | --- | --- | --- |
| 1 | `01` 摘要4：34 个 crate 的 Cargo.toml 依赖 wiremock | 标"统计"，无表行 | 34 个成员 crate 清单含 wiremock（33 处 `wiremock = { workspace = true }`、1 处直接写版本）；另根 `codex-rs/Cargo.toml:593` 声明 `wiremock = "0.6"`，合计 35 个文件命中 | PASS（口径宜写"34 个成员 crate"） |
| 2 | `01` 证据27：唯一 e2e 基准只跑 `codex --help`，20 个样本 | `codex-rs/cli/e2e_benches/codex_help.rs:14-26` | `:14` 确为 `#[divan::bench(sample_count = 20, sample_size = 1)]`，`:19-24` 起子进程断言退出码 | PASS |
| 3 | `01` 证据29/§5：工具是 divan，没有 criterion | `codex-rs/Cargo.toml:392` | `:392` `divan = "0.1.21"`；174 个自建 Cargo.toml 中 `criterion` 零命中；全仓 benches 目录只有 `utils/image/benches/prompt_images.rs` | PASS |
| 4 | `01` §2.1：app-server 的 `tests/suite/` 有 192 个 `.rs` | 标"统计" | 递归计数 192（顶层仅 6 个，192 来自 `tests/suite/v2/` 子目录），需写清"递归"口径 | PASS（口径需注明） |
| 5 | `02` 摘要2：`format.py` 五组格式化、5 路并行、失败打印组名并以 1 退出 | `scripts/format.py:159-166`、`:204-217` | `:160-166` 恰五组；`:205` `max_workers=len(groups)`（=5）；`:209-216` 打印组名并 `return 1` | PASS |
| 6 | `02` §2.3 表/证据24：`repo-checks` 串 7 个 Python 单测 | `.github/workflows/repo-checks.yml:7-78` | 实际 **6 组** unittest 步骤（`:34-50`：resolve_python_cli_release、releases、verify_pypi_release、codex_package、install、macos-signing） | **FAIL**：正确事实=6 组，引 `.github/workflows/repo-checks.yml:34-50` |
| 7 | `02` 证据59/§2.7：全仓**唯一**的 AGENTS.md 是 `code-mode-host`，根目录没有 | `codex-rs/code-mode-host/AGENTS.md:1-3` | 实际 **3 个**：`code-mode-host/AGENTS.md:1-3`（3 行）、`exec-server/src/sandbox_integrity/AGENTS.md:1-43`（43 行）、`tui/src/bottom_pane/AGENTS.md:1-12`（12 行）；根目录确实没有 | **FAIL**：正确事实=3 个，见上列三处 `文件:行号` |
| 8 | `02` 摘要9/§2.6：无 rollback 脚本、无 kill switch、无 dotrelease | 四目录 grep 零命中 | `.github/scripts`、`scripts`、`docs`、`codex-cli/scripts` 各 0 文件命中 `rollback\|revert`；`dotrelease` 全仓 0 命中 | PASS |
| 9 | `03` 摘要2：`config.schema.json` 280 KB | 无表行 | `codex-rs/core/config.schema.json` = **280,600 B**（十进制 280.6 KB / 274 KiB） | PASS（建议注明 KB 口径） |
| 10 | `03` 摘要4：顶层 103 个配置项，94 个带 `description` | 无表行 | `ConvertFrom-Json` 后顶层 `properties` = **103**，有 `description` = **94** | PASS |
| 11 | `03` 摘要1/证据1-8：`docs/` 主题页全部退化成外链 | `docs/config.md:3-7` 等 | 7 个主题页均为 3-7 行外链；但同类跳板实为 **10 个**（另 authentication/example-config/slash_commands 也是 3 行外链）；`config.md:9-15` 另有 7 行正文（文档证据2 已承认） | PASS（"7 个"低估，"全部"对 config.md 略过头） |
| 12 | `03` 证据34/摘要2：schemars、ts_rs 只在 `#[cfg(test)]` 引入，正常构建用空宏 | `app-server-protocol/src/lib.rs:48-56` | 机制属实，但关键行在 `:54-61`（`:54-56` `cfg(not(test))` 用 noop 宏，`:58-61` `cfg(test)` 才 `use schemars::JsonSchema`/`ts_rs::TS`） | PASS（行号应改 `:54-61`） |
| 13 | `03` 证据52-54：TUI 从 main raw 拉 `announcement_tip.toml`，解析器 8 个单测 | `tui/src/tooltips.rs:16-17`、`:481` 等 8 行 | URL 在 `:16-17`；8 个测试函数起始行 481/524/547/561/589/620/637/666 全部命中（共 8 个 announcement_tip 用例） | PASS |
| 14 | `03` 证据51/摘要8：`CHANGELOG.md` 只有 5 行 | `CHANGELOG.md:1-5` | 文件恰 5 行（标题 + Unreleased + 1 条 issue 条目） | PASS |
| 15 | `04` 摘要1/证据2：追踪与日志 exporter 默认 `none`，仅 metrics 默认 Statsig | `config/src/types.rs:699-701` | `:699 exporter: None`、`:700 trace_exporter: None`、`:701 metrics_exporter: Statsig` | PASS |
| 16 | `04` 摘要4/证据28：指标名"60 多个"集中登记 | `otel/src/metrics/names.rs:3-62` | 全文共 **76** 条 `pub const *_METRIC`（`:3` 起）；`:3-62` 区间只有 **51** 条 | **FAIL**：正确事实=76 条，引 `codex-rs/otel/src/metrics/names.rs:3` 起（或按区间写"前 62 行 51 条"） |
| 17 | `04` 摘要3/证据13：SQLite 日志队列 2048 / 批量 512 / 10 秒 flush | `state/src/log_db.rs:56-58` | `:56 LOG_QUEUE_CAPACITY=2048`、`:57 512`、`:58 10s` | PASS |
| 18 | `04` 摘要5/证据33-35：analytics 队列 256、超时 10s、物理端点、`Some(false)` 不建队列 | `analytics/src/client.rs:93-97`、`:185`、`:403` | `:93 256`、`:94 10s`；`:185` 拼 `/codex/analytics-events/events`；`:403` `(analytics_enabled != Some(false)).then(...)` | PASS |
| 19 | `04` 摘要8/证据53：跑 Codex 的 GitHub Action 已在 `aa5fc5855d` 被移除 | 提交正文 | 提交标题与正文一致（"There are some design issues with this action…"），`.github/workflows/codex.yml` 已删除；但 §2.5 说"该提交**正文**记录了 if 条件与 actor 写权限检查"不准确，那些内容在**被删文件的 diff** 里 | PASS（§2.5 归属需改） |
| 20 | `04` 摘要3/证据19：feedback 4 MiB 环形缓冲、硬编码 Sentry DSN | `feedback/src/lib.rs:61-63` | `:61 DEFAULT_MAX_BYTES = 4 * 1024 * 1024`；`:62-63 SENTRY_DSN = "https://…sentry.io/…"` | PASS |

## 2 跨篇矛盾与修正建议

### 2.1 CI 数量（28 个 workflow）

- 实测 `.github/workflows/*.yml` = **28 个**，`02`「目录下共 28 个 yml」正确（`:62`）；差额解释成立：28 = 12 个质量/CI 入口（blocking-ci、bazel、rust-ci、rust-ci-full、rust-ci-full-nextest-platform、postmerge-ci、repo-checks、sdk、cargo-deny、codespell、blob-size-policy、v8-canary）+ 16 个发布/issue 机器人。
- `02`「7 个 reusable、6 个进 required」正确：`blocking-ci.yml:13-46` 调 7 个，`:55-61 needs` 只有 6 个（不含 bazel）。
- **`01` §6 表写错**：文字写"汇总 **6** 个子 workflow"，括号里却列了 7 个（bazel、blob-size-policy、cargo-deny、codespell、repo-checks、rust-ci、sdk）。改法见 §4-P1-5。
- **`04` §2.5 写错**：fan-in 列表列了 7 个（含 Bazel），但 `needs` 只有 6 个；04 自己在 §4 又写"六个子 workflow"，自相矛盾。改法见 §4-P1-6。

### 2.2 测试与基准（三处是否自洽）

三处**机制自洽**，不矛盾：`just bench-smoke`（`justfile:100-106`）在 `rust-ci` 的 `general` job（`rust-ci.yml:76-79`）里跑，经 `rust-ci` 的 `results`（`:220-258`）进入 `blocking-ci.required`，所以 `02` 说它是 PR 阻塞项成立；它只是 `--test` 跑一遍，不采集数值，所以 `01` 说"测不出回归"也成立；`04` 证据59 叫"性能冒烟入口"同样成立。
但表述会让读者误以为有性能门禁：建议把 `04` 的说法改成"编译/启动冒烟，不采集数值、无回归比较"，并把 `01` 摘要6 的"CI 只跑 just bench-smoke"补全为"`rust-ci`/`rust-ci-full` 的 general job 各跑一次"。

### 2.3 规格（`03` 的 docs 空壳化 vs `02` 的 contributing）

**不互斥**：`02` 恰恰说 `docs/contributing.md` 不是开发指南（证据60、§2.7），与 `03`「顶层 docs 主题页外链化」讲的是同一件事。
但 `03` 摘要1 有三处过头，需改：
1. "docs/ 下 7 个主题页"——实为 **10 个**外链跳板（多出 authentication、example-config、slash_commands）；
2. "人读的规格不在仓库里"——与自家摘要8 的 "`app-server/README.md` 935 行"（实测 935 行）直接冲突；应限定为"配置/沙箱/策略类规格外置"；
3. "因此也没有 markdown 级别的机器校验"——`repo-checks.yml:65-74` 有 prettier、README ToC、ASCII 校验；应改为"只有格式/结构校验，没有内容语义校验"。

### 2.4 门禁强制面（定义不一致，必须改 04）

- `01` 摘要8「强制面全在 CI，本机零强制」与 `02` 摘要1「门禁全在 CI，本地零强制」一致，且与"仓库无 git hook"相符。
- **`04` §4 把 `just fmt-check`、`just test`、`just test-github-scripts` 列为"强制（每次必跑，失败就挡住）"**（`:157`），§5 又说"哪些是强制的：CI 门禁、提交前格式化/测试脚本"（`:182`）。这与 01/02 矛盾：这些只是本机命令，没有任何 hook 强制（`justfile:81-98` 只是 recipe）。另外把 "artifact 上传""`/feedback` 上传"算作"强制"也混淆了"门禁"与"代码路径自动执行"。
- 改法：`04` §4/§5 把本机命令降级为"本机可选命令（嘱咐）"，强制项只列 `blocking-ci.required`（`blocking-ci.yml:48-73`）与 `postmerge-ci.results`（`postmerge-ci.yml:22-40`）。

### 2.5 额外发现（未列入矛盾源，但影响可信度）

- `02` 摘要5「`rust-ci-full`…只在 push main 跑」不准确：`rust-ci-full.yml:2-9` 还有 `**full-ci` 分支触发与 `workflow_dispatch`；`02` 自己的 §2.3 表也漏了这个分支。
- `02` §2.3 表把 `repo-checks` 写成"7 个 Python 单测"（`:69`），实测 6 组（见 FAIL 6）。
- `01` 摘要7 的 "162/200 条带 `## Testing`" 实测成立（近 200 条提交 162 条含该段）；但"8 条 regression"复现不出：全史 `Add regression coverage` 6 条、含 `regression coverage` 9 条、主题含 regression 34 条。且近 200 条里 regression 仅 1 条，与前半句"近 200 条"混在同一窗口，易被误读。

## 3 摘要层无证据支撑的条目

以下条目在对应文档的"证据表"里找不到支撑行（13 条；括号内为实测或补证建议）：

- `01` 摘要1 "没有独立的契约测试层"——缺行（absence 断言，建议补 grep 口径）。
- `01` 摘要4 "34 个 crate 依赖 wiremock"——缺数字行（实测 34，可补 `codex-rs/Cargo.toml:593` + 计数命令）。
- `01` 摘要7 "162 条写 `## Testing`、8 条 regression"——整条无表行；**8 条无法复现**（见 §2.5）。
- `01` 摘要8 "没有 pre-commit hook、没有根 AGENTS.md"——无表行（证据33-36 只讲提示词）。
- `02` 摘要9 "没有回滚脚本、没有 kill switch"——无零命中证据行（实测四目录 0 命中、dotrelease 0，可补）。
- `02` 摘要5 "`rust-ci-full` 只在 push main 跑"——表35 未覆盖 `**full-ci` 分支，且与实际触发不符。
- `03` 摘要1 的 `docs/getting-started.md`、`docs/exec.md`——7 页中这两页无证据行（实测均 3 行外链，结论成立，补行即可）。
- `03` 摘要2 "280 KB"——无表行（实测 280,600 B）。
- `03` 摘要4 "103 项里 94 个带 description"——无表行（实测 103/94）。
- `03` 摘要8 "935 行"——无表行（实测 935 行）。
- `04` 摘要4 "60 多个指标"——无数量行，且数字错（实测 76）。
- `04` 摘要8 "四个提示词模板"——表54-55 只覆盖 `codex-attempt.md`、`codex-rust-review.md`，`codex-review.md`、`codex-triage.md` 无行（实测四份都在）。
- `04` 摘要6 "`redact_secrets` 被用在 `item_builders`"——表23 只证明正则存在，未证明调用点（调用在 `app-server-protocol/src/protocol/item_builders.rs:38`、`:48-58`，§2.6 有、表里没有）。

## 4 必改清单（按优先级）

**P0 事实错误（不改会误导结论）**

1. `02` §2.7（`:124`）+ 证据表 #59：把"全仓只有一个 `codex-rs/code-mode-host/AGENTS.md`"改为"全仓 3 个：`codex-rs/code-mode-host/AGENTS.md:1-3`、`codex-rs/exec-server/src/sandbox_integrity/AGENTS.md:1-43`、`codex-rs/tui/src/bottom_pane/AGENTS.md:1-12`；根目录没有"。
2. `04` 摘要4 + 证据表 #28：把"60 多个"改为"76 条 `pub const *_METRIC`（`codex-rs/otel/src/metrics/names.rs:3` 起）"；若只想描述区间，则写"`:3-62` 有 51 条"。
3. `02` §2.3 表 `repo-checks` 行 + 证据表 #24（另 §2.1 `:122` 也有一处）：把"7 个/7 组 Python 单测"改为"6 组"，引 `.github/workflows/repo-checks.yml:34-50`。

**P1 定义与计数（影响跨篇一致性）**

4. `04` §4（`:154-159`）与 §5（`:182`）：删掉"提交前脚本…强制（每次必跑，失败就挡住）"，改为"本机可选命令（无 hook 强制，跑不跑靠自觉）"；强制只在 CI 门禁，并注明 `blocking-ci.yml:48-73`、`postmerge-ci.yml:22-40`。
5. `01` §6 表第一行（`:196`）：把"汇总 6 个子 workflow"改为"调 7 个 reusable workflow，其中 6 个进 `required`（bazel 为 advisory）"，并补 `blocking-ci.yml:13-46`、`:55-61`。
6. `04` §2.5（`:63`）：fan-in 列表去掉 Bazel，改为"6 个：blob-size、cargo-deny、codespell、repo-checks、rust-ci、sdk（`blocking-ci.yml:55-61`）"。
7. `03` 摘要1：改为"顶层 `docs/` 的 **10 个**主题页已退化为外链跳板（config 页保留 lifecycle hooks 7 行正文）；配置/沙箱/策略类规格外置，仓库内只剩 `app-server/README.md`（935 行）等散文规格与生成型 schema，且只有 prettier/ToC/ASCII 格式校验（`repo-checks.yml:65-74`）"。
8. `02` 摘要5 与 §2.3 表：`rust-ci-full` 触发补 `**full-ci` 分支与 `workflow_dispatch`（`rust-ci-full.yml:2-9`）。
9. `01` 摘要7：把"8 条 regression"换成可复现口径，如"全史 `Add regression coverage` 6 条、`regression coverage` 9 条（统计时点 748ab55ca7）"。

**P2 行号与引用（不影响结论）**

10. `03` 证据表 #34：`lib.rs:48-56` → `:54-61`。
11. `03` 证据表 #32：`check_ci_results.py:3-10` 是 docstring，判定逻辑在 `:18-22`、退出在 `:24-28`，改引 `:18-28`。
12. `04` §2.5（`:60`）：删"该提交**正文**记录了原 `codex.yml` 的 if 条件与 actor 写权限检查"，改为"被删除的 `.github/workflows/codex.yml`（`git show aa5fc5855d`）注释里记录了 if 条件，并留了'未校验 sender 写权限'的 TODO"。
13. `01`/`03` 补 §3 列出的证据行（34 crate、280,600 B、103/94、935 行、162/200 提交、四份提示词模板）。
14. 两处 KB 口径：`280,600 B` 按十进制才是 280 KB（274 KiB）、`208,170 B` 按十进制是 208 KB（203 KiB）；建议在 `01`/`03` 首次出现时注明"按十进制 KB"。

**放行条件**：P0 三条改完即可放行；P1 五条建议同批修（其中第 4 条是唯一的"定义级"矛盾，不修会让读者把 04 的"强制"当成 01/02 的"零强制"）。P2 可在下一轮文档统一整理时处理，不影响现在引用。
