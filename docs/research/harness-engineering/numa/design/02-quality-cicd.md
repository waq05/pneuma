# numa 改进详细设计 · 02 规范、质量与 CI/CD

> 上位：[`../improvement-design.md`](../improvement-design.md) §3（Q1–Q9）与 §6（X2）；契约：[`README.md`](README.md) §2（runId / gate.json / report.json / artifacts / 退出码 0-1-2）。
> 对象：`D:\dsc` @ `8baaf5d9`。只写设计，不含实现代码，不改源码与其他分册；「现状」一律标 `文件:行号`，均为本次实读。

## 0 与概要设计的差异（六条，实现前先认账）

| # | 上位文档的说法 | 实读结果 | 本文怎么处理 |
| --- | --- | --- | --- |
| D1 | Q3「把 `check:p0` 加进 `check:all`」（`improvement-design.md:161`） | `scripts/check-p0.mjs:5-12` 写明这批探针依赖真沙箱、真宿主进程、Windows `PATH`/`PATHEXT`，混进去会让别人机器出与代码无关的红；`docs/development.md:644` 也早写着「不并入」 | 按契约 §1 **作废**：只登记 `manual`，推门打一行提醒 |
| D2 | 白名单在 `src/contract/runtime.ts:468`（README §5 表、`improvement-design.md:223`） | `runtime.ts:468` 只是一句注释；清单定义在 `src/core/host-methods.ts:25`。`docs/development.md:46-47` 说在 `host-stdio/index.ts`，也是旧口径 | 真源取 `host-methods.ts:25`，Q2 与 S1 共用 |
| D3 | 铁律 3 的路径 `src/core/session-core/loop.ts`（README §5 表） | 该路径不存在；实际是 `src/packages/session-core/loop.ts`（HEAD 上 825 行） | Q2 第 3 条按真实路径写 |
| D4 | Q2 扫 `ui-shell/**` 与 `desktop/**`（`improvement-design.md:152`） | `ui-shell/src` 只有 `plugin-api.ts`、`slot-contract.typecheck.tsx` 两个文件，扫它等于扫空；真正调白名单的是 `src/packages/ui-*/ui/**`（28 个 `ui-*` 包）与 `desktop/electron/**`（12 处字面量 + 1 处动态） | Q2 第 2 条扫描面按这两处写 |
| D5 | Q7「桌面端没有更新通道」（`improvement-design.md:194`） | 有不走 electron-updater 的**半自动**通道：`src/core/update-check.ts:26` 拉 `releases/latest`、`:116` 挑安装器；`desktop/electron/main/update.ts:189/229/232` 下载 → `shell.openPath` → 退出 | 推荐复用现有通道（Q7 方案 B），不引 electron-updater |
| D6 | X2 直接把 `check:all` 换成 `gate-run all`（`improvement-design.md:329`） | `check:all` 是 `package.json:40` 六段串行，被 `docs/development.md:643` 当本地全量口径引用 | 分两阶段切换，阶段一先加 `gate:ci` |

## 1 缺口逐条设计
### Q1 引入 lint

- **目标与范围**：给 TS/JS 一个只读、可加规则的静态检查，先只开 `correctness` 一类。**本项不做**格式化（仍归 `scripts/style-check.mjs` 的四条硬规则）、不查 `docs/**`、第一版不追求历史零告警。
- **接口**：`pnpm run lint`（= `node scripts/lint.mjs`）、`--changed`、`--json`、`--rule <id>`；退出 0 通过 / 1 有告警 / 2 工具或配置错（契约 §2.7）。
- **存量告警（唯一口径，本次实测）**：**冻结分母 374 条 / 229 个文件**——首次全量 634 条（230 文件），其中 `src/packages/sandbox/win/setup.ts` 一个文件 260 条 `no-useless-escape`（Windows 正则）由 `overrides` 关掉，634−260=**374** 就是全部后续口径（含测试文件内 119 条，不单独扣）；374 的分布：`src/packages` 其余 191 + `scripts` 93 + `src/core` 48 + `desktop` 28 + 其他 14；规则 Top-5：`no-unused-vars` 198、`no-useless-spread` 80、`prefer-string-starts-ends-with` 32、`no-control-regex` 24、`no-useless-fallback-in-spread` 15。**复跑命令**：`pnpm dlx oxlint@1.94.0 -c .oxlintrc.json --format json`（oxlint 不在 `devDependencies` 里时用它；扫到 1252 个文件；配置必须在**仓库根**，因为 `overrides.files` 相对配置文件目录解析——放子目录会静默不生效，本次实测仍报满 260 条）。**结论：三周只够「冻结 + 不新增」，清 374 条另立一批**。
- **为什么 oxlint**：Rust 实现、`pnpm exec oxlint` 零配置可跑、只读不写文件。**为什么不是 Prettier**：`scripts/style-check.mjs:7-12` 已实测「整仓跑一次会重排七成文件、`git blame` 全作废；退一步只查改动文件也不行——改一行会带出同文件几十处重排」。**为什么不是 Biome（一句）**：Biome 把格式与 lint 塞进同一条命令，一开就等于偷偷上了 Prettier。
- **数据结构/配置**：`package.json` 加 `"lint": "node scripts/lint.mjs"`；`devDependencies` 加 `oxlint` 并**锁精确版本**。`overrides` 只许逐文件/逐小目录关具体规则（不许整目录 `categories: off`，也不许按 28 个 ui 包整体关——那等于该目录不在门禁内），每条必须能在 `scripts/lint-baseline.json` 里查到对应的 `{reason, owner, expires, count}`。

```json
{
  "plugins": ["typescript", "unicorn"],
  "categories": { "correctness": "error", "suspicious": "off", "pedantic": "off", "perf": "off", "style": "off" },
  "env": { "node": true, "es2024": true },
  "ignorePatterns": ["lib/**", "dist/**", "node_modules/**", "**/*.d.ts", "ui-shell/public/**", "desktop/dist/**"],
  "overrides": [
    { "files": ["src/packages/sandbox/win/setup.ts"], "rules": { "no-useless-escape": "off" } },
    { "files": ["src/core/dsh-compat/**"], "rules": { "no-await-in-loop": "off" } }
  ]
}
```

- **流程**：`scripts/lint.mjs` 只做三件事——缺配置退 2；每条 `overrides` 必须在基线有理由与 `count`（`count` 只许降，过期或上涨退 1 并点名）；spawn `oxlint --format json` 后把告警归到 0/1/2。

| 阶段 | 命令 | 超时 | 是否阻塞 |
| --- | --- | --- | --- |
| 推门 / 夜跑 | `pnpm run lint --changed`（推门）· `pnpm run lint --json`（夜跑全量） | 60 / 180 s | 推门第 3 周起阻塞；夜跑前 2 周 `informational` |
- **边界与错误**：
  - 缺 `.oxlintrc.json` → 退 2，不许当「无规则即通过」。
  - oxlint 未安装 → 退 2；CI 先跑 `--version`，把「没装」与「有告警」分开。
  - 配置放错目录 → `overrides` 静默不生效（本次实测：放子目录仍报 260 条），所以 `lint.mjs` 断言配置文件就在 `process.cwd()` 根下，否则退 2。
  - Windows 路径 → 报告统一用 `/` 相对路径，否则同一告警本地与 CI 文本不同。
  - 浅克隆 / push 事件 → `--base` 的取法必须分事件：PR 用 `pull_request.base.sha`；push 用 `github.event.before`（新建分支时它是全零，回退 `origin/dev`）；本地缺省 `dev`（团队从 `dev` 拉分支、`dev` 全绿才合 `main`）；三者都取不到才退 2。**只写 `pull_request.base.sha` 会让 push 推门必退 2，`fetch-depth: 0` 白加**。
