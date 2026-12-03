/**
 * 手机档媒体显示的现场探针：390×844 视口里，真卡片、真图、真播放、真灯箱。
 *
 * 与 `_verify-media-display.mjs` 的分工：那张验的是桌面宽屏下的卡片契约与播放；
 * 这一张只回答一个问题——**手机宽度下媒体还看不看得见、点得开**。
 *
 * ## 为什么用 CDP 的设备模拟，而不是真手机
 *
 * 手机远程页伺服的是**同一份壳产物**（`src/packages/remote/index.ts:37-42`），
 * 宽度断点只认视口宽（没有 UA 嗅探）。所以 `Emulation.setDeviceMetricsOverride`
 * 把视口钉成 390×844 之后，跑的就是手机那一档 CSS 与 JS 分支（`styles.css:2078`
 * 的 ≤860px 与 `:2152` 的 ≤560px）。
 *
 * **测不到的一处**（写在这里，免得下一个人以为验过）：真手机没有 `dock` 方法
 * （`src/packages/remote/index.ts:16-18`），`read` 读图卡取不到像素，改由 read 附带的
 * `card:'media'` presentation 显示。那条分支的卡片选择规则由单测覆盖
 * （`ui-transcript` 的 factory spec，按 `getHostNative().available` 分桌面/手机两档），
 * 这台 Electron 窗口里 native 桥恒可用，模拟不出来。
 *
 * 运行：node desktop/shots/_verify-media-mobile.mjs
 * 产物：desktop/shots/_media-mobile.png（图片卡 + 视频卡）、_media-mobile-lightbox.png（点开的灯箱）
 *       （隔离 HOME 在 desktop/shots/_verify-media-mobile-home，跑完删）
 *
 * 前提：`pnpm run build`、`pnpm run build:ui`、`pnpm --dir desktop build` 已跑过。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { deflateSync } from 'node:zlib'
import {
  assert,
  connectCdp,
  counts,
  finish,
  launchDesktop,
  makeHome,
  pollPage,
  requireScene,
  teardown,
} from './_probe-kit.mjs'

const shots = dirname(fileURLToPath(import.meta.url))
const root = resolve(shots, '../..')
const debugPort = 9379

/** 手机基准视口（与 `docs/development-log.md:3551` 的浏览器走查同一档）。 */
const PHONE_W = 390
const PHONE_H = 844

const home = makeHome({
  shots,
  name: '_verify-media-mobile-home',
  dirs: ['sessions/demo', 'usage', 'attachments/v1/objects'],
  config: [
    'default:',
    '  provider: fake',
    '  model: fake-mobile',
    'providers:',
    '  fake:',
    '    displayName: 自检假端点',
    '    baseURL: http://127.0.0.1:18998/v1',
    '    apiKeyEnv: DSC_FAKE_KEY',
    '    models:',
    '      - id: fake-mobile',
    '        name: Fake Mobile',
    '        contextWindow: 128000',
    '        maxTokens: 4096',
    '',
  ].join('\n'),
  settings: {
    defaultPolicy: 'full-access',
    ui: { toolDefaultOpen: true, collapseTiming: 'next-input' },
  },
})

// ── 样本：一张真 PNG + 一段真视频（优先 NUMA_SAMPLE_VIDEO） ────────────────────

const crcTable = (() => {
  const table = new Int32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c
  }
  return table
})()
function crc32(buf) {
  let c = 0xffffffff
  for (const byte of buf) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}
