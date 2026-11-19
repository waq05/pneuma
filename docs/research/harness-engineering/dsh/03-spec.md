# DSH · 规格（SPEC）工程

DSH 源码：`D:\deepseek-harness\deepseek-harness`，`master` @ `e8f7b93a34`（0.2.2-rc.2）。本文只读源码、`git log` 与既有文档，未跑构建、未装依赖。行号均取自实际读到的位置。

## 1 结论摘要

1. DSH 把"规格"拆成有层级的一摞，并且规定每个事实只有一个家：根 `AGENTS.md` 放常驻命令、子树 `AGENTS.md` 放本子树命令、`docs/subsystems/` 放类型与语义、包 `README.md` 放单包契约、`.agents/notes/` 放决策理由（`docs/AGENTS.md:17`、`docs/AGENTS.md:21`）。这条"一个事实一个家"本身是成文规格，不是习惯。
2. 机器校验集中在一个聚合命令上：`pnpm run doc-sync` 展开成 43 个叶子门禁（`scripts/run-gates.ts:844-907`，脚本内 43 个 `pnpmScript`/`pnpmExec` 调用）；`pnpm run test:docs` 只跑其中标了 `quick: true` 的子集，且不含 `doc-typecheck`（`scripts/run-gates.ts:915-917`）。
3. 这 43 项不是"本地可选、CI 另有一套"：PR 的静态 lane 直接复用同一批叶子门禁（`scripts/run-gates.ts:511-527`），本地与 CI 的差别只是并发度（`scripts/run-gates.ts:203-213`，文档站发布 workflow 则整体只跑 `doc-sync`：`.github/workflows/docs-pages.yml:74`）。
4. 生成物类规格用"生成器 + `--check`"实现同源：英文源由 `gen-*.ts` 写出，门禁只跑 `--check` 判新鲜度，改源不改文档就红（`docs/config-catalog.md:8`、`docs/tool-catalog.md:8`、`docs/cordis-api/inherited.md:8`）。
5. 双语文档用"三件套 + 分节 hash"保证同源：`foo.md`、`foo.zh.md`、`foo.i18n.yaml` 必须同目录成对（`docs/i18n/README.md:10`），`verify-translation-pairing` 同时查结构与哈希（`docs/i18n/README.md:30-33`）；规格自己写明这条门禁的边界——"绿灯只证明这一版内容被确认过，不证明确认得对"（`docs/i18n/README.md:44`）。
6. 类型契约用"粘贴 + manifest"把代码与文档钉在一起：`scripts/type-equiv.manifest.json` 有 589 条"文档块 ↔ 源码符号"映射，`verify-type-equiv` 强制文档与 manifest 1:1，比对时保留每条原始 JSDoc（`docs/development.md:221`）。
7. "短"是硬门禁而不是口号：`scripts/doc-budgets.manifest.json` 给 7 份常驻文档设词数上限，超一个词就失败（`scripts/verify-doc-budgets.ts:42`）；抬上限必须同批改 manifest 与 `docs/AGENTS.md` 的目标值，仓库里有按这条流程做的提交（`1a83d013f5`）。
8. B 层：`AGENTS.md` 由 `@deepseek-ai/dsh-agent-instructions` 插件在首次请求时注入，全局链与项目链各 65,536 字节预算（`packages/context/agent-instructions/README.md:30`、`:34`）；整体上门禁是强制、`AGENTS.md` 是嘱咐，但嘱咐被门禁钉住了关键几条——词数、链接可达、必填章节、双语配对都有脚本兜底。

## 2 机制与流程

### 2.1 规格的种类与位置

