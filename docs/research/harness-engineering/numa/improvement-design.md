# numa 能力缺口与改进概要设计

> 对象：`D:\dsc`（Pneuma / numa，分支 `fix/sandbox-fold-injection` @ `8baaf5d9`，683 个 TS 文件、2 个 workflow）。
> 定位：本文是**概要设计**——回答「缺什么、为什么缺、补成什么样、怎么验收、先做哪个」，不写逐行实现。详细方案见 [`improvements.md`](improvements.md)，现状盘点见 [`00-baseline.md`](00-baseline.md)。
> 证据口径：所有「现状」都来自本次实读的源码，标 `文件:行号`；标「统计」的是用 `git ls-files`/`Select-String` 数出来的。未运行任何构建或测试。

## 0 一页结论

numa 的测试骨架是对的：探针放进 `scripts/`、以 `-test.mjs` 结尾就自动进门禁，判定只看退出码（`scripts/_check-runner.mjs:95-100`）。问题不在「没有测试」，在**三个系统性缺口**：

1. **有些检查没人跑**：三条 `*-check.mjs` 没有任何门禁引用；`check:plugin`/`check:dsh`/`check:remote`/`check:p0` 从未上过 CI（`package.json:34-39`、`.github/workflows/verify.yml:96-122`），连 `check:all` 里都没有 `check:p0`。
2. **有些约束不可判定**：三层铁律第 1 条只写在 `docs/development.md:45-46`，`scripts/` 零检查器；界面只能调白名单（实际定义在 `src/core/host-methods.ts:25`，`src/contract/runtime.ts:468` 只是注释提到）但没有脚本校验；`AGENTS.md` 的规矩全靠嘱咐。
3. **有些动作不可逆**：桌面端已有自研的就地更新（`src/core/update-check.ts` + `desktop/electron/main/update.ts`），但没有安装器完整性校验、没有回滚、没有放量控制；发布没有安装器冒烟、没有签名与校验和。

横切一条：**证据不成数据**。日志是 JSONL、会话是 JSONL、usage/audit 也是 JSONL，但没有内部 trace id（`src/core/http-debug.ts:24` 明确不认 `x-trace-id`），也没有把失败产物变成机读契约，所以排障与「AI 辅助分析」都只能靠人读。

**本文共登记 30 个缺口**：P0 3 个（改动小、当天可验）、P1 14 个、P2 13 个。P0 见 §4。

## 1 目标架构

```
                  ┌──────────────── 证据层（统一产物）────────────────┐
   探针层  ──────▶ │ report.json / 失败包 / 指标快照 / run-id 索引     │
   （测试与基准）   └───────────────────────┬─────────────────────────┘
                                           │
   门禁层（规范与 CI）◀────────────────────┘
        │  本地钩子（快）/ 推门（必过）/ 夜跑（全量）
        ▼
   规格层（约束与台账）── 架构铁律 / 接口白名单 / 文档-代码一致 / BUG 台账
        │
        ▼
   观测层（诊断）── traceId 关联 / 会话查询 / 指标汇总 / 诊断包
        │
        ▼
   发布层（不可逆动作）── 冒烟 / 签名 / 更新通道 / 回滚
```

四个中心物件，所有缺口都挂在它们上：

| 物件 | 解决什么 | 现在有什么 | 缺什么 |
| --- | --- | --- | --- |
| **gate 调度器** | 谁能跑、跑多久、失败怎么汇总 | `check:all` 是一条串行 `&&` 链（`package.json:40`） | 依赖图、并发、超时预算、失败即停 |
| **report 契约** | 失败能不能被机器读 | 探针只往 stdout 打文本（`_check-runner.mjs:157-160`） | 统一的 `report.json`（用例/耗时/错误码/产物路径） |
| **traceId** | 一次请求能否跨进程串起来 | 只有服务端 `request-id` 用于对账（`http-debug.ts:15-29`） | 内部链路号（runId/turnId/toolCallId） |
| **release manifest** | 发布能否验证与回退 | 版本四方对账（`release.yml:38-47`） | 产物校验和、签名、更新通道、回滚清单 |

设计原则三条：

1. **复用现有探针，不推倒**。208 条 `*-test.mjs`、假 LLM、`/doctor`、JSONL 日志都是资产，改造方式是「加一层」而不是「换一套」。
2. **每项都能一条命令验**。验收必须是命令 + 退出码，不能是「人工确认」。
3. **不引入外包服务**。没有 Sentry、没有 Statsig、没有独占 runner，全部本地或 GitHub Actions 内完成。

## 2 维度 1：测试与关键能力基准

### T1 探针孤儿：没人跑的探针要能变红 [P0]

- **现状**：自动发现只认 `*-test.mjs`（208 条）与 `ui-*-e2e.mjs`（7 条），`*-check.mjs` 不进发现，只在 `scripts/check-p0.mjs:47-68` 手挂 16 条。实测 `scripts/` 共 280 个 `.mjs`，扣掉被发现的 215 条与 P0 的 16 条，剩 49 个；其中 `runtime-package-check.mjs`、`settings-sections-check.mjs`、`ui-switch-check.mjs` 没有任何门禁引用（`settings-sections-check.mjs` 只被手跑的 `desktop/shots/_battery.mjs:9` 与 3 份 docs 提到）。
- **为什么是缺口**：探针存在但没人执行，等于不存在；而且它会给人「这块有覆盖」的错觉，比没有更危险。
- **目标**：`scripts/` 下每个 `.mjs` 必须落进四类之一（被自动发现 / 在 P0 清单 / 下划线开头共用件 / `probe-manual.json` 登记并写理由），否则失败。
- **概要方案**：新增 `probe-inventory-check.mjs`，纯读文件、秒级，进 `check:all` 与推门 CI；输出「未归类清单」而不是只报第一个。
- **验收**：建一个空的 `scripts/zz-orphan-check.mjs`，必须非零退出并点名它；删掉后退出 0。
- **依赖/成本**：无依赖，约 80 行。**这是最便宜的一项，也最能立刻暴露问题。**

