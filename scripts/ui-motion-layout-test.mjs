/**
 * 布局 B + 动效体系的源码不变量（2026-12）。
 *
 * 纯 Node，不需要 Electron：钉住这一轮改动的结构面，实机几何由 Electron 探针另验。
 *   1. 动效令牌唯一真源在 tokens.css；styles.css 不再重复覆盖。
 *   2. 布局 B 的面板容器 / 面板外框 / 状态胶囊宿主 / 264 侧栏默认宽都在。
 *   3. 设置开关契约（ui.motion）从 contract 一路通到 prefs / appearance / settings UI / TUI。
 *   4. 新动效各自的落点：底卡过渡、流式显现、工具栏滚动、读数翻牌、effort 点火、品牌序列、星光。
 *   5. reduced-motion 有两层：系统媒体查询（base.css）+ 应用内总开关（data-motion）。
 *   6. TUI 动效走共享节拍器、非 TTY 不动（golden 稳定、管道不空转）。
 *
 * 运行：node scripts/ui-motion-layout-test.mjs
 *
 * @module dsc/scripts/ui-motion-layout-test
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const read = (rel) => readFileSync(`${root}${rel}`, 'utf8')

let passed = 0
let failed = 0
const check = (name, ok, detail = '') => {
  if (ok) {
    passed += 1
    console.log(`  ok  ${name}`)
    return
  }
  failed += 1
  console.log(`FAIL  ${name}${detail === '' ? '' : `  <- ${detail}`}`)
}

const tokens = read('src/packages/ui-renderer/ui/styles/legacy/tokens.css')
const styles = read('src/packages/ui-renderer/ui/styles/styles.css')
const base = read('src/packages/ui-renderer/ui/styles/legacy/base.css')
const layoutApp = read('src/packages/ui-layout/ui/app.tsx')
const layoutUi = read('src/packages/ui-layout/ui/ui.tsx')
const dock = read('src/packages/ui-dockkit/ui/dock.tsx')
const statusUi = read('src/packages/ui-status/ui/ui.tsx')
const contract = read('src/contract/session.ts')
const prefs = read('src/core/prefs.ts')
const appearance = read('src/packages/ui-runtime/ui/appearance.ts')
const settingsUi = read('src/packages/ui-settings/ui/appearance.tsx')
const settingsHost = read('src/packages/settings/index.ts')
const motionPrim = read('src/packages/ui-primitives/ui/motion.tsx')
const markdown = read('src/packages/ui-primitives/ui/markdown.tsx')
const brand = read('src/packages/ui-primitives/ui/brand-intro.tsx')
const starfield = read('src/packages/ui-composer/ui/starfield.tsx')
const promptUi = read('src/packages/ui-prompt/ui/ui.tsx')
const composerNotice = read('src/packages/ui-composer/ui/notice-strip.tsx')
const tuiMotion = read('src/packages/tui/app/motion.tsx')
const tuiHome = read('src/packages/tui/app/Home.tsx')
const tuiComposer = read('src/packages/tui/app/Composer.tsx')
const tuiChat = read('src/packages/tui/app/ChatView.tsx')
const tuiActivity = read('src/packages/tui/app/ActivityLine.tsx')
const tuiApp = read('src/packages/tui/app/App.tsx')

console.log('\n[1] 动效令牌唯一真源')
{
  check('tokens.css 有完整时长阶梯（fast/dur/slow/enter/exit）',
    ['--dsc-dur-fast: 120ms', '--dsc-dur: 140ms', '--dsc-dur-slow: 200ms', '--dsc-dur-enter: 260ms', '--dsc-dur-exit: 180ms']
      .every((item) => tokens.includes(item)))
  check('styles.css 不再重复覆盖 --dsc-dur-slow（单一真源）', !styles.includes('--dsc-dur-slow:'))
  check('两条新缓动在 tokens.css（standard / enter）',
    tokens.includes('--dsc-ease-standard: cubic-bezier(0.4, 0, 0.2, 1)') && tokens.includes('--dsc-ease-enter: cubic-bezier(0.23, 1, 0.32, 1)'))
  check('应用内总开关有兜底：data-motion=reduced 把动画/过渡压到瞬时',
    styles.includes(":root[data-motion='reduced'] *") && styles.includes('transition-duration: 0.01ms !important'))
  check('系统减少动态效果仍由 base.css 兜底', base.includes('@media (prefers-reduced-motion: reduce)'))
}

console.log('\n[2] 布局 B：独立面板 + 264 侧栏 + 状态胶囊回顶栏右下角')
{
  check('app.tsx 有 .workspace-panels 包裹主区与 dock', layoutApp.includes('className="workspace-panels"') && layoutApp.includes("data-workspace-frame=\"conversation\""))
  check('dock.tsx 有独立面板框 .dock-frame', dock.includes('className="dock-frame"') && dock.includes('data-workspace-frame="dock"'))
  check('styles.css 定义面板几何令牌与工作区面板规则',
    styles.includes('--dsc-panel-gap: 4px') && styles.includes('--dsc-panel-radius: 12px') && styles.includes('.workspace-panels {'))
  check('窄屏（≤860）退回无框通栏（面板外框全撤）',
    /@media \(max-width: 860px\) \{[\s\S]*?\.workspace-panels \{[\s\S]*?padding: 0;/.test(styles))
  check('侧栏默认宽 264（tokens / panels fallback 同源）',
    tokens.includes('--dsc-sidebar-w: 264px') && read('src/packages/ui-primitives/ui/panels.ts').includes("readRootPx('--dsc-sidebar-w', 264)"))
  check('状态胶囊回顶栏右下角（不再有输入框上方的 composer-status-host；ui-status 优先 portal 到 .topbar .tabs）',
    !layoutApp.includes('data-composer-status-host') && !layoutApp.includes('composer-status-host') && statusUi.includes("const TOPBAR_TABS_SELECTOR = '.topbar .tabs'") && !statusUi.includes('COMPOSER_STATUS_SELECTOR') && statusUi.includes('const nextHost: Element | null = tabs ?? node?.closest(THREAD_AREA_SELECTOR) ?? null'))
  check('面板开合锁正文列宽（app.panel-animating + --dsc-panel-lock-w）',
    layoutApp.includes('panel-animating') && layoutApp.includes('--dsc-panel-lock-w') && styles.includes('.app.panel-animating .chat-inner'))
}

console.log('\n[3] 动效偏好契约（ui.motion）')
{
  check('contract 定义 MotionPrefsView / 默认值 / 归一', contract.includes('export interface MotionPrefsView') && contract.includes('DEFAULT_MOTION_PREFS') && contract.includes('normalizeMotionPrefs'))
  check('contract UiPrefsView 带 motion 字段', /\bmotion: MotionPrefsView\b/.test(contract))
  check('core/prefs 默认与读档归一都接上 motion', prefs.includes('motion: { ...DEFAULT_MOTION_PREFS }') && prefs.includes('prefs.ui.motion = normalizeMotionPrefs(ui.motion)'))
  check('appearance 把开关写成 data-motion / data-starfield', appearance.includes("root.dataset.motion =") && appearance.includes("root.dataset.starfield ="))
  check('设置页外观区有「动效」总开关与星光开关', settingsUi.includes("t('settings.ui.motionTitle')") && settingsUi.includes('appearance.motion.animations') && settingsUi.includes('appearance.motion.starfield'))
  check('TUI 设置注册 motion.animations / motion.starfield', settingsHost.includes("key: 'motion.animations'") && settingsHost.includes("key: 'motion.starfield'"))
}

console.log('\n[4] 桌面动效落点')
{
  check('底卡过渡基元：DockTransition + 进退关键帧', motionPrim.includes('export function DockTransition') && styles.includes('@keyframes dsc-dock-enter') && styles.includes('@keyframes dsc-dock-exit'))
  check('审批/计划/提问卡走 DockTransition', promptUi.includes('<DockTransition show={approval !== null}>') && promptUi.includes('<DockTransition show={plan !== null}>') && promptUi.includes('<DockTransition show={hasQuestion}>') && promptUi.includes('askItems(question).length > 0'))
  check('通知/队列条走 DockTransition', composerNotice.includes('<DockTransition') && read('src/packages/ui-composer/ui/queue-dock.tsx').includes('<DockTransition'))
  check('工具栏读数滚动（dsc-roll-text + key 驱动重挂）',
    styles.includes('.dsc-roll-text {') && read('src/packages/ui-composer/ui/model-controls.tsx').includes('key={chip.name}'))
  check('读数逐字翻牌（FlipMetric + 状态栏接入）',
    motionPrim.includes('export function FlipMetric') && read('src/packages/ui-statusbar/ui/ui.tsx').includes('<FlipMetric value={'))
  check('流式增量显现：rehype 只包新后缀 + 只动 opacity',
    markdown.includes('function rehypeStreamReveal') && styles.includes('.md-stream-new {') && /@keyframes dsc-stream-reveal \{\s*from \{\s*opacity: 0;\s*\}\s*to \{\s*opacity: 1;/.test(styles))
  check('effort 切 max 一次性点火（EffortSlider 状态 + 三套 keyframes）',
    read('src/packages/ui-composer/ui/effort-slider.tsx').includes('className="effort-ignition"') && styles.includes('@keyframes effort-ignite-wave') && styles.includes('@keyframes effort-ignite-ribbon') && styles.includes('@keyframes effort-ignite-pulse'))
  check('空态入场错峰（welcome-rise）', styles.includes('@keyframes dsc-welcome-rise') && styles.includes('.welcome-card:nth-child(4)'))
}

console.log('\n[5] codex 特色特效（无宠物）')
{
  check('品牌序列：BrandIntro 画布 + 欢迎页接入 + 播完即停（rAF 只在动画期）',
    brand.includes('export function BrandIntro') && read('src/packages/ui-transcript/ui/welcome.tsx').includes('<BrandIntro />') && brand.includes('running = false'))
  check('输入区星光：Starfield 挂进 composer，空输入才亮',
    starfield.includes('export function Starfield') && read('src/packages/ui-composer/ui/ui.tsx').includes('<Starfield active={text === '))
  check('星光有 15s 超时 + 1s 淡出 + 可访问性开关（data-starfield）',
    starfield.includes('IDLE_TIMEOUT_MS = 15_000') && starfield.includes('FADE_MS = 1000') && starfield.includes("dataset.starfield !== 'off'"))
  check('TUI 品牌/节拍：BigWord 扫光 + StarTagline 明灭 + 空格星光，非 TTY 不启',
    tuiHome.includes('function BigWord') && tuiHome.includes("stdout?.isTTY === true") && tuiMotion.includes('export function StarTagline') && tuiMotion.includes('export function StarfieldSpaces') && tuiHome.includes('<StarfieldSpaces'))
  // 思考行不再是 ShimmerText（46208eb5 改为静态 Text）；扫光真正落在 ActivityLine 且听动效总开关，
  // TTY 门统一在 App 的 animationsActive 与 Home/ChatView/Composer 的 stdout?.isTTY 判断上。
  check('TUI 标题扫光在 ActivityLine 且听总开关 / 档位点火 / 非 TTY 不启',
    tuiActivity.includes('<ShimmerText') && tuiActivity.includes('animations={animations}') &&
    tuiApp.includes("stdout?.isTTY === true") && tuiHome.includes("stdout?.isTTY === true") &&
    tuiChat.includes("stdout?.isTTY === true") &&
    tuiComposer.includes('ignitionActive') && tuiComposer.includes("stdout?.isTTY === true"))
  check('ChatView 不再引用 ShimmerText 死代码', !tuiChat.includes("from './motion.js'"))
  check('TUI 动效共享节拍器（useTick）且无独立 setInterval',
    tuiMotion.includes("from './ticker.js'") && !tuiMotion.includes('setInterval'))
}

// 负向自证：把关键行改坏，判据必须变假（防止探针永远绿）。
console.log('\n[6] 负向自证')
{
  const hasReducedOverride = (css) => css.includes(":root[data-motion='reduced'] *")
  const hasStarfieldTimeout = (source) => source.includes('IDLE_TIMEOUT_MS = 15_000')
  const hasSingleSource = (tk, st) => tk.includes('--dsc-dur-slow: 200ms') && !st.includes('--dsc-dur-slow:')
  check('负向：去掉 data-motion 兜底后判据变假',
    hasReducedOverride(styles.split(":root[data-motion='reduced'] *").join(':root[data-foo="bar"] *')) === false)
  check('负向：改掉星光超时后判据变假', hasStarfieldTimeout(starfield.replace('15_000', '99_000')) === false)
  check('负向：塞回 --dsc-dur-slow 重复覆盖后唯一真源判据变假',
    hasSingleSource(tokens, `${styles}\n--dsc-dur-slow: 180ms;`) === false)
}

if (failed > 0) {
  console.log(`\n布局 B 与动效源码探针：${String(failed)} 条失败`)
  process.exit(1)
}
console.log(`\n布局 B 与动效源码探针：通过 ${String(passed)}/${String(passed + failed)}`)