- **兼容性与迁移**：三周只做「冻结 + 不新增」：第 1 周按 (文件, 规则) 把 374 条冻进基线；第 2 周夜跑全量 `informational`；第 3 周推门阻塞（只对新增判红）。清 374 条另立一批：`src/core` 48 一周，`src/packages` 其余 191 按包分两批，`scripts` 93 + `desktop` 28 + 其他 14 一周（测试文件 119 条可与所在目录同批）。全程 `git diff --stat` 必须为 0 行。
- **自测**：`scripts/lint-test.mjs`（临时目录）——干净文件 0；未使用变量 1 且点名行号；缺配置 2；基线有到期项或 `count` 上涨 1；配置不在根目录 2。
- **验收**：`pnpm run lint` 退出 0；反向：`src/core/clamp.ts` 加 `const unused = 1` → 必须退 1 并指 `src/core/clamp.ts:1`；`git diff --stat` 为空（证明没重排）。
- **工作量/风险**：配置 12 行 + `lint.mjs` 70 行 + 基线 30 行 + 测试 60 行，一个 devDependency。**最可能翻车**：把 374 条一次冻进基线后没人再清（所以基线带 `count` 只许降）；第二是 oxlint 升版规则集变化。

### Q2 三条铁律的可执行化（`law-check.mjs`）

- **目标与范围**：把 `docs/development.md:45-51` 的三条铁律变成机器判据。**本项不做**类型级检查（不建 `ts.Program`）、全仓依赖图（归 `scripts/plugin-dep-graph.mjs`）、`loop.ts` 行数棘轮（两条判据并存会互相打脸）。
- **接口**：`node scripts/law-check.mjs [--json] [--rule core-ui|whitelist|loop-owner] [--base <rev>] [--stats]`；退出 0 / 1（发现违规）/ 2（无 git、base 不存在、读不到文件）。`--stats` 打印第 2 条的计数明细（下面那组数就是它的输出）。
- **数据结构/配置**：规则按文件注册，S1 扩展只加文件、不改主文件——`scripts/law/rules/*.mjs` 各导出 `{ id, title, severity, check(ctx) }`，`ctx = { root, changedFiles, readFile, listFiles, parseJson }`（签名，不是实现）。

| 规则 id | 扫描面 | 判据 | 失败文案要点 |
| --- | --- | --- | --- |
| `core-ui` | `src/core/**/*.ts` | 四种静态写法的说明符命中 `ink`/`react`/`react-dom`/`electron` | `文件:行号` + 「改用 `src/contract` 或事件」 |
| `whitelist` | `src/packages/ui-*/ui/**/*.{ts,tsx}` + `desktop/electron/**/*.ts` | `.invoke('<字面量>'` 的方法名必须在 `INVOKABLE_METHODS`（`src/core/host-methods.ts:25`）：ui 侧是 `channel.invoke`，desktop 侧是 `protocol.invoke`（12 处字面量 + 1 处动态，见下） | `文件:行号` + 「协议没这个方法，加白名单或改用现有方法」 |
| `loop-owner` | `git diff --name-only --diff-filter=ACMR -M <base>...HEAD` | 命中 `src/packages/session-core/loop.ts` 即失败 | 打印该文件 + 「铁律 3：新功能挂 cordis 扩展点」 |
- **计数口径与明细（`--stats` 的输出，可复跑）**：扫 `src/**` + `desktop/electron/**` + `ui-shell/src/**` + `remote-web/src/**` 的 `.ts/.tsx/.mjs`，**814 个文件**，排除 `node_modules`/`lib`/`dist`/`desktop/shots`/`ui-shell/public`；统计「`.invoke(` 且首参是引号字面量」——共 **192 处**：接收者与调用相邻的 103 处（`channel` 46、`native` 25、`ipcRenderer` 17、`protocol` 12、`client` 2、`getHostNative()` 1），跨行链式 89 处（`.invoke` 单独起行，扫描器向上回溯最近的成员表达式）；首参非字面量的**动态调用 10 处**，`runtime.invoke` **0 处**。判红范围只有 `channel` 与 `protocol`；`native.invoke` 豁免——`op` 是 `NativeOp` 联合类型（`src/packages/ui-primitives/ui/native.ts:39`），编译期已约束；`ipcRenderer.invoke` 是 Electron 通道名，不在 `INVOKABLE_METHODS` 命名空间，显式排除。**动态调用必须逐条登记**到 `scripts/law/manual-confirm.json`（`{file, line, reason, owner}`，10 处：UI 侧 4 处 `ui-sessions/ui/ui.tsx:303`、`ui-team/ui/ui.tsx:423`、`ui-settings/ui/presets.tsx:78`、`ui-settings/ui/models.tsx:418`；**desktop 侧 1 处 `desktop/electron/main/index.ts:845`**，`ipcMain.handle('dsc:invoke')` 里的转发；其余 5 处 `src/core/ui-events.ts:444`、`src/packages/remote/index.ts:338`、`src/packages/tool-search/index.ts:361`、`src/packages/ui-boot/ui/cordis-host.ts:174`、`remote-web/src/pages/ChatPage.tsx:68`），新增未登记即退 1。
- **流程**：三条规则并发跑（纯静态，秒级）；`loop-owner` 的 base 在 CI 分事件取（PR 用 `pull_request.base.sha`、push 用 `github.event.before`，全零回退 `origin/dev`）、本地缺省 `dev`；推门在 `verify.yml` 的 `core` job 里、`排版闸门`（`:52-53`）之后按序加三步：`架构铁律`（`law-check`）、`CI 覆盖核对`（`ci-coverage-check`）、`lint --changed`，并把 checkout 改成 `fetch-depth: 0`。
- **边界与错误**：
  - 浅克隆无 base → 2 并提示 `fetch-depth: 0`，不许当「没改动」判 0。
  - push 事件拿不到 `pull_request.base.sha` → 用 `github.event.before`；`before` 是全零（新分支）时回退 `origin/dev`，两条都取不到才退 2。
  - 文件改名 → 用 `--diff-filter=ACMR -M`，否则改名后的 `loop.ts` 绕过第 3 条。
  - merge commit → 基准取 PR base sha，不取 `HEAD~1`。
  - 注释/字符串误报 → 先剥 `//`、`/* */` 与字符串字面量；`src/core` 下 118 个 `.ts` 实测 `ink`/`react`/`electron` 说明符 0 命中，落地不会一上来就红。
- **兼容性与迁移**：`core-ui`、`whitelist` 立刻阻塞（存量已实测干净）；`loop-owner` 先 `severity: warn` 两周，历史 PR 无法回溯。
- **自测**：`scripts/law-test.mjs`——临时 git 仓库造三处违规逐条断言 1；干净仓库 0；无 `.git` 2；动态调用未登记 1；`desktop/electron` 里写一个白名单外 `protocol.invoke('nope')` 必须 1；`--stats` 的分项之和等于总数。
- **验收**：`node scripts/law-check.mjs` 退出 0；反向三连：`import 'react'` → 1 且点名行号；`ui-status/ui/ui.tsx` 加 `channel.invoke('not.exist')` → 1；`git checkout` 后回 0。
- **工作量/风险**：主文件 90 行 + 三条规则各约 45 行 + 测试 90 行。**最可能翻车**：跨行写法的接收者回溯写错（会把 `native` 的调用误判成 `channel`），所以 `--stats` 必须打印「归不出类」的清单。

**修订（第 0 批落地，2026-11-18）**：已实现，实测基线 `dev @28d651a1`。计数全变：扫描 **1222** 文件，`.invoke` **215** 处 = 204 字面量 + 11 动态，接收者 channel 126 / native 44 / protocol 12 / ipcRenderer 17 / client 3 / `getHostNative()` 2，白名单 **84** 个方法（设计写的 814 / 192 / 10 / channel 46 是旧基线）。三处结构修正：①规则改为读 `scripts/law/rules/*.mjs` 动态加载，「扩展只加文件」成立；②base 解析加 `origin/dev` 回退（PR detached HEAD 上 `dev` 不存在，否则整条门禁退 2、每个 PR 判红），CI 侧由 `verify.yml` 传 `pull_request.base.sha || github.event.before`；③三条规则用 `Promise.all` 包裹，但全是同步 `fs`，耗时不降（约 1.7 s）。已知漏报面（`(channel).invoke`、`channel['invoke']`、别名接收者）写进脚本头注释。详见 [`verification/batch0/README.md`](verification/batch0/README.md)。

