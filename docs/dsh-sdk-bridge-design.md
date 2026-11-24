# DSH SDK 协议桥（dsh-sdk-bridge）设计

> 状态：设计稿，**未写代码、未编译、未跑测试**。本文的「可行性」全部来自读源码，不来自运行。
> 证据一律写 `文件:行号`；查不到的地方明说查不到。

## 1 一句话

给 numa 加第三个入口形态：进程启动时不挂 `host-stdio`，改挂一个说 **DSH SDK 协议**的插件，于是 DeepSeek Harness 的 Python / TypeScript SDK 能直接把 numa 当成一个 harness 来跑评测。

## 2 目标与非目标

目标：

1. numa 能被 DSH 的 SDK 客户端以 `spawn + stdio JSON-RPC` 的方式驱动。
2. 实现 DSH 协议的 8 个客户端方法、2 个反向请求、6 个通知（`packages/sdk/protocol/src/types.ts:210-219`、`:194-207`、`:240-242`）。
3. 改动只在「加一个 surface + 加一个包 + 加一个 bin 入口」，不碰 `src/core/` 的业务逻辑。

非目标：

1. 不做协议版本协商。DSH 自己也没有（`packages/sdk/protocol/README.md:140`），`serverInfo.version` 填 `0.0.1` 即可。
2. 不支持同一 bridge 进程里并发多个会话跑测评——受 numa 审批口径限制，理由见 §7.1。
3. 不做 token 级流式事件。numa 快照里没有 delta，只能给消息级事件，见 §7.2。

## 3 形态：第三个 surface + 一个包 + 一个 bin

现在启动流程是 `launch(surface, failureLabel)`（`src/host/launch.ts:42`），surface 只有三个值（`src/core/plugin-loader.ts:1326`）：

```ts
export type ApplicationSurface = 'tui' | 'headless' | 'none'
```

每种 surface 决定哪些行不挂，出处只有一张表（`src/core/plugin-loader.ts:1335-1346`）：

```ts
tui:      ['host-stdio'],
headless: ['tui'],
none:     ['tui', 'host-stdio', 'remote'],
```

**改动：加第四个值 `sdk`，并在其余三档里把新行跳过。**

```ts
export type ApplicationSurface = 'tui' | 'headless' | 'none' | 'sdk'

tui:      ['host-stdio', 'dsh-sdk-bridge'],
headless: ['tui', 'dsh-sdk-bridge'],
none:     ['tui', 'host-stdio', 'remote', 'dsh-sdk-bridge'],
sdk:      ['tui', 'host-stdio', 'remote'],
```

为什么这样改：`SURFACE_ROW_SKIPS` 是「界面形态决定哪些行不挂」的唯一出处（`plugin-loader.ts:1331-1333`），入口只传 surface、不许自己判断。加一个值比在两个入口里各写一句 `if` 干净，而且 `Record<ApplicationSurface, ...>` 是穷举类型，漏填会编译报错。

三件套照 `host-stdio` 抄（`src/packages/host-stdio/package.json:24-32`、`cordis.patch.yml:3-4`）：

| 文件 | 内容 |
|---|---|
| `src/packages/dsh-sdk-bridge/package.json` | `name: "@pneuma/dsh-sdk-bridge"`；`pneuma.order: 9030`（host-stdio 是 9010，remote 是 9020，新连接类排最后） |
| `src/packages/dsh-sdk-bridge/cordis.patch.yml` | `insert: [{ id: dsh-sdk-bridge, name: '@pneuma/dsh-sdk-bridge' }]` |
| `src/packages/dsh-sdk-bridge/index.ts` | 协议实现，`inject: ['ui', 'agent', 'session', 'approval', 'ask', 'transcript']` |

再加一个 bin 入口，照 `src/headless.ts` 抄（12 行）：

```ts
// src/dsh-sdk.ts
import { launch } from './host/launch.js'
void launch('sdk', '[numa] dsh-sdk 启动失败：')
```

