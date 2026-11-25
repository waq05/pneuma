# 复审报告：02 规范、质量与 CI/CD（核对 §7 的 12 条必改）

> 被复审：`design/02-quality-cicd.md`（340 行，已改版，自称 @ `8baaf5d9`）；基准：`design-review-quality.md` §7/§8、`README.md` §2.2/§2.3/§2.7。
> 本文只读，未改任何文件。所有行号是本次用 read / pwsh 在磁盘上实读出来的；能跑的都跑了，跑不了的写明卡在哪（见 §1-1）。

## 0 判定

**有条件通过：12 条全动过，7 条闭环、5 条只做一半。这 5 条里有 4 条会让新门禁「上线第一天自己红」，建议小修一轮，不必重审。**

- 闭环 7 条：#2 台账起名、#3 stage 与 all、#5 `pull_request`、#6 平台口径、#10 首屏断言、#11 逃生阀、#12 数字。
- 半截 5 条：#1 底数（数不对话）、#4 desktop 扫描面（漏一处动态调用）、#7 夜跑补步骤（撞 30 分钟预算、漏 `p0-list`）、#8 `fetch-depth`（深度有了、base 来源没有）、#9 `cmd` 归一（规则有了、`p0-list` 立刻反查不到）。
- 抽检 8 条新写的 `文件:行号`，8 条全对：`check-p0.mjs:5-12`、`ui-primitives/ui/native.ts:39`（`invoke<T>(op: NativeOp, …)`）、`development.md:663-666`（D 盘设不了完整性标签）、`development.md:719-722`（`ELECTRON_RUN_AS_NODE`）、`_check-runner.mjs:122-124`（只 `child.kill()`）、`index.ts:1428` 与 `:1436-1438`、`package.json:33/40`、`release.yml:124-128`。
- 上一轮六条更正 D1–D6 全部保留且没改坏；这轮是补洞，不是重写，底子还在。
- 本次实际跑过的：`git status/log`、`Test-Path` 六个探针、`Select-String` 统计 `*.invoke(` 的接收者（926 个 ts/tsx/js/mjs 文件，排除 `node_modules`/`lib`/`dist`）、`git rev-list --count`、`git count-objects -vH`、逐段 read 所有被引用行。没跑成的只有 oxlint（见 §1-1）。
- 我判「部分」的标准只有一条：这条规则写下来之后，第一天上 CI 会不会自己红。会红的都算没闭环，不管文字写得多完整。

## 1 必改闭环（12 行表）

| # | 必改 | 落点 | 判 | 证据 / 缺口 |
| --- | --- | --- | --- | --- |
| 1 | Q1 存量告警底数 | 22、49、52 | **部分** | 补了 634 条 / 230 文件、setup.ts 260 条与目录 Top-10，方向对。但三个数我一个也复现不了：`oxlint` 不在 `devDependencies`（`package.json` 无此依赖），`npm view oxlint@1.94.0` 被沙箱拒（`EPERM: E:\npm-cache\_cacache`），装不上就没法复跑。能判的是内部算术：634−260−48=**326**，`:52` 写「其余 191 条」，差 135 却没有任何扣减口径能解释（再扣测试 119 得 207，也不是 191）；且 `:34` 已把 setup.ts 的 `no-useless-escape` 关掉，`:52` 仍说「634 条冻结进基线」，两边互斥。 |
| 2 | Q3 台账起名 | 84-96 | 闭环 | 明写「契约外新文件 `scripts/gate-manual.json`、不是 `gate.json` 变体、不被 `gate-run` 读」；4 条 `ref` 实读全对（见 §0）。 |
| 3 | stage 与 all | 100、120、310 | 闭环 | 表头改成「发布前 (⊂ manual)」，`:120` 明说不新增 `release`、这些 gate 的 `stage` 写 `["manual"]`，`:310` 定义 `all` = 三档并集。全册找不到第四个 stage 取值。 |
| 4 | whitelist 补 desktop | 66、76 | **部分** | 扫描面已加 `desktop/electron/**/*.ts`。但 desktop 侧实测是 **13 处** `protocol.invoke`：12 处字面量 + `index.ts:845` 的 `protocol.invoke(method, args)`（动态，在 `ipcMain.handle('dsc:invoke')` 里）。Q2 自己规定动态调用要进 `law/manual-confirm.json`，`:61` 的名单只列了 ui 侧 4 处，desktop 这 1 处没登记也没豁免说明。 |
| 5 | Q4 补 pull_request | 143、163 | 闭环 | yml 加了 `pull_request: {paths: […]}`，`:163` 把「required check 只对 PR 生效」讲清了。副作用见 §3。 |
| 6 | 平台口径 | 137、170 | 闭环 | 承认两套来源 + 6 条打标 + `--warn-empty` 先行 + 切 `--fail-empty` 的时点，三段齐；6 个探针文件 `Test-Path` 全 True。 |
| 7 | 夜跑补 plugin/dsh | 121 | **部分** | 步骤写了（probe job `:122` 之后追加两条）。但该 job `timeout-minutes: 30`（`verify.yml:101`），按门禁表 core 1200 + ui 600 + plugin 900 + dsh 900 串行 **3300 s**，与契约「夜跑 ≤30 分钟」直接打架。另外门禁表 `:113` 的 `p0-list` 打了推门 ✓，全文没给对应 workflow 步骤（`verify.yml` 里 `check:p0` 零命中）→ 规则②照样判红。 |
| 8 | 补 fetch-depth: 0 | 51、68 | **部分** | 两处都写了。但 `:51` 与 `:68` 把 CI 的 base 一律取 `pull_request.base.sha`，而 `verify.yml:23-24` 是 push + PR 双触发；push 事件里没有这个字段 → 按 `:51`「取不到退 2」、`:70`「浅克隆无 base → 2」，推门必红。深度补了，来源没补。 |
| 9 | gate.cmd 归一 | 98 | **部分** | 规则写得干净（一律 `pnpm run <名>`；`node scripts/<x>.mjs` 反查唯一命中，查不到退 2）。但 `:113` 写 `pnpm run check:p0-list`，`package.json:31-40` 没这个脚本；README §2.2 那条是 `node scripts/check-p0.mjs --list`，按反查规则也查不到（`check:p0` 的值不带 `--list`）→ 两种写法都过不去。 |
| 10 | Q5 断首屏 | 187、189、198 | 闭环 | `DSC_DESKTOP_SHOT_EVAL` 在 `index.ts:1428` 真实；「预跑脚本完成」在 `:1437`，`selfcheckNote` 确实写 stderr（`:1079-1080` 的 `process.stderr.write`），所以解析 stderr 成立；反向用例补了「删壳产物必须红」。 |
| 11 | X2 补逃生阀 | 317、325 | 闭环 | 命中记 `skipped` + 打一行 + 不许写成 `passed`，三条都在。 |
| 12 | 数字改真 | 220、279、291、301 | 闭环 | 93 出现在 279/291/301 三处；`update-button.tsx:89` 正是渲染条件（实读 `if (!native.available || status === null || status.status !== 'available') return null`），`:66`/`:117` 确是 `native.invoke('checkUpdate'/'installUpdate')`。 |

