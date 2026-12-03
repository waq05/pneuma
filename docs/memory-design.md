# numa 记忆系统概要设计（对齐 Anthropic《The components of agent memory》）

> 状态：v10，M1–M6 已落地（2026-11-24，M6 见详细设计 §17）；M1–M5 之后按审计修完 11 条代码 P0（F1 数据安全 / F2 注入与泄漏 / F3 成本护栏），记录见详细设计 §16；M6 清数据完整性旧账、把「审批真实语义 / 知识库 90 天自动归档与死链 / 做梦守卫链与账本锁 / 队友忙集合 / 注入缓存指纹」接到位。M1 记录见 §11，M2 见 §12，M3 见 §13，M4 见 §14，M5 见 §15。
> 约定：文中 `文件:行号` 会随代码改动漂移，**优先按函数/常量名检索**；行号只作定位起点。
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
- **v9**（审计修复，2026-11-24）：M1–M5 审计发现 11 条代码 P0 + 5 条文档 P0（本批文档修复拆成 D1–D6 六项），全部按代码事实修完（代码在分支 `feat/memory-audit-fix`，合并提交 `4add43e5` / `4cb9bef9` / `ab56cc3f`）。行为变化摘要：prune 不再把 `usage.last=0` 当时间点；删除一律归档（主回合/设置页/做梦轮同一条差集）；`replace` 查重；`scanThreat` 归一化并补两条规则；三格与四份台账加跨进程文件锁；被拦内容在回执/做梦视图/`wiki read` 三通道换标记；尾部注入按**请求所属会话**的 cwd 取快照；`operations` 数组项认 `target` 别名；总开关关掉时做梦不再白烧；预算到数改在「下一次 `tool/call`」才取消；被打断的轮次推进 `lastAt`、预算/墙钟截断记 `failed` 并进连续失败熔断。本版同时把 §1/§4/§5/§6/§8/§9 的过期行号、已不存在的设置项与命令按代码重写；逐条记录见详细设计 §16。
- **v10**（落地 M6，2026-11-24）：一批「数据完整性 + 授权语义 + 知识库维护 + 做梦器接线」的收口，记录见详细设计 §17。行为变化摘要：三格写入改成「先全部写临时文件、再逐个 rename」的原子替换，`clearCell` / `pruneCells` / `appendArchive` / `.eval.json` 同为原子写；删除归档挪进写事务（写盘成功后按计划差集追加）；`.bak` 改毫秒命名并在冲突时顺延、源文件已被删时不造假副本；A4 查重扩到正文（类型前缀不同也算）；`writeApproval` 改成真实语义（主回合直写才弹卡，审批开着时做梦轮只出报告，队列交给 `/memory pending approve`，服务写入口拒绝）；知识库多 `wiki action:'missing'` 死链清单与「90 天未读自动归档」（跳过被活页 links 引用的页）；坏页 `.bak` 每页最多 3 份；工作区键消歧且兼容旧目录；做梦轮只读工具接入宿主守卫链（身份改写 + 遮红），`.dreams.json` 加跨进程锁，后台队友发 `dsc/agent-status` 进入忙集合；注入缓存命中前比对三格文件指纹。零契约改动、功能包之间不互相依赖。

---

## 1 现状基线（能力落点，按函数/常量名定位）

> 行号只作起点：M5 审计修复（F1/F2/F3）之后 `memory.ts` 与 `index.ts` 整体下移，原「已核对行号」全部失效。下表改按函数/常量名定位，代码改动后按名字检索即可，不再维护数字。

| 能力 | 落点 | 说明 |
| --- | --- | --- |
| 三格存储 | `packages/memory/memory.ts` 的 `memoryFileOf` / `MEMORY_TARGETS` | `~/.dsc/memory/global/MEMORY.md`、`global/USER.md`、`workspaces/<键>/MEMORY.md` |
| 条目格式 | `memory.ts` 的 `splitEntries` / `joinEntries` / `formatEntry`（分隔符 `ENTRY_DELIMITER`） | 单独一行 `§` 分隔；单格上限 2200 / 1375 / 2200 字（含分隔符，`MEMORY_LIMIT_DEFAULTS`） |
| 条目类型 | `contract/memory.ts` 的 `MemoryType` | `fact` / `feedback` / `reference`，非 fact 才加前缀 |
| 写入 | `memory.ts` 的 `planOperations`（校验 + 算最终状态）与 `applyMemoryOperations`（加锁读改写、写前二次校验） | 全成或全败、安检、限额整次拒绝、指纹防漂移、跨进程文件锁（`memory-lock.ts`） |
| 注入 | `memory.ts` 的 `renderMemoryPrompt`；`index.ts` 的 `offMemoryTail`（尾部投影，order 610） | 每格一节，200 行 / 25,000 字**硬上限**（含标题与截断说明）；拼在请求末尾的 user 消息里，不进系统提示 |
| 当轮生效 | `index.ts` 的 `rebuild` / `snapshotFor` / `staleNotes` | 写入后立刻重算快照（按会话 cwd 缓存）+ 一次性「副本已过期」提醒 |
| 回合末复盘 | `index.ts` 的 `reviewPrompt` 与 `dsc/turn-end` 处理器 | 默认关（`reviewEnabled: false`）；打开后每 10 个实质用户回合起一轮，只准 add |
| 冷热整理 | `memory.ts` 的 `pruneCells`；`index.ts` 的 `pruneAndReport` 与会话打开处理器 | 会话开时把「没被引用 + 最后被引用/注入时刻已过 `pruneAfterDays`」的条目移进 `.archive.md`；`last=0` 不再被当时间点 |
| 使用台账 | `memory.ts` 的 `entryUsageKey` / `readUsage` / `bumpUsage` / `bumpInjected` | `.usage.json` 记引用维与注入维，读改写走文件锁 |
| 评估 | `memory-eval.ts` 的 `evaluateMemory` / `formatMemoryReport` | coverage / citationRate / deadWeight / grade + 核对读数 |
| 历史检索 | `packages/session-search/index.ts` 的 `session_search` 工具 | 跨会话、跨工作区 |

三条缺口：复盘看不到历史、写错了没人验、两个系统没接线。

---

## 2 目标与非目标

