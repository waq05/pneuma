# numa（Pneuma）现状能力盘点

对象：`D:\dsc`，分支 `fix/sandbox-fold-injection` @ `8baaf5d9`。本文只记「现在有什么、在哪、怎么跑」，不给改进建议。

## 0 一句话结论

- **测试与基准**：测试带已经分三层（仓库级探针 125 条 + 包级用例 143 个文件 + 真机截图脚本 113 个），由「文件名即门禁」的自动发现统一收口；但**没有任何性能阈值门禁**，性能数字全是人工手跑读出来的。
- **规范/质量/CI-CD**：CI 只有「推门（typecheck + 排版）」和「夜跑（内核 + 界面探针）」两档，插件闸、DSH 兼容闸、P0 闸都不在 CI 上；格式检查是自己写的一百多行脚本，不引 Prettier / ESLint，也没有 git hook。
- **规格**：规格文本很厚（`AGENTS.md` 70 行 + `docs/*.md` 数千行），其中只有「依赖方向、包标准、协议白名单」被真正脚本化或类型化，其余靠嘱咐。
- **追踪/日志/指标**：日志、会话、用量、审计四份流水都落盘且字段明确，`/doctor` 能出一条命令的体检与诊断包；但没有 trace id / span 这条链路，也没有崩溃或远端遥测。

明显缺口（只点事实，不谈怎么补）：
1. 性能没有入库基线数字，也没有一条命令能判「这次比上次慢」。
2. 三层铁律第 1 条（`src/core/` 不出现 ink/electron/react）找不到对应的检查脚本，只有 tsconfig 的间接限制。
3. `AGENTS.md:7` 写「全量 `pnpm run check:all` 归 CI」，但 `verify.yml` 里没有 `check:all`，也没有 `check:plugin` / `check:dsh` / `check:remote` / `check:p0`。
4. `check:core.mjs` 头注释说 49 条、正文说 84 条，按命名实测 125 条，注释没跟上。
5. 发布链路没有灰度 / canary / 回滚脚本，回滚只能靠重打旧 tag。
6. 全局没有 trace id：`src/core/http-debug.ts:24` 明确写「不猜 `x-trace-id` 这类内部链路号」。

## 1 测试与基准（现状）

### 1.1 三条测试带

| 带 | 位置 | 谁跑 | 规模（实测） | 判据 |
| --- | --- | --- | --- | --- |
| 仓库级探针 | `scripts/*-test.mjs`、`scripts/*-e2e.mjs` | `check-core.mjs` / `check-ui.mjs` 自动发现 | 208 个 `*-test.mjs`，其中 `ui-*` 83 个；`ui-*-e2e.mjs` 7 个 | 退出码 |
| 包级用例 | `src/packages/<id>/tests/*.test.mjs` | `scripts/package-tests.mjs` | 93 个包、143 个 `.test.mjs` | 退出码 |
| 真机 / 打包验收 | `desktop/shots/*.mjs` | 人手动跑 | 113 个 `.mjs`（整个目录 1000 个文件，截图产物也在里面） | 人看截图 / 脚本自报 |

自动发现是硬规则，写在 `scripts/_check-runner.mjs:95-100`：扫 `scripts/` 目录、按后缀收文件。因此**新探针只要命名成 `<话题>-test.mjs` 就自动进门禁，不用改 `package.json`**（`check-core.mjs:11-12` 把这句写成了动机）。

分层靠文件名，不靠目录：`ui-*` 归界面那档，其余归内核那档（`check-core.mjs:25`、`check-ui.mjs:40`）。界面档再按「要不要真 Chromium」切两档，判据是 `-e2e.mjs` 后缀加一个历史例外 `ui-cordis-test.mjs`（`check-ui.mjs:32-33`）——按此规则，默认档 82 条、e2e 档 8 条。`scripts/test/` 这个目录不存在，只有 `scripts/fixtures/`（一份 `session-replay.jsonl`）。

### 1.2 统一入口

| 入口 | 文件 | 跑什么 | 备注 |
| --- | --- | --- | --- |
| `check:core` | `scripts/check-core.mjs` | 非 `ui-` 的 `*-test.mjs`，按命名实测 125 条 | 注释自述「49 条」/「84 条」，两处不一致（`:2`、`:11`） |
| `check:ui` | `scripts/check-ui.mjs` | `ui-*` 的 `-test` / `-e2e` | 默认档纯 Node，`--e2e` 要真 Electron |
| `check:p0` | `scripts/check-p0.mjs` | 16 条手挂清单（`:47-68`） | 有意不进 `check:all`，因为依赖本机环境（`:5-7`） |
| `check:plugin` | `package.json:39` | 8 个脚本：包模型闸、包标准闸、包级用例、清单快照、模型/列表/组合/换装 | 其中 `package-tests.mjs` 一层里再起 143 个进程 |
| 公共壳 | `scripts/_check-runner.mjs` | 发现 → 逐条 spawn → 汇总 | 单条超时默认 300 s（`:146`）；子进程统一 `--import` 挂 i18n 别名（`:109-112`） |
| 断言工具 | `scripts/_testkit.mjs` | 假 ctx、装插件、跑命令、快照、会话重放 | `createFakeContext` 一次铺齐常用服务面（`:64-146`） |