### T2 探针串行且无预算：208 条跑不进推门 [P1]

- **现状**：`runSequential()` 严格串行，单条上限 300 秒（`scripts/_check-runner.mjs:145-167`），夜跑档自述约 8 分钟（`verify.yml:97`）。没有并发池、没有重试、没有「哪条慢」的统计。
- **为什么是缺口**：串行 + 5 分钟上限意味着一条挂死会吞掉整个窗口；没有耗时数据就无法决定「哪些能进推门」。ZCode 之所以敢把工程测试压成单 worker，是因为它有 169 条显式清单和依赖图增量选择（`zcode/01` §2.2）；numa 是全量串行，两者处境不同。
- **目标**：能回答「每条探针耗时多少、哪些可以并行、推门跑哪 20 条」。
- **概要方案**：`_check-runner` 增加并发池（默认 4，`--concurrency` 可调）与 per-probe 耗时持久化（`scripts/.probe-timings.json`）；重试只对「超时」不重试「断言失败」；输出 Top-10 慢探针。
- **验收**：`node scripts/check-core.mjs --report` 产出 JSON，含每条 `ms`；连续两次运行总耗时差 <30%。
- **依赖/成本**：约 120 行；风险是并发会打穿共享临时目录，需要每条探针独立 HOME（numa 已有临时 HOME 惯例）。

### T3 假 LLM 只能「正常回」，故障靠各探针自己伪造 [P1]

- **现状**：`_fake-llm.mjs` 按对话进度决定回什么（没调过工具就发工具调用，调过就慢速吐正文，默认延迟 8000ms），没有故障注入接口（`scripts/_fake-llm.mjs:142-178`）；超时、报错由各探针自己拼 stream。
- **为什么是缺口**：异常场景无法穷举，也无法统一断言「断流后会话还能不能继续」。ZCode 的假 provider 有 7 种判决、DSH 的 mock 有 24 种具名故障——差距不在数量，在「故障是可编程输入」这件事。
- **目标**：故障变成参数，探针里写「第 2 次请求挂死」即可。
- **概要方案**：给假 LLM 加 `--fault` 剧本（JSON：`{at:2, mode:"hang"|"cut"|"status"|"stream_error"|"delay", ...}`），保留现有默认行为；剧本文件进 `scripts/fixtures/faults/`。
- **验收**：新增 `fault-inject-test.mjs`，断言「cut 模式下会话收到流错误但下一次请求正常」。
- **依赖/成本**：约 150 行；风险是现有探针假设「假 LLM 永远成功」，需要逐条跑一遍确认不回归。

### T4 异常与边界没有矩阵，只有「一条事故一条探针」 [P2]

- **现状**：`sandbox-win-token-test.mjs` 被 5 个 commit 反复加（`27b1b160`、`66e71e49`、`b4ec8ebf`、`d1dc5534`、`5bbc4d59`），说明覆盖是事故驱动的；没有任何地方登记「六件套工具 × 正常/拒绝/超时/打断」哪些格子有探针。
- **为什么是缺口**：事故驱动必然漏，漏的那格只在线上出现。
- **目标**：24 格（6 个内置工具 × 4 类路径）每格写明探针文件名或 `gap:理由`。
- **概要方案**：在 T1 的脚本里加 `CAPABILITY_MATRIX` 常量与 `--matrix` 输出；只验「写了文件名的探针存在」，`gap` 不判红。
- **验收**：`node scripts/probe-inventory-check.mjs --matrix` 打印 24 行；把某格文件名改错必须非零。
- **依赖/成本**：多 40 行；**收益是可见性，不是门禁**，别当覆盖率指标用。

### T5 性能零基线：三个手跑工具都进不了 CI [P1]

- **现状**：`desktop/shots/_perf-stream.mjs:24` 把根目录写死 `D:/dsc`、`:12` 明说「改前改后各跑一次人工比」；`load-bench.mjs:14` 读 `USERPROFILE/.dsc/sessions`（用户真实数据，CI 上没有）；`throughput-test.mjs` 是口径测试，不是压测。仓库里没有 `bench`/`p95` 相关脚本（统计）。
- **为什么是缺口**：性能退化只能靠手感；而 numa 的关键路径（会话加载、历史回放、上下文折叠、首字）恰恰是长会话体验的命门。
- **目标**：一条纯 Node 命令出 p50 数字，先只出数、不判红。
- **概要方案**：`scripts/perf-bench.mjs`，合成会话（固定 300 轮 + 1 次工具调用），量 `Session.load` + `replayHistory` + `foldSessionUsage`，每次 5 轮取中位数、预热一轮丢弃；`--write` 写 `docs/baseline/perf.json`（存 `ms`/`machine`/`measuredAt`），`--check` 与基线比，容差先取 ×1.5。挂夜跑，不进推门。
- **验收**：`--write` 退出 0 并生成基线；把容差临时改 ×0.1 跑 `--check` 必须非零并打印「哪条超了、实测多少、预算多少」。
- **依赖/成本**：约 200 行，夜跑加 30–60 秒；**风险是 flake**，所以第一批不判红（DSH 之所以能判红，是因为它有独占 runner，`dsh/01` §5）。

