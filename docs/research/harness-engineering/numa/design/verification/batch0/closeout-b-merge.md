# 第 0 批收口审计 B：设计偏离与合并风险（独立审计）

> 审计对象：分支 `feat/batch0-gates`，HEAD `77078ecf`，4 个提交，声明 base `dev @ 28d651a1`。
> 审计时间：2026-11-18 14:33–15:10（Asia/Hong_Kong）。审计人：独立收口审计代理 B，未参与设计、实现与前三轮审查。
> 纪律：未对 `D:\dsc` 及任何真实工作树做 merge / commit / checkout / stash / reset；冲突与合并后行为全部在 `%TEMP%` 一次性克隆里验证，验完已删除。
> 两个审计期事实，会影响下面所有结论：
> 1. `dev` 在审计期间被推进：14:33 时 `dev=dd80c2b1`，14:50 复测已是 `5236b6d7`（新增 feat/cache-p0 的 2 个提交），分支声明 base 已落后 **9 个提交**。
> 2. 15:04–15:10 有**另一个代理**在 batch0 工作树里改文件（`scripts/law-check.mjs`、`scripts/law-test.mjs`、`scripts/probe-inventory-check.mjs`、`scripts/probe-inventory-check-test.mjs`、`docs/development.md`），截至本文写完仍未提交。这些改动不属于 4 个提交，合并分支时**不会**被带进 dev。

---

## 0 结论先行

**带条件合并（不是无条件可以合）。** 文字冲突零、合后门禁实测可跑；条件有三条：

1. **先处理工作树里的未提交改动**：要么由作者提交进 `feat/batch0-gates`（并重跑 §4），要么明确撤回。现在直接 `git merge feat/batch0-gates` 只会合进 4 个提交，15:04 之后那批修复（含我下面点出的 2 个功能性缺陷）不会落地，工作树会留下一摊未提交改动。
2. **合并前重新拉一次 `dev`**（它 17 分钟里动过一次），合后按 §4 跑 7 条命令；其中 `docs-check` 在**没有 node_modules 的干净检出**里会退 1，属已知环境假红（§3 中-2），不要当合并失败。
3. 若要求「记录即证据」，回填 §5 的 5 处数字与 2 处行号。不阻塞合并，但会让第 2 批照着错数字干活。

**HEAD 上实测到 2 个未记录的功能性偏离**（`law` 的 base 静默回退、`probe-inventory` 的 `--json` 跳过态不是 JSON），两者都正在上面的未提交改动里被修。它们不影响「能不能合」，但决定「合进去的是什么」：合 4 个提交 = 把这两个缺陷一起合进 dev。

---

## 1 设计对账表

判定分三类：**一致** / **不一致-已记录**（`verification/batch0/README.md` §3 偏差表或分册末尾「第 0 批落地修订」写了且内容准确）/ **不一致-未记录**（新发现）。

