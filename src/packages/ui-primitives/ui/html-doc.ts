/**
 * `html-viz` 的子文档包装：给模型写的单文件 HTML 包一层壳并把 CSP 写进 `<head>`。
 *
 * 单独成一个零依赖模块（不 import React、不碰 DOM），是为了让探针能用 Node 的类型擦除
 * 直接载入这份真代码，而不是在探针里复刻一套字符串处理。
 *
 * 两种策略，由调用方按「有没有独立地址」二选一（见 `html-block.tsx`）：
 *
 * - **静态**（`HTML_VIZ_DOC_CSP`，脚本关）：走 Blob URL 时用。Blob 子文档会继承父页面
 *   的 CSP，本来也跑不了脚本，这份 meta 是明确写死的边界。
 * - **交互**（`HTML_VIZ_SCRIPT_CSP`，放行内联脚本）：文档从 `/api/viz/<token>` 取回时用，
 *   那边的响应头会给同一份策略；这里再写一遍 meta 是双保险（浏览器取两份策略的交集，
 *   内容相同所以不冲突）。
 *
 * @module dsc-ui-shell/ui-primitives/html-doc
 */

/**
 * 静态模式的子文档 CSP：脚本一行都不许跑。
 *
 * 其余各项与 codex 的 viewer 壳同一套动机（`inline_visualization/viewer.rs` 的 `FRAME_CSP`）：
 * 内容来自模型，默认什么都不许，只放开「画出来」必需的样式与内联图。
 */
export const HTML_VIZ_DOC_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'none'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-src 'none'"

/**
 * 交互模式的子文档 CSP：把 `script-src` 从 `'none'` 换成 `'unsafe-inline'`，并加
 * `sandbox allow-scripts`（顶层打开也生效，见下），其余不变。
 *
 * 「脚本能跑」因此只换来「画和算」的能力，换不来任何对外通道：`connect-src 'none'`
 * 挡住 fetch/XHR/WebSocket，`img-src data: blob:` 挡住用图片外联，`form-action 'none'`
 * 挡住表单外发，`script-src` 没给 `'self'` 所以 `<script src>` 也加载不了。
 *
 * `sandbox allow-scripts` 是补 iframe 属性的那一层：iframe 的 sandbox 只管「被嵌」的情形，
 * 有人把 `/api/viz/<token>` 直接粘进新标签页时它就不在了；CSP 里的这条让文档无论怎么打开
 * 都落在不透明源里，读不到同源 localStorage。
 *
 * ⚠ 与 `src/core/viz-store.ts` 的 `VIZ_DOCUMENT_CSP` 是同一份策略的两处写法（一个是浏览器包、
 * 一个是 Node 内核，不能互相 import）。改一处要同批改另一处；探针里有一条字符串比对兜着。
 */
export const HTML_VIZ_SCRIPT_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-src 'none'; sandbox allow-scripts"

/** 包壳选项。 */
export interface BuildDocumentOptions {
  /** 是否放行内联脚本（交互模式）。默认 `false`。 */
  scripts?: boolean
}

/**
 * 把模型写的片段包成一份完整文档，并把 CSP 写进 `<head>`。
 *
 * 三种输入：完整文档（有 `<head>` 或 `<html>`）、片段（只有 body 内容）。前两种就地插 meta，
 * 第三种套一个最小壳。已有 CSP 的文档不动它的内容——浏览器会取两份策略的交集，只会更严。
 *
 * @param fragment - 模型写的 HTML 原文
 * @param options - 是否放行内联脚本
 * @returns 完整文档
 */
export function buildDocument(fragment: string, options: BuildDocumentOptions = {}): string {
  const csp = options.scripts === true ? HTML_VIZ_SCRIPT_CSP : HTML_VIZ_DOC_CSP
  const meta = `<meta http-equiv="Content-Security-Policy" content="${csp}">`
  const head = /<head(\s[^>]*)?>/i.exec(fragment)
  if (head !== null) {
    return `${fragment.slice(0, head.index)}<head${head[1] ?? ''}>${meta}${fragment.slice(head.index + head[0].length)}`
  }
  if (/<html(\s[^>]*)?>/i.test(fragment)) {
    return fragment.replace(/<html(\s[^>]*)?>/i, (whole) => `${whole}<head>${meta}</head>`)
  }
  return `<!doctype html><html><head><meta charset="utf-8">${meta}</head><body>${fragment}</body></html>`
}
