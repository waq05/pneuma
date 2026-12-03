/**
 * 「思考中底部一大片空白」的现场抓取器（2026-12-02 报障，配合 core 侧排查用）。
 *
 * 为什么要有它：这条 bug 只活在**瞬时状态**里（不操作也会自己回去），靠截图看不出谁占了
 * 高度。所以它连到正在跑的界面里，把「那一刻谁撑出了空白」原样抓下来：
 *
 *   1. `.chat` 的 scrollTop / scrollHeight / clientHeight（有没有滚动余量、有没有跟着底）；
 *   2. `.chat-inner` 的 computed `margin-top`（贴底靠它；是 0 就说明自由空间被吃掉过）；
 *   3. 页脚「Numa 工作中」到输入框的距离（正常 20~40px，出现空白时会是几百）；
 *   4. 所有**带内联高度**的元素、`opacity: 0` 的元素、`[hidden]` 元素——折叠动画留下的
 *      固定高度是这块空白的头号嫌疑人（fold-motion.ts 在收起那一批里行就是「定高 + 全透明」）；
 *   5. 消息列最后几个直接子项的高度与可见性。
 *
 * 用法（必须先让界面开着调试端口，见文件末尾的步骤），空白出现时跑：
 *   node desktop/shots/_diag-blank.mjs            # 默认端口 9222
 *   node desktop/shots/_diag-blank.mjs 9333       # 指定端口
 *
 * 产物：`desktop/shots/out/blank-live.json`（读数）与 `blank-live.png`（那一刻的整屏）。
 * 它会先**等**最多 25 秒：一旦量到「有滚动余量、停在顶上、离页脚又很远」就立刻抓下来。
 *
 * @module desktop/shots/diag-blank
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const PORT = Number(process.argv[2] ?? 9222)
const OUT = join('D:/dsc', 'desktop/shots/out')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let seq = 0
const pending = new Map()
let ws = null
const send = (method, params) => {
  seq += 1
  const promise = new Promise((resolve, reject) => {
    pending.set(seq, { resolve, reject })
    ws.send(JSON.stringify({ id: seq, method, params }))
  })
  promise.catch(() => {})
  return promise
}

async function connect() {
  for (let i = 0; i < 30; i += 1) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${String(PORT)}/json/list`)).json()
      const page = (list ?? []).find((p) => p.type === 'page' && String(p.url).startsWith('http'))
      if (page !== undefined) {
        ws = new WebSocket(page.webSocketDebuggerUrl)
        await new Promise((resolve, reject) => {
          ws.addEventListener('open', resolve, { once: true })
          ws.addEventListener('error', reject, { once: true })
        })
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
        return page
      }
    } catch {
      // 端口还没开：继续等
    }
    await sleep(500)
  }
  return null
}

const page = await connect()
if (page === null) {
  console.log(`连不上 127.0.0.1:${String(PORT)}。先按这些步骤把界面带调试端口起起来：`)
  console.log('  1) 完全退出 Pneuma（托盘也要退）；')
  console.log('  2) 在命令行里启动它，加一个调试端口：')
  console.log('     "C:\\<你的安装目录>\\Pneuma.exe" --remote-debugging-port=9222')
  console.log('  3) 复现空白，然后重跑本脚本。')
  process.exit(1)
}

const evaluate = async (expression) => {
  const result = await send('Runtime.evaluate', {
    expression: '(async () => { ' + expression + ' })()',
    awaitPromise: true,
    returnByValue: true,
  })
  if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails).slice(0, 800))
  return result.result?.value
}

await send('Emulation.setDeviceMetricsOverride', { width: 1409, height: 974, deviceScaleFactor: 1, mobile: false }).catch(() => {})

const dump = await evaluate(`
  const wait = (ms) => new Promise((r) => setTimeout(r, ms))
  const round = (n) => Math.round(n)
  const text = (el) => (el.textContent ?? '').trim()
  const snap = () => {
    const chat = document.querySelector('.chat')
    const inner = document.querySelector('.chat-inner')
    const composer = document.querySelector('.composer-zone')
    const foot = document.querySelector('.turn-status')
    if (chat === null || inner === null) return null
    const sh = round(chat.scrollHeight)
    const ch = round(chat.clientHeight)
    const st = round(chat.scrollTop)
    const footRect = foot === null ? null : foot.getBoundingClientRect()
    const composerTop = composer === null ? null : round(composer.getBoundingClientRect().top)
    return {
      sh, ch, st,
      freeBelowTop: sh - ch - st,
      innerMarginTop: getComputedStyle(inner).marginTop,
      footBottom: footRect === null ? null : round(footRect.bottom),
      composerTop,
      gap: footRect === null || composerTop === null ? null : round(composerTop - footRect.bottom),
      working: foot !== null,
    }
  }
  // 等最多 25 秒：命中「有滚动余量 + 停在顶上 + 离页脚很远」就立刻抓，抓不到再抓最后一拍。
  let hit = null
  let last = null
  for (let i = 0; i < 200; i += 1) {
    last = snap()
    if (last !== null && (last.sh - last.ch) > 80 && last.st === 0 && (last.gap ?? 0) > 120) {
      hit = last
      break
    }
    await wait(120)
  }
  const chat = document.querySelector('.chat')
  const inner = document.querySelector('.chat-inner')
  if (chat === null || inner === null) return { error: '页面上没有 .chat / .chat-inner：当前不是对话页' }

  // 嫌疑人清单：带内联高度、透明度 0、hidden 的元素（折叠动画留下的形状）
  const suspects = []
  for (const el of document.querySelectorAll('.chat *')) {
    const rect = el.getBoundingClientRect()
    const style = el.style
    const cs = getComputedStyle(el)
    const inlineH = style.height
    const ghost = inlineH !== '' || cs.opacity === '0' || el.hasAttribute('hidden')
    if (!ghost || rect.height < 24) continue
    suspects.push({
      cls: (el.className || '').toString().slice(0, 60),
      tag: el.tagName,
      h: round(rect.height),
      top: round(rect.top),
      inlineHeight: inlineH,
      inlineOverflow: style.overflow,
      opacity: cs.opacity,
      display: cs.display,
      hidden: el.hasAttribute('hidden') ? el.getAttribute('hidden') : null,
      textLen: text(el).length,
    })
  }
  const kids = Array.from(inner.children).map((el) => {
    const r = el.getBoundingClientRect()
    const cs = getComputedStyle(el)
    return {
      cls: (el.className || '').toString().slice(0, 44),
      h: round(r.height),
      top: round(r.top),
      opacity: cs.opacity,
      display: cs.display,
      hidden: el.hasAttribute('hidden'),
      textLen: text(el).length,
      inlineHeight: el.style.height,
    }
  })
  const chatChildren = Array.from(chat.children).map((el) => {
    const r = el.getBoundingClientRect()
    return { cls: (el.className || '').toString().slice(0, 44), h: round(r.height), inlineHeight: el.style.height }
  })
  return {
    capturedAt: new Date().toISOString(),
    caughtTheBlank: hit !== null,
    now: hit ?? snap(),
    lastSample: last,
    suspects: suspects.slice(0, 40),
    kids: kids.slice(-10),
    chatChildren,
    tail: document.body.innerText.slice(-400),
  }
`)

mkdirSync(OUT, { recursive: true })
const jsonPath = join(OUT, 'blank-live.json')
writeFileSync(jsonPath, `${JSON.stringify(dump, null, 2)}\n`, 'utf8')

const shot = await send('Page.captureScreenshot', { format: 'png' })
const pngPath = join(OUT, 'blank-live.png')
writeFileSync(pngPath, Buffer.from(shot.data, 'base64'))

const now = dump?.now ?? {}
console.log('')
console.log(`抓到了吗：${dump?.caughtTheBlank === true ? '抓到了（那一刻确实有空白）' : '没命中，下面是当前这一拍'}`)
console.log(`  .chat        scrollTop=${String(now.st)} scrollHeight=${String(now.sh)} clientHeight=${String(now.ch)}`)
console.log(`  .chat-inner  margin-top=${String(now.innerMarginTop)}（贴底时是正数；0 = 自由空间被吃掉了）`)
console.log(`  页脚到输入框  ${String(now.gap)} px（正常 20~40）`)
console.log(`  嫌疑人        ${String(dump?.suspects?.length ?? 0)} 个（带内联高度 / 透明 / hidden）`)
for (const item of (dump?.suspects ?? []).slice(0, 6)) {
  console.log(`    - ${item.cls || item.tag} 高 ${String(item.h)}px opacity=${item.opacity} inlineHeight=${item.inlineHeight || '(空)'} hidden=${String(item.hidden)} 文字 ${String(item.textLen)} 字`)
}
console.log('')
console.log(`读数：${jsonPath}`)
console.log(`截图：${pngPath}`)

try { ws.close() } catch {}
process.exit(0)
