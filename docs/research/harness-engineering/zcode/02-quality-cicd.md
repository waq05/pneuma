# ZCode · 代码规范、质量检查与 CI/CD

> 源码：`D:\zcode-code\ZCode`，`main` @ `fec97590`（v3.18.2）。全文只读源码与文档，未运行任何构建、测试或安装命令。

## 1 结论摘要

1. **Lint 面窄而硬**：根 `pnpm lint` 只做两件事——`oxlint` 加一个手写边界脚本（`package.json:63`）。oxlint 开的是空规则集（`"plugins": null`、`"categories": {}`，`.oxlintrc.json:3-4`），实际生效的只有全局 `max-lines` 800（`.oxlintrc.json:6`）和两条 React Hooks 规则（`.oxlintrc.json:14-15`）。因此「规范」主要靠行数上限和目录级 import 黑名单，不靠 recommended 规则集。
2. **例外按精确文件路径登记，不按目录、不按行号冻结**：超 800 行的存量文件逐个写进 `overrides` 降为 `warn`（`.oxlintrc.json:122-162`）；Hooks 规则首次扫描的 7 个文件同样逐文件降级，文档明说「该例外覆盖这些文件中的同规则诊断，不是按行或按条数冻结的基线」（`docs/testing/react-hooks-lint.md:18-19`）。
3. **架构约束是一份 2359 行 YAML 加一套脚本判定器**：`architecture-policy.yaml` 登记 **137** 个模块条目（其中 121 条 `managed: true`、16 条 `managed: false`；`:3` 的注释里另有 1 处 `managed: true` 字样，不是模块条目）加 **92** 条例外，全文 `- id:` 合计 229；全局阈值集中在 `global:` 一节（`architecture-policy.yaml:1833-1844`）；脚本按 13 类规则判定（`.agents/skills/architecture-governance/references/rule-catalog.md:3-17`），只拦**新增**违规，存量压进 `.architecture-baseline.json`（当前 `violations: []`，即 0 条存量）。
4. **「新代码必须走约束」只有一条机械保证**：`unmanaged-new-file`——`packages/`、`apps/` 下新增源码文件若不属于任何 managed 模块即失败（`scripts/architecture/violations.mjs:89-112`），测试文件、`.d.ts`、测试目录豁免（`:80-81`）。
5. **推送门禁只有一道 husky pre-push，串 8 步**（`.husky/pre-push:16` → `package.json:34`）；`typecheck`、`fmt:check`、`knip` 都**不在**这串里，只在 `AGENTS.md:48` 里被嘱咐。
6. **CI 是 GitLab，但 CI 配置文件不在本仓库快照里**：`docs/desktop-ci-cd.md:3` 说入口是根目录 `.gitlab-ci.yml`、分片在 `.gitlab/ci/*.yml`；实测这些路径连同 `scripts/ci/`、`scripts/publish-release.sh` 全部不存在（§7 第 1 条）。
7. **发布两段式**：本地 `pnpm release` 用 release-it 只改版本、维护 CHANGELOG、打 tag、push，不 publish（`.release-it.mjs:7-33`）；CI tag 流水线是 `build → notify → approve → validate → upload → preload → publish → release-notify`（`docs/desktop-ci-cd.md:18-29`）。
8. **灰度在服务端，回滚靠换回旧版本**：`release:publish:gray` 先把 rollout 关掉、比例归零，再写 `status=3`；stable 是同一批产物的 `status=1`（`docs/desktop-ci-cd.md:28`、`:44`）。客户端只传 `channel` 加 `device_mid`，不实现灰度比例（`docs/desktop/auto-update-service-manifest.md:106`）；发布脚本「不会自动回滚已经成功的主 release API」（`docs/desktop-ci-cd.md:264`）。

## 2 机制与流程

### 2.1 规范与静态检查

**格式（oxfmt）**：`pnpm fmt` 就地改，`pnpm fmt:check` 只查不改（`package.json:54-55`）。忽略清单 14 条，含 `.gitlab/**/*.yml`、vendored 的 `packages/zcode-cua/**`、`third-party/upstream/**`（`.oxfmtrc.json:3-18`）。失败不阻断推送——pre-push 不调用它。

**Lint（oxlint）**：根 `pnpm lint` = `oxlint && node scripts/architecture/session-control-boundary.mjs`（`package.json:63`）。规则面分四层：

- 全局只有 `max-lines` 800，跳过空行与注释（`.oxlintrc.json:6`）。
- 对 `js/jsx/mjs/.../tsx` 开 `unicorn`、`typescript`、`oxc`、`react` 四个插件，但只显式开两条规则：`react/rules-of-hooks: error`、`react/exhaustive-deps: warn`（`.oxlintrc.json:11-16`）。
- `packages/session-control/src/**` 额外挂 `no-restricted-imports` 黑名单（`node:*`、`fs`、`child_process`、`electron`、`react`、`zustand`、`@zcode/services`、`@zcode/shared` 等）与 `no-restricted-globals`（`process`、`window`、`fetch`、`setTimeout`、`Date`）（`.oxlintrc.json:37-119`）。理由是「Session control uses injected ports; environment and host implementations belong in adapters」（`:90`）。
- 忽略 `apps/zcode-cli`、`packages/zcode-cua`、`docs/electron`、`dist-release`（`.oxlintrc.json:212-222`）。**因此根 lint 不覆盖 CLI 子树**；CLI 有独立入口 `apps/zcode-cli/package.json:19` → `scripts/run-cli-lint.mjs`，而这个脚本只被 CLI 自己的 `lint` 脚本引用，根 `package.json` 与 pre-push 都不调用它。
- `pnpm lint` 的第二半是手写脚本，注释写明它「补上 lint 不检查的动态 import 与 globalThis 绕过」；作用域仅 `packages/session-control/src/`，含 22 项的环境全局名清单（`scripts/architecture/session-control-boundary.mjs:6`、`:32`、`:7-29`）。

