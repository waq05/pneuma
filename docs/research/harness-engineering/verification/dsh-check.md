# DSH 四篇研究文档 · 独立验证

> 历史记录说明：本报告的节号引用基于**修正前**的 `dsh/03-spec.md`（当时只有四节）。修正后该文件已补齐为七节，原 `§2.3~§2.8` 分别变为 `§4.1/§4.2/§5.1/§6.1~§6.3`，对照见 `dsh-struct-fix-log.md`。本报告正文保持当时口径，不回改。

验证对象：`01-test-bench.md`、`02-quality-cicd.md`、`03-spec.md`、`04-observability.md`。
源码：`D:\deepseek-harness\deepseek-harness`，`master` @ `e8f7b93a34`（`0.2.2-rc.2`）。只读核对，未改原文。
方法与工具：`git grep` / `git ls-files` / `git show` 取行号；所有计数均为 `git` 索引口径（排除 `node_modules`、`tmp/`）。

## 0 总判定

**18 条抽检：16 PASS / 1 FAIL / 1 无法判定。整体可信度高，但抽检外另有 8 处事实/口径错误，不建议直接放行。**

- 四篇的核心结论都站得住：覆盖率四项 100%、基准 ×2×1.25、313 个快照场景、34 个 workflow、43 个 doc-sync 叶子、pre-commit 6 项、GitLab 只发 Python，均与源码一致。
- 硬伤集中在两类：**把"数字/命令名"写错**（`traceId` 0 命中实际 2 条、`check:coverage` 不存在、`383 个 workspace 包` 口径错、`82` 与 `85` 口径未写明），以及**版本/数量归属错**（invariant 删除版本、doc-sync 叶子 50 vs 43、pre-commit 4 项 vs 6 项）。结论层不受影响，但这些是"可被一句话推翻"的证据句，必须改。
- 四篇之间没有互相矛盾到"结论互斥"的程度：强制/嘱咐边界、观测性模型、覆盖率门禁三处方向一致，数字不一致的共 4 处（见 §2）。

## 1 证据抽检明细（18 行表）

