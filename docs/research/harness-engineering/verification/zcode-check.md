# ZCode 四篇研究文档 · 独立核验报告

核验人：独立验证代理（与文档作者不同人）。被验文件：`01-test-bench.md`、`02-quality-cicd.md`、`03-spec.md`、`04-observability.md`。
源码根：`D:\zcode-code\ZCode`（`main` @ fec97590，v3.18.2）。方式：只读源码与文档，未跑测试、审计或 CI；本轮所有行号均为实测。

## 0 总判定

- **结论：FAIL（修 2 个硬数字 + 5 处限定后可放行）**。18 条抽检：**PASS 16、FAIL 2、无法判定 0**。
- 四篇没有编造机制：CI 缺失这件事四篇都声明了"只能从文档转述"（01:223、02:224、03:222、04:4/236），台账事务、TTFT 派生公式、分桶、校准等核心事实与代码一致。
- 两处 FAIL 是同一组数字：`229` 在 02 被当成"模块条目数"、在 03 被当成"例外条数"，各错一半且互相矛盾（正确值为模块 137、例外 92；229 是全文件 `- id:` 总数）。
- 另有 3 处跨篇冲突（§2）、6 条摘要缺证据行（§3）；台账事务专项 3 条全部通过（§4）。
- 抽检外的 CI 类断言（01:75、02:83、03:212、04:191/193 等）本轮判"无法判定"（流水线定义不在检出），不占用 18 条名额；按任务前提，这属于正确降级，不记 FAIL。

## 1 证据抽检明细（18 行）

