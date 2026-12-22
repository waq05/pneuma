/**
 * 样式表的结构不变量（F-56 / F-58 / F-59 / F-60 / F-61 / F-62 / F-66 / F-67 / F-69）。
 *
 * 样式层没有真布局可断言（jsdom 不跑 CSS 引擎），但「哪条规则 / 哪个变量在不在」
 * 是纯文本事实：这些断言把修复里依赖的几何/层叠/降级 wiring 钉住，防止以后再被
 * 别的样式重构顺手冲掉。行为面由同批 spec（app / dock / prompt / status / select /
 * fold-motion / motion）覆盖。
 *
 * @module dsc-ui-renderer/ui/styles/styles.spec
 */
import { readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'

const read = (rel: string): string =>
  readFileSync(new URL(rel, import.meta.url), 'utf8')
    .replace(/\r\n/g, '\n')
    .replace(/\/\*[\s\S]*?\*\//g, '')
const styles = read('./styles.css')
const tokens = read('./legacy/tokens.css')
const views = read('./legacy/views.css')
const base = read('./legacy/base.css')

/** 取某条规则第一次出现时的块体（选择器必须在行首，含结尾 `{`；按花括号配平到右括号）。 */
function blockOf(css: string, selectorWithBrace: string): string {
  const source = `\n${css}`
  const pattern = `\n${selectorWithBrace}`
  const start = source.indexOf(pattern)
  if (start < 0) return ''
  const open = source.indexOf('{', start)
  if (open < 0) return ''
  let depth = 0
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1
    else if (source[index] === '}') {
      depth -= 1
      if (depth === 0) return source.slice(open + 1, index)
    }
  }
  return ''
}

describe('F-56：侧栏实际宽同一真源', () => {
  test('app 暴露 --dsc-sidebar-current，折叠态切到 --dsc-sidebar-rail', () => {
    expect(blockOf(styles, '.app {')).toContain('--dsc-sidebar-current: var(--dsc-sidebar-w, 264px);')
    expect(blockOf(styles, ".app[data-rail='1'] {")).toContain('--dsc-sidebar-current: var(--dsc-sidebar-rail, 56px);')
  })

  test('dock 的 max-width 在 styles.css 与 legacy 两处都读当前侧栏宽', () => {
    const current = blockOf(styles, '.workspace-panels > .dock:not(.collapsed):not(.mode-fullscreen) {')
    expect(current).toContain('var(--dsc-sidebar-current, 264px)')
    expect(current).not.toContain('--dsc-sidebar-w')
    const legacy = blockOf(views, '.dock:not(.collapsed):not(.mode-fullscreen) {')
    expect(legacy).toContain('var(--dsc-sidebar-current, 264px)')
    expect(legacy).toContain('- 480px - 12px')
  })
})

describe('F-58：reduced-motion 补 delay 与会话标题恢复', () => {
  test('应用内总开关与系统媒体查询都清 animation-delay / transition-delay', () => {
    const appReduced = blockOf(styles, ":root[data-motion='reduced'] *,")
    expect(appReduced).toContain('animation-delay: 0s !important;')
    expect(appReduced).toContain('transition-delay: 0s !important;')
    const sysReduced = blockOf(base, '@media (prefers-reduced-motion: reduce) {')
    expect(sysReduced).toContain('animation-delay: 0s !important;')
    expect(sysReduced).toContain('transition-delay: 0s !important;')
  })

  test("应用内 reduced 下会话行悬停跑马灯恢复省略号", () => {
    expect(styles).toContain(":root[data-motion='reduced'] .sess-item:hover .title[data-overflow='1'] .title-text")
    expect(styles).toMatch(/:root\[data-motion='reduced'\] \.sess-item:hover[\s\S]{0,200}max-width: 100%;/)
  })
})

describe('F-59 / F-60：停靠卡包装层不夹窄，入场不常驻 both', () => {
  test('审批 / 计划 / 提问卡的包装层 max-width: none（卡片自带 100% - 48px）', () => {
    expect(styles).toContain(
      '.composer-zone > .slot-entry > .dsc-dock-transition:has(> .approval, > .plan-card, > .ask-card) {',
    )
    expect(styles).toContain('.app.panel-animating .composer-zone > .slot-entry > .dsc-dock-transition:has(> .approval, > .plan-card, > .ask-card) {')
  })

  test('包装层不吃指针，只有卡片子级吃；退场期子级也停掉', () => {
    const wrap = blockOf(styles, '.thread-main:not(.thread-main-empty) > .composer-zone > .slot-entry > .dsc-dock-transition {')
    expect(wrap).toContain('pointer-events: none;')
    expect(blockOf(styles, '.thread-main:not(.thread-main-empty) > .composer-zone > .slot-entry > .dsc-dock-transition > * {')).toContain('pointer-events: auto;')
    expect(styles).toContain(".dsc-dock-transition[data-dock-state='leaving'] > *")
  })

  test('入场动画用 backwards；退场 [data-leaving] 保留 both', () => {
    expect(blockOf(styles, '.dsc-dock-transition {')).toContain('backwards')
    expect(blockOf(styles, '.dsc-dock-transition {')).not.toMatch(/ animation:[^;]* both;/)
    expect(blockOf(styles, ".dsc-dock-transition[data-dock-state='leaving'] {")).toContain(' both;')
    expect(styles).toContain('animation: dsc-mask-in 200ms var(--dsc-ease-standard) backwards;')
    expect(styles).not.toContain('animation: dsc-mask-in 200ms var(--dsc-ease-standard) both;')
    expect(styles).toContain('animation: dsc-mask-in 180ms var(--dsc-ease-standard) backwards;')
    expect(styles).not.toContain('animation: dsc-mask-in 180ms var(--dsc-ease-standard) both;')
    expect(styles).toContain('animation: dsc-pop-down-in 180ms var(--dsc-ease-enter) backwards;')
    expect(styles).not.toContain('animation: dsc-pop-down-in 180ms var(--dsc-ease-enter) both;')
    for (const selector of [
      '.dsc-roll-text {',
      '.dsc-flip-char {',
      '.md-stream-new {',
      '.welcome-card {',
      '.chat-inner .turn-seat,',
      '.pop-mask {',
      '.model-pop {',
      '.slash-pop,\n.mention-pop,\n.select-pop {',
      '.settings-mask .settings {',
      '.dsc-settings-page-in {',
      '.skills,\n.plugins {',
      '.dsc-tab-panel-in {',
      '.git-dialog-backdrop {',
      '.git-dialog {',
    ]) {
      const block = blockOf(styles, selector)
      expect(block, `${selector} 没找到动画`).toContain('animation:')
      expect(block, `${selector} 入场仍是 both`).not.toMatch(/\bboth\b/)
    }
    expect(blockOf(styles, '.model-pop[data-leaving=\'1\'] {')).toContain(' both;')
    expect(blockOf(styles, '.settings-search-dialog[data-leaving=\'1\'] {')).toContain(' both;')
  })
})

describe('F-61 / F-67：输入区上限与刻度条避让顶栏', () => {
  test('浮动输入区限高并在容器内滚动（非空会话态）', () => {
    const zone = blockOf(styles, '.thread-main:not(.thread-main-empty) > .composer-zone {')
    expect(zone).toContain('max-height: calc(100% - 8px);')
    expect(zone).toContain('overflow-y: auto;')
    expect(zone).toContain('pointer-events: none;')
  })

  test('浮动顶栏模式下输入区上限扣掉顶栏高度', () => {
    expect(styles).toContain('max-height: calc(100% - var(--dsc-topbar-h, 76px) - 8px);')
  })

  test('jump-rail 在浮动顶栏 + 非空会话 + 861px 以上把顶栏扣进可用高度', () => {
    const section = styles.slice(styles.indexOf('@media (min-width: 861px) {'))
    expect(section).toContain(
      'max-height: min(calc(100% - var(--dsc-topbar-h, 76px) - var(--dsc-composer-h, 160px) - 64px), 420px);',
    )
    expect(section).toContain(
      'top: calc(var(--dsc-topbar-h, 76px) + (100% - var(--dsc-topbar-h, 76px) - var(--dsc-composer-h, 160px)) / 2);',
    )
    // 基础规则保留 translateY(-50%)，不被覆盖掉。
    expect(blockOf(views, '.jump-rail {')).toContain('transform: translateY(-50%);')
  })
})

describe('F-62 / F-66：顶栏与遮罩层级', () => {
  test('浮动顶栏的 z-index 抬到输入区之上（层叠上下文外才压得住）', () => {
    const topbar = blockOf(styles, '@media (min-width: 861px) {\n  .topbar {')
    expect(topbar).toContain('z-index: calc(var(--dsc-z-composer, 30) + 1);')
  })

  test('sp-mask 为 fixed 视口遮罩且层级在输入区之上、sp-host 之下', () => {
    const mask = blockOf(styles, '.sp-mask {')
    expect(mask).toContain('position: fixed;')
    expect(mask).toContain('inset: 0;')
    expect(mask).toContain('z-index: calc(var(--dsc-z-composer, 30) + 1);')
  })
})

describe('F-69：悬空变量清零', () => {
  test('不存在的三个变量已替换；--dsc-z-pop 有定义', () => {
    const all = `${styles}\n${views}\n${base}`
    expect(all).not.toContain('var(--dsc-bg-input)')
    expect(all).not.toContain('var(--dsc-ctl-scale)')
    expect(all).not.toContain('var(--dsc-fill-2)')
    expect(tokens).toContain('--dsc-z-pop: 50;')
  })
})

describe('输入区与状态栏浮层：锚点定位脱离 composer-zone 裁剪', () => {
  const anchored = blockOf(styles, '@supports (position-anchor: --dsc-anchor-probe) and (bottom: anchor(top)) {')

  /** 在 anchored 文本里按选择器前缀取一条规则的声明体（这些规则里没有嵌套花括号）。 */
  function ruleIn(text: string, selector: string): string {
    const at = text.indexOf(selector)
    if (at < 0) return ''
    const open = text.indexOf('{', at)
    const close = text.indexOf('}', open)
    return open < 0 || close < 0 ? '' : text.slice(open + 1, close)
  }

  test('锚定块受 @supports 保护；F-61 的 overflow 裁剪与旧 absolute 回退都保留', () => {
    expect(anchored).not.toBe('')
    expect(blockOf(styles, '.thread-main:not(.thread-main-empty) > .composer-zone {')).toContain('overflow-y: auto;')
    // 不支持锚点定位的环境走原规则：legacy 里基础 `.model-pop` / `.ctx-card` 仍是 absolute，不许提前 fixed
    expect(blockOf(views, '.model-pop {')).toContain('position: absolute;')
    expect(blockOf(views, '.model-pop {')).not.toContain('position: fixed;')
    expect(blockOf(views, '.ctx-card {')).toContain('position: absolute;')
    expect(blockOf(views, '.ctx-card {')).not.toContain('position: fixed;')
  })

  test('各触发元素挂锚点名；状态栏只在 composer-zone 内那三段挂（页模式不撞名）', () => {
    expect(anchored).toContain('.composer { anchor-name: --dsc-anchor-composer; }')
    expect(anchored).toContain('.composer-git .git-btn { anchor-name: --dsc-anchor-git; }')
    expect(anchored).toContain('.composer .model-anchor-sheet > .model-btn { anchor-name: --dsc-anchor-perm; }')
    expect(anchored).toContain('.composer .model-anchor > .composer-model-chip { anchor-name: --dsc-anchor-model; }')
    expect(anchored).toContain('.composer-zone .statusbar .seg-turn .ctx-trigger { anchor-name: --dsc-anchor-seg-turn; }')
    expect(anchored).toContain('.composer-zone .statusbar .seg-tokens .ctx-trigger { anchor-name: --dsc-anchor-seg-token; }')
    expect(anchored).toContain('.composer-zone .statusbar .seg-context .ctx-trigger { anchor-name: --dsc-anchor-seg-context; }')
  })

  test('分支 / 权限 / 模型菜单：fixed 锚到触发钮，间距与对齐照旧', () => {
    const git = ruleIn(anchored, '.composer-git .model-pop.git-pop')
    expect(git).toContain('position: fixed;')
    expect(git).toContain('position-anchor: --dsc-anchor-git;')
    expect(git).toContain('bottom: calc(anchor(top) + 10px);')
    expect(git).toContain('left: anchor(left);')
    expect(git).toContain('right: auto;')

    // 权限面板旧样式就是左对齐（右对齐会向左探出输入框），锚定后保持不变
    const policy = ruleIn(anchored, '.composer .model-anchor-sheet > .model-pop.policy-pop')
    expect(policy).toContain('position: fixed;')
    expect(policy).toContain('position-anchor: --dsc-anchor-perm;')
    expect(policy).toContain('bottom: calc(anchor(top) + 10px);')
    expect(policy).toContain('left: anchor(left);')
    expect(policy).toContain('right: auto;')

    const model = ruleIn(
      anchored,
      '.composer .model-anchor > .model-pop.model-sheet,\n  .composer .model-anchor > .model-pop.model-picker,\n  .composer .model-anchor > .model-pop.effort-pop',
    )
    expect(model).toContain('position: fixed;')
    expect(model).toContain('position-anchor: --dsc-anchor-model;')
    expect(model).toContain('bottom: calc(anchor(top) + 10px);')
    expect(model).toContain('right: anchor(right);')
    expect(model).toContain('left: auto;')
  })

  test('`/` 命令、`@` 提及、加号菜单：贴输入框上沿 6px、左右同宽', () => {
    const pops = ruleIn(anchored, '.composer > .slash-pop,\n  .composer > .mention-pop,\n  .composer > .add-pop')
    expect(pops).toContain('position: fixed;')
    expect(pops).toContain('position-anchor: --dsc-anchor-composer;')
    expect(pops).toContain('bottom: calc(anchor(top) + 6px);')
    expect(pops).toContain('left: anchor(left);')
    expect(pops).toContain('right: anchor(right);')
  })

  test('状态栏三张悬停卡：fixed 到触发钮上方 6px，左右夹进视口', () => {
    const card = ruleIn(anchored, '.composer-zone .statusbar .ctx-card')
    expect(card).toContain('position: fixed;')
    expect(card).toContain('bottom: calc(anchor(top) + 6px);')
    expect(card).toContain('right: clamp(8px, anchor(right), calc(100vw - 280px));')
    expect(card).toContain('left: auto;')

    const turn = ruleIn(anchored, '.composer-zone .statusbar .seg-turn .ctx-card')
    expect(turn).toContain('position-anchor: --dsc-anchor-seg-turn;')
    expect(turn).toContain('left: clamp(8px, anchor(left), calc(100vw - 280px));')
    expect(turn).toContain('right: auto;')

    expect(anchored).toContain('.composer-zone .statusbar .seg-tokens .ctx-card { position-anchor: --dsc-anchor-seg-token; }')
    expect(anchored).toContain('.composer-zone .statusbar .seg-context .ctx-card { position-anchor: --dsc-anchor-seg-context; }')
  })

  test('手机档权限面板仍贴输入卡片（锚点换 composer、左右各留 8px）', () => {
    const mobile = ruleIn(
      styles,
      '.composer .composer-bar .model-anchor-sheet > .model-pop.policy-pop',
    )
    expect(mobile).toContain('bottom: calc(anchor(top) + 10px);')
    expect(mobile).toContain('left: calc(anchor(left) + 8px);')
    expect(mobile).toContain('position-anchor: --dsc-anchor-composer;')
    expect(mobile).toContain('right: calc(anchor(right) + 8px);')
    expect(mobile).toContain('width: auto;')
  })
})