### Q3 门禁登记与 CI 覆盖核对（`gate.json` + `ci-coverage-check.mjs`）

- **目标与范围**：每条已存在的聚合检查都有明确执行位置，且「登记了但没跑」能变红。**本项不做**：不改探针判定语义（契约 §0.2）、不把 `check:p0` 并进 `check:all`（D1）、不做并发调度（X2）。
- **接口**：`node scripts/ci-coverage-check.mjs [--json] [--remind]`；退出 0 / 1（有门禁没归属，或登记了没跑）/ 2（`gate.json` 缺失或坏 JSON）。
- **数据结构/配置**：门禁清单沿用契约 §2.2 的 `scripts/gate.json`（字段只许那些，多一个算契约变更）。`manual` 的理由**不写进 `gate.json`**，另立**契约外新文件** `scripts/gate-manual.json`（不是 `gate.json` 的变体、不被 `gate-run` 读、只被本脚本读）：`kind` 取值 `manual`（人跑）/ `local-only`（非门禁，只防被误判孤儿），`reason` 空串视为未登记，`ref` 必须是 `文件:行号`：

```json
{
  "version": 1,
  "entries": {
    "check:p0":      { "kind": "manual",     "reason": "依赖真沙箱/真宿主/PATHEXT 语义", "ref": "scripts/check-p0.mjs:5-12", "owner": "内核" },
    "check:ui:e2e":  { "kind": "manual",     "reason": "要真 Electron + 真 Chromium", "ref": "scripts/check-ui.mjs:9-11", "owner": "界面" },
    "check:ui:list": { "kind": "local-only", "reason": "列清单口令，不是门禁", "ref": "package.json:33", "owner": "界面" },
    "check:remote":  { "kind": "manual",     "reason": "真起宿主、真听端口，runner 端口与时序不稳", "ref": "docs/development.md:760-761", "owner": "远程" },
    "version":       { "kind": "manual",     "reason": "只在发布前跑，随 tag 触发", "ref": "release.yml:24-54", "owner": "发布" },
    "installer-smoke": { "kind": "manual",   "reason": "要真装一次 Windows 安装器", "ref": "release.yml:131-142", "owner": "发布" },
    "sha256":        { "kind": "manual",     "reason": "只在发布前对产物求和", "ref": "release.yml:148-154", "owner": "发布" }
  }
}
```

- **四条判定规则**：① `package.json` 每个 `check:*` 必须出现在某条 gate 的 `cmd` 里，或在 `gate-manual.json` 登记；**`check:all` 与 X2 阶段二的 `check:all:legacy` 豁免**（它们是入口，不是门禁）；② `stage` 含 `push`/`nightly` 的 gate，`cmd` 必须能在 `.github/workflows/*.yml` 里找到；③ **台账内条目**必须有非空 `reason` 与非空 `ref`；未登记的 manual gate（如 `core`/`ui`/`plugin`/`dsh` 这类「夜跑阻塞、也能手跑」的门禁）只在报告里列「未登记 manual」清单，不判红——下一批再把规则③收紧成「所有 manual gate 必须登记」；④ 反向——台账有而 `package.json` 已删的条目报「台账过期」。**`cmd` 写法与比较口径**（否则规则①②永不相等）：`cmd` 一律写 `pnpm run <script>`（新脚本先注册成 npm script）；比较前两侧都归一化到「npm 脚本名」——`pnpm [run] <名> [-- 参数]` → `<名>`，`node scripts/<x>.mjs` → 反查 `package.json` 里值等于该命令的脚本名（**脚本名 + 参数都相等才算命中**，反查不到退 2 并报「未知命令形态」）。

| gate | 命令 | 推门 | 夜跑 | 手动 | 发布前 (⊂ manual) | 超时 | 阻塞 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `lint` | `pnpm run lint` | ✓ | ✓ | — | — | 60 / 180 s | 是（第 3 周起） |
| `style` | `pnpm run check:style` | ✓ | — | — | — | 60 s | 是 |
| `law` | `pnpm run law` | ✓ | ✓ | — | — | 30 s | 是 |
| `ci-coverage` | `pnpm run ci-coverage` | ✓ | ✓ | — | — | 20 s | 是 |
| `typecheck` | `pnpm run typecheck` | ✓ | — | — | — | 300 s | 是 |
| `core` | `pnpm run check:core` | — | ✓ | ✓ | — | 1200 s | 夜跑阻塞 |
| `ui` | `pnpm run check:ui` | — | ✓ | ✓ | — | 600 s | 夜跑阻塞 |
| `plugin` | `pnpm run check:plugin` | — | ✓ | ✓ | — | 900 s | 夜跑阻塞（独立 job） |
| `dsh` | `pnpm run check:dsh` | — | ✓ | ✓ | — | 900 s | 夜跑阻塞（独立 job） |
| `remote` | `pnpm run check:remote` | — | — | ✓ | ✓ | 900 s | 否（manual） |
| `p0` | `pnpm run check:p0` | — | — | ✓ | ✓ | 1200 s | 否（manual） |
| `p0-list` | `pnpm run check:p0-list` | ✓ | — | — | — | 30 s | 否（`informational`） |
| `ui-e2e` | `pnpm run check:ui:e2e` | — | — | ✓ | — | 900 s | 否（manual，与台账一致） |
| `audit` | `pnpm run audit` | — | ✓ | — | — | 120 s | 前 4 周 `informational`（Q8） |
| `version` | `pnpm run version-check` | — | — | ✓ | ✓ | 30 s | 是（发布，Q9） |
| `installer-smoke` | `pnpm run installer-smoke` | — | — | ✓ | ✓ | 300 s | 是（发布，Q5） |
| `sha256` | `pnpm run sha256sums` | — | — | ✓ | ✓ | 30 s | 是（发布，Q6） |

- **`stage` 取值与 `check:all` 的最终组成**：契约只有 `push` / `nightly` / `manual` 三档，本册不新增 `release`（改契约要四个分册与 README §2.2 同批动），「发布前」按 `manual` 的子集处理（`gate.json` 里写 `["manual"]`）；`gate-run all` 的 `all` = **三档并集**（`push ∪ nightly ∪ manual`，去重后按 `needs` 拓扑执行），阶段二组成 = `lint` + `style` + `law` + `ci-coverage` + `probe-inventory` + `plugin` + `ui` + `dsh` + `core` + `remote` + `audit` + `bugs` + `coverage` + `perf-bench` + `context-snapshot`，不含 `p0` 与 `ui-e2e`（两者列 `manual`，不参与 `all`）；`probe-inventory` 由 T1 落地。**`p0-list` 的形态在这里定死**：`package.json` 新增 `"check:p0-list": "node scripts/check-p0.mjs --list"`（README §2.2 那条同步改成 `pnpm run check:p0-list`，一份口径），否则按「脚本名 + 参数」反查不到。
- **流程**：推门三步与 checkout 深度见 Q2 的流程（同一步落点）；**夜跑拆两个 job**：`probe`（`check:core` + `check:ui` + `audit`，`timeout-minutes: 25`，从约 8 分钟涨到约 15 分钟）+ 新 `plugin` job（`check:plugin` + `check:dsh`，`timeout-minutes: 20`，与 `probe` 并行），这样 wall clock ≈15 分钟，仍在契约 §2.2 的 30 分钟内；`verify.yml:101` 的 30 分钟上限保持不动（`probe` 实际约 15 分钟，仍有余量）；新 job 单独写 20 分钟。核对跑完打一行「本次改动可能影响 P0 清单中的 16 条，请手动跑 `pnpm run check:p0`」（条数取自 `scripts/check-p0.mjs:47-68`）。
- **边界与错误**：
  - `gate.json` 缺失或坏 JSON → 2（退 1 会让配置错看起来像检查没过）。
  - 命令写法差异 → 按「归一化到 npm 脚本名 + 参数」办；`verify.yml:53`、`:122` 实测是 `pnpm run check:style` / `pnpm run check:ui` 两种形态。
  - 子串匹配会假绿（`check:ui` 是 `check:ui:e2e` 前缀）→ 归一化后必须整串相等。
  - Windows 换行 → 按 `\r?\n` 拆行，否则整份 workflow 成一行、匹配全空。
  - 入口豁免 → `check:all` 与 `check:all:legacy` 不进规则①，否则 X2 阶段二第一天自己红；新增 workflow 文件自动纳入（只扫 `.github/workflows/*.yml|*.yaml`，实测 2 个）。
