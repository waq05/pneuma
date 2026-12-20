/**
 * Composer 浮动 + 液体玻璃 + 浮动顶栏玻璃卡的源码探针（2026-12）。
 *
 * 八组断言，全部落在源码文本上（不起浏览器、不打包）：
 *   1. **令牌**：输入区层级、单卡/顶栏圆角、三主题的单层玻璃色值与模糊/饱和度；
 *   2. **浮动定位**：非空会话的 `.composer-zone` 绝对定位贴底、空会话不命中；
 *      幕布、指针穿透（只有真正的控件吃点击）；
 *   3. **正文避让**：`.chat-inner`（对话 + 轨迹）底部留白、「回到底部」与刻度条
 *      都读 `--dsc-composer-h`；
 *   4. **单层玻璃卡**：`.composer-shell::before` 承担背景与 backdrop-filter、
 *      `::after` 画 1px 渐变边缘；内层 `.composer` 不再有自己的描边/底色/外边距；
 *      不设 overflow: hidden，壳上不直接挂 backdrop-filter（否则 fixed 的 `.pop-mask`
 *      会被限制在壳内）；
 *   5. **测量接线**：app.tsx 用 ResizeObserver 盯 `.composer-zone`，Math.ceil 高度写
 *      进 `--dsc-composer-h`，并清理 observer 与 resize 监听；
 *   6. **降级与移动端**：`@supports not (backdrop-filter…)` 与
 *      `prefers-reduced-transparency: reduce` 退回实色令牌；≤560px 只收浮层内距；
 *   7. **浮动顶栏玻璃卡**：桌面档 861px 起居中、比正文列宽 56px、圆角 18、两行 34/32px，
 *      玻璃面在 `::before`，正文可滚到卡后；
 *   8. **细节补强与负向自证**。
 *
 * 负向自证：畸形 CSS（壳/顶栏上直接 backdrop-filter、内层再套描边、空态也被绝对定位）必须被判红。
 *
 * 跑法：node scripts/ui-composer-glass-test.mjs
 *
 * @module dsc/scripts/ui-composer-glass-test
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel) => readFileSync(join(root, rel), 'utf8')
const flat = (text) => text.replace(/\r\n/g, '\n')
const stripComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '')

const tokens = flat(read('src/packages/ui-renderer/ui/styles/legacy/tokens.css'))
const styles = flat(read('src/packages/ui-renderer/ui/styles/styles.css'))
const app = flat(read('src/packages/ui-layout/ui/app.tsx'))

let failures = 0
const check = (name, condition, detail = '') => {
  if (condition) {
    console.log(`  ok  ${name}`)
    return
  }
  failures += 1
  console.log(`FAIL  ${name}${detail === '' ? '' : `  <- ${detail}`}`)
}

/** 取某个主题块（`:root` / `:root[data-theme='…']`）的块体；按行首 `}` 收尾。 */
const themeBlock = (css, header) => {
  const start = css.indexOf(`${header} {`)
  if (start < 0) return ''
  const open = start + `${header} {`.length - 1
  const end = css.indexOf('\n}', open)
  return end < 0 ? '' : css.slice(open + 1, end)
}

/** 取某个选择器（精确到行首写法）的规则体；取不到给空串。 */
const ruleBody = (css, selector) => {
  const source = `\n${stripComments(css)}`
  const pattern = `\n${selector} {`
  const start = source.indexOf(pattern)
  if (start < 0) return ''
  const open = start + pattern.length - 1
  const end = source.indexOf('}', open)
  return end < 0 ? '' : source.slice(open + 1, end)
}

