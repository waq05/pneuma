# codex · 链路追踪、日志、指标与 AI 辅助闭环

## 1 结论摘要

1. codex 的追踪是标准 OpenTelemetry 的 tracing span：`codex-rs/otel` 提供 exporter、`SessionTelemetry`、metrics 与 W3C trace 传播四件东西（`otel/README.md:3-9`）。但**追踪默认不导出**：`otel.exporter` 与 `otel.trace_exporter` 的默认值是 `none`，只有 `metrics_exporter` 默认 `statsig`（`config/src/types.rs:699-701`）。
2. 一次请求的链路是：app-server 每个 JSON-RPC 方法开一个 `app_server.request` span（`otel.kind=server`，带 `rpc.method`/`rpc.transport`/`rpc.request_id`/`app_server.client_name`），从请求头里的 `traceparent` 或进程环境变量 `TRACEPARENT` 接上父上下文（`app-server/src/app_server_tracing.rs:45-52`、`100-113`、`125-141`）。turn 创建时把当前 span 的 trace id 存进 `TurnContext.trace_id`（`core/src/session/turn_context.rs:453`），工具调用自己再开一个 `mcp.tools.call` span，字段挂 `conversation.id`/`session.id`/`turn.id`/`tool.name`/`tool.call_id`（`core/src/mcp_tool_call.rs:804-825`）。
3. 日志有三路 sink 并存：默认写 SQLite 的 `logs_2.sqlite`（`state/src/sqlite.rs:49`，队列 2048 条、批量 512、10 秒 flush，见 `state/src/log_db.rs:56-58`）；显式配 `log_dir` 才额外写 plaintext `codex-tui.log`，文件权限 0600 且带 span 的 NEW/CLOSE 事件（`tui/src/startup_orchestration.rs:908-938`）；另有一个 4 MiB 环形缓冲 `CodexFeedback` 专供 `/feedback` 打包（`feedback/src/lib.rs:61`、`244-269`）。级别由 `RUST_LOG` 控制，app-server 还支持 `LOG_FORMAT=json`（`app-server/src/lib.rs:736-748`）。
4. 指标全部用 OTel instruments，名字集中登记在 `otel/src/metrics/names.rs`（工具调用、API 请求、SSE、turn 端到端、critical path 等，整表共 76 条 `pub const *_METRIC`，从 `names.rs:3` 起；其中 `:3-62` 区间有 51 条）。默认 exporter 是 Statsig：release 构建直接打到 `https://ab.chatgpt.com/otlp/v1/metrics` 并内置 client key（`otel/src/config.rs:9-11`），debug 构建则强制降级为 `none`（`otel/src/config.rs:15-22`）；只要 `analytics.enabled` 为 false，内置 exporter 就被替换成 `none`（`core/src/otel_init.rs:70-79`）。
5. 第二条上报线是 `codex-rs/analytics`：把 turn/tool/plugin/skill 等业务事实攒成批量 JSON，POST 到 `{base_url}/codex/analytics-events/events`（`analytics/src/client.rs:185`），队列 256、单次超时 10 秒（`client.rs:93-97`）；`analytics_enabled == Some(false)` 时整个队列不创建（`client.rs:403`）。事件字段由 ID、枚举、计数、耗时构成，例如命令执行事件只报 action 分类计数与 exit code，不带命令文本（`analytics/src/events.rs:848-863`）。
6. 脱敏是分层的而不是一刀切：OTel 用 target 前缀区分 `codex_otel.log_only`（绝不进 trace/local log/feedback）和 `codex_otel.trace_safe`（`otel/src/targets.rs:1-11`）；内容型事件默认关闭（`log_user_prompt`/`log_agent_responses`/`log_guardian_assessments` 默认 false，`config/src/types.rs:695-697`）；命令展示走正则脱敏 `redact_secrets`（`secrets/src/sanitizer.rs:4-21`）；OTel exporter 的 header 在 app-server 读配置时打码（`app-server/src/otel_config.rs:79`）。
7. 会话回放有两条不同用途的通道：产品级历史是 rollout JSONL，落在 `$CODEX_HOME/sessions/` 下按日期嵌套，文件名 `rollout-<ts>-<id>.jsonl`、冷的可压成 `.zst`（`rollout/src/lib.rs:86`、`list.rs:354-366`、`rollout_file_name.rs:62-74`、`compression.rs:26`）；诊断级证据是 rollout-trace，写 manifest/trace.jsonl/payloads 三件套，必须设 `CODEX_ROLLOUT_TRACE_ROOT` 才开，且 README 明说它**不是遥测、不上报**（`rollout-trace/README.md:3-7`、`105-113`）。
8. **AI 辅助分析/修复/验证在这个仓库里基本是空的**。用 label 触发 Codex 跑任务的那个 GitHub Action 已在提交 `aa5fc5855d` 被移除（提交信息："until we work them out, we'll remove this code from the repository"），`.github/codex/labels/*.md` 那几份评审/修 issue 提示词因此成了没有触发器的存量文件；现存 `openai/codex-action` 只做 issue 去重、打标签、翻译三个只读任务（`issue-deduplicator.yml:61-66`、`issue-labeler.yml:16-27`）。`check_ci_results.py` 也不是给 AI 读的中间层，它是把 `needs` 的结论汇总成 exit code 的门禁脚本（`.github/scripts/check_ci_results.py:1-8`、`17-28`）。

