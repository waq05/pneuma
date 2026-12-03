# ZCode · 规格（SPEC）工程

## 1 结论摘要

1. ZCode 没有单一的规格目录，规格按用途散在六处：`specs/`（1 篇）、`docs/specs/`（18 个文件、15 篇 md，顶层 13 篇）、`docs/superpowers/specs/`（118 篇）、`docs/` 根（289 篇）、`docs/adr/`（4 篇）、`docs/agents/`（3 篇）。放哪里由技能文本的嘱咐决定，没有门禁检查。
2. 唯一被机器强制的"架构规格"是根 `architecture-policy.yaml`：它用 `modules` + `global` + `exceptions` 三段描述模块根目录、分层、依赖、文件/契约行数上限，由 `scripts/architecture/*` 解释成 13 条可执行规则。
3. 文档正文本身几乎不受校验：全仓只有一个 `docs:stale-phrases:check`，它只登记 3 条已作废措辞，扫描 `docs/` 与 `apps/zcode-cli/docs/`，命中即退出码 1。没有任何脚本检查 spec 的章节是否齐全、验收条件是否被测试覆盖。
4. 真正把"规格 ↔ 测试"钉死的是会话用例台账：case catalog 给每条行为一个稳定 ID 和"必须断言"，coverage matrix 把 ID 映射到覆盖状态与自动化缩写，审计脚本再校验缩写指向的 spec 文件真实存在、含 `it/test` 声明、无 `skip/only`。
5. "规格 → 实现 → 验证"的流程被固化成随仓库分发的 `superpowers` 插件（brainstorming 写 spec、writing-plans 写计划、verification-before-completion 卡住完成声明），但它是嘱咐：SessionStart hook 只注入技能正文，不阻断任何操作。
6. 规格进入 agent 上下文的路径是代码强制的：运行时加载 `~/.zcode/AGENTS.md` 与最近的 `AGENTS.md`（各截断 100 KiB），`.agents/skills/**` 作为工作区技能按需加载，plan mode 的计划写到 `.zcode/plans/plan-<sessionId>.md` 并在压缩后重注入。
7. 废弃规格靠"归档 + 冻结快照"两条约定：正文移入 `docs/archive/`，原文完整保留在固定提交里用 `git show <commit>:<path>` 读取；`docs/plans/completed/` 只有 2 篇，退役流程没有脚本支撑。
8. 代价是重复：`docs/` 根 289 篇 + `docs/superpowers/specs` 118 篇 + `docs/superpowers/plans` 144 篇，而作废措辞登记表只有 3 条，规格的事实一致性主要靠人复核；`.architecture-baseline.json` 已清零（0 条），说明棘轮机制真实可用且被还清了债。

## 2 机制与流程

写规格的触发条件写在两处：`AGENTS.md:3`（"新增或修改行为前，先更新对应 spec；目录不存在时按需创建。先明确产品规则、状态所有者、接口和验收场景，再实现代码"）与 `.agents/skills/architecture-governance/SKILL.md:14`（"New behavior needs a spec before implementation; restoring already specified behavior needs regression evidence, not a duplicate feature document"）。执行主体是 agent 或人，产物是 Markdown 文件。落到哪个目录由 `superpowers:brainstorming` 技能决定（`apps/zcode-cli/packages/superpowers-plugin/skills/brainstorming/SKILL.md:29` 指定 `docs/superpowers/specs/YYYY-MM-DD-<topic>-design.md`），再由 `writing-plans` 把计划写到 `docs/superpowers/plans/YYYY-MM-DD-<feature-name>.md`（`writing-plans/SKILL.md:18`）。

```
想法 → brainstorming（提问/方案/设计批准，HARD-GATE 禁止先写码）
     → specs/YYYY-MM-DD-<topic>-design.md（设计落盘、自审、用户复审）
     → writing-plans → plans/YYYY-MM-DD-<feature>.md（每个 task 一条 checkbox）
     → executing-plans / subagent-driven-development → 实现
     → verification-before-completion（跑命令、读输出、再声称完成）
     → architecture:check + 台账审计 + pre-push → 合并
```

规格写完后进入上下文的方式分三层：根 `AGENTS.md` 由运行时上下文来源适配器读出（强制）；`.agents/skills/<name>/SKILL.md` 由技能系统按 frontmatter description 触发后加载正文（按需）；feature 级 spec 从不自动加载，靠指令文件或技能里的必读清单手动指定——`e2e-case-lifecycle/SKILL.md:15-21` 就是列出会话域的三份必读文档。

