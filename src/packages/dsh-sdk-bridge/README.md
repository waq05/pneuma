# dsh-sdk-bridge（DSH SDK 协议桥）

一句话：这一行把 numa 变成能被 DeepSeek Harness SDK 驱动的 harness（SDK 客户端 `spawn` 进程 + stdio 上的 JSON-RPC）。**现在能完整跑一轮对话**：握手（含模型路由落实）、发消息、四条命令、等回合结束、收规范事件、应答审批与提问、退出前收尾，都通了。

## Model Experience（模型体验）

- 不注册任何工具：只登记 `interactive`、往会话流写一条 system 通知，不碰工具表、不碰提示词。
- 提示词贡献为零：没有 `ctx.prompt` 调用，模型看不到这个插件的存在。
- 对模型的间接影响：登记 `interactive` 之后，审批插件会认为「有人能答卡」，于是照常弹卡等人答；不登记它会按「无人应答」立刻拒（`src/packages/approval/index.ts:838-840`）。bridge 自己接住这张卡再转发给 SDK 客户端，所以模型侧看到的是「这条链真的有人答」。
- 停用之后，模型侧少掉：一条「bridge 已挂载」的 system 通知，没有别的影响。

## 协议口径

### initialize 是真的握手

- **`cwd` / `provider` / `model` 三项必填**（规范 `types.ts:18-33` 里都没有问号），缺一项回 `-32602` 并点名缺哪项。
- `cwd` 必须是绝对的现存目录，`-32602` 否则。它只用于**新建**会话（`ctx.session.open(undefined, cwd)`）——numa 的工作目录是会话数据，只有在会话出生时能指定。
- `provider` + `model`：名字不存在回 `-32602`，错误信息里列出可用端点 / 模型；存在就调 `ctx.llm.setModel`。
- `reasoningEffort` 必须是非空字符串，映射到 numa 的 `EffortLevel`（`default|off|low|high|max`）。对不上回 `-32602` 并列出可选值；模型自己没声明某一档时把 `setEffort` 的原话带回（也是 `-32602`）。省略则不动 numa 现有档位。
- `approvalRequests` 必须是布尔值（写 `"yes"` 回 `-32602`，不静默当 false）；`capabilities` 必须是对象、`capabilities.userQuestions` 必须是布尔值。
- `maxTokens` 必须是正整数（`-32602` 否则）；**收下但不生效**（numa 没有按会话覆盖输出上限的旋钮，见「已知限制」）。
- provider / model / effort **在建好客户端那条会话之后会再落一次**：numa 的模型选择按会话存（`src/packages/llm/index.ts:244,263`），initialize 早于 `session.open()`，只落一次会被新会话的默认值盖掉。落一次之后不再重复（`setModel` 每次都会往会话日志追加一条 state，重复写会让日志翻倍）。
- **握手闸**：`initialize` 成功之前，`session/prompt`、`session/query`、`session/resume`、`session/wait` 回 **-32002**。选 `-32002` 而不是官方服务端那条「抛普通 Error → `-32603`」，是为了把「时序错」和「内部故障」分开；`-32602` 留给参数错。这是**已记录的偏差**。

### contentBlocks 的口径

规范（`dsh-sdk-jsonrpc-server/README.md:44`）：空数组与「只有空白文本」的输入拒绝；**纯图片输入合法**；命令必须占用**唯一**的文本块，旁边的块只能是编码图片。

- 普通提示词：多个文本块按 `\n` 拼接（近似；numa 的 `followup` 只接一段文本 + 图片数组），图片随文本一起投递；只有空白文本且没有图片 → `-32602`；纯图片 → 正文空串、图片照投。
- 命令：**只看第一个文本块**。第一块命中命令时，若还有第二个文本块、非编码（引用式）图片、或其它内容块类型，**执行前直接 `-32602`**——绝不合并成「命令 + 正文」。这条防的是 `/plan off` 后面那行字被命令吞掉。

### 四条命令（`session/query`）

