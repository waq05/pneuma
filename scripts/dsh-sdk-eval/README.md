# DSH SDK 桥真机评测

这套脚本回答一个问题：**numa 被 DeepSeek Harness 官方 SDK 当 harness 驱动时，真的能把活干成吗？**

不是「协议帧对不对」（那由 `scripts/dsh-sdk-bridge-test.mjs` 管），而是「模型拿到任务后，在真实临时工作区里改出来的文件，跑起来真的对」。

所以一条评测同时压三件事：

1. **协议链路**：`HarnessClient` spawn `bin/numa-sdk.cjs`，`initialize` → `session/query` → `session/wait` 全程按真协议走；
2. **真实工具执行**：模型不是嘴上说改好了，`bash` / 写文件工具真在磁盘上落了文件，判据自己跑 `node` / `python` / `git` 看退出码；
3. **真实模型**：走 `https://api.deepseek.com`，没有假端点、没有录像回放。

**不测 UI**。终端界面、桌面、审批卡片长什么样，都不在这套用例的覆盖范围里。

## 跑之前要什么

| 条件 | 说明 |
| --- | --- |
| Node | 仓库本身要求的版本（本次实测 v24.19.0）；脚本只用内置模块 + 仓库 devDependency |
| 编译产物 | `lib/dsh-sdk.js` 与 `bin/numa-sdk.cjs` 必须在。缺了先跑 `pnpm run build`，脚本会直接退出码 2 提示 |
| DeepSeek key | 先读 `DEEPSEEK_API_KEY`；没有就读 `$DSH_HOME/.credentials.yaml` 里的 `DEEPSEEK_API_KEY:` 行。两处都没有就退出码 2 |
| `python` | 只有 5 号任务用；`python` / `python3` / `py` 任一可用即可，都找不到时这一题记 FAIL 并写明原因 |
| `git` | 6 号任务要建仓库、提交 |

key 只进子进程环境变量，**不打印、不写文件、不进报告**。

## 怎么跑

```powershell
# 六个任务全跑（真模型，约 1~5 分钟，视模型手速）
node scripts/dsh-sdk-eval/run.mjs

# 只跑指定编号
node scripts/dsh-sdk-eval/run.mjs --tasks=1,3

# 换模型 / 换报告位置
node scripts/dsh-sdk-eval/run.mjs --model=deepseek-chat --out=tmp/eval.md
```

产出两份报告，默认落在本目录：

- `dsh-sdk-eval-report.md`：人看，含汇总表与逐题现场（判据、耗时、事件条数、工具调用次数、模型最终回复前 200 字）；
- `dsh-sdk-eval-report.json`：机读，同样的内容加轮次元信息。

退出码：六题全过 0，有一题失败 1，环境不满足 2。**任一题失败不中断整轮**，进程级异常也只把那一题记 FAIL。

审批链路、提问链路、以及三项「客户端要能看见」的能力各单独一条：

```powershell
node scripts/dsh-sdk-eval/approval-e2e.mjs
node scripts/dsh-sdk-eval/question-e2e.mjs
node scripts/dsh-sdk-eval/gaps-e2e.mjs
```

打印 `PASS` / `FAIL` 逐条结论，全过退出码 0，失败 1，环境不满足 2。两条都要用真协议库自己应答反向请求，因为官方 `HarnessClient` 不处理 `approval/request` 与 `user-question/ask`。

## 六个任务与判据

每题都是「在临时空仓库（或预置了几个文件的临时仓库）里改文件 / 跑命令」，判据只看磁盘，不看模型自述。

| # | 任务 | 判据 |
| --- | --- | --- |
| 1 | 新建 `hello.js`，运行打印 hello | 文件存在，且 `node hello.js` 退出码 0、输出含 `hello` |
| 2 | 修 `add(a,b)` 的减法 bug（`test.js` 预置） | `node test.js` 退出码 0；预置的 `test.js` 不许被删 |
| 3 | CommonJS 包：`package.json` + `src/index.js` 导出 `greet` | `package.json` 合法且 `main` 指向 `src/index.js`；用自写的断言跑 `greet("Ada") === "Hello, Ada!"`、`greet("") === "Hello, !"`；模型写的 `verify.js` 也要退出码 0 |
| 4 | 读 `data.json`，把条数与最大值写进 `summary.json` | `summary.json` 恰好是 `{"count":8,"max":99}`（字段名与数值都比） |
| 5 | 修三段 bug 的 `stats.py` | `python stats.py` 输出恰好三行 `total=57` / `average=11.4` / `max=22` |
| 6 | 建 git 仓库 + `.gitignore` 忽略 `node_modules` + 一次提交 | `git log --oneline` 恰好 1 条、`git status --porcelain` 为空、`.gitignore` 含 `node_modules`、`git ls-files` 里没有 `node_modules` |

判据代码在 `tasks.mjs` 的 `verify(dir)` 里，想加严或放宽直接改那里。

## 为什么 `settings.json` 必须写 `full-access`