**CLI lint 的准入机制**（本仓库少见的「二次封装工具」）：

- `parseLintCommand` 只接受 `oxlint` 开头的命令形态，遇到 `--format` / `-f` 直接抛错——未知脚本不能靠改命令绕过（`scripts/cli-lint-admission.mjs:4-8`）。
- 逐包读 `apps/zcode-cli/packages|tools/*/package.json` 的 `scripts.lint`，统一追加 `--format json` 执行，再按 severity 分三类（`scripts/run-cli-lint.mjs:25-27`、`:37-38`）。
- `eslint(max-lines)` 诊断只有在文件属于「上游原样快照」时才被接纳为 accepted，其余算 error（`scripts/cli-lint-admission.mjs:19-21`）；上游原样文件的判定靠 `scripts/architecture/upstream-snapshot.json`（`scripts/architecture/upstream-admission.mjs:43`，注释：「lint 的存量行数只按当前 Git 两份快照判断，不把一次准入变成永久路径豁免」）。
- 非诊断性失败不能被当成零错误：`oxlint` 以 1 退出但没有任何 error 诊断时脚本直接抛错（`scripts/run-cli-lint.mjs:59-61`）。

**死代码（knip）**：`pnpm knip`（`package.json:56`）。配置只扫根 workspace，忽略 `.agents/**`、`.claude/**`、`docs/**`、`packages/ui/src/components/**`，并用 `tags: ["-lintignore"]` 认 `@lintignore` 标记（`knip.json:3-9`）。**它不是门禁**：pre-push 没有它，仓库自己的记录还说「`pnpm knip` 的存量问题仍使命令非零退出」（`docs/monitoring/process-resource-telemetry.md:763`）。配套的符号级工具是 `pnpm dep:refs`（ts-morph 建 project，`scripts/dep-refs.mjs:1-21`）和文件级 `pnpm dep:graph`（`scripts/dependency-graph.mjs:1-19`，默认输出根目录 `dependency-graph.mmd`）。

**类型检查（tsc）**：`pnpm typecheck` 用 project references 串 20 多个包（`package.json:52`）。注意根 `tsconfig.base.json` **没有** `strict: true`，只开了 `noUncheckedIndexedAccess`（`tsconfig.base.json:16`）；strict 由各包子配置各自打开（如 `packages/session-control/tsconfig.json:7`，同文件 `:8` 又重复了一次 `noUncheckedIndexedAccess`）。也就是说根 base 是「弱默认加各包自选」，新包漏写 `strict` 不会被任何脚本发现。

**工具链固定（mise）**：`node = "24.14.0"`、`pnpm = "10.33.2"`（`mise.toml:2-3`），另提供 `install`、`bootstrap`、`dev`、`dev-web`、`typecheck`、`lint` 六个 task（`:9-41`）。但 pre-push 明确不强制 mise：「强制 mise 会阻止已用其他方式准备好 Node/pnpm 的开发者推送；沿用当前环境」（`.husky/pre-push:15`），对应文档也写「使用当前 PATH 中的 Node / pnpm。不强制依赖 mise」（`docs/testing/pre-push-hook.md:3`）。

### 2.2 架构约束

**规则怎么表达**：`architecture-policy.yaml` 分三段。

1. `modules:` — 每条 `{id, roots, managed, requires, publicEntrypoints, layers, owner}`。示例（`architecture-policy.yaml:4-17`，`windows-runtime-host`）：`roots` 指目录、`managed: true` 表示受管、`requires: []` 声明允许依赖、`publicEntrypoints` 是允许跨模块访问的入口、`layers` 把目录映射到层名、`owner` 是归属组。
2. `global:` — 一把全局阈值（`architecture-policy.yaml:1833-1844`）：`maxFileLines: 800`、`maxContractLines: 300`、`maxPublicMethods: 12`、`forbidCycles: true`、`forbidDeepImports: true`、`managedOnly: true`、`newFilesEnforcedSince: "2026-09-10"`、`acceptedUpstreamCommits: []`、`acceptedUpstreamSnapshot`。默认值在 `scripts/architecture/policy.mjs:65-83`，其中 `newFilesRequireManagedModule` 默认 true、`newFileScopes` 默认 `["packages","apps"]`。
3. `exceptions:` — 92 条，每条 `{id, rule, paths, reason}`（`architecture-policy.yaml:1846-1852` 起）。可带 `expires`；过期不删除会报 `expired-exception` 并让检查失败（`scripts/architecture/index.mjs:44-57`）。

