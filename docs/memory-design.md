# numa 记忆系统概要设计（对齐 Anthropic《The components of agent memory》）

> 状态：v7，M1/M2/M3/M4 已落地（2026-11-23；M1/M2 已合并到 `dev`（`4e4675f5`），M3 在分支 `feat/memory-verify`，M4 在分支 `feat/memory-demote`，均待合并）。M1 记录见详细设计 §11，M2 见 §12，M3 见 §13，M4 见 §14。
> 配套：`docs/memory-design-detail.md`（详细设计：接口核查、函数级设计、数据格式、探针断言）。
> 参照：`anthropic-components-of-agent-memory.md`（Anthropic，2026-11-06）。
> 基线：分支 `wip/main-checkout-20261119`，`src/packages/memory/` 与 `src/packages/session-search/` 现状。

版本变化：

- **v2**（拍板）：做梦改成真后台（空闲计时 + 独立 dream 会话）；写记忆降频（主回合只放行 feedback）；回合末复盘默认关。
- **v3**（拍板）：新增 M5 结构化知识库（文章里的 wiki），带三道刹车，默认关。
- **v4**（落地 M1）：空闲做梦器与记忆服务三方法已实现，含 15 条集成探针；写记忆降频（M2）、出处与核对（M3）、指针降级（M4）、知识库（M5）仍未开工。
- **v5**（落地 M2）：主回合写记忆降频 + 待沉淀队列 + 做梦消化队列已实现，集成探针扩到 20 条；出处与核对（M3）、指针降级（M4）、知识库（M5）仍未开工。
- **v6**（落地 M3）：出处台账（`.origin.json`）+ 核对候选（`.verify.json`，7 天冷却、最多 5 条）+ `verdicts` 判定闭环 + `/memory pending` 与核对统计已实现；集成探针 20 → **31 条全绿**（M3 新增 21–31）；第一轮独立审查判 FAIL 后已按复审意见修正候选分类与嵌套/跨格匹配，终审 PASS（必须改 0 条），记录见详细设计 §13.6；指针降级（M4）、知识库（M5）仍未开工。
- **v7**（落地 M4）：指针降级已实现——`replace` 的新正文写成 `详见 notes/<文件名>.md —— 摘要` 时触发，旧正文原子搬进 `~/.dsc/memory/notes/`、格子里只留指针行；七道闸门（wiki 拒、0 关拒、未到线拒、已是指针拒、正文 <200 字拒、摘要不是原文子串拒、同批重复 slug 拒）任一不满足整批不写；写入顺序先 notes 后格子。复审 R1 起另加「近失指针」窄守卫：格式没对上就拒收，不让旧正文被一行假指针换掉。顺手修 M3 类型继承 bug（`entryType(hits[0])` → `entryType(list[index])`）。新的 `demote` 候选档排最前，设置页加 `demoteAtPercent`。单测 120 → **151 条**（`demote.spec.ts` 31 条），集成探针 31 → **37 条全绿**；记录见详细设计 §14（复审修订见 §14.7）；知识库（M5）仍未开工。
- **v8**（落地 M5）：结构化知识库已实现——存储层 `memory-wiki.ts`（行式 front matter、台账 `.wiki.json`、索引 `index.md`、`.archive/` 只移不删）、`wiki` 工具（write / read / list / archive / stat；write / archive 只做梦轮，每轮写页与归档有硬预算）、索引拼进尾部投影（≤`wikiInjectLines` 行、逐行安检）、做梦第 5 步「建/维护知识库」与动态 allowlist（只在 `wikiEnabled` 时多一个 `wiki`）、`/memory wiki stat|list`、设置页一个开关 + 五个数字刹车；M4 的 wiki 指针闸门放开成「页存在才允许降级，旧正文仍备份进 notes/」。默认 `wikiEnabled: false`，先跑人工效果验收再考虑默认开。单测 151 → **213 条**；集成探针 37 条**全绿**（第 34 条按 M5 语义改写：页不存在仍拒、页存在放行），另新增 `scripts/memory-wiki-test.mjs` **14 条全绿**并自动进 `check-core`。记录见详细设计 §15（已知限制见 §15.4）。

---

## 1 现状基线（已核对，带行号）

| 能力 | 落点 | 说明 |
| --- | --- | --- |
| 三格存储 | `packages/memory/memory.ts:4-8` | `~/.dsc/memory/global/MEMORY.md`、`global/USER.md`、`workspaces/<键>/MEMORY.md` |
| 条目格式 | `memory.ts:92-100` | 单独一行 `§` 分隔；单格上限 2200 / 1375 / 2200 字（含分隔符） |
| 条目类型 | `contract/memory.ts:14-25` | `fact` / `feedback` / `reference`，非 fact 才加前缀 |
| 写入 | `memory.ts:325-463` | 全成或全败、安检、限额整次拒绝、指纹防漂移、写前二次校验 |
| 注入 | `memory.ts:499-541`；`index.ts:389` | 每格一节，200 行 / 25,000 字预算；并进 `# agentsMd` 块 |
| 当轮生效 | `index.ts:166-199`、`370-374` | 写入后立刻重算快照 + 一次性"副本已过期"提醒 |
| 回合末复盘 | `index.ts:111-124`、`882-913` | 每 10 个实质用户回合起一轮，只准 add |
| 冷热整理 | `memory.ts:757-802`；`index.ts:865-877` | 会话开时把"没被引用 + 60 天"的条目移进 `.archive.md` |
| 使用台账 | `memory.ts:589-692` | `.usage.json` 记引用维与注入维 |
| 评估 | `memory-eval.ts:176-204` | coverage / citationRate / deadWeight / grade |
| 历史检索 | `packages/session-search/index.ts:121-171` | `session_search` 工具，跨会话、跨工作区 |