纪律写得很明确：**判定只看退出码**，探针自己打印的「N PASS / M FAIL」只当注释（`_check-runner.mjs:5-7`、`package-tests.mjs:11-12`）。失败时统一贴每条最后 40 行（`_check-runner.mjs:155-161`）。

### 1.3 假 LLM

`scripts/_fake-llm.mjs` 是一个**进程内本地 HTTP 服务**，监听 `127.0.0.1:17399`，只会说 OpenAI SSE（`:142-178`）。分派不看轮次计数，看请求历史形状：

- 历史里没有 assistant 的 `tool_calls` → 回一个工具调用（默认 `bash` 写隔离 HOME 下的探针文件，`:104-125`）；
- 已经有 `tool_calls` → 回一段正文，按 12 字一块慢慢吐（`:127-140`）。

三个环境变量调形状：端口、正文前延迟（默认 8000 ms，留出「回合进行中」的窗口给排队/插话测试）、是否把请求日志落文件（`:14-22`）；`DSC_FAKE_LLM_TOOL` 可以点名要发哪个工具（`:87-102`）。

**故障注入没有集中机制**：这个假端点只会「正常回」，超时/错误场景由各探针自己造假 stream 或假端点（例：`scripts/throughput-test.mjs:49-65` 自带一个 `makeAgent({ stream })`；`desktop/shots/_b9-fake-llm.mjs`、`_batch7-fake-llm.mjs` 各带一份）。下划线前缀是标记：`_` 开头的不会被电池收走（`_fake-llm.mjs:6`）。

### 1.4 快照与回放

- 快照：`_testkit.mjs:307-325` 的 `snapshotJson(file, actual)`，缺文件时要求 `UPDATE_SNAPSHOTS=1` 首生成，比对是整份字符串相等。仓库里两份：`scripts/session-replay.snapshot.json`、`src/packages/log/tests/log-record.snapshot.json`。
- 回放：`_testkit.mjs:236-295` 的 `replaySession(fixture)`——临时 HOME、改写 fixture 的 `cwd`、`createKernel({ resumeSessionPath })` 之后比对状态键与日志记录序列。用例是 `scripts/session-replay-test.mjs:24-39`（7 条断言 + 一份快照）。

### 1.5 性能基准

**没有 benchmark 工具、没有入库基线、没有性能回归门禁。** 搜 `scripts/*.mjs` 里的 `bench` / `p95` / `benchmark` 无命中。现有的是三类人工读数：

- `scripts/throughput-test.mjs`：不是压测，是**口径测试**（输出 tok/s 与首字延迟的算法对不对），自带假 stream（`:72-80`），跑在临时 HOME（`:27-30`）。
- `desktop/shots/_perf-stream.mjs`：假模型连做 20 轮造长回合，用 `requestAnimationFrame` 采帧间隔，输出 `p50` / `p95` / `over50`（`:1-16`）；同一条脚本改前改后各跑一次人肉比。
- `desktop/shots/load-bench.mjs`：只读量 `Session.load` + `replayHistory` 的真实开销（`:1-9`）。
- 阈值只存在于个别视觉脚本的采样下限里（`_verify-jitter.mjs:41-42`、`:440` 要求 `frames ≥ 120`），都是手跑、不进 CI、结果不落库。

### 1.6 回归沉淀

`docs/bugs.md` 是缺陷台账，650 行，11 条。规矩写在 `:3-4`：编号递增、**只增不删**，修好后改状态并补修复提交与验收命令，正文不抹掉。骨架字段固定（`:10-33`）：状态 / 严重度 / 发现（日期、版本、构建方式）/ 影响 / 复现（尽量给一条探针命令）/ 期望 / 实际 / 证据 / 初步定位 / 修复方向 / 验收。另有一张索引表（`:39-51`）。

用例与缺陷的关联方式是**手写**，不是元数据：BUG-0001 的验收写「`node desktop/shots/_diag-bash-sandbox.mjs` 两轮都出现工具卡」(`docs/bugs.md:98`)。最近 20 条提交里 10 条动了探针文件；7 条 `fix` 与 1 条 `refactor` 是同批改代码 + 改探针（`git log -20 --name-only`，例：`27b1b160`、`66e71e49`、`b4ec8ebf`、`d1dc5534`、`5bbc4d59` 都改 `scripts/sandbox-win-token-test.mjs`）。docs 提交会单独标「BUG-0004 标已修」(`1182ea2b`)。

## 2 规范/质量/CI-CD（现状）

### 2.1 `package.json` scripts 全清单（`package.json:26-42`）

| 分组 | 命令 |
| --- | --- |
| build | `build`（tsc + 两个产物脚本）、`dev`（tsc --watch）、`build:ui`、`ui:serve` |
| check | `typecheck`、`check:style`、`check:core`、`check:ui`、`check:ui:e2e`、`check:ui:list`、`check:plugin`、`check:dsh`、`check:remote`、`check:p0`、`check:all` |
| release | 根 `package.json` 里没有发布脚本；发版走 `sync-versions.mjs`（版本对齐用）+ CI |

