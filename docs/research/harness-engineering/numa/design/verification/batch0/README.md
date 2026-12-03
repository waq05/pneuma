# 第 0 批（只读门禁）落地记录

> 上位：[`../../README.md`](../../README.md)（共享契约）、[`../../05-acceptance.md`](../../05-acceptance.md)（DoD 与批次闸门）。
> 本文件回答：**做了什么、验到什么程度、和设计哪里不一样、审查抓到什么、还差什么**。
> 编写时间 2026-11-18；代码分支 `feat/batch0-gates`（从 `dev` @ `28d651a1` 拉出，工作树 `D:\dsc\.worktrees\batch0`）。

## 0 先讲一个前提：设计写于旧基线，实现落在新基线

设计文档的实测数字与行号来自 `8baaf5d9`（`fix/sandbox-fold-injection`）。开工时 `dev` 已比它新 **456 个提交**，测试设施整体迁到 Vitest：`scripts/*.mjs` 从 280 条降到 144 条，`tests/**` 有 150 个文件，`verify.yml` 重写成 12 个 job。

因此本批的处理原则是：**设计只当判据意图，数字一律现读、运行时动态计算**。下表所有「实测」都是 2026-11-18 在本分支实读数。

| 口径 | 设计（旧基线） | 本批实测（dev） |
| --- | --- | --- |
| `scripts/*.mjs` 总数 | 280 | 144 |
| 自动发现探针（A 类） | 215 | 73（core 16 + ui 49 + ui-e2e 8，去重） |
| `check:p0` 条数 | 16 | 19 |
| `docs/**` 篇数（扫描范围） | 108 | 28（排除 4 类后） |
| 版本站点 | 四处 + 93 包 | 四处 + 93 包 / 96 个清单（巧合相同，不是同一证据） |
| `AGENTS.md` 版本口径 | 「三处」 | 「三处 + 包组」，见 §3 |

## 1 交付物

### 1.1 新脚本（5 项 + 各自自测）

| 项 | 文件 | 行数 | 门禁名 |
| --- | --- | --- | --- |
| T1 | `scripts/probe-inventory-check.mjs` + `scripts/probe-manual.json` + `scripts/probe-inventory-check-test.mjs` | 479 + 61 + 111 | `probe-inventory` |
| Q2 | `scripts/law-check.mjs` + `scripts/law/{mask.mjs,rules/*.mjs,manual-confirm.json}` + `scripts/law-test.mjs` | 353 + 236 + 64/307/37 + 71 + 326 | `law` |
| Q3 | `scripts/gate.json` + `scripts/gate-manual.json` + `scripts/ci-coverage-check.mjs` + 自测 | 163 + 35 + 373 + 269 | `ci-coverage` |
| Q9 | `scripts/version-sites.json` + `scripts/version-check.mjs` + 自测 | 11 + 213 + 123 | `version-check` |
| S3 | `scripts/docs-check.mjs` + `scripts/docs-check-baseline.json` + 自测 | 407 + 192 + 250 | `docs-check` |

### 1.2 接线（lead 做，子代理被禁止碰）

| 文件 | 改动 |
| --- | --- |
| `package.json` | 新增 `check:p0-list`、`probe-inventory`、`law`、`ci-coverage`（带 `--remind`）、`version-check`、`docs-check`；`check:all` 加入 `probe-inventory` |
| `.github/workflows/verify.yml` | core job：checkout 加 `fetch-depth: 0`；排版闸门后按序加 `架构铁律`（带 `NUMA_LAW_BASE` 事件取 base）、`CI 覆盖核对`、`探针孤儿台账`、`P0 清单（informational）`、`文档漂移（informational）` |
| `.github/workflows/release.yml` | verify job：新增 `node scripts/version-check.mjs --tag "${GITHUB_REF_NAME#v}"`，与旧内联 shell **并存一次发版** |
| `AGENTS.md` | 命令行改为「推门跑哪些、夜跑跑哪些」；版本行改为「三处 + 包组，清单见 `scripts/version-sites.json`」 |
| `docs/development.md` | 版本段（`:427`、`:430-439`、`:634`、`:811-812`）改口径；探针通道新增 5 条命令；`check:p0` 16→19 |
| `docs/**` 11 篇 | S3 的漂移处置：38 处直接修（含 `bugs.md` 10 条断链、`testing-detailed-design.md` 6 行目标层）、43 处前缀豁免、34 处冻结基线 |
| `docs/baseline/probe-baseline-20261118.json` | 改动前探针清单（core 11 / ui 49 / ui-e2e 8 / p0 19）与改动后对比 |