> 交付形态：本功能由两个 cordis 功能包提供（`@pneuma/memory` 记忆包、`@pneuma/memory-dream` 做梦器包，均默认开），**面向使用者的操作说明、默认值表、命令表与排错见 [memory-usage.md](memory-usage.md)**；本文只记设计与决策，不重复操作步骤。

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
- 不改 `# agentsMd` 块的 20,000 字预算（`packages/prompt` 的提示词装配里定死）。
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
  用户纠正/确认 ──> memory 工具（add 的 feedback / remove / replace 直写）──> 安检/额度 ──> 三格 .md（临时文件 + rename 原子替换）──> 快照重算 ──> 同会话下一请求
  add 的 fact / reference ──> 工具回执「已入队」，进 .pending.json 待沉淀队列（不落格、不占额度、不注入；用户明确说「记住」时整批直写）
  删除（remove）──> 三格写盘成功后、同一次写事务里按「计划前快照 vs 计划后条目」的差集把原条目追加进 .archive.md

做梦回路（后台，新增）
  空闲计时到点 ──> 起后台 dream 会话 ──> ⓪ 知识库 90 天未读自动归档（只移不删，单次 ≤ 3 页）──> ① 消化 .pending 队列 ──> ② 核对候选（C1）
                                       └── ③ 建/维护知识库（先看 wiki missing 死链，再按 sources 复核旧页，跨来源才建页）
                                       └── ④ 按需检索补漏
                                       └── 判定 confirmed / corrected / dropped ──> 写回三格（审批开着时只出报告，不落盘）

保养回路（会话开，已有）
  dsc/session-open ──> prune：没被引用 + 60 天 ──> .archive.md（只移不删）
  /memory prune 或设置页「现在整理一次」──> 顺手回收孤儿 notes（没被任何格子引用 + 超过 30 天）──> notes/.archive/（只移不删）
```

### 3.3 新概念（先定义再使用）

- **待沉淀队列 `.pending.json`**：主回合里 `add` 被降频、只能入队的 fact / reference 原文（`replace` 一律直写、不入队），按工作区存，做梦轮第一件事就是消化它。有上限（默认 200 条 / 30 天），满了两头挤：先并同类，再丢最旧。
- **核对候选（C1）**：这一轮有资格被核对的条目。三个来源：死重（注入 ≥ 3 轮、引用 0 次）、陈旧（prune 判定过但还没移走）、刚写入 1 轮内的新条目。
- **出处台账 `.origin.json`**：条目指纹 → `{ target, text, source: 'dream' | 'agent' | 'user', sessionId, file, at }`（实现形状；没有 `line`）。
- **核对结论 `.verify.json`**：`entries`（条目指纹 → `{ at, verdict, sessionId, target }`，冷却用）+ `history`（最近 200 条判定流水，带 `text` / `quote` / 可选 `newKey`）。
- **dream 会话**：`~/.dsc/memory/dreams/<工作区名>-<时间戳>.jsonl`，**每轮做梦一条**，保留最近 30 条。工作区名由做梦器包自己的 `workspaceSlug` 折出（与记忆目录的 `workspaceKey` 是两套算法，不保证逐字相同）。不在 `sessionsRoot` 下，因此不进侧栏、不进 `session_search` 索引。为什么每轮一条：请求体是整个会话消息，复用会无限增长、最终爆窗（详细设计 §0）。

---

## 4 频率与执行位置

### 4.1 现状（代码读出来的）

| 动作 | 触发 | 频率上限 | 执行位置 | 要模型 |
| --- | --- | --- | --- | --- |
| 写记忆 | 模型判断该记时调 `memory` 工具 | 无节拍；同一轮连写失败 3 次本回合停写（`index.ts` 的 `FAILED_WRITES_PER_TURN` 与工具入口 `failedWrites` 判定） | 当前会话工具调用 | 是 |
| 回合末复盘 | `dsc/turn-end` 且正常完成 | 默认关；打开后每 `reviewEveryTurns`（默认 10）个实质用户回合（`index.ts` 的 `reviewPrompt` / `dsc/turn-end` 处理器） | 当前会话，`followup` 一轮 | 是 |
| 冷热记账 | 每个 `turn-end` | 每回合 | 同步字符串匹配（`index.ts` 的 `recordTurnUsage`） | 否 |
| 整理 prune | `dsc/session-open` | 每次开会话 | 同步文件搬移（`memory.ts` 的 `pruneCells`） | 否 |

复盘过两道闸：本段直写过记忆就不复盘；用户发言不实质（< 3 词且 < 3 汉字，`index.ts` 的 `substantiveUserBlock`）也不复盘。

### 4.2 现状结论：没有后台

`followup` 只对"有常驻 agent"或"attach 登记过 driver"的会话生效（`packages/agent/index.ts` 的 `followup` 分支）；`services/types.ts` 的 `followup` 注释写明：没有常驻 agent 就写进会话文件等用户回去。`schedule` 插件能定时，但默认关且要求宿主常驻（`packages/schedule/README.md`）。所以现在所有记忆动作都跑在用户会话里。

### 4.3 改后：三张时间表

| 动作 | 触发 | 频率上限 | 执行位置 | 打断用户 |
| --- | --- | --- | --- | --- |
| 写记忆（feedback / remove / replace） | 用户纠正 / 确认 / 删除时 | 无节拍，这几类直写（`feedbackOnly: false` 时任意类型都直写） | 主回合工具调用 | 跟随回合 |
| 写记忆（add 的 fact/reference） | 模型想写时 | 不落盘，进 `.pending.json`；用户明确说「记住」时整批直写 | —— | 无 |
| 做梦 dream | 空闲 ≥ `idleMinutes`（默认 10）且无回合在跑 | 每天 ≤ 4 轮（`dreamMaxPerDay`）、相邻两轮间隔 ≥ 6 小时（`dreamEveryHours`） | **独立后台会话**，不进用户对话 | 无 |
| 回合末复盘 | —— | **默认关**（`reviewEnabled: false`） | —— | 无 |
| 整理 prune | `dsc/session-open` | 每次开会话 | 同步，毫秒级 | 无 |

数字上的对比：一天 100 个回合，改前约 10 轮复盘（都在用户干活时插入），改后最多 4 轮做梦（都在用户离开后跑）。

### 4.4 空闲怎么判

- 起表：插件一被装载就起表（`scheduler.start()`），不等用户先说话。`dsc/turn-start` / `dsc/turn-end` 到达时只 `touch()` 重置空闲计时（`touch` = 取消旧计时器、按 `idleMinutes` 重新挂一个）。
- 停表：只在插件卸载时（`scheduler.stop()`），计时器不取消的话插件都卸了还会再触发一轮。**没有** `dsc/session-open`、`dsc/exit` 这类停表监听。
- "有没有回合在跑"不看单个会话：订阅 `dsc/agent-status`（`packages/agent/index.ts` 发出的跨会话状态点）维护一个 `working` 集合，集合为空才算闲。只看当前会话的 `isRunning` 会漏掉后台队友在跑的情况。**M6 起队友也发这个状态点**（`subagent/index.ts` 的 `emitTeammateStatus`：队友回合起止发 `working` / `idle`，stop / 移除 / 挤出名单 / 卸载也补 idle），忙集合能看见后台队友；残余缺口见详细设计 §17.4 第 12 条。
- 到点再核四道闸门：① `working` 集合为空；② 距上次收尾 ≥ `dreamEveryHours`（任何结局都推进 `lastAt`）；③ 当天轮数未超 `dreamMaxPerDay`；④ 当天连续失败 < 2 次。
- 计时器 `timer.unref?.()`（先例：`packages/tools-default/index.ts` 的 800ms 合并桶），不阻止进程退出；计时本身不落盘，但 `.dreams.json` 里的当天轮数与上次时刻落盘，重启不会把配额刷回去。

### 4.5 成本

一轮做梦 ≈ 1 个会话 + 3~6 次模型请求（消化队列、核对 5 条候选、必要时检索）。每天最多 4 轮。用户可以在插件中心把「做梦器」整包停用（立即生效），或手改 `~/.dsc/plugins.json` 的 `dreamEnabled`（要重启宿主才生效）；关掉后「空闲自动整理」不再发生，记忆的读写不受影响。如果因此退回「回合末复盘」，除了打开 `reviewEnabled`，还要把 `feedbackOnly` 关掉——否则主回合排队的事实没人消化，会一直躺在待沉淀队列里（设置页该字段的说明也写了这条依赖）。

---

## 5 模块设计

### M1 空闲做梦器（新包 `src/packages/memory-dream/`，本期最大一块）

**为什么不塞进 memory 包**：memory 包的职责是"存储 + 注入"，要干净得能单独测。做梦涉及会话生命周期、后台循环、计时器，放进同一个包会让存储层的测试全都要假装有 llm。新包通过 `provide/inject` 拿 memory 服务，符合项目"新功能挂扩展点"的铁律。

**四个文件**

| 文件 | 职责 |
| --- | --- |
| `scheduler.ts`（`DreamScheduler`） | 计时器、四道闸门、当天预算与连续失败熔断；预算计算抽成纯函数 `nextBudget`，供插件与测试共用 |
| `runner.ts`（`runDream`） | 每轮新建 dream 会话、组装 `AgentDeps`、`new MiniAgent`、跑完 `close()`、收尾记账；守卫是「白名单 + 宿主守卫链」组合（M6） |
| `prompt.ts`（`dreamSystemPrompt` / `dreamPrompt`） | 做梦指令正文（回顾 → 核对判定 → 消化队列 → 额度紧时降级 → 建/维护知识库；M6 补 wiki missing 找缺口与旧页 sources 复核两步） |
| `dream-lock.ts`（`withDreamsLock`） | `.dreams.json` 的跨进程锁（M6）：OS 锁优先、不可用时退回 mkdir 锁目录；「读账本 → 追记录 → 更新预算 → 写回」一次锁内完成 |

**驱动方式（详细设计已修正：不 attach）**

`followup` 只对已有常驻 agent 的会话生效，所以要真后台必须自己驱动一轮。仓库里已有同款先例：subagent 包就是 `Session.create` + `new MiniAgent(deps, session)`（`packages/subagent/index.ts` 的 `Session.create` 与 `new MiniAgent`）。

```
Session.create(cwd, dreams/<key>-<ts>.jsonl)  // 每轮一条；不在 sessionsRoot，不进侧栏
  └─ new MiniAgent(deps, session)
      └─ agent.followup(做梦指令)             // 直接调自己持有的 agent，不登记进 agent 服务
          └─ turn/end → session.close()（还写租约）→ 清理旧文件、记台账