三条缺口：复盘看不到历史、写错了没人验、两个系统没接线。

---

## 2 目标与非目标

### 2.1 目标

| 编号 | 目标 | 对应文章组件 | 量化判据 |
| --- | --- | --- | --- |
| G1 | 做梦能查历史再落笔 | dreaming 补洞 | 做梦轮至少 1 次 `session_search`；"关于历史工作"的新条目带出处 |
| G2 | 记忆能被核对，错的能被改 | dreaming 纠错 | `/memory eval` 能读出"核对覆盖率"与"错记率" |
| G3 | 节奏听数据 | 按访问频率调节奏 | 死重 ≥ 3 条或引用率 < 0.20 时，做梦轮优先进这些条目 |
| G4 | 不打断用户 | 离线算力 | 做梦只在下述条件同时满足时跑：无回合在跑、距上次用户输入 ≥ 10 分钟、当天预算未用完 |
| G5 | 能建结构化知识库 | dreaming 建表征（wiki） | 跨 ≥ 2 个来源的题，查知识库的得分高于只检索；`/memory wiki stat` 能读出页面数、总字节、索引占用 |

### 2.2 非目标（本期不做）

- 不做向量检索（中文二字切词 + 模糊兜底已覆盖）。
- 知识库不做图数据库、不做全文索引服务：页面就是 Markdown，索引就是一张表，取内容靠 `read` / `grep`。
- 不做自动生成的无出处页面：一页必须写得出 ≥ 2 个来源，写不出就不建（这是文章那个"wiki 长到比原文还大"的反例的直接对策）。
- 不改 `# agentsMd` 块的 20,000 字预算（`session-core/prompt.ts:69`）。
- 不做无人确认的自动删除（删除一律进 `.archive.md`）。

---

## 3 总体架构

### 3.1 存储分五层

```
① 指令层   AGENTS.md（用户级 + 工作区级）          受 20,000 字预算约束
② 索引层   三格记忆（global / user / workspace）    受 5,775 字总量 + 200 行/25,000 字注入预算
           + 知识库索引（只有页标题 + 一句话摘要）   受 wikiInjectLines（默认 30 行）约束
③ 知识库层 wiki/<workspaceKey>/<slug>.md            不进注入正文，按需 read / grep
④ 存档层   <格>.archive.md、notes/<slug>.md         不进注入，按需 read
⑤ 检索层   历史会话全文索引（session-search）        不进注入，按需 session_search
```

②是"总是看得到的"，③④⑤是"要才去拿的"。numa 缺的是②到③⑤之间的下沉通道；这次补上。

### 3.2 三条回路（改后）

```
写入回路（主回合，改后变窄）
  用户纠正/确认 ──> memory 工具（只放行 feedback）──> 安检/额度 ──> 三格 .md ──> 快照重算 ──> 同会话下一请求
  fact / reference ──> 工具拒写，进 .pending.json 待沉淀队列（不落格、不占额度、不注入）

做梦回路（后台，新增）
  空闲计时到点 ──> 起后台 dream 会话 ──> ① 消化 .pending 队列 ──> ② 核对候选（C1）
                                       └── ③ 建/维护知识库（跨来源才建页）
                                       └── ④ 按需检索补漏
                                       └── 判定 confirmed / corrected / dropped ──> 写回三格

保养回路（会话开，已有）
  dsc/session-open ──> prune：没被引用 + 60 天 ──> .archive.md（只移不删）
```

### 3.3 新概念（先定义再使用）

- **待沉淀队列 `.pending.json`**：主回合里被拒写的 fact / reference 原文，按工作区存，做梦轮第一件事就是消化它。有上限（默认 200 条 / 30 天），满了两头挤：先并同类，再丢最旧。
- **核对候选（C1）**：这一轮有资格被核对的条目。三个来源：死重（注入 ≥ 3 轮、引用 0 次）、陈旧（prune 判定过但还没移走）、刚写入 1 轮内的新条目。
- **出处台账 `.origin.json`**：条目指纹 → `{ sessionId, file, line?, at, source: 'agent' | 'user' }`。
- **核对结论 `.verify.json`**：条目指纹 → `{ at, verdict, sessionId?, quote? }`。
- **dream 会话**：`~/.dsc/memory/dreams/<workspaceKey>-<时间戳>.jsonl`，**每轮做梦一条**，保留最近 30 条。不在 `sessionsRoot` 下，因此不进侧栏、不进 `session_search` 索引。为什么每轮一条：请求体是整个会话消息，复用会无限增长、最终爆窗（详细设计 §0）。

---

## 4 频率与执行位置

### 4.1 现状（代码读出来的）

| 动作 | 触发 | 频率上限 | 执行位置 | 要模型 |
| --- | --- | --- | --- | --- |
| 写记忆 | 模型判断该记时调 `memory` 工具 | 无节拍；同一轮连写失败 3 次本回合停写（`index.ts:61`、`329-331`） | 当前会话工具调用 | 是 |
| 回合末复盘 | `dsc/turn-end` 且正常完成 | 每 10 个实质用户回合（`memory.ts:108`、`index.ts:905`） | 当前会话，`followup` 一轮（`index.ts:908`） | 是 |
| 冷热记账 | 每个 `turn-end` | 每回合 | 同步字符串匹配（`index.ts:777-790`） | 否 |
| 整理 prune | `dsc/session-open` | 每次开会话 | 同步文件搬移 | 否 |