| # | 文档:行 | 断言 | 判定 | 核对事实 |
| --- | --- | --- | --- | --- |
| 03-1 | 03:48-49 | 顶层 `specs/` 只有 1 篇统一发行规格，含产品规则/边界/打包与 6 条验收 | PASS | `specs/zcode-unified-distribution.md` 实为 72 行；`:3` Product rules、`:12` Ownership、`:39` Packaging、`:48-55` 六条验收，逐一对应 |
| 03-2 | 03:55、03:152 | 例外段共 229 条，每条有 id/rule/paths/reason | **FAIL** | 例外 **92 条**（`architecture-policy.yaml:1846-2359`，id/rule/paths/reason 各 92 个，expires 0 条）。229 是全文 `- id:` 总数 = 137 个模块条目 + 92 条例外 |
| 03-3 | 03:6、03:145 | 策略被解释成 13 条可执行规则 | PASS | `rule-catalog.md:4-17` 恰 13 行规则（module-dependency…manifest-policy-mismatch）；实现 `scripts/architecture/index.mjs:118-292` |
| 03-4 | 03:66-67、03:161 | 作废措辞只登记 3 条，扫 docs/ 与 apps/zcode-cli/docs，排除 docs/plans 与 docs/v4-refactor，命中 exit 1 | PASS | `scripts/check-stale-doc-phrases.mjs`：`:12-25` 三条规则、`:9-10` 扫描根与排除前缀、`:51-54` exit 1 |
| 03-5 | 03:5 | docs/specs 18 文件/15 篇 md/顶层 13 篇；superpowers specs 118、plans 144；docs 根 289；adr 4；agents 3 | PASS | 全部实测一致（另：docs/plans 21 篇，含 completed 2 篇） |
| 03-6 | 03:97 | AGENTS.md 加载 `~/.zcode/AGENTS.md` + cwd 向上到项目根最近一层，单文件 100 KiB 截断 | PASS | `adapters/src/context/index.ts:26-27`（`100*1024`）、`:132-145`、`:236-258`、`:269` |
| 04-1 | 04:12、04:124 | `traceId = observationId 去连字符`，`rootId = traceId 前 16 位` | PASS | `packages/desktop/src/main/localTtftSpans.ts:12-13`（文档写 11-12，偏 1 行，见 §5-9） |
| 04-2 | 04:11、04:133-134 | 校准 `offset=(start+end-receivedAt-sentAt)/2`、`error=往返净值/2`，超 10ms 返回 undefined，60 秒过期 | PASS | `packages/shared/src/local-ttft/contract.ts:65-84`；常量 `:42-43`（10 / 60_000） |
| 04-3 | 04:10、04:127-128 | 15 个桶边界 1/5/10/20/50/100/200/500/1000/2000/5000/10000/30000/60000/300000 + +Inf | PASS | `contract.ts:11-13` 逐值一致 |
| 04-4 | 04:129-130、04:132 | 10 个 Histogram + 2 个 Counter；View 强制 EXPLICIT_BUCKET_HISTOGRAM 且基数上限 256；provider/model 最多 16 组 | PASS | `localTtftExporter.ts`：View `:63-78`（256 在 `:71`/`:76`）、instrument `:81-105`（createHistogram×10、createCounter×2）、16 组 `:123-133` |
| 04-5 | 04:146 | E2E 断言 explicitBounds 等于 15 个桶、总 count=1、高基数键不进标签 | PASS | `conversation-session-ttft-stages.test.ts:161`（count=1）、`:162-164`（15 桶）、`:165-169`（不含 command_id/session_id/trace_id/workspace_path） |
| 04-6 | 04:13、04:147、04:149 | Desktop 日志四级、落 `~/.zcode/v2/logs/YYYY-MM-DD.log`；CLI 落 `~/.zcode/cli/log` | PASS | `desktop/src/main/logger.ts:31`（四级）、`:98`（行格式）、`:142`（路径注释）、`:157`（renderer 同文件）；`adapters/src/logging/index.ts:203`、`:207`、`:252-253` |
| 01-1 | 01:11 | e2e 下 757 个 spec，其中 163 个在 manual-review/ 等人工验收 | PASS | 757 个 `*.test.ts/spec.ts`；163 个全部位于各场景 `manual-review/pending/`（分散在 48 个场景子目录，不是单个顶层目录） |
| 01-2 | 01:192 | 全仓库 `.snap` 文件 0 个 | PASS | 递归统计 0 |
| 01-3 | 01:189 | `docs/issues/` 下 131 个 Markdown | PASS | 131 |
| 02-1 | 02:9、02:156 | 策略登记 229 个模块条目，其中 122 个 `managed: true` | **FAIL** | 模块条目 **137** 个（`managed: true` 121、`managed: false` 16）；229 是全文 `- id:` 总数（137 模块 + 92 例外）；122 是全文件 `managed: true` 出现次数，多出的 1 处是 `architecture-policy.yaml:3` 的注释 |
| 02-2 | 02:159 | 规则共 13 类，逐条有含义与典型修法 | PASS | `rule-catalog.md:4-17` = 13 行 |
| 02-3 | 02:7、02:141-146 | oxlint `plugins: null`、`categories: {}`、全局只 `max-lines 800`、只开两条 React Hooks 规则、7 个文件逐路径降 warn | PASS | `.oxlintrc.json:3-6`、`:11-16`、`:21-33`（7 个路径，注释称 20 条存量诊断） |

> 抽检结论：两处 FAIL 均出自 `architecture-policy.yaml` 的计数口径；02 的"92 条例外"（02:159 对应文件 `:1846`）反而是对的，03 把它写成 229。两篇应统一为"137 模块 / 92 例外"。

## 2 跨篇矛盾与修正建议

### 2.1 CI 缺失口径：四篇一致，但 2 处漏了限定词（跨查项 1）

四篇都在章节里声明了"CI 配置不在检出、只能引文档"：01 §7.1、02 §7.1、03 §7.4、04 开头提示 + §7.1。**没有一篇把"文档说 CI 会跑 X"整体升级成"CI 确实跑 X"。** 但有 2 处局部越界：

