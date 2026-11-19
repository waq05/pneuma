# codex · 自动化测试 + 性能基准 + 回归沉淀

> 源码：`D:\codex\codex`，`main` @ 748ab55ca7。所有 `文件:行号` 都来自本仓库实际读到的位置。
> 标「统计」的数字由 grep/计数命令得出（不是仓库原文），口径在该行写明。

## 1 结论摘要

1. 测试分四层：crate 内单测、crate 级集成测试（每个 crate 编出一个测试二进制）、真拉二进制的进程级 e2e（`exec`、`app-server`）、贯穿前三层的 insta 快照断言；没有独立的契约测试层，契约由「请求历史快照」承担。
2. 本地只有两个入口：`just test` 跑 nextest（全量，`--no-fail-fast`）、`just test <args>` 传包名跑局部；两者都强制 `RUST_MIN_STACK=8MiB`（justfile:84-92）。
3. 超时和重试集中写在一个文件：`.config/nextest.toml` 全局 `slow-timeout = { period = "30s", terminate-after = 2 }` + `retries = 1`；重活用 test-group 降并发（.config/nextest.toml:5-6、31-52）。
4. 测试替身以 wiremock 为核心：`start_mock_server()` 起本地 HTTP mock，`TestCodexBuilder::build(&server)` 把 `openai_base_url` 指过去，模型响应由 `sse(vec![ev_*])` 拼成 SSE 事件流；34 个成员 crate 的 Cargo.toml 依赖 wiremock（统计）。
5. 「离线」不等于「不碰网络」：mock server 绑 `127.0.0.1`，而 codex 自己的沙箱会禁网，所以每个联网用例头部都写 `skip_if_no_network!` 自查并直接 return（core/tests/common/lib.rs:617-635）。在 agent 沙箱里跑出来的「绿」缺一大块。
6. 性能基准基本空白：全仓库只有 1 个 divan 微基准（图片编码，`utils/image/benches/prompt_images.rs`）和 1 个 Bazel e2e macrobench（只会跑 `codex --help`，`cli/e2e_benches/codex_help.rs:14`）；没有 criterion，CI 只跑 `just bench-smoke`（能编译、能启动一遍），测不出任何数值回归。首 token、工具调用、上下文压缩、会话恢复这四条关键路径彻底没有基准，启动也只有一个 `--help` 的弱代理。
7. 回归沉淀靠三样：commit body 的 `## Testing` 段（近 200 条提交里 162 条写了，统计）、专门的 `Add regression coverage for ...` 提交（统计时点 748ab55ca7，按提交标题数：以 `Add regression coverage` 开头 6 条、标题含 `regression coverage` 9 条；若按提交正文数，不分大小写匹配 `Add regression coverage` 的有 422 条、限定在 `## Testing` 段内的有 312 条）、以及快照。快照用 `cargo insta` 更新，未提交的产物由 `check-clean-worktree` 动作在 CI 里拦下。
8. 强制面全在 CI，本机零强制：仓库没有 pre-commit hook（`.git/hooks` 只有 `*.sample`）、没有根 `AGENTS.md`、没有测试策略文档。B 层几乎只剩「agent 能跑测试」，没有「agent 必须跑测试」。

## 2 机制与流程

### 2.1 四层测试与入口

| 层 | 位置 | 规模（统计） | 怎么跑 |
| --- | --- | --- | --- |
| crate 内单测 | `codex-rs/*/src/**/*_test.rs`、`*_tests.rs`、`tests.rs`、`#[cfg(test)]` 内联模块 | 按 `core/BUILD.bazel:47-58` 的 glob 口径收集 | `cargo nextest run -p <crate>` |
| 集成测试 | crate 根的 `codex-rs/*/tests/`；全仓库共 62 个名为 `tests` 的目录（统计，包含 `src/` 内的单测模块目录） | core 的 `tests/suite/` 有 284 个 `.rs`（统计）、app-server 的 `tests/suite/` 有 192 个（统计） | 同上；每个 crate 只编出一个测试二进制 |
| 进程级 e2e | `exec/tests/`、`app-server/tests/`、`cli/tests/app_server_daemon/` | 见各 crate | `codex-exec` / `codex-app-server` 真子进程 |
| 快照断言 | 不是独立目录，是上面各层里的 `insta::assert_snapshot!` | 1764 个 `.snap`（统计），1557 个调用点（统计） | 跟着所属测试一起跑 |