`check:all` 是六段串联：`check:style && check:plugin && check:ui && check:dsh && check:core && check:remote`（`package.json:40`）。**它不含 `check:p0`。**

### 2.2 各闸查什么

- **`check:style`**（`scripts/style-check.mjs`）：不引第三方格式化工具，四条硬失败——行首缩进有制表符、行尾空白、文件开头 BOM、同文件混用 CRLF/LF（`:16-20`）；整篇 CRLF 只警告（`:22-25`）。扫 `src`、`ui-shell/src`、`desktop/src`、`remote-web/src`、`scripts`、`.github`（`:40`），支持 `--changed` 只看改动（`:76-90`）。不上 Prettier / ESLint 的理由写在 `:5-12`（448 个源文件手写排版，整仓重排会让 git blame 作废）。
- **`plugin-model-check.mjs --strict`**：六项——包清单位置、行 id 唯一、`src/host/kernel.ts` ≤ 120 行且不 import `src/plugins/*`、依赖方向、lib 产物、profile 模板（`:8-17`）。
- **`plugin-standard-check.mjs`**：八条硬项（字段齐全 / exports 键集 / 清单本地化 / patch 行 / 入口导出 / 依赖方向 / order 不撞号 / README 两段 + `tests/` 至少一个 `.test.mjs`，`:8-26`）。
- **`plugin-dep-graph.mjs`**：依赖方向的**唯一判据实现**，两个包闸共用（`:1-25`）：功能包 → 库包允许；功能包 → 功能包、库包 → 任何包、`core` → 任何包都算越界；2026-11-09 补了「相对路径 import 也算」的盲区。
- **`check:dsh`**：7 个脚本串跑（`package.json:34`），验 dsh 兼容层的模块解析、会话桥、LLM 事件、合成包/真包挂载。
- **`check:remote`**：`scripts/remote-e2e.mjs`，隔离 HOME 里真起 headless 宿主，走 HTTP 配对 + WebSocket 遥控全链（`:1-30`）。
- **`check:p0`**：16 条定点探针，手挂清单、平台条件跳过、输出写临时文件（避开受限环境管道 EPERM，`:24-25`）。

### 2.3 CI 的 job 与触发

`.github/workflows/verify.yml`：

| job | 触发 | 内容 |
| --- | --- | --- |
| `core` | 每次 push / PR | `pnpm typecheck` + `pnpm run check:style`（`:36-53`） |
| `ui` | 每次 push / PR | `ui-shell` 目录下 `pnpm typecheck`（`:55-71`） |
| `desktop` | 每次 push / PR | `pnpm install --ignore-scripts` → `pnpm build` → `desktop` 目录 `pnpm typecheck`（`:73-94`） |
| `probe` | **只有 `schedule` / `workflow_dispatch`** | `pnpm build` → `check:core` → `ui-shell build` → `check:ui`（`:96-122`）。`if:` 在 `:99` |

触发定义在 `:22-28`：push、pull_request、每天 18:00 UTC 定时、手动；并发按分支取消上一次（`:31-33`）。

`.github/workflows/release.yml`：

| job | 触发 | 内容 |
| --- | --- | --- |
| `verify` | 推 `v*` tag 或手动 | tag / 根 / desktop / ui-shell **四方**版本对账（`:38-47`），再跑一次 `build:plugins` 验插件 peer 区间（`:50-54`） |
| `npm` | 仅 `v*` tag | `pnpm build` → `npm publish`；未配 `NPM_TOKEN` 时如实跳过并警告（`:75-86`）→ 轮询 5 分钟核对 npm 上的版本（`:87-104`） |
| `desktop` | tag 或手动 | 先 build 内核 + 壳 + 远程页（`:119-130`），再 `electron-vite build` + `prepare-runtime` + `electron-builder --publish never`（`:131-142`）；tag 触发时发 GitHub Release（`:148-154`），手动触发只上传 artifacts（`:155-160`） |

由此推出的事实：**推门只挡编译与排版**；插件闸、DSH 兼容闸、远程闸、P0 闸、`check:all` 都不在 CI 上（对照 `AGENTS.md:7` 的说法，见第 3 节）。

### 2.4 三处 typecheck 的关系

| 位置 | 管什么 | 关键点 |
| --- | --- | --- |
| 根 `tsconfig.json` | `src/**` 全量，`strict`，`outDir: lib` | `include: ["src"]`（`:28`），但 `exclude: ["src/packages/*/ui/**"]`（`:31`）——界面半是浏览器代码，根这份没有 DOM 库 |
| `ui-shell/tsconfig.json` | 壳本身 + `../src/packages/*/ui` | 有 `DOM` 与 `jsx`（`:4`），`noEmit`（`:9`），路径别名把 `@dsc/ui-*` 指回 `src/packages/*/ui`（`:29`） |
| `desktop/tsconfig.json` | 只做 references 转发到 `tsconfig.node.json`（`:3`） | `tsconfig.node.json` 只 include `electron/**/*.ts` + `electron.vite.config.ts`，paths 指向 `../lib/*`，所以 CI 里必须先 `pnpm build` 再 typecheck（`verify.yml:88-94`） |

