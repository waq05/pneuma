/**
 * `html-viz` 围栏的探针（阶段 C：HTML 卡）。
 *
 * 这件事的安全面比前两条大：内容来自模型，要嵌进主窗口。所以探针的重点不是「画得好不好」，
 * 而是「关得严不严」——每一层都要钉住：
 *
 *   1. **只认专用围栏**：```html 仍然只是代码，别把任何 HTML 示例都跑起来；
 *   2. **两套子文档策略**：静态版 `script-src 'none'`；交互版把这一条换成 `'unsafe-inline'`
 *      并多加一条 `sandbox allow-scripts`（替 iframe 属性兜住「顶层打开」那种情形），
 *      其余一字不改；交互版还得与内核 `core/viz-store.ts` 的那份逐条相同（两处写法，一处口径）；
 *   3. **iframe 两模式**：交互走独立地址 + `sandbox="allow-scripts"`（不给同源权），
 *      上传不可用时退回 Blob + 空 sandbox（最严）；
 *   4. **路由**：`/api/viz` 存取、响应头写 `nosniff` / `no-store` / 子文档 CSP；
 *   5. **壳 CSP**：只放开 `frame-src 'self' blob:`（手机远控服同一份）；
 *   6. **本地化**：九个键中英齐全、视图里不多不少。
 *
 * 为什么上一版不许脚本：srcdoc / blob: / data: 都会继承父页面 CSP（`script-src 'self'`），
 * 内联脚本一律不执行。这一版改走独立地址，普通 HTTP 文档不继承父策略——已用真浏览器实测
 * （父页自己的内联脚本 BLOCKED，子文档脚本 EXECUTED、fetch 被 connect-src 挡住）。
 *
 * 路由的运行时行为在 `src/core/viz-route.spec.ts`（真 http + 真 fetch）；这里是源码钉，
 * 因为 `viz-route.ts` 有跨文件 import，Node 的类型擦除载不动它（`html-doc.ts` 零依赖才能直接载入）。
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
const REMOTE = 'src/packages/remote/routes.ts'
const VIZ_STORE = 'src/core/viz-store.ts'
const VIZ_ROUTE = 'src/core/viz-route.ts'
const PRIMITIVES_INDEX = 'src/packages/ui-primitives/ui/index.ts'
const ZH = 'src/packages/ui-primitives/locale/ui.zh.json'
const EN = 'src/packages/ui-primitives/locale/ui.en.json'

const zh = JSON.parse(read(ZH))
const en = JSON.parse(read(EN))
const markdown = read(MARKDOWN)
const block = read(BLOCK)
const server = read(SERVER)
const remote = read(REMOTE)
const vizStore = read(VIZ_STORE)
const vizRoute = read(VIZ_ROUTE)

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

/** CSP 拆成规则数组（去空、去 script-src）。 */
const rulesOf = (csp) =>
  csp
    .split(';')
    .map((rule) => rule.trim())
    .filter((rule) => rule !== '' && !rule.startsWith('script-src'))
    .sort()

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
  check(
    '平台出口转出了两件',
    /export \* from '\.\/html-block'/.test(read(PRIMITIVES_INDEX)) && /export \* from '\.\/html-doc'/.test(read(PRIMITIVES_INDEX)),
  )
}

// ── [2] 两套子文档 CSP（真代码） ─────────────────────────────────────────────
console.log('[2] 子文档 CSP：静态全关，交互只开内联脚本')

