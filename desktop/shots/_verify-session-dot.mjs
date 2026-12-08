process.on('unhandledRejection', () => {})

/**
 * 会话行状态点的真机复验（2026-12-06）。
 *
 * 要证的是三件源码探针证不了的事：
 *   1. 「在跑」在真桌面里画的是转圈（`.session-spoke`），不是一个会呼吸的圆点；
 *   2. 尺寸来自真实布局：槽 16×14、转圈 14×14，而不是源码里的字面量；
 *   3. 动画真的在跑（spin + dash 两条 CSS 动画），不是一条静态弧。
 *
 * 为什么只验「运行中」这一态：四态里的另外三态（等审批 / 完成未读 / 失败）
 * 都走同一套 `.session-dot` + `.dot::after`，结构由 `ui-sessions` 的单测钉住；
 * 它们各自的真机链路（审批卡、后台收工、后台失败）在别的探针里各测一段，
 * 这里再造一遍会把假端点写成一本剧本。四态视觉对照见 `.tmp-shots/session-dots.png`。
 *
 * 种子会话的意义：新 HOME 里会话列表是空的，而列表刷新依赖宿主推快照的时机
 * （偶发要等几秒）。先种一条历史会话，侧栏首帧就有行，探针不必赌刷新。
 *
 * 运行：node desktop/shots/_verify-session-dot.mjs
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  assert, connectCdp, finish, launchDesktop, makeHome, pollPage, requireScene, sleep, startFakeLlm, teardown,
} from './_probe-kit.mjs'

const root = 'D:/dsc'
const shots = join(root, 'desktop/shots')
const outDir = join(shots, 'out')
const debugPort = 9391
const fakePort = 18999
const TITLE = '_verify-session-dot'

mkdirSync(outDir, { recursive: true })

const home = makeHome({
  shots: join(tmpdir(), 'dsc-session-dot'),
  name: 'home',
  dirs: ['sessions', 'usage'],
  config: [
    'default:', '  provider: fake', '  model: fake-bar', 'providers:', '  fake:',
    '    displayName: 自检假端点',
    `    baseURL: http://127.0.0.1:${String(fakePort)}/v1`,
    '    apiKeyEnv: DSC_FAKE_KEY',
    '    models:', '      - id: fake-bar', '        name: Fake Bar',
    '        contextWindow: 128000', '        maxTokens: 4096', '',
  ].join('\n'),
})

/** 种子：一条历史会话，侧栏首帧就有行（与 `_verify-sidebar-group-icons` 同一口径）。 */
const now = Date.now()
const seedDir = join(home.dsc, 'sessions', home.work.replace(/[\\/:]+/g, '-'))
const seedFile = join(seedDir, 'dot-seed.jsonl')
mkdirSync(seedDir, { recursive: true })
writeFileSync(
  seedFile,
  [
    { type: 'meta', id: 'dot-seed', cwd: home.work, createdAt: now - 3_600_000 },
    { type: 'user', text: '先看看项目结构。', ts: now - 3_500_000 },
    { type: 'assistant', text: '这是项目结构。', reasoning: '', ts: now - 3_400_000 },
  ].map((line) => JSON.stringify(line)).join('\n') + '\n',
)
// 让桌面启动时直接恢复这条会话：这样「当前会话」就是侧栏里那一行，
// 回合跑起来时状态点长在这条稳定的行上，不必赌列表刷新把新行补进来。
writeFileSync(join(home.dsc, '.last-session'), seedFile)

const fake = await startFakeLlm({ shots, file: '_verify-stream-caret-fake-llm.mjs', port: fakePort })
// 本机的 Chromium 沙箱在探针里起不来（主进程直接 STATUS_BREAKPOINT 退出）：
// 探针又不测沙箱，放开它才能把窗口拉起来。这是探针开关，不是产品默认值。
const desktop = launchDesktop({
  root,
  home: home.home,
  dsc: home.dsc,
  userData: home.userData,
  debugPort,
  extraArgs: ['--no-sandbox'],
  extraEnv: { DSC_UI_QUERY: 'panels=sidebar:320' },
})
const cdp = await connectCdp({ port: debugPort, log: desktop.log })

