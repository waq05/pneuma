# 内容可视化：设计

> 状态：**实施中**（2026-12-07）。阶段 A（结构化图表卡：正文 `viz` 围栏 + 工具卡 `presentation`
> 两种入口）、阶段 B（mermaid 围栏，Web/桌面/手机 + TUI 字符图）已落地；阶段 C 第一版
> （静态 HTML 卡）已落地，可执行脚本的第二版见 §4.1。本文只写读代码读不出来的东西：
> 为什么这么切、数据长什么样、安全边界在哪。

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
终端支持 flowchart 与 sequence 两族，其余原样显示源码）：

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
| **C HTML 卡** | 正文 `html-viz` 围栏里的单文件 HTML | Blob URL + 空 sandbox iframe，静态渲染 | 同上 | 已落地（**脚本不执行**，原因见 §4.1） |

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
| C | 模型写的 HTML 偷主文档 | `iframe sandbox=""`（空值 = 最严：脚本、表单、弹窗、同源权全关） |
| C | 脚本执行 | 子文档 CSP `script-src 'none'` + 空 sandbox，两道一起关 |
| C | 外联偷数据 | 子文档 CSP `connect-src 'none'`；`img-src` 只留 `data:` / `blob:` |
| C | 内容冒充整页 | 壳文档 CSP 只加 `frame-src 'self' blob:`；iframe 里没有同源权 |
| C | 用户文件被当代码执行 | 只渲染**本会话生成**的 HTML；预览页签里的 `.html` 继续走高亮（`ui-preview/ui/ui.tsx:446`） |
| C | 主窗口被导航走 | 桌面主进程的 `will-navigate` / `setWindowOpenHandler` 已经拦整页导航（`desktop/electron/main/index.ts:1432-1445`） |

### 4.1 为什么这一版 HTML 卡不执行脚本

实测结论：**`srcdoc`、`blob:`、`data:` 三种子文档都会继承父页面的 CSP**。壳的文档 CSP 是
`script-src 'self'`，于是三种方式下子文档的内联脚本全部不执行（连 `script-src 'unsafe-inline'`
的文档 CSP 也救不回来——父策略更严）。

要真执行脚本，只有一条路：**让子文档走一个真实 URL，由响应头给它自己的 CSP**（codex 的
verifier 壳就是 `file://` 独立页面）。这需要：

1. 本机服务（`src/core/ui-server.ts`）加一个 `/api/viz/<id>` 路由（POST 存、GET 取）；
2. 远程服务（`src/packages/remote/routes.ts`）加同款路由（手机端鉴权模型不同）；
3. 两套鉴权与大小/生命周期上限各写一遍。

这三件事不在本批范围，所以本批交付的是**静态渲染**：CSS、内联 SVG、`<details>`、`:hover`
这些声明式交互可用，命令式脚本不可用。真交互列入下一批。

## 5 提示词怎么写

落在 `src/packages/viz/`（只注册一段系统提示词，默认开、可停用）。只教「什么时候画」和
「交什么数据」，不教渲染细节（渲染器可换）：

1. 对比、精确映射用表格（GFM 已有，不必用卡片）；
2. 趋势、占比用 `chart`；流程、分支用 `flow`，或直接写 mermaid 围栏；
3. 数据点超过上限时自己挑重点，别期待界面替你做减法；
4. 要精美排版或声明式交互（折叠、悬停、CSS 动画）才用 `html-viz` 围栏；**里面写脚本不会执行**。

提示词里的上限数字（系列 8 / 点 240 / 节点 60 / 边 120）与 `viz-model.ts` 的 `VIZ_MAX_*`
是两份，改一处要同批改另一处。

## 6 TUI 也画（已落地）

终端里 mermaid 围栏会画成字符图：`src/packages/tui/app/mermaid-ascii.ts` 是纯函数渲染器，
`MarkdownView.tsx` 的 `code` 分支在 `lang === 'mermaid'` 时调它。

- 覆盖两族：`flowchart`（TD/TB/BT/LR/RL，含 `&` 并联、矩形/菱形/圆角框、带标签的边、回边）
  与 `sequenceDiagram`（participant/actor、六种箭头、Note、loop/alt/opt/critical/break 与 else）。
  `stateDiagram`、`classDiagram`、`erDiagram` 与 `subgraph` 本版不画，退回源码。
- 上限照抄 codex 的 `codex-rs/mermaid`：源码 16KB、节点 16、边 24、标签 40 列、画布 65536 格；
  sequence 另限 8 参与者 / 64 事件 / 4 层嵌套。
- 降级三档，都保留源码并写一句原因：语法没覆盖 →「终端不支持这种图」；超上限 →
  「超出终端绘制上限」；超终端宽度 →「宽度放不下」。**绝不画半张图**。
- 画法也照抄：节点按声明顺序单列堆叠（不做分层），每条边独占一条右侧车道，所以边之间
  不会共线；LR/RL 把画好的画布转置 90°，BT 把节点顺序倒过来。
- 验收：`pnpm run test:tui`。`mermaid-ascii.spec.ts` 20 项（快照 + 逐条降级路径），
  `markdown-render.spec.ts` 另有 2 项走真 ink 管道的帧断言。

## 7 验证

| 改动面 | 命令 |
| --- | --- |
| 契约与解析 | `pnpm run typecheck` + `pnpm exec vitest run src/packages/ui-primitives/ui/viz-model.spec.ts` |
| 界面 | `pnpm run check:ui` + `pnpm run test:ui` |
| 插件包（阶段 2 起） | `pnpm run check:plugin` |
| TUI（阶段 T） | `pnpm run test:tui` |

## 8 不做

- **不新增 `TranscriptEntry` kind**：presentation 槽已经能落盘、重放、缝回。
- **不打开任意 HTML 文件**：只渲染本会话生成的内容；用户文件继续按代码/图片预览。
- **不用 `srcdoc` 装 HTML 卡**：三种内联方式都继承父 CSP（§4.1），而且手机端与桌面端的父
  CSP 将来若分叉，行为会不一致；Blob + 空 sandbox 的行为三端一样。
- **不给 HTML 卡放行脚本**（本批）：要放行就得先有独立路由，见 §4.1。
- **不给可视化卡加编辑能力**：模型改一次数据，卡片重画一张；窗口内不做表单回写。
