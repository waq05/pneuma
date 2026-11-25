# 审查报告：03-spec / 04-observability

> 被审：`03-spec.md`（S1–S4，230 行）、`04-observability.md`（O1–O6，241 行），仓库 `D:\dsc` @ `fix/sandbox-fold-injection`。
> 基准：`design/README.md`（共享契约 + §2.6.1 硬决策）、`05-acceptance.md` §4 的 12 条清单、`../improvement-design.md` §4/§5。
> 本文只读审查，未改被审文档。文中所有行号都是本次在源码里逐行看过的。

## 0 判定

**总判定：有条件放行。** 细分：**03 有条件放行**（结构与事实底子扎实，但自测落点与 `check:core` 的发现规则硬冲突，S3 的现状前提写错）；**04 打回一轮**（两处 CLI 挂点行号指到 help 文本、O6 的索引复用口径与代码实际行为相反，这两处会让实施者直接写错）。

一句话理由：两册的「现状与数字」抽样 6/10 完全对得上，设计方向与契约 §2.6.1 一致；但 03 有一条会让新测试变成孤儿的硬冲突，04 有两处照抄会写错的落点与口径。

## 1 证据抽检（10 行表）

| # | 文档 | 引用 | 判定 | 核对结果 |
| --- | --- | --- | --- | --- |
| 1 | 03 | `src/core/host-methods.ts:25`（含 `:131`/`:142`/`:145`） | PASS | `:25` 是 `export const INVOKABLE_METHODS = [`，`:128` `] as const satisfies`，`:131` `UnlistedInvokable`，`:142` 集合，`:145` `isInvokableMethod`；逐条数下来正好 84 条，与文中「84 条」一致 |
| 2 | 03 | `ui-shell/packages.json:1-10` | FAIL（轻） | 文件确有 9 条映射，但只有 7 条是 `../src/packages/ui-*/ui/index.ts`：`:2` 是 `"./src/plugin-api.ts"`，`:4` 是 `"../src/packages/ui-core/index.ts"`（无 `ui/`）。文中「9 个包名映射到 ui-*/ui/index.ts」不成立 |
| 3 | 03 | `scripts/style-check.mjs:40`、`:55` | PASS | `:40` `SCAN_DIRS` 含 `'desktop/src'`，`:55` `if (!existsSync(abs)) return`；`desktop/src` 确实不存在，静默跳过成立 |
| 4 | 03 | `AGENTS.md` 70 行 / 2302 字符 / 31 条规则行 / `:66`、`:67` | PASS | 实测 70 行、2302 码点、按 `^\s*(-|\d+\.)\s` 收 31 条；`:66`「全文 ≤2000 字」、`:67`「规则配门禁」——全中 |
| 5 | 03 | S3 现状「全仓没有任何链接或路径检查（`scripts/` 零命中）」 | FAIL | `scripts/readme-test.mjs:76-77` 就在断言「README 里每个相对链接都存在」，`:176` 还查文档里提到的路径；它是 `check:core` 自动收的探针。这句现状是错的 |
| 6 | 04 | `log/index.ts:48`（含 `:188-193`、`:189`） | PASS | `:48` `const TAIL_MAX = 200`；`:189` 用 `Math.min(..., TAIL_MAX)` 钳制；`:188-193` 的 `tail()` 只切 `ctx.logger.buffer`，全程不读盘。三个断言都对 |
| 7 | 04 | `bundle.ts:21`、`doctor/index.ts:183`、`bundle.ts:125` | PASS | `:21` `LOG_TAIL_LIMIT = 300`；`doctor/index.ts:183` `logTail: log?.tail(300) ?? []`；`bundle.ts:125` `logs: { lines, tail }`。矛盾链条（300→200 钳）成立 |
| 8 | 04 | `usage-log.ts:30-59`、`:68-76`、`:79-81` | PASS | `UsageRecord` 30–59、`UsageToolRecord` 68–76、`usageLogFile()` 79–81，`t/i/o/ch/cm/sid/lm/ft/d/k` 逐字对得上；注意真实路径是 `src/core/usage-log.ts`（不在 `src/packages/agent/`） |
| 9 | 04 | `session-index.ts:22-25`、`:185`、`:601`、`:76-89` | FAIL | 版本 22、文件名 25 对；但 `:601` 是 **private `strictHits`**，公开的 `search()` 在 `:592-598` 严格无命中会转 `relaxedHits` 返回 `fuzzy:true`；`:76-89` 的命中字段叫 `file` 不叫 `path`，另有 `fuzzy?` |
| 10 | 04 | `bin/dsc.js:44-53` 的「子命令交给 cli 包」分支 | FAIL | `:44-53` 是 `--help` 的用法文本；真正的分派在 `:57-66`，且判据只有 `first === 'config' \|\| first === 'plugin'`，其余全落 `:67` 的 else 给 boot |