```

**为什么不 attach**：`ctx.agent.attach()` 的效果是把会话登记成"可被用户打开的一等会话"（`services/types.ts` 的 `attach`），会让做梦会话出现在侧栏与 `session.open` 里。做梦只需要跑一轮，不需要被打开；审计不靠命令入口，用 `Session.load(file, true, { lease: false })` 只读打开 jsonl（`/dream list` 会打印每轮的会话文件路径）。

**为什么每轮一条会话**：`requestOnce` 把整个会话消息全量发给模型（`packages/session-core/loop.ts` 的 `requestOnce`），而做梦不配 `beforeRequest`（不压缩）。复用一条会话会让上下文无限增长，迟早爆窗。每轮新建、保留最近 30 条最省心。

`AgentDeps` 的六个必填项对应关系（`packages/session-core/loop.ts` 的 `AgentDeps`）：

| deps | 做梦时给什么 |
| --- | --- |
| `route` | `ctx.llm.routeForSession(dreamSession)`；抛错就整轮跳过并记 error |
| `systemPrompt` | 静态做梦指令 + 工作区信息，不拼 AGENTS.md（做梦不需要项目规矩） |
| `tools` | 从 `ctx.tools.list()` 里按白名单筛：基础四件 `memory`、`session_search`、`read`、`grep`，知识库开启时这一轮再加 `wiki`（`runner.ts` 的 `DREAM_TOOL_ALLOW` 与按 `brief.wiki.enabled` 现算的 `allow`） |
| `guards` | 一条「做梦守卫」：白名单先拒未知工具；`memory` / `wiki` 且 `risk: write` 直接放行（只写插件内部数据，过宿主沙箱会按越界写拒）；`read` / `grep` / `session_search` 把会话身份改写成**触发这一轮的宿主会话**再问宿主链（沙箱 / 模式 / 钩子照常判）；其余风险档拒绝；`observe` 走宿主链（遮红生效）。缺 `guards` 服务时退回纯白名单（M6，见详细设计 §17.2.5） |
| `emit` | `usage` 事件 → `appendUsageRecord` 记账（否则做梦花的 token 看不见）；`turn/end` 用来收尾；其余丢弃，**不调 `ctx.transcript`** |
| `stream` | `ctx.llm` 的适配器表，与主会话同一条缝 |

**预算**：单轮最多 `dreamMaxTurns`（默认 6）次模型请求；到数只挂 `overBudget`，下一次 `tool/call` 才 `cancel()`（最终答复不取消、按正常完成收尾）。单轮墙钟 `dreamSeconds`（默认 180 秒）到点取消；候选最多 5 条、待沉淀一次最多给 20 条。用户回来打断记 `aborted`；预算/墙钟截断记 `failed` 并进连续失败熔断（阈值 `DREAM_FUSE_FAILURES = 2`）。

**授权语义（M6，`writeApproval`）**：主回合直写（feedback / remove / replace）才弹审批卡，卡跟发起调用的会话走；入队 add 不弹卡（本来不落盘）。审批开着时做梦轮**记忆格与知识库写入一条都不写、只出报告**（`approvalReports`），待沉淀队列留给用户用 `/memory pending approve <序号>|all` 批准落盘；核对判定 `verdicts` 也只出报告；服务写入口（self-improve 的 `/learnings promote` 那条路）直接拒绝。例外是知识库「90 天未读自动归档」照常执行——只移不删、可恢复。旧口径「做梦轮恒跳过审批卡、想写就写」在 M6 废止，见详细设计 §17.2.2。

**状态与审计**：`/dream list` 列最近 20 轮（时间、工作区、结局、请求数、耗时、会话文件路径、核对计数），`/dream now` 立刻跑一轮（绕过节拍，仍受忙与失败熔断约束）。原设计稿里的 `/memory dreams`、`/memory dreams open`、`/memory dream now` 都不存在：`/memory` 已被记忆包占用，逐轮消息流也没有命令入口——`/dream list` 给出会话文件路径，需要时用 `Session.load(file, true, { lease: false })` 只读打开。

### M2 写记忆降频（改 `memory` 包）

**规则（实现口径，`index.ts` 工具入口的 `feedbackOnly` 分支）**：主回合（`verifying` / `dreaming` 之外的正常回合，`feedbackOnly` 默认开）：

| 操作 | 判定 |
| --- | --- |
| `add`，`type: 'feedback'` | 直写。用户纠正过的东西丢了最贵 |
| `add`，`type: 'fact'` 或 `'reference'` | 入 `.pending.json`，工具回「已记入待沉淀队列」，做梦时落盘 |
| `replace`（任意 type） | 直写（实现偏离设计稿：入队会丢掉 `old_text`，把「改写」退化成「新增」，见详细设计 §12.3） |
| `remove` | 直写（删是纠错的一部分） |
| 用户在同一条消息里明确说"记住/记下来" | 整批直写（`explicit` 判定走 `explicitTurnOf`） |

**实现落点**：

- `index.ts` 的工具入口：`feedbackOnly` 判定早于审批与 `applyMemoryOperations`；直写堆与入队堆分开回话（混合批次先说写了什么、再说排了几条）。
- 新文件 `memory-pending.ts`：`appendPending(cwd, items)` / `removePending(cwd, ids)` / `readPending(cwd, limit?)`，上限 200 条 / 30 天，过期自动丢；读改写走 `memory-lock.ts` 的文件锁。
- **批准落盘（M6）**：`/memory pending approve <序号>|all` 把队列条目整批走 `applyMemoryOperations`（全成或全败），成功后按 id 删队列、出处记 `source: 'user'`、重算快照；失败时队列一条不动。审批开着时这是与主回合审批卡并列的第二条「用户在场」写入口（详细设计 §17.2.2）。
- 工具描述（`index.ts` 的 `memoryTool.description`）已同步：说明"主回合只直接记 feedback / 删除 / 改写，其余 add 进队列"。
- **策略入队不许计进 `failedWrites`**（`index.ts` 工具入口把它们分开：入队是正常路径，只有真正落盘失败才累加）。三次熔断的常量是 `FAILED_WRITES_PER_TURN`。
- **做梦写入不许挂"记忆副本已过期"提醒**：只有前台会话自己写入才 `staleNotes.set(scope.sessionId, STALE_NOTE)`；做梦/脚本写入静默重算（`rebuild()` 不挂提醒）。
- `explicit` 的判定用 `ctx.agent.sessionById(scope.sessionId)` 取那条会话的 `lastUserText`（`core/transcript-text.ts` 的 `lastUserText`），不能用 `ctx.session.current()`——后台会话调用时会取错人。

**回合末复盘**：默认 `reviewEnabled: false`（`DEFAULT_MEMORY_CONFIG`）。保留开关给"不想开后台做梦"的人；M2 没有实现「复盘只做 pending 粗筛」，设置文案改为明说依赖做梦器 + `/memory show` 显示队列条数（详细设计 §12.3 第 2 条）。

### M3 出处 + 核对（做梦轮的第二阶段）

**3.1 出处**：`contract/memory.ts` 的 `WriteOptions` 加可选 `origin`：

```ts
origin?: { sessionId: string; file: string; at: number; source: 'dream' | 'agent' | 'user' }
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

