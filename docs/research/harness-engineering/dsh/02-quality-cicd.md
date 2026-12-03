# DSH · 代码规范、质量检查与 CI/CD

> 源码：`D:\deepseek-harness\deepseek-harness`，`master` @ `e8f7b93a34`（0.2.2-rc.2）。
> 方法：只读 grep/glob/read/git log。未执行构建、测试、安装依赖。
> 术语：**门禁**（gate）= 一个可执行的检查命令，跑挂就红；**聚合**（aggregate）= 把多个门禁按依赖图一起调度的一次运行。

## 1 结论摘要

1. **仓库自己写了一个门禁调度器，而不是把命令堆进 package.json**：`scripts/run-gates.ts`（1762 行）定义 19 个具名聚合（`ci-primary`、`ci-static`、`check-all`、`doc-sync`…），每个门禁带 `needs`/`after` 依赖边、并发上限、失败即停开关；`package.json` 里的 `check:*` 脚本只是它的薄包装（`package.json:88-103`）。因此并行策略、失败传播、诊断输出集中在一个地方改。
2. **规范检查只有 oxlint 一个工具，但配了两份配置**：`.oxlintrc.json` 开 `typeAware: true`（`:9`），类型感知规则靠 `lib/types` 声明解析跨包 import；`.oxlintrc.staged.json` 继承它并把 `typeAware` 关掉（`:3`、`:5`），因为 pre-commit 只拿到暂存文件、没有完整 ts.Program。文档把这份配置叫 "project-free profile"（`docs/development.md:144`）。
3. **pre-commit 不跑测试、不跑构建**：六个作业分别是 i18n 配对、归档 agent note、暂存文件 lint（带 `--fix` 与一次有界重试）、暂存 diff 空白、pi-ai 生成元数据、vendor 清单守卫（`lefthook.yml:5-32`）。没有 `commit-msg` 钩子——提交信息规范是**嘱咐**，不是门禁。
4. **CI 用"三条稳定必需检查"收口，而不是让矩阵作业名当必需项**：Linux 侧 `all checks passed`（`ci.yml:558-575`）、Windows 侧 `windows checks passed`、Python 侧 `python checks passed` 各自聚合本工作流全部阻塞作业；这样加一条 lane 或换 Node 版本不需要改分支保护。
5. **发布是两条独立的版本线 + 人工 dispatch + GitHub Environment 审批**：`dsh` 家族（`release.yml` / `release-publish.yml`）与 `vendor` 家族（`release-vendor*.yml`）各自一条序列；发布作业挂在 `npm-publish` 环境上（`release-publish.yml:149`），只有它能写注册表。
6. **灰度发布是真的，但只对桌面端**：桌面更新通道支持按百分比放量（`desktop-rollout.yml:12-16`），文档写明 10% → 30% → 100% 的三步流程（`apps/desktop/publishing/ci/README.md:86`），且**比例只允许保持或提高**（`:88`）。
7. **回滚没有一键按钮，只有一把需要人工执行、默认只预览的脚本**：`apps/desktop/scripts/rollback-desktop-channel.ts` 不加 `--execute` 只打印将要改的 YAML（`:21` 用法行，只读预览逻辑在 `desktop-rollback.ts:21-52`）；它只回写更新通道 YAML，不上传二进制、不动 release tag（`rollback-desktop-channel.ts:45`）。

## 2 机制与流程

### 2.1 提交门禁：lefthook 三个钩子

安装方式是 `postinstall` 自动跑 `node scripts/install-lefthook.mjs`（`package.json:219`）。这个安装器不是简单调 `lefthook install`：它写自己的 `dsh-hooks` 目录、带所有权标记和安装锁（`scripts/install-lefthook.mjs:20-29`），目的是让**每个 worktree 拥有独立的钩子**、不与其他 checkout 抢 `.git/hooks`。

跑什么：

- `pre-commit`：i18n 配对校验（`*.i18n.yaml` 触发）→ 归档 agent note 校验 → `scripts/run-oxlint.ts --config .oxlintrc.staged.json --fix`（`stage_fixed: true`，修完自动重新 stage）→ `git diff --cached --check` → pi-ai 提供方元数据 → `scripts/check-vendor-manifest.sh`（`lefthook.yml:5-32`）。
- `pre-merge-commit`：只重复 i18n 配对与归档 notes 两项（`lefthook.yml:34-44`），因为 Git 自动合并提交时要再过一次索引一致性。
- `pre-push`：`pnpm run typecheck`（`lefthook.yml:46-49`）。