**违规怎么判**：判定器 `scripts/architecture/index.mjs`（353 行）用 TypeScript API 解析每个文件取 import 声明（含 `import type`，`policy.mjs:197-228`），然后：

| 规则 | 判据位置 |
| --- | --- |
| `max-file-lines` / `max-contract-lines` | `index.mjs:132-156` |
| `disable-count`（受管文件出现 `oxlint-disable`/`eslint-disable` 即违规） | `index.mjs:157-171` |
| `max-public-methods`（contract.ts 的方法/调用签名数） | `index.mjs:172-186`，计数实现 `policy.mjs:141-159` |
| `layer-direction`（层序 contract < domain < app < adapters < ui，反向即违规） | `index.mjs:187-231` |
| `ui-implementation-import`（ui 层不得直接依赖 repo/runtime/service 实现） | `index.mjs:233-250` |
| `module-dependency` / `deep-import` | `index.mjs:251-278` |
| `domain-io`（domain 层禁 IO/fetch/timer，`import type` 不算） | `index.mjs:187-207`、`:280-291` |
| `cycle` | `violations.mjs:39-78` |
| `unmanaged-new-file` | `violations.mjs:89-112` |
| `missing-module-artifact`（`module.ts`/`contract.ts`/`contract.example.ts`/`CONTRACT.md` 四件套） | `index.mjs:88-116` |
| `manifest-policy-mismatch`（`module.ts` 的 `requires` 必须与 yaml 双向一致） | `index.mjs:59-87` |

**基线怎么用**：违规带 `fingerprint = sha256(rule\0file\0detail)` 取前 16 位（`violations.mjs:6-8`）；注释说明首版写绝对路径导致「baseline 在 CI 与不同开发机之间永远对不上」（`:10-13`）。检查结果分三桶 `violations` / `baselineViolations` / `newViolations`，**只有 `newViolations` 决定退出码**（`scripts/architecture/architecture-check.mjs:103-104`）。基线文件当前是 `{"version":1,"violations":[]}`（`.architecture-baseline.json:1-4`），即全仓按这套规则 0 条存量。

**基线怎么更新**：`pnpm architecture:baseline:update`（`package.json:72`）。带 `--changed` 时只替换「变更闭包」内的条目、闭包外的历史条目保留（`index.mjs:337-348`；注释说明首版会整体覆盖）。技能文档硬性规定「CI never refreshes baseline automatically」（`.agents/skills/architecture-governance/SKILL.md:43`）——更新必须由人/agent 评审后显式提交。

**新模块怎么进**：`pnpm architecture:adopt <id> --root <dir> --layer <domain|app|adapters|ui> --owner <group>`（`SKILL.md:45-51`）。脚本会从真实 import 反推 `requires`、补齐四件套骨架、只往 yaml 追加不改已有注释（`scripts/architecture/adopt.mjs`，`architecture-check.mjs:30-62`）。

**`--changed` 的 base 从哪来**（这决定了门禁在 CI 干净 checkout 下还能工作）：优先级 = 显式参数或 `ZCODE_PRE_PUSH_BASE`/`ARCHITECTURE_BASE` > GitLab CI 变量（`CI_MERGE_REQUEST_DIFF_BASE_SHA`、`CI_MERGE_REQUEST_TARGET_BRANCH_SHA`、`CI_COMMIT_BEFORE_SHA`）> pre-push stdin 里本次推送的 remote SHA > upstream > 默认分支 merge-base（首次推送优先 `origin/staging`）> `HEAD`（`scripts/architecture/git-base.mjs:46`、`:58-115`）。注释点明了动机：首版只用 `git diff HEAD`，「CI 干净 checkout 与 pre-push 时改动已提交，差异为空，门禁实际不工作」（`:42-47`）。

**上游同步专用通道**：`acceptedUpstreamCommits` / `acceptedUpstreamSnapshot`（`policy.mjs:81-104`）。从上游原样同步的文件靠 `scripts/architecture/upstream-snapshot.json`（14383 行，记每个文件的 git blob）识别为 pristine，从而不触发 `unmanaged-new-file` 与 lint 行数违规；准入 commit 必须已合入 HEAD 或当前 `MERGE_HEAD`，否则报错（`upstream-admission.mjs:11-36`）。

### 2.3 CI/CD

**在哪**：GitLab。`docs/desktop-ci-cd.md:3` 原文：「桌面端 CI/CD 入口是根目录的 `.gitlab-ci.yml`，具体 job 按职责拆分在 `.gitlab/ci/*.yml` 中」。分片职责 `:7-14`：`00-workflow`（rules/stages/发布变量）、`05-workspace-variables`、`10-scripts`（用 `!reference` 复用脚本片段）、`20-test`、`30-build`、`40-notarize-notify`、`50-release`、`preview-child`。**这些文件在本仓库不存在**（见 §7）。

**阶段（stage 串行，job 内并行）**（`docs/desktop-ci-cd.md:18-29`）：

