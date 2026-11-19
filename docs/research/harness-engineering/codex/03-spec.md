# codex · 规格（SPEC）工程

源码：`D:\codex\codex`，`main` @ 748ab55ca7，Rust 主体在 `codex-rs/`。

## 1 结论摘要

1. **配置/沙箱/策略类规格基本已搬出仓库。** 顶层 `docs/` 有 10 个主题页（config / sandbox / execpolicy / agents_md / skills / getting-started / exec / authentication / example-config / slash_commands）退化成一句"见 developers.openai.com 的某页"的外链跳板，只有 config 页保留 lifecycle hooks 的 7 行正文（`docs/config.md:9-15`）；`codex-rs/README.md` 只剩一行链接。因此这类规格的正文不在仓库里；仓库内剩下的散文规格是 `app-server/README.md`（935 行）这类，配置与协议规格则是生成产物。markdown 只有 prettier、README ToC、ASCII 三种格式/结构校验，没有内容语义校验（`.github/workflows/repo-checks.yml:65-74`）。
2. **真正被机器校验的规格是"生成出来的 schema/类型"，不是文字。** 配置走 `schemars` 把 `ConfigToml` 生成 `codex-rs/core/config.schema.json`（280,600 字节，按十进制 KB 记作 280 KB / 274 KiB）；协议走 `ts-rs` + `schemars` 生成 TS 和 JSON Schema fixture。规格与代码同源，物理上不可能分叉。
3. **一致性靠"重生成 + fixture 断言"这一对动作闭环**：改 Rust 类型 → 跑 `just write-config-schema` / `just write-app-server-schema` 覆盖 fixture → 再跑测试，测试把当前生成结果和提交的 fixture 逐字节比对，不一致就 panic 并直接告诉你该跑哪条命令。
4. **配置项的"文档"就是 Rust 的 `///` 注释本身。** `config.schema.json` 顶层 103 个配置项里 94 个带 `description`，文字全部来自 doc comment。写注释就是在写规格，不写注释就等于规格里出现一个空描述项。
5. **`execpolicy` 是唯一带"可执行规格"的业务语言。** 策略文件里的 `match` / `not_match` 是写在策略里的示例调用，加载时立即跑一遍：`match` 不中或 `not_match` 命中都直接报错。它不是文档，是 schema 里的断言。
6. **架构约束也落成了脚本。** `verify_tui_core_boundary.py` 禁止 `codex-tui` 直接依赖/import `codex-core`；`verify_bazel_clippy_lints.py` 校验 Bazel 的 clippy 参数与 Cargo workspace lints 一致。这两条都是硬失败，不是提醒。
7. **对 agent 的"嘱咐"极薄。** 全仓库只有 3 个 `AGENTS.md`（`code-mode-host`、`exec-server/src/sandbox_integrity`、`tui/src/bottom_pane`），全部是局部的"改这块时要注意什么"，没有根 `AGENTS.md`。codex 自己是靠 CI 的 `check-clean-worktree` 兜底的：任何 CI 步骤留下未提交改动就红。
8. **演进靠"同一份 README 追加 + 显式移除说明"，版本史外置。** `codex-rs/app-server/README.md` 是 935 行的增量式协议规格，新特性往上加节；废弃直接在节标题写 `Deprecated` / `removed` 并说替代方法。`CHANGELOG.md` 只有 5 行，正文甩给 GitHub releases。

## 2 机制与流程

### 2.1 规格地图