**3.4 硬闸门**：新增 `dreaming` 标志（做梦轮专用）。做梦轮里：只放行候选集条目的 `replace` / `remove`，越界直接拒；`add` 不受此限（消化 pending 时要新增）。任何 `remove` 由写事务把原样条目追加进 `.archive.md`（M6 起归档在写盘成功后、同一次写事务内完成；`writeApproval` 开着时这一轮整轮只出报告、一条都不落盘，见 §5 M1 的授权语义）。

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
| 指针格式 | 整行 `^详见\s+(notes\|wiki)\/([^\s/\\]+)\.md\s+——\s*(.+)$`（先 trim；`——` 是两个 U+2014）；slug 限 `[A-Za-z0-9\u4e00-\u9fff][A-Za-z0-9\u4e00-\u9fff_-]{0,63}`；摘要 trim 后非空且 ≤ 120 字；整行 ≤ 160 字，超了按普通正文处理（不降级）。常量在 `memory-demote.ts` 的 `POINTER_MAX_CHARS` / `DEMOTE_MAX_SUMMARY` / `DEMOTE_MIN_CHARS` / `DEFAULT_DEMOTE_AT_PERCENT` |
| 存储 | `~/.dsc/memory/notes/<slug>.md`，全局一份（不分工作区）；正文是旧条目去掉类型前缀后的全文；文件不存在才原子写（同目录 tmp + rename），已有同内容幂等成功、不同内容拒绝，绝不覆盖（`memory-demote.ts` 的 `writeNotesBody`） |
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

受 `wikiInjectLines`（默认 30 行）约束，按"被 `read` 过的次数"排序截断。**实现是 `memory-wiki.ts` 的 `readWikiIndexLines` 独立截断**：截断行数与省略行都计入 `wikiInjectLines`，不跟三格记忆共用 200 行 / 25K 字预算（M5 落地口径，见详细设计 §15.2）。

#### 5.3 谁写、什么时候写

只有做梦轮写，主回合不写（主回合的 `add` fact 只入待沉淀队列，更不该建页）。做梦轮第 ③ 阶段：

