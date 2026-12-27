/**
 * 「思考过程中整屏空白」看门狗 v2（2026-12-08 第二次报障）。
 *
 * ## 为什么要 v2
 *
 * v1 按「消息行的 rect 高度加总」判定，2026-12-08 12:06 那次**没抓住**：那一拍里 18 行
 * 消息的高、宽、top 全都正常，`.chat` 的 scrollHeight / clientHeight 也正常，按下标量
 * 一切健康——可屏幕就是一片白。这类「布局在、绘制没了」的形状，量几何是量不出来的，
 * 只有两种手段测得到：
 *
 *   1. **命中测试**：在消息列上按 15% / 35% / 50% / 65% / 85% 打五个点，
 *      `document.elementsFromPoint` 一个都落不到消息行上 → 那块区域没有可命中的内容；
 *   2. **祖先链**：`content-visibility: hidden`（`hidden="until-found"` 的 UA 规则）
 *      会跳过整棵子树的绘制但保留布局，所以要从消息行往上爬，看哪一层被跳过。
 *
 * v2 两条都量：命中 0/5 判定空白；同时把 `.chat` 里所有 `[hidden]` 与出事行的祖先链
 * 记下来，好直接指出是哪一层把内容吞了。
 *
 * ## 判定口径（宁可漏报，不要误报）
 *
 *   1. 在对话页（`.chat` 有高度）、不在欢迎页（无 `.welcome`）；
 *   2. 输入框还在（不是空会话）；
 *   3. 要么一个消息行都没有（渲染丢了），要么 5 个点全部命中不到消息行；
 *   4. 连续两拍（约 800ms）成立才算——躲开切会话、首行的加载空档。
 *
 * ## 用法
 *
 *   1) 完全退出 Pneuma，带调试端口启动：
 *        "D:\pneuma-pkg\win-unpacked\Pneuma.exe" --remote-debugging-port=9222
 *   2) `node desktop/shots/_watch-blank.mjs`（常驻；Ctrl+C 停）
 *   3) 空白出现时自动落盘 `desktop/shots/out/blank-<时间>.json` 与 `.png`，
 *      终端同时打一行摘要。
 *
 * @module desktop/shots/watch-blank
 */
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const PORT = Number(process.argv[2] ?? 9222)
const OUT = 'D:/dsc/desktop/shots/out'
const TICK_MS = 400
const RING = 40
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 消息行的选择器：渲染层真正承载文字的那几种。 */
const ENTRY_SEL =
  '.entry-row, .entry-text, .entry-note, .turn-process, .entry-system, .plan-card, .entry-user'

let seq = 0
const pending = new Map()
let ws = null
/** 页面控制台最近的消息：React 报错、崩溃边界、样式告警都在这里。 */
const consoleLog = []
const send = (method, params) => {
  seq += 1
  const id = seq
  const promise = new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject })
    ws.send(JSON.stringify({ id, method, params }))
  })
  promise.catch(() => {})
  return promise
}

async function connect() {
  for (let i = 0; i < 60; i += 1) {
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
            // 控制台事件（没有 id）：留最近 30 条，抓现场时一起带走
            if (msg.method === 'Runtime.consoleAPICalled' || msg.method === 'Runtime.exceptionThrown') {
              const args = msg.params?.args ?? []
              const text =
                msg.method === 'Runtime.exceptionThrown'
                  ? `[exception] ${String(msg.params?.exceptionDetails?.text ?? '')} ${String(msg.params?.exceptionDetails?.exception?.description ?? '').slice(0, 300)}`
                  : String(args.map((a) => (a.value !== undefined ? String(a.value) : (a.description ?? a.type))).join(' ')).slice(0, 400)
              consoleLog.push(`${new Date().toISOString()} ${msg.params?.type ?? 'exception'} ${text}`)
              if (consoleLog.length > 30) consoleLog.shift()
              return
            }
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
      // 端口还没开
    }
    await sleep(500)
  }
  return null
}

const page = await connect()
if (page === null) {
  console.log(`连不上 127.0.0.1:${String(PORT)}。`)
  console.log('先完全退出 Pneuma，再用带调试端口的方式启动它：')
  console.log('  "D:\\pneuma-pkg\\win-unpacked\\Pneuma.exe" --remote-debugging-port=9222')
  console.log('然后重跑本脚本。')
  process.exit(1)
}

