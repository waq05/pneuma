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
- **有会话正在跑时不允许删**：`removalRefusal` 先看有没有在跑的回合；干净但空闲的树可以删，用完它的会话之后按「目录不存在」降级（只读降级不在本包，见 `packages/session` 的 `usableDir`）。
- **不检查终端**：numa 的 dock 终端没有「按初始目录列终端」的接口，所以本包只查会话。终端正开在树里时删除会被 Windows 的文件占用挡住，报的是 git 的原文。
- **monorepo 只支持「项目主目录在仓库内」这一种**：会话 cwd 落在 `<工作树>/<主目录相对仓库的路径>`；起点里没有这个子目录时直接拒（`invalid-start-ref`），不留半成品。
- **管理弹窗与勾选框不在本批**：这一批只交宿主侧（三个方法 + 创建进度面），界面入口在下一批。

## 行与开关

- 行 id `worktree`，包名 `@pneuma/worktree`，order 321（紧跟 `git` 的 320：读的是同一个仓库）。
- resolution 是 overridable。
- 默认开：`cordis.patch.yml` 里没有 `disabled`。
- inject 三个服务：`session` / `agent` / `surfaces`；provide 一个 `worktree`（`createSession` / `list` / `remove`）。
- 三个宿主方法在 `createWorktreeSession` / `listWorktrees` / `removeWorktree`：进 `core/host-methods.ts` 的白名单与 `core/ui-methods.ts` 的界面放行面（含实参规格），手机远控不放行。
- 目录布局：`<DSC_HOME>/worktrees/<4 位 hex>/<仓库名>`（`core/worktree.ts` 的 `resolveManagedRoot`）。放在数据根而不是项目里的理由是「用户的仓库永远干净」。
- 判断规则抽在 `sessions.ts`（零依赖纯函数，单测在 `tests/worktree.spec.ts`）：谁在用这棵树、凭什么拒绝删除。