- **兼容性与迁移**：一周。先 `informational` 跑一周，把「定义了没上 CI」的差异打成清单，清零后转阻塞；`AGENTS.md:7` 与 `docs/development.md:757-761` 同批改口（现在写「全量 `check:all` 归 CI」，不成立）。README §5 说的「推门只跑 style/typecheck/probe」也失准（`verify.yml:99` 让 probe 只在夜跑跑）——**这句交办给改 README 的那批，本册不动它**。
- **自测**：`scripts/ci-coverage-check-test.mjs`——fixture 放假 `package.json`/`gate.json`/`workflows`，七例：全绿 0；`check:zzz` 未登记 1；登记了没跑 1；台账过期 1；坏 JSON 2；`cmd` 反查不到 2；`check:all:legacy` 不判孤儿 0。
- **验收**：`node scripts/ci-coverage-check.mjs` 退出 0；反向两条：`package.json` 加 `"check:zzz": "node scripts/lint.mjs"` → 必须退 1 并点名；注释掉 `verify.yml:53` → 必须退 1（这条才测到规则②）。
- **工作量/风险**：脚本 120 行 + 台账 15 行 + 测试 90 行。**最可能翻车**：不先把 `check:plugin`/`check:dsh` 加进夜跑、不先补 `check:p0-list` 脚本就上线本脚本，第一天自己判自己红。

**修订（第 0 批落地，2026-11-18）**：已实现，门禁表按 `dev @28d651a1` 现实登记 **26 条**（push 12 / nightly 10 / manual 4），含 Vitest 各 project（`test`、`test:cli`、`test:bench`、`test:built`、`test:snapshot`、`test:e2e`、`test:coverage:run`、`check:coverage-summary`、`test:live`）。与设计表的三处差异：①`check:ui:e2e` 在 dev 实际是夜跑（`verify.yml` 的 probe job），按现实登记 nightly；②`check:dsh` **在任何 workflow 里都没跑过**，只能登记 manual 并在 `gate-manual.json` 写明这是既有缺口（本批不改，列第 2 批）；③`p0-list` 按契约做成 push informational（`gate.json` + `verify.yml` 的 `pnpm run check:p0-list`，`continue-on-error`），推门 P0 提醒由 `ci-coverage` 脚本的 `--remind`（`package.json` 已带）输出「19 条」。另外补了 `NUMA_GATE_DISABLE` 回退开关与一条「workflow 里注释掉的 run 行不算跑过」的回归用例。详见 [`verification/batch0/README.md`](verification/batch0/README.md)。

### Q4 Windows CI（`verify-windows.yml`）

- **目标与范围**：Windows 上至少一条腿能红，覆盖路径分隔符、进程树、`PATH`/`PATHEXT` 这类只在 Windows 成立的语义。**本项不做**：不在 Windows 跑界面 e2e（要真 Chromium 与显示器）、不跑 `check:plugin`/`check:dsh` 全量、不做 node 版本矩阵。
- **接口**：新增 `.github/workflows/verify-windows.yml`，不改任何现有入口；子集选择复用 `check-core.mjs:17` 的「点名几个探针」能力，只给它加一个 `--from-file`（一行一个文件名，替代 `$(cat)`，免得 Windows 上引号与空格把命令拆错——这是 Q4 对现有脚本的唯一改动）。**只用一个 job**：两个 job 会重复 install + build，Windows runner 2 倍计费下等于双倍钱。
- **数据结构/配置**（平台口径二选一，结论：**承认两个来源 + 首版打标**）：今天全仓探针文件头 **0 个** `@platform`（24 处 `@probe` 全是包名 `@probe/cfg` 这类）；`scripts/check-p0.mjs:67` 的 `platforms: ['win32']` 是 `check-p0` 自己的字段，**不是**契约 §2.5 那套元数据。所以：①Q4 落地第 0 步是给 6 条候选探针加 `// @platform win32`（`sandbox-win-token-test.mjs`、`sandbox-parity-test.mjs`、`sandbox-write-roots-test.mjs`、`path-symlink-test.mjs`、`persistent-shell-test.mjs`、`floor-shell-and-budget-test.mjs`）；②打标完成前 workflow 用 `--warn-empty`（0 条只告警），完成后切 `--fail-empty`（0 条退 2），否则上线第一天必红；③T1 台账同时读文件头与 `check-p0.mjs:67` 两处，「P0 那 16 条迁移到文件头」是后续动作，不阻塞本项。

```yaml
name: Verify Windows
on:
  push: { paths: ['src/core/**', 'src/packages/sandbox/**', 'src/packages/session-core/**', 'desktop/**'] }
  pull_request: { paths: ['src/core/**', 'src/packages/sandbox/**', 'src/packages/session-core/**', 'desktop/**'] }
  schedule: [{ cron: '30 18 * * *' }]   # 与 verify.yml 的 18:00 错开，别抢 runner
  workflow_dispatch:
jobs:
  win:
    runs-on: windows-latest
    timeout-minutes: 35
    steps:
      - uses: actions/checkout@v4
      - { uses: pnpm/action-setup@v4, with: { version: 10.15.0 } }
      - { uses: actions/setup-node@v4, with: { node-version: 22, cache: pnpm } }
      - run: pnpm install --frozen-lockfile --ignore-scripts
      - run: pnpm build
      - run: pnpm --dir desktop typecheck
      - run: node scripts/probe-platform.mjs --platform win32 --out .tmp/win.txt --warn-empty
      - run: node scripts/check-core.mjs --from-file .tmp/win.txt
```

- **流程**：单一 job 顺序跑（两个 job 会重复 install + build，2 倍计费的 Windows 上等于双倍钱）；`cache: pnpm` 复用 store（同 `verify.yml:47`）；`--ignore-scripts` 省掉 Electron 二进制下载（同 `verify.yml:84-87` 的理由）；超时 35 分钟（Windows 约为 Ubuntu 2 倍慢，按 2 倍给，独立 workflow 不占契约 §2.2 的夜跑 30 分钟预算）；前 2 周不阻塞，之后阻塞——**阻塞靠分支保护的 required check，只对 PR 生效，所以 `pull_request` 触发器是前提**。
- **边界与错误**：
  - 计费 → Windows runner 2 倍，用 `paths` 只在内核/沙箱/桌面改动时跑。
  - required check 与 paths 过滤打架 → 改了别的目录的 PR 等不到这条检查、GitHub 会一直挂 Expected；所以 required 要指到一个 `if: always()` 的汇总 job（`needs: win`，无条件成功除非 `win` 失败），不指 `win` 本身。
  - 沙箱类探针大概率红 → 受限令牌后端要给可写根设完整性标签，`docs/development.md:663-666` 记着「D 盘新建目录设不了，HOME 必须落 C 盘临时目录」。
  - `path-symlink-test.mjs` 要开发者模式或管理员 → 预期 `skipped` 并写原因，不记 `failed`。
  - CRLF / 产物依赖 / 计时 → Windows 腿不跑 `check:style`（`core.autocrlf=true` 会判混用行尾）；子集里若有读 `lib/ui/plugins/*` 的探针必须先 `pnpm -C ui-shell build`（本版 6 条都不读产物）；`cron` 与 `verify.yml:26-27` 错开 30 分钟；元数据读不到（文件改名/删除）→ 退 2。