机器校验按环节分四条流水线，全部串行、都在仓库根执行：

| 流水线 | 命令 | 主体 | 失败后怎么办 |
| --- | --- | --- | --- |
| 推送前 8 步 | `pnpm verify:pre-push`（`.husky/pre-push` 触发） | 本机 git hook | 阻断 push；逐条修到绿 |
| 用例台账 | `pnpm audit:conversation-session-coverage`（`--check` 才非零退出） | 人/agent 显式调用；E2E 转正工具事务内调用 | 补齐 catalog/matrix/spec 或重生成派生文档 |
| 开工基线 | `node scripts/check-workspace-freshness.mjs` | agent 按 AGENTS.md:10 自觉执行 | 落后自己远端即失败，要求 `git merge --ff-only` |
| 遗留物盘点 | `pnpm audit:agent-remnants [--max-unclassified=N]` | 人 | 默认只报告，设上限才形成棘轮 |

推送前的 8 步是：工作区干净 → E2E 远程目标清单一致 → `lint` → `docs:stale-phrases:check` → `db:schema:check` → `test:architecture`（架构检查器自身的回归）→ `architecture:check --changed` → 受影响工程测试（`package.json:34`）。任何一步失败都阻止推送（`docs/testing/pre-push-hook.md:20`）。

台账审计不在 pre-push 链上，脚本头注释写明原因是：该审计依赖 catalog、coverage matrix 与 roadmap 的即时统计，用例转正期间会短暂不一致，必须由显式 audit 命令触发，不能挂在默认 Vitest 单测里阻塞每次提交（`scripts/audit-conversation-session-case-coverage.mjs:33-35`）。它改由 E2E 转正工具兜底：`--apply` 时把 spec、fixture、manifest、matrix 的写入当成一次文件系统事务，跑审计，不通过就整笔回滚并非零退出（`.agents/skills/e2e-case-lifecycle/SKILL.md:80-87`）。

失败后的处理各有约定：stale phrase 命中就改文档，或把新的作废说法登记进表（`docs/testing/pre-push-hook.md:18`）；架构违规分"新违规"和"基线内违规"，新违规必须修，基线只能人工审核后 `pnpm architecture:baseline:update`（`architecture-governance/SKILL.md:43`）；台账审计报错按存量与新增分列，不顺手改写无关基线（`docs/remote/project-first-remote-navigation-spec.md:383` 记录了一次：37 项既有问题、新增 0，因此只记录不修）。

## 3 证据表