- `test`：保留 E2E 与质量任务；App 单测 job 已退役，工程测试走 `pnpm test:engineering`。
- `build-app`：构建平台无关的 `packages/desktop/out/`，通过 DAG `needs` 只等 MR 人工确认。
- `build`：macOS/Windows/Linux 各自产 runtime assets、签名与安装包；macOS 在收集产物后**直接在该 stage 做 DMG 公证**；Windows/Linux 按 x64 与 arm64 两个并行 job，Linux 同时产 AppImage、deb、rpm；另有 `build:remote:assets` 只产 Source Server descriptor 与四平台 archive。
- `notify`：飞书 Card 2.0 产物通知，每平台另有失败通知 job（失败通知不展示下载地址）。
- `approve`：全部构建完成且 infra 编辑完六个平台日志后的人工门禁。
- `validate`：校验六平台 `latest.yml` 的版本、日志、引用文件、size/sha512，以及版本根 `source-server-release.json` 的版本、四个 target、文件名、大小、相对 URL；基线时代残留的 `manifest-*.json` 或 `components/` 直接失败。
- `upload`：只上传版本化产物（`<version>/<platform>-<arch>/`，如 `v3.3.3/macos-arm64/`）与 descriptor/archive，生成 `release-meta-*.json`，**不覆盖 stable feed**。
- `preload`：CDN 预热，「该阶段必须成功后才允许进入 publish，避免服务端 manifest 发布后客户端拉到尚未预热的安装包或 blockmap」（`:27`）。
- `publish`：`release:publish:gray` 自动、`release:publish:stable` 手动（`:28`、`:44`）。
- `release-notify`：手动读取共享目录里 infra 写的 `releaseNotes`，发飞书发版通知。

**触发规则**（`:68-72`）：正式 tag 走完整发布；含 `test` 的 tag 自动切 sandbox 路径；`ci*` 分支 push 是非 tag 的真实链路演练，approve 后自动跑到 gray，**默认被脚本拦住不许写正式 stable**；MR 到 `main`/`staging` 走 production 打包验证；显式传 `ZCODE_ENV=test` 切 Preview 路径。平台选择靠 `ZCODE_BUILD_PLATFORMS`（`docs/ci-build-platform-selection.md:3-19`）。

**缓存策略**：Node 依赖**不用** GitLab cache，靠 shell runner 工作区持久化（`GIT_CLEAN_FLAGS` 排除 `.pnpm-store/`、`.npm-cache/`）。理由是实测 cache 的 restore+archive 占 job 耗时 97%（`build:desktop:app` 的 670s 里 474s 是 cache 归档、173s 是解压），且「没有共享缓存服务器，cache zip 只存在 runner 本机磁盘」（`docs/ci-cache-strategy.md:9-22`）。该文档是 spec 先行文档：「修改缓存策略前必须先更新本文」（`:3`）。

**产物**：桌面三平台六架构安装包 + `.blockmap` + `latest.yml`；remote Source Server `tar.gz` + `source-server-release.json`；CUA Helper 双架构；CLI 六个独立手动 SEA job（`docs/cli-ci-packaging.md:5`）。

**Docker 镜像**：仓库内只有 `Dockerfile.desktop-e2e`（Electron E2E 容器，`node:24.14.0-bookworm`，强制 `HUSKY=0`）、`apps/zcode-cli/e2e/compact-microcompact/Dockerfile`、`packages/browser-use-plugin/e2e/headless-linux.Dockerfile`。`docs/web-app-docker-image.md` 只给 Web App 镜像的构建 spec（builder 阶段 `pnpm install --frozen-lockfile` → prepare-agent-node-bundle → build server → build web，runtime 只暴露 3030），对应 Dockerfile 不在本仓库。

**桌面打包**：`packages/desktop/electron-builder.config.js`。版本号从根 `package.json` 读：`appVersion: normalizeVersion(rootPackageJson.version)`（`packages/desktop/scripts/build-metadata.mjs:87`），产物名模板 `\${productName}-\${version}-<platform>-\${arch}<_TEST 后缀>.<ext>`（`electron-builder.config.js:297-299`）。

### 2.4 版本与发布

**两套版本并存**：根 `package.json` 的 `3.18.2` 是应用版本，git tag 与之对齐（仓库里有 `v3.14.3` 到 `v3.17.2`）；`apps/zcode-cli/package.json` 的 `0.17.1` 是 CLI 独立版本。`docs/cli-ci-packaging.md:48-49` 明说 CLI「使用 `apps/zcode-cli/.release-it.json` 独立配置…以该目录 package.json 的 version 为唯一输入和修改目标；不改根版本」；该配置把 git、npm、github、gitlab 全部关掉（`apps/zcode-cli/.release-it.json:3-5`）。

**根发布**：`pnpm release` → release-it，只做四件事：改版本、维护根 `CHANGELOG.md`、创建 release commit 与 tag、push；`github.release`、`gitlab.release`、`npm.publish` 全 false（`.release-it.mjs:7-33`）。changelog 的类型白名单与 writer 选项来自 `scripts/release-it/changelog-writer.mjs`（`.release-it.mjs:1-5`、`:23-33`）。

**发布链与构建分离**（`docs/git/release-build-publish-separation.md`）：安装包、签名、公证、blockmap、`latest.yml` 在 build 阶段完成；发布日志由 infra 通过 API 直接改 runner 共享目录里的 `latest.yml`；「`release:approve` 之前不会调用正式 OSS 上传或 release API。安装包保存在 CI runner 共享目录」（`:34`）。`release:validate` 是唯一完整性 gate，之后各平台 upload 才读取共享目录（`:34-35`、`:57`）。预发布后缀 tag（`-preview.1`、`-alpha.1`、`-rc.1` 等，按 `x.y.z-` 前缀匹配、允许小写 `v`）只保留构建与产物通知，不创建 approve/validate/上传/预热/灰度/全量/发版通知 job（`:36-38`）。

