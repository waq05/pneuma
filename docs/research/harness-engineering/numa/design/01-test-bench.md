# 01 测试与基准分册（T1–T9、X1）

> 上位：[`README.md`](README.md) 定共享契约（runId、gate.json、report.json、产物目录、探针元数据、退出码 0/1/2），本文只展开、不改契约。目标见 [`../improvement-design.md`](../improvement-design.md) §2/§3，既有细节见 [`../improvements.md`](../improvements.md) §1。
> 对象：`D:\dsc`（`fix/sandbox-fold-injection` @ `8baaf5d9`）。只写设计，不含实现。数字都是本次实读/实数的（本机 Node v24.19.0，仓库要求 `engines.node ≥22.19`，`package.json:16`）。

## 0 数字底账（后面所有设计都引这张表，分片可自证）

| 口径 | 数字 | 证据 |
| --- | --- | --- |
| `scripts/*.mjs` 总数 | 280 | 本次 `Get-ChildItem scripts -Filter *.mjs` |
| A 类：**实际被两个总闸发现** | 215 = 125 内核 + 83 `ui-*-test` + 7 `ui-*-e2e` | `check-core.mjs:25`、`check-ui.mjs:40` |
| B 类 `check:p0` / C 类 `_` 共用件 / D 类 `package.json` 点名 / E 类被别的脚本 import·spawn | 16 / 14 / 20 / 4 | `check-p0.mjs:47-68`、`package.json:26-41`；E = `plugin-dep-graph`、`plugin-inventory`、`release-notes`、`ui-fold-fix-seed` |
| 未归类 | **11** | 215+16+14+20+4+11 = 280，清单见 T1 |

## 1 与概要设计的差异（先看这节，别照错的数字开工）

| 编号 | 概要怎么写 | 实读后的事实 | 建议 |
| --- | --- | --- | --- |
| ① | Q3：把 `check:p0` 加进 `check:all` | `check-p0.mjs:5-12` 写明 16 条依赖本机环境 | 已由 README §1 作废：只登记进 `gate.json` 的 `manual`，永不自动跑 |
| ② | T1：剩 49 个探针 | 49 = 280−215−16，把 `package.json` 点名的与下划线共用件全算成孤儿；扣完是 11 | 四类扩成六类（T1）；照四类写首跑误报 24 条 |
| ③ | T2：重试只对超时 | 单条上限 300 秒（`_check-runner.mjs:146`），重试一次最坏耗时翻倍 | **不做重试**（`retryOnTimeout` 默认 0，只留字段） |
| ④ | T6：跑一次退出 0 | `BUG-0005`(345)、`0009`(540)、`0010`(573)、`0011`(610) 四节没有验收行；`0008`（`:533`）的 `**验收**` 换行接内容，按规则①本来就通过 | 同批补 **4** 条验收行再上线 |
| ⑤ | T8：把 `snapshotMessages()` 存快照 | 它连 `ts` 一起复制（`request-invariant.ts:110`），落库时刻两次必不同 | 快照前做归一化投影，否则天天红 |
| ⑥ | T5：三个「纯函数」端点 | 概要原文（`improvement-design.md:96`）就是这三个端点，但它俩不是纯函数：`Session.load` 读盘、`replayHistory` 改实例 | 措辞改为「三个离线端点」，不写成纯函数 |

## 2 三条全分册共用约定（README 没写死、这里补）

1. **runId 生成点**：`_check-runner.mjs` 新增 `ensureRunId()`——`NUMA_RUN_ID` 有值就沿用，没有就按 README §2.1 现造并写回。理由：`check-core.mjs` 支持点名单跑（`:17`），不能要求先经过 X2 的 `gate-run.mjs`。`stage` 同理由入口 `--stage=` 或 `NUMA_GATE_STAGE` 传，缺省 `manual`（本地手跑）；产物落盘：每条探针写 `artifacts/<runId>/<gate>/<probe>/report.json`（README §2.4），整轮写 `artifacts/<runId>/report.json`（§2.3 的形状），两份都先写 `<file>.tmp` 再 rename。
2. **新参数一律 `--flag=value` 写法**：`check-core.mjs:23`、`check-ui.mjs:38` 把一切非 `--` 开头的参数当探针名，实测 `--concurrency 4 --list` 输出 `4.mjs`、`--affected origin/main` 输出 `origin/main.mjs`。所以两个总闸**同批改**成「带值开关只认 `=` 形式；出现裸 `--concurrency`/`--affected` 立即退 2 并提示正确写法」，不静默按默认跑全量。新脚本（T5/T7/T8）解析器自己写，两种写法都收。
3. **`NUMA_GATE_DISABLE`（05 分册 §6）**：逗号分隔的门禁名，命中即跳过、打印一行「已按 NUMA_GATE_DISABLE 跳过 X」、`report.json` 记 `skipped`、退出码 0，**不许静默**。下面各节只写门禁名，不再重复语义。

## 3 T1 探针孤儿台账

- **目标与范围**：`scripts/` 下每个 `.mjs` 必须落进六类之一，否则点名并失败。**不做**探针内容质量判断与覆盖率统计（T4/T7 管）。
- **接口**：`node scripts/probe-inventory-check.mjs [--json] [--matrix] [--root=dir] [--manual=file]`；门禁名 `probe-inventory`。退出码 0 全归类 / 1 有未归类或失效登记 / 2 参数错或根目录不对。
- **`--root` 的边界（消解自测矛盾）**：`--root` **只换扫描目录**；B 类的 `check-p0.mjs`、D 类的 `package.json`、以及 B/F 存在性校验**一律按仓库根**，登记表路径由 `--manual` 单独注入（缺省 `<repo>/scripts/probe-manual.json`）。这样自测①「临时根里放一个孤儿」不会因为找不到 `PROBES` 而退 2。
- **数据结构**：`--json` 输出如下；`scripts/probe-manual.json` 只有 `{version, entries:[{file, reason, owner, addedAt, runBy}]}`（`reason` 必填）。
```jsonc
{ "version": 1, "runId": "20261118-103045-a3f1", "root": "D:/dsc", "total": 280,
  "classes": { "A_auto": 215, "B_p0": 16, "C_shared": 14, "D_gate": 20, "E_tool": 4, "F_manual": 0 },
  "platforms": { "win32": 2, "all": 213, "other": 0 },  // 示例值，非实测；首批 6 条打标后按实际填
  "unclassified": [{ "file": "zz-orphan-check.mjs", "reason": "不属于任何一类" }],
  "staleEntries": [{ "entry": "gone.mjs", "reason": "登记的文件不存在" }], "subdirWarn": ["scripts/fixtures/"] }
```
  `platforms` 按探针头部 `@platform` 元数据（README §2.5）统计，T9 的归属查询就取这个键。六类判据：**A** 实际被总闸发现（`-test.mjs` 全部 + `ui-*-e2e.mjs`，`check-core.mjs:25`、`check-ui.mjs:32-33,40`；非 `ui-` 的 `-e2e.mjs` 不算）；**B** 在 `check-p0.mjs` 的 `PROBES`；**C** `_` 开头；**D** 出现在 `package.json` 任一 script 命令串；**E** 被别的 `.mjs` 以 `'x.mjs'` 字面量 import 或 spawn（注释里提到不算）；**F** 登记表有条目。先到先得 A→B→C→D→E→F。