| 规格 | 管什么 | 读者 | 机器校验 |
|---|---|---|---|
| 根 `AGENTS.md`（189 行 / 2077 词） | 常驻命令、仓库布局、跨包约定、"改这份文件的规则" | agent + 人 | 有：词数上限、一段一行、链接可达（`verify-doc-budgets` / `verify-md-wrap` / `verify-md-links`） |
| `CLAUDE.md` | git 索引里是符号链接（mode 120000，blob 内容就是 `AGENTS.md`），本机 checkout 可能落地成一行文本 | Claude Code | 无独立门禁；`AGENTS.md:185` 规定"编辑真文件" |
| `CONTRIBUTING.md` | 对外贡献政策（当前不收外部 PR，只收讨论与生态） | 外部开发者 | 有：双语配对（`docs/i18n/README.md:48` 把它列入范围） |
| `SAFETY.md` | 实验状态、沙箱不保证隔离、责任豁免 | 用户/外部 | 有：双语配对 |
| `BENCHMARK.md` | 3 行，只指向 Python SDK 指南 | 跑基准的人 | 有：md 通用门禁；无内容门禁 |
| `docs/subsystems/*.md` | 每子系统一页：类型定义、语义、生成的 Cordis API 区 | 人 + agent | 有：`verify-subsystem-pages`、`verify-type-equiv`、生成区新鲜度 |
| `docs/defensive-patterns/*.md` | 评审时强制的规则，按工件分页 | 评审者 + agent | 无专门脚本：靠 `dsh-code-review` skill 与评审（嘱咐，`docs/defensive-patterns/README.md:2`） |
| `docs/cordis-api/*.md` | 框架 API 参考，含整页生成物 | 插件作者 | 有：`verify-cordis-catalog`；`inherited.md` 整页生成且被双语范围排除（`docs/i18n/README.md:60`） |
| `docs/cordis-tutorial/*.md` | 7 章有序教程 | 新插件作者 | 有：配对、链接、代码块可编译 |
| `docs/user/**` | 面向产品用户的指南，发布到文档站 | 终端用户 | 有：配对 + 文档站构建 |
| `docs/i18n/*.md` + `*.i18n.yaml` | 双语契约、术语表、翻译规则、分节 hash 记录 | 写文档的人/agent | 有：`verify-translation-pairing` |
| `packages/*/*/README.md` | 单包契约：Summary、Model Experience、Limitations、配置 | 使用者 + agent | 有：`verify-package-readme-summaries`（≤100 词）、`-model-experience`、`-limitations` |
| `apps/*/README.md` | 应用与装配层契约 | 使用者 + agent | 部分：md 通用门禁与双语配对确定覆盖；`packages/*` 专属的 README 章节门禁是否覆盖 `apps/` 未确认（见 §7） |
| `.agents/skills/*/SKILL.md` | 可复用工作流与判断标准，含"门禁类"skill | agent | 有：`verify-skill-invocation-metadata`（只覆盖带 `agents/openai.yaml` 的 skill，当前 0 个）+ md 门禁 |
| `.agents/notes/**` | 决策记录，路径编码生命周期与类别 | agent + 人 | 有：`verify-agent-note-format`、`-classification`、`verify-archived-agent-notes` |
| `docs/postmortem/*.md` | 故障复盘，唯一允许"战史叙事"的层 | 团队 | 无结构门禁（人工评审）；受 md 门禁与配对约束 |
| `docs/upgrade-guide/v*/<item>/guide.md` | 破坏性变更的迁移指南 | 升级的用户 | 有：`verify-upgrade-guides`（路径、frontmatter、章节、≤500 词） |
| `docs/persistence-changes/**` | Session 持久化类型变更确认 + schema 快照 | 维护者 | 有：`verify-persistence-changes`、`-catalog`、`-releases`、`-formats` |
| `patches/*.patch` | 第三方依赖补丁 | 构建 | 无"补丁必须登记"的门禁（见 §7） |
| `vendor/README.md` 修改日志 | vendored 源码的本地改动台账 | 维护者 | 有：`scripts/check-vendor-manifest.sh`（pre-commit） |

### 2.2 机器可校验的规格（重点）

**(a) `doc-sync` 是什么、查什么。** `doc-sync` 是 `run-gates.ts` 的一个 mode，不是单个脚本（`package.json:203`）。它的 43 个叶子门禁按"一致性来源"可分成五类：语法类（`doc-typecheck`、`verify-md-wrap`、`verify-mermaid`）、引用类（`verify-md-links`、`verify-doc-refs`、`verify-public-repository-links`、`verify-repository-references`）、生成物新鲜度类（`verify-cordis-catalog`、`verify-config-catalog`、`verify-tool-catalog`、`verify-persistence-catalog`、`verify-session-format-catalog`、`verify-cli-help`、`verify-doc-graphs`、`verify-plugin-packages`、`verify-dependency-catalog`）、结构与篇幅类（`verify-doc-budgets`、`verify-package-readme-summaries`、`-limitations`、`-model-experience`、`verify-upgrade-guides`）、评审代理类（`verify-subsystem-pages`、`verify-export-jsdoc`、`verify-agent-note-format`、`verify-agent-note-classification`、`verify-archived-agent-notes`）（`scripts/run-gates.ts:844-907`）。`test:docs` 是同一张图的"quick 子集"，给本地改文档时用，明确不含构建与站点（`package.json:131`、`scripts/run-gates.ts:910-917`）。

**(b) 生成物与源一致。** 每个生成器都配一个 `verify-*: tsx scripts/gen-*.ts --check` 脚本（`package.json` 里 `verify-cordis-catalog`、`verify-config-catalog`、`verify-tool-catalog`、`verify-cli-help`、`verify-doc-graphs` 等）。生成器把"不要手改"写进产物首行，门禁失败时读者第一眼就知道该重跑哪个命令。两个细节值得抄：`gen-tool-catalog.ts` 除了比新鲜度还做完整性守卫——glob `packages/*/tool-*`，生成器的启动清单漏一个包就失败，新工具不会"悄悄没文档"（`docs/tool-catalog.md:8`）；`gen-config-catalog.ts` 把运行时 schemastery schema 与粘贴的声明交叉核对，每个 schema 接受的键（含嵌套键）都必须在声明类型上找得到，粘贴内容藏不住字段（`docs/config-catalog.md:8`）。

