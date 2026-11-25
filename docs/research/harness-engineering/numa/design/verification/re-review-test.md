# 01 测试与基准分册 · 复审报告

> 被复审：`design/01-test-bench.md`（318 行）。上一轮：`verification/design-review-test.md`（§6 必改 10 条）。
> 方法：逐条对文 + 实算 280 个 `.mjs` 的六类归属 + 实读 `_check-runner.mjs`、`check-core.mjs`、`check-ui.mjs`、`check-p0.mjs`、`_fake-llm.mjs`、`bugs.md`、`package.json`、`verify.yml`；未跑全量探针。
> 只读，不改被复审文档。

## 0 判定

**不通过（8/10 闭环，2 条部分）。** 上一轮三条会当场失败的问题（T1 数字、T2 参数解析、T6 40 行窗口）已修，数字这次能自证：我实算 280 = 215 + 16 + 14 + 20 + 4 + 11，11 条孤儿清单与实算集合逐条对上。剩下的不是文字问题：T8 的微压缩触发链仍不成立，T2 的整轮 `report.json` 与契约不一致。另有 1 处数字回退（T7 仍写 219）和 5 处新矛盾，见 §3。

## 1 必改闭环（10 行表）

| # | 必改（审查 §6） | 现文位置 | 判定 | 依据 |
| --- | --- | --- | --- | --- |
| 1 | T1 数字与 11 条清单 | `01:10-15,42-48,62` | 已闭环 | 实算 A=125+83+7=215、B=16、C=14、D=20、E=4；未归类 15−4=11，清单 11 条与实算集合完全一致；六项和 280 |
| 2 | `--root` 与 B/D 来源 | `01:39,62` | 已闭环 | `--root` 只换扫描目录；B 读仓库根 `check-p0.mjs`、D 读仓库根 `package.json`；自测①临时根只有孤儿，不会因 PROBES 退 2 |
| 3 | 带值开关只认 `=` | `01:32,70,85,290,305` | 已闭环 | §2.3 明写两个总闸同批改、裸 `--concurrency`/`--affected` 退 2；T2/X1 各节重复了规则 |
| 4 | `runSequential` 返回数字 | `01:69` | 已闭环 | 写死 `return (await runPool(...)).failed`；对上 `check-core.mjs:39`、`check-ui.mjs:54` 的 `=== 0`；尾 40 行源在 `_check-runner.mjs:157-161` |
| 5 | 注入前 `mkdir -p`、换白名单 | `01:77-78` | 已闭环 | 先建 `<tmp>/<runId>/<probe>/{tmp,home}` 再 spawn；白名单换成 `dsh-real-plugin-check`、`dsh-real-package-e2e`、`ui-hmr-machine` |
| 6 | T6 扫到下一个 `## BUG-` | `01:181,193` | 已闭环 | 窗口改对；0001:98、0002:178、0008:533 都能覆盖；0005/0009/0010/0011 确无验收行，0008:533 换行写法按规则①通过，只需补 4 条 |
| 7 | T8 真能触发微压缩 | `01:232,239,253` | 部分 | 6 条结果与 `keepRecent:1`/`minSaveTokens:0` 方向对，但配置写进 `config.yaml` 不生效（插件配置在 `~/.dsc/plugins.json`），且没设默认 `minFreePercent:25`，见 §3 |
| 8 | T2 artifacts、字段映射、`--json` | `01:70,79` | 部分 | 映射与落盘步骤已补、`--json` 已进接口；但整轮写的是 `artifacts/<runId>/<gate>/report.json`，README §2.3 是 `<runId>/report.json`，且未写原子写 |
| 9 | T9 e2e 数量与归属 | `01:266-268,282` | 已闭环 | 实点 11 条 `-e2e`：7 条 `ui-`、4 条非 `ui-`；`dsh-real-plugin-check` 归 `check:dsh`（`package.json:34`）；⑤ 判据另有错，见 §3 |
| 10 | `NUMA_GATE_DISABLE` 覆盖 | `01:33,58,89,139,169,191,221,249,308` | 已闭环 | T1/T2/T4/T5/T6/T7/T8/X1 都有跳过语义；T3 明说不适用 |

