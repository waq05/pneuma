# dsc 插件开发说明书

> **本文档的读者是 AI 编程助手，也给人看**。当用户要求「给 dsc 写一个插件」时，先按
> **§0 快速上手**跑通一条最小链路，再按 **§1–§10** 查完整签名与取值边界，最后执行
> **§7 交付前验证清单**。本文原来拆成两份（上手路径 + 规格书），现已合并，不必再跳文档。

| 想知道 | 去看 |
| --- | --- |
| 从零跑通一个插件、装上去、验证、交付 | **§0 快速上手** |
| 插件能挂哪些点、API 什么签名 | **§4 服务 API 参考** |
| 工具 / 命令 / 设置分区 / 守卫 / 提示词 / 事件的速查 | **§0.3 扩展点速查** |
| 界面插件怎么写 | **§10 界面插件** |
| dsh（DeepSeek Harness）的插件怎么搬过来 | [dsh-plugin-porting.md](dsh-plugin-porting.md) |
| 内核怎么装配、进程间协议是什么 | [development.md](development.md) |

---

## 0. 快速上手（从零到交付）

这一节是上手路径：先选形态、跑通一个最小的、再按速查表接扩展点。需要完整签名、取值边界
和内核内部约定时，跳到 §1–§10；两边重复的地方以 §1–§10 为准。

### 0.1 先选形态

三种形态，按「要加什么」选：

| 要加的东西 | 形态 | 放哪 |
| --- | --- | --- |
| 工具、`/` 命令、事件监听、设置分区、技能来源 | 运行时插件（单文件 ESM） | `~/.dsc/plugins/<名字>.js` |
| 桌面界面里的一块（页签、面板、输入区组件） | 界面插件（`@dsc/ui` 契约） | `~/.dsc/plugins/<名字>/`（`plugin.json` + `ui/client.js`） |
| 已经在用的 dsh（DeepSeek Harness）插件 | 交给 `dsh-compat` 兼容层 | dsh 插件照原样放，装上 `dsh-compat` 即可 |

绝大多数需求落在第一种。界面插件要额外过契约版本门禁与首次信任，见 §10。

### 0.2 十分钟跑通一个（运行时插件）

#### 最小可运行

`~/.dsc/plugins/ping.js`：

```js
export const name = 'Ping'
export const description = '测试插件：注册 /ping 命令与 ping 工具'
export const inject = ['commands', 'tools']

export function apply(ctx) {
  ctx.commands.register(
    { name: 'ping', args: '', description: '测试外部插件（回复 pong）' },
    ({ ui }) => ui.notice('pong（来自外部插件 ping.js）'),
  )

  ctx.tools.register({
    name: 'ping',
    description: 'Ping the Pneuma host. Returns "pong".',
    parameters: { type: 'object', properties: {} },
    risk: 'read',
    async run() {
      return 'pong'
    },
  })
}
```

仓库里有一份同样的可跑样例：`examples/plugins/ping.js`。

#### 装上去

两种装法，二选一：

1. 把 `.js` 复制进 `~/.dsc/plugins/`，宿主启动时按文件名排序自动发现；
2. 在 `~/.dsc/config.yaml` 里声明路径：`plugins: [ "D:/dsc/examples/plugins/ping.js" ]`。相对路径按 `config.yaml` 所在目录解析。

插件目录可以用 `DSC_HOME` 指到别处，做隔离测试时不污染真实配置。

#### 验证

- 会话里输入 `/plugins` 看清单，加载失败的条目会带原因；
- 输入 `/ping`，应弹一条 `pong`；
- 让模型调一次 `ping` 工具，看它拿到的是 `pong` 文本；
- 桌面端「插件」页确认条目在、停用开关可用。

#### 迭代

改完文件**重新启用一次**就加载新代码（按文件 mtime 破模块缓存），不用重启宿主。停用是
热卸载：`apply` 返回的清理函数会被立即调用，所以每个注册点都要把退订函数存下来。

### 0.3 扩展点速查

「我想做 X」对应下面哪一行；每条都给出签名形状与必须注意的那一点。完整签名见 §4。

| 想做 | 调用 | 注意 |
| --- | --- | --- |
| 给模型一个工具 | `ctx.tools.register(entry)` | `risk` 必须如实标；`run` 返回文本 |
| 加一个 `/` 命令 | `ctx.commands.register(spec, handler)` | 用户可见反馈走 `ui.notice()` |
| 加设置分区 | `ctx.settings.registerSection(spec)` | 取值夹取要自己写 |
| 工具动手前拦一道 | `ctx.guards.register({ id, order, decide })` | 抛错按拒绝处理 |
| 改工具结果的呈现文本 | `ctx.guards.registerObserver({ id, order, observe })` | 只改文本，不改结果 |
| 往界面快照里加一块状态 | `ctx.surfaces.register(id, read)` | `id` 要在 `RuntimeSurfaces` 里有位 |
| 登记「正在等用户」 | `ctx.waiting.register(id, pending)` | 返回当前是否还在等 |
| 附加系统提示词 | `ctx.prompt.register(id, text, { order })` | 瞬态内容别放头部 |
| 改写发出去的请求体 | `ctx.prompt.registerProjection(id, fn, { order })` | 注入日志外内容必须记一条 note |
| 挂技能来源 / 市场源 | `ctx.skills.registerProvider(...)` / `registerMarket(...)` | rank 用 500 以上 |
| 监听 / 发布事件 | `ctx.on(name, fn)` / `ctx.emit(name)` | 自定义事件名带插件前缀 |
| 往会话里写一条系统消息 | `ctx.transcript.system(text)` | 这是给用户看的正道 |

#### 0.3.1 注册工具

```js
const off = ctx.tools.register({
  name: 'my_tool',
  description: '给模型看的一句话；它据此决定调不调',
  parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  risk: 'read',                    // 'read' 自动放行；'write' / 'exec' 过权限与审批
  async run(args, ctx) {           // ctx: { cwd, signal, sessionId, sessionPath }
    return '一行结论'
  },
})
```

`parameters` 是 OpenAI function 的 JSON Schema。`run` 返回字符串（原样交给模型），也可以
返回 `{ text, images }` 带图片。失败直接 `throw`。

#### 0.3.2 注册命令

```js
const off = ctx.commands.register(
  { name: 'my-cmd', args: '[名字]', description: '一句话说明', duringTask: 'deny' },
  ({ args, runtime, ui }) => ui.notice(`收到：${args.join(' ')}`),
)
```

`duringTask: 'deny'` 表示回合进行中不给用（缺省允许）。`ui` 上还有 `openPicker()` /
`openModels()` / `openSettings()` / `toggleThinking()` 等界面动作，走它们不要自己画界面。

#### 0.3.3 设置分区

`ctx.settings.registerSection({ id, title, fields, values, save, action })`，控件类型是
`text` / `number` / `select` / `switch` / `info` / `button`。分区 order 惯例：通用 0、模型 10、预设 15、
技能 20、用量 25、归档 30、终端 35、关于 900。框架不做取值夹取，`save(key, value)` 里自己判（越界返回字符串即失败原因，
返回 `void` 即成功）。**分区默认只出现在插件中心的卡片上**，要进设置页左栏得加第二参 `{ inSettings: true }`。

#### 0.3.4 守卫与观察者

`decide` 只回三种：`{ action: 'deny', reason }`、`{ action: 'pass' }`、`{ action: 'defer' }`。
order 是刻度，数字小的先跑：灾难地板 5、沙箱 8、协作模式 10、安全钩子 20、审批 30。你的守卫
要用 `defer`（交给后面的环），不要用 `pass`（会把后面的环一起跳掉）。

#### 0.3.5 提示词与请求投影

`ctx.prompt.register(id, text, { order })` 附加一段系统提示，order 刻度：身份 0、做事方式 10、
工具规范 20、模式条款 30、插件贡献 60（缺省）、指令文件 200、技能目录 210、模型信息 890。
多做「加一段稳定文本」，少做「每轮都变」。

`ctx.prompt.registerProjection(id, fn, { order })` 拿整份消息数组做纯变换，order 刻度 60（插件
缺省）／500／550／600／900 各有内核占用者，`fold-system` 与 `drop-images` 是保留名。**投影
塞了日志里没有的内容时，必须同时 `ctx.session.current().appendNote(id, text)` 记一条**，否则
请求与日志对不上，运行时会报不一致。

#### 0.3.6 事件

内核事件集中定义在 `src/services/types.ts` 的 `Events` 接口，**共 18 个**：`dsc/changed`、`dsc/notice`、
`dsc/plan`、`dsc/session-open`、`dsc/exit`、`dsc/open-picker`、`dsc/open-models`、`dsc/dock-data`、
`dsc/skills-changed`、`dsc/mode-changed`、`dsc/preset-changed`、`dsc/turn-start`、`dsc/turn-end`、
`dsc/agent-status`、`dsc/side-ask-chunk`、`dsc/compacted`、`dsc/compacting`、`dsc/context-used`。
每个事件的载荷与触发时机见 §5 那张表。自己发的事件用 `dsc/plugin/<插件名>/<事件>` 这样的名字，
避免撞车。

### 0.4 写界面插件（简版）

界面插件的契约版本就是 `ui-shell/package.json` 的 `version`（当前 **0.9.0**），壳与插件之间
靠 semver 区间对账。

- 目录形状：`~/.dsc/plugins/<名字>/` 下放 `plugin.json` 与 `ui/client.js`，`plugin.json` 的
  `api` 字段必填；
- 首次安装要信任一次（`/ui-trust <插件目录名>`，或桌面端走原生桥的 `setUiTrust`），未信任不加载；
- 每个产物带一个 `rev`（内容摘要），内容变了 rev 就变，用来判断要不要重新下发；
- 具体契约（槽位、席位、服务面 `provide` / `consume`、平台种子包、分批与热更）见 §10。
- **文案跟界面语言走**：插件里不要写死中文。`@dsc/ui` 导出一个取词器工厂，插件自己带两份字典：

  ```ts
  import { createT } from '@dsc/ui'
  import zh from './locale/ui.zh.json'   // 中文原文：语义真源
  import en from './locale/ui.en.json'   // 英文译本
  const t = createT({ zh, en })

  export function Button(): ReactNode {
    return <button>{t('save')}</button>
  }
  ```

  语言来自 `config.yaml` 的 `language:`（经启动图的 `host.language` 带到页面，`en` 开头即英文）。
  插值写 `t('x', { name })` 配字典里的 `{name}`；英文缺某条会回落中文，不会显示键名。
  自带插件里每个包都有一份 `locale/ui.zh.json` 与 `ui.en.json`，形状照
  `src/packages/ui-terminal/` 抄即可。

### 0.5 参考

- 可跑样例（`examples/plugins/`）：
  - `ping.js` —— 最小链路：一个命令加一个工具；
  - `settings-demo.js` —— 设置分区 + 虚拟技能来源 + 私有市场源；
  - `dsh-style-clock.js` —— 用 dsh 的工具形状注册，走 `dsh-compat` 并消费 `ctx.logger`；
  - `browser-control.js` —— 经 CDP 驱动浏览器，单工具按 action 分发，截图以图片返回；
  - `computer-use.js` —— 操控 Windows 桌面，演示图像返回；
  - `session-title-live.js` —— 回合进行中按进展刷新会话标题：事件跟踪 + 巡检节拍 + 写 `autoTitle`，
    并演示「用户改过名就收摊」的保护（自测：`node scripts/session-title-live-test.mjs`）。
- 挂载机制：[development.md](development.md) 第 3 节「插件从哪来」与第 4 节服务清单。

---

## 1. 插件是什么

dsc 采用「万物皆插件」架构：内核（cordis Context）只提供一组**服务**，所有能力
——内置工具、斜杠命令、模型路由、会话存储——都是向服务容器注册的插件。外部插件
与内核**零源码耦合**：一个独立 `.js` 文件，放进约定目录即被加载，不改动 dsc 任何源码。