| 输入 | 结果 |
|---|---|
| `/compact`、`/压缩` | 走 `ctx.compact.run()` |
| `/permission <preset>`、`/权限 <preset>` | 走 `ctx.permissionPresets.use(name)`；未知预设 → `-32602` 并列出可选 |
| `/plan`、`/计划`、`/plan off`、`/计划 off` | `ctx.mode.setMode('plan' \| 'build')` |
| `/plan <文本>`、`/计划 <文本>` | 先切计划模式，再把文本当普通提示词投递（等这一轮 turn-end 才算完成） |
| `/goal`、`/目标` | 显示当前目标（没有就提示用法） |
| `/goal pause\|resume\|clear` | `ctx.goal.goalAction(...)` |
| `/goal edit <文本>` | `ctx.goal.goals.editByUser({objective})` |
| `/goal <整行文本>`、`/目标 <整行文本>` | `ctx.goal.goals.create(text)`，**然后把目标原文当普通提示词投一轮** |

`/goal <文本>` 为什么要多投一轮：numa 原生的 `/goal` 只建目标、不投首轮（`src/packages/goal/index.ts:293-299`），自动续跑只在 `dsc/turn-end` 触发；SDK 侧光建目标等于「没有任何模型活动」。

识别边界照规范：**裸 `/permission` 与 `/权限` 不是命令**（按普通提示词投递），**`/compact extra` 不是命令**，其余斜杠开头的内容一律当普通文本。返回值是 `{ kind:'command', execution:{ commandId, name, result:{ text } } }`，`text` 是给人看的一句话（服务返回的字符串或命令期间收到的 `dsc/notice` 拼起来）。

### 事件与完成通知

- **入队回执**：`session/prompt` 与 `session/query`（普通提示词那支）投递成功后，立刻发 `{ type:'agent/inbox/spliced', data:{ inserted:[{ id: messageId, content:[{type:'text',text}], source:{kind:'user'} }] } }`。`id` 与响应里的 `messageId` 逐字一致。官方客户端 `run()` 一直跳过其他通知直到收到它（`node_modules/@deepseek-ai/dsh-sdk-client/lib/index.js:657-660`、`isInboxReceipt` 在 `:697-701`），没有它 `run()` 永不返回。
- **助手正文**：定稿的 `kind === 'text'` 条目发**规范形状** `{ type:'assistant/message', data:{ message:{ role:'assistant', content:[{ type:'text', text }] } } }`，正文不截断。官方 `finalResponse()` 只认这一条（`:707-713`），`validatedSessionEvent()` 要求 `content` 是「每项带字符串 type」的数组（`:687-695`）。`session.status: idle` 与命令的 turn-end 之前会先把待发条目冲出去，避免客户端收工早于正文到达。
- **其余条目**（工具卡、system 行等）仍是本包的近似载荷 `{ type:'transcript', entryKind, entryId, ts?, text?(截断 2000), imageCount? }`——不是 DSH 原生 `SessionEvent`，但能过客户端的 `validatedSessionEvent`。
- **`session.query.completed` 只给命令查询**（规范 `dsh-sdk-protocol/src/types.ts:198-204`）。引出模型活动的命令（`/plan <文本>`、`/goal <文本>`）等这一轮 `turn-end` 再发，`finishReason` 取 turn-end 的 reason、`finalResponse` 是这一轮的助手正文；纯状态命令（`/permission`、`/plan off`、`/goal pause`…）在应答后立刻发，`finishReason: 'completed'`、`finalResponse` 是空串（它没有属于自己的助手正文，不拿上一轮顶替）。**普通提示词不发这条**——已核实官方客户端 `run()` 不读它，只等 `session.status: idle`（`dsh-sdk-client/lib/index.js:655-663`）。

### 工作目录

`session/working-directory/get`：未知 `sessionId` 会**建会话**（规范：`Both return { cwd } and create an unknown Session without starting a model turn`，协议 README:56），所以它和 `set` 一样先 `ensureSession` 再读。

`session/working-directory/set` 的参数先校验：绝对路径、存在、是目录，缺一项回 `-32602`。与当前目录相同回 `{ cwd }`（幂等，客户端恢复会话后常会再 set 一次）；**不同则回 `-32603`**，信息里说清「numa 的工作目录是会话自己的数据，创建后不可改，请在目标目录新开一条会话」。**换目录是故意不支持的**，不是没实现——理由见「Known Limitations」。

### 反向请求

