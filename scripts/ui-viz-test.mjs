/**
 * 可视化卡的探针（阶段 A：结构化图表卡）。
 *
 * 两条数据来源共用一份解析与视图：
 *
 *   1. **正文围栏** ```` ```viz ```` —— 模型讲解时直接写 JSON（`viz-block.tsx`）；
 *   2. **工具卡** —— 宿主交来 `presentation.result`（`factory.tsx` 的 viz 分支）。
 *
 * 验法：
 *   - **真代码**：`viz-model.ts` 零运行时 import（只有 `import type`），Node 的类型擦除直接
 *     载入，跑的就是产品代码——坏形状、截断、拆包这些判据不是复刻；
 *   - **源码钉**：`viz-view.tsx` / `viz-block.tsx` 是 TSX，Node 载不动 JSX，只能读源码钉
 *     元素与类名。
 *
 * 五节：
 *   [1] 围栏分派：```viz 走 VizBlock，别的围栏不动
 *   [2] 解析：两档形状、坏形状作废、超限截断、presentation 拆包
 *   [3] 视图：四种图各自画什么、读数与数据展开、降级
 *   [4] 工具卡接入：只在对话页认领，坏数据回落通用卡
 *   [5] 本地化：八个键中英齐全，视图不多不少
 *
 * 运行：node scripts/ui-viz-test.mjs（`check:ui` 自动收录）
 *
 * @module dsc/scripts/ui-viz-test
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const read = (rel) => readFileSync(`${root}${rel}`, 'utf8')

const MARKDOWN = 'src/packages/ui-primitives/ui/markdown.tsx'
const MODEL = 'src/packages/ui-primitives/ui/viz-model.ts'
const VIEW = 'src/packages/ui-primitives/ui/viz-view.tsx'
const BLOCK = 'src/packages/ui-primitives/ui/viz-block.tsx'
const FACTORY = 'src/packages/ui-transcript/ui/tool-card/factory.tsx'
const PRIMITIVES_INDEX = 'src/packages/ui-primitives/ui/index.ts'
const ZH = 'src/packages/ui-primitives/locale/ui.zh.json'
const EN = 'src/packages/ui-primitives/locale/ui.en.json'

const zh = JSON.parse(read(ZH))
const en = JSON.parse(read(EN))
const markdown = read(MARKDOWN)
const view = read(VIEW)
const block = read(BLOCK)
const factory = read(FACTORY)

let passed = 0
let failures = 0

/** 记一条。`detail` 只在失败时打出来。 */
const check = (name, condition, detail) => {
  if (condition) {
    passed += 1
    console.log(`  ok  ${name}`)
  } else {
    failures += 1
    console.log(`FAIL  ${name}${detail === undefined ? '' : `  <- ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`)
  }
}

/** 源码压成一行。 */
const flat = (src) => src.replace(/\s+/g, ' ')

/** 一份源码里还剩多少汉字（剥掉注释与正则字面量之后）。 */
const linesWithChinese = (rel) => {
  const hits = []
  const source = read(rel).replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, ' '))
  source.split('\n').forEach((line, index) => {
    const stripped = line
      .replace(/\/\/.*$/, '')
      .replace(/\/(?:\\.|\[(?:\\.|[^\]\\])*\]|[^/\\])+\/[a-z]*/g, '')
    if (/[\u4e00-\u9fff]/.test(stripped)) hits.push(`${String(index + 1)}: ${line.trim().slice(0, 60)}`)
  })
  return hits
}

/** 视图里用到的 `t('key')` 键。 */
const usedKeysOf = (rel) => {
  const keys = new Set()
  for (const hit of read(rel).matchAll(/\bt\('([^']+)'/g)) keys.add(hit[1])
  return keys
}

// ── [1] 围栏分派 ──────────────────────────────────────────────────────────────
console.log('[1] 围栏分派：```viz 走 VizBlock，别的围栏不动')

{
  check("markdown.tsx 里认 viz 围栏（lang === 'viz'）", /lang === 'viz'/.test(flat(markdown)))
  check('markdown.tsx 引入了 VizBlock', /from '\.\/viz-block'/.test(markdown))
  check('viz 分支包在 md-code-block--viz 里（改动标色的容器还在）', flat(markdown).includes('md-code-block md-code-block--viz'))
  check('viz 与 mermaid 的分支都在、互不顶替', flat(markdown).includes("lang === 'mermaid'") && flat(markdown).includes("lang === 'viz'"))
  check('平台出口转出了 viz 三件', /export \* from '\.\/viz-view'/.test(read(PRIMITIVES_INDEX)) && /export \* from '\.\/viz-model'/.test(read(PRIMITIVES_INDEX)))
}

// ── [2] 解析（真代码） ────────────────────────────────────────────────────────
console.log('[2] 解析：两档形状、坏形状作废、超限截断、presentation 拆包')

{
  const { vizCardOf, vizCardOfValue, VIZ_MAX_SERIES } = await import(new URL(`../${MODEL}`, import.meta.url).href)

  const chart = { card: 'viz', kind: 'chart', title: '成本', chart: { type: 'bar', unit: '万', series: [{ name: '直营', points: [{ label: '1月', value: 12 }] }] } }
  const ok = vizCardOfValue(chart)
  check('合法柱状图 → ok', ok.state === 'ok' && ok.value.kind === 'chart', ok.state)
  check('标题与单位原样', ok.state === 'ok' && ok.value.title === '成本' && ok.value.chart?.unit === '万')

  const flow = { card: 'viz', kind: 'flow', flow: { nodes: [{ id: 'a', label: '开始', kind: 'start' }, { id: 'b', label: '结束', kind: 'end' }], edges: [{ from: 'a', to: 'b', label: '完成' }] } }
  check('合法流程 → ok', vizCardOfValue(flow).state === 'ok')

  check('缺 kind → invalid', vizCardOfValue({ card: 'viz', chart: { type: 'bar', series: [] } }).state === 'invalid')
  check('坏数值（字符串）→ invalid', vizCardOfValue({ card: 'viz', kind: 'chart', chart: { type: 'bar', series: [{ name: 'A', points: [{ label: 'x', value: '1' }] }] } }).state === 'invalid')
  check('环图两条系列 → invalid', vizCardOfValue({ card: 'viz', kind: 'chart', chart: { type: 'donut', series: [{ name: 'A', points: [{ label: 'x', value: 1 }] }, { name: 'B', points: [{ label: 'y', value: 2 }] }] } }).state === 'invalid')
  check('悬空边 → invalid', vizCardOfValue({ card: 'viz', kind: 'flow', flow: { nodes: [{ id: 'a', label: 'A' }], edges: [{ from: 'a', to: 'zzz' }] } }).state === 'invalid')
  check('非 viz 卡 → absent', vizCardOfValue({ card: 'web' }).state === 'absent')

  const many = { card: 'viz', kind: 'chart', chart: { type: 'line', series: Array.from({ length: VIZ_MAX_SERIES + 3 }, (_, index) => ({ name: `S${String(index)}`, points: [{ label: 'p', value: index }] })) } }
  const cut = vizCardOfValue(many)
  check('系列超限 → 截断并标记', cut.state === 'ok' && cut.value.truncated === true && cut.value.chart?.series.length === VIZ_MAX_SERIES)

  check('presentation 拆包：{result:{card:viz}} → ok', vizCardOf({ result: chart }).state === 'ok')
  check('presentation 没有 result → absent', vizCardOf({}).state === 'absent')
  check('presentation 的 result 不是 viz → absent', vizCardOf({ result: { card: 'web' } }).state === 'absent')
}

// ── [3] 视图 ─────────────────────────────────────────────────────────────────
console.log('[3] 视图：四种图、读数、数据展开、降级')

{
  check('柱状：rect.md-viz-bar', view.includes('md-viz-bar'))
  check('折线：polyline.md-viz-line + 圆点', view.includes('md-viz-line') && view.includes('md-viz-dot'))
  check('环形：扇区 + 图例', view.includes('md-viz-donut-seg') && view.includes('md-viz-legend-label'))
  check('流程：节点 + 折线边 + 箭头', view.includes('md-viz-node') && view.includes('md-viz-edge') && view.includes('marker'))
  check('悬停/聚焦写读数（三五处入口）', /onMouseEnter/.test(view) && /onFocus/.test(view))
  check('读数行有 aria-live（读屏能听到）', flat(view).includes('aria-live="polite"'))
  check('「查看数据」展开的是卡片数据', view.includes('md-viz-source') && /showSource/.test(view))
  check('截断提示走字典', view.includes("t('primitives.viz.truncated')"))
  check('围栏入口：停顿后解析', block.includes('PARSE_IDLE_MS'))
  check('围栏入口：坏数据铺原文', block.includes('md-viz-source') && block.includes("t('primitives.viz.invalid')"))
  check('围栏入口：解析前也铺原文', block.includes('md-viz--pending'))
}

// ── [4] 工具卡接入 ───────────────────────────────────────────────────────────
console.log('[4] 工具卡接入：只在对话页认领，坏数据回落通用卡')

{
  check('factory 从平台种子拿 VizCard 与解析', flat(factory).includes('VizCard, vizCardOf'))
  check('只有 chat 变体认领（轨迹页看原文）', flat(factory).includes("variant === 'chat' && vizOutcome.state === 'ok'"))
  check('分支在媒体卡之后、轨迹分支之前', flat(factory).indexOf('<MediaBody') < flat(factory).indexOf('<VizCard view={vizCard} />') && flat(factory).indexOf('<VizCard view={vizCard} />') < flat(factory).indexOf("variant === 'trace' ? ("))
  check('解析失败不认领（回落通用卡）', /state === 'ok' \? vizOutcome.value : null/.test(flat(factory)))
}

// ── [5] 本地化 ───────────────────────────────────────────────────────────────
console.log('[5] 本地化：八个键中英齐全，视图不多不少')

{
  const KEYS = [
    'primitives.viz.pending',
    'primitives.viz.invalid',
    'primitives.viz.chartTitle',
    'primitives.viz.flowTitle',
    'primitives.viz.truncated',
    'primitives.viz.showSource',
    'primitives.viz.hideSource',
    'primitives.viz.node',
  ]
  for (const key of KEYS) {
    check(`字典里有 ${key}（中文非空）`, typeof zh[key] === 'string' && zh[key].trim() !== '')
    check(`字典里有 ${key}（英文非空）`, typeof en[key] === 'string' && en[key].trim() !== '')
  }
  const cjkInEn = KEYS.filter((key) => /[\u4e00-\u9fff]/.test(String(en[key] ?? '')))
  check('英文值里没有汉字', cjkInEn.length === 0, cjkInEn)

  const used = [...usedKeysOf(VIEW), ...usedKeysOf(BLOCK)].filter((key) => key.startsWith('primitives.viz'))
  const unique = [...new Set(used)]
  check('视图与入口用到的 viz 键正好是这八个（不多不少）', unique.length === KEYS.length && KEYS.every((key) => unique.includes(key)), unique)

  const viewHits = linesWithChinese(VIEW)
  const blockHits = linesWithChinese(BLOCK)
  check('viz-view.tsx 里没有硬编码中文（注释除外）', viewHits.length === 0, viewHits.slice(0, 3).join(' / '))
  check('viz-block.tsx 里没有硬编码中文（注释除外）', blockHits.length === 0, blockHits.slice(0, 3).join(' / '))
}

const total = passed + failures
console.log('')
console.log(failures === 0 ? `全部通过（${String(total)} 项）` : `${String(failures)} 项失败 / ${String(total)} 项`)
process.exit(failures === 0 ? 0 : 1)
