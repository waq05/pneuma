# numa 改进方案（基于 codex / ZCode / DSH 横向研究）

> 对象：`D:\dsc`，`fix/sandbox-fold-injection` @ `8baaf5d9`（683 个受跟踪 `.ts/.tsx`，2 个 workflow）。
> 输入：`numa/00-baseline.md` + codex / zcode / dsh 各 4 篇。本文件只提改进，不改源码。
> 口径：所有 `文件:行号` 都是本次实读位置；标注「实测」的数字由 `git ls-files` / `Get-ChildItem` 计数得出。
> 每条按「现状 → 对标 → 改什么 → 怎么验收 → 代价」写；判据一律是命令加退出码，不是「跑一下看看」。

## 0 一页结论

> 下面 9 条是 19 条里的**优先条目**（P0 3 / P1 3 / P2 3），按优先级挑的，不是全部；完整清单与验收见 §1–§4，批次归属见 §5。

**P0（本周能落地，每条半天到一天，零产品行为改动）**

1. **架构铁律 1 脚本化**：`src/core/` 不许 import `ink`/`electron`/`react`，现在只写在 `docs/development.md:45`，没有一条机器检查扫整个 `src/core/**` → 新增 `scripts/check-core-boundaries.mjs`，进 `check:core` 与推门 CI。
2. **探针孤儿台账**：`scripts/` 下 3 条 `*-check.mjs` 探针没有任何门禁引用（`runtime-package-check.mjs`、`settings-sections-check.mjs`、`ui-switch-check.mjs`）→ 新增 `scripts/probe-inventory-check.mjs`，把「写了探针没人跑」变成红灯。
3. **CI 覆盖核对**：`package.json:40` 的 `check:all` 与 `AGENTS.md:7` 都说「全量归 CI」，但 `verify.yml` 只跑 `check:style`/`check:core`/`check:ui`；`check:plugin`、`check:dsh`、`check:remote` 三条一次都没上（`check:p0` 与 `check:ui:e2e` 不进 CI 是有意的，理由见 2.1）→ 新增 `scripts/ci-coverage-check.mjs` 并补齐夜跑 job。

**P1（1–2 天级，动到运行期或 CI 结构）**

4. **性能从「人工读数」变成「一条命令 + 一条基线」**：`_perf-stream.mjs:24` 硬编码 `D:/dsc`、`load-bench.mjs:14` 读真实 `~/.dsc/sessions`，两者都无法进 CI → 新增 `scripts/perf-bench.mjs`（合成 fixture，纯 Node），先只出数、第二周再加阈值。
5. **四条流水统一关联键**：会话 jsonl 有 `callId`（`src/core/session.ts:235`），usage 工具行把它丢了（`src/core/usage-log.ts:68-76`），日志行根本没有会话号（`src/packages/log/filter.ts:43-54`），`turn/start` 连轮次号都没有（`src/core/events.ts:159`）→ 给 `turn` 加序号，写进三份流水。
6. **诊断包取错日志源**：`/doctor --bundle` 声明 300 行（`src/packages/doctor/bundle.ts:21` 的 `LOG_TAIL_LIMIT = 300`），调用的是 `log?.tail(300)`（`src/packages/doctor/index.ts:183`），但 `tail` 只从 cordis 内存环 `ctx.logger.buffer` 切片（`src/packages/log/index.ts:188-192`），还被 `TAIL_MAX = 200`（`src/packages/log/index.ts:48`）截到 200 行；全程不读磁盘上已经落盘的日志 → 改成读 sink 文件尾部。

**P2（等 P0/P1 稳定后再做，收益明确但单价更高）**

7. 上下文快照 1 条（复用 `request-invariant.ts:88`），不做 codex 式 1764 条。
8. 用例台账最小版（12 条 P0 行为），不做 ZCode 式 229 条登记。
9. 「agent 自己看现场」的只读工具，复用 `session_search`（`src/packages/session-search/index.ts:122`）与 `/doctor`。

**三条筛选原则（下面每条建议都按这三条裁过）**

- **规模匹配**：numa 是 683 个受跟踪 TS 文件、2 个 workflow 的团队项目；codex 的 28 个 workflow 文件、ZCode 的 2359 行架构策略、DSH 的 19 个门禁聚合都不按原样搬，只搬它们的**判据形状**（例如「预算写进代码常量」「只拦新增违规」）。
- **强制优先**：凡是「沉淀为可持续回归验证」的，一律落在脚本或 CI 上；只能靠嘱咐的，在条目里明写「这是嘱咐，没有机器保证」，并说明为什么不值得上门禁（例如 trace 格式（4.3）、「不改 `loop.ts` 执行流程」这条铁律（2.2 只能做行数棘轮，证明不了流程没改））。
- **不推倒已有能力**：208 条 `*-test.mjs` 探针、`_fake-llm.mjs` 假端点、`/doctor` 诊断包、`usage.jsonl` 流水这四样不差，本文一律在它们上面加，不另起一套。

**与 `00-baseline.md` 的差异（本次复核过）**：基线里的可数事实都对得上（208 条 `*-test.mjs`、125 条内核档、143 个包级用例、113 个 `desktop/shots/*.mjs`、P0 16 条、`docs/bugs.md` 650 行 11 条、假端点端口 17399）。只有两处文档页数已经增长：`docs/development.md` 基线记 1274 行、实测 1519 行；`docs/plugin-model.md` 基线记 378 行、实测 476 行。本文引用的是当前值。

## 1 维度 1 测试与性能基准

### 1.1 探针孤儿台账：没人跑的探针要能变红 [P0]

- **现状**：自动发现只认两种后缀——`*-test.mjs`（208 条，其中 `ui-*` 83 条）与 `ui-*-e2e.mjs`（`_check-runner.mjs:95-100`、`check-ui.mjs:40`）。`*-check.mjs` 不进自动发现，只在 `check-p0.mjs:47-68` 手挂 16 条。实测 `scripts/` 共 280 个 `.mjs`，扣掉 215 条被自动发现的（208 条 `*-test.mjs` + 7 条 `ui-*-e2e.mjs`；11 条 `*-e2e.mjs` 里 4 条非 `ui-` 前缀不进发现）、16 条 P0 的，剩 49 个；其中 `runtime-package-check.mjs`、`settings-sections-check.mjs`、`ui-switch-check.mjs` 没有任何门禁（CI 或探针聚合脚本）引用：`settings-sections-check.mjs` 只被手跑的 `desktop/shots/_battery.mjs:9` 和 `docs/archive/ui-shell-parity-audit.md:338`、`docs/archive/dock-browser-control.md:143`、`development-log.md` 多处提到；`ui-switch-check.mjs` 只出现在 `docs/superagent-design.md:1141` 与 `development-log.md`；`runtime-package-check.mjs` 除自己的注释外全仓无引用。也就是说这三条探针当前没有门禁会跑到，等于不存在。
- **对标**：ZCode 用 169 条显式路径清单注册工程测试（`scripts/engineering-test-files.json:2-170`），代价是每加一个文件改一次清单；codex 用 `check-clean-worktree` 兜底「测试不许留副产物」（`.github/actions/check-clean-worktree/action.yml:12-19`）——两者都在解决「有没有被真的执行」。
- **改什么**：新增 `scripts/probe-inventory-check.mjs`，遍历 `scripts/*.mjs`，每个文件必须落进四类之一：① 被 `discover()` 收走后缀；② 在 `check-p0.mjs` 的 `PROBES` 里；③ 下划线开头（`_testkit.mjs` 这类共用件）；④ `scripts/probe-manual.json` 里登记「只能人跑」并写理由（`ui-hmr-machine.mjs`、`ui-sweep.mjs`、`dup-scan.mjs` 这类）。四类都不属于就打印路径并 `exit 1`。脚本本身进 `check:all`（`package.json:40`）与推门 CI，它只读文件，秒级。
- **怎么验收**：建一个空的 `scripts/zz-orphan-check.mjs`，跑 `node scripts/probe-inventory-check.mjs`，必须非零退出并点名该文件；删掉后重跑必须退出 0。
- **代价/风险**：约 80 行、无依赖。风险只有一个：以后有人把探针命名成 `-probe.mjs` 会被拦——这恰好是想要的提醒。