// 页面里的运行时错误（渲染层崩了会让侧栏整块不画）：先挂收集器，失败时打出来。
await cdp.evaluate(`
  window.__errs = []
  window.addEventListener('error', (event) => window.__errs.push(String(event.message ?? event)))
  window.addEventListener('unhandledrejection', (event) => window.__errs.push('rejection: ' + String(event.reason)))
  return { ok: true }
`)

try {
  // 侧栏种子行：首帧就该有（列表读的是磁盘上的 jsonl）。
  const scene = await requireScene(cdp.evaluate, {
    name: '侧栏画出种子会话行',
    script: `
      const row = document.querySelector('.sess-item')
      return row === null ? { ok: false } : { ok: true, title: row.querySelector('.title')?.textContent ?? '' }
    `,
    timeoutMs: 40000,
  })
  if (!scene.ok) throw new Error('侧栏没画出会话行')

  // 点开种子会话（桌面首帧可能停在空会话上，不在种子那条）。
  const opened = await cdp.evaluate(`
    const row = document.querySelector('.sess-item')
    if (row === null) return { ok: false, why: 'no row' }
    row.click()
    return { ok: true, title: row.querySelector('.title')?.textContent ?? '' }
  `)
  if (!opened?.ok) throw new Error('点不开种子会话')

  const scene1 = await requireScene(cdp.evaluate, {
    name: '会话页打开、输入框可用',
    script: `
      const input = document.querySelector('.composer textarea')
      return input === null ? { ok: false } : { ok: true }
    `,
    timeoutMs: 30000,
  })
  if (!scene1.ok) throw new Error('会话页没打开')

  // 发一条消息：假端点会先吐思考、再吐正文，然后挂住不回 finish——回合停在「进行中」。
  const sent = await cdp.evaluate(`
    const wait = (ms) => new Promise((r) => setTimeout(r, ms))
    const input = document.querySelector('.composer textarea')
    if (input === null) return { sent: false, reason: 'no textarea' }
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set
    setter.call(input, '把行尾改成 CRLF，顺便检查一下循环导入。')
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await wait(120)
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }))
    return { sent: true }
  `)
  assert('消息发出去了', sent?.sent === true, JSON.stringify(sent))

  const scene2 = await requireScene(cdp.evaluate, {
    name: '侧栏出现「在跑」状态点',
    script: `
      const slot = document.querySelector('.sess-item .session-dot.working')
      if (slot !== null) return { ok: true }
      return {
        ok: false,
        rows: document.querySelectorAll('.sess-item').length,
        dots: Array.from(document.querySelectorAll('.session-dot')).map((el) => el.className),
        running: document.querySelectorAll('.turn-status').length,
        sidebarText: String(document.querySelector('.sidebar')?.innerText ?? '').slice(0, 300),
        errs: Array.isArray(window.__errs) ? window.__errs.slice(0, 6) : [],
      }
    `,
    timeoutMs: 20000,
  })
  assert('等在跑状态点出现', scene2.ok, '超时 20s')
  if (!scene2.ok) process.stdout.write(`[诊断] 宿主日志尾部：\n${desktop.log().slice(-1500)}\n`)

  // 量形态：转圈在场、实心点不在场、槽与转圈的尺寸、两条 CSS 动画。
  // 读数一次取完再返回：中间 await 会让侧栏重渲染，旧节点脱轨后 getComputedStyle 全是空串。
  const probe = await cdp.evaluate(`
    const slot = document.querySelector('.sess-item .session-dot.working')
    if (slot === null) return { error: 'no working slot' }
    const svg = slot.querySelector('.session-spoke')
    const dot = slot.querySelector('.dot')
    const slotRect = slot.getBoundingClientRect()
    const anims = svg === null ? [] : Array.from(svg.getAnimations({ subtree: true })).map((a) => a.animationName ?? '')
    const track = svg === null ? null : svg.querySelector('.session-spoke-track')
    const arc = svg === null ? null : svg.querySelector('.session-spoke-arc')
    return {
      hasSpoke: svg !== null,
      hasDot: dot !== null,
      slot: { w: Math.round(slotRect.width), h: Math.round(slotRect.height) },
      spoke: svg === null ? null : { w: svg.getAttribute('width'), h: svg.getAttribute('height') },
      animations: anims.filter((name) => name !== ''),
      color: getComputedStyle(slot).color,
      trackOpacity: track === null ? null : getComputedStyle(track).opacity,
      arcDash: arc === null ? null : getComputedStyle(arc).strokeDasharray,
      ariaLabel: slot.getAttribute('aria-label'),
      title: slot.closest('.sess-item')?.querySelector('.title')?.textContent ?? '',
    }
  `)

  assert('在跑画的是转圈（.session-spoke）', probe?.hasSpoke === true)
  assert('在跑不再画实心点（.dot）', probe?.hasDot === false)
  assert('槽是 16×14', probe?.slot?.w === 16 && probe?.slot?.h === 14, JSON.stringify(probe?.slot))
  // 尺寸读 width/height 属性：rect 会跟着旋转动画一起变（旋转后的包围盒大于 14）。
  assert('转圈是 14×14', probe?.spoke?.w === '14' && probe?.spoke?.h === '14', JSON.stringify(probe?.spoke))
  assert(
    '两条 CSS 动画都在（spin + dash）',
    Array.isArray(probe?.animations)
      && probe.animations.includes('session-spoke-spin')
      && probe.animations.includes('session-spoke-dash'),
    JSON.stringify(probe?.animations),
  )
  assert('转圈颜色是三级灰，不是强调蓝', String(probe?.color) !== 'rgb(86, 134, 254)' && String(probe?.color).length > 0, String(probe?.color))
  assert('轨道 25% 透明（dsh 同款）', Math.abs(Number(probe?.trackOpacity) - 0.25) < 0.01, String(probe?.trackOpacity))
  // dash 在 12→24 之间伸缩，读到的第一段随动画相位变；第二段固定 150。
  const dashParts = String(probe?.arcDash).split(',').map((part) => Number.parseFloat(part))
  assert(
    '弧长是 12→24 伸缩、间隔 150（dsh 同款）',
    dashParts.length === 2 && dashParts[1] === 150 && dashParts[0] >= 11.9 && dashParts[0] <= 24.2,
    String(probe?.arcDash),
  )
  assert('读屏说明是「这个会话正在跑」', String(probe?.ariaLabel).includes('正在跑'), String(probe?.ariaLabel))

  // 截图：等会话行真的可见（不是折叠/空态），把它滚到视口中段，再用窗口原尺寸截整页。
  //
  // 这一步**不记断言**：发消息后宿主会重扫会话列表，这台机器上偶发把侧栏清成空态
  // （与状态点无关的列表刷新时序，另有探针该管）。截不到就跳过，产品判据一条不少。
  const visible = await pollPage(cdp.evaluate, `
    const row = document.querySelector('.sess-item')
    if (row === null) return { ok: false, why: 'no row' }
    row.scrollIntoView({ block: 'center' })
    await new Promise((resolve) => setTimeout(resolve, 200))
    const rect = row.getBoundingClientRect()
    if (rect.height < 8) return { ok: false, why: 'row collapsed', h: Math.round(rect.height) }
    return { ok: true, h: Math.round(rect.height), top: Math.round(rect.top) }
  `, { timeoutMs: 6000 })
  if (visible.ok) {
    await sleep(600)
    const data = await cdp.send('Page.captureScreenshot', { format: 'png' })
    writeFileSync(join(outDir, 'session-dot-working.png'), Buffer.from(data.data, 'base64'))
  } else {
    process.stdout.write(`  skip 截图：这次发消息后侧栏列表被清空（${JSON.stringify(visible.last)}），产品判据不受影响\n`)
  }
} finally {
  teardown([cdp, desktop, fake])
  // Electron 退出要几拍：先等它真的松手，再删临时 HOME（否则 rmSync 会 EPERM）。
  await sleep(1500)
  home.cleanup()
}

finish(TITLE)