**能做的扩展**：注册工具、注册 `/` 命令、监听并发布事件、消费全部内核服务、
维护插件自身状态与清理逻辑、声明 API 版本与元数据；往桌面端设置面板注册一个**设置分区**，
或往技能中心注册一个**技能来源 / 市场源**。
**做不到的**（当前版本边界，不要向用户承诺）：
- **宿主插件**（本文 1–9 节的单文件 `.js`）不能注入 React 组件、HTML 或 CSS：它的界面扩展只接受
  可 JSON 序列化的控件声明（`SettingsField`，见 §4.7），渲染由桌面端唯一的渲染器完成；TUI 不渲染插件分区。
  要画真界面得写成**界面插件**——那条体系见 §10（`ui/client.js` + 槽位注册，可以写 React 组件）；
- 不要尝试覆盖内置服务（cordis 允许 provide 同名服务，但该路径未经验证）。

## 2. 硬性规则（MUST / NEVER）

1. **MUST** 是单个 ESM `.js` 文件，使用命名导出（`export const inject` / `export function apply`）。
2. **MUST** 放在 `~/.dsc/plugins/`（或由 config.yaml `plugins: [...]` 显式声明路径）。
   加载顺序 = 目录内文件名排序；文件名即条目树的 key。
3. **MUST** 在 `inject` 数组里声明用到的全部服务名，且只使用 `ctx.<已声明服务名>`。
4. **NEVER** import dsc 内核源码或任何 dsc 依赖包（运行时零依赖；插件只拿到 `ctx`）。
5. **NEVER** 在模块顶层执行有副作用的代码（加载时顶层代码一定会运行；初始化写在 `apply` 里）。
6. **NEVER** 假设 UI 形态（终端 ink 或桌面端 Web）。任何用户反馈走 `transcript.system()`
   或命令的 `ui.notice()`；不要尝试 console.log 作为输出通道（桌面端不可见）。
7. **NEVER** 在 `apply` 里抛出未捕获异常；失败调用 `ctx.transcript.system('...')` 报告。
8. **MUST** 注册时保存退订函数，并在 `apply` 返回的 disposer 中全部调用（见示例 C）——
   **停用是热卸载**（disposer 会被立即调用，未清理的资源会泄漏）。
9. **MUST** 给工具声明正确的 `risk`：只读数据用 `'read'`（自动放行）；
   任何写文件 / 执行命令的行为用 `'write'` / `'exec'`（受权限模式与审批卡约束）。
10. **MUST** 工具 `run` 返回 `Promise<string | ToolOutput>`——字符串会被原样交给模型，请返回
    简洁、信息密度高的纯文本；要带图就返回 `{ text, images }`。失败直接 `throw new Error(...)`。

## 3. 插件解剖

```js
// ~/.dsc/plugins/my-plugin.js
export const name = '我的插件'            // 可选：管理页显示名（缺省 = 文件名去后缀）
export const description = '一句话描述'   // 可选：管理页描述
export const apiVersion = 2              // 可选：声明兼容的内核 API 版本（版本管理见 §3.1）
export const inject = ['tools', 'commands', 'transcript']  // 声明依赖的服务

export function apply(ctx, config) {     // config = 条目树里该条目的 config 对象（可为空）
  // ctx.<服务名> 在此可用（仅限 inject 声明的）
  // 返回值（可选）= disposer：插件停用/宿主退出时执行（热卸载会立即调用）
  return () => { /* 清理 */ }
}
```

### 3.1 条目树与配置（~/.dsc/plugins.json）

参照 dsh 的声明式装配。文件形状：

```json
{
  "version": 1,
  "entries": [
    { "file": "ping.js", "disabled": false, "config": { "greeting": "hi" } }
  ]
}
```

- `disabled`：停用开关（桌面端「插件」页切换的就是它）；不在 entries 里的文件默认启用。
- `config`：**透传给 `apply(ctx, config)` 第二参**——插件用它读自己的配置，不必再自建
  配置文件。取值统一走 `resolvePluginConfig('<file>', passed)`（`src/core/plugin-registry.ts:246`）：
  装配时那份作底，磁盘上这份覆盖它，所以设置分区保存后正在跑的插件下一次用值就是新值，不用重启宿主。
  读它的内置插件有 `compact`、`approval`、`ask`、`goal`、`prompt`、`host-stdio`，取值范围都带上下限夹取；十七个官方可开关插件（`subagent`、`computer-use`、`web-search`、`approval-floor`、`spill`、`session-search`、`lifecycle-hooks`、`mcp`、`tool-search`、`sandbox`、`schedule`、`lsp`、`browser`、`dock-browser`、`self-improve`、`dsh-compat`、`ops`）里有可调项的那些也照这条路读，并把可调值挂进自己的设置分区；`spill`、`lifecycle-hooks`、`dsh-compat` 三个没有可调项，不读配置。
- **启停热生效**：切换开关 → 内核卸载（调用 disposer）或重新挂载插件，无需重启宿主；
  文件内容变更后重新启用也会加载新代码（按 mtime 破坏模块缓存）。

### 3.2 版本管理（自动回滚）

内核有 API 版本号（当前 `KERNEL_API_VERSION = 6`）。插件声明 `export const apiVersion = 2`：
- 等于内核版本 → 正常挂载；
- **高于**内核（插件要求更新的内核）→ 拒绝挂载、**自动写入停用**（回滚到可用状态），
  管理页显示原因；升级 dsc 后重新启用即可；
- 未声明 → 视为兼容（向后兼容旧插件）。

| 内核 API | 内容 |
|---|---|
| 1 | 初始版本：工具、命令、事件、全部内核服务 |
| 2 | 新增 `settings` 与 `skills` 服务：设置分区、技能来源、市场源三个扩展点；桌面端设置面板与技能中心 |
| 3 | 新增请求组装扩展点：`ctx.prompt.register`（附加系统提示，带 order 刻度）与**命名的请求投影**（当时叫 `transformMessages`，v6 起改名 `registerProjection` 并固定为纯函数）；外部插件可用 `export const settingsSection` 声明自己的设置分区 id |
| 4 | 新增三个内核扩展点：工具守卫链（`ctx.guards.register` / `registerObserver`）、快照片段（`ctx.surfaces.register`）、等人登记（`ctx.waiting.register`）；会话记录多一对按 id 存取的状态（`ctx.session.current().appendState` / `state`） |
| 5 | 新增一个可选服务 `sandbox`（当前档位、强制执行等级、可写根与路径判定；读它要用 `ctx.get('sandbox')`），并把「命令执行器缝」（`src/core/tools/command-runner.ts`，沙箱的容器后端与受限令牌后端换执行体用）开给随包发布的内置插件 |
| 6 | 模型层两条缝：`ctx.llm.registerAdapter`（协议适配器 + 端点 `api` 字段 + `ctx.llm.stream` 派发）；`ctx.prompt.registerProjection`（命名纯投影，接替 v3 的匿名 `transformMessages`，内置 `fold-system` / `drop-images` 为保留名）；会话新增 `session.current().appendNote`（投影注入日志外内容必须落一条） |

`apiVersion = 1` 的旧插件在 v2 内核上照常挂载（判定只拒绝**高于**内核的声明），不用改代码；
但要用 §4.7 / §4.8 的扩展点就必须声明 `apiVersion = 2`。

### 3.3 AI 参与插件管理

内核内置 `plugin_manager` 工具（risk='write'，AI 调用会先经权限模式/审批卡）：
`list`（清单）/ `enable` / `disable`（热启停）/ `install`（安装本地 .js 绝对路径并热挂载）。
用户也可以在会话里输入 `/plugins` 查看清单。给 AI 的指引：安装第三方插件前先 `list`
确认没有同名文件；`install` 只接受绝对路径；版本不兼容的插件会被自动停用并在清单里
标注原因，此时应向用户说明而不是反复重试。

### 3.4 插件从哪来：应用自带包 / profile 组合包 / 自定义单文件

桌面端「插件」页按**来源**分档，档由宿主判（`plugin-loader.ts` 的 `mountRow`），界面只照着分组：

| 来源 | 判定 | 开关 |
|---|---|---|
| 应用自带包 | 行来自 `@pneuma/base`（构建产物 `lib/node_modules/@pneuma/base/cordis.patch.yml`），`source = builtin` | 包清单写了 `pneuma.toggleable: true` 才有开关，默认由行的 `disabled` 定 |
| profile 组合包 | profile `node_modules` 里带 `pneuma.bundle.patch` / `dsh.bundle.patch` 的包，`source = external` | 可拨，默认由行的 `disabled` 定 |
| 自定义单文件 | `~/.dsc/plugins/*.js`，`source = external` | 可拨，默认开 |

内置行里没写 `pneuma.toggleable` 的是**运行内核**（36 行：`llm`/`session`/`tools`/`transcript` 这些构成 Pneuma 本身的东西），
不给开关——停掉它就没有对话能力了，`setPluginEnabled` 会当场回一句「这一档属于运行内核」。
有开关的内置行再分三档：`ui-*` 是**界面单元**（21 个，页面里的一块），标了 `pneuma.experimental` 的是**实验**
（3 个），其余是**官方可开关**（13 个功能插件）。这三档分开画，是因为 21 个界面单元会把功能插件顶到一屏之外，
而实验档里的几件还粗糙、不该和「装了就基本能用」的官方插件混排。

想让一个官方插件先落到「实验」档，在包清单的 `pneuma` 段再写一行 `"experimental": true`。插件中心
（`src/packages/ui-plugins/ui/ui.tsx`）把 `source = builtin`、`toggleable = true` 且带这一笔的行归到
「实验」，不再进「官方可开关」；开关、默认关、详情页配置跟官方插件完全一样，只是换个位置摆。
这一项只在 `toggleable` 的包上有意义：没写 `toggleable` 的包属于运行内核，标了也留在内核档。
链路是清单的 `pneuma.experimental` → `PluginMeta.experimental`（`src/core/plugin-registry.ts`）→
`PluginInfoView.experimental`（`src/contract/plugin.ts`）→ 界面的 `PluginRow.experimental`。
现在标了它的有四个：`dsh-compat`、`ops`、`self-improve`、`office`。
注意凭据在用户那一侧：`overridable` 的包被 profile 里的同名副本顶替时，判据读的是**副本**的清单——
副本没写这一笔，它就回到官方档，这是有意的（分档跟着实际生效的那份代码走）。

包清单没有单独的 JSON 镜像：曾有一份 `docs/plugin-packages.json`，靠手改维护，包一增一减就漂，2026-11-06
删了。要一份完整清单就跑 `numa plugin list`（带每行现在用的哪份代码），或者看
[development.md §4](development.md) 那张功能档表。

`resolution` 决定用户能不能拿 profile 里的同名副本顶替应用那份：`overridable`（缺省）能，`pinned` 不能
（`llm`/`session`/`tools`/`approval` 这 19 个核心包都是 `pinned`）。`engines.pneuma` 判两次——读整包时
一次，挂每一行之前再一次（覆盖版的要求可能与整包不同）；不满足就跳过该行，插件中心把它标成带 problem 的那行，
profile 的 `compatibility.json` 里登记「包名 × 包版本 × 运行时版本」可以放行（一条命令登记三样，
见 `numa plugin allow-version`）。豁免记的是登记那一刻的运行时：契约版本涨一次（0.2.1 → 0.2.2 就是一次），
旧记录不再放行，加载告警与 `numa plugin version-exemptions` 会把重按命令打出来，照抄跑一次即可。

现有的十三个官方可开关插件：默认开的五个是 `web-search`（联网搜索）、`approval-floor`（危险命令硬拦截）、`spill`（长输出转存）、`session-search`（历史会话搜索）、`sandbox`（文件与命令围栏——不配就没有外部进程与外部服务器，且默认档 workspace-write 不挡正常的工作区读写；0.9.0 起连「改动前预览」一起管：写文件、改文件前把 diff 摆进对话流）；默认关的八个是 `subagent`（子智能体与任务板）、`computer-use`（操作电脑桌面）、`mcp`（MCP 外部工具）、`tool-search`（工具按需加载）、`schedule`（定时任务，到点会自己跑模型）、`lsp`（代码跳转与报错）、`browser`（受控浏览器，拉起独立 Chrome）、`dock-browser`（侧栏浏览器）。另有实验档四个，全部默认关：`self-improve`（经验沉淀，会写技能文件）、`dsh-compat`（dsh 插件兼容）、`ops`（文档与批量读取，要先装 dsh-ops）、`office`（Office 文档生成与编辑，纯 JS 库、带三个 npm 依赖所以默认关）。各自干什么、默认开关按什么规矩定，见 development.md §4 那张表。