## 2 验收证据（2026-11-18 本机实测）

### 2.1 五项 L1 单命令

| 命令 | 退出码 | 耗时 |
| --- | --- | --- |
| `node scripts/law-check.mjs` | 0 | 约 1.7 s |
| `node scripts/ci-coverage-check.mjs` | 0 | 约 0.12 s |
| `node scripts/probe-inventory-check.mjs` | 0 | 约 0.27 s |
| `node scripts/version-check.mjs --tag v0.9.1` | 0 | 约 0.27 s |
| `node scripts/docs-check.mjs` | 0 | 约 0.57 s |

合计约 **3.6 秒**（独立测试代理与收口审计各测一次，取较慢值），批次闸门「推门增量 ≤ 60 秒」满足。五项 `--json` 均可 `JSON.parse`（含 `NUMA_GATE_DISABLE` 跳过态，跳过提示走 stderr）。

### 2.2 L0 自测

`probe-inventory-check-test`（6 条断言）、`law-test`（12 条）、`ci-coverage-check-test`（9 例）、`version-check-test`（10 例）、`docs-check-test`（8 条）全部退 0；都能被 `check-core.mjs` 自动发现。

### 2.3 回归（DoD 第 7 条）

- `node scripts/check-core.mjs`：**16/16 通过**；16 = 基线 11 + 本批 5 条新自测。失败清单改动前后都是空，**失败集合一致**。
- `node scripts/check-ui.mjs`（先 `pnpm -C ui-shell build`）：**49/49 通过（13.8 s）**，与基线 ui 49 条一致。
- **未跑** `check:ui:e2e`（8 条，要真 Electron + Chromium）与 `check:p0`（19 条，依赖真沙箱/真宿主/PATH 语义，设计上就是不进 CI 的手动门禁）。理由：本批没有改界面与 P0 行为，`src/` 与 `ui-shell/` 一行未动；这一条是「没跑」，不是「跑了绿的」。

### 2.4 反向（L4）

| 脚本 | 破坏方式 | 期望 | 实测 |
| --- | --- | --- | --- |
| `probe-inventory` | 真 `scripts/` 建空 `zz-orphan-check.mjs` | 1 并点名 | 1 |
| `probe-inventory` | 登记表给它编理由 | 0 | 0 |
| `probe-inventory` | 删文件留登记 | 1（失效登记） | 1 |
| `law` | `src/core` 临时 `import 'react'` | 1 且点名行号 | 1 |
| `law` | `ui-status` 临时 `channel.invoke('not.exist')` | 1 | 1 |
| `ci-coverage` | `package.json` 加 `check:zzz` | 1 | 1 |
| `ci-coverage` | 注释掉 workflow 里某条 push 门禁 | 1 | 1（第一版这里假绿，见 §4 F2） |
| `version-check` | `desktop/package.json` 改旧 | 1 且逐站对照 | 1 |
| `docs-check` | 文档写 `src/core/foo.ts` | 1 | 1 |
| `docs-check` | 断链 `../nope.md` | 1 | 1 |
| `docs-check` | 基线塞第 32 条 | 1（只许缩减） | 1 |

### 2.5 规范检查

- `pnpm run check:style -- --changed`：24 个改动文件全过（LF / 无 BOM / 无行尾空白）。
- 五个脚本 `process.exit` 只出现 0/1/2（`law-check` 用 `process.exitCode` 赋值，同样是三值）。
- `NUMA_GATE_DISABLE`：五项**全部实现**（门禁名 `law-check` / `ci-coverage` / `probe-inventory` / `docs-check` / `version-check`）。实测命中即打印一行跳过并退 0；`--json` 跳过态 stdout 仍是纯 JSON（`skipped` 字段），提示走 stderr。

