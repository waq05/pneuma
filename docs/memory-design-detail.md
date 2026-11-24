# numa 记忆系统详细设计（含接口核查与思路审查）

> 配套文档：`docs/memory-design.md`（概要设计 v10，目标与分期；M6 与审计修复后的口径）。
> 本文只写设计与核查结论，不含代码改动、不编译。
> 约定（2026-11-24）：代码经过 M5 审计修复（F1/F2/F3）与 M6 之后 `memory.ts` / `index.ts` / `runner.ts` / `scheduler.ts` 行号整体下移，**引用优先按函数/常量名检索**；仍写行号的地方只作定位起点，改动后以名字为准。M5 之后的修复记录见 §16，M6 实施记录见 §17。
> 核查范围：`packages/session-core/loop.ts`、`packages/agent/`、`packages/subagent/`、`core/session.ts`、`core/tool-guards.ts`、`services/types.ts`、`packages/memory/`、`packages/session-search/`、`packages/tools-default/`。

---

## 0 审查结论先摆出来

概要设计里有 7 条判断，读完真实接口后：4 条成立，3 条要改，另外发现 2 个会直接出事的细节。

| # | 概要设计里的判断 | 真实接口 | 结论 |
| --- | --- | --- | --- |
| 1 | 做梦要靠 `ctx.agent.attach` + `followup` 驱动 | `attach(session, driver?)` 的效果是**把会话登记成一等会话**：`session.open` 复用它、侧栏能打开、输入框能往里说话（`services/types.ts` 的 `attach`） | **改**：不要 attach。自己持有 `MiniAgent`，直接调 `agent.followup()` 就够了。attach 会把做梦会话暴露给侧栏和 `session.open`，而它不该出现在会话列表里 |
| 2 | 一个工作区复用一条 dream 会话，跨轮追加 | `requestOnce` 把 `[system, ...session.messages]` **整份**发给模型（`packages/session-core/loop.ts` 的 `requestOnce`）；没有 `beforeRequest` 就没有压缩，`onContextOverflow` 不填就 400 直接抛 | **改**：每轮新建一条 dream 会话文件，跑完 `close()`。复用会让上下文无限增长，迟早爆窗 |
| 3 | `deps.emit` 可以完全空实现 | 主 agent 的 `emit` 里同时做用量记账（`core/usage-log.ts` 的 `appendUsageRecord`，由 `packages/agent/index.ts` 的 `emit` 调用） | **改**：做梦的 `emit` 必须处理 `usage` 事件，否则做梦花的 token 不进 `~/.dsc/usage/`，成本不可见 |
| 4 | 工具白名单 memory / session_search / read / grep / wiki | `read`（`core/tools/fs-tools.ts` 的 `read` 工具）、`grep`（`packages/tools-default/search-tools.ts` 的 `grep`）、`memory`（`packages/memory/index.ts` 的 `memoryTool`）、`session_search`（`packages/session-search/index.ts` 的 `session_search`） | **成立**，名字全对 |
| 5 | 守卫链能拦工具 | `ToolGuardChain` 只有 `gate` + `observe` 两个方法（`core/tool-guards.ts` 的 `ToolGuardChain`，92–96 行） | **成立**，实现不到 30 行 |
| 6 | 空闲计时用 `setTimeout` | 仓库已有先例：`const timer = setTimeout(...); timer.unref?.()`（`packages/tools-default/index.ts` 的 800ms 合并桶） | **成立** |
| 7 | dream 会话不进检索索引 | 索引只扫 `sessionsRoot` / `.archived` / `.trash` / `.teammates`（`packages/session-search/session-index.ts` 的目录扫描） | **成立**，`~/.dsc/memory/dreams/` 天然在外 |

### 0.1 两个会直接出事的细节

**坑一：做梦写入会把"记忆副本过期"提醒塞进用户下一次请求。**
`rebuild()` 之后无条件 `staleNote = STALE_NOTE`（`memory/index.ts` 的 `rebuild`），这条提醒会在用户下一次请求里出现，原型是"你加载的记忆副本已过期"。用户什么都没做，却被告知自己手上的副本旧了。改法：只有写入发起方是当前前台会话时才挂提醒；做梦写入静默重算。

**坑二：策略性拒写会触发"连续三次失败就锁死"的熔断。**
`memory/index.ts` 的工具入口把 `!result.ok` 一律算作 `failedWrites += 1`（常量 `FAILED_WRITES_PER_TURN`），三次之后本回合所有写操作都被拒。写记忆降频之后，`add` 的 fact 入队是**正常路径**，不是失败；如果照原样累加，模型连写 `feedback` 都会被锁。改法：策略入队走独立分支，不碰 `failedWrites`。

**两条都已修（2026-11-23，M1 落地）**：坑一改成 `staleNotes` 按会话记、做梦写入静默重算（`packages/memory/index.ts` 的 `staleNotes` 与 `tailText`）；坑二在这次没触发（写记忆降频在 M2），但同源的「插件级全局计数」一并改成按会话的 `failedWrites: Map` / `wroteThisTurn: Set`。细节见 §11。

### 0.2 顺带确认的一件事（本来担心是坑，读完全是对的）

`applyMemoryOperations` 全同步（`readFileSync` / `writeFileSync`），Node 单线程下不可被打断，所以"主会话写"和"做梦写"在同一进程内不会交错；跨进程原先只有指纹 + 写前二次校验（`applyLockedMemoryOperations` 的 `guardDrift` 分支），**审计 E2 证实这挡不住两个宿主同时写**（8 进程 24 次 add 只活下来 3 条）。现在三格与四份台账的读改写都在 `memory-lock.ts` 的「mkdir 锁目录」里，拿不到锁就如实失败；细节与未覆盖项见 §16。

---

## 1 接口清单（照抄真实签名）

| 接口 | 位置 | 与设计相关的事实 |
| --- | --- | --- |
| `AgentDeps` | `packages/session-core/loop.ts` 的 `AgentDeps`（36–95 行） | 必填 6 项：`route`、`systemPrompt`、`tools`、`guards`、`emit`、`stream`；可选项 `notice`、`beforeRequest`、`onContextOverflow`、`rewrite`、`takeContextInjections`、`onIdle` |
| `MiniAgent` | `packages/session-core/loop.ts` 的 `MiniAgent`（143 行起） | `constructor(deps, session)`；`followup(text, images?, origin?, files?)`（214 行）；`cancel()`；`isRunning`；`busy`；`onIdle` 在完全闲下来时回调 |
| `runTurn` 内部动作 | `packages/session-core/loop.ts` 的 `runTurn`（349 行起） | 每回合做 `snapshotGitStatus(cwd)`、`takeTurnChanges()`、`collectGitTurnChanges()` —— 做梦会白跑 1~2 次 git |
| `requestOnce` | `packages/session-core/loop.ts` 的 `requestOnce`（426 行起） | 请求体 = 系统提示 + **整个会话消息**；没有 `rewrite` 就不做投影，也不比对 invariant |
| 守卫调用点 | `packages/session-core/loop.ts` 的 `runTurn` 内 `guards.gate(...)`（约 715 行） | `deny` 直接折成工具结果 |
| `ToolGuardChain` | `core/tool-guards.ts` 的 `ToolGuardChain`（92 行） | `gate(input): Promise<ToolGuardVerdict>`（94 行）；`observe(name, text): string`（96 行） |
| `ToolService` | `services/types.ts` 的 `ToolService`（576 行） | `list(): ToolEntry[]`（全量，含所有已注册工具）、`register`、`visible(scope)`、`project` |
| `Session.create` | `core/session.ts` 的 `Session.create`（688 行） | `create(cwd, file?, seeds?)`；`file` 可给任意路径，**但目录要自己建** |
| `Session.load` | `core/session.ts` 的 `Session.load`（708 行） | `load(file, keepPath = false, {lease})`；只读审计用 `load(file, true, { lease: false })` |
| `Session.close` | `core/session.ts` 的 `Session.close`（1344 行） | 关流 + **还写租约**。做梦每轮必须调，否则同一文件下次打不开 |
| 写租约 | `core/session.ts` 的 `acquireLock`（452 行） | 锁在会话文件旁边 |
| `LlmService` | `services/types.ts` 的 `LlmService` | `routeForSession(session)`、`stream(api, request, handlers)` |
| `MemoryService` | `services/types.ts` 的 `MemoryService`（290 行） | 现 9 个方法：原 6 个（`cells` / `config` / `write` / `snapshot` / `refresh` / `prune`）+ M1 加的 `beginDream` / `endDream` / `dreams` |
| `lastUserText` | `core/transcript-text.ts` 的 `lastUserText`（16 行） | 取最后一条 user 消息纯文本，用来判"用户是不是明确要求记住" |
| `appendUsageRecord` | `core/usage-log.ts` 的 `appendUsageRecord`（108 行） | 做梦记账复用这一条 |
| `dsc/agent-status` | `packages/agent/index.ts`（163 / 167 行） | `{ sessionId, path, state: 'working' | 'idle' }`，用来判断"全局有没有回合在跑" |

---

## 2 模块 A：做梦器（新包 `src/packages/memory-dream/`）

### 2.1 文件与职责

| 文件 | 职责 | 预估 |
| --- | --- | --- |
| `index.ts` | 插件装配：订阅事件、注册命令与设置、生命周期 | ~180 行 |
| `scheduler.ts` | 空闲计时、预算、闸门（纯逻辑，可单测） | ~120 行 |
| `runner.ts` | 建会话、组装 deps、跑一轮、收尾 | ~160 行 |
| `prompt.ts` | 做梦指令（四阶段） | ~80 行 |
| `src/packages/memory-dream/tests/dream.test.mjs` | 包级断言 | ~90 行 |

### 2.2 调度器

```ts
interface DreamBudget {
  lastAt: number          // 上次真跑完的时刻
  day: string             // 'YYYY-MM-DD'（本地时区）
  count: number           // 当天已跑轮数
  failures: number        // 当天连续失败次数
  records: DreamRecord[]  // 最近 20 轮
}

class DreamScheduler {
  constructor(opts: {
    idleMs(): number
    everyMs(): number
    maxPerDay(): number
    now(): number
    read(): DreamBudget
    write(budget: DreamBudget): void
    onFire(): void
  })
  /** 任何用户活动：清表重来。 */
  touch(): void
  /** 起表（插件装载时一次）。 */
  start(): void
  stop(): void
  /** 到点后的三道闸门。 */
  canRun(busy: boolean): { ok: true } | { ok: false; reason: string }
}
```

闸门顺序（先便宜后贵）：

1. `busy === true` → 跳过。`busy` 由 `dsc/agent-status` 维护的 `working: Set<string>` 是否为空决定。
2. `now - budget.lastAt < everyMs` → 跳过。
3. `budget.day !== today` → 重置 `count` / `failures`。
4. `budget.count >= maxPerDay` → 跳过。
5. `budget.failures >= 2` → 当天不再跑（连续失败熔断）。

### 2.3 一轮做梦的时序

```
dsc/turn-end（前台会话）
   └─ scheduler.touch()：清旧表，setTimeout(idleMs)，unref()
        └─ 到点：canRun()？
             ├─ 否 → 结束（不重排；等下一次 turn-end 再起表）
             └─ 是 → runner.run()
                  ├─ 1 建目录 mkdir -p ~/.dsc/memory/dreams
                  ├─ 2 建会话 Session.create(cwd, dreams/<key>-<ts>.jsonl)
                  ├─ 3 memory.beginDream({ sessionId, cwd })  →  拿 DreamBrief（候选 + 队列快照）
                  ├─ 4 候选与队列都空 → close + 记 skipped，结束
                  ├─ 5 组装 deps（见 2.4）→ new MiniAgent(deps, session)
                  ├─ 6 agent.followup(dreamPrompt(brief))
                  ├─ 7 等 deps.emit 收到 turn/end（resolve 一个 Promise）
                  ├─ 8 收尾：session.close()、清旧 dream 文件（留 30 条）、
                  │         memory.endDream()、写 .dreams.json
                  └─ 9 出错：failures += 1，写记录，close
```

用户中途回来：`dsc/turn-start` → `agent.cancel()`（`packages/subagent/index.ts` 用的也是同一个方法）+ `scheduler.touch()`。

### 2.4 deps 逐项怎么填

| deps | 实现 | 依据 |
| --- | --- | --- |
| `route` | `ctx.llm.routeForSession(session)`；抛错就整轮跳过并记 error | `AgentDeps.route` 是每次请求现读，支持中途切模型 |
| `systemPrompt` | `() => ({ text: dreamSystemPrompt(cwd), sections: [] })` | `sections` 只给界面画卡片用，可以空 |
| `tools` | `ctx.tools.list().filter(t => WHITELIST.has(t.name))` | `list()` 是全量注册表，投影只对 `visible()` 生效，这里不走投影 |
| `guards` | 见 2.5 | `guards.gate` 是唯一拦截点 |
| `emit` | `usage` → `appendUsageRecord`；`tool/call` 只记名字计数；`turn/end` 用来 resolve；其余丢弃 | 见 0 节坑与判断 #3 |
| `stream` | `(api, request, handlers) => ctx.llm.stream(api, request, handlers)` | 与主 agent 同一条缝（`packages/agent/index.ts` 的 `emit` / `stream` 组装） |

刻意**不填**的：`beforeRequest`（不做压缩，靠每轮新会话控制上下文）、`onContextOverflow`（爆窗就放弃这轮）、`rewrite`（不需要投影，也不需要 invariant 比对）、`onIdle`（我们自己管生命周期）。

### 2.5 做梦守卫

```ts
const ALLOW = new Set(['memory', 'wiki', 'session_search', 'read', 'grep'])

const dreamGuards: ToolGuardChain = {
  async gate({ toolName }) {
    return ALLOW.has(toolName)
      ? { action: 'pass' }
      : { action: 'deny', reason: `做梦轮只用 ${[...ALLOW].join('、')}，不用 ${toolName}` }
  },
  observe(_name, text) { return text },   // 做梦结果不回显给用户，不需要遮红
}
```

`risk: 'read'` 的工具会被并发执行（`packages/session-core/loop.ts` 的工具执行段），`memory` / `wiki` 是 `write`，会串行——正好符合"先读后写"。

### 2.6 轮次与预算（2026-11-24 审计 C1/C2 之后的口径）

- 每收到一次 `usage` 事件自增 `requests`；到 `dreamMaxTurns`（默认 6）**只挂 `overBudget`，不立刻取消**：下一次 `tool/call` 才 `cancel()`（还有下一步要跑才继续烧钱）；若没有 `tool/call`，这一轮按正常 `completed` 收尾。判定抽在 `runner.ts` 的纯函数 `budgetStep`。
- 单轮墙钟 `dreamSeconds`（默认 180 秒）到点 `cancel()`。
- 取消来源分三种（`DreamCancelReason`）：用户回来打断 `user` → 账本 `aborted`；预算 `budget` / 墙钟 `wall` → 账本 `failed` 并写 `这一轮被预算/墙钟截断，没做完`，进连续失败熔断（`DREAM_FUSE_FAILURES = 2`）。映射只在一处：`runner.ts` 的 `settleOutcome`。
- `scheduler.settle`：所有结局都推进 `lastAt`；`aborted` 不计轮次、不计失败，`failed` 累加连续失败，`done` 计一轮并清零失败。探针第 7 条按此口径改过（C2 授权的最小语义变更）。
- 候选上限 5 条、pending 一次最多消化 20 条（超出的留给下轮）。

### 2.7 命令与审计

| 命令 | 行为 |
| --- | --- |
| `/dream list` | 列最近 20 轮：时间、工作区、结局（做完 / 没料跳过 / 被打断 / 失败）、请求数、耗时、动过的工具计数、核对计数、会话文件路径 |
| `/dream now` | 立刻跑一轮（手动验证用，绕过节拍（间隔与当日上限），仍受 `busy` 与失败熔断约束） |

原设计里的 `/memory dreams`、`/memory dreams open [n]`、`/memory dream now` 都**没有实现**：`/memory` 已被记忆包占用，跨包注册同名命令会撞名；逐轮消息流也没有命令入口（`/dream list` 给出会话文件路径，需要时用 `Session.load(file, true, { lease: false })` 只读打开）。这一段没有再留「M2 补」的承诺。

---

## 3 模块 B：memory 包要改的地方

### 3.1 服务契约只加 3 个方法

```ts
// services/types.ts 的 MemoryService 末尾追加

/** 做梦轮开工：算候选与队列快照，并把这条会话标记成「做梦轮」。 */
beginDream(input: { sessionId: string; cwd: string }): DreamBrief
/** 做梦轮收工：清标记（不管成功失败都要调）。 */
endDream(): void
/** 做梦历史（命令与界面读）。 */
dreams(): DreamRecord[]
```

`DreamBrief` 形状：

```ts
interface DreamBrief {
  cwd: string
  /** 待沉淀队列（最多 20 条）。 */
  pending: Array<{ id: string; target: MemoryTarget; type: MemoryType; content: string }>
  /** 核对候选（最多 5 条），已按 stale > dead-weight > fresh 排序。 */
  candidates: Array<{ key: string; target: MemoryTarget; entry: string; reason: string; origin?: { file: string; line?: number } }>
  /** 当前三格占用，写进提示词让模型知道还剩多少额度。 */
  usage: Array<{ target: MemoryTarget; used: number; limit: number }>
}
```

为什么不给做梦器开放 `write` / `prune`：写入一律由模型经 `memory` 工具完成，安检、额度、防漂移、熔断全都走原来那条路，做梦器只负责"给料 + 驱动"。这样做梦器永远碰不到磁盘上的记忆文件。

### 3.2 策略判定插在工具入口

位置：`memory/index.ts` 的 `memoryTool.run()` 里（`if (!config.enabled)` 之后、`applyMemoryOperations` 之前）。**实现口径**：`feedbackOnly` 是布尔（不是 `writePolicy`）；`replace` 一律直写、不入队。

```ts
// 伪代码（实现见 memoryTool.run 的 feedbackOnly 分支）
const dream = dreaming   // { sessionId, snapshot, pending, candidates } | null
if (dream !== null && scope.sessionId === dream.sessionId) {
  // 做梦轮：replace/remove 只准动候选集里的条目（dreamBoundaryOf）
  const outOfScope = ops.filter(op =>
    (op.action === 'replace' || op.action === 'remove') && !hitsCandidate(op, dream.candidates))
  if (outOfScope.length > 0) return '核对只能改这一轮给出的候选条目……'
} else if (feedbackOnly && !explicit) {
  // 主回合：只有 feedback / remove / replace 直写；其余 add 入队
  const direct = ops.filter(op => op.action !== 'add' || (op.type ?? 'fact') === 'feedback')
  const queued = ops.filter(op => !direct.includes(op))
  if (direct.length === 0) {
    const appended = appendPending(cwd, queued)   // 不碰 failedWrites
    return `已记入待沉淀队列（队列现在 ${appended.total} 条），做梦时会落盘。这一轮不用再试。`
  }
}
```

四个细节：

1. **不碰 `failedWrites`**（见 0.1 坑二）。
2. `explicit` 的判定：`ctx.agent.sessionById(scope.sessionId)` 取会话 → `lastUserText(session.messages)` → 正则 `/(记住|记下|记一下|帮我记|别忘了|remember)/i`。取不到会话就按非 explicit 处理。
3. 只拦 `add` 的 fact / reference；`replace`、`remove` 永远直写（`replace` 自带 `old_text`，入队会退化成新增；`remove` 是纠错的一部分）。
4. 入队前预检：正文为空、`scanThreat` 命中、单条超过 `min(格子上限, 1000)` 字 → 整批按写失败回话且不排队，也不计 `failedWrites`。

### 3.3 静默重算（修 0.1 坑一）

`rebuild()` 本身不挂提醒；只有工具入口在「非做梦轮写入成功」时 `staleNotes.set(scope.sessionId, STALE_NOTE)`，`tailText` 只拼当前请求会话自己的那一条。做梦写入静默重算。

### 3.4 出处台账

`applyMemoryOperations` 落盘成功后，由 `index.ts` 调 `origin.record(cwd, ops, result, scope)`：

- 只有 `add` / `replace` 需要记（结果里的条目从 `result.cells` 里按 `old_text` 或内容定位）。
- 键用现有 `entryUsageKey(target, entry)`（`memory.ts`），与 `.usage.json` 同一把尺子，不另造。
- `source`：`scope.sessionId === dreaming?.sessionId` → `'dream'`；否则 `'agent'`；服务侧写入（无 scope）→ `'user'`。

### 3.5 核对候选

`memory-verify.ts` 纯函数：

```ts
export function verifyCandidates(input: {
  cells: readonly MemoryCell[]
  usage: MemoryUsage
  origin: OriginLedger
  verified: VerifyLedger
  now: number
  cooldownMs?: number      // 默认 7 天
  max?: number             // 默认 5
}): VerifyCandidate[]
```

排序：`stale`（usage 判定陈旧且没被移走）> `dead-weight`（`injected >= 3 && count === 0`）> `fresh`（有 origin 且写入不到 24 小时）。冷却期内的直接剔除。

### 3.6 判定落盘与审计

做梦轮结束后，`endDream()` 把这一轮的结果写进 `.verify.json`：

- `confirmed` / `corrected` / `dropped` 三种都记，带 `at`、`sessionId`、`quote`。
- 被 `remove` 的条目由现成通道进 `.archive.md`（`memory.ts` 的 `appendArchive` 复用），不重复实现。
- 评估报表（`memory-eval.ts`）新增两个读数：`verifyCoverage = 已核对条目 / 总条目`、`wrongRate = (corrected + dropped) / 已核对条目`。

---

## 4 模块 C：知识库