| 动作 | 条件 | 预算 |
| --- | --- | --- |
| 建页 | 同一主题在 ≥ 2 个来源里出现，且索引里还没有对应页 | 每轮最多 `wikiPagesPerDream`（默认 2）页 |
| 改页 | 核对发现页里的结论与来源不符 | 计入同一预算 |
| 并页 | 两页主题重叠 | 设计意图是「不占预算、每轮最多 1 次」；**实际没有 `merge` 动作**，并页 = write 一页 + archive 另一页，占同一轮预算（见本节末「实现后的实际口径」） |
| 归档 | 页面 90 天没被 `read` 也没被记忆指针引用 | M5 只有模型主动调 `wiki archive`（每轮最多 5 页）；M6 补上自动判据：只归「从未读过且 `updated` 超过 90 天」的页、跳过被活页 `links` 引用的页、单次最多 3 页 |

> 上面是设计意图。M5 实际落地与它有三处偏离（并页无专项动作、索引独立预算、归档判据），其中归档判据在 M6 补上（只归从未读过且 90 天没更新的页）；以本节末表格与详细设计 §15 / §17.2.4 为准。

#### 5.4 工具

新增工具 `wiki`，六个动作（`write` / `archive` 只在做梦轮；审批开着时做梦轮这两个动作也只出报告）：

| 动作 | 入参 | 校验 |
| --- | --- | --- |
| `write` | slug、title、sources[]、links[]、正文 | sources ≥ 2；links 目标必须存在；正文 ≤ 8 KB；过 `scanThreat` |
| `read` | slug | 返回正文 + 出处 |
| `list` | 前缀 / 全部 | 标题 + 摘要 + 大小 |
| `archive` | slug | 只移不删 |
| `stat` | —— | 页数、总字节、索引占用、坏页、归档数 |
| `missing` | —— | 只读：被 `links` 引用但不存在的页（按引用次数降序，最多 20 条） |

`write` 走与 `applyMemoryOperations` 同一套安全模型：全成或全败、指纹防外部改动、失败回吐现状（照搬 `memory.ts` 的 `planOperations` / `applyMemoryOperations` 结构）。写页时把索引重算并挂一次性过期提醒（`index.ts` 的尾部投影已有形状）。

#### 5.5 三道刹车（直接对着文章的反例设计）

| 刹车 | 值 | 防的是 |
| --- | --- | --- |
| 单源不建页 | `sources ≥ 2` | 文章里"单文档就能检索的题没有增益" |
| 总量上限 | `wikiMaxPages` 200 页、`wikiTotalBytes` 512 KB | 文章里 wiki 长到 203 KB 比原文还大 |
| 索引上限 | 30 行注入 | 顶层注入膨胀，挤压 AGENTS.md 与三格记忆 |

超限时的行为（实际）：达上限直接拒建，并回吐"现在最像的 3 页"（`similarPages`），让模型自己去合并或归档；没有「先自动合并」这一层。M6 加的 90 天自动归档是独立的维护动作（`beginDream` 与 `/memory wiki stat` 触发，只归从未读过的旧页、单次最多 3 页），不在「写页被拒」这条路径里。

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
| `wiki-missing` 候选档 | M6 不做成候选档（页与记忆条目没有稳定映射），改成只读的 `wiki action:'missing'` 死链清单与 `/memory wiki missing`（D9 / 详细设计 §17.2.4） |
| 归档没有自动判据（M5） | M6 补「90 天未读自动归档」：只归从未读过、有效更新时间超过 90 天的页；跳过被活页 `links` 引用的页；单次最多 3 页；不计入每轮写页 / 归档预算，审批开着也执行（它只移不删） |
| 坏页 `.bak` 会无限累积（M5 已知限制） | M6 加「每页最多 3 份」上限（毫秒命名不变，超出的按 mtime 删最旧） |
| 短路径工作区键折叠碰撞（M5 已知限制） | M6 给短路径键加 8 位哈希消歧；旧键目录存在时继续用它做兼容读，升级前已共存的碰撞目录不迁移 |

---

## 6 数据与兼容

| 变更 | 兼容性 |
| --- | --- |
| `WriteOptions.origin`（可选） | 老调用方不传，行为不变 |
| `.pending.json`、`.origin.json`、`.verify.json`、`.dreams.json`（新点号文件） | 不迁移；缺失 = 空表；不参与注入 |
| `dreams/<key>-<ts>.jsonl` | **每轮一条**，保留最近 30 条；不在 `sessionsRoot`，不进侧栏、不进检索索引 |
| `wiki/<workspaceKey>/*.md`、`wiki/.archive/` | 新目录；页面带 `sources` / `links` 头部；不进 `session_search` 索引 |
| `MemoryService` 契约 | **只加 3 个方法**：`beginDream` / `endDream` / `dreams`。做梦器拿不到 `write` / `prune`，写入一律由模型经 `memory` 工具完成。**M6 零契约改动**：审批闸加在 `write` 的实现里（`writeApproval` 开着时返回 `ok:false`），不扩签名 |
| 记忆正文格式 | 一个字都不改，`splitEntries` / `parseEntry` 不动 |
| 写入落盘方式（M6） | 三格与 `.archive.md`、`clearCell` / `pruneCells` / `.eval.json` 全部改成「同目录临时文件 + rename」原子替换；跨格批量是「写 tmp 前先 precheck 全部目标，任一只读整批不写；全部写 tmp 再逐个 rename」，不是事务（崩溃仍会半批，回执会点名已落地格子并说明删掉的条目没补归档） |
| 外部手改副本 `.bak`（M6） | 命名从 `.bak.<秒>` 改成 `.bak.<13 位毫秒>`，同毫秒撞名按 `-1` / `-2` 顺延；源文件已被外部删除时不再造空副本，回执直说「没有可留的副本」 |
| `notes/.archive/`（M6） | 孤儿 notes 回收的落点（只移不删）；回收判据是「没有任何记忆文件提到 `notes/<slug>.md` 且 mtime 超过 30 天」，只在用户显式整理时触发（`/memory prune`、设置页「现在整理一次」） |
| `.dreams.json` 跨进程锁（M6） | 记录与预算在一次 `withDreamsLock` 内读完改写，临时文件 + rename 写回；两个宿主同时做梦不再互相覆盖 |
| 知识库目录键（M6） | 短路径（flat ≤ 48）用「旧键 + 8 位哈希」消歧；旧键目录存在时继续用它做兼容读；已共存的折叠碰撞目录不迁移 |
| 注入缓存（M6） | 快照缓存命中前比对三格文件指纹（`mtimeMs:size`），外部手改会被发现并只重建该工作区；同毫秒同尺寸改写仍会漏检 |
| 设置页（`memory` 分区）字段 | 实际 19 项与默认值：`enabled`（true）、`userProfile`（true）、`workspace`（true）、`globalLimit`（2200）、`userLimit`（1375）、`workspaceLimit`（2200）、`writeApproval`（false）、`feedbackOnly`（**true**）、`reviewEnabled`（**false**）、`reviewEveryTurns`（10）、`pruneEnabled`（true）、`pruneAfterDays`（60）、`demoteAtPercent`（90，0 = 关）、`wikiEnabled`（**false**，先人工验证）、`wikiMaxPages`（200）、`wikiTotalBytes`（512 KB）、`wikiMaxPageBytes`（8 KB）、`wikiInjectLines`（30）、`wikiPagesPerDream`（2）。`feedbackOnly` 就是原设计稿里的 `writePolicy`，实际是布尔值，**全仓没有 `writePolicy` 这个字段**。同步 `locale/ui.zh.json`、`locale/ui.en.json` |
| `writeApproval` 的真实语义（M6） | 默认仍 false，字段与默认值不变，变的是行为口径：开着时只有**主回合直写**（feedback / remove / replace）弹审批卡，入队 add 不弹；做梦轮的记忆格与知识库写入只出报告，队列留给 `/memory pending approve <序号>|all`；核对判定 `verdicts` 也只出报告；服务写入口（`/learnings promote` 那条路）拒绝；知识库 90 天未读自动归档照常执行（只移不删、不新增内容） |
| 做梦器配置（只有 `plugins.json`，无设置分区） | `dreamEnabled`（true）、`idleMinutes`（10）、`dreamEveryHours`（6）、`dreamMaxPerDay`（4）、`dreamMaxTurns`（6）、`dreamSeconds`（180）。memory-dream 包没有 `settingsSection`，这些值只能手改 `~/.dsc/plugins.json` |
| 注入预算配置 | 未新增设置项：`maxIndexLines`（200）、`maxIndexChars`（25,000）沿用原值，但现在按**最终文本硬上限**执行（含标题、分隔线与截断说明） |

