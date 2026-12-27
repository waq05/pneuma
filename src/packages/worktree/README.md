# worktree（受管工作树）

一句话：worktree 包让「新建会话」可以跑在一条独立的 git 检出里——会话的 cwd 指向那条检出，主检出不动。

## Model Experience（模型体验）

- **不注册任何工具**：模型看不到「工作树」这个概念，它只知道自己的工作目录是某条路径。整个包没有一处 `ctx.tools` 调用。
- **提示词贡献为零**：没有 `ctx.prompt` 调用。模型读到的项目文件和主检出不同，那是因为 cwd 变了，不是因为多了一段说明。
- **模型手里的 git 权限没有变松**：模型仍然只能经 bash 跑 git，`git worktree add` 在命令审批里照旧算写操作（`core/command-policy.ts:387`）。这个包用的 `git` 是宿主自己的执行口，与模型那条路是两条。
- **停用之后**：勾选框、进度卡与管理入口一起消失；**已有**的工作树会话照常可用——cwd 写在会话 jsonl 的 meta 首行里（`core/session.ts` 的 `SessionMeta.worktree`），与插件在不在无关。
- 一条会话一旦落在工作树里就不再搬：cwd 是出生时写死的（`packages/session/index.ts:99-114`），这个包只负责「生下它的时候在树里」。

## Known Limitations（已知限制）

- **新树里没有依赖目录**（`node_modules` 之类）：`git worktree add` 只检出已跟踪的文件，依赖要在树里自己装一次。要连带被忽略的文件，得在源仓库根放一份 `.worktreeinclude`（gitignore 语法）——没有这个文件就什么都不拷，包不猜默认清单。
- **`.worktreeinclude` 里列大目录会很慢**：逐个文件拷，只有支持写时复制的文件系统（APFS / btrfs）才省空间，Windows 上是完整拷贝。
- **建树失败不留任何东西**：失败时回滚目录与 git 登记，并把错误抛给界面（输入框下面那行提示里带 git 原文尾部）。所以没有「重试」按钮——重试就是再点一次发送。
- **起点解析不到时先把话说清楚**：起点默认 HEAD，仓库里一个提交都没有（刚 `git init`，或 clone / fetch 半途失败、HEAD 停在 `refs/heads/.invalid`）时建不出树。宿主在 `resolveCommit` 里先按 `--quiet` 探一次、再不带 `--quiet` 问原因、查一次 `symbolic-ref --short HEAD`，由 `core/worktree.ts` 的 `startPointErrorText` 拼出一句能照做的话；界面同时读 git 读数里的 `headMissing`，把输入区那颗工作树开关置灰并说明原因，不等发送才失败（2026-12-14 现场）。
- **有会话正在跑 / 有终端开着时不允许删**：`removalRefusal` 先看有没有未归档会话在跑（归档会话仍展示但不算占用），再看 dock 终端（`desktop-dock` 的 `terminalsUnder`：Linux / macOS 读子进程实际 cwd，其它平台按 `term-input` 里的简单 `cd` 追踪；应用外终端与持久终端检测不到，确认框会提示先关闭）；干净但空闲的树可以删，用完它的会话之后按「目录不存在」降级（只读降级不在本包，见 `packages/session` 的 `usableDir`）。
- **读不到改动不会静默删目录**：`git status` 失败 / 超时 / `.git` 损坏时列表 `dirty` 是三态里的 `null`（不是 `false`，也不等于目录缺失）；删除默认拒 `git-failed`，只有显式 `force`（界面确认框里写明「读不到改动、可能丢失」）才走强制清理，清理后会复核目录确实消失，残留则报错。归档会话只进展示列表，不算 `sourceMissing` 的占用。
- **monorepo 只支持「项目主目录在仓库内」这一种**：会话 cwd 落在 `<工作树>/<主目录相对仓库的路径>`；起点里没有这个子目录时直接拒（`invalid-start-ref`），不留半成品。
- **设置区的设备维度没有**：ZCode 的设置页能切本机 / 远端设备；numa 是单宿主进程，设置 → 工作树只列本机的受管工作树（远端控制手机端另说，也不在手机遥控放行面上）。
- **占用测量并发有上限、不跟随符号链接**：`measureWorktree` 只算 `lstat` 大小（目录遍历与 `lstat` 按 `WORKTREE_MEASURE_CONCURRENCY` 限流，结果按 root mtime / TTL 缓存），Windows 上大仓库依赖目录会慢一些；设置页并发两棵、保留在跑测量，刷新不堆叠同一路径的后端遍历。

## 界面入口

- **输入区**：`worktree` 开关 + 分支钮（勾上后变成「从哪个起点检出」，只记录 ref，不切当前分支）+ 创建进度卡。
- **侧栏**：工作区分组右键 →「工作树…」按仓库列出该仓库的受管树（打开会话 / 删除 / 移除失效记录）。
- **设置 → 工作树**（`ui-settings/ui/worktrees.tsx`，分区 id `worktrees`）：全局列本机全部受管树，按源仓库分组；逐棵显示占用 / 最近修改时间 / HEAD 提交说明，支持按仓库筛选、刷新、打开会话（多条会话弹出列表，含已归档标记）、删除（有改动 / 源仓库缺失的确认文案不同）与目录缺失时的「移除记录」；行尾「更多操作」里是在文件管理器中打开与复制路径。
- **分叉**：侧栏分叉位置选择器里勾「在新工作树里分叉」，可把源目录未提交的改动（暂存 / 未暂存 / 未跟踪）一起带过去。
- **TUI**：`/worktree` 浮层列出 / 打开 / 删除当前仓库的受管树；`/worktree new <ref|-> <首条消息>` 新建。TUI `/settings` 里本分区只给一行引导（全局清点在桌面端设置页）。

## 行与开关

- 行 id `worktree`，包名 `@pneuma/worktree`，order 321（紧跟 `git` 的 320：读的是同一个仓库）。
- resolution 是 overridable。
- 默认开：`cordis.patch.yml` 里没有 `disabled`。
- inject 四个服务：`session` / `agent` / `surfaces` / `settings`；provide 一个 `worktree`（`createSession` / `list` / `measure` / `remove` / `forkSession`），并注册设置分区 `worktrees`（`inSettings: true`、`custom: true`）。
- 宿主方法在 `createWorktreeSession` / `listWorktrees`（`repo` 可省 = 全局）/ `measureWorktree` / `removeWorktree`：进 `core/host-methods.ts` 的白名单与 `core/ui-methods.ts` 的界面放行面（含实参规格），手机远控不放行。`forkSession` 的可选第三参 `{ worktree: { ref?, carryChanges? } }` 走同一条界面放行面。
- 目录布局：`<DSC_HOME>/worktrees/<4 位 hex>/<仓库名>`（`core/worktree.ts` 的 `resolveManagedRoot`）。放在数据根而不是项目里的理由是「用户的仓库永远干净」。
- 判断规则抽在 `sessions.ts`（零依赖纯函数，单测在 `tests/worktree.spec.ts`）：谁在用这棵树、凭什么拒绝删除；盘点与测量在 `inventory.ts`（`tests/inventory.spec.ts`）；真 git 的源仓库反推与改动搬运在 `tests/fork-changes.spec.ts`。
