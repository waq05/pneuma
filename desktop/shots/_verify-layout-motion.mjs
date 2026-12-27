process.on('unhandledRejection', () => {})

/**
 * 布局 B + 桌面动效/特效的真机复验（2026-12）。
 *
 * 覆盖源码探针证不了的真实几何/渲染：
 *   1. `.workspace-panels` 把主区与 dock 分成独立圆角面板（gap/padding 4px、radius 12px）
 *   2. 侧栏默认宽 264px；折叠后回到 56px 且 .panel-animating 清理干净
 *   3. 状态胶囊落在顶栏页签行（`.topbar .tabs` 下的 `.sp-host`）
 *   4. 新会话空态画出品牌画布与输入区星光；切到 data-motion=reduced 后星光停止
 *   5. 截图落 `desktop/shots/out/layout-b-*.png`
 *
 * 运行：node desktop/shots/_verify-layout-motion.mjs（需先 build / build:ui / desktop build）
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  assert,
  connectCdp,
  finish,
  launchDesktop,
  makeHome,
  requireScene,
  sleep,
  teardown,
} from './_probe-kit.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const shotsDir = join(root, 'desktop', 'shots')
const outDir = join(shotsDir, 'out')
const debugPort = 9397
const TITLE = '_verify-layout-motion'
mkdirSync(outDir, { recursive: true })

const home = makeHome({
  shots: join(tmpdir(), 'dsc-layout-motion'),
  name: 'home',
  dirs: ['sessions', 'usage'],
  config: [
    'default:',
    '  provider: fake',
    '  model: fake-bar',
    'providers:',
    '  fake:',
    '    displayName: 自检假端点',
    '    baseURL: http://127.0.0.1:18997/v1',
    '    apiKeyEnv: DSC_FAKE_KEY',
    '    models:',
    '      - id: fake-bar',
    '        name: Fake Bar',
    '        contextWindow: 128000',
    '        maxTokens: 4096',
    '',
  ].join('\n'),
})

// 种一条历史会话并设为上次会话：dock 只有 sessionId 非空时才挂，布局 B 的 dock 框需要它。
const now = Date.now()
const seedDir = join(home.dsc, 'sessions', home.work.replace(/[\\/:]+/g, '-'))
const seedFile = join(seedDir, 'layout-seed.jsonl')
mkdirSync(seedDir, { recursive: true })
writeFileSync(
  seedFile,
  [
    { type: 'meta', id: 'layout-seed', cwd: home.work, createdAt: now - 3_600_000 },
    { type: 'user', text: '看一下这个项目的布局。', ts: now - 3_500_000 },
    { type: 'assistant', text: '这是布局检查的种子会话。', reasoning: '', ts: now - 3_400_000 },
  ].map((line) => JSON.stringify(line)).join('\n') + '\n',
)
writeFileSync(join(home.dsc, '.last-session'), seedFile)

const desktop = launchDesktop({
  root,
  home: home.home,
  dsc: home.dsc,
  userData: home.userData,
  debugPort,
  extraArgs: ['--no-sandbox'],
})

let cdp = null
try {
  cdp = await connectCdp({ port: debugPort, log: desktop.log })

  const scene = await requireScene(cdp.evaluate, {
    name: '桌面壳画出独立面板骨架',
    script: `
      const app = document.querySelector('.app')
      const panels = document.querySelector('.workspace-panels')
      const frame = document.querySelector('.main[data-workspace-frame="conversation"]')
      return app !== null && panels !== null && frame !== null
        ? { ok: true }
        : { ok: false, html: document.body.innerHTML.slice(0, 200) }
    `,
    timeoutMs: 45000,
  })
  assert('场景：桌面壳骨架到位', scene.ok, '45s 内没画出 .workspace-panels / conversation frame')
  if (!scene.ok) {
    process.stdout.write(`[诊断] 桌面日志尾部：\n${desktop.log().slice(-1500)}\n`)
    finish(TITLE)
  }

  // 打开种子会话（桌面首帧可能停在空会话上）。
  await cdp.evaluate(`
    const row = document.querySelector('.sess-item')
    if (row !== null) row.click()
    return { clicked: row !== null }
  `)

  const geometry = await cdp.evaluate(`
    const wait = (ms) => new Promise((r) => setTimeout(r, ms))
    await wait(350)
    const app = document.querySelector('.app')
    const panels = document.querySelector('.workspace-panels')
    const main = document.querySelector('.main[data-workspace-frame="conversation"]')
    const dock = document.querySelector('.dock-frame[data-workspace-frame="dock"]')
    const sidebar = document.querySelector('.sidebar')
    const tabs = document.querySelector('.topbar .tabs')
    const statusHost = tabs === null ? null : tabs.querySelector('.sp-host')
    const rootStyle = getComputedStyle(document.documentElement)
    const pStyle = getComputedStyle(panels)
    const mStyle = getComputedStyle(main)
    const dStyle = dock === null ? null : getComputedStyle(dock)
    return {
      motion: document.documentElement.dataset.motion,
      starfield: document.documentElement.dataset.starfield,
      sidebarWidth: Math.round(sidebar.getBoundingClientRect().width),
      panelPadding: pStyle.paddingTop,
      panelGap: pStyle.columnGap,
      panelBg: pStyle.backgroundColor,
      mainBg: mStyle.backgroundColor,
      mainRadius: mStyle.borderTopLeftRadius,
      mainBorder: mStyle.borderTopWidth,
      mainOverflow: mStyle.overflow,
      dockExists: dock !== null,
      dockCollapsed: document.querySelector('.dock')?.classList.contains('collapsed') === true,
      dockRadius: dStyle === null ? null : dStyle.borderTopLeftRadius,
      dockBorder: dStyle === null ? null : dStyle.borderTopWidth,
      statusHost: statusHost !== null,
      sidebarVar: rootStyle.getPropertyValue('--dsc-sidebar-w').trim(),
      errs: window.__errs ?? [],
    }
  `)
  assert('整体动效开关默认 full / 星光默认 on', geometry.motion === 'full' && geometry.starfield === 'on', JSON.stringify(geometry))
  assert('侧栏默认宽 264px（--dsc-sidebar-w 与实测一致）', geometry.sidebarWidth === 264 && geometry.sidebarVar === '264px', `measured=${geometry.sidebarWidth} var=${geometry.sidebarVar}`)
  // dock 收起时 CSS 故意把列间距收为 0（正文面板铺到右沿）；展开时才露出 4px 面板间 gap。
  assert(
    '工作区面板外沿 4px，面板间 gap 按 dock 开合（展开 4px / 收起 0px）',
    geometry.panelPadding === '4px' && geometry.panelGap === (geometry.dockCollapsed ? '0px' : '4px'),
    `padding=${geometry.panelPadding} gap=${geometry.panelGap} collapsed=${geometry.dockCollapsed}`,
  )
  assert('对话面板独立成框：12px 圆角 + 细边框 + 裁切', geometry.mainRadius === '12px' && geometry.mainBorder !== '0px' && geometry.mainOverflow === 'hidden', JSON.stringify(geometry))
  assert('dock 独立成框：12px 圆角 + 细边框', geometry.dockExists && geometry.dockRadius === '12px' && geometry.dockBorder !== '0px', JSON.stringify({ dock: geometry.dockExists, radius: geometry.dockRadius, border: geometry.dockBorder }))
  assert('面板与侧栏有底色层次差（gap 露出侧栏底色）', geometry.panelBg !== geometry.mainBg, `${geometry.panelBg} vs ${geometry.mainBg}`)
  assert('状态胶囊宿主落在顶栏页签行（.topbar .tabs 下的 .sp-host）', geometry.statusHost === true, JSON.stringify({ statusHost: geometry.statusHost }))
  await cdp.shot(join(outDir, 'layout-b-dock.png'))

  // 侧栏折叠：点击收起钮，应立刻加 .panel-animating 并在 ~300ms 后清理；宽度落到 56px。
  const collapse = await cdp.evaluate(`
    const wait = (ms) => new Promise((r) => setTimeout(r, ms))
    const btn = document.querySelector('.rail-toggle')
    if (btn === null) return { ok: false, why: 'no rail-toggle' }
    btn.click()
    await wait(30)
    const during = document.querySelector('.app')?.classList.contains('panel-animating') === true
    const lockVar = document.querySelector('.app')?.style.getPropertyValue('--dsc-panel-lock-w') ?? ''
    await wait(420)
    const after = document.querySelector('.app')?.classList.contains('panel-animating') === true
    const width = Math.round(document.querySelector('.sidebar').getBoundingClientRect().width)
    return { ok: true, during, lockVar, after, width }
  `)
  assert('侧栏折叠期间加 panel-animating + 锁列宽变量', collapse.ok && collapse.during && collapse.lockVar !== '', JSON.stringify(collapse))
  assert('折叠动画结束后清掉 panel-animating、侧栏落到 56px', collapse.ok && collapse.after === false && collapse.width === 56, JSON.stringify(collapse))

  // 展开回侧栏，再新建会话进空态。
  await cdp.evaluate(`
    const btn = document.querySelector('.rail-logo')
    if (btn !== null) btn.click()
    await new Promise((r) => setTimeout(r, 350))
    window.dispatchEvent(new CustomEvent('shell.session.new'))
    return { ok: true }
  `)
  const empty = await requireScene(cdp.evaluate, {
    name: '新会话空态画出品牌画布与输入区星光',
    script: `
      const intro = document.querySelector('.brand-intro-canvas')
      const star = document.querySelector('.composer-starfield')
      const empty = document.querySelector('.thread-main-empty')
      return intro !== null && star !== null && empty !== null
        ? { ok: true, intro: intro.getBoundingClientRect().width, starOpacity: getComputedStyle(star).opacity }
        : { ok: false, intro: intro !== null, star: star !== null, empty: empty !== null }
    `,
    timeoutMs: 20000,
  })
  assert('场景：空态品牌画布 + 星光画布在场', empty.ok, JSON.stringify(empty.facts))

  const effects = await cdp.evaluate(`
    const wait = (ms) => new Promise((r) => setTimeout(r, ms))
    const star = document.querySelector('.composer-starfield')
    const intro = document.querySelector('.brand-intro-canvas')
    const opacityBefore = star === null ? null : getComputedStyle(star).opacity
    const introBox = intro === null ? null : intro.getBoundingClientRect()
    // 切到 reduced（等同设置里关掉动效）→ 星光必须停下并淡出
    document.documentElement.dataset.motion = 'reduced'
    await wait(250)
    const opacityReduced = star === null ? null : getComputedStyle(star).opacity
    const staticPixels = intro === null ? null : intro.toDataURL().length > 100
    document.documentElement.dataset.motion = 'full'
    return {
      opacityBefore,
      opacityReduced,
      introBox: introBox === null ? null : { w: Math.round(introBox.width), h: Math.round(introBox.height) },
      staticPixels,
      canvasReducedMotion: window.matchMedia('(prefers-reduced-motion: reduce)').matches,
    }
  `)
  assert('星光在 full 下可见、reduced 后淡出到 0', effects.opacityBefore !== '0' && effects.opacityReduced === '0', JSON.stringify(effects))
  assert('品牌画布尺寸真实（宽 > 0、高 > 0）且有内容', effects.introBox !== null && effects.introBox.w > 0 && effects.introBox.h > 0 && effects.staticPixels === true, JSON.stringify(effects))
  await sleep(250)
  await cdp.shot(join(outDir, 'layout-b-empty.png'))
} catch (error) {
  assert('探针未抛异常', false, error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : String(error))
  process.stdout.write(`[诊断] 桌面日志尾部：\n${desktop.log().slice(-2000)}\n`)
} finally {
  teardown([cdp, desktop, home])
  finish(TITLE)
}