const evaluate = async (expression) => {
  const result = await send('Runtime.evaluate', {
    expression: `(async () => { ${expression} })()`,
    awaitPromise: true,
    returnByValue: true,
  })
  if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails).slice(0, 800))
  return result.result?.value
}

// 采一拍：只读，不写 DOM。
const PROBE = `
  const round = (n) => Math.round(n)
  const chat = document.querySelector('.chat')
  const inner = document.querySelector('.chat-inner')
  const composer = document.querySelector('.composer-zone')
  if (chat === null || inner === null) return { t: Date.now(), view: 'other' }
  const welcome = document.querySelector('.welcome') !== null
  const entries = Array.from(chat.querySelectorAll(${JSON.stringify(ENTRY_SEL)}))
  const entriesH = round(entries.reduce((sum, el) => sum + el.getBoundingClientRect().height, 0))
  const cr = chat.getBoundingClientRect()
  const points = [0.15, 0.35, 0.5, 0.65, 0.85].map((f) => ({ x: cr.left + cr.width / 2, y: cr.top + cr.height * f }))
  const hits = points.map((p) => {
    const stack = document.elementsFromPoint(p.x, p.y)
    return stack.some((el) => typeof el.closest === 'function' && el.closest(${JSON.stringify(ENTRY_SEL + ', .think-body, .tool-card, .entry-user')}) !== null)
  })
  const hitCount = hits.filter(Boolean).length
  // 谁把滚动高度撑出来的：遍历 .chat 全体后代，找 bottom 最深的那个（按内容坐标换算）。
  let deepest = -1e9
  let deepestCls = ''
  let deepestText = 0
  let deepestH = 0
  for (const el of chat.querySelectorAll('*')) {
    const b = el.getBoundingClientRect().bottom - cr.top + chat.scrollTop
    if (b > deepest) {
      deepest = b
      deepestCls = (el.className || '').toString().slice(0, 60) || el.tagName
      deepestText = (el.textContent ?? '').trim().length
      deepestH = round(el.getBoundingClientRect().height)
    }
  }
  const chatKids = Array.from(chat.children).map((el) => ({
    cls: (el.className || '').toString().slice(0, 40) || el.tagName,
    h: round(el.getBoundingClientRect().height),
    inlineH: el.style.height,
  }))
  const hiddenInside = Array.from(chat.querySelectorAll('[hidden]')).map((el) => ({
    cls: (el.className || '').toString().slice(0, 50),
    h: round(el.getBoundingClientRect().height),
    textLen: (el.textContent ?? '').trim().length,
  }))
  // 从最后一条消息行往上爬到 .chat，看哪一层被「跳过绘制」
  const chainBad = []
  const probeEl = entries.length === 0 ? null : entries[entries.length - 1]
  if (probeEl !== null) {
    let el = probeEl
    while (el !== null && el !== chat) {
      const cs = getComputedStyle(el)
      if (el.hasAttribute('hidden') || cs.contentVisibility !== 'visible' || cs.display === 'none' || cs.opacity === '0') {
        chainBad.push({
          cls: (el.className || '').toString().slice(0, 50),
          hidden: el.hasAttribute('hidden') ? el.getAttribute('hidden') : null,
          cv: cs.contentVisibility,
          ds: cs.display,
          op: cs.opacity,
        })
      }
      el = el.parentElement
    }
  }
  return {
    t: Date.now(),
    view: 'chat',
    welcome,
    hasComposer: composer !== null,
    sh: round(chat.scrollHeight),
    ch: round(chat.clientHeight),
    st: round(chat.scrollTop),
    innerTop: round(inner.getBoundingClientRect().top),
    innerH: round(inner.getBoundingClientRect().height),
    innerMarginTop: getComputedStyle(inner).marginTop,
    entries: entries.length,
    entriesH,
    hits,
    hitCount,
    deepest: { at: round(deepest), cls: deepestCls, h: deepestH, text: deepestText },
    chatKids,
    hiddenCount: hiddenInside.length,
    hiddenInside: hiddenInside.slice(0, 4),
    chainBad: chainBad.slice(0, 4),
    bodyText: document.body.innerText.length,
  }
`