**CDN 预热**：`scripts/cdn-preload.sh`（439 行），对上传清单批量提交 CDN preload/refresh 并轮询到完成。默认 `POLL_INTERVAL=10`、`POLL_TIMEOUT=1800`、`CDN_PRELOAD_MAX_ATTEMPTS=3`、`CDN_PRELOAD_RETRY_SLEEP=5`、`CDN_DOMAIN=cdn-zcode.z.ai`；`CDN_OPERATION` 只接受 `preload|refresh`，其他值直接退出 1（`scripts/cdn-preload.sh:6-15`、`:29-35`）。

**Node 发行包**：`pnpm build:zcode` 产出 `dist/zcode/releases/<version>/zcode-<version>.tar.gz`，外加 checksum、`latest.json`、`install.sh`（`specs/zcode-unified-distribution.md:41`）。验收要求「在仓库外解包、隔离数据目录」跑 TUI 与 Web（`:48-56`），落地脚本 `scripts/zcode-distribution-smoke.mjs` 首行注释即「在仓库外验证发行包，避免开发机 node_modules 掩盖缺失的 TUI/native/worker 依赖」，它用伪终端断首屏渲染、键盘退出、Web HTML、`/api/server-info`、WebSocket，不发模型请求（`scripts/zcode-distribution-smoke.mjs:1`、`specs/zcode-unified-distribution.md:57-64`）。

### 2.5 线上验证与回滚

**灰度**：由服务端 manifest 决定。CI gray 阶段把 release API 状态写 `status=3`，服务端按 `device_mid` 策略决定是否返回 preview（`docs/desktop/auto-update-service-manifest.md:102-103`）。客户端「只负责传递 channel 和 device_mid，不在本地实现灰度比例或通道提升判断」（`:106`）；preview 可被服务端提升为 stable，提升后无需重传安装包（`:104`）。gray job 有一个反直觉动作：**先把灰度开关重置为关闭、比例归零**，再写 status，理由是「避免新版本继承上一轮灰度策略」（`docs/desktop-ci-cd.md:28`）。功能级灰度另走 `/api/v1/client/configs` 下发（`docs/monitoring/local-ttft-rollout-checklist.md:16`，以 `rendererActionTrace.localTtftEnabled` 为例，缺省 false、阶段 2 由服务端下发、单机可用环境变量强开）。

**上线前的三道闸**：① `release:validate` 校验六平台清单与 remote descriptor；② `preload` 必须成功才放行 publish；③ 只写版本化目录、stable feed 由服务端 manifest 控制，CI 不再覆盖 `/update`、`/update-insider` 这类 feed（`docs/desktop/auto-update-baseline.md:16`）。

**回滚**：口径是「装回旧 Desktop 版本，加 release API 改状态」，仓库里**没有**自动回滚脚本。发布脚本失败时「不会自动回滚已经成功的主 release API，发布负责人需要按同一份 release metadata…」（`docs/desktop-ci-cd.md:264`）。架构文档把边界写死：R3 远程链路「按 App/用户版本灰度；回滚 = 装回旧 Desktop 版本」（`docs/architecture/r3-source-server-remote-architecture.md:63`），且「只切换程序 release，用户数据不回滚。SQLite 迁移只加不删，旧版本忽略未知迁移 ID」（`:1329`）。`docs/adr/0004-release-packaging-platform-contract.md:3` 仍是 Proposed：计划把 candidate 状态机、审批、`latest*.yml` 生成搬到独立打包平台，`z-code worker` 不再直接写 stable feed，也不持有长期 OSS 凭据。

**canary / kill switch 的检索结果**：仓库里的 `kill switch` 全部出现在 CUA（Computer Use）权限代理的运行时强制中止（`docs/cua-permission-broker/zcode-cua-permission-broker.md:29`：「is the explicit kill switch」），不是发布灰度开关；`canary` 只出现在测试夹具命名（「v2 canary/task index」）里。**没有找到发布侧的 canary 机制或 feature-flag 服务实现**。

### 2.6 B 层：agent 在 ZCode 里开发时

强制与嘱咐的边界见 §4 表。要点：

