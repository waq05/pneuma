# numa 改进方案验证

对象：`docs/research/harness-engineering/numa/improvements.md`（257 行 / 正文 19 条）。
只读核验，未改任何源码。仓库：`D:\dsc` @ `fix/sandbox-fold-injection` / `8baaf5d9`（工作区有他人在途改动，未触碰）。

## 0 判定

**有条件交付。** 方向可执行、`/doctor --bundle` 缺陷成立；但证据与结构有 6 类硬伤，改完 §4 第 1–4 项才能交付。

判定依据：
- 19 条的"改哪个文件 + 怎么验收"基本齐全，P0/P1 没有只有方向没有动作的条目。
- 2 条抽检断言失实：P0-2 的引用者统计、harness 侧证据的行号/行数。
- 1 处数字算错（1.1 的 219/45），2 条建议在 §5 批次表里没有归属（1.5、4.5）。
- 1 条验收只写"夜跑绿即通过"，与文首"判据一律是命令加退出码"自相矛盾。
- "不要抄"九条与基础设施代价披露合格，不需要重写。

## 1 现状断言抽检（10 条）

| # | 断言 | 判定 | 证据与说明 |
| --- | --- | --- | --- |
| 1 | `src/core/` 不出现 ink/electron/react，只在 `development.md:45-46`，`scripts/` 零命中 | PASS（附注） | `src/core/**/*.ts` 的 import/require 零命中（只在无 import 的注释里出现，如 `diff-text.ts:5`、`dock-browser.ts:8`）。原句是"scripts/*.mjs 没有一条断言这件事"，成立；字面 grep 不成立（见说明 1）。 |
| 2 | 三条 `*-check.mjs` 没有任何引用者 | **FAIL** | `settings-sections-check.mjs` 被 `desktop/shots/_battery.mjs:9` 引用，另有 3 份 docs 与 development-log 多处。结论"不在任何门禁"仍成立（见说明 2）。 |
| 3 | `AGENTS.md:7` 写"check:all 归 CI"，`verify.yml` 只跑三条 check | PASS | `AGENTS.md:7` 原文"全量 `pnpm run check:all` 归 CI"；`verify.yml` 实跑：推门 `typecheck`+`check:style`（`:50-53`），夜跑 `check:core`（`:117`）+`check:ui`（`:122`），其余六条 check 均未出现。 |
| 4 | `/doctor --bundle` 声明 300 行、实际只取 200 行、不读磁盘 | PASS | `bundle.ts:21` `LOG_TAIL_LIMIT = 300`；`doctor/index.ts:183` `log?.tail(300)`；`log/index.ts:48` `TAIL_MAX = 200`，`:188-192` 从 `ctx.logger.buffer` 切片并被 `Math.min` 截到 200。缺陷成立。 |
| 5 | 可复用的 `plugin-dep-graph.mjs:39-44` 说明符正则 | PASS（附注） | `:39-44` 确有 `IMPORT_PATTERNS` 四种静态写法；但正则只捕 `@pneuma/...`，抓 `ink`/`react` 要改捕获组（见说明 3）。 |
| 6 | `development.md:45-46` 三层铁律原文与引用一致 | PASS | `:45` "**内核不碰界面**。`src/core/` 里出现 `ink`、`electron`、`react` 就算越界；"逐字一致。`:46` 已是第 2 条铁律，严格说铁律 1 只在 `:45`。 |
| 7 | `release.yml:142` 是 `--publish never`，桌面端无 `publish` 段 | PASS | `release.yml:142` `pnpm exec electron-builder --publish never`；`desktop/electron-builder.yml` 全文 38 行（与建议所称一致），无 `publish` 字段。 |
| 8 | `package.json` 是否已有建议要"新增"的脚本名 | PASS | 建议新增的 17 个文件名/脚本名（check-core-boundaries、perf-bench、docs-check、release-preflight 等）在 `scripts/` 与 `package.json:26-42` 均不存在，也没有 `prepare`。无重复建议。 |
| 9 | `_check-runner.mjs:95` 放进 `scripts/` 且以 `-test.mjs` 结尾就自动进门禁 | PASS | `discover()` 在 `:95-100` 按后缀扫 `scripts/`；`check-core.mjs:25` 收非 `ui-*` 的 `-test.mjs`，`check-ui.mjs:40` 收 `ui-*` 的 `-test`/`-e2e`。细节：`*-e2e.mjs` 默认档不跑，只随 `--e2e` 跑。 |
| 10 | 引用的 codex/ZCode/DSH 证据抽 3 条核对 | **FAIL** | ZCode `audit-conversation-session-case-coverage.mjs:2156-2181` 与 DSH `benchmarks/support/calibration.ts:4-6` 都对得上；codex 的"25 行脚本"实际 91 行，另有一条 DSH 行号错（见说明 4）。 |