{
  const { buildDocument, HTML_VIZ_DOC_CSP, HTML_VIZ_SCRIPT_CSP } = await import(
    new URL(`../${DOC}`, import.meta.url).href
  )

  const staticRules = HTML_VIZ_DOC_CSP.split(';').map((rule) => rule.trim())
  const has = (rules, name, value) => rules.includes(`${name} ${value}`)
  check("静态：default-src 'none'", has(staticRules, 'default-src', "'none'"))
  check("静态：connect-src 'none'（发不出请求）", has(staticRules, 'connect-src', "'none'"))
  check("静态：frame-src 'none'（不能再嵌）", has(staticRules, 'frame-src', "'none'"))
  check("静态：form-action 'none'（不能提交）", has(staticRules, 'form-action', "'none'"))
  check("静态：base-uri 'none'", has(staticRules, 'base-uri', "'none'"))
  check("静态：script-src 'none'（脚本一行都不跑）", has(staticRules, 'script-src', "'none'"))
  check("静态：img-src 只放 data/blob", has(staticRules, 'img-src', 'data: blob:'))
  // 交互版比静态版多且只多一条：CSP 里的 sandbox（顶层打开也生效，iframe 属性管不到那种情形）。
  check(
    '交互版 = 静态版 + sandbox allow-scripts（顶层打开也是不透明源）',
    rulesOf(HTML_VIZ_SCRIPT_CSP).join('|') === [...rulesOf(HTML_VIZ_DOC_CSP), 'sandbox allow-scripts'].sort().join('|'),
    { script: rulesOf(HTML_VIZ_SCRIPT_CSP), static: rulesOf(HTML_VIZ_DOC_CSP) },
  )
  check(
    "交互：script-src 只放开 'unsafe-inline'（没给 'self'）",
    /(^|;)\s*script-src 'unsafe-inline'(\s*;|$)/.test(HTML_VIZ_SCRIPT_CSP),
    HTML_VIZ_SCRIPT_CSP,
  )
  check('交互：仍然连不了网（connect-src none）', HTML_VIZ_SCRIPT_CSP.includes("connect-src 'none'"))
  check('两版本都没有放开任何 https 源', !/https?:/i.test(HTML_VIZ_DOC_CSP) && !/https?:/i.test(HTML_VIZ_SCRIPT_CSP))

  const scripted = buildDocument('<div id="a">hi</div>', { scripts: true })
  check("scripts:true 包出来的是交互策略", scripted.includes("script-src 'unsafe-inline'") && !scripted.includes("script-src 'none'"))
  const plain = buildDocument('<div id="a">hi</div>')
  check("默认包出来的是静态策略", plain.includes("script-src 'none'"))

  const full = buildDocument('<!doctype html><html><head><title>x</title></head><body>hi</body></html>')
  check('完整文档：CSP 插在已有 head 里', full.indexOf('Content-Security-Policy') < full.indexOf('<title>x</title>'))
  check('完整文档：原有内容一字不动', full.includes('<body>hi</body>'))

  const withHtml = buildDocument('<html><body>hi</body></html>')
  check('只有 html：补一个带 CSP 的 head', withHtml.includes('<head><meta http-equiv="Content-Security-Policy"'))

  const fragment = buildDocument('<div id="a">hi</div>')
  check('片段：套最小壳', fragment.startsWith('<!doctype html>') && fragment.includes('<div id="a">hi</div>'))
  check('片段：壳里也有 CSP', fragment.includes('Content-Security-Policy'))
}

// ── [3] 内核与界面两份策略是同一张单子 ───────────────────────────────────────
console.log('[3] 跨包一致：core/viz-store.ts 与 html-doc.ts 的策略逐条相同')

{
  const { HTML_VIZ_SCRIPT_CSP } = await import(new URL(`../${DOC}`, import.meta.url).href)
  const coreBlock = /export const VIZ_DOCUMENT_CSP = \[([\s\S]*?)\]\.join/.exec(vizStore)?.[1] ?? ''
  const coreRules = [...coreBlock.matchAll(/"([^"]+)"/g)]
    .map((hit) => hit[1].trim())
    .filter((rule) => !rule.startsWith('script-src'))
    .sort()
  check('core 里提取到了策略规则', coreRules.length >= 8, coreRules)
  check('内核策略与交互版界面的策略逐条相同', coreRules.join('|') === rulesOf(HTML_VIZ_SCRIPT_CSP).join('|'), {
    core: coreRules,
    ui: rulesOf(HTML_VIZ_SCRIPT_CSP),
  })
  check('路由取文档时用的是内核那份策略', vizRoute.includes("'content-security-policy': VIZ_DOCUMENT_CSP"))
}

// ── [4] iframe 两模式 ────────────────────────────────────────────────────────
console.log('[4] iframe：交互允许脚本但不要同源权，兜底仍是最严沙箱')