复盘过两道闸：本段直写过记忆就不复盘；用户发言不实质（< 3 词且 < 3 汉字，`index.ts:764-770`）也不复盘。

### 4.2 现状结论：没有后台

`followup` 只对"有常驻 agent"或"attach 登记过 driver"的会话生效（`agent/index.ts:396-412`）；`services/types.ts` 的 `followup` 注释写明：没有常驻 agent 就写进会话文件等用户回去。`schedule` 插件能定时，但默认关且要求宿主常驻（`schedule/README.md`）。所以现在所有记忆动作都跑在用户会话里。

### 4.3 改后：三张时间表

| 动作 | 触发 | 频率上限 | 执行位置 | 打断用户 |
| --- | --- | --- | --- | --- |
| 写记忆（feedback） | 用户纠正 / 确认时 | 无节拍，但只有这一类能直接写 | 主回合工具调用 | 跟随回合 |
| 写记忆（fact/reference） | 模型想写时 | 不落盘，进 `.pending.json` | —— | 无 |
| 做梦 dream | 空闲 ≥ `idleMinutes`（默认 10）且无回合在跑 | 每天 ≤ 4 轮（`dreamMaxPerDay`）、相邻两轮间隔 ≥ 6 小时（`dreamEveryHours`） | **独立后台会话**，不进用户对话 | 无 |
| 回合末复盘 | —— | **默认关**（`reviewEnabled: false`） | —— | 无 |
| 整理 prune | `dsc/session-open` | 每次开会话 | 同步，毫秒级 | 无 |

数字上的对比：一天 100 个回合，改前约 10 轮复盘（都在用户干活时插入），改后最多 4 轮做梦（都在用户离开后跑）。

### 4.4 空闲怎么判

- 起表：`dsc/turn-end` 之后挂一个 `setTimeout(idleMinutes)`。
- 停表：`dsc/turn-start`、`dsc/session-open`、进程退出（`dsc/exit`）任一到达就清掉重来。
- "有没有回合在跑"不看单个会话：订阅 `dsc/agent-status`（`agent/index.ts:151`、`155`）维护一个 `working` 集合，集合为空才算闲。只看当前会话的 `isRunning` 会漏掉后台队友在跑的情况。
- 到点再核四道闸门：① `working` 集合为空；② 距上次做梦 ≥ `dreamEveryHours`；③ 当天轮数未超 `dreamMaxPerDay`；④ 当天连续失败 < 2 次。
- 计时器 `timer.unref?.()`（仓库已有先例：`tools-default/index.ts:130`），不阻止进程退出；计时本身不落盘，但 `.dreams.json` 里的当天轮数与上次时刻落盘，重启不会把配额刷回去。

### 4.5 成本

一轮做梦 ≈ 1 个会话 + 3~6 次模型请求（消化队列、核对 5 条候选、必要时检索）。每天最多 4 轮。用户可随时把 `dreamEnabled` 关掉，退回合末复盘那一套（把 `reviewEnabled` 打开即可）。

---

## 5 模块设计

### M1 空闲做梦器（新包 `src/packages/memory-dream/`，本期最大一块）

**为什么不塞进 memory 包**：memory 包的职责是"存储 + 注入"，要干净得能单独测。做梦涉及会话生命周期、后台循环、计时器，放进同一个包会让存储层的测试全都要假装有 llm。新包通过 `provide/inject` 拿 memory 服务，符合项目"新功能挂扩展点"的铁律。

**三个文件**

| 文件 | 职责 |
| --- | --- |
| `dream-scheduler.ts` | 计时器、四道闸门、当天预算与连续失败熔断 |
| `dream-runner.ts` | 每轮新建 dream 会话、组装 `AgentDeps`、`new MiniAgent`、跑完 `close()` |
| `dream-prompt.ts` | 做梦指令正文（消化队列 → 核对候选 → 建/维护知识库 → 检索补漏） |

**驱动方式（详细设计已修正：不 attach）**

`followup` 只对已有常驻 agent 的会话生效，所以要真后台必须自己驱动一轮。仓库里已有同款先例：subagent 包就是 `Session.create` + `new MiniAgent(deps, session)`（`subagent/index.ts:761`）。

```
Session.create(cwd, dreams/<key>-<ts>.jsonl)  // 每轮一条；不在 sessionsRoot，不进侧栏
  └─ new MiniAgent(deps, session)
      └─ agent.followup(做梦指令)             // 直接调自己持有的 agent，不登记进 agent 服务
          └─ turn/end → session.close()（还写租约）→ 清理旧文件、记台账
```

**为什么不 attach**：`ctx.agent.attach()` 的效果是把会话登记成"可被用户打开的一等会话"（`services/types.ts:927` 一带），会让做梦会话出现在侧栏与 `session.open` 里。做梦只需要跑一轮，不需要被打开；审计走 `/memory dreams open` 直接读 jsonl（`Session.load(file, true, { lease: false })`）。

**为什么每轮一条会话**：`requestOnce` 把整个会话消息全量发给模型（`loop.ts:441`），而做梦不配 `beforeRequest`（不压缩）。复用一条会话会让上下文无限增长，迟早爆窗。每轮新建、保留最近 30 条最省心。

