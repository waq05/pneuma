/**
 * 打包产物的媒体卡实机冒烟：真起 `Pneuma.exe`、真调 `display_media`、真解码出图。
 *
 * 为什么单独一支：打包后跑的是 `resources/dsc-core` 里那份内核与插件包，和 dev 的
 * `lib/` 不是一批文件；`desktop/shots/_verify-media-display.mjs` 验的是构建产物里的工具
 * 与卡片（import `lib/`、写会话记录），证不了「打包件里 media-view 挂上了、卡片画得出来」。
 *
 * 做法：一次性 HOME + 本地假 OpenAI 端点，第一轮返回一次 `display_media` 工具调用、第二轮
 * 返回正文；界面里逐层点开折叠（整轮过程 → 过程组「已显示媒体」→ 工具卡），等 `<img>`
 * 真解码出像素再取证据；最后点开设置页，确认「通用」页末尾有 `media-view` 的「媒体显示」那一段
 * （2026-12-04 起它不再单占左栏一格，声明了 `parent: 'general'`）。
 *
 * 判据（10 条）：首屏起得来 / 输入框可写 / 假端点收到两轮请求 / 回复渲染 / 媒体卡 `<img>`
 * `naturalWidth > 0` / 图走同源附件地址 / 卡片是 `.tc-media` 形态 / 无错误条目 / 设置页点得开 /
 * 设置页（默认的「通用」页）里有「媒体显示」那一段。
 *
 * 运行：
 *   node desktop/shots/_verify-media-packaged.mjs
 *   DSC_PKG_EXE=D:/pneuma-pkg/win-unpacked/Pneuma.exe node desktop/shots/_verify-media-packaged.mjs
 *   不传 `DSC_PKG_EXE` 时打 `desktop/dist/win-unpacked/Pneuma.exe`（仓库内刚打出来的那份）。
 * 产物：`desktop/shots/out/_pkg-media-chat.png`、`_pkg-media-settings.png`（截图不进版本控制）。
 */
process.on('unhandledRejection', (e) => { console.log('FAIL 未处理异常: ' + String(e).slice(0, 400)) })

import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const shots = dirname(fileURLToPath(import.meta.url))
const root = resolve(shots, '../..')
const EXE = process.env.DSC_PKG_EXE ?? join(root, 'desktop/dist/win-unpacked/Pneuma.exe')
const CWD = dirname(EXE)
const OUT = join(shots, 'out')
const SRC_PNG = join(root, 'desktop/build/icon.png')
const home = join(tmpdir(), 'numa-pkg-verify-home')
const dsc = join(home, '.dsc')
const work = join(home, 'work')
const pngPath = join(work, 'sample.png')
const apiPort = 18993
const debugPort = 9383
const REPLY = '图片已经放到会话里了，你看一眼。'

rmSync(home, { recursive: true, force: true })
mkdirSync(join(dsc, 'sessions'), { recursive: true })
mkdirSync(join(dsc, 'usage'), { recursive: true })
mkdirSync(work, { recursive: true })
mkdirSync(OUT, { recursive: true })
copyFileSync(SRC_PNG, pngPath)

writeFileSync(join(dsc, 'config.yaml'), [
  'default:', '  provider: fake', '  model: fake-code', 'providers:', '  fake:',
  '    displayName: 自检假端点',
  '    baseURL: http://127.0.0.1:' + String(apiPort) + '/v1',
  '    apiKeyEnv: DSC_FAKE_KEY',
  '    models:', '      - id: fake-code', '        name: Fake Code',
  '        contextWindow: 128000', '        maxTokens: 4096', '',
].join('\n'))