- `01:210` 写"这张表全部来自 `package.json:34` 与 `.husky/pre-push`，是真正的门禁"，可表里"MR 改动 spec 的 Windows E2E"来自 `docs/testing/conversation-session-automatic-e2e-ci.md`（01:207），"husky 安装"来自 `package.json:20`。这句来源声明与表内容不符，也与同一篇摘要 `01:14`"B 层真正的强制只有 pre-push 一条链"自相矛盾。
- `03:212` 的"强制 | 用例台账一致性 | 转正事务内审计 + **CI 收集前置**"没标"文档转述"。建议改"转正事务内强制；CI 侧按文档描述作为收集前置，未核到流水线定义"。

### 2.2 测试范围：三处不矛盾（跨查项 2）

01 说 App 业务单测 2026-10-26 退役、保留 CLI/CUA/桌面 E2E/浏览器与设备验收/工程测试（01:7、01:84-85）；03 说的是 E2E 用例台账（catalog + matrix + audit，03:8、03:68-71）；02 说 pre-push 只跑 `test:engineering:affected --scope push`（02:11、02:130，`package.json:34` 实测一致）。三者描述的是**三类不同的测试**，互不替代，也互不否定。01:7 的"根目录不再提供 `pnpm test`"实测成立（`package.json` 无 `test` 脚本）。建议 03 补一句"台账审计只管 E2E case 覆盖，不替代单测门禁"，避免读者把台账当成唯一测试入口。

### 2.3 规格强度：层级没写清，04 与 01/02 冲突（跨查项 3）

正确的强度层级应为三层，四篇只在局部写对：

1. **架构策略 = 阻断级强制**：`architecture:check --changed` 在 pre-push 里，非零退出直接拒推（01:14、02:11、03:210 一致，`package.json:34` 实测）。
2. **指标结构 = 条件强制**：桶边界/标签由 E2E 用例断言（04:146），但 E2E 要显式触发，CI job `allow_failure`（01:75、01:210），不阻断合并。
3. **文档规格 = 仅 3 条作废措辞强校验**，其余靠人复核（03:7、03:161；02:133 一致）。

冲突点在 `04:215`："第 4 条里的 E2E 断言是 CI 跑的（**用例存在即强制**）"。用例存在不等于强制跑，且 04 自己在 §7.1 承认"CI 仅文档转述"，这句把三层揉成了一层。`03:212` 把台账审计直接标"强制"也偏强：03:40 自述审计"不在 pre-push 链上，必须由显式 audit 命令触发"，真正强制的只有 `--apply` 转正事务（见 §4）。

### 2.4 版本与文件数：引用正确，统计口径未声明（跨查项 4）

- `specs/` 1 篇 vs `docs/specs/` 18 篇：02 引同一文件的行号（02:114 的 `:41`；02:177 的 `:48-64`）与 03 引的（03:48-50 的 `:3`/`:12`/`:39`/`:48`/`:57-64`）都落在 72 行文件内，无冲突。
- 757 / 163 是**文件数**，且含 `.skip`：757 个 spec 里 18 个文件含 `.skip`，163 个 manual-review 里 7 个；正式集合（非 manual-review）为 594 个。01 没写口径，01:227 只承认"只统计了文件数"，建议补注。
- `01:177` 的"catalog 4637 行 / matrix 5470 行"是非空行数：文件总行为 6032 / 6996。建议标注"非空行"，否则读者按总行数复算会对不上。

### 2.5 其他交叉事实（同轮顺带核对，均无冲突）

- 02 的"策略 2359 行"（02:9）与 read 工具口径一致（`Get-Content` 计 2359 行；`Measure-Object -Line` 计 2331 行，两者差在空行），03 §7.4-3 已主动说明该口径差异，属于可接受的披露。
- 02 的"92 条例外"（02:159）正确；03 的 229 是唯一错处，不要反过来改 02。
- 01 的 131 个 issue 文件、`.snap` 0 个、757/163 两个数，本轮全部复算一致。
- 04 的"10 个 skill 目录、6 个 `disable-model-invocation: true`"（04:94）数量正确，仅其中 1 个目录名写错（见 §5-7）。
- 版本口径一致：根 `package.json` 3.18.2（与 02:106 一致）、CLI 独立 0.17.1 且 `.release-it.json` 关掉 git/npm/github/gitlab（02:173 对应文件 `:3-5` 实测一致）。