| 规格名 | 管什么 | 读者 | 是否有机器校验 |
| --- | --- | --- | --- |
| `docs/config.md` | 配置入口（已外链） | 人 | 否（只有 prettier 格式检查） |
| `codex-rs/core/config.schema.json` | `config.toml` 全部字段、类型、枚举、互斥约束 | **机器**（编辑器补全/校验） | **是**，`config_schema_matches_fixture` |
| `codex-rs/core/src/config/schema.md` | 开发者须知：改了 `ConfigToml` 要重生成 schema | 人（仓库内开发者） | 否（11 行纯文本） |
| `codex-rs/app-server-protocol/schema/typescript/**` | app-server JSON-RPC 的 TS 类型（数百个文件） | **机器**（TS/桌面客户端） | **是**，`typescript_schema_fixtures_match_generated` |
| `codex-rs/app-server-protocol/schema/json/**` | 同一套协议的 JSON Schema | **机器**（Python SDK 代码生成） | **是**，`json_schema_fixtures_match_generated` |
| `codex-rs/app-server/README.md` | app-server 每个方法/通知的语义、先后顺序、废弃说明 | 人（客户端作者） | 否（935 行散文，靠 code review） |
| `codex-rs/docs/protocol_v1.md` | v1 协议的实体词汇（Session / Task / Turn / UI） | 人 | 否，且文首自认可能与代码不一致 |
| `codex-rs/execpolicy/README.md` | 策略语言语法、匹配语义、CLI、返回 JSON 形状 | 人 + 机器 | 部分：README 的语法片段不校验，但语言自身的 `match`/`not_match` 在加载时校验 |
| `codex-rs/execpolicy/examples/example.codexpolicy` | 策略语法可运行样例（自带 match/not_match） | 人 | **是**（被测试加载即校验） |
| `codex-rs/code-mode-protocol/src/grpc/codex.code_mode.v1.proto` | code-mode 的 gRPC 消息定义 | **机器**（build.rs 生成 Rust） | **是**（类型由 protoc 生成，不存在"文档过期"） |
| `codex-rs/exec-server-protocol/src/protocol.rs` | exec-server 协议（85 KB 手写 Rust 类型） | 机器（序列化） | 部分：有 `rpc_tests` / `capabilities_tests`，但不导出 schema fixture |
| `AGENTS.md`（3 处） | 局部开发约定 | 人 + agent | 否（纯嘱咐） |
| `.github/ISSUE_TEMPLATE/*.yml` | issue 必填字段 | 人 | **是**（GitHub 表单强制 required 字段） |

### 2.2 配置规格：`///` 注释 → JSON Schema → 测试锁死

链路是单向的，没有第二份"手写文档"：

1. **来源**：`codex-rs/config/src/config_toml.rs` 的 `ConfigToml` 类型，字段上的 `///` 注释就是字段说明。`config/src/schema.rs:250-259` 的 `config_schema()` 用 `SchemaSettings::draft07()` 对 `ConfigToml` 生成 `RootSchema`，再把 `[features]`、`[mcp_servers]`、`shell_environment_policy` 的手工约束塞进去（`schema.rs:42-247`、`261-286`）。
2. **生成器**：独立 bin `codex-config-schema`，`config-schema/src/main.rs:18` 默认输出 `../core/config.schema.json`。
3. **触发**：`justfile:173-174` 的 `just write-config-schema`。
4. **产物用途**：`codex-rs/core/BUILD.bazel:35` 把它当资源打包；`.github/workflows/rust-release.yml:1719` 发版时 `cp codex-rs/core/config.schema.json dist/config-schema.json`，随 release 分发供编辑器集成。
5. **锁死**：`core/src/config/schema_tests.rs:14` 的 `config_schema_matches_fixture` 读仓库里的 fixture，重新生成一遍，`canonicalize` 排序键后比对；不一致就 panic，文案直接给命令（`schema_tests.rs:33-36`）。同一测试后半段还会再写一遍到临时目录做逐字节比对，并单独处理 Windows 的 CRLF（`schema_tests.rs:39-55`）。
6. **失败后怎么办**：按 panic 文案跑 `just write-config-schema`，把 diff 一起提交。CI 不需要单独的"schema 是否最新"job —— 普通测试就会红。

### 2.3 协议规格：Rust 类型 → TS/JSON Schema → fixture 锁死

app-server 协议是同一套思路，只是产物更多：

