/**
 * 体验旅程探针：把「100× 体验」里已经交付的几条关键路径钉成可回归的判据。
 *
 * 七组断言（全部是纯源码 / 数值计算，不起宿主、不联网）：
 *   [1] 首启引导：无模型端点 / 缺 Key 时首屏给可点的一步跳「设置 → 模型」，中英字典齐全，
 *       无模型启动提示指向设置与 /doctor；
 *   [2] 草稿持久化：正文 / 历史 / 已完成附件落 localStorage，随打随存；
 *   [3] 审批卡：数字键 1/2/3/4 备选 + 输入法组合中不抢键 + aria-keyshortcuts；
 *   [4] 命令面板：输入法组合中不选命令、不挪高亮 + aria-activedescendant；
 *   [5] TUI 错误人话化：渲染层与 scrollback 都走 humanizeTuiError，落盘原文不动；
 *   [6] 对比度：深色 / 浅色 / claude 三套主题的过程正文（tertiary）≥ 4.5:1（BUG-0014）；
 *   [7] TUI 跨端补壳：首启引导、审批数字备选键与硬地板、错误人话化。
 *
 * 用法：node scripts/ui-ux-journey-test.mjs
 *
 * @module dsc/scripts/ui-ux-journey-test
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel) => readFileSync(join(root, rel), 'utf8').replace(/\r\n/g, '\n')

let passes = 0
let failures = 0
const check = (label, condition, detail = '') => {
  if (condition) {
    passes += 1
    console.log(`  ok  ${label}`)
    return
  }
  failures += 1
  console.log(`FAIL  ${label}${detail === '' ? '' : ` — ${detail}`}`)
}

console.log('[1] 首启引导与可行动提示')
{
  const welcome = read('src/packages/ui-transcript/ui/welcome.tsx')
  const transcript = read('src/packages/ui-transcript/ui/ui.tsx')
  const zh = JSON.parse(read('src/packages/ui-transcript/locale/ui.zh.json'))
  const en = JSON.parse(read('src/packages/ui-transcript/locale/ui.en.json'))
  const startup = read('src/host/startup.ts')
  const models = read('src/packages/ui-settings/ui/models.tsx')
  check('首屏有引导卡容器', welcome.includes('welcome-setup'))
  check('引导卡可一键打开模型设置', transcript.includes("'shell.settings.open'") && transcript.includes("section: 'models'"))
  check('模型配置变更会刷新引导（生产端派发 + 消费端监听）', transcript.includes('dsc.model-config-changed') && models.includes("'dsc.model-config-changed'"))
  check('旧宿主/异常形状按未知降级（不误报）', transcript.includes('!Array.isArray(providers)') && transcript.includes("typeof provider.keyConfigured === 'boolean'"))
  check('中英都有引导文案（含无模型档）', [
    'transcript.welcome.setup.noProvider.title',
    'transcript.welcome.setup.noProvider.hint',
    'transcript.welcome.setup.noKey.title',
    'transcript.welcome.setup.noKey.hint',
    'transcript.welcome.setup.noModel.title',
    'transcript.welcome.setup.noModel.hint',
    'transcript.welcome.setup.action',
  ].every((key) => key in zh && key in en))
  check('无模型启动提示可行动（设置 + /doctor）', startup.includes('设置 → 模型') && startup.includes('/doctor'))
}

console.log('[2] 草稿持久化')
{
  const persist = read('src/packages/ui-composer/ui/draft-persist.ts')
  const composer = read('src/packages/ui-composer/ui/ui.tsx')
  check('草稿存储模块存在', existsSync(join(root, 'src/packages/ui-composer/ui/draft-persist.ts')))
  check('启动时恢复、变化时防抖写回', composer.includes('loadComposerDrafts()') && composer.includes('scheduleComposerDraftsSave(DRAFT_STORE)') && composer.includes('flushComposerDrafts()'))
  check('不保存上传中的 blob 地址', persist.includes("raw['uploading'] !== null"))
  check('有对应单测', existsSync(join(root, 'src/packages/ui-composer/ui/draft-persist.spec.ts')))
}

console.log('[3] 审批卡输入法备选键与待处理统一入口')
{
  const prompt = read('src/packages/ui-prompt/ui/ui.tsx')
  const spec = read('src/packages/ui-prompt/ui/prompt-cards.spec.tsx')
  const zh = JSON.parse(read('src/packages/ui-prompt/locale/ui.zh.json'))
  const en = JSON.parse(read('src/packages/ui-prompt/locale/ui.en.json'))
  check('数字 1/2/3/4 映射四档决定', prompt.includes("key === '1'") && prompt.includes("key === '2'") && prompt.includes("key === '3'") && prompt.includes("key === '4'"))
  check('输入法组合中不抢键', prompt.includes('event.isComposing || event.keyCode === 229'))
  check('按钮带 aria-keyshortcuts', prompt.includes('aria-keyshortcuts'))
  check('有对应单测', spec.includes('输入法备选键'))
  check(
    '三张挂起卡登记到命令面板的「等待处理」组',
    prompt.includes('prompt.pending.approval') && prompt.includes('prompt.pending.plan') && prompt.includes('prompt.pending.ask') && prompt.includes("actions.register('prompt', pendingActions)"),
  )
  check('三张卡可被定位聚焦', prompt.includes('data-pending-card="approval"') && prompt.includes('data-pending-card="plan"') && prompt.includes('data-pending-card="ask"'))
  check(
    '待处理动作中英字典齐全',
    ['palette.pending.group', 'palette.pending.approval', 'palette.pending.approvalHint', 'palette.pending.plan', 'palette.pending.planHint', 'palette.pending.ask', 'palette.pending.askHint'].every((key) => key in zh && key in en),
  )
}

console.log('[4] 命令面板输入法')
{
  const palette = read('src/packages/ui-palette/ui/ui.tsx')
  check('组合中不选命令、不挪高亮', palette.includes('event.nativeEvent.isComposing || event.keyCode === 229'))
  check('列表带 aria-activedescendant', palette.includes('aria-activedescendant'))
}

console.log('[5] TUI 错误人话化')
{
  const humanize = read('src/packages/tui/app/error-humanize.ts')
  const chat = read('src/packages/tui/app/ChatView.tsx')
  const scrollback = read('src/packages/tui/app/scrollback-writer.ts')
  check('人话化模块存在', existsSync(join(root, 'src/packages/tui/app/error-humanize.ts')))
  check('ChatView 错误条目走人话化', chat.includes('displayTextOf(entry)'))
  check('scrollback 错误条目走人话化', scrollback.includes('displayTextOf(entry)'))
  check('认得出连接失败与鉴权错误', humanize.includes('连不上模型端点') && humanize.includes('检查 API Key'))
  check('有对应单测', existsSync(join(root, 'src/packages/tui/app/error-humanize.spec.ts')))
}

console.log('[6] 过程正文对比度（BUG-0014）')
{
  const css = read('src/packages/ui-renderer/ui/styles/legacy/tokens.css')
  const views = read('src/packages/ui-renderer/ui/styles/legacy/views.css')
  check('.entry-note 仍使用 tertiary 色阶', /\.entry-note\s*\{[^}]*var\(--dsc-text-tertiary\)/.test(views))
  check('--dsc-text-tertiary 仍引用 --dsc-text-tertiary-a', /--dsc-text-tertiary\s*:\s*color-mix\([^;]*var\(--dsc-text-tertiary-a\)/.test(css))
  check(
    '首启引导提示使用 tertiary 色阶且容器用卡片底色',
    /\.welcome-setup-hint\s*\{[^}]*var\(--dsc-text-tertiary\)/.test(views) && /\.welcome-setup\s*\{[^}]*var\(--dsc-bg-card\)/.test(views),
  )

  const blockOf = (selector) => {
    const start = css.indexOf(selector)
    if (start < 0) return null
    const open = css.indexOf('{', start)
    let depth = 0
    for (let index = open; index < css.length; index += 1) {
      if (css[index] === '{') depth += 1
      else if (css[index] === '}') {
        depth -= 1
        if (depth === 0) return css.slice(open + 1, index)
      }
    }
    return null
  }
  const valueOf = (block, name) => {
    const matched = new RegExp(`--${name}\\s*:\\s*([^;]+);`).exec(block)
    return matched?.[1].trim() ?? ''
  }
  const parseHex = (text) => {
    const matched = /^#([0-9a-f]{6})$/i.exec(text)
    if (matched === null) return null
    const hex = matched[1]
    return [0, 2, 4].map((at) => parseInt(hex.slice(at, at + 2), 16))
  }
  const luminance = (rgb) => {
    const channels = rgb.map((channel) => {
      const value = channel / 255
      return value <= 0.03928 ? value / 12.92 : Math.pow((value + 0.055) / 1.055, 2.4)
    })
    return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2]
  }
  const ratioOf = (fg, bg) => {
    const left = luminance(fg)
    const right = luminance(bg)
    return (Math.max(left, right) + 0.05) / (Math.min(left, right) + 0.05)
  }

  for (const [name, selector] of [
    ['深色', ':root {'],
    ['浅色', ":root[data-theme='light']"],
    ['claude', ":root[data-theme='claude']"],
  ]) {
    const block = blockOf(selector)
    if (block === null) {
      check(`${name}主题块存在`, false)
      continue
    }
    const base = parseHex(valueOf(block, 'dsc-base'))
    const page = parseHex(valueOf(block, 'dsc-neutral-page'))
    const alphaText = valueOf(block, 'dsc-text-tertiary-a')
    const alpha = Number.parseFloat(alphaText) / 100
    if (base === null || page === null || !Number.isFinite(alpha)) {
      check(`${name}主题色阶可解析`, false, `${valueOf(block, 'dsc-base')} / ${valueOf(block, 'dsc-neutral-page')} / ${alphaText}`)
      continue
    }
    const mixed = base.map((channel, index) => Math.round(channel * alpha + page[index] * (1 - alpha)))
    const ratio = ratioOf(mixed, page)
    check(`${name}主题过程正文对比度 ≥ 4.5:1`, ratio >= 4.5, `${ratio.toFixed(2)}:1`)
  }
}

console.log('[7] TUI 跨端补壳')
{
  const home = read('src/packages/tui/app/Home.tsx')
  const app = read('src/packages/tui/app/App.tsx')
  const modelSetup = read('src/packages/tui/app/model-setup.ts')
  const approvalCard = read('src/packages/tui/app/ApprovalCard.tsx')
  const rawBackend = read('src/packages/tui/app/raw-backend.ts')
  check('TUI 首页接上首启模型引导', home.includes('modelSetupHint') && app.includes('modelSetupOf') && app.includes('setup={modelSetup}'))
  check('TUI 引导与桌面同口径（无端点/缺 Key/缺模型）', modelSetup.includes("'no-provider'") && modelSetup.includes("'no-key'") && modelSetup.includes("'no-model'"))
  check('TUI 引导指向 /settings 与 /doctor', modelSetup.includes('/settings') && modelSetup.includes('/doctor'))
  check('TUI 审批卡支持数字备选键 1/2/3/4', approvalCard.includes('[y/1]') && app.includes("digitInput === '1'") && rawBackend.includes("char === '1'"))
  check('TUI 硬地板只接受拒绝键，且保留只读的差异展开', app.includes("approval.hardline === true") && rawBackend.includes("char === 'n' || char === '4'") && app.includes("approvalAction === 'approval.toggleDiff'"))
  check('TUI 错误人话化贯穿布局/选区/搜索', read('src/packages/tui/app/entry-visual-lines.ts').includes('displayTextOf(entry)') && read('src/packages/tui/app/scroll-model.ts').includes('displayTextOf(entry)'))
}

console.log('')
console.log(failures === 0 ? `ALL PASS ${String(passes)} 项` : `FAIL ${String(failures)} 项 / 共 ${String(passes + failures)} 项`)
process.exit(failures === 0 ? 0 : 1)