- `approval/request`：`dsc/agent-status` 报 `awaiting-approval` 且卡在当前会话时发；只有 `initialize.approvalRequests === true` 才接管。
- `user-question/ask`：`dsc/changed` 时看 `ctx.ask.pendingQuestion()`，有卡就发。每道题带稳定 id（`${卡 id}:${题序}`），选项保留 `label` 与 `description`；答案按 `answers[].id` 对题回填，客户端没带 id 才退回按下标。只有 `capabilities.userQuestions === true` 才接管。
- `user-question.cancelled`：`{ requestId, sessionId }`。等待期间每 250ms 比对一次挂起卡的 id——卡在 numa 侧消失（用户在宿主界面答了、回合被中断）而客户端还没回，就发一条按取消收尾。同一张卡只发一次；**应答先到绝不发**（两条路由一个 `settled` 闸互斥）；卸载后不再发。

### session/wait 的未知会话

`session/wait` 不再对未知会话空等 30 分钟：未握手 `-32002`；`sessionId` 既没有映射、也不在「正在建会话」名单里，立刻 `-32602`（`session/wait` 本身从不创建会话）。之所以保留「正在建」这一档，是因为 JSON-RPC 允许并发分派，客户端可能把 `session/query` 与 `session/wait` 连着灌进来。

## Known Limitations（已知限制）

- **`subagent.started` / `subagent.finished` 没实现**（判断为规范允许的 (b)：拿不到可信数据，不造字段）。
  - 缺什么：`started` 要 `{ parentSessionId, childSessionId }`；`finished` 还要 `provider`、`agentId`、`status`、`stopReason`、可选 `lastAssistantMessage`（`dsh-sdk-protocol/src/types.ts:167-191`）。
  - numa 现有信号只有 `dsc/agent-status` 的 `{ sessionId, path, state }`（`src/services/types.ts:108-114`），**没有父会话 id、没有 provider、没有 provider 报的停止原因**。队友名册 `TeammateView`（`src/contract/plugin.ts:113-151`）只有 `sessionId`（派它的会话，不是子会话 id）、`state`（`working|idle|stopped|failed`）、`parent`（队友名，不是会话 id）、`file`（子会话 jsonl 路径），仍然缺 `provider` 与 `stopReason`；`TeamService.list()` 也没有「刚结束」的边沿事件，只能靠轮询差分，会把「重启后复活的名册」误报成 started。
  - 要造出来得改哪里：`src/packages/subagent/index.ts` 的 `settle(...)`（`:855` 附近）与 spawn 路径（`:945-983`）各发一条带 `{ parentSessionId, childSessionId, provider, status, stopReason, lastAssistantMessage }` 的宿主事件（例如 `dsc/subagent-started` / `dsc/subagent-finished`），bridge 再把它们原样转成两条通知。本批白名单不含那个文件，所以没做。