### 1.2 性能基准：先有「一条命令出数」，再加阈值 [P1]

- **现状**：`scripts/` 下搜 `bench`/`p95`/`benchmark` 零命中（实测）。三个手工读数工具都不能进 CI：`desktop/shots/_perf-stream.mjs:24` 把根目录写成 `D:/dsc`、`:12` 明说「改前改后各跑一次人工比」；`desktop/shots/load-bench.mjs:14` 读 `USERPROFILE/.dsc/sessions`（用户真实数据，CI 上没有）；`scripts/throughput-test.mjs` 是口径测试（验证 tok/s 算法对不对，不是压测，`:1-15`）。
- **对标**：DSH 把预算写进代码常量——参考机毫秒 × CI 缩放 2 × 波动余量 1.25（`benchmarks/support/calibration.ts:4-6`），敏感文件必须单跑（`scripts/run-bench-suite.ts:10-21`），并给预算本身写负控制（`126 必抛`，`benchmarks/active-stream-reconnect/reconnect.bench.client.ts:35-37`）；ZCode 只有一条硬阈值：E2E 父墙钟 ≤ 首次基线的 50%（`docs/testing/desktop-e2e-runtime-performance.md:34-41`、`:602-611`），其余全是人工对照实验。
- **改什么**：新增 `scripts/perf-bench.mjs`，只用纯 Node（不启 Electron、不读用户目录）：① 用 `scripts/fixtures/` 造一份合成会话（固定 300 轮 + 1 次工具调用），量 `Session.load` + `replayHistory`（照 `load-bench.mjs:36-41` 的三个读数）；② 量 `foldSessionUsage` 对 10 万行文本的折叠耗时（`usage-log.ts:332`）；③ 每次 5 轮取 p50，输出 JSON 到 stdout；`--write` 写 `docs/baseline/perf.json`，`--check` 与基线比。**第一批只 `--write` 出数、不判红**（结论写进基线文件头注释）；跑稳两周后再开 `--check`，阈值按 DSH 的形状写：容差 = 基线 × 1.5（单机 dev 波动比 CI 大，1.25 不够）。挂进 `verify.yml` 的 `probe` job（夜跑，`verify.yml:96-122`），不进推门。
- **量法细节**（不写清就会变成第二个「手跑读数」）：每个端点跑前 `globalThis.gc?.()`（`load-bench.mjs:34` 已经这么做）、跑 1 轮预热丢弃、取 5 轮中位数；基线文件里存三样：`ms`（中位数）、`machine`（`os.cpus()[0].model` + 逻辑核数）、`measuredAt`。换机器时 `--check` 只告警不判红，靠 `machine` 字段判断。
- **怎么验收**：`node scripts/perf-bench.mjs --write` 退出 0 并生成 `docs/baseline/perf.json`；把容差临时改成 `× 0.1` 再跑 `--check`，必须非零退出并打印「哪一条超了、实测多少、预算多少」。
- **代价/风险**：脚本约 200 行，夜跑加 30–60 秒。**风险是 flake**：合成 fixture 的耗时仍受机器负载影响，所以第一批不判红；这也是为什么 DSH 要独占 runner（`.github/workflows/ci.yml:270-280`），numa 没有这个预算。

### 1.3 bug 台账 → 回归用例的机械最小关联 [P1]

- **现状**：`docs/bugs.md` 的规矩写在 `:3-4`（只增不删、修好补验收命令），骨架 `:10-33` 里「验收」是自由文本；实际写法见 `:98`——`node desktop/shots/_diag-bash-sandbox.mjs` 两轮都出现工具卡。台账与探针的关联**靠手写**，11 条里没有一条能被机器验证「它引用的探针还在」。另一个事实：11 条里有 3 条根本不是产品缺陷，而是探针/文档口径漂移（`BUG-0009` README 包数、`BUG-0010` 本地化包数、`BUG-0011` 设置分区断言，`bugs.md:49-51`）——说明台账缺一个「类别」字段，把「产品坏了」和「检查过期了」混成一锅。
- **对标**：ZCode 把链路做成四段并机械审计——case catalog → coverage matrix → 自动化缩写 → spec 文件必须含 `it/test` 且不含 `skip/only`（`scripts/audit-conversation-session-case-coverage.mjs:2156-2181`）；DSH 的规矩是「引入回归、看它变红、再还原」（`docs/testing.md:40`）。ZCode 自己也承认成本高：229 条登记 + 机械审计，转正期还得刻意不挂 pre-push（`docs/testing/conversation-session-case-coverage-audit.md:25`）。
- **改什么**：新增 `scripts/bugs-check.mjs`，只做四件机器能判的事：① 每条 BUG 必须有一行以 `**验收**` 开头；② 该行里出现的 `scripts/*.mjs`、`desktop/shots/*.mjs` 路径必须存在；③ 索引表（`bugs.md:39-51`）的编号集合必须与正文小节编号集合相等；④ 每条必须有 `**类别**`：`产品缺陷` / `探针漂移` / `文档口径`，没有默认值，逼填报人判一次。**不**判断「探针真的覆盖了该 bug」——那需要人读，写进脚本注释里说明边界。挂进 `check:all`。
- **怎么验收**：`node scripts/bugs-check.mjs` 退出 0；把 `bugs.md:98` 的命令改成 `_diag-bash-sandbox-typo.mjs`，重跑必须非零并指出第 98 行路径不存在。
- **代价/风险**：约 100 行、纯文本解析。风险是格式漂移（有人写成「验收：」不带星号），所以脚本要接受两种写法并在报错文案里给出正确写法。

### 1.4 上下文快照：只加 1 条，用现成的归一化件 [P2]

- **现状**：全仓只有 2 个文件用快照（`scripts/session-replay-test.mjs:13`、`:37`；`src/packages/log/tests/log.test.mjs:18`、`:72`），工具是 `_testkit.mjs:307-324` 的整份字符串比对 + `UPDATE_SNAPSHOTS=1` 首生成。「发给模型的请求」没有快照，但已经有更硬的替代品：`src/core/request-invariant.ts:88` 的 `snapshotMessages()` 与 `:176` 的 `checkReconstructable()`，`scripts/context-pipeline-test.mjs:36` 已经在用它验证「四层投影链跑两遍逐字节同结果」。
- **对标**：codex 把「模型可见的请求历史」渲染成确定性文本再快照（`codex-rs/core/tests/common/context_snapshot.rs:1-5`），动态值归一化、长段替换成 `<OMITTED N LINES; ~K TOKENS>`（`:33-47`），1764 个 `.snap` 支撑 208KB 的 scenarios（`codex-rs/core/tests/suite/scenarios.rs:1`）。ZCode 反向选择：0 个 `.snap`，用逐字节 + SHA-256 定格（`docs/performance/v4-conversation-cold-hydration.md:280-282`）。
- **改什么**：新增 `scripts/context-snapshot-test.mjs`，一条固定场景（用户说一句 → 假模型调 `bash` → 再回正文），把 `snapshotMessages()` 的输出写一份 `scripts/context-snapshot.snapshot.json`。**不做**扫描式多场景快照。理由是 numa 的上下文链路（微压缩、图片卸载、env 快照、todo 提醒）已有 4 条独立探针 + 1 条接缝探针，缺的是「整份请求长什么样」的定格，而不是覆盖面。
- **怎么验收**：`node scripts/context-snapshot-test.mjs`（先 `pnpm run build`）退出 0；改 `src/packages/microcompact/microcompact.ts:21` 的 `CLEARED_TOOL_RESULT_PREFIX` 一个字符，重跑必须非零并 diff 出那一行。
- **代价/风险**：约 60 行 + 1 份快照。风险是快照被「一键刷新」掩盖回归——所以脚本必须打印 `UPDATE_SNAPSHOTS=1` 的提示但**不**自动更新（`_testkit.mjs:312` 已有这个行为，复用）。