`AgentDeps` 的六个必填项对应关系（`session-core/loop.ts:36-95`）：

| deps | 做梦时给什么 |
| --- | --- |
| `route` | `ctx.llm.routeForSession(dreamSession)`；抛错就整轮跳过并记 error |
| `systemPrompt` | 静态做梦指令 + 工作区信息，不拼 AGENTS.md（做梦不需要项目规矩） |
| `tools` | 从 `ctx.tools.list()` 里按白名单筛五个：`memory`、`wiki`、`session_search`、`read`、`grep` |
| `guards` | 一条"做梦守卫"（`ToolGuardChain` 只有 `gate` + `observe` 两个方法）：白名单外一律 `deny` |
| `emit` | `usage` 事件 → `appendUsageRecord` 记账（否则做梦花的 token 看不见）；`turn/end` 用来收尾；其余丢弃，**不调 `ctx.transcript`** |
| `stream` | `ctx.llm` 的适配器表，与主会话同一条缝 |

**预算**：单轮最多 `dreamMaxTurns`（默认 6）次模型请求、候选最多 5 条、单轮墙钟上限 180 秒；超了 `agent.cancel()`。

**状态与审计**：`/memory dreams` 列出最近轮次，`/memory dreams open [n]` 打印那一轮的消息流，`/memory dream now` 立刻跑一轮（验证用）。

### M2 写记忆降频（改 `memory` 包）

**规则**：主回合（`verifying` / `dreaming` 之外的正常回合）：

| 操作 | 判定 |
| --- | --- |
| `add` / `replace`，`type: 'feedback'` | 放行。用户纠正过的东西丢了最贵 |
| `add` / `replace`，`type: 'fact'` 或 `'reference'` | 拒写，原文进 `.pending.json`，工具回："已入待沉淀队列，做梦时落盘" |
| `remove` | 放行（删是纠错的一部分） |
| 用户在同一条消息里明确说"记住/记下来" | 放行任意类型（`scope` 里带一个 `explicit` 标记） |

**实现落点**：

- `index.ts:327-382` 的 `run()` 里加一层 `writePolicy` 判定，早于 `applyMemoryOperations`。
- 新文件 `memory-pending.ts`：`append(cwd, ops)` / `drain(cwd)` / `size(cwd)`，上限 200 条 / 30 天，过期自动丢。
- 工具描述（`index.ts:289-300`）同步改：说明"主回合只记用户纠正，其他交给做梦"，否则模型会反复试。
- **策略拒写不许计进 `failedWrites`**（`index.ts:358-362` 现在把 `!result.ok` 一律累加，三次就锁死本回合所有写入，见详细设计 §0.1 坑二）。拒写是正常路径，要单独返回。
- **做梦写入不许挂"记忆副本已过期"提醒**（`index.ts:374` 无条件 `staleNote`，见详细设计 §0.1 坑一）。只有前台会话自己写入才提醒，做梦/脚本写入静默重算（`rebuild({ annotate: false })`）。
- `explicit` 的判定用 `ctx.agent.sessionById(scope.sessionId)` 取那条会话的 `lastUserText`（`core/transcript-text.ts:16`），不能用 `ctx.session.current()`——后台会话调用时会取错人。

**回合末复盘**：默认 `reviewEnabled: false`。保留开关给"不想开后台做梦"的人；两者同时开时，复盘只做 pending 队列的粗筛，不再自己写盘。

### M3 出处 + 核对（做梦轮的第二阶段）

**3.1 出处**：`contract/memory.ts:93` 的 `WriteOptions` 加可选 `origin`：

```ts
origin?: { sessionId: string; file: string; at: number }
```

`index.ts` 写入时传 `scope.sessionId` 与当前会话文件路径；做梦轮写入时传 dream 会话 id。服务侧（设置页/脚本）不传 = 人工来源，核对时跳过。

**3.2 候选**：新文件 `memory-verify.ts`，纯函数算候选，不改盘。

```ts
export interface VerifyCandidate {
  target: MemoryTarget
  entry: string
  key: string
  reason: 'dead-weight' | 'stale' | 'fresh'
  origin?: { file: string; line?: number; sessionId: string }
}
```

排序 `stale > dead-weight > fresh`；已核对过的条目在冷却期（默认 7 天）内不再进候选。

**3.3 核对判定**：做梦轮的提示要求每条候选给一个结论——`confirmed` / `corrected`（新正文 + 引文）/ `dropped`。`corrected` 的新正文必须包含引文片段，代码侧校验，不含就拒收。

**3.4 硬闸门**：新增 `dreaming` 标志（做梦轮专用）。做梦轮里：只放行候选集条目的 `replace` / `remove`，越界直接拒；`add` 不受此限（消化 pending 时要新增）。任何 `remove` 原样进 `.archive.md`。

### M4 指针降级（`demoteAtPercent` 默认 90，填 0 关）

单格 `used / limit ≥ 90%` 时，做梦轮可以把一条长条目改写成一行动指针：

```
详见 notes/pnpm-构建口径.md —— 本仓库构建必须先跑 build 再跑 check（细节见文件）
```

正文搬进 `~/.dsc/memory/notes/<slug>.md`。不新增工具动作：记忆工具收到 `replace`，新正文匹配指针格式时，自动把旧正文写进 `notes/`。工具 schema 不变。

如果这条知识已经有对应的知识库页，指针直接指向那一页（`详见 wiki/<slug>.md`），不再重复建档（**M4 实际拒绝 wiki 指针，留到 M5**，见下表与详细设计 §14.3）。

