# 复审：03-spec / 04-observability（第二轮）

> 被复审：`03-spec.md`（228 行）、`04-observability.md`（260 行），上一轮审查见 [design-review-spec-obs.md](design-review-spec-obs.md)。
> 基准：`design/README.md`（§2.4、§2.6.1、§2.7）、`05-acceptance.md`（§2、§6）、仓库 `D:\dsc`。
> 只读复审，未改被审文档。文中行号都是本轮在源码里逐行看过的。

## 0 判定

**总判定：有条件放行。** 03 有条件放行，04 有条件放行——上一轮打回的 04 两处硬伤已改到能实施，不是加免责。

- **P0 4/4 真改**：换的是落点、判据、调用式，每处都能在源码里对上（§1）。
- **P1 10/10 有结论**：两处作者异议，一处合理，一处只对一半（§3）。
- **但本轮修改带进 3 处会让实施者照抄出错的回归**：04 §8 的 S3 范围过期、04 §7.1 的夜跑理由与仓库现状相反、03 S1 的匹配式和自己的断言对不上（§4 的 C1–C3）。改掉这三处即可放行，不必再打回。

## 1 P0 闭环（4/4）

| 编号 | 上一轮要求 | 现在的落点 | 判定 |
| --- | --- | --- | --- |
| P0-1 | 自测从 `scripts/law/` 挪到第一层，S2 表四行同批改 | 03:93 改成 `scripts/whitelist-test.mjs`，fixture 留 `scripts/law/fixtures/`；S2 表四行（03:137-139、:143）已无 `scripts/law/*-test.mjs`。`_check-runner.mjs:97` 确实只 `readdirSync(join(root,'scripts'))`，不递归 | 已闭环 |
| P0-2 | 承认根 README 归 `readme-test`，`docs/` 无检查 | 03:162 改成 `readme-test.mjs:76-77` 查相对链接、`:176-177` 查正文物名的路径，并写明 `docs/` 一侧零检查；03:168 补了分工（根 README 归 readme-test，docs-check 不含它） | 已闭环（04 §8 未同步，见 C1） |
| P0-3 | CLI 挂点从 `:44-53` 改成 `:57-66` 并点名 `:59` 判据 | 04:84 写 `:57-66`，点名 `:59` 的 `first === 'config' \|\| first === 'plugin'`、`:60` 的三元、`:67` 的 else。实读 `bin/dsc.js:57-67` 全对 | 已闭环 |
| P0-4 | 改成 `search(query,{fuzzy:false})` | 04:209 照改，引 `session-index.ts:592-598`，并说明 `:593` 因 `options.fuzzy === false` 短路；实读 `:586-599` 一致 | 已闭环 |

## 2 P1 闭环（10/10）

| 编号 | 上一轮问题 | 现在 | 判定 |
| --- | --- | --- | --- |
| P1-1 | 表头缺列退 1 还是 2 自相矛盾 | 03:121 定 2（结构错），03:154 自测①同口径 | 已闭环 |
| P1-2 | `--registry` 没有落点 | 03:121 定 `scripts/law/rules/registry.mjs`，给了「共用文件枚举与退出码归一」的理由 | 已闭环 |
| P1-3 | 文件级 external 关掉整篇 | 03:170 改成行级 / 前缀级，前缀必须写在前 5 行 | 已闭环（同前缀的新漂移仍豁免，文中已言明，属可接受取舍） |
| P1-4 | S4 反 1 是假用例 | 03:218 改 1600，并注明 1900 不会红 | 已闭环 |
| P1-5 | 「找不到会话」退 1 | 04:69 改 2，:96 验收同口径；降级输出仍退 0（04:94） | 已闭环 |
| P1-6 | 探针级 report.json 字段超集 | 04:167「严格取 §2.4 的六个」；:175 截断写进 `summary`；:178 说明 `artifacts` 只在门禁级 `probes[]` | 已闭环 |
| P1-7 | 两处都写门禁级报告 | 04:180-182 定死：`runSequential` 只写探针级并返回结构，门禁级只由 `gate-run.mjs` 写 | 已闭环 |
| P1-8 | 六脚本无 gate 归属、无 HOME 隔离 | 04:241-248 补表，:251 写明临时 `DSC_HOME` / 注入参数；`path-policy.ts:20` 确实认 `DSC_HOME` | 已闭环（:250 的理由错，见 C2） |
| P1-9 | `resolveRunId` 落点未写 | 04:62 定 `src/core/run-id.ts` + `@needs-build` + nightly | 已闭环（裁决见 §3-1） |
| P1-10 | 两册都没提统一开关 | 03:14、04:253 都写了 `NUMA_GATE_DISABLE`、命中记 `skipped` 不静默 | 已闭环（gate 名与探针级记账见 §5-2、C7） |