### 1.5 异常/边界矩阵：不做全量矩阵，只登记 24 格 [P2]

- **现状**：异常与边界的覆盖是「一条事故一条探针」的长出来的：`throughput-test.mjs:10-15` 列了四层断言，`sandbox-win-token-test.mjs` 被 5 个 commit 反复加（`27b1b160`、`66e71e49`、`b4ec8ebf`、`d1dc5534`、`5bbc4d59`）。没有一个地方说「六件套工具 × 正常/拒绝/超时/打断」哪些格子有探针。
- **对标**：ZCode 的故障矩阵把「故障类型 × 并发 × 拓扑」做笛卡尔积用 `it.each` 展开（`apps/zcode-cli/packages/bootstrap/tests/workflow-fault-matrix.retry.test.ts:201-230`），并明说注入能力齐了不等于产品 case 覆盖（`docs/testing/e2e-fs-fault-injection.md:103`）；DSH 是逐条点名落表（`docs/testing.md:29`、`apps/cli/tests/profiles/web/tests/web-failure-matrix.expected.e2e.ts:52`）。
- **改什么**：不建矩阵文件，改为在 `scripts/probe-inventory-check.mjs`（1.1）里加一段 `CAPABILITY_MATRIX`：只登记 6 个内置工具 × 4 类路径（正常 / 权限拒绝 / 超时 / 用户打断）= 24 格，每格要么写探针文件名，要么写 `gap:理由`。脚本只验「写了文件名的探针存在」，「gap」不判红。
- **怎么验收**：`node scripts/probe-inventory-check.mjs --matrix` 打印 24 行表格，退出 0；把某格的探针名改错，必须非零。
- **代价/风险**：多 40 行。**收益是可见性而不是门禁**：它能回答「哪些格子本来就没人测」，但不能逼人补——把它当待办清单，不要当覆盖率指标。

## 2 维度 2 规范 / 质量 / CI-CD

### 2.1 CI 覆盖核对：把「以为在拦、其实没跑」变成红灯 [P0]

- **现状**：`verify.yml` 只有四个 job——`core`（`typecheck` + `check:style`，`:50-53`）、`ui`（`:69-71`）、`desktop`（`:90-94`）、`probe`（只在 `schedule`/`workflow_dispatch` 跑，`:99`，内容 `check:core`+`check:ui`，`:117`、`:122`）。`package.json:26-42` 里 10 条 `check:*`，除 `check:ui:list`（本地列清单口令）外的 9 条门禁有 6 条从未被任何 workflow 引用：`check:plugin`、`check:dsh`、`check:remote`、`check:p0`、`check:ui:e2e`、`check:all`。其中 `check:ui:e2e` 与 `check:p0` 不进 CI 是**有意且合理**的（前者要真 Electron + 真 Chromium，`check-ui.mjs:11-14`；后者依赖本机环境，`check-p0.mjs:5-7`）；剩下 `check:plugin`、`check:dsh`、`check:remote` 三条是真的漏了。而 `AGENTS.md:7` 写着「全量 `pnpm run check:all` 归 CI」——这句话现在不成立。
- **对标**：codex 把「哪些检查阻塞合并」写成显式 `needs` 列表并留注释，降级也写注释（`.github/workflows/blocking-ci.yml:53-61`），fan-in 脚本把 skipped/cancelled 也判失败（`.github/scripts/check_ci_results.py:17-28`）；DSH 用三条稳定必需检查收口全矩阵（`.github/workflows/ci.yml:549-575`）。两家都在防「配置看着很厚、实际没跑」。
- **改什么**：① 新增 `scripts/ci-coverage-check.mjs`：读 `package.json` 的 `check:*`，读 `.github/workflows/*.yml` 全文，每个命令必须出现在某个 workflow 里、或登记在 `scripts/ci-manual.json`（写理由，例如 `check:p0` 依赖本机环境，`check-p0.mjs:5-7` 已经说明）。进推门 CI，挂 `core` job 最后一步。② `verify.yml` 的 `probe` job 补三段：`pnpm run check:plugin`、`pnpm run check:dsh`、`pnpm run check:remote`；`check:p0` 留在手动（理由同上），但改成 `workflow_dispatch` 的独立输入开关。三段直接插在 `:122` 之后即可，前置已经齐：`:114-115` 的 `pnpm build` 是 `check:plugin` 与 `check:dsh` 的前提（`package-tests.mjs:13`、`plugin-swap-e2e.mjs:12` 明写先 `pnpm build`，`dsh-compat-check.mjs:14` 也是从 `../lib/` 导入），`:119-120` 的 `pnpm -C ui-shell build` 是 `check:remote` 的壳档断言前提（`remote-e2e.mjs:31`、`:669` 读 `lib/ui/assets/index.html`，缺了就退化掉 `:757` 那段壳检查）。③ `AGENTS.md:7` 改成真实分工：推门跑编译+排版+CI 覆盖核对，夜跑跑 core/ui/plugin/dsh/remote。

  推门 `core` job 末尾加的两步（`verify.yml:52-53` 之后）：

  ```yaml
        - name: CI 覆盖核对（每条 check:* 必须进某个 workflow 或登记为手动）
          run: node scripts/ci-coverage-check.mjs
        - name: 架构铁律（src/core 不碰 ink/electron/react）
          run: node scripts/check-core-boundaries.mjs
  ```

- **怎么验收**：`node scripts/ci-coverage-check.mjs` 退出 0；在 `package.json` 加一条 `check:zzz` 再跑，必须非零并点名它没进 CI。夜跑部分：GitHub 上手动触发一次 `workflow_dispatch`，看到 `plugin`/`dsh`/`remote` 三个 step 全绿。
- **代价/风险**：脚本 120 行。**真正的成本是 CI 分钟数**：`check:plugin` 里 `package-tests.mjs` 一个文件起一个进程（`package-tests.mjs:55-82`，143 个文件）；我不知道它在本机要多久（没跑，按任务纪律不跑构建）。**先只加夜跑、不加推门**；如果单次超过 15 分钟，就把 `check:plugin` 拆成静态四条（model/standard/inventory/compose）进推门、`package-tests` 留夜跑。

### 2.2 架构铁律 1 脚本化：`src/core/` 不碰界面 [P0]