- **首跑必红的 11 条**（`node scripts/probe-inventory-check.mjs` 今天就会点名）：`dsh-real-package-e2e.mjs`、`dup-scan.mjs`、`runtime-package-check.mjs`、`settings-sections-check.mjs`、`sync-versions.mjs`、`ui-fold-fix-fake-llm.mjs`、`ui-fold-fix-web.mjs`、`ui-fold-fix-prefs-shots.mjs`、`ui-hmr-machine.mjs`、`ui-sweep.mjs`、`ui-switch-check.mjs`。其中 `dsh-real-package-e2e.mjs` 是 A 类判据的漏洞：它以 `-e2e.mjs` 结尾但非 `ui-` 前缀，`check-ui.mjs:40` 不收、`package.json` 不点名、无脚本引用。
- **流程**：① 列 `--root` 顶层文件；② 读仓库根 `package.json`；③ 从仓库根 `check-p0.mjs` 抽 `file:` 并读 `--manual`；④ 扫其余 `.mjs` 建 E 类；⑤ 按 A→B→C→D→E→F 归类；⑥ 输出未归类、失效登记与 `platforms`。子目录不在扫描范围：`discover()` 只读一层（`_check-runner.mjs:97`），实测 `scripts/` 只有 `fixtures/` 且无 `.mjs`；**登记表不覆盖子目录**，子目录出现 `.mjs` 时只打 `subdirWarn`（提示「发现器扫不到，永远不会自动跑」）不判红——判红会逼人给发现器加递归，那是 T2 的范围。
- **边界与错误**：

| 情形 | 行为 | 退出码 |
| --- | --- | --- |
| `--root` 空或不存在 / `check-p0.mjs` 抽不到 `PROBES` | 分别报「根目录不对」「清单来源变了」，不猜 | 2 |
| 某个 `.mjs` 读不了 | 记 `unreadable`，算未归类 | 1 |
| 同一文件同时命中 B 与 F | 打 WARN「重复登记」，按 B 算 | 1 |
| 命中 `NUMA_GATE_DISABLE=probe-inventory` | 打印一行后跳过，`report.json` 记 `skipped` | 0 |
| `--json` 与人类输出同时要 | stdout 只有 JSON，摘要走 stderr | 0/1 |

- **兼容性**：纯新增，四个现有脚本一行不改（`check-core`/`check-ui` 的参数改动见 §2.3，与本项无关）；挂 `check:all`（`package.json:40`）与推门（`verify.yml:52-53` 之后加一步）。
- **自测**：`scripts/probe-inventory-check-test.mjs`（`--root` + `--manual` 指临时目录）断言：① 临时根只放 `zz-orphan-check.mjs` → 1 且 `unclassified` 含它（B/D 读真仓库根，不会误退 2）；② 改名 `zz-orphan-test.mjs` → 0；③ `--manual` 里登记一个不存在的文件 → 1 且 `staleEntries` 非空；④ `--json` 可解析、六类之和 + `unclassified` 等于 `total`、`platforms` 三键齐。
- **验收**：`node scripts/probe-inventory-check.mjs` 退 0（11 条处置完之后）。反向：在真 `scripts/` 新建空 `zz-orphan-check.mjs` 必须 1 并点名；在登记表给它编个理由 → 0；删文件留登记 → 1。
- **工作量/风险**：约 160 行 + 测试 80 行，无依赖。最可能翻车：`PROBES` 是 JS 源码不是 JSON，正则抽 `file:` 会在改写法时断——解析失败一律退 2 并打印抓到的行。

**修订（第 0 批落地，2026-11-18）**：本项已实现，实测基线是 `dev @28d651a1`（比本册写时的 `8baaf5d9` 新 456 个提交，测试设施迁 Vitest）。实读：`scripts/*.mjs` **144** 条，六类 **A 73 / B 19 / C 13 / D 27 / E 4 / F 8**；首跑孤儿 8 条（设计点名的 11 条里有 3 条已被 `check-p0` 收编）；E 类判据收窄为「执行/加载位置」（静态 import、`import()`、`new Worker`、`spawn*`/`exec*` 参数），排除「报错文案里提到文件名」的假引用——纠正后 `sync-versions.mjs` 按真孤儿登记。细节与验收见 [`verification/batch0/README.md`](verification/batch0/README.md)。

## 4 T2 并发池与耗时台账

