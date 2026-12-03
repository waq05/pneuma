# numa 改进详细设计 · 总纲

> 上位文档：[`../improvement-design.md`](../improvement-design.md)（30 个缺口的概要设计）。
> 本文定**共享契约**与**分册地图**；四个分册（01–04）按同一套契约展开，任何一处改动契约都必须先改本文。
> 对象：`D:\dsc`（numa）。设计写于 `fix/sandbox-fold-injection` @ `8baaf5d9`；**第 0 批已实现并落在 `feat/batch0-gates`（从 `dev` @ `28d651a1` 拉出）**，落地记录与偏差见 [`verification/batch0/README.md`](verification/batch0/README.md)。
> 行业依据：codex / ZCode / DSH 的对应机制见 [`../../README.md`](../../README.md)、[`../../00-对比-1-2.md`](../../00-对比-1-2.md)、[`../../00-对比-3-4.md`](../../00-对比-3-4.md)。

## 0 设计约束（先立规矩）

1. **不引入运行时依赖**。新增脚本一律纯 Node ESM（node 22），只用 `node:*` 内置模块。唯一例外是 Q1 的 oxlint（devDependency，不打包进产品）。
2. **不改探针的判定语义**。判定仍只看退出码（`scripts/_check-runner.mjs:1-8`）；新能力只能加，不能改「0 = 通过」这条。
3. **兼容现有入口**。`check-core.mjs`、`check-ui.mjs`、`check-p0.mjs`、`check:all` 的调用方式不变；新参数只做可选扩展。
4. **一条命令可验**。每个脚本必须有 `--json`（机器读）与人类可读两种输出，并在验收里给出「故意破坏必须红」的反向用例。
5. **允许失败与不允许失败的边界要写清**。凡是「依赖本机环境」的检查（如 `check-p0.mjs:5-12` 那 16 条），默认不进推门 CI，进「手动门禁 + 提醒」。
6. **口径唯一**。同一个数字（日志行数上限、版本站点、探针清单）只允许一个常量来源，其余引用它。

## 1 概要设计的一处必要更正

概要设计 Q3 写「把 `check:p0` 加进 `check:all`」——**这条作废**。`scripts/check-p0.mjs:5-12` 写明这 16 条探针依赖真实沙箱、真实宿主进程、Windows `PATH`/`PATHEXT` 语义，混进 `check:all` 会让别人机器上出现与代码无关的红。

改成：`check:p0` 保持手动门禁，但必须**登记**（进 `gate.json` 的 `manual` 分类），并在推门 CI 输出一行「本次改动可能影响 P0 清单中的 N 条，请手动跑 `pnpm run check:p0`」（判断依据见 X1 的 `@touches` 标注）。**登记 ≠ 自动执行**，这是与 DSH「门禁图」的差别：DSH 所有门禁都能在 CI 跑，numa 有一部分只能在开发者机器上跑。

## 1.1 第 0 批落地状态（2026-11-18）

五项只读门禁已实现并通过审查与复验：**T1** `probe-inventory`（探针孤儿台账，144 条 `.mjs` 全归类）、**Q2** `law`（三条铁律，215 处 `.invoke` 全判定）、**Q3** `ci-coverage`（26 条门禁台账与 workflow 对账）、**Q9** `version-check`（4 组 96 个版本清单）、**S3** `docs-check`（29 篇文档、1056 处检查、34 处命中基线、0 违规）。

接线：`package.json` 增 6 个脚本入口，`verify.yml` core job 加实质步骤与 `fetch-depth: 0`，`release.yml` 版本对账与旧 shell 并存一次发版。五项单命令合计约 **3 秒**，`check-core` 回归 **16/16 通过**。

> **读分册时注意**：01 §3、02 §Q2/Q3/Q9、03 §3 末尾各有一段「第 0 批落地修订」，写清设计数字与 dev 实读的差异；以修订块与 [`verification/batch0/README.md`](verification/batch0/README.md) 为准，分册正文里的旧数字来自 `8baaf5d9`。

## 2 共享契约（四个分册必须一致）

### 2.1 运行标识 `runId`

```
runId = <YYYYMMDD>-<HHmmss>-<4位小写十六进制>
例：20261118-103045-a3f1
```

- 由每次「门禁运行」的入口脚本生成，写在环境变量 `NUMA_RUN_ID` 里传给子进程。
- **主次**：入口（`check-core`/`check-ui`/`gate-run`）先生成；`runPool` 只在没有 `NUMA_RUN_ID` 时兜底生成。两个生成点都遵守「有值沿用、无值现造并写回」，所以同时存在也不会互相覆盖。
- 所有产物目录、报告文件名、日志字段都用它关联。
- 同一 `runId` 下，`gate`、`probe` 两级命名空间互不覆盖。