- **现状**：铁律写在 `docs/development.md:45`（「`src/core/` 里出现 `ink`、`electron`、`react` 就算越界」）与 `AGENTS.md:6`。实测没有一条脚本对 `src/core/**` 全量断言这件事；唯一近似的是 `scripts/dock-browser-test.mjs:195`，它只断言一个文件（`src/core/dock-browser.ts`）里没有 `import` 语句，覆盖面只有这一个文件。能起作用的只有两条间接约束：根 `tsconfig.json` 没装 DOM 库（只能挡 `document`，挡不住 `import ink`）、`plugin-dep-graph.mjs:21-22` 只管「core 不许相对 import `src/packages/**`」，不管裸包名 `ink`/`electron`/`react`。
- **对标**：codex 把「tui 不许依赖 core」写成 91 行脚本，失败文案直接教改法（`.github/scripts/verify_tui_core_boundary.py:16-21`、`:32-41`）；DSH 把 client 域分层写成 `verify-client-domain-graph.ts:1-13`（0 contract / 1 domain / 2 assembly），四条约束随每个 PR 跑（`scripts/run-gates.ts:352-356`，`verify-client-domain-graph` 在 `:356`）。
- **改什么**：新增 `scripts/check-core-boundaries.mjs`：① 走 `src/core/**/*.ts`，照 `plugin-dep-graph.mjs:39-44` 的四种静态写法形状抽说明符（捕获组换成通用裸说明符），命中 `ink`、`react`、`react-dom`、`electron`、`@dsc/ui-*`、`@pneuma/ui-*` 即失败，报 `文件:行号` + 一句「改用 src/contract 或事件」；② 顺带做一条棘轮：`src/packages/session-core/loop.ts` 行数上限（当前值写进脚本常量，超了就失败并要求同批改常量），用来落实 `docs/development.md:50-51` 的「不改 loop.ts 的执行流程」——**这条只能重置默认值，不能证明流程没改**，脚本注释里要写清这个边界。
- **怎么验收**：`node scripts/check-core-boundaries.mjs` 退出 0；在 `src/core/clamp.ts` 顶部加 `import { Box } from 'ink'`，重跑必须非零并指出该行；删掉后恢复 0。挂进 `check:core` 的前面——改 `package.json:35` 的命令串为 `node scripts/check-core-boundaries.mjs && node scripts/check-core.mjs`（静态、秒级），这样夜跑的 `check:core`（`verify.yml:117`）与本地都覆盖。
- **代价/风险**：约 100 行、零依赖、不建 `ts.Program`（纯文本扫，比 DSH 那套便宜两个数量级）。风险：`plugin-dep-graph.mjs:39-44` 的 `IMPORT_PATTERNS` 只给了**四种静态写法的形状**（`from` 导入/导出、动态 `import()`、副作用 `import`、`require`），可以照形状复用，但它的捕获组只认 `@pneuma/...`，抓 `ink`/`react`/`electron` 要换成通用裸说明符（如 `[^'"]+`），不能照抄正则；`plugin-dep-graph.mjs:24` 自己就警告过「不要在两个门禁里各写一份判据」。

### 2.3 本地钩子：只装三条秒级检查 [P1]

- **现状**：`git config core.hooksPath` 为空，`.git/hooks` 只有 `*.sample`，仓库无 `.husky/`、无 `lefthook.yml`、无 `.pre-commit-config.yaml`（实测）。所以「提交前跑什么」全靠人记，或者等 CI 打回。
- **对标**：DSH 的 pre-commit 只做六件「快、便宜、确定」的事（`lefthook.yml:5-33`），pre-push 只 `typecheck`（`:46-49`），设计意图写在 `lefthook.yml:1-3`「本地保持快，全仓库矩阵归 CI」；ZCode 反过来押单点强拦：唯一 husky `pre-push` 串 8 步、失败拒推（`.husky/pre-push:16` → `package.json:34`）。numa 更适合 DSH 的形状。
- **改什么**：新增 `scripts/install-hooks.mjs`（写 `.githooks/pre-commit`：`check:style --changed` + `check-core-boundaries` + `probe-inventory-check`，三条全是静态检查、目标 <3 秒）+ 在 `package.json:26-42` 加 `"prepare": "node scripts/install-hooks.mjs"`（`pnpm install` 自动装，DSH 用的同一招）。**不**在钩子里跑探针。
- **怎么验收**：`pnpm install` 后 `git config core.hooksPath` 输出 `.githooks`；故意在一个文件行尾加空格，`git commit` 必须被拒并打印那条规则；改回后能提交。
- **代价/风险**：约 40 行。风险：`prepare` 会让所有 `pnpm install` 都执行脚本，注意别在脚本里做网络或交互（`cli-lint-admission.mjs` 那条教训：门禁命令不许被参数改写绕过，这里不适用，但同理别把钩子写成可被环境变量静默跳过）。

### 2.4 发布：补 preflight 与回滚手册，不做自动更新 [P1]

- **现状**：`release.yml` 的结构是「tag → 四方版本对账（`:38-47`）→ 打包 → 传 GitHub Release（`:148-154`）」。`electron-builder --publish never`（`:142`）、`electron-builder.yml` 全文 38 行里没有 `publish` 段、`desktop/package.json` 依赖里没有 `electron-updater`（实测）——**桌面端没有更新通道**，用户只能回 GitHub 下载新安装包。回滚手段是「重发旧 tag 的产物」，仓库里没有脚本也没有写下来的步骤。另外 `package.json:3` 三处都是 `0.9.1`，但 `git tag` 最新只到 `v0.8.1`。
- **对标**：DSH 是唯一有回滚脚本的——默认只读、`--execute` 才写、永不动 tag（`apps/desktop/scripts/rollback-desktop-channel.ts:18`、`:45`），灰度只对桌面端按百分比放量且「只许保持或提高」（`desktop-rollout.yml:12-16`）；codex 完全没回滚，只能发更大版本（`rust-release.yml:1608-1614` 的单写者锁就是为这个服务的）；ZCode 把灰度放服务端、回滚等于装回旧版（`docs/desktop-ci-cd.md:264`）。
- **改什么**：① 新增 `scripts/release-preflight.mjs`，在 `release.yml` 的 `verify` job 里、版本对账之后跑：tag 版本必须大于 npm 上已发布版本（查 `npm view @waq666/pneuma version`，离线时降级为 WARN 不阻断）、`CHANGELOG.md` 必须有 `## <版本>` 或 `## 未发布` 一节、三处 `package.json` 同版（复用现有 shell 逻辑，别写第二份判据）。② 新增 `docs/release-runbook.md`：写清「发版五步」「回滚三步 = 把 GitHub Release 的 latest 指回旧 tag / 在 README 与 CHANGELOG 标注 / 发一个补丁版本」。**不做** electron-updater：见 §6 第 6 条。
- **怎么验收**：`node scripts/release-preflight.mjs v0.8.1` 必须非零（版本不前进）；`node scripts/release-preflight.mjs` 用当前 0.9.1 必须退出 0 并打印 CHANGELOG 命中行。
- **代价/风险**：脚本 80 行 + 文档 40 行。风险：npm 查询在网络受限环境会挂——所以必须显式分三态（通过 / 跳过 / 失败），跳过时打印 WARN 并退出 0，不许把「查不到」写成「通过」（DSH 的 `e2e.yml:88-104` 就是为防假绿加 preflight）。

### 2.5 工作区干净检查：探针不许留副产物 [P2]

- **现状**：探针与截图脚本都在 `desktop/shots/` 下落产物（`docs/development.md:73` 说明 `.gitignore` 只忽略截图、放回脚本），但没有一条门禁检查「跑完检查后工作区是否干净」。
- **对标**：codex 几乎每个 job 都以 `git status --porcelain` 收尾，非空即红（`.github/actions/check-clean-worktree/action.yml:12-19`），这是它唯一能证明「工具没写脏仓库」的机制。
- **改什么**：在 `verify.yml` 的 `probe` job 的 `check:core`/`check:ui` 之后各加一步：`test -z "$(git status --porcelain)"`。本地不做（会挡住正常的 dev 产物）。
- **怎么验收**：CI 那一步的判据是 `test -z "$(git status --porcelain)"` 退出 0（`verify.yml` 里临时 `HOME` 的探针本来就不该改仓库）。本地也能自证：临时把某条探针改成往仓库根写 `zz-dirty.txt`，跑 `node scripts/check-core.mjs <那条探针>`，然后 `git status --porcelain` 必须非空、`test -z "$(git status --porcelain)"` 必须退出 1；还原探针并删掉 `zz-dirty.txt` 后，同一命令必须退出 0。夜跑那一步绿了只说明它工作了，不单独当判据。
- **代价/风险**：2 行 YAML。风险：如果现有探针本来就写脏仓库（例如 `ui-hmr-machine.mjs` 会改源码再还原），这条会先红——那是它该暴露的事实，不是门禁的错。

## 3 维度 3 规格（SPEC）工程

### 3.1 文档事实检查：命令、路径、数字三样都要能对账 [P1]

