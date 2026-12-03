# SPEC 工程分册（S1–S4）：让白名单、规格、文档、提示词各自有门禁

> 上位：[README.md](README.md)（共享契约）、[../improvement-design.md](../improvement-design.md) §4。
> 对象：`D:\dsc`，分支 `fix/sandbox-fold-injection`。本文只写设计，不含实现。
> 基线日期 2026-11-18。文中「实测」指本次用临时脚本在本机跑出来的数与路径，脚本未入库。

**术语**（首次出现解释一句）：**白名单**是一份允许界面调用的方法名清单，写在源码里、编译期核对，清单外的名字运行期会被拒；**门禁**是一条能被 CI 或本地命令机械执行、失败就退非零的检查；**台账**是一张人工维护的表，把「约束 → 检查脚本 → 测试文件」的对应关系钉死。

## 0 本册继承的共享契约（不重复定义，只列用到的那几条）

| 契约 | 取值 | 本册怎么用 |
| --- | --- | --- |
| 退出码（README §2.7） | 0 通过 / 1 断言失败 / 2 工具坏 | 四个检查全部照此，2 与 1 必须分开 |
| 门禁登记（§2.2）+ 统一开关（05 §6） | `gate.json` 的 `stage` 取 `push`/`nightly`/`manual`；`NUMA_GATE_DISABLE` 命中即跳过 | S1、S3 进 `push`；S2 跟随 S1；S4 跟随 S3。**关掉时必须打印一行并在 `report.json` 记 `skipped`，不许静默** |
| 文档同批（§6.5） | 新门禁要改 `docs/development.md` 验证面 | S1、S3 转正那一批必须同批改 |

## 0.1 先更正概要/任务书的五处事实（不改事实无法写设计）

| 概要/任务书的说法 | 实测 | 证据 |
| --- | --- | --- |
| S1 扫 `ui-shell/**` 与 `desktop/**` | 界面代码不在 `ui-shell/` 里：`ui-shell/src/` 只有 2 个文件（`plugin-api.ts`、`slot-contract.typecheck.tsx`），0 处 `invoke` | `ui-shell/packages.json:2-10` 的 9 条映射里，7 条指向 `../src/packages/ui-*/ui/index.ts`，另两条是 `:2` `./src/plugin-api.ts` 与 `:4` `../src/packages/ui-core/index.ts`（无 `ui/`）——界面代码在 `src/` 下 |
| `desktop/src/**` 是桌面源码目录 | 不存在；桌面源码在 `desktop/electron/{main,preload}/` | `Test-Path desktop\src` = False；`scripts/style-check.mjs:40` 仍把它列进 `SCAN_DIRS`，靠 `:55` 的 `existsSync` 静默跳过 |
| `INVOKABLE_METHODS` 定义在 `src/contract/runtime.ts:468` | 定义在 `src/core/host-methods.ts:25`；`runtime.ts:468` 只是注释里提了一句 | `host-methods.ts:25-128`（`as const satisfies`），`:131` `UnlistedInvokable`，`:142` 集合 |
| 扫 `invoke('...')` / `call('...')` 两种形态 | 全仓没有 `call('...')`；真实形态是 `.invoke('...')` 且接收者分三种（见 S1 扫描规则） | `desktop/electron/preload/index.ts:20`（IPC）、`src/packages/ui-runtime/ui/host-channel.ts:333`（宿主）、`src/packages/ui-primitives/ui/native.ts:81`（原生桥） |
| 任务书说 `AGENTS.md` 全文 50 行 | 70 行、2302 字符（50 是**非空行**数；概要 `improvement-design.md:250` 写的「70 行含空行」本身没错，错在任务书） | `Get-Content` 实测 |

另有一处不是冲突而是现状记录：`docs/development.md:388` 说白名单在 `src/packages/host-stdio/index.ts`，实际那里 `:37` 只 import 判据函数 `isInvokableMethod`。这条进 S3 的术语表。

## 1 S1 接口白名单只定义不校验

**现状**：白名单本体的强制已经很强——`src/core/host-methods.ts:25-128` 用 `satisfies` 逐条核对名字，`:131` 反向查漏；`:145` 的 `isInvokableMethod` 在运行期把线上来的字符串收窄；`src/packages/host-stdio/index.ts:227-228` 对清单外的方法直接回「协议不允许调用的方法」。缺口在**消费侧**：`src/packages/ui-runtime/ui/host-channel.ts:333` 发 `POST /api/invoke`、`desktop/electron/main/index.ts:845` 转发 IPC，两处都把方法名当字符串传下去，没有任何脚本检查界面层写的名字是否在白名单里。`scripts/` 里没有一条规则扫界面调用点（`scripts/connection-test-test.mjs:45` 只是断言某个名字在清单里，不扫调用点）。侧证：`src/core/ui-methods.ts:6` 的注释写「那份 61 个方法」，实测已是 84 条——连源码注释都在漂。