### 2.2 门禁清单 `scripts/gate.json`

```jsonc
{
  "version": 1,
  "gates": {
    "style":     { "cmd": "node scripts/style-check.mjs", "timeoutMs": 60000,  "stage": ["push"], "needs": [] },
    "typecheck": { "cmd": "pnpm run typecheck",            "timeoutMs": 300000, "stage": ["push"], "needs": [] },
    "p0-list":   { "cmd": "pnpm run check:p0-list", "timeoutMs": 30000, "stage": ["push"], "needs": [], "informational": true },
    "plugin":    { "cmd": "pnpm run check:plugin",        "timeoutMs": 900000, "stage": ["nightly"], "needs": ["style"] },
    "dsh":       { "cmd": "pnpm run check:dsh",           "timeoutMs": 900000, "stage": ["nightly"], "needs": ["style"] },
    "remote":    { "cmd": "pnpm run check:remote",        "timeoutMs": 900000, "stage": ["manual"],  "needs": [] },
    "p0":        { "cmd": "pnpm run check:p0",            "timeoutMs": 1200000, "stage": ["manual"], "needs": [] }
  }
}
```

字段语义（**只允许这些字段**，多一个都算契约变更）：

| 字段 | 必填 | 含义 |
| --- | --- | --- |
| `cmd` | 是 | 在仓库根执行的完整命令 |
| `timeoutMs` | 是 | 硬超时；超时记 `timeout`，不记 `failed` |
| `stage` | 是 | 数组，取值 `push` / `nightly` / `manual`；一个门禁可属多档 |
| `needs` | 是 | 依赖的门禁名数组；有环必须在启动时报错 |
| `informational` | 否 | `true` = 只输出结论、不算失败（如 p0 的清单提醒） |
| `platforms` | 否 | 如 `["win32"]`，不匹配则记 `skipped` |

**执行阶段定义**：

- `push`：每次 push/PR 必跑，总预算 ≤ 10 分钟。
- `nightly`：每天夜跑，总预算 ≤ 30 分钟。
- `manual`：只登记，不自动跑；由 `gate-run.mjs <name>` 显式触发。

### 2.3 运行报告 `artifacts/<runId>/report.json`

```jsonc
{
  "version": 1,
  "runId": "20261118-103045-a3f1",
  "startedAt": "2026-11-18T02:30:45.123Z",
  "finishedAt": "2026-11-18T02:41:02.456Z",
  "stage": "nightly",
  "ok": false,
  "gates": [
    {
      "name": "core",
      "status": "failed",            // passed | failed | timeout | skipped | aborted
      "exitCode": 1,
      "durationMs": 431210,
      "probes": [
        {
          "file": "session-dedupe-test.mjs",
          "status": "failed",
          "exitCode": 1,
          "durationMs": 8123,
          "summary": "3 PASS / 1 FAIL",
          "artifacts": ["artifacts/20261118-103045-a3f1/core/session-dedupe-test/stdout.txt"],
          "touches": ["src/core/session.ts"]
        }
      ]
    }
  ]
}
```

硬规则：

- `status` 枚举固定五个值，**不许新增**；`timeout` 与 `failed` 必须分开，因为处置不同（超时是环境问题，失败是断言问题）。
- `probes` 只在「该门禁是探针聚合」时出现；普通命令类门禁给 `probes: []`。
- `artifacts` 路径**相对仓库根**，便于贴到 PR 评论里。
- 报告必须原子写（写 `<file>.tmp` 再 rename），避免 CI 中断留下半份 JSON。

### 2.4 失败产物目录

```
artifacts/<runId>/<gate>/<probe>/
  report.json     # 单条探针的 {file,status,exitCode,durationMs,summary,touches}
  stdout.txt      # 完整 stdout+stderr（现有 runOne 已经在收集，见 _check-runner.mjs:119-121）
  shots/          # 可选，界面探针的截图（复用 desktop/shots 的输出约定）
```

保留策略：本地默认保留最近 10 个 `runId`；CI 作为 artifact 上传，保留 7 天。

### 2.5 探针元数据（写在探针文件头部注释）

```js
// @probe core                       // 归属门禁（默认按文件名推断）
// @touches src/core/session.ts, src/packages/compact
// @platform win32                   // 可选；不匹配则 skipped
// @needs-build                      // 可选；需要先 pnpm build
```

- 解析器只认**文件前 20 行**里的这些键，避免误伤正文。
- 没有 `@touches` 的探针默认「全跑」，影响分析（X1）只做减量、不做漏跑。

