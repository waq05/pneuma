# 第 0 批门禁 · 独立测试报告（tester）

> 角色：独立测试代理（非作者、非审查者），按 [`05-acceptance.md`](../../05-acceptance.md) §0/§1/§3/§6 与 [`01-test-bench.md`](../../01-test-bench.md) §3、[`02-quality-cicd.md`](../../02-quality-cicd.md) §Q2/§Q3/§Q9、[`03-spec.md`](../../03-spec.md) §3 逐项独立执行。
> 代码：`D:\dsc\.worktrees\batch0`（`feat/batch0-gates`，基于 `dev @ 28d651a1`），Node v24.19.0，Windows。
> 执行时间：2026-11-18 13:49–14:05（Asia/Hong_Kong）。作者贴出的输出一律不采信，下面全部是本机重跑结果。
> 结论：**6 项 PASS / 1 项 FAIL / 1 项部分 FAIL**（第 8 项 3/5 门禁有回退开关，`docs-check`、`version-check` 没实现）。

## ① PASS/FAIL 总表

| 项 | 内容 | 结论 | 命令 | 退出码 | 耗时 |
| --- | --- | --- | --- | --- | --- |
| 1 | L0 五条自测（两种跑法） | **PASS** 10/10 | `node scripts/check-core.mjs <name>.mjs` 与 `node scripts/<name>.mjs` | 全 0 | 0.9–14.0 s/条 |
| 2 | L1 五条单命令 + `--json` | **PASS** 5/5（无参 `version-check` 退 1 是真实发现） | 见下表 | 全 0（无参 version 为 1） | 0.24–2.79 s |
| 3 | npm/pnpm 入口五条 | **PASS** 5/5 | `pnpm run law` / `ci-coverage` / `probe-inventory` / `docs-check` / `check:p0-list` | 全 0 | 0.55–2.21 s |
| 4 | 代码面完整性（脚本存在性 / gate.json / workflow YAML 与命令串） | **PASS** | 见 §4 | 0（自写校验脚本 0 缺失） | < 1 s |
| 5 | 回归基线（DoD 第 7 条） | **PASS** | `node scripts/check-core.mjs --list`；`node scripts/check-core.mjs` | 0 / 0 | 0.25 s / 110.6 s |
| 6 | 独立反向用例（自设计 4 条 + 3 条正控制） | **PASS** | 见 §6 | 反向全 1，正控制全 0 | 0.13–0.22 s |
| 7 | 推门耗时预算（05 §3：增量 ≤ 60 s） | **PASS** | 第 2 项五项相加 | — | **3.8–4.9 s ≤ 60 s** |
| 8 | 可回退（05 §6 `NUMA_GATE_DISABLE`） | **FAIL** | 逐条设环境变量 | 3/5 命中跳过 | — |

**总计：7 项判据中 6 项 PASS，第 8 项 FAIL（2 个门禁未实现开关）。** 第 8 项是作者 `README.md` §5「第 2 批待补」已自认的缺口，但按 05 §6「所有新门禁必须支持」仍是本批不合格项。

---

## 1 L0 自测（DoD 第 4 条）

五条自测都能被 `check-core.mjs:46` 的自动发现收到（命名 `<话题>-test.mjs`），两种跑法都退 0：

| 自测文件 | `check-core.mjs <file>` | 直跑 `node scripts/<file>` | 断言条数（自测自报） |
| --- | --- | --- | --- |
| `probe-inventory-check-test.mjs` | exit 0，1.07 s | exit 0，0.90 s | 5 项通过（源码 `assert` 点 11 处） |
| `law-test.mjs` | exit 0，14.0 s | exit 0，12.9 s | 8 PASS / 0 FAIL（`assert` 25 处） |
| `ci-coverage-check-test.mjs` | exit 0，1.59 s | exit 0，2.50 s | 8 PASS / 0 FAIL（`assert` 24 处） |
| `version-check-test.mjs` | exit 0，2.45 s | exit 0，1.39 s | 8/8 通过（`assert` 16 处） |
| `docs-check-test.mjs` | exit 0，1.44 s | exit 0，1.24 s | 7/7 通过（`assert` 26 处） |