### S1 接口白名单只定义不校验

- **目标与范围**：一句话目标是「界面层（含桌面壳）每次调宿主方法，方法名必须在白名单里，清单外的名字 CI 就红」。本项**不做**实参校验（`src/core/ui-methods.ts:312` 的 `UI_ARG_SPECS` 与 `:476` 的校验已在运行期管），**不做**宿主实现是否存在的校验（`host-methods.ts:131` 已管），**不接管** Q2 的主程序与参数解析。

- **接口**：

  | 命令 | 用途 | 退出码 |
  | --- | --- | --- |
  | `node scripts/law-check.mjs --rule whitelist` | 契约路径：Q2 主程序加载本规则 | 0/1/2 |
  | `node scripts/law-check.mjs --rule whitelist --json` | 机器读 | 0/1/2 |
  | `node scripts/law/rules/whitelist.mjs` | 降级路径：Q2 主程序未定稿时本规则独立跑全套 | 0/1/2 |
  | `node scripts/law/rules/whitelist.mjs --strict-dynamic` | 未登记的动态调用点也判红（默认不判） | 0/1/2 |

  `--json` 输出：`{version:1, rule:'whitelist', ok, violations:[], dynamic:[], stats:{scannedFiles, literalCalls, hostCalls, whitelisted, outside, dynamic}}`。被主程序聚合进 `report.json` 时，本条规则对应一个 probe 项，映射为 `{file:'law/whitelist', status, exitCode, durationMs, artifacts: [], summary}`：`file` 用固定的 `law/whitelist` 而不是磁盘上的探针文件名（它是规则不是探针，所以 `artifacts` 恒为空数组），字段名与 README §2.3 对齐。

- **数据结构**：

  规则注册对象（Q2 拥有，S1 只实现它）：

  | 字段 | 类型 | 必填 | 含义 |
  | --- | --- | --- | --- |
  | `id` | string | 是 | `whitelist`，与 `--rule` 取值一致 |
  | `title` | string | 是 | 一句话标题，人类输出当小标题 |
  | `run` | `(ctx) => Promise<RuleResult>` | 是 | 唯一执行入口，主程序只调它 |
  | `needs` | string[] | 否 | 依赖的其他规则 id；本规则为空 |

  `ctx`（主程序传入，规则只读）：`{root, list(pattern), read(rel), argv}`。`list` 已排除 `node_modules`/`lib`/`dist`/`out`；`read` 失败抛错，由主程序转成退出码 2。

  `RuleResult = {violations, dynamic, stats}`。违规条目（`violations[]`）形状：

  | 字段 | 类型 | 含义 |
  | --- | --- | --- |
  | `file` | string | 相对仓库根，统一正斜杠 |
  | `line` / `column` | number | 1 起；`column` 指向 `.invoke` 的那个点 |
  | `kind` | `'outside' \| 'unknown-receiver' \| 'unregistered-dynamic'` | 违规类别 |
  | `method` | string | 调用里那个名字 |
  | `message` | string | 人话，例如「`notify` 不在宿主白名单里，它属于原生桥，请改用 `native.invoke`」 |

  动态条目（`dynamic[]`）形状：`{file, line, receiver, expression, registered}`，只列不判红。

- **扫描规则**：
  - 范围（按 §0.1 更正）：`src/packages/ui-*/ui/**`（真实界面代码）+ `desktop/electron/**`（主进程与 preload）+ `ui-shell/src/**`（壳自己的源码）。只扫 `.ts/.tsx/.mts`，跳过 `.test.`、`.d.ts`、`node_modules`、`lib`、`dist`、`out`。实测范围内 191 个文件。
  - 匹配：行级正则必须**同时认两种形态**——`.invoke(` 与带类型参数的 `.invoke<…>(`。只认前者会漏掉 102 处泛型调用里的 94 条字面量（这是漏报，不是口径差），实测 191 个文件里两种形态合计 189 条字面量。取第一个实参；实参是 `'x'`/`"x"` 字面量才进入判定，模板字符串含 `${}` 归「动态」。跨行时向后最多看 3 行拼段再匹配，行号报 `.invoke` 所在行。
  - **接收者三分**（本规则的全部难点）：
    1. `ipcRenderer.invoke('dsc:*')` —— Electron 的 IPC 通道名，不是宿主方法，跳过；前缀不是 `dsc:` 才判 `unknown-receiver`。
    2. `native.invoke(...)` / `getHostNative().invoke(...)` —— 原生桥，对 `NATIVE_OPS`（`src/core/native-bridge.ts:74`，实测 35 条）。
    3. 其余（`channel.invoke` / `plugin.invoke` / `protocol.invoke`）—— 宿主方法，对 `INVOKABLE_METHODS`（`src/core/host-methods.ts:25`，实测 84 条）。
  - 白名单来源必须 `read('src/core/host-methods.ts')` 再用正则抠 `'name'`，**不许 `import`**：import 走的是 `lib/` 编译产物，没 build 就跑不起来（违反 README §6.3）。抠名字的正则必须带锚点：只认**行首两空格缩进、以 `'名字',` 结尾**的行（`:26-127` 的形态）。不带锚点会连 `:16` 的 `type LocalOnlyMethod = 'subscribe' | 'getSnapshot' | 'exit' | 'dispose'` 一起抠进来——那四个是本地方法，混进白名单会让本该判红的调用被放过。
  - 三类结果分开报：白名单内（只计数）、白名单外（判红）、动态（只列）。动态点登记在 `scripts/law/allow-dynamic.json`，分 `host` 与 `native` 两段，条目 `{file, line, receiver, reason}`；默认只列不判红，`--strict-dynamic` 时未登记的点判红。实测现有 5 个动态点，全是转发层（4 处走宿主方法、1 处走原生桥）：`src/packages/ui-sessions/ui/ui.tsx:303`、`src/packages/ui-settings/ui/presets.tsx:78`、`src/packages/ui-team/ui/ui.tsx:423`、`desktop/electron/main/index.ts:845`（以上按 `INVOKABLE_METHODS` 判不了），`src/packages/ui-settings/ui/models.tsx:418`（`native.invoke(op)`，按 `NATIVE_OPS` 判不了）。两条白名单都要各自维护动态清单。