---

## 7 后台实现的三个选项

| 选项 | 做法 | 代价 | 结论 |
| --- | --- | --- | --- |
| 甲 | 空闲时把做梦回合投进**当前会话** | 最省，半天；仍写进用户对话，"真后台"打折扣 | 降级方案 |
| **乙** | **新包 + 独立 dream 会话 + `MiniAgent`（不 attach）** | 3~4 天；`AgentDeps` 组装约 100 行，要跟 agent 包的组装保持同步（漂移风险） | **推荐**：subagent 已有同款先例 |
| 丙 | 把"后台回合"下沉成 runtime 服务（`ctx.background.run(...)`） | 一周以上，动 `services/types.ts` 契约，验收面最大 | 留作后续收敛 |

选乙的理由：不碰 runtime 契约，复用已验证的驱动方式；**不 attach**，做梦会话不进侧栏、不被 `session.open` 打开（只读审计用 `Session.load(file, true, { lease: false })`）。丙是乙稳定之后的收敛方向，不是第一期该干的事。

---

## 8 分批与验收

| 批次 | 内容 | 验收命令（全部要贴退出码） |
| --- | --- | --- |
| M1 | 空闲做梦器骨架（计时 + 会话 + 驱动 + 预算） | `pnpm run build`；`pnpm run check:plugin`；新增 `scripts/memory-dream-test.mjs`：临时 HOME，假时钟触发一次，断言 dream 会话落盘、模型收到指令、退出后计时器不再跑 |
| M2 | 写记忆降频 + pending 队列 | 上述 + 探针断言：add 的 fact 入队、feedback / replace / remove 直写、`explicit` 放行、队列上限淘汰 |
| M3 | 出处 + 核对 | 上述 + 三种判定用例 + 越界操作被拒 + 冷却期生效 |
| M4 | 指针降级 | 上述 + 90% 时 replace 落 `notes/`、指针行注入、`read` 能取回正文 |
| M5 | 结构化知识库（页面 + 链接 + 索引 + 三道刹车） | 上述 + `scripts/memory-wiki-test.mjs`：单源建页被拒、死链被拒、超 8 KB 被拒、200 页上限后拒建并回吐候选、索引 ≤ 30 行、归档只移不删 |
| M6 | 数据完整性旧账 + 审批真实语义 + 知识库维护（死链 / 90 天自动归档 / `.bak` 上限 / 工作区键）+ 做梦守卫链与账本锁 + 队友忙集合 + 注入缓存指纹 | 上述 + 新增 `scripts/memory-m6-test.mjs`：20 条端到端断言（原子写、半批回执、归档事务、E1 拆字、`.eval.json` / `.dreams.json` 双进程锁、缓存指纹、审批只出报告与 `pending approve`、wiki missing、90 天自动归档、坏页 `.bak` 上限、notes 回收、守卫链） |

探针沿用 `tests/integration/memory-parity.int.spec.ts` 的写法：真内核 + 临时 HOME + 临时 git 工作区，不碰真实 `~/.dsc`。

手工验收：`/memory show`（条目、额度、队列条数、核对统计）、`/memory eval`（死重、引用率、核对覆盖率、错记率）、`/memory pending`（待沉淀队列内容）、`/memory pending approve <序号>|all`（审批开着时把队列条目批准落盘）、`/dream list`（做梦历史，含会话文件路径）、`/dream now`（手动跑一轮）、`/memory wiki stat|list|missing`（页面数、总字节、索引占用、死链清单）。

M5 额外一道效果验收（不做完不开默认）：拿本仓库 3~5 个跨文件问题，先只用 `grep` 答，再开知识库答，比答对率与 token 花费。达不到"跨来源题更好"，`wikiEnabled` 就保持 false。

---

## 9 风险与回退

