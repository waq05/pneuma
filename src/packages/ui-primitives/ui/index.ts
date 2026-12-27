/**
 * `@dsc/ui-primitives`：壳的基元库——图标、载体基元（Text）、平台视图（代码 / markdown /
 * PDF / 表格 / 差异行）、文件图标、面板几何、toast / confirm、时间与 token 口径。
 *
 * 为什么单独成包（E2）：这一层本来就是壳里最下的一层——不依赖槽位、不依赖插件 API、
 * 不依赖 dock 与布局。E6 要把「基元库」作为平台种子下发给插件（dsh 的 `ui-primitives`
 * 是同一位），包边界得先立在这里，插件才能 require 到壳里这一份实现，而不是各自内联
 * 一份（同一枚图标内联在几个插件里，改一次就得改好几处）。
 *
 * 分层纪律（由 `scripts/ui-plugin-test.mjs` 的 [5b] 逐文件走查 import 钉住）：
 * **只许往下、不许往上**——本包不能 import `@dsc/ui-dockkit` / `@dsc/ui-layout`
 * 与 `@dsc/ui`（那三个都在它上面，反向依赖会被 alias 解析成第二份实现）。
 * 例外只有第三方依赖（react / shiki / react-markdown / pdfjs / vscode-icons…）
 * 与更底层的 `@dsc/ui-core`。
 *
 * 每个模块都 `export *` 出来（不是节选）：`@dsc/ui` 经 `export * from '@dsc/ui-primitives'`
 * 整包转出，漏掉一个模块，该模块的名字就会在插件 require 面上变成 undefined——那种错
 * 编译期看不见（E4 起转发壳已删，但 `@dsc/ui` 的导出名集合保持不变）。
 *
 * `package.json` 的 `"sideEffects": false` 是**必须留着**的一行（别当样板删掉）：本包的模块
 * 全是纯声明。E2 拆包时的行情是「插件按源码整索引进图」——没有这个声明，rollup 不敢丢
 * `file-icons` 依赖的 `vscode-icons-js`（CJS、摇不动树），5 个插件各 +81KB。E6 起插件改走
 * 运行期 require（构建期 external），但这行仍是本包对**任何源码级消费者**（壳的 app bundle 等）
 * 的承诺：整包进图时，摇不掉的模块不该被无谓地拖进来。
 *
 * @module dsc-ui-shell/ui-primitives
 */
export * from './icons'
// 工作区那一组的彩色图标（文件夹 / 终端 / VS Code / 复制）。
export * from './icons-workspace'
// 弹层焦点管理（打开移入、Tab 循环、Esc 关、关闭归还）。
export * from './dialog-focus'
// 加载占位（骨架块 / 多行文本占位 / 读屏状态行）。
export * from './skeleton'
// 错误文案的人话层（发生了什么 / 下一步 / 原文）。
export * from './error-text'
// 文件大小读数（B / KB / MB）与宿主吞吐口径（TPS / TTFT）。
export * from './sizes'
export * from './throughput'
// git 读数相等判断（与宿主同一个口径）。
export * from './git-surface'

export * from './unified-diff'
// 宿主快照的读数（工作目录 / 会话清单 / 条目流 / 回合状态）。
export * from './snapshot'
// 模块级信号（一份状态 + 订阅 + 忘了就不通知的三条语义）。
export * from './signal'

export * from './humanize-error'
// 载体基元：终端壳的同名基元在 `src/packages/ui-core/tui-plugin-api.ts`（那里 Text 是 ink 的 <Text>）。
export * from './plugin-text'
// 平台层（原 `src/platform/*`，全部与 React/DOM 打交道、不碰槽位与插件 API）。
export * from './code-view'
export * from './compat'
export * from './completion-sound'
export * from './confirm'
export * from './css'
export * from './diff-rows'
// 文件类型字形三件套：全彩语言字形数据 / 分类表（纯逻辑）/ 字形组件。
// `file-icons`（FileIcon）是它们上面的兼容入口；生成映射 file-icon-map.generated 已退役。
export * from './code-file-icon-artwork'
export * from './file-type-classify'
export * from './file-type-icon'
export * from './file-icons'
export * from './highlight'
// html-viz 围栏：模型写的单文件 HTML 关进沙箱跑起来（Blob URL + sandbox iframe）。
export * from './html-block'
// 子文档包装与 CSP（零依赖纯函数，探针直接载入它跑真代码）。
export * from './html-doc'
export * from './hover-delay'
// 浮层锚定（CSS 锚点定位 + 不支持时的回退判定）：`Select` 与「文件已更改」的悬停卡共用。
export * from './anchored'
// 贴图放大浮层（待发附件栏里点缩略图看大图）。
export * from './image-lightbox'
export * from './lang-table'
export * from './markdown'
export * from './motion'
export * from './brand-intro'
// mermaid 围栏视图：懒加载 mermaid 画 SVG，失败退回源码（见文件头三条规矩）。
export * from './mermaid-view'
export * from './native'
export * from './panels'
export * from './paths'
export * from './pdf-view'
export * from './docx-view'
export * from './pptx-view'
// 「文件更改预览」通知：宿主那段多行 diff 纯文本的认法与画法（对话流与轨迹页共用一份）。
export * from './review-notice'
export * from './review-notice-card'
// /review 结论：审查队友交回的 `<review-findings>` 汇报的解析与卡片（P0–P3 四档）。
export * from './review-findings'
export * from './review-findings-card'
export * from './select'
export * from './table-view'
export * from './thread-resizer'
export * from './time'
export * from './toast'
export * from './tokens'
export * from './tool-args'
export * from './tool-summary'
// 更新弹窗（检查中 / 已最新 / 可更新 / 下载中 / 就绪 / 安装中 / 失败）：设置页「检查更新」与
// 侧栏「更新」两个入口共用这一份，各自再抄一份的话进度与「稍后安装」迟早各写各的。
export * from './update-dialog'
// 可视化卡：`viz` 围栏与工具卡共用的解析（viz-model）、视图（viz-view）、围栏入口（viz-block）。
export * from './viz-block'
export * from './viz-model'
export * from './viz-view'
// 卡片视图的类型：工具卡要拿它收窄 `presentation.result`（值面在 viz-view，类型面在这里转出）。
export type { VizCardView } from '../../../contract.js'
