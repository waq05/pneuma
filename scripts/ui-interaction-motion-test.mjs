/**
 * 交互动效（A+B）+ ZCode 直播行动效的源码不变量（2026-12）。
 *
 * 纯 Node，不需要 Electron；真机几何/动画由 desktop/shots/_verify-* 另验。
 * 钉住的四块：
 *   1. 统一 Presence：show 转 false 保留上一帧 180ms 再卸载，无 CSS 动画环境立即卸载；
 *   2. 弹层/菜单/设置弹窗/搜索弹窗全部走 Presence，并有对应退场 keyframes；
 *   3. 页面/页签切换与按钮按压反馈的落点；
 *   4. 直播行：105 点 n 字形变形图标 + ZCode 同款流光渐变 + 运行中工具行扫光。
 *
 * 运行：node scripts/ui-interaction-motion-test.mjs
 *
 * @module dsc/scripts/ui-interaction-motion-test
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

const styles = read('src/packages/ui-renderer/ui/styles/styles.css')
const motion = read('src/packages/ui-primitives/ui/motion.tsx')
const modelControls = read('src/packages/ui-composer/ui/model-controls.tsx')
const composerUi = read('src/packages/ui-composer/ui/ui.tsx')
const branchMenu = read('src/packages/ui-composer/ui/branch-menu.tsx')
const select = read('src/packages/ui-primitives/ui/select.tsx')
const settingsUi = read('src/packages/ui-settings/ui/ui.tsx')
const searchDialog = read('src/packages/ui-settings/ui/search-dialog.tsx')
const skillsUi = read('src/packages/ui-skills/ui/ui.tsx')
const pluginsUi = read('src/packages/ui-plugins/ui/ui.tsx')
const superagentUi = read('src/packages/ui-superagent/ui/ui.tsx')
const foot = read('src/packages/ui-transcript/ui/rows/foot.tsx')
const orb = read('src/packages/ui-transcript/ui/live-orb.tsx')

/** 对话/轨迹入场动画挂定位壳（而不是滚动容器 .chat）：见 styles.css 的注释。 */
const chatWrapperAnimated = (css) => /\.chat-wrap\s*,\s*\.trace-page\s*\{[^}]*animation:\s*dsc-tab-in[^}]*\}/.test(css)
const chatScrollerAnimated = (css) => /\.chat-wrap\s*>\s*\.chat\s*,\s*\.trace-page\s*>\s*\.chat\s*\{[^}]*animation:\s*dsc-tab-in/.test(css)

console.log('\n[1] 统一 Presence：进退场基元')
{
  check('motion.tsx 导出 Presence 且默认 180ms 退场', motion.includes('export function Presence') && motion.includes('exitMs = 180'))
  check('Presence 缓存上一帧渲染函数并在退场期调用 (leaving)', motion.includes('lastRender.current') && motion.includes('render(leaving)'))
  check('Presence 在无 matchMedia 的纯 DOM 环境立即卸载（不拖测试）', motion.includes("typeof window.matchMedia === 'function'") && motion.includes('if (!animate)'))
  check('Presence 在 show 首次为 true 时立即渲染，不等 effect 挂载', motion.includes('if (!mounted && !show) return null'))
  check('ui-primitives index 自动转出 motion（export * from ./motion）', read('src/packages/ui-primitives/ui/index.ts').includes("export * from './motion'"))
}

console.log('\n[2] 弹层 / 菜单 / 设置弹窗：Presence 接线 + 退场 keyframes')
{
  const count = (source, needle) => source.split(needle).length - 1
  check('模型三页（根/模型/档位）都走 Presence', count(modelControls, '<Presence show={') >= 3 && count(modelControls, 'data-leaving={leaving') >= 6)
  check('权限/模式/斜杠/提及四张浮层都走 Presence', count(composerUi, '<Presence show={') >= 4 && composerUi.includes('policy-pop') && composerUi.includes('preset-pop') && composerUi.includes('slash-pop') && composerUi.includes('mention-pop'))
  check('分支菜单走 Presence', branchMenu.includes('<Presence show={open}>') && branchMenu.includes('git-pop'))
  check('设置弹窗与搜索弹窗走 Presence', settingsUi.includes('<Presence show={open}>') && settingsUi.includes('data-leaving={leaving') && searchDialog.includes('<Presence show={open}>') && searchDialog.includes('settings-search-mask'))
  check('设置下拉 Select 门户也走 Presence', select.includes("import { Presence } from './motion'") && select.includes('<Presence show={open}>'))
  for (const name of ['dsc-pop-up-in', 'dsc-pop-up-out', 'dsc-pop-down-in', 'dsc-pop-down-out', 'dsc-mask-in', 'dsc-mask-out', 'dsc-modal-in', 'dsc-modal-out']) {
    check(`keyframes ${name} 在位`, styles.includes(`@keyframes ${name} {`))
  }
  check('退场规则挂在 data-leaving=1 上（浮层/遮罩/设置/搜索/下拉）',
    ['.model-pop[data-leaving=\'1\']', '.pop-mask[data-leaving=\'1\']', '.settings-mask[data-leaving=\'1\']', '.settings-search-dialog[data-leaving=\'1\']', '.select-pop[data-leaving=\'1\']'].every((item) => styles.includes(item)))
  check('预设菜单向下开：preset-header 用 down 档', styles.includes('.preset-header .model-pop.preset-pop') && styles.includes('animation-name: dsc-pop-down-in'))
}

