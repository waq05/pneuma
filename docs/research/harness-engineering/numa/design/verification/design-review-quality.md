# 审查报告：02 规范、质量与 CI/CD（Q1–Q9 + X2）

> 被审：`design/02-quality-cicd.md`（340 行），仓库 `D:\dsc`（HEAD `8baaf5d9`；工作区有未提交改动，行号以 HEAD + 磁盘实读为准）。
> 基准：`design/README.md`（§1、§2.2、§2.3、§2.7）、`05-acceptance.md` §4 的 12 条清单、`../improvement-design.md` §3/§6。
> 本文只读审查，未改被审文档。文中每个判定都是本次逐行读文件、或用 pwsh 在仓库根扫出来的。

## 0 判定

**总判定：打回一轮（事实底子很扎实，但契约与 CI 落点有 12 处照抄就会写错）。**

- 好的部分：抽检 10 条 `文件:行号`，**10 条行号全对**（§1）；六处更正**六条全成立**（§2）；反向用例三条都真能红（§6）。作者确实逐行读过代码。
- 打回的三类理由：①**契约**——`stage` 多出一个契约里没有的取值，台账文件没写文件名，`gate-run all` 的 `all` 不是 stage（§3）；②**CI 落点**——Windows 腿没有 `pull_request` 触发器所以永远阻塞不了 PR，push 门新增三步却没配 `fetch-depth`，`plugin`/`dsh` 上夜跑没写进 workflow（§4）；③**可逆性**——Q1 全文没有存量告警量，没有分母就算不出工作量（§5）。
- 另有 3 处数字/事实错：86 个包（实测顶层 93 个）、`mcp-command-resolve-check.mjs`「已有平台标注」（实测 0 个探针带 `@platform`）、`update-button.tsx:66,117` 不是渲染条件（`:89` 才是）。

### 05-acceptance §4 的 12 条，逐条回答

| # | 判 | 一句话 |
| --- | --- | --- |
| 1 接口可落地 | 部分 | 截图/隔离/点名跑探针的挂点全真（`index.ts:1405-1417`、`:1586-1589`、`check-core.mjs:17`）；但台账文件无路径、`gate-run all` 无定义。 |
| 2 契约一致 | **FAIL** | 见 §3：stage 多一值、台账块用契约外四字段、`all` 不是 stage。 |
| 3 会不会误报 | 部分 | Q2 剥注释/字符串 + `native.invoke` 豁免写得很准；Q1 却把 28 个 ui 包的 `no-unused-vars` 整体关掉，无理由。 |
| 4 会不会漏报 | **FAIL** | whitelist 只扫 `src/packages/ui-*/ui/**`，漏了 `desktop/electron/**` 的 12 处 `protocol.invoke('<字面量>')`，而 README §5 明写它是 S1 范围。 |
| 5 正向能不能跑 | 部分 | 零网络零 `~/.dsc` 都能跑；但 `lint --changed` 在 `fetch-depth:1` 上退 2，作者自己写了，却没给 workflow 补 `fetch-depth`。 |
| 6 反向真能红 | PASS | 三条全部能红，见 §6；另附 2 条漏测建议。 |
| 7 性能预算 | 部分 | 推门/夜跑有预算表；Q1 的 180 s、Q4 的 35 min 都是拍的，无实测或参照。 |
| 8 与现有门禁冲突 | PASS | `check:p0` 明确只作 manual（D1），没有重演「本机环境塞进 CI」。 |
| 9 数据契约兼容 | PASS | 只读契约字段；新文件（smoke.json、manifest、version-sites）都不侵入旧读取方。 |
| 10 可回退 | 部分 | X2 两阶段 + `check:all:legacy`、Q1 三周灰度都好；但 05 §6 要求的 `NUMA_GATE_DISABLE` 全册未提。 |
| 11 文档同源 | **FAIL** | 86/93、`@platform`、`update-button.tsx:66,117` 三处对不上实测。 |
| 12 测试自己 | PASS | 每个脚本都配 `*-test.mjs` 且用例具体（gate-run 六例、installer-smoke 四分支）。 |

## 1 证据抽检（10 行表）

