# 第 0 批门禁 · 独立收口审计 A（完成度）

> 审计代理：closeout-a（未参与本批实现与前三轮审查；本报告只认实测）。
> 对象：`D:\dsc\.worktrees\batch0` 分支 `feat/batch0-gates`（HEAD `77078ecf`，merge-base `28d651a1`；`dev` 已前进到 `dd80c2b1`）。
> 依据：`05-acceptance.md` §0/§1/§2/§3/§6/§7、`01-test-bench.md` §3、`02-quality-cicd.md` §Q2/§Q3/§Q9、`03-spec.md` §3、`README.md` §2 共享契约。
> 纪律：未 commit / checkout / stash / reset / merge；未改仓库任何源码、脚本、配置；反向夹具全部在 `%TEMP%` 建、跑完删除；不联网、未碰 `~/.dsc`。
> 时间：2026-11-18 14:33–15:05（Asia/Hong_Kong），Node v24.19.0 / win32。

## 0 结论摘要

| 判定 | 数量 | 内容 |
| --- | --- | --- |
| DoD 40 格（8 条 × 5 项） | **35 PASS / 5 PARTIAL / 0 FAIL** | 5 个 PARTIAL 全部是第 7 条（全量回归）的同一份共享证据 |
| 补充项（回退开关/参数/契约） | **8 PASS / 2 PARTIAL / 1 FAIL** | FAIL：`probe-inventory` 的 `--json` 跳过态 |
| 五项 L0/L1 | **PASS** | 5/5 自测退 0，5/5 单命令退 0，`--json` 全部可 `JSON.parse` |
| 五项 L2 | **无法按字面执行** | `gate-run.mjs` 属 X2（第 3 批）未落地；以 `gate.json` 登记 + workflow 接线为替代 |
| 推门耗时增量 | **3.611 s ≤ 60 s** | 五项相加；实际推门阻塞三条约 2.83 s |
| 产品代码改动 | **0 行** | 四个提交不含 `src/**`；五项只用 `node:*` 内置模块，不需要 build |

**结论：当前状态不可以直接合并。** 硬伤 1 处（`probe-inventory` 回退态破坏 `--json` 契约，同时记录里的「五项 --json 跳过态均可 parse」为假声明）；证据缺口 1 处（DoD 第 7 条只跑了 `check:core`，界/P0 探针未跑）。修掉这 2 项后可以合并；另有 3 项需 lead 拍板（L2 替代证据、artifacts 交付物随 T2/X2 豁免、`check:dsh` 夜跑未接线）与 5 项记录/文档小错建议同批修。详见 §7。

---

## 1 PASS/FAIL/PARTIAL 总表（DoD 八条 × 五项）

行=DoD 条件，列=第 0 批五项。证据中「实测」均为本次独立复跑。