**实现后的实际口径（2026-11 M4，实施记录见详细设计 §14）**：

| 项 | 落地口径 |
| --- | --- |
| 指针格式 | 整行 `^详见\s+(notes\|wiki)\/([^\s/\\]+)\.md\s+——\s*(.+)$`（先 trim；`——` 是两个 U+2014）；slug 限 `[A-Za-z0-9\u4e00-\u9fff][A-Za-z0-9\u4e00-\u9fff_-]{0,63}`；摘要 trim 后非空且 ≤ 120 字；整行 ≤ 160 字，超了按普通正文处理（不降级）。常量在 `memory-demote.ts:34-52` |
| 存储 | `~/.dsc/memory/notes/<slug>.md`，全局一份（不分工作区）；正文是旧条目去掉类型前缀后的全文；文件不存在才原子写（同目录 tmp + rename），已有同内容幂等成功、不同内容拒绝，绝不覆盖（`memory-demote.ts:111` 的 `writeNotesBody`） |
| 降级线 | `demoteAtPercent`（默认 90，0 = 关）；按 `cell.used / cell.limit` 算，口径与注入栏的百分比一致（`memory.ts` 的 `planOperations`） |
| 最短正文 | 200 字：再短的话指针省不下额度，还丢了注入细节 |
| 摘要 | 必须原样取自旧正文（子串校验）；不满足就拒（`memory.ts` 的 `planOperations`） |
| wiki | **M4 一律拒绝**（设计稿原打算「有页面就指过去」，brief 改为留到 M5），回执提示用 `notes/`（`memory.ts` 的 `planOperations`；M5 起改「页存在才放行」） |
| 近失指针 | 解析不成指针、但正文以「详见」开头且提到 `notes/` 或 `wiki/` 时**整批拒收**并给正确格式（复审 R1，防「旧正文被一行假指针换掉、原文无法恢复」；正文里正常的「详见 docs/xxx」不受影响） |
| 写入顺序 | 先写 notes、后写格子；notes 任一条失败整批不写格子，不留「指针在、正文没了」（`memory.ts` 的 `applyMemoryOperations`） |
| 候选 | `verifyCandidates` 多一档 `demote`（组 0，正文越长越优先）；额度到线、正文 ≥200 字、不是指针才进；7 天冷却期同样适用（`memory-verify.ts` 的 `verifyCandidates`） |
| 注入 | 指针行就是条目正文，自然进注入栏，无需另加通道；`notes/` 正文不进注入，模型用 `read` 打开（系统提示的 memory 段给出 notes 绝对路径，`index.ts` 的 `memorySectionText`） |
| 顺手修的 M3 bug | `replace` 不填 `type` 时沿用**被选中那条**的类型（`entryType(list[index])`），不再取 `entryType(hits[0])`（嵌套条目按整条正文全等选中另一条时，`hits[0]` 可能是前面那条更长的条目） |
| 可见性 | 设置页数字字段「用到多少百分比开始降级成指针」（0–100，step 5，0 = 关，`index.ts` 的 `fields()`）；`/memory` 输出不新增行（指针行本身在条目清单里可见） |

### M5 结构化知识库（文章里的 wiki）

**它解决什么**：三格记忆总量只有 5,775 字，装不下"跨多个文件才拼得出的知识"；`session_search` 只能捞原话，捞不出结论。文章的数据说明这块值钱：跨文档的 24 道题，查 wiki 得 87%，只检索得 73%；wiki + 检索合用比单检索高 7 个百分点，每题省约 2 万 token。

**它也说明什么时候不值钱**：单文档就能检索到的题没有增益；有一次 wiki 长到 203 KB、比原始文档 115 KB 还大 1.77 倍，等于抽象了个寂寞。所以这一块的设计重点不是"能建"，是"敢停"。

#### 5.1 页面形状

一页一个主题，Markdown + 头部元数据：

```markdown
---
slug: pnpm-构建口径
title: 本仓库的构建与检查口径
sources:
  - package.json:6-20
  - docs/development.md:40-52
updated: 2026-11-23
links: [pnpm-工作区, tsconfig-分项目]
---

## 结论
构建必须先 `pnpm run build` 再 `pnpm run check:core`，因为前者产出 `lib/`，后者读 `lib/`。

## 细节
（几百字，写得出处）
```

- `sources` 至少 2 条，写不出不建页。这一条同时是"跨来源"的判定依据。
- `links` 里的每个目标必须在建页时存在，否则拒收。文章 Figure 15 那次返工（9 个指向不存在页面的链接）就是靠这条堵住。
- 正文上限 `wikiMaxPageBytes`（默认 8 KB）；一页只写"结论 + 出处 + 必要的细节"，不抄原文。

#### 5.2 索引注入

只注入页标题 + 一句话摘要，不注入正文：

```
## 知识库索引（跨来源整理，不是本轮指令）
pnpm-构建口径 —— 构建与检查的先后顺序（2 个来源）
tsconfig-分项目 —— 为什么桌面端单独 tsconfig（3 个来源）
```

受 `wikiInjectLines`（默认 30 行）约束，超了按"被 `read` 过 / 被引用过"的次数排序截断，截断数与记忆栏同一套口径（`memory.ts` 的提示形状）。索引渲染复用 `renderMemoryPrompt` 的预算逻辑，不新写一套。**实现改为 `readWikiIndexLines` 独立截断**：截断行数与省略行都计入 `wikiInjectLines`，不跟三格记忆共用 200 行 / 25K 字预算（M5 落地口径，见详细设计 §15.2）。