三处由根 `package.json` 的 `typecheck`（根）、`desktop/package.json:10`、`ui-shell/package.json:9` 各跑各的，没有一条命令同时跑三处；CI 用三个 job 并行。

### 2.5 lint / format / hook

- **没有 lint**：`package.json` 依赖里没有 eslint / oxlint / biome（`:43-81`）；仓库根也没有对应配置文件。
- **没有格式化器**：不引 Prettier，理由见 `style-check.mjs:5-12`；编辑器口径写在 `.editorconfig`（2 空格、LF、去行尾空白），行尾由 `.gitattributes:8` 的 `* text=auto eol=lf` 兜底。
- **没有 git hook**：`git config core.hooksPath` 为空，`.git/hooks` 下只有 sample；没有 husky / lefthook（根目录与 `package.json` 都搜不到）。所以「提交前跑什么」全靠人记，或靠 CI 事后拦。

### 2.6 版本、发布与回滚

- 版本三处 package.json 同版：根 `0.9.1`（`package.json:3`）、`desktop/package.json:3`、`ui-shell/package.json:3`。但 **git tag 最新只到 `v0.8.1`**，`CHANGELOG.md` 顶部还挂着「## 未发布」——0.9.x 尚未打 tag。
- 包版本对齐有专门脚本：`scripts/sync-versions.mjs` 把 93 个包的 `version` 对齐到根（`:2`、`:20-35`），默认只报差异，`--write` 才写盘（`:9-10`）。
- 桌面打包：`desktop/electron-builder.yml`，target 是 `nsis` + `portable`（`:29-38`），`asar: true`（`:23`），`afterPack` 钩子（`:22`），只留中英两份 Electron 语言包（`:25-27`），`electronDist` 指向本地 `node_modules/electron/dist`，不从 GitHub 下载。
- 回滚手段：仓库里**找不到发布回滚脚本或灰度开关**。能找到的都是运行期回退：界面壳 cordis 装载的 `globalThis.__DSC_CORDIS_PROBE__ = 'none'` 整体退回旧退订账本（`docs/development.md:207-210`）、`plugins.json` 的 `history` 版本记录用于插件配置自动回滚（`docs/development.md:466`）、会话删除实为回收站（保留 30 天，`docs/development.md:474`）。

## 3 规格（现状，含「强制/嘱咐」对照表）

### 3.1 各文档管什么

| 文档 | 行数 | 管什么 |
| --- | --- | --- |
| `AGENTS.md` | 70 | 项目提示词：仓库是什么、两种指令、五道闸、判据、验证面、派活、危险动作、提交、本文怎么改 |
| `docs/development.md` | 1274 | 开发手册：运行时分层图、三条铁律、仓库地图、三条启动链路、cordis 装配规则、契约层与协议、`~/.dsc` 数据面 |
| `docs/plugin-model.md` | 378 | 插件模型契约：一个功能 = 一个包、package.json、行、解析、版本闸、界面半边、失败分级 |
| `docs/plugin-development.md` | 1113 | 插件开发说明书：快速上手、MUST/NEVER、解剖、服务 API、事件、示例、交付前验证清单 |
| `docs/superagent-design.md` | 1270 | superagent 接入的详细设计与开发规划（目标、架构、包结构、数据模型、权限、界面） |
| `docs/ui-design.md` | 614 | 界面规范：七条设计原则、令牌、原语、布局、聊天/工具行、反馈、动效、键盘 |
| `docs/presets.md` | 108 | 模式（Agent 预设）：出厂四个模式、可去提示段、工具黑名单、四条硬规矩 |
| `docs/dsh-plugin-porting.md` | 228 | dsh 插件适配指南：判定流程、映射表、实测坑、验证清单、边界——**是排障型文档，不是诊断工具** |

### 3.2 强制 vs 嘱咐