- **现状**：`AGENTS.md:40` 明写「文档 `docs/**` 没门禁，自己校对」，后果已经出现三处漂移：① `AGENTS.md:7` 说「全量 check:all 归 CI」，`verify.yml` 里没有；② `docs/development.md:47` 与 `:388` 说 `INVOKABLE_METHODS` 在 `src/packages/host-stdio/index.ts`，实际定义在 `src/core/host-methods.ts:25`（host-stdio 只是在 `:37` import 判据）；③ `docs/development.md:15-17` 三条链接分别指向 `testing-101.md`、`testing-design.md`、`testing-detailed-design.md`，三个文件都不存在（实测 `Test-Path` 均为 False）。
- **对标**：ZCode 的 `check-stale-doc-phrases.mjs` 登记 3 条作废说法、扫 docs 命中即失败（`:9-25`、`:51-54`），成本极低；DSH 把文档门禁做成 43 个叶子（`scripts/run-gates.ts:844-907`），其中 `verify-md-links.ts:2-6` 要求相对链接与锚点都能解析。
- **改什么**：新增 `scripts/docs-check.mjs`，三条规则：① 所有 `docs/**/*.md`、`AGENTS.md` 里的相对链接目标必须存在（跳过 `http`、跳过反引号内的示例路径）；② 出现的 `pnpm run <name>` / `node scripts/<file>` 必须能对上 `package.json` 的 script 或磁盘文件；③ `docs/development.md:55-74` 那张仓库地图里的「N 个文件」用 `git ls-files` 重算，偏差超过 10% 就报 WARN（数字会自然漂移，不该判红）。**先把上面三处漂移改掉再上线**，否则脚本一落地就是红的。

  三处漂移的改法（改完再上脚本）：

  | 位置 | 现在写的 | 应当写成 |
  | --- | --- | --- |
  | `AGENTS.md:7` | 「全量 `pnpm run check:all` 归 CI」 | 「推门跑 typecheck/排版/CI 覆盖核对；夜跑跑 core/ui/plugin/dsh/remote」 |
  | `docs/development.md:47`、`:388` | 白名单在 `src/packages/host-stdio/index.ts` | 定义在 `src/core/host-methods.ts:25`，host-stdio 在 `:37` 只是引用判据 |
  | `docs/development.md:15-17` | 指向 `testing-101.md`、`testing-design.md`、`testing-detailed-design.md` | 删除这三行，或改成现存文件（`docs/development-log.md` 里有对应记录） |

- **怎么验收**：`node scripts/docs-check.mjs` 退出 0；把 `docs/development.md:47` 的路径改回 `host-stdio`，必须非零并指出该行；恢复后 0。挂 `check:all` 与推门 CI（纯文本，秒级）。
- **代价/风险**：约 150 行。风险：规则 ③ 的数字会频繁 WARN，如果噪音太大就把 ③ 降级为只打印、永不判红。

### 3.2 `AGENTS.md` 字数预算：给它一条门禁 [P1]

- **现状**：`AGENTS.md:66` 自己写着「全文 ≤2000 字；超了先搬家到子树文件，再压缩，最后抬上限并说明」，`AGENTS.md:67` 又写「规则配门禁，没门禁会变成摆设」。实测：全文 2302 字符（含空白），去掉空白 2001 字符——**按哪种口径都已经到线或超线**。全仓搜 `AGENTS.md` 的脚本只有测试在临时目录里写它（`env-cache-test.mjs:395-396`），没有一条量真实文件。
- **对标**：DSH 把这件事做成硬门禁——`scripts/doc-budgets.manifest.json:2` 给根 `AGENTS.md` 定 2080 词上限，`scripts/verify-doc-budgets.ts:42` 超一个词就失败，文件改名/删除也失败（`:36`）；抬上限必须同批改 manifest 与 `docs/AGENTS.md` 的目标值，还有真实提交留痕（`1a83d013f5`，理由写成「a too-low ceiling is a budget bug」）。
- **改什么**：新增 `scripts/doc-budget-check.mjs` + `scripts/doc-budgets.json`，先只登记三份：`AGENTS.md`（2000）、`docs/development.md`（1600 行）、`docs/bugs.md`（1000 行），口径与 `AGENTS.md:66` 一致按字符数（去空白）。**第一次提交必须先压 `AGENTS.md` 到 2000 以内**（现 2001，删一句「以上九节」之类的收尾话就够），或者把预算显式抬到 2100 并在这条提交里写明理由——两条路都行，但不能「规则写着 2000、文件是 2001 还没人知道」。
- **怎么验收**：`node scripts/doc-budget-check.mjs` 退出 0 并打印三个文件的实测值与上限；在 `AGENTS.md` 末尾加 50 个字，重跑必须非零并打印「超 N 字，先搬家/压缩，真需要就同批改 scripts/doc-budgets.json」。
- **代价/风险**：约 60 行。**真正的成本是后续每次加规则的摩擦**，所以初始只登记 3 份文件，不要一次把 13 篇 docs 全锁上。

### 3.3 规格 ↔ 测试台账最小版：12 条，不做 229 条 [P2]

- **现状**：规格文本很厚（`AGENTS.md` 70 行、`docs/development.md` 1519 行、`docs/plugin-development.md` 1357 行），但没有一处把「这条规格由哪条探针证明」写下来。唯一的对应关系是可执行的类型契约（`host-methods.ts:128` 的 `satisfies` + `:131` 的 `UnlistedInvokable` 反查，`ui-methods.ts:190`、`:235` 同理）。
- **对标**：ZCode 的台账是 `catalog（ID + 必须断言）→ matrix（ID + 覆盖状态 + 自动化缩写）→ 缩写表（→ spec 路径）→ spec 必须含 it/test 且不含 skip/only`，审计脚本四联校验（`scripts/audit-conversation-session-case-coverage.mjs:2089-2181`）；但它的代价明写在文档里：229 条例外 + 转正期不能挂 pre-push（`docs/testing/conversation-session-case-coverage-audit.md:25`）。
- **改什么**：新增 `docs/case-catalog.json`，**只登记 12 条**最贵的行为（每个内置工具 1 条 + 审批 1 条 + 压缩 1 条 + 会话恢复 1 条 + 遥控配对 1 条 + dsh 兼容 1 条），每条四个字段：`id`、`断言一句`、`probe`（探针文件名）、`spec`（哪份文档哪一节）。新增 `scripts/case-catalog-check.mjs` 只验两件事：`probe` 文件存在且被某个门禁收走、`spec` 文件存在。**不做**覆盖状态机、不做 `partial/failing` 三态。
- **怎么验收**：`node scripts/case-catalog-check.mjs` 退出 0 并打印 12 行；把某条 `probe` 改成 `nope-test.mjs`，必须非零。
- **代价/风险**：JSON 12 行 + 脚本 80 行。**风险是长到 100 条以后没人维护**，所以在脚本注释里写死：超过 30 条就重新评估要不要留这个台账。

### 3.4 接口契约：类型层已经够了，补一条运行时探针 [P2]

- **现状**：`INVOKABLE_METHODS`（`src/core/host-methods.ts:25`）已经在编译期双向强制——漏写一个方法会被 `UnlistedInvokable` 反查出来（`:131`、`:137`），拼错一个名字会被 `satisfies` 当场拦下（`:128`）。运行期还有一道闸：`host-stdio/index.ts:227-228` 对不在清单里的方法直接回 `协议不允许调用的方法：xxx`。但这条运行期拒绝**没有任何探针覆盖**（全仓搜「协议不允许调用」零命中）。
- **对标**：codex 的「生成物 + fixture 断言」思路（`schema_tests.rs:14-22`、`:33-36` 失败文案直接给修复命令）说明：编译期强制之后仍然要有一条用例证明「该拒的真的拒了」，否则降级改动无声通过。ZCode 的 `cli-lint-admission.mjs:4-8` 是同一思路的反向：门禁命令本身不许被改写绕过。
- **改什么**：不新建框架，只加 `scripts/protocol-whitelist-test.mjs`（30 行）：在临时 HOME 里 `createKernel()` 建一次运行时（照 `scripts/context-pipeline-test.mjs:32` 的写法），断言 ① `isInvokableMethod('subscribe') === false`（`subscribe`/`getSnapshot`/`exit`/`dispose` 四个被排除的都在里面，见 `docs/development.md:47`）；② 清单里每个名字在运行时对象上都是函数（证明类型声明与真对象没分叉）；③ 清单长度与 `host-methods.ts` 文件里 `'name'` 的计数一致（防有人用字符串拼路径绕过 `satisfies`）。
- **怎么验收**：`node scripts/protocol-whitelist-test.mjs`（先 `pnpm run build`）退出 0；把 `host-methods.ts:25` 里 `subscribe` 加进清单，重跑 `pnpm typecheck` 必须红（编译期兜住），探针本身也必须红（运行时兜住）。
- **代价/风险**：30 行、零风险。**这条不是「补能力」而是「补证据」**：能力早就有，缺的是证明它还在。