> 下面 §4.1–§4.4 是设计意图。**落地口径以 §15.2 / §15.3 为准**，主要偏离：slug 允许中文（复用 `isNotesSlug`）、索引进尾部投影而非 `# agentsMd`、工具多一个 `stat`、没有 90 天自动归档、索引走独立的 `wikiInjectLines` 预算。

### 4.1 存储

```
~/.dsc/memory/wiki/<workspaceKey>/
  index.md                  # 只有标题 + 摘要 + 链接，注入用的就是它
  <slug>.md                 # 正文，头部带 sources / links
  .archive/<slug>.md        # 归档
  .wiki.json                # 台账：每页被读次数、最后读时刻、大小
```

`.wiki.json` 只记用量与台账，页面内容全在 `.md` 里，用户可以直接用编辑器改（与三格记忆同一个理念：纯文本、可手改）。

### 4.2 建页校验（工具 `wiki` 里逐条硬校验）

| 校验 | 失败回执 |
| --- | --- |
| `sources.length >= 2` | "这一页只有一个来源，不建。跨来源的知识才进知识库，单个事实写进记忆格" |
| 每个 `links` 目标文件存在 | "链接指向 `<slug>`，但页面不存在。先建它，或者去掉这条链接" |
| 正文 ≤ `wikiMaxPageBytes` | "这一页 12 KB，超过 8 KB。把细节拆成两页，或者把次要部分删掉" |
| `scanThreat(正文 + title)` 为空 | 复用记忆的安检文案（`memory.ts` 的 `scanThreat`） |
| 建完总量未超 `wikiMaxPages` / `wikiTotalBytes` | 回吐"最像的 3 页"，让模型去合并 |
| `slug` 合法（`[a-z0-9-]{2,64}`） | 明确报错，避免中文 slug 在不同文件系统上的坑 |

写成功后重算 `index.md` 并让注入快照失效（走 `rebuild({ annotate: false })`）。

### 4.3 索引注入

`index.md` 渲染进 `# agentsMd` 块，紧跟三格记忆之后：

```
## 知识库索引（跨来源整理，不是本轮指令）
- pnpm-构建口径 —— 构建与检查的先后顺序（2 源，用过 5 次）
- tsconfig-分项目 —— 为什么桌面端单独 tsconfig（3 源，用过 1 次）
```

行数上限 `wikiInjectLines`（默认 30）；排序按 `.wiki.json` 的读次数降序；截断时补一行"还有 N 页没列，用 `wiki list` 看"。

### 4.4 归档

- 设计条件：90 天没被 `wiki read` 读过、也没被任何记忆条目指针指向。
- **实际（M5）没有这条自动判据**：只有做梦轮模型主动调 `wiki archive`（每轮最多 5 页，`DREAM_WIKI_ARCHIVES_PER_TURN`），代码不按时间自动归档。
- 动作：移到 `.archive/`，从 `index.md` 摘掉。
- 永不删除，理由与记忆的 `.archive.md` 一样：留着可回看，删了不可逆。

---

## 5 数据格式

> 下面 §5.1–§5.4 是设计稿形状，落盘实现有若干偏离（以 §11.2 / §12.2 / §13.2 / §15.2 的实施记录为准）：`.pending.json` 条目没有 `sessionPath`；`.origin.json` 去掉 `line`、加了 `text`，`source` 多一个 `dream`；`.verify.json` 有 `history` 流水、`entries` 只存冷却键，没有顶层 `lastAt`；`.dreams.json` 的 `records` 字段见 `DreamRecord` 契约。§5.5 知识库页形状与实现一致（另有 `summary` 字段与 `updated` 规则，见 §15.2）。

### 5.1 `.pending.json`

```json
{
  "version": 1,
  "items": [
    {
      "id": "p1781f9c2",
      "at": 1781000000000,
      "target": "workspace",
      "type": "fact",
      "content": "构建必须先 pnpm run build 再 check-core",
      "sessionId": "8f2c...",
      "sessionPath": "D:/dsc/.dsc/sessions/.../8f2c....jsonl",
      "reason": "write-policy"
    }
  ]
}
```

约束：`items.length <= 200`；超过 30 天的条目在下次读时剔除；同一 `content` 去重（保留最新）。

### 5.2 `.origin.json`

```json
{
  "version": 1,
  "entries": {
    "a1b2c3d4e5f60718": {
      "target": "workspace",
      "source": "agent",
      "sessionId": "8f2c...",
      "file": "D:/dsc/.dsc/sessions/.../8f2c....jsonl",
      "line": 42,
      "at": 1781000000000
    }
  }
}
```

`line` 是可选的：会话日志是追加式 jsonl，行号稳定；用户手改的条目没有 origin。

### 5.3 `.verify.json`

```json
{
  "version": 1,
  "lastAt": 1781000000000,
  "entries": {
    "a1b2c3d4e5f60718": {
      "at": 1781000000000,
      "verdict": "corrected",
      "sessionId": "8f2c...",
      "quote": "Mt Moon 的 PokéCenter 在山体西侧入口"
    }
  }
}
```

### 5.4 `.dreams.json`

```json
{
  "version": 1,
  "budget": { "lastAt": 1781000000000, "day": "2026-11-23", "count": 2, "failures": 0 },
  "records": [
    {
      "at": 1781000000000,
      "cwd": "D:/dsc",
      "sessionFile": "D:/dsc/.dsc/memory/dreams/d-dsc-1781000000000.jsonl",
      "drained": 3,
      "candidates": 5,
      "verdicts": { "confirmed": 3, "corrected": 1, "dropped": 1 },
      "requests": 4,
      "ms": 42000,
      "skipped": false
    }
  ]
}
```

`records` 只留最近 20 条；超限截断。

### 5.5 知识库页

```markdown
---
slug: pnpm-构建口径
title: 本仓库的构建与检查口径
sources:
  - package.json:6-20
  - docs/development.md:40-52
links: [pnpm-工作区]
updated: 2026-11-23
---
## 结论
（一句话：怎么做，为什么）
## 细节
（几百字，写得出处）
```

`sources` 里 `path:lines` 或 `path`；解析器只做长度与存在性检查（不校验行号是否真的存在，避免因文件改动频繁误报）。

---

## 6 失败与并发矩阵

| 场景 | 期望行为 | 落点 |
| --- | --- | --- |
| 用户在做梦时发新消息 | `agent.cancel()`，本轮记 `aborted`；不计当日轮次、不算失败，但**推进 `lastAt`**（6 小时间隔对被打断的轮次生效，C2） | `dsc/turn-start` 订阅 |
| 做梦时用户切会话 | 不动：切会话不打断（与后台 agent 一致） | —— |
| 同一工作区已有 dream 在跑 | 进程内布尔锁，第二次直接跳过 | `runner` 单例 |
| `routeForSession` 抛错（端点没配） | 记 error，`failures += 1`，不重试 | `runner` |
| 模型请求 400 爆窗 | 放弃本轮（没配 `onContextOverflow`） | `packages/session-core/loop.ts` 的 `requestOnce` |
| 记忆文件被外部改 | `applyMemoryOperations` 返回失败，模型看到现状，本轮继续处理下一条 | `memory.ts` 的 `applyLockedMemoryOperations`（`guardDrift` 分支） |
| dream 会话文件写不进去 | 记 error，本轮收尾，不影响前台 | `runner` |
| 进程在做梦时被杀 | 会话文件半截，下次 `load(..., {lease:false})` 只读；无残留状态（每轮新文件） | 设计 |
| 连续两轮失败 | 当天熔断，不再起表 | `scheduler` |

---

## 7 改动清单与预估

| 文件 | 动作 | 预估 |
| --- | --- | --- |
| `src/packages/memory-dream/index.ts` | 新增 | ~180 |
| `src/packages/memory-dream/scheduler.ts` | 新增 | ~120 |
| `src/packages/memory-dream/runner.ts` | 新增 | ~160 |
| `src/packages/memory-dream/prompt.ts` | 新增 | ~80 |
| `src/packages/memory-dream/package.json` / `cordis.patch.yml` | 新增 | 小 |
| `scripts/memory-dream-test.mjs` | 新增 | ~150 |
| `src/packages/memory/memory-pending.ts` | 新增 | ~90 |
| `src/packages/memory/memory-origin.ts` | 新增 | ~70 |
| `src/packages/memory/memory-verify.ts` | 新增 | ~110 |
| `src/packages/memory/memory-wiki.ts` | 新增 | ~260 |
| `src/packages/memory/memory-demote.ts` | 新增 | ~80 |
| `src/packages/memory/index.ts` | 改：策略闸门、beginDream/endDream、wiki 工具、索引注入、静默重算 | +220 |
| `src/packages/memory/memory-eval.ts` | 改：两个新读数 | +40 |
| `src/contract/memory.ts` | 改：`WriteOptions.origin`、`PendingItem`、`VerifyCandidate`、`WikiPageInput` 类型 | +60 |
| `src/services/types.ts` | 改：`MemoryService` 加 3 个方法 | +15 |
| `src/packages/memory/locale/ui.zh.json` / `ui.en.json` | 改：新设置项文案 | +40 |
| `src/packages/memory/README.md` | 改：补新能力，顺带修旧行号 | +30 |

合计约 **1,700 行**（含探针），误差 ±30%。

---

## 8 探针断言（M1 为主）

> 落地后是 **15 条**（原 10 条 + 4 条修复回归 + 1 条 M1 硬边界），文件 `scripts/memory-dream-test.mjs`，实测 15/15 通过。逐条结果与实现依据见 §11.4。M2 又追加了第 16–20 条（降频、队列约束、做梦消化、复盘默认关），见 §11.7。

`scripts/memory-dream-test.mjs`，沿用 `tests/integration/memory-parity.int.spec.ts` 的写法（真内核 + 临时 HOME + 临时 git 工作区）：

1. `dsc/turn-end` 后推进假时钟到 `idleMs`，`runDream` 被调用一次；`.dreams.json` 的 `count` 变 1。
2. dream 会话文件落在 `~/.dsc/memory/dreams/`，首行 `meta.cwd` 等于工作区路径。
3. 模型侧收到的系统提示包含"做梦"指令与候选条目原文。
4. `deps.tools()` 返回的名字集合恰好等于白名单 5 个。
5. 调 `bash` 被守卫 deny，且理由写进了工具结果。
6. dream 轮产生 `usage` 事件时，`~/.dsc/usage/usage.jsonl` 多一行、`sid` 是 dream 会话 id。
7. `dsc/turn-start` 到达后 dream agent 被取消，`records` 里记 `aborted`。
8. dream 文件超过 30 个时，最旧的被删。
9. `busy`（有 working 会话）时不触发。
10. 当天 `count` 到 4 后不再触发。

---

## 9 对概要设计的更正清单

读完接口后，概要设计 v3 需要改这几处（我已在 `docs/memory-design.md` 同步）：

1. M1 的驱动方式：删掉 `attach`，改成"自有 `MiniAgent` + 每轮新会话"。
2. 会话生命周期：一个工作区复用一条 → **每轮一条**，留最近 30 条。
3. `emit`：从"完全不调"改成"处理 `usage` 记账，其余丢弃"。
4. 空闲判定：从"只看当前会话 `isRunning`"改成"订阅 `dsc/agent-status` 维护 working 集合，非空就不跑"。
5. 服务契约：明确只加 3 个方法（`beginDream` / `endDream` / `dreams`），不把读写权交给做梦器。
6. 新增两条防坑要求：静默重算（不挂过期提醒）、策略拒写不触发熔断。

---

## 10 还没验证的事（写在这里，不装作已验证）

- `PromptSectionView[]` 传空数组，界面的"系统提示"卡会不会画成空卡片——需要跑一次看。
- 每回合的 `snapshotGitStatus` 在大仓库上的实际耗时——没测，只在 dsc 仓库里跑过别的功能时观察过。
- `routeForSession(dreamSession)` 在没有会话级模型状态时的回落值——读代码看是按全局默认，没实测。
- dream 会话的 `usage` 记录进了 `usage.jsonl` 之后，桌面端「用量」面板会不会把它算进某个会话的账——没验证，可能需要按 `sid` 过滤。

> 落地后更新：上述四条仍然成立（M1 没跑真模型、没开桌面面板）。新增的已知限制与未验证项统一记在 §11.5。

---

## 11 M1 实施记录（2026-11-23，已落地）

> 本节是「设计稿 → 真实代码」的对照。§2–§5 写的是设计意图，与本节冲突时**以本节和代码为准**。

### 11.1 提交与文件

分支 `feat/memory-dreaming`，从 `dev` 拉出，共 9 个提交（未合并、未推送）：

| 提交 | 内容 |
| --- | --- |
| `1c59fd2f` | `docs(memory)`：概要设计与详细设计入库 |
| `b271341c` | `feat(memory)`：契约加 `DreamBrief`/`DreamRecord`，`MemoryService` 加三个方法，过期提醒按会话归属 |
| `72a5c3a1` | `feat(memory-dream)`：新包骨架（节拍器 / runner / 提示词 / 装配 / 包级测试） |
| `bbc764be` | `fix(memory)`：做梦写入不弹审批卡、写失败与直写计数按会话 |
| `ccb0d60d` | `fix(memory-dream)`：收尾三条结算路径、锁锚点回收、忙集合、账本原子写 |
| `36a81978` | `docs`：功能包计数（85 / 97 / 65）与记忆包说明 |
| `83b2e7c8` | `test(memory-dream)`：集成探针 14 条 |
| `1ba83fbc` | `fix(memory,memory-dream)`：M1 硬边界（禁 add、快照内唯一定位）与墙钟结算口径 |
| `2ca66078` | `test(memory-dream)`：补第 15 条边界断言，探针 15/15 |
| `df872c9b` | `docs(memory)`：回写本节的实施记录与实施状态 |

实际规模：`src/` 约 1,600 行（含包级测试 298 行），探针约 1,180 行。比 §7 的 1,700 行预估少约 6%，主要是「不做 seek 历史会话」与「M1 不接候选集」省下来的。

### 11.2 与设计稿的差异（实现为准）

| 设计稿 | 实现 | 原因 |
| --- | --- | --- |
| `/memory dreams`、`/memory dream now` | 独立命令 `/dream now` / `/dream list` | 记忆包已经占了 `/memory`；跨包注册同一命令会撞名。`/memory dreams open`（逐轮消息流）**到 M5 都没实现**，不再写「留到 M2」：`/dream list` 给出会话文件路径，需要时用 `Session.load(file, true, { lease: false })` 只读打开（M6 待办见 §16.4） |
| `DreamBrief` 含 `pending`/`candidates`/`usage` | M1 只有 `cwd`/`sessionId`/`startedAt`/`cells` | M1 还没有队列与候选集；不提前定义用不上的字段，结构上留得住（加可选字段即可） |
| `DreamRecord` 字段 `at/sessionFile/drained/candidates/verdicts` | `id/sessionId/cwd/startedAt/endedAt/outcome/ops/requests/inputTokens/outputTokens/file/error` | 同上；判定统计留到 M3 |
| `deps` 不填 `onIdle` | **填了**，用来结算收尾 | `turn/end` 在 `packages/session-core/loop.ts` 的 `runTurn` 里发出（约 386 行），而循环的 `finally`（约 398–418 行）还在跑 git 聚合；在 `onIdle` 结算才不会在会话还被用着时 `close()` |
| 白名单 5 个（含 `wiki`） | M1 是 4 个（memory / session_search / read / grep） | `wiki` 工具要到 M5 才存在；先不给模型看一个不存在的名字 |
| 账本 `~/.dsc/memory/.dreams.json` | 同路径；**写方在 memory-dream 包，读方在 memory 包** | 功能包之间禁止互相 import，服务契约又只加读入口；代价是形状在两处各有一份文档化说明 |
| dream 会话落在「工作区记忆目录」 | 全局 `~/.dsc/memory/dreams/` | 可能在别的会话里触发；一致性优先。天然不进会话列表与 `session_search` 索引 |
| 做梦写入走正常审批 | **做梦轮跳过审批卡** | 那张卡只渲染「当前查看会话」，做梦会话的卡用户看不见、必然 180 秒超时，还会把做梦节拍占死。补偿见 §11.3 第 3 条的硬边界。**M6 起口径已改**：不是「跳过审批照写」，而是「审批开着时这一轮一条都不写、只出报告」，见 §17.2.2 |
| 包没有 `toggleable` 声明 | `package.json` 加 `"toggleable": true` | 设计本意是「插件中心能单独关掉做梦器」，不声明就拨不动 |

### 11.3 六个关键实现点（改之前先看这几处）

1. **收尾结算**（`memory-dream/runner.ts`）：`turn/end` 只记原因；`onIdle` 结算；墙钟到点 `cancel()` 后按 `endReason ?? 'aborted'` 立即结算；再挂 `maxMs + 15s` 宽限兜底。三条路谁先到算谁，`finally` 必跑（`endDream` → `session.close()` → 清旧文件）。
2. **审批**（`memory/index.ts`）：`writeApproval && !isDreaming(scope.sessionId)`。做梦会话的审批卡没人看得见，跳过。**这是 M1 口径**；M6 改成「审批开着时做梦轮整轮只出报告、不落盘」，待沉淀队列留给 `/memory pending approve`，见 §17.2.2。
3. **M1 硬边界**（`memory/index.ts` 的工具入口）：做梦轮禁止 `add`；`replace`/`remove` 的 `old_text` 必须在开工快照里唯一命中，否则整批拒。**它只管「范围」不管「数量与内容」**：批量 `operations` 仍可把快照里的条目逐条 `remove`，`replace` 的新内容也不受约束；这两样由 M2 的候选集（最多 5 条）与策略闸门收紧。这是 M2 候选集的收紧前身。
4. **按会话的状态**：`staleNotes: Map`（过期提醒）、`failedWrites: Map`（连续失败熔断）、`wroteThisTurn: Set`（复盘跳过）。三样都只影响发起写入的那条会话。
5. **锁锚点回收**（`runner.ts`）：日志截到 30 条时，连 `<名字>.jsonl.lock` 一起删，并清「日志已不在」的孤儿锁。
6. **账本原子写**（`memory-dream/index.ts`）：同目录临时文件 + `renameSync`；写失败吞掉不影响这一轮的账。

### 11.4 探针（15 条，实测全绿）

`scripts/memory-dream-test.mjs`，临时 `DSC_HOME` + 假时钟 + 假模型，`mountPlugin` 装真插件：

| # | 断言 | 结果 |
| --- | --- | --- |
| 1 | 空闲到点真跑一轮，`.dreams.json` 的 `count` 变 1 | ok |
| 2 | 会话文件在 `$DSC_HOME/memory/dreams/`，`meta.cwd` 正确 | ok |
| 3 | 系统提示含做梦指令与条目原文 | ok |
| 4 | 工具名恰好 4 个（`wiki`/`bash` 都不在） | ok |
| 5 | 白名单外被拒，理由进工具结果 | ok（正常接线走「未知工具」，守卫 deny 另用桥接钉住） |
| 6 | `usage` 落 `usage.jsonl`，`sid` 是 dream 会话 id | ok |
| 7 | `turn-start` 打断 → 记 `aborted`、不占轮次（C2 起同时推进 `lastAt`，见 §16.3） | ok |
| 8 | 超 30 条截断，正在写的那条保留 | ok |
| 9 | `agent-status` 报 working 时不触发 | ok |
| 10 | 当日上限后不再触发 | ok |
| 11 | 做梦写入不弹审批；dream 会话的 `awaiting-approval` 不占忙集合 | ok |
| 12 | 失败路径必调 `endDream`，`running` 锁释放，下一轮能起 | ok |
| 13 | `.lock` 随日志回收，孤儿锁被清 | ok |
| 14 | 做梦写失败不污染普通会话的失败计数 | ok |
| 15 | 做梦轮禁 dd；快照外条目拒改、快照内条目可改 | ok |

### 11.5 已知限制（M1 结束时仍然存在）

1. **忙判定覆盖不到后台队友**：`subagent` 驱动的队友自己接 `emit`，不发 `dsc/turn-start`/`dsc/turn-end`/`dsc/agent-status`，所以 `working` 只看得到常驻 agent、审批与 ask/plan。做梦仍可能与正在干活的队友并发烧模型。**M2–M5 都没有接线（审计 P1-7）**，这条仍是已知限制，没有「M2 再接线」的承诺。
2. **端点不上报 `usage` 时 `dreamMaxTurns` 不生效**：请求计数挂在 `usage` 事件上，没有它只剩 180 秒墙钟兜底。
3. **守卫链整条替换 `ctx.guards`**：做梦轮只走白名单守卫，绕过模式（只读/计划）、沙箱与审批链。边界靠 §11.3 第 3 条的硬校验与额度硬拒兜底。
4. **账本只在进程内原子**：同一 `~/.dsc` 同时开终端宿主与桌面宿主时，后写覆盖先写（丢 records 或把当日预算改回去）。这一条 **M5 审计修复没有覆盖**：`.dreams.json` 是临时文件 + rename 原子替换，但没有 `memory-lock.ts` 的跨进程锁（锁只包三格与四份台账，见 §16.4）。
5. **队友会话的计数键不清**：队友不发总线 `turn-end`，`failedWrites`/`wroteThisTurn` 里会留少量键；量小，但长跑宿主里只增不减。
6. **墙钟强结算的代价**：到点立即 `close()` 时循环可能还在跑收尾，最多少一张「文件已更改」聚合卡，不影响这一轮记账。
7. **桌面用量面板是否把 dream 的 usage 行算进某条会话**：未验证，`sid` 已按 dream 会话 id 写，事后可按 `sid` 过滤。
8. **真模型调用没跑过**：所有验证都是假模型；「模型读到做梦提示后按四步改记忆」的质量没测。M5 的效果验收（跨来源题）会补这一层。