- **唯一强制提交门禁是 pre-push**：`.husky/pre-push:16` 调 `pnpm verify:pre-push`（`package.json:34`）= 工作区干净检查 → e2e remote 目标清单 → lint → 过时文档措辞 → sqlite schema 契约 → 架构工具自测 → 架构 `--changed` → 受影响工程测试。「任何检查失败均阻止 push」（`docs/testing/pre-push-hook.md:20`）。
- **不在门禁里但 AGENTS.md 要求跑的**：`pnpm typecheck`、`pnpm fmt:check`、`pnpm knip`、CLI 的 `pnpm --dir apps/zcode-cli lint`。「必须执行 `pnpm typecheck` 和 `pnpm lint`，报告真实结果，不将已有失败写成通过」（`AGENTS.md:48`）没有脚本能证明 agent 跑过。
- **架构检查是人在回路**：技能文档要求改代码前先跑 `architecture:check --changed`、改完再跑一次，并警告「a passing result does not prove unconfigured modules or runtime semantics are correct」（`.agents/skills/architecture-governance/SKILL.md:12`、`:41`、`:43`）。
- **文档一致性有机械门禁**：`scripts/check-stale-doc-phrases.mjs` 登记 3 条已作废说法（「drain 一条 guide」、`triggerInputId`、hook context 拼接），扫 `docs/` 与 `apps/zcode-cli/docs/` 的 Markdown，命中即失败并指出现行规则；`docs/plans/`、`docs/v4-refactor/` 作为历史记录不检查（`:9-25`、`:51-54`）。这条把「规则改了、旧说法还留在别的文档」变成了可执行检查。
- **agent 行为边界也是嘱咐**：「实施任务验证通过后自动本地 commit；必要验证阻塞时保留工作区改动并说明。Push、MR 由用户请求触发」（`docs/agents/instruction-maintenance.md:13`）。

## 3 证据表

| # | 事实（一句话） | 证据（路径:行号） |
| --- | --- | --- |
| 1 | 根 lint 只有 oxlint 加一个 session-control 边界脚本 | `package.json:63` |
| 2 | oxlint 关掉插件与规则分类，全局只剩 max-lines 800 | `.oxlintrc.json:3-6` |
| 3 | 只显式开两条 React Hooks 规则：rules-of-hooks error、exhaustive-deps warn | `.oxlintrc.json:14-15` |
| 4 | 7 个文件按精确路径把 rules-of-hooks 降为 warn，不扩大到目录 | `.oxlintrc.json:21-33` |
| 5 | session-control 核心层禁 import node:*/electron/react/services，禁 process/window/Date 等全局 | `.oxlintrc.json:37-119` |
| 6 | 根 oxlint 忽略 apps/zcode-cli 与 packages/zcode-cua | `.oxlintrc.json:219-220` |
| 7 | 超 800 行的存量文件逐条登记为 warn，测试与 i18n 文件直接关闭该规则 | `.oxlintrc.json:122-171` |
| 8 | 格式检查是 oxfmt --check，独立命令、不在 push 门禁里 | `package.json:54-55` |
| 9 | knip 只扫根 workspace，忽略 .agents/.claude/docs/ui components | `knip.json:3-9` |
| 10 | knip 存量问题让命令长期非零退出，仓库自述未记为通过 | `docs/monitoring/process-resource-telemetry.md:763` |
| 11 | 根 tsconfig base 未开 strict，只开 noUncheckedIndexedAccess | `tsconfig.base.json:16` |
| 12 | 个别包自行打开 strict | `packages/session-control/tsconfig.json:7` |
| 13 | 工具链固定 node 24.14.0 / pnpm 10.33.2 | `mise.toml:2-3` |
| 14 | 唯一的 husky hook 是 pre-push，入口调 verify:pre-push | `.husky/pre-push:16` |
| 15 | pre-push 串 8 步，含工作区干净、lint、过时文档措辞、schema、架构、受影响工程测试 | `package.json:34` |
| 16 | 工作区不干净（含未跟踪文件）直接拒推，且自动 stash 明确不做 | `scripts/check-push-worktree.mjs:12-13` |
| 17 | 架构策略登记 137 个模块条目（121 条 `managed: true`、16 条 `managed: false`）加 92 条例外；全文 `- id:` 合计 229 | 统计：`architecture-policy.yaml` 共 2359 行，模块段 `- id:` 137（其中 `managed: true` 121 条、`managed: false` 16 条）、例外段（`:1846` 起）`- id:` 92、全文 229；`:3` 注释里的 1 处 `managed: true` 字样不计入（统计时点 `fec97590`） |
| 18 | 全局阈值集中一处：800 行、300 行契约、12 方法、禁环、禁深导入、newFilesEnforcedSince | `architecture-policy.yaml:1833-1844` |
| 19 | 92 条例外，每条含 id/rule/paths/reason，过期即报 expired-exception | `architecture-policy.yaml:1846-2359`；`scripts/architecture/index.mjs:44-57` |
| 20 | 规则共 13 类，逐条有含义与典型修法 | `.agents/skills/architecture-governance/references/rule-catalog.md:3-17` |
| 21 | 新文件必须属 managed 模块，测试/.d.ts/测试目录豁免 | `scripts/architecture/violations.mjs:80-81`、`:89-112` |
| 22 | 违规按 fingerprint 比对，只有新增违规决定退出码 | `scripts/architecture/index.mjs:298-322`；`architecture-check.mjs:103-104` |
| 23 | 架构基线当前为空数组，即 0 条存量违规 | `.architecture-baseline.json:1-4` |
| 24 | 基线更新是人工命令，CI 不会自动刷新 | `package.json:72`；`.agents/skills/architecture-governance/SKILL.md:43` |
| 25 | --changed 的 base 优先级含 GitLab CI 变量与 pre-push remote SHA | `scripts/architecture/git-base.mjs:46`、`:58-115` |
| 26 | 上游原样文件靠 snapshot 里的 git blob 豁免，准入 commit 必须已合入 | `scripts/architecture/upstream-admission.mjs:11-36`、`:43` |
| 27 | CI 入口是 .gitlab-ci.yml，分片在 .gitlab/ci/（这些文件本仓库不存在） | `docs/desktop-ci-cd.md:3`、`:7-14` |
| 28 | 流水线 10 个 stage，从 test 到 release-notify | `docs/desktop-ci-cd.md:18-29` |
| 29 | Node 依赖缓存放弃 GitLab cache，改工作区持久化（实测归档占 97%） | `docs/ci-cache-strategy.md:9-22`、`:34-41` |
| 30 | 灰度 = 先重置 rollout 关且比例 0，再写 status=3；stable 手动写 status=1 | `docs/desktop-ci-cd.md:28`、`:44` |
| 31 | 发布脚本不会自动回滚已成功的主 release API | `docs/desktop-ci-cd.md:264` |
| 32 | release-it 只改版本/CHANGELOG/tag/push，关闭 npm/github/gitlab 发布 | `.release-it.mjs:7-33` |
| 33 | 桌面版号来自根 package.json，产物名带平台与架构 | `packages/desktop/scripts/build-metadata.mjs:87`；`electron-builder.config.js:297-299` |
| 34 | CLI 有独立版本与独立 release-it 配置，不改根版本 | `apps/zcode-cli/.release-it.json:3-5`；`docs/cli-ci-packaging.md:48-49` |
| 35 | 客户端不实现灰度比例，只传 channel 与 device_mid | `docs/desktop/auto-update-service-manifest.md:102-106` |
| 36 | CDN 预热默认 30 分钟超时、3 次重试，只接受 preload/refresh | `scripts/cdn-preload.sh:6-15`、`:29-35` |
| 37 | 预发布 tag 只构建不发布 | `docs/git/release-build-publish-separation.md:36-38` |
| 38 | 发行包冒烟在仓库外解包跑 TUI/Web，不发模型请求 | `scripts/zcode-distribution-smoke.mjs:1`；`specs/zcode-unified-distribution.md:48-64` |
| 39 | 过时文档措辞门禁：登记作废说法，扫 docs 命中即失败 | `scripts/check-stale-doc-phrases.mjs:9-25`、`:51-54` |
| 40 | CLI lint 走独立准入脚本，拒绝 --format 形态的命令改写 | `scripts/cli-lint-admission.mjs:4-8`；`apps/zcode-cli/package.json:19` |
| 41 | AGENTS.md 要求必须跑 typecheck 与 lint，但没有脚本强制 | `AGENTS.md:48` |
| 42 | agent 验证通过自动本地 commit，push 与 MR 需用户请求 | `docs/agents/instruction-maintenance.md:13` |
| 43 | `architecture-policy.yaml` 共 2359 行（read 工具逐行编号口径；`Measure-Object -Line` 计 2331 行，差在空行） | 统计：`Get-Content` 逐行计数（统计时点 `fec97590`） |
| 44 | Hooks 例外覆盖"这些文件中的同规则诊断"，不是按行或按条数冻结的基线 | `docs/testing/react-hooks-lint.md:18-19` |