## 2 机制与流程

### 2.1 一次用户请求到一次工具调用，链路怎么串

链路是"接入点造 span → 上下文往下传 → 叶子自己开 span"三段，没有全局 trace 对象手工传递。

- **接入点**：app-server 收到 JSON-RPC，按方法名造 `app_server.request` span，`rpc.system=jsonrpc`、`rpc.transport` 取 stdio/unix_socket/websocket/in-process、`otel.name` 就是方法名；`turn.id` 先留空（`field::Empty`），后面由业务填（`app_server_tracing.rs:94-114`）。in-process 调用走 `typed_request_span`，span 形状与 socket 路径一致，保证"同一请求在三种传输下可比"（同文件 `1-8`、`57-83`）。
- **父上下文来源**：优先用请求体的 `trace` 字段（W3C `traceparent`/`tracestate`）；没有就退回进程环境变量 `TRACEPARENT`；显式非法时打 `ignoring invalid inbound request trace carrier` 告警后丢弃，不会误挂到当前活跃 span 上（`app_server_tracing.rs:125-141`、`otel/src/trace_context.rs:129-162`）。
- **往下一跳**：`turn_context` 建 turn 时抓 `current_span_trace_id()` 存成 `trace_id`（`turn_context.rs:453`）；出站 HTTP 用 `inject_span_w3c_trace_headers` 把当前 span 的 traceparent 写回 header，exec-server 的 client 就是这么做的（`otel/src/trace_context.rs:57-82`、`exec-server/src/client/route_aware_http_client.rs:192`）；跨进程（code-mode host、exec-server、noise relay）一律用 `set_parent_from_w3c_trace_context` 把收到的上下文装到新 span 上（`code-mode-host/src/grpc/mod.rs:396`、`exec-server/src/connection.rs:82`）。
- **叶子 span 的字段**：模型采样 span 带 `turn_id`/`model`/`cwd`（`core/src/session/turn.rs:1883-1890`）；MCP 工具 span 带 `otel.kind=client`、`rpc.method=tools/call`、`mcp.server.name`、`mcp.transport`、`tool.name`、`tool.call_id`、`conversation.id`、`session.id`、`turn.id`，还把 URL 解成 `server.address`/`server.port`（`core/src/mcp_tool_call.rs:804-849`）。
- **兜底约定**：span attributes 可以从配置注入（`[otel.span_attributes]`），tracestate 也支持按 member 合并（`otel/README.md:54-72`）。非法配置在加载期被忽略并报 startup warning，不会带出畸形 header。

### 2.2 日志：分级、落盘、怎么交给维护者

默认路径不是文件，是 SQLite。`state/src/log_db.rs` 把 tracing 事件批量写进独立的 `logs_2.sqlite`，默认 filter 是 TRACE 起步，但把噪声 target 逐个压级：`h2`/`hyper_util` 到 WARN，`sqlx*` 直接 OFF（防止写日志再触发写日志），`codex_http_client::transport` 与 `codex_api::sse` 到 DEBUG（完整请求体/流式响应会灌满队列）（`log_db.rs:61-90`）。队列满或写失败由 `LogWriteFailureReporter` 绕开 tracing 直接报告，避免递归（`feedback/src/lib.rs:205-214`）。

plaintext 是可选路径：只有 `config.toml` 显式写了 `log_dir` 才开一个 `codex-tui.log` 文件层，`mode(0o600)`，并记录 span 的 NEW/CLOSE（`tui/src/startup_orchestration.rs:908-939`）；文档把这个开关写成"想在跑一次的时候留下纯文本日志就显式设 `log_dir`"（`docs/install.md:56-61`）。

用户侧开关有三个：`RUST_LOG`（标准 env_filter，TUI 默认 `codex_core=info,codex_tui=info,codex_rmcp_client=info,codex_realtime_webrtc=warn`，`startup_orchestration.rs:925-929`）；`LOG_FORMAT=json`（app-server 的 stderr 输出切 JSON，`app-server/src/lib.rs:736-748`）；`codex exec` 默认把 `RUST_LOG` 压到 error，因为它的消息直接打到 stdout（`docs/install.md:63`）。

**把日志交给维护者**有四条现成通路，都不是"贴一段文本"：
1. TUI 内 `/feedback`：选类别 → 备注 → 独立的日志同意勾选 → 通过 app-server `feedback/upload` 上传（`tui/src/app/feedback_upload.rs:1-8`、`tui/src/bottom_pane/feedback_note_view.rs:47-54`）。
2. 反馈包里带的东西是打包好的：rollout 归档（gzip tar，有大小上限、只发布完整包，`feedback/src/rollout_archive.rs:1-3`）、`codex doctor --json` 的脱敏报告（`feedback/src/lib.rs:53-54`）、连通性诊断附件（只报 proxy 环境变量的存在与值，`feedback/src/feedback_diagnostics.rs:29-60`）、Windows sandbox 日志（`lib.rs:59-60`）。
3. 上传目标是硬编码的 Sentry DSN，走 Sentry envelope 协议，最多两次诊断重试（`feedback/src/lib.rs:62-63`、`upload.rs:63-64`）。这条路径包含失败评审的证据，且只在用户勾选"带日志"时才导出（`feedback/src/guardian.rs:1-2`）。
4. 人工诊断：`codex doctor` 明确设计成 read-mostly，不修状态、不改 PATH，每行都能序列化成 JSON，好在开 issue 前跑（`cli/src/doctor.rs:1-12`）。