新增一个功能包要做的三件事：

1. 建 `dsc/src/packages/<id>/`：`package.json`（`pneuma` 段写 `bundle.patch`、`order`、
   `title`、`description`、`resolution`、可选的 `settingsSection`、`toggleable`、`experimental` 与 `engines.pneuma`）、
   `cordis.patch.yml`（`insert` 一行 `{ id, name: '@pneuma/<id>' }`，默认关就加
   `disabled: true`）、`index.ts`（导出插件对象）。`pnpm build` 会把它打进
   `lib/node_modules/@pneuma/<id>`，并按 `order` 合成进 `@pneuma/base`；
   想让用户在插件中心停用它，就在 `pneuma` 段写 `"toggleable": true`——不写等于宣布它是运行内核；
2. 插件如果要对外提供服务，在 `apply()` 末尾 `ctx.provide('<服务名>', {...})`；
   没有对外服务的（例如 `approval-floor`、`spill`）跳过这一步；
3. **不要**把这个可选服务写进 `inject`：插件关着时它不存在，写了 `inject` 会让整个挂载失败。
   别人（比如 runtime 的 `listTeammates`、tool-search 读 MCP 工具目录）要用 cordis 的
   `ctx.get('<服务名>')` 去读，读不到就是 `undefined`。直接写 `ctx.<服务名>?.` 也会被代理拦下抛
   `cannot get property "xxx" without inject`——`?.` 救不了，属性访问本身就先抛了。

配置存在条目树里（`writePluginConfig(file, patch)`）。只改配置值不会把插件点亮：
新建条目时沿用元数据声明的默认开关。

## 4. 服务 API 参考

以下签名来自 `dsc/src/services/types.ts` 与 `dsc/src/contract.ts`，是最准确的依据。

### 4.1 tools —— 注册供模型调用的工具

```ts
ctx.tools.register({
  name: string                              // 模型可见的工具名，全小写、稳定
  description: string                       // 模型据此决定何时调用，写清用途与返回值
  parameters: Record<string, unknown>       // JSON Schema（OpenAI function 格式）
  risk: 'read' | 'write' | 'exec'
  // 可选：转调别人的桥接工具（如 tool_call）用它报出被调工具的真名与真实风险，
  // 守卫链与审批卡就按那一条判定，一次调用只问一遍。返回 undefined = 认不出目标，按自己判定。
  gateAs?(args, cwd): { name, risk, args } | undefined
  run(args: Record<string, unknown>, ctx: { cwd: string; signal: AbortSignal }): Promise<string | ToolOutput>
}) => () => void                            // 返回退订函数
ctx.tools.list(): ToolEntry[]
```

要点：`parameters` 必须是合法 JSON Schema（`{ type: 'object', properties: {...} }`）；
`signal` 中止时尽快返回或抛错；**不要**在 run 里再向用户提问（用审批机制表达风险）。

**按会话取数**（v6，2026-10-28）：宿主同时常驻多个会话的 agent，凡是「跟会话走」的投影都得
问清是谁在问。`ctx.tools.visible(scope?)` 与 `ctx.tools.project(id, (tools, scope) => …)` 的
`scope` 就是这一格（`{ sessionId?, cwd? }`，不传 = 当前查看的会话）。写成读全局状态的话，
用户点开另一个会话就会改掉后台那一轮的工具目录。

**返回图像**（截图类工具）：返回 `{ text: string, images: ['data:image/png;base64,...'] }`
——消息以多模态 content 数组交给模型，**需要端点支持视觉**（如 GLM 视觉系列）；
纯文本端点会报错。参考 `examples/plugins/computer-use.js` 与 `browser-control.js`。

### 4.2 commands —— 注册斜杠命令

```ts
ctx.commands.register(
  { name: 'greet', args: '<名字>', description: '向某人问好' },
  ({ args, runtime, ui }) => {           // args: string[]；runtime: DscRuntime；ui 见下
    ui.notice(`你好，${args[0] ?? '朋友'}`)   // ui.notice(text) → 会话内灰色提示条
    // ui.openPicker()  → 请求打开会话选择面板（桌面端 / TUI 都会响应）
  },
) => () => void
ctx.commands.specs(): CommandSpec[]          // 全部命令（含内置），/help 与补全数据源
ctx.commands.run(input, runtime, ui): boolean // 派发一条 "/..." 输入（一般不需要直接调）
```

命令名小写、无 `/` 前缀；与内置命令同名会覆盖内置项（避免这样做）。

**要不要出现在界面壳的 `/` 菜单里，由 spec 上的一位决定**：外部命令默认**不**进菜单
（失败关闭）。想让它在桌面 / 手机壳的输入框里列出来、也执行得了，注册时多标一位：

```ts
ctx.commands.register(
  { name: 'greet', args: '<名字>', description: '向某人问好', shell: true },
  handler,
)
```

壳那条路是**受限派发** `runUiCommand`（界面通道白名单里的方法）：名字面钉在宿主这份命令表上，
壳只能把名字读出来、再发回来，拿不到 handler，也够不着没标这一位的命令。标之前先量一件事：
**这条命令的动作别超出界面通道已有的权力面**——写文件、改权限旋钮、落信任、退出这类写完面
一律在原生桥单开（与第三方界面插件的信任同一先例，见 §10.3），壳的菜单里只该出现
「列出来也不多给任何东西」的命令。挑选尺子与内置那 25 条的清单（`BUILT_IN_COMMANDS`）写在
`src/packages/commands-core/commands-completion.ts:32`。

### 4.3 transcript —— 会话流（反馈用户的正道）

```ts
ctx.transcript.system(text: string)          // 追加一条 system 提示条目（最常用的反馈方式）
ctx.transcript.emit(event)                   // 折叠一条内核事件（CoreEvent）；插件慎用
ctx.transcript.getSnapshot(): RuntimeSnapshot // 读当前快照（entries/status/sessions…）
ctx.transcript.subscribe(listener): () => void  // 快照变化订阅（useSyncExternalStore 语义）
ctx.transcript.touch()                       // 手动失效快照缓存并通知 UI
```

### 4.4 llm —— 模型路由（只读为主 + 两条注册缝）

```ts
ctx.llm.provider / ctx.llm.model / ctx.llm.effort / ctx.llm.contextWindow   // 当前状态
ctx.llm.route(): LlmRoute               // { api, baseUrl, apiKey, model, maxTokens?, thinking? }
                                        // 注意：返回值含 apiKey，不要打印/落盘
ctx.llm.setModel(provider, model)       // 切换；端点/模型不存在时抛错
ctx.llm.setEffort('default' | 'off' | 'low' | 'high' | 'max')
ctx.llm.listModels(): ModelChoiceView[] // [{ value: '端点/模型', provider, model, description }]

// 模型协议适配器（内核 API v6）：一种线上协议一份实现，端点在 config.yaml 里
// 用 `api: <id>` 选择。重复 id 抛错；返回卸载函数。
const off = ctx.llm.registerAdapter({
  id: 'my-protocol',
  async stream(request, handlers) {     // request: StreamRequest，handlers: { onDelta, onToolPrepare?, onRetry? }
    // 发请求 → 流式回调 handlers.onDelta('text'|'reasoning', piece)
    return { text, reasoning, toolCalls: [], usage, finishReason }   // StreamResult
  },
})
// 派发统一走 ctx.llm.stream(api, request, handlers)——循环/压缩/审批都从这条缝走
```

### 4.5 session / agent / approval / compact

```ts
ctx.session.current(): Session          // Session.meta: { id, cwd, createdAt }；Session.messages: 协议消息数组
ctx.session.open(filePath?: string): Promise<void>  // undefined=新建；传入 jsonl 路径=恢复
ctx.session.refresh(): Promise<void>    // 重扫会话库并合并进目录（读列表用 ctx.session.sessions）
ctx.session.current().appendState(id, payload)  // 自己那块状态写进会话记录（见 §4.9 的键表）
ctx.session.current().state(id)         // 恢复会话时读回来；没写过就是 undefined

// 会话库操作（走 shell 时同样能用，返回结构与设置页同源）
ctx.session.archive(paths: string[]): Promise<SettingsMutation>
ctx.session.restore(paths: string[]): SettingsMutation
ctx.session.purge(paths: string[]): Promise<SettingsMutation>
ctx.session.rename(path: string, title: string): SettingsMutation
ctx.session.setPinned(path: string, pinned: boolean): SettingsMutation
ctx.session.fork(path: string, index: number): SessionForkResult
ctx.session.rewind(path: string, keep: number, text?: string): SettingsMutation

ctx.agent.followup(text: string, images?: string[], sessionId?: string): void  // 以用户身份投递一条消息（触发完整 Agent 回合）
ctx.agent.interrupt(filePath?: string)  // 取消当前回合；给 jsonl 路径就停那个后台会话
// 排队中的输入（回合跑着时插进来的那批）可以干预，都是按下标操作
ctx.agent.editQueued(index: number, text: string): boolean
ctx.agent.removeQueued(index: number): boolean
ctx.agent.steerQueued(index?: number): boolean
ctx.agent.isRunning(filePath: string): boolean
ctx.agent.stop(filePath: string): Promise<void>

ctx.approval.decide(request, signal, options?): Promise<'allow-once' | 'allow-session' | 'allow-always' | 'reject'>
                                        // 编程式审批；options.forceAskReason 强制问人并跳过所有自动放行档
ctx.compact.run(): Promise<void>        // 手动压缩上下文
```

完整的服务方法面以 `src/services/types.ts` 的 `SessionService` / `AgentService` 为准，这里只列插件常碰的那几组。

### 4.6 ui —— DscRuntime（与桌面端/TUI 同一接口）

`subscribe / getSnapshot / submit / interrupt / openSession / compact / setModel /
setEffort / refreshSessions / listModels / listPlugins / setPluginEnabled /
runCommand / answerApproval / exit / dispose`；
内核 API v2 另加技能与设置两批：`listSkills / readSkill / setSkillEnabled /
browseMarket / installMarketSkill / setMarketSources / getSettingsSections /
getSectionValues / setSettingValue / runSettingAction / getModelConfig /
saveProvider / removeProvider / setProviderKey / setDefaultModel`。
插件里通常用不到它（优先用 `agent` / `transcript`，改配置优先用 `settings` 服务）；
`exit()` 会结束宿主进程，务必只用于用户显式退出。

壳（插件化界面）的两条只给界面用的：`listUiCommands()`（`/` 菜单的数据源）与
`runUiCommand(input)`（受限派发，只认标了 `shell: true` 的命令，见 §4.2）。它们同时也在
界面通道白名单里，所以页面里的第三方界面插件够得着；`runCommand`（任意命令）不在那条
白名单上，只有宿主进程内部协议与 TUI 能调。

### 4.7 settings —— 往桌面端设置面板加一个分区

```js
const off = ctx.settings.registerSection({
  id: 'my-plugin-prefs',              // 导航键，建议 `<插件名>-<分区>`；内置 id 见下方规则
  title: '我的插件',                   // 左栏标题（插件贡献的分区会带上「插件」标记）
  subtitle: '轮询与同步设置',           // 可选：分区标题下的一行说明
  order: 30,                          // 小者在前；内置：通用 0 / 模型 10 / 预设 15 / 技能 20 / 用量 25 / 归档 30 / 终端 35 / 关于 900
  fields: () => [                     // 每次打开分区都调用；返回值必须能 JSON 序列化
    { type: 'switch', key: 'enabled', label: '启用轮询' },
    { type: 'select', key: 'interval', label: '间隔', options: [{ value: '60', label: '1 分钟' }, { value: '300', label: '5 分钟' }] },
    { type: 'text', key: 'webhook', label: 'Webhook', placeholder: 'https://…', mono: true },
    { type: 'number', key: 'retries', label: '重试次数', min: 0, max: 5 },
    { type: 'info', label: '数据目录', text: '/home/me/.dsc/cache/ping', mono: true, copyable: true },
    { type: 'button', action: 'sync-now', label: '立即同步', style: 'ghost' },
  ],
  values: () => ({ enabled: true, interval: '60', webhook: '', retries: 3 }),
  save: (key, value) => {             // 返回字符串或抛异常 = 失败原因，桌面端就地显示
    if (key === 'retries' && Number(value) < 0) return '重试次数不能是负数'
    state[key] = value
  },
  action: (name) => {                 // 按钮；返回字符串 = 完成后的提示文案
    if (name === 'sync-now') return `已同步 ${state.webhook}`
  },
})
return off                            // MUST 在 disposer 里退订
```