- **目标与范围**：能回答「每条多久、并发会不会互相踩」。**不做**「按耗时自动选推门子集」（X1 管），也不做失败重试。
- **接口**：`runPool(files, { concurrency = 1, timeoutMs = 300_000, gate = 'adhoc', isolate = concurrency > 1, onResult, runId, extraEnv = {} })` → `{ results, failed, totalMs, wallMs }`；`runSequential(files, options)` 的实现写死为 `return (await runPool(files, { ...options, concurrency: 1 })).failed`——**返回数字**，因为 `check-core.mjs:39`、`check-ui.mjs:54` 用 `=== 0` 判，返回对象会恒真、两个总闸每次退 1 且无报错。原 `runSequential` 里那段「失败尾 40 行」打印（`:157-161`）**移进 `runPool` 的收尾**（每次运行打一次，串行与并发同一份文案），`runSequential` 只剩一行 return。参数：`--concurrency=<n>`、`--report`、`--json`、`--stage=<push|nightly|manual>`（只认 `=` 形式，见 §2.3）；门禁名 `core`/`ui`。
- **数据结构**：`scripts/.probe-timings.json`（进 `.gitignore`），`runs` 只留最近 20 组，`status` 复用 README §2.3 五值枚举：
```jsonc
{ "version": 1, "runs": [{ "runId": "20261118-103045-a3f1", "gate": "core", "startedAt": "…",
  "probes": [{ "file": "session-dedupe-test.mjs", "ms": 8123, "status": "passed" },
             { "file": "llm-timeout-test.mjs", "ms": 300001, "status": "timeout" }] }] }
```
- **临时目录隔离**：每条探针 spawn 时（注入点 `_check-runner.mjs:116` 的 `env`）先由 runner `mkdirSync(..., {recursive:true})` **建好** `<tmp>/<runId>/<probe>/{tmp,home}`，再把 `NUMA_PROBE_TMP`、`TEMP`/`TMP`/`TMPDIR`（三选一必漏：Windows 的 `os.tmpdir()` 读 `TEMP`/`TMP`，Linux 读 `TMPDIR`）、`HOME`/`USERPROFILE` 指进去，并额外传 `NUMA_PROBE_REAL_HOME=<原 HOME>`。必须先建：`os.tmpdir()` 直接返回注入值，目录不存在会让 112 条 `mkdtemp` 探针全部 `ENOENT`。现有探针多数自己 `mkdtemp`（例 `context-pipeline-test.mjs:25-27`），注入只补「没自己隔离」那 83 条；`isolate` 默认只在 `concurrency > 1` 时开，串行跑与今天逐字节相同。
- **两条读真实 home 的例外**：`ops-test.mjs:25` 在隔离前先读真实 `USERPROFILE`/`HOME` 找已装的 `dsh-ops-worker`，`skills-roots-test.mjs:65` 用真实 home 判断 `~/.agents/skills` 在不在。这两条列进 `REAL_HOME_PROBES`，注入时不覆盖它们的 `HOME`/`USERPROFILE`（否则前者找不到 worker、后者那条断言退化成恒真——是覆盖率损失，不是红）。
- **串行白名单**（实测风险）：`dsh-real-plugin-check.mjs`（`:8-12` 写死 `D:/tmp/dsc-real-home`；属 `check:dsh`，`package.json:34`，只在点名时进池）、`dsh-real-package-e2e.mjs`（`:36` 一旦设了 `DSC_REAL_PKG_HOME` 就与别的实例共用同一目录）、`ui-hmr-machine.mjs`（改源码再还原，不在自动档）。**实测没有任何探针 `listen()` 固定端口**，`remote-host-test.mjs:329` 的 17321 只作字符串进纯函数断言、不监听。
- **流程**：① 取/造 `runId` 与 `stage`；② 建池；③ 每条先 `mkdir -p` 隔离目录再 spawn；④ 完成即按完成序打一行 `file / ok|FAIL|timeout / ms`；⑤ 收尾统一打汇总与失败尾 40 行；⑥ 合并写计时文件（读旧→追加→裁 20→`.tmp` 再 rename），写失败只 WARN；⑦ **只写探针级产物**：每条探针写 `artifacts/<runId>/<gate>/<probe>/report.json`（§2.4）与 `stdout.txt`，映射 `runOne` 的 `code→exitCode`、`ms→durationMs`、`text→stdout.txt`、`summary→summary`（沿用 `:129-134`），补 `file`/`status`/`touches`（`@touches` 解析归 X1，没有就 `[]`）；⑧ **不写门禁级报告**：`artifacts/<runId>/report.json`（§2.3）只由 X2 的 `gate-run.mjs` 聚合探针级报告后写出；`runPool` 被直接调用（如 `node scripts/check-core.mjs`）时没有调度器，就不产出这份文件——避免 01/02/04 三份设计对「谁写门禁级报告」给出相反答案。
- **边界与错误**：

| 情形 | 行为 | 退出码 |
| --- | --- | --- |
| `files` 为空 | 打 `0/0 通过`，写一条空 run 记录 | 0 |
| `--concurrency` 用空格写法（`--concurrency 4`）/ 值非 1..16 | 退 2 并给正确写法（§2.3） | 2 |
| 单条超时 | `status=timeout`，kill 后计失败（沿用 `:122-125`），与断言失败分开记 | 1 |
| 两进程同时写计时文件或整轮 `report.json` | 写前重读+乐观合并，失败重试一次；再失败丢本次写入并 WARN | 0/1 不受影响 |
| 探针带 `@platform` 且不匹配 | `status=skipped`，不计数不算失败 | 其余照旧 |
| 命中 `NUMA_GATE_DISABLE=core`（或 `ui`） | 打印一行、不跑探针、`report.json` 记 `skipped` | 0 |

- **兼容性**：扩展。`runSequential` 签名与返回值不变；两个总闸**同批改**参数解析（§2.3），改法是把带值开关与探针名分开。`check-p0.mjs` 有自己的 `runOne`（`:92`）与文件日志（`:128`），本项不碰——那套「输出落文件」是为沙箱里管道 `EPERM` 准备的（`:24-25`）。
- **自测**：`scripts/_check-runner-test.mjs`（`node --test` 显式跑，`_` 前缀不会被自动发现）断言：① 两条各 sleep 300ms 的 fixture，`concurrency=2` 时 `wallMs < 450`、串行 `> 550`；② `runSequential` 返回值是 `number` 且等于失败条数；③ fixture 打印的 `process.env.TEMP` 落在已存在的 `NUMA_PROBE_TMP` 下、`NUMA_PROBE_REAL_HOME` 等于跑测试前的 `HOME`；④ 一次运行同时产出 `<gate>/<probe>/report.json` 与顶层 `<runId>/report.json`，字段 `exitCode/durationMs/summary` 与 `code/ms/summary` 一致，且顶层 `gates[0].name === gate`；⑤ 写 21 组后 `runs.length === 20`。
- **验收**：`node scripts/check-core.mjs --concurrency=4 --report --json` 两次 `wallMs` 差 < 30%，计时文件、`artifacts/<runId>/core/*/report.json`、顶层 `artifacts/<runId>/report.json` 三处都有本轮内容。反向：跑一条 `await sleep(1e9)` 的 fixture，必须 `status=timeout`、退 1、不计成 `passed`。
- **工作量/风险**：约 200 行 + 测试 110 行，依赖 T1 清单。最可能翻车：注入目录没建导致全红（流程第③步的硬前置）；以及顶层 `report.json` 的多 gate 合并——两个 gate 同时跑（X2 之后）要抢同一份文件，靠 `.tmp`+rename 与「只替换自己那条」把冲突面压到最小。

## 5 T3 假 LLM 的故障剧本

- **目标与范围**：让「第 N 次请求挂死/断流/报错」变成一份 JSON 参数。**不做**故障 × 并发 × 拓扑的笛卡尔积（T4 管可见性），不改按消息形状分派的主逻辑（`_fake-llm.mjs:159-177`）。
- **接口**：新增环境变量 `NUMA_FAKE_LLM_FAULTS=<剧本路径>`；不设 = 今天的默认行为，逐字节不变。剧本放 `scripts/fixtures/faults/*.json`，单对象或 `{rules:[...]}`，按顺序取第一条 `at` 命中的：
```jsonc
{ "version": 1, "rules": [
  { "at": 2, "mode": "cut", "afterEvents": 3 },          { "at": 3, "mode": "status", "code": 500 },
  { "at": 4, "mode": "hang", "hangMs": 600000 },          { "at": 5, "mode": "stream_error", "afterEvents": 1 },
  { "at": 6, "mode": "delay", "delayMs": 2000 } ] }
```
  模式固定五个：`status`（直接回 HTTP 码，非 200 不发 SSE）、`hang`（不回任何字节）、`cut`（先发 `afterEvents` 帧再 `socket.destroy()`）、`stream_error`（发 N 帧后发 SSE 内的 error 帧再 end）、`delay`（睡 `delayMs` 后走默认逻辑）。`at` 的口径是**本进程内第 N 个 `POST /chat/completions`**（从 1 起），不是「第 N 轮对话」——分派看消息形状（`:160-162`），请求序号才是唯一稳定计数。一条规则只命中一次，重复就写多条。
