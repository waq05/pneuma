process.on('unhandledRejection', () => {})

/**
 * 交互动效 A+B 的真机复验（2026-12）。
 *
 * 覆盖源码探针证不了的真浏览器计算动画：
 *   1. 点模型 chip / 权限 chip：浮层播 dsc-pop-up-in；点遮罩后保留 180ms 带 data-leaving 播退场再卸载
 *   2. 打开设置：遮罩播 dsc-mask-in、面板播 dsc-modal-in；切页后 settings-body 重挂播 dsc-page-in；
 *      关闭时带 data-leaving 播退场再卸载
 *   3. 点技能页 / 切市场页签 / 返回对话：整页播 dsc-page-in、页签播 dsc-tab-in
 *
 * 运行：node desktop/shots/_verify-interaction-motion.mjs（需先 build / build:ui / desktop build）
 */
import { mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, connectCdp, finish, launchDesktop, makeHome, requireScene, sleep, teardown } from './_probe-kit.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const outDir = join(root, 'desktop', 'shots', 'out')
const debugPort = 9398
const TITLE = '_verify-interaction-motion'
mkdirSync(outDir, { recursive: true })

const home = makeHome({
  shots: join(tmpdir(), 'dsc-interaction-motion'),
  name: 'home',
  dirs: ['sessions', 'usage'],
  config: [
    'default:',
    '  provider: fake',
    '  model: fake-bar',
    'providers:',
    '  fake:',
    '    displayName: 自检假端点',
    '    baseURL: http://127.0.0.1:18998/v1',
    '    apiKeyEnv: DSC_FAKE_KEY',
    '    models:',
    '      - id: fake-bar',
    '        name: Fake Bar',
    '        contextWindow: 128000',
    '        maxTokens: 4096',
    '',
  ].join('\n'),
})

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
  await requireScene(cdp.evaluate, {
    name: '桌面壳画出输入区',
    script: `
      const input = document.querySelector('.composer-model-chip')
      return input !== null ? { ok: true } : { ok: false, html: document.body.innerHTML.slice(0, 200) }
    `,
    timeoutMs: 45000,
  })

  // 1. 模型 chip：进场 + 退场保留 180ms
  const popover = await cdp.evaluate(`
    const wait = (ms) => new Promise((r) => setTimeout(r, ms))
    let chip = null
    for (let i = 0; i < 80; i += 1) {
      chip = document.querySelector('.composer-model-chip')
      if (chip !== null) break
      await wait(100)
    }
    if (chip === null) return { error: 'no model chip' }
    chip.click()
    await wait(40)
    const sheet = document.querySelector('.model-sheet')
    if (sheet === null) return { error: 'model-sheet 没打开' }
    const enter = getComputedStyle(sheet)
    const enterName = enter.animationName
    document.querySelector('.model-anchor .pop-mask')?.click()
    await wait(50)
    const leaving = document.querySelector('.model-sheet')
    const leavingAttr = leaving?.getAttribute('data-leaving') ?? null
    const leavingAnimation = leaving === null ? null : getComputedStyle(leaving).animationName
    await wait(260)
    const gone = document.querySelector('.model-sheet') === null

    // 2. 权限 chip
    document.querySelector('.model-anchor-sheet .model-btn')?.click()
    await wait(40)
    const policy = document.querySelector('.policy-pop')
    if (policy === null) return { enterName, leavingAttr, leavingAnimation, gone, error: 'policy-pop 没打开' }
    const policyAnimation = getComputedStyle(policy).animationName
    document.querySelector('.model-anchor-sheet .pop-mask')?.click()
    await wait(50)
    const policyLeaving = document.querySelector('.policy-pop')?.getAttribute('data-leaving') ?? null
    await wait(260)
    const policyGone = document.querySelector('.policy-pop') === null
    return { enterName, leavingAttr, leavingAnimation, gone, policyAnimation, policyLeaving, policyGone }
  `)
  assert('模型浮层播 dsc-pop-up-in', String(popover.enterName).includes('dsc-pop-up-in'), JSON.stringify(popover))
  assert('模型浮层关闭后先挂 data-leaving 播退场、再卸载', popover.leavingAttr === '1' && String(popover.leavingAnimation).includes('dsc-pop-up-out') && popover.gone === true, JSON.stringify(popover))
  assert('权限浮层播 dsc-pop-up-in 并带退场', String(popover.policyAnimation).includes('dsc-pop-up-in') && popover.policyLeaving === '1' && popover.policyGone === true, JSON.stringify(popover))

  // 3. 设置弹窗：遮罩 + 面板进场、切页重挂、退场
  const settings = await cdp.evaluate(`
    const wait = (ms) => new Promise((r) => setTimeout(r, ms))
    window.dispatchEvent(new CustomEvent('shell.settings.open'))
    for (let i = 0; i < 60; i += 1) {
      if (document.querySelector('.settings') !== null) break
      await wait(100)
    }
    const mask = document.querySelector('.settings-mask')
    const panel = document.querySelector('.settings')
    if (mask === null || panel === null) return { error: '设置面板没打开' }
    const maskAnimation = getComputedStyle(mask).animationName
    const panelAnimation = getComputedStyle(panel).animationName
    const navItems = [...document.querySelectorAll('.settings-nav-item')]
    const target = navItems.find((el) => el.getAttribute('aria-label') === null && !el.classList.contains('on')) ?? navItems[1]
    target?.click()
    await wait(40)
    const body = document.querySelector('.settings-body')
    const head = document.querySelector('.settings-head-text')
    const bodyAnimation = body === null ? null : getComputedStyle(body).animationName
    const headAnimation = head === null ? null : getComputedStyle(head).animationName
    const headTitle = head?.textContent ?? ''
    await wait(200)
    return { maskAnimation, panelAnimation, bodyAnimation, headAnimation, headTitle, switched: target !== undefined }
  `)
  assert('设置遮罩淡入 + 面板 dsc-modal-in', String(settings.maskAnimation).includes('dsc-mask-in') && String(settings.panelAnimation).includes('dsc-modal-in'), JSON.stringify(settings))
  assert('设置切页后正文/标题播 dsc-page-in', settings.switched === true && String(settings.bodyAnimation).includes('dsc-page-in') && String(settings.headAnimation).includes('dsc-page-in'), JSON.stringify(settings))
  await cdp.shot(join(outDir, 'interaction-settings.png'))

  const settingsClose = await cdp.evaluate(`
    const wait = (ms) => new Promise((r) => setTimeout(r, ms))
    document.querySelector('.settings-head .icon-btn')?.click()
    await wait(50)
    const mask = document.querySelector('.settings-mask')
    const attr = mask?.getAttribute('data-leaving') ?? null
    const panelAnimation = mask === null ? null : getComputedStyle(mask.querySelector('.settings')).animationName
    await wait(260)
    return { attr, panelAnimation, gone: document.querySelector('.settings-mask') === null }
  `)
  assert('设置弹窗关闭带 data-leaving 播退场后卸载', settingsClose.attr === '1' && String(settingsClose.panelAnimation).includes('dsc-modal-out') && settingsClose.gone === true, JSON.stringify(settingsClose))

  // 4. 技能页 / 市场页签 / 返回对话
  const pages = await cdp.evaluate(`
    const wait = (ms) => new Promise((r) => setTimeout(r, ms))
    const nav = [...document.querySelectorAll('.nav-item')].find((el) => el.textContent?.includes('技能'))
    if (nav === undefined) return { error: '没找到技能入口' }
    nav.click()
    for (let i = 0; i < 40; i += 1) {
      if (document.querySelector('.skills') !== null) break
      await wait(100)
    }
    const skills = document.querySelector('.skills')
    if (skills === null) return { error: '技能页没打开' }
    const pageAnimation = getComputedStyle(skills).animationName
    const tabs = [...document.querySelectorAll('.skills-tabs button')]
    tabs[1]?.click()
    await wait(40)
    const list = document.querySelector('.skills-list')
    const tabAnimation = list === null ? null : getComputedStyle(list).animationName
    await wait(200)
    const navBack = [...document.querySelectorAll('.nav-item')].find((el) => el.textContent?.includes('技能'))
    navBack?.click()
    await wait(60)
    const chatWrap = document.querySelector('.chat-wrap')
    const chatAnimation = chatWrap === null ? null : getComputedStyle(chatWrap).animationName
    await wait(240)
    // 入场动画结束（200ms）后滚动容器上不许留下 translate：有残留会把 .chat 变成
    // absolute 后代的包含块，「回到底部」胶囊会随内容滚走（2026-12-20 报障）。
    const chat = document.querySelector('.chat-wrap > .chat')
    const chatTranslate = chat === null ? null : getComputedStyle(chat).translate
    const wrapTranslate = chatWrap === null ? null : getComputedStyle(chatWrap).translate
    return { pageAnimation, tabAnimation, chatAnimation, chatTranslate, wrapTranslate }
  `)
  assert('技能页入场播 dsc-page-in', String(pages.pageAnimation).includes('dsc-page-in'), JSON.stringify(pages))
  assert('技能页签切换播 dsc-tab-in', String(pages.tabAnimation).includes('dsc-tab-in'), JSON.stringify(pages))
  assert('返回对话正文播 dsc-tab-in（挂在 .chat-wrap）', String(pages.chatAnimation).includes('dsc-tab-in'), JSON.stringify(pages))
  assert('入场动画收尾后 .chat 没有 translate 残留', pages.chatTranslate === 'none' && pages.wrapTranslate === 'none', JSON.stringify(pages))

  await sleep(150)
  await cdp.shot(join(outDir, 'interaction-page.png'))
} catch (error) {
  assert('探针未抛异常', false, error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : String(error))
  process.stdout.write(`[诊断] 桌面日志尾部：\n${desktop.log().slice(-2000)}\n`)
} finally {
  teardown([cdp, desktop, home])
  finish(TITLE)
}
