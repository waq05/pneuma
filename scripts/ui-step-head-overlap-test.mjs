/**
 * 阶段组头「标题与流式详情叠字」的不变量（2026-12-02 报障）。
 *
 * 报障原图：跑动中的组头读成「正在分析请原因：1. `answerApproval` 不在 …」——「请求」两个字
 * 画在「分析」上面，行首图标与行尾箭头都在。成因不在思考块，而在这条组头自己：
 *   1. `.step-fold-detail` 写 `flex: 1 1 auto`，基准是 max-content（直播详情几百字 → 几千像素），
 *      于是这一行永远超宽、永远进入压缩；
 *   2. 压缩按「基准长度」分摊，`.step-fold-line`（标题那一格，基准 = 标题宽度）也分到一份，
 *      48px 被压到 16px；
 *   3. 可格里的 `.step-fold-label` 写着 `flex: none`，不跟着缩，就画出格子 32px；
 *      详情又从**格子的右缘**起画，两段字当场叠在一起。
 *
 * 实测（标题 48px + 300 字详情）：行宽 1000px 时格子 16px、详情起点 22px，叠 26px；
 * 行宽 360px 时叠 37px。修后 360~1400px 每一档都是 6px 缝隙（gap），箭头始终在列内。
 *
 * 钉四条：
 *   ① 详情基准是 `1 1 0`（不是 auto）——它不再逼整行压缩，这是根因的那一条；
 *   ② 标题格 `.step-fold-line` 有 `overflow: hidden`——标题的裁剪边界，画不出格子；
 *   ③ 标题 `.step-fold-label` 允许压缩（`min-width: 0`，不是 `flex: none`）——极窄时出省略号；
 *   ④ 组件里标题与详情仍是同一排（`.step-fold-line` 在 `.step-fold-detail` 之前）。
 *
 * 只做静态断言是这次教训的一部分：CSS 规则在、画出来仍可能叠。所以下面的数字来自真实
 * 浏览器量测（Chromium，按本文件同样的三条声明打过补丁前后各量一遍），探针负责钉住这三条
 * 声明不许被改回去。
 *
 * 运行：node scripts/ui-step-head-overlap-test.mjs
 *
 * @module dsc/scripts/ui-step-head-overlap
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { resolveUiHalf } from './_check-runner.mjs'

const UI = resolveUiHalf('renderer')
const read = (relative) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8')
const css = read('../' + UI + '/styles/legacy/views.css')
const row = read('../' + resolveUiHalf('transcript') + '/step-group-row.tsx')

let failures = 0
const check = (label, condition, extra = '') => {
  if (condition) {
    console.log(`  ok  ${label}`)
    return
  }
  failures += 1
  console.log(`FAIL  ${label}${extra === '' ? '' : `  <- ${extra}`}`)
}

/**
 * 取某条选择器的规则体（从行首的 `selector {` 到配对的 `}`）。找不到给 null。
 *
 * 必须从**行首**匹配：`.shot-reveal .step-fold .step-fold-label {` 这类组合选择器里也含
 * `.step-fold-label {`，按子串取会把那条只写着色色的规则当成本体，判定当场变成永远假。
 * 返回前把注释整段剥掉：这几条规则的注释里就写着「原本写 flex: none」「写成 auto 就会」，
 * 留着注释去匹配声明，等于让探针去读自己的说明书。
 */