- **兼容性与迁移**：先只上夜跑（不阻塞），连续两周无 flake 再开 `push`/`pull_request` 阻塞。`probe-platform.mjs` 同时被 Q4 与 T1 复用，口径只此一份（文件头），`check-p0` 那份是历史第二套，迁移计划见上。
- **自测**：`scripts/probe-platform-test.mjs`——三个假探针（`@platform win32` / `linux` / 无标注），断言 `--platform win32` 只列第一条；`--warn-empty` 在 0 条时退 0 且 stderr 有一行告警，`--fail-empty` 退 2；元数据写在第 30 行必须**不生效**（契约 §2.5 的「前 20 行」）。
- **验收**：`node scripts/probe-platform.mjs --platform win32 --list` 退出 0 且清单 ≥6 条；反向：只放 `@platform linux` 的探针跑 `--fail-empty` → 必须退 2。
- **工作量/风险**：workflow 24 行 + `probe-platform.mjs` 80 行 + 6 处头注释。**最可能翻车**：探针里 `file://` 拼接在 Windows 上被当成协议（`_check-runner.mjs:110-112` 已踩过「Windows 绝对路径被当成 `d:` 协议」）；第二是没打标就开 `--fail-empty`。

### Q5 安装器冒烟（`installer-smoke.mjs`）

- **目标与范围**：发版前在干净 Windows runner 上装一次、起一次、**断言首屏内容**、退出、留截图。**本项不做**：不做功能断言（归 `desktop/shots/_verify-*-packaged.mjs`）、不测卸载残留、不测 portable 绿色版（`src/core/update-check.ts:110-112` 明确不挑它）。
- **接口**：`node scripts/installer-smoke.mjs --installer <exe> --out artifacts/<runId>/installer-smoke`；退出 0 / 1（装失败、没起、首屏断言失败、截图过小）/ 2（参数错、文件不存在）。
- **数据结构/配置**：不新增配置文件，复用应用已有的自检钩子（**不改产品代码**）：

| 变量/参数 | 值 | 作用 | 出处 |
| --- | --- | --- | --- |
| `/S /D=<dir>` | 临时目录（C 盘） | NSIS 静默安装 | NSIS 手册（`oneClick:false` 见 `desktop/electron-builder.yml:34`） |
| 清空 `ELECTRON_RUN_AS_NODE` | — | 带着它会当纯 Node 退出、码 0、无输出 | `docs/development.md:719-722` |
| `DSC_DESKTOP_USER_DATA` | 临时目录 | 隔离 userData，避开单实例锁 | `desktop/electron/main/index.ts:1586-1589`（锁在 `:1591`） |
| `DSC_DESKTOP_SHOT` / `_SHOT_DELAY` | `<out>/main-window.png` / `8000` | 加载后截图并退出（看门狗 25 s，超时 `exit 1`） | `desktop/electron/main/index.ts:1405-1425` |
| `DSC_DESKTOP_SHOT_EVAL` | 见下 | 截图前在渲染层跑一段脚本，结果打到 stderr | `desktop/electron/main/index.ts:1428-1439` |

- **流程**：① 清场（`Stop-Process -Name Pneuma -Force`，防单实例锁静默退出）；② 静默安装到 `%TEMP%\numa-smoke-<runId>`（120 s）；③ 带全表变量与 `--no-sandbox --disable-gpu` 起 `Pneuma.exe`（90 s）；④ 等 stderr 里的 `预跑脚本完成` 行与 `main-window.png`；⑤ **首屏断言**——`DSC_DESKTOP_SHOT_EVAL` 返回 `{ brand: document.body.innerText.includes('Pneuma'), len: document.body.innerText.length }`，应用把 `[selfcheck] 预跑脚本完成：{...}` 打到 stderr（`index.ts:1436-1438`），脚本解析该行断言 `brand === true && len > 200`，**再**判 png 存在且 > 20 KB、退出码 0（5 s）——`png > 20 KB` 单独抓不住 `release.yml:124-128` 那次「缺壳产物回落旧渲染层」的事故（旧界面截图同样 > 20 KB）；⑥ `finally` 静默卸载（60 s，失败记 `cleanupFailed` 但不改结论）+ 删目录 + 写 `smoke.json`（`{phase, ok, ms, png, evalResult, exitCode}`）。
- **边界与错误**：
  - `/D` 必须**最后**出现且**不带引号**（NSIS 规矩），带引号会装进一个字面量名字的目录，后面全红还看不出原因。
  - `oneClick: false` + `allowToChangeInstallationDirectory: true`（`electron-builder.yml:34-35`）在 `/S` 下走默认路径；若弹 UAC 说明变成 perMachine，无人值守会挂，所以要断言默认 perUser。
  - 无交互桌面 → Electron 要会话；启动失败一律记 `failed` 并附 stderr，**不许降级成 `skipped` 蒙过去**（这是本条唯一的意义）。
  - 单实例锁 → 前一次没退干净新进程会静默退出（`index.ts:1591`），先清场再起。
  - 判据缺失 → stderr 里找不到 `预跑脚本完成` 行（EVAL 没跑/页面没加载）也记 **failed**，不许跳过；`capturePage` 卡住由应用内看门狗（`index.ts:1422-1425`）兜，外层仍要 90 s 强杀；GPU 缺失先 `--disable-gpu`、再 `--in-process-gpu`。
- **兼容性与迁移**：先在 `workflow_dispatch` 演练，连续 10 次成功后接进 `release.yml` 的 `desktop` job——位置在 `electron-builder --publish never`（`release.yml:142`）之后、`action-gh-release`（`:150`）之前，失败即停。
- **自测**：`scripts/installer-smoke-test.mjs`（纯 Node，不入 Electron）——假安装器五分支（建目录退 0 / 退 1 / 建 0 字节 png / 建 5 字节 png / 有 png 但 stderr 缺 `预跑脚本完成` 行）断言 0、1、1、1、1，且每支都执行了清理。
- **验收**：`node scripts/installer-smoke.mjs --installer desktop/dist/pneuma-setup-0.9.1.exe` 退出 0 且 `artifacts/<runId>/installer-smoke/main-window.png` 存在；反向两条：`--installer` 指向 1 KB 空 exe → 必须退 1；把包里的壳产物删掉重打包 → 必须退 1 且报「首屏 brand 缺失」（旧界面也不会通过）。
- **工作量/风险**：脚本 150 行 + 测试 90 行 + workflow 3 步，每个 release 多 2–3 分钟。**最可能翻车**：无头 runner 上 Electron 起不来或黑屏；其次是 `/D` 的引号陷阱。

### Q6 校验和（`SHA256SUMS.txt`）

- **目标与范围**：每个发布产物一行 SHA-256，随 Release 上传、一条命令可校验。**本项不做**代码签名（要证书与年费，列入拍板）和 GPG 签名。
- **接口**：`node scripts/sha256sums.mjs [--dir desktop/dist] [--out SHA256SUMS.txt] [--verify <file>]`；退出 0 / 1（校验不一致）/ 2（目录不存在、没有匹配产物）。
- **数据结构/配置**：GNU `sha256sum` 兼容格式，`<64 位小写 hex><两个空格><文件名>`，一行一个产物（例：`3f2a…c91  pneuma-setup-0.9.1.exe`），只对 `.exe` 求和（目录里以后会混 `latest.yml`），文件名从磁盘取、不手拼（`electron-builder.yml:36,38` 的 `artifactName` 一变它必须跟着变）。
- **流程**：`release.yml` 的 `desktop` job 里，在 `electron-builder --publish never`（`:142`）之后、生成正文（`:143-147`）之前加一步；`action-gh-release` 的 `files:`（`:152`）追加 `desktop/dist/SHA256SUMS.txt`。
- **边界与错误**：
  - 0 个匹配产物 → 2，不许写空文件（空文件会让人以为校验通过）。
  - 重名 → `setup`/`portable` 前缀不同不会撞，仍要断言名字唯一。
  - BOM → 不写 BOM，否则 `sha256sum -c` 认不出第一行。
  - GitHub 会重命名带空格的资产 → 文件名不许带空格（写进脚本注释）。
  - 目录混进 `latest.yml` → 只按 `.exe` 后缀过滤；`--verify` 缺文件 → 2。