- **数据结构**：命中情况追加到现有 `DSC_FAKE_LLM_LOG`（`:30,40-46`）日志，一行一条便于对账；`at` 与 `mode` 必填，未知键忽略。
- **不改探针就生效的注入方式**：探针都是 `spawn(process.execPath, ['scripts/_fake-llm.mjs'], { env: { ...process.env, ... } })`（`dsh-real-package-e2e.mjs:75-83`、`_sa-resume-e2e.mjs:84-92`），父进程的变量自动传下去。用法：① 本地 `NUMA_FAKE_LLM_FAULTS=… node scripts/ui-dsh-card-e2e.mjs`；② 由 T2 的 pool 注入——`runPool` 接口因此多一个 `extraEnv` 字段（按需透传给每条探针），T3 的剧本路径走它，不需要探针改名。探针一行不改。
- **流程**：① 启动读一次剧本；② 每请求 `at += 1`；③ 找匹配规则，无匹配走默认分派；④ 按 `mode` 改写响应路径（`status` 必须在 `res.writeHead(200)`（`:163`）之前拦）；⑤ 写日志行。
- **边界与错误**：

| 情形 | 行为 | 假端点退出码 |
| --- | --- | --- |
| 剧本文件不存在 / JSON 坏 | WARN 后退回默认（同 `:84-101` 的降级风格） | 0 |
| `mode` 不在枚举 | **启动即退出**并列出合法值（跑起来才报会表现为「连不上」，最难查） | 2 |
| `at` 超出总请求数 | 全程不命中，收工打 WARN「可能 at 写错」 | 0 |
| `hang` 撞探针 300 秒超时 | 探针先超时 → runner 记 `timeout`，假端点被 kill | 由 runner 判 1 |
| 命中 `NUMA_GATE_DISABLE` 里任何一项 | 与本项无关：假端点不是门禁，不受该变量控制 | — |

- **兼容性**：只改 `_fake-llm.mjs` 内部 + 新增 fixture；`DSC_FAKE_LLM_PORT/DELAY/TOOL/LOG` 语义全不变（`:14-22`）。现有 4 个文件提到它（`dsh-real-package-e2e.mjs:75`、`_sa-resume-e2e.mjs:84`、`ui-dsh-card-e2e.mjs:27`、`superagent-e2e-test.mjs:209` 的注释）都不动。
- **自测**：`scripts/fault-inject-test.mjs`（自己起假端点、自己发请求）断言：① 不设剧本时第 1 个请求 200 且收到 `tool_calls` 帧；② `cut afterEvents=3` 时恰好收 3 帧后关闭且无 `[DONE]`；③ 同进程第 2 个请求恢复正常；④ `status 500` 时响应码 500 且 body 含剧本字符串。
- **验收**：`node scripts/fault-inject-test.mjs` 退 0（不碰界面词表，不需要 `--import _i18n-alias`）。反向：把 `at` 改成 99，测试必须红在「未命中」断言上。
- **工作量/风险**：约 160 行 + 测试 80 行。最可能翻车：`cut` 要在 `send()`（`:50-52`）里埋计数器，而 `streamToolCall` 一口气发完（`:105-125`）窗口太窄；改成「发完第 N 帧即 destroy」，断言「没有 `[DONE]`」而不是平台相关的连接重置信号。

## 6 T4 能力矩阵（24 格）

- **目标与范围**：把「六件套 × 四类路径」哪些格子有探针印出来。**只做可见性**，不判覆盖率、不逼人补格子。
- **接口**：`node scripts/probe-inventory-check.mjs --matrix [--json]`，门禁名同 T1（`probe-inventory`，受 `NUMA_GATE_DISABLE` 控制）；只有格子写错才退 1。
- **数据结构**：常量 `CAPABILITY_MATRIX` 24 键 `'<tool>/<path>'`，值为探针文件名或 `gap:<理由>`；工具取 `docs/development.md:61` 的六件套（`bash/read/write/edit/glob/grep`），路径取 `normal/denied/timeout/interrupt`；`--json` 的 `matrix` 字段给 `{tools, paths, cells:[{tool, path, value, exists}]}`。
- **流程**：① 24 键必须齐（缺键 → 1，防有人删格子）；② `gap:` 开头不校验存在性，只计数并打印「gap 共 N 格」；③ 文件名必须在 `scripts/` 存在且属于 T1 的 A–F 任一类；④ 默认打印表格。
- **边界与错误**：

| 情形 | 行为 | 退出码 |
| --- | --- | --- |
| 常量少一个键 | 点名缺哪格 | 1 |
| `gap:` 后理由为空 | 点名并要求写理由 | 1 |
| 格子里探针不存在 | 点名（概要的验收正是这条） | 1 |
| 工具清单与 `docs/development.md:61` 不一致 | WARN（文档漂移，不判红） | 0 |
| 命中 `NUMA_GATE_DISABLE=probe-inventory` | 打印一行后跳过 | 0 |

- **兼容性**：挂在 T1 脚本里，`--matrix` 是可选参数；`check:all` 只跑不带它的版本。
- **自测**：加进 T1 的测试：① `--matrix` 恰好 24 行；② 删一键必须红；③ 某格改成不存在的文件名必须红。
- **验收**：`node scripts/probe-inventory-check.mjs --matrix` 打印 24 行退 0；把 `bash/denied` 改成 `no-such-test.mjs` → 1 并点名。
- **工作量/风险**：约 60 行（含 24 格初值）。风险：有人把 gap 当 KPI 追求「24 格全绿」——脚本注释要写死「这不是覆盖率指标」。

## 7 T5 性能基线