## 3 与设计的偏差（逐条给理由）

1. **T1 的 A 类判据按两总闸实码实现**：`check-core.mjs:46` 收非 `ui-` 的 `-test.mjs`，`check-ui.mjs:40` 收 `ui-` 开头的 `-test.mjs` 与 `-e2e.mjs`；并集 73 条。设计写的 215 条是旧基线。
2. **T1 的 E 类收窄**：设计说「被别的 `.mjs` 以 `'x.mjs'` 字面量 import 或 spawn」，初版把「任意引号字符串里出现文件名」都算引用，导致 `sync-versions.mjs` 只因 `plugin-standard-check.mjs:285` 的**报错文案**就被吞；审查 R1 用 `zz-hidden.mjs` + 报错文案复现后改成只认执行/加载位置（静态 import、`import()`、`new Worker`、`spawn*`/`exec*` 参数）。`sync-versions.mjs` 因此按真孤儿登记进台账。
3. **T1 首跑孤儿 8 条，不是设计的 11 条**：`dsh-real-package-e2e`、`dup-scan`、`ui-fold-fix-fake-llm`、`ui-fold-fix-web`、`ui-fold-prefs-shots`、`ui-hmr-machine`、`ui-sweep`、`sync-versions`。设计点名的另外 3 条在 dev 上已被 `check-p0` 收进 B 类。
4. **`platforms` 三键全 0**：dev 的探针头部没有一条 `@platform` 标注，统计如实为 `all=144`。T9 要的标注批不在本批。
5. **Q2 计数全部重测**：1222 文件、215 处 `.invoke`（204 字面量 + 11 动态）、接收者 channel 126 / native 44 / protocol 12 / ipcRenderer 17 / client 3 / `getHostNative()` 2、白名单 84 个方法；设计写的 814 / 192 / 10 / channel 46 是旧基线。
6. **Q2 规则扩展改为目录自动发现**：`law-check.mjs` 启动时读 `scripts/law/rules/*.mjs` 动态 `import()`，不再手改 import 列表——设计「扩展只加文件、不改主文件」的承诺因此成立（初版要改两处，审查 R2 指出）。
7. **Q2 base 解析区分「显式」与「缺省」**：审查 R2 实测 PR 的 detached HEAD 上 `git rev-parse dev` 失败 → 初版会退 2，等于每个 PR 判红；收口审计 A 又实测 `--base 拼错` 会被静默回退到 `dev` 判绿。现在：显式给了 `--base` / 非空非全零 `NUMA_LAW_BASE` 但解析不到 → **退 2**（不许回退）；没给才走 `dev` → `origin/dev` → 2 的回退链。CI 侧由 `verify.yml` 传 `pull_request.base.sha || github.event.before`。
8. **Q2 三条规则用 `Promise.all` 包裹但耗时不降**：规则全是同步 `fs`，单线程下不会真并行（改前 1,958 ms，改后 1,493–1,718 ms 属噪声）。保留并发结构是为了将来规则换成异步 I/O。
9. **Q3 门禁表是 dev 现实**：26 条 = push 12 / nightly 10 / manual 4，含 Vitest 各 project（`test:*`、`test:built`、`test:coverage:run`）。设计表是旧基线的 16 条。
10. **`check:dsh` 保持 manual，是既有缺口**：`verify.yml` 从来没有跑过 `check:dsh`（旧基线设计以为夜跑在跑）。本批不改它，登记理由写进 `gate-manual.json`，列进第 2 批待补。
11. **`p0-list` 按契约做成 push informational**：`gate.json` 登记 + `verify.yml` 跑 `pnpm run check:p0-list`（`continue-on-error`）；推门提醒由 `ci-coverage` 的 `--remind` 输出「19 条」。
12. **`docs-check` 第一批按设计只报不红**：`gate.json` 里 `informational: true`，workflow 用 `continue-on-error`；转阻塞条件写在步骤注释里（基线占比 < 5% 且一周无新增）。
13. **S3 的基线从「只记录」变成「只许缩减」**：`docs-check-baseline.json` 增加 `maxEntries: 31`，条目数超上限退 1，缺该字段退 2。设计只写了「拒绝新增」，没给可执行判据，审查 R3 指出后补上。
14. **S3 的链接解析支持 title**（`[x](path "title")` 按 path 解析），豁免注释先剥行内代码——都是审查 R3 指出的假豁免/漏报通道。
15. **Q9 本地无参运行退 1 是真实发现**：`git describe` 返回 `v0.8.1`，而版本是 `0.9.1`（本地没有 `v0.9.1` tag）。脚本没有为凑绿放宽判据；验收用 `--tag v0.9.1`。
16. **S3 `--rule` 目前不叠加**：设计 `03-spec.md:168` 说「`--rule` 是可叠加的」（为 S4 复用准备），实现一次只认一个规则。本批规则只有 1/2 两条，不影响验收；S4 复用前要补成可重复传 `--rule`。
17. **`docs-check` 在裸检出（未装依赖）会假红**：文档里有指向 `desktop/node_modules/electron` 的路径，装了依赖才存在。CI 的 core job 先 `pnpm install` 再跑，不受影响；本地干净检出要先装依赖。修法与「跳过 node_modules」同批跟进。
18. **`ci-coverage` 没走「informational 观察一周」**：设计流程是先只报不红、清零后转阻塞；实现直接按阻塞接线（当前全绿，先紧后松）。这条偏差记录在此，第 2 批回头评估是否需要观察期。
19. **`scripts/law/` 子目录不在探针台账扫描面**：`probe-inventory` 只扫 `scripts/` 顶层（设计边界），子目录只打 `subdirWarn`；`scripts/law/rules/*.mjs` 属规则插件、不是探针，不需要进台账。