## 2 契约一致性（逐项）

- **`runId` 格式**：README §2.1 是 `YYYYMMDD-HHmmss-4 位小写十六进制`；04 §1 表写成「4 位十六进制」，漏了「小写」，而同节自测又要求按 §2.1 正则校验——文字与自测口径不一致（轻）。03 全册不涉 `runId`，无偏差。
- **日志字段名**：04 §1 的 `runId/sessionId/turnId/toolCallId` 与 §2.6 逐字一致，且明确「只进日志、不进会话事件」，符合 §2.6.1 硬决策。PASS。
- **退出码 0/1/2**：03 四块都写 0/1/2，且 S1 的「白名单文件读不到 → 2」正确区分工具坏与断言失败，PASS。04 有一处偏差：O2 把「找不到这个会话」定为 **1**，但契约 §2.7 把「参数错」归 2，会话 id 不存在本质是入参错（见 P1-5）。
- **`artifacts/<runId>/<gate>/<probe>/`**：04 O5 路径与 §2.4 逐字一致（`report.json` + `stdout.txt`），门禁级 `artifacts/<runId>/report.json` 与 §2.3 一致。PASS。
- **`gate.json` 的 `stage` 取值**：03 §0 明确 S1/S3 进 `push`、S2 跟随 S1、S4 跟随 S3，取值都在 `push/nightly/manual` 里，PASS。**04 全册没有任何 gate 归属**（六条新命令/探针挂在哪个门禁、哪个 stage 一句没写），与 05 DoD 第 5 条直接冲突（见 P1-8）。
- **`report.json` 字段集**：04 O5 声称探针级 `report.json`「字段全部来自 §2.3，不多一个」，但 §2.4 给探针级文件列的字段是 `{file,status,exitCode,durationMs,summary,touches}`，没有 `artifacts`；O5 又自行加了 `stdoutTruncated`。三处对不上（见 P1-6）。
- **小偏差（已在 P2-8 单列）**：03 把规则结果映射成 `{file:'law/whitelist', status, exitCode, summary}`，这不是 §2.3 里「探针文件名」那一类值，且缺 `durationMs/artifacts`；建议注明 `artifacts: []` 并说明「非探针」。

## 3 审查清单 12 条