- **目标与范围**：一条纯 Node 命令出三个**离线端点**的中位数（都不启界面），第二次能与基线比。**不做**真 Electron 的主线程/首字测量（`desktop/shots/_perf-stream.mjs:12` 继续人跑），也不自动收紧阈值。
- **接口**：`node scripts/perf-bench.mjs [--write] [--check] [--json] [--out=<file>] [--rounds=<3|5|9>]`；`--out` 缺省 `docs/baseline/perf.json`（自测靠它写临时路径，绝不碰仓库基线）；门禁名 `perf-bench`。退出码 0 正常（含「只报告」）/ 1 超预算 / 2 工具问题。
- **度量方法**（写进脚本常量）：每端点先 `globalThis.gc?.()`（`desktop/shots/load-bench.mjs:34` 已这么做），跑 1 轮预热丢弃，再 5 轮取**中位数**；单轮只量目标函数（`Session.load` / `Transcript.replayHistory` / `foldSessionUsage`，对标 `load-bench.mjs:37-41` 与 `src/core/usage-log.ts:332`）。fixture **运行时**在临时目录生成（固定 300 轮 + 1 次工具调用、时间戳全固定），不入 git。
- **数据结构**（`docs/baseline/perf.json`）：
```jsonc
{ "version": 1, "runId": "…", "measuredAt": "…",
  "machine": { "cpu": "AMD Ryzen 9 5900X 12-Core Processor", "cores": 24, "platform": "win32", "node": "v24.19.0" },
  "tolerance": null,
  "endpoints": { "sessionLoad": { "ms": 4.2, "samples": [4.1,4.4,4.2,4.0,4.3] }, "replayHistory": { "ms": 11.8, "samples": [11.5,12.0,11.8,11.7,12.1] }, "foldUsage": { "ms": 6.4, "samples": [6.3,6.6,6.4,6.2,6.5] } } }
```
  `tolerance: null` = **只报告不判红**（第一批就是它）；写数字（如 `1.5`）= 实测超过 `基线 × 1.5` 才红。`machine` 不匹配只 WARN——换机器换的是环境不是代码。
- **流程**：① 检查 `lib/` 存在；② 生成 fixture；③ 逐端点测量收样本；④ `--write` 原子写 `--out`（`.tmp`+rename）；⑤ `--check` 逐端点算倍数，超了列「端点/实测/预算/倍数」；⑥ 摘要走 stderr、JSON 走 stdout。
- **边界与错误**：

| 情形 | 行为 | 退出码 |
| --- | --- | --- |
| 基线不存在 / 未 build（缺 `lib/core/session.js`） | 分别报「先跑 `--write`」「缺哪个产物」，不猜默认值 | 2 |
| `tolerance: null` | 只打印倍数与「本次不判红」 | 0 |
| `machine` 不同（换机器/CI） | WARN + 打印两边 `machine`，不判红 | 0 |
| 测量条件不可靠（未开 `--expose-gc`，或 5 轮 max/min > 3 倍） | 记 `gc:false` / WARN「本轮不可信」，都不判红 | 0 |
| 命中 `NUMA_GATE_DISABLE=perf-bench` | 打印一行后跳过，不写基线 | 0 |

- **兼容性**：纯新增；挂夜跑（`verify.yml:96-122` 末尾），不进推门。`desktop/shots/load-bench.mjs` 与 `desktop/shots/_perf-stream.mjs` 保留不替换。
- **自测**：`scripts/perf-bench-test.mjs` 断言：① `--write --out=<临时文件>` 后结构合法（三端点、`samples` 长 5、`machine.cpu` 非空）且仓库 `docs/baseline/` 未被改动；② 该文件 `tolerance` 改 `0.001` 后 `--check --out=<同一文件>` 退 1 且输出含「超过」；③ `tolerance: null` 时同一份数据退 0；④ `--json` stdout 可解析且无摘要文字。
- **验收**：`node --expose-gc scripts/perf-bench.mjs --write` 退 0 并生成基线；`node --expose-gc scripts/perf-bench.mjs --check` 退 0。反向：把基线 `sessionLoad.ms` 改 `0.001`、`tolerance` 改 `1.5` 再 `--check`，必须退 1 并点名。
- **工作量/风险**：约 210 行 + 测试 80 行，依赖 build 产物。风险是 flake：`tolerance` 默认 `null`，判红要等 CI 跑满两周拿到波动区间（README §4 的「T5 →（夜跑）→ 后续判红」）。

## 8 T6 BUG 台账检查

- **目标与范围**：让 `docs/bugs.md` 从作文变成可校验数据。**不**判断「探针真的覆盖了该 bug」——要人读，写进脚本注释当边界说明。
- **接口**：`node scripts/bugs-check.mjs [--json] [--file=<md 路径>]`；门禁名 `bugs`。退出码 0 无问题 / 1 有问题 / 2 文件读不了或参数错。
- **数据结构**：每条小节内新增一行 `- **类别**：产品缺陷 | 探针漂移 | 文档口径`（无默认值，逼填报人判一次）；`--json` 给 `{version, runId, bugs:[{id, line, category, acceptanceLine, refs}], problems:[{id, line, rule, message}]}`。四条规则：① 每条必须有验收行，接受 `**验收**：…`、`**验收**` 换行接内容、`验收：…` 三种写法；② 验收行里出现的 `scripts/*.mjs`、`desktop/shots/*.mjs` 必须存在；③ 索引表（`bugs.md:39-51`）编号集合 == 正文 `## BUG-` 集合（双向）；④ 类别值必须在三值枚举内。
- **流程**：① 按 `^## BUG-(\d{4})：` 切小节，**每节的窗口是从标题到下一个 `## BUG-`（或文件尾）**——不能用「首 40 行」：`BUG-0001` 的验收在 `:98`（节内第 44 行）、`BUG-0002` 在 `:178`、`BUG-0008` 在 `:533`（节内第 42 行），40 行窗口会把这三条全误报；② 每节内抽字段与验收行；③ 解析索引表；④ 逐规则比；⑤ 人类按小节分组打印，`--json` 给机器。
- **边界与错误**：

| 情形 | 行为 | 退出码 |
| --- | --- | --- |
| `--file` 指向的文件不存在 | 报路径 | 2 |
| 同一编号出现两次 | 报重复 + 两处行号 | 1 |
| 类别写成「缺陷」 | 报非法值 + 三个合法值 | 1 |
| 验收行引用不存在的路径 | 报 `文件:行号` 与原路径（概要的验收正是这条） | 1 |
| 验收是自由文本、不含路径 | 通过（规则②只管出现的路径，不要求必须有） | 0 |
| 命中 `NUMA_GATE_DISABLE=bugs` | 打印一行后跳过，记 `skipped` | 0 |

- **兼容性**：纯新增，挂 `check:all`。**上线同批补 4 条验收行**：`BUG-0005`(345)、`0009`(540)、`0010`(573)、`0011`(610)——`0008` 的 `**验收**`（`:533`）换行接内容，按规则①已通过，不用改；再给 11 条各补 `**类别**`（`0009/0010/0011` 逐条判：`0010` 含「缺英文译本」的产品缺陷，不能一律填「文档口径」）。
- **自测**：`scripts/bugs-check-test.mjs`（`--file` 指临时 md）断言：① 合法样例（含三种验收写法、验收行在节内第 50 行之后）退 0；② 删一条验收行 → 1 且 `rule=missing-acceptance`；③ 索引表多一个 `BUG-0099` → 1；④ 引用 `no-such.mjs` → 1 且 `message` 含该文件名。
- **验收**：`node scripts/bugs-check.mjs` 退 0。反向：把 `bugs.md:98` 的命令改成 `_diag-bash-sandbox-typo.mjs`，必须退 1 并**指出第 98 行**（窗口对了才定位得到）。
- **工作量/风险**：约 130 行 + 测试 80 行。风险是格式继续漂移（写成「验证：」）——报错文案直接给正确写法，并同步改 `bugs.md:6-9` 的「怎么加一条」。