集成测试的聚合方式值得单独说一句：`core/tests/all.rs:3-7` 明确写着「Single integration test binary that aggregates all test modules」，把所有 `tests/suite/*.rs` 作为模块挂进一个叫 `all` 的二进制。因此 core 的快照文件名统一是 `all__suite__scenarios__...` 前缀——二进制名进了快照名。

### 2.2 跑法与并行策略

本地（justfile:84-92）：

```bash
RUST_MIN_STACK=8388608 NEXTEST_PROFILE=local cargo nextest run --no-fail-fast "$@"
```

- `RUST_MIN_STACK` 提到 8 MiB：TUI 与深递归解析在默认 2 MiB 下会栈溢出。
- `NEXTEST_PROFILE=local` 只继承 default，差别在 app-server 集成测试本地允许 4 个并发（.config/nextest.toml:78-82）。
- `--no-fail-fast`：一次跑完所有用例，不因首个失败中断。注释里还专门写「Workspace crate features are banned, so there should be no need to add `--all-features`」（justfile:84-85），把 `--all-features` 这条耗时路堵住。

CI 里的双层分片：

- nextest 侧：每个平台先 `archive` 一次编译产物，再拆 4 个 shard，用 `--partition "hash:N/4"` 按测试名哈希分（rust-ci-full-nextest-platform.yml:305-308、393-400）。Windows 额外固定 `--test-threads 8`（rust-ci-full.yml:539、557）。
- Bazel 侧：core 单测 `test_shard_counts = { "core-all-test": 16, "core-unit-tests": 16 }`（core/BUILD.bazel:38-41，这个数字就是本仓库 HEAD 提交改的，从 8 提到 16）；Windows 交叉编译测试在 PR 上拆 4 个 shard（bazel.yml:135-149、187-204）。

超时有三道：

1. nextest 单用例：默认 30s 无输出即警告、连续 2 个周期后强杀；重活 override 到 `1m × 2/3/4`（.config/nextest.toml:5、11、16、22、54-120）。
2. GH job：test shard 60 分钟、archive 60 分钟、clippy 30 分钟（rust-ci-full-nextest-platform.yml:55、295；rust-ci-full.yml:160）。
3. Bazel：`--test_verbose_timeout_warnings`（bazel.yml:102），并把实测耗时写进权重表用于分片。

耗时量级在仓库里有记录：`.github/scripts/windows_bazel_test_durations.tsv` 存了每个 Bazel target 的 Windows 秒数权重，最慢的 `//codex-rs/core:core-all-test-windows-cross` 是 3162 秒（约 53 分钟），`//codex-rs/app-server:app-server-all-test-windows-cross` 2835 秒，`//codex-rs/tui:tui-unit-tests` 1003 秒。注释写「Seeded from 24 successful public openai/codex Windows job logs across six main runs」。这份表被 `select_windows_bazel_targets.py:10-33` 读来做负载均衡。

### 2.3 环境依赖（这是 codex 测试最容易踩坑的地方）

- Linux：`build-essential pkg-config libcap-dev libasound2-dev bubblewrap`（rust-ci-full-nextest-platform.yml:89-97）。
- Linux 还要一个预编译 helper：`codex-linux-sandbox`，CI 在 archive 阶段单独 `cargo build -p codex-linux-sandbox` 再通过 `CARGO_BIN_EXE_codex-linux-sandbox` 环境变量喂给测试（rust-ci-full-nextest-platform.yml:203-227、406-413）。
- Windows 同理，要 `codex-windows-sandbox-setup.exe` 和 `codex-command-runner.exe`（rust-ci-full-nextest-platform.yml:385-391、414-422）。
- 远程模式：`CODEX_TEST_ENVIRONMENT=docker` 会走 `scripts/test-remote-env.sh` 起 Docker 容器（rust-ci-full-nextest-platform.yml:335-345），测试代码里对应 `build_with_auto_env`（core/tests/common/test_codex.rs:645-651）。
- 语音：`third_party/voice/cargo-ci` 提供运行时，路径通过 `voice-runtime-path.txt` 传给测试（rust-ci-full-nextest-platform.yml:196、369-370）。