## 4 维度 4 追踪 / 日志 / 指标 + AI 闭环

### 4.1 四条流水补关联键：给轮次一个序号 [P1]

- **现状**：四份流水各有各的键，彼此对不上：

  | 流水 | 落点 | 现有键 | 缺什么 |
  | --- | --- | --- | --- |
  | 会话 jsonl | `~/.dsc/sessions/<cwd>/<uuid>.jsonl` | 文件名里的会话 uuid；`tool` 事件带 `callId`（`src/core/session.ts:235`、`:1016-1028`） | 没有轮次号：`core/events.ts:159` 的 `turn/start` 不带 id，`:160` 的 `turn/end` 只有 `reason` |
  | `usage.jsonl` | `~/.dsc/usage/` | 请求行有 `sid`（`usage-log.ts:42`），工具行有 `sid`/`n`/`ms`（`:68-76`） | 工具行写的时候 `event.callId` 就在手上却没落盘（`src/packages/agent/index.ts:142`）；请求行没有轮次 |
  | `audit.jsonl` | `~/.dsc/` | `id`（asked/decided 配对）与 `sessionId`（`audit.ts:44-45`、`:58`） | 没有轮次号 |
  | 日志 | `~/.dsc/logs/<日期>/*.jsonl` | `LogRecord` 只有 `t/lvl/name/sn/msg`（`src/packages/log/filter.ts:43-54`） | 连会话号都没有 |

  于是「这一轮花了多少 token / 跑了哪些工具 / 放了哪些授权」只能靠毫秒时间戳猜，日志与三者完全对不上。
- **对标**：ZCode 用「一次发送一个稳定 `observationId`，向下关联 command/input/query/turn/request 七个 ID」，并让 `traceId = observationId.replaceAll('-','')` 确定性派生（`packages/desktop/src/main/localTtftSpans.ts:11-12`、`docs/monitoring/ttft-stage-telemetry.md:22`）——跨进程不传上下文也能串一条链路；DSH 走反方向：`SessionEvent` 信封是 `{type, seq, time}`（`packages/core/session/src/types.ts:506-529`），靠 `(turn, step)` 元组加 `callId` 串，「Model-visible ⟺ logged」（`AGENTS.md:138`）。
- **改什么**：给 `turn` 加一个每会话单调递增的 `tn`（在 `src/packages/session-core/loop.ts:355` 的 `emit({ type: 'turn/start' })` 处自增，值挂到事件上），然后落进三份流水：① `tool/result` 事件与 `usage` 事件都带 `tn`；② `appendUsageRecord`/`appendToolRecord` 各加一个可选字段（`usage-log.ts:30`、`:68-76`，工具行同时补 `c: callId`，值在 `agent/index.ts:142` 现成）；③ `audit()` 的 `AuditRecord` 加可选 `turn`。日志行先不动（`LogRecord` 加字段会改落盘格式，留到下一批）。
- **怎么验收**：新增 `scripts/correlation-test.mjs`（临时 HOME + 假 stream）：跑一轮「模型回 tool_call → 工具 → usage」，断言 `usage.jsonl` 的请求行与工具行 `tn` 相同、工具行 `c` 等于会话 jsonl 里那条 `tool` 事件的 `callId`、`audit.jsonl` 里授权行的 `turn` 同上；再跑第二轮断言 `tn` 递增。命令 `node scripts/correlation-test.mjs` 退出 0。
- **代价/风险**：约 130 行改动 + 100 行探针。**风险**：`usage.jsonl` 是跨版本累积的流水，新字段必须可选、老行必须继续能读（`usage-log.ts:107-134` 的宽松解析已经做到了，别把校验写严）。**收益要说清**：没有 `tn` 时，「这一轮花了多少 token / 跑了哪些工具 / 放了哪些授权」只能靠时间戳猜；有了它，三条 grep 就能对上。

### 4.2 诊断包：日志源改成磁盘文件尾部 [P1]

- **现状**：`/doctor --bundle`（`src/packages/doctor/index.ts:2`、`:163-165`）声明取 300 行日志（`src/packages/doctor/bundle.ts:21` 的 `LOG_TAIL_LIMIT = 300`），实际调用 `log?.tail(300)`（`src/packages/doctor/index.ts:183`）；但 `tail` 的实现只从 **cordis 的内存环** `ctx.logger.buffer` 切片（`src/packages/log/index.ts:188-192`），又被 `TAIL_MAX = 200`（`:48`）截到 200 行——整条链路**从不读磁盘上已经落盘的日志**（`log/index.ts:185` 的 `file()` 只有 log 插件自己的命令与测试在调，doctor 没调）。结果是：① 声明的 300 行永远拿不到；② 用户「刚才卡了一下」之后重启，内存环已经空了，而磁盘上 `~/.dsc/logs/<日期>/` 的日志明明还在（`sink.ts:31-33`、`:157-173`，8 MiB 轮转、留 10 天）。诊断包在最需要它的时候给出的是一段空日志。
- **对标**：DSH 的反面教训正好是这条——它的运行日志只在 1000 条内存环里、不落盘（`vendor/cordis/src/logger.ts:195`、`:213-225`），唯一写文件的是启动崩溃报告（`apps/cli/src/startup-diagnostics.ts:58-62`）；codex 的 `/feedback` 相反，把持久化的 rollout 归档 + `codex doctor --json` 打成一个包（`codex-rs/feedback/src/lib.rs:53-54`），采的是磁盘数据不是内存态。
- **改什么**：`src/packages/doctor/index.ts:183` 改成优先读磁盘：用 `ctx.log.file()`（`log/index.ts:185`）拿当前文件路径，`readFileSync` 后取最后 300 行；文件不存在或读失败时才回落到 `tail(300)`，并在 bundle 里加一个 `logs.source: 'file' | 'memory'` 字段说明这次用的是哪个。行数口径统一成 `bundle.ts:21` 的 300（`log/index.ts:48` 的 200 上限不动，那是内存环的容量，是另一回事）。
- **怎么验收**：新增 `scripts/doctor-bundle-test.mjs`（临时 HOME）：写 400 行日志 → 跑 `buildBundle` → 断言 `logs.lines === 300` 且 `logs.source === 'file'`；清空内存环（`ctx.logger.buffer.length = 0`）后重跑，仍必须是 300 行 / `file`；删掉日志目录后重跑，必须回落 `memory` 且 `lines <= 200`。命令退出 0。
- **代价/风险**：约 50 行改动 + 80 行探针。风险：读文件要处理「日志文件正好被轮转/写到一半」，照 `usage-log.ts:511-516` 的做法保留残尾、解析失败就跳过。

### 4.3 轻量 traceId：从业务 id 派生，不引 W3C 传播 [P2]