## 9 T7 覆盖率（只统计 runner 自身）

- **目标与范围**：先有一个诚实的数字与它的口径说明。**不做** per-file 阈值、不做 exclusions 清单、不引 c8/nyc（`package.json:57-81` 的 23 个 devDependency 不动）。
- **接口**：`node scripts/coverage-report.mjs [--json] [--out=<file>]`；门禁名 `coverage`；内部跑 `node --experimental-test-coverage --test scripts/_check-runner-test.mjs`（T2 那份自测）。退出码 0 正常 / 1 自测失败 / 2 环境不支持或解析失败。
- **口径限制（必须同时出现在产物与终端）**：`--experimental-test-coverage` 只统计**本进程**；215 条被自动发现的探针都是 `spawn` 出去的独立进程（`_check-runner.mjs:109-118`），字节码不在父进程里。所以产物 `scope` 固定 `runner-only`，含义是「`_check-runner.mjs` 被它自己的单测覆盖了多少」，**不代表任何产品代码覆盖**。真覆盖要等 `NODE_V8_COVERAGE` 汇总（约 120 行），本项只留 TODO。
- **数据结构**（`coverage/summary.json`，目录进 `.gitignore`）：
```jsonc
{ "version": 1, "scope": "runner-only", "tool": "node --experimental-test-coverage", "nodeVersion": "v24.19.0",
  "files": [{ "path": "scripts/_check-runner.mjs", "linePct": 62.5, "lines": 96, "covered": 60 }],
  "totals": { "linePct": 62.5 },
  "notCounted": ["215 条自动探针（spawn 的子进程）", "4 条不进门禁的 -e2e.mjs", "src/**（探针 import 的是 lib/ 产物）"],
  "note": "只描述 runner 自身，不是产品覆盖率，不得写进 README 当覆盖率炫耀" }
```
- **流程**：① 版本能力检查（`engines` ≥22.19）；② spawn `--test` 抓文本表格；③ 逐行解析 `file | line %`；④ 原子写 `--out`；⑤ 终端大字打印 `scope=runner-only`。
- **边界与错误**：

| 情形 | 行为 | 退出码 |
| --- | --- | --- |
| Node 不支持该 flag | 报版本并给「至少 22.19」 | 2 |
| `_check-runner-test.mjs` 不存在 | 报缺自测，不静默跳过 | 2 |
| 表格解析失败（Node 改输出格式） | 原始文本写 `coverage/raw.txt` 再退 2（绝不写 0% 的假报告） | 2 |
| 单测自身失败 | 转述退出码，不写 summary | 1 |
| 覆盖率 0% | 照写 `linePct: 0`，退 0（只报告不判红） | 0 |
| 命中 `NUMA_GATE_DISABLE=coverage` | 打印一行后跳过 | 0 |

- **兼容性**：纯新增，只进夜跑（probe job 末尾），不改现有脚本与依赖。
- **自测**：`scripts/coverage-report-test.mjs` 断言：① `scope === 'runner-only'` 且 `notCounted` 非空；② `files` 含 `_check-runner.mjs`；③ 喂一份假表格给解析函数（解析函数与 spawn 解耦，可从测试直接调），百分比与文本一致；④ 未知格式抛错而不是返回 0。
- **验收**：`node scripts/coverage-report.mjs` 退 0 并生成 summary。反向：把解析正则改坏（或喂乱文本），测试必须红——专门防「显示 0% 但没人发现」。
- **工作量/风险**：约 90 行 + 测试 50 行。**上线前必须在 Node 22.19 复验一次** `node --experimental-test-coverage --test <file>` 的表格格式与退出码（本机只验过 24.19），再写死解析正则。

## 10 T8 请求快照

- **目标与范围**：一条固定场景的「发给模型的请求」定格，改动即 diff。**不做**扫描式多场景（不做 codex 那种 1764 个 `.snap`）。
- **接口**：`node scripts/context-snapshot-test.mjs [--init-snapshot] [--json] [--snapshot=<path>]`；`--snapshot` 缺省 `scripts/context-snapshot.snapshot.json`（自测靠它写临时路径）；门禁名 `context-snapshot`，`stage: ["nightly"]`（要 `pnpm build`，不进推门）；前置 `pnpm run build`。退出码 0 一致 / 1 不一致或缺快照 / 2 环境问题。
- **固定场景**：`system`（固定正文）→ `user`「跑一下 `node -v`」→ `assistant`（带 `tool_calls`）→ **6 条工具结果** → `assistant`（固定正文），走两遍投影链。必须 6 条：微压缩默认只保留最近 5 条（`microcompact.ts:24`）、单条省 256 token 才清（`:27`）。
- **让微压缩真的触发（配置必须写全）**：插件配置不在 `config.yaml`，在 `<临时 HOME>/.dsc/plugins.json` 的 `entries[].config`（读 `src/core/plugin-registry.ts:310-339`，写 `:362-378`）。落盘内容逐字如下：
```jsonc
{ "version": 1, "entries": [
  { "file": "microcompact", "disabled": false,
    "config": { "enabled": true, "keepRecent": 1, "minSaveTokens": 0, "minFreePercent": 0 } } ] }
```
  `minFreePercent` 必须显式写 0：默认是 **25**（`src/packages/microcompact/index.ts:74`），门槛判据在 `planWorthApplying()`（`microcompact.ts:185-190`）——整轮清理量不到提示词总量的 25% 就一条都不清，那 `microcompactApplied` 会恒为 false，改 `microcompact.ts:21` 也不会红。三个值的钳制区间：`keepRecent` 1..50、`minSaveTokens` 0..4000、`minFreePercent` 0..80（`index.ts:80-83,93-95`），所以 0 是合法下限、不会被打回默认。