### T6 BUG 台账与用例没有机械关联，且缺类别字段 [P1]

- **现状**：`docs/bugs.md:3-4` 规定「只增不删、修好补验收命令」，`:98` 的验收是自由文本；11 条里 3 条不是产品缺陷而是探针/文档口径漂移（`BUG-0009`/`0010`/`0011`）。
- **为什么是缺口**：台账无法回答「这条 bug 现在还有没有回归覆盖」；「产品坏了」和「检查过期了」混在一锅，会稀释优先级。
- **目标**：台账从作文变成数据——四件机器能判的事。
- **概要方案**：`scripts/bugs-check.mjs`：①每条必须有 `**验收**` 行；②行内引用的 `scripts/*.mjs`、`desktop/shots/*.mjs` 路径必须存在；③索引表编号集合等于正文小节集合；④必须有 `**类别**`（产品缺陷/探针漂移/文档口径），无默认值。**不**判断「探针真的覆盖了该 bug」，那条写进脚本注释说明边界。
- **验收**：跑一次退出 0；把 `bugs.md:98` 的命令改成不存在的文件名，必须非零并指出行号。
- **依赖/成本**：约 100 行；风险是格式漂移（有人写「验收：」不带星号），脚本要接受两种写法。

### T7 没有覆盖率度量 [P2]

- **现状**：`devDependencies` 里没有 c8/nyc/istanbul（统计，23 个依赖全量核对），仓库无覆盖率配置。
- **为什么是缺口**：不知道「核心文件有没有探针」，只能靠印象；但直接上 DSH 的 perFile 100% 会逼出一堆 exclusions，成本大于收益。
- **目标**：先有「核心 20 个文件的探针覆盖清单」，再谈百分比。
- **概要方案**：用 Node 内置 `--experimental-test-coverage`（不引入新依赖）对 `check-core` 跑一次，产出 `coverage/summary.json` 只进夜跑、只告警不阻塞。
- **验收**：夜跑产出 `coverage/summary.json`，含每个文件的行覆盖；连续两周无异常后再考虑设阈值。
- **依赖/成本**：约 60 行；风险是探针大量 spawn 子进程，覆盖率只统计到 runner 自身，需要标注口径。

### T8 没有「发给模型的请求」快照 [P2]

- **现状**：全仓只有 2 个文件用快照（`scripts/session-replay-test.mjs:13`、`src/packages/log/tests/log.test.mjs:18`），工具是 `_testkit.mjs:307-324` 的整串比对。但已有更硬的替代品：`src/core/request-invariant.ts:88` 的 `snapshotMessages()` 与 `:176` 的 `checkReconstructable()`，`scripts/context-pipeline-test.mjs:36` 已在验证「四层投影跑两遍逐字节同结果」。
- **为什么是缺口**：缺的是「整份请求长什么样」的定格，而不是覆盖面；上下文链路改动（微压缩、图片卸载、env 快照）目前只能靠 5 条独立探针间接保证。
- **目标**：一条固定场景的请求快照，改动即 diff。
- **概要方案**：`context-snapshot-test.mjs`，场景固定为「用户说一句 → 假模型调 bash → 再回正文」，把 `snapshotMessages()` 输出存 `scripts/context-snapshot.snapshot.json`；**不**做扫描式多场景。更新必须人工（`_testkit.mjs:312` 的 `UPDATE_SNAPSHOTS` 不自动生效）。
- **验收**：跑通后改 `src/packages/microcompact/microcompact.ts:21` 一个字符，重跑必须非零并 diff 出那一行。
- **依赖/成本**：约 60 行 + 1 份快照；风险是「一键刷新」掩盖回归，所以脚本只提示不自动更新。

### T9 CI 不跑任何真机/e2e [P1]

- **现状**：`verify.yml` 四个 job 全部 `runs-on: ubuntu-latest`（`:38/57/75/100`），探针只跑 `check:core` 与 `check:ui`；`check:ui:e2e`（要真 Chromium）从未在 CI 出现。
- **为什么是缺口**：桌面端与 Windows 是 numa 的主战场（`src/packages/sandbox/win/`、PowerShell 自动化），但 CI 里没有一条 Windows 腿；界面 e2e 只在本地手动跑。
- **目标**：Windows 上至少跑 typecheck + 一组冒烟探针；界面 e2e 进夜跑。
- **概要方案**：新增 `verify-windows.yml`（`windows-latest`，`pnpm build` + `check:core` 的一个子集 + `desktop typecheck`）；`check:ui:e2e` 挂夜跑，失败不阻塞合并但开 issue 提醒。
- **验收**：故意让一个 Windows 专属探针失败，Windows job 必须红；夜跑 e2e 失败时必须能在 artifacts 里拿到截图。
- **依赖/成本**：CI 分钟数上升（Windows runner 按 2 倍计费），需要先量一次耗时。

## 3 维度 2：规范、质量检查与 CI/CD

### Q1 没有 lint，只有四条排版硬规则 [P1]