| # | 判据（设计出处） | 实现（证据） | 判定 |
| --- | --- | --- | --- |
| 1 | T1 接口 `[--json] [--matrix] [--root=dir] [--manual=file]`（01 §3） | 四项全实现；`--matrix` 是 24 格占位（T4 属后续批，README §5 已写）；`--root` 不存在退 2 | 一致 |
| 2 | T1 `--json` 键：`version/runId/root/total/classes{A_auto,B_p0,C_shared,D_gate,E_tool,F_manual}/platforms{win32,all,other}/unclassified/staleEntries/subdirWarn`（01 §3） | 实测键名与结构逐字对上：`total=144`，`classes=73/19/13/27/4/8`，`platforms=0/144/0`，`unclassified=[]`，`staleEntries=[]`，`subdirWarn=["scripts/law/"]` | 一致 |
| 3 | T1 退出码 0/1/2；`--json` 时 stdout 只有 JSON、摘要走 stderr（01 §3 边界表） | 正跑 0；空孤儿子退 1 且点名；`--root` 不存在退 2；`--json` 时摘要确实在 stderr | 一致 |
| 4 | T1 六类计数（设计旧基线 280/215/16）/首跑 11 条孤儿（01 §3） | 实测 144 条、A73/B19/C13/D27/E4/F8、首跑孤儿 8 条（设计点名 11 条里 3 条已被 `check-p0` 收编：`runtime-package-check.mjs:72`、`settings-sections-check.mjs:73`、`ui-switch-check.mjs:74`） | 不一致-**已记录**（README §3.1–3.3；分册修订块数字准确） |
| 5 | T1 `platforms` 按 `@platform` 标注统计（01 §3） | `scripts/*.mjs` 里 `@platform` 只出现在解析器正则（`probe-inventory-check.mjs`），0 条探针标注，如实 `win32=0/all=144` | 不一致-**已记录**（README §3.4） |
| 6 | T1 E 类「被别的 `.mjs` 以字面量 import 或 spawn」（01 §3） | 收窄为「执行/加载位置」：静态 import、`import()`、`new Worker`、`spawn*/exec*` 参数；报错文案不算 | 不一致-**已记录**（README §3.2，理由与 R1 复现链都对） |
| 7 | T1 子目录只 `subdirWarn` 不判红（01 §3） | 实测每次都打 `subdirWarn=["scripts/law/"]`（本批新增的 4 个规则文件就在这里），不判红 | 一致 |
| 8 | Q2 接口 `[--json] [--rule ...] [--base <rev>] [--stats]`（02 §Q2） | 全实现；`--stats` 打印 215 处明细、归不出类 0 处；非法 `--rule` 退 2 | 一致（多一个 `--root`，见 #20） |
| 9 | Q2 计数：设计 814/192/10、channel 46（02 §Q2） | 实测扫描 **1229** 文件（分支 base 上 1222）、`.invoke` **215**=204 字面量+11 动态、channel 126/native 44/protocol 12/ipcRenderer 17/client 3/getHostNative() 2、白名单 84 方法、动态登记 11 条 `file:line` 精确匹配 | 不一致-**已记录**（README §3.5、design 修订 Q2，数字准确） |
| 10 | Q2 规则只加文件不改主文件（02 §Q2） | 启动时动态 `import()` `scripts/law/rules/*.mjs`，主文件无 import 列表 | 不一致-**已记录**（README §3.6，已验证） |
| 11 | Q2 CI base：PR 用 `pull_request.base.sha`、push 用 `github.event.before`、全零回退 `origin/dev`（02 §Q2 边界） | `verify.yml:96-99` 按契约传；脚本侧「空串/全零视为未设 → 本地 dev → origin/dev → 退 2」已实现 | 部分不一致-**未记录**（见 #21：显式传了但不存在的 base 会被静默回退，不退 2） |
| 12 | Q2 `loop-owner` 先 `warn` 两周（02 §Q2） | 实测改 `loop.ts` 后 exit 0 + 1 警告；README §5 写明「仍 warn，2026-12-02 转 error，无自动切换」 | 不一致-**已记录**（且记录诚实） |
| 13 | Q3 接口 `[--json] [--remind]`、退出 0/1/2（02 §Q3） | 全实现；加 `check:zzz` 退 1 并点名；`gate.json` 删掉退 2；`--remind` 打「P0 清单 19 条」 | 一致 |
| 14 | Q3 `gate.json` 字段只许契约 6 个（README §2.2） | `scripts/gate.json` 只用了 `cmd/timeoutMs/stage/needs/informational`，无越界字段；26 条 = push 12 / nightly 10 / manual 4 | 一致（数字见 README §3.9 已记录） |
| 15 | Q3 设计门禁表 16 条、`check:dsh` 夜跑（02 §Q3） | 实际 26 条；`check:dsh` 在任何 workflow 里都没出现过（`git log -S'check:dsh' -- .github/workflows` 为空，实测 grep 也为空），登记 manual | 不一致-**已记录**（README §3.9/§3.10，`gate-manual.json:16-21` 写明既有缺口） |
| 16 | Q3 `p0-list` 形态 `node scripts/check-p0.mjs --list` + push informational（02 §Q3） | `package.json:39`、`gate.json:149-155`、`verify.yml:107-109` 三处一致；实跑 `--list` 0.16 s 退 0，列 19 条 | 一致 |
| 17 | Q3 先 `informational` 跑一周再转阻塞（02 §Q3 兼容性与迁移） | `ci-coverage` 直接以阻塞门禁上线（`gate.json:130-135` 无 `informational`，`verify.yml:103-104` 无 `continue-on-error`） | 不一致-**未记录**（低危：实测「有门禁没归属 / 登记了没跑」都是 0 条，观察周要发现的东西本来就不存在；但设计写了迁移步骤，记录里没交代跳过的理由） |
| 18 | Q9 接口 `[--json] [--tag v0.9.1]`、退出 0/1/2（02 §Q9） | 全实现；`--tag v0.9.1` 与 `--tag 0.9.1` 都退 0（不带 v 两种写法都试）；无参退 1（本机 tag `v0.8.1` vs 版本 `0.9.1`）；4 站 / 96 清单 | 一致；无参退 1 已记录（README §3.15，是真实发现不是坏脚本） |
| 19 | Q9 站点清单结构与 `release.yml` 并存一次发版（02 §Q9） | `version-sites.json` 的 `tagPrefix/tagSource/sites[{id,path|glob,field,required,note}]` 与设计同形；`release.yml:38-42` 新 step 与旧 shell 并存 | 不一致-**已记录**（README §1.2/§3.15、design 修订 Q9） |
| 20 | 各脚本接口（设计未声明 `--root`） | 4 个脚本额外提供 test-only `--root`：`law-check.mjs:10`、`ci-coverage-check.mjs:36`、`version-check.mjs:9`、`docs-check.mjs:34`（`probe-inventory` 的 `--root` 是设计有） | 不一致-**未记录**（低危：只给自测用，墙面已写在脚本头；但接口面比设计多一个参数，偏差表没提） |
| 21 | Q2 边界「base 不存在 → 2，不许当没改动判 0」（02 §Q2） | **HEAD 实测反了**：`resolveBase` 把显式 base 与 `dev/origin/dev` 放进同一候选链，谁先存在用谁（`git show HEAD:scripts/law-check.mjs:140-152`）。用 HEAD 版实测 `--base zzz-nope` → `PASS loop-owner（基准 dev…）`、**exit 0**，即拼错的 base 被静默回退成 dev，门禁照样绿 | 不一致-**未记录**（中危：CI 里 base 不存在时会假绿；工作树里已有未提交修复，修复后实测退 2 并报「指定的 base 不存在」） |
| 22 | README §2.5「五项 `NUMA_GATE_DISABLE` 全部实现 … `--json` 跳过态 stdout 仍是纯 JSON」 | **HEAD 实测不成立**：`probe-inventory-check.mjs` HEAD 版:63 在参数解析前直接 `stdout.write('已按 NUMA_GATE_DISABLE 跳过 probe-inventory')`，`--json` 下 stdout 不是 JSON，`JSON.parse` 失败。其余四项（law 走 report、ci/docs/version 各有 JSON 形状）实测可 parse | 不一致-**未记录**（中危：README 这句是「回退通道可用」的证据；工作树里已有未提交修复，修复后实测 `skipped` 可 parse） |
| 23 | S3 接口 `--json --rule code-path|link`、退出 0/1/2（03 §3） | 全实现；反例：文档写不存在路径 → 1 且点名 `docs/development.md:1557`；非法规则 → 2；`--json` 违规形状 `{file,line,rule,value,reason}` 与设计一致 | 一致 |
| 24 | S3 `--rule` 可叠加（03 §3「S4 复用本脚本，所以可叠加」） | `--rule code-path --rule link` 只跑 **link**（后值覆盖），不支持逗号/重复累积（`docs-check.mjs:258-280` 单值解析） | 不一致-**未记录**（低危：规则 3/4 属第二批，S4 还没接；但「可叠加」是设计承诺） |
| 25 | S3 豁免三通道 + 基线只许缩减（03 §3） | 三通道全实现；实测基线加第 32 条、`maxEntries` 仍 31 → 退 1 并报「entries=32 > maxEntries=31」；命中基线 34 处、过期 0 | 一致（另：超限文案写「删条目后先把 maxEntries 调小」，对「新增」场景语义反了，判据本身对） |
| 26 | S3 扫描范围 `docs/**` + `AGENTS.md`、排除 archive/development-log/research/code-review（03 §3） | 实测扫 **29 篇** = 28 篇 docs + 根 AGENTS.md，4 类排除生效；根 README 不扫 | 一致（篇数口径不一致见 §5） |
| 27 | 五项都要被 `check-core` 自动发现（05 §2） | `node scripts/check-core.mjs` 单独跑：**16/16 通过，89.4 s**；5 条自测确实在名单里（probe 5 项 / law 8 / ci 9 / docs 8 / version 10 条断言） | 一致（README §2.3 记录 82.5 s，属噪声） |
| 28 | 05 §6 回退开关「五项全部实现、不许静默」（README §2.5） | 人读模式五项都打一行并退 0，实测通过；`--json` 例外见 #22 | 部分不一致（同 #22，未记录） |
| 29 | docs/development.md 探针通道计数（本批必须改口） | HEAD 版 `:664/:665/:667` 仍写 `check:ui` 42 条、`e2e` 7 条、`check:core` 7 条，与本批基线 49/8/16 矛盾；`:675` 写「新增的**四条**台账/规格门禁」但下面列了 **5** 条命令 | 不一致-**未记录**（低危；工作树里已有未提交修复） |
| 30 | 五项单命令耗时 / 批次闸门「推门增量 ≤ 60 s」（05 §3） | 实测五项合计 **3323 ms**（law 1931 / ci 120 / probe 238 / docs 715 / version 319） | 一致；但记录写的 4.9 s 与实测/设计 README 都不一致，见 §5 |