- **数据结构**（快照文件）：
```jsonc
{ "version": 1, "scenario": "bash-then-text-6-results", "capturedWith": { "node": "v24.19.0", "platform": "win32" },
  "request": { "messages": [{ "role": "system", "content": "…" }] },
  "invariants": { "reconstructable": true, "secondPassIdentical": true, "microcompactApplied": true } }
```
- **流程**：① 临时 HOME 建 `.dsc/plugins.json`（上面的内容）与最小 `config.yaml`（照 `context-pipeline-test.mjs:25-30`）；② `createKernel` 装配喂固定消息；③ 走投影链，**断言至少一条工具结果被换成 `CLEARED_TOOL_RESULT_PREFIX` 开头的占位符**，否则直接判失败（防「场景退化」）；④ `snapshotMessages()`（`request-invariant.ts:88`）输出做**归一化投影**——丢 `ts`（`:110`）、`call_*.id` 换 `call_#1`、日期/版本段换 `<DYNAMIC>`，清单是脚本常量、清单外字段一变就算 diff；⑤ 与 `--snapshot` 比，不同则打印首个差异的 JSON 路径与两侧值。
- **边界与错误**：

| 情形 | 行为 | 退出码 |
| --- | --- | --- |
| 快照不存在且没给 `--init-snapshot` | 报「首次生成请显式加 `--init-snapshot`」 | 1 |
| 设了 `UPDATE_SNAPSHOTS=1` | **只提示不自动更新**：打印「本脚本不接受环境变量刷新，请用 `--init-snapshot` 并单独提交」，仍按比对走 | 1（不一致时） |
| `lib/` 未 build | 报缺产物并提示 `pnpm run build` | 2 |
| 微压缩没生效（`microcompactApplied: false`） | 直接判失败，提示检查 `plugins.json` 的 `minFreePercent` | 1 |
| 命中 `NUMA_GATE_DISABLE=context-snapshot` | 打印一行后跳过 | 0 |

- **兼容性**：复用 `_testkit.mjs:307-325` 的 `snapshotJson`，但**显式传 `{ update: false }`**——`:308` 默认读 `UPDATE_SNAPSHOTS`，不显式传就会被一键刷新掩盖回归（与 improvements.md §1.4 一致）。不改 `_testkit` 本身。
- **自测**：`scripts/context-snapshot-test-test.mjs` 断言：① 缺快照且无 `--init-snapshot` → 1；② 设 `UPDATE_SNAPSHOTS=1` 且内容不同 → 仍 1，stdout 含「不会自动更新」；③ 快照改一个字符 → 1 且输出含该 JSON 路径；④ 归一化函数对 `ts` 不同的两份输入产出同一结果；⑤ 全流程 `--snapshot=<临时路径>`，仓库内快照不被写。
- **验收**：`pnpm run build && node scripts/context-snapshot-test.mjs` 退 0。反向：改 `src/packages/microcompact/microcompact.ts:21` 的 `CLEARED_TOOL_RESULT_PREFIX` 一个字符，重新 build 后重跑必须退 1 并 diff 出那一行（6 条结果、`keepRecent:1` 下第 1 条必被清，这条才有意义）。
- **工作量/风险**：约 120 行 + 1 份快照 + 测试 70 行。风险：动态段（日期、env 快照、todo 提醒）漏归一化就天天红；缓解是归一化清单与断言绑定，清单外一变就报字段路径逼人做决定。

## 11 T9 真机检查的分类与执行位置

- **目标与范围**：给「跑不了纯 Node 的检查」定分类与执行位置。**工作流文件由 Q4 负责**（[`02-quality-cicd.md`](02-quality-cicd.md) 的 `verify-windows.yml`），本项只出分类表与失败处置，不重复设计 YAML。
- **接口**：不新增脚本；归属与 `@platform` 统计取 `probe-inventory-check.mjs --json` 的 `platforms` 键（T1 已定义），失败处置由 Q4 的 workflow 调 `gh issue create`。
- **数据结构**（分类表，落 `docs/development.md` 的「验证面」一节，README §6.5 要求文档同批）。两套口径分工写死：**分类看「是否被 `check-core`/`check-ui` 自动发现」**，**执行位置看文件头的 `@platform` 元数据**：

| 类 | 判据 | 例子 | 执行位置 |
| --- | --- | --- | --- |
| ① 本机沙箱/宿主 | 不被两个自动聚合器发现，且要真进程/真 ACL/真 PATH | `check-p0.mjs` 的 16 条（`:5-12`） | 手动（`gate.json` 的 `manual`），推门只打提醒行 |
| ② Windows 专属语义 | 文件头 `@platform win32` | `mcp-command-resolve-check.mjs`（`check-p0.mjs:67` 标了 `platforms`） | Windows runner 夜跑（Q4 的文件）；①类里的同名条目以②优先，①只在动过沙箱/PATH 时手动全跑 |
| ③ 真 Chromium/Electron | 要解包好的 Electron | 7 条 `ui-*-e2e.mjs`（`check-ui.mjs:32-33,40`）；`check:dsh` 里的 `dsh-real-plugin-check.mjs`（`package.json:34`） | 手动：ui-e2e 一段（要真 Chromium，CI 稳定后再上夜跑）；`check:dsh` 归夜跑 |
| ④ 真桌面窗口 | 要可见窗口与 PowerShell | `desktop/shots/*.mjs`、`ui-hmr-machine.mjs` | 手动，只留截图与读数 |
| ⑤ 不被自动发现的非 ui `-e2e` | 文件名以 `-e2e.mjs` 结尾但非 `ui-` 前缀，两个总闸都不收 | 4 条：`dsh-real-package-e2e.mjs`、`plugin-swap-e2e.mjs`、`remote-e2e.mjs`、`_sa-resume-e2e.mjs` | `plugin-swap-e2e`→`check:plugin`(`package.json:39`) 夜跑；`remote-e2e`→`check:remote`(`:36`) **手动**（要真远端环境）；`dsh-real-package-e2e` 目前**无人跑**，挂 `check:dsh` 后归夜跑；`_sa-resume-e2e` 是 `_` 共用件，归④手动 |

- **夜跑 e2e 失败处置**：不阻塞合并（夜跑没有 PR 上下文），但必须自动开 issue：标题固定前缀 `[nightly-e2e] <探针名>`，正文带 `runId`、失败探针名、`artifacts/<runId>/...` 链接、最后 40 行 stdout；同一探针已有未关 issue 时追加评论而非新建（按标题去重）。「是否阻塞发布」的判据放在 02 分册。
- **流程**：① 分类表写进文档；② 每条探针按 `@platform`/`@needs-build` 标注；③ 夜跑按类分组；④ 第③⑤类失败走开 issue 步骤；⑤ 第①②④类失败只留产物。
- **边界与错误**：

| 情形 | 行为 | 退出码 |
| --- | --- | --- |
| 平台不匹配（Linux 跑 `@platform win32` 探针） | `skipped`，不算失败 | 0 |
| 机器上没 Electron 解包产物 | 第③类整档 `skipped` + 一行说明 | 0 |
| 截图没产出但断言过了 | 判失败（产物缺失本身就是 bug） | 1 |
| 同一探针同时落①与② | 按②（夜跑）执行，①只在手动时全跑 | — |
| 分类表里的探针被删 | T1 的失效登记检查兜 | 1 |