| # | 引用（02 里的位置） | 实读结果 | 判 |
| --- | --- | --- | --- |
| 1 | `package.json:40`（15、115、325 行引用） | `"check:all"` 正是六段 `&&` 串（style/plugin/ui/dsh/core/remote）；`:33` 是 `check:ui:list`，也对 | PASS |
| 2 | `verify.yml:53/122/47/84-87/26-27` | `:53` `pnpm run check:style`、`:122` `pnpm run check:ui`、`:47` `cache: pnpm`、`:84-87` `--ignore-scripts`、`:26-27` `cron '0 18 * * *'` 全中 | PASS |
| 3 | `release.yml:38-47`、`:142`、`:148`、`:152` | `:40-44` 对账 tag/根/desktop/ui-shell 四处；`:142` `--publish never`；`:152` `files: desktop/dist/pneuma-*.exe`；`:148` 是 step 名行（`uses` 在 `:150`，差 2 行） | PASS |
| 4 | `style-check.mjs:7-12` | `:7-9` 原文「整仓跑一次 Prettier 会重排七成文件，`git blame` 全部作废；只查改动文件也不行——改一行会带出同文件几十处重排」，转述逐字对得上 | PASS |
| 5 | `desktop/electron-builder.yml:33-36` | `:33 nsis:`、`:34 oneClick:false`、`:35 allowToChangeInstallationDirectory:true`、`:36 artifactName` 全对；但这份 38 行的配置里没有任何一句讲 `/S`、`/D` 这两个开关，静默安装语义来自 NSIS 而不是它 | PASS（弱） |
| 6 | `plugin-standard-check.mjs:63,281-285` | `:63` `rootVersion`、`:283-286` `want(manifest.version === rootVersion)` 真实；但 `:281` 那句「86 个包」是陈旧注释，实测 `src/packages/*/package.json` **93 条**（另有 7 个 `ui-*/ui/package.json` 不在 glob 内） | 行号 PASS / 数字 FAIL |
| 7 | `src/core/host-methods.ts:25` | `export const INVOKABLE_METHODS = [`，`:128` `] as const satisfies readonly InvokableMethod[]`，84 条；`src/contract/runtime.ts:468` 确在注释块（463-473）里提到它 | PASS |
| 8 | `src/packages/session-core/loop.ts` 825 行 | HEAD 上 `git show` 恰好 825 行（工作区 855 行，差在未提交改动）；`src/core/session-core/loop.ts` 不存在；`docs/development.md:50` 写的也是 `src/packages/...` | PASS |
| 9 | `update-check.ts:26`、`:116`、`:118`、`:110-112` | `:26` 就是 `releases/latest` 常量；`:116` `pickInstaller`、`:118` `replace(/^v/i,'')`、`:110-112`「为什么不挑 portable」全中 | PASS |
| 10 | `desktop/electron/main/update.ts:1-27`、`:189/229/232` | 抬头 `:8-9`「自己排期、自己下载、自己起安装程序」；`:189` 下载目录、`:229` `shell.openPath`、`:232` `quit()`；desktop 依赖仅 3 个、全仓无 `electron-updater` | PASS |

**表外另核 8 组，也全部命中**：`check-p0.mjs:47-68` 正好 16 条、`:24-25` 是管道 EPERM；`check-ui.mjs:9-11`「两档按要不要真 Chromium 切」；`_check-runner.mjs:110-112`「Windows 绝对路径被当成 `d:` 协议」；`AGENTS.md:7`「全量 check:all 归 CI」与 `:8`「三处对齐」；`development.md:622-624`（一个 workspace 一份 lockfile）、`:643`、`:663-666`（D 盘设不了完整性标签）、`:719-722`（`ELECTRON_RUN_AS_NODE`）、`:760-761`（check:remote 只在本地）；`index.ts:1405-1417`/`:1428`/`:1586-1589`/`:1591`。唯一对不上的是 `development.md:46` 把白名单写在 `host-stdio/index.ts`——那正是 D2 要更正的口径，不算作者的错。

## 2 六处更正是否成立

