/**
 * 思考块「吸顶行头」的遮底不变量（2026-12-02 报障）。
 *
 * 报障原图：展开的思考块里同一段文字画了两遍——第二遍整体右移十几像素、更淡，行尾还多出
 * 半截；左边星标、右边上箭头都在，但中间的「思考」标题被盖住了。成因是**行头吸顶却没遮住
 * 正文**：行头的字与正文重叠，读起来就是两行字叠在一起。
 *
 * 这条不变量 2026-11-10 的改版已经建立（行头常驻 + 不透明底），这里把它钉住，别在后续
 * 改样式时悄悄退回去。四颗钉子：
 *   ① `.think-block.open .think-head` 必须 `position: sticky`；
 *   ② 它必须有**不透明底**：`background` 里带 `var(--dsc-bg-raised)`。单靠
 *      `--dsc-fill-quinary`（3% 透明填充）当底，滚过去的正文会从行头里透出来；
 *   ③ 行头 `z-index: 1`，正文那一层（`.think-body`）不许有更高的层号；
 *   ④ 旧版展开区顶部那条吸顶快捷栏（`.think-bar`）已经删掉，不许回来——它和行头是同一件
 *      事说了两遍，报障图里「两行字」就有它。
 *
 * 运行：node scripts/ui-think-head-cover-test.mjs
 *
 * @module dsc/scripts/ui-think-head-cover
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { resolveUiHalf } from './_check-runner.mjs'

const UI = resolveUiHalf('renderer')
const read = (relative) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8')
const css = read('../' + UI + '/styles/legacy/views.css')

let failures = 0
const check = (label, condition, extra = '') => {
  if (condition) {
    console.log(`  ok  ${label}`)
    return
  }
  failures += 1
  console.log(`FAIL  ${label}${extra === '' ? '' : `  <- ${extra}`}`)
}

/** 取某条选择器的规则体（从 `selector {` 到配对的 `}`）。找不到给 null。 */
const ruleOf = (source, selector) => {
  const start = source.indexOf(`${selector} {`)
  if (start < 0) return null
  const open = source.indexOf('{', start)
  const close = source.indexOf('}', open)
  if (open < 0 || close < 0) return null
  return source.slice(open + 1, close)
}

/**
 * 行头遮不遮得住正文：吸顶 + 不透明底 + 层号 1。
 *
 * 单独抽出来是为了能对「弄脏的副本」断言它必须判 false——不然一条正则写松了，探针会永远绿。
 */
const headCovers = (source) => {
  const head = ruleOf(source, '.think-block.open .think-head')
  if (head === null) return false
  return head.includes('position: sticky')
    && head.includes('z-index: 1')
    && head.includes('var(--dsc-bg-raised)')
}

/** 去掉 `/* … *\/` 注释：注释里会提到 `position: absolute` 之类的字样，不剥掉会骗过下面的正则。 */
const stripComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '')

/**
 * `.think-block` 有没有建立定位上下文。
 *
 * 没有的话，行里那个 1px 的读屏标签（`.think-sr`，`position: absolute` 且不写 inset）
 * 会一路往上找到滚动容器**外面**的 `.chat-wrap` 当定位祖先：它的坐标跟着 `scrollTop`
 * 走、永远贴在视口底部，又被算进 `.chat` 的可滚动溢出，于是
 * `.chat-inner.scrollHeight = 视口底 − .chat-inner.top`（2026-12-08 两次实测分别是
 * 4230 与 8929，与这个式子逐像素吻合）。滚动高度被它抬住之后浏览器夹不回内容底部，
 * 屏幕上就是「思考过程中整屏空白」，要等直播结束、标签被移除才松开。
 */
const blockIsPositioned = (source) => {
  const block = ruleOf(stripComments(source), '.think-block')
  if (block === null) return false
  return /(^|[;{\s])position:\s*(relative|absolute|sticky|fixed)/.test(block)
}

console.log('\n[1] 展开态行头：吸顶且不透明')
{
  const head = ruleOf(css, '.think-block.open .think-head')
  check('有 `.think-block.open .think-head` 规则', head !== null)
  check('行头吸顶（position: sticky）', head?.includes('position: sticky') === true)
  check('行头带不透明底（var(--dsc-bg-raised)）', head?.includes('var(--dsc-bg-raised)') === true)
  check('行头在正文之上（z-index: 1）', head?.includes('z-index: 1') === true)
  check('整条判据 headCovers 为真', headCovers(css))
}

console.log('\n[2] 正文层不抢行头的层号')
{
  const body = ruleOf(css, '.think-body')
  check('有 `.think-body` 规则', body !== null)
  check('正文层没有 z-index', body?.includes('z-index') !== true)
  check('正文层没有 position: sticky', body?.includes('position: sticky') !== true)
}

console.log('\n[3] 旧的吸顶快捷栏不许回来')
{
  check('样式里没有 `.think-bar`', !css.includes('.think-bar'))
  const shell = read('../' + resolveUiHalf('transcript') + '/rows/think-row.tsx')
  check('组件里没有 think-bar', !shell.includes('think-bar'))
}

console.log('\n[4] 弄脏的副本必须判红（防止探针空转）')
{
  // 只拿行头这一条规则做副本：整份 CSS 里 `position: sticky` 与 `--dsc-bg-raised` 还有别的
  // 宿主（工具卡吸附栏、轮尾），按整份 replace 会改在别人身上，探针就永远绿。
  const head = ruleOf(css, '.think-block.open .think-head') ?? ''
  const wrap = (body) => `.think-block.open .think-head {${body}}`
  check('把不透明底换成 transparent，headCovers 必须为假',
    headCovers(wrap(head.replace('var(--dsc-bg-raised)', 'transparent'))) === false)
  check('去掉 sticky，headCovers 必须为假',
    headCovers(wrap(head.replace('position: sticky', 'position: static'))) === false)
  check('去掉 z-index，headCovers 必须为假',
    headCovers(wrap(head.replace('z-index: 1', 'z-index: auto'))) === false)
}

console.log('\n[5] 读屏标签不许逃出滚动容器（2026-12-08「思考中整屏空白」）')
{
  check('`.think-block` 建立了定位上下文', blockIsPositioned(css))
  const sr = ruleOf(stripComments(css), '.think-sr')
  check('有 `.think-sr` 规则', sr !== null)
  check('它是 1px 的绝对定位元素（读屏用，不占版面）',
    sr?.includes('position: absolute') === true && sr?.includes('height: 1px') === true)
  const shellFile = read('../' + resolveUiHalf('transcript') + '/rows/think-row.tsx')
  check('它挂在 `.think-block` 里面（定位祖先才落得回这一行）',
    /className=\{`think-block[\s\S]{0,600}?think-sr/.test(shellFile))
  // 反向自证：把定位拿掉，判据必须为假——不然这条钉子会永远绿
  const block = ruleOf(stripComments(css), '.think-block') ?? ''
  check('去掉 position，blockIsPositioned 必须为假',
    blockIsPositioned(`.think-block {${block.replace(/position:\s*(relative|absolute|sticky|fixed)\s*;/g, '')}}`) === false)
}

if (failures > 0) {
  console.log(`\n思考块吸顶行头：${String(failures)} 条失败`)
  process.exit(1)
}
console.log('\n思考块吸顶行头：全部通过')
