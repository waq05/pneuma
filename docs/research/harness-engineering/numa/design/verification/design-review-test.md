# 01 测试与基准分册 · 独立审查报告

> 被审：`design/01-test-bench.md`（315 行，T1–T9 + X1）。作者与我不同人；本报告只读，不改被审文档。
> 基准：`design/README.md` §2、`design/05-acceptance.md` §4、`../improvement-design.md` §2、`scripts/` 源码。
> 方法：实读 6 个源码文件 + 全量计数（280 个 `.mjs`）+ 两条参数解析探测；未跑全量探针。

## 0 判定

**不通过（主线成立，10 条必改）。** T1→T2/T4/X1、T6 先做、T5/T8 要 build 的顺序是合理的；但有三条会让首跑或验收命令当场失败：

1. `node scripts/check-core.mjs --concurrency 4` 会把 `4` 当成探针名（实测输出 `4.mjs`），T2 的验收命令跑的不是全量。
2. T6 的「每节取首 40 行」漏掉 BUG-0001（`:98`，节内第 44 行）、BUG-0002（`:178`）、BUG-0008（`:533`，节内第 42 行），首跑就误报缺验收。
3. T8 的反向用例改 `microcompact.ts:21` 不会让快照变红（场景只有 1 条工具结果，默认保留最近 5 条）。

另有 T1 的 219/17/10 三个数字互相对不上、全文没有 `NUMA_GATE_DISABLE`。

### 05-acceptance §4 十二问

| # | 问题 | 结论 |
| --- | --- | --- |
| 1 | 接口可落地吗 | 部分：挂点行号对（`_check-runner:116`、`_fake-llm:163`、`_testkit:308`），但两个总闸的新参数解析没设计 |
| 2 | 契约一致吗 | 否：`artifacts/<runId>/.../report.json` 没有落盘步骤；`runId`、退出码、五值枚举一致 |
| 3 | 会不会误报 | 部分：T1 有 F 登记、T6 类别必填；但 T6 的 40 行窗口会误报 0001/0002 |
| 4 | 会不会漏报 | 是：T1 的 A 类按后缀判，`dsh-real-package-e2e.mjs` 永不被点名 |
| 5 | 干净检出能跑吗 | 部分：T1/T4/T6/X1 可以；T5/T8 已标 build；T1 的 `--root` 自测与「PROBES 抽不到退 2」冲突 |
| 6 | 反向用例真能红吗 | 否：T8 不会红，T6 定位错；T1/T5 会红 |
| 7 | 性能预算 | 部分：T5 夜跑 +30–60 秒有依据；T7/T9 没估，T2 没给并发收益实测 |
| 8 | 与现有门禁冲突吗 | 部分：`check:p0` 没塞 CI（对）；但 T9 把 `dsh-real-plugin-check` 归 manual，与 `check:dsh` 夜跑冲突 |
| 9 | 数据契约兼容吗 | 部分：新文件都独立；但 T2 的 `code/ms/text` 没映射到 report.json 的 `exitCode/durationMs/summary` |
| 10 | 可回退吗 | 否：全文没有 `NUMA_GATE_DISABLE`（05 §6 要求每个新门禁都有） |
| 11 | 文档与代码同源吗 | 部分：抽检 10 条 9 对；e2e 数量与 D=17 错 |
| 12 | 测试自己吗 | 部分：T1/T4/T6 的自测能打真逻辑；T5 缺输出路径、T7 缺喂假表格的注入点 |

## 1 证据抽检（10 行表）