- **边界与错误**：
  1. **动态方法名**：`channel.invoke(method, args)` 判不了，默认不判红以免把转发层当违规；但要求登记，行号漂了只提示不判红（否则每次改转发层都要改 JSON）。
  2. **跨包 re-export**：界面 import 的是包名 `@pneuma/runtime/core/host-methods.js`（`src/packages/host-stdio/index.ts:37` 就这么写），脚本不解析 import 图，只认 `src/core/host-methods.ts` 这一份源码。清单将来若搬家，读不到就必须退 2，不许静默放过。
  3. **注释里的假阳性**：`// await channel.invoke('x')` 这种示例会被行正则命中。处理是先剥注释再匹配；但字符串里含 `//`（URL）不能误剥，所以剥注释只在「行首到第一个引号之前」那段做。
  4. **Windows 路径**：仓库在 `D:\dsc`，`path.join` 产反斜杠，报告统一转正斜杠；NTFS 大小写不敏感，比较前两边都 `resolve`。
  5. **文件读不了**（EACCES / EBUSY / 被编辑器锁）：退 2 并在 stderr 点名文件，不许当 0 条违规混过去。
  6. **非常规接收者与别名**：`(getChannel() as X).invoke('y')` 这类先括号后调用判不出接收者，记 `unknown-receiver` 判红，要求改成朴素写法；`const c = channel; c.invoke('x')` 这类别名会漏判，属已知天花板，写进风险不写进「支持」。

- **兼容性与迁移**：实测存量是干净的——原型扫描 191 个文件、**189 条**字面量调用（`.invoke(` 95 条 + `.invoke<…>(` 94 条），扣掉 17 条 `dsc:` IPC 后 **172 条**走两张白名单，全部命中，**0 条真违规**；那 17 条是 `ipcRenderer.invoke('dsc:*')`（`desktop/electron/preload/index.ts:20-177`），按接收者排除；另有 5 条动态。计数字段就此钉死：`literalCalls` 含 IPC（189），`hostCalls` 只算走白名单的（172），两者恒差 17。因此 S1 可以直接上闸，不需要基线冻结。仍留两道保险：`scripts/law/baseline-whitelist.json`（空数组起步，只允许缩减）；代码豁免注释 `// law-check:ignore: <理由>`，理由为空或缺理由的豁免本身判红。迁移期：先以 `informational: true` 进 `gate.json` 跑一周（只报不红），再转正，转正同批改 `docs/development.md` 验证面。

- **自测**（`scripts/whitelist-test.mjs`，fixture 放 `scripts/law/fixtures/`）：刻意放在 `scripts/` 第一层——`scripts/_check-runner.mjs:97` 的 `discover()` 就是 `readdirSync(join(root,'scripts'))`、**不递归**，放 `scripts/law/` 下的 `-test.mjs` 永远收不到，等于自己造一个孤儿；fixture 不在第一层，不会被误当探针。
  1. 白名单内的 `channel.invoke('submit')` 不产生 `violations`。
  2. `channel.invoke('not.exist')` 产生 1 条 `kind:'outside'`，且 `line` 精确。
  3. `native.invoke('openPath')`（在 `NATIVE_OPS`、不在 `INVOKABLE_METHODS`）不判红；`native.invoke('submit')` 判红。
  4. `ipcRenderer.invoke('dsc:get-cwd')` 跳过；`ipcRenderer.invoke('weird')` 判 `unknown-receiver`。
  5. 注释掉的 `// channel.invoke('nope')` 不判红；用模板字符串传名字的调用（`invoke` 后面跟反引号字符串）进 `dynamic` 且 `ok:true`。
  6. 对本仓真实源码跑，`violations.length === 0`（这条是回归：谁在界面里写了清单外的名字，它先红），且 `stats.literalCalls` 落在 `170–200`、`hostCalls === literalCalls - 17`（区间只作冒烟，精确口径靠这条等式）。