### 2.3 指标：两条上报线，仓库内的消费方为零

**线 A（OTel metrics）**：指标名是一个集中登记的常量表，覆盖面到"turn 的 critical path 拆成 inference / sampling / compaction / auto_review / user_wait / tools / overhead / unknown 八段"这种粒度（`otel/src/metrics/names.rs:37-49`）。耗时拆解来源是 `codex-rs/direct-tool-timing`：它在每个直接工具调用上挂一个 guard，把"工具执行 / 自动评审 / 等人批准"三类区间分别记账，drop 时结算（`direct-tool-timing/src/recorder.rs:1-7`、`86-118`）；结算结果进 `TurnTimingState.direct_tool_timings`（`core/src/turn_timing.rs:90`），最后既发指标又发一条 `codex.turn_profile` 事件，带 conversation.id/turn_id 和八段耗时（`turn_timing.rs:44-61`）。缺测量时写 `disabled`/`incomplete` 而不是补 0（`analytics/src/turn_critical_path.rs:1-30`），这条"宁缺勿假"的约定值得抄。

**线 B（analytics events）**：业务事实 reducer 化——turn、工具调用、审批、插件、skill、hook、compaction、goal 各自一条事件类型（`analytics/src/events.rs:71-108`）；用户接受的行数不发明文，而是按 `file-line-v1` + 域名 + 行内容做 SHA1 指纹（`analytics/src/accepted_lines.rs:63-70`）。

**分析侧**：仓库里没有任何脚本消费这两条线。唯一的"用量数据"落在 CI 上——`windows_bazel_test_durations.tsv` 是用 24 次成功 job 日志人工汇总出来的分片权重表（文件头 `windows_bazel_test_durations.tsv:1-6`），被 `select_windows_bazel_targets.py` 读来做负载均衡（`select_windows_bazel_targets.py:1-33`）。这是"CI 里唯一被机器消费的耗时数据"，而 Cargo timings HTML、nextest JUnit、BuildBuddy 只作为 artifact 上传，没人再读（`rust-ci-full-nextest-platform.yml:229-238`、`437-438`）。

### 2.4 会话回放：格式、位置、用途

- **格式**：rollout 是 JSONL，每行 `{timestamp, ordinal, item}`，`item` 是 `RolloutItem` 的枚举；解码器特意绕开 Serde flatten 缓冲以保住嵌套浮点（`rollout/src/lib.rs:42-74`）。
- **位置与命名**：`$CODEX_HOME/sessions/` 下按日期嵌套（`SESSIONS_SUBDIR = "sessions"`，`lib.rs:86`；`ThreadListLayout::NestedByDate`，`list.rs:365`）；文件名 `rollout-<YYYY-MM-DDTHH-MM-SS>-<thread_id>.jsonl`，被 revert 过的线程后缀带一个独立 rollout id（`rollout_file_name.rs:39-74`）。冷文件压成 `.zst`，压缩是 fire-and-forget 的后台任务（`compression.rs:26`、`46-53`）。
- **resume 机制**：`codex resume` / `fork` 直接读这些文件（`cli/src/main.rs:204-205`、`225-226`）；app-server 侧 `thread/resume` 可以把最近的 turn 页一并在响应里返回（`initialTurnsPage`），客户端还能拿 `turns_backwards_cursor` 反向翻（`app-server-protocol/src/protocol/v2/thread.rs:426-431`、`472-487`）。也就是说"事件流重放"是有的，但重放的是持久化后的 turn/item 页，不是原始 JSON-RPC 通知流的回放。
- **诊断包**：rollout-trace 是另一套东西，明确写了"不是遥测、不上报"，只有设了 `CODEX_ROLLOUT_TRACE_ROOT` 才写本地 bundle，内容是 prompts/responses/工具输入输出/终端输出，敏感（`rollout-trace/README.md:3-7`）。设计哲学是"先记录、后解释"：热路径只写有序原始事件和 payload 引用，离线 reducer 再还原成 conversation/tool_calls/code_cells/terminals 加交互边（同文件 `9-37`、`128-171`）。用法是 `codex debug trace-reduce <bundle>` 生成 `state.json`（`cli/src/main.rs:271-273`）。

### 2.5 AI 辅助分析/修复/验证：仓库内的闭环是断的

把"AI 参与排障"的候选逐条查完，结论是：**采集齐了，分析没接上，修复验证更没接上**。