规则：
- 控件只有 `text` / `number` / `select` / `switch` / `info` / `button` 六种，样式由桌面端统一决定，
  别指望像素级控制，也不要塞 HTML；
- `fields()` 与 `values()` 每次打开分区都会调用，可随状态返回不同清单；
- `save()` 抛异常与返回字符串等价，都是一句就地错误（不会弹全局提示条）；
- 分区被停用时 disposer 执行完，分区立刻从左栏消失，用户已存的值不受影响；
- id 撞了内置的 `general` / `models` / `presets` / `skills` / `usage` / `archive` / `tui` / `about` 时，
  这个分区被忽略（设置面板里看不到），会话里会多一行系统提示说明原因，插件其余部分照常挂载；
- **默认只在插件中心那张卡上出现**：要在桌面端设置页左栏也列出，`registerSection` 加第二参
  `{ inSettings: true }`（内核级功能用它；普通插件保持不传，避免同一处配置两个入口）；
- `custom: true`（界面由桌面端自己画）只给内置的「模型」「技能」分区用，
  插件请拆成几个普通分区，不要指望桌面端为你的分区写特判。

### 4.8 skills —— 挂一个技能来源或市场源

```js
const offProvider = ctx.skills.registerProvider({
  name: 'team-skills',                // 进 SkillInfoView.source，技能中心当成来源标记
  rank: 500,                          // 重名裁决：小者赢。内置目录占 100/200/300/400，插件用 500+
  list: (cwd) => [
    { name: 'deploy', description: '部署到测试环境', whenToUse: '用户说「部署」时', source: 'team-skills', rank: 500, modelInvocable: true, userInvocable: true, local: false },
  ],
  get: (name) => (name === 'deploy' ? { name, description: '部署到测试环境', content: '正文（Markdown）' } : undefined),
})
const offMarket = ctx.skills.registerMarket({
  name: 'internal',
  browse: async (refresh) => [{ name: 'deploy', description: '部署到测试环境', source: 'internal', installed: false }],
  install: async (name) => `已安装 ${name}（来自 internal）`,   // 返回一句给用户看的落点说明
})
ctx.skills.userDir                    // ~/.dsc/skills，技能中心「导入技能」的目标目录
ctx.skills.catalogText()              // 模型可见目录文本（只有名字 + 一句话说明）
return () => { offProvider(); offMarket() }
```

规则：
- `local: false` 的虚拟条目在技能中心只展示，没有启停开关（启停只对本地文件生效）；
- 来源清单变了要发 `ctx.emit('dsc/skills-changed')`，桌面端与模型可见目录都会重取；
- 正文会原样进入模型上下文，别塞密钥；描述写清「做什么 + 何时用」，模型据此决定是否调用。

### 4.9 guards / surfaces / waiting —— 内核的三个挂入点

内核 API v4 加的三个扩展点，外加会话记录里那一块自己的状态。共同点：`register(...)` 返回
退订函数，插件卸载就在下一次判定 / 下一次装配快照前生效；同 id 再注册算顶掉前一份。

```js
// 1) 工具动手之前拦一道。order 小的先问：灾难地板 5、沙箱 8、协作模式 10、安全钩子 20 / 25、审批 30。
//    裁决三种：deny（当场拒，reason 原样回给模型）/ pass（免问直接执行）/ defer（问下一位）。
//    守卫自己抛错按 deny 处理——坏掉的闸门不该等于放行。
const offGuard = ctx.guards.register({
  id: 'my-plugin',
  order: 20,
  decide(input) {
    // input: { toolName, risk, cwd, args, target?, command?, signal }
    if (input.toolName === 'bash' && /sudo/.test(input.command ?? '')) {
      return { action: 'deny', reason: '这个插件不许代你跑 sudo' }
    }
    return { action: 'defer' }
  },
})

// 2) 改写工具的输出（进会话日志与回显之前）。内置刻度：密钥遮红 10、大输出溢出 50。
const offWatch = ctx.guards.registerObserver({
  id: 'my-plugin',
  order: 50,
  observe: (toolName, text) => text.replace(/秘密/g, '██'),
})

// 3) 界面快照里的一块状态投影：先在 contract.ts 的 RuntimeSurfaces 上声明合并这个键，
//    再来登记取值函数。装配快照的那一层不认识你的功能，它只问注册表要全部片段。
const offFace = ctx.surfaces.register('myPanel', () => ({ open: panelOpen }))

// 4) 有张卡片正挂着等用户点：登记一个「现在是否在等」的问法。
//    会话目标的自动续跑会看 ctx.waiting.any 刹车，免得卡片挂着没答就自己往下跑。
const offWaiting = ctx.waiting.register('my-plugin', () => panelOpen)
```

自己那块状态要跟着会话走，就写进会话记录（先在 `src/core/session.ts` 的 `SessionStateMap`
上声明合并这个键，`appendState` 与 `state()` 的类型才对得上）：

```js
ctx.session.current().appendState('myPanel', { open: true })   // 写一条 { type:'state', id, payload }
ctx.session.current().state('myPanel')                          // 恢复会话时读回来
```

这四样都是**注册**，不是改内核：内置的协作模式闸门、审批卡、灾难地板、安全钩子、生命周期钩子、任务清单、计划评审、会话目标、密钥遮红、大输出溢出全都挂在这些点上，外部插件走同一扇门。

快照片段还有两条约定（第十一批起写清楚，两处都有实例）：

1. **拉取式，帧要有人抖**：`read()` 在每次装配快照时被调用，装配的触发是宿主自己广播的
   `dsc/changed`——你的状态变了却不 emit，界面就一直看着旧值。没人调工具的那种变化尤其要
   自己抖：后台作业完成（`plugins/tools-default.ts` 的 `notify`）、终端会话自己退出
   （`TerminalTable` 的 `onExit`）、界面动作改了状态（`stopBackground` 收尾）都手写了一句
   `ctx.emit('dsc/changed')`。
2. **可能缺席的面写成可选键**：功能整体可能不存在的投影（例如 schedule 插件默认关着，
   所以 `RuntimeSurfaces.scheduled?: ScheduledTaskView[]`）在契约上就该是可选键，
   界面按「没有这一区」处理——不要给个空壳骗界面画出空列表来。
3. **按会话出的面，用 `ctx.session.current()` 筛**（第十二批的两处实例：后台活清单只出
   `owner === 当前查看会话` 的活、计划目录读本会话的 `plans` 账）。因此 `ctx.session` 要
   写进 `inject`——**少写一个名字的失败方式很静默**：read 里访问 `ctx.session` 会抛
   「cannot get property "session" without inject」，被快照装配的 try/catch 吞成「留旧值」，
   没有旧值时整个键从快照缺席。状态账用 `appendState` 存数组负载时记得留上限（内存整表换、
   磁盘追加一条，账会随会话增长）。

有些服务是可选的（插件关着时整个不存在，或者只在某些入口才登记），读它们只能用 `ctx.get('<服务名>')`，不能写进 `inject` 也不能用 `ctx.<服务名>?.`：`team`（智能体团队）、`mcp`（MCP 客户端）、`sessionSearch`（会话全文检索）、`approvalFloor`（灾难地板的只读视图，插件关着时不存在）、`interactive`（界面可达性，只有 tui 与 host-stdio 入口才登记）、`sandbox`（沙箱）、`lsp`（LSP 代码智能）、`backgroundWorks`（后台作业与终端会话的收口，tools-default 提供）。例如 tool-search 读 MCP 工具目录就是 `const mcp = ctx.get('mcp')`，读到 `undefined` 就当没接 MCP；审批插件读 `ctx.get('interactive')`，读到 `undefined` 且不是终端直连就当「没人能回答审批卡」。

### 4.10 prompt —— 附加系统提示与命名投影

```js
// 1) 附加系统提示（v3 起有）：每次组装请求时调用取文本；order 决定段次。
const offText = ctx.prompt.register('my-plugin', () => '我这段话每次都进系统提示', { order: 60 })

// 2) 命名投影（v6）：改写发给模型的消息。**必须是纯函数**——同一输入永远同一输出、
//    不碰注册表之外的任何状态。dsh 的「Model-visible ⟺ logged」不变量靠它成立：
//    模型看见什么 = 会话日志原文按 order 应用全部投影。
const offProj = ctx.prompt.registerProjection('my-plugin-prune', (messages) => {
  // 例：把过期截图从历史里裁掉
  return messages
}, { order: 60 })   // 内置刻度：插件投影 60（缺省）、fold-system 500（多条 system 并进头部）、drop-images 900（模型没勾照片时兜底）

// 3) 投影往请求里**加**日志上没有的内容时，必须同时落一条 note：
ctx.prompt.registerProjection('my-inject', (messages) => {
  const extra = takePending()
  if (extra === '') return messages
  ctx.session.current().appendNote('my-inject', extra)   // 没有这条，模型看到的东西就没法从日志重建
  return [...messages, { role: 'system', content: extra }]
})
```

规则：`fold-system` / `drop-images` 是内核保留名，同名注册直接报错；投影抛错时这一轮
跳过它并发一条通知，不拖垮请求；`transformMessages`（v3 的匿名改写）已移除，迁移就是把
函数换成命名投影。

**按会话取数**（v6）：附加提示的回调、骨架取舍都一样多收一格 `scope`
（`(scope?) => string` / `(ids, scope?) => ids`），`ctx.prompt.systemPrompt(cwd, scope?)` 把它
一路传下去。不传按当前查看的会话算。模式（预设）就是靠这一格做到「每个会话记自己那一档」。

### 4.11 media-gen / ocr —— 可选服务上的协议与引擎注册

`@pneuma/media-gen`（图像 / 视频生成）与 `@pneuma/ocr`（识图）都用 `provide()` 对外开了一个**可选服务**。这两个包**默认关**，所以第三方插件读它们要遵守一条：用 `ctx.get('名字')` 读，**不要写进 `inject`**——写进 `inject` 等于声明「本插件依赖它」，它没开时你的插件会跟着装不上；用 `ctx.get` 读不到就当主包没开，跳过注册，自己的功能照常可用。

```js
// media-gen：注册一种生成协议。注册后设置页协议下拉多一项，服务行 protocol 列可选它。
const mediaGen = ctx.get('mediaGen') // { registerAdapter, listAdapters } | undefined
mediaGen?.registerAdapter({
  id: 'my-protocol', // 唯一；与内置 openai-images / async-template / jimeng-seedance 撞名会抛错
  label: '我的协议', // 设置页下拉里显示的名字
  kind: 'video', // 'image' | 'video'
  async generate(input, c) {
    // input：{ prompt, size?, count?, durationSeconds?, negativePrompt?, referenceImage? }
    // c：{ baseUrl, model, apiKey, options, signal, onProgress?, timeoutSeconds, fetchImpl? }
    // 返回 { items: [{ bytes, mime, name }], text: '给模型看的一句结论' }，落盘与卡片由主包做
    return { items: [{ bytes: Buffer.from('…'), mime: 'video/mp4', name: 'clip.mp4' }], text: '已生成 1 段视频' }
  },
  async test(c) {
    return '端点与鉴权正常' // 可选：设置页「测试连接」，别发真生成请求（那是花钱的）
  },
})
```

```js
// ocr：注册一个识别引擎。注册后设置页引擎下拉与工具参数 engine 都能选它，也能排进回落顺序。
const ocr = ctx.get('ocr') // { registerEngine, listEngines } | undefined
const offEngine = ocr?.registerEngine({
  id: 'my-engine', // 唯一；与内置 vision / windows / cloud 撞名会抛错
  label: '我的引擎',
  async available() {
    return true // 只回答「现在能不能用」，不要在这里读图
  },
  async unavailableReason() {
    return '缺了什么、怎么装' // 可选：不可用时给人看的原因（进设置页「测试」与回落通知）
  },
  async recognize(input, c) {
    // input：{ imagePath, mime, lang? }；c：{ signal }
    return { text: '识别到的文字', engine: 'my-engine', ms: 12 }
  },
}) // 返回退订函数，插件卸载时调它
```