### 2.4 测试替身：为什么能离线跑

三层替身，按粒度从粗到细：

1. **HTTP mock（wiremock）**：`start_mock_server()` 建一个 `MockServer`，并预先挂一条 `/models` 响应让客户端拉模型列表时也不出网（core/tests/common/responses.rs:1264-1274，注释原文「Provide a default `/models` response so tests remain hermetic when the client queries it.」）。
2. **SSE 事件拼装**：`sse(vec![...])` 把若干个 `ev_*` 事件序列化成 `text/event-stream` 文本，`mount_sse_once` 挂一次（responses.rs:798、1192-1212）。事件构造函数把 Responses API 的全部形状都封好了：`ev_function_call`、`ev_custom_tool_call`、`ev_apply_patch_custom_tool_call`、`ev_reasoning_item`、`sse_failed` 等（responses.rs:1016-1128）。
3. **整套运行时 fixture**：`TestCodexBuilder` 把临时 `CODEX_HOME`、临时 cwd、mock base_url、模型目录、auth 全配好，`build()` 直接返回一个可用的 `TestCodex`（core/tests/common/test_codex.rs:622-634、1105-1114）。

另外还有两个更重的替身：

- **进程级**：`codex-exec` 用 `assert_cmd` 真拉编译好的二进制，通过 `-c openai_base_url=...` 指到 mock（core/tests/common/test_codex_exec.rs:12-29）；`app-server` 起真 JSON-RPC 子进程（app-server/tests/common/test_app_server.rs:149、279）。
- **WebSocket**：自己起 `tokio_tungstenite` 服务端，一个连接喂一串请求/事件序列（responses.rs:1276-1305），用来测 realtime 会话。

`TestCodex` 还内置了「提交一轮并等结束事件」的便捷方法 `submit_text_turn`（test_codex.rs:1166-1177），所以绝大多数用例读起来就是「挂响应 → 提交一句话 → 断言事件」。

### 2.5 快照：这套体系真正的重心

`.snap` 分布：tui 1514 个、core 的 `tests/suite/snapshots` 180 个（统计）。core 那一块的机制最值得抄：

`common/context_snapshot.rs` 把「实际发给模型的请求历史」渲染成确定性文本再快照。模块注释原文：「Capturing and grouping requests only decides which input items are new. All entry points render items with the same formatter, which then normalizes volatile text or replaces routine context blocks according to the caller's options.」（context_snapshot.rs:1-5）。具体手段：单行最长 160 字符（:24）、动态值（路径、ID）归一化、长段落替换成 `<OMITTED N LINES; ~K TOKENS; hash=...>`、已知的固定段替换成 `<PERMISSIONS_INSTRUCTIONS>` 这类标签（:33-47）。

产物样子（`all__suite__scenarios__compaction__remote_slash_compact.snap`）是按窗口组织的请求 diff：`## Window 1` / `-- request 1 (turn; Before /compact) --` / 每个 item 一行摘要。多轮、压缩、恢复的上下文变化全在这一个文件里可读可 diff。

这套东西带来的能力是：`scenarios.rs`（208,170 字节，按十进制 KB 记作 208 KB / 203 KiB，模块注释「Multi-turn Astra scenarios snapshot the model-visible request history of shipped features.」，scenarios.rs:1）能用几十个用例覆盖「压缩前后上下文对不对」「fork 有没有带上父上下文」「工具目录变更有没有正确进入请求」，而且以后加新模型请求字段时，快照会主动爆红。

### 2.6 失败处理链

单个用例失败 → nextest 重试 1 次（.config/nextest.toml:6）；仍失败 → 该 shard step 失败 → `verify tests passed` 步骤显式 `exit 1`（rust-ci-full-nextest-platform.yml:453-457）→ `result` job 检查 shard 结果全绿（:459-471）。JUnit 报告无论成败都上传（:433-439）。