console.log('\n[3] 页面/页签切换 + 按钮按压反馈')
{
  check('设置切页：settings-body 与标题按 pageId 重挂并播 dsc-settings-page-in',
    settingsUi.includes('key={pageId}') && settingsUi.includes('dsc-settings-page-in') && styles.includes('.dsc-settings-page-in {') && styles.includes('@keyframes dsc-page-in'))
  check('整页切换：技能/插件根容器播 dsc-page-in', /\.skills,\s*\.plugins\s*\{[^}]*animation: dsc-page-in/.test(styles))
  check('页签切换：dsc-tab-panel-in 与对话/轨迹内容入场', styles.includes('.dsc-tab-panel-in {') && chatWrapperAnimated(styles) && !chatScrollerAnimated(styles), '动画挂定位壳 .chat-wrap/.trace-page，不挂滚动容器 .chat')
  check('对话/轨迹入场动画不写 fill both（防 translate 常驻、定位壳变层叠上下文）', !/\.chat-wrap\s*,\s*\.trace-page\s*\{[^}]*animation:\s*dsc-tab-in[^}]*\bboth\b/.test(styles))
  check('技能已安装/市场、插件列表/详情、Super Agent 页签都带稳定 key 触发重挂',
    skillsUi.includes('key="installed"') && skillsUi.includes('key="market"') && pluginsUi.includes('key="detail"') && pluginsUi.includes('key="list"') && superagentUi.includes('key={tab}'))
  check('按钮按压：通用 :active 缩 0.96，transition 挂 scale 令牌', styles.includes(':active:not(:disabled)') && styles.includes('scale: 0.96') && styles.includes('scale var(--dsc-dur-fast) var(--dsc-ease-standard)'))
  check('按压名单覆盖模型/权限/设置/技能/侧栏/主次按钮', ['.model-btn', '.preset-chip', '.icon-btn', '.settings-nav-item', '.rail-btn', '.nav-item', '.btn-primary', '.skills-tabs button'].every((item) => styles.includes(item)))
}

console.log('\n[4] ZCode 同款直播行：变形球 + 流光渐变')
{
  check('LiveOrb：105 个点、viewBox 20、rAF 驱动', orb.includes('ORB_POINT_COUNT = 105') && orb.includes('viewBox="0 0 20 20"') && orb.includes('requestAnimationFrame'))
  check('LiveOrb：受 usePrefersReducedMotion 管，停成静态 n', orb.includes('usePrefersReducedMotion') && orb.includes('paintStatic') && orb.includes('ORB_N_TARGETS'))
  check('直播行接入 LiveOrb 与 dsc-live-gradient', foot.includes('<LiveOrb />') && foot.includes('turn-status-stage dsc-live-gradient'))
  check('流光 keyframes：4s 线性无限循环、300% 背景宽', styles.includes('@keyframes dsc-gradient-flow') && styles.includes('animation: dsc-gradient-flow 4s linear infinite') && styles.includes('background-size: 300% 100%'))
  check('运行中/准备中工具行的动词、状态、待办当前项都套流光', styles.includes('.tool-card.status-running .tool-head .verb') && styles.includes('.tool-card.status-preparing .tool-head .verb') && styles.includes('.tool-card.status-running .tool-head .status') && styles.includes('.tool-card.status-running .tc-todo-active'))
  check('旧 data-shimmer 伪元素扫光在直播行上关掉（不叠两层字）', styles.includes('.turn-status-stage[data-shimmer]::after') && styles.includes('content: none'))
  check('旧圈样式被 16px 变形球接管', styles.includes('.turn-status-spin {') && styles.includes('animation: none') && styles.includes('.dsc-live-orb {'))
  check('reduced-motion 关流光的兜底保住可见字色（不透明）', styles.includes('-webkit-text-fill-color: currentColor') && styles.includes(":root[data-motion='reduced'] .dsc-live-gradient"))
}

// 负向自证：把关键行改坏，判据必须变假。
console.log('\n[5] 负向自证')
{
  const hasLeavingRule = (css) => css.includes(".model-pop[data-leaving='1']")
  const hasFlow = (css, src) => css.includes('@keyframes dsc-gradient-flow') && src.includes('ORB_POINT_COUNT = 105')
  check('负向：去掉模型浮层退场规则后判据变假', hasLeavingRule(styles.replace(".model-pop[data-leaving='1']", ".model-pop[data-gone='1']")) === false)
  check('负向：改坏流光/点数后判据变假', hasFlow(styles.replace('@keyframes dsc-gradient-flow', '@keyframes x'), orb) === false && hasFlow(styles, orb.replace('ORB_POINT_COUNT = 105', 'ORB_POINT_COUNT = 99')) === false)
  check('负向：入场动画挂回滚动容器 .chat 后判据变假',
    chatScrollerAnimated(styles) === false
      && chatScrollerAnimated(`${styles}\n.chat-wrap > .chat, .trace-page > .chat { animation: dsc-tab-in 200ms linear; }`) === true)
}

if (failed > 0) {
  console.log(`\n交互动效源码探针：${String(failed)} 条失败`)
  process.exit(1)
}
console.log(`\n交互动效源码探针：通过 ${String(passed)}/${String(passed + failed)}`)