- **现状**：全仓没有 trace/span。唯一的「追踪号」是给用户贴客服用的 provider 请求号，`http-debug.ts:24` 明说不猜 `x-trace-id` 这类内部链路号——注意这一行说的是**出站请求的响应头**，不是 numa 自己没有链路号。numa 的进程拓扑是「desktop main → 运行时子进程（MessagePort）→ 手机遥控（HTTP + WebSocket）」，host→runtime 每条 invoke 消息自带自增 `id`（`host-stdio/index.ts:57`），但没有任何地方把它和会话/轮次关联。
- **对标**：ZCode 的做法最适合 numa——`traceId` 不由 OTLP 上下文传递，而是从业务 id 确定性派生（`localTtftSpans.ts:11-12`），代价是 OTel 里父子关系丢失、查询要按「同 traceId 多 root」写（`docs/monitoring/local-ttft-queries.md:51`、`docs/monitoring/local-ttft-trace-reading.md:103`）；codex 走标准 W3C traceparent（`app_server_tracing.rs:125-141`），前提是它每条出站/入站都过 OTel 中间件，numa 没有这一层。
- **改什么**：在 4.1 的 `tn` 之上再定一条格式：`traceId = <session uuid 前 8 位>-<tn>`（16 进制，靠 4.1 已落盘的字段就能算出来），写进 `docs/development.md` 的「数据面」一节，并加一条 `scripts/trace-format-test.mjs` 断言 `formatTraceId(sessionId, tn)` 纯函数稳定。**不**接入任何 tracing SDK、**不**改协议消息、**不**引入父子 span。
- **怎么验收**：`node scripts/trace-format-test.mjs` 退出 0（同一输入恒定输出、不同 tn 不同输出）；`grep -n "traceId" docs/development.md` 能查到格式定义与三个使用场景。
- **代价/风险**：一个纯函数 + 10 行文档，约 30 行。**收益有限**：没有 span 就没有「哪个子步骤慢」的树；它解决的是「用户报某轮有问题时，一句话给出一个能在四份流水里 grep 的号」。如果 4.1 的 `tn` 没落地，这条不要单独做。

### 4.4 指标可断言：给 usage 行加契约探针，不搭 OTLP [P2]

- **现状**：指标只有 `usage.jsonl` 一处（`usage-log.ts:29-76`），字段靠写入端与读取端各自宽容处理。已有的口径测试是 `throughput-test.mjs`（四层断言，`:9-15`），但它测的是**读数算法**，不测「行本身的结构契约」——例如「工具行必须带 `n` 且不能带 `i/o`」「同一毫秒的两行必须能靠 `sn`/顺序区分」这类。
- **对标**：ZCode 用假 OTLP 接收器把「指标真的在报」变成 E2E 断言：起 loopback receiver 解 protobuf，断言 `explicitBounds` 等于 15 个桶边界、总 count 为 1、高基数键不出现在标签里（`scripts/ttft-otlp-receiver.mjs:1-22`、`packages/desktop/test/e2e/conversation-session/telemetry/conversation-session-ttft-stages.test.ts:161-169`）；codex 的对应约定是「缺测量记 `disabled`/`incomplete`，不补 0」（`codex-rs/analytics/src/turn_critical_path.rs:1-30`）——numa 的 `usage.jsonl` 已经是这个形状（`usage-log.ts:382-392` 只有拿到第一口才进解码期），缺的只是把形状钉住的用例。
- **改什么**：新增 `scripts/usage-contract-test.mjs`：① 用 `appendUsageRecord`/`appendToolRecord` 各写一条，读回后断言字段集合精确匹配（多一个字段就失败，逼着改字段时同批改契约）；② 写一条缺 `ft` 只有 `lm` 的行，断言 `foldSessionUsage` 不把它算进解码期（`usage-log.ts:382-392` 的「宁缺不假」）；③ 写一条半截 JSON 行，断言读回跳过且不崩。**不**引入 OTel：numa 没有 exporter，搭 receiver 是 0 收益。
- **怎么验收**：`node scripts/usage-contract-test.mjs` 退出 0；给 `UsageRecord` 加一个字段但不改探针，必须非零。
- **代价/风险**：约 100 行。风险：字段集合精确匹配会让每次加字段都红——这正是目的，但要在报错文案里写「同时改 `scripts/usage-contract-test.mjs` 的期望字段表」。

### 4.5 失败产物喂给 agent：扩两个只读入口，不建分析流水线 [P2]

- **现状**：agent 侧已经有一个只读的历史入口：`session_search` 工具（`src/packages/session-search/index.ts:122-140`，参数 `query`/`limit`/`include_archived`/`cwd`，结果用 `wrapUntrusted` 包起来当资料读，`:168`）。缺的是「读运行日志」和「跑体检」：`/doctor` 是给人敲的命令（`doctor/index.ts:163-165`），日志只有 `ctx.log.tail()` 这个插件内服务（`log/index.ts:184-196`），agent 两者都摸不到。
- **对标**：DSH 唯一明确给 agent 的可观测面是实验性 `tool-session-query` 的五个只读工具（`packages/experimental/tool-session-query/src/index.ts:51-54`）与 `tool-cordis` 的运行时巡检（`packages/extensions/tool-cordis/README.md:12`），`sessionQuery` 的错误是 17 个稳定码的封闭集合（`docs/subsystems/session-query.md:347-365`）——「给程序读」的标志是稳定错误码，不是漂亮报告。codex 那边这条链是断的：CI 失败的 fan-in 脚本只打印 `name: result` 然后 `exit 1`，没有任何「抓日志 → 归类 → 建议」的中间层（`.github/scripts/check_ci_results.py:24-28`）。
- **改什么**：① 把 `/doctor` 的体检结果抽成 `ctx.health.run()` 的只读工具 `diagnose`（风险级 `read`，参数只有 `section`），复用 `doctor/index.ts:94` 的 `createHealthRegistry()`；② 给 `session_search` 加两个参数：`type`（事件种类前缀，如 `tool`）与 `since`（ISO 时间），底层 `SessionIndex.search` 已经按行返回 `file:line`（`:70`、`:126`），只是过滤维度不够。**不**写任何「读日志 → 归类 → 建议修复」的自动分析脚本（codex 与 ZCode 都没有，见 §6 第 8 条）。
- **怎么验收**：新增 `scripts/tools-readonly-test.mjs`：断言两个工具都 `risk: 'read'`、参数 schema 里没有写路径/命令的入口、`session_search` 传非法 `since` 时报错而不是静默忽略；命令退出 0。
- **代价/风险**：约 180 行。**收益是「用户报障时 agent 能自己看现场」**，不改变产品行为。风险：`diagnose` 会暴露网络探测结果给模型，输出必须只给人读摘要、不含密钥（`bundle.ts:30` 的四条排除清单沿用）。

## 5 落地顺序（每周一批，批内按依赖排）

| 批次 | 内容 | 批内依赖 | 出口条件 |
| --- | --- | --- | --- |
| 第 1 周 | **P0 三件 + 文档改口**：`check-core-boundaries.mjs`（2.2）→ `probe-inventory-check.mjs`（1.1）→ `ci-coverage-check.mjs`（2.1）→ 改 `AGENTS.md:7` 与 `docs/development.md:47`、`:388`、`:15-17` | 1.1 要在 2.2 之后（复用同一套说明符正则）；2.1 最后做（它要核对前面几条是否已进 CI） | 三条新命令本地退出 0；`check:all` 仍绿；推门 CI 加一步后绿 |
| 第 2 周 | **关联键 + 诊断包**：4.1 的 `tn`/`callId` 落盘 → `correlation-test.mjs` → 4.2 改 doctor 日志源 → `doctor-bundle-test.mjs` | 4.2 与 4.1 无依赖，可并行；两个探针都按 `<话题>-test.mjs` 命名自动进门禁 | 两条探针进 `check:core` 后全绿；`usage.jsonl` 老文件仍能读（用现有 `throughput-test.mjs` 验） |
| 第 3 周 | **CI 夜跑补齐 + 钩子 + 发布 preflight**：2.1 ②（夜跑加 plugin/dsh/remote）→ 2.3 钩子 → 2.4 preflight + runbook | 2.3 的钩子里放 2.2/1.1/`check:style --changed`，所以必须在第 1 周之后 | GitHub 手动触发夜跑一次全绿；`git commit` 被三条检查拦住过一次 |
| 第 4 周 | **性能基线 + 文档门禁**：1.2 `perf-bench.mjs --write`（只出数）→ 3.1 `docs-check.mjs` → 3.2 `doc-budget-check.mjs`（先压 `AGENTS.md`）→ 1.3 `bugs-check.mjs` | 3.1 必须在把三处漂移改完之后；1.2 的 `--check` 延到第 6 周 | `docs/baseline/perf.json` 入库；`docs-check` 与 `doc-budget-check` 进 `check:all` 后全绿 |
| 第 5–6 周（可选） | 1.2 开 `--check` 判红 → 1.4 上下文快照 → 1.5 异常/边界 24 格（加到 1.1 的 `probe-inventory-check.mjs` 里）→ 3.3 台账 12 条 → 4.4 usage 契约 → 4.5 两个只读入口 | 1.2 判红要看前两周的波动幅度再定容差；1.5 必须在第 1 周的 1.1 落地之后；4.5 与 4.1/4.2 无依赖，可单独做 | 夜跑连续 5 天不 flake 才把它变成判红项；1.5 的 `--matrix` 与 4.5 的只读工具探针都退出 0 |