汇总门禁由 `check_ci_results.py` 统一裁决：它把 `toJSON(needs)` 里的每个依赖结果挨个看，**跳过（skipped）和取消（cancelled）都当失败**，只有显式 success 才放行（check_ci_results.py:14-30）。文件注释写明了理由：「Treat skipped and cancelled dependencies as failures too: for a required fan-in job, only an explicit success is safe to accept.」两个入口共用这一个脚本：`blocking-ci.yml:70-73` 和 `postmerge-ci.yml:37-40`。

## 3 证据表

| # | 事实（一句话） | 证据（路径:行号） |
| --- | --- | --- |
| 1 | 本地测试入口是 nextest，带 8 MiB 栈与 local profile | `justfile:84-92` |
| 2 | 全局超时 30s×2 周期、重试 1 次 | `codex-rs/.config/nextest.toml:5-6` |
| 3 | app-server 集成测试在 CI 里被压到单线程，本地放宽到 4 | `codex-rs/.config/nextest.toml:31-40`、`:72-82` |
| 4 | Windows 沙箱账户类用例被串行化以免耗尽会话/桌面资源 | `codex-rs/.config/nextest.toml:90-105` |
| 5 | mock server 预挂 `/models` 保证客户端查询也不出网 | `codex-rs/core/tests/common/responses.rs:1264-1274` |
| 6 | SSE 事件用构造函数拼，失败响应也有专门构造器 | `codex-rs/core/tests/common/responses.rs:798`、`:1016-1128` |
| 7 | `TestCodexBuilder::build` 把 base_url 指向 mock server | `codex-rs/core/tests/common/test_codex.rs:622-634` |
| 8 | `TestCodex` 结构体持有临时 home/cwd 与 CodexThread | `codex-rs/core/tests/common/test_codex.rs:1105-1114` |
| 9 | 禁网沙箱下联网用例自行跳过 | `codex-rs/core/tests/common/lib.rs:617-635` |
| 10 | core 集成测试聚合成单个 `all` 二进制 | `codex-rs/core/tests/all.rs:3-7` |
| 11 | 请求历史快照器会归一化动态值并截断长段 | `codex-rs/core/tests/common/context_snapshot.rs:1-5`、`:24-54` |
| 12 | 快照入口是 `format_context_snapshot` / `format_request_history_snapshot` | `codex-rs/core/tests/common/context_snapshot.rs:273`、`:285` |
| 13 | scenarios 模块的定位就是快照「已发布特性的模型可见请求历史」 | `codex-rs/core/tests/suite/scenarios.rs:1` |
| 14 | PR 阶段 rust-ci 的 general job 跑 fmt + 基准冒烟 | `.github/workflows/rust-ci.yml:59-79` |
| 15 | rust-ci 只对 `codex-rs/**` 或 workflow 改动触发，并只认 `results` job | `.github/workflows/rust-ci.yml:38-53`、`:220-263` |
| 16 | full CI 按平台拆 5 个 nextest 任务，Windows 固定 8 线程 | `.github/workflows/rust-ci-full.yml:483-559` |
| 17 | 每个平台先 archive 再按 hash 四分片，失败用例重跑不了 | `.github/workflows/rust-ci-full-nextest-platform.yml:291-308`、`:393-400` |
| 18 | 测试 step 的环境变量含 8 MiB 栈与 leak 检测 | `.github/workflows/rust-ci-full-nextest-platform.yml:426-431` |
| 19 | 分片失败有显式兜底步骤把 step 判红 | `.github/workflows/rust-ci-full-nextest-platform.yml:453-457` |
| 20 | PR 上 Bazel 直接 `bazel test //...`，排除 argument-comment-lint tag | `.github/workflows/bazel.yml:84-110` |
| 21 | core 单测在 Bazel 侧拆 16 个分片、打 `no-sandbox` tag | `codex-rs/core/BUILD.bazel:38-46` |
| 22 | blocking-ci 用一个 required job 汇总，交给 Python 脚本裁决 | `.github/workflows/blocking-ci.yml:48-73` |
| 23 | 汇总脚本把 skipped/cancelled 也判为失败 | `.github/scripts/check_ci_results.py:14-30` |
| 24 | 每个 CI job 结束都检查工作树是否被测试污染 | `.github/actions/check-clean-worktree/action.yml:7-19` |
| 25 | 基准冒烟命令 = 跑一遍所有 bench target 的 `--test` 模式 | `justfile:100-106` |
| 26 | e2e macrobench 走 Bazel，标记 manual，只有 1 个成员 | `codex-rs/BUILD.bazel:22-29`、`codex-rs/cli/BUILD.bazel:57-60` |
| 27 | 唯一 e2e 基准只跑 `codex --help`，20 个样本 | `codex-rs/cli/e2e_benches/codex_help.rs:14-26` |
| 28 | 唯一的 crate 级 bench 是 divan 写的图片编码 | `codex-rs/utils/image/benches/prompt_images.rs:39-64` |
| 29 | 工作区 bench 工具是 divan，不是 criterion | `codex-rs/Cargo.toml:392` |
| 30 | ci-test profile 只是减小二进制体积以缓解磁盘压力 | `codex-rs/Cargo.toml:674-677` |
| 31 | Windows 开发机启动脚本会装 cargo-insta 供快照测试 | `codex-rs/scripts/setup-windows.ps1:217-224` |
| 32 | 文档里教人跑 `just test`，并建议先用 `-p` 跑局部 | `docs/install.md:44-47` |
| 33 | Codex 的 Rust PR 评审提示词只审断言风格，不要求跑测试 | `.github/codex/labels/codex-rust-review.md:23-27` |
| 34 | 评审提示词自己承认「多半没有网络访问」 | `.github/codex/labels/codex-rust-review.md:135` |
| 35 | 给 agent 修 issue 的提示词只要求开 PR，没提测试 | `.github/codex/labels/codex-attempt.md:1-3` |
| 36 | 外部不接受代码 PR，改动全部来自内部镜像 | `docs/contributing.md:5` |
| 37 | 34 个成员 crate 的 Cargo.toml 依赖 wiremock，根 workspace 声明版本 | `codex-rs/Cargo.toml:593`；统计：`codex-rs/**/Cargo.toml` 共 174 个，其中 34 个成员 crate 命中 `wiremock`（33 处 `wiremock = { workspace = true }`、1 处直接写版本），加根 1 个共 35 个文件命中（统计时点 748ab55ca7） |
| 38 | 仓库没有独立的契约测试层，也没有契约测试框架依赖 | 统计：全仓 Cargo.toml 里 `pact`/`contract-test` 零命中；契约由请求历史快照承担（见证据 10-13）（统计时点 748ab55ca7） |
| 39 | 近 200 条提交里 162 条带 `## Testing` 段 | 统计：`git log -n 200` 取提交正文，162 条含 `^## Testing` 行（统计时点 748ab55ca7） |
| 40 | regression 提交的三种口径 | 统计（统计时点 748ab55ca7，按提交标题）：以 `Add regression coverage` 开头 6 条、标题含 `regression coverage` 9 条、标题含 `regression` 34 条；按提交正文匹配：不分大小写 422 条、限定 `## Testing` 段内 312 条 |
| 41 | 仓库没有 git hook，也没有根 `AGENTS.md` | 统计：`.git/hooks` 只有 `*.sample`；`.pre-commit-config.yaml`/`lefthook.yml`/`.husky/` 均不存在；递归查找 `AGENTS.md` 只有 3 个子目录级（`code-mode-host`、`exec-server/src/sandbox_integrity`、`tui/src/bottom_pane`）、根目录没有（统计时点 748ab55ca7） |