- **关键机制**：`app-server-protocol/src/lib.rs:54-61` 显示 schemars 和 ts_rs 只在 `#[cfg(test)]` 下引入，正常构建用的是 `app-server-protocol-noop-macros` 的空宏（`:54-56` 的 `cfg(not(test))`）。**也就是说"生成 schema 的能力只活在测试二进制里"**。
- 因此重生成也是跑测试：`justfile:177-178` 的 `just write-app-server-schema` 调 `app-server-protocol/scripts/write_schema_fixtures.py`，后者执行 `cargo test -p codex-app-server-protocol --lib schema_fixtures_tests::write_schema_fixtures_from_env -- --ignored`；对应测试 `schema_fixtures_tests.rs:95-99` 标了 `#[ignore]`，注释写明"invoked by `just write-app-server-schema`"。
- **锁死两边**：`schema_fixtures_tests.rs:17-35` 比对 TS 目录树（文件集合 + 每个文件内容），`schema_fixtures_tests.rs:38-42` 比对 JSON 目录树。任何一边多了/少了/改了一个字段都红，panic 文案同样给命令（`schema_fixtures_tests.rs:161-165`）。
- **下游共享**：TS 客户端读 `schema/typescript/`，Python SDK 从 `codex_app_server_protocol.v2.schemas.json` 生成类型（`sdk/python/scripts/update_sdk_artifacts.py:45-47` 定位该 bundle）。`codex-rs/app-server-protocol/src/export.rs:45` 给所有生成文件加 `// GENERATED CODE! DO NOT MODIFY BY HAND!` 头，且 `export.rs:154-181` 会在重生成时把该头补回每个文件。
- **另外两份协议**：`code-mode-protocol` 的 `build.rs:4-12` 用 tonic/prost 从 `src/grpc/*.proto` 现场生成 Rust 存根，proto 是唯一真相，不存在"文档跟不上"。`exec-server-protocol` 是手写 Rust 类型加 `rpc_tests`/`capabilities_tests`，**没有**导出 schema fixture。

### 2.4 execpolicy：规格语言自带可执行样例

`execpolicy` 的规则文件本身就是 Starlark（`parser.rs:4-10` 用 `starlark` crate 解析），每条规则可带两组样例：

- `match = [...]`：必须命中的调用；
- `not_match = [...]`：必须不命中的调用。

`README.md:9` 原话：`match` / `not_match` supply example invocations that are validated at load time (think of them as unit tests)。实现上 `rule.rs:258-292` 的 `validate_match_examples` 逐条跑匹配，没命中就返回 `Error::ExampleDidNotMatch`；`rule.rs:294-319` 的 `validate_not_match_examples` 反过来，命中就返回 `Error::ExampleDidMatch`。**由于校验发生在 parse 阶段，一个写错的样例等于让策略文件加载失败**——规格写错，程序起不来。

`examples/example.codexpolicy:3-14` 是这套写法的示范（`git reset --hard` 禁、`git reset --keep` 必须不中）。

### 2.5 架构与格式：把"约束"写成脚本

`blocking-ci` 是所有 PR 的唯一必过入口（`blocking-ci.yml:33-35` 把 `repo-checks` 列为可复用 job，`:48-60` 的 `required` job 声明依赖）。`repo-checks.yml` 里与"规格/一致性"直接相关的步骤：

| 步骤 | 脚本位置 | 管什么 |
| --- | --- | --- |
| 校验 Cargo manifest 继承 workspace 设置 | `.github/scripts/verify_cargo_workspace_manifests.py` | 包边界一致性 |
| 校验 `codex-tui` 不直接依赖 `codex-core` | `.github/scripts/verify_tui_core_boundary.py`（`repo-checks.yml:24`） | 架构分层 |
| 校验 Bazel clippy 参数与 Cargo lints 一致 | `.github/scripts/verify_bazel_clippy_lints.py`（`:27`） | 两套构建系统不漂移 |
| 根 README 只含 ASCII 白名单字符 | `scripts/asciicheck.py README.md`（`:66`） | 文本编码 |
| 根 README 目录与标题一致 | `scripts/readme_toc.py README.md`（`:68`） | 文档结构 |
| 格式检查 | `just fmt-check`（`:71`）→ `scripts/format.py` | justfile / rustfmt / buildifier / ruff |
| markdown 格式 | `pnpm run format`（`:73-74`）→ prettier | 根 `*.md` + `docs/*.md` |
| 工作区干净 | `.github/actions/check-clean-worktree`（`:77-78`） | 上一步留下的改动 |