失败处理：钩子本身就是阻塞的，失败即无法提交/推送；`lefthook.yml:1-3` 明确写了设计意图——"本地检查点保持快，CI 拥有全仓库门禁矩阵"。

### 2.2 本地聚合：`run-gates.ts`

门禁是个对象（`scripts/run-gates.ts:44-64`）：`id`、展示命令、真实命令、`needs`（前驱必须成功）、`after`（前驱必须先结束，不管成败）、`env`、`allowFailure`、`retries`。依赖图在启动时被静态校验，有环直接报错（`:956-1037`）。

三个聚合值得区分：

| 聚合 | 组成 | 谁用 |
| --- | --- | --- |
| `check-all` | runtime-closure、cordis-config、client-domain-graph、`test`、审批/issue 策略、duplication、快照、expected 输出、`build`、`build:web`、hygiene 全部叶子、doc-sync 全部叶子、module-graph（`:352-372`） | 本地"全量自检"，显式选择 |
| `ci-primary` | `ciSharedStaticGates` + 契约生成 + typecheck + lint + duplication + coverage + Node 兼容 smoke + snapshot + doc-sync + build + publint + node-next-types + 内置 bin smoke（`:432-457`） | `ci-master.yml` 的备用串行 lane |
| `hygiene` | 包发布面检查：publint、可选依赖 import、client 包、i18n、无裸 dispatcher、无新 `as unknown`、无模块级 await、plugin 导出…（`:373-378`、`:415-430`） | 发布相关改动 |

并发有明确预算：`doc-sync`、`hygiene`、`check-all` 这类每个叶子都要建完整 ts.Program 的聚合，本地最多 8 个并发（`:101`、`:205-213`），文档给出的理由是"不封顶会在大机器上拿墙钟时间换内存爆掉"（`:203-204`）。CI 用 `DSH_GATE_CONCURRENCY`、`DSH_OXLINT_THREADS`、`DSH_COVERAGE_MAX_WORKERS` 覆盖（`docs/development.md:156`）。

`test:coverage` 的阈值是全仓库最硬的一条：**每个源文件 100%**，范围 `packages/*/*/src`（`AGENTS.md:88`）。

### 2.3 CI 流水线

`.github/workflows/` 下共 34 个 yml（我按文件数点算；任务书说 35，见第 7 节）。关键流水线：

| 流水线 | 触发 | 关键作业 / 矩阵 | 缓存 | 超时 | 并发 |
| --- | --- | --- | --- | --- | --- |
| `ci.yml` | `pull_request` | 6 个阻塞作业：static / coverage / lint / benchmarks / consumers / node-compat（matrix 24.9 与 26） | pnpm store（`actions/cache/restore`）+ coverage 历史 `.coverage-times.json` + Playwright | 仅基准作业 20 分钟，其余继承默认 | `cancel-in-progress: true`（`:17-19`） |
| `ci-windows.yml` | `pull_request` | build & observational（60 分钟）/ coverage（120 分钟） | 无 pnpm 远程缓存（自托管 VM 用本地 store） | 60 / 120 | 同上取消策略 |
| `ci-python.yml` | `pull_request` | python-sdk（3.10 无 key 全量 pytest）+ python-runtime（复用 `build-exe-for-python-sdk.yml`，linux-x64/win-x64） | pip 缓存 | 未设 | 同上 |
| `ci-master.yml` | `push: master` 与 `workflow_dispatch`（4 个可选 suite） | wine 15 分钟、python-runtime、serial-linux-selfhosted（1 并发跑完整个 `check:ci:linux-primary`）、serial-windows 120 分钟 | wine deb 缓存 | 见左 | `cancel-in-progress` |
| `e2e.yml` | push master/main、`pull_request`、每日 00:17 UTC cron、手动 | 单作业真 API 测试 | `cache: pnpm` | 45 分钟 | `cancel-in-progress` |
| `sandbox.yml` | `push: master` | 4 腿矩阵：bwrap、landlock×2 架构、seatbelt | 无 | 20 分钟 | `cancel-in-progress` |
| `release.yml` | `pull_request`、`push: master`、手动 | dependencies + pack（打包所有 npm tarball 并验证可安装） | pnpm store | 未设 | 按 ref 分组 |
| `release-publish.yml` | **仅手动** | cua-helper → pack → publish（`npm-publish` 环境） | pnpm store | 未设 | `Release-publish` 组、**不取消**（`:150-152`） |
| `desktop-publish.yml` | **仅手动** | route → prepare → publish（COS 上传） | 无（自托管发布机） | 30 / 90 分钟 | 按 runner+preset 分组，不取消 |
| `desktop-rollout.yml` | **仅手动** | route → prepare → publish（改灰度比例）→ 官网安装包上传 → CDN 刷新 | 无 | 30 / 90 / 60 分钟 | 按 runner+preset / 目标站点分组 |
| `windows-package.yml`、`macos-package.yml`、`macos-intel-package.yml` | **仅手动** | 桌面安装包（签名/公证） | 机器本地 | 未设 | — |
| `build-exe-for-python-sdk.yml`、`build-exe-for-ssh-helper.yml` | `workflow_call` + 手动 | 单文件 exe（pkg 打包）矩阵 | pnpm store | — | 复用方控制 |
| `pr-check-on-head-branch.yml`、`pr-check-on-base-branch.yml` | `pull_request_target` / base 分支 push | 合并前检查（拉 base、真合并、跑 `scripts/pre-merge-check.ts`） | 无 | 15 / 60 / 30 分钟 | 按 PR 号 |
| `expected-filenames.yml` | `pull_request`，仅路径含 `golden` 时 | 拒绝把测试基线命名为 golden（`:20`、`:28`） | — | — | — |
| `docs-pages.yml` | **仅手动** | 只从 `dsh-v*` tag 发布文档站 | — | — | 组 `github-pages`，不取消 |