`bin/numa-sdk.cjs` 照 `bin/headless.cjs` 抄：它是 CJS shim，动态 `import` 编译产物 `lib/dsh-sdk.js`（`bin/headless.cjs:20`）。构建不需要改配置——`build` 是 `tsc -p tsconfig.json`（`package.json:27`），`src/dsh-sdk.ts` 会自然编译成 `lib/dsh-sdk.js`。

## 4 协议映射

### 4.1 客户端请求

| DSH 方法 | numa 落点 | 说明 |
|---|---|---|
| `initialize` | 记下 `cwd` / `provider` / `model`；必要时 `ctx.llm.setModel` | 返回 `{serverInfo:{name:'deepseek-harness-sdk-runtime', version:'0.0.1'}}`。名字必须逐字一致（`types.ts:6`） |
| `session/query` | `ctx.agent.followup(text, images, sessionId)`（`types.ts:873`）；先做四条命令识别（`/compact` 走 `ctx.compact.run()`） | 返回 `{kind:'prompt', messageId}`，`messageId` 由 bridge 生成 UUID（理由见 §7.3） |
| `session/prompt` | 同一入口 `followup`，天然不解析命令 | `followup` 是纯投递（`session-core/loop.ts:214-239`），与 DSH 的「不路由斜杠命令」一致，见 §7.4 |
| `session/resume` | `ctx.session.open(filePath)` | `sessionId → filePath` 从 bridge 的映射表取 |
| `session/wait` | 等 `dsc/agent-status` 到 `idle`，或 `dsc/turn-end` | 两者的区别见 §5.2 |
| `session/working-directory/get`/`set` | `ctx.session.current().meta.cwd` / `ctx.session.open` 配合 | numa 的会话目录写在 meta 里，不能事后改；建议只读、`set` 返回错误 |
| `shutdown` | 调 `interrupt()` 后 `process.exit(0)` | `interrupt` 让回合以 aborted 收尾（`types.ts:877`），比直接杀进程干净 |

### 4.2 服务端通知

| DSH 通知 | numa 来源 |
|---|---|
| `session.event` | `ctx.transcript.subscribe` + 快照差分（§5.1） |
| `session.status` | `dsc/agent-status` 事件的 `working`/`idle` 直接映射（`plugin-development.md:696`） |
| `session.query.completed` | `dsc/turn-end` 的 `reason` + 最后的助手文本 |
| `subagent.started` / `subagent.finished` | `dsc/agent-status` 里队友的进出，或直接不发（评测不要求） |
| `user-question.cancelled` | 提问被 `interrupt` 打断时发 |

### 4.3 反向请求

| DSH 请求 | numa 落点 |
|---|---|
| `approval/request` | 订阅审批卡（§5.3），拿到答案后 `ctx.approval.answer(...)`（`types.ts:264`） |
| `user-question/ask` | `ctx.ask.pendingQuestion()` 轮询 + `ctx.ask.answerQuestion(answer)`（`types.ts:404-417`） |

## 5 五个关键机制

### 5.1 快照差分成事件

numa 没有落盘事件的流，只有 80ms 节流的全量快照（`host-stdio/README.md:19`）。做法：

1. `ctx.transcript.subscribe` 拿快照（`types.ts:780`）。
2. 记住上一帧的 `entries.length` 和每条 `entry.id`。
3. 新增的条目逐个包成 `session.event` 发出去。
4. 不产生事件的帧只更新缓存、不发。

代价写在 §7.2。

### 5.2 session/wait 的判定

两个信号要一起用：

- `dsc/agent-status` 给 `idle`（`plugin-development.md:696`）——整个 agent 停了。
- `dsc/turn-end` 给 `completed` / `aborted` / `error`（`plugin-development.md:695`）——这一轮结束。