- **验收**：正 `node scripts/law-check.mjs --rule whitelist` 退出 0。反 1（必须在真源码里造错）：在 `src/packages/ui-composer/ui/ui.tsx:438` 旁加一句 `channel.invoke('notExist')` → 退出 1 并点名 `ui-composer/ui/ui.tsx:<行>`，删掉后回落 0。反 2：把 `src/core/host-methods.ts` 临时改名 → 退出 2（工具坏），不是 1。反 3：`--json` 能被 `JSON.parse`，`stats.literalCalls` 落在 170–200 且 `hostCalls === literalCalls - 17`。

- **工作量/风险**：约 110 行规则 + 60 行自测 + 20 行登记表。风险一：正则路线对 TSX 有天花板，接收者判定靠上下文文本，别名转发会漏，估漏报个位数百分比；缓解是 `--strict-dynamic` 加「新增转发层必须登记」。风险二：Q2 若决定引入 AST（仓库已有 `typescript ^5.9.0` 这条 devDependency，不新增依赖），本规则只需换「匹配层」，`run()` 的输入输出不变。

### S1 与 Q2 的接口边界（两个分册都碰 `law-check.mjs`，必须钉死）

- **Q2 拥有**：主程序 `scripts/law-check.mjs`（参数解析、`--rule`/`--registry`/`--json`、规则加载与聚合、退出码归一、人类可读输出）、目录约定 `scripts/law/rules/*.mjs`、铁律第 1 条与第 3 条两条规则。
- **S1 拥有**：`scripts/law/rules/whitelist.mjs` 一个文件、它的 fixture 与自测、`allow-dynamic.json`。**S1 不另起主脚本。**
- **冻结的接口**：`export default {id, title, run(ctx)}`，`run` 返回 `{violations, dynamic, stats}`，字段名与上表一字不差。任一侧要改字段，先改 README §2 并同批改两个分册。
- **Q2 未定稿时的降级**：`whitelist.mjs` 自带 `main()`，`node scripts/law/rules/whitelist.mjs` 直接跑全套并给同样的退出码；主程序到位后这一行成为兼容入口，不删。
- **顺序与任务书相反，理由如下**：任务书给的 fallback 是 `node scripts/law-check.mjs --rule whitelist`，但 Q2 的主程序不存在时这条命令必然报「找不到文件」，当不了 fallback。所以本册把两条路径的定位对调：`--rule whitelist` 是**契约路径**（Q2 落地后成立），直接跑模块是**过渡路径**（Q2 未落地时成立）；两条命令的输出与退出码完全一致，Q2 落地那天调用方不用改。

## 2 S2 规格台账

**现状**：`docs/spec-registry.md` 不存在（`Test-Path` 为 False）。现有约束散在正文里，彼此没有索引：三条铁律在 `AGENTS.md:6`，加方法的四步在 `docs/development.md:384-390`，编译期兜底在 `src/core/host-methods.ts:131`。结果是一条约束改了没人知道哪些测试该跟着改，测试删了也没人知道哪条约束失去保护。

### S2 规格到代码到测试没有对应台账

- **目标与范围**：给 10 条关键约束建一张「约束 → 检查脚本 → 测试文件」的登记表，表里引用的路径不存在就红。本项**不做**全量覆盖（ZCode 那种 229 条），**不做**覆盖率统计，**不自动**从代码抽约束。

- **接口**：`node scripts/law-check.mjs --registry [--json]`，实现落在 **`scripts/law/rules/registry.mjs`**（结论：走规则模块，不另起脚本）。理由：`--registry` 与 `--rule` 共用一套文件枚举、`--json` 外壳与退出码归一；而它扫的是一张 markdown 表、不打源码，`run(ctx)` 的形状照样装得下（`ctx.list('docs/*.md')` + `ctx.read`），不需要为它破例出第二种入口。退出码**按「结构错 vs 内容错」分开**：0 全部引用存在且状态合法；**1** 有断引用、重复 ID 或不在三枚举内的状态；**2** 表文件读不到或表头缺列/列名不认识（工具读不懂输入，属环境问题）。自测① 的「表头缺一列」因此归 2，与本节一致。