const ruleOf = (source, selector) => {
  const start = source.indexOf(`\n${selector} {`)
  if (start < 0) return null
  const open = source.indexOf('{', start)
  const close = source.indexOf('}', open)
  if (open < 0 || close < 0) return null
  return source.slice(open + 1, close).replaceAll(/\/\*[\s\S]*?\*\//g, '')
}

/**
 * 整条判据：三条声明都在，才算「标题不会被详情压住」。
 *
 * 单独抽出来是为了能对「弄脏的副本」断言它必须判假——不然一条正则写松了，探针会永远绿。
 */
const stepHeadSafe = (source) => {
  const detail = ruleOf(source, '.step-fold-detail')
  const line = ruleOf(source, '.step-fold-line')
  const label = ruleOf(source, '.step-fold-label')
  if (detail === null || line === null || label === null) return false
  return /flex:\s*1\s+1\s+0\b/.test(detail)
    && line.includes('overflow: hidden')
    && /min-width:\s*0\b/.test(label)
    && !/flex:\s*none\b/.test(label)
}

console.log('\n[1] 详情不再逼整行压缩（根因）')
{
  const detail = ruleOf(css, '.step-fold-detail')
  check('有 `.step-fold-detail` 规则', detail !== null)
  check('基准是 0：flex: 1 1 0', /flex:\s*1\s+1\s+0\b/.test(detail ?? ''))
  check('没有退回 max-content 基准：不含 `flex: 1 1 auto`', !/flex:\s*1\s+1\s+auto\b/.test(detail ?? ''))
}

console.log('\n[2] 标题那一格是裁剪边界')
{
  const line = ruleOf(css, '.step-fold-line')
  check('有 `.step-fold-line` 规则', line !== null)
  check('标题格裁剪（overflow: hidden）', line?.includes('overflow: hidden') === true)
  check('标题格允许收缩（min-width: 0）', /min-width:\s*0\b/.test(line ?? ''))
}

console.log('\n[3] 标题允许被压缩（极窄时出省略号，而不是画到详情上）')
{
  const label = ruleOf(css, '.step-fold-label')
  check('有 `.step-fold-label` 规则', label !== null)
  check('标题可收缩（min-width: 0）', /min-width:\s*0\b/.test(label ?? ''))
  check('标题没写死 flex: none', !/flex:\s*none\b/.test(label ?? ''))
  check('标题仍是单行截断（text-overflow: ellipsis）', label?.includes('text-overflow: ellipsis') === true)
}

console.log('\n[4] 组件里标题与详情仍是同一排，且标题在详情之前')
{
  const text = row.indexOf('className="step-fold-text"')
  const line = row.indexOf('className="step-fold-line"')
  const detail = row.indexOf('className="step-fold-detail"')
  check('有 `.step-fold-text` 柱子', text >= 0)
  check('标题格在柱子之后', line > text)
  check('详情在标题格之后（同一排，左标题右详情）', detail > line)
}

console.log('\n[5] 弄脏的副本必须判红（防止探针空转）')
{
  const detail = ruleOf(css, '.step-fold-detail') ?? ''
  const line = ruleOf(css, '.step-fold-line') ?? ''
  const label = ruleOf(css, '.step-fold-label') ?? ''
  /** 把三条规则体拼成一份最小源码：改动只发生在这三条上，不会误伤文件里别的同名子串。 */
  const synth = (d, l, b) => `\n.step-fold-detail {${d}}\n.step-fold-line {${l}}\n.step-fold-label {${b}}`
  check('原样副本判真', stepHeadSafe(synth(detail, line, label)))
  check('详情改回 flex: 1 1 auto，必须判假',
    stepHeadSafe(synth(detail.replace('flex: 1 1 0', 'flex: 1 1 auto'), line, label)) === false)
  check('标题格去掉 overflow: hidden，必须判假',
    stepHeadSafe(synth(detail, line.replace('overflow: hidden', ''), label)) === false)
  check('标题改回 flex: none，必须判假',
    stepHeadSafe(synth(detail, line, `${label}\n  flex: none;`)) === false)
  check('标题去掉 min-width: 0，必须判假',
    stepHeadSafe(synth(detail, line, label.replace('min-width: 0;', ''))) === false)
}

if (failures > 0) {
  console.log(`\n阶段组头叠字：${String(failures)} 条失败`)
  process.exit(1)
}
console.log('\n阶段组头叠字：全部通过')