几条规矩：

- **所有权归主包**：注册项住在主包的注册表里（注册顺序决定下拉顺序，内置的排在前面）；主包卸载时服务消失，第三方注册的项随之不可用。`registerEngine` 返回退订函数，建议在 `ctx.effect` 或插件的 `dispose` 里调；`registerAdapter` 没有退订函数，第三方插件卸载后它的协议名仍留在表里直到宿主重启。
- **id 撞名当场抛错**，不静默覆盖内置项——两个插件抢一个 id 属于装配错误。
- **别在注册时联网或读密钥**：探测放到 `available()` / `test()` 里；密钥走 `resolveCredentialRef` 从 `~/.dsc/credentials.yaml` 读，别自己找文件。
- 完整接口、内置实现与已知限制见 [media-gen README](../src/packages/media-gen/README.md) 与 [ocr README](../src/packages/ocr/README.md)。

## 5. 事件

`ctx.on(事件名, 处理器)` 监听、`ctx.emit(事件名, 载荷)` 发布（插件可发布自定义事件，
命名建议 `dsc/plugin/<插件名>/<事件>` 避免冲突）：

| 事件 | 载荷 | 触发时机 |
|---|---|---|
| `dsc/changed` | — | 任何影响快照的状态变化后 |
| `dsc/notice` | `(text, kind?: 'compaction', sessionPath?)` | 请求写一条 system 条目（`kind` 只给压缩摘要用的那类标记） |
| `dsc/session-open` | `({ session, filePath })` | 会话已切换（`filePath` 为 undefined 表示新建） |
| `dsc/exit` | — | 请求收尾；监听器须同步执行 |
| `dsc/open-picker` | — | 命令请求打开会话选择面板（`/resume`） |
| `dsc/open-models` | — | 命令请求打开模型选择面板（`/model` 无参数） |
| `dsc/dock-data` | `(id, data)` | dock 终端输出流（desktop-dock → 界面面板） |
| `dsc/skills-changed` | — | 技能清单或启停状态变化（agent 据此重算模型可见目录） |
| `dsc/mode-changed` | `(mode: CollaborationMode)` | 协作模式换档（含启动时那一次）。审批卡据此写当前档位，不必反过来问模式服务 |
| `dsc/preset-changed` | `(name: string)` | 模式（预设）换了一个；想知道「工具目录刚变了」的功能点听它 |
| `dsc/turn-start` | `(payload: TurnSignal)` | 一轮开始。压缩插件数着它做 `/compact` 的运行中守卫；0.6.48 起带会话归属 |
| `dsc/turn-end` | `(reason: 'completed' \| 'aborted' \| 'error', payload: TurnSignal)` | 一轮结束。只有 `completed` 会触发会话目标的自动续跑 |
| `dsc/agent-status` | `(payload: AgentStatusPayload)` | 某会话运行状态变化（working / awaiting-approval / idle），侧栏状态点与未读徽标的数据源 |
| `dsc/side-ask-chunk` | `({ id, delta, done? })` | 旁问的增量（`id` 是这次旁问的票据；`done` 为真表示流已收尾） |
| `dsc/compacted` | — | 历史刚被压缩掉；加载时冻结的东西（如记忆栏）要重算 |
| `dsc/compacting` | `(running: boolean, sessionPath?)` | 压缩开始 / 结束，界面据此在消息流尾部画活动行（0.7.2） |
| `dsc/context-used` | `(tokens: number, sessionPath?)` | 压缩完成后的上下文占用**估算**（压缩本身不发请求，权威读数要等下一次真请求才回来，0.7.2） |
| `dsc/plan` | `(plan: PlanView, sessionPath?)` | 计划卡的内容有变（写出来、被批准或被驳回） |

内核事件全集以 `src/services/types.ts` 的 `Events` 接口为准，共 18 个；插件自己发的事件用
`dsc/plugin/<插件名>/<事件>` 这样的名字，别占用 `dsc/` 下面的顶级名字。

## 6. 示例

> **综合参考**：`examples/plugins/browser-control.js`——外部插件里最长的一份：单工具 `browser`
> 按 action 分发、自己起受控浏览器子进程、经 CDP 的 WebSocket 收发、截图以图像返回模型，
> 带私有状态与卸载清理。要写「拉外部进程 + 返回图像」这类插件先读它；同类参照还有
> `examples/plugins/computer-use.js`（PowerShell 驱动 Windows 桌面）。
>
> **界面扩展参考**：`examples/plugins/settings-demo.js`——一个插件同时注册设置分区
> （含 switch/select/text/button）、一个虚拟技能来源、一个私有市场源。

### A. 最小命令插件（消费条目树 config）

```js
export const inject = ['commands']
export function apply(ctx, config) {
  const greeting = (config && config.greeting) || '你好'
  const off = ctx.commands.register(
    { name: 'roll', args: '[面数]', description: '掷一个骰子' },
    ({ args, ui }) => {
      const faces = Number(args[0]) || 6
      ui.notice(`${greeting}：🎲 ${1 + Math.floor(Math.random() * faces)}`)
    },
  )
  return off
}
```

对应条目树：`{ "file": "my-plugin.js", "disabled": false, "config": { "greeting": "嗨" } }`。

### B. 工具插件（带 JSON Schema 与风险分级）

```js
export const inject = ['tools']
export function apply(ctx) {
  const off = ctx.tools.register({
    name: 'word_count',
    description: '统计一段文本的字符数与词数。需要统计长度时使用。',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string', description: '要统计的文本' } },
      required: ['text'],
    },
    risk: 'read',
    async run(args) {
      const text = String(args.text ?? '')
      return `chars=${text.length} words=${text.split(/\s+/).filter(Boolean).length}`
    },
  })
  return off
}
```

### C. 事件监听 + 状态维护 + 清理

```js
export const inject = ['transcript', 'session']
export function apply(ctx) {
  const openedAt = new Map()                       // 插件私有状态
  const offSession = ctx.on('dsc/session-open', ({ session, filePath }) => {
    openedAt.set(session.meta.id, { at: Date.now(), resumed: filePath !== undefined })
    ctx.transcript.system(`[my-plugin] 会话 ${session.meta.id.slice(0, 8)} 已就绪`)
  })
  const offNotice = ctx.on('dsc/notice', (text) => { /* 按需响应 */ })
  return () => {                                   // 停用/退出时必须清干净
    offSession()
    offNotice()
    openedAt.clear()
  }
}
```

### D. 界面扩展：设置分区 + 技能来源 + 私有市场源

完整可运行版本见 `examples/plugins/settings-demo.js`。骨架：

```js
export const name = '设置与技能示例'
export const description = '演示设置分区、技能来源、市场源三个扩展点'
export const apiVersion = 2
export const inject = ['settings', 'skills', 'transcript']

export function apply(ctx, config) {
  const state = { ...(config ?? {}), enabled: true, interval: '60', note: '' }

  const offSection = ctx.settings.registerSection({
    id: 'settings-demo-prefs',
    title: '示例插件',
    subtitle: '演示：控件声明由桌面端渲染，值存在插件里',
    order: 30,
    fields: () => [
      { type: 'switch', key: 'enabled', label: '启用', help: '关掉后技能来源不再贡献条目' },
      { type: 'select', key: 'interval', label: '轮询间隔', options: [{ value: '60', label: '1 分钟' }, { value: '300', label: '5 分钟' }] },
      { type: 'text', key: 'note', label: '备注', placeholder: '随便写点什么' },
      { type: 'button', action: 'reset', label: '恢复默认', style: 'ghost' },
    ],
    values: () => ({ enabled: state.enabled, interval: state.interval, note: state.note }),
    save: (key, value) => {
      if (key === 'interval' && !['60', '300'].includes(String(value))) return '间隔只能是 1 分钟或 5 分钟'
      state[key] = value
    },
    action: (name) => {
      Object.assign(state, { enabled: true, interval: '60', note: '' })
      ctx.emit('dsc/skills-changed')
      return '已恢复默认'
    },
  })

  const offProvider = ctx.skills.registerProvider({
    name: 'settings-demo',
    rank: 500,
    list: () => (state.enabled ? [{ name: 'demo-skill', description: '演示技能：说明写清做什么', whenToUse: '用户说「演示一下」时', source: 'settings-demo', rank: 500, modelInvocable: true, userInvocable: true, local: false }] : []),
    get: (name) => (name === 'demo-skill' ? { name, description: '演示技能', content: '# 演示技能\n\n正文由插件返回，会进入模型上下文。' } : undefined),
  })

  const offMarket = ctx.skills.registerMarket({
    name: 'settings-demo',
    browse: () => [{ name: 'demo-skill', description: '演示技能', source: 'settings-demo', installed: false }],
    install: (name) => `演示源不落地文件，直接用「技能」页的开关启用（${name}）`,
  })

  return () => { offSection(); offProvider(); offMarket() }
}
```

## 7. 交付前验证清单（AI 必须逐项执行）

1. **语法**：`node --check <文件>`（若报 "Cannot use import statement"，见 §8 首条）。
2. **安装**：把文件放进 `~/.dsc/plugins/`（或让用户走桌面端「+ 添加插件」）。
3. **加载**：重启宿主（桌面端插件页右上角电源按钮）。若加载失败，宿主会写
   system 条目「外部插件加载失败（…）：…」——修好再继续。
4. **功能**：命令插件 → 让用户输入 `/<命令名>`；工具插件 → 在对话里诱导模型调用并确认
   结果返回；事件插件 → 触发对应场景（如切换会话）。
5. **展示**：桌面端「插件」页确认 name/description 出现且开关可用。
   注册了设置分区 → 打开**插件中心那张卡**，确认分区列出、控件能读写、校验失败时错误就地显示；
   只有 `registerSection` 传了 `{ inSettings: true }` 的分区才会进设置页左栏，没传就别去左栏找。
   注册了技能来源 → 打开「技能」页，确认条目带来源标记且 `/技能名` 能调用。
6. **risk 一致**：每个工具的 `risk` 与它实际做的事一致（只读 `read`，写文件 `write`，
   执行命令 `exec`）；`exec` 类确认每次弹审批卡。
7. **清理**：每个注册点的退订函数都进了 `apply` 返回的 disposer；停用后工具从注册表消失、
   监听不再触发。
8. **反复启停**：停用再启用一次，功能照常且没有重复注册（重复 = 有注册点漏了退订）。
9. **日志一致**：用了 `registerProjection` 且注入日志外内容时，配了 `appendNote`。
10. **清理文件**：临时测试文件删除；若插件不应保留，移除文件并重启宿主。

## 8. 常见错误

| 症状 | 原因与修法 |
|---|---|
| 加载报 "Cannot use import statement outside a module" | 运行环境过旧、未启用 module 语法探测。在插件文件同目录放 `package.json` 内容 `{"type":"module"}`，或改写为 CommonJS（`exports.apply = ...`） |
| 插件没被加载 | 文件不在 `~/.dsc/plugins/`；后缀非 `.js`；条目树里 `disabled: true`；宿主未重启（目录里**新放入**的文件需重启或用 plugin_manager 工具 install） |
| 管理页显示 ⚠ 版本不兼容 | 插件 `apiVersion` 高于内核；升级 dsc，或把插件 `apiVersion` 降到当前内核版本 |
| `ctx.tools` 等是 undefined | 忘了在 `inject` 里声明该服务 |
| 控制台刷 `cannot get property "xxx" without inject` | 那是可选服务（插件关着时不存在）。别把它写进 `inject`，读它的人改用 `ctx.get('xxx')`；`ctx.xxx?.` 不算，属性访问就先抛了 |
| 桌面端看不到任何输出 | 用了 console.log；反馈必须走 `transcript.system` / `ui.notice` |
| 模型从不调用你的工具 | description 太弱或 parameters 不是合法 JSON Schema；name 要让模型望文生义 |
| 设置分区/技能来源没出现 | `inject` 里忘了声明 `settings` 或 `skills`；或分区 id 撞了内置的 `general/models/presets/skills/usage/archive/tui/about`（该分区被忽略，会话里有一行提示） |
| 设置分区只在插件卡上、设置页左栏没有 | 没传第二参 `{ inSettings: true }`——壳只列 builtin 分区与显式声明进设置页的插件分区 |
| 设置分区里控件点不动、值不回填 | `values()` 返回的 key 和 `fields()` 里的 `key` 对不上；或 `values()` 返回了不能 JSON 序列化的对象（函数、Date） |
| 技能中心有条目但 `/名字` 调不动 | 条目 `userInvocable` 为 false，或名字撞了内置命令（内置命令 25 条，全表在 `src/packages/commands-core/commands-completion.ts` 的 `BUILT_IN_COMMANDS`，或直接敲 `/help` 看） |
| 写入类工具绕过审批直接执行 | risk 误标为 `'read'`——写文件/执行命令必须是 `'write'`/`'exec'`（权限模式 readonly 下一律拒绝） |
| 模型收到的工具结果是 `[object Object]` | `run` 返回了对象，改回字符串（或规范的 `{ text, images }`） |
| 停用后功能还在 | 没保存退订函数，热卸载时旧监听没卸掉 |
| 运行时提示请求与日志对不上 | 投影注入了日志外内容却没 `appendNote` |
| 插件被启用但行为还是旧的 | 文件变更后需重新停用→启用（或重启宿主）以触发重载 |