---

## 2 合并冲突判定

命令与结论（全部只读 plumbing，真合并只在 `%TEMP%` 克隆里做）：

```sh
# 1) 分支 base 与 dev 位置
git rev-parse dev                     # 14:33 → dd80c2b1；14:50 复测 → 5236b6d7
git merge-base dev HEAD               # 28d651a1（分支 base 本身没变，但 dev 已领先 9 个提交）

# 2) 只读冲突判定（git 2.55.0 支持）
git merge-tree --write-tree dev HEAD  # 14:35（dev=dd80c2b1）→ 4e5ebc96  exit 0
                                      # 14:52（dev=5236b6d7）→ ec755295  exit 0

# 3) 文件面交集
git diff --name-only 28d651a1..dev    # 39 个文件
git diff --name-only 28d651a1..HEAD   # 37 个文件，交集为空
```

**结论：零文本冲突。** 依据两条：
- `git merge-tree --write-tree` 两次都 exit 0（有冲突时该命令 exit 1 并打印冲突段）；
- `dev` 自 base 后改的 39 个文件与本分支 37 个文件**没有任何交集**，四个高冲突文件（`package.json`、`AGENTS.md`、`docs/development.md`、`.github/workflows/verify.yml`）`dev` 一个都没动。

在 `%TEMP%` 克隆里真做了一次合并（验完删除）：