`check-core` 输出样例（`law-test`）：

```
  law-test.mjs                       ok   13808ms  8 PASS / 0 FAIL（临时仓库已清理）

1/1 通过（合计 13.8s）
```

## 2 L1 单命令（含 `--json` 可 `JSON.parse`）

| 命令 | 退出码 | 耗时 | `--json` 解析 | 关键输出 |
| --- | --- | --- | --- | --- |
| `node scripts/law-check.mjs` | 0 | 2.79 s | 2.17 s，`PARSE_OK keys=version,ok,exitCode,root,base,rules,summary` | `PASS core-ui（207 文件，命中 0）`；`PASS loop-owner（基准 dev，0 改动）`；`PASS whitelist（1222 文件，215 处 .invoke，白名单 84 方法）` |
| `node scripts/ci-coverage-check.mjs` | 0 | 0.24 s | 0.29 s，`PARSE_OK keys=version,ok,root,gates,ledger,checkScripts,errors,warnings` | `门禁 26 条：push 12 / nightly 10 / manual 4`；`check:* 12 条：孤儿 0` |
| `node scripts/probe-inventory-check.mjs` | 0 | 0.64 s | 0.61 s，`PARSE_OK keys=version,runId,root,total,classes,platforms,unclassified,staleEntries,subdirWarn` | `144 条 .mjs`；`A 73 / B 19 / C 13 / D 27 / E 4 / F 8`；`✓ 全部归类` |
| `node scripts/version-check.mjs --tag v0.9.1` | 0 | 0.34 s | 0.30 s，`PARSE_OK keys=ok,tag,tagSource,expected,sites,mismatches` | `✓ 版本一致：v0.9.1 与 4 个站点全部相等（含 96 个清单）` |
| `node scripts/docs-check.mjs` | 0 | 0.85 s | 0.65 s，`PARSE_OK keys=version,stats,violations` | `扫描 28 篇文档`；`基线冻结 34 条，过期 0`；`检查 1033 处、0 违规` |

**无参 `node scripts/version-check.mjs` → exit 1**（0.49 s），关键输出：

```
tag：v0.8.1（来源：git describe），期望版本：0.8.1
  root      0.9.1  ✗
  ...
✗ 版本不一致（tag v0.8.1 → 期望 0.8.1）：
```

这与验收预期一致：本地最新 tag 是 `v0.8.1`，包版本是 `0.9.1`，脚本拒绝为凑绿放宽判据，属于真实发现，不是失败。

## 3 npm/pnpm 入口（DoD 第 5 条「已挂到执行位置」）

| 命令 | 退出码 | 耗时 | 关键输出 |
| --- | --- | --- | --- |
| `pnpm run law` | 0 | 2.21 s | `结论：通过（0 违规 / 0 警告）` |
| `pnpm run ci-coverage` | 0 | 0.59 s | **`本次改动可能影响 P0 清单中的 19 条，请手动跑 \`pnpm run check:p0\``**（`--remind` 生效，条数实读 `check-p0.mjs`） |
| `pnpm run probe-inventory` | 0 | 0.73 s | `✓ 全部归类` |
| `pnpm run docs-check` | 0 | 1.19 s | `结果：检查 1033 处、0 条违规 → PASS` |
| `pnpm run check:p0-list` | 0 | 0.55 s | 打印 **19** 行 P0 探针名单 |

`check-p0-list` 单独核对：`node scripts/check-p0.mjs --list` exit 0，行数 **19**，与下面基线 `counts.p0: 19` 一致。

## 4 代码面完整性

用自写 Node 校验脚本（`node --input-type=module -e`，只读）执行，**0 缺失**：