## 9. dsh 兼容层（挂载 DeepSeek Harness 的插件）

> 本节是速查；**逐插件的判定流程、API 映射表与实测坑见
> [dsh-plugin-porting.md](dsh-plugin-porting.md)（dsh 插件适配指南）**。

dsh（DeepSeek Harness）的外部插件与 dsc 同为 cordis 模块插件（命名导出 `inject`/`apply`），
cordis 版本一致，所以**一部分 dsh 插件可以直接挂到 dsc 上跑**。开关是官方可开关插件
「dsh 兼容层」（`dsh-compat`，默认关——它会改变外部插件的模块解析与工具注册行为，
按「拉起外部机制的默认关」的规矩走）。

### 9.1 支持范围

| dsh 插件用到 | dsc 兼容层给什么 |
|---|---|
| `inject: ['tools']`，`ctx.tools.register(defineTool({...}))` | 直接支持：ToolDefinition 转成 dsc 工具条目——参数 schema（defineTool 编译出的 JSON Schema）原样透传、`execute(args, exec)` 的 `exec.signal` 对应 dsc 取消信号、模型可见内容由 `output.render` 折成文本、`timeoutMs` 到点放弃等待 |
| `inject: ['logger']`，`ctx.logger.warn/error(...)` | 直接支持：cordis 内置 logger 管道 + 桥，warn/error 镜像进对话流（`[dsh 插件·名字]` 前缀），info/debug 不落地 |
| `export const Config = z.object({...})`（schemastery） | 挂载时调用一次做配置校验，失败响亮回滚（提示检查 plugins.json 的 config） |
| `output.presentCall` / `presentResult`（卡片视图） | 直接支持：卡片数据随工具结果落到 `presentation`，界面认得 `diff` / `terminal` 两种形态，其余回落通用工具卡（数据不丢）。注意 `presentResult` 的**第二个参数是渲染后的结果**，不是工具的规范值——要画改前改后得自己在 `execute` 里记 |
| `projectContent` / `finalizeContent`（改写模型可见内容） | 直接支持：顺序是 `execute` → schema 校验 → `render` → `projectContent` → `finalizeContent`。两个钩子都只认「返回内容块数组」这一种替换信号（返回 `undefined` 或抛错都保留原内容，抛错另留一行 stderr）。失败结果也会过一道 `finalizeContent`（`projectContent` 不跑），所以「把长输出截断」这类钩子能连错误文案一起裁 |
| `inject` 里出现 `sessionProjections` / `agents` / `goals` / `systemPrompt` 等 | **不支持**：这些要整个 dsh 会话语义，挂载被拒绝并列出缺的服务名 |
| `ctx.on('llm/stream')`（waterfall，包住下游流读 usage chunk） | 直接支持：每次模型调用派发一次，chunk 里的 token 数就是这次调用的真实值；插件抛错只留一行 stderr，不影响回合 |
| `ctx.on('session/event')`（回合过程） | 支持一部分：`turn/start`、`step/start`、`assistant/message`（带 `usage`）、`tool/call`、`tool/result`、`step/end`、`turn/end`、`user/message`；`request/header` / `compaction/summary` / 逐帧 `assistant/chunk` 不发（给不出真的就不编） |
| `ctx.get('sessionPersistence')` / `ctx.get('sessions')`（读历史） | 只读桥：`list` / `stat` / `open(id,'read')` 与 `list` / `get` / `has`；事件已是 dsh 类型（`user/message` / `assistant/message` / `tool/result`），用量挂在助手消息的 `usage` 上。写方法一律抛中文错误。**这两个名字别写进 `inject`**（不是 cordis 服务） |

`defineTool`、`z`、`@deepseek-ai/cordis` 这些 `@deepseek-ai/*` 导入不用装——兼容层把插件
目录里的这类导入重定向到 dsc 自带的 `@deepseek-ai/dsh-tools`（精确 pin 的 0.2.2-rc.1，与
基准源码同一个发布标签）与 cordis（保证单实例）。**cordis 版本必须两边一致**，升级 dsc 依赖时留意：
`dsh-tools` 的 peer 声明写的是 `cordis ~4.1.0`，dsc 现在也是 4.1.0，两边对齐了。
2026-11-05 那次从 0.2.1-rc.3 / cordis 4.0.4 一起升上来：cordis 4.1 把「装载时定格的依赖快照」
由 `fiber.store` 改名成 `fiber.committed`，界面壳里读它的那一处已跟着改（`ui-boot/ui/cordis-host.ts`）。

用量口径的坑（2026-10-26 修）：dsc 的 `inputTokens` 是 `prompt_tokens` 总量、缓存命中**含在
内**；dsh 的 `TokenUsage` 分项互斥（命中单列在 `cacheReadTokens`，计费三项相加）。兼容层在
出口处换算（`toDshUsage()`），插件拿到的就是 dsh 口径——自己再算一遍会把命中收两遍钱。

### 9.2 risk 映射（dsh 没有这个概念）

dsh 工具没有 risk 分级；转进 dsc 后缺省 `risk: 'exec'`（每次调用都过审批卡，宁多问不漏问）。
想放宽，在插件条目配置里写（`~/.dsc/plugins.json` 该条目的 `config`）：

```json
{ "file": "dsh-some-tool.js", "disabled": false, "config": { "risk": "read", "risks": { "dsh_echo": "read", "dsh_deploy": "write" } } }
```

`risk` 是这份插件全部工具的缺省，`risks` 按工具名覆盖；每次注册现读，改完重新启用插件即生效。

### 9.3 装一个真实的 dsh 插件

```sh
# dsh 插件是 npm 包时：把它的依赖连同本体装进插件目录（npm ≥7 会自动装 peer 依赖）
cd ~/.dsc/plugins && npm install <dsh 插件包>
# 然后在 config.yaml 的 plugins 段声明入口（包的 lib/index.js），或复制成单文件
```

自包含的 dsh 风格插件见 [examples/plugins/dsh-style-clock.js](../examples/plugins/dsh-style-clock.js)
（`dsh_clock` 演示工具与 logger，`dsh_write_note` 演示 `presentResult` 的 diff 卡）；
兼容层的自检（解析钩子、工具兼容面、logger 桥、不支持项拒绝）跑 `pnpm run check:dsh`；
卡片这条链路的真机走查跑 `node scripts/ui-dsh-card-e2e.mjs`（真宿主 + 假端点 + 真 Chromium，
断言卡展开后 `.diff-body` 在、文件真被写了，并留一张 `desktop/shots/dsh-diff-card.png`）。

---

## 10. 界面插件（`@dsc/ui` 契约）与版本纪律

宿主插件（上文 1–9 节）扩展**内核**；界面插件是另一条体系：一个 CJS bundle（构建产物外裹
`(globalThis.__DSC_UI_FACTORIES__ ??= {})[id] = function (require, module, exports) {…}`），
`apply(ui)` 里往槽位注册表登记组件，由浏览器壳或终端壳装载。两条体系版本独立、并存不合并。

### 10.1 契约版本与门禁

- 界面插件面对的契约是 **`@dsc/ui`**（壳的导出面 + 槽位语义 + 清单字段含义），契约版本就是
  `ui-shell/package.json` 的 `version`（当前 **0.9.0**，构建时写进 `lib/ui/plugins/manifest.json`
  顶层 `apiVersion`）。
- 第三方界面插件**必须**声明自己对着哪个区间（`plugin.json` 的 `api` 字段，semver，如
  `^0.9.0`）。宿主在组启动图时做 `satisfies(壳版本, 区间)` 判定：不满足就**不进启动图**，
  原因（「插件 X 要求 @dsc/ui ^0.10.0，当前壳 0.9.0，已跳过加载」）进诊断区。判定在宿主侧，
  浏览器产物里没有 semver。
- `workspace:` 前缀与非法区间一律拒绝——**请写具体版本区间**，没有「等于当前」的猜法。
- 豁免通道第一期不做。

### 10.2 升级纪律（壳作者遵守；插件作者按它写区间）

| 改动 | 版本动作 |
| --- | --- |
| 删导出、改导出语义、改槽位 options 形状、改 `inject`/清单字段含义 | **主版本 +1** |
| 纯增量（新导出、新槽、新可选字段） | 次版本 +1 |
| 修 bug 不改形状 | 补丁 +1 |

插件作者按此写区间：只用旧能力写 `^0.9.0`；用上新能力再抬下限。区间写宽了在语义变更的
大版本里会「加载成功但行为不对」——这正是门禁防的事，区间别写宽。

### 10.3 第三方界面插件：目录形状、信任与 rev

**装在哪**：`~/.dsc/plugins/<目录名>/`（宿主插件与界面插件同住一个目录）：

```
~/.dsc/plugins/demo-greeter/
  plugin.json     ← { "api": "^0.9.0", "platforms": ["web", "tui"], "phase": "early" }（api 必填）
  ui/client.js    ← 界面半边（CJS 工厂，注册名必须等于目录 id）
```

最小可抄的例子在 [examples/ui-plugin-demo/](../examples/ui-plugin-demo/)（手写 CJS，无需构建工具；
正式开发用打包器按同样的包装形状产出）。

**首次安装的信任确认**：发现新目录后宿主**不装载**，会话流里出现「还没有信任记录」提示；
用 `/ui-trust <目录名>` 确认——它会摊开这个插件声明对着哪个契约版本、跑在哪种壳、能调什么
（界面通道白名单方法 + 桌面窗口的原生桥），答一次落盘（`plugins.json` 顶层 `uiTrust` 段），
不是每次问。停用与宿主插件同格：`plugins.json` 的 `entries` 里写
`{ "file": "demo-greeter/ui/client.js", "disabled": true }`。

**产物复核（rev 的语义）**：内置与第三方插件的 rev 都是**内容摘要**（内置 sha256 前 12 位、
第三方前 16 位）：字节没变地址就不变（重新构建、touch 文件都不会换地址），字节一变 rev 必变，
旧页面的旧地址拿旧字节、新地址拿新字节。宿主换代时只保留**上一代**（单资源与批 combo 各一份），
更早的地址刷新页面即可。

### 10.4 chain 槽与壳内置平台层（0.8 起可用）

**chain 槽**：第四种槽形态，「条目自己选举」。声明方把它开成子槽（`children: { 'xxx.yyy': 'chain' }`），
渲染方对每一份 owner 值问一遍链上的登记：按 `priority` 升序逐个调 `select(owner)`，
第一个**不返回 null** 的当选——返回值原样交给组件的 `matched` prop；全体弃权时渲染方画兜底。
注册语法：`ui.slots.register(slot, { id, priority, select: (owner) => ... }, component)`——
**select 必填**，且必须是纯函数（只读 owner、不碰外部状态）。同 priority 多条并存合法（按注册序排队）。

内置例子：消息流插件声明 `transcript.toolview`（chain），内置工具卡是链上一条
catch-all（priority 100）。想接管某类工具卡的渲染：往这个槽注册一条 priority 更小、
`select` 只认领自己那类工具的登记即可，认领范围外返回 `null` 让给后面。

**壳内置平台层（仅 web 值面）**：`@dsc/ui` 另外还导出四件壳内置实现，
供界面插件直接用、**不必也不许**自带这些重依赖（平台模块表里没有它们）：