## 4 强制 vs 嘱咐

| 动作 | 性质 | 证据 |
| --- | --- | --- |
| 推送前工作区必须干净、目标必须是 HEAD | 强制（hook） | `scripts/check-push-worktree.mjs:12-27` |
| 根 oxlint + session-control 边界脚本 | 强制（hook 里跑 lint） | `package.json:34`、`:63` |
| 过时文档措辞扫描 | 强制（hook） | `package.json:34`、`:76` |
| sqlite schema 契约检查 | 强制（hook） | `package.json:34`、`:77` |
| 架构工具自测 + 架构 `--changed` | 强制（hook） | `package.json:34`、`:74`、`:70` |
| 受影响工程测试 | 强制（hook） | `package.json:34`、`:82` |
| `pnpm typecheck` | 嘱咐 | `AGENTS.md:48`、`:16` |
| `pnpm fmt:check` | 嘱咐 | `AGENTS.md:18`（命令表列出，不在 hook） |
| `pnpm knip` | 嘱咐（且自带存量噪音） | `AGENTS.md:24`；`docs/monitoring/process-resource-telemetry.md:763` |
| CLI 自己的 lint/typecheck/test | 嘱咐 | `apps/zcode-cli/AGENTS.md:102` |
| 改代码前后各跑一次架构检查 | 嘱咐（技能文档） | `.agents/skills/architecture-governance/SKILL.md:12`、`:41` |
| 先写 spec 再改行为 | 嘱咐 | `AGENTS.md:3`、`:44` |
| 新代码必须落在 managed 模块 | 强制（架构脚本） | `scripts/architecture/violations.mjs:89-112` |
| 提交后自动 commit / 何时 push | 嘱咐 | `docs/agents/instruction-maintenance.md:13` |

## 5 门禁覆盖面与失效点

读代码读出来的六个洞：