- **兼容性与迁移**：一次性加上，不动现有资产命名，无需迁移。
- **自测**：`scripts/sha256sums-test.mjs`（临时目录两个假 exe）——生成 0；改一字节后 `--verify` 1 并点名；删一个文件 2；空目录 2。
- **验收**：`node scripts/sha256sums.mjs --verify SHA256SUMS.txt` 退出 0；反向：把 txt 里某行 hex 改一位 → 必须退 1 并打印「期望/实测」。
- **工作量/风险**：脚本 70 行 + 测试 50 行，风险几乎为零；唯一翻车点是把带空格的文件名引进来。

### Q7 更新与回滚【需拍板】

- **现状（含 D5 更正）**：已有半自动通道——「问 + 比 + 挑」在 `src/core/update-check.ts:26`（`releases/latest`）与 `:116`（`pickInstaller` 优先 `pneuma-setup-<version>.exe`），「下载 + 起安装器 + 退出」在 `desktop/electron/main/update.ts:189/229/232`，按钮只在 `status === 'available'` 时渲染（`src/packages/ui-layout/ui/update-button.tsx:89`；`:66`/`:117` 是 `native.invoke('checkUpdate'/'installUpdate')`）。缺四件：没有 draft 放量、拿到的 exe 没有校验、没有回滚流程、没有「这次发布对应哪些产物」的记录。
- **目标与范围**：让「谁在什么时候变成 latest」可控、可回退、可校验。**本项不做**灰度百分比、静默后台更新、差量下载；默认不引 electron-updater。
- **接口**：`node scripts/release-manifest.mjs [--dir desktop/dist] [--version <v>] [--verify <manifest>]`；退出 0 / 1（缺资产、sha256 不符）/ 2（目录不存在、版本与 `version-sites.json` 不一致）。客户端侧只加一个入口：**在 `desktop/electron/main/update.ts:189-232` 的「下载完、起安装器前」校验 manifest 里的 sha256**（下载与 `shell.openPath` 都在这一半，`update-check.ts` 只负责问与挑，不该在那里拦）。
- **两个方案（需拍板，推荐 B）**：A = 概要设计原案，`electron-builder.yml` 加 `publish: { provider: github, owner: waq05, repo: pneuma, releaseType: draft }`、`release.yml:142` 的 `--publish never` 改 `always`、`desktop/package.json` 加 `electron-updater`；收益是静默后台更新与差量下载，代价是新增运行时依赖、更新 UI 重做、Windows 静默更新强依赖代码签名。B = 复用现有通道，补 draft 发布 + 产物清单 + 客户端校验；代价约 90 行脚本 + 60 行文档 + 40 行客户端。**推荐 B**：三处代码已在产品里跑，换 electron-updater 等于重写这条链并加运行时依赖；numa 真正缺的不是「更自动」，是「发布可控 + 能回退 + 能校验」。
- **数据结构/配置**：新增 `scripts/release-manifest.mjs` 产出 `latest-manifest.json`（随 Release 上传，不进产品包）。`version`/`tag` 与 `scripts/version-sites.json`（Q9）同源；`assets[].sha256` 与 `SHA256SUMS.txt`（Q6）同源，不许各算一份；`rollbackOf` 回滚发布时填旧版本号，正常发布 `null`（它是回滚记录的唯一凭据）：
```json
{
  "version": "0.9.1",
  "tag": "v0.9.1",
  "publishedAt": "2026-11-18T02:30:45.123Z",
  "assets": [{ "name": "pneuma-setup-0.9.1.exe", "sha256": "3f2a…c91", "size": 104857600 }],
  "rollbackOf": null,
  "notes": "首个带校验和的版本"
}
```
- **流程**（B，发布五步）：① 推 `v*` tag → `verify`（版本对账由 Q9 的脚本接管 `release.yml:38-47`）；② 打包；③ 跑 Q5 冒烟；④ 生成 `SHA256SUMS.txt` 与 `latest-manifest.json`；⑤ API 建 **draft** Release 上传三个文件 → 人工 publish 且 `make_latest` 置真。**回滚三步**：① 用 API `PATCH {make_latest:"true"}` 把旧版本 Release 重新标成 latest（`releases/latest` 随之指回旧 tag，客户端下次检查拿到旧版）；② `CHANGELOG.md` 该版本标题后写「已回滚，原因见 `docs/release-runbook.md`」；③ 发补丁版。
- **为什么不做灰度百分比**：GitHub Releases 只有一个 `latest` 指针，改它要重传资产或改 Release 状态，两步之间没有原子性；更关键的是**没有判据**——numa 没有上报通道（`usage.jsonl` 只在本地，`src/core/http-debug.ts:15-29` 只认服务端 request-id，不采内部遥测），放到 10% 之后没有任何数据回答「该不该放大」，灰度就退化成「手动分两批发两个版本号」，成本高于收益。
- **边界与错误**：
  - 回滚对已升级用户无效（`update-check.ts` 只升不降）→ runbook 第一行必须写「已升级用户需手动装回」。
  - draft 与 prerelease 都不算 latest（GitHub 的 `releases/latest` 排除两者）→ 「先给少数人」只能靠 draft 阶段发人工链接。
  - 资产名必须叫 `pneuma-setup-<version>.exe`（`update-check.ts:116-126` 的排序规则），改模板会让客户端挑不到安装器、静默退回「打开发布页」。
  - `--publish never` 与手动上传的顺序不能反，否则两个 Release 抢 latest。
  - 离线用户检查失败必须静默（`update-check.ts` 已有 `error` 态）；manifest 里缺资产或校验不符时客户端**不下载**、只打开发布页。
- **兼容性与迁移**：manifest 先随 Release 上传但客户端不看（观察两版），再接客户端校验；`docs/release-runbook.md` 与脚本同批落地。
- **自测**：`scripts/release-manifest-test.mjs`——假 dist 目录生成 manifest，断言与 `SHA256SUMS.txt` 逐字对齐；缺一个资产 1；`rollbackOf` 填不存在的版本 1。
- **验收**：`node scripts/release-manifest.mjs --dir desktop/dist --version 0.9.1` 退出 0 且 `--verify` 与 `SHA256SUMS.txt` 一致；反向：改 manifest 里一位 sha256 → 必须退 1；另一个反向：把该版本标成 prerelease 后 `gh api repos/waq05/pneuma/releases/latest --jq .tag_name` 必须仍是旧 tag。
- **工作量/风险**：脚本 90 行 + 文档 60 行 + 客户端校验 40 行，含联调 2–3 周，**必须先有 Q5 与 Q6**。**最可能翻车**：回滚只改了 GitHub 状态而用户手里已装新版——这条没有机器保证，只能靠 runbook 说清。

### Q8 依赖安全（dependabot + 夜跑 audit）