`.gitlab-ci.yml` 与 GitHub Actions **不是镜像关系，而是分工关系**：它只在 `python-v<版本>` tag 上触发（`.gitlab-ci.yml:1-4`），构建 Python SDK 的 6 个 wheel 并用 `twine` 推到 GitLab 自己的 PyPI 包仓库（`:190`）。也就是说 PyPI 发布走 GitLab、npm 与桌面端走 GitHub；tag 与 `package.json` 版本不一致会直接 `exit 1`（`:20`）。

### 2.4 构建与产物

分层是"三种计划，不许混"：`tsconfig.json` 是 `files: []` 的 solution 文件，只引用 `tsconfig.host.json` 与 `tsconfig.client.json`（`tsconfig.json:1-14`）；Host 与 Client 必须分开编译，因为两侧在相同 key 上合并 cordis Context，"一个 program 看不到两边"（`tsconfig.host.json:2-4`）。`scripts/project-reference-faces.ts:1` 专门校验"引用跑到了错误的 leaf"，属于架构约束门禁。

构建链（`package.json:21-28`、`docs/development.md` 构建段）：

1. `build:artifacts`：tsc 产出 `lib/types` 声明 → `tsdown` 打包运行时代码（Host 面 + Client 面两趟，用 `DSH_BUILD_FACE` 选面）→ Web 前端构建。
2. `build:check`：把 tests/scripts 当成程序对现有 `build:artifacts` 输出做类型检查。
3. `build` = 两者并发跑（`package.json:21`）。

`tsdown.config.ts:22-40` 按 workspace glob 匹配 `vendor/*`、`packages/*/*`、`apps/cli`，Host 面额外匹配 `apps/desktop-host`；`apps/desktop` 因为要 inline 工作区 devDependencies，单独在 Host 之后打包。`Makefile` 只是给 Web/Desktop 起短名字，并注明 package.json 才是唯一真相（`Makefile:1-2`）。

原生模块单独一条线：`native/README.md:5` 说明 `native/system/` 拥有 Landlock launcher 与 POSIX flock 绑定，`Node Addon System` 工作流按架构构建测试、`Node Addon System Release` 汇总并可选发布。

### 2.5 发布与线上验证

版本策略：每个家族一个版本号、一个 tag 前缀（`dsh` 家族为 `dsh-v`，`scripts/release/families.ts:376-386`），一个 tag 命名整条序列。预发布后缀决定 npm dist-tag：`alpha` / `canary` 原样，其余预发布落到 `next`（`scripts/release/families.ts:381-386`）。

发布流程是"排练天天跑、发布手动点"：

- `release.yml` 在每个 PR 和 master push 上跑打包与"打包产物能否安装"的验证（`:182-183`），但不上传任何地方。
- `release-publish.yml` 只能手动触发（`:9`），且带 tag 校验：`release:verify --family dsh` 校验 ref 必须是 `dsh-v*` tag（`scripts/release/verify.ts:1-8`）。
- 真正上传的 `publish` 作业没有构建步骤——它下载 pack 作业的 tarball 原样上传（`release-publish.yml:156-158` 注释），并在 `npm-publish` 环境后串行执行（`:149-152`）。

