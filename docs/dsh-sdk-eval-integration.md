# 把 numa 接到评测平台

这篇给两类接入方看：用 DeepSeek 官方 JS 客户端的（A），和用 Python 评测框架的（B）。

先说清三个角色，后面才不会绕：

| 角色 | 干什么 | 谁提供 |
|---|---|---|
| 出题判分的 | 决定问什么、跑完怎么判、汇总成绩 | 评测方 |
| 遥控器（客户端） | 启动 numa、发题目、收结果、应答审批 | 评测方准备 |
| 干活的 | 接到题目后真的改文件、跑命令 | **numa**（`bin/numa-sdk.cjs`） |

numa 提供的是「能被遥控」那一半。协议是换行分隔的 JSON-RPC 2.0，走 stdio，所以
**评测平台用什么语言写的都行**——Python 平台完全可以用 `subprocess` 拉起这个 Node 进程。
唯一的差别是「那个语言有没有现成的遥控器库」。

| | JS | Python |
|---|---|---|
| 官方客户端 | `@deepseek-ai/dsh-sdk-client`（npm，0.0.1-rc.1） | **没有发布**（PyPI 上的 `deepseek-harness` 是模型封装，不驱动 runtime） |
| 本仓库提供 | 评测脚本直接用官方客户端 | `scripts/dsh-sdk-eval/python/` 下自写的一份 |

## A：用官方 JS 客户端接

### 最小代码

```js
import { HarnessClient } from '@deepseek-ai/dsh-sdk-client'

const client = new HarnessClient({
  command: process.execPath,
  args: ['/abs/path/to/bin/numa-sdk.cjs'],
  cwd: taskDir,                       // 新会话的目录就是它
  env: { ...process.env, HOME: tmpHome, USERPROFILE: tmpHome, DSC_HOME: tmpDsc, DEEPSEEK_API_KEY: key },
  requestTimeoutMs: 1_800_000,
})
client.start()
await client.initialize({ cwd: taskDir, provider: 'deepseek', model: 'deepseek-chat' })
await client.request('session/query', { sessionId, contentBlocks: [{ type: 'text', text: issue }] })
await client.request('session/wait', { sessionId }, 1_800_000)
await client.close()
```

或者用高层封装 `DeepSeekHarness.run()`，它自己完成「投递 → 等 idle → 收事件」，
返回 `{ sessionId, finalResponse, events, notifications }`。已实测可用。

### 五条必读

1. **`initialize` 三项必填**：`cwd`、`provider`、`model`。`provider` / `model` 必须是
   numa 的 `config.yaml` 里存在的端点与模型名，否则回 `-32602` 并列出可用值。
2. **每题隔离 `HOME` / `USERPROFILE` / `DSC_HOME` 三个都要设**。只设一个的话另一条
   回退路径仍会读到真实用户目录（配置、权限档、会话库全会被污染）。
3. **官方客户端不处理反向请求**：`approval/request` 会拿到 `-32601`，工具被
   fail-closed 拒掉。所以用官方客户端时必须把权限设成不问——在 `$DSC_HOME/settings.json`
   写 `{"defaultPolicy":"full-access"}`。要验审批链路本身，用自写客户端（见 B）。
4. **一题一进程、串行**。协议没有 cancel 方法，放弃一轮只能关进程；超时要靠平台杀进程。
5. **`session/wait` 的收口比真正空闲晚 200–350ms**（桥内有一次静置复看），别把超时卡得太死。

### 平台能拿到什么

- `finalResponse`：模型最终回复文本（规范 `assistant/message` 事件拼出来）。
- `session.event`：**助手正文与入队回执是规范形状**；工具卡、system 行是近似载荷
  `{ type: 'transcript', entryKind, text? }`，**没有**结构化的工具名/参数/结果。
  按「文件与命令结果」打分的平台不受影响；按事件流给工具调用打分的平台需要这一层，
  现在拿不到（要补的话改动很小，见 `src/packages/dsh-sdk-bridge/handlers.ts` 的
  `eventPayloadOf`）。
- `subagent.started` / `subagent.finished`：真派队友时才发；`parentSessionId` 是
  客户端的 sessionId。

## B：Python 评测框架

### 为什么不用容器也能接

SWE-bench 那类框架的契约是「给我一个 patch」，不是「agent 必须在容器里跑」。所以最省事的
接法是：**numa 在宿主上跑，改完仓库，我们把 `git diff` 抓出来当 patch**，框架再拿去容器里
应用与跑测试。这样不必先解决「numa 能不能在 Linux 容器里跑」这个未验证的问题。