- **数据结构**：`docs/spec-registry.md` 一张固定列名的表（列序可变，校验器按列名取列）：

  | 列 | 必填 | 取值 |
  | --- | --- | --- |
  | 约束 ID | 是 | `R1/R2/R3`（铁律）、`W1/W2`（白名单）、`I1`–`I5`（不变量），全局唯一 |
  | 一句话 | 是 | ≤60 字，写「什么必须成立」 |
  | 检查脚本 | 是 | 命令或脚本相对路径；`manual` 可写 `—` |
  | 测试文件 | 是 | 探针相对路径；`manual`/`planned` 可写 `—` |
  | 状态 | 是 | `enforced` / `manual` / `planned` 三选一 |

  首批 10 条（不多不少）：

  | ID | 约束 | 检查脚本 | 测试文件 | 状态 |
  | --- | --- | --- | --- | --- |
  | R1 | `src/core/**` 不 import ink / electron / react | `scripts/law-check.mjs --rule core-imports` | `scripts/core-imports-test.mjs` | planned |
  | R2 | 界面只调 `INVOKABLE_METHODS` 里的方法 | `scripts/law/rules/whitelist.mjs` | `scripts/whitelist-test.mjs` | planned |
  | R3 | `session-core/loop.ts` 只允许同目录改动 | `scripts/law-check.mjs --rule loop-freeze` | `scripts/loop-freeze-test.mjs` | planned |
  | W1 | 白名单加方法必须三处同改 | `pnpm run typecheck` | `scripts/connection-test-test.mjs` | enforced |
  | W2 | 界面通道是子集，排除项逐条有理由 | `pnpm run typecheck` | `scripts/remote-host-test.mjs` | enforced |
  | I1 | 探针判定只看退出码 | — | `scripts/_check-runner.mjs`（自证） | manual |
  | I2 | `report.json` 的 status 五个枚举值不许增 | — | `scripts/gate-run-test.mjs` | planned |
  | I3 | 新探针必须被某个门禁发现（无孤儿） | `node scripts/check-core.mjs --list` | `scripts/probe-inventory-test.mjs` | planned |
  | I4 | `check:p0` 不并入 `check:all` | — | `scripts/check-p0.mjs`（清单自证） | manual |
  | I5 | 版本四方对账（根 / desktop / ui-shell / tag） | `node scripts/version-check.mjs` | `scripts/version-test.mjs` | planned |

- **扫描规则**：校验器扫的是表本身——定位第一个含「约束 ID」表头的 markdown 表、按行解析、ID 去重、逐行查引用。`检查脚本` 列认**三种写法**：①`node <路径> [参数]`；②`pnpm run <键>` / `pnpm --dir <子目录> <键>`，取 `package.json` 对应 `scripts` 键（子目录取该子包的）；③**裸路径**——以 `scripts/`、`desktop/`、`bin/` 开头，后面的 `--rule x` 之类参数照剥，剥完查文件存在。第③种是必须的：R1/R2/R3 三行都写成裸路径，只认前两种等于这三行根本不校验，「表里引用的路径不存在就红」当场落空。`测试文件` 列按相对路径查存在。`manual`/`planned` 行的 `—` 不算断引用；**`planned` 行只校验路径形状、不校验存在**（计划中的脚本还没建，R1/R3 就是这种），`enforced`/`manual` 行必须存在。

- **边界与错误**：①表格被正文拆成两段；②单元格里带反引号（`scripts/x.mjs`）；③路径带行号后缀 `:45`，剥掉再查；④`pnpm run` 引用了一个只存在于 workspace 子包的脚本键（`pnpm --dir desktop`），这类必须写全 `pnpm --dir desktop typecheck`；⑤`planned` 行的计划路径允许不存在，但状态一定得是 `planned`；把 `planned` 改成 `enforced` 的那一次必须让路径真实存在；⑥ID 大小写与全角字符；⑦表头列序被打乱——校验器按表头名字取列，不按位置。

- **兼容性与迁移**：先只登记 10 条，状态诚实写 `planned`。每落地一条把状态改 `enforced` 并把测试列填实。这张表本身是 markdown，落在 S3 的扫描范围内，两册互相咬合：表里写错的路径会被两个脚本各报一次，这是有意的重复。

- **自测**（断言 3 条；探针也放 `scripts/` 第一层，同理不能进子目录）：①表头缺一列 → 退 2（结构问题，与接口口径一致）；②两行同 ID → 退 1；③`enforced` 行引用了不存在的脚本 → 退 1 并点名行号。

- **验收**：正 `node scripts/law-check.mjs --registry` 退出 0；反 1 把某行测试路径改成 `scripts/nope-test.mjs` → 1 且点名行号；反 2 状态写 `done`（不在三枚举内）→ 1。

- **工作量/风险**：约 70 行 + 人工填 10 行。风险是台账腐烂（改了脚本没人改表），缓解是把表放进 `docs-check.mjs` 的范围，并且 `enforced` 行必填测试文件——填不出来就说明这条其实没被强制。

## 3 S3 文档漂移