```sh
git clone --shared D:\dsc\.worktrees\batch0 %TEMP%\numa-b0-merge-audit
git checkout -B audit origin/feat/batch0-gates
git merge --no-ff --no-edit origin/dev     # exit 0，合并提交 ad4426a6，dev 父 5236b6d7
```

其他在途分支与本分支的文件交集（`git diff --name-only 28d651a1...<分支>` 求交）：只有 `docs/bugs.md`（`fix/desktop-dsc-home`、`fix/sandbox-fold-injection`、`feat/pluginization` 各 1 个文件）——**与本次合并不冲突**，是将来那些分支合 dev 时可能撞的地方。主工作树 `D:\dsc` 在 `fix/desktop-dsc-home` 上有未提交改动（`package.json` 加 turndown 依赖、`AGENTS.md` 改若干条），与本次合并同样不冲突；但这两个文件与本批改的是同一文件，后续该分支落地时要人工解一次。`dev` 工作树（`D:\dsc\.worktrees\dev`）当前干净，合并可以在那里做。

---

## 3 合并风险清单

### 高
无。冲突、越权文件、密钥、临时文件均未发现（§6）。

### 中
1. **`dev` 是移动靶，记录里的 base 已经不是合并点。** 17 分钟内 dev 从 `dd80c2b1` 走到 `5236b6d7`，分支 base `28d651a1` 已落后 9 个提交。所有「dev@28d651a1」证据（`check-core` 16/16、law 1222 文件）都不是合并后的树。我在临时合并树里复测过：五项门禁 4 绿 + docs-check 环境假红，`law` 扫 1229 文件、`.invoke` 仍 215、白名单仍 84，没有因 dev 的新提交变红。**动作**：合并前重新拉 dev 并重跑 §4。
2. **干净检出下 `docs-check` 会假红。** 规则 1 会把反引号里的 `desktop/node_modules/electron` 当仓库路径查（`docs/testing-design.md:299`、`docs/testing-agent-playbook.md:65`）。没有 `pnpm install` 的检出里该路径不存在 → **退 1，2 条违规**；补一个 `desktop/node_modules/electron` 目录后立刻退 0（已实测）。CI 的 core job 在 install 之后才跑这一步且 `continue-on-error`，不会被卡；但「干净检出可跑」这条验收项不成立，README §6 的复现命令在裸克隆上会红。**动作**：把这两条加进 baseline/external，或在记录里写明「无 node_modules 时退 1 属预期」。
3. **`superagent-worker-e2e-test` 对时序敏感，`check-core` 的 16/16 依赖机器空载。** 我并行跑别的命令时 `check-core` 得 **15/16**（该探针 14 条子断言红，宿主 stderr 是 `lib/ui/plugins` 空清单提示，属烟雾），单独重跑该探针 **26/26、24.5 s**，再单独跑 `check-core` **16/16、89.4 s**。结论：这个 probe 在负载下会假红；CI 单机串行不受影响，但本机并行自检时别把它的红当回归。
4. **审计期间工作树出现未提交改动，合并会把它们落下。** 15:04–15:10 另一代理改了 5 个文件（见文首）。`git merge feat/batch0-gates` 只合提交，这些改动不会进 dev；其中两项是我在 HEAD 上实测到的真缺陷的修复（`law` base 静默回退、`probe-inventory --json` 跳过态），漏掉就等于把缺陷合进 dev。**动作**：合并前确认 `git status` 干净，且这批修复已进分支提交并复跑过自测。