| 约束 | 性质 | 谁在管 |
| --- | --- | --- |
| 依赖方向（功能包→库包允许，其他越界） | **强制** | `plugin-dep-graph.mjs` + 两个包闸，`check:plugin` 一跑就红 |
| 每个功能包字段 / exports / patch 行 / order / README + tests | **强制** | `plugin-standard-check.mjs` 八条 |
| `src/host/kernel.ts` ≤ 120 行、不 import `src/plugins/*` | **强制** | `plugin-model-check.mjs:13` |
| 协议白名单（`INVOKABLE_METHODS`） | **强制（类型层）** | 清单 `satisfies` + `UnlistedInvokable` 反查，漏写编不过（`src/core/host-methods.ts:22`、`:128`、`:131`）；运行时再判一次（`src/packages/host-stdio/index.ts:227`） |
| 界面通道白名单（`UI_METHODS`） | **强制（类型层）** | 新方法不进白名单也不进排除清单就编不过（`src/core/ui-methods.ts:218`） |
| 排版四条（tab / 行尾空白 / BOM / 混用行尾 / 末尾换行） | **强制** | `check:style`，CI 推门就跑（`verify.yml:52-53`） |
| 探针命名决定归哪道闸 | **强制** | `_check-runner.mjs:95-100` |
| 插件清单快照（55 插件 / 24 分区 / 19 界面单元） | **强制** | `plugin-inventory-check.mjs` 逐项 diff，不一致就红（`docs/development.md:186-187`） |
| 三处 typecheck | **强制** | CI 三个 job |
| 版本四方对齐（tag / 根 / desktop / ui-shell） | **强制** | `release.yml:38-47`（只在发版时跑） |
| `src/core/` 不出现 ink / electron / react | **嘱咐** | `AGENTS.md:6`、`docs/development.md:45-46`；**没找到检查脚本**，只有根 tsconfig 没有 DOM 库这种间接约束 |
| 新功能挂 cordis 扩展点、不改 `session-core/loop.ts` | **嘱咐** | `AGENTS.md:6`、`docs/development.md:50-51`；没有脚本查 `loop.ts` 是否被改 |
| 五道闸（看现场 / 出方案 / 等批准 / 拆批 / 交付） | **嘱咐** | `AGENTS.md:15-21` |
| 判据「话要能验」「只有退出码算数」 | **嘱咐** | `AGENTS.md:23-33` |
| 验证面按改动选跑哪套 | **嘱咐** | `AGENTS.md:35-41`；且 `:7` 说「全量 check:all 归 CI」与 `verify.yml` 实际不符 |
| 用临时 HOME 自检、证据配得上改动面 | **嘱咐** | `AGENTS.md:41`；多数探针确实这么做了（`throughput-test.mjs:27-30`） |
| 提交前缀、分支走向 | **嘱咐** | `AGENTS.md:57-61`；没有 commit-msg hook |

机器强制的部分有一个共同形状：**把判断写成纯函数或类型，让编译器/脚本替你判**。典型是 `INVOKABLE_METHODS` 的 `satisfies` 写法——拼错一个字母当场报错，而不是运行时「协议不允许调用」。

### 3.3 规格与代码一致性

- 有脚本化架构约束：就是 3.2 里那四个（依赖方向、包标准、包模型、清单快照），加上类型层的两份白名单。
- 但规格文本本身**没有机器校验**：`docs/**` 不受任何门禁（`AGENTS.md:40` 明写「文档没门禁，自己校对」）。
- 因此已经出现口径漂移：
  - `docs/development.md:46-48` 说白名单在 `src/packages/host-stdio/index.ts`，实际定义在 `src/core/host-methods.ts:25`，host-stdio 只是 import 判据（`host-stdio/index.ts:37`）；
  - `docs/development.md:8-16` 的索引表指向 `docs/archive/harness-benchmark-roadmap.md`、`docs/testing-101.md`、`testing-design.md`、`testing-detailed-design.md`，这些文件在当前树里不存在；
  - `AGENTS.md:8` 说版本三处对齐，`release.yml:38-47` 实际是四方（多一个 ui-shell）；
  - `check-core.mjs` 的注释数字（49 / 84）与实际 125 条不一致。

### 3.4 `docs/baseline/` 与 `docs/code-review/` 是什么

- `docs/baseline/`：插件清单快照。两份 `0.8.1/inventory.json`、`0.9.0/inventory.json`，格式是 `{ version, plugins: [{ file, name, enabled, toggleable, source, settingsSection, bundle }] }`。作用是给 `plugin-inventory-check.mjs` 做逐项 diff，改完清单 `--write` 重写（`docs/development.md:186-187`）。
- `docs/code-review/`：一次性审查产物。目录下只有 `2026-11-09/ARCHITECTURE.md`（「架构优化方案（基于 2026-11-09 审查，尚未动代码）」），正文引用的 `90-global-evidence.md` 同目录下不存在。它是一份方案文档，不是门禁。

## 4 追踪/日志/指标（现状）

### 4.1 日志

- 落盘：`~/.dsc/logs/<日期>/`，**按天分目录、一个进程一份 JSONL、单文件写满 8 MB 轮转**（`src/packages/log/sink.ts:2`、`src/core/log-config.ts:48-52`）。
- 格式：一行一条 JSONL；`filter.ts` 做脱敏与消息渲染，记录里带 `lvl`（`src/packages/log/filter.ts:47`、`:64`）。
- 级别四档：`error` / `warn` / `info` / `debug`（`src/core/log-config.ts:21`），设置里另可选 `off`（`src/packages/log/index.ts:45`）。
- 上限：单文件 8 MiB、保留 10 天、总量 64 MiB，都能在设置里改（`log-config.ts:48-53`、`docs/development.md:522`）；`DSC_LOG` 环境变量优先于设置，用于排障（`log-config.ts` 的 `readLogConfig` 注释）。
- 为什么同步写：崩溃时只有同步 IO 来得及把最后一行送出去（`sink.ts:4-6`）；用 100 ms 批量攒（`:28` 附近 `FLUSH_EVERY = 64`）。