差别：`turn-end` 之后可能有后续轮（目标续跑、插话）。DSH 的 `session/wait` 要求「根会话空闲且子代理收工」才算完（`protocol/README.md:61`）。所以判定条件是 **`turn-end` 之后紧接一次 `agent-status = idle`**，不是只看前者。

### 5.3 审批卡：这是唯一有实质难度的点

numa 的审批是**拉取式**：界面看快照里的 `surfaces.pendingApproval`（`approval/index.ts:1551`），再调 `answer()`。DSH 是**推送式**：运行时发请求、阻塞等回答。

而且 `pendingView()` 和 `answer()` 都只作用于**当前查看的会话**（`approval/index.ts:1460-1480`，注释原话：「后台会话的卡留在它自己的会话里」）。`pendingFor(filePath)` 能按路径查「有没有」，但不给卡的内容（`approval/index.ts:1469-1474`）。

两条可行路线：

**路线 A（推荐）：走 approval 服务，接受单会话约束。**
- bridge 登记 `interactive`（`types.ts:1593-1598`，`kind: 'host'`，`reachable()` 恒真）。不登记的话，审批插件会认为「没人能答」，立刻按拒处理（`approval/index.ts:838-840`），评测得 100% 拒绝，这在 headless 里是立刻发生的。
- 订阅 `dsc/changed`，发现 `surfaces.pendingApproval` 非空就发 `approval/request`。
- 收到回答 → `approval.answer(...)`。
- **约束：一个 bridge 进程只跑一条会话。** 因为卡只在当前查看的会话里可见。

代价：并发多会话评测不支持。收益：测的是真实的 numa 审批行为，包括 numa 自己的规则、`allow-always`、审计（`approval/index.ts:1484-1499`）。

**路线 B：自注册守卫，绕开 approval。**
- `ctx.guards.register({ id, order: 25, decide })`，order 排在审批环（30）之前（`plugin-development.md:586`）。
- 自己把请求发给上游，拿到答案后返回 `{action:'pass'}` 或 `{action:'deny', reason}`。

代价：要自己重写「该不该问」的策略（风险等级、权限模式、沙箱判定），而且会跳过 numa 的审计与永久允许规则。**最要紧的是：被测的 numa 和用户用的 numa 行为不一样，评测失真。**

推荐 A。B 只在「需要精确复现 DSH 的审批语义」时考虑。

**已定（2026-11-24）：走路线 A。** 代价是「一进程一会话」，用户已接受，演进路径见 §12。

### 5.4 会话标识映射

DSH 的 `sessionId` 是不透明字符串；numa 的会话有两套标识，**两个都要映射**：

| numa 标识 | 从哪拿 | 谁要它 |
|---|---|---|
| jsonl 绝对路径 | `ctx.session.current().filePath` | `ctx.session.open(path)` 恢复会话 |
| `meta.id` | `ctx.session.current().meta.id` | `ctx.agent.followup(text, images, sessionId)` 投递消息 |

**这是 2026-11-24 实测踩到的坑**：`followup` 的第三参要的是 numa 的 `sessionId`（即 `meta.id`），传 DSH 那串 `"s1"` 会让它「查不到常驻 agent」，消息被静默丢弃——不报错、不写日志，看起来就是「发了没反应」。设计初稿只写了「sessionId → 路径」，漏了这第二个映射。

bridge 维护两个 `Map<string, string>`：

- 首次 `session/query` 带未知 `sessionId` → 调 `ctx.session.open(undefined)` 新建，同时记下 `current().filePath` 与 `current().meta.id`。
- 之后的 `followup` 用 `meta.id`，`session/resume` 用 `filePath`。
- 断线重连 → 映射丢失，只能重来。写进验收标准的已知限制。

### 5.5 超时与中断

DSH 协议**没有 cancel 方法**（`protocol/README.md:140-142`，`server/README.md:216`）。所以：