| # | 事实（一句话） | 证据（路径:行号） |
| --- | --- | --- |
| 1 | 顶层 `specs/` 只有 1 个文件，是统一发行包规格，含产品规则、边界、打包与 6 条验收 | `specs/zcode-unified-distribution.md:3`, `:12`, `:39`, `:48` |
| 2 | 发行包的验收条件用有序列表写，共 6 条，第 6 条要求跑 typecheck/lint/架构检查 | `specs/zcode-unified-distribution.md:48-55` |
| 3 | 该规格尾部记录了两次真实验证（2026-09-20、2026-09-24），写明命令、平台、退出码与未测平台 | `specs/zcode-unified-distribution.md:57-64`, `:66-72` |
| 4 | 行为改动先改规格是根指令的第一条核心原则 | `AGENTS.md:3` |
| 5 | 根 AGENTS.md 只列出 CONTEXT.md 与 DESIGN.md 的阅读条件，没有规定 feature spec 的存放目录 | `AGENTS.md:37-38` |
| 6 | `architecture-policy.yaml` 的模块条目字段是 id/roots/managed/requires/publicEntrypoints/layers/owner | `architecture-policy.yaml:6-16` |
| 7 | 策略全局段在 1833 行：生效日期、行数上限 800、契约 300、公开方法 12、禁止环与深导入 | `architecture-policy.yaml:1833-1845` |
| 8 | 例外段从 1846 行开始，每条有 id、rule、paths、reason，共 92 条；全文 `- id:` 合计 229 = 137 个模块 + 92 条例外 | `architecture-policy.yaml:1846-2359`（统计：`- id:` 逐段计数，统计时点 `fec97590`） |
| 9 | 策略必须有 `version: 1` 与 modules 数组，否则抛错；模块 id 重复、缺 roots、依赖未知模块都会拒绝加载 | `scripts/architecture/policy.mjs:36-46`, `:59-64` |
| 10 | 例外的匹配方式是"规则名 + 路径前缀/通配后缀"，`**` 结尾按前缀匹配 | `scripts/architecture/policy.mjs:234-242` |
| 11 | 检查器对每个 managed 模块要求 module.ts、contract.ts、contract.example.ts、CONTRACT.md 四件套 | `scripts/architecture/index.mjs:89-116` |
| 12 | 文件超 800 行报 max-file-lines，contract 超 300 行报 max-contract-lines，新增 lint disable 报 disable-count | `scripts/architecture/index.mjs:133-171` |
| 13 | 违规与基线做指纹比对，分成 baselineViolations 与 newViolations，--changed 只按变更闭包过滤 | `scripts/architecture/index.mjs:298-322` |
| 14 | 基线更新在 `--changed` 下只替换闭包内条目，不会丢掉闭包外的记录 | `scripts/architecture/index.mjs:333-348` |
| 15 | 当前 `.architecture-baseline.json` 是空的（0 条违规），说明存量棘轮已清零，机制仍在 | `.architecture-baseline.json:1-4` |
| 16 | 架构规则只作用于 managed 模块；"新代码必须走约束"由 unmanaged-new-file 保证，并按生效日期不追溯旧文件 | `docs/architecture/architecture-governance.md:11` |
| 17 | CI 不得自动刷新基线，baseline:update 必须显式执行并过评审 | `docs/architecture/architecture-governance.md:67` |
| 18 | 同一行数上限（800）在 lint 与架构两处各写一遍：oxlint 按 800 报 error | `.oxlintrc.json:6` |
| 19 | 过时措辞检查扫描 docs 与 apps/zcode-cli/docs，排除 docs/plans 与 docs/v4-refactor，命中即 exit 1 | `scripts/check-stale-doc-phrases.mjs:2-3`, `:9-10`, `:51-54` |
| 20 | 作废措辞登记表只有 3 条规则，每条写"作废说法 → 现行规则出处" | `scripts/check-stale-doc-phrases.mjs:12-25` |
| 21 | 台账审计校验 catalog 与 matrix 的 ID 集合相等，多一个少一个都报错 | `scripts/audit-conversation-session-case-coverage.mjs:2089-2102` |
| 22 | 覆盖状态为 covered/failing/partial 却没有自动化缩写时报错；undefined 却有缩写也报错 | `scripts/audit-conversation-session-case-coverage.mjs:2132-2142` |
| 23 | 自动化缩写必须能在缩写表里查到，否则报 unknown abbreviation | `scripts/audit-conversation-session-case-coverage.mjs:2143-2150` |
| 24 | 缩写指向的 spec 必须存在、含 it/test 声明、不含 skip/only | `scripts/audit-conversation-session-case-coverage.mjs:2156-2181` |
| 25 | `--check` 模式下有 error 才返回 1，否则 0；不带 check 时只输出报告 | `scripts/lib/conversation-session-formal-admission-audit.mjs:31-33` |
| 26 | case catalog 的行结构是 ID / 前置状态 / 事件 / 必须断言 / Review 状态 | `docs/conversation-session-case-catalog.md:8` |
| 27 | coverage matrix 的行结构是 ID / 覆盖状态 / 自动化缩写 / 备注，A01 对应 FS | `docs/testing/conversation-session-e2e-coverage-matrix.md:2843-2845` |
| 28 | 缩写表把 FS 映射到首发 E2E 的具体 spec 路径 | `docs/testing/conversation-session-e2e-coverage-matrix.md:1439-1443` |
| 29 | 该 spec 文件确实存在，且 it 名称与 A01 的断言对应 | `packages/desktop/test/e2e/conversation-session/composer/conversation-session-first-send.test.ts:18`, `:24` |
| 30 | E2E 生命周期技能规定：只有引用跑通的 artifact 才可写 covered，未跑到的断言保持 partial/failing | `.agents/skills/e2e-case-lifecycle/SKILL.md:36-38` |
| 31 | 用例规划模板要求逐条写 Setup/Action/Assertions/Evidence layers/E2E status，并回填 matrix | `.agents/skills/feature-boundary-planner/references/case-planning-template.md:75-87` |
| 32 | 架构技能要求：改公共契约、归属或允许依赖时，先在 spec/contract 里记录决策再实现 | `.agents/skills/architecture-governance/SKILL.md:21` |
| 33 | 新目录要先 `pnpm architecture:adopt` 登记成 managed 模块，adopt 反推 requires 并补四件套 | `.agents/skills/architecture-governance/SKILL.md:45-51` |
| 34 | 模块阅读包内联契约正文与直接依赖契约，输出 owner/managed/requires/layers 与三条边界提醒 | `scripts/architecture/context.mjs:38-67` |
| 35 | 唯一的顶层 spec 写作模板出现在大型规格里：Goals、Non-goals、已采纳决策、未采纳方案 | `docs/specs/workspace-hook-trust.md:190`, `:207`, `:653`, `:695` |
| 36 | App 单测退役是一份测试规格：要求删业务 test/spec、保留 CLI/CUA/E2E/工程测试，写明验收 5 条 | `docs/testing/unit-test-quality.md:5-13`, `:58-65` |
| 37 | 该退役规格同时改了架构检查器（不再要求 contract.test.ts），回归测试在 test:architecture 清单里 | `docs/testing/unit-test-quality.md:35-36`, `package.json:74` |
| 38 | 预推送钩子的检查链与失败处理写成了文档，包含每条检查的用意与不检查范围 | `docs/testing/pre-push-hook.md:6-9`, `:18`, `:20` |
| 39 | freshness 检查默认阈值 50，落后自己远端任意数量即失败，特性分支落后 origin/main 只警告 | `scripts/check-workspace-freshness.mjs:23-24`, `:50-58`, `:70-79` |
| 40 | 遗留物盘点默认不失败，需显式传上限才形成棘轮 | `scripts/audit-zcode-agent-remnants.mjs:322-336` |
| 41 | knip 只做未使用依赖/导出，配置里忽略 docs 与 .agents，且不在 pre-push 链上 | `knip.json:1-10`, `package.json:34` |
| 42 | issue 台账是本仓 Markdown，状态取值固定为 ready-for-agent / needs-triage / needs-info / ready-for-human / wontfix / in-progress / done | `docs/agents/issue-tracker.md:7-9` |
| 43 | ADR 格式是状态 + 日期 + 关联规格，再写 Context/Decision | `docs/adr/0004-release-packaging-platform-contract.md:3-5`, `:7` |
| 44 | 归档目录用一张表写每个文件的归档原因，正文冻结在固定提交，用 git show 读 | `docs/archive/remote-r3/README.md:3`, `:28-30` |
| 45 | superpowers 的 brainstorming 用 HARD-GATE 禁止未批准设计就写代码，并把设计落盘到 specs 目录 | `apps/zcode-cli/packages/superpowers-plugin/skills/brainstorming/SKILL.md:12-14`, `:29` |
| 46 | writing-plans 规定计划保存路径与固定头（Goal/Architecture/Tech Stack） | `apps/zcode-cli/packages/superpowers-plugin/skills/writing-plans/SKILL.md:18`, `:45-61` |
| 47 | verification-before-completion 用"Iron Law"要求结论必须有新鲜验证输出 | `apps/zcode-cli/packages/superpowers-plugin/skills/verification-before-completion/SKILL.md:16-22` |
| 48 | superpowers 是 v5.1.0 插件，SessionStart hook 把 using-superpowers 全文注入上下文 | `apps/zcode-cli/packages/superpowers-plugin/.zcode-plugin/plugin.json:2-3`, `hooks/session-start:35` |
| 49 | superpowers 已从内置 SEA 资源里下线，改为在 UI 推荐区按需安装 | `apps/zcode-cli/packages/cli/scripts/sea-official-plugin-assets.mjs:258` |
| 50 | 指令文件加载顺序是 `~/.zcode/AGENTS.md`（user）→ 从 cwd 向上到项目根最近的 AGENTS.md（workspace），每个文件上限 100 KiB | `apps/zcode-cli/packages/adapters/src/context/index.ts:26-27`, `:132-145`, `:236-259` |
| 51 | 指令文件以"完整公告 + 增量重读"注入，重读原因是会话开始或压缩后 | `apps/zcode-cli/packages/core/src/context/sections/instruction-files.ts:13-14`, `:26-29` |
| 52 | 文档明确提醒不要假设新增嵌套 AGENTS.md 后所有宿主都会自动加载 | `docs/agents/instruction-maintenance.md:29` |
| 53 | 工作区 `.agents/skills` 是产品读取的技能目录，`.zcode/skills` 优先，同层 `.agents/skills` 仅作 fallback | `packages/services/src/skills/skillsService.ts:68`, `:78`, `:127` |
| 54 | plan mode 批准后的计划写到工作区 `.zcode/plans/plan-<sessionId>.md`，压缩后以 plan_file_reference 重注入 | `apps/zcode-cli/packages/core/src/runtime/helpers/plan-file-continuity.ts:18-28`, `:92-104` |
| 55 | `skills-lock.json` 记录了 3 个外部技能的来源与 sha256，但全仓 grep 不到任何读取或校验它的脚本 | `skills-lock.json:1-25` |
| 56 | 六处规格计数：`specs/` 1 篇、`docs/specs/` 18 个文件/15 篇 md（顶层 13）、`docs/superpowers/specs/` 118 篇、`docs/` 根 289 篇、`docs/adr/` 4 篇、`docs/agents/` 3 篇 | 统计：`Get-ChildItem` 递归/直数（统计时点 `fec97590`） |
| 57 | `docs/plans/completed/` 只有 2 篇 | 统计：`docs/plans/completed/*.md` 计数 2（`docs/plans/` 递归共 21 篇） |
| 58 | `docs/` 根 289 篇、`docs/superpowers/specs/` 118 篇、`docs/superpowers/plans/` 144 篇（与摘要 1 的计数重复计） | 统计：`Get-ChildItem` 直数（统计时点 `fec97590`） |

