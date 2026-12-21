/**
 * 实时看屏的透明叠加层窗口（桌面主进程侧）。
 *
 * ## 它做什么
 *
 * - 建一个覆盖**整个虚拟桌面**（所有显示器并集）的无边框透明窗口：始终置顶、不抢焦点、
 *   不进任务栏、鼠标完全穿透（`setIgnoreMouseEvents(true, { forward: true })`）。
 * - 用 koffi 调 `SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE)`，让这张叠加层
 *   不出现在自己的屏幕采集里（否则标注会被模型看到，形成反馈环）。
 * - 透明窗口自己只画一张全屏 canvas；绘制指令经 `executeJavaScript` 送进去，进程隔离、
 *   不暴露任何 Node 能力（`sandbox: true` + `contextIsolation: true` + 无 preload）。
 * - 显示期间注册全局快捷键 `Ctrl+Shift+F12` 作紧急停止，回调推 `live-stop-requested`
 *   给主窗口并立刻收起叠加层。
 *
 * 浏览器里（没有 Electron）没有这一层，界面插件按「原生桥不可用」如实提示。
 *
 * @module desktop/main/live-overlay
 */
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { BrowserWindow, globalShortcut, screen } from 'electron'

/** 叠加层显示区域的 DIP 矩形（= 虚拟桌面并集）。 */
export interface LiveRect {
  x: number
  y: number
  width: number
  height: number
}

/** 一台显示器的信息（DIP bounds + 系统缩放）。 */
export interface LiveDisplayView {
  id: number
  bounds: LiveRect
  /** 物理屏幕像素矩形（给 koffi SendInput 的坐标换算用；DIP × scaleFactor）。 */
  physicalBounds: LiveRect
  scaleFactor: number
  primary: boolean
}

/** `liveDisplayInfo` 的返回值：界面拿它把归一化坐标换算成叠加层 canvas 坐标。 */
export interface LiveDisplayInfoView {
  primary: LiveDisplayView
  displays: LiveDisplayView[]
  virtualBounds: LiveRect
  overlay: { shown: boolean; excludedFromCapture: boolean; excludeError?: string }
  /** 已注册成功时的急停快捷键；未注册 / 注册失败为空串（不谎报可用）。 */
  stopShortcut: string
  stopShortcutRegistered?: boolean
  stopShortcutError?: string
}

/** 显示 / 隐藏 / 绘制的结果（native handler 直接回给界面）。 */
export interface LiveOverlayState {
  shown: boolean
  bounds: LiveRect
  excludedFromCapture: boolean
  excludeError?: string
  stopShortcut: string
  stopShortcutRegistered?: boolean
  stopShortcutError?: string
}

const STOP_SHORTCUT = 'CommandOrControl+Shift+F12'
const WDA_EXCLUDEFROMCAPTURE = 0x11

let overlayWindow: BrowserWindow | null = null
let targetWindow: BrowserWindow | null = null
let shortcutRegistered = false
let shortcutError: string | undefined
let excluded = false
let excludeError: string | undefined
let loaded = false
let pendingOps: unknown[] | null = null
let pendingBanner: { text: string; tone: 'info' | 'warn' | 'error'; ttlMs: number } | null = null

/** 虚拟桌面并集（DIP）。所有显示器拼起来，含负坐标。 */
function virtualBounds(): LiveRect {
  const displays = screen.getAllDisplays()
  if (displays.length === 0) return { x: 0, y: 0, width: 1920, height: 1080 }
  let left = Number.POSITIVE_INFINITY
  let top = Number.POSITIVE_INFINITY
  let right = Number.NEGATIVE_INFINITY
  let bottom = Number.NEGATIVE_INFINITY
  for (const display of displays) {
    left = Math.min(left, display.bounds.x)
    top = Math.min(top, display.bounds.y)
    right = Math.max(right, display.bounds.x + display.bounds.width)
    bottom = Math.max(bottom, display.bounds.y + display.bounds.height)
  }
  return {
    x: Math.round(left),
    y: Math.round(top),
    width: Math.max(1, Math.round(right - left)),
    height: Math.max(1, Math.round(bottom - top)),
  }
}