- **`initialize.maxTokens` 收到但不生效**：numa 没有「单次请求输出上限」这个服务旋钮——`StreamRequest.maxTokens`（`src/core/llm.ts:110`）来自模型配置（`src/packages/llm/index.ts:127` 的 `model?.maxTokens`），`LlmService`（`src/services/types.ts:122-180`）没有按会话覆盖它的口子。要支持得先给 llm 服务加一个按会话的上限并让请求组装读它。
- **换工作目录是故意不支持，不是没实现**：`session/working-directory/set` 的「不同目录」分支固定回 `-32603`。numa 的工作目录写在会话 jsonl 的 meta 行里（`services/types.ts:191-195`），恢复会话时按它走——改 meta 等于伪造会话历史，还会让已有的相对路径工具结果对不上；numa 也没有会话级的 `chdir`。要换目录只能在目标目录**新开一条会话**（客户端：在目标 `cwd` 上 `initialize` + 用新的 `sessionId` 发第一条消息；numa 侧：`session.open(undefined, cwd)`）。这与 DSH 参考实现的行为不同，是结构差异，记在这里。
- **`session.event` 里非正文条目仍是近似**：工具卡、system 行等发的是本包自定义的 `{ type:'transcript', entryKind, entryId, ... }`，不是 DSH 原生 `SessionEvent`。客户端不解析它们（官方 `run()` 只认 `agent/inbox/spliced` 与 `assistant/message`），属已知近似。
- **`session/query` 的未知参数键被忽略**：只读 `sessionId` 与 `contentBlocks`，别的键（比如未来版本新加的字段）不校验、不报错。官方服务端会拒绝多余键；这里选择宽容，记一笔。
- **`/goal <文本>` 与 `/goal edit` 不落会话日志**：`GoalService`（`src/services/types.ts:457-469`）没有暴露 goal 插件内部的 `persist()`（`src/packages/goal/index.ts:140-144`），本批按白名单只用 `goals.create` / `goals.editByUser`。进程内目标立刻生效（`/goal <文本>` 还会投一轮，自动续跑照常），但**恢复会话后目标不在**。要补齐得给 `GoalService` 加一个「把当前快照写回会话」的口子。
- **`session.event` 只有正文是规范形状**：工具卡 / system 行仍是近似载荷（理由见上），客户端只能按 `entryKind` 做宽松展示。
- **`session.event` 只有正文是规范形状**：工具卡 / system 行仍是近似载荷（理由见上），客户端只能按 `entryKind` 做宽松展示。
- **resume 后重放会重发**：恢复会话时历史条目的 id 从 1 重来，按 id 差分认不出「这是重放」，会当新事件再发一遍。
- **审批卡 / 提问 cancelled 都只发一次**：反向请求超时后不会重发同一张卡（`approvalCardId` / `questionCardId` 的取舍），此后再要回答只能回宿主界面。
- **一进程一会话**：审批卡只对当前查看的会话可见（`src/packages/approval/index.ts:1460-1480`），换第二个 `sessionId` 会回 `-32600`。演进路径见 `docs/dsh-sdk-bridge-design.md` §12。

## 行与开关

- 行 id `dsh-sdk-bridge`，包名 `@pneuma/dsh-sdk-bridge`，order 9030（host-stdio 9010、remote 9020 之后，连接类排最后）。
- resolution 是 overridable，与 host-stdio / remote 一致；`pneuma.toggleable` 为 true，插件中心可以单独停用。
- 默认开：`cordis.patch.yml` 里只有一条 `insert`，没有 `disabled`。
- **只有 `sdk` 形态挂它**：`ApplicationSurface` 有 `'tui' | 'headless' | 'none' | 'sdk'` 四个值，前三种的 `SURFACE_ROW_SKIPS` 都跳过这一行，只有 `sdk` 会挂（`src/core/plugin-loader.ts:1335-1349`）。入口是 `bin/numa-sdk.cjs` → `src/dsh-sdk.ts` → `launch('sdk', ...)`。
- inject 十一项：`ui`、`agent`、`session`、`approval`、`ask`、`transcript`、`compact`、`llm`、`mode`、`permissionPresets`、`goal`；运行时另外 `ctx.provide('interactive', { kind: 'host', reachable: () => true })`，卸载时撤销。
- 四个文件分工：`protocol.ts`（传输与请求/响应配对）、`session-map.ts`（会话标识映射）、`handlers.ts`（方法分发与五条订阅）、`index.ts`（装配）。

## 测试

| 文件 | 断言数 | 覆盖 |
|---|---|---|
| `tests/protocol.test.mjs` | 26 | 握手、未知方法、坏帧、EOF、stdout 纯净 |
| `tests/reverse.test.mjs` | 62 | 审批与提问的双向桥、能力开关、去重、按 id 回填、`user-question.cancelled`、协议层响应结算 |
| `tests/notifications.test.mjs` | 56 | 状态映射、事件差分与两种事件形状、等待判定、命令完成通知 |
| `tests/methods.test.mjs` | 122 | initialize 必填与类型校验、握手闸、四条命令与中文别名、contentBlocks 边界、工作目录、wait 未知会话、goal 起一轮 |
| `scripts/dsh-sdk-bridge-test.mjs` | 33 + 真机一节 | 仓库级探针（真进程）、入队回执与 initialize.cwd、官方 `DeepSeekHarness.run()`（无 key 时打印 SKIP） |

后三套用假 deps 注入 `createHandlers`，不起进程、不需要真模型；跑之前要先 `pnpm run build`（它们测的是编译产物 `lib/`）。真机那一节需要 `DEEPSEEK_API_KEY` 或 `$DSH_HOME/.credentials.yaml` 里的同名行，没有就打印 SKIP。