## 4 规格的种类与位置

| 规格 | 管什么 | 读者 | 机器校验 |
| --- | --- | --- | --- |
| `specs/zcode-unified-distribution.md` | 统一发行包的 CLI/Web 路由、打包产物、迁移约束、6 条验收 | 人 + agent | 无格式检查；验收行为由 `scripts/zcode-distribution.test.mjs` 覆盖 |
| `docs/specs/**`（18 个文件，15 篇 md） | 单功能设计规格；release-platform 子目录还带 OpenAPI 与 JSON Schema | 人 + agent | 仅 schema/OpenAPI 文件本身可被工具消费，无 linter |
| `docs/adr/**`（4 篇） | 架构决策记录，说明选择与后果 | 人 | 无 |
| `docs/plans/**`（21 篇，含 completed 2 篇） | 实施计划与完成记录 | 人 + agent | 无 |
| `docs/plan/trajectory/**`（2 篇） | 文案与组装顺序的精确基线（含字符数） | agent | 无 |
| `docs/superpowers/specs/**`（118 篇）、`plans/**`（144 篇） | brainstorming / writing-plans 技能落盘的设计与计划 | agent + 人 | 无；命名 `YYYY-MM-DD-<topic>-design.md` 只是嘱咐 |
| 根 `AGENTS.md`（86 行） | 任务边界、spec 优先、验证与完成条件、仓库结构 | 所有 agent | 加载由运行时强制，内容无校验 |
| `CONTEXT.md`（65 行） | 插件商店领域词汇，自称"唯一裁决来源" | 改商店 UI 的人/agent | 无；阅读条件是嘱咐 |
| `DESIGN.md`（521 行） | UI 设计规范与 `text-ui-*` token 约束 | 改 UI 的人/agent | 无专用 lint |
| `UI_PLUGIN.md` / `README.md` | 插件 UI 开发指南 / 项目入口说明 | 人 | 无 |
| `architecture-policy.yaml` | 模块、分层、依赖、规模阈值、例外 | 机器 | **强制**：`architecture:check` 在 pre-push |
| `.architecture-baseline.json` | 存量违规冻结清单 | 机器 | 强制读取，当前 0 条 |
| `.agents/skills/**` | agent 工作流（架构治理、E2E 生命周期、边界规划等） | agent | frontmatter 由技能加载器解析，正文无校验 |
| `skills-lock.json` | 外部技能来源与哈希 | 人 | 无（grep 不到读取者） |
| `docs/conversation-session-case-catalog.md` + matrix + `docs/testing/*` | 用例台账与覆盖证据 | 人 + 机器 | **强制（仅 `--apply` 转正事务）**：台账审计脚本；不在 pre-push 链上，CI 收集前置为文档转述 |
| `docs/agents/issue-tracker.md` | 本地 issue 文件格式与状态机 | 人 + agent | 无 |