| 更正 | 结论 | 证据 |
| --- | --- | --- |
| D1 `check:p0` 不进 `check:all` | **成立（比文中更硬）** | `package.json:40` 确实没有 `check:p0`；`check-p0.mjs:4-7` 自述理由；而且 `docs/development.md:644` 早已写「不并入 check:all」，不是只有契约 §1 这么说 |
| D2 `INVOKABLE_METHODS` 在 `host-methods.ts:25` | **成立** | 见 §1-7；`docs/development.md:46` 指向 `host-stdio/index.ts`，该文件对 `INVOKABLE_METHODS` **零命中**，旧口径确认 |
| D3 铁律 3 真实路径是 `session-core/loop.ts` | **成立** | 见 §1-8 |
| D4 扫 `ui-shell/**` 等于扫空 | **成立，但结论少一半** | `ui-shell/src` 只有 `plugin-api.ts`、`slot-contract.typecheck.tsx` 两个文件；28 个 `ui-*` 目录；`channel.invoke('<字面量>')` 实测 **118 处**，文中「字面量上百处」是准的。问题：只把扫描面改成 `ui-*/ui`，把 README §5 的 `desktop/electron/**` 丢了——那里有 12 处 `protocol.invoke('xxx')`（今天全在白名单内，补扫零成本） |
| D5 numa 已有半自动更新通道 | **成立** | `update-check.ts:26/116` + `update.ts:189/229/232`；`electron-builder.yml` 无 `publish` 段、desktop 无 `electron-updater`，与文中「不走标准通道」一致 |
| D6 `check:all` 切换分两阶段 | **成立** | `package.json:40` 六段、`docs/development.md:643` 引用它；顺带一提 `:643` 也写着「不含 ui:e2e」、`:644` 写 p0 不并入，本书的改口成本比它估的低 |

结构性观察：六条更正里 D2、D3 是同一类病（上位文档 §5 对接表的行号/路径漂移），再加上 §8-8 的「推门只跑 probe」和 `package.json:34-40` 区间漏掉 `:31-33` 三条 ui 检查，**README §5 那张表该整表复读一遍**，别一条条打补丁。

## 3 契约一致性

- **`gate.json` 字段**：契约 §2.2 白名单六个（`cmd`/`timeoutMs`/`stage`/`needs`/`informational`/`platforms`）。02 的 Q3 台账块（84-93 行）是 `{version, entries:{名:{kind,reason,ref,owner}}}`——四个字段全在契约外。作者 82 行说「另立台账」，但**没写文件名**，代码块也没标路径；照抄的人会把它当 `gate.json` 第二版，而「多一个字段算契约变更」要防的就是这个。
- **`stage` 取值**：Q3 的门禁表（96-114 行）有一列「发布前」，remote/p0/version/installer-smoke/sha256 都打 ✓；契约只有 `push`/`nightly`/`manual`。二选一：记 manual 并在表头注「发布前 ⊂ manual」，或先改 README §2.2 加 `release`。同理 115、325 行的 `gate-run all` 的 `all` 也不是 stage。
- **`report.json`**：X2 用五值、超时记 `timeout` 不记 `failed`、`aborted` 也要进数组、原子写、`runId` 格式——与 §2.1/§2.3 逐条对上，PASS。
- **有没有偷偷加字段**：没有往 `gate.json` 塞字段（X2 只读 `informational`/`platforms`）；`smoke.json`、`latest-manifest.json`、`version-sites.json` 都是新文件，不侵入契约，PASS。
- **没交代的一处**：`probes[]`（§2.3）由谁填。X2 明说「探针仍由 check-core 内部串行、不改判定语义」，于是 gate 级报告只能给 `probes: []`，而 §2.3 示例里 core 有逐条 probes。这个落差归谁（应归 O5/T2）本书没写，05 §0-2 的验收会对不上。
- **三套命名没有映射**：gate 名（`style`）／npm 脚本名（`check:style`）／命令串（`node scripts/style-check.mjs`）。Q3 的规则①②跨这三套比较，`gate.cmd` 到底写哪一种，全文没定义。
- **退出码**：Q1–Q9 + X2 十个接口全写 0/1/2，且都把「配置坏、读不到、glob 空」判 2（Q1 缺配置、Q3 坏 JSON、Q9 glob 展开 0、X2 未知 gate），符合 §2.7「工具坏了与断言不过分开」。这一条 PASS。

## 4 CI 可行性