## 2 两处裁决

**① 113 / 196 该不该按作者实测写：方向对，当前写法不合格。**
设计文档该用自己跑得出来的数，不该抄审查的 118 / 189——这点作者没错，审查的 118 也是估的。但现在的数字有两个问题：

- 硬错：分项加不上总数。113+42+17+12+2 = **186**，正文写 196，差 10。
- 更大问题：我按「接收者 `.invoke(` 且首参是引号字面量」扫 `src/packages` + `desktop/electron` + `ui-shell`（666 个文件，排除 `node_modules`/`lib`/`dist`），实测 channel **43** / native **21** / ipcRenderer **17** / protocol **12**，合计 93，另 4 处动态首参；把范围放到全仓 926 个文件按子串统计也只有 `channel.invoke` 60、`native.invoke` 25、`ipcRenderer.invoke` 17、`protocol.invoke` 14。协议 12、ipcRenderer 17 与作者完全一致，channel 与 native 差两倍多——说明口径没写：算没算 `lib` 编译产物、`desktop/shots` 里 9 处 `window.dsc.invoke`、类型声明与注释。
- 结论：可以写自己的实测数，但必须加一句「扫了哪些目录、多少文件、什么命令」，并让分项加得上总数。否则这是把审查的一个估数换成了另一个不可复现的数。

**② 「七条建议全采纳」：实际是六条改了、一条 02 无权改。**
§8-1（`ui-e2e` 重复登记）已消、§8-2（校验落 `update.ts`）已改到 `:222`、§8-3（`/S /D` 出自 NSIS、`USER_DATA` 行号）已改到 `:183`/`:185`、§8-4（删 `runtime` 半句）已删成 `:61`、§8-5（进程树先例改引 `_check-runner.mjs:122-124`）已改到 `:322`、§8-6（`--from-file`）已改到 `:136`/`:160`、§8-7（`probes[]` 归属）已写进 `:311`。
做不了的是 **§8-8**：它要改的是 README §5 那句「推门只跑 style/typecheck/probe」的失准描述（`verify.yml:99` 的 `if:` 让 probe 只在夜跑跑）。那是 README 的地盘，02 分册动不了，只能在书里留一句交办；全文没有这句，所以「全采纳」不成立，准确说法是「六条已改，一条需要交办给改 README 的那一批」。

## 3 回归与新矛盾