#### 5.3 谁写、什么时候写

只有做梦轮写，主回合不写（主回合连 fact 都拒写，更不该建页）。做梦轮第 ③ 阶段：

| 动作 | 条件 | 预算 |
| --- | --- | --- |
| 建页 | 同一主题在 ≥ 2 个来源里出现，且索引里还没有对应页 | 每轮最多 `wikiPagesPerDream`（默认 2）页 |
| 改页 | 核对发现页里的结论与来源不符 | 计入同一预算 |
| 并页 | 两页主题重叠 | 不占预算，但每轮最多 1 次合并 |
| 归档 | 页面 90 天没被 `read` 也没被记忆指针引用 | 每次做梦最多 5 页，移进 `wiki/.archive/` |

#### 5.4 工具

新增工具 `wiki`，四个动作：

| 动作 | 入参 | 校验 |
| --- | --- | --- |
| `write` | slug、title、sources[]、links[]、正文 | sources ≥ 2；links 目标必须存在；正文 ≤ 8 KB；过 `scanThreat` |
| `read` | slug | 返回正文 + 出处 |
| `list` | 前缀 / 全部 | 标题 + 摘要 + 大小 |
| `archive` | slug | 只移不删 |

`write` 走与 `applyMemoryOperations` 同一套安全模型：全成或全败、指纹防外部改动、失败回吐现状（照搬 `memory.ts` 的 `planOperations` / `applyMemoryOperations` 结构）。写页时把索引重算并挂一次性过期提醒（`index.ts` 的尾部投影已有形状）。

#### 5.5 三道刹车（直接对着文章的反例设计）

| 刹车 | 值 | 防的是 |
| --- | --- | --- |
| 单源不建页 | `sources ≥ 2` | 文章里"单文档就能检索的题没有增益" |
| 总量上限 | `wikiMaxPages` 200 页、`wikiTotalBytes` 512 KB | 文章里 wiki 长到 203 KB 比原文还大 |
| 索引上限 | 30 行注入 | 顶层注入膨胀，挤压 AGENTS.md 与三格记忆 |

超限时的行为：先合并同类页，再归档 90 天没读过的页，都不够就拒建并回吐"现在最像的 3 页"，让模型自己去并。

#### 5.6 边界：知识库 ≠ 技能

- 技能（`~/.dsc/skills/`）写"怎么做"，有步骤、可执行。
- 知识库写"是什么、在哪、为什么"，有出处、可核对。
- 同一件事两边都想要时，技能里写流程、知识库里写出处与取舍，互相用相对路径指一下。

#### 5.7 验收

- 探针 `scripts/memory-wiki-test.mjs`：单源建页被拒、链接目标不存在被拒、超 8 KB 被拒、200 页上限后拒建并回吐候选页、索引注入行数 ≤ 30、归档只移不删。
- 效果验收（人工）：拿本仓库 3~5 个跨文件问题（例如"桌面端为什么单独 tsconfig""构建产物落在哪"），先只用 `grep` 答，再开知识库答，记录答对率与花费；达不到"跨来源题更好"就默认关掉。

**实现后的实际口径（2026-11 M5，实施记录见详细设计 §15）**：

| 设计稿 | 落地口径 |
| --- | --- |
| slug `[a-z0-9-]{2,64}`（详细设计 §4.2） | 用 M4 指针**同一字符集**（字母 / 数字 / 中文 / 下划线 / 短横线），直接复用 `isNotesSlug`：指针能解析却找不到页的状态不该存在（D2） |
| 页面头部没有 `summary` | 新增 `summary` 字段（索引每页只显示「slug —— 摘要」）；头部是行式 front matter，不引 YAML（D3） |
| 索引渲染进 `# agentsMd` 块 | 拼进**尾部投影** `tailText`（order 610，三格快照之后、过期提醒之前）；只有 `wikiEnabled` 且索引非空才拼，关着时输出与 M4 逐字相同（D4） |
| 工具四个动作 | 五个：多一个 `stat`（`/memory wiki stat` 同一口径）（D5） |
| wiki 指针「不再重复建档」 | 旧正文仍备份进 `notes/`，不复用 wiki 页正文（安全优先）；指针只在页存在时放行（D7） |
| 做梦第 ③ 阶段建库 | 提示词里排最后一步（先核对、后建库）；工具白名单按 `brief.wiki.enabled` **每轮现算**，`tools()` 与守卫同一集合（D6） |
| 并页不占预算 | 没有 merge 动作：并页 = write 一页 + archive 另一页，占同一轮预算（D6） |
| `wiki-missing` 候选档 | 本轮不做，留 M6（D9） |

---

## 6 数据与兼容