## 3 摘要层无证据支撑的条目

原则：这些条目**事实经本轮核对成立**，只是在该篇证据表里找不到对应行（证据表是读者核验的入口，应补行）。

- **01**：摘要 1 的后半"根目录也不再提供 `pnpm test`"（01:7，事实成立，证据表无行）；摘要 5 的"757 spec / 163 manual-review"（01:11，无行，只在 §7.5 提过统计动作）；摘要 6 的"真正能离线打开的 HTML 只有覆盖率报告"（01:12，无行）；摘要 8 的"没有任何 post-edit / post-task hook"（01:14，无行，只能从 `.husky` 只有 pre-push 一个文件反推）。
- **02**：摘要 3 的"`architecture-policy.yaml` 2359 行"（02:9，行数实测 2359，但证据表无行，且同条 229/122 计数错误）；摘要 2 引用的 `docs/testing/react-hooks-lint.md:18-19` 原句（02:8，证据表只列了 7 个文件路径，未列该句）。
- **03**：摘要 1 的六处规格计数（03:5，实测全对，证据表只有 `specs/` 1 篇这一行）；摘要 7 的"`docs/plans/completed/` 只有 2 篇"（03:11，实测 2，无行）；摘要 8 的 289/118/144（03:12，无行，与摘要 1 重复计）。
- **04**：摘要 1 的三条 `service.name`（04:8，仅 `zcode-local-ttft` 能在 `localTtftExporter.ts:39` 核到，另两个只在文档里）；摘要 6 的 Desktop 日志路径 `~/.zcode/v2/logs/YYYY-MM-DD.log`（04:13，证据 34 只写了四级与行格式，未列路径；路径在 `logger.ts:142` 的注释里，可核）。

> 没有发现凭空编造的摘要条目；问题是"结论有、证据表缺行"。

## 4 台账机制专项核对（e2e-case-lifecycle 事务式转正）

### 4.1 事务边界在哪（PASS）

`--apply` 分支把 **5 个路径**交给 `runPromotionAuditTransaction`（`packages/desktop/scripts/promote-conversation-e2e.mjs:183-213`）：pending spec、formal spec、provider fixture、case manifest、coverage matrix。事务定义在 `packages/desktop/scripts/lib/e2e-promotion-audit-transaction.mjs:58-71`：先在**任何写入之前**对 5 个路径做内存快照（内容 + mode + 是否存在，`:85-100`），再执行写入（rename spec → 改 import → 补 fixture/manifest → 替换 matrix 路径），最后在"暂定正式态"上跑审计；只有 `audit.exitCode === 0` 才 `committed: true`。

### 4.2 回滚哪些文件（PASS）

`restoreFileSnapshots`（`transaction.mjs:102-111`）逐路径恢复：快照里原来不存在的 `rm`，原来存在的写回内容并 `chmod` 还原权限。因此回滚范围就是那 5 个文件：pending spec 复原、formal spec 删除、fixture/manifest/matrix 复原。它不碰仓库其他改动（没有 `git checkout`），也不清理新建的空目录（`mkdirSync` 的副作用不回滚）——这属于可接受的边界，文档没写但影响极小。01:76、03:40、04:96 三处"回滚 spec/fixture/manifest/矩阵"的描述与代码一致。

### 4.3 审计失败的具体判据（PASS，但有一处文档没写）