`check-clean-worktree/action.yml:12-20` 的实现很关键：`git status --porcelain=v1` 非空就 `exit 1`。**这条把"生成型规格"变成了强制闭环**——如果 `fmt` 或任何生成步骤改了文件却没提交，PR 直接红。

注意 `repo-checks.yml:48` 附近代码注释说明 Bazel 因为 BuildBuddy key 被撤而暂时列为 advisory，`blocking-ci.yml:55-60` 的 `needs` 里确实没有 `bazel`。所以"Bazel 侧的一致性检查"当前不是硬门禁。

### 2.6 B 层：agent 在仓库里看到的规格

codex 自己实现了一套层级化指令发现机制（`core/src/agents_md.rs:1-18` 的模块注释就是它的规格）：

- 项目根由 `project_root_markers` 决定，默认 `.git`（`agents_md.rs:10-14`）；
- 从根到 cwd 逐级收集 `AGENTS.md` 并按该顺序拼接（`:15-17`）；不越过项目根（`:18`）；
- 优先读 `AGENTS.override.md`，再读 `AGENTS.md`（`:43-45`、`:279-303`）；
- user 级与 project 级之间插入固定分隔符 `--- project-doc ---`（`:49`）；
- 有总字节预算，超了截断并塞一条告警，告警文案直接教怎么改：`Trim your project instructions to fit the budget. If you need to keep them all, increase project_doc_max_bytes.`（`:51`、`:72-76`）。

但**codex 自己的仓库几乎不用这套机制**：3 个 `AGENTS.md` 都是局部、极短的，内容全是"改这块时的注意点"：

- `tui/src/bottom_pane/AGENTS.md`：改 paste-burst / chat-composer 状态机时必须同步更新模块文档，还给了个自查动作（`AGENTS.md:3-11`）；
- `exec-server/src/sandbox_integrity/AGENTS.md`：给评审者写"这一阶段的范围契约"——检查只发遥测、不改沙箱行为，列了支持的后端、明确的近似边界（`:1-8` 起），最后一句是 `Review against this scope.`；
- `code-mode-host/AGENTS.md`：测试里不许用 timeout/sleep 同步，等显式信号（`:1-3`）。

**没有任何机制强制 agent 先读 `AGENTS.md` 再动手。** 它只是被拼进上下文，属于嘱咐。真正强制的部分是：agent 改完代码不跑 `just fmt` / 不重生成 schema，CI 会红。

## 3 证据表