- **字段没被偷偷扩**：全文没往 `gate.json` 塞 `kind`/`reason`/`owner`（那些全在 `gate-manual.json`），`:84` 与 `:311` 两处都写了「多一个算契约变更」并据此退 2。这条 PASS。
- **stage 没有契约外取值**：`release` 只作为中文「发布前」出现在表头括号里，PASS。
- **规则②只自洽了一半**：`plugin`/`dsh` 补了 workflow 步骤后能查到；`p0-list` 与 `lint`/`law`/`ci-coverage` 的落点各自还有缺口（见 §1-7、§1-9）。
- **可行性 A（Windows 35 分钟 vs 夜跑 30 分钟）**：作者说法成立——契约 §2.2 的 30 分钟指 nightly stage 预算，Windows 是独立 workflow、独立 job 超时，不占；但两条 schedule（`verify.yml:27` 的 18:00 UTC 与 Q4 的 18:30 UTC）都吃 runner 分钟，成本是叠加不是替换，全文仍没给每月分钟数（审查 §4 那条建议未采纳）。
- **可行性 B（`fetch-depth: 0` 影响缓存）**：不影响。缓存键来自依赖哈希（`verify.yml:47` 的 `cache: pnpm`），与历史深度无关；仓库 976 个提交、23 MB（`git count-objects -vH`），全历史检出只多几秒，且只加在 core job。
- **新矛盾 1（会红）**：规则③「`stage` 含 `manual` 的必须有非空 `reason`」与 `:84`「manual 的理由不写进 `gate.json`」互斥。门禁表里带 manual 的有 10 条，台账只登记 4 条，`core`/`ui`/`plugin`/`dsh`/`version`/`installer-smoke`/`sha256` 这 7 条没有 reason 可读 → 首跑红。
- **新矛盾 2（会红）**：X2 阶段二新增 `check:all:legacy`（`:326`），而规则①只豁免 `check:all` 自身 → 本条新脚本被判成孤儿。
- **新矛盾 3（会红）**：`:143` 给 Windows workflow 加了 `pull_request: {paths: […]}`。等两周后开 required check，不含 `desktop/**` 的 PR 永远等不到这条检查，GitHub 会一直挂着 Expected——要么加一条永远跑的空 job，要么把 required 指到汇总 job。
- **没被改坏的**：`report.json` 的五值枚举、`timeout` 不记 `failed`、`aborted` 也进数组、原子写、`probes[]` 归属（`:311`）全对；十个接口每个都写了 0/1/2 且把「配置坏、读不到、glob 空」判 2，与 §2.7 一致。这两块上一轮是 PASS，这一轮仍 PASS。
- **Q4 只用一个 job 的计费判断成立**：两个 job 会各跑一遍 install + build，Windows runner 2 倍计费下确实双倍钱；`:155` 的 `cache: pnpm` 与 `verify.yml:47` 同口径，`:156` 的 `--ignore-scripts` 与 `verify.yml:87` 同理，问题只剩「没给每月分钟数」。

## 4 剩余项

1. **Q1 分母定一套**：634（全量）/ 374（扣 setup.ts）/ 307（再扣测试）三个数里挑一个全文统一；`:52` 的 191 改成 326 或写清扣了哪 135 条；既然 `:34` 关了 setup.ts 的规则，就别再把它算进冻结分母。
2. **补 push 的 base 来源**：`lint --changed` 与 `law-check` 各加一条 push 分支（`github.event.before` 或 `origin/dev`），别把「有 PR base 才算数」当默认，否则 `fetch-depth: 0` 白加。
3. **p0-list 定死一种形态**：要么 `package.json` 增 `"check:p0-list": "node scripts/check-p0.mjs --list"`，要么门禁表改回 `node scripts/check-p0.mjs --list` 并允许反查「同脚本 + 参数」命中，同时同步 README §2.2，保持一份口径；`lint`/`law`/`ci-coverage` 三条推门步骤也要点名写进 `verify.yml` 的哪一步。
4. **规则③收口**：把 7 条 manual gate 的 reason 补进台账，或把规则③限定成「只查台账内的条目」，二选一写清。
5. **夜跑预算**：`plugin`/`dsh` 拆独立 job，或把 `verify.yml:101` 的 30 分钟提上去，并在 `:121` 写「probe job 从约 8 分钟涨到 X 分钟」。
6. **动态调用登记**：把 `desktop/electron/main/index.ts:845` 写进 `scripts/law/manual-confirm.json`；`:66` 的「12 处」改成「12 处字面量 + 1 处动态」。
7. **`check:all:legacy` 豁免**：在 Q3 规则①里加一行，否则 X2 阶段二第一天自己红。
8. **113/196 补口径**：至少把 `186 ≠ 196` 改成加得上的数，并附一条可复跑的命令与扫描范围。

优先级：第 1、2、3、5 条属于「不修就上线即红」，第 4、6、7 条属于「规则与台账对不齐」，第 8 条只是数字卫生。修完 1–5 可以再找我复审一轮，其余三项同批顺手改掉即可。