## 4 三维覆盖：正常 / 异常 / 边界

### 正常流程

- `codex-rs/core/tests/suite/tool_harness.rs:65` `exec_command_tool_executes_command_and_streams_output`——挂两条 SSE（第一条返回 function_call，第二条返回最终消息），断言工具真执行、输出被流式采集。这是最典型的「一轮工具调用」模板。
- `codex-rs/app-server/tests/suite/` 下 192 个文件（统计）覆盖 JSON-RPC 全流程；`core/tests/suite/scenarios_*.rs` 覆盖多轮压缩/恢复/fork。

### 异常场景

模型报错与流中断：

- `core/tests/suite/stream_no_completed.rs:27` `retries_on_early_close`——SSE 提前关闭时的重试。
- `core/tests/suite/stream_no_completed.rs:110` `connection_failure_pauses_retry_budget_until_provider_is_reachable`——连接失败的退避。
- `core/tests/suite/stream_error_allows_next_turn.rs:21` `continue_after_stream_error`——一次流错误不能把会话搞死。
- `exec/tests/suite/server_error_exit.rs:10` `exits_non_zero_when_server_reports_error`——进程级验证非零退出码。

沙箱拒绝：

- `core/tests/suite/exec_policy.rs:247` `never_complex_forced_rm_denial_explains_why_the_command_was_rejected`——拒绝时要说清原因。
- `exec/tests/suite/sandbox.rs:356` `sandbox_blocks_first_time_dot_codex_creation`——沙箱真的挡住了写入。

