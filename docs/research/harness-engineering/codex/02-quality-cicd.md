# codex · 代码规范、质量检查与 CI/CD

> 源码：`D:\codex\codex`，`main` @ `748ab55ca7`。全文只读源码与文档，未运行任何构建、测试或安装命令（`git log`、`git tag` 只读查询除外）。

## 1 结论摘要

1. **门禁全在 CI，本地零强制**：仓库里没有任何 git hook 配置（无 `.pre-commit-config.yaml`、`lefthook.yml`、`.husky/`），提交时不跑 lint；本地只有 `just fmt-check`、`just clippy`、`just test` 这些**命令**，跑不跑靠自觉（`justfile:49-61`、`justfile:81-92`）。
2. **一条 `just fmt` 覆盖五类文件、五组并行**：justfile 本身、`.rs`、BUILD/Starlark、Python SDK、Python 脚本各是一组，`ThreadPoolExecutor(max_workers=5)` 并行跑，任一组非零退出就打印组名并以 1 退出（`scripts/format.py:159-166`、`scripts/format.py:204-217`）。
3. **Rust 的 clippy 配置写了两份并被脚本比对**：Cargo 侧 `[workspace.lints.clippy]` 有 36 条 `deny`（`codex-rs/Cargo.toml:599-635`），Bazel 侧在 `.bazelrc` 里用 36 个 `--deny=` 重复一遍（`.bazelrc:131-171`），`verify_bazel_clippy_lints.py` 专门校验两边同步，防"本地过、Bazel 不过"（`repo-checks.yml:26-27`）。
4. **架构约束是 3 个精确脚本 + 1 份 cargo-deny 名单**，不是通用依赖图工具：`codex-tui` 不许依赖或 import `codex-core`（`verify_tui_core_boundary.py:16-21`）；workspace 级 crate feature 一律禁止，因为 Bazel 不读 feature（`verify_cargo_workspace_manifests.py:67-71`）；`async-trait`、`reqwest` 只能被白名单里的 crate 直接依赖（`codex-rs/deny.toml:242-271`）。
5. **PR 门禁与 main 门禁是两套**：`blocking-ci.yml` 是 PR 唯一必需入口，调用 7 个 reusable workflow，其中 6 个进入 `required` 的 `needs` 后由 `check_ci_results.py` 判"只有 success 才算过"（`blocking-ci.yml:13-61`、`check_ci_results.py:17-28`）；`rust-ci-full`（完整 clippy + nextest 矩阵）在 push main 时由 `postmerge-ci` 拉起，另外推到 `**full-ci` 分支或手动 `workflow_dispatch` 也能触发（`rust-ci-full.yml:2-9`、`postmerge-ci.yml:12-26`）。
6. **当前 PR 门禁里没有任何 Rust 测试**：`bazel` 被刻意从 `required.needs` 里摘掉（注释写"BuildBuddy key 撤销期间 advisory"，`blocking-ci.yml:53-54`），`argument-comment-lint` 也 `continue-on-error: true`（`rust-ci.yml:168`、`rust-ci.yml:253`）；PR 阶段真正阻塞的 Rust 检查只剩 `cargo fmt`、`cargo shear`、`bench-smoke`（`rust-ci.yml:76-103`）。
7. **两套构建体系分工写在文档里**：Cargo 是 crate 与 feature 的 source of truth，Bazel 负责 hermetic 构建、toolchain 和跨平台产物；因此 PR 主验证路径是 Bazel，`rust-ci.yml` 只保留 Cargo 原生小集合（`.github/workflows/README.md:10-18`、`codex-rs/docs/bazel.md:3-5`）。
8. **发布是"单写者 + 只进不退"**：所有渠道推进共用一个 `concurrency: group: rust-release, queue: max` 锁，注释明说乱序完成不能回滚 GitHub、npm、R2 与 canary 分支（`rust-release.yml:1608-1614`）；npm 侧 `npm_alpha_tag.py` 在版本不前进时改发一次性 tag，不动 `alpha`/`latest`（`npm_alpha_tag.py:28-44`）。
9. **没有回滚脚本、没有 kill switch**：在 `.github/scripts`、`scripts`、`docs`、`codex-cli/scripts` 下 grep `rollback|revert|dotrelease` 零命中；出事只能发新版本，或者翻一个仓库变量 `CODEX_PROVISIONED_MACOS_CANDIDATE` 关掉新的 macOS 签名通道（`rust-release.yml:1537`）。

## 2 机制与流程

### 2.1 规范与静态检查：逐个说清查什么、怎么触发、失败长什么样

`justfile` 把工作目录钉在 `codex-rs`（`justfile:1`），并把 shell 换成 `scripts/just-shell.py` 包装器（`justfile:4-6`）；Windows 与 Unix 各写一份 recipe（`justfile:86-92`）。常用入口：

| 命令 | 干什么 | 关键参数 | 失败长什么样 |
| --- | --- | --- | --- |
| `just fmt` / `just fmt-check` | 五组格式化，改文件 / 只检查 | `scripts/format.py [--check]` | `==> <组名> formatter failed` + 该组命令原始输出，退出 1（`format.py:209-216`） |
| `just clippy` / `just fix` | `cargo clippy --tests`，或 `--fix` | 无 | 编译错误/ deny 级 lint，非零退出（`justfile:57-61`） |
| `just test` | nextest 全量，不 fail-fast | `RUST_MIN_STACK=8388608`、`NEXTEST_PROFILE=local`（`justfile:8`、`:88`） | 失败用例列表；全局 `retries = 1`（`codex-rs/.config/nextest.toml:6`） |
| `just bench-smoke` | 把 benchmark 目标以 `--test` 模式跑一遍，只验能启动 | `just bench -- --test`（`justfile:100-106`） | 编译失败或 harness panic |
| `just bazel-test` | `bazel test --test_tag_filters=-argument-comment-lint //...` | `--keep_going`（`justfile:156-157`） | Bazel 的 FAIL/ERROR 汇总，脚本再 tail 200 行 test.log（`run-bazel-ci.sh:98-123`） |
| `just bazel-clippy` | 先列 target 再 `bazel build --config=clippy` | target 列表来自 `scripts/list-bazel-clippy-targets.sh`（`justfile:159-162`） | clippy 诊断 + `-Dwarnings` 生效（`.bazelrc:135`） |
| `just argument-comment-lint` | 参数注释 lint，默认走 Bazel aspect | `tools/argument-comment-lint/list-bazel-targets.sh`（`justfile:184-192`） | 两个 lint 在仓库运行里被提升为 error（`tools/argument-comment-lint/README.md:153-161`） |
| `just bazel-lock-check` | `bazel mod deps --lockfile_mode=error` | 无（`scripts/check-module-bazel-lock.sh:5-9`） | "Unable to verify MODULE.bazel.lock"，提示跑 `just bazel-lock-update` |

