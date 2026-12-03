# 详细设计收口核对

> 核对对象：`re-review-test.md`（6 条必改）、`re-review-quality.md`（8 条必改）；被核对 `01-test-bench.md`（320 行）、`02-quality-cicd.md`（340 行）；交叉核对 `README.md`、`03-spec.md`、`04-observability.md`、`05-acceptance.md`。
> 方法：逐条对文 + 实读源码（`package.json`、`verify.yml`、`_check-runner.mjs`、`check-core.mjs`、`check-ui.mjs`、`plugin-registry.ts`、`microcompact.ts`、`desktop/electron/main/index.ts`）+ 按 02 的口径独立复扫一遍 invoke 计数。只读，只新建本文件。

## 0 总判定

**有条件交付。** A 组 6 条全闭环，B 组 8 条闭环 7 条（B3 只做了一半）；但五册之间有 4 处硬冲突，全部落在 02/04/05 与 01 的交界，修完即可交付，不需要重审全文。

一句话：两份分册自己的账已经对上，出问题的是册与册之间——同一个 `report.json` 有两个写者、同一批 e2e 有两个执行位置、验收底数还停在 208。

核对边界：

- 能自证的：A/B 两组每条引用的文档行号与源码行号，逐条读盘核对；02 的 192 条 invoke 我按同范围独立复扫到 814 个文件、192 条字面量、89 条跨行，接收者计数逐个对上。
- 没能自证的：Q1 的 634/374 告警数需要 oxlint，本机 `package.json` 未收这个依赖，装不上就没法复跑；只确认了算术自洽（191+93+48+28+14=374、230−1=229）与文件数量级（同口径 `git ls-files` 数到 1232，声明 1252）。

## 1 A 组（01 的 6 条）：闭环表

| # | 必改项 | 现文位置 | 判定 | 证据 |
| --- | --- | --- | --- | --- |
| A1 | T8 场景可复制、断言真清 | `01:229-235,242,250` | 闭环 | 配置四键齐（`enabled/keepRecent/minSaveTokens/minFreePercent`），`minFreePercent:0` 显式；形状对 `plugin-registry.ts:310-339`（`version/entries/file/disabled/config`）与写入口 `:362-378`；三个值都在 `index.ts:80-83` 区间内，`clampInt`（`src/core/clamp.ts:14-17`）对 0 返回 0、不会被打回默认 25；流程③断言「至少一条工具结果被换成 `CLEARED_TOOL_RESULT_PREFIX`」，边界表也把 `microcompactApplied:false` 判失败 |
| A2 | 整轮 `report.json` 与原子写 | `01:28,76,89` | 闭环 | 路径已改成 `artifacts/<runId>/report.json`（§2.3 形状，含 `stage/ok/gates[]`），两份产物都 `.tmp`+rename；「第一个 gate 初始化、后续只替换自己那条 `gates[i]`」写在流程⑧；自测④同时断言顶层与探针级两份 |
| A3 | `runSequential` 只剩 return | `01:66` | 闭环 | 写死 `return (await runPool(...)).failed`，尾 40 行打印「移进 `runPool` 收尾」；源在 `_check-runner.mjs:157-161`，返回数字在 `:167`，与 `check-core.mjs:39`/`check-ui.mjs:54` 的 `=== 0` 对得上；只余「return。；参数」一个标点错 |
| A4 | T7 的 219 → 215 | `01:198,204,309` | 闭环 | 全文已无 219；三处都写 215，「另 4 条不进门禁的 `-e2e`」单列 |
| A5 | X1 空集退 0 | `01:302,314` | 闭环 | 写明 `--affected` 选 0 条时打印「无相关探针，未运行」并退 0，不落进 `check-core.mjs:30-33`、`check-ui.mjs:45-48` 的退 2；两个源码行号实读无误 |
| A6 | T9 ⑤ 判据与 platforms | `01:41,261,268,270,284` | 闭环 | ⑤ 改成「两个总闸都不收」＝不被 `check-core`/`check-ui` 自动发现，`plugin-swap-e2e`→`check:plugin`、`remote-e2e`→`check:remote` 不再自相矛盾；T9 取 T1 `--json` 的 `platforms` 键（`01:41`，自测 `:285`、验收 `:286`）；`dsh-real-package-e2e` 挂 `check:dsh`、`dsh-real-plugin-check` 本就在 `check:dsh`（`package.json:34`），两处口径一致 |

