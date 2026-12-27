/**
 * viz 插件：只做一件事——给模型的「什么时候画图、画什么」指引。
 *
 * 为什么单独成一个包、而且没有工具：可视化是**讲解的排版选择**，不是一次调用。模型在写
 * 结论时顺手决定「这里用表还是图」，比先调一次工具、再跨两条消息把图和结论对上自然得多。
 * 渲染器在界面层（`ui-primitives` 的 `VizCard` / `MermaidView` / `HtmlBlock`），这里只教
 * 模型「交什么数据、什么情况下用哪一种」，两边解耦：换渲染器不用改提示词。
 *
 * 为什么关掉它只丢提示词、不丢功能：模型仍然可以手写 `viz` / `mermaid` 围栏，界面照画；
 * 只是没人告诉它该这么做。这也是「可停用」的合理粒度——不想要图的人关掉它，界面不变。
 *
 * @module @pneuma/viz
 */
import type { Plugin } from '@deepseek-ai/cordis'

/**
 * 给模型的指引正文。
 *
 * 写法上刻意贴着模型能照抄的形状：每条先给「什么场景」，再给「写什么」，最后给一条可直接
 * 改数值的 JSON 例子。上限数字与解析层一致（系列 8 / 点 240 / 节点 60 / 边 120，
 * 见 `ui-primitives/ui/viz-model.ts`），改一处要同步另一处。
 */
export const VIZ_GUIDANCE = [
  '# 可视化',
  '讲解结论时优先把关系画出来，别只写散文。按场景选：',
  '- 对比、精确映射（参数表、字段对照）：用 markdown 表格。',
  '- 趋势、占比、时间线：正文里写 viz 围栏，内容是 JSON。',
  '  例：{"kind":"chart","title":"月度成本","chart":{"type":"bar","unit":"万","series":[{"name":"直营","points":[{"label":"1月","value":12}]}]}}',
  '  type 取 bar / line / donut（占比用 donut，且只写一条系列）。',
  '- 流程、分支、状态流转：viz 围栏，kind 用 flow。',
  '  例：{"kind":"flow","title":"发布流程","flow":{"nodes":[{"id":"a","label":"提交","kind":"start"},{"id":"b","label":"CI 通过?","kind":"decision"},{"id":"c","label":"合入","kind":"end"}],"edges":[{"from":"a","to":"b"},{"from":"b","to":"c","label":"是"}]}}',
  '  节点 kind 取 start / end / process / decision；边两端的 id 必须先声明。',
  '- 架构、时序、类图、ER：直接写 mermaid 围栏（支持 flowchart / sequenceDiagram / stateDiagram / classDiagram / erDiagram 的常用子集）。',
  '- 需要精美排版或真交互（按钮、切换、计算）：写 html-viz 围栏，内容是单文件 HTML。',
  '  脚本会跑，但跑在独立地址里：连不了网、读不到本页数据，别写 fetch / localStorage / 外链资源，样式与脚本都内联。',
  '数据量：系列不超过 8 条、每条不超过 240 个点、流程节点不超过 60 个、边不超过 120 条，超了自己挑重点。',
  '图要紧跟结论、配一两句解释；不要只丢一张图，也不要把同一份数据用三种图画三遍。',
].join('\n')

export const vizPlugin: Plugin.Object = {
  name: 'viz',
  // 只依赖提示词注册表：没有工具、没有设置、没有界面半（界面在 ui-primitives 里）。
  inject: ['prompt'],
  apply(ctx) {
    const off = ctx.prompt.register('viz', () => VIZ_GUIDANCE, { order: 64 })
    ctx.effect(() => off, 'viz: prompt.register')
  },
}