细节按工具拆开：

- **rustfmt**：edition 2024、`imports_granularity = "Item"`（`codex-rs/rustfmt.toml:1-4`）。`format.py` 不靠 Cargo 发现文件，而是 `git ls-files --cached --others --exclude-standard '*.rs'` 取全部源文件，`skip_children=true` 防重复递归，按 64 个一批避免 Windows 命令行超长（`format.py:45-80`）。CI 里另有 `cargo fmt -- --config imports_granularity=Item --check`，覆盖范围只到 workspace 成员，比 `just fmt-check` 窄（`rust-ci.yml:76-77`）。
- **clippy**：`codex-rs/clippy.toml` 管"行为型"配置——`expect/unwrap` 在测试里放行、`await-holding-invalid-types` 列三个 tokio 守卫类型、`disallowed-methods` 逐条给理由（例如 `sqlx::Pool::connect` 必须走 codex-state 的 shim，`ratatui` 禁硬编码颜色）（`clippy.toml:1-32`）。级别型配置在 `[workspace.lints.clippy]`，36 条 `deny`（`Cargo.toml:599-635`）。Bazel 侧的 clippy 不读 Cargo lint 级别，所以 `.bazelrc:131-134` 明写"这份 deny 清单要和 Cargo.toml 保持同步"。
- **cargo shear**：查未被使用的依赖，`--deny-warnings` 让 warning 也算失败（`rust-ci.yml:99-103`）；已知假阳性登记在 `[workspace.metadata.cargo-shear]`（`Cargo.toml:637-644`）。
- **argument-comment-lint**：自研 Dylint 库，两个 lint——`argument_comment_mismatch`（默认为 warn）、`uncommented_anonymous_literal_argument`（默认为 allow）（`tools/argument-comment-lint/README.md:12-18`）。触发走 Bazel aspect（`.bazelrc:174-176`），打包产物还通过 DotSlash 发布成独立工具（`README.md:77-80`）。
- **codespell**：跳过 `.git*`、锁文件、`*.snap`、`*test.ts` 等，`check-hidden = true`，忽略词 `ratatui`、`ser`、`iTerm` 等（`.codespellrc:3-6`）。CI 用官方 action，并先装 problem matcher 把拼写错误标到 diff 行上（`codespell.yml:21-26`）。
- **Prettier**：只管 `*.json`、`*.md`、`docs/*.md`、`.github/workflows/*.yml`、`**/*.js`（`package.json:6-7`），`printWidth=80`、`proseWrap="preserve"`（`.prettierrc.toml:1-8`）。
- **ruff**：根 `ruff.toml` 只有一行 `extend-exclude`（`ruff.toml:1`），真正配置在 `sdk/python/pyproject.toml`：`line-length=100`、`select=["E","F","I","B","C4"]`、`ignore=["E501"]`（`sdk/python/pyproject.toml:46-57`）。`just fmt` 用 `uv run --frozen --project sdk/python` 调 ruff（`format.py:116-148`），`sdk.yml` 另外跑 `ruff check --output-format=github` 与 `ruff format --check`（`sdk.yml:148-149`）。
- **buildifier**：所有 BUILD/WORKSPACE/MODULE/`.bzl` 文件，`-mode=check` 且 `-lint=off`（只管格式不管 lint 规则）；因为 Windows 不认 shebang，显式用 `dotslash` 调起（`format.py:105-113`）。
- **asciicheck / readme_toc**：根 README 只允许 ASCII 加少量规定码点，且 ToC 必须与标题一致（`repo-checks.yml:65-68`、`scripts/asciicheck.py:49-69`）。
- **大文件策略**：比较 base→head 新增/变化的 blob，超过 512000 字节就需要进允许清单，否则列出 `- path: N bytes > 512000 bytes` 并失败（`blob-size-policy.yml:44-49`、`scripts/check_blob_size.py:165-192`）；清单只有 8 个文件（`.github/blob-size-allowlist.txt:4-11`）。
- **bazel query 检查**：Windows 分片先跑 `bazel query` 把测试目标枚举成稳定列表，再按 shard 切分，注释强调 query 必须在前台完成，否则不同 job 可能拿到不同的部分列表（`bazel.yml:193-206`、`.github/scripts/run-bazel-query-ci.sh:5-8`）。
- **一个死配置**：`.markdownlint-cli2.yaml` 只把 `docs/tui-chat-composer.md` 列为 glob（`.markdownlint-cli2.yaml:5-6`），而这个文件在仓库里不存在，仓库内也没有任何地方调用 markdownlint——这条规则当前等于没开。

### 2.2 架构约束：crate 边界靠什么保证

不是靠依赖图工具，而是四个具体机制：

1. **一条硬边界脚本**：`codex-tui` 的 `Cargo.toml` 不得声明 `codex-core`，`tui/**/*.rs` 不得出现 `codex_core::`、`use codex_core`、`extern crate codex_core`；失败时打印"必须走 app-server protocol/client 边界"（`verify_tui_core_boundary.py:16-21`、`:32-41`）。这是全仓唯一被脚本化的分层规则。
2. **清单一致性**：crate 必须 `version/edition/license` 继承 workspace、必须 `[lints] workspace = true`（否则 clippy 会漏掉 workspace 级 lint）、包名必须符合目录约定、不得新增 `[features]`（`verify_cargo_workspace_manifests.py:6-9`、`:116-150`）。失败输出逐文件列条目，例如 `set `version.workspace = true` in `[package]``。
3. **依赖 owner 白名单**：`cargo-deny` 的 `bans` 段把 `async-trait`、`reqwest` 写成"默认禁止，只允许这些 wrapper 直接依赖"，理由写在 reason 里（`async-trait` 要求原生 async trait；`reqwest` 要求走 `codex-http-client`，`deny.toml:240-271`）。同文件还要求 git 依赖必须钉到 `rev`、未知 registry/git 一律 deny（`deny.toml:316-322`）。
4. **Bazel 与 Cargo 的等价性**：`.bazelrc` 的 clippy flag 必须与 Cargo workspace lints 一致（`verify_bazel_clippy_lints.py:30-36`），`MODULE.bazel.lock` 必须是最新的（`check-module-bazel-lock.sh:5-9`）。