取消与中断：

- `core/tests/suite/startup_cancellation.rs:55` `cancelled_resume_releases_writer_while_mcp_startup_is_pending`——启动阶段取消要放锁。
- `core/tests/suite/abort_lifecycle.rs:57` `abort_lifecycle_finishes_before_terminal_event`——abort 钩子必须在终止事件之前完成。

### 边界条件

- 超长上下文/截断：`core/tests/suite/truncation.rs:139` `tool_call_output_exceeds_limit_truncated_chars_limit`、`:216` `tool_call_output_exceeds_limit_truncated_for_model`；压缩阈值相关见 `core/tests/suite/token_budget.rs:197`。
- 并发：`core/tests/suite/tool_parallelism.rs:80` `native_v2_tool_calls_with_the_same_id_run_in_parallel`、`:117` `shell_tools_run_in_parallel`。
- 空输入：`core/tests/suite/realtime_conversation.rs:2935` `conversation_uses_empty_instructions_for_null_or_empty_prompt`。
- Windows 路径：`codex-rs/utils/path-uri/src/tests.rs:106` `file_uri_parses_a_windows_path_on_any_host`、`:119` `file_uri_normalizes_windows_drive_letter_case`、`:374` `file_uri_fallback_round_trips_non_unicode_windows_paths`。这组用例刻意在任意宿主上解析 Windows 路径，所以 Linux CI 也能跑出 Windows 语义的回归。
- `core/tests/suite/` 范围内只有 6 个 `#[ignore]`（统计），说明「跑得慢就屏蔽」不是这里的常规做法。

## 5 性能基准：有什么、没有什么

**有的（两处）**

1. crate 级微基准，唯一一个：`utils/image/benches/prompt_images.rs`，divan 写，测图片加载+缩放+data URL 编码，分「缓存未命中/命中」两种，fixture 是 1536×864 截图、2560×1440 截图、3264×2448 照片（prompt_images.rs:14-27、39-64）。
2. Bazel e2e macrobench，唯一一个：`//codex-rs/cli:codex-help-bench`，源文件 `cli/e2e_benches/codex_help.rs`，`#[divan::bench(sample_count = 20, sample_size = 1)]` 里起 `codex --help` 子进程，断言退出码成功（codex_help.rs:14-26）。宏本身在 `bazel/rules/e2e_benchmark.bzl:7-19`，注释写明「Defines a Bazel-only Divan end-to-end benchmark」，并把 `tags = ["manual"]` 挂上（:52），意思是默认不跑。

**怎么跑的**

- `just bench` = `cargo bench --workspace --bench '*'`（justfile:101-102）。
- `just bench-smoke` = `just bench -- --test`（justfile:105-106），作用是让每个 bench target 在测试模式下跑一遍，只验「能编译、能启动」。
- `just bench-e2e` / `bench-e2e-smoke` 用 Bazel、`--compilation_mode=opt` 与 release-only cfg（justfile:109-119）。
- CI 只在 `general` job 里跑 `bench-smoke`（rust-ci.yml:78-79、rust-ci-full.yml:29-30）。**没有任何 job 采集并比较基准数值。**