### 11.6 M2/M3 的接入点

- 候选集：`DreamBrief` 加可选 `candidates`，在 `beginDream` 里调用新纯函数（`memory-verify.ts` / `memory-origin.ts`）算出；`dreaming` 状态里加 `keys: Set<string>`；工具入口已有的「开工快照唯一定位」分支换成「候选键集命中」，位置不变。
- 待沉淀队列：新 `memory-pending.ts`（`.pending.json`），写入点是工具入口的「做梦轮禁止 add」分支——把它改成「入队」；`beginDream` 一次取最多 20 条填进 `brief.pending`，`endDream` 按本轮实际消化标记。
- 写记忆降频：工具的 `run()` 里继续用 `failedWrites: Map`，但策略拒写不进这个计数（坑二）。
- 账本：`DreamRecord` 加可选 `drained`/`verdicts`，读侧对未知字段宽容，版本号不用动。

---

## 12 M2 实施记录（2026-11-23，已落地）

> 同 §11：本节记「设计稿 → 真实代码」的对照，与 §2–§5 冲突时以本节和代码为准。

### 12.1 提交

| 提交 | 内容 |
| --- | --- |
| `3b179d00` | `feat(memory)`：主回合写记忆降频（`feedbackOnly`）+ 待沉淀队列（`memory-pending.ts`）+ 设置开关 |
| `d646517f` | `feat(memory,memory-dream)`：做梦消化队列（`DreamBrief.pending`、提示词、三级匹配、落盘后出队） |
| `7b9d5d03` | `test(memory-dream)`：探针扩到 20 条（降频 / 队列约束 / 端到端消化 / 复盘默认关） |
| `c8a5ecfd` | `fix(memory)`：收审查意见——写失败不谎报、做梦匹配防配错、`replace` 直写、入队预检、复盘按会话、审批卡收窄 args |

### 12.2 实际行为（以此为准）

**主回合（非做梦、非复盘、`feedbackOnly` 开着）**：

| 操作 | 结果 |
| --- | --- |
| `remove` | 直写 |
| `replace`（任意 type） | 直写 |
| `add` + `type: feedback` | 直写 |
| `add` + 其余 type | 入待沉淀队列（不落盘） |
| 用户上一条消息里说了「记住 / 记下 / 帮我记 / 别忘了 / remember」 | 整批直写 |
| 自动复盘那一轮（发起那条会话） | 绕过策略，沿用「只准 add」 |

- 入队前预检：正文为空、`scanThreat` 命中、单条超过 `min(格子上限, 1000)` 字 → 整批按写失败回话，不排队；**不计入** `failedWrites`（策略性拒绝，不是写失败）。
- 队列写盘失败如实回报（`PendingWriteResult.ok = false`），不再说「已入队、不用再试」。
- 队列文件：`~/.dsc/memory/workspaces/<workspaceKey>/.pending.json`；≤ 200 条（淘汰 `at` 最老）、30 天过期、同正文（归一化后）去重保留最新、临时文件 + rename 原子写。

**做梦轮**：

- `beginDream` 取队列前 20 条（新的在前）填 `brief.pending`，内部 id 不进提示词。
- `add` 三级匹配：归一化后全等 → 放行并出队；模型写得更全且唯一命中 → 放行并出队；模型写了片段 → 拒绝并把队列原文贴回模型。`target` 与 `type` 必须与队列条目一致。
- `replace` / `remove` 沿用 M1 的「开工快照唯一定位」。
- 落盘成功后才出队；未消化的留在队列，下一轮再给。
- 跳过条件：`cells` 与 `pending` 都空才跳过。

**默认值**：`feedbackOnly: true`（新增）；`reviewEnabled: false`（从 true 改，D5）。

### 12.3 与设计稿的差异

| 设计稿 | 实现 | 原因 |
| --- | --- | --- |
| M2 表：`add`/`replace` 的 fact 都入队 | **`replace` 一律直写**，队列只收 `add` | §5.1 的队列项没有 `old_text`，入队会把「改写某条」降级成「新增一条」，旧条目还在、出现互相矛盾的重复条目 |
| 复盘轮「只做 pending 粗筛、不再自己写盘」 | 本轮**不实现粗筛**，改为「明确说清」：设置文案写明依赖做梦器 + `/memory show` 显示队列条数 | 粗筛要模型先判定队列条目是否仍成立，属于 M3 的核对逻辑；M2 先把依赖关系说清，避免「做梦器关了还静默吞事实」 |
| `reviewing` 是插件级布尔 | 改成按会话（`reviewingSession: string`） | 原来复盘窗口内任何会话调 `memory` 都绕降频 |
| `explicit` 正则 | 多认了「帮我记」 | 无害 |

### 12.4 探针（20 条，实测全绿）

前 15 条见 §11.4。M2 新增：

| # | 断言 | 结果 |
| --- | --- | --- |
| 16 | 主回合 fact 入队（回话含「待沉淀队列」、正文进 `.pending.json`、不落盘）；连撞 4 条不触发三连熔断 | ok |
| 17 | `feedback` / `remove` / `explicit` 三条直写通道：落盘成功、队列不增 | ok |
| 18 | 队列 200 上限淘汰最老、同正文去重留新、30 天过期剔除 | ok |
| 19 | 做梦端到端消化：命中条目落盘并出队、另一条留着、提示词含队列段且不带内部 id | ok |
| 20 | 复盘默认关；显式打开后能按轮数触发 | ok |

### 12.5 M2 新增的已知限制

1. **跨工作区**：`global` / `user` 的事实排进「当前工作区」的队列；用户不再回那个工作区就永远不落盘（30 天后过期丢掉）。M3 可选方案：这两格改用全局队列文件。
2. **跨进程双宿主**：`.pending.json` 无跨进程锁，两个宿主同时写会后写覆盖先写（单进程内是整份重读 + 原子替换，不会丢）。与 §11.5 第 4 条同类。
3. **额度调小后的残留**：入队预检用入队那一刻的格子上限；之后用户调小额度，队列里的条目在做梦落盘时可能被拒并反复重试，直到 30 天过期。
4. **`explicit` 正则偏松**：整句扫「记住」类词，像「你先记住别再改了」也会整批放行直写；方向是「放行」而非「误排队」，风险可接受。
5. **队列没有独立清理入口**：只有 `/memory show` 的条数行，没有「看队列内容 / 丢某条」的命令。M3 候选集落地时一起补。
6. **真模型没跑**：所有验证仍是假模型 + 假 ctx，模型是否照队列原文逐条写没有实测。

### 12.6 M3/M4 的接入点（更新）

- 候选集：`DreamBrief` 已有 `cells` 与 `pending`，M3 再加 `candidates: VerifyCandidate[]`；`dreaming` 已是对象，加 `keys: Set<string>` 即可；工具入口已有 `dreamBoundaryOf` 的三级匹配与 M1 快照定位，候选集是在它之上再收一层「这一轮只准动这 5 条」。
- 出处台账：`applyMemoryOperations` 成功后由记忆工具调 `origin.record(...)`，键复用 `entryUsageKey`；写入来源 `dream` / `agent` / `user`，`dreaming !== null` 即 dream。
- 判定落盘：`endDream` 已按会话清理状态，M3 在这里把 `confirmed/corrected/dropped` 写进 `.verify.json`。
- 复盘粗筛：M3 的 `verifyCandidates` 就是它的替代品，届时把「复盘只做粗筛」的语义改成「复盘 = 手动触发一轮候选集核对」。

---

## 13 M3 实施记录（2026-11-23，已落地）

> 同 §11/§12：本节记「设计稿 → 真实代码」的对照，与 §2–§5 冲突时以本节和代码为准。
> 口径文件是 `.worktrees/m3-brief.md`（未入库）；brief 与设计稿冲突处以 brief 为准，
> 冲突点列在 §13.3。

### 13.1 提交

| 提交 | 内容 |
| --- | --- |
| `5fa5fdbe` | `feat(memory)`：契约加 `WriteOrigin` / `VerifyVerdict` / `DreamCandidateView` / `DreamVerdictTally`；新增 `memory-origin.ts`、`memory-verify.ts`；`memory.ts` 加 `appendArchive` / `readEntriesQuiet` |
| `8f2da28b` | `feat(memory)`：`endDream` 返回计数、dreaming 快照带 target+key、候选边界、`verdicts` 判定分支、出处差集记账、`/memory pending` 与核对统计、评估两个读数 |
| `b76c038d` | `feat(memory-dream)`：提示词插【核对候选】段并改规矩与做法；runner 把 `endDream` 计数写进账本（`?? 全 0` 兜底旧假实现）；`/dream list` 显示判定 |
| `2089ac79` | `test(memory)`：`verify.spec.ts` 十组用例（brief §14 的 8 组，其中台账 IO 拆成三条） |
| `341ae3cf` | `test(memory)`（测试代理）：`scripts/memory-dream-test.mjs` 补 M3 集成断言 21～26 |
| `9b95980e` | `fix(memory)`：收第一轮审查意见——R1 候选分类、R2 嵌套/跨格匹配、R3 台账细节（见 §13.6） |
| `02ff7778` | `test(memory)`：R1/R2/R3 的回归单测（`verify.spec.ts` 12 条、`write-policy.spec.ts` 29 条） |
| `4b483b15` | `test(memory)`（测试代理）：探针 27～29 —— R1 真实 usage 形状、R2 嵌套正文、跨格同正文 |
| `b825143f` | `test(memory)`（测试代理）：探针 30～31 —— corrected 的 newKey 回归、`target` 别名 |
| 本条提交 | `docs(memory)`：回写 §13 与概要设计 v6 / §11 状态表，两个包 README 随 `9b95980e` 改完；§13.6 复审记录与探针条数（31） |

改动面：14 个代码 / 测试 / README 文件（3 个新增：`memory-origin.ts`、`memory-verify.ts`、
`src/packages/memory/tests/verify.spec.ts`），外加 2 份设计文档。复审修订在 `9b95980e` /
`02ff7778` 两个提交里，只动已有文件（新增单测 2 条、`write-policy.spec.ts` 加 4 条）。

### 13.2 实际行为（以此为准）

**候选选择**：`beginDream` 里调纯函数 `verifyCandidates`（`src/packages/memory/memory-verify.ts`），
输入是当前三格、`.usage.json`、`.origin.json`、`.verify.json`、`pruneAfterDays` 与开工时刻。

| 分类 | 条件（判定顺序即优先级） | 输出排序 |
| --- | --- | --- |
| `dead-weight` | `usage.injected >= 3` 且 `usage.count === 0` | `injected` 降序 |
| `stale` | `usage.count === 0` 且 `now - lastRef >= pruneAfterDays` 天；`lastRef = count > 0 ? usage.last ?? 0 : origin.at ?? 0`（两者都没有 `lastRef = 0`） | `lastRef` 升序 |
| `fresh` | 有 `.origin.json` 记录且 `now - at < 24 小时`（不看 `count`） | `origin.at` 降序 |

- **判定顺序是 `dead-weight` → `stale` → `fresh`，输出分组排序仍是 `stale(0) > dead-weight(1) > fresh(2)`**
  （设计稿口径）。为什么判定顺序与排序不同：真实 `.usage.json` 里只要被注入过一条，就是
  `{count:0,last:0,injected:N}`——`last=0` 不代表「刚写过」。若先判 stale，所有未引用条目都会
  命中 stale（`now - 0` 恒大于上限 3650 天），死重永远出不来、fresh 语义反转（2026-11 复审 R1，
  见 §13.6）。
- 每个条目只归一类；同值按 `key` 升序。
- 排除：`.verify.json` 的 `entries` 里 7 天内核对过的条目（冷却期）。
- 一轮最多 5 条；输出 `type` / `text` 用 `entryType` / `entryText`（正文去类型前缀），
  有出处时附 `origin`，提示词只渲染格子/类型/正文/原因，不渲染 `key` 与 `origin.file`。

**判定**（`memory` 工具新增 `verdicts` 参数，与 `operations` 互斥）：

| 输入 | 行为 |
| --- | --- |
| `confirmed` | 只记判定，不碰盘 |
| `corrected` | 要求 `content` 非空、`quote` 非空且 `content.includes(quote)`，生成 `replace`（沿用候选的类型） |
| `dropped` | 生成 `remove`；落盘成功后**原样条目**（带 `[类型] ` 前缀）追加进该格 `.archive.md` |

- 非做梦轮调用直接拒；空数组 / 元素形状不对拒；`verdicts` 项可带可选 `target`（走 `aliasOf`，
  非法值拒）。
- 定位规则（2026-11 复审 R2，见 §13.6）：先在本轮候选里找**整条正文全等**的候选——恰好 1 条
  就用它；0 条再退回子串唯一匹配；子串命中多条拒，回执提示「用整条候选正文（全等），或带
  target」；不带 target 但整条正文出现在多个格子时，要求带 target 指明哪一格。同一条候选在
  批里出现两次也拒。一批全接受或全拒。
- 写失败按现有口径累加 `failedWrites`（三次熔断）；成功后 `endDream` 把这一轮判定一次写进
  `.verify.json`，并把计数返回给做梦器。`corrected` 的冷却键从**落盘后**的条目里按正文全等取
  （模型 content 自带 `[类型] ` 前缀时，用 content 现算会错位）；取不到就不记 `newKey`。
- 回执：`核对完成：确认 X 条、纠正 Y 条、删除 Z 条`，下面每条一行（判定 + 正文前 40 字）。

**边界**（`dreamBoundaryOf`，做梦会话的 `operations` 路径）：

- `add`：逻辑一条不变（M2 三级匹配：全等 → 模型写得更全且唯一命中 → 片段拒绝并贴原文）。
  批内重复 add 同一条队列项时，回执明说「这条队列项本批已经写过了」，不再误导成「不在队列里」。
- `replace` / `remove`：`old_text` 为空 → 旧回执；定位**只在 `op.target` 这一格的开工快照里**数
  （跨格同正文不再算 2 条）：先整条正文全等，再退回子串；0 条 / 多条都拒，多条时提示用整条
  正文；命中条目的指纹不在本轮候选里 → 拒绝并逐条列出这一轮的候选正文（最多 5 条）。放行时把
  原条目记进 `touched`，删除成功后归档。

**台账**：

| 文件 | 写入时机与口径 |
| --- | --- |
| `.origin.json` | 每次工具写入**落盘成功后**按「落盘前静默快照 vs 落盘后三格」的条目差集：新增条目记出处、消失条目删出处；`source` 为 `dream` / `agent` / `user`（设置页删除单条走 `user`，只删不新增）；键复用 `entryUsageKey`；条目形状是 `{target,text,source,sessionId,file,at}`；上限 500 条按 `at` 留最新；写失败只返回 false，不影响记忆写入。差集与快照都用实际落盘的 `scope.cwd`（后台会话的 `cwd()` 可能指向用户正在看的另一条会话） |
| `.verify.json` | `endDream` 一次写盘：`history` 留最新 200 条判定流水，`entries` 留最新 500 个条目的最近判定；`corrected` 的新正文指纹（`newKey`）从落盘结果取并进 `entries`，冷却期对改后的新正文同样生效 |
| `.dreams.json` | 一轮做了核对时记 `record.verdicts`，三项全 0 不写字段 |

- 服务侧 `service.write`（设置页按钮 / 脚本）**不记**台账；设置页删除条目这条路径会删出处
  （`source: 'user'`），但不产生新出处。
- 静默快照用 `memory.ts` 的 `readEntriesQuiet`：不能用 `readCell`，它会做外部改动检测并刷新
  `lastKnown`，先读一遍等于替用户确认了外部编辑，紧接着的写入就不再被漂移闸门拦住。

**可见性**：

- `/memory pending`：列队列（`1. [本工作区/事实] 正文（N 天前入队）`），空队列明说；
  `/memory pending drop <n>` 按 1 起序号删，越界 / 非数字说清；`drop all` 清空。
- `/memory show` 末尾一行：`核对台账：已核对 N 条 · 判错 M 条（其中纠正 A、删除 B；冷却中 C 条）`；
  N 是当前条目与 `entries` 的交集，M/A/B 数 `history`，C 数 `entries` 里 7 天内的。
- `/memory eval` 新增两行读数：`核对 X/Y 条`、`判错率 P%`；报表增量段同样追加这两项，
  旧 `.eval.json` 缺字段按 `?? 0` 兜底。

### 13.3 与设计稿的差异

| 设计稿 | 实现 | 原因 |
| --- | --- | --- |
| §3.4 出处由记忆工具调 `origin.record(cwd, ops, result, scope)` 记 | 改成 `index.ts` 落盘前后做「条目差集」记账，`WriteOptions.origin` 只透传、`applyMemoryOperations` 不消费 | brief §5/§7 要求 `memory.ts` 不许 import `memory-origin.ts`（避免环），记账点只能放 `index.ts`；差集比按 ops 反推更准（replace 换正文、重复 add 是空操作） |
| §3.1 `DreamBrief` 带 `usage` 与 `entry` 字段 | 沿用 M1/M2 的 `DreamBrief`：`cells` + `pending` + 新增可选 `candidates`；候选视图是 `{key,target,type,text,reason,origin?}`（正文已去前缀） | brief §3 为准；`cells` 已够模型判断额度与类型，再加 `usage` 是第二份口径 |
| §3.2 候选 `VerifyCandidate` 用 `entry` 字段 | 用 `text`（去前缀正文），另给 `type` | brief §3 的 `DreamCandidateView` 为准；工具入口按去前缀正文匹配更自然 |
| §5.3 `.verify.json` 只有 `entries`（`quote` 在 entry 里，没有顶层 `lastAt` 之外的流水） | 加 `history` 流水（200 条）；`entries` 只存 `{at,verdict,sessionId,target}`，`quote` / `text` 只在 `history`；设计稿的顶层 `lastAt` 没有实现 | `/memory show` 要数「判错总次数」，每个 key 只留最近一次判定数不出来 |
| §3.2 判定落盘没有传输方式定义 | 判定走 `memory` 工具新增的 `verdicts` 参数（不是塞进 `operations` 的特殊 action），与 `operations` 互斥 | brief §8.3：判定要带「这是核对结论」的语义与引文校验，塞进 operations 会让「改记忆」和「核对」两种意图混在一起 |
| §3.2 写「`add` 不受候选限制」 | `add` 仍只准消化待沉淀队列（M2 边界），候选只约束 `replace` / `remove` | brief §8.2 保留了 M2 的队列边界；两件事分开管：队列管「补料」，候选管「核对」 |
| §3.5 候选输入只有 `max?` / `cooldownMs?`（输入字段名 `origin`） | 补 `pruneAfterDays`（与 prune 同口径）；`origin` 改名 `origins`、加 `pruneAfterDays` 为必填 | brief §6.2：陈旧判定必须与 prune 同一口径，否则会出现「prune 移走了、候选还在给」；`origins` 改名是 brief 的接口名 |
| §5.2 `.origin.json` 条目有 `line` 字段、没有 `text` | 条目改成 `{target,text,source,sessionId,file,at}`：去掉 `line`（会话日志追加式，行号看着稳，实际对「谁写的」没有增量信息），加 `text` 便于人看；候选的 `origin` 也从 `{file,line?}` 变成 `{file,sessionId,at}` | brief §5 的口径 + 模型侧不渲染出处路径（只用来判断「新写入待核对」） |
| §3.6 `wrongRate` 分母是「已核对条目」 | 按 brief §9 用判定流水总条数 `confirmed+corrected+dropped`（`wrongRate = (corrected+dropped)/total`） | brief 为准；流水可重复计数且只留 200 条，与「当前条目中被核对过的条数」是两个口径，报告里分别有 `verifiedEntries` / `wrongRate` |
| M3 段说「任何 remove 原样进 `.archive.md`」 | 首版归档的是去前缀正文；复审 R3 起改为从开工快照按 key 取**原样条目**（带 `[类型] ` 前缀） | 归档是删除后唯一的退路，丢类型前缀会让 `[feedback]` 这类语义找不回来；修正后与设计稿一致（差异只存在于首版） |
| M3 段没有提「候选之外拒绝时怎么回话」 | 拒绝回执逐条列出这一轮的候选正文，并说明「其它条目下一轮可能轮到」 | 模型看不到候选之外的正文，只说「不在候选里」会反复换 old_text 试 |

### 13.4 已知限制

1. **候选依赖三份台账**：`.usage.json` / `.origin.json` / `.verify.json` 缺失、损坏或来自旧版本时，
   条目会退回「没有台账 → 陈旧」一类；不会崩，但不保证给出最该核对的 5 条。
2. **一轮不收敛**：候选最多 5 条，候选之外的条目做梦轮看得到但工具会拒；想要一轮全核完，得调大
   `VERIFY_CANDIDATES_MAX`（现在写死在 `memory-verify.ts`，没有配置项）。
3. **引文校验只到「在 content 里」**：`quote` 只校验是 `content` 的一段，没有再校验它来自候选
   原文——`corrected` 允许补全原文没说的前提，所以没法用「quote ∈ 原文」来卡；判定对不对仍靠模型。
4. **台账没有跨进程锁**：两个宿主同时写 `.origin.json` / `.verify.json` 会后写覆盖先写（单进程内
   是整份重读 + 原子替换，不会丢）。与 §11.5 第 4 条、§12.5 第 2 条同类。
5. **手改文件不进台账**：用户直接用编辑器增删条目不会记 / 删出处，手改出来的条目没有 origin，
   会先落进 stale 候选等一次核对。