| # | 事实（一句话） | 证据（路径:行号） |
| --- | --- | --- |
| 1 | `docs/config.md` 三个小节全部外链到 developers.openai.com，仓库内不留正文 | `docs/config.md:3`、`:5`、`:7` |
| 2 | `docs/config.md` 唯一剩的正文是 lifecycle hooks 的管理端开关说明 | `docs/config.md:9-15` |
| 3 | `docs/sandbox.md` 全文三行，指向 developers 的 security 页 | `docs/sandbox.md:1-3` |
| 4 | `docs/execpolicy.md` 全文三行，指向 exec-policy 页 | `docs/execpolicy.md:1-3` |
| 5 | `docs/agents_md.md` 全文三行，指向 agents-md 指南 | `docs/agents_md.md:1-3` |
| 6 | `docs/skills.md` 全文三行，指向 skills 页 | `docs/skills.md:1-3` |
| 7 | 仓库明确不接外部 PR，贡献只能走 issue | `docs/contributing.md:5` |
| 8 | `codex-rs/config.md` 自述"配置文档已搬走" | `codex-rs/config.md:1-6` |
| 9 | `codex-rs/README.md` 全文只有标题和一行外链 | `codex-rs/README.md:1-3` |
| 10 | 开发须知：改了 `ConfigToml` 就重生成 schema，命令写死 | `codex-rs/core/src/config/schema.md:3-11` |
| 11 | 配置 schema 生成器的默认落盘路径 | `codex-rs/config-schema/src/main.rs:18` |
| 12 | `config_schema()` 用 draft07 从 `ConfigToml` 生成根 schema | `codex-rs/config/src/schema.rs:250-259` |
| 13 | `write_config_schema` 直接把 canonicalize 后的 JSON 写盘 | `codex-rs/config/src/schema.rs:315-318` |
| 14 | 一致性测试名与 fixture 解析 | `codex-rs/core/src/config/schema_tests.rs:14-22` |
| 15 | 不一致时 panic 文案指定修复命令 | `codex-rs/core/src/config/schema_tests.rs:33-36` |
| 16 | 二次断言做逐字节比对，含 Windows CRLF 归一 | `codex-rs/core/src/config/schema_tests.rs:39-55` |
| 17 | `shell_environment_policy` 的互斥约束有独立测试 | `codex-rs/core/src/config/schema_tests.rs:78-102` |
| 18 | `just write-config-schema` 的定义 | `justfile:173-174` |
| 19 | `just write-app-server-schema` 的定义 | `justfile:177-178` |
| 20 | `just write-hooks-schema` 的定义 | `justfile:181-182` |
| 21 | `just fmt-check` 的定义 | `justfile:54-55` |
| 22 | 发版把配置 schema 当产物分发 | `.github/workflows/rust-release.yml:1719` |
| 23 | 架构约束脚本在 repo-checks 里执行 | `.github/workflows/repo-checks.yml:24` |
| 24 | Bazel/Cargo lint 一致性脚本在 repo-checks 里执行 | `.github/workflows/repo-checks.yml:27` |
| 25 | README 目录一致性检查 | `.github/workflows/repo-checks.yml:68` |
| 26 | 格式检查跑 `just fmt-check` | `.github/workflows/repo-checks.yml:71` |
| 27 | markdown 只过 prettier 格式检查 | `.github/workflows/repo-checks.yml:73-74` |
| 28 | 工作区干净检查是 repo-checks 的最后一步 | `.github/workflows/repo-checks.yml:77-78` |
| 29 | 工作区不干净直接 fail 的实现 | `.github/actions/check-clean-worktree/action.yml:12-20` |
| 30 | `repo-checks` 属于阻塞 CI | `.github/workflows/blocking-ci.yml:33-35` |
| 31 | required job 的依赖列表不含 bazel（advisory） | `.github/workflows/blocking-ci.yml:55-60` |
| 32 | skipped/cancelled 也按失败处理 | `.github/scripts/check_ci_results.py:18-28`（判定在 `:18-22`、退出在 `:24-28`） |
| 33 | prettier 的 markdown 范围是根与 `docs/` | `package.json:6` |
| 34 | schemars/ts_rs 只在 test 下引入，正常构建用空宏 | `codex-rs/app-server-protocol/src/lib.rs:54-61` |
| 35 | TS fixture 树比对测试 | `codex-rs/app-server-protocol/src/schema_fixtures_tests.rs:17-35` |
| 36 | 重生成入口是 `#[ignore]` 测试，注释指明由 just 调起 | `codex-rs/app-server-protocol/src/schema_fixtures_tests.rs:95-99` |
| 37 | fixture 不一致时 panic 文案指定修复命令 | `codex-rs/app-server-protocol/src/schema_fixtures_tests.rs:161-165` |
| 38 | 生成文件强制带"禁止手改"头 | `codex-rs/app-server-protocol/src/export.rs:45` |
| 39 | 生成两份 bundle：全量 + v2 扁平 | `codex-rs/app-server-protocol/src/export.rs:257-265` |
| 40 | `match`/`not_match` 是加载时校验的示例，"当单测用" | `codex-rs/execpolicy/README.md:9` |
| 41 | 正向样例不命中即报错 | `codex-rs/execpolicy/src/rule.rs:258-292` |
| 42 | 反向样例命中即报错 | `codex-rs/execpolicy/src/rule.rs:294-319` |
| 43 | 策略语言由 starlark crate 解析 | `codex-rs/execpolicy/src/parser.rs:4-10` |
| 44 | 有专门测试验证 match/not_match 被执行 | `codex-rs/execpolicy/tests/basic.rs:517-518` |
| 45 | 官方样例策略自带 match 与 not_match | `codex-rs/execpolicy/examples/example.codexpolicy:3-14` |
| 46 | 废弃节标题与行为说明 | `codex-rs/app-server/README.md:519-530` |
| 47 | 已移除方法写"removed + 用什么替代 + 磁盘兼容仍保留" | `codex-rs/app-server/README.md:551-560` |
| 48 | 明说 opt-in 标识不代表客户端版本兼容 | `codex-rs/app-server/README.md:268` |
| 49 | 新旧 server 共存时字段可选、调用方须自行检查 | `codex-rs/app-server/README.md:295-296` |
| 50 | v1 协议文档自认可能与代码不符 | `codex-rs/docs/protocol_v1.md:5` |
| 51 | CHANGELOG 只有标题、Unreleased 与一条条目 | `CHANGELOG.md:1-5` |
| 52 | `announcement_tip.toml` 头部用注释写清求值规则与日期语义 | `announcement_tip.toml:1-6` |
| 53 | TUI 从 main 分支 raw 地址拉这份配置 | `codex-rs/tui/src/tooltips.rs:16-17` |
| 54 | 解析器有 8 个针对该格式的单测 | `codex-rs/tui/src/tooltips.rs:481`、`:524`、`:547`、`:561`、`:589`、`:620`、`:637`、`:666` |
| 55 | AGENTS.md 发现与拼接规则的模块级规格 | `codex-rs/core/src/agents_md.rs:1-18` |
| 56 | override 文件优先于普通 AGENTS.md | `codex-rs/core/src/agents_md.rs:43-45` |
| 57 | user/project 指令间固定分隔符 | `codex-rs/core/src/agents_md.rs:49` |
| 58 | 预算耗尽时的告警文案自带修复指引 | `codex-rs/core/src/agents_md.rs:51` |
| 59 | 局部 AGENTS.md 要求"改状态机就同步改模块文档"并给自查动作 | `codex-rs/tui/src/bottom_pane/AGENTS.md:3-11` |
| 60 | 局部 AGENTS.md 写的是"评审范围契约"，含明确的近似边界 | `codex-rs/exec-server/src/sandbox_integrity/AGENTS.md:1-8` |
| 61 | 局部 AGENTS.md 禁止用 sleep/timeout 同步测试 | `codex-rs/code-mode-host/AGENTS.md:1-3` |
| 62 | issue 表单把复现步骤设为必填 | `.github/ISSUE_TEMPLATE/4-bug-report.yml:15-27` |
| 63 | code-mode 协议的 proto 由 build.rs 现场生成 Rust | `codex-rs/code-mode-protocol/build.rs:4-12` |
| 64 | Python SDK 类型从 v2 schema bundle 生成 | `sdk/python/scripts/update_sdk_artifacts.py:45-47` |
| 65 | 参数注释 lint 的两个规则与默认级别 | `tools/argument-comment-lint/README.md:14-17` |
| 66 | markdownlint 配置指向一个不存在的文件，且全仓库无人调用 | `.markdownlint-cli2.yaml:5-6` |
| 67 | 顶层 `docs/` 的 10 个主题页都是外链跳板；config 页另留 7 行 lifecycle hooks 正文 | `docs/getting-started.md:1-3`、`docs/exec.md:1-3`、`docs/authentication.md:1-3`、`docs/example-config.md:1-3`、`docs/slash_commands.md:1-3`、`docs/config.md:9-15` |
| 68 | `config.schema.json` 为 280,600 字节（按十进制 KB 记作 280 KB / 274 KiB） | `codex-rs/core/config.schema.json`（文件大小统计，统计时点 748ab55ca7） |
| 69 | schema 顶层 103 个配置项，其中 94 个带 `description` | `codex-rs/core/config.schema.json`（`ConvertFrom-Json` 后顶层 `properties` 计数，统计时点 748ab55ca7） |
| 70 | `app-server/README.md` 共 935 行 | `codex-rs/app-server/README.md`（行数统计，统计时点 748ab55ca7） |
| 71 | markdown 只有 prettier、README ToC、ASCII 三类格式/结构校验，没有内容语义校验 | `.github/workflows/repo-checks.yml:65-74` |