人的层面是 `CODEOWNERS`：核心 crate（`arg0`、`codex-mcp`、`core`、`exec-server*`、`extension-api`、`prompts`、`utils/path-uri`）与签名/发布相关路径（`setup-akv-pkcs11-codesigning`、`macos-signing`、`rust-release.yml`、`CODEOWNERS` 自身）都要求 core-agent-team 审（`.github/CODEOWNERS:1-17`）。

### 2.3 CI 流水线

触发器分三档：PR、push main、push tag。下表只列与质量门禁相关的 workflow（目录下共 28 个 yml，其余是 issue 机器人、CLA、python 发布等）。

| workflow | 触发 | 关键 job（矩阵） | 超时 | 缓存 | 并发/取消 | 说明 |
| --- | --- | --- | --- | --- | --- | --- |
| `blocking-ci` | PR、push main | 7 个 reusable（bazel、blob-size-policy、cargo-deny、codespell、repo-checks、rust-ci、sdk）+ `required` fan-in（`needs` 只含 6 个，不含 bazel） | 继承子流程 | 继承 | 无 | PR 唯一必需入口；`required` 用 `always()` 跑，避免依赖失败导致必需检查显示成功（`blocking-ci.yml:48-61`） |
| `bazel` | 被调用 / 手动 | `test`（mac 2 + linux 2，arm Linux 注释停用）、`test-windows-shard`（1-4）、`test-windows`（fan-in）、`test-windows-native-main`（仅 main）、`clippy`（linux/mac/win）、`verify-release-build` | 30 分钟（native main 40） | `prepare-bazel-ci` 按 job 分 scope 恢复/保存 repository cache（`bazel.yml:57-62`、`:121-129`） | 非 main 上 `cancel-in-progress: true`（`bazel.yml:10-14`） | PR 阶段 Rust 主验证路径，但当前不进 `required` |
| `rust-ci` | 被调用 / 手动 | `changed`（路径检测）→ `general`（fmt + bench-smoke）、`cargo_shear`、`argument_comment_lint_package`、`argument_comment_lint_prebuilt`（3 平台）→ `results` | 30 分钟（arglint） | dylint 工具链按 Cargo.lock hash 缓存（`rust-ci.yml:133-143`） | 无 | `changed` 用 `git diff --name-only` 决定跑不跑，改 README 时直接判定"不需要 CI"（`rust-ci.yml:44-53`、`:242-247`） |
| `repo-checks` | 被调用 | 单个 `build-test`：清单校验、tui 边界、clippy 同步、6 个 Python 单测、ASCII/ToC、`just fmt-check`、`pnpm run format`、干净工作区 | 10 分钟 | 无 | 无 | 跨语言格式与架构校验的集中地（`repo-checks.yml:7-78`） |
| `postmerge-ci` | push main | `rust-ci-full`、`v8-canary` + `results` | 继承 | 继承 | 无 | main-only 信号不占 PR 延迟（`postmerge-ci.yml:12-26`） |
| `rust-ci-full` | push main（经 `postmerge-ci`）、push `**full-ci` 分支 / 被调用 / 手动（`rust-ci-full.yml:2-9`） | `general`、`cargo_shear`、`argument_comment_lint_package/prebuilt`、`cargo_voice_inputs`、`lint_build`（6 个 dev + 3 个 release 平台）、`lint_build_musl`、5 个平台 nextest、`results` | 30 分钟（lint）、120 分钟（voice/arglint） | cargo home 按 lockfile+toolchain hash；sccache（GHA 后端或磁盘回退）；musl 额外缓存 APT；cargo timings 作产物（`rust-ci-full.yml:266-338`、`:386-392`） | 无 | 完整 clippy `-D warnings` 与 nextest 矩阵 |
| `rust-ci-full-nextest-platform` | 被调用 | `archive`（构建 nextest archive）→ `shard` 1/2/3/4（`--partition hash:N/4`） | 60 分钟 | 与 lint 相同的 cargo/sccache key | 无 | Windows ARM64 在 x64 交叉编译 archive、再到 ARM64 原生分片重放（`rust-ci-full.yml:542-559`、`rust-ci-full-nextest-platform.yml:291-308`） |
| `rust-release` | push tag `rust-v*.*.*` | `tag-check` → `build`/`build-macos-voice`/`build-windows` → `sign-macos-binaries` → `package-macos` → `sign-macos-dmg` → `finalize-macos` → `stage-npm-packages`/`argument-comment-lint-release-assets` → `release` → `publish-dotslash`/`publish-r2-assets` → `publish-npm`/`publish-r2` → `update-branch`/`winget`/`deploy-dev-website` | 120 分钟（build）、45（签名/打包）、30（finalize） | 发布不依赖 CI 缓存 | 外层按 tag 分组、`cancel-in-progress: false`；发布 job 另加 `group: rust-release, queue: max` 锁（`rust-release.yml:22-24`、`:1608-1614`） | 见 2.5 |
| `v8-canary` | PR、被调用、手动 | `metadata`（自研变更检测）→ 大矩阵 `build` | — | — | 非 main 上取消旧运行 | 变更检测脚本是唯一真相，不用 path filter（`v8-canary.yml:3-14`） |

失败重试只有三处是显式的：nextest 全局 `retries = 1`（`codex-rs/.config/nextest.toml:1-6`）、npm 发布最多 3 次（间隔 10s、20s，且"已发布过"视为成功跳过，`rust-release.yml:1997-2021`）、R2 上传 `AWS_MAX_ATTEMPTS=6` + standard retry（`r2-release.yml:42-43`）。Bazel 侧没有自动重跑；`run-bazel-ci.sh` 做的是失败后把失败 test.log 尾部 200 行贴进日志（`run-bazel-ci.sh:98-123`）。