1. **接口可落地吗** — 03：基本可以。S1 的 191 个文件、17 条 `ipcRenderer.invoke('dsc:*')`、84 条白名单、35 条 `NATIVE_OPS`（`native-bridge.ts:74`）全部实测复现；5 个动态点逐行对上（`ui-sessions/ui/ui.tsx:303`、`ui-settings/ui/presets.tsx:78`、`ui-team/ui/ui.tsx:423`、`desktop/electron/main/index.ts:845`、`ui-settings/ui/models.tsx:418`）；反例文件 `ui-composer/ui/ui.tsx` 有 1204 行，`:438` 存在。**04 不行**：`bin/dsc.js:44-53` 指错，`host/launch.ts:47` 实际 `launch()` 定义在 `:42`（`:47` 是 `readUiConfig()`）。
2. **契约一致吗** — 见 §2。总体一致，两处硬伤：04 的 `path` vs §2.4 字段集、O2 的退出码 1；另 04 缺 gate 登记。
3. **会不会误报** — 03 S1 有剥注释 + 别名声明 + `allow-dynamic.json` + `law-check:ignore`（空理由反判红），设计到位。**S3 有漏洞**：`docs-check:external` 是**文件级**、只对 `code-path` 生效，而首批约 40 条豁免都落在少数几篇上——那几篇此后整篇 `code-path` 都不查了，新漂移进不来（见 P1-3）。04 规则类检查少，O6 的精确匹配可接受。
4. **会不会漏报** — 03 S1 只扫 `src/packages/ui-*/ui/**`，我核过 `src/packages/<id>/ui` 这种「同包两半边」形态**当前一个都没有**（`_check-runner.mjs:60` 提到的第 1 种落点无人使用），所以不漏；别名转发已明确写进「已知天花板」。04 的漏报（无失败请求行、工具行不计 `ms`）都在文中显式声明，属诚实划界。
5. **正向路径能不能跑** — 03 S1 靠 `read()` 读源码不 import，零构建可跑，这条设计对。**04 有构建依赖隐患**：`run-id-test.mjs` 要测 `resolveRunId()`/`withTrace()`，但 04 没写这两个函数落在哪个文件；若落在 `src/**`（`.js` 说明符），探针只能 import `lib/`，必须先 `pnpm build`，与契约 §6.3 冲突（见 P1-9）。
6. **反向用例真能红吗** — 03 S1 反 1/反 2、S2 反 1/反 2、S3 反 1/反 2 都能红；**S4 反 1 不会红**：压缩后 §5+§1+§6 全搬是 1674 字符，把上限临时改成 1900 仍然通过（见 P1-4）。04 六条反向用例都能红，O4 的「`LOG_TAIL_MAX` 改 0」与 O3 的「第 100 条改 1000」都是好用例。
7. **性能预算** — 03 一块时间估计都没给（S1 扫 191 文件；S3 实际只扫 18 篇——我按它的排除清单算过：107 篇减 archive 50、减 research 39、减 code-review 1、减 development-log 1，加根 `README.md` 与 `AGENTS.md` 正好 18，与它自己写的「实测 18 篇」吻合），只能靠「明显很轻」推断，不满足清单要的「有依据」。04 给了日志体积量化（每行 +90 字节、8 MiB 文件行数降两成），但 O6 扫全部会话文件的上界只写「靠 `--since` 与 mtime 预筛」，没给数字。
8. **与现有门禁冲突吗** — 03 四条都进 `push`，全是纯文本扫描，不碰沙箱/PATH，不会重演 `check-p0.mjs:5-12` 那类「本机环境红」。04 O5 要同批加 `.gitignore`（`artifacts/` 目前不在），这点写对了。**04 的六个新探针没有一条写怎么隔离 `~/.dsc`**，与 05 §2「不碰 `~/.dsc`」冲突（见 P1-8）。
9. **数据契约兼容吗** — 04 O1 的四个字段全可选，`capture()` 单独补 `runId`、`toRecord` 只加不删、`/log` 上限 200→300 有明文告示，兼容处理到位；O4 的包字段「只加不删」也对。唯一破口是 O5 的探针级字段（P1-6）。
10. **可回退吗** — 03 有「先进 `informational: true` 跑一周再转正」的灰度，等于代码层开关，好。但两册都没提 05 §6 的统一开关 `NUMA_GATE_DISABLE`（见 P1-10）。
11. **文档与代码同源吗** — 抽 10 条里 6 条全对、4 条有误（其中 1 条轻微）；表外我又核了 04 的一组 `agent/index.ts` 引用，`:105` `emit`、`:112` `event.type === 'usage'`、`:141-143` 工具行、`:160` active 判据**全部准确**，可见 04 的「现状」是逐行看过写的，错的是少数几处接口落点。03 侧另核实：`docs/development.md:15-17` 三条断链 ✓、`:195` 的 `cordis-host.ts` 实际在 `ui-boot/ui/` ✓、`:388` 把白名单写在 `host-stdio` ✓、`docs/` 107 篇（文里 102）、`development-log.md` 17422 行（文里 17423）、`readme-test` 那条 ✗。
12. **测试自己吗** — 两册的自测都不是空壳（03 S1 第 6 条「对本仓真源码跑 `violations === 0`」是好断言；04 O4 的第 2/3 条覆盖半行与 UTF-8 切行）。**但 03 有一半自测根本进不了门禁**：见 P0-1。