- 客户端关掉 stdin / 杀进程 → bridge 收到 EOF → 先 `ctx.agent.interrupt()`（`types.ts:879`）让回合以 aborted 收尾，写完日志再 `process.exit(0)`。
- 这一步 numa 比 DSH 自己的实现更干净：DSH 的结论是「客户端放弃一轮就关进程」，日志可能是断的。bridge 能把 `aborted` 写完整。

## 6 可行性核对

| # | 断言 | 证据 | 结论 |
|---|---|---|---|
| 1 | 启动流程支持按 surface 选插件 | `src/host/launch.ts:42`、`plugin-loader.ts:1426` | ✅ 只需加枚举值 |
| 2 | 行跳过表是唯一出处，可穷举 | `plugin-loader.ts:1335-1346`，类型是 `Record<ApplicationSurface, ...>` | ✅ 漏填编译报错 |
| 3 | 新入口可以只换协议插件、不换内核 | `src/headless.ts:1-12` 只有 `launch('headless', ...)` 一行实质逻辑 | ✅ 照抄即可 |
| 4 | 能往任意会话投递消息 | `types.ts:873` `followup(text, images?, sessionId?, ...)` | ✅ 有 sessionId 参数 |
| 5 | 能恢复指定会话 | `types.ts` 的 `SessionService.open(filePath?)` | ✅ |
| 6 | 有「一轮结束」事件 | `plugin-development.md:695` `dsc/turn-end` | ✅ |
| 7 | 有「agent 停了」事件 | `plugin-development.md:696` `dsc/agent-status` | ✅ |
| 8 | 能订阅快照变化 | `types.ts:780` `subscribe` | ✅ |
| 9 | 能登记「有人在看」 | `types.ts:1593-1598` `InteractiveService` | ✅ |
| 10 | 审批卡能从快照读到 | `approval/index.ts:1551` `surfaces.register('pendingApproval', ...)` | ✅ 但只限当前会话 |
| 11 | 能应答审批 | `types.ts:264` `answer(answer, source)` | ✅ |
| 12 | 能接管模型提问 | `types.ts:404-417` `pendingQuestion` / `answerQuestion` | ✅ |
| 13 | 能取消回合 | `types.ts:879` `interrupt(filePath?)` | ✅ numa 有，DSH 没有 |
| 14 | 新入口不用改构建配置 | `package.json:27` `tsc -p tsconfig.json`；`tsconfig.json:28` `"include": ["src"]` | ✅ 放 `src/` 下就编 |
| 14b | 新包名能解析 | `tsconfig.json:19` `"@pneuma/*": ["src/packages/*", ...]` | ✅ 放对目录即可 |
| 15 | numa 能拿到 messageId | `contract/snapshot.ts:124` `submit()` 返回 void；`types.ts:873` `followup()` 也返回 void | ❌ 拿不到，bridge 自己造 |
| 16 | `followup` 不解析斜杠命令 | `session-core/loop.ts:214-239` 只有两条分支，无命令判断；派发在 `runtime/index.ts:4`、`:469-472` | ✅ 原文投递天然成立 |

**没验证的**：`ask` 插件的 `pendingQuestion()` 有没有同样的「当前会话」限制（我没读 `src/packages/ask/index.ts`）。

## 7 硬约束与代价

### 7.1 一个进程一条会话

审批卡只对当前查看的会话可见（`approval/index.ts:1460-1465`）。所以 bridge 不支持「一个进程并发跑多条评测会话」。评测框架要么一题一进程一 home，要么串行。

一题一进程正好符合 Harbor 的隔离要求，所以这条约束在评测场景里不算损失，但必须写进使用说明——否则有人拿它跑并发，会看到「审批卡凭空消失、工具被拒」。

### 7.2 事件是有损的

numa 只给 80ms 全量快照，没有 delta，也没有 DSH 那种带 event id 的落盘事件（`host-stdio/README.md:19`）。所以：