- **现状**：`devDependencies` 23 个里零 eslint/biome/prettier/oxlint（统计）；`scripts/style-check.mjs:7,11,17-20,22` 只钉四条：行首制表符、行尾空白、文件头 BOM、混用 CRLF/LF，并明确写「整仓跑一次 Prettier 会重排七成文件，所以只管这四条」。
- **为什么是缺口**：类型检查（`tsconfig.json` 的 `strict: true`）挡不住未使用变量、误用 `any`、浮空 Promise、重复分支这类问题；ZCode 的 lint 也窄（只有 `max-lines` 800 + 2 条 Hooks 规则），但它至少有一个可扩展的规则引擎。
- **目标**：有一个能加规则的工具，且不因格式化产生大 diff。
- **概要方案**：引入 oxlint（Rust 实现、零配置可跑、只读不格式化），先只开 `correctness` 类规则；格式化仍交给现有四条硬规则，不引入 Prettier。规则从「零告警」起步，存量用 `overrides` 按文件降级并写理由（ZCode 的做法）。
- **验收**：`pnpm run lint` 退出 0；故意写一个未使用变量必须非零；`git diff --stat` 确认没重排文件。
- **依赖/成本**：一个新 devDependency；风险是首次扫描会有存量告警，需要一天清理或用 overrides 冻结。

### Q2 三层铁律第 1 条没有检查器 [P0]

- **现状**：`docs/development.md:45-46` 写「`src/core/` 不出现 ink / electron / react」，但 `scripts/` 里没有任何脚本检查它（本次 grep 零命中）。第 2 条（界面只调 `host-stdio` 白名单）有白名单定义（`src/core/host-methods.ts:25`，`src/contract/runtime.ts:468` 只是注释），但同样没有校验脚本；第 3 条「新功能挂 cordis 扩展点，不改 `session-core/loop.ts`」也无检查。
- **为什么是缺口**：铁律是 numa 最重要的架构约束，但它只活在文档里。一次误 import 就能让内核依赖 UI 框架，而 CI 不会红。
- **目标**：三条铁律各有一条可执行的检查。
- **概要方案**：`scripts/law-check.mjs`：①扫 `src/core/**` 的 import 说明符，命中 `ink`/`electron`/`react` 即失败；②扫 `src/packages/**` 与 `desktop/electron/**` 对 `src/core/**` 的直接 import，不在 `INVOKABLE_METHODS` 白名单内的失败；③`src/packages/session-core/loop.ts`（实际路径，`src/core/session-core/loop.ts` 不存在）只允许被同目录文件修改（用 `git diff --name-only` 判）。
- **验收**：在 `src/core/` 里临时加 `import 'react'`，`node scripts/law-check.mjs` 必须非零并点名文件行号。
- **依赖/成本**：约 120 行，纯静态扫描；进推门 CI，秒级。

### Q3 CI 覆盖不全：一半门禁从没上过流水线 [P0]

- **现状**：`package.json:34-39` 定义了 `check:plugin`（8 个脚本）、`check:dsh`（7 个）、`check:remote`、`check:p0`；`verify.yml` 只跑 `check:style`、`check:core`、`check:ui`（`:52-53`、`:116-122`）。`check:all`（`:40`）串了 style/plugin/ui/dsh/core/remote，**但没有 `check:p0`**。
- **为什么是缺口**：`check:plugin` 是 19 个插件的装配与清单校验，`check:dsh` 是 DSH 兼容层，`check:remote` 是远程链路——这三块是产品主路径，却只在有人手动想起来时跑。
- **目标**：所有已存在的聚合检查都有明确的执行位置（推门/夜跑/发布前），不允许「定义了但没人跑」。
- **概要方案**：先做一张「门禁 × 执行位置」表并写进 `docs/development.md`；把 `check:p0` 加进 `check:all`；`check:plugin`/`check:dsh` 进夜跑，`check:remote` 因依赖外部环境进「发布前手动 + 夜跑 best-effort」；推门只放 style + typecheck + `check:p0`。
- **验收**：`node scripts/ci-coverage-check.mjs` 校验「`package.json` 里每个 `check:*` 都能在执行位置表里找到归属」，找不到即失败。
- **依赖/成本**：约 80 行 + 一次耗时测量；必须先量 `check:plugin`/`check:dsh` 在 CI 上跑多久，否则夜跑会超时。

### Q4 没有 Windows CI [P1]

- **现状**：见 T9 的证据；四个 job 全 ubuntu。
- **为什么是缺口**：Windows 专属代码（`src/packages/sandbox/win/backend.ts`、`desktop/shots/*.mjs` 里的 PowerShell）在 ubuntu 上只能靠类型检查兜底，路径分隔符、进程树、编码问题都测不到。
- **目标**：Windows 上至少有一条腿能红。
- **概要方案**：与 T9 合并为一个 `verify-windows.yml`，跑 `pnpm build` + `check:core` 的 Windows 子集（用探针文件名过滤，避免全量）+ `desktop typecheck`。
- **验收**：故意改坏一个 Windows 路径拼接，Windows job 必须红。
- **依赖/成本**：Windows runner 计费 2 倍，先量再定。

### Q5 发布没有安装器冒烟 [P1]