| # | DoD 条件 | T1 `probe-inventory` | Q2 `law` | Q3 `ci-coverage` | Q9 `version-check` | S3 `docs-check` |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | 脚本/配置落地，路径与分册一致 | **PASS** `scripts/probe-inventory-check.mjs`(463)+`-test`(99)+`probe-manual.json` | **PASS** `scripts/law-check.mjs`(336)+`law/{mask,rules×3,manual-confirm}`+`law-test`(251) | **PASS** `scripts/gate.json`(163)+`gate-manual.json`+`ci-coverage-check.mjs`(373)+`-test` | **PASS** `scripts/version-sites.json`(11)+`version-check.mjs`(213)+`-test` | **PASS** `scripts/docs-check.mjs`(396)+`docs-check-baseline.json`+`-test` |
| 2 | 一条命令能跑且 `--json` 可 parse | **PASS** 退 0，keys `version,runId,root,total,classes,platforms,unclassified,staleEntries,subdirWarn` | **PASS** 退 0，keys `version,ok,exitCode,root,base,rules,summary` | **PASS** 退 0，keys `version,ok,root,gates,ledger,checkScripts,errors,warnings` | **PASS** `--tag v0.9.1` 退 0，keys `ok,tag,tagSource,expected,sites,mismatches` | **PASS** 退 0，keys `version,stats,violations` |
| 3 | 反向用例能红（本次独立设计，未抄记录） | **PASS** B∩F 重复登记→1 | **PASS** `export * from 'ink'`→1；desktop `protocol.invoke('not.exist')`→1 | **PASS** 台账 reason 空→1；`gate.json` 契约外字段→2 | **PASS** glob 包组内单包 9.9.8→1 | **PASS** `AGENTS.md` 写不存在路径→1 |
| 4 | 自测存在且被 `check-core` 自动发现 | **PASS** 5 断言 / 747 ms | **PASS** 8 断言 / 13.3 s | **PASS** 9 断言 / 1.65 s | **PASS** 10 断言 / 1.55 s | **PASS** 8 断言 / 1.51 s |
| 5 | 已挂执行位置（给文件:行号） | **PASS** `package.json:44`、`gate.json:136-141`、`verify.yml:111-112` | **PASS** `package.json:45`、`gate.json:124-129`、`verify.yml:96-99`+`fetch-depth:0`@71 | **PASS** `package.json:46`、`gate.json:130-135`、`verify.yml:103-104` | **PASS** `package.json:47`、`gate.json:156-161`（manual）、`release.yml:41-42` | **PASS** `package.json:48`、`gate.json:142-148`（informational）、`verify.yml:115-117` |
| 6 | 文档同批更新 | **PASS** `docs/development.md:678`、分册 01 §3 修订块 | **PASS** `docs/development.md:676`、分册 02 §Q2 修订块 | **PASS** `docs/development.md:677`、分册 02 §Q3 修订块 | **PASS** `docs/development.md:680`、`AGENTS.md:8`、分册 02 §Q9 修订块 | **PASS** `docs/development.md:679`、`AGENTS.md:41`、`docs/gates-playbook.md`、分册 03 §3 修订块 |
| 7 | 不影响现有探针（失败集合与基线一致） | **PARTIAL（五项共享）** 独立跑 `check-core` 16/16 退 0（基线 11+新 5）；ui/ui-e2e/p0 未重跑（记录自认「没跑」），只核了清单：ui 49/49、p0 19/19 与基线一致 | 同左 | 同左 | 同左 | 同左 |
| 8 | 退出码只有 0/1/2 | **PASS** `process.exit(0/1/2)` 三处 | **PASS** 只有 `exitCode` 0/1/2 | **PASS** `process.exit(0/1/2)` 四处 | **PASS** `process.exit(0/1/2)` 三处 | **PASS** `exitCode = main()` 0/1/2 |

补充项（任务清单第 2 条）：