- `.github/codex/` 只剩四个提示词模板和一份 `.github/codex/home/config.toml`。模板本身现在看仍然清晰：`codex-attempt.md` 是"按 issue 修，改代码就开分支提 PR"（`codex-attempt.md:1-9`）；`codex-review.md` 是简短 PR 评审（`codex-review.md:1-7`）；`codex-rust-review.md` 是 20 多条 Rust 专项评审细则（整对象断言、别用 unsafe、Cargo.toml 字母序等，`codex-rust-review.md:9-136`）；`codex-triage.md` 是"判断 issue 是否有效"（`codex-triage.md:1-7`）。
- 但这四个名字在整个仓库里**没有任何 workflow 引用**（全仓搜索 `codex-attempt`/`codex-triage`/`codex-rust-review` 零命中）。git 历史给出原因：`aa5fc5855d feat: remove the GitHub action that runs Codex for now (#2729)`，正文写"There are some design issues with this action, so until we work them out, we'll remove this code from the repository to avoid folks from taking a dependency on it."。所以"触发方式与权限边界"这一问，现在的答案是：**触发器已删，只剩提示词文本**；历史上它是 label 触发，但原 `codex.yml` 的 `if:` 条件与"未校验 sender 写权限"的 TODO 写在被删文件的注释里（`git show aa5fc5855d -- .github/workflows/codex.yml` 的 diff），不在提交正文中。
- 现存活跃的 `openai/codex-action` 只有三个 issue 类任务：去重（`issue-deduplicator.yml:59-66`）、打标签（`issue-labeler.yml:21-27`）、翻译（`issue-translator.yml:24`）。三者权限边界都收紧到同一条线：仓库限定 `github.repository == 'openai/codex'`、`permissions: contents: read`、`sandbox: read-only`、`safety-strategy: drop-sudo`、写回 issue 用单独的 `comment-on-issue` job 并只给它 `issues: write`（`issue-deduplicator.yml:13-17`、`issue-labeler.yml:13-17`、`issue-deduplicator.yml:355-369`）。提示词内联在 workflow 里，`issue-deduplicator.yml:57-58` 还留了一句注释说明旧的 `.github/prompts/*.txt` 已废弃。这是"分析类 AI"唯一的真实落地，且只处理 issue 文本，不碰 CI 日志。值得一提：translator 的提示词明确要求把输入文件里的文本当"待翻译的不可信内容"而不是指令（`issue-translator.yml:32-35`），这是仓库里唯一可见的提示注入防线。
- CI 失败分析靠人：`check_ci_results.py` 是 fan-in 门禁，`blocking-ci.yml` 的 `required` job 用 `always()` 拉起它，把所有 `needs` 的结论收敛成一个 required check（`blocking-ci.yml:48-73`）。失败时它只打印 `name: result` 列表然后 `exit 1`（`check_ci_results.py:24-28`），没有任何"抓日志 → 归类 → 建议修复"的中间层。
- "改完必须重跑 X"的硬约束在 AI 流程里不存在，因为流程本身不存在。唯一的硬约束是 CI 侧：改完要过 `blocking-ci` 的 fan-in，`required` 的 `needs` 只有 6 个（blob-size、cargo-deny、codespell、repo-checks、rust-ci、sdk），Bazel 不在其中、目前是 advisory（`blocking-ci.yml:53-61`）。
- 失败分析的数据来源实际有四个，但都要人手工搬：CI 日志（Actions 页面/artifact）、session rollout 文件、rollout-trace bundle、`/feedback` 上传的 Sentry 附件。仓库里没有一条把其中任何一个喂给模型的代码路径。

### 2.6 脱敏：哪些地方做了，哪些地方靠自觉

- 结构上分离：内容型事件写 `codex_otel.log_only` target，`is_log_export_target` 排除 trace-safe，local log 与 feedback 的 filter 都把 `codex_otel.log_only` 设 OFF（`otel/src/targets.rs:1-11`、`state/src/log_db.rs:74-75`、`feedback/src/lib.rs:258-259`）。README 把"导出可能敏感的回答文本"写成显式 opt-in 并给出 64 KiB 截断与 `response_truncated` 标记（`otel/README.md:136-142`）。
- 正则脱敏：`redact_secrets` 覆盖 `sk-*`、`AKIA*`、`Bearer ...`、以及 `api_key|token|secret|password` 赋值四种模式，替换成 `[REDACTED_SECRET]`（`secrets/src/sanitizer.rs:4-21`）。它被用在 `item_builders` 生成的命令/查询展示字段上（`app-server-protocol/src/protocol/item_builders.rs:38`、`48-58`），不是 analytics 出口的统一阀门。
- 配置面脱敏：OTel exporter 的 header 值在 `config/read`、`config/requirements` 返回前统一打码（`app-server/src/otel_config.rs:79`）；远程（ChatGPT）客户端 resume 时 MCP 调用参数/结果被替换成 `[redacted]`（`app-server/src/request_processors/thread_resume_redaction.rs:11-47`）。
- 靠自觉的部分：`codex doctor` 与 feedback 附件在"内容是否敏感"上完全取决于调用方；rollout-trace README 用一段 Privacy 声明把责任交给用户（`rollout-trace/README.md:3-7`）。

