/**
 * 一次性现场快照（看门狗没认领时用）：连 9222 抓当前这一拍的完整几何。
 * 用法：node desktop/shots/_snap-blank.mjs [port]
 */
const PORT = Number(process.argv[2] ?? 9222)
let seq = 0
const pending = new Map()
const ws = new WebSocket((await (await fetch(`http://127.0.0.1:${String(PORT)}/json/list`)).json()).find((p) => p.type === 'page' && String(p.url).startsWith('http')).webSocketDebuggerUrl)
await new Promise((r, j) => {
  ws.addEventListener('open', r, { once: true })
  ws.addEventListener('error', j, { once: true })
})
ws.addEventListener('message', (e) => {
  const m = JSON.parse(String(e.data))
  const w = pending.get(m.id)
  if (w === undefined) return
  pending.delete(m.id)
  if (m.error) w.j(new Error(JSON.stringify(m.error)))
  else w.r(m.result)
})
const send = (method, params) => {
  seq += 1
  const id = seq
  const p = new Promise((r, j) => {
    pending.set(id, { r, j })
    ws.send(JSON.stringify({ id, method, params }))
  })
  p.catch(() => {})
  return p
}
await send('Runtime.enable')
const expr = `
  const round = (n) => Math.round(n)
  const info = (el) => {
    const cs = getComputedStyle(el)
    const r = el.getBoundingClientRect()
    return {
      tag: el.tagName,
      cls: (el.className || '').toString().slice(0, 80),
      h: round(r.height), w: round(r.width),
      top: round(r.top), left: round(r.left),
      ds: cs.display, op: cs.opacity, vis: cs.visibility,
      cv: cs.contentVisibility, ov: cs.overflow, pos: cs.position,
      tr: cs.transform, mt: cs.marginTop, flex: cs.flex,
      inlineH: el.style.height, inlineOp: el.style.opacity,
      hidden: el.hasAttribute('hidden') ? el.getAttribute('hidden') : null,
      textLen: (el.textContent ?? '').trim().length,
      head: (el.textContent ?? '').trim().slice(0, 48),
    }
  }
  const chat = document.querySelector('.chat')
  const inner = document.querySelector('.chat-inner')
  const zone = document.querySelector('.thread-zone')
  const main = document.querySelector('.thread-main')
  const composer = document.querySelector('.composer-zone')
  const cr = chat === null ? null : chat.getBoundingClientRect()
  const probePoint = cr === null ? null : { x: round(cr.left + cr.width / 2), y: round(cr.top + cr.height / 2) }
  const hit = probePoint === null ? [] : document.elementsFromPoint(probePoint.x, probePoint.y).slice(0, 6).map((el) => (el.className || '').toString().slice(0, 60) || el.tagName)
  return {
    url: location.href,
    welcome: document.querySelector('.welcome') !== null,
    viewport: { w: innerWidth, h: innerHeight },
    composer: composer === null ? null : info(composer),
    main: main === null ? null : info(main),
    zone: zone === null ? null : info(zone),
    chat: chat === null ? null : { ...info(chat), scrollTop: round(chat.scrollTop), scrollH: chat.scrollHeight, clientH: chat.clientHeight },
    inner: inner === null ? null : { ...info(inner), scrollH: inner.scrollHeight, clientH: inner.clientHeight, children: inner.children.length },
    chatChildren: chat === null ? [] : Array.from(chat.children).map(info),
    innerChildren: inner === null ? [] : Array.from(inner.children).map(info),
    entries: Array.from(document.querySelectorAll('.chat .entry-row, .chat .entry-text, .chat .entry-note, .chat .turn-process, .chat .entry-system, .chat .plan-card, .chat .entry-user')).map(info),
    point: { ...probePoint, hit },
    bodyTextHead: document.body.innerText.trim().slice(0, 200),
    bodyTextLen: document.body.innerText.length,
  }
`
const res = await send('Runtime.evaluate', { expression: `(async () => { ${expr} })()`, awaitPromise: true, returnByValue: true })
if (res.exceptionDetails) {
  console.log('EVAL ERROR', JSON.stringify(res.exceptionDetails).slice(0, 500))
} else {
  const v = res.result.value
  const { writeFileSync } = await import('node:fs')
  writeFileSync('D:/dsc/desktop/shots/out/snap-now.json', `${JSON.stringify(v, null, 2)}\n`, 'utf8')
  console.log('=== chat ===')
  console.log(JSON.stringify(v.chat))
  console.log('=== inner ===')
  console.log(JSON.stringify(v.inner))
  console.log('=== innerChildren ===')
  for (const c of v.innerChildren) console.log(JSON.stringify(c))
  console.log('=== chatChildren ===')
  for (const c of v.chatChildren) console.log(JSON.stringify(c))
  console.log('=== entries (' + v.entries.length + ') ===')
  for (const e of v.entries.slice(-8)) console.log(JSON.stringify(e))
  console.log('=== point ===', JSON.stringify(v.point))
  console.log('=== bodyTextLen ===', v.bodyTextLen, JSON.stringify(v.bodyTextHead.slice(0, 80)))
  const shot = await send('Page.captureScreenshot', { format: 'png' })
  writeFileSync('D:/dsc/desktop/shots/out/snap-now.png', Buffer.from(shot.data, 'base64'))
  console.log('saved: desktop/shots/out/snap-now.json + .png')
}
ws.close()
process.exit(0)