| 补充项 | 判定 | 实测证据 |
| --- | --- | --- |
| 回退开关 `NUMA_GATE_DISABLE` 五个名 | **PARTIAL（4 PASS / 1 FAIL）** | `law-check`/`ci-coverage`/`version-check`/`docs-check`：退 0、有跳过行、`--json` 可 parse 且带跳过标记；**`probe-inventory`：`--json` 时把「已按…跳过」写进 stdout，`JSON.parse` 直接失败，且 JSON 无 skipped 字段**（详见 §5-1） |
| `--matrix` | **PASS** | `--matrix --json` → 24 格、`gap` 24 格（T4 占位，属批次划分内） |
| `--stats` | **PASS** | 215 处 = 204 字面量 + 11 动态 + 0 归不出；接收者 channel 126 / native 44 / protocol 12 / ipcRenderer 17 / client 3 / getHostNative() 2 |
| `--remind` | **PASS** | `{"remind":{"p0Probes":19}}`，与 `check:p0 --list` 的 19 条一致 |
| `--tag` | **PASS** | `--tag v0.9.1` 退 0；`--tag 0.9.1`（无 v）退 0；无 tag 本地退 1 是真实发现（`git describe` = v0.8.1） |
| `--rule` | **PASS（单值）** | `--rule code-path` / `link` 均可跑；但**不可叠加**（`--rule a --rule b` 只保留后者），与 `03-spec.md:168`「`--rule` 是可叠加的」不符（S4 才需要，非本批阻塞） |
| `docs-check` 的 `maxEntries` 只减不增 | **PASS** | 真实文件 `entries=31 = maxEntries=31`；夹具 `entries=2 > maxEntries=1` → 退 1；缺 `maxEntries` → 退 2 |
| `law` 规则自动发现 | **PASS** | 临时复制 `law-check.mjs`+`law/` 后**只新增一个规则文件** `rules/zz-audit.mjs`，不指定 `--rule` 时 rules 变为 `core-ui,loop-owner,whitelist,zz-audit-rule`；指定 `--rule zz-audit-rule` 退 1 |
| `gate.json` 字段合法性 | **PASS** | 真实 26 条门禁（push 12 / nightly 10 / manual 4，informational 2）全过白名单校验；夹具塞 `owner` 字段 → 退 2 并点名「§2.2 只许 cmd/timeoutMs/stage/needs/informational/platforms」 |
| `docs/development.md` 声称的 5 条新命令 | **PASS（文案小错）** | `pnpm run law`/`ci-coverage`/`probe-inventory`/`docs-check`/`node scripts/version-check.mjs --tag 0.9.1` 全部退 0；但 `:675` 标题写「新增的四条」却列了 5 条 |
| `package.json` 新增 6 个入口指向存在文件 | **PASS** | `check:p0-list`→`check-p0.mjs`、其余 5 条→对应脚本，6/6 存在 |
| TODO/FIXME/未实现扫描 | **PASS** | 五个脚本 + 7 个配置文件 0 处真未完成标记；`probe-inventory-check.mjs:295` 的「T4 占位」是按设计留的 24 格矩阵占位 |
| 报告产物 `artifacts/<runId>/` | **FAIL（未产出）** | `Test-Path artifacts` = False；五项脚本只打印 `--json`，不落盘。该项依赖 T2/X2，属设计分批未闭合（见 §7） |
| 交付物「变更说明」 | **PARTIAL** | 分支无 upstream、无 PR；等价内容在 4 条提交正文（做了什么/为什么/验证）与 `verification/batch0/README.md` §2/§5，但「PR 描述」这一交付形态不存在 |

---

## 2 未完成项清单（文件:行号 + 为什么算没做完）