- **现状**：`release.yml:131-142` 只做「构建 → electron-builder 打包 → 上传」，没有「装一遍、启动、截图、退出」的环节；`:148` 之后直接发 GitHub Release。
- **为什么是缺口**：numa 历史上出过「包里没有壳产物，app 静默回落旧渲染层」的事故（`release.yml:124-128` 的注释自己记着）；同类问题只能靠发完之后人工装一遍发现。
- **目标**：发布前在一个干净的 Windows runner 上装一次、启动一次、断言主窗口出现。
- **概要方案**：在 `release.yml` 的 desktop job 里加一步：用 `nsis` 静默安装到临时目录 → 启动 → 等 `--smoke` 参数退出（或等窗口标题出现）→ 截图存 artifacts。失败即停，不进入上传。
- **验收**：把 `dist` 里的安装器替换成一个空包，冒烟步骤必须失败。
- **依赖/成本**：约 100 行脚本 + 每个 release 多 2–3 分钟；风险是 Electron 在无头 Windows runner 上启动不稳，需要 `--no-sandbox` 或虚拟显示。

### Q6 没有签名与校验和 [P1]

- **现状**：`desktop/electron-builder.yml` 没有 `win.signingHashAlgorithms`/证书配置，也没有生成 SHA-256 的步骤；Release 只上传安装器。
- **为什么是缺口**：用户下载后无法验证完整性；Windows SmartScreen 会对未签名安装器告警。
- **目标**：每个产物有校验和，最好有签名。
- **概要方案**：先生成 `SHA256SUMS.txt` 并随 Release 上传（零成本、当天可做）；签名需要证书，列入拍板项。
- **验收**：下载安装器后 `certutil -hashfile` 与 `SHA256SUMS.txt` 一致；脚本能自动校验。
- **依赖/成本**：校验和约 20 行；签名需要买证书（年费 + 流程），先不做。

### Q7 更新通道已有，缺的是校验、回滚与放量 [P1，需拍板]

- **现状**：numa **已经有一套自研的就地更新**，只是没用 `electron-updater`：检查走 `src/core/update-check.ts:26`（GitHub Releases API），比较走 `compareVersions`（`:36-52`），桌面主进程负责排期、下载、起安装程序（`desktop/electron/main/update.ts:1-27` 写明「自己排期、自己下载、自己起安装程序」，状态机 `idle/checking/latest/available/error` 在 `:36-51`）。`electron-builder.yml` 没有 `publish` 段、`desktop/package.json` 没有 `electron-updater`（均实测）——这两条只说明它没走标准通道，不说明没有更新能力。
- **为什么是缺口**：现有通道能「问版本、下安装器、起安装程序」，但**没有完整性校验**（下载的安装器不比对哈希/签名，`Q6` 也还没做）、**没有回滚**（发出去的坏版本只能等下一版）、**没有放量控制**（所有人同一时刻看到新版，GitHub Release 一发布就全量可见）。
- **目标**：在不换掉现有通道的前提下，补三件事：安装前校验、坏版本可回退、发布可按比例观察。
- **概要方案**：①`update-check.ts` 的资产列表增加 `sha256`（随 Release 上传 `SHA256SUMS.txt`，见 Q6），下载完成后校验，不匹配就删文件并回报 `error`；②回滚 = 保留上一版安装器与发布页链接，新增「回退到上一版」入口（重新下载旧版安装器），并在 `docs/releases.md` 记录每次发布与回滚；③放量用「GitHub Release 先 draft、观察 24 小时再 publish」，**不做**百分比灰度（numa 没有服务端下发通道，客户端只认 latest，做不到按比例）。
- **验收**：装旧版 → 检查到新版 → 用被篡改的安装器触发校验失败（必须拒绝安装）→ 正常安装 → 回退到旧版，四步都能复现。
- **依赖/成本**：约 1–2 周（校验 2 天、回退 3 天、draft 流程 1 天、测试与文档 3 天）；风险是「回退」会让用户版本号倒退，现有更新检查只比「新不新」，不认倒退——需要在 `compareVersions` 之上加一条「显式回退允许降级」的开关。

### Q8 依赖安全与陈旧度没有检查 [P2]

- **现状**：没有 `pnpm audit`、没有 renovate/dependabot 配置（仓库无 `.github/dependabot.yml`）。
- **为什么是缺口**：23 个直接依赖 + 大量传递依赖，安全公告只能靠人撞见。
- **目标**：每周一次自动报告，不阻塞开发。
- **概要方案**：加一个 `dependabot.yml`（weekly，只提 PR 不自动合）+ 夜跑跑 `pnpm audit --prod` 存档。
- **验收**：故意引入一个有已知漏洞的旧版本依赖，夜跑报告必须列出它。
- **依赖/成本**：配置文件 10 行；风险是 PR 噪音，可只开 security updates。

### Q9 版本对齐口径：文档说三处，流水线查四处 [P2]

- **现状**：`AGENTS.md:8` 写「根 `package.json`、`desktop/package.json`、git tag 三处对齐」；`release.yml:38-47` 实际查四处（多一个 `ui-shell/package.json`），`release.yml:8-11` 还解释了 ui-shell 版本同时是插件 `apiVersion`。
- **为什么是缺口**：改版本的人按 AGENTS.md 改三处，会在发版时被 verify 拦下；文档与流水线不一致本身就是「规格漂移」的样本。
- **目标**：一处口径，文档与脚本同源。
- **概要方案**：把「四处」写进 `AGENTS.md` 与 `docs/development.md`；`release.yml` 的版本清单抽成 `scripts/version-sites.json`，脚本与文档都引它。
- **验收**：`node scripts/version-check.mjs` 与 CI 的 verify 结果一致。
- **依赖/成本**：约 40 行。

## 4 维度 3：SPEC 工程

### S1 接口白名单只定义不校验 [P1]