合计：**8 PASS / 2 FAIL**（第 1 条按字面为 FAIL、按原句为 PASS，未计入 FAIL）。

抽检补充说明：
1. 第 1 条字面不成立的原因：20+ 个脚本 import ink/react（界面探针自己渲染）；且 `scripts/dock-browser-test.mjs:195` 对单个 `src/core/dock-browser.ts` 有"不许 import"的静态断言。若父任务按字面"零命中"判，此条应记 FAIL。
2. 第 2 条引用者清单：`desktop/shots/_battery.mjs:9`、`docs/archive/ui-shell-parity-audit.md:338`、`docs/archive/dock-browser-control.md:143`、`docs/superagent-design.md:1141`、`development-log.md` 多处。`_battery.mjs` 是手跑临时电池，无引用者，所以"无门禁引用"的结论不变，只需改措辞。
3. 第 5 条：`plugin-dep-graph.mjs:21-22`（core 禁相对 import packages）、`:24`（不要两处各写一份判据）引用准确；复用只能是"四种写法的形状"，不是正则照搬。
4. 第 10 条附带：DSH `run-gates.ts:388-405` 是 `ciSharedStaticGates` 列表，`verify-client-domain-graph` 实际在 `:352-356`；建议引用的 codex 行区间 `:16-21`/`:32-41` 内容本身正确。
5. 抽检外的正向核对：`AGENTS.md` 实测 2302 字符（去空白 2001），与 3.2 引用一致；`host-methods.ts:25`/`:128`/`:131` 与 3.4 引用一致；4.1 的 `loop.ts:355`、`events.ts:159-160`、`usage-log.ts:68-76`、`host-stdio/index.ts:37` 全部存在，该条可执行。

## 2 可执行性问题

- **覆盖面合格**：11 条 P0/P1（1.1、1.2、1.3、2.1、2.2、2.3、2.4、3.1、3.2、4.1、4.2）全部写清"改哪个文件 + 怎么验收"，没有只有方向没有动作的条目。
- **表述不清 2 处**：① 2.2 "挂进 `check:core` 的前面"——`check:core` 是 `scripts/check-core.mjs` 脚本，要改 `package.json:35` 的命令串或改 `check-core.mjs`，建议写明改哪一处。② 2.1 说 `probe` job 补三段 check，但 `verify.yml:96-122` 只装依赖 + build 内核/壳，`check:plugin`/`check:remote` 是否需要 `ui-shell build` 前置未写。
- **验收方式不一致 1 处**：2.5（P2）写"夜跑绿即通过"，违背文首第 6 行"判据一律是命令加退出码"；"故意写脏文件让夜跑红"也无法本地自证。P0/P1 无此问题。
- **基础设施代价未发现隐瞒**：1.2 明确说不引独占 runner、先出数不判红；2.1 明写 CI 分钟数未知（§7 第 1 问）并给了分步方案；2.4 的 `npm view` 是唯一新增外部服务，已写明三态降级（通过/跳过 WARN/失败）；2.3 的 `prepare` 钩子摩擦也写了。
- **数字口径错误**：1.1 的"219 条被发现的""剩 45 个"算错——`scripts/*-test.mjs` 208 条 + `ui-*-e2e.mjs` 7 条 = 215 条被自动发现（11 个 `*-e2e.mjs` 里 4 个非 ui- 不进发现），`280 - 215 - 16 = 49`，不是 45；其把 11 个 e2e 全算进来了。不影响"三条孤儿探针"的结论。
- **"不要抄"九条合格**：9 条都给了具体理由与数字（683 TS 文件、2 个 workflow、1764 条快照、2359 行 policy、1762 行 run-gates、无第二套构建、无更新通道），没有"太重了/不合适"式空话。

