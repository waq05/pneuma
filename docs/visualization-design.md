# 内容可视化：设计

> 状态：**实施中**（2026-12-07）。阶段 A（结构化图表卡：正文 `viz` 围栏 + 工具卡 `presentation`
> 两种入口）、阶段 B（mermaid 围栏，Web/桌面/手机 + TUI 字符图）、阶段 C（HTML 卡：静态渲染
> 与独立地址可执行脚本两条路）都已落地。本文只写读代码读不出来的东西：为什么这么切、
> 数据长什么样、安全边界在哪。

## 1 一句话

让 numa 在讲解时能把结论画出来：模型交数据，界面画图；需要真交互时，模型写单文件 HTML，
界面把它关进沙箱。

## 1.1 怎么用（模型侧）

正文里直接写一个 `viz` 围栏，图就出现在讲解中间：

````markdown
近四个月的成本按渠道拆开看：

```viz
{"kind":"chart","title":"月度成本（万元）","chart":{"type":"bar",
 "series":[{"name":"直营","points":[{"label":"1月","value":12}]},
           {"name":"代理","points":[{"label":"1月","value":8}]}]}}
```
````

结构图用 `mermaid` 围栏（Web 端支持 flowchart / sequence / state / class / er 的子集；
终端支持 flowchart（含 subgraph）、sequence、state、class、er 五类，其余原样显示源码）：

````markdown
```mermaid
flowchart LR
  A[提交] --> B{CI 通过?}
  B -->|是| C[合并]
```
````

工具侧（宿主插件）把同一份数据交给 `presentation.result.card = 'viz'` 时，工具卡里也会画
同一张图（`ui-transcript/ui/tool-card/factory.tsx` 的 viz 分支，只在对话页认领）。

## 2 三条通路