1. **CLI 子树不在根 lint 覆盖内**。根 oxlint 显式忽略 `apps/zcode-cli`（`.oxlintrc.json:219`），CLI lint 只在 `apps/zcode-cli/package.json:19` 定义，根 `package.json` 与 pre-push 均未调用。谁忘了跑 CLI lint，本机推得出去。
2. **规则面很窄**。`"categories": {}` 意味着没开任何 recommended 规则集（`.oxlintrc.json:4`），除行数、两条 Hooks 规则与 session-control 的 import 黑名单外，没有其他静态检查。
3. **类型严格度靠各包自觉**。根 base 无 `strict`（`tsconfig.base.json:16`），新包漏写即失去严格模式，没有脚本兜底。
4. **`--changed` 依赖 base 选得对**。找不到任何远端基线时退化为 `HEAD`（`git-base.mjs:115`，标签直接写「仅工作树差异；未找到远端基线」），此时已提交的改动全部漏检。
5. **`managedOnly: true` 下 unmanaged 目录只剩一条规则兜底**。`newFilesRequireManagedModule` 的注释直言：首版下「新文件只要写进 legacy 根目录…就跳过全部规则，『新代码走这套约束』没有任何机械保证」（`scripts/architecture/violations.mjs:85-88`、`policy.mjs:72-74`）。
6. **发布侧没有自动回滚**。灰度出问题只能人工改 release API 状态或让用户装回旧版本；脚本自述没有回滚编排（`docs/desktop-ci-cd.md:264`）。

## 6 可借鉴到 numa 的做法

1. **行数上限用 lint 强制、豁免写进配置并逐条注明理由**。一条 `max-lines` 规则配 26 个文件条目的逐项登记（`.oxlintrc.json:121-163`），比「代码风格约定」硬得多；架构侧另有 92 条 `exceptions`（`architecture-policy.yaml:1846-2359`），例外带 `id`、`rule`、`paths`、`reason`，`expires` 到期自动失败。两者是两本账，不要混用。
2. **违规基线指纹化 + 只拦新增**。首版用绝对路径导致「CI 与开发机永远对不上」的教训写在注释里（`violations.mjs:10-13`），值得直接借用这个设计。
3. **`unmanaged-new-file` 这条规则**：新代码必须登记进受管模块，测试与类型声明豁免。这是把「架构约束」变成对**增量**有效的最便宜办法。
4. **过时文档措辞门禁**：登记 3 条作废说法就能拦住跨文档复述漂移。规则改动时顺手往表里加一条即可，成本极低。
5. **别让 agent 改门禁命令绕过门禁**：`cli-lint-admission.mjs` 只认 `oxlint <args>` 形态、拒绝 `--format`，思路可以移植到任何「按 meta 跑测试」的工具上。
6. **缓存的结论写成 spec 先行文档**：`docs/ci-cache-strategy.md` 明写「修改缓存策略前必须先更新本文」，并用实测耗时（670s 里 647s 是 cache）做论据。这种「用数字锁死决策」的写法比制度更耐用。

## 7 查不到 / 未确认

1. **CI 配置文件全都不在这份快照里**。`docs/desktop-ci-cd.md:3` 描述的 `.gitlab-ci.yml`、`.gitlab/ci/00-workflow.yml` 到 `preview-child.yml`，以及文档点名的 `scripts/ci-collect-artifacts.mjs`（`docs/git/release-build-publish-separation.md:54`）、`scripts/publish-release.sh`、`scripts/reset-release-rollout.sh`（`docs/desktop-ci-cd.md:264`、`:278`）、`scripts/ci/ci-repo-hygiene.mjs`（`.gitignore` 注释）在本仓库均不存在：`Test-Path` 全为 False，`git ls-files` 也检索不到 `.gitlab`/`scripts/ci`。`.gitignore` 也没忽略它们，说明是同步时被剔除，不是本地忽略。同步 commit 作者是 `ZCode Source Sync Bot`、带 `Source-Commit`/`Source-Sync` 头（`git show fec97590`），`docker/`、`harness/`、`.claude/` 同样缺失。**因此 §2.3 全部来自文档描述，流水线是否真按文档执行，无法用本仓库证据确认。**
2. **CI 里到底跑不跑 typecheck / fmt:check / knip / CLI lint** 读不到，配置文件缺失，文档只说 `test` stage 保留「E2E 与质量任务」。
3. **两套 oxlint/oxfmt 版本的诊断是否一致**未确认：根用 `oxlint ^1.57.0`、`oxfmt ^0.41.0`（`package.json:105-106`），CLI 子树用 `oxlint ^1.62.0`、`oxfmt ^0.47.0`（`apps/zcode-cli/package.json` devDependencies）。`docs/testing/react-hooks-lint.md` 里的扫描记录写的是 Oxlint 1.60.0，与两者都不同。
4. **灰度接口的真实语义无法核实**：`https://zcode-api.z.ai/api-admin/v1/releases/gray` 的比例、`device_mid_allowlist` 字段行为只有文档（`docs/desktop-ci-cd.md:264`），没有实现代码可读。
5. **没有找到发布后的线上 smoke/巡检脚本或流程文档**。`zcode-distribution-smoke.mjs` 是发行包离线冒烟；E2E 与 ARMS 文档属于测试与监控，不是发布后验证。
6. **没有找到发布侧的 canary 或 feature-flag 服务**；`kill switch` 一词在本仓库只指 CUA 运行时中止（`docs/cua-permission-broker/zcode-cua-permission-broker.md:29`）。