| # | 位置 | 问题 | 为什么算没做完 | 严重度 |
| --- | --- | --- | --- | --- |
| 1 | `scripts/probe-inventory-check.mjs:58-65` | 命中 `NUMA_GATE_DISABLE` 时在**参数解析之前**直接 `stdout` 打印跳过行并 `exit 0` | 违反 `01-test-bench.md:56`「`--json` 时 stdout 只有 JSON」与 `05-acceptance.md:84`「跳过要记 skipped」；`NUMA_GATE_DISABLE=probe-inventory node scripts/probe-inventory-check.mjs --json` 的 stdout 为中文提示，`JSON.parse` 抛 `Unexpected token '已'`。记录 `verification/batch0/README.md:90` 明确声称五项跳过态均可 parse——与实测矛盾 | **必改（阻塞）** |
| 2 | `docs/verification` 之外：全量回归只跑 core | DoD 第 7 条要求「全量跑一遍，失败集合与改动前相同」 | 记录与基线文件 `docs/baseline/probe-baseline-20261118.json` 的 `failures.note` 自认「未跑 check:ui / check:ui:e2e / check:p0」；我独立重跑 core 为 16/16、失败集合空，但界/P0 部分无证据（清单未变：ui 49、p0 19） | **必补证据（阻塞或书面豁免）** |
| 3 | `scripts/gate.json:156-160` | `version` 门禁 `cmd` 是 `pnpm run version-check`，**不带 `--tag`** | 该命令在本机无 tag 时退 1（`git describe`=v0.8.1）；将来 X2 的 `gate-run version` 会把「环境没 tag」当回归红。R3 `r3-q9-s3.md:77` 已提（F6），记录未处置、文档未写运行前提 | 需处理或写明前提 |
| 4 | `docs/development.md:664、:667、:675` | 探针条数仍旧（check:ui 42 / check:core 7），实际 49 / 16；`:675`「新增的四条」列 5 条 | DoD 第 6 条要求验证面同批更新；本批新增 5 条 core 探针后 `:667` 更失真。属文档面未完成（非门禁逻辑） | 建议同批修 |
| 5 | `scripts/law-check.mjs:140-152` | 显式 `--base`/`NUMA_LAW_BASE` 非法时**静默回退** `dev`/`origin/dev` | `02-quality-cicd.md:58` 接口约定「base 不存在」退 2；实测 `--base not-a-real-rev --json` → `exitCode=0, base=dev`。在 push 到 dev 的事件里若 CI 传错 base，会拿到 `dev...HEAD`=0 改动而假绿（铁律 3 失效）。记录 `r2-q2.md:29` 声称「base 不存在→退 2」只在所有候选都不存在时成立 | 建议同批修（fail-closed） |
| 6 | `docs/gates-playbook.md:40` | 写「加门禁三处同批改（package.json、gate.json、verify.yml）」 | `version-check` 的实际接线在 `release.yml:41-42`，不在 `verify.yml`；照手册加「发布前」类门禁会找错落点 | 小错，建议修 |
| 7 | `docs/development.md` / `verification/batch0/README.md:18` / 设计 `README.md:25` | 文档数字停留在旧状态：`docs-check` 现扫 **29 篇 / 1058 处 / 34 条命中基线**，文档写「28 篇」「115 条处置到 0」 | DoD 第 6 条「文档与代码同源」（`05-acceptance.md:65`）；第 4 次提交新增 `docs/gates-playbook.md` 后计数没回填 | 小错，建议修 |
| 8 | `05-acceptance.md:30`（L2）对应实现缺口 | 五项 L2 要求的 `gate-run.mjs <name>` 不存在（X2 属第 3 批） | 批次闸门「五项 L0–L2 全绿」按字面不可执行；只能用「`gate.json` 登记 + workflow 静态接线」替代。`r3-q9-s3.md:111` 也承认没跑过 `gate-run` | 需 lead 拍板替代判据 |
| 9 | `05-acceptance.md:93`（报告产物） | 无 `artifacts/<runId>/report.json` | 交付物清单要求，但生产者 T2/X2 均不在本批；本批没有任何脚本落盘 | 需 lead 拍板随 T2/X2 豁免 |
| 10 | `.github/workflows/verify.yml`（全文无 `check:dsh`） | Q3 设计流程要求夜跑 plugin job 跑 `check:plugin`+`check:dsh`（`02-quality-cicd.md:125`） | 实际 `check:dsh` 在任何 workflow 都没跑过，只能登记 `manual`（`gate-manual.json` 的 `check:dsh` 条目自认）。记录 §5 自认「第 2 批待补」，但 `05-acceptance.md:49-51` 的批次表没有给 `check:dsh` 排任何一期 | 设计承诺未闭环（需明确排期或豁免） |
| 11 | `05-acceptance.md:96`（变更说明） | 无 PR（分支无 upstream） | 「PR 描述」这一交付形态缺失；内容等价物在提交正文 + 记录 README | 记录形态缺口 |

---

## 3 我独立做的反向用例证据

全部夹具建在 `%TEMP%\numa-audit-a-rev\*`，脚本 `%TEMP%\numa-audit-a\reverse.mjs` 跑完自动 `rmSync`；**未修改仓库任何文件**（`git status --porcelain` 结束时为空）。13/13 符合预期，脚本整体退出码 0。

