# viz（可视化指引）

一句话：给模型的「什么时候画图、画什么」提示词——表格、viz 围栏、mermaid、html-viz 各管一段；渲染在界面层，本包不注册工具。

## Model Experience（模型体验）

- 新增一段系统提示词（`index.ts` 的 `VIZ_GUIDANCE`）：按场景告诉模型用 markdown 表格 / `viz` 围栏（图表或流程）/ `mermaid` 围栏 / `html-viz` 围栏，并给出可直接改数值的 JSON 例子（index.ts:1-40）。
- 不注册工具、不改消息、不碰历史：停用它之后模型仍然可以手写这些围栏，界面照画，只是没人提醒它这么做（`index.ts:12-13` 的注释）。
- 数据量上限与解析层一致：系列 8 / 点 240 / 节点 60 / 边 120，超了由模型自己挑重点（`ui-primitives/ui/viz-model.ts` 的 `VIZ_MAX_*`）。

## Known Limitations（已知限制）

- 提示词是**嘱咐**不是**强制**：模型可以不画，画了也可能形状不对；形状不对时界面退回源码，不空白（`ui-primitives/ui/viz-block.tsx`）。
- `html-viz` 只做静态渲染：脚本不执行，声明式交互（`<details>`、`:hover`、CSS 动画）可用；真交互要等独立路由，见 `docs/visualization-design.md` §4.1。
- 本包没有界面半：停用后插件中心少一行，界面里的三种围栏渲染照旧（它们属于 `ui-primitives`）。
- 提示词里写的上限数字与解析层是两份：改上限要同批改 `viz-model.ts` 与 `index.ts`。

## 行与开关

- 行 id `viz`，包名 `@pneuma/viz`，order 268（package.json:2、17-23）。
- resolution 是 overridable、toggleable（package.json:21-23）；默认开。
- 宿主半 inject `prompt`，`apply` 只做一次注册并交给 `ctx.effect` 退订（index.ts:36-45）。
- 停用后：模型收不到这段指引，三种围栏的渲染与解析完全不受影响。