### 4.2 会话数据

- 位置与格式：`~/.dsc/sessions/<cwd 压缩名>/<uuid>.jsonl`，append-only，恢复靠重放（`docs/development.md:470`）。
- 事件种类（`docs/development.md:531-544`）：`meta` / `user` / `assistant` / `tool` / `summary` / `state` / `rewind` / `note`。`meta` 是第一行，重写时保留。
- **没有格式版本号**，这是明写的取舍（`docs/development.md:528-529`）——所以改事件种类没有加载期检查兜底。
- 旁路文件：`sessions/meta.json`（归档/置顶/改名）、`.last-session` 指针、`sessions/.archived/`、`.trash/`（30 天后才扫，`docs/development.md:472-474`）。
- 能回放：`_testkit.replaySession` + `session-replay-test.mjs` 是自动断言；能查询：session-search 包有倒排索引 `cache/session-index.json`（`docs/development.md:484`），带 `version`，是旁路缓存。
- 审计：`~/.dsc/audit.jsonl`，一次授权决定一行 JSON，`asked` 与 `decided` 用同一个 id 串起来（`src/core/audit.ts:2`、`:18`）。

### 4.3 指标

- **token 用量、缓存命中、耗时、工具耗时都采**，落在 `~/.dsc/usage/usage.jsonl`，与会话日志**故意分开**（理由：会话日志是重放格式，行里没有 usage 也没有模型名，`src/core/usage-log.ts:5-8`）。
- 请求行字段（`usage-log.ts:29-59`）：`t` 完成时刻、`provider`、`model`、`i`/`o` 输入输出 token、`ch`/`cm` 前缀缓存命中与未命中、`sid` 会话 uuid、`lm`/`ft`/`d` 三个墙钟读数（总时长 / 首字 / 纯解码）。
- 工具行字段（`usage-log.ts:68-76`）：`k: 'tool'`、`n` 工具名、`ms` 本次调用毫秒（含失败、被拒、被打断）。
- 由它派生的界面读数：用量统计分区（热力图/趋势/模型占比/连续活跃天数）、会话用量卡、输出速度与首字延迟（`usage-log.ts:2-4`、`throughput-test.mjs:1-15`）。
- 费用另有 `core/pricing.ts`：逐笔按发生时刻分峰谷、缓存命中与未命中分开算（`usage-log.ts:24-26`）。

### 4.4 诊断

- `/doctor` 命令（插件形式，`src/packages/doctor/index.ts:2`）：**九项检查**，出人读版或 `--json`（`:62`）；实参 `[--json|--bundle [--with-session]]`（`:163`），描述是「查安装、配置、认证、插件、会话、沙箱、连通性与终端；`--bundle` 写出诊断包」（`:165`）。
- 诊断包：gzip 的 JSON（`bundle.ts:2-6`），含体检结论 + 最近 300 行日志（`LOG_TAIL_LIMIT`，`:22`）+ 最近会话摘要最多 200 条事件、每条截 400 字（`:25`、`:28`）；**明确不收**模型密钥原文、请求/响应正文、工具输出正文、会话完整内容（`:31`）。
- 体检项可注册：插件只认 `ctx.health.register` 一条契约，别的插件自己登记检查项（`doctor/index.ts:5-10`）。
- 排障文档：`docs/dsh-plugin-porting.md` 是「怎么把 dsh 插件接进来 + 踩过哪些坑」，属排障/迁移指南；`docs/development-log.md` 记历史坑。

### 4.5 trace 的实情

- 没有 trace / span 结构，没有 trace id 贯穿请求。`src/core/http-debug.ts:24` 明确写「只认这几家：没见过的头不猜，免得把 `x-trace-id` 这类内部链路号误当成对账凭据」——即主动不采用外部链路号。
- 名字里有 trace 的是界面页：`src/packages/ui-trace/package.json:4` 的描述是「轨迹页：时间轴、轮次记录与行内检查器」，属于会话回合的可视化，不是分布式追踪。
- 崩溃上报 / 匿名遥测：在 `src/**`、`desktop/electron/**` 里搜 `crashReporter` / `sentry` / `telemetry` 无有效命中（命中的都是 `exportsEntry` 这类子串误配）。**查不到**。

## 5 证据表