线上验证分三层：打包前验证（packed install 在干净目录里真装一遍）、发布后验证（桌面端发布前校验签名/哈希/远程字节回读）、灰度期验证（更新通道按比例放量）。桌面端的"线上验证"很具体：发布前重新计算所有留存文件哈希、校验版本与目标、重验平台签名（macOS 验 DMG 与 ZIP 里的 ticket，Windows 验 Authenticode + 签名者指纹 + 时间戳），任一不符就拒绝（`apps/desktop/publishing/ci/README.md`）。

灰度：`desktop-rollout.yml` 的 `rollout_percentage` 是 0–100 的整数，且"只允许保持或增加"（`:13`）；执行时先读 COS 当前 feed，核对版本/URL/大小/哈希，然后只改 `stagingPercentage`（`README.md:88`）。桌面端的灰度命中判定有独立测试：在回环 HTTP feed 上用真 Electron updater 验 `isUserWithinRollout` 结果、`allowDowngrade === false`（`apps/desktop/tests/updates/electron-updater/qualification.mjs:62`、`:86`）。

升级指南也是发布物，并且被机器校验：每个对外可见的破坏性改动必须在 `docs/upgrade-guide/v<版本>/<条目>/guide.md` 写一篇 guide，格式由 `scripts/verify-upgrade-guides.ts` 校验——路径正则（`:25`）、frontmatter 键必须恰好是 `description` 与 `kind`（`:39`）、`kind` 必须是 `upgrade-guide`（`:40`）、英文必须含 `## Change` 与 `## Migration` 且 ≤500 词（`:19-21`）。这条门禁在 `doc-sync` 里是 `quick` 叶子（`scripts/run-gates.ts:891`），所以轻量聚合 `test:docs` 也会跑到它（`scripts/run-gates.ts:915-917`）。

### 2.6 回滚

- **没有自动回滚**。全仓库搜 `rollback`/`canary`/`revert`/`kill`，没有"指标越界自动回退"的代码；`desktop-publish.yml:23` 反而明确写着打包失败时"失败时不会回退到旧包"。
- **有一条人工回滚路径，且默认只读**：`rollback-desktop-channel.ts` 要求传 `--record`（成功发布的审计目录）、`--expected-version`（当前线上版本）、`--reason`；不带 `--execute` 只读远端并打印将要写的 YAML（`apps/desktop/publishing/ci/README.md:120-122`）。
- **回滚边界极窄**：只恢复渠道 YAML，不上传二进制、不动 tag（`rollback-desktop-channel.ts:45` 的 `tag` 实现是直接抛错；`desktop-rollback.ts:1` 文件头同义）。恢复前先校验历史文件哈希是否与留存一致，`--execute` 时二次读当前 channel 防止预览后被别人改（`desktop-rollback.ts:26-52`）。
- **客户端禁止降级**：文档明说"restoring an old feed 只能阻止更多客户端拿到坏版本，已经升级的客户端不会降级；更高版本的修复版发布是另一条恢复路径"（`apps/desktop/publishing/ci/README.md:124`）。
- **兜底靠三样**：不可变留存（每次发布留 before/after YAML 与审计记录，artefact 保留 30 天）、通道锁（`publish-locks/`，防止两个写入者并发改同一 channel）、"未完成即未知"的记账（缺 terminal result 视为中断而不是成功）。

### 2.7 架构约束

四条脚本级约束，全部挂在 `ciSharedStaticGates()`（`scripts/run-gates.ts:388-405`）里随每个 PR 跑：

- `constraints`（`scripts/check-workspace-constraints.ts`）：包清单不变量——命名前缀、`private`、发布文件白名单、experimental 包政策、bundle manifest。
- `verify-client-domain-graph`：`packages/client/*/src/client/` 内的域分层。注释直接给了层模型：`contract/` 在第 0 层，域实现在第 1 层，`apply.ts`/`index.ts` 在第 2 层，低层不许 import 高层，只有装配点可以跨域（`scripts/verify-client-domain-graph.ts:1-13`）。
- `verify-module-graph`：从 workspace peer 依赖生成包图并与文档比对（`scripts/gen-module-graph.ts:1`）。
- `verify-application-entrypoints`：`dsh` profile 是唯一被支持的 Node 应用启动方式，禁止包自己暴露 bin 当启动器（`scripts/verify-application-entrypoints.ts:1-5`）。

