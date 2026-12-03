# dsh-sdk-bridge（DSH SDK 协议桥）

一句话：这一行把 numa 变成能被 DeepSeek Harness SDK 驱动的 harness（SDK 客户端 `spawn` 进程 + stdio 上的 JSON-RPC）。**现在能完整跑一轮对话**：握手（含模型路由与输出上限落实）、发消息、四条命令（目标会落会话日志）、等回合结束、收规范事件（含子代理的 `subagent.started` / `subagent.finished`）、应答审批与提问、退出前收尾，都通了。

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
- `maxTokens` 必须是正整数（`-32602` 否则），**给了就真生效**：它成为这条会话每条对话请求的输出上限，请求组装时与模型自己声明的 `maxTokens` 取更小的那个（模型没声明就直接用上限）。上限按会话存（独立状态条目 `llm-output-cap`），新建 / 恢复会话后会再落一次；省略则不动会话已有的上限。**辅助请求不吃这个上限**：压缩摘要走 `routeForSession(session, { withOutputCap: false })`，否则 `maxTokens: 16` 会把摘要压成 16 token、历史被压坏；会话标题与审批判官本来就自己写死了更小的上限。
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
| `/goal pause\|resume\|clear` | `ctx.goal.goalAction(...)`（它内部自己落一次会话日志） |
| `/goal edit <文本>` | `ctx.goal.goals.editByUser({objective})`，随后 `ctx.goal.persist()` |
| `/goal <整行文本>`、`/目标 <整行文本>` | `ctx.goal.goals.create(text)` + `ctx.goal.persist()`，**然后把目标原文当普通提示词投一轮** |

`/goal <文本>` 为什么要多投一轮：numa 原生的 `/goal` 只建目标、不投首轮（`src/packages/goal/index.ts:293-299`），自动续跑只在 `dsc/turn-end` 触发；SDK 侧光建目标等于「没有任何模型活动」。

为什么 create / edit 要补 `persist()`：目标 store 的这两个写口只改内存状态，落盘是 goal 插件自己的 `state('goal')` 日志条目。不写的话，SDK 建的目标在**恢复会话**后就没了。清空也要写（追加 `goal = null`），否则恢复时又把清掉的目标读回来。`goalAction`（pause / resume / clear）内部**已经**落盘，桥**不再**重复调一次——否则一次 `/goal clear` 会写出两条相同的 `payload:null`。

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

### 子代理生命周期

numa 的队友（`subagent` 工具派出的子会话）会推两条规范通知，字段按 `dsh-sdk-protocol/src/types.ts:167-191` 发全：

- `subagent.started`：`{ parentSessionId, childSessionId }`，在**新派**一条子会话时发一次。复活一位已收工的队友（`reviveTeammate` 加载同一条会话）**不发**——否则客户端的会话树会把同一个子节点挂两遍。
- **`parentSessionId` 是客户端那份 `sessionId`**，不是 numa 的 `meta.id`：官方客户端 `subscribeSessionTree()` 靠它判断「这条子会话是不是我要的那棵树上的」，给 uuid 会让会话树永远挂不上。只有 SDK 创建的那条根会话能翻出客户端 id；嵌套队友（父会话本身是队友会话）没有别名，原样透传。`childSessionId` 与 `agentId` 保持 numa 的 `meta.id`——那是客户端新认识的子会话，没有别名可用，也不该编一个。
- `subagent.finished`：`{ provider, agentId, parentSessionId, childSessionId, status, stopReason, lastAssistantMessage? }`，在子代理的一次 run 结束时发。`provider` 固定 `'spawn'`（numa 的队友是「新建一条不继承父上下文的子会话」）；本地 run 的 `agentId === childSessionId`；`stopReason` 原样透传子代理的停止原因（`completed` / `aborted` / `error`）；`status` 照官方口径：`stopReason === 'completed'` → `'ok'`，其余 → `'error'`。
- `lastAssistantMessage` 是 **ContentBlock 数组**（`[{ type:'text', text }]`）。宿主事件里是纯文本（`teammate.lastText`），由桥转换一次；子代理没产出正文时**省略这个键**，不发空数组。