| # | 断言（文件:行号） | 实读 | 判定 |
| --- | --- | --- | --- |
| 1 | `_check-runner.mjs:95` 发现规则 | `:97` 只读 `scripts/` 一层、`:98` 按后缀过滤、`:99` 排序 | PASS |
| 2 | `_check-runner.mjs:103` runOne | `:103-137` spawn + 超时 kill + 收 stdout/stderr | PASS |
| 3 | `_check-runner.mjs:145` runSequential | `:145-168` 串行 for、`:167` 返回 `failed.length` | PASS |
| 4 | `_check-runner.mjs:146` 单条 300000 | `options.timeoutMs ?? 300_000` 一字不差 | PASS |
| 5 | `check-core.mjs:25` 排除 `ui-` | `discover(['-test.mjs']).filter(!startsWith('ui-'))` | PASS |
| 6 | `check-core.mjs:39` 用 `=== 0` 判绿 | 原文如此；这是 §3 兼容陷阱的现场 | PASS |
| 7 | `check-p0.mjs:5-12` 16 条依赖本机 | 注释写 16 条，`:47-68` 恰好 16 个 `PROBES` | PASS |
| 8 | `package.json:40` check:all | 六项 `&&` 链，与文档引述一致 | PASS |
| 9 | T9 说「11 条 `-e2e.mjs`，`check-ui.mjs:32-33`」 | `:32-33` 只定义 `E2E_EXTRA` 与后缀；`:40` 只收 `ui-` 前缀，实际 7 条 | FAIL |
| 10 | `request-invariant.ts:110` 快照复制 `ts` | `if (message.ts !== undefined) out.ts = message.ts` | PASS |

另核 12 处全对：`bugs.md:345/533/540/573/610`、`check-p0.mjs:67/92/128`、`package.json:16/57-81`、`microcompact.ts:21`、`_testkit.mjs:308`、`_fake-llm.mjs:163`、`development.md:61`、`verify.yml:31-33/96-122`、`load-bench.mjs:34/37-41`（但该文件在 `desktop/shots/` 下，见 §7）。

## 2 六处更正是否成立

| # | 作者更正 | 判定 | 依据 |
| --- | --- | --- | --- |
| ① | 真孤儿 10 条不是 49 条 | **部分** | 49 确实错（49=280−215−16，把 package.json 点名的也算成孤儿）。但 10 少 1：按「实际被总闸发现」应为 11，`dsh-real-package-e2e.mjs` 既不被 `check-ui:40` 收（非 `ui-`）、也不在 package.json、也不被任何脚本 import/spawn。文档也没列出这 10 条，数字无法自证。 |
| ② | T1 要六类不是四类 | **方向成立，数字不成立** | 实际发现是 215（125 内核 + 83 `ui-*-test` + 7 条 `ui-*-e2e`），不是 219；219 是后缀数，含 4 条没有任何门禁收的 `-e2e.mjs`。package.json 点名 23 个脚本文件，扣掉与 A/C 的重叠后 D 类是 18（A 按 215 算则 20），不是 17。四类首跑误报至少 22（17+4 的算法本身少 1），按 215 算是 24。 |
| ③ | T2 不做重试 | **成立** | `:146` 单条 300 秒，重试一次最坏翻倍；不做重试与 README §2.3「timeout 与 failed 分开」相容。 |
| ④ | T8 需先归一化 `ts` | **成立** | `request-invariant.ts:110` 确实逐条复制 `ts`；不归一化，两次落库时刻必不同。 |
| ⑤ | T5 三个纯函数端点 | **不成立（前提引错）** | `improvement-design.md:96` 的概要方案本来就是 `Session.load` + `replayHistory` + `foldSessionUsage`，从没说过要量「首字」。这不是更正，是把概要先改错再改回来。且 `Session.load` 读盘、`replayHistory` 改实例，都不是纯函数，措辞应改为「三个离线端点」。 |
| ⑥ | T9 归 Q4 | **成立** | 01 只出分类表与失败处置，`verify-windows.yml` 归 02 分册，与 README 分册地图一致。 |

## 3 契约与兼容性