## 4 两册交叉点

1. **S3 会不会把 04 §8 的漂移误报？不会，因为根本扫不到。** S3 的范围是 `docs/**/*.md` + 根 `README.md` + `AGENTS.md`，而 04 §8 交办的两条在 `src/packages/log/README.md:90-91`（我核过原文，04 转述准确）。这个路径不在 S3 范围内，所以 04 那句「交 S3，本册不改」是空头支票：S3 落地后这两条永远没人管。要么 S3 把 `src/packages/*/README.md` 纳入，要么 04 改成「留给 01 或人工」。
2. **S4 的 AGENTS 预算与 04 的日志字段没有冲突**：一个数字符（2302→2000），一个数字节（每行 +90 B），对象不同。真正的重复在 03 内部——S3 的 `link` 规则与已有 `scripts/readme-test.mjs:76-77` 在根 `README.md` 上重叠，同一处断链会被两条探针各报一次（这不是 03 S2 说的「有意重复」，是没报备的重复）。
3. **共享脚本**：03 引用 `docs-check.mjs`（S3 的产物，S4 挂上去）；04 一处未提 `docs-check.mjs`。两册真正的耦合点是 `scripts/_check-runner.mjs`——04 O5 要改 `runSequential` 的签名（加可选 `{gate, runId}`），03 的四个新探针全部靠它发现与执行。04 已写明新参数可选，这点兼容做对了；但 03 的 S1/S2 自测路径反过来又不被 `discover()` 认识（P0-1），两个改动叠在一起会互相坑。
4. **两册对概要设计的偏离，方向都对，但有三处要报备**：
   - 03 S1 把扫描面从「`src/packages/**` + `desktop/electron/**`」收窄到「`ui-*/ui/**` + `desktop/electron/**` + `ui-shell/src/**`」，验收点从 ui-shell 挪到 `ui-composer`。理由（ui-shell 只有 2 个类型文件、0 处 `invoke`）我核过，成立；这属于必要更正，不算跑偏。
   - 04 O1 明确否掉概要「四层 grep 同一个 runId」的验收（`improvement-design.md:265`），改成「桌面主进程只有自检文件、渲染层无日志通道」的现状口径——这是本次审查里最诚实的一处自我更正，应保留。
   - 04 O3 去掉概要要求的「失败率/错误数」（`improvement-design.md:282`），理由（`usage.jsonl` 只记成功请求）与代码一致（`packages/agent/index.ts:112` 判据是 `event.type === 'usage'`）。这条不只是改方案，是把概要的一个错误指标删掉了，值得在交付说明里单独写一句。

## 5 必改清单

**P0（不改就没法实施/会直接写错）**

- **P0-1 · 03 §S1「自测」、§S2 首批表**：自测写在 `scripts/law/whitelist-test.mjs`，但 `_check-runner.mjs:97` 的 `discover()` 只 `readdirSync(join(root,'scripts'))`，**不递归**，子目录里的 `-test.mjs` 永远收不到。改：自测文件放 `scripts/whitelist-test.mjs`（fixture 留在 `scripts/law/fixtures/`），并同批把 S2 表里 `scripts/law/*-test.mjs` 四行路径一起改。
- **P0-2 · 03 §S3「现状」**：删掉「全仓没有任何链接或路径检查（`scripts/` 零命中）」，改成「`scripts/readme-test.mjs:76-77` 已查根 `README.md` 的相对链接，`:176` 查提到的路径；`docs/` 无任何检查」。并在 S3 接口里加一句分工：根 `README.md` 归 `readme-test`，`docs-check` 跳过它，避免同一处报两次。
- **P0-3 · 04 §2「注入点·读取方」、§6「注入点」**：`bin/dsc.js:44-53` 是 `--help` 文本。改成 `bin/dsc.js:57-66`，并写明要改的是 `:59` 那个 `first === 'config' || first === 'plugin'` 判据（加 `trace`/`stats`/`sessions` 三个值，或改成从 cli 包读子命令表），否则三条新命令启动即落进 boot。
- **P0-4 · 04 §6「复用哪份索引」**：改「调 `SessionIndex.search()` 的严格 AND 分支」为「调 `search(query, {fuzzy: false})`」。依据 `session-index.ts:592-598`：不传 `fuzzy: false` 时严格无命中会转 `relaxedHits` 并返回 `fuzzy: true`，与本节「命中数与索引里该词的行数一致」的自测断言直接打架。