- `session.event` 只能到「消息级」，token 级轨迹拿不到。
- 想分析「模型第几步犹豫了」这类细粒度过程，bridge 给不了。
- 而这正是 `TraceTrial-Bench` 那类组件级诊断要的输入。

要做细粒度诊断，得另开一条：让 numa 在 bridge 模式下把 session 日志逐条透出。那是第二阶段的事。

### 7.3 messageId 只能自己造

`followup()` 不返回 id（`types.ts:873`）。bridge 生成 UUID 返回给客户端，并记下「这个 id 对应哪条会话的哪个时间点」。

风险：客户端如果拿 messageId 去反查 numa 的日志，对不上。DSH 自己也没承诺能反查（`protocol/README.md:80` 说 `messageId` 只标识入队）。

### 7.4 命令识别差异（已解决，不用补）

DSH 的 `session/prompt` 不路由斜杠命令（`server/README.md:40`），`session/query` 才识别 `/compact`、`/permission`、`/plan`、`/goal` 四条（同上）。

核实结果是 **numa 天然对得上**：

- `ctx.agent.followup()` 是纯投递，不解析命令——`src/packages/session-core/loop.ts:214-239` 整段只有「入收件箱」和「直接落库 + 起一轮」两条路，没有任何命令分支。
- `/` 前缀命令的派发在更外层，走独立的 `runCommand`（`src/packages/runtime/index.ts:4` 原文：「/ 前缀命令派发仍在 UI 层（commands.runCommand）」、`:469-472`）。

所以：

| DSH 方法 | bridge 实现 |
|---|---|
| `session/prompt` | 直接 `ctx.agent.followup(...)`，天然是原文投递 |
| `session/query` | bridge 自己做一层识别：命中 `/compact` 调 `ctx.compact.run()`，其余转 `followup` |

这一条**不需要改内核**，也不需要新增接口。

## 8 文件清单

| 动作 | 路径 | 说明 |
|---|---|---|
| 新建 | `src/packages/dsh-sdk-bridge/package.json` | 照 `host-stdio/package.json` |
| 新建 | `src/packages/dsh-sdk-bridge/cordis.patch.yml` | 一行 insert |
| 新建 | `src/packages/dsh-sdk-bridge/index.ts` | 协议实现（主体） |
| 新建 | `src/packages/dsh-sdk-bridge/README.md` | 照本项目惯例：Model Experience / Known Limitations / 行与开关 |
| 新建 | `src/dsh-sdk.ts` | 12 行入口 |
| 新建 | `bin/numa-sdk.cjs` | 照 `bin/headless.cjs` 抄 |
| 改 | `src/core/plugin-loader.ts:1326` | `ApplicationSurface` 加 `'sdk'` |
| 改 | `src/core/plugin-loader.ts:1335-1346` | 四档补齐 |
| 改 | `package.json`（bin 段，第 18-19 行） | 加 `numa-dsh-sdk` |
| 新建 | `scripts/dsh-sdk-bridge-test.mjs` | 探针，自动进门禁（AGENTS.md §5） |

不动的：`src/core/` 的业务逻辑、`src/packages/host-stdio/`、契约层。

## 9 验收标准

按 AGENTS.md「话要能验」的口径，每条给命令和判定：

1. **编译**：`pnpm run build` 退出码 0。
2. **内核门禁**：`node scripts/check-core.mjs` 退出码 0。
3. **新入口能起来**：`node bin/numa-sdk.cjs`，往 stdin 发一行 `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"cwd":"<tmp>","provider":"...","model":"..."}}`，stdout 收到 `serverInfo.name === 'deepseek-harness-sdk-runtime'`。
4. **一轮跑通**：`session/query` 发一句「回复 pong」，等 `session.status` 到 `idle`，`final_response` 含 `pong`。
5. **协议兼容**：用 DSH 的 Python SDK 直连 `bin/numa-sdk.cjs`，`harness.run("Say hi.")` 返回非空 `final_response`。
6. **审批不静默拒绝**：造一个需要审批的写操作，确认 bridge 发出 `approval/request`，回 `rejected` 后工具被拒、回合正常收尾。
7. **中断干净**：跑长任务，中途关 stdin，确认进程退出码 0 且会话日志最后一条是 aborted。

