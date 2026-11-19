# numa 改进方案修正记录

对象：`docs/research/harness-engineering/numa/improvements.md`（唯一被改文件）。
依据：`verification/numa-check.md`（验证报告）+ 回源码复核。仓库 `D:\dsc` @ `fix/sandbox-fold-injection` / `8baaf5d9`；跨仓源码 `D:\codex\codex`、`D:\deepseek-harness\deepseek-harness`。
原则：只修证据、行号、措辞、结构缺口；不动 P0/P1/P2 结构与结论方向；核不实的表述降级并在此说明。

| # | 节 | 原表述 | 改后表述 | 依据 |
| --- | --- | --- | --- | --- |
| 1 | §0 开头 | 无说明，9 条摘要与正文 19 条易读成矛盾 | 增加「这 9 条是 19 条里的优先条目（P0 3 / P1 3 / P2 3），不是全部」 | 验证报告 §3「§0 只列 9 条未注明精选」、§4 第 8 条 |
| 2 | §0 P0-1 与 2.2 现状 | 「现在只写在 `docs/development.md:45-46`」 | 「只写在 `docs/development.md:45`」；2.2 同步改为 `:45` | 验证报告 §1 第 6 条：`development.md:45` 是铁律 1，`:46` 已是第 2 条；源码 `docs/development.md:43-46` |
| 3 | 2.2 现状 | 「实测搜遍 `scripts/*.mjs` 没有一条断言这件事」 | 「实测没有一条脚本对 `src/core/**` 全量断言；唯一近似的是 `scripts/dock-browser-test.mjs:195`，只断言 `src/core/dock-browser.ts` 一个文件没有 import」 | 验证报告 §1 第 1 条附注；源码 `scripts/dock-browser-test.mjs:192-195`（负向断言只覆盖单文件） |
| 4 | 2.2 对标 | codex「25 行脚本」；DSH「`scripts/run-gates.ts:388-405`」 | 「91 行脚本」；「`scripts/run-gates.ts:352-356`，`verify-client-domain-graph` 在 `:356`」 | 验证报告 §1 第 10 条与说明 4；源码 `D:\codex\codex\.github\scripts\verify_tui_core_boundary.py` 共 91 行、`D:\deepseek-harness\deepseek-harness\scripts\run-gates.ts:352-356`（`:388-405` 是 `ciSharedStaticGates()`） |
| 5 | 2.2 怎么验收 | 「挂进 `check:core` 的前面」未写改哪处 | 「改 `package.json:35` 的命令串为 `node scripts/check-core-boundaries.mjs && node scripts/check-core.mjs`；夜跑 `check:core` 在 `verify.yml:117`」 | 验证报告 §2「表述不清 2 处」① ；源码 `package.json:35`、`verify.yml:117` |
| 6 | 2.2 代价/风险 | 「`plugin-dep-graph.mjs` 的说明符解析是现成的正则可复用」 | 「只复用四种静态写法的形状（静态 from、动态 `import()`、副作用 `import`、`require`）；捕获组只认 `@pneuma/...`，抓 `ink`/`react`/`electron` 要换成通用裸说明符，不能照抄」 | 验证报告 §1 第 5 条与说明 3、§4 第 6 条；源码 `scripts/plugin-dep-graph.mjs:39-44` |
| 7 | 1.1 现状 | 「219 条被发现的」「剩 45 个」「除了自己，没有任何脚本、`package.json`、CI 引用（`Select-String` 全仓只命中自身与 `development-log.md`）」 | 「215 条被自动发现的（208 条 `*-test.mjs` + 7 条 `ui-*-e2e.mjs`；11 条 `*-e2e.mjs` 里 4 条非 `ui-` 不进发现）」「剩 49 个」；引用事实改为逐条点名：`settings-sections-check.mjs` 被手跑 `desktop/shots/_battery.mjs:9` 与 `docs/archive/ui-shell-parity-audit.md:338`、`docs/archive/dock-browser-control.md:143`、`development-log.md` 提到；`ui-switch-check.mjs` 只在 `docs/superagent-design.md:1141` 与 `development-log.md`；`runtime-package-check.mjs` 除自身注释外无引用；结论改为「没有任何门禁（CI 或探针聚合脚本）引用」 | 验证报告 §1 第 2 条与说明 2、§2「数字口径错误」、§4 第 1–2 条；源码 `scripts/` 实测 280 个 `.mjs` / 208 个 `*-test.mjs` / 83 个 `ui-*-test.mjs` / 11 个 `*-e2e.mjs` / 7 个 `ui-*-e2e.mjs`；`desktop/shots/_battery.mjs:9` 等引用点 |
| 8 | 2.1 现状 | 「10 条 `check:*` 有 6 条从未被任何 workflow 引用」 | 「10 条 `check:*`，除 `check:ui:list`（本地列清单口令）外的 9 条门禁有 6 条从未被任何 workflow 引用」，名单不变；「剩下四条是真的漏了」收为「`check:plugin`/`check:dsh`/`check:remote` 三条是真的漏了」+ `check:all` 是 AGENTS.md:7 的承诺 | 验证报告 §1 第 3 条；源码 `package.json:26-42` 共 10 条 `check:*`，`verify.yml` 只出现 `check:style`/`check:core`/`check:ui`（全文 122 行 `grep` 零命中其余 7 条） |
| 9 | 2.1 改什么 | probe job 补三段 check，未写前置（是否要 `ui-shell build`） | 补「三段插在 `:122` 之后」及理由：`:114-115` 的 `pnpm build` 是 `check:plugin`/`check:dsh` 前提（`package-tests.mjs:13`、`plugin-swap-e2e.mjs:12`、`dsh-compat-check.mjs:14`）；`:119-120` 的 `pnpm -C ui-shell build` 是 `check:remote` 壳档断言前提（`remote-e2e.mjs:31`、`:669` 读 `lib/ui/assets/index.html`，缺了退化 `:757` 段） | 验证报告 §2「表述不清 2 处」② ；源码 `verify.yml:111-122`、`remote-e2e.mjs:31`/`:669`/`:757` |
| 10 | 2.5 怎么验收 | 「夜跑绿即通过；故意写脏文件让夜跑红」 | 改为可本地自证：`test -z "$(git status --porcelain)"` 退出 0 为判据；临时让探针写 `zz-dirty.txt` 后 `git status --porcelain` 非空且上述命令退出 1，还原后退出 0 | 验证报告 §2「验收方式不一致」、§4 第 4 条；文首第 6 行「判据一律是命令加退出码」 |
| 11 | 3.1 现状 | 「`docs/development.md:15-16` 指向 `testing-101.md`、`testing-design.md`，两个文件都不存在」 | 「`docs/development.md:15-17` 三条链接分别指向 `testing-101.md`、`testing-design.md`、`testing-detailed-design.md`，三个文件都不存在」 | 验证报告 §4 第 7 条；源码 `docs/development.md:15-17`，`Test-Path` 三个文件均为 False |
| 12 | 3.1 漂移表 | 同行写成 `:15-16`、两个文件、「删除这两行」 | 改为 `:15-17`、三个文件、「删除这三行」 | 同 #11 |
| 13 | §0 P1-6 与 4.2 现状 | 缺陷链路不完整：只写「从内存环取 200 行」，未点明声明 300、`tail(300)` 调用点、全程不读磁盘 | 写全链路：`bundle.ts:21` `LOG_TAIL_LIMIT = 300` → `doctor/index.ts:183` `log?.tail(300)` → `log/index.ts:188-192` 只切 `ctx.logger.buffer`、`:48` `TAIL_MAX = 200` 截断 → 从不读磁盘日志（`:185` 的 `file()` 只有 log 插件自己用） | 验证报告 §1 第 4 条；源码 `src/packages/doctor/bundle.ts:21`、`src/packages/doctor/index.ts:183`、`src/packages/log/index.ts:48`/`:185`/`:188-192` |
| 14 | §5 批次表 | 第 1 周「改 `:15-16`」；第 5–6 周缺 1.5、4.5 归属 | 第 1 周改 `:15-17`；第 5–6 周补「1.5 异常/边界 24 格（加到 1.1 的 `probe-inventory-check.mjs` 里）」与「4.5 两个只读入口」，并写清依赖（1.5 依赖第 1 周 1.1；4.5 与 4.1/4.2 无依赖） | 验证报告 §3 批次表、§4 第 3 条；1.5 改的是 1.1 的同一脚本（`improvements.md` 1.5 改什么），4.5 与 4.1 的 `tn` 无引用关系 |
| 15 | §7 本次没验 | 「我只能证明『没有任何脚本引用它们』」；「那 5 条没人跑的 `*-check.mjs`」未定义 | 改为「没有任何门禁（CI 或探针聚合脚本）引用它们」；写明 5 条 = 正文点名 3 条 + `_market-source-check.mjs`、`_market-speed-check.mjs` | 验证报告 §1 第 2 条（`_battery.mjs` 是手跑临时电池、不是门禁）；源码扫描：不在 `check-p0.mjs` 与 `package.json` 的 `*-check.mjs` 正好 5 个 |

