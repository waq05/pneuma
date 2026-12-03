# 长期记忆与做梦器：使用指南

> 面向使用者，不面向改代码的人。这篇只回答三件事：它是干什么的、怎么开、出问题先看哪儿。
> 设计动机与实现细节在 [memory-design.md](memory-design.md) 与 [memory-design-detail.md](memory-design-detail.md)；插件化结构的逐行对照也在后者 §17.5。

## 1 这功能是干什么的

三句话：

1. **跨会话记忆**：把「下次还用得上、不看代码想不起来」的稳定事实记下来，存在 `~/.dsc/memory/` 的三个 Markdown 文件里，每一轮请求末尾自动带给模型。所以今天说过一遍的事，明天新开会话它还记得。
2. **空闲做梦**：你离开终端、超过 10 分钟没有动作时，它在后台起一条临时会话，把攒着没落盘的事实写进记忆、核对几条可能过时的旧条目、把快满的长条目压缩成指针。
3. **可选知识库**：默认关。打开后，做梦轮会把「跨两个以上文件才拼得出的结论」整理成一页页 Markdown，索引同样附在消息末尾。它解决的是「同一个问题在 `a.md`、`b.md`、`git log` 里各写了一半」这类事。

具体例子：

- 你今天说了一句「这个仓库跑测试前必须先 `pnpm run build`」。模型觉得该记，就写进「本工作区」那一格。明天你新开一条会话问「怎么跑测试」，它不用重新翻代码就知道。
- 同类问题在三个文件里各有一半答案：模型在空闲时把它们拼成一页 `wiki/构建与测试.md`，写上两个以上来源。以后你问「构建流程」，它先看末尾的知识库索引，再按需读那一页。

两个包各管一段，可以单独关：