## 4 规格如何约束代码

**不是靠"文档说了算"，而是靠"文档就是代码的投影"。** 三条具体路径：

1. **类型即规格，改代码等于改规格。** `ConfigToml` 的字段增删直接变成 schema 的增删；因为 fixture 测试存在，任何没同步 fixture 的改动都会在 `just test` 阶段报错。这条是**强制**。
2. **注释即字段文档。** `config.schema.json` 里 94/103 个顶层项带 `description`，内容是 `///` 注释。没写注释的字段在编辑器里就是"无说明项"。这条只是**嘱咐**——没有任何 lint 要求"公开配置字段必须有 doc comment"。
3. **构建系统一致性靠脚本。** `verify_bazel_clippy_lints.py` 防止 Cargo 和 Bazel 两套 lints 漂移；`verify_tui_core_boundary.py` 把"tui 不得依赖 core"这条架构决定变成硬失败。这两条是**强制**。

反向证据：`docs/contributing.md` 里**没有**"改配置要先改文档"这类流程要求（因为该文件只讲 issue 流程，且明确不收外部 PR）。仓库里对应的唯一书面要求是 `codex-rs/core/src/config/schema.md:6-11`，而它属于**嘱咐**——没有脚本检查"你改了这个文件没改那个文件"。

`argument-comment-lint`（`tools/argument-comment-lint/README.md:14-17`）是另一个方向的"代码里的小规格"：调用点的 `/*param*/` 注释必须与被调函数形参名一致，不一致就告警。注意它默认 `warn`，且 Bazel 那条 job 目前是 advisory，所以实际约束力介于嘱咐与强制之间。