### session/wait：等 root 保持空闲

规范（协议 README:61）：`session/wait` 等的是「root 保持空闲」，已经空闲就该立刻回 `{}`。

- **判据只有一条：`ctx.agent.isRunning(会话路径)`**。它由真正跑回合的那一方维护，所以「本来就闲」与「跑完变闲」走同一条判定；投递被合并进同一轮、一次投递多轮、多轮合一都不影响（早先按「投递数」判的实现正是因为合并而永远差 1，偶发挂死）。
- 轮询节奏：每 150ms 看一次；看到「不在跑」后先静置 200ms 再复看，仍不在跑才回 `{}`。静置只用来挡住「刚投递、循环还没起来」那一瞬，**正确性由 `isRunning` 承担**。
- 未知会话：未握手 `-32002`；`sessionId` 既没有映射、也不在「正在建会话」名单里，立刻 `-32602`（`session/wait` 本身从不创建会话）。正在建会话的那一档会继续轮询，等它建完再判闲。

### session/resume 与跨进程恢复

`session/resume` 恢复的是**已持久化**的会话（协议 README:69），不是「本进程碰过的会话」。所以查映射的顺序是：内存映射 → 落盘映射。

- 落盘位置 `<DSC_HOME>/sdk-sessions.json`（`core/path-policy` 的 `dscPath`），形状 `{ version: 1, bindings: [{ sessionId, filePath }] }`；绑定成功时写一次，**best-effort**：写失败只打 stderr，不让请求失败。
- 落盘映射里的路径必须真的还在：文件没了回 `-32602` 并说清「这条会话的日志文件已经不在了」，绝不猜一个路径去 open。
- 读映射时顺手清掉失效绑定（路径不存在的），文件不会无限长。
- 恢复成功后会把它补绑进内存映射，后续 `session/wait` / `session/query` 都认得这条会话。

## Known Limitations（已知限制）

- **换工作目录是故意不支持，不是没实现**：`session/working-directory/set` 的「不同目录」分支固定回 `-32603`。numa 的工作目录写在会话 jsonl 的 meta 行里（`services/types.ts:191-195`），恢复会话时按它走——改 meta 等于伪造会话历史，还会让已有的相对路径工具结果对不上；numa 也没有会话级的 `chdir`。要换目录只能在目标目录**新开一条会话**（客户端：在目标 `cwd` 上 `initialize` + 用新的 `sessionId` 发第一条消息；numa 侧：`session.open(undefined, cwd)`）。这与 DSH 参考实现的行为不同，是结构差异，记在这里。
- **`session.event` 里非正文条目仍是近似**：工具卡、system 行等发的是本包自定义的 `{ type:'transcript', entryKind, entryId, ... }`，不是 DSH 原生 `SessionEvent`。客户端不解析它们（官方 `run()` 只认 `agent/inbox/spliced` 与 `assistant/message`），属已知近似。
- **`session/query` 的未知参数键被忽略**：只读 `sessionId` 与 `contentBlocks`，别的键（比如未来版本新加的字段）不校验、不报错。官方服务端会拒绝多余键；这里选择宽容，记一笔。
- **`session.event` 只有正文是规范形状**：工具卡 / system 行仍是近似载荷（理由见上），客户端只能按 `entryKind` 做宽松展示。
- **resume 后重放会重发**：恢复会话时历史条目的 id 从 1 重来，按 id 差分认不出「这是重放」，会当新事件再发一遍。
- **审批卡 / 提问 cancelled 都只发一次**：反向请求超时后不会重发同一张卡（`approvalCardId` / `questionCardId` 的取舍），此后再要回答只能回宿主界面。
- **一进程一会话**：审批卡只对当前查看的会话可见（`src/packages/approval/index.ts:1460-1480`），换第二个 `sessionId` 会回 `-32600`。演进路径见 `docs/dsh-sdk-bridge-design.md` §12。
- **新建会话的目标状态随首条消息落盘**：core 的写盘策略是「这条会话还没说过话时，state 先攒在内存，不为它建空文件」（`src/core/session.ts:1364-1369`）。`/goal <文本>` 紧接着投一轮，目标会跟着那条用户消息一起落盘；但纯状态命令（例如新建后立刻 `/goal pause` 然后进程就退出）在首条消息之前不会建文件，这一条状态会丢。这是 core 的既有策略，本包不改它，记在这里。