## 3 两处不同意见的裁决

1. **04 P1-9：拒绝把 `resolveRunId` 放 `scripts/`——合理，采纳。** 产品要 import 它（`src/host/launch.ts:42` 的 `launch()` 是 TUI 与 headless 唯一入口），产品反向 import `scripts/` 等于把脚本目录变成运行时依赖，方向确实反了。放 `src/core/run-id.ts`、探针标 `@needs-build`（04:62、:243）正好走 README §6.3 留的口子；现有探针已有 import `../lib/core/*` 的先例（`scripts/batch3-test.mjs:16`）。
2. **03 的 167 vs 189：区间断言 165–190 只对一半，理由不成立。** 本轮按 03:74 的同样范围重数：191 个文件；`.invoke(` 98 处、`.invoke<` 102 处；字面量共 189 条（泛型 94 + 普通 95），含 17 条 `dsc:`，余 172。真正的差不是「口径差 5 条」，而是 03:75 的匹配式只写了 `.invoke(`：照抄只能数到 95，连下界 165 都够不着，自测⑥（03:99）会自己红；同时 94 条泛型字面量调用会被漏扫，这是漏报，不是口径。裁定：区间可留作冒烟断言，但匹配式要写成认 `.invoke<…>(`，并把 `literalCalls` 口径钉死（建议：含 `dsc:` 共 189，另给 `hostCalls: 172`）。

## 4 回归与新矛盾

先抽查本轮新写的行号，全真：

- `bin/dsc.js:59` 是 `if (first === 'config' || first === 'plugin')`，`:60` 是三元，`:67` 是 else——04:84 引对。
- `session-index.ts:593` 是 `if (strict.length > 0 || options.fuzzy === false) return strict`——04:209 引对。
- `_check-runner.mjs:97` 单层 readdir；`:126-135` close 回调；`:149-166` 两行进度 + 失败尾 40 行——03:93、04:186、04:196 引对。
- `readme-test.mjs:76-77`、`:176-177` 是 `existsSync` 断言——03:162 引对。
- `check-core.mjs:39` 与 `check-ui.mjs:54` 都是 `process.exit((await runSequential(...)) === 0 ? 0 : 1)`，把 `runId` 生成挂这里（04:184）说得通。
- `src/host/launch.ts:42` 是 `export async function launch(`、`:47` 是 `readUiConfig()`——04:41、:49 引对，上轮 P2-5 是真改了。
- `log/index.ts:27` 从 `@pneuma/runtime/core/log-config.js` import `readLogConfig`、`:48` `TAIL_MAX = 200`、`:188-193` 只切内存环、`:211` 默认 20；`bundle.ts:21` `LOG_TAIL_LIMIT = 300`、`:125` `logs:{lines,tail}`、`:141-142` 脱敏后 `slice(-N)`；`doctor/index.ts:183` `tail(300)`；`sink.ts:294-296` 含 `renameSync`——04 §0.2、§4 引对。

**新矛盾 / 新错证：**

