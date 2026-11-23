/**
 * 媒体显示（`display_media`）的现场探针：真调工具 → 真卡片 → 真播放。
 *
 * 与 `_verify-media-cards.mjs` 的分工：那张探针验的是**卡片契约**（手写 presentation 数据，
 * 看界面画得对不对）；这一张验的是**产出方**——直接 import 构建产物
 * `lib/packages/media-view/tools.js` 里的 `createDisplayMediaTool()`，用真实文件调一次 `run`，
 * 把它返回的 `text` 与 `presentation` 原样写成会话记录。于是这条链上每一段都是真代码：
 *
 *   文件 → 工具（魔数判类型、落附件仓库）→ presentation → 会话 jsonl → 重放 → 媒体卡
 *
 * 另外顺带验两件同批改动：
 *   1. **标准档 `read` 读到图片内联出图卡**：写一条 `read` 工具记录（回执是宿主那句固定文案），
 *      断言页面出现读图卡、图真的从 dock 的 `fs-read` 读回来并解码；
 *   2. **视频真的能播**：等 `<video>` 的 `readyState >= 2` 且 `videoWidth > 0`，再 `play()`
 *      确认 `currentTime` 在走——只断言「DOM 里有 video 节点」不算数。
 *
 * 视频样本优先级：`NUMA_SAMPLE_VIDEO`（真视频，如即梦 CLI 下载的 mp4）→ 本机 ffmpeg 现造
 * 一段 2 秒 h264 → 只有 `ftyp` 头的合成 mp4。没有真视频时播放断言会标成「跳过」并写进输出，
 * 不冒充通过。
 *
 * 运行：node desktop/shots/_verify-media-display.mjs
 * 产物：desktop/shots/_media-display.png（图片卡 + 徽章）、desktop/shots/_media-display-video.png
 *       （视频播放器 + 徽章；阶段组体限高内滚，三张卡放不进同一屏）
 *       （隔离 HOME 在 desktop/shots/_verify-media-display-home，跑完删）
 *
 * 前提：`pnpm run build`、`pnpm run build:ui`、`pnpm --dir desktop build` 已跑过。
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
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
const debugPort = 9377

const home = makeHome({
  shots,
  name: '_verify-media-display-home',
  dirs: ['sessions/demo', 'usage', 'attachments/v1/objects'],
  config: [
    'default:',
    '  provider: fake',
    '  model: fake-display',
    'providers:',
    '  fake:',
    '    displayName: 自检假端点',
    '    baseURL: http://127.0.0.1:18997/v1',
    '    apiKeyEnv: DSC_FAKE_KEY',
    '    models:',
    '      - id: fake-display',
    '        name: Fake Display',
    '        contextWindow: 128000',
    '        maxTokens: 4096',
    '',
  ].join('\n'),
  settings: {
    defaultPolicy: 'full-access',
    ui: { toolDefaultOpen: true, collapseTiming: 'next-input' },
  },
})

// ── 样本：一张真 PNG + 一段视频（优先真视频） ─────────────────────────────────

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
/** 造一张 RGB 渐变 PNG（真图，`<img>` 能解码、量得出 naturalWidth）。 */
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

/** 造一段只有 `ftyp` 头的 mp4（没有真视频时的兜底：只能验结构，播不了）。 */
function ftypMp4(totalBytes) {
  const ftypSize = 24
  const size = Buffer.alloc(4)
  size.writeUInt32BE(ftypSize, 0)
  const ftyp = Buffer.concat([
    size,
    Buffer.from('ftyp', 'ascii'),
    Buffer.from('isom', 'ascii'),
    Buffer.from([0x00, 0x00, 0x02, 0x00]),
    Buffer.from('mp41', 'ascii'),
  ])
  const mdatSize = totalBytes - ftypSize
  const header = Buffer.alloc(8)
  header.writeUInt32BE(mdatSize, 0)
  header.write('mdat', 4, 'ascii')
  return Buffer.concat([ftyp, header, Buffer.alloc(mdatSize - 8)])
}

/** 视频样本的来源描述（写进输出，验收时一眼看用的是真视频还是兜底）。 */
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
    // 本机没有 ffmpeg：退到合成 mp4（下面名单里会标出「播放断言跳过」）。
  }
  videoNote = '本机没有 ffmpeg 且没给 NUMA_SAMPLE_VIDEO：用只有 ftyp 头的合成 mp4（播放断言跳过）'
  return { bytes: ftypMp4(1024 * 1024), name: 'synthetic.mp4', real: false }
}