### 2.7 三个容易被忽略的细节

- **指标能回到产品界面里**。除了往外打，OTel SDK 的内存快照可以被就地读出：`SessionTelemetry::runtime_metrics_summary()` 把工具调用、API 调用、流式事件的计数与耗时汇总出来（`otel/src/events/session_telemetry.rs:555-562`），TUI 每轮把它渲染成一行 label（`tui/src/history_cell/separators.rs:157`）。这条通道由 feature flag `Feature::RuntimeMetrics` 控制（`core/src/otel_init.rs:83`）。它的意义是：**指标不只能给后台看，也能在会话内当诊断信号用**。
- **认证/端点类故障有专门的诊断事件**。`emit_feedback_request_tags` 把 endpoint、是否挂上 auth header、auth mode、request id、cf-ray、错误码、以及"环境变量里有没有 key"等字段打到 `feedback_tags` target（`feedback/src/lib.rs:142-161`）；`metadata_layer` 只收这一个 target，把它们当键值对攒进反馈快照（`lib.rs:271-283`）。注意它只报"key 在不在"，不报 key 的值（`lib.rs:187-193`）。
- **OTel 配置支持热重载**。app-server 用 `reload::Layer` 包住导出层，并在账号切换时重建 provider；注释写明"即使启动时追踪关闭，也保留全局 tracer bridge，好让后续账号切换能装上 trace exporter"（`app-server/src/otel_reloader.rs:22-43`、`37-40`）。另外 rollout 的 SQLite 持久化指标也接进了同一个 OTel client（`core/src/otel_init.rs:107-113`）。

## 3 证据表

