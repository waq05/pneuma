/**
 * 思考块展开样式的不变量（2026-12-20 对齐 ZCode 的 Reasoning）。
 *
 * 历史：2026-12-02 这里钉的是「吸顶行头必须有不透明底」（展开的思考块两行字叠在一起）。
 * 后来对齐 ZCode 之后行头不再吸顶、展开态也不再铺灰底 / 描边，旧的吸顶规则连同问题一起
 * 消失；这个探针改为钉住新一套不变量，别在后续改样式时悄悄退回旧形态：
 *
 *   ① 展开态不再有灰底 / inset 描边 / 吸顶行头；
 *   ② 展开体是左 1px 竖线 + 240px 内滚（ZCode `ml-2 border-l pl-3.5 max-h-60 overflow-auto`），
 *      竖线在内层滚动区 `.think-body-clip` 上，不在 `.think-text` 上；
 *   ③ 行尾箭头用右向 chevron：静息透明隐藏、悬停 / 键盘聚焦显现、展开转 90°；
 *   ④ 旧的吸顶快捷栏（`.think-bar` / `.tc-bar`）与「收起」按钮不许回来；
 *   ⑤ 读屏标签 `.think-sr` 仍锚在 `.think-block` 的定位上下文里（2026-12-08「思考中整屏空白」）。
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
const cssCode = css.replace(/\/\*[\s\S]*?\*\//g, '')
const thinkRow = read('../' + resolveUiHalf('transcript') + '/rows/think-row.tsx')
const factory = read('../' + resolveUiHalf('transcript') + '/tool-card/factory.tsx')
const factoryCode = factory
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/(^|[^:])\/\/.*$/gm, '$1')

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

/** 去掉注释：注释里会提到旧选择器与 `position: absolute` 之类的字样，不剥掉会骗过正则。 */
const stripComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '')

/** 展开体是不是 ZCode 那套「左竖线 + 240px 内滚」。 */
const bodyScrolls = (source) => {
  const clip = ruleOf(stripComments(source), '.think-body-clip')
  if (clip === null) return false
  return clip.includes('border-left: 1px solid var(--dsc-stroke-2)')
    && clip.includes('max-height: min(240px, 30vh)')
    && clip.includes('overflow: auto')
}