两点旁注（不影响判定）：`01:41` 的 `platforms.win32: 2` 与 02 计划给 6 条打标对不上，属示例数字；`01:66` 的接口签名没有 `extraEnv`，而 `01:105` 说 `runPool` 多这个字段。

## 2 B 组（02 的 8 条）：闭环表

| # | 必改项 | 现文位置 | 判定 | 证据 |
| --- | --- | --- | --- | --- |
| B1 | Q1 分母统一 | `02:22,50,53` | 闭环 | 全文只有一个 634（`:22` 首次全量），冻结分母 374 / 229 文件（230−1）；分项 191+93+48+28+14=374，加得上；命令 `pnpm dlx oxlint@1.94.0 -c .oxlintrc.json --format json` 与「1252 个文件」同段。本地没装 oxlint，告警数无法复跑，只能确认算术自洽；同口径 `git ls-files` 数到 1232 个在库文件，与 1252 同量级 |
| B2 | push 的 base | `02:49,67,70` | 闭环 | Q1 与 Q2 两处都写：PR 用 `pull_request.base.sha`、push 用 `github.event.before`、全零回退 `origin/dev`、本地缺省 `dev`，两条都取不到才退 2 |
| B3 | `check:p0-list` 与三步落点 | `02:100,115,122`；`README:44` | **部分** | 02 侧定死 `"check:p0-list": "node scripts/check-p0.mjs --list"`，`lint`/`law`/`ci-coverage` 三步点名到 `verify.yml` core job 的 `:52-53` 排版闸门之后；但 README §2.2 仍是 `node scripts/check-p0.mjs --list`，没同步成 `pnpm run check:p0-list`，「一份口径」没做到（反查仍能命中，不会红） |
| B4 | 规则③ 收口 | `02:83-98,100,129` | 闭环 | 规则③限定「台账内条目」，未登记的 manual 只列不判红；台账 7 条（`:89-95`）都有非空 `reason`/`ref`；re-review 点名的 `core/ui/plugin/dsh` 仍未登记，按新规则首跑不红 |
| B5 | 夜跑拆两个 job | `02:123` | 闭环 | `probe` 25 分钟 + `plugin` 20 分钟并行，写明 probe 从 8 分钟涨到约 15 分钟、wall clock 15 分钟在 30 分钟内；同一句又写「把 `verify.yml:101` 的 30 分钟留在 probe job 上」，25 与 30 并存属措辞残留 |
| B6 | 动态调用登记 | `02:64,66` | 闭环 | `desktop/electron/main/index.ts:845` 已进 `manual-confirm.json` 名单；动态 10 处逐条列名，我逐条读盘核对十个行号全对（含 `presets.tsx:78`、`models.tsx:418`、`ChatPage.tsx:68`） |
| B7 | `check:all:legacy` 豁免 | `02:100,129,326` | 闭环 | 规则①写明 `check:all` 与 `check:all:legacy` 都豁免；自测七例含「`check:all:legacy` 不判孤儿→0」 |
| B8 | 192 的调用口径 | `02:58,66` | 闭环 | 192 = 相邻 103（channel 46 + native 25 + ipcRenderer 17 + protocol 12 + client 2 + `getHostNative()` 1）+ 跨行 89。我按同范围独立复扫：814 个文件、192 条字面量、89 条 `.invoke` 起行，六个接收者计数逐个对上；10 处动态行号全部为真。复跑入口只在 `:58` 以 `--stats` 暗示，没写成一行可直接粘贴的命令 |

小结：B 组唯一没闭环的是 B3 的 README 半边——它不会让 CI 红（反查按「脚本名 + 参数」仍能命中），但两处写法不一致，下一批改文档时必然再对一次账。

## 3 C 组（五册交叉一致性）：逐条 PASS/FAIL