// 深挖一次：摊开容器、消息列、消息行、祖先链与隐藏层。
const DETAIL = `
  const round = (n) => Math.round(n)
  const pick = (el) => {
    const cs = getComputedStyle(el)
    const r = el.getBoundingClientRect()
    return {
      cls: (el.className || '').toString().slice(0, 70),
      tag: el.tagName,
      h: round(r.height), w: round(r.width),
      top: round(r.top), bottom: round(r.bottom),
      ds: cs.display, op: cs.opacity, vis: cs.visibility, cv: cs.contentVisibility,
      ov: cs.overflow, pos: cs.position, tr: cs.transform, mt: cs.marginTop,
      inlineH: el.style.height, inlineOp: el.style.opacity,
      hidden: el.hasAttribute('hidden') ? el.getAttribute('hidden') : null,
      textLen: (el.textContent ?? '').trim().length,
      textHead: (el.textContent ?? '').trim().slice(0, 60),
    }
  }
  const chat = document.querySelector('.chat')
  const inner = document.querySelector('.chat-inner')
  const entries = chat === null ? [] : Array.from(chat.querySelectorAll(${JSON.stringify(ENTRY_SEL)}))
  const cr = chat === null ? null : chat.getBoundingClientRect()
  const points = cr === null ? [] : [0.15, 0.35, 0.5, 0.65, 0.85].map((f) => ({
    x: round(cr.left + cr.width / 2),
    y: round(cr.top + cr.height * f),
    stack: document.elementsFromPoint(cr.left + cr.width / 2, cr.top + cr.height * f).slice(0, 6)
      .map((el) => ((el.className || '').toString().slice(0, 46) || el.tagName)),
  }))
  // 出事行的完整祖先链（一直到 body），这是「谁跳过绘制」的直接证据
  const chain = []
  const tail = entries.length === 0 ? null : entries[entries.length - 1]
  if (tail !== null) {
    let el = tail
    while (el !== null) {
      chain.push(pick(el))
      el = el.parentElement
    }
  }
  return {
    t: Date.now(),
    url: location.href,
    containers: ['.thread-main', '.thread-zone', '.chat', '.chat-inner', '.composer-zone']
      .map((sel) => {
        const el = document.querySelector(sel)
        if (el === null) return { sel, missing: true }
        const cs = getComputedStyle(el)
        const r = el.getBoundingClientRect()
        return {
          sel, h: round(r.height), top: round(r.top), ds: cs.display, flex: cs.flex,
          ov: cs.overflow, pos: cs.position, cv: cs.contentVisibility, mt: cs.marginTop,
          scrollH: el.scrollHeight, clientH: el.clientHeight,
          inline: { h: el.style.height, mt: el.style.marginTop, display: el.style.display },
        }
      }),
    innerChildren: inner === null ? [] : Array.from(inner.children).map(pick),
    chatKids: chat === null ? [] : Array.from(chat.children).map(pick),
    culpritChain: (() => {
      if (chat === null) return []
      const cr = chat.getBoundingClientRect()
      let best = null
      let bestAt = -1e9
      for (const el of chat.querySelectorAll('*')) {
        const at = el.getBoundingClientRect().bottom - cr.top + chat.scrollTop
        if (at > bestAt) { bestAt = at; best = el }
      }
      const chain = []
      let el = best
      while (el !== null && chain.length < 14) { chain.push(pick(el)); el = el.parentElement }
      return chain
    })(),
    entries: entries.slice(-24).map(pick),
    points,
    chain,
    hiddenAll: Array.from(document.querySelectorAll('[hidden]')).slice(0, 12).map(pick),
  }
`

mkdirSync(OUT, { recursive: true })
const ring = []
let lastState = 'unknown'
let lastProbeEmpty = false
let samples = 0
let captures = 0

console.log(`看门狗 v2 已连上：${String(page.title ?? '')}`)
console.log(`每 ${String(TICK_MS)}ms 采一拍；空白判定看「5 点命中 0 个」，落盘到 ${OUT}`)
console.log('按 Ctrl+C 停。')