## 5 规格如何约束测试

规格里的承诺有三类在测试里被钉住：

**例一 · 配置 schema 的字段形状。** `schema.rs:261-286` 手工加了 `shell_environment_policy` 的互斥规则（`exclude`/`filters` 不能同时出现、`filters`/`include_only` 不能同时出现）。这条承诺单独有测试 `shell_environment_policy_schema_rejects_mixed_filter_representations`（`schema_tests.rs:78-102`），断言 schema 的 `allOf` 里恰好是这两组 `not.required`。也就是说：**改了 schema 生成逻辑而不改这个测试，测试会红。**

**例二 · execpolicy 的匹配语义。** `tests/basic.rs:517-518` 的 `match_and_not_match_examples_are_enforced` 用一份内联策略（`:519-528`）验证"带 `--config` 前缀的调用不算命中 `git status`"，同时断言正向样例命中、反向样例不命中。加上 `rule.rs` 里两个 validate 函数，语义承诺（顺序匹配、前缀匹配、alternatives）都有对应测试。

**例三 · 协议 fixture 与"真实生成结果"一致。** `schema_fixtures_tests.rs:17-35` 不只比对文件内容，还额外断言：如果稳定版 `v2/ConfigRequirements.ts` 引用了 `../PathUri`，那么 `PathUri.ts` 必须真的被生成出来。这是在防"导出过滤逻辑误删依赖类型"这类结构性 bug。

反例（说明边界）：`codex-rs/docs/protocol_v1.md` 列出的实体词汇表（Session/Task/Turn/UI）**没有**任何测试锚定；它文首直接承认 `The code might not completely match this spec.`（`:5`）。这是"散文规格"的典型状态——写给人看，不参与门禁。

## 6 规格的演进

三套不同做法，按"是否被机器消费"分开：