**(c) 类型与接口规格。** 分两层：`verify-export-jsdoc` 要求每个非 vendor 包导出都有 JSDoc，函数与公开方法必须有 `@param` 与非 `void` 的 `@returns`，未知写法按失败处理（`scripts/verify-export-jsdoc.ts:2-8`）；`verify-type-equiv` 要求文档里的 ` ```ts type-equiv ` / ` ```ts public-api ` 块与 manifest 指向的源码符号逐条对上，改了声明或 JSDoc 不改文档就红，加删主块要同批改 manifest（`docs/development.md:221`、`docs/AGENTS.md:43`）。仓库里没有 `api-extractor`、没有 API report 文件——公开 API 的"变更需同步文档"靠这张 manifest 加子系统页约定，不靠 api 报告（见 §7）。

**(d) 双语文档同源。** 契约是三件事：三件套必须齐（`docs/i18n/README.md:10`）；`.i18n.yaml` 按英文标题 slug 路径分节，每节存英文块与中文块各自内容的哈希（`docs/i18n/README.md:11`）；结构签名必须逐项对齐——标题深度与顺序、列表种类、有序列表起始值、列表项数、表格行列数、链接语义目标与 query/fragment（`docs/i18n/README.md:33`）。日常做法是"一次术语引导的改写 + `--write <pair>` 重记"，而不是整篇重译（`docs/i18n/README.md:42`）。

**(e) README 结构与字数。** 三个门禁合起来定义"一个包 README 长什么样"：`## Summary` 必填且 ≤100 词（`scripts/verify-package-readme-summaries.ts:9`）；`## Known Limitations and Deferred Work` 标题逐字固定、必须恰一个、必须有一条顶层 `- ` 条目，确实没有限制的包要登记进 `NO_LIMITATIONS` 白名单并写明理由（`scripts/verify-package-readme-limitations.ts:16-23`）；`## Model Experience` 必须包含 `#### What the model sees`、`#### Token effect`、`#### KV Cache effect` 三个固定小标题（`scripts/verify-package-readme-model-experience.ts:13-18`）。

**(f) vendored 源码与命名。** `scripts/check-vendor-manifest.sh` 是"改动必须与台账一起提交"的机械化：暂存区里出现 `vendor/*/src/` 或 `vendor/*/bin.js` 的改动，但同一提交没有 `vendor/README.md`，直接退出 1 并打印该补丁该登记到哪个段（`scripts/check-vendor-manifest.sh:9-16`）。它挂在 lefthook 的 `pre-commit`（`lefthook.yml:31-32`），文档侧同步写明这条规则（`docs/development.md:148`）。另一条命名规格是"不许叫 golden"：非 vendor 的受版本控制文件名只要含 `golden`（不分大小写）就失败，提示改成 `expected`（`scripts/check-expected-filenames.sh:23-26`），由独立 workflow 按路径过滤触发（`.github/workflows/expected-filenames.yml:3-8`）。

**(g) preset 是不是一种规格。** 是，而且是"用配置写的规格"。`packages/bundle/web-app/presets/*.patch.yml` 每个文件声明一个 preset，用 Cordis YAML 列出 agent 挂哪些插件、每个插件的 `config` 是什么；`minimal` 直接把文件工具裁到只剩 `readImage`，`read`/`write`/`edit` 全关（`packages/bundle/web-app/presets/minimal.patch.yml:17-23`），`standard` 则挂上 `agent-instructions` 并给 `maxBytes: 65536`（`packages/bundle/web-app/presets/standard.patch.yml:15-18`）。这就是"能力边界即配置"。校验分两层：Loader 加载时按插件的 schemastery `Config` 校验，非法行加载失败；仓库门禁 `verify-cordis-config` 静态校验 Loader entry 元数据与包解析，并说明只有入口 `config` 与 `disabled` 会被插值，其余元数据保持静态，写错会静默改变装配（`scripts/verify-cordis-config.ts:1-9`）。门禁侧用 `isAgentPresetEntry` / `presetDefinitions` 从 YAML 里识别 preset 定义再遍历（`scripts/cordis-yaml.ts:60`、`:72-77`）。

## 3 证据表