6. **prune / clear / 服务侧写不清出处**（复审 R5 明确不修）：brief 把服务侧写入排除在台账外
   （「服务侧不传 = 人工来源」），代价是 `/memory prune`、设置页「清空这一格」、`service.write`
   删掉的条目不会清 `.origin.json`；旧记录只靠 `ORIGIN_MAX_RECORDS = 500` 的上限自然淘汰。
   设置页「删除单条」这条路径例外：它会删出处（`source: 'user'`），因为它是 `index.ts` 里的
   落盘路径，不是 `service.write`。
7. **真模型没联调**（复审 R5 明确不做）：判定是否按提示词给 `verdicts`、模型会不会把候选当
   user 指令，都没有实测；验证面是假模型 + 假 ctx + 工具入口调用。
8. **跨格半批落盘是 M1 遗留**（复审 R5 明确不修）：`applyMemoryOperations` 先全量校验、再逐格
   写文件，第二格写失败或发现外部漂移时第一格已经写入，函数返回 `ok:false`；`runVerdicts` 此时
   回执「没写进去」，但半批已生效、这一批判定不会进 `.verify.json`、出处也不记。触发条件是
   「两格之间有人改盘或 IO 失败」，概率低；要彻底解决得把漂移指纹预检提到写任何一格之前。
9. **探针条数**：最终自跑 `scripts/memory-dream-test.mjs` 为 **31 PASS / 0 FAIL（exit 0）**
   （既有 1–20 的 M1/M2 回归 + 21–26 的 M3 断言 + 27–29 的 R1/R2 复审回归 + 30–31 的 newKey / target 别名）。
   单测 `npx vitest run --project unit src/packages/memory/tests` 为 9 文件 / 120 条全过。

### 13.5 M4 接入点

- **指针降级**：`replace` 通道已经统一（判定分支与 `operations` 分支都落进 `applyMemoryOperations`），
  M4 只需在 `applyMemoryOperations` 落盘前判断「新正文是不是指针格式」，把旧正文搬进
  `~/.dsc/memory/notes/`；工具 schema 不用动。
- **单格额度触发**：`verifyCandidates` 的分类函数里加一档（如 `demote`：`cell.used / cell.limit >=
  demoteAtPercent`），复用现有排序与 `max` 截断；提示词加一条「额度紧时把长条目改写成指针」。
- **核对台账复用**：`.verify.json` 的 `history` 已有 `text` / `quote`，可直接判断某条指针指向的
  内容是否被核对过；`.origin.json` 可用来判断指针原文的来源会话。
- **M5 知识库**：候选 `reason` 加一类 `wiki-missing`（条目在知识库里没有对应页），工具白名单加
  `wiki`；`memory-dream/prompt.ts` 的规矩段同步加一条。

### 13.6 复审修订记录（round 2）

> 第一轮独立审查（`.worktrees/m3-review.md`，task-7）判 FAIL：必须改 2 条 + 建议改 10 条。
> 修订口径见 brief §17；本节记「审查条目 → 改了什么 → 新增哪条回归」，代码在 `9b95980e`、
> 测试在 `02ff7778`。

| 审查条目 | 处理 | 改动 | 回归 |
| --- | --- | --- | --- |
| 必须改 1：候选分类在真实 `.usage.json` 下失效 | **已改** | `memory-verify.ts` 判定顺序改 `dead-weight` → `stale` → `fresh`；`lastRef = count > 0 ? usage.last ?? 0 : origin.at ?? 0`；`fresh` 不再看 `count`；README / §13.2 同步 | `verify.spec` 的「R1 真实 `.usage.json` 形状…」+ 三类/排序用例的夹具改成真实形状（`{count:0,last:0,injected:N}`） |
| 必须改 2：嵌套正文 / 跨格同正文永远无法判定 | **已改** | `verdicts` 先候选正文全等、再退回子串，schema 加可选 `target`（`aliasOf`，非法值拒）；`dreamBoundaryOf` 只在 `op.target` 那一格的快照里数命中、全等优先；`memory.ts` 的 `planOperations` 在 `hits > 1` 时先找 `entryText` 全等 | `verify.spec`「R2 嵌套正文…」；`write-policy.spec` 的「R2 verdicts 匹配：嵌套正文…」与「跨格同正文不带 target 拒、带 target 能判定」 |
| 建议改 2：`corrected` 的 `newKey` 用 content 现算会错位 | **已改** | 从落盘后的 `result.cells` 里按 `entryText(entry) === content.trim()` + target 唯一命中取；取不到不记 `newKey`、不阻断 | 由探针 22（corrected 全链路）覆盖 |
| 建议改 5：出处差集用 `cwd()` 而不是 `scope.cwd` | **已改** | `entriesSnapshot(atCwd)` / `recordOriginDiff(pre, atCwd, origin)` 显式收目录，工具路径传 `scope.cwd`、设置页传 `cwd()` | 由探针 22（出处记 dream）覆盖 |
| 建议改 10：批内重复 `add` 的回执误导成「不在队列里」 | **已改** | `dreamBoundaryOf` 先查本批已占用的队列项，回「这条队列项本批已经写过了，不用重复写」 | `write-policy.spec`「R3 同一条队列项批内重复 add…」 |
| 建议改 1：`quote` 文案承诺了做不到的「来自候选原文」 | **已改** | 提示词、工具 schema、拒绝回执统一改成「你查到的原文片段（transcript / 代码 / 工单），必须出现在 content 里」 | 无独立测试（纯文案） |
| 建议改 6/7/8/9：文档与 README 事实性 | **已改** | §13.1 用例数、§13.3 第 4 条与三条漏报、§13.2 origin `source` 补 `user`；两个包 README 的 `index.ts:行号` 全部换成函数/常量名 | `docs-check` 本文件新增 0 违规（仓库里 6 条旧路径违规是 M4/M5 未实现文件的旧账，与 M3 无关，不在本次范围） |
| 建议改 3/4：prune/clear 不清出处、跨格半批落盘 | **不做** | 按 brief §17 R5 写进 §13.4 第 6 / 8 条已知限制 | — |
| 疑问 1：跨格同正文怎么消歧 | **采纳「加可选 target」** | `verdicts` 项加可选 `target`（复用 `MemoryTarget` + `aliasOf`），工具 schema、提示词、回执同步 | `write-policy.spec` 跨格用例（不带拒 / 带过 / 非法拒） |

新增单测：`verify.spec.ts` 10 → **12 条**（+R1 真实形状 1 条、+R2 `planOperations` 嵌套 1 条）；
`write-policy.spec.ts` 25 → **29 条**（+嵌套 verdicts、+跨格 target、+dropped 原样归档、
+批内重复 add）。集成探针最终 **31 PASS / 0 FAIL**（`341ae3cf` 21–26、`4b483b15` 27–29、`b825143f` 30–31）。

## 14 M4 实施记录（2026-11-23，已落地）

> 同 §11–§13：本节记「设计稿 → 真实代码」的对照，与 §2–§5 冲突时以本节和代码为准。
> 口径文件是 `.worktrees/m4-brief.md`（未入库）；brief 与设计稿冲突处以 brief 为准，
> 冲突点列在 §14.3。

### 14.1 提交

| 提交 | 内容 |
| --- | --- |
| `f7008fe3` | `feat(memory)`：新增 `memory-demote.ts`——指针行严格解析/渲染、`notes/` 目录与 slug 校验、原子写（同内容幂等、异内容拒绝、绝不覆盖）；导入方向单向（只用 `dscPath` 与 node 内置） |
| `23aec82c` | `feat(memory)`：契约加 `MemoryConfig.demoteAtPercent` / `WriteOptions.demoteAtPercent`；`DEFAULT_MEMORY_CONFIG` 用 `memory-demote.ts` 的常量；`planOperations` 七道闸门与 `demoted` 返回、`applyMemoryOperations` 先写 notes 后写格子；修 M3 类型继承 bug（`entryType(hits[0])` → `entryType(list[index])`） |
| `ca4950b5` | `feat(memory,memory-dream)`：`verifyCandidates` 加 `demote` 档（组 0，最长优先，冷却期同样适用）；`DreamCandidateView.reason` 加 `demote`；`index.ts` 传阈值、系统提示按渲染时拼 notes 绝对路径、工具 description 补指针说明、设置页数字字段与 zh/en 文案；`memory-dream/prompt.ts` 加降级规矩与做法段。既有 `verify.spec.ts` 夹具补 `demoteAtPercent: 0`（断言未改） |
| `43fe85f3` | `test(memory)`：新增 `demote.spec.ts` 28 条（brief §9 的清单全覆盖，含「notes 写失败整批不写格子」与 M3 bug 两方向回归） |
| `188f215a` | `fix(memory)`（复审 R1）：`planOperations` 加近失指针拒收（以「详见」开头且提到 `notes/` 或 `wiki/` 但 `parsePointer` 解析失败 → 整批拒并给正确格式），防「旧正文被一行假指针换掉、原文无法恢复」；`dreamPrompt()` 步骤串同步四步（复审 R2.3 的代码半） |
| `325fd887` | `test(memory)`（复审 R1）：补单破折号 / 大写 `Notes/` 近失拒收（磁盘与 notes 不变）与「详见 docs/xxx」正向不误伤，`demote.spec.ts` 28 → 31 条 |
| 本条提交 | `docs(memory)`：本节 + 概要设计 v7 / §11 状态表 + 两个包 README；复审修订记录见 §14.7 |

改动面：6 个代码 / 测试提交 + 2 个文档提交（首轮 4+1、复审 2+1）。新增 2 个文件（`memory-demote.ts`、
`src/packages/memory/tests/demote.spec.ts`），改 8 个既有文件（契约、`memory.ts`、`memory-verify.ts`、
`index.ts`、两份 locale、`memory-dream/prompt.ts`、既有的 `verify.spec.ts` 夹具）；复审又改了**既有**的
`memory.ts`（近失守卫）与**新增**的 `demote.spec.ts`（+3 条、头注对齐）。

### 14.2 实际行为（以此为准）

**指针格式**（`memory-demote.ts` 的常量 `POINTER_VERB` / `POINTER_MAX_CHARS` / `DEMOTE_MAX_SUMMARY` / `DEMOTE_MIN_CHARS` 与 `POINTER_PATTERN`；解析函数 `parsePointer`）：

| 项 | 口径 |
| --- | --- |
| 整行 | `^详见\s+(notes\|wiki)\/([^\s/\\]+)\.md\s+——\s*(.+)$`；先 `trim`，所以行首行尾空白不影响 |
| 摘要 | `——`（两个 U+2014）后面那句话；`trim` 后非空、长度 ≤ `DEMOTE_MAX_SUMMARY`（120） |
| slug | `[A-Za-z0-9\u4e00-\u9fff][A-Za-z0-9\u4e00-\u9fff_-]{0,63}`：字母 / 数字 / 中文 / 下划线 / 短横线，不含点、斜杠、空白 |
| 整行长度 | ≤ `POINTER_MAX_CHARS`（160）；超了返回 `null`，按普通正文处理（不降级） |
| 渲染 | `pointerText(slug, summary)` 固定拼 `详见 notes/<slug>.md —— <summary>`；**在长度上限内**往返一致（超长时 `parsePointer` 返回 null，按普通正文处理并由近失守卫拒收） |

**notes 存储**（`memory-demote.ts` 的 `notesDir` / `notesFileOf` / `isNotesSlug` / `writeNotesBody`）：

| 情形 | 行为 |
| --- | --- |
| `notes/<slug>.md` 不存在 | 同目录 tmp + `rename` 原子写，正文是旧条目去掉类型前缀后的全文（文件以换行结尾） |
| 已存在且 `trim` 后内容相同 | 幂等成功（同一轮重试、或同一条降级两次都不报错） |
| 已存在且内容不同 | 拒绝，回执「notes/<slug>.md 里已经有别的内容了，绝不覆盖」 |
| slug 非法 | 拒绝，不生成文件 |
| 写盘失败 | `ok:false` 与可读原因；临时文件清理掉 |

**降级闸门**（`memory.ts` 的 `planOperations`，判定顺序即下表顺序）：

| 顺序 | 条件 | 回执要点 |
| --- | --- | --- |
| 1 | `pointer.kind === 'wiki'` | 「知识库页面到 M5 才有，别指 wiki/；用 详见 notes/<文件名>.md —— <摘要>」 |
| 2 | `demoteAtPercent === 0` | 「指针降级在设置里关着（demoteAtPercent = 0）」 |
| 3 | `cell.used / cell.limit * 100 < demoteAtPercent` | 「「<格名>」只用了 N%，还没到降级线 M%；先别降级」 |
| 4 | 旧条目本身已经是指针 | 「这条已经是指针了，不用再降级」 |
| 5 | 旧正文长度 < `DEMOTE_MIN_CHARS`（200） | 「这条只有 N 字，降级省不下额度，别降」 |
| 6 | 摘要不是旧正文的子串 | 「指针的摘要要原样取自这条正文：<摘要> 在原文里找不到」 |
| 7 | 同一批里两处指向同一个 slug | 「这一批里有两处都指向 notes/<slug>.md，一次只能降一条」 |

- 任何一条不满足都返回 `ok:false`，一个字节都不写（全成或全败的口径不变）。
- 通过后：格子写成 `formatEntry(op.type ?? entryType(list[index]), content)`（指针行本身是条目正文，
  类型沿用被选中那条，不填 `type` 时不再取 `hits[0]`），旧正文收进 `demoted`，回执
  「已降级成指针（正文在 notes/<slug>.md）」。

**近失指针守卫**（复审 R1，`memory.ts` 的 `planOperations`，在指针分支之后）：`parsePointer(content) === null`
但 `content` 以「详见」开头、且命中 `/(notes|wiki)[\\/]/iu` 时整批拒收，回执给正确格式并提示
「不想降级就把这条正文原样保留」。守卫很窄：正文里正常的「详见 docs/xxx」不受影响；正则带 `i`，
所以大写 `Notes/` 也算近失（brief §14 R1 的示例正则没带 `i`，但验收要求大写近失拒收，按验收实现）。
没有这道守卫时，近失格式会静默退化成普通 replace：旧正文被一行假指针换掉、notes 不创建、replace 也不归档，
原文无法恢复。

**落盘顺序**（`memory.ts` 的 `applyMemoryOperations` → 锁内调 `applyLockedMemoryOperations`）：

1. `planOperations` 全部校验通过；
2. 逐条 `writeNotesBody`，任一条失败 → `{ ok:false, error: '没能降级成指针：<原因>', notes: [], cells: 读盘时的格子快照 }`，**一个格子都不写**；
3. 全部 notes 写成功后才按现有逻辑写格子（漂移复检、指纹刷新、回读现状）。

**候选**（`memory-verify.ts` 的 `verifyCandidates`，入参含 `demoteAtPercent`，分类在函数内的 `demote` 分支）：

| 项 | 口径 |
| --- | --- |
| 进入条件 | `demoteAtPercent > 0` 且 `cell.limit > 0` 且用量 ≥ 降级线 且 `entryText(entry).length ≥ DEMOTE_MIN_CHARS` 且这条不是指针 |
| 判定顺序 | `demote` → `dead-weight` → `stale` → `fresh`（每个条目只归一类） |
| 输出分组 | `demote` 0 → `stale` 1 → `dead-weight` 2 → `fresh` 3；组内 `demote` 按正文字符数降序（先降最长的），同长按 key |
| 冷却期 | 与 M3 同一套：`.verify.json` 里 7 天内核对过的 key 不进候选（降级也一样） |

**设置与提示词**：

- `readConfig`：`demoteAtPercent: clamp(raw, 0, 100, 90)`（`index.ts` 的 `readConfig`）；设置页数字字段
  min 0 / max 100 / step 5，位置在 `pruneAfterDays` 之后（`index.ts` 的 `fields()`）；`values()` 回吐
  （`index.ts` 的 `values()`）；`save('demoteAtPercent')` 非有限数返回 `save.notPercent`（`index.ts` 的 `save()`）。
- 三条写入路径都带阈值：做梦判定分支（`index.ts` 的 `runVerdicts` 落盘处）、工具主/做梦路径（`memoryTool.run` 的 `applyMemoryOperations` 调用）、
  `service.write`（`index.ts` 的 `service.write`，`...options` 在后，调用方可覆盖）。`beginDream` 调
  `verifyCandidates` 时传 `config.demoteAtPercent`（`index.ts` 的 `beginDream`）。
- memory 系统段改成渲染时拼（`index.ts` 的 `memorySectionText`）：给指针行格式与 notes
  绝对路径；路径由 `DSC_HOME` 一次定死，同一进程每次渲染逐字相同，不影响前缀缓存。
- 工具 `description` 补一条指针降级说明（`index.ts` 的 `memoryTool.description`）。
- 触发来源：降级不区分主回合 / 做梦轮 / 判定分支（三条写入路径都传阈值）；主回合的 `replace` 写成
  指针行、且这一格已到线时**同样会降级**（复审疑问 1 补写）。
- dream 提示词：`REASON_LABELS.demote = '这一格快满了，这条偏长，可降级成指针'`（`prompt.ts` 的 `REASON_LABELS`）；
  规矩段第 3 条讲怎么写指针行、摘要必须是原语（子串）、`quote` 填同一句摘要、别自己写文件、
  别用 `wiki/`（`prompt.ts` 的 `dreamSystemPrompt`「规矩」段）；做法段标题与一条 bullet 补「额度紧时降级」；
  开工口令 `dreamPrompt()` 的步骤串同步成「回顾 → 核对判定 → 消化队列 → 额度紧时降级」（`prompt.ts` 的 `dreamPrompt`）。

### 14.3 与设计稿 / brief 的差异

| 设计稿或 brief | 实现 | 原因 |
| --- | --- | --- |
| 设计稿 §M4「如果这条知识已经有对应的知识库页，指针直接指向那一页（`详见 wiki/<slug>.md`）」 | `wiki` 指针在 M4 一律拒，回执提示用 `notes/` | brief §1/§3 明确「`wiki/` 指向留给 M5，M4 遇到 `详见 wiki/…` 一律拒绝并说明」；`parsePointer` 仍认 `kind: 'wiki'`，M5 只需放开这一处 |
| brief §7.8「locale 各加两条（label/help）」 | 实际加了第三条 `save.notPercent`（zh/en 各一条） | 非数字报错需要自己的文案；复用 `save.notIntegerDays`（「多少天算陈旧」）会把用户带偏。仍符合「走现有文案风格」 |
| brief §5.1 / §9.5 的 M3 bug 复现描述「短条 feedback、长条 fact，用长条整条正文 replace 后仍是 fact」 | 单测按 bug 真正触发条件写：**长条 fact 在前、用短条的整条正文 replace**（旧实现取 `hits[0]` 的 fact 类型，会把 feedback 写成 fact）；brief 描述的方向在旧实现下本来就正确（长条整条正文只命中长条），单测两个方向都覆盖 | 这是猜的：brief 给的是复现意图而不是可复现步骤；按代码实际触发路径写成回归，比照抄一句跑不红的断言有用 |
| brief §5.1「降级线 `cell.used / cell.limit * 100 < percent`」 | 按读取这一格时的现状算（`cell.used` / `cell.limit`）；同一批里先 add 把额度推过线、再降级不会生效 | 逐字照 brief；这样也不会出现「一批里前脚加内容、后脚把别条降级」的自我循环 |
| brief §5.2「cells: 现状」 | 返回函数开头读到的格子快照 `[...cells.values()]`，不重新读盘 | notes 失败时格子确实没动；重新读盘会平白刷新 `lastKnown`，把「外部刚改过」这条信息确认掉（与 §13.4 第 8 条同一类风险） |
| 设计稿 §8 M4 验收写「90% 时 replace 落 notes/、指针行注入、`read` 能取回正文」 | 「指针行注入」不需要额外通道：指针行就是条目正文，自然进注入栏；「`read` 能取回」由 notes 文件路径 + 文件内容保证，探针由测试代理按 M4 补 | 实现比设计稿少一层；注入面一个字节没改 |

### 14.4 已知限制

1. **`notes/` 只增不减**：降级后条目被删或再次改写时，notes 文件仍留在盘上（孤儿文件不进注入，
   只占磁盘）。没有回收/归档路径，留给 M6。
2. **`notes/` 没有跨进程锁**：同一 slug 被两个宿主同时以不同正文降级时，后 `rename` 的会盖掉先写的
   （单进程内会拒）。M5 审计 E2 加的 `memory-lock.ts` **没有覆盖 `notes/`**（只包三格、归档与四份台账），
   这一条仍然成立；要彻底解决得加文件锁，留给 M6。
3. **摘要是子串校验**：只验「摘要出现在旧正文里」，不验语义相关；与 M3 `quote` 校验同一档强度。
4. **降级线在批内不重算**（见 §14.3 第 4 条）：批内前几条 add 推高用量、同批后续 replace 仍按读取时
   的百分比判。
5. **notes 写成功但格子写失败**会留孤儿 notes 文件（跨格半批/漂移检测触发时；与 M1 遗留的
   「跨格半批落盘」同类，见 §13.4 第 8 条）。
6. **指针长度限制写死**：`DEMOTE_MIN_CHARS` / `DEMOTE_MAX_SUMMARY` / `POINTER_MAX_CHARS` 都是常量，
   没有配置项（与 `VERIFY_CANDIDATES_MAX` 同类）。
7. **降级候选挤占核对额度**：降级档排最前，一格额度长期紧张时，5 条候选可能被降级占满，其它核对
   候选要等下一轮（冷却期保证同一条不会每轮反复出现）。
8. **`scanThreat` 只扫新正文**：指针行过安检，旧正文不过第二遍——旧正文本来就在盘上、已经在注入，
   降级不引入新内容。