- **Q4 缺 `pull_request` 触发器**（135-139 行只有 `push[paths]`/`schedule`/`workflow_dispatch`）。157 行却说「前 2 周不阻塞，之后阻塞」：分支保护的 required check 只对 PR 生效，没有 `pull_request` 就永远阻塞不了。这是本节最硬的一条。
- **探针依赖 bash**：154-155 行 `shell: bash` + `$(tr '\n' ' ' < .tmp/win.txt)`。windows-latest 自带 git-bash，能用，但设计没说这点；探针名一旦带空格就断，也没写引号规则。改成 `--from-file` 或让 `check-core` 收 `--list-file` 更稳。
- **Electron 无头启动**：Q4 明确不做界面 e2e（130 行）、`--ignore-scripts` 与 `verify.yml:84-87` 同口径，处理到位。但 `verify.yml` 的 probe job 在跑 `check:core` 前还要 `pnpm -C ui-shell build`（`:119-121`），Windows 腿没有这一步；子集里若有读 `lib/ui/plugins/*` 的探针会假红（这 6 条是否读产物我没逐条核，判「未交代」）。
- **PATH 慢**：只写「Windows 约为 Ubuntu 2 倍慢，按 2 倍给」（157 行），35 分钟是拍的；没写 PATH/PATHEXT 解析慢这个具体现象（`check-p0.mjs:6` 自己记着），也没写 store 缓存是否命中。
- **Q5 主窗口断言**：机制真实——`index.ts:1405-1417` 加载后截图、看门狗 25 s 退 1、`:1462` 截图完 `exit 0`；`:1586-1589` 隔离 userData。但判据是「png 存在 + >20 KB + 退出码 0」，**抓不住 `release.yml:124-128` 记的那次事故**（包里没有壳产物 → 回落旧渲染层，旧界面截图同样 >20 KB，一样 PASS）。现成有 `DSC_DESKTOP_SHOT_EVAL`（`index.ts:1428`），断言一个首屏元素才配叫「断言主窗口」。
- **平台口径写错**：132 行称「P0 的 `mcp-command-resolve-check.mjs` 已有平台标注（`check-p0.mjs:67`）」。实测 `:67` 是 `check-p0` 的 `PROBES` 里 `platforms: ['win32']` 字段，**探针文件头没有 `// @platform`**；全仓 `scripts/*.mjs` 的 24 处 `@probe` 全是包名（`@probe/cfg`），零个元数据注释。所以 164 行「口径只此一份」不成立：实际是 `check-p0.mjs:67` 与待加的 `@platform` 两套；而 `probe-platform` 首跑必选中 0 条 → `--fail-empty` 退 2，Windows job 一上线就红。
- **预算与计费**：`paths` 过滤（137 行）合理；但 159 行只说「2 倍计费」，没给每月分钟数（改善设计 §9 第 1 条把它列为待拍板，本书没接）。另外 35 分钟的 job 超时和契约 §2.2 的「夜跑 ≤30 分钟」不是一回事，建议写一句「Windows 腿是独立 workflow，不占夜跑预算」，免得后来人以为预算被突破。

## 5 lint 可逆性

- **分母缺失，硬伤**。Q1 全文没有「首次扫描会红多少条」的实测或估算：20 行只说「第一版不追求历史零告警」，46 行说「存量进 overrides」，52 行的工作量只有脚本行数。三周够不够、overrides 要冻结多大面，全都判断不了。
- 十分钟能补：本地跑一次 `pnpm dlx oxlint -c .oxlintrc.json --format json`，把 `correctness` 命中按目录 Top-10 记进分册，并在 49 行的迁移段写「存量 N 条」。
- 可逆性本身设计得不错：三周灰度、`git diff --stat` 必须为 0、基线带 `expires` 过期报 1（37、49、51 行），这三条是能退的。
- 两处自相矛盾：①32 行把 28 个 ui 包的 `no-unused-vars` 整体关掉，与 23 行「只许关具体规则」的精神相反且无理由——按文件冻结 + 基线理由才可逆；②48 行 `--base origin/main` 与团队「PR 合 dev、dev 全绿才合 main」不一致，`origin/main` 会把整条 dev 分支算成「本次改动」；Q2 用的是 `pull_request.base.sha`（66 行），两处该统一。

## 6 反向用例

- **Q2**：`import 'react'` 进 `src/core/` → 规则扫说明符 → 红。我替你跑了正向基线：`src/core` 下 118 个 `.ts`，`from 'ink'|'react'|'react-dom'|'electron'` **0 命中**，落地不会一上来就红，这条「确认存量干净」是实的。
- **Q3**：`package.json` 加 `"check:zzz"` → 规则①「任何 gate.cmd 里找不到、台账没登记」→ 红。但它**测不到规则②「登记了没跑」**，那才是这套脚本的核心；建议再加一条：注释掉 `verify.yml:53` → 必须红。
- **Q9**：`desktop/package.json` 临时改 `0.9.0`、传 `--tag v0.9.1` → 与根 0.9.1 不等 → 红。`--tag` 显式传，不依赖本地 tag，可复现。
- 附带核了 Q2 的正向（写了个一次性 node 脚本扫 `src/packages` 下 507 个 `.ts/.tsx`）：接收者只有 `channel`（118 处字面量）与 `native`（42 处），`runtime.invoke` 0 处；**118 处 `channel.invoke` 的方法名全部在 84 条白名单内**，另有 2 处 `getHostNative().invoke`。豁免边界（`native` 不判）写对了，是本册最扎实的一段。

