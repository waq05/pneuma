# DSH 四篇文档 · 修正记录

修正对象：`dsh/01-test-bench.md`、`dsh/02-quality-cicd.md`、`dsh/03-spec.md`、`dsh/04-observability.md`。
依据：`verification/dsh-check.md`（必改清单 1-11）、`00-对比-1-2.md` §4 第 3 条、任务书「必须落地的关键事实」。
回源码复核口径：`D:\deepseek-harness\deepseek-harness`，`master` @ `e8f7b93a34`（0.2.2-rc.2），全部计数为 `git ls-files` / `git grep` / 目录计数，排除 `node_modules`、`tmp`、`vendor`（除显式标注 vendor 计数处）。未跑构建/测试。
`03-spec.md` 无被点名条目（验证报告抽检全部 PASS），本次未改动。

| # | 文件:节 | 原表述 | 改后表述 | 依据 |
|---|---|---|---|---|
| 1 | 01 开头（第 3 行） | pnpm monorepo，383 个 workspace 包 | 374 个 `packages/*/*` 包（连 `vendor/*` 的 9 个共 383 个工作区成员，统计时点 `e8f7b93a34`） | `Get-ChildItem packages/*/*/package.json` = 374；`vendor/*/package.json` = 9 |
| 2 | 01 §1 摘要第 3 条（第 9 行） | `scripts/verify-*.ts`（82 个） | `scripts` 根目录 82 个，其中 33 个是 `.spec.ts` 测试、49 个才是门禁脚本；`scripts/**` 递归 85 个 | `Get-ChildItem scripts/verify-*.ts` = 82、`*.spec.ts` = 33；递归 = 85 |
| 3 | 01 §2.1 表「提交前」行（第 25 行） | 暂存区 lint、空白符、翻译配对、vendor 清单 | 暂存区 lint、空白符、翻译配对、归档 agent notes、pi-ai 元数据、vendor 清单（6 项） | `lefthook.yml:5-33` 的 pre-commit jobs 共 6 个（:7、:13、:17、:24、:27、:31） |
| 4 | 01 §2.6（第 73 行） | 313 个 `snapshot.yml` 场景 + 1974 个提交文件 | 313 个 `snapshot.yml` 场景，`snapshots/` 目录共 1,974 个文件（场景 313 个 + 其余 1,661 个 JSONL/sidecar/驱动/文档） | `git ls-files snapshots` = 1974，`/snapshot.yml$` = 313，差值 1661；与 `00-对比` §4 第 3 条一致 |
| 5 | 01 证据#42（第 135 行） | 钩子只有暂存区 lint / 空白 / 翻译配对 / vendor 清单，`lefthook.yml:5-32` | pre-commit 六项：暂存区 lint / 空白 / 翻译配对 / 归档 agent notes / pi-ai 元数据 / vendor 清单，`lefthook.yml:5-33` | 同上（6 个 job） |
| 6 | 01 §3.1 表（第 151 行） | workspace 包 \| 383 \| `packages/*/*/package.json` | workspace 包 \| 374（加 `vendor/*` 9 个共 383） \| 说明 383 是含 vendor 的工作区成员总数 | 同 #1 |
| 7 | 01 §3.1 表（第 156 行） | 快照提交文件 \| 1,974 \| 会话 JSONL、prompt/schema sidecar、workspace 期望树 | 快照目录文件 \| 1,974 \| 场景 313 个 + 其余 1,661 个；总数不与场景并列计数 | 同 #4 |
| 8 | 01 §3.1 表（第 157 行） | 自校验脚本 \| 82 \| `scripts/verify-*.ts` | `verify-*.ts` \| 82 \| `scripts` 根目录 82 个（含 33 个 `.spec.ts` 测试、49 个门禁脚本）；`scripts/**` 递归 85 个 | 同 #2；不把测试文件算成自校验脚本 |
| 9 | 01 §6.2 强制清单（第 252 行） | 5 项（缺 pi-ai 元数据），`lefthook.yml:5-32` | 补「pi-ai 提供方元数据」，写成六项，`lefthook.yml:5-33` | 同 #3 |
| 10 | 02 §2.2（第 45 行） | `check:coverage` 的阈值… | `test:coverage` 的阈值… | `AGENTS.md:88` 原句 `pnpm run test:coverage  # CI coverage gate`；全仓 `git grep check:coverage` = 0 |
| 11 | 02 §1.6 摘要（第 14 行） | 三步流程与「只允许保持或提高」都引 `README.md:88` | 三步流程引 `README.md:86`；「只允许保持或提高」引 `:88` | `README.md:86` 是 10%→30%→100%；`:88` 是 "lowering the percentage is rejected" |
| 12 | 02 证据#16（第 155 行） | doc-sync 约 50 个叶子门禁，`scripts/run-gates.ts:834-905` | doc-sync 43 个叶子门禁，`scripts/run-gates.ts:844-907` | `run-gates.ts:844-907` 区间内 `pnpmScript(`/`pnpmExec(` 恰 43 次，数组闭合于 `:907`；与 03 一致 |
| 13 | 02 §5 第 5 条（第 233 行） | `doc-sync` 一个聚合 ~50 个叶子 | `doc-sync` 一个聚合 43 个叶子 | 同 #12 |
| 14 | 04 摘要第 1 条（第 8 行） | 全仓 `traceId`/`spanId` 命中 0 条 | 全仓 `spanId`/`tracer`/`startSpan` 命中 0 条；`traceId` 仅在 2 处测试夹具出现（`scripts/persistence-developer.spec.ts:48`、`:53`），没有任何 span 创建点；「没有任何 tracing SDK」收窄为「工作区没有任何 tracing SDK 依赖或使用点」 | `git grep traceId` = 2（均在 spec 夹具），`spanId` = 0，`tracer`/`startSpan` = 0；`docs/dependency-catalog.json:4474` 的记录属历史发布产物安装树，不是工作区依赖 |
| 15 | 04 摘要第 3 条（第 10 行） | 落盘的唯一东西是启动失败报告 | 就 `ctx.logger` 与启动诊断而言，落盘只发生在启动失败：报告写到 `$DSH_HOME/logs/startup-*.log`；仓库另有 plugin-manager、liveshare、桌面更新三处非 logger 落盘（见 §2.2） | `startup-diagnostics.ts:58-62`；非 logger 落盘点见 #19 |
| 16 | 04 摘要第 5 条（第 12 行） | 运行时 invariant 注册表已在 0.2.0-rc.2 整体删除 | 在 v0.2.0-rc.2 仍提供，下一版起整体移除，当前 0.2.2-rc.2 源码已无 `ctx.invariants` 与 `./invariant` 子路径 | `docs/upgrade-guide/v0.2.0-rc.2/remove-runtime-invariants/guide.md:12-14`（"In v0.2.0-rc.2 … provided"、"The next release no longer publishes"） |
| 17 | 04 摘要第 6 条（第 13 行） | 真正的强制面只有 lefthook 的 6 个 pre-commit 检查和一条 pre-push typecheck | 本地强制面是 lefthook 的 6 个 pre-commit 检查加一条 pre-push typecheck，合入前的强制面是三条 `checks passed` 必需检查与 CI lane | `.github/workflows/ci.yml:552-575`（Linux/Windows/Python 三条 verdict + `needs` 列全阻塞作业）；与 04 §4、01 §6.2、02 §4.1 对齐 |
| 18 | 04 §2.2（第 51 行） | 落盘的唯一路径是启动失败 | 就 `ctx.logger` 与启动诊断而言，落盘的唯一路径是启动失败 | 同 #15 |
| 19 | 04 §2.2（第 59 行，新增一段） | （原无，只有"唯一"断言） | 补三处非 `ctx.logger` 落盘：plugin-manager（`operations.ts:311-314`、`github-connection.ts:64-67`）、liveshare 隧道（`tunnel-worker.ts:82-83`）、桌面更新（`update-journal.ts:70-72`、`update-cleanup-log.ts:25`），并声明"运行期 warn/error 不落盘"结论不变 | 逐处 `git show` 核到写日志目录/文件的行；名称含 `logs`、`.plugin-manager/logs` |
| 20 | 04 §2.4（第 88 行） | invariant 注册表在 0.2.0-rc.2 被整体删除…（指南引 `:6-14`） | 在 v0.2.0-rc.2 仍提供、从下一版起整体移除、当前 0.2.2-rc.2 已无这些模块（指南引 `:12-14`） | 同 #16 |
| 21 | 04 证据#1（第 130 行） | 全仓无 traceId/spanId…，`packages/telemetry/otel/package.json:35-37` | `spanId`/`tracer`/`startSpan` 0 命中、`traceId` 仅 2 处测试夹具；OTel 只用 Logs 信号（`api`/`api-logs`/`sdk-logs`/`otlp-exporter-base` 等），引 `otel/package.json:35-39`；并注明 `dependency-catalog.json:4474` 的 `sdk-trace` 是历史发布产物安装树里的传递依赖（`direct: false`） | `otel/package.json:35` api、`:36` api-logs、`:39` sdk-logs；工作区 `**/package.json` 搜 `sdk-trace`/`api-trace` = 0；同 #14 |
| 22 | 04 证据#16（第 145 行） | 启动失败时才写 `$DSH_HOME/logs/startup-*.log` | 就 `ctx.logger` 与启动诊断而言落盘只发生在启动失败；补三处非 logger 落盘证据行 | `startup-diagnostics.ts:58-59`；其余见 #19 |
| 23 | 04 证据#33（第 162 行） | 运行时 invariant 注册表被整体删除，指南引 `:6-14` | v0.2.0-rc.2 仍提供、下一版起移除（当前 HEAD 已无源码），指南引 `:12-14` | 同 #16 |
| 24 | 04 §7 第 2 条（第 228 行） | 「唯一写文件的地方是 startup-diagnostics + 测试注入的 exporter」 | 「`ctx.logger` 唯一写文件的地方是 startup-diagnostics + 测试注入的 exporter」 | 与 #19 新增的非 logger 落盘点消歧；本段原意就是讲 logger |

