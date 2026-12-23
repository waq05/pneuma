# 模式（Agent 预设）

一个**模式**决定三件事：模型是谁（提示词）、手上有什么（工具目录）、被叮嘱了什么（要摘掉哪些骨架提示段）。
它在 dsc 里有三个入口：设置 → 模式（图形编辑）、输入框下方那颗旋钮（切换）、`/preset <名字>`（命令）。

模式就是一个文件：`~/.dsc/presets/<名字>.md`。**形状和 `~/.dsc/agents/<名字>.md`（队友角色）一模一样**，
会写角色就会写模式。

```markdown
---
name: review                    # 模式标识，小写字母数字连字符（缺省取文件名）
label: 代码审查模式               # 界面上的显示名（缺省取 name）
description: 只读地找漏洞与测试缺口，每条结论给「文件名:行号」
tools: read, glob, grep, bash   # 工具白名单（不写 = 全量；写 none = 一个工具都不给）
deny: plugin_manager            # 工具黑名单（可选：列出来的工具这个模式看不见）
drop: tool-rules                # 要去掉的骨架提示段（可选，名单见下）
---

你专门找问题，不夸方案。先列出这个方案成立的隐含假设，逐条问「如果不成立会怎样」……
```

正文就是这个模式**追加**进系统提示的那段话（排在「做事方式」之后、「工具规范」之前）。

## 出厂自带的四个

| 标识 | 界面名 | 工具 | 一句话 |
|---|---|---|---|
| `standard` | 标准模式 | 全量 | 处理代码、文件和资料；提示词与出厂完全一致（默认档） |
| `ptc` | PTC 模式 | 全量 − `plugin_manager` + `run_code` | 在标准能力之上加 `run_code`：批量任务写一段脚本调工具，在代码里筛选汇总（原生工具照旧可用） |
| `minimal` | 极简模式 | `shell` + `read_image` | 只给一条常驻 shell（Windows 上是 PowerShell，状态跨调用保留，对齐 dsh 的 persistent-pwsh）与读图；`replace: true`，系统提示里只有这一段正文（AGENTS.md 也不进），用来对照模型的基础表现 |
| `maker` | 创造模式 | 全量 + `runtime_api` | 在标准能力之上加运行时只读查询：给自己加模式、给 dsc 写插件 |

四个档的顺序跟 dsh 的 preset order 一致（standard → ptc → minimal → maker，`cordis` 是 `maker` 的别名），自定义档排在后面。

四个文件第一次启动时写出到 `~/.dsc/presets/`，**已存在的一律不覆盖**——你改过的一直是你的。
内置四个删不掉（删了下次启动又会长回来），想改就直接编辑它。

## 可以去掉哪些提示段

`drop` 只认这四个（`packages/config-core/presets.ts` 的 `DROPPABLE_SECTIONS`）：

| id | 是什么 |
|---|---|
| `behavior` | 做事方式（先看代码再动手、破坏性操作先警告、改完要自查…） |
| `tool-rules` | 工具使用规范（哪个工具干什么、别拿 shell 当万能） |
| `instructions` | 项目说明书（AGENTS.md / CLAUDE.md） |
| `skills` | 技能目录（`<available_skills>`） |

`identity`（中文与称呼约定）与 `environment`（日期、平台、git 分支这些事实）**不在名单里**：
前者是产品约定，后者是事实，都不该被一个模式抹掉。

要去掉 `identity` 和**全部插件贡献段**（沙箱说明、协作模式条款、技能目录…），用
`replace: true`：正文替换整个系统提示，只留这段正文——**AGENTS.md 也不进**。极简档走的就是这条路
（对齐 dsh `minimal` 的 `complete: true` + `includeRuntimeContext: false`，它连 agent-instructions 插件都没挂）。
界面表单还没有这个开关，手写 frontmatter 即可；表单保存时会沿用文件里原来的值，不会把它抹掉。

## 工具黑名单 deny

`tools` 是白名单，`deny` 是它对面的一半：全量减去 deny 里的名字。为什么不都写成白名单——
PTC 档的真实口径是「全量减去插件管理」，而全量清单随插件增减一直在变，写死一份白名单第二天就漏工具。

`deny` 判在白名单之前，而且盖得住白名单：显式写进 `tools` 也照样被它挡掉。
它只做减法，不放宽任何东西——审批灾难地板、命令策略、路径策略都不看它。

## 四条硬规矩（改代码时别破）

1. **模式只做减法。** 工具白名单只能是全量的子集（写错名字不报错，生效的是「白名单 ∩ 当前注册表」），
   `drop` 只能去掉上面那四段之一。**任何模式都放宽不了安全**：审批灾难地板、命令策略、路径策略都在代码里，
   看的是命令行与权限模式，不看模式。
2. **默认档必须等价于「没有模式这个概念」。** 标准模式的工具投影是恒等映射、提示段是空串，
   所以系统提示词逐字节不变（服务端提示缓存只认前缀，默认档一变就等于全失效）。
   自检里有相关断言（`tests/integration/sandbox-parity.int.spec.ts` 的 [4] 组：标准档是全量工具、不替换人格）。
3. **坏文件不许把启动拦下来。** frontmatter 解析不了、`drop` 写了不认识的段、两个文件声明了同一个名字——
   都只是列出来时带一句 `problem`，模型仍按标准档跑。