## 5 机器可校验的规格

### 5.1 架构策略怎么变成可执行规则

一个模块条目声明 `roots`（源码根）、`managed`（是否受结构规则约束）、`requires`（允许的跨模块依赖）、`publicEntrypoints`（外部唯一入口）、`layers`（目录到层的映射）、`owner`（归属组）。检查器遍历 roots 收集源码，用 TypeScript 解析真实 import 边（相对路径、`#src/*`、`@/*`、workspace 包名加 `exports`），再逐条判：

| 规则 | 判定 | 典型修法 |
| --- | --- | --- |
| `module-dependency` | 跨模块导入未写进 requires | 补公开契约或换集成 owner |
| `deep-import` | 绕过模块 publicEntrypoints | 从 contract/index 入口导入 |
| `cycle` | managed 依赖图有环 | 拆 owner 或通过 port 反转依赖 |
| `layer-direction` | 低层导高层（contract < domain < app < adapters < ui） | 依赖低层 port |
| `domain-io` | domain 层引用 node:/fs/http/定时器/electron，或调用 fetch/setTimeout | IO 移到 adapter，传类型化 port |
| `ui-implementation-import` | UI 层直接引 repo/runtime/service 实现 | 走本模块 contract/port |
| `max-file-lines` / `max-contract-lines` / `max-public-methods` | 800 / 300 / 12 超限 | 按职责拆，不许加 disable |
| `disable-count` | managed 代码新增 lint 抑制 | 修根因或登记限期例外 |
| `missing-module-artifact` | 四件套缺失 | 补 module.ts / contract.ts / contract.example.ts / CONTRACT.md |
| `manifest-policy-mismatch` | module.ts 的 requires 与 policy 不一致或指向未知模块 | 同一变更里两处一起改 |
| `unmanaged-new-file` | 新源码文件不在 managed 模块内 | 放进 managed 模块或 `architecture:adopt` 登记 |

