# ZCode 文档修正记录

统计时点：`D:\zcode-code\ZCode` `main` @ `fec97590`（v3.18.2）。本轮只读源码核对，未跑测试/审计/CI。
改动范围：`zcode/01-test-bench.md`、`zcode/02-quality-cicd.md`、`zcode/03-spec.md`、`zcode/04-observability.md`、`00-对比-1-2.md`（仅 229 计数相关表格单元）。其余文件与章节结构未动。

| # | 文件:节 | 原表述 | 改后表述 | 依据 |
| --- | --- | --- | --- | --- |
| 1 | `02` §1 摘要3 | "登记 229 个模块条目（其中 122 个 `managed: true`）" | "登记 **137** 个模块条目（其中 121 条 `managed: true`、16 条 `managed: false`；`:3` 的注释里另有 1 处 `managed: true` 字样，不是模块条目）加 **92** 条例外，全文 `- id:` 合计 229" | zcode-check §1-02-1、§5-2 + 用户任务书（最终口径：121，不写 122）；实测 `architecture-policy.yaml` 2359 行、`exceptions:` 在 :1846、模块段 `- id:` 137（`managed: true` 121、`managed: false` 16）、例外段 `- id:` 92、全文 229；`:3` 是文件头注释 |
| 2 | `02` §3 证据表 #17 | "架构策略登记 229 个模块条目，122 个 managed"（证据列写"计数来自全文 `- id:` 与 `managed: true`"） | "架构策略登记 137 个模块条目（121 条 `managed: true`、16 条 `managed: false`）加 92 条例外；全文 `- id:` 合计 229"，证据列改为分段计数口径（模块段 137、例外段自 `:1846` 起 92、全文 229，`:3` 注释字样不计） | 同上；zcode-check §5-2 |
| 3 | `02` §6 第 1 条 | "一条 `max-lines` 规则配 92 条逐项登记"（把架构例外与 lint 行数豁免混成一本账） | "一条 `max-lines` 规则配 26 个文件条目的逐项登记（`.oxlintrc.json:121-163`）；架构侧另有 92 条 `exceptions`（`architecture-policy.yaml:1846-2359`）…两者是两本账，不要混用" | zcode-check §5-3；实测 `.oxlintrc.json` 的 overrides 块 `:121-163`，files 数组 26 个路径条目（`:123-158`） |
| 4 | `02` §3 证据表 新增 #43 | 无（摘要3"2359 行"在证据表无行） | "`architecture-policy.yaml` 共 2359 行（read 工具逐行编号口径；`Measure-Object -Line` 计 2331 行，差在空行）｜统计：`Get-Content` 逐行计数（统计时点 `fec97590`）" | zcode-check §3-02；实测 2359 行 |
| 5 | `02` §3 证据表 新增 #44 | 无（摘要2 引用的 Hooks 原句在证据表无行） | "Hooks 例外覆盖'这些文件中的同规则诊断'，不是按行或按条数冻结的基线｜`docs/testing/react-hooks-lint.md:18-19`" | zcode-check §3-02；原文 `:18-19` 实测 |
| 6 | `03` §3 证据表 #8 | "例外段从 1846 行开始，每条有 id、rule、paths、reason，共 229 条｜`architecture-policy.yaml:1846`, `:2266`" | "共 92 条；全文 `- id:` 合计 229 = 137 个模块 + 92 条例外｜`architecture-policy.yaml:1846-2359`（统计：`- id:` 逐段计数）" | zcode-check §1-03-2、§5-1；实测 92 条，例外段 1846-2359 |
| 7 | `03` §5.2 第 2 条 | "现有 229 条理由大量是…" | "现有 92 条理由（`architecture-policy.yaml:1846-2359`）大量是…" | 同上 |
| 8 | `03` §4 表"用例台账"行 | "**强制**：台账审计脚本（转正与 CI 收集的前置）" | "**强制（仅 `--apply` 转正事务）**：台账审计脚本；不在 pre-push 链上，CI 收集前置为文档转述" | zcode-check §2.3、§5-5；`03:40` 自述审计不在 pre-push 链，仅 `--apply` 事务内调用 |
| 9 | `03` §7.3 表台账行 | 类别"强制"；手段"转正事务内审计 + CI 收集前置" | 类别"强制（仅 `--apply` 转正事务）"；手段"只在 `--apply` 转正事务内强制；不在 pre-push 链上；CI 收集前置为文档转述" | zcode-check §2.3、§5-5；用户任务书必改 1 |
| 10 | `03` §3 证据表 新增 #56 | 无（摘要1 六处规格计数无行） | "`specs/` 1 篇、`docs/specs/` 18 个文件/15 篇 md（顶层 13）、`docs/superpowers/specs/` 118 篇、`docs/` 根 289 篇、`docs/adr/` 4 篇、`docs/agents/` 3 篇｜统计：`Get-ChildItem` 递归/直数" | zcode-check §3-03；实测 1/18/15/13/118/289/4/3 |
| 11 | `03` §3 证据表 新增 #57 | 无（摘要7"`docs/plans/completed/` 只有 2 篇"无行） | "`docs/plans/completed/` 只有 2 篇｜统计：计数 2（`docs/plans/` 递归共 21 篇）" | zcode-check §3-03；实测 completed 2、plans 递归 21 |
| 12 | `03` §3 证据表 新增 #58 | 无（摘要8 289/118/144 无行） | "`docs/` 根 289 篇、`docs/superpowers/specs/` 118 篇、`docs/superpowers/plans/` 144 篇（与摘要1 的计数重复计）｜统计直数" | zcode-check §3-03；实测 289/118/144 |
| 13 | `04` §1 摘要5 | "`localTtftSpans.ts:11`" | "`localTtftSpans.ts:12`" | zcode-check §5-9；`traceId` 在 `localTtftSpans.ts:12`、`rootId` 在 `:13` |
| 14 | `04` §2.1 链路标识段 | "（`localTtftSpans.ts:11-12`）" | "（`localTtftSpans.ts:12-13`）" | 同上 |
| 15 | `04` §3 证据表 #11 | "`localTtftSpans.ts:11-12`" | "`localTtftSpans.ts:12-13`" | 同上 |
| 16 | `04` §6 "可以抄的三点"第 1 点 | "（`localTtftSpans.ts:11`）" | "（`localTtftSpans.ts:12`）" | 同上 |
| 17 | `04` §2.5 skill 层 | 6 个 `disable-model-invocation` 目录含 `vercel-react-best-practices` | 改为 `react-best-practices` | zcode-check §5-7；实测 `.agents/skills/` 下目录名为 `react-best-practices`，6 个带该 frontmatter 的目录为 ai-elements/dep-refs/dogfood/e2e-case-lifecycle/react-best-practices/zcode-large-task-fixture |
| 18 | `04` §5 末段 | "第 4 条里的 E2E 断言是 CI 跑的（用例存在即强制）" | "第 4 条里的 E2E 断言不是由 CI 强制跑——用例存在与否由文档与台账约定，CI job 为 `allow_failure`，不阻断合并，只有显式跑 E2E 时它才生效" | zcode-check §2.3、§5-6；`docs/testing/conversation-session-automatic-e2e-ci.md:57` 明确 job 仍 `allow_failure` |
| 19 | `04` §3 证据表 新增 #73 | 无（摘要1 三条 service.name 只核到一条） | "TTFT 写死在代码里，另两条只在文档｜`localTtftExporter.ts:39`；`docs/trace/cli-agent-telemetry.md:426`、`docs/trace/desktop-renderer-user-action-trace.md:88`" | zcode-check §3-04；实测 `localTtftExporter.ts:39` 为 `zcode-local-ttft`，另两条仅文档 |
| 20 | `04` §3 证据表 新增 #74 | 无（摘要6 日志路径只在正文提过） | "Desktop main 日志默认写 `~/.zcode/v2/logs/YYYY-MM-DD.log`｜`logger.ts:142`（注释原文）" | zcode-check §3-04；`packages/desktop/src/main/logger.ts:142` 实测 |
| 21 | `01` §6 表后来源声明 | "这张表全部来自 `package.json:34` 与 `.husky/pre-push`，是真正的门禁" | 逐行标来源：前 6 行（push 链）来自 `package.json:34` 与 `.husky/pre-push:16`；MR 行来自 `docs/testing/conversation-session-automatic-e2e-ci.md:34-42`，MR Draft 机制来自同文件 `:55-64`（文档描述，非流水线文件）；husky 安装来自 `package.json:20`；边界改为"真正的阻断只覆盖 push 这一步" | zcode-check §2.1、§5-4；实测 `package.json:20` 的 `prepare=husky && pnpm build:cua`、`:34` 的 `verify:pre-push`、`.husky/pre-push:16` 为唯一 hook 入口 |
| 22 | `01` §3 证据表 新增 #89 | 无（摘要1"根目录也不再提供 `pnpm test`"无行） | "根目录不再提供 `pnpm test`｜`package.json` 的 `scripts` 无 `test` 键（本次 `ConvertFrom-Json` 实测）" | zcode-check §3-01；实测 `scripts.test` 不存在 |
| 23 | `01` §3 证据表 新增 #90 | 无（摘要5 757/163 无表行，且未写口径） | "E2E spec 757 个文件、manual-review 163 个；含 `.skip` 的文件 18 个（manual-review 内 7 个），正式集合 594 个｜统计：递归 `*.test.ts`/`*.spec.ts`；`\.skip\b` 命中 18/7" | zcode-check §2.4、§3-01；实测 757/163/594、`.skip\b` 18/7 |
| 24 | `01` §3 证据表 新增 #91 | 无（摘要6"真正能离线打开的 HTML 只有覆盖率报告"无行） | "能离线直接打开的 HTML 只有 Istanbul 覆盖率报告；E2E viewer 必须先起 Vite 服务｜`docs/testing/desktop-e2e-reporting.md:42`、`:52-64`；`packages/e2e-report/package.json:17,24`" | zcode-check §3-01；实测覆盖率报告路径 `:42`、viewer 启动 `:52-64` |
| 25 | `01` §3 证据表 新增 #92 | 无（摘要8"没有任何 post-edit/post-task hook"无行） | "仓库没有 post-edit/post-task hook，唯一的 husky hook 是 pre-push｜`.husky/` 下只有 `pre-push` 一个文件（`Get-ChildItem .husky -Force`）；`package.json:20` 的 `prepare` 只装 husky 与构建 CUA" | zcode-check §3-01；实测 `.husky` 只有 `pre-push`，`git ls-files .husky` 也只有它 |
| 26 | `00` §0 抽检表 zcode/02 行 | 被抽检事实"229 个模块条目、122 个 managed"；核对列"`- id:` 计数 229、`managed: true` 计数 122，三项全中" | 被抽检事实改"137 个模块条目（121 条 `managed: true`）、92 条例外"；核对列改"`- id:` 计数 229 = 137 个模块 + 92 条例外；`managed: true` 的模块条目 121 条；行数 2359，三项全中" | 用户任务书 + zcode-check §1-02-1；实测同 #1 |
| 27 | `00` §2 矩阵"架构约束实现方式"行 | "（229 模块/122 managed/92 例外）" | "（137 模块 / 121 managed / 92 例外）" | 同上 |
| 28 | `00` §3 取舍结论"架构约束的表达方式" | "登记 229 个模块、13 类规则" | "登记 137 个模块、13 类规则" | 同上 |
| 29 | `02` §3 证据表 #19 | "92 条例外…｜`architecture-policy.yaml:1846-1852`"（行号只覆盖首条例外，易读成整段） | "92 条例外…｜`architecture-policy.yaml:1846-2359`" | 用户任务书（行号口径统一写 `architecture-policy.yaml:1846`）；实测例外段到文件末第 2359 行 |

## 口径说明

- **137 / 121 / 92 / 229 的关系**：模块段（第 1~1845 行）`- id:` 137 个；其中 `managed: true` 的模块条目 121 个、`managed: false` 16 个。`architecture-policy.yaml:3` 的文件头注释里另有 1 处 `managed: true` 字样，不是模块条目（正文括注保留这一细节，表内数字统一写 121）。例外段从 `exceptions:`（第 1846 行）到文件末，`- id:` 92 个。全文 `- id:` 229 = 137 + 92。
- 四个例外字段 `id`/`rule`/`paths`/`reason` 各 92 个，`expires` 当前 0 条（与验证报告一致）。
- 统计命令口径：`Get-Content` 逐行读入后，用 `^\s*-\s+id:` 匹配 `- id:`；行数按 read 工具逐行编号（2359），`Measure-Object -Line` 计 2331 的行数差来自空行。
- `修正清单.md` 的 F5（`zcode/01` §2.6 加"据 `docs/testing/*.md` 描述"限定）不在本轮任务书的必改列表里，未改；`zcode-check.md` §0 判定该类 CI 断言属"正确降级、不记 FAIL"。