{
  const flatBlock = flat(block)
  // 判据只看代码：注释里写「不给 allow-same-origin」是解释，不是配置。
  const codeOnly = block.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
  check("sandbox 按模式切换（frame.live ? 'allow-scripts' : ''）", flatBlock.includes("sandbox={frame.live ? 'allow-scripts' : ''}"))
  check('没有 allow-same-origin', !codeOnly.includes('allow-same-origin'))
  check('没有 allow-popups / allow-top-navigation / allow-forms', !/allow-(popups|top-navigation|forms)/.test(codeOnly))
  check('交互文档 POST 到 /api/viz', flatBlock.includes("VIZ_ENDPOINT = '/api/viz'"))
  check('上传失败不抛，返回 null 走兜底', /async function uploadDocument[\s\S]*?catch \{[\s\S]*?return null/.test(flatBlock))
  check('兜底仍走 Blob', /createObjectURL\(new Blob/.test(flatBlock))
  check('Blob 用完回收', /revokeObjectURL/.test(flatBlock))
}

// ── [5] 路由与两台服务器 ─────────────────────────────────────────────────────
console.log('[5] 路由：/api/viz 存取，两台服务器各接一层')

{
  check("路由前缀是 /api/viz", /export const VIZ_PATH = '\/api\/viz'/.test(vizRoute))
  check('POST 读 JSON 外壳并回 {ok, url}', vizRoute.includes('url: `${VIZ_PATH}/${token}`'))
  check('取回时写子文档 CSP 与 nosniff', vizRoute.includes("'content-security-policy': VIZ_DOCUMENT_CSP") && vizRoute.includes("'x-content-type-options': 'nosniff'"))
  check('取回时禁缓存、禁 Referer', vizRoute.includes("'cache-control': 'no-store'") && vizRoute.includes("'referrer-policy': 'no-referrer'"))
  check('本机服务挂了这条路由', server.includes('createVizRoute(createVizStore())') && server.includes('viz.matches(url.pathname)'))
  check('手机服务挂了同一条', remote.includes('createVizRoute(createVizStore())') && remote.includes('viz.matches(url.pathname)'))
  // 顺序断言：viz 必须排在凭据闸之后。上移一行就变成匿名可写，光测「路由存在」看不出来。
  const cookieGate = server.indexOf('if (!verifyUiCookie(')
  const serverViz = server.indexOf('viz.matches(url.pathname)')
  check('本机：viz 路由在 Cookie 闸之后', cookieGate >= 0 && cookieGate < serverViz, { cookieGate, serverViz })
  const deviceGate = remote.indexOf('if (!shell.authenticated(req))')
  const remoteViz = remote.indexOf('viz.matches(url.pathname)')
  check('手机：viz 路由在设备凭据闸之后', deviceGate >= 0 && deviceGate < remoteViz, { deviceGate, remoteViz })
  check("壳 CSP 有 frame-src 'self' blob:", /"frame-src 'self' blob:"/.test(server))
  check('壳 CSP 的 script-src 仍是 self（没给主窗口开内联口子）', /"script-src 'self'"/.test(server))
}

// ── [6] 降级与体积 ───────────────────────────────────────────────────────────
console.log('[6] 降级：超限铺源码，等待有提示')

{
  check('体积上限是 256 KB（按 UTF-8 字节算）', /MAX_FRAGMENT_BYTES = 256 \* 1024/.test(flat(block)))
  check('字节口径用 TextEncoder 而不是 code.length', flat(block).includes('new TextEncoder().encode(text).length'))
  check('超限铺源码 + 一句说明', block.includes('md-htmlviz-source') && block.includes("t('primitives.htmlViz.tooLarge'"))
  check('等待时铺源码', block.includes("t('primitives.htmlViz.pending')"))
  check('流式有停顿（不追着半截文档跑）', block.includes('SETTLE_MS'))
}

// ── [7] 本地化 ───────────────────────────────────────────────────────────────
console.log('[7] 本地化：九个键中英齐全')

{
  const KEYS = [
    'primitives.htmlViz.title',
    'primitives.htmlViz.staticHint',
    'primitives.htmlViz.liveHint',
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
  check('视图用到的键正好是这九个（不多不少）', used.length === KEYS.length && KEYS.every((key) => used.includes(key)), used)

  const hits = linesWithChinese(BLOCK)
  check('html-block.tsx 里没有硬编码中文（注释除外）', hits.length === 0, hits.slice(0, 3).join(' / '))
}

const total = passed + failures
console.log('')
console.log(failures === 0 ? `全部通过（${String(total)} 项）` : `${String(failures)} 项失败 / ${String(total)} 项`)
process.exit(failures === 0 ? 0 : 1)