另外 `verify-no-bare-dispatcher`（`scripts/verify-no-bare-dispatcher.ts:1-8`）是"架构缺陷固化成的门禁"的样本：它禁止任何包自建 undici agent 或给 `fetch` 传显式 dispatcher，因为那会绕过全局代理——注释里点明这是 `web-fetch-http` 曾经踩过的真实 bug。

### 2.8 一次改动经过的关卡

把上面各节串成一条时间线，能看清"强制"发生在哪、失败谁兜：

| 阶段 | 触发 | 执行主体 | 产物 | 失败后 |
| --- | --- | --- | --- | --- |
| 暂存 | `git add` 后 `git commit` | lefthook（本机） | 修好的暂存区（`stage_fixed`） | 提交被拒；修完重提 |
| 推送 | `git push` | lefthook → `pnpm run typecheck` | 类型检查退出码 | 推送被拒；或按技能用 `--force-with-lease` 重推前先修 |
| PR 打开 | `pull_request` | `ci.yml` 六个阻塞作业 + Windows/Python 两组 | 三条 `checks passed` 结论 | 红则不能合；`DSH_GATE_FAIL_FAST=1` 让同作业兄弟门禁提前中止，省机器时间 |
| 合入前 | `pull_request_target` | `pr-check-on-head-branch.yml`（真合并 base 后跑 `scripts/pre-merge-check.ts`） | 合并检查结论 | `block` 模式直接 fail，`report` 模式只告警（`:69-77`） |
| 合入 master | `push` | `ci-master.yml`（wine、备用串行 lane、Python ARM/macOS）+ `sandbox.yml` + `e2e.yml` | 基准报告、沙箱证明、真 API 结果 | master 红不回滚，靠下一次修复提交 |
| 发布排练 | 每个 PR 与 master push | `release.yml` | npm tarball + 可安装性验证 | 阻止"版本号/依赖布局"问题流到发布日 |
| 真发布 | 人工 `workflow_dispatch` | `release-publish.yml`（`npm-publish` 环境审批） | 注册表上的包 | 发布失败可只重跑 `publish`，复用同一批 tarball（`release-publish.yml:103-112` 记录了这条操作指令） |

值得注意的是最后一格的差异：npm 发布**没有回滚脚本**，只有"重跑 publish 作业"和"发更高版本的修复版"。桌面端才有真正的渠道回滚（2.6 节）。这解释了为什么发布排练（`release.yml`）被放在每个 PR 上——它是这条线上唯一能提前发现"装不上"的门禁。

## 3 证据表