**现状**：`docs/` 下 108 篇 markdown（**统计时刻 2026-11-18 11:25**，含本轮设计新增文件；`docs/archive/` 占 50 篇。概要的 101 与审查的 107 是两个更早时刻的口径，本册只认这一行）。检查面**不是零，但缺了一半**：根 `README.md` 已有探针——`scripts/readme-test.mjs:76-77` 断言「README 里每个相对链接都存在」，`:176-177` 断言「正文里点名的路径都在磁盘上」；缺的是 `docs/` 一侧，全仓没有任何脚本扫 `docs/**`。`scripts/style-check.mjs:40` 的 `SCAN_DIRS` 也不含 `docs`，注释写「markdown 的行尾两空格是硬换行」。已实证三处漂移：①`docs/development.md:15-17` 三条链接指向 `testing-101.md`/`testing-design.md`/`testing-detailed-design.md`，三个文件都不存在；②`docs/development.md:195` 写 `src/packages/ui-renderer/ui/cordis-host.ts`，实际在 `src/packages/ui-boot/ui/cordis-host.ts`；③`AGENTS.md:40` 自己写着「文档 `docs/**` 没门禁，自己校对」。原型扫描（范围见下）实测：18 篇、683 条严格口径的仓库路径、59 条不存在、76 条相对链接、13 条断。

### S3 文档漂移没有检查

- **目标与范围**：文档里引用的仓库路径不存在、相对链接断、写了作废术语，检查就红。本项**不做**行号校验（`#L206` 只查文件在不在）、**不做**锚点校验、**不做**外部 URL 可达性（要联网，违反零依赖）。

- **接口**：`node scripts/docs-check.mjs [--json] [--rule code-path|link|term|agents-budget]`。退出码 0 通过 / 1 有违规 / 2 读不到文档或规则名不认识。S4 复用本脚本，所以 `--rule` 是可叠加的。**分工（避免同一处报两次）**：根 `README.md` 归 `scripts/readme-test.mjs`（`check:core` 已自动收），`docs-check` 的范围**不含**根 `README.md`；两侧只共享 `AGENTS.md` 与 `docs/**`。若将来要合并，先把 `readme-test.mjs:76-77` 那条相对链接断言（`:77` 的 `check`）删掉再谈，图片那条在 `:79-80`。

- **数据结构**：三条规则用与 S1 相同的注册对象形状 `{id, title, run(ctx)}`，各返回 `{violations}`；`violations[]` 为 `{file, line, rule, value, reason}`。豁免注释三种：`<!-- docs-check:ignore: 理由 -->`（行级，作用到本行或下一行）、`<!-- docs-check:ignore-file: 理由 -->`（文件级，必须在前 5 行，只给「整篇都是外来内容」的极少数文件用）、`<!-- docs-check:external: <路径前缀> -->`（**行级或前缀级，不按文件整篇关**：写在某一行就只豁免那一行；写在前 5 行时必须带前缀参数，之后只豁免该前缀开头的值，例如 `docs-check:external: src/app/`）。术语表住 `scripts/docs-check-terms.json`，字段 `{term, replacedBy, since}`。

- **扫描规则**：
  - 范围：`docs/**/*.md` + `AGENTS.md`（根 `README.md` 不在这里，归 `scripts/readme-test.mjs`，见接口）。
  - **不扫**，逐条给理由：`docs/archive/**`（50 篇历史评审与实测快照，写的是当时的分支与当时的路径，改了就是改历史）；`docs/development-log.md`（17422 行流水账，1227 处路径引用里 338 条已不存在，全是「当时对、现在过期」）；`docs/research/**`（对比研究，引的是 codex / ZCode / DSH 别的仓库的 `src/core/engine.ts` 这类路径，本仓不可能有）；`docs/code-review/**`（与 archive 同性质的历史评审快照）。
  - 规则 1 `code-path`：反引号里形如 `<顶层目录>/...` 的值，剥掉 `#锚点` 与 `:行号` 后必须存在。跳过占位符与通配（含 `<`、`>`、`*`、`{`、`}`、`$`、逗号行号、空格），实测这类占「不存在 97 条」里的 38 条。
  - 规则 2 `link`：`[文字](目标)`，跳过 `http(s)://`、`#锚点`、`mailto:`，其余以文档所在目录为基准 `resolve` 后必须存在。
  - 规则 3 `term`：作废术语命中即报。首批 5 条都有实证：`子智能体团队`→`队友`（`docs/development-log.md:699` 记着更名只做了一半）；`旧渲染层`→`插件化界面壳`；`docs/006|007 系列号`（上游 DSH 文档号，本仓没有）；`testing-101/testing-design/testing-detailed-design`（三份都不存在）；`host-stdio 的 INVOKABLE_METHODS`→`core/host-methods.ts`（`docs/development.md:388` 就是这么写错的）。
  - 存量处理：`scripts/docs-check-baseline.json` 冻结，格式 `{rule, file, value, reason}`；命中基线的计入 `stats.baselined` 不判红；校验器拒绝新增基线条目（只许缩减）。