规则全集与修法由技能维护在 `.agents/skills/architecture-governance/references/rule-catalog.md:3-19`，代码实现在 `scripts/architecture/index.mjs:118-292`。

### 5.2 豁免怎么写

三层：

1. **模块级**：`managed: false` 让存量模块不受结构规则约束；"新代码必须走这套约束"改由 `unmanaged-new-file` 保证，并按 `newFilesEnforcedSince` 不追溯生效日期之前入库的文件（`docs/architecture/architecture-governance.md:11`）。
2. **文件级**：`exceptions[]` 用 `rule + paths + reason` 精确放行，`**` 结尾按前缀匹配，还可带 `expires` 日期，过期后以 `expired-exception` 变成新违规（`scripts/architecture/index.mjs:43-57`）。现有 92 条理由（`architecture-policy.yaml:1846-2359`）大量是"接管整个目录需要先做模块边界重构，不在本次范围"这类人工评审痕迹。
3. **存量级**：`.architecture-baseline.json` 按指纹冻结，不再逐条写例外；`--changed` 下更新只替换闭包内条目（`scripts/architecture/index.mjs:333-348`），CI 不得自动刷新（`docs/architecture/architecture-governance.md:67`）。

### 5.3 怎么判定新增违规

检查器先算全量违规，再与基线指纹集合比对：命中基线的归 `baselineViolations`，未命中的归 `newViolations`。`--changed` 时先按变更文件的反向依赖闭包扩展（改一个文件就连带检查依赖它的文件），再按路径过滤；全局策略、环、基线增长始终检查。比较基线按顺序取：显式 `--base`/环境变量 → CI 合并请求变量 → pre-push stdin 的远端 sha → upstream → 默认分支 merge-base → HEAD，报告第二行打印实际用的基线（`docs/architecture/architecture-governance.md:63`）。

### 5.4 文档/代码一致性检查查什么、误报怎么处理

- `check-stale-doc-phrases.mjs`：查"规则改了但旧说法留在别处"。误报处理就是登记表本身——把新作废说法加进 `STALE_PHRASES`，历史目录（`docs/plans/`、`docs/v4-refactor/`）直接不扫。
- `audit-conversation-session-case-coverage.mjs`：查台账一致性——ID 集合、状态互斥（catalog 说 undefined、matrix 不许说 covered）、covered 必须有自动化缩写且缩写要落到真实 spec、spec 必须有 `it/test` 且没有 `skip/only`、统计表数字要与实际行数一致、派生 Markdown 不能过期、roadmap 状态要与覆盖状态对齐。误报处理两条：环境变量 `ZCODE_CONVERSATION_SESSION_FORMAL_ADMISSION_ROOT` 只在 `NODE_TEST_CONTEXT` 下生效，防止生产进程被指向空目录静默跳过（`scripts/audit-conversation-session-case-coverage.mjs:17-31`）；对既存错误按存量/新增分列。
- `audit-zcode-agent-remnants.mjs`：查旧生态（acp/claude/codex/gemini/opencode）残留。误报靠分类吸收：命中文件若落在脚本内的分类正则（runtime-blocker、protocol-bridge、compat-type、legacy-data-parser、product-decision）就算已解释；要收紧时用 `--max-unclassified` 设上限。
- `check-workspace-freshness.mjs`：查的不是文档内容而是基线新鲜度，防止在旧架构上写规格。
- `knip.json` **不算**规格一致性工具：它只统计未使用导出与依赖，忽略 `docs/**` 与 `.agents/**`，且不在 `verify:pre-push` 链上，只能人工 `pnpm knip`。