| # | 破坏方式（独立设计，非记录里的） | 命令 | 期望 | 实测 | 关键输出 |
| --- | --- | --- | --- | --- | --- |
| 1 | 把真实 P0 探针 `ui-boot-services-check.mjs` **重复登记**进临时 `--manual` 表（B∩F） | `node scripts/probe-inventory-check.mjs --manual=<tmp>` | 1 | **1** | `! 重复登记（B 与 F 同时命中…）：ui-boot-services-check.mjs` |
| 2 | 登记表 `reason` 写成空白 | 同上（manual 换文件） | 2 | **2** | `登记表第 1 条（x.mjs）缺 reason；理由必须具体到用途出处` |
| 3 | 临时 git 根 `src/core/bad.ts` 写 `export * from 'ink'`（另一种静态写法，非记录里的 `import 'react'`） | `node scripts/law-check.mjs --root <tmp> --rule core-ui` | 1 | **1** | `src/core/bad.ts:1  export from "ink"：src/core 不许依赖界面层` |
| 4 | 临时根 `desktop/electron/main/index.ts` 写 `protocol.invoke('not.exist')`（桌面侧，非记录里的 ui 侧） | `node scripts/law-check.mjs --root <tmp> --rule whitelist` | 1 | **1** | `desktop/electron/main/index.ts:1  protocol.invoke('not.exist')：协议没这个方法` |
| 5 | 临时 git 仓库两次提交间改 `src/packages/session-core/loop.ts` | `node scripts/law-check.mjs --root <tmp> --base <sha> --rule loop-owner --json` | 按设计 warn、退 0 | **0（warn）** | `status=warn hits=1`（设计 `loop-owner.mjs:8-9` 明写两周宽限） |
| 6 | ci-coverage 正向对照：临时假仓库 2 门禁 + 台账全绿 | `node scripts/ci-coverage-check.mjs --root <tmp>` | 0 | **0** | `通过：所有 check:* 都有归属…` |
| 7 | `gate.json` 某门禁塞契约外字段 `owner` | 同上 | 2 | **2** | `门禁 style 多了契约外字段「owner」（§2.2 只许 …）` |
| 8 | `gate-manual.json` 台账 `reason` 置空 | 同上 | 1 | **1** | `台账「check:manual」的 reason 为空（登记了没理由）` |
| 9 | version 夹具里 **glob 包组内的 beta 包**落后（非记录里的 desktop 站） | `node scripts/version-check.mjs --root <tmp> --tag v9.9.9` | 1 | **1** | 四站对照表点名 `beta`，期望 9.9.9 |
| 10 | glob 目录不存在（展开 0） | 同上（夹具无 `src/packages`） | 2 | **2** | `✗ glob 展开为 0：src/packages/*/package.json——…不许当「没有包要查」` |
| 11 | 临时根 **`AGENTS.md`**（非记录里的 `docs/development.md`）写 `src/core/nope.ts` | `node scripts/docs-check.mjs --root <tmp> --rule code-path` | 1 | **1** | `AGENTS.md:3  [code-path] "src/core/nope.ts" — 文件不存在` |
| 12 | 行级 `<!-- docs-check:external: src/foo/ -->` 的**下一行**再写 `src/bar/nope.ts` | 同上 | 1（豁免不得跨行） | **1** | `docs/x.md:5  [code-path] "src/bar/nope.ts" — 文件不存在` |
| 13 | 基线 `entries=2` 而 `maxEntries=1`（只许缩减的反向） | `node scripts/docs-check.mjs --root <tmp> --rule code-path` | 1 | **1** | `基线只许缩减：删条目后先把 maxEntries 调小（entries=2 > maxEntries=1）` |

另：`NUMA_GATE_DISABLE` 五项实测（`--json` 下）：

```
probe-inventory  退 0  stdout=「已按 NUMA_GATE_DISABLE 跳过 probe-inventory」  JSON.parse 失败
law              退 0  JSON 可 parse，rules[*].status=skipped
ci-coverage      退 0  JSON 可 parse，skipped=true, gate, reason, message（提示走 stderr）
version-check    退 0  JSON 可 parse，skipped=true
docs-check       退 0  JSON 可 parse，skipped="docs-check"（提示走 stderr）
```

---

## 4 「记录说完成、我实测没完成」的不一致清单