- **边界与错误**：①围栏代码块（``` 与 ~~~）里的路径是示例，默认整段跳过；②`<id>`、`src/packages/<包>/` 这类占位；③glob `src/**`；④行号后缀 `:91-98` 与 `:148+`；⑤中文文件名与 URL 编码 `%20`；⑥反斜杠写法 `src\core\foo.ts`（文档里真有，先归一再比）；⑦目录与文件同形（`src/core/lsp/` 是个已迁移的目录，报「目录不存在」而不是「文件不存在」）；⑧`docs/**` 里指向仓外的相对链接（`../src/...`）必须按文档目录解析，不能按仓库根解析——`docs/bugs.md` 那 10 条断链正是漏了 `../`。

- **兼容性与迁移**：分两批。第一批只上规则 1 与规则 2 且带基线，`informational: true`（只报不红）跑一周；第二批把基线清到 0 后转判红，再上规则 3。首批冻结：`code-path` 实测 59 条不存在，其中约 40 条引的是上游 DSH 仓库的路径（`src/app/runtime.ts`、`docs/006-deployment.md` 这类本仓根本没有的目录），用**前缀级** `docs-check:external: src/app/`、`docs-check:external: docs/00` 按行或按前缀豁免（不整篇关，那几篇新写的漂移照样能进来）；剩 19 条冻结进基线（如 `docs/superagent-design.md:1381`、`docs/font-settings-plan.md:121,144,259`、`docs/plugin-model.md:221`）；`link` 13 条，其中 10 条在 `docs/bugs.md`（少一个 `../`，属可直接修的），3 条是 `development.md:15-17` 的 testing 三连（属「文档本身要重写」，不进基线，本批直接删掉那三行）。基线文件进 `docs-check.mjs` 的豁免扫描，避免自指误报。

- **自测**（`scripts/docs-check-test.mjs`，断言 4 条）：①不存在的路径 → 1 条；②断链 → 1 条；③`docs-check:ignore` 生效 → 0 条；④围栏代码块里的路径不报。

- **验收**：正 `node scripts/docs-check.mjs` 退出 0；反 1 在 `docs/development.md` 里写一个不存在的路径（如 `src/core/foo.ts`）→ 1 并点名行；反 2 把任意一条链接改成 `../nope.md` → 1；反 3 写一个作废术语 → 1（**只在第二批验收**，规则 3 属第二批，第一批拿它验会假红）。

- **工作量/风险**：约 140 行 + 术语表 5 行 + 基线 30 行。风险是误报会让人学会加豁免注释而不是改文档；缓解是基线只减不增，且每月看一次 `stats.baselined` 的占比，超过 5% 就说明规则写歪了。

**修订（第 0 批落地，2026-11-18）**：第一批已实现，实测基线 `dev @28d651a1`。扫描范围内 **29 篇**（28 篇 `docs/` + 根 `AGENTS.md`；含本批新增的 `docs/gates-playbook.md`，共检查 **1056 处**），存量处置账：43 条前缀级 `external` 豁免（4 篇）、38 条直接修（含 `docs/bugs.md` 10 条断链、`docs/testing-detailed-design.md` 6 行目标层错配）、34 处冻结进基线（31 条，最终命中 34 处、0 违规）。设计写的「108 篇 / 59 条 / 19 条冻结」是旧基线；设计说的「testing 三连不存在」在 dev 上文件已存在，那三行没删。实现补了三条判据：①基线文件加 `maxEntries`，条目只许缩减（超上限退 1、缺字段退 2）；②链接支持 `[x](path "title")` 按 path 解析；③豁免注释先剥行内代码，反引号里的示例不再误豁免。`docs-check` 在 `gate.json` 里是 push + `informational`，workflow 用 `continue-on-error`，转阻塞条件写在步骤注释里。已知偏差：`--rule` 暂不支持叠加（S4 复用前补）、裸检出未装依赖时 `desktop/node_modules` 引用会假红（第 2 批补跳过）。详见 [`verification/batch0/README.md`](verification/batch0/README.md)。

## 4 S4 AGENTS 预算

**现状**：`AGENTS.md` 全文 2302 字符、70 行、九节、31 条规则行（`Get-Content` 与逐节统计实测）。它自己在 `:66` 写了「全文 ≤2000 字」、`:67` 写了「规则配门禁，没门禁会变成摆设」——两句都是嘱咐，没有执行者。各节字符数：§1 543、§5 403、§3 280、§8 240、§4 218、§6 174、§9 166、§7 142、§2 119。`docs/development.md:634-644` 的全量命令清单与 `AGENTS.md:7` 那一行内容重叠。

### S4 AGENTS.md 没有预算，规则会无限膨胀

- **目标与范围**：`AGENTS.md` 不超过 2000 字符，且每条规则末尾标了它靠哪条门禁强制，标注里的脚本不存在就红。本项**不做**改写规则语义（那是人的决定），**不检查** `docs/` 下其他提示词文件的预算（`docs/plugin-development.md` 等留给后续）。

- **接口**：`node scripts/docs-check.mjs --rule agents-budget [--json]`。退出码 0 通过 / 1 超预算或标注不合法 / 2 读不到 `AGENTS.md`。挂在 `docs-check.mjs` 而不新开脚本，是因为它本来就要读根 `AGENTS.md`（S3 的范围包含它），省一次文件枚举与一套退出码归一。

- **数据结构**：预算常量集中一处 `{maxChars: 2000, maxLineChars: 300, maxSectionChars: 600}`（放 `scripts/docs-check.mjs` 顶部，遵守 README §0.6「口径唯一」）。标注语法 `[门禁: <脚本路径或 pnpm run 脚本名>]` 或 `[嘱咐]`，一条规则行最多一个标注，且必须是行尾最后一个方括号。产出 `violations[]` 形状同 S3，另加 `stats:{chars, lines, rules, marked, unmarked}`。

- **扫描规则**：字符口径 = 按 Unicode 码点计数（中文算 1 个字符，不按字节），不计 `\r`，与 `:66` 的「字」对齐。逐行用 `^\s*(-|\d+\.)\s` 找规则行（实测 31 条），每条必须带标注。`[门禁: scripts/x.mjs]` 查文件存在；`[门禁: pnpm run check:core]` 查 `package.json` 的 `scripts` 有该键；`[嘱咐]` 不查。单行超 300 字符、单节超 600 字符单独报，防「把一长串塞进一行」。

- **边界与错误**：①用围栏写的示例代码块（sh 围栏）里的 `[门禁: ...]` 不算，那是示例；②同一行两个标注判红；③标注写在行中间判「不是行尾」；④`[门禁: 无]` 这种空标注判红；⑤CRLF 行尾的 `\r` 不计入字符；⑥文件被改名成 `AGENTS.MD`（NTFS 不敏感、Linux 敏感）时按仓库根实际列目录取，取不到退 2；⑦标题行不计入规则行但计入字符总数。

- **兼容性与迁移**：分两步。第一步只加「字符上限 2000」+「每条规则必须有标注」，上限取 2000 而不是一次压到 1500，因为压缩会丢信息。当前超 302 字符，按「先搬家再压缩」处置：

  | 节 | 现字符 | 处理 | 省 |
  | --- | --- | --- | --- |
  | §5 验证面 | 403 | 整节搬去 `docs/development.md` 的「验证面」（命令清单已在 `:634-644`），`AGENTS.md` 留一行 40 字指针 | ~363 |
  | §1 命令那行 | 125 | 与上面重复，删掉，靠指针找 | ~125 |
  | §6 会话与派活 | 174 | 搬去新建的子树文件 `docs/agent-playbook.md`，留一行指针 | ~140 |

  只搬 §5 即得 2302−363 = 1939 < 2000，达标；三处都搬是 1674，留 326 字符余量给后续新增。第二步（另一批）把 31 条规则逐条标 `[门禁:]` 或 `[嘱咐]`——标不出来的说明这条本来就不该留在 `AGENTS.md`。

- **自测**（`scripts/docs-check-test.mjs` 追加 3 条断言）：①超 1 字符 → 1 条 `agents-budget` 违规；②规则行无标注 → 1 条；③`[门禁: scripts/nope.mjs]` → 1 条。

- **验收**：正 `node scripts/docs-check.mjs --rule agents-budget` 退出 0（压缩完成后）；反 1 临时把上限改成 **1600**（压缩后是 1674，改 1900 不会红，这是个假用例）→ 必须 1；反 2 在任一规则行尾加 `[门禁: scripts/nope.mjs]` → 1；反 3 删掉某条规则的标注 → 1。

- **工作量/风险**：约 60 行 + 一次人工压缩（约 1 小时）。风险一：压缩丢信息，§5 搬走后 agent 可能不再知道验证面——指针必须写具体（「验证面见 `docs/development.md` §8」而不是「见文档」）。风险二：标注变成形式主义，31 条全写 `[嘱咐]` 就白做了——所以验收要抽查「`[嘱咐]` 占比 ≤ 50%」。

## 5 四块之间的依赖与排期

S3 无依赖，进第一批（README §4 已点名）；S1 依赖 Q2 的主程序，无则走降级路径，与 Q2 同批进第一批；S4 依赖 S3 的 `docs-check.mjs`，排第二批；S2 要引用 S1 与 S3 两边的脚本，排第三批。四块都能独立验收。

## 6 本册不做的事（划界，防止被扩权）

不改任何源码、不写实现脚本、不动其他三册（01/02/04）；不做实参校验、锚点校验、外部链接可达性、全量约束登记；不把 `law-check.mjs` 的主程序写进本册——那是 Q2 的产物，本册只写它的规则接口与降级路径。