## 3 编号与结构

- 正文 19 条与声称一致：P0 3 / P1 8 / P2 8。
- §0 一页结论只列 9 条（3/3/3），未注明"精选"，与正文 19 条容易被读成矛盾。
- §5 批次表只覆盖 17/19，缺 1.5、4.5（见下表）。
- §7 三个拍板问题与正文对得上：Q1→2.1 CI 预算、Q2→1.2 阈值判红、Q3→2.4 与 §6 第 6 条自动更新，无悬空问题。

| 条目 | 级别 | §5 归属 |
| --- | --- | --- |
| 1.1 探针孤儿台账 | P0 | 第 1 周 |
| 1.2 性能基准 | P1 | 第 4 周（--write）/ 第 5–6 周（--check） |
| 1.3 bug 台账关联 | P1 | 第 4 周 |
| 1.4 上下文快照 1 条 | P2 | 第 5–6 周（可选） |
| 1.5 异常/边界 24 格 | P2 | **缺失** |
| 2.1 CI 覆盖核对 | P0 | 第 1 周（①）/ 第 3 周（②③） |
| 2.2 架构铁律脚本化 | P0 | 第 1 周 |
| 2.3 本地钩子 | P1 | 第 3 周 |
| 2.4 发布 preflight + 回滚手册 | P1 | 第 3 周 |
| 2.5 工作区干净检查 | P2 | 不成批，随时 |
| 3.1 文档事实检查 | P1 | 第 4 周（脚本）+ 第 1 周（三处漂移） |
| 3.2 AGENTS.md 字数预算 | P1 | 第 4 周 |
| 3.3 规格 ↔ 测试台账 12 条 | P2 | 第 5–6 周（可选） |
| 3.4 协议白名单运行时探针 | P2 | 不成批，随时 |
| 4.1 四条流水补 tn/callId | P1 | 第 2 周 |
| 4.2 诊断包读磁盘日志 | P1 | 第 2 周 |
| 4.3 traceId 格式 | P2 | 不成批，随时 |
| 4.4 usage 行契约探针 | P2 | 第 5–6 周（可选） |
| 4.5 失败产物喂给 agent | P2 | **缺失** |

## 4 必改清单

1. `improvements.md:40`（1.1 现状）与 `:13`（P0-2 一页结论）：把"除了自己，没有任何脚本、package.json、CI 引用"改成"没有任何门禁引用"，并删掉"全仓只命中自身与 development-log.md"这句——`desktop/shots/_battery.mjs:9` 及 3 份 docs 有引用。
2. `improvements.md:40`：`219 条被发现的`→215，`剩 45 个`→49（208 test + 7 ui-e2e；11 个 e2e 里 4 个非 ui- 不进发现）。
3. `improvements.md:225-237`（§5）：补 1.5、4.5 的批次归属，或明写"本期不做/待定"；否则 19 条里 2 条没有落点。
4. `improvements.md:127-129`（2.5 验收）：补一条可本地执行的命令与退出码（例如临时 HOME 下跑一条会写脏仓库的探针，再断言 `git status --porcelain` 非空），否则与第 6 行总口径冲突。
5. `improvements.md:102`：codex 边界脚本"25 行"实际 91 行；DSH `run-gates.ts:388-405` 应改为 `:352-356`（`verify-client-domain-graph` 在 `:356`）。
6. `improvements.md:105`：把"现成的正则可复用"改成"四种静态写法的形状可复用，捕获组要换成通用说明符"，避免照抄 `@pneuma/` 正则后抓不到 `ink`/`react`。
7. `improvements.md:135`（3.1 漂移③）：`docs/development.md:15-16` 实际是 `:15-17` 三条链接（testing-101.md / testing-design.md / testing-detailed-design.md），三份都不存在，建议三处一起写。
8. `improvements.md:8-26`（§0）：9 条摘要标注"优先条目"，或按 3/8/8 补全，免得与正文 19 条对不上。