### 低
1. **数字与记录的小偏差**（详见 §5）：`gate.json` 164→163、`gate-manual.json` 36→35、`verify.yml` 12 个 job→13、五项耗时 4.9 s→3.3 s、设计修订「28 篇（27+AGENTS）」→29 篇、`probe-manual.json` 引用 `version-check.mjs:183`→实际 206、README `blogs.md`→`bugs.md`。
2. **`AGENTS.md:8` 与 `docs/gates-playbook.md:44` 的推门清单不完整**：`verify.yml` 在 `probe-inventory` 之后还跑 `check:p0-list`、`docs-check` 两个 `continue-on-error` 步骤（`:107-117`），两处文档都没写。属 informational，不影响判读。
3. **`ci-coverage` 跳过了设计的 informational 观察周**（#17）。实测差异为 0，主动收紧可接受，但记录没写理由。
4. **`docs-check` 基线超限的报错文案语义反了**（「新增了一条」时提示「删条目后先把 maxEntries 调小」）。判据对，文案会误导。
5. **`scripts/law/` 下 4 个 .mjs 不在探针台账扫描面内**：设计允许（子目录只 `subdirWarn`），但这 4 个文件确实「永远不会被自动跑」，记录里只写了「规则目录自动发现」，没说它们不进台账扫描面。
6. **`docs/gates-playbook.md:3` 指向 `docs/research/harness-engineering/numa/design/`（暂未入库）**：本仓提交里没有这棵目录，用行级 `external` 豁免并写明「暂未入库」，诚实但对外部读者是死路径。

---

## 4 合并后第一分钟验证步骤