- **目标与范围**：每周一次能看的依赖安全报告，只收安全更新。**本项不做**自动合 PR、常规版本升级 PR（35 个直接依赖的小版本噪音会淹掉真信号）、第三方 SCA 服务。
- **接口**：`.github/dependabot.yml` + `node scripts/audit.mjs [--json] [--baseline scripts/audit-baseline.json]`；退出 0（无新增高危）/ 1（新增 high/critical）/ 2（网络或 lockfile 读不到）。
- **数据结构/配置**：`open-pull-requests-limit: 0` 是 GitHub 上「只开 security updates」的实现方式（安全更新走独立通道，不受此限）；`directory: /` 因为四个子项目共用一个 pnpm lockfile（`docs/development.md:622-624`），分目录登记会重复报同一条。
```yaml
version: 2
updates:
  - package-ecosystem: npm
    directory: /
    schedule: { interval: weekly, day: monday, time: '03:00', timezone: Asia/Shanghai }
    open-pull-requests-limit: 0
  - package-ecosystem: github-actions
    directory: /
    schedule: { interval: weekly }
    open-pull-requests-limit: 0
```
- **流程**：挂夜跑 `audit` gate（见 Q3 的表），`informational` 四周。
- **边界与错误**：
  - `xlsx` 是从 `cdn.sheetjs.com` 装的 tarball（`package.json:79`），`pnpm audit` 查不到 → 登记为**已知盲区**写进脚本注释，不许假装覆盖。
  - 离线或无网络 → 退 2（工具错）；CI 上记 `failed` 但 `informational`，不挡合并。
  - 等级口径 → 只有 high/critical 判红，moderate/low 只记录，避免为低危反复改 lockfile。
  - Dependabot 的 security updates 依赖仓库开启 alerts → 没开就完全静默，runbook 要有一步「人工开启并截图」（这是嘱咐，没有机器保证）。
  - 子项目直接依赖挂在根 lockfile 上 → 漏扫时靠 `pnpm audit` 兜；`limit: 0` 之后仍天天来 PR，说明常规通道也开了，回查配置。
- **兼容性与迁移**：四周内没有新增 high 再转阻塞（只判新增，不会因漏洞库更新集体红）。`scripts/audit.mjs` 把 `pnpm audit --prod --json` 压成 `{high, critical, moderate, low, added[]}`，与 `scripts/audit-baseline.json` 比对，**只对新增的 high/critical 判红**——漏洞库每天变，对存量判红会让同一提交今天绿明天红。
- **自测**：`scripts/audit-test.mjs`——三份 fixture（无漏洞 / 一条 high / 一条 moderate）断言 0 / 1 / 0；坏 JSON 断言 2；基线已有同一条 high 时再喂一次必须 0。
- **验收**：`node scripts/audit.mjs --json | node -e "JSON.parse(require('fs').readFileSync(0,'utf8'))"` 退出 0；反向：fixture 塞一条新的 high → 必须退 1 并打印包名与 CVE。
- **工作量/风险**：yml 14 行 + 脚本 70 行 + 基线 1 行。**最可能翻车**：把「只判新增」写成「有存量就红」，第一周就会因一条两年前的间接依赖天天红。

### Q9 版本口径单一来源（`scripts/version-sites.json`）

- **目标与范围**：版本的「几处」只定义一次，脚本与文档都引它。**本项不做**改版本号本身、自动 bump、npm 发布逻辑（`release.yml:56-104` 原样保留）。**现状与真实处数**：`AGENTS.md:8` 写三处（根、`desktop`、git tag）；`release.yml:38-47` 实际查四处（多 `ui-shell`）；还有**隐性第五处**——`src/packages/*/package.json` 实测 **93 个**（`plugin-standard-check.mjs:281` 那句「86 个包」是陈旧注释）必须等于根，由 `scripts/plugin-standard-check.mjs:63,283-286` 强制（推齐用 `scripts/sync-versions.mjs --write`）。「三处」既错，也说不全。
- **接口**：`node scripts/version-check.mjs [--json] [--tag v0.9.1]`；退出 0 / 1（不一致）/ 2（文件缺失、tag 取不到、JSON 坏）。
- **数据结构/配置**：`tagPrefix` 是 tag 前缀（现在 `v`，脚本不许再硬编码 `#v`）；`tagSource` 取 `git`（本地 `git describe --tags --abbrev=0`）或 `arg`（CI 传 `--tag`）；给了 `glob` 就是「一组文件」，命中数 ≥1 才算通过：
```json
{
  "version": 1,
  "tagPrefix": "v",
  "tagSource": "git",
  "sites": [
    { "id": "root",     "path": "package.json",          "field": "version", "required": true },
    { "id": "desktop",  "path": "desktop/package.json",  "field": "version", "required": true },
    { "id": "ui-shell", "path": "ui-shell/package.json", "field": "version", "required": true, "note": "同时是插件 apiVersion，改它要同批改 19 个插件的 peer 区间（ui-shell/build-plugins.mjs）" },
    { "id": "packages", "glob": "src/packages/*/package.json", "field": "version", "note": "实测 93 个包，由 plugin-standard-check 第 1 项强制等于根" }
  ]
}
```
- **流程**：`release.yml` 的 `verify` job 把 `:38-47` 那段内联 shell 换成一行 `node scripts/version-check.mjs --tag "$GITHUB_REF_NAME"`。
- **兼容性与迁移**：与旧 shell 并存**一次发版**（两条都跑、结果必须一致），下次发版删 shell；`AGENTS.md:8` 与 `docs/development.md:757-761` 改口为「四处 + 93 个包，清单见 `scripts/version-sites.json`」，不在文档里重复列。
- **边界与错误**：
  - tag 不带 `v` → 两种写法都试（与 `update-check.ts:118` 同一套规矩）。
  - 本地无 tag → `git describe` 失败，退 2 并提示传 `--tag`。
  - `ui-shell` 版本变了但插件 peer 区间没变 → 本脚本只能报「请跑 `pnpm -C ui-shell run build:plugins`」，替它改区间是 `release.yml:50-54` 的活，别写第二份判据。
  - `glob` 展开为 0（目录不存在）→ 2，不许当「没有包要查」；实测 93 条，数量变化时要人工确认（`plugin-inventory-check --write` 是另一件事）。
  - `package.json` 严格 JSON → 带 BOM 或注释读失败退 2；预发布版本（`0.9.1-rc.1`）只做字符串相等，不做 semver 排序（免得 `rc.10 < rc.9`）。
- **自测**：`scripts/version-check-test.mjs`（临时目录造四处 + 93 个假包）——全一致 0；`desktop` 落后 1 且打印四处对照表；`--tag v0.9.0` 与 0.9.1 不符 1；缺 `ui-shell/package.json` 2；`glob` 空 2。
- **验收**：`node scripts/version-check.mjs --tag v0.9.1` 退出 0；反向：`desktop/package.json` 临时改 `0.9.0` → 必须退 1 并打印 `desktop 0.9.0 ≠ 0.9.1` 的四行表。
- **工作量/风险**：JSON 16 行 + 脚本 80 行 + 测试 60 行 + 两处文档改口。**最可能翻车**：只改 `AGENTS.md:8` 忘了 `docs/development.md:757-761`（或反之）——S3 的文档漂移检查会抓，所以与 S3 同批做；其次是照抄「86」这个陈旧数字。

**修订（第 0 批落地，2026-11-18）**：已实现。站点清单 4 组 / **96 个清单**（根 / desktop / ui-shell 三个文件 + `src/packages/*/package.json` 现读 93 个）。一个真实发现：本地最新 tag 是 `v0.8.1` 而版本已到 `0.9.1`，所以**无参运行会退 1**——脚本没有为凑绿放宽判据，验收用 `--tag v0.9.1`；CI 里必须显式传 `--tag`（checkout 默认浅克隆看不到 tag）。`release.yml` 已按「与旧内联 shell 并存一次发版」接线：新 step 与旧 step 同时跑、都绿才发。文档改口的真实行位是 `AGENTS.md:8`、`docs/development.md:427/433-435/634/811-812`（设计写的 `757-761` 在 dev 上已飘），`plugin-standard-check.mjs:281` 的「86 个包」仍是陈旧注释（不在本批范围，只记录）。详见 [`verification/batch0/README.md`](verification/batch0/README.md)。