### 2.4 构建与产物：Cargo 与 Bazel 为什么并存

两者不是冗余，而是分工：Cargo 持有 crate/feature 定义（Bazel 通过 `rules_rs` 从 `Cargo.toml`/`Cargo.lock` 导入依赖），Bazel 提供 hermetic 工具链、交叉编译和可远程执行的测试（`codex-rs/docs/bazel.md:3-21`）。代价是两边必须一致，于是有了 2.2 里的清单校验与 clippy flag 比对；Bazel 侧的 release 产物通道当前被关掉，release matrix 只跑 `build-system: [cargo]`（`rust-release.yml:86`）。

产物四类：

- **裸二进制**：`codex`、`codex-code-mode-host`、`codex-exec-server`、`codex-responses-api-proxy`、`bwrap`（Linux）、`codex-windows-sandbox-setup`/`codex-command-runner`（Windows），按 target × bundle（`primary` 与 `app-server`）打包（`rust-release.yml:93-131`）。
- **Codex 包归档**：`build-codex-package-archive.sh` 按 bundle 选变体名与入口（`codex-package` / `codex-app-server-package`），自动探测 `bwrap`、`codex-command-runner`、sandbox setup 等资源二进制，最后调 `scripts/build_codex_package.py` 生成 `.tar.gz` 与 `.tar.zst`（`build-codex-package-archive.sh:115-168`、`:191-207`）。
- **npm 包**：`stage_npm_packages.py` 对 6 个平台 target 逐个调 `codex-cli/scripts/build_npm_package.py`，产出根包、平台包、`codex-responses-api-proxy`、`codex-sdk` 的 tgz（`stage_npm_packages.py:19-30`、`rust-release.yml:1591-1599`）；`codex-cli/package.json` 是 `@openai/codex` 的壳，`bin` 指向 `bin/codex.js`（`codex-cli/package.json:1-15`）。
- **其他**：Python runtime wheel、调试符号归档、`argument-comment-lint` 独立包、config schema json、DotSlash manifest（`rust-release.yml:1678`、`:1717-1719`、`:1822-1829`）。

### 2.5 发布与线上验证

**版本号策略**：tag 形如 `rust-vX.Y.Z[-alpha.N[.M]]`，`tag-check` 先校验格式（正则见 `releases.py:8-11`），再要求 tag 里的版本与 `codex-rs/Cargo.toml` 第一条 `^version` 完全相等，不等就 `❌  Tag x ≠ Cargo.toml y` 退出（`rust-release.yml:34-57`）。main 上的 workspace 版本恒为 `0.0.0`（`codex-rs/Cargo.toml:174-181`），发布提交是单独的 version-bump 提交：实测 `rust-v0.158.0` 指向的提交只改 `codex-rs/Cargo.toml` 一个文件，且该提交不是当前 main 的祖先。发布说明直接取 tag 所指提交的 commit message（截到 124,998 字符，`rust-release.yml:1654-1672`），所以"打 tag 的提交信息就是 release notes"。`CHANGELOG.md` 只剩一句"changelog 在 releases 页"（`CHANGELOG.md:1`）。

**渠道与顺序**（都在同一个发布锁下）：

1. `release` job 判 prerelease/make_latest：版本里有 `-` 即 prerelease；否则用 `releases.py --check-github latest` 比大小，只有更大的稳定版才 `make_latest=true`（`rust-release.yml:1721-1739`、`releases.py:43-57`）；npm 侧只给纯 `X.Y.Z` 与 `X.Y.Z-alpha.N[.M]` 发，后者打 `alpha` tag（`rust-release.yml:1741-1758`）。
2. GitHub Release：`publish-github-release.sh` 先 GraphQL 查 tag 是否已有 release；没有就先校验 tag 存在（防止 create API 从默认分支造 tag），非 prerelease 建 draft，上传全部 `dist/**`（`--clobber`），最后 `--draft=false --latest`；prerelease 失败时 trap 删掉半成品 release（`publish-github-release.sh:14-40`）。
3. DotSlash：调 pinned 的 `facebook/dotslash-publish-release`，把 `.github/dotslash-config.json` 等配置里声明的资产整理成 manifest 上传（`rust-release.yml:1809-1838`、`.github/actions/publish-dotslash/action.yml:31-52`）。
4. R2：分 `assets` 与 `finalize` 两段，第二段要等 GitHub release 与 DotSlash 都成功（`rust-release.yml:1774-1807`、`r2-release.yml:35-59`）。
5. npm：从 Release 下载 tgz，平台包先发、根包最后发（根包一发就推进 `@openai/codex@latest`，所以它引用的平台包必须先在 registry 里，`rust-release.yml:1915-1933`）；串行发布避免 409，逐包用 `npm_alpha_tag.py` 决定 tag，OIDC 免 token（`rust-release.yml:1898-1995`）。
6. 收尾：`update-branch` 用 `force=true` 更新 `latest-alpha-cli` 分支，但先用 `releases.py --check-github canary` 比版本，只有前进才更新（`rust-release.yml:2148-2173`）；stable 版本额外发 WinGet（`rust-release.yml:2062-2122`）和触发 developers.openai.com 部署（`:2033-2060`）。

**签名**：Windows 用 Azure Trusted Signing，OIDC 登录，签 `codex`、`codex-responses-api-proxy`、sandbox setup、command runner 以及 `install.ps1`（`.github/actions/windows-code-sign/action.yml:35-80`、`rust-release-windows.yml:435-447`）。macOS 走受保护的 `codesigning` 环境 + Azure Key Vault + PKCS#11，签名脚本集合在 `.github/scripts/macos-signing/`（`rust-release.yml:695`、`.github/CODEOWNERS:11-13`）。Linux 用 cosign `sign-blob` 生成 `.sigstore` 包，并显式用 v2 bundle 格式以兼容老安装器（`.github/actions/linux-code-sign/action.yml:37-71`）。

**线上验证**（发布前后两段）：