- **现状**：`INVOKABLE_METHODS` 定义在 `src/core/host-methods.ts:25`（`src/contract/runtime.ts:468` 只是注释里提到），`src/core/host-methods.ts:131/142` 与 `src/core/ui-methods.ts:4` 引用；但没有脚本检查「界面层是否只调了白名单里的方法」。`invoke(` 实测在 `src/packages/**` 有 88 处、`desktop/electron/**` 有 32 处，`ui-shell/src` 只有 2 个类型文件。
- **为什么是缺口**：白名单是「界面与内核」的契约，违约只会在运行时暴露（方法不存在或行为不符），而不是在 CI。
- **目标**：界面层出现白名单外的调用即失败。
- **概要方案**：`law-check.mjs` 的第二条（见 Q2）扩展为：扫 `src/packages/**` 与 `desktop/electron/**` 的 `invoke('...')` 字面量，不在 `INVOKABLE_METHODS` 里的报错；动态拼接的调用单独列清单人工确认。
- **验收**：在 ui-shell 里加一句 `invoke('not.exist')`，检查必须非零。
- **依赖/成本**：约 80 行；风险是动态方法名（模板字符串）会漏，需要白名单或人工确认清单。

### S2 规格到代码到测试没有对应台账 [P2]

- **现状**：`docs/development.md`、`docs/plugin-model.md`、`docs/superagent-design.md` 写的是约束与设计，但没有「每条约束对应哪个测试」的登记；`docs/baseline/` 是版本基线快照，不是约束台账。
- **为什么是缺口**：约束改了没人知道哪些测试该跟着改；测试删了也没人知道哪条约束失去保护。ZCode 的 catalog→matrix→audit 是这一环的成熟解，但成本高（229 条登记 + 92 条例外）。
- **目标**：最小可用版本——只登记「铁律 + 白名单 + 关键不变量」约 10 条，不做全量。
- **概要方案**：`docs/spec-registry.md` 一张表（约束 ID / 一句话 / 检查脚本 / 测试文件 / 状态），由 `law-check.mjs --registry` 校验引用的脚本与测试都存在。
- **验收**：表里故意写一个不存在的测试路径，检查必须非零。
- **依赖/成本**：约 60 行 + 人工填 10 行；收益是「约束有主」，不是覆盖率。

### S3 文档漂移没有检查 [P2]

- **现状**：`docs/` 下 101 篇 markdown（全仓 174 篇），没有任何链接/锚点/术语一致性检查（本次统计无相关脚本）；唯一的排版检查只管代码目录（`style-check.mjs:39` 明确「不查 docs」）。
- **为什么是缺口**：文档里的路径与命令会过期（例如 Q9 的「三处 vs 四处」），过期文档比没有文档更误导 agent。
- **目标**：至少让「引用的文件路径不存在」能红。
- **概要方案**：`docs-check.mjs`：①`docs/**/*.md` 里反引号包裹的 `path/to/file` 若形如仓库内路径且不存在则报错；②相对链接必须能解析；③禁止出现已废弃术语（维护一张 5 条的作废表）。DSH 的 `doc-sync` 与 ZCode 的 `stale-phrases` 都是这个思路的小号版本。
- **验收**：在任意文档写一个不存在的 `src/core/foo.ts`，检查必须非零并指出文件行号。
- **依赖/成本**：约 100 行；风险是误报（示例代码里的路径），需要 `<!-- docs-check:ignore -->` 这类豁免注释。

### S4 AGENTS.md 没有预算，规则会无限膨胀 [P2]

- **现状**：根 `AGENTS.md` 2302 字符 / 70 行（含空行；非空行 50 行），九节；没有字数上限，也没有「一条规则是否对应门禁」的标注。
- **为什么是缺口**：DSH 给 7 份常驻文档设词数上限（根 `AGENTS.md` 实测 2077 词 / 上限 2080），因为给 agent 的常驻指令越长，模型越容易只记住开头。numa 的 AGENTS.md 里已经有「规则配门禁，没门禁会变成摆设」这句话，但没有机制保证它。
- **目标**：每条规则标注「强制/嘱咐」，超预算时先搬走再压缩。
- **概要方案**：给 `AGENTS.md` 加 2000 字上限（当前 2302，先压缩 300 字）；每条末尾加 `[门禁: xxx]` 或 `[嘱咐]` 标记，由 `docs-check.mjs` 校验标记里的门禁脚本存在。
- **验收**：字数超限必须失败；标记引用的脚本不存在必须失败。
- **依赖/成本**：约 50 行 + 一次压缩；风险是压缩会丢信息，需要与门禁标注同批做。

## 5 维度 4：链路追踪、日志、指标与 AI 闭环

### O1 没有内部 trace id [P1]

- **现状**：`traceId`/`spanId` 在 `src/**` 零命中（统计）；`src/core/http-debug.ts:15-29` 明确只认服务端 `request-id`（`x-request-id`/`cf-ray`/`x-amzn-requestid`），并在 `:24` 写「没见过的头不猜，免得把 `x-trace-id` 这类内部链路号误当成对账凭据」。
- **为什么是缺口**：一次用户请求会跨「渲染层 → 主进程 → 内核 → 工具子进程」，日志里没有共同标识，排障只能按时间猜。ZCode 的做法是「业务 ID 派生 traceId」（`observationId` 去掉连字符），比强推 W3C 传播更适合多进程结构。
- **目标**：一条请求在四层日志里能用同一个号串起来。
- **概要方案**：启动时生成 `runId`（会话级）+ `turnId`（每轮）+ `toolCallId`（每次工具），写进现有 JSONL 的 `runId`/`turnId` 字段（日志结构已经支持扩展，`src/packages/log/index.ts` 的 sink 是 JSONL）；不引入 OpenTelemetry、不跨进程传 traceparent。
- **验收**：`grep <runId> ~/.dsc/logs/*.jsonl` 能同时命中渲染层、主进程、内核、工具四条记录。
- **依赖/成本**：约 150 行（4 处埋点 + 字段透传）；风险是日志体积上升，需要同时确认轮转参数（当前 8 MB/10 天/64 MB）。

