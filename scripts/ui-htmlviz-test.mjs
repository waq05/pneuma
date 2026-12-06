/**
 * `html-viz` 围栏的探针（阶段 C：HTML 卡）。
 *
 * 这件事的安全面比前两条大：内容来自模型，要嵌进主窗口。所以探针的重点不是「画得好不好」，
 * 而是「关得严不严」——三层隔离每一层都要钉住：
 *
 *   1. **只认专用围栏**：```html 仍然只是代码，别把任何 HTML 示例都跑起来；
 *   2. **子文档 CSP**：`html-doc.ts` 是零依赖纯函数，Node 直接载入跑真代码，逐条断言策略；
 *   3. **iframe sandbox**：空 sandbox（脚本/表单/弹窗/同源权全关）；
 *   4. **壳 CSP**：只放开 `frame-src blob:` 这一项（手机远控服的是同一份）。
 *
 * 为什么这一版不许脚本：srcdoc / blob: / data: 都继承父页面 CSP，父页面 `script-src 'self'`
 * 之下内联脚本一律不执行；要真交互得走独立路由（响应头带自己的策略），已写进设计文档。
 *
 * 运行：node scripts/ui-htmlviz-test.mjs（`check:ui` 自动收录）
 *
 * @module dsc/scripts/ui-htmlviz-test
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const read = (rel) => readFileSync(`${root}${rel}`, 'utf8')

const MARKDOWN = 'src/packages/ui-primitives/ui/markdown.tsx'
const BLOCK = 'src/packages/ui-primitives/ui/html-block.tsx'
const DOC = 'src/packages/ui-primitives/ui/html-doc.ts'
const SERVER = 'src/core/ui-server.ts'
const PRIMITIVES_INDEX = 'src/packages/ui-primitives/ui/index.ts'
const ZH = 'src/packages/ui-primitives/locale/ui.zh.json'
const EN = 'src/packages/ui-primitives/locale/ui.en.json'

const zh = JSON.parse(read(ZH))
const en = JSON.parse(read(EN))
const markdown = read(MARKDOWN)
const block = read(BLOCK)
const server = read(SERVER)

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

// ── [1] 分派 ─────────────────────────────────────────────────────────────────
console.log('[1] 分派：只认 html-viz，```html 仍是代码')

{
  check("markdown.tsx 里认 html-viz 围栏（lang === 'html-viz'）", /lang === 'html-viz'/.test(flat(markdown)))
  check('markdown.tsx 引入了 HtmlBlock', /from '\.\/html-block'/.test(markdown))
  check('html-viz 分支包在 md-code-block--htmlviz 里', flat(markdown).includes('md-code-block md-code-block--htmlviz'))
  check('没有顺手把普通 html 围栏也接到 HtmlBlock（只认专用名）', !/lang === 'html'/.test(flat(markdown)))
  check('平台出口转出了两件', /export \* from '\.\/html-block'/.test(read(PRIMITIVES_INDEX)) && /export \* from '\.\/html-doc'/.test(read(PRIMITIVES_INDEX)))
}

// ── [2] 子文档 CSP（真代码） ─────────────────────────────────────────────────
console.log('[2] 子文档 CSP：默认全关，只留「画出来 + 跑起来」')

{
  const { buildDocument, HTML_VIZ_DOC_CSP } = await import(new URL(`../${DOC}`, import.meta.url).href)

  const rules = HTML_VIZ_DOC_CSP.split(';').map((rule) => rule.trim())
  const has = (name, value) => rules.includes(`${name} ${value}`)
  check("default-src 'none'", has('default-src', "'none'"))
  check("connect-src 'none'（发不出请求）", has('connect-src', "'none'"))
  check("frame-src 'none'（不能再嵌）", has('frame-src', "'none'"))
  check("form-action 'none'（不能提交）", has('form-action', "'none'"))
  check("base-uri 'none'", has('base-uri', "'none'"))
  check("script-src 'none'（脚本一行都不跑）", has('script-src', "'none'"))
  check('没有放开任何 unsafe-inline 脚本', !/script-src[^;]*unsafe-inline/.test(HTML_VIZ_DOC_CSP))
  check("img-src 只放 data/blob", has('img-src', 'data: blob:'))
  check('没有放开任何 https 源', !/https?:/i.test(HTML_VIZ_DOC_CSP))

  const full = buildDocument('<!doctype html><html><head><title>x</title></head><body>hi</body></html>')
  check('完整文档：CSP 插在已有 head 里', full.indexOf('Content-Security-Policy') < full.indexOf('<title>x</title>'))
  check('完整文档：原有内容一字不动', full.includes('<body>hi</body>'))

  const withHtml = buildDocument('<html><body>hi</body></html>')
  check('只有 html：补一个带 CSP 的 head', withHtml.includes('<head><meta http-equiv="Content-Security-Policy"'))

  const fragment = buildDocument('<div id="a">hi</div>')
  check('片段：套最小壳', fragment.startsWith('<!doctype html>') && fragment.includes('<div id="a">hi</div>'))
  check('片段：壳里也有 CSP', fragment.includes('Content-Security-Policy'))
}

// ── [3] iframe 沙箱 ─────────────────────────────────────────────────────────
console.log('[3] iframe 沙箱：空 sandbox（最严）')

{
  // 判据只看 sandbox 属性的值：注释里写「不给 allow-same-origin」是解释，不是配置。
  const sandbox = /sandbox="([^"]*)"/.exec(block)?.[1] ?? null
  check('sandbox 是空串（脚本/表单/弹窗/同源权全关）', sandbox === '', sandbox)
  check('没有 allow-scripts', !String(sandbox).includes('allow-scripts'))
  check('没有 allow-same-origin', !String(sandbox).includes('allow-same-origin'))
  check('没有 allow-popups / allow-top-navigation / allow-forms', !/allow-(popups|top-navigation|forms)/.test(String(sandbox)))
  check('文档走 Blob，不发请求', /createObjectURL\(new Blob/.test(flat(block)))
  check('Blob 用完回收', /revokeObjectURL/.test(flat(block)))
}

// ── [4] 壳 CSP 与降级 ───────────────────────────────────────────────────────
console.log('[4] 壳 CSP 只放开 blob:，超限与等待都有降级')

{
  check("壳 CSP 有 frame-src 'self' blob:", /"frame-src 'self' blob:"/.test(server))
  check('壳 CSP 的 script-src 仍是 self（没给主窗口开内联口子）', /"script-src 'self'"/.test(server))
  check('体积上限是 256 KB', /MAX_FRAGMENT_CHARS = 256 \* 1024/.test(flat(block)))
  check('超限铺源码 + 一句说明', block.includes('md-htmlviz-source') && block.includes("t('primitives.htmlViz.tooLarge'"))
  check('等待时铺源码', block.includes("t('primitives.htmlViz.pending')"))
  check('流式有停顿（不追着半截文档跑）', block.includes('SETTLE_MS'))
}

// ── [5] 本地化 ───────────────────────────────────────────────────────────────
console.log('[5] 本地化：七个键中英齐全')

{
  const KEYS = [
    'primitives.htmlViz.title',
    'primitives.htmlViz.staticHint',
    'primitives.htmlViz.pending',
    'primitives.htmlViz.showSource',
    'primitives.htmlViz.hideSource',
    'primitives.htmlViz.expand',
    'primitives.htmlViz.collapse',
    'primitives.htmlViz.tooLarge',
  ]
  for (const key of KEYS) {
    check(`字典里有 ${key}（中文非空）`, typeof zh[key] === 'string' && zh[key].trim() !== '')
    check(`字典里有 ${key}（英文非空）`, typeof en[key] === 'string' && en[key].trim() !== '')
  }
  const cjkInEn = KEYS.filter((key) => /[\u4e00-\u9fff]/.test(String(en[key] ?? '')))
  check('英文值里没有汉字', cjkInEn.length === 0, cjkInEn)

  const used = [...usedKeysOf(BLOCK)].filter((key) => key.startsWith('primitives.htmlViz'))
  check('视图用到的键正好是这八个（不多不少）', used.length === KEYS.length && KEYS.every((key) => used.includes(key)), used)

  const hits = linesWithChinese(BLOCK)
  check('html-block.tsx 里没有硬编码中文（注释除外）', hits.length === 0, hits.slice(0, 3).join(' / '))
}

const total = passed + failures
console.log('')
console.log(failures === 0 ? `全部通过（${String(total)} 项）` : `${String(failures)} 项失败 / ${String(total)} 项`)
process.exit(failures === 0 ? 0 : 1)