- 审计命令是 `node scripts/audit-conversation-session-case-coverage.mjs --check`（`transaction.mjs:30`），与 `package.json:25` 的 `pnpm audit:conversation-session-coverage` 等价（同一脚本同一参数）。
- 退出码规则：`check && errors.length > 0 ? 1 : 0`（`scripts/lib/conversation-session-formal-admission-audit.mjs:31-33`）；promotion 侧 `audit.exitCode !== 0` 即回滚并 `committed: false`（`transaction.mjs:64-71`），主进程把错误写进 `errors` 后 `process.exit(1)`（`promote-conversation-e2e.mjs:215-219`、`:33`）。
- 什么算 error：ID 集合不一致、covered/failing/partial 无自动化、缩写查不到、spec 文件不存在、spec 无 `it/test`、spec 含 skip/only 等（audit 脚本 `:2089-2102`、`:2132-2181`，逐一实测对应）。执行错误（spawn 失败、写入抛错）同样回滚并 exit 1（`transaction.mjs:72-82`）。
- **文档没写的判据**：退出码只看 `summary.errors` 是否为空，代码里没有"只拦新增错误"的分支。也就是说既有审计错误同样会挡住转正（没有 baseline 豁免）。四篇都没提这一点，建议在 03 的台账一节补一句。

### 4.4 三篇文档的说法与代码对照

| 文档 | 原句 | 与代码对照 |
| --- | --- | --- |
| 01:76 | "写文件按一次事务处理，audit 不通过就回滚 spec、fixture、manifest 和覆盖矩阵，然后非零退出" | 一致：5 个路径快照 + 回滚 + exit 1；可补"审计执行错误也回滚" |
| 03:40 | "`--apply` 时把 spec、fixture、manifest、matrix 的写入当成一次文件系统事务，跑审计，不通过就整笔回滚并非零退出（SKILL.md:80-87）" | 一致；SKILL.md:82-87 原文与实现吻合 |
| 04:96 | "不是靠 agent 自觉，而是靠事务 + 审计脚本" | 一致；但审计只覆盖这 5 个文件，不覆盖 E2E 用例本身的断言质量（断言是否真能失败没有被检查），04 这句略有拔高 |

> 专项结论：**3 条独立核对全部 PASS**。这套机制确实是 ZCode 最硬的闭环：写入即快照、审计不过即还原、失败必非零退出，且回滚实现（`restoreFileSnapshots`）比技能文本描述得更细（连文件 mode 都还原）。

## 5 必改清单

1. `03:55`、`03:152`：**229 → 92**（例外条数）；附注"229 是全文 `- id:` 数 = 137 模块 + 92 例外"。字段实测 id/rule/paths/reason 各 92，`expires` 当前 0 条。
2. `02:9`、`02:156`：**"229 个模块条目、122 个 managed" → "137 个模块条目（121 managed: true、16 false）"**；122 是把 `:3` 注释里的 `managed: true` 也数进去的全文件出现次数。
3. `02:215`："一条 max-lines 规则配 92 条逐项登记" → 92 是**架构例外总数**；lint 的 max-lines 例外在 `.oxlintrc.json:121-163`（26 个文件条目），两者不要混用。
4. `01:210`：删掉"这张表全部来自 `package.json:34` 与 `.husky/pre-push`"——MR E2E 行来自文档、husky 安装行来自 `package.json:20`；此句与 `01:14` 自相矛盾。
5. `03:212`：台账那条"强制"限定为"仅 `--apply` 转正事务内强制；平时靠人显式跑"（与其 `03:40` 自述对齐），"CI 收集前置"标注"文档转述"。
6. `04:215`："用例存在即强制" → "用例存在；只在显式跑 E2E 时生效，CI job `allow_failure` 不阻断合并"。
7. `04:94`：skill 名单里的 `vercel-react-best-practices` 实际目录是 `.agents/skills/react-best-practices`（6 个 `disable-model-invocation: true` 目录之一）。
8. 口径补注：`01:177` 的 4637/5470 标"非空行"（总行 6032/6996）；`01:11` 标"文件数，含 18/7 个含 `.skip` 的文件，正式集合 594"。
9. `04:124` 行号：`localTtftSpans.ts:11-12` → `:12-13`（traceId 在 12 行、rootId 在 13 行），属偏 1 行的引用误差。