function gradientPng(width, height) {
  const stride = width * 3 + 1
  const raw = Buffer.alloc(stride * height)
  for (let y = 0; y < height; y += 1) {
    const row = y * stride
    for (let x = 0; x < width; x += 1) {
      raw[row] = 0
      raw[row + 1 + x * 3] = Math.round((x / (width - 1)) * 255)
      raw[row + 2 + x * 3] = Math.round((y / (height - 1)) * 255)
      raw[row + 3 + x * 3] = 128
    }
  }
  const chunk = (type, data) => {
    const length = Buffer.alloc(4)
    length.writeUInt32BE(data.length, 0)
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(body), 0)
    return Buffer.concat([length, body, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

let videoNote = ''
function pickVideoSample() {
  const fromEnv = process.env['NUMA_SAMPLE_VIDEO']
  if (typeof fromEnv === 'string' && fromEnv !== '' && existsSync(fromEnv)) {
    videoNote = `NUMA_SAMPLE_VIDEO：${fromEnv}`
    return { bytes: readFileSync(fromEnv), name: 'jimeng-clip.mp4', real: true }
  }
  const target = join(home.work, 'ffmpeg-sample.mp4')
  try {
    execFileSync('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', 'testsrc=duration=2:size=320x180:rate=10',
      '-pix_fmt', 'yuv420p', '-movflags', '+faststart', target,
    ], { stdio: 'ignore' })
    if (existsSync(target)) {
      videoNote = '本机 ffmpeg 现场生成（2 秒 320×180 h264）'
      return { bytes: readFileSync(target), name: 'ffmpeg-sample.mp4', real: true }
    }
  } catch {
    // 没有 ffmpeg：下面标「播放断言跳过」，不冒充通过。
  }
  videoNote = '本机没有 ffmpeg 且没给 NUMA_SAMPLE_VIDEO：播放断言跳过'
  return { bytes: Buffer.alloc(0), name: 'none.mp4', real: false }
}

const PNG_W = 480
const PNG_H = 320
const imagePath = join(home.work, 'mobile-sample.png')
writeFileSync(imagePath, gradientPng(PNG_W, PNG_H))
const imageBytes = readFileSync(imagePath)

const video = pickVideoSample()
const videoPath = join(home.work, video.name)
if (video.real) writeFileSync(videoPath, video.bytes)

// ── 真调工具（import 构建产物） ────────────────────────────────────────────────

process.env['DSC_HOME'] = home.dsc
process.env['HOME'] = home.home
process.env['USERPROFILE'] = home.home
const { createDisplayMediaTool } = await import(pathToFileURL(resolve(root, 'lib/packages/media-view/tools.js')).href)
const { createReadTool } = await import(pathToFileURL(resolve(root, 'lib/core/tools/fs-tools.js')).href)

/** 工具上下文：只要 cwd / signal / 会话身份。 */
function toolContext() {
  const controller = new AbortController()
  return { cwd: home.work, signal: controller.signal, sessionId: 'media-mobile', sessionPath: join(home.dsc, 'sessions/demo/media-mobile.jsonl') }
}

const displayTool = createDisplayMediaTool()
const imageRun = await displayTool.run({ sources: [imagePath] }, toolContext())
const videoRun = video.real ? await displayTool.run({ sources: [videoPath] }, toolContext()) : null
const readRun = await createReadTool().run({ path: imagePath }, toolContext())

const imageItems = imageRun.presentation?.result?.items
if (!Array.isArray(imageItems) || imageItems.length !== 1) throw new Error(`图片卡 items 不对：${JSON.stringify(imageRun.presentation)}`)
const imageUrl = String(imageItems[0].url)

// ── Node 侧先钉住「read 也带媒体卡」这条（手机端读图的唯一指望） ────────────────
const readText = typeof readRun === 'string' ? readRun : String(readRun.text)
const readPresentation = typeof readRun === 'string' ? undefined : readRun.presentation
const readCard = readPresentation?.result
process.stdout.write(`[mobile] read 回执：${readText}\n`)
assert(
  'read 读图的回执文案还是那句老话（桌面读图卡靠它识别）',
  new RegExp(`^已加载图片 .*（image/png，${String(imageBytes.length)} 字节），图在附件里。$`).test(readText),
  readText,
)
assert(
  'read 读图额外带了 card=media 的 presentation（手机端靠它显示）',
  readCard?.card === 'media' && readCard?.kind === 'image' && Array.isArray(readCard?.items) && readCard.items.length === 1,
  JSON.stringify(readPresentation),
)
assert(
  'read 那张卡的 url 是同源附件地址、不带 base64',
  /^\/api\/attachments\/[0-9a-f]{64}\?name=/.test(String(readCard?.items?.[0]?.url ?? '')),
  String(readCard?.items?.[0]?.url),
)
assert('read 读到图片时仍然把图给了模型（images 一列没丢）', typeof readRun !== 'string' && Array.isArray(readRun.images) && String(readRun.images[0]).startsWith('data:image/png;base64,'), typeof readRun === 'string' ? 'string output' : String(readRun.images?.[0]?.slice(0, 24)))

// ── 会话记录：display_media 图片 + （有真视频时）display_media 视频 + read ─────
const now = Date.now()
const CALLS = [
  { id: 'call_mobile_image', name: 'display_media', args: { sources: [imagePath] }, text: imageRun.text, presentation: imageRun.presentation },
  ...(videoRun === null
    ? []
    : [{ id: 'call_mobile_video', name: 'display_media', args: { sources: [videoPath] }, text: videoRun.text, presentation: videoRun.presentation }]),
  { id: 'call_mobile_read', name: 'read', args: { path: imagePath }, text: readText, presentation: readPresentation },
]
const sessionPath = join(home.dsc, 'sessions/demo/media-mobile.jsonl')
writeFileSync(
  sessionPath,
  [
    { type: 'meta', id: 'media-mobile', cwd: home.work, createdAt: now - 60000 },
    { type: 'user', text: '手机上给我看看这张图和这段视频。', ts: now - 50000 },
    {
      type: 'assistant',
      text: '',
      reasoning: '',
      toolCalls: CALLS.map((call) => ({ id: call.id, name: call.name, arguments: JSON.stringify(call.args) })),
      ts: now - 49000,
    },
    ...CALLS.map((call) => ({
      type: 'tool',
      callId: call.id,
      name: call.name,
      text: call.text,
      ...(call.presentation === undefined ? {} : { presentation: call.presentation }),
      ts: now - 48000,
    })),
  ]
    .map((line) => JSON.stringify(line))
    .join('\n') + '\n',
)

// ── 起桌面、钉手机视口、开会话 ────────────────────────────────────────────────
const desktop = launchDesktop({ root, home: home.home, dsc: home.dsc, userData: home.userData, debugPort })
const cdp = await connectCdp({ port: debugPort, log: desktop.log })

/** 先把视口钉成手机档，再让页面渲染：断点只看视口宽，所以顺序不能反。 */
await cdp.send('Emulation.setDeviceMetricsOverride', {
  width: PHONE_W,
  height: PHONE_H,
  deviceScaleFactor: 2,
  mobile: true,
})

const PAGE_HELPERS = `
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const stepOpen = () => document.querySelector('.step-fold')?.getAttribute('data-open') === '1'
  const openGroup = () => {
    if (!stepOpen()) {
      for (const head of document.querySelectorAll('.step-fold')) {
        head.dispatchEvent(new MouseEvent('click', { bubbles: true }))
        break
      }
    }
    return stepOpen()
  }
  const openCards = () => {
    let opened = 0
    for (const card of document.querySelectorAll('.tool-card')) {
      if (card.querySelector('.tool-body') !== null) continue
      const head = card.querySelector('.tool-click')
      if (head === null) continue
      head.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      opened += 1
    }
    return opened
  }
  const has = (selector) => document.querySelector(selector) !== null
  const boxOf = (selector) => {
    const node = document.querySelector(selector)
    if (node === null) return null
    const box = node.getBoundingClientRect()
    return { x: Math.round(box.left), y: Math.round(box.top), w: Math.round(box.width), h: Math.round(box.height) }
  }
`

const ready = await requireScene(cdp.evaluate, {
  name: '手机视口里卡片都画出来并且展开着',
  timeoutMs: 90000,
  script: `
    ${PAGE_HELPERS}
    for (let i = 0; i < 120; i += 1) {
      if (typeof window.dsc !== 'undefined' && document.querySelector('.composer textarea') !== null) break
      await wait(250)
    }
    if (typeof window.dsc === 'undefined') return { ok: false, why: 'no window.dsc（preload 没起来）' }
    if ((document.body.dataset.mobileOpened ?? '') !== '1') {
      await window.dsc.invoke('openSession', [${JSON.stringify(sessionPath)}])
      document.body.dataset.mobileOpened = '1'
      await wait(1200)
    }
    openGroup()
    openCards()
    const cards = document.querySelectorAll('.tool-card').length
    const want = ${String(CALLS.length)}
    if (cards >= want) return { ok: true, cards, width: window.innerWidth }
    return { ok: false, cards, want, tail: (document.body.innerText ?? '').slice(-400) }
  `,
})
if (!ready.ok) process.stdout.write(`[mobile] 场景没到位，最后读到 ${JSON.stringify(ready.facts)}\n`)

process.stdout.write(`[mobile] 视频样本：${videoNote}\n`)

// ── 1. 视口确实是手机档，且页面没有横向溢出 ───────────────────────────────────
const viewport = await cdp.evaluate(`
  ${PAGE_HELPERS}
  const root = document.documentElement
  return {
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    scrollWidth: root.scrollWidth,
    clientWidth: root.clientWidth,
    narrow: window.matchMedia('(max-width: 860px)').matches,
    compact: window.matchMedia('(max-width: 560px)').matches,
  }
`)
process.stdout.write(`[mobile] 视口 ${JSON.stringify(viewport)}\n`)
assert('视口被钉成 390 宽', viewport?.innerWidth === PHONE_W, JSON.stringify(viewport))
assert('页面落在手机那一档断点（≤860px 与 ≤560px 都命中）', viewport?.narrow === true && viewport?.compact === true, JSON.stringify(viewport))
assert('整页没有横向溢出（scrollWidth ≤ 390）', (viewport?.scrollWidth ?? 9999) <= PHONE_W, JSON.stringify(viewport))

// ── 2. 图片卡：图解码出来、宽度收在屏幕内 ──────────────────────────────────────
const imageCard = await pollPage(cdp.evaluate, `
  ${PAGE_HELPERS}
  const card = [...document.querySelectorAll('.tool-card')].find((node) => node.querySelector('.tc-media-thumb') !== null)
  if (card === undefined) return { ok: false, why: 'no image card' }
  const img = card.querySelector('.tc-media-thumb img')
  const box = card.querySelector('.tc-media')?.getBoundingClientRect()
  return {
    ok: img !== null && img.complete === true && img.naturalWidth > 0,
    naturalWidth: img?.naturalWidth ?? 0,
    src: img?.getAttribute('src') ?? '',
    badge: card.querySelector('.tc-media-badge')?.textContent?.trim() ?? '',
    cardWidth: Math.round(box?.width ?? 0),
    overflowX: (document.documentElement.scrollWidth ?? 0) > window.innerWidth,
  }
`, { timeoutMs: 30000, intervalMs: 250 })
process.stdout.write(`[mobile] 图片卡 ${JSON.stringify(imageCard.last)}\n`)
assert('图片卡那张图真的解码出来了', imageCard.last?.ok === true, JSON.stringify(imageCard.last))
assert('图片卡宽度收在 390 内（没有把页面撑宽）', (imageCard.last?.cardWidth ?? 9999) <= PHONE_W && imageCard.last?.overflowX === false, JSON.stringify(imageCard.last))
assert('图片卡 src 就是工具给的附件地址', String(imageCard.last?.src ?? '') === imageUrl, `${String(imageCard.last?.src)} vs ${imageUrl}`)

// ── 3. 点开灯箱：铺满视口，Esc 能关 ───────────────────────────────────────────
const lightbox = await cdp.evaluate(`
  ${PAGE_HELPERS}
  const thumb = document.querySelector('.tc-media-thumb')
  if (thumb === null) return { opened: false, why: 'no thumb' }
  thumb.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  await wait(500)
  const candidates = [...document.querySelectorAll('body *')].filter((node) => {
    const style = getComputedStyle(node)
    if (style.position !== 'fixed' || style.display === 'none') return false
    const box = node.getBoundingClientRect()
    return box.width >= window.innerWidth - 2 && box.height >= window.innerHeight - 2
  })
  const overlay = candidates[candidates.length - 1] ?? null
  const img = overlay?.querySelector('img') ?? null
  const box = overlay?.getBoundingClientRect() ?? null
  return {
    opened: overlay !== null,
    size: box === null ? null : { w: Math.round(box.width), h: Math.round(box.height) },
    imgWidth: img?.naturalWidth ?? 0,
    imgBox: img === null ? null : (() => { const b = img.getBoundingClientRect(); return { w: Math.round(b.width), h: Math.round(b.height) } })(),
    imgInside: img === null ? false : (() => { const b = img.getBoundingClientRect(); return b.width <= window.innerWidth + 1 && b.height <= window.innerHeight + 1 })(),
  }
`)
process.stdout.write(`[mobile] 灯箱 ${JSON.stringify(lightbox)}\n`)
assert('点缩略图开出了铺满视口的灯箱（390×844）', lightbox?.opened === true && lightbox?.size?.w === PHONE_W && lightbox?.size?.h === PHONE_H, JSON.stringify(lightbox))
assert('灯箱里的图收在视口内、且真的解码出来了', lightbox?.imgInside === true && (lightbox?.imgWidth ?? 0) > 0, JSON.stringify(lightbox))
await cdp.shot(join(shots, '_media-mobile-lightbox.png'))

const closed = await cdp.evaluate(`
  ${PAGE_HELPERS}
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await wait(500)
  const still = [...document.querySelectorAll('body *')].some((node) => {
    const style = getComputedStyle(node)
    if (style.position !== 'fixed' || style.display === 'none') return false
    const box = node.getBoundingClientRect()
    return box.width >= window.innerWidth - 2 && box.height >= window.innerHeight - 2 && node.querySelector('img') !== null
  })
  return { still }
`)
assert('按 Esc 能把灯箱关掉', closed?.still === false, JSON.stringify(closed))

// ── 4. 视频卡：宽度收在屏幕内、真解出画面 ────────────────────────────────────
if (video.real) {
  const videoCard = await cdp.evaluate(`
    ${PAGE_HELPERS}
    const video = document.querySelector('.tc-media-video')
    if (video === null) return { present: false }
    const box = video.getBoundingClientRect()
    const card = video.closest('.tool-card')
    return {
      present: true,
      width: Math.round(box.width),
      height: Math.round(box.height),
      badge: card.querySelector('.tc-media-badge')?.textContent?.trim() ?? '',
      controls: video.hasAttribute('controls'),
      playsInline: video.hasAttribute('playsinline'),
      src: video.getAttribute('src'),
    }
  `)
  process.stdout.write(`[mobile] 视频卡 ${JSON.stringify(videoCard)}\n`)
  assert('视频卡在手机宽度下不超屏（宽 ≤ 390）', videoCard?.present === true && (videoCard?.width ?? 9999) <= PHONE_W, JSON.stringify(videoCard))
  assert('视频卡高度也没超出屏幕', (videoCard?.height ?? 9999) <= PHONE_H, JSON.stringify(videoCard))
  assert('视频带 controls 与 playsInline（手机上靠它全屏/内联播）', videoCard?.controls === true && videoCard?.playsInline === true, JSON.stringify(videoCard))
  assert('视频卡徽章说「视频 · MP4 …」', /^视频 · MP4 /.test(String(videoCard?.badge ?? '')), String(videoCard?.badge))

  const playing = await pollPage(cdp.evaluate, `
    const video = document.querySelector('.tc-media-video')
    if (video === null) return { ok: false, why: 'no video' }
    if (video.readyState < 2 && document.body.dataset.playTried !== '1') {
      document.body.dataset.playTried = '1'
      video.muted = true
      video.play().catch(() => {})
    }
    return {
      ok: video.readyState >= 2 && video.videoWidth > 0,
      readyState: video.readyState,
      width: video.videoWidth,
      height: video.videoHeight,
      duration: Number.isFinite(video.duration) ? Math.round(video.duration * 10) / 10 : null,
      error: video.error === null ? null : video.error.code,
    }
  `, { timeoutMs: 30000, intervalMs: 300 })
  process.stdout.write(`[mobile] 播放状态 ${JSON.stringify(playing.last)}\n`)
  assert('视频在手机视口里真的解出了画面（readyState ≥ 2 且 videoWidth > 0）', playing.last?.ok === true, JSON.stringify(playing.last))
  assert('视频时长与样本一致（> 0 秒）', (playing.last?.duration ?? 0) > 0, JSON.stringify(playing.last))
} else {
  process.stdout.write('[mobile] 没有真视频，视频卡断言跳过\n')
}

// ── 5. 拍一张「图片卡 + 视频卡同框」的手机截图 ────────────────────────────────
const shotReady = await cdp.evaluate(`
  ${PAGE_HELPERS}
  await wait(600)
  openCards()
  document.activeElement?.blur()
  await wait(300)
  const first = [...document.querySelectorAll('.tool-card')].find((node) => node.querySelector('.tc-media') !== null)
  first?.scrollIntoView({ block: 'start' })
  await wait(400)
  return { thumb: boxOf('.tc-media-thumb'), video: boxOf('.tc-media-video'), width: window.innerWidth }
`)
process.stdout.write(`[mobile] 拍照准备 ${JSON.stringify(shotReady)}\n`)
assert('拍照时视口仍是 390 宽', shotReady?.width === PHONE_W, JSON.stringify(shotReady))
await cdp.shot(join(shots, '_media-mobile.png'))

// ── 6. 收尾 ────────────────────────────────────────────────────────────────
teardown([cdp, { stop: () => desktop.stop() }, home])
const tally = counts()
process.stdout.write(`[mobile] 截图 desktop/shots/_media-mobile.png 与 _media-mobile-lightbox.png，共 ${String(tally.total)} 条断言\n`)
finish('media-mobile')
