/**
 * 媒体工具卡的现场探针（批 0：图像 / 视频生成的会话区卡片）。
 *
 * 这一批不注册任何生成工具，只把**卡片契约**钉死：宿主把 `presentation` 落盘，重开 / 重放
 * 之后界面仍然按同一份数据画卡。所以这里造一条真会话，四条工具记录各带一份卡片数据：
 *
 *   1. **图片卡**：两张 PNG（真附件仓库对象、走同源路由），断言 `<img>` 真的解码出来；
 *   2. **视频卡**：一段“文件头有 ftyp”的 MP4（`sniffMedia` 认成 video/mp4），断言 `<video>`
 *      存在且 src 正确；
 *   3. **失败卡**：`state: 'failed'` + reason，断言画原因、不画图 / 播放器；
 *   4. **降级卡**：`video/quicktime`（浏览器播不了），断言退成 `<a download>`、不冒 `<video>`；
 *   5. 外加一条**坏形状**记录：`card: 'media'` 但缺 items，断言它落回通用卡、没被画成媒体卡。
 *
 * 现场要核的六件事（每件都不是「DOM 里有这个节点」就算数）：
 *   - 图片卡里 `<img>` 的 `naturalWidth` 真的是 480（不是空图占位），src 是同源附件地址；
 *   - 视频卡里 `<video>` 的 src 是那条 mp4 的地址，controls / playsInline / preload=metadata 都在；
 *   - 头行徽章：图片「2 张图 · PNG …」、视频「视频 · MP4 3.2 MB」；
 *   - 失败态 / 降级卡不误绘（失败卡没有 img/video，降级卡没有 video、有 download 链接）；
 *   - **轨迹页一张媒体卡都没有**（那一页的职责是取证，要看原样参数 JSON 与结果原文）；
 *   - **重开同一会话卡片仍在**（presentation 落盘 → 重放 → 卡片重建，这条链路是批 0 的目的）。
 *
 * 运行：node desktop/shots/_verify-media-cards.mjs
 * 产物：desktop/shots/_media-cards.png（图片 + 视频）、desktop/shots/_media-cards-more.png
 *       （失败 + 降级；阶段组体限高内滚，四张卡放不进同一屏，理由见第 8 段）
 *       （隔离 HOME 在 desktop/shots/_verify-media-cards-home，跑完删）
 *
 * 前提：`pnpm run build`、`pnpm run build:ui`、`pnpm --dir desktop build` 已跑过
 * （探针加载的是本工作树的 `lib/`、`lib/ui/` 与 `desktop/out/`）。
 */
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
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

// root 从脚本位置推（`desktop/shots/` 往上两级）：工作树里跑也找得到自己的构建产物，
// 不写死路径——写死就会拿主检出或别的 worktree 的 lib/ 来测，测的不是本分支的代码。
const shots = dirname(fileURLToPath(import.meta.url))
const root = resolve(shots, '../..')
const debugPort = 9376

const home = makeHome({
  shots,
  name: '_verify-media-cards-home',
  dirs: ['sessions/demo', 'usage', 'attachments/v1/objects'],
  config: [
    'default:',
    '  provider: fake',
    '  model: fake-media',
    'providers:',
    '  fake:',
    '    displayName: 自检假端点',
    '    baseURL: http://127.0.0.1:18996/v1',
    '    apiKeyEnv: DSC_FAKE_KEY',
    '    models:',
    '      - id: fake-media',
    '        name: Fake Media',
    '        contextWindow: 128000',
    '        maxTokens: 4096',
    '',
  ].join('\n'),
  settings: {
    // 打开会话时工具卡默认展开：卡片画法就是这轮要验的东西，省得脚本逐张点开。
    defaultPolicy: 'full-access',
    ui: { toolDefaultOpen: true, collapseTiming: 'next-input' },
  },
})