## 4 审查过程与结论

三个审查代理与五个作者完全分离，各自独立重跑反向用例、不采信作者贴的输出。报告见同目录 `r1-t1-q3.md`、`r2-q2.md`、`r3-q9-s3.md`。

| 轮 | 对象 | 初判 | 必修项 | 复审结果 |
| --- | --- | --- | --- | --- |
| R1 | T1 + Q3 | FAIL | E 类过宽（真孤儿被吞）、`ci-coverage` 缺回退开关、`--remind` 无调用点、`p0-list` 契约不一致、自测缺 exit 2、台账行号失准 | 6 项全改，T1/Q3 复跑退 0 |
| R2 | Q2 | FAIL | CI 无 base → PR 必退 2、mask 对 TSX 撇号漏报、规则扩展要改主文件、并发与设计不符、漏报面未声明 | 5 项全改，8 条自测全过 |
| R3 | Q9 + S3 | Q9 PASS / S3 FAIL | `testing-detailed-design.md` 6 行目标层错配、基线可被新增 | 2 项全改，7 条自测全过 |
| T | 五项 L0/L1/基线/耗时/回退 | 7 PASS / 1 FAIL | `docs-check`、`version-check` 缺 `NUMA_GATE_DISABLE` | 2 项补齐，自测各加 1–2 条断言，复验退 0 |
| A（收口） | 完备性：DoD 八条 × 五项 + 分批承诺 | 35 PASS / 5 PARTIAL（PARTIAL 全是「只跑了 core，ui/p0 没跑」） | `probe-inventory` 的 `--json` 跳过态不是纯 JSON；`law` 的显式 base 拼错被静默回退 | 2 项修完；补跑 `check:ui` 49/49，PARTIAL 关闭 |
| B（收口） | 偏离与合并风险 | 带条件合并 | 3 个条件：先提交未提交修复、按最新 dev 重验、回填记录数字 | 已按条件执行 |

审查同时纠正了设计文档自身的三处陈旧断言（`192/10/814`、`check:dsh 夜跑`、`testing 三连不存在`），已在 §3 与各分册「修订」块里改口。

## 5 没做 / 下一步