| # | 事实（一句话） | 证据（路径:行号） |
|---|---|---|
| 1 | `doc-sync` 是 `run-gates` 的一个 mode，不是单个脚本 | `package.json:203` |
| 2 | `doc-sync` 展开 43 个叶子门禁（脚本内 43 个 `pnpmScript`/`pnpmExec` 调用） | `scripts/run-gates.ts:844-907` |
| 3 | `test:docs` 走 `doc-quick`，是 doc-sync 中 `quick` 标记的子集且不含 `doc-typecheck` | `package.json:131`、`scripts/run-gates.ts:915-917` |
| 4 | 文档门禁在 CI 静态 lane 复用同一批叶子，只是并发不同 | `scripts/run-gates.ts:511-527` |
| 5 | `doc-sync`/`test:docs`/`hygiene`/`check:all` 最多同时跑 8 个门禁（每个门禁建完整 ts.Program） | `scripts/run-gates.ts:203-213` |
| 6 | 文档站发布 workflow 只跑 `pnpm run doc-sync` 作为发布前校验 | `.github/workflows/docs-pages.yml:74` |
| 7 | 预算清单给 7 份常驻文档设词数上限，根 `AGENTS.md` 为 2080 | `scripts/doc-budgets.manifest.json:2-9` |
| 8 | 超预算的失败文案要求"搬家或压缩，抬上限需在 PR 里给理由" | `scripts/verify-doc-budgets.ts:42` |
| 9 | 预算文件被改名或删除也判失败，要求同批改 manifest | `scripts/verify-doc-budgets.ts:36` |
| 10 | 词数口径是空白分隔 token（等价 `wc -w`） | `scripts/verify-doc-budgets.ts:17-19` |
| 11 | 常驻文档目标值与余量策略（≤2080、≤5% 余量、处置顺序） | `docs/AGENTS.md:55-59` |
| 12 | "一个事实一个家"的分层表把根 `AGENTS.md` 限定为 1-3 行的常驻命令 | `docs/AGENTS.md:17-21` |
| 13 | 一段一行由 AST 判定段落跨行即失败 | `scripts/verify-md-wrap.ts:60-65` |
| 14 | md-wrap 扫描范围含 README、docs、包 README、`AGENTS.md` | `scripts/verify-md-wrap.ts:18-31` |
| 15 | 相对链接与 `#fragment` 必须解析到真实文件与真实标题 | `scripts/verify-md-links.ts:2-6` |
| 16 | 文档 fenced `ts` 必须编译，`type-equiv`/`public-api` 围栏例外并要求登记 manifest | `docs/AGENTS.md:43` |
| 17 | 改被记录的类型声明或 JSDoc，门禁会红到你把粘贴内容更新；加删主块要同批改 manifest | `docs/development.md:221` |
| 18 | type-equiv manifest 声明自己是"文档块 ↔ 源码符号 + 原始 JSDoc"的映射并强制 1:1（实测 589 条 entries） | `scripts/type-equiv.manifest.json:1` |
| 19 | 文档化类型必须落在"声明它的包组"对应子系统页，且同一次改动内更新 | `docs/AGENTS.md:44` |
| 20 | 子系统页门禁：无链接且无豁免即失败，豁免必须有理由且不得是陈旧条目 | `scripts/verify-subsystem-pages.ts:102-105`、`:17-23` |
| 21 | 生成物新鲜度门禁统一是 `gen-*.ts --check` 形态 | `package.json:166`、`:168`、`:187` |
| 22 | 工具目录生成器带完整性守卫，新工具包漏进清单即失败 | `docs/tool-catalog.md:8` |
| 23 | 配置目录把运行时 schema 与粘贴声明交叉核对，粘贴藏不住 loader 接受的字段 | `docs/config-catalog.md:8` |
| 24 | Cordis API 参考整页由源码 AST 生成，手改即失效 | `docs/cordis-api/inherited.md:8` |
| 25 | 双语配对是三件套 + 分节 hash，PR 不得只落一侧 | `docs/i18n/README.md:10` |
| 26 | 配对门禁机械检查配对完整性、记录一致性、切换行、结构签名 | `docs/i18n/README.md:30-33` |
| 27 | 规格自陈门禁边界：绿灯只证明这一版被确认过，不证明确认得对 | `docs/i18n/README.md:44` |
| 28 | 改任一侧必须同 PR 一次改完对侧并用 `--write <pair>` 重记 | `docs/i18n/README.md:42` |
| 29 | 双语范围含 `CONTRIBUTING.md`、`SAFETY.md`、非 vendor README 与 `docs/**` | `docs/i18n/README.md:48` |
| 30 | 包 README `## Summary` 必填且 ≤100 词 | `scripts/verify-package-readme-summaries.ts:9` |
| 31 | 包 README 限制章节标题逐字固定、恰一个、必须有一条顶层条目；无限制需白名单 + 理由 | `scripts/verify-package-readme-limitations.ts:16-23` |
| 32 | 包 README `## Model Experience` 三个小标题固定 | `scripts/verify-package-readme-model-experience.ts:13-18` |
| 33 | 每个非 vendor 包导出必须有 JSDoc，函数需 `@param` 与非 void `@returns`，未知写法失败关闭 | `scripts/verify-export-jsdoc.ts:2-8` |
| 34 | 决策记录按生命周期要求固定章节，`implemented/` 禁用提案式标题 | `scripts/verify-agent-note-format.ts:29`、`:36` |
| 35 | 升级指南目录/文件名正则、`Change`+`Migration` 两节、英文 ≤500 词 | `scripts/verify-upgrade-guides.ts:17`、`:20-21` |
| 36 | 持久化变更四件套（md、zh.md、i18n.yaml、schema.json）与各自归属 | `docs/persistence-changes/README.md:37-42` |
| 37 | 持久化兼容判定表区分 `same-version` 与 `version-bump`，语义安全仍由人判断 | `docs/persistence-changes/README.md:53-63` |
| 38 | vendored 源码改动缺少 `vendor/README.md` 同提交即退出 1 | `scripts/check-vendor-manifest.sh:9-16` |
| 39 | 该 guard 挂在 lefthook `pre-commit` | `lefthook.yml:31-32` |
| 40 | 文档侧复述该规则，并说明 hooks 故意不跑文档检查与测试 | `docs/development.md:148`、`:152` |
| 41 | 非 vendor 文件名含 `golden` 即失败，提示改成 `expected` | `scripts/check-expected-filenames.sh:23-26` |
| 42 | 同名 workflow 按路径过滤触发，排除 `vendor/**` | `.github/workflows/expected-filenames.yml:3-8` |
| 43 | 测试分层七档及各自命令 | `docs/testing.md:9-15` |
| 44 | "行覆盖必要但不充分"与"必须走真实入口路径"写进测试规格 | `docs/testing.md:10`、`:37-38` |
| 45 | 证据要匹配改动面，且不得默认跑全量 | `AGENTS.md:118-119` |
| 46 | 选检查集的方法在 skill 里，先跑 `change-scope --base` 再选 | `.agents/skills/dsh-pre-push-checks/SKILL.md:19-25` |
| 47 | 把可机械检查的不变量接进顶层门禁，并证明新验收路径会拒绝非法输入 | `AGENTS.md:179` |
| 48 | 复盘按"subtle / systemic / costly"三条决定是否写，结构含 Guardrails | `docs/postmortem/README.md:9`、`:11` |
| 49 | 复盘实例把新增 e2e 与一条 testing.md 规则同时写成 guardrail | `docs/postmortem/0001-acp-default-export-drops-inject.md:104-106` |
| 50 | `AGENTS.md` 由 agent-instructions 插件注入：全局链 + 项目链，各 65536 字节预算 | `packages/context/agent-instructions/README.md:30`、`:34` |
| 51 | 候选文件默认 `AGENTS.md`/`CLAUDE.md` + 本地 overlay，重复内容只渲染一次 | `packages/context/agent-instructions/README.md:34-38` |
| 52 | `CLAUDE.md` 是符号链接，规则要求编辑真文件 | `AGENTS.md:185` |
| 53 | preset 用普通 Cordis YAML 声明 agent 能力，`minimal` 关掉 read/write/edit 只留 readImage | `packages/bundle/web-app/presets/minimal.patch.yml:17-23` |
| 54 | `standard` preset 挂 `agent-instructions` 并设 `maxBytes: 65536` | `packages/bundle/web-app/presets/standard.patch.yml:15-18` |
| 55 | Loader entry 只有 `config` 与 `disabled` 会被插值，其余元数据写错会静默改变装配 | `scripts/verify-cordis-config.ts:1-9` |
| 56 | 门禁用 `isAgentPresetEntry` / `presetDefinitions` 识别 preset 定义 | `scripts/cordis-yaml.ts:60`、`:72-77` |
| 57 | 抬根 `AGENTS.md` 上限的提交同批改 manifest 与 docs 目标值并说明理由 | commit `1a83d013f5`（2026-10-09） |
| 58 | 改这份指令文件本身有规则：规则自包含、能压缩就压缩、真需要空间才抬 `verify-doc-budgets` 上限 | `AGENTS.md:183-185` |
| 59 | 文档检查不作为 git hook 的一部分，由贡献者按改动面自己跑，CI 兜底 | `docs/development.md:152`、`:168` |