// ── 1. 最简假端点：先给一次 display_media 工具调用，拿到工具结果后给正文 ──────────
let calls = 0
const server = createServer((req, res) => {
  const url = (req.url ?? '').split('?')[0]
  if (req.method === 'GET' && url.endsWith('/models')) {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ object: 'list', data: [{ id: 'fake-code', object: 'model' }] }))
    return
  }
  if (req.method !== 'POST' || !url.endsWith('/chat/completions')) {
    res.writeHead(404, { 'content-type': 'text/plain' }).end('fake')
    return
  }
  const chunks = []
  req.on('data', (c) => chunks.push(c))
  req.on('end', () => {
    calls += 1
    const body = Buffer.concat(chunks).toString('utf8')
    const hasToolResult = /"role"\s*:\s*"tool"/.test(body)
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' })
    const emit = (p) => res.write('data: ' + JSON.stringify(p) + '\n\n')
    const delta = (patch, finish = null) => emit({ choices: [{ delta: patch, finish_reason: finish }] })
    delta({ role: 'assistant', content: '' })
    if (!hasToolResult) {
      delta({ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'display_media', arguments: '' } }] })
      delta({ tool_calls: [{ index: 0, function: { arguments: JSON.stringify({ sources: [pngPath] }) } }] })
      delta({}, 'tool_calls')
    } else {
      for (const piece of REPLY.match(/.{1,4}/gu)) delta({ content: piece })
      delta({}, 'stop')
    }
    emit({ choices: [{ delta: {}, finish_reason: null }], usage: { prompt_tokens: 40, completion_tokens: 16 } })
    res.write('data: [DONE]\n\n')
    res.end()
  })
})
server.listen(apiPort, '127.0.0.1')

// ── 2. 隔离 HOME + 起打包产物 ──────────────────────────────────────────────────
const env = {
  ...process.env, DSC_HOME: dsc, USERPROFILE: home, HOME: home,
  DSC_FAKE_KEY: 'sk-selfcheck-fake', DSC_DESKTOP_USER_DATA: join(home, 'electron-userdata'),
}
delete env.ELECTRON_RUN_AS_NODE
delete env.DSC_FFMPEG

const app = spawn(EXE, ['--remote-debugging-port=' + String(debugPort), '--disable-background-timer-throttling', '--disable-renderer-backgrounding'], { cwd: CWD, env, stdio: ['ignore', 'pipe', 'pipe'] })
let log = ''
app.stdout.on('data', (d) => { log += String(d) })
app.stderr.on('data', (d) => { log += String(d) })

const bail = (code, why) => {
  console.log('FAIL ' + why + (log ? '  <- ' + log.slice(-400) : ''))
  try { app.kill() } catch {}
  try { server.close() } catch {}
  setTimeout(() => process.exit(code), 200)
}
// 硬看门狗：CDP 卡住时别把会话拖死
const watchdog = setTimeout(() => bail(2, '探针 150 秒没跑完'), 150_000)
watchdog.unref()

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let ws = null
let seq = 0
const pending = new Map()
const send = (method, params) => {
  seq += 1
  const promise = new Promise((resolve2, reject) => { pending.set(seq, { resolve: resolve2, reject }); ws.send(JSON.stringify({ id: seq, method, params })) })
  promise.catch(() => {})
  return promise
}
let connected = false
for (let i = 0; i < 100 && !connected; i += 1) {
  try {
    const list = await (await fetch('http://127.0.0.1:' + String(debugPort) + '/json/list')).json()
    const page = (list ?? []).find((p) => p.type === 'page' && String(p.url).startsWith('http'))
    if (page !== undefined) {
      ws = new WebSocket(page.webSocketDebuggerUrl)
      await new Promise((resolve2, reject) => { ws.addEventListener('open', resolve2, { once: true }); ws.addEventListener('error', reject, { once: true }) })
      ws.addEventListener('message', (event) => {
        try {
          const msg = JSON.parse(String(event.data))
          const waiter = pending.get(msg.id)
          if (waiter === undefined) return
          pending.delete(msg.id)
          if (msg.error) waiter.reject(new Error(JSON.stringify(msg.error)))
          else waiter.resolve(msg.result)
        } catch {}
      })
      await send('Runtime.enable')
      await send('Page.enable')
      connected = true
    }
  } catch {}
  if (!connected) await sleep(700)
}
if (!connected) bail(1, '连不上打包产物：' + EXE)