- **`package.json` 脚本引用**：递归展开 `check:*` + 本批 6 个新脚本名（`law`、`ci-coverage`、`probe-inventory`、`docs-check`、`version-check`、`check:p0-list`）= 17 条脚本，共 27 处 `node scripts/*.mjs` 引用（去重），**缺失 0 处**。`check:all` 是 `pnpm run` 链式入口，展开后引用的 7 个脚本均存在。
- **`scripts/gate.json`**：`JSON.parse` OK；26 条门禁；字段只含 `cmd/timeoutMs/stage/needs/informational/platforms`，契约外字段 **0**；`stage` 只含 `push`/`nightly`/`manual`，非法值 **0**；每条 `cmd` 都是 `pnpm run <脚本名>` 且脚本名在 `package.json` 存在（0 断链）。
- **workflow YAML**：用仓库依赖 `yaml` 解析，两文件语法均合法：
  - `verify.yml` → jobs `core,integration,bench,cli,snapshot,e2e,coverage,all-checks-passed,windows,ui,desktop,probe,all-nightly-passed`
  - `release.yml` → jobs `verify,npm,desktop`
- **命令串落点**（逐条搜到）：
  - `verify.yml:71` `fetch-depth: 0`
  - `verify.yml:97` `pnpm run law`；`:99` `NUMA_LAW_BASE: ${{ github.event.pull_request.base.sha || github.event.before }}`
  - `verify.yml:104` `pnpm run ci-coverage`；`:108` `pnpm run check:p0-list`（`continue-on-error`）；`:112` `pnpm run probe-inventory`；`:116` `pnpm run docs-check`（`continue-on-error`）
  - `release.yml:42` `node scripts/version-check.mjs --tag "${GITHUB_REF_NAME#v}"`
- 说明：`version-check` 只在 `release.yml` 出现、`release.yml` 没有 `fetch-depth: 0`——这与设计一致（`version` 门禁是 manual/发布前，靠显式 `--tag` 取版本，不需要 git 历史）。此条不算缺陷。

## 5 回归基线（DoD 第 7 条）

基线文件 `docs/baseline/probe-baseline-20261118.json` 实读：

```
counts: { core: 11, ui: 49, uiE2e: 8, p0: 19 }
after:  { core: 16, delta: "+5 本批新增自测" }
failures: { before: [], after: [] }
```

**改动前清单**（`--list`，exit 0，16 条 = 基线 11 + 本批 5）：

```
ci-coverage-check-test.mjs   docs-check-test.mjs          injection-card-tip-test.mjs
law-test.mjs                 plugin-hot-update-test.mjs   plugin-library-test.mjs
probe-inventory-check-test.mjs  readme-test.mjs           release-notes-test.mjs
sandbox-win-token-test.mjs   session-permissions-test.mjs settings-embed-slot-test.mjs
superagent-candidate-e2e-test.mjs superagent-e2e-test.mjs superagent-worker-e2e-test.mjs
version-check-test.mjs
```

与基线 `lists.core` 逐条比对：**11 条旧探针一条不少、5 条新自测都已进入发现清单**。

**全量 `node scripts/check-core.mjs`**：exit **0**，**16/16 通过（合计 110.6 s）**，失败清单**空**：

```
  ci-coverage-check-test.mjs         ok    1579ms  8 PASS / 0 FAIL
  docs-check-test.mjs                ok    1143ms  7 条断言全部通过（7/7）
  injection-card-tip-test.mjs        ok     110ms  上下文注入卡头行提示：全部通过
  law-test.mjs                       ok   13504ms  8 PASS / 0 FAIL（临时仓库已清理）
  ...（中间 10 条略，均 ok）
  version-check-test.mjs             ok    1274ms  ✓ version-check 自测：8/8 通过

16/16 通过（合计 110.6s）
```

**基线对比结论**：改动前失败集合 = 空，改动后失败集合 = 空，**两者一致，不一致条数 0**。DoD 第 7 条通过。
耗时差异说明：本次实测 110.6 s，作者记录 82.9 s；同一台机器整轮受负载影响有波动，本条判据是「失败集合一致」不是耗时，故不影响结论；但建议后续把整轮耗时当观测项记录（若进夜跑预算需按最坏值算）。