| 通路 | 模型给什么 | 界面怎么做 | 三端覆盖 | 状态 |
| --- | --- | --- | --- | --- |
| **A 结构化图表卡** | 正文 `viz` 围栏里的 JSON，或 `presentation.result` 上一张 `card: 'viz'` 的数据 | React 自绘 SVG，悬停出读数 | Web / 桌面 / 手机（同一份 ui-shell 产物） | 已落地 |
| **B mermaid 围栏** | ```` ```mermaid ```` 代码块 | Web 端懒加载 mermaid 渲 SVG；TUI 画字符图 | 同上 + TUI | 两端都已落地（TUI 见 §6） |
| **C HTML 卡** | 正文 `html-viz` 围栏里的单文件 HTML | 存在 `/api/viz`，iframe 指独立地址（脚本可跑）；上传不可用时退回 Blob + 空 sandbox | 同上 | 已落地（两条路见 §4.1） |

排序的理由：A 不需要沙箱、不引依赖，先把表格与对比吃掉；B 覆盖流程与结构图，模型最熟；
C 表达力无上限但安全面最大，放最后，默认关。

## 3 数据契约

### 3.1 两个入口，一份数据

**正文围栏**（模型讲故事时画图）与**工具卡**（插件取完数展示）走同一份解析与视图：

- 解析：`ui-primitives/ui/viz-model.ts` 的 `vizCardOfValue`（围栏直接给卡片体）与
  `vizCardOf`（拆 `presentation.result` 那层包装）；
- 视图：`ui-primitives/ui/viz-view.tsx` 的 `VizCard`；
- 围栏入口：`ui-primitives/ui/viz-block.tsx`（停顿 250ms 解析，坏 JSON 铺原文）。

为什么围栏是主入口：讲解时模型写的是一段话加一张图；如果非要先调一次工具再说话，会话里会
多一张「画图」工具卡，读者得跨两条消息才能把图和结论对上。围栏里的 JSON 跟着正文落盘，
刷新、重放、翻历史都在。

为什么不新增 `TranscriptEntry` kind：新增要同时改 adapter 折叠、会话日志重放、界面
`switch (entry.kind)`（`ui-transcript/ui/render.tsx:472`）；而 `presentation` 槽的「落盘 /
刷新重放 / 按 callId 缝回工具卡」三件事已经跑通（先例 `web-search` 与 `media-gen`）。
所以可视化**只加卡片词汇，不加条目种类**。

### 3.2 卡片形状

宿主写：

```jsonc
// ToolCallView.presentation.result
{
  "card": "viz",
  "kind": "chart",            // "chart" | "flow"
  "title": "月度收入",         // 可空
  "caption": "按渠道拆分",      // 可空
  "chart": {                   // kind === "chart" 时必填
    "type": "bar",             // "bar" | "line" | "donut"
    "unit": "万",              // 可空
    "series": [
      { "name": "直营", "points": [{ "label": "1月", "value": 12 }] }
    ]
  }
}
```

```jsonc
{
  "card": "viz",
  "kind": "flow",
  "flow": {
    "nodes": [{ "id": "a", "label": "开始", "kind": "start" }],
    "edges": [{ "from": "a", "to": "b", "label": "下一步" }]
  }
}
```

界面消费的是校验后的 `VizCardView`（`src/contract/viz.ts`），不是原始 JSON。

### 3.3 校验与截断

`viz-model.ts` 的 `vizCardOf` 返回三态：`absent`（不是 viz 卡）/ `invalid`（是 viz 卡但坏了）/
`ok`。规则：

| 情况 | 处理 | 为什么 |
| --- | --- | --- |
| 点是 NaN / Infinity、数值是字符串 | `invalid` | 画出来的坐标是假的 |
| 边指向不存在的节点 | `invalid` | 悬空边不是「待补」，是数据错 |
| 节点 id 重复 | `invalid` | 连边时指向谁说不清 |
| 环形图给了多条系列 | `invalid` | 没有公认画法，读者只会问「这圈是谁」 |
| 系列 > 8 / 点 > 240 / 节点 > 60 / 边 > 120 | 截断 + `truncated: true` | 趋势还在，读者只要知道不全 |
| `title: 123` | `invalid` | 不是「没有标题」，是宿主写坏了 |

截断节点后，两端有一端被截掉的边一起丢——留着就是一条画不出来的线。

## 4 安全边界

| 阶段 | 风险 | 防线 |
| --- | --- | --- |
| A / B | 数据过大拖垮渲染 | 契约上限 + 截断（§3.3） |
| C | 模型写的 HTML 偷主文档 | iframe `sandbox="allow-scripts"`（**不给** `allow-same-origin`）+ 子文档 CSP 的 `sandbox allow-scripts`：被嵌时靠属性、被顶层打开时靠响应头，两种情形都是不透明源，读不到父页面的 DOM、Cookie、localStorage |
| C | 脚本执行 | 两条路分开：交互模式的脚本**允许**跑，但只跑在独立地址上（子文档 CSP 由响应头给，见 §4.1）；上传不可用时退回静态模式，`script-src 'none'` + 空 sandbox 两道一起关 |
| C | 外联偷数据 | 子文档 CSP `connect-src 'none'`；`img-src` 只留 `data:` / `blob:`；`form-action 'none'`；`script-src` 不给 `'self'`（外链脚本也加载不了） |
| C | 内容冒充整页 | 壳文档 CSP 只加 `frame-src 'self' blob:`；iframe 里没有同源权 |
| C | 用户文件被当代码执行 | 只渲染**本会话生成**的 HTML；预览页签里的 `.html` 继续走高亮（`ui-preview/ui/ui.tsx:446`） |
| C | 文档常驻内存被人翻 | 存在进程内存里，30 分钟过期、最多 32 份、单份 256 KB；不落盘、不跨重启 |
| C | 主窗口被导航走 | 桌面主进程的 `will-navigate` / `setWindowOpenHandler` 已经拦整页导航（`desktop/electron/main/index.ts:1432-1445`） |

### 4.1 可执行脚本怎么做到（独立地址 + 自己的 CSP）

实测结论：**`srcdoc`、`blob:`、`data:` 三种子文档都会继承父页面的 CSP**。壳的文档 CSP 是
`script-src 'self'`，于是三种方式下子文档的内联脚本全部不执行（连 `script-src 'unsafe-inline'`
的 meta 也救不回来——父策略更严）。

要真执行脚本只有一条路：**让子文档走一个真实 URL，由响应头给它自己的 CSP**。这一版的实现：

1. `POST /api/viz` 把文档存进进程内存（`src/core/viz-store.ts`），回一个 `/api/viz/<token>`；
2. `GET /api/viz/<token>` 原样返回 HTML，响应头写它自己的 CSP（`VIZ_DOCUMENT_CSP`）：
   `script-src 'unsafe-inline'` + `connect-src 'none'` + `frame-src 'none'` + `form-action 'none'`
   + `base-uri 'none'` + `img-src data: blob:` + `sandbox allow-scripts`；
3. iframe 用 `sandbox="allow-scripts"`（**不给** `allow-same-origin`），src 指向那个地址。
   CSP 里那条 `sandbox` 是补属性的缺口：有人把文档地址粘进新标签页时，iframe 属性不存在，
   但响应头这条还在，文档照样是不透明源。两层合起来，脚本能画图、能算，但读不到父页面、
   发不出请求、开不了弹窗。

本机（`src/core/ui-server.ts`）与远程（`src/packages/remote/routes.ts`）各挂一层路由，
共用同一份 `viz-route.ts`；鉴权各走各的（本机是会话 Cookie，手机是设备凭据）。

浏览器实测（2026-12-07，真 Chrome，父页 CSP `script-src 'self'`、子文档响应头
`script-src 'unsafe-inline'`）：父页自己的内联脚本显示 `BLOCKED`，子文档脚本显示
`EXECUTED` 且 `fetch` 报 `blocked (TypeError)`——继承只发生在内联文档上，普通 HTTP 文档
拿到的是它自己的策略。

上传不可用时（旧宿主、离线、单机 TUI 环境没有这个服务）组件退回 Blob：
`buildDocument(code)` 不带 `scripts` 选项，包出来的是 `script-src 'none'` 那份，
配空 sandbox。两条路的差别只有「脚本能不能跑」，其余隔离一模一样。

## 5 提示词怎么写

落在 `src/packages/viz/`（只注册一段系统提示词，默认开、可停用）。只教「什么时候画」和
「交什么数据」，不教渲染细节（渲染器可换）：

1. 对比、精确映射用表格（GFM 已有，不必用卡片）；
2. 趋势、占比用 `chart`；流程、分支用 `flow`，或直接写 mermaid 围栏；
3. 数据点超过上限时自己挑重点，别期待界面替你做减法；
4. 要精美排版或真交互（按钮、状态、计算）才用 `html-viz` 围栏：脚本会跑，但跑在独立地址
   里——连不了网、读不到本页数据，别写 `fetch` / `localStorage`，写了一定失败。

提示词里的上限数字（系列 8 / 点 240 / 节点 60 / 边 120）与 `viz-model.ts` 的 `VIZ_MAX_*`
是两份，改一处要同批改另一处。

## 6 TUI 也画（已落地）

终端里 mermaid 围栏会画成字符图：`src/packages/tui/app/mermaid-ascii.ts` 是纯函数渲染器，
`MarkdownView.tsx` 的 `code` 分支在 `lang === 'mermaid'` 时调它。

- 覆盖五族：`flowchart`（TD/TB/BT/LR/RL，含 `&` 并联、矩形/菱形/圆角框、带标签的边、回边，
  以及 `subgraph … end` 分组框）、`sequenceDiagram`（participant/actor、六种箭头、Note、
  loop/alt/opt/critical/break 与 else）、`stateDiagram` / `stateDiagram-v2`（`[*]` 初始/终止
  伪状态、`state "名" as 别名`、描述行）、`classDiagram`（类块成员、继承/组合箭头与基数）、
  `erDiagram`（`||` / `o{` 等基数、关系标签、属性块）。
- 上限照抄 codex 的 `codex-rs/mermaid`：源码 16KB、节点 16、边 24、标签 40 列、画布 65536 格；
  sequence 另限 8 参与者 / 64 事件 / 4 层嵌套；state/class/er 的成员行每个节点最多 16 行。
- 降级三档，都保留源码并写一句原因：语法没覆盖 →「终端不支持这种图」；超上限 →
  「超出终端绘制上限」；超终端宽度 →「宽度放不下」。**绝不画半张图**——未闭合的 `subgraph`、
  一个节点归两个组、组名与节点名撞车，这几种歧义也一并在解析阶段退回源码。
- 画法也照抄：节点按声明顺序单列堆叠（不做分层），每条边独占一条右侧车道，所以边之间
  不会共线；有分组时整张图往右让 2 列（LR/RL 时是往下让 2 行，因为画布最后会被转置）、
  组内边用内侧车道、跨组边用框外车道、穿框处画 `┼`；LR/RL 把画好的画布转置 90°，BT 把
  节点顺序倒过来。
- 一处有意的偏差：成员分隔线取「标签与成员里最宽的一行」，codex 只取标签宽度。差别只在
  成员比标题长的时候，分隔线更长但不会超出框。
- 验收：`pnpm run test:tui`。`mermaid-ascii.spec.ts` 33 项（五族图形快照 + 逐条降级路径，
  含 LR+subgraph 与「未闭合组/重复归属」的正反用例），`markdown-render.spec.ts` 另有 2 项
  走真 ink 管道的帧断言。

## 7 验证

| 改动面 | 命令 |
| --- | --- |
| 契约与解析 | `pnpm run typecheck` + `pnpm exec vitest run src/packages/ui-primitives/ui/viz-model.spec.ts` |
| 界面 | `pnpm run check:ui` + `pnpm run test:ui` |
| 内核（`/api/viz` 路由） | `pnpm run build` + `node scripts/check-core.mjs` + `pnpm exec vitest run src/core/viz-store.spec.ts src/core/viz-route.spec.ts` |
| 插件包（阶段 2 起） | `pnpm run check:plugin` |
| TUI（阶段 T） | `pnpm run test:tui` |
| HTML 卡真交互 | 真浏览器打开父页，确认父页内联脚本被挡、子文档脚本执行、`fetch` 被挡（做法见 §4.1 末段） |

## 8 不做

- **不新增 `TranscriptEntry` kind**：presentation 槽已经能落盘、重放、缝回。
- **不打开任意 HTML 文件**：只渲染本会话生成的内容；用户文件继续按代码/图片预览。
- **不用 `srcdoc` 装 HTML 卡**：三种内联方式都继承父 CSP（§4.1），而且手机端与桌面端的父
  CSP 将来若分叉，行为会不一致；独立地址的三端行为一样。
- **不给 `html-viz` 上的交互加回传通道**：脚本能画能算，但发不出请求，也不回写会话
  （`connect-src 'none'` 是硬边界，不是可配置项）。
- **不把 HTML 文档落盘**：内存里 30 分钟、最多 32 份；刷新页面重新生成即可。
- **不给可视化卡加编辑能力**：模型改一次数据，卡片重画一张；窗口内不做表单回写。