### X2 门禁调度器（`gate-run.mjs`，只做 20%）

- **目标与范围**：按依赖序、有并发上限、有硬超时、失败即停、产出 `report.json` 的调度器。**明确不做**：DSH 那种 19 个聚合与 1762 行自举、探针级扇出（探针仍由 `check-core`/`check-ui` 内部串行，契约 §0.2 不许改判定语义）、增量选择（X1）、重试/缓存/sharding/跨机并行。
- **接口**：`node scripts/gate-run.mjs <stage|gate...|all> [--concurrency N] [--no-bail] [--json] [--out artifacts/<runId>]`；退出 0 / 1（有 gate 失败或超时）/ 2（`gate.json` 缺失、字段越界、有环、未知门禁名）。`all` = 三档并集（`push ∪ nightly ∪ manual`），不是第四种 stage。
- **数据结构/配置**：读契约 §2.2 的 `scripts/gate.json`（不另立格式），写契约 §2.3 的 `artifacts/<runId>/report.json`，`runId` 格式见 §2.1。`probes[]` 由本项从探针级报告聚合填入（含每条 `artifacts[]`）；没有探针的门禁填 `[]`。探针级文件由 T2/O5 写，门禁级这一份只由本项写，两者不重复写。`--concurrency` 默认 2（推门）/ 4（本地或 nightly）；`--no-bail` 默认关（失败即停 = 不再调度新就绪项、已在跑的跑完）；`informational` 与 `platforms` 只从 `gate.json` 读，命令行不许覆盖。

| 情况 | 结果 |
| --- | --- |
| `needs` 有一条 `failed`/`timeout` | 本条记 `skipped`，不执行 |
| 本条 `informational: true` 且失败 / `platforms` 不匹配 | 前者记 `failed` 但总 `ok` 不变；后者记 `skipped`、不算失败 |
| `NUMA_GATE_DISABLE` 命中本条（逗号分隔的 gate 名） | 记 `skipped` 并**打印一行**「已按 `NUMA_GATE_DISABLE` 跳过 x」，不许静默 |
| 未知 gate 名 / 该 stage 无可跑项 / 超时 | 前两者退 2 并打印可选项；超时记 `timeout`、杀进程树、不重试 |
- **流程**（六步）：① 生成 `runId`（UTC `YYYYMMDD-HHmmss` + 4 位十六进制），写进环境变量 `NUMA_RUN_ID` 传给所有子进程；② 读 `gate.json` 做字段白名单校验（`stage` 出现三个取值之外的值、出现契约外字段 → 2）；③ 建图并拓扑排序，**有环时打印完整环路**（`a → b → a`）并退 2；④ 就绪集合按 `stage` 优先（push 先于 nightly）再按名字稳定排序，占满并发槽；⑤ 每条 gate `spawn(cmd, { shell: true, cwd: root, env: {...process.env, NUMA_RUN_ID} })`，到点杀**进程树**记 `timeout`（不是 `failed`，契约 §2.3）；⑥ 汇总原子写 `report.json`（先 `.tmp` 再 rename），`aborted` 的 gate 也必须出现在数组里。
- **边界与错误**：
  - 有环 → 必须打印完整环路，只说「有环」等于没说；用例覆盖三元环。
  - Windows 进程树 → `child.kill()` 只杀父，现成反例就在 `_check-runner.mjs:122-124` 的超时分支（它只 `child.kill()`，`pnpm → node → 探针` 会留孤儿），所以这里必须 `taskkill /F /T /PID`，不能只写 POSIX 分支。
  - 命令形态 → `cmd` 只写 `pnpm run x` 或 `node scripts/x.mjs`（Windows 上 `cmd.exe /d /s /c` 会吃掉 `&&` 后的引号）；ENOENT/127 记 2 而不是 1（契约 §2.7）。
  - CI 被取消 → 原子写保证不留半份 JSON；artifacts 本地留最近 10 个 `runId`、CI 上传 7 天（契约 §2.4）；阶段二后 `gate.json` 里不许有 cmd 是 `pnpm run check:all` 的 gate。
  - 逃生阀不能变成默认 → `NUMA_GATE_DISABLE` 只影响单次运行、不写报告为 `passed`，`gate-run` 自己读一遍环境变量并打一行。
- **兼容性与迁移**：两阶段。**阶段一**只新增 `"gate:ci": "node scripts/gate-run.mjs push"`，`check:all` 原文（`package.json:40`）与 `docs/development.md:643` 都不动；**阶段二**（两周后）`check:all` 改 `node scripts/gate-run.mjs all`，旧串行链留成 `check:all:legacy` 一个版本供对照（Q3 规则①已豁免它）。任何一步翻车都能一条命令退回。
- **自测**：`scripts/gate-run-test.mjs`（fixture + 临时 `gate.json`，全用 `node -e` 当假 gate）七例：`a → b → c` 链断言执行顺序；`a.needs=[b], b.needs=[a]` 退 2 且 stderr 含 `a → b → a`；`setTimeout` 5000 ms 配 `timeoutMs: 300` → `status: "timeout"`；并发 2 跑两条各 400 ms 的假 gate，总耗时 < 串行的 60%；上游退 1 时下游记 `skipped`；`NUMA_GATE_DISABLE=a` 时 `a` 记 `skipped` 且 stdout 有一行说明；`report.json` 能 `JSON.parse` 且字段与契约 §2.3 逐字一致（`probes` 为 `[]`）。
- **验收**：`node scripts/gate-run.mjs push` 退出 0，`artifacts/<runId>/report.json` 里每个 gate 都有 `status`/`durationMs`；反向：`gate.json` 造环 → 2 并打印环路；某条 `timeoutMs` 改 `100` → 报告里 `status: "timeout"`（不是 `failed`）。
- **工作量/风险**：约 260 行（与概要设计一致）+ 测试 160 行。**最可能翻车**：Windows 进程树与 `shell: true` 的引号（决定「超时」是否真能停下）；第二：「失败即停」被误解成「立刻 kill 在跑的」，那会让报告里出现一堆无法解释的中断——所以本文定死「不再调度新项、在跑的跑完」。

## 2 落地顺序与总验收

四批：**第 0 批（本周）** Q2 `law-check`、Q3 `ci-coverage-check` + 门禁表 + 台账补 7 条 reason + 注册 `check:p0-list`、Q9 `version-sites.json`（出口是三条命令各退 0 且反向用例各红一次）；**第 1 批（2 周）** Q1 `lint`（先 `--changed`）、Q8 `dependabot` + `audit`（出口是推门加三步仍绿）；**第 2 批（3–4 周）** Q4 `verify-windows`（先打 `@platform` 标）、Q5 `installer-smoke`、Q6 `sha256sums`（出口是 Windows 腿红过一次、冒烟演练跑过 10 次）；**第 3 批（拍板后）** Q7 更新与回滚、X2 `gate-run`（出口是回滚演练走完三步、`gate-run` 有环即报错）。
**总验收（一条链，全部退出码 0 才算本册完成）**：
```
node scripts/law-check.mjs && node scripts/ci-coverage-check.mjs && node scripts/version-check.mjs --tag v0.9.1 \
 && pnpm run lint && node scripts/probe-platform.mjs --platform win32 --list \
 && node scripts/audit.mjs && node scripts/gate-run.mjs push
```
反向用例（缺一条等于没验）：`import 'react'` 进 `src/core/` 必须退 1；`package.json` 加 `check:zzz` 必须退 1；注释掉 `verify.yml:53` 必须退 1；`gate.json` 造环必须退 2；空安装器必须让冒烟退 1。**本册明确不做**：引 Prettier/Biome、灰度百分比、默认引 electron-updater（除非拍板选 A）、`loop.ts` 行数棘轮、探针级扇出与增量选择、改任何探针的判定语义（契约 §0.2）；README §5 那句失准属 README 的地盘，交办给改文档的那批，本册不动。