第 3–5 条是「能不能接上」，第 6 条是「测的是不是真 numa」，第 7 条是「超时会不会留脏数据」。

### 9.1 落地实测

**P0（2026-11-24，四批：surface / 包骨架 / 入口 / initialize+shutdown）**

| 验收项 | 命令 | 结果 |
|---|---|---|
| 编译 | `pnpm run build` | ✅ 退出码 0，82 个功能包 |
| 包标准 | `node scripts/plugin-standard-check.mjs` | ✅ 退出码 0 |
| 装配合成 | `node scripts/plugin-compose-check.mjs` | ✅ 五条断言全过；headless 跳过 2 行（tui、dsh-sdk-bridge） |
| 探针 | `node scripts/dsh-sdk-bridge-test.mjs` | ✅ 22 PASS / 0 FAIL |
| 包内测试 | `node src/packages/dsh-sdk-bridge/tests/protocol.test.mjs` | ✅ 26 通过 / 0 失败 |
| initialize 往返 | `$req \| node bin/numa-sdk.cjs` | ✅ stdout 单行 `{"jsonrpc":"2.0","id":1,"result":{"serverInfo":{"name":"deepseek-harness-sdk-runtime","version":"0.0.1"}}}`，退出码 0 |
| 内核聚合门禁 | `node scripts/check-core.mjs` | ⚠️ **未跑完**：单次运行超 10 分钟无输出，本环境跑不通。它的装配部分已由 plugin-compose-check 覆盖，但这不是「通过」，只是没验 |

**P1（2026-11-24 晚，三批：拆分+发送链路 / 观察链路 / 反向链路）**

| 验收项 | 结果 |
|---|---|
| 模块拆分 | ✅ 四个文件：`protocol.ts` / `session-map.ts` / `handlers.ts` / `index.ts`，拆分后旧测试条条不改仍全绿 |
| 四套测试 | ✅ 22 + 26 + 50 + 35 = **133 条断言全绿**，退出码全 0 |
| 包标准 / 装配合成 / 风格 | ✅ 三个门禁退出码 0 |
| `session/query` 往返 | ✅ 返回 `{"kind":"prompt","messageId":"b0aed825-fad7-434d-bdc2-2f080046e0bb"}` |
| 观察链路闭环 | ✅ 冒烟实测帧序：`session.status(running)` → `session.event` → `session.query.completed` → `session.status(idle)` → `session/wait` 才回 `{}` |
| 退出收尾 | ✅ 关 stdin 后退出码 0，stderr 见 `ctx.agent.interrupt()` 被调 |
| 真实 DSH SDK 直连 | ❌ **没验**：`pip install deepseek-harness-sdk` 在可用源里找不到这个包（`No matching distribution found`），环境装不上。协议契约由 133 条断言覆盖，但没有真 SDK 端到端 |

**P1 期间发现的真缺陷（已修）**：`inject` 漏了 `compact`，而 `handlers` 构造时要读 `ctx.compact`，cordis 当场抛错被 `try/catch` 吞成 `null`，症状是「连上了，所有请求都不回」。这条写进 §5.4 的同类陷阱一起看：**cordis 服务少 inject 一个，失败方式非常静默**。

**P1 遗留的行为取舍**：审批与提问的反向请求超时后，同一张卡不再重发（`handlers.ts` 保留结转 id），此后再答只能回宿主界面。这是为避免无限重试，但客户端超时后就「再也等不到这张卡」。

## 10 分阶段