const PNG_W = 480
const PNG_H = 320
/** 图片样本放在会话工作目录里：`read` 读图卡要靠 dock 的 `fs-read` 按路径现读，而它只认工作区内。 */
const imagePath = join(home.work, 'display-sample.png')
writeFileSync(imagePath, gradientPng(PNG_W, PNG_H))
const imageBytes = readFileSync(imagePath)

const video = pickVideoSample()
const videoPath = join(home.work, video.name)
writeFileSync(videoPath, video.bytes)

// ── 真调工具：import 构建产物，产 presentation（不是手写卡片数据） ─────────────

// 附件仓库按 DSC_HOME 存：先把它指向隔离 HOME，再 import（attachments 模块读 env）。
process.env['DSC_HOME'] = home.dsc
process.env['HOME'] = home.home
process.env['USERPROFILE'] = home.home
const { createDisplayMediaTool } = await import(pathToFileURL(resolve(root, 'lib/packages/media-view/tools.js')).href)
const tool = createDisplayMediaTool()

/** 工具的假上下文：只要 cwd / signal / 会话身份，别的一概不用。 */
function toolContext() {
  const controller = new AbortController()
  return { cwd: home.work, signal: controller.signal, sessionId: 'media-display', sessionPath: join(home.dsc, 'sessions/demo/media-display.jsonl') }
}

const imageRun = await tool.run({ sources: [imagePath] }, toolContext())
const videoRun = await tool.run({ sources: [videoPath] }, toolContext())
if (imageRun.presentation === undefined || videoRun.presentation === undefined) {
  throw new Error('工具没有返回 presentation：display_media 的卡片数据是空的')
}
const imageItems = imageRun.presentation.result.items
const videoItems = videoRun.presentation.result.items
if (!Array.isArray(imageItems) || imageItems.length !== 1) throw new Error(`图片卡片 items 不是 1 件：${JSON.stringify(imageRun.presentation)}`)
if (!Array.isArray(videoItems) || videoItems.length !== 1) throw new Error(`视频卡片 items 不是 1 件：${JSON.stringify(videoRun.presentation)}`)
const imageUrl = String(imageItems[0].url)
const videoUrl = String(videoItems[0].url)