## 2 不同意见裁决

**作者对：审查第 5 条里的「`remote-host-test.mjs:329` 固定端口」是误判。**

- `remote-host-test.mjs:329` 只是 `const port = 17321`；`:330-337` 把 `'127.0.0.1:17321'` 等字符串喂给 `hostHeaderAllowed()`，纯函数断言，没有 `listen`。
- `:314-325` 的 `lock.tryAcquire(17321)` 是主控锁的指纹参数，不是网络端口。
- 该文件真正的服务走 `freePort()`：`createServer()` 后 `listen(0)`（`:342-351`），由系统分配。
- 全仓 grep `listen(<固定数字>)` 零命中；三个 `_fake-llm.mjs` spawn 点也都传了 `DSC_FAKE_LLM_PORT`（`dsh-real-package-e2e.mjs:75-83`、`_sa-resume-e2e.mjs:84-92`、`ui-dsh-card-e2e.mjs:105-111`），不存在「不传端口」类。
- 结论：`01:78` 的写法准确；审查第 5 条应删掉 17321 这半条，其余「删掉不存在的 fake-llm 类」成立。

## 3 回归与新矛盾

**数字回归。** 280 总数、A=215（125+83+7）、B=16、C=14、D=20、E=4、孤儿 11，均与 `01` §0/T1 一致；11 条清单按「A→B→C→D→E→F，注释不算 E」实算无出入。**但 `01:202` 仍写「219 条探针」**：219 = 215 + 4 条非 `ui-` 的 `-e2e`，那 4 条恰好不被两个总闸发现；T7 讲的是 runner spawn 的子进程，应为 215。

**新矛盾 1（T2 打印位置）。** `01:69` 说 `runSequential`「实现写死为 `return (await runPool(...)).failed`」，同一句又说失败尾 40 行「保留在 `runSequential` 里」。一句 `return` 的函数体放不下打印；要么把打印移进 `runPool` 并改措辞，要么 `runSequential` 保留函数体。

**新矛盾 2（report.json 路径）。** `01:79` 每条探针的 `artifacts/<runId>/<gate>/<probe>/report.json` 符合 README §2.4；但「整轮」写 `artifacts/<runId>/<gate>/report.json`，README §2.3 定义的是 `artifacts/<runId>/report.json`（含 `stage`/`ok`/`gates[]`）。这是新造产物，且没写 §2.3 要求的 `.tmp`+rename 原子写。

**新矛盾 3（X1 空选集）。** `01:290` 说 `probe-impact` 选 0 条也退 0；`check-core.mjs:30-33`、`check-ui.mjs:45-48` 在 `picked.length === 0` 时退 2。`--affected=<ref>` 若一条都没选中，两个总闸会退 2，与「选 0 条正常」冲突；需写明空集时跳过「没找到探针」的 2。

**新矛盾 4（T9 ⑤ 判据）。** `01:268` 写「`-e2e.mjs` 但非 `ui-` 前缀，任何总闸都不收」，但 `plugin-swap-e2e.mjs` 在 `check:plugin`（`package.json:39`）、`remote-e2e.mjs` 在 `check:remote`（`:36`），都已被命令串点名；同一节又提议把 `dsh-real-package-e2e` 挂进 `check:dsh`，按现判据它也不再「无人收」。判据应改为「不被 `check-core`/`check-ui` 自动发现」，否则清单与执行位置自相矛盾。

**新矛盾 5（T9 字段）。** `01:284` 验收要 `platforms.win32`，但 T1 的 `--json` 结构（`01:42-46`）没有 `platforms` 字段，T9 的归属统计无处可取。要么 T1 JSON 补该键，要么 T9 改口径。