const evaluate = async (expression) => {
  const result = await send('Runtime.evaluate', { expression: '(async () => { ' + expression + ' })()', awaitPromise: true, returnByValue: true })
  if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails).slice(0, 800))
  return result.result?.value
}
const shotTo = async (file) => {
  const shot = await send('Page.captureScreenshot', { format: 'png' })
  writeFileSync(file, Buffer.from(shot.data, 'base64'))
  return file
}
await send('Emulation.setDeviceMetricsOverride', { width: 1423, height: 900, deviceScaleFactor: 1, mobile: false })
await send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {})

// ── 3. 首屏 + 发一句话 ────────────────────────────────────────────────────────
const welcome = await evaluate(`
  const wait = (ms) => new Promise((r) => setTimeout(r, ms))
  for (let i = 0; i < 120; i += 1) { if (document.querySelector('.welcome') !== null) return true; await wait(250) }
  return false
`)

const typed = await evaluate(`
  const wait = (ms) => new Promise((r) => setTimeout(r, ms))
  const pick = () => document.querySelector('textarea') ?? document.querySelector('[contenteditable="true"]') ?? document.querySelector('[role="textbox"]')
  let el = pick()
  for (let i = 0; i < 80 && el === null; i += 1) { await wait(150); el = pick() }
  if (el === null) return { ok: false }
  el.focus()
  const text = '把这张图放到会话里看看'
  if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
    const setter = Object.getOwnPropertyDescriptor(el.constructor.prototype, 'value').set
    setter.call(el, text)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  } else {
    el.textContent = text
    el.dispatchEvent(new InputEvent('input', { bubbles: true, data: text }))
  }
  return { ok: true, value: el.value ?? el.textContent }
`)
if (typed?.ok !== true) bail(1, '没找到可写入的输入框')

const key = { windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, key: 'Enter', code: 'Enter', text: '\r' }
await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...key })
await send('Input.dispatchKeyEvent', { type: 'char', ...key })
await send('Input.dispatchKeyEvent', { type: 'keyUp', ...key })

const replyShown = await evaluate(`
  const wait = (ms) => new Promise((r) => setTimeout(r, ms))
  for (let i = 0; i < 200; i += 1) {
    if (document.body.innerText.includes(${JSON.stringify(REPLY.slice(0, 5))})) return true
    await wait(250)
  }
  return false
`)
await sleep(700)

// ── 4. 三层折叠（整轮过程 → 过程组 → 工具卡）逐层点开，点一次查一次图 ──────────
let expandLog = []
let mediaCount = 0
for (let round = 0; round < 4 && mediaCount === 0; round += 1) {
  const step = await evaluate(`
    const wait = (ms) => new Promise((r) => setTimeout(r, ms))
    const clickIfClosed = (el, closedAttr) => {
      if (el === null || el === undefined) return false
      const closed = closedAttr === 'aria'
        ? el.getAttribute('aria-expanded') !== 'true'
        : el.getAttribute('data-open') === null
      if (!closed) return false
      el.click()
      return true
    }
    const fold = document.querySelector('.turn-fold')
    const group = [...document.querySelectorAll('button.step-fold')].find((n) => (n.textContent ?? '').includes('已显示媒体'))
    const head = [...document.querySelectorAll('span.tool-click')].find((n) => (n.textContent ?? '').includes('display_media'))
    const clicked = [clickIfClosed(fold, 'data'), clickIfClosed(group, 'data'), clickIfClosed(head, 'aria')]
    await wait(1200)
    return {
      clicked,
      media: [...document.querySelectorAll('img')].map((n) => ({ src: String(n.currentSrc || n.src), w: n.naturalWidth, h: n.naturalHeight })).filter((i) => i.src.includes('/api/attachments/')),
      hasGroup: group !== undefined,
      hasHead: head !== undefined,
    }
  `)
  expandLog.push({ round, clicked: step.clicked, hasGroup: step.hasGroup, hasHead: step.hasHead, media: step.media.length })
  mediaCount = (step.media ?? []).length
  if (mediaCount === 0) await sleep(600)
}