| # | 事实（一句话） | 证据（路径:行号） |
| --- | --- | --- |
| 1 | 探针按文件名后缀自动发现，新探针不改 package.json 就进门禁 | `scripts/_check-runner.mjs:95-100` |
| 2 | 判定只看退出码，探针自报的 PASS/FAIL 只当注释 | `scripts/_check-runner.mjs:5-7`；`scripts/package-tests.mjs:11-12` |
| 3 | 单条探针默认超时 300 秒，超时按失败算 | `scripts/_check-runner.mjs:146`；`scripts/check-p0.mjs:110-116` |
| 4 | 子进程统一挂 i18n 别名钩子，单跑要自己加 `--import` | `scripts/_check-runner.mjs:106-112` |
| 5 | check-core 收非 `ui-` 的 `*-test.mjs` | `scripts/check-core.mjs:25` |
| 6 | check-core 注释自述 49 条、正文自述 84 条，按命名实测 125 条 | `scripts/check-core.mjs:2`、`:11` |
| 7 | 界面档按 `-e2e.mjs` 后缀切两档，历史名 `ui-cordis-test.mjs` 例外 | `scripts/check-ui.mjs:26-33` |
| 8 | P0 闸是 16 条手挂清单，有意不进 check:all | `scripts/check-p0.mjs:5-7`、`:47-68` |
| 9 | 包级用例只认 `src/packages/<id>/tests/*.test.mjs`，一个文件一个进程 | `scripts/package-tests.mjs:9-13`、`:55-82` |
| 10 | 包级用例单条上限 120 秒 | `scripts/package-tests.mjs:38` |
| 11 | 假 LLM 是本地 HTTP SSE 服务，默认端口 17399 | `scripts/_fake-llm.mjs:25`、`:28`、`:181-183` |
| 12 | 假 LLM 按「历史里有没有 tool_calls」分派，不按轮次 | `scripts/_fake-llm.mjs:159-177` |
| 13 | 假 LLM 正文延迟默认 8000 ms，留出回合进行中的窗口 | `scripts/_fake-llm.mjs:29`、`:127-140` |
| 14 | 假 LLM 只有端口/延迟/日志/工具四个环境变量，无故障注入 | `scripts/_fake-llm.mjs:14-22` |
| 15 | 快照工具首生成必须 `UPDATE_SNAPSHOTS=1`，比对是整份文本相等 | `scripts/_testkit.mjs:298-324` |
| 16 | 会话重放要临时 HOME + 改写 fixture 的 cwd | `scripts/_testkit.mjs:236-253` |
| 17 | 重放用例断言 7 条状态并钉一份快照 | `scripts/session-replay-test.mjs:24-39` |
| 18 | 真机截图脚本不进自动闸，要人手动跑 | `scripts/check-ui.mjs:14-15`；`scripts/check-core.mjs:8-9` |
| 19 | 流式主线程开销用 rAF 采 p50/p95，同一条脚本改前改后人工比 | `desktop/shots/_perf-stream.mjs:1-16` |
| 20 | 会话加载开销只读量测，手跑 | `desktop/shots/load-bench.mjs:1-9` |
| 21 | 抖动判据的阈值（≥120 帧）写死在视觉脚本里，手跑 | `desktop/shots/_verify-jitter.mjs:41-42`、`:440` |
| 22 | 缺陷台账只增不删，修好补验收命令 | `docs/bugs.md:3-4` |
| 23 | 缺陷骨架字段固定（状态/严重度/发现/影响/复现/期望/实际/证据/定位/方向/验收） | `docs/bugs.md:10-33` |
| 24 | 缺陷编号 + 索引表 + 每条复现尽量给一条探针命令 | `docs/bugs.md:39-51`、`:98` |
| 25 | 根 scripts 全清单与 check:all 六段串联 | `package.json:26-42`，尤其 `:40` |
| 26 | 排版闸四条硬失败 + 整篇 CRLF 只警告 | `scripts/style-check.mjs:16-25` |
| 27 | 不上 Prettier/ESLint 的理由：重排会让 git blame 作废 | `scripts/style-check.mjs:5-12` |
| 28 | 包模型闸六项含「kernel.ts ≤ 120 行」 | `scripts/plugin-model-check.mjs:8-17` |
| 29 | 包标准闸八条含「README 两段 + tests/ 至少一个用例」 | `scripts/plugin-standard-check.mjs:8-26` |
| 30 | 依赖方向判据只实现一份，两个包闸共用 | `scripts/plugin-dep-graph.mjs:1-25` |
| 31 | CI 推门只跑三处 typecheck + 排版，夜跑才跑探针 | `.github/workflows/verify.yml:36-53`、`:96-99` |
| 32 | 夜跑只跑 check:core 与 check:ui | `.github/workflows/verify.yml:116-122` |
| 33 | 发版前四方版本对账（tag/根/desktop/ui-shell） | `.github/workflows/release.yml:38-47` |
| 34 | npm 未配 token 时如实跳过并警告，不谎报成功 | `.github/workflows/release.yml:75-86` |
| 35 | 桌面打 nsis + portable 两种安装包，asar 打包 | `desktop/electron-builder.yml:22-38` |
| 36 | 界面半被根 tsconfig 排除，由 ui-shell 那份带 DOM 的 tsconfig 检查 | `tsconfig.json:28-31`；`ui-shell/tsconfig.json:4`、`:29` |
| 37 | 桌面 tsconfig 只是 references 转发，主进程配置在 tsconfig.node.json | `desktop/tsconfig.json:3` |
| 38 | 协议白名单用 `satisfies` 让编译器逐条核对，`UnlistedInvokable` 反查漏项 | `src/core/host-methods.ts:22`、`:128`、`:131` |
| 39 | 运行时还会再判一次「方法在白名单里」 | `src/packages/host-stdio/index.ts:37`、`:227` |
| 40 | UI 通道子集同样是类型兜底（没登记就编不过） | `src/core/ui-methods.ts:74`、`:218` |
| 41 | 插件清单快照在 `docs/baseline/<版本>/inventory.json`，不一致就红 | `docs/development.md:186-187` |
| 42 | 日志按天分片、单文件 8 MB 轮转、留 10 天总量 64 MB | `src/packages/log/sink.ts:2`；`src/core/log-config.ts:48-53` |
| 43 | 日志级别四档 error/warn/info/debug，设置里另可选 off | `src/core/log-config.ts:21`；`src/packages/log/index.ts:45` |
| 44 | 会话 jsonl 是 append-only、按工作区分目录 | `docs/development.md:470` |
| 45 | 会话事件 8 种，jsonl 本身没有格式版本号 | `docs/development.md:528-544` |
| 46 | 用量流水与会话日志分开存，理由写在文件头 | `src/core/usage-log.ts:5-8` |
| 47 | 用量行记录 token、缓存命中、总时长/首字/解码三段耗时 | `src/core/usage-log.ts:29-59` |
| 48 | 工具调用单独记一行，含失败/被拒/被打断的耗时 | `src/core/usage-log.ts:68-76` |
| 49 | 授权审计落 `~/.dsc/audit.jsonl`，asked 与 decided 同 id 串联 | `src/core/audit.ts:2`、`:18` |
| 50 | `/doctor` 一条命令跑九项，支持 `--json` / `--bundle` | `src/packages/doctor/index.ts:2`、`:163-165` |
| 51 | 诊断包是 gzip JSON，带 300 行日志与 200 条会话摘要，不含密钥与正文 | `src/packages/doctor/bundle.ts:2-11`、`:22`、`:25`、`:31` |
| 52 | 明确不把外部 `x-trace-id` 当链路号认 | `src/core/http-debug.ts:24` |
| 53 | 名字叫 trace 的包是界面「轨迹页」，不是链路追踪 | `src/packages/ui-trace/package.json:4` |
| 54 | 版本三处 package.json 已到 0.9.1，但 tag 最新只到 v0.8.1 | `package.json:3`；`desktop/package.json:3`；`ui-shell/package.json:3`；`git tag` |
| 55 | 包版本对齐有专门脚本，默认只报差异 | `scripts/sync-versions.mjs:2`、`:9-10` |
| 56 | `AGENTS.md` 自述「全量 check:all 归 CI」，与 verify.yml 不符 | `AGENTS.md:7`；`.github/workflows/verify.yml:22-122` |
| 57 | 文档不受门禁，自己校对 | `AGENTS.md:40` |
| 58 | 白名单位置在文档里写成 host-stdio，实际定义在 core/host-methods.ts | `docs/development.md:46-48`；`src/core/host-methods.ts:25` |