**没有的（明确写"没有"）**

- 没有 criterion：`criterion` 在仓库自有 Cargo.toml 里零出现，只在 `MODULE.bazel.lock` 里作为第三方 crate 的 dev-dependency 元数据出现。自有工具是 divan（Cargo.toml:392）。
- 没有基准阈值、没有基准历史、没有 bench 结果 artifact、没有 bench 对比 job。仓库里查不到任何「性能回归就 fail」的机制。
- 四条关键能力全部没有基准：启动（只有一个 `--help` 的极弱代理，且不含 TUI 初始化、不含配置加载的完整路径）、首 token、工具调用、上下文压缩、会话恢复。
- 生产侧有耗时代码但不是基准：`codex-direct-tool-timing` 在 `core/src/turn_timing.rs:90` 记录一轮里直接工具调用的分段耗时，`codex-otel` 负责 OTLP 导出；这些是指标采集，测试里只断言结构与状态机，不断言任何时长。

## 6 强制 vs 嘱咐（B 层：agent 在 codex 里开发时）

### 强制（脚本 / CI，每次必跑）

| 触发 | 跑什么 | 证据 |
| --- | --- | --- |
| PR 打开/更新 | `blocking-ci` 调 7 个 reusable workflow（bazel、blob-size-policy、cargo-deny、codespell、repo-checks、rust-ci、sdk），其中 6 个进 `required` 的 `needs`，bazel 为 advisory | `.github/workflows/blocking-ci.yml:13-46`、`:55-61` |
| PR 改 `codex-rs/**` | `cargo fmt --check` + `just bench-smoke` + `cargo shear --deny-warnings` + argument-comment-lint 包自测 | `.github/workflows/rust-ci.yml:60-103`、`:150-158` |
| PR 任意改动 | Bazel `bazel test //...`（排除 argument-comment-lint tag）、Python/Node 脚本自测、README/格式检查 | `.github/workflows/bazel.yml:84-110`、`.github/workflows/repo-checks.yml:20-78` |
| 每个 CI job 结束 | 工作树必须干净，否则 job 红 | `.github/actions/check-clean-worktree/action.yml:7-19` |
| 合入 main | `postmerge-ci` → `rust-ci-full`（5 平台 nextest 分片 + musl 双 profile clippy）+ `v8-canary` | `.github/workflows/postmerge-ci.yml:10-26` |
| 终端裁决 | `check_ci_results.py` 逐项核对依赖结果 | `.github/scripts/check_ci_results.py:14-30` |

一句话概括强制面：**测试跑不跑、快照要不要重新接受，CI 会替你把关；但本机没有任何东西阻止你不跑测试就 commit。**

### 嘱咐（文档 / 提示词 / 约定，模型可能不照做）

- **没有根 `AGENTS.md`**。全仓库只有 3 个目录级 AGENTS.md：`codex-rs/code-mode-host/AGENTS.md`（3 行，唯一一条测试规则是「Do not use timeouts or sleeps to synchronize tests」）、`codex-rs/tui/src/bottom_pane/AGENTS.md`（要求文档与实现同步）、`codex-rs/exec-server/src/sandbox_integrity/AGENTS.md`（43 行，讲遥测边界）。也就是说 agent 进入这个仓库时，没有任何「先跑测试再提交」的顶层嘱咐。
- `docs/install.md:44-47` 是唯一的「怎么跑测试」文档，语气是建议：「Run the relevant tests (project-specific is fastest), for example: `just test -p codex-tui`」。
- commit body 的 `## Testing` 段是强烈约定但无脚本校验：近 200 条提交里 162 条带（统计），典型写法是「Extend tests to check tree IDs across child creation, forks, warm reuse, and cold reloads」（c9b4267c37）。
- `.github/codex/labels/codex-rust-review.md` 是 Codex 做 PR reviewer 的提示词，整节 "Assertions in Tests" 只讲「用整对象深比较，不要逐个字段比」（:23-27），完全没有「让 agent 实际跑测试」这一步，而且文件自己写着「you likely do not have network access」（:135）。
- `.github/codex/labels/codex-attempt.md:1-3` 是给 agent 修 issue 的提示词，只要「create a new branch, commit the fix, and open a pull request」，一个字没提测试。而且这两个 label 提示词在导出的仓库里没有被任何 workflow 引用（grep `codex-attempt|codex-rust-review` 在 `.github/` 下零命中）。
- `docs/contributing.md:5` 明说「We do not accept external code contributions or pull requests.」；近 200 条提交 100% 带 `GitOrigin-RevId:` trailer（统计），说明这个公开仓库是内部 monorepo 的镜像导出。**因此上面那些「约定」实际是在内部流水线里被评审强制执行的，在导出的仓库里只剩下 CI 这一层硬约束。**