在 `D:\dsc\.worktrees\dev`（当前干净、在 `dev` 分支上）执行：

```sh
git merge --no-ff feat/batch0-gates -m "merge: 第 0 批只读门禁并入 dev（T1/Q2/Q3/Q9/S3）"
```

预期 exit 0、无冲突（§2 已用 `merge-tree` 与一次性克隆双重验证）。随后按序：

| # | 命令 | 预期 | 说明 |
| --- | --- | --- | --- |
| 1 | `node scripts/probe-inventory-check.mjs` | 0，`144` 条，A73/B19/C13/D27/E4/F8，`subdirWarn=["scripts/law/"]` | 纯静态，无需安装 |
| 2 | `node scripts/law-check.mjs` | 0，扫 `1229` 文件，`.invoke` 215，白名单 84 | 需要 git 与 base（见下） |
| 3 | `node scripts/ci-coverage-check.mjs --remind` | 0，26 条=push 12/nightly 10/manual 4，结尾「P0 清单中 19 条」 | 纯静态 |
| 4 | `node scripts/version-check.mjs --tag v0.9.1` | 0，4 站 / 96 清单 | 必须带 `--tag`（本地 tag 是 v0.8.1） |
| 5 | `node scripts/docs-check.mjs` | 有 node_modules 时 0（29 篇 / 1058 处 / 34 冻结）；**裸检出会退 1** | 见 §3 中-2 |
| 6 | `node scripts/check-core.mjs` | 16/16（先 `pnpm run build`，约 82–90 s，**别与他事并行**） | 只验新增五条可 `node scripts/check-core.mjs probe-inventory-check-test.mjs` 逐条点名 |
| 7 | `pnpm run check:style` | 0 | 纯静态 |

依赖本机状态、不能照搬到干净检出的点：
- `law`：需要 git 历史与可解析的 base（本地 `dev` 或 `origin/dev`；detached 检出要 `--base`/`NUMA_LAW_BASE`）。**HEAD 版在显式 base 拼错时会静默回退（#21）**，修复合入前别拿它当「base 一定对」的证据。
- `version-check`：需要 tag 或显式 `--tag`。本机最新 tag `v0.8.1` ≠ 版本 `0.9.1`，无参退 1 **是预期**，不是坏。
- `docs-check`：需要 `node_modules`（`desktop/node_modules/electron` 被当仓库路径查）。
- `check-core`：需要 `lib/` 构建产物（`pnpm run build`），且 e2e 探针对时序敏感（§3 中-3）。
- `ci-coverage` / `probe-inventory`：纯静态，node 即可，无额外依赖。

---

## 5 数字自洽核对

口径：`verification/batch0/README.md`、design 各分册修订块、`scripts/gate.json`、`verify.yml`、脚本实跑输出五方对照。