1. **生成型规格（schema/TS）**：没有版本号，只有"当前生成结果"。演进 = 改 Rust 类型 → 重生成 → fixture diff 一起提交。下游（TS 客户端、Python SDK）在生成时跟齐，所以兼容性不靠协议版本号，靠"字段可选 + 调用方自己检查"。`app-server/README.md:295-296` 就是这个模式的自述：`architecture ... optional for compatibility with older app-servers. Current servers populate both fields; callers must check that both are present and non-null`。同页 `:268` 更直白：`The general experimentalApi opt-in does not identify a compatible GUI version.`
2. **散文规格（app-server README）**：**只追加、不重写**。新特性在文件末尾加 `# 标题` 节（935 行里几十个一级标题，按加入顺序排列）。废弃不删段落，而是在原处改写成"现在是什么行为"，例如 `:519` 的 `# Deprecated thread personality setting` 说明字段仍接受但 `friendly`/`pragmatic` 已不生效、老 flag 被忽略；`:551-560` 的 `thread/rollback` 直接写 `has been removed from the API`、给出替代方法 `thread/revert`，并额外说明"磁盘上历史事件的回放与迁移仍然保留，因为那不需要恢复新请求的支持"。这套写法有明确的判据：**线上行为变了就要在同一页留一句话。**
3. **版本史（CHANGELOG）**：已外置。`CHANGELOG.md:1` 一句话指向 GitHub releases，仓库里只保留 `## Unreleased` 和一条带 issue 号的条目（`:3-5`）。

`announcement_tip.toml` 是第四种、也是最特殊的一种：**这是一份会被线上拉取的运营配置**。`tui/src/tooltips.rs:16-17` 把 URL 写死为 `raw.githubusercontent.com/openai/codex/main/announcement_tip.toml`，即"发到 main 就生效"，无需发版。格式规则写在文件自己的注释里（`announcement_tip.toml:1-6`）：按顺序求值、最后命中的生效、日期是 UTC、`from_date` 含 `to_date` 不含、`version_regex` 匹配 CLI 版本、`target_app` 指定目标。解析逻辑在 `tooltips.rs` 里有 8 个单测（`:481` 起），包括"未知 `target_os` 要拒绝"这种防御性用例。**规格（toml 里的注释）与实现（解析器）之间仍然只有测试这一道锁，没有 schema 校验。**

## 7 查不到 / 未确认

1. **没有 markdown 链接检查器。** 全仓库 workflow 里搜不到 lychee / markdown-link-check 之类；`docs/*.md` 的跳转链接是否可用，CI 不验。`docs/` 里是否有死链，本次未逐条验证。
2. **`markdownlint` 配置是死的。** `.markdownlint-cli2.yaml:5-6` 的 `globs` 只指向 `docs/tui-chat-composer.md`，而该文件在 `docs/` 下不存在（`docs/` 共 15 个 md，无此文件）；且全仓库 grep `markdownlint` 无任何 workflow 调用。判断为遗留配置，但不排除在仓库外的 CI 里被使用。
3. **`codex-rs/docs/bazel.md` 未读完。** 只确认存在（5636 字节），未逐行核对它讲了什么，因此未在正文引用。
4. **`exec-server-protocol` 是否有隐藏的 schema 导出。** 我确认 `lib.rs` 只 re-export 模块，未见 schema fixture 目录；但它 85 KB 的 `protocol.rs` 是否在别处（如 app-server 的 schema 生成里）被间接纳入，未追踪到底。
5. **doc-test（`///` 里的代码块）是否被执行。** CI 全部走 `cargo nextest`（`codex-rs/.config/nextest.toml` 的 profile），nextest 不跑 doctest；我在 workflow 里没搜到 `cargo test --doc`。未找到"doc 示例必须编译"的门禁，但也不能断言仓库里没有 doctest 代码块。
6. **"改配置必须改文档"是否在评审规范里。** 仓库内只有 `core/src/config/schema.md:6-11` 这一处书面要求；`docs/contributing.md` 不讲代码流程（且声明不收外部 PR），所以内部评审是否有这条约定，仓库里查不到。
7. **局部 `AGENTS.md` 之外是否有团队级规范。** 未在仓库里找到 `CONTRIBUTING` 之外的开发流程文档（如 design doc 目录、RFC 目录）；判断 codex 团队把这类内容放在仓库外。
