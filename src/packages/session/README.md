# session（会话）

一句话：session 包管「当前是哪个会话」这件事——从 jsonl 读历史、往 jsonl 追加消息，以及会话库的归档、恢复、删除、改名、置顶与分叉。

## Model Experience（模型体验）

- 不注册工具、不注册命令、不注册提示词块：本包只 provide `session` 服务（index.ts:419）。
- 模型这一轮看到的历史来自 `ctx.session.current().messages`，那份历史是 jsonl 逐行重放出来的（core/session.ts:3-4）。
- 会话级状态条目也走它：`appendState('model'|'todos'|'goal'|…)` 写进 jsonl，恢复会话时用 `state(id)` 读回（读端例子见 llm/index.ts:71、todo/index.ts:100-101）。
- 换会话只从这里广播：`ctx.emit('dsc/session-open', …)` 一发（index.ts:145、370），提示词里的工作目录与环境快照跟着换。
- 本包只交出 `messages` 与 `meta.cwd`，把它们拼成一次请求的是 `agent` 循环（agent/index.ts:53 同时 inject llm、compact、prompt）。
- 停用之后，模型侧没有历史可发：`ctx.session` 不存在，声明 `inject: ['session']` 的包大面积挂不上（如 llm/index.ts:53、todo/index.ts:96）。

## 会话目录（侧栏读的就是它）

- 列表不是「每次扫盘的结果数组」，而是一份目录（[catalog.ts](catalog.ts)）：扫盘成功才**合并**（`applyScan`），当前会话另外 `hold` 一行。
- 扫不到的**已确认**行会被删（外部删了文件，侧栏不该还留着）；扫不到的**本地行**不删。这个区别就是 2026-12-07 那次「发着消息的会话在侧栏消失一轮」的修法：`Session.write()` 先置 `metaWritten`，`streamFor()` 里的 `createWriteStream` 才异步打开文件（core/session.ts:1431、1451），窗口期里 `persisted` 已是真、磁盘上还读不到它。
- 同一时刻最多一条本地行；切走时 `releasePlaceholders()` 清掉（点几次不堆几行）。
- `unsaved` 与 dsh 的 `blank` 同向：只在「一句都没说」时为真，第一条消息被接受（`dsc/turn-start`）就翻掉，之后只降不升（index.ts:405-416）。
- 队友的运行记录（`meta.origin === 'subagent'`）不进侧栏：扫盘过滤在 core/session.ts:1557，`hold` 这边再挡一次（index.ts:81-90）。

## Known Limitations（已知限制）

- 不承诺同一个 jsonl 能被两个进程同时写：常驻 agent 攥着写租约，`open()` 遇到它攥着的会话时复用实例，而不是再 load 一份（index.ts:131-138）。
- 会话打开失败只发一条通知，不重试也不回滚到上一条（index.ts:146-148）。
- 归档正在看的会话会先切到一条新会话再挪文件；永久删除仍拒绝当前会话（index.ts:198-206、262-265）。
- 编辑历史（rewind）只作用于当前会话，且这一轮还在跑时拒绝（index.ts:321-326）。
- 扫盘整个失败时目录原样不动、只发一条通知（index.ts:170-172）——一次读盘出错不等于所有会话都没了。
- 与 dsh 同族能力的差异：行级删除由「扫盘缺失」与显式 `drop()` 共同决定，没有 dsh 那套 session registry 事件；空会话只会存在一条（dsh 允许多条 blank 并存）。

## 行与开关

- 行 id `session`，包名 `@pneuma/session`，order 20。
- resolution 是 pinned：应用安装目录里的这一份优先（core/plugin-loader.ts:1306-1312）。
- 默认开：cordis.patch.yml 里没有 `disabled`。
- inject 为空：本包不依赖其它服务，只 provide `session`（index.ts:50-56）。
- 启动参数由宿主给 `{ resumeSessionPath, cwd }`（host/kernel.ts:47）；`resumeSessionPath` 为 `'auto'` 表示沿用上次的会话指针（index.ts:62）。