| # | 事实 | 证据（路径:行号） |
| --- | --- | --- |
| 1 | 主 lint 配置开类型感知检查 | `.oxlintrc.json:9` |
| 2 | 类型感知配置用 `no-floating-promises` 等规则，注释称丢 promise 是仓库最高价值的被 lint bug 类 | `.oxlintrc.json:87-88` |
| 3 | 行宽上限 140，只校验不自动修 | `.oxlintrc.json:309-318` |
| 4 | 暂存配置继承主配置并关闭类型感知 | `.oxlintrc.staged.json:3`、`:5` |
| 5 | pre-commit 用 project-free 暂存配置做 lint 并 `--fix`、修完重新 stage | `lefthook.yml:17-22` |
| 6 | pre-commit 六项作业全清单（含 i18n 配对、vendor 清单、pi-ai 元数据） | `lefthook.yml:5-32` |
| 7 | pre-push 只跑 `pnpm run typecheck` | `lefthook.yml:46-49` |
| 8 | 钩子设计意图：本地保持快，全仓库矩阵归 CI | `lefthook.yml:1-3` |
| 9 | 重复代码阈值：60 token / 6 行，命中即 `exitCode 1`，tests 不计 | `.jscpd.json:2-14` |
| 10 | `duplication` 由 CI lint lane 与 `check-all` 一起跑 | `package.json:60`、`scripts/run-gates.ts:320-324` |
| 11 | 19 个具名聚合的完整枚举 | `scripts/run-gates.ts:19-38` |
| 12 | 文档/卫生类聚合并发上限 8 | `scripts/run-gates.ts:100-101` |
| 13 | `check-all` 的叶子清单 | `scripts/run-gates.ts:352-372` |
| 14 | `ci-primary` 的叶子清单（含 build 等 typecheck/lint/doc-typecheck 全部结束的设计注释） | `scripts/run-gates.ts:432-457` |
| 15 | 所有 PR 都跑的静态约束集合 | `scripts/run-gates.ts:388-405` |
| 16 | doc-sync 43 个叶子门禁（catalog、README、agent note、upgrade guide、doc budget…） | `scripts/run-gates.ts:844-907` |
| 17 | PR 触发 + 并发即取消 + 三个企业级 Linux 作业分工说明 | `.github/workflows/ci.yml:3-4`、`:17-19`、`:23-40` |
| 18 | fail-fast 让首个失败中止兄弟门禁 | `.github/workflows/ci.yml:52-55`、`:130-132` |
| 19 | lint lane 必须先 `pnpm run typecheck` 编译包声明，因为类型感知规则要读声明 | `.github/workflows/ci.yml:262-268` |
| 20 | 基准作业必须独占 runner，超时 20 分钟，报告作为 artefact 保留 7 天 | `.github/workflows/ci.yml:270-280`、`:324-332` |
| 21 | 单一必需检查 `all checks passed`，`needs` 列全阻塞作业 | `.github/workflows/ci.yml:549-575` |
| 22 | master 上每推一次就在自托管 64 核 VM 串行重跑完整聚合（故障切换演练） | `.github/workflows/ci-master.yml:132-145`、`:183-192` |
| 23 | Windows 单独一个工作流，避免慢作业拖住整轮，60/120 分钟上限 | `.github/workflows/ci-windows.yml:1-8`、`:41`、`:129` |
| 24 | e2e 的 cron/推送/PR 触发与密钥缺失即硬失败（防假绿） | `.github/workflows/e2e.yml:30-37`、`:92-104` |
| 25 | 沙箱 e2e 按内核能力分 4 腿矩阵，每腿断言测试文件确实跑过 | `.github/workflows/sandbox.yml:43-62` |
| 26 | 发布排练在 PR 与 master 上跑，发布本身只手动 | `.github/workflows/release.yml:5-7`、`.github/workflows/release-publish.yml:1-9` |
| 27 | 发布作业挂 `npm-publish` 环境审批 + 串行组不取消 | `.github/workflows/release-publish.yml:147-152` |
| 28 | 发布只上传 pack 产出的字节，不重新构建 | `.github/workflows/release-publish.yml:155-157` |
| 29 | 发布前用 packed install 在临时目录真装一遍（dsh + vendor + landlock 三份 tarball） | `.github/workflows/release.yml:166-183` |
| 30 | 桌面发布必须从 master dispatch、拒绝调试包 | `.github/workflows/desktop-publish.yml:39-48` |
| 31 | 灰度比例输入与放量语义 | `.github/workflows/desktop-rollout.yml:12-16`、`:148-151` |
| 32 | 灰度文档：10%→30%→100%，比例只许保持或提高 | `apps/desktop/publishing/ci/README.md:86-88` |
| 33 | 回滚脚本用法与默认只读预览 | `apps/desktop/scripts/rollback-desktop-channel.ts:15-21` |
| 34 | 回滚永不动 tag | `apps/desktop/scripts/rollback-desktop-channel.ts:45-47` |
| 35 | 回滚只回写 feed YAML，校验历史文件哈希与当前版本 | `apps/desktop/scripts/desktop-rollback.ts:1`、`:26-52` |
| 36 | 客户端禁止降级；老 feed 只能止损、不能降级已升级客户端 | `apps/desktop/publishing/ci/README.md:124` |
| 37 | updater 资格测试断言 `allowDowngrade === false` 与灰度命中稳定 | `apps/desktop/tests/updates/electron-updater/qualification.mjs:62`、`:85-87` |
| 38 | GitLab 只在 `python-v*` tag 上跑，把 wheel 推到 GitLab 包仓库 | `.gitlab-ci.yml:1-4`、`:188-191` |
| 39 | GitLab 校验 tag 与 `package.json` 版本一致，否则退出 | `.gitlab-ci.yml:20` |
| 40 | Host/Client 两个编译面必须分开，solution 文件不许加 include | `tsconfig.json:1-14`、`tsconfig.host.json:2-4` |
| 41 | 编译器面隔离由脚本校验 | `scripts/project-reference-faces.ts:1-8` |
| 42 | client 域分层规则（0 contract / 1 domain / 2 assembly） | `scripts/verify-client-domain-graph.ts:1-13` |
| 43 | 包清单不变量检查入口 | `scripts/check-workspace-constraints.ts:1-6` |
| 44 | 代理 dispatcher 缺陷固化成语法感知门禁 | `scripts/verify-no-bare-dispatcher.ts:1-16` |
| 45 | pnpm 只允许白名单包跑安装脚本（默认拒绝） | `pnpm-workspace.yaml:26-33` |
| 46 | 12 个 `patchedDependencies` 补丁集中登记 | `pnpm-workspace.yaml:112-124` |
| 47 | 补丁文件允许空白上下文（`.gitattributes` 专门豁免） | `.gitattributes:16` |
| 48 | 文本规范：LF 入库 + 编辑器 LF + 末尾换行 | `.gitattributes:4`、`.editorconfig:6-8` |
| 49 | 发布/验证/打包脚本清单（`release:verify`/`release:pack`/`release:verify-packed-install`） | `package.json:206-211` |
| 50 | 每条性能/质量门禁都要求在"真正执行的门禁"里机械校验，而不是写在文档里 | `AGENTS.md:179` |
| 51 | e2e 自跳过 → 必须显式 preflight 防假绿 | `.github/workflows/e2e.yml:88-104`、`.github/workflows/sandbox.yml:38-42` |
| 52 | 文档/生成物 50 余个 `verify-*` 门禁与 `doc-typecheck` 的职责边界 | `package.json:105-199` |