| 导出 | 用途 |
| --- | --- |
| `highlightLines(code, path)` | 按扩展名把一段代码高亮成逐行 token HTML（shiki 双主题 CSS 变量；无语法/超限返回 null） |
| `CodeView` | 代码视图组件（装语法期间纯文本回落、超限截断、`targetLine` 行号定位） |
| `MarkdownView` | markdown 渲染（react-markdown + gfm；代码块 shiki；传 `fsRead` 解析相对路径图片） |
| `PdfView` | PDF 逐页渲染（吃 fs-read 的 base64，≤50 页） |

终端壳（TUI 载体）的 `@dsc/ui` 不导出这四件——它们是 DOM 组件；双载体插件里请先判
`ui.host.platform` 再引用。

### 10.4.1 平台种子：可以按包名 require 的基元包（0.8 起）

除了 `@dsc/ui`，壳还把三个基元包作为**平台种子**下发（web 载体）。插件 bundle 里对它们的
引用由壳提供：构建期保留成 `require('@dsc/ui-primitives')` 这样的外部请求，运行期从壳的
模块表取——拿到的是**与界面壳内部同一份实例**。所以插件**不许也不必**自带这几个包的实现
（内联一份不只是体积问题：完成音、toast、确认框、右侧栏状态都带模块级状态，两份会各说各话）。

| 包名 | 里面有什么 |
| --- | --- |
| `@dsc/ui-primitives` | 图标集、`Select`、`Text`、文件图标、`DiffRows` / `CodeView` / `MarkdownView` / `PdfView` / `CsvView` / `XlsxView`、时间与 token 格式化、工具摘要口径、toast / confirm、面板几何、错误文案（`errText`，与宿主同一份实现）、模块级信号（`createSignal`，一份状态 + 订阅 + 没变不通知）、宿主快照读数（`readCwd` / `readSessions` / `readEntries` 等） |
| `@dsc/ui-slots` | 槽名契约（`SLOT` / `SHELL_SLOTS`）与槽位的 React 渲染出口（`SlotOutlet` / `ChainOutlet`） |
| `@dsc/ui-dockkit` | 右侧栏的模型与状态（`useDockSurface` / `dockActions` / `registerDockTab` 等所在的那一套） |

边界（三条，别越）：

1. **仅 web 值面**：终端壳（TUI）的模块表里没有这三个包——双载体插件在值面上引用它们之前
   先判 `ui.host.platform`；只在类型面引用不会产生 require。
2. **`@dsc/ui-core` 不在种子里**（故意）：它是壳的内部实现，插件当值引用会得到
   「白名单外的模块」那句错；插件要的能力都经 `@dsc/ui` 或上面三个包给。
3. **类型面（随 SDK 发布 `.d.ts`）**：第三方 TS 作者按包名就能拿到官方类型——界面壳
   构建时用 tsc 出一棵类型树，落在发行包的 `lib/ui/sdk/@dsc/<包名>/`（`ui-shell/build-types.mjs`），
   每个包目录里有真实 `package.json`（`types` / `exports` 指向入口 `.d.ts`）。你的工程只要
   一条 paths：

   ```jsonc
   // 你的插件工程的 tsconfig.json。一条 glob 覆盖全部 @dsc/* 包，不必逐个抄源码落点。
   {
     "compilerOptions": {
       "moduleResolution": "bundler",
       // 基元包声明里引用了 shiki / react-markdown / pdfjs 这些重依赖的类型；第三方工程
       // 不一定装了它们——skipLibCheck 跳过对 .d.ts 本体的检查，你自己的代码仍全量检查。
       "skipLibCheck": true,
       "paths": {
         // <dsc> = 你装 Pneuma 的包目录（或本仓库检出根）。SDK 随包发布，所以装在
         // node_modules/<dsc 包>/lib/ui/sdk 下；在本仓库内是 lib/ui/sdk。
         "@dsc/*": ["<dsc>/lib/ui/sdk/@dsc/*"]
       }
     }
   }
   ```

   `@dsc/ui` 那一条**不用单独写**：SDK 里 `@dsc/ui/index.d.ts` 就是 `plugin-api.ts` 那份声明
   本体，所以 `declare module '@dsc/ui' { interface SlotMap { … } }` 的槽位合并照样认得出
   （合并认的是**模块身份**，SDK 里 `@dsc/ui` 与那份文件是同一个模块）；被引到的
   `@dsc/ui-core` / `@dsc/ui-layout` 也一并发布，类型解析不会断在半路。

   这份配方是**验过的**，而且**每次构建都在验**：`examples/ui-sdk-types-demo/` 是一个只有
   `plugin.tsx` 的最小第三方工程，`pnpm -C examples/ui-sdk-types-demo typecheck` 零错
   （该工程的 `typecheck` 指向本仓库的 tsc，所以不必先装依赖；复制成独立工程后换上你自己
   的 `typescript` 即可）；`scripts/ui-sdk-types-test.mjs` 会真跑一遍这个工程，并断言合并生效
   （拼错的槽名编不过、自己开的子槽能过）。

   **备选：照源码落点手抄七条 paths**（不依赖 SDK 类型树、直接吃本仓库源码，需先检出仓库）。
   七条一条都不能少——上面那几份源码自己也 import 下面的包（`@dsc/ui-core` / `@dsc/ui-layout`…），
   少一条类型解析就断在半路。这张表与 `ui-shell/packages.json`（构建期唯一事实源）同一份：

   ```jsonc
   // 你的插件工程的 tsconfig.json（<仓库> 换成 dsc 的检出路径）。这七条只影响类型解析，
   // 不产生任何运行期依赖——bundle 仍由你自己构建，运行期只能 require
   // `@dsc/ui` 与三个平台种子（`@dsc/ui-core` 在里面只是「被引到的文件要能解析」，
   // 不是给你 require 的，白名单里仍然没有它）。
   {
     "compilerOptions": {
       // 基元包里有一处 `pdfjs-dist/...?url` 导入：没有 vite 的类型声明它会报一句
       // 「找不到模块」。插件工程本来就用 vite 打包，这条顺手就有了。
       "types": ["vite/client"],
       "paths": {
         "@dsc/ui": ["<仓库>/ui-shell/src/plugin-api.ts"],
         "@dsc/ui-core": ["<仓库>/src/ui/index.ts"],
         "@dsc/ui-slots": ["<仓库>/src/packages/ui-slots/ui/index.ts"],
         "@dsc/ui-primitives": ["<仓库>/src/packages/ui-primitives/ui/index.ts"],
         "@dsc/ui-dockkit": ["<仓库>/src/packages/ui-dockkit/ui/index.ts"],
         "@dsc/ui-layout": ["<仓库>/src/packages/ui-layout/ui/index.ts"],
         "@dsc/ui-renderer": ["<仓库>/src/packages/ui-renderer/ui/index.ts"]
       }
     }
   }
   ```

   两种方式的差异一句话：**SDK 那份吃的是随发行包发布的 `.d.ts`**（第三方装了 Pneuma
   就有、路径稳定、不随源码漂移）；**源码那份吃的是本仓库的 `.ts`**（要检出、跟着源码走）。
   两者写起来都拿到完整类型（含槽位合并），主推前者。

写法上两者等价、取向不同：`@dsc/ui` 是**聚合面**（少量重依赖与图标经它转出，老插件照旧
可用），按包名 require 是**按需取整包**（想用 `Select` 就写 `@dsc/ui-primitives`，语义直白）。

### 10.5 类型化槽位契约（0.8 起可用）

壳与插件用 **`declare module '@dsc/ui'`** 往一张槽位契约表 `SlotMap` 上并键（表声明在
`@dsc/ui` 本体里，插件 import 的就是它；`declare module` 的合并只认这个模块本身，别的
路径 re-export 不算）：

```ts
declare module '@dsc/ui' {
  interface SlotMap {
    // 你自己开出来的子槽：owner 是渲染方在 renderSlot 调用点传的 props，matched 是
    // chain 选择器的返回值类型。
    'myplugin.card.footer': { kind: 'list'; owner: { entry: MyEntry } }
  }
}
```

并上之后：

- `ui.slots.register(槽名, options, 组件)` 的槽名、`children` 的键与形态、keyed 的 `key`、
  chain 的 `select` 参数与返回类型全部从表里推——**写错在调用点就编不过**；
- 组件 props 用 `SlotComponentProps<Owner, ChildKeys, Matched, Store>` 声明，框架注入的
  `renderSlot` / `childSlots` / `renderFactorySlot`（以及席位的 `useStore`/`actions`）都在里面，
  自定义 owner 与 matched 直接并进顶层；
- 未声明过 `children` 的组件调 `renderSlot('某个槽')` 是编译错误；对子槽传错 owner props
  也是。运行期行为不变（拼错的名字仍当场抛装配错误）。

升级提示：当前版本把 `UiComponent` 从 `ComponentType<any>` 收窄成裸调用签名，**只影响类型面**——
零参组件与声明了 props 的组件都不需要改代码。

### 10.6 服务面：`provide` / `consume`、`inject` 与 `services`（0.8 起两个字段）

插件之间共享对象走 **服务表**：

```ts
const seat = defineStore({ init: () => ({ list: [] }), actions: { setList(draft, list) { draft.list = list } } })
ui.provide('teammates', seat)          // 一个名字只能有一个提供者，重名当场抛装配错误（带两个插件 id）
const got = ui.consume<typeof seat>('teammates')   // 缺席给 undefined（软依赖）
```

- **硬依赖分两个字段**（0.8 起，不再双关）：
  - `inject: ["another-plugin"]` —— 依赖另一个**插件**（拓扑排序也用它）。那条没装成，这个
    插件不 apply，诊断区按三档说清：「插件 X 没装上：…」「插件 X 被停用了（在插件中心或
    ~/.dsc/plugins.json 里打开）」「插件 X 不在清单里」。被停用单列一档，是为了别把人指去
    重装一个已经装好的插件。
  - `services: ["teammates"]` —— 依赖一个**服务名**。服务表里没有提供者就等待，诊断区写
    「服务 X 还没有提供者」；等提供者装上后装载器会重试一轮。
- **为什么要拆**：旧版里一个 `inject` 字段两种含义，靠「这个名字在不在清单里」猜——插件改个名、
  或者服务恰好与某个插件同名，判断就悄悄变了，报错还会指错人。拆成两个字段后每种依赖只有
  一种查法。这条由 `scripts/ui-plugin-test.mjs` 的 [6] 组钉着（两档文案分开、同名两边都写、
  `inject` 里的名字不再回落当服务名）。
- **升级到当前契约要改什么**：把 `inject` 里原本写服务名的那些名字挪到 `services`；其余不用动。
  旧清单（声明旧版本区间的第三方插件）会被 API 门禁拒掉，提示就是这一句。
- 想在**渲染期**跟着服务的出现/消失换数据源（例如提供者被停用），用 `useService<T>(name)`
  （React hook，缺席给 `undefined`；服务表出现变化会唤醒组件）。
- 服务**不必是席位**：provide 出去的对象可以是**动作面**——例如 team 插件把
  `{ open(): void }` 作为 `teamPanel` 提供出去，状态面板那条「已结束 · N ›」经它打开团队
  面板（模态开合仍归 team 自己管）。消费方同样用 `useService` 订阅，缺席按软依赖处理
  （状态面板的选择是整行不渲染：点了没反应的入口比没有入口更糟）；给动作面起名同样别撞
  插件 id。

### 10.6.1 一个包两半：宿主半 + 界面半（0.8 起）

dsh 的构造单位是**一个 npm 包两半**，现在的 Pneuma 照同一份声明收界面半：

```jsonc
// package.json
{
  "name": "dsh-cost-meter",
  "exports": {
    ".":        "./lib/index.js",      // 宿主半：apply(ctx)
    "./client": "./lib/client.js"      // 界面半：apply(ui)
  },
  "dsh": {
    "bundle": { "patch": "./cordis.patch.yml" },   // 宿主行（可选）
    "client": {
      "platform": "pneuma",            // 我们的壳只认这个值
      "api": "^0.9.0",                 // @dsc/ui 的版本区间（必填）
      "platforms": ["web", "tui"],     // 服务哪些载体（可选，缺省 ["web"]）
      "inject": ["trace"],             // 依赖的插件 id（可选）
      "services": ["teammates"],       // 依赖的服务名（可选）
      "phase": "early",                // 调度档位 early / application（可选）
      "immediately": false             // 首屏预取（可选）
    }
  }
}
```

