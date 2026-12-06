/**
 * 契约分域：viz（可视化卡片）
 *
 * 为什么可视化走工具卡的 `presentation` 槽，而不是新的 `TranscriptEntry` kind：
 * 新增一种 kind 要同时改三处——adapter 的条目折叠、会话日志的重放、界面 `switch (entry.kind)`
 * （`src/packages/ui-transcript/ui/render.tsx:472` 那个 switch）；而 `presentation` 这条槽的
 * 「落盘 / 刷新重放 / 按 callId 缝回工具卡」三件事已经跑通（先例 `web-search` 与 `media-gen`，
 * 见 `docs/media-gen-plan.md` §2 事实 3）。所以这里只定**卡片数据的形状**，条目联合一个字不动。
 *
 * 两档形状：
 *
 *   - `chart`：柱状 / 折线 / 环形，数据是「若干系列 × 若干带标签的点」；
 *   - `flow`：流程，数据是「有向节点 + 带可选标签的边」。
 *
 * 时间线不单开一档：它就是 x 轴为时间标签的折线图。表格也不占卡片：会话正文的 GFM 表格
 * 已经能画（`ui-primitives/ui/markdown.tsx:588-604` 的组件表带 table）。
 *
 * 为什么上限写在契约里、不在渲染层各写一份：模型给的数据是**外部输入**，点数决定 SVG 的
 * 元素个数与内存；上限是接口的一部分，渲染与探针都该读同一个数。超限的处理是**截断并在卡片
 * 上标出来**（`truncated`），不是整张卡作废——半张图比没有图更能说明问题，前提是读者知道它不全。
 *
 * @module dsc/contract/viz
 */

/**
 * 为什么上限不写在这里、写在解析层（`ui-transcript/ui/tool-card/viz-model.ts`）：契约层
 * 只做转出与类型，不背运行时数据；上限是「校验 + 截断」的一部分，与截断逻辑放在一起
 * 才不会一处改了另一处没跟上。
 */

/** 一个数据点：横轴标签 + 数值（时间线的 x 就是时间标签，不必是日期类型）。 */
export interface VizSeriesPoint {
  /** 横轴标签（短文本：月份、阶段名、分类名）。 */
  label: string
  /** 纵轴数值。必须有限（NaN / Infinity 由校验层拒掉）。 */
  value: number
}

/** 一条数据系列。 */
export interface VizSeries {
  /** 系列名（图例与悬停读数用）。 */
  name: string
  points: readonly VizSeriesPoint[]
}

/** 图表规格：类型 + 系列 + 可选的单位后缀（「%」「ms」「元」）。 */
export interface VizChartSpec {
  type: 'bar' | 'line' | 'donut'
  series: readonly VizSeries[]
  /** 读数后缀，例如 `%`；缺省没有单位。 */
  unit?: string
}

/** 流程节点：id 用于连边，label 是给人看的名字。 */
export interface VizFlowNode {
  id: string
  label: string
  /** 节点形态；缺省按 process 画。 */
  kind?: 'start' | 'end' | 'process' | 'decision'
}

/** 流程边：两端指向已存在的节点 id。 */
export interface VizFlowEdge {
  from: string
  to: string
  /** 边上的一句话（「是」「否」「失败」）。 */
  label?: string
}

/** 流程规格。 */
export interface VizFlowSpec {
  nodes: readonly VizFlowNode[]
  edges: readonly VizFlowEdge[]
}

/**
 * 解析后的可视化卡视图（界面只消费这个形状）。
 *
 * 与卡片数据的分工：宿主给的 `presentation.result` 是**外部输入**（字段可能是任何东西，
 * 包括坏形状）；`VizCardView` 是校验过的**内部形状**——到了这里，`kind` 与对应的规格一定
 * 对得上，数值一定有限，边的两端一定指向存在的节点。两档互斥：`kind: 'chart'` 时 `flow`
 * 为 null，反之亦然。
 */
export interface VizCardView {
  kind: 'chart' | 'flow'
  /** 卡片标题；没给就是 null（渲染层用「图表」/「流程」当兜底标题）。 */
  title: string | null
  /** 一句话说明；没给就是 null。 */
  caption: string | null
  /** `kind === 'chart'` 时的规格；另一档为 null。 */
  chart: VizChartSpec | null
  /** `kind === 'flow'` 时的规格；另一档为 null。 */
  flow: VizFlowSpec | null
  /**
   * 数据被截断过：点数 / 节点数 / 边数顶到了解析层的上限。
   *
   * 为什么不让卡片直接作废：截断后的图仍然说明趋势或结构，读者只要知道「这不是全部」。
   * 界面据此在卡片底部写一句「数据已截断」，而不是悄悄少画几条。上限数值见
   * `ui-transcript/ui/tool-card/viz-model.ts` 的 `VIZ_MAX_*`。
   */
  truncated?: boolean
}