## 4 强制 vs 嘱咐（B 层：用 DSH 开发 DSH）

DSH 团队用自己的 agent 开发自己的仓库，所以这一层有实际分工。判断标准很简单：**能不能绕过而不被发现**。

### 4.1 强制（跑不掉）

| 门禁 | 强制点 | 触发时机 |
| --- | --- | --- |
| `postinstall` 装钩子 | `package.json:219` → `scripts/install-lefthook.mjs` | 每次 `pnpm install` |
| pre-commit 六项 | `lefthook.yml:5-32` | 每次 `git commit` |
| pre-push 类型检查 | `lefthook.yml:46-49` | 每次 `git push` |
| 三条必需状态检查 | `ci.yml:558-575`、`ci-windows.yml`、`ci-python.yml` | 每个 PR |
| 覆盖率每文件 100% | `AGENTS.md:88` + CI coverage lane | 每个 PR |
| 文档/生成物一致性 | `scripts/run-gates.ts:844-907` | 每个 PR（`check:ci:static`） |
| `patches/` + vendor 清单一致性 | `lefthook.yml:27-32` | 改 vendor 时 |

钩子能被 `--no-verify` 绕过，但绕过之后 CI 仍然拦；反过来 CI 能拦的东西，钩子只拦了很小一部分（lint 暂存文件、空白、i18n 配对、vendor 清单）。这是刻意的：`lefthook.yml:1-3` 与 `docs/development.md:152` 都写"hooks 故意不跑测试/快照/文档/构建/hygiene"。

### 4.2 嘱咐（写在文档/技能里，模型可能不照做）

- **`AGENTS.md` 要求 agent 自选最小验证面**：`AGENTS.md:114-121` 规定"按改动面选证据：聚焦行为测试、输出快照、文档改动跑 `doc-sync`、发布路径跑 built smoke、provider 改动跑真 API e2e"，并且明确"never default to the full suite"。
- **交付时必须报"跑过什么"**：`AGENTS.md:116` 一句 "report only commands run"；同文件 `:120` 纠正一个常见误判——"`test:coverage`，不是 `test`，才是 CI 覆盖率门禁"。
- **`check:all` 不是 agent 指令**：`docs/development.md:154` 写明这个聚合"与 Git 钩子无关，也不是一条 agent 指令"。也就是说全量本地跑是人的选择，不是对 agent 的要求。
- **推前自检有专门技能**：`.agents/skills/dsh-pre-push-checks/SKILL.md` 138 行，核心是"没有 universal 本地基线"（`:29`）、"不要因为要提交就把已经过的检查再跑一遍"（`:44`）、"损坏性推送必须用 `--force-with-lease=<branch>:<observed-oid>`，禁止裸 `--force`"（`:83`）。技能是**被要求加载的嘱咐**，不是门禁。
- **提交信息规范是嘱咐**：仓库没有 `commit-msg` 钩子、没有 commitlint（全仓库搜不到），约定靠 `AGENTS.md:165-167`（PR 历史策略、标签分类、PR 描述用专门技能）。

### 4.3 AGENTS.md 对 agent 的交付要求（原文要点）

1. 改动前读 `docs/architecture.md`，改 `packages/` 要跟文档（`AGENTS.md:3`）。
2. 行为改动必须配测试与快照，模型可见的新输入必须能由 session log 重建（`AGENTS.md:138`、`:161`）。
3. 破坏性/持久化类型改动要写 upgrade guide，并由 `verify-upgrade-guides` 校验（`AGENTS.md:9-11`、`scripts/verify-upgrade-guides.ts:2-8`，要求 `## Change` / `## Migration` 两节、英文不超过 500 词）。
4. 声明完成之前必须让 `build:check` 在最新 `build:artifacts` 之后跑过，或者直接跑 `build`（`AGENTS.md:121`）。
5. 说了"通过"就要能贴出命令（`AGENTS.md:116`）；这条没法机器校验，但 CI 会补救。