| 风险 | 缓解 | 回退 |
| --- | --- | --- |
| 后台做梦烧钱 | 空闲 10 分钟 + 每天 4 轮 + 单轮 6 次请求 + 候选 5 条；预算到数只挂标记、下一次 `tool/call` 才取消；预算/墙钟截断记 `failed`，连续 2 轮失败当天熔断 | `dreamEnabled: false`，并打开 `reviewEnabled` 回旧模式 |
| 做梦时用户回来抢资源 | 下次 `dsc/turn-start` 到达即 `agent.cancel()`（记 `aborted`：不计轮次、不算失败，但推进 `lastAt`） | 无需回退 |
| `AgentDeps` 组装跟主 agent 漂移 | 组装代码只依赖 `packages/session-core/loop.ts` 的接口，不复制主 agent 的提示词与工具逻辑；探针断言工具白名单（基础四件 + 知识库开着时的 `wiki`） | 删掉 memory-dream 包即完全无损 |
| 做梦会话泄漏（文件越攒越多） | **每轮新建一条** `dreams/<key>-<ts>.jsonl`，只留最近 `DREAM_SESSION_FILES_KEEP`（30）条；截断时连会话文件旁的 `.lock` 锚点与孤儿锁一起清（`runner.ts` 的 `trimDreamFiles`） | 删 `~/.dsc/memory/dreams/` |
| pending 队列丢信息 | 入队成功只回「已记入待沉淀队列（队列现在 N 条）」、不回原文；入队前预检（过 `scanThreat`、单条 ≤ `min(格子上限, 1000)` 字），不过就整批拒并说清；队列写盘失败会明说「没记下，请写进回话」；队列 200 条上限 / 30 天过期 | 无需回退 |
| 核对轮乱删记忆 | 只准动候选集（最多 5 条）；所有删除（主回合 / 设置页 / 做梦轮）都由写事务在写盘成功后把原条目追加进 `.archive.md`；审批开着时做梦轮只出报告、一条不写（M6 口径） | 关 M3 |
| **知识库膨胀**（文章的反例：203 KB 比原文 115 KB 还大） | 单源不建页 + 200 页 / 512 KB 硬上限 + 每轮写页 ≤ `wikiPagesPerDream`（默认 2）；M6 补「90 天未读自动归档」：只归从未读过、超过 90 天的页，跳过被活页 `links` 引用的页，单次最多 3 页（只移不删） | `wikiEnabled: false`，页面原样留在盘上，删目录也无损 |
| 知识库写错、以讹传讹 | 每页必须写出处（`sources ≥ 2`）；写/改页时过安检并校验 links；读页时按台账 sha256 检测外部改动、坏页拒改；M6 补 `wiki missing` 死链清单与「旧页按 sources 复核」的做梦提示词，但仍没有「把页当候选核对」的自动判定 | 同上 |
| 索引挤占注入预算 | 索引走**独立预算** `wikiInjectLines`（默认 30 行，含「还有 N 页没列」省略行），按 `.wiki.json` 读次数排序截断；不跟三格记忆共用 200 行 / 25,000 字 | 调小 `wikiInjectLines` |
| 两个宿主同时写记忆/台账丢更新 | `memory-lock.ts`：目标文件旁 `<file>.lock` 目录原子抢占，等锁 2 秒、15ms 轮询、10 秒判陈旧；三格、`.archive.md`、`.usage.json`、`.pending.json`、`.origin.json`、`.verify.json` 的读改写都在锁内；M6 把 `notes/` 写盘、`.eval.json` 与做梦账本 `.dreams.json` 也纳入锁（做梦账本用 `dream-lock.ts`，OS 锁优先 + mkdir 兜底），拿不到锁就回 `ok:false`（不覆盖）。知识库台账 / 页面仍无跨进程锁 | 无（失败可重试） |
| 做梦会话上下文爆窗 | 每轮新建会话 + 单轮 6 次请求 + 180 秒上限；不配 `onContextOverflow`，爆了直接放弃这轮 | 无需回退 |
| 用户体验被"副本过期"提醒打扰 | 做梦写入静默重算，只有前台会话自己写入才挂提醒（详细设计 §0.1） | 无需回退 |
| 策略拒写误触发熔断 | 入队走独立分支，不累加 `failedWrites`（详细设计 §0.1） | 无需回退 |
| 注入内容绕过安检 | `scanThreat` 先剥掉正常书写里合法的连接 / 组合记号（ZWJ、ZWNJ、`Mn` / `Mc` / `Me`），再查不可见 / 格式字符（`\p{Cf}` + Hangul filler），最后在 NFKC + 折行后的文本上跑规则；回执、做梦视图、`wiki read` 三个出口逐条过安检，不过的换 `[BLOCKED…]` 标记。空格 / 普通字母拆词仍可能绕过，安检不承诺穷尽（详细设计 §17.4 第 5 条） | 无需回退 |
| 后台队友在跑时做梦抢模型 | M6 起 `subagent` 在队友回合起止发 `dsc/agent-status`（working / idle），stop / 移除 / 挤出名单 / 卸载也补 idle，做梦的忙闸能看见队友；残余是 stop 后的毫秒级假空闲与父会话状态点（详细设计 §17.4 第 12 条） | 无 |

---

## 10 决策记录

| 编号 | 问题 | 结论 | 落点 |
| --- | --- | --- | --- |
| D1 | 自动核对默认关还是开 | 默认开（已并入做梦轮，不再是独立回合） | `dreamEnabled: true` + 三条件闸门 |
| D2 | 核对轮改记忆的边界 | 只准动候选集里的条目 | `dreaming` 标志 + 候选指纹比对 |
| D3 | 指针降级做不做 | 做 | `memory-demote.ts`，`demoteAtPercent` 90 |
| D4 | 做梦放后台还是放会话里 | **真后台：独立 dream 会话** | 新包 `memory-dream`（方案乙） |
| D5 | 写记忆降频怎么做 | **主回合只直接记 feedback / remove / replace，其余 add 进队列**；回合末复盘默认关 | `feedbackOnly: true`、`reviewEnabled: false` |
| D6 | 要不要结构化知识库 | **要，但默认关、先验证** | `memory-wiki.ts` + `wiki` 工具；三道刹车：单源不建页、200 页/512 KB、索引 30 行；`wikiEnabled` 默认 false，跑完 M5 的效果验收再开 |

遗留待定（不阻塞开工）：

- `idleMinutes` 取 10 还是 15：先 10，观察做梦轮次与 `/memory eval` 的死重变化再调。
- 做梦轮要不要读"最近 7 天会话摘要"自由补漏（成本高、收益未验证）：先只做队列 + 核对，`dreamBrowse` 留空。
- `dreams/` 里的会话要不要进 `session_search` 索引：倾向不进（机器痕迹不该污染回忆）。
- 知识库的"来源"能不能指会话而不是文件（文章里 wiki 是从文档语料建的，numa 的语料一半是对话）：先只认文件路径；会话来源留到 M5 效果验收后再定。
- 知识库要不要给 `session_search` 侧一个入口（搜 wiki）：倾向不给，模型直接 `grep wiki/` 就够。

---

## 11 实施状态（2026-11-24 审计修复后更新）