| # | 记录位置 | 记录说法 | 实测 | 判定 |
| --- | --- | --- | --- | --- |
| 1 | `verification/batch0/README.md:90` | 「五项**全部实现**…`--json` 跳过态 stdout 仍是纯 JSON（`skipped` 字段），提示走 stderr」 | 五项里 `probe-inventory` 的跳过态 stdout 是中文提示、JSON 解析失败、无 skipped 字段；其余四项符合 | **记录假声明**（代码缺陷） |
| 2 | `r2-q2.md:29` | loop-owner「base 不存在 → 退 2 且提示 `fetch-depth: 0`」 | 在真实仓库（`dev` 存在）里 `--base not-a-real-rev` → `exitCode=0, base=dev`；只有 `dev`/`origin/dev` 都不存在时才退 2（临时无分支仓库实测退 2） | **记录不准确**（实现静默回退） |
| 3 | `verification/batch0/README.md:18,25`、设计 `README.md:25` | docs-check「28 篇」「115 条存量违规处置到 0」 | 实跑「扫描 29 篇、检查 1058 处、冻结 34 条、过期 0 条」；第 4 个提交新增 `docs/gates-playbook.md` 后未回填 | **记录/文档数字过期** |
| 4 | `verification/batch0/README.md:18` 作者自述与 tester.md:171-172 | tester 判 docs-check/version-check 无回退开关（FAIL） | 现已实现：两者 `--json` 跳过态均可 parse、退 0、有跳过行（version-check 命中 `version-check`，非门禁名 `version`） | **旧记录已过期**（代码已修，记录未回填 tester 之后的状态说明） |
| 5 | `verification/batch0/README.md:66` | 「`check-core` 16/16 通过（合计 82.5 s）」 | 我跑 16/16、90.1 s（同机不同负载）；判据是失败集合，不是耗时，属测量方差 | **非矛盾，仅记录波动** |
| 6 | `r3-q9-s3.md:77`（F6） | 建议给 `gate.json` 的 version 门禁写明运行前提（无 tag 会红） | 现状 `gate.json:156-160` 仍未带 `--tag`，README/手册均未写「只在打好 tag 的 main 上跑」 | **建议未闭环**（低危） |
| 7 | 记录整体（`README.md` §2.3 / 基线 `failures.note`） | 「失败集合一致」 | 只覆盖 `check:core`；ui/ui-e2e/p0 未跑（记录自认） | **DoD 第 7 条证据不完整** |

---

## 5 未做项与批次归属（对照设计分批）

以下均**确认没做**（检查方式：文件不存在 / package.json 无入口 / workflow 无引用 / `RULES` 常量只 2 条）。

| 项 | 确认没做 | 设计归属 | 是否属第 0 批 |
| --- | --- | --- | --- |
| T2 并发池与耗时台账 | `_check-runner.mjs` 未改（4 个提交无此文件） | 第 1 批（`05-acceptance.md:49`） | 否 |
| T4 能力矩阵 | `--matrix` 只有 24 格 `gap:` 占位，无语义 | 第 3 批（`:51`） | 否（占位属 T1 接口） |
| T5 性能基线 / T7 覆盖率 / T8 请求快照 | 无脚本、无入口 | T5 第 2 批、T7/T8 第 3 批（`:50-51`） | 否 |
| Q1 lint | 无 `lint` 入口、无 oxlint 配置 | 第 1 批（`:49`、`02:339`） | 否 |
| Q4 Windows CI / Q5 安装器冒烟 / Q6 校验和 | 无 `verify-windows.yml`、无 `installer-smoke`/`sha256sums` 入口 | 第 2 批（`:50`） | 否 |
| Q7 更新与回滚 | 无实现 | 第 3 批（`:51`） | 否 |
| Q8 依赖安全 | 无 `audit` 入口/配置 | 第 1 批（`02:339`） | 否 |
| O1–O6 | 4 个提交无 `src/**` 变更，日志字段/关联/看板均未动 | O4 第 1 批；O1/O5 第 2 批；O2/O3/O6 第 3 批（`:49-51`） | 否 |
| S1 白名单校验 | S1 的**主体目标**（界面/桌面调用点对白名单）已由 Q2 `whitelist` 规则提前覆盖；S1 特有项未做：`--strict-dynamic`、独立 `law/rules/whitelist.mjs` CLI、`NATIVE_OPS` 双白名单、`allow-dynamic.json`、`unknown-receiver` 判红、豁免注释 | 第 1 批（`03-spec.md:226`） | 否（记录「没做 S1」说法偏保守，实际主目标已覆盖） |
| S2 规格台账 / S4 AGENTS 预算 | 无实现；`docs-check` 的 `RULES` 只有 `code-path`/`link` | 第 3 批（`:51`） | 否 |
| X1 变更影响分析 / X2 `gate-run.mjs` | 无 `gate-run.mjs`、无 `--affected` | 第 3 批（`:51`、`02:339`） | 否 |
| `docs-check` 规则 3（术语）/规则 4（AGENTS 预算） | `RULES = ['code-path','link']`；`--rule term`/`agents-budget` 退 2 | S3 第二步（`03-spec.md:182`、`:208`），`05 §3` 未排批 | 否（本批只做规则 1/2） |
| `check:dsh` 接夜跑 | 所有 workflow 均无 `check:dsh` | **无批次排期**（Q3 设计流程 `02:125` 要求夜跑跑它）；记录自认「第 2 批待补」但 `05:49-51` 没有这一项 | **设计承诺未闭环**（见 §7-C） |