- 发布前：打包产物要过 smoke 测试——CLI 公共命令、版本号与发布源一致、内置执行器初始化并强制沙箱、app-server 走 Python SDK、三平台调试符号能解析（`scripts/codex_package/smoke_tests/test_codex_package.py:52`、`:62`、`:75`、`:370`、`:484-533`）。macOS 候选包额外验签名、entitlement、profile、架构、staple 与 Gatekeeper（`rust-release-provisioned-macos.yml:173-181`）。
- 发布后：PyPI 是轮询确认——最多 30 次、每次间隔 10 秒，比对 registry 上的文件名集合与期望集合完全相等才算通过（`verify_pypi_release.py:24-64`），在 `python-sdk-release.yml:127-132`、`:169-172` 调用。GitHub/npm/R2 通道没有等价的"拉回来验一遍"步骤，靠下一步消费方和 `npm view` 的 tag 比较间接兜底（`npm_alpha_tag.py:19-25`）。

### 2.6 回滚能力：没有专门机制

结论先说：**仓库里没有 rollback 脚本、没有 revert 自动化、没有 kill switch、没有 dotrelease 概念、没有功能开关框架**。证据是 grep 结果为零（`rollback|revert` 在 `.github/scripts`、`scripts`、`docs`、`codex-cli/scripts` 下零命中；`dotrelease` 全仓零命中；`feature flag|kill switch` 在 workflow 与脚本目录零命中）。代码里大量 `rollback` 字样都是业务语义（会话回滚、workspace 切换回滚），与发布无关。

出事时实际靠四样东西恢复：

1. **发一个更大的版本**。所有指针（GitHub `latest`、npm `alpha/latest`、R2、`latest-alpha-cli` 分支）都是"只进不退"：`releases.py:32-40` 比版本大小，不前进就不更新；`npm_alpha_tag.py` 遇到不前进的版本改发 `release-<version>-<tag>` 一次性 tag（`npm_alpha_tag.py:36-44`）。
2. **删掉半成品**。只有 prerelease 有清理 trap（`publish-github-release.sh:25-31`）；stable 发布到一半失败没有自动撤销。
3. **重跑 workflow**。发布 job 幂等设计明显：npm 遇到 "previously published" 直接跳过，R2 用 S3 覆盖写，GitHub release 用 `--clobber`（`rust-release.yml:2006-2013`、`publish-github-release.sh:34-35`）。
4. **翻仓库变量关掉某条新通道**：`CODEX_PROVISIONED_MACOS_CANDIDATE` 控制 macOS provisioned 签名通道是否参与发布，关掉后退回旧的签名产物（`rust-release.yml:1537`、`:1633`、`:1681`、`:1832`；`.github/scripts/macos-signing/README.md:29-35`）。这是唯一一处"开关式"降级。

### 2.7 B 层：agent 开发 codex 时，哪些是强制、哪些只是嘱咐

**强制（脚本/CI 每次必跑，绕不过）**：`blocking-ci` 的 6 个 workflow（blob-size、cargo-deny、codespell、repo-checks、rust-ci、sdk）；其中 `repo-checks` 会跑 `just fmt-check`、`pnpm run format`、三个架构脚本、6 组 Python 单测（`.github/workflows/repo-checks.yml:34-50`），并在最后用 `git status --porcelain` 要求工作区干净（`repo-checks.yml:70-78`、`.github/actions/check-clean-worktree/action.yml:12-19`）。绝大多数 job 都以这个 clean-worktree 步骤收尾，等于"你的命令不许留下副产物"。

**嘱咐（提示词/文档/命令，模型可能不照做）**：根目录没有 `AGENTS.md`，全仓有 3 个子目录级 `AGENTS.md`：`codex-rs/code-mode-host/AGENTS.md:1-3` 只有一句"不要用 sleep/超时同步测试"；`codex-rs/exec-server/src/sandbox_integrity/AGENTS.md:1-43` 写的是评审范围契约；`codex-rs/tui/src/bottom_pane/AGENTS.md:1-12` 要求改状态机时同步更新模块文档。`docs/contributing.md` 不是给 agent 的开发指南，它开头就说仓库不接受外部代码贡献（`docs/contributing.md:5`）。`codex-rs/docs/bazel.md` 是唯一成体系的开发说明，靠文字嘱咐"加 crate 要写 BUILD.bazel、改依赖要 `just bazel-lock-update`"（`bazel.md:89-118`）。

**codex 不会在本地自动跑 lint 再提交**：仓库无 git hook，也没有"提交前跑 just fmt"的别名；`just` 里只有主动调用的 `fmt-check`/`clippy`（`justfile:49-61`）。它自己作为产品时支持生命周期 hook（`pre-tool-use`、`post-tool-use`、`stop`、`session-start` 等，`codex-rs/hooks/` 下每个事件一份 input/output schema），团队可以用 `post-tool-use` hook 在编辑后跑 formatter——但这需要用户/管理员配置，不是仓库自带（`docs/config.md:9-15`）。仓库根也没有 `codex.toml`/`.codex/` 配置来给自己挂 hook。

## 3 证据表