- **runSequential 硬检查（结论：目前写法会踩坑，必须写死返回值语义）**：`check-core.mjs:39` 与 `check-ui.mjs:54` 都是 `process.exit((await runSequential(picked)) === 0 ? 0 : 1)`；今天 `runSequential` 返回失败条数（`:167`）。分册 §4 一边说 `runPool` 返回 `{results, failed, totalMs, wallMs}`，一边说 `runSequential` 是它的「薄包装，返回失败条数不变」——字面实现就会返回对象，对象 `!== 0` 恒真，于是两个总闸**每次都退 1，且没有任何报错**。修法：显式 `return (await runPool(...)).failed`，并保留现有失败尾 40 行的打印；两者都写进设计，别让实现者猜。
- **参数解析（结论：T2/X1 的验收命令跑不到全量）**：`check-core.mjs:23` 与 `check-ui.mjs:38` 把所有不以 `--` 开头的参数都当探针名。实测 `node scripts/check-core.mjs --concurrency 4 --list` 输出 `4.mjs`、退出 0；`node scripts/check-core.mjs --affected origin/main --list` 输出 `origin/main.mjs`。所以 01 的 `:87` 验收命令与 `:287/:308` 的 `--affected` 全部跑错。修法：只接受 `--flag=value`，或为已知「带值开关」跳过后一个 token；两个总闸都得改，§4 的「两个总闸不改也能跑」只在不传新参数时成立。
- **report.json/artifacts（结论：只有约定，没有产出步骤）**：README §2.3/§2.4 要求 `artifacts/<runId>/<gate>/<probe>/{report.json,stdout.txt}`；01 的 `:30-31` 也这么写，但 T2 的流程 `:74` 只打印进度和写 `.probe-timings.json`，没有一步写 artifacts，也没给 `runOne` 的 `code/ms/text` → `exitCode/durationMs/summary` 的映射。要么补一步，要么写明「O5 负责，T2 只写 timings」。
- **退出码与 runId**：`ensureRunId`（`:29`）与 README §2.1 一致；各节 0/1/2 与 §2.7 一致；T3 假端点用 2 表示配置错，合理。
- **可回退**：05 §6 要求 `NUMA_GATE_DISABLE` 命中即跳过并记 `skipped`；01 全文没有它。T1/T2/T4/T6/T7/T8/X1 至少要在接口里写一句「受该变量控制」。T2 接口还漏了 `--json`，验收 `:87` 却已经在用。
- **可行性红旗**：没发现引用不存在的字段或命令（`Session.load`、`replayHistory`、`foldSessionUsage`、`DSC_REAL_PKG_HOME`、`platforms` 均存在）；唯一没实测的是 Node 22.19 的 coverage 表格格式（见 §7）。需要 build 的 T5/T8 已标注，没有把「要 build」写成「无需 build」。

## 4 并发安全

- **抽查 3 条探针的临时目录**：`session-dedupe-test.mjs:25-27`、`context-pipeline-test.mjs:25-30`、`dsh-real-package-e2e.mjs:36-41` 都是 `mkdtempSync(join(tmpdir(), ...))` 后自设 `HOME`/`USERPROFILE`；`dsh-real-package-e2e` 还用 `:34` 的 `freePort()`。三条都不读 `NUMA_PROBE_TMP`。
- **没自隔离的探针怎么活**：208 条 `-test.mjs` 里 112 条用了 `mkdtemp`，83 条完全不碰临时目录（多为纯函数/读源码）。注入 `TEMP/TMP/HOME` 只对「调用 `tmpdir()`/`homedir()` 且不自己设」的探针生效，属于补空档，不是主力隔离。
- **必须预建注入目录**：`os.tmpdir()` 直接返回注入的 `TEMP`；如果 `<tmp>/<runId>/<probe>` 不存在，那 112 条 `mkdtemp` 探针会全部 `ENOENT`。01 `:72` 只说「设」，没说谁建；这是并发一开就全红的坑。
- **串行白名单有一类不存在**：01 `:73` 写「自起 `_fake-llm.mjs` 又不传端口的（`:28` 默认 17399）」，但三个 spawn 点都传了动态端口：`_sa-resume-e2e:83/88`、`dsh-real-package-e2e:34/79`、`ui-dsh-card-e2e:109`。而 `dsh-real-plugin-check.mjs`（写死 `D:/tmp/dsc-real-home`）是 `*-check.mjs`，根本不在自动发现里，只在点名跑时进池。白名单应换成真实风险：`remote-host-test.mjs:329` 写死 17321、`DSC_REAL_PKG_HOME` 设了之后的真包 e2e。
- **结论**：默认 `concurrency=1` 安全；`check-core` 开 4 大概率也能跑（没有探针往仓库里写，固定端口只有一条），但「哪些会撞」目前靠猜，不靠 `SERIAL_PROBES` 的实测清单。

## 5 反向用例