- **兼容性**：不改四个现有脚本；`check:p0` 继续手动（README §1）。`dsh-real-plugin-check` 归 `check:dsh`（`package.json:34`，`gate.json` 里是 `nightly`），**不能**写进 `manual`。新增只是文档一节 + 探针元数据标注。
- **自测**：本项无新脚本，自测落在 T1 测试里三条：① `--json` 的 `platforms.win32` ≥ 1（证明标注活着）；② 7 条 `ui-*-e2e.mjs` 全落 A 类，4 条非 `ui-` 的 `-e2e.mjs` 全落第⑤类且每条在表里有执行位置；③ 第①类每条都能在 `probe-manual.json` 或 `check-p0.mjs` 找到出处。
- **验收**：`node scripts/probe-inventory-check.mjs --json` 的 `platforms.win32` 计数 > 0；Windows runner 上故意改坏一个 Windows 路径拼接，Q4 的 job 必须红；夜跑人为让一条 e2e 失败，必须出现带 `[nightly-e2e]` 前缀、正文有 artifacts 链接的 issue。
- **工作量/风险**：文档 45 行 + 11 条探针标注，依赖 Q4 先出骨架。风险是 CI 分钟数（Windows 按 2 倍计费）：第②类只放冒烟子集。

## 12 X1 变更影响分析

- **目标与范围**：改了哪些文件 → 该跑哪些探针，用于本地与推门。**不做**模块级依赖图（不做 Vitest 式增量），只做「标注 + 路径前缀交集」。
- **接口**：`node scripts/probe-impact.mjs [--base=<ref>] [--json] [--list]`；`check-core.mjs --affected=<ref>` 与 `check-ui.mjs --affected=<ref>` 复用同一函数（`=` 写法见 §2.3，裸写法退 2）。门禁名 `probe-impact`。退出码 0 正常 / 2 git 不可用或参数错。
- **数据结构**（`--json`；探针头部按 README §2.5 写 `// @touches src/core/session.ts, src/packages/microcompact`，可指文件或目录前缀，只解析前 20 行）：
```jsonc
{ "version": 1, "runId": "…", "base": "origin/main", "changed": ["src/core/session.ts", "package.json"],
  "selected": ["session-dedupe-test.mjs", "context-pipeline-test.mjs"],
  "reasons": { "session-dedupe-test.mjs": ["@touches: src/core/session.ts"] },
  "unannotated": ["llm-timeout-test.mjs"], "globalTrigger": "package.json", "fallbackAll": false }
```
- **交集算法**：① 改动集合 = `git diff --name-only <base>...HEAD` ∪ 未提交 `git diff --name-only` ∪ `git ls-files --others --exclude-standard`；② rename 用 `--diff-filter=R` 同时收旧名与新名；③ 每条探针的 `touches` 与改动集合求交（路径相等，或改动路径以 `touches` 目录为前缀）；④ **没有 `@touches` 的探针一律入选**（宁多跑不漏跑，README §2.5 同一句）；⑤ `GLOBAL_TRIGGERS`（`package.json`、`pnpm-lock.yaml`、`tsconfig.json`、`scripts/_check-runner.mjs`、`_testkit.mjs`、`_fake-llm.mjs`）任一被改 → `fallbackAll: true` 全跑。
- **流程**：① 定 base（默认 `origin/main`，取不到退 `HEAD~1`）；② 取改动集合；③ 扫 `scripts/*.mjs` 前 20 行抽元数据；④ 求并集去重排序；⑤ 输出。
- **空集策略（与两个总闸对齐）**：`selected` 为 0 条时，`probe-impact` 退 0；两个总闸走 `--affected` 且选中 0 条时，打印「无相关探针，未运行」并**退 0**——**不**落进 `check-core.mjs:30-33`、`check-ui.mjs:45-48` 的「没找到探针」退 2 分支，那条是「清单配置错了」，与「这次改动确实不相关」不是一回事。
- **边界与错误**：

| 情形 | 行为 | 退出码 |
| --- | --- | --- |
| 不是 git 仓库 / 无 git | 报错并提示改用显式文件清单 | 2 |
| `--base` 用空格写法 / 该 ref 不存在 | 空格写法退 2 并给正确写法；ref 不存在则**退化成全跑**并 WARN（漏跑代价大于多跑） | 2 / 0 |
| 没有任何探针带 `@touches` | `unannotated` = 全部 215 条自动探针，`fallbackAll: true` | 0 |
| 改动命中 `GLOBAL_TRIGGERS` / 命中 `NUMA_GATE_DISABLE=probe-impact` | 全跑（宁多跑） | 0 |
| `--json` 与人类输出同时要 | stdout 只有 JSON | 0 |

- **兼容性**：纯新增；`check-core`/`check-ui` 只加可选 `--affected=<ref>`，不加参数时行为与今天完全一致（`--list` 与点名跑法不变）。`check:all` 不加 `--affected`（全量是它的语义）。
- **自测**：`scripts/probe-impact-test.mjs`（临时 git 仓库）断言：① 改 `src/core/session.ts` 后 `selected` 含 `session-dedupe-test.mjs`；② 两条探针都不写 `@touches` 时 `selected` 含它们且 `fallbackAll` 为 true；③ 改 `package.json` 触发 `globalTrigger`；④ `--base` 指向不存在 ref 时 `fallbackAll` 为 true 且退 0；⑤ 改动完全无关时 `selected` 为空、退 0，且调总闸（fixture 里直接调选子集函数）打印「无相关探针，未运行」后返回 0。
- **验收**：`node scripts/probe-impact.mjs --base=HEAD~1 --json` 可解析且 `selected` 非空；改 `src/core/session.ts` 后必须含 `session-*-test.mjs`。反向：把某条探针的 `@touches` 写成不存在的路径，`probe-impact-test.mjs` 必须红——防「标注写错后永远命中不了、却看起来正常」。
- **工作量/风险**：脚本约 150 行 + 测试 90 行 + 人工先标 Top 50（其余靠「未标注即全跑」兜底）。依赖 T1 的清单。最可能翻车：标注路径写错导致静默漏跑，所以必须留这条反向用例。

## 13 落地顺序

先做无依赖、当天可验的 **T1（含 T4）、T6、X1**（纯读文件 + git）；再做依赖 T1 清单的 **T2、T3**；然后是需要 `pnpm build` 的 **T5、T8** 与依赖 T2 自测的 **T7**；**T9** 最后，等 Q4 的 Windows 骨架落地。依赖图与 README §4 一致：T1 是 T2/T4/X1 的地基；`report.json` 契约（README §2.3）的落盘归 T2 流程第⑧步，X2 的 `gate-run.mjs` 落地后接管，O5 只读不重写。