| # | 事实（一句话） | 证据（路径:行号） |
| --- | --- | --- |
| 1 | otel crate 提供 exporter、SessionTelemetry、metrics、trace_context 四块能力 | `codex-rs/otel/README.md:3-9` |
| 2 | 追踪/日志 exporter 默认关闭，只有 metrics 默认 Statsig | `codex-rs/config/src/types.rs:699-701` |
| 3 | Statsig 指标端点与内置 client key 写死在代码里 | `codex-rs/otel/src/config.rs:9-11` |
| 4 | debug 构建把 Statsig 默认 exporter 降级为 none | `codex-rs/otel/src/config.rs:15-22` |
| 5 | `analytics.enabled=false` 时内置 metrics exporter 被换成 none | `codex-rs/core/src/otel_init.rs:70-79` |
| 6 | app-server 每请求开 span，字段含 otel.kind/rpc.method/rpc.transport/request_id | `codex-rs/app-server/src/app_server_tracing.rs:100-113` |
| 7 | 父上下文优先取请求体 trace，其次取 `TRACEPARENT` 环境变量 | `codex-rs/app-server/src/app_server_tracing.rs:125-141` |
| 8 | 非法的 inbound traceparent 不污染当前 span，直接丢弃 | `codex-rs/otel/src/trace_context.rs:140-145` |
| 9 | turn 创建时把当前 span 的 trace id 存进 TurnContext | `codex-rs/core/src/session/turn_context.rs:453` |
| 10 | MCP 工具 span 挂 conversation.id/session.id/turn.id/tool.name/tool.call_id | `codex-rs/core/src/mcp_tool_call.rs:804-825` |
| 11 | 采样 span 挂 turn_id/model/cwd | `codex-rs/core/src/session/turn.rs:1883-1890` |
| 12 | OTel target 分为 log_only 与 trace_safe，log 导出按前缀取反 | `codex-rs/otel/src/targets.rs:1-11` |
| 13 | 默认日志 sink 是 SQLite，队列 2048/批量 512/10s flush | `codex-rs/state/src/log_db.rs:56-58` |
| 14 | 日志库文件名是 logs_2.sqlite | `codex-rs/state/src/sqlite.rs:49` |
| 15 | 日志默认 TRACE 但逐个压低噪声 target（sqlx OFF、h2 WARN） | `codex-rs/state/src/log_db.rs:61-90` |
| 16 | plaintext TUI 日志仅在显式配 log_dir 时开启，权限 0600 | `codex-rs/tui/src/startup_orchestration.rs:908-939` |
| 17 | 用户侧日志开关文档：RUST_LOG + `codex -c log_dir=...` | `docs/install.md:54-61` |
| 18 | app-server 用 RUST_LOG 控制级别、LOG_FORMAT=json 切 JSON | `codex-rs/app-server/src/lib.rs:736-748` |
| 19 | feedback 是 4 MiB 环形缓冲，截图带硬编码 Sentry DSN | `codex-rs/feedback/src/lib.rs:61-63` |
| 20 | feedback 采集独立于 RUST_LOG，但屏蔽 log_only 与高频 target | `codex-rs/feedback/src/lib.rs:253-268` |
| 21 | 反馈包里的 rollout 是 gzip tar，只发布完整包 | `codex-rs/feedback/src/rollout_archive.rs:1-3`、`52-62` |
| 22 | 连通性诊断附件只上报 proxy 环境变量及其原值 | `codex-rs/feedback/src/feedback_diagnostics.rs:29-60` |
| 23 | 脱敏正则覆盖 sk-*/AKIA/Bearer/关键字赋值四类 | `codex-rs/secrets/src/sanitizer.rs:4-21` |
| 24 | OTel exporter header 在配置下发前打码 | `codex-rs/app-server/src/otel_config.rs:79` |
| 25 | 远程客户端 resume 时 MCP 参数/结果被替换为 [redacted] | `codex-rs/app-server/src/request_processors/thread_resume_redaction.rs:11-47` |
| 26 | 内容型日志三个开关默认 false，需显式 opt-in | `codex-rs/config/src/types.rs:695-697` |
| 27 | 回答日志上限 65536 字节并带 response_truncated 标记 | `codex-rs/otel/README.md:136-142` |
| 28 | 指标名集中登记，共 76 条 `pub const *_METRIC`（`:3` 起），含 turn 端到端与 critical path 八段（`:37-49`） | `codex-rs/otel/src/metrics/names.rs:3`、`:37-49` |
| 29 | direct-tool-timing 记录工具/自动评审/等人三类区间并结算 | `codex-rs/direct-tool-timing/src/recorder.rs:1-7`、`86-118` |
| 30 | direct_tool_timings 挂在 TurnTimingState 上 | `codex-rs/core/src/turn_timing.rs:90` |
| 31 | `codex.turn_profile` 事件带 conversation.id/turn_id 与八段耗时 | `codex-rs/core/src/turn_timing.rs:44-61` |
| 32 | 缺测量记 disabled/incomplete，不补 0 | `codex-rs/analytics/src/turn_critical_path.rs:1-30` |
| 33 | analytics 队列容量 256、单请求超时 10 秒 | `codex-rs/analytics/src/client.rs:93-97` |
| 34 | analytics 上报地址是 `/codex/analytics-events/events` | `codex-rs/analytics/src/client.rs:181-190` |
| 35 | `analytics_enabled == Some(false)` 时队列不创建 | `codex-rs/analytics/src/client.rs:403` |
| 36 | 事件类型覆盖 turn/工具/审批/插件/skill/hook/compaction | `codex-rs/analytics/src/events.rs:71-108` |
| 37 | 命令执行事件只报 action 分类计数与 exit_code，不含命令文本 | `codex-rs/analytics/src/events.rs:848-863` |
| 38 | 接受行数按 SHA1 指纹上报而非明文 | `codex-rs/analytics/src/accepted_lines.rs:63-70` |
| 39 | rollout 行格式为 timestamp+ordinal+item 的 JSONL | `codex-rs/rollout/src/lib.rs:42-74` |
| 40 | session 根目录是 `sessions`，另有 `archived_sessions` | `codex-rs/rollout/src/lib.rs:86-87` |
| 41 | 文件名 `rollout-<时间戳>-<thread_id>.jsonl` | `codex-rs/rollout/src/rollout_file_name.rs:62-74` |
| 42 | 冷 rollout 压缩后缀 `.zst`，后台 fire-and-forget | `codex-rs/rollout/src/compression.rs:26`、`46-53` |
| 43 | `codex resume`/`fork` 是 CLI 一等子命令 | `codex-rs/cli/src/main.rs:204-205`、`225-226` |
| 44 | `thread/resume` 可带 initialTurnsPage 并给反向游标 | `codex-rs/app-server-protocol/src/protocol/v2/thread.rs:426-431`、`472-487` |
| 45 | rollout-trace 不是遥测、必须显式设 ROOT 才写本地 bundle | `codex-rs/rollout-trace/README.md:3-7` |
| 46 | bundle 结构是 manifest.json + trace.jsonl + payloads/*.json | `codex-rs/rollout-trace/README.md:105-113` |
| 47 | `codex debug trace-reduce` 是隐藏子命令，产出 state.json | `codex-rs/cli/src/main.rs:271-273` |
| 48 | `codex exec --json` 输出 JSONL 事件流用于脚本/复现 | `codex-rs/exec/src/cli.rs:70-75`、`exec/src/lib.rs:3` |
| 49 | check_ci_results.py 只把 needs 结论收敛成 exit code，不做分析 | `.github/scripts/check_ci_results.py:1-8`、`24-28` |
| 50 | blocking-ci 用 always() 的 required job 做 fan-in 门禁 | `.github/workflows/blocking-ci.yml:48-73` |
| 51 | 现存 codex-action 任务限仓库、read-only sandbox、drop-sudo | `.github/workflows/issue-deduplicator.yml:61-66` |
| 52 | issue-labeler 权限只有 contents: read | `.github/workflows/issue-labeler.yml:16-17` |
| 53 | 跑 Codex 的 GitHub Action 已被移除，理由是设计问题 | 提交 `aa5fc5855d`（`git log -1 aa5fc5855d` 正文） |
| 54 | `.github/codex/labels/*.md` 是 label 触发的提示词模板，仓库内无引用 | `.github/codex/labels/codex-attempt.md:1-9`；全仓搜索零命中 |
| 55 | Rust 专项评审细则要求整对象断言、慎用 unsafe、Cargo.toml 字母序 | `.github/codex/labels/codex-rust-review.md:9-136` |
| 56 | CI 用时权重表基于 24 次成功 job 日志人工汇总 | `.github/scripts/windows_bazel_test_durations.tsv:1-6` |
| 57 | 权重表被 select_windows_bazel_targets.py 读来做分片 | `.github/scripts/select_windows_bazel_targets.py:1-33` |
| 58 | cargo timings HTML 与 nextest JUnit 只作为 artifact 上传 | `.github/workflows/rust-ci-full-nextest-platform.yml:229-238`、`437-438` |
| 59 | bench-smoke 是 CI 里的性能冒烟入口（just bench -- --test） | `justfile:104-106`；`.github/workflows/rust-ci.yml:78-79` |
| 60 | diagnostics crate 只采集进程内存与自定义 gauge，内容无关 | `codex-rs/diagnostics/src/lib.rs:1-11`、`82-106` |
| 61 | app-server 暴露 server/diagnostics RPC 读出上述快照 | `codex-rs/app-server/src/request_processors/diagnostics.rs:5-6` |
| 62 | 提交 bug 时要求提供脱敏日志，这是文档嘱咐不是门禁 | `docs/contributing.md:24`；`.github/ISSUE_TEMPLATE/4-bug-report.yml:18` |
| 63 | 运行时指标可被就地读出成 summary，供 TUI 每轮展示 | `codex-rs/otel/src/events/session_telemetry.rs:555-562`；`tui/src/history_cell/separators.rs:157` |
| 64 | 认证/端点诊断走 feedback_tags，只报 key 是否存在、不报值 | `codex-rs/feedback/src/lib.rs:142-161`、`187-193`、`271-283` |
| 65 | OTel 导出层可热重载，账号切换后才装 trace exporter | `codex-rs/app-server/src/otel_reloader.rs:22-43` |
| 66 | SQLite 持久化指标接入同一个 OTel client | `codex-rs/core/src/otel_init.rs:107-113` |
| 67 | translator 提示词把输入文本标为不可信内容、禁止当指令 | `.github/workflows/issue-translator.yml:32-35` |
| 68 | translator 与 labeler 同属只读、仓库限定、drop-sudo 的收紧边界 | `.github/workflows/issue-translator.yml:12-29` |
| 69 | 四份 label 提示词模板齐全：attempt、review、rust-review、triage | `.github/codex/labels/codex-review.md:1-7`、`.github/codex/labels/codex-triage.md:1-7`（另两份见证据 54、55） |
| 70 | `redact_secrets` 被用在 `item_builders` 生成的命令/查询展示字段 | `codex-rs/app-server-protocol/src/protocol/item_builders.rs:38`、`:58`、`:156`、`:173-182` |

## 4 强制 vs 嘱咐

**强制（CI 门禁，失败就挡住合入）**

- PR 合并门禁：`blocking-ci` 的 `required` job 汇总 6 个子 workflow，任何一个非 success（含 skipped/cancelled）都让 `check_ci_results.py` 退出 1（`blocking-ci.yml:48-73`、`check_ci_results.py:17-28`）。
- main 推送门禁：`postmerge-ci` 的 `results` job 用同一个脚本裁决 `rust-ci-full` 与 `v8-canary`（`postmerge-ci.yml:22-40`）。

本机命令不是强制：`just fmt-check`（`scripts/format.py --check`）、`just test`（nextest，`--no-fail-fast`）、`just test-github-scripts` 都只是 `justfile:49-98` 里的 recipe，仓库没有 git hook，跑不跑靠自觉。artifact 上传与 `/feedback` 上传是代码路径自动执行，不是门禁，不挡合入。

**嘱咐（模型/人可能不照做）**

- `docs/install.md` 的 `RUST_LOG` / `log_dir` 用法（`install.md:52-65`）。
- `docs/contributing.md` 要求 issue 附日志、复现步骤、根因分析（`contributing.md:19-25`）。
- `.github/codex/labels/*.md` 四份提示词——现在连触发器都没有，纯文本遗嘱（见证据 53、54）。
- `codex-rs/docs/protocol_v1.md` 的 Session/Task/Turn 词汇约定，只是描述性文档（`protocol_v1.md:3-5` 自己就写"代码可能与 spec 不完全一致"）。
- rollout-trace README 的"先记录后解释"设计约定（`rollout-trace/README.md:9-37`）。

## 5 B 层：agent 在 codex 仓库里开发时能用的排障手段

按"从便宜到贵"排，全部是本机命令，不需要外部服务：

1. **看当前会话的 SQLite 日志**：默认就写 `logs_2.sqlite`，TRACE 级但已压噪，直接 SQL 查即可（证据 13-15）。
2. **要纯文本**：`codex -c log_dir=./.codex-log` 然后 `tail -F ./.codex-log/codex-tui.log`，这是文档写明的路径（`docs/install.md:56-61`）。
3. **复现单次非交互行为**：`codex exec --json "<prompt>"` 输出逐事件 JSONL，适合脚本断言（`exec/src/cli.rs:70-75`）。
4. **重放历史会话**：`codex resume` / `codex fork`，数据来自 `$CODEX_HOME/sessions/` 的 rollout（证据 40-43）。
5. **深挖一次 turn 为什么这样走**：设 `CODEX_ROLLOUT_TRACE_ROOT` 录 bundle，再 `codex debug trace-reduce <bundle>` 得到 `state.json` 图（证据 45-47）。这是 codex 里最接近"trace 回放"的能力，比 span 粒度更细（能区分 code-mode 嵌套调用、terminal 操作、agent 派生边）。
6. **排查本机环境**：`codex doctor --json`，输出脱敏、不改状态（`cli/src/doctor.rs:1-12`）。
7. **调试 app-server 协议**：`codex debug app-server`（`cli/src/main.rs:265-266`）与 `just app-server-test-client`（`justfile:44-47`）。
8. **要线上用户的现场**：只能等用户 `/feedback` 上传的 Sentry 附件，或用户在 issue 里贴日志（嘱咐，非强制）。

哪些是强制的：只有 CI 门禁（`blocking-ci.required` 与 `postmerge-ci.results`）。哪些是嘱咐：本机格式化/测试命令跑不跑、日志开关怎么用、issue 里带什么、提示词模板——都靠人记得。

## 6 对比提示：给 numa 的输入

1. **"采集了但没人分析"是 codex 的现状，不是缺口**。指标打到 Statsig、事件打到 ChatGPT 后端、trace 打到用户自建 OTLP，仓库内零消费方（证据 3、34、58）。numa 如果目标是"AI 自己读遥测定位问题"，codex 没有可抄的成品，只能抄它的数据结构。
2. **可复用的数据结构有三个**：`RolloutLine{timestamp, ordinal, item}` 这种自描述 JSONL 行（证据 39）；critical path 的八段拆解 + `disabled/incomplete` 语义（证据 28-32）；rollout-trace 的"原始事件 + payload 引用 + 离线 reducer"三段式（证据 45-46）。
3. **强制/嘱咐的落地差距值得抄**：codex 把"日志怎么给"做成代码路径（`/feedback` 一键打包上传，证据 19-22），把"CI 失败怎么看"留给人和 Actions 页面（证据 49-50）。numa 若想闭环，缺的正是 codex 缺的那一段：把 CI 日志/rollout 喂给模型并产出可验证结论的中间层。
4. **权限边界可以照抄**：issue 类 AI 任务一律 read-only sandbox + `contents: read` + 只在 `openai/codex` 仓库跑 + 写回用独立 job（证据 51-52）。这套"分析任务只读、写操作拆 job"的切分比"给 agent 一个 token 让它随便写"安全得多。
5. **提示词资产容易腐烂**：四个 label 提示词还在，触发器删了快两年（从提交编号看是早期 #2729），仓库里没有任何检查会提示"这份 md 没人引用"。numa 的 `AGENTS.md` 里"规则配门禁，没门禁会变成摆设"这条判断在 codex 身上有实证。

## 7 查不到 / 未确认

1. **Statsig 与 ChatGPT analytics 后端的结果去哪了**：仓库里没有 dashboard、查询脚本或回归检测代码，无法确认这些指标是否被消费、由谁消费。这是"查不到"，不是"没有"。
2. **`.github/codex/home/config.toml` 与 labels 提示词现在的实际消费方**：全仓搜索无引用，git 历史显示触发器已删；是否存在仓库外的服务（例如 Codex 自家的 GitHub 集成）继续读这几份文件，本地源码无法证实。
3. **`codex-rs/analytics/src/reducer.rs`（4245 行）的完整事件语义**：只读了 `events.rs` 的字段定义与 `client.rs` 的上报路径，没有逐条核对 reducer 如何从 app-server 通知流聚合成事件；`codex.turn_profile` 之外是否还有别的"事件即诊断"用法，未穷尽。
4. **CI 失败是否有任何脚本级自动归因**：仅在 workflow 与 `.github/scripts/` 内查找，未发现"读 nextest JUnit / cargo timings 做归类"的脚本；但 Bazel 侧 `--print-failed-action-summary` 的输出是否被后续 job 解析，未逐行读完 `bazel.yml`（1400+ 行）。
5. **耗时量级**：任务简报要求写"耗时量级"，但仓库里只有 `windows_bazel_test_durations.tsv` 这样按秒记录的 Bazel 权重，没有整条流水线的墙钟时间记录，故第 2 节不给端到端耗时数字。
6. **span 的父子嵌套层级**：本文只逐个核实了"哪个函数造哪个 span、挂哪些字段"（`app_server_tracing.rs`、`turn.rs:1883`、`mcp_tool_call.rs:804`），没有真的抓一次 trace 导出核对 turn 内 span 的实际树形嵌套；因此第 2.1 节只描述"谁造 span、上下文怎么传"，没有画 span 树。
7. **`Feature::RuntimeMetrics` 的默认开关状态**：只确认了该 feature 存在并用于 gate 运行时指标快照（`core/src/otel_init.rs:83`），没有查它在 `features` crate 里的默认值，因此不能断言默认开启。