| 决策 | 状态 | 说明 |
| --- | --- | --- |
| D1 自动核对默认开 | **已完成（M3）** | 做梦器默认开、空闲触发；`beginDream` 现在给候选集（`stale` > `dead-weight` > `fresh`，核对过的 7 天内不再给，最多 5 条），模型用 `verdicts` 给确认/纠正/删除判定 |
| D2 只准动候选集里的条目 | **已完成（M3）** | 做梦轮 `replace`/`remove` 必须唯一命中开工快照、且指纹在这一轮候选集里，越界拒绝并列出候选；`add` 仍只准消化待沉淀队列 |
| D3 指针降级 | **已完成（M4）** | `memory-demote.ts` 管指针格式 / slug / notes 原子写；`planOperations` 七道闸门 + 近失指针守卫 + `applyMemoryOperations` 先写 notes 后写格子；`demoteAtPercent` 默认 90、0 = 关；候选多一档 `demote`（组 0）；设置页与 zh/en 文案落地；复审修订见 §14.7 |
| D4 真后台独立 dream 会话 | **已落地** | 新包 `src/packages/memory-dream/`，每轮新建会话、留最近 30 条 |
| D5 写记忆降频 | **已完成（M2）** | 主回合直写 feedback / remove / replace / 用户明确要求记的；其余 add 入 `.pending.json`，做梦时消化；复盘默认关 |
| D6 结构化知识库 | **已完成（M5，默认关；M6 补维护动作）** | `memory-wiki.ts` 存储层 + `wiki` 工具（write/read/list/archive/stat/missing）+ 尾部索引注入 + 做梦第 5 步与动态 allowlist + `/memory wiki stat\|list\|missing` + 设置页六项；`wikiEnabled` 默认 false，先跑 §M5 的人工效果验收再决定要不要默认开。M6 补 90 天未读自动归档、坏页 `.bak` 上限与工作区键消歧。实现口径与已知限制见详细设计 §15 与 §17 |

阶段进度：M1 完成（9 个提交、15 条探针）、M2 完成（4 个提交，探针扩到 20 条）、M3 完成（8 个实现/测试提交 + 复审修订与文档回写；集成探针 20 → 31 条全绿，120 条单测全过，终审 PASS / 0 条必须改）、M4 完成（6 个实现/测试提交 + 2 次文档回写，含复审 R1/R2 修订；集成探针 31 → 37 条全绿，单测 120 → 151 条全过，含 `demote.spec.ts` 31 条）、M5 完成（A 存储层 + B 接线共 10 个实现/测试提交 + 测试代理 2 个探针/回归提交 + 2 次文档回写；单测 151 → 213 条全过，集成探针 37 条全绿，新增 `memory-wiki-test.mjs` 14 条全绿，`check-core` 19/19 通过）、**M6 完成**（数据链路旧账 / 做梦器守卫 / 注入缓存与审批语义三批开发 + 两轮复审修复 + 复测 + 收尾 7 条修复，开发 / 复审 / 复测 / 收尾共 52 个提交（不含文档批）；新增 `memory-m6-test.mjs` 20 条探针全绿，单测目标面 19 个文件 / 368 条全过，`check-core` 21/21）。分段与验收口径见 §8；实际落地清单与已知限制见详细设计 §11（M1）、§12（M2）、§13（M3，复审修订见 §13.6）、§14（M4，复审修订见 §14.7）、§15（M5）与 §17（M6，已知限制见 §17.4）。

**审计修复（2026-11-24）**：M1–M5 完成后做了一轮独立审计（16 条 P0：11 条代码 + 5 条文档，另加 20 条 P1），代码 P0 已全部修完并合并到分支 `feat/memory-audit-fix`（F1 数据安全 `4add43e5`、F2 注入与泄漏 `4cb9bef9`、F3 成本护栏 `ab56cc3f`）：

- **A1 / A2 / A4 / E1 / E2**（F1）：prune 的陈旧判定改成「最后被引用 / 被注入 / 文件 mtime」三者取大；删除（主回合、设置页、做梦轮）一律按差集归档；`replace` 与同格另一条逐字相同时整批拒；`scanThreat` 归一化 + 两条新规则；三格与四份台账加跨进程文件锁 `memory-lock.ts`。
- **A3 / A2 / E3 / B1 / B3**（F2）：`operations` 数组项认 `target` 别名；被拦内容在工具回执、做梦视图、`wiki read` 三通道换成 `[BLOCKED…]`；尾部注入按请求所属会话的 `cwd` 取快照；总开关关掉时 `beginDream` 不给料（做梦轮直接跳过，不白烧）。
- **C1 / C2**（F3）：请求数到 `maxTurns` 只挂标记、下一次 `tool/call` 才取消（最终答复按正常完成）；取消来源分 `user` / `budget` / `wall`，用户打断记 `aborted`、预算/墙钟截断记 `failed` 并进连续失败熔断；`aborted` 也推进 `lastAt`。

逐条改法、回归断言与遗留限制见详细设计 §16；本次同时修正了本文档 §1/§4/§5/§6/§8/§9/§10 的过期行号、不存在的 `writePolicy` 与 `/memory dreams` 类命令。

**M6（2026-11-24，落地）**：M5 之后的一轮「把旧账清掉、把授权语义改准、把该接的线接上」的收口，零契约改动、功能包之间不互相依赖。四条主线：① 数据完整性——三格与归档 / 清空 / 整理 / `.eval.json` 改原子写，写 tmp 前先 precheck 全部目标（任一格只读整批不写），删除归档进写事务，整理改「先写 keep、成功后归档」（写失败不归档并在回执如实说），`.bak` 改毫秒命名且不造假副本，A4 查重扩到正文且拒绝话术给可执行出路，notes 幂等刷新 mtime、孤儿回收落点用尽时不移不覆盖；② 审批真实语义——主回合直写才弹卡，做梦轮只出报告、队列交给 `/memory pending approve`，服务写入口拒绝，知识库写入同口径，90 天自动归档例外；③ 知识库 M6——`wiki missing` 死链清单、90 天未读自动归档（跳过被活页 links 引用的页）、坏页 `.bak` 上限、工作区键消歧且兼容旧目录；④ 做梦器——只读工具接宿主守卫链、`.dreams.json` 跨进程锁、后台队友进忙集合、提示词补 wiki missing 与旧页复核两步。交付后又做了二次复审的 7 条收尾修复（评估读数没落盘时回执照实说、批量写 precheck、整理调序、半批归档缺口、notes 落点用尽、死变量清理、A4 话术）。门禁与探针数字见详细设计 §17.3，已知限制见 §17.4；本次同时把 §1/§3/§4/§5/§6/§8/§9 与两个包 README 按这些事实回写。