**P1（契约或自洽问题，必须给结论）**

- **P1-1 · 03 §S2「接口」与「自测」**：同一输入两个退出码。接口写「2 = 表头列数不对」，自测①写「表头缺一列 → 退 1」。二选一（建议：表头结构问题按「工具坏」给 2，断引用/重复 ID/非法状态给 1）。
- **P1-2 · 03 §S2「接口」**：`--registry` 的校验器没有实现落点。S1 已把 `law-check.mjs` 的主程序判给 Q2，而 Q2 的规则注册对象是 `{id,title,run(ctx)}`，「扫一张 markdown 表校验引用」装不进 `rules/*.mjs` 这套形状。要么明确写成 `scripts/law/rules/registry.mjs`，要么另起脚本。
- **P1-3 · 03 §S3「数据结构」**：文件级 `docs-check:external` 会把整篇文档的 `code-path` 一起关掉（首批 40 条豁免集中落在几篇）。改成行级（作用到本行）或按「路径前缀」豁免，别按文件。
- **P1-4 · 03 §S4「验收」反 1**：压缩完成后是 1674 字符，把上限临时改 1900 仍通过，用例不会红。改成「临时改成 1600」或「临时在某条规则里塞 400 字符」。
- **P1-5 · 04 §2「接口」退出码**：判定「找不到这个会话 = 1」与契约 §2.7「参数错 = 2」冲突。建议改为 2（入参错），或先在 README §2.7 补一条「查询不到目标 = 1」再保留 1。
- **P1-6 · 04 §5「数据结构」**：探针级 `report.json` 加了 `artifacts` 与 `stdoutTruncated`，与 §2.4 的字段集不符，却写着「字段全部来自 §2.3，不多一个」。要么改 §2.4（同批改 README），要么删 `stdoutTruncated`、把截断写进 `summary`。
- **P1-7 · 04 §5「注入点」与「与 T2 共用」**：自相矛盾——一处说「`runSequential` 结束时写 `<runId>/report.json`」，一处说「**只有调度器**写门禁级 `report.json`」；且 `gates[]`/`stage`/`startedAt` 由谁填没写（`runSequential` 只认识一个 gate，填不出 §2.3 的多门禁结构）。建议：门禁级报告只由 `gate-run.mjs` 写，`runSequential` 返回结构化结果不落盘。
- **P1-8 · 04 §1–§6 全册**：六条新脚本没有 gate 归属（DoD#5 要「已挂到执行位置」）；六个自测也没写如何隔离 `~/.dsc`（05 §2 明令不许碰）。补一张表：脚本 → gate 名 → stage，并写明用临时 HOME 起跑。
- **P1-9 · 04 §1「自测」**：`resolveRunId()`/`withTrace()` 落在哪个文件没写。若在 `src/**`，探针只能 import `lib/`（必须先 build），违反契约 §6.3「不要求先 build，除非标 `@needs-build`」。要么把这两个函数放到 `scripts/` 能直接 import 的位置，要么给探针标 `@needs-build`。
- **P1-10 · 03 §S1/S3、04 §1 上闸小节**：两册都没提 05 §6 的 `NUMA_GATE_DISABLE`。至少写一句「命中则记 `skipped`、不许静默」，否则 DoD#10（可回退）不成立。