| # | 篇/位置 | 断言 | 判定 | 核对结果与出处 |
|---|---|---|---|---|
| 1 | 01 §1.2 + 证据#2 | `vitest.config.ts:419-431` 是 perFile + 语句/分支/函数/行四项 100%，无降级开关 | PASS | 实测 `vitest.config.ts:426-430`：`perFile: true` + `statements/branches/functions/lines: 100`；419-422 为注释，419-431 的区间引用可接受 |
| 2 | 01 §1.5 + 证据#16 | 阈值 = 参考机毫秒 × CI 缩放 2 × 波动余量 1.25，常量在 `calibration.ts:4-6` | PASS | `benchmarks/support/calibration.ts:4` `CI_TIME_SCALE = 2`；`:6` `PERFORMANCE_BUDGET_HEADROOM = 1.25`；`:14` `Math.ceil(expectedMs * 2 * 1.25)` |
| 3 | 01 摘要6 + §3.1 + 证据#36 | 313 个 `snapshot.yml`、1974 个提交文件、4 个顶层目录、3 个 driver | PASS | `git ls-files snapshots \| grep '/snapshot.yml$'` = 313；`git ls-files snapshots` = 1974；顶层为 `acp/sdk/session/web`；driver 为 `acp.snapshot.ts`、`sdk.snapshot.ts`、`headless.snapshot.ts` 共 3 个 |
| 4 | 02 §1.5 + 证据#27 | `release-publish.yml:149` 的 publish 作业挂 `npm-publish` 环境（人工审批），是唯一能写注册表的作业 | PASS | `.github/workflows/release-publish.yml:148` 注释"only job … write to the registry"；`:149` `environment: npm-publish`；`:147-148` 说明审批与允许 tag 在 environment 上 |
| 5 | 02 §1.7 + 证据#33-35 | 回滚脚本不加 `--execute` 只预览、只回写 feed YAML、永不动 tag | PASS | `rollback-desktop-channel.ts:16-21` 参数与 usage；`:45` 调 `rollbackDesktopChannel`；`:47` `tag: async () => { throw new Error('desktop rollback never changes tags') }` |
| 6 | 02 §2.3 + 证据#17/#21 | `.github/workflows/` 34 个 yml；单一必需检查 `all checks passed`（`ci.yml:558-575`）且 `needs` 列全阻塞作业 | PASS | 目录实测 34 个文件；`ci.yml:558-559` 作业名 `all checks passed`；`:575` `needs: [node-24, node-24-coverage, node-24-lint, node-24-bench, node-24-consumers, node-compat]` |
| 7 | 03 §1.2 + 证据#2 | `doc-sync` 展开 43 个叶子门禁（`run-gates.ts:844-907`，脚本内 43 个 `pnpmScript`/`pnpmExec` 调用） | PASS | `run-gates.ts:844-907` 区间内 `pnpmScript`/`pnpmExec` 恰好 **43** 次；函数返回数组闭合于 `:907` |
| 8 | 03 §1.7 + 证据#7-9 | 7 份常驻文档设词数上限，根 `AGENTS.md` 2080；超限与文件缺失都失败 | PASS | `scripts/doc-budgets.manifest.json:2-8` 共 7 条，`:2` `"AGENTS.md": 2080`；`verify-doc-budgets.ts:42` 超限失败文案（"raise ceiling requires justification in the PR"）、`:36` 文件缺失失败 |
| 9 | 03 §1.7 + §2.6 | 根 `AGENTS.md` 189 行 / 2077 词，上限 2080，余 3 词 | PASS | 实测 `git show AGENTS.md` 189 行、按空白分词 2077 词；`doc-budgets.manifest.json:2` 上限 2080 |
| 10 | 03 §1.6 + 证据#18 | `type-equiv.manifest.json` 有 589 条"文档块 ↔ 源码符号"映射 | PASS | `JSON.parse(git show scripts/type-equiv.manifest.json)` 的 entries 数 = **589** |
| 11 | 03 证据#35 | 升级指南：路径正则、frontmatter 键恰为 `description`+`kind`、`kind=upgrade-guide`、含 `Change`/`Migration`、英文 ≤500 词 | PASS | `verify-upgrade-guides.ts:25` 路径正则、`:39` frontmatter 键、`:40` kind、`:21` `sections: ['Change','Migration'], maxWords: 500` |
| 12 | 03 §1.5 + 证据#25-27 | 双语三件套 + 分节 hash + 结构签名；"绿灯只证明这一版被确认过，不证明确认得对" | PASS | `docs/i18n/README.md:10` 三件套、`:30-33` 门禁三项、`:44` 原文 "a green gate means the pair was confirmed consistent at these exact contents, not that the confirmation was sound" |
| 13 | 04 §1.2 + 证据#2 | 事件类型枚举集中在 `SessionEventMap` 一处，`types.ts:287` | PASS | `packages/core/session/src/types.ts:287` `export interface SessionEventMap {`，其后 `:294` `turn/start`、`:303` `turn/end` |
| 14 | 04 §1.3 + 证据#13-15 | logger 只有 error/warn/info/debug 四级（0-3）、默认阈值 INFO、默认 1000 条环形缓冲不落盘 | PASS | `vendor/cordis/src/logger.ts:13` `LoggerType`、`:22-27` `LoggerLevel {ERROR=0…DEBUG=3}`、`:155` `?? LoggerLevel.INFO`、`:195` `bufferSize = 1000`、`:213-225` 只 push/丢弃最旧 |
| 15 | 04 §1.1 + 证据#1 | 全仓 `traceId`/`spanId` 命中 0 条 | **FAIL** | `git grep traceId` = **2 条**：`scripts/persistence-developer.spec.ts:48`、`:53`（测试夹具里的 schema 字段名与 fixture 值）；`spanId` = 0；`tracer`/`startSpan` = 0。正确写法见 §4 |
| 16 | 04 §1.3 + 证据#16-18 | 只有启动失败才写 `$DSH_HOME/logs/startup-*.log`，目录 0700、文件 0600，报告头有凭据警告 | PASS | `startup-diagnostics.ts:40` 警告首行、`:58` `logs` 目录、`:61` `mkdir(..., mode: 0o700)`、`:62` `writeFile(..., { flag: 'wx', mode: 0o600 })` |
| 17 | 04 证据#29 | session-query 错误是 17 个稳定码的封闭集合 | PASS | `docs/subsystems/session-query.md:347-364` 逐条数 = **17** 个 `SESSION_QUERY_*` |
| 18 | 04 证据#1 后半 | OTel 只依赖 api-logs/sdk-logs/otlp-exporter-base，"没有 tracing SDK" | 无法判定 | 工作区 `**/package.json` 搜 `sdk-trace\|api-trace` = **0**，源码 `tracer` 0；但 `docs/dependency-catalog.json:4474` 记录已发布 `@deepseek-ai/dsh@0.1.5-rc.1` 安装树含 `@opentelemetry/sdk-trace 2.9.0`（`direct: false`）。两处口径冲突，不能断言"绝对没有"。另引 `otel/package.json:35-37` 不准：实际 `:35` api、`:36` api-logs、`:37` otlp-exporter-base、`:39` sdk-logs |

