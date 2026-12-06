/**
 * mermaid 围栏的探针（可视化阶段 B 的界面半）。
 *
 * 这件事的界面侧只有两个文件：`markdown.tsx` 里加一个分派分支，`mermaid-view.tsx` 负责
 * 画图与降级。这里是源码钉——`mermaid-view.tsx` 是 TSX，Node 载不动 JSX；`markdown.tsx`
 * 更是整条会话流的渲染器，不值得为一条分支在探针里重建一份环境。
 *
 * 四节：
 *   [1] 分派：```mermaid 走 MermaidView，别的围栏仍走代码块（改坏回归）
 *   [2] 懒加载与安全：mermaid 必须是动态 import（不许进主包），渲染等级严格，主题跟着壳走
 *   [3] 降级：画的过程中与画失败时都铺源码，不出现空白卡片
 *   [4] 本地化：四个键中英齐全、视图里的键不多不少、视图没有硬编码中文
 *
 * 运行：node scripts/ui-mermaid-test.mjs（`check:ui` 自动收录）
 *
 * @module dsc/scripts/ui-mermaid-test
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const read = (rel) => readFileSync(`${root}${rel}`, 'utf8')

const MARKDOWN = 'src/packages/ui-primitives/ui/markdown.tsx'
const MERMAID_VIEW = 'src/packages/ui-primitives/ui/mermaid-view.tsx'
const PRIMITIVES_INDEX = 'src/packages/ui-primitives/ui/index.ts'
const ZH = 'src/packages/ui-primitives/locale/ui.zh.json'
const EN = 'src/packages/ui-primitives/locale/ui.en.json'

const zh = JSON.parse(read(ZH))
const en = JSON.parse(read(EN))
const markdown = read(MARKDOWN)
const view = read(MERMAID_VIEW)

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

/** 源码压成一行：跨行断句的判据也读得出来。 */
const flat = (src) => src.replace(/\s+/g, ' ')

/** 一份源码里还剩多少汉字（剥掉注释与正则字面量之后；界面文案必须走字典）。 */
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

// ── [1] 分派 ─────────────────────────────────────────────────────────────────
console.log('[1] 分派：```mermaid 走 MermaidView，别的围栏不动')

{
  check('markdown.tsx 里认 mermaid 围栏（lang === \'mermaid\'）', /lang === 'mermaid'/.test(flat(markdown)))
  check('markdown.tsx 引入了 MermaidView', /from '\.\/mermaid-view'/.test(markdown))
  check('mermaid 分支包在 md-code-block--mermaid 里（改动标色的容器还在）', flat(markdown).includes('md-code-block md-code-block--mermaid'))
  check('非 mermaid 围栏仍走 CodeBlock（回归：别把代码块整条路换掉）', /<CodeBlock/.test(markdown))
  check('ui-primitives 的出口转出了 mermaid-view', /export \* from '\.\/mermaid-view'/.test(read(PRIMITIVES_INDEX)))
}

// ── [2] 懒加载与安全 ─────────────────────────────────────────────────────────
console.log('[2] 懒加载与安全：动态 import、严格渲染等级、主题跟随')

{
  check('mermaid 用动态 import（不许静态 import 进主包）', flat(view).includes("import('mermaid')"))
  check('mermaid-view.tsx 没有静态 import mermaid', !/^import [^\n]*from 'mermaid'/m.test(view))
  check('渲染等级是 strict', flat(view).includes("securityLevel: 'strict'"))
  check('关闭 htmlLabels（图里只有图形与文字）', flat(view).includes('htmlLabels: false'))
  check('主题监听 data-theme（壳的外观改动要重画）', flat(view).includes("attributeFilter: ['data-theme']"))
  check('画图结果有缓存（同图只画一次）', /CACHE\.set/.test(view))
  check('多块图串行画（mermaid 内部解析器不并发）', /queue/.test(view) && /enqueue/.test(view))
}

// ── [3] 降级 ─────────────────────────────────────────────────────────────────
console.log('[3] 降级：画的途中与画失败时都铺源码')

{
  check('等待态渲染 .md-mermaid-source', flat(view).includes('md-mermaid md-mermaid--pending') && view.includes('md-mermaid-source'))
  check('失败态也渲染源码', /result\.svg === null/.test(view) && view.includes('md-mermaid-source'))
  check('失败文案走字典（primitives.mermaid.failed）', view.includes("t('primitives.mermaid.failed')"))
  check('等待文案走字典（primitives.mermaid.pending）', view.includes("t('primitives.mermaid.pending')"))
  check('源码收起/展开有开关', view.includes('showSource') && view.includes('md-mermaid-toggle'))
}

// ── [4] 本地化 ───────────────────────────────────────────────────────────────
console.log('[4] 本地化：四个键中英齐全，视图不多不少')

{
  const KEYS = [
    'primitives.mermaid.pending',
    'primitives.mermaid.failed',
    'primitives.mermaid.showSource',
    'primitives.mermaid.hideSource',
  ]
  for (const key of KEYS) {
    check(`字典里有 ${key}（中文非空）`, typeof zh[key] === 'string' && zh[key].trim() !== '')
    check(`字典里有 ${key}（英文非空）`, typeof en[key] === 'string' && en[key].trim() !== '')
  }
  const cjkInEn = KEYS.filter((key) => /[\u4e00-\u9fff]/.test(String(en[key] ?? '')))
  check('英文值里没有汉字', cjkInEn.length === 0, cjkInEn)

  const used = [...usedKeysOf(MERMAID_VIEW)].filter((key) => key.startsWith('primitives.mermaid'))
  check('视图用到的 mermaid 键正好是这四个（不多不少）', used.length === KEYS.length && KEYS.every((key) => used.includes(key)), used)

  const hits = linesWithChinese(MERMAID_VIEW)
  check('mermaid-view.tsx 里没有硬编码中文（注释除外）', hits.length === 0, hits.slice(0, 3).join(' / '))
}

const total = passed + failures
console.log('')
console.log(failures === 0 ? `全部通过（${String(total)} 项）` : `${String(failures)} 项失败 / ${String(total)} 项`)
process.exit(failures === 0 ? 0 : 1)