## 7 必改清单（12 条）

1. **Q1 补存量告警量**（20-52 行）：先全量跑一次 oxlint，把 `correctness` 命中数写进分册；否则三周迁移没有分母。
2. **Q3 给台账起名**（82-93 行）：写明它是 `scripts/gate-manual.json` 之类的**契约外新文件**，别让代码块看起来像 `gate.json` 的 `entries` 变体。
3. **`stage` 与 `all`**（96-114、115、325 行）：契约只有 push/nightly/manual；「发布前」要么归 manual 并注明，要么先改 README §2.2 加 `release`；`gate-run all` 的 `all` 要定义成「三档并集」或改成显式清单。
4. **whitelist 补 `desktop/electron/**`**（63 行）：那里有 12 处 `protocol.invoke('<字面量>')`，README §5 明确列入 S1 范围；今天全在白名单内，补扫零成本。
5. **Q4 补 `pull_request` 触发器**（135-139 行）：否则 157 行的「之后阻塞」永远实现不了。
6. **平台口径二选一**（132、164 行）：把 `check-p0` 的 16 条迁到 `@platform` 文件头，或承认两个来源；现状是「口径只此一份」不成立、首跑必退 2。
7. **夜跑改动清单补全**（116 行只加了推门三步）：gate 表 105-106 让 `plugin`/`dsh` 上夜跑，但全文没有「在 `verify.yml` 的 probe job 加 `check:plugin`/`check:dsh`」这一步，规则②会把自己判红。
8. **补 `fetch-depth: 0`**（68、116 行）：`law-check` 的 loop-owner 与 `lint --changed` 都要完整历史；不写这一步，上线第一天全退 2。
9. **定义 `gate.cmd` 的写法**（94、119 行）：gate 表里 style 写 `node scripts/style-check.mjs`，workflow 里是 `pnpm run check:style`（`verify.yml:53`），归一化只去 pnpm 前缀和 `--` 参数，两边永远不相等 → 假红。要么一律写 npm 脚本名，要么先按 `package.json` 解析再比。
10. **Q5 断言加内容判据**（182、188 行）：png > 20 KB 抓不住「回落旧渲染层」；用 `DSC_DESKTOP_SHOT_EVAL`（`index.ts:1428`）断言首屏元素，再判 png。
11. **X2 补 `NUMA_GATE_DISABLE`**（310 行状态表）：05 §6 要求所有新门禁支持，命中记 `skipped`，这里没有这条分支。
12. **数字改真**（279-291 行）：86 → 93；`update-button.tsx` 的渲染条件引 `:89`（`:66`/`:117` 是 `native.invoke('checkUpdate'/'installUpdate')`）。

## 8 建议但不必改

1. **`check:ui:e2e` 登记了两处**：gate 表（110 行，夜跑）与台账（88 行，manual）冲突，二选一。
2. **Q7 客户端校验位置**（219 行）：下载与起安装器都在 `desktop/electron/main/update.ts:189-232`，校验应落那里，不是 `update-check.ts`（217 行自己也这么说）。
3. **出处小偏**：`DSC_DESKTOP_USER_DATA` 的变量在 `index.ts:1586-1589`（1591 是单实例锁）；`/S /D` 出自 NSIS 文档而非 `electron-builder.yml:33-36`。
4. **Q2 的证据话术**（76 行）：「调用对象还有 `runtime`」不实——全量扫下来接收者只有 `channel`（118）、`native`（42）与 2 处 `getHostNative().invoke`，`runtime.invoke` 0 处；`getHostNative` 那半句是对的，`runtime` 那半句该删。
5. **X2 的进程树先例**（321 行）：`check-p0.mjs:24-25` 记的是管道 EPERM，不是进程树；它自己在 `:110-112` 超时也只 `child.kill()`。该引 `_check-runner.mjs:122-124` 才是「只杀父」的现成反例。
6. **Q4 传参**（154-155 行）：换 `--from-file`，省掉 `tr` 与引号风险。
7. **`probes[]` 的归属写一句**：X2 阶段二仍填 `[]`，探针级报告归 O5/T2；否则 05 的验收没法对照。
8. **README §5 的「推门只跑 style/typecheck/probe（`verify.yml:36-122`）」也不准**：probe job 有 `if: github.event_name == 'schedule'`（`:99`），推门不跑它；建议在改口那批顺手修。