| # | 事实（一句话） | 证据（路径:行号） |
| --- | --- | --- |
| 1 | `justfile` 把工作目录固定为 `codex-rs`，shell 换成 `scripts/just-shell.py` | `justfile:1`、`justfile:4-6` |
| 2 | `just fmt` / `fmt-check` 都转发给 `scripts/format.py`（带/不带 `--check`） | `justfile:49-55` |
| 3 | `format.py` 有 5 个 formatter 组：just、Rust、Bazel/Starlark、Python SDK、Python scripts | `scripts/format.py:159-166` |
| 4 | 5 组并行跑，任一组失败打印组名并返回 1 | `scripts/format.py:204-217` |
| 5 | Rust 文件列表来自 `git ls-files --cached --others`，跳过子模块避免重复递归 | `scripts/format.py:45-73` |
| 6 | buildifier 走 dotslash，`-mode=check` 且 `-lint=off` | `scripts/format.py:105-113` |
| 7 | rustfmt 配置：edition 2024、`imports_granularity = "Item"` | `codex-rs/rustfmt.toml:1-4` |
| 8 | clippy 行为配置：测试里放行 unwrap/expect，禁 3 类 tokio 守卫跨 await，禁 sqlx 直连与 ratatui 硬编码颜色 | `codex-rs/clippy.toml:1-32` |
| 9 | workspace 级 clippy 有 36 条 `deny`（含 `unwrap_used`、`expect_used`、`disallowed_methods`） | `codex-rs/Cargo.toml:599-635` |
| 10 | Bazel 侧在 `.bazelrc` 用 36 个 `--deny=` 重复同一份清单，并要求与 Cargo.toml 同步 | `.bazelrc:131-171` |
| 11 | CI 用脚本校验 Bazel clippy flag 与 Cargo workspace lints 一致 | `.github/scripts/verify_bazel_clippy_lints.py:30-36`、`.github/workflows/repo-checks.yml:26-27` |
| 12 | 清单策略：继承 workspace 的 version/edition/license、必须 `[lints] workspace = true`、包名符合目录约定 | `.github/scripts/verify_cargo_workspace_manifests.py:6-9`、`:116-132` |
| 13 | 禁止新增 workspace crate `[features]`，理由是不加 Bazel 会读不到、会漏掉被 feature 藏住的问题 | `verify_cargo_workspace_manifests.py:67-71`、`:134-150` |
| 14 | codex-tui 不得依赖或 import codex-core，失败提示改走 app-server 边界 | `.github/scripts/verify_tui_core_boundary.py:16-21`、`:32-36` |
| 15 | cargo-deny 用 wrapper 白名单限制 `async-trait`、`reqwest` 的直接依赖方 | `codex-rs/deny.toml:240-250`、`:253-271` |
| 16 | cargo-deny 还禁止未知 registry/git，git 依赖必须钉 `rev` | `codex-rs/deny.toml:316-322` |
| 17 | codespell 的跳过清单、隐藏文件检查、忽略词在仓库根配置 | `.codespellrc:3-6` |
| 18 | markdownlint 只配了一个 glob `docs/tui-chat-composer.md`，该文件不存在且无人调用 | `.markdownlint-cli2.yaml:5-6` |
| 19 | Prettier 只管 json/md/docs/`.github/workflows/*.yml`/js，宽度 80 | `package.json:6-7`、`.prettierrc.toml:1-8` |
| 20 | 根 ruff.toml 只有 exclude；真实 lint 规则在 sdk/python 的 pyproject | `ruff.toml:1`、`sdk/python/pyproject.toml:46-57` |
| 21 | 大 blob 上限 512000 字节，超限需登记 allowlist | `.github/workflows/blob-size-policy.yml:44-49` |
| 22 | allowlist 只有 8 条，含 `MODULE.bazel.lock` 与两个 schema json | `.github/blob-size-allowlist.txt:1-11` |
| 23 | 每个 job 结尾检查工作区干净，发现未跟踪/已改动文件即 fail | `.github/actions/check-clean-worktree/action.yml:12-19` |
| 24 | `repo-checks` 超时 10 分钟，串起 3 个架构脚本、6 组 Python 单测、两种格式化检查 | `.github/workflows/repo-checks.yml:7-78`、`:34-50` |
| 25 | PR 必需入口是 `blocking-ci` 的 `required` job，用 `always()` 保证失败可见 | `.github/workflows/blocking-ci.yml:48-52` |
| 26 | `required` 的依赖里没有 `bazel`，注释说明 BuildBuddy key 撤销期间 Bazel 是 advisory | `.github/workflows/blocking-ci.yml:53-61` |
| 27 | fan-in 判定脚本只接受 `success`，skipped/cancelled 也算失败 | `.github/scripts/check_ci_results.py:17-28` |
| 28 | PR 阶段 Rust 检查只剩 cargo fmt、cargo shear、bench-smoke | `.github/workflows/rust-ci.yml:76-103` |
| 29 | argument-comment-lint 的 Bazel 任务 `continue-on-error: true`，且 results 里明确不改判 | `.github/workflows/rust-ci.yml:168`、`:253-257` |
| 30 | Bazel 测试矩阵：mac 2 个 + linux 2 个目标，arm Linux 因 flaky 注释停用 | `.github/workflows/bazel.yml:22-42` |
| 31 | Windows Bazel 测试按 4 个 shard 跑，再用一个 fan-in job 还原原检查名 | `.github/workflows/bazel.yml:135-149`、`:240-255` |
| 32 | 原生 Windows Bazel 测试只在 push main 或手动时跑，超时放宽到 40 分钟 | `.github/workflows/bazel.yml:257-266` |
| 33 | `verify-release-build` 用 fastbuild + 关掉 debug-assertions 来覆盖 release-only 代码路径 | `.github/workflows/bazel.yml:495-517` |
| 34 | Bazel 并发组在非 main 上取消旧运行，main 上不取消 | `.github/workflows/bazel.yml:10-14` |
| 35 | 完整 Cargo 门禁在 main 上：9 个 lint/build 组合（6 dev + 3 release）跑 `clippy -D warnings` | `.github/workflows/rust-ci-full.yml:174-225`、`:383-384` |
| 36 | nextest 先构建 archive 再按 `hash:N/4` 分 4 片跑，Windows ARM64 在 x64 交叉编译 | `.github/workflows/rust-ci-full-nextest-platform.yml:291-308`、`rust-ci-full.yml:542-559` |
| 37 | nextest 全局重试 1 次；慢测试每 30 秒记一次、连续 2 个周期（60 秒）终止 | `codex-rs/.config/nextest.toml:1-6` |
| 38 | 发布 tag 必须与 `codex-rs/Cargo.toml` 的版本字符串相等，否则 `❌` 退出 | `.github/workflows/rust-release.yml:34-57` |
| 39 | 版本格式正则只允许 `X.Y.Z`、`-alpha[.N[.M]]`、`-beta[.N]` | `.github/scripts/releases.py:8-19` |
| 40 | `make_latest` 只有稳定版且版本更大时才为 true，相等时允许补完发布 | `.github/scripts/releases.py:43-57` |
| 41 | 发布说明取 tag 所指提交的 commit message，截断到 124,998 字符 | `.github/workflows/rust-release.yml:1654-1672` |
| 42 | 发布 job 用 `group: rust-release, queue: max` 串行化，注释写明乱序不能回滚任何渠道 | `.github/workflows/rust-release.yml:1608-1614` |
| 43 | npm 只给纯版本与 `alpha.N` 发，prerelease 走 `alpha` tag | `.github/workflows/rust-release.yml:1741-1758` |
| 44 | npm 平台包先发、根包最后发，避免根包推进 latest 时引用了还不存在的平台包 | `.github/workflows/rust-release.yml:1915-1933` |
| 45 | npm 发布串行 + 最多 3 次重试，已发布视为成功 | `.github/workflows/rust-release.yml:1956-2021` |
| 46 | 不前进的版本改发一次性 tag，不动 alpha/latest 指针 | `.github/scripts/npm_alpha_tag.py:28-44` |
| 47 | GitHub release 先查 tag 是否已有 release，prerelease 失败时删半成品 | `.github/scripts/publish-github-release.sh:7-32` |
| 48 | Windows 用 Azure Trusted Signing（OIDC 登录）签全部 exe 与 install.ps1 | `.github/actions/windows-code-sign/action.yml:35-80`、`rust-release-windows.yml:435-447` |
| 49 | Linux 用 cosign `sign-blob`，保持 v2 bundle 格式兼容旧安装器 | `.github/actions/linux-code-sign/action.yml:37-71` |
| 50 | macOS 候选包发布前验签名、entitlement、profile、架构、staple 与 Gatekeeper | `.github/workflows/rust-release-provisioned-macos.yml:173-181` |
| 51 | 唯一"开关式"降级是仓库变量 `CODEX_PROVISIONED_MACOS_CANDIDATE` | `.github/workflows/rust-release.yml:1537`、`:1633` |
| 52 | `latest-alpha-cli` 分支用 force push 更新，但先做版本前进判断 | `.github/workflows/rust-release.yml:2148-2173` |
| 53 | PyPI 发布后轮询最多 30 次×10 秒，文件名集合完全匹配才算成功 | `.github/scripts/verify_pypi_release.py:24-64` |
| 54 | 打包产物 smoke 测试覆盖 CLI 命令、版本一致、沙箱强制、app-server/SDK、调试符号 | `scripts/codex_package/smoke_tests/test_codex_package.py:52-533` |
| 55 | Cargo 与 Bazel 的分工：Cargo 是 crate/feature 的 source of truth，Bazel 负责 hermetic 与跨平台 | `codex-rs/docs/bazel.md:3-21` |
| 56 | PR 用 Bazel 主验证，Cargo 原生只留 fmt/shear/arglint | `.github/workflows/README.md:10-18` |
| 57 | 发布矩阵当前只跑 Cargo（Bazel 发布通道关闭） | `.github/workflows/rust-release.yml:86` |
| 58 | 全仓没有 git hook 配置，也没有提交前自动 lint（无 `.pre-commit-config.yaml`/`lefthook.yml`/`.husky/`） | `justfile:49-61` 只有主动命令；仓库根无 hook 文件 |
| 59 | 全仓 3 个子目录级 `AGENTS.md`，根目录没有 | `codex-rs/code-mode-host/AGENTS.md:1-3`、`codex-rs/exec-server/src/sandbox_integrity/AGENTS.md:1-43`、`codex-rs/tui/src/bottom_pane/AGENTS.md:1-12` |
| 60 | 仓库自述不接受外部代码 PR，contributing 不是开发指南 | `docs/contributing.md:5` |
| 61 | codex 作为产品支持 pre/post-tool-use、stop、session-start 等生命周期 hook | `codex-rs/hooks/`（每事件一对 input/output schema）、`docs/config.md:9-15` |
| 62 | 没有回滚脚本、没有 kill switch 的零命中证据 | 统计：`.github/scripts`、`scripts`、`docs`、`codex-cli/scripts` 四个目录递归 grep `rollback\|revert` 各 0 文件命中；`dotrelease` 全仓 0 命中（统计时点 748ab55ca7） |