| 项 | 作者写法 | 会不会红 |
| --- | --- | --- |
| T1 | 新建空的 `scripts/zz-orphan-check.mjs` | 会：不在六类，退 1 并点名（前提是 `--root` 下 check-p0/package.json 的来源问题先解决） |
| T5 | 基线 `sessionLoad.ms=0.001`、`tolerance=1.5` | 会：实测数毫秒 > 0.0015，退 1 并点名 |
| T6 | 把 `bugs.md:98` 改成 `_diag-bash-sandbox-typo.mjs` | 只红一半：按「首 40 行」根本没读到第 98 行（节内第 44 行），报的是 BUG-0001 缺验收，指不到 98 行 |
| T8 | 改 `microcompact.ts:21` 一个字符 | 不会：场景只有 1 条工具结果，默认保留最近 5 条（`microcompact.ts:24`）、单条省 256 token 才清（`:27`），前缀改了也不进投影 |

## 6 必改清单

1. **T1 的 A 类改成「实际被 `check-core`/`check-ui` 发现」**，并在文中列出未归类清单：实际 215 不是 219、D 是 18（或 20）不是 17、真孤儿 11 不是 10（`dsh-real-package-e2e.mjs`）。（01:11-14, 37, 40）
2. **T1 消解 `--root` 与「`PROBES` 抽不到退 2」的矛盾**：要么 `--root` 只改扫描目录、B/D 仍读仓库根，要么自测往临时根复制 `check-p0.mjs`/`package.json` 桩；否则自测①按字面会退 2。（01:36, 52, 57）
3. **T2/X1 补参数解析规则**：改 `check-core.mjs:23`/`check-ui.mjs:38`，否则 `--concurrency 4`、`--affected origin/main` 被当探针名（实测输出 `4.mjs`/`origin/main.mjs`）。（01:64, 87, 287, 308）
4. **写明 `runSequential` 返回 `(await runPool(...)).failed`（数字）**，不是对象；保留失败尾 40 行打印。（01:64；`check-core.mjs:39`、`check-ui.mjs:54`）
5. **注入前 `mkdir -p` 每条探针的 `NUMA_PROBE_TMP`/`TEMP`/`HOME`**；串行白名单删掉不存在的「fake-llm 不传端口」类，换成固定端口/固定目录的实测项。（01:72-73）
6. **T6 改成「扫到下一个 `## BUG-` 为止」**；「每节首 40 行」会漏 0001(:98)/0002(:178)/0008(:533)。另：0008 在规则①的「`**验收**` 换行接内容」下本来就通过，同批只需补 4 条验收行，不是 5。（01:177, 23, 189）
7. **T8 反向用例要能触发微压缩**：场景配置加 `keepRecentToolResults:0`/`minSaveTokens:0`，或把工具结果加到 6 条以上；否则改 `microcompact.ts:21` 快照不变。（01:229, 251）
8. **T2 补 artifacts/report.json 的落盘步骤与字段映射**（或明确交给 O5），并补 `--json` 接口；否则 README §2.3/§2.4 只有约定没有产物。（01:74, 30）
9. **T9 的 e2e 数量与分类改正**：`check-ui.mjs:40` 只收 `ui-` 前缀，ui-e2e 是 7 条不是 11；`dsh-real-plugin-check` 属 `check:dsh`（`package.json:34`，README gate.json 归 nightly），不能写 manual。（01:264, 262）
10. **全文补 `NUMA_GATE_DISABLE` 的跳过语义**（05:78-85），至少覆盖 T1/T2/T4/T6/T7/T8/X1；跳过必须打印一行并记 `skipped`。

## 7 建议但不必改

- T5 自测要「`--write` 到临时路径」，但接口没有输出参数；加 `--out <file>`，否则测试只能改仓库里的 `docs/baseline/perf.json`。（01:145, 168）
- T5 验收命令补 `--expose-gc`；否则 `gc:false` 恒成立，「5 轮中位数」的可信度没记录在命令里。
- 两个性能脚本补全路径：`desktop/shots/load-bench.mjs:34`、`desktop/shots/_perf-stream.mjs:12`；只写文件名，读者会去 `scripts/` 找。
- T3 自测命令里的 `--import ./scripts/_i18n-alias.mjs` 不需要（不碰界面词表），去掉少一个依赖。（01:118）
- T6/T8 的自测路径不可注入（`--file` 之于 bugs.md、快照文件之于 T8），自测会改仓库文件；加测试专用参数或 `--snapshot <path>`。
- T7 的 flag 只在本机 Node 24.19 验过；上线前在 22.19 跑一次 `node --experimental-test-coverage --test <file>`，确认文本表格格式与退出码，再写死解析正则。