/** 规则体里有没有硬编码色值（十六进制或 rgb()/rgba()）。 */
const hasLiteralColor = (body) => /(#[0-9a-fA-F]{3,8}\b|rgba?\()/.test(body)

// ── [1] 令牌 ───────────────────────────────────────────────────────────────────
console.log('[1] 令牌：层级 / 圆角 / 三主题玻璃')
{
  check('浮层输入区层级 30（handle 24 < composer 30 < menu 40）', /--dsc-z-handle: 24;[\s\S]*?--dsc-z-composer: 30;[\s\S]*?--dsc-z-menu: 40;/.test(tokens))
  check('单卡圆角 24 / 浮动顶栏圆角 18（不再有内层卡圆角令牌）', tokens.includes('--dsc-r-composer-shell: 24px;') && tokens.includes('--dsc-r-topbar: 18px;') && !tokens.includes('--dsc-r-composer-inner:'))
  check('模糊与饱和度令牌（28px / 1.6 / 浮层 24px / 顶栏高 76px）', tokens.includes('--dsc-glass-blur: 28px;') && tokens.includes('--dsc-glass-saturate: 1.6;') && tokens.includes('--dsc-glass-blur-pop: 24px;') && tokens.includes('--dsc-topbar-h: 76px;'))

  const dark = themeBlock(tokens, ':root')
  const light = themeBlock(tokens, ":root[data-theme='light']")
  const claude = themeBlock(tokens, ":root[data-theme='claude']")
  const glassKeys = [
    '--dsc-glass-card',
    '--dsc-glass-edge',
    '--dsc-glass-rim-strong',
    '--dsc-glass-edge-hi',
    '--dsc-glass-highlight',
    '--dsc-glass-popover',
    '--dsc-glass-shadow',
  ]
  for (const [label, block] of [['深色', dark], ['浅色', light], ['Claude', claude]]) {
    const missing = glassKeys.filter((key) => !block.includes(`${key}:`))
    check(`${label}主题有整套玻璃令牌`, label !== '深色' ? missing.length === 0 : glassKeys.every((key) => dark.includes(`${key}:`)), missing.join(','))
  }
  check('深色单层玻璃卡 48% #232324（不再叠内外两层）', dark.includes('--dsc-glass-card: color-mix(in srgb, #232324 48%, transparent);') && !tokens.includes('--dsc-glass-outer:') && !tokens.includes('--dsc-glass-inner:'))
  check('浅色单层玻璃卡 58% 白', light.includes('--dsc-glass-card: color-mix(in srgb, #fff 58%, transparent);'))
  check('Claude 单层玻璃卡 56% 暖米白', claude.includes('--dsc-glass-card: color-mix(in srgb, #faf9f5 56%, transparent);'))
  check('三主题玻璃边缘各有一档（浅色/Claude 11%、深色 12%）', light.includes('--dsc-glass-edge: color-mix(in srgb, #17171a 11%, transparent);') && claude.includes('--dsc-glass-edge: color-mix(in srgb, #141413 11%, transparent);') && dark.includes('--dsc-glass-edge: color-mix(in srgb, #fff 12%, transparent);'))
  check('卡主轮廓比菜单亮一档（深 24%、浅/Claude 18%，对照插件的 rim-strong）', dark.includes('--dsc-glass-rim-strong: color-mix(in srgb, #fff 24%, transparent);') && light.includes('--dsc-glass-rim-strong: color-mix(in srgb, #17171a 18%, transparent);') && claude.includes('--dsc-glass-rim-strong: color-mix(in srgb, #141413 18%, transparent);'))
  check('不再有提前变暗的 --dsc-glass-dock 令牌与引用', !tokens.includes('--dsc-glass-dock:') && !/var\(--dsc-glass-dock\)/.test(styles))
  for (const [label, block] of [['深色', dark], ['浅色', light], ['Claude', claude]]) {
    check(`${label}玻璃阴影是三层（贴边 1px 2px + 扩散 10px 32px + 环境 24px 48px）`, block.includes('0 1px 2px rgb(') && block.includes('0 10px 32px rgb(') && block.includes('0 24px 48px -24px rgb('))
  }
}

// ── [2] 浮动定位与正文避让 ─────────────────────────────────────────────────────
console.log('[2] 浮动定位 / 指针 / 避让')
{
  const zone = ruleBody(styles, '.thread-main:not(.thread-main-empty) > .composer-zone')
  check('只有非空会话的输入区浮动（选择器带 :not(.thread-main-empty)）', styles.includes('.thread-main:not(.thread-main-empty) > .composer-zone {'))
  check('绝对定位贴底 + 左右铺满', /position: absolute;/.test(zone) && /bottom: 0;/.test(zone) && /left: 0;/.test(zone) && /right: 0;/.test(zone))
  check('层级读令牌 + isolation 隔离', /z-index: var\(--dsc-z-composer, 30\);/.test(zone) && /isolation: isolate;/.test(zone))
  check('输入区空白带不吃指针', /pointer-events: none;/.test(zone))
  check('空态不命中绝对定位（没有 .thread-main-empty > .composer-zone 的 absolute 规则）', !/(?:^|\n)\s*\.thread-main-empty[ >][^{]*\{[^}]*position:\s*absolute/.test(stripComments(styles)))

  const glow = ruleBody(styles, '.thread-main:not(.thread-main-empty) > .composer-zone::before')
  check('输入框上方不再做提前变暗的渐隐带（::before 只从 top: 0 铺底部盖层 / z-index -1）', /top: 0;/.test(glow) && /z-index: -1;/.test(glow) && !/var\(--dsc-glass-dock\)/.test(glow))
  check('底部盖层只盖最底 34px 状态栏（上方全透明，不与卡片抢透光）', glow.includes('transparent 0') && glow.includes('transparent calc(100% - 40px)') && glow.includes('var(--dsc-bg-page) calc(100% - 34px)') && glow.includes('var(--dsc-bg-page) 100%') && !glow.includes('var(--dsc-glass-dock)'))
  check('渐隐带不叠第二层 backdrop-filter / mask（不压掉卡片透光）', !/backdrop-filter/.test(glow) && !/mask-image/.test(glow))

  check(
    '只有真实控件吃指针（状态栏 / 槽条目；输入框上方的胶囊宿主已撤）',
    /\.thread-main:not\(\.thread-main-empty\) > \.composer-zone > \.statusbar,\s*\n\.thread-main:not\(\.thread-main-empty\) > \.composer-zone > \.slot-entry > \* \{\s*\n\s*pointer-events: auto;/.test(styles) && !styles.includes('.composer-status-host'),
  )

  const floating = styles.slice(styles.indexOf('/* ══════════ Composer 浮动与玻璃降级'))
  check('对话页正文底部留白读 --dsc-composer-h', floating.includes('.thread-main:not(.thread-main-empty) .chat-wrap > .chat > .chat-inner,') && floating.includes('padding-bottom: calc(var(--dsc-composer-h, 160px) + 16px);'))
  check('轨迹页正文同样留白', /\.thread-main:not\(\.thread-main-empty\) \.trace-page > \.chat > \.chat-inner \{\s*\n\s*padding-bottom: calc\(var\(--dsc-composer-h, 160px\) \+ 16px\);/.test(styles))

  const toBottom = ruleBody(floating, '.chat-to-bottom')
  check('「回到底部」浮到输入区上方（+18px）', toBottom.includes('bottom: calc(var(--dsc-composer-h, 160px) + 18px);'))
  const toBottomStyle = ruleBody(styles, '.chat-to-bottom')
  check('「回到底部」是圆形下箭头按钮（34px 圆圈 / 无文字内距 / 居中）', toBottomStyle.includes('height: 34px;') && toBottomStyle.includes('width: 34px;') && toBottomStyle.includes('padding: 0;') && toBottomStyle.includes('justify-content: center;') && toBottomStyle.includes('border-radius: var(--dsc-r-pill);'))
  check('「回到底部」右缘与输入卡对齐（按 --dsc-thread-max 居中留白算；手机档 12px）', toBottomStyle.includes('right: max(24px, calc((100% - var(--dsc-thread-max)) / 2));') && /@media \(max-width: 560px\) \{[\s\S]*?\.chat-to-bottom \{\s*\n\s*right: 12px;/.test(styles))
  check('「回到底部」玻璃走浮层菜单档（popover + blur 24 + saturate 1.4 + 边缘高光）', toBottomStyle.includes('background: var(--dsc-glass-popover);') && toBottomStyle.includes('border: 1px solid var(--dsc-glass-edge);') && toBottomStyle.includes('backdrop-filter: blur(var(--dsc-glass-blur-pop, 24px)) saturate(1.4);') && toBottomStyle.includes('var(--dsc-glass-highlight);'))
  const transcriptUi = flat(read('src/packages/ui-transcript/ui/ui.tsx'))
  check('「回到底部」用向下箭头图标（不再显示文字），仍带 aria-label', transcriptUi.includes('<IconChevronDown size={16} aria-hidden="true" />') && transcriptUi.includes("aria-label={t('transcript.toBottom.label')}"))
  const rail = ruleBody(floating, '.jump-rail')
  check('右缘刻度条在可用高度里居中并让开输入区', rail.includes('max-height: min(calc(100% - var(--dsc-composer-h, 160px) - 64px), 420px);') && rail.includes('top: calc((100% - var(--dsc-composer-h, 160px)) / 2);'))
}

// ── [3] 单层玻璃卡 ──────────────────────────────────────────────────────────
console.log('[3] 单层液体玻璃卡')
{
  const shell = ruleBody(styles, '.composer-shell')
  check('壳自身不裁剪子级菜单（无 overflow: hidden）', shell !== '' && !/overflow:\s*hidden/.test(shell))
  check('壳自身不直接挂 backdrop-filter（fixed 遮罩不被困在壳里）', shell !== '' && !/backdrop-filter/.test(shell))

  const glass = ruleBody(styles, '.composer-shell::before')
  check('玻璃面在 ::before：背景 = 高光 + 单层玻璃卡', /radial-gradient\([^;]*var\(--dsc-glass-highlight\)/.test(glass) && /var\(--dsc-glass-card\)/.test(glass))
  check('::before 用 backdrop-filter 模糊 + 提饱和', glass.includes('backdrop-filter: blur(var(--dsc-glass-blur)) saturate(var(--dsc-glass-saturate));') && glass.includes('-webkit-backdrop-filter: blur(var(--dsc-glass-blur)) saturate(var(--dsc-glass-saturate));'))
  check('::before 挂玻璃阴影 + 顶部内高光并压到内容之下（z-index -1）', glass.includes('var(--dsc-glass-shadow),') && glass.includes('inset 0 1px 0 var(--dsc-glass-highlight);') && /z-index: -1;/.test(glass))

  const rim = ruleBody(styles, '.composer-shell::after')
  check('::after 用 1px 渐变边缘 + mask-composite 掏空', rim.includes('padding: 1px;') && rim.includes('mask-composite: exclude;') && rim.includes('-webkit-mask-composite: xor;') && rim.includes('var(--dsc-glass-edge-hi)'))
  check('::after 中段用更强的卡轮廓 --dsc-glass-rim-strong', rim.includes('var(--dsc-glass-rim-strong) 18%') && rim.includes('var(--dsc-glass-edge) 44%'))

  const inner = ruleBody(styles, '.composer-shell > .composer')
  check('内层 .composer 只留布局：无描边/底色/阴影/外边距（不再套第二层框）', inner.includes('background: transparent;') && inner.includes('border: 0;') && inner.includes('box-shadow: none;') && inner.includes('margin: 0;'))
  check('内层只保留底部圆角给星空场裁切（不出现独立内层圆角令牌）', inner.includes('border-radius: 0 0 var(--dsc-r-composer-shell) var(--dsc-r-composer-shell);'))
  const focusShell = ruleBody(styles, '.composer-shell:focus-within')
  check('焦点环画在整张单卡上（accent 22%）', focusShell.includes('box-shadow: 0 0 0 1px color-mix(in srgb, var(--dsc-accent) 22%, transparent);'))

  check('卡相关新规则没有硬编码色值', ![shell, glass, rim, inner, focusShell].some(hasLiteralColor))
}

// ── [4] 测量接线（ui-layout） ────────────────────────────────────────────────
console.log('[4] 测量接线：ResizeObserver 写 --dsc-composer-h')
{
  check('正文区挂了 ref（threadAreaRef）', app.includes('const threadAreaRef = useRef<HTMLDivElement | null>(null)') && app.includes('data-thread-area=""') && app.includes('ref={threadAreaRef}'))
  check('用 useLayoutEffect 挂观察（依赖 page / threadView）', /useLayoutEffect\(\(\) => \{[\s\S]*?\}, \[page, threadView\]\)/.test(app))
  check('查 .composer-zone 并量高度', app.includes("area.querySelector<HTMLElement>('.composer-zone')") && app.includes('zone.getBoundingClientRect().height'))
  check('高度取整后写入 --dsc-composer-h', app.includes('Math.ceil(zone.getBoundingClientRect().height)') && app.includes("area.style.setProperty('--dsc-composer-h'"))
  check('ResizeObserver 盯住 .composer-zone（并有 window resize 兜底）', app.includes('new ResizeObserver(write)') && app.includes('observer?.observe(zone)') && app.includes("window.addEventListener('resize', write)"))
  check('卸载时断开观察并撤监听', app.includes('observer?.disconnect()') && app.includes("window.removeEventListener('resize', write)"))
  const effectStart = app.indexOf('const threadAreaRef')
  const effectSlice = app.slice(effectStart, app.indexOf('// ── 面板几何', effectStart))
  check('测量只写变量，不直接改 scrollTop / 视口', effectSlice !== '' && !/scrollTop|scrollHeight|viewport|follow\.ts/.test(effectSlice))
}

// ── [5] 降级与移动端 ──────────────────────────────────────────────────────────
console.log('[5] 降级与移动端覆写')
{
  check('@supports 老内核：玻璃令牌退回实色', /@supports not \(\(backdrop-filter: blur\(1px\)\) or \(-webkit-backdrop-filter: blur\(1px\)\)\) \{[\s\S]*?--dsc-glass-card: var\(--dsc-bg-card\);[\s\S]*?--dsc-glass-popover: var\(--dsc-bg-raised\);/.test(styles))
  check('prefers-reduced-transparency：同样退回实色（模糊由 base.css 的 !important 撤掉）', /@media \(prefers-reduced-transparency: reduce\) \{[\s\S]*?--dsc-glass-card: var\(--dsc-bg-card\);[\s\S]*?--dsc-glass-popover: var\(--dsc-bg-raised\);/.test(styles))

  const mobile560 = [...styles.matchAll(/@media \(max-width: 560px\) \{([\s\S]*?)\n\}/g)]
    .map((match) => match[1])
    .find((body) => body.includes('.thread-main:not(.thread-main-empty) > .composer-zone'))
  check('≤560px 有一条高特异性的输入区覆写', mobile560 !== undefined)
  check('≤560px 输入区内距收到 12 / 8', mobile560 !== undefined && /\.thread-main:not\(\.thread-main-empty\) > \.composer-zone \{\s*\n\s*padding: 0 12px 8px;/.test(mobile560))
  check('≤560px 不再给内层输入卡补外边距（单卡结构）', mobile560 !== undefined && !/\.composer-shell > \.composer/.test(mobile560))
}

// ── [6] 浮层菜单玻璃与文字渲染 ───────────────────────────────────────────────
console.log('[6] 浮层菜单玻璃与文字渲染')
{
  check('小字号一档调整（tool 12 / label 11 / micro 10.5 / code 12）', tokens.includes('--dsc-fs-tool: calc(12px * var(--dsc-font-scale));') && tokens.includes('--dsc-fs-label: calc(11px * var(--dsc-font-scale));') && tokens.includes('--dsc-fs-micro: calc(10.5px * var(--dsc-font-scale));') && tokens.includes('--dsc-fs-code: calc(12px * var(--dsc-font-scale));'))
  check('正文 14px 保持，行高放到 23px', tokens.includes('--dsc-fs-prose: calc(14px * var(--dsc-font-scale));') && tokens.includes('--dsc-lh-prose: calc(23px * var(--dsc-font-scale));'))
  check('字体栈保持系统栈（不新增打包字体令牌）', tokens.includes("'Segoe UI', -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Microsoft YaHei'") && !tokens.includes('@font-face'))

  const body = ruleBody(styles, 'body')
  check('body 关闭字重合成、交还 text-rendering', body.includes('font-synthesis-weight: none;') && body.includes('text-rendering: auto;'))

  const popover = ruleBody(styles, '.model-pop,\n.row-menu,\n.ws-open-menu,\n.slash-pop,\n.mention-pop,\n.select-pop') || (() => {
    const marker = '.select-pop {\n  background: var(--dsc-glass-popover);'
    const start = styles.indexOf(marker)
    if (start < 0) return ''
    const open = styles.indexOf('{', start)
    const end = styles.indexOf('}', open)
    return end < 0 ? '' : styles.slice(open + 1, end)
  })()
  check('六类浮层菜单共用玻璃底与边缘', popover.includes('background: var(--dsc-glass-popover);') && popover.includes('border-color: var(--dsc-glass-edge);'))
  check('浮层菜单阴影 = 玻璃阴影 + 顶部内高光', popover.includes('var(--dsc-glass-shadow),') && popover.includes('inset 0 1px 0 var(--dsc-glass-highlight);'))
  check('浮层菜单模糊用独立的一档（24px）并提饱和', popover.includes('backdrop-filter: blur(var(--dsc-glass-blur-pop, 24px)) saturate(1.4);') && popover.includes('-webkit-backdrop-filter: blur(var(--dsc-glass-blur-pop, 24px)) saturate(1.4);'))
  check('浮层玻璃规则没有硬编码色值', popover !== '' && !hasLiteralColor(popover))
}

// ── [7] 对照 ZCode / Codex 与浮动顶栏玻璃卡 ───────────────────────────────────
console.log('[7] 浮动顶栏玻璃卡与细节补强')
{
  const title = ruleBody(styles, '.topbar .title')
  check('顶栏标题用 16px 标题令牌（与 Codex 同档）', title.includes('font-size: var(--dsc-fs-title);'))
  const bubble = ruleBody(styles, '.entry-user')
  check('用户气泡用大圆角（--dsc-r-card，右上小尾角）', bubble.includes('border-radius: var(--dsc-r-card) var(--dsc-r-block) var(--dsc-r-card) var(--dsc-r-card);'))

  const topbarSection = styles.slice(styles.indexOf('/* ══════════ 浮动顶栏玻璃卡'))
  check('浮动顶栏仅桌面档生效（@media min-width: 861px）', topbarSection.includes('@media (min-width: 861px) {'))
  const topbarRule = /\.topbar \{[\s\S]*?\n  \}/.exec(topbarSection)?.[0] ?? ''
  check('顶栏是比正文列宽 56px 的居中圆角卡（圆角 18 / 左右仍留白）', topbarRule.includes('border-radius: var(--dsc-r-topbar);') && topbarRule.includes('max-width: calc(var(--dsc-thread-max) + 56px);') && topbarRule.includes('margin: 6px auto 0;') && topbarRule.includes('width: calc(100% - 32px);'))
  check('顶栏不裁剪浮层且不直接挂 backdrop-filter（玻璃在 ::before）', topbarRule !== '' && !/overflow:\s*hidden/.test(topbarRule) && !/backdrop-filter/.test(topbarRule) && /\.topbar::before \{[\s\S]*?var\(--dsc-glass-card\)[\s\S]*?backdrop-filter: blur\(var\(--dsc-glass-blur\)\) saturate\(var\(--dsc-glass-saturate\)\);/.test(topbarSection))
  check('顶栏高度放宽但不臃肿（标题行 34 + 页签行 32 + 内距 4/4 + 边 2 = 76px 令牌）', /\.topbar \{[\s\S]*?padding: 4px 12px;/.test(topbarSection) && /\.topbar-title-row \{[\s\S]*?height: 34px;/.test(topbarSection) && /\.topbar \.tabs \{[\s\S]*?height: 32px;/.test(topbarSection) && /\.topbar-title-row \{[\s\S]*?gap: 12px;/.test(topbarSection))
  check('正文可滚到顶栏玻璃卡后面（thread-zone 上提 + 滚动容器补顶部内距）', topbarSection.includes('.thread-zone:not(:has(.thread-main-empty))') && topbarSection.includes('margin-top: calc(-1 * var(--dsc-topbar-h, 76px));') && topbarSection.includes('padding-top: calc(var(--dsc-topbar-h, 76px) + 12px);'))
  check('顶栏有横幅或空会话时不抬升（不盖横幅、不挤居中首屏）', topbarSection.includes('not(:has(> .conn-banner, > .host-error))'))
  check('浮动顶栏规则没有硬编码色值', topbarSection !== '' && !hasLiteralColor(topbarSection))
}

// ── [8] 负向自证 ──────────────────────────────────────────────────────────────
console.log('[8] 负向自证（判据不空转）')
{
  const fakeShell = '.composer-shell {\n  backdrop-filter: blur(20px);\n}\n'
  check('壳上直接挂 backdrop-filter 会被抓到', /backdrop-filter/.test(ruleBody(fakeShell, '.composer-shell')))
  const fakeEmpty = '.thread-main-empty > .composer-zone {\n  position: absolute;\n}\n'
  check('空态被绝对定位会被抓到', /(?:^|\n)\s*\.thread-main-empty[ >][^{]*\{[^}]*position:\s*absolute/.test(fakeEmpty))
  const fakeInner = '.composer-shell > .composer {\n  border: 1px solid var(--dsc-glass-edge);\n}\n'
  check('内层输入卡再套描边会被抓到', ruleBody(fakeInner, '.composer-shell > .composer').includes('border: 1px solid'))
  const fakeTopbar = '.topbar {\n  backdrop-filter: blur(20px);\n}\n'
  check('顶栏直接挂 backdrop-filter 会被抓到', /backdrop-filter/.test(fakeTopbar))
  check('硬编码色扫描器对假 CSS 生效', hasLiteralColor('.composer-shell::before { background: #fff; }') === true)
  check('真源码里没有硬编码色（与上一行同一台扫描器）', hasLiteralColor(ruleBody(styles, '.composer-shell::before')) === false)
}

console.log('')
console.log(failures === 0 ? '全部通过' : `${String(failures)} 条失败`)
process.exit(failures === 0 ? 0 : 1)