for (;;) {
  let probe
  try {
    probe = await evaluate(PROBE)
  } catch (error) {
    console.log(`采集中断（页面可能在切会话 / 重载）：${String(error).slice(0, 120)}`)
    await sleep(1500)
    continue
  }

  if (probe === undefined || probe.view !== 'chat') {
    await sleep(TICK_MS)
    continue
  }

  ring.push(probe)
  if (ring.length > RING) ring.shift()

  // 时间线兜底：每 5 拍（约 2 秒）往日志里补一行。判定漏报时，这份日志还能看出
  // 「命中数什么时候掉过、掉了多久」，不至于一点线索都没留下。
  samples += 1
  if (samples % 5 === 0) {
    appendFileSync(
      join(OUT, 'blank-timeline.log'),
      `${new Date().toISOString()} hits=${String(probe.hitCount)}/5 entries=${String(probe.entries)} ` +
        `entriesH=${String(probe.entriesH)} hidden=${String(probe.hiddenCount)} chainBad=${String(probe.chainBad.length)} ` +
        `st=${String(probe.st)} sh=${String(probe.sh)} ch=${String(probe.ch)}\n`,
      'utf8',
    )
  }

  const empty =
    probe.hasComposer &&
    !probe.welcome &&
    probe.ch > 300 &&
    (probe.entries === 0 || probe.hitCount === 0)
  // 连续两拍才算数（约 800ms），躲开切会话与首行的加载空档
  const blank = empty && lastProbeEmpty
  lastProbeEmpty = empty
  const state = blank ? 'blank' : 'ok'

  if (state !== lastState) {
    if (blank) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      const detail = await evaluate(DETAIL).catch((error) => ({ error: String(error) }))
      const shot = await send('Page.captureScreenshot', { format: 'png' }).catch(() => null)

      // 空白是否自己恢复、多久恢复：这是「瞬时」与「卡死」的分界
      const startedAt = Date.now()
      let healedAt = null
      for (let i = 0; i < 60; i += 1) {
        await sleep(250)
        const again = await evaluate(PROBE).catch(() => null)
        if (again !== null && again.view === 'chat' && !again.welcome && again.hitCount > 0) {
          healedAt = Date.now()
          break
        }
      }
      const after = healedAt === null ? null : await evaluate(PROBE).catch(() => null)

      captures += 1
      const jsonPath = join(OUT, `blank-${stamp}.json`)
      writeFileSync(
        jsonPath,
        `${JSON.stringify(
          {
            capturedAt: new Date().toISOString(),
            blankMs: healedAt === null ? null : healedAt - startedAt,
            before: ring.slice(),
            atBlank: probe,
            afterHeal: after,
            consoleLog: consoleLog.slice(),
            detail,
          },
          null,
          2,
        )}\n`,
        'utf8',
      )
      if (shot !== null) writeFileSync(join(OUT, `blank-${stamp}.png`), Buffer.from(shot.data, 'base64'))
      // 整块 HTML 一起带走：万一下次分析还缺字段，不至于再等一次复现
      const html = await evaluate(
        'const c = document.querySelector(".chat"); return c === null ? "" : c.outerHTML.slice(0, 400000)',
      ).catch(() => '')
      if (typeof html === 'string' && html !== '') writeFileSync(join(OUT, `blank-${stamp}.html`), html, 'utf8')

      console.log('')
      console.log(`[${new Date().toLocaleTimeString()}] 抓到空白 #${String(captures)}`)
      console.log(
        `  .chat scrollTop=${String(probe.st)} scrollHeight=${String(probe.sh)} clientHeight=${String(probe.ch)}`,
      )
      console.log(
        `  消息行 ${String(probe.entries)} 个 / 合计 ${String(probe.entriesH)}px；5 点命中 ${String(probe.hitCount)}/5`,
      )
      console.log(
        `  .chat 子项：${probe.chatKids.map((k) => `${k.cls} h=${k.h} inline=${k.inlineH || '-'}`).join(' | ')}`,
      )
      console.log(
        `  撑得最深的元素：${probe.deepest.cls} 高 ${String(probe.deepest.h)}px，bottom 到内容坐标 ${String(probe.deepest.at)}（scrollHeight=${String(probe.sh)}）`,
      )
      console.log(
        `  .chat 内 [hidden] ${String(probe.hiddenCount)} 个；出事行祖先链异常 ${String(probe.chainBad.length)} 层`,
      )
      for (const bad of probe.chainBad) console.log(`    - ${bad.cls} hidden=${String(bad.hidden)} cv=${bad.cv} ds=${bad.ds} op=${bad.op}`)
      console.log(`  ${healedAt === null ? '15 秒内没有自己恢复（卡死型）' : `自己恢复了，用时 ${String(healedAt - startedAt)}ms`}`)
      console.log(`  读数：${jsonPath}`)
      console.log('')
      await sleep(TICK_MS)
      lastState = 'ok'
      continue
    }
    console.log(
      `[${String(new Date().toLocaleTimeString())}] 状态 ${lastState} → ${state}` +
        `（命中 ${String(probe.hitCount)}/5，消息行 ${String(probe.entries)} 个）`,
    )
    lastState = state
  }

  await sleep(TICK_MS)
}