## 行与开关

- 行 id `dsh-sdk-bridge`，包名 `@pneuma/dsh-sdk-bridge`，order 9030（host-stdio 9010、remote 9020 之后，连接类排最后）。
- resolution 是 overridable，与 host-stdio / remote 一致；`pneuma.toggleable` 为 true，插件中心可以单独停用。
- 默认开：`cordis.patch.yml` 里只有一条 `insert`，没有 `disabled`。
- **只有 `sdk` 形态挂它**：`ApplicationSurface` 有 `'tui' | 'headless' | 'none' | 'sdk'` 四个值，前三种的 `SURFACE_ROW_SKIPS` 都跳过这一行，只有 `sdk` 会挂（`src/core/plugin-loader.ts:1335-1349`）。入口是 `bin/numa-sdk.cjs` → `src/dsh-sdk.ts` → `launch('sdk', ...)`。
- inject 十一项：`ui`、`agent`、`session`、`approval`、`ask`、`transcript`、`compact`、`llm`、`mode`、`permissionPresets`、`goal`；运行时另外 `ctx.provide('interactive', { kind: 'host', reachable: () => true })`，卸载时撤销。
- 五个文件分工：`protocol.ts`（传输与请求/响应配对）、`session-map.ts`（会话标识映射与反向查询）、`session-store.ts`（绑定的跨进程落盘）、`handlers.ts`（方法分发与七条订阅）、`index.ts`（装配）。

## 测试

| 文件 | 断言数 | 覆盖 |
|---|---|---|
| `tests/protocol.test.mjs` | 26 | 握手、未知方法、坏帧、EOF、stdout 纯净 |
| `tests/reverse.test.mjs` | 62 | 审批与提问的双向桥、能力开关、去重、按 id 回填、`user-question.cancelled`、协议层响应结算 |
| `tests/notifications.test.mjs` | 56 | 状态映射、事件差分与两种事件形状、`session/wait` 按 `isRunning` 收口（已闲快返、在跑等待、投递合并不挂）、命令完成通知 |
| `tests/methods.test.mjs` | 143 | initialize 必填与类型校验、maxTokens 落地与建会话后补落、握手闸、四条命令与中文别名、goal 落日志与不重复落盘、跨进程 resume、contentBlocks 边界、工作目录、wait 未知会话、goal 起一轮 |
| `tests/subagent-events.test.mjs` | 20 | `subagent.started` / `subagent.finished` 的帧形状、`parentSessionId` 换成客户端 sessionId、status 透传、`lastAssistantMessage` 的 ContentBlock 转换与省略、卸载退订 |
| `scripts/dsh-sdk-bridge-test.mjs` | 42 + 真机一节 | 仓库级探针（真进程）、入队回执与 initialize.cwd、跨进程 resume、官方 `DeepSeekHarness.run()`（无 key 时打印 SKIP） |

后三套用假 deps 注入 `createHandlers`，不起进程、不需要真模型；跑之前要先 `pnpm run build`（它们测的是编译产物 `lib/`）。真机那一节需要 `DEEPSEEK_API_KEY` 或 `$DSH_HOME/.credentials.yaml` 里的同名行，没有就打印 SKIP。