| 变更 | 兼容性 |
| --- | --- |
| `WriteOptions.origin`（可选） | 老调用方不传，行为不变 |
| `.pending.json`、`.origin.json`、`.verify.json`、`.dreams.json`（新点号文件） | 不迁移；缺失 = 空表；不参与注入 |
| `dreams/<key>-<ts>.jsonl` | **每轮一条**，保留最近 30 条；不在 `sessionsRoot`，不进侧栏、不进检索索引 |
| `wiki/<workspaceKey>/*.md`、`wiki/.archive/` | 新目录；页面带 `sources` / `links` 头部；不进 `session_search` 索引 |
| `MemoryService` 契约 | **只加 3 个方法**：`beginDream` / `endDream` / `dreams`。做梦器拿不到 `write` / `prune`，写入一律由模型经 `memory` 工具完成 |
| 记忆正文格式 | 一个字都不改，`splitEntries` / `parseEntry` 不动 |
| 设置新增项 | `dreamEnabled`（**默认 true**）、`idleMinutes`（10）、`dreamEveryHours`（6）、`dreamMaxPerDay`（4）、`dreamMaxTurns`（6）、`writePolicy`（`feedback-only`）、`demoteAtPercent`（90，0 = 关；M4 已落地）、`wikiEnabled`（**默认 false**，先人工验证）、`wikiMaxPages`（200）、`wikiTotalBytes`（512 KB）、`wikiMaxPageBytes`（8 KB）、`wikiInjectLines`（30）、`wikiPagesPerDream`（2）；`reviewEnabled` 默认改 false；同步 `locale/ui.zh.json`、`locale/ui.en.json` |

---

## 7 后台实现的三个选项

| 选项 | 做法 | 代价 | 结论 |
| --- | --- | --- | --- |
| 甲 | 空闲时把做梦回合投进**当前会话** | 最省，半天；仍写进用户对话，"真后台"打折扣 | 降级方案 |
| **乙** | **新包 + 独立 dream 会话 + `MiniAgent` + `attach`** | 3~4 天；`AgentDeps` 组装约 100 行，要跟 agent 包的组装保持同步（漂移风险） | **推荐**：subagent 已有同款先例 |
| 丙 | 把"后台回合"下沉成 runtime 服务（`ctx.background.run(...)`） | 一周以上，动 `services/types.ts` 契约，验收面最大 | 留作后续收敛 |

选乙的理由：不碰 runtime 契约，复用已验证的驱动方式，做梦会话还能被用户打开审计。丙是乙稳定之后的收敛方向，不是第一期该干的事。

---

## 8 分批与验收

| 批次 | 内容 | 验收命令（全部要贴退出码） |
| --- | --- | --- |
| M1 | 空闲做梦器骨架（计时 + 会话 + 驱动 + 预算） | `pnpm run build`；`node scripts/check-plugin.mjs` 相关；新增 `scripts/memory-dream-test.mjs`：临时 HOME，假时钟触发一次，断言 dream 会话落盘、模型收到指令、退出后计时器不再跑 |
| M2 | 写记忆降频 + pending 队列 | 上述 + 探针断言：fact 被拒写进队列、feedback 直写、`explicit` 放行、队列上限淘汰 |
| M3 | 出处 + 核对 | 上述 + 三种判定用例 + 越界操作被拒 + 冷却期生效 |
| M4 | 指针降级 | 上述 + 90% 时 replace 落 `notes/`、指针行注入、`read` 能取回正文 |
| M5 | 结构化知识库（页面 + 链接 + 索引 + 三道刹车） | 上述 + `scripts/memory-wiki-test.mjs`：单源建页被拒、死链被拒、超 8 KB 被拒、200 页上限后拒建并回吐候选、索引 ≤ 30 行、归档只移不删 |

探针沿用 `scripts/memory-parity-test.mjs` 的写法：真内核 + 临时 HOME + 临时 git 工作区，不碰真实 `~/.dsc`。

手工验收：`/memory show`（队列与候选数）、`/memory eval`（死重、引用率、核对覆盖率、错记率）、`/memory dreams`（做梦历史）、`/memory verify`（手动跑一轮）、`/memory wiki stat|list`（页面数、总字节、索引占用）。

M5 额外一道效果验收（不做完不开默认）：拿本仓库 3~5 个跨文件问题，先只用 `grep` 答，再开知识库答，比答对率与 token 花费。达不到"跨来源题更好"，`wikiEnabled` 就保持 false。

---

## 9 风险与回退

| 风险 | 缓解 | 回退 |
| --- | --- | --- |
| 后台做梦烧钱 | 空闲 10 分钟 + 每天 4 轮 + 单轮 6 次请求 + 候选 5 条 | `dreamEnabled: false`，并打开 `reviewEnabled` 回旧模式 |
| 做梦时用户回来抢资源 | 下次 `dsc/turn-start` 到达即 `interrupt` dream 会话 | 无需回退 |
| `AgentDeps` 组装跟主 agent 漂移 | 组装代码只依赖 `loop.ts` 的接口，不复制主 agent 的提示词与工具逻辑；探针断言工具白名单 | 删掉 memory-dream 包即完全无损 |
| 做梦会话泄漏（文件越攒越多） | 每工作区一条，追加复用；超过 8 MiB 滚动新建 | 删 `~/.dsc/memory/dreams/` |
| pending 队列丢信息 | 队列有上限且过期丢弃；工具回执里同时把内容原样回给模型，用户当场也看得到 | 无需回退 |
| 核对轮乱删记忆 | 只准动候选集；删除进归档；`writeApproval` 开着时只出报告 | 关 M3 |
| **知识库膨胀**（文章的反例：203 KB 比原文 115 KB 还大） | 单源不建页 + 200 页 / 512 KB 硬上限 + 90 天未读归档 + 每轮最多 2 页 | `wikiEnabled: false`，页面原样留在盘上，删目录也无损 |
| 知识库写错、以讹传讹 | 每页必须写出处；做梦轮核对时把页当候选一起验；错页改或归档 | 同上 |
| 索引挤占注入预算 | 索引 ≤ 30 行，按被读次数排序截断；截断数与记忆栏同一套口径 | 调小 `wikiInjectLines` |
| 做梦会话上下文爆窗 | 每轮新建会话 + 单轮 6 次请求 + 180 秒上限；不配 `onContextOverflow`，爆了直接放弃这轮 | 无需回退 |
| 用户体验被"副本过期"提醒打扰 | 做梦写入静默重算，只有前台会话自己写入才挂提醒（详细设计 §0.1） | 无需回退 |
| 策略拒写误触发熔断 | 拒写走独立分支，不累加 `failedWrites`（详细设计 §0.1） | 无需回退 |