## 4 强制 vs 嘱咐

| 事项 | 性质 | 载体与证据 | 会不会被绕过 |
| --- | --- | --- | --- |
| 5 类文件格式化 | 强制 | `repo-checks` 跑 `just fmt-check` + `pnpm run format`（`repo-checks.yml:70-74`） | 不能，但只在 CI 跑；PR 可在本地先漏过，CI 再打回 |
| 工作区干净 | 强制 | 每个 job 末尾 `git status --porcelain`（`check-clean-worktree/action.yml:12-19`） | 不能 |
| Rust clippy（36 条 deny） | 强制 | Bazel clippy 与 full Cargo clippy（`.bazelrc:131-171`、`rust-ci-full.yml:383-384`） | PR 阶段部分可绕：Bazel 任务 advisory |
| 未用依赖 | 强制 | `cargo shear --deny-warnings`（`rust-ci.yml:99-103`） | 不能 |
| 拼写 | 强制 | `codespell`（`codespell.yml:23-26`） | 不能 |
| 大文件 | 强制 | blob-size-policy（`blob-size-policy.yml:44-49`） | 只有进 allowlist 一条后门，需改配置走 review |
| crate 清单一致性、crate 边界、Bazel/Cargo clippy 同步 | 强制 | 三个脚本（`repo-checks.yml:20-27`） | 不能 |
| 依赖 owner 白名单、git 依赖钉 rev | 强制 | cargo-deny（`deny.toml:240-322`） | 不能 |
| 参数注释 lint | 半强制 | PR 里 advisory（`rust-ci.yml:168`），main 上阻塞（`rust-ci-full.yml:596-597`） | PR 可绕 |
| nextest 全量测试 | 半强制 | 只在 main 上跑（`postmerge-ci.yml:12-26`） | PR 阶段完全不跑 |
| Bazel 测试 | 半强制 | PR 跑但不进 required（`blocking-ci.yml:53-61`） | 可绕 |
| 加 crate 要写 BUILD.bazel、改依赖要更新 lockfile | 嘱咐 | `codex-rs/docs/bazel.md:89-118` | 会绕；不过 lock 检查与构建会打回 |
| 测试不要用 sleep 同步 | 嘱咐 | `codex-rs/code-mode-host/AGENTS.md:1-3` | 会绕 |
| 发布流程（打 tag、写 release notes 到 commit message） | 嘱咐 | `rust-release.yml:1-9` 注释 + 流程文档缺位 | 会绕；tag-check 只校验版本号 |
| 提交前本地先跑 fmt/clippy | 嘱咐（且无载体） | 无 hook、无 AGENTS、README 不提 | 完全靠人 |