### 5.5 有没有带验收标准的格式模板

没有统一的 Given/When/Then 模板。实际存在三种写法：顶层发行规格用"Product rules 条目 + 有序验收 6 条 + 实测记录"；大型功能规格用编号章节（Goals / Non-goals / 已采纳决策 / 未采纳方案 / 数据模型 / 时序）；用例台账用表格（前置状态 / 事件 / 必须断言）。团队把"非目标"和"未采纳方案"当必备段落，但这只在大规格里普遍出现：`docs/specs/` 顶层 13 篇 md 里只有 1 篇写了非目标，所以是嘱咐而非规则。

## 6 规格如何约束代码与测试

### 6.1 约束代码

改架构前要先改 policy：新增目录不允许直接放进 `packages/` 或 `apps/`，必须先 `pnpm architecture:adopt <id> --root <dir> --layer <l>` 登记；adopt 从真实 import 反推 `requires`、补四件套骨架、在策略文件登记并保留注释，技能里给出的理由是"让登记模块比绕过规则更便宜"（`docs/architecture/architecture-governance.md:65`）。公共契约、归属或依赖方向的变更，要求先在 spec/contract 记录决策再实现（`architecture-governance/SKILL.md:21`）。跨模块或归属不清时，用 `pnpm architecture:context <module-id>` 生成受限阅读包：内联本模块 `contract.ts`、`CONTRACT.md` 与直接依赖的契约，附 owner/managed/requires/layers 和三条边界提醒，目的是"读完这份就够，不必读实现"（`scripts/architecture/context.mjs:51-58`, `:62-67`）。

ADR 与 policy 的关系是单向的：ADR 记录决策理由（状态/日期/关联规格 + Context/Decision），policy 记录可执行拓扑，代码里没有把 ADR 回写 policy 的机制。真正需要机器契约时才用 OpenAPI/JSON Schema（`docs/specs/release-platform/` 同时有 `release-platform.v1.openapi.yaml` 与 `release-candidate.v1.schema.json`），ADR 0004 用"关联规格"字段指向它。

### 6.2 约束测试

台账链是 `catalog（ID + 必须断言 + accepted/undefined）→ coverage matrix（ID + covered/failing/partial/missing + 自动化缩写）→ 缩写表（缩写 → spec 路径）→ spec 文件（it/test 声明）`。三个实例：

| 实例 | 规格侧 | 测试侧 | 谁在核对 |
| --- | --- | --- | --- |
| A01 首发创建会话 | catalog 写"首发创建 session、进入 running、用户消息可见"，状态 accepted | matrix 记 `covered` + `FS`；缩写表把 FS 指向 `conversation-session-first-send.test.ts`，该文件有 `describe/it`，it 名称与断言对应 | 审计脚本三联校验（缩写存在、文件存在、含 it/test、无 skip/only） |
| App 单测退役 | `docs/testing/unit-test-quality.md` 规定不再要求 `contract.test.ts`，行为改动改用 E2E/浏览器/可重复运行时场景 | `scripts/architecture/index.mjs:89` 的必需产物列表已不含该文件；回归测试是 `scripts/test/retired-app-unit-evidence.test.mjs` | 架构检查器 + 工程测试 + 台账审计里的 `inspectCoverageMatrices`（检查矩阵是否残留退役证据） |
| superpowers 兼容规格 | 规格列了 8 条验证要求（qualified alias 可加载、`Task` 别名可调度、hook matcher 互通等） | `apps/zcode-cli/packages/adapters/tests/skills.test.ts:291` 用插件根构造 fixture 验证 alias，`plugins.test.ts` 侧验证命令前缀 | **无机器绑定**，靠人工对照 |

前两个是真正的三方一致：规格条款 → 检查器代码 → 回归测试，任一环改错都会被别的环打回。第三个暴露了常见缺口：规格里的验收条目没有稳定 ID，就退化成只能人工对照的嘱咐。

## 7 演进治理、B 层与未确认

### 7.1 治理