---

## 10 决策记录

| 编号 | 问题 | 结论 | 落点 |
| --- | --- | --- | --- |
| D1 | 自动核对默认关还是开 | 默认开（已并入做梦轮，不再是独立回合） | `dreamEnabled: true` + 三条件闸门 |
| D2 | 核对轮改记忆的边界 | 只准动候选集里的条目 | `dreaming` 标志 + 候选指纹比对 |
| D3 | 指针降级做不做 | 做 | `memory-demote.ts`，`demoteAtPercent` 90 |
| D4 | 做梦放后台还是放会话里 | **真后台：独立 dream 会话** | 新包 `memory-dream`（方案乙） |
| D5 | 写记忆降频怎么做 | **主回合只放行 feedback，其余进队列**；回合末复盘默认关 | `writePolicy: 'feedback-only'`、`reviewEnabled: false` |
| D6 | 要不要结构化知识库 | **要，但默认关、先验证** | `memory-wiki.ts` + `wiki` 工具；三道刹车：单源不建页、200 页/512 KB、索引 30 行；`wikiEnabled` 默认 false，跑完 M5 的效果验收再开 |

遗留待定（不阻塞开工）：

- `idleMinutes` 取 10 还是 15：先 10，观察做梦轮次与 `/memory eval` 的死重变化再调。
- 做梦轮要不要读"最近 7 天会话摘要"自由补漏（成本高、收益未验证）：先只做队列 + 核对，`dreamBrowse` 留空。
- `dreams/` 里的会话要不要进 `session_search` 索引：倾向不进（机器痕迹不该污染回忆）。
- 知识库的"来源"能不能指会话而不是文件（文章里 wiki 是从文档语料建的，numa 的语料一半是对话）：先只认文件路径；会话来源留到 M5 效果验收后再定。
- 知识库要不要给 `session_search` 侧一个入口（搜 wiki）：倾向不给，模型直接 `grep wiki/` 就够。

---

## 11 实施状态（2026-11-23 更新）

| 决策 | 状态 | 说明 |
| --- | --- | --- |
| D1 自动核对默认开 | **已完成（M3）** | 做梦器默认开、空闲触发；`beginDream` 现在给候选集（`stale` > `dead-weight` > `fresh`，核对过的 7 天内不再给，最多 5 条），模型用 `verdicts` 给确认/纠正/删除判定 |
| D2 只准动候选集里的条目 | **已完成（M3）** | 做梦轮 `replace`/`remove` 必须唯一命中开工快照、且指纹在这一轮候选集里，越界拒绝并列出候选；`add` 仍只准消化待沉淀队列 |
| D3 指针降级 | **已完成（M4）** | `memory-demote.ts` 管指针格式 / slug / notes 原子写；`planOperations` 七道闸门 + 近失指针守卫 + `applyMemoryOperations` 先写 notes 后写格子；`demoteAtPercent` 默认 90、0 = 关；候选多一档 `demote`（组 0）；设置页与 zh/en 文案落地；复审修订见 §14.7 |
| D4 真后台独立 dream 会话 | **已落地** | 新包 `src/packages/memory-dream/`，每轮新建会话、留最近 30 条 |
| D5 写记忆降频 | **已完成（M2）** | 主回合直写 feedback / remove / replace / 用户明确要求记的；其余 add 入 `.pending.json`，做梦时消化；复盘默认关 |
| D6 结构化知识库 | **已完成（M5，默认关）** | `memory-wiki.ts` 存储层 + `wiki` 工具（write/read/list/archive/stat）+ 尾部索引注入 + 做梦第 5 步与动态 allowlist + `/memory wiki stat\|list` + 设置页六项；`wikiEnabled` 默认 false，先跑 §M5 的人工效果验收再决定要不要默认开。实现口径与已知限制见详细设计 §15 |

阶段进度：M1 完成（9 个提交、15 条探针）、M2 完成（4 个提交，探针扩到 20 条）、M3 完成（8 个实现/测试提交 + 复审修订与文档回写；集成探针 20 → 31 条全绿，120 条单测全过，终审 PASS / 0 条必须改）、M4 完成（6 个实现/测试提交 + 2 次文档回写，含复审 R1/R2 修订；集成探针 31 → 37 条全绿，单测 120 → 151 条全过，含 `demote.spec.ts` 31 条）、M5 完成（A 存储层 + B 接线共 10 个实现/测试提交 + 测试代理 2 个探针/回归提交 + 2 次文档回写；单测 151 → 213 条全过，集成探针 37 条全绿，新增 `memory-wiki-test.mjs` 14 条全绿，`check-core` 19/19 通过）。分段与验收口径见 §8；实际落地清单与已知限制见详细设计 §11（M1）、§12（M2）、§13（M3，复审修订见 §13.6）、§14（M4，复审修订见 §14.7）与 §15（M5）。