### 三个文件

| 文件 | 干什么 |
|---|---|
| `numa_client.py` | 客户端本体：起进程、握手、投递、收事件、应答审批/提问、干净退出。只依赖标准库 |
| `solve_patch.py` | 一道题跑一遍并产出 patch，可直接当命令行用 |
| `selftest.py` | 无 key 自测（用仓库自带的假端点），验两条链路 |

### 命令行用法

```bash
python scripts/dsh-sdk-eval/python/solve_patch.py \
  --repo /path/to/checkout \
  --issue-file /path/to/issue.txt \
  --provider deepseek --model deepseek-chat \
  --base-url https://api.deepseek.com \
  --api-key-env DEEPSEEK_API_KEY \
  --out /tmp/pred.patch
```

patch 的抓法是「先 `git add -A` 再 `git diff --cached`」：`git diff` 看不到未跟踪的新文件，
而 agent 最常见的产出恰恰是新建文件。抓完把索引 `reset` 回去，工作区不动。

### 在代码里调

```python
from numa_client import NumaClient, numa_args

client = NumaClient(numa_args("/path/to/numa"), cwd=task_dir, env=my_isolated_env,
                    on_approval=lambda p: {"outcome": "allowed-once"})
client.start()
client.initialize(cwd=task_dir, provider="deepseek", model="deepseek-chat")
client.query("eval-1", issue_text)
client.wait_idle("eval-1", timeout=1800)
patch = my_patch_function(task_dir)
client.close()
```

`on_approval` / `on_question` 是这一份比官方 JS 客户端强的地方：官方客户端根本没注册反向
请求处理器，审批必然被拒；这里能真的应答，于是「审批 → 放行 → 工具执行」整条链路可用。

### 自测

```bash
python scripts/dsh-sdk-eval/python/selftest.py
```

两个场景，不用 key：工作区内写文件走完整链路；工作区外写文件必须经过一次审批。
实测 2 个用例 9.7 秒全过。

## 实跑过：30 道真题

不是只验证「能握手」，而是真的跑完了 SWE-bench Verified 的一道道真题：给 numa 一个真仓库
和一段真 issue，它改出 patch，再按官方口径判分。脚本见
[scripts/dsh-sdk-eval/swe/](../scripts/dsh-sdk-eval/swe/README.md)。

一次随机抽样（Django 4.2 + 5.0，种子 20261125，模型 `opencode/deepseek-v4.1-flash`）：

| 项 | 数 |
|---|---|
| 抽到的题 | 30 |
| 判上分的题 | 25 |
| 修对（`resolved`） | 19 |
| 改错（`model_failed`） | 4 |
| 宿主判不了（`unverifiable`） | 1 |
| 空 patch | 1 |
| 没判上分（环境/数据） | 5 |

判上分的题里修对 19/25 = 76.0%；按抽样的 30 题算 19/30 = 63.3%。单题模型耗时中位数 180 秒（最快 60 秒，最慢 839 秒）；工具调用中位数 22 次（7–87 次）。

**这些数字不能当 SWE-bench 成绩用**：它在宿主 Windows 上跑、用宿主这份 Python 依赖组合，
官方镜像是固定版本的 Linux 容器。同一批题换官方镜像重跑，数字会变。

## 判分口径（比「能跑」更要紧）

判「修好了」要求**观察到目标用例 ok**，不是「失败清单里没有它」。区别在于：目标用例被
skip、或者它所在类 `setUpClass` 抛异常导致根本没执行，都不会出现在失败清单里——按后者
判，这四种情况全变成假通过，我们的独立验证就是这么把第一版判分脚本打穿的。

结论因此分四种：`resolved` / `model_failed`（目标失败或回归掉了）/ `unverifiable`
（目标被 skip 或没出现，宿主跑不了，不能说模型没修好）/ `untrustworthy`（这一跑本身
不可信）。把环境问题算成模型失败，是评测里最常见的脏数据。

## 共同的限制（两条路都一样）

- **一进程一会话**：同一时刻只能跑一题。几十题串行没问题；上百题要先加并发调度。
- **没有 cancel 方法**：超时 = 杀进程，平台侧要为每题设置进程级超时。
- **`session/working-directory/set` 不支持**：numa 的目录是会话自己的数据，别用它改目录，
  换目录请用新的 `sessionId` 再 `initialize`。
- **嵌套队友的 `parentSessionId`** 是 numa 内部 id（客户端只认识根会话）。
- `initialize.maxTokens` 只约束会话模型请求；压缩摘要用模型自己的上限，不受它约束。