## 5 门禁覆盖面与失效点

1. **合并门禁里没有测试**。`required.needs` 只有 6 项，去掉 advisory 的 Bazel 后，剩下的是格式/拼写/大文件/架构脚本/依赖策略，加上 `rust-ci` 里的 fmt、shear、bench-smoke（`blocking-ci.yml:55-61`、`rust-ci.yml:76-103`）。真正的 `clippy -D warnings` 与 nextest 只在 main 上跑（`rust-ci-full.yml`），所以一个 PR 可以让 main 变红。
2. **advisory 是显式设计，不是遗漏**。`bazel`、`argument_comment_lint_prebuilt`、`sdk` 里的 `sdks` job 三处都写了"BuildBuddy key 撤销期间临时降级"（`blocking-ci.yml:53-54`、`rust-ci.yml:166-168`、`sdk.yml:39-41`）。这意味着当前仓库自述的门禁强度低于配置文件表面。
3. **两套格式化路径覆盖不同集合**。CI 的 `cargo fmt` 只看 workspace 成员（`rust-ci.yml:76-77`），`just fmt-check` 看全部 `git ls-files` 的 `.rs`（含未被 Cargo 引用的文件），后者在 `repo-checks` 里；两条都失败才算真一致，只跑一条会有盲区。
4. **死配置**：markdownlint 指向不存在的文件（`.markdownlint-cli2.yaml:5-6`）。这类"配了但没接上"的规则没有校验脚本能发现。
5. **本地无法复现全部门禁**：`just fmt` 需要 `just`、`python`、`uv`、`dotslash`、buildifier DotSlash 包（`format.py:105-113`、`:116-156`），`just bazel-*` 需要 Bazel 与（可选）BuildBuddy key（`bazel.md:41-51`）。新环境里 agent 想"先自检"成本高，容易直接推到 CI。
6. **发布缺少"拉回来验一遍"**：只有 PyPI 有轮询验证（`verify_pypi_release.py`）。npm 装了没装上、GitHub release 资产是否可下载、DotSlash manifest 是否指向正确文件，都没有发布后自动验证步骤。
7. **回滚完全缺位**：见 2.6，stable 发布中途失败没有撤销路径，只能靠人手工删 release / 发新版本。

## 6 可借鉴到 numa 的做法

1. **一条命令、多组并行、失败打印组名**：numa 的 `pnpm run check:all` 可以把"内核 build、插件探针、UI 检查、文档格式"拆成并行组，任一失败只打印组名 + 该组输出（照 `format.py:159-217` 的形态），比串行跑五分钟更早知道卡在哪。
2. **每个门禁收尾查工作区干净**：`check-clean-worktree` 用 `git status --porcelain` 一句话兜底"工具不该留副产物"（`action.yml:12-19`）。numa 的 `scripts/check-core.mjs`、`check:p0` 之后加同一步，能立刻抓到"检查脚本自己写了临时文件"这类问题。
3. **配置双写就上一致性脚本**：codex 有 Cargo lints 与 Bazel flags 两份配置，于是写了 `verify_bazel_clippy_lints.py`。numa 的 `AGENTS.md` 第 1 节要求"根 `package.json`、`desktop/package.json`、git tag 三处版本对齐"，这三处同样适合用一个 20 行脚本在 CI 校验，而不是靠人记。
4. **依赖 owner 白名单**：`deny.toml` 里"某依赖只能被这些 crate 直接依赖，理由写进 reason"（`deny.toml:240-271`），比"禁止使用某库"更可执行。numa 可以用同样的形式限制 `src/core/` 不许直接 import ink/electron，把现在的文字铁律变成可跑的检查。
5. **发布前向锁 + 发布后轮询**：`group: rust-release, queue: max` 加"版本不前进就发一次性 tag"（`rust-release.yml:1608-1614`、`npm_alpha_tag.py:28-44`），能防住并发发布把线上指针降级。numa 发 npm 包时值得照抄这两条，成本很低。
6. **门禁清单本身要能被审计**：codex 把"哪些检查阻塞合并"写成一个显式的 `needs` 列表并加注释（`blocking-ci.yml:11-61`），降级也留注释。numa 的 `check:all` 若也维护一份"阻塞项 vs 提示项"清单，就能避免"以为在拦、其实没跑"。

## 7 查不到 / 未确认

1. **`ci.yml` 与 `sandbox.yml` 不存在**。`.github/workflows/` 下 28 个 yml 里没有这两个文件；沙箱相关验证分散在 `rust-ci-full`（remote env 测试）、`sdk.yml`（Docker 里跑 Python SDK）与包 smoke 测试里，没有独立 sandbox workflow。
2. **没有覆盖率配置**。全仓 grep `llvm-cov|tarpaulin|codecov` 零命中，也没有覆盖率阈值；本文不写任何覆盖率数字。
3. **GitHub 分支保护/规则集不在仓库里**。`blocking-ci.yml:11-12` 说 `required` job "是 main 分支 ruleset 应当要求的版本化清单"，但 ruleset 本身配置在服务端，仓库内无副本，所以"哪些检查真正阻塞合并"只能从该文件推断，无法从仓库证实。
4. **BuildBuddy key 撤销的原因与恢复时间查不到**。只有三处"while the BuildBuddy key is revoked"注释，没有 issue 链接或恢复计划。
5. **发布提交如何产生**：只验证到"tag 指向的提交把 `codex-rs/Cargo.toml` 版本改成 tag 版本，且该提交不是当前 main 的祖先"（`git show rust-v0.158.0:codex-rs/Cargo.toml` 显示 `version = "0.158.0"`，`git merge-base --is-ancestor` 返回非零）。具体是从哪个分支、由谁 bump 的，仓库内没有脚本或文档说明。
6. **`openai/fence` 的作用**：`blob-size-policy.yml:13-15` 以 `mode: audit` 调用这个内部 action，仓库里没有它的源码，无法确认除了审计还给什么信号。
7. **耗时数字**：除 workflow 里的 `timeout-minutes` 与 nextest 的 `slow-timeout`，仓库没有记录实际 CI 时长；本文所有时间都是超时上限，不是实测值。