**P2（会误导人，顺手改）**

- **P2-1 · 03 §S3「现状」**：`docs/` 现在 107 篇（文里 102，`improvement-design.md:241` 又写 101）；`development-log.md` 17422 行（非 17423）。三个数、一个口径，建议只在 03 里留一个并写明「统计时刻」。另 `development-log.md:699` 的「子智能体团队」引用我核过，准确。
- **P2-2 · 03 §0.1 第 1 行**：`ui-shell/packages.json` 是 9 条，但 `:2` 指向 `./src/plugin-api.ts`、`:4` 指向 `../src/packages/ui-core/index.ts`，说「都映射到 `ui-*/ui/index.ts`」不准。
- **P2-3 · 03 §S1「扫描规则」**：没说白名单解析正则的锚点。`host-methods.ts:16` 的 `type LocalOnlyMethod = 'subscribe' | 'getSnapshot' | 'exit' | 'dispose'` 也是带引号的名字，naive 的 `'([^']+)'` 会把它们抠进白名单，导致该判红的调用被放过。写明「只认行首两空格缩进、以 `'名字',` 结尾的行」。
- **P2-4 · 04 §0.1、§2、§3 全册**：`usage-log.ts` 一律写成裸名，真实路径是 `src/core/usage-log.ts`（`src/packages/agent/usage-log.ts` 不存在）。照抄会找不到文件。
- **P2-5 · 04 §1「注入点·内核」**：`host/launch.ts:47` 改成 `:42`（`export async function launch(`），`:47` 是 `readUiConfig()`。
- **P2-6 · 04 §1 表、§0.3**：`runId` 漏「小写」；`src/contract/usage.ts:56-60` 并不写「按会话 id 汇总」（那是 `:96-102`；`:56-60` 是一段错位的用量统计注释，它后面紧跟的接口是 `SideAskView`）。
- **P2-7 · 04 §6「复用」**：命中字段是 `file` 不是 `path`，另有 `fuzzy?` 与 `cwd`（`session-index.ts:76-96`），输出结构照抄会少字段。
- **P2-8 · 03 §S1「接口」**：规则映射成 probe 项时缺 `durationMs`/`artifacts`，建议注明 `artifacts: []` 并以 `law/whitelist` 作为稳定 `file` 值。
- **P2-9 · 03 §0.1 第 5 行**：说「概要说 `AGENTS.md` 全文 50 行」，但 `improvement-design.md:250` 写的是「2302 字符 / 70 行（含空行；非空行 50 行）」，概要没说错。这一行应改成「任务书说法」，否则「更正五处事实」里有一处是自己立的靶子。

## 6 建议但不必改

- 03 S1 引 `host-channel.ts:140`、`native.ts:39` 作「三种接收者」的证据，这两处是**接口声明**不是调用点。换成真实调用行更有说服力（如 `desktop/electron/preload/index.ts:20`、`host-channel.ts:333`）。
- 03 S1 的「167 条字面量调用」我按 `.invoke(` + `.invoke<` 复数是 189 条字面量（含 17 条 `dsc:`，余 172），与 167 差 5 条，量级一致但复现不出来。既然 S1 验收已给自己留了 ±10% 容差，建议把口径写成「约 170 条」，并在自测里打成区间断言。
- 03 §S3 的「反 3 · 写一个作废术语 → 1」只在第二批（规则 3 上了以后）成立，建议标明批次，免得第一批验收时被当成缺陷。
- 04 O1 的风险写得很实（每行 +90 字节、轮转变频繁），建议补一句「`sink.ts:32-37` 的 `maxFileBytes` 默认值是否需要调」，把它从「要顺带确认」升级成带数字的建议。
- 04 O6 服务的是 agent 直调场景，建议在接口层就写死 `--limit` 上限（如不超过 500），别只靠默认 200。
- 两册都值得加一行「本项不动 `src/contract/`」，因为 §2.6.1 已把会话格式冻结，这条约束值得在每册开头复述一次。