## 6 独立反向用例（L4，自设计，未抄作者破坏方式）

全部夹具建在 `%TEMP%\numa-batch0-tester\`，**不写仓库内文件**；每例都给正控制，证明「红的只是被破坏那一处」。

| 用例 | 夹具与破坏 | 期望 | 实测 |
| --- | --- | --- | --- |
| R1 `docs-check` | 临时根 `docs/zz-drift.md` 写不存在路径 `` `src/core/not-exist-zz.ts` `` + 断链 `[断链](./nope.md)` | 1 并点名 | **exit 1**：`docs/zz-drift.md:3 [code-path] "src/core/not-exist-zz.ts" — 文件不存在`；`:3 [link] "./nope.md" — 链接目标不存在` |
| R2 `law-check` | 临时根 `src/core/zz-law.ts` 写 `import { app } from 'electron'`，`--rule core-ui --root <fixture>`（不建 git，避开 loop-owner） | 1 并点名行号 | **exit 1**：`[FAIL] core-ui`；`src/core/zz-law.ts:1 import "electron"：src/core 不许依赖界面层` |
| R3 `ci-coverage` | 临时根：`package.json` 有 `check:probe`，`gate.json` 有 push 门禁 `probe → pnpm run check:probe`；workflow **正控制**先带 `- run: pnpm run check:probe` | 0 | **exit 0** `通过：所有 check:* 都有归属…` |
| R3-反 | 同一夹具删掉那行 workflow 命令 | 1 | **exit 1**：`错误：门禁「probe」的 stage 含 push，但 cmd「pnpm run check:probe」在 .github/workflows/*.yml|*.yaml 里找不到（登记了没跑）` |
| R3-反2 | 同一夹具把那行改成 YAML 注释 `# - run: pnpm run check:probe` | 1 | **exit 1**，同上（注释不算跑过） |
| R4 `probe-inventory` | 临时根放空 `zz-orphan-check.mjs`，`--root=<fixture>` | 1 并点名未归类 | **exit 1**：`✗ 未归类 1 条：- zz-orphan-check.mjs：不属于任何一类` |
| R4-正 | 同一夹具改名 `zz-orphan-test.mjs` | 0 | **exit 0**：`A_auto 1`、`✓ 全部归类` |

反向用例覆盖 4 个脚本（docs-check / law-check / ci-coverage / probe-inventory），每个都能红、正控制都能绿；`probe-inventory` 的 `--root` 只换扫描目录、B/D 类仍读真仓库根，与设计 §3 的边界一致（未误退 2）。

## 7 耗时预算（05 §3 批次闸门）

05 §3 的判据是「推门总耗时增量 ≤ 60 秒」。第 2 项五项两轮实测：

| 命令 | 第一轮 ms | 第二轮（2 次取小）ms |
| --- | --- | --- |
| `node scripts/law-check.mjs` | 2785 | 2264 |
| `node scripts/ci-coverage-check.mjs` | 243 | 140 |
| `node scripts/probe-inventory-check.mjs` | 641 | 376 |
| `node scripts/version-check.mjs --tag v0.9.1`（manual，不进推门） | 336 | 228 |
| `node scripts/docs-check.mjs` | 853 | 776 |
| **合计** | **4858** | **3784** |

推门实际增量（law + ci-coverage + probe-inventory + docs-check，version 属 manual）第一轮 **4521 ms**、第二轮 **3556 ms**。**结论：3.6–4.5 s ≤ 60 s，PASS，余量约 13 倍。**

## 8 可回退（05 §6 `NUMA_GATE_DISABLE`）——**FAIL**

| 门禁 | 环境变量实测值 | 期望 | 实测 | 判定 |
| --- | --- | --- | --- | --- |
| `probe-inventory` | `probe-inventory` | 打印一行跳过并退 0 | exit 0，`已按 NUMA_GATE_DISABLE 跳过 probe-inventory` | **PASS** |
| `law-check`（`law-check`/`law` 都认） | `law-check` | 打印一行跳过并退 0 | exit 0，`[SKIP] core-ui：已按 NUMA_GATE_DISABLE 跳过`；`结论：通过（0 违规 / 0 警告）` | **PASS** |
| `ci-coverage` | `ci-coverage` | 打印一行跳过并退 0 | exit 0，`已按 NUMA_GATE_DISABLE 跳过 ci-coverage`（`--json` 也走这条路） | **PASS** |
| `docs-check` | `docs-check` | 打印一行跳过并退 0 | **exit 1**，仍输出 2 条违规，**无跳过行** | **FAIL** |
| `version-check` | `version-check`、`version`（gate.json 门禁名） | 打印一行跳过并退 0 | **exit 1**（版本不一致），**无跳过行** | **FAIL** |

**失败项完整复现输出（docs-check）：**

```
PS> $env:NUMA_GATE_DISABLE='docs-check'; node scripts/docs-check.mjs --root <临时夹具根>
docs-check（规则：code-path、link）扫描 1 篇文档
  docs/zz-drift.md:3  [code-path] "src/core/not-exist-zz.ts" — 文件不存在
  docs/zz-drift.md:3  [link] "./nope.md" — 链接目标不存在（按文档所在目录解析）
基线：冻结 0 条，过期 0 条
结果：检查 2 处、2 条违规 → FAIL
exit=1
```

**失败项完整复现输出（version-check）：**

```
PS> $env:NUMA_GATE_DISABLE='version-check'; node scripts/version-check.mjs
tag：v0.8.1（来源：git describe），期望版本：0.8.1
  root      0.9.1  ✗
  desktop   0.9.1  ✗
  ui-shell  0.9.1  ✗
  packages  93 个包 0.9.1  ✗
✗ 版本不一致（tag v0.8.1 → 期望 0.8.1）：
exit=1
```

**代码定位（文件:行号，实读确认）**：

- `scripts/docs-check.mjs` 全文 368 行，`Select-String NUMA_GATE_DISABLE` **0 命中**；参数解析 `scripts/docs-check.mjs:250-271`（`parseArgs` 只认 `--json`、`--rule`、`--root`），入口 `:273`。脚本连门禁名常量都没有，环境变量无处生效。
- `scripts/version-check.mjs` 全文 190 行，`Select-String NUMA_GATE_DISABLE` **0 命中**；用法串 `scripts/version-check.mjs:25`（只列 `--json`/`--tag`/`--root`），参数解析 `:42-55`，退出 `:190`。同样无门禁名、无跳过分支。

**修复建议（四样齐全）**：`scripts/docs-check.mjs` 在 `parseArgs` 前加统一开关（门禁名建议 `docs`，与 `gate.json` 的 gate key 一致；或同时认 `docs-check`），命中打印「已按 NUMA_GATE_DISABLE 跳过 docs」并 `process.exit(0)`；`scripts/version-check.mjs` 同理加门禁名 `version`（另认 `version-check`）。两处都应在自测里补一条「命中开关退 0 且有跳过行」的断言，否则下次还可能漏。

**备注**：这两个缺口作者已在 `verification/batch0/README.md:90` 与 `:127` 自认（「第 2 批待补」）。按 05 §6 的措辞仍是本批 FAIL；若按「本批只做 L0–L2、回退开关属加固」处理，需要 lead 明确豁免，否则不能算本批退出条件全绿。

## ③ 没跑 / 跑不了的项

1. **真 GitHub Actions**：不联网，无法触发 `verify.yml`/`release.yml` 的真实 runner。本报告只做静态核对：YAML 语法（用仓库 `yaml` 包解析）、命令串落点、`fetch-depth`/`NUMA_LAW_BASE` 是否存在。CI 上「law 在浅克隆里能否取到 base」「continue-on-error 的实际行为」都没跑。
2. **`check:ui` / `check:ui:e2e` / `check:p0` 全量**：需要界面构建产物、真 Chromium/Electron、真沙箱环境，本批未改这些面，且任务书未列入本批测试项，未跑。
3. **`docs-check` 规则 3（术语）与规则 4（AGENTS 预算）**：脚本只实现 `code-path`/`link` 两条，属设计「第二批」，不属本批判据。
4. **`law-check` 的 `loop-owner` 在真实 PR 浅克隆场景**：本地 `dev` 基准可用（实测 PASS），浅克隆 base 缺失退 2 的分支只由作者自测覆盖，本次没造浅克隆。
5. **test 项 8 的「源码探针 unreadable 分支」等边界**：Windows 上难造，未跑。

## ④ 基线对比结论

- 基线 `failures.before = []`，本次全量 `check-core` 失败清单 `= []`，**失败集合一致，变化条数 0**。
- 探针总数：基线 core 11 → 本次 16（新增 5 条自测全部自动发现），与基线 `after.core = 16` 完全吻合。
- 未发现「新门禁引入导致旧探针变红」的情况。

## ⑤ Git 卫生自证

- 全程未执行 `commit` / `checkout` / `stash` / `reset` / `git clean` / 任何强删。
- 所有临时夹具建在 `%TEMP%\numa-batch0-tester\`（`C:\Users\waq\AppData\Local\Temp\...`，工作区外），仓库内未写任何文件；测试后已清理。
- 工作树 `D:\dsc\.worktrees\batch0` 的 `git status --porcelain` 在本会话开始与结束时**逐行相同**（16 个 `M` + 18 项 `??`，全部是作者本批的在途文件，没有一个测试产物）：
  - 结束快照与开始快照一致；`artifacts/` 不存在（`Test-Path artifacts` = False）。
- 唯一新写文件是本报告 `D:\dsc\docs\research\harness-engineering\numa\design\verification\batch0\tester.md`（该目录在 `D:\dsc` 里本身是未跟踪的 `docs/research/`，主仓 `fix/desktop-dsc-home` 的既有改动未被触碰，本会话未对 `D:\dsc` 做任何 git 操作）。
- 未碰 `~/.dsc`；未联网。

## 附：本次测试的命令清单（可复现）

```powershell
cd D:\dsc\.worktrees\batch0
# L0（五条 × 两种跑法）
node scripts/check-core.mjs probe-inventory-check-test.mjs
node scripts/probe-inventory-check-test.mjs
node scripts/check-core.mjs law-test.mjs
node scripts/law-test.mjs
node scripts/check-core.mjs ci-coverage-check-test.mjs
node scripts/ci-coverage-check-test.mjs
node scripts/check-core.mjs version-check-test.mjs
node scripts/version-check-test.mjs
node scripts/check-core.mjs docs-check-test.mjs
node scripts/docs-check-test.mjs
# L1
node scripts/law-check.mjs; node scripts/law-check.mjs --json
node scripts/ci-coverage-check.mjs; node scripts/ci-coverage-check.mjs --json
node scripts/probe-inventory-check.mjs; node scripts/probe-inventory-check.mjs --json
node scripts/version-check.mjs --tag v0.9.1; node scripts/version-check.mjs --tag v0.9.1 --json
node scripts/version-check.mjs   # 预期 1
node scripts/docs-check.mjs; node scripts/docs-check.mjs --json
# npm 入口
pnpm run law; pnpm run ci-coverage; pnpm run probe-inventory; pnpm run docs-check; pnpm run check:p0-list
# 回归
node scripts/check-core.mjs --list
node scripts/check-core.mjs        # 16/16 通过（110.6s）
# 回退开关
$env:NUMA_GATE_DISABLE='probe-inventory'; node scripts/probe-inventory-check.mjs
$env:NUMA_GATE_DISABLE='law-check';      node scripts/law-check.mjs
$env:NUMA_GATE_DISABLE='ci-coverage';    node scripts/ci-coverage-check.mjs
$env:NUMA_GATE_DISABLE='docs-check';     node scripts/docs-check.mjs --root <fixture>   # 实测 1，应 0
$env:NUMA_GATE_DISABLE='version-check';  node scripts/version-check.mjs                  # 实测 1，应 0
```