### 2.6 日志字段（O1 用）

在现有 JSONL 行上新增四个可选字段，不改已有字段名：

| 字段 | 类型 | 含义 | 写入方 |
| --- | --- | --- | --- |
| `sessionId` | string | 会话标识 | 已有（会话文件）；**日志行要补上** |
| `runId` | string | 本次门禁/进程运行标识 | 内核启动时生成 |
| `turnId` | string | 一轮用户请求 | agent loop |
| `toolCallId` | string | 一次工具调用 | 工具执行器 |

约束：`turnId`/`toolCallId` 只在**日志行**里出现，不写进会话事件（会话事件已有自己的 `id`，避免两套标识）。

#### 2.6.1 决策：不改会话文件格式

`usage.jsonl` 记录已经带会话 id（`src/contract/usage.ts:58`、`:97`），日志行补上 `sessionId` 之后，「给一个会话 ID 找出它的日志与用量」不需要动会话 JSONL 的格式。因此：

- **不新增** `state` 记录、**不往会话文件里写** `runId`；
- O2 的关联路径固定为：`sessionId` → 日志（含 `runId`）→ `usage.jsonl`（按会话 id + 时间窗）；
- 旧日志没有 `sessionId` 时，O2 退化为「按时间窗 + 会话起止时刻」对齐，并在输出里标 `degraded: true`。

这条决策优先级高于任何分册里的相反设计；如分册写了「往会话写 runId」，以本节为准。

### 2.7 退出码约定（所有新脚本）

| 码 | 含义 | 例子 |
| --- | --- | --- |
| 0 | 通过 | 检查没发现问题 |
| 1 | 断言失败 | 发现孤儿探针、发现违规 import |
| 2 | 工具/环境错误 | 参数错、读不到文件、依赖缺失 |

与 ZCode 的 `run-affected-engineering-tests.mjs:38,106-110` 同一条规矩：把「检查挂了」和「工具坏了」分开。

## 3 分册地图

| 分册 | 覆盖 | 缺口编号 |
| --- | --- | --- |
| [`01-test-bench.md`](01-test-bench.md) | 探针台账、并发与耗时、故障注入、覆盖矩阵、性能基线、BUG 台账、快照、覆盖率、真机 CI | T1–T9、X1 |
| [`02-quality-cicd.md`](02-quality-cicd.md) | lint、铁律检查器、CI 覆盖核对、Windows CI、安装器冒烟、签名校验、更新回滚、依赖安全、版本口径、门禁调度器 | Q1–Q9、X2 |
| [`03-spec.md`](03-spec.md) | 白名单校验、规格台账、文档漂移、AGENTS 预算 | S1–S4 |
| [`04-observability.md`](04-observability.md) | trace 字段、日志与会话互查、指标汇总、诊断包修复、失败产物契约、查询入口 | O1–O6 |
| `05-acceptance.md` | 验收矩阵、新脚本自测策略、审查清单（由我写） | — |

## 4 依赖图（谁能先做）

```
T1 探针台账 ──┬─▶ T2 并发与耗时
              ├─▶ T4 覆盖矩阵（复用 T1 的清单）
              └─▶ X1 影响分析（复用 T1 的 @touches）
Q3 CI 覆盖 ──▶ Q4 Windows CI ──▶ Q5 安装器冒烟 ──▶ Q7 更新与回滚
Q2 铁律检查 ──▶ S1 白名单校验（共用 law-check）
O1 trace 字段 ──▶ O2 互查 ──▶ O6 查询入口
T5 性能基线 ──▶（夜跑）──▶ 后续判红
report.json 契约（本文 §2.3）──▶ T2 / X2 / O5 全部依赖它
```

**第一批只做无依赖的**：T1、Q2、Q3、Q9、S3。它们都不改产品代码，当天可验。

## 5 与现有代码的对接点（实现时必须读）