**计数：PASS 16 / FAIL 1 / 无法判定 1。**

## 2 跨篇矛盾与修正建议

### 2.1 门禁强度（01/02/03/04 四处）

- 01 §6.2、02 §4.1、03 §2.6 的边界一致：**强制 = lefthook hook + CI**；"选最小证据""跑完怎么报"是嘱咐。
- 只有 04 摘要第 6 条例外：它说"真正的强制面**只有** lefthook 的 6 个 pre-commit 检查和一条 pre-push typecheck"，把 CI 排除在强制面之外；而 04 自己 §4 的表把"合入前 GitHub CI"列为强制，01/02 也把 CI 三条必需检查列为强制。**建议改为**："本地强制面是 hook；合入前强制面是三条 `checks passed` + CI lane；其余是嘱咐。"
- 03 的"短是硬门禁、上限 2080"与 01/02 不冲突：它是 doc-sync 叶子之一，属于"CI static lane 强制"。

### 2.2 测试/门禁规模

| 数字 | 出处 | 实际 | 判定 |
|---|---|---|---|
| 313 个 `snapshot.yml` | 01 | 313 | 一致 |
| `82` 个 `verify-*.ts` | 01 §3.1/摘要3 | `scripts` 根目录 **82**（其中 **33** 个是 `.spec.ts`）；`scripts/**` 递归 **85**；非 spec **49/51** | 数字对得上"root glob"，但口径未写、且把测试文件算进"自校验脚本"不准确 |
| "doc-sync 约 50 个叶子" | 02 证据#16、§5 | 实际 **43**；03 写 43 且与源码一致 | **02 错**（03 对） |
| "50 余个 `verify-*` 门禁" | 02 证据#52 | 非 spec 的 verify-* 根目录 49、递归 51 | 可接受（"50 余"≈51），但与 01 的 82 不是一个口径 |
| 19 个具名聚合 | 02 | `run-gates.ts:19-38` 的 `Mode` union 恰 19 项 | 一致 |
| 43 个 doc-sync 叶子 | 03 | 43 | 一致 |

### 2.3 观测性：04 与 01/02 是否打架

**不打架。** 01 里出现的 "logged error event"（01:168）和 02 里的 "session log 重建"（02:222）指的都是 **session event log**，不是运行期 logger 或 trace；04 的模型（日志即链路、无 span）正好解释这两处。真正需要收窄的是 04 自己的绝对化表述：

- 04 §2.2 说"落盘的唯一路径是启动失败"，但非 logger 的落盘点至少还有：`packages/boot/plugin-manager/src/operations.ts:311-314` 与 `github-connection.ts:64-67`（写 `<dir>/.plugin-manager/logs/pnpm.log|git.log`）、`packages/experimental/liveshare/src/host/tunnel-worker.ts:82-83`（`tmpdir/tunnel.log`）、`apps/desktop/src/update-journal.ts:71` 与 `update-cleanup-log.ts:25`（Electron `logs` 目录 JSONL）。它们都不是 `ctx.logger`，所以结论仍成立，但"唯一"要加限定。

### 2.4 覆盖率：是否同一个门禁