不成批、随时可做的：3.4 接口契约探针（30 行）、2.5 工作区干净检查（2 行 YAML）、4.3 traceId 格式（30 行）——这三条做完不影响别人。

每批的通用出口条件（缺一条就不算完）：① 新增脚本自己先被 1.1 的台账收走（否则又造一条孤儿）；② `pnpm run check:all` 绿、探针总数只增不减（当前 208 条 `*-test.mjs` + 143 个包级用例）；③ 本批不许顺手改产品行为，行为改动单独开一批；④ 每周批次结束时把「跑过 / 没跑过」写进交接（`AGENTS.md:21`、`:47` 的规矩），没跑的写「没跑」。

## 6 不要抄的部分

1. **DSH 的 perFile 100% 覆盖率门禁**（`vitest.config.ts:419-431`）。numa 的测试是 208 个 spawn 出去的 `.mjs` 探针（`_check-runner.mjs:109-118`），不是单进程 runner，聚合覆盖率得先重构整个测试带；683 个受跟踪 TS 文件、14 万行，做到 100% 是几个月的事。而且 DSH 自己的复盘就写了「100% 行覆盖下功能全坏」（`docs/postmortem/0001-acp-default-export-drops-inject.md:98`）。
2. **codex 的 1764 个上下文快照 / ZCode 的逐字节 SHA-256 定格**（`codex-rs/core/tests/common/context_snapshot.rs:1-5`、`docs/performance/v4-conversation-cold-hydration.md:280-282`）。numa 只有 2 个文件用快照，快照基建 `_testkit.mjs:307-324` 是整份字符串比对；铺到 1764 条要有 insta 那套 normalize + accept 工具链。只加 1 条（1.4）就够，收益是「整份请求有定格」，不是覆盖面。
3. **ZCode 的 2359 行 `architecture-policy.yaml` + 229 个模块登记**（`architecture-policy.yaml:1836-1841`）。numa 的依赖方向判据只有一份实现（`plugin-dep-graph.mjs:1-25`），两个包闸共用——这已经是最优形状；把 93 个包登记进 policy 的维护成本远超收益（ZCode 自己还需要 `unmanaged-new-file` 兜底，见 `violations.mjs:89-112`）。
4. **DSH 的 `run-gates.ts` 19 个门禁聚合**（`scripts/run-gates.ts:19-38`）。numa 的 `check:all` 是 `package.json:40` 六段串行，够用；写调度器的成本是自举（1762 行 + 依赖图校验），换来的只是并发与失败传播——numa 2 个 workflow，不划算。
5. **codex 的 Bazel / Cargo 双写一致性脚本**（`verify_bazel_clippy_lints.py:30-36`）。这条解决的是「同一份规则写在两套构建系统里」；numa 只有一个 `tsc`，没有第二套构建，抄过来没有对象。
6. **ZCode 的服务端灰度 + release API `status=3`**（`docs/desktop-ci-cd.md:28`）与 **DSH 的 `desktop-rollout.yml:12-16` 按比例放量**。numa 桌面端连更新通道都没有（`electron-builder.yml` 无 `publish` 段、`release.yml:142` 是 `--publish never`）；先建更新通道才有灰度，倒过来做是空中楼阁。第 2.4 条只补 preflight 与人工回滚手册。
7. **DSH 的 43 项 `doc-sync` 叶子门禁**（`scripts/run-gates.ts:844-907`）。numa 的 docs 是 13 篇、1519 行的开发手册规模，先把已知 3 处漂移修掉 + 1 条链接/命令存在性检查（3.1）就覆盖了 80% 的漂移形态；43 项是按「双语 + 生成物 + 类型粘贴 + 包 README 契约」长的，numa 这四样都没有。
8. **「读日志 → AI 归类 → 建议修复」的自动分析脚本**。这是三家共同的空白：codex 的触发器已被移除（提交 `aa5fc5855d`），ZCode `scripts/` 下搜 AI 分析脚本零命中（唯一命中是品牌词残留检查），DSH 只有文本流程（`dsh-pre-push-checks` skill）没有代码。numa 只做「把数据摆到 agent 面前」（4.5），不假装能自动定位。
9. **W3C `traceparent` 全链路传播**（codex `app_server_tracing.rs:125-141`）。numa 的三个进程都在本机、协议自己定（`host-stdio/index.ts:57` 的自增 `id`），没有中间件总线；为了一条链路引入 OTel SDK 与 header 注入，收益不如业务 id 派生（4.3）。

## 7 需要用户拍板的 3 个问题

1. **CI 预算给到多少？** 第 2.1 条要把 `check:plugin`、`check:dsh`、`check:remote` 搬上夜跑。我不知道它们各自要跑多久（按纪律没跑构建），只能先手动触发一次计时。可选：① 全加夜跑（最完整，单次可能 30 分钟以上）；② 只加静态四条 + `check:dsh`（`check:remote` 起真宿主，最容易因环境红）；③ 维持现状，只做 `ci-coverage-check` 把「没跑」写成台账。**我推荐 ②**，代价是远程闸仍然只靠人记。
2. **性能基线要不要判红？** 判红（第 1.2 条的 `--check`）能当天发现回归，代价是每季度可能要调一次容差、偶尔要认一次 flake；不判红就只出数，靠人看图。**我推荐先跑两周 `--write` 再定**，因为 numa 没有独占 runner，DSH 那套「×2×1.25」是给固定机器写的。
3. **桌面端要不要做自动更新？** 现在用户只能手动下载安装包（`release.yml:148-154`）。做自动更新 = electron-updater + `latest.yml` 上传 + 签名 + 灰度 + 回滚，按 DSH 那份的量级至少 2–3 周，并长期维护 feed。可选：① 不做，长期手工安装（第 2.4 条只补回滚手册）；② 做，但只做 Windows 全量更新、不做灰度。**我推荐 ①**，因为 0.9.x 还没打 tag（`git tag` 最新 `v0.8.1`），发版节奏本身还没稳住。

**本次没验的 4 件事（不要当成已知）**：① `check:plugin` / `check:dsh` / `check:remote` 的实际耗时——按任务纪律没跑构建，第 2.1 条的 CI 预算是估不出来的，必须先手动跑一次计时；② GitHub 上夜跑的真实时长与 flake 率——仓库里没有历史记录；③ `check:remote` 在 Ubuntu runner 上能不能过——它起真 headless 宿主（`remote-e2e.mjs:1-30`），我只读了代码没跑；④ 那 5 条不在 `check-p0.mjs:47-68` 与 `package.json:26-42` 里的 `*-check.mjs`（3 条正文点名的孤儿 + `_market-source-check.mjs`、`_market-speed-check.mjs`）是否本来就是手工工具——我只能证明「没有任何门禁（CI 或探针聚合脚本）引用它们」，作者意图查不到（`development-log.md` 里只有零散提及）。