- **C1 PASS**：`stage` 只有 push/nightly/manual（`README:59`、`02:118/122/310`、`01:66`），02 明写不新增 `release`，全册找不到第四个取值。
- **C2 FAIL**：`status` 五值在 `README:83`、`01:67`、`02:311`、`04:172` 一致；但 `probes[]` 归属三方打架。
  - 冲突一：`02:311` 说 gate-run 的 `probes[]` 一律填 `[]`，`04:178` 却说 `artifacts[]` 只由 gate-run 填进 `probes[]`。照 02 实现，04 的 `artifacts` 永远没地方放；照 04 实现，02 那句要改。
  - 冲突二：`04:182` 说门禁级 `report.json` 只由 `gate-run.mjs` 写，而 `01:76` 让 T2 的 runPool 先写、gate-run 后再接管。这两份设计对「现在谁产出这份文件」给了相反答案。
- **C3 PASS**：根 `README.md` 归 `readme-test.mjs`（`03:168/173`、`04:257`），`docs-check` 不含它。`04:257` 把范围写成「只有 `docs/**/*.md`」，漏了 03 里的 `AGENTS.md`，措辞不严，不是冲突。
- **C4 PASS**：`NUMA_GATE_DISABLE` 在 `01:30`、`02:317/325`、`03:14`、`04:253`、`05:81` 都有，语义一致（打印一行 + 记 `skipped` + 不许静默）。
- **C5 PASS**：`01:28` 的 `ensureRunId` 在 `_check-runner.mjs`、`04:62/184` 的 `resolveRunId` 在 `src/core/run-id.ts`、`04:184` 让 `check-core`/`check-ui`/`gate-run` 入口先生成；三处都按「`NUMA_RUN_ID` 有值沿用」写，能共存，但没写清谁是兜底，需一句收敛。
- **C6 FAIL**：
  - ① `05:19/65` 还写「208 条探针」，`01:10-11` 的底数是 280 总数 / 215 自动发现，数字直接冲突。
  - ② 执行位置：`01:268/270` 说 7 条 `ui-*-e2e` 与 `remote-e2e` 夜跑，`02:113/116` 与 `README:47` 都记成 manual。
  - ③ `02:122` 的「阶段二组成」不含 `bugs`/`coverage`/`perf-bench`/`context-snapshot`（`01:189/219/167` 分别挂了前三条，T8 只给门禁名见 `01:227`），也不含 `audit`——与 `02:117` 自己的「audit 夜跑」和 `:310` 的「all = 三档并集」互斥。
  - ④ T8 只写了门禁名（`01:227/251`），没写 stage，「已挂到执行位置」这条 DoD 验不了。

## 4 残余问题

**阻塞交付（4 条，全是册间口径）：**

1. **C2 的 `report.json` 归属**：先定「谁写门禁级报告、`probes[]` 由谁填」，再把 `01:76`、`02:311`、`04:178/182` 三处改成同一句。不修就实现不出一个自洽的产物链。
2. **C6-① 验收底数**：`05:19/65` 的 208 改成 01 的口径（280/215），或者删掉具体数字改为引 `01` §0。验收项写错数，DoD 第 7 条没法判。
3. **C6-② 执行位置**：`ui-*-e2e` 与 `remote-e2e` 到底夜跑还是手动，`01:268/270`、`02:113/116`、`README:47` 三处对齐。现在照 01 做会多跑、照 02 做会漏跑。
4. **C6-③ 阶段二组成**：把 01 已挂的 `bugs`/`coverage`/`perf-bench`/`context-snapshot` 与 02 自己的 `audit` 补进 `02:122`，或改掉 `:310` 的「all = 三档并集」。现在照 `02:122` 实现，这几条新门禁进了 `gate.json` 也不会被 `gate-run all` 调度。

**不阻塞（顺手改，6 条）：**

5. `README:44` 同步成 `pnpm run check:p0-list`，与 `02:115/122` 一份口径（B3 的另一半）。
6. `02:123` 删掉「把 30 分钟留在 probe job 上」或把 25 改成 30，别两个数并存。
7. `C5` 补一句「入口先生成、runner 兜底」，三个生成点就有了主次。
8. `04:257` 的范围补上 `AGENTS.md`，与 `03:173` 对齐。
9. `01:41` 示例里的 `platforms.win32: 2` 与 `02:139` 计划给 6 条打标对不上，建议标「示例」以免被当实测。
10. `01:66` 的「return。；参数」标点，以及 T3 说 `runPool` 多一个 `extraEnv`（`01:105`）、`01:66` 签名里没有它。
