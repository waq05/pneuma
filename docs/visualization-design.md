# 内容可视化：设计

> 状态：**实施中**（2026-12-07）。阶段 A（结构化图表卡）契约与解析已落地；阶段 B（mermaid）、
> 阶段 C（可交互 HTML 卡）与 TUI 按本文的批次推进。本文只写读代码读不出来的东西：为什么这么切、
> 数据长什么样、安全边界在哪。

## 1 一句话

让 numa 在讲解时能把结论画出来：模型交数据，界面画图；需要真交互时，模型写单文件 HTML，
界面把它关进沙箱。

## 2 三条通路

| 通路 | 模型给什么 | 界面怎么做 | 三端覆盖 | 状态 |
| --- | --- | --- | --- | --- |
| **A 结构化图表卡** | `presentation.result` 上一张 `card: 'viz'` 的数据（系列或流程） | React 自绘 SVG，悬停出读数 | Web / 桌面 / 手机（同一份 ui-shell 产物） | 契约已落地 |
| **B mermaid 围栏** | ```` ```mermaid ```` 代码块 | Web 端懒加载 mermaid 渲 SVG；TUI 走 ASCII 子集 | 同上 + TUI | 待做 |
| **C 可交互 HTML 卡** | 一个自包含的单文件 HTML | 会话内 `iframe sandbox` 渲染，可放大到 dock | 同上（独立路由，不走 srcdoc） | 待做 |

排序的理由：A 不需要沙箱、不引依赖，先把表格与对比吃掉；B 覆盖流程与结构图，模型最熟；
C 表达力无上限但安全面最大，放最后，默认关。

## 3 数据契约

### 3.1 为什么走 `presentation` 槽

新增一种 `TranscriptEntry` kind 要同时改三处：adapter 的条目折叠、会话日志重放、界面的
`switch (entry.kind)`（`src/packages/ui-transcript/ui/render.tsx:472`）。而 `presentation` 槽的
「落盘 / 刷新重放 / 按 callId 缝回工具卡」三件事已经跑通（先例 `web-search` 与 `media-gen`）。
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
| C | 模型写的 HTML 偷主文档 | `iframe sandbox="allow-scripts"`，**不给 `allow-same-origin`** |
| C | 外联偷数据 | 独立路由自带严格 CSP：`default-src 'none'`，只放行 `style-src 'unsafe-inline'` 与 `img-src data:` |
| C | 内容冒充整页 | 壳文档 CSP 只加 `frame-src 'self'`，且只指向 `/api/viz/**` 这一个路由 |
| C | 用户文件被当代码执行 | 只渲染**本会话生成**的 HTML；预览页签里的 `.html` 继续走高亮（`ui-preview/ui/ui.tsx:446`） |
| C | 主窗口被导航走 | 桌面主进程的 `will-navigate` / `setWindowOpenHandler` 已经拦整页导航（`desktop/electron/main/index.ts:1432-1445`） |

## 5 提示词怎么写

只教「什么时候画」和「交什么数据」，不教渲染细节（渲染器可换）：

1. 对比、精确映射用表格（GFM 已有，不必用卡片）；
2. 趋势、占比用 `chart`；流程、分支用 `flow`，或直接写 mermaid 围栏；
3. 数据点超过上限时自己挑重点，别期待界面替你做减法；
4. 只有需要滑块、筛选这类真交互时才用 HTML 卡（阶段 C，默认关）。

## 6 TUI 计划（本批次不做）

TUI 侧的目标只有一件事：**终端里也能把流程图看成字符画**。

- 入口两处：`src/packages/tui/app/markdown.ts:105-114` 把 ```` ```mermaid ```` 另立一种 block；
  `MarkdownView.tsx:206` 之前加渲染分支。
- 第一版只做 flowchart 与 sequence 两族：节点 ≤ 16、边 ≤ 24、标签每行 ≤ 40 显示列、
  画布 ≤ 65536 格（与 codex 的上限一致），超限退回源码并写一句原因。
- 降级规则：语法不支持 / 超宽 / 超限 → 保留原始代码块 + 一句说明，**绝不画半张图**。
- 不引 mermaid 运行时：终端里 1MB 的浏览器渲染器没有意义；子集解析器约 300 行 TS。
- 验收：`pnpm run test:tui`；新增 `mermaid-<family>-test.mjs` 探针自动进 `check:ui`。

## 7 验证

| 改动面 | 命令 |
| --- | --- |
| 契约与解析 | `pnpm run typecheck` + `pnpm exec vitest run src/packages/ui-transcript/ui/tool-card/viz-model.spec.ts` |
| 界面 | `pnpm run check:ui` + `pnpm run test:ui` |
| 插件包（阶段 2 起） | `pnpm run check:plugin` |
| TUI（阶段 T） | `pnpm run test:tui` |

## 8 不做

- **不新增 `TranscriptEntry` kind**：presentation 槽已经能落盘、重放、缝回。
- **不打开任意 HTML 文件**：只渲染本会话生成的内容；用户文件继续按代码/图片预览。
- **不在会话里用 `srcdoc`**：父文档 CSP 会继承、手机端 CSP 又不同，一套代码三端行为不一致。
- **不给可视化卡加编辑能力**：模型改一次数据，卡片重画一张；窗口内不做表单回写。