问题台账是本仓 Markdown，一功能一目录、顺序编号，文件里用 `Status:` 行表达分诊状态，明确"不调用 GitHub/GitLab 接口"（`docs/agents/issue-tracker.md:3-9`）。已有 spec 可以直接当 issue，不复制第二份正文。实施计划在 `docs/plans/`，完成后进 `docs/plans/completed/`（目前 2 篇），或整体移入 `docs/archive/` 并在归档 README 的表格里写清"为什么归档、内容并入了哪份现行文档"；归档正文冻结在固定提交，读取要 `git show <commit>:<path>`，并明确"浅克隆缺对象时应报告证据不可用，不能据入口推定验证通过"（`docs/archive/remote-r3/README.md:28-30`）。指令维护自身也有验收表：改任务边界或读取条件后，用 6 类代表请求检查能否得到一致结论（`docs/agents/instruction-maintenance.md:33-45`），并在"实际效果观察"一节要求记录返工、漏验、人工纠正而不是只看文件长度。

### 7.2 B 层：规格以什么形式被喂进去

三层加一条旁路：

1. **常驻指令**：`AGENTS.md` 系文件由上下文适配器读取，作为 "project instructions" 注入。`~/.zcode/AGENTS.md` 是用户级，`AGENTS.md` 从 cwd 向上取离得最近的一层（到项目根为止），单文件上限 100 KiB 并标记截断；会话开始或压缩后重读，有增删则发增量公告。
2. **技能**：`.agents/skills/**` 是产品级工作区技能目录（`.zcode/skills` 优先，同层 `.agents/skills` 只作 fallback）。SKILL.md 的 frontmatter description 决定何时被选中，正文只在加载后才进上下文——这就是渐进披露。
3. **计划旁路**：plan mode 批准的计划写到 `.zcode/plans/plan-<sessionId>.md`，压缩后以 `plan_file_reference` 注入，并提示"若与当前工作相关且未完成就继续做"。
4. **superpowers**：SessionStart hook 把 `using-superpowers` 全文塞进上下文（用 `<EXTREMELY_IMPORTANT>` 包装），其余技能仍走 `Skill` 工具按需加载；插件本身已从内置 SEA 资源下线，改为按需安装。

### 7.3 强制 vs 嘱咐

| 类别 | 具体项 | 强制手段 |
| --- | --- | --- |
| 强制 | 架构策略（模块/层/依赖/规模/例外/基线） | `architecture:check` 进 pre-push，违规非零退出 |
| 强制 | 作废文档措辞 | `docs:stale-phrases:check` 进 pre-push |
| 强制（仅 `--apply` 转正事务） | 用例台账一致性、spec 存在且有 it/test、无 skip/only | 只在 `--apply` 转正事务内强制；不在 pre-push 链上；CI 收集前置为文档转述 |
| 强制 | 指令文件加载、技能发现、计划文件重注入 | 产品运行时代码，不依赖模型配合 |
| 嘱咐 | "先写 spec 再写代码"、"改行为先更新 spec" | 只有 AGENTS.md 与技能文本，模型可无视 |
| 嘱咐 | spec 放哪、叫什么名字 | skill 里的保存路径，无检查 |
| 嘱咐 | 验收条件、非目标、未采纳方案这些段落 | 无模板检查；13 篇 docs/specs 只有 1 篇写了非目标 |
| 嘱咐 | "设计批准前不写代码""结论必须有新鲜验证输出" | 纯技能文本，不阻断工具调用 |
| 嘱咐 | ADR、issue 台账、归档原因表 | 文档约定，无解析器 |

### 7.4 查不到/未确认

1. 本检出没有 `.github/` 也没有 `.gitlab/`，CI 配置不在开源快照里。凡"CI 跑什么"的证据都来自文档（`docs/architecture/architecture-governance.md:15-17,63-67` 提到 GitLab runner 变量与 `GIT_DEPTH`；`docs/testing/unit-test-quality.md:24` 提到 `.gitlab/ci/23-agent-crash-diagnostic.yml`），我没看到 yml 原文，因此"CI 是否强制跑台账审计"未确认。
2. `skills-lock.json` 的 3 个 sha256 由谁写、谁校验，仓库内查不到（grep 无命中）；只能确认它存在且格式是 source + sourceType + computedHash。
3. `architecture-policy.yaml` 行数口径不一致：read 工具报 2359 行，`Measure-Object -Line` 报 2331 行，我采用 read 工具口径；`global:`（1833）与 `exceptions:`（1846）的行号来自 `Select-String`，与 read 工具编号一致。
4. 我没有执行任何检查脚本（`architecture:check`、台账审计、stale phrase 均未跑），所有"强制"结论来自脚本代码与 pre-push 链路，不是我实测的通过/失败结果。
5. `docs/superpowers/plans/` 是否算"历史记录"而不该被 stale phrase 扫描：脚本只排除 `docs/plans/` 与 `docs/v4-refactor/`，`docs/superpowers/plans/` 仍在扫描范围内，这一点没有文档说明，属未确认。