## 必改清单对照

| 清单项 | 对应改动 |
|---|---|
| 1（traceId/spanId 口径） | #14、#21 |
| 2（invariant 删除版本） | #16、#20、#23 |
| 3（落盘唯一性） | #15、#18、#19、#22、#24 |
| 4（摘要强制面） | #17 |
| 5（otel 行号） | #21 |
| 6（`test:coverage`） | #10 |
| 7（doc-sync 43） | #12、#13 |
| 8（374 个包） | #1、#6 |
| 9（verify-*.ts 口径） | #2、#8 |
| 10（pre-commit 6 项） | #3、#5、#9 |
| 11（灰度引行） | #11 |
| 任务书关键事实 1（1974 口径） | #4、#7 |

合计 24 处改动（01 九处、02 四处、04 十一处），涉及 3 个文件；四个文件章节结构未动。03 无被点名条目，未改。

## 降级表述

- **OTel 是否"绝对没有 tracing SDK"**：抽检 #18 判"无法判定"，因为 `docs/dependency-catalog.json:4474` 记录了历史发布产物安装树里的 `@opentelemetry/sdk-trace 2.9.0`。本次不改结论（工作区无直接依赖、源码无使用点），只把 04 摘要#1 与证据#1 的绝对表述降级为"工作区没有 tracing SDK 依赖或使用点"，并注明该记录的来源。其余条目均回源码坐实，无降级。