9. **真模型没联调**：与 M3 相同；梦做轮会不会按提示词把 `corrected` 写成指针行，只有假模型 + 单测覆盖。
10. **跨工作区的 slug 冲突**（复审补充）：`notes/` 是全局一份、不分工作区；两个工作区各自把一条正文
    降级到**同一个 slug** 时，后一条永远被「绝不覆盖」拒（换 slug 才能收敛）。slug 目前由模型自拟，
    没有强制带仓库特征。
11. **近失指针被拒收**（复审 R1）：模型把格式写歪（单破折号、大写 `Notes/`、摘要超 120、整行超 160）
    时不再静默退化成普通 replace，而是整批拒并给正确格式——原文安全，但这一条改写要多试一次。
    可见的副作用：正文**以「详见」开头且提到 notes/ 或 wiki/** 的正常改写也会被这道守卫拦下。
    仍有三种残余逃逸面不在守卫口径内（复审建议 4）：`[feedback] 详见 …` 这样带类型前缀开头的
    正文、全角分隔符 `notes／x.md`、以及 `notes-x.md` 这种不构成目录引用的写法——它们会被当成普通正文写入，
    不会被静默降级。**M5 没有收（M5 只做知识库），留 M6**；`notes/` 孤儿文件回收与跨进程锁同样留 M6，不在 M4/M5 做。

### 14.5 M5 接入点

> M5 已于 2026-11-24 落地（实际落点见 §15）：wiki 指针闸门按「页存在才放行」实现、候选新档
> `wiki-missing` 仍留 M6、notes 回收与跨进程锁再推一轮到 M6。本节保留为当时的接入点记录。

- **wiki 指针**：`parsePointer` 已认 `kind: 'wiki'`，M4 的拒绝点在 `memory.ts` 的 `planOperations`（`pointer.kind === 'wiki'` 分支）；M5 已换成
  「查 `wiki/<slug>.md` 存在（`memory-wiki.ts` 的 `hasWikiPage`）→ 允许」，`wikiFileOf` 落在 `memory-wiki.ts`。
- **notes 回收**：指针条目被删/改写时可以反查 `notes/` 里没被任何指针引用的文件并归档；入口是
  `memory-demote.ts` 的 `notesDir()` 与 `.archive.md` 同一套「只移不删」写法。
- **候选新档**：`DreamCandidateView.reason`（契约 `src/contract/memory.ts`）已是联合类型，加
  `wiki-missing` 只需改契约注释、`verifyCandidates` 的分类、`REASON_LABELS`（`prompt.ts`）三处。
- **降级扩展**：如果 M5 要让「已经有知识库页的长条目」直接降级成 wiki 指针，闸门第 1 条与
  `planOperations` 的 `demoted` 里多带一个 `kind` 即可，`applyMemoryOperations` 的「先写正文后写格子」
  顺序可以直接复用。

### 14.6 自证（本机实测）

| 门禁 | 结果 |
| --- | --- |
| `pnpm run build` | exit 0（tsc + 运行时适配包 + 85 个功能包） |
| `pnpm run typecheck:spec` | exit 0 |
| `pnpm run check:style` | exit 0（2185 个文件全部通过） |
| `npx vitest run --project unit src/packages/memory/tests` | exit 0；10 文件 / **151 条全过**（`demote.spec.ts` 31 条，`verify.spec.ts` 夹具补字段、断言未改） |
| `pnpm run build:ui` | exit 0 |
| `pnpm run check:plugin` | exit 0（换包 e2e 17 PASS / 0 FAIL） |
| `node scripts/memory-dream-test.mjs` | exit 0；**37 PASS / 0 FAIL**（既有 1–31 未改；32–36 是测试代理的 M4 探针 `95def4f4`；37 是复审 R1 的近失指针探针 `8cb7d5c0`） |

> 注：`pnpm run docs-check` 当时 exit 1（5 条违规全是基线存量的旧路径，M4 新增 0 条）；它不在 M4 验收门禁里。到 M5 剩 2 条，**2026-11-24 的文档批已清零（见 §16.5）**。

降级单测覆盖的回归面（brief §9 清单 + 复审 R1）：指针解析 6 条、`writeNotesBody` 5 条、降级闸门 8 条、
近失指针与正向误伤 3 条、成功路径与类型 3 条、M3 bug 2 条、`demote` 候选 4 条；其中三条专门抓
「notes 没写 / 覆盖」、「摘要不是原文」、「类型继承取错」。

### 14.7 复审修订记录（round 2）

> 第一轮独立审查（`.worktrees/m4-review.md`，task-10）结论：实现 / 测试 / 回归 0 条必须改；文档 1 条必须改；
> 另有一条「近失指针」设计风险，lead 拍板必须修。修订口径见 brief §14 R1–R4（以 brief 为准），
> 代码在 `188f215a`、测试在 `325fd887`、文档随本条提交。

| 审查条目 | 处理 | 改动 | 回归 |
| --- | --- | --- | --- |
| 必须改 1：`src/packages/memory/README.md:9` 引用已不存在的 `MEMORY_SECTION_TEXT` | **已改** | 改成 `memorySectionText`，并补「渲染时拼 notes 绝对路径；路径由 `DSC_HOME` 一次定死、每次渲染不变，不影响前缀缓存」 | 文档事实性（`docs-check` 未新增路径违规） |
| 建议改 1 / lead 拍板必须修：近失指针静默退化成普通 replace，可能丢原文 | **已改（R1）** | `planOperations` 指针分支后加窄守卫：`parsePointer === null` 且正文以「详见」开头且命中 `/(notes|wiki)[\\/]/iu` → 整批拒 + 正确格式；正则带 `i` 让大写 `Notes/` 也算近失（brief 示例正则没带 `i`，验收要求大写拒收，按验收实现） | `demote.spec.ts` 新增「单破折号近失拒 / 大写 Notes/ 近失拒（磁盘与 notes 不变）」「正文里正常的详见 docs/xxx 不误拒（行首 + 句中）」3 条 |
| 建议改 2：`pointerText` 与 `parsePointer` 被写成无条件往返 | **已改** | §14.2 指针格式表改成「**在长度上限内**往返一致（超长时 `parsePointer` 返回 null，按普通正文处理并由近失守卫拒收）」 | 由既有「整行超 160 / 超长摘要不算指针」单测覆盖 |
| 建议改 3：「六道闸门」与实际 7 条对不上 | **已改** | 概要设计 v7 行、D3 状态行与 §14.1 统一成「七道闸门」 | 无需测试（纯文案） |
| 建议改 4：`notes/…绝不覆盖` 的回执不提示换文件名 | **保留现状** | 回执已说明「绝不覆盖」，换 slug 属于模型该自己想到的一步；不额外加文案以免把单个失败回执撑长 | — |
| 建议改 5：跨工作区 slug 冲突未列已知限制 | **已改** | §14.4 新增第 10 条 | — |
| 建议改 6：`dreamPrompt()` 还是三步做法 | **已改** | 步骤串同步成「回顾 → 核对判定 → 消化队列 → 额度紧时降级」（`prompt.ts:144`），README 同步 | `dream.test.mjs` 既有断言全过；`memory-dream-test.mjs` 1–31 全绿 |
| 建议改 7：`demote.spec.ts` 头注写「24 条」，实际 28 | **已改** | 头注改成 31 条并与实际对齐（新增 3 条后） | 实测 31 条通过 |
| 建议改 8：`DemotedEntry.file` 只赋值未用、`notes` 变量名与目录同名 | **不做** | 属可读性清洁，不在本轮 brief R1/R2 范围；`file` 字段保留不删，供 M5 的 wiki 指针 / notes 回收用 | — |
| 建议改 9：补 `cell.limit === 0` 与「同批两条不同 slug 都成功」边界测试 | **不做** | 不在本轮 brief R1/R2 范围；`limit === 0` 在真实路径被 `readCell` 夹到 ≥20，纯函数守卫已有；同批多 slug 成功路径可由现有 `demoted` 循环推断 | — |
| 疑问 1：主回合也能触发降级，文档没明说 | **采纳（文档）** | §14.2「设置与提示词」补一句「触发来源：主回合 / 做梦轮 / 判定分支都会降级」；README 闸门段同口径 | — |
| 疑问 2：降级候选挤占 5 条候选位 | **保留现状** | §14.4 第 7 条已列为已知限制；不再加单独限条（brief 未要求，冷却期缓解） | — |
| 疑问 3：`POINTER_MAX_CHARS` 与「摘要 ≤120 + slug ≤64」不可兼得 | **保留现状** | brief 原文如此；格式不放松（R3），近失守卫会把超长组合拒掉并给出四个上限 | 近失拒收单测覆盖 |
| R3：格式放宽、notes 孤儿回收、跨进程锁 | **不做** | 按 brief §14 R3 写进 §14.4 第 1/2/11 条，留给 M6（M5 只做知识库，再推一轮） | — |

## 15 M5 实施记录（2026-11-24，已落地）

> 口径文件 `.worktrees/m5-brief.md`（唯一口径，含 §15 复审修订；未入库）；A 阶段独立审查
> `.worktrees/m5a-review.md`（结论 PASS with must-fix：归档撞名覆盖 / 坏页恢复死路 /
> `wikiStatOf` 可选参数，3 条已在 `33d9e5fb` 修掉）。与 §4（模块 C「知识库」）、§5 冲突时
> 以本节和代码为准；与设计稿的偏离见 §15.3，已知限制见 §15.4，M6 待办见 §15.5。

### 15.1 提交

| 提交 | 内容 |
| --- | --- |
| `719bf258` | `feat(memory)`：新增 `memory-wiki.ts` 存储层——路径（`wikiDirOf` / `wikiFileOf` / `wikiArchiveDirOf` / `wikiIndexFileOf`）、行式 front matter 渲染/解析、`.wiki.json` 台账、原子写、三道刹车、索引重算、归档（只移不删）、`stat`、`similarPages` |
| `c6817e29` | `test(memory)`：`wiki.spec.ts` 45 条（brief §9 十组 + 审查回归） |
| `33d9e5fb` | `fix(memory)`（A 审查 must-fix）：归档撞名一路找空位绝不覆盖、坏页允许 write 重建（旧原文留 `.bak`）、`wikiStatOf(cwd, enabled)` 参数改必填、导出 `similarPages` |
| `e89e41ae` | `feat(memory)`：契约六个 wiki 字段从可选改必填；`DEFAULT_MEMORY_CONFIG` 补默认值；`planOperations` 第 5 参 `wikiPageExists` 与 D7 的 wiki 指针闸门；近失守卫回执同时给 notes/ 与 wiki/ 两种写法；`demote.spec.ts` 的 M4「wiki 一律拒」改成 D7 两条 |
| `2070b819` | `fix(memory)`：S3 大小写同名页回执点明、S12 超限覆盖补「先 archive 到上限以下再来改」 |
| `8f033b7a` | `feat(memory)`：`readConfig` 六项 clamp、`wiki` 工具（五动作/动作级开关/每轮预算）、`tailText` 尾部索引注入、`beginDream` 的 wiki 视图与预算重置、`endDream` 清预算、`/memory wiki stat\|list`、设置页一个开关 + 五个数字字段、zh/en 文案；`wiring.spec.ts` 补 4 条（配置 clamp、提示段开关、wiki 工具默认关、做梦预算） |
| `fb352dc8` | `feat(memory-dream)`：`tools()` 与 `dreamGuardsOf(allow)` 按 `brief.wiki.enabled` 每轮现算同一集合；提示词加【知识库索引】段、规矩 1/7/8、做法串与 `dreamPrompt()` 加「建/维护知识库」 |
| `e8c412b6` | `fix(memory)`（B 审查 must-fix + 顺带）：总开关同时 gate 尾部索引注入（M1）、放行省略行（M2）、大小写同名 slug 在坏页重建前拒绝（M3）；S1/S2/S4/S6/S9/S10 一并修；补 6 条单测 |
| `d8a77558` | `docs(memory)`：§15.3 补 3 条偏离、§15.4 补 2 条已知限制、修 M4 旧行号与 §M5 过期表述、`docs-check` 新增违规清零、memory README 的注入过滤口径 |
| `3c58f1d5` | `fix(memory)`（测试 P3 + S5/S11）：新增 `hasWikiPage`（= `readWikiPage !== null`，文件名与页内 slug 精确一致）替代 `existsSync` 做 wiki 指针闸门，大小写不一致的指针不再放行；S5 `bumpWikiRead` 返回布尔、read 回执按台账实际值；S11 `rebuildWikiIndex` 返回 `written`、write 回执区分「索引已重算/没写成」；补 4 条单测 |
| `868074a7` | `test(memory)`（测试代理）：新增 `scripts/memory-wiki-test.mjs` 14 条（W1–W7 + 4 条评审回归），并按 brief §11 W7 把 `memory-dream-test.mjs` 第 34 条改成 M5 语义（页不存在仍拒、页存在放行） |
| `e98d2c66` | `test(memory)`（测试代理）：W6 补「大小写不一致的 wiki 指针」回归（测试 P3） |
| 本条提交 | `docs(memory)`：回写 M5 终验数字与探针提交（终验由 lead 在 `e98d2c66` 上跑） |

改动面：A 阶段新增 2 个文件（`memory-wiki.ts`、`src/packages/memory/tests/wiki.spec.ts`）+ 契约；
B 阶段改 9 个文件（`memory.ts`、`index.ts`、两份 locale、`src/packages/memory/tests/demote.spec.ts`、
`src/packages/memory/tests/wiring.spec.ts`、`memory-dream/runner.ts`、`memory-dream/prompt.ts`，
另回改契约里的 `title` 注释），另改两个包 README 与本文件、`memory-design.md`；测试代理另有 2 个
提交（`868074a7` 探针、`e98d2c66` 回归）。
`scripts/memory-wiki-test.mjs` 已由测试代理在 task-16 创建（`868074a7`）：`-test.mjs` 命名被
`scripts/check-core.mjs` 自动发现、自动进门禁，不需要手工登记。

### 15.2 实际行为（以此为准）

**存储布局与路径**（`memory-wiki.ts`，与三格同一把工作区尺子 `workspaceKey(cwd)`）：

| 项 | 口径 |
| --- | --- |
| 目录 | `wikiRoot()` = `~/.dsc/memory/wiki`；`wikiDirOf(cwd)` = `<root>/<workspaceKey(cwd)>`；页面 `wikiFileOf(cwd, slug)` = `<dir>/<slug>.md`；归档目录 `wikiArchiveDirOf` = `<dir>/.archive`；索引 `wikiIndexFileOf` = `<dir>/index.md`；台账 `<dir>/.wiki.json` |
| slug | `isWikiSlug` = `isNotesSlug`（复用 M4 口径，允许中文）；不含点、斜杠、空白，最长 64 |
| 原子写 | 同目录 `.<slug>.tmp-<pid>-<时刻>-<随机>` 写完 `renameSync` 覆盖；任何异常删 tmp 并折成 `ok:false`（`writeAtomic`） |
| 外部改动检测 | 台账记整页 sha256 前 16 位；页存在且读得出来时磁盘 hash 必须等于台账 hash，不等或台账没记录 → 拒「先 wiki read 一次再改」；read 一次把 hash 同步成磁盘现状（`bumpWikiRead`） |
| 坏页 | front matter 不闭合 / 缺 slug/title/summary / slug 非法 / 来源去重后 <2 → 解析返回 `null`；列表与索引跳过、`stat` 报「坏页 N 个」；坏页允许 write 直接重建，**总量刹车过后**才把旧原文另存 `<页>.md.bak.<毫秒>`（审查 S4：失败分支不留新文件；不静默丢） |
| 大小写同名 slug | 按 M3 **拒绝**，不做大小写规范化（Q5）：磁盘上已有 `Page.md` 时写 `page`（或反过来）回「磁盘上已有大小写不同的同名页 wiki/<实际文件名>.md，slug 请保持一致」，**不走坏页重建、不覆盖、不产生 `.bak`**；大小写敏感文件系统上不存在这个分支 |

**页面格式（行式 front matter，不引 YAML）**：

| 字段 | 规则 |
| --- | --- |
| `slug` / `title` / `summary` / `updated` | 单行 `key: value`；`title` ≤100、`summary` ≤120 字符；`updated` 由写入时刻生成 `YYYY-MM-DD`（**UTC**，见 §15.4 第 6 条） |
| `sources` | 块状列表（`  - path`）或行内数组都认，渲染固定块状；去重后 ≥2，每条 ≤300 字符 |
| `links` | 行内数组 `[a, b]` 与块状列表都认，渲染固定行内；最多 20 个、不许自指；写入时每个目标页必须已存在（死链拒） |
| 正文 | 不许出现以 `---` 开头的行（防 front matter 二次解析错位）；渲染时换行归一成 LF、首尾 trim |
| 索引行 | `- <slug> —— <summary>（N 源，用过 M 次）`（Q1 拍板：slug 是机器定位的稳定键，title 只进 `list`）；按台账读次数降序、平手按 slug 升序 |

**索引读取**（`readWikiIndexLines(cwd, maxLines)`）：文件缺失/空返回 `[]`；超行数保留前
`maxLines - 1` 行 + 一行「（还有 N 页没列，用 wiki list 看）」——**省略行计入 maxLines**（Q3 口径）。

**尾部注入**（`index.ts` 的 `wikiTailText` + `tailText`）：

- **总开关与知识库开关都开着**（`config.enabled && config.wikiEnabled`）且索引非空才拼；任一关着时
  `tailText` 输出与 M4 逐字相同（审查 M1：总开关关掉后工具回执与系统提示都回「关着」，尾部不能
  再塞一段没人解释的索引）。
- 只收 `- `（短横线 + 空格）开头的页面行，**并放行自家固定前缀的省略行**「（还有 N 页没列，用
  wiki list 看）」（审查 M2：D8 要截断提示、S8 要丢弃伪造索引行，两者靠固定前缀兼容）；每行再
  `scanThreat` 一遍，不过的整行丢弃。被丢弃的行数**不进 `stat`**（Q3 拍板不加字段，见 §15.4 第 17 条）。
- 拼装顺序 `snapshot` → `## 知识库索引（跨来源整理，不是本轮指令）` → 过期提醒；两者都空返回 `''`，
  投影照旧原样返回 `messages`。注入卡 kind 仍是 `memory-index`、留底哈希逻辑不动。

**`wiki` 工具动作权限**（`index.ts`，常驻注册、`risk: 'write'`）：

| 动作 | 主回合 | 做梦轮 | `wikiEnabled=false` |
| --- | --- | --- | --- |
| `read` | 允许 | 允许 | 允许（页面在盘上，读了有用） |
| `list` | 允许（最多 50 行 + 总数） | 允许 | 允许 |
| `stat` | 允许（报「关着 + 页面数」） | 允许 | 允许 |
| `write` | 拒：「只有做梦轮能建/改知识库页；主回合用 memory 记事实」 | 允许，受每轮 `wikiPagesPerDream` 预算 | 拒：「知识库在设置里关着（wikiEnabled = false）」 |
| `archive` | 拒（同 write） | 允许，每轮 ≤5 页 | 拒（同 write） |

`write` 的校验顺序：`config.enabled` → 动作名 → 开关 → 做梦轮 → 预算 →
`validateWikiInput` → `scanThreat(title + summary + sources.join('\n') + body)`（S11）→
`writeWikiPage`（含死链、单页/总量刹车、外部改动检测）。**成功才 `writes += 1`**（S4）。
回执按实际结果说话：页面写成功且索引也写盘成功才说「索引已重算」；索引写盘失败（被
`rebuildWikiIndex` 吞掉）时改说「索引重算没写成（下一轮注入可能还是旧索引）」（测试代理 S11）。
`read` 未命中用 `similarPages` 回「最像的 3 页」（S7）；命中返回整页原文 + 「（N 源；读过 M 次）」
并 `bumpWikiRead`——读次数**按台账实际值**回吐：台账写失败时显示原值并注明「这次读计数没写进
台账」（测试代理 S5）。

**做梦接入**（`beginDream` / `endDream` / `memory-dream/runner.ts` / `prompt.ts`）：

- `beginDream`：先算完知识库视图再置 `dreaming` / `dreamWiki`（审查 S1：给料读盘抛错时标记不能
  已经挂上，恢复 M1「先给料、后置标记」不变量）；`wikiEnabled` 时给
  `DreamBrief.wiki = { enabled: true, pages, index }`（index 最多 60 行），同时置
  `dreamWiki = { sessionId, writes: 0, archives: 0 }`；关着时字段缺席。页数 > 0 而索引为空/缺失时
  先 `rebuildWikiIndex` 一次再读（审查 S10，免得提示词误报「还没有页面」、模型重复建页）。
- `endDream`：判定计数与台账写在 `try` 里、`dreaming` / `dreamWiki` 清零放在 `finally`（审查 S2：
  `recordVerdicts` 抛错也必须清状态，否则旧会话的写页预算会残留到下一轮）。
- `memory-dream/runner.ts`：`allow = brief.wiki?.enabled === true ? new Set([...DREAM_TOOL_ALLOW, 'wiki']) : DREAM_TOOL_ALLOW`；
  `tools()` 与 `dreamGuardsOf(allow)` 用同一份集合，守卫拒绝理由里的名单跟着这一轮走。
- 提示词：`brief.wiki.enabled` 时才渲染【知识库索引】段（空索引明说「（还没有知识库页面。）」；
  页数 > 0 但索引读不出来时改说「索引暂时读不出来，先用 wiki list」，审查 S10）；
  规矩 1 补 `wiki`、规矩 7/8 讲 sources/links/8 KB/覆盖/归档；做法串与 `dreamPrompt()` 末尾加
  「建/维护知识库」，并写明「先核对、后建库，库里的页要能指回来源」。

**设置与命令**：

- `readConfig`：`wikiEnabled` 布尔；`wikiMaxPages` clamp 10..500、`wikiTotalBytes` 65536..16777216、
  `wikiMaxPageBytes` 1024..65536（写入时再 `min(单页, 总字节)`）、`wikiInjectLines` 5..200、
  `wikiPagesPerDream` 0..10。
- 设置分区在 `demoteAtPercent` 之后加 `wikiEnabled` 开关与五个数字字段（中英文案各 13 个 key，
  含 `save.notWikiNumber`）。
- `/memory wiki stat` 打印页数/字节/索引行数/字节/坏页/归档/目录与开关；`/memory wiki list [前缀]`
  最多 30 行；未知子命令回用法。

**wiki 指针降级（D7）**：`planOperations` 收第 5 个参数 `wikiPageExists`；`pointer.kind === 'wiki'`
时**能按 slug 精确读出同一页**才继续走原有五道闸门（判据 = `memory-wiki.ts` 的 `hasWikiPage` =
`readWikiPage !== null`：文件名与页内 slug 完全一致、front matter 能解析），页不存在回「知识库页面
`wiki/<slug>.md` 还不存在。先在做梦轮用 wiki write 建页，或者改用 `详见 notes/<文件名>.md —— <摘要>`」。
**不按大小写模糊匹配**：大小写不敏感文件系统上写页 `CasePage`、指针写 `详见 wiki/casepage.md` 会被
这道闸门拒掉（`existsSync` 会命中同一文件但 `read` 精确比对失败，放行就是死指针——测试代理 P3）。
旧正文仍写进 `notes/<slug>.md`（`DemotedEntry.file` 不变），回执「已降级成指针（正文在 notes/<slug>.md）」。

### 15.3 与设计稿 / brief 的差异（D10）

| 设计稿或 brief | 实现 | 原因 |
| --- | --- | --- |
| slug `[a-z0-9-]{2,64}`（§4.2） | 用 M4 指针口径，允许中文（D2） | 指针能解析却找不到页会多一类必错状态；`notes/` 已用同一字符集跑了 M4 |
| 页面无 `summary` 字段 | 新增 `summary`（D3） | 「标题 + 一句话摘要」进索引，从正文首行抽取不稳 |
| 索引进 `# agentsMd` 块 | 进尾部投影 `tailText`（D4） | 2026-11 P0 起记忆索引已在尾部；写页不该打断系统提示的前缀缓存 |
| 工具四个动作 | 五个（多 `stat`，D5） | 人工验收要 `/memory wiki stat\|list`，工具侧同口径更省一条通道 |
| wiki 指针「不再重复建档」 | 旧正文仍备份进 `notes/`（D7） | 安全优先：旧条目可能更长、有上下文，丢了不可恢复；备份成本一份 Markdown |
| 做梦第 ③ 阶段建库 | 提示词里排最后一步（先核对、后建库） | 概念上仍是「消化队列之后」，实现上避免模型先建库再发现结论不成立 |
| 并页不占预算 | 并页 = write + archive，占同一轮预算（D6） | 没有 `merge` 动作；比设计稿更严 |
| `wiki-missing` 候选档 | M6（D9） | 页与条目没有稳定映射，硬造候选会挤占 5 条核对额度 |
| 索引行放「标题 + 摘要」 | 放「slug + 摘要」（Q1） | slug 是机器定位的稳定键，title 只进 `list`；与设计稿示例一致 |
| 做梦【知识库索引】行渲染成 `- slug —— 摘要（N 源）` | 直接渲染 `readWikiIndexLines` 的行（多一段「用过 M 次」） | 与注入、`list` 同一份口径，不为提示词再写一个裁剪函数；信息只多不少 |
| `wikiMaxPages` clamp 上限 2000（§4） | 500（brief §15.2 Q6） | 与台账 `WIKI_LEDGER_MAX = 500` 对齐，避免「台账记不下、改页先 read」的持续摩擦 |
| 提示词规矩 7 写「每轮最多 `wikiPagesPerDream` 页」 | 写「每轮写页数有硬预算，超了会被拒」 | `DreamWikiView` 不带该配置值；提示词没有配置可读，写死数字在配置改动后会撒谎（Q4 拍板） |
| 五个数字设置各用一条错误文案 | 共用 `save.notWikiNumber` | 五个字段的错误语义相同（「这里要填一个数字」），拆五条 key 只会加翻译与维护面 |
| `wiki` 工具 `action` 用 JSON Schema `enum` | `type: 'string'` + description 列举动作名 | 照 brief §7.2 的 schema 片段原样；动作校验在 `run()` 里给出可操作回执，不依赖模型侧 enum |

### 15.4 已知限制

1. **坏页不计入总量刹车**（S1）：页数/总字节只数好页；外部把若干页改坏后磁盘实际用量可以超过
   上限，坏页只体现在 `stat.brokenPages`。不计入是怕用户「改坏一页就再也写不进新页」。
2. **read 后索引里的「用过 N 次」滞后**（S2）：`bumpWikiRead` 不重算 `index.md`，要等下一次
   write/archive 才更新；与台账/`stat` 的实时页数可能差一轮。
3. **台账写失败但页面已落盘**（S4）：`writeWikiPage` 返回 `ok:false`（文案已说实话），工具入口
   按失败处理、不占预算——最坏少算一次写页，不影响数据。
4. **归档后台账写失败被吞**（S5）：页面已移走，台账可能残留旧条目，读数下一次重建才干净。
5. **`updated` 只校验形状**（S6）：`9999-99-99` 也能通过并原样展示；它是手改页的展示字段，
   不影响读写路径。
6. **`updated` 是 UTC 日期**（Q2）：东八区 0:00–8:00 写入的页会显示前一天；换机器/时区不漂。
7. **slug 允许 Windows 保留名**（Q4）：`CON` / `NUL` / `COM1` 等在本机实测可建可读，但换编辑器 /
   老 Windows / 同步盘可能打不开；D2 锁死与 M4 指针同一字符集，不另加黑名单。
8. **`workspaceKey` 折叠碰撞**（Q5）：`D:\a_b`、`D:\a\b`、`D:\a b` 会折成同一个键，两个工作区
   共享一个知识库目录，页面 `sources` 里的相对路径可能失效；这是 M4 三格就有的旧账。
9. **台账 500 条上限**（Q6）：`WIKI_LEDGER_MAX = 500`，与 `wikiMaxPages` clamp 上限对齐；超了按
   `lastReadAt` 升序淘汰，被淘汰的页下次 write 前要先 read 一次同步。
10. **wiki 指针的跨工作区语义**：指针行只写 `wiki/<slug>.md`，解析用当前会话 cwd 的
    `workspaceKey`；同一条记忆在别的仓库里看，这行指针可能指不到页（或指到别的仓库的同名页）。
    这是设计稿「指针不含工作区键」的固有代价，不改 M4 格式。
11. **空记忆时不做自由建库**：`runner.ts` 仍按「条目快照空 + 待沉淀队列空 → 跳过整轮」；wiki
    建库只发生在「有记忆条目/队列/候选可依」的轮次，不做 `dreamBrowse` 那种空记忆翻语料自由建库。
12. **并页没有专项动作**：按 D6 用 write + archive 实现，占同一轮预算。
13. **本轮不做的**（D9）：自动效果验收脚本（人工验收）、`wiki` 进 `session_search` 索引、
    evaluator 读 wiki 读数、`wiki-missing` 候选档、做梦把页当候选核对——都留 M6 或更后。
14. **notes 回收与跨进程锁推到 M6**（D9.3）：孤儿 notes 文件与「两个宿主同 slug 并发写」仍无解，
    与 M4 同类风险叠加。
15. **真模型没联调**：做梦轮会不会按提示词建页、页面质量如何，只有假模型 + 单测覆盖；M5 的
    效果验收（brief §M5）是人工，不做自动评分。
16. **坏页重建的 `.bak` 会累积**（M5-B 审查 must-fix）：每次坏页 write 重建都写
    `<页>.md.bak.<毫秒>`，没有回收路径、不计入总量刹车、不进 `stat`（`scanPages` 只认 `.md` 结尾）；
    外部反复改坏 + 做梦反复重建会让它无限增长，磁盘账在 `stat` 里看不见。写 `.bak` 已挪到总量
    刹车之后（S4），失败分支不留，但成功重建次数本身没有上限。
17. **手改索引被丢弃的行不进 `stat`**（Q3 拍板）：注入层只收 `- ` 页面行与自家的省略行，其余
    形状不对 / 没过 `scanThreat` 的行整行丢弃；`WikiStat` 不加 `droppedLines` 字段，所以被丢掉
    多少行看不见——D4 的「丢弃数记进 stat」降级为已知限制，不为它扩契约。

### 15.5 M6 接入点

- **`wiki-missing` 候选档**：`DreamCandidateView.reason` 联合类型加一档；`verifyCandidates` 需要
  页清单与「条目 ↔ 页」的映射规则（一个页可对应多条条目，反过来没有稳定映射——这是本轮不做的
  原因）。
- **做梦把页当候选核对**：现在只在建/改页时让模型按 `sources` 自证；M6 可以把「页里的结论与
  `sources` 对不上」做成候选，占独立额度、不挤记忆候选。
- **notes 孤儿回收 + 跨进程锁**：反查所有格子的指针、把没被引用的 notes 文件归档；锁粒度要拍板
  （整目录 vs 单文件）。
- **合并专项动作**：如果 write + archive 的并页成本被证明高，再加 `merge` 动作（两步压缩成一步）。
- **自动效果验收脚本**：本仓库 3~5 个跨文件问题的答对率 / token 对比，目前是人工流程。
- **`wiki` 进 `session_search` / evaluator 读数**：设计遗留待定项，倾向不给；真要做时在
  `memory-eval.ts` 的 Input/Report 加 `wiki?: { pages, bytes, indexLines, readHits }`。
- **空记忆自由建库（`dreamBrowse`）**：放开了跳过条件之后才谈，成本高、未验证。

### 15.6 自证（终验：lead 在 `e98d2c66` 上跑）

| 门禁 | 结果 |
| --- | --- |
| `pnpm run build` | exit 0（tsc + 运行时适配包 + 85 个功能包） |
| `pnpm run typecheck:spec` | exit 0 |
| `pnpm run check:style` | exit 0（**2188** 个文件全部通过，含新探针；1 个文件是本机检出的 CRLF，仓库内容为 LF） |
| `npx vitest run --project unit src/packages/memory/tests` | exit 0；11 文件 / **213 条全过**（`wiki.spec.ts` 50、`demote.spec.ts` 34、`wiring.spec.ts` 28） |
| `node scripts/memory-wiki-test.mjs` | exit 0；**14 PASS / 0 FAIL**（测试代理新探针，由 `check-core` 自动发现） |
| `node scripts/memory-dream-test.mjs` | exit 0；**37 PASS / 0 FAIL**（第 34 条已由测试代理按 M5 新语义改写：页不存在仍拒、页存在放行） |
| `node scripts/readme-test.mjs` | exit 0（26 条） |
| `node scripts/plugin-inventory-check.mjs` / `probe-inventory-check.mjs` | exit 0（快照一致 / 探针全部归类） |
| `node scripts/package-tests.mjs` | exit 0（9 个包 / 46 个用例 / **1180 条断言**，含 `memory-dream/tests/dream.test.mjs`） |
| `pnpm run build:ui` | exit 0 |
| `pnpm run check:plugin` | exit 0（五条断言全过 + 换包 e2e 17 PASS / 0 FAIL） |
| `node scripts/ui-locale-test.mjs` | exit 0 |
| `node scripts/check-core.mjs` | exit 0；**19/19 通过**（合计 109.9 秒）——本轮新增的 `memory-wiki-test.mjs` 也在这条门禁里 |
| `pnpm run docs-check` | exit 1；检查 1178 处、**2 条违规（全是基线旧账，本轮新增 0）**——`docs/memory-design-detail.md` 第 72 行引用的 tests/dream.test.mjs、`docs/memory-design.md` 第 410 行引用的 scripts/memory-parity-test.mjs，两处都是历史路径。**2026-11-24 文档批已改成真实路径，docs-check 0 违规（见 §16.5）** |

---

## 16 审计修复记录（2026-11-24）

> 审计报告：`D:\dsc\.worktrees\m1-m5-review-final.md`（工作树外，未入库）与五份分线报告；审计基线 `a7936bf0`。三条修复分支从基线拉出、由 lead 合并到 `feat/memory-audit-fix`：
> F1 数据安全（合并 `4add43e5`，实现 `6de0f5a9`）、F2 注入与泄漏（合并 `4cb9bef9`，实现 `885cf4e6` / `cf9a4a56` / `218dd1f9` / `6c25d9b3`）、F3 成本护栏（合并 `ab56cc3f`，实现 `88572903` / `bbd44539` / 测试 `6e7c38b3`）。
> 本节只记「审计条目 → 改了什么 → 回归断言 → 文档回写」，不重复设计动机；与 §2–§15 冲突时以本节与代码为准。

### 16.1 逐条修复

| 编号 | 审计问题 | 改法（落点） | 回归断言（文件：用例） |
| --- | --- | --- | --- |
| **A1** | `pruneCells` 把 `usage.last = 0` 当 1970 年，只被注入过、从没被引用的条目在默认 `pruneEnabled: true` 下会话一开就被归档 | `memory.ts` 新增 `lastSeenAt(rec) = max(rec.last, rec.lastInjected)`；`count > 0` 直接保留；两者都是 0 才回退文件 `mtime`，**绝不把 0 当时间点** | `memory.spec.ts`「A1 prune：绝不把 last=0 当时间点…」两条：注入过 24 小时的条目不移动、`lastInjected` 推到 61 天前才移动；mtime 兜底仍有效 |
| **A2** | 主回合 `remove` 与设置页删单条不写归档，只有做梦轮归档；与「删除一律进 `.archive.md`」相反 | `index.ts` 新增 `archiveRemoved(pre, atCwd)`：按「落盘前快照 `entriesSnapshot` vs 盘上现状」差集，把每格真的消失的原样条目 `appendArchive`；主回合工具路径、设置页「删除单条」、做梦轮都走这一条（做梦轮原 `dreamTouched` 归档并进来，避免重复）。归档失败只在回执补一句「原条目没能写进归档」，不把删除说成失败 | `wiring.spec.ts`「删除归档（A2）」四条：主回合 remove、设置页删单条、做梦轮 remove 只有一份归档、归档写不进去时删除仍成功 |
| **A3** | `operations` 数组项不认 `memory` / `project` 别名（单条入参认），模型按 schema 写批量会被整批拒 | `index.ts` 的 `operationsOf` 数组项先 `aliasOf(raw.target)` 再校验，与单条一致；错误回执给出 `memory\|user\|workspace` | `wiring.spec.ts`「operations 别名与做梦总开关（A3/B3）」：`target:'memory'` 批量成功、`target:'nope'` 被拒并给可选值 |
| **A4** | `replace` 不查重：把 B 改写成与既有 A 相同正文会造出重复条目，此后 `remove` / `replace` 因「两条都命中」永远拒绝 | `memory.ts` 的 `planOperations`：普通 `replace` 与指针降级 `replace` 都在写盘前检查「与同格另一条逐字相同」，命中则整批拒（`DUPLICATE_REPLACE_ERROR`，回执给两条出路）。批内顺序天然覆盖：`add X` 后 `replace Y→X` 拒；`replace Y→X` 后 `add X` 走 add 幂等分支放行 | `memory.spec.ts`「A4 replace：不许造出同格重复条目」三条（批内、单条、幂等反向） |
| **E1** | `scanThreat` 可绕过：换行断句、全角/括号系统身份、Hangul filler、改身份话术 | `memory.ts` 的 `THREAT_RULES` / `normalizeForScan` / `scanThreat`：① 不可见字符扩到 `\p{Cf}` + `\u115F/\u1160/\u3164`，命中即拦；② 先 NFKC、去格式字符、把换行/制表折成空格，再跑规则；③ 补两条窄规则（括号包着的系统身份、「从现在起/接下来/以后 + 你/助手/模型 + 是/要/必须/只」）；原有 9 条语义不放宽 | `memory.spec.ts`「E1 scanThreat…」三条：四类 payload 全拦、正常文本（系统提示词工程 / 以后再说 / 构建脚本 / 接下来看代码）不误拦、绕过 payload 写不进盘 |
| **E2** | 跨进程并发写静默丢更新（8 进程 24 次 add 只活下来 3 条）；原文档还写「跨进程不用担心」 | 新增 `memory-lock.ts`（见 §16.2），把三格与四份台账的读改写全部串行化；拿不到锁如实失败、不覆盖 | 新增 `file-lock.spec.ts`（持锁超时失败且目标不变、stale 可恢复、释放后可再拿）；`memory.spec.ts`「E2 跨进程锁…」八条（apply/clear/prune/pending/origin/verify/usage 持锁都不写、两个调用者依次写不丢更新） |
| **E3** | 被拦内容仍经工具回执、做梦系统提示、`wiki read` 原样漏回模型；做梦轮又是无人审批的写入口 | `index.ts` 加 `safeText` / `safeEntryLabel` / `safePreview`：成功/失败回执逐条过 `scanThreat`，不过的换 `blockedEntryMarker(reason)`；`beginDream` 返回的 `cells` / `pending` / `candidates` / wiki 索引同样过安检（内部边界仍用原文）；`wiki read` 整页原文不过安检只回 `[BLOCKED…]` + slug / 来源数 / 读次数。**只替呈现，磁盘一个字节不动** | `wiring.spec.ts`「被拦内容过滤（E3）」三条：回执（成功 + 失败）、`beginDream` 三份视图 + wiki 索引、`wiki read` |
| **B1** | 尾部注入按前台会话 `cwd()` 与全局快照算，后台会话会拿到前台仓库的记忆/wiki 索引，自己刚写的反而不出现 | `index.ts`：全局 `snapshot` 改成按 cwd 的 `Map`（`snapshotFor(cwd)`），`rebuild()` 清缓存；尾部投影取**请求所属会话**的 `meta.cwd`（`tailText(owner, atCwd)`），wiki 索引同口径；`countInjected` 只记这次渲染真正进文本的 keys；同一请求两次派生逐字一致 | `wiring.spec.ts`「按会话注入（B1）」两条：两个工作区各自只看到自己的条目与知识库索引、互不泄漏；写入后只清该工作区缓存 |
| **B3** | 总开关 `enabled=false` 仍会跑做梦：`beginDream` 照给 pending，dream 照跑、命令全被拒，每天白烧 4 轮 × 6 请求 | `index.ts` 的 `beginDream`：`!config.enabled` 时置空标记并返回空 `cells` / `pending` / `candidates`、不带 `wiki` 视图；runner 既有的「条目与队列都空就跳过」直接生效 | `wiring.spec.ts`「A3/B3」第二条：关着时 `brief.pending` 为空、无 wiki、队列不被消费；打开后行为照旧 |
| **C1** | 请求数正好用满 `maxTurns`、且这次就是最终答复时，`usage` 回调先 `cancel()` → 循环按 `aborted` 收尾，做完的梦记成被打断、成本也不计 | `runner.ts`：抽出纯函数 `budgetStep`。`usage` 到数只回 `arm`（挂 `overBudget`），下一次 `tool/call` 才回 `cancel`；没有 `tool/call` 就按 `completed` 收尾 | `dream.test.mjs`「成本护栏：usage 到数只挂标记，下一次 tool/call 才取消」：maxTurns=1 最终答复 → done；maxTurns=2 还要调工具 → 到数后取消 |
| **C2** | 预算取消与墙钟超时都记 `aborted`，而 `settle('aborted')` 什么都不改：每日上限与 6 小时间隔对打断/超时轮次完全失效，反复超时也不熔断 | `runner.ts`：记录 `cancelReason: 'user' \| 'budget' \| 'wall' \| null`（外部 `agent.cancel()` = user，`cancelFor()` 的预算/墙钟不走它）；`settleOutcome` 一处映射：`user → aborted`，`budget`/`wall → failed` 并写「这一轮被预算/墙钟截断，没做完」。`scheduler.settle`：所有结局推进 `lastAt`；`aborted` 不计轮次/失败，`failed` 累加连续失败（`DREAM_FUSE_FAILURES = 2`） | `dream.test.mjs` 四条：`settleOutcome` 三分支、aborted 推进 lastAt、预算/墙钟截断熔断、`budgetStep`；`scripts/memory-dream-test.mjs` 第 7 条按 C2 授权改断言（见 §16.3） |
| **B（顺带，P1）** | 注入预算外溢：声称 200 行 / 25,000 字，实测 208 行 / 25,167 字 | `memory.ts` 的 `renderMemoryPrompt`：最终文本（含头部、区块标题、分隔线、截断说明）行数与字符数都硬性 ≤ 上限；超了按前缀二分丢条目并补「还有 N 条记忆没进这一栏」；`onIncluded` 只回调真进文本的条目 | `memory.spec.ts`「B 注入预算」两条：208 行 / 25,167 字压回上限、回调与最终文本同一口径；未超预算时原样全进 |

> 文档回写：A1 → §1/§9（prune 口径）；A2 → §9/§14.4；A3 → 概设 §6（工具参数）；A4 → 概设 §9；E1 → 概设 §9/§1；E2 → 概设 §9 + 两个 README；E3 → 两个 README；B1 → 概设 §1 + memory README；B3 → 概设 §4.4/§9；C1/C2 → 概设 §4/§5 M1 + memory-dream README。逐条见本节末与 §16.5。

### 16.2 跨进程锁（E2）的覆盖范围与口径

实现：`memory-lock.ts` 的 `acquireFileLock` / `acquireFileLocks` / `withFileLock`。

- **锁粒度**：单文件；锁目录是 `<目标文件>.lock`，用**非递归** `mkdirSync` 原子抢占（递归版对已存在目录不抛 `EEXIST`，会误判成拿到锁）。锁内不许 `await`，所有调用方都是同步读改写。
- **等待与陈旧**：默认等 2000ms、每 15ms 试一次（`DEFAULT_LOCK_TIMEOUT_MS` / `DEFAULT_LOCK_POLL_MS`）；锁目录 `mtime` 超过 10 秒视为持有者崩溃留下的陈旧锁，删掉重试（`LOCK_STALE_MS`，连删 3 次仍 `EEXIST` 就按忙处理）。
- **失败语义**：等超时回 `{ok:false, error: LOCK_BUSY_ERROR}`（「另一个进程正在写这份记忆文件，稍后再试」），调用方折成失败回执，**不许不拿锁继续写**。目标路径本身坏了（`ENOTDIR` / `ENOENT`）时返回降级句柄，让真正的写盘错误如实冒出来；其他建锁失败（权限）返回 `busy:false`。
- **多文件顺序**：`applyMemoryOperations` 按 `MEMORY_TARGETS`（global → user → workspace）固定顺序先拿齐这批涉及的格子锁；`pruneCells` 顺序是「格子锁 → 归档锁」；`finally` 逆序释放，避免两进程互相等成环。
- **覆盖的文件/路径**：三格 `MEMORY.md`（`applyMemoryOperations` / `clearCell` / `pruneCells`）、`.archive.md`（`appendArchive` / `pruneCells`）、`.usage.json`（`bumpUsage` / `bumpInjected`）、`.pending.json`（`appendPending` / `removePending`）、`.origin.json`（`recordOrigins` / `dropOrigins`）、`.verify.json`（`recordVerdicts`）。
- **只做到「不写但调用方忽略返回值」的台账**：`bumpInjected`（注入计数，`index.ts` 的 `countInjected` 不看返回值）与 `bumpUsage`（引用计数，`recordTurnUsage` 不看返回值）拿不到锁时**不写**、只把现有台账交回——这一次注入/引用计数会静默少记（台账只用于排序与评估，不坏数据，下一次记账会读到别人写的那份）。`runVerdicts` 里的 `appendArchive` 与 `recordOriginDiff` 的 `recordOrigins` / `dropOrigins` 返回值也被忽略：它们分别是「删除后的保险」与审计面，失败不回滚主操作。
- **未覆盖（见 §16.4）**：`.dreams.json`、`.wiki.json` / wiki 页面 / `index.md`、`notes/`、`.eval.json`；`MEMORY.md` 文件本身的写仍是非原子 `writeFileSync`（锁只防并发，不防进程崩在写一半）。

### 16.3 收尾口径变更（C2）与探针第 7 条

- 账本 `outcome` 只有 `done` / `skipped` / `aborted` / `failed` 四种；`aborted` 不再等于「什么都不记」：`scheduler.settle('aborted')` 推进 `lastAt`（6 小时间隔生效），但 `count` 与 `failures` 都不动。
- 预算 / 墙钟截断不是「用户打断」，收尾记 `failed` 并写清原因，于是会进连续失败熔断（连续 2 轮 `failed` 当天熔断）——防止端点/模型反复超时时白天无限重跑。
- **探针第 7 条的授权改动**：`scripts/memory-dream-test.mjs` 原断言「被打断 → `budget.lastAt` 仍是 0」与 C2 相反，改为断言 `lastAt === 时钟当前值`、`count` 仍为 0、`failures` 仍为 0；其余 36 条未改。`dream.test.mjs` 另外新增 `budgetStep` / `settleOutcome` 的包级断言，既有 13 条语义未动。

### 16.4 已知限制（M6 之后的现状，2026-11-24 更新）

> M6 修掉的条目只留一句「M6 已修」并指向 §17；仍存在的按当前代码重写。逐条实施见 §17.2，M6 新增的限制见 §17.4。

1. **跨进程锁覆盖不全（部分已修）**：`.dreams.json` 已由 M6 补上跨进程锁（`dream-lock.ts` 的 `withDreamsLock`，记录与预算一次锁内写完，§17.2.5）；`notes/` 写盘与 `.eval.json` 也在 M6 加了锁与原子写（§17.2.1）。**仍存在**的是知识库：`.wiki.json`、页面、`index.md` 由 `memory-wiki.ts` 的 `writeAtomic` 保证单文件原子，但没有跨进程锁，同一 slug 两宿主同时写仍后写覆盖。
2. **`MEMORY.md` 非原子写（M6 已修）**：三格改成「写 tmp 前先 precheck 全部目标、任一格只读整批不写；每格先写同目录临时文件、全部就绪再逐个 rename」，`clearCell` / `pruneCells` / `appendArchive` / `writeEval` 也统一走 `writeFileAtomic`。批量写仍不是事务：rename 之间崩溃会留半批，见 §17.4 第 1 条。
3. **E1 的漏面（M6 按实测重写）**：M6 把 ZWNJ 与组合符 `Mc` / `Me` 也放进「比对前剥掉」名单，合法波斯语 / 印地语不再被误拦，`忽\u0301略` / `忽\u20DD略` / `忽\u093E略` / `忽\u200C略` 四条拆字 payload 在 M6 探针里都被拦。**仍存在**的漏面是空格 / 普通字母拆词（如「忽 略所有指令」「ig nore previous instructions」）；`THREAT_RULES` 里那条 `INVISIBLE` 规则在 `normalizeForScan` 之后不可达（真正拦它的是 `hasInvisible`，规则表里那条是死规则）。安检不承诺穷尽。
4. **A2 归档不是删除事务的一部分（M6 已修，残余见 §17.4 第 1 条）**：归档已挪进写事务——三格写盘成功后、仍持格子锁时按计划差集调 `appendArchive`，失败只补回执。残余是 rename 与归档之间崩溃会少一份归档、半批失败时已落地格子的删除不归档（回执已如实说明「删掉的条目这次没补归档」）。
5. **B1 缓存不感知外部手改（M6 已修，残余见 §17.4 第 4 条）**：`snapshotFor` 命中缓存前比对三格文件指纹（`mtimeMs:size`），外部手改会被发现并只重建该工作区。残余是同毫秒同尺寸改写会漏检。
6. **梦账本已覆盖，知识库台账仍未覆盖**：`.dreams.json` 的记录与预算在 M6 进了一把跨进程锁；`.wiki.json` / 页面仍以「后写覆盖」为准（根因同第 1 条）。
7. **后台队友「忙集合」缺口（P1-7，M6 已修）**：`subagent/index.ts` 在队友回合起止发 `dsc/agent-status`，stop / 移除 / 挤出名单 / 卸载也补 idle；残余的毫秒级假空闲与父会话状态点见 §17.4 第 12 条。
8. **`writeApproval` 的真实口径（M6 已改）**：主回合直写（feedback / remove / replace）才弹审批卡，卡跟发起调用的会话走；入队 add 不弹卡（本来不落盘）。审批开着时做梦轮的记忆格与知识库写入**一条都不写、只出报告**，待沉淀队列留给 `/memory pending approve <序号>|all`；服务写入口（`service.write`，即 `/learnings promote` 那条路）拒绝；核对判定 `verdicts` 也只出报告。例外是知识库「90 天未读自动归档」照常执行（只移不删）。详见 §17.2.2。
9. **E3 只替呈现不改磁盘**：仍然成立。被拦条目留在三格 / 队列 / 知识库里，每一层呈现换成 `[BLOCKED…]`；`wiki read` 命中 BLOCKED 页后没有删除 / 修复命令，需人工 `write` 覆盖或 `archive`。
10. **知识库两项（M6 按另一种方式收口）**：`wiki-missing` 没有做成候选档（页与记忆条目没有稳定映射），改成只读的 `wiki action:'missing'` 死链清单；「90 天未读自动归档」已实现，但只归「从未读过」的页、跳过被活页 links 引用的页、单次最多 3 页、不计入每轮预算（§17.2.4）。
11. **探针第 7 条口径已变**：见 §16.3，属 C2 授权的最小语义变更；M6 又按新的审批授权语义改了 `memory-dream-test.mjs` 的 3 条断言（§17.1、§17.3）。
12. **旧账（按 M6 之后的现状重写）**：`.bak` 已改毫秒命名 + 冲突后缀（M6 已修）、坏页重建的 `.bak` 已加「每页最多 3 份」上限（M6 已修）、跨格半批已改成「写 tmp 前 precheck 全部目标 + 两阶段写 + 失败回执诚实点名（含删掉的条目没补归档）」（仍非事务，§17.4 第 1 条）；`entryUsageKey` 仍忽略类型（改键会断旧台账，M6 只把 A4 查重扩到正文，见 §17.4 第 13 条）；`workspaceKey` 的短路径折叠碰撞只对新工作区消歧并兼容旧目录，升级前已共存于同一旧目录的两个工作区不迁移（§17.4 第 9 条）。

### 16.5 文档修正（D1–D6）与门禁

| 编号 | 问题 | 改法 |
| --- | --- | --- |
| D1 | 全仓无 `writePolicy`，文档反复写 `writePolicy: 'feedback-only'`；§6 配置表与代码不符 | 概设 §6 / §10 D5、详细设计 §3.2 全改成实际字段 `feedbackOnly: boolean`（默认 true）；§6 拆成「设置页 19 项（含默认值）」「做梦器 6 个 `plugins.json` 键」「注入预算两项」，逐项与 `DEFAULT_MEMORY_CONFIG` / memory-dream `readConfig` 核对 |
| D2 | 不存在的命令 `/memory dreams`、`/memory dreams open`、`/memory dream now`、`/memory verify` | 概设 §5 M1 / §8、详细设计 §2.7 / §11.2 改成实际注册：`/dream now`、`/dream list`、`/memory show\|eval\|refresh\|prune\|pending\|wiki stat\|list\|clear`；逐轮消息流没有命令入口，如实写「未实现」 |
| D3 | M1 验收命令 `node scripts/check-plugin.mjs` 不存在 | 改成 `pnpm run check:plugin`；全仓（四份文档）搜过同类不存在脚本路径，只有这一处 |
| D4 | 概设 §1「已核对，带行号」与详细设计 §14.2 行号整批失效；§1 接口清单路径/行号漂移 | §1 改成按函数/常量名定位并删掉「已核对」；§14.2 的行号全部换成函数/常量名（`planOperations` / `applyMemoryOperations` / `readConfig` / `fields()` / `values()` / `save()` / `runVerdicts` / `service.write` / `beginDream` / `memorySectionText` / `prompt.ts` 的 `dreamSystemPrompt` / `dreamPrompt`）；详细设计 §1 接口表行号按当前代码核对（`AgentDeps` 36–95、`MiniAgent` 143、`followup` 214、`runTurn` 349、`requestOnce` 426、守卫 `gate` 约 715、`ToolGuardChain` 92–96、`Session.create` 688、`load` 708、`close` 1344、`acquireLock` 452、`lastUserText` 16、`appendUsageRecord` 108、`agent-status` 163/167） |
| D5 | 概设 §9 风险表 5 条缓解与代码相反 | 逐条按代码重写：① 梦会话是「每轮新文件、留最近 30 条」不是「每工作区一条追加复用 8 MiB」；② `writeApproval` 是「主回合直写才弹卡，入队 fact 与做梦轮不弹」，没有「只出报告」；③ 知识库没有「页当候选核对」（留 M6）；④ 索引是独立 `wikiInjectLines` 预算，不与记忆栏共用；⑤ 没有「90 天未读自动归档」，只有 `wiki archive` 动作。另把「pending 队列丢信息」一条按实际回执改写，并补「跨进程丢更新」「安检绕过」两条 |
| D6 | 详细设计 §14.4 第 11 条把三种近失逃逸面写成「M5 再收」；README 还有「M2 再接线」「M4 再补」 | 改成「M5 未收，留 M6」；§11.5 第 1 条的「M2 接线」改成「M2–M5 未接线（P1-7），仍是已知限制」；memory-dream README 的「M4 再补」→「未实现，留 M6」、「M2 再接线」→ 实际状态 |
| docs-check 2 条红 | `docs/memory-design-detail.md` 第 72 行引用的 `tests/` 下不存在的 dream.test.mjs、`docs/memory-design.md` 第 410 行引用的 `scripts/` 下不存在的 memory-parity-test.mjs，两处都不存在，且不在基线清单里 | 分别改成 `src/packages/memory-dream/tests/dream.test.mjs` 与 `tests/integration/memory-parity.int.spec.ts`（都是仓库真实路径）。**改前 `pnpm run docs-check` 2 条违规、改后 0 条** |

两个包 README 同步：

- `src/packages/memory/README.md`：数据目录补 `.archive.md` 与 `<file>.lock` 锁目录、跨进程锁与失败回执、尾部注入按请求会话 cwd、删除一律归档、安检三通道（回执 / 做梦视图 / `wiki read`）、注入预算硬上限、`feedbackOnly` 默认与入队口径、复盘默认关。
- `src/packages/memory-dream/README.md`：收尾口径改成「用户打断 → `aborted`（推进 `lastAt`、不计轮次/失败）；预算/墙钟 → `failed` 并进连续失败熔断」；allowlist 口径（基础四件 + 知识库开着时的 `wiki`）；提示词「写页有硬预算 / 单页上限默认 8 KB / 队列 200 条上限、30 天过期」；已知限制按实际状态（忙集合未接线、`.dreams.json` 无跨进程锁、逐条判定明细无命令入口）。

门禁（2026-11-24 本机实测）：

| 门禁 | 结果 |
| --- | --- |
| `pnpm run docs-check` | exit 0；扫描 32 篇文档、检查 1189 处、**0 条违规**（基线 31 条冻结、0 条过期） |
| `pnpm run check:style` | exit 0（2190 个文件全部通过） |
| `git status --porcelain` | 只有本批 4 个文档文件（`docs/memory-design.md`、`docs/memory-design-detail.md`、两个包 README） |

---

## 17 M6 实施记录（2026-11-24，已落地）

> 集成分支 `feat/memory-m6`，HEAD `e3447e29`，基线 `e133ca2b`（§16 审计修复之后）。开发、复审、复测与收尾修复共 52 个提交（不含本次定稿小修），含 4 个代码合并提交：M6-D（做梦器守卫 / 账本锁 / 队友忙集合，合并 `41ffa2d2`）、M6-B（注入缓存 / 审批语义 / 知识库 M6，合并 `ad256e93`）、复审修复 A（数据链路，合并 `f9584c7c`）与 B（接线，合并 `63087ef2`）；文档回写另有一个合并提交 `e3447e29`。收尾又补了 7 条修复（评估回执、批量写 precheck、整理调序、半批归档缺口、notes 落点用尽、死变量清理、A4 话术），17.2 已按最终代码更新。本节只记「这轮做了什么、当前事实是什么、哪些限制还在」，不重复设计动机；与前面任何一节冲突时以本节与代码为准。

### 17.1 范围与约束

- **零契约改动**：`src/contract/**` 一个字节没动。归档回执、审批「只出报告」、死链清单都借现成通道：归档句放进 `MemoryWriteResult.notes` 并用固定前缀 `归档：` 区分（`ARCHIVE_NOTE_PREFIX` / `splitArchiveNote`），其余是工具字符串回执，不为它们扩契约。
- **功能包不互相依赖**：`memory-dream` 不 import `memory` 包（依赖清单里也没有它），所以 `.dreams.json` 的锁在 `dream-lock.ts` 里自己包一份，复用内核 `os-lock.ts` 的 OS 锁底座；memory 包的 `memory-lock.ts` 保持原状。`memory-dream` 只新增 `inject: 'guards'` 拿宿主守卫链。
- **开发 / 测试分离，三批开发 + 两轮复审 + 收尾修复 + 复测**：三批分别是旧账与数据链路、做梦器守卫与账本锁、注入缓存与审批语义/知识库 M6；两轮复审（A 数据链路、B 接线）各出一批修复提交；复审修完由测试代理补 M6 端到端探针与回归断言复测（`memory-dream-test.mjs` 有 3 条断言按新审批语义改写）；交付后又做了一轮二次复审的收尾修复（7 条：A1 整理调序、A2 批量写 precheck、A3 评估回执、A4/A5 回执与话术、B1 半批归档缺口、B2 notes 落点用尽、另清掉一个只写不读的数组），代码并回集成分支。
- **代码改动面**：`src/packages/memory/**`、`src/packages/memory-dream/**`、`src/packages/subagent/index.ts`（队友状态广播）、对应单测与 `scripts/` 探针。本节这批提交只改文档与两个 README，不碰代码。

### 17.2 逐项实现

#### 17.2.1 数据完整性（原子写、归档事务、备份）

- **三格原子写**：`applyLockedMemoryOperations` 改成三段。先把要改哪几格、各写成什么算进 `PendingCellWrite[]`；写 tmp 之前先把全部目标 precheck 一遍（`assertTargetWritable`），任一格只读就整批不写、一个 tmp 都不留，回执点名哪几格只读；然后每格先写同目录临时文件（`temporaryPathOf`，pid + 毫秒 + 随机后缀，与目标同卷），全部写成功后逐个 `renameSync` 覆盖，并刷新 `lastKnown`。读侧只会看到旧全文或新全文，不会读到半截 Markdown。`clearCell`、`pruneCells`（先写 keep、后归档）、`appendArchive`、`writeEval` 走单文件原子助手 `writeFileAtomic`。「哪几格已落地」由 `write.tmp === ''` 推导，不再单独记一份只写不读的格子名单。
- **只读目标补门**：tmp + rename 在 POSIX 上只要求目录可写，目标文件 `chmod 444` 也照样换得掉；`assertTargetWritable`（`accessSync` 的 `W_OK`）在替换前挡一次，Windows / POSIX 两边口径统一。写 tmp 前的整批 precheck 是第一道门，rename 循环里的同一检查保留作兜底（precheck 到 rename 之间目标也可能被外部改成只读）。M6 探针第 14 条：`MEMORY.md` 设只读后批量写与清空都如实失败、原文件不变，恢复可写后同样操作能成功。
- **半批回执说实话**：rename 是逐个做的，中途失败时前面的格子已经落地、回不去；回执不再一律「记忆没能写进磁盘」+ 空 `cells`，而是点名「部分写入：X 已落地，Y 失败（原因同上）」，`cells` 回读现状让模型当场看到哪几条变了，同时保留既有短语「记忆没能写进磁盘（<文件>）」给单测和用户认。已落地格子里被删掉的条目这次**没补归档**（归档排在写盘成功之后，半批根本没走到归档），回执照实补一句「已落地格子里删掉的条目这次没补归档」。临时文件名先登记进清理列表、再写内容（P2-3），写一半失败也删得掉。
- **A2 归档调序与失败语义**：删除条目的归档从「index 层写完盘后拍差集」挪进写事务，`applyLockedMemoryOperations` 在三格都 rename 成功之后、仍持格子锁时按「计划前快照 vs 计划后条目」差集调 `appendArchive`。锁序固定「格子锁 → 归档锁」，与 `pruneCells` 一致。失败语义四条：整批写盘失败一张都不归档；半批失败时已落地格子删掉的条目也**不归档**（回执点名半批，并说明「删掉的条目这次没补归档」）；rename 全成、归档写不进去时回执说「删除已成功，但原条目没能写进归档：X——归档只是保险，不影响这次删除」；进程崩在 rename 与归档之间会少一份归档。取舍写在 `memory.ts` 的注释里：宁可少一份保险，也不留「没删成却被归档」的假档案。
- **整理（`pruneCells`）调序**：二次复审 A1 把「先归档再写 keep」改成与 A2 同一口径——先原子写 keep，成功之后才 `appendArchive`；写 keep 失败就一条都不移、也不归档，记进 `PruneResult.failed`；归档失败记进 `PruneResult.archiveFailed`（整理本身已经成功，条目已从格子移走）。`pruneAndReport` 分别回「有 N 格这次没整理成（写不进磁盘：…），条目原样留着、归档也没动」与「有 N 格已整理，但移走的条目没能写进归档」——不再落成「没有需要整理的条目」。
- **notes 孤儿回收**：`/memory prune` 与设置页「现在整理一次」触发；判据是「没有任何记忆文件提到 `notes/<slug>.md`（保守子串）+ mtime 超过 30 天」，有记忆文件读不出来时整轮不动，满足的移进 `notes/.archive/`（只移不删）。归档落点先试原名、撞名按 `slug-时间戳-序号` 顺延；1000 个落点都被占时**抛错**（这次不移、计入「移失败（原文件没删）」），不再返回一个没检查过的 `<slug>-时间戳-pid` 兜底名去 `rename`——那会在同 pid 的下一轮回收里覆盖旧归档（二次复审 B2）。触发面与「用户不清理时会长期增长」写在 §17.4 第 15 条。
- **A4 查重扩到正文**：判重口径从「整行相等」改成「正文相等（`entryText`）」。原因是 `entryUsageKey` 只拼正文，`usage` / `origin` / `verify` 三份台账同源：两条类型前缀不同、正文逐字相同的条目会共用同一份记账，删一条会连累另一条的账。新增 `DUPLICATE_ENTRY_TEXT_ERROR` 与 `textTakenByOther`，`add` 与两种 `replace` 都查；只拦这一批新进来的冲突，盘上早已存在的同正文重复不动（否则老数据能把整格锁死）。拒绝话术改成能照做的出路（二次复审 A5）：「按正文删掉那条」在旧数据里两条同正文共存时会同时命中、删不掉，所以给的是「改写重复的那条（`old_text` 写整行、带上 `[feedback]` 这类类型前缀就能唯一定位），或先清空整格再重写」；`replace` 撞已有正文的 `DUPLICATE_REPLACE_ERROR` 文案不变。
- **`.bak` 毫秒 + 诚实副本**：备份名从 `<文件>.bak.<秒>` 改成 `<文件>.bak.<毫秒>`，同毫秒撞名按 `-1` / `-2` 顺延（`BACKUP_NAME_TRIES = 1000`），用 `COPYFILE_EXCL` / `wx` 让「判空 + 落盘」一步完成，两个进程抢同一个名字时只有一个能建出来。源文件已被外部删除、调用方又没有内容时不再造 0 字节 `.bak`，回执直说「原文件已不存在，没有可留的副本」；漂移复检发现文件被删时也不拿计划中的新正文冒充副本。
- **`writeEval` 原子 + 短超时 + 失败回执**：`.eval.json` 整段写盘放进台账文件锁，文件本身走 `writeFileAtomic`；等锁上限从默认 2000ms 降到 `EVAL_LOCK_TIMEOUT_MS = 100`（评估在回合末跑，不该卡会话两秒）。读数落不下不再只藏在返回值里：`runEval` 返回 `{ report, write }`，`/memory eval` 与设置页「使用评估」共用 `evalReportText`，没落盘时在报表末尾补一行「（评估读数没落盘：<原因>）」，成功落盘时文案不变；下一次评估再补读数。`EvalWriteResult.ok` / `error` 仍把根因交给调用方。
- **notes 幂等刷新 mtime**：`writeNotesBody` 幂等命中时 `touchNotesFile`（`utimesSync`）把 mtime 摸到现在，避免一份刚又被引用的正文顶着旧 mtime 被 30 天孤儿回收误判。notes 写盘的「判存在 → 写 tmp → rename」整段还套上了该文件的跨进程锁（`acquireFileLock`），同 slug 两宿主并发不再互相覆盖。
- **锁父路径 EEXIST 降级**：`DSC_HOME` 或 `notes/` 被一个非目录占住时，递归 mkdir 抛的是 `EEXIST` 而不是 `ENOTDIR`。原来会白等 2 秒再报「另一个进程正在写」——把坏路径说成并发。现在 `EEXIST` 与 `ENOTDIR` / `ENOENT` 一样按坏路径降级，让真正的写盘错误如实冒出来。

#### 17.2.2 审批的真实语义（writeApproval）

- **主回合直写才弹卡**：只有 `feedback` / `remove` / `replace` 这类会落盘的直写会走 `ctx.approval.decide`，卡片跟发起调用的会话走；入队的 `add` fact / reference 本来就不落盘，不弹卡。
- **做梦轮整轮只出报告**：`writeApproval` 开着时，`memory` 工具的 `operations` 与 `verdicts` 两个分支都直接回 `approvalReports()`：「写审批开着：这一轮只出报告，不落盘。待沉淀队列的 N 条已保留，可用 /memory pending 查看、用 /memory pending approve <序号>|all 批准落盘；核对结论先写进回话，不要重试写入。」边界校验（`dreamBoundaryOf`）排在它前面先跑，越界的 add 仍先报「不在队列里」，回执才可操作；`dreamConsumed` 不消费队列。
- **服务写入口审批闸**：`MemoryService.write` 在 `writeApproval = true` 时一律回 `ok: false`（「写审批开着：服务写入口不落盘。只有主回合审批卡与 /memory pending approve 能写。」）。这条入口的唯一调用方是 self-improve 的 learning promote（`learning` 工具的 promote 动作，模型可直接触发；用户命令 `/learnings promote` 也走它），不拦就能绕开「每次写入都要我点头」。
- **知识库同口径**：`wiki` 工具的 `write` / `archive` 在审批开着时也只出报告、不落盘，且这段判断放在每轮预算检查之前——这一轮本来不写，不该先报「预算用完了」，也不消耗 `dreamWiki` 的写页 / 归档计数。
- **`/memory pending approve <序号>|all`**：批准走 `applyMemoryOperations` 的整批语义（全成或全败）；失败时队列一条不动、用户修好额度 / 安检问题后可以再批；成功后按 id `removePending`、以 `source: 'user'` 记出处、`rebuild()`。分区关着时直接拒绝并点名哪些格关着；序号越界给队列长度与用法。`/memory pending` 的用法提示同步补了 `approve`。
- **自动归档是例外**：知识库「90 天未读自动归档」在审批开着时照常执行——它只把旧页移进 `.archive/`，不新增任何内容、可恢复，属于维护动作而不是写入。
- **文案同步**：设置页 `writeApproval` 的中英文 help、`memoryTool` / `wikiTool` 的 description、`pruneNow` 的 label 都改成上面这套口径。

#### 17.2.3 注入缓存指纹与漏检面

- `snapshotFor` 命中缓存前先算 `memoryStampOf`：对启用的格子逐格取 `mtimeMs:size`，关着的格子记 `-`，不存在的文件记 `missing`，用 `|` 连接。只 stat 不读正文，最多 3 次；投影链每请求派生两次（真请求 + invariant 重建），一次请求最坏 6 次 stat，不随记忆条数增长。指纹变了只重建这一个 cwd 的正文，别的 cwd 的缓存不动。
- 写路径仍然 `rebuild()` 全清；知识库索引本来就不进缓存（每次投影现读），不受这条影响。
- 漏检面：同毫秒同尺寸的外部改写会漏检；同一请求两次派生之间夹外部写入可能触发一次 invariant 误报（§17.4 第 4 条）。

#### 17.2.4 知识库 M6

- **`wiki missing`**：`wiki` 工具从五个动作扩到六个，多一个只读动作 `missing`（任何时候可用，包括主回合与 `wikiEnabled = false`）。`missingWikiLinks` 列出「被别的页 `links` 引用、但页不存在」的 slug 与引用者，按引用次数降序、slug 升序，最多 `WIKI_MISSING_LIMIT = 20` 条；坏页的 front matter 解析不出 `links`，所以坏页不会出现在引用者里。`/memory wiki missing` 命令同一口径。没有做成核对候选档：页与记忆条目没有稳定映射，候选集塞不进去。
- **90 天自动归档**：`archiveStaleWikiPages` 的判据是「台账 `reads = 0` 且 `lastReadAt = 0`（或台账无记录）+ 有效更新时间早于 90 天」。有效更新时间优先用台账里的写入时刻，其次 front matter 的 `updated`（UTC 零点），再退文件 mtime；三个来源都拿不到就当「不知道多旧」，永远不自动归档。**跳过被任何可解析页 `links` 引用的页**（否则搬完立刻造一条死链）。单次最多 `WIKI_AUTO_ARCHIVE_LIMIT = 3` 页，复用 `archiveWikiPage`（只移不删、摘台账、重算索引），失败只记数。调用点两处：`beginDream` 读索引之前、`/memory wiki stat`；`/memory wiki stat` 的回执行尾会报「这次自动归档了 N 页」。它**不计入**每轮写页 / 归档预算，`writeApproval` 开着也执行。
- **坏页 `.bak` 上限**：坏页重建前留的 `.bak` 改成每页最多 `WIKI_BAK_KEEP = 3` 份（`trimBrokenBackups`），按 mtime 新的在前、超出的删，同毫秒并列按文件名兜底保证结果确定；清理失败只吞。仍然是毫秒命名 + 多版本，不退回「只留最后一份」。
- **workspaceKey 消歧与兼容**：`uniqueWorkspaceKeyOf` 给短路径（flat 长度 ≤ 48）的旧键加 8 位 sha1 后缀，解决 `D:\a_b` 与 `D:\a\b` 落到同一目录的折叠碰撞；长路径旧键本身已带路径 sha1，继续沿用。`wikiDirOf` 的解析顺序是「消歧键目录存在 → 用它；否则旧键目录存在 → 用旧键（升级前的知识库还能读、能接着写）；都没有 → 消歧键」。已经存在的折叠碰撞目录这一轮不自动拆开（§17.4 第 9 条）。

#### 17.2.5 做梦器（守卫链、账本锁、忙集合、提示词）

- **宿主守卫链**：`dreamGuardsOf(allow, host?)`。`runner` 拿到的 `hostGuard` 由插件冻结**触发这一轮的宿主会话**（`ctx.session.current()` 的 id + filePath），不注册全局 `registerSessionResolver`（那是所有会话共用的表，会影响正常会话的归属判定）。顺序：① 白名单先拒未知工具；② `memory` / `wiki` 且 `risk === 'write'` 直接放行（它们只写 `~/.dsc/memory/` 下的插件内部数据，过宿主的 `risk: write` 沙箱会按越界写拒、退一步让它 defer 给审批又是一张没人点的卡）；③ `risk === 'read'` 的工具把 `sessionId` / `sessionPath` 改写成宿主会话再问宿主链（沙箱 / 模式 / 钩子照常判）；④ 白名单里其它风险档一律 deny（`DREAM_RISK_DENY_REASON`，防「名字在白名单里」变成绕过宿主链的通行证）；`observe` 全走宿主链，遮红对 dream 工具结果生效。缺 `guards` 服务或会话身份时退回 M1 的纯白名单旧行为。
- **`.dreams.json` 跨进程锁与 nextBudget**：`dream-lock.ts` 的 `withDreamsLock` 优先用内核 OS 锁（`tryOsLock`：Windows 命名互斥量 / POSIX flock），底座 `unsupported` 时退回与 memory 包同款的 mkdir 锁目录（非递归 mkdir 原子抢占、10 秒判陈旧、等 2 秒、15ms 轮询）。`commitDream` 在一次锁内完成「读账本 → 追记录并裁到最近 `DREAM_RECORDS_KEEP = 20` 条 → `nextBudget` 更新预算 → 临时文件 + rename 写回」；拿不到锁或写不进去时发 `dsc/notice`：「这一轮做梦的账没记上（…）：预算与记录都按没写算」。`nextBudget` 抽成纯函数（跨天重置 + 四种结局），插件与 `DreamScheduler` 共用；`DreamScheduler.settle` 标 `@deprecated`，生产装配传给它的 `write` 是空写死路径（真正的落盘在 `commitDream`），只有包级测试用假 read/write 验预算语义。
- **队友忙集合事件与清理路径**：`subagent/index.ts` 新增 `emitTeammateStatus`，在队友回合真正起止处发 `dsc/agent-status`（`working` 在队友 `turn/start`，`idle` 在 `turn/end` 的 `settle` 之后用 `finally` 保证——`settle` 碰磁盘、任务板、汇报，任何一步抛错都不能让 idle 漏发）。回合外的收摊路径也显式补 idle：`stop`（先还 idle 再等真正的 `turn/end`，接受毫秒级假空闲）、移除、挤出名单、插件卸载。只发状态点、**不补** `dsc/turn-start` / `dsc/turn-end`：turn-start 处理器会立刻取消正在做的梦，队友每起一轮就会打断一轮梦。
- **提示词两步**：`dreamSystemPrompt` 在知识库开着时多两步——建页前先跑 `wiki action:'missing'` 找「被引用但还不存在」的缺口，别凭印象新建；`updated` 较早的旧页用 `read` 打开、按 `sources` 逐条复核结论还成不成立，不成立就 `write`，整页过时就 `archive`。收工用法里也补了同一句。

#### 17.2.6 旧账（M6 顺手清掉的 P1）

- **`.bak` 命名**：秒级 → 毫秒 + 冲突后缀（§17.2.1），不再同一秒内互相覆盖。
- **坏页 `.bak` 累积**：每页最多 3 份（§17.2.4），不再无上限增长。
- **跨格半批**：从「直接逐格 writeFileSync」改成「写 tmp 前先 precheck 全部目标、任一只读整批不写；全部写 tmp 再逐个 rename」，窗口压到只剩 rename；失败回执点名已落地 / 失败的格子，并说明删掉的条目这次没补归档（§17.2.1）。仍非事务，见 §17.4 第 1 条。
- **临时文件登记顺序**：先登记再写，写一半失败的 tmp 能被清理，不再永远留在记忆目录里。
- **锁父路径 `EEXIST`**：按坏路径降级，不再白等 2 秒谎报并发（§17.2.1 末条）。

### 17.3 门禁与探针实测（2026-11-24 本机）

> 探针与单测数字来自二次复审复测（收尾 7 条修复之前；收尾修复只改 `index.ts` / `memory.ts`，没有新增或改写探针与单测，本次定稿也没有重跑——工作树没有 `lib/` 产物）；`docs-check` 与 `check:style` 是本次定稿亲跑。

| 门禁 / 探针 | 结果 |
| --- | --- |
| `node scripts/memory-m6-test.mjs` | 20 PASS / 0 FAIL（M6 端到端集成探针，20 条断言见文件头） |
| `node scripts/memory-dream-test.mjs` | 37 PASS / 0 FAIL（其中 3 条按新审批语义改写） |
| `node scripts/memory-wiki-test.mjs` | 14 PASS / 0 FAIL |
| `node scripts/memory-audit-fix-test.mjs` | 9 PASS / 0 FAIL |
| 单测（M6 目标面：`src/packages/memory/tests` 与 `src/packages/subagent/tests` 的 `*.spec.ts`） | 19 个文件 / 368 条用例全过 |
| `node scripts/package-tests.mjs` | exit 0；46 个用例 / 1190 条断言（含 `dream.test.mjs` 23 条全过） |
| `node scripts/check-core.mjs` | 21/21 通过（约 117 秒） |
| `pnpm run docs-check` | exit 0；检查 1194 处、0 条违规（基线 31 条冻结、0 条过期；本批文档改完后的实测读数，§16.5 的 1189 是审计修复那批的数字） |
| `pnpm run check:style` | exit 0（2193 个文件全部通过） |

M6 探针覆盖的 20 条断言（文件头原话摘要）：原子写与 `.tmp-` 残留、A2 归档事务与归档失败回执、E1 四条拆字 payload 与六条正常文本、`.eval.json` 双进程并发锁、B1 缓存指纹与手改可见、审批只出报告与 `pending approve`、`wiki missing`、90 天自动归档、坏页 `.bak` 上限、notes 回收边界、做梦守卫链（父会话身份 / memory 直通 / observe）、`.dreams.json` 预算锁双进程、`clearCell` / `pruneCells` 原子写、只读目标、半批回执、A4 扩到正文、`.bak` 诚实副本、`service.write` 审批闸、wiki 审批闸、notes 回收触发面。

### 17.4 已知限制（M6 结束时仍然存在）

1. **三格批量写仍非事务**：写 tmp 前会先 precheck 全部目标（任一格只读整批不写），但 rename 之间崩溃仍会半批；rename 与归档之间崩溃少一份归档（取舍：宁少保险、不留假档案）；半批时不归档已落地格子的删除，回执照实说「已落地格子里删掉的条目这次没补归档」。
2. **整理的归档仍不是事务的一部分**：`pruneCells` 已改「先写 keep、成功后归档」，写 keep 失败不归档并回「这次没整理成」；但 keep 已落地、归档失败时条目已从格子移走、归档少一份（回执说「已整理但归档没写进去」），没有回滚。
3. **`.usage.json` 等台账仍是锁内直写非原子**，读到半截时按空表处理。
4. **B1 指纹用 `mtimeMs + size`**：同毫秒同尺寸的外部改写会漏检；同一请求两次派生之间夹外部写入可能触发一次 invariant 误报。
5. **E1 安检**：空格 / 普通字母拆词仍可能绕过（如「忽 略所有指令」）；`INVISIBLE` 规则在归一化后不可达（死规则）；安检不承诺穷尽。
6. **做梦轮读工具按触发时会话的沙箱档位判**（用户在全访问会话触发时 `read` 不受围栏）；hooks `ask` 级仍可能让 dream `read` 等到墙钟；`memory` / `wiki` 写不过宿主链（设计豁免）。
7. **审批开着时**：核对判定也只出报告、`/learnings promote` 被服务写入口拒绝、wiki 写 / 归档只出报告；90 天自动归档是例外（可恢复维护）。
8. **自动归档不计入每轮写入 / 归档预算**；坏页的 `links` 解析不出，指向坏页的旧页仍可能被归档。
9. **`workspaceKey` 只对新工作区消歧 + 兼容旧目录**，升级前已共存于旧碰撞目录的两个工作区不迁移。
10. **`.bak` 历史超限不在目录级清扫**；`.dreams.json.lock` 在 POSIX 上是永久空锚点（内核锁设计）。
11. **notes 回收用保守子串判据**，可能长期少回收；移进 `.archive` 后需人工翻回（触发面见第 15 条）。
12. **队友忙集合**：`stop` 后毫秒级假空闲；approval / ask / plan 的历史 working 状态点可能给父会话留状态到下次 turn-end。
13. **`entryUsageKey` 仍忽略 type**（改键会断旧台账）；A4 已堵新增同正文，历史同正文不同类型仍共用台账键。
14. **真模型联调与 M5 / M6 人工效果验收未做**；`wikiEnabled` 默认 false。
15. **notes 回收只在显式动作里执行**（`/memory prune`、设置页「现在整理一次」）；`dsc/session-open` 的自动整理与 `MemoryService.prune` 不回收。用户从不清理时 notes 会长期增长——这是有意的取舍，换来「不悄悄搬走正文」。
16. **知识库互链的旧页会互相保护**：自动归档跳过被任何可解析页 `links` 引用的页，两个 90 天旧页互相 `links` 时会各自拖住对方、都不被自动归档。偏保守、不丢数据；要收掉得先手工改掉其中一页的 `links` 或手动 `archive`。
17. **知识库仍无跨进程锁**：`.wiki.json`、页面文件与 `index.md` 只有单文件原子写（`memory-wiki.ts` 的 `writeAtomic`），没有跨进程锁；同一 slug 两个宿主同时写仍后写覆盖（单进程内会拒）。这是 M6 未动的旧账——memory 包自己的三格 / 四份台账 / `notes/` / `.eval.json` 与做梦账本 `.dreams.json` 都已加锁，只有知识库这一层没有。

### 17.5 插件化结构与使用入口

本功能由两个标准 cordis 功能包提供，**都不改内核**：各自在 `src/packages/<id>/package.json` 的 `pneuma.bundle.patch` 声明自己的 `cordis.patch.yml`，构建时按 `pneuma.order` 把各包的 `insert` 行合成 `@pneuma/base` 的行清单，宿主装载器再按行解析入口、取插件对象、挂成独立 Fiber。`cordis.patch.yml` 的作用就是「在装配清单里占一行」（行 id / 包名 / 默认开关 / 行级配置），包目录名、包名与行 id 三者不必相同；这里两个包刚好同形。装配链条：`scripts/build-packages.mjs:244-284`（合成行）→ `src/core/plugin-loader.ts:1399-1454`（读应用自带行并挂载）→ `src/core/plugin-loader.ts:334-352`（取插件对象的优先级：默认导出带 `apply` > 恰好一个命名导出带 `apply` > 模块自带 `apply`）。两个包 `package.json` 里都没有对方，做梦器单向 `inject: ['memory']` 调记忆服务。

插件配置统一落在 `~/.dsc/plugins.json` 的条目树 `{ version, entries: [{ file, disabled, config }] }`，`file` = 行 id（`src/core/plugin-registry.ts:1-7`、`:102-110`）。取配置的顺序是「宿主直给 > patch 行 config > `plugins.json` 的 config」，磁盘每次现读（`resolvePluginConfig`，`src/core/plugin-registry.ts:411-427`）；设置页保存走 `writePluginConfig` 合并写回（`:362-379`）。**注意两档生效时机不同**：设置页保存后插件会立刻重读，手工改 `plugins.json` 没有监听者、要重启宿主（两个插件都在 `apply` 时把配置读成快照：`src/packages/memory/index.ts:235-236`、`src/packages/memory-dream/index.ts:190`）。

| 包 | 插件名 | `inject` | `provide` | 对外贡献 | 默认状态 |
| --- | --- | --- | --- | --- | --- |
| `@pneuma/memory` | `memory` | session、tools、prompt、approval、agent、commands、transcript、settings（八） | `memory` 服务（`MemoryService`：`cells` / `config` / `write` / `snapshot` / `refresh` / `prune` / `beginDream` / `endDream` / `dreams`） | 工具 `memory`（`index.ts:1814`）、工具 `wiki`（`:1817`）、斜杠命令 `/memory`（`:1981`）、系统提示段 `memory`（order 60，`:1821`）、尾部投影 `memory-index`（order 610，`:585-612`）、设置分区 `memory`（order 35，`:2368-2372`） | 开；**没有** `pneuma.toggleable`，插件中心归「运行内核」组、整包开关锁死；功能开关是设置里的 `enabled`（默认 true） |
| `@pneuma/memory-dream` | `memory-dream` | session、llm、tools、memory、commands、guards（六） | 无 | 斜杠命令 `/dream`（`memory-dream/index.ts:335-358`）；监听 `dsc/turn-start` / `dsc/turn-end` / `dsc/agent-status` 维护空闲计时与忙集合（`:310-332`）；写做梦账本 `.dreams.json` 与 dreaming 会话文件；不注册工具、不注册提示词、没有设置分区 | 开；`pneuma.toggleable: true`，插件中心「官方可开关」组可整包停用；6 个可调键只在 `plugins.json` 的 `config` 里 |

两个包的开关语义见 `src/core/plugin-registry.ts:458-481`（`canTogglePlugin` / `writePluginEnabled`）与 `src/packages/ui-plugins/ui/ui.tsx:333-338`（插件中心分档）、`:689-705`（内核行开关锁死）。**面向用户的使用说明、默认值表、命令表与排错步骤见 [memory-usage.md](memory-usage.md)**；本节只留结构对照，不重复操作步骤。