- `@pneuma/memory`（行 id `memory`，标题「长期记忆」）：负责记忆的**存与读**，以及末尾注入。
- `@pneuma/memory-dream`（行 id `memory-dream`，标题「做梦器」）：负责**什么时候整理**。它只负责给料和驱动，自己不碰磁盘上的记忆文件（[memory-dream/index.ts:1-13](../src/packages/memory-dream/index.ts#L1-L13)）。

## 2 插件结构与开关

### 2.1 是标准 cordis 插件，宿主按「行」装配

两个包都是标准 cordis object plugin（不是改内核写死的功能）。一条包从源码到被宿主装上，走四步：

| 步骤 | 发生什么 | 证据 |
| --- | --- | --- |
| ① 包自己声明 | `package.json` 的 `pneuma.bundle.patch` 指向本包的 `cordis.patch.yml`，`pneuma.order` 决定装配顺序（记忆 280、做梦 285），`pneuma.settingsSection` 声明设置分区（只有记忆有） | `src/packages/memory/package.json:24-33`、`src/packages/memory-dream/package.json:24-33` |
| ② 行清单 | 两个 `cordis.patch.yml` 都只有一条 `insert`：行 id + 包名（`memory` / `memory-dream`），没有 `disabled: true`，所以默认开 | `src/packages/memory/cordis.patch.yml:2-4`、`src/packages/memory-dream/cordis.patch.yml:2-4` |
| ③ 构建合成 | `scripts/build-packages.mjs` 把每个包的 insert 行按 `pneuma.order` 合成一层，写成 `@pneuma/base` 的 `cordis.patch.yml` | `scripts/build-packages.mjs:244-284` |
| ④ 宿主装配 | 装载器读应用自带的 `@pneuma/base/cordis.patch.yml`，逐行解析入口 → 取插件对象 → `root.plugin(...)` 挂成独立 Fiber；停用 = 卸载，重新挂载不用重启 | `src/core/plugin-loader.ts:1399-1454`（应用自带行）、`src/core/plugin-loader.ts:334-352`（取插件对象的规则：默认导出带 `apply` → 恰好一个命名导出带 `apply` → 模块自带 `apply`） |

所以「`src/packages/<名字>/` + `cordis.patch.yml`」的作用是：**给这个功能在装配清单里占一行，让宿主认得出、装得上、停得掉**。包名与目录名、行 id 三者不必相同，但这两个包刚好同形。

两个插件对象长这样：

| 包 | 插件名 | `inject`（依赖哪些服务） | `provide`（对外提供） | 源码 |
| --- | --- | --- | --- | --- |
| `@pneuma/memory` | `memory` | session、tools、prompt、approval、agent、commands、transcript、settings 八个 | `memory`（做梦器靠它拿料） | `src/packages/memory/index.ts:292-296` |
| `@pneuma/memory-dream` | `memory-dream` | session、llm、tools、memory、commands、guards 六个（M6 起含 `guards`） | 无（只消费服务） | `src/packages/memory-dream/index.ts:184-189` |

**两个包不互相依赖**：各自的 `package.json` 里都没有对方；做梦器是单向通过 `inject: ['memory']` 调记忆服务。这是功能包之间的硬规矩，所以做梦器读账本用的锁自己在 `dream-lock.ts` 里包了一份。

### 2.2 默认值（真实值，不是设计稿）

记忆包的总开关与各项默认值都在一张表里定义一次：

| 键 | 默认值 | 作用 | 证据 |
| --- | --- | --- | --- |
| `enabled` | **开**（`true`） | 记忆总开关：关掉后不注入、不许写、复盘也停；盘上文件原样留着 | `src/packages/memory/memory.ts:121` |
| `userProfile` | 开 | 「用户偏好」这一格参不参与 | `src/packages/memory/memory.ts:122` |
| `workspace` | 开 | 「本工作区」这一格参不参与 | `src/packages/memory/memory.ts:123` |
| `globalLimit` / `userLimit` / `workspaceLimit` | 2200 / 1375 / 2200 字 | 三格的额度（含分隔符） | `src/packages/memory/memory.ts:114-118` |
| `wikiEnabled` | **关**（`false`） | 知识库开关：关着时既不注入索引，也不许做梦轮建页/归档 | `src/packages/memory/memory.ts:139` |
| `feedbackOnly` | **开** | 主回合只直写「用户纠正/确认过的事」和删除/改写，普通新事实先排队 | `src/packages/memory/memory.ts:126` |
| `writeApproval` | **关**（`false`） | 打开后主回合直写要你点审批卡 | `src/packages/memory/memory.ts:125` |
| `reviewEnabled` | **关**（`false`） | 回合末自动复盘；默认交给后台做梦，所以关 | `src/packages/memory/memory.ts:129` |
| `reviewEveryTurns` | 10 | 打开复盘后，每几个实质用户回合做一次 | `src/packages/memory/memory.ts:127` |
| `pruneEnabled` | 开 | 会话打开时自动整理一次（陈旧且没被引用过的条目移进归档） | `src/packages/memory/memory.ts:130` |
| `pruneAfterDays` | 60 | 多久没被引用算陈旧 | `src/packages/memory/memory.ts:131` |
| `demoteAtPercent` | 90 | 一格用到 90% 才允许把长条目降级成指针 | `src/packages/memory/memory.ts:133` |
| `maxIndexLines` / `maxIndexChars` | 200 行 / 25 000 字 | 注入的硬上限，超出的条目不进提示词 | `src/packages/memory/memory.ts:134-135` |
| `wikiMaxPages` / `wikiTotalBytes` / `wikiMaxPageBytes` / `wikiInjectLines` / `wikiPagesPerDream` | 200 页 / 512 KB / 8 KB / 30 行 / 每轮 2 页 | 知识库的五个刹车 | `src/packages/memory/memory.ts:140-144` |

做梦器的六个键**不在设置页里**，只认 `~/.dsc/plugins.json` 里 `memory-dream` 这一项的 `config`：

| 键 | 默认值 | 作用 | 证据 |
| --- | --- | --- | --- |
| `dreamEnabled` | **开**（`true`） | 做梦总开关：关掉后既不起表，`/dream now` 也直接被拒 | `src/packages/memory-dream/index.ts:55` |
| `idleMinutes` | 10 | 用户最后一次动作之后等多少分钟算空闲 | `src/packages/memory-dream/index.ts:56` |
| `dreamEveryHours` | 6 | 两轮之间至少隔几小时 | `src/packages/memory-dream/index.ts:57` |
| `dreamMaxPerDay` | 4 | 一天最多几轮 | `src/packages/memory-dream/index.ts:58` |
| `dreamMaxTurns` | 6 | 单轮最多几次模型请求 | `src/packages/memory-dream/index.ts:59` |
| `dreamSeconds` | 180 | 单轮墙钟上限（秒） | `src/packages/memory-dream/index.ts:60` |

区间外的值会被夹回区间、类型不对就落回默认（`src/packages/memory/index.ts:235-274`、`src/packages/memory-dream/index.ts:50-62`），改错数字不会把插件弄崩。

### 2.3 怎么开、怎么关

**先说一个重要区别**：`memory` 这个包**没有**声明 `pneuma.toggleable`，所以它在插件中心属于「运行内核」组、开关是锁死的；能拨的是它设置里的 `enabled`。`memory-dream` 声明了 `pneuma.toggleable: true`，所以整包可以在插件中心直接停用。

| 想关掉什么 | 去哪儿 | 具体动作 | 改完要不要重启 |
| --- | --- | --- | --- |
| 整个做梦器（连 `/dream` 命令一起消失） | 桌面端「插件」页 → 「官方可开关」组 → 「做梦器」 | 拨开关（关掉后插件被卸载，重启宿主时会按 `plugins.json` 里的 `disabled: true` 继续关着） | 不用，立即生效 |
| 只停自动做梦、保留插件和 `/dream` 命令 | 手工编辑 `~/.dsc/plugins.json` | `memory-dream` 的 `config.dreamEnabled` 改成 `false` | **要重启**（配置在插件装载时读一次） |
| 长期记忆总开关 | 终端 `/settings` → 「长期记忆」→「启用长期记忆」；或桌面端「插件」页 → 点「长期记忆」卡片进详情页 → 同一个开关 | 关掉 `enabled` | 设置页保存立即生效 |
| 知识库 | 同上，找「启用知识库（跨来源整理）」 | 打开/关闭 `wikiEnabled` | 设置页保存立即生效 |
| 不想让记忆包工作 | 不能整包停用（属运行内核组），只能关 `enabled` | —— | 按设置页保存即生效 |

为什么记忆包不给整包开关：停掉它会让依赖它的行（做梦器、队友记忆）报缺服务，而它本身只是存储与注入，风险比「桌面控制」这类包低，所以按内核档处理（`src/core/plugin-registry.ts:458-469`）。

桌面端设置页的左栏**不列**插件贡献的分区，只列内核自己的分区（`src/packages/ui-settings/ui/ui.tsx:268`、`:280`）；终端 `/settings` 会列全部分区（`src/packages/tui/app/SettingsOverlay.tsx:143`、`:443`）。所以：

- 在桌面端：直觉入口是**插件中心 →「长期记忆」卡片 → 详情页里的配置表单**（`settingsSection: 'memory'` 驱动的，见 `src/packages/ui-plugins/ui/ui.tsx:904-941`）。
- 在终端：`/settings` →「长期记忆」分区，19 个字段一次列全。

手工改 `~/.dsc/plugins.json` 时的形状（`{version, entries:[{file, disabled, config}]}`，`file` 就是行 id，见 `src/core/plugin-registry.ts:1-7`、`src/core/plugin-registry.ts:102-110`）：

```json
{
  "version": 1,
  "entries": [
    {
      "file": "memory",
      "disabled": false,
      "config": {
        "enabled": true,
        "wikiEnabled": true,
        "feedbackOnly": true,
        "writeApproval": false,
        "reviewEnabled": false
      }
    },
    {
      "file": "memory-dream",
      "disabled": false,
      "config": {
        "dreamEnabled": true,
        "idleMinutes": 10,
        "dreamEveryHours": 6,
        "dreamMaxPerDay": 4,
        "dreamMaxTurns": 6,
        "dreamSeconds": 180
      }
    }
  ]
}
```

只写想改的键就行，没写的键回落到默认值。**手工改完要重启宿主**：设置页保存走的是「写盘 + 立刻重读」（`src/packages/memory/index.ts:297-302`），手工改没有监听者；插件中心的开关走热挂载，所以拨开关不用重启。这个文件同时存着插件配置与界面插件信任，坏一个 JSON 字符会让整份读写被拒绝并给出中文报错（`src/core/plugin-registry.ts:285-307`）——改之前先备份。

关掉之后的影响：

- `enabled = false`：消息末尾不再附记忆，模型写记忆会收到「长期记忆现在是关着的」，回合末复盘也停；三格文件一个字节不动。做梦器拿不到料，于是后台那一轮直接跳过、不烧请求（`src/packages/memory/index.ts:1863-1870`、`src/packages/memory-dream/runner.ts:338-343`）。
- 整包停用做梦器，或 `dreamEnabled = false`：记忆的读写完全不受影响，只是「空闲时自动整理」不再发生。此时**待沉淀队列不会有人消化**，建议同时把 `feedbackOnly` 关掉，否则主回合排队的普通事实永远等不到落盘（设置页该字段的说明也写了这一点：`src/packages/memory/locale/ui.zh.json:18`）。
- `wikiEnabled = false`：知识库索引不注入，做梦轮不许建页/归档；只读动作 `wiki read/list/stat/missing` 仍可用。

## 3 快速开始

### 3.1 什么都不用配，默认就能用

默认状态是「记忆开、做梦开、知识库关」。典型一天：

1. 你正常聊天，模型在它觉得该记的时候调用记忆工具。主回合只会**直接落盘**三类：你纠正/确认过的做法（feedback）、删除、改写；普通新事实先排进队列（`src/packages/memory/index.ts:1484-1525`）。
2. 写入成功的那一瞬间它就把新记忆重算好，**本会话下一次请求**就带上了，不用等新会话（`src/packages/memory/index.ts:1591-1596`）。
3. 你离开 10 分钟（且没有会话在跑、距上一轮满 6 小时、今天不满 4 轮、今天没连续失败 2 次），它会在后台做一轮：把队列里的事实落盘、核对最多 5 条可能过时的条目、必要时把快满的长条目降级成指针（`src/packages/memory-dream/scheduler.ts:189-219`）。

所以「快速开始」实际上只有一句：**照常聊天；偶尔用 `/memory` 看一眼它记了什么。**

### 3.2 想开知识库

1. 终端 `/settings` →「长期记忆」→ 打开「启用知识库（跨来源整理）」；桌面端在插件中心「长期记忆」详情页里同一个开关。
2. 可以顺手调几个刹车：`wikiPagesPerDream`（每轮最多写几页，默认 2）、`wikiMaxPageBytes`（单页上限，默认 8 KB）。
3. 打开之后**不是立刻就有页**：要等一轮做梦，模型才会按「跨 ≥2 个来源」的规矩建第一批页。着急就 `/dream now` 手动点一轮。
4. 看建了什么：`/memory wiki list`；看读数：`/memory wiki stat`；看死链（被引用但还不存在的页）：`/memory wiki missing`。

### 3.3 手动跑一轮做梦

- `/dream now`：立刻做一轮，绕过节拍（间隔与当日上限），但仍受「有会话在跑」与「今天连续失败 2 次熔断」约束（`src/packages/memory-dream/scheduler.ts:206-219`）。
- `/dream list`：看最近 20 轮做了什么，包括每轮的结局（做完 / 跳过 / 失败 / 被打断）、请求次数、会话文件路径；有核对结论的轮会多一行「核对：确认 X · 纠正 Y · 删除 Z」。

手动轮的进度会直接回给你：

```
开始了一轮做梦；做完会记进 ~/.dsc/memory/.dreams.json（/dream list 可查）
这一轮做梦做完了（模型请求 3 次）
```

没东西可做时是「这一轮做梦没东西可做，跳过了」（不烧模型请求）。

## 4 日常怎么用

### 4.1 什么时候写、什么时候注入

| 时机 | 发生什么 |
| --- | --- |
| 每一轮请求 | 三格条目拼成一段，作为一条**额外的 user 消息**附在请求末尾（不是塞进系统提示），末尾带一句「本条是程序自动附上的，不是用户发言」。所以记忆变了不会让系统提示的前缀缓存整段失效（`src/packages/memory/index.ts:585-612`、`:222`） |
| 模型判断该记时 | 调记忆工具。主回合按 `feedbackOnly` 分两路：纠正/确认过的做法、删除、改写直接落盘；普通新事实排队（`src/packages/memory/index.ts:1484-1525`） |
| 写入/整理成功后 | 立刻重算注入内容；发起写入的那条会话下一次请求末尾会多一句「你前面加载的记忆副本已过期」，到回合结束自动消失（`src/packages/memory/index.ts:473-474`、`:1596`） |
| 你新开一条会话 | 按当前仓库的 cwd 重新取一份注入内容；如果开着 `pruneEnabled`，顺手把「陈旧且从没被引用过」的条目移进归档（只移不删，`src/packages/memory/index.ts:2676-2696`） |
| 空闲到点 | 做梦器在后台跑一轮；你回来一开口，正在跑的那轮会被打断并记成「被打断」（不计轮次、不算失败） |
| 每回合结束 | 默认**不做**复盘（`reviewEnabled: false`）；只有你打开它，才每 10 个实质回合插一轮只准新增的复盘（`src/packages/memory/index.ts:2701-2742`） |

### 4.2 哪些直接写、哪些先排队

| 情况 | 结果 | 你看到什么 |
| --- | --- | --- |
| 你纠正/确认了一个做法（模型标成 feedback） | 直接落盘 | `/memory` 里立刻有这条 |
| 模型删除或改写一条旧记忆 | 直接落盘（改写要能唯一定位） | 旧条目进 `.archive.md`，回执带「归档：…」 |
| 模型想记一条普通事实（fact）/ 外部资料指针（reference） | **先排队**，等做梦落盘 | 它回你一句「已记入待沉淀队列」；`/memory pending` 能看到 |
| 你在同一条消息里明确说「记住 / 记下 / 帮我记 / 别忘了 / remember」 | 这一批**整批直写**，不排队 | 直接出现在 `/memory` 里 |
| `feedbackOnly` 关掉（回到「模型想记就记」） | 所有 add 都直写 | 同上 |
| `writeApproval` 打开 | 只有主回合直写的 feedback/删除/改写会弹审批卡；排队的 add 不弹卡；**做梦轮一条都不写，只出报告**（见 §9） | 审批卡；做梦轮的回执是「写审批开着：这一轮只出报告，不落盘」 |

### 4.3 你要做的事其实只有三件

1. **偶尔看一眼队列**：`/memory pending`。排队的事实还没落盘，别以为已经记住了。想立刻落盘就 `/memory pending approve <序号>` 或 `all`；不想要就 `/memory pending drop <序号>`。
2. **确认它记住了**：`/memory`（不说子命令就是 `show`）会列出三格条目、额度、文件路径、队列条数与核对统计。换一条新会话问它「你记得这个仓库的构建口径吗」，也是有效的验证。
3. **偶尔整理**：`/memory prune` 把陈旧又没被引用过的条目移进归档（只移不删），顺带回收没人引用的 `notes/` 正文；三格快满时用 `/memory clear <格>` 清空一格（清空前自动留副本）。

不需要你做的事：不用手动「保存记忆」，不用每轮确认，不用管注入格式。

### 4.4 怎么确认它真的记住了

- `/memory`：看条目原文。新增的记忆还会显示所在文件路径，可以直接用编辑器打开核对。
- 注入是否生效：`/memory refresh` 会重算并回「注入用的那一栏已重算（N 字，额度合计 M 字）」；如果注入被行数/字符预算挤掉，条目仍在盘上但不会进提示词（上限 `maxIndexLines` / `maxIndexChars`）。
- 模型是否在用：`/memory eval` 给一份使用评估（注入轮数、被引用次数、引用率、死重条数）。死重 = 注入过 3 轮以上却一次没被复述到的条目，是清理首选。

## 5 命令表

记忆与做梦的命令都由各自插件注册（`src/packages/memory/index.ts:1981-1982`、`src/packages/memory-dream/index.ts:335-358`）。**这些命令在终端里用**：桌面端与手机端的输入框只放行固定 9 条壳命令（`src/packages/commands-core/commands-completion.ts:63-77`、`src/packages/ui-composer/ui/commands.spec.ts:63`），`/memory`、`/dream` 不在其中；桌面端请用插件中心那张卡看条目、改设置。

| 命令 | 作用 | 示意回执 |
| --- | --- | --- |
| `/memory` 或 `/memory show` | 看三格条目、额度、文件路径、队列条数、核对统计 | `长期记忆（注入给模型的栏位 812 字；…）：全局事实（312/2200 字 · 2 条）… 待沉淀队列：1 条（做梦时落盘）核对台账：已核对 3 条 · 判错 1 条` |
| `/memory eval` | 出一份使用评估（注入/引用/死重/覆盖率/引用率），有上次读数时带增量对比 | `记忆评估：健康（healthy）… 与上次相比：条目 12（+1）…` |
| `/memory refresh` | 立刻重算注入用的那一栏 | `注入用的那一栏已重算（812 字，额度合计 5775 字）` |
| `/memory prune` | 三格都整理：陈旧且没被引用过的条目移进同目录归档（只移不删），并回收孤儿 `notes/` | `整理完成：全局事实移走 1 条（…/MEMORY.archive.md）；notes 回收：移走 2 个到 notes/.archive/、跳过 1 个（仍被引用或不到 30 天）` |
| `/memory prune global`（也可 `user` / `workspace`） | 只整理指定一格 | `整理完成：本工作区移走 2 条（…）` |
| `/memory pending` | 看排队等落盘的事实 | `待沉淀队列 2 条（做梦时落盘）：1. [本工作区/事实] …（今天入队）…` |
| `/memory pending approve <序号>` | 把第 N 条批准落盘（序号从 1 起） | `已批准落盘 1 条（队列还剩 1 条）` |
| `/memory pending approve all` | 整批批准 | 同上，条数是全批 |
| `/memory pending drop <序号>` | 丢掉第 N 条 | `已丢弃第 1 条（…）。队列还剩 1 条。` |
| `/memory pending drop all` | 清空队列 | `已清空待沉淀队列（丢掉 2 条）。` |
| `/memory wiki stat` | 知识库读数：开关、页数、字节、索引行数、坏页、归档数、目录；顺手做一次 90 天未读自动归档 | `知识库（关着：wikiEnabled = false）：0 页 · 0 字节 · 索引 0 行 / 0 字节 · 坏页 0 · 归档 0` |
| `/memory wiki list [前缀]` | 列知识库页（最多 30 行，可用前缀缩小范围） | `知识库 3 页：构建与测试 —— …` |
| `/memory wiki missing [前缀]` | 列出「被别的页引用、但页还不存在」的死链，按引用次数排序 | `被 links 引用但不存在的页 1 个（按引用次数）：部署 —— 构建与测试（1 处引用）` |
| `/memory clear <global\|user\|workspace>` | 清空一整格（清空前先留一份副本） | `已清空「本工作区」，清空前的内容在副本 …/MEMORY.md.bak.1763… 里` |
| `/dream now` | 立刻做一轮做梦 | `开始了一轮做梦；…` → `这一轮做梦做完了（模型请求 3 次）` |
| `/dream list` | 看最近 20 轮做梦的记录 | `最近 2 轮做梦（新的在前）：…` |

格子的三种写法互为别名：`global` / `memory` / `project`，`user` / `profile`，`workspace` / `repo` / `cwd`（`src/packages/memory/index.ts:687-693`）。

## 6 设置页

### 6.1 记忆分区（`settingsSection: memory`）

分区标题「长期记忆」，共 19 个字段（`src/packages/memory/index.ts:2368-2404`、`:2177-2366`）。终端 `/settings` →「长期记忆」逐项如下；桌面端在插件中心「长期记忆」详情页能改同一批。

| 字段 | 默认 | 作用 |
| --- | --- | --- |
| 启用长期记忆（`enabled`） | 开 | 总开关；关掉后不注入、不许写、不获取料 |
| 记用户本人的偏好（`userProfile`） | 开 | 参与「用户偏好」那一格 |
| 记只属于当前仓库的事实（`workspace`） | 开 | 参与「本工作区」那一格 |
| 全局事实的字数上限（`globalLimit`） | 2200 | 写满整次拒绝，并把现状回吐给模型去合并 |
| 用户偏好的字数上限（`userLimit`） | 1375 | 同上 |
| 本工作区事实的字数上限（`workspaceLimit`） | 2200 | 同上 |
| 每次写入都要我点头（`writeApproval`） | 关 | 主回合直写弹审批卡；做梦轮只出报告（见 §9） |
| 主回合只直写用户纠正过的事（`feedbackOnly`） | 开 | 普通新事实排队，等做梦落盘 |
| 每隔几轮自动做一次记忆复盘（`reviewEnabled`） | 关 | 打开后用下面的轮数节拍 |
| 每隔多少轮用户发言复盘一次（`reviewEveryTurns`） | 10 | 填 0 等于不自动复盘 |
| 会话打开时自动整理一次（`pruneEnabled`） | 开 | 陈旧且没被引用过的条目移进归档 |
| 多久没被引用算陈旧（`pruneAfterDays`） | 60 | 0 = 只要没被引用过就移 |
| 用到多少百分比开始降级成指针（`demoteAtPercent`） | 90 | 0 = 关掉降级 |
| 启用知识库（`wikiEnabled`） | 关 | 见 §3.2 |
| 知识库最多多少页（`wikiMaxPages`） | 200 | 超过整页拒收并给最像的几页 |
| 知识库总字节上限（`wikiTotalBytes`） | 512 KB | 所有页 UTF-8 字节之和 |
| 单页字节上限（`wikiMaxPageBytes`） | 8 KB | 写入时再跟总上限取较小值 |
| 索引注入的行数上限（`wikiInjectLines`） | 30 | 每轮附在末尾的知识库索引最多几行 |
| 每轮做梦最多写几页（`wikiPagesPerDream`） | 2 | 0 = 只读不建；归档另有每轮 5 页硬上限 |

分区里还有几个按钮与只读信息：三格文件路径、「现在整理一次」（条目归档 + 孤儿 `notes/` 回收）、使用评估、选格/搜索/删除单条/清空整格、刷新注入内容。

### 6.2 做梦器的 6 个键

**只能在 `~/.dsc/plugins.json` 里手改，没有设置分区**（`src/packages/memory-dream/README.md:38` 同一口径；该包 `package.json` 也没有 `settingsSection`）。键名与默认值见 §2.2 的第二张表。

底下的 6 个字段点了保存也不会生效——插件中心那张「做梦器」卡片只提供整包开关，不画配置表单。

## 7 数据在哪、怎么备份与恢复

### 7.1 `~/.dsc/memory/` 完整清单

根目录由 `DSC_HOME` 决定，默认 `~/.dsc`（`src/core/path-policy.ts:20-25`）。把环境变量 `DSC_HOME` 指到别处，记忆、会话、插件配置一起搬家。目录内容：

| 路径 | 是什么 |
| --- | --- |
| `global/MEMORY.md` | 「全局事实」这一格（跨仓库都成立的事实） |
| `global/USER.md` | 「用户偏好」这一格（你是谁、习惯怎么干活） |
| `workspaces/<工作区键>/MEMORY.md` | 「本工作区」这一格；`<工作区键>` 是 cwd 压平成目录名，长路径尾部带 8 位哈希（`src/packages/memory/memory.ts:152-161`） |
| `global/*.archive.md`、`workspaces/<键>/*.archive.md` | 删除与整理移出来的原条目，只移不删（`src/packages/memory/memory.ts:1527-1530`） |
| `workspaces/<键>/.pending.json` | 本工作区的待沉淀队列（≤200 条、30 天过期、同正文去重，`src/packages/memory/memory-pending.ts:41-50`） |
| `notes/`、`notes/.archive/` | 指针降级搬进来的长正文；孤儿回收移进 `.archive/` |
| `wiki/<工作区键>/index.md` | 知识库索引（注入用） |
| `wiki/<工作区键>/<slug>.md` | 知识库页面（带 `sources` 与 `links` 的 front matter） |
| `wiki/<工作区键>/.archive/` | 归档的知识库页（只移不删） |
| `wiki/<工作区键>/.wiki.json` | 知识库台账（页数、字节、读次数、更新时间） |
| `dreams/<工作区名>-<时间戳>.jsonl` | 每轮做梦一条临时会话，只留最近 30 条；不进会话列表与 `session_search`（`src/packages/memory-dream/runner.ts:45-46`、`:230-247`） |
| `.dreams.json` | 做梦账本：当天轮数/连续失败/上次收尾时刻 + 最近 20 轮记录（`src/packages/memory-dream/index.ts:27-31`、`:83-85`） |
| `.usage.json` | 每条条目被注入过的轮数、被复述（引用）的次数与时刻 |
| `.eval.json` | 上一次使用评估的裸读数（下次算增量用） |
| `.origin.json` | 出处台账：哪条是谁写的（模型 / 做梦 / 人工）（`src/packages/memory/memory-origin.ts:53`） |
| `.verify.json` | 核对台账：哪些条核对过、结论、7 天冷却（`src/packages/memory/memory-verify.ts:90`） |
| `<文件>.bak.<13 位毫秒>` | 外部手改被检测到时的副本（同毫秒撞名按 `-1`/`-2` 顺延） |
| `<文件>.lock`（目录） | 跨进程锁锚点，运行时出现、正常释放后删除；POSIX 上 `.dreams.json.lock` 是永久空锚点 |

### 7.2 备份与恢复

备份很简单：**退出宿主，整目录复制 `~/.dsc/memory/` 即可**（里面全是普通文件，没有数据库）。恢复就是复制回去、再启动。

只找回个别东西时按文件类型来：

- **误删的条目**：同目录的 `MEMORY.archive.md` / `USER.archive.md` 或被删条的归档文件里，按原文搜索；找到后把那一行（`§` 分隔）粘回 `MEMORY.md` 即可。归档是**只移不删**，所以原文一直在。
- **被整理（prune）移走的条目**：同上，在 `*.archive.md` 里。
- **写坏了想回滚**：找同目录 `<文件>.bak.<毫秒>`，取时间最近的改名回原文件。
- **清空某一格之后后悔**：`/memory clear` 与设置页清空前会留一份副本，回执里给了路径。
- **指针降级后的长正文**：`notes/<文件名>.md`；被回收的进 `notes/.archive/`。
- **知识库页**：正常页在 `wiki/<工作区键>/<slug>.md`；归档页在同目录 `.archive/`；坏页被重建时旧原文留 `<页>.md.bak.<毫秒>`（每页最多 3 份）。
- **做梦记录**：`.dreams.json` 是账本；单轮的消息流在同名 `.jsonl`，可用会话查看器只读打开。

注意两件事：记忆文件是 Markdown + 单独一行 `§` 分隔（`src/packages/memory/memory.ts:110-111`），手改要保住这个格式；记忆文件外部被改过时，工具会发现并先留一份 `.bak`，然后**这一轮只读不写**（`src/packages/memory/memory.ts:241-250`、`:929-947`），改完再让模型写一次就好。

## 8 排错

### 8.1 命令不存在 / 插件没加载

1. 终端打 `/plugins`：已挂载插件清单里应有「长期记忆」和「做梦器」两行（`src/packages/commands/index.ts:621-642`）。
2. 没有这两行：先看 `~/.dsc/plugins.json` 是否写了 `"disabled": true`，或插件中心是否把它们关了。
3. 有行但带「注意：…」：这是装配失败的原因（缺包、版本不符等），按提示修。内置包缺包通常意味着安装不完整（构建产物 `lib/` 没生成）。
4. 终端 `/doctor` 也会体检插件面（安装、配置、插件、沙箱等九项）。

### 8.2 记忆没生效

按顺序查：

1. **总开关**：`/settings` 里「启用长期记忆」是否开着；`/memory` 第一条就写着注入给模型的栏位字数，`0 字` 基本就是关着或被预算挤空了。
2. **注入预算**：栏位有字数上限（默认 200 行 / 25 000 字）。三格都塞满时，超出的条目不进提示词，会补一行「还有 N 条没进这一栏」。先 `/memory prune` 或 `clear` 腾地方。
3. **是不是还在队列里**：`/memory pending`。普通新事实默认不直写，排队等做梦；做梦没跑过就还没落盘。
4. **做梦器没跑**：见 §8.3。
5. **外部手改**：你手动改过 `MEMORY.md` 时，工具会先留 `.bak` 再拒绝这一轮写入（回执会说明），下一轮再写就正常。
6. **安检拦截**：条目没法通过记忆安检时，工具回执会写「没通过记忆安检」；盘上原文不会被删。
7. **强制重算**：`/memory refresh`。一般不用，写盘后本来会自动重算。

### 8.3 做梦不跑

做梦器有四道闸门，任一不过就跳过，而且**被拒后不会自己重排**，要等你下一次活动重新起表（`src/packages/memory-dream/scheduler.ts:15-23`、`:189-204`）：

| 现象 | 原因 | 怎么办 |
| --- | --- | --- |
| 一直不跑 | 有会话在跑（包括后台队友） | 等它收工；`/dream now` 也会被「有会话正在跑」拒 |
| 一直不跑 | 距上一轮不到 6 小时 | 等，或接受（`dreamEveryHours` 可手改小） |
| 一直不跑 | 今天已满 4 轮 | 等第二天，或手改 `dreamMaxPerDay` |
| 一直不跑 | 今天连续失败 2 轮 → 当天熔断（手工也不强跑） | 先修模型端点/密钥；熔断到明天自动解除（`DREAM_FUSE_FAILURES = 2`，`src/packages/memory-dream/scheduler.ts:29`） |
| 一直不跑 | 总开关关着 | `dreamEnabled` 改回 `true` 并重启，或插件中心重新启用整包 |
| `/dream now` 回「先不做梦：…」 | 上面某条闸门 | 回执里直接写了是哪一条 |
| 跑了但「没东西可做，跳过了」 | 一条记忆都没有、队列也空 | 正常；先让模型记点东西 |
| 跑了但「失败」 | 模型请求失败、或单轮超 6 次请求 / 180 秒被截断 | `/dream list` 看错误；修端点；`dreamMaxTurns` / `dreamSeconds` 可手改 |

### 8.4 数据看起来不对

**先备份再动手**：复制整个 `~/.dsc/memory/`。然后：

- 条目重复 / 互相矛盾：`/memory` 找到那条，用设置页删除单条或 `/memory prune` 整理；删除会进归档，可恢复。
- 额度写满写不进：工具回执会把三格现状吐出来，合并同类条目或 `clear` 一格里没用的。
- 知识库页过时：做梦轮会按 `sources` 复核；人工也可以让它 `wiki archive` 归档（只移不删），或直接编辑页面（外部改过的页会被判「先 read 一次再改」）。
- 账本坏了：`.dreams.json` / `.eval.json` / `.usage.json` 这类台账读坏时按空表处理，不阻塞记忆本身——最坏只是「预算从头算」「评估没有上次对比」。
- 不要在宿主运行时手工删锁目录：`<文件>.lock` 是跨进程约定，正常释放会自己删；卡住的锁有 10 秒判陈旧机制。

## 9 边界与已知限制

挑与使用者相关的说，完整的 17 条在 [memory-design-detail.md §17.4](memory-design-detail.md#174-已知限制m6-结束时仍然存在)。

1. **知识库默认关，且效果还没做过真模型验收**：默认值是产品决定（先证明它值钱再打开）。建页质量、页面结论与来源对不对得上，目前只有假模型与单测覆盖；真模型联调与人工效果验收都还没做（§17.4 第 14 条）。
2. **打开「每次写入都要我点头」后，语义是「这一轮不写」而不是「弹卡等人点」**：做梦轮没有用户界面，卡挂上去必然超时，所以审批开着时做梦轮的记忆与知识库写入一条都不写、只出报告；待沉淀队列留给你用 `/memory pending approve` 批准。`/learnings promote` 这类服务写入也会被拒。例外是知识库「90 天未读自动归档」照常执行——它只移不删、不新增内容（§17.4 第 7 条）。
3. **跨进程锁覆盖不全**：三格记忆、四份台账、`notes/`、`.eval.json`、做梦账本都有跨进程锁；**知识库**（页面、`.wiki.json`、索引）只有单文件原子写，没有跨进程锁——两个宿主同时写同一 slug 时后写的覆盖先写的（§17.4 第 17 条）。多开宿主时别同时改知识库。
4. **批量写不是事务**：三格一起写时，中间崩溃可能只落了一部分；删条目与写归档之间崩溃会少一份归档。回执会点名「部分写入」「删掉的条目这次没补归档」，此时先备份，再按回执处理（§17.4 第 1、2 条）。
5. **注入有硬预算**：默认 200 行 / 25 000 字，超出的条目**不会**进提示词（盘上仍在）；`/memory eval` 的「未注入」一栏能看到被挤掉多少。
6. **安检不承诺穷尽**：记忆写入、做梦视图、知识库读取都会过一层注入攻击检查，但空格/普通字母拆词这类绕过仍可能存在（§17.4 第 5 条）。
7. **设置页与插件中心的位置差异**：桌面设置页左栏只有内核分区；记忆分区在插件中心「长期记忆」详情页，做梦器 6 个键只能手改 `plugins.json`（§2.3、§6.2）。
8. **手工改 `plugins.json` 要重启**，设置页保存与插件中心拨开关不用；改文件前先备份，坏 JSON 会整份拒绝读写。
9. **`notes/` 回收只在显式整理时发生**：`/memory prune` 与设置页「现在整理一次」才会回收孤儿正文；从不清理时它会长期增长——这是为了「不悄悄搬走正文」的有意取舍（§17.4 第 15 条）。
10. **做梦轮读工具按触发时会话的沙箱档位判**：你在全访问会话里触发的一轮梦，它的 `read` 不受围栏；钩子 `ask` 级可能让这一轮等满墙钟（§17.4 第 6 条）。
