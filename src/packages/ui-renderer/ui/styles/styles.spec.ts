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