- **没做**：T2 并发池、T4 能力矩阵（`--matrix` 只留 24 格占位）、T5/T7/T8、Q1 lint、Q4 Windows CI、Q5/Q6 发布产物、O1–O6、S1/S2/S4、X1/X2；`docs-check` 规则 3（术语）与规则 4（AGENTS 预算）按设计属第二批。
- **没跑**：真实 GitHub Actions（本地只能静态核对 YAML 与命令串）、`check:ui:e2e`（要真 Electron + Chromium）、`check:p0`（19 条依赖真沙箱/宿主/PATH，设计上就不进 CI）、`unreadable` 分支（Windows 难造）、浅克隆真实 PR 的 `law` 步骤。
- **已知限制**：`law` 的漏报面（`(channel).invoke`、`channel['invoke']`、别名接收者）写进脚本头注释，不当全覆盖；`docs-check` 基线匹配键不含行号（同值多行只算一条）；`loop-owner` 仍是 `warn`，2026-12-02 转 error 但没写自动化切换机制。
- **第 2 批待补**：`check:dsh` 接进夜跑（本批只登记 manual）；规则②区分 job 触发条件（现在只要命令出现就算「在跑」，schedule-only job 里的 push 门禁会假绿）；`docs-check --rule` 叠加、跳过 `node_modules`。

### 5.1 三个口径决策（收口审计 A 的提问）

1. **L2 怎么算达标**：`05-acceptance.md:30` 的 L2 写的是 `gate-run.mjs <name>`，而 `gate-run` 属 X2（第 3 批），第 0 批不可能有。本批的替代判据是「`gate.json` 登记 + `package.json` / `verify.yml` 接线 + 本地直跑退 0」，并把这条写进验收记录。第 3 批 X2 落地后回头补真 L2。
2. **`artifacts/<runId>/` 报告产物**（`05-acceptance.md:93`）：生产者是 T2 的并发池与 X2 的调度器，都不在本批；本批豁免，随 T2/X2 一起补，不提前造空目录。
3. **`check:dsh` 夜跑**：`02 §Q3` 的流程要求夜跑跑它，但 `05` 的批次表没给它排期。本批登记 manual + `gate-manual.json` 写明缺口，**列入第 2 批（CI 与发布）**，不在本批硬接夜跑（未测过耗时，硬接会撑爆夜跑预算）。

## 6 怎么复现

```sh
cd D:\dsc
node scripts/law-check.mjs
node scripts/ci-coverage-check.mjs
node scripts/probe-inventory-check.mjs
node scripts/version-check.mjs --tag 0.9.1
node scripts/docs-check.mjs
node scripts/check-core.mjs probe-inventory-check-test.mjs
node scripts/check-core.mjs law-test.mjs
node scripts/check-core.mjs ci-coverage-check-test.mjs
node scripts/check-core.mjs version-check-test.mjs
node scripts/check-core.mjs docs-check-test.mjs
```

## 7 合并记录（2026-11-18）

- 分支 `feat/batch0-gates`（5 个提交）合入 `dev`，合并提交 **`1854afcb`**，零文本冲突（合入时 dev 已从 `28d651a1` 前进到 `5236b6d7`，37 文件 +4394 行）。
- 合并后发现一处真实维护点：dev 的缺陷台账重写删掉了 `docs/bugs.md` 里三处截图/构建产物引用，导致三条基线「过期」——`docs-check` 按「基线只许缩减」正确判红。已清掉三条并降上限（31 → 28），提交 **`695cdd10`**。
- 合并后在 `dev` 上复验：`law` 0（1229 文件 / 215 处 `.invoke`）、`ci-coverage` 0（26 条 / P0 19）、`probe-inventory` 0（144 条全归类）、`version-check --tag v0.9.1` 0（4 组 96 清单）、`docs-check` 0（29 篇 / 1056 处 / 冻结 28 条 / 0 过期）、`check-core` **16/16**（95.2 s）、`check:style --changed` 0。
- 开发工作树 `.worktrees/batch0` 与分支 `feat/batch0-gates` 在合并验证后已删除（按仓库「合完就删」的规矩）；代码与提交历史都在 `dev` 上。