**可行性（注入目录）。** 每条探针独占 `<tmp>/<runId>/<probe>/{tmp,home}`，`discover()` 的文件名唯一，并发不互踩；先建目录再 spawn，112 条 `mkdtemp` 探针的 `os.tmpdir()` 有落点。`NUMA_PROBE_TMP` 目前没有任何现有探针读取（grep 零命中），不冲突。抽查 `context-pipeline-test.mjs:25-27`、`session-dedupe-test.mjs:25-27`：两者都 `mkdtempSync(tmpdir())` 后自己覆盖 `HOME`/`USERPROFILE`，注入 `TEMP` 只改它们的 mkdtemp 父目录，安全。**但** `ops-test.mjs:25` 在覆盖 HOME 前先读真实 `USERPROFILE/HOME` 找已安装 worker，`skills-roots-test.mjs:65` 也读真实 `USERPROFILE`；并发注入会让这两条看到临时 home（前者找不到 worker、后者那条断言退化成恒真），属于覆盖率损失，不是红。建议在 T2 点名这两条例外，或额外保留一个真实 home 变量给它们。

**T6 复核。** 规则②只查验收行里出现的 `scripts/*.mjs`、`desktop/shots/*.mjs`。`bugs.md` 全文出现的 18 个脚本路径全部存在；唯一不存在的 `desktop/shots/_xxx.mjs` 在 `:20`，属于「怎么加一条」的模板，不在任何 `## BUG-` 小节内，不会被规则②误伤。补完 4 条验收行、11 条类别后，首跑退 0 成立。

**行号抽查（4 组，全对）：**

| 引用 | 实读 |
| --- | --- |
| `_check-runner.mjs:116` / `:129-134` / `:157-161` | spawn 的 `env` / summary 抽取 / 尾 40 行，均对 |
| `microcompact.ts:24,27`；`src/packages/microcompact/index.ts:80-81,93-94` | 默认 5 与 256；区间 1..50、0..4000 与钳制，均对 |
| `request-invariant.ts:88,110`；`_testkit.mjs:308` | 快照复制 `ts`；`UPDATE_SNAPSHOTS` 默认，均对 |
| `usage-log.ts:332`；`development.md:61` | `foldSessionUsage`；六件套，均对 |

## 4 剩余项

**必修（按优先级）：**

1. **T8 触发链**：配置写到 `~/.dsc/plugins.json` 的 `{file:'microcompact', config:{keepRecent:1,minSaveTokens:0,minFreePercent:0}}`，或走 `apply(ctx, passed)` 第二参；必须补 `minFreePercent:0`。否则默认 25% 门槛仍可能一条不清，`microcompactApplied` 恒 false，反向改 `microcompact.ts:21` 也不会红。依据：`plugin-registry.ts:352-356,411-427` 读 `plugins.json`；`index.ts:74,135` 与 `microcompact.ts:185-190` 是 25% 门槛。
2. **T2 报告**：整轮写 `artifacts/<runId>/report.json` 并按 §2.3 给 `startedAt/finishedAt/stage/ok/gates[]`，或明确「X2 写顶层，T2 只写 gate 级附加产物」；同时写原子写。
3. **T7 数字**：`01:202` 的 219 改 215，或改成「215 条自动探针 + 4 条不进门禁的 e2e」。
4. **X1 空集**：写明 `--affected` 选 0 条时两个总闸打印「0 条」并退 0；否则删掉「选 0 条正常」，明确沿用「0 条退 2」。
5. **T9 收口**：⑤ 判据改「不被两个自动聚合器发现」并重算条数；T1 `--json` 补 `platforms`（或 T9 改查 `@platform` 的方式）。
6. **`01:91` 措辞**：删「两个总闸只在传新参数时才需要改」，与 §2.3 的「同批改」统一。

**建议（不阻塞）：** `01:47` 的「B/F 双向校验文件存在」应写明按仓库根还是 `--root` 校验；`01:245` 的提示文案与 `01:252` 自测断言里的「不会自动更新」不一致；T3 说 pool 注入 `NUMA_FAKE_LLM_FAULTS`，但 T2 的 `runPool` 接口没有额外 env 参数；T9 的 `mcp-command-resolve-check` 同时落在①手动与②Windows 夜跑，需写优先级；T6 让 `0010` 按「探针漂移/文档口径」填类别，但该条含产品缺陷（缺英文译本），建议单独判。