### O2 日志与会话无法互查 [P2]

- **现状**：日志按天分片 JSONL（`src/packages/log/index.ts`），会话按会话存 JSONL（8 种事件类型，来自 `00-baseline.md` §4），`usage.jsonl` 记 token 与三段耗时，`audit.jsonl` 记审计——四份数据没有共同键。
- **为什么是缺口**：「用户说会话卡住」时，要先找到会话文件、再按时间翻日志，中间靠肉眼对齐。
- **目标**：给定会话 ID 能直接列出它的日志与 usage。
- **概要方案**：`numa trace <sessionId>` 子命令：读会话 JSONL 的 `runId`，去日志与 usage 里筛同一 `runId`，按时间合并输出；只读、不新增存储。
- **验收**：用一个真实会话跑，输出条数与 `grep` 结果一致。
- **依赖/成本**：约 120 行；依赖 O1 的字段先落地。

### O3 指标只落盘不汇总 [P2]

- **现状**：`usage.jsonl` 有 token、缓存命中、`lm/ft/d` 三段耗时与工具毫秒（`00-baseline.md` §4），但没有聚合命令；仓库里没有 `p95`/`latency` 相关脚本（统计）。
- **为什么是缺口**：「最近是不是变慢了」无法回答，性能基线（T5）也只能测合成场景，测不到真实使用。
- **目标**：一条命令看最近 N 天的 p50/p95 与失败率。
- **概要方案**：`numa stats --days 7`：读 `usage.jsonl`，按天聚合 token、三段耗时、工具调用次数与错误数，输出表格 + 可选 JSON；不做上报、不联网。
- **验收**：造 100 条假 usage 记录，`--json` 输出的 p50 与手算一致。
- **依赖/成本**：约 100 行；无风险。

### O4 `/doctor --bundle` 的日志是残的 [P1]

- **现状**：`src/packages/doctor/bundle.ts:21` 声明 `LOG_TAIL_LIMIT = 300`，`src/packages/doctor/index.ts:183` 去要 `log?.tail(300)`，但 `src/packages/log/index.ts:48` 的 `TAIL_MAX = 200` 把它钳到 200，而且 `tail()` 只从 `ctx.logger.buffer`（内存环）切片，**全程不读磁盘日志**。进程重启后内存环为空，诊断包里的日志就是 0 行。
- **为什么是缺口**：诊断包是排障的第一入口，日志残了等于没有；而且「300 声明、200 实际」是两处常量各说各话，属于典型的规格不一致。
- **目标**：诊断包能拿到「内存环 + 最近落盘日志」，且行数口径只有一个来源。
- **概要方案**：`tail()` 增加「内存不足时从当前日志文件回读」的分支；`LOG_TAIL_LIMIT` 与 `TAIL_MAX` 抽成一个常量（或让 `tail()` 接受上限并返回实际条数，由 bundle 记录 `requested/actual`）。
- **验收**：重启进程后立刻 `/doctor --bundle`，包内日志行数 > 0；`logs: { lines, requested }` 两个数一致或解释差异。
- **依赖/成本**：约 60 行；风险是回读大文件，需要按行倒读而不是全量读。

### O5 失败产物没有统一契约 [P2]

- **现状**：探针失败只把最后 40 行 stdout 打出来（`_check-runner.mjs:157-160`），没有结构化产物；`desktop/shots/*.mjs` 有截图，但不在统一目录、不被索引。
- **为什么是缺口**：AI 辅助分析的前提是「失败可机读」。ZCode 有六类 NDJSON（tests/lifecycle/workers/perf/summary/失败证据），DSH 有 gate 的 `status/durationMs/exitCode`——numa 只有文本。
- **目标**：每次失败留一份 `report.json` + 可选截图，路径可被脚本索引。
- **概要方案**：`_check-runner` 每条写 `artifacts/<probe>/report.json`（`{file, exitCode, ms, stdoutTail, artifacts[]}`），失败汇总再生成 `artifacts/summary.json`；截图脚本复用现有 `desktop/shots` 输出目录，登记进 report。
- **验收**：故意让一条探针失败，`artifacts/summary.json` 里能查到它，且 `artifacts/<probe>/` 有日志尾。
- **依赖/成本**：约 100 行；风险是 artifacts 体积，需要按运行轮次分目录并清理。

### O6 没有给 agent 的查询入口 [P2]

- **现状**：`/doctor` 是给人看的命令，输出是文本；会话文件是 JSONL，但没有任何 CLI/API 能「按条件查会话」。
- **为什么是缺口**：agent 排障时只能 `grep`，拿不到结构化结果。DSH 的 `ctx.sessionQuery`（FTS5 + 17 个错误码 + 血缘）就是为此存在的。
- **目标**：一个只读查询命令，输出 JSON，供人和 agent 共用。
- **概要方案**：`numa sessions query --json`：按 `runId`/时间/事件类型/错误码过滤，输出 NDJSON；先只做「读 + 过滤」，不做全文索引（FTS5 是第二步）。
- **验收**：造 3 个会话，按错误码过滤出正确的 1 个。
- **依赖/成本**：约 150 行；依赖 O1 的字段。