## 5 缺口与风险

1. **没有 commit-msg 门禁**。提交标题格式（`feat:`/`fix:`）在这套体系里完全靠自觉；对比的是 PR 标签与 PR 描述有专门技能和 review 流程。对 agent 尤其脆弱——agent 最容易在这类"没人看"的元数据上漂移。
2. **本地与 CI 的证据面是"选择性"的**。`dsh-pre-push-checks` 要求 agent 自己判断"最小充分证据"，判断错就漏。仓库用 CI 兜底，但代价是 PR 往返；这不是缺陷而是明确的成本选择（`docs/development.md:146` 末段）。
3. **回滚只覆盖桌面更新通道**。npm 包与 Python wheel 没有回滚脚本，只有"发一个更高版本的修复版"这一条路（`apps/desktop/publishing/ci/README.md:124` 对桌面端也是同一结论）。
4. **灰度只对桌面端，且没有自动判定**。比例提升是人看着办；没有"崩溃率/下载失败率越界自动停止放量"的机制。
5. **门禁数量非常大**。`doc-sync` 一个聚合 43 个叶子、`check-all` 覆盖面更广；新人/agent 很难判断哪个门禁管自己这一处改动，仓库靠 `AGENTS.md:114-121` + 技能来导航。

## 6 关键阈值与预算速查

| 项 | 值 | 证据 |
| --- | --- | --- |
| 行宽 | 140 字符 | `.oxlintrc.json:310-318` |
| 重复代码 | 60 token / 6 行 / mild 模式 | `.jscpd.json:2-5` |
| 单测覆盖率 | 每文件 100%（`packages/*/*/src`） | `AGENTS.md:88` |
| 文档/卫生聚合并发 | 8 | `scripts/run-gates.ts:101` |
| 本地默认并发 | 12（构建/类型/Oxlint/publint）；Vitest 48 | `docs/development.md:156` |
| Node 引擎下限 | `>=24.9.0`（CI 兼容矩阵跑 24.9、24、26） | `package.json:8-10`、`.github/workflows/ci.yml:484-495` |
| 基准作业超时 | 20 分钟，报告保留 7 天 | `.github/workflows/ci.yml:280`、`:332` |
| Windows 阻塞构建超时 | 60 分钟；覆盖率作业 120 分钟 | `.github/workflows/ci-windows.yml:41`、`:128` |
| e2e 超时 | 45 分钟 | `.github/workflows/e2e.yml:68` |
| 桌面发布超时 | prepare 30 / publish 90 / 官网 60 分钟 | `desktop-publish.yml:65,118`、`desktop-rollout.yml:65,118,167` |
| 审计记录保留 | 30 天 | `desktop-rollout.yml:160` |
| upgrade guide 英文长度 | ≤500 词，必须含 Change/Migration 两节 | `scripts/verify-upgrade-guides.ts:19-21` |
| 覆盖率单测超时（CI 分片） | 90000 ms | `.github/workflows/ci.yml:129` |

## 7 查不到 / 未确认

1. **工作流数量**：任务书说 35 个 yml，我数到 34 个（`.github/workflows/` 下的文件数）。差异可能来自任务书把 `.gitlab-ci.yml` 或某个已删除的工作流算进去了；我没有逐个 git log 追溯。
2. **CI 各作业的实际耗时**：仓库里没有可信的墙钟记录（workflow 文件只给上限，没有历史运行数据）。因此本文只写超时上限，不写"通常多久"。
3. **GitHub Environment 的审批人配置、`DSH_CI_FAILOVER_*` 变量的当前取值**：这些是仓库 Settings 里的状态，源码里只有使用点和 runbook 引用（`.github/workflows/ci.yml:27-40`），看不到实际值。
4. **"回滚"是否还有别的入口**：我搜了 `rollback`/`revert`/`canary`/`kill`（含中文"回滚"/"灰度"），npm 与 Python 两条发布线没找到回滚脚本或失败自动回退代码；但发布是外部 registry 行为，仓库内的"没有"不等于运维层面没有手工预案。
5. **目录/成员数量**（`packages/` 59 个组、374 个 `package.json`、`.agents/skills/` 22 个目录）：来自我的目录计数命令，不是文件行号，仅供参考。