// ── 夹具：真 PNG / 真 MP4，按附件仓库的形状落盘（内容寻址，sha = sha256(字节)） ─────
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
/** 造一张 RGB 渐变 PNG（颜色随 x/y 变，截图上一眼看得出是张图）。 */
function gradientPng(width, height) {
  const stride = width * 3 + 1
  const raw = Buffer.alloc(stride * height)
  for (let y = 0; y < height; y += 1) {
    const row = y * stride
    for (let x = 0; x < width; x += 1) {
      raw[row] = 0 // 每行一个 filter 字节：0 = None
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
  ihdr[8] = 8 // 位深
  ihdr[9] = 2 // 颜色类型 2 = truecolor RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

/** 造一段 MP4：头部有 `ftyp`（偏移 4）+ mdat 填充，`sniffMedia` 会认成 video/mp4。 */
function ftypMp4(totalBytes) {
  const ftypSize = 24
  // ftyp 头 8 字节 + 主品牌 + 次版本 + 一个兼容品牌 = 24 字节。
  const ftyp = Buffer.concat([
    (() => {
      const size = Buffer.alloc(4)
      size.writeUInt32BE(ftypSize, 0)
      return size
    })(),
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

/** 按附件仓库的形状落盘：`<DSC_HOME>/attachments/v1/objects/<sha 前 2 位>/<sha>`。 */
const objects = join(home.dsc, 'attachments/v1/objects')
function putObject(bytes, name) {
  const sha = createHash('sha256').update(bytes).digest('hex')
  mkdirSync(join(objects, sha.slice(0, 2)), { recursive: true })
  writeFileSync(join(objects, sha.slice(0, 2), sha), bytes)
  return { sha, bytes: bytes.length, name, url: `/api/attachments/${sha}?name=${encodeURIComponent(name)}` }
}

const PNG_W = 480
const PNG_H = 320
const pngA = putObject(gradientPng(PNG_W, PNG_H), 'cat.png')
const pngB = putObject(gradientPng(320, 240), 'dog.png')
const VIDEO_BYTES = 3355443
const mp4 = putObject(ftypMp4(VIDEO_BYTES), 'wave.mp4')

// ── 会话：一条用户消息 + 一次助手调用（5 个工具）+ 5 条带 presentation 的 tool 记录 ──
const now = Date.now()
const imageResult = {
  card: 'media',
  kind: 'image',
  items: [pngA, pngB].map((file) => ({
    sha: file.sha,
    url: file.url,
    mime: 'image/png',
    bytes: file.bytes,
    name: file.name,
  })),
}
const videoResult = {
  card: 'media',
  kind: 'video',
  items: [{ sha: mp4.sha, url: mp4.url, mime: 'video/mp4', bytes: mp4.bytes, name: mp4.name }],
}
const failedResult = { card: 'media', kind: 'video', state: 'failed', reason: '超过 300 秒仍未完成，远端任务已放弃' }
const degradedResult = {
  card: 'media',
  kind: 'video',
  items: [{ sha: mp4.sha, url: `/api/attachments/${mp4.sha}?name=clip.mov`, mime: 'video/quicktime', bytes: 1048576, name: 'clip.mov' }],
}
// 坏形状：`card: 'media'` 但**缺 items**（宿主写坏了 / 老版本数据）。界面必须落回通用卡。
const brokenResult = { card: 'media', kind: 'image' }

const CALLS = [
  { id: 'call_media_image', name: 'generate_image', args: { prompt: '戴安全帽的柴犬，扁平插画', count: 2 }, text: '已生成 2 张图：480×320，PNG。', presentation: { result: imageResult } },
  { id: 'call_media_video', name: 'generate_video', args: { prompt: '海浪拍岸，慢镜头', seconds: 5 }, text: '已生成 1 段视频：MP4，3.2 MB。', presentation: { result: videoResult } },
  { id: 'call_media_failed', name: 'generate_video', args: { prompt: '夜晚城市的延时摄影' }, text: '生成失败：超过 300 秒仍未完成', presentation: { result: failedResult } },
  { id: 'call_media_degraded', name: 'generate_video', args: { prompt: '旧格式容器' }, text: '已生成 1 段视频：MOV。', presentation: { result: degradedResult } },
  { id: 'call_media_broken', name: 'generate_image', args: { prompt: '数据写坏的那一条' }, text: '已生成 1 张图（卡片数据不完整）。', presentation: { result: brokenResult } },
]
const sessionPath = join(home.dsc, 'sessions/demo/media-cards.jsonl')
writeFileSync(
  sessionPath,
  [
    { type: 'meta', id: 'media-cards', cwd: home.work, createdAt: now - 60000 },
    { type: 'user', text: '生几张测试图，再来段视频。', ts: now - 50000 },
    {
      type: 'assistant',
      text: '',
      reasoning: '',
      // 日志里的工具调用是扁平形状（`{ id, name, arguments }`），见 core/session.ts 的读日志分支。
      toolCalls: CALLS.map((call) => ({ id: call.id, name: call.name, arguments: JSON.stringify(call.args) })),
      ts: now - 49000,
    },
    ...CALLS.map((call) => ({
      type: 'tool',
      callId: call.id,
      name: call.name,
      text: call.text,
      presentation: call.presentation,
      ts: now - 48000,
    })),
  ]
    .map((line) => JSON.stringify(line))
    .join('\n') + '\n',
)

const desktop = launchDesktop({
  root,
  home: home.home,
  dsc: home.dsc,
  userData: home.userData,
  debugPort,
})
const cdp = await connectCdp({ port: debugPort, log: desktop.log })

/** 页面里反复用到的小工具（每次求值重新定义，探针之间不共享状态）。 */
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

// ── 1. 打开会话：重放把五张卡折出来 ─────────────────────────────────────────────
const ready = await requireScene(cdp.evaluate, {
  name: '媒体卡都画出来并且展开着',
  timeoutMs: 90000,
  script: `
    ${PAGE_HELPERS}
    for (let i = 0; i < 120; i += 1) {
      if (typeof window.dsc !== 'undefined' && document.querySelector('.composer textarea') !== null) break
      await wait(250)
    }
    if (typeof window.dsc === 'undefined') return { ok: false, why: 'no window.dsc（preload 没起来）' }
    if ((document.body.dataset.mediaOpened ?? '') !== '1') {
      await window.dsc.invoke('openSession', [${JSON.stringify(sessionPath)}])
      document.body.dataset.mediaOpened = '1'
      await wait(1200)
    }
    openGroup()
    openCards()
    const media = document.querySelectorAll('.tc-media').length
    if (media >= 4) return { ok: true, media }
    return {
      ok: false,
      media,
      cards: document.querySelectorAll('.tool-card').length,
      heads: [...document.querySelectorAll('.tool-head')].map((node) => node.textContent?.trim().slice(0, 40)),
      tail: (document.body.innerText ?? '').slice(-400),
    }
  `,
})
if (!ready.ok) process.stdout.write(`[media] 场景没到位，最后读到 ${JSON.stringify(ready.facts)}\n`)

// 等两张图真的解码完再断言尺寸（只等「卡画出来了」会量到 naturalWidth === 0 的那一帧）。
const decoded = await pollPage(cdp.evaluate, `
  ${PAGE_HELPERS}
  const imgs = [...document.querySelectorAll('.tc-media-thumb img')]
  return { ok: imgs.length === 2 && imgs.every((img) => img.complete === true && img.naturalWidth > 0), widths: imgs.map((img) => img.naturalWidth) }
`, { timeoutMs: 30000, intervalMs: 250 })
assert('两张图都真的解码出来了（complete 且 naturalWidth > 0）', decoded.ok === true, JSON.stringify(decoded.last))

// ── 2. 卡片清单：4 张媒体卡 + 1 张坏形状落回通用卡 ──────────────────────────────
const digest = await cdp.evaluate(`
  ${PAGE_HELPERS}
  return [...document.querySelectorAll('.tool-card')].map((card) => ({
    status: (card.className.match(/status-([a-z]+)/) ?? [])[1] ?? '?',
    head: card.querySelector('.tool-head')?.textContent?.trim().slice(0, 80) ?? '',
    kind: card.querySelector('.tc-media') !== null ? 'media'
      : card.querySelector('.tc-shot') !== null ? 'shot' : 'generic',
    badge: card.querySelector('.tc-media-badge')?.textContent?.trim() ?? '',
    body: card.querySelector('.tool-body') !== null,
  }))
`)
process.stdout.write(`[media] 卡片清单 ${JSON.stringify(digest)}\n`)
assert('页面上 4 张媒体卡（图片 / 视频 / 失败 / 降级）', digest.filter((card) => card.kind === 'media').length === 4, String(digest.filter((card) => card.kind === 'media').length))
assert('坏形状那条没有画成媒体卡（回落通用卡）', digest.some((card) => card.kind === 'generic'), JSON.stringify(digest.map((card) => card.kind)))
assert('五张卡都展开着（每张都有 tool-body）', digest.length === 5 && digest.every((card) => card.body === true), JSON.stringify(digest.map((card) => card.body)))

// ── 3. 图片卡：两张缩略图、真尺寸、同源地址、灯箱能开 ───────────────────────────
const imageCard = await cdp.evaluate(`
  ${PAGE_HELPERS}
  const card = [...document.querySelectorAll('.tool-card')].find((node) => node.querySelector('.tc-media-thumb') !== null)
  if (card === undefined) return { present: false }
  const imgs = [...card.querySelectorAll('.tc-media-thumb img')]
  return {
    present: true,
    badge: card.querySelector('.tc-media-badge')?.textContent?.trim() ?? '',
    count: imgs.length,
    srcs: imgs.map((img) => img.getAttribute('src')),
    alts: imgs.map((img) => img.getAttribute('alt')),
    natural: imgs.map((img) => ({ w: img.naturalWidth, h: img.naturalHeight })),
    buttons: card.querySelectorAll('button.tc-media-thumb').length,
  }
`)
process.stdout.write(`[media] 图片卡 ${JSON.stringify(imageCard)}\n`)
assert('图片卡在页面上（两张缩略图）', imageCard?.present === true && imageCard?.count === 2, JSON.stringify(imageCard))
assert('头行徽章说“2 张图 · PNG …”', /^2 张图 · PNG /.test(String(imageCard?.badge ?? '')), String(imageCard?.badge))
assert('src 是同源附件地址（不是 base64）', (imageCard?.srcs ?? []).every((src) => /^\/api\/attachments\/[0-9a-f]{64}\?name=/.test(String(src))), JSON.stringify(imageCard?.srcs))
assert('第一张真的解出了 480×320（不是空图）', imageCard?.natural?.[0]?.w === PNG_W && imageCard?.natural?.[0]?.h === PNG_H, JSON.stringify(imageCard?.natural))
assert('alt 是文件名（读屏软件念得出是什么图）', imageCard?.alts?.[0] === 'cat.png' && imageCard?.alts?.[1] === 'dog.png', JSON.stringify(imageCard?.alts))

const lightbox = await cdp.evaluate(`
  ${PAGE_HELPERS}
  const thumb = document.querySelector('.tc-media-thumb')
  if (thumb === null) return { ok: false }
  thumb.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  await wait(400)
  const box = document.querySelector('.img-lightbox')
  const img = box?.querySelector('img') ?? null
  const state = { ok: box !== null, src: img?.getAttribute('src') ?? null, stillCard: document.querySelector('.tc-media-thumb') !== null }
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await wait(300)
  state.closed = document.querySelector('.img-lightbox') === null
  return state
`)
process.stdout.write(`[media] 灯箱 ${JSON.stringify(lightbox)}\n`)
assert('点缩略图开灯箱、图就是那张缩略图的地址', lightbox?.ok === true && String(lightbox?.src ?? '').startsWith('/api/attachments/'), JSON.stringify(lightbox))
assert('Esc 能关灯箱', lightbox?.closed === true, JSON.stringify(lightbox))

// ── 4. 视频卡：<video> 的属性与 src；徽章说格式与体积 ───────────────────────────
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
    rendered: { w: Math.round(video.getBoundingClientRect().width), h: Math.round(video.getBoundingClientRect().height) },
  }
`)
process.stdout.write(`[media] 视频卡 ${JSON.stringify(videoCard)}\n`)
assert('视频卡里 <video> 存在且 src 是那条 mp4', videoCard?.present === true && /^\/api\/attachments\/[0-9a-f]{64}\?name=wave\.mp4$/.test(String(videoCard?.src ?? '')), JSON.stringify(videoCard))
assert('视频带 controls / playsInline / preload=metadata', videoCard?.controls === true && videoCard?.playsInline === true && videoCard?.preload === 'metadata', JSON.stringify(videoCard))
assert('视频徽章说“视频 · MP4 3.2 MB”', videoCard?.badge === '视频 · MP4 3.2 MB', String(videoCard?.badge))
assert('播放器在屏幕上有宽度（不是 0 宽的空壳）', (videoCard?.rendered?.w ?? 0) > 100, JSON.stringify(videoCard?.rendered))

// ── 5. 失败卡与降级卡：不误绘 ──────────────────────────────────────────────────
const degrade = await cdp.evaluate(`
  ${PAGE_HELPERS}
  const cards = [...document.querySelectorAll('.tool-card')]
  const failed = cards.find((card) => card.querySelector('.tc-media-note')?.textContent?.includes('超过 300 秒') === true) ?? null
  const download = document.querySelector('.tc-media-download')
  const downloadCard = download?.closest('.tool-card') ?? null
  return {
    failed: failed === null ? null : {
      text: failed.querySelector('.tc-media-note')?.textContent?.trim() ?? '',
      imgs: failed.querySelectorAll('img').length,
      videos: failed.querySelectorAll('video').length,
      badge: failed.querySelector('.tc-media-badge')?.textContent?.trim() ?? '',
    },
    download: download === null ? null : {
      tag: download.tagName,
      href: download.getAttribute('href'),
      name: download.getAttribute('download'),
      text: download.textContent?.trim() ?? '',
      videosInside: downloadCard?.querySelectorAll('video').length ?? -1,
    },
  }
`)
process.stdout.write(`[media] 失败 / 降级 ${JSON.stringify(degrade)}\n`)
assert('失败卡画了原因', String(degrade?.failed?.text ?? '').includes('超过 300 秒'), JSON.stringify(degrade?.failed))
assert('失败卡不画图、不画播放器（不做无中生有）', degrade?.failed?.imgs === 0 && degrade?.failed?.videos === 0, JSON.stringify(degrade?.failed))
assert('失败卡没有头行徽章（不让读者以为生成了一个空文件）', degrade?.failed?.badge === '', JSON.stringify(degrade?.failed))
assert('播不了的容器退成 <a download>', degrade?.download?.tag === 'A' && degrade?.download?.name === 'clip.mov', JSON.stringify(degrade?.download))
assert('降级卡里没有 <video>（不给一个黑屏播放器）', degrade?.download?.videosInside === 0, JSON.stringify(degrade?.download))
assert('降级卡写着文件名与格式', String(degrade?.download?.text ?? '').includes('clip.mov') && String(degrade?.download?.text ?? '').includes('QUICKTIME'), JSON.stringify(degrade?.download))

// ── 6. 反向钉：轨迹页一张媒体卡都没有，原样参数与结果原文都在 ─────────────────────
const traceState = await cdp.evaluate(`
  ${PAGE_HELPERS}
  const tab = [...document.querySelectorAll('button, [role="tab"], a')]
    .find((node) => node.textContent?.trim() === '轨迹')
  if (tab === undefined) return { ok: false, why: 'no trace tab' }
  tab.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  for (let i = 0; i < 60; i += 1) {
    if (document.querySelector('.trace-page') !== null && document.querySelectorAll('.tool-card').length >= 5) break
    await wait(250)
  }
  const cards = [...document.querySelectorAll('.tool-card')]
  for (const card of cards) {
    if (card.querySelector('.tool-body') === null) {
      card.querySelector('.tool-click')?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    }
  }
  await wait(600)
  const bodies = cards.map((card) => ({
    head: card.querySelector('.tool-head')?.textContent?.trim().slice(0, 40) ?? '',
    args: card.querySelector('.tool-body .args')?.textContent ?? '',
    result: card.querySelector('.tool-body .result')?.textContent ?? '',
  }))
  return {
    ok: true,
    cards: cards.length,
    media: document.querySelectorAll('.tc-media, .tc-media-thumb, .tc-media-video, .tc-media-badge').length,
    bodies,
  }
`)
process.stdout.write(`[media] 轨迹页 ${JSON.stringify({ ...traceState, bodies: (traceState?.bodies ?? []).map((body) => ({ head: body.head, args: String(body.args).slice(0, 70), result: String(body.result).slice(0, 50) })) })}\n`)
assert('切到轨迹页之后一张媒体卡都没有', traceState?.ok === true && traceState?.media === 0, String(traceState?.media))
assert('轨迹页照旧摊原始参数（prompt 字段）', (traceState?.bodies ?? []).some((body) => String(body.args).includes('"prompt": "戴安全帽的柴犬，扁平插画"')), JSON.stringify((traceState?.bodies ?? []).map((body) => String(body.args).slice(0, 50))))
assert('轨迹页照旧摊结果原文', (traceState?.bodies ?? []).some((body) => String(body.result).includes('已生成 2 张图')), JSON.stringify((traceState?.bodies ?? []).map((body) => String(body.result).slice(0, 40))))

// ── 7. 重开同一会话：卡片仍在（presentation 落盘 → 重放 → 重建） ─────────────────
const reopened = await cdp.evaluate(`
  ${PAGE_HELPERS}
  const tab = [...document.querySelectorAll('button, [role="tab"], a')]
    .find((node) => node.textContent?.trim() === '对话')
  tab?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  await wait(600)
  await window.dsc.invoke('openSession', [${JSON.stringify(sessionPath)}])
  await wait(1500)
  openGroup()
  openCards()
  await wait(400)
  return {
    media: document.querySelectorAll('.tc-media').length,
    badges: [...document.querySelectorAll('.tc-media-badge')].map((node) => node.textContent?.trim() ?? ''),
    thumbs: document.querySelectorAll('.tc-media-thumb img').length,
    video: document.querySelector('.tc-media-video') !== null,
  }
`)
process.stdout.write(`[media] 重开同一会话 ${JSON.stringify(reopened)}\n`)
assert('重开同一会话：4 张媒体卡还在', reopened?.media === 4, String(reopened?.media))
assert('重开同一会话：徽章与缩略图都重建出来了', (reopened?.badges ?? []).includes('视频 · MP4 3.2 MB') && reopened?.thumbs === 2 && reopened?.video === true, JSON.stringify(reopened))

// ── 8. 拍照：图片 + 视频一张，失败 + 降级再一张 ─────────────────────────────────
/**
 * 为什么拍两张：阶段组体是**限高内滚**的（`.step-body` 的 `max-height: min(400px, 50vh)`，
 * 见 views.css），四张卡物理上放不进同一个组体视口。所以按「读者一眼要看什么」分两张：
 *   - `_media-cards.png`：图片网格 + 视频播放器（含各自的头行徽章）；
 *   - `_media-cards-more.png`：失败原因 + 降级下载卡（组体内往下滚，失败/降级同框）。
 * 照片帧的页面视口放大到 1200×1100（只改这一帧的渲染，不动窗口），网格会多分几列、卡片更矮。
 */
await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1200, height: 1100, deviceScaleFactor: 1, mobile: false })
await cdp.evaluate(`
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  await wait(600)
`)
const shotState = await cdp.evaluate(`
  ${PAGE_HELPERS}
  // 先把两层折叠都摊开（整轮 + 阶段组），再滚到第一张卡的卡头。
  const card = document.querySelector('.tc-media')
  const processHeight = () => card?.closest('.turn-seat')?.querySelector('.turn-process-body')?.getBoundingClientRect().height ?? 0
  const stepHidden = () => card?.closest('.step-seat')?.querySelector('.step-body')?.hasAttribute('hidden') === true
  openCards()
  for (let i = 0; i < 4 && (boxOf('.tc-media-thumb')?.h ?? 0) < 20; i += 1) {
    if (processHeight() === 0) {
      card?.closest('.turn-seat')?.querySelector('.turn-fold')?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await wait(500)
    }
    if (stepHidden()) {
      card?.closest('.step-seat')?.querySelector('.step-fold')?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await wait(600)
    }
  }
  // 滚到**第一张卡的卡头**（滚到媒体卡卡体身上会把卡头挤出视野，徽章就拍不到了）。
  document.querySelector('.tc-media')?.closest('.tool-card')?.scrollIntoView({ block: 'start' })
  // 点开折叠会留下焦点圈（红边），拍照前收掉——那是操作痕迹，不是卡片长相。
  document.activeElement?.blur()
  await wait(600)
  /**
   * 「看得见」只认 checkVisibility，不认高度：组体是 hidden="until-found" 收起来的，
   * 里面那张图**仍留着布局盒子**（量得出高度），但一个像素都不画——拿高度判会把「收着」
   * 当成「开着」，照片上就什么都没有（_verify-web-image-cards.mjs 的注释记过同一条）。
   */
  const visible = (selector) => {
    const node = document.querySelector(selector)
    return node !== null && node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
  }
  /**
   * 真的在**组体滚动视口**里：checkVisibility 只管 CSS 显隐、不管有没有被内滚容器裁掉，
   * 而这几张卡正好住在限高内滚的 .step-body 里。
   */
  const inScroller = (selector) => {
    const node = document.querySelector(selector)
    const scroller = node?.closest('.step-body')
    if (node === null || node === undefined || scroller === null || scroller === undefined) return false
    const box = node.getBoundingClientRect()
    const view = scroller.getBoundingClientRect()
    return box.top >= view.top - 1 && box.bottom <= view.bottom + 1 && box.height > 0
  }
  return {
    media: document.querySelectorAll('.tc-media').length,
    thumb: boxOf('.tc-media-thumb'),
    video: boxOf('.tc-media-video'),
    thumbVisible: visible('.tc-media-thumb img'),
    videoVisible: visible('.tc-media-video'),
    thumbInScroller: inScroller('.tc-media-thumb img'),
    videoInScroller: inScroller('.tc-media-video'),
    scroller: boxOf('.step-body'),
  }
`)
process.stdout.write(`[media] 拍照准备 ${JSON.stringify(shotState)}\n`)
assert('第一张照片：图片网格在组体视口里（徽章与图同框）', shotState?.thumbVisible === true && shotState?.thumbInScroller === true && (shotState?.thumb?.h ?? 0) > 20, JSON.stringify({ thumb: shotState?.thumb, inScroller: shotState?.thumbInScroller }))
assert('第一张照片：视频播放器在组体视口里', shotState?.videoVisible === true && shotState?.videoInScroller === true && (shotState?.video?.h ?? 0) > 20, JSON.stringify({ video: shotState?.video, inScroller: shotState?.videoInScroller }))
await cdp.shot(join(shots, '_media-cards.png'))

// 第二张：组体内往下滚，让失败原因与降级下载卡同框。
const moreState = await cdp.evaluate(`
  ${PAGE_HELPERS}
  document.querySelector('.tc-media-download')?.scrollIntoView({ block: 'center' })
  await wait(600)
  const inScroller = (selector) => {
    const node = document.querySelector(selector)
    const scroller = node?.closest('.step-body')
    if (node === null || node === undefined || scroller === null || scroller === undefined) return false
    const box = node.getBoundingClientRect()
    const view = scroller.getBoundingClientRect()
    return box.top >= view.top - 1 && box.bottom <= view.bottom + 1 && box.height > 0
  }
  return {
    failedText: document.querySelector('.tc-media-note')?.textContent?.trim() ?? '',
    failedInScroller: inScroller('.tc-media-note'),
    downloadInScroller: inScroller('.tc-media-download'),
    videoInScroller: inScroller('.tc-media-video'),
  }
`)
process.stdout.write(`[media] 拍照准备（失败 / 降级） ${JSON.stringify(moreState)}\n`)
assert('第二张照片：失败原因在组体视口里', moreState?.failedInScroller === true && String(moreState?.failedText ?? '').includes('超过 300 秒'), JSON.stringify(moreState))
assert('第二张照片：降级下载卡在组体视口里', moreState?.downloadInScroller === true, JSON.stringify(moreState))
await cdp.shot(join(shots, '_media-cards-more.png'))

// ── 9. 收尾 ─────────────────────────────────────────────────────────────────
teardown([cdp, { stop: () => desktop.stop() }, home])
const tally = counts()
process.stdout.write(`[media] 截图 desktop/shots/_media-cards.png 与 _media-cards-more.png，共 ${String(tally.total)} 条断言\n`)
finish('media-cards')