/** 把 Electron 的 Display 列表整理成界面要的形状。 */
export function liveDisplayInfo(): LiveDisplayInfoView {
  const primaryId = screen.getPrimaryDisplay().id
  const views: LiveDisplayView[] = screen.getAllDisplays().map((display) => {
    const bounds = {
      x: Math.round(display.bounds.x),
      y: Math.round(display.bounds.y),
      width: Math.round(display.bounds.width),
      height: Math.round(display.bounds.height),
    }
    let physicalBounds: LiveRect
    try {
      const rect = screen.dipToScreenRect(null, display.bounds)
      physicalBounds = {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.max(1, Math.round(rect.width)),
        height: Math.max(1, Math.round(rect.height)),
      }
    } catch {
      physicalBounds = {
        x: Math.round(bounds.x * display.scaleFactor),
        y: Math.round(bounds.y * display.scaleFactor),
        width: Math.max(1, Math.round(bounds.width * display.scaleFactor)),
        height: Math.max(1, Math.round(bounds.height * display.scaleFactor)),
      }
    }
    return {
      id: display.id,
      bounds,
      physicalBounds,
      scaleFactor: display.scaleFactor,
      primary: display.id === primaryId,
    }
  })
  const primary = views.find((view) => view.primary) ?? views[0] ?? {
    id: 0,
    bounds: { x: 0, y: 0, width: 1920, height: 1080 },
    physicalBounds: { x: 0, y: 0, width: 1920, height: 1080 },
    scaleFactor: 1,
    primary: true,
  }
  return {
    primary,
    displays: views,
    virtualBounds: virtualBounds(),
    overlay: {
      shown: overlayWindow !== null && !overlayWindow.isDestroyed() && overlayWindow.isVisible(),
      excludedFromCapture: excluded,
      ...(excludeError === undefined ? {} : { excludeError }),
    },
    stopShortcut: shortcutRegistered ? STOP_SHORTCUT : '',
    stopShortcutRegistered: shortcutRegistered,
    ...(shortcutError === undefined ? {} : { stopShortcutError: shortcutError }),
  }
}