| 阶段 | 内容 | 预估 |
|---|---|---|
| P0 | surface + 包骨架 + bin，只实现 `initialize` / `shutdown` | 半天 |
| P1 | `session/query` + `session/wait` + `session.status`，跑通一轮 | 1 天 |
| P2 | 快照差分转 `session.event` | 1 天 |
| P3 | 审批双向桥（路线 A） | 半天 |
| P4 | 提问双向桥 + `session/resume` | 半天 |
| P5 | 探针进 `check:p0`，接 FrontierHarness lite 跑一次真实评测 | 1 天 |

P0–P2 做完就能跑「只看通过率」的评测；P3 之后才能跑真实工具型任务（Task Bench 那类要写文件的场景，一定会撞审批）。

## 11 决策记录（2026-11-24 定稿）

| # | 问题 | 决定 |
|---|---|---|
| 1 | 审批走哪条路 | **路线 A**：走 approval 服务，保留真 numa 行为 |
| 2 | 命令识别差异 | **无需补**——`followup` 天然是原文投递，见 §7.4 |
| 3 | bin 名字 | **`numa-sdk`**（文件 `bin/numa-sdk.cjs`，源入口 `src/dsh-sdk.ts`） |
| 4 | 一进程一会话 | **接受**，演进路径见 §12 |

## 12 「一进程一会话」的演进路径

用户接受这个约束，但要求后续能改进。下面三条路按成本排。

### 12.1 为什么能改：切换会话不打断回合

`src/contract/snapshot.ts:112-113` 原文：「0.6.48 起：切换会话**不打断**原来那个会话正在跑的回合（它转入后台继续跑完，侧栏亮状态点与『已完成』徽标）；打断只发生在显式 interrupt()」。

这句话是整个演进路径的地基：会话可以随便切，执行不受影响。受影响的只有「审批卡看得见看不见」。

### 12.2 阶段 2：bridge 内部做会话切票机（不改内核）

做法：

1. bridge 维护 `Map<sessionId, { filePath, running }>`。
2. 每 200ms 轮询所有会话的 `ctx.approval.pendingFor(filePath)`（`approval/index.ts:1469-1474`，按路径判断，不受当前会话限制）。
3. 发现有卡 → `ctx.session.open(filePath)` 切过去 → 读 `surfaces.pendingApproval` → 发 `approval/request`。
4. **从这里到收到回答，禁止任何切会话的动作**——因为 `answer()` 只作用于当前查看的会话（`approval/index.ts:1476-1480`）。
5. 回答送达 → 释放锁。

等价于一把「审批独占锁」。代价是吞吐：同一时刻只有一张卡在处理，其他会话的投递要排队。

正确性风险集中在一处：只要锁没守好，回答会落到别的会话头上，表现为「A 会话的工具被 B 会话的审批放行」。所以 P2 落地时必须配一个探针专门验这条。

### 12.3 阶段 3：内核加按会话取卡（改契约）

在 `ApprovalService` 上加两格：

```ts
pendingViewFor(filePath: string): ApprovalRequestView | null
answerFor(filePath: string, answer: ApprovalAnswer, source?: 'app' | 'web'): void
```

改动落点：`src/services/types.ts:244` 的接口、`src/packages/approval/index.ts:1460-1480` 的实现（现在内部按 `card.sessionPath` 遍历 `pendings`，加两个按路径查的入口就行）、契约版本号。

现有 UI 调用点（`pendingView()` / `answer()`）保持不动，所以桌面端与 TUI 零改动。

这是正确解，代价在契约层：要涨 `KERNEL_API_VERSION`，外部插件能看到接口变化。

### 12.4 优先级判断：这条演进不急

评测场景本来就是一题一容器一进程，多会话没有价值。真正需要多会话的是交互式用法（比如手机连一个 numa 同时跑几个任务），那和评测不是同一条需求。

所以建议：P0–P5 全按单会话做，等技术债真被踩到再上 §12.2。§12.3 更要等有人明确要「并发审批」再说。