| 数字 | 记录出处 | 实测 | 判定 |
| --- | --- | --- | --- |
| `scripts/*.mjs` 144 | README §0/§1.1 | 144（分支工作树） | ✓；但口径要注意：`dev@28d651a1` 是 **134**，144 = 134 + 本批顶层新增 10 个（本批共加 14 个 .mjs，4 个在 `scripts/law/` 子目录不计入）；记录把它写成「设计 280 → 本批实测（dev）144」容易被读成「dev 上有 144」 |
| A 类 73 | README §0/§1.1、design 修订 01 §3 | 73（core 16 + ui 49 + ui-e2e 8） | ✓ |
| `check:p0` 19 | README §0、`--remind` | 19（`check-p0.mjs PROBES`，`--list` 实跑） | ✓ |
| 门禁 26（12/10/4） | README §3.9、`gate.json` | 26（12/10/4） | ✓ |
| 版本 4 站 / 96 清单 / 93 包 | README §0、design 修订 Q9、`version-check` 输出 | 4 / 96 / 93 | ✓ |
| 文档 34 处冻结 / 31 条基线 | README §1.1/§1.2、`docs-check-baseline.json` | 命中 34 处、`entries=31`、`maxEntries=31` | ✓ |
| docs-check 首扫 115 = 43+38+34 | design 修订 03 §3 | 34 可复核（查询命中 / 基线）；43 是「被豁免的违规条数」，触发它的 `external` 注释实测 4 篇（gates-playbook、superagent-design、superagent/backlog、superagent/handoff）与记录一致，但 `--json` 不输出 external 计数，**43 与 38 无法用命令自证** | 口径可接受、不可自证 |
| 自测断言数 5/8/9/10/8 | README §2.2 | `check-core` 输出逐条对上（5 项 / 8 PASS / 9 PASS / 10 例 / 8 条） | ✓ |
| `check-core` 16/16、82.5 s | README §2.3、基线 JSON `82.9s` | 16/16、89.4 s（空载） | ✓（耗时噪声） |
| **README §1.1 `gate.json` 164 行** | README §1.1 | **163** 行（`git diff --stat` 也是 163） | ✗ 差 1 |
| **README §1.1 `gate-manual.json` 36 行** | README §1.1 | **35** 行 | ✗ 差 1 |
| **README §0「verify.yml 重写成 12 个 job」** | README §0 | **13 个 job**（不含 `on:` 的 4 个触发器） | ✗ 差 1 |
| **五项合计 4.9 s** | README §2.1、提交信息 | 实测 **3323 ms**；design README §1.1 又写「约 3 秒」 | ✗ 三处口径不一 |
| **docs 28 篇（27 docs + AGENTS）** | design 修订 03 §3 | **29 篇 = 28 docs + AGENTS**（第 4 个提交新增 `docs/gates-playbook.md` 后未回填；README §0 的「docs/** 篇数 28」是对的） | ✗ 分册修订块错 1 |
| **`probe-manual.json` 引用 `version-check.mjs:183`** | `scripts/probe-manual.json:55` | sync-versions 提示在 **206** 行 | ✗ 行号失准 |
| **`docs/bugs.md` 10 条断链** | README §1.2、提交信息 | 该文件 diff 20 行（10 对），断链确实被修 | ✓；但 README §1.2 把文件名写成 `blogs.md`（笔误，提交信息同样） |
| 456 个提交 / tests 150 文件 | README §0 | `git rev-list --count 8baaf5d9..28d651a1` = 456；`tests/**` 150 个文件 | ✓ |
| 设计旧基线 280 条 `.mjs` | 01 §0 | `8baaf5d9` 实为 **279** | 设计自身差 1（不影响本批） |

---

## 6 不该合的东西

- **临时/垃圾文件**：`git ls-files` 检索 `.commit-msg-*`、`.orig`、`.rej`、`.bak`、`~`、`.tmp`、`.log`、`artifacts/`、`node_modules` 全部为空；4 个提交只碰 `scripts/**`、`docs/**`、`package.json`、`AGENTS.md`、`.github/workflows/**`。
- **设计研究文档混入**：没有。`docs/research/**` 从未进库（`git diff --name-only 28d651a1..HEAD` 无该前缀；主工作树里它是未跟踪目录）。新增的 `docs/gates-playbook.md` 是交付文档，不是研究稿。
- **个人绝对路径**：新增行里扫 `C:\Users`、`D:\dsc`、`/Users/` 全为空（提交信息里引用的设计目录是相对路径）。
- **密钥/凭据**：新增行扫 `api_key / secret / token: / password / PRIVATE KEY / ghp_ / npm_` 全为空。
- **作者信息**：提交作者是个人邮箱 `wanganqi <qwe714509665@qq.com>`，属正常 git 元数据，不算泄漏。
- **唯一「半样本」**：`docs/gates-playbook.md:3` 指向未入库的 `docs/research/...`，已用 `docs-check:external` 豁免并注明「暂未入库」。可接受，但对外部读者是死路径。

---

## 7 结论

**带条件合并。** 具体条件见 §0。一句话版本：**文本层面零风险、合后门禁能跑；风险全在「dev 已经动了」和「工作树里有一批没提交的修复」这两件事上**。先让分支工作树干净（修复提交或撤回）、重新拉 dev、合后按 §4 跑一遍，再合进 dev，就没有阻塞项。