/** 透明叠加层的 HTML：一张全屏 canvas + 两个全局绘制入口。 */
function overlayHtml(): string {
  return `<!doctype html>
<html><head><meta charset="utf-8">
<style>
html,body{margin:0;padding:0;width:100%;height:100%;background:transparent;overflow:hidden}
canvas{position:fixed;left:0;top:0;width:100%;height:100%;display:block;pointer-events:none}
</style></head><body>
<canvas id="live-overlay-canvas"></canvas>
<script>
(function () {
  var canvas = document.getElementById('live-overlay-canvas');
  var ctx = canvas.getContext('2d');
  var ops = [];
  var banner = null;
  var bannerTimer = 0;
  var raf = 0;

  function schedule() {
    if (raf !== 0) return;
    raf = requestAnimationFrame(function () { raf = 0; render(); });
  }

  function resize() {
    var w = Math.max(1, window.innerWidth);
    var h = Math.max(1, window.innerHeight);
    var dpr = window.devicePixelRatio || 1;
    var pw = Math.round(w * dpr);
    var ph = Math.round(h * dpr);
    if (canvas.width !== pw || canvas.height !== ph) { canvas.width = pw; canvas.height = ph; }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    schedule();
  }

  function roundRect(x, y, w, h, r) {
    var radius = Math.max(0, Math.min(r, w / 2, h / 2));
    ctx.beginPath();
    ctx.moveTo(x + radius, y);
    ctx.arcTo(x + w, y, x + w, y + h, radius);
    ctx.arcTo(x + w, y + h, x, y + h, radius);
    ctx.arcTo(x, y + h, x, y, radius);
    ctx.arcTo(x, y, x + w, y, radius);
    ctx.closePath();
  }

  function safeHex(value, fallback) {
    return typeof value === 'string' && /^#[0-9a-fA-F]{6}$/.test(value) ? value : fallback;
  }

  function withAlpha(hex, alpha) {
    var r = parseInt(hex.slice(1, 3), 16);
    var g = parseInt(hex.slice(3, 5), 16);
    var b = parseInt(hex.slice(5, 7), 16);
    return 'rgba(' + r + ',' + g + ',' + b + ',' + alpha + ')';
  }

  function num(value, fallback) {
    return typeof value === 'number' && isFinite(value) ? value : fallback;
  }

  function drawPill(text, x, y, color, anchor) {
    var lines = String(text).split(/\\r?\\n/).slice(0, 6);
    ctx.font = '600 15px "Segoe UI", "Microsoft YaHei", sans-serif';
    var paddingX = 10;
    var lineHeight = 21;
    var widths = lines.map(function (line) { return ctx.measureText(line).width; });
    var boxW = Math.max.apply(null, widths) + paddingX * 2;
    var boxH = lines.length * lineHeight + 10;
    var bx = anchor === 'center' ? x - boxW / 2 : x;
    var by = anchor === 'center' ? y - boxH - 10 : y;
    var minX = 4;
    var maxX = Math.max(minX, window.innerWidth - boxW - 4);
    bx = Math.max(minX, Math.min(maxX, bx));
    by = Math.max(4, Math.min(Math.max(4, window.innerHeight - boxH - 4), by));
    roundRect(bx, by, boxW, boxH, 9);
    ctx.fillStyle = 'rgba(14, 16, 22, 0.92)';
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = color;
    ctx.stroke();
    ctx.fillStyle = '#ffffff';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    for (var i = 0; i < lines.length; i += 1) {
      ctx.fillText(lines[i], bx + paddingX, by + 6 + i * lineHeight);
    }
    return boxH;
  }

  function drawArrowHead(ax, ay, bx, by, color, lineWidth) {
    var angle = Math.atan2(by - ay, bx - ax);
    var size = Math.max(11, lineWidth * 4);
    ctx.beginPath();
    ctx.moveTo(bx, by);
    ctx.lineTo(bx - size * Math.cos(angle - Math.PI / 6), by - size * Math.sin(angle - Math.PI / 6));
    ctx.lineTo(bx - size * Math.cos(angle + Math.PI / 6), by - size * Math.sin(angle + Math.PI / 6));
    ctx.closePath();
    ctx.fillStyle = color;
    ctx.fill();
  }

  function render() {
    ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);
    for (var index = 0; index < ops.length; index += 1) {
      var op = ops[index];
      if (!op || typeof op !== 'object') continue;
      var color = safeHex(op.color, '#ff5a36');
      var lineWidth = Math.max(2, Math.min(10, num(op.lineWidth, 3)));
      ctx.save();
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.shadowColor = 'rgba(0, 0, 0, 0.55)';
      ctx.shadowBlur = 6;
      var x = num(op.x, 0);
      var y = num(op.y, 0);
      if (op.type === 'box' || op.type === 'rect') {
        var w = Math.max(1, num(op.width, 0));
        var h = Math.max(1, num(op.height, 0));
        roundRect(x, y, w, h, 10);
        ctx.fillStyle = withAlpha(color, 0.12);
        ctx.fill();
        ctx.lineWidth = lineWidth;
        ctx.strokeStyle = color;
        ctx.shadowBlur = 0;
        ctx.stroke();
        if (typeof op.text === 'string' && op.text !== '') drawPill(op.text, x, y - 4, color, 'bottom');
      } else if (op.type === 'circle') {
        var d = Math.max(num(op.width, 60), num(op.height, num(op.width, 60)), 12);
        if (op.width === undefined && op.height === undefined) d = 60;
        ctx.beginPath();
        ctx.ellipse(x, y, Math.max(6, num(op.width, d) / 2), Math.max(6, num(op.height, d) / 2), 0, 0, Math.PI * 2);
        ctx.fillStyle = withAlpha(color, 0.14);
        ctx.fill();
        ctx.lineWidth = lineWidth;
        ctx.strokeStyle = color;
        ctx.stroke();
        if (typeof op.text === 'string' && op.text !== '') drawPill(op.text, x, y, color, 'center');
      } else if (op.type === 'line' || op.type === 'arrow') {
        var tx = num(op.toX, x);
        var ty = num(op.toY, y);
        ctx.beginPath();
        ctx.moveTo(x, y);
        ctx.lineTo(tx, ty);
        ctx.lineWidth = lineWidth;
        ctx.strokeStyle = color;
        ctx.stroke();
        if (op.type === 'arrow') drawArrowHead(x, y, tx, ty, color, lineWidth);
      } else if (op.type === 'text') {
        drawPill(typeof op.text === 'string' ? op.text : '', x, y, color, 'top');
      } else if (op.type === 'label') {
        drawPill(typeof op.text === 'string' ? op.text : '', x, y, color, 'top');
      } else if (op.type === 'ink') {
        var pts = Array.isArray(op.points) ? op.points : [];
        if (pts.length >= 2) {
          ctx.beginPath();
          ctx.moveTo(num(pts[0].x, 0), num(pts[0].y, 0));
          for (var p = 1; p < pts.length; p += 1) {
            ctx.lineTo(num(pts[p].x, 0), num(pts[p].y, 0));
          }
          ctx.lineWidth = lineWidth;
          ctx.strokeStyle = color;
          ctx.stroke();
        }
      }
      ctx.restore();
    }
    if (banner && typeof banner.text === 'string' && banner.text !== '') {
      var toneColor = banner.tone === 'warn' ? '#f59e0b' : banner.tone === 'error' ? '#ef4444' : '#60a5fa';
      ctx.save();
      ctx.font = '600 15px "Segoe UI", "Microsoft YaHei", sans-serif';
      var label = banner.text.length > 90 ? banner.text.slice(0, 90) + '…' : banner.text;
      var boxW = Math.min(Math.max(120, window.innerWidth - 48), ctx.measureText(label).width + 36);
      var boxH = 36;
      var bx = Math.round((window.innerWidth - boxW) / 2);
      var by = 14;
      roundRect(bx, by, boxW, boxH, 12);
      ctx.fillStyle = 'rgba(14, 16, 22, 0.92)';
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = toneColor;
      ctx.stroke();
      ctx.fillStyle = '#ffffff';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, bx + boxW / 2, by + boxH / 2, boxW - 24);
      ctx.restore();
    }
  }

  window.addEventListener('resize', resize);
  window.__liveOverlayDraw = function (next) {
    ops = Array.isArray(next) ? next : [];
    schedule();
  };
  window.__liveOverlayClear = function () {
    ops = [];
    banner = null;
    if (bannerTimer) { clearTimeout(bannerTimer); bannerTimer = 0; }
    schedule();
  };
  window.__liveOverlayBanner = function (nextText, nextTone, ttlMs) {
    if (bannerTimer) { clearTimeout(bannerTimer); bannerTimer = 0; }
    if (typeof nextText !== 'string' || nextText.trim() === '') {
      banner = null;
      schedule();
      return;
    }
    banner = {
      text: nextText.slice(0, 200),
      tone: nextTone === 'warn' ? 'warn' : nextTone === 'error' ? 'error' : 'info',
    };
    var wait = typeof ttlMs === 'number' && isFinite(ttlMs) ? ttlMs : 0;
    if (wait > 0) {
      bannerTimer = setTimeout(function () { banner = null; bannerTimer = 0; schedule(); }, Math.min(60000, wait));
    }
    schedule();
  };
  resize();
})();
</script>
</body></html>`
}