// 图片是异步解码的：等它真出像素再取证据
const imgLoaded = await evaluate(`
  const wait = (ms) => new Promise((r) => setTimeout(r, ms))
  for (let i = 0; i < 40; i += 1) {
    const ok = [...document.querySelectorAll('img')].some((n) => String(n.currentSrc || n.src).includes('/api/attachments/') && n.naturalWidth > 0)
    if (ok) return true
    await wait(200)
  }
  return false
`)

const chat = await evaluate(`
  const imgs = [...document.querySelectorAll('img')].map((n) => ({ src: String(n.currentSrc || n.src), w: n.naturalWidth, h: n.naturalHeight }))
  const errs = [...document.querySelectorAll('.entry-system')].map((n) => n.innerText).filter((t) => /失败|错误|failed/i.test(t))
  return {
    text: document.body.innerText.slice(0, 2000),
    media: imgs.filter((i) => i.src.includes('/api/attachments/')),
    errors: errs.slice(0, 3),
    hasMediaCardClass: document.querySelector('.tc-media') !== null,
  }
`)
const chatShot = await shotTo(join(OUT, '_pkg-media-chat.png'))

// ── 5. 设置页：默认页（「通用」）末尾有 media-view 的「媒体显示」一段才算包真挂上了 ──
const settings = await evaluate(`
  const wait = (ms) => new Promise((r) => setTimeout(r, ms))
  const hit = [...document.querySelectorAll('button, a, [role="button"], li')].find((n) => (n.textContent ?? '').trim() === '设置')
  if (hit === undefined) return { clicked: false }
  hit.click()
  for (let i = 0; i < 60; i += 1) { await wait(200); if (document.querySelector('.welcome') === null && document.body.innerText.length > 150) break }
  await wait(900)
  const text = document.body.innerText
  return { clicked: true, hasSection: text.includes('媒体显示'), text: text.slice(0, 800) }
`)
const settingsShot = await shotTo(join(OUT, '_pkg-media-settings.png'))

let failed = 0
const check = (name, ok, detail) => {
  console.log((ok ? '  ok  ' : 'FAIL  ') + name + (ok ? '' : '  <- ' + String(detail)))
  if (!ok) failed += 1
}
console.log('  打包产物：' + EXE)
console.log('  展开轨迹: ' + JSON.stringify(expandLog))
check('首屏起来了（.welcome 在）', welcome === true, 'welcome 没出现')
check('输入框能写入', typed?.ok === true && String(typed?.value ?? '').length > 0, JSON.stringify(typed))
check('假端点收到请求（工具调用 → 二次回复）', calls >= 2, String(calls))
check('助手回复渲染出来', replyShown === true, '回复没出现')
check('会话区出现真媒体卡（<img> 解码成功）', imgLoaded === true && (chat.media ?? []).length >= 1 && (chat.media ?? []).every((i) => i.w > 0), JSON.stringify(chat.media))
check('媒体卡走同源附件地址', (chat.media ?? []).some((i) => i.src.includes('/api/attachments/')), JSON.stringify(chat.media))
check('工具卡是媒体形态（.tc-media 在）', chat.hasMediaCardClass === true, String(chat.hasMediaCardClass))
check('没有错误条目', (chat.errors ?? []).length === 0, JSON.stringify(chat.errors))
check('设置页点得开', settings?.clicked === true, JSON.stringify(settings).slice(0, 300))
check('设置页里能看到「媒体显示」那一段（media-view 挂上了，画在通用页末尾）', settings?.hasSection === true, String(settings?.text ?? '').slice(0, 400))
console.log('  截图: ' + chatShot)
console.log('  截图: ' + settingsShot)

clearTimeout(watchdog)
try { app.kill() } catch {}
try { server.close() } catch {}
await sleep(500)
console.log('')
console.log(failed === 0 ? '打包产物媒体冒烟：全部通过' : '打包产物媒体冒烟：' + String(failed) + ' 条失败')
process.exit(failed === 0 ? 0 : 1)