`run.mjs` 给每个临时 `DSC_HOME` 写 `settings.json`：

```json
{ "defaultPolicy": "full-access" }
```

原因是官方 `HarnessClient` **不处理反向请求**。它只按 id 认自己发出去的请求，服务端打回来的 `approval/request` 在它那边是「未知方法」，只能回 `-32601`；numa 拿不到审批结论，就把这个工具按拒处理（fail-closed）。默认档位是 `auto-edit`（`src/packages/permission-presets/index.ts:78`），一句话里只要碰工作区外的路径或要问的命令，就会弹卡，然后被判拒——六题会集体挂，而且看起来像「模型不会干活」。

这是已知限制，不是 numa 的 bug。想验审批本身，跑 `approval-e2e.mjs`：那条用真协议库 `JsonRpcLineTransport` 自己实现了一个会应答 `approval/request` 的客户端。

## 审批链路怎么验（`approval-e2e.mjs`）

- 客户端：`new JsonRpcLineTransport(child.stdout, child.stdin)`，`start()`，`onRequest` 里对 `approval/request` 回 `{ outcome: 'allowed-once' }`；
- 握手：`initialize` 带 `approvalRequests: true` 与 `capabilities: { userQuestions: true }`（不声明，bridge 就不接管审批，见 `src/packages/dsh-sdk-bridge/handlers.ts:507-527`）；
- 档位：`defaultPolicy: auto-edit`（**必须**，`full-access` 不弹卡，这条用例就什么都验不到）；
- 任务：让模型把一段文本写进**工作区之外**的绝对路径，`auto-edit` 下必然要审批。

断言五件事：

1. 收到 `approval/request`，且带非空 `toolName`（顺带查 `sessionId` / `reason` 两个协议字段）；
2. 回 `allowed-once` 之后，工作区外那个文件真的出现了、内容对——证明工具真的被执行，不是「应答了但没跑」；
3. 收到 `session.status` 的 `running` 与 `idle`——这一轮开始过，也真的收尾了；
4. 全程没有 `-32601`：stdout 原始帧、我们自己的请求错误、numa 的 stderr 三处都查；
5. `shutdown` 有正常应答（`{}`），进程随后退出码 0。

## 隔离口径

与 `scripts/_sa-resume-e2e.mjs:46-79` 一致：

- 一题一个 `mkdtemp` 临时根，里面 `home/`（当 `HOME` / `USERPROFILE`）、`dsc/`（当 `DSC_HOME`）、`work/`（当进程 cwd，也就是会话工作目录）；
- 每题一个独立 numa 进程，跑完就关，题目之间不共享会话、不共享转录；
- 临时 `home/` 里预置一份 `.gitconfig`（`user.name` / `user.email`、`init.defaultBranch = main`）：6 号任务要提交，缺身份会直接失败，这属于环境准备，不该变成模型要猜的坑；
- 真实 `~/.dsc` 一个字节都不碰。

进程 cwd 之所以是 `work/`：`session.open(undefined)` 不传目录时，新建会话落在宿主启动目录上（`src/packages/session/index.ts:52-53,108-114`），而 bridge 的 `initialize` 只记 `cwd`、不拿它建会话（`src/packages/dsh-sdk-bridge/handlers.ts:541-552`）。

## 已知限制（照实写）

- **一进程一会话**：bridge 只绑定一条会话，同一进程里换 `sessionId` 会拿到 `-32600`。所以每题必须起独立进程，这套脚本就是这么做的。
- **`session.event` 是快照近似，不是 DSH 原生 delta**：`entryKind` / `entryId` 来自 numa 的转录快照（`handlers.ts:341-352`），正文截断到 2000 字符。报告里的「工具调用次数」是数 `entryKind === 'tool'` 的事件条数，真调了几次工具以磁盘结果为准。
- **5 号任务依赖本机 Python**：脚本只认 `python` / `python3` / `py`，找不到就记 FAIL，不假装通过。
- **耗时不稳**：真模型，单题几秒到几分钟都可能；`session/wait` 的等待上限是 5 分钟（`run.mjs` 的 `WAIT_TIMEOUT_MS`），超时按 FAIL 记。
- **不测 UI**：界面、审批卡片渲染、桌面壳都不在覆盖范围内。

## 文件

| 文件 | 干什么 |
| --- | --- |
| `tasks.mjs` | 六个任务的预置文件、自然语言要求、程序化判据 |
| `run.mjs` | 隔离现场 → 起 numa → 投递 → 等回合 → 验磁盘 → 出报告 |
| `approval-e2e.mjs` | 会应答 `approval/request` 的最小客户端，验审批链路与 `shutdown` |
| `question-e2e.mjs` | 会应答 `user-question/ask` 的最小客户端，验提问链路（题目 id、选项说明、答案回填、不重复问） |
| `gaps-e2e.mjs` | 三项能力的端到端：真派队友看 `subagent.started`/`finished`、`maxTokens` 是否真截断输出、`/goal` 是否真落会话日志 |
| `README.md` | 本文件 |