| 文件 | 作用 | 备注 |
| --- | --- | --- |
| `scripts/_check-runner.mjs` | 探针发现、子进程执行、汇总 | `discover():95`、`runSequential():145`、`runOne():103`；**要扩展不要重写** |
| `scripts/check-core.mjs` | 内核探针总闸 | 现有发现规则：`-test.mjs` 且不以 `ui-` 开头（`:25`） |
| `scripts/check-ui.mjs` | 界面探针总闸 | 另有 `--e2e` 档（`package.json:30-32`） |
| `scripts/check-p0.mjs` | 16 条手动门禁 | 依赖本机环境（`:5-12`），**不得并入 check:all** |
| `package.json:34-40` | 现有 check 脚本 | 新门禁必须挂到这里，否则就是孤儿 |
| `.github/workflows/verify.yml` | 推门与夜跑 | 推门只跑 style/typecheck/probe（`:36-122`）；新增 job 从这里改 |
| `.github/workflows/release.yml` | 发布 | 版本四方对账（`:38-47`）、`--publish never`（`:142`） |
| `src/packages/log/index.ts` | 日志管线 | `TAIL_MAX=200`（`:48`）、内存环 `tail()`（`:188-193`） |
| `src/packages/doctor/bundle.ts` | 诊断包 | `LOG_TAIL_LIMIT=300`（`:21`）与上面 200 冲突 |
| `src/core/host-methods.ts:25` | `INVOKABLE_METHODS` 的**实际定义**（`src/contract/runtime.ts:468` 只是注释里提到它） | S1 校验的目标 |
| `src/packages/**`、`desktop/electron/**` | 界面调用方；`invoke(` 实测 88 + 32 处（`ui-shell/src` 只有 2 个类型文件，不是界面代码） | S1 扫描范围 |

## 6 验收总原则（分册都必须遵守）

1. **每个脚本自带测试**：新脚本自己也要有 `*-test.mjs`（例如 `probe-inventory-test.mjs`），否则它自己就是孤儿。
2. **反向用例**：验收里必须有一条「故意造错 → 必须非零」的步骤，证明报警器会叫。
3. **零依赖**：`node scripts/x.mjs` 直接能跑，不要求先 build（除非标了 `@needs-build`）。
4. **产物可读**：`--json` 输出必须能被 `JSON.parse`，且字段名与 §2.3 一致。
5. **文档同批**：新增门禁要同时改 `docs/development.md` 的「验证面」一节，否则规则又变成嘱咐。
6. **可回退**：所有新门禁支持 `NUMA_GATE_DISABLE`，命中记 `skipped` 并打印一行，不许静默跳过。

## 7 审查与复审记录

每个分册都经过「作者 → 独立审查 → 作者回改 → 独立复审」四步，审查者与作者不同人。

| 分册 | 一审 | 复审 | 结论 |
| --- | --- | --- | --- |
| 01 测试与基准 | [`verification/design-review-test.md`](verification/design-review-test.md)（10 条必改） | [`verification/re-review-test.md`](verification/re-review-test.md) | 两轮 16 条已收口 |
| 02 质量与 CI/CD | [`verification/design-review-quality.md`](verification/design-review-quality.md)（12 条必改） | [`verification/re-review-quality.md`](verification/re-review-quality.md) | 两轮 20 条已收口 |
| 03 SPEC | [`verification/design-review-spec-obs.md`](verification/design-review-spec-obs.md)（P0 4 条） | [`verification/re-review-spec-obs.md`](verification/re-review-spec-obs.md) | 有条件放行，作者已改三处 |
| 04 观测与诊断 | 同上（P0 4 条，04 被判「打回一轮」） | 同上 | 有条件放行，作者已改两处 |

最终收口核对：[`verification/final-check.md`](verification/final-check.md)——A 组 6/6、B 组 8/8 闭环；4 条册间口径冲突（`probes[]` 归属、探针底数、执行位置、阶段二组成）已由集成者统一修掉。

**审查确实纠正了设计错误，不是走过场**，几个典型：

- 自测放在 `scripts/law/whitelist-test.mjs` 会被漏跑——`discover()` 只读一层，子目录永远收不到；
- `runSequential` 若返回对象，两个总闸 `=== 0` 恒为假，会**每次都退 1 且不报错**；
- `--concurrency 4` 会被当成探针文件名（`check-core.mjs:23` 把所有非 `--` 参数当探针名）；
- `bin/dsc.js:44-53` 是 `--help` 文本，真分派在 `:57-66`；
- `session-index` 的严格搜索无命中会转模糊，必须显式传 `{fuzzy:false}`；
- oxlint 首次扫描 `correctness` 命中 **634 条 / 230 文件**（`sandbox/win/setup.ts` 单文件 260 条），所以「三周迁移」实际只够冻结、清完要另立一批；
- Q5 的「png > 20 KB」抓不住「回落旧渲染层」事故，必须断言首屏元素。

**复审推翻的两条审查意见**（作者有实证，予以保留）：

- 审查建议把 `resolveRunId()` 放 `scripts/` 以便探针免 build；作者指出 `runId` 是产品行为、内核要 import，放脚本目录会造成产品反向依赖脚本，最终放 `src/core/run-id.ts` 并标 `@needs-build`。
- 审查称 `remote-host-test.mjs:329` 的 `17321` 是固定端口风险；作者实读那只是喂纯函数断言、不 `listen`，全仓 `listen(` + 四位数字零命中。