/** `.think-block` 有没有建立定位上下文（读屏标签的定位祖先）。 */
const blockIsPositioned = (source) => {
  const block = ruleOf(stripComments(source), '.think-block')
  if (block === null) return false
  return /(^|[;{\s])position:\s*(relative|absolute|sticky|fixed)/.test(block)
}

console.log('\n[1] 展开态不再有灰底 / 描边 / 吸顶行头')
{
  check('没有 `.think-block.open` 展开态卡片规则', ruleOf(cssCode, '.think-block.open') === null)
  check('没有 `.think-block.open .think-head` 吸顶规则', ruleOf(cssCode, '.think-block.open .think-head') === null)
  const block = ruleOf(stripComments(css), '.think-block') ?? ''
  check('`.think-block` 不带旧灰底填充', !block.includes('--dsc-fill-quinary'))
  check('`.think-block` 不再做 background / box-shadow 过渡', !block.includes('box-shadow'))
}

console.log('\n[2] 展开体：左 1px 竖线 + 240px 内滚（ZCode ReasoningContent）')
{
  const clip = ruleOf(cssCode, '.think-body-clip')
  check('有 `.think-body-clip` 规则', clip !== null)
  check('左 1px 竖线（border-left: 1px solid var(--dsc-stroke-2)）',
    clip?.includes('border-left: 1px solid var(--dsc-stroke-2)') === true)
  check('限高 min(240px, 30vh)', clip?.includes('max-height: min(240px, 30vh)') === true)
  check('自己滚（overflow: auto）', clip?.includes('overflow: auto') === true)
  check('整条判据 bodyScrolls 为真', bodyScrolls(css))
  const text = ruleOf(cssCode, '.think-text') ?? ''
  check('竖线与内距不在 `.think-text` 上', !text.includes('border-left') && !text.includes('padding'))
  check('直播态的竖线颜色落在 `.think-body-clip`',
    ruleOf(cssCode, '.think-block.live .think-body-clip')?.includes('var(--dsc-accent)') === true)
}

console.log('\n[3] 箭头：右向 chevron、静息隐藏、hover/focus 显形、展开 90°')
{
  const chev = ruleOf(cssCode, '.think-chevron') ?? ''
  check('静息 opacity: 0', /(^|[;{\s])opacity:\s*0\s*;/.test(chev))
  check('展开转 90°（不是旧的 180°）',
    /\.think-block\.open \.think-chevron[^{}]*\{[^}]*transform:\s*rotate\(90deg\)/.test(cssCode))
  check('hover 显形', /\.think-head:hover \.think-chevron/.test(cssCode))
  check('键盘聚焦显形', /\.think-head:focus-visible \.think-chevron/.test(cssCode))
  check('组件用 IconChevronRight', thinkRow.includes('IconChevronRight') && !thinkRow.includes('IconChevronDown'))
  check('组件保留 think-chevron 类名', thinkRow.includes('className="think-chevron"'))
}

console.log('\n[4] 旧的吸附快捷栏与收起按钮不许回来')
{
  check('样式里没有 `.think-bar`', !cssCode.includes('.think-bar'))
  check('样式里没有 `.tc-bar` / `.tc-collapse`', !cssCode.includes('.tc-bar') && !cssCode.includes('.tc-collapse'))
  check('think-row 里没有 think-bar / think-collapse', !thinkRow.includes('think-bar') && !thinkRow.includes('think-collapse'))
  check('factory 里没有 tc-bar / tc-collapse', !factoryCode.includes('tc-bar') && !factoryCode.includes('tc-collapse'))
}

console.log('\n[5] 弄脏的副本必须判红（防止探针空转）')
{
  const clip = ruleOf(cssCode, '.think-body-clip') ?? ''
  check('去掉 max-height，bodyScrolls 必须为假',
    bodyScrolls(`.think-body-clip {${clip.replace('max-height: min(240px, 30vh)', 'max-height: none')}}`) === false)
  check('去掉 overflow，bodyScrolls 必须为假',
    bodyScrolls(`.think-body-clip {${clip.replace('overflow: auto', 'overflow: visible')}}`) === false)
  check('去掉 border-left，bodyScrolls 必须为假',
    bodyScrolls(`.think-body-clip {${clip.replace('border-left: 1px solid var(--dsc-stroke-2)', '')}}`) === false)
}

console.log('\n[6] 读屏标签不许逃出滚动容器（2026-12-08「思考中整屏空白」）')
{
  check('`.think-block` 建立了定位上下文', blockIsPositioned(css))
  const sr = ruleOf(cssCode, '.think-sr')
  check('有 `.think-sr` 规则', sr !== null)
  check('它是 1px 的绝对定位元素（读屏用，不占版面）',
    sr?.includes('position: absolute') === true && sr?.includes('height: 1px') === true)
  check('它挂在 `.think-block` 里面（定位祖先才落得回这一行）',
    /className=\{`think-block[\s\S]{0,600}?think-sr/.test(thinkRow))
  const block = ruleOf(stripComments(css), '.think-block') ?? ''
  check('去掉 position，blockIsPositioned 必须为假',
    blockIsPositioned(`.think-block {${block.replace(/position:\s*(relative|absolute|sticky|fixed)\s*;/g, '')}}`) === false)
}

console.log('\n[7] 星标与工具图标同列（2026-12-20 对齐 ZCode）')
{
  const thinkLeading = [...cssCode.matchAll(/\.think-leading\s*\{([^}]*)\}/g)].at(-1)?.[1] ?? ''
  const toolLeading = [...cssCode.matchAll(/\.tool-leading\s*\{([^}]*)\}/g)].at(-1)?.[1] ?? ''
  const stepLeading = ruleOf(cssCode, '.step-fold-leading') ?? ''
  check('`.think-leading` 右对齐到 10–22px 图标列', /justify-content:\s*flex-end/.test(thinkLeading))
  check('`.tool-leading` 左对齐：状态点 6 + gap 4 + 图标 12 填满 22px',
    /justify-content:\s*flex-start/.test(toolLeading) && /gap:\s*4px/.test(toolLeading))
  check('`.step-fold-leading` 也右对齐到图标列', /justify-content:\s*flex-end/.test(stepLeading))
  check('思考星标塞得进 12px 图标格', thinkRow.includes('<IconSpark size={12}'))
}

if (failures > 0) {
  console.log(`\n思考块展开样式：${String(failures)} 条失败`)
  process.exit(1)
}
console.log('\n思考块展开样式：全部通过')