**是同一个门禁，但 02 把命令名写错。** 两篇指的阈值都是 `vitest.config.ts:423-431`（perFile + 四项 100），执行入口是 CI coverage lane 的 `pnpm run test:coverage`（`AGENTS.md:88`）。`git grep check:coverage` 全仓 **0 命中**，`package.json` 只有 `test:coverage`。02 §2.2 的 "`check:coverage` 的阈值…" 属**命令名错误**。

### 2.5 其他跨篇/单篇事实错误

1. **01"383 个 workspace 包"口径错**：`packages/*/*/package.json` 实测 **374**；383 = 374 + `vendor/*` 的 9 个包。02 §7 写的 374 是对的。建议 01 改成"374 个 `packages/*/*` 包（加 `vendor/*` 共 383 个工作区成员）"。
2. **01 pre-commit 少算**：01 §2.1 表与证据#42 只列 4 项（lint/空白/翻译配对/vendor），§6.2 列 5 项；`lefthook.yml:5-32` 实际 **6** 项（还有 archived agent notes、pi-ai provider 元数据），02 §1.3 与 04 摘要 6 的"6 项"才对。
3. **04 invariant 删除版本归属错**：04 §1.5/§2.4/证据#33 说"在 0.2.0-rc.2 被整体删除"；但它引的指南原文（`docs/upgrade-guide/v0.2.0-rc.2/remove-runtime-invariants/guide.md:12-14`）写的是"**In v0.2.0-rc.2** 提供 `ctx.invariants`…**The next release** no longer publishes"，即 rc.2 时还在、下一版才删。当前 HEAD（0.2.2-rc.2）源码确已无 `InvariantRegistry`/`dsh-invariants`（仅存于归档 note 与指南），结论对、版本说错。
4. **02 灰度引用错行**：§1.6 把"10%→30%→100%"引到 `README.md:88`，原文在 `:86`；`:88` 说的是"执行时只改 `stagingPercentage`、降比例被拒"。证据表#32 写的 `:86-88` 是对的。

## 3 摘要层无证据支撑的条目

逐条对照各篇摘要与同篇证据表：

- **01**：#1 的"`vitest.web.perf`/`web-stress` 不在任何默认清单"没有证据行（§2.3 有说法，表里无行号）；#3 的"82 个 verify-*"证据表#13 只给了 `package.json:88-103`，未给计数口径；#3 的"383 个 workspace 包"（正文与 §3.1，非摘要句）与证据表方法不符。其余 6 条均可落到证据行。
- **02**：#6 的"10%→30%→100%（README.md:88）"引错行（见 §2.5-4）；其余 7 条均有证据行。
- **03**：8 条摘要全部能在证据表找到对应行（#1↔#2-6、#2↔#7-9、#3↔#10、#4↔#21-24、#5↔#25-28、#6↔#18、#7↔#7-11、#8↔#50-51），无空条。
- **04**：#1 的"`traceId`/`spanId` 命中 0 条"被 2 条实际命中否定；#5 的"runtime invariants 在 0.2.0-rc.2 删除"版本错；其余 6 条有支撑。

## 4 观测性三条强断言专项

### 4.1 "DSH 没有 trace/span"

- **信号**：`git grep spanId` = 0；`tracer|startSpan|startActiveSpan` = 0；工作区所有 `package.json` 搜 `sdk-trace|api-trace` = 0。
- **唯一的噪声**：`traceId` 2 条，全在 `scripts/persistence-developer.spec.ts:48,53`，是测试夹具里一个演示性 schema 字段，不创建 span。
- **OTel 依赖面**：`packages/telemetry/otel/package.json:34-42` 只有 `api`、`api-logs`、`otlp-exporter-base`、`resources`、`sdk-logs`、`core`、`otlp-transformer`；`packages/telemetry/otel/src/` 只有 `event-log.ts`、`event-transport.ts`、`index.ts`、`session-log.ts`、`transport.ts`，无 tracing 实现。
- **结论：成立**（无 trace/span 模型、无 span 创建点、无生产 tracing SDK）。**修正**：把"全仓 0 命中"改成"spanId/tracer 0、traceId 仅 2 处测试夹具"；若要更严谨，再补一句"`docs/dependency-catalog.json:4474` 记录历史发布产物安装树里出现过 `@opentelemetry/sdk-trace`（传递依赖），但工作区无直接依赖、源码无使用点"。