/** koffi 的最小形状（只声明用到的入口）。 */
interface KoffiLike {
  load(name: string): { func(convention: string, name: string, result: string, args: string[]): (...args: unknown[]) => unknown }
}

/**
 * 加载 koffi：先按正常模块解析找，打包版再退到随应用携带的 dsc-core 运行时里找。
 * 加载失败不崩主进程——叠加层照常工作，只是不保证不出现在采集画面里，原因写进状态。
 */
function loadKoffi(): KoffiLike {
  const require = createRequire(join(__dirname, 'package.json'))
  const candidates: string[] = ['koffi']
  if (process.resourcesPath !== undefined && process.resourcesPath !== '') {
    candidates.push(join(process.resourcesPath, 'dsc-core', 'node_modules', 'koffi'))
  }
  candidates.push(join(__dirname, '..', '..', '..', 'node_modules', 'koffi'))
  let lastError: unknown = new Error('没有候选路径')
  for (const candidate of candidates) {
    try {
      const loaded = require(candidate) as unknown
      if (loaded !== null && typeof loaded === 'object' && typeof (loaded as KoffiLike).load === 'function') {
        return loaded as KoffiLike
      }
      lastError = new Error('koffi 模块形状不对')
    } catch (error) {
      lastError = error
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError))
}

/**
 * 让任意窗口不出现在屏幕采集里（Windows 10 2004+）。
 *
 * 传 HWND 用 `uintptr_t`；`getNativeWindowHandle()` 在 64 位是 8 字节小端。
 * 失败只返回原因不抛：这层是「防反馈环」的增强，不是窗口能不能显示的前提。
 */