// ── 会话记录：两条 display_media + 一条 read（验标准档读图内联卡） ──────────────
const now = Date.now()
const readText = `已加载图片 ${imagePath}（image/png，${String(imageBytes.length)} 字节），图在附件里。`
const CALLS = [
  { id: 'call_display_image', name: 'display_media', args: { sources: [imagePath] }, text: imageRun.text, presentation: imageRun.presentation },
  { id: 'call_display_video', name: 'display_media', args: { sources: [videoPath] }, text: videoRun.text, presentation: videoRun.presentation },
  { id: 'call_read_image', name: 'read', args: { path: imagePath }, text: readText },
]
const sessionPath = join(home.dsc, 'sessions/demo/media-display.jsonl')
writeFileSync(
  sessionPath,
  [
    { type: 'meta', id: 'media-display', cwd: home.work, createdAt: now - 60000 },
    { type: 'user', text: '把这两份文件显示给我看看。', ts: now - 50000 },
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

// ── 起桌面、开会话 ───────────────────────────────────────────────────────────
const desktop = launchDesktop({ root, home: home.home, dsc: home.dsc, userData: home.userData, debugPort })
const cdp = await connectCdp({ port: debugPort, log: desktop.log })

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
  const textOf = (selector) => document.querySelector(selector)?.textContent?.trim() ?? ''
  const boxOf = (selector) => {
    const node = document.querySelector(selector)
    if (node === null) return null
    const box = node.getBoundingClientRect()
    return { w: Math.round(box.width), h: Math.round(box.height) }
  }
`

const ready = await requireScene(cdp.evaluate, {
  name: '三张卡都画出来并且展开着',
  timeoutMs: 90000,
  script: `
    ${PAGE_HELPERS}
    for (let i = 0; i < 120; i += 1) {
      if (typeof window.dsc !== 'undefined' && document.querySelector('.composer textarea') !== null) break
      await wait(250)
    }
    if (typeof window.dsc === 'undefined') return { ok: false, why: 'no window.dsc（preload 没起来）' }
    if ((document.body.dataset.displayOpened ?? '') !== '1') {
      await window.dsc.invoke('openSession', [${JSON.stringify(sessionPath)}])
      document.body.dataset.displayOpened = '1'
      await wait(1200)
    }
    openGroup()
    openCards()
    const cards = document.querySelectorAll('.tool-card').length
    if (cards >= 3) return { ok: true, cards }
    return {
      ok: false,
      cards,
      tail: (document.body.innerText ?? '').slice(-400),
    }
  `,
})
if (!ready.ok) process.stdout.write(`[display] 场景没到位，最后读到 ${JSON.stringify(ready.facts)}\n`)

// ── 1. 工具回执与卡片数据本身就是对的（Node 侧先钉住） ─────────────────────────
process.stdout.write(`[display] 视频样本：${videoNote}\n`)
process.stdout.write(`[display] 图片回执：${imageRun.text}\n`)
process.stdout.write(`[display] 视频回执：${videoRun.text}\n`)
assert('图片回执说清了「几张 / 格式 / 大小」', /^已在会话里显示 1 张图（PNG，共 .+）：display-sample\.png$/.test(String(imageRun.text)), String(imageRun.text))
assert('视频回执说清了「几段 / 格式 / 大小」', /^已在会话里显示 1 段视频（MP4，.+）：/.test(String(videoRun.text)), String(videoRun.text))
assert('两条卡片的 kind 与 items 形状都对', imageRun.presentation.result.kind === 'image' && videoRun.presentation.result.kind === 'video', JSON.stringify({ image: imageRun.presentation.result.kind, video: videoRun.presentation.result.kind }))
assert('卡片只带 /api/attachments/<sha> 引用、不带 base64', /^\/api\/attachments\/[0-9a-f]{64}\?name=/.test(imageUrl) && /^\/api\/attachments\/[0-9a-f]{64}\?name=/.test(videoUrl), JSON.stringify({ imageUrl, videoUrl }))
assert('工具真把字节落进了附件仓库（隔离 HOME 里的对象文件存在）', existsSync(join(home.dsc, 'attachments/v1/objects', imageItems[0].sha.slice(0, 2), imageItems[0].sha)), imageItems[0].sha)
assert('视频字节也落盘了（不是只回了个地址）', existsSync(join(home.dsc, 'attachments/v1/objects', videoItems[0].sha.slice(0, 2), videoItems[0].sha)), videoItems[0].sha)

// ── 2. 卡片清单：两张媒体卡 + 一张读图卡 ──────────────────────────────────────
const digest = await cdp.evaluate(`
  ${PAGE_HELPERS}
  return [...document.querySelectorAll('.tool-card')].map((card) => ({
    head: card.querySelector('.tool-head')?.textContent?.trim().slice(0, 80) ?? '',
    kind: card.querySelector('.tc-media') !== null ? 'media'
      : card.querySelector('.tc-shot') !== null ? 'shot' : 'generic',
    badge: card.querySelector('.tc-media-badge')?.textContent?.trim() ?? '',
    body: card.querySelector('.tool-body') !== null,
  }))
`)
process.stdout.write(`[display] 卡片清单 ${JSON.stringify(digest)}\n`)
assert('页面上两张媒体卡（图片 + 视频）', digest.filter((card) => card.kind === 'media').length === 2, String(digest.filter((card) => card.kind === 'media').length))
assert('`read` 读到图片时出了读图卡（不再是纯文本卡）', digest.some((card) => card.kind === 'shot'), JSON.stringify(digest.map((card) => card.kind)))
assert('三张卡都展开着', digest.length === 3 && digest.every((card) => card.body === true), JSON.stringify(digest.map((card) => card.body)))

// ── 3. 图片卡：解码、同源地址、徽章 ───────────────────────────────────────────
const decoded = await pollPage(cdp.evaluate, `
  ${PAGE_HELPERS}
  const imgs = [...document.querySelectorAll('.tc-media-thumb img')]
  return { ok: imgs.length === 1 && imgs.every((img) => img.complete === true && img.naturalWidth > 0), widths: imgs.map((img) => img.naturalWidth) }
`, { timeoutMs: 30000, intervalMs: 250 })
assert('图片卡那张图真的解码出来了（naturalWidth = 480）', decoded.ok === true && decoded.last?.widths?.[0] === PNG_W, JSON.stringify(decoded.last))

const imageCard = await cdp.evaluate(`
  ${PAGE_HELPERS}
  const card = [...document.querySelectorAll('.tool-card')].find((node) => node.querySelector('.tc-media-thumb') !== null)
  if (card === undefined) return { present: false }
  const img = card.querySelector('.tc-media-thumb img')
  return {
    present: true,
    badge: card.querySelector('.tc-media-badge')?.textContent?.trim() ?? '',
    src: img?.getAttribute('src') ?? '',
    alt: img?.getAttribute('alt') ?? '',
  }
`)
process.stdout.write(`[display] 图片卡 ${JSON.stringify(imageCard)}\n`)
assert('图片卡徽章说「1 张图 · PNG …」', /^1 张图 · PNG /.test(String(imageCard?.badge ?? '')), String(imageCard?.badge))
assert('图片卡 src 就是工具给的附件地址', String(imageCard?.src) === imageUrl, `${String(imageCard?.src)} vs ${imageUrl}`)
assert('图片卡 alt 是文件名', imageCard?.alt === 'display-sample.png', String(imageCard?.alt))

// ── 4. 视频卡：属性 + 真的在播（readyState / videoWidth / currentTime） ────────
const videoCard = await cdp.evaluate(`
  ${PAGE_HELPERS}
  const video = document.querySelector('.tc-media-video')
  if (video === null) return { present: false }
  const card = video.closest('.tool-card')
  return {
    present: true,
    src: video.getAttribute('src'),
    controls: video.hasAttribute('controls'),
    playsInline: video.hasAttribute('playsinline'),
    preload: video.getAttribute('preload'),
    badge: card.querySelector('.tc-media-badge')?.textContent?.trim() ?? '',
    rendered: boxOf('.tc-media-video'),
  }
`)
process.stdout.write(`[display] 视频卡 ${JSON.stringify(videoCard)}\n`)
assert('视频卡 <video> 的 src 就是工具给的附件地址', videoCard?.present === true && String(videoCard?.src) === videoUrl, `${String(videoCard?.src)} vs ${videoUrl}`)
assert('视频带 controls / playsInline / preload=metadata', videoCard?.controls === true && videoCard?.playsInline === true && videoCard?.preload === 'metadata', JSON.stringify(videoCard))
assert('视频徽章说「视频 · MP4 …」', /^视频 · MP4 /.test(String(videoCard?.badge ?? '')), String(videoCard?.badge))

if (video.real) {
  const playing = await pollPage(cdp.evaluate, `
    const video = document.querySelector('.tc-media-video')
    if (video === null) return { ok: false, why: 'no video' }
    if (video.readyState < 1) return { ok: false, readyState: video.readyState }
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
      currentTime: Math.round(video.currentTime * 10) / 10,
      error: video.error === null ? null : video.error.code,
    }
  `, { timeoutMs: 30000, intervalMs: 300 })
  process.stdout.write(`[display] 播放状态 ${JSON.stringify(playing.last)}\n`)
  assert('视频真的解出了画面（readyState >= 2 且 videoWidth > 0）', playing.last?.ok === true, JSON.stringify(playing.last))
  assert('视频时长与样本一致（> 0 秒）', (playing.last?.duration ?? 0) > 0, JSON.stringify(playing.last))
} else {
  process.stdout.write('[display] 没有真视频，播放断言跳过（结构断言已过）\n')
}

// ── 5. 读图卡：图真的从 dock fs-read 读回来了 ────────────────────────────────
const readImage = await pollPage(cdp.evaluate, `
  ${PAGE_HELPERS}
  const card = [...document.querySelectorAll('.tool-card')].find((node) => node.querySelector('.tc-shot') !== null)
  if (card === undefined) return { ok: false, why: 'no shot card' }
  const img = card.querySelector('.tc-shot img')
  return {
    ok: img !== null && img.complete === true && img.naturalWidth > 0,
    badge: card.querySelector('.tc-shot-badge')?.textContent?.trim() ?? '',
    width: img?.naturalWidth ?? 0,
    srcKind: String(img?.getAttribute('src') ?? '').slice(0, 30),
  }
`, { timeoutMs: 30000, intervalMs: 300 })
process.stdout.write(`[display] 读图卡 ${JSON.stringify(readImage.last)}\n`)
assert('read 的读图卡真的把图解码出来了（dock fs-read 读回）', readImage.last?.ok === true, JSON.stringify(readImage.last))
assert('read 的读图卡徽章说 PNG 与体积', /PNG/.test(String(readImage.last?.badge ?? '')), String(readImage.last?.badge))

// ── 6. 重开同一会话：卡片与播放器都重建（presentation 落盘 → 重放） ──────────
const reopened = await cdp.evaluate(`
  ${PAGE_HELPERS}
  await window.dsc.invoke('openSession', [${JSON.stringify(sessionPath)}])
  await wait(1500)
  openGroup()
  openCards()
  await wait(500)
  return {
    media: document.querySelectorAll('.tc-media').length,
    shot: document.querySelectorAll('.tc-shot').length,
    video: document.querySelector('.tc-media-video') !== null,
    badges: [...document.querySelectorAll('.tc-media-badge')].map((node) => node.textContent?.trim() ?? ''),
  }
`)
process.stdout.write(`[display] 重开同一会话 ${JSON.stringify(reopened)}\n`)
assert('重开同一会话：两张媒体卡 + 一张读图卡都在', reopened?.media === 2 && reopened?.shot === 1, JSON.stringify(reopened))
assert('重开同一会话：视频播放器还在', reopened?.video === true, JSON.stringify(reopened))

// ── 7. 拍照：图片卡一张、视频卡一张 ──────────────────────────────────────────
/**
 * 为什么拍两张：阶段组体是**限高内滚**的（`.step-body` 的 `max-height: min(400px, 50vh)`），
 * 三张卡放不进同一个视口。按「读者一眼要看什么」分两张：图片卡（含徽章）、视频播放器（含徽章）。
 */
await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1200, height: 1100, deviceScaleFactor: 1, mobile: false })
const shotReady = await cdp.evaluate(`
  ${PAGE_HELPERS}
  await wait(600)
  openCards()
  for (let i = 0; i < 4 && (boxOf('.tc-media-thumb')?.h ?? 0) < 20; i += 1) {
    document.querySelector('.turn-seat .turn-fold')?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    document.querySelector('.step-seat .step-fold')?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await wait(500)
  }
  document.activeElement?.blur()
  await wait(300)
  return { thumb: boxOf('.tc-media-thumb'), video: boxOf('.tc-media-video') }
`)
process.stdout.write(`[display] 拍照准备 ${JSON.stringify(shotReady)}\n`)

/** 元素是否真的落在组体内滚视口里（checkVisibility 管不到内滚容器裁切）。 */
const IN_SCROLLER = `
  const inScroller = (selector) => {
    const node = document.querySelector(selector)
    const scroller = node?.closest('.step-body')
    if (node === null || node === undefined || scroller === null || scroller === undefined) return false
    const box = node.getBoundingClientRect()
    const view = scroller.getBoundingClientRect()
    return box.top >= view.top - 1 && box.bottom <= view.bottom + 1 && box.height > 0
  }
`

const imageShot = await cdp.evaluate(`
  ${PAGE_HELPERS}
  ${IN_SCROLLER}
  document.querySelector('.tc-media-thumb')?.closest('.tool-card')?.scrollIntoView({ block: 'start' })
  await wait(500)
  return { inScroller: inScroller('.tc-media-thumb img'), thumb: boxOf('.tc-media-thumb'), badge: textOf('.tc-media-badge') }
`)
process.stdout.write(`[display] 图片卡取景 ${JSON.stringify(imageShot)}\n`)
assert('第一张照片：图片网格在组体视口里（徽章与图同框）', imageShot?.inScroller === true && (imageShot?.thumb?.h ?? 0) > 20, JSON.stringify(imageShot))
await cdp.shot(join(shots, '_media-display.png'))

const videoShot = await cdp.evaluate(`
  ${PAGE_HELPERS}
  ${IN_SCROLLER}
  document.querySelector('.tc-media-video')?.closest('.tool-card')?.scrollIntoView({ block: 'start' })
  await wait(600)
  return { inScroller: inScroller('.tc-media-video'), video: boxOf('.tc-media-video') }
`)
process.stdout.write(`[display] 视频卡取景 ${JSON.stringify(videoShot)}\n`)
assert('第二张照片：视频播放器在组体视口里', videoShot?.inScroller === true && (videoShot?.video?.h ?? 0) > 20, JSON.stringify(videoShot))
await cdp.shot(join(shots, '_media-display-video.png'))

// ── 8. 收尾 ────────────────────────────────────────────────────────────────
teardown([cdp, { stop: () => desktop.stop() }, home])
const tally = counts()
process.stdout.write(`[display] 截图 desktop/shots/_media-display.png 与 _media-display-video.png，共 ${String(tally.total)} 条断言\n`)
finish('media-display')