## 9 项必改完成情况

1. P0-2 措辞：完成（#7；§0 P0-2 原文已是「没有任何门禁引用」，无需改动，与 1.1 保持一致）。
2. 跨仓引用：完成（#4）。
3. `/doctor --bundle` 缺陷链路：完成（#13）。
4. 行号偏移 219/45 → 215/49：完成（#7）。
5. §5 补 1.5、4.5：完成（#14）。
6. 2.5 验收补退出码：完成（#10）。
7. 「正则可复用」口径：完成（#6）。
8. `docs/development.md:15-17` 三条断链：完成（#11、#12）。
9. 其余必改项（验证报告 §4 第 8 条、§2 的 2 处表述不清、§1 附注 1）：完成（#1、#5、#8、#9、#3）。

## 降级表述说明

- 2.2 原「搜遍 `scripts/*.mjs` 没有一条断言」不成立（`dock-browser-test.mjs:195` 对单个文件有负向断言），降级为「没有全量检查，只有单文件近似断言」（#3）。
- 2.2 原「现成的正则可复用」不成立（捕获组只认 `@pneuma/`），降级为「复用四种写法的形状，捕获组要改」（#6）。
- 1.1 原「没有任何脚本引用」不成立（`_battery.mjs` 与 docs 有引用），降级为「没有任何门禁引用」，结论方向不变（#7、#15）。