### 4.2 "运行期日志不落盘"

- **成立的部分**：`ctx.logger` 默认唯一 exporter 只把消息推进 1000 条 `buffer`（`vendor/cordis/src/logger.ts:213-225`），没有文件 exporter、没有 `logDir` 配置、没有 pino/winston、没有 `DSH_LOG`（唯一近似命中 `DSH_LOGICAL_SESSION_ACCESS`，是无关开关）。`$DSH_HOME/logs` 的唯一写入者是 `apps/cli/src/startup-diagnostics.ts:58-62`，只写启动失败报告（0600/0700）。
- **需要收窄的部分**：另外存在三种**非 logger** 落盘，04 的"唯一"表述把它们漏掉了：plugin-manager 的安装日志（`ops:311-314`、`github-connection:64-67`，`mkdtemp` 临时目录）、liveshare 隧道日志（`tunnel-worker:82-83`，`tmpdir`）、桌面更新审计（`apps/desktop/src/update-journal.ts:71`、`update-cleanup-log.ts:25`，Electron `logs` 目录）。
- **结论：核心成立**（agent 运行期 `ctx.logger` 的 warn/error 不落盘、进程外拿不到），但"落盘的唯一东西是启动报告"应改为"就 `ctx.logger` 与诊断报告而言"。

### 4.3 "没有 `dsh doctor`"

- `git grep -i doctor` = 3 条，全是测试里的变量名 `doctored`（`packages/extensions/cordis-host-runner/tests/sandbox.spec.ts:203-205`），没有任何 CLI/命令定义。
- `docs/cli-help.md:12-18` 的子命令清单只有 `plugin / acp / headless / sdk / sdk-minimal / web`（含根 `dsh`），无 `doctor`、`logs`、`sessions`。
- `git ls-files packages/runtime-diagnostics` = **0**（04 证据#33 正确）；`sessionQuery` 有 641 处引用，但它是 API 服务，不是子命令。
- **结论：成立**。

## 5 必改清单

1. **`04-observability.md` 摘要#1 / 证据#1**：`traceId`/`spanId` "命中 0 条" → `spanId`/`tracer` 0、`traceId` 仅 2 处测试夹具（`scripts/persistence-developer.spec.ts:48,53`），无 span 创建点。
2. **`04` §1.5/§2.4/证据#33**：invariant 注册表"在 0.2.0-rc.2 删除" → "v0.2.0-rc.2 仍提供，下一版起移除；当前 0.2.2-rc.2 已无源码"（依据 `guide.md:12-14`）。
3. **`04` §2.2**："落盘的唯一路径是启动失败" → 限定为 `ctx.logger` 与启动诊断；补 plugin-manager / desktop / liveshare 三处非 logger 落盘点。
4. **`04` 摘要#6**：删"真正的强制面只有 lefthook…"，补"合入前还有 CI 三条必需检查"（与 04 §4、01 §6.2、02 §4.1 对齐）。
5. **`04` 证据#1 行号**：`otel/package.json:35-37` → `:35-39`（`sdk-logs` 在 `:39`）。
6. **`02` §2.2**：`check:coverage` → `test:coverage`（`AGENTS.md:88`；全仓无 `check:coverage`）。
7. **`02` 证据#16、§5**："doc-sync 约 50 个叶子" → 43（`scripts/run-gates.ts:844-907`，与 03 一致）。
8. **`01` §3.1 / 开头**："383 个 workspace 包（`packages/*/*/package.json`）" → 374；若保留 383，写明 = 374 + `vendor/*` 9。
9. **`01` §3.1 / 摘要#3**："82 个 `verify-*.ts`" → 写明口径："`scripts` 根目录 82（含 33 个 `.spec.ts`）；`scripts/**` 递归 85"。
10. **`01` §2.1 表、证据#42**：pre-commit 4 项 → 6 项（补 archived agent notes、pi-ai provider 元数据；`lefthook.yml:5-32`）。
11. **`02` §1.6**：`README.md:88` → `:86`（10%→30%→100% 在 `:86`；`:88` 是"降比例被拒"）。

改完 1-7（实质性事实/命令错误）即可放行；8-11 属精度问题，建议同批修。四篇原文档未改动。