## 4 规格如何约束代码

### 4.1 门禁图里属于"规格一致性"性质的 8 条

判定口径：这类门禁查的不是"代码对不对"，而是"文档/生成物/台账是否与源、与对侧、与上限一致"。

| # | 门禁 | 查什么一致 | 强制程度 | 证据 |
|---|---|---|---|---|
| 1 | `doc-typecheck` | 文档里 ` ```ts ` 围栏能编译（`type-equiv`/`public-api` 围栏跳过） | CI 静态 lane 强制 | `scripts/run-gates.ts:848`、`docs/AGENTS.md:43` |
| 2 | `verify-type-equiv` | 粘贴声明 = 源码符号 + 其原始 JSDoc；文档块与 manifest 1:1 | 强制 | `docs/development.md:221` |
| 3 | 生成物 `--check` 类（`verify-cordis-catalog`、`-client-catalog`、`-tool-catalog`、`-config-catalog`、`-plugin-packages`、`-dependency-catalog`、`-persistence-catalog`、`-session-format-catalog` 等） | 生成物 = 当前源码 | 强制（部分标 quick 供本地） | `scripts/run-gates.ts:858-874`、`docs/cordis-api/inherited.md:8` |
| 4 | `verify-translation-pairing` | 三件套齐、分节 hash、结构签名、切换行 | 强制（CI 全量 + pre-commit 子集） | `docs/i18n/README.md:30-33`、`lefthook.yml:6-9` |
| 5 | `verify-subsystem-pages` | 每个包组 README 必须链到现存的 `docs/subsystems/*.md`，豁免要写理由 | 强制 | `scripts/verify-subsystem-pages.ts:102-105`、`:17-23` |
| 6 | `verify-doc-budgets` | 7 份常驻文档词数 ≤ manifest 上限；文件缺失也失败 | 强制 | `scripts/verify-doc-budgets.ts:36`、`:42` |
| 7 | `verify-md-links` / `verify-md-wrap` | 相对链接与锚点可达；一段一行 | 强制 | `scripts/verify-md-links.ts:2-4`、`scripts/verify-md-wrap.ts:60-65` |
| 8 | `scripts/check-vendor-manifest.sh` | vendored 源码改动 ↔ `vendor/README.md` 台账同提交 | 本地强制（pre-commit，可 `--no-verify` 跳过） | `scripts/check-vendor-manifest.sh:9-16`、`lefthook.yml:31-32` |

其余同类门禁还有 `verify-agent-note-format`（决策记录必需章节，`implemented/` 禁止 `## Proposal`/`## Acceptance criteria` 这类提案语气：`scripts/verify-agent-note-format.ts:29`、`:36`）、`verify-upgrade-guides`（`docs/upgrade-guide` 只允许 `v<semver>/<kebab-item>/guide.{md,zh.md,i18n.yaml}`，章节固定 `Change`/`Migration`，英文 ≤500 词：`scripts/verify-upgrade-guides.ts:17`、`:20-21`）、`verify-package-readme-*` 三条（§2.2(e)）。

### 4.2 四条典型改动路径：谁必须跟谁同批

规格真正生效的地方不是"有文档"，而是"改一处必须同时改哪几处，否则哪个门禁红"。仓库里四条高频路径都是显式的：

| 改动 | 必须同批做 | 会红的门禁 | 证据 |
|---|---|---|---|
| 改一个已被文档化的类型或其 JSDoc | 更新子系统页里的粘贴块；增删主块时更新 type-equiv manifest | `verify-type-equiv`、`doc-typecheck` | `docs/AGENTS.md:43-44`、`docs/development.md:221` |
| 改任一份成对文档的一侧 | 一次术语引导的改写补另一侧，再 `--write <pair>` 重记 | `verify-translation-pairing`（pre-commit 只查暂存的 `.i18n.yaml`，CI 查全语料） | `docs/i18n/README.md:42`、`lefthook.yml:6-9` |
| 改一个持久化的 Session 类型 | 新增一条 dated 记录（四件套）或明确 `--decision same-version` 的重分类 | `verify-persistence-changes`、`-catalog`、`-releases` | `docs/persistence-changes/README.md:37-42`、`:63` |
| 往根 `AGENTS.md` 加一条常驻规则 | 先搬家/压缩；确实要抬上限就同批改 manifest 与 `docs/AGENTS.md` 的目标值 | `verify-doc-budgets` | `docs/AGENTS.md:55-59`、commit `1a83d013f5` |

这张表也解释了为什么 43 项门禁不显臃肿：每项对应一条"规格与源会漂移的具体路径"，而不是对应一个文件类型。

## 5 规格如何约束测试

### 5.1 测试分层与规格的对应

`docs/testing.md` 先把测试分层写死，再让每条规则挂到具体文件。层级是七档：单测（`pnpm run test`）、覆盖率门禁（`test:coverage`，`packages/*/*/src` 逐文件 100%）、真 API e2e（`test:e2e`，无 key 自跳过）、owner-local 预期输出（`test:expected`）、性能基准（`test:bench`）、快照（`test:snapshot`）、Web 浏览器快照（`test:web`）（`docs/testing.md:9-15`）。规格里有两处反直觉但被明确写入的规定：一是"行覆盖必要但不充分，它只证明行跑过"（`docs/testing.md:10`），二是"必须走真实入口路径，手工 `ctx.plugin(...)` 的测试不算"（`docs/testing.md:37-38`）。

`AGENTS.md:118` 那条"证据要匹配改动面"落地成三件事，而不是一句口号：按改动面选最小检查集（同一条还明确"不要默认跑全量"，`AGENTS.md:119`）；选检查的方法写在 `dsh-pre-push-checks` skill 里，先跑 `pnpm run change-scope --base <verified-base-ref>` 得到改动面再选（`.agents/skills/dsh-pre-push-checks/SKILL.md:19-25`）；CI 拥有全量与平台矩阵（`AGENTS.md:119`）。

规格页与测试目录的对应有三个可核对的实例：

| 规格位置 | 说的什么 | 对应的测试资产 |
|---|---|---|
| `docs/subsystems/storage.md:47` | 把 `backend.ts` 称为"逐条款的规范性约定"，把 `tests/contract.ts` 称为"共享一致性套件，逐个后端检查共享条款" | `packages/storage/storage/tests/contract.ts` |
| `docs/testing.md:9` | 要求"契约回归要有永久测试"，并点名文件 | `packages/core/agent-loop/tests/contract-regressions.spec.ts` |
| `docs/postmortem/0001-acp-default-export-drops-inject.md:104` | 复盘把新增 e2e 写成 guardrail，并要求"把 `export default apply` 改回去验证它会红" | `apps/cli/tests/profiles/acp/tests/acp.e2e.ts` |
| `docs/postmortem/0001-acp-default-export-drops-inject.md:106` | 复盘把教训回写成 `docs/testing.md` 的一条规则 | `docs/testing.md:37` 起"Test the real entry path"整节 |

这四条合起来是 DSH 的链路：规格点名测试文件 → 复盘补充测试 → 复盘把教训写成规格 → 下次评审照规格查。

## 6 规格的演进与 B 层

### 6.1 规格的演进

三条演进通道各有不同的成文触发条件：

- **`docs/postmortem/`**：只在 bug "subtle（机制不显然）、systemic（漏网原因是测试/工具/约定的缺口）、costly to rediscover"时写（`docs/postmortem/README.md:9`）；结构固定为 Executive summary 开头，之后 Summary / Timeline / Root cause / Guardrails（`docs/postmortem/README.md:11`）。Guardrails 段就是"回写成规则"的落点：0001 的 guardrails 里既有代码修复、也有新 e2e、还有一条 `docs/testing.md` 规则（`docs/postmortem/0001-acp-default-export-drops-inject.md:100-106`）。
- **`docs/upgrade-guide/`**：每个对外可感知的破坏性变更"立刻"记录（`AGENTS.md:11`）；目录按版本号分，`guide.md` 固定 `Change` / `Migration` 两节、英文 ≤500 词（`scripts/verify-upgrade-guides.ts:20-21`）；早于根包版本的指南目录被冻结，示例不再参与当前 API 编译（`docs/development.md:221`）。
- **`docs/persistence-changes/`**：数据格式变更的记录格式是四件套——英文确认、中文对侧、`.i18n.yaml`、生成的 `.schema.json`（`docs/persistence-changes/README.md:37-42`）。哪类变更允许 `same-version`、哪类必须 `version-bump` 有一张判定表（`docs/persistence-changes/README.md:53-63`），并明确"分类器只识别既定情形，语义安全仍需人判断"（`:63`），另有 `finalized/vN.json` 检查点保护已接受记录（`:42`）。

### 6.2 B 层：规格怎么喂进 agent，强制 vs 嘱咐

**加载机制。** `@deepseek-ai/dsh-agent-instructions` 在首个请求时注入一条持久基线消息：先全局链（`$DSH_HOME/AGENTS.md`，再 `<agentsHome>/AGENTS.md`），再项目链（从 `.git` 标记的仓库根一路到会话工作目录，从宽到窄）（`packages/context/agent-instructions/README.md:34`）。候选文件默认 `AGENTS.md` / `CLAUDE.md`，外加 `AGENTS.local.md` / `CLAUDE.local.md` 本地覆盖（`:38`）；内容去空格后相同则只渲染一次，所以"`CLAUDE.md` 复制一份 `AGENTS.md`"不会重复占预算。预算按全局链与项目链各自 65,536 字节，超预算时"先省略更宽泛的文件，再截断最具体的那份"（同页 Summary）。

**preset 是另一条喂法。** preset 决定 agent 看得见哪些工具与提示词（`packages/preset/README.md:2` 的 description：这一组"用普通 Cordis 配置声明 agent 能力"），所以"这个 agent 不许写文件"是装配层规格，不是提示词。

**强制 vs 嘱咐对照。**

| 事项 | 形式 | 强制程度 | 证据 |
|---|---|---|---|
| 常驻文档词数上限 | `doc-budgets.manifest.json` + 脚本 | 强制（本地 doc-sync / CI static） | `scripts/verify-doc-budgets.ts:42` |
| 一段一行、链接与锚点可达 | `verify-md-wrap` / `verify-md-links` | 强制 | `scripts/verify-md-wrap.ts:60-65`、`scripts/verify-md-links.ts:2-4` |
| 双语同源 | `.i18n.yaml` + 配对门禁 | 强制（pre-commit 子集 + CI 全量） | `docs/i18n/README.md:30-33`、`lefthook.yml:6-9` |
| 类型粘贴与源码同步 | type-equiv manifest + 门禁 | 强制 | `docs/development.md:221` |
| vendored 改动须带台账 | shell guard | 本地强制（可跳过） | `scripts/check-vendor-manifest.sh:9-16` |
| 不许叫 `golden` | shell guard + workflow | 强制（按路径触发） | `.github/workflows/expected-filenames.yml:3-8` |
| "测试描述行为，不描述正确性" | `AGENTS.md:156` 一句 | 嘱咐（无脚本） | `AGENTS.md:156` |
| "UI 改动先设计呈现" | `AGENTS.md:162` 一句 | 嘱咐（无脚本） | `AGENTS.md:162` |
| 上限内留 5% 余量 | `docs/AGENTS.md:59` | 嘱咐（无脚本） | `docs/AGENTS.md:59` |
| 证据匹配改动面 | `AGENTS.md:118` + skill | 嘱咐（靠评审追责） | `AGENTS.md:118` |

**`AGENTS.md` 怎么做到短、可执行、可验证。**

- **短是被算出来的，不是写出来的。** 实测 189 行、2077 词，manifest 上限 2080（`scripts/doc-budgets.manifest.json:2`），只剩 3 词余量；"超了就搬家、压缩、最后才抬上限"的处置顺序写在 `docs/AGENTS.md:55-57`。
- **抬上限有先例且留痕。** 提交 `1a83d013f5`（2026-10-09）把根上限从 1960 抬到 2080，commit message 说明"分支自己没超、合入 master 的最新常驻命令后超了，`node 24 / static` 报的"，并同批改 `docs/AGENTS.md` 的目标值，理由是"a too-low ceiling is a budget bug"。这就是"规格关于规格"的规格：改上限要改两处并写理由。
- **条目化。** Conventions 段 38 条 `-` 条目（`AGENTS.md:132-169`），一条一句规则，句尾括号里给理由链接，例如"注册即副作用"链到 `docs/cordis-primer.md`，"Model-visible ⟺ logged"链到 session 事件规则（`AGENTS.md:134`、`:138`）。
- **命令化。** Commands 段是可直接粘的 shell 清单（`AGENTS.md:84-108`），`doc-sync`、`test:docs`、`hygiene` 都在里面（`:101-102`）。
- **可验证的部分尽量挂脚本。** 全文点名 4 个具体门禁：`verify-export-jsdoc`、`verify-cordis-config`、`verify-client-ui-i18n`、`verify-doc-budgets`（`AGENTS.md:133`、`:159`、`:177`、`:185`），并把"把可机械检查的不变量接进顶层门禁，并证明新验收路径会拒绝非法输入"写成通则（`AGENTS.md:179`）。
- **撑不住的部分明确交给评审。** `docs/AGENTS.md:34` 把 Skills 定义为"可复用工作流与专门判断标准"，`dsh-prose-standard` 自己声明"是指导，不是脚本"（`.agents/skills/dsh-prose-standard/SKILL.md:7`）。空出来的判断（措辞、术语、译得对不对）由评审与 skill 承担，规格不假装能自动化。

### 6.3 门禁数量本身在长

门禁清单不是静态的。仓库里 2026-09-21 的验收记录写"`doc-sync` 的 42 项检查全部通过"（`docs/persistence-changes/2026-09-21-user-question-reply.md:55`），到 2026-10-27 变成 43 项（`docs/persistence-changes/2026-10-27-retry-control-input.md:55`），当前脚本里也是 43 个叶子（`scripts/run-gates.ts:844-907`）。也就是说"文档规格"是按需加门禁的，不是一次性设计完。

## 7 查不到 / 未确认

1. **43 个门禁的单次耗时与 CI wall clock**：仓库里没有找到记录（`docs/development.md:156-162` 只写并发预算，不写耗时）。因此本文不写任何"doc-sync 大约几分钟"的估计。
2. **`apps/*/README.md` 是否有独立于 `packages/*` 的章节门禁**：三个 `verify-package-readme-*` 脚本的 glob 是 `packages/*/README.md` 与 `packages/*/*/README.md`（`scripts/verify-package-readme-summaries.ts:11-15`），`apps/` 是否覆盖到未确认；只能确认通用 md 门禁与配对覆盖所有非 vendor README（`docs/i18n/README.md:48`）。
3. **`.agents/skills/` 在运行时如何被挂载**：只确认了 `packages/preset/agent-preset` 自带的 `skills/` 由 creator 模式通过 `skill-filesystem` 挂载（`packages/preset/agent-preset/README.md:50`），仓库根 `.agents/skills/` 的加载路径未在本次阅读范围内确认。
4. **`patches/*.patch` 是否有"补丁必须登记"的门禁**：没找到。只确认 spec 侧有文字要求补丁与 manifest 一起提交（`docs/development.md:148` 讲的是 `vendor/`，不是 `patches/`）。这属于"未找到"，不能断言不存在。
5. **`docs/AGENTS.md:59` 的"至少 5% 余量"与现状不一致**：实测根 `AGENTS.md` 是 2077 词 / 上限 2080（余量 3 词，约 0.14%），且 2026-10-09 那次抬上限后仍是贴着上限。不确定这条 5% 是硬性评审门槛还是写作建议，因为没有任何脚本检查它；按证据只能记为"文档说法与仓库现状有张力"。
6. **`verify-skill-invocation-metadata` 的实际覆盖为 0**：该门禁只处理带 `agents/openai.yaml` 的 skill 目录（`scripts/verify-skill-invocation-metadata.ts:30-38`），我遍历 `.agents/skills` 未发现此类文件，因此这个门禁目前是"跑到就绿"的状态，不能算作对 skill 规格的有效约束。