第 0 批范围判定：`05-acceptance.md:48` 只要求 T1/Q2/Q3/Q9/S3 五项 L0–L2 全绿 + 推门增量 ≤60 s + 不需要改产品代码。以上未做项中只有 `check:dsh` 夜跑与 L2/artifacts 是第 0 批自洽性问题，其余都在后续批次。

---

## 6 提交与工作区核对

- `git log --oneline dev..HEAD`：4 个提交（`037f216d` feat(scripts) 20 文件 / `5305b810` ci 3 文件 / `eec3cf15` docs 13 文件 / `77078ecf` docs 2 文件）。
- `git diff --name-status 28d651a1..HEAD`：37 文件，**全部属于五项门禁 + S3 文档漂移 + 基线 + 门禁手册**，无 `src/**`、无无关改动；未发现夹带。
- `git status --porcelain`：**空**，无漏提交、无未跟踪残留。
- 与 `dev` 关系：`dev` 已前进 5 个提交（cache/microcompact），但两边改动文件**交集 0**，合并无文本冲突风险；分支无 upstream（尚无 PR）。
- 4 个提交合计 4212 行新增 / 53 行删除；本批不触碰产品代码 → 满足批次闸门「任何一项不需要改产品代码」。
- 五项依赖面：只 import `node:*` 与 `scripts/law/mask.mjs` 本地模块，不读 `lib/`、不联网、不碰 `~/.dsc`；因此干净检出（无 build 产物）也能跑，实测本机 `lib/ui/plugins` 不存在仍全部退 0。

---

## 7 结论与合并建议

### 7.1 已完成情况（可以确认的）

- **五项脚本全部落地、全部可单命令运行、`--json` 正常态全部可 parse**；L0 自测 5/5 被 `check-core` 自动发现并退 0，全量 `check-core` **16/16**（基线 11 + 新增 5，无旧探针消失）。
- **反向能力真实存在**：我自设计 13 条破坏用例，13/13 按预期变红/退 2；`law` 的 loop-owner 按设计只 warn（两周宽限），不算漏。
- **接线完整**：`package.json:39,44-48` 六个入口；`gate.json` 26 条门禁；`verify.yml` 的推门三步（law/ci-coverage/probe-inventory）+ 两条 informational（p0-list/docs）；`release.yml:41-42` 版本对账与旧 shell 并存。
- **回退开关、`--matrix`/`--stats`/`--remind`/`--tag`、`maxEntries` 只减不增、`law` 规则目录自动发现、`gate.json` 字段合法性**均实测可用。
- **耗时**：五项合计 **3.611 s**（probe 358 / law 2316 / ci 152 / version 200 / docs 585，单位 ms），远低于 60 s；实际推门阻塞三条约 2.83 s。
- **无产品代码改动、无夹带、无漏提交**；工作区干净。