几条规矩：

- **`platform` 写 `web` 的不加载**：那是给 dsh 客户端运行时写的代码，跑在我们的壳里等于白屏。
  插件中心仍会列一行「界面能力（dsh 客户端插件）：platform:web · 只列不加载」。
- **id 就是包名**（`@scope/name` 照用），地址形如 `/plugins/%40scope%2Fname/client.js?rev=…`。
- **载体**：`dsh.client.platforms` 缺省是 `["web"]`——组合包的界面半默认只服务浏览器壳。
  终端壳的插件是 ink 组件，与浏览器那份 `@dsc/ui` 不是同一套值面，所以要服务终端**必须显式写**
  `["web", "tui"]`（一份 client.js 出两行，两个载体各取各的）。写错值（如 `["web", "term"]`）
  整条拒掉并记一条问题，不静默按 web 处理——那会让人以为终端也装上了。
- **信任**：组合包是用户自己在终端跑 `numa plugin add` 装进 profile 的，那一步就是同意；
  `~/.dsc/plugins/` 下手放的界面插件仍要单独点一次。
- **启停**：条目树里的键是 `<包名>/client`（`~/.dsc/plugins.json`），停用即不进启动图。
  插件中心的「组合包界面」那一组会把这个包列出来带开关（键由宿主给，界面不自己拼）；
  装了就算同意，所以那一组没有「确认信任」这一步——停用后卡片还在，开着才进启动图。
- **取字节**：走 `exports["./client"]`，必须落在包目录内；入口读不到就拒绝并说明。
- **可选字段与内置产物同一套词表**：`inject`（插件 id）、`services`（服务名）、`phase`
  （`early` / `application`）、`immediately`。写坏了记一条问题并当没声明处理，不静默丢——
  丢一个依赖等于让插件少等一件事，拼错的 `phase` 会悄悄落进 `application` 批。

**内置插件也走这一处声明**（2026-10-26 起分批迁）：`ui-shell/src/plugins/<id>/package.json` 里
写 `dsh.client`，构建脚本（`build-plugins.mjs`）从它读 `phase` / `inject` / `services` /
`external` / `immediately` / `platforms`。19 个内置插件已全部迁完，旧的 `plugin.json` 不再存在
（两处声明并存会构建失败：一个插件只许一处）。内置插件不必写 `exports`：它们的界面半由构建
产物（`lib/ui/plugins/<id>/client.js`）决定。

**完整示例**：[`examples/plugin-two-halves/`](../examples/plugin-two-halves/)——宿主半注册一个工具，
界面半在状态栏加一段。装法 `numa plugin add ./examples/plugin-two-halves --profile demo`。

验证：`node scripts/ui-package-plugin-test.mjs`（38 条：发现、门禁、载体、services/phase、
字节、组图、地址形状、插件中心那张卡与启停键、远程壳那张图、停用后从产物表消失但卡片还在）；
`node scripts/ui-two-halves-test.mjs`（16 条，装进 profile 后两半都到位，另含示例 bundle 的
工厂形状：注册名、产出形状、require 白名单、注册进哪个槽、组件带什么标记）；
`node scripts/ui-two-halves-e2e.mjs`（真 Electron + 真宿主，断言状态栏里真的画出了那一段，
截图落 `desktop/shots/two-halves.png`）。

### 10.7 席位：跨插件共享一份状态（0.8 起可用）

```ts
// 提供方：handle 在 apply 里现建（不许模块级——模块缓存会让它变成跨重载的伪单例）
const mates = defineStore({ init: () => ({ list: [] }), actions: { setList(draft, list) { draft.list = list } } })
ui.provide('teammates', mates)
ui.slots.register(SLOT.header, { id: 'team.toggle', store: mates }, TeamButton)

// 消费方：拿到 handle 后读同一份共享实例
const seat = useService<typeof mates>('teammates')
const instance = seat === undefined ? undefined : ui.slots.seat(seat)   // 该 handle 已有登记才给实例
const list = useSeat(instance, (state) => state.list)                  // 缺席给 undefined，自行回落
```

- 席位的**身份就是 handle 对象**：同一个 handle 的多个登记共享一个实例；实例在第一次渲染
  读时懒建，最后一个持有者卸载时释放。没有字符串键，也就没有「同名冲突」——冲突落在
  `provide` 重名上。
- 组件面：登记时给了 `store` 的条目，props 多出 `useStore(selector, isEqual?)`（读）与
  `actions`（写，draft 已烘掉）；`actions` 是唯一的写路径。
- 引擎口径：action 收到的是**顶层浅拷贝**，写嵌套字段请整体替换
  （`draft.list = [...draft.list, item]`），不要原地改嵌套对象。
- TUI：`ui.slots.seat` 与 `defineStore` 两壳一致；浏览器壳与终端壳都支持。

### 10.8 Component Factory：一份装配、多个父位置（0.8 起可用）

一份定义、若干**无关的父位置**各自渲染一次 occurrence，父按 occurrence 选局部组件：

```ts
// 定义方（写在 SlotFactoryMap 里声明形状，registerFactory 时组件 props 全按它校验）
declare module '@dsc/ui' {
  interface SlotFactoryMap {
    'myplugin.card': {
      props: { entry: MyEntry; variant?: 'main' | 'embedded' }
      slots: { header: { props: { title: string } } }   // 局部位置：父按 occurrence 选组件
      children: { 'myplugin.card.footer': 'list' }      // 普通子槽：任何插件可注册
    }
  }
}
ui.slots.registerFactory(
  { name: 'myplugin.card', children: { 'myplugin.card.footer': 'list' }, slots: { header: {} } },
  CardDefinition,
)

// 定义内部：没被选中的局部位置用 fallback 组件
function CardDefinition(props: FactoryComponentProps<'myplugin.card'>) {
  const Header = props.useFactorySlot('header', PlainHeader)
  return <>{props.renderSlot('myplugin.card.footer', {})}<Header title="…" /></>
}

// 父（任何有渲染能力的地方：条目组件 props.renderFactorySlot）
props.renderFactorySlot('myplugin.card', { entry }, {
  slots: { header: FancyHeader },
  fallback: null,   // 定义还没注册时画它（保险丝）
})
```

- 定义缺席渲染 `fallback`；`slots` 里出现没声明的局部位置、或定义递归渲染自己，都是
  **装配错误**（当场抛，不静默降级）；Factory 里的组件崩溃只记一条故障（诊断区可见），
  **不摘除共享定义**。
- 真实例子：`transcript.tool-card` 由消息流插件注册，对话页与轨迹页各自渲染——对话页选
  intended 预览 / 中文耗时 / 「将做的改动」/「在轨迹中查看」四件局部组件，轨迹页只选轨迹
  口径的耗时；两边共用同一份 head/body 骨架，第三方还可以往 `transcript.toolcard.footer`
  注册一行（`examples/ui-plugin-demo` 就是例子）。
- **`children` 是给第三方留的扩展点，内置插件里目前只有示例在用**（有意如此）：内置产品里
  没有一个「自然的」工具卡尾巴要做（`transcript` 自己要的那几件已经做成了局部位置：耗时、
  将做的改动、在轨迹中查看），为了把机制跑起来硬塞一行进去只会多一处没人要的 UI。
  机制本身不是「没人用所以没人测」：声明表 / 注册表 / 卸载递归 collapse / Factory 故障记账
  由 `scripts/ui-plugin-test.mjs` 的第 [8] 组钉着；**真实浏览器里的渲染**这一层靠示例插件
  （`examples/ui-plugin-demo/ui/client.js` 往工具卡里注册一行）在真机上走查——自动化探针
  到不了那里（本仓库的真机走查跑的是空档案，没有工具卡）。要往这里加东西时，先问
  「第三方会不会要」。
### 10.9 动作表：全局动作登记到一处（0.8 起可用）

命令面板、首屏能力卡这些「入口」不该各自硬编码一份动作清单。全局、**无参**的动作登记到
动作表（`actions` 插件提供的服务 `actions`，契约类型 `UiAction` 在 `@dsc/ui`）：

```tsx
import { ACTIONS_SERVICE, useActions, useService, type ActionsHandle } from '@dsc/ui'

// 提供方（登记）：一个 owner 一组，再登记就是整组替换；返回值是注销函数
const actions = useService<ActionsHandle>(ACTIONS_SERVICE)
useEffect(() => {
  if (actions === undefined) return undefined
  return actions.register('myplugin', [
    { id: 'myplugin.doit', label: '做一件事', hint: '一行说明', group: '页面', keywords: ['doit'], run: () => { /* … */ } },
  ])
}, [actions])

// 消费方（展示）：动作表缺席时给空数组，不必写防御分支
const list = useActions()
```

- **只放不需要参数的动作**。针对某一条会话的（归档这一条、分叉这一条）参数各不相同，
  留在会话自己的右键菜单里——硬塞进来会让每个调用点都得先造一份假参数。
- `group` 只影响命令面板怎么分段（按组首次出现的顺序），`shortcut` 只用于**展示**，
  真实按键仍归各处自己监听。
- 同一个 `id` 被两个 owner 登记时，**后一条被忽略并在控制台告警**（不抛错：一条动作
  登记错不该让整页崩掉）。
- `run` 里不用自己关面板：命令面板选中后统一收起。

### 10.10 启动分批、批取数与本页热更（0.8 起可用）

**`phase`**（内置插件写在自己 `package.json` 的 `dsh.client` 里，第三方写在自己的
`plugin.json` 里）：

| 取值 | 含义 |
| --- | --- |
| `early` | 首屏批：壳**装完这一批才画第一帧**。给输入区、状态栏这类「第一眼就要在」的插件。 |
| `application`（缺省） | 其余全部：首帧之后的空闲时刻才取字节、才 apply。 |

两条纪律：

1. **早期批要尽量小**——它的取数挡在首帧前面（一个批一次请求，见下），塞进三个以上插件
   就失去意义了。内置的 `composer` 与 `statusbar` 声明为 early，其余 17 个是 application。
2. **phase 是页面加载级的**：本页热更（改文件）不会改一条插件的 phase，改 phase 要刷新页面。
   写坏取值的方向：内置插件 = **构建失败**；第三方 = 记一条问题、按 application 处理（不进
   `early`，也不整条丢弃）。

**批取数（combo）**：一个批是**一条** `/plugins/??<id>/client.js,…&rev=<批 rev>` 请求
（不是每插件一个 `<script>`）。组合的成员集合只能来自宿主的产物表，未通告的地址一律 404；
批取数失败按「批 → 该行单资源」回退，一条缺失的插件最多花三次请求（批×2 重试 + 单资源×1），
且**绝不重放已经执行过的批**。可观测口径：一次页面加载的插件请求数 =
`globalThis.__DSC_UI_BOOT_STATE__.requests` 里 `/plugins/` 条目的条数（诊断区「批次」行画出
每批状态与 rev）。

**本页热更（HMR）**：开发态下宿主轮询插件产物（默认 500ms），字节真的变了才推一帧
`event: plugins`（`{rev, changed, removed, graph}`）；壳按 rev 只换装变了的那些插件，**不刷
整页**。口径：

- 插件内的 React 状态随换装丢失（重新 apply、重新挂载）；会话/工作区/连接这些数据层状态保留；
- 换装失败**不回滚**：旧条目已卸载、新条目没装上，诊断区出现「页内同步失败」+ 一条重试入口
  （对同一 rev 也可重试）；失败只影响这个页面，不动宿主的启停开关；
- 插件自己插入的 `<style>` 要在 apply / 首次渲染期间插（物化边界会给它打上归属标记），
  换装时整份剔除；**不要**依赖别的插件或壳未打标的全局样式，也不要往 `document.head`
  里挂长期存活、带外部引用的东西（换装不会替你收拾它）。

默认开关：**打包态关**（`lib/ui/plugins` 是只读产物）；开发/自检态（宿主以
`DSC_UI_SERVER=1` 起来，如 `scripts/_ui-shell-serve.mjs`）默认开；`DSC_UI_HMR=1` 强开、
`DSC_UI_HMR=0` 强关，间隔用 `DSC_UI_HMR_POLL_MS` 调。