4. **模式与权限/协作那几根旋钮互不越界**：
   - 权限模式（**四档**：只读 / 自动放行编辑 / 自主模式 / 完全访问）管「问出来之后怎么裁」；
   - 审阅者（**本人 / AI 复核**，一根与权限模式**正交**的轴）管「要问的事先给谁看」——
     复核跑在自动放行**之前**（2026-10-28 修：以前排在后面，导致「完全访问 + AI 复核」
     把判官整个跳过），所以「完全访问 + AI 复核」= 每一次调用都过模型；
   - **沙箱边界**排在权限模式与审阅者之前：沙箱判越界之后，任何自动放行都不生效，
     只有审批卡能放行这一次；
   - 协作模式（执行 / 计划 / 探索 / 免打扰）管「这一轮允许把手伸多远」；
   - 上面这三根还可以再打包成一个**权限预设**（沙箱 + 权限模式 + 审阅者三合一，
     出厂四个：只读 / 自主模式（默认）/ 完全访问 / AI 复核，见
     `src/packages/permission-core/permission-presets.ts`）——预设只做组合，**放宽不了安全**。
     取值对齐 dsh 的 `cordis.patch.yml`：只读 = 只读沙箱 + 该问就问（沙箱拦下，你点一次
     允许才越界）；自主模式 = 不设沙箱围栏 + 自主模式（普通调用直接执行，明确危险命令弹一次确认）；
     完全访问 = 不设围栏 + 不问；AI 复核 = 不设围栏 + 每次调用先过判官。切预设时三根旋钮一起写盘，重启后还是同一档；
   - 模式管「模型是谁、手上有什么、被叮嘱了什么」。
   各自独立，改一个不会偷偷改另一个。

   > **别把两套「预设」搞混**：本文讲的是**模式（Agent 预设）**——`standard / minimal /
   > maker / ptc`，决定模型是谁、手上有什么。新加的那个是**权限预设**——沙箱 + 权限模式 +
   > 审阅者三合一，决定「这一轮能放开到多大」。两者没有关系，名字撞了而已。

## 工具与模式的关系

工具条目上可以写 `presets: ['ptc']`（见 `core/tools.ts` 的 `ToolEntry.presets`），意思是
「这个工具只在列出的模式里露面」。`run_code` 标了 `ptc`，`runtime_api` 标了 `maker`，
所以标准模式里看不见它们——标准模式看到的工具目录与出厂时**一模一样**。

反过来，把一个工具名显式写进 `tools:` 白名单，即使它带着别家的模式标签也会露面（你的显式意图优先）。

## PTC 模式的诚实说明

PTC 档对齐 dsh 的做法：**原生工具全部保留**，只是在标准能力之上多给一个 `run_code`，
并用 `deny: plugin_manager` 关掉插件管理工具（dsh 的 `ptc.patch.yml` 里 `tool-plugin-manager` 也是 `disabled`）。
正文为空——用法全在 `run_code` 的工具描述里，与 dsh 一样不额外写提示词。
（2026-10-28 之前是「只有 `run_code`」，与 dsh 的 `ptc.patch.yml` 不一致。）

`run_code` 里的脚本跑在**同进程的 `node:vm` 上下文**里：拿不到 `process` / `require` / 文件系统，
唯一的出口是 `sdk`（每个工具一个函数）。但它**没有进程级隔离**——dsh 的 PTC 用的是子进程沙箱，
dsc 这一版不是。换来的是：脚本能做的事 = 它能调用的工具，而工具本身仍受审批与守卫约束，
脚本里每一次 `sdk.xxx()` 都会照旧过一遍守卫链（模式闸门、安全钩子、审批卡）。

脚本里的调用不各自成为一条 `tool` 记录（jsonl 里 tool 记录必须与 assistant 的 `tool_call` 成对，
凭空插一条会让重放出来的请求 400），所以「调了什么、参数是什么、成没成、花了多久」全部写进
`run_code` 的结果正文——模型看到的与日志里存的是同一份。

额度（`core/ptc.ts` 的 `PTC_LIMITS`）：一段脚本最多调 200 次工具、同步段最长 15 秒、
整段最长 300 秒、交回正文最多 20000 字符。

**等人不算脚本的时间**：脚本里 `await sdk.ask_user(...)` 或等审批卡点下来的时候，这 300 秒停表，人答完再接着走（时限本身不变，脚本自己 `await sleep(...)` 拖时间照样会被掐断）。不这么分的话，用户在卡上想三分钟，表先响，答案交回来已经没人接了。

## 相关代码

| 位置 | 角色 |
|---|---|
| `src/packages/config-core/presets.ts` | 模式文件的读写、出厂四个、可去掉的段名单、别名表 |
| `src/packages/presets/index.ts` | `presets` 服务：状态、提示段、骨架取舍、工具投影、`/preset` 命令 |
| `src/packages/permission-core/permission-presets.ts` | **权限预设**（另一套「预设」）的纯表：出厂四个、`custom` 推导、`matchPermissionPreset`（零依赖） |
| `src/packages/permission-presets/index.ts` | 权限预设服务：状态、`/permission` 命令、写口只调沙箱/审批各自 setter |
| `src/packages/ptc/index.ts` + `src/core/ptc.ts` | `run_code` 与它的沙箱执行、结果整形 |
| `src/packages/runtime-api/index.ts` | 创造模式的 `runtime_api` 只读查询 |
| `src/packages/ui-settings/ui/presets.tsx` | 设置 → 模式的卡片与就地表单 |
| `src/packages/ui-composer/ui/ui.tsx` | 输入框下方那颗模式旋钮 |
| `tests/integration/sandbox-parity.int.spec.ts` | 四档模式与权限预设对齐 dsh 的回归（PTC 全量、极简 read_image、顺序、持久化） |
| `src/packages/tools-default/image-tool.ts` | 极简档专用的 `read_image` |
| `desktop/shots/presets-shots.ps1` | 界面截图与 DOM 测量 |