### 7.2 判「不可以直接合并」的理由（缺哪几项）

1. **`probe-inventory` 的 `NUMA_GATE_DISABLE` + `--json` 跳过态破坏契约**（`scripts/probe-inventory-check.mjs:58-65`）——这是 `05-acceptance.md:84` 强制项，且记录明确声称已满足。修法：跳过分支先解析参数，`--json` 时把提示写 stderr 并输出 `{skipped:"probe-inventory", stats/violations…}`，同时给 `probe-inventory-check-test.mjs` 补一条「禁用态 JSON.parse + skipped」断言。
2. **DoD 第 7 条证据不完整**：只跑了 `check:core`（16/16、失败集合空）；`check:ui`、`check:ui:e2e`、`check:p0` 均未跑（记录与基线自认）。合并前需补跑一次并把失败集合写回基线，或由 lead 书面豁免（理由：本批零 `src/**` 改动、探测面未变）。

### 7.3 需 lead 拍板的三项（不属「作者漏做」，属设计分批未闭合）

- **A. L2 无法按字面执行**：`gate-run.mjs` 属 X2（第 3 批）。请明确以「`gate.json` 登记 + workflow 静态接线」作为第 0 批 L2 的替代判据；否则 `05:48` 的「五项 L0–L2 全绿」永远无法声称满足。
- **B. 报告产物 `artifacts/<runId>/` 缺失**：生产者 T2/X2 不在本批，请明确随 T2/X2 豁免，或在 `05 §7` 给交付物加「按批适用」的限定。
- **C. `check:dsh` 夜跑**：Q3 设计流程（`02:125`）要求夜跑跑它，但 `05:49-51` 没给它排批。现状是登记 `manual` 且 `gate-manual.json` 自认缺口。请把它写进下一批闸门（第 2 批最合适）或本批明确豁免。

### 7.4 建议同批修的小项（不阻塞门禁逻辑，但影响交付质量）

1. 记录/文档数字回填：`verification/batch0/README.md:18,90`、设计 `README.md:25`（29 篇 / 1058 处 / 34 条）、`docs/development.md:664,667`（49/16 条）、`:675`（「四条」→「五条」，或说明 4 台账 + 1 规格）。
2. `scripts/law-check.mjs:140-152`：显式 `--base`/`NUMA_LAW_BASE` 值不存在时应退 2（fail-closed），而不是静默回退 `dev`。
3. `scripts/gate.json:156-160`：给 `version` 门禁写明「只在打好 tag 的 main 上跑」或改成带占位 `--tag` 的注释/说明。
4. `docs/gates-playbook.md:40`：版本类门禁的落点是 `release.yml` 不是 `verify.yml`。
5. 设计契约一致性（下一批处理即可）：`NUMA_GATE_DISABLE` 现用脚本名（`docs-check`/`version-check`），而 `gate.json` 门禁名是 `docs`/`version`；X2 的 `gate-run` 若按「gate 名」匹配会禁不掉，建议现在就把两者对齐或写进契约。
6. 可选加固：`docs-check` 的 `<!-- docs-check:ignore: -->` 不写理由也生效（夹具实测），与「豁免要写理由」的口径不符，建议空理由判红或至少报 WARN（`03-spec.md:170` 的示例带理由）。

### 7.5 最终判定

> **不可以合并（当前状态）**：缺 **① `probe-inventory` 跳过态 `--json` 契约修复 + 自测断言**、**② DoD 第 7 条全量回归证据（或 lead 书面豁免）**。
>
> **若 ①② 补齐，或 ② 被 lead 明确豁免**：本批五项在 DoD 1–6、8 上全部 PASS，反向 13/13 真红，接线与耗时达标，工作区干净无夹带，**可以合并**。§7.3 的 A/B/C 与 §7.4 的小项应在合并说明或下一批计划里落字，不应留成口头共识。