export function excludeWindowFromCapture(win: BrowserWindow): { excluded: boolean; error?: string } {
  if (process.platform !== 'win32') {
    return { excluded: false, error: '仅 Windows 支持将窗口排除出采集' }
  }
  try {
    const handle = win.getNativeWindowHandle()
    const hwnd = handle.length >= 8 ? Number(handle.readBigUInt64LE(0)) : Number(handle.readUInt32LE(0))
    const koffi = loadKoffi()
    const user32 = koffi.load('user32.dll')
    const setWindowDisplayAffinity = user32.func('__stdcall', 'SetWindowDisplayAffinity', 'int', ['uintptr_t', 'uint32'])
    const ok = Number(setWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE)) !== 0
    if (ok) return { excluded: true }
    const getLastError = koffi.load('kernel32.dll').func('__stdcall', 'GetLastError', 'uint32', ['void *'])
    return { excluded: false, error: `SetWindowDisplayAffinity 返回 0（Win32 错误码 ${String(getLastError())}）` }
  } catch (error) {
    return { excluded: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/** 叠加层自己的排除采集：结果记进模块状态供 `liveDisplayInfo` 报告。 */
function excludeFromCapture(win: BrowserWindow): void {
  const result = excludeWindowFromCapture(win)
  excluded = result.excluded
  excludeError = result.error
}

/** 当前叠加层状态（给 native handler 回值）。 */
function overlayState(): LiveOverlayState {
  return {
    shown: overlayWindow !== null && !overlayWindow.isDestroyed() && overlayWindow.isVisible(),
    bounds: virtualBounds(),
    excludedFromCapture: excluded,
    ...(excludeError === undefined ? {} : { excludeError }),
    stopShortcut: shortcutRegistered ? STOP_SHORTCUT : '',
    stopShortcutRegistered: shortcutRegistered,
    ...(shortcutError === undefined ? {} : { stopShortcutError: shortcutError }),
  }
}

/** 把队列里的绘制指令送进叠加层页面。 */
function pushOps(win: BrowserWindow, ops: unknown[]): void {
  const payload = JSON.stringify(ops).replace(/</g, '\\u003c')
  void win.webContents
    .executeJavaScript(`window.__liveOverlayDraw && window.__liveOverlayDraw(${payload})`, true)
    .catch((error: unknown) => {
      process.stderr.write(
        `[dsc-desktop] 叠加层绘制失败：${error instanceof Error ? error.message : String(error)}\n`,
      )
    })
}

/** 注册紧急停止快捷键（仅在叠加层显示期间持有）；失败写 stderr 并把失败状态带给界面。 */
function registerStopShortcut(): void {
  if (shortcutRegistered) return
  try {
    const registered = globalShortcut.register(STOP_SHORTCUT, () => {
      targetWindow?.webContents.send('dsc:live-stop-requested')
      hideLiveOverlay()
    })
    shortcutRegistered = registered === true
    if (shortcutRegistered) {
      shortcutError = undefined
      return
    }
    shortcutError = `快捷键 ${STOP_SHORTCUT} 可能已被其它程序占用`
    process.stderr.write(`[dsc-desktop] 急停快捷键注册失败：${shortcutError}\n`)
  } catch (error) {
    shortcutRegistered = false
    shortcutError = error instanceof Error ? error.message : String(error)
    process.stderr.write(`[dsc-desktop] 急停快捷键注册异常：${shortcutError}\n`)
  }
}

function unregisterStopShortcut(): void {
  if (!shortcutRegistered) return
  try {
    globalShortcut.unregister(STOP_SHORTCUT)
  } catch {
    // 退出阶段注册表可能已经清空，忽略
  }
  shortcutRegistered = false
}

/** 显示叠加层（已显示则只更新几何并重新置顶）。 */
export function showLiveOverlay(target: BrowserWindow | null): LiveOverlayState {
  targetWindow = target
  const bounds = virtualBounds()
  registerStopShortcut()
  if (overlayWindow !== null && !overlayWindow.isDestroyed()) {
    overlayWindow.setBounds(bounds)
    overlayWindow.showInactive()
    excludeFromCapture(overlayWindow)
    return overlayState()
  }
  payloadReset()
  loaded = false
  excluded = false
  excludeError = undefined
  const win = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    transparent: true,
    frame: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    focusable: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    hasShadow: false,
    show: false,
    backgroundColor: '#00000000',
    title: 'Pneuma Live Overlay',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
      devTools: false,
    },
  })
  overlayWindow = win
  win.setIgnoreMouseEvents(true, { forward: true })
  win.setAlwaysOnTop(true, 'screen-saver')
  win.setBounds(bounds)
  // 建窗后立刻设「排除出采集」：别等 ready-to-show，采集可能先开始
  excludeFromCapture(win)
  try {
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
  } catch {
    // 仅部分平台支持，忽略
  }
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', (event) => {
    event.preventDefault()
  })
  win.webContents.once('did-finish-load', () => {
    loaded = true
    if (pendingOps !== null) {
      const ops = pendingOps
      pendingOps = null
      pushOps(win, ops)
    }
    if (pendingBanner !== null) {
      const banner = pendingBanner
      pendingBanner = null
      pushBanner(win, banner.text, banner.tone, banner.ttlMs)
    }
  })
  win.once('ready-to-show', () => {
    win.showInactive()
    excludeFromCapture(win)
  })
  win.on('closed', () => {
    if (overlayWindow === win) overlayWindow = null
    loaded = false
    pendingOps = null
    unregisterStopShortcut()
  })
  void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(overlayHtml())}`)
  return overlayState()
}

function payloadReset(): void {
  pendingOps = null
  pendingBanner = null
}

/** 把顶部横幅（标签 / 安全提示 / 待确认）送进叠加层页面。 */
function pushBanner(win: BrowserWindow, text: string, tone: string, ttlMs: number): void {
  const call = `window.__liveOverlayBanner && window.__liveOverlayBanner(${JSON.stringify(text)}, ${JSON.stringify(tone)}, ${String(ttlMs)})`
  void win.webContents.executeJavaScript(call, true).catch((error: unknown) => {
    process.stderr.write(
      `[dsc-desktop] 叠加层横幅失败：${error instanceof Error ? error.message : String(error)}\n`,
    )
  })
}

/** 在叠加层顶部显示一条横幅（text 为空清除；ttlMs>0 自动消失）。 */
export function bannerLiveOverlay(payload: unknown): LiveOverlayState {
  const record =
    payload !== null && typeof payload === 'object' && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : {}
  const text = typeof record['text'] === 'string' ? record['text'].slice(0, 500) : ''
  const rawTone = record['tone']
  const tone = rawTone === 'warn' || rawTone === 'error' ? rawTone : 'info'
  const rawTtl = record['ttlMs']
  const ttlMs =
    typeof rawTtl === 'number' && Number.isFinite(rawTtl) ? Math.min(60_000, Math.max(0, Math.round(rawTtl))) : 0
  const win = overlayWindow
  if (win === null || win.isDestroyed()) return overlayState()
  if (!loaded) {
    pendingBanner = { text, tone, ttlMs }
    return overlayState()
  }
  pushBanner(win, text, tone, ttlMs)
  return overlayState()
}

/** 隐藏并销毁叠加层（停会话、退出、急停都走这里）。 */
export function hideLiveOverlay(): LiveOverlayState {
  unregisterStopShortcut()
  shortcutError = undefined
  const win = overlayWindow
  overlayWindow = null
  loaded = false
  pendingOps = null
  pendingBanner = null
  excluded = false
  excludeError = undefined
  if (win !== null && !win.isDestroyed()) {
    win.destroy()
  }
  return overlayState()
}

/** 清空叠加层上的所有标注。 */
export function clearLiveOverlay(): LiveOverlayState {
  const win = overlayWindow
  if (win === null || win.isDestroyed()) return overlayState()
  if (!loaded) {
    pendingOps = []
    pendingBanner = null
    return overlayState()
  }
  void win.webContents
    .executeJavaScript('window.__liveOverlayClear && window.__liveOverlayClear()', true)
    .catch(() => undefined)
  return overlayState()
}

/** 绘制一组叠加层标注（坐标是叠加层窗口局部 DIP 像素）。 */
export function drawLiveOverlay(ops: unknown): LiveOverlayState {
  if (!Array.isArray(ops)) throw new Error('叠加层绘制指令必须是数组')
  const win = overlayWindow
  if (win === null || win.isDestroyed()) throw new Error('叠加层还没有显示：先调 liveOverlay 的 show')
  if (!loaded) {
    pendingOps = ops
    return overlayState()
  }
  pushOps(win, ops)
  return overlayState()
}

/** 进程退出时收干净（快捷键注销 + 窗口销毁）。 */
export function disposeLiveOverlay(): void {
  unregisterStopShortcut()
  shortcutError = undefined
  const win = overlayWindow
  overlayWindow = null
  targetWindow = null
  if (win !== null && !win.isDestroyed()) win.destroy()
}