## 6 横切

### X1 没有变更影响分析，只能全量跑 [P2]

- **现状**：`check:core` 自动发现 125 条、`check:ui` 82 条，没有「改了哪些文件 → 该跑哪些探针」的映射；ZCode 用 Vitest 依赖图做增量（`zcode/01` §2.2），numa 是全量。
- **为什么是缺口**：全量串行（T2）导致推门放不下，只能夜跑，反馈延迟 24 小时。
- **目标**：改动文件 → 推荐探针子集，用于本地与推门。
- **概要方案**：给每条探针文件头加 `// touches: src/core/session.ts, src/packages/...` 注释（或维护 `probe-impact.json`），脚本读 `git diff --name-only` 后取交集；没有标注的探针默认全跑。
- **验收**：改 `src/core/session.ts` 后，`probe-impact.mjs` 推荐的集合里必须包含 `session-*-test.mjs`。
- **依赖/成本**：约 120 行 + 人工标注 208 条（可先只标 Top 50）；收益是把夜跑反馈缩到分钟级。

### X2 没有门禁调度器，`check:all` 是一条串行链 [P2]

- **现状**：`check:all` = `check:style && check:plugin && check:ui && check:dsh && check:core && check:remote`（`package.json:40`），串行、无超时预算、无失败即停开关、无并发。
- **为什么是缺口**：串行意味着总耗时是各项之和；没有依赖图意味着无法表达「ui 依赖 build」，只能靠脚本内部自己 build。
- **目标**：一个调度器统一管依赖、并发、超时与报告。
- **概要方案**：`scripts/gate-run.mjs`，读 `gate.json`（门禁名/命令/依赖/并发上限/超时），按拓扑序执行，汇总 `report.json`；`check:all` 变成 `node scripts/gate-run.mjs all`。参考 DSH 的 `run-gates.ts`（19 个聚合、依赖图有环即报错），但只做 numa 需要的 20%。
- **验收**：`gate.json` 里造一个环，调度器必须启动即报错；并发上限设为 2 时总耗时明显低于串行。
- **依赖/成本**：约 250 行；**放最后做**，因为前面各项的收益不依赖它。

## 7 分期与优先级

| 批次 | 内容 | 前置 | 风险 |
| --- | --- | --- | --- |
| 第 0 批（1 周） | T1 探针台账、Q3 CI 覆盖核对、Q9 版本文档口径、Q2/Q1 的检查器骨架 | 无 | 低，全部只读脚本 |
| 第 1 批（2–3 周） | T2 并发与耗时、T3 故障注入、T6 BUG 台账、Q1 lint、O4 诊断包、S1 白名单校验 | 第 0 批的 `report.json` 契约 | 中，会碰到现有探针假设 |
| 第 2 批（3–4 周） | T5 性能基线、T9+Q4 Windows/真机 CI、Q5 安装器冒烟、Q6 校验和、O1 traceId、O5 失败产物 | 第 1 批 | 中，CI 分钟数与 flake |
| 第 3 批（按拍板） | Q7 更新与回滚、T4 矩阵、T7 覆盖率、T8 快照、S2/S3/S4 文档治理、O2/O3/O6 查询与统计、X1/X2 | 前两批 | 高或成本大 |

**排序理由**：第 0 批全是「不改产品代码、当天能验」的只读脚本，先把「没人跑的检查」暴露出来；第 1 批解决「异常不可制造、失败不可机读」；第 2 批才碰 CI 与发布这类要花机器时间的；第 3 批里凡是依赖外部条件（证书、更新通道、独占 runner）的都等拍板。

## 8 验收总原则

1. **每条缺口一个命令**，退出码即判定；脚本自己也要有反向验证（故意破坏必须红）。
2. **新门禁必须进 `check:all` 或 CI**，否则就是 T1 要抓的孤儿。
3. **产物统一**：所有失败写 `artifacts/<run>/<probe>/report.json`，ai 与人都读同一份。
4. **口径写在一处**：常量（日志行数、版本站点、探针清单）只允许一个来源，其余引用它。

## 9 需要拍板

1. **CI 预算**：Windows runner 按 2 倍计费，夜跑加 `check:plugin`/`check:dsh`/`check:remote` 的耗时还没量过——是否接受每月多出一笔分钟数？
2. **要不要上 lint**：引入 oxlint 会暴露一批存量告警；接受「先冻结、再逐步清」还是干脆不做？
3. **更新通道补到什么程度**：客户端已有就地更新（`update-check.ts` + `desktop/electron/main/update.ts`），缺的是校验、回退与放量。只补「安装前校验 + 回退」约 1–2 周；连 draft 放量流程一起做再加 3 天。要不要让用户能显式降级，是产品决定。

## 10 与既有文档的关系

- [`00-baseline.md`](00-baseline.md)：现状盘点（有什么、在哪、怎么跑），本文所有「现状」引用它的同一批证据。
- [`improvements.md`](improvements.md)：19 条详细方案（含具体改哪个文件、验收命令、成本估算），本文是它的**上位结构**——补上了它没覆盖的规范工具链、发布/回滚、文档治理、调度器。
- `../README.md`：三套 harness 的横向结论与 126 条抽检验收；本文每条缺口的「对标」都能在那里面找到出处。