## 6 查不到/未确认

1. **三层铁律第 1 条没有机器检查**：搜遍 `scripts/*.mjs` 没有「`src/core/` 不许 import ink/electron/react」这类断言；能起作用的只有根 tsconfig 的 `lib: ["ES2023"]` 与 `types: ["node"]`（`tsconfig.json`）造成的间接限制。是否在别处（比如某个 UI 探针）有等价断言，没确认到。
2. **覆盖率**：全仓找不到 coverage 配置或产物；没跑过，也不确定探针内部有没有统计断言数之外的口径。
3. **`check-core` 的真实条数与耗时**：注释写 49 / 84，按命名算是 125，但按要求没跑，所以「实际跑起来多少条、几分钟」未确证。`verify.yml:97` 把夜跑档写成「约 8 分钟」，与 `check-core.mjs:6` 的「7–8 分钟」是同一来源，属仓库自述。
4. **`docs/baseline/0.8.1` 是否还参与校验**：`plugin-inventory-check.mjs` 用哪一份快照没逐行读；只能确认 `docs/development.md:186` 指向 `0.9.0`。
5. **`desktop/shots/` 的分层没有登记表**：目录里 1000 个文件、113 个 `.mjs`，产物（`*-home/`、`out/`、png）与脚本混放，找不到 README 说明哪一类算「验收」哪一类算「调试残渣」；`_battery.mjs` 自己的抬头写着「全量无头电池（临时）」。
6. **崩溃上报 / 远端遥测**：`crashReporter`、`sentry`、`telemetry`、`analytics` 都没有有效命中；没有外部资料可对照，只能写「查不到」。
7. **`check:p0` 这 16 条在本机是否全绿**：属于手动门禁，按要求没跑；`mcp-command-resolve-check` 在非 Windows 会 SKIP（`check-p0.mjs:67`、`:132-137`）。
8. **发布回滚脚本**：`scripts/` 里只有 `release-notes.mjs`、`sync-versions.mjs`、`release-notes-test.mjs`，没找到撤回/回滚安装包或 npm 版本的脚本；回滚是不是纯手工流程，仓库里没有明文写。