### codex 有没有「让 agent 自己跑测试」的机制

- 有「能跑」：agent 通过 codex 的命令执行能力可以跑 `cargo nextest`、`just test`，命令沙箱会限制文件系统与网络。
- 没有「必须跑」：没有 self-test 工具、没有 `codex test` 子命令、没有 commit 前 hook 调测试、没有「改完代码自动跑测试」的 CI 侧机制。全仓库 grep `self_test|self-test` 只在 `scripts/mcp_conformance/README.md` 里出现，与 agent 测试无关。
- 有一个反作用需要记一笔：codex 自己的沙箱默认禁网，而 mock server 全靠 loopback，所以 agent 在自己沙箱里跑 core 测试会命中 `skip_if_no_network!` 批量跳过（core/tests/common/lib.rs:617-635），得到的绿灯会漏掉大量用例。想跑全，必须把测试放到沙箱外或用 `no-sandbox` tag（core 的 Bazel target 就是 `test_tags = ["no-sandbox"]`，core/BUILD.bazel:42）。

## 7 查不到 / 未确认

1. **总测试函数数查不到可信值**。对 `codex-rs/**/*.rs` 数 `#[test]`/`#[tokio::test]` 得到 20128，但 tui 的内联快照里含有源码文本，会把这数字顶高，所以本文不引用总量，只引用可核对的目录/文件/快照计数。
2. **没有 INSTA 配置或 `INSTA_UPDATE` 说明**。全仓库 grep `INSTA_UPDATE|cargo insta` 只命中 justfile 的 `cargo install cargo-nextest` 注释、`docs/install.md`、`scripts/setup-windows.ps1`、以及一段内联快照文本。快照到底用 `cargo insta accept` 还是 `review` 后提交，仓库里没有文档。insta 版本只有 workspace 依赖声明 `insta = "1.46.3"`（codex-rs/Cargo.toml:420）。
3. **没有测试策略文档、没有用例台账**。`docs/` 15 个文件里没有 testing 相关；`codex-rs/docs/` 只有 `bazel.md` 和 `protocol_v1.md`。相对地，Bazel 测试有部分是文档化的（`codex-rs/docs/bazel.md:23-30` 讲 `just bazel-test`）。
4. **没有覆盖率门禁**。grep `tarpaulin|llvm-cov|codecov` 在 workflows 与 Cargo.toml 里零命中（唯一命中是注释里的形容词 "coverage"）。覆盖率数字仓库内查不到。
5. **CI 实际墙钟耗时查不到**（除 Windows Bazel 权重表外）。仓库里没有各 job 的时长记录；nextest shard 的 `timeout-minutes: 60` 只是上限，不是实测。
6. **`codex-cli/tests/exit-status.test.mjs` 无人执行**。文件第一行写着「Run with CODEX_TEST_BINARY=/absolute/path/to/codex node --test ...」，但 `codex-cli/package.json` 没有 `test` 脚本、全仓库 grep `exit-status` 只命中它自己。TS 侧真正进 CI 的是 `sdk/typescript` 的 jest（`.github/workflows/sdk.yml:136-137` 的 `pnpm -r --filter ./sdk/typescript run test`）。这是否是有意为之，仓库里查不到说明。
7. **`just bench-e2e` 是否在内部 CI 跑，查不到**。导出的 workflows 里没有任何 job 引用 `bench-e2e`/`bench-e2e-smoke`，只有 `bench-smoke`。