- **C1（中）04:257 与 03:168、:173 打架。** 04 说「S3 的扫描面是 `docs/**/*.md` + 根 `README.md` + `AGENTS.md`」，03 已把根 README 划给 `readme-test`，docs-check 明确不含它。改法：删掉 04:257 里的「+ 根 `README.md`」；它后半句「扫不到 `src/packages/*/README.md`」的结论不受影响。
- **C2（中）04:250 的理由与仓库现状相反。** 它说「check-core 贴着 push 的 10 分钟预算，再加五条会挤爆推门」；实际 `verify.yml:96-99` 把 probe job 限在 `schedule`/`workflow_dispatch`，`check:core` 根本不在推门，README §2.2 的 gate 清单里也没有 `core`。结论 nightly 恰好仍对，但理由错了；另外 :241 的表把 `stage` 写在探针行上，而 §2.2/§2.5 只有 gate 级 `stage`、没有探针级字段。改法：一句「`core` 现在只在夜跑跑（`verify.yml:96-99`），六条探针跟着进 `nightly`；`gate.json` 里建 `core`，`stage: ['nightly']`」。
- **C3（中）03:75 的匹配式撑不起 03:91/:99/:101 的 165–190 断言。** 照抄「`.invoke(`」只数得到 95 条字面量，自测⑥当场红；补齐 `.invoke<…>(` 又会把 94 条泛型调用纳入，这时才接近 189/172。详见 §3-2。
- **C4（轻）03:138 的状态值不在自己的三枚举里。** R2 写 `planned（S1 落地后转 enforced）`，而 03:131 只许 `enforced` / `manual` / `planned`，03:121 又说「不在三枚举内的状态判 1」——这张台账会被自己的校验器判红。改成 `planned`，备注另起一列。
- **C5（轻）03:137-139 的「检查脚本」是裸路径，03:148 没定义裸路径怎么查。** 校验规则只写了 `node ` 与 `pnpm run ` 两种前缀，而 R1/R3 写 `scripts/law-check.mjs --rule …`、R2 写 `scripts/law/rules/whitelist.mjs`，按现规则这三行根本不会被检查，03:119「表里引用的路径不存在就红」落空。
- **C6（轻）03:154 的 S2 自测没写文件名。** 只说「探针也放 `scripts/` 第一层」，05 §2 要求 `scripts/<名>-test.mjs` 且被自动发现，建议点名 `scripts/spec-registry-test.mjs`。
- **C7（轻）04:253 的探针级跳过缺记账环节。** 允许按探针名跳过，但没写被跳过的探针怎么在 `report.json` 的 `probes[]` 里合成一条 `skipped`；不合成，这条探针会从报告里消失，05 §6「在 `report.json` 里记 `skipped`」落不了账。
- **C8（跨册，非本轮引入）批次归属三处不一。** 05:49-51 把 S1 放第 1 批、S4 放第 3 批；03:224 说 S1 与 Q2 同批进第一批、S4 排第二批；README §4 的第一批（T1/Q2/Q3/Q9/S3）又不含 S1。

**跨册边界结论**：两册真正共用的只有 `_check-runner.mjs`；`law-check`/`docs-check` 只出现在 03，04 全册不引用（只在 §8 提到 S3），所以不存在两边各写一套规则的重复。O5 的新参数可选，03 的四个 `-test.mjs` 又都在第一层可被发现，上轮「两个改动叠在一起互相坑」的问题已经消掉。唯一没过期的是 04 §8 的范围描述（C1）。「不动 `src/contract/`」：04:6 写了，03 只在 :228 说「不改任何源码」，没点名。

## 5 剩余项

1. **03 补一行「本项不动 `src/contract/`」**（04:6 已有）。03 虽然只写文档不碰源码，但这条冻结约束值得在每册开头复述一次。
2. **03 给 S1/S2/S3/S4 定 `gate.json` 的键名。** 03:14 承诺进 push、04:253 又按 gate 名匹配回退开关，现在四个检查没有名字，05 DoD#5「已挂到执行位置」没法验。
3. **03:174 把 `docs/research/**` 整片排除，会连本轮设计文档一起排除。** 设计目录就在 `docs/research/harness-engineering/numa/design/**`（9 篇），S3 永远不会检查这些文档里的 `文件:行号`；建议把排除收窄到真正的对比研究目录。
4. **03:168 引 `readme-test.mjs:70-78` 说「两条断言」，实际 :70-78 只有 :77 一条 check**，图片那条在 :79-80，顺手改范围。
5. **03:162 的「108 篇」差 1。** 时间戳 11:25 时已有 11:16 与 11:23 两份审查稿，按当时盘面应为 109 篇（现盘 111，含 11:28 的 quality 审查稿与本报告）。快照口径没问题，数字要改。
6. **03:99 的口径建议一次写全**：`literalCalls` 含不含 17 条 `dsc:`、`violations` 与 `dynamic` 各自怎么计，避免下一个人再按自己的理解复现。
