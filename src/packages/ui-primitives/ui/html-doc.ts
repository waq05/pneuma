/**
 * `html-viz` 的子文档包装：给模型写的单文件 HTML 包一层壳并把 CSP 写进 `<head>`。
 *
 * 单独成一个零依赖模块（不 import React、不碰 DOM），是为了让探针能用 Node 的类型擦除
 * 直接载入这份真代码，而不是在探针里复刻一套字符串处理。
 *
 * @module dsc-ui-shell/ui-primitives/html-doc
 */

/**
 * 子文档自己的 CSP。
 *
 * 为什么 `script-src 'none'`（而不是放行内联脚本）：壳的文档 CSP 是 `script-src 'self'`，
 * 而 srcdoc / blob: / data: 三种子文档都会**继承父页面的 CSP**（实测：三种方式下内联脚本
 * 全部不执行）。放在响应头里的独立路由才能有自己的一份策略——那要动两套服务端鉴权，
 * 不在本批范围。所以这一版只做**静态渲染**：脚本一行都不许跑，CSS、内联 SVG、
 * `<details>`、`:hover` 这些声明式交互照常可用。
 *
 * 其余各项与 codex 的 viewer 壳同一套动机（`inline_visualization/viewer.rs` 的 `FRAME_CSP`）：
 * 内容来自模型，默认什么都不许，只放开「画出来」必需的样式与内联图。
 */
export const HTML_VIZ_DOC_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'none'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-src 'none'"

/**
 * 把模型写的片段包成一份完整文档，并把 CSP 写进 `<head>`。
 *
 * 三种输入：完整文档（有 `<head>` 或 `<html>`）、片段（只有 body 内容）。前两种就地插 meta，
 * 第三种套一个最小壳。已有 CSP 的文档不动它的内容——浏览器会取两份策略的交集，只会更严。
 *
 * @param fragment - 模型写的 HTML 原文
 * @returns 可直接塞进 Blob 的完整文档
 */
export function buildDocument(fragment: string): string {
  const meta = `<meta http-equiv="Content-Security-Policy" content="${HTML_VIZ_DOC_CSP}">`
  const head = /<head(\s[^>]*)?>/i.exec(fragment)
  if (head !== null) {
    return `${fragment.slice(0, head.index)}<head${head[1] ?? ''}>${meta}${fragment.slice(head.index + head[0].length)}`
  }
  if (/<html(\s[^>]*)?>/i.test(fragment)) {
    return fragment.replace(/<html(\s[^>]*)?>/i, (whole) => `${whole}<head>${meta}</head>`)
  }
  return `<!doctype html><html><head><meta charset="utf-8">${meta}</head><body>${fragment}</body></html>`
}
